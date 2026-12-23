import { t } from '@biu/public-i18n'
import { KeyedSingleflight, registerWorkspaceCache } from '@biu/web-client/cache'
import { callApiResult } from '@biu/web-client/typed-api'
import { SESSION_CONTRACTS, type ContractBody } from '@biu/types/api-contracts'
import type { HostAgentStateSnapshot, SessionGoal } from '@biu/types/session'
import { SESSION_VIEW_I18N_NS, ensureSessionViewLocales } from './locales/index.ts'
import { invalidateSessionTurnsCache } from './session-seed.ts'
import type { DerivedMessage, SessionEvent } from './session-project.ts'

ensureSessionViewLocales()
import type {
  ApprovalItem,
  ApprovalMode,
  ApprovalScope,
  InboxQueueItem,
  SessionListItem,
  SessionPayload,
  SessionProjectSummary,
  TrajectoryPayload,
  UsageTrend,
  UsageTrendPoint,
} from './session-state-helpers.ts'

const SESSION_INBOX_HOLD_MS = 800
const sessionInboxSingleflight = new KeyedSingleflight<string, InboxQueueItem[] | null>()

export function invalidateSessionInboxCache(agentId?: string): void {
  if (agentId) {
    sessionInboxSingleflight.delete(agentId)
    return
  }
  sessionInboxSingleflight.clear()
}

registerWorkspaceCache('web-session-view-inbox', () => {
  sessionInboxSingleflight.clear()
})

function sessionErrorMessage(body: Record<string, unknown>, fallback: string): string {
  return typeof body.error === 'string' && body.error ? body.error : fallback
}

function normalizeApprovalMode(mode: unknown): ApprovalMode {
  return mode === 'hold' || mode === 'accept-edits' ? mode : 'auto'
}

export async function fetchApprovalsApi(): Promise<{
  approvalMode: ApprovalMode
  approvals: ApprovalItem[]
} | null> {
  const res = await callApiResult(SESSION_CONTRACTS.listApprovals)
  if (!res.ok) return null
  return {
    approvalMode: normalizeApprovalMode(res.data.mode),
    approvals: Array.isArray(res.data.pending) ? (res.data.pending as ApprovalItem[]) : [],
  }
}

export async function postApprovalModeApi(mode: ApprovalMode): Promise<ApprovalMode> {
  const res = await callApiResult(SESSION_CONTRACTS.setApprovalMode, {
    body: { mode },
  })
  if (!res.ok) throw new Error('failed to set approval mode')
  return normalizeApprovalMode(res.data.mode)
}

export async function postApprovalDecisionApi(
  id: string,
  allow: boolean,
  opts?: { scope?: ApprovalScope; pattern?: string },
): Promise<void> {
  const pattern = opts?.pattern?.trim()
  await callApiResult(SESSION_CONTRACTS.decideApproval, {
    params: { id },
    body: {
      allow,
      ...(opts?.scope ? { scope: opts.scope } : {}),
      ...(pattern ? { pattern } : {}),
    },
    allowEmptyResponse: true,
  })
}

