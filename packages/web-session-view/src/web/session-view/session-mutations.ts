import { t } from '@biu/public-i18n'
import { removeAgentStatus, restoreAgentStatus, syncAgentMetadata } from '@biu/web-client/agent-status'
import { mergeInspectorBind, type SessionInspectorBind } from '@biu/types/session'
import { SESSION_VIEW_I18N_NS } from '../locales/index.ts'
import { markSidebarMascotFresh } from '../session-mascot-fresh.ts'
import { getSessionsList } from '../sessions-list.ts'
import {
  deleteSessionApi,
  fetchApprovalsApi,
  patchSessionConfigApi,
  postApprovalDecisionApi,
  postApprovalModeApi,
  postCreateSessionApi,
  postForkSessionApi,
  postPinSessionApi,
} from '../session-http-api.ts'
import {
  emptyThreadResetPatch,
  isSameProjectMeta,
  preserveSessionsWorktreeStatus,
  preserveWorktreeStatus,
  sessionsEqual,
  type ApprovalItem,
  type ApprovalMode,
  type ApprovalScope,
  type SessionListItem,
  type SessionProjectSummary,
  type SessionViewState,
} from '../session-state-helpers.ts'
import type { SessionMutationsHost } from './types.ts'

const INSPECTOR_PATCH_DEBOUNCE_MS = 300

interface PendingInspectorPatch {
  bind: SessionInspectorBind | undefined
  prevSessionInspector: SessionInspectorBind | undefined
  timer: ReturnType<typeof setTimeout> | null
  waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>
}

export class SessionMutationsController {
  private inspectorPatchChain = new Map<string, Promise<void>>()
  private pendingInspectorPatches = new Map<string, PendingInspectorPatch>()
  private workspaceGen = 0

  constructor(private readonly host: SessionMutationsHost) {}

