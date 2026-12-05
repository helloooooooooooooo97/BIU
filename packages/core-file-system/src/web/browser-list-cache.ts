import type {
  CollectionSchema,
  CollectionSchemaPack,
  DbRecord,
  FieldSpec,
  FsdbRecordDelta,
} from '@biu/type-file-system'
import { parseAppPath } from '@biu/web-session-view'
import { stampRecordId } from '../catalog-views.ts'
import { DATA_COLLECTION_PATH, DATA_MODULE } from './database-path.ts'
import { BoundedMap } from './bounded-map.ts'
import { upsertEntities } from './entity-store.ts'
import { idbDeletePrefix, idbGet, idbPut } from './idb-cache.ts'
import { registerWorkspaceCache } from './workspace-client-store.ts'
import {
  flattenTagColumns,
  groupRowBucketKeys,
  isTagFlatColumnKey,
  parseTagFlatColumnKey,
  pinActionColumn,
  resolveFieldType,
  type GroupBucket,
} from './fields.ts'
import { loadTags } from './tag-catalog.ts'
import { hasRowActionColumn } from './fsdb-cells.tsx'
import { createdRowGroupKey, placeCreatedRow } from './group-insert.ts'
import { moveInspectorRecordsToTrash } from './inspector-db-route.ts'
import { recordPreviewMascot } from './record-mark.tsx'
import { normalizeColumnWidths, normalizePageSize, viewStateKey, type SavedView } from './saved-view.ts'
import {
  crumbRecordLabel,
  forgetPreviewTotalsForPath,
  recordPreviewEmoji,
  rememberPreviewTotalForView,
} from './sidebar-preview.ts'
import { tablePinCount } from './table-window.ts'
import {
  applyListedCrumbMutation,
  defaultViewId,
} from './view-storage.ts'
import { emitFsdbEvent } from './fsdb-events.ts'
import type { TablePaintNode } from './windowed-table.tsx'

export type StatResult = { schema?: CollectionSchema }

export const COLLECT_SHEET_COLUMNS = ['title', 'table'] as const
export function collectSheetColumns(pack?: CollectionSchemaPack | null) {
  const flats = (pack?.fields ?? [])
    .filter((field) => field.deleted !== true)
    .map((field) => tagFlatColumnKey(pack!.id, field.key))
  return [...COLLECT_SHEET_COLUMNS, ...flats]
}

import { tagFlatColumnKey } from '../shared/fields.ts'

export const LIST_SEED_COLUMNS = [
  'title',
  'status',
  'priority',
  'difficulty',
  'usage',
  'createdBy',
  'assignee',
  'project',
  'tag',
  'dueAt',
  'shareScope',
  'shareRole',
  'pinned',
  'eventCount',
  'updatedAt',
  'name',
  'label',
  'fileList',
]

export function isListColumn(key: string) {
  return key !== 'description' && key !== 'notes' && key !== 'content' && key !== 'emoji' && key !== 'banner' && key !== 'tags'
}

/** Saved view columns stay until we know the field is gone. Tag / share overlay keys are not schema fields. */
export function retainSavedColumn(key: string, schema: CollectionSchema | undefined, allColumnKeys: string[]) {
  if (key === 'actions' || key === 'shareScope' || key === 'shareRole') return true
  if (key === 'createdBy' || key === 'updatedBy' || key === 'createdAt' || key === 'updatedAt') return true
  if (parseTagFlatColumnKey(key) || isTagFlatColumnKey(key)) return true
  if (!schema) return true
  if (allColumnKeys.includes(key)) return true
  const field = schema.fields[key]
  if (!field) return true
  return isListColumn(key) && resolveFieldType(field) !== 'file'
}

type HashState = { h1: number; h2: number }

function mixInt(state: HashState, value: number) {
  const v = value | 0
  state.h1 = Math.imul(state.h1 ^ v, 0x01000193)
  state.h2 = Math.imul(state.h2 ^ (v + 0x9e3779b9), 0x85ebca6b)
}

function mixString(state: HashState, text: string) {
  const len = text.length
  mixInt(state, len)
  let h1 = state.h1
  let h2 = state.h2
  for (let i = 0; i < len; i += 1) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 0x01000193)
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b)
  }
  state.h1 = h1
  state.h2 = h2
}

function hashUnknown(state: HashState, value: unknown, depth: number) {
  if (value === undefined) {
    mixInt(state, 1)
    return
  }
  if (value === null) {
    mixInt(state, 2)
    return
  }
  const kind = typeof value
  if (kind === 'string') {
    mixInt(state, 3)
    mixString(state, value as string)
    return
  }
  if (kind === 'number') {
    const n = value as number
    mixInt(state, 4)
    if (Number.isInteger(n) && n >= -2147483648 && n <= 2147483647) {
      mixInt(state, n)
    } else if (Number.isFinite(n)) {
      mixInt(state, Math.trunc(n / 4294967296))
      mixInt(state, n >>> 0)
      const frac = n - Math.trunc(n)
      if (frac !== 0) mixInt(state, Math.round(frac * 1e9))
    } else {
      mixInt(state, Number.isNaN(n) ? 0x7fc00000 : n > 0 ? 0x7f800000 : 0xff800000)
    }
    return
  }
  if (kind === 'boolean') {
    mixInt(state, value ? 5 : 6)
    return
  }
  if (depth >= 8) {
    mixInt(state, 7)
    return
  }
  if (Array.isArray(value)) {
    mixInt(state, 8)
    mixInt(state, value.length)
    for (let i = 0; i < value.length; i += 1) {
      hashUnknown(state, value[i], depth + 1)
    }
    return
  }
  if (kind === 'object') {
    mixInt(state, 9)
    const obj = value as Record<string, unknown>
    for (const key in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) continue
      const fieldVal = obj[key]
      if (fieldVal === undefined) continue
      mixString(state, key)
      hashUnknown(state, fieldVal, depth + 1)
    }
    mixInt(state, 10)
    return
  }
  mixInt(state, 11)
}

