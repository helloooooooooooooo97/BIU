import net from 'node:net'
import tls from 'node:tls'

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
  const tlsEnabled = parsed.protocol === 'rediss:' || parsed.searchParams.get('tls') === '1' || parsed.searchParams.get('tls') === 'true'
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

const CRLF = Buffer.from('\r\n', 'ascii')

export function encodeRespCommand(args: readonly (string | number | Buffer)[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'ascii')]
  for (const arg of args) {
    const payload = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg), 'utf8')
    parts.push(Buffer.from(`$${payload.length}\r\n`, 'ascii'), payload, CRLF)
  }
  return Buffer.concat(parts)
}

type ParseAttempt =
  | { complete: false }
  | { complete: true; value: RespValue; nextOffset: number }

function findCrlf(buf: Buffer, start: number): number {
  for (let i = start; i < buf.length - 1; i += 1) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) {
      return i
    }
  }
  return -1
}

function tryParseResp(buf: Buffer, offset: number): ParseAttempt {
  if (offset >= buf.length) return { complete: false }
  const prefix = buf[offset]
  const lineEnd = findCrlf(buf, offset + 1)
  if (lineEnd === -1) return { complete: false }

  switch (prefix) {
    case 0x2b: {
      // '+' Simple String
      return {
        complete: true,
        value: buf.toString('utf8', offset + 1, lineEnd),
        nextOffset: lineEnd + 2,
      }
    }
    case 0x2d: {
      // '-' Error
      return {
        complete: true,
        value: new RedisReplyError(buf.toString('utf8', offset + 1, lineEnd)),
        nextOffset: lineEnd + 2,
      }
    }
    case 0x3a: {
      // ':' Integer
      const raw = buf.toString('ascii', offset + 1, lineEnd)
      const num = Number(raw)
      if (!Number.isFinite(num)) {
        throw new Error(`Invalid RESP integer: ${raw}`)
      }
      return {
        complete: true,
        value: num,
        nextOffset: lineEnd + 2,
      }
    }
    case 0x24: {
      // '$' Bulk String
      const lenStr = buf.toString('ascii', offset + 1, lineEnd)
      const len = Number(lenStr)
      if (!Number.isInteger(len) || len < -1) {
        throw new Error(`Invalid RESP bulk string length: ${lenStr}`)
      }
      if (len === -1) {
        return {
          complete: true,
          value: null,
          nextOffset: lineEnd + 2,
        }
      }
      const dataStart = lineEnd + 2
      const dataEnd = dataStart + len
      if (buf.length < dataEnd + 2) {
        return { complete: false }
      }
      return {
        complete: true,
        value: buf.toString('utf8', dataStart, dataEnd),
        nextOffset: dataEnd + 2,
      }
    }
    case 0x2a: {
      // '*' Array
      const countStr = buf.toString('ascii', offset + 1, lineEnd)
      const count = Number(countStr)
      if (!Number.isInteger(count) || count < -1) {
        throw new Error(`Invalid RESP array length: ${countStr}`)
      }
      if (count === -1) {
        return {
          complete: true,
          value: null,
          nextOffset: lineEnd + 2,
        }
      }
      const items: RespValue[] = new Array(count)
      let cursor = lineEnd + 2
      for (let i = 0; i < count; i += 1) {
        const elem = tryParseResp(buf, cursor)
        if (!elem.complete) return { complete: false }
        items[i] = elem.value
        cursor = elem.nextOffset
      }
      return {
        complete: true,
        value: items,
        nextOffset: cursor,
      }
    }
    default: {
      // Inline fallback (rare, e.g., simple text status)
      throw new Error(`Unexpected RESP prefix byte: 0x${prefix.toString(16)}`)
    }
  }
}

export class RespParser {
  private buffer: Buffer = Buffer.alloc(0)
  private offset = 0

