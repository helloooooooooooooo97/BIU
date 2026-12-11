import type { DbRecord, FsdbChangeDetail, FsdbRecordDelta } from '@biu/type-file-system'
import { isEditorDoc, serializeDocFallbackMarkdown, type EditorDoc } from '@biu/type-file-system/editor-doc'
import { KeyedSingleflight } from '@biu/web-client/cache'
import { BoundedMap } from './bounded-map.ts'
import { readJson } from './db-client.ts'
import { invalidateEntityPrefix, patchEntity, removeEntity, upsertEntity } from './entity-store.ts'
import { idbDelete, idbDeletePrefix, idbGet, idbPut } from './idb-cache.ts'
import { registerWorkspaceCache } from './workspace-client-store.ts'

export type PrefetchedRecordEntry = {
  row: DbRecord
  fetchedAt: number
}

export type PrefetchedContentEntry = {
  value: unknown
  doc: EditorDoc | null
  yjsSnapshot?: string | null
  version?: number
  fetchedAt: number
}

const PREFETCH_MAX = 64
const PREFETCH_FRESH_MS = 15_000
const HOVER_DEBOUNCE_MS = 60

const recordCache = new BoundedMap<string, PrefetchedRecordEntry>(PREFETCH_MAX)
const contentCache = new BoundedMap<string, PrefetchedContentEntry>(PREFETCH_MAX)
const inflightRecord = new KeyedSingleflight<string, DbRecord | null>()
const inflightContent = new KeyedSingleflight<string, PrefetchedContentEntry | null>()
const hoverTimers = new Map<string, ReturnType<typeof setTimeout>>()
let detailChunkWarmed = false
let cacheGen = 0

registerWorkspaceCache('record-prefetch-cache', () => {
  cacheGen += 1
  recordCache.clear()
  contentCache.clear()
  inflightRecord.clear()
  inflightContent.clear()
  for (const timer of hoverTimers.values()) clearTimeout(timer)
  hoverTimers.clear()
})

function normalizeRecordPath(path: string): string {
  const trimmed = String(path ?? '').trim()
  if (!trimmed) return ''
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withSlash.replace(/\/+$/, '')
}

function isFresh(fetchedAt: number, now = Date.now()): boolean {
  return now - fetchedAt <= PREFETCH_FRESH_MS
}

export function rememberPrefetchedRecord(path: string, row: DbRecord) {
  const key = normalizeRecordPath(path)
  if (!key || !row?.id) return
  recordCache.set(key, { row, fetchedAt: Date.now() })
  upsertEntity(key, row)
  idbPut('record', key, row)
}

export function rememberPrefetchedContent(
  path: string,
  payload: { value?: unknown; doc?: unknown; yjsSnapshot?: string | null; version?: number },
) {
  const key = normalizeRecordPath(path)
  if (!key) return
  const parsedDoc = isEditorDoc(payload.doc) ? payload.doc : null
  const resolvedValue =
    payload.value !== undefined ? payload.value : parsedDoc ? serializeDocFallbackMarkdown(parsedDoc) : null
  const yjsSnapshot =
    typeof payload.yjsSnapshot === 'string' && payload.yjsSnapshot.length > 0 ? payload.yjsSnapshot : null
  const entry: PrefetchedContentEntry = {
    value: resolvedValue,
    doc: parsedDoc,
    ...(yjsSnapshot ? { yjsSnapshot } : {}),
    ...(Number.isInteger(payload.version) ? { version: payload.version } : {}),
    fetchedAt: Date.now(),
  }
  contentCache.set(key, entry)
  idbPut('content', key, {
    value: entry.value,
    doc: entry.doc,
    ...(entry.yjsSnapshot ? { yjsSnapshot: entry.yjsSnapshot } : {}),
    ...(entry.version !== undefined ? { version: entry.version } : {}),
  })
}

export async function hydrateRecordFromIdb(path: string): Promise<DbRecord | null> {
  const key = normalizeRecordPath(path)
  if (!key) return null
  const mem = peekPrefetchedRecord(key)
  if (mem) return mem
  const row = await idbGet<DbRecord>('record', key)
  if (!row?.id) return null
  if (!recordCache.has(key)) {
    // IDB entries are optimistic warm-paint snapshots, not network-fresh prefetches.
    recordCache.set(key, { row, fetchedAt: 0 })
    upsertEntity(key, row)
  }
  return recordCache.get(key)?.row ?? row
}

