/** 开心农场前端 API 客户端与 BIU 原生工作台分屏联动工具。 */
import type {
  FarmConfig,
  FarmDispatchRequest,
  FarmDispatchResponse,
  FarmItemKind,
  FarmStatePayload,
} from '../shared/types.ts'

async function readJson<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`)
  }
  return data
}

export async function fetchFarmState(bootstrap = true): Promise<FarmStatePayload> {
  const res = await fetch(`/api/happy-farm/state?bootstrap=${bootstrap ? '1' : '0'}`)
  return readJson<FarmStatePayload>(res)
}

export async function bootstrapFarmTags(): Promise<{ created: string[]; updated: string[]; state: FarmStatePayload }> {
  const res = await fetch('/api/happy-farm/bootstrap', { method: 'POST' })
  return readJson(res)
}

export async function saveFarmConfigApi(patch: Partial<FarmConfig>): Promise<{ config: FarmConfig }> {
  const res = await fetch('/api/happy-farm/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  })
  return readJson(res)
}

export async function plantFarmRecord(payload: {
  kind: FarmItemKind
  collection?: string
  recordId?: string
  title?: string
  content?: string
  values?: Record<string, unknown>
}): Promise<{ path: string; tagId: string }> {
  const res = await fetch('/api/happy-farm/plant', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson(res)
}

export async function updateFarmItemApi(payload: {
  path: string
  tagId: string
  values: Record<string, unknown>
}): Promise<{ ok: boolean }> {
  const res = await fetch('/api/happy-farm/update-item', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson(res)
}

export async function dispatchFarmAction(
  payload: FarmDispatchRequest,
): Promise<FarmDispatchResponse> {
  const res = await fetch('/api/happy-farm/dispatch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson(res)
}

export async function batchDispatchFarmAction(
  targetPaths: string[],
  options?: { note?: string; agentId?: string },
): Promise<FarmDispatchResponse> {
  return dispatchFarmAction({
    action: 'batch-fix',
    targetPaths,
    note: options?.note,
    agentId: options?.agentId,
  })
}

export async function spawnFarmAgent(
  role: 'scout' | 'fixer' | 'verifier' | 'harvester',
  fresh = false,
): Promise<{ ok: boolean; message: string; sessionId?: string }> {
  return dispatchFarmAction({ action: 'spawn-agent', role, note: fresh ? 'new' : undefined })
}

export async function applyFarmStarterPreset(): Promise<{ created: string[]; state: FarmStatePayload }> {
  const res = await fetch('/api/happy-farm/preset', { method: 'POST' })
  return readJson(res)
}

export type CollectionRecordOption = {
  id: string
  title: string
}

export async function fetchCollectionRecords(
  collection: string,
  q = '',
): Promise<CollectionRecordOption[]> {
  const params = new URLSearchParams({
    path: collection,
    limit: '60',
    offset: '0',
    columns: 'id,title',
  })
  if (q.trim()) params.set('q', q.trim())
  const res = await fetch(`/api/db/list?${params.toString()}`)
  if (!res.ok) return []
  const body = (await res.json().catch(() => ({}))) as { items?: Array<Record<string, unknown>> }
  const rows = Array.isArray(body.items) ? body.items : []
  return rows
    .map((row) => ({
      id: String(row.id ?? ''),
      title: String(row.title ?? row.name ?? row.id ?? ''),
    }))
    .filter((row) => row.id)
}

/** 在右侧分屏直接打开任意源记录（保留左侧 3D 乐高全景常驻不切换）。 */
export function revealRecordInWorkbench(collection: string, recordId: string) {
  window.dispatchEvent(new Event('biu:workbench-open'))
  window.dispatchEvent(
    new CustomEvent('biu:inspector-reveal', {
      detail: {
        collection,
        recordId,
        unique: true,
        split: 'right',
        sourcePaneId: 'plugin:happy-farm',
      },
    }),
  )
}

/** 在右侧分屏打开目标集合目录（如 /tags 或 /plugins）。 */
export function revealCollectionInWorkbench(collection: string) {
  window.dispatchEvent(new Event('biu:workbench-open'))
  window.dispatchEvent(
    new CustomEvent('biu:inspector-reveal', {
      detail: {
        collection,
        unique: true,
        split: 'right',
        sourcePaneId: 'plugin:happy-farm',
      },
    }),
  )
}

/** 跳转到对应 Agent 的实时会话围观或接管。 */
export function openAgentSession(sessionId: string) {
  if (!sessionId) return
  window.dispatchEvent(
    new CustomEvent('biu:open-session', {
      detail: { sessionId, keepUrl: true },
    }),
  )
}

/** 在工作台打开另一个插件标签页（若为无头/未启插件则跳到 /plugins 对应详情）。 */
export function openToolPlugin(plugin: { id: string; running: boolean; tabId?: string }) {
  if (plugin.running && plugin.tabId) {
    window.dispatchEvent(new Event('biu:workbench-open'))
    window.dispatchEvent(new CustomEvent('biu:workbench-tab', { detail: plugin.tabId }))
    return
  }
  revealRecordInWorkbench('/plugins', plugin.id)
}