  feed(chunk: Buffer): RespValue[] {
    if (chunk.length === 0) return []
    if (this.offset === 0 && this.buffer.length === 0) {
      this.buffer = chunk
    } else {
      const remaining = this.offset > 0 ? this.buffer.subarray(this.offset) : this.buffer
      this.buffer = Buffer.concat([remaining, chunk])
      this.offset = 0
    }

    const values: RespValue[] = []
    while (this.offset < this.buffer.length) {
      const result = tryParseResp(this.buffer, this.offset)
      if (!result.complete) break
      values.push(result.value)
      this.offset = result.nextOffset
    }

    if (this.offset === this.buffer.length) {
      this.buffer = Buffer.alloc(0)
      this.offset = 0
    } else if (this.offset > 64 * 1024) {
      this.buffer = Buffer.from(this.buffer.subarray(this.offset))
      this.offset = 0
    }

    return values
  }

  reset(): void {
    this.buffer = Buffer.alloc(0)
    this.offset = 0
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
    commandTimeoutMs: Math.max(250, opts.commandTimeoutMs ?? 10_000),
    keepAliveIntervalMs: Math.max(0, opts.keepAliveIntervalMs ?? 30_000),
    reconnectBaseDelayMs: Math.max(25, opts.reconnectBaseDelayMs ?? 100),
    reconnectMaxDelayMs: Math.max(100, opts.reconnectMaxDelayMs ?? 5_000),
    onError: opts.onError,
  }
}

interface PendingCommand {
  payload: Buffer
  resolve: (value: RespValue) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | null
  sent: boolean
}

function createSocket(opts: ResolvedRedisOptions): net.Socket {
  const sock = opts.tls
    ? tls.connect({
        host: opts.host,
        port: opts.port,
        servername: net.isIP(opts.host) ? undefined : opts.host,
        rejectUnauthorized: opts.rejectUnauthorized,
      })
    : net.createConnection({
        host: opts.host,
        port: opts.port,
      })
  sock.setNoDelay(true)
  sock.setKeepAlive(true, 15_000)
  return sock
}

/**
 * Zero-dependency native TCP/TLS RESP2 Redis client supporting pipelining,
 * auth, DB select, per-command timeouts, keepalive PING, and capped reconnect.
 */
export class RedisRespClient {
  private readonly opts: ResolvedRedisOptions
  private socket: net.Socket | null = null
  private parser = new RespParser()
  private state: 'idle' | 'connecting' | 'handshaking' | 'ready' | 'closed' = 'idle'
  private pendingQueue: PendingCommand[] = []
  private inFlight: PendingCommand[] = []
  private handshakeQueue: PendingCommand[] = []
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private readyWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = []

  constructor(options: RedisConnectionOptions) {
    this.opts = resolveOptions(options)
  }

  get isReady(): boolean {
    return this.state === 'ready'
  }

  get isClosed(): boolean {
    return this.state === 'closed'
  }

