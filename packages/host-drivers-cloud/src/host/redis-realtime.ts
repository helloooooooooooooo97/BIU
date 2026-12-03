import { randomBytes, randomUUID } from 'node:crypto'
import { Service, type Context } from 'cordis'
import type {
  RateLimitCheckResult,
  RealtimeBusPort,
  RealtimeMessage,
  WsTicketRecord,
} from '@biu/host-plugin-loader/ports'
import {
  RedisPubSubClient,
  RedisReplyError,
  RedisRespClient,
  type RedisConnectionOptions,
} from './redis-client.ts'

const DEFAULT_WS_TICKET_TTL_MS = 30_000
const MAX_WS_TICKET_TTL_MS = 2 * 60_000

export const GETDEL_FALLBACK_LUA = `
local v = redis.call('GET', KEYS[1])
if v then
  redis.call('DEL', KEYS[1])
end
return v
`.trim()

export const RATE_LIMIT_SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
local cutoff = now - windowMs
redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestScore = now
  if oldest and oldest[2] then
    oldestScore = tonumber(oldest[2]) or now
  end
  local retryAfterMs = math.max(1, oldestScore + windowMs - now)
  local retryAfterSec = math.max(1, math.ceil(retryAfterMs / 1000))
  redis.call('PEXPIRE', key, windowMs)
  return {0, 0, retryAfterSec}
end
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, windowMs)
local remaining = math.max(0, limit - (count + 1))
return {1, remaining, 0}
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
  keepAliveIntervalMs?: number
  reconnectBaseDelayMs?: number
  reconnectMaxDelayMs?: number
}

interface RealtimeEnvelope<T = unknown> {
  channel: string
  payload: T
  originNodeId: string
  ts: number
}

function normalizeRedisPrefix(raw: string | undefined): string {
  const trimmed = String(raw ?? '').trim()
  return trimmed || 'biu:'
}

export class RedisRealtimeDriver extends Service implements RealtimeBusPort {
  readonly driver = 'redis'
  readonly isDistributed = true
  readonly nodeId: string

  private readonly prefix: string
  private readonly cmdClient: RedisRespClient
  private readonly subClient: RedisPubSubClient
  private subscribers = new Map<string, Set<(message: RealtimeMessage<unknown>) => void>>()
  private redisUnsubs = new Map<string, () => void>()
  private supportsGetDel = true

  constructor(ctx: Context, config?: RedisRealtimeConfig) {
    super(ctx, 'realtime')
    const url = (config?.url ?? process.env.BIU_REDIS_URL ?? '').trim()
    if (!url) {
      throw new Error('BIU_REDIS_URL is required to initialize RedisRealtimeDriver')
    }
    this.nodeId = config?.nodeId?.trim() || randomUUID()
    this.prefix = normalizeRedisPrefix(config?.prefix ?? process.env.BIU_REDIS_PREFIX)

    const logger = ctx.logger('driver-realtime-redis')
    const connOpts: RedisConnectionOptions = {
      url,
      connectTimeoutMs: config?.connectTimeoutMs,
      commandTimeoutMs: config?.commandTimeoutMs,
      keepAliveIntervalMs: config?.keepAliveIntervalMs,
      reconnectBaseDelayMs: config?.reconnectBaseDelayMs,
      reconnectMaxDelayMs: config?.reconnectMaxDelayMs,
      onError: (err) => {
        logger.warn(`redis connection error: ${err.message}`)
      },
    }

    this.cmdClient = new RedisRespClient(connOpts)
    this.subClient = new RedisPubSubClient(connOpts)

    ctx.effect(() => {
      return () => {
        this.disposeClients()
      }
    }, 'driver-realtime-redis.dispose')
  }

  private disposeClients(): void {
    for (const unsub of this.redisUnsubs.values()) {
      unsub()
    }
    this.redisUnsubs.clear()
    this.subscribers.clear()
    this.subClient.close()
    this.cmdClient.close()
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
    // Immediate local delivery on the publishing node
    this.deliverLocal(channel, envelope)

    if (this.cmdClient.isClosed) return
    try {
      await this.cmdClient.command(['PUBLISH', this.redisChannel(channel), JSON.stringify(envelope)])
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.ctx.logger('driver-realtime-redis').warn(`redis publish failed (${channel}): ${msg}`)
    }
  }

