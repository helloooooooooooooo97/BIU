import { randomUUID } from 'node:crypto'
import type { Redis, RedisOptions } from 'ioredis'
import { Service, type Context } from 'cordis'
import { resolveHostProfile } from '@biu/host-runtime/runtime'
import { runWithAccount, runWithPromptLocale, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { getAgentsPort, getObservabilityPort, type AgentDispatchPort, type ObservabilityPort } from '@biu/host-runtime/ports'
import { RELEASE_LOCK_LUA, openRedisClient } from './redis-realtime.ts'

const DEFAULT_DISPATCH_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_WORKER_CONCURRENCY = 8
const DEFAULT_BRPOP_TIMEOUT_SEC = 2
const DEFAULT_LOCK_RETRY_MS = 50
const MIN_LOCK_RENEW_INTERVAL_MS = 50

export const RENEW_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
end
return 0
`.trim()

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
  createClient?: (url: string, options: RedisOptions) => Redis
}

interface DispatchJobPayload {
  jobId: string
  sessionId: string
  prompt: string
  workspaceId?: string
  accountId?: string
  locale?: string
  traceId?: string
  clientRoute?: string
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

const isTruthyEnv = (raw: string | undefined) => /^(1|true|yes|on)$/i.test(raw?.trim() ?? '')

const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw?.trim())
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })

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

  private readonly cmd: Redis
  private readonly sub: Redis
  private readonly pop: Redis | null

  private disposed = false
  private activeJobs = 0
  private cmdConnected = false
  private subConnected = false
  private popConnected = false
  private enqueuedCount = 0
  private dequeuedCount = 0
  private errorCount = 0
  private slotWaiters: Array<() => void> = []
  private pendingDispatches = new Map<string, (err: Error) => void>()
  private replyHandlers = new Map<string, (raw: string) => void>()
  private activeSessions = new Set<string>()
  private cancelledSessions = new Set<string>()

  constructor(ctx: Context, config?: RedisAgentDispatchConfig) {
    super(ctx, 'agentDispatch')
    const url = (config?.url ?? process.env.BIU_REDIS_URL ?? '').trim()
    if (!url) {
      throw new Error('BIU_REDIS_URL is required to initialize RedisAgentDispatchDriver')
    }
    this.prefix = String(config?.prefix ?? process.env.BIU_REDIS_PREFIX ?? '').trim() || 'biu:'
    this.dispatchTimeoutMs = Math.max(
      1_000,
      config?.dispatchTimeoutMs ?? parsePositiveInt(process.env.BIU_DISPATCH_TIMEOUT_MS, DEFAULT_DISPATCH_TIMEOUT_MS),
    )
    this.workerEnabled =
      config?.workerEnabled ?? (resolveHostProfile() === 'cloud-worker' || isTruthyEnv(process.env.BIU_AGENT_WORKER))
    this.workerConcurrency = Math.max(
      1,
      config?.workerConcurrency ?? parsePositiveInt(process.env.BIU_WORKER_CONCURRENCY, DEFAULT_WORKER_CONCURRENCY),
    )
    this.localFallback = config?.localFallback ?? isTruthyEnv(process.env.BIU_AGENT_LOCAL_FALLBACK)
    this.brpopTimeoutSec = Math.max(1, Math.floor(config?.brpopTimeoutSec ?? DEFAULT_BRPOP_TIMEOUT_SEC))
    this.lockTtlMs = Math.max(5_000, Math.floor(config?.lockTtlMs ?? Math.max(this.dispatchTimeoutMs, 60_000)))
    this.lockRetryMs = Math.max(10, Math.floor(config?.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS))

    const logger = ctx.logger('driver-agent-dispatch-redis')
    const onError = (err: Error) => {
      if (!this.disposed) {
        this.errorCount += 1
        logger.warn(`redis connection error: ${err.message}`)
      }
    }
    const baseOpts: RedisOptions = {
      connectTimeout: Math.max(250, config?.connectTimeoutMs ?? 5_000),
      commandTimeout: config?.commandTimeoutMs ?? 10_000,
    }

    this.cmd = openRedisClient(url, baseOpts, config?.createClient, onError)
    this.sub = openRedisClient(
      url,
      { ...baseOpts, commandTimeout: undefined, autoResubscribe: true },
      config?.createClient,
      onError,
    )
    this.pop = this.workerEnabled
      ? openRedisClient(
          url,
          { ...baseOpts, commandTimeout: (this.brpopTimeoutSec + 5) * 1000 },
          config?.createClient,
          onError,
        )
      : null

    const trackConnection = (client: Redis, setConnected: (connected: boolean) => void) => {
      client.on('connect', () => {
        if (!this.disposed) setConnected(true)
      })
      client.on('ready', () => {
        if (!this.disposed) setConnected(true)
      })
      client.on('reconnecting', () => setConnected(false))
      client.on('close', () => setConnected(false))
      client.on('end', () => setConnected(false))
    }
    trackConnection(this.cmd, (connected) => {
      this.cmdConnected = connected
    })
    trackConnection(this.sub, (connected) => {
      this.subConnected = connected
    })
    if (this.pop) {
      trackConnection(this.pop, (connected) => {
        this.popConnected = connected
      })
    }

    this.sub.on('message', (channel: string, raw: string) => {
      if (this.disposed) return
      if (channel === this.cancelChannel()) {
        this.handleCancelMessage(raw)
        return
      }
      this.replyHandlers.get(channel)?.(raw)
    })

    ctx.effect(() => {
      if (this.workerEnabled) {
        void this.sub.subscribe(this.cancelChannel()).catch(onError)
        void this.runConsumerLoop()
      }
      return () => {
        this.disposeDriver()
      }
    }, 'driver-agent-dispatch-redis.lifecycle')

    let attachedObs: ObservabilityPort | undefined
    let detachObs: (() => void) | undefined
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachObs?.()
      attachedObs = obs
      detachObs = obs.registerGauge('redisDispatch', () => this.getGaugeStats())
    }
    ctx.effect(() => {
      bindObs(getObservabilityPort(ctx))
      return () => {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }, 'driver-agent-dispatch-redis.observability')
    ctx.inject(['observability'], (obsCtx) => {
      const obs = getObservabilityPort(obsCtx)
      bindObs(obs)
      return () => {
        if (attachedObs === obs) {
          detachObs?.()
          detachObs = undefined
          attachedObs = undefined
        }
      }
    })
  }

  private isClientConnected(client: Redis, flag: boolean): boolean {
    if (this.disposed) return false
    const st = (client as unknown as { status?: string }).status
    if (st === 'ready' || st === 'connect') return true
    if (st === 'close' || st === 'end' || st === 'reconnecting') return false
    return flag
  }

  getGaugeStats(): {
    connected: number
    enqueued: number
    dequeued: number
    errors: number
    activeWorkers: number
  } {
    const connected =
      this.isClientConnected(this.cmd, this.cmdConnected) ||
      this.isClientConnected(this.sub, this.subConnected) ||
      (this.pop ? this.isClientConnected(this.pop, this.popConnected) : false)
        ? 1
        : 0
    return {
      connected,
      enqueued: this.enqueuedCount,
      dequeued: this.dequeuedCount,
      errors: this.errorCount,
      activeWorkers: this.activeJobs,
    }
  }

  private queueKey() {
    return `${this.prefix}dispatch:queue`
  }

  private replyChannel(jobId: string) {
    return `${this.prefix}dispatch:reply:${jobId}`
  }

  private cancelChannel() {
    return `${this.prefix}dispatch:cancel`
  }

  private lockKey(sessionId: string) {
    return `${this.prefix}dispatch:lock:${sessionId}`
  }

  private handleCancelMessage(raw: string): void {
    let payload: DispatchCancelPayload
    try {
      payload = JSON.parse(raw) as DispatchCancelPayload
    } catch {
      return
    }
    const id = String(payload?.sessionId ?? '').trim()
    if (!id) return
    if (this.activeSessions.has(id)) this.cancelledSessions.add(id)
    getAgentsPort(this.ctx)?.get?.(id)?.cancel?.()
  }

  async dispatchSessionTurn(input: {
    sessionId: string
    prompt: string
    workspaceId?: string
    accountId?: string
    locale?: string
    traceId?: string
    clientRoute?: string
  }): Promise<{ text: string; sessionId: string; steps?: number }> {
    const sessionId = String(input.sessionId ?? '').trim()
    if (!sessionId) throw new Error('sessionId is required to dispatch agent turn')
    if (this.disposed) throw new Error('RedisAgentDispatchDriver has been disposed')

    const activeTrace = getObservabilityPort(this.ctx)?.currentTrace?.()
    const traceId = input.traceId || activeTrace?.traceId || undefined
    const clientRoute = input.clientRoute || activeTrace?.clientRoute || undefined

    if (!this.workerEnabled && this.localFallback) {
      const agents = getAgentsPort(this.ctx)
      if (agents && (typeof agents.get === 'function' || typeof agents.create === 'function')) {
        return this.executeTurnWithLocalFallbackLock({
          ...input,
          sessionId,
          ...(traceId ? { traceId } : {}),
          ...(clientRoute ? { clientRoute } : {}),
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
      ...(input.locale ? { locale: input.locale } : {}),
      ...(traceId ? { traceId } : {}),
      ...(clientRoute ? { clientRoute } : {}),
      enqueuedAt: Date.now(),
    }

    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const resultPromise = new Promise<{ text: string; sessionId: string; steps?: number }>((resolve, reject) => {
      const settle = (fn: () => void) => {
        if (settled) return
        settled = true
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        this.pendingDispatches.delete(jobId)
        fn()
      }

      this.pendingDispatches.set(jobId, (err) => settle(() => reject(err)))
      this.replyHandlers.set(replyCh, (raw) => {
        let parsed: DispatchReplyPayload
        try {
          parsed = JSON.parse(raw) as DispatchReplyPayload
        } catch {
          settle(() => reject(new Error(`invalid dispatch reply payload for job ${jobId}`)))
          return
        }
        if (parsed.ok && parsed.result) settle(() => resolve(parsed.result!))
        else settle(() => reject(new Error(parsed.error || `agent worker failed for session ${sessionId}`)))
      })

      timer = setTimeout(() => {
        settle(() => reject(new Error(`agent dispatch timed out after ${this.dispatchTimeoutMs}ms (session=${sessionId})`)))
      }, this.dispatchTimeoutMs)
      timer.unref?.()
    })
    // Prevent UnhandledPromiseRejection if disposeDriver() or timeout rejects resultPromise while subscribe/lpush is still awaited.
    resultPromise.catch(() => undefined)

    try {
      await this.sub.subscribe(replyCh)
      await this.cmd.lpush(this.queueKey(), JSON.stringify(job))
      this.enqueuedCount += 1
      return await resultPromise
    } catch (error) {
      this.errorCount += 1
      throw error
    } finally {
      if (timer) clearTimeout(timer)
      this.pendingDispatches.delete(jobId)
      this.replyHandlers.delete(replyCh)
      if (!this.disposed) void this.sub.unsubscribe(replyCh).catch(() => undefined)
    }
  }

  async cancelSessionTurn(sessionId: string): Promise<boolean> {
    const id = String(sessionId ?? '').trim()
    if (!id) return false

    if (this.activeSessions.has(id)) this.cancelledSessions.add(id)
    const localHandle = getAgentsPort(this.ctx)?.get?.(id)
    localHandle?.cancel?.()
    if (this.disposed) return Boolean(localHandle)

    const signal: DispatchCancelPayload = { sessionId: id, ts: Date.now() }
    await this.cmd.publish(this.cancelChannel(), JSON.stringify(signal))
    return true
  }

  private waitForSlot(): Promise<void> {
    if (this.disposed || this.activeJobs < this.workerConcurrency) return Promise.resolve()
    return new Promise<void>((resolve) => this.slotWaiters.push(resolve))
  }

  private releaseSlot(): void {
    this.activeJobs = Math.max(0, this.activeJobs - 1)
    this.slotWaiters.shift()?.()
  }

  private async runConsumerLoop(): Promise<void> {
    const logger = this.ctx.logger('driver-agent-dispatch-redis')
    while (!this.disposed && this.pop) {
      if (this.activeJobs >= this.workerConcurrency) {
        await this.waitForSlot()
        if (this.disposed) break
      }

      let popped: [string, string] | null
      try {
        popped = await this.pop.brpop(this.queueKey(), this.brpopTimeoutSec)
      } catch (error) {
        if (this.disposed) break
        this.errorCount += 1
        logger.warn(`worker BRPOP failed: ${error instanceof Error ? error.message : String(error)}`)
        await sleep(200)
        continue
      }

      if (!popped || typeof popped[1] !== 'string') continue

      let job: DispatchJobPayload
      try {
        job = JSON.parse(popped[1]) as DispatchJobPayload
      } catch {
        this.errorCount += 1
        logger.warn('worker skipped malformed dispatch job payload')
        continue
      }
      if (!job?.jobId || !job?.sessionId) continue

      this.dequeuedCount += 1
      this.activeJobs += 1
      void this.processJob(job).finally(() => this.releaseSlot())
    }
  }

  private async acquireSessionLock(sessionId: string, owner: string): Promise<boolean> {
    const deadline = Date.now() + Math.min(this.dispatchTimeoutMs, 60_000)
    const key = this.lockKey(sessionId)
    while (!this.disposed) {
      const res = await this.cmd.set(key, owner, 'PX', this.lockTtlMs, 'NX')
      if (res === 'OK') return true
      if (Date.now() >= deadline) return false
      await sleep(this.lockRetryMs)
    }
    return false
  }

  private async releaseSessionLock(sessionId: string, owner: string): Promise<void> {
    if (this.disposed) return
    try {
      await this.cmd.eval(RELEASE_LOCK_LUA, 1, this.lockKey(sessionId), owner)
    } catch {
      // Ignore release failures during shutdown
    }
  }

  private async renewSessionLock(sessionId: string, owner: string): Promise<boolean> {
    if (this.disposed) return false
    try {
      const res = await this.cmd.eval(RENEW_LOCK_LUA, 1, this.lockKey(sessionId), owner, this.lockTtlMs)
      return Number(res) === 1
    } catch {
      return false
    }
  }

  private startLockLeaseRenewal(sessionId: string, owner: string): () => void {
    const renewIntervalMs = Math.max(MIN_LOCK_RENEW_INTERVAL_MS, Math.floor(this.lockTtlMs / 3))
    let stopped = false
    const timer = setInterval(() => {
      if (stopped || this.disposed) return
      void this.renewSessionLock(sessionId, owner)
    }, renewIntervalMs)
    timer.unref?.()
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }

  private async executeTurnWithLocalFallbackLock(input: {
    sessionId: string
    prompt: string
    workspaceId?: string
    accountId?: string
    locale?: string
    traceId?: string
    clientRoute?: string
  }): Promise<{ text: string; sessionId: string; steps?: number }> {
    const owner = `local:${randomUUID()}`
    let lockAcquired = false
    let stopRenewal: (() => void) | null = null
    const status = (this.cmd as unknown as { status?: string }).status
    const redisDisconnected = status === 'end' || status === 'close'
    if (!redisDisconnected) {
      let redisFailed = false
      try {
        lockAcquired = await this.acquireSessionLock(input.sessionId, owner)
      } catch {
        // Redis unreachable during local fallback: degrade gracefully to local execution.
        redisFailed = true
      }
      if (!redisFailed && !lockAcquired) {
        throw new Error(`could not acquire distributed session lock for ${input.sessionId}`)
      }
    }
    try {
      if (lockAcquired) {
        stopRenewal = this.startLockLeaseRenewal(input.sessionId, owner)
      }
      this.activeSessions.add(input.sessionId)
      return await this.executeTurnLocally(input)
    } finally {
      this.activeSessions.delete(input.sessionId)
      this.cancelledSessions.delete(input.sessionId)
      stopRenewal?.()
      if (lockAcquired) await this.releaseSessionLock(input.sessionId, owner)
    }
  }

  private async processJob(job: DispatchJobPayload): Promise<void> {
    const replyCh = this.replyChannel(job.jobId)
    let lockAcquired = false
    let stopRenewal: (() => void) | null = null
    try {
      lockAcquired = await this.acquireSessionLock(job.sessionId, job.jobId)
      if (!lockAcquired) {
        this.errorCount += 1
        await this.publishReply(replyCh, {
          ok: false,
          error: `could not acquire distributed session lock for ${job.sessionId}`,
        })
        return
      }

      stopRenewal = this.startLockLeaseRenewal(job.sessionId, job.jobId)
      this.activeSessions.add(job.sessionId)
      const result = await this.executeTurnLocally({
        sessionId: job.sessionId,
        prompt: job.prompt,
        workspaceId: job.workspaceId,
        accountId: job.accountId,
        ...(job.locale ? { locale: job.locale } : {}),
        ...(job.traceId ? { traceId: job.traceId } : {}),
        ...(job.clientRoute ? { clientRoute: job.clientRoute } : {}),
      })
      await this.publishReply(replyCh, { ok: true, result })
    } catch (error) {
      this.errorCount += 1
      await this.publishReply(replyCh, { ok: false, error: error instanceof Error ? error.message : String(error) })
    } finally {
      this.activeSessions.delete(job.sessionId)
      this.cancelledSessions.delete(job.sessionId)
      stopRenewal?.()
      if (lockAcquired) await this.releaseSessionLock(job.sessionId, job.jobId)
    }
  }

  private async publishReply(channel: string, payload: DispatchReplyPayload): Promise<void> {
    if (this.disposed) return
    try {
      await this.cmd.publish(channel, JSON.stringify(payload))
    } catch {
      // Ignore publish errors during teardown
    }
  }

  private async executeTurnLocally(input: {
    sessionId: string
    prompt: string
    workspaceId?: string
    accountId?: string
    locale?: string
    traceId?: string
    clientRoute?: string
  }): Promise<{ text: string; sessionId: string; steps?: number }> {
    const agents = getAgentsPort(this.ctx)
    if (!agents || (typeof agents.get !== 'function' && typeof agents.create !== 'function')) {
      throw new Error('agents service is not available on this host')
    }

    const execute = async () => {
      if (this.cancelledSessions.has(input.sessionId)) {
        return { text: '', sessionId: input.sessionId, steps: 0 }
      }
      const existing = agents.get?.(input.sessionId)
      const handle = existing && typeof existing.send === 'function' ? existing : await agents.create?.(input.sessionId)
      if (!handle || typeof handle.send !== 'function') {
        throw new Error(`unable to resolve agent handle for session: ${input.sessionId}`)
      }
      if (this.cancelledSessions.has(input.sessionId)) {
        handle.cancel?.()
        return { text: '', sessionId: handle.sessionId || input.sessionId, steps: 0 }
      }
      const turn = await handle.send(input.prompt, input.locale ? { locale: input.locale } : undefined)
      return {
        text: String(turn?.text ?? ''),
        sessionId: handle.sessionId || input.sessionId,
        ...(Array.isArray(turn?.steps) ? { steps: turn.steps.length } : {}),
      }
    }

    const withTrace = () => {
      const obs = getObservabilityPort(this.ctx)
      if (typeof obs?.runWithTrace === 'function' && obs.currentTrace?.()?.kind !== 'agent') {
        return Promise.resolve(
          obs.runWithTrace(
            {
              method: 'AGENT',
              pattern: 'agent:turn',
              ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
              ...(input.traceId ? { parentTraceId: input.traceId } : {}),
              ...(input.clientRoute ? { clientRoute: input.clientRoute } : {}),
              kind: 'agent',
            },
            execute,
          ),
        )
      }
      return execute()
    }
    const withLocale = () => (input.locale ? runWithPromptLocale(input.locale, withTrace) : withTrace())
    const withWorkspace = () => (input.workspaceId ? runWithRequestWorkspace(input.workspaceId, withLocale) : withLocale())
    return input.accountId ? runWithAccount(input.accountId, withWorkspace) : withWorkspace()
  }

  private disposeDriver(): void {
    if (this.disposed) return
    this.disposed = true
    this.cmdConnected = false
    this.subConnected = false
    this.popConnected = false
    for (const wake of this.slotWaiters.splice(0)) wake()
    const err = new Error('RedisAgentDispatchDriver disposed')
    for (const reject of this.pendingDispatches.values()) reject(err)
    this.pendingDispatches.clear()
    this.replyHandlers.clear()
    this.pop?.disconnect(false)
    this.sub.disconnect(false)
    this.cmd.disconnect(false)
  }
}

export const name = 'driver-agent-dispatch-redis'
export const inject = [] as const

export function apply(ctx: Context, config?: RedisAgentDispatchConfig) {
  new RedisAgentDispatchDriver(ctx, config)
}
