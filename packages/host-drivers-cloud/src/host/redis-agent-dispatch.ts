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
const CANCEL_TOMBSTONE_TTL_MS = 60_000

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
  agentId: string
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
  result?: { text: string; agentId: string; steps?: number }
  error?: string
}

interface DispatchCancelPayload {
  agentId: string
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
  private activeJobsByAgent = new Map<string, Set<string>>()
  private cancelledJobIds = new Set<string>()
  private lastEventTs = 0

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
        void this.runConsumerLoop().catch(onError)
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
      this.isClientConnected(this.cmd, this.cmdConnected) &&
      this.isClientConnected(this.sub, this.subConnected) &&
      (!this.pop || this.isClientConnected(this.pop, this.popConnected))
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

  private cancelTsKey(agentId: string) {
    return `${this.prefix}dispatch:cancel-ts:${agentId}`
  }

  private lockKey(agentId: string) {
    return `${this.prefix}dispatch:lock:${agentId}`
  }

  private nextMonotonicTs(): number {
    this.lastEventTs = Math.max(Date.now(), this.lastEventTs + 1)
    return this.lastEventTs
  }

  private trackActiveJob(agentId: string, jobId: string): void {
    let set = this.activeJobsByAgent.get(agentId)
    if (!set) {
      set = new Set()
      this.activeJobsByAgent.set(agentId, set)
    }
    set.add(jobId)
  }

  private untrackActiveJob(agentId: string, jobId: string): void {
    const set = this.activeJobsByAgent.get(agentId)
    if (set) {
      set.delete(jobId)
      if (set.size === 0) this.activeJobsByAgent.delete(agentId)
    }
    this.cancelledJobIds.delete(jobId)
  }

  private markAgentActiveJobsCancelled(agentId: string): void {
    const set = this.activeJobsByAgent.get(agentId)
    if (!set) return
    for (const jobId of set) {
      this.cancelledJobIds.add(jobId)
    }
  }

  private async isCancelledByTombstone(agentId: string, enqueuedAt: number): Promise<boolean> {
    if (this.disposed) return false
    try {
      const raw = await this.cmd.get(this.cancelTsKey(agentId))
      if (!raw) return false
      const cancelTs = Number(raw)
      return Number.isFinite(cancelTs) && cancelTs >= enqueuedAt
    } catch {
      return false
    }
  }

  private handleCancelMessage(raw: string): void {
    let payload: { agentId?: unknown; sessionId?: unknown; ts?: unknown }
    try {
      payload = JSON.parse(raw) as { agentId?: unknown; sessionId?: unknown; ts?: unknown }
    } catch {
      return
    }
    const id = String(payload?.agentId ?? payload?.sessionId ?? '').trim()
    if (!id) return
    this.markAgentActiveJobsCancelled(id)
    getAgentsPort(this.ctx)?.get?.(id)?.cancel?.()
  }

