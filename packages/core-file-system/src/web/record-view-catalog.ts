import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import { apiFetch } from '@biu/web-client/api-client'
import { createExternalStore } from '@biu/web-client/external-store'
import { FSDB_CHANGE_EVENT, emitFsdbChange, parseFsdbChange } from '@biu/type-file-system'
import {
  parseRecordLayoutInherit,
  parseRecordLayouts,
  parseRecordSandboxes,
  type RecordLayoutView,
  type RecordSandboxView,
} from '@biu/type-file-system/record-views'
import { normalizeCollectionPath } from '../paths.ts'
import { BoundedMap } from './bounded-map.ts'
import { registerWorkspaceCache } from './workspace-client-store.ts'

export type RecordViewCatalog = {
  views: RecordSandboxView[]
  propViews: RecordSandboxView[]
  layouts: RecordLayoutView[]
  /** 是否继承外部视图的详情模板（默认 true；显式关闭时在 layouts_json 的 builtin-default 项落盘 false）。 */
  inheritExternalView: boolean
  activeLayoutId: string
  contentViewId: string
  propViewId: string
}

const EMPTY: RecordViewCatalog = {
  views: [],
  propViews: [],
  layouts: [],
  inheritExternalView: true,
  activeLayoutId: '',
  contentViewId: '',
  propViewId: '',
}
const SELECTION_KEY = 'biu.record.view-selection'
const store = new BoundedMap<string, RecordViewCatalog>(200)
registerWorkspaceCache('record-view-catalog', () => {
  store.clear()
})
const catalogTick = createExternalStore(0)

export function recordViewCatalogKey(collectionPath: string, recordId: string) {
  return `${normalizeCollectionPath(collectionPath)}\0${String(recordId ?? '').trim()}`
}

export function recordViewCatalogPath(collectionPath: string, recordId: string) {
  const id = String(recordId ?? '').trim()
  const path = normalizeCollectionPath(collectionPath)
  return path && id ? `${path}/${id}` : ''
}

function bump() {
  catalogTick.set((v) => v + 1)
}

function readSelectionStore(): Record<string, unknown> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const parsed = JSON.parse(readStorageString(SELECTION_KEY, { scope: 'workspace' }) || '{}') as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, unknown>
  } catch {
    return {}
  }
}

function readPersistedSelection(collectionPath: string, recordId: string) {
  const raw = readSelectionStore()[recordViewCatalogKey(collectionPath, recordId)]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { activeLayoutId: '', contentViewId: '', propViewId: '' }
  }
  const bag = raw as Record<string, unknown>
  return {
    activeLayoutId: String(bag.activeLayoutId ?? '').trim(),
    contentViewId: String(bag.contentViewId ?? '').trim(),
    propViewId: String(bag.propViewId ?? '').trim(),
  }
}

function persistSelection(collectionPath: string, recordId: string, catalog: RecordViewCatalog) {
  if (typeof localStorage === 'undefined') return
  const key = recordViewCatalogKey(collectionPath, recordId)
  const all = readSelectionStore()
  all[key] = {
    activeLayoutId: catalog.activeLayoutId,
    contentViewId: catalog.contentViewId,
    propViewId: catalog.propViewId,
  }
  writeStorageString(SELECTION_KEY, JSON.stringify(all), { scope: 'workspace' })
}

function withSelection(collectionPath: string, recordId: string, catalog: RecordViewCatalog): RecordViewCatalog {
  if (catalog.activeLayoutId || catalog.contentViewId || catalog.propViewId) return catalog
  const sel = readPersistedSelection(collectionPath, recordId)
  return { ...catalog, ...sel }
}

export function hasRecordViewCatalog(collectionPath: string, recordId: string): boolean {
  const path = normalizeCollectionPath(collectionPath)
  const id = String(recordId ?? '').trim()
  if (!path || !id) return false
  return store.has(recordViewCatalogKey(path, id))
}

export function getRecordViewCatalog(collectionPath: string, recordId: string): RecordViewCatalog {
  const path = normalizeCollectionPath(collectionPath)
  const id = String(recordId ?? '').trim()
  if (!path || !id) return EMPTY
  const current = store.get(recordViewCatalogKey(path, id))
  return withSelection(path, id, current ?? EMPTY)
}

