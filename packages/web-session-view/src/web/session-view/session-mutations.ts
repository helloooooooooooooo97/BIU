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
  clearAgentAttentionPatch,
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

export class SessionMutationsController {
  private inspectorPatchChain = new Map<string, Promise<void>>()

  constructor(private readonly host: SessionMutationsHost) {}

  upsertApproval(item: ApprovalItem) {
    const approvals = [...this.host.getState().approvals.filter((row) => row.id !== item.id), item]
    this.host.replace({ approvals })
  }

  removeApproval(id: string) {
    this.host.replace({ approvals: this.host.getState().approvals.filter((row) => row.id !== id) })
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
    try {
      const fetched = await getSessionsList<SessionListItem>(opts)
      if (!fetched) return
      const next = this.host.forgetStaleListBusy(fetched)
      const busyAgents = this.host.syncBusyFromSessions(next)
      const state = this.host.getState()
      const sessionsChanged = !sessionsEqual(state.sessions, next)
      if (!sessionsChanged && !busyAgents) return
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
      this.host.replace(patch)
      if (sessionsChanged && currentId && !next.some((item) => item.id === currentId)) {
        await this.host.leaveMissingSession(currentId)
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
      const state = this.host.getState()
      if (
        state.approvalMode === approvalMode &&
        state.approvals.length === approvals.length &&
        state.approvals.every(
          (item, index) => item.id === approvals[index]?.id && item.agentId === approvals[index]?.agentId,
        )
      ) {
        return
      }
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
    const wasActive = state.agentId === id
    // 乐观更新：先从侧栏拿掉，避免等网络才「卡一下消失」
    this.host.dropCache(id)
    const busyAgents = { ...state.busyAgents }
    delete busyAgents[id]
    this.host.replace({
      sessions: prevSessions.filter((item) => item.id !== id),
      busyAgents,
      ...clearAgentAttentionPatch(state, id),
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
      this.host.replace({ sessions: prevSessions, error: String(error) })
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
