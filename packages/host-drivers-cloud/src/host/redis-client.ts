import net from 'node:net'
import { Redis, ReplyError, type RedisOptions } from 'ioredis'

export type RespValue = string | number | null | RedisReplyError | RespValue[]

export class RedisReplyError extends Error {
  readonly raw: string

  constructor(message: string) {
    super(message)
    this.name = 'RedisReplyError'
    this.raw = message
  }
}

export interface RedisConnectionOptions {
  url?: string
  host?: string
  port?: number
  tls?: boolean
  rejectUnauthorized?: boolean
  username?: string
  password?: string
  db?: number
  connectTimeoutMs?: number
  commandTimeoutMs?: number
  keepAliveIntervalMs?: number
  reconnectBaseDelayMs?: number
  reconnectMaxDelayMs?: number
  onError?: (error: Error) => void
}

export interface ParsedRedisUrl {
  host: string
  port: number
  tls: boolean
  rejectUnauthorized: boolean
  username?: string
  password?: string
  db: number
}

export function parseRedisUrl(rawUrl: string): ParsedRedisUrl {
  const trimmed = String(rawUrl ?? '').trim()
  if (!trimmed) {
    throw new Error('Redis URL is required')
  }
  const normalized = trimmed.includes('://') ? trimmed : `redis://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch (error) {
    throw new Error(`Invalid Redis URL: ${rawUrl}`, { cause: error })
  }
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error(`Unsupported Redis protocol "${parsed.protocol}" (expected redis: or rediss:)`)
  }
  const host = parsed.hostname || '127.0.0.1'
  const port = parsed.port ? Number(parsed.port) : 6379
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid Redis port: ${parsed.port}`)
  }
  const tlsEnabled =
    parsed.protocol === 'rediss:' ||
    parsed.searchParams.get('tls') === '1' ||
    parsed.searchParams.get('tls') === 'true'
  const rejectParam = parsed.searchParams.get('rejectUnauthorized')
  const rejectUnauthorized = rejectParam === 'false' || rejectParam === '0' ? false : true
  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined

  let db = 0
  const pathDb = parsed.pathname.replace(/^\/+/, '').trim()
  const queryDb = parsed.searchParams.get('db')?.trim()
  const rawDb = pathDb || queryDb || ''
  if (rawDb) {
    const num = Number(rawDb)
    if (!Number.isInteger(num) || num < 0) {
      throw new Error(`Invalid Redis database index: ${rawDb}`)
    }
    db = num
  }

  return {
    host,
    port,
    tls: tlsEnabled,
    rejectUnauthorized,
    username,
    password,
    db,
  }
}

interface ResolvedRedisOptions {
  host: string
  port: number
  tls: boolean
  rejectUnauthorized: boolean
  username?: string
  password?: string
  db: number
  connectTimeoutMs: number
  commandTimeoutMs: number
  keepAliveIntervalMs: number
  reconnectBaseDelayMs: number
  reconnectMaxDelayMs: number
  onError?: (error: Error) => void
}

function resolveOptions(opts: RedisConnectionOptions): ResolvedRedisOptions {
  const fromUrl = opts.url ? parseRedisUrl(opts.url) : null
  return {
    host: opts.host ?? fromUrl?.host ?? '127.0.0.1',
    port: opts.port ?? fromUrl?.port ?? 6379,
    tls: opts.tls ?? fromUrl?.tls ?? false,
    rejectUnauthorized: opts.rejectUnauthorized ?? fromUrl?.rejectUnauthorized ?? true,
    username: opts.username ?? fromUrl?.username,
    password: opts.password ?? fromUrl?.password,
    db: opts.db ?? fromUrl?.db ?? 0,
    connectTimeoutMs: Math.max(250, opts.connectTimeoutMs ?? 5_000),
    commandTimeoutMs: Math.max(0, opts.commandTimeoutMs ?? 10_000),
    keepAliveIntervalMs: Math.max(0, opts.keepAliveIntervalMs ?? 30_000),
    reconnectBaseDelayMs: Math.max(25, opts.reconnectBaseDelayMs ?? 100),
    reconnectMaxDelayMs: Math.max(100, opts.reconnectMaxDelayMs ?? 5_000),
    onError: opts.onError,
  }
}

