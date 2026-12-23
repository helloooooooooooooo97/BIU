import {
  AGENT_REVIEWED_STORAGE_KEY,
  REVIEW_DWELL_MS,
  agentStatesEqual,
  applyHostAgentState,
  applyHostAgentStateBatch,
  deriveAgentStatesRecord,
  getAgentStatus,
  hydrateHostAgentStates,
  markAgentReviewed,
  reconcileReviewedAgentsFromStorage,
  removeAgentStatus,
  resetAgentStateRevisions,
  resetAgentStatuses,
  setActiveAgentForReview,
  subscribeAgentStatuses,
  type AgentStateBatchItem,
} from '@biu/web-client/agent-status'
import { onAppEvent } from '@biu/web-client/app-events'
import { BoundedMap, registerWorkspaceCache } from '@biu/web-client/cache'
import { getWorkspaceEndpoint, subscribeWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import { Service, type Context } from 'cordis'
import type { HostAgentStateSnapshot, SessionInspectorBind } from '@biu/types/session'
import { ensureSessionViewLocales } from '../locales/index.ts'
import {
  projectNodes,
  reuseStableNodes,
  type DerivedMessage,
  type SessionEvent,
} from '../session-project.ts'
import type { AppRoute } from '../session-route.ts'
import { hasAccountToken } from '../sessions-list.ts'
import {
  EMPTY_SESSION_VIEW_STATE,
  SESSION_CACHE_MAX,
  emptyThreadResetPatch,
  latestPersistedSessionSeq,
  pendingInspectorPatch,
  type ApprovalItem,
  type ApprovalMode,
  type ApprovalScope,
  type ConversationView,
  type InboxKind,
  type InboxQueueItem,
  type SessionCacheEntry,
  type SessionListItem,
  type SessionProjectSummary,
  type SessionViewState,
  type UsageTrend,
} from '../session-state-helpers.ts'
import { SessionRealtimeController, bindSessionFsdbRefresh } from '../session-ws-sync.ts'
import { SessionMessagingController } from './messaging-controller.ts'
import { SessionMutationsController } from './session-mutations.ts'
import { SessionThreadLoader } from './thread-loader.ts'
import { SessionNavigationController } from './thread-navigation.ts'
import { SessionTrajectoryController } from './trajectory-controller.ts'

ensureSessionViewLocales()

function sameAcpConfig(a?: SessionListItem['acp'], b?: SessionListItem['acp']): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * PERF-11: Only update/clone `sessions[]` when structural engine metadata (`runtime` or `acp`)
 * truly changes — never on revision, state, or step ticks.
 */
function syncSessionEngineFromSnapshot(
  sessions: SessionListItem[],
  snapshot: { agentId: string; engine?: HostAgentStateSnapshot['engine'] },
): SessionListItem[] | undefined {
  if (!snapshot.engine) return undefined
  const idx = sessions.findIndex((item) => item.id === snapshot.agentId)
  if (idx < 0) return undefined
  const item = sessions[idx]!
  const nextRuntime =
    snapshot.engine.kind === 'acp'
      ? ('acp' as const)
      : snapshot.engine.kind === 'terminal-cli'
        ? snapshot.engine.terminal?.fallbackKind ?? item.runtime ?? 'native'
        : ('native' as const)
  const nextAcp = snapshot.engine.acp
  if ((item.runtime ?? 'native') === nextRuntime && sameAcpConfig(item.acp, nextAcp)) {
    return undefined
  }
  const updated: SessionListItem = {
    ...item,
    runtime: nextRuntime,
  }
  if (nextAcp) updated.acp = nextAcp
  else delete updated.acp
  const next = sessions.slice()
  next[idx] = updated
  return next
}

export class SessionViewService extends Service {
  private value: SessionViewState = EMPTY_SESSION_VIEW_STATE
  private listeners = new Set<() => void>()
  /** 切会话瞬时缓存：避免每次都等网络才卸掉旧 Chat DOM */
  private cache = new BoundedMap<string, SessionCacheEntry>(SESSION_CACHE_MAX)
  private readonly realtime: SessionRealtimeController
  private readonly trajectory: SessionTrajectoryController
  private readonly threadLoader: SessionThreadLoader
  private readonly navigation: SessionNavigationController
  private readonly mutations: SessionMutationsController
  private readonly messaging: SessionMessagingController
  private reviewDwellTimer: ReturnType<typeof setTimeout> | null = null
  private reviewDwellAgentId: string | null = null
  private snapshotSubscribeAgent: ((agentId: string) => () => void) | null = null
  private subscribedAgentId: string | null = null
  private subscribedAgentCleanup: (() => void) | null = null
  private disposed = false

  constructor(ctx: Context) {
    super(ctx, 'sessionView')

    const stateHost = {
      getState: () => this.value,
      replace: (patch: Partial<SessionViewState>) => this.replace(patch),
    }

    this.trajectory = new SessionTrajectoryController(stateHost)

    this.realtime = new SessionRealtimeController({
      ...stateHost,
      setStateSilent: (next) => {
        this.value = next
      },
      notifyListeners: () => this.notifyListeners(),
      buildNodes: (events) => this.buildNodes(events),
      stashCurrent: () => this.threadLoader.stashCurrent(),
      wantsTrajectory: () => this.trajectory.wantsTrajectory(),
      refreshTrajectoryIndex: () => this.trajectory.refreshTrajectoryIndex(),
      refreshSessions: (opts) => this.refreshSessions(opts),
    })

    this.threadLoader = new SessionThreadLoader({
      ...stateHost,
      cache: this.cache,
      buildNodes: (events) => this.buildNodes(events),
      flushChunkFrame: () => this.realtime.flushChunkFrame(),
      setHoldPreviousThread: (hold) => this.realtime.setHoldPreviousThread(hold),
      applyAgentState: (snapshot) => this.applyAgentState(snapshot),
      wantsTrajectory: (view) => this.trajectory.wantsTrajectory(view),
      bumpTrajectoryGen: () => this.trajectory.bumpGen(),
      ensureTrajectory: () => this.trajectory.ensureTrajectory(),
      refreshInbox: (agentId) => this.messaging.refreshInbox(agentId),
      leaveMissingSession: (agentId) => this.navigation.leaveMissingSession(agentId),
    })

    this.navigation = new SessionNavigationController({
      ...stateHost,
      buildNodes: (events) => this.buildNodes(events),
      flushChunkFrame: () => this.realtime.flushChunkFrame(),
      clearTransientTimers: () => this.realtime.clearTransientTimers(),
      isThreadHydrated: (agentId) => this.threadLoader.isThreadHydrated(agentId),
      unmarkThreadHydrated: (agentId) => this.threadLoader.unmarkThreadHydrated(agentId),
      getInflightRevalidate: (agentId) => this.threadLoader.getInflightRevalidate(agentId),
      dropCache: (agentId) => this.threadLoader.dropCache(agentId),
      load: (agentId, options) => this.threadLoader.load(agentId, options),
      revalidate: (agentId, view) => this.threadLoader.revalidate(agentId, view),
      refreshSessions: (opts) => this.mutations.refreshSessions(opts),
      refreshApprovals: () => this.mutations.refreshApprovals(),
      wantsTrajectory: (view) => this.trajectory.wantsTrajectory(view),
      ensureTrajectory: () => this.trajectory.ensureTrajectory(),
      scheduleReviewDwell: (agentId) => this.scheduleReviewDwell(agentId),
      dropAgentActivity: (agentId) => {
        if (this.reviewDwellAgentId === agentId) this.clearReviewDwell()
        removeAgentStatus(agentId)
      },
    })

    this.mutations = new SessionMutationsController({
      ...stateHost,
      owner: this,
      hydrateAgentStates: (items, opts) => {
        hydrateHostAgentStates(items, {
          activeAgentId: this.value.agentId,
          pruneMissing: opts?.pruneMissing,
          owner: this,
        })
      },
      leaveMissingSession: (agentId) => this.navigation.leaveMissingSession(agentId),
      load: (agentId, options) => this.threadLoader.load(agentId, options),
      dropCache: (agentId) => this.threadLoader.dropCache(agentId),
      bumpLoadGen: () => this.threadLoader.bumpLoadGen(),
    })

    this.messaging = new SessionMessagingController({
      ...stateHost,
      liveView: this,
      flushChunkFrame: () => this.realtime.flushChunkFrame(),
      paintOutgoingUser: (agentId, content, pics) =>
        this.realtime.paintOutgoingUser(agentId, content, pics),
      applyAgentState: (snapshot) => this.applyAgentState(snapshot),
      ensureSession: () => this.mutations.ensureSession(),
      load: (agentId, options) => this.threadLoader.load(agentId, options),
    })

    const offStatuses = subscribeAgentStatuses(() => {
      if (this.disposed) return
      this.syncFromAgentStatusStore()
    })
    this.ctx.effect(() => offStatuses)

    const start = () => {
      void this.refreshSessions()
      void this.refreshApprovals()
    }
    if (typeof window === 'undefined' || hasAccountToken()) {
      start()
    } else {
      const off = onAppEvent('biu:account-token', () => {
        if (!hasAccountToken()) return
        off()
        start()
      })
      this.ctx.effect(() => off)
    }

    this.ctx.effect(() => () => {
      this.disposed = true
      this.clearReviewDwell()
      this.clearActiveAgentSubscription()
      this.snapshotSubscribeAgent = null
      this.realtime.dispose()
      resetAgentStatuses(this)
    })

    const unregisterCache = registerWorkspaceCache('web-session-view-service', () => {
      this.clearReviewDwell()
      this.clearActiveAgentSubscription()
      this.threadLoader.resetWorkspace()
      this.realtime.resetWorkspace()
      this.mutations.resetWorkspace()
      this.trajectory.bumpGen()
      setActiveAgentForReview(null)
      this.value = {
        ...this.value,
        agentId: null,
        sessions: [],
        approvals: [],
        agentStates: {},
        agentStep: undefined,
        inbox: [],
        project: undefined,
        error: undefined,
        ...emptyThreadResetPatch(),
        ...pendingInspectorPatch(),
      }
      resetAgentStatuses(this)
      for (const fn of [...this.listeners]) {
        try {
          fn()
        } catch {
          /* isolate subscriber errors */
        }
      }
    })
    this.ctx.effect(() => unregisterCache)

    // If `syncWorkspaceEndpoint()` resolves a different workspace scope during cold boot / hard
    // refresh, `setWorkspaceEndpoint()` invokes `resetWorkspaceClientCaches()` which bumps
    // `workspaceGen` and discards the in-flight boot `refreshSessions()`. Re-trigger `start()` so
    // the sidebar Agents list never stays stranded empty until an unrelated WS event arrives.
    const endpointScopeOf = (ep: ReturnType<typeof getWorkspaceEndpoint>) =>
      `${ep.mode}|${ep.origin}|${ep.workspaceId}`
    let lastEndpointScope = endpointScopeOf(getWorkspaceEndpoint())
    const offEndpoint = subscribeWorkspaceEndpoint((ep) => {
      if (this.disposed) return
      const nextScope = endpointScopeOf(ep)
      if (nextScope === lastEndpointScope) return
      lastEndpointScope = nextScope
      if (typeof window === 'undefined' || hasAccountToken()) {
        start()
      }
    })
    this.ctx.effect(() => offEndpoint)

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      const onVisibilityChange = () => {
        if (this.disposed) return
        if (document.visibilityState === 'visible') {
          if (this.value.agentId) this.scheduleReviewDwell(this.value.agentId)
        } else {
          this.clearReviewDwell()
        }
      }
      document.addEventListener('visibilitychange', onVisibilityChange)
      this.ctx.effect(() => () => {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      })
    }

    const offReviewed = onAppEvent('biu:agent-reviewed', (detail) => {
      if (detail?.agentId) this.markAgentReviewed(detail.agentId)
    })
    this.ctx.effect(() => offReviewed)

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onStorage = (event: StorageEvent) => {
        if (event.key !== null && event.key !== AGENT_REVIEWED_STORAGE_KEY) return
        reconcileReviewedAgentsFromStorage()
      }
      window.addEventListener('storage', onStorage)
      this.ctx.effect(() => () => window.removeEventListener('storage', onStorage))
    }

    this.ctx.inject(['snapshot' as never], (inner) => {
      const snap = inner.get('snapshot' as never) as
        | {
            onMessage?: (type: string, handler: (payload: unknown) => void) => () => void
            subscribeAgent?: (agentId: string) => () => void
          }
        | undefined
      const cleanups: Array<() => void> = []
      if (typeof snap?.subscribeAgent === 'function') {
        this.snapshotSubscribeAgent = snap.subscribeAgent
        this.syncActiveAgentSubscription(this.value.agentId)
        cleanups.push(() => {
          this.clearActiveAgentSubscription()
          if (this.snapshotSubscribeAgent === snap.subscribeAgent) {
            this.snapshotSubscribeAgent = null
          }
        })
      }
      if (typeof snap?.onMessage === 'function') {
        cleanups.push(
          snap.onMessage('agent/state', (payload) => {
            if (!payload || typeof payload !== 'object') return
            this.applyAgentState(payload as HostAgentStateSnapshot)
          }),
        )
        cleanups.push(
          snap.onMessage('agent/state-batch', (payload) => {
            if (!payload || typeof payload !== 'object') return
            const detail = payload as { items?: unknown }
            const items = Array.isArray(detail.items)
              ? (detail.items as AgentStateBatchItem[])
              : Array.isArray(payload)
                ? (payload as AgentStateBatchItem[])
                : null
            if (items && items.length > 0) {
              this.applyAgentStateBatch(items)
            }
          }),
        )
        cleanups.push(
          snap.onMessage('subscriptions/ack', (payload) => {
            if (!payload || typeof payload !== 'object') return
            const detail = payload as { agentHeadSeqs?: Record<string, number> }
            if (detail.agentHeadSeqs && typeof detail.agentHeadSeqs === 'object') {
              this.reconcileAgentHeadSeqs(detail.agentHeadSeqs)
            }
          }),
        )
        cleanups.push(snap.onMessage('approval', (payload) => this.handleApprovalRequestPayload(payload)))
        cleanups.push(
          snap.onMessage('approval/request', (payload) => this.handleApprovalRequestPayload(payload)),
        )
        cleanups.push(
          snap.onMessage('approval/resolved', (payload) => this.handleApprovalResolvedPayload(payload)),
        )
      }
      return () => {
        for (const fn of cleanups) {
          try {
            fn()
          } catch {
            /* isolate cleanup errors */
          }
        }
      }
    })

    const offLibrary = bindSessionFsdbRefresh(() => {
      if (typeof window !== 'undefined' && !hasAccountToken()) return
      this.realtime.scheduleRefreshSessions({ refresh: true })
    })
    this.ctx.effect(() => offLibrary)
  }

  private clearReviewDwell() {
    if (this.reviewDwellTimer != null) {
      clearTimeout(this.reviewDwellTimer)
      this.reviewDwellTimer = null
    }
    this.reviewDwellAgentId = null
  }

  private isDocumentVisible(): boolean {
    return typeof document === 'undefined' || document.visibilityState === 'visible'
  }

  private scheduleReviewDwell(agentId: string) {
    const id = typeof agentId === 'string' ? agentId.trim() : ''
    if (!id || this.disposed) return
    if (!this.isDocumentVisible()) {
      this.clearReviewDwell()
      return
    }
    const snap = getAgentStatus(id)
    // Auto-clear dwell applies ONLY to `'review'` — NEVER auto-clear `'error'` after 500ms.
    if (snap?.state !== 'review') {
      if (this.reviewDwellAgentId && this.reviewDwellAgentId !== id) {
        this.clearReviewDwell()
      }
      return
    }
    if (this.reviewDwellTimer != null && this.reviewDwellAgentId === id) return
    this.clearReviewDwell()
    this.reviewDwellAgentId = id
    this.reviewDwellTimer = setTimeout(() => {
      this.reviewDwellTimer = null
      const pendingId = this.reviewDwellAgentId
      this.reviewDwellAgentId = null
      if (this.disposed || !pendingId) return
      if (!this.isDocumentVisible()) return
      if (this.value.agentId !== pendingId) return
      if (getAgentStatus(pendingId)?.state !== 'review') return
      this.markAgentReviewed(pendingId, { includeError: false })
    }, REVIEW_DWELL_MS)
  }

  private syncFromAgentStatusStore() {
    const prev = this.value
    const nextStates = deriveAgentStatesRecord()
    const activeSnap = prev.agentId ? getAgentStatus(prev.agentId) : null
    const nextStep = activeSnap?.step
    const statesChanged = !agentStatesEqual(prev.agentStates, nextStates)
    const stepChanged = prev.agentStep !== nextStep
    if (!statesChanged && !stepChanged) return
    const next: SessionViewState = {
      ...prev,
      ...(statesChanged ? { agentStates: nextStates } : {}),
      ...(stepChanged ? { agentStep: nextStep } : {}),
    }
    this.value = next
    if (next.agentId && next.agentStates[next.agentId] === 'review') {
      this.scheduleReviewDwell(next.agentId)
    }
    this.notifyListeners()
  }

  private handleApprovalRequestPayload(payload: unknown) {
    if (!payload || typeof payload !== 'object') return
    const item = payload as { id?: unknown; name?: unknown; args?: unknown; agentId?: unknown }
    if (typeof item.id !== 'string' || typeof item.name !== 'string') return
    const args =
      item.args && typeof item.args === 'object' && !Array.isArray(item.args)
        ? (item.args as Record<string, unknown>)
        : {}
    const agentId = typeof item.agentId === 'string' && item.agentId.trim() ? item.agentId.trim() : undefined
    this.upsertApproval({
      id: item.id,
      name: item.name,
      args,
      ...(agentId ? { agentId } : {}),
    })
  }

  private handleApprovalResolvedPayload(payload: unknown) {
    if (!payload || typeof payload !== 'object') return
    const item = payload as { id?: unknown; agentId?: unknown; count?: unknown }
    const id = typeof item.id === 'string' ? item.id : ''
    if (id) {
      this.removeApproval(id)
    }
  }

  private buildNodes(events: SessionEvent[]) {
    return reuseStableNodes(this.value.nodes, projectNodes(events))
  }

  private notifyListeners() {
    for (const fn of [...this.listeners]) {
      try {
        fn()
      } catch {
        /* isolate subscriber errors */
      }
    }
  }

  private clearActiveAgentSubscription() {
    const cleanup = this.subscribedAgentCleanup
    this.subscribedAgentCleanup = null
    this.subscribedAgentId = null
    if (cleanup) {
      try {
        cleanup()
      } catch {
        /* ignore */
      }
    }
  }

  private syncActiveAgentSubscription(nextAgentId: string | null) {
    const normalized = typeof nextAgentId === 'string' && nextAgentId.trim() ? nextAgentId.trim() : null
    if (this.subscribedAgentId === normalized && (normalized === null || this.subscribedAgentCleanup !== null)) {
      return
    }
    this.clearActiveAgentSubscription()
    if (!normalized || this.disposed || !this.snapshotSubscribeAgent) return
    this.subscribedAgentId = normalized
    this.subscribedAgentCleanup = this.snapshotSubscribeAgent(normalized)
  }

  private replace(patch: Partial<SessionViewState>) {
    const prev = this.value
    const next: SessionViewState = { ...prev, ...patch }
    this.value = next
    if (prev.agentId !== next.agentId) {
      this.syncActiveAgentSubscription(next.agentId)
      setActiveAgentForReview(next.agentId)
      const activeSnap = next.agentId ? getAgentStatus(next.agentId) : null
      if (next.agentStep !== activeSnap?.step) {
        this.value = { ...this.value, agentStep: activeSnap?.step }
      }
      if (next.agentId) this.scheduleReviewDwell(next.agentId)
      else this.clearReviewDwell()
    }
    this.notifyListeners()
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  get = () => this.value

  flushPendingStreamEvents = () => {
    this.realtime.flushChunkFrame()
  }

  /**
   * Apply a Host-authoritative `HostAgentStateSnapshot` (from WS `agent/state` or HTTP response).
   * Enforces strict `revision > prev.revision` gating via `@biu/web-client/agent-status`.
   */
  applyAgentState(snapshot?: HostAgentStateSnapshot | null) {
    if (this.disposed || !snapshot || typeof snapshot !== 'object') return
    const listed = this.value.sessions.find((item) => item.id === snapshot.agentId)
    const accepted = applyHostAgentState(snapshot, {
      title: listed?.title,
      mascot: listed?.mascot,
      activeAgentId: this.value.agentId,
      owner: this,
    })
    if (!accepted) return
    const nextSessions = syncSessionEngineFromSnapshot(this.value.sessions, snapshot)
    if (nextSessions) {
      this.replace({ sessions: nextSessions })
    }
  }

  /**
   * Apply a Tier B `agent/state-batch` payload in one batched store pass.
   * Only touches `this.value.sessions[]` if any item's structural engine metadata changed.
   */
  applyAgentStateBatch(items?: ReadonlyArray<AgentStateBatchItem> | null) {
    if (this.disposed || !Array.isArray(items) || items.length === 0) return
    const changedIds = applyHostAgentStateBatch(items, {
      activeAgentId: this.value.agentId,
      owner: this,
    })
    if (changedIds.length === 0) return
    const changedSet = new Set(changedIds)
    let nextSessions: SessionListItem[] | undefined
    for (const item of items) {
      if (!item?.engine || !changedSet.has(item.agentId)) continue
      const updated = syncSessionEngineFromSnapshot(nextSessions ?? this.value.sessions, item)
      if (updated) nextSessions = updated
    }
    if (nextSessions) {
      this.replace({ sessions: nextSessions })
    }
  }

  /**
   * Compare `subscriptions/ack.agentHeadSeqs` against our local active thread seq;
   * if behind, trigger incremental `afterSeq` catch-up via `revalidate()`.
   */
  reconcileAgentHeadSeqs(agentHeadSeqs?: Record<string, number> | null) {
    if (this.disposed || !agentHeadSeqs || typeof agentHeadSeqs !== 'object') return
    const state = this.value
    const activeId = state.agentId
    if (!activeId || state.switchingSession) return
    const headSeq = agentHeadSeqs[activeId]
    if (typeof headSeq !== 'number' || !Number.isFinite(headSeq) || headSeq <= 0) return
    const localSeq = latestPersistedSessionSeq(state.events) ?? 0
    if (localSeq >= headSeq) return
    if (this.threadLoader.getInflightRevalidate(activeId)) return
    void this.threadLoader.revalidate(activeId, state.view)
  }

  setView(view: ConversationView) {
    this.replace({ view, focusCallId: view === 'chat' ? undefined : this.value.focusCallId })
    if (this.trajectory.wantsTrajectory(view)) void this.trajectory.ensureTrajectory()
  }

  inspectCall(callId: string) {
    this.replace({ focusCallId: callId })
    void this.trajectory.ensureTrajectory()
  }

  clearInspectCall() {
    if (this.value.focusCallId == null) return
    this.replace({ focusCallId: undefined })
  }

  applyRoute(route: AppRoute) {
    return this.navigation.applyRoute(route)
  }

  ensureSessionThread() {
    return this.navigation.ensureSessionThread()
  }

  onSocketReconnect() {
    resetAgentStateRevisions()
    this.navigation.onSocketReconnect()
  }

  ingest(agentId: string, rawEvent: SessionEvent) {
    this.realtime.ingest(agentId, rawEvent)
  }

  upsertApproval(item: ApprovalItem) {
    this.mutations.upsertApproval(item)
  }

  removeApproval(id: string) {
    this.mutations.removeApproval(id)
  }

  resolveApproval(id: string) {
    this.mutations.removeApproval(id)
  }

  markAgentReviewed(agentId: string, opts?: { includeError?: boolean }) {
    const id = typeof agentId === 'string' ? agentId.trim() : ''
    if (!id) return
    if (this.reviewDwellAgentId === id) this.clearReviewDwell()
    markAgentReviewed(id, opts)
  }

  async refreshSessions(opts?: { refresh?: boolean }) {
    await this.mutations.refreshSessions(opts)
  }

  refreshApprovals() {
    return this.mutations.refreshApprovals()
  }

  setApprovalMode(mode: ApprovalMode) {
    return this.mutations.setApprovalMode(mode)
  }

  newSession(opts: { projectPath?: string; createProject?: boolean } = {}) {
    return this.mutations.newSession(opts)
  }

  ensureSession() {
    return this.mutations.ensureSession()
  }

  load(agentId: string, options: { view?: ConversationView; wait?: boolean } = {}) {
    return this.threadLoader.load(agentId, options)
  }

  loadOlder(): Promise<boolean> {
    return this.navigation.loadOlder()
  }

  ensureTrajectory() {
    return this.trajectory.ensureTrajectory()
  }

  releaseTrajectory() {
    this.trajectory.releaseTrajectory()
  }

  refreshTrajectoryIndex() {
    return this.trajectory.refreshTrajectoryIndex()
  }

  loadOlderTrajectory(): Promise<boolean> {
    return this.trajectory.loadOlderTrajectory()
  }

  fetchEventDetail(seq: number): Promise<SessionEvent | null> {
    return this.trajectory.fetchEventDetail(seq)
  }

  fetchUsageTrend(): Promise<UsageTrend> {
    return this.trajectory.fetchUsageTrend()
  }

  fetchEventRequest(seq: number): Promise<{ messages: DerivedMessage[]; toolsTokens: number }> {
    return this.trajectory.fetchEventRequest(seq)
  }

  setProjectMeta(project?: SessionProjectSummary) {
    this.mutations.setProjectMeta(project)
  }

  forkCurrent(opts?: { upToSeq?: number }) {
    return this.mutations.forkCurrent(opts)
  }

  setSessionPinned(id: string, pinned: boolean) {
    return this.mutations.setSessionPinned(id, pinned)
  }

  setSessionTitle(id: string, title: string) {
    return this.mutations.setSessionTitle(id, title)
  }

  patchInspector(id: string, inspector: SessionInspectorBind) {
    return this.mutations.patchInspector(id, inspector)
  }

  deleteSession(id: string) {
    return this.mutations.deleteSession(id)
  }

  send(
    text: string,
    kind: InboxKind = 'wake',
    extraTools: string[] = [],
    images: Array<{ name: string; mime: string; url: string }> = [],
  ) {
    return this.messaging.send(text, kind, extraTools, images)
  }

  steer(
    text: string,
    extraTools: string[] = [],
    images: Array<{ name: string; mime: string; url: string }> = [],
  ) {
    return this.messaging.steer(text, extraTools, images)
  }

  setInbox(inbox: InboxQueueItem[], agentId?: string) {
    this.messaging.setInbox(inbox, agentId)
  }

  dropInboxItem(itemId: string) {
    return this.messaging.dropInboxItem(itemId)
  }

  patchInboxItem(itemId: string, text: string) {
    return this.messaging.patchInboxItem(itemId, text)
  }

  refreshInbox(agentId = this.value.agentId) {
    return this.messaging.refreshInbox(agentId)
  }

  cancel() {
    return this.messaging.cancel()
  }

  controlGoal(action: 'pause' | 'resume' | 'clear') {
    return this.messaging.controlGoal(action)
  }

  flushInbox() {
    return this.messaging.flushInbox()
  }

  steerInbox(itemId?: string) {
    return this.messaging.steerInbox(itemId)
  }

  decideApproval(id: string, allow: boolean, opts?: { scope?: ApprovalScope; pattern?: string }) {
    return this.mutations.decideApproval(id, allow, opts)
  }
}
