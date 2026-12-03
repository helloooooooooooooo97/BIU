import type { DbRecord, FsdbRecordDelta } from '@biu/type-file-system'
import {
  applyDeltaToListCache,
  clearListCache,
  dropListCacheRecords,
  forgetListCache,
  patchListCacheRecords,
  peekListCacheRecord,
  publishListedMutation,
} from './browser-list-cache.ts'
import { invalidateListReads, invalidateStatCache } from './db-client.ts'
import {
  clearEntityStore,
  entityKey,
  invalidateEntityPrefix,
  patchEntity,
  peekEntity,
  removeEntities,
  removeEntity,
  upsertEntities,
  upsertEntity,
} from './entity-store.ts'
import {
  applyDeltaToPrefetched,
  dropPrefetchedRecords,
  invalidatePrefetchedCollection,
  peekPrefetchedRecord,
  syncWarmPrefetchedRecord,
} from './record-prefetch.ts'

export type PatchRecordOptions = {
  groupBy?: string
  invalidateReads?: boolean
  publish?: boolean
}

export type RemoveRecordsOptions = {
  publish?: boolean
  viewId?: string | null
  total?: number
}

export type RecordDeltaResult = {
  listUpdated: boolean
  prefetchUpdated: boolean
}

function normalizePath(path: string): string {
  const trimmed = String(path ?? '').trim()
  if (!trimmed) return ''
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, '') : withSlash
}

function splitRecordPath(path: string): { collectionPath: string; recordId: string; fullPath: string } | null {
  const fullPath = normalizePath(path)
  if (!fullPath || fullPath === '/') return null
  const parts = fullPath.split('/').filter(Boolean)
  if (parts.length < 2) return null
  const recordId = parts[parts.length - 1]!
  const collectionPath = `/${parts.slice(0, -1).join('/')}`
  return { collectionPath, recordId, fullPath }
}

function syncEntityPatch(collectionPath: string, recordId: string, fullPath: string, patch: Record<string, unknown>) {
  if (peekEntity(fullPath)) {
    patchEntity(fullPath, patch)
    return
  }
  const base =
    peekPrefetchedRecord(fullPath, Number.POSITIVE_INFINITY) ??
    peekListCacheRecord(collectionPath, recordId)
  if (base) {
    upsertEntity(fullPath, { ...base, ...patch, id: String(base.id || recordId) } as DbRecord)
  } else if (typeof patch.id === 'string' && patch.id.trim()) {
    upsertEntity(fullPath, patch as DbRecord)
  }
}

/** Read a record consistently: check SSOT entity-store first, then warm prefetch cache. */
export function getRecord(path: string): DbRecord | undefined {
  const key = normalizePath(path)
  if (!key || key === '/') return undefined
  const entity = peekEntity(key)
  if (entity) return entity
  const prefetched = peekPrefetchedRecord(key)
  if (prefetched) {
    upsertEntity(key, prefetched)
    return prefetched
  }
  return undefined
}

/** Upsert records into entity-store and mirror into record-prefetch if already warm. */
export function upsertRecords(collectionPath: string, rows: Array<DbRecord & { path?: string }>) {
  if (!rows.length) return
  const col = normalizePath(collectionPath)
  upsertEntities(col, rows)
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (!row?.id) continue
    const key =
      typeof row.path === 'string' && row.path.trim().split('/').filter(Boolean).length >= 2
        ? normalizePath(row.path)
        : entityKey(col, String(row.id))
    if (key) syncWarmPrefetchedRecord(key, row)
  }
}

/** Atomically patch entity-store, record-prefetch, listCache, and invalidate db-client list reads if needed. */
export function patchRecord(path: string, patch: Record<string, unknown>, opts?: PatchRecordOptions) {
  const parsed = splitRecordPath(path)
  if (!parsed) return
  const { collectionPath, recordId, fullPath } = parsed

  syncEntityPatch(collectionPath, recordId, fullPath, patch)
  syncWarmPrefetchedRecord(fullPath, patch)

  if (opts?.publish) {
    publishListedMutation({
      path: collectionPath,
      op: 'patch',
      row: { ...patch, id: recordId } as DbRecord,
      groupBy: opts.groupBy,
    })
  } else {
    patchListCacheRecords(
      collectionPath,
      (row) => (String(row.id) === recordId ? ({ ...row, ...patch } as DbRecord) : row),
      opts?.groupBy,
    )
  }

  if (opts?.invalidateReads !== false) {
    invalidateListReads()
  }
}

/** Atomically remove records from entity-store, record-prefetch, listCache, and invalidate db-client reads. */
export function removeRecords(collectionPath: string, ids: string[], opts?: RemoveRecordsOptions) {
  const col = normalizePath(collectionPath)
  const cleanIds = ids.map((id) => String(id ?? '').trim()).filter(Boolean)
  if (!col || col === '/' || !cleanIds.length) return

  const paths = cleanIds.map((id) => entityKey(col, id)).filter(Boolean)
  removeEntities(paths)
  dropPrefetchedRecords(paths)

  if (opts?.publish) {
    publishListedMutation({
      path: col,
      op: 'remove',
      ids: cleanIds,
      viewId: opts.viewId,
      total: opts.total,
    })
  } else {
    dropListCacheRecords(col, cleanIds)
  }

  invalidateListReads()
}

/** Unified SSE delta entry point updating entity-store, record-prefetch, listCache, and db-client read cache. */
export function applyRecordDelta(delta: FsdbRecordDelta): RecordDeltaResult {
  const col = normalizePath(delta.collection)
  const recordId = String(delta.recordId ?? '').trim()
  const fullPath = entityKey(col, recordId)
  const normalizedDelta: FsdbRecordDelta = col === delta.collection ? delta : { ...delta, collection: col }

  invalidateListReads()

  if (normalizedDelta.op === 'delete') {
    if (fullPath) removeEntity(fullPath)
  } else if (fullPath) {
    syncEntityPatch(col, recordId, fullPath, normalizedDelta.patch)
  }

  const prefetchUpdated = applyDeltaToPrefetched(normalizedDelta)
  const listUpdated = applyDeltaToListCache(normalizedDelta)
  return { listUpdated, prefetchUpdated }
}

/** Unified invalidation coordinating entity-store, listCache, record-prefetch, and db-client caches. */
export function invalidateCollection(path?: string) {
  const col = normalizePath(path ?? '')
  if (!col || col === '/') {
    clearEntityStore()
    clearListCache()
    invalidatePrefetchedCollection()
    invalidateListReads()
    invalidateStatCache()
    return
  }
  invalidateEntityPrefix(col)
  forgetListCache(col)
  invalidatePrefetchedCollection(col)
  invalidateListReads()
  invalidateStatCache(col)
}

export const RecordRepository = Object.freeze({
  getRecord,
  upsertRecords,
  patchRecord,
  removeRecords,
  applyRecordDelta,
  invalidateCollection,
})