  resetWorkspace() {
    this.workspaceGen += 1
    for (const pending of this.pendingInspectorPatches.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer)
      for (const waiter of pending.waiters) waiter.resolve()
    }
    this.pendingInspectorPatches.clear()
  }

  upsertApproval(item: ApprovalItem) {
    const state = this.host.getState()
    const existing = state.approvals.find((row) => row.id === item.id)
    const resolvedAgentId = item.agentId || existing?.agentId
    const merged: ApprovalItem = resolvedAgentId ? { ...item, agentId: resolvedAgentId } : item
    const approvals = [...state.approvals.filter((row) => row.id !== item.id), merged]
    this.host.replace({ approvals })
  }

  removeApproval(id: string) {
    const state = this.host.getState()
    if (!state.approvals.some((row) => row.id === id)) return
    this.host.replace({
      approvals: state.approvals.filter((row) => row.id !== id),
    })
  }

  async refreshSessions(opts?: { refresh?: boolean }) {
    const gen = this.workspaceGen
    try {
      const fetchedRaw = await getSessionsList<SessionListItem>(opts)
      if (!fetchedRaw || gen !== this.workspaceGen) return
      const state = this.host.getState()
      const fetched = preserveSessionsWorktreeStatus(state.sessions, fetchedRaw, state.project)
      const presentIds = new Set(fetched.map((item) => item.id))

      // Hydrate Host-authoritative state + engine + title + mascot into the single store.
      this.host.hydrateAgentStates(fetched, { pruneMissing: true })

      // Prune stale pending approval cards for agents whose Host state is no longer waiting.
      const waitingByAgent = new Set<string>()
      for (const item of fetched) {
        if (item.agentState?.state === 'waiting') waitingByAgent.add(item.id)
      }
      const prunedApprovals = state.approvals.filter((row) => {
        const ownerId = row.agentId || state.agentId || ''
        if (!ownerId || !presentIds.has(ownerId)) return true
        return waitingByAgent.has(ownerId)
      })
      const approvalsChanged = prunedApprovals.length !== state.approvals.length
      const sessionsChanged = !sessionsEqual(state.sessions, fetched)
      const currentId = state.agentId
      const currentItem = currentId ? fetched.find((item) => item.id === currentId) : undefined
      const nextActiveProject = currentItem?.project?.path
        ? preserveWorktreeStatus(state.project, currentItem.project)
        : undefined
      const activeProjectChanged = Boolean(
        nextActiveProject && !isSameProjectMeta(state.project, nextActiveProject),
      )
      if (!sessionsChanged && !approvalsChanged && !activeProjectChanged) return

      const patch: Partial<SessionViewState> = {}
      if (sessionsChanged) {
        patch.sessions = fetched
      }
      if (activeProjectChanged && nextActiveProject) {
        patch.project = nextActiveProject
      }
      if (approvalsChanged) patch.approvals = prunedApprovals
      this.host.replace(patch)
      if (sessionsChanged && currentId && !fetched.some((item) => item.id === currentId)) {
        await this.host.leaveMissingSession(currentId)
      }
    } catch {
      /* host 未就绪时忽略 */
    }
  }

  async refreshApprovals() {
    const gen = this.workspaceGen
    try {
      const got = await fetchApprovalsApi()
      if (!got || gen !== this.workspaceGen) return
      const { approvalMode, approvals } = got
      const state = this.host.getState()
      const approvalsSame =
        state.approvalMode === approvalMode &&
        state.approvals.length === approvals.length &&
        state.approvals.every(
          (item, index) => item.id === approvals[index]?.id && item.agentId === approvals[index]?.agentId,
        )
      if (approvalsSame) return
      this.host.replace({ approvalMode, approvals })
    } catch {
      /* host 未就绪时忽略 */
    }
  }

  async setApprovalMode(mode: ApprovalMode) {
    const approvalMode = await postApprovalModeApi(mode)
    this.host.replace({ approvalMode })
  }

  async decideApproval(id: string, allow: boolean, opts?: { scope?: ApprovalScope; pattern?: string }) {
    await postApprovalDecisionApi(id, allow, opts)
    this.removeApproval(id)
  }

  async newSession(opts: { projectPath?: string; createProject?: boolean } = {}) {
    const created = await postCreateSessionApi(opts)
    const { id, project: rawBoundProject } = created
    markSidebarMascotFresh(id)
    const prevState = this.host.getState()
    const siblingProject = rawBoundProject?.path
      ? prevState.sessions.find(
          (item) =>
            item.project?.path === rawBoundProject.path && item.project?.worktreeStatus !== undefined,
        )?.project
      : undefined
    const boundProject = rawBoundProject
      ? preserveWorktreeStatus(siblingProject, rawBoundProject)
      : undefined
    if (!prevState.sessions.some((item) => item.id === id)) {
      const optimistic: SessionListItem = {
        id,
        title: created.title ?? '',
        eventCount: 0,
        updatedAt: Date.now(),
        ...(boundProject ? { project: boundProject } : {}),
        ...(created.mascot ? { mascot: created.mascot } : {}),
        ...(created.runtime ? { runtime: created.runtime } : {}),
        ...(created.acp ? { acp: created.acp } : {}),
      }
      this.host.replace({
        sessions: [optimistic, ...prevState.sessions],
      })
    }
    void this.refreshSessions({ refresh: true })
    await this.host.load(id, { view: 'chat' })
    const afterLoad = this.host.getState()
    if (boundProject?.path && afterLoad.agentId === id && !afterLoad.project?.path) {
      this.setProjectMeta(boundProject)
    }
    return id
  }

  async ensureSession() {
    const agentId = this.host.getState().agentId
    if (agentId) return agentId
    return this.newSession()
  }

  setProjectMeta(project?: SessionProjectSummary) {
    const state = this.host.getState()
    const agentId = state.agentId
    const listedProject = agentId
      ? state.sessions.find((item) => item.id === agentId)?.project
      : undefined
    const siblingProject =
      project?.path
        ? state.sessions.find(
            (item) =>
              item.project?.path === project.path && item.project?.worktreeStatus !== undefined,
          )?.project
        : undefined
    const baselineFromList = preserveWorktreeStatus(siblingProject, listedProject) ?? siblingProject
    const baselineProject =
      state.project?.path === project?.path
        ? preserveWorktreeStatus(baselineFromList, state.project)
        : baselineFromList
    const nextProject = preserveWorktreeStatus(baselineProject, project)
    const sameProject = isSameProjectMeta(state.project, nextProject)
    const sessionsUnchanged =
      !agentId ||
      state.sessions.every((item) => item.id !== agentId || isSameProjectMeta(item.project, nextProject))
    if (sameProject && sessionsUnchanged) return

    const sessions = agentId
      ? state.sessions.map((item) => (item.id === agentId ? { ...item, project: nextProject } : item))
      : state.sessions
    this.host.replace({ project: nextProject, sessions })
  }

  async forkCurrent(opts?: { upToSeq?: number }) {
    const agentId = this.host.getState().agentId
    if (!agentId) throw new Error('no session')
    const upToSeq =
      typeof opts?.upToSeq === 'number' && Number.isFinite(opts.upToSeq) && opts.upToSeq >= 0
        ? Math.floor(opts.upToSeq)
        : undefined
    const body = await postForkSessionApi(agentId, upToSeq)
    markSidebarMascotFresh(body.id)
    const sessions = this.host.getState().sessions
    const parent = sessions.find((item) => item.id === agentId)
    if (parent && !sessions.some((item) => item.id === body.id)) {
      const nextTitle =
        body.title?.trim() ||
        (parent.title
          ? t('session.copyTitle', { title: parent.title }, { ns: SESSION_VIEW_I18N_NS })
          : parent.title)
      this.host.replace({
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
          ...sessions,
        ],
      })
    }
    await this.host.load(body.id, { view: 'chat' })
    await this.refreshSessions({ refresh: true })
    return body.id
  }

  async setSessionPinned(id: string, pinned: boolean) {
    const prev = this.host.getState().sessions
    this.host.replace({
      sessions: prev.map((item) => (item.id === id ? { ...item, pinned } : item)),
    })
    try {
      await postPinSessionApi(id, pinned)
    } catch (error) {
      this.host.replace({ sessions: prev, error: String(error) })
      throw error
    }
    void this.refreshSessions({ refresh: true })
  }

  async setSessionTitle(id: string, title: string) {
    const next = title.trim()
    const prev = this.host.getState().sessions
    const prevTitle = prev.find((item) => item.id === id)?.title
    if (next) {
      this.host.replace({
        sessions: prev.map((item) => (item.id === id ? { ...item, title: next } : item)),
      })
      syncAgentMetadata(id, { title: next })
    }
    try {
      await patchSessionConfigApi(id, { title: next || null }, 'rename failed')
    } catch (error) {
      this.host.replace({ sessions: prev, error: String(error) })
      if (prevTitle !== undefined) syncAgentMetadata(id, { title: prevTitle })
      throw error
    }
    void this.refreshSessions({ refresh: true })
  }

  private flushInspectorPatch(id: string) {
    const pending = this.pendingInspectorPatches.get(id)
    if (!pending) return
    if (pending.timer !== null) {
      clearTimeout(pending.timer)
      pending.timer = null
    }
    this.pendingInspectorPatches.delete(id)
    const { bind: nextBind, prevSessionInspector, waiters } = pending
    const state = this.host.getState()
    if (state.agentId === id && state.sessionInspector !== nextBind) {
      this.host.replace({ sessionInspector: nextBind })
    }
    const prevChain = this.inspectorPatchChain.get(id) ?? Promise.resolve()
    const run = prevChain
      .catch(() => undefined)
      .then(() => patchSessionConfigApi(id, { inspector: nextBind ?? null }, 'inspector bind failed'))
    this.inspectorPatchChain.set(id, run)
    void run
      .then(() => {
        for (const waiter of waiters) waiter.resolve()
      })
      .catch((error) => {
        if (this.inspectorPatchChain.get(id) === run && !this.pendingInspectorPatches.has(id)) {
          if (this.host.getState().agentId === id) {
            this.host.replace({
              sessionInspector: prevSessionInspector,
              error: String(error),
            })
          } else {
            this.host.replace({ error: String(error) })
          }
        }
        for (const waiter of waiters) waiter.reject(error)
      })
      .finally(() => {
        if (this.inspectorPatchChain.get(id) === run) this.inspectorPatchChain.delete(id)
      })
  }

  async patchInspector(id: string, inspector: SessionInspectorBind) {
    const state = this.host.getState()
    const existing = this.pendingInspectorPatches.get(id)
    const current =
      existing?.bind ??
      (state.agentId === id ? state.sessionInspector : undefined) ??
      state.sessions.find((item) => item.id === id)?.inspector
    const nextBind = mergeInspectorBind(current, inspector)
    const isActiveSession = state.agentId === id

    return new Promise<void>((resolve, reject) => {
      if (existing) {
        if (existing.timer !== null) {
          clearTimeout(existing.timer)
          existing.timer = null
        }
        existing.bind = nextBind
        existing.waiters.push({ resolve, reject })
      } else {
        this.pendingInspectorPatches.set(id, {
          bind: nextBind,
          prevSessionInspector: isActiveSession ? state.sessionInspector : current,
          timer: null,
          waiters: [{ resolve, reject }],
        })
      }

      if (!isActiveSession) {
        this.flushInspectorPatch(id)
        return
      }
      const entry = this.pendingInspectorPatches.get(id)!
      entry.timer = setTimeout(() => {
        this.flushInspectorPatch(id)
      }, INSPECTOR_PATCH_DEBOUNCE_MS)
    })
  }

  async deleteSession(id: string) {
    const state = this.host.getState()
    const prevSessions = state.sessions
    const prevStatusSnapshot = removeAgentStatus(id)
    const wasActive = state.agentId === id
    const prevActiveSnapshot = wasActive
      ? {
          agentId: state.agentId,
          project: state.project,
          events: state.events,
          nodes: state.nodes,
          trajectory: state.trajectory,
          view: state.view,
          focusCallId: state.focusCallId,
          hasMoreOlder: state.hasMoreOlder,
          loadingOlder: state.loadingOlder,
          trajectoryHasMore: state.trajectoryHasMore,
          trajectoryLoading: state.trajectoryLoading,
          totalTurns: state.totalTurns,
          switchingSession: state.switchingSession,
        }
      : undefined
    this.host.dropCache(id)
    this.host.replace({
      sessions: prevSessions.filter((item) => item.id !== id),
      ...(wasActive
        ? {
            agentId: null,
            project: undefined,
            error: undefined,
            ...emptyThreadResetPatch(),
          }
        : {}),
    })

    try {
      await deleteSessionApi(id)
    } catch (error) {
      if (prevStatusSnapshot) restoreAgentStatus(prevStatusSnapshot)
      this.host.replace({
        sessions: prevSessions,
        ...(prevActiveSnapshot ?? {}),
        error: String(error),
      })
      throw error
    }

    await this.refreshSessions({ refresh: true })
    if (!wasActive) return
    const next = this.host.getState().sessions[0]?.id
    if (next) {
      await this.host.load(next, { view: 'chat' })
      return
    }
    this.host.bumpLoadGen()
    this.host.replace({
      agentId: null,
      approvals: [],
      inbox: [],
      project: undefined,
      error: undefined,
      ...emptyThreadResetPatch(),
    })
  }
}