  connect(): Promise<void> {
    if (this.state === 'closed') {
      return Promise.reject(new Error('Redis client is closed'))
    }
    if (this.state === 'ready') {
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      this.readyWaiters.push({ resolve, reject })
      this.ensureSocket()
    })
  }

  command<T = RespValue>(
    args: readonly (string | number | Buffer)[],
    opts?: { timeoutMs?: number },
  ): Promise<T> {
    if (this.state === 'closed') {
      return Promise.reject(new Error('Redis client is closed'))
    }
    const payload = encodeRespCommand(args)
    const timeoutMs = opts?.timeoutMs ?? this.opts.commandTimeoutMs

    return new Promise<T>((resolve, reject) => {
      const entry: PendingCommand = {
        payload,
        resolve: resolve as (value: RespValue) => void,
        reject,
        timer: null,
        sent: false,
      }

      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          entry.timer = null
          const err = new Error(`Redis command timed out after ${timeoutMs}ms`)
          if (entry.sent) {
            const idx = this.inFlight.indexOf(entry)
            if (idx !== -1) this.inFlight.splice(idx, 1)
            entry.reject(err)
            // Destroy socket to prevent RESP reply stream desynchronization
            this.handleDisconnect(err)
          } else {
            const idx = this.pendingQueue.indexOf(entry)
            if (idx !== -1) this.pendingQueue.splice(idx, 1)
            entry.reject(err)
          }
        }, timeoutMs)
        entry.timer.unref?.()
      }

      if (this.state === 'ready' && this.socket && !this.socket.destroyed) {
        entry.sent = true
        this.inFlight.push(entry)
        this.socket.write(payload)
      } else {
        this.pendingQueue.push(entry)
        this.ensureSocket()
      }
    })
  }

  close(): void {
    if (this.state === 'closed') return
    this.state = 'closed'
    this.clearTimers()
    const closeErr = new Error('Redis client closed')

    const sock = this.socket
    this.socket = null
    if (sock) {
      sock.removeAllListeners()
      sock.destroy()
    }

    this.rejectAll(this.handshakeQueue, closeErr)
    this.rejectAll(this.inFlight, closeErr)
    this.rejectAll(this.pendingQueue, closeErr)
    for (const waiter of this.readyWaiters.splice(0)) {
      waiter.reject(closeErr)
    }
    this.parser.reset()
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer)
      this.keepAliveTimer = null
    }
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
  }

  private rejectAll(list: PendingCommand[], error: Error): void {
    for (const entry of list.splice(0)) {
      if (entry.timer) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
      entry.reject(error)
    }
  }

  private ensureSocket(): void {
    if (this.state === 'closed' || this.state === 'connecting' || this.state === 'handshaking' || this.state === 'ready') {
      return
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.state = 'connecting'
    this.parser.reset()

    const sock = createSocket(this.opts)
    this.socket = sock

    this.connectTimer = setTimeout(() => {
      this.connectTimer = null
      if (this.socket === sock && (this.state === 'connecting' || this.state === 'handshaking')) {
        const err = new Error(`Redis connect timed out after ${this.opts.connectTimeoutMs}ms`)
        this.handleDisconnect(err)
      }
    }, this.opts.connectTimeoutMs)
    this.connectTimer.unref?.()

    const connectEvent = this.opts.tls ? 'secureConnect' : 'connect'
    sock.once(connectEvent, () => {
      if (this.socket !== sock || this.state === 'closed') return
      this.state = 'handshaking'
      void this.runHandshake(sock)
    })

    sock.on('data', (chunk: Buffer) => {
      if (this.socket !== sock || this.state === 'closed') return
      let replies: RespValue[]
      try {
        replies = this.parser.feed(chunk)
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error))
        this.opts.onError?.(err)
        this.handleDisconnect(err)
        return
      }
      for (const reply of replies) {
        this.dispatchReply(reply)
      }
    })

    sock.on('error', (error: Error) => {
      if (this.socket !== sock) return
      this.opts.onError?.(error)
      this.handleDisconnect(error)
    })

    sock.on('close', () => {
      if (this.socket !== sock) return
      this.handleDisconnect(new Error('Redis connection closed'))
    })
  }

  private sendHandshakeCommand(sock: net.Socket, args: readonly (string | number)[]): Promise<RespValue> {
    return new Promise<RespValue>((resolve, reject) => {
      const payload = encodeRespCommand(args)
      const entry: PendingCommand = { payload, resolve, reject, timer: null, sent: true }
      this.handshakeQueue.push(entry)
      sock.write(payload)
    })
  }

  private async runHandshake(sock: net.Socket): Promise<void> {
    try {
      if (this.opts.password !== undefined) {
        if (this.opts.username) {
          try {
            await this.sendHandshakeCommand(sock, ['AUTH', this.opts.username, this.opts.password])
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error)
            if (this.opts.username === 'default' && /wrong number of arguments/i.test(msg)) {
              await this.sendHandshakeCommand(sock, ['AUTH', this.opts.password])
            } else {
              throw error
            }
          }
        } else {
          await this.sendHandshakeCommand(sock, ['AUTH', this.opts.password])
        }
      }
      if (this.opts.db > 0) {
        await this.sendHandshakeCommand(sock, ['SELECT', this.opts.db])
      }
      if (this.socket !== sock || this.state === 'closed') return
      if (this.connectTimer) {
        clearTimeout(this.connectTimer)
        this.connectTimer = null
      }
      this.reconnectAttempt = 0
      this.state = 'ready'
      this.startKeepAlive()
      for (const waiter of this.readyWaiters.splice(0)) {
        waiter.resolve()
      }
      this.flushPendingQueue()
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      this.opts.onError?.(err)
      this.handleDisconnect(err)
    }
  }

  private flushPendingQueue(): void {
    if (this.state !== 'ready' || !this.socket || this.socket.destroyed) return
    while (this.pendingQueue.length > 0) {
      const entry = this.pendingQueue.shift()!
      entry.sent = true
      this.inFlight.push(entry)
      this.socket.write(entry.payload)
    }
  }

  private dispatchReply(reply: RespValue): void {
    const queue = this.handshakeQueue.length > 0 ? this.handshakeQueue : this.inFlight
    const entry = queue.shift()
    if (!entry) return
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    if (reply instanceof RedisReplyError) {
      entry.reject(reply)
    } else {
      entry.resolve(reply)
    }
  }

  private startKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer)
      this.keepAliveTimer = null
    }
    if (this.opts.keepAliveIntervalMs <= 0) return
    this.keepAliveTimer = setInterval(() => {
      if (this.state !== 'ready' || this.inFlight.length > 0) return
      this.command(['PING'], { timeoutMs: Math.min(this.opts.commandTimeoutMs, 5_000) }).catch(() => {
        // Disconnect handler triggers reconnect if PING fails
      })
    }, this.opts.keepAliveIntervalMs)
    this.keepAliveTimer.unref?.()
  }

  private handleDisconnect(error: Error): void {
    if (this.state === 'closed') return
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer)
      this.keepAliveTimer = null
    }
    const sock = this.socket
    this.socket = null
    if (sock) {
      sock.removeAllListeners()
      sock.destroy()
    }
    this.state = 'idle'
    this.parser.reset()

    this.rejectAll(this.handshakeQueue, error)
    this.rejectAll(this.inFlight, error)

    // Schedule reconnect if anything is waiting or queued
    if (this.pendingQueue.length > 0 || this.readyWaiters.length > 0) {
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect(): void {
    if (this.state === 'closed' || this.reconnectTimer) return
    const exp = Math.min(this.opts.reconnectMaxDelayMs, this.opts.reconnectBaseDelayMs * 2 ** Math.min(this.reconnectAttempt, 8))
    const jitter = Math.floor(Math.random() * Math.min(100, exp * 0.25))
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.state === 'closed') return
      this.ensureSocket()
    }, exp + jitter)
    this.reconnectTimer.unref?.()
  }
}

