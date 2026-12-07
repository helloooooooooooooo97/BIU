export function neighborIndex(globalIndex: number, delta: -1 | 1, total: number) {
  const next = globalIndex + delta
  if (next < 0 || next >= total) return null
  return next
}

export function pageOfIndex(index: number, pageSize: number) {
  return Math.floor(Math.max(0, index) / Math.max(1, pageSize))
}

export function indexOnPage(id: string, items: Array<{ id: string }>, page: number, pageSize: number) {
  const local = items.findIndex((row) => row.id === id)
  if (local < 0) return null
  return page * pageSize + local
}

export type ViewNeighborQuery = {
  path: string
  query?: string
  sortField?: string
  sortDir?: string
  filters?: Record<string, unknown>
  columns?: string[]
  sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>
}

export type ViewNeighborHit = {
  id: string
  page: number
  row?: { id: string }
  items?: Array<{ id: string }>
  total?: number
}

export type ViewRecordLocation = {
  index: number
  total: number
  page: number
  items: Array<{ id: string }>
}

export async function findViewNeighbor(opts: {
  currentId: string
  delta: -1 | 1
  items: Array<{ id: string }>
  page: number
  pageSize: number
  total: number
  query: ViewNeighborQuery
  list: (args: {
    path: string
    limit: number
    offset: number
    query?: string
    sortField?: string
    sortDir?: string
    sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>
    filters?: Record<string, unknown>
    columns?: string[]
  }) => Promise<{ items: Array<{ id: string }>; total: number }>
}): Promise<ViewNeighborHit | null> {
  const pageSize = Math.max(1, opts.pageSize)
  let global = indexOnPage(opts.currentId, opts.items, opts.page, pageSize)
  let total = opts.total
  let currentItems = opts.items
  let currentPage = opts.page
  if (global == null) {
    const located = await locateInView(opts.currentId, pageSize, total, opts.query, opts.list)
    if (!located) return null
    global = located.index
    total = located.total
    currentItems = located.items
    currentPage = located.page
  }
  const next = neighborIndex(global, opts.delta, total)
  if (next == null) return null
  const nextPage = pageOfIndex(next, pageSize)
  if (nextPage === currentPage) {
    const row = currentItems[next - currentPage * pageSize]
    return row ? { id: row.id, page: nextPage, row, items: currentItems, total } : null
  }
  const listed = await opts.list({
    path: opts.query.path,
    limit: pageSize,
    offset: nextPage * pageSize,
    query: opts.query.query,
    sortField: opts.query.sortField,
    sortDir: opts.query.sortDir,
    sorts: opts.query.sorts,
    filters: opts.query.filters,
    columns: opts.query.columns,
  })
  const row = listed.items[next - nextPage * pageSize]
  return row ? { id: row.id, page: nextPage, row, items: listed.items, total: listed.total } : null
}

export async function locateViewRecord(
  id: string,
  pageSize: number,
  knownTotal: number,
  query: ViewNeighborQuery,
  list: Parameters<typeof findViewNeighbor>[0]['list'],
): Promise<ViewRecordLocation | null> {
  return locateInView(id, pageSize, knownTotal, query, list)
}

async function locateInView(
  id: string,
  pageSize: number,
  knownTotal: number,
  query: ViewNeighborQuery,
  list: Parameters<typeof findViewNeighbor>[0]['list'],
): Promise<ViewRecordLocation | null> {
  const step = Math.max(1, pageSize)
  let total = Math.max(0, knownTotal)
  for (let offset = 0; offset === 0 || offset < total; offset += step) {
    const listed = await list({
      path: query.path,
      limit: step,
      offset,
      query: query.query,
      sortField: query.sortField,
      sortDir: query.sortDir,
      sorts: query.sorts,
      filters: query.filters,
      columns: query.columns,
    })
    if (listed.total > total) total = listed.total
    const local = listed.items.findIndex((row) => row.id === id)
    if (local >= 0) {
      return {
        index: offset + local,
        total: listed.total,
        page: pageOfIndex(offset, step),
        items: listed.items,
      }
    }
    if (listed.items.length === 0) break
  }
  return null
}
