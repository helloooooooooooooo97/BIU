import { randomUUID } from 'node:crypto'
import { Service, type Context } from 'cordis'
import { resolveHostProfile } from '@biu/host-plugin-loader'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-plugin-loader/data-dir'
import { getAgentsPort, type AgentDispatchPort } from '@biu/host-plugin-loader/ports'
import {
  RedisPubSubClient,
  RedisRespClient,
  type RedisConnectionOptions,
} from './redis-client.ts'
import { RELEASE_LOCK_LUA } from './redis-realtime.ts'

const DEFAULT_DISPATCH_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_WORKER_CONCURRENCY = 8
const DEFAULT_BRPOP_TIMEOUT_SEC = 2
const DEFAULT_LOCK_RETRY_MS = 50

export interface RedisAgentDispatchConfig {
  url?: string
  prefix?: string
  dispatchTimeoutMs?: number
  workerEnabled?: boolean
  workerConcurrency?: number
  localFallback?: boolean
  brpopTimeoutSec?: number
  lockTtlMs?: number
  lockRetryMs?: number
  connectTimeoutMs?: number
  commandTimeoutMs?: number
  keepAliveIntervalMs?: number
}

interface DispatchJobPayload {
  jobId: string
  sessionId: string
  prompt: string
  workspaceId?: string
  accountId?: string
  enqueuedAt: number
}

interface DispatchReplyPayload {
  ok: boolean
  result?: { text: string; sessionId: string; steps?: number }
  error?: string
}

interface DispatchCancelPayload {
  sessionId: string
  ts: number
}

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined
  const v = raw.trim().toLowerCase()
  if (!v) return undefined
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false
  return undefined
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback
  const n = Number(raw.trim())
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.floor(n)
}

