import type { CollectionActionInfo, CollectionSchema, DbRecord } from '@biu/type-file-system'
import {
  matchListFilterRecord,
  parseSortsInput,
  sortRecordsBy,
  type SortRule,
} from '../query-logic.ts'
import type { StatResult } from './browser-list-cache.ts'

export type StaticCollectionMutations = {
  create?: (fields: Record<string, unknown>) => Promise<DbRecord> | DbRecord
  update?: (row: DbRecord, patch: Record<string, unknown>) => Promise<DbRecord | void> | DbRecord | void
  remove?: (rows: DbRecord[]) => Promise<string[] | void> | string[] | void
  action?: (
    row: DbRecord,
    action: CollectionActionInfo,
  ) => Promise<{ notice?: string } | void> | { notice?: string } | void
}

export type StaticCollectionSource = {
  stat: StatResult
  items: Array<DbRecord & { path?: string }>
  mutations?: StaticCollectionMutations
}

function recordMatchesSearch(row: DbRecord, needle: string, schema?: CollectionSchema): boolean {
  const keys = schema?.fields ? Object.keys(schema.fields) : Object.keys(row)
  for (const key of keys) {
    const val = row[key]
    if (val == null) continue
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      if (String(val).toLowerCase().includes(needle)) return true
    } else if (Array.isArray(val)) {
      if (val.some((item) => String(item ?? '').toLowerCase().includes(needle))) return true
    }
  }
  return String(row.id ?? '').toLowerCase().includes(needle)
}

function filterStaticRows(
  source: StaticCollectionSource,
  query?: string,
  filters?: Record<string, unknown>,
) {
  const needle = String(query ?? '').trim().toLowerCase()
  return source.items.filter((row) => {
    if (filters && !matchListFilterRecord(row, filters, source.stat.schema)) return false
    if (needle && !recordMatchesSearch(row, needle, source.stat.schema)) return false
    return true
  })
}

export function queryStaticCollection(
  source: StaticCollectionSource,
  opts: {
    limit?: number
    offset?: number
    query?: string
    sortField?: string
    sortDir?: string
    sorts?: SortRule[]
    filters?: Record<string, unknown>
  } = {},
): { items: Array<DbRecord & { path?: string }>; total: number; schema?: CollectionSchema } {
  const filtered = filterStaticRows(source, opts.query, opts.filters)
  const rules = opts.sorts?.length
    ? opts.sorts
    : opts.sortField
      ? parseSortsInput(undefined, opts.sortField, opts.sortDir === 'desc' ? 'desc' : 'asc')
      : []
  const sorted = rules.length ? sortRecordsBy(filtered, rules) : filtered
  const offset = Math.max(0, opts.offset ?? 0)
  const limit = opts.limit && opts.limit > 0 ? opts.limit : sorted.length
  return {
    items: sorted.slice(offset, offset + limit),
    total: sorted.length,
    schema: source.stat.schema,
  }
}

export function listStaticAttributeGroups(
  source: StaticCollectionSource,
  opts: {
    groupBy: string
    query?: string
    filters?: Record<string, unknown>
  },
): Array<{ key: string; total: number }> {
  const field = String(opts.groupBy ?? '').trim()
  if (!field) return []
  const counts = new Map<string, number>()
  for (const row of filterStaticRows(source, opts.query, opts.filters)) {
    const raw = row[field]
    const values = Array.isArray(raw) ? raw : [raw]
    for (const item of values) {
      const key = String(item ?? '').trim()
      if (!key) continue
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  return [...counts.entries()].map(([key, total]) => ({ key, total }))
}
