import type { CollectionInfo, CollectionSchema, DbRecord } from '@biu/type-file-system'
import { ApiHttpError, apiJson, invalidateApiInflight } from '@biu/biu-ui/api-client'
import { registerWorkspaceCache } from '@biu/biu-ui/cache'

/** Unified HTTP error alias so callers checking `instanceof HttpError` share `@biu/biu-ui/api-client`. */
export { ApiHttpError as HttpError }

const GET_INFLIGHT_HOLD_MS = 400

let cachedRootCollections: CollectionInfo[] | null = null
let rootCollectionsInflight: Promise<CollectionInfo[]> | null = null
let rootCollectionsGen = 0

registerWorkspaceCache('db-client-root-collections', () => {
  rootCollectionsGen += 1
  cachedRootCollections = null
  rootCollectionsInflight = null
})

export function peekRootCollections(): CollectionInfo[] | null {
  return cachedRootCollections
}

/** Cached workspace-scoped `/api/db/stat?path=/` collection list shared across embedded blocks. */
export function loadRootCollections(): Promise<CollectionInfo[]> {
  if (cachedRootCollections) return Promise.resolve(cachedRootCollections)
  if (rootCollectionsInflight) return rootCollectionsInflight
  const startGen = rootCollectionsGen
  const req = readJson<{ collections?: CollectionInfo[] }>('/api/db/stat?path=/')
    .then((body) => {
      const next = body.collections ?? []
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

export async function readJson<T>(path: string, init?: RequestInit, opts?: { fresh?: boolean }): Promise<T> {
  return apiJson<T>(path, init, {
    fresh: opts?.fresh,
    dedupeHoldMs: GET_INFLIGHT_HOLD_MS,
  })
}

export type ListPage = {
  items: Array<DbRecord & { path?: string }>
  total: number
  schema?: CollectionSchema
}

/** Drop briefly-held GETs so a write/view switch cannot reuse a stale list page. */
export function invalidateListReads() {
  invalidateApiInflight()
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
}): Promise<ListPage> {
  let treeRoot = ''
  let wireFilters: Record<string, unknown> = opts.filters ?? {}
  if (opts.filters && typeof opts.filters.$treeRoot === 'string' && opts.filters.$treeRoot.trim()) {
    treeRoot = opts.filters.$treeRoot.trim()
    const rest: Record<string, unknown> = { ...opts.filters }
    delete rest.$treeRoot
    wireFilters = rest
  }
  const params = new URLSearchParams({
    path: opts.path,
    limit: String(Math.max(1, opts.limit)),
    offset: String(Math.max(0, opts.offset ?? 0)),
    q: opts.query ?? '',
    sort: opts.sortField || 'title',
    dir: opts.sortDir === 'desc' ? 'desc' : 'asc',
    filter: JSON.stringify(wireFilters),
  })
  if (treeRoot) params.set('treeRoot', treeRoot)
  if (opts.sorts?.length) {
    params.set('sorts', JSON.stringify(opts.sorts.map((item) => ({ field: item.field, dir: item.dir }))))
  }
  if (opts.columns?.length) params.set('columns', opts.columns.join(','))
  if (opts.includeSchema === false) params.set('includeSchema', '0')
  const body = await apiJson<ListPage & { items?: DbRecord[]; total?: number; schema?: CollectionSchema }>(
    `/api/db/list?${params}`,
    undefined,
    {
      fresh: opts.fresh,
      dedupeHoldMs: GET_INFLIGHT_HOLD_MS,
      shareInflightWhenFresh: true,
    },
  )
  const items = Array.isArray(body.items) ? body.items : []
  return {
    items,
    total: typeof body.total === 'number' ? body.total : items.length,
    schema: body.schema,
  } satisfies ListPage
}

export async function listGroupedCollectionBatch(opts: {
  path: string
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
}): Promise<{
  schema?: CollectionSchema
  buckets: Array<{ key: string; items: Array<DbRecord & { path?: string }>; total: number }>
}> {
  const body = await readJson<{
    schema?: CollectionSchema
    buckets?: Array<{ key: string; items?: Array<DbRecord & { path?: string }>; total?: number }>
  }>('/api/db/grouped-list', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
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
    }),
  })
  return {
    schema: body.schema,
    buckets: (Array.isArray(body.buckets) ? body.buckets : []).map((b) => ({
      key: String(b.key ?? ''),
      items: Array.isArray(b.items) ? b.items : [],
      total: typeof b.total === 'number' ? b.total : Array.isArray(b.items) ? b.items.length : 0,
    })),
  }
}
