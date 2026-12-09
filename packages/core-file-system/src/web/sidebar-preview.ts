import type { CollectionSchema, DbRecord } from '@biu/type-file-system'
import { BoundedMap, registerWorkspaceCache } from '@biu/web-client/cache'
import { createExternalStore } from '@biu/web-client/external-store'
import { localizeSessionMascotTitle } from '@biu/types/session'
import { getLocale, type Locale } from '@biu/public-i18n'
import { localizeDefaultRecordTitle, localizeSeededViewName } from '../shared/locales/index.ts'
import { normalizeRecordIconValue } from '@biu/biu-ui/record-icon'
import type { SavedView } from './saved-view.ts'
import { DATA_COLLECTION_PATH, TRASH_COLLECTION_PATH, VIEWS_COLLECTION_PATH } from './database-path.ts'
import { listCollection, readJson } from './db-client.ts'
import { FSDB_LIST_READY_EVENT } from './fsdb-events.ts'
import { viewForPath } from './view-storage.ts'

export const SIDEBAR_PREVIEW_PAGE = 20
export const SIDEBAR_PREVIEW_MAX = 100
export const VIEW_PREVIEW_IDLE_MS = 800

let paintedListReady = false

export function resetPaintedListReady() {
  paintedListReady = false
}

export function markPaintedListReady() {
  paintedListReady = true
}

export function isPaintedListReady() {
  return paintedListReady
}

/** 侧栏预览等首屏 list 画完再拉，避免和主表抢同一轮 /api/db/list。 */
export function whenListIdle(fn: () => void, idleMs = VIEW_PREVIEW_IDLE_MS) {
  let cancelled = false
  let timer = 0
  const run = () => {
    if (!cancelled) fn()
  }
  if (typeof window === 'undefined') {
    run()
    return () => {
      cancelled = true
    }
  }
  if (paintedListReady) {
    timer = window.setTimeout(run, idleMs)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }
  const onReady = () => {
    window.removeEventListener(FSDB_LIST_READY_EVENT, onReady)
    timer = window.setTimeout(run, idleMs)
  }
  window.addEventListener(FSDB_LIST_READY_EVENT, onReady)
  return () => {
    cancelled = true
    window.clearTimeout(timer)
    window.removeEventListener(FSDB_LIST_READY_EVENT, onReady)
  }
}

export type PreviewPage = {
  items: DbRecord[]
  total: number
  schema?: CollectionSchema
}

export function previewCacheKey(path: string, view: Pick<SavedView, 'id' | 'sortField' | 'sortDir' | 'filters' | 'query' | 'groupBy'>) {
  return `${path}\0${view.id}\0${view.sortField}\0${view.sortDir}\0${view.groupBy ?? ''}\0${JSON.stringify(view.filters ?? {})}\0${view.query ?? ''}`
}

export function normalizeRecordEmoji(value: unknown) {
  return normalizeRecordIconValue(value)
}

export function recordPreviewEmoji(row: DbRecord) {
  return normalizeRecordEmoji(row.emoji)
}

export function localizeRecordTitle(
  row: DbRecord,
  raw: string,
  collectionPath?: string,
  locale: Locale = getLocale(),
): string {
  if (!raw) return raw
  const directMascot = row.mascot as { shape?: unknown; color?: unknown; eye?: unknown } | undefined
  const shape =
    typeof directMascot?.shape === 'string'
      ? directMascot.shape
      : typeof row.mascotShape === 'string'
        ? row.mascotShape
        : ''
  const color =
    typeof directMascot?.color === 'string'
      ? directMascot.color
      : typeof row.mascotColor === 'string'
        ? row.mascotColor
        : ''
  if (shape && color) {
    const eyeRaw = directMascot?.eye ?? row.mascotEye
    const eye = typeof eyeRaw === 'number' ? eyeRaw : undefined
    const localized = localizeSessionMascotTitle(raw, { shape, color, eye }, locale)
    if (localized) return localized
  }
  if (collectionPath === VIEWS_COLLECTION_PATH || (typeof row.viewId === 'string' && row.viewId)) {
    const localizedView = localizeSeededViewName(
      raw,
      typeof row.tablePath === 'string' ? row.tablePath : undefined,
      typeof row.viewId === 'string' ? row.viewId : undefined,
      locale,
    )
    if (localizedView) return localizedView
  }
  return localizeDefaultRecordTitle(raw, locale)
}

export function recordPreviewLabel(row: DbRecord, labelField?: string, collectionPath?: string) {
  if (labelField) {
    const labeled = row[labelField]
    if (labeled != null && String(labeled).trim()) return localizeRecordTitle(row, String(labeled), collectionPath)
  }
  for (const key of ['title', 'name', 'label']) {
    const value = row[key]
    if (value != null && String(value).trim()) return localizeRecordTitle(row, String(value), collectionPath)
  }
  return String(row.id)
}

/** 面包屑与列表共用：labelField 若是 id，改走 title/name，避免只显示编号。 */
export function crumbRecordLabel(row: DbRecord, labelField?: string) {
  return recordPreviewLabel(row, labelField && labelField !== 'id' ? labelField : undefined)
}

