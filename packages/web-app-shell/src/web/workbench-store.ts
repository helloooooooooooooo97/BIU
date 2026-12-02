import { useSyncExternalStore } from 'react'
import { Service, type Context } from 'cordis'
import { useCordisService } from '@biu/web-slots'
import { registerWorkspaceCache } from '@biu/biu-ui/cache'
import { readStorageString, writeStorageString, writeStorageStringDeferred } from '@biu/biu-ui/client-storage'
import { normalizeInspectorBind, type SessionInspectorBind } from '@biu/type-session'
import { getInspectorCaption } from './inspector-captions.ts'
import { nextRepeatableTabId, slotTabId } from './inspector-panels.ts'

export const INDEPENDENT_INSPECTOR_BIND_KEY = 'biu.inspector.independent.bind'
export const INSPECTOR_MODE_STORAGE_KEY = 'biu.inspector.mode'
export const CUSTOM_WORKBENCHES_STORAGE_KEY = 'biu.inspector.workbenches'
export const ACTIVE_WORKBENCH_ID_STORAGE_KEY = 'biu.inspector.activeWorkbenchId'
export const AGENT_WORKBENCH_SNAPSHOTS_KEY = 'biu.inspector.agentSnapshots'
export const DEFAULT_CUSTOM_WORKBENCH_ID = 'default'

export type InspectorFollowMode = 'follow' | 'independent'

export interface CustomWorkbench {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  bind?: SessionInspectorBind
}

export interface AgentWorkbenchSnapshot {
  tab: string
  opened: string[]
}

export interface WorkbenchStoreState {
  mode: InspectorFollowMode
  activeWorkbenchId: string
  workbenches: CustomWorkbench[]
  agentSnapshots: Record<string, AgentWorkbenchSnapshot>
}

/** 拖拽重排已打开标签页列表（纯函数，不修改原数组）。 */
export function reorderOpenedTabs(
  opened: readonly string[],
  sourceId: string,
  targetId: string,
  position: 'before' | 'after',
): string[] {
  if (!sourceId || !targetId || sourceId === targetId) return [...opened]
  const from = opened.indexOf(sourceId)
  const to = opened.indexOf(targetId)
  if (from < 0 || to < 0) return [...opened]
  const next = opened.filter((id) => id !== sourceId)
  const targetIdx = next.indexOf(targetId)
  if (targetIdx < 0) return [...opened]
  const insertAt = position === 'after' ? targetIdx + 1 : targetIdx
  next.splice(insertAt, 0, sourceId)
  if (next.length === opened.length && next.every((id, idx) => id === opened[idx])) {
    return [...opened]
  }
  return next
}

/** 将固定标签页稳定排在左侧，非固定标签页排在右侧，各自保持原有相对顺序。 */
export function orderOpenedTabsWithPinned(
  opened: readonly string[],
  pinned: readonly string[],
): { opened: string[]; pinned: string[] } {
  const pinnedSet = new Set(pinned)
  const pinnedTabs: string[] = []
  const regularTabs: string[] = []
  for (const id of opened) {
    if (pinnedSet.has(id)) pinnedTabs.push(id)
    else regularTabs.push(id)
  }
  return {
    opened: [...pinnedTabs, ...regularTabs],
    pinned: pinnedTabs,
  }
}

/** 拖拽排序时严格维护固定区与普通区的边界（固定仅在固定区内排序，普通仅在普通区内排序）。 */
export function reorderOpenedTabsRespectingPins(
  opened: readonly string[],
  pinned: readonly string[],
  sourceId: string,
  targetId: string,
  position: 'before' | 'after',
): { opened: string[]; pinned: string[] } {
  const normalized = orderOpenedTabsWithPinned(opened, pinned)
  const pinnedSet = new Set(normalized.pinned)
  const srcPinned = pinnedSet.has(sourceId)
  const tgtPinned = pinnedSet.has(targetId)
  if (srcPinned !== tgtPinned) return normalized
  const nextOpened = reorderOpenedTabs(normalized.opened, sourceId, targetId, position)
  return orderOpenedTabsWithPinned(nextOpened, normalized.pinned)
}

