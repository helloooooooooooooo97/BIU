import { t } from '@biu/public-i18n'
import './locales/index.ts'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent } from '@biu/web-client/app-events'
import { registerWorkspaceCache } from '@biu/web-client/cache'
import { readStorageString, writeStorageString, writeStorageStringDeferred } from '@biu/web-client/client-storage'
import { createExternalStore } from '@biu/web-client/external-store'
import { getWorkbenchClientId } from '@biu/web-session-view'
import { normalizeInspectorBind, type SessionInspectorBind } from '@biu/types/session'
import {
  WORKBENCH_PRESETS,
  allOpenedTabs,
  buildSplitTreeFromDeclarativeLayout,
  findLeaf,
  listLeaves,
  normalizeWorkbenchKind,
  sameSplitTree,
  workbenchTargetCollectionPath,
  workbenchTargetToDbPath,
  type DeclarativeLayoutNode,
  type WorkbenchDefinition,
  type WorkbenchKind,
  type WorkbenchWindowKind,
  type WorkbenchWindowTarget,
} from '@biu/types/workbench'

export const INDEPENDENT_INSPECTOR_BIND_KEY = 'biu.inspector.independent.bind'
export const INSPECTOR_MODE_STORAGE_KEY = 'biu.inspector.mode'
const CUSTOM_WORKBENCHES_STORAGE_KEY = 'biu.inspector.workbenches'
const ACTIVE_WORKBENCH_ID_STORAGE_KEY = 'biu.inspector.activeWorkbenchId'
const LEGACY_MIGRATION_DONE_STORAGE_KEY = 'biu.inspector.workbenches.legacyMigrated'
const WORKSPACE_LOCAL_STORAGE_OPTS = { area: 'local', scope: 'workspace' } as const
export const DEFAULT_CUSTOM_WORKBENCH_ID = 'default'

export type InspectorFollowMode = 'follow' | 'independent'

export interface CustomWorkbench {
  id: string
  name: string
  kind: WorkbenchKind
  icon?: string
  description?: string
  preferredWindowKinds?: WorkbenchWindowKind[]
  workspaceId?: string
  ownerAccountId?: string
  revision?: number
  createdAt: number
  updatedAt: number
  bind?: SessionInspectorBind
}

export interface WorkbenchStoreState {
  mode: InspectorFollowMode
  activeWorkbenchId: string
  workbenches: CustomWorkbench[]
}

export interface CreateCustomWorkbenchInput {
  id?: string
  name: string
  kind?: WorkbenchKind
  icon?: string
  description?: string
  preferredWindowKinds?: WorkbenchWindowKind[]
  bind?: SessionInspectorBind
  layout?: DeclarativeLayoutNode<WorkbenchWindowTarget>
  switchTo?: boolean
}

