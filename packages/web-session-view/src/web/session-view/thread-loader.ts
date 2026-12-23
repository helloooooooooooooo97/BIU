import { apiFetch } from '@biu/web-client/api-client'
import { isAgentStateActive } from '@biu/web-client/agent-status'
import type { SessionGoal, SessionInspectorBind } from '@biu/types/session'
import { compactSessionEvents } from '../session-project.ts'
import { getSessionTurns, invalidateSessionTurnsCache } from '../sessions-list.ts'
import { invalidateSessionInboxCache } from '../session-http-api.ts'
import {
  SESSION_TAIL_TURNS,
  isSameProjectMeta,
  latestPersistedSessionSeq,
  mergeIncrementalSessionEvents,
  pendingInspectorPatch,
  preserveWorktreeStatus,
  turnInProgress,
  type ConversationView,
  type SessionCacheEntry,
  type SessionListItem,
  type SessionPayload,
} from '../session-state-helpers.ts'
import type { SessionThreadLoaderHost } from './types.ts'

export class SessionThreadLoader {
  private hydratedThreads = new Set<string>()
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

  isThreadHydrated(agentId: string): boolean {
    return this.hydratedThreads.has(agentId)
  }

  unmarkThreadHydrated(agentId: string) {
    this.hydratedThreads.delete(agentId)
  }

  getInflightRevalidate(agentId: string): Promise<void> | undefined {
    return this.inflightRevalidate.get(agentId)
  }

  private inspectorFromPayload(body: SessionPayload) {
    return body.config?.inspector ?? body.inspector
  }

  private rememberSessionInspector(
    agentId: string,
    inspector: SessionInspectorBind | undefined,
    goal?: SessionGoal,
    syncedProject?: SessionListItem['project'],
  ) {
    const sessions = this.host.getState().sessions.map((item) => {
      if (item.id !== agentId) return item
      const nextProject =
        syncedProject && (!item.project || item.project.path === syncedProject.path)
          ? syncedProject
          : item.project
      return {
        ...item,
        inspector,
        goal,
        ...(nextProject !== item.project ? { project: nextProject } : {}),
      }
    })
    return { sessionInspector: inspector, inspectorReady: true as const, sessions }
  }

  private resolveRevalidatedProject(
    current: ReturnType<SessionThreadLoaderHost['getState']>,
    agentId: string,
    bodyProject: SessionListItem['project'] | undefined,
    fallbackWhenOmitted: SessionListItem['project'] | undefined,
  ): SessionListItem['project'] | undefined {
    if (bodyProject === undefined) return fallbackWhenOmitted
    const listedProject = current.sessions.find((item) => item.id === agentId)?.project
    const siblingProject = bodyProject.path
      ? current.sessions.find(
          (item) =>
            item.project?.path === bodyProject.path && item.project?.worktreeStatus !== undefined,
        )?.project
      : undefined
    const withCurrent =
      current.project?.path === bodyProject.path
        ? preserveWorktreeStatus(siblingProject, current.project)
        : siblingProject
    const baselineProject =
      listedProject?.path === bodyProject.path
        ? preserveWorktreeStatus(withCurrent, listedProject)
        : withCurrent
    return preserveWorktreeStatus(baselineProject, bodyProject)
  }

  private swapToUncachedSession(
    agentId: string,
    view: ConversationView,
    listedProject: SessionListItem['project'],
  ) {
    const state = this.host.getState()
    this.hydratedThreads.delete(agentId)
    const hasPrevious = Boolean(state.agentId && (state.nodes.length > 0 || state.events.length > 0))
    this.host.setHoldPreviousThread(hasPrevious)
    this.host.replace({
      agentId,
      ...(hasPrevious ? {} : { events: [], nodes: [], hasMoreOlder: false, totalTurns: 0 }),
      trajectory: [],
      project: listedProject,
      view,
      focusCallId: view === 'chat' ? undefined : state.focusCallId,
      error: undefined,
      loadingOlder: false,
      trajectoryHasMore: false,
      trajectoryLoading: false,
      switchingSession: true,
      ...pendingInspectorPatch(),
    })
  }