function normalizeRedisPrefix(raw: string | undefined): string {
  const trimmed = String(raw ?? '').trim()
  return trimmed || 'biu:'
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export class RedisAgentDispatchDriver extends Service implements AgentDispatchPort {
  readonly driver = 'redis'
  readonly isDistributed = true

  private readonly prefix: string
  private readonly dispatchTimeoutMs: number
  private readonly workerEnabled: boolean
  private readonly workerConcurrency: number
  private readonly localFallback: boolean
  private readonly brpopTimeoutSec: number
  private readonly lockTtlMs: number
  private readonly lockRetryMs: number

  private readonly cmdClient: RedisRespClient
  private readonly subClient: RedisPubSubClient
  private readonly popClient: RedisRespClient | null

  private disposed = false
  private activeJobs = 0
  private slotWaiters: Array<() => void> = []
  private pendingDispatches = new Map<string, (err: Error) => void>()
  private activeSessions = new Set<string>()
  private cancelledSessions = new Set<string>()
  private unsubCancel: (() => void) | null = null

  constructor(ctx: Context, config?: RedisAgentDispatchConfig) {
    super(ctx, 'agentDispatch')
    const url = (config?.url ?? process.env.BIU_REDIS_URL ?? '').trim()
    if (!url) {
      throw new Error('BIU_REDIS_URL is required to initialize RedisAgentDispatchDriver')
    }
    this.prefix = normalizeRedisPrefix(config?.prefix ?? process.env.BIU_REDIS_PREFIX)
    this.dispatchTimeoutMs = Math.max(
      1_000,
      config?.dispatchTimeoutMs ?? parsePositiveInt(process.env.BIU_DISPATCH_TIMEOUT_MS, DEFAULT_DISPATCH_TIMEOUT_MS),
    )
    this.workerEnabled =
      config?.workerEnabled ??
      (resolveHostProfile() === 'cloud-worker' || parseBoolEnv(process.env.BIU_AGENT_WORKER) === true)
    this.workerConcurrency = Math.max(
      1,
      config?.workerConcurrency ?? parsePositiveInt(process.env.BIU_WORKER_CONCURRENCY, DEFAULT_WORKER_CONCURRENCY),
    )
    this.localFallback = config?.localFallback ?? (parseBoolEnv(process.env.BIU_AGENT_LOCAL_FALLBACK) === true)
    this.brpopTimeoutSec = Math.max(1, Math.floor(config?.brpopTimeoutSec ?? DEFAULT_BRPOP_TIMEOUT_SEC))
    this.lockTtlMs = Math.max(5_000, Math.floor(config?.lockTtlMs ?? Math.max(this.dispatchTimeoutMs, 60_000)))
    this.lockRetryMs = Math.max(10, Math.floor(config?.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS))

    const logger = ctx.logger('driver-agent-dispatch-redis')
    const baseOpts: RedisConnectionOptions = {
      url,
      connectTimeoutMs: config?.connectTimeoutMs,
      commandTimeoutMs: config?.commandTimeoutMs,
      keepAliveIntervalMs: config?.keepAliveIntervalMs,
      onError: (err) => {
        logger.warn(`redis connection error: ${err.message}`)
      },
    }

    this.cmdClient = new RedisRespClient(baseOpts)
    this.subClient = new RedisPubSubClient(baseOpts)
    this.popClient = this.workerEnabled
      ? new RedisRespClient({
          ...baseOpts,
          commandTimeoutMs: (this.brpopTimeoutSec + 5) * 1000,
          keepAliveIntervalMs: 0,
        })
      : null

    ctx.effect(() => {
      if (this.workerEnabled) {
        this.startWorker()
      }
      return () => {
        this.disposeDriver()
      }
    }, 'driver-agent-dispatch-redis.lifecycle')
  }

  private queueKey(): string {
    return `${this.prefix}dispatch:queue`
  }

  private replyChannel(jobId: string): string {
    return `${this.prefix}dispatch:reply:${jobId}`
  }

  private cancelChannel(): string {
    return `${this.prefix}dispatch:cancel`
  }

  private lockKey(sessionId: string): string {
    return `${this.prefix}dispatch:lock:${sessionId}`
  }

  waitUntilWorkerReady(timeoutMs = 5_000): Promise<void> {
    if (!this.workerEnabled) return Promise.resolve()
    return this.subClient.waitForSubscription(this.cancelChannel(), timeoutMs)
  }

  async dispatchSessionTurn(input: {
    sessionId: string
    prompt: string
    workspaceId?: string
    accountId?: string
  }): Promise<{ text: string; sessionId: string; steps?: number }> {
    const sessionId = String(input.sessionId ?? '').trim()
    if (!sessionId) {
      throw new Error('sessionId is required to dispatch agent turn')
    }
    if (this.disposed) {
      throw new Error('RedisAgentDispatchDriver has been disposed')
    }

    if (!this.workerEnabled && this.localFallback) {
      const agents = getAgentsPort(this.ctx)
      if (agents && (typeof agents.get === 'function' || typeof agents.create === 'function')) {
        return this.executeTurnLocally({
          sessionId,
          prompt: input.prompt,
          workspaceId: input.workspaceId,
          accountId: input.accountId,
        })
      }
    }

    const jobId = randomUUID()
    const replyCh = this.replyChannel(jobId)
    const job: DispatchJobPayload = {
      jobId,
      sessionId,
      prompt: input.prompt,
      workspaceId: input.workspaceId,
      accountId: input.accountId,
      enqueuedAt: Date.now(),
    }

    let settled = false
    const cleanup: {
      unsub: (() => void) | null
      timer: ReturnType<typeof setTimeout> | null
    } = { unsub: null, timer: null }

    const resultPromise = new Promise<{ text: string; sessionId: string; steps?: number }>((resolve, reject) => {
      const finishResolve = (value: { text: string; sessionId: string; steps?: number }) => {
        if (settled) return
        settled = true
        this.pendingDispatches.delete(jobId)
        resolve(value)
      }
      const finishReject = (err: Error) => {
        if (settled) return
        settled = true
        this.pendingDispatches.delete(jobId)
        reject(err)
      }

      this.pendingDispatches.set(jobId, finishReject)

      cleanup.unsub = this.subClient.subscribe(replyCh, (_ch, raw) => {
        let parsed: DispatchReplyPayload
        try {
          parsed = JSON.parse(raw) as DispatchReplyPayload
        } catch {
          finishReject(new Error(`invalid dispatch reply payload for job ${jobId}`))
          return
        }
        if (parsed.ok && parsed.result) {
          finishResolve(parsed.result)
        } else {
          finishReject(new Error(parsed.error || `agent worker failed for session ${sessionId}`))
        }
      })

      cleanup.timer = setTimeout(() => {
        finishReject(new Error(`agent dispatch timed out after ${this.dispatchTimeoutMs}ms (session=${sessionId})`))
      }, this.dispatchTimeoutMs)
      cleanup.timer.unref?.()
    })

    try {
      await this.subClient.waitForSubscription(replyCh, Math.min(this.dispatchTimeoutMs, 10_000))
      await this.cmdClient.command(['LPUSH', this.queueKey(), JSON.stringify(job)])
      return await resultPromise
    } finally {
      if (cleanup.timer) clearTimeout(cleanup.timer)
      this.pendingDispatches.delete(jobId)
      cleanup.unsub?.()
    }
  }

  async cancelSessionTurn(sessionId: string): Promise<boolean> {
    const id = String(sessionId ?? '').trim()
    if (!id) return false

    const localHandle = getAgentsPort(this.ctx)?.get?.(id)
    if (localHandle && typeof localHandle.cancel === 'function') {
      localHandle.cancel()
    }

    if (this.disposed || this.cmdClient.isClosed) {
      return Boolean(localHandle)
    }

    const signal: DispatchCancelPayload = { sessionId: id, ts: Date.now() }
    await this.cmdClient.command(['PUBLISH', this.cancelChannel(), JSON.stringify(signal)])
    return true
  }

  private startWorker(): void {
    this.unsubCancel = this.subClient.subscribe(this.cancelChannel(), (_ch, raw) => {
      let payload: DispatchCancelPayload
      try {
        payload = JSON.parse(raw) as DispatchCancelPayload
      } catch {
        return
      }
      const id = String(payload?.sessionId ?? '').trim()
      if (!id) return
      if (this.activeSessions.has(id)) {
        this.cancelledSessions.add(id)
      }
      const handle = getAgentsPort(this.ctx)?.get?.(id)
      if (handle && typeof handle.cancel === 'function') {
        handle.cancel()
      }
    })

    void this.runConsumerLoop()
  }

  private waitForSlot(): Promise<void> {
    if (this.disposed || this.activeJobs < this.workerConcurrency) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      this.slotWaiters.push(resolve)
    })
  }

  private releaseSlot(): void {
    this.activeJobs = Math.max(0, this.activeJobs - 1)
    const next = this.slotWaiters.shift()
    next?.()
  }

  private async runConsumerLoop(): Promise<void> {
    const logger = this.ctx.logger('driver-agent-dispatch-redis')
    while (!this.disposed && this.popClient && !this.popClient.isClosed) {
      if (this.activeJobs >= this.workerConcurrency) {
        await this.waitForSlot()
        if (this.disposed) break
      }

      let popped: unknown
      try {
        popped = await this.popClient.command(['BRPOP', this.queueKey(), this.brpopTimeoutSec])
      } catch (error) {
        if (this.disposed || this.popClient.isClosed) break
        const msg = error instanceof Error ? error.message : String(error)
        logger.warn(`worker BRPOP failed: ${msg}`)
        await sleep(200)
        continue
      }

      if (!Array.isArray(popped) || popped.length < 2 || typeof popped[1] !== 'string') {
        continue
      }

      let job: DispatchJobPayload
      try {
        job = JSON.parse(popped[1]) as DispatchJobPayload
      } catch {
        logger.warn('worker skipped malformed dispatch job payload')
        continue
      }
      if (!job?.jobId || !job?.sessionId) continue

      this.activeJobs += 1
      void this.processJob(job).finally(() => {
        this.releaseSlot()
      })
    }
  }

  private async acquireSessionLock(sessionId: string, owner: string): Promise<boolean> {
    const deadline = Date.now() + Math.min(this.dispatchTimeoutMs, 60_000)
    const key = this.lockKey(sessionId)
    while (!this.disposed && !this.cmdClient.isClosed) {
      const res = await this.cmdClient.command<string | null>(['SET', key, owner, 'NX', 'PX', this.lockTtlMs])
      if (res === 'OK') return true
      if (Date.now() >= deadline) return false
      await sleep(this.lockRetryMs)
    }
    return false
  }

  private async releaseSessionLock(sessionId: string, owner: string): Promise<void> {
    if (this.cmdClient.isClosed) return
    try {
      await this.cmdClient.command(['EVAL', RELEASE_LOCK_LUA, 1, this.lockKey(sessionId), owner])
    } catch {
      // Ignore release failures during shutdown
    }
  }

  private async processJob(job: DispatchJobPayload): Promise<void> {
    const replyCh = this.replyChannel(job.jobId)
    let lockAcquired = false
    try {
      lockAcquired = await this.acquireSessionLock(job.sessionId, job.jobId)
      if (!lockAcquired) {
        await this.publishReply(replyCh, {
          ok: false,
          error: `could not acquire distributed session lock for ${job.sessionId}`,
        })
        return
      }

      this.activeSessions.add(job.sessionId)
      const result = await this.executeTurnLocally({
        sessionId: job.sessionId,
        prompt: job.prompt,
        workspaceId: job.workspaceId,
        accountId: job.accountId,
      })
      await this.publishReply(replyCh, { ok: true, result })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await this.publishReply(replyCh, { ok: false, error: message })
    } finally {
      this.activeSessions.delete(job.sessionId)
      this.cancelledSessions.delete(job.sessionId)
      if (lockAcquired) {
        await this.releaseSessionLock(job.sessionId, job.jobId)
      }
    }
  }

  private async publishReply(channel: string, payload: DispatchReplyPayload): Promise<void> {
    if (this.cmdClient.isClosed) return
    try {
      await this.cmdClient.command(['PUBLISH', channel, JSON.stringify(payload)])
    } catch {
      // Ignore publish errors during teardown
    }
  }

  private async executeTurnLocally(input: {
    sessionId: string
    prompt: string
    workspaceId?: string
    accountId?: string
  }): Promise<{ text: string; sessionId: string; steps?: number }> {
    const agents = getAgentsPort(this.ctx)
    if (!agents || (typeof agents.get !== 'function' && typeof agents.create !== 'function')) {
      throw new Error('agents service is not available on this host')
    }

    const execute = async () => {
      const existing = agents.get?.(input.sessionId)
      const handle = existing && typeof existing.send === 'function'
        ? existing
        : await agents.create?.(input.sessionId)
      if (!handle || typeof handle.send !== 'function') {
        throw new Error(`unable to resolve agent handle for session: ${input.sessionId}`)
      }
      if (this.cancelledSessions.has(input.sessionId) && typeof handle.cancel === 'function') {
        handle.cancel()
      }
      const turn = await handle.send(input.prompt)
      return {
        text: String(turn?.text ?? ''),
        sessionId: handle.sessionId || input.sessionId,
        ...(Array.isArray(turn?.steps) ? { steps: turn.steps.length } : {}),
      }
    }

    const withWorkspace = () =>
      input.workspaceId ? runWithRequestWorkspace(input.workspaceId, execute) : execute()
    return input.accountId ? runWithAccount(input.accountId, withWorkspace) : withWorkspace()
  }

  private disposeDriver(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubCancel?.()
    this.unsubCancel = null
    for (const wake of this.slotWaiters.splice(0)) wake()
    const err = new Error('RedisAgentDispatchDriver disposed')
    for (const reject of this.pendingDispatches.values()) reject(err)
    this.pendingDispatches.clear()
    this.popClient?.close()
    this.subClient.close()
    this.cmdClient.close()
  }
}

export const name = 'driver-agent-dispatch-redis'
export const inject = [] as const

export function apply(ctx: Context, config?: RedisAgentDispatchConfig) {
  new RedisAgentDispatchDriver(ctx, config)
}
