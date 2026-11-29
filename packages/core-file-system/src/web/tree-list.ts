import type { SortRule } from '../query-logic.ts'
import type { ListPage } from './db-client.ts'
import { mergeListFilters } from './fields.ts'
import { DATA_COLLECTION_PATH } from './database-path.ts'

export type TreeListInput = {
  path: string
  limit: number
  offset?: number
  query?: string
  sortField?: string
  sortDir?: string
  sorts?: SortRule[]
  filters?: Record<string, unknown>
  columns?: string[]
}

type ListFn = (input: TreeListInput) => Promise<ListPage>

const CHILD_PAGE = 200
const HAS_KIDS_CAP = 500
const HAS_KIDS_BATCH = 20
const HAS_KIDS_CONCURRENCY = 4

export function treeRootFilter(parentKey: string): Record<string, unknown> {
  return { $treeRoot: parentKey }
}

export function treeChildrenFilter(parentKey: string, parentId: string): Record<string, unknown> {
  return { [parentKey]: parentId }
}

function stripTreeRootFilter(filters?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!filters || typeof filters !== 'object') return undefined
  if (!Object.prototype.hasOwnProperty.call(filters, '$treeRoot')) return Object.keys(filters).length ? filters : undefined
  const rest: Record<string, unknown> = { ...filters }
  delete rest.$treeRoot
  return Object.keys(rest).length ? rest : undefined
}

function parentInFilter(parentKey: string, ids: string[], forceTree = false): Record<string, unknown> {
  if (ids.length === 1 && !forceTree) return { [parentKey]: ids[0] }
  return {
    $tree: {
      kind: 'group',
      id: 'tree-has-kids',
      combinator: 'or',
      children: ids.map((id, index) => ({
        kind: 'rule',
        id: `tree-has-kid-${index}`,
        field: parentKey,
        op: 'eq',
        value: id,
      })),
    },
  }
}

export const TREE_HAS_KIDS = '__treeHasKids'
export const TREE_IS_ROOT = '__treeRoot'

async function markDirectHasKids(
  list: ListFn,
  opts: {
    path: string
    parentKey: string
    items: ListPage['items']
    filters?: Record<string, unknown>
    query?: string
    markRoots?: boolean
  },
): Promise<ListPage['items']> {
  const ids = [...new Set(opts.items.map((row) => String(row.id ?? '')).filter(Boolean))]
  if (!ids.length) return opts.items
  const wanted = new Set(ids)
  const batches: string[][] = []
  for (let offset = 0; offset < ids.length; offset += HAS_KIDS_BATCH) {
    batches.push(ids.slice(offset, offset + HAS_KIDS_BATCH))
  }
  const baseFilters = stripTreeRootFilter(opts.filters)
  const forceTree = Boolean(baseFilters && Object.prototype.hasOwnProperty.call(baseFilters, opts.parentKey))
  const hasKids = new Set<string>()
  const probeLimit = Math.min(HAS_KIDS_CAP, Math.max(ids.length * 8, 1))
  let nextBatch = 0
  // A 100-row OR filter approaches Node's 16KB header limit once URL-encoded.
  // Keep requests small and bound concurrency instead of enlarging server limits.
  await Promise.all(Array.from({ length: Math.min(HAS_KIDS_CONCURRENCY, batches.length) }, async () => {
    while (nextBatch < batches.length) {
      const parents = batches[nextBatch++]!
      const probe = parentInFilter(opts.parentKey, parents, forceTree)
      const filters = baseFilters ? mergeListFilters(baseFilters, probe) : probe
      if (!filters) continue
      const listed = await list({
        path: opts.path,
        limit: probeLimit,
        ...(opts.query ? { query: opts.query } : {}),
        columns: [opts.parentKey],
        filters,
      })
      for (const row of listed.items) {
        const parent = String(row[opts.parentKey] ?? '')
        if (wanted.has(parent)) hasKids.add(parent)
      }
    }
  }))
  return opts.items.map((row) => {
    const next = hasKids.has(String(row.id ?? ''))
    const rootFlag = opts.markRoots ? true : row[TREE_IS_ROOT]
    if (row[TREE_HAS_KIDS] === next && (!opts.markRoots || row[TREE_IS_ROOT] === true)) return row
    return {
      ...row,
      [TREE_HAS_KIDS]: next,
      ...(rootFlag ? { [TREE_IS_ROOT]: true } : {}),
    }
  })
}

/** 树形列表：拉取当前可见集合（含分组/筛选）的顶层根节点（含父级已删/跨组/不可见的孤儿根）。子节点展开再按需 listTreeChildren。 */
export async function listTreeCollection(opts: TreeListInput & {
  tree?: boolean
  parentKey?: string | null
  list: ListFn
}): Promise<ListPage> {
  const parentKey = String(opts.parentKey ?? '').trim()
  const list = opts.list
  if (!opts.tree || !parentKey || opts.path === DATA_COLLECTION_PATH) {
    return list({
      path: opts.path,
      limit: opts.limit,
      offset: opts.offset,
      query: opts.query,
      sortField: opts.sortField,
      sortDir: opts.sortDir,
      sorts: opts.sorts,
      filters: opts.filters,
      columns: opts.columns,
    })
  }
  const rootFilters = mergeListFilters(opts.filters ?? {}, treeRootFilter(parentKey))
  if (!rootFilters) return { items: [], total: 0 }
  const roots = await list({
    path: opts.path,
    limit: opts.limit,
    offset: opts.offset,
    query: opts.query,
    sortField: opts.sortField,
    sortDir: opts.sortDir,
    sorts: opts.sorts,
    filters: rootFilters,
    columns: opts.columns,
  })
  return {
    ...roots,
    items: await markDirectHasKids(list, {
      path: opts.path,
      parentKey,
      items: roots.items,
      filters: opts.filters,
      query: opts.query,
      markRoots: true,
    }),
  }
}

/** 展开某一条时才拉它的直接子记录。 */
export async function listTreeChildren(opts: {
  path: string
  parentKey: string
  parentId: string
  query?: string
  sortField?: string
  sortDir?: string
  sorts?: SortRule[]
  filters?: Record<string, unknown>
  columns?: string[]
  list: ListFn
}): Promise<ListPage> {
  const parentKey = String(opts.parentKey ?? '').trim()
  const parentId = String(opts.parentId ?? '').trim()
  if (!parentKey || !parentId) return { items: [], total: 0 }
  const baseFilters = stripTreeRootFilter(opts.filters)
  const childFilters = baseFilters
    ? mergeListFilters(baseFilters, treeChildrenFilter(parentKey, parentId))
    : treeChildrenFilter(parentKey, parentId)
  if (!childFilters) return { items: [], total: 0 }
  const listed = await opts.list({
    path: opts.path,
    limit: CHILD_PAGE,
    offset: 0,
    ...(opts.query ? { query: opts.query } : {}),
    sortField: opts.sortField,
    sortDir: opts.sortDir,
    sorts: opts.sorts,
    columns: opts.columns,
    filters: childFilters,
  })
  return {
    ...listed,
    items: await markDirectHasKids(opts.list, {
      path: opts.path,
      parentKey,
      items: listed.items,
      filters: baseFilters,
      query: opts.query,
    }),
  }
}