export interface UpdateCustomWorkbenchPatch {
  name?: string
  kind?: WorkbenchKind
  icon?: string | null
  description?: string | null
  preferredWindowKinds?: WorkbenchWindowKind[]
  bind?: SessionInspectorBind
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

/** 将声明式目标布局转换为可直接持久化的 `SessionInspectorBind`（V2）。 */
export function buildInspectorBindFromDeclarativeLayout(
  layout: DeclarativeLayoutNode<WorkbenchWindowTarget>,
): SessionInspectorBind {
  const dbPaths: Record<string, string> = {}
  const windowMeta: Record<string, Record<string, unknown>> = {}
  let idx = 0

  const resolveWindow = (target: WorkbenchWindowTarget): string => {
    idx += 1
    const suffix = `${Date.now().toString(36)}${idx.toString(36)}`
    switch (target.kind) {
      case 'home':
        return idx === 1 ? 'catalog' : `catalog::${suffix}`
      case 'directory':
        return `directory::${suffix}`
      case 'observability': {
        const id = 'observability'
        if (target.traceId || target.tab) {
          windowMeta[id] = {
            ...(target.traceId ? { traceId: target.traceId } : {}),
            ...(target.tab ? { tab: target.tab } : {}),
          }
        }
        return id
      }
      case 'terminal': {
        const sessionId = target.terminalId?.trim() || suffix
        const id = `terminal::${sessionId}`
        const meta: Record<string, unknown> = {}
        if (target.terminalId) meta.terminalId = target.terminalId
        if (target.agentId) meta.agentId = target.agentId
        if (target.cwd) meta.cwd = target.cwd
        if (target.launcher) meta.launcher = target.launcher
        if (Object.keys(meta).length > 0) windowMeta[id] = meta
        return id
      }
      case 'plugin': {
        const id = `plugin:${target.pluginId}`
        if (target.params && Object.keys(target.params).length > 0) {
          windowMeta[id] = { params: { ...target.params } }
        }
        return id
      }
      case 'collection':
      case 'record': {
        const col = workbenchTargetCollectionPath(target) || '/pages'
        const id = `database:${col}::${suffix}`
        const dbPath = workbenchTargetToDbPath(target)
        if (dbPath) dbPaths[id] = dbPath
        return id
      }
    }
  }

  const built = buildSplitTreeFromDeclarativeLayout(layout, resolveWindow)
  const opened = allOpenedTabs(built.tree)
  const focusedLeaf = findLeaf(built.tree, built.focusedLeafId) ?? listLeaves(built.tree)[0]
  return {
    tab: focusedLeaf?.activeTab ?? opened[0] ?? 'catalog',
    opened,
    pinned: [],
    dbPaths,
    splitTree: built.tree,
    focusedLeafId: built.focusedLeafId,
    ...(Object.keys(windowMeta).length > 0 ? { windowMeta } : {}),
  }
}

export function buildPresetWorkbenchBind(kind: WorkbenchKind): SessionInspectorBind {
  const preset = WORKBENCH_PRESETS[kind] ?? WORKBENCH_PRESETS.general
  return buildInspectorBindFromDeclarativeLayout(preset.defaultLayout)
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
    const raw = readStorageString(INDEPENDENT_INSPECTOR_BIND_KEY, WORKSPACE_LOCAL_STORAGE_OPTS)
    if (!raw) return undefined
    return normalizeInspectorBind(JSON.parse(raw))
  } catch {
    return undefined
  }
}

function writeLegacyIndependentBind(bind?: SessionInspectorBind) {
  try {
    writeStorageStringDeferred(INDEPENDENT_INSPECTOR_BIND_KEY, JSON.stringify(bind ?? {}), WORKSPACE_LOCAL_STORAGE_OPTS)
  } catch {
    /* ignore */
  }
}

function defaultCustomWorkbench(seedBind?: SessionInspectorBind): CustomWorkbench {
  const now = Date.now()
  return {
    id: DEFAULT_CUSTOM_WORKBENCH_ID,
    name: t('shell:workbench.tabs.home'),
    kind: 'general',
    icon: WORKBENCH_PRESETS.general.icon,
    preferredWindowKinds: [...WORKBENCH_PRESETS.general.preferredWindowKinds],
    createdAt: now,
    updatedAt: now,
    ...(seedBind ? { bind: seedBind } : {}),
  }
}

function normalizeCustomWorkbenchItem(raw: unknown): CustomWorkbench | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  const name = typeof rec.name === 'string' ? rec.name.trim() : ''
  if (!id || !name) return null
  const kind = normalizeWorkbenchKind(rec.kind, id === DEFAULT_CUSTOM_WORKBENCH_ID ? 'general' : 'custom')
  const icon = typeof rec.icon === 'string' && rec.icon.trim() ? rec.icon.trim() : WORKBENCH_PRESETS[kind]?.icon
  const description = typeof rec.description === 'string' && rec.description.trim() ? rec.description.trim() : undefined
  const preferredWindowKinds = Array.isArray(rec.preferredWindowKinds)
    ? (rec.preferredWindowKinds.filter((k): k is WorkbenchWindowKind => typeof k === 'string') as WorkbenchWindowKind[])
    : undefined
  const bind = rec.bind ? normalizeInspectorBind(rec.bind) : undefined
  const createdAt = Number(rec.createdAt) > 0 ? Number(rec.createdAt) : Date.now()
  const updatedAt = Number(rec.updatedAt) > 0 ? Number(rec.updatedAt) : createdAt
  const workspaceId = typeof rec.workspaceId === 'string' && rec.workspaceId.trim() ? rec.workspaceId.trim() : undefined
  const ownerAccountId =
    typeof rec.ownerAccountId === 'string' && rec.ownerAccountId.trim() ? rec.ownerAccountId.trim() : undefined
  const revision =
    typeof rec.revision === 'number' && Number.isInteger(rec.revision) && rec.revision >= 1
      ? rec.revision
      : undefined
  return {
    id,
    name,
    kind,
    ...(icon ? { icon } : {}),
    ...(description ? { description } : {}),
    ...(preferredWindowKinds?.length ? { preferredWindowKinds } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(ownerAccountId ? { ownerAccountId } : {}),
    ...(revision !== undefined ? { revision } : {}),
    createdAt,
    updatedAt,
    ...(bind ? { bind } : {}),
  }
}