const KNOWN_COLLECTION_LABELS: Record<string, string> = {
  '/data': '数据',
  '/pages': '页面',
  '/agents': '代理',
  '/channels': '聊天',
  '/tags': '标签',
  '/plugins': '插件',
  '/skills': '技能',
  '/mcp': 'MCP',
  '/workspace-members': '成员',
  '/views': '视图',
  '/page-blocks': '页面块',
}

/** 读取标签页对应的实时 caption（先匹配具体实例 ID，再回退到槽位基 ID 如 catalog）。 */
export function workbenchTabCaption(paneId: string) {
  return getInspectorCaption(paneId) ?? getInspectorCaption(slotTabId(paneId))
}

/** 为侧栏二级标签页生成可读名称：优先读取已挂载标签页的实时 caption，否则回退到集合中文名或路径末段。 */
export function workbenchTabLabel(paneId: string): string {
  const caption = workbenchTabCaption(paneId)
  if (caption?.label?.trim()) return caption.label.trim()
  const base = slotTabId(paneId)
  if (!base || base === 'catalog') return '数据目录'
  if (base.startsWith('database:')) {
    const path = base.slice('database:'.length)
    if (KNOWN_COLLECTION_LABELS[path]) return KNOWN_COLLECTION_LABELS[path]
    const seg = path.split('/').filter(Boolean).pop()
    return seg || '数据'
  }
  if (base.startsWith('plugin:')) {
    return base.slice('plugin:'.length) || '插件'
  }
  return base
}

export function readInspectorMode(): InspectorFollowMode {
  try {
    const raw = readStorageString(INSPECTOR_MODE_STORAGE_KEY, { area: 'local', scope: 'global' })
    return raw === 'independent' ? 'independent' : 'follow'
  } catch {
    return 'follow'
  }
}

export function writeInspectorMode(mode: InspectorFollowMode) {
  try {
    writeStorageString(INSPECTOR_MODE_STORAGE_KEY, mode, { area: 'local', scope: 'global' })
  } catch {
    /* ignore */
  }
}

function readLegacyIndependentBind(): SessionInspectorBind | undefined {
  try {
    const raw = readStorageString(INDEPENDENT_INSPECTOR_BIND_KEY)
    if (!raw) return undefined
    return normalizeInspectorBind(JSON.parse(raw))
  } catch {
    return undefined
  }
}

function writeLegacyIndependentBind(bind?: SessionInspectorBind) {
  try {
    writeStorageStringDeferred(INDEPENDENT_INSPECTOR_BIND_KEY, JSON.stringify(bind ?? {}))
  } catch {
    /* ignore */
  }
}

function defaultCustomWorkbench(seedBind?: SessionInspectorBind): CustomWorkbench {
  const now = Date.now()
  return {
    id: DEFAULT_CUSTOM_WORKBENCH_ID,
    name: '独立工作台',
    createdAt: now,
    updatedAt: now,
    ...(seedBind ? { bind: seedBind } : {}),
  }
}

function normalizeCustomWorkbenches(raw: unknown): CustomWorkbench[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: CustomWorkbench[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    if (!id || !name || seen.has(id)) continue
    seen.add(id)
    const bind = rec.bind ? normalizeInspectorBind(rec.bind) : undefined
    const createdAt = Number(rec.createdAt) > 0 ? Number(rec.createdAt) : Date.now()
    const updatedAt = Number(rec.updatedAt) > 0 ? Number(rec.updatedAt) : createdAt
    out.push({
      id,
      name,
      createdAt,
      updatedAt,
      ...(bind ? { bind } : {}),
    })
  }
  return out
}

function readStoredWorkbenches(): CustomWorkbench[] {
  try {
    const raw = readStorageString(CUSTOM_WORKBENCHES_STORAGE_KEY)
    if (raw) {
      const parsed = normalizeCustomWorkbenches(JSON.parse(raw))
      if (parsed.length > 0) return parsed
    }
  } catch {
    /* fall through to legacy seed */
  }
  return [defaultCustomWorkbench(readLegacyIndependentBind())]
}

