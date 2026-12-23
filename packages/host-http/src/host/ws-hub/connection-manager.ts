import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Context } from 'cordis'
import { WebSocketServer, type WebSocket } from 'ws'
import { currentPluginId, runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { getAccountPort, getRealtimePort } from '@biu/host-runtime/ports'
import { bindTenantLifecycleRealtime } from '@biu/host-runtime/tenant-state'
import {
  WS_HEARTBEAT_INTERVAL_MS,
  WS_MAX_PAYLOAD_BYTES,
  authenticateSocket,
  safeSocketSend,
  upgradePath,
} from '../http-ws-auth.ts'
import {
  WS_MAX_CONTROL_FRAME_BYTES,
  WS_PER_MESSAGE_DEFLATE,
  parseAfterSeqParam,
  parseProtocolVersionParam,
  shouldEnableWsDeflate,
  terminateSocketSafely,
  type TenantPredicate,
} from './types.ts'
import type { SeqRingStore } from './replay-ring.ts'
import type { SocketRegistry } from './socket-registry.ts'
import type { WsAccessCache } from './access-cache.ts'
import type { SessionChunkCoalescer } from './chunk-coalescer.ts'
import type { WsHeartbeatSweeper } from './heartbeat-sweep.ts'
import type { WsBroadcaster } from './broadcaster.ts'
import type { AgentStateSummaryCoalescer } from './state-summary-coalescer.ts'

export interface WsConnectionManagerDeps {
  ctx: Context
  wsServers: Map<string, WebSocketServer>
  registry: SocketRegistry
  seqRings: SeqRingStore
  accessCache: WsAccessCache
  chunkCoalescer: SessionChunkCoalescer
  stateSummaryCoalescer: AgentStateSummaryCoalescer
  sweeper: WsHeartbeatSweeper
  broadcaster: WsBroadcaster
  onAuthzOrPluginsInvalidated?: (predicate?: TenantPredicate) => void
}

function rawWsDataByteLength(data: unknown): number {
  if (typeof data === 'string') return Buffer.byteLength(data, 'utf8')
  if (Buffer.isBuffer(data)) return data.byteLength
  if (data instanceof ArrayBuffer) return data.byteLength
  if (Array.isArray(data)) {
    let total = 0
    for (const chunk of data) {
      total += Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(String(chunk), 'utf8')
    }
    return total
  }
  if (ArrayBuffer.isView(data)) return data.byteLength
  return 0
}

function rawWsDataToText(data: unknown): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (Array.isArray(data)) {
    const bufs = data.map((chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')))
    return Buffer.concat(bufs).toString('utf8')
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  }
  return ''
}

function stripPerMessageDeflateHeader(req: IncomingMessage): void {
  const raw = req.headers['sec-websocket-extensions']
  if (!raw) return
  const joined = Array.isArray(raw) ? raw.join(', ') : String(raw)
  const kept = joined
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part && !part.toLowerCase().startsWith('permessage-deflate'))
    .join(', ')
  if (kept) req.headers['sec-websocket-extensions'] = kept
  else delete req.headers['sec-websocket-extensions']
}

export function attachWsHubServer(deps: WsConnectionManagerDeps, server: Server): () => void {
  const {
    ctx,
    wsServers,
    registry,
    seqRings,
    accessCache,
    chunkCoalescer,
    stateSummaryCoalescer,
    sweeper,
    broadcaster,
    onAuthzOrPluginsInvalidated,
  } = deps

  const hub = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
    perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
  })
  hub.on('error', (error) => {
    ctx.logger('http').warn(`ws hub error: ${String(error)}`)
  })
  wsServers.set('/ws', hub)

  const realtime = getRealtimePort(ctx)
  const unsubBroadcast = realtime?.subscribe<{
    type: string
    payload: unknown
    workspaceId?: string
    accountId?: string
    agentId?: string
  }>('biu:ws:broadcast', ({ payload }) => {
    broadcaster.deliverLocalBroadcast(
      payload.type,
      payload.payload,
      payload.workspaceId ?? '',
      payload.accountId ?? '',
      payload.agentId ?? '',
    )
  })
  const unsubAccount = realtime?.subscribe<{
    accountId: string
    type: string
    payload: unknown
  }>('biu:ws:account', ({ payload }) => {
    broadcaster.deliverLocalAccountBroadcast(payload.accountId, payload.type, payload.payload)
  })
  const unsubAccounts = realtime?.subscribe<{
    accountIds: string[]
    type: string
    payload: unknown
  }>('biu:ws:accounts', ({ payload }) => {
    broadcaster.deliverLocalAccountsBroadcast(payload.accountIds, payload.type, payload.payload)
  })
  const unsubAuthz = realtime?.subscribe('biu:authz:invalidate', () => {
    accessCache.clearAuthzCaches()
    onAuthzOrPluginsInvalidated?.()
  })
  const unsubSessionRevoked = realtime?.subscribe<{ accountId?: unknown }>('biu:session:revoked', (message) => {
    if (message.originNodeId && message.originNodeId === realtime.nodeId) return
    const accountId =
      message.payload && typeof message.payload === 'object' && typeof message.payload.accountId === 'string'
        ? message.payload.accountId.trim()
        : ''
    if (!accountId) return
    const store = getAccountPort(ctx)?.store as { invalidateAccountCaches?: (id: string) => void } | undefined
    store?.invalidateAccountCaches?.(accountId)
    sweeper.disconnectRevokedSessions(accountId)
  })
  bindTenantLifecycleRealtime(ctx)
  const unsubAccountReq = ctx.on('account/request', (payload: { accountId?: string; token?: string }) => {
    if (payload?.token && payload?.accountId) {
      accessCache.markTokenRecentlyValidated(payload.token, payload.accountId)
    }
  })

  const handleHubControlMessage = (socket: WebSocket, workspaceId: string, data: unknown, isBinary: boolean) => {
    if (isBinary || socket.readyState !== socket.OPEN) return
    const byteLength = rawWsDataByteLength(data)
    if (byteLength > WS_MAX_CONTROL_FRAME_BYTES) {
      safeSocketSend(
        socket,
        JSON.stringify({
          type: 'subscriptions/error',
          payload: { code: 'PAYLOAD_TOO_LARGE', maxBytes: WS_MAX_CONTROL_FRAME_BYTES },
          ts: Date.now(),
        }),
      )
      return
    }
    const text = rawWsDataToText(data).trim()
    if (!text) return
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const msg = parsed as { type?: unknown; payload?: unknown }
    if (msg.type !== 'subscriptions/set') return
    if (!msg.payload || typeof msg.payload !== 'object' || Array.isArray(msg.payload)) return
    const payload = msg.payload as {
      agents?: unknown
      stateSummary?: unknown
      capabilities?: { stateBatch?: unknown } | null
    }
    const rawAgents = Array.isArray(payload.agents)
      ? payload.agents.filter((item): item is string => typeof item === 'string')
      : []
    const stateSummary = typeof payload.stateSummary === 'boolean' ? payload.stateSummary : undefined
    const stateBatchCap =
      payload.capabilities && typeof payload.capabilities === 'object' && typeof payload.capabilities.stateBatch === 'boolean'
        ? payload.capabilities.stateBatch
        : undefined
    const accepted = registry.setSocketSubscriptions(socket, {
      agents: rawAgents,
      stateSummary,
      stateBatchCap,
    })
    const agentHeadSeqs: Record<string, number> = {}
    for (const agentId of accepted) {
      const seq = broadcaster.getAgentHeadSeq(agentId)
      if (seq !== undefined) agentHeadSeqs[agentId] = seq
    }
    safeSocketSend(
      socket,
      JSON.stringify({
        type: 'subscriptions/ack',
        payload: {
          agents: accepted,
          agentHeadSeqs,
          workspaceSeq: seqRings.getWorkspaceSeq(workspaceId),
        },
        ts: Date.now(),
      }),
    )
  }

  hub.on('connection', async (socket, request: IncomingMessage) => {
    const preAuthControl: Array<[unknown, boolean]> = []
    const MAX_PRE_AUTH_CONTROL = 16
    const capturePreAuth = (data: unknown, isBinary: boolean) => {
      if (preAuthControl.length < MAX_PRE_AUTH_CONTROL) {
        preAuthControl.push([data, isBinary])
      }
    }
    const releasePreAuth = () => {
      socket.off('message', capturePreAuth)
    }
    socket.on('message', capturePreAuth)
    try {
      socket.on('error', (error) => {
        releasePreAuth()
        preAuthControl.length = 0
        ctx.logger('http').warn(`ws client error (/ws): ${String(error)}`)
        registry.unregisterSocket(socket)
        terminateSocketSafely(socket)
      })
      socket.on('pong', () => {
        registry.socketAlive.set(socket, true)
      })
      socket.on('close', () => {
        releasePreAuth()
        preAuthControl.length = 0
        registry.unregisterSocket(socket)
      })
      let auth
      try {
        auth = await authenticateSocket(ctx, request)
      } catch (err) {
        releasePreAuth()
        preAuthControl.length = 0
        ctx.logger?.('http')?.warn(`ws auth error (/ws): ${String(err)}`)
        if (socket.readyState === socket.OPEN) {
          socket.close(4401, 'tenant')
        }
        return
      }
      if (socket.readyState !== socket.OPEN) {
        releasePreAuth()
        preAuthControl.length = 0
        return
      }
      if (auth.error) {
        releasePreAuth()
        preAuthControl.length = 0
        socket.close(auth.error, auth.error === 4403 ? 'workspace' : 'tenant')
        return
      }
      const protocolV2 = parseProtocolVersionParam(request.url) === 'v2'
      registry.registerSocket(socket, auth, { protocolV2 })
      releasePreAuth()
      socket.on('message', (data, isBinary) => {
        handleHubControlMessage(socket, auth.workspaceId, data, Boolean(isBinary))
      })
      const headSeq = seqRings.getWorkspaceSeq(auth.workspaceId)
      safeSocketSend(
        socket,
        JSON.stringify({ type: 'hello', payload: { ok: true, workspaceId: auth.workspaceId, seq: headSeq } }),
      )
      const bufferedControl = preAuthControl.splice(0)
      for (const [data, isBinary] of bufferedControl) {
        if (socket.readyState !== socket.OPEN) break
        handleHubControlMessage(socket, auth.workspaceId, data, isBinary)
      }
      const afterSeq = parseAfterSeqParam(request.url)
      if (afterSeq !== null) {
        await broadcaster.replayMissedFrames(socket, auth, afterSeq)
      }
    } catch (err) {
      releasePreAuth()
      preAuthControl.length = 0
      ctx.logger?.('http')?.warn(`ws connection setup failed (/ws): ${String(err)}`)
      registry.unregisterSocket(socket)
      terminateSocketSafely(socket)
    }
  })

  const heartbeatTimer = setInterval(() => {
    sweeper.triggerScheduledSweep()
  }, WS_HEARTBEAT_INTERVAL_MS)
  heartbeatTimer.unref()

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const wss = wsServers.get(upgradePath(req))
    if (!wss) {
      socket.destroy()
      return
    }
    if (!shouldEnableWsDeflate(req)) {
      stripPerMessageDeflateHeader(req)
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
    chunkCoalescer.clear()
    stateSummaryCoalescer.clear()
    clearInterval(heartbeatTimer)
    registry.terminateAll()
    server.off('upgrade', onUpgrade)
    hub.close()
    wsServers.delete('/ws')
  }
}

