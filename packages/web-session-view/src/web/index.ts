import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { BoundedMap, registerWorkspaceCache } from '@biu/web-client/cache'
import { t } from '@biu/public-i18n'
import { useSyncExternalStore } from 'react'
import { Service, type Context } from 'cordis'
import { mergeInspectorBind, type SessionInspectorBind, type SessionGoal } from '@biu/types/session'
import { captureLiveUiContext } from './live-ui-context.ts'
import { SESSION_VIEW_I18N_NS, ensureSessionViewLocales } from './locales/index.ts'

ensureSessionViewLocales()
import {
  compactSessionEvents,
  projectNodes,
  reuseStableNodes,
  type DerivedMessage,
  type SessionEvent,
} from './session-project.ts'
import type { AppRoute } from './session-route.ts'
import { mostRecentSessionId } from './session-groups.ts'
import { markSidebarMascotFresh } from './session-mascot-fresh.ts'
import {
  getSessionTurns,
  getSessionsList,
  hasAccountToken,
  invalidateSessionTurnsCache,
  resetSessionsListGet as resetRawSessionsListGet,
  SESSION_LOAD_TURNS,
} from './sessions-list.ts'
import {
  deleteSessionApi,
  fetchApprovalsApi,
  fetchOlderSessionEventsApi,
  fetchSessionEventDetailApi,
  fetchSessionEventRequestApi,
  fetchSessionInboxApi,
  fetchSessionTrajectoryApi,
  fetchSessionUsageTrendApi,
  invalidateSessionInboxCache,
  patchSessionConfigApi,
  postApprovalDecisionApi,
  postApprovalModeApi,
  postCancelSessionApi,
  postControlGoalApi,
  postCreateSessionApi,
  postDropInboxItemApi,
  postFlushInboxApi,
  postForkSessionApi,
  postPatchInboxItemApi,
  postPinSessionApi,
  postSessionMessageApi,
} from './session-http-api.ts'
import {
  EMPTY_SESSION_VIEW_STATE,
  SESSION_CACHE_MAX,
  SESSION_TAIL_TURNS,
  TRAJECTORY_TAIL_TURNS,
  emptyThreadResetPatch,
  isSameProjectMeta,
  latestPersistedSessionSeq,
  mergeIncrementalSessionEvents,
  pendingInspectorPatch,
  reconcileInboxWithLocals,
  sessionsEqual,
  type ApprovalItem,
  type ApprovalMode,
  type ConversationView,
  type InboxQueueItem,
  type SessionCacheEntry,
  type SessionListItem,
  type SessionPayload,
  type SessionViewState,
  type UsageTrend,
} from './session-state-helpers.ts'
import { SessionRealtimeController, bindSessionFsdbRefresh } from './session-ws-sync.ts'

export type { AppRoute, RouteView, InspectorCenterKind, WorkbenchContentRoute } from './session-route.ts'
export {
  parseAppPath,
  isKnownAppPath,
  isWorkbenchAppPath,
  workbenchAppPath,
  sessionWorkbenchPath,
  parseDbPathToWorkbenchContent,
  buildDbPathFromWorkbenchContent,
  isSessionAppPath,
  sessionAppPath,
  isChannelAppPath,
  channelAppPath,
  buildAppPath,
  routeFromState,
  parseDatabaseRest,
  isLegacyDatabasePath,
  encodeCollectionSeg,
  decodeCollectionSeg,
} from './session-route.ts'
export {
  compactSessionEvents,
  projectNodes,
  reuseStableNodes,
  formatTokens,
  formatTrajectoryUsage,
  sumTrajectoryRowUsage,
  sumUsageParts,
  type ChatNode,
  type ChatAssistantPart,
  type ChatThinkPart,
  type ChatReplyPart,
  type ChatStepStat,
  type ChatToolPart,
  type DerivedMessage,
  type SessionEvent,
  type TrajectoryRow,
  type TrajectoryUsage,
} from './session-project.ts'
export {
  UNGROUPED_PROJECT_KEY,
  mostRecentSessionId,
  buildSidebarSections,
  compareSessionRows,
  sessionActivityAt,
  folderNameFromPath,
  type SessionSidebarGroup,
  type SidebarGroupKind,
  type SidebarSection,
  type SidebarSectionKind,
} from './session-groups.ts'
export { useSidebarCollapseStore } from './sidebar-collapse-store.ts'
export {
  useSidebarPersistStore,
  getSidebarPersist,
  setSidebarPersist,
  useSidebarPersistedState,
  SIDEBAR_PERSIST,
} from './sidebar-persist.ts'
export {
  subscribeChatOutline,
  getChatOutlineOpen,
  setChatOutlineOpen,
  getChatOutlineFilter,
  setChatOutlineFilter,
  deriveChatOutline,
  requestChatOutlineGo,
  nodeIdFromOutlineEvent,
  type ChatOutlineFilter,
  type ChatOutlineItem,
} from './chat-outline.ts'
export {
  SIDEBAR_MASCOT_INTRO_MS,
  markSidebarMascotFresh,
  remainingSidebarMascotIntroMs,
  clearSidebarMascotFresh,
} from './session-mascot-fresh.ts'
export { SESSION_LOAD_TURNS }
export function resetSessionsListGet() {
  resetRawSessionsListGet()
  invalidateSessionInboxCache()
}
export {
  SESSION_TAIL_TURNS,
  TRAJECTORY_TAIL_TURNS,
  BUSY_HOLD_MS,
  turnInProgress,
  hydrateSessionDeltaEvent,
  applySessionEvent,
  type ApprovalItem,
  type SessionListItem,
  type ConversationView,
  type ApprovalMode,
  type InboxQueueItem,
  type UsageTrendPoint,
  type UsageTrend,
  type SessionViewState,
} from './session-state-helpers.ts'

export class SessionViewService extends Service {
  private value: SessionViewState = EMPTY_SESSION_VIEW_STATE
  private listeners = new Set<() => void>()
  /** 切会话瞬时缓存：避免每次都等网络才卸掉旧 Chat DOM */
  private cache = new BoundedMap<string, SessionCacheEntry>(SESSION_CACHE_MAX)
  /** 已通过 GET /api/agents/:id 完成首轮拉取的会话（含 0 轮空会话），避免 nodes=[] 时重复触发 load + inbox 轮询 */
  private hydratedThreads = new Set<string>()
  /** 当前正在拉取正文的会话 Promise，供并发 ensureSessionThread / applyRoute 复用同一飞中请求 */
  private inflightRevalidate = new Map<string, Promise<void>>()
  private loadGen = 0
  /** 右侧检查器或 debug 路由要实时轨迹：与 ConversationView 解耦 */
  private trajectoryLive = false
  private trajGen = 0
  private trajFetchSessionId: string | null = null
  private trajInflight: Promise<void> | null = null
  private inspectorPatchChain = new Map<string, Promise<void>>()
  private readonly realtime: SessionRealtimeController

