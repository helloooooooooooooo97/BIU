import type { CollectionInfo, CollectionSchema, DbRecord } from '@biu/type-file-system'
import { ApiHttpError, apiJson, invalidateApiInflight } from '@biu/biu-ui/api-client'
import { callApi } from '@biu/biu-ui/typed-api'
import { BoundedMap, registerWorkspaceCache } from '@biu/biu-ui/cache'
import { FSDB_CONTRACTS, type ContractBody, type ContractResponse } from '@biu/types/api-contracts'

/** Unified HTTP error alias so callers checking `instanceof HttpError` share `@biu/biu-ui/api-client`. */
export { ApiHttpError as HttpError }

export const BIU_CLIENT_ID_HEADER = 'X-Biu-Client-Id' as const

export const CLIENT_TAB_ID: string =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

export function withClientTabHeaders(headers?: HeadersInit): HeadersInit {
  if (!headers) return { [BIU_CLIENT_ID_HEADER]: CLIENT_TAB_ID }
  if (headers instanceof Headers) {
    const next = new Headers(headers)
    if (!next.has(BIU_CLIENT_ID_HEADER)) next.set(BIU_CLIENT_ID_HEADER, CLIENT_TAB_ID)
    return next
  }
  if (Array.isArray(headers)) {
    const has = headers.some(([k]) => k.toLowerCase() === BIU_CLIENT_ID_HEADER.toLowerCase())
    return has ? headers : [...headers, [BIU_CLIENT_ID_HEADER, CLIENT_TAB_ID]]
  }
  const has = Object.keys(headers).some((k) => k.toLowerCase() === BIU_CLIENT_ID_HEADER.toLowerCase())
  return has ? headers : { ...headers, [BIU_CLIENT_ID_HEADER]: CLIENT_TAB_ID }
}