export async function hydrateContentFromIdb(path: string): Promise<PrefetchedContentEntry | null> {
  const key = normalizeRecordPath(path)
  if (!key) return null
  const mem = peekPrefetchedContent(key)
  if (mem) return mem
  const raw = await idbGet<{ value?: unknown; doc?: unknown; yjsSnapshot?: string | null; version?: number }>(
    'content',
    key,
  )
  if (!raw) return null
  const parsedDoc = isEditorDoc(raw.doc) ? raw.doc : null
  const resolvedValue =
    raw.value !== undefined ? raw.value : parsedDoc ? serializeDocFallbackMarkdown(parsedDoc) : null
  const yjsSnapshot =
    typeof raw.yjsSnapshot === 'string' && raw.yjsSnapshot.length > 0 ? raw.yjsSnapshot : null
  const entry: PrefetchedContentEntry = {
    value: resolvedValue,
    doc: parsedDoc,
    ...(yjsSnapshot ? { yjsSnapshot } : {}),
    ...(Number.isInteger(raw.version) ? { version: raw.version } : {}),
    // IDB entries are optimistic warm-paint snapshots, not network-fresh prefetches.
    fetchedAt: 0,
  }
  if (!contentCache.has(key)) contentCache.set(key, entry)
  return contentCache.get(key) ?? entry
}

export function peekPrefetchedRecord(path: string, maxAgeMs = PREFETCH_FRESH_MS): DbRecord | null {
  const key = normalizeRecordPath(path)
  if (!key) return null
  const hit = recordCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.fetchedAt > maxAgeMs) return null
  return hit.row
}

export function peekPrefetchedContent(path: string, maxAgeMs = PREFETCH_FRESH_MS): PrefetchedContentEntry | null {
  const key = normalizeRecordPath(path)
  if (!key) return null
  const hit = contentCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.fetchedAt > maxAgeMs) return null
  return hit
}

/** Mirror updated fields into prefetch cache only when already warm (never pollutes LRU with cold rows). */
export function syncWarmPrefetchedRecord(path: string, patch: Record<string, unknown>): boolean {
  const key = normalizeRecordPath(path)
  if (!key) return false
  const hit = recordCache.get(key)
  if (!hit) return false
  let dirty = false
  for (const [k, v] of Object.entries(patch)) {
    if (!Object.is(hit.row[k], v)) {
      dirty = true
      break
    }
  }
  if (!dirty) return false
  const nextRow = { ...hit.row, ...patch } as DbRecord
  recordCache.set(key, { row: nextRow, fetchedAt: Date.now() })
  idbPut('record', key, nextRow)
  return true
}

export function patchPrefetchedRecord(path: string, patch: Record<string, unknown>) {
  const key = normalizeRecordPath(path)
  if (!key) return
  patchEntity(key, patch)
  syncWarmPrefetchedRecord(key, patch)
}

export function dropPrefetchedRecords(paths: string[]): number {
  let dropped = 0
  for (const path of paths) {
    const key = normalizeRecordPath(path)
    if (!key) continue
    const hadRecord = recordCache.delete(key)
    const hadContent = contentCache.delete(key)
    if (hadRecord || hadContent) dropped += 1
    idbDelete('record', key)
    idbDelete('content', key)
  }
  return dropped
}

export function invalidatePrefetchedRecord(path: string) {
  const key = normalizeRecordPath(path)
  if (!key) return
  dropPrefetchedRecords([key])
  removeEntity(key)
}

export function invalidatePrefetchedCollection(path?: string) {
  const target = normalizeRecordPath(path ?? '')
  if (!target) {
    recordCache.clear()
    contentCache.clear()
    idbDeletePrefix('record', '/')
    idbDeletePrefix('content', '/')
    return
  }
  const prefix = `${target}/`
  for (const key of [...recordCache.keys()]) {
    if (key === target || key.startsWith(prefix)) recordCache.delete(key)
  }
  for (const key of [...contentCache.keys()]) {
    if (key === target || key.startsWith(prefix)) contentCache.delete(key)
  }
  idbDeletePrefix('record', prefix)
  idbDeletePrefix('content', prefix)
}

