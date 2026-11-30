/** 检查器里每个数据库 Tab 有自己的路径，不改中间主界面。 */

import { readStorageString, writeStorageString } from '@biu/biu-ui/client-storage'
import { registerWorkspaceCache } from '@biu/biu-ui/cache'
import { CONTENT_JUMP_EVENT, parseContentJump } from '@biu/type-file-system'
import { parseAppPath } from '@biu/web-session-view'
import { normalizeCollectionPath } from '../paths.ts'
import {
  DATA_MODULE,
  DATA_MODULE_PATH,
  TRASH_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  databaseAllViewPath,
  databaseRecordPath,
  databaseViewPath,
} from './database-path.ts'
import {
  INSPECTOR_OPEN_EVENT,
  INSPECTOR_PANE_CLOSED_EVENT,
  INSPECTOR_REVEAL_EVENT,
  INSPECTOR_TAB_EVENT,
  SAVED_VIEW_EVENT,
} from './fsdb-events.ts'
import { activeViewStorageKey, upsertSavedView, savedViewFromRecord } from './view-storage.ts'
import { type SavedView } from './saved-view.ts'

const DEFAULT_PANE = 'database'
const listeners = new Set<() => void>()
const paths = new Map<string, string>()
const workingViews = new Map<string, string>()
const abandonedPanes = new Set<string>()
const working = new Set<string>()
const workingListeners = new Set<() => void>()

registerWorkspaceCache('inspector-db-route', () => {
  paths.clear()
  workingViews.clear()
  abandonedPanes.clear()
  working.clear()
  for (const fn of listeners) fn()
  for (const fn of workingListeners) fn()
})
const FOLLOW_KEY = 'inspector.agentFollow'
const followListeners = new Set<() => void>()
let followLoaded = false
let follow = false

function bumpFollow() {
  for (const fn of followListeners) fn()
}

function readFollow() {
  if (followLoaded) return follow
  followLoaded = true
  try {
    follow = readStorageString(FOLLOW_KEY) === '1'
  } catch {
    follow = false
  }
  return follow
}

export function subscribeInspectorAgentFollow(fn: () => void) {
  followListeners.add(fn)
  return () => {
    followListeners.delete(fn)
  }
}

/** 开：Agent 改库时右侧检查器跟着打开/跳转。关：自己看，不被打断。默认关。 */
export function isInspectorAgentFollow() {
  return readFollow()
}

export function setInspectorAgentFollow(next: boolean) {
  followLoaded = true
  const value = Boolean(next)
  if (follow === value) {
    try {
      writeStorageString(FOLLOW_KEY, follow ? '1' : '0')
    } catch {
      /* ignore */
    }
    return
  }
  follow = value
  try {
    writeStorageString(FOLLOW_KEY, follow ? '1' : '0')
  } catch {
    /* ignore */
  }
  bumpFollow()
}

function slotTabId(openedId: string) {
  const split = openedId.indexOf('::')
  return split === -1 ? openedId : openedId.slice(0, split)
}

function paneIdsForTab(tabId: string) {
  const ids = new Set<string>([tabId])
  for (const id of paths.keys()) {
    if (id === tabId || slotTabId(id) === tabId) ids.add(id)
  }
  return [...ids]
}

export function subscribeInspectorAgentWorking(fn: () => void) {
  workingListeners.add(fn)
  return () => {
    workingListeners.delete(fn)
  }
}

function bumpWorking() {
  for (const fn of workingListeners) fn()
}

export function isInspectorAgentWorking(collection: string) {
  return working.has(normalizeCollectionPath(collection))
}

export function setInspectorAgentWorking(collection: string, next: boolean) {
  const path = normalizeCollectionPath(collection)
  if (!path || path === '/') return
  const had = working.has(path)
  if (next && !had) {
    working.add(path)
    bumpWorking()
    return
  }
  if (!next && had) {
    working.delete(path)
    bumpWorking()
  }
}