export type PubSubMessageHandler = (channel: string, payload: string) => void

/**
 * Dedicated Redis Pub/Sub connection that automatically re-subscribes all
 * active channels across reconnects without mixing push frames with regular commands.
 */
export class RedisPubSubClient {
  private readonly opts: ResolvedRedisOptions
  private socket: net.Socket | null = null
  private parser = new RespParser()
  private state: 'idle' | 'connecting' | 'handshaking' | 'ready' | 'closed' = 'idle'
  private handshakeQueue: PendingCommand[] = []
  private channels = new Map<string, Set<PubSubMessageHandler>>()
  private subAckWaiters = new Map<string, Array<{ resolve: () => void; reject: (err: Error) => void }>>()
  private confirmedChannels = new Set<string>()
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0

  constructor(options: RedisConnectionOptions) {
    this.opts = resolveOptions(options)
  }

  get isReady(): boolean {
    return this.state === 'ready'
  }

  subscribe(channel: string, handler: PubSubMessageHandler): () => void {
    if (this.state === 'closed') {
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
      if (this.state === 'ready' && this.socket && !this.socket.destroyed) {
        this.socket.write(encodeRespCommand(['SUBSCRIBE', channel]))
      } else {
        this.ensureSocket()
      }
    }
    return () => {
      const current = this.channels.get(channel)
      if (!current) return
      current.delete(handler)
      if (current.size === 0) {
        this.channels.delete(channel)
        this.confirmedChannels.delete(channel)
        if (this.state === 'ready' && this.socket && !this.socket.destroyed) {
          this.socket.write(encodeRespCommand(['UNSUBSCRIBE', channel]))
        }
      }
    }
  }

