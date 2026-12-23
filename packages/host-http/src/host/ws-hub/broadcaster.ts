import type { Context } from 'cordis'
import { LRUCache } from 'lru-cache'
import type { WebSocket } from 'ws'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { getAccountPort, getObservabilityPort, getRealtimePort, type RealtimeBusPort } from '@biu/host-runtime/ports'
import {
  GLOBAL_BROADCAST_EVENTS,
  deliverTenantEvent,
  isAccountScopedDatabaseEvent,
  isDroppableStreamEvent,
  safeSocketSend,
  type SocketMeta,
} from '../http-ws-auth.ts'
import {
  isTierAAgentEvent,
  isWsSubscriptionFilterEnabled,
  safeWsStringify,
  shouldCacheFrameInSeqRing,
  type RecordAccessSnapshot,
  type TenantPredicate,
  type WsRingFrame,
} from './types.ts'
import type { SeqRingStore, WorkspaceSeqRing } from './replay-ring.ts'
import type { SocketRegistry } from './socket-registry.ts'
import type { WsAccessCache } from './access-cache.ts'
import type { AgentStateSummaryCoalescer } from './state-summary-coalescer.ts'

const MAX_TRACKED_AGENT_HEAD_SEQS = 16_384

export class WsBroadcaster {
  private readonly knownAgentHeadSeqs = new LRUCache<string, number>({ max: MAX_TRACKED_AGENT_HEAD_SEQS })

  constructor(
    private readonly ctx: Context,
    private readonly registry: SocketRegistry,
    private readonly seqRings: SeqRingStore,
    private readonly accessCache: WsAccessCache,
    private readonly onAuthzOrPluginsInvalidated?: (predicate?: TenantPredicate) => void,
    private readonly stateSummaryCoalescer?: AgentStateSummaryCoalescer,
  ) {}

  private noteAgentHeadSeq(type: string, agentId: string, payload: unknown): void {
    if (type !== 'session' || !agentId || !payload || typeof payload !== 'object') return
    const ev = (payload as { event?: { seq?: unknown } }).event
    const seq = ev && typeof ev.seq === 'number' && Number.isInteger(ev.seq) && ev.seq >= 0 ? ev.seq : -1
    if (seq < 0) return
    const prev = this.knownAgentHeadSeqs.get(agentId)
    if (prev === undefined || seq > prev) {
      this.knownAgentHeadSeqs.set(agentId, seq)
    }
  }

  getAgentHeadSeq(agentId: string): number | undefined {
    const clean = agentId.trim()
    if (!clean) return undefined
    const known = this.knownAgentHeadSeqs.get(clean)
    try {
      const sessions = (
        this.ctx as unknown as {
          get?: (name: string) =>
            | {
                peek?: (id: string) => { events?: ReadonlyArray<{ seq?: number }> } | null | undefined
                peekSummary?: (id: string) => { newestSeq?: number; eventCount?: number } | null | undefined
              }
            | undefined
        }
      ).get?.('sessions')
      const cached = sessions?.peek?.(clean)
      if (cached?.events?.length) {
        for (let i = cached.events.length - 1; i >= 0; i -= 1) {
          const s = cached.events[i]?.seq
          if (typeof s === 'number' && Number.isInteger(s) && s >= 0) {
            return known !== undefined ? Math.max(known, s) : s
          }
        }
      }
      const summary = sessions?.peekSummary?.(clean)
      if (typeof summary?.newestSeq === 'number' && Number.isInteger(summary.newestSeq) && summary.newestSeq >= 0) {
        return known !== undefined ? Math.max(known, summary.newestSeq) : summary.newestSeq
      }
    } catch {
      /* optional sessions service */
    }
    return known
  }

