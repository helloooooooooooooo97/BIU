import { t } from '@biu/public-i18n'
import { mergeInspectorBind, type SessionAcpConfig, type SessionInspectorBind, type SessionRuntime } from '@biu/types/session'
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
  type SessionViewState,
} from '../session-state-helpers.ts'
import type { SessionMutationsHost } from './types.ts'

function waitingCountsEqual(a: Record<string, number>, b: Record<string, number>): boolean {
  if (a === b) return true
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (a[key] !== b[key]) return false
  }
  return true
}

function mergeWaitingCounts(
  approvals: ApprovalItem[],
  currentAgentId: string | null,
  serverCounts: Record<string, number>,
): Record<string, number> {
  const fromApprovals: Record<string, number> = {}
  for (const row of approvals) {
    const key = row.agentId || currentAgentId || ''
    if (!key) continue
    fromApprovals[key] = (fromApprovals[key] ?? 0) + 1
  }
  const out: Record<string, number> = {}
  for (const [id, count] of Object.entries(serverCounts)) {
    if (count > 0) out[id] = count
  }
  for (const [id, count] of Object.entries(fromApprovals)) {
    if (count > (out[id] ?? 0)) out[id] = count
  }
  return out
}

function pruneMapByPresentIds<T>(
  map: Record<string, T>,
  presentIds: ReadonlySet<string>,
): Record<string, T> | undefined {
  let changed = false
  const next: Record<string, T> = {}
  for (const [id, value] of Object.entries(map)) {
    if (!presentIds.has(id)) {
      changed = true
      continue
    }
    next[id] = value
  }
  return changed ? next : undefined
}

export class SessionMutationsController {
  private inspectorPatchChain = new Map<string, Promise<void>>()
  private serverWaitingCounts: Record<string, number> = {}
  private workspaceGen = 0

  constructor(private readonly host: SessionMutationsHost) {}

  resetWorkspace() {
    this.workspaceGen += 1
    this.serverWaitingCounts = {}
  }

  dropAgentWaiting(agentId: string) {
    if (agentId) delete this.serverWaitingCounts[agentId]
  }

  upsertApproval(item: ApprovalItem) {
    const state = this.host.getState()
    const existing = state.approvals.find((row) => row.id === item.id)
    const resolvedAgentId = item.agentId || existing?.agentId
    const merged: ApprovalItem = resolvedAgentId ? { ...item, agentId: resolvedAgentId } : item
    const approvals = [...state.approvals.filter((row) => row.id !== item.id), merged]
    const waitingAgents = mergeWaitingCounts(approvals, state.agentId, this.serverWaitingCounts)
    this.host.replace({
      approvals,
      ...(waitingCountsEqual(state.waitingAgents, waitingAgents) ? {} : { waitingAgents }),
    })
  }

  removeApproval(id: string, opts?: { agentId?: string; count?: number }) {
    const state = this.host.getState()
    const existing = state.approvals.find((row) => row.id === id)
    const targetAgentId =
      opts?.agentId ?? existing?.agentId ?? (existing ? (state.agentId ?? undefined) : undefined)
    const approvals = existing ? state.approvals.filter((row) => row.id !== id) : state.approvals
    if (targetAgentId) {
      if (typeof opts?.count === 'number' && Number.isFinite(opts.count)) {
        const nextCount = Math.max(0, Math.floor(opts.count))
        if (nextCount > 0) this.serverWaitingCounts[targetAgentId] = nextCount
        else delete this.serverWaitingCounts[targetAgentId]
      } else if (this.serverWaitingCounts[targetAgentId]) {
        const decremented = this.serverWaitingCounts[targetAgentId]! - 1
        if (decremented > 0) this.serverWaitingCounts[targetAgentId] = decremented
        else delete this.serverWaitingCounts[targetAgentId]
      }
    }
    const waitingAgents = mergeWaitingCounts(approvals, state.agentId, this.serverWaitingCounts)
    const waitingChanged = !waitingCountsEqual(state.waitingAgents, waitingAgents)
    if (!existing && !waitingChanged) return
    this.host.replace({
      ...(existing ? { approvals } : {}),
      ...(waitingChanged ? { waitingAgents } : {}),
    })
  }

