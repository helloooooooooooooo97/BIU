/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import * as Comlink from 'comlink'
import { afterEach, test } from 'vitest'
import type { DbRecord } from '@biu/type-file-system'
import type { SandboxCompileWorkerApi } from './sandbox-compile.worker.ts'
import {
  compileHostSourceAsync,
  peekCompiledHostSource,
  setSandboxWorkerFactoryForTest,
  type SandboxWorkerEndpoint,
} from './sandbox-compile-worker-client.ts'
import type { TableComputeWorkerApi } from './table-compute.worker.ts'
import {
  computeColumnSummariesAsync,
  queryStaticCollectionAsync,
  setTableWorkerFactoryForTest,
  TABLE_WORKER_ROW_THRESHOLD,
  type TableWorkerEndpoint,
} from './table-compute-worker-client.ts'

function createComlinkChannelEndpoint<T extends object>(api: T): Comlink.Endpoint & { terminate: () => void } {
  const channel = new MessageChannel()
  Comlink.expose(api, channel.port1)
  channel.port1.start()
  channel.port2.start()
  return {
    postMessage: (message, transfer) => channel.port2.postMessage(message, transfer ?? []),
    addEventListener: (type, listener, options) => channel.port2.addEventListener(type, listener, options),
    removeEventListener: (type, listener, options) => channel.port2.removeEventListener(type, listener, options),
    terminate: () => {
      channel.port1.close()
      channel.port2.close()
    },
  }
}

afterEach(() => {
  setSandboxWorkerFactoryForTest(null)
  setTableWorkerFactoryForTest(null)
})

test('sandbox compile worker client offloads transpilation to Worker via Comlink, caches LRU hits, and falls back safely', async () => {
  let workerCalls = 0
  setSandboxWorkerFactoryForTest(() => {
    const api: SandboxCompileWorkerApi = {
      compile() {
        workerCalls += 1
        return {
          ok: true,
          code: 'const __Component = function Demo() { return React.createElement("div", null, "ok") }',
        }
      },
    }
    return createComlinkChannelEndpoint(api)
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
    const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()
    const broken: SandboxWorkerEndpoint = {
      postMessage() {
        queueMicrotask(() => {
          for (const fn of listeners.get('error') ?? []) {
            if (typeof fn === 'function') fn(new Event('error'))
            else fn.handleEvent(new Event('error'))
          }
        })
      },
      addEventListener(type, listener) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(listener)
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener)
      },
      terminate() {},
    }
    return broken
  })
  const fallbackRes = await compileHostSourceAsync('export default function Safe() { return <span /> }', 'Field')
  assert.equal(fallbackRes.ok, true)
})

test('table compute worker client uses sync fast-path for small tables and dispatches large tables to Worker via Comlink', async () => {
  let workerCalls = 0
  setTableWorkerFactoryForTest((): TableWorkerEndpoint => {
    const api: TableComputeWorkerApi = {
      queryStatic() {
        workerCalls += 1
        return { items: [{ id: 'w1', title: 'FromWorker' }], total: 200 }
      },
      listGroups() {
        workerCalls += 1
        return []
      },
      columnSummaries() {
        workerCalls += 1
        return { score: { op: 'sum', label: '求和', value: '999' } }
      },
    }
    return createComlinkChannelEndpoint(api)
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
