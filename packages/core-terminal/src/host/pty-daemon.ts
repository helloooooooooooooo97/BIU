import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  CreateTerminalSessionRequest,
  RestartTerminalSessionRequest,
  TerminalSessionSummary,
} from '../shared/index.ts'
import {
  TerminalPtyPool,
  sanitizeTerminalSessionId,
  type PtySpawnFn,
  type TerminalEvent,
  type TerminalSessionSpawnExtras,
} from './pty-pool.ts'

export const PTY_DAEMON_PROTOCOL_VERSION = 1 as const

export type PtyDaemonMethod =
  | 'hello'
  | 'list'
  | 'get'
  | 'createOrGet'
  | 'restart'
  | 'rename'
  | 'resize'
  | 'write'
  | 'destroy'
  | 'attach'
  | 'detach'
  | 'updateSyncMeta'
  | 'shutdown'

export interface TerminalSessionSyncMeta {
  workspaceId?: string
  accountId?: string
  transcriptFile?: string
  transcriptByteOffset?: number
  remoteSessionId?: string
}

export interface PtyDaemonRequest {
  id: number
  method: PtyDaemonMethod
  params?: Record<string, unknown>
}

export interface PtyDaemonResponse {
  id: number
  ok: boolean
  result?: unknown
  error?: string
}

export type PtyDaemonPushEvent =
  | { event: 'output'; sessionId: string; subId: string; data: string }
  | { event: 'title'; sessionId: string; subId: string; title: string }
  | { event: 'exit'; sessionId: string; subId: string; exitCode: number; signal?: number }
  | { event: 'sessionExit'; sessionId: string }

export interface PtyDaemonHelloResult {
  version: number
  pid: number
  maxSessions: number
  activeCount: number
}

export interface PtyDaemonListResult {
  sessions: TerminalSessionSummary[]
  activeCount: number
  maxSessions: number
  syncMeta: Record<string, TerminalSessionSyncMeta>
}

export interface PtyDaemonAttachResult {
  attached: {
    session: TerminalSessionSummary
    replay: string
    subId: string
  } | null
}

export interface StartPtyDaemonOptions {
  socketPath?: string
  maxSessions?: number
  maxReplayBytes?: number
  initialCommandDelayMs?: number
  spawnFn?: PtySpawnFn
  onShutdown?: () => void
}

export interface RunningPtyDaemon {
  socketPath: string
  pid: number
  pool: TerminalPtyPool
  close: (opts?: { destroySessions?: boolean }) => Promise<void>
}

export function resolvePtyDaemonSocketPath(override?: string): string {
  const explicit = override?.trim()
  if (explicit) return explicit
  const envSock = process.env.BIU_PTY_DAEMON_SOCK?.trim()
  if (envSock) return envSock
  if (process.platform === 'win32') return '\\\\.\\pipe\\biu-pty-daemon'
  return join(homedir(), '.biu', 'pty-daemon.sock')
}

export function isUnixSocketPath(socketPath: string): boolean {
  return process.platform !== 'win32' && !socketPath.startsWith('\\\\.\\pipe\\')
}

function unlinkSocketQuietly(socketPath: string): void {
  if (!isUnixSocketPath(socketPath)) return
  try {
    unlinkSync(socketPath)
  } catch {
    /* ignore */
  }
}

export function probePtyDaemonSocket(socketPath: string, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolveDone) => {
    let settled = false
    const finish = (alive: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        sock.destroy()
      } catch {
        /* ignore */
      }
      resolveDone(alive)
    }
    const sock = createConnection(socketPath)
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
  })
}

function writeJsonLine(socket: Socket, payload: PtyDaemonResponse | PtyDaemonPushEvent, onFlushed?: () => void): void {
  if (socket.destroyed || !socket.writable) {
    onFlushed?.()
    return
  }
  try {
    socket.write(`${JSON.stringify(payload)}\n`, 'utf8', onFlushed)
  } catch {
    onFlushed?.()
  }
}