function normalizeCustomWorkbenches(raw: unknown): CustomWorkbench[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: CustomWorkbench[] = []
  for (const item of raw) {
    const normalized = normalizeCustomWorkbenchItem(item)
    if (!normalized || seen.has(normalized.id)) continue
    seen.add(normalized.id)
    out.push(normalized)
  }
  return out
}

function readStoredWorkbenches(): CustomWorkbench[] {
  try {
    const raw = readStorageString(CUSTOM_WORKBENCHES_STORAGE_KEY, WORKSPACE_LOCAL_STORAGE_OPTS)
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
    writeStorageStringDeferred(CUSTOM_WORKBENCHES_STORAGE_KEY, JSON.stringify(workbenches), WORKSPACE_LOCAL_STORAGE_OPTS)
  } catch {
    /* ignore */
  }
}

function readStoredActiveWorkbenchId(workbenches: CustomWorkbench[]): string {
  try {
    const raw = String(readStorageString(ACTIVE_WORKBENCH_ID_STORAGE_KEY, WORKSPACE_LOCAL_STORAGE_OPTS) ?? '').trim()
    if (raw && workbenches.some((item) => item.id === raw)) return raw
  } catch {
    /* ignore */
  }
  return workbenches[0]?.id ?? DEFAULT_CUSTOM_WORKBENCH_ID
}

function writeStoredActiveWorkbenchId(id: string) {
  try {
    writeStorageString(ACTIVE_WORKBENCH_ID_STORAGE_KEY, id, WORKSPACE_LOCAL_STORAGE_OPTS)
  } catch {
    /* ignore */
  }
}

function readLegacyMigrationDone(): boolean {
  try {
    return readStorageString(LEGACY_MIGRATION_DONE_STORAGE_KEY, WORKSPACE_LOCAL_STORAGE_OPTS) === '1'
  } catch {
    return false
  }
}

function writeLegacyMigrationDone(): void {
  try {
    writeStorageString(LEGACY_MIGRATION_DONE_STORAGE_KEY, '1', WORKSPACE_LOCAL_STORAGE_OPTS)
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

function sameStringRecord(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  if (a === b) return true
  const keysA = a ? Object.keys(a) : []
  const keysB = b ? Object.keys(b) : []
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!
    if (!b || !(key in b) || a![key] !== b[key]) return false
  }
  return true
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!sameJsonValue(a[i], b[i])) return false
    }
    return true
  }
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  const keysA = Object.keys(recA)
  const keysB = Object.keys(recB)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!
    if (!(key in recB) || !sameJsonValue(recA[key], recB[key])) return false
  }
  return true
}

function sameWindowMeta(
  a: Record<string, Record<string, unknown>> | undefined,
  b: Record<string, Record<string, unknown>> | undefined,
): boolean {
  if (a === b) return true
  const keysA = a ? Object.keys(a) : []
  const keysB = b ? Object.keys(b) : []
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!
    if (!b || !(key in b) || !sameJsonValue(a![key], b[key])) return false
  }
  return true
}

export function sameInspectorBind(
  a: SessionInspectorBind | undefined,
  b: SessionInspectorBind | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if ((a.tab ?? '') !== (b.tab ?? '')) return false
  if ((a.focusedLeafId ?? '') !== (b.focusedLeafId ?? '')) return false
  if (!sameStringArray(a.opened, b.opened)) return false
  if (!sameStringArray(a.pinned, b.pinned)) return false
  if (!sameStringRecord(a.dbPaths, b.dbPaths)) return false
  if (a.splitTree !== b.splitTree) {
    if (!a.splitTree || !b.splitTree || !sameSplitTree(a.splitTree, b.splitTree)) return false
  }
  if (!sameWindowMeta(a.windowMeta, b.windowMeta)) return false
  return true
}