  setAgentWaitingApprovals(agentId: string, count: number) {
    const id = agentId.trim()
    if (!id) return
    const safeCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
    if (safeCount > 0) this.serverWaitingCounts[id] = safeCount
    else delete this.serverWaitingCounts[id]

    const state = this.host.getState()
    const approvals =
      safeCount === 0 && state.approvals.some((row) => row.agentId === id)
        ? state.approvals.filter((row) => row.agentId !== id)
        : state.approvals
    const waitingAgents = mergeWaitingCounts(approvals, state.agentId, this.serverWaitingCounts)
    const approvalsChanged = approvals !== state.approvals
    const waitingChanged = !waitingCountsEqual(state.waitingAgents, waitingAgents)
    if (!approvalsChanged && !waitingChanged) return
    this.host.replace({
      ...(approvalsChanged ? { approvals } : {}),
      ...(waitingChanged ? { waitingAgents } : {}),
    })
  }

  /** 本地乐观更新指定代理的 runtime / acp 字段，使侧边栏图标与输入框 0ms 同步切换。 */
  patchSessionRuntimeOptimistic(agentId: string, runtime: SessionRuntime, acp?: SessionAcpConfig | null) {
    const state = this.host.getState()
    let changed = false
    const sessions = state.sessions.map((item) => {
      if (item.id !== agentId) return item
      changed = true
      if (runtime === 'acp' && acp) {
        return { ...item, runtime: 'acp' as const, acp }
      }
      const rest = { ...item, runtime: 'native' as const }
      delete rest.acp
      return rest
    })
    if (changed) {
      this.host.replace({ sessions })
    }
  }