export function subscribeInspectorDbPath(fn: () => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

function bump() {
  for (const fn of listeners) fn()
}

export function isInspectorDatabasePath(pathname: string) {
  const path = String(pathname || '').split('?')[0]
  return path.startsWith(`${DATA_MODULE_PATH}/`) && path.slice(DATA_MODULE_PATH.length + 1).replace(/\/+$/, '').length > 0
}

function panePath(paneId = DEFAULT_PANE) {
  const mem = paths.get(paneId)
  return mem && isInspectorDatabasePath(mem) ? mem : ''
}

export function getInspectorDbPath(paneId = DEFAULT_PANE) {
  return panePath(paneId)
}

/** 测试用：清空内存路径。 */
export function resetInspectorDbPathMemory() {
  paths.clear()
  workingViews.clear()
  abandonedPanes.clear()
}

/** 用户或 Agent 切到的视图。之后的库操作停在这张视图上。 */
export function rememberInspectorWorkingView(collection: string, viewId: string) {
  const path = normalizeCollectionPath(collection)
  const id = String(viewId ?? '').trim()
  if (!path || path === '/' || !id) return
  workingViews.set(path, id)
}

function storedActiveView(collection: string) {
  try {
    return String(readStorageString(activeViewStorageKey(collection)) ?? '').trim()
  } catch {
    return ''
  }
}

function inspectorWorkingView(collection: string) {
  return workingViews.get(collection) || storedActiveView(collection)
}

function viewOnInspectorPath(href: string) {
  const parsed = parseAppPath(String(href || '').split('?')[0], [DATA_MODULE])
  if (parsed.kind !== 'collection-view' && parsed.kind !== 'record') return null
  const viewId = String(parsed.viewId ?? '').trim()
  if (!parsed.collection || !viewId) return null
  return { collection: normalizeCollectionPath(parsed.collection), viewId }
}

/** 这张表已经打开的列表栏。记录栏不算，避免把列表视图盖掉。 */
function openListView(collection: string) {
  const tabId = inspectorCollectionTabId(collection)
  for (const id of paneIdsForTab(tabId)) {
    const href = getInspectorDbPath(id)
    if (!href || inspectorPathIsRecord(href)) continue
    const parsed = viewOnInspectorPath(href)
    if (parsed?.collection === collection) return parsed.viewId
  }
  return ''
}

export function setInspectorDbPath(paneId: string, next?: string) {
  const id = next === undefined ? DEFAULT_PANE : paneId
  const path = next === undefined ? paneId : next
  const stored = isInspectorDatabasePath(path) ? path : ''
  if (stored) abandonedPanes.delete(id)
  if ((paths.get(id) ?? '') === stored) {
    if (stored) mergeDuplicateInspectorPanes(id)
    return
  }
  if (!stored) paths.delete(id)
  else paths.set(id, stored)
  bump()
  if (stored) mergeDuplicateInspectorPanes(id)
}

function listStoredPaneIds() {
  return [...paths.keys()]
}

/** 当前检查器各栏路径，写入 session.config.inspector.dbPaths。 */
export function snapshotInspectorDbPaths(): Record<string, string> {
  const next: Record<string, string> = {}
  for (const paneId of listStoredPaneIds()) {
    const path = panePath(paneId)
    if (path) next[paneId] = path
  }
  return next
}

/** 切 session 时用该条记录覆盖全局栏路径，避免多 session 抢一份。 */
export function restoreInspectorDbPaths(next?: Record<string, string>) {
  const incoming: Record<string, string> = {}
  if (next) {
    for (const [paneId, path] of Object.entries(next)) {
      const id = String(paneId).trim()
      const stored = isInspectorDatabasePath(path) ? path : ''
      if (id && stored) incoming[id] = stored
    }
  }
  const stale = [...listStoredPaneIds()].filter((id) => !(id in incoming))
  for (const paneId of stale) paths.delete(paneId)
  abandonedPanes.clear()
  for (const [paneId, path] of Object.entries(incoming)) paths.set(paneId, path)
  bump()
  return mergeDuplicateInspectorPanes()
}

/** 关掉检查器里这一栏时清掉路径，避免左侧再点同一页又把右侧弹回来。 */
export function clearInspectorDbPath(paneId: string) {
  if (!paneId) return
  abandonedPanes.add(paneId)
  setInspectorDbPath(paneId, '')
}

export function isInspectorPaneAbandoned(paneId: string) {
  return abandonedPanes.has(paneId)
}

export function inspectorCollectionTabId(collection: string) {
  return `database:${collection}`
}

/** 同一数据页：记录叶节点忽略视图段和 query。 */
export function inspectorPageKey(href: string) {
  const path = String(href || '').split('?')[0]
  const parsed = parseAppPath(path, [DATA_MODULE])
  if (parsed.kind === 'record' && parsed.recordId) {
    return `${DATA_MODULE_PATH}${normalizeCollectionPath(parsed.collection)}/record/${parsed.recordId}`
  }
  return path
}

function paneWithHref(tabId: string, href: string) {
  const key = inspectorPageKey(href)
  if (!key) return undefined
  return paneIdsForTab(tabId).find((id) => inspectorPageKey(getInspectorDbPath(id)) === key)
}

function paneWithPageKey(href: string) {
  const key = inspectorPageKey(href)
  if (!key) return undefined
  for (const id of listStoredPaneIds()) {
    if (inspectorPageKey(panePath(id)) === key) return id
  }
  return undefined
}

function pickCanonicalPane(ids: string[], prefer?: string) {
  if (prefer && ids.includes(prefer)) return prefer
  const base = ids.find((id) => !id.includes('::'))
  if (base) return base
  return ids.slice().sort()[0]!
}

function emitInspectorPanesClosed(ids: string[]) {
  for (const id of ids) {
    window.dispatchEvent(new CustomEvent(INSPECTOR_PANE_CLOSED_EVENT, { detail: id }))
  }
}

/** 同一数据页只留一栏；关掉重复实例。 */
export function mergeDuplicateInspectorPanes(prefer?: string) {
  const groups = new Map<string, string[]>()
  for (const paneId of listStoredPaneIds()) {
    const key = inspectorPageKey(panePath(paneId))
    if (!key) continue
    const list = groups.get(key) ?? []
    list.push(paneId)
    groups.set(key, list)
  }
  const closed: string[] = []
  for (const ids of groups.values()) {
    if (ids.length < 2) continue
    const keep = pickCanonicalPane(ids, prefer)
    for (const id of ids) {
      if (id === keep) continue
      paths.delete(id)
      abandonedPanes.add(id)
      closed.push(id)
    }
  }
  if (closed.length) {
    bump()
    emitInspectorPanesClosed(closed)
  }
  return closed
}

function inspectorPathIsRecord(href: string) {
  return inspectorPageKey(href).includes('/record/')
}

/** 加号再开同一张表的默认视图时，复用已有列表栏。详情栏和已关掉的栏不复用。 */
export function reuseInspectorOfferPane(tabId: string, opened: string[]) {
  const collection = tabId.startsWith('database:') ? tabId.slice('database:'.length) : ''
  const defaultKey = collection ? inspectorPageKey(databaseAllViewPath(collection)) : ''
  for (const id of opened) {
    if (slotTabId(id) !== tabId) continue
    if (isInspectorPaneAbandoned(id)) continue
    const path = getInspectorDbPath(id)
    if (!path) return id
    if (inspectorPathIsRecord(path)) continue
    const key = inspectorPageKey(path)
    if (defaultKey && key === defaultKey) return id
  }
  return undefined
}

function revealInspectorPane(paneId: string, href: string) {
  setInspectorDbPath(paneId, href)
  const live = paneWithPageKey(href) ?? paneId
  window.dispatchEvent(new Event(INSPECTOR_OPEN_EVENT))
  window.dispatchEvent(new CustomEvent(INSPECTOR_TAB_EVENT, { detail: live }))
}

function nextInspectorPaneId(tabId: string) {
  return `${tabId}::${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

/** 右侧已经打开同一路径时只聚焦，不新开。 */
export function focusInspectorIfOpen(collection: string, href: string) {
  const pane = paneWithHref(inspectorCollectionTabId(collection), href)
  if (!pane) return false
  revealInspectorPane(pane, href)
  return true
}

/** 右侧检查器打开这条路径，中间主界面不动。同一数据页只聚焦；unique 时不同页才新开。 */
export function showInInspector(collection: string, href: string, opts?: { unique?: boolean; newTab?: boolean }) {
  const tabId = inspectorCollectionTabId(collection)
  const unique = opts?.unique === true
  const same = paneWithHref(tabId, href) ?? paneWithPageKey(href)
  if (same) {
    revealInspectorPane(same, href)
    return
  }
  if (opts?.newTab) {
    revealInspectorPane(nextInspectorPaneId(tabId), href)
    return
  }
  const paneIds = paneIdsForTab(tabId)
  if (unique) {
    const live = paneIds.filter((id) => getInspectorDbPath(id))
    // 从「全部页面」这类列表栏打开同一条记录时，把这一栏切过去，不要再开一栏同页。
    if (inspectorPathIsRecord(href)) {
      const listPane = live.find((id) => !inspectorPathIsRecord(getInspectorDbPath(id)))
      if (listPane) {
        revealInspectorPane(listPane, href)
        return
      }
    }
    const target = live.length ? nextInspectorPaneId(tabId) : tabId
    revealInspectorPane(target, href)
    return
  }
  revealInspectorPane(tabId, href)
}

/** 已打开这条记录的检查器栏切到回收站里的同一行，主界面不动。 */
export function moveInspectorRecordsToTrash(collection: string, recordIds: string[]) {
  const table = normalizeCollectionPath(collection)
  if (!table || table === '/' || table === TRASH_COLLECTION_PATH) return
  const viewId = 'all'
  for (const raw of recordIds) {
    const recordId = String(raw ?? '').trim()
    if (!recordId) continue
    const pane = paneWithPageKey(databaseRecordPath(table, recordId))
    if (!pane) continue
    const trashId = `${table.replace(/^\//, '')}::${recordId}`
    setInspectorDbPath(pane, databaseRecordPath(TRASH_COLLECTION_PATH, trashId, viewId))
  }
}

/** 右侧检查器打开这条记录。同一页已在检查器里则只聚焦。newTab 时不占用当前列表栏。 */
export function showRecordInInspector(
  collection: string,
  recordId: string,
  viewId?: string | null,
  opts?: { newTab?: boolean },
) {
  const view = String(viewId ?? '').trim() || openListView(collection) || inspectorWorkingView(collection)
  if (view) rememberInspectorWorkingView(collection, view)
  showInInspector(collection, databaseRecordPath(collection, recordId, view || undefined), {
    unique: true,
    newTab: opts?.newTab === true,
  })
}

/** 工具查/改/删某张表后：打开右侧检查器并切到该表（中间主界面不动）。 */
export function applyDatabaseReveal(reveal: unknown) {
  if (!reveal || typeof reveal !== 'object' || Array.isArray(reveal)) return
  const rec = reveal as { collection?: unknown; recordId?: unknown; viewId?: unknown; unique?: unknown }
  const collection = normalizeCollectionPath(String(rec.collection ?? ''))
  if (!collection || collection === '/') return
  const unique = rec.unique === true
  const explicitView = String(rec.viewId ?? '').trim()
  if (explicitView) rememberInspectorWorkingView(collection, explicitView)
  const recordId = String(rec.recordId ?? '').trim()
  const viewId = explicitView || openListView(collection) || inspectorWorkingView(collection)
  if (recordId) {
    showInInspector(collection, databaseRecordPath(collection, recordId, viewId || undefined), { unique })
    return
  }
  if (viewId) {
    showInInspector(collection, databaseViewPath(collection, viewId), { unique })
    return
  }
  showInInspector(collection, databaseAllViewPath(collection), { unique })
}

/** 视图表写入立刻套到来源表；检查器跟随仍只跟当前主 Session。 */
export function applyDatabaseChannelPayload(payload: unknown, currentSessionId?: string | null) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
  const reveal = (payload as { reveal?: unknown }).reveal
  const revealRec = reveal && typeof reveal === 'object' && !Array.isArray(reveal) ? (reveal as { collection?: unknown; viewId?: unknown }) : null
  const collection = normalizeCollectionPath(String(revealRec?.collection ?? ''))
  const savedRaw = (payload as { savedView?: unknown }).savedView
  const savedView = savedViewFromPayload(savedRaw, revealRec?.viewId)
  const tablePath = savedViewTablePath(savedRaw, collection)
  if (savedView && tablePath) {
    upsertSavedView(tablePath, savedView)
    window.dispatchEvent(new CustomEvent(SAVED_VIEW_EVENT, { detail: { collection: tablePath, view: savedView } }))
  }
  const sessionId = String((payload as { sessionId?: unknown }).sessionId ?? '').trim()
  const sessionOk = Boolean(sessionId && currentSessionId && sessionId === String(currentSessionId))
  const phase = String((payload as { phase?: unknown }).phase ?? '')
  if (sessionOk && collection && collection !== '/') {
    if (isInspectorAgentFollow()) applyDatabaseReveal(reveal)
    setInspectorAgentWorking(collection, phase !== 'done')
  }
  if (phase === 'done') {
    const jump = parseContentJump((payload as { contentJump?: unknown }).contentJump)
    if (jump) window.dispatchEvent(new CustomEvent(CONTENT_JUMP_EVENT, { detail: jump }))
  }
}

function savedViewFromPayload(raw: unknown, revealViewId: unknown): SavedView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const parsed = savedViewFromRecord({
    viewId: rec.id ?? rec.viewId ?? revealViewId,
    title: rec.name ?? rec.title,
    mode: rec.mode,
    sortField: rec.sortField,
    sortDir: rec.sortDir,
    sorts: rec.sorts,
    query: rec.query,
    groupBy: rec.groupBy,
    columns: rec.columns,
    filters: rec.filters,
    filterTree: rec.filterTree,
    tree: rec.tree,
    wrap: rec.wrap,
    truncate: rec.truncate,
    pageSize: rec.pageSize,
    columnWidths: rec.columnWidths,
  })
  return parsed
}