function generateWorkbenchId(kind: WorkbenchKind): string {
  const slug = kind === 'custom' ? 'wb' : kind
  return `wb-${slug}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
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
const pendingBindSyncTimers = new Map<string, ReturnType<typeof setTimeout>>()
const inflightBindPatchIds = new Set<string>()
const pendingCreateIds = new Set<string>()
let serverSyncInflight: Promise<CustomWorkbench[]> | null = null
let remoteBindSyncSuppressDepth = 0

function clearPendingBindSyncTimers() {
  for (const timer of pendingBindSyncTimers.values()) {
    clearTimeout(timer)
  }
  pendingBindSyncTimers.clear()
  inflightBindPatchIds.clear()
}

export function hasPendingLocalBindSync(id: string): boolean {
  return pendingBindSyncTimers.has(id) || inflightBindPatchIds.has(id)
}

export function isSuppressingRemoteBindSync(): boolean {
  return remoteBindSyncSuppressDepth > 0
}

export function runWithoutRemoteBindSync<T>(fn: () => T): T {
  remoteBindSyncSuppressDepth += 1
  try {
    return fn()
  } finally {
    remoteBindSyncSuppressDepth = Math.max(0, remoteBindSyncSuppressDepth - 1)
  }
}

function workbenchClientHeaders(withJson = true): Record<string, string> {
  const headers: Record<string, string> = {}
  if (withJson) headers['content-type'] = 'application/json'
  const clientId = getWorkbenchClientId()
  if (clientId) headers['x-biu-client-id'] = clientId
  return headers
}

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

function recordServerRevisionQuietly(id: string, revision: number | undefined, updatedAt?: number) {
  if (revision === undefined) return
  const cur = ensureState()
  const idx = cur.workbenches.findIndex((item) => item.id === id)
  if (idx < 0) return
  const existing = cur.workbenches[idx]!
  if (existing.revision !== undefined && existing.revision >= revision) return
  const nextList = cur.workbenches.map((item) =>
    item.id === id
      ? {
          ...item,
          revision,
          ...(updatedAt && updatedAt > item.updatedAt ? { updatedAt } : {}),
        }
      : item,
  )
  commit({ ...cur, workbenches: nextList }, { persistList: true })
}

function resetStore() {
  clearPendingBindSyncTimers()
  pendingCreateIds.clear()
  serverSyncInflight = null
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

function canSyncRemote(): boolean {
  return typeof fetch === 'function'
}

function scheduleRemoteBindPatch(id: string, bind: SessionInspectorBind) {
  if (!canSyncRemote() || !id || isSuppressingRemoteBindSync()) return
  const prev = pendingBindSyncTimers.get(id)
  if (prev) clearTimeout(prev)
  const timer = setTimeout(() => {
    pendingBindSyncTimers.delete(id)
    inflightBindPatchIds.add(id)
    void apiFetch(`/api/workbenches/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: workbenchClientHeaders(true),
      body: JSON.stringify({ bind }),
    })
      .then(async (res) => {
        if (!res.ok) return
        const body = (await res.json()) as { workbench?: WorkbenchDefinition }
        if (body?.workbench) {
          recordServerRevisionQuietly(body.workbench.id, body.workbench.revision, body.workbench.updatedAt)
        }
      })
      .catch(() => undefined)
      .finally(() => {
        inflightBindPatchIds.delete(id)
      })
  }, 450)
  pendingBindSyncTimers.set(id, timer)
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