  /**
   * Resolves once Redis has acknowledged `SUBSCRIBE <channel>` on the active connection.
   */
  waitForSubscription(channel: string, timeoutMs = 5_000): Promise<void> {
    if (this.state === 'closed') {
      return Promise.reject(new Error('Redis Pub/Sub client is closed'))
    }
    if (this.state === 'ready' && this.confirmedChannels.has(channel)) {
      return Promise.resolve()
    }
    this.ensureSocket()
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
    if (this.state === 'closed') return
    this.state = 'closed'
    this.clearTimers()
    const err = new Error('Redis Pub/Sub client closed')
    const sock = this.socket
    this.socket = null
    if (sock) {
      sock.removeAllListeners()
      sock.destroy()
    }
    for (const entry of this.handshakeQueue.splice(0)) {
      entry.reject(err)
    }
    for (const list of this.subAckWaiters.values()) {
      for (const waiter of list) waiter.reject(err)
    }
    this.subAckWaiters.clear()
    this.channels.clear()
    this.confirmedChannels.clear()
    this.parser.reset()
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer)
      this.keepAliveTimer = null
    }
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
  }

  private ensureSocket(): void {
    if (this.state === 'closed' || this.state === 'connecting' || this.state === 'handshaking' || this.state === 'ready') {
      return
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.state = 'connecting'
    this.parser.reset()
    this.confirmedChannels.clear()

    const sock = createSocket(this.opts)
    this.socket = sock

    this.connectTimer = setTimeout(() => {
      this.connectTimer = null
      if (this.socket === sock && (this.state === 'connecting' || this.state === 'handshaking')) {
        this.handleDisconnect(new Error(`Redis Pub/Sub connect timed out after ${this.opts.connectTimeoutMs}ms`))
      }
    }, this.opts.connectTimeoutMs)
    this.connectTimer.unref?.()

    const connectEvent = this.opts.tls ? 'secureConnect' : 'connect'
    sock.once(connectEvent, () => {
      if (this.socket !== sock || this.state === 'closed') return
      this.state = 'handshaking'
      void this.runHandshake(sock)
    })

    sock.on('data', (chunk: Buffer) => {
      if (this.socket !== sock || this.state === 'closed') return
      let frames: RespValue[]
      try {
        frames = this.parser.feed(chunk)
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error))
        this.opts.onError?.(err)
        this.handleDisconnect(err)
        return
      }
      for (const frame of frames) {
        this.handleFrame(frame)
      }
    })

    sock.on('error', (error: Error) => {
      if (this.socket !== sock) return
      this.opts.onError?.(error)
      this.handleDisconnect(error)
    })

    sock.on('close', () => {
      if (this.socket !== sock) return
      this.handleDisconnect(new Error('Redis Pub/Sub connection closed'))
    })
  }

  private sendHandshakeCommand(sock: net.Socket, args: readonly (string | number)[]): Promise<RespValue> {
    return new Promise<RespValue>((resolve, reject) => {
      const payload = encodeRespCommand(args)
      const entry: PendingCommand = { payload, resolve, reject, timer: null, sent: true }
      this.handshakeQueue.push(entry)
      sock.write(payload)
    })
  }

  private async runHandshake(sock: net.Socket): Promise<void> {
    try {
      if (this.opts.password !== undefined) {
        if (this.opts.username) {
          try {
            await this.sendHandshakeCommand(sock, ['AUTH', this.opts.username, this.opts.password])
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error)
            if (this.opts.username === 'default' && /wrong number of arguments/i.test(msg)) {
              await this.sendHandshakeCommand(sock, ['AUTH', this.opts.password])
            } else {
              throw error
            }
          }
        } else {
          await this.sendHandshakeCommand(sock, ['AUTH', this.opts.password])
        }
      }
      if (this.opts.db > 0) {
        await this.sendHandshakeCommand(sock, ['SELECT', this.opts.db])
      }
      if (this.socket !== sock || this.state === 'closed') return
      if (this.connectTimer) {
        clearTimeout(this.connectTimer)
        this.connectTimer = null
      }
      this.reconnectAttempt = 0
      this.state = 'ready'
      this.startKeepAlive()
      if (this.channels.size > 0) {
        sock.write(encodeRespCommand(['SUBSCRIBE', ...this.channels.keys()]))
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      this.opts.onError?.(err)
      this.handleDisconnect(err)
    }
  }

  private handleFrame(frame: RespValue): void {
    if (this.handshakeQueue.length > 0) {
      const entry = this.handshakeQueue.shift()!
      if (frame instanceof RedisReplyError) entry.reject(frame)
      else entry.resolve(frame)
      return
    }
    if (!Array.isArray(frame) || frame.length < 2) return
    const kind = String(frame[0] ?? '').toLowerCase()
    if (kind === 'message' && frame.length >= 3) {
      const channel = String(frame[1] ?? '')
      const payload = String(frame[2] ?? '')
      const handlers = this.channels.get(channel)
      if (!handlers?.size) return
      for (const handler of [...handlers]) {
        try {
          handler(channel, payload)
        } catch (error) {
          this.opts.onError?.(error instanceof Error ? error : new Error(String(error)))
        }
      }
      return
    }
    if (kind === 'subscribe') {
      const channel = String(frame[1] ?? '')
      this.confirmedChannels.add(channel)
      const waiters = this.subAckWaiters.get(channel)
      if (waiters) {
        this.subAckWaiters.delete(channel)
        for (const waiter of waiters) waiter.resolve()
      }
      return
    }
    if (kind === 'unsubscribe') {
      const channel = String(frame[1] ?? '')
      this.confirmedChannels.delete(channel)
    }
  }

  private startKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer)
      this.keepAliveTimer = null
    }
    if (this.opts.keepAliveIntervalMs <= 0) return
    this.keepAliveTimer = setInterval(() => {
      if (this.state !== 'ready' || !this.socket || this.socket.destroyed) return
      this.socket.write(encodeRespCommand(['PING']))
    }, this.opts.keepAliveIntervalMs)
    this.keepAliveTimer.unref?.()
  }

  private handleDisconnect(error: Error): void {
    if (this.state === 'closed') return
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer)
      this.keepAliveTimer = null
    }
    const sock = this.socket
    this.socket = null
    if (sock) {
      sock.removeAllListeners()
      sock.destroy()
    }
    this.state = 'idle'
    this.confirmedChannels.clear()
    this.parser.reset()
    for (const entry of this.handshakeQueue.splice(0)) {
      entry.reject(error)
    }
    if (this.channels.size > 0 || this.subAckWaiters.size > 0) {
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect(): void {
    if (this.state === 'closed' || this.reconnectTimer) return
    const exp = Math.min(this.opts.reconnectMaxDelayMs, this.opts.reconnectBaseDelayMs * 2 ** Math.min(this.reconnectAttempt, 8))
    const jitter = Math.floor(Math.random() * Math.min(100, exp * 0.25))
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.state === 'closed') return
      this.ensureSocket()
    }, exp + jitter)
    this.reconnectTimer.unref?.()
  }
}
