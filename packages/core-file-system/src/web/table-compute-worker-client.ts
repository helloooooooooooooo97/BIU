import * as Comlink from 'comlink'
import type { CollectionSchema, DbRecord, FieldSpec } from '@biu/type-file-system'
import type { SortRule } from '../query-logic.ts'
import { computeColumnSummary, type ColumnSummaryOp, type ColumnSummaryResult } from '../shared/column-summary.ts'
import { queryStaticCollection, type StaticCollectionSource } from './static-collection.ts'
import type { TableComputeWorkerApi } from './table-compute.worker.ts'

/** 超过该行数时自动下沉到 Web Worker，避免主线程筛选/排序/汇总引发 50ms+ Long Task。 */
export const TABLE_WORKER_ROW_THRESHOLD = 150

export type TableWorkerEndpoint = Comlink.Endpoint & {
  terminate?: () => void
}

type WorkerHandle = {
  endpoint: TableWorkerEndpoint
  api: Comlink.Remote<TableComputeWorkerApi>
  onError: () => void
  errorSignal: Promise<never>
  rejectError: (err: Error) => void
}

let workerHandle: WorkerHandle | null = null
let workerDisabled = false
let workerFactory: (() => TableWorkerEndpoint) | null = null

function releaseWorker(err?: Error) {
  const prev = workerHandle
  workerHandle = null
  if (!prev) return
  try {
    prev.endpoint.removeEventListener('error', prev.onError)
  } catch {
    /* ignore */
  }
  try {
    prev.api[Comlink.releaseProxy]()
  } catch {
    /* ignore */
  }
  try {
    prev.endpoint.terminate?.()
  } catch {
    /* ignore */
  }
  if (err) prev.rejectError(err)
}

/** 仅供测试注入自定义 Mock Worker Endpoint（如 MessageChannel + Comlink.expose）。 */
export function setTableWorkerFactoryForTest(factory: (() => TableWorkerEndpoint) | null) {
  releaseWorker(new Error('worker reset'))
  workerDisabled = false
  workerFactory = factory
}

function getWorker(): WorkerHandle | null {
  if (workerDisabled) return null
  if (workerHandle) return workerHandle
  if (!workerFactory && typeof Worker !== 'function') return null
  try {
    const endpoint: TableWorkerEndpoint = workerFactory
      ? workerFactory()
      : new Worker(new URL('./table-compute.worker.ts', import.meta.url), { type: 'module' })
    let rejectError!: (err: Error) => void
    const errorSignal = new Promise<never>((_, reject) => {
      rejectError = reject
    })
    errorSignal.catch(() => {})
    const api = Comlink.wrap<TableComputeWorkerApi>(endpoint)
    const onError = () => {
      workerDisabled = true
      releaseWorker(new Error('table compute worker failed'))
    }
    endpoint.addEventListener('error', onError)
    workerHandle = { endpoint, api, onError, errorSignal, rejectError }
    return workerHandle
  } catch {
    workerDisabled = true
    return null
  }
}

async function dispatchWorker<T>(
  invoke: (api: Comlink.Remote<TableComputeWorkerApi>) => Promise<T>,
  fallback: () => T,
): Promise<T> {
  const handle = getWorker()
  if (!handle) return fallback()
  try {
    return await Promise.race([invoke(handle.api), handle.errorSignal])
  } catch {
    workerDisabled = true
    releaseWorker()
    return fallback()
  }
}

export function queryStaticCollectionAsync(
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
): Promise<{ items: Array<DbRecord & { path?: string }>; total: number; schema?: CollectionSchema }> {
  if (source.items.length < TABLE_WORKER_ROW_THRESHOLD) {
    return Promise.resolve(queryStaticCollection(source, opts))
  }
  const cloneableSource: StaticCollectionSource = { stat: source.stat, items: source.items }
  return dispatchWorker(
    (api) => api.queryStatic(cloneableSource, opts),
    () => queryStaticCollection(cloneableSource, opts),
  )
}

export function computeColumnSummariesAsync(
  rows: DbRecord[],
  specs: Array<{ key: string; field?: FieldSpec; op?: ColumnSummaryOp }>,
): Promise<Record<string, ColumnSummaryResult | null>> {
  const computeSync = () => {
    const out: Record<string, ColumnSummaryResult | null> = {}
    for (const spec of specs) {
      out[spec.key] = computeColumnSummary(rows, spec.key, spec.field, spec.op)
    }
    return out
  }
  if (rows.length < TABLE_WORKER_ROW_THRESHOLD || specs.length === 0) {
    return Promise.resolve(computeSync())
  }
  return dispatchWorker(
    (api) => api.columnSummaries(rows, specs),
    computeSync,
  )
}