export function saveCustomWorkbenchBind(
  id: string,
  bind: SessionInspectorBind,
  opts?: { syncRemote?: boolean },
) {
  const cur = ensureState()
  const normalized = normalizeInspectorBind(bind) ?? {}
  let workbenches = cur.workbenches
  const idx = workbenches.findIndex((item) => item.id === id)
  const prevBind = latestBindOverlay.get(id) ?? (idx >= 0 ? workbenches[idx]!.bind : undefined)
  const openedOrPinnedChanged =
    !prevBind ||
    !sameStringArray(prevBind.opened, normalized.opened) ||
    !sameStringArray(prevBind.pinned, normalized.pinned)
  const tabsChanged =
    openedOrPinnedChanged ||
    (prevBind.tab ?? '') !== (normalized.tab ?? '') ||
    (prevBind.focusedLeafId ?? '') !== (normalized.focusedLeafId ?? '')
  const bindChanged = tabsChanged || !prevBind || !sameInspectorBind(prevBind, normalized)
  if (!bindChanged && idx >= 0) {
    return
  }
  const addedDefault = idx < 0
  if (idx >= 0) {
    workbenches = workbenches.map((item) => {
      if (item.id === id) return { ...item, bind: normalized, updatedAt: Date.now() }
      const overlay = latestBindOverlay.get(item.id)
      return overlay && overlay !== item.bind ? { ...item, bind: overlay } : item
    })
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
  if (opts?.syncRemote !== false && bindChanged) {
    scheduleRemoteBindPatch(id, normalized)
  }
  // 仅当新增默认工作台或打开/固定标签页列表发生结构变更时通知订阅者；
  // 仅切换 active tab / focusedLeafId 或更新 dbPaths / splitTree 时仅写入 latestBindOverlay 与持久化，
  // 避免在 layoutStore 切 tab 渲染后再触发整棵 Workbench & 侧栏二次全量重渲染。
  if (addedDefault || openedOrPinnedChanged) {
    workbenchStore.set({ ...cur, workbenches })
  }
}

/** 创建新的自定义工作台（支持类型预设或自定义初始布局），乐观写入本地并同步服务端 `/api/workbenches`。 */
export function createCustomWorkbench(input: CreateCustomWorkbenchInput): CustomWorkbench {
  const cur = ensureState()
  const kind = normalizeWorkbenchKind(input.kind, 'general')
  const preset = WORKBENCH_PRESETS[kind] ?? WORKBENCH_PRESETS.general
  const cleanName = input.name.trim() || preset.labelZh
  const now = Date.now()
  let id = input.id?.trim() || generateWorkbenchId(kind)
  while (cur.workbenches.some((item) => item.id === id)) {
    id = generateWorkbenchId(kind)
  }

  const initialBind = input.bind
    ? (normalizeInspectorBind(input.bind) ?? {})
    : input.layout
      ? buildInspectorBindFromDeclarativeLayout(input.layout)
      : buildPresetWorkbenchBind(kind)

  const created: CustomWorkbench = {
    id,
    name: cleanName,
    kind,
    icon: input.icon?.trim() || preset.icon,
    ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    preferredWindowKinds: input.preferredWindowKinds?.length
      ? [...input.preferredWindowKinds]
      : [...preset.preferredWindowKinds],
    bind: initialBind,
    createdAt: now,
    updatedAt: now,
  }

  latestBindOverlay.set(created.id, initialBind)
  const workbenches = [...cur.workbenches, created]
  const switchTo = input.switchTo !== false
  commit(
    {
      ...cur,
      mode: switchTo ? 'independent' : cur.mode,
      activeWorkbenchId: switchTo ? created.id : cur.activeWorkbenchId,
      workbenches,
    },
    {
      persistMode: switchTo && cur.mode !== 'independent',
      persistList: true,
      persistActive: switchTo && cur.activeWorkbenchId !== created.id,
    },
  )
  if (switchTo) {
    writeLegacyIndependentBind(initialBind)
    requestOpenInspectorPane()
  }

  if (canSyncRemote()) {
    pendingCreateIds.add(created.id)
    void apiFetch('/api/workbenches', {
      method: 'POST',
      headers: workbenchClientHeaders(true),
      body: JSON.stringify({
        id: created.id,
        name: created.name,
        kind: created.kind,
        icon: created.icon,
        description: created.description,
        preferredWindowKinds: created.preferredWindowKinds,
        bind: created.bind,
      }),
    })
      .then(async (res) => {
        if (!res.ok) return
        const body = (await res.json()) as { workbench?: WorkbenchDefinition }
        if (body?.workbench) {
          applyRemoteWorkbenchUpsert(body.workbench, { switchTo: false })
        }
      })
      .catch(() => undefined)
      .finally(() => {
        pendingCreateIds.delete(created.id)
      })
  }

  return created
}

/** 将当前窗口布局另存为一个新工作台。 */
export function saveCurrentAsWorkbench(input: {
  name: string
  kind?: WorkbenchKind
  icon?: string
  description?: string
  bind: SessionInspectorBind
  switchTo?: boolean
}): CustomWorkbench {
  return createCustomWorkbench({
    name: input.name,
    kind: input.kind ?? 'custom',
    icon: input.icon,
    description: input.description,
    bind: normalizeInspectorBind(input.bind) ?? {},
    switchTo: input.switchTo ?? true,
  })
}

export function updateCustomWorkbench(id: string, patch: UpdateCustomWorkbenchPatch): CustomWorkbench | null {
  const cur = ensureState()
  const existing = cur.workbenches.find((item) => item.id === id)
  if (!existing) return null
  const nextKind = patch.kind ? normalizeWorkbenchKind(patch.kind, existing.kind) : existing.kind
  const nextName = patch.name !== undefined ? patch.name.trim() || existing.name : existing.name
  const nextIcon =
    patch.icon === null ? undefined : patch.icon !== undefined ? patch.icon.trim() || existing.icon : existing.icon
  const nextDescription =
    patch.description === null
      ? undefined
      : patch.description !== undefined
        ? patch.description.trim() || undefined
        : existing.description
  const nextBind = patch.bind !== undefined ? (normalizeInspectorBind(patch.bind) ?? {}) : existing.bind
  const updated: CustomWorkbench = {
    ...existing,
    name: nextName,
    kind: nextKind,
    ...(nextIcon ? { icon: nextIcon } : {}),
    ...(nextDescription ? { description: nextDescription } : {}),
    ...(patch.preferredWindowKinds ? { preferredWindowKinds: [...patch.preferredWindowKinds] } : {}),
    ...(nextBind ? { bind: nextBind } : {}),
    updatedAt: Date.now(),
  }
  if (patch.icon === null) delete updated.icon
  if (patch.description === null) delete updated.description
  if (nextBind) latestBindOverlay.set(id, nextBind)

  const workbenches = cur.workbenches.map((item) => (item.id === id ? updated : item))
  commit({ ...cur, workbenches }, { persistList: true })

  if (canSyncRemote()) {
    void apiFetch(`/api/workbenches/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: workbenchClientHeaders(true),
      body: JSON.stringify({
        ...(patch.name !== undefined ? { name: updated.name } : {}),
        ...(patch.kind !== undefined ? { kind: updated.kind } : {}),
        ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.preferredWindowKinds !== undefined ? { preferredWindowKinds: updated.preferredWindowKinds } : {}),
        ...(patch.bind !== undefined ? { bind: updated.bind } : {}),
      }),
    })
      .then(async (res) => {
        if (!res.ok) return
        const body = (await res.json()) as { workbench?: WorkbenchDefinition }
        if (body?.workbench) {
          recordServerRevisionQuietly(body.workbench.id, body.workbench.revision, body.workbench.updatedAt)
        }
      })
      .catch(() => undefined)
  }

  return updated
}

export function renameCustomWorkbench(id: string, name: string): CustomWorkbench | null {
  const clean = name.trim()
  if (!clean) return null
  return updateCustomWorkbench(id, { name: clean })
}

export function deleteCustomWorkbench(id: string, fallbackWorkbenchId?: string): boolean {
  const cur = ensureState()
  if (id === DEFAULT_CUSTOM_WORKBENCH_ID || cur.workbenches.length <= 1) return false
  if (!cur.workbenches.some((item) => item.id === id)) return false
  const workbenches = cur.workbenches.filter((item) => item.id !== id)
  if (workbenches.length === 0) return false

  latestBindOverlay.delete(id)
  pendingCreateIds.delete(id)
  inflightBindPatchIds.delete(id)
  const pendingTimer = pendingBindSyncTimers.get(id)
  if (pendingTimer) {
    clearTimeout(pendingTimer)
    pendingBindSyncTimers.delete(id)
  }

  let nextActiveId = cur.activeWorkbenchId
  if (nextActiveId === id) {
    const preferred =
      (fallbackWorkbenchId && workbenches.find((w) => w.id === fallbackWorkbenchId)?.id) ||
      workbenches.find((w) => w.id === DEFAULT_CUSTOM_WORKBENCH_ID)?.id ||
      workbenches[0]!.id
    nextActiveId = preferred
  }
  commit(
    { ...cur, activeWorkbenchId: nextActiveId, workbenches },
    { persistList: true, persistActive: nextActiveId !== cur.activeWorkbenchId },
  )

  if (canSyncRemote()) {
    void apiFetch(`/api/workbenches/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: workbenchClientHeaders(false),
    }).catch(() => undefined)
  }
  return true
}