/**
 * 零中间字符串分配的流式双 32-bit 指纹（64-bit 碰撞空间），
 * 完整覆盖所有字段与嵌套值（含 updatedAt 未变时的字段更新），消除大表 JSON.stringify 抖动与 GC 尖刺。
 */
export function recordsFingerprint(rows: Array<DbRecord & { path?: string }>) {
  const len = rows.length
  if (len === 0) return '0'
  const state: HashState = { h1: 0x811c9dc5 ^ len, h2: 0x9e3779b9 ^ (len << 5) }
  for (let i = 0; i < len; i += 1) {
    mixInt(state, i + 1)
    hashUnknown(state, rows[i], 0)
  }
  return `${len}:${(state.h1 >>> 0).toString(36)}:${(state.h2 >>> 0).toString(36)}`
}

const arrayVersionMap = new WeakMap<readonly unknown[], number>()
let nextArrayVersion = 1

/** O(1) monotonic version token per immutable array instance (avoids O(N) join/hash on 100k rows). */
export function arrayVersionToken(arr: readonly unknown[]): number {
  let ver = arrayVersionMap.get(arr)
  if (ver === undefined) {
    ver = nextArrayVersion++
    arrayVersionMap.set(arr, ver)
  }
  return ver
}

function sameValueShallow(a: unknown, b: unknown, depth: number): boolean {
  if (Object.is(a, b)) return true
  if (depth >= 4 || !a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!sameValueShallow(a[i], b[i], depth + 1)) return false
    }
    return true
  }
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const aKeys = Object.keys(ao)
  const bKeys = Object.keys(bo)
  if (aKeys.length !== bKeys.length) return false
  for (let i = 0; i < aKeys.length; i += 1) {
    const k = aKeys[i]!
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false
    if (!sameValueShallow(ao[k], bo[k], depth + 1)) return false
  }
  return true
}

/**
 * Early-exit record array equality:
 * returns in O(1) on reference match, length mismatch, or first differing row/field
 * instead of hashing every field of every row across 100k rows.
 */
export function sameRecordsFast(
  a: readonly (DbRecord & { path?: string })[],
  b: readonly (DbRecord & { path?: string })[],
): boolean {
  if (a === b) return true
  const len = a.length
  if (len !== b.length) return false
  for (let i = 0; i < len; i += 1) {
    const ra = a[i]!
    const rb = b[i]!
    if (ra === rb) continue
    if (ra.id !== rb.id || ra.updatedAt !== rb.updatedAt) return false
    if (!sameValueShallow(ra, rb, 0)) return false
  }
  return true
}

export function schemaFingerprint(schema?: CollectionSchema) {
  if (!schema) return ''
  const fields = schema.fields ?? {}
  let out = `${schema.labelField ?? ''}\0${(schema.columns ?? []).join(',')}`
  for (const key of Object.keys(fields)) {
    const field = fields[key]
    out += `\0${key}:${field?.type ?? ''}:${field?.writable ? 1 : 0}`
  }
  for (const action of schema.actions ?? []) {
    const places = (action.placement ?? []).join(',')
    out += `\0a:${action.id}:${places}:${action.for ?? ''}`
  }
  return out
}

export const LIST_CACHE_MAX = 32
export const SPARSE_BLOCK_CACHE_MAX = 96
export const SPARSE_BLOCK_TTL_MS = 30_000

export type ListCacheSnap = {
  items: Array<DbRecord & { path?: string }>
  total: number
  stat: StatResult | null
  groupBuckets?: GroupBucket[]
  groupBy?: string
  listLimit?: number
}

export type BlockPageEntry = {
  collection: string
  identityKey: string
  blockIndex: number
  blockSize: number
  items: Array<DbRecord & { path?: string }>
  total: number
  schema?: CollectionSchema
  expiresAt: number
}

export const listCache = new BoundedMap<string, ListCacheSnap>(LIST_CACHE_MAX)
const blockPageCache = new BoundedMap<string, BlockPageEntry>(SPARSE_BLOCK_CACHE_MAX)

registerWorkspaceCache('browser-list-cache', () => {
  listCache.clear()
  blockPageCache.clear()
})

export function blockPageCacheKey(identityKey: string, blockIndex: number, blockSize: number) {
  return `${identityKey}\x1f${blockSize}\x1f${blockIndex}`
}

