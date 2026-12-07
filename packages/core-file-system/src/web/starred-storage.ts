import { currentStorageWorkspaceId, readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { createExternalStore } from '@biu/web-client/external-store'
import { peekRecord } from './crumb-cache.ts'

export type StarredView = { path: string; viewId: string; name?: string }
export type StarredRecord = { path: string; recordId: string; label?: string; emoji?: string }

const STARRED_VIEWS_KEY = 'fsdb.starredViews'
const STARRED_RECORDS_KEY = 'fsdb.starredRecords'
const VIEW_ORDER_KEY = 'fsdb.viewOrder'

function starredViewsKey() {
  const ws = currentStorageWorkspaceId()
  return ws ? `${STARRED_VIEWS_KEY}:${ws}` : STARRED_VIEWS_KEY
}

function starredRecordsKey() {
  const ws = currentStorageWorkspaceId()
  return ws ? `${STARRED_RECORDS_KEY}:${ws}` : STARRED_RECORDS_KEY
}

function viewOrderKey() {
  const ws = currentStorageWorkspaceId()
  return ws ? `${VIEW_ORDER_KEY}:${ws}` : VIEW_ORDER_KEY
}

function normalizeViewOrderMap(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string[]> = {}
  for (const [rawPath, rawIds] of Object.entries(raw as Record<string, unknown>)) {
    const path = String(rawPath ?? '').trim()
    if (!path || !Array.isArray(rawIds)) continue
    const seen = new Set<string>()
    const ids: string[] = []
    for (const item of rawIds) {
      const id = String(item ?? '').trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      ids.push(id)
    }
    if (ids.length > 0) out[path] = ids
  }
  return out
}

export function loadViewOrderMap(): Record<string, string[]> {
  try {
    const raw = readStorageString(viewOrderKey())
    return normalizeViewOrderMap(raw ? JSON.parse(raw) : {})
  } catch {
    return {}
  }
}

function normalizeStarredViews(raw: unknown): StarredView[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const rec = item as Record<string, unknown>
    const path = String(rec.path ?? '').trim()
    const viewId = String(rec.viewId ?? '').trim()
    const name = String(rec.name ?? '').trim()
    return path && viewId ? [{ path, viewId, ...(name ? { name } : {}) }] : []
  })
}

function normalizeStarredRecords(raw: unknown): StarredRecord[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const rec = item as Record<string, unknown>
    const path = String(rec.path ?? '').trim()
    const recordId = String(rec.recordId ?? '').trim()
    if (!path || !recordId) return []
    const label = String(rec.label ?? '').trim()
    const emoji = String(rec.emoji ?? '').trim()
    return [{ path, recordId, ...(label ? { label } : {}), ...(emoji ? { emoji } : {}) }]
  })
}

export function loadStarredViews(): StarredView[] {
  try {
    const raw = readStorageString(starredViewsKey())
    return normalizeStarredViews(raw ? JSON.parse(raw) : [])
  } catch {
    return []
  }
}

export function loadStarredRecords(): StarredRecord[] {
  try {
    const raw = readStorageString(starredRecordsKey())
    return normalizeStarredRecords(raw ? JSON.parse(raw) : [])
  } catch {
    return []
  }
}

let starredHydrateSeq = 0
let starredHydratedOnce = false

function ensureStarredHydrated() {
  if (starredHydratedOnce) return
  starredHydratedOnce = true
  void hydrateStarredFromServer()
}

const starredViewsStore = createExternalStore<StarredView[]>(() => loadStarredViews(), {
  onSubscribe: ensureStarredHydrated,
})
const starredRecordsStore = createExternalStore<StarredRecord[]>(() => loadStarredRecords(), {
  onSubscribe: ensureStarredHydrated,
})
const viewOrderStore = createExternalStore<Record<string, string[]>>(() => loadViewOrderMap(), {
  onSubscribe: ensureStarredHydrated,
})