function writeStoredWorkbenches(workbenches: CustomWorkbench[]) {
  try {
    writeStorageStringDeferred(CUSTOM_WORKBENCHES_STORAGE_KEY, JSON.stringify(workbenches))
  } catch {
    /* ignore */
  }
}

function readStoredActiveWorkbenchId(workbenches: CustomWorkbench[]): string {
  try {
    const raw = String(readStorageString(ACTIVE_WORKBENCH_ID_STORAGE_KEY) ?? '').trim()
    if (raw && workbenches.some((item) => item.id === raw)) return raw
  } catch {
    /* ignore */
  }
  return workbenches[0]?.id ?? DEFAULT_CUSTOM_WORKBENCH_ID
}

function writeStoredActiveWorkbenchId(id: string) {
  try {
    writeStorageString(ACTIVE_WORKBENCH_ID_STORAGE_KEY, id)
  } catch {
    /* ignore */
  }
}

function readStoredAgentSnapshots(): Record<string, AgentWorkbenchSnapshot> {
  try {
    const raw = readStorageString(AGENT_WORKBENCH_SNAPSHOTS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, AgentWorkbenchSnapshot> = {}
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key || !val || typeof val !== 'object') continue
      const rec = val as Record<string, unknown>
      const opened = Array.isArray(rec.opened)
        ? rec.opened.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
        : []
      const tab = typeof rec.tab === 'string' ? rec.tab : ''
      out[key] = { tab, opened }
    }
    return out
  } catch {
    return {}
  }
}

function writeStoredAgentSnapshots(snapshots: Record<string, AgentWorkbenchSnapshot>) {
  try {
    writeStorageStringDeferred(AGENT_WORKBENCH_SNAPSHOTS_KEY, JSON.stringify(snapshots))
  } catch {
    /* ignore */
  }
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const la = a ?? []
  const lb = b ?? []
  if (la.length !== lb.length) return false
  for (let i = 0; i < la.length; i++) {
    if (la[i] !== lb[i]) return false
  }
  return true
}

let state: WorkbenchStoreState | null = null
let pendingAgentTabTarget: { sessionId: string; tabId: string } | null = null
const listeners = new Set<() => void>()

function ensureState(): WorkbenchStoreState {
  if (state) return state
  const workbenches = readStoredWorkbenches()
  const activeWorkbenchId = readStoredActiveWorkbenchId(workbenches)
  state = {
    mode: readInspectorMode(),
    activeWorkbenchId,
    workbenches,
    agentSnapshots: readStoredAgentSnapshots(),
  }
  return state
}

function emit() {
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      /* isolate subscriber errors */
    }
  }
}

function commit(
  next: WorkbenchStoreState,
  opts: { persistMode?: boolean; persistList?: boolean; persistActive?: boolean; persistAgents?: boolean } = {},
) {
  state = next
  if (opts.persistMode) writeInspectorMode(next.mode)
  if (opts.persistList) writeStoredWorkbenches(next.workbenches)
  if (opts.persistActive) writeStoredActiveWorkbenchId(next.activeWorkbenchId)
  if (opts.persistAgents) writeStoredAgentSnapshots(next.agentSnapshots)
  emit()
}

registerWorkspaceCache('workbench-store', () => {
  state = null
  pendingAgentTabTarget = null
  emit()
})

export function subscribeWorkbenches(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getWorkbenchState(): WorkbenchStoreState {
  return ensureState()
}

export function useWorkbenchState(): WorkbenchStoreState {
  return useSyncExternalStore(subscribeWorkbenches, getWorkbenchState, getWorkbenchState)
}

function requestOpenInspectorPane() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('biu:inspector-open'))
  }
}

export function setWorkbenchMode(mode: InspectorFollowMode) {
  const cur = ensureState()
  let workbenches = cur.workbenches
  let activeWorkbenchId = cur.activeWorkbenchId
  let listChanged = false
  if (mode === 'independent' && workbenches.length === 0) {
    workbenches = [defaultCustomWorkbench()]
    activeWorkbenchId = workbenches[0]!.id
    listChanged = true
  } else if (mode === 'independent' && !workbenches.some((item) => item.id === activeWorkbenchId)) {
    activeWorkbenchId = workbenches[0]?.id ?? DEFAULT_CUSTOM_WORKBENCH_ID
  }
  if (cur.mode === mode && cur.activeWorkbenchId === activeWorkbenchId && !listChanged) return
  commit(
    { ...cur, mode, activeWorkbenchId, workbenches },
    { persistMode: true, persistList: listChanged, persistActive: cur.activeWorkbenchId !== activeWorkbenchId },
  )
}