function pickSyncMeta(extras: unknown): TerminalSessionSyncMeta | null {
  if (!extras || typeof extras !== 'object') return null
  const record = extras as Record<string, unknown>
  const workspaceId = typeof record.workspaceId === 'string' && record.workspaceId.trim() ? record.workspaceId.trim() : undefined
  const accountId = typeof record.accountId === 'string' && record.accountId.trim() ? record.accountId.trim() : undefined
  if (!workspaceId && !accountId) return null
  return {
    ...(workspaceId ? { workspaceId } : {}),
    ...(accountId ? { accountId } : {}),
  }
}

function parseOptionalInt(raw?: string): number | undefined {
  if (!raw?.trim()) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}

export async function startPtyDaemonServer(options?: StartPtyDaemonOptions): Promise<RunningPtyDaemon> {
  const socketPath = resolvePtyDaemonSocketPath(options?.socketPath)

  if (isUnixSocketPath(socketPath)) {
    mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 })
    if (existsSync(socketPath)) {
      const alive = await probePtyDaemonSocket(socketPath)
      if (alive) {
        const err = new Error(`biu-pty-daemon already listening on ${socketPath}`) as NodeJS.ErrnoException
        err.code = 'EADDRINUSE'
        throw err
      }
      unlinkSocketQuietly(socketPath)
    }
  }

  const clients = new Set<Socket>()
  const syncMetaBySession = new Map<string, TerminalSessionSyncMeta>()
  let closed = false

  const broadcast = (event: PtyDaemonPushEvent): void => {
    for (const client of clients) {
      writeJsonLine(client, event)
    }
  }

  const pool = new TerminalPtyPool({
    maxSessions: options?.maxSessions ?? parseOptionalInt(process.env.BIU_PTY_DAEMON_MAX_SESSIONS),
    maxReplayBytes: options?.maxReplayBytes ?? parseOptionalInt(process.env.BIU_PTY_DAEMON_MAX_REPLAY_BYTES),
    initialCommandDelayMs:
      options?.initialCommandDelayMs ?? parseOptionalInt(process.env.BIU_PTY_DAEMON_INIT_CMD_DELAY_MS),
    spawnFn: options?.spawnFn,
    onSessionExit: (sessionId) => {
      broadcast({ event: 'sessionExit', sessionId })
    },
  })

  let server: Server

  const close = async (opts?: { destroySessions?: boolean }): Promise<void> => {
    if (closed) return
    closed = true
    for (const client of clients) {
      try {
        client.end()
        client.destroy()
      } catch {
        /* ignore */
      }
    }
    clients.clear()
    if (opts?.destroySessions !== false) {
      pool.destroyAll()
      syncMetaBySession.clear()
    }
    await new Promise<void>((resolveClose) => {
      try {
        server.close(() => resolveClose())
      } catch {
        resolveClose()
      }
    })
    unlinkSocketQuietly(socketPath)
  }

  server = createServer((socket) => {
    clients.add(socket)
    const subscriptions = new Map<string, () => void>()
    let buffer = ''

    const detachAllForSocket = () => {
      for (const detach of subscriptions.values()) {
        try {
          detach()
        } catch {
          /* ignore */
        }
      }
      subscriptions.clear()
      clients.delete(socket)
    }

    const handleRequest = (req: PtyDaemonRequest) => {
      const id = req.id
      const params = req.params ?? {}
      const replyOk = (result: unknown, onFlushed?: () => void) => {
        writeJsonLine(socket, { id, ok: true, result }, onFlushed)
      }
      const replyErr = (message: string) => {
        writeJsonLine(socket, { id, ok: false, error: message })
      }

      try {
        switch (req.method) {
          case 'hello': {
            const payload: PtyDaemonHelloResult = {
              version: PTY_DAEMON_PROTOCOL_VERSION,
              pid: process.pid,
              maxSessions: pool.maxSessions,
              activeCount: pool.activeCount,
            }
            replyOk(payload)
            return
          }
          case 'list': {
            const sessions = pool.list()
            const syncMeta: Record<string, TerminalSessionSyncMeta> = {}
            for (const s of sessions) {
              const meta = syncMetaBySession.get(s.id)
              if (meta) syncMeta[s.id] = meta
            }
            const payload: PtyDaemonListResult = {
              sessions,
              activeCount: pool.activeCount,
              maxSessions: pool.maxSessions,
              syncMeta,
            }
            replyOk(payload)
            return
          }
          case 'get': {
            const sessionId = typeof params.id === 'string' ? params.id : ''
            replyOk({ session: sessionId ? pool.get(sessionId) : null })
            return
          }
          case 'createOrGet': {
            const createReq = (params.req ?? {}) as CreateTerminalSessionRequest
            const extras = params.extras as (TerminalSessionSpawnExtras & TerminalSessionSyncMeta) | undefined
            const sanitizedId = sanitizeTerminalSessionId(createReq.id)
            const existed = sanitizedId ? Boolean(pool.get(sanitizedId)) : false
            const session = pool.createOrGet(createReq, extras)
            const meta = pickSyncMeta(extras)
            if (meta && (!existed || !syncMetaBySession.has(session.id))) {
              syncMetaBySession.set(session.id, meta)
            }
            replyOk({ session, existed })
            return
          }
          case 'restart': {
            const sessionId = typeof params.id === 'string' ? params.id : ''
            const opts = (params.opts ?? {}) as RestartTerminalSessionRequest
            const extras = params.extras as (TerminalSessionSpawnExtras & TerminalSessionSyncMeta) | undefined
            const session = sessionId ? pool.restart(sessionId, opts, extras) : null
            if (session) {
              const meta = pickSyncMeta(extras)
              if (meta) syncMetaBySession.set(session.id, meta)
            }
            replyOk({ session })
            return
          }
          case 'rename': {
            const sessionId = typeof params.id === 'string' ? params.id : ''
            const title = typeof params.title === 'string' ? params.title : ''
            const titleLocked = typeof params.titleLocked === 'boolean' ? params.titleLocked : true
            const session = sessionId ? pool.rename(sessionId, title, titleLocked) : null
            replyOk({ session })
            return
          }
          case 'resize': {
            const sessionId = typeof params.id === 'string' ? params.id : ''
            const cols = typeof params.cols === 'number' ? params.cols : Number(params.cols)
            const rows = typeof params.rows === 'number' ? params.rows : Number(params.rows)
            replyOk({ ok: sessionId ? pool.resize(sessionId, cols, rows) : false })
            return
          }
          case 'write': {
            const sessionId = typeof params.id === 'string' ? params.id : ''
            const data = typeof params.data === 'string' ? params.data : ''
            replyOk({ ok: sessionId ? pool.write(sessionId, data) : false })
            return
          }
          case 'destroy': {
            const sessionId = typeof params.id === 'string' ? params.id : ''
            const removed = sessionId ? pool.destroy(sessionId) : false
            if (sessionId) syncMetaBySession.delete(sessionId)
            replyOk({ removed })
            return
          }
          case 'updateSyncMeta': {
            const sessionId = typeof params.id === 'string' ? params.id : ''
            const patch = params.meta && typeof params.meta === 'object' ? (params.meta as Record<string, unknown>) : null
            if (!sessionId || !patch || !pool.get(sessionId)) {
              replyOk({ ok: false })
              return
            }
            const prev = syncMetaBySession.get(sessionId) ?? {}
            const next: TerminalSessionSyncMeta = { ...prev }
            if (typeof patch.workspaceId === 'string' && patch.workspaceId.trim()) next.workspaceId = patch.workspaceId.trim()
            if (typeof patch.accountId === 'string' && patch.accountId.trim()) next.accountId = patch.accountId.trim()
            if (typeof patch.transcriptFile === 'string' && patch.transcriptFile.trim()) {
              next.transcriptFile = patch.transcriptFile.trim()
            }
            if (typeof patch.transcriptByteOffset === 'number' && Number.isFinite(patch.transcriptByteOffset) && patch.transcriptByteOffset >= 0) {
              next.transcriptByteOffset = Math.floor(patch.transcriptByteOffset)
            }
            if (typeof patch.remoteSessionId === 'string' && patch.remoteSessionId.trim()) {
              next.remoteSessionId = patch.remoteSessionId.trim()
            }
            syncMetaBySession.set(sessionId, next)
            replyOk({ ok: true })
            return
          }
          case 'attach': {
            const sessionId = typeof params.id === 'string' ? params.id : ''
            const subId =
              typeof params.subId === 'string' && params.subId.trim() ? params.subId.trim() : randomUUID()
            if (!sessionId) {
              replyOk({ attached: null } satisfies PtyDaemonAttachResult)
              return
            }
            const existingDetach = subscriptions.get(subId)
            if (existingDetach) {
              existingDetach()
              subscriptions.delete(subId)
            }
            const attached = pool.attach(sessionId, (ev: TerminalEvent) => {
              if (ev.type === 'output') {
                writeJsonLine(socket, { event: 'output', sessionId, subId, data: ev.data })
              } else if (ev.type === 'title') {
                writeJsonLine(socket, { event: 'title', sessionId, subId, title: ev.title })
              } else if (ev.type === 'exit') {
                writeJsonLine(socket, {
                  event: 'exit',
                  sessionId,
                  subId,
                  exitCode: ev.exitCode,
                  ...(ev.signal !== undefined ? { signal: ev.signal } : {}),
                })
              }
            })
            if (!attached) {
              replyOk({ attached: null } satisfies PtyDaemonAttachResult)
              return
            }
            subscriptions.set(subId, attached.detach)
            const payload: PtyDaemonAttachResult = {
              attached: {
                session: attached.session,
                replay: attached.replay,
                subId,
              },
            }
            replyOk(payload)
            return
          }
          case 'detach': {
            const subId = typeof params.subId === 'string' ? params.subId : ''
            const detach = subId ? subscriptions.get(subId) : undefined
            if (detach) {
              subscriptions.delete(subId)
              detach()
              replyOk({ detached: true })
            } else {
              replyOk({ detached: false })
            }
            return
          }
          case 'shutdown': {
            replyOk({ ok: true, pid: process.pid }, () => {
              setImmediate(() => {
                void close({ destroySessions: true }).finally(() => {
                  options?.onShutdown?.()
                })
              })
            })
            return
          }
          default: {
            replyErr(`unknown_method:${String((req as { method?: unknown }).method ?? '')}`)
            return
          }
        }
      } catch (err) {
        replyErr(err instanceof Error ? err.message : String(err))
      }
    }

    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line) {
          let req: PtyDaemonRequest | null = null
          try {
            req = JSON.parse(line) as PtyDaemonRequest
          } catch {
            req = null
          }
          if (req && typeof req === 'object' && typeof req.id === 'number' && typeof req.method === 'string') {
            handleRequest(req)
          }
        }
        nl = buffer.indexOf('\n')
      }
    })

    socket.on('close', detachAllForSocket)
    socket.on('error', detachAllForSocket)
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error) => {
      server.off('listening', onListening)
      rejectListen(err)
    }
    const onListening = () => {
      server.off('error', onError)
      resolveListen()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(socketPath)
  })

  if (isUnixSocketPath(socketPath)) {
    try {
      chmodSync(socketPath, 0o600)
    } catch {
      /* ignore */
    }
  }

  return {
    socketPath,
    pid: process.pid,
    pool,
    close,
  }
}

async function runCliMain(): Promise<void> {
  if (process.platform !== 'win32') {
    process.on('SIGHUP', () => {
      /* Detached daemon ignores SIGHUP so parent shell/host exits never kill running PTYs */
    })
  }

  let daemon: RunningPtyDaemon
  try {
    daemon = await startPtyDaemonServer({
      onShutdown: () => {
        process.exit(0)
      },
    })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'EADDRINUSE') {
      process.exit(0)
    }
    console.error(`[biu-pty-daemon] failed to start:`, err instanceof Error ? err.message : err)
    process.exit(1)
  }

  const handleStopSignal = () => {
    void daemon.close({ destroySessions: true }).finally(() => process.exit(0))
  }
  process.on('SIGTERM', handleStopSignal)
  process.on('SIGINT', handleStopSignal)
}

const cliEntry = process.argv[1] ? resolve(process.argv[1]) : ''
if (cliEntry && cliEntry === fileURLToPath(import.meta.url)) {
  void runCliMain()
}
