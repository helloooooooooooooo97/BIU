import { apiFetch } from '@biu/web-client/api-client'
import type { SessionGoal, SessionInspectorBind } from '@biu/types/session'
import { compactSessionEvents } from '../session-project.ts'
import { getSessionTurns, invalidateSessionTurnsCache } from '../sessions-list.ts'
import { invalidateSessionInboxCache } from '../session-http-api.ts'
import {
  SESSION_TAIL_TURNS,
  latestPersistedSessionSeq,
  mergeIncrementalSessionEvents,
  pendingInspectorPatch,
  type ConversationView,
  type SessionCacheEntry,
  type SessionListItem,
  type SessionPayload,
} from '../session-state-helpers.ts'
import type { SessionThreadLoaderHost } from './types.ts'

export class SessionThreadLoader {
  /** 已通过 GET /api/agents/:id 完成首轮拉取的会话（含 0 轮空会话），避免 nodes=[] 时重复触发 load + inbox 轮询 */
  private hydratedThreads = new Set<string>()
  /** 当前正在拉取正文的会话 Promise，供并发 ensureSessionThread / applyRoute 复用同一飞中请求 */
  private inflightRevalidate = new Map<string, Promise<void>>()
  private loadGen = 0

  constructor(private readonly host: SessionThreadLoaderHost) {}

  resetWorkspace() {
    this.host.cache.clear()
    this.hydratedThreads.clear()
    this.inflightRevalidate.clear()
    this.loadGen += 1
  }

  bumpLoadGen() {
    this.loadGen += 1
  }

  isThreadHydrated(sessionId: string): boolean {
    return this.hydratedThreads.has(sessionId)
  }

  unmarkThreadHydrated(sessionId: string) {
    this.hydratedThreads.delete(sessionId)
  }

  getInflightRevalidate(sessionId: string): Promise<void> | undefined {
    return this.inflightRevalidate.get(sessionId)
  }

  private inspectorFromPayload(body: SessionPayload) {
    return body.config?.inspector ?? body.inspector
  }

  private rememberSessionInspector(
    sessionId: string,
    inspector: SessionInspectorBind | undefined,
    goal?: SessionGoal,
  ) {
    const sessions = this.host
      .getState()
      .sessions.map((item) => (item.id === sessionId ? { ...item, inspector, goal } : item))
    return { sessionInspector: inspector, inspectorReady: true as const, sessions }
  }

  private swapToUncachedSession(
    sessionId: string,
    view: ConversationView,
    listedProject: SessionListItem['project'],
  ) {
    const state = this.host.getState()
    this.hydratedThreads.delete(sessionId)
    const hasPrevious = Boolean(state.sessionId && (state.nodes.length > 0 || state.events.length > 0))
    this.host.setHoldPreviousThread(hasPrevious)
    this.host.replace({
      sessionId,
      ...(hasPrevious ? {} : { events: [], nodes: [], hasMoreOlder: false, totalTurns: 0 }),
      trajectory: [],
      project: listedProject,
      view,
      focusCallId: view === 'chat' ? undefined : state.focusCallId,
      error: undefined,
      ...this.host.busyFlagsFor(sessionId),
      loadingOlder: false,
      trajectoryHasMore: false,
      trajectoryLoading: false,
      switchingSession: true,
      ...pendingInspectorPatch(),
    })
  }

