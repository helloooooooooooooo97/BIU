import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Context } from 'cordis'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  currentAccountId,
  currentPluginId,
  currentRequestWorkspaceId,
  runWithAccount,
  runWithRequestWorkspace,
} from '@biu/host-plugin-loader/data-dir'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'
import { getAccountPort, getRealtimePort } from '@biu/host-plugin-loader/ports'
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
const SESSION_CACHE_MAX_ENTRIES = 16_384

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
  private socketMeta = new WeakMap<WebSocket, SocketMeta>()
  private socketAlive = new WeakMap<WebSocket, boolean>()
  private sessionReadCache = new Map<string, { allowed: boolean; expiresAt: number }>()
  private sessionTenantCache = new Map<string, { workspaceId: string; accountId: string; expiresAt: number }>()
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
  ) {}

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
    hub.on('connection', async (socket, request: IncomingMessage) => {
      const auth = await authenticateSocket(this.ctx, request)
      if (auth.error) {
        socket.close(auth.error, auth.error === 4403 ? 'workspace' : 'tenant')
        return
      }
      this.registerSocket(socket, auth)
      socket.send(JSON.stringify({ type: 'hello', payload: { ok: true, workspaceId: auth.workspaceId } }))
      socket.on('pong', () => {
        this.socketAlive.set(socket, true)
      })
      socket.on('close', () => {
        this.unregisterSocket(socket)
      })
    })
    const heartbeatTimer = setInterval(() => {
      this.sweepSockets()
    }, WS_HEARTBEAT_INTERVAL_MS)
    heartbeatTimer.unref()
    const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const wss = this.wsServers.get(upgradePath(req))
      if (!wss) {
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req)
      })
    }
    server.on('upgrade', onUpgrade)
    return () => {
      unsubBroadcast?.()
      unsubAccount?.()
      unsubAccounts?.()
      this.clearSessionChunkBuffers()
      clearInterval(heartbeatTimer)
      for (const socket of [...this.sockets]) {
        this.unregisterSocket(socket)
        socket.terminate()
      }
      server.off('upgrade', onUpgrade)
      hub.close()
      this.wsServers.delete('/ws')
    }
  }

  /** 在已有 HTTP 服务上再挂一条 WebSocket 路径（和 /ws 共用一条 upgrade 分发，互不 abort）。 */
  registerWsPath(path: string, handler: (socket: WebSocket, request: IncomingMessage) => void) {
    const pluginId = currentPluginId()
    return this.ctx.effect(() => {
      const wss = new WebSocketServer({
        noServer: true,
        maxPayload: WS_MAX_PAYLOAD_BYTES,
        perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
      })
      wss.on('connection', async (socket, request) => {
        const auth = await authenticateSocket(this.ctx, request)
        if (getRuntimePolicy().authzMode === 'rbac') {
          if (auth.error) {
            socket.close(auth.error, auth.error === 4403 ? 'workspace' : 'tenant')
            return
          }
          const store = getAccountPort(this.ctx)?.store
          if (pluginId && !store?.canAccessPlugin?.(auth.accountId, auth.workspaceId, pluginId)) {
            socket.close(4403, 'plugin access')
            return
          }
        }
        runWithAccount(auth.accountId, () => runWithRequestWorkspace(auth.workspaceId, () => handler(socket, request)))
      })
      this.wsServers.set(path, wss)
      return () => {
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

  /** 定期清理僵死连接，并兜底复核云端 token/成员资格（不在每次广播热路径查 SQLite）。 */
  sweepSockets() {
    const store = getAccountPort(this.ctx)?.store
    const tokenAccountCache = new Map<string, string | null>()
    const memberCache = new Map<string, boolean>()
    for (const socket of [...this.sockets]) {
      if (socket.readyState !== socket.OPEN) {
        this.unregisterSocket(socket)
        continue
      }
      if (this.socketAlive.get(socket) === false) {
        this.unregisterSocket(socket)
        socket.terminate()
        continue
      }
      const meta = this.socketMeta.get(socket)
      if (meta?.accountId && meta.workspaceId && store) {
        let tokenValid = true
        if (store.accountByToken) {
          let resolvedId = tokenAccountCache.get(meta.token)
          if (resolvedId === undefined) {
            resolvedId = store.accountByToken(meta.token)?.id ?? null
            tokenAccountCache.set(meta.token, resolvedId)
          }
          tokenValid = resolvedId === meta.accountId
        }
        let isMember = true
        if (tokenValid && store.isMember) {
          const memberKey = `${meta.accountId}\0${meta.workspaceId}`
          let cached = memberCache.get(memberKey)
          if (cached === undefined) {
            cached = Boolean(store.isMember(meta.accountId, meta.workspaceId))
            memberCache.set(memberKey, cached)
          }
          isMember = cached
        }
        if (!tokenValid || !isMember) {
          this.unregisterSocket(socket)
          socket.close(4403, 'membership revoked')
          continue
        }
      }
      this.socketAlive.set(socket, false)
      try {
        socket.ping()
      } catch {
        this.unregisterSocket(socket)
        socket.terminate()
      }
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
  }

  /** 租户吊销或工作区删除时立即踢出匹配的 WebSocket 长连接并局部失效权限缓存。 */
  disconnectTenantSockets(
    predicate: (meta: { accountId?: string; workspaceId?: string }) => boolean,
    reason = 'tenant revoked',
  ): number {
    this.evictSessionReadCache(predicate)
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

  private canAccountReadSession(workspaceId: string, sessionId: string, targetAccountId: string): boolean {
    if (!targetAccountId || !workspaceId || !sessionId) return false
    const store = getAccountPort(this.ctx)?.store
    if (!store?.canReadRecord) return false
    const key = `${workspaceId}\0${sessionId}\0${targetAccountId}`
    const now = Date.now()
    const cached = this.sessionReadCache.get(key)
    if (cached && cached.expiresAt > now) return cached.allowed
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

  broadcast(type: string, payload: unknown, workspaceId?: string, accountId?: string) {
    let sessionId = ''
    if (payload && typeof payload === 'object') {
      const scoped = payload as { workspaceId?: unknown; accountId?: unknown; sessionId?: unknown }
      workspaceId ||= typeof scoped.workspaceId === 'string' ? scoped.workspaceId : ''
      accountId ||= typeof scoped.accountId === 'string' ? scoped.accountId : ''
      sessionId = typeof scoped.sessionId === 'string' ? scoped.sessionId : ''
      if ((!workspaceId || !accountId) && sessionId) {
        const tenant = this.resolveSessionTenant(sessionId)
        workspaceId ||= tenant?.workspaceId ?? ''
        accountId ||= tenant?.accountId ?? ''
      }
    }
    workspaceId ||= currentRequestWorkspaceId()
    accountId ||= currentAccountId()
    const realtime = getRealtimePort(this.ctx)
    if (realtime) {
      void realtime.publish('biu:ws:broadcast', { type, payload, workspaceId, accountId, sessionId })
      return
    }
    this.deliverLocalBroadcast(type, payload, workspaceId, accountId, sessionId)
  }

  private deliverLocalBroadcast(
    type: string,
    payload: unknown,
    workspaceId: string,
    accountId: string,
    sessionId: string,
  ) {
    if (this.sockets.size === 0) return
    const droppable = isDroppableStreamEvent(type, payload)
    const accountScopedDb = type === 'database' && Boolean(accountId) && isAccountScopedDatabaseEvent(payload)
    let serialized: string | null = null
    const getData = () => (serialized ??= JSON.stringify({ type, payload, ts: Date.now() }))
    const sendIfEligible = (socket: WebSocket) => {
      if (socket.readyState !== socket.OPEN) return
      const meta = this.socketMeta.get(socket)
      if (!deliverTenantEvent(meta ?? {}, type, { workspaceId, accountId })) return
      if (accountScopedDb && meta?.accountId && meta.accountId !== accountId) return
      safeSocketSend(socket, getData(), droppable)
    }
    const isGlobal =
      GLOBAL_BROADCAST_EVENTS.has(type) && !(type === 'plugins/changed' && (workspaceId || accountId))
    if (!isGlobal) {
      if (workspaceId) {
        if (type !== 'database' && sessionId && getAccountPort(this.ctx)?.store?.canReadRecord) {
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
              if (eligible) safeSocketSend(socket, getData(), droppable)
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
  }

  broadcastWorkspace(workspaceId: string, type: string, payload: unknown) {
    const clean = String(workspaceId ?? '').trim()
    if (!clean) return
    const realtime = getRealtimePort(this.ctx)
    if (realtime) {
      if (realtime.driver === 'memory') {
        const bucket = this.socketsByWorkspace.get(clean)
        if ((!bucket || bucket.size === 0) && this.unboundSockets.size === 0) return
      }
      void realtime.publish('biu:ws:broadcast', { type, payload, workspaceId: clean, accountId: '', sessionId: '' })
      return
    }
    this.deliverLocalBroadcast(type, payload, clean, '', '')
  }

  broadcastAccount(accountId: string, type: string, payload: unknown) {
    const clean = String(accountId ?? '').trim()
    if (!clean) return
    const realtime = getRealtimePort(this.ctx)
    if (realtime) {
      if (!realtime.isDistributed) {
        const bucket = this.socketsByAccount.get(clean)
        if (!bucket || bucket.size === 0) return
      }
      void realtime.publish('biu:ws:account', { accountId: clean, type, payload })
      return
    }
    this.deliverLocalAccountBroadcast(clean, type, payload)
  }

  /** 向多个账号推送同一载荷：单次序列化 + 跨节点单条 Pub/Sub 消息，避免 N 倍序列化与消息放大。 */
  broadcastAccounts(accountIds: Iterable<string>, type: string, payload: unknown) {
    const targets = this.filterReachableAccounts(accountIds)
    if (targets.length === 0) return
    const realtime = getRealtimePort(this.ctx)
    if (realtime) {
      void realtime.publish('biu:ws:accounts', { accountIds: targets, type, payload })
      return
    }
    this.deliverLocalAccountsBroadcast(targets, type, payload)
  }

  private deliverLocalAccountBroadcast(accountId: string, type: string, payload: unknown) {
    const bucket = this.socketsByAccount.get(accountId)
    if (!bucket || bucket.size === 0) return
    let serialized: string | null = null
    const droppable = isDroppableStreamEvent(type, payload)
    for (const socket of bucket) {
      if (socket.readyState !== socket.OPEN) continue
      serialized ??= JSON.stringify({ type, payload, ts: Date.now() })
      safeSocketSend(socket, serialized, droppable)
    }
  }

  private deliverLocalAccountsBroadcast(accountIds: string[], type: string, payload: unknown) {
    if (!accountIds?.length || this.socketsByAccount.size === 0) return
    let serialized: string | null = null
    const droppable = isDroppableStreamEvent(type, payload)
    for (const accId of accountIds) {
      const bucket = this.socketsByAccount.get(accId)
      if (!bucket || bucket.size === 0) continue
      for (const socket of bucket) {
        if (socket.readyState !== socket.OPEN) continue
        serialized ??= JSON.stringify({ type, payload, ts: Date.now() })
        safeSocketSend(socket, serialized, droppable)
      }
    }
  }

  disconnectTenant(accountId: string, workspaceId: string) {
    this.evictSessionReadCache((meta) => meta.accountId === accountId && meta.workspaceId === workspaceId)
    const bucket = this.socketsByAccount.get(accountId)
    if (!bucket) return
    for (const socket of [...bucket]) {
      const meta = this.socketMeta.get(socket)
      if (meta?.workspaceId === workspaceId) {
        this.unregisterSocket(socket)
        socket.close(4403, 'membership revoked')
      }
    }
  }

  disconnectRevokedSessions(accountId: string) {
    const bucket = this.socketsByAccount.get(accountId)
    if (!bucket) return
    const store = getAccountPort(this.ctx)?.store
    for (const socket of [...bucket]) {
      const meta = this.socketMeta.get(socket)
      if (meta && store?.accountByToken?.(meta.token)?.id !== accountId) {
        this.unregisterSocket(socket)
        socket.close(4401, 'session revoked')
      }
    }
  }
}