export function rememberBlockPage(
  collection: string,
  identityKey: string,
  blockIndex: number,
  blockSize: number,
  entry: { items: Array<DbRecord & { path?: string }>; total: number; schema?: CollectionSchema },
) {
  if (!identityKey || blockIndex < 0 || blockSize <= 0) return
  const key = blockPageCacheKey(identityKey, blockIndex, blockSize)
  blockPageCache.set(key, {
    collection,
    identityKey,
    blockIndex,
    blockSize,
    items: entry.items,
    total: entry.total,
    schema: entry.schema,
    expiresAt: Date.now() + SPARSE_BLOCK_TTL_MS,
  })
}

export function peekBlockPage(identityKey: string, blockIndex: number, blockSize: number): BlockPageEntry | undefined {
  if (!identityKey || blockIndex < 0 || blockSize <= 0) return undefined
  const key = blockPageCacheKey(identityKey, blockIndex, blockSize)
  const hit = blockPageCache.get(key)
  if (!hit) return undefined
  if (Date.now() > hit.expiresAt) {
    blockPageCache.delete(key)
    return undefined
  }
  return hit
}

export function forgetBlockPages(collectionPath?: string) {
  if (!collectionPath) {
    blockPageCache.clear()
    return
  }
  for (const [key, entry] of [...blockPageCache.entries()]) {
    if (entry.collection === collectionPath || entry.collection === DATA_COLLECTION_PATH) {
      blockPageCache.delete(key)
    }
  }
}

/**
 * Sparse block-paged virtual row window for smooth 100k-row scrolling with bounded O(1) memory:
 * holds a bounded LRU set of page blocks and computes which blocks (including adjacent prefetch blocks)
 * are missing for any visible row range `[startIndex, endIndex]`.
 */
export class SparseRowWindow {
  readonly blockSize: number
  readonly maxBlocks: number
  private totalCount = 0
  private blocks: BoundedMap<number, Array<DbRecord & { path?: string }>>

  constructor(opts: { blockSize?: number; maxBlocks?: number } = {}) {
    this.blockSize = Math.max(1, opts.blockSize ?? 100)
    this.maxBlocks = Math.max(4, opts.maxBlocks ?? 32)
    this.blocks = new BoundedMap<number, Array<DbRecord & { path?: string }>>(this.maxBlocks)
  }

  get total(): number {
    return this.totalCount
  }

  get loadedBlockCount(): number {
    return this.blocks.size
  }

  setTotal(total: number) {
    this.totalCount = Math.max(0, total)
  }

  setBlock(blockIndex: number, rows: Array<DbRecord & { path?: string }>, total?: number) {
    if (blockIndex < 0) return
    if (total != null) this.totalCount = Math.max(0, total)
    this.blocks.set(blockIndex, rows)
  }

  hasBlock(blockIndex: number): boolean {
    return this.blocks.has(blockIndex)
  }

  getRow(virtualIndex: number): (DbRecord & { path?: string }) | undefined {
    if (virtualIndex < 0 || virtualIndex >= this.totalCount) return undefined
    const blockIndex = Math.floor(virtualIndex / this.blockSize)
    const block = this.blocks.get(blockIndex)
    if (!block) return undefined
    return block[virtualIndex - blockIndex * this.blockSize]
  }

  /**
   * Returns missing block indices needed to cover `[startIndex, endIndex]` plus `prefetchBlocks`
   * adjacent blocks ahead/behind for 0ms seamless scroll transitions.
   */
  missingBlocksForRange(startIndex: number, endIndex: number, prefetchBlocks = 1): number[] {
    if (this.totalCount <= 0) return []
    const maxBlock = Math.max(0, Math.ceil(this.totalCount / this.blockSize) - 1)
    const first = Math.max(0, Math.floor(Math.max(0, startIndex) / this.blockSize) - prefetchBlocks)
    const last = Math.min(maxBlock, Math.floor(Math.max(0, endIndex) / this.blockSize) + prefetchBlocks)
    const missing: number[] = []
    for (let b = first; b <= last; b += 1) {
      if (!this.blocks.has(b)) missing.push(b)
    }
    return missing
  }

  applyDelta(delta: FsdbRecordDelta): boolean {
    let changed = false
    for (const [blockIndex, rows] of [...this.blocks.entries()]) {
      if (delta.op === 'update') {
        let blockChanged = false
        const next = rows.map((row) => {
          if (String(row.id) !== delta.recordId) return row
          if (!patchChangesRow(row, delta.patch)) return row
          blockChanged = true
          return { ...row, ...delta.patch }
        })
        if (blockChanged) {
          this.blocks.set(blockIndex, next)
          changed = true
        }
      } else if (delta.op === 'delete') {
        const next = rows.filter((row) => String(row.id) !== delta.recordId)
        if (next.length !== rows.length) {
          this.blocks.set(blockIndex, next)
          this.totalCount = Math.max(0, this.totalCount - (rows.length - next.length))
          changed = true
        }
      }
    }
    return changed
  }

  clear() {
    this.blocks.clear()
    this.totalCount = 0
  }
}

export function listCacheKey(path: string, viewId?: string | null) {
  return `${path}\0${viewId ?? ''}`
}

function forgetExactPathCache(path: string, keepKey?: string) {
  for (const key of [...listCache.keys()]) {
    if (keepKey && key === keepKey) continue
    if (key === path || key.startsWith(`${path}\0`)) listCache.delete(key)
  }
}

function forgetDerivedOverviewCache(path: string) {
  const basePath = path.split('\0')[0] ?? path
  if (basePath !== DATA_COLLECTION_PATH && basePath !== TRASH_COLLECTION_PATH) {
    forgetExactPathCache(DATA_COLLECTION_PATH)
  }
}

