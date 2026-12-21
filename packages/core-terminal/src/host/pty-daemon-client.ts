import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createConnection, type Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type {
  CreateTerminalSessionRequest,
  RestartTerminalSessionRequest,
  TerminalSessionSummary,
} from '../shared/index.ts'
import {
  PTY_DAEMON_PROTOCOL_VERSION,
  resolvePtyDaemonSocketPath,
  resolvePtyDaemonTokenPath,
  type PtyDaemonAttachResult,
  type PtyDaemonHelloResult,
  type PtyDaemonListResult,
  type PtyDaemonMethod,
  type PtyDaemonPushEvent,
  type PtyDaemonRequest,
  type PtyDaemonResponse,
  type TerminalSessionSyncMeta,
} from './pty-daemon.ts'
import {
  TerminalPtyPool,
  type PtySignalEvent,
  type TerminalEvent,
  type TerminalListener,
  type TerminalPtyPoolOptions,
  type TerminalSessionExitInfo,
  type TerminalSessionSpawnExtras,
} from './pty-pool.ts'
import { compactTerminalReplay } from './terminal-snapshot.ts'

const DEFAULT_MAX_SESSIONS = 20
const DEFAULT_CONNECT_TIMEOUT_MS = 8_000
const DEFAULT_RPC_TIMEOUT_MS = 15_000

export interface PtyDaemonSessionExitInfo extends TerminalSessionExitInfo {
  workspaceId?: string
  accountId?: string
}

export interface PtyDaemonClientOptions {
  socketPath?: string
  authToken?: string
  authTokenPath?: string
  maxSessions?: number
  maxReplayBytes?: number
  initialCommandDelayMs?: number
  connectTimeoutMs?: number
  rpcTimeoutMs?: number
  onSessionExit?: (sessionId: string, info?: PtyDaemonSessionExitInfo) => void
  onPtySignal?: (signal: PtySignalEvent) => void
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface SubscriptionEntry {
  listener: TerminalListener
  /** Non-null while attach RPC is resolving and before the caller has processed `replay`. */
  pendingEvents: TerminalEvent[] | null
}

function resolveHostDir(): string {
  const meta = import.meta as { dirname?: string; filename?: string; url?: string }
  if (typeof meta.dirname === 'string' && meta.dirname && existsSync(meta.dirname)) {
    return meta.dirname
  }
  if (typeof meta.filename === 'string' && meta.filename && existsSync(dirname(meta.filename))) {
    return dirname(meta.filename)
  }
  if (typeof meta.url === 'string' && meta.url.startsWith('file://')) {
    return dirname(fileURLToPath(meta.url))
  }
  return resolve(process.cwd(), 'packages/core-terminal/src/host')
}

function resolveDaemonSpawnSpec(): { execPath: string; args: string[] } {
  const hostDir = resolveHostDir()
  const tsEntry = join(hostDir, 'pty-daemon.ts')
  if (!existsSync(tsEntry)) {
    for (const ext of ['.mjs', '.js']) {
      const compiled = join(hostDir, `pty-daemon${ext}`)
      if (existsSync(compiled)) return { execPath: process.execPath, args: [compiled] }
    }
  }
  try {
    const req = createRequire(pathToFileURL(tsEntry).href)
    const tsxLoader = req.resolve('tsx')
    return {
      execPath: process.execPath,
      args: ['--preserve-symlinks', '--import', pathToFileURL(tsxLoader).href, tsEntry],
    }
  } catch {
    return {
      execPath: process.execPath,
      args: ['--experimental-strip-types', tsEntry],
    }
  }
}

function spawnDetachedDaemon(socketPath: string, options?: PtyDaemonClientOptions): void {
  const { execPath, args } = resolveDaemonSpawnSpec()
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BIU_PTY_DAEMON_SOCKET: socketPath,
    BIU_PTY_DAEMON_SOCK: socketPath,
    ELECTRON_RUN_AS_NODE: '1',
  }
  delete env.VITEST
  delete env.VITEST_POOL_ID
  delete env.VITEST_WORKER_ID
  delete env.NODE_OPTIONS
  if (options?.maxSessions !== undefined) env.BIU_PTY_DAEMON_MAX_SESSIONS = String(options.maxSessions)
  if (options?.maxReplayBytes !== undefined) env.BIU_PTY_DAEMON_MAX_REPLAY_BYTES = String(options.maxReplayBytes)
  if (options?.initialCommandDelayMs !== undefined) {
    env.BIU_PTY_DAEMON_INIT_CMD_DELAY_MS = String(options.initialCommandDelayMs)
  }