  async load(agentId: string, options: { view?: ConversationView; wait?: boolean } = {}) {
    this.host.flushChunkFrame()
    const state = this.host.getState()
    const view = options.view ?? state.view
    const wait = options.wait === true
    const switching = Boolean(state.agentId && state.agentId !== agentId)
    if (switching) this.stashCurrent()

    const cached = this.host.cache.get(agentId)
    const cacheReady = Boolean(cached && cached.nodes.length)
    const needSwap = this.host.getState().agentId !== agentId
    const listedProject = this.host.getState().sessions.find((item) => item.id === agentId)?.project

    if (!wait) {
      if (cacheReady && cached) {
        this.touchCache(agentId)
        this.loadGen += 1
        if (needSwap) this.host.bumpTrajectoryGen()
        this.applyCached(agentId, cached, view)
        if (this.host.wantsTrajectory(view)) void this.host.ensureTrajectory()
        void this.revalidate(agentId, view)
        return
      }
      if (needSwap) {
        this.loadGen += 1
        this.host.bumpTrajectoryGen()
        this.swapToUncachedSession(agentId, view, listedProject)
        if (this.host.wantsTrajectory(view)) void this.host.ensureTrajectory()
        void this.revalidate(agentId, view)
        return
      }
    }

    this.loadGen += 1
    if (needSwap) {
      this.host.bumpTrajectoryGen()
      if (cacheReady && cached) {
        this.touchCache(agentId)
        this.applyCached(agentId, cached, view)
      } else {
        this.swapToUncachedSession(agentId, view, listedProject)
      }
    }
    await this.revalidate(agentId, view)
    if (this.host.wantsTrajectory(view)) await this.host.ensureTrajectory()
  }

  revalidate(agentId: string, view: ConversationView): Promise<void> {
    const task = this.runRevalidate(agentId, view).finally(() => {
      if (this.inflightRevalidate.get(agentId) === task) {
        this.inflightRevalidate.delete(agentId)
      }
    })
    this.inflightRevalidate.set(agentId, task)
    return task
  }