export function patchRecordViewCatalog(
  collectionPath: string,
  recordId: string,
  patch: Partial<RecordViewCatalog>,
) {
  const id = String(recordId ?? '').trim()
  const path = normalizeCollectionPath(collectionPath)
  if (!path || !id) return EMPTY
  const current = getRecordViewCatalog(path, id)
  const next: RecordViewCatalog = {
    views: patch.views ?? current.views,
    propViews: patch.propViews ?? current.propViews,
    layouts: patch.layouts ?? current.layouts,
    inheritExternalView: patch.inheritExternalView ?? current.inheritExternalView,
    activeLayoutId: patch.activeLayoutId ?? current.activeLayoutId,
    contentViewId: patch.contentViewId ?? current.contentViewId,
    propViewId: patch.propViewId ?? current.propViewId,
  }
  store.set(recordViewCatalogKey(path, id), next)
  if (
    patch.activeLayoutId != null ||
    patch.contentViewId != null ||
    patch.propViewId != null
  ) {
    persistSelection(path, id, next)
  }
  bump()
  return next
}

export function hydrateRecordViewCatalog(
  collectionPath: string,
  recordId: string,
  record: Record<string, unknown> | null | undefined,
) {
  if (!record) return getRecordViewCatalog(collectionPath, recordId)
  const current = getRecordViewCatalog(collectionPath, recordId)
  const take = <T extends { id: string }>(raw: unknown, parsed: T[], live: T[]) => {
    if (raw == null || raw === '') return live
    if (!parsed.length && live.length) return live
    if (live.length && live.length < parsed.length && live.every((item) => parsed.some((row) => row.id === item.id))) {
      return live
    }
    if (parsed.length < live.length) {
      const seen = new Set(parsed.map((item) => item.id))
      return [...parsed, ...live.filter((item) => !seen.has(item.id))]
    }
    return parsed
  }
  return patchRecordViewCatalog(collectionPath, recordId, {
    views: take(record.views, parseRecordSandboxes(record.views), current.views),
    propViews: take(record.propViews, parseRecordSandboxes(record.propViews), current.propViews),
    layouts: take(record.layouts, parseRecordLayouts(record.layouts), current.layouts),
    ...(record.layouts !== undefined && record.layouts !== null && record.layouts !== ''
      ? { inheritExternalView: parseRecordLayoutInherit(record.layouts) }
      : {}),
  })
}

export function subscribeRecordViewCatalog(fn: () => void) {
  return catalogTick.subscribe(fn)
}

export function useRecordViewCatalog(collectionPath: string, recordId: string) {
  const version = catalogTick.useSnapshot()
  return version >= 0 ? getRecordViewCatalog(collectionPath, recordId) : EMPTY
}

export function emitViewCatalogChange(collectionPath: string, recordId: string) {
  const path = recordViewCatalogPath(collectionPath, recordId)
  emitFsdbChange({ scope: 'views', ...(path ? { path } : {}) })
}

function splitRecordPath(path: string) {
  const parts = String(path ?? '')
    .split('/')
    .filter(Boolean)
  if (parts.length !== 2) return null
  return { collectionPath: `/${parts[0]}`, recordId: parts[1]! }
}

async function pullRecordCatalog(path: string) {
  const parts = splitRecordPath(path)
  if (!parts) return
  try {
    const res = await apiFetch(`/api/db/read?path=${encodeURIComponent(path)}`, { cache: 'no-store' })
    if (!res.ok) return
    const data = (await res.json().catch(() => ({}))) as { value?: { views?: unknown; propViews?: unknown; layouts?: unknown } }
    if (!data.value) return
    hydrateRecordViewCatalog(parts.collectionPath, parts.recordId, data.value)
  } catch {
    /* keep local catalog */
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener(FSDB_CHANGE_EVENT, (event) => {
    const change = parseFsdbChange(event)
    if (change.scope !== 'views' || !change.path) return
    void pullRecordCatalog(change.path)
  })
}
