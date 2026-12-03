import { apiFetch } from '@biu/biu-ui/api-client'
import type { SessionGoal, SessionInspectorBind } from '@biu/type-session'
import type { DerivedMessage, SessionEvent } from './session-project.ts'
import type {
  ApprovalItem,
  ApprovalMode,
  InboxQueueItem,
  SessionListItem,
  SessionPayload,
  TrajectoryPayload,
  UsageTrend,
  UsageTrendPoint,
} from './session-state-helpers.ts'

export async function fetchApprovalsApi(): Promise<{
  approvalMode: ApprovalMode
  approvals: ApprovalItem[]
} | null> {
  const res = await apiFetch('/api/approvals')
  if (!res.ok) return null
  const body = (await res.json()) as {
    mode?: ApprovalMode
    pending?: ApprovalItem[]
  }
  return {
    approvalMode: body.mode === 'hold' ? 'hold' : 'auto',
    approvals: Array.isArray(body.pending) ? body.pending : [],
  }
}

export async function postApprovalModeApi(mode: ApprovalMode): Promise<ApprovalMode> {
  const res = await apiFetch('/api/approvals/mode', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode }),
  })
  const body = (await res.json()) as { mode?: ApprovalMode }
  if (!res.ok) throw new Error('failed to set approval mode')
  return body.mode === 'hold' ? 'hold' : 'auto'
}

export async function postApprovalDecisionApi(id: string, allow: boolean): Promise<void> {
  await apiFetch(`/api/approvals/${id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ allow }),
  })
}

export async function postCreateSessionApi(opts: {
  projectPath?: string
  createProject?: boolean
}): Promise<{ id: string; project?: { name: string; path?: string; boundAt: number } }> {
  const projectPath = opts.projectPath?.trim()
  const createProject = opts.createProject !== false
  const res = await apiFetch('/api/agents', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(projectPath ? { projectPath, createProject } : {}),
  })
  const body = (await res.json().catch(() => ({}))) as {
    id?: string
    project?: { name: string; path?: string; boundAt: number }
    error?: string
  }
  if (!res.ok || !body.id) throw new Error(body.error || '无法创建 session')
  let boundProject = body.project
  if (projectPath && !boundProject?.path) {
    // 兼容旧版未在 POST /api/agents 中绑定项目的服务端；绑定失败时回滚删除刚建的空会话，避免落入「未分组」。
    const bind = await apiFetch(`/api/agents/${body.id}/project`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: projectPath, create: createProject }),
    })
    const bindBody = (await bind.json().catch(() => ({}))) as {
      project?: { name: string; path?: string; boundAt: number }
      error?: string
    }
    if (!bind.ok) {
      await apiFetch(`/api/agents/${body.id}`, { method: 'DELETE' }).catch(() => undefined)
      throw new Error(bindBody.error || `绑定项目失败：${bind.status}`)
    }
    boundProject = bindBody.project
  }
  return { id: body.id, project: boundProject }
}

export async function fetchOlderSessionEventsApi(
  sessionId: string,
  beforeSeq: number,
  turns: number,
): Promise<SessionPayload> {
  const res = await apiFetch(`/api/agents/${sessionId}/events?beforeSeq=${beforeSeq}&turns=${turns}`)
  if (!res.ok) throw new Error(`加载更早事件失败：${res.status}`)
  return (await res.json()) as SessionPayload
}

export async function fetchSessionTrajectoryApi(
  sessionId: string,
  opts: { turns: number; beforeSeq?: number },
): Promise<{ ok: boolean; status: number; body?: TrajectoryPayload }> {
  const query =
    opts.beforeSeq != null
      ? `beforeSeq=${opts.beforeSeq}&turns=${opts.turns}`
      : `turns=${opts.turns}`
  const res = await apiFetch(`/api/agents/${sessionId}/trajectory?${query}`)
  if (!res.ok) return { ok: false, status: res.status }
  return { ok: true, status: res.status, body: (await res.json()) as TrajectoryPayload }
}

export async function fetchSessionEventDetailApi(
  sessionId: string,
  seq: number,
): Promise<SessionEvent | null> {
  const res = await apiFetch(`/api/agents/${sessionId}/events/${seq}`)
  if (!res.ok) throw new Error(`加载事件失败：${res.status}`)
  const body = (await res.json()) as { event?: SessionEvent }
  return body.event ?? null
}

export async function fetchSessionUsageTrendApi(sessionId: string): Promise<UsageTrend> {
  const res = await apiFetch(`/api/agents/${sessionId}/usage-trend`)
  if (!res.ok) throw new Error(`加载 usage 趋势失败：${res.status}`)
  const body = (await res.json()) as { points?: UsageTrendPoint[]; compactions?: number[] }
  return {
    points: Array.isArray(body.points) ? body.points : [],
    compactions: Array.isArray(body.compactions) ? body.compactions : [],
  }
}

export async function fetchSessionEventRequestApi(
  sessionId: string,
  seq: number,
): Promise<{ messages: DerivedMessage[]; toolsTokens: number }> {
  const res = await apiFetch(`/api/agents/${sessionId}/events/${seq}/request`)
  if (!res.ok) throw new Error(`加载 request 失败：${res.status}`)
  const body = (await res.json()) as { messages?: DerivedMessage[]; toolsTokens?: number }
  return {
    messages: Array.isArray(body.messages) ? body.messages : [],
    toolsTokens: typeof body.toolsTokens === 'number' ? body.toolsTokens : 0,
  }
}

export async function postForkSessionApi(
  sessionId: string,
  upToSeq?: number,
): Promise<{ id: string; title?: string; mascot?: SessionListItem['mascot'] }> {
  const res = await apiFetch(
    `/api/agents/${sessionId}/fork`,
    upToSeq != null
      ? {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ upToSeq }),
        }
      : { method: 'POST' },
  )
  const body = (await res.json()) as {
    id?: string
    title?: string
    error?: string
    mascot?: SessionListItem['mascot']
  }
  if (!res.ok || !body.id) throw new Error(body.error || 'fork failed')
  return { id: body.id, title: body.title, mascot: body.mascot }
}

export async function postPinSessionApi(id: string, pinned: boolean): Promise<void> {
  const res = await apiFetch(`/api/agents/${id}/pin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pinned }),
  })
  if (!res.ok) throw new Error(`pin failed HTTP ${res.status}`)
}