export function peekListCache(path: string, viewId?: string | null, minLimit?: number) {
  const snap = listCache.get(listCacheKey(path, viewId))
  if (!snap) return
  const loaded = snap.listLimit ?? snap.items.length
  if (minLimit != null && loaded < minLimit && snap.total > loaded) return undefined
  return snap
}

export function bucketsReadyToCache(buckets?: GroupBucket[]) {
  if (!buckets?.length) return true
  return buckets.every((bucket) => (bucket.total ?? 0) <= 0 || bucket.rows.length > 0)
}

const IDB_LIST_MIRROR_MAX_ROWS = 100

function compactSnapForIdb(snap: ListCacheSnap): ListCacheSnap {
  const items = snap.items.length > IDB_LIST_MIRROR_MAX_ROWS ? snap.items.slice(0, IDB_LIST_MIRROR_MAX_ROWS) : snap.items
  const groupBuckets = snap.groupBuckets?.map((bucket) => ({
    ...bucket,
    rows: bucket.rows.length > 40 ? bucket.rows.slice(0, 40) : bucket.rows,
  }))
  return {
    items,
    total: snap.total,
    stat: snap.stat,
    ...(groupBuckets ? { groupBuckets } : {}),
    ...(snap.groupBy ? { groupBy: snap.groupBy } : {}),
    ...(snap.listLimit != null ? { listLimit: Math.min(snap.listLimit, items.length) } : {}),
  }
}

export function rememberListCache(path: string, snap: ListCacheSnap, viewId?: string | null) {
  if (!bucketsReadyToCache(snap.groupBuckets)) return
  const key = listCacheKey(path, viewId)
  listCache.set(key, snap)
  idbPut('list', key, compactSnapForIdb(snap))
}

/** 冷启动/刷新页面首帧加速：内存未命中时从 IndexedDB 异步恢复最近列表快照。 */
export async function hydrateListCacheFromIdb(
  path: string,
  viewId?: string | null,
): Promise<ListCacheSnap | null> {
  const mem = peekListCache(path, viewId)
  if (mem) return mem
  const key = listCacheKey(path, viewId)
  const snap = await idbGet<ListCacheSnap>('list', key)
  if (!snap || !Array.isArray(snap.items)) return null
  if (!listCache.has(key)) {
    listCache.set(key, snap)
    if (snap.items.length) upsertEntities(path.split('\0')[0] ?? path, snap.items)
  }
  return listCache.get(key) ?? snap
}

export function forgetListCache(path: string) {
  forgetExactPathCache(path)
  forgetBlockPages(path)
  idbDeletePrefix('list', `${path}\0`)
  forgetDerivedOverviewCache(path)
}

export function clearListCache() {
  listCache.clear()
  blockPageCache.clear()
  idbDeletePrefix('list', '/')
}

export function peekListCacheRecord(collectionPath: string, recordId: string): DbRecord | undefined {
  const prefix = `${collectionPath}\0`
  for (const [key, snap] of listCache.entries()) {
    if (key !== collectionPath && !key.startsWith(prefix)) continue
    const hit = snap.items.find((row) => String(row.id) === recordId)
    if (hit) return hit
    if (snap.groupBuckets?.length) {
      for (const bucket of snap.groupBuckets) {
        const groupedHit = bucket.rows.find((row) => String(row.id) === recordId)
        if (groupedHit) return groupedHit
      }
    }
  }
  return undefined
}

function patchChangesRow(row: DbRecord, patch: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(patch)) {
    if (!Object.is(row[k], v)) return true
  }
  return false
}

/**
 * 收到服务端 SSE 增量补丁时，直接原地更新内存与 IndexedDB 列表快照，避免整表缓存被粗暴清空。
 * 若某个缓存快照按改动字段分组（如改了 status 而该视图按 status 分组），则精准失效该单条视图缓存。
 */
