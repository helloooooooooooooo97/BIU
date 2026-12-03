/** 《文明：代码》前端 API 客户端与 BIU 原生工作台分屏联动工具。 */
import type {
  CivAgentSummary,
  CivArchiveSnapshotRequest,
  CivAttachPageRequest,
  CivConfig,
  CivCreateChildPageRequest,
  CivCreateNodeRequest,
  CivCreateUnitRequest,
  CivDeleteUnitRequest,
  CivDispatchRequest,
  CivMoveUnitRequest,
  CivPickablePage,
  CivSnapshotEntry,
  CivTurnAction,
  CivUnpinNodeRequest,
  CivUpdateNodeRequest,
  CivWorldSnapshot,
  HexCoord,
} from '../shared/types.ts'

export type CivDispatchResponse = {
  ok?: boolean
  message?: string
  sessionId?: string
  action?: CivTurnAction
  state?: CivWorldSnapshot
  gatePassed?: boolean
  metricValue?: number
  spawnedIncidentId?: string
}

export type CivBootstrapResponse = {
  created?: string[]
  updated?: string[]
  state?: CivWorldSnapshot
}

export type CivCreateNodeResponse = {
  id?: string
  nodeId?: string
  path?: string
  recordId?: string
  tagId?: string
  state?: CivWorldSnapshot
}

export type CivPresetResponse = {
  created?: string[]
  state?: CivWorldSnapshot
}