function pushStarredToServer(patch: {
  starredViews?: StarredView[]
  starredRecords?: StarredRecord[]
  viewOrder?: Record<string, string[]>
}) {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return
  void apiFetch('/api/account/starred', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  }).catch(() => undefined)
}

export async function hydrateStarredFromServer() {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return
  const seq = ++starredHydrateSeq
  try {
    const res = await apiFetch('/api/account/starred')
    if (!res.ok || seq !== starredHydrateSeq) return
    const data = (await res.json()) as {
      starredViews?: unknown
      starredRecords?: unknown
      viewOrder?: unknown
    }
    if (seq !== starredHydrateSeq) return
    if (Array.isArray(data.starredViews)) {
      persistStarredViews(normalizeStarredViews(data.starredViews), { remote: false })
    }
    if (Array.isArray(data.starredRecords)) {
      persistStarredRecords(normalizeStarredRecords(data.starredRecords), { remote: false })
    }
    if (data.viewOrder && typeof data.viewOrder === 'object' && !Array.isArray(data.viewOrder)) {
      persistViewOrderMap(normalizeViewOrderMap(data.viewOrder), { remote: false })
    }
  } catch {
    /* ignore */
  }
}

export function getStarredViews() {
  return starredViewsStore.getSnapshot()
}

export function subscribeStarredViews(fn: () => void) {
  return starredViewsStore.subscribe(fn)
}

export function getStarredViewsVersion() {
  return starredViewsStore.getVersion()
}

export function useStarredViews(): StarredView[] {
  return starredViewsStore.useSnapshot()
}

export function persistStarredViews(items: StarredView[], options?: { remote?: boolean; emit?: boolean }) {
  if (options?.remote !== false) starredHydrateSeq += 1
  writeStorageString(starredViewsKey(), JSON.stringify(items))
  starredViewsStore.set([...items])
  if (options?.remote !== false) pushStarredToServer({ starredViews: items })
  if (options?.emit !== false) {
    emitAppEvent('biu:starred-change', { starredViews: [...items], source: 'starred-storage' })
  }
}

export function isViewStarred(items: StarredView[], path: string, viewId: string) {
  return items.some((item) => item.path === path && item.viewId === viewId)
}

export function toggleStarredView(items: StarredView[], path: string, viewId: string, name?: string): StarredView[] {
  if (isViewStarred(items, path, viewId)) return items.filter((item) => item.path !== path || item.viewId !== viewId)
  const label = String(name ?? '').trim()
  return [...items, { path, viewId, ...(label ? { name: label } : {}) }]
}

export function removeStarredViews(path: string, viewIds: Iterable<string>) {
  const drop = new Set([...viewIds].map((id) => String(id ?? '').trim()).filter(Boolean))
  if (!drop.size) return false
  const current = getStarredViews()
  const next = current.filter((item) => item.path !== path || !drop.has(item.viewId))
  if (next.length === current.length) return false
  persistStarredViews(next)
  return true
}

export function getStarredRecords() {
  return starredRecordsStore.getSnapshot()
}

export function subscribeStarredRecords(fn: () => void) {
  return starredRecordsStore.subscribe(fn)
}

export function getStarredRecordsVersion() {
  return starredRecordsStore.getVersion()
}

export function useStarredRecords(): StarredRecord[] {
  return starredRecordsStore.useSnapshot()
}

export function persistStarredRecords(items: StarredRecord[], options?: { remote?: boolean; emit?: boolean }) {
  if (options?.remote !== false) starredHydrateSeq += 1
  writeStorageString(starredRecordsKey(), JSON.stringify(items))
  starredRecordsStore.set([...items])
  if (options?.remote !== false) pushStarredToServer({ starredRecords: items })
  if (options?.emit !== false) {
    emitAppEvent('biu:starred-change', { starredRecords: [...items], source: 'starred-storage' })
  }
}

