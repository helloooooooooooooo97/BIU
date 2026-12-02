import type { CollectionSchema, DbRecord, FieldSpec } from '@biu/type-file-system'
import type { SortRule } from '../query-logic.ts'
import { computeColumnSummary, type ColumnSummaryOp, type ColumnSummaryResult } from '../shared/column-summary.ts'
import { listStaticAttributeGroups, queryStaticCollection, type StaticCollectionSource } from './static-collection.ts'
import type { TableWorkerRequest, TableWorkerResponse } from './table-compute.worker.ts'

/** 超过该行数时自动下沉到 Web Worker，避免主线程筛选/排序/汇总引发 50ms+ Long Task。 */
export const TABLE_WORKER_ROW_THRESHOLD = 150

type PendingEntry = {
  resolve: (value: unknown) => void
  reject: (reason?: unknown) => void
}

type WorkerLike = {
  postMessage: (msg: unknown) => void
  terminate: () => void
  onmessage: ((event: MessageEvent<TableWorkerResponse>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
}

let workerInstance: WorkerLike | null = null
let workerDisabled = false
let workerFactory: (() => WorkerLike) | null = null
let nextReqId = 1
const pending = new Map<number, PendingEntry>()

/** 仅供测试注入自定义 Mock Worker。 */
export function setTableWorkerFactoryForTest(factory: (() => WorkerLike) | null) {
  if (workerInstance) {
    try {
      workerInstance.terminate()
    } catch {
      /* ignore */
    }
    workerInstance = null
  }
  for (const entry of pending.values()) entry.reject(new Error('worker reset'))
  pending.clear()
  workerDisabled = false
  workerFactory = factory
}

function getWorker(): WorkerLike | null {
  if (workerDisabled) return null
  if (workerInstance) return workerInstance
  if (!workerFactory && typeof Worker !== 'function') return null
  try {
    const w: WorkerLike = workerFactory
      ? workerFactory()
      : new Worker(new URL('./table-compute.worker.ts', import.meta.url), { type: 'module' })
    w.onmessage = (event: MessageEvent<TableWorkerResponse>) => {
      const msg = event.data
      const entry = pending.get(msg.id)
      if (!entry) return
      pending.delete(msg.id)
      if (msg.ok) entry.resolve(msg.result)
      else entry.reject(new Error(msg.error))
    }
    w.onerror = () => {
      workerDisabled = true
      workerInstance = null
      for (const [id, entry] of pending) {
        pending.delete(id)
        entry.reject(new Error('table compute worker failed'))
      }
    }
    workerInstance = w
    return w
  } catch {
    workerDisabled = true
    return null
  }
}

function dispatchWorker<T>(
  buildReq: (id: number) => TableWorkerRequest,
  fallback: () => T,
): Promise<T> {
  const worker = getWorker()
  if (!worker) return Promise.resolve(fallback())
  const id = nextReqId++
  return new Promise<T>((resolve) => {
    pending.set(id, {
      resolve: (val) => resolve(val as T),
      reject: () => resolve(fallback()),
    })
    try {
      worker.postMessage(buildReq(id))
    } catch {
      pending.delete(id)
      workerDisabled = true
      resolve(fallback())
    }
  })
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
  return dispatchWorker(
    (id) => ({ id, op: 'queryStatic', source, opts }),
    () => queryStaticCollection(source, opts),
  )
}

export function listStaticAttributeGroupsAsync(
  source: StaticCollectionSource,
  opts: {
    groupBy: string
    query?: string
    filters?: Record<string, unknown>
  },
): Promise<Array<{ key: string; total: number }>> {
  if (source.items.length < TABLE_WORKER_ROW_THRESHOLD) {
    return Promise.resolve(listStaticAttributeGroups(source, opts))
  }
  return dispatchWorker(
    (id) => ({ id, op: 'listGroups', source, opts }),
    () => listStaticAttributeGroups(source, opts),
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
    (id) => ({ id, op: 'columnSummaries', rows, specs }),
    computeSync,
  )
}
