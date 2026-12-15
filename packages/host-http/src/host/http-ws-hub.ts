import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Context } from 'cordis'
import { LRUCache } from 'lru-cache'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  currentAccountId,
  currentPluginId,
  currentRequestWorkspaceId,
  runWithAccount,
  runWithRequestWorkspace,
} from '@biu/host-runtime/data-paths'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { getAccountPort, getObservabilityPort, getRealtimePort, type RealtimeBusPort } from '@biu/host-runtime/ports'
import { bindTenantLifecycleRealtime } from '@biu/host-runtime/tenant-state'
import {
  GLOBAL_BROADCAST_EVENTS,
  WS_HEARTBEAT_INTERVAL_MS,
  WS_MAX_PAYLOAD_BYTES,
  authenticateSocket,
  deliverTenantEvent,
  isAccountScopedDatabaseEvent,
  isDroppableStreamEvent,
  maxWsPerAccount,
  safeSocketSend,
  upgradePath,
  type SocketMeta,
} from './http-ws-auth.ts'

export { deliverTenantEvent, type SocketMeta } from './http-ws-auth.ts'

const SESSION_TENANT_CACHE_TTL_MS = 30_000
const SESSION_READ_CACHE_TTL_MS = 30_000
const SESSION_CACHE_MAX_ENTRIES = 65_536
const SESSION_VISIBILITY_CACHE_MAX_ENTRIES = 16_384
export const SWEEP_REAUTH_INTERVAL_MS = 90_000
export const SWEEP_MAX_REAUTH_PER_TICK = 32
const RECENT_AUTH_CACHE_MAX_ENTRIES = 8_192
export const WS_SEQ_RING_CAPACITY = 2_048
export const WS_SEQ_RING_MAX_BYTES = 8 * 1024 * 1024
const WS_SEQ_MAX_WORKSPACES = 512
const GLOBAL_RING_KEY = '__global__'

function safeWsStringify(value: unknown): string | null {
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return null
  }
}

interface WsRingFrame {
  seq: number
  type: string
  payload: unknown
  ts: number
  workspaceId: string
  accountId: string
  sessionId: string
  accountScopedDb: boolean
  isGlobal: boolean
  serialized: string | null
  approxBytes: number
}

class WorkspaceSeqRing {
  seq = 0
  private readonly buffer: Array<WsRingFrame | undefined>
  private head = 0
  private count = 0
  private totalBytes = 0

  constructor(
    private readonly capacity: number = WS_SEQ_RING_CAPACITY,
    private readonly maxBytes: number = WS_SEQ_RING_MAX_BYTES,
  ) {
    this.buffer = new Array(Math.max(1, capacity))
  }

  private evictOldest(): void {
    if (this.count <= 0) return
    const evicted = this.buffer[this.head]
    if (evicted) {
      this.totalBytes = Math.max(0, this.totalBytes - evicted.approxBytes)
    }
    this.buffer[this.head] = undefined
    this.head = (this.head + 1) % this.capacity
    this.count -= 1
  }

  push(frame: Omit<WsRingFrame, 'seq' | 'approxBytes'>): WsRingFrame {
    const seq = ++this.seq
    const approxBytes = frame.serialized ? frame.serialized.length * 2 : 256
    const full: WsRingFrame = { ...frame, seq, approxBytes }
    if (this.count >= this.capacity) {
      this.evictOldest()
    }
    this.buffer[(this.head + this.count) % this.capacity] = full
    this.count += 1
    this.totalBytes += approxBytes
    while (this.count > 1 && this.totalBytes > this.maxBytes) {
      this.evictOldest()
    }
    return full
  }

  noteSerialized(frame: WsRingFrame, serialized: string): void {
    const nextBytes = Math.max(256, serialized.length * 2)
    const delta = nextBytes - frame.approxBytes
    frame.serialized = serialized
    // Free raw payload object graph once JSON string is materialized (replay filter only reads scalar metadata).
    frame.payload = undefined
    frame.approxBytes = nextBytes
    if (delta !== 0) {
      this.totalBytes = Math.max(0, this.totalBytes + delta)
      while (this.count > 1 && this.totalBytes > this.maxBytes) {
        this.evictOldest()
      }
    }
  }

  get oldestSeq(): number {
    if (this.count === 0) return 0
    return this.buffer[this.head]?.seq ?? 0
  }

  get size(): number {
    return this.count
  }

  get bytes(): number {
    return this.totalBytes
  }

  collectAfter(afterSeq: number): { reset: false; frames: WsRingFrame[] } | { reset: true; reason: 'server-restarted' | 'seq-evicted' } {
    if (afterSeq > this.seq) {
      return { reset: true, reason: 'server-restarted' }
    }
    if (afterSeq === this.seq) {
      return { reset: false, frames: [] }
    }
    const oldest = this.oldestSeq
    if (oldest === 0 || afterSeq < oldest - 1) {
      return { reset: true, reason: 'seq-evicted' }
    }
    const frames: WsRingFrame[] = []
    for (let i = 0; i < this.count; i += 1) {
      const item = this.buffer[(this.head + i) % this.capacity]
      if (item && item.seq > afterSeq) {
        frames.push(item)
      }
    }
    return { reset: false, frames }
  }
}

function parseAfterSeqParam(urlRaw: string | undefined): number | null {
  if (!urlRaw) return null
  try {
    const u = new URL(urlRaw, 'http://localhost')
    const raw = u.searchParams.get('afterSeq')
    if (raw == null || raw === '') return null
    const parsed = Number(raw)
    if (!Number.isInteger(parsed) || parsed < 0) return null
    return parsed
  } catch {
    return null
  }
}

type SessionVisibility =
  | { kind: 'private'; ownerAccountId: string; expiresAt: number }
  | { kind: 'shared-accounts'; allowedAccounts: Set<string>; expiresAt: number }
  | { kind: 'dynamic'; expiresAt: number }

interface RecordAccessSnapshot {
  private?: boolean
  scope?: 'personal' | 'shared' | 'workspace'
  ownerId?: string
  people?: Array<{ id?: string }>
  memberViews?: unknown[]
  channels?: unknown[]
  inheritance?: {
    mode?: 'inherit' | 'custom'
    hasParent?: boolean
    ancestors?: Array<{ scope?: string }>
  }
}

export const WS_PER_MESSAGE_DEFLATE = {
  threshold: 1024,
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
  zlibDeflateOptions: { level: 3 },
} as const

export class HttpWsHub {
  private sockets = new Set<WebSocket>()
  private socketsByWorkspace = new Map<string, Set<WebSocket>>()
  private socketsByAccount = new Map<string, Set<WebSocket>>()
  private unboundSockets = new Set<WebSocket>()
  private customSockets = new Set<WebSocket>()
  private customSocketsByAccount = new Map<string, Set<WebSocket>>()
  private customSocketsByServer = new Map<WebSocketServer, Set<WebSocket>>()
  private customSocketServer = new WeakMap<WebSocket, WebSocketServer>()
  private customSocketMeta = new WeakMap<WebSocket, SocketMeta>()
  private socketMeta = new WeakMap<WebSocket, SocketMeta>()
  private socketAlive = new WeakMap<WebSocket, boolean>()
  private sessionReadCache = new Map<string, { allowed: boolean; expiresAt: number }>()
  private sessionReadCacheHits = 0
  private sessionReadCacheMisses = 0
  private sessionVisibilityCache = new Map<string, SessionVisibility>()
  private sessionTenantCache = new Map<string, { workspaceId: string; accountId: string; expiresAt: number }>()
  private recentlyValidatedTokens = new Map<string, { accountId: string; verifiedAt: number }>()
  private recentlyValidatedMembers = new Map<string, number>()
  private sweepCursor = 0
  private sweepInFlight = false
  private readonly seqRingCapacity: number
  private readonly seqRings = new LRUCache<string, WorkspaceSeqRing>({ max: WS_SEQ_MAX_WORKSPACES })
  /** 同一 HTTP server 上只能有一条 upgrade 路由；多挂几个 `ws.Server({ server })` 会互相 abort 握手。 */
  private wsServers = new Map<string, WebSocketServer>()

  private sessionChunkBuffers = new Map<
    string,
    {
      payload: Record<string, unknown>
      event: { type: 'assistant/chunk'; text: string; channel?: string; seq?: number; ts?: number }
      workspaceId: string
      accountId: string
      timer: ReturnType<typeof setTimeout>
    }
  >()

  constructor(
    private readonly ctx: Context,
    private readonly emitBroadcast?: (type: string, payload: unknown, workspaceId?: string, accountId?: string) => void,
    private readonly onAuthzOrPluginsInvalidated?: (
      predicate?: (meta: { accountId?: string; workspaceId?: string }) => boolean,
    ) => void,
    opts?: { seqRingCapacity?: number },
  ) {
    this.seqRingCapacity = Math.max(1, opts?.seqRingCapacity ?? WS_SEQ_RING_CAPACITY)
  }

  private getOrCreateRing(workspaceId: string): WorkspaceSeqRing {
    const key = workspaceId || GLOBAL_RING_KEY
    let ring = this.seqRings.get(key)
    if (!ring) {
      ring = new WorkspaceSeqRing(this.seqRingCapacity)
      this.seqRings.set(key, ring)
    }
    return ring
  }

  getWorkspaceSeq(workspaceId = ''): number {
    const key = workspaceId || GLOBAL_RING_KEY
    return this.seqRings.get(key)?.seq ?? 0
  }

  getSeqRingStats(): { workspaces: number; maxWorkspaces: number; capacityPerWorkspace: number } {
    return {
      workspaces: this.seqRings.size,
      maxWorkspaces: WS_SEQ_MAX_WORKSPACES,
      capacityPerWorkspace: this.seqRingCapacity,
    }
  }