export async function postCreateSessionApi(opts: {
  projectPath?: string
  createProject?: boolean
}): Promise<{
  id: string
  title?: string
  mascot?: SessionListItem['mascot']
  project?: SessionProjectSummary
  runtime?: SessionListItem['runtime']
  acp?: SessionListItem['acp']
}> {
  const projectPath = opts.projectPath?.trim()
  const createProject = opts.createProject !== false
  const res = await callApiResult(SESSION_CONTRACTS.create, {
    body: projectPath ? { projectPath, createProject } : {},
  })
  if (!res.ok || !res.data.id) {
    throw new Error(
      sessionErrorMessage(res.ok ? res.data : res.body, t('error.createSession', undefined, { ns: SESSION_VIEW_I18N_NS })),
    )
  }
  const raw = res.data as {
    id: string
    title?: string
    mascot?: SessionListItem['mascot']
    project?: SessionProjectSummary
    config?: { title?: string; runtime?: SessionListItem['runtime']; acp?: SessionListItem['acp'] }
  }
  let boundProject = raw.project
  if (projectPath && !boundProject?.path) {
    // 兼容旧版未在 POST /api/agents 中绑定项目的服务端；绑定失败时回滚删除刚建的空会话，避免落入「未分组」。
    const bind = await callApiResult(SESSION_CONTRACTS.bindProject, {
      params: { id: res.data.id },
      body: { path: projectPath, create: createProject },
    })
    if (!bind.ok) {
      await callApiResult(SESSION_CONTRACTS.remove, {
        params: { id: res.data.id },
        allowEmptyResponse: true,
      }).catch(() => undefined)
      throw new Error(
        sessionErrorMessage(bind.body, t('error.bindProject', { status: bind.status }, { ns: SESSION_VIEW_I18N_NS })),
      )
    }
    boundProject = bind.data.project
  }
  const title = raw.title?.trim() || raw.config?.title?.trim() || undefined
  const runtime = raw.config?.runtime === 'acp' ? ('acp' as const) : undefined
  const acp = raw.config?.acp
  return {
    id: raw.id,
    ...(title ? { title } : {}),
    ...(raw.mascot ? { mascot: raw.mascot } : {}),
    ...(boundProject ? { project: boundProject } : {}),
    ...(runtime ? { runtime } : {}),
    ...(acp ? { acp } : {}),
  }
}

export async function fetchOlderSessionEventsApi(
  agentId: string,
  beforeSeq: number,
  turns: number,
): Promise<SessionPayload> {
  const res = await callApiResult(SESSION_CONTRACTS.events, {
    params: { id: agentId },
    query: { beforeSeq, turns },
  })
  if (!res.ok) throw new Error(t('error.loadOlderEvents', { status: res.status }, { ns: SESSION_VIEW_I18N_NS }))
  return res.data as unknown as SessionPayload
}

export async function fetchSessionTrajectoryApi(
  agentId: string,
  opts: { turns: number; beforeSeq?: number },
): Promise<{ ok: boolean; status: number; body?: TrajectoryPayload }> {
  const res = await callApiResult(SESSION_CONTRACTS.trajectory, {
    params: { id: agentId },
    query: {
      ...(opts.beforeSeq != null ? { beforeSeq: opts.beforeSeq } : {}),
      turns: opts.turns,
    },
  })
  if (!res.ok) return { ok: false, status: res.status }
  return { ok: true, status: res.status, body: res.data as unknown as TrajectoryPayload }
}

export async function fetchSessionEventDetailApi(
  agentId: string,
  seq: number,
): Promise<SessionEvent | null> {
  const res = await callApiResult(SESSION_CONTRACTS.eventDetail, {
    params: { id: agentId, seq: String(seq) },
  })
  if (!res.ok) throw new Error(t('error.loadEvent', { status: res.status }, { ns: SESSION_VIEW_I18N_NS }))
  return (res.data.event as unknown as SessionEvent | undefined) ?? null
}

export async function fetchSessionUsageTrendApi(agentId: string): Promise<UsageTrend> {
  const res = await callApiResult(SESSION_CONTRACTS.usageTrend, {
    params: { id: agentId },
  })
  if (!res.ok) throw new Error(t('error.loadUsageTrend', { status: res.status }, { ns: SESSION_VIEW_I18N_NS }))
  return {
    points: Array.isArray(res.data.points) ? (res.data.points as UsageTrendPoint[]) : [],
    compactions: Array.isArray(res.data.compactions) ? res.data.compactions : [],
  }
}

