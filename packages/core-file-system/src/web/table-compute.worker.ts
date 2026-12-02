import type { CollectionSchema, DbRecord, FieldSpec } from '@biu/type-file-system'
import type { SortRule } from '../query-logic.ts'
import { computeColumnSummary, type ColumnSummaryOp, type ColumnSummaryResult } from '../shared/column-summary.ts'
import { listStaticAttributeGroups, queryStaticCollection, type StaticCollectionSource } from './static-collection.ts'

export type TableWorkerRequest =
  | {
      id: number
      op: 'queryStatic'
      source: StaticCollectionSource
      opts: {
        limit?: number
        offset?: number
        query?: string
        sortField?: string
        sortDir?: string
        sorts?: SortRule[]
        filters?: Record<string, unknown>
      }
    }
  | {
      id: number
      op: 'listGroups'
      source: StaticCollectionSource
      opts: {
        groupBy: string
        query?: string
        filters?: Record<string, unknown>
      }
    }
  | {
      id: number
      op: 'columnSummaries'
      rows: DbRecord[]
      specs: Array<{ key: string; field?: FieldSpec; op?: ColumnSummaryOp }>
    }

export type TableWorkerResponse =
  | {
      id: number
      ok: true
      op: 'queryStatic'
      result: { items: Array<DbRecord & { path?: string }>; total: number; schema?: CollectionSchema }
    }
  | {
      id: number
      ok: true
      op: 'listGroups'
      result: Array<{ key: string; total: number }>
    }
  | {
      id: number
      ok: true
      op: 'columnSummaries'
      result: Record<string, ColumnSummaryResult | null>
    }
  | {
      id: number
      ok: false
      error: string
    }

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<TableWorkerRequest>) => void) | null
  postMessage: (msg: TableWorkerResponse) => void
}

workerScope.onmessage = (event: MessageEvent<TableWorkerRequest>) => {
  const req = event.data
  try {
    if (req.op === 'queryStatic') {
      const result = queryStaticCollection(req.source, req.opts)
      workerScope.postMessage({ id: req.id, ok: true, op: 'queryStatic', result })
      return
    }
    if (req.op === 'listGroups') {
      const result = listStaticAttributeGroups(req.source, req.opts)
      workerScope.postMessage({ id: req.id, ok: true, op: 'listGroups', result })
      return
    }
    if (req.op === 'columnSummaries') {
      const result: Record<string, ColumnSummaryResult | null> = {}
      for (const spec of req.specs) {
        result[spec.key] = computeColumnSummary(req.rows, spec.key, spec.field, spec.op)
      }
      workerScope.postMessage({ id: req.id, ok: true, op: 'columnSummaries', result })
    }
  } catch (error) {
    workerScope.postMessage({
      id: req.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