  subscribe<T = unknown>(channel: string, handler: (message: RealtimeMessage<T>) => void): () => void {
    let set = this.subscribers.get(channel)
    const isFirst = !set
    if (!set) {
      set = new Set()
      this.subscribers.set(channel, set)
    }
    const wrapped = handler as (message: RealtimeMessage<unknown>) => void
    set.add(wrapped)

    if (isFirst) {
      const redisCh = this.redisChannel(channel)
      const unsubRedis = this.subClient.subscribe(redisCh, (_ch, raw) => {
        let parsed: RealtimeEnvelope<unknown>
        try {
          parsed = JSON.parse(raw) as RealtimeEnvelope<unknown>
        } catch {
          return
        }
        // Skip echo from our own node (already delivered synchronously in publish)
        if (parsed.originNodeId === this.nodeId) return
        this.deliverLocal(channel, {
          channel: parsed.channel || channel,
          payload: parsed.payload,
          originNodeId: parsed.originNodeId,
          ts: typeof parsed.ts === 'number' ? parsed.ts : Date.now(),
        })
      })
      this.redisUnsubs.set(channel, unsubRedis)
    }

    return () => {
      const current = this.subscribers.get(channel)
      if (!current) return
      current.delete(wrapped)
      if (current.size === 0) {
        this.subscribers.delete(channel)
        const unsubRedis = this.redisUnsubs.get(channel)
        if (unsubRedis) {
          this.redisUnsubs.delete(channel)
          unsubRedis()
        }
      }
    }
  }

  waitUntilSubscribed(channel: string, timeoutMs = 5_000): Promise<void> {
    return this.subClient.waitForSubscription(this.redisChannel(channel), timeoutMs)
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
    await this.cmdClient.command(['SET', `${this.prefix}wst:${ticket}`, JSON.stringify(record), 'PX', ttl])
    return { ticket, exp, workspaceId }
  }

  async consumeWsTicket(ticket: string, now = Date.now()): Promise<WsTicketRecord | null> {
    const key = ticket.trim()
    if (!key) return null
    const redisKey = `${this.prefix}wst:${key}`
    let raw: string | null = null

    if (this.supportsGetDel) {
      try {
        const res = await this.cmdClient.command<string | null>(['GETDEL', redisKey])
        raw = typeof res === 'string' ? res : null
      } catch (error) {
        if (error instanceof RedisReplyError && /unknown command/i.test(error.message)) {
          this.supportsGetDel = false
        } else {
          throw error
        }
      }
    }

    if (!this.supportsGetDel) {
      const res = await this.cmdClient.command<string | null>(['EVAL', GETDEL_FALLBACK_LUA, 1, redisKey])
      raw = typeof res === 'string' ? res : null
    }

    if (!raw) return null
    try {
      const entry = JSON.parse(raw) as WsTicketRecord
      if (!entry || typeof entry.exp !== 'number' || entry.exp <= now) return null
      return entry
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
    const redisKey = `${this.prefix}rl:${key}`

    const res = await this.cmdClient.command<unknown[]>([
      'EVAL',
      RATE_LIMIT_SLIDING_WINDOW_LUA,
      1,
      redisKey,
      now,
      windowMs,
      limit,
      member,
    ])

    const allowed = Number(res?.[0] ?? 0) === 1
    const remaining = Math.max(0, Number(res?.[1] ?? 0))
    const retryAfterSec = allowed ? 0 : Math.max(1, Number(res?.[2] ?? 1))
    return { allowed, remaining, retryAfterSec }
  }

  async setEphemeral(key: string, value: string, ttlMs: number): Promise<void> {
    const ttl = Math.max(1, Math.floor(ttlMs))
    await this.cmdClient.command(['SET', `${this.prefix}eph:${key}`, value, 'PX', ttl])
  }

  async getEphemeral(key: string): Promise<string | null> {
    const res = await this.cmdClient.command<string | null>(['GET', `${this.prefix}eph:${key}`])
    return typeof res === 'string' ? res : null
  }

  async deleteEphemeral(key: string): Promise<void> {
    await this.cmdClient.command(['DEL', `${this.prefix}eph:${key}`])
  }

  async acquireLock(key: string, owner: string, ttlMs: number): Promise<boolean> {
    const ttl = Math.max(1, Math.floor(ttlMs))
    const res = await this.cmdClient.command<string | null>([
      'SET',
      `${this.prefix}lock:${key}`,
      owner,
      'NX',
      'PX',
      ttl,
    ])
    return res === 'OK'
  }

  async releaseLock(key: string, owner: string): Promise<boolean> {
    const res = await this.cmdClient.command<number>([
      'EVAL',
      RELEASE_LOCK_LUA,
      1,
      `${this.prefix}lock:${key}`,
      owner,
    ])
    return Number(res) === 1
  }
}

export const name = 'driver-realtime-redis'
export const inject = [] as const

export function apply(ctx: Context, config?: RedisRealtimeConfig) {
  new RedisRealtimeDriver(ctx, config)
}