  private async canSocketReceiveFrameAsync(meta: SocketMeta, frame: WsRingFrame): Promise<boolean> {
    if (!deliverTenantEvent(meta, frame.type, { workspaceId: frame.workspaceId, accountId: frame.accountId })) {
      return false
    }
    if (frame.accountScopedDb && meta.accountId && meta.accountId !== frame.accountId) {
      return false
    }
    const store = getAccountPort(this.ctx)?.store
    if (
      !frame.isGlobal &&
      frame.workspaceId &&
      frame.type !== 'database' &&
      frame.sessionId &&
      (store?.canReadRecordAsync || store?.canReadRecord)
    ) {
      const visibility = await this.resolveSessionVisibilityAsync(frame.workspaceId, frame.sessionId, frame.accountId)
      if (visibility.kind === 'private') {
        return meta.accountId === visibility.ownerAccountId && meta.workspaceId === frame.workspaceId
      }
      if (visibility.kind === 'shared-accounts') {
        return Boolean(meta.accountId && visibility.allowedAccounts.has(meta.accountId) && meta.workspaceId === frame.workspaceId)
      }
      if ((frame.accountId && meta.accountId === frame.accountId) || (!frame.accountId && !meta.accountId)) {
        return true
      }
      return Boolean(meta.accountId && (await this.canAccountReadSessionAsync(frame.workspaceId, frame.sessionId, meta.accountId)))
    }
    return true
  }

  private async replayMissedFrames(socket: WebSocket, meta: SocketMeta, afterSeq: number): Promise<void> {
    const key = meta.workspaceId || GLOBAL_RING_KEY
    const ring = this.seqRings.get(key)
    const headSeq = ring?.seq ?? 0
    if (!ring) {
      if (afterSeq > 0) {
        safeSocketSend(
          socket,
          JSON.stringify({
            type: 'sync/reset',
            payload: { workspaceId: meta.workspaceId, reason: 'server-restarted', seq: 0 },
            ts: Date.now(),
          }),
        )
      }
      return
    }
    const collected = ring.collectAfter(afterSeq)
    if (collected.reset) {
      safeSocketSend(
        socket,
        JSON.stringify({
          type: 'sync/reset',
          payload: { workspaceId: meta.workspaceId, reason: collected.reason, seq: headSeq },
          ts: Date.now(),
        }),
      )
      return
    }
    for (const frame of collected.frames) {
      if (socket.readyState !== socket.OPEN) break
      if (!(await this.canSocketReceiveFrameAsync(meta, frame))) continue
      if (frame.serialized === null) {
        const text = safeWsStringify({
          type: frame.type,
          payload: frame.payload,
          ts: frame.ts,
          seq: frame.seq,
        })
        if (!text) continue
        ring.noteSerialized(frame, text)
      }
      const outcome = safeSocketSend(socket, frame.serialized!, false)
      if (outcome === 'kicked') {
        this.unregisterSocket(socket)
        break
      }
    }
  }

  getWsGaugeStats(): {
    connections: number
    maxBufferedBytes: number
    customConnections: number
    pendingChunkBuffers: number
    seqRingFrames: number
  } {
    let maxBufferedBytes = 0
    for (const socket of this.sockets) {
      const b = socket.bufferedAmount || 0
      if (b > maxBufferedBytes) maxBufferedBytes = b
    }
    for (const socket of this.customSockets) {
      const b = socket.bufferedAmount || 0
      if (b > maxBufferedBytes) maxBufferedBytes = b
    }
    let seqRingFrames = 0
    for (const ring of this.seqRings.values()) {
      seqRingFrames += ring.size
    }
    return {
      connections: this.sockets.size + this.customSockets.size,
      maxBufferedBytes,
      customConnections: this.customSockets.size,
      pendingChunkBuffers: this.sessionChunkBuffers.size,
      seqRingFrames,
    }
  }

  getSeqRingsCacheStats(): { size: number; maxSize: number; bytes: number } {
    let bytes = 0
    for (const ring of this.seqRings.values()) {
      bytes += ring.bytes
    }
    return {
      size: this.seqRings.size,
      maxSize: WS_SEQ_MAX_WORKSPACES,
      bytes,
    }
  }

  getSessionVisibilityCacheStats(): { size: number; maxSize: number } {
    return { size: this.sessionVisibilityCache.size, maxSize: SESSION_VISIBILITY_CACHE_MAX_ENTRIES }
  }

  getSessionTenantCacheStats(): { size: number; maxSize: number } {
    return { size: this.sessionTenantCache.size, maxSize: SESSION_CACHE_MAX_ENTRIES }
  }

  getRecentAuthCacheStats(): {
    tokens: { size: number; maxSize: number }
    members: { size: number; maxSize: number }
  } {
    return {
      tokens: { size: this.recentlyValidatedTokens.size, maxSize: RECENT_AUTH_CACHE_MAX_ENTRIES },
      members: { size: this.recentlyValidatedMembers.size, maxSize: RECENT_AUTH_CACHE_MAX_ENTRIES },
    }
  }

  getSessionReadCacheStats(): { size: number; maxSize: number; hits: number; misses: number } {
    return {
      size: this.sessionReadCache.size,
      maxSize: SESSION_CACHE_MAX_ENTRIES,
      hits: this.sessionReadCacheHits,
      misses: this.sessionReadCacheMisses,
    }
  }

  private dispatchBroadcast(type: string, payload: unknown, workspaceId?: string, accountId?: string) {
    if (this.emitBroadcast) {
      this.emitBroadcast(type, payload, workspaceId, accountId)
    } else {
      this.broadcast(type, payload, workspaceId, accountId)
    }
  }