  async load(sessionId: string, options: { view?: ConversationView; wait?: boolean } = {}) {
    this.host.flushChunkFrame()
    const state = this.host.getState()
    const view = options.view ?? state.view
    const wait = options.wait === true
    const switching = Boolean(state.sessionId && state.sessionId !== sessionId)
    if (switching) this.stashCurrent()

    const cached = this.host.cache.get(sessionId)
    const cacheReady = Boolean(cached && cached.nodes.length)
    const needSwap = this.host.getState().sessionId !== sessionId
    const listedProject = this.host.getState().sessions.find((item) => item.id === sessionId)?.project

    // 路由切换（含空会话 / 冷启动）：立刻换壳，网络只后台校对，绝不 await
    if (!wait) {
      if (cacheReady && cached) {
        this.touchCache(sessionId)
        this.loadGen += 1
        if (needSwap) this.host.bumpTrajectoryGen()
        this.applyCached(sessionId, cached, view)
        if (this.host.wantsTrajectory(view)) void this.host.ensureTrajectory()
        void this.revalidate(sessionId, view)
        return
      }
      if (needSwap) {
        this.loadGen += 1
        this.host.bumpTrajectoryGen()
        this.swapToUncachedSession(sessionId, view, listedProject)
        if (this.host.wantsTrajectory(view)) void this.host.ensureTrajectory()
        void this.revalidate(sessionId, view)
        return
      }
    }

    // wait：发送后等同会话刷新，必须等网络；切会话时也先换目标再 await
    this.loadGen += 1
    if (needSwap) {
      this.host.bumpTrajectoryGen()
      if (cacheReady && cached) {
        this.touchCache(sessionId)
        this.applyCached(sessionId, cached, view)
      } else {
        this.swapToUncachedSession(sessionId, view, listedProject)
      }
    }
    await this.revalidate(sessionId, view)
    if (this.host.wantsTrajectory(view)) await this.host.ensureTrajectory()
  }

  revalidate(sessionId: string, view: ConversationView): Promise<void> {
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
      const stateAtStart = this.host.getState()
      const canIncremental =
        stateAtStart.sessionId === sessionId &&
        !stateAtStart.switchingSession &&
        stateAtStart.events.length > 0
      const afterSeq = canIncremental ? latestPersistedSessionSeq(stateAtStart.events) : undefined
      let got: { status: number; body: SessionPayload } | null
      if (afterSeq != null) {
        const res = await apiFetch(`/api/agents/${sessionId}?turns=${SESSION_TAIL_TURNS}&afterSeq=${afterSeq}`)
        const parsed = (await res.json().catch(() => ({}))) as SessionPayload
        got = { status: res.status, body: parsed }
      } else {
        got = await getSessionTurns<SessionPayload>(sessionId)
      }
      if (gen !== this.loadGen || this.host.getState().sessionId !== sessionId) return
      if (!got) return
      if (got.status !== 200) {
        if (got.status === 404) await this.host.leaveMissingSession(sessionId)
        return
      }
      const body = got.body
      if (gen !== this.loadGen || this.host.getState().sessionId !== sessionId) return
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
        const current = this.host.getState()
        const deltaEvents = rawEvents.length ? compactSessionEvents(rawEvents) : []
        const events = deltaEvents.length
          ? mergeIncrementalSessionEvents(current.events, deltaEvents)
          : current.events
        const nodes = deltaEvents.length ? this.host.buildNodes(events) : current.nodes
        const hasMoreOlder = typeof body.hasMore === 'boolean' ? body.hasMore : current.hasMoreOlder
        const totalTurns = typeof body.totalTurns === 'number' ? body.totalTurns : current.totalTurns
        const project = body.project !== undefined ? body.project : current.project
        this.putCache(sessionId, {
          events,
          nodes,
          project,
          hasMoreOlder,
          totalTurns,
        })
        const busyPatch = this.host.reconcileBusyFromDetail(sessionId, body, events)
        if (!deltaEvents.length) {
          this.host.replace({
            ...(project !== current.project ? { project } : {}),
            ...(totalTurns !== current.totalTurns ? { totalTurns } : {}),
            ...(hasMoreOlder !== current.hasMoreOlder ? { hasMoreOlder } : {}),
            ...busyPatch,
            ...this.rememberSessionInspector(sessionId, this.inspectorFromPayload(body), body.config?.goal),
          })
          return
        }
        this.host.replace({
          sessionId: body.id || sessionId,
          events,
          nodes,
          project,
          hasMoreOlder,
          totalTurns,
          trajectory: this.host.wantsTrajectory(view) ? current.trajectory : [],
          switchingSession: false,
          error: undefined,
          ...busyPatch,
          ...this.rememberSessionInspector(sessionId, this.inspectorFromPayload(body), body.config?.goal),
        })
        this.host.setHoldPreviousThread(false)
        if (this.host.wantsTrajectory(view)) void this.host.ensureTrajectory()
        void this.host.refreshInbox(sessionId)
        return
      }