export async function fetchSessionEventRequestApi(
  agentId: string,
  seq: number,
): Promise<{ messages: DerivedMessage[]; toolsTokens: number }> {
  const res = await callApiResult(SESSION_CONTRACTS.eventRequest, {
    params: { id: agentId, seq: String(seq) },
  })
  if (!res.ok) throw new Error(t('error.loadRequest', { status: res.status }, { ns: SESSION_VIEW_I18N_NS }))
  return {
    messages: Array.isArray(res.data.messages) ? (res.data.messages as DerivedMessage[]) : [],
    toolsTokens: typeof res.data.toolsTokens === 'number' ? res.data.toolsTokens : 0,
  }
}

export async function postForkSessionApi(
  agentId: string,
  upToSeq?: number,
): Promise<{ id: string; title?: string; mascot?: SessionListItem['mascot'] }> {
  const res = await callApiResult(
    SESSION_CONTRACTS.fork,
    upToSeq != null
      ? { params: { id: agentId }, body: { upToSeq } }
      : { params: { id: agentId } },
  )
  if (!res.ok || !res.data.id) {
    throw new Error(sessionErrorMessage(res.ok ? res.data : res.body, 'fork failed'))
  }
  return {
    id: res.data.id,
    title: res.data.title,
    mascot: res.data.mascot as SessionListItem['mascot'],
  }
}

export async function postPinSessionApi(id: string, pinned: boolean): Promise<void> {
  const res = await callApiResult(SESSION_CONTRACTS.pin, {
    params: { id },
    body: { pinned },
    allowEmptyResponse: true,
  })
  if (!res.ok) throw new Error(`pin failed HTTP ${res.status}`)
}

export async function patchSessionConfigApi(
  id: string,
  patch: ContractBody<typeof SESSION_CONTRACTS.updateConfig>,
  errorPrefix?: string,
): Promise<void> {
  const res = await callApiResult(SESSION_CONTRACTS.updateConfig, {
    params: { id },
    body: patch,
    allowEmptyResponse: true,
  })
  if (!res.ok) {
    throw new Error(
      errorPrefix
        ? `${errorPrefix} HTTP ${res.status}`
        : t('error.saveConfig', { status: res.status }, { ns: SESSION_VIEW_I18N_NS }),
    )
  }
}

export async function deleteSessionApi(id: string): Promise<void> {
  invalidateSessionInboxCache(id)
  invalidateSessionTurnsCache(id)
  const res = await callApiResult(SESSION_CONTRACTS.remove, {
    params: { id },
    allowEmptyResponse: true,
  })
  if (!res.ok) {
    throw new Error(
      sessionErrorMessage(res.body, t('error.deleteSession', { status: res.status }, { ns: SESSION_VIEW_I18N_NS })),
    )
  }
}

export async function postSessionMessageApi(
  agentId: string,
  body: Record<string, unknown>,
): Promise<{
  ok: boolean
  status: number
  data: {
    error?: string
    agentId?: string
    text?: string
    agentState?: HostAgentStateSnapshot
    queued?: boolean
    inbox?: InboxQueueItem[]
  }
}> {
  invalidateSessionInboxCache(agentId)
  invalidateSessionTurnsCache(agentId)
  const res = await callApiResult(SESSION_CONTRACTS.sendMessage, {
    params: { id: agentId },
    body,
  })
  invalidateSessionInboxCache(agentId)
  const data = (res.ok ? res.data : res.body) as {
    error?: string
    agentId?: string
    text?: string
    agentState?: HostAgentStateSnapshot
    queued?: boolean
    inbox?: InboxQueueItem[]
  }
  return {
    ok: res.ok,
    status: res.status,
    data,
  }
}

export async function postDropInboxItemApi(
  agentId: string,
  itemId: string,
): Promise<{ ok: boolean; status: number; data: { error?: string; inbox?: InboxQueueItem[] } }> {
  invalidateSessionInboxCache(agentId)
  const res = await callApiResult(SESSION_CONTRACTS.dropInboxItem, {
    params: { id: agentId },
    body: { id: itemId },
  })
  invalidateSessionInboxCache(agentId)
  return {
    ok: res.ok,
    status: res.status,
    data: (res.ok ? res.data : res.body) as { error?: string; inbox?: InboxQueueItem[] },
  }
}