export function invalidatePrefetchedForFsdbChange(change?: FsdbChangeDetail | null) {
  const rawPath = change && 'path' in change && typeof change.path === 'string' ? change.path : ''
  const target = normalizeRecordPath(rawPath)
  if (!target) {
    invalidatePrefetchedCollection()
    invalidateEntityPrefix('')
    return
  }
  const parts = target.split('/').filter(Boolean)
  if (parts.length >= 2) {
    if (change?.scope === 'content') {
      contentCache.delete(target)
      idbDelete('content', target)
      return
    }
    invalidatePrefetchedRecord(target)
    return
  }
  invalidatePrefetchedCollection(target)
  invalidateEntityPrefix(target)
}

export function prefetchRecordNow(
  path: string,
  opts: { includeContent?: boolean } = {},
) {
  const key = normalizeRecordPath(path)
  if (!key || key.split('/').filter(Boolean).length < 2) return
  const startGen = cacheGen
  if (!detailChunkWarmed && typeof window !== 'undefined') {
    detailChunkWarmed = true
    void import('./record-detail.tsx').catch(() => {
      detailChunkWarmed = false
    })
  }
  const recHit = recordCache.get(key)
  if (!recHit || !isFresh(recHit.fetchedAt)) {
    void inflightRecord.run(key, () =>
      readJson<{ value?: DbRecord }>(`/api/db/read?path=${encodeURIComponent(key)}`)
        .then((data) => {
          const row = data?.value
          if (cacheGen === startGen && row?.id) {
            rememberPrefetchedRecord(key, row)
            return row
          }
          return null
        })
        .catch(() => null),
    )
  }
  if (opts.includeContent !== false) {
    const bodyHit = contentCache.get(key)
    if (!bodyHit || !isFresh(bodyHit.fetchedAt)) {
      void inflightContent.run(key, () =>
        readJson<{ value?: unknown; doc?: unknown; yjsSnapshot?: string | null; version?: number }>(
          `/api/db/content?path=${encodeURIComponent(key)}&includeBody=0&includeYjs=1`,
        )
          .then((data) => {
            if (cacheGen !== startGen) return null
            rememberPrefetchedContent(key, data ?? {})
            return contentCache.get(key) ?? null
          })
          .catch(() => null),
      )
    }
  }
}

export function scheduleRecordPrefetch(
  path: string,
  opts: { includeContent?: boolean; delayMs?: number } = {},
) {
  const key = normalizeRecordPath(path)
  if (!key || key.split('/').filter(Boolean).length < 2) return
  cancelRecordPrefetch(key)
  const delay = opts.delayMs ?? HOVER_DEBOUNCE_MS
  if (delay <= 0) {
    prefetchRecordNow(key, opts)
    return
  }
  const timer = setTimeout(() => {
    hoverTimers.delete(key)
    prefetchRecordNow(key, opts)
  }, delay)
  hoverTimers.set(key, timer)
}

export function cancelRecordPrefetch(path: string) {
  const key = normalizeRecordPath(path)
  if (!key) return
  const timer = hoverTimers.get(key)
  if (timer) {
    clearTimeout(timer)
    hoverTimers.delete(key)
  }
}

/** 收到服务端 SSE 增量补丁时，直接原地更新预取缓存、EntityStore 与 IndexedDB。 */
export function applyDeltaToPrefetched(delta: FsdbRecordDelta): boolean {
  const key = normalizeRecordPath(`${delta.collection}/${delta.recordId}`)
  if (!key) return false
  if (delta.op === 'delete') {
    const had = dropPrefetchedRecords([key]) > 0
    removeEntity(key)
    return had
  }
  patchEntity(key, delta.patch)
  return syncWarmPrefetchedRecord(key, delta.patch)
}

export function clearRecordPrefetchCache() {
  cacheGen += 1
  recordCache.clear()
  contentCache.clear()
  inflightRecord.clear()
  inflightContent.clear()
  for (const timer of hoverTimers.values()) clearTimeout(timer)
  hoverTimers.clear()
}