  const child = spawn(execPath, args, {
    detached: true,
    stdio: 'ignore',
    env,
    windowsHide: true,
  })
  child.unref()
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => {
    const t = setTimeout(done, ms)
    t.unref?.()
  })
}

function invokeListenerSafe(listener: TerminalListener, event: TerminalEvent): void {
  try {
    listener(event)
  } catch {
    /* isolate subscriber error */
  }
}

export class PtyDaemonClient {
  readonly socketPath: string
  readonly tokenPath: string
  private readonly options: PtyDaemonClientOptions
  private readonly connectTimeoutMs: number
  private readonly rpcTimeoutMs: number
  private socket: Socket | null = null
  private helloInfo: PtyDaemonHelloResult | null = null
  private connectingPromise: Promise<PtyDaemonHelloResult | null> | null = null
  private connectingAutoSpawn = false
  private nextReqId = 1
  private readonly pending = new Map<number, PendingRpc>()
  private readonly subscriptions = new Map<string, SubscriptionEntry>()
  private buffer = ''
  private drainScheduled = false
  private cachedMaxSessions: number

  constructor(options?: PtyDaemonClientOptions) {
    this.options = options ?? {}
    this.socketPath = resolvePtyDaemonSocketPath(options?.socketPath)
    this.tokenPath = options?.authTokenPath?.trim() || resolvePtyDaemonTokenPath(this.socketPath)
    this.connectTimeoutMs = options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.rpcTimeoutMs = options?.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
    this.cachedMaxSessions = options?.maxSessions ?? DEFAULT_MAX_SESSIONS
  }

  get maxSessions(): number {
    return this.cachedMaxSessions
  }