export function isRecordStarred(items: StarredRecord[], path: string, recordId: string) {
  return items.some((item) => item.path === path && item.recordId === recordId)
}

export function toggleStarredRecord(
  items: StarredRecord[],
  path: string,
  recordId: string,
  meta?: { label?: string; emoji?: string },
): StarredRecord[] {
  if (isRecordStarred(items, path, recordId)) return items.filter((item) => item.path !== path || item.recordId !== recordId)
  const label = String(meta?.label ?? '').trim()
  const emoji = String(meta?.emoji ?? '').trim()
  return [...items, { path, recordId, ...(label ? { label } : {}), ...(emoji ? { emoji } : {}) }]
}

export function starredRecordLabel(item: StarredRecord) {
  const peeked = peekRecord(item.path, item.recordId)
  const label = String(peeked?.label ?? item.label ?? '').trim()
  return label && label !== item.recordId ? label : label || item.recordId
}

export function starredRecordEmoji(item: StarredRecord) {
  return String(peekRecord(item.path, item.recordId)?.emoji ?? item.emoji ?? '').trim()
}

export function getViewOrder(path: string): string[] | undefined {
  const key = String(path ?? '').trim()
  return key ? viewOrderStore.getSnapshot()[key] : undefined
}

export function getAllViewOrders(): Record<string, string[]> {
  return viewOrderStore.getSnapshot()
}

export function subscribeViewOrder(fn: () => void) {
  return viewOrderStore.subscribe(fn)
}

export function getViewOrderVersion() {
  return viewOrderStore.getVersion()
}

function persistViewOrderMap(next: Record<string, string[]>, options?: { remote?: boolean }) {
  if (options?.remote !== false) starredHydrateSeq += 1
  writeStorageString(viewOrderKey(), JSON.stringify(next))
  viewOrderStore.set({ ...next })
  if (options?.remote !== false) pushStarredToServer({ viewOrder: next })
}

export function persistViewOrderForPath(path: string, ids: string[], options?: { remote?: boolean }) {
  const key = String(path ?? '').trim()
  if (!key) return
  const seen = new Set<string>()
  const clean: string[] = []
  for (const raw of ids) {
    const id = String(raw ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    clean.push(id)
  }
  const next: Record<string, string[]> = { ...viewOrderStore.getSnapshot() }
  if (clean.length > 0) next[key] = clean
  else delete next[key]
  if (options?.remote !== false) starredHydrateSeq += 1
  writeStorageString(viewOrderKey(), JSON.stringify(next))
  viewOrderStore.set(next)
  if (options?.remote !== false) pushStarredToServer({ viewOrder: { [key]: clean } })
}

export function applyUserViewOrder<T extends { id: string }>(path: string, views: T[]): T[] {
  const order = getViewOrder(path)
  if (!order?.length || views.length <= 1) return views
  const byId = new Map(views.map((view) => [view.id, view]))
  const ordered: T[] = []
  for (const id of order) {
    const hit = byId.get(id)
    if (!hit) continue
    ordered.push(hit)
    byId.delete(id)
  }
  for (const view of views) {
    if (byId.has(view.id)) ordered.push(view)
  }
  return ordered
}

export function resetStarredWorkspaceCache() {
  persistStarredViews([], { remote: false })
  persistStarredRecords([], { remote: false })
  persistViewOrderMap({}, { remote: false })
  starredHydratedOnce = true
  void hydrateStarredFromServer()
}

if (typeof window !== 'undefined') {
  onAppEvent('biu:starred-change', (detail) => {
    if (!detail || detail.source === 'starred-storage') return
    if (Array.isArray(detail.starredViews)) {
      persistStarredViews(normalizeStarredViews(detail.starredViews), { remote: false, emit: false })
    }
    if (Array.isArray(detail.starredRecords)) {
      persistStarredRecords(normalizeStarredRecords(detail.starredRecords), { remote: false, emit: false })
    }
  })
}
