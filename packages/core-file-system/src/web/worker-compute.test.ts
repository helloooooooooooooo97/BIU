/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import type { DbRecord } from '@biu/type-file-system'
import {
  compileHostSourceAsync,
  peekCompiledHostSource,
  setSandboxWorkerFactoryForTest,
} from './sandbox-compile-worker-client.ts'
import {
  computeColumnSummariesAsync,
  queryStaticCollectionAsync,
  setTableWorkerFactoryForTest,
  TABLE_WORKER_ROW_THRESHOLD,
} from './table-compute-worker-client.ts'

afterEach(() => {
  setSandboxWorkerFactoryForTest(null)
  setTableWorkerFactoryForTest(null)
})

test('sandbox compile worker client offloads transpilation to Worker, caches LRU hits, and falls back safely', async () => {
  let workerCalls = 0
  setSandboxWorkerFactoryForTest(() => {
    const mock = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as ((event: ErrorEvent) => void) | null,
      terminate() {},
      postMessage(raw: unknown) {
        const req = raw as { id: number; source: string }
        workerCalls += 1
        queueMicrotask(() => {
          mock.onmessage?.({
            data: {
              id: req.id,
              ok: true,
              code: 'const __Component = function Demo() { return React.createElement("div", null, "ok") }',
            },
          } as MessageEvent)
        })
      },
    }
    return mock
  })

  const src = 'export default function Demo() { return <div>ok</div> }'
  const first = await compileHostSourceAsync(src, 'Block')
  assert.equal(first.ok, true)
  assert.equal(workerCalls, 1)
  assert.ok(peekCompiledHostSource(src, 'Block')?.ok)

  // Second call hits LRU cache -> 0 worker calls
  const second = await compileHostSourceAsync(src, 'Block')
  assert.equal(second.ok, true)
  assert.equal(workerCalls, 1)

  // Worker error falls back seamlessly to main-thread compiler
  setSandboxWorkerFactoryForTest(() => {
    const broken = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as ((event: ErrorEvent) => void) | null,
      terminate() {},
      postMessage() {
        queueMicrotask(() => broken.onerror?.(new Event('error') as ErrorEvent))
      },
    }
    return broken
  })
  const fallbackRes = await compileHostSourceAsync('export default function Safe() { return <span /> }', 'Field')
  assert.equal(fallbackRes.ok, true)
})

test('table compute worker client uses sync fast-path for small tables and dispatches large tables to Worker', async () => {
  let workerCalls = 0
  setTableWorkerFactoryForTest(() => {
    const mock = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as ((event: ErrorEvent) => void) | null,
      terminate() {},
      postMessage(raw: unknown) {
        const req = raw as { id: number; op: string }
        workerCalls += 1
        queueMicrotask(() => {
          if (req.op === 'queryStatic') {
            mock.onmessage?.({
              data: { id: req.id, ok: true, op: 'queryStatic', result: { items: [{ id: 'w1', title: 'FromWorker' }], total: 200 } },
            } as MessageEvent)
          } else if (req.op === 'columnSummaries') {
            mock.onmessage?.({
              data: { id: req.id, ok: true, op: 'columnSummaries', result: { score: { op: 'sum', label: '求和', value: '999' } } },
            } as MessageEvent)
          }
        })
      },
    }
    return mock
  })

  const smallRows: DbRecord[] = [
    { id: '1', title: 'B', score: 10 },
    { id: '2', title: 'A', score: 20 },
  ]
  const smallQuery = await queryStaticCollectionAsync({ stat: {}, items: smallRows }, { sortField: 'title', sortDir: 'asc' })
  assert.equal(workerCalls, 0)
  assert.equal(smallQuery.items[0]?.id, '2')

  const smallSum = await computeColumnSummariesAsync(smallRows, [{ key: 'score', op: 'sum' }])
  assert.equal(workerCalls, 0)
  assert.equal(smallSum.score?.value, '30')

  const largeRows: DbRecord[] = Array.from({ length: TABLE_WORKER_ROW_THRESHOLD }, (_, i) => ({
    id: `r-${i}`,
    title: `Row ${i}`,
    score: i,
  }))
  const largeQuery = await queryStaticCollectionAsync({ stat: {}, items: largeRows }, { limit: 10 })
  assert.equal(workerCalls, 1)
  assert.equal(largeQuery.items[0]?.title, 'FromWorker')

  const largeSum = await computeColumnSummariesAsync(largeRows, [{ key: 'score', op: 'sum' }])
  assert.equal(workerCalls, 2)
  assert.equal(largeSum.score?.value, '999')
})