  private get busyHoldUntil() {
    return this.realtime.busyHoldUntil
  }

  private set busyHoldUntil(value: number) {
    this.realtime.busyHoldUntil = value
  }

  constructor(ctx: Context) {
    super(ctx, 'sessionView')
    this.realtime = new SessionRealtimeController({
      getState: () => this.value,
      setStateSilent: (next) => {
        this.value = next
      },
      replace: (patch) => this.replace(patch),
      notifyListeners: () => this.notifyListeners(),
      buildNodes: (events) => this.buildNodes(events),
      stashCurrent: () => this.stashCurrent(),
      wantsTrajectory: () => this.wantsTrajectory(),
      refreshTrajectoryIndex: () => this.refreshTrajectoryIndex(),
      refreshSessions: (opts) => this.refreshSessions(opts),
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

    this.ctx.effect(() => () => {
      this.realtime.dispose()
    })

    const unregisterCache = registerWorkspaceCache('web-session-view-service', () => {
      this.cache.clear()
      this.hydratedThreads.clear()
      this.inflightRevalidate.clear()
      this.realtime.resetWorkspace()
      this.loadGen += 1
      this.trajGen += 1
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

  private notifyListeners() {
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
    if (this.wantsTrajectory(view)) void this.ensureTrajectory()
  }

  private wantsTrajectory(view: ConversationView = this.value.view) {
    return this.trajectoryLive || view === 'debug'
  }

  inspectCall(callId: string) {
    this.replace({ focusCallId: callId })
    void this.ensureTrajectory()
  }

  clearInspectCall() {
    if (this.value.focusCallId == null) return
    this.replace({ focusCallId: undefined })
  }

  /** URL → 状态：只由路由层调用，不回写 URL。
   * 只有 `/agents/:id` 才换成主 Session。搜索把页面/其它记录开到左侧、进数据模块，都不改全局会话。
   * 聊天首页冷启动拉最近一条；数据页只绑 sessionId，不拉 turns，等悬浮窗打开再补正文。 */
  async applyRoute(route: AppRoute) {
    if (route.kind === 'auth') return
    if (route.kind === 'session') {
      if (this.value.sessionId !== route.sessionId) {
        try {
          await this.load(route.sessionId, { view: route.view })
        } catch (error) {
          this.replace({
            error: String(error),
            sessionId: null,
            ...emptyThreadResetPatch(),
          })
          throw error
        }
      } else if (!this.value.nodes.length && !this.hydratedThreads.has(route.sessionId)) {
        await this.ensureSessionThread()
      } else if (this.value.view !== route.view) {
        this.replace({
          view: route.view,
          focusCallId: route.view === 'chat' ? undefined : this.value.focusCallId,
        })
      }
      if (this.wantsTrajectory(route.view)) void this.ensureTrajectory()
      return
    }
    if (route.kind === 'home' || route.kind === 'workbench') {
      if (!this.value.sessionId) await this.loadMostRecentSession()
      else await this.ensureSessionThread()
      return
    }
    if (!this.value.sessionId) await this.bindMostRecentSession()
  }

  private async bindMostRecentSession(skipId?: string) {
    if (!this.value.sessions.length) await this.refreshSessions()
    const latest = mostRecentSessionId(this.value.sessions.filter((item) => item.id !== skipId))
    if (!latest || this.value.sessionId === latest) return
    this.hydratedThreads.delete(latest)
    const listedProject = this.value.sessions.find((item) => item.id === latest)?.project
    this.replace({
      sessionId: latest,
      project: listedProject,
      error: undefined,
      ...emptyThreadResetPatch(),
    })
  }

  private async loadMostRecentSession(skipId?: string) {
    if (!this.value.sessions.length) await this.refreshSessions()
    const latest = mostRecentSessionId(this.value.sessions.filter((item) => item.id !== skipId))
    if (!latest) return
    if (
      this.value.sessionId === latest &&
      (this.value.nodes.length || this.hydratedThreads.has(latest))
    ) {
      return
    }
    const inflight = this.value.sessionId === latest ? this.inflightRevalidate.get(latest) : undefined
    if (inflight) {
      await inflight
      return
    }
    await this.load(latest, { view: 'chat' })
  }

  /** 悬浮窗 / 发消息前补齐当前会话正文。数据页冷启动只绑了 id。 */
  async ensureSessionThread() {
    if (!this.value.sessionId) {
      await this.loadMostRecentSession()
      return
    }
    const sessionId = this.value.sessionId
    if (this.value.nodes.length || this.hydratedThreads.has(sessionId)) return
    const inflight = this.inflightRevalidate.get(sessionId)
    if (inflight) {
      await inflight
      return
    }
    await this.load(sessionId, { view: this.value.view || 'chat' })
  }

  /** 路由指向已删除/不存在的会话：不报 404，回首页并打开最近一条。 */
  private async leaveMissingSession(sessionId: string) {
    this.dropCache(sessionId)
    this.realtime.clearBusyHold()
    const busySessions = { ...this.value.busySessions }
    delete busySessions[sessionId]
    this.replace({
      error: undefined,
      sessionId: null,
      busySessions,
      pending: false,
      agentStatus: 'idle',
      ...emptyThreadResetPatch(),
      ...pendingInspectorPatch(),
    })
    if (typeof window !== 'undefined') {
      emitAppEvent('biu:session-missing', { sessionId })
    }
    await this.refreshSessions({ refresh: true })
    await this.loadMostRecentSession(sessionId)
  }

  onSocketReconnect() {
    invalidateSessionTurnsCache()
    invalidateSessionInboxCache()
    void this.refreshSessions({ refresh: true })
    if (!this.value.sessionId || this.value.switchingSession) return
    void this.revalidate(this.value.sessionId, this.value.view)
  }

  ingest(sessionId: string, rawEvent: SessionEvent) {
    this.realtime.ingest(sessionId, rawEvent)
  }

  setAgentStatus(status: 'idle' | 'running', step?: number, sessionId?: string) {
    this.realtime.setAgentStatus(status, step, sessionId)
  }

  upsertApproval(item: ApprovalItem) {
    const approvals = [...this.value.approvals.filter((row) => row.id !== item.id), item]
    this.replace({ approvals })
  }

  removeApproval(id: string) {
    this.replace({ approvals: this.value.approvals.filter((row) => row.id !== id) })
  }

  async refreshSessions(opts?: { refresh?: boolean }) {
    try {
      const fetched = await getSessionsList<SessionListItem>(opts)
      if (!fetched) return
      const next = this.realtime.forgetStaleListBusy(fetched)
      const busySessions = this.realtime.syncBusyFromSessions(next)
      const sessionsChanged = !sessionsEqual(this.value.sessions, next)
      if (!sessionsChanged && !busySessions) return
      const patch: Partial<SessionViewState> = {}
      const currentId = this.value.sessionId
      if (sessionsChanged) {
        patch.sessions = next
        const currentItem = currentId ? next.find((item) => item.id === currentId) : undefined
        if (currentItem?.project?.path && !this.value.project?.path) {
          patch.project = currentItem.project
        }
      }
      if (busySessions) {
        patch.busySessions = busySessions
        if (currentId) {
          const running = Boolean(busySessions[currentId])
          patch.agentStatus = running ? 'running' : 'idle'
          patch.pending = running
        }
      }
      this.replace(patch)
      if (sessionsChanged && currentId && !next.some((item) => item.id === currentId)) {
        await this.leaveMissingSession(currentId)
      }
    } catch {
      /* host 未就绪时忽略 */
    }
  }

  async refreshApprovals() {
    try {
      const got = await fetchApprovalsApi()
      if (!got) return
      const { approvalMode, approvals } = got
      if (
        this.value.approvalMode === approvalMode &&
        this.value.approvals.length === approvals.length &&
        this.value.approvals.every((item, index) => item.id === approvals[index]?.id)
      ) {
        return
      }
      this.replace({ approvalMode, approvals })
    } catch {
      /* host 未就绪时忽略 */
    }
  }

  async setApprovalMode(mode: ApprovalMode) {
    const approvalMode = await postApprovalModeApi(mode)
    this.replace({ approvalMode })
  }

  async newSession(opts: { projectPath?: string; createProject?: boolean } = {}) {
    const { id, project: boundProject } = await postCreateSessionApi(opts)
    markSidebarMascotFresh(id)
    // 先刷新列表再 load，确保 load() 读取到已绑定的 listedProject，避免 project=undefined 触发 projectView 回写把新会话清空进「未分组」。
    await this.refreshSessions({ refresh: true })
    if (boundProject?.path) {
      const listed = this.value.sessions.find((item) => item.id === id)
      if (listed && listed.project?.path !== boundProject.path) {
        this.replace({
          sessions: this.value.sessions.map((item) =>
            item.id === id ? { ...item, project: boundProject } : item,
          ),
        })
      }
    }
    await this.load(id, { view: 'chat' })
    if (boundProject?.path && this.value.sessionId === id && !this.value.project?.path) {
      this.setProjectMeta(boundProject)
    }
    return id
  }

  async ensureSession() {
    if (this.value.sessionId) return this.value.sessionId
    return this.newSession()
  }

  private inspectorFromPayload(body: SessionPayload) {
    return body.config?.inspector ?? body.inspector
  }

  private rememberSessionInspector(
    sessionId: string,
    inspector: SessionInspectorBind | undefined,
    goal?: SessionGoal,
  ) {
    const sessions = this.value.sessions.map((item) => (item.id === sessionId ? { ...item, inspector, goal } : item))
    return { sessionInspector: inspector, inspectorReady: true as const, sessions }
  }

  private swapToUncachedSession(
    sessionId: string,
    view: ConversationView,
    listedProject: SessionListItem['project'],
  ) {
    this.hydratedThreads.delete(sessionId)
    const hasPrevious = Boolean(this.value.sessionId && (this.value.nodes.length > 0 || this.value.events.length > 0))
    this.realtime.setHoldPreviousThread(hasPrevious)
    this.replace({
      sessionId,
      ...(hasPrevious ? {} : { events: [], nodes: [], hasMoreOlder: false, totalTurns: 0 }),
      trajectory: [],
      project: listedProject,
      view,
      focusCallId: view === 'chat' ? undefined : this.value.focusCallId,
      error: undefined,
      ...this.realtime.busyFlagsFor(sessionId),
      loadingOlder: false,
      trajectoryHasMore: false,
      trajectoryLoading: false,
      switchingSession: true,
      ...pendingInspectorPatch(),
    })
  }

  async load(sessionId: string, options: { view?: ConversationView; wait?: boolean } = {}) {
    this.realtime.flushChunkFrame()
    const view = options.view ?? this.value.view
    const wait = options.wait === true
    const switching = Boolean(this.value.sessionId && this.value.sessionId !== sessionId)
    if (switching) this.stashCurrent()

    const cached = this.cache.get(sessionId)
    const cacheReady = Boolean(cached && cached.nodes.length)
    const needSwap = this.value.sessionId !== sessionId
    const listedProject = this.value.sessions.find((item) => item.id === sessionId)?.project

    // 路由切换（含空会话 / 冷启动）：立刻换壳，网络只后台校对，绝不 await
    if (!wait) {
      if (cacheReady && cached) {
        this.touchCache(sessionId)
        this.loadGen += 1
        if (needSwap) this.trajGen += 1
        this.applyCached(sessionId, cached, view)
        if (this.wantsTrajectory(view)) void this.ensureTrajectory()
        void this.revalidate(sessionId, view)
        return
      }
      if (needSwap) {
        this.loadGen += 1
        this.trajGen += 1
        this.swapToUncachedSession(sessionId, view, listedProject)
        if (this.wantsTrajectory(view)) void this.ensureTrajectory()
        void this.revalidate(sessionId, view)
        return
      }
    }

    // wait：发送后等同会话刷新，必须等网络；切会话时也先换目标再 await
    this.loadGen += 1
    if (needSwap) {
      this.trajGen += 1
      if (cacheReady && cached) {
        this.touchCache(sessionId)
        this.applyCached(sessionId, cached, view)
      } else {
        this.swapToUncachedSession(sessionId, view, listedProject)
      }
    }
    await this.revalidate(sessionId, view)
    if (this.wantsTrajectory(view)) await this.ensureTrajectory()
  }

  private revalidate(sessionId: string, view: ConversationView): Promise<void> {
    const task = this.runRevalidate(sessionId, view).finally(() => {
      if (this.inflightRevalidate.get(sessionId) === task) {
        this.inflightRevalidate.delete(sessionId)
      }
    })
    this.inflightRevalidate.set(sessionId, task)
    return task
  }

  /** 静默拉取并套用；若当前会话已有已落盘事件则发 afterSeq 增量追赶，服务端返回全量时自动回退。 */
  private async runRevalidate(sessionId: string, view: ConversationView) {
    const gen = this.loadGen
    try {
      const canIncremental =
        this.value.sessionId === sessionId &&
        !this.value.switchingSession &&
        this.value.events.length > 0
      const afterSeq = canIncremental ? latestPersistedSessionSeq(this.value.events) : undefined
      let got: { status: number; body: SessionPayload } | null
      if (afterSeq != null) {
        const res = await apiFetch(`/api/agents/${sessionId}?turns=${SESSION_TAIL_TURNS}&afterSeq=${afterSeq}`)
        const parsed = (await res.json().catch(() => ({}))) as SessionPayload
        got = { status: res.status, body: parsed }
      } else {
        got = await getSessionTurns<SessionPayload>(sessionId)
      }
      if (gen !== this.loadGen || this.value.sessionId !== sessionId) return
      if (!got) return
      if (got.status !== 200) {
        if (got.status === 404) await this.leaveMissingSession(sessionId)
        return
      }
      const body = got.body
      if (gen !== this.loadGen || this.value.sessionId !== sessionId) return
      const wasHydrated = this.hydratedThreads.has(sessionId)
      this.hydratedThreads.add(sessionId)
      const rawEvents = Array.isArray(body.events) ? body.events : []
      const isIncremental =
        afterSeq != null &&
        (body.incremental === true ||
          body.afterSeq === afterSeq ||
          (rawEvents.length === 0 && (typeof body.totalEvents !== 'number' || body.totalEvents > 0)) ||
          (rawEvents.length > 0 && rawEvents[0]!.seq > afterSeq))

      if (isIncremental) {
        const deltaEvents = rawEvents.length ? compactSessionEvents(rawEvents) : []
        const events = deltaEvents.length
          ? mergeIncrementalSessionEvents(this.value.events, deltaEvents)
          : this.value.events
        const nodes = deltaEvents.length ? this.buildNodes(events) : this.value.nodes
        const hasMoreOlder = typeof body.hasMore === 'boolean' ? body.hasMore : this.value.hasMoreOlder
        const totalTurns = typeof body.totalTurns === 'number' ? body.totalTurns : this.value.totalTurns
        const project = body.project !== undefined ? body.project : this.value.project
        this.putCache(sessionId, {
          events,
          nodes,
          project,
          hasMoreOlder,
          totalTurns,
        })
        const busyPatch = this.realtime.reconcileBusyFromDetail(sessionId, body, events)
        if (!deltaEvents.length) {
          this.replace({
            ...(project !== this.value.project ? { project } : {}),
            ...(totalTurns !== this.value.totalTurns ? { totalTurns } : {}),
            ...(hasMoreOlder !== this.value.hasMoreOlder ? { hasMoreOlder } : {}),
            ...busyPatch,
            ...this.rememberSessionInspector(sessionId, this.inspectorFromPayload(body), body.config?.goal),
          })
          return
        }
        this.replace({
          sessionId: body.id || sessionId,
          events,
          nodes,
          project,
          hasMoreOlder,
          totalTurns,
          trajectory: this.wantsTrajectory(view) ? this.value.trajectory : [],
          switchingSession: false,
          error: undefined,
          ...busyPatch,
          ...this.rememberSessionInspector(sessionId, this.inspectorFromPayload(body), body.config?.goal),
        })
        this.realtime.setHoldPreviousThread(false)
        if (this.wantsTrajectory(view)) void this.ensureTrajectory()
        void this.refreshInbox(sessionId)
        return
      }

      const events = compactSessionEvents(rawEvents)
      const nodes = this.buildNodes(events)
      const hasMoreOlder = Boolean(body.hasMore)
      const totalTurns = typeof body.totalTurns === 'number' ? body.totalTurns : 0
      const sameLen = events.length === this.value.events.length
      const sameTail =
        sameLen &&
        events.at(-1)?.seq === this.value.events.at(-1)?.seq &&
        events.at(-1)?.ts === this.value.events.at(-1)?.ts
      this.putCache(sessionId, {
        events,
        nodes,
        project: body.project,
        hasMoreOlder,
        totalTurns,
      })
      const busyPatch = this.realtime.reconcileBusyFromDetail(sessionId, body, events)
      const unchangedHydratedEmpty = wasHydrated && events.length === 0 && this.value.events.length === 0
      // 切会话 hold 期间即使 tail「碰巧相同」也必须落地，否则会一直停在上一段画面
      if (
        !this.value.switchingSession &&
        (this.value.nodes.length > 0 || unchangedHydratedEmpty) &&
        sameTail &&
        body.project?.path === this.value.project?.path &&
        this.value.totalTurns === totalTurns
      ) {
        this.replace({
          nodes,
          ...busyPatch,
          ...this.rememberSessionInspector(sessionId, this.inspectorFromPayload(body), body.config?.goal),
        })
        return
      }
      this.replace({
        sessionId: body.id || sessionId,
        events,
        nodes,
        project: body.project,
        hasMoreOlder,
        totalTurns,
        trajectory: this.wantsTrajectory(view) ? this.value.trajectory : [],
        switchingSession: false,
        error: undefined,
        ...busyPatch,
        ...this.rememberSessionInspector(sessionId, this.inspectorFromPayload(body), body.config?.goal),
      })
      this.realtime.setHoldPreviousThread(false)
      if (this.wantsTrajectory(view)) void this.ensureTrajectory()
      void this.refreshInbox(sessionId)
    } catch {
      /* 静默 */
    }
  }

  private applyCached(sessionId: string, cached: SessionCacheEntry, view: ConversationView) {
    this.hydratedThreads.add(sessionId)
    this.realtime.setHoldPreviousThread(false)
    this.replace({
      sessionId,
      events: cached.events,
      nodes: cached.nodes,
      trajectory: [],
      project: cached.project,
      view,
      focusCallId: view === 'chat' ? undefined : this.value.focusCallId,
      error: undefined,
      inbox: sessionId === this.value.sessionId ? this.value.inbox : [],
      ...this.realtime.busyFlagsFor(sessionId),
      hasMoreOlder: cached.hasMoreOlder,
      loadingOlder: false,
      trajectoryHasMore: false,
      trajectoryLoading: false,
      totalTurns: cached.totalTurns,
      switchingSession: false,
      ...pendingInspectorPatch(),
    })
    void this.refreshInbox(sessionId)
  }

  private stashCurrent() {
    this.realtime.flushChunkFrame()
    const id = this.value.sessionId
    if (!id || !this.value.nodes.length) return
    this.putCache(id, {
      events: this.value.events,
      nodes: this.value.nodes,
      project: this.value.project,
      hasMoreOlder: this.value.hasMoreOlder,
      totalTurns: this.value.totalTurns,
    })
  }

  private putCache(id: string, entry: SessionCacheEntry) {
    this.cache.set(id, entry)
  }

  private touchCache(id: string) {
    this.cache.get(id)
  }

  private dropCache(id: string) {
    this.cache.delete(id)
    this.hydratedThreads.delete(id)
    this.inflightRevalidate.delete(id)
    invalidateSessionInboxCache(id)
    invalidateSessionTurnsCache(id)
  }

  /** 上滑加载更早 chat turn；返回是否真正拉到了数据 */
  async loadOlder(): Promise<boolean> {
    this.realtime.flushChunkFrame()
    const { sessionId, hasMoreOlder, loadingOlder, events } = this.value
    if (!sessionId || !hasMoreOlder || loadingOlder) return false
    const beforeSeq = events[0]?.seq
    if (beforeSeq == null) return false
    this.replace({ loadingOlder: true })
    try {
      const body = await fetchOlderSessionEventsApi(sessionId, beforeSeq, SESSION_TAIL_TURNS)
      const older = compactSessionEvents(Array.isArray(body.events) ? body.events : [])
      if (!older.length) {
        this.replace({ hasMoreOlder: false, loadingOlder: false })
        return false
      }
      const seen = new Set(events.map((event) => event.seq))
      const merged = [...older.filter((event) => !seen.has(event.seq)), ...events].sort(
        (a, b) => a.seq - b.seq,
      )
      this.replace({
        events: merged,
        nodes: this.buildNodes(merged),
        hasMoreOlder: Boolean(body.hasMore),
        loadingOlder: false,
        totalTurns: typeof body.totalTurns === 'number' ? body.totalTurns : this.value.totalTurns,
      })
      return true
    } catch (error) {
      this.replace({ loadingOlder: false, error: String(error) })
      return false
    }
  }

  /** 进入 Trajectory：只拉轻量 rows 索引，不拉全文 events。不改 ConversationView，避免 /agents/:id 把 debug 打回 chat。 */
  async ensureTrajectory() {
    const sessionId = this.value.sessionId
    if (!sessionId) return
    this.trajectoryLive = true
    if (this.value.trajectoryLoading && this.trajFetchSessionId === sessionId) return
    const gen = ++this.trajGen
    this.trajFetchSessionId = sessionId
    this.replace({ trajectoryLoading: true })
    try {
      const got = await fetchSessionTrajectoryApi(sessionId, { turns: TRAJECTORY_TAIL_TURNS })
      if (gen !== this.trajGen || this.value.sessionId !== sessionId) return
      if (!got.ok || !got.body) {
        throw new Error(t('error.loadTrajectory', { status: got.status }, { ns: SESSION_VIEW_I18N_NS }))
      }
      this.replace({
        trajectory: Array.isArray(got.body.rows) ? got.body.rows : [],
        trajectoryHasMore: Boolean(got.body.hasMore),
        trajectoryLoading: false,
        totalTurns: typeof got.body.totalTurns === 'number' ? got.body.totalTurns : this.value.totalTurns,
      })
    } catch (error) {
      if (gen !== this.trajGen || this.value.sessionId !== sessionId) return
      this.replace({ trajectoryLoading: false, error: String(error) })
    }
  }

  /** 离开轨迹页后停止跟着每条事件刷新。debug 路由仍由 view 决定。 */
  releaseTrajectory() {
    if (!this.trajectoryLive) return
    this.trajectoryLive = false
    if (this.wantsTrajectory()) return
    this.trajGen += 1
    this.trajFetchSessionId = null
    if (this.value.trajectoryLoading) {
      this.replace({ trajectoryLoading: false })
    }
  }

  async refreshTrajectoryIndex() {
    const sessionId = this.value.sessionId
    if (!sessionId || !this.wantsTrajectory()) return
    if (this.trajInflight) return this.trajInflight
    const run = this.pullTrajectoryIndex(sessionId)
    this.trajInflight = run
    try {
      await run
    } finally {
      if (this.trajInflight === run) this.trajInflight = null
    }
  }

  private async pullTrajectoryIndex(sessionId: string) {
    const gen = this.trajGen
    try {
      const got = await fetchSessionTrajectoryApi(sessionId, { turns: TRAJECTORY_TAIL_TURNS })
      if (gen !== this.trajGen || this.value.sessionId !== sessionId || !this.wantsTrajectory()) return
      if (!got.ok || !got.body) return
      const trajectory = Array.isArray(got.body.rows) ? got.body.rows : []
      const trajectoryHasMore = Boolean(got.body.hasMore)
      const totalTurns = typeof got.body.totalTurns === 'number' ? got.body.totalTurns : this.value.totalTurns
      const prev = this.value.trajectory
      const sameRows =
        prev.length === trajectory.length &&
        prev.every((row, index) => row.seq === trajectory[index]?.seq && row.type === trajectory[index]?.type)
      if (sameRows && this.value.trajectoryHasMore === trajectoryHasMore && this.value.totalTurns === totalTurns) return
      this.replace({ trajectory, trajectoryHasMore, totalTurns })
    } catch {
      /* ignore */
    }
  }

  async loadOlderTrajectory(): Promise<boolean> {
    const { sessionId, trajectoryHasMore, trajectoryLoading, trajectory } = this.value
    if (!sessionId || !trajectoryHasMore || trajectoryLoading) return false
    const beforeSeq = trajectory[0]?.seq
    if (beforeSeq == null) return false
    this.replace({ trajectoryLoading: true })
    try {
      const got = await fetchSessionTrajectoryApi(sessionId, { beforeSeq, turns: TRAJECTORY_TAIL_TURNS })
      if (!got.ok || !got.body) {
        throw new Error(t('error.loadOlderTrajectory', { status: got.status }, { ns: SESSION_VIEW_I18N_NS }))
      }
      const older = Array.isArray(got.body.rows) ? got.body.rows : []
      if (!older.length) {
        this.replace({ trajectoryHasMore: false, trajectoryLoading: false })
        return false
      }
      const seen = new Set(trajectory.map((row) => row.seq))
      const merged = [...older.filter((row) => !seen.has(row.seq)), ...trajectory].sort(
        (a, b) => a.seq - b.seq,
      )
      this.replace({
        trajectory: merged,
        trajectoryHasMore: Boolean(got.body.hasMore),
        trajectoryLoading: false,
        totalTurns: typeof got.body.totalTurns === 'number' ? got.body.totalTurns : this.value.totalTurns,
      })
      return true
    } catch (error) {
      this.replace({ trajectoryLoading: false, error: String(error) })
      return false
    }
  }

  /** 详情懒加载：单条事件全文 */
  async fetchEventDetail(seq: number): Promise<SessionEvent | null> {
    const sessionId = this.value.sessionId
    if (!sessionId) return null
    return fetchSessionEventDetailApi(sessionId, seq)
  }

  /** 拉取全量 usage 趋势（所有 step 的 input/output/cacheRead + 压缩点 seq），供用量面板折线图使用。 */
  async fetchUsageTrend(): Promise<UsageTrend> {
    const sessionId = this.value.sessionId
    if (!sessionId) return { points: [], compactions: [] }
    return fetchSessionUsageTrendApi(sessionId)
  }

  async fetchEventRequest(seq: number): Promise<{ messages: DerivedMessage[]; toolsTokens: number }> {
    const sessionId = this.value.sessionId
    if (!sessionId) return { messages: [], toolsTokens: 0 }
    return fetchSessionEventRequestApi(sessionId, seq)
  }

  setProjectMeta(project?: { name: string; path?: string; boundAt: number }) {
    const sameProject = isSameProjectMeta(this.value.project, project)
    const sessionId = this.value.sessionId
    const sessionsUnchanged =
      !sessionId ||
      this.value.sessions.every((item) => item.id !== sessionId || isSameProjectMeta(item.project, project))
    if (sameProject && sessionsUnchanged) return

    const sessions = sessionId
      ? this.value.sessions.map((item) => (item.id === sessionId ? { ...item, project } : item))
      : this.value.sessions
    this.replace({ project, sessions })
  }

  async forkCurrent(opts?: { upToSeq?: number }) {
    const sessionId = this.value.sessionId
    if (!sessionId) throw new Error('no session')
    const upToSeq =
      typeof opts?.upToSeq === 'number' && Number.isFinite(opts.upToSeq) && opts.upToSeq >= 0
        ? Math.floor(opts.upToSeq)
        : undefined
    const body = await postForkSessionApi(sessionId, upToSeq)
    markSidebarMascotFresh(body.id)
    const parent = this.value.sessions.find((item) => item.id === sessionId)
    if (parent && !this.value.sessions.some((item) => item.id === body.id)) {
      const nextTitle =
        body.title?.trim() ||
        (parent.title
          ? t('session.copyTitle', { title: parent.title }, { ns: SESSION_VIEW_I18N_NS })
          : parent.title)
      this.replace({
        sessions: [
          {
            ...parent,
            id: body.id,
            title: nextTitle,
            pinned: false,
            tag: { tags: [], values: {} },
            ...(body.mascot ? { mascot: body.mascot } : {}),
            updatedAt: Date.now(),
          },
          ...this.value.sessions,
        ],
      })
    }
    await this.load(body.id, { view: 'chat' })
    await this.refreshSessions({ refresh: true })
    return body.id
  }

  async setSessionPinned(id: string, pinned: boolean) {
    const prev = this.value.sessions
    this.replace({
      sessions: prev.map((item) => (item.id === id ? { ...item, pinned } : item)),
    })
    try {
      await postPinSessionApi(id, pinned)
    } catch (error) {
      this.replace({ sessions: prev, error: String(error) })
      throw error
    }
    void this.refreshSessions({ refresh: true })
  }

  async setSessionTitle(id: string, title: string) {
    const next = title.trim()
    const prev = this.value.sessions
    if (next) {
      this.replace({
        sessions: prev.map((item) => (item.id === id ? { ...item, title: next } : item)),
      })
    }
    try {
      await patchSessionConfigApi(id, { title: next || null }, 'rename failed')
    } catch (error) {
      this.replace({ sessions: prev, error: String(error) })
      throw error
    }
    void this.refreshSessions({ refresh: true })
  }

  async patchInspector(id: string, inspector: SessionInspectorBind) {
    const prev = this.value.sessions
    const prevSessionInspector = this.value.sessionInspector
    const current =
      (this.value.sessionId === id ? this.value.sessionInspector : undefined) ??
      prev.find((item) => item.id === id)?.inspector
    const nextBind = mergeInspectorBind(current, inspector)
    this.replace({
      sessions: prev.map((item) => (item.id === id ? { ...item, inspector: nextBind } : item)),
      ...(this.value.sessionId === id ? { sessionInspector: nextBind } : {}),
    })
    const prevChain = this.inspectorPatchChain.get(id) ?? Promise.resolve()
    const run = prevChain
      .catch(() => undefined)
      .then(() => patchSessionConfigApi(id, { inspector: nextBind ?? null }, 'inspector bind failed'))
    this.inspectorPatchChain.set(id, run)
    try {
      await run
    } catch (error) {
      if (this.inspectorPatchChain.get(id) === run) {
        this.replace({
          sessions: prev,
          ...(this.value.sessionId === id ? { sessionInspector: prevSessionInspector } : {}),
          error: String(error),
        })
      }
      throw error
    } finally {
      if (this.inspectorPatchChain.get(id) === run) this.inspectorPatchChain.delete(id)
    }
  }

  async deleteSession(id: string) {
    const prevSessions = this.value.sessions
    const wasActive = this.value.sessionId === id
    // 乐观更新：先从侧栏拿掉，避免等网络才「卡一下消失」
    this.dropCache(id)
    const busySessions = { ...this.value.busySessions }
    delete busySessions[id]
    this.replace({
      sessions: prevSessions.filter((item) => item.id !== id),
      busySessions,
      ...(wasActive
        ? {
            sessionId: null,
            pending: false,
            agentStatus: 'idle' as const,
            project: undefined,
            error: undefined,
            ...emptyThreadResetPatch(),
          }
        : {}),
    })

    try {
      await deleteSessionApi(id)
    } catch (error) {
      this.replace({ sessions: prevSessions, error: String(error) })
      throw error
    }

    await this.refreshSessions({ refresh: true })
    if (!wasActive) return
    const next = this.value.sessions[0]?.id
    if (next) {
      await this.load(next, { view: 'chat' })
      return
    }
    this.loadGen += 1
    this.replace({
      sessionId: null,
      approvals: [],
      pending: false,
      agentStatus: 'idle',
      inbox: [],
      project: undefined,
      error: undefined,
      ...emptyThreadResetPatch(),
    })
  }

  async send(
    text: string,
    kind: 'wake' | 'inject' = 'wake',
    extraTools: string[] = [],
    images: Array<{ name: string; mime: string; url: string }> = [],
  ) {
    this.realtime.flushChunkFrame()
    const content = text.trim()
    const pics = images
      .filter((item) => item?.url && /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i.test(item.url))
      .slice(0, 6)
    if (!content && !pics.length) return
    const sessionId = await this.ensureSession()
    const tools = [...new Set(extraTools.map((name) => name.trim()).filter(Boolean))]
    const liveContext = captureLiveUiContext(this)
    const busy = this.value.pending || this.value.agentStatus === 'running'
    const hasWake = this.value.inbox.some((item) => item.kind === 'wake')
    // 忙碌且已有 wake：再发 → inject；否则 wake。
    // 空闲 wake 也必须 wait:false：否则 POST 会卡到整段生成完（背长文会空等七八秒，
    // 轨迹里也没有 assistant/chunk），HTTP/1 还可能堵住同域 WS。
    const effectiveKind: 'wake' | 'inject' =
      kind === 'inject' || (kind === 'wake' && busy && hasWake) ? 'inject' : 'wake'
    const imagePayload = pics.length ? { images: pics } : {}
    const imageFallbackText = t('message.imageFallback', undefined, { ns: SESSION_VIEW_I18N_NS })
    const body: Record<string, unknown> =
      effectiveKind === 'inject'
        ? { text: content || imageFallbackText, kind: 'inject', ...(tools.length ? { extraTools: tools } : {}), ...(liveContext ? { liveContext } : {}), ...imagePayload }
        : {
            text: content || imageFallbackText,
            wait: false,
            ...(tools.length ? { extraTools: tools } : {}),
            ...(liveContext ? { liveContext } : {}),
            ...imagePayload,
          }

    const localId = busy ? this.enqueueLocalInbox(effectiveKind, content || imageFallbackText) : null

    if (effectiveKind === 'inject') {
      try {
        const { ok, status, data } = await postSessionMessageApi(sessionId, body)
        if (localId) this.removeLocalInbox(localId)
        if (!ok) {
          const errMsg = data.error || t('error.injectFailed', { status }, { ns: SESSION_VIEW_I18N_NS })
          this.replace({ error: errMsg })
          throw new Error(errMsg)
        }
        if (Array.isArray(data.inbox)) this.setInbox(data.inbox, sessionId)
      } catch (error) {
        if (localId) this.removeLocalInbox(localId)
        throw error
      }
      return
    }

    this.realtime.markBusyHold()
    this.setAgentStatus('running', undefined, sessionId)
    this.replace({ error: undefined })
    if (!busy) this.realtime.paintOutgoingUser(sessionId, content || imageFallbackText, pics)
    try {
      const { ok, status, data } = await postSessionMessageApi(sessionId, body)
      if (localId) this.removeLocalInbox(localId)
      if (!ok) throw new Error(data.error || t('error.sendFailed', { status }, { ns: SESSION_VIEW_I18N_NS }))
      if (Array.isArray(data.inbox)) this.setInbox(data.inbox, data.sessionId ?? sessionId)
      // 服务端同步执行完（如 /goal 斜杠命令或瞬间结束）且明确回报 busy:false 时，立即结束乐观呼吸态
      if (data.busy === false) {
        this.setAgentStatus('idle', undefined, data.sessionId ?? sessionId)
      }
      // wait:false：HTTP 立刻返回，token / 状态走 WS。不要 GET 整页，会和首包 chunk 抢，看起来像先卡再整段弹出。
      if (
        typeof data.text === 'string' &&
        (data.text.startsWith('模型调用失败：') || data.text.startsWith('Model call failed:'))
      ) {
        this.replace({ error: data.text })
      }
    } catch (error) {
      if (localId) this.removeLocalInbox(localId)
      try {
        await this.load(sessionId, { view: this.value.view, wait: true })
      } catch {
        /* 加载失败时仍展示下方 error */
      }
      this.setAgentStatus('idle', undefined, sessionId)
      this.replace({ error: String(error) })
      throw error
    }
    // 成功后不要在 finally 里强行 idle：agent 仍在跑，状态交给 WS agent/status
  }

  private enqueueLocalInbox(kind: 'wake' | 'inject', text: string) {
    const id = `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    this.replace({ inbox: [...this.value.inbox, { id, kind, text }] })
    return id
  }

  private removeLocalInbox(localId: string) {
    if (!this.value.inbox.some((item) => item.id === localId)) return
    this.replace({ inbox: this.value.inbox.filter((item) => item.id !== localId) })
  }

  setInbox(inbox: InboxQueueItem[], sessionId?: string) {
    const id = sessionId ?? this.value.sessionId
    if (id && this.value.sessionId && id !== this.value.sessionId) return
    const next = reconcileInboxWithLocals(this.value.inbox, inbox)
    if (JSON.stringify(next) === JSON.stringify(this.value.inbox)) return
    this.replace({ inbox: next })
  }

  async dropInboxItem(itemId: string) {
    const sessionId = this.value.sessionId
    if (!sessionId || !itemId) return false
    if (itemId.startsWith('local-')) {
      this.removeLocalInbox(itemId)
      return true
    }
    try {
      const { ok, status, data } = await postDropInboxItemApi(sessionId, itemId)
      if (!ok) {
        // 404 (unknown inbox item): item was already claimed or dropped on the server — resync silently.
        if (status === 404 || data.error === 'unknown inbox item') {
          if (Array.isArray(data.inbox)) this.setInbox(data.inbox, sessionId)
          else {
            this.replace({ inbox: this.value.inbox.filter((item) => item.id !== itemId) })
            void this.refreshInbox(sessionId)
          }
          if (this.value.error === 'unknown inbox item') this.replace({ error: undefined })
          return false
        }
        this.replace({ error: data.error || t('error.dropInboxFailed', { status }, { ns: SESSION_VIEW_I18N_NS }) })
        return false
      }
      if (Array.isArray(data.inbox)) this.setInbox(data.inbox, sessionId)
      return true
    } catch (error) {
      this.replace({ error: String(error) })
      return false
    }
  }

  async patchInboxItem(itemId: string, text: string) {
    const sessionId = this.value.sessionId
    if (!sessionId || !itemId) return false
    if (itemId.startsWith('local-')) {
      const trimmed = text.trim()
      if (!trimmed) return false
      this.replace({
        inbox: this.value.inbox.map((item) => (item.id === itemId ? { ...item, text: trimmed } : item)),
      })
      return true
    }
    try {
      const { ok, status, data } = await postPatchInboxItemApi(sessionId, itemId, text)
      if (!ok) {
        if (status === 404 || data.error === 'unknown inbox item') {
          if (Array.isArray(data.inbox)) this.setInbox(data.inbox, sessionId)
          else void this.refreshInbox(sessionId)
          if (this.value.error === 'unknown inbox item') this.replace({ error: undefined })
          return false
        }
        this.replace({ error: data.error || t('error.patchInboxFailed', { status }, { ns: SESSION_VIEW_I18N_NS }) })
        return false
      }
      if (Array.isArray(data.inbox)) this.setInbox(data.inbox, sessionId)
      return true
    } catch (error) {
      this.replace({ error: String(error) })
      return false
    }
  }

  async refreshInbox(sessionId = this.value.sessionId) {
    if (!sessionId) {
      this.replace({ inbox: [] })
      return
    }
    try {
      const inbox = await fetchSessionInboxApi(sessionId)
      if (!inbox || this.value.sessionId !== sessionId) return
      this.setInbox(inbox, sessionId)
    } catch {
      /* 静默 */
    }
  }

  async cancel() {
    this.realtime.flushChunkFrame()
    const sessionId = this.value.sessionId
    if (!sessionId) return
    const goal = this.value.sessions.find((item) => item.id === sessionId)?.goal
    const aborting = postCancelSessionApi(sessionId)
    if (goal?.status === 'pursuing') void this.controlGoal('pause')
    await aborting
    this.setAgentStatus('idle', undefined, sessionId)
  }

  async controlGoal(action: 'pause' | 'resume' | 'clear') {
    const sessionId = this.value.sessionId
    if (!sessionId) return
    const { ok, data } = await postControlGoalApi(sessionId, action)
    if (!ok) {
      this.replace({ error: data.error || t('error.goalControlFailed', { action }, { ns: SESSION_VIEW_I18N_NS }) })
      return
    }
    const goal = data.goal ?? undefined
    const busySessions = { ...this.value.busySessions }
    if (action === 'resume') {
      this.realtime.markLocalRun(sessionId)
      busySessions[sessionId] = true
      this.realtime.markBusyHold()
    } else {
      this.realtime.markLocalIdle(sessionId)
      delete busySessions[sessionId]
    }
    const sessions = this.value.sessions.map((item) =>
      item.id === sessionId ? { ...item, goal, busy: action === 'resume' } : item,
    )
    this.replace({
      sessions,
      busySessions,
      ...(action === 'pause' || action === 'clear' ? { pending: false, agentStatus: 'idle' as const } : {}),
      ...(action === 'resume' ? { pending: true, agentStatus: 'running' as const } : {}),
      error: undefined,
    })
  }

  /** 空回车：abort 当前回合并立刻 claim 队列（需队列里有 wake） */
  async flushInbox() {
    const sessionId = this.value.sessionId
    if (!sessionId) return false
    if (!this.value.inbox.some((item) => item.kind === 'wake')) return false
    this.realtime.markBusyHold()
    this.setAgentStatus('running', undefined, sessionId)
    try {
      const { ok, status, data } = await postFlushInboxApi(sessionId)
      if (!ok) {
        this.replace({ error: data.error || t('error.flushInboxFailed', { status }, { ns: SESSION_VIEW_I18N_NS }) })
        return false
      }
      if (Array.isArray(data.inbox)) this.setInbox(data.inbox, sessionId)
      return Boolean(data.flushed)
    } catch (error) {
      this.replace({ error: String(error) })
      return false
    }
  }

  async decideApproval(id: string, allow: boolean) {
    await postApprovalDecisionApi(id, allow)
    this.removeApproval(id)
  }
}

export type BoundSessionViewHook = (<S>(sel: (state: SessionViewState) => S) => S) & {
  source?: SessionViewService
}

export function bindSessionView(source: SessionViewService): BoundSessionViewHook {
  const hook = function useSessionView<S>(sel: (state: SessionViewState) => S): S {
    return useSyncExternalStore(source.subscribe, () => sel(source.get()), () => sel(source.get()))
  } as BoundSessionViewHook
  hook.source = source
  return hook
}

const NOOP_SESSION_VIEW_SUBSCRIBE = () => () => {}

/**
 * React 19 Compiler friendly static hook for reading SessionViewService state.
 * Accepts either a SessionViewService (or minimal `{ get, subscribe? }` test stub)
 * or a `bindSessionView(...)` hook carrying `.source`.
 */
export function useSessionViewValue<S>(
  sourceOrHook:
    | (Pick<SessionViewService, 'get'> & Partial<Pick<SessionViewService, 'subscribe'>>)
    | BoundSessionViewHook
    | null
    | undefined,
  sel: (state: SessionViewState) => S,
): S {
  const source = typeof sourceOrHook === 'function' ? sourceOrHook.source : sourceOrHook
  const subscribe = source?.subscribe ?? NOOP_SESSION_VIEW_SUBSCRIBE
  const getSnapshot = () =>
    source
      ? sel(source.get())
      : typeof sourceOrHook === 'function'
        ? sourceOrHook(sel)
        : sel(EMPTY_SESSION_VIEW_STATE)
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export const name = 'session-view'
export const inject = [] as const

export function apply(ctx: Context) {
  new SessionViewService(ctx)
}