export function createRedisOptions(
  options: RedisConnectionOptions,
  overrides?: Partial<RedisOptions>,
): RedisOptions {
  const resolved = resolveOptions(options)
  const tlsConfig = resolved.tls
    ? {
        rejectUnauthorized: resolved.rejectUnauthorized,
        ...(net.isIP(resolved.host) ? {} : { servername: resolved.host }),
      }
    : undefined

  return {
    host: resolved.host,
    port: resolved.port,
    ...(resolved.username !== undefined ? { username: resolved.username } : {}),
    ...(resolved.password !== undefined ? { password: resolved.password } : {}),
    db: resolved.db,
    ...(tlsConfig ? { tls: tlsConfig } : {}),
    protocol: 2,
    connectTimeout: resolved.connectTimeoutMs,
    ...(resolved.commandTimeoutMs > 0 ? { commandTimeout: resolved.commandTimeoutMs } : {}),
    keepAlive: resolved.keepAliveIntervalMs,
    noDelay: true,
    lazyConnect: true,
    enableReadyCheck: false,
    disableClientInfo: true,
    maintNotifications: 'disabled',
    maxRetriesPerRequest: null,
    retryStrategy: (times: number) => {
      const exp = Math.min(
        resolved.reconnectMaxDelayMs,
        resolved.reconnectBaseDelayMs * 2 ** Math.min(Math.max(0, times - 1), 8),
      )
      const jitter = Math.floor(Math.random() * Math.min(100, exp * 0.25))
      return exp + jitter
    },
    ...overrides,
  }
}

function normalizeRedisError(error: unknown): Error {
  if (error instanceof RedisReplyError) return error
  if (error instanceof Error && (error instanceof ReplyError || error.name === 'ReplyError')) {
    return new RedisReplyError(error.message)
  }
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * Redis command client backed by `ioredis`, supporting URL/TLS/auth/db,
 * pipelining, Lua scripts, blocking commands, per-command timeouts, and auto-reconnect.
 */
export class RedisRespClient {
  private readonly redis: Redis
  private readonly onError?: (error: Error) => void
  private closed = false

  constructor(options: RedisConnectionOptions) {
    this.onError = options.onError
    this.redis = new Redis(createRedisOptions(options))
    this.redis.on('error', (error: Error) => {
      if (this.closed) return
      this.onError?.(error)
    })
  }

  get client(): Redis {
    return this.redis
  }

  get isReady(): boolean {
    return !this.closed && this.redis.status === 'ready'
  }

  get isClosed(): boolean {
    return this.closed
  }

  async connect(): Promise<void> {
    if (this.closed) {
      throw new Error('Redis client is closed')
    }
    if (this.redis.status === 'ready') {
      return
    }
    if (this.redis.status === 'wait') {
      await this.redis.connect()
      return
    }
    await new Promise<void>((resolve, reject) => {
      const onReady = () => {
        cleanup()
        resolve()
      }
      const onEnd = () => {
        cleanup()
        reject(new Error('Redis client closed'))
      }
      const cleanup = () => {
        this.redis.off('ready', onReady)
        this.redis.off('end', onEnd)
      }
      this.redis.once('ready', onReady)
      this.redis.once('end', onEnd)
    })
  }

  async command<T = RespValue>(
    args: readonly (string | number | Buffer)[],
    opts?: { timeoutMs?: number },
  ): Promise<T> {
    if (this.closed) {
      throw new Error('Redis client is closed')
    }
    if (args.length === 0) {
      throw new Error('Redis command requires at least one argument')
    }
    const [cmd, ...rest] = args
    const callPromise = this.redis.call(String(cmd), ...rest) as Promise<T>

    const timeoutMs = opts?.timeoutMs
    let timedPromise: Promise<T> = callPromise
    let timer: ReturnType<typeof setTimeout> | null = null
    if (timeoutMs && timeoutMs > 0) {
      timedPromise = Promise.race([
        callPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timer = null
            reject(new Error(`Redis command timed out after ${timeoutMs}ms`))
          }, timeoutMs)
          timer.unref?.()
        }),
      ])
    }

    try {
      return await timedPromise
    } catch (error) {
      throw normalizeRedisError(error)
    } finally {
      if (timer) {
        clearTimeout(timer)
      }
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.redis.disconnect(false)
  }
}

export type PubSubMessageHandler = (channel: string, payload: string) => void

/**
 * Dedicated Redis Pub/Sub connection backed by `ioredis` with automatic
 * re-subscription across reconnects.
 */