  get connected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed && this.helloInfo)
  }

  get daemonPid(): number | undefined {
    return this.helloInfo?.pid
  }

  get capabilities(): readonly string[] {
    return this.helloInfo?.capabilities ?? []
  }

  async connectIfRunning(): Promise<PtyDaemonHelloResult | null> {
    if (this.connected) return this.helloInfo
    if (this.connectingPromise) return this.connectingPromise
    this.connectingAutoSpawn = false
    const promise = this.tryConnectOnce().finally(() => {
      if (this.connectingPromise === promise) this.connectingPromise = null
    })
    this.connectingPromise = promise
    return promise
  }

  async ensureConnected(): Promise<PtyDaemonHelloResult> {
    if (this.connected && this.helloInfo) return this.helloInfo
    // Wait for any in-flight connectIfRunning() or connectOrSpawn() BEFORE starting a new socket
    // so concurrent callers never race and leak an extra open socket.
    while (this.connectingPromise) {
      const existing = await this.connectingPromise
      if (existing && this.connected) return existing
      if (this.connected && this.helloInfo) return this.helloInfo
    }
    const promise = this.connectOrSpawn().finally(() => {
      if (this.connectingPromise === promise) {
        this.connectingPromise = null
        this.connectingAutoSpawn = false
      }
    })
    this.connectingAutoSpawn = true
    this.connectingPromise = promise
    const info = await promise
    if (!info) throw new Error(`Unable to connect to biu-pty-daemon at ${this.socketPath}`)
    return info
  }

  /** Disconnects this client socket WITHOUT killing or disturbing any PTYs in the daemon. */
  disconnect(): void {
    const sock = this.socket
    this.socket = null
    this.helloInfo = null
    this.buffer = ''
    this.drainScheduled = false
    this.subscriptions.clear()
    this.rejectAllPending(new Error('pty_daemon_disconnected'))
    if (sock) {
      try {
        sock.removeAllListeners()
        sock.destroy()
      } catch {
        /* ignore */
      }
    }
  }

  async listWithMeta(): Promise<PtyDaemonListResult> {
    const info = await this.connectIfRunning()
    if (!info) {
      return { sessions: [], activeCount: 0, maxSessions: this.cachedMaxSessions, syncMeta: {} }
    }
    const res = await this.sendRpc<PtyDaemonListResult>('list')
    this.cachedMaxSessions = res.maxSessions
    return res
  }

  async list(): Promise<TerminalSessionSummary[]> {
    return (await this.listWithMeta()).sessions
  }

  async activeCount(): Promise<number> {
    const info = await this.connectIfRunning()
    if (!info) return 0
    const res = await this.sendRpc<PtyDaemonListResult>('list')
    this.cachedMaxSessions = res.maxSessions
    return res.activeCount
  }

  async get(id: string): Promise<TerminalSessionSummary | null> {
    const info = await this.connectIfRunning()
    if (!info) return null
    const res = await this.sendRpc<{ session: TerminalSessionSummary | null }>('get', { id })
    return res.session
  }

  async getSnapshot(id: string): Promise<string | null> {
    const info = await this.connectIfRunning()
    if (!info) return null
    if (this.capabilities.includes('getSnapshot')) {
      try {
        const res = await this.sendRpc<{ snapshot: string | null }>('getSnapshot', { id })
        return typeof res.snapshot === 'string' ? res.snapshot : null
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!msg.includes('unknown_method')) throw err
      }
    }
    // Backward-compatible fallback for older running daemons without the `getSnapshot` RPC:
    // perform a short-lived attach/detach to read the raw replay buffer and compact locally.
    const attached = await this.attach(id, () => {})
    if (!attached) return null
    attached.detach()
    return compactTerminalReplay(attached.replay)
  }

  async createOrGet(
    req: CreateTerminalSessionRequest = {},
    extras?: TerminalSessionSpawnExtras & TerminalSessionSyncMeta,
  ): Promise<{ session: TerminalSessionSummary; created: boolean; existed: boolean }> {
    await this.ensureConnected()
    const res = await this.sendRpc<{ session: TerminalSessionSummary; created?: boolean; existed?: boolean }>(
      'createOrGet',
      {
        req,
        ...(extras ? { extras } : {}),
      },
    )
    const created = typeof res.created === 'boolean' ? res.created : !res.existed
    return { session: res.session, created, existed: !created }
  }

  async restart(
    id: string,
    opts: RestartTerminalSessionRequest = {},
    extras?: TerminalSessionSpawnExtras & TerminalSessionSyncMeta,
  ): Promise<TerminalSessionSummary | null> {
    const info = await this.connectIfRunning()
    if (!info) return null
    const res = await this.sendRpc<{ session: TerminalSessionSummary | null }>('restart', {
      id,
      opts,
      ...(extras ? { extras } : {}),
    })
    return res.session
  }

  async rename(id: string, title: string, titleLocked = true): Promise<TerminalSessionSummary | null> {
    const info = await this.connectIfRunning()
    if (!info) return null
    const res = await this.sendRpc<{ session: TerminalSessionSummary | null }>('rename', {
      id,
      title,
      titleLocked,
    })
    return res.session
  }

  async resize(id: string, cols: number, rows: number): Promise<boolean> {
    const info = await this.connectIfRunning()
    if (!info) return false
    const res = await this.sendRpc<{ ok: boolean }>('resize', { id, cols, rows })
    return Boolean(res.ok)
  }

  async write(id: string, data: string): Promise<boolean> {
    const info = await this.connectIfRunning()
    if (!info) return false
    const res = await this.sendRpc<{ ok: boolean }>('write', { id, data })
    return Boolean(res.ok)
  }

  async destroy(id: string): Promise<boolean> {
    const info = await this.connectIfRunning()
    if (!info) return false
    const res = await this.sendRpc<{ removed: boolean }>('destroy', { id })
    return Boolean(res.removed)
  }

  async updateSyncMeta(id: string, meta: Partial<TerminalSessionSyncMeta>): Promise<boolean> {
    if (!this.connected) return false
    try {
      const res = await this.sendRpc<{ ok: boolean }>('updateSyncMeta', { id, meta })
      return Boolean(res.ok)
    } catch {
      return false
    }
  }

  async attach(
    id: string,
    listener: TerminalListener,
  ): Promise<{ session: TerminalSessionSummary; replay: string; detach: () => void } | null> {
    const info = await this.connectIfRunning()
    if (!info) return null
    const subId = randomUUID()
    const entry: SubscriptionEntry = { listener, pendingEvents: [] }
    this.subscriptions.set(subId, entry)
    let res: PtyDaemonAttachResult
    try {
      res = await this.sendRpc<PtyDaemonAttachResult>('attach', { id, subId })
    } catch (err) {
      this.subscriptions.delete(subId)
      throw err
    }
    if (!res.attached) {
      this.subscriptions.delete(subId)
      return null
    }
    let detached = false
    const flushPending = () => {
      if (detached || this.subscriptions.get(subId) !== entry) return
      const queued = entry.pendingEvents
      entry.pendingEvents = null
      if (!queued || queued.length === 0) return
      for (const ev of queued) {
        if (detached || this.subscriptions.get(subId) !== entry) break
        invokeListenerSafe(entry.listener, ev)
      }
    }
    // Defer flushing buffered live push events until AFTER the caller's await/.then continuation
    // processes `replay`, eliminating the attach push-before-replay microtask race.
    queueMicrotask(() => {
      queueMicrotask(flushPending)
    })
    return {
      session: res.attached.session,
      replay: res.attached.replay,
      detach: () => {
        if (detached) return
        detached = true
        entry.pendingEvents = null
        this.subscriptions.delete(subId)
        if (this.connected) {
          void this.sendRpc('detach', { subId }).catch(() => undefined)
        }
      },
    }
  }

  async shutdown(): Promise<boolean> {
    const info = await this.connectIfRunning()
    if (!info) return false
    try {
      await this.sendRpc<{ ok: boolean }>('shutdown', {}, 5_000)
      return true
    } finally {
      this.disconnect()
    }
  }

  // ───────────── internals ─────────────

  private readAuthToken(): string {
    if (typeof this.options.authToken === 'string') {
      return this.options.authToken.trim()
    }
    try {
      return readFileSync(this.tokenPath, 'utf8').trim()
    } catch {
      return ''
    }
  }

  private async connectOrSpawn(): Promise<PtyDaemonHelloResult> {
    const direct = await this.tryConnectOnce()
    if (direct) return direct

    spawnDetachedDaemon(this.socketPath, this.options)
    const deadline = Date.now() + this.connectTimeoutMs
    let delayMs = 40
    while (Date.now() < deadline) {
      await sleep(delayMs)
      const hit = await this.tryConnectOnce()
      if (hit) return hit
      delayMs = Math.min(200, Math.round(delayMs * 1.4))
    }
    throw new Error(`Timed out waiting for biu-pty-daemon on ${this.socketPath}`)
  }

  private async tryConnectOnce(): Promise<PtyDaemonHelloResult | null> {
    if (this.connected && this.helloInfo) return this.helloInfo
    const sock = await new Promise<Socket | null>((resolveSock) => {
      let settled = false
      const s = createConnection(this.socketPath)
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          s.destroy()
        } catch {
          /* ignore */
        }
        resolveSock(null)
      }, 1_000)
      timer.unref?.()
      s.once('connect', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveSock(s)
      })
      s.once('error', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          s.destroy()
        } catch {
          /* ignore */
        }
        resolveSock(null)
      })
    })
    if (!sock) return null

    if (this.connected && this.helloInfo) {
      try {
        sock.destroy()
      } catch {
        /* ignore */
      }
      return this.helloInfo
    }

    this.attachSocket(sock)
    try {
      const token = this.readAuthToken()
      const hello = await this.sendRpc<PtyDaemonHelloResult>('hello', token ? { token } : {}, 2_500)
      if (!hello || hello.version !== PTY_DAEMON_PROTOCOL_VERSION) {
        this.disconnect()
        throw new Error(
          `biu-pty-daemon protocol mismatch: expected ${PTY_DAEMON_PROTOCOL_VERSION}, got ${String(hello?.version)}`,
        )
      }
      this.helloInfo = hello
      this.cachedMaxSessions = hello.maxSessions
      return hello
    } catch (err) {
      this.disconnect()
      if (err instanceof Error && err.message.includes('protocol mismatch')) throw err
      if (
        typeof this.options.authToken === 'string' &&
        err instanceof Error &&
        err.message.includes('unauthorized')
      ) {
        throw err
      }
      return null
    }
  }

  private attachSocket(sock: Socket): void {
    const prev = this.socket
    if (prev && prev !== sock) {
      try {
        prev.removeAllListeners()
        prev.destroy()
      } catch {
        /* ignore */
      }
    }
    this.socket = sock
    this.buffer = ''
    this.drainScheduled = false
    sock.setEncoding('utf8')
    sock.unref?.()

    sock.on('data', (chunk: string) => {
      if (this.socket !== sock) return
      this.buffer += chunk
      if (!this.drainScheduled) {
        this.drainBuffer(sock)
      }
    })

    const onDropped = () => {
      if (this.socket !== sock) return
      this.socket = null
      this.helloInfo = null
      this.buffer = ''
      this.drainScheduled = false
      this.subscriptions.clear()
      this.rejectAllPending(new Error('pty_daemon_connection_closed'))
    }
    sock.on('close', onDropped)
    sock.on('error', onDropped)
  }

  private drainBuffer(sock: Socket): void {
    if (this.socket !== sock) return
    let nl = this.buffer.indexOf('\n')
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (line) {
        const resolvedRpc = this.handleLine(line)
        if (this.socket !== sock) return
        // When an RPC response (such as `getSnapshot`) settles while additional push events
        // remain buffered in the same TCP/Unix chunk, yield via `setImmediate` so all async
        // `.then()` / `await` continuations of the RPC complete before subsequent live push
        // events are delivered (preserving strict FIFO order).
        if (resolvedRpc && this.buffer.indexOf('\n') >= 0) {
          this.drainScheduled = true
          setImmediate(() => {
            if (this.socket !== sock) return
            this.drainScheduled = false
            this.drainBuffer(sock)
          })
          return
        }
      }
      nl = this.buffer.indexOf('\n')
    }
  }

  private handleLine(line: string): boolean {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      return false
    }
    if (!msg || typeof msg !== 'object') return false

    if (typeof msg.id === 'number') {
      const resp = msg as unknown as PtyDaemonResponse
      const pending = this.pending.get(resp.id)
      if (!pending) return false
      this.pending.delete(resp.id)
      clearTimeout(pending.timer)
      if (resp.ok) pending.resolve(resp.result)
      else pending.reject(new Error(resp.error || 'pty_daemon_rpc_error'))
      return true
    }

    if (typeof msg.event === 'string') {
      const ev = msg as unknown as PtyDaemonPushEvent
      if (ev.event === 'sessionExit') {
        try {
          this.options.onSessionExit?.(ev.sessionId, {
            ...(ev.agentId ? { agentId: ev.agentId } : {}),
            ...(ev.exitCode !== undefined ? { exitCode: ev.exitCode } : {}),
            ...(ev.workspaceId ? { workspaceId: ev.workspaceId } : {}),
            ...(ev.accountId ? { accountId: ev.accountId } : {}),
          })
        } catch {
          /* isolate callback error */
        }
        return false
      }
      if (ev.event === 'ptySignal') {
        try {
          this.options.onPtySignal?.(ev.signal)
        } catch {
          /* isolate callback error */
        }
        return false
      }
      const entry = this.subscriptions.get(ev.subId)
      if (!entry) return false
      let termEvent: TerminalEvent | null = null
      if (ev.event === 'output') {
        termEvent = { type: 'output', data: ev.data }
      } else if (ev.event === 'title') {
        termEvent = { type: 'title', title: ev.title }
      } else if (ev.event === 'exit') {
        termEvent = {
          type: 'exit',
          exitCode: ev.exitCode,
          ...(ev.signal !== undefined ? { signal: ev.signal } : {}),
        }
      }
      if (!termEvent) return false
      if (entry.pendingEvents !== null) {
        entry.pendingEvents.push(termEvent)
        return false
      }
      invokeListenerSafe(entry.listener, termEvent)
    }
    return false
  }

  private sendRpc<T>(method: PtyDaemonMethod, params?: Record<string, unknown>, timeoutMs = this.rpcTimeoutMs): Promise<T> {
    const sock = this.socket
    if (!sock || sock.destroyed || !sock.writable) {
      return Promise.reject(new Error('pty_daemon_not_connected'))
    }
    const id = this.nextReqId++
    const req: PtyDaemonRequest = { id, method, ...(params ? { params } : {}) }
    return new Promise<T>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectReq(new Error(`pty_daemon_rpc_timeout:${method}`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, {
        resolve: resolveReq as (v: unknown) => void,
        reject: rejectReq,
        timer,
      })
      try {
        sock.write(`${JSON.stringify(req)}\n`, 'utf8')
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        rejectReq(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(err)
    }
    this.pending.clear()
  }
}

export interface PersistentTerminalPoolOptions extends Omit<TerminalPtyPoolOptions, 'onSessionExit'> {
  /** Explicitly toggle detached daemon mode. Defaults to true unless `spawnFn` is given or `BIU_PTY_DAEMON=0`. */
  useDaemon?: boolean
  /** Override Unix socket / Windows named pipe path for `biu-pty-daemon`. */
  daemonSocketPath?: string
  daemonAuthToken?: string
  daemonConnectTimeoutMs?: number
  onSessionExit?: (sessionId: string, info?: PtyDaemonSessionExitInfo) => void
}

export function shouldUsePtyDaemon(options?: PersistentTerminalPoolOptions): boolean {
  if (options?.spawnFn) return false
  if (options?.useDaemon === false) return false
  if (process.env.BIU_PTY_DAEMON === '0') return false
  return true
}

export class PersistentTerminalPool {
  readonly isDaemon: boolean
  private readonly localPool: TerminalPtyPool | null
  private readonly daemonClient: PtyDaemonClient | null

  constructor(options?: PersistentTerminalPoolOptions) {
    this.isDaemon = shouldUsePtyDaemon(options)
    if (this.isDaemon) {
      this.localPool = null
      this.daemonClient = new PtyDaemonClient({
        socketPath: options?.daemonSocketPath,
        authToken: options?.daemonAuthToken,
        maxSessions: options?.maxSessions,
        maxReplayBytes: options?.maxReplayBytes,
        initialCommandDelayMs: options?.initialCommandDelayMs,
        connectTimeoutMs: options?.daemonConnectTimeoutMs,
        onSessionExit: options?.onSessionExit,
        onPtySignal: options?.onPtySignal,
      })
    } else {
      this.daemonClient = null
      this.localPool = new TerminalPtyPool(options)
    }
  }

  get maxSessions(): number {
    return this.daemonClient ? this.daemonClient.maxSessions : this.localPool!.maxSessions
  }

  async connectIfRunning(): Promise<boolean> {
    if (!this.daemonClient) return false
    const info = await this.daemonClient.connectIfRunning()
    return Boolean(info)
  }

  async activeCount(): Promise<number> {
    if (this.daemonClient) return this.daemonClient.activeCount()
    return this.localPool!.activeCount
  }

  async list(): Promise<TerminalSessionSummary[]> {
    if (this.daemonClient) return this.daemonClient.list()
    return this.localPool!.list()
  }

  async listWithMeta(): Promise<PtyDaemonListResult> {
    if (this.daemonClient) return this.daemonClient.listWithMeta()
    const sessions = this.localPool!.list()
    return {
      sessions,
      activeCount: this.localPool!.activeCount,
      maxSessions: this.localPool!.maxSessions,
      syncMeta: {},
    }
  }

  async get(id: string): Promise<TerminalSessionSummary | null> {
    if (this.daemonClient) return this.daemonClient.get(id)
    return this.localPool!.get(id)
  }

  async getSnapshot(id: string): Promise<string | null> {
    if (this.daemonClient) return this.daemonClient.getSnapshot(id)
    return this.localPool!.getSnapshot(id)
  }

  /**
   * Synchronous snapshot fast-path available only in local (non-daemon) pool mode.
   * Returns `undefined` when backed by a remote daemon process.
   */
  getSnapshotSync(id: string): string | null | undefined {
    if (this.daemonClient) return undefined
    return this.localPool!.getSnapshot(id)
  }

  async createOrGet(
    req: CreateTerminalSessionRequest = {},
    extras?: TerminalSessionSpawnExtras & TerminalSessionSyncMeta,
  ): Promise<{ session: TerminalSessionSummary; created: boolean; existed: boolean }> {
    if (this.daemonClient) return this.daemonClient.createOrGet(req, extras)
    const { session, created } = this.localPool!.createOrGetDetailed(req, extras)
    return { session, created, existed: !created }
  }

  async restart(
    id: string,
    opts: RestartTerminalSessionRequest = {},
    extras?: TerminalSessionSpawnExtras & TerminalSessionSyncMeta,
  ): Promise<TerminalSessionSummary | null> {
    if (this.daemonClient) return this.daemonClient.restart(id, opts, extras)
    return this.localPool!.restart(id, opts, extras)
  }

  async rename(id: string, title: string, titleLocked = true): Promise<TerminalSessionSummary | null> {
    if (this.daemonClient) return this.daemonClient.rename(id, title, titleLocked)
    return this.localPool!.rename(id, title, titleLocked)
  }

  async resize(id: string, cols: number, rows: number): Promise<boolean> {
    if (this.daemonClient) return this.daemonClient.resize(id, cols, rows)
    return this.localPool!.resize(id, cols, rows)
  }

  async write(id: string, data: string): Promise<boolean> {
    if (this.daemonClient) return this.daemonClient.write(id, data)
    return this.localPool!.write(id, data)
  }

  async destroy(id: string): Promise<boolean> {
    if (this.daemonClient) return this.daemonClient.destroy(id)
    return this.localPool!.destroy(id)
  }

  async updateSyncMeta(id: string, meta: Partial<TerminalSessionSyncMeta>): Promise<boolean> {
    if (this.daemonClient) return this.daemonClient.updateSyncMeta(id, meta)
    return false
  }

  attach(
    id: string,
    listener: TerminalListener,
  ): Promise<{ session: TerminalSessionSummary; replay: string; detach: () => void } | null> {
    if (this.daemonClient) return this.daemonClient.attach(id, listener)
    return Promise.resolve(this.localPool!.attach(id, listener))
  }

  /**
   * Called on Host shutdown (`ctx.effect` teardown / `make rebuild`).
   * In daemon mode: ONLY disconnects from the socket so running PTYs survive Host restarts.
   * In local fallback mode: destroys in-process PTYs as before.
   */
  cleanupOnHostStop(): void {
    if (this.daemonClient) {
      this.daemonClient.disconnect()
    } else {
      this.localPool!.destroyAll()
    }
  }

  async shutdownDaemon(): Promise<boolean> {
    if (!this.daemonClient) return false
    return this.daemonClient.shutdown()
  }
}

export async function shutdownPtyDaemon(socketPath?: string): Promise<boolean> {
  const client = new PtyDaemonClient({ socketPath })
  try {
    return await client.shutdown()
  } finally {
    client.disconnect()
  }
}