/** 消费来自 Host WS 的工作台创建/更新事件（不反向请求服务端）。 */
export function applyRemoteWorkbenchUpsert(
  raw: WorkbenchDefinition | Partial<CustomWorkbench>,
  opts?: { switchTo?: boolean },
): CustomWorkbench | null {
  const normalized = normalizeCustomWorkbenchItem(raw)
  if (!normalized) return null
  const cur = ensureState()
  const existing = cur.workbenches.find((item) => item.id === normalized.id)
  // Drop stale out-of-order WS revisions when both sides carry a server revision
  if (
    existing &&
    existing.revision !== undefined &&
    normalized.revision !== undefined &&
    normalized.revision < existing.revision
  ) {
    return existing
  }
  const hasPendingLocalBind = hasPendingLocalBindSync(normalized.id)
  const localOverlay = latestBindOverlay.get(normalized.id)
  // Only preserve local bind while this tab has an active unsynced edit (never drop remote updates due to clock skew!)
  const keepLocalBind = Boolean(existing && hasPendingLocalBind)
  const mergedItem: CustomWorkbench = existing
    ? {
        ...existing,
        ...normalized,
        ...(keepLocalBind
          ? { bind: localOverlay ?? existing.bind, updatedAt: Math.max(existing.updatedAt, normalized.updatedAt) }
          : {}),
      }
    : normalized
  const switchTo = opts?.switchTo === true
  if (
    existing &&
    !switchTo &&
    existing.name === mergedItem.name &&
    existing.kind === mergedItem.kind &&
    existing.icon === mergedItem.icon &&
    existing.description === mergedItem.description &&
    existing.revision === mergedItem.revision &&
    sameStringArray(existing.preferredWindowKinds, mergedItem.preferredWindowKinds) &&
    sameInspectorBind(existing.bind, mergedItem.bind)
  ) {
    return existing
  }
  const workbenches = existing
    ? cur.workbenches.map((item) => (item.id === mergedItem.id ? mergedItem : item))
    : [...cur.workbenches, mergedItem]
  if (mergedItem.bind && !keepLocalBind) {
    latestBindOverlay.set(mergedItem.id, mergedItem.bind)
  }
  commit(
    {
      ...cur,
      mode: switchTo ? 'independent' : cur.mode,
      activeWorkbenchId: switchTo ? mergedItem.id : cur.activeWorkbenchId,
      workbenches,
    },
    {
      persistMode: switchTo && cur.mode !== 'independent',
      persistList: true,
      persistActive: switchTo && cur.activeWorkbenchId !== mergedItem.id,
    },
  )
  return mergedItem
}