export function applyDeltaToListCache(delta: FsdbRecordDelta): boolean {
  const prefix = `${delta.collection}\0`
  let touched = false
  for (const [key, snap] of [...listCache.entries()]) {
    if (key !== delta.collection && !key.startsWith(prefix)) continue
    if (delta.op === 'update') {
      if (snap.groupBy && delta.patch && Object.prototype.hasOwnProperty.call(delta.patch, snap.groupBy)) {
        listCache.delete(key)
        idbDeletePrefix('list', key)
        touched = true
        continue
      }
      let snapChanged = false
      const nextItems = snap.items.map((row) => {
        if (String(row.id) !== delta.recordId) return row
        if (!patchChangesRow(row, delta.patch)) return row
        snapChanged = true
        return { ...row, ...delta.patch }
      })
      let nextBuckets = snap.groupBuckets
      if (snap.groupBuckets?.length) {
        let bucketsChanged = false
        nextBuckets = snap.groupBuckets.map((bucket) => {
          let rowChanged = false
          const rows = bucket.rows.map((row) => {
            if (String(row.id) !== delta.recordId) return row
            if (!patchChangesRow(row, delta.patch)) return row
            rowChanged = true
            return { ...row, ...delta.patch }
          })
          if (!rowChanged) return bucket
          bucketsChanged = true
          return { ...bucket, rows }
        })
        if (bucketsChanged) snapChanged = true
      }
      if (snapChanged) {
        const nextSnap: ListCacheSnap = { ...snap, items: nextItems, ...(nextBuckets ? { groupBuckets: nextBuckets } : {}) }
        listCache.set(key, nextSnap)
        idbPut('list', key, compactSnapForIdb(nextSnap))
        touched = true
      }
    } else if (delta.op === 'delete') {
      let snapChanged = false
      const nextItems = snap.items.filter((row) => {
        const match = String(row.id) === delta.recordId
        if (match) snapChanged = true
        return !match
      })
      let nextBuckets = snap.groupBuckets
      if (snap.groupBuckets?.length) {
        let bucketsChanged = false
        nextBuckets = snap.groupBuckets.map((bucket) => {
          const rows = bucket.rows.filter((row) => String(row.id) !== delta.recordId)
          if (rows.length === bucket.rows.length) return bucket
          bucketsChanged = true
          return {
            ...bucket,
            rows,
            ...(bucket.total != null ? { total: Math.max(0, bucket.total - (bucket.rows.length - rows.length)) } : {}),
          }
        })
        if (bucketsChanged) snapChanged = true
      }
      if (snapChanged) {
        const nextSnap: ListCacheSnap = {
          ...snap,
          items: nextItems,
          total: Math.max(0, snap.total - 1),
          ...(nextBuckets ? { groupBuckets: nextBuckets } : {}),
        }
        listCache.set(key, nextSnap)
        idbPut('list', key, compactSnapForIdb(nextSnap))
        touched = true
      }
    }
  }
  // Also patch cached sparse block pages in place so prefetched pages stay fresh
  for (const [key, entry] of [...blockPageCache.entries()]) {
    if (entry.collection !== delta.collection) continue
    if (delta.op === 'update') {
      let blockChanged = false
      const nextItems = entry.items.map((row) => {
        if (String(row.id) !== delta.recordId) return row
        if (!patchChangesRow(row, delta.patch)) return row
        blockChanged = true
        return { ...row, ...delta.patch }
      })
      if (blockChanged) {
        blockPageCache.set(key, { ...entry, items: nextItems })
        touched = true
      }
    } else if (delta.op === 'delete') {
      const nextItems = entry.items.filter((row) => String(row.id) !== delta.recordId)
      if (nextItems.length !== entry.items.length) {
        blockPageCache.set(key, {
          ...entry,
          items: nextItems,
          total: Math.max(0, entry.total - (entry.items.length - nextItems.length)),
        })
        touched = true
      }
    }
  }
  forgetDerivedOverviewCache(delta.collection)
  return touched
}

/** 服务端 WebSocket 推送数据/标签变更时，同步失效前端列表缓存，避免切表或退出详情页时读到陈旧快照。 */
export function invalidateListCacheForFsdbChange(change: { scope?: string; path?: string } | null | undefined) {
  if (!change) return
  if (change.scope === 'tags') {
    listCache.clear()
    blockPageCache.clear()
    return
  }
  if (change.scope !== 'records') return
  const raw = String(change.path ?? '').trim()
  if (!raw) {
    listCache.clear()
    blockPageCache.clear()
    return
  }
  const firstSegment = raw.split('/').filter(Boolean)[0]
  if (!firstSegment) {
    listCache.clear()
    blockPageCache.clear()
    return
  }
  forgetListCache(`/${firstSegment}`)
}

export function sameSavedViews(a: SavedView[], b: SavedView[]) {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.id !== b[i]!.id || a[i]!.name !== b[i]!.name || viewStateKey(a[i]!) !== viewStateKey(b[i]!)) return false
  }
  return true
}

export const EMPTY_HOLD_NODES: TablePaintNode[] = [{ kind: 'empty', key: 'empty' }]

export function collectionFromAppUrl(url: string): { collection: string; viewId: string } | null {
  let pathname = url
  try {
    pathname = url.startsWith('http') ? new URL(url).pathname : url
  } catch {
    return null
  }
  const parsed = parseAppPath(pathname, [DATA_MODULE])
  if (parsed.kind !== 'collection-view' && parsed.kind !== 'record') return null
  return {
    collection: parsed.collection,
    viewId: parsed.viewId || defaultViewId(parsed.collection, parsed.viewId),
  }
}

/** 分组字段改了就把行挪到新桶，不要等整表 reload。 */
export function remapGroupedRecords(
  groups: GroupBucket[],
  map: (row: DbRecord) => DbRecord,
  groupBy: string,
  schema?: CollectionSchema,
  packs: CollectionSchemaPack[] = [],
) {
  if (!groups.length) return groups
  if (!groupBy) {
    return groups.map((group) => ({ ...group, rows: group.rows.map(map) }))
  }
  const relocated: DbRecord[] = []
  const seen = new Set<string>()
  const next = groups.map((group) => {
    let dropped = 0
    const rows: DbRecord[] = []
    for (const row of group.rows) {
      const mapped = map(row)
      const keys = groupRowBucketKeys(mapped, groupBy, schema, packs)
      const stays = keys.includes(group.key) || keys.includes(group.label)
      if (stays) {
        rows.push(mapped)
        continue
      }
      dropped += 1
      const id = String(mapped.id)
      if (!seen.has(id)) {
        seen.add(id)
        relocated.push(mapped)
      }
    }
    if (!dropped) {
      return rows.every((row, index) => row === group.rows[index]) ? group : { ...group, rows }
    }
    return {
      ...group,
      rows,
      total: group.total != null ? Math.max(0, group.total - dropped) : undefined,
    }
  })
  let buckets = next.filter((group) => group.rows.length > 0 || (group.total ?? 0) > 0 || group.key === '')
  for (const row of relocated) buckets = placeCreatedRow(buckets, row, groupBy, schema, packs)
  return buckets
}