  async replayMissedFrames(socket: WebSocket, meta: SocketMeta, afterSeq: number): Promise<void> {
    const ring = this.seqRings.get(meta.workspaceId)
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
    const filterEnabled = isWsSubscriptionFilterEnabled()
    const sub = this.registry.getSocketSubscription(socket)
    for (const frame of collected.frames) {
      if (socket.readyState !== socket.OPEN) break
      if (frame.type === 'agent/state-batch') {
        if (!sub || !sub.stateSummary || !sub.stateBatchCap) continue
      } else if (filterEnabled && sub?.explicit && isTierAAgentEvent(frame.type) && frame.agentId) {
        if (!sub.agents.has(frame.agentId)) continue
      }
      if (!(await this.accessCache.canSocketReceiveFrameAsync(meta, frame))) continue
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
        this.registry.unregisterSocket(socket)
        break
      }
    }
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
        const bucket = this.registry.socketsByAccount.get(accId)
        if (!bucket || bucket.size === 0) continue
      }
      out.push(accId)
    }
    return out
  }

  private publishRealtime(realtime: RealtimeBusPort, channel: string, payload: unknown): void {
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

  private recordWsTraceSpan(type: string, workspaceId: string, startedPerf: number): void {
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

  broadcast(type: string, payload: unknown, workspaceId?: string, accountId?: string): void {
    const startedPerf = performance.now()
    let agentId = ''
    if (payload && typeof payload === 'object') {
      const scoped = payload as { workspaceId?: unknown; accountId?: unknown; agentId?: unknown }
      workspaceId ||= typeof scoped.workspaceId === 'string' ? scoped.workspaceId : ''
      accountId ||= typeof scoped.accountId === 'string' ? scoped.accountId : ''
      agentId = typeof scoped.agentId === 'string' ? scoped.agentId : ''
    }
    this.noteAgentHeadSeq(type, agentId, payload)
    // Early zero-subscription short-circuit for local single-node Tier A (`session`, `inbox`)
    // before resolving session tenant or publishing to in-memory realtime bus.
    if (
      agentId &&
      (type === 'session' || type === 'inbox') &&
      isWsSubscriptionFilterEnabled() &&
      !this.registry.hasSubscribersForAgent(agentId)
    ) {
      const realtime = getRealtimePort(this.ctx)
      if (!realtime || !realtime.isDistributed) {
        return
      }
    }
    workspaceId ||= currentRequestWorkspaceId()
    accountId ||= currentAccountId()
    if ((!workspaceId || !accountId) && agentId) {
      const cached = this.accessCache.getCachedSessionTenant(agentId)
      if (cached) {
        workspaceId ||= cached.workspaceId
        accountId ||= cached.accountId
      } else {
        const store = getAccountPort(this.ctx)?.store
        if (typeof store?.tenantForRecordAsync === 'function') {
          const fallbackWs = workspaceId
          const fallbackAcc = accountId
          void this.accessCache
            .resolveSessionTenantAsync(agentId)
            .then((tenant) => {
              const resolvedWs = workspaceId || tenant?.workspaceId || fallbackWs
              const resolvedAcc = accountId || tenant?.accountId || fallbackAcc
              this.emitBroadcastPayload(type, payload, resolvedWs, resolvedAcc, agentId, startedPerf)
            })
            .catch(() => {
              this.emitBroadcastPayload(type, payload, fallbackWs, fallbackAcc, agentId, startedPerf)
            })
          return
        }
      }
    }
    this.emitBroadcastPayload(type, payload, workspaceId, accountId, agentId, startedPerf)
  }

  private emitBroadcastPayload(
    type: string,
    payload: unknown,
    workspaceId: string,
    accountId: string,
    agentId: string,
    startedPerf: number,
  ): void {
    const realtime = getRealtimePort(this.ctx)
    if (realtime) {
      this.publishRealtime(realtime, 'biu:ws:broadcast', { type, payload, workspaceId, accountId, agentId })
      this.recordWsTraceSpan(type, workspaceId, startedPerf)
      return
    }
    this.deliverLocalBroadcast(type, payload, workspaceId, accountId, agentId)
    this.recordWsTraceSpan(type, workspaceId, startedPerf)
  }

  deliverLocalBroadcast(
    type: string,
    payload: unknown,
    workspaceId: string,
    accountId: string,
    agentId: string,
  ): void {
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
        this.accessCache.evictSessionReadCache((meta) => meta.workspaceId === workspaceId)
      }
    }
    this.noteAgentHeadSeq(type, agentId, payload)
    if (type === 'agent/state' && this.stateSummaryCoalescer) {
      this.stateSummaryCoalescer.ingest(payload, workspaceId, accountId)
    }

    const filterEnabled = isWsSubscriptionFilterEnabled()
    const isTierA = Boolean(agentId && isTierAAgentEvent(type))
    // Zero-subscription short-circuit for Tier A (`session`, `inbox`, detailed `agent/state`):
    // When no socket is subscribed to this agentId (and no legacy v1 socket is connected),
    // skip WorkspaceSeqRing, JSON.stringify, and async RBAC delivery completely!
    if (filterEnabled && isTierA && !this.registry.hasSubscribersForAgent(agentId)) {
      return
    }

    const obs = getObservabilityPort(this.ctx)
    const droppable = isDroppableStreamEvent(type, payload)
    const accountScopedDb = type === 'database' && Boolean(accountId) && isAccountScopedDatabaseEvent(payload)
    const isGlobal =
      GLOBAL_BROADCAST_EVENTS.has(type) && !(type === 'plugins/changed' && (workspaceId || accountId))
    const ts = Date.now()
    let ring: WorkspaceSeqRing | null = null
    let ringFrame: WsRingFrame | null = null
    if (shouldCacheFrameInSeqRing(type)) {
      ring = this.seqRings.getOrCreate(workspaceId)
      ringFrame = ring.push({
        type,
        payload,
        ts,
        workspaceId,
        accountId,
        agentId,
        accountScopedDb,
        isGlobal,
        serialized: null,
      })
    }
    if (this.registry.sockets.size === 0) return
    if (type === 'agent/state-batch' && this.registry.stateSummarySockets.size === 0) return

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
        this.registry.unregisterSocket(socket)
      }
    }
    const isAgentAllowedForSocket = (socket: WebSocket): boolean => {
      if (!isTierA || !filterEnabled) return true
      return this.registry.isSocketSubscribedToAgent(socket, agentId)
    }
    const sendIfEligible = (socket: WebSocket) => {
      if (socket.readyState !== socket.OPEN) return
      if (!isAgentAllowedForSocket(socket)) return
      const meta = this.registry.socketMeta.get(socket)
      if (!deliverTenantEvent(meta ?? {}, type, { workspaceId, accountId })) return
      if (accountScopedDb && meta?.accountId && meta.accountId !== accountId) return
      sendTracked(socket)
    }
    try {
      if (type === 'agent/state-batch') {
        for (const socket of [...this.registry.stateSummarySockets]) {
          if (socket.readyState !== socket.OPEN) continue
          const meta = this.registry.socketMeta.get(socket)
          if (!deliverTenantEvent(meta ?? {}, type, { workspaceId, accountId })) continue
          sendTracked(socket)
        }
        return
      }
      if (!isGlobal) {
        if (workspaceId) {
          const accountStore = getAccountPort(this.ctx)?.store as
            | (NonNullable<ReturnType<typeof getAccountPort>>['store'] & {
                recordAccessAsync?: (actorId: string, collection: string, recordId: string) => Promise<RecordAccessSnapshot>
              })
            | undefined
          if (
            type !== 'database' &&
            agentId &&
            (typeof accountStore?.canReadRecordAsync === 'function' ||
              typeof accountStore?.recordAccessAsync === 'function')
          ) {
            const cachedVis = this.accessCache.getCachedSessionVisibility(workspaceId, agentId)
            if (cachedVis && cachedVis.kind === 'private') {
              const ownerSockets = this.registry.socketsByAccount.get(cachedVis.ownerAccountId)
              if (ownerSockets && ownerSockets.size > 0) {
                for (const socket of [...ownerSockets]) {
                  if (socket.readyState !== socket.OPEN) continue
                  if (!isAgentAllowedForSocket(socket)) continue
                  const meta = this.registry.socketMeta.get(socket)
                  if (meta?.workspaceId === workspaceId) sendTracked(socket)
                }
              }
            } else if (cachedVis && cachedVis.kind === 'shared-accounts') {
              for (const allowedAcc of cachedVis.allowedAccounts) {
                const acctSockets = this.registry.socketsByAccount.get(allowedAcc)
                if (!acctSockets || acctSockets.size === 0) continue
                for (const socket of [...acctSockets]) {
                  if (socket.readyState !== socket.OPEN) continue
                  if (!isAgentAllowedForSocket(socket)) continue
                  const meta = this.registry.socketMeta.get(socket)
                  if (meta?.workspaceId === workspaceId) sendTracked(socket)
                }
              }
            } else {
              void this.deliverSessionBroadcastAsync(
                workspaceId,
                agentId,
                accountId,
                sendTracked,
                obs,
                isTierA && filterEnabled,
              ).catch(() => undefined)
            }
            if (this.registry.unboundSockets.size > 0) {
              for (const socket of this.registry.unboundSockets) sendIfEligible(socket)
            }
            return
          } else if (isTierA && filterEnabled && this.registry.legacyBroadcastSockets.size === 0) {
            // Fast path when all connected sockets use explicit v2 subscriptions: iterate only inverted index bucket!
            const subBucket = this.registry.socketsBySubscribedAgent.get(agentId)
            if (subBucket && subBucket.size > 0) {
              for (const socket of [...subBucket]) sendIfEligible(socket)
            }
            return
          } else if ((type !== 'database' || accountScopedDb) && accountId) {
            const acctSockets = this.registry.socketsByAccount.get(accountId)
            if (acctSockets && acctSockets.size > 0) {
              for (const socket of acctSockets) sendIfEligible(socket)
            }
          } else {
            const wsSockets = this.registry.socketsByWorkspace.get(workspaceId)
            if (wsSockets && wsSockets.size > 0) {
              for (const socket of wsSockets) sendIfEligible(socket)
            }
          }
        } else if (isTierA && filterEnabled && this.registry.legacyBroadcastSockets.size === 0) {
          const subBucket = this.registry.socketsBySubscribedAgent.get(agentId)
          if (subBucket && subBucket.size > 0) {
            for (const socket of [...subBucket]) sendIfEligible(socket)
          }
          return
        } else if (accountId) {
          const acctSockets = this.registry.socketsByAccount.get(accountId)
          if (acctSockets && acctSockets.size > 0) {
            for (const socket of acctSockets) sendIfEligible(socket)
          }
        }
        if (this.registry.unboundSockets.size > 0) {
          for (const socket of this.registry.unboundSockets) sendIfEligible(socket)
        }
        return
      }
      for (const socket of this.registry.sockets) sendIfEligible(socket)
    } finally {
      if (obs) {
        const ws = workspaceId || undefined
        if (sentCount > 0) obs.recordWsEvent('broadcast', sentCount, ws)
        if (dropCount > 0) obs.recordWsEvent('drop', dropCount, ws)
        if (kickCount > 0) obs.recordWsEvent('kick', kickCount, ws)
      }
    }
  }

  broadcastWorkspace(workspaceId: string, type: string, payload: unknown): void {
    const clean = String(workspaceId ?? '').trim()
    if (!clean) return
    const startedPerf = performance.now()
    const realtime = getRealtimePort(this.ctx)
    if (realtime) {
      if (!realtime.isDistributed) {
        if (type === 'plugins/changed') {
          this.onAuthzOrPluginsInvalidated?.((meta) => meta.workspaceId === clean)
        }
        const bucket = this.registry.socketsByWorkspace.get(clean)
        if ((!bucket || bucket.size === 0) && this.registry.unboundSockets.size === 0) {
          this.recordWsTraceSpan(type, clean, startedPerf)
          return
        }
      }
      this.publishRealtime(realtime, 'biu:ws:broadcast', { type, payload, workspaceId: clean, accountId: '', agentId: '' })
      this.recordWsTraceSpan(type, clean, startedPerf)
      return
    }
    this.deliverLocalBroadcast(type, payload, clean, '', '')
    this.recordWsTraceSpan(type, clean, startedPerf)
  }

  broadcastAccount(accountId: string, type: string, payload: unknown): void {
    const clean = String(accountId ?? '').trim()
    if (!clean) return
    const startedPerf = performance.now()
    const realtime = getRealtimePort(this.ctx)
    if (realtime) {
      if (!realtime.isDistributed) {
        if (type === 'plugins/changed') {
          this.onAuthzOrPluginsInvalidated?.((meta) => meta.accountId === clean)
        }
        const bucket = this.registry.socketsByAccount.get(clean)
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
  broadcastAccounts(accountIds: Iterable<string>, type: string, payload: unknown): void {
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

  deliverLocalAccountBroadcast(accountId: string, type: string, payload: unknown): void {
    if (type === 'plugins/changed') {
      this.onAuthzOrPluginsInvalidated?.((meta) => meta.accountId === accountId)
    }
    const bucket = this.registry.socketsByAccount.get(accountId)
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
        this.registry.unregisterSocket(socket)
      }
    }
    if (obs) {
      if (sentCount > 0) obs.recordWsEvent('broadcast', sentCount)
      if (dropCount > 0) obs.recordWsEvent('drop', dropCount)
      if (kickCount > 0) obs.recordWsEvent('kick', kickCount)
    }
  }

  deliverLocalAccountsBroadcast(accountIds: string[], type: string, payload: unknown): void {
    if (type === 'plugins/changed' && accountIds?.length) {
      const targetSet = new Set(accountIds)
      this.onAuthzOrPluginsInvalidated?.((meta) => Boolean(meta.accountId && targetSet.has(meta.accountId)))
    }
    if (!accountIds?.length || this.registry.socketsByAccount.size === 0) return
    const obs = getObservabilityPort(this.ctx)
    let serialized: string | null = null
    const droppable = isDroppableStreamEvent(type, payload)
    let sentCount = 0
    let dropCount = 0
    let kickCount = 0
    for (const accId of accountIds) {
      const bucket = this.registry.socketsByAccount.get(accId)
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
          this.registry.unregisterSocket(socket)
        }
      }
    }
    if (obs) {
      if (sentCount > 0) obs.recordWsEvent('broadcast', sentCount)
      if (dropCount > 0) obs.recordWsEvent('drop', dropCount)
      if (kickCount > 0) obs.recordWsEvent('kick', kickCount)
    }
  }

  private async deliverSessionBroadcastAsync(
    workspaceId: string,
    agentId: string,
    accountId: string,
    sendTracked: (socket: WebSocket) => void,
    obs: ReturnType<typeof getObservabilityPort>,
    filterBySubscription = false,
  ): Promise<void> {
    let sent = 0
    const send = (socket: WebSocket) => {
      sendTracked(socket)
      sent += 1
    }
    const isSubscribed = (socket: WebSocket) =>
      !filterBySubscription || this.registry.isSocketSubscribedToAgent(socket, agentId)
    try {
      const visibility = await this.accessCache.resolveSessionVisibilityAsync(workspaceId, agentId, accountId)
      if (visibility.kind === 'private') {
        const ownerSockets = this.registry.socketsByAccount.get(visibility.ownerAccountId)
        if (ownerSockets && ownerSockets.size > 0) {
          for (const socket of [...ownerSockets]) {
            if (socket.readyState !== socket.OPEN) continue
            if (!isSubscribed(socket)) continue
            const meta = this.registry.socketMeta.get(socket)
            if (meta?.workspaceId === workspaceId) {
              send(socket)
            }
          }
        }
      } else if (visibility.kind === 'shared-accounts') {
        for (const allowedAcc of visibility.allowedAccounts) {
          const acctSockets = this.registry.socketsByAccount.get(allowedAcc)
          if (!acctSockets || acctSockets.size === 0) continue
          for (const socket of [...acctSockets]) {
            if (socket.readyState !== socket.OPEN) continue
            if (!isSubscribed(socket)) continue
            const meta = this.registry.socketMeta.get(socket)
            if (meta?.workspaceId === workspaceId) {
              send(socket)
            }
          }
        }
      } else {
        const candidateSockets =
          filterBySubscription && this.registry.legacyBroadcastSockets.size === 0
            ? this.registry.socketsBySubscribedAgent.get(agentId)
            : this.registry.socketsByWorkspace.get(workspaceId)
        if (candidateSockets && candidateSockets.size > 0) {
          const perAccountAllowed = new Map<string, boolean>()
          for (const socket of [...candidateSockets]) {
            if (socket.readyState !== socket.OPEN) continue
            if (!isSubscribed(socket)) continue
            const meta = this.registry.socketMeta.get(socket)
            if (!meta || meta.workspaceId !== workspaceId) continue
            let eligible = false
            if ((accountId && meta.accountId === accountId) || (!accountId && !meta.accountId)) {
              eligible = true
            } else if (meta.accountId) {
              let allowed = perAccountAllowed.get(meta.accountId)
              if (allowed === undefined) {
                allowed = await this.accessCache.canAccountReadSessionAsync(workspaceId, agentId, meta.accountId)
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
}