/** 消费来自 Host WS 的工作台删除事件（不反向请求服务端）。 */
export function applyRemoteWorkbenchDelete(id: string, fallbackWorkbenchId?: string): boolean {
  const cur = ensureState()
  if (!cur.workbenches.some((item) => item.id === id)) return false
  let workbenches = cur.workbenches.filter((item) => item.id !== id)
  if (workbenches.length === 0) {
    workbenches = [defaultCustomWorkbench()]
  }
  latestBindOverlay.delete(id)
  pendingCreateIds.delete(id)
  inflightBindPatchIds.delete(id)
  const pendingTimer = pendingBindSyncTimers.get(id)
  if (pendingTimer) {
    clearTimeout(pendingTimer)
    pendingBindSyncTimers.delete(id)
  }
  let nextActiveId = cur.activeWorkbenchId
  if (nextActiveId === id) {
    nextActiveId =
      (fallbackWorkbenchId && workbenches.find((w) => w.id === fallbackWorkbenchId)?.id) ||
      workbenches.find((w) => w.id === DEFAULT_CUSTOM_WORKBENCH_ID)?.id ||
      workbenches[0]!.id
  }
  commit(
    { ...cur, activeWorkbenchId: nextActiveId, workbenches },
    { persistList: true, persistActive: nextActiveId !== cur.activeWorkbenchId },
  )
  return true
}