import { LISTED_MUTATION_EVENT } from './fsdb-events.ts'
import { TRASH_COLLECTION_PATH } from './database-path.ts'

export { LISTED_MUTATION_EVENT }

export type ListedMutation =
  | { path: string; op: 'patch'; row: DbRecord; groupBy?: string }
  | { path: string; op: 'create'; row: DbRecord; groupBy?: string; viewId?: string | null; total?: number }
  | { path: string; op: 'remove'; ids: string[]; viewId?: string | null; total?: number }

export function overlayListedRow(row: DbRecord, next: DbRecord): DbRecord {
  const merged: DbRecord = { ...row, ...next, banner: next.banner ?? row.banner ?? null }
  if ('tag' in next) {
    for (const key of Object.keys(merged)) {
      if (parseTagFlatColumnKey(key) && !Object.prototype.hasOwnProperty.call(next, key)) {
        delete merged[key]
      }
    }
  }
  return merged
}

export function appendTreeKids(rows: DbRecord[], kids: DbRecord[]) {
  if (!kids.length) return rows
  const ids = new Set(rows.map((row) => String(row.id)))
  const extra = kids.filter((row) => !ids.has(String(row.id)))
  return extra.length ? [...rows, ...extra] : rows
}

export function rowsWithTreeKids(rows: DbRecord[], kidsByParent: Record<string, DbRecord[]>) {
  const entries = Object.entries(kidsByParent)
  if (!entries.length) return rows
  let next = rows
  const attached = new Set<string>()
  // 多级树（父 -> 子 -> 孙）可能按任意键序存在 kidsByParent 中，需迭代直到收敛。
  for (;;) {
    let added = false
    for (const [parentId, kids] of entries) {
      if (attached.has(parentId)) continue
      if (!next.some((row) => String(row.id) === parentId || String(row.sourceId ?? '') === parentId)) continue
      attached.add(parentId)
      const merged = appendTreeKids(next, kids)
      if (merged !== next) {
        next = merged
        added = true
      }
    }
    if (!added) break
  }
  return next
}

export function remapTreeKidsRecords(
  prev: Record<string, DbRecord[]>,
  map: (row: DbRecord) => DbRecord,
): Record<string, DbRecord[]> {
  const entries = Object.entries(prev)
  if (!entries.length) return prev
  let changed = false
  const next: Record<string, DbRecord[]> = {}
  for (const [parentId, kids] of entries) {
    let kidsChanged = false
    const mapped = kids.map((item) => {
      const nextItem = map(item)
      if (nextItem !== item) kidsChanged = true
      return nextItem
    })
    if (kidsChanged && !sameRecordsFast(kids, mapped)) {
      changed = true
      next[parentId] = mapped
    } else {
      next[parentId] = kids
    }
  }
  return changed ? next : prev
}

export function dropTreeKidsRecords(
  prev: Record<string, DbRecord[]>,
  gone: ReadonlySet<string>,
): Record<string, DbRecord[]> {
  const entries = Object.entries(prev)
  if (!entries.length || !gone.size) return prev
  let changed = false
  const next: Record<string, DbRecord[]> = {}
  for (const [parentId, kids] of entries) {
    if (gone.has(parentId)) {
      changed = true
      continue
    }
    const filtered = kids.filter((row) => !gone.has(String(row.id)))
    if (filtered.length !== kids.length) changed = true
    next[parentId] = filtered
  }
  return changed ? next : prev
}

export function patchListCacheRecords(path: string, map: (row: DbRecord) => DbRecord, groupBy?: string) {
  for (const key of [...listCache.keys()]) {
    if (key !== path && !key.startsWith(`${path}\0`)) continue
    const snap = listCache.get(key)
    if (!snap) continue
    // 每个视图快照各自按自身的 groupBy 重排分组，绝不用当前视图的 groupBy 破坏兄弟视图的 groupBuckets。
    const effectiveGroupBy = snap.groupBy !== undefined ? snap.groupBy : groupBy
    listCache.set(key, {
      ...snap,
      items: snap.items.map((row) => map(row) as (typeof snap.items)[number]),
      groupBuckets: snap.groupBuckets
        ? effectiveGroupBy
          ? remapGroupedRecords(snap.groupBuckets, map, effectiveGroupBy)
          : snap.groupBuckets.map((group) => ({
              ...group,
              rows: group.rows.map(map),
            }))
        : snap.groupBuckets,
    })
  }
  forgetBlockPages(path)
  forgetDerivedOverviewCache(path)
}

