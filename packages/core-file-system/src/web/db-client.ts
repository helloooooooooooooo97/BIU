import { LRUCache } from 'lru-cache'
import type { CollectionInfo, CollectionSchema, DbRecord } from '@biu/type-file-system'
import { ApiHttpError, apiJson, invalidateApiInflight } from '@biu/web-client/api-client'
import { callApi } from '@biu/web-client/typed-api'
import { BoundedMap, KeyedSingleflight, registerWorkspaceCache, type SingleflightRunOptions } from '@biu/web-client/cache'
import { FSDB_CONTRACTS, type ContractBody, type ContractResponse } from '@biu/types/api-contracts'

/** Unified HTTP error alias so callers checking `instanceof HttpError` share `@biu/web-client/api-client`. */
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

const statCache = new LRUCache<string, NonNullable<unknown>>({ max: 128, ttl: STAT_CACHE_TTL_MS })
const statInflight = new KeyedSingleflight<string, unknown>()
let statCacheGen = 0

export type GroupedBatchResult = {
  schema?: CollectionSchema
  buckets: Array<{ key: string; items: Array<DbRecord & { path?: string }>; total: number }>
}

type ScopedCacheEntry<T> = { collection: string; value: T }

/** Per-collection-scope wrapper over KeyedSingleflight so writes only invalidate affected collections. */
class ScopedSingleflight<V> {
  private readonly byScope = new BoundedMap<string, KeyedSingleflight<string, V>>(64)

  run(
    scope: string,
    key: string,
    loader: () => Promise<V>,
    opts?: SingleflightRunOptions<V>,
  ): Promise<V> {
    let sf = this.byScope.get(scope)
    if (!sf) {
      sf = new KeyedSingleflight<string, V>()
      this.byScope.set(scope, sf)
    }
    return sf.run(key, loader, opts)
  }

  invalidateScope(scope: string): void {
    for (const [entryScope, sf] of [...this.byScope.entries()]) {
      if (matchesInvalidationScope(entryScope, scope)) {
        sf.clear()
        this.byScope.delete(entryScope)
      }
    }
  }

  deleteKey(scope: string, key: string): void {
    this.byScope.get(scope)?.delete(key)
  }

  clear(): void {
    for (const sf of this.byScope.values()) sf.clear()
    this.byScope.clear()
  }
}

const groupedBatchInflight = new ScopedSingleflight<GroupedBatchResult>()
const groupedBatchCache = new LRUCache<string, ScopedCacheEntry<GroupedBatchResult>>({
  max: 64,
  ttl: GROUPED_LIST_HOLD_MS,
})
const listReadInflight = new ScopedSingleflight<ListPage>()
const listReadCache = new LRUCache<string, ScopedCacheEntry<ListPage>>({
  max: 64,
  ttl: GET_INFLIGHT_HOLD_MS,
})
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

const bootstrapInflight = new ScopedSingleflight<ViewBootstrapPayload | null>()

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

export function currentListReadGen(path?: string | null): string {
  return listGenFor(normalizeCollectionScope(path))
}

function bumpCollectionGen(collection: string) {
  collectionListGen.set(collection, (collectionListGen.get(collection) ?? 0) + 1)
}

function matchesInvalidationScope(entryCollection: string, scope: string): boolean {
  if (entryCollection === scope) return true
  // Derived /data overview aggregates across user collections (not /trash or /views)
  if (scope !== '/data' && scope !== '/trash' && scope !== '/views' && entryCollection === '/data') return true
  return false
}

