import { resetAgentStatuses, setAgentStatuses } from '@biu/web-client/agent-status'
import { onAppEvent } from '@biu/web-client/app-events'
import { BoundedMap, registerWorkspaceCache } from '@biu/web-client/cache'
import { Service, type Context } from 'cordis'
import type { SessionInspectorBind } from '@biu/types/session'
import {
  AGENT_REVIEWED_AT_STORAGE_KEY,
  REVIEW_DWELL_MS,
  agentStatesEqual,
  buildAgentStatusMap,
  deriveAgentStatesRecord,
  filterUnreviewedAgents,
  hydrateActivityFromSessions,
  isAgentReviewSuppressed,
  readAgentReviewedAt,
  writeAgentReviewedAt,
} from '../agent-activity-state.ts'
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
  pendingInspectorPatch,
  type ApprovalItem,
  type ApprovalMode,
  type ApprovalScope,
  type ConversationView,
  type InboxKind,
  type InboxQueueItem,
  type SessionCacheEntry,
  type SessionViewState,
  type UsageTrend,
} from '../session-state-helpers.ts'
import { SessionRealtimeController, bindSessionFsdbRefresh } from '../session-ws-sync.ts'
import { resetAgentBusyMap, syncAgentBusyMap } from '../agent-busy-store.ts'
import { SessionMessagingController } from './messaging-controller.ts'
import { SessionMutationsController } from './session-mutations.ts'
import { SessionThreadLoader } from './thread-loader.ts'
import { SessionNavigationController } from './thread-navigation.ts'
import { SessionTrajectoryController } from './trajectory-controller.ts'