function savedViewTablePath(raw: unknown, revealCollection: string) {
  const fromRow =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? normalizeCollectionPath(String((raw as { tablePath?: unknown }).tablePath ?? ''))
      : '/'
  const fromReveal = revealCollection === VIEWS_COLLECTION_PATH ? '/' : revealCollection
  const path = fromRow && fromRow !== '/' && fromRow !== VIEWS_COLLECTION_PATH ? fromRow : fromReveal
  if (!path || path === '/' || path === VIEWS_COLLECTION_PATH) return ''
  return path
}

export {
  INSPECTOR_PANE_CLOSED_EVENT,
  INSPECTOR_REVEAL_EVENT,
  SAVED_VIEW_EVENT,
}

function onInspectorReveal(event: Event) {
  applyDatabaseReveal((event as CustomEvent).detail)
}

function onInspectorPaneClosed(event: Event) {
  const detail = (event as CustomEvent).detail
  const paneId = typeof detail === 'string' ? detail : String((detail as { paneId?: unknown })?.paneId ?? '')
  if (paneId.startsWith('database:')) clearInspectorDbPath(paneId)
}

if (typeof window !== 'undefined') {
  window.addEventListener(INSPECTOR_REVEAL_EVENT, onInspectorReveal)
  window.addEventListener(INSPECTOR_PANE_CLOSED_EVENT, onInspectorPaneClosed)
}
