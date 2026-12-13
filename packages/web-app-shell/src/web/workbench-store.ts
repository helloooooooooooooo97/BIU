import { t } from '@biu/public-i18n'
import './locales/index.ts'
import { emitAppEvent } from '@biu/web-client/app-events'
import { registerWorkspaceCache } from '@biu/web-client/cache'
import { readStorageString, writeStorageString, writeStorageStringDeferred } from '@biu/web-client/client-storage'
import { createExternalStore } from '@biu/web-client/external-store'
import { normalizeInspectorBind, type SessionInspectorBind } from '@biu/types/session'

export const INDEPENDENT_INSPECTOR_BIND_KEY = 'biu.inspector.independent.bind'
export const INSPECTOR_MODE_STORAGE_KEY = 'biu.inspector.mode'
const CUSTOM_WORKBENCHES_STORAGE_KEY = 'biu.inspector.workbenches'
const ACTIVE_WORKBENCH_ID_STORAGE_KEY = 'biu.inspector.activeWorkbenchId'
export const DEFAULT_CUSTOM_WORKBENCH_ID = 'default'

export type InspectorFollowMode = 'follow' | 'independent'

interface CustomWorkbench {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  bind?: SessionInspectorBind
}

interface WorkbenchStoreState {
  mode: InspectorFollowMode
  activeWorkbenchId: string
  workbenches: CustomWorkbench[]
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
    name: t('shell:workbench.tabs.home'),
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

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const la = a ?? []
  const lb = b ?? []
  if (la.length !== lb.length) return false
  for (let i = 0; i < la.length; i++) {
    if (la[i] !== lb[i]) return false
  }
  return true
}

function initWorkbenchState(): WorkbenchStoreState {
  const workbenches = readStoredWorkbenches()
  const activeWorkbenchId = readStoredActiveWorkbenchId(workbenches)
  return {
    mode: readInspectorMode(),
    activeWorkbenchId,
    workbenches,
  }
}

const workbenchStore = createExternalStore<WorkbenchStoreState>(initWorkbenchState)
// 非标签页元信息（如 dbPaths）变更时暂存在独立缓存，避免就地修改 store 快照对象或触发无意义重渲染。
const latestBindOverlay = new Map<string, SessionInspectorBind>()

function ensureState(): WorkbenchStoreState {
  return workbenchStore.getSnapshot()
}

function commit(
  next: WorkbenchStoreState,
  opts: { persistMode?: boolean; persistList?: boolean; persistActive?: boolean } = {},
) {
  if (opts.persistMode) writeInspectorMode(next.mode)
  if (opts.persistList) writeStoredWorkbenches(next.workbenches)
  if (opts.persistActive) writeStoredActiveWorkbenchId(next.activeWorkbenchId)
  workbenchStore.set(next)
}

function resetStore() {
  latestBindOverlay.clear()
  workbenchStore.reset()
}

registerWorkspaceCache('workbench-store', resetStore)

export function getWorkbenchState(): WorkbenchStoreState {
  return workbenchStore.getSnapshot()
}

export function useWorkbenchState(): WorkbenchStoreState {
  return workbenchStore.useSnapshot()
}

function requestOpenInspectorPane() {
  emitAppEvent('biu:inspector-open')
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

export function selectCustomWorkbench(id: string, targetTabId?: string) {
  const cur = ensureState()
  const target = cur.workbenches.find((item) => item.id === id)
  if (!target) return
  const alreadyHere = cur.mode === 'independent' && cur.activeWorkbenchId === target.id
  let workbenches = cur.workbenches
  let nextBind = latestBindOverlay.get(target.id) ?? target.bind
  let listChanged = false
  if (targetTabId && !alreadyHere) {
    const prevOpened = nextBind?.opened ?? []
    nextBind = {
      ...(nextBind ?? {}),
      tab: targetTabId,
      opened: prevOpened.includes(targetTabId) ? prevOpened : [...prevOpened, targetTabId],
    }
    latestBindOverlay.set(target.id, nextBind)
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
    emitAppEvent('biu:inspector-tab', targetTabId)
  }
}

/** 打开或切换到单一默认独立工作台（侧栏「主页」入口）。 */
export function openDefaultWorkbench() {
  const cur = ensureState()
  const target =
    cur.workbenches.find((item) => item.id === DEFAULT_CUSTOM_WORKBENCH_ID) ?? cur.workbenches[0]
  if (!target) {
    const seeded = defaultCustomWorkbench(readLegacyIndependentBind())
    commit(
      {
        ...cur,
        mode: 'independent',
        activeWorkbenchId: seeded.id,
        workbenches: [seeded],
      },
      { persistMode: true, persistList: true, persistActive: true },
    )
    writeLegacyIndependentBind(seeded.bind)
    requestOpenInspectorPane()
    return
  }
  selectCustomWorkbench(target.id)
}

export function getCustomWorkbenchBind(id?: string): SessionInspectorBind | undefined {
  const cur = ensureState()
  const targetId = id || cur.activeWorkbenchId
  const overlay = latestBindOverlay.get(targetId)
  if (overlay) return overlay
  const hit = cur.workbenches.find((item) => item.id === targetId)
  return hit?.bind ?? (targetId === DEFAULT_CUSTOM_WORKBENCH_ID ? readLegacyIndependentBind() : undefined)
}

export function saveCustomWorkbenchBind(id: string, bind: SessionInspectorBind) {
  const cur = ensureState()
  const normalized = normalizeInspectorBind(bind) ?? {}
  let workbenches = cur.workbenches
  const idx = workbenches.findIndex((item) => item.id === id)
  const prevBind = latestBindOverlay.get(id) ?? (idx >= 0 ? workbenches[idx]!.bind : undefined)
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
  latestBindOverlay.set(id, normalized)
  writeStoredWorkbenches(workbenches)
  if (cur.activeWorkbenchId === id) {
    writeLegacyIndependentBind(normalized)
  }
  // 当打开的标签页列表或激活标签变更时通知订阅者；仅 dbPaths 等元信息变化时仅更新 latestBindOverlay，不就地改写快照。
  if (tabsChanged) {
    workbenchStore.set({ ...cur, workbenches })
  }
}

export function resetWorkbenchStoreForTests() {
  resetStore()
}