ensureSessionViewLocales()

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
  private pendingTurnEndTs = new Map<string, number>()
  private refreshingSessionsDepth = 0
  private disposed = false
  private lastSyncedStatusInputs: {
    busyAgents: SessionViewState['busyAgents']
    waitingAgents: SessionViewState['waitingAgents']
    errorAgents: SessionViewState['errorAgents']
    reviewAgents: SessionViewState['reviewAgents']
    sessions: SessionViewState['sessions']
  } | null = null

  private get busyHoldUntil() {
    return this.realtime.busyHoldUntil
  }

  private set busyHoldUntil(value: number) {
    this.realtime.busyHoldUntil = value
  }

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
      busyFlagsFor: (agentId) => this.realtime.busyFlagsFor(agentId),
      reconcileBusyFromDetail: (agentId, body, events) =>
        this.realtime.reconcileBusyFromDetail(agentId, body, events),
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
      clearBusyHold: () => this.realtime.clearBusyHold(),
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
        this.mutations.dropAgentWaiting(agentId)
      },
    })

    this.mutations = new SessionMutationsController({
      ...stateHost,
      forgetStaleListBusy: (sessions) => this.realtime.forgetStaleListBusy(sessions),
      syncBusyFromSessions: (sessions) => this.realtime.syncBusyFromSessions(sessions),
      leaveMissingSession: (agentId) => this.navigation.leaveMissingSession(agentId),
      load: (agentId, options) => this.threadLoader.load(agentId, options),
      dropCache: (agentId) => this.threadLoader.dropCache(agentId),
      bumpLoadGen: () => this.threadLoader.bumpLoadGen(),
    })

    this.messaging = new SessionMessagingController({
      ...stateHost,
      liveView: this,
      flushChunkFrame: () => this.realtime.flushChunkFrame(),
      markBusyHold: () => this.realtime.markBusyHold(),
      markLocalRun: (agentId) => this.realtime.markLocalRun(agentId),
      markLocalIdle: (agentId) => this.realtime.markLocalIdle(agentId),
      paintOutgoingUser: (agentId, content, pics) =>
        this.realtime.paintOutgoingUser(agentId, content, pics),
      setAgentStatus: (status, step, agentId) => this.setAgentStatus(status, step, agentId),
      ensureSession: () => this.mutations.ensureSession(),
      load: (agentId, options) => this.threadLoader.load(agentId, options),
    })

    const start = () => {
      void this.refreshSessions()
      void this.refreshApprovals()
    }
    // 官网未登录时这两个接口都会 401。等进入工作台再拉。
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

    syncAgentBusyMap(this.value.busyAgents, this)
    this.syncAgentStatusStore()

    this.ctx.effect(() => () => {
      this.disposed = true
      this.clearReviewDwell()
      this.realtime.dispose()
      resetAgentBusyMap(this)
      resetAgentStatuses(this)
    })

    const unregisterCache = registerWorkspaceCache('web-session-view-service', () => {
      this.clearReviewDwell()
      this.pendingTurnEndTs.clear()
      this.threadLoader.resetWorkspace()
      this.realtime.resetWorkspace()
      this.mutations.resetWorkspace()
      this.trajectory.bumpGen()
      this.value = {
        ...this.value,
        agentId: null,
        sessions: [],
        approvals: [],
        busyAgents: {},
        waitingAgents: {},
        errorAgents: {},
        reviewAgents: {},
        agentStates: {},
        pending: false,
        agentStatus: 'idle',
        inbox: [],
        project: undefined,
        error: undefined,
        ...emptyThreadResetPatch(),
        ...pendingInspectorPatch(),
      }
      this.lastSyncedStatusInputs = null
      resetAgentBusyMap(this)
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
        if (event.key !== null && event.key !== AGENT_REVIEWED_AT_STORAGE_KEY) return
        this.reconcileReviewedAgents()
      }
      window.addEventListener('storage', onStorage)
      this.ctx.effect(() => () => window.removeEventListener('storage', onStorage))
    }

    this.ctx.inject(['snapshot' as never], (inner) => {
      const snap = inner.get('snapshot' as never) as
        | { onMessage?: (type: string, handler: (payload: unknown) => void) => () => void }
        | undefined
      if (typeof snap?.onMessage !== 'function') return
      const offApproval = snap.onMessage('approval', (payload) => this.handleApprovalRequestPayload(payload))
      const offApprovalReq = snap.onMessage('approval/request', (payload) =>
        this.handleApprovalRequestPayload(payload),
      )
      const offApprovalResolved = snap.onMessage('approval/resolved', (payload) =>
        this.handleApprovalResolvedPayload(payload),
      )
      const offAgentApprovals = snap.onMessage('agent/approvals', (payload) =>
        this.handleAgentApprovalsPayload(payload),
      )
      return () => {
        offApproval()
        offApprovalReq()
        offApprovalResolved()
        offAgentApprovals()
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

  private reviewMapsEqual(a: Record<string, number>, b: Record<string, number>): boolean {
    if (a === b) return true
    const keysA = Object.keys(a)
    const keysB = Object.keys(b)
    if (keysA.length !== keysB.length) return false
    for (const key of keysA) {
      if (a[key] !== b[key]) return false
    }
    return true
  }

  private reconcileReviewedAgents() {
    if (this.disposed) return
    const state = this.value
    const filteredReviews = filterUnreviewedAgents(state.reviewAgents, readAgentReviewedAt)
    let nextErrors = state.errorAgents
    let errorsChanged = false
    for (const id of Object.keys(state.errorAgents)) {
      const endedAt = state.sessions.find((s) => s.id === id)?.lastTurnEndedAt
      if (
        typeof endedAt === 'number' &&
        endedAt > 0 &&
        isAgentReviewSuppressed(id, endedAt, readAgentReviewedAt(id))
      ) {
        if (!errorsChanged) {
          nextErrors = { ...state.errorAgents }
          errorsChanged = true
        }
        delete nextErrors[id]
      }
    }
    const patch: Partial<SessionViewState> = {}
    if (filteredReviews !== state.reviewAgents) patch.reviewAgents = filteredReviews
    if (errorsChanged) patch.errorAgents = nextErrors
    if (Object.keys(patch).length > 0) {
      this.replace(patch)
    }
  }

  private scheduleReviewDwell(agentId: string) {
    const id = typeof agentId === 'string' ? agentId.trim() : ''
    if (!id || this.disposed) return
    const pendingReviewTs = this.value.reviewAgents[id]
    if (
      typeof pendingReviewTs === 'number' &&
      isAgentReviewSuppressed(id, pendingReviewTs, readAgentReviewedAt(id))
    ) {
      this.reconcileReviewedAgents()
    }
    if (!this.isDocumentVisible()) {
      this.clearReviewDwell()
      return
    }
    // Auto-clear dwell applies ONLY to `'review'` — NEVER auto-clear `'error'` after 500ms without user interaction.
    if (!this.value.reviewAgents[id] || this.value.errorAgents[id]) {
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
      if (!this.value.reviewAgents[pendingId] || this.value.errorAgents[pendingId]) return
      this.markAgentReviewed(pendingId, { includeError: false })
    }, REVIEW_DWELL_MS)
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
    const agentId = typeof item.agentId === 'string' && item.agentId.trim() ? item.agentId.trim() : undefined
    const count = typeof item.count === 'number' && Number.isFinite(item.count) ? item.count : undefined
    if (id) {
      this.resolveApproval(id, {
        ...(agentId ? { agentId } : {}),
        ...(count !== undefined ? { count } : {}),
      })
      return
    }
    if (agentId && count !== undefined) {
      this.setAgentWaitingApprovals(agentId, count)
    }
  }

  private handleAgentApprovalsPayload(payload: unknown) {
    if (!payload || typeof payload !== 'object') return
    const item = payload as { agentId?: unknown; count?: unknown }
    if (typeof item.agentId !== 'string' || !item.agentId.trim()) return
    if (typeof item.count !== 'number' || !Number.isFinite(item.count)) return
    this.setAgentWaitingApprovals(item.agentId, item.count)
  }

  private syncAgentStatusStore() {
    const state = this.value
    const prev = this.lastSyncedStatusInputs
    if (
      prev &&
      prev.busyAgents === state.busyAgents &&
      prev.waitingAgents === state.waitingAgents &&
      prev.errorAgents === state.errorAgents &&
      prev.reviewAgents === state.reviewAgents &&
      prev.sessions === state.sessions
    ) {
      return
    }
    this.lastSyncedStatusInputs = {
      busyAgents: state.busyAgents,
      waitingAgents: state.waitingAgents,
      errorAgents: state.errorAgents,
      reviewAgents: state.reviewAgents,
      sessions: state.sessions,
    }
    setAgentStatuses(
      buildAgentStatusMap({
        busyAgents: state.busyAgents,
        waitingAgents: state.waitingAgents,
        errorAgents: state.errorAgents,
        reviewAgents: state.reviewAgents,
        sessions: state.sessions,
      }),
      this,
    )
  }

  private buildNodes(events: SessionEvent[]) {
    return reuseStableNodes(this.value.nodes, projectNodes(events))
  }

  private notifyListeners() {
    syncAgentBusyMap(this.value.busyAgents, this)
    this.syncAgentStatusStore()
    for (const fn of [...this.listeners]) {
      try {
        fn()
      } catch {
        /* isolate subscriber errors */
      }
    }
  }

  private replace(patch: Partial<SessionViewState>) {
    const prev = this.value
    let normalizedPatch = patch
    if (this.refreshingSessionsDepth > 0 && patch.sessions) {
      const hydrated = hydrateActivityFromSessions({
        sessions: patch.sessions,
        activeAgentId: patch.agentId !== undefined ? patch.agentId : prev.agentId,
        busyAgents: patch.busyAgents ?? prev.busyAgents,
        errorAgents: patch.errorAgents ?? prev.errorAgents,
        reviewAgents: patch.reviewAgents ?? prev.reviewAgents,
        getReviewedAt: readAgentReviewedAt,
      })
      if (hydrated.errorAgents || hydrated.reviewAgents) {
        normalizedPatch = {
          ...normalizedPatch,
          ...(hydrated.errorAgents ? { errorAgents: hydrated.errorAgents } : {}),
          ...(hydrated.reviewAgents ? { reviewAgents: hydrated.reviewAgents } : {}),
        }
      }
    }
    if (normalizedPatch.reviewAgents) {
      let candidate = normalizedPatch.reviewAgents
      if (this.pendingTurnEndTs.size > 0) {
        let cloned: Record<string, number> | null = null
        for (const [id, eventTs] of this.pendingTurnEndTs) {
          if (candidate[id] !== undefined && candidate[id] !== prev.reviewAgents[id]) {
            if (!cloned) cloned = { ...candidate }
            cloned[id] = eventTs
          }
        }
        if (cloned) candidate = cloned
      }
      const filtered = filterUnreviewedAgents(candidate, readAgentReviewedAt)
      const resolvedReviewAgents = this.reviewMapsEqual(prev.reviewAgents, filtered)
        ? prev.reviewAgents
        : filtered
      if (resolvedReviewAgents !== normalizedPatch.reviewAgents) {
        normalizedPatch = { ...normalizedPatch, reviewAgents: resolvedReviewAgents }
      }
    }
    let next: SessionViewState = { ...prev, ...normalizedPatch }
    if (
      next.busyAgents !== prev.busyAgents ||
      next.waitingAgents !== prev.waitingAgents ||
      next.errorAgents !== prev.errorAgents ||
      next.reviewAgents !== prev.reviewAgents
    ) {
      const derived = deriveAgentStatesRecord(next)
      if (!agentStatesEqual(prev.agentStates, derived)) {
        next = { ...next, agentStates: derived }
      }
    }
    this.value = next
    if (prev.agentId !== next.agentId) {
      if (next.agentId) this.scheduleReviewDwell(next.agentId)
      else this.clearReviewDwell()
    } else if (next.agentId && next.reviewAgents[next.agentId] && !prev.reviewAgents[next.agentId]) {
      this.scheduleReviewDwell(next.agentId)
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
    this.realtime.clearLocallyIdle()
    this.navigation.onSocketReconnect()
  }

  ingest(agentId: string, rawEvent: SessionEvent) {
    const hasTurnEndTs =
      rawEvent &&
      typeof rawEvent === 'object' &&
      rawEvent.type === 'turn/end' &&
      typeof rawEvent.ts === 'number' &&
      Number.isFinite(rawEvent.ts) &&
      rawEvent.ts > 0
    if (hasTurnEndTs) {
      this.pendingTurnEndTs.set(agentId, rawEvent.ts)
    }
    try {
      this.realtime.ingest(agentId, rawEvent)
    } finally {
      if (hasTurnEndTs) {
        this.pendingTurnEndTs.delete(agentId)
      }
    }
  }

  setAgentStatus(
    status: 'idle' | 'running',
    step?: number,
    agentId?: string,
    opts?: { version?: number },
  ) {
    this.realtime.setAgentStatus(status, step, agentId, opts)
  }

  upsertApproval(item: ApprovalItem) {
    this.mutations.upsertApproval(item)
  }

  removeApproval(id: string) {
    this.mutations.removeApproval(id)
  }

  resolveApproval(id: string, opts?: { agentId?: string; count?: number }) {
    this.mutations.removeApproval(id, opts)
  }

  setAgentWaitingApprovals(agentId: string, count: number) {
    this.mutations.setAgentWaitingApprovals(agentId, count)
  }

  markAgentReviewed(agentId: string, opts?: { includeError?: boolean }) {
    const id = typeof agentId === 'string' ? agentId.trim() : ''
    if (!id) return
    const includeError = opts?.includeError !== false
    if (this.reviewDwellAgentId === id) this.clearReviewDwell()
    const currentReviewTs = this.value.reviewAgents[id] ?? 0
    const sessionEndedAt = this.value.sessions.find((item) => item.id === id)?.lastTurnEndedAt ?? 0
    writeAgentReviewedAt(id, Math.max(Date.now(), currentReviewTs, sessionEndedAt))
    const state = this.value
    const hasReview = Boolean(state.reviewAgents[id])
    const hasError = includeError && Boolean(state.errorAgents[id])
    if (!hasReview && !hasError) return
    const patch: Partial<SessionViewState> = {}
    if (hasReview) {
      const reviewAgents = { ...state.reviewAgents }
      delete reviewAgents[id]
      patch.reviewAgents = reviewAgents
    }
    if (hasError) {
      const errorAgents = { ...state.errorAgents }
      delete errorAgents[id]
      patch.errorAgents = errorAgents
    }
    this.replace(patch)
  }

  async refreshSessions(opts?: { refresh?: boolean }) {
    this.refreshingSessionsDepth += 1
    try {
      await this.mutations.refreshSessions(opts)
    } finally {
      this.refreshingSessionsDepth -= 1
    }
  }

  patchSessionRuntimeOptimistic(
    agentId: string,
    runtime: import('@biu/types/session').SessionRuntime,
    acp?: import('@biu/types/session').SessionAcpConfig | null,
  ) {
    this.mutations.patchSessionRuntimeOptimistic(agentId, runtime, acp)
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

  setProjectMeta(project?: { name: string; path?: string; boundAt: number }) {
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
