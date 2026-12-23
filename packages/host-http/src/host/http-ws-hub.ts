import type { IncomingMessage, Server } from 'node:http'
import type { Context } from 'cordis'
import type { WebSocket, WebSocketServer } from 'ws'
import type { SocketMeta } from './http-ws-auth.ts'
import {
  AGENT_STATE_BATCH_MS,
  AGENT_STATE_FAST_FLUSH_MS,
  MAX_SUBSCRIBED_AGENTS_PER_SOCKET,
  SWEEP_MAX_REAUTH_PER_TICK,
  SWEEP_REAUTH_INTERVAL_MS,
  WS_MAX_CONTROL_FRAME_BYTES,
  WS_PER_MESSAGE_DEFLATE,
  WS_SEQ_RING_CAPACITY,
  WS_SEQ_RING_MAX_BYTES,
  type CoarseAgentStateItem,
  type SocketSubscriptionState,
  type TenantPredicate,
} from './ws-hub/types.ts'
import { SeqRingStore } from './ws-hub/replay-ring.ts'
import { SocketRegistry } from './ws-hub/socket-registry.ts'
import { WsAccessCache } from './ws-hub/access-cache.ts'
import { SessionChunkCoalescer } from './ws-hub/chunk-coalescer.ts'
import { AgentStateSummaryCoalescer } from './ws-hub/state-summary-coalescer.ts'
import { WsHeartbeatSweeper } from './ws-hub/heartbeat-sweep.ts'
import { WsBroadcaster } from './ws-hub/broadcaster.ts'
import { attachWsHubServer, registerCustomWsPath } from './ws-hub/connection-manager.ts'

export { deliverTenantEvent, type SocketMeta } from './http-ws-auth.ts'
export {
  AGENT_STATE_BATCH_MS,
  AGENT_STATE_FAST_FLUSH_MS,
  MAX_SUBSCRIBED_AGENTS_PER_SOCKET,
  SWEEP_MAX_REAUTH_PER_TICK,
  SWEEP_REAUTH_INTERVAL_MS,
  WS_MAX_CONTROL_FRAME_BYTES,
  WS_PER_MESSAGE_DEFLATE,
  WS_SEQ_RING_CAPACITY,
  WS_SEQ_RING_MAX_BYTES,
  type CoarseAgentStateItem,
  type SocketSubscriptionState,
} from './ws-hub/types.ts'
export { AgentStateSummaryCoalescer } from './ws-hub/state-summary-coalescer.ts'

export class HttpWsHub {
  private readonly registry = new SocketRegistry()
  private readonly seqRings: SeqRingStore
  private readonly accessCache: WsAccessCache
  private readonly chunkCoalescer: SessionChunkCoalescer
  private readonly stateSummaryCoalescer: AgentStateSummaryCoalescer
  private readonly sweeper: WsHeartbeatSweeper
  private readonly broadcaster: WsBroadcaster
  /** 同一 HTTP server 上只能有一条 upgrade 路由；多挂几个 `ws.Server({ server })` 会互相 abort 握手。 */
  private readonly wsServers = new Map<string, WebSocketServer>()

  // Preserved direct references to registry collections for internal stats & tests
  private readonly sockets: Set<WebSocket>
  private readonly customSockets: Set<WebSocket>
  private readonly socketsByWorkspace: Map<string, Set<WebSocket>>
  private readonly socketsByAccount: Map<string, Set<WebSocket>>
  private readonly socketAlive: WeakMap<WebSocket, boolean>

  constructor(
    private readonly ctx: Context,
    private readonly emitBroadcast?: (type: string, payload: unknown, workspaceId?: string, accountId?: string) => void,
    private readonly onAuthzOrPluginsInvalidated?: (predicate?: TenantPredicate) => void,
    opts?: { seqRingCapacity?: number },
  ) {
    this.sockets = this.registry.sockets
    this.customSockets = this.registry.customSockets
    this.socketsByWorkspace = this.registry.socketsByWorkspace
    this.socketsByAccount = this.registry.socketsByAccount
    this.socketAlive = this.registry.socketAlive

    this.seqRings = new SeqRingStore(opts?.seqRingCapacity)
    this.accessCache = new WsAccessCache(ctx)
    this.sweeper = new WsHeartbeatSweeper(ctx, this.registry, this.accessCache, onAuthzOrPluginsInvalidated)
    this.stateSummaryCoalescer = new AgentStateSummaryCoalescer((batch) => {
      this.broadcaster.deliverLocalBroadcast(
        'agent/state-batch',
        { items: batch.items },
        batch.workspaceId,
        batch.accountId,
        '',
      )
    })
    this.broadcaster = new WsBroadcaster(
      ctx,
      this.registry,
      this.seqRings,
      this.accessCache,
      onAuthzOrPluginsInvalidated,
      this.stateSummaryCoalescer,
    )
    this.chunkCoalescer = new SessionChunkCoalescer((type, payload, workspaceId, accountId) =>
      this.dispatchBroadcast(type, payload, workspaceId, accountId),
    )
  }

  private dispatchBroadcast(type: string, payload: unknown, workspaceId?: string, accountId?: string) {
    if (this.emitBroadcast) {
      this.emitBroadcast(type, payload, workspaceId, accountId)
    } else {
      this.broadcast(type, payload, workspaceId, accountId)
    }
  }

  getWorkspaceSeq(workspaceId = ''): number {
    return this.seqRings.getWorkspaceSeq(workspaceId)
  }

  getSeqRingStats(): { workspaces: number; maxWorkspaces: number; capacityPerWorkspace: number } {
    return this.seqRings.getStats()
  }

