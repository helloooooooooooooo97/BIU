/** 灵池垂钓前端 API 客户端与 BIU 原生分屏联动工具。 */
import type {
  AnglerHatStyle,
  BaitRecord,
  FeedbackAction,
  IslandDecorPlacement,
  PondAnglerConfig,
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

export async function clonePondApi(
  pondId: string,
  payload?: { name?: string; mapPos?: PondConfig['mapPos'] },
): Promise<{ ok?: boolean; pond: PondConfig; state: PondStatePayload; message?: string }> {
  const res = await fetch(`/api/agent-pond/ponds/${encodeURIComponent(pondId)}/clone`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  })
  return readJson(res)
}

export async function clearHookedFishApi(pondId: string): Promise<{ cleared: number; state: PondStatePayload }> {
  const res = await fetch(`/api/agent-pond/ponds/${encodeURIComponent(pondId)}/clear-hooked`, {
    method: 'POST',
  })
  return readJson(res)
}

export async function stopFishingApi(
  pondId: string,
  anglerId?: string,
): Promise<{ ok: boolean; cancelledCount?: number; message: string; state: PondStatePayload }> {
  const res = await fetch(`/api/agent-pond/ponds/${encodeURIComponent(pondId)}/stop-fishing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(anglerId ? { anglerId } : {}),
  })
  return readJson(res)
}

export async function managePondAnglerApi(
  pondId: string,
  payload: {
    action: 'add' | 'remove' | 'update'
    anglerId?: string
    name?: string
    persona?: string
    agentId?: string
    hatStyle?: AnglerHatStyle
    outfitColor?: string
    rodDepth?: 'shallow' | 'standard' | 'deep'
  },
): Promise<{ ok: boolean; anglers: PondAnglerConfig[]; message: string; state: PondStatePayload }> {
  const res = await fetch(`/api/agent-pond/ponds/${encodeURIComponent(pondId)}/anglers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson(res)
}

export async function updatePondDecorationApi(
  pondId: string,
  payload: {
    action: 'place' | 'rotate' | 'remove' | 'clear_all'
    slotId?: string
    itemId?: string
    rotation?: number
  },
): Promise<{ ok: boolean; decorations: IslandDecorPlacement[]; message: string; state: PondStatePayload }> {
  const res = await fetch(`/api/agent-pond/ponds/${encodeURIComponent(pondId)}/decorations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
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
  anglerId?: string
  baitId?: string | null
  customPrompt?: string
  manual?: boolean
}): Promise<{
  ok: boolean
  blockedByCap?: boolean
  needsSetup?: boolean
  alreadyRunning?: boolean
  sessionId?: string
  dispatchedCount?: number
  message: string
  state: PondStatePayload
}> {
  const res = await fetch('/api/agent-pond/cast', {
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

export async function batchActOnFishApi(payload: {
  fishPaths: string[]
  action: 'keep' | 'release'
  reasonTag?: string
  note?: string
}): Promise<{
  ok: boolean
  action: 'keep' | 'release'
  processed: number
  message: string
  state: PondStatePayload
}> {
  const res = await fetch('/api/agent-pond/fish/batch-action', {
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
