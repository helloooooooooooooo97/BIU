/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'vitest'
import {
  LISTED_MUTATION_EVENT,
  listCache,
  peekListCache,
  rememberListCache,
} from './browser-list-cache.ts'
import { clearCrumbCache, peekRecord as peekCrumbRecord, rememberRecords as rememberCrumbRecords } from './crumb-cache.ts'
import { DATA_COLLECTION_PATH } from './database-path.ts'
import {
  invalidateListReads,
  invalidateStatCache,
  listCollection,
  listGroupedCollectionBatch,
  peekStatCache,
  seedStatCache,
} from './db-client.ts'
import { clearEntityStore, peekEntity, subscribeEntity } from './entity-store.ts'
import {
  clearRecordPrefetchCache,
  peekPrefetchedContent,
  peekPrefetchedRecord,
  rememberPrefetchedContent,
  rememberPrefetchedRecord,
} from './record-prefetch.ts'
import {
  RecordRepository,
  applyRecordDelta,
  getRecord,
  invalidateCollection,
  patchRecord,
  removeRecords,
  upsertRecords,
} from './record-repository.ts'

const originalFetch = globalThis.fetch

function mockListFetch(onCall?: (url: string, count: number) => void) {
  let count = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    count += 1
    const url = String(input)
    onCall?.(url, count)
    if (url.includes('/api/db/grouped-list')) {
      return new Response(
        JSON.stringify({
          buckets: [{ key: 'todo', items: [{ id: 't1', title: `v${count}` }], total: 1 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(
      JSON.stringify({ items: [{ id: 't1', title: `v${count}` }], total: 1 }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch
  return () => count
}

describe('RecordRepository SSOT convergence', () => {
  beforeEach(() => {
    clearEntityStore()
    listCache.clear()
    clearRecordPrefetchCache()
    clearCrumbCache()
    invalidateListReads()
    invalidateStatCache()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    clearEntityStore()
    listCache.clear()
    clearRecordPrefetchCache()
    clearCrumbCache()
    invalidateListReads()
    invalidateStatCache()
  })

  it('upsertRecords updates entity-store and mirrors into prefetch only when already warm', () => {
    rememberPrefetchedRecord('/tasks/t1', { id: 't1', title: 'Warm Old', status: 'todo' })

    upsertRecords('/tasks', [
      { id: 't1', title: 'Warm Updated', status: 'doing' },
      { id: 't2', title: 'Cold Row', status: 'todo' },
    ])

    assert.equal(peekEntity('/tasks/t1')?.title, 'Warm Updated')
    assert.equal(peekEntity('/tasks/t1')?.status, 'doing')
    assert.equal(peekEntity('/tasks/t2')?.title, 'Cold Row')

    // Warm prefetch entry is kept in lockstep
    assert.equal(peekPrefetchedRecord('/tasks/t1')?.title, 'Warm Updated')
    assert.equal(peekPrefetchedRecord('/tasks/t1')?.status, 'doing')
    // Cold list row is NOT injected into prefetch LRU
    assert.equal(peekPrefetchedRecord('/tasks/t2'), null)
  })

  it('patchRecord atomically updates entity-store, prefetch, listCache, and invalidates db-client reads', async () => {
    const getFetchCalls = mockListFetch()
    const row = { id: 't1', title: 'Task 1', status: 'todo', priority: 'p1' }

    rememberPrefetchedRecord('/tasks/t1', row)
    rememberListCache(
      '/tasks',
      {
        items: [row],
        total: 1,
        stat: null,
        groupBy: 'status',
        groupBuckets: [{ key: 'todo', label: 'todo', rows: [row], total: 1 }],
      },
      'by-status',
    )
    rememberListCache('/tasks', { items: [row], total: 1, stat: null, groupBy: '' }, 'flat')
    rememberListCache(
      DATA_COLLECTION_PATH,
      { items: [{ id: 'tasks::t1', title: 'Task 1', tablePath: '/tasks', sourceId: 't1' }], total: 1, stat: null },
      'all',
    )

    // Warm db-client list & grouped-list read caches
    await listCollection({ path: '/tasks', limit: 20 })
    await listGroupedCollectionBatch({
      path: '/tasks',
      groups: [{ key: 'todo', filters: { status: 'todo' }, limit: 20, offset: 0 }],
    })
    assert.equal(getFetchCalls(), 2)

    // Optimistic patch with invalidateReads: false keeps db-client brief hold intact
    patchRecord('/tasks/t1', { title: 'Task 1 Optimistic' }, { invalidateReads: false })
    assert.equal(peekEntity('/tasks/t1')?.title, 'Task 1 Optimistic')
    assert.equal(peekPrefetchedRecord('/tasks/t1')?.title, 'Task 1 Optimistic')
    assert.equal(peekListCache('/tasks', 'flat')?.items[0]?.title, 'Task 1 Optimistic')
    await listCollection({ path: '/tasks', limit: 20 })
    assert.equal(getFetchCalls(), 2)

    // Confirmed patch updates all 4 layers in a single call, including group remapping & db-client invalidation
    let entityHits = 0
    const unsub = subscribeEntity('/tasks/t1', () => {
      entityHits += 1
    })
    patchRecord('/tasks/t1', { status: 'done' }, { groupBy: 'status' })
    unsub()

    assert.equal(entityHits, 1)
    assert.equal(peekEntity('/tasks/t1')?.status, 'done')
    assert.equal(peekPrefetchedRecord('/tasks/t1')?.status, 'done')
    assert.equal(peekListCache('/tasks', 'flat')?.items[0]?.status, 'done')
    assert.deepEqual(
      peekListCache('/tasks', 'by-status')?.groupBuckets?.map((b) => b.key),
      ['done'],
    )
    assert.equal(peekListCache(DATA_COLLECTION_PATH, 'all'), undefined)

    // db-client brief holds were invalidated so next reads hit the server
    await listCollection({ path: '/tasks', limit: 20 })
    await listGroupedCollectionBatch({
      path: '/tasks',
      groups: [{ key: 'todo', filters: { status: 'todo' }, limit: 20, offset: 0 }],
    })
    assert.equal(getFetchCalls(), 4)
  })

  it('patchRecord hydrates entity-store from listCache when cold and supports publish option', () => {
    const row = { id: 'p1', title: 'Page 1', emoji: '🔥' }
    rememberListCache('/pages', { items: [row], total: 1, stat: null }, 'all')
    rememberCrumbRecords('/pages', [{ id: 'p1', label: 'Page 1', emoji: '🔥' }], 'all')

    let receivedDetail: unknown = null
    const onEvent = (e: Event) => {
      receivedDetail = (e as CustomEvent).detail
    }
    window.addEventListener(LISTED_MUTATION_EVENT, onEvent)
    try {
      patchRecord('/pages/p1', { updatedAt: 999 }, { publish: true })
    } finally {
      window.removeEventListener(LISTED_MUTATION_EVENT, onEvent)
    }

    assert.equal(peekEntity('/pages/p1')?.title, 'Page 1')
    assert.equal(peekEntity('/pages/p1')?.updatedAt, 999)
    assert.equal(peekListCache('/pages', 'all')?.items[0]?.updatedAt, 999)
    assert.equal(peekCrumbRecord('/pages', 'p1')?.emoji, '🔥')
    assert.ok(receivedDetail)
  })

  it('removeRecords atomically deletes from entity-store, prefetch, listCache, and db-client reads', async () => {
    const getFetchCalls = mockListFetch()
    const t1 = { id: 't1', title: 'Task 1', status: 'todo' }
    const t2 = { id: 't2', title: 'Task 2', status: 'todo' }

    rememberPrefetchedRecord('/tasks/t1', t1)
    rememberPrefetchedContent('/tasks/t1', { value: 'Body 1', version: 2 })
    rememberPrefetchedRecord('/tasks/t2', t2)
    rememberListCache(
      '/tasks',
      {
        items: [t1, t2],
        total: 2,
        stat: null,
        groupBy: 'status',
        groupBuckets: [{ key: 'todo', label: 'todo', rows: [t1, t2], total: 2 }],
      },
      'all',
    )
    rememberListCache(DATA_COLLECTION_PATH, { items: [t1, t2], total: 2, stat: null }, 'all')
    rememberCrumbRecords('/tasks', [{ id: 't1', label: 'Task 1' }, { id: 't2', label: 'Task 2' }], 'all')

    await listCollection({ path: '/tasks', limit: 20 })
    assert.equal(getFetchCalls(), 1)

    let eventOp = ''
    const onEvent = (e: Event) => {
      eventOp = (e as CustomEvent<{ op: string }>).detail?.op ?? ''
    }
    window.addEventListener(LISTED_MUTATION_EVENT, onEvent)
    try {
      removeRecords('/tasks', ['t1'], { publish: true, viewId: 'all', total: 1 })
    } finally {
      window.removeEventListener(LISTED_MUTATION_EVENT, onEvent)
    }

    assert.equal(peekEntity('/tasks/t1'), undefined)
    assert.equal(peekEntity('/tasks/t2')?.title, 'Task 2')
    assert.equal(peekPrefetchedRecord('/tasks/t1'), null)
    assert.equal(peekPrefetchedContent('/tasks/t1'), null)
    assert.equal(peekPrefetchedRecord('/tasks/t2')?.title, 'Task 2')
    assert.equal(peekListCache('/tasks', 'all')?.total, 1)
    assert.deepEqual(
      peekListCache('/tasks', 'all')?.items.map((r) => r.id),
      ['t2'],
    )
    assert.equal(peekListCache('/tasks', 'all')?.groupBuckets?.[0]?.total, 1)
    assert.equal(peekListCache(DATA_COLLECTION_PATH, 'all'), undefined)
    assert.equal(peekCrumbRecord('/tasks', 't1'), undefined)
    assert.equal(eventOp, 'remove')

    // db-client read cache invalidated
    await listCollection({ path: '/tasks', limit: 20 })
    assert.equal(getFetchCalls(), 2)
  })

  it('applyRecordDelta updates entity-store, prefetch, listCache, and db-client idempotently', async () => {
    const getFetchCalls = mockListFetch()
    const row = { id: 't1', title: 'Alpha', status: 'todo' }

    rememberPrefetchedRecord('/tasks/t1', row)
    rememberPrefetchedContent('/tasks/t1', { value: 'Doc', version: 1 })
    rememberListCache('/tasks', { items: [row], total: 1, stat: null, groupBy: '' }, 'flat')
    rememberListCache(
      '/tasks',
      {
        items: [row],
        total: 1,
        stat: null,
        groupBy: 'status',
        groupBuckets: [{ key: 'todo', label: 'todo', rows: [row], total: 1 }],
      },
      'grouped',
    )
    await listCollection({ path: '/tasks', limit: 20 })
    assert.equal(getFetchCalls(), 1)

    // 1) Non-grouped field update
    const res1 = applyRecordDelta({
      op: 'update',
      collection: '/tasks',
      recordId: 't1',
      patch: { title: 'Alpha Renamed' },
    })
    assert.deepEqual(res1, { listUpdated: true, prefetchUpdated: true })
    assert.equal(peekEntity('/tasks/t1')?.title, 'Alpha Renamed')
    assert.equal(peekPrefetchedRecord('/tasks/t1')?.title, 'Alpha Renamed')
    assert.equal(peekListCache('/tasks', 'flat')?.items[0]?.title, 'Alpha Renamed')
    assert.equal(peekListCache('/tasks', 'grouped')?.groupBuckets?.[0]?.rows[0]?.title, 'Alpha Renamed')

    // db-client read cache was invalidated by delta
    await listCollection({ path: '/tasks', limit: 20 })
    assert.equal(getFetchCalls(), 2)

    // 2) Duplicate identical delta is strictly idempotent
    const dup = applyRecordDelta({
      op: 'update',
      collection: '/tasks',
      recordId: 't1',
      patch: { title: 'Alpha Renamed' },
    })
    assert.deepEqual(dup, { listUpdated: false, prefetchUpdated: false })

    // 3) Grouped field update invalidates grouped view while updating flat view, entity-store, and prefetch
    const resGroup = applyRecordDelta({
      op: 'update',
      collection: '/tasks',
      recordId: 't1',
      patch: { status: 'done' },
    })
    assert.deepEqual(resGroup, { listUpdated: true, prefetchUpdated: true })
    assert.equal(peekEntity('/tasks/t1')?.status, 'done')
    assert.equal(peekPrefetchedRecord('/tasks/t1')?.status, 'done')
    assert.equal(peekListCache('/tasks', 'flat')?.items[0]?.status, 'done')
    assert.equal(peekListCache('/tasks', 'grouped'), undefined)

    // 4) Delete delta clears all layers and is idempotent on replay
    const resDel = applyRecordDelta({ op: 'delete', collection: '/tasks', recordId: 't1' })
    assert.deepEqual(resDel, { listUpdated: true, prefetchUpdated: true })
    assert.equal(peekEntity('/tasks/t1'), undefined)
    assert.equal(peekPrefetchedRecord('/tasks/t1'), null)
    assert.equal(peekPrefetchedContent('/tasks/t1'), null)
    assert.equal(peekListCache('/tasks', 'flat')?.total, 0)

    const dupDel = applyRecordDelta({ op: 'delete', collection: '/tasks', recordId: 't1' })
    assert.deepEqual(dupDel, { listUpdated: false, prefetchUpdated: false })
    assert.equal(peekListCache('/tasks', 'flat')?.total, 0)
  })

  it('invalidateCollection coordinates entity-store, listCache, prefetch, and db-client (list + stat)', async () => {
    const getFetchCalls = mockListFetch()
    const task = { id: 't1', title: 'Task 1' }
    const page = { id: 'p1', title: 'Page 1' }

    rememberPrefetchedRecord('/tasks/t1', task)
    rememberPrefetchedContent('/tasks/t1', { value: 'Task body', version: 1 })
    rememberPrefetchedRecord('/pages/p1', page)
    rememberPrefetchedContent('/pages/p1', { value: 'Page body', version: 1 })
    rememberListCache('/tasks', { items: [task], total: 1, stat: null }, 'all')
    rememberListCache('/pages', { items: [page], total: 1, stat: null }, 'all')
    rememberListCache(DATA_COLLECTION_PATH, { items: [task, page], total: 2, stat: null }, 'all')
    seedStatCache('/tasks', { label: 'Tasks' })
    seedStatCache('/pages', { label: 'Pages' })
    await listCollection({ path: '/tasks', limit: 20 })
    assert.equal(getFetchCalls(), 1)

    // Scoped collection invalidation clears ONLY /tasks (+ derived /data) and db-client reads
    invalidateCollection('/tasks')

    assert.equal(peekEntity('/tasks/t1'), undefined)
    assert.equal(peekPrefetchedRecord('/tasks/t1'), null)
    assert.equal(peekPrefetchedContent('/tasks/t1'), null)
    assert.equal(peekListCache('/tasks', 'all'), undefined)
    assert.equal(peekListCache(DATA_COLLECTION_PATH, 'all'), undefined)
    assert.equal(peekStatCache('/tasks'), null)

    // Unrelated collection /pages stays warm
    assert.equal(peekEntity('/pages/p1')?.title, 'Page 1')
    assert.equal(peekPrefetchedRecord('/pages/p1')?.title, 'Page 1')
    assert.equal(peekPrefetchedContent('/pages/p1')?.value, 'Page body')
    assert.equal(peekListCache('/pages', 'all')?.total, 1)
    assert.deepEqual(peekStatCache('/pages'), { label: 'Pages' })

    // db-client list read hold was dropped
    await listCollection({ path: '/tasks', limit: 20 })
    assert.equal(getFetchCalls(), 2)

    // Global invalidation (no path) clears every collection across all 4 caches
    invalidateCollection()
    assert.equal(peekEntity('/pages/p1'), undefined)
    assert.equal(peekPrefetchedRecord('/pages/p1'), null)
    assert.equal(peekPrefetchedContent('/pages/p1'), null)
    assert.equal(peekListCache('/pages', 'all'), undefined)
    assert.equal(peekStatCache('/pages'), null)
  })

  it('getRecord checks entity-store first, falls back to prefetch, and re-hydrates entity-store', () => {
    assert.equal(getRecord('/pages/missing'), undefined)

    rememberPrefetchedRecord('/pages/p1', { id: 'p1', title: 'From Prefetch' })
    // Simulate entity-store eviction while prefetch remains warm
    clearEntityStore()
    assert.equal(peekEntity('/pages/p1'), undefined)

    const hit = getRecord('/pages/p1')
    assert.equal(hit?.title, 'From Prefetch')
    // Re-hydrated into SSOT entity-store
    assert.equal(peekEntity('/pages/p1')?.title, 'From Prefetch')

    // Entity-store takes precedence when present
    upsertRecords('/pages', [{ id: 'p1', title: 'Updated SSOT' }])
    assert.equal(RecordRepository.getRecord('/pages/p1')?.title, 'Updated SSOT')
  })
})