export async function postPatchInboxItemApi(
  agentId: string,
  itemId: string,
  text: string,
): Promise<{ ok: boolean; status: number; data: { error?: string; inbox?: InboxQueueItem[] } }> {
  invalidateSessionInboxCache(agentId)
  const res = await callApiResult(SESSION_CONTRACTS.patchInboxItem, {
    params: { id: agentId },
    body: { id: itemId, text },
  })
  invalidateSessionInboxCache(agentId)
  return {
    ok: res.ok,
    status: res.status,
    data: (res.ok ? res.data : res.body) as { error?: string; inbox?: InboxQueueItem[] },
  }
}

export async function fetchSessionInboxApi(
  agentId: string,
  opts?: { refresh?: boolean },
): Promise<InboxQueueItem[] | null> {
  if (!agentId) return null
  if (opts?.refresh) sessionInboxSingleflight.delete(agentId)
  return sessionInboxSingleflight.run(
    agentId,
    async () => {
      const res = await callApiResult(SESSION_CONTRACTS.getInbox, {
        params: { id: agentId },
      })
      if (!res.ok) return null
      return Array.isArray(res.data.inbox) ? (res.data.inbox as InboxQueueItem[]) : []
    },
    {
      holdMs: SESSION_INBOX_HOLD_MS,
      shouldHold: (got) => got !== null,
    },
  ) as Promise<InboxQueueItem[] | null>
}

export async function postCancelSessionApi(agentId: string): Promise<HostAgentStateSnapshot | undefined> {
  invalidateSessionInboxCache(agentId)
  invalidateSessionTurnsCache(agentId)
  const res = await callApiResult(SESSION_CONTRACTS.cancel, {
    params: { id: agentId },
    allowEmptyResponse: true,
  }).catch(() => null)
  return res?.ok ? (res.data.agentState as HostAgentStateSnapshot | undefined) : undefined
}

export async function postControlGoalApi(
  agentId: string,
  action: 'pause' | 'resume' | 'clear',
): Promise<{ ok: boolean; data: { error?: string; goal?: SessionGoal | null; agentState?: HostAgentStateSnapshot } }> {
  const res = await callApiResult(SESSION_CONTRACTS.controlGoal, {
    params: { id: agentId },
    body: { action },
  })
  return {
    ok: res.ok,
    data: (res.ok ? res.data : res.body) as {
      error?: string
      goal?: SessionGoal | null
      agentState?: HostAgentStateSnapshot
    },
  }
}

export async function postFlushInboxApi(
  agentId: string,
): Promise<{
  ok: boolean
  status: number
  data: { error?: string; flushed?: boolean; inbox?: InboxQueueItem[] }
}> {
  invalidateSessionInboxCache(agentId)
  invalidateSessionTurnsCache(agentId)
  const res = await callApiResult(SESSION_CONTRACTS.flushInbox, {
    params: { id: agentId },
  })
  invalidateSessionInboxCache(agentId)
  return {
    ok: res.ok,
    status: res.status,
    data: (res.ok ? res.data : res.body) as {
      error?: string
      flushed?: boolean
      inbox?: InboxQueueItem[]
    },
  }
}

export async function postSteerInboxApi(
  agentId: string,
  itemId?: string,
): Promise<{
  ok: boolean
  status: number
  data: { error?: string; steered?: boolean; inbox?: InboxQueueItem[] }
}> {
  invalidateSessionInboxCache(agentId)
  const res = await callApiResult(SESSION_CONTRACTS.steerInbox, {
    params: { id: agentId },
    body: itemId ? { id: itemId } : {},
  })
  invalidateSessionInboxCache(agentId)
  return {
    ok: res.ok,
    status: res.status,
    data: (res.ok ? res.data : res.body) as {
      error?: string
      steered?: boolean
      inbox?: InboxQueueItem[]
    },
  }
}