export function dropListCacheRecords(path: string, ids: string[]) {
  const gone = new Set(ids.filter(Boolean).map(String))
  if (!gone.size) return
  for (const key of [...listCache.keys()]) {
    if (key !== path && !key.startsWith(`${path}\0`)) continue
    const snap = listCache.get(key)
    if (!snap) continue
    const items = snap.items.filter((row) => !gone.has(String(row.id)))
    const removed = snap.items.length - items.length
    const groupBuckets = snap.groupBuckets
      ?.map((group) => {
        const rows = group.rows.filter((row) => !gone.has(String(row.id)))
        const dropped = group.rows.length - rows.length
        if (!dropped) return group
        return {
          ...group,
          rows,
          total: group.total != null ? Math.max(0, group.total - dropped) : undefined,
        }
      })
      .filter((group) => group.rows.length > 0 || (group.total ?? 0) > 0)
    listCache.set(key, {
      ...snap,
      items,
      total: Math.max(0, snap.total - removed),
      groupBuckets,
    })
  }
  forgetBlockPages(path)
  forgetDerivedOverviewCache(path)
}

export function seedListCacheSnap(row: DbRecord, groupBy?: string): ListCacheSnap {
  const key = createdRowGroupKey(row, groupBy ?? '')
  return {
    items: [row],
    total: 1,
    stat: null,
    groupBy: groupBy ?? '',
    groupBuckets: groupBy ? [{ key, label: key || '未填', rows: [row], total: 1 }] : [],
  }
}

export function upsertListCacheRecord(path: string, row: DbRecord, groupBy?: string, viewId?: string | null) {
  const targetKey = listCacheKey(path, viewId)
  // 新建记录无法准确预测兄弟视图的筛选与排序，直接失效兄弟视图与 /data 总览，避免切过去读到旧快照。
  forgetExactPathCache(path, targetKey)
  forgetBlockPages(path)
  forgetDerivedOverviewCache(path)
  const snap = peekListCache(path, viewId)
  // 目标视图尚未缓存时，不再伪造 total=1 的冷缓存快照（避免例如回收站首帧只显示 1 条、遮蔽历史数据）。
  if (!snap) return
  if (snap.items.some((item) => item.id === row.id)) {
    patchListCacheRecords(path, (item) => (item.id === row.id ? overlayListedRow(item, row) : item), groupBy)
    return
  }
  const effectiveGroupBy = snap.groupBy !== undefined ? snap.groupBy : groupBy ?? ''
  const groupBuckets = placeCreatedRow(snap.groupBuckets ?? [], row, effectiveGroupBy)
  rememberListCache(
    path,
    {
      ...snap,
      items: [row, ...snap.items],
      total: snap.total + 1,
      groupBy: effectiveGroupBy,
      groupBuckets: groupBuckets.length ? groupBuckets : seedListCacheSnap(row, effectiveGroupBy).groupBuckets,
    },
    viewId,
  )
}

export function trashRecordId(collectionPath: string, recordId: string) {
  return `${String(collectionPath).replace(/^\//, '')}::${recordId}`
}

export function toTrashListRow(collectionPath: string, row: DbRecord, tableLabel: string): DbRecord {
  const id = String(row.id)
  return {
    id: trashRecordId(collectionPath, id),
    title: crumbRecordLabel(row),
    table: tableLabel,
    tablePath: collectionPath,
    sourceId: id,
    sourcePath: `${collectionPath}/${id}`,
    deletedAt: Date.now(),
    shareScope: row.shareScope,
  }
}

export function publishDeletedRowsToTrash(collectionPath: string, rows: DbRecord[], tableLabel: string) {
  if (collectionPath === TRASH_COLLECTION_PATH) return
  const viewId = defaultViewId(TRASH_COLLECTION_PATH)
  for (const row of rows) {
    if (!row?.id) continue
    publishListedMutation({
      path: TRASH_COLLECTION_PATH,
      op: 'create',
      row: toTrashListRow(collectionPath, row, tableLabel),
      viewId,
      groupBy: 'shareScope',
    })
  }
  moveInspectorRecordsToTrash(
    collectionPath,
    rows.map((row) => String(row?.id ?? '')).filter(Boolean),
  )
}

function applyPreviewTotalMutation(mutation: ListedMutation) {
  if (mutation.op === 'patch') return
  if (mutation.total != null) {
    rememberPreviewTotalForView(mutation.path, mutation.viewId, mutation.total)
    const keepPrefix = mutation.viewId ? `${mutation.path}\0${mutation.viewId}\0` : undefined
    forgetPreviewTotalsForPath(mutation.path, keepPrefix)
  }
}

function listedCrumbRow(row: DbRecord) {
  return {
    id: String(row.id),
    label: crumbRecordLabel(row),
    ...('emoji' in row ? { emoji: recordPreviewEmoji(row) } : {}),
    ...('mascot' in row ? { mascot: recordPreviewMascot(row) } : {}),
  }
}

export function publishListedMutation(mutation: ListedMutation) {
  if (mutation.op === 'patch') {
    patchListCacheRecords(
      mutation.path,
      (row) => (row.id === mutation.row.id ? overlayListedRow(row, mutation.row) : row),
      mutation.groupBy,
    )
    applyListedCrumbMutation(mutation.path, { op: 'patch', row: listedCrumbRow(mutation.row) })
  } else if (mutation.op === 'remove') {
    dropListCacheRecords(mutation.path, mutation.ids)
    applyListedCrumbMutation(mutation.path, { op: 'remove', ids: mutation.ids })
  } else {
    upsertListCacheRecord(mutation.path, mutation.row, mutation.groupBy, mutation.viewId)
    applyListedCrumbMutation(mutation.path, {
      op: 'create',
      row: listedCrumbRow(mutation.row),
      viewId: mutation.viewId,
    })
  }
  applyPreviewTotalMutation(mutation)
  emitFsdbEvent(LISTED_MUTATION_EVENT, mutation)
}

