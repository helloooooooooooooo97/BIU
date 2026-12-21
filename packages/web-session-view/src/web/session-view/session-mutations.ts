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
  sessionsEqual,
  type ApprovalItem,
  type ApprovalMode,
  type ApprovalScope,
  type SessionListItem,
  type SessionProjectSummary,
  type SessionViewState,
} from '../session-state-helpers.ts'
import type { SessionMutationsHost } from './types.ts'

export class SessionMutationsController {
  private inspectorPatchChain = new Map<string, Promise<void>>()
  private workspaceGen = 0

  constructor(private readonly host: SessionMutationsHost) {}

  resetWorkspace() {
    this.workspaceGen += 1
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
      const fetched = await getSessionsList<SessionListItem>(opts)
      if (!fetched || gen !== this.workspaceGen) return
      const state = this.host.getState()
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
      if (!sessionsChanged && !approvalsChanged) return

      const patch: Partial<SessionViewState> = {}
      const currentId = state.agentId
      if (sessionsChanged) {
        patch.sessions = fetched
        const currentItem = currentId ? fetched.find((item) => item.id === currentId) : undefined
        if (currentItem?.project?.path && !state.project?.path) {
          patch.project = currentItem.project
        }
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
    const { id, project: boundProject } = await postCreateSessionApi(opts)
    markSidebarMascotFresh(id)
    await this.refreshSessions({ refresh: true })
    if (boundProject?.path) {
      const sessions = this.host.getState().sessions
      const listed = sessions.find((item) => item.id === id)
      if (listed && listed.project?.path !== boundProject.path) {
        this.host.replace({
          sessions: sessions.map((item) => (item.id === id ? { ...item, project: boundProject } : item)),
        })
      }
    }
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
    const sameProject = isSameProjectMeta(state.project, project)
    const agentId = state.agentId
    const sessionsUnchanged =
      !agentId ||
      state.sessions.every((item) => item.id !== agentId || isSameProjectMeta(item.project, project))
    if (sameProject && sessionsUnchanged) return

    const sessions = agentId
      ? state.sessions.map((item) => (item.id === agentId ? { ...item, project } : item))
      : state.sessions
    this.host.replace({ project, sessions })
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

  async patchInspector(id: string, inspector: SessionInspectorBind) {
    const state = this.host.getState()
    const prev = state.sessions
    const prevSessionInspector = state.sessionInspector
    const current =
      (state.agentId === id ? state.sessionInspector : undefined) ??
      prev.find((item) => item.id === id)?.inspector
    const nextBind = mergeInspectorBind(current, inspector)
    this.host.replace({
      sessions: prev.map((item) => (item.id === id ? { ...item, inspector: nextBind } : item)),
      ...(state.agentId === id ? { sessionInspector: nextBind } : {}),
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
        this.host.replace({
          sessions: prev,
          ...(this.host.getState().agentId === id ? { sessionInspector: prevSessionInspector } : {}),
          error: String(error),
        })
      }
      throw error
    } finally {
      if (this.inspectorPatchChain.get(id) === run) this.inspectorPatchChain.delete(id)
    }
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
