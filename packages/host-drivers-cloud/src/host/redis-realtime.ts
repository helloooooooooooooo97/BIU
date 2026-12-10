import { randomBytes, randomUUID } from 'node:crypto'
import { Redis, ReplyError, type RedisOptions } from 'ioredis'
import { Service, type Context } from 'cordis'
import {
  getObservabilityPort,
  type ObservabilityPort,
  type RateLimitCheckResult,
  type RealtimeBusPort,
  type RealtimeMessage,
  type WsTicketRecord,
} from '@biu/host-runtime/ports'

const DEFAULT_WS_TICKET_TTL_MS = 30_000
const MAX_WS_TICKET_TTL_MS = 2 * 60_000

export const GETDEL_FALLBACK_LUA = `
local v = redis.call('GET', KEYS[1])
if v then redis.call('DEL', KEYS[1]) end
return v
`.trim()

export const RATE_LIMIT_SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - windowMs)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestScore = (oldest and oldest[2]) and tonumber(oldest[2]) or now
  local retryAfterSec = math.max(1, math.ceil(math.max(1, oldestScore + windowMs - now) / 1000))
  redis.call('PEXPIRE', key, windowMs)
  return {0, 0, retryAfterSec}
end
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, windowMs)
return {1, math.max(0, limit - (count + 1)), 0}
`.trim()

export const RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`.trim()

export interface RedisRealtimeConfig {
  url?: string
  prefix?: string
  nodeId?: string
  connectTimeoutMs?: number
  commandTimeoutMs?: number
  createClient?: (url: string, options: RedisOptions) => Redis
}

interface RealtimeEnvelope<T = unknown> {
  channel: string
  payload: T
  originNodeId: string
  ts: number
}

export function openRedisClient(
  url: string,
  options: RedisOptions,
  createClient?: (url: string, options: RedisOptions) => Redis,
  onError?: (err: Error) => void,
): Redis {
  const needsInsecureTls =
    url.startsWith('rediss://') && /[?&]rejectUnauthorized=(?:false|0)(?:&|$)/.test(url)
  const merged: RedisOptions = {
    lazyConnect: true,
    enableReadyCheck: false,
    maxRetriesPerRequest: null,
    ...(needsInsecureTls ? { tls: { rejectUnauthorized: false } } : {}),
    ...options,
  }
  const client = createClient ? createClient(url, merged) : new Redis(url, merged)
  if (onError) client.on('error', onError)
  return client
}

export class RedisRealtimeDriver extends Service implements RealtimeBusPort {
  readonly driver = 'redis'
  readonly isDistributed = true
  readonly nodeId: string

  private readonly prefix: string
  private readonly cmd: Redis
  private readonly sub: Redis
  private readonly subscribers = new Map<string, Set<(message: RealtimeMessage<unknown>) => void>>()
  private supportsGetDel = true
  private disposed = false
  private cmdConnected = false
  private subConnected = false
  private publishedCount = 0
  private publishErrorCount = 0
  private receivedCount = 0
  private reconnectCount = 0