function deleteScopedCacheEntries<T>(cache: LRUCache<string, ScopedCacheEntry<T>>, scope: string) {
  for (const [key, entry] of [...cache.entries()]) {
    if (matchesInvalidationScope(entry.collection, scope)) {
      cache.delete(key)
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
  statCache.set(path, value)
}

export function peekStatCache<T>(path: string): T | null {
  const hit = statCache.get(path)
  return hit !== undefined ? (hit as T) : null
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
  }
  const startGen = statCacheGen
  const req = statInflight.run(
    path,
    () =>
      callApi(FSDB_CONTRACTS.stat, {
        query: { path },
        dedupe: { fresh: opts?.fresh, dedupeHoldMs: GET_INFLIGHT_HOLD_MS },
      }).then((res) => {
        if (statCacheGen === startGen && res != null) {
          seedStatCache(path, res)
        }
        return res
      }),
    { fresh: opts?.fresh },
  )
  return withAbortSignal(req as Promise<T>, opts?.signal)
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
  if (scope !== '/data' && scope !== '/trash' && scope !== '/views') bumpCollectionGen('/data')
  deleteScopedCacheEntries(groupedBatchCache, scope)
  groupedBatchInflight.invalidateScope(scope)
  deleteScopedCacheEntries(listReadCache, scope)
  listReadInflight.invalidateScope(scope)
  bootstrapInflight.invalidateScope(scope)
}

type SharedListAbortState = {
  ctrl: AbortController
  signalCallers: number
  hasUnpinnedCaller: boolean
  settled: boolean
  dropInflight: () => void
}

const listAbortStates = new WeakMap<Promise<ListPage>, SharedListAbortState>()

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
    if (cached) return cached.value
  }

  const startGen = listGenFor(scope)
  let createdCtrl: AbortController | null = null
  const req = listReadInflight.run(
    scope,
    cacheKey,
    () => {
      const ctrl = new AbortController()
      createdCtrl = ctrl
      return callApi(FSDB_CONTRACTS.list, {
        query,
        signal: ctrl.signal,
        dedupe: {
          fresh: true,
          dedupeHoldMs: 0,
        },
      }).then((body): ListPage => {
        const items = Array.isArray(body.items) ? (body.items as Array<DbRecord & { path?: string }>) : []
        const page: ListPage = {
          items,
          total: typeof body.total === 'number' ? body.total : items.length,
          schema: body.schema as CollectionSchema | undefined,
        }
        if (listGenFor(scope) === startGen) {
          listReadCache.set(cacheKey, { collection: scope, value: page })
        }
        return page
      })
    },
    { fresh: opts.fresh, shareInflightWhenFresh: true },
  )
  let abortState = listAbortStates.get(req)
  if (!abortState && createdCtrl) {
    const state: SharedListAbortState = {
      ctrl: createdCtrl,
      signalCallers: 0,
      hasUnpinnedCaller: false,
      settled: false,
      dropInflight: () => listReadInflight.deleteKey(scope, cacheKey),
    }
    listAbortStates.set(req, state)
    abortState = state
    void req.then(
      () => {
        state.settled = true
      },
      () => {
        state.settled = true
      },
    )
  }
  if (abortState && !abortState.settled) {
    if (!opts.signal) {
      abortState.hasUnpinnedCaller = true
    } else {
      abortState.signalCallers += 1
      const stateRef = abortState
      const onCallerAbort = () => {
        if (stateRef.settled) return
        stateRef.signalCallers = Math.max(0, stateRef.signalCallers - 1)
        if (stateRef.signalCallers === 0 && !stateRef.hasUnpinnedCaller) {
          stateRef.settled = true
          stateRef.dropInflight()
          stateRef.ctrl.abort()
        }
      }
      opts.signal.addEventListener('abort', onCallerAbort, { once: true })
      void req.then(
        () => opts.signal?.removeEventListener('abort', onCallerAbort),
        () => opts.signal?.removeEventListener('abort', onCallerAbort),
      )
    }
  }
  return withAbortSignal(req, opts.signal)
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
    if (cached) return cached.value
  }

  const startGen = listGenFor(scope)
  const req = groupedBatchInflight.run(
    scope,
    payloadStr,
    () =>
      callApi(FSDB_CONTRACTS.groupedList, {
        body: payload,
      }).then((body): GroupedBatchResult => {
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
          })
        }
        return normalized
      }),
    { fresh: opts.fresh, shareInflightWhenFresh: true },
  )
  return withAbortSignal(req, opts.signal)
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

  const startGen = statCacheGen
  const req = bootstrapInflight.run(
    scope,
    payloadStr,
    () =>
      callApi(FSDB_CONTRACTS.viewBootstrap, {
        body: payload,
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
        }),
    { shareInflightWhenFresh: true },
  )
  return withAbortSignal(req, opts.signal)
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

export type BacklinkMentionSnippet = {
  blockId: string
  text: string
}

export type BacklinkMentionItem = {
  sourceCollection: string
  sourceCollectionLabel: string
  sourceId: string
  sourceTitle: string
  sourceEmoji?: string
  updatedAt: number
  snippets: BacklinkMentionSnippet[]
}

export type BacklinkRelationItem = {
  sourceCollection: string
  sourceCollectionLabel: string
  sourceId: string
  sourceTitle: string
  sourceEmoji?: string
  fieldKey: string
  fieldLabel: string
  tagId?: string
  tagLabel?: string
  updatedAt: number
}

export type RecordBacklinksResult = {
  path: string
  collection: string
  recordId: string
  mentions: BacklinkMentionItem[]
  relations: BacklinkRelationItem[]
  counts: {
    mentions: number
    relations: number
    total: number
  }
}

export async function loadRecordBacklinks(
  path: string,
  opts?: { signal?: AbortSignal },
): Promise<RecordBacklinksResult> {
  const qs = new URLSearchParams({ path })
  return apiJson<RecordBacklinksResult>(`/api/db/backlinks?${qs}`, {
    signal: opts?.signal,
  })
}