export class RedisPubSubClient {
  private readonly redis: Redis
  private readonly onError?: (error: Error) => void
  private readonly channels = new Map<string, Set<PubSubMessageHandler>>()
  private readonly pendingSubs = new Set<string>()
  private readonly confirmedChannels = new Set<string>()
  private readonly subAckWaiters = new Map<string, Array<{ resolve: () => void; reject: (err: Error) => void }>>()
  private closed = false

  constructor(options: RedisConnectionOptions) {
    this.onError = options.onError
    this.redis = new Redis(
      createRedisOptions(options, {
        commandTimeout: undefined,
        autoResubscribe: true,
      }),
    )

    this.redis.on('error', (error: Error) => {
      if (this.closed) return
      this.onError?.(error)
    })

    this.redis.on('close', () => {
      this.confirmedChannels.clear()
    })

    this.redis.on('ready', () => {
      if (this.closed) return
      for (const channel of this.channels.keys()) {
        if (!this.pendingSubs.has(channel)) {
          this.markChannelConfirmed(channel)
        }
      }
    })

    this.redis.on('message', (channel: string, payload: string) => {
      if (this.closed) return
      const handlers = this.channels.get(channel)
      if (!handlers?.size) return
      for (const handler of [...handlers]) {
        try {
          handler(channel, payload)
        } catch (error) {
          this.onError?.(error instanceof Error ? error : new Error(String(error)))
        }
      }
    })
  }

  private markChannelConfirmed(channel: string): void {
    if (this.closed || !this.channels.has(channel)) return
    this.confirmedChannels.add(channel)
    const waiters = this.subAckWaiters.get(channel)
    if (waiters) {
      this.subAckWaiters.delete(channel)
      for (const waiter of waiters) waiter.resolve()
    }
  }

  get client(): Redis {
    return this.redis
  }

  get isReady(): boolean {
    return !this.closed && this.redis.status === 'ready'
  }

  subscribe(channel: string, handler: PubSubMessageHandler): () => void {
    if (this.closed) {
      return () => undefined
    }
    let set = this.channels.get(channel)
    const isFirst = !set
    if (!set) {
      set = new Set()
      this.channels.set(channel, set)
    }
    set.add(handler)

    if (isFirst) {
      this.pendingSubs.add(channel)
      void this.redis
        .subscribe(channel)
        .then(() => {
          this.pendingSubs.delete(channel)
          this.markChannelConfirmed(channel)
        })
        .catch((error: unknown) => {
          this.pendingSubs.delete(channel)
          if (this.closed) return
          this.onError?.(normalizeRedisError(error))
        })
    }

    return () => {
      const current = this.channels.get(channel)
      if (!current) return
      current.delete(handler)
      if (current.size === 0) {
        this.channels.delete(channel)
        this.pendingSubs.delete(channel)
        this.confirmedChannels.delete(channel)
        if (!this.closed) {
          void this.redis.unsubscribe(channel).catch(() => undefined)
        }
      }
    }
  }

  /**
   * Resolves once Redis has acknowledged `SUBSCRIBE <channel>` on the active connection.
   */
  waitForSubscription(channel: string, timeoutMs = 5_000): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error('Redis Pub/Sub client is closed'))
    }
    if (this.isReady && this.confirmedChannels.has(channel)) {
      return Promise.resolve()
    }

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = this.subAckWaiters.get(channel)
        if (list) {
          const idx = list.indexOf(waiter)
          if (idx !== -1) list.splice(idx, 1)
          if (list.length === 0) this.subAckWaiters.delete(channel)
        }
        reject(new Error(`Timed out waiting for Redis SUBSCRIBE ack on "${channel}"`))
      }, timeoutMs)
      timer.unref?.()

      const waiter = {
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
        reject: (err: Error) => {
          clearTimeout(timer)
          reject(err)
        },
      }
      let list = this.subAckWaiters.get(channel)
      if (!list) {
        list = []
        this.subAckWaiters.set(channel, list)
      }
      list.push(waiter)
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    const err = new Error('Redis Pub/Sub client closed')
    for (const list of this.subAckWaiters.values()) {
      for (const waiter of list) waiter.reject(err)
    }
    this.subAckWaiters.clear()
    this.channels.clear()
    this.confirmedChannels.clear()
    this.redis.disconnect(false)
  }
}