export async function patchSessionConfigApi(
  id: string,
  patch: { title?: string | null; inspector?: SessionInspectorBind | null },
  errorPrefix: string,
): Promise<void> {
  const res = await apiFetch(`/api/agents/${id}/config`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  })
  if (!res.ok) throw new Error(`${errorPrefix} HTTP ${res.status}`)
}

export async function deleteSessionApi(id: string): Promise<void> {
  const res = await apiFetch(`/api/agents/${id}`, { method: 'DELETE' })
  const body = (await res.json()) as { ok?: boolean; error?: string }
  if (!res.ok) throw new Error(body.error || `删除失败：${res.status}`)
}

export async function postSessionMessageApi(
  sessionId: string,
  body: Record<string, unknown>,
): Promise<{
  ok: boolean
  status: number
  data: {
    error?: string
    sessionId?: string
    text?: string
    busy?: boolean
    queued?: boolean
    inbox?: InboxQueueItem[]
  }
}> {
  const res = await apiFetch(`/api/agents/${sessionId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = (await res.json()) as {
    error?: string
    sessionId?: string
    text?: string
    busy?: boolean
    queued?: boolean
    inbox?: InboxQueueItem[]
  }
  return { ok: res.ok, status: res.status, data }
}

export async function postDropInboxItemApi(
  sessionId: string,
  itemId: string,
): Promise<{ ok: boolean; status: number; data: { error?: string; inbox?: InboxQueueItem[] } }> {
  const res = await apiFetch(`/api/agents/${sessionId}/inbox/drop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: itemId }),
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string; inbox?: InboxQueueItem[] }
  return { ok: res.ok, status: res.status, data }
}

export async function postPatchInboxItemApi(
  sessionId: string,
  itemId: string,
  text: string,
): Promise<{ ok: boolean; status: number; data: { error?: string; inbox?: InboxQueueItem[] } }> {
  const res = await apiFetch(`/api/agents/${sessionId}/inbox/patch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: itemId, text }),
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string; inbox?: InboxQueueItem[] }
  return { ok: res.ok, status: res.status, data }
}

export async function fetchSessionInboxApi(sessionId: string): Promise<InboxQueueItem[] | null> {
  const res = await apiFetch(`/api/agents/${sessionId}/inbox`)
  if (!res.ok) return null
  const body = (await res.json()) as { inbox?: InboxQueueItem[] }
  return Array.isArray(body.inbox) ? body.inbox : []
}

export async function postCancelSessionApi(sessionId: string): Promise<void> {
  await apiFetch(`/api/agents/${sessionId}/cancel`, { method: 'POST' }).catch(() => undefined)
}

export async function postControlGoalApi(
  sessionId: string,
  action: 'pause' | 'resume' | 'clear',
): Promise<{ ok: boolean; data: { error?: string; goal?: SessionGoal | null } }> {
  const res = await apiFetch(`/api/agents/${sessionId}/goal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action }),
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string; goal?: SessionGoal | null }
  return { ok: res.ok, data }
}

export async function postFlushInboxApi(
  sessionId: string,
): Promise<{
  ok: boolean
  status: number
  data: { error?: string; flushed?: boolean; inbox?: InboxQueueItem[] }
}> {
  const res = await apiFetch(`/api/agents/${sessionId}/inbox/flush`, { method: 'POST' })
  const data = (await res.json()) as {
    error?: string
    flushed?: boolean
    inbox?: InboxQueueItem[]
  }
  return { ok: res.ok, status: res.status, data }
}
