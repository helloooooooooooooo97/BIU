import * as Comlink from 'comlink'
import type { CollectionSchema, DbRecord, FieldSpec } from '@biu/type-file-system'
import type { SortRule } from '../query-logic.ts'
import { computeColumnSummary, type ColumnSummaryOp, type ColumnSummaryResult } from '../shared/column-summary.ts'
import { listStaticAttributeGroups, queryStaticCollection, type StaticCollectionSource } from './static-collection.ts'

export type TableQueryOpts = {
  limit?: number
  offset?: number
  query?: string
  sortField?: string
  sortDir?: string
  sorts?: SortRule[]
  filters?: Record<string, unknown>
}

export type TableGroupOpts = {
  groupBy: string
  query?: string
  filters?: Record<string, unknown>
}

export type TableSummarySpec = {
  key: string
  field?: FieldSpec
  op?: ColumnSummaryOp
}

export type TableComputeWorkerApi = {
  queryStatic(
    source: StaticCollectionSource,
    opts: TableQueryOpts,
  ): { items: Array<DbRecord & { path?: string }>; total: number; schema?: CollectionSchema }
  listGroups(
    source: StaticCollectionSource,
    opts: TableGroupOpts,
  ): Array<{ key: string; total: number }>
  columnSummaries(
    rows: DbRecord[],
    specs: TableSummarySpec[],
  ): Record<string, ColumnSummaryResult | null>
}

export const tableComputeWorkerApi: TableComputeWorkerApi = {
  queryStatic(source, opts) {
    return queryStaticCollection(source, opts)
  },
  listGroups(source, opts) {
    return listStaticAttributeGroups(source, opts)
  },
  columnSummaries(rows, specs) {
    const result: Record<string, ColumnSummaryResult | null> = {}
    for (const spec of specs) {
      result[spec.key] = computeColumnSummary(rows, spec.key, spec.field, spec.op)
    }
    return result
  },
}

if (typeof self !== 'undefined' && typeof window === 'undefined') {
  Comlink.expose(tableComputeWorkerApi)
}