  constructor(ctx: Context, config?: RedisRealtimeConfig) {
    super(ctx, 'realtime')
    const url = (config?.url ?? process.env.BIU_REDIS_URL ?? '').trim()
    if (!url) {
      throw new Error('BIU_REDIS_URL is required to initialize RedisRealtimeDriver')
    }
    this.nodeId = config?.nodeId?.trim() || randomUUID()
    this.prefix = String(config?.prefix ?? process.env.BIU_REDIS_PREFIX ?? '').trim() || 'biu:'

    const logger = ctx.logger('driver-realtime-redis')
    const onError = (err: Error) => {
      if (!this.disposed) logger.warn(`redis connection error: ${err.message}`)
    }
    const baseOpts: RedisOptions = {
      connectTimeout: Math.max(250, config?.connectTimeoutMs ?? 5_000),
      ...(config?.commandTimeoutMs ? { commandTimeout: config.commandTimeoutMs } : { commandTimeout: 10_000 }),
    }

    this.cmd = openRedisClient(url, baseOpts, config?.createClient, onError)
    this.sub = openRedisClient(
      url,
      { ...baseOpts, commandTimeout: undefined, autoResubscribe: true },
      config?.createClient,
      onError,
    )

    const trackConnection = (client: Redis, setConnected: (connected: boolean) => void) => {
      client.on('connect', () => {
        if (!this.disposed) setConnected(true)
      })
      client.on('ready', () => {
        if (!this.disposed) setConnected(true)
      })
      client.on('reconnecting', () => {
        setConnected(false)
        if (!this.disposed) this.reconnectCount += 1
      })
      client.on('close', () => setConnected(false))
      client.on('end', () => setConnected(false))
    }
    trackConnection(this.cmd, (connected) => {
      this.cmdConnected = connected
    })
    trackConnection(this.sub, (connected) => {
      this.subConnected = connected
    })

    const channelPrefix = `${this.prefix}ch:`
    this.sub.on('message', (redisCh: string, raw: string) => {
      if (this.disposed || !redisCh.startsWith(channelPrefix)) return
      const channel = redisCh.slice(channelPrefix.length)
      let parsed: RealtimeEnvelope<unknown>
      try {
        parsed = JSON.parse(raw) as RealtimeEnvelope<unknown>
      } catch {
        return
      }
      if (parsed.originNodeId === this.nodeId) return
      this.receivedCount += 1
      this.deliverLocal(channel, {
        channel: parsed.channel || channel,
        payload: parsed.payload,
        originNodeId: parsed.originNodeId,
        ts: typeof parsed.ts === 'number' ? parsed.ts : Date.now(),
      })
    })

    ctx.effect(() => {
      return () => {
        this.disposed = true
        this.cmdConnected = false
        this.subConnected = false
        this.subscribers.clear()
        this.sub.disconnect(false)
        this.cmd.disconnect(false)
      }
    }, 'driver-realtime-redis.dispose')

    let attachedObs: ObservabilityPort | undefined
    let detachObs: (() => void) | undefined
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachObs?.()
      attachedObs = obs
      detachObs = obs.registerGauge('redisRealtime', () => this.getGaugeStats())
    }
    ctx.effect(() => {
      bindObs(getObservabilityPort(ctx))
      return () => {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }, 'driver-realtime-redis.observability')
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
    published: number
    publishErrors: number
    received: number
    subscribedChannels: number
    reconnects: number
  } {
    const connected =
      this.isClientConnected(this.cmd, this.cmdConnected) || this.isClientConnected(this.sub, this.subConnected)
        ? 1
        : 0
    return {
      connected,
      published: this.publishedCount,
      publishErrors: this.publishErrorCount,
      received: this.receivedCount,
      subscribedChannels: this.subscribers.size,
      reconnects: this.reconnectCount,
    }
  }

  private redisChannel(channel: string): string {
    return `${this.prefix}ch:${channel}`
  }

  private deliverLocal<T>(channel: string, message: RealtimeMessage<T>): void {
    const handlers = this.subscribers.get(channel)
    if (!handlers?.size) return
    for (const handler of [...handlers]) {
      try {
        handler(message as RealtimeMessage<unknown>)
      } catch (error) {
        this.ctx.logger('driver-realtime-redis').error(error)
      }
    }
  }

  async publish<T = unknown>(channel: string, payload: T): Promise<void> {
    const envelope: RealtimeEnvelope<T> = {
      channel,
      payload,
      originNodeId: this.nodeId,
      ts: Date.now(),
    }
    this.deliverLocal(channel, envelope)
    if (this.disposed) return
    try {
      await this.cmd.publish(this.redisChannel(channel), JSON.stringify(envelope))
      this.publishedCount += 1
    } catch (error) {
      this.publishErrorCount += 1
      const msg = error instanceof Error ? error.message : String(error)
      this.ctx.logger('driver-realtime-redis').warn(`redis publish failed (${channel}): ${msg}`)
    }
  }

  subscribe<T = unknown>(channel: string, handler: (message: RealtimeMessage<T>) => void): () => void {
    if (this.disposed) return () => {}
    let set = this.subscribers.get(channel)
    const isFirst = !set
    if (!set) {
      set = new Set()
      this.subscribers.set(channel, set)
    }
    const wrapped = handler as (message: RealtimeMessage<unknown>) => void
    set.add(wrapped)

    if (isFirst && !this.disposed) {
      void this.sub.subscribe(this.redisChannel(channel)).catch((err: unknown) => {
        if (!this.disposed) {
          this.ctx.logger('driver-realtime-redis').warn(`redis subscribe failed (${channel}): ${String(err)}`)
        }
      })
    }

    return () => {
      const current = this.subscribers.get(channel)
      if (!current) return
      current.delete(wrapped)
      if (current.size === 0) {
        this.subscribers.delete(channel)
        if (!this.disposed) {
          void this.sub.unsubscribe(this.redisChannel(channel)).catch(() => undefined)
        }
      }
    }
  }