/** 从服务端 `/api/workbenches` 拉取多工作台列表，并仅在首次迁移时将旧版 localStorage 自定义工作台迁移上云（离线时静默回退本地）。 */
export async function syncWorkbenchesFromServer(): Promise<CustomWorkbench[]> {
  if (!canSyncRemote()) return ensureState().workbenches
  if (serverSyncInflight) return serverSyncInflight

  let task: Promise<CustomWorkbench[]> | null = null
  task = (async (): Promise<CustomWorkbench[]> => {
    try {
      const res = await apiFetch('/api/workbenches')
      if (!res.ok) return ensureState().workbenches
      const body = (await res.json()) as { workbenches?: WorkbenchDefinition[] }
      if (!body || !Array.isArray(body.workbenches)) return ensureState().workbenches

      const remoteList = normalizeCustomWorkbenches(body.workbenches)
      const localState = ensureState()
      const remoteById = new Map(remoteList.map((item) => [item.id, item]))

      // Auto-migrate legacy localStorage custom workbenches ONCE per workspace (persisted marker in
      // localStorage ensures workbenches deleted on the server NEVER resurrect on reload or workspace switch).
      if (!readLegacyMigrationDone()) {
        const toMigrate = localState.workbenches.filter(
          (localWb) =>
            localWb.id !== DEFAULT_CUSTOM_WORKBENCH_ID &&
            !remoteById.has(localWb.id) &&
            !pendingCreateIds.has(localWb.id),
        )
        let migrationNetworkFailed = false
        for (const legacy of toMigrate) {
          try {
            const createdRes = await apiFetch('/api/workbenches', {
              method: 'POST',
              headers: workbenchClientHeaders(true),
              body: JSON.stringify({
                id: legacy.id,
                name: legacy.name,
                kind: legacy.kind,
                icon: legacy.icon,
                description: legacy.description,
                preferredWindowKinds: legacy.preferredWindowKinds,
                bind: latestBindOverlay.get(legacy.id) ?? legacy.bind,
              }),
            })
            if (createdRes.ok) {
              const createdBody = (await createdRes.json()) as { workbench?: WorkbenchDefinition }
              const migrated = normalizeCustomWorkbenchItem(createdBody?.workbench) ?? legacy
              remoteById.set(migrated.id, migrated)
            } else {
              remoteById.set(legacy.id, legacy)
            }
          } catch {
            migrationNetworkFailed = true
            remoteById.set(legacy.id, legacy)
          }
        }
        if (!migrationNetworkFailed) {
          writeLegacyMigrationDone()
        }
      }

      // Preserve any workbenches currently being created in-flight by this tab
      for (const id of pendingCreateIds) {
        if (!remoteById.has(id)) {
          const localCreated = localState.workbenches.find((w) => w.id === id)
          if (localCreated) remoteById.set(id, localCreated)
        }
      }

      const merged = [...remoteById.values()]
      if (merged.length === 0) {
        merged.push(defaultCustomWorkbench(readLegacyIndependentBind()))
      }

      // Only preserve local bind overlays that have an active pending/in-flight local edit
      // (avoid comparing browser vs server wall clocks which causes clock-skew data loss).
      const finalList = merged.map((remoteWb) => {
        const overlay = latestBindOverlay.get(remoteWb.id)
        if (overlay && hasPendingLocalBindSync(remoteWb.id)) {
          return { ...remoteWb, bind: overlay }
        }
        if (remoteWb.bind) {
          latestBindOverlay.set(remoteWb.id, remoteWb.bind)
        }
        return remoteWb
      })

      const curNow = ensureState()
      const nextActiveId = finalList.some((w) => w.id === curNow.activeWorkbenchId)
        ? curNow.activeWorkbenchId
        : (finalList.find((w) => w.id === DEFAULT_CUSTOM_WORKBENCH_ID)?.id ?? finalList[0]!.id)

      commit(
        {
          ...curNow,
          activeWorkbenchId: nextActiveId,
          workbenches: finalList,
        },
        { persistList: true, persistActive: nextActiveId !== curNow.activeWorkbenchId },
      )
      return finalList
    } catch {
      return ensureState().workbenches
    } finally {
      if (serverSyncInflight === task) serverSyncInflight = null
    }
  })()

  serverSyncInflight = task
  return task
}

export function resetWorkbenchStoreForTests() {
  resetStore()
}