      const current = this.host.getState()
      const events = compactSessionEvents(rawEvents)
      const nodes = this.host.buildNodes(events)
      const hasMoreOlder = Boolean(body.hasMore)
      const totalTurns = typeof body.totalTurns === 'number' ? body.totalTurns : 0
      const sameLen = events.length === current.events.length
      const sameTail =
        sameLen &&
        events.at(-1)?.seq === current.events.at(-1)?.seq &&
        events.at(-1)?.ts === current.events.at(-1)?.ts
      this.putCache(sessionId, {
        events,
        nodes,
        project: body.project,
        hasMoreOlder,
        totalTurns,
      })
      const busyPatch = this.host.reconcileBusyFromDetail(sessionId, body, events)
      const unchangedHydratedEmpty = wasHydrated && events.length === 0 && current.events.length === 0
      // 切会话 hold 期间即使 tail「碰巧相同」也必须落地，否则会一直停在上一段画面
      if (
        !current.switchingSession &&
        (current.nodes.length > 0 || unchangedHydratedEmpty) &&
        sameTail &&
        body.project?.path === current.project?.path &&
        current.totalTurns === totalTurns
      ) {
        this.host.replace({
          nodes,
          ...busyPatch,
          ...this.rememberSessionInspector(sessionId, this.inspectorFromPayload(body), body.config?.goal),
        })
        return
      }
      this.host.replace({
        sessionId: body.id || sessionId,
        events,
        nodes,
        project: body.project,
        hasMoreOlder,
        totalTurns,
        trajectory: this.host.wantsTrajectory(view) ? current.trajectory : [],
        switchingSession: false,
        error: undefined,
        ...busyPatch,
        ...this.rememberSessionInspector(sessionId, this.inspectorFromPayload(body), body.config?.goal),
      })
      this.host.setHoldPreviousThread(false)
      if (this.host.wantsTrajectory(view)) void this.host.ensureTrajectory()
      void this.host.refreshInbox(sessionId)
    } catch {
      /* 静默 */
    }
  }

  private applyCached(sessionId: string, cached: SessionCacheEntry, view: ConversationView) {
    const state = this.host.getState()
    this.hydratedThreads.add(sessionId)
    this.host.setHoldPreviousThread(false)
    this.host.replace({
      sessionId,
      events: cached.events,
      nodes: cached.nodes,
      trajectory: [],
      project: cached.project,
      view,
      focusCallId: view === 'chat' ? undefined : state.focusCallId,
      error: undefined,
      inbox: sessionId === state.sessionId ? state.inbox : [],
      ...this.host.busyFlagsFor(sessionId),
      hasMoreOlder: cached.hasMoreOlder,
      loadingOlder: false,
      trajectoryHasMore: false,
      trajectoryLoading: false,
      totalTurns: cached.totalTurns,
      switchingSession: false,
      ...pendingInspectorPatch(),
    })
    void this.host.refreshInbox(sessionId)
  }

  stashCurrent() {
    this.host.flushChunkFrame()
    const state = this.host.getState()
    const id = state.sessionId
    if (!id || !state.nodes.length) return
    this.putCache(id, {
      events: state.events,
      nodes: state.nodes,
      project: state.project,
      hasMoreOlder: state.hasMoreOlder,
      totalTurns: state.totalTurns,
    })
  }

  private putCache(id: string, entry: SessionCacheEntry) {
    this.host.cache.set(id, entry)
  }

  private touchCache(id: string) {
    this.host.cache.get(id)
  }

  dropCache(id: string) {
    this.host.cache.delete(id)
    this.hydratedThreads.delete(id)
    this.inflightRevalidate.delete(id)
    invalidateSessionInboxCache(id)
    invalidateSessionTurnsCache(id)
  }
}