function isDbWriteRequest(path: string, method?: string): boolean {
  const upper = String(method ?? 'GET').toUpperCase()
  if (upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS') return false
  if (path.startsWith('/api/db/grouped-list') || path.startsWith('/api/db/view-bootstrap')) return false
  return path.startsWith('/api/db/') || path.startsWith('/api/page/')
}

export function isAbortError(error: unknown): boolean {
  if (!error) return false
  if (error instanceof DOMException && error.name === 'AbortError') return true
  if (error instanceof Error && error.name === 'AbortError') return true
  return false
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  if (typeof DOMException !== 'undefined') return new DOMException('The operation was aborted.', 'AbortError')
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
}

function withAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(createAbortError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

const GET_INFLIGHT_HOLD_MS = 400
const STAT_CACHE_TTL_MS = 15_000
const GROUPED_LIST_HOLD_MS = 400

let cachedRootCollections: CollectionInfo[] | null = null
let rootCollectionsInflight: Promise<CollectionInfo[]> | null = null
let rootCollectionsGen = 0

type StatCacheEntry = { value: unknown; expiresAt: number }
const statCache = new BoundedMap<string, StatCacheEntry>(128)
const statInflight = new BoundedMap<string, Promise<unknown>>(128)
let statCacheGen = 0

export type GroupedBatchResult = {
  schema?: CollectionSchema
  buckets: Array<{ key: string; items: Array<DbRecord & { path?: string }>; total: number }>
}

type ScopedEntry<T> = { collection: string; value: T; expiresAt?: number }
const groupedBatchInflight = new BoundedMap<string, ScopedEntry<Promise<GroupedBatchResult>>>(64)
const groupedBatchCache = new BoundedMap<string, ScopedEntry<GroupedBatchResult> & { expiresAt: number }>(64)
const listReadInflight = new BoundedMap<string, ScopedEntry<Promise<ListPage>>>(64)
const listReadCache = new BoundedMap<string, ScopedEntry<ListPage> & { expiresAt: number }>(64)
let globalListReadGen = 0
const collectionListGen = new BoundedMap<string, number>(128)

export type ViewBootstrapPayload = {
  path: string
  stat?: unknown
  savedViews?: unknown[]
  tags?: unknown[]
  list?: ListPage
  grouped?: GroupedBatchResult
}

const bootstrapInflight = new BoundedMap<string, ScopedEntry<Promise<ViewBootstrapPayload | null>>>(64)

function normalizeCollectionScope(path?: string | null): string | null {
  const raw = String(path ?? '').trim()
  if (!raw || raw === '/') return null
  const firstSegment = raw.split('/').filter(Boolean)[0]
  return firstSegment ? `/${firstSegment}` : null
}

function listGenFor(collection: string | null): string {
  const colGen = collection ? (collectionListGen.get(collection) ?? 0) : 0
  return `${globalListReadGen}:${colGen}`
}

function bumpCollectionGen(collection: string) {
  collectionListGen.set(collection, (collectionListGen.get(collection) ?? 0) + 1)
}

function matchesInvalidationScope(entryCollection: string, scope: string): boolean {
  if (entryCollection === scope) return true
  // Derived /data overview aggregates across user collections
  if (scope !== '/data' && scope !== '/trash' && entryCollection === '/data') return true
  return false
}

function deleteScopedEntries<T>(map: BoundedMap<string, ScopedEntry<T>>, scope: string) {
  for (const [key, entry] of [...map.entries()]) {
    if (matchesInvalidationScope(entry.collection, scope)) {
      map.delete(key)
    }
  }
}

registerWorkspaceCache('db-client-root-collections', () => {
  rootCollectionsGen += 1
  cachedRootCollections = null
  rootCollectionsInflight = null
  statCacheGen += 1
  statCache.clear()
  statInflight.clear()
  globalListReadGen += 1
  collectionListGen.clear()
  groupedBatchCache.clear()
  groupedBatchInflight.clear()
  listReadCache.clear()
  listReadInflight.clear()
  bootstrapInflight.clear()
})

export function peekRootCollections(): CollectionInfo[] | null {
  return cachedRootCollections
}

/** Cached workspace-scoped `/api/db/stat?path=/` collection list shared across embedded blocks. */
export function loadRootCollections(): Promise<CollectionInfo[]> {
  if (cachedRootCollections) return Promise.resolve(cachedRootCollections)
  if (rootCollectionsInflight) return rootCollectionsInflight
  const startGen = rootCollectionsGen
  const req = callApi(FSDB_CONTRACTS.stat, {
    query: { path: '/' },
    dedupe: { dedupeHoldMs: GET_INFLIGHT_HOLD_MS },
  })
    .then((body) => {
      const next = ((body as { collections?: CollectionInfo[] }).collections ?? [])
      if (rootCollectionsGen === startGen) cachedRootCollections = next
      return next
    })
    .catch(() => [])
    .finally(() => {
      if (rootCollectionsInflight === req) rootCollectionsInflight = null
    })
  rootCollectionsInflight = req
  return req
}

export function seedStatCache(path: string, value: unknown) {
  if (!path || value == null) return
  statCache.set(path, { value, expiresAt: Date.now() + STAT_CACHE_TTL_MS })
}

export function peekStatCache<T>(path: string): T | null {
  const hit = statCache.get(path)
  if (!hit) return null
  if (Date.now() > hit.expiresAt) {
    statCache.delete(path)
    return null
  }
  return hit.value as T
}

export function invalidateStatCache(path?: string) {
  statCacheGen += 1
  if (path) {
    const trimmed = path.trim()
    const normalized = trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed
    statCache.delete(path)
    statInflight.delete(path)
    if (normalized && normalized !== path) {
      statCache.delete(normalized)
      statInflight.delete(normalized)
    }
  } else {
    statCache.clear()
    statInflight.clear()
  }
}

/** Singleflight + short-TTL cached `/api/db/stat?path=...` to avoid duplicate stat round-trips. */
export function statCollection<T>(path: string, opts?: { fresh?: boolean; signal?: AbortSignal }): Promise<T> {
  if (opts?.signal?.aborted) return Promise.reject(createAbortError(opts.signal))
  if (!opts?.fresh) {
    const cached = peekStatCache<T>(path)
    if (cached) return Promise.resolve(cached)
    const inflight = statInflight.get(path)
    if (inflight) return withAbortSignal(inflight as Promise<T>, opts?.signal)
  }
  const startGen = statCacheGen
  const req = callApi(FSDB_CONTRACTS.stat, {
    query: { path },
    signal: opts?.signal,
    dedupe: { fresh: opts?.fresh, dedupeHoldMs: GET_INFLIGHT_HOLD_MS },
  })
    .then((res) => {
      if (statCacheGen === startGen && res != null) {
        seedStatCache(path, res)
      }
      return res as unknown as T
    })
    .finally(() => {
      if (statInflight.get(path) === req) statInflight.delete(path)
    })
  statInflight.set(path, req)
  return req
}

export async function readJson<T>(
  path: string,
  init?: RequestInit,
  opts?: { fresh?: boolean; signal?: AbortSignal },
): Promise<T> {
  const signal = init?.signal ?? opts?.signal
  let finalInit = signal && !init?.signal ? { ...init, signal } : init
  if (finalInit && isDbWriteRequest(path, finalInit.method)) {
    finalInit = { ...finalInit, headers: withClientTabHeaders(finalInit.headers) }
  }
  return apiJson<T>(path, finalInit, {
    fresh: opts?.fresh,
    dedupeHoldMs: GET_INFLIGHT_HOLD_MS,
  })
}

export type ListPage = {
  items: Array<DbRecord & { path?: string }>
  total: number
  schema?: CollectionSchema
}

/**
 * Drop briefly-held list/grouped-list caches so writes cannot reuse stale pages.
 * When `collection` is provided (e.g. `'/pages'`), ONLY that collection (and derived `/data` overview)
 * is invalidated — preserving `groupedBatchCache`, `listReadCache`, and in-flight requests for other
 * collections like `/agents`, `/plugins`, or `/tags`.
 */
export function invalidateListReads(collection?: string) {
  const scope = normalizeCollectionScope(collection)
  if (!scope) {
    globalListReadGen += 1
    collectionListGen.clear()
    groupedBatchCache.clear()
    groupedBatchInflight.clear()
    listReadCache.clear()
    listReadInflight.clear()
    bootstrapInflight.clear()
    invalidateApiInflight()
    return
  }
  bumpCollectionGen(scope)
  if (scope !== '/data' && scope !== '/trash') bumpCollectionGen('/data')
  deleteScopedEntries(groupedBatchCache, scope)
  deleteScopedEntries(groupedBatchInflight, scope)
  deleteScopedEntries(listReadCache, scope)
  deleteScopedEntries(listReadInflight, scope)
  deleteScopedEntries(bootstrapInflight, scope)
}

export async function listCollection(opts: {
  path: string
  limit: number
  offset?: number
  query?: string
  sortField?: string
  sortDir?: string
  sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>
  filters?: Record<string, unknown>
  columns?: string[]
  includeSchema?: boolean
  fresh?: boolean
  signal?: AbortSignal
}): Promise<ListPage> {
  if (opts.signal?.aborted) throw createAbortError(opts.signal)
  let treeRoot = ''
  let wireFilters: Record<string, unknown> = opts.filters ?? {}
  if (opts.filters && typeof opts.filters.$treeRoot === 'string' && opts.filters.$treeRoot.trim()) {
    treeRoot = opts.filters.$treeRoot.trim()
    const rest: Record<string, unknown> = { ...opts.filters }
    delete rest.$treeRoot
    wireFilters = rest
  }
  const query = {
    path: opts.path,
    limit: Math.max(1, opts.limit),
    offset: Math.max(0, opts.offset ?? 0),
    q: opts.query ?? '',
    sort: opts.sortField || 'title',
    dir: (opts.sortDir === 'desc' ? 'desc' : 'asc') as 'asc' | 'desc',
    filter: JSON.stringify(wireFilters),
    ...(treeRoot ? { treeRoot } : {}),
    ...(opts.sorts?.length
      ? { sorts: JSON.stringify(opts.sorts.map((item) => ({ field: item.field, dir: item.dir }))) }
      : {}),
    ...(opts.columns?.length ? { columns: opts.columns.join(',') } : {}),
    ...(opts.includeSchema === false ? { includeSchema: false } : {}),
  }
  const scope = normalizeCollectionScope(opts.path) ?? opts.path
  const cacheKey = JSON.stringify(query)

  if (!opts.fresh) {
    const cached = listReadCache.get(cacheKey)
    if (cached) {
      if (Date.now() <= cached.expiresAt) return cached.value
      listReadCache.delete(cacheKey)
    }
  }
  const inflight = listReadInflight.get(cacheKey)
  if (inflight) return withAbortSignal(inflight.value, opts.signal)

  const startGen = listGenFor(scope)
  const req = callApi(FSDB_CONTRACTS.list, {
    query,
    signal: opts.signal,
    dedupe: {
      fresh: true,
      dedupeHoldMs: 0,
    },
  })
    .then((body): ListPage => {
      const items = Array.isArray(body.items) ? (body.items as Array<DbRecord & { path?: string }>) : []
      const page: ListPage = {
        items,
        total: typeof body.total === 'number' ? body.total : items.length,
        schema: body.schema as CollectionSchema | undefined,
      }
      if (listGenFor(scope) === startGen) {
        listReadCache.set(cacheKey, { collection: scope, value: page, expiresAt: Date.now() + GET_INFLIGHT_HOLD_MS })
      }
      return page
    })
    .finally(() => {
      if (listReadInflight.get(cacheKey)?.value === req) listReadInflight.delete(cacheKey)
    })

  listReadInflight.set(cacheKey, { collection: scope, value: req })
  return req
}

export async function listGroupedCollectionBatch(opts: {
  path: string
  query?: string
  sortField?: string
  sortDir?: string
  sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>
  columns?: string[]
  includeSchema?: boolean
  fresh?: boolean
  signal?: AbortSignal
  groups: Array<{
    key: string
    filters: Record<string, unknown>
    limit: number
    offset: number
  }>
}): Promise<GroupedBatchResult> {
  if (opts.signal?.aborted) throw createAbortError(opts.signal)
  const payload: ContractBody<typeof FSDB_CONTRACTS.groupedList> = {
    path: opts.path,
    q: opts.query ?? '',
    sort: opts.sortField || 'title',
    dir: opts.sortDir === 'desc' ? 'desc' : 'asc',
    ...(opts.sorts?.length ? { sorts: opts.sorts.map((item) => ({ field: item.field, dir: item.dir })) } : {}),
    ...(opts.columns?.length ? { columns: opts.columns } : {}),
    includeSchema: opts.includeSchema !== false,
    groups: opts.groups.map((g) => ({
      key: g.key,
      filter: g.filters,
      limit: Math.max(1, g.limit),
      offset: Math.max(0, g.offset),
    })),
  }
  const payloadStr = JSON.stringify(payload)
  const scope = normalizeCollectionScope(opts.path) ?? opts.path

  if (!opts.fresh) {
    const cached = groupedBatchCache.get(payloadStr)
    if (cached) {
      if (Date.now() <= cached.expiresAt) return cached.value
      groupedBatchCache.delete(payloadStr)
    }
  }
  const inflight = groupedBatchInflight.get(payloadStr)
  if (inflight) return withAbortSignal(inflight.value, opts.signal)

  const startGen = listGenFor(scope)
  const req = callApi(FSDB_CONTRACTS.groupedList, {
    body: payload,
    signal: opts.signal,
  })
    .then((body): GroupedBatchResult => {
      const normalized: GroupedBatchResult = {
        schema: body.schema as CollectionSchema | undefined,
        buckets: (Array.isArray(body.buckets) ? body.buckets : []).map((b) => ({
          key: String(b.key ?? ''),
          items: Array.isArray(b.items) ? (b.items as Array<DbRecord & { path?: string }>) : [],
          total: typeof b.total === 'number' ? b.total : Array.isArray(b.items) ? b.items.length : 0,
        })),
      }
      if (listGenFor(scope) === startGen) {
        groupedBatchCache.set(payloadStr, {
          collection: scope,
          value: normalized,
          expiresAt: Date.now() + GROUPED_LIST_HOLD_MS,
        })
      }
      return normalized
    })
    .finally(() => {
      if (groupedBatchInflight.get(payloadStr)?.value === req) groupedBatchInflight.delete(payloadStr)
    })

  groupedBatchInflight.set(payloadStr, { collection: scope, value: req })
  return req
}

/**
 * Single round-trip BFF bootstrap (`POST /api/db/view-bootstrap`) combining
 * `stat`, `savedViews`, `tags`, and optional initial `list` / `grouped` rows.
 * Gracefully returns `null` if the server does not support the BFF endpoint (404/405).
 */
export async function bootstrapCollectionView(opts: {
  path: string
  includeSavedViews?: boolean
  includeTags?: boolean
  signal?: AbortSignal
  list?: {
    query?: string
    sortField?: string
    sortDir?: string
    sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>
    filters?: Record<string, unknown>
    treeRoot?: string
    limit?: number
    offset?: number
    columns?: string[]
    includeSchema?: boolean
  }
  grouped?: {
    query?: string
    sortField?: string
    sortDir?: string
    sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>
    columns?: string[]
    includeSchema?: boolean
    groups: Array<{
      key: string
      filters: Record<string, unknown>
      limit: number
      offset: number
    }>
  }
}): Promise<ViewBootstrapPayload | null> {
  let listWire: Record<string, unknown> | undefined
  if (opts.list) {
    let treeRoot = opts.list.treeRoot ?? ''
    let wireFilters: Record<string, unknown> = opts.list.filters ?? {}
    if (opts.list.filters && typeof opts.list.filters.$treeRoot === 'string' && opts.list.filters.$treeRoot.trim()) {
      treeRoot = opts.list.filters.$treeRoot.trim()
      const rest: Record<string, unknown> = { ...opts.list.filters }
      delete rest.$treeRoot
      wireFilters = rest
    }
    listWire = {
      q: opts.list.query ?? '',
      sort: opts.list.sortField || 'title',
      dir: opts.list.sortDir === 'desc' ? 'desc' : 'asc',
      ...(opts.list.sorts?.length ? { sorts: opts.list.sorts.map((item) => ({ field: item.field, dir: item.dir })) } : {}),
      ...(Object.keys(wireFilters).length ? { filter: wireFilters } : {}),
      ...(treeRoot ? { treeRoot } : {}),
      ...(typeof opts.list.limit === 'number' ? { limit: Math.max(1, opts.list.limit) } : {}),
      ...(typeof opts.list.offset === 'number' ? { offset: Math.max(0, opts.list.offset) } : {}),
      ...(opts.list.columns?.length ? { columns: opts.list.columns } : {}),
      includeSchema: opts.list.includeSchema !== false,
    }
  }

  let groupedWire: Record<string, unknown> | undefined
  if (opts.grouped) {
    groupedWire = {
      q: opts.grouped.query ?? '',
      sort: opts.grouped.sortField || 'title',
      dir: opts.grouped.sortDir === 'desc' ? 'desc' : 'asc',
      ...(opts.grouped.sorts?.length ? { sorts: opts.grouped.sorts.map((item) => ({ field: item.field, dir: item.dir })) } : {}),
      ...(opts.grouped.columns?.length ? { columns: opts.grouped.columns } : {}),
      includeSchema: opts.grouped.includeSchema !== false,
      groups: opts.grouped.groups.map((g) => ({
        key: g.key,
        filter: g.filters,
        limit: Math.max(1, g.limit),
        offset: Math.max(0, g.offset),
      })),
    }
  }

  const payload: ContractBody<typeof FSDB_CONTRACTS.viewBootstrap> = {
    path: opts.path,
    includeSavedViews: Boolean(opts.includeSavedViews),
    includeTags: Boolean(opts.includeTags),
    ...(listWire ? { list: listWire } : {}),
    ...(groupedWire ? { grouped: groupedWire } : {}),
  }
  const payloadStr = JSON.stringify(payload)
  const scope = normalizeCollectionScope(opts.path) ?? opts.path

  if (opts.signal?.aborted) throw createAbortError(opts.signal)
  const inflight = bootstrapInflight.get(payloadStr)
  if (inflight) return withAbortSignal(inflight.value, opts.signal)

  const startGen = statCacheGen
  const req = callApi(FSDB_CONTRACTS.viewBootstrap, {
    body: payload,
    signal: opts.signal,
  })
    .then((body): ViewBootstrapPayload => {
      if (statCacheGen === startGen && body.stat != null) {
        seedStatCache(opts.path, body.stat)
      }
      return {
        path: String(body.path ?? opts.path),
        stat: body.stat,
        ...(Array.isArray(body.savedViews) ? { savedViews: body.savedViews } : {}),
        ...(Array.isArray(body.tags) ? { tags: body.tags } : {}),
        ...(body.list
          ? {
              list: {
                items: Array.isArray(body.list.items)
                  ? (body.list.items as Array<DbRecord & { path?: string }>)
                  : [],
                total:
                  typeof body.list.total === 'number'
                    ? body.list.total
                    : Array.isArray(body.list.items)
                      ? body.list.items.length
                      : 0,
                schema: body.list.schema as CollectionSchema | undefined,
              },
            }
          : {}),
        ...(body.grouped
          ? {
              grouped: {
                schema: body.grouped.schema as CollectionSchema | undefined,
                buckets: (Array.isArray(body.grouped.buckets) ? body.grouped.buckets : []).map((b) => ({
                  key: String(b.key ?? ''),
                  items: Array.isArray(b.items) ? (b.items as Array<DbRecord & { path?: string }>) : [],
                  total: typeof b.total === 'number' ? b.total : Array.isArray(b.items) ? b.items.length : 0,
                })),
              },
            }
          : {}),
      }
    })
    .catch((err) => {
      if (err instanceof ApiHttpError && (err.status === 404 || err.status === 405)) {
        return null
      }
      throw err
    })
    .finally(() => {
      if (bootstrapInflight.get(payloadStr)?.value === req) bootstrapInflight.delete(payloadStr)
    })

  bootstrapInflight.set(payloadStr, { collection: scope, value: req })
  return req
}

// ---------------------------------------------------------------------------
// Typed FSDB contract helpers (client tab header preserved on all writes)
// ---------------------------------------------------------------------------

export function readDbRecordApi(
  path: string,
  opts?: { fresh?: boolean; signal?: AbortSignal },
): Promise<ContractResponse<typeof FSDB_CONTRACTS.read>> {
  return callApi(FSDB_CONTRACTS.read, {
    query: { path },
    signal: opts?.signal,
    dedupe: { fresh: opts?.fresh, dedupeHoldMs: GET_INFLIGHT_HOLD_MS },
  })
}

export function createDbRecordsApi(
  body: ContractBody<typeof FSDB_CONTRACTS.create>,
  opts?: { signal?: AbortSignal },
): Promise<ContractResponse<typeof FSDB_CONTRACTS.create>> {
  return callApi(FSDB_CONTRACTS.create, {
    body,
    headers: withClientTabHeaders(),
    signal: opts?.signal,
  })
}

export function updateDbRecordApi(
  body: ContractBody<typeof FSDB_CONTRACTS.update>,
  opts?: { signal?: AbortSignal },
): Promise<ContractResponse<typeof FSDB_CONTRACTS.update>> {
  return callApi(FSDB_CONTRACTS.update, {
    body,
    headers: withClientTabHeaders(),
    signal: opts?.signal,
  })
}

export function deleteDbRecordsApi(
  body: ContractBody<typeof FSDB_CONTRACTS.delete>,
  opts?: { signal?: AbortSignal },
): Promise<ContractResponse<typeof FSDB_CONTRACTS.delete>> {
  return callApi(FSDB_CONTRACTS.delete, {
    body,
    headers: withClientTabHeaders(),
    signal: opts?.signal,
  })
}

export function restoreDbRecordsApi(
  body: ContractBody<typeof FSDB_CONTRACTS.restore>,
  opts?: { signal?: AbortSignal },
): Promise<ContractResponse<typeof FSDB_CONTRACTS.restore>> {
  return callApi(FSDB_CONTRACTS.restore, {
    body,
    headers: withClientTabHeaders(),
    signal: opts?.signal,
  })
}

export function duplicateDbRecordApi(
  body: ContractBody<typeof FSDB_CONTRACTS.duplicate>,
  opts?: { signal?: AbortSignal },
): Promise<ContractResponse<typeof FSDB_CONTRACTS.duplicate>> {
  return callApi(FSDB_CONTRACTS.duplicate, {
    body,
    headers: withClientTabHeaders(),
    signal: opts?.signal,
  })
}

export function batchUpdateDbRecordsApi(
  body: ContractBody<typeof FSDB_CONTRACTS.batchUpdate>,
  opts?: { signal?: AbortSignal },
): Promise<ContractResponse<typeof FSDB_CONTRACTS.batchUpdate>> {
  return callApi(FSDB_CONTRACTS.batchUpdate, {
    body,
    headers: withClientTabHeaders(),
    signal: opts?.signal,
  })
}

export function readDbContentApi(
  path: string,
  opts?: { includeBody?: boolean; fresh?: boolean; signal?: AbortSignal },
): Promise<ContractResponse<typeof FSDB_CONTRACTS.readContent>> {
  return callApi(FSDB_CONTRACTS.readContent, {
    query: {
      path,
      ...(opts?.includeBody !== undefined ? { includeBody: opts.includeBody } : {}),
    },
    signal: opts?.signal,
    dedupe: { fresh: opts?.fresh, dedupeHoldMs: GET_INFLIGHT_HOLD_MS },
  })
}

export function writeDbContentApi(
  body: ContractBody<typeof FSDB_CONTRACTS.writeContent>,
  opts?: { signal?: AbortSignal },
): Promise<ContractResponse<typeof FSDB_CONTRACTS.writeContent>> {
  return callApi(FSDB_CONTRACTS.writeContent, {
    body,
    headers: withClientTabHeaders(),
    signal: opts?.signal,
  })
}

export function runDbActionApi(
  body: ContractBody<typeof FSDB_CONTRACTS.action>,
  opts?: { signal?: AbortSignal },
): Promise<ContractResponse<typeof FSDB_CONTRACTS.action>> {
  return callApi(FSDB_CONTRACTS.action, {
    body,
    headers: withClientTabHeaders(),
    signal: opts?.signal,
  })
}