  async dispatchSessionTurn(input: {
    agentId: string
    prompt: string
    workspaceId?: string
    accountId?: string
    locale?: string
    traceId?: string
    clientRoute?: string
  }): Promise<{ text: string; agentId: string; steps?: number }> {
    const agentId = String(input.agentId ?? '').trim()
    if (!agentId) throw new Error('agentId is required to dispatch agent turn')
    if (this.disposed) throw new Error('RedisAgentDispatchDriver has been disposed')

    const activeTrace = getObservabilityPort(this.ctx)?.currentTrace?.()
    const traceId = input.traceId || activeTrace?.traceId || undefined
    const clientRoute = input.clientRoute || activeTrace?.clientRoute || undefined

    if (!this.workerEnabled && this.localFallback) {
      const agents = getAgentsPort(this.ctx)
      if (agents && (typeof agents.get === 'function' || typeof agents.create === 'function')) {
        return this.executeTurnWithLocalFallbackLock({
          ...input,
          agentId,
          ...(traceId ? { traceId } : {}),
          ...(clientRoute ? { clientRoute } : {}),
        })
      }
    }

    const jobId = randomUUID()
    const replyCh = this.replyChannel(jobId)
    const job: DispatchJobPayload = {
      jobId,
      agentId,
      prompt: input.prompt,
      workspaceId: input.workspaceId,
      accountId: input.accountId,
      ...(input.locale ? { locale: input.locale } : {}),
      ...(traceId ? { traceId } : {}),
      ...(clientRoute ? { clientRoute } : {}),
      enqueuedAt: this.nextMonotonicTs(),
    }

    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const resultPromise = new Promise<{ text: string; agentId: string; steps?: number }>((resolve, reject) => {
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
        let parsed: {
          ok?: boolean
          result?: { text?: unknown; agentId?: unknown; sessionId?: unknown; steps?: unknown }
          error?: string
        }
        try {
          parsed = JSON.parse(raw) as typeof parsed
        } catch {
          settle(() => reject(new Error(`invalid dispatch reply payload for job ${jobId}`)))
          return
        }
        if (parsed.ok && parsed.result) {
          const resolvedAgentId = String(parsed.result.agentId ?? parsed.result.sessionId ?? agentId).trim() || agentId
          settle(() =>
            resolve({
              text: String(parsed.result!.text ?? ''),
              agentId: resolvedAgentId,
              ...(typeof parsed.result!.steps === 'number' ? { steps: parsed.result!.steps } : {}),
            }),
          )
        } else {
          settle(() => reject(new Error(parsed.error || `agent worker failed for agent ${agentId}`)))
        }
      })

      timer = setTimeout(() => {
        settle(() => reject(new Error(`agent dispatch timed out after ${this.dispatchTimeoutMs}ms (agent=${agentId})`)))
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

  async cancelSessionTurn(agentId: string): Promise<boolean> {
    const id = String(agentId ?? '').trim()
    if (!id) return false

    this.markAgentActiveJobsCancelled(id)
    const localHandle = getAgentsPort(this.ctx)?.get?.(id)
    localHandle?.cancel?.()
    if (this.disposed) return Boolean(localHandle)

    const ts = this.nextMonotonicTs()
    const signal: DispatchCancelPayload = { agentId: id, ts }
    try {
      await this.cmd.set(this.cancelTsKey(id), String(ts), 'PX', CANCEL_TOMBSTONE_TTL_MS)
    } catch {
      /* best-effort tombstone; pubsub cancel still follows */
    }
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

      let rawJob: Partial<DispatchJobPayload> & { sessionId?: unknown }
      try {
        rawJob = JSON.parse(popped[1]) as Partial<DispatchJobPayload> & { sessionId?: unknown }
      } catch {
        this.errorCount += 1
        logger.warn('worker skipped malformed dispatch job payload')
        continue
      }
      const jobAgentId = String(rawJob?.agentId ?? rawJob?.sessionId ?? '').trim()
      if (!rawJob?.jobId || !jobAgentId) continue
      const job: DispatchJobPayload = {
        jobId: rawJob.jobId,
        agentId: jobAgentId,
        prompt: String(rawJob.prompt ?? ''),
        workspaceId: rawJob.workspaceId,
        accountId: rawJob.accountId,
        ...(rawJob.locale ? { locale: rawJob.locale } : {}),
        ...(rawJob.traceId ? { traceId: rawJob.traceId } : {}),
        ...(rawJob.clientRoute ? { clientRoute: rawJob.clientRoute } : {}),
        enqueuedAt: typeof rawJob.enqueuedAt === 'number' ? rawJob.enqueuedAt : Date.now(),
      }

      this.dequeuedCount += 1
      this.activeJobs += 1
      void this.processJob(job)
        .finally(() => this.releaseSlot())
        .catch(() => undefined)
    }
  }

  private async acquireSessionLock(agentId: string, owner: string): Promise<boolean> {
    const deadline = Date.now() + Math.min(this.dispatchTimeoutMs, 60_000)
    const key = this.lockKey(agentId)
    while (!this.disposed) {
      const res = await this.cmd.set(key, owner, 'PX', this.lockTtlMs, 'NX')
      if (res === 'OK') return true
      if (Date.now() >= deadline) return false
      await sleep(this.lockRetryMs)
    }
    return false
  }

  private async releaseSessionLock(agentId: string, owner: string): Promise<void> {
    if (this.disposed) return
    try {
      await this.cmd.eval(RELEASE_LOCK_LUA, 1, this.lockKey(agentId), owner)
    } catch {
      // Ignore release failures during shutdown
    }
  }

  private async renewSessionLock(agentId: string, owner: string): Promise<boolean> {
    if (this.disposed) return false
    try {
      const res = await this.cmd.eval(RENEW_LOCK_LUA, 1, this.lockKey(agentId), owner, this.lockTtlMs)
      return Number(res) === 1
    } catch {
      return false
    }
  }

  private startLockLeaseRenewal(agentId: string, owner: string): () => void {
    const renewIntervalMs = Math.max(MIN_LOCK_RENEW_INTERVAL_MS, Math.floor(this.lockTtlMs / 3))
    let stopped = false
    const timer = setInterval(() => {
      if (stopped || this.disposed) return
      void this.renewSessionLock(agentId, owner).catch(() => undefined)
    }, renewIntervalMs)
    timer.unref?.()
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }

  private async executeTurnWithLocalFallbackLock(input: {
    agentId: string
    prompt: string
    workspaceId?: string
    accountId?: string
    locale?: string
    traceId?: string
    clientRoute?: string
  }): Promise<{ text: string; agentId: string; steps?: number }> {
    const owner = `local:${randomUUID()}`
    const enqueuedAt = this.nextMonotonicTs()
    let lockAcquired = false
    let stopRenewal: (() => void) | null = null
    this.trackActiveJob(input.agentId, owner)
    try {
      const status = (this.cmd as unknown as { status?: string }).status
      const redisDisconnected = status === 'end' || status === 'close'
      if (!redisDisconnected) {
        let redisFailed = false
        try {
          lockAcquired = await this.acquireSessionLock(input.agentId, owner)
        } catch {
          // Redis unreachable during local fallback: degrade gracefully to local execution.
          redisFailed = true
        }
        if (!redisFailed && !lockAcquired) {
          throw new Error(`could not acquire distributed session lock for ${input.agentId}`)
        }
      }
      if (this.cancelledJobIds.has(owner) || (await this.isCancelledByTombstone(input.agentId, enqueuedAt))) {
        return { text: '', agentId: input.agentId, steps: 0 }
      }
      if (lockAcquired) {
        stopRenewal = this.startLockLeaseRenewal(input.agentId, owner)
      }
      return await this.executeTurnLocally({ ...input, jobId: owner })
    } finally {
      this.untrackActiveJob(input.agentId, owner)
      stopRenewal?.()
      if (lockAcquired) await this.releaseSessionLock(input.agentId, owner)
    }
  }

  private async processJob(job: DispatchJobPayload): Promise<void> {
    const replyCh = this.replyChannel(job.jobId)
    let lockAcquired = false
    let stopRenewal: (() => void) | null = null
    // Register active job BEFORE lock acquisition so cancels arriving while queued or waiting for lock are never lost.
    this.trackActiveJob(job.agentId, job.jobId)
    try {
      if (this.cancelledJobIds.has(job.jobId) || (await this.isCancelledByTombstone(job.agentId, job.enqueuedAt))) {
        await this.publishReply(replyCh, {
          ok: true,
          result: { text: '', agentId: job.agentId, steps: 0 },
        })
        return
      }

      lockAcquired = await this.acquireSessionLock(job.agentId, job.jobId)
      if (!lockAcquired) {
        this.errorCount += 1
        await this.publishReply(replyCh, {
          ok: false,
          error: `could not acquire distributed session lock for ${job.agentId}`,
        })
        return
      }

      if (this.cancelledJobIds.has(job.jobId) || (await this.isCancelledByTombstone(job.agentId, job.enqueuedAt))) {
        await this.publishReply(replyCh, {
          ok: true,
          result: { text: '', agentId: job.agentId, steps: 0 },
        })
        return
      }

      stopRenewal = this.startLockLeaseRenewal(job.agentId, job.jobId)
      const result = await this.executeTurnLocally({
        jobId: job.jobId,
        agentId: job.agentId,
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
      this.untrackActiveJob(job.agentId, job.jobId)
      stopRenewal?.()
      if (lockAcquired) await this.releaseSessionLock(job.agentId, job.jobId)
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
    jobId: string
    agentId: string
    prompt: string
    workspaceId?: string
    accountId?: string
    locale?: string
    traceId?: string
    clientRoute?: string
  }): Promise<{ text: string; agentId: string; steps?: number }> {
    const agents = getAgentsPort(this.ctx)
    if (!agents || (typeof agents.get !== 'function' && typeof agents.create !== 'function')) {
      throw new Error('agents service is not available on this host')
    }

    const execute = async () => {
      if (this.cancelledJobIds.has(input.jobId)) {
        return { text: '', agentId: input.agentId, steps: 0 }
      }
      const existing = agents.get?.(input.agentId)
      const handle = existing && typeof existing.send === 'function' ? existing : await agents.create?.(input.agentId)
      if (!handle || typeof handle.send !== 'function') {
        throw new Error(`unable to resolve agent handle for agent: ${input.agentId}`)
      }
      if (this.cancelledJobIds.has(input.jobId)) {
        handle.cancel?.()
        return { text: '', agentId: handle.agentId || input.agentId, steps: 0 }
      }
      const turn = await handle.send(input.prompt, input.locale ? { locale: input.locale } : undefined)
      return {
        text: String(turn?.text ?? ''),
        agentId: handle.agentId || input.agentId,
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