export function listHoldResetKey(view: SavedView | null, path: string) {
  return `${view?.id ?? ''}\0${path}\0${view?.groupBy ?? ''}\0${0}\0${normalizePageSize(view?.pageSize)}\0${view?.query ?? ''}`
}

export type TableHoldSnap = {
  columns: { key: string; kind?: string; field?: FieldSpec; packId?: string; packLabel?: string }[]
  columnWidths: Record<string, number>
  columnPinCount: number
  wrapCells: boolean
  truncateCells: boolean
  freezeTitle: boolean
  nodes: TablePaintNode[]
  resetKey: string
  checkLayoutExtra: string
  schema?: CollectionSchema
}

export function emptyListHold(prev: TableHoldSnap | null, view: SavedView | null, path: string): TableHoldSnap {
  return {
    columns: prev?.columns ?? [{ key: 'title' }],
    columnWidths: prev?.columnWidths ?? {},
    columnPinCount: prev?.columnPinCount ?? 0,
    wrapCells: !!view?.wrap,
    truncateCells: view ? view.truncate !== false : true,
    freezeTitle: !!view?.freezeTitle,
    nodes: EMPTY_HOLD_NODES,
    resetKey: listHoldResetKey(view, path),
    checkLayoutExtra: '',
  }
}

export function listHoldFromCache(cached: ListCacheSnap, view: SavedView | null, path: string): TableHoldSnap {
  const schema = cached.stat?.schema
  const keys = pinActionColumn(schema, view?.columns ?? [], hasRowActionColumn(path, schema))
  const pageSize = normalizePageSize(view?.pageSize)
  const groupBy = view?.groupBy ?? ''
  const buckets = (cached.groupBuckets ?? []).filter((item) => (item.total ?? item.rows.length) > 0)
  let nodes: TablePaintNode[]
  if (groupBy && buckets.length) {
    nodes = []
    for (const group of buckets) {
      const groupKey = group.key || 'unset'
      const count = group.total ?? group.rows.length
      nodes.push({ kind: 'group-head', key: `gh:${groupKey}`, groupKey, label: group.label, count })
      const rows = group.total != null ? group.rows : group.rows.slice(0, pageSize)
      for (const row of rows) {
        nodes.push({
          kind: 'row',
          key: `${groupKey}:${row.id}`,
          keyPrefix: `${group.key}:`,
          row,
          depth: 0,
          hasKids: false,
          kidCount: 0,
        })
      }
      nodes.push({ kind: 'group-pager', key: `gp:${groupKey}`, groupKey, count, pageIndex: 0 })
    }
  } else if (groupBy) {
    nodes = EMPTY_HOLD_NODES
  } else if (cached.items.length) {
    nodes = cached.items.slice(0, pageSize).map((row) => ({
      kind: 'row' as const,
      key: String(row.id),
      keyPrefix: '',
      row,
      depth: 0,
      hasKids: false,
      kidCount: 0,
    }))
  } else {
    nodes = EMPTY_HOLD_NODES
  }
  const label = schema?.labelField ?? 'title'
  const tags = loadTags()
  const tagColsByKey = new Map(flattenTagColumns(tags).map((item) => [item.key, item]))
  return {
    columns: keys.map((key) => {
      if (key === 'actions') return { key, kind: 'action' as const, field: { type: 'action' as const, label: '动作' } }
      if (key === 'shareScope') return { key, kind: 'select' as const, field: { type: 'select' as const, label: '分享' } }
      if (key === 'shareRole') return { key, kind: 'select' as const, field: { type: 'select' as const, label: '权限' } }
      const tagCol = tagColsByKey.get(key)
      if (tagCol) return tagCol
      const parsedTag = parseTagFlatColumnKey(key)
      if (parsedTag) {
        const pack = tags.find((entry) => entry.id === parsedTag.packId)
        return {
          key,
          kind: 'select' as const,
          field: { type: 'select' as const, label: parsedTag.fieldKey },
          packId: parsedTag.packId,
          packLabel: pack?.label,
        }
      }
      const field = schema?.fields?.[key]
      return {
        key,
        kind: field ? resolveFieldType(field) : 'string',
        field: field ?? { type: 'string' as const, label: key === label ? '标题' : key },
      }
    }),
    columnWidths: normalizeColumnWidths(view?.columnWidths),
    columnPinCount: tablePinCount(keys, label, Boolean(view?.freezeTitle)),
    wrapCells: !!view?.wrap,
    truncateCells: view ? view.truncate !== false : true,
    freezeTitle: !!view?.freezeTitle,
    nodes,
    resetKey: listHoldResetKey(view, path),
    checkLayoutExtra: '',
    schema,
  }
}

export function overviewStampOf(collectionPath: string, row?: DbRecord | null, id?: string | null) {
  const table = String(row?.tablePath ?? collectionPath).trim()
  const source = String(row?.sourceId ?? id ?? row?.id ?? '').trim()
  return stampRecordId(table, source)
}
