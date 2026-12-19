import { onAppEvent } from '@biu/web-client/app-events'
import { BoundedMap, registerWorkspaceCache } from '@biu/web-client/cache'
import { Service, type Context } from 'cordis'
import type { SessionInspectorBind } from '@biu/types/session'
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
  computeAgentStatusMap,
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
import {
  resetAgentBusyMap,
  resetAgentStatusMap,
  syncAgentBusyMap,
  syncAgentStatusMap,
  type AgentRingStatus,
} from '../agent-busy-store.ts'
import { SessionMessagingController } from './messaging-controller.ts'
import { SessionMutationsController } from './session-mutations.ts'
import { SessionThreadLoader } from './thread-loader.ts'
import { SessionNavigationController } from './thread-navigation.ts'
import { SessionTrajectoryController } from './trajectory-controller.ts'

ensureSessionViewLocales()

export class SessionViewService extends Service {
  private value: SessionViewState = EMPTY_SESSION_VIEW_STATE
  private listeners = new Set<() => void>()
  private statusDeps: {
    busyAgents: SessionViewState['busyAgents']
    approvals: SessionViewState['approvals']
    unreadAgents: SessionViewState['unreadAgents']
    errorAgents: SessionViewState['errorAgents']
  } | null = null
  private lastStatusMap: Record<string, AgentRingStatus> = {}
  /** 切会话瞬时缓存：避免每次都等网络才卸掉旧 Chat DOM */
  private cache = new BoundedMap<string, SessionCacheEntry>(SESSION_CACHE_MAX)
  private readonly realtime: SessionRealtimeController
  private readonly trajectory: SessionTrajectoryController
  private readonly threadLoader: SessionThreadLoader
  private readonly navigation: SessionNavigationController
  private readonly mutations: SessionMutationsController
  private readonly messaging: SessionMessagingController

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
      wantsTrajectory: (view) => this.trajectory.wantsTrajectory(view),
      ensureTrajectory: () => this.trajectory.ensureTrajectory(),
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
    this.syncStatusMap()

    this.ctx.effect(() => () => {
      this.realtime.dispose()
      resetAgentBusyMap(this)
      resetAgentStatusMap(this)
    })

    const unregisterCache = registerWorkspaceCache('web-session-view-service', () => {
      this.threadLoader.resetWorkspace()
      this.realtime.resetWorkspace()
      this.trajectory.bumpGen()
      this.statusDeps = null
      this.lastStatusMap = {}
      this.value = { ...this.value, unreadAgents: {}, errorAgents: {} }
      resetAgentBusyMap(this)
      resetAgentStatusMap(this)
    })
    this.ctx.effect(() => unregisterCache)

    const offLibrary = bindSessionFsdbRefresh(() => {
      if (typeof window !== 'undefined' && !hasAccountToken()) return
      this.realtime.scheduleRefreshSessions({ refresh: true })
    })
    this.ctx.effect(() => offLibrary)
  }

  private buildNodes(events: SessionEvent[]) {
    return reuseStableNodes(this.value.nodes, projectNodes(events))
  }

  private syncStatusMap() {
    const v = this.value
    const d = this.statusDeps
    if (
      d &&
      d.busyAgents === v.busyAgents &&
      d.approvals === v.approvals &&
      d.unreadAgents === v.unreadAgents &&
      d.errorAgents === v.errorAgents
    ) {
      return
    }
    this.statusDeps = {
      busyAgents: v.busyAgents,
      approvals: v.approvals,
      unreadAgents: v.unreadAgents,
      errorAgents: v.errorAgents,
    }
    this.lastStatusMap = computeAgentStatusMap(v)
    syncAgentStatusMap(this.lastStatusMap, this)
  }

  private notifyListeners() {
    syncAgentBusyMap(this.value.busyAgents, this)
    this.syncStatusMap()
    for (const fn of [...this.listeners]) {
      try {
        fn()
      } catch {
        /* isolate subscriber errors */
      }
    }
  }

  private replace(patch: Partial<SessionViewState>) {
    this.value = { ...this.value, ...patch }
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
    this.navigation.onSocketReconnect()
  }

  ingest(agentId: string, rawEvent: SessionEvent) {
    this.realtime.ingest(agentId, rawEvent)
  }

  setAgentStatus(status: 'idle' | 'running', step?: number, agentId?: string) {
    this.realtime.setAgentStatus(status, step, agentId)
  }

  upsertApproval(item: ApprovalItem) {
    this.mutations.upsertApproval(item)
  }

  removeApproval(id: string) {
    this.mutations.removeApproval(id)
  }

  refreshSessions(opts?: { refresh?: boolean }) {
    return this.mutations.refreshSessions(opts)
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