export function nextPreviewLimit(loaded: number, total: number) {
  if (loaded >= total) return 0
  return Math.min(SIDEBAR_PREVIEW_PAGE, SIDEBAR_PREVIEW_MAX - loaded, total - loaded)
}

const totalCache = new BoundedMap<string, number>(256)
const totalsTick = createExternalStore(0)

registerWorkspaceCache('sidebar-preview-totals', () => {
  invalidatePreviewTotals()
})

export function invalidatePreviewTotalsForFsdbChange(change: { scope?: string; path?: string } | null | undefined) {
  if (!change) return
  if (change.scope === 'tags') {
    invalidatePreviewTotals()
    return
  }
  if (change.scope !== 'records') return
  const raw = String(change.path ?? '').trim()
  if (!raw) {
    invalidatePreviewTotals()
    return
  }
  const firstSegment = raw.split('/').filter(Boolean)[0]
  if (!firstSegment) {
    invalidatePreviewTotals()
    return
  }
  const collection = `/${firstSegment}`
  forgetPreviewTotalsForPath(collection)
  if (collection !== DATA_COLLECTION_PATH && collection !== TRASH_COLLECTION_PATH) {
    forgetPreviewTotalsForPath(DATA_COLLECTION_PATH)
  }
}

export function rememberPreviewTotal(key: string, total: number) {
  if (totalCache.get(key) === total) return
  totalCache.set(key, total)
  totalsTick.set((v) => v + 1)
}

export function invalidatePreviewTotals() {
  totalCache.clear()
  totalsTick.set((v) => v + 1)
}

/** Drop sibling-view counts for this table so they refetch; keep the open view’s bumped total. */
export function forgetPreviewTotalsForPath(path: string, keepPrefix?: string) {
  const prefix = `${path}\0`
  let dropped = false
  for (const key of [...totalCache.keys()]) {
    if (key !== path && !key.startsWith(prefix)) continue
    if (keepPrefix && (key === keepPrefix || key.startsWith(keepPrefix))) continue
    totalCache.delete(key)
    dropped = true
  }
  if (!dropped) return
  totalsTick.set((v) => v + 1)
}

export function rememberPreviewTotalForView(path: string, viewId: string | null | undefined, total: number) {
  const id = String(viewId ?? '')
  const keepPrefix = id ? `${path}\0${id}\0` : ''
  let hit = false
  if (keepPrefix) {
    for (const key of [...totalCache.keys()]) {
      if (!key.startsWith(keepPrefix)) continue
      rememberPreviewTotal(key, total)
      hit = true
    }
  }
  if (!hit && id) {
    const view = viewForPath(path, id)
    if (view) rememberPreviewTotal(viewTotalKey(path, view), total)
  }
}

export function getPreviewTotalsVersion() {
  return totalsTick.getSnapshot()
}

export function getPreviewTotal(key: string) {
  return totalCache.get(key)
}

export function subscribePreviewTotals(fn: () => void) {
  return totalsTick.subscribe(fn)
}

export function viewTotalKey(path: string, view: Pick<SavedView, 'id' | 'sortField' | 'sortDir' | 'filters' | 'query'>) {
  return previewCacheKey(path, view)
}

function isCurrentView(opts: {
  path: string
  view: Pick<SavedView, 'id'>
  collectionPath: string
  activeViewId?: string | null
}) {
  return opts.path === opts.collectionPath && opts.view.id === opts.activeViewId
}

/** 当前表已经拉过这一页，侧栏展开不再另开一次 list。 */
export function shouldFetchViewPreview(opts: {
  path: string
  view: Pick<SavedView, 'id'>
  collectionPath: string
  activeViewId?: string | null
}) {
  return !isCurrentView(opts)
}

export async function writeRecordEmoji(path: string, recordId: string, emoji: string) {
  const next = normalizeRecordEmoji(emoji)
  const body = await readJson<{ value?: DbRecord }>('/api/db/update', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: `${path}/${recordId}`, content: { emoji: next } }),
  })
  return normalizeRecordEmoji(body.value?.emoji ?? next)
}

export function previewColumns(view: Pick<SavedView, 'groupBy'>) {
  const columns = ['title', 'emoji', 'mascot', 'parentId']
  const groupBy = String(view.groupBy ?? '').trim()
  if (groupBy && !columns.includes(groupBy)) columns.push(groupBy)
  return columns
}

export async function fetchViewPreview(
  path: string,
  view: Pick<SavedView, 'sortField' | 'sortDir' | 'filters' | 'query' | 'groupBy'>,
  offset: number,
  limit = SIDEBAR_PREVIEW_PAGE,
): Promise<PreviewPage> {
  return listCollection({
    path,
    limit: Math.min(limit, SIDEBAR_PREVIEW_PAGE),
    offset,
    query: view.query,
    sortField: view.sortField,
    sortDir: view.sortDir,
    filters: view.filters,
    columns: previewColumns(view),
  })
}