export function registerCustomWsPath(
  deps: Pick<WsConnectionManagerDeps, 'ctx' | 'wsServers' | 'registry'>,
  path: string,
  handler: (socket: WebSocket, request: IncomingMessage) => void,
) {
  const { ctx, wsServers, registry } = deps
  if (wsServers.has(path)) {
    throw new Error(`WebSocket path "${path}" is already registered`)
  }
  const pluginId = currentPluginId()
  return ctx.effect(() => {
    if (wsServers.has(path)) {
      throw new Error(`WebSocket path "${path}" is already registered`)
    }
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: WS_MAX_PAYLOAD_BYTES,
      perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
    })
    wss.on('error', (error) => {
      ctx.logger('http').warn(`ws server error (${path}): ${String(error)}`)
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
          ctx.logger('http').warn(`ws client error (${path}): ${String(error)}`)
          registry.unregisterCustomSocket(socket)
          terminateSocketSafely(socket)
        })
        socket.on('pong', () => {
          registry.socketAlive.set(socket, true)
        })
        socket.on('close', () => {
          releasePreAuthBuffer()
          preAuthMessages.length = 0
          registry.unregisterCustomSocket(socket)
        })
        let auth
        try {
          auth = await authenticateSocket(ctx, request)
        } catch (err) {
          releasePreAuthBuffer()
          preAuthMessages.length = 0
          ctx.logger?.('http')?.warn(`ws auth error (${path}): ${String(err)}`)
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
          const store = getAccountPort(ctx)?.store
          const canAccessPlugin = pluginId
            ? Boolean(
                store?.canAccessPluginAsync &&
                  (await store.canAccessPluginAsync(auth.accountId, auth.workspaceId, pluginId)),
              )
            : true
          if (pluginId && !canAccessPlugin) {
            releasePreAuthBuffer()
            preAuthMessages.length = 0
            socket.close(4403, 'plugin access')
            return
          }
        }
        registry.registerCustomSocket(socket, wss, auth)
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
        ctx.logger?.('http')?.warn(`ws handler error (${path}): ${String(err)}`)
        registry.unregisterCustomSocket(socket)
        terminateSocketSafely(socket)
      }
    })
    wsServers.set(path, wss)
    return () => {
      registry.terminateCustomServerSockets(wss)
      if (wsServers.get(path) === wss) wsServers.delete(path)
      wss.close()
    }
  }, `http.ws ${path}`)
}