  private async runRevalidate(agentId: string, view: ConversationView) {
    const gen = this.loadGen
    try {
      const stateAtStart = this.host.getState()
      const canIncremental =
        stateAtStart.agentId === agentId &&
        !stateAtStart.switchingSession &&
        stateAtStart.events.length > 0
      const afterSeq = canIncremental ? latestPersistedSessionSeq(stateAtStart.events) : undefined
      let got: { status: number; body: SessionPayload } | null
      if (afterSeq != null) {
        const res = await apiFetch(`/api/agents/${agentId}?turns=${SESSION_TAIL_TURNS}&afterSeq=${afterSeq}`)
        const parsed = (await res.json().catch(() => ({}))) as SessionPayload
        got = { status: res.status, body: parsed }
      } else {
        got = await getSessionTurns<SessionPayload>(agentId)
      }
      if (gen !== this.loadGen || this.host.getState().agentId !== agentId) return
      if (!got) return
      if (got.status !== 200) {
        if (got.status === 404) await this.host.leaveMissingSession(agentId)
        return
      }
      const body = got.body
      if (gen !== this.loadGen || this.host.getState().agentId !== agentId) return
      if (body.agentState) {
        this.host.applyAgentState(body.agentState)
      }
      const wasHydrated = this.hydratedThreads.has(agentId)
      this.hydratedThreads.add(agentId)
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
        let events = deltaEvents.length
          ? mergeIncrementalSessionEvents(current.events, deltaEvents)
          : current.events
        let prunedStaleTransient = false
        if (
          !deltaEvents.length &&
          body.agentState &&
          !isAgentStateActive(body.agentState.state) &&
          !turnInProgress(events)
        ) {
          const cleaned = events.filter(
            (item) =>
              !(item.type === 'assistant/chunk' && item.seq < 0) &&
              !(item.type === 'tool/call' && item.partial),
          )
          if (cleaned.length !== events.length) {
            events = cleaned
            prunedStaleTransient = true
          }
        }
        const eventsChanged = deltaEvents.length > 0 || prunedStaleTransient
        const nodes = eventsChanged ? this.host.buildNodes(events) : current.nodes
        const hasMoreOlder = typeof body.hasMore === 'boolean' ? body.hasMore : current.hasMoreOlder
        const totalTurns = typeof body.totalTurns === 'number' ? body.totalTurns : current.totalTurns
        const project = this.resolveRevalidatedProject(current, agentId, body.project, current.project)
        this.putCache(agentId, {
          events,
          nodes,
          project,
          hasMoreOlder,
          totalTurns,
        })
        if (!eventsChanged) {
          this.host.replace({
            ...(!isSameProjectMeta(project, current.project) ? { project } : {}),
            ...(totalTurns !== current.totalTurns ? { totalTurns } : {}),
            ...(hasMoreOlder !== current.hasMoreOlder ? { hasMoreOlder } : {}),
            ...this.rememberSessionInspector(agentId, this.inspectorFromPayload(body), body.config?.goal, project),
          })
          return
        }
        this.host.replace({
          agentId: body.id || agentId,
          events,
          nodes,
          project,
          hasMoreOlder,
          totalTurns,
          trajectory: this.host.wantsTrajectory(view) ? current.trajectory : [],
          switchingSession: false,
          error: undefined,
          ...this.rememberSessionInspector(agentId, this.inspectorFromPayload(body), body.config?.goal, project),
        })
        this.host.setHoldPreviousThread(false)
        if (this.host.wantsTrajectory(view)) void this.host.ensureTrajectory()
        void this.host.refreshInbox(agentId)
        return
      }

      const current = this.host.getState()
      const events = compactSessionEvents(rawEvents)
      const nodes = this.host.buildNodes(events)
      const hasMoreOlder = Boolean(body.hasMore)
      const totalTurns = typeof body.totalTurns === 'number' ? body.totalTurns : 0
      const project = this.resolveRevalidatedProject(current, agentId, body.project, undefined)
      const sameLen = events.length === current.events.length
      const sameTail =
        sameLen &&
        events.at(-1)?.seq === current.events.at(-1)?.seq &&
        events.at(-1)?.ts === current.events.at(-1)?.ts
      this.putCache(agentId, {
        events,
        nodes,
        project,
        hasMoreOlder,
        totalTurns,
      })
      const unchangedHydratedEmpty = wasHydrated && events.length === 0 && current.events.length === 0
      if (
        !current.switchingSession &&
        (current.nodes.length > 0 || unchangedHydratedEmpty) &&
        sameTail &&
        isSameProjectMeta(project, current.project) &&
        current.totalTurns === totalTurns
      ) {
        this.host.replace({
          nodes,
          ...this.rememberSessionInspector(agentId, this.inspectorFromPayload(body), body.config?.goal, project),
        })
        return
      }
      this.host.replace({
        agentId: body.id || agentId,
        events,
        nodes,
        project,
        hasMoreOlder,
        totalTurns,
        trajectory: this.host.wantsTrajectory(view) ? current.trajectory : [],
        switchingSession: false,
        error: undefined,
        ...this.rememberSessionInspector(agentId, this.inspectorFromPayload(body), body.config?.goal, project),
      })
      this.host.setHoldPreviousThread(false)
      if (this.host.wantsTrajectory(view)) void this.host.ensureTrajectory()
      void this.host.refreshInbox(agentId)
    } catch {
      /* 静默 */
    }
  }

  private applyCached(agentId: string, cached: SessionCacheEntry, view: ConversationView) {
    const state = this.host.getState()
    const listedProject = state.sessions.find((item) => item.id === agentId)?.project
    const project =
      listedProject && (!cached.project || listedProject.path === cached.project.path)
        ? listedProject.worktreeStatus !== undefined
          ? listedProject
          : preserveWorktreeStatus(cached.project, listedProject)
        : cached.project
    this.hydratedThreads.add(agentId)
    this.host.setHoldPreviousThread(false)
    this.host.replace({
      agentId,
      events: cached.events,
      nodes: cached.nodes,
      trajectory: [],
      project,
      view,
      focusCallId: view === 'chat' ? undefined : state.focusCallId,
      error: undefined,
      inbox: agentId === state.agentId ? state.inbox : [],
      hasMoreOlder: cached.hasMoreOlder,
      loadingOlder: false,
      trajectoryHasMore: false,
      trajectoryLoading: false,
      totalTurns: cached.totalTurns,
      switchingSession: false,
      ...pendingInspectorPatch(),
    })
    void this.host.refreshInbox(agentId)
  }

  stashCurrent() {
    this.host.flushChunkFrame()
    const state = this.host.getState()
    const id = state.agentId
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