  async refreshSessions(opts?: { refresh?: boolean }) {
    const gen = this.workspaceGen
    try {
      const fetched = await getSessionsList<SessionListItem>(opts)
      if (!fetched || gen !== this.workspaceGen) return
      const next = this.host.forgetStaleListBusy(fetched)
      const busyAgents = this.host.syncBusyFromSessions(next)
      const state = this.host.getState()
      const presentIds = new Set(next.map((item) => item.id))
      const nextServerWaiting: Record<string, number> = {}
      for (const item of next) {
        if (typeof item.waitingApprovals === 'number' && item.waitingApprovals > 0) {
          nextServerWaiting[item.id] = Math.floor(item.waitingApprovals)
        }
      }
      this.serverWaitingCounts = nextServerWaiting
      const prunedApprovals = state.approvals.filter((row) => {
        const ownerId = row.agentId || state.agentId || ''
        if (!ownerId || !presentIds.has(ownerId)) return true
        return (nextServerWaiting[ownerId] ?? 0) > 0
      })
      const approvalsChanged = prunedApprovals.length !== state.approvals.length
      const nextApprovals = approvalsChanged ? prunedApprovals : state.approvals
      const mergedWaiting = mergeWaitingCounts(nextApprovals, state.agentId, this.serverWaitingCounts)
      const prunedWaiting = pruneMapByPresentIds(mergedWaiting, presentIds) ?? mergedWaiting
      const waitingChanged = !waitingCountsEqual(state.waitingAgents, prunedWaiting)
      const prunedErrors = pruneMapByPresentIds(state.errorAgents, presentIds)
      const prunedReviews = pruneMapByPresentIds(state.reviewAgents, presentIds)
      const sessionsChanged = !sessionsEqual(state.sessions, next)
      if (!sessionsChanged && !busyAgents && !waitingChanged && !approvalsChanged && !prunedErrors && !prunedReviews) {
        return
      }
      const patch: Partial<SessionViewState> = {}
      const currentId = state.agentId
      if (sessionsChanged) {
        patch.sessions = next
        const currentItem = currentId ? next.find((item) => item.id === currentId) : undefined
        if (currentItem?.project?.path && !state.project?.path) {
          patch.project = currentItem.project
        }
      }
      if (busyAgents) {
        patch.busyAgents = busyAgents
        if (currentId) {
          const running = Boolean(busyAgents[currentId])
          patch.agentStatus = running ? 'running' : 'idle'
          patch.pending = running
        }
      }
      if (approvalsChanged) patch.approvals = nextApprovals
      if (waitingChanged) patch.waitingAgents = prunedWaiting
      if (prunedErrors) patch.errorAgents = prunedErrors
      if (prunedReviews) patch.reviewAgents = prunedReviews
      this.host.replace(patch)
      if (sessionsChanged && currentId && !next.some((item) => item.id === currentId)) {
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
      const waitingAgents = mergeWaitingCounts(approvals, state.agentId, this.serverWaitingCounts)
      const waitingChanged = !waitingCountsEqual(state.waitingAgents, waitingAgents)
      const approvalsSame =
        state.approvalMode === approvalMode &&
        state.approvals.length === approvals.length &&
        state.approvals.every(
          (item, index) => item.id === approvals[index]?.id && item.agentId === approvals[index]?.agentId,
        )
      if (approvalsSame && !waitingChanged) {
        return
      }
      this.host.replace({
        approvalMode,
        approvals,
        ...(waitingChanged ? { waitingAgents } : {}),
      })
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
    // 先刷新列表再 load，确保 load() 读取到已绑定的 listedProject，避免 project=undefined 触发 projectView 回写把新会话清空进「未分组」。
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

  setProjectMeta(project?: { name: string; path?: string; boundAt: number }) {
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
    if (next) {
      this.host.replace({
        sessions: prev.map((item) => (item.id === id ? { ...item, title: next } : item)),
      })
    }
    try {
      await patchSessionConfigApi(id, { title: next || null }, 'rename failed')
    } catch (error) {
      this.host.replace({ sessions: prev, error: String(error) })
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
    const prevBusyAgents = state.busyAgents
    const prevWaitingAgents = state.waitingAgents
    const prevErrorAgents = state.errorAgents
    const prevReviewAgents = state.reviewAgents
    const prevAgentStates = state.agentStates
    const prevServerWaiting = this.serverWaitingCounts[id]
    const wasActive = state.agentId === id
    const prevActiveSnapshot = wasActive
      ? {
          agentId: state.agentId,
          pending: state.pending,
          agentStatus: state.agentStatus,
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
    // 乐观更新：先从侧栏拿掉，避免等网络才「卡一下消失」
    this.host.dropCache(id)
    delete this.serverWaitingCounts[id]
    const busyAgents = { ...state.busyAgents }
    delete busyAgents[id]
    const waitingAgents = { ...state.waitingAgents }
    delete waitingAgents[id]
    const errorAgents = { ...state.errorAgents }
    delete errorAgents[id]
    const reviewAgents = { ...state.reviewAgents }
    delete reviewAgents[id]
    this.host.replace({
      sessions: prevSessions.filter((item) => item.id !== id),
      busyAgents,
      waitingAgents,
      errorAgents,
      reviewAgents,
      ...(wasActive
        ? {
            agentId: null,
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
      if (prevServerWaiting !== undefined) {
        this.serverWaitingCounts[id] = prevServerWaiting
      }
      this.host.replace({
        sessions: prevSessions,
        busyAgents: prevBusyAgents,
        waitingAgents: prevWaitingAgents,
        errorAgents: prevErrorAgents,
        reviewAgents: prevReviewAgents,
        agentStates: prevAgentStates,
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
      pending: false,
      agentStatus: 'idle',
      inbox: [],
      project: undefined,
      error: undefined,
      ...emptyThreadResetPatch(),
    })
  }
}