  attach(server: Server): () => void {
    const hub = new WebSocketServer({
      noServer: true,
      maxPayload: WS_MAX_PAYLOAD_BYTES,
      perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
    })
    hub.on('error', (error) => {
      this.ctx.logger('http').warn(`ws hub error: ${String(error)}`)
    })
    this.wsServers.set('/ws', hub)
    const realtime = getRealtimePort(this.ctx)
    const unsubBroadcast = realtime?.subscribe<{
      type: string
      payload: unknown
      workspaceId?: string
      accountId?: string
      sessionId?: string
    }>('biu:ws:broadcast', ({ payload }) => {
      this.deliverLocalBroadcast(payload.type, payload.payload, payload.workspaceId ?? '', payload.accountId ?? '', payload.sessionId ?? '')
    })
    const unsubAccount = realtime?.subscribe<{
      accountId: string
      type: string
      payload: unknown
    }>('biu:ws:account', ({ payload }) => {
      this.deliverLocalAccountBroadcast(payload.accountId, payload.type, payload.payload)
    })
    const unsubAccounts = realtime?.subscribe<{
      accountIds: string[]
      type: string
      payload: unknown
    }>('biu:ws:accounts', ({ payload }) => {
      this.deliverLocalAccountsBroadcast(payload.accountIds, payload.type, payload.payload)
    })
    const unsubAuthz = realtime?.subscribe('biu:authz:invalidate', () => {
      this.clearAuthzCaches()
      this.onAuthzOrPluginsInvalidated?.()
    })
    const unsubSessionRevoked = realtime?.subscribe<{ accountId?: unknown }>('biu:session:revoked', (message) => {
      if (message.originNodeId && message.originNodeId === realtime.nodeId) return
      const accountId =
        message.payload && typeof message.payload === 'object' && typeof message.payload.accountId === 'string'
          ? message.payload.accountId.trim()
          : ''
      if (!accountId) return
      const store = getAccountPort(this.ctx)?.store as { invalidateAccountCaches?: (id: string) => void } | undefined
      store?.invalidateAccountCaches?.(accountId)
      this.disconnectRevokedSessions(accountId)
    })
    bindTenantLifecycleRealtime(this.ctx)
    const unsubAccountReq = this.ctx.on('account/request', (payload: { accountId?: string; token?: string }) => {
      if (payload?.token && payload?.accountId) {
        this.markTokenRecentlyValidated(payload.token, payload.accountId)
      }
    })
    hub.on('connection', async (socket, request: IncomingMessage) => {
      try {
        socket.on('error', (error) => {
          this.ctx.logger('http').warn(`ws client error (/ws): ${String(error)}`)
          this.unregisterSocket(socket)
          try {
            socket.terminate()
          } catch {
            /* ignore */
          }
        })
        socket.on('pong', () => {
          this.socketAlive.set(socket, true)
        })
        socket.on('close', () => {
          this.unregisterSocket(socket)
        })
        let auth
        try {
          auth = await authenticateSocket(this.ctx, request)
        } catch (err) {
          this.ctx.logger?.('http')?.warn(`ws auth error (/ws): ${String(err)}`)
          if (socket.readyState === socket.OPEN) {
            socket.close(4401, 'tenant')
          }
          return
        }
        if (socket.readyState !== socket.OPEN) return
        if (auth.error) {
          socket.close(auth.error, auth.error === 4403 ? 'workspace' : 'tenant')
          return
        }
        this.registerSocket(socket, auth)
        const headSeq = this.getWorkspaceSeq(auth.workspaceId)
        safeSocketSend(
          socket,
          JSON.stringify({ type: 'hello', payload: { ok: true, workspaceId: auth.workspaceId, seq: headSeq } }),
        )
        const afterSeq = parseAfterSeqParam(request.url)
        if (afterSeq !== null) {
          await this.replayMissedFrames(socket, auth, afterSeq)
        }
      } catch (err) {
        this.ctx.logger?.('http')?.warn(`ws connection setup failed (/ws): ${String(err)}`)
        this.unregisterSocket(socket)
        try {
          socket.terminate()
        } catch {
          /* ignore */
        }
      }
    })
    const heartbeatTimer = setInterval(() => {
      if (this.sweepInFlight) return
      this.sweepInFlight = true
      void this.sweepSockets()
        .catch((err) => {
          this.ctx.logger?.('http')?.warn(`ws heartbeat sweep failed: ${String(err)}`)
        })
        .finally(() => {
          this.sweepInFlight = false
        })
    }, WS_HEARTBEAT_INTERVAL_MS)
    heartbeatTimer.unref()
    const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const wss = this.wsServers.get(upgradePath(req))
      if (!wss) {
        socket.destroy()
        return
      }
      const onPreUpgradeError = () => {
        try {
          socket.destroy()
        } catch {
          /* ignore */
        }
      }
      socket.on('error', onPreUpgradeError)
      try {
        wss.handleUpgrade(req, socket, head, (ws) => {
          socket.off('error', onPreUpgradeError)
          wss.emit('connection', ws, req)
        })
      } catch {
        socket.off('error', onPreUpgradeError)
        try {
          socket.destroy()
        } catch {
          /* ignore */
        }
      }
    }
    server.on('upgrade', onUpgrade)
    return () => {
      unsubBroadcast?.()
      unsubAccount?.()
      unsubAccounts?.()
      unsubAuthz?.()
      unsubSessionRevoked?.()
      unsubAccountReq?.()
      this.clearSessionChunkBuffers()
      clearInterval(heartbeatTimer)
      for (const socket of [...this.sockets]) {
        this.unregisterSocket(socket)
        try {
          socket.terminate()
        } catch {
          /* ignore */
        }
      }
      for (const socket of [...this.customSockets]) {
        this.unregisterCustomSocket(socket)
        try {
          socket.terminate()
        } catch {
          /* ignore */
        }
      }
      this.customSocketsByServer.clear()
      this.customSocketsByAccount.clear()
      server.off('upgrade', onUpgrade)
      hub.close()
      this.wsServers.delete('/ws')
    }
  }

  /** 在已有 HTTP 服务上再挂一条 WebSocket 路径（和 /ws 共用一条 upgrade 分发，互不 abort）。 */
  registerWsPath(path: string, handler: (socket: WebSocket, request: IncomingMessage) => void) {
    if (this.wsServers.has(path)) {
      throw new Error(`WebSocket path "${path}" is already registered`)
    }
    const pluginId = currentPluginId()
    return this.ctx.effect(() => {
      if (this.wsServers.has(path)) {
        throw new Error(`WebSocket path "${path}" is already registered`)
      }
      const wss = new WebSocketServer({
        noServer: true,
        maxPayload: WS_MAX_PAYLOAD_BYTES,
        perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
      })
      wss.on('error', (error) => {
        this.ctx.logger('http').warn(`ws server error (${path}): ${String(error)}`)
      })
      wss.on('connection', async (socket, request) => {
        // Buffer any early client frames (e.g. immediate Yjs SUBSCRIBE sent in ws.onopen)
        // that arrive while `authenticateSocket` awaits async ticket verification, so
        // they are replayed cleanly once `handler` attaches its `'message'` listener.
        const preAuthMessages: Array<[unknown, boolean]> = []
        const MAX_PRE_AUTH_BUFFERED = 64
        const capturePreAuthMessage = (data: unknown, isBinary: boolean) => {
          if (preAuthMessages.length < MAX_PRE_AUTH_BUFFERED) {
            preAuthMessages.push([data, isBinary])
          }
        }
        const releasePreAuthBuffer = () => {
          socket.off('message', capturePreAuthMessage)
        }
        socket.on('message', capturePreAuthMessage)
        try {
          socket.on('error', (error) => {
            releasePreAuthBuffer()
            preAuthMessages.length = 0
            this.ctx.logger('http').warn(`ws client error (${path}): ${String(error)}`)
            this.unregisterCustomSocket(socket)
            try {
              socket.terminate()
            } catch {
              /* ignore */
            }
          })
          socket.on('pong', () => {
            this.socketAlive.set(socket, true)
          })
          socket.on('close', () => {
            releasePreAuthBuffer()
            preAuthMessages.length = 0
            this.unregisterCustomSocket(socket)
          })
          let auth
          try {
            auth = await authenticateSocket(this.ctx, request)
          } catch (err) {
            releasePreAuthBuffer()
            preAuthMessages.length = 0
            this.ctx.logger?.('http')?.warn(`ws auth error (${path}): ${String(err)}`)
            if (socket.readyState === socket.OPEN) {
              socket.close(4401, 'tenant')
            }
            return
          }
          if (socket.readyState !== socket.OPEN) {
            releasePreAuthBuffer()
            preAuthMessages.length = 0
            return
          }
          if (getRuntimePolicy().authzMode === 'rbac') {
            if (auth.error) {
              releasePreAuthBuffer()
              preAuthMessages.length = 0
              socket.close(auth.error, auth.error === 4403 ? 'workspace' : 'tenant')
              return
            }
            const store = getAccountPort(this.ctx)?.store
            const canAccessPlugin = pluginId
              ? store?.canAccessPluginAsync
                ? await store.canAccessPluginAsync(auth.accountId, auth.workspaceId, pluginId)
                : Boolean(store?.canAccessPlugin?.(auth.accountId, auth.workspaceId, pluginId))
              : true
            if (pluginId && !canAccessPlugin) {
              releasePreAuthBuffer()
              preAuthMessages.length = 0
              socket.close(4403, 'plugin access')
              return
            }
          }
          this.registerCustomSocket(socket, wss, auth)
          releasePreAuthBuffer()
          const pending = preAuthMessages.splice(0)
          await Promise.resolve(
            runWithAccount(auth.accountId, () => runWithRequestWorkspace(auth.workspaceId, () => handler(socket, request))),
          )
          for (const [data, isBinary] of pending) {
            if (socket.readyState !== socket.OPEN) break
            socket.emit('message', data, isBinary)
          }
        } catch (err) {
          releasePreAuthBuffer()
          preAuthMessages.length = 0
          this.ctx.logger?.('http')?.warn(`ws handler error (${path}): ${String(err)}`)
          this.unregisterCustomSocket(socket)
          try {
            socket.terminate()
          } catch {
            /* ignore */
          }
        }
      })
      this.wsServers.set(path, wss)
      return () => {
        const tracked = this.customSocketsByServer.get(wss)
        if (tracked) {
          for (const socket of [...tracked]) {
            this.unregisterCustomSocket(socket)
            try {
              socket.terminate()
            } catch {
              /* ignore */
            }
          }
          this.customSocketsByServer.delete(wss)
        }
        if (this.wsServers.get(path) === wss) this.wsServers.delete(path)
        wss.close()
      }
    }, `http.ws ${path}`)
  }

  /** Flush any buffered assistant/chunk for `sessionId` immediately before non-chunk events. */
  flushSessionChunk(sessionId: string) {
    const entry = this.sessionChunkBuffers.get(sessionId)
    if (!entry) return
    clearTimeout(entry.timer)
    this.sessionChunkBuffers.delete(sessionId)
    this.dispatchBroadcast(
      'session',
      { ...entry.payload, event: entry.event },
      entry.workspaceId || undefined,
      entry.accountId || undefined,
    )
  }

  /** Coalesce rapid `assistant/chunk` tokens into 25ms WS frames while strictly preserving event order. */
  enqueueSessionEvent(payload: unknown, coalesceMs = 25) {
    if (!payload || typeof payload !== 'object') {
      this.dispatchBroadcast('session', payload)
      return
    }
    const rec = payload as Record<string, unknown>
    const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : ''
    const ev = rec.event && typeof rec.event === 'object' ? (rec.event as Record<string, unknown>) : null
    if (!sessionId || !ev || ev.type !== 'assistant/chunk' || typeof ev.text !== 'string' || coalesceMs <= 0) {
      if (sessionId) this.flushSessionChunk(sessionId)
      this.dispatchBroadcast('session', payload)
      return
    }
    const wsId = (typeof rec.workspaceId === 'string' ? rec.workspaceId : '') || currentRequestWorkspaceId()
    const acctId = (typeof rec.accountId === 'string' ? rec.accountId : '') || currentAccountId()
    const channel = typeof ev.channel === 'string' ? ev.channel : undefined
    const existing = this.sessionChunkBuffers.get(sessionId)
    if (existing) {
      if (existing.event.channel === channel && existing.workspaceId === wsId && existing.accountId === acctId) {
        existing.event.text += ev.text
        if (typeof ev.seq === 'number') existing.event.seq = ev.seq
        if (typeof ev.ts === 'number') existing.event.ts = ev.ts
        return
      }
      this.flushSessionChunk(sessionId)
    }
    const timer = setTimeout(() => {
      this.flushSessionChunk(sessionId)
    }, coalesceMs)
    timer.unref?.()
    this.sessionChunkBuffers.set(sessionId, {
      payload: rec,
      event: {
        type: 'assistant/chunk',
        text: ev.text,
        ...(channel ? { channel } : {}),
        ...(typeof ev.seq === 'number' ? { seq: ev.seq } : {}),
        ...(typeof ev.ts === 'number' ? { ts: ev.ts } : {}),
      },
      workspaceId: wsId,
      accountId: acctId,
      timer,
    })
  }

  clearSessionChunkBuffers() {
    for (const entry of this.sessionChunkBuffers.values()) {
      clearTimeout(entry.timer)
    }
    this.sessionChunkBuffers.clear()
  }

  registerSocket(socket: WebSocket, meta: SocketMeta) {
    if (getRuntimePolicy().enforceTenantQuotas && meta.accountId) {
      const existing = this.socketsByAccount.get(meta.accountId)
      const cap = maxWsPerAccount()
      if (existing && existing.size >= cap) {
        const oldest = existing.values().next().value as WebSocket | undefined
        if (oldest) {
          this.unregisterSocket(oldest)
          oldest.close(4429, 'too many connections')
        }
      }
    }
    this.socketMeta.set(socket, meta)
    this.socketAlive.set(socket, true)
    this.sockets.add(socket)
    if (meta.workspaceId) {
      let bucket = this.socketsByWorkspace.get(meta.workspaceId)
      if (!bucket) {
        bucket = new Set()
        this.socketsByWorkspace.set(meta.workspaceId, bucket)
      }
      bucket.add(socket)
    } else {
      this.unboundSockets.add(socket)
    }
    if (meta.accountId) {
      let bucket = this.socketsByAccount.get(meta.accountId)
      if (!bucket) {
        bucket = new Set()
        this.socketsByAccount.set(meta.accountId, bucket)
      }
      bucket.add(socket)
    }
  }

  unregisterSocket(socket: WebSocket) {
    const meta = this.socketMeta.get(socket)
    this.sockets.delete(socket)
    this.unboundSockets.delete(socket)
    this.socketAlive.delete(socket)
    if (meta?.workspaceId) {
      const bucket = this.socketsByWorkspace.get(meta.workspaceId)
      bucket?.delete(socket)
      if (bucket && bucket.size === 0) this.socketsByWorkspace.delete(meta.workspaceId)
    }
    if (meta?.accountId) {
      const bucket = this.socketsByAccount.get(meta.accountId)
      bucket?.delete(socket)
      if (bucket && bucket.size === 0) this.socketsByAccount.delete(meta.accountId)
    }
    this.socketMeta.delete(socket)
  }

  private registerCustomSocket(socket: WebSocket, wss: WebSocketServer, meta: SocketMeta) {
    if (getRuntimePolicy().enforceTenantQuotas && meta.accountId) {
      const existing = this.customSocketsByAccount.get(meta.accountId)
      const cap = maxWsPerAccount()
      if (existing && existing.size >= cap) {
        const oldest = existing.values().next().value as WebSocket | undefined
        if (oldest) {
          this.unregisterCustomSocket(oldest)
          try {
            oldest.close(4429, 'too many connections')
          } catch {
            try {
              oldest.terminate()
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
    this.customSockets.add(socket)
    this.customSocketServer.set(socket, wss)
    this.customSocketMeta.set(socket, meta)
    this.socketAlive.set(socket, true)
    let bucket = this.customSocketsByServer.get(wss)
    if (!bucket) {
      bucket = new Set()
      this.customSocketsByServer.set(wss, bucket)
    }
    bucket.add(socket)
    if (meta.accountId) {
      let accountBucket = this.customSocketsByAccount.get(meta.accountId)
      if (!accountBucket) {
        accountBucket = new Set()
        this.customSocketsByAccount.set(meta.accountId, accountBucket)
      }
      accountBucket.add(socket)
    }
  }

  private unregisterCustomSocket(socket: WebSocket) {
    const meta = this.customSocketMeta.get(socket)
    this.customSockets.delete(socket)
    this.socketAlive.delete(socket)
    const wss = this.customSocketServer.get(socket)
    if (wss) {
      const bucket = this.customSocketsByServer.get(wss)
      bucket?.delete(socket)
      if (bucket && bucket.size === 0) this.customSocketsByServer.delete(wss)
      this.customSocketServer.delete(socket)
    }
    if (meta?.accountId) {
      const accountBucket = this.customSocketsByAccount.get(meta.accountId)
      accountBucket?.delete(socket)
      if (accountBucket && accountBucket.size === 0) this.customSocketsByAccount.delete(meta.accountId)
    }
    this.customSocketMeta.delete(socket)
  }

  private markTokenRecentlyValidated(token: string, accountId: string, now = Date.now()) {
    if (!token || !accountId) return
    this.recentlyValidatedTokens.delete(token)
    if (this.recentlyValidatedTokens.size >= RECENT_AUTH_CACHE_MAX_ENTRIES) {
      const oldest = this.recentlyValidatedTokens.keys().next().value
      if (oldest !== undefined) this.recentlyValidatedTokens.delete(oldest)
    }
    this.recentlyValidatedTokens.set(token, { accountId, verifiedAt: now })
  }

  private markMemberRecentlyValidated(memberKey: string, now = Date.now()) {
    this.recentlyValidatedMembers.delete(memberKey)
    if (this.recentlyValidatedMembers.size >= RECENT_AUTH_CACHE_MAX_ENTRIES) {
      const oldest = this.recentlyValidatedMembers.keys().next().value
      if (oldest !== undefined) this.recentlyValidatedMembers.delete(oldest)
    }
    this.recentlyValidatedMembers.set(memberKey, now)
  }

  private clearAuthzCaches() {
    this.sessionReadCache.clear()
    this.sessionVisibilityCache.clear()
    this.recentlyValidatedTokens.clear()
    this.recentlyValidatedMembers.clear()
  }

  private pingSocketSafely(socket: WebSocket, onFail: () => void) {
    try {
      socket.ping(undefined, undefined, (err) => {
        if (err) {
          onFail()
        }
      })
    } catch {
      onFail()
    }
  }

  /** 定期清理僵死连接，并分批/去重兜底复核云端 token/成员资格（不在每次广播热路径查 SQLite，也不在单 tick 阻塞 200 次同步写库）。 */
  async sweepSockets(now = Date.now()): Promise<void> {
    const obs = getObservabilityPort(this.ctx)
    const runSweep = () => this.sweepSocketsInner(now, obs)
    if (obs?.runWithObsContext) {
      await obs.runWithObsContext('ws:sweep', runSweep)
    } else {
      await runSweep()
    }
  }

  private async sweepSocketsInner(now: number, obs: ReturnType<typeof getObservabilityPort>): Promise<void> {
    const sweepStarted = obs ? performance.now() : 0
    const store = getAccountPort(this.ctx)?.store
    const tokenAccountCache = new Map<string, string | null>()
    const memberCache = new Map<string, boolean>()
    const list = [...this.sockets]
    const count = list.length
    const start = count > 0 ? this.sweepCursor % count : 0
    let dbReauthsThisTick = 0
    let nextCursor = start

    for (let i = 0; i < count; i += 1) {
      const idx = (start + i) % count
      const socket = list[idx]!
      if (socket.readyState !== socket.OPEN) {
        this.unregisterSocket(socket)
        continue
      }
      if (this.socketAlive.get(socket) === false) {
        this.unregisterSocket(socket)
        try {
          socket.terminate()
        } catch {
          /* ignore */
        }
        continue
      }
      const meta = this.socketMeta.get(socket)
      if (meta?.accountId && meta.workspaceId && store) {
        let tokenValid = true
        let didDbCheck = false
        if (store.accountByTokenAsync || store.accountByToken) {
          let resolvedId = tokenAccountCache.get(meta.token)
          if (resolvedId === undefined) {
            const recent = this.recentlyValidatedTokens.get(meta.token)
            if (recent && recent.accountId === meta.accountId && now - recent.verifiedAt < SWEEP_REAUTH_INTERVAL_MS) {
              resolvedId = recent.accountId
              tokenAccountCache.set(meta.token, resolvedId)
            } else if (dbReauthsThisTick < SWEEP_MAX_REAUTH_PER_TICK) {
              resolvedId = store.accountByTokenAsync
                ? ((await store.accountByTokenAsync(meta.token))?.id ?? null)
                : (store.accountByToken?.(meta.token)?.id ?? null)
              tokenAccountCache.set(meta.token, resolvedId)
              didDbCheck = true
              if (resolvedId === meta.accountId) {
                this.markTokenRecentlyValidated(meta.token, meta.accountId, now)
              } else {
                this.recentlyValidatedTokens.delete(meta.token)
              }
            }
          }
          if (resolvedId !== undefined) {
            tokenValid = resolvedId === meta.accountId
          }
        }
        let isMember = true
        if (tokenValid && (store.isMemberAsync || store.isMember)) {
          const memberKey = `${meta.accountId}\0${meta.workspaceId}`
          let cached = memberCache.get(memberKey)
          if (cached === undefined) {
            const recentMember = this.recentlyValidatedMembers.get(memberKey)
            if (recentMember !== undefined && now - recentMember < SWEEP_REAUTH_INTERVAL_MS) {
              cached = true
              memberCache.set(memberKey, true)
            } else if (didDbCheck || dbReauthsThisTick < SWEEP_MAX_REAUTH_PER_TICK) {
              cached = store.isMemberAsync
                ? Boolean(await store.isMemberAsync(meta.accountId, meta.workspaceId))
                : Boolean(store.isMember?.(meta.accountId, meta.workspaceId))
              memberCache.set(memberKey, cached)
              didDbCheck = true
              if (cached) {
                this.markMemberRecentlyValidated(memberKey, now)
              } else {
                this.recentlyValidatedMembers.delete(memberKey)
              }
            }
          }
          if (cached !== undefined) {
            isMember = cached
          }
        }
        if (didDbCheck) {
          dbReauthsThisTick += 1
          nextCursor = (idx + 1) % count
        }
        if (!tokenValid || !isMember) {
          this.unregisterSocket(socket)
          try {
            socket.close(4403, 'membership revoked')
          } catch {
            try {
              socket.terminate()
            } catch {
              /* ignore */
            }
          }
          continue
        }
      }
      this.socketAlive.set(socket, false)
      this.pingSocketSafely(socket, () => {
        this.unregisterSocket(socket)
        try {
          socket.terminate()
        } catch {
          /* ignore */
        }
      })
    }
    this.sweepCursor = count > 0 ? nextCursor : 0

    for (const socket of [...this.customSockets]) {
      if (socket.readyState !== socket.OPEN) {
        this.unregisterCustomSocket(socket)
        continue
      }
      if (this.socketAlive.get(socket) === false) {
        this.unregisterCustomSocket(socket)
        try {
          socket.terminate()
        } catch {
          /* ignore */
        }
        continue
      }
      const meta = this.customSocketMeta.get(socket)
      if (meta?.accountId && meta.workspaceId && store) {
        let tokenValid = true
        let didDbCheck = false
        if (meta.token && (store.accountByTokenAsync || store.accountByToken)) {
          let resolvedId = tokenAccountCache.get(meta.token)
          if (resolvedId === undefined) {
            const recent = this.recentlyValidatedTokens.get(meta.token)
            if (recent && recent.accountId === meta.accountId && now - recent.verifiedAt < SWEEP_REAUTH_INTERVAL_MS) {
              resolvedId = recent.accountId
              tokenAccountCache.set(meta.token, resolvedId)
            } else if (dbReauthsThisTick < SWEEP_MAX_REAUTH_PER_TICK) {
              resolvedId = store.accountByTokenAsync
                ? ((await store.accountByTokenAsync(meta.token))?.id ?? null)
                : (store.accountByToken?.(meta.token)?.id ?? null)
              tokenAccountCache.set(meta.token, resolvedId)
              didDbCheck = true
              if (resolvedId === meta.accountId) {
                this.markTokenRecentlyValidated(meta.token, meta.accountId, now)
              } else {
                this.recentlyValidatedTokens.delete(meta.token)
              }
            }
          }
          if (resolvedId !== undefined) {
            tokenValid = resolvedId === meta.accountId
          }
        }
        let isMember = true
        if (tokenValid && (store.isMemberAsync || store.isMember)) {
          const memberKey = `${meta.accountId}\0${meta.workspaceId}`
          let cached = memberCache.get(memberKey)
          if (cached === undefined) {
            const recentMember = this.recentlyValidatedMembers.get(memberKey)
            if (recentMember !== undefined && now - recentMember < SWEEP_REAUTH_INTERVAL_MS) {
              cached = true
              memberCache.set(memberKey, true)
            } else if (didDbCheck || dbReauthsThisTick < SWEEP_MAX_REAUTH_PER_TICK) {
              cached = store.isMemberAsync
                ? Boolean(await store.isMemberAsync(meta.accountId, meta.workspaceId))
                : Boolean(store.isMember?.(meta.accountId, meta.workspaceId))
              memberCache.set(memberKey, cached)
              didDbCheck = true
              if (cached) {
                this.markMemberRecentlyValidated(memberKey, now)
              } else {
                this.recentlyValidatedMembers.delete(memberKey)
              }
            }
          }
          if (cached !== undefined) {
            isMember = cached
          }
        }
        if (didDbCheck) {
          dbReauthsThisTick += 1
        }
        if (!tokenValid || !isMember) {
          this.unregisterCustomSocket(socket)
          try {
            socket.close(4403, 'membership revoked')
          } catch {
            try {
              socket.terminate()
            } catch {
              /* ignore */
            }
          }
          continue
        }
      }
      this.socketAlive.set(socket, false)
      this.pingSocketSafely(socket, () => {
        this.unregisterCustomSocket(socket)
        try {
          socket.terminate()
        } catch {
          /* ignore */
        }
      })
    }
    if (obs) {
      obs.recordWsSweep(performance.now() - sweepStarted)
    }
  }

  private evictSessionReadCache(predicate: (meta: { accountId?: string; workspaceId?: string }) => boolean) {
    for (const key of this.sessionReadCache.keys()) {
      const firstSep = key.indexOf('\0')
      const lastSep = key.lastIndexOf('\0')
      if (firstSep < 0 || lastSep <= firstSep) {
        this.sessionReadCache.delete(key)
        continue
      }
      const workspaceId = key.slice(0, firstSep)
      const accountId = key.slice(lastSep + 1)
      if (predicate({ workspaceId, accountId })) {
        this.sessionReadCache.delete(key)
      }
    }
    for (const [key, entry] of this.sessionVisibilityCache) {
      const sep = key.indexOf('\0')
      if (sep < 0) {
        this.sessionVisibilityCache.delete(key)
        continue
      }
      const workspaceId = key.slice(0, sep)
      const ownerId = entry.kind === 'private' ? entry.ownerAccountId : undefined
      if (predicate({ workspaceId, accountId: ownerId }) || predicate({ workspaceId })) {
        this.sessionVisibilityCache.delete(key)
      } else if (entry.kind === 'shared-accounts') {
        for (const accId of entry.allowedAccounts) {
          if (predicate({ workspaceId, accountId: accId })) {
            this.sessionVisibilityCache.delete(key)
            break
          }
        }
      }
    }
    for (const [token, entry] of this.recentlyValidatedTokens) {
      if (predicate({ accountId: entry.accountId })) {
        this.recentlyValidatedTokens.delete(token)
      }
    }
    for (const key of this.recentlyValidatedMembers.keys()) {
      const sep = key.indexOf('\0')
      if (sep < 0) {
        this.recentlyValidatedMembers.delete(key)
        continue
      }
      const accountId = key.slice(0, sep)
      const workspaceId = key.slice(sep + 1)
      if (predicate({ accountId, workspaceId })) {
        this.recentlyValidatedMembers.delete(key)
      }
    }
  }

  /** 租户吊销或工作区删除时立即踢出匹配的 WebSocket 长连接并局部失效权限缓存。 */
  disconnectTenantSockets(
    predicate: (meta: { accountId?: string; workspaceId?: string }) => boolean,
    reason = 'tenant revoked',
  ): number {
    this.evictSessionReadCache(predicate)
    this.onAuthzOrPluginsInvalidated?.(predicate)
    let closed = 0
    for (const socket of [...this.sockets]) {
      const meta = this.socketMeta.get(socket)
      if (!meta || !predicate(meta)) continue
      this.unregisterSocket(socket)
      try {
        socket.close(4403, reason)
      } catch {
        try {
          socket.terminate()
        } catch {
          /* ignore */
        }
      }
      closed += 1
    }
    for (const socket of [...this.customSockets]) {
      const meta = this.customSocketMeta.get(socket)
      if (!meta || !predicate(meta)) continue
      this.unregisterCustomSocket(socket)
      try {
        socket.close(4403, reason)
      } catch {
        try {
          socket.terminate()
        } catch {
          /* ignore */
        }
      }
      closed += 1
    }
    return closed
  }

  private resolveSessionTenant(sessionId: string): { workspaceId: string; accountId: string } | null {
    const now = Date.now()
    const cached = this.sessionTenantCache.get(sessionId)
    if (cached && cached.expiresAt > now) return cached
    const tenant = getAccountPort(this.ctx)?.store?.tenantForRecord?.('/agents', sessionId)
    if (!tenant?.workspaceId && !tenant?.accountId) return null
    const entry = {
      workspaceId: tenant?.workspaceId ?? '',
      accountId: tenant?.accountId ?? '',
      expiresAt: now + SESSION_TENANT_CACHE_TTL_MS,
    }
    if (this.sessionTenantCache.size >= SESSION_CACHE_MAX_ENTRIES) {
      const oldest = this.sessionTenantCache.keys().next().value
      if (oldest !== undefined) this.sessionTenantCache.delete(oldest)
    }
    this.sessionTenantCache.set(sessionId, entry)
    return entry
  }

  private async resolveSessionTenantAsync(sessionId: string): Promise<{ workspaceId: string; accountId: string } | null> {
    const now = Date.now()
    const cached = this.sessionTenantCache.get(sessionId)
    if (cached && cached.expiresAt > now) return cached
    const store = getAccountPort(this.ctx)?.store
    const tenant = store?.tenantForRecordAsync
      ? await store.tenantForRecordAsync('/agents', sessionId)
      : store?.tenantForRecord?.('/agents', sessionId)
    if (!tenant?.workspaceId && !tenant?.accountId) return null
    const entry = {
      workspaceId: tenant?.workspaceId ?? '',
      accountId: tenant?.accountId ?? '',
      expiresAt: now + SESSION_TENANT_CACHE_TTL_MS,
    }
    if (this.sessionTenantCache.size >= SESSION_CACHE_MAX_ENTRIES) {
      const oldest = this.sessionTenantCache.keys().next().value
      if (oldest !== undefined) this.sessionTenantCache.delete(oldest)
    }
    this.sessionTenantCache.set(sessionId, entry)
    return entry
  }

  private resolveSessionVisibility(workspaceId: string, sessionId: string, ownerAccountId: string): SessionVisibility {
    const now = Date.now()
    const key = `${workspaceId}\0${sessionId}`
    const cached = this.sessionVisibilityCache.get(key)
    if (cached && cached.expiresAt > now) return cached

    const store = getAccountPort(this.ctx)?.store as
      | {
          recordAccess?: (actorId: string, collection: string, recordId: string) => RecordAccessSnapshot
        }
      | undefined
    let resolved: SessionVisibility = { kind: 'dynamic', expiresAt: now + SESSION_READ_CACHE_TTL_MS }

    if (ownerAccountId && typeof store?.recordAccess === 'function') {
      try {
        const access = runWithAccount(ownerAccountId, () =>
          runWithRequestWorkspace(workspaceId, () => store.recordAccess!(ownerAccountId, '/agents', sessionId)),
        )
        const ownerId = String(access?.ownerId || ownerAccountId).trim()
        if (access?.private === true && access.scope === 'personal' && ownerId) {
          resolved = { kind: 'private', ownerAccountId: ownerId, expiresAt: now + SESSION_READ_CACHE_TTL_MS }
        } else if (
          access?.scope === 'shared' &&
          ownerId &&
          (!access.memberViews || access.memberViews.length === 0) &&
          (!access.channels || access.channels.length === 0) &&
          (!access.inheritance?.hasParent || access.inheritance.mode !== 'inherit')
        ) {
          const allowedAccounts = new Set<string>([ownerId])
          for (const person of access.people ?? []) {
            if (person?.id) allowedAccounts.add(person.id)
          }
          resolved = { kind: 'shared-accounts', allowedAccounts, expiresAt: now + SESSION_READ_CACHE_TTL_MS }
        }
      } catch {
        resolved = { kind: 'dynamic', expiresAt: now + SESSION_READ_CACHE_TTL_MS }
      }
    }

    if (this.sessionVisibilityCache.size >= SESSION_VISIBILITY_CACHE_MAX_ENTRIES) {
      const oldest = this.sessionVisibilityCache.keys().next().value
      if (oldest !== undefined) this.sessionVisibilityCache.delete(oldest)
    }
    this.sessionVisibilityCache.set(key, resolved)
    return resolved
  }

  private async resolveSessionVisibilityAsync(
    workspaceId: string,
    sessionId: string,
    ownerAccountId: string,
  ): Promise<SessionVisibility> {
    const now = Date.now()
    const key = `${workspaceId}\0${sessionId}`
    const cached = this.sessionVisibilityCache.get(key)
    if (cached && cached.expiresAt > now) return cached

    const store = getAccountPort(this.ctx)?.store as
      | {
          recordAccess?: (actorId: string, collection: string, recordId: string) => RecordAccessSnapshot
          recordAccessAsync?: (actorId: string, collection: string, recordId: string) => Promise<RecordAccessSnapshot>
        }
      | undefined
    let resolved: SessionVisibility = { kind: 'dynamic', expiresAt: now + SESSION_READ_CACHE_TTL_MS }

    if (ownerAccountId && (typeof store?.recordAccessAsync === 'function' || typeof store?.recordAccess === 'function')) {
      try {
        const access = await runWithAccount(ownerAccountId, () =>
          runWithRequestWorkspace(workspaceId, () =>
            typeof store.recordAccessAsync === 'function'
              ? store.recordAccessAsync(ownerAccountId, '/agents', sessionId)
              : Promise.resolve(store.recordAccess!(ownerAccountId, '/agents', sessionId)),
          ),
        )
        const ownerId = String(access?.ownerId || ownerAccountId).trim()
        if (access?.private === true && access.scope === 'personal' && ownerId) {
          resolved = { kind: 'private', ownerAccountId: ownerId, expiresAt: now + SESSION_READ_CACHE_TTL_MS }
        } else if (
          access?.scope === 'shared' &&
          ownerId &&
          (!access.memberViews || access.memberViews.length === 0) &&
          (!access.channels || access.channels.length === 0) &&
          (!access.inheritance?.hasParent || access.inheritance.mode !== 'inherit')
        ) {
          const allowedAccounts = new Set<string>([ownerId])
          for (const person of access.people ?? []) {
            if (person?.id) allowedAccounts.add(person.id)
          }
          resolved = { kind: 'shared-accounts', allowedAccounts, expiresAt: now + SESSION_READ_CACHE_TTL_MS }
        }
      } catch {
        resolved = { kind: 'dynamic', expiresAt: now + SESSION_READ_CACHE_TTL_MS }
      }
    }

    if (this.sessionVisibilityCache.size >= SESSION_VISIBILITY_CACHE_MAX_ENTRIES) {
      const oldest = this.sessionVisibilityCache.keys().next().value
      if (oldest !== undefined) this.sessionVisibilityCache.delete(oldest)
    }
    this.sessionVisibilityCache.set(key, resolved)
    return resolved
  }

  private canAccountReadSession(workspaceId: string, sessionId: string, targetAccountId: string): boolean {
    if (!targetAccountId || !workspaceId || !sessionId) return false
    const store = getAccountPort(this.ctx)?.store
    if (!store?.canReadRecord) return false
    const key = `${workspaceId}\0${sessionId}\0${targetAccountId}`
    const now = Date.now()
    const cached = this.sessionReadCache.get(key)
    if (cached && cached.expiresAt > now) {
      this.sessionReadCacheHits += 1
      return cached.allowed
    }
    this.sessionReadCacheMisses += 1
    let allowed = false
    try {
      allowed = runWithAccount(targetAccountId, () =>
        runWithRequestWorkspace(workspaceId, () => Boolean(store.canReadRecord?.('/agents', sessionId))),
      )
    } catch {
      allowed = false
    }
    if (this.sessionReadCache.size >= SESSION_CACHE_MAX_ENTRIES) {
      const oldest = this.sessionReadCache.keys().next().value
      if (oldest !== undefined) this.sessionReadCache.delete(oldest)
    }
    this.sessionReadCache.set(key, { allowed, expiresAt: now + SESSION_READ_CACHE_TTL_MS })
    return allowed
  }

  private async canAccountReadSessionAsync(
    workspaceId: string,
    sessionId: string,
    targetAccountId: string,
  ): Promise<boolean> {
    if (!targetAccountId || !workspaceId || !sessionId) return false
    const store = getAccountPort(this.ctx)?.store
    if (!store?.canReadRecordAsync && !store?.canReadRecord) return false
    const key = `${workspaceId}\0${sessionId}\0${targetAccountId}`
    const now = Date.now()
    const cached = this.sessionReadCache.get(key)
    if (cached && cached.expiresAt > now) {
      this.sessionReadCacheHits += 1
      return cached.allowed
    }
    this.sessionReadCacheMisses += 1
    let allowed = false
    try {
      allowed = await runWithAccount(targetAccountId, () =>
        runWithRequestWorkspace(workspaceId, () =>
          store.canReadRecordAsync
            ? store.canReadRecordAsync('/agents', sessionId)
            : Promise.resolve(Boolean(store.canReadRecord?.('/agents', sessionId))),
        ),
      )
    } catch {
      allowed = false
    }
    if (this.sessionReadCache.size >= SESSION_CACHE_MAX_ENTRIES) {
      const oldest = this.sessionReadCache.keys().next().value
      if (oldest !== undefined) this.sessionReadCache.delete(oldest)
    }
    this.sessionReadCache.set(key, { allowed, expiresAt: now + SESSION_READ_CACHE_TTL_MS })
    return allowed
  }

  /**
   * 过滤出当前可达的账号列表：
   * - 单节点（无 realtime 或 memory driver）仅保留当前在本机有活跃 WS 连接的账号，避免为离线成员做昂贵的逐人查库与广播；
   * - 多节点分布式 realtime 时保留全部去重账号，确保跨节点在线成员不漏推。
   */
  filterReachableAccounts(accountIds: Iterable<string>): string[] {
    const realtime = getRealtimePort(this.ctx)
    const localOnly = !realtime || !realtime.isDistributed
    const out: string[] = []
    const seen = new Set<string>()
    for (const raw of accountIds) {
      const accId = String(raw ?? '').trim()
      if (!accId || accId === 'local' || seen.has(accId)) continue
      seen.add(accId)
      if (localOnly) {
        const bucket = this.socketsByAccount.get(accId)
        if (!bucket || bucket.size === 0) continue
      }
      out.push(accId)
    }
    return out
  }

  private publishRealtime(realtime: RealtimeBusPort, channel: string, payload: unknown) {
    try {
      const pending = realtime.publish(channel, payload)
      if (pending && typeof (pending as Promise<void>).catch === 'function') {
        ;(pending as Promise<void>).catch((err) => {
          this.ctx.logger?.('http')?.warn(`realtime publish failed (${channel}): ${String(err)}`)
        })
      }
    } catch (err) {
      this.ctx.logger?.('http')?.warn(`realtime publish failed (${channel}): ${String(err)}`)
    }
  }

  private recordWsTraceSpan(type: string, workspaceId: string, startedPerf: number) {
    if (type === 'clock') return
    const obs = getObservabilityPort(this.ctx)
    const trace = obs?.currentTrace?.()
    if (!obs?.recordSpan || !trace) return
    const durationMs = Math.max(0, performance.now() - startedPerf)
    const startOffsetMs = Math.max(0, Date.now() - durationMs - trace.startedAt)
    obs.recordSpan({
      kind: 'ws',
      name: `ws:${type}`,
      startOffsetMs,
      durationMs,
      status: 'ok',
      meta: {
        event: type,
        ...(workspaceId ? { workspaceId } : {}),
      },
    })
  }

  broadcast(type: string, payload: unknown, workspaceId?: string, accountId?: string) {
    const startedPerf = performance.now()
    let sessionId = ''
    if (payload && typeof payload === 'object') {
      const scoped = payload as { workspaceId?: unknown; accountId?: unknown; sessionId?: unknown }
      workspaceId ||= typeof scoped.workspaceId === 'string' ? scoped.workspaceId : ''
      accountId ||= typeof scoped.accountId === 'string' ? scoped.accountId : ''
      sessionId = typeof scoped.sessionId === 'string' ? scoped.sessionId : ''
      if ((!workspaceId || !accountId) && sessionId) {
        const cached = this.sessionTenantCache.get(sessionId)
        if (cached && cached.expiresAt > Date.now()) {
          workspaceId ||= cached.workspaceId
          accountId ||= cached.accountId
        } else {
          const store = getAccountPort(this.ctx)?.store
          if (typeof store?.tenantForRecordAsync === 'function') {
            const fallbackWs = workspaceId || currentRequestWorkspaceId()
            const fallbackAcc = accountId || currentAccountId()
            void this.resolveSessionTenantAsync(sessionId)
              .then((tenant) => {
                const resolvedWs = workspaceId || tenant?.workspaceId || fallbackWs
                const resolvedAcc = accountId || tenant?.accountId || fallbackAcc
                this.emitBroadcastPayload(type, payload, resolvedWs, resolvedAcc, sessionId, startedPerf)
              })
              .catch(() => {
                this.emitBroadcastPayload(type, payload, fallbackWs, fallbackAcc, sessionId, startedPerf)
              })
            return
          }
          const tenant = this.resolveSessionTenant(sessionId)
          workspaceId ||= tenant?.workspaceId ?? ''
          accountId ||= tenant?.accountId ?? ''
        }
      }
    }
    workspaceId ||= currentRequestWorkspaceId()
    accountId ||= currentAccountId()
    this.emitBroadcastPayload(type, payload, workspaceId, accountId, sessionId, startedPerf)
  }

  private emitBroadcastPayload(
    type: string,
    payload: unknown,
    workspaceId: string,
    accountId: string,
    sessionId: string,
    startedPerf: number,
  ) {
    const realtime = getRealtimePort(this.ctx)
    if (realtime) {
      this.publishRealtime(realtime, 'biu:ws:broadcast', { type, payload, workspaceId, accountId, sessionId })
      this.recordWsTraceSpan(type, workspaceId, startedPerf)
      return
    }
    this.deliverLocalBroadcast(type, payload, workspaceId, accountId, sessionId)
    this.recordWsTraceSpan(type, workspaceId, startedPerf)
  }

  private deliverLocalBroadcast(
    type: string,
    payload: unknown,
    workspaceId: string,
    accountId: string,
    sessionId: string,
  ) {
    if (type === 'plugins/changed') {
      if (workspaceId || accountId) {
        this.onAuthzOrPluginsInvalidated?.(
          (meta) =>
            (!workspaceId || meta.workspaceId === workspaceId) && (!accountId || meta.accountId === accountId),
        )
      } else {
        this.onAuthzOrPluginsInvalidated?.()
      }
    } else if (type === 'database' && workspaceId && payload && typeof payload === 'object') {
      const rec = payload as { scope?: unknown; path?: unknown }
      if (rec.scope === 'records' && (!rec.path || rec.path === '/agents')) {
        this.evictSessionReadCache((meta) => meta.workspaceId === workspaceId)
      }
    }
    const obs = getObservabilityPort(this.ctx)
    const droppable = isDroppableStreamEvent(type, payload)
    const accountScopedDb = type === 'database' && Boolean(accountId) && isAccountScopedDatabaseEvent(payload)
    const isGlobal =
      GLOBAL_BROADCAST_EVENTS.has(type) && !(type === 'plugins/changed' && (workspaceId || accountId))
    const ts = Date.now()
    let ring: WorkspaceSeqRing | null = null
    let ringFrame: WsRingFrame | null = null
    if (type !== 'clock') {
      ring = this.getOrCreateRing(workspaceId)
      ringFrame = ring.push({
        type,
        payload,
        ts,
        workspaceId,
        accountId,
        sessionId,
        accountScopedDb,
        isGlobal,
        serialized: null,
      })
    }
    if (this.sockets.size === 0) return
    let serialized: string | null = null
    let serializeFailed = false
    const getData = (): string | null => {
      if (serializeFailed) return null
      if (serialized !== null) return serialized
      const encoded =
        ringFrame !== null
          ? safeWsStringify({ type, payload, ts, seq: ringFrame.seq })
          : safeWsStringify({ type, payload, ts })
      if (encoded === null) {
        serializeFailed = true
        this.ctx.logger?.('http')?.warn(`ws broadcast serialization failed (${type})`)
        return null
      }
      serialized = encoded
      if (ring && ringFrame) ring.noteSerialized(ringFrame, encoded)
      return serialized
    }
    let sentCount = 0
    let dropCount = 0
    let kickCount = 0
    const sendTracked = (socket: WebSocket) => {
      const data = getData()
      if (data === null) return
      const outcome = safeSocketSend(socket, data, droppable)
      if (outcome === 'sent') sentCount += 1
      else if (outcome === 'dropped') dropCount += 1
      else if (outcome === 'kicked') {
        kickCount += 1
        this.unregisterSocket(socket)
      }
    }
    const sendIfEligible = (socket: WebSocket) => {
      if (socket.readyState !== socket.OPEN) return
      const meta = this.socketMeta.get(socket)
      if (!deliverTenantEvent(meta ?? {}, type, { workspaceId, accountId })) return
      if (accountScopedDb && meta?.accountId && meta.accountId !== accountId) return
      sendTracked(socket)
    }
    try {
      if (!isGlobal) {
        if (workspaceId) {
          const accountStore = getAccountPort(this.ctx)?.store as
            | (NonNullable<ReturnType<typeof getAccountPort>>['store'] & {
                recordAccessAsync?: (actorId: string, collection: string, recordId: string) => Promise<RecordAccessSnapshot>
              })
            | undefined
          if (type !== 'database' && sessionId && (accountStore?.canReadRecordAsync || accountStore?.canReadRecord)) {
            const useAsyncAuth =
              typeof accountStore.canReadRecordAsync === 'function' ||
              typeof accountStore.recordAccessAsync === 'function'
            if (useAsyncAuth) {
              void this.deliverSessionBroadcastAsync(workspaceId, sessionId, accountId, sendTracked, obs)
              if (this.unboundSockets.size > 0) {
                for (const socket of this.unboundSockets) sendIfEligible(socket)
              }
              return
            }
            const visibility = this.resolveSessionVisibility(workspaceId, sessionId, accountId)
            if (visibility.kind === 'private') {
              const ownerSockets = this.socketsByAccount.get(visibility.ownerAccountId)
              if (ownerSockets && ownerSockets.size > 0) {
                for (const socket of ownerSockets) {
                  if (socket.readyState !== socket.OPEN) continue
                  const meta = this.socketMeta.get(socket)
                  if (meta?.workspaceId === workspaceId) {
                    sendTracked(socket)
                  }
                }
              }
            } else if (visibility.kind === 'shared-accounts') {
              for (const allowedAcc of visibility.allowedAccounts) {
                const acctSockets = this.socketsByAccount.get(allowedAcc)
                if (!acctSockets || acctSockets.size === 0) continue
                for (const socket of acctSockets) {
                  if (socket.readyState !== socket.OPEN) continue
                  const meta = this.socketMeta.get(socket)
                  if (meta?.workspaceId === workspaceId) {
                    sendTracked(socket)
                  }
                }
              }
            } else {
              const wsSockets = this.socketsByWorkspace.get(workspaceId)
              if (wsSockets && wsSockets.size > 0) {
                const perAccountAllowed = new Map<string, boolean>()
                for (const socket of wsSockets) {
                  if (socket.readyState !== socket.OPEN) continue
                  const meta = this.socketMeta.get(socket)
                  if (!meta) continue
                  let eligible = false
                  if ((accountId && meta.accountId === accountId) || (!accountId && !meta.accountId)) {
                    eligible = true
                  } else if (meta.accountId) {
                    let allowed = perAccountAllowed.get(meta.accountId)
                    if (allowed === undefined) {
                      allowed = this.canAccountReadSession(workspaceId, sessionId, meta.accountId)
                      perAccountAllowed.set(meta.accountId, allowed)
                    }
                    eligible = allowed
                  }
                  if (eligible) sendTracked(socket)
                }
              }
            }
          } else if ((type !== 'database' || accountScopedDb) && accountId) {
            const acctSockets = this.socketsByAccount.get(accountId)
            if (acctSockets && acctSockets.size > 0) {
              for (const socket of acctSockets) sendIfEligible(socket)
            }
          } else {
            const wsSockets = this.socketsByWorkspace.get(workspaceId)
            if (wsSockets && wsSockets.size > 0) {
              for (const socket of wsSockets) sendIfEligible(socket)
            }
          }
        } else if (accountId) {
          const acctSockets = this.socketsByAccount.get(accountId)
          if (acctSockets && acctSockets.size > 0) {
            for (const socket of acctSockets) sendIfEligible(socket)
          }
        }
        if (this.unboundSockets.size > 0) {
          for (const socket of this.unboundSockets) sendIfEligible(socket)
        }
        return
      }
      for (const socket of this.sockets) sendIfEligible(socket)
    } finally {
      if (obs) {
        const ws = workspaceId || undefined
        if (sentCount > 0) obs.recordWsEvent('broadcast', sentCount, ws)
        if (dropCount > 0) obs.recordWsEvent('drop', dropCount, ws)
        if (kickCount > 0) obs.recordWsEvent('kick', kickCount, ws)
      }
    }
  }

  broadcastWorkspace(workspaceId: string, type: string, payload: unknown) {
    const clean = String(workspaceId ?? '').trim()
    if (!clean) return
    const startedPerf = performance.now()
    const realtime = getRealtimePort(this.ctx)
    if (realtime) {
      if (!realtime.isDistributed) {
        if (type === 'plugins/changed') {
          this.onAuthzOrPluginsInvalidated?.((meta) => meta.workspaceId === clean)
        }
        const bucket = this.socketsByWorkspace.get(clean)
        if ((!bucket || bucket.size === 0) && this.unboundSockets.size === 0) {
          this.recordWsTraceSpan(type, clean, startedPerf)
          return
        }
      }
      this.publishRealtime(realtime, 'biu:ws:broadcast', { type, payload, workspaceId: clean, accountId: '', sessionId: '' })
      this.recordWsTraceSpan(type, clean, startedPerf)
      return
    }
    this.deliverLocalBroadcast(type, payload, clean, '', '')
    this.recordWsTraceSpan(type, clean, startedPerf)
  }

  broadcastAccount(accountId: string, type: string, payload: unknown) {
    const clean = String(accountId ?? '').trim()
    if (!clean) return
    const startedPerf = performance.now()
    const realtime = getRealtimePort(this.ctx)
    if (realtime) {
      if (!realtime.isDistributed) {
        if (type === 'plugins/changed') {
          this.onAuthzOrPluginsInvalidated?.((meta) => meta.accountId === clean)
        }
        const bucket = this.socketsByAccount.get(clean)
        if (!bucket || bucket.size === 0) {
          this.recordWsTraceSpan(type, currentRequestWorkspaceId(), startedPerf)
          return
        }
      }
      this.publishRealtime(realtime, 'biu:ws:account', { accountId: clean, type, payload })
      this.recordWsTraceSpan(type, currentRequestWorkspaceId(), startedPerf)
      return
    }
    this.deliverLocalAccountBroadcast(clean, type, payload)
    this.recordWsTraceSpan(type, currentRequestWorkspaceId(), startedPerf)
  }

  /** 向多个账号推送同一载荷：单次序列化 + 跨节点单条 Pub/Sub 消息，避免 N 倍序列化与消息放大。 */
  broadcastAccounts(accountIds: Iterable<string>, type: string, payload: unknown) {
    const startedPerf = performance.now()
    const materialized = Array.isArray(accountIds) ? accountIds : [...accountIds]
    if (type === 'plugins/changed') {
      const targetSet = new Set(materialized)
      if (targetSet.size > 0) {
        this.onAuthzOrPluginsInvalidated?.((meta) => Boolean(meta.accountId && targetSet.has(meta.accountId)))
      }
    }
    const targets = this.filterReachableAccounts(materialized)
    if (targets.length === 0) {
      this.recordWsTraceSpan(type, currentRequestWorkspaceId(), startedPerf)
      return
    }
    const realtime = getRealtimePort(this.ctx)
    if (realtime) {
      this.publishRealtime(realtime, 'biu:ws:accounts', { accountIds: targets, type, payload })
      this.recordWsTraceSpan(type, currentRequestWorkspaceId(), startedPerf)
      return
    }
    this.deliverLocalAccountsBroadcast(targets, type, payload)
    this.recordWsTraceSpan(type, currentRequestWorkspaceId(), startedPerf)
  }

  private deliverLocalAccountBroadcast(accountId: string, type: string, payload: unknown) {
    if (type === 'plugins/changed') {
      this.onAuthzOrPluginsInvalidated?.((meta) => meta.accountId === accountId)
    }
    const bucket = this.socketsByAccount.get(accountId)
    if (!bucket || bucket.size === 0) return
    const obs = getObservabilityPort(this.ctx)
    let serialized: string | null = null
    const droppable = isDroppableStreamEvent(type, payload)
    let sentCount = 0
    let dropCount = 0
    let kickCount = 0
    for (const socket of [...bucket]) {
      if (socket.readyState !== socket.OPEN) continue
      if (serialized === null) {
        serialized = safeWsStringify({ type, payload, ts: Date.now() })
        if (serialized === null) {
          this.ctx.logger?.('http')?.warn(`ws account broadcast serialization failed (${type})`)
          return
        }
      }
      const outcome = safeSocketSend(socket, serialized, droppable)
      if (outcome === 'sent') sentCount += 1
      else if (outcome === 'dropped') dropCount += 1
      else if (outcome === 'kicked') {
        kickCount += 1
        this.unregisterSocket(socket)
      }
    }
    if (obs) {
      if (sentCount > 0) obs.recordWsEvent('broadcast', sentCount)
      if (dropCount > 0) obs.recordWsEvent('drop', dropCount)
      if (kickCount > 0) obs.recordWsEvent('kick', kickCount)
    }
  }

  private deliverLocalAccountsBroadcast(accountIds: string[], type: string, payload: unknown) {
    if (type === 'plugins/changed' && accountIds?.length) {
      const targetSet = new Set(accountIds)
      this.onAuthzOrPluginsInvalidated?.((meta) => Boolean(meta.accountId && targetSet.has(meta.accountId)))
    }
    if (!accountIds?.length || this.socketsByAccount.size === 0) return
    const obs = getObservabilityPort(this.ctx)
    let serialized: string | null = null
    const droppable = isDroppableStreamEvent(type, payload)
    let sentCount = 0
    let dropCount = 0
    let kickCount = 0
    for (const accId of accountIds) {
      const bucket = this.socketsByAccount.get(accId)
      if (!bucket || bucket.size === 0) continue
      for (const socket of [...bucket]) {
        if (socket.readyState !== socket.OPEN) continue
        if (serialized === null) {
          serialized = safeWsStringify({ type, payload, ts: Date.now() })
          if (serialized === null) {
            this.ctx.logger?.('http')?.warn(`ws accounts broadcast serialization failed (${type})`)
            return
          }
        }
        const outcome = safeSocketSend(socket, serialized, droppable)
        if (outcome === 'sent') sentCount += 1
        else if (outcome === 'dropped') dropCount += 1
        else if (outcome === 'kicked') {
          kickCount += 1
          this.unregisterSocket(socket)
        }
      }
    }
    if (obs) {
      if (sentCount > 0) obs.recordWsEvent('broadcast', sentCount)
      if (dropCount > 0) obs.recordWsEvent('drop', dropCount)
      if (kickCount > 0) obs.recordWsEvent('kick', kickCount)
    }
  }

  disconnectTenant(accountId: string, workspaceId: string) {
    this.evictSessionReadCache((meta) => meta.accountId === accountId && meta.workspaceId === workspaceId)
    this.onAuthzOrPluginsInvalidated?.((meta) => meta.accountId === accountId && meta.workspaceId === workspaceId)
    const bucket = this.socketsByAccount.get(accountId)
    if (bucket) {
      for (const socket of [...bucket]) {
        const meta = this.socketMeta.get(socket)
        if (meta?.workspaceId === workspaceId) {
          this.unregisterSocket(socket)
          try {
            socket.close(4403, 'membership revoked')
          } catch {
            try {
              socket.terminate()
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
    for (const socket of [...this.customSockets]) {
      const meta = this.customSocketMeta.get(socket)
      if (meta?.accountId === accountId && meta?.workspaceId === workspaceId) {
        this.unregisterCustomSocket(socket)
        try {
          socket.close(4403, 'membership revoked')
        } catch {
          try {
            socket.terminate()
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  private async deliverSessionBroadcastAsync(
    workspaceId: string,
    sessionId: string,
    accountId: string,
    sendTracked: (socket: WebSocket) => void,
    obs: ReturnType<typeof getObservabilityPort>,
  ): Promise<void> {
    let sent = 0
    const send = (socket: WebSocket) => {
      sendTracked(socket)
      sent += 1
    }
    try {
      const visibility = await this.resolveSessionVisibilityAsync(workspaceId, sessionId, accountId)
      if (visibility.kind === 'private') {
        const ownerSockets = this.socketsByAccount.get(visibility.ownerAccountId)
        if (ownerSockets && ownerSockets.size > 0) {
          for (const socket of [...ownerSockets]) {
            if (socket.readyState !== socket.OPEN) continue
            const meta = this.socketMeta.get(socket)
            if (meta?.workspaceId === workspaceId) {
              send(socket)
            }
          }
        }
      } else if (visibility.kind === 'shared-accounts') {
        for (const allowedAcc of visibility.allowedAccounts) {
          const acctSockets = this.socketsByAccount.get(allowedAcc)
          if (!acctSockets || acctSockets.size === 0) continue
          for (const socket of [...acctSockets]) {
            if (socket.readyState !== socket.OPEN) continue
            const meta = this.socketMeta.get(socket)
            if (meta?.workspaceId === workspaceId) {
              send(socket)
            }
          }
        }
      } else {
        const wsSockets = this.socketsByWorkspace.get(workspaceId)
        if (wsSockets && wsSockets.size > 0) {
          const perAccountAllowed = new Map<string, boolean>()
          for (const socket of [...wsSockets]) {
            if (socket.readyState !== socket.OPEN) continue
            const meta = this.socketMeta.get(socket)
            if (!meta) continue
            let eligible = false
            if ((accountId && meta.accountId === accountId) || (!accountId && !meta.accountId)) {
              eligible = true
            } else if (meta.accountId) {
              let allowed = perAccountAllowed.get(meta.accountId)
              if (allowed === undefined) {
                allowed = await this.canAccountReadSessionAsync(workspaceId, sessionId, meta.accountId)
                perAccountAllowed.set(meta.accountId, allowed)
              }
              eligible = allowed
            }
            if (eligible) send(socket)
          }
        }
      }
      if (obs && sent > 0) {
        obs.recordWsEvent('broadcast', sent, workspaceId || undefined)
      }
    } catch {
      /* ignore async ws delivery error during teardown */
    }
  }

  disconnectRevokedSessions(accountId: string) {
    for (const [token, entry] of this.recentlyValidatedTokens) {
      if (entry.accountId === accountId) this.recentlyValidatedTokens.delete(token)
    }
    const store = getAccountPort(this.ctx)?.store
    if (typeof store?.accountByTokenAsync === 'function') {
      void this.disconnectRevokedSessionsAsync(accountId)
      return
    }
    const bucket = this.socketsByAccount.get(accountId)
    if (bucket) {
      for (const socket of [...bucket]) {
        const meta = this.socketMeta.get(socket)
        if (meta && store?.accountByToken?.(meta.token)?.id !== accountId) {
          this.unregisterSocket(socket)
          try {
            socket.close(4401, 'session revoked')
          } catch {
            try {
              socket.terminate()
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
    for (const socket of [...this.customSockets]) {
      const meta = this.customSocketMeta.get(socket)
      if (meta?.accountId === accountId && store?.accountByToken?.(meta.token)?.id !== accountId) {
        this.unregisterCustomSocket(socket)
        try {
          socket.close(4401, 'session revoked')
        } catch {
          try {
            socket.terminate()
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  private async disconnectRevokedSessionsAsync(accountId: string): Promise<void> {
    const store = getAccountPort(this.ctx)?.store
    const tokenCache = new Map<string, string | null>()
    const resolveTokenOwner = async (token: string): Promise<string | null> => {
      if (tokenCache.has(token)) return tokenCache.get(token) ?? null
      const id = store?.accountByTokenAsync
        ? ((await store.accountByTokenAsync(token))?.id ?? null)
        : (store?.accountByToken?.(token)?.id ?? null)
      tokenCache.set(token, id)
      return id
    }
    const bucket = this.socketsByAccount.get(accountId)
    if (bucket) {
      for (const socket of [...bucket]) {
        const meta = this.socketMeta.get(socket)
        if (!meta) continue
        if ((await resolveTokenOwner(meta.token)) !== accountId) {
          this.unregisterSocket(socket)
          try {
            socket.close(4401, 'session revoked')
          } catch {
            try {
              socket.terminate()
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
    for (const socket of [...this.customSockets]) {
      const meta = this.customSocketMeta.get(socket)
      if (meta?.accountId === accountId && (await resolveTokenOwner(meta.token)) !== accountId) {
        this.unregisterCustomSocket(socket)
        try {
          socket.close(4401, 'session revoked')
        } catch {
          try {
            socket.terminate()
          } catch {
            /* ignore */
          }
        }
      }
    }
  }
}