  async issueWsTicket(input: {
    accountId: string
    workspaceId: string
    sessionToken: string
    ttlMs?: number
    now?: number
  }): Promise<{ ticket: string; exp: number; workspaceId: string }> {
    const accountId = input.accountId.trim()
    const workspaceId = input.workspaceId.trim()
    const sessionToken = input.sessionToken.trim()
    if (!accountId || !workspaceId) {
      throw new Error('accountId and workspaceId are required to issue ws ticket')
    }
    const now = input.now ?? Date.now()
    const ttl = Math.max(1_000, Math.min(Math.floor(input.ttlMs ?? DEFAULT_WS_TICKET_TTL_MS), MAX_WS_TICKET_TTL_MS))
    const exp = now + ttl
    const ticket = `biu_wst_${randomBytes(24).toString('base64url')}`
    const record: WsTicketRecord = { accountId, workspaceId, sessionToken, exp }
    await this.cmd.set(`${this.prefix}wst:${ticket}`, JSON.stringify(record), 'PX', ttl)
    return { ticket, exp, workspaceId }
  }

  async consumeWsTicket(ticket: string, now = Date.now()): Promise<WsTicketRecord | null> {
    const key = ticket.trim()
    if (!key) return null
    const redisKey = `${this.prefix}wst:${key}`
    let raw: string | null = null

    if (this.supportsGetDel) {
      try {
        const res = await this.cmd.getdel(redisKey)
        raw = typeof res === 'string' ? res : null
      } catch (error) {
        const isUnknownCmd =
          error instanceof Error &&
          (error instanceof ReplyError || error.name === 'ReplyError') &&
          /unknown command/i.test(error.message)
        if (isUnknownCmd) {
          this.supportsGetDel = false
        } else {
          throw error
        }
      }
    }

    if (!this.supportsGetDel) {
      const res = await this.cmd.eval(GETDEL_FALLBACK_LUA, 1, redisKey)
      raw = typeof res === 'string' ? res : null
    }

    if (!raw) return null
    try {
      const entry = JSON.parse(raw) as WsTicketRecord
      return entry && typeof entry.exp === 'number' && entry.exp > now ? entry : null
    } catch {
      return null
    }
  }

  async checkRateLimit(
    key: string,
    opts: { windowMs: number; maxAttempts: number; now?: number },
  ): Promise<RateLimitCheckResult> {
    const limit = opts.maxAttempts
    if (limit <= 0) {
      return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSec: 0 }
    }
    const now = opts.now ?? Date.now()
    const windowMs = Math.max(1, Math.floor(opts.windowMs))
    const member = `${now}:${randomBytes(6).toString('hex')}`
    const res = (await this.cmd.eval(
      RATE_LIMIT_SLIDING_WINDOW_LUA,
      1,
      `${this.prefix}rl:${key}`,
      now,
      windowMs,
      limit,
      member,
    )) as unknown[]

    const allowed = Number(res?.[0] ?? 0) === 1
    const remaining = Math.max(0, Number(res?.[1] ?? 0))
    const retryAfterSec = allowed ? 0 : Math.max(1, Number(res?.[2] ?? 1))
    return { allowed, remaining, retryAfterSec }
  }

  async setEphemeral(key: string, value: string, ttlMs: number): Promise<void> {
    await this.cmd.set(`${this.prefix}eph:${key}`, value, 'PX', Math.max(1, Math.floor(ttlMs)))
  }

  async getEphemeral(key: string): Promise<string | null> {
    const res = await this.cmd.get(`${this.prefix}eph:${key}`)
    return typeof res === 'string' ? res : null
  }

  async deleteEphemeral(key: string): Promise<void> {
    await this.cmd.del(`${this.prefix}eph:${key}`)
  }

  async acquireLock(key: string, owner: string, ttlMs: number): Promise<boolean> {
    const res = await this.cmd.set(`${this.prefix}lock:${key}`, owner, 'PX', Math.max(1, Math.floor(ttlMs)), 'NX')
    return res === 'OK'
  }

  async releaseLock(key: string, owner: string): Promise<boolean> {
    const res = await this.cmd.eval(RELEASE_LOCK_LUA, 1, `${this.prefix}lock:${key}`, owner)
    return Number(res) === 1
  }
}

export const name = 'driver-realtime-redis'
export const inject = [] as const

export function apply(ctx: Context, config?: RedisRealtimeConfig) {
  new RedisRealtimeDriver(ctx, config)
}