function nextWorkbenchName(existing: CustomWorkbench[]): string {
  const used = new Set(existing.map((item) => item.name.trim()))
  let n = existing.length + 1
  while (used.has(`工作台 ${n}`)) n += 1
  return `工作台 ${n}`
}

export function createCustomWorkbench(customName?: string): CustomWorkbench {
  const cur = ensureState()
  const now = Date.now()
  const name = (customName ?? '').trim() || nextWorkbenchName(cur.workbenches)
  const id = `wb-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const created: CustomWorkbench = {
    id,
    name,
    createdAt: now,
    updatedAt: now,
  }
  const workbenches = [...cur.workbenches, created]
  commit(
    {
      ...cur,
      mode: 'independent',
      activeWorkbenchId: id,
      workbenches,
    },
    { persistMode: true, persistList: true, persistActive: true },
  )
  writeLegacyIndependentBind(undefined)
  requestOpenInspectorPane()
  return created
}

export function renameCustomWorkbench(id: string, nextName: string): boolean {
  const trimmed = nextName.trim()
  if (!trimmed) return false
  const cur = ensureState()
  const idx = cur.workbenches.findIndex((item) => item.id === id)
  if (idx < 0 || cur.workbenches[idx]!.name === trimmed) return false
  const workbenches = cur.workbenches.map((item) =>
    item.id === id ? { ...item, name: trimmed, updatedAt: Date.now() } : item,
  )
  commit({ ...cur, workbenches }, { persistList: true })
  return true
}

export function deleteCustomWorkbench(id: string): boolean {
  const cur = ensureState()
  if (!cur.workbenches.some((item) => item.id === id)) return false
  const workbenches = cur.workbenches.filter((item) => item.id !== id)
  let nextMode = cur.mode
  let nextActive = cur.activeWorkbenchId
  if (nextActive === id) {
    if (workbenches.length > 0) {
      nextActive = workbenches[0]!.id
    } else {
      nextActive = ''
      nextMode = 'follow'
    }
  }
  commit(
    {
      ...cur,
      mode: nextMode,
      activeWorkbenchId: nextActive,
      workbenches,
    },
    { persistMode: nextMode !== cur.mode, persistList: true, persistActive: nextActive !== cur.activeWorkbenchId },
  )
  return true
}

export function selectCustomWorkbench(id: string, targetTabId?: string) {
  const cur = ensureState()
  const target = cur.workbenches.find((item) => item.id === id)
  if (!target) return
  const alreadyHere = cur.mode === 'independent' && cur.activeWorkbenchId === target.id
  let workbenches = cur.workbenches
  let nextBind = target.bind
  let listChanged = false
  if (targetTabId && !alreadyHere) {
    const prevOpened = target.bind?.opened ?? []
    nextBind = {
      ...(target.bind ?? {}),
      tab: targetTabId,
      opened: prevOpened.includes(targetTabId) ? prevOpened : [...prevOpened, targetTabId],
    }
    workbenches = cur.workbenches.map((item) =>
      item.id === target.id ? { ...item, bind: nextBind, updatedAt: Date.now() } : item,
    )
    listChanged = true
  }
  commit(
    {
      ...cur,
      mode: 'independent',
      activeWorkbenchId: target.id,
      workbenches,
    },
    { persistMode: cur.mode !== 'independent', persistList: listChanged, persistActive: cur.activeWorkbenchId !== target.id },
  )
  writeLegacyIndependentBind(nextBind)
  requestOpenInspectorPane()
  if (targetTabId && alreadyHere && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: targetTabId }))
  }
}

/** 向指定自定义工作台新增一个「数据目录」标签页并激活该工作台。 */
export function addCatalogTabToWorkbench(id: string): string | null {
  const cur = ensureState()
  const target = cur.workbenches.find((item) => item.id === id)
  if (!target) return null
  const alreadyHere = cur.mode === 'independent' && cur.activeWorkbenchId === target.id
  const instanceId = nextRepeatableTabId('catalog')
  const prevOpened = target.bind?.opened ?? []
  const nextOpened = prevOpened.length === 0 ? ['catalog', instanceId] : [...prevOpened, instanceId]
  const nextBind: SessionInspectorBind = {
    ...(target.bind ?? {}),
    tab: instanceId,
    opened: nextOpened,
  }
  const workbenches = cur.workbenches.map((item) =>
    item.id === target.id ? { ...item, bind: nextBind, updatedAt: Date.now() } : item,
  )
  commit(
    {
      ...cur,
      mode: 'independent',
      activeWorkbenchId: target.id,
      workbenches,
    },
    { persistMode: cur.mode !== 'independent', persistList: true, persistActive: cur.activeWorkbenchId !== target.id },
  )
  writeLegacyIndependentBind(nextBind)
  requestOpenInspectorPane()
  if (alreadyHere && typeof window !== 'undefined') {
    if (prevOpened.length === 0) {
      window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: 'catalog' }))
    }
    window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: instanceId }))
  }
  return instanceId
}

export function selectAgentWorkbench(sessionId?: string, targetTabId?: string) {
  const cur = ensureState()
  if (sessionId && targetTabId) {
    pendingAgentTabTarget = { sessionId, tabId: targetTabId }
  }
  if (cur.mode !== 'follow') {
    commit({ ...cur, mode: 'follow' }, { persistMode: true })
  }
  requestOpenInspectorPane()
  if (targetTabId && cur.mode === 'follow' && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: targetTabId }))
  }
}

export function consumePendingAgentTab(sessionId: string): string | null {
  if (!pendingAgentTabTarget || pendingAgentTabTarget.sessionId !== sessionId) return null
  const tabId = pendingAgentTabTarget.tabId
  pendingAgentTabTarget = null
  return tabId
}

export function syncAgentWorkbenchSnapshot(sessionId: string, snapshot: AgentWorkbenchSnapshot) {
  const id = String(sessionId ?? '').trim()
  if (!id) return
  const cur = ensureState()
  const prev = cur.agentSnapshots[id]
  if (prev && prev.tab === snapshot.tab && sameStringArray(prev.opened, snapshot.opened)) return
  const agentSnapshots = {
    ...cur.agentSnapshots,
    [id]: { tab: snapshot.tab, opened: [...snapshot.opened] },
  }
  commit({ ...cur, agentSnapshots }, { persistAgents: true })
}

export function getCustomWorkbenchBind(id?: string): SessionInspectorBind | undefined {
  const cur = ensureState()
  const targetId = id || cur.activeWorkbenchId
  const hit = cur.workbenches.find((item) => item.id === targetId)
  return hit?.bind ?? (targetId === DEFAULT_CUSTOM_WORKBENCH_ID ? readLegacyIndependentBind() : undefined)
}

export function saveCustomWorkbenchBind(id: string, bind: SessionInspectorBind) {
  const cur = ensureState()
  const normalized = normalizeInspectorBind(bind) ?? {}
  let workbenches = cur.workbenches
  const idx = workbenches.findIndex((item) => item.id === id)
  const prevBind = idx >= 0 ? workbenches[idx]!.bind : undefined
  const tabsChanged =
    !prevBind ||
    (prevBind.tab ?? '') !== (normalized.tab ?? '') ||
    !sameStringArray(prevBind.opened, normalized.opened) ||
    !sameStringArray(prevBind.pinned, normalized.pinned)
  if (idx >= 0) {
    workbenches = workbenches.map((item) =>
      item.id === id ? { ...item, bind: normalized, updatedAt: Date.now() } : item,
    )
  } else if (id === DEFAULT_CUSTOM_WORKBENCH_ID) {
    workbenches = [...workbenches, defaultCustomWorkbench(normalized)]
  } else {
    return
  }
  state = { ...cur, workbenches }
  writeStoredWorkbenches(workbenches)
  if (cur.activeWorkbenchId === id) {
    writeLegacyIndependentBind(normalized)
  }
  // 当打开的标签页列表或激活标签变更时通知订阅者，让侧栏「浏览」二级标签列表实时同步
  if (tabsChanged) emit()
}

/** 切换自定义工作台内某标签页的固定状态（侧栏与顶栏双向同步）。 */
export function toggleCustomWorkbenchTabPin(workbenchId: string, paneId: string) {
  const cur = ensureState()
  const target = cur.workbenches.find((item) => item.id === workbenchId)
  if (!target) return
  const alreadyHere = cur.mode === 'independent' && cur.activeWorkbenchId === target.id
  const prevOpened = target.bind?.opened?.length ? [...target.bind.opened] : [paneId]
  if (!prevOpened.includes(paneId)) prevOpened.push(paneId)
  const prevPinned = target.bind?.pinned ?? []
  const nextPinnedRaw = prevPinned.includes(paneId)
    ? prevPinned.filter((id) => id !== paneId)
    : [...prevPinned, paneId]
  const ordered = orderOpenedTabsWithPinned(prevOpened, nextPinnedRaw)
  const nextBind: SessionInspectorBind = {
    ...(target.bind ?? {}),
    opened: ordered.opened,
    pinned: ordered.pinned,
  }
  const workbenches = cur.workbenches.map((item) =>
    item.id === target.id ? { ...item, bind: nextBind, updatedAt: Date.now() } : item,
  )
  commit({ ...cur, workbenches }, { persistList: true })
  if (cur.activeWorkbenchId === target.id) writeLegacyIndependentBind(nextBind)
  if (alreadyHere && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('biu:inspector-pin-toggle', { detail: { workbenchId: target.id, paneId } }))
    window.dispatchEvent(new CustomEvent('biu:inspector-workbench-sync', { detail: { workbenchId: target.id } }))
  }
}

/** 复制自定义工作台内的标签页（保留数据库路径，插在原标签页之后并激活）。 */
export function duplicateCustomWorkbenchTab(workbenchId: string, paneId: string): string | null {
  const cur = ensureState()
  const target = cur.workbenches.find((item) => item.id === workbenchId)
  if (!target) return null
  const alreadyHere = cur.mode === 'independent' && cur.activeWorkbenchId === target.id
  const prevOpened = target.bind?.opened?.length ? [...target.bind.opened] : [paneId]
  if (!prevOpened.includes(paneId)) prevOpened.push(paneId)
  const base = slotTabId(paneId) || 'catalog'
  const cloneId = nextRepeatableTabId(base)
  const idx = prevOpened.indexOf(paneId)
  const nextOpenedRaw = [...prevOpened]
  nextOpenedRaw.splice(idx >= 0 ? idx + 1 : nextOpenedRaw.length, 0, cloneId)
  const ordered = orderOpenedTabsWithPinned(nextOpenedRaw, target.bind?.pinned ?? [])
  const nextDbPaths = target.bind?.dbPaths ? { ...target.bind.dbPaths } : undefined
  if (nextDbPaths && nextDbPaths[paneId]) {
    nextDbPaths[cloneId] = nextDbPaths[paneId]
  }
  const nextBind: SessionInspectorBind = {
    ...(target.bind ?? {}),
    tab: cloneId,
    opened: ordered.opened,
    pinned: ordered.pinned,
    ...(nextDbPaths ? { dbPaths: nextDbPaths } : {}),
  }
  const workbenches = cur.workbenches.map((item) =>
    item.id === target.id ? { ...item, bind: nextBind, updatedAt: Date.now() } : item,
  )
  commit(
    {
      ...cur,
      mode: 'independent',
      activeWorkbenchId: target.id,
      workbenches,
    },
    { persistMode: cur.mode !== 'independent', persistList: true, persistActive: cur.activeWorkbenchId !== target.id },
  )
  writeLegacyIndependentBind(nextBind)
  requestOpenInspectorPane()
  if (alreadyHere && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('biu:inspector-workbench-sync', { detail: { workbenchId: target.id, focusTab: cloneId } }))
  }
  return cloneId
}

/** 拖拽调整自定义工作台内标签页顺序（严格保持固定区在上方、非固定区在下方）。 */
export function reorderCustomWorkbenchTabs(
  workbenchId: string,
  sourceId: string,
  targetId: string,
  position: 'before' | 'after',
) {
  const cur = ensureState()
  const target = cur.workbenches.find((item) => item.id === workbenchId)
  if (!target) return
  const prevOpened = target.bind?.opened?.length ? [...target.bind.opened] : []
  if (prevOpened.length < 2) return
  const ordered = reorderOpenedTabsRespectingPins(prevOpened, target.bind?.pinned ?? [], sourceId, targetId, position)
  if (sameStringArray(prevOpened, ordered.opened)) return
  const alreadyHere = cur.mode === 'independent' && cur.activeWorkbenchId === target.id
  const nextBind: SessionInspectorBind = {
    ...(target.bind ?? {}),
    opened: ordered.opened,
    pinned: ordered.pinned,
  }
  const workbenches = cur.workbenches.map((item) =>
    item.id === target.id ? { ...item, bind: nextBind, updatedAt: Date.now() } : item,
  )
  commit({ ...cur, workbenches }, { persistList: true })
  if (cur.activeWorkbenchId === target.id) writeLegacyIndependentBind(nextBind)
  if (alreadyHere && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('biu:inspector-workbench-sync', { detail: { workbenchId: target.id } }))
  }
}

/** 关闭自定义工作台内除指定标签页和固定标签页之外的其他所有标签页。 */
export function closeOtherCustomWorkbenchTabs(workbenchId: string, keepPaneId: string) {
  const cur = ensureState()
  const target = cur.workbenches.find((item) => item.id === workbenchId)
  if (!target) return
  const prevOpened = target.bind?.opened ?? []
  const pinnedSet = new Set(target.bind?.pinned ?? [])
  const removed = prevOpened.filter((id) => id !== keepPaneId && !pinnedSet.has(id))
  if (!removed.length) return
  const alreadyHere = cur.mode === 'independent' && cur.activeWorkbenchId === target.id
  const nextOpened = prevOpened.filter((id) => id === keepPaneId || pinnedSet.has(id))
  const nextTab = nextOpened.includes(target.bind?.tab ?? '') ? (target.bind?.tab ?? '') : keepPaneId
  const nextBind: SessionInspectorBind = {
    ...(target.bind ?? {}),
    tab: nextTab,
    opened: nextOpened,
    pinned: (target.bind?.pinned ?? []).filter((id) => nextOpened.includes(id)),
  }
  const workbenches = cur.workbenches.map((item) =>
    item.id === target.id ? { ...item, bind: nextBind, updatedAt: Date.now() } : item,
  )
  commit({ ...cur, workbenches }, { persistList: true })
  if (cur.activeWorkbenchId === target.id) writeLegacyIndependentBind(nextBind)
  if (alreadyHere && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('biu:inspector-workbench-sync', { detail: { workbenchId: target.id } }))
    for (const id of removed) {
      window.dispatchEvent(new CustomEvent('biu:inspector-pane-closed', { detail: id }))
    }
  }
}

/** 关闭自定义工作台内位于指定标签页之后（侧栏下方 / 顶栏右侧）的所有非固定标签页。 */
export function closeCustomWorkbenchTabsAfter(workbenchId: string, pivotPaneId: string) {
  const cur = ensureState()
  const target = cur.workbenches.find((item) => item.id === workbenchId)
  if (!target) return
  const ordered = orderOpenedTabsWithPinned(target.bind?.opened ?? [], target.bind?.pinned ?? [])
  const idx = ordered.opened.indexOf(pivotPaneId)
  if (idx < 0) return
  const pinnedSet = new Set(ordered.pinned)
  const removed = ordered.opened.slice(idx + 1).filter((id) => !pinnedSet.has(id))
  if (!removed.length) return
  const removedSet = new Set(removed)
  const alreadyHere = cur.mode === 'independent' && cur.activeWorkbenchId === target.id
  const nextOpened = ordered.opened.filter((id) => !removedSet.has(id))
  const nextTab = nextOpened.includes(target.bind?.tab ?? '') ? (target.bind?.tab ?? '') : pivotPaneId
  const nextBind: SessionInspectorBind = {
    ...(target.bind ?? {}),
    tab: nextTab,
    opened: nextOpened,
    pinned: ordered.pinned.filter((id) => nextOpened.includes(id)),
  }
  const workbenches = cur.workbenches.map((item) =>
    item.id === target.id ? { ...item, bind: nextBind, updatedAt: Date.now() } : item,
  )
  commit({ ...cur, workbenches }, { persistList: true })
  if (cur.activeWorkbenchId === target.id) writeLegacyIndependentBind(nextBind)
  if (alreadyHere && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('biu:inspector-workbench-sync', { detail: { workbenchId: target.id } }))
    for (const id of removed) {
      window.dispatchEvent(new CustomEvent('biu:inspector-pane-closed', { detail: id }))
    }
  }
}

/** 从侧栏对指定工作台的标签页触发向右/向下分栏（先激活对应工作台再拆分）。 */
export function splitCustomWorkbenchTab(workbenchId: string, paneId: string, direction: 'row' | 'column') {
  selectCustomWorkbench(workbenchId, paneId)
  if (typeof window !== 'undefined') {
    window.setTimeout(() => {
      window.dispatchEvent(
        new CustomEvent('biu:inspector-split-tab', { detail: { workbenchId, paneId, direction } }),
      )
    }, 0)
  }
}

/** 关闭自定义工作台内某个非固定标签页（侧栏与顶栏双向同步）。 */
export function closeCustomWorkbenchTab(workbenchId: string, paneId: string) {
  const cur = ensureState()
  const target = cur.workbenches.find((item) => item.id === workbenchId)
  if (!target) return
  const prevPinned = target.bind?.pinned ?? []
  if (prevPinned.includes(paneId)) return
  const alreadyHere = cur.mode === 'independent' && cur.activeWorkbenchId === target.id
  const prevOpened = target.bind?.opened ?? []
  const nextOpened = prevOpened.filter((id) => id !== paneId)
  const nextTab = target.bind?.tab === paneId ? (nextOpened.at(-1) ?? '') : (target.bind?.tab ?? '')
  const nextBind: SessionInspectorBind = {
    ...(target.bind ?? {}),
    tab: nextTab,
    opened: nextOpened,
    pinned: prevPinned.filter((id) => nextOpened.includes(id)),
  }
  const workbenches = cur.workbenches.map((item) =>
    item.id === target.id ? { ...item, bind: nextBind, updatedAt: Date.now() } : item,
  )
  commit({ ...cur, workbenches }, { persistList: true })
  if (cur.activeWorkbenchId === target.id) writeLegacyIndependentBind(nextBind)
  if (alreadyHere && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('biu:inspector-pane-closed', { detail: paneId }))
  }
}

export function resetWorkbenchStoreForTests() {
  state = null
  pendingAgentTabTarget = null
  emit()
}

/**
 * Cordis 4 Service wrapper for workbench state, exposing typed DI (`ctx.workbench`)
 * and React Context access (`useWorkbenchService()`) while preserving backwards-compatible
 * module exports during gradual migration.
 */
export class WorkbenchService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'workbench')
  }

  getState = getWorkbenchState
  subscribe = subscribeWorkbenches
  setMode = setWorkbenchMode
  selectCustomWorkbench = selectCustomWorkbench
  createCustomWorkbench = createCustomWorkbench
  renameCustomWorkbench = renameCustomWorkbench
  deleteCustomWorkbench = deleteCustomWorkbench
  saveCustomWorkbenchBind = saveCustomWorkbenchBind
  getCustomWorkbenchBind = getCustomWorkbenchBind
  closeCustomWorkbenchTab = closeCustomWorkbenchTab
  duplicateCustomWorkbenchTab = duplicateCustomWorkbenchTab
  togglePinCustomWorkbenchTab = toggleCustomWorkbenchTabPin
  splitCustomWorkbenchTab = splitCustomWorkbenchTab
}

export function useWorkbenchService(): WorkbenchService | undefined {
  return useCordisService<WorkbenchService>('workbench')
}

declare module 'cordis' {
  interface Context {
    workbench: WorkbenchService
  }
}