  getWsGaugeStats(): {
    connections: number
    maxBufferedBytes: number
    customConnections: number
    pendingChunkBuffers: number
    seqRingFrames: number
  } {
    return {
      connections: this.registry.sockets.size + this.registry.customSockets.size,
      maxBufferedBytes: this.registry.getMaxBufferedBytes(),
      customConnections: this.registry.customSockets.size,
      pendingChunkBuffers: this.chunkCoalescer.size,
      seqRingFrames: this.seqRings.getTotalFrameCount(),
    }
  }

  getSeqRingsCacheStats(): { size: number; maxSize: number; bytes: number } {
    return this.seqRings.getCacheStats()
  }

  getSessionVisibilityCacheStats(): { size: number; maxSize: number } {
    return this.accessCache.getSessionVisibilityCacheStats()
  }

  getSessionTenantCacheStats(): { size: number; maxSize: number } {
    return this.accessCache.getSessionTenantCacheStats()
  }

  getRecentAuthCacheStats(): {
    tokens: { size: number; maxSize: number }
    members: { size: number; maxSize: number }
  } {
    return this.accessCache.getRecentAuthCacheStats()
  }

  getSessionReadCacheStats(): { size: number; maxSize: number; hits: number; misses: number } {
    return this.accessCache.getSessionReadCacheStats()
  }

  attach(server: Server): () => void {
    return attachWsHubServer(
      {
        ctx: this.ctx,
        wsServers: this.wsServers,
        registry: this.registry,
        seqRings: this.seqRings,
        accessCache: this.accessCache,
        chunkCoalescer: this.chunkCoalescer,
        stateSummaryCoalescer: this.stateSummaryCoalescer,
        sweeper: this.sweeper,
        broadcaster: this.broadcaster,
        onAuthzOrPluginsInvalidated: this.onAuthzOrPluginsInvalidated,
      },
      server,
    )
  }

  /** 在已有 HTTP 服务上再挂一条 WebSocket 路径（和 /ws 共用一条 upgrade 分发，互不 abort）。 */
  registerWsPath(path: string, handler: (socket: WebSocket, request: IncomingMessage) => void) {
    return registerCustomWsPath(
      { ctx: this.ctx, wsServers: this.wsServers, registry: this.registry },
      path,
      handler,
    )
  }

  /** Flush any buffered assistant/chunk for `agentId` immediately before non-chunk events. */
  flushSessionChunk(agentId: string) {
    this.chunkCoalescer.flush(agentId)
  }

  /** Coalesce rapid `assistant/chunk` tokens into 25ms WS frames while strictly preserving event order. */
  enqueueSessionEvent(payload: unknown, coalesceMs = 25) {
    this.chunkCoalescer.enqueue(payload, coalesceMs)
  }

  clearSessionChunkBuffers() {
    this.chunkCoalescer.clear()
  }

  flushAgentStateSummaries() {
    this.stateSummaryCoalescer.flushAll()
  }

  getSubscriptionStats() {
    return this.registry.getSubscriptionStats()
  }

  setSocketSubscriptions(
    socket: WebSocket,
    input: { agents: ReadonlyArray<string>; stateSummary?: boolean; stateBatchCap?: boolean },
  ): string[] {
    return this.registry.setSocketSubscriptions(socket, input)
  }

  registerSocket(socket: WebSocket, meta: SocketMeta, opts?: { protocolV2?: boolean }) {
    this.registry.registerSocket(socket, meta, opts)
  }

  unregisterSocket(socket: WebSocket) {
    this.registry.unregisterSocket(socket)
  }

  // Preserved private delegates for internal/unit test hooks
  private registerCustomSocket(socket: WebSocket, wss: WebSocketServer, meta: SocketMeta) {
    this.registry.registerCustomSocket(socket, wss, meta)
  }

  private canAccountReadSessionAsync(workspaceId: string, agentId: string, targetAccountId: string): Promise<boolean> {
    return this.accessCache.canAccountReadSessionAsync(workspaceId, agentId, targetAccountId)
  }

  /** 定期清理僵死连接，并分批/去重兜底复核云端 token/成员资格（不在每次广播热路径查 SQLite，也不在单 tick 阻塞 200 次同步写库）。 */
  async sweepSockets(now = Date.now()): Promise<void> {
    return this.sweeper.sweepSockets(now)
  }

  /** 租户吊销或工作区删除时立即踢出匹配的 WebSocket 长连接并局部失效权限缓存。 */
  disconnectTenantSockets(predicate: TenantPredicate, reason = 'tenant revoked'): number {
    return this.sweeper.disconnectTenantSockets(predicate, reason)
  }

  filterReachableAccounts(accountIds: Iterable<string>): string[] {
    return this.broadcaster.filterReachableAccounts(accountIds)
  }

  broadcast(type: string, payload: unknown, workspaceId?: string, accountId?: string) {
    this.broadcaster.broadcast(type, payload, workspaceId, accountId)
  }

  broadcastWorkspace(workspaceId: string, type: string, payload: unknown) {
    this.broadcaster.broadcastWorkspace(workspaceId, type, payload)
  }

  broadcastAccount(accountId: string, type: string, payload: unknown) {
    this.broadcaster.broadcastAccount(accountId, type, payload)
  }

  /** 向多个账号推送同一载荷：单次序列化 + 跨节点单条 Pub/Sub 消息，避免 N 倍序列化与消息放大。 */
  broadcastAccounts(accountIds: Iterable<string>, type: string, payload: unknown) {
    this.broadcaster.broadcastAccounts(accountIds, type, payload)
  }

  disconnectTenant(accountId: string, workspaceId: string) {
    this.sweeper.disconnectTenant(accountId, workspaceId)
  }

  disconnectRevokedSessions(accountId: string) {
    this.sweeper.disconnectRevokedSessions(accountId)
  }
}