async function readJson<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`)
  }
  return data
}

export async function fetchCivState(bootstrap = true): Promise<CivWorldSnapshot> {
  const res = await fetch(`/api/code-civ/state?bootstrap=${bootstrap ? '1' : '0'}`)
  const data = await readJson<CivWorldSnapshot & { state?: CivWorldSnapshot }>(res)
  return data.state ?? data
}

export async function bootstrapCivTags(): Promise<CivBootstrapResponse> {
  const res = await fetch('/api/code-civ/bootstrap', { method: 'POST' })
  return readJson<CivBootstrapResponse>(res)
}

export async function saveCivConfig(
  patch: Partial<CivConfig>,
): Promise<{ config: CivConfig; state?: CivWorldSnapshot }> {
  const res = await fetch('/api/code-civ/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  })
  return readJson<{ config: CivConfig; state?: CivWorldSnapshot }>(res)
}

export async function createCivNode(payload: CivCreateNodeRequest): Promise<CivCreateNodeResponse> {
  const res = await fetch('/api/code-civ/nodes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson<CivCreateNodeResponse>(res)
}

export async function updateCivNode(
  payload: CivUpdateNodeRequest,
): Promise<{ ok?: boolean; state?: CivWorldSnapshot }> {
  const res = await fetch('/api/code-civ/nodes/update', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson<{ ok?: boolean; state?: CivWorldSnapshot }>(res)
}

export async function deleteCivNode(
  nodeId: string,
): Promise<{ ok?: boolean; deletedId?: string; title?: string; state?: CivWorldSnapshot }> {
  const res = await fetch('/api/code-civ/nodes/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId }),
  })
  return readJson<{ ok?: boolean; deletedId?: string; title?: string; state?: CivWorldSnapshot }>(res)
}

export async function attachCivPage(
  payload: CivAttachPageRequest,
): Promise<{ ok?: boolean; nodeId?: string; title?: string; state?: CivWorldSnapshot }> {
  const res = await fetch('/api/code-civ/nodes/attach', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson<{ ok?: boolean; nodeId?: string; title?: string; state?: CivWorldSnapshot }>(res)
}

export async function createCivChildPage(
  payload: CivCreateChildPageRequest,
): Promise<{ ok?: boolean; id?: string; recordId?: string; title?: string; state?: CivWorldSnapshot }> {
  const res = await fetch('/api/code-civ/nodes/child', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson<{ ok?: boolean; id?: string; recordId?: string; title?: string; state?: CivWorldSnapshot }>(res)
}

export async function unpinCivNode(
  payload: CivUnpinNodeRequest | string,
): Promise<{ ok?: boolean; nodeId?: string; state?: CivWorldSnapshot }> {
  const body: CivUnpinNodeRequest = typeof payload === 'string' ? { nodeId: payload } : payload
  const res = await fetch('/api/code-civ/nodes/unpin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return readJson<{ ok?: boolean; nodeId?: string; state?: CivWorldSnapshot }>(res)
}

export async function archiveCivSnapshot(
  payload?: CivArchiveSnapshotRequest,
): Promise<{ ok?: boolean; nodeId?: string; title?: string; entry?: CivSnapshotEntry; state?: CivWorldSnapshot }> {
  const res = await fetch('/api/code-civ/snapshot', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  })
  return readJson<{
    ok?: boolean
    nodeId?: string
    title?: string
    entry?: CivSnapshotEntry
    state?: CivWorldSnapshot
  }>(res)
}

export async function createCivUnit(
  payload: CivCreateUnitRequest,
): Promise<{
  ok?: boolean
  unitId?: string
  agentId?: string
  title?: string
  personaId?: string
  propLabel?: string
  tagline?: string
  state?: CivWorldSnapshot
}> {
  const res = await fetch('/api/code-civ/units', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson<{
    ok?: boolean
    unitId?: string
    agentId?: string
    title?: string
    personaId?: string
    propLabel?: string
    tagline?: string
    state?: CivWorldSnapshot
  }>(res)
}

export async function moveCivUnit(
  payload: CivMoveUnitRequest,
): Promise<{ ok?: boolean; agentId?: string; coord?: HexCoord; state?: CivWorldSnapshot }> {
  const res = await fetch('/api/code-civ/units/move', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson<{ ok?: boolean; agentId?: string; coord?: HexCoord; state?: CivWorldSnapshot }>(res)
}

export async function deleteCivUnit(
  payload: CivDeleteUnitRequest,
): Promise<{ ok?: boolean; deletedAgentId?: string; state?: CivWorldSnapshot }> {
  const res = await fetch('/api/code-civ/units/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson<{ ok?: boolean; deletedAgentId?: string; state?: CivWorldSnapshot }>(res)
}

export async function fetchCivPickables(): Promise<{ pages: CivPickablePage[]; agents: CivAgentSummary[] }> {
  const res = await fetch('/api/code-civ/pickables')
  return readJson<{ pages: CivPickablePage[]; agents: CivAgentSummary[] }>(res)
}

export async function dispatchCivAction(payload: CivDispatchRequest): Promise<CivDispatchResponse> {
  const res = await fetch('/api/code-civ/dispatch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return readJson<CivDispatchResponse>(res)
}

export async function applyCivStarterPreset(): Promise<CivPresetResponse> {
  const res = await fetch('/api/code-civ/preset', { method: 'POST' })
  return readJson<CivPresetResponse>(res)
}

export async function pinCivNodeCoord(
  nodeId: string,
  coord: HexCoord,
): Promise<{ ok?: boolean; state?: CivWorldSnapshot }> {
  const res = await fetch('/api/code-civ/pin-coord', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId, coord }),
  })
  return readJson<{ ok?: boolean; state?: CivWorldSnapshot }>(res)
}

/** 在右侧分屏直接打开任意源 BIU Page（保留左侧 3D 六边形战略沙盘常驻不切换）。 */
export function revealRecordInWorkbench(collection: string, recordId: string) {
  if (!recordId) return
  window.dispatchEvent(new Event('biu:workbench-open'))
  window.dispatchEvent(
    new CustomEvent('biu:inspector-reveal', {
      detail: {
        collection: collection || '/pages',
        recordId,
        unique: true,
        split: 'right',
        sourcePaneId: 'plugin:code-civ',
      },
    }),
  )
}

/** 在右侧分屏打开目标集合目录（如 /tags）。 */
export function revealCollectionInWorkbench(collection: string) {
  window.dispatchEvent(new Event('biu:workbench-open'))
  window.dispatchEvent(
    new CustomEvent('biu:inspector-reveal', {
      detail: {
        collection,
        unique: true,
        split: 'right',
        sourcePaneId: 'plugin:code-civ',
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
