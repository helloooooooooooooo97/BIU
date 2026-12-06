/** 灵池垂钓前端 API 客户端与 BIU 原生分屏联动工具。 */
import type {
  BaitRecord,
  FeedbackAction,
  PondConfig,
  PondPluginConfig,
  PondStatePayload,
  PondTemplateKey,
} from '../shared/types.ts'

async function readJson<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`)
  }
  return data
}

export async function fetchPondState(bootstrap = true): Promise<PondStatePayload> {
  const res = await fetch(`/api/agent-pond/state?bootstrap=${bootstrap ? '1' : '0'}`)
  return readJson<PondStatePayload>(res)
}

export async function upsertPondApi(
  payload: Partial<PondConfig> & { templateKey?: PondTemplateKey },
): Promise<{ pond: PondConfig; state: PondStatePayload }> {
  const res = await fetch('/api/agent-pond/ponds', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson(res)
}

export async function deletePondApi(pondId: string): Promise<{ state: PondStatePayload }> {
  const res = await fetch(`/api/agent-pond/ponds/${encodeURIComponent(pondId)}`, {
    method: 'DELETE',
  })
  return readJson(res)
}

export async function savePondPluginConfigApi(patch: Partial<PondPluginConfig>): Promise<{ config: PondPluginConfig }> {
  const res = await fetch('/api/agent-pond/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  })
  return readJson(res)
}

export async function addBaitApi(payload: {
  pondId: string
  name: string
  kind?: BaitRecord['kind']
  prompt: string
  equipNow?: boolean
}): Promise<{ bait: BaitRecord; state: PondStatePayload }> {
  const res = await fetch('/api/agent-pond/baits', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson(res)
}

export async function castLineApi(payload: {
  pondId: string
  baitId?: string | null
  customPrompt?: string
  manual?: boolean
}): Promise<{ ok: boolean; blockedByCap?: boolean; sessionId?: string; message: string; state: PondStatePayload }> {
  const res = await fetch('/api/agent-pond/cast', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson(res)
}

export async function catchManualFishApi(payload: {
  pondId: string
  title: string
  summary: string
  species?: string
  sourceTitle?: string
  sourceUrl?: string
  excerpt?: string
  payload?: Record<string, string>
}): Promise<{ ok: boolean; outcome: string; message: string; path?: string; state: PondStatePayload }> {
  const res = await fetch('/api/agent-pond/catch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson(res)
}

export async function actOnFishApi(payload: {
  fishPath: string
  action: FeedbackAction
  reasonTag?: string
  note?: string
  targetPondId?: string
  autoCastDownstream?: boolean
}): Promise<{
  ok: boolean
  action: FeedbackAction
  message: string
  markdown?: string
  createdBait?: BaitRecord
  sessionId?: string
  state: PondStatePayload
}> {
  const res = await fetch('/api/agent-pond/fish/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson(res)
}

export async function applyStarterPresetApi(): Promise<{ created: string[]; state: PondStatePayload }> {
  const res = await fetch('/api/agent-pond/preset', { method: 'POST' })
  return readJson(res)
}

/** 在 BIU 右侧分屏直接打开真实鱼获页面（/pages/<id>）。 */
export function revealRecordInWorkbench(collection: string, recordId: string) {
  window.dispatchEvent(new Event('biu:workbench-open'))
  window.dispatchEvent(
    new CustomEvent('biu:inspector-reveal', {
      detail: {
        collection,
        recordId,
        unique: true,
        split: 'right',
        sourcePaneId: 'plugin:agent-pond',
      },
    }),
  )
}

/** 跳转到钓手 Agent 的实时会话围观或接管。 */
export function openAgentSession(sessionId: string) {
  if (!sessionId) return
  window.dispatchEvent(
    new CustomEvent('biu:open-session', {
      detail: { sessionId, keepUrl: true },
    }),
  )
}
