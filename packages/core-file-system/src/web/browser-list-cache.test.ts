import assert from 'node:assert/strict'
import * as Comlink from 'comlink'
import { beforeEach, describe, it } from 'vitest'
import {
  SparseRowWindow,
  applyDeltaToListCache,
  arrayVersionToken,
  dropListCacheRecords,
  forgetListCache,
  invalidateListCacheForFsdbChange,
  listCache,
  patchListCacheRecords,
  peekBlockPage,
  peekListCache,
  publishDeletedRowsToTrash,
  publishListedMutation,
  recordsFingerprint,
  rememberBlockPage,
  rememberListCache,
  sameRecordsFast,
  upsertListCacheRecord,
} from './browser-list-cache.ts'
import { computeCachedColumnSummary, SUMMARY_WORKER_ROW_THRESHOLD } from './browser-table-paint.tsx'
import { setTableWorkerFactoryForTest } from './table-compute-worker-client.ts'
import { clearCrumbCache, peekRecord, rememberRecords } from './crumb-cache.ts'
import { DATA_COLLECTION_PATH, TRASH_COLLECTION_PATH } from './database-path.ts'
import {
  getPreviewTotal,
  invalidatePreviewTotals,
  invalidatePreviewTotalsForFsdbChange,
  rememberPreviewTotal,
} from './sidebar-preview.ts'

describe('browser-list-cache & crumb-cache consistency', () => {
  beforeEach(() => {
    listCache.clear()
    clearCrumbCache()
  })

  it('patchListCacheRecords remaps each view using its own groupBy without corrupting sibling views', () => {
    const row = { id: 't1', title: '任务 1', status: 'todo', priority: 'p1' }
    rememberListCache(
      '/tasks',
      {
        items: [row],
        total: 1,
        stat: null,
        groupBy: 'status',
        groupBuckets: [{ key: 'todo', label: 'todo', rows: [row], total: 1 }],
      },
      'view-status',
    )
    rememberListCache(
      '/tasks',
      {
        items: [row],
        total: 1,
        stat: null,
        groupBy: 'priority',
        groupBuckets: [{ key: 'p1', label: 'p1', rows: [row], total: 1 }],
      },
      'view-priority',
    )
    rememberListCache(
      DATA_COLLECTION_PATH,
      {
        items: [{ id: 'tasks::t1', title: '任务 1', tablePath: '/tasks', sourceId: 't1' }],
        total: 1,
        stat: null,
      },
      'all',
    )

    patchListCacheRecords(
      '/tasks',
      (item) => (item.id === 't1' ? { ...item, status: 'done' } : item),
      'status',
    )

    const statusSnap = peekListCache('/tasks', 'view-status')
    assert.deepEqual(
      statusSnap?.groupBuckets?.map((b) => b.key),
      ['done'],
    )

    const prioritySnap = peekListCache('/tasks', 'view-priority')
    assert.deepEqual(
      prioritySnap?.groupBuckets?.map((b) => b.key),
      ['p1'],
    )
    assert.equal(prioritySnap?.groupBuckets?.[0]?.rows[0]?.status, 'done')

    // Derived /data overview cache should be invalidated on source table mutation
    assert.equal(peekListCache(DATA_COLLECTION_PATH, 'all'), undefined)
  })

  it('upsertListCacheRecord does not fabricate a total=1 snapshot on cold cache (e.g. unvisited /trash)', () => {
    publishDeletedRowsToTrash('/tasks', [{ id: 't1', title: '已删任务', shareScope: '私人' }], '任务')
    assert.equal(peekListCache(TRASH_COLLECTION_PATH, 'all'), undefined)
  })

  it('upsertListCacheRecord updates target cached view and invalidates sibling views and /data overview', () => {
    const existing = { id: 't1', title: '旧任务' }
    rememberListCache('/tasks', { items: [existing], total: 1, stat: null, groupBy: '' }, 'v-active')
    rememberListCache('/tasks', { items: [existing], total: 1, stat: null, groupBy: '' }, 'v-sibling')
    rememberListCache(DATA_COLLECTION_PATH, { items: [existing], total: 1, stat: null }, 'all')

    upsertListCacheRecord('/tasks', { id: 't2', title: '新任务' }, '', 'v-active')

    const active = peekListCache('/tasks', 'v-active')
    assert.equal(active?.total, 2)
    assert.deepEqual(
      active?.items.map((r) => r.id),
      ['t2', 't1'],
    )
    assert.equal(peekListCache('/tasks', 'v-sibling'), undefined)
    assert.equal(peekListCache(DATA_COLLECTION_PATH, 'all'), undefined)
  })

  it('dropListCacheRecords and forgetListCache also invalidate /data overview cache', () => {
    const row = { id: 'p1', title: '页面 1' }
    rememberListCache('/pages', { items: [row], total: 1, stat: null }, 'all')
    rememberListCache(DATA_COLLECTION_PATH, { items: [row], total: 1, stat: null }, 'all')

    dropListCacheRecords('/pages', ['p1'])
    assert.equal(peekListCache('/pages', 'all')?.total, 0)
    assert.equal(peekListCache(DATA_COLLECTION_PATH, 'all'), undefined)

    rememberListCache('/pages', { items: [row], total: 1, stat: null }, 'all')
    rememberListCache(DATA_COLLECTION_PATH, { items: [row], total: 1, stat: null }, 'all')
    forgetListCache('/pages')
    assert.equal(peekListCache('/pages', 'all'), undefined)
    assert.equal(peekListCache(DATA_COLLECTION_PATH, 'all'), undefined)
  })

  it('invalidateListCacheForFsdbChange invalidates affected tables on records/tags WS updates', () => {
    const row = { id: 'r1', title: '记录 1' }
    rememberListCache('/pages', { items: [row], total: 1, stat: null }, 'all')
    rememberListCache('/tasks', { items: [row], total: 1, stat: null }, 'all')
    rememberListCache(DATA_COLLECTION_PATH, { items: [row], total: 1, stat: null }, 'all')

    invalidateListCacheForFsdbChange({ scope: 'records', path: '/pages/r1' })
    assert.equal(peekListCache('/pages', 'all'), undefined)
    assert.equal(peekListCache(DATA_COLLECTION_PATH, 'all'), undefined)
    assert.ok(peekListCache('/tasks', 'all'))

    invalidateListCacheForFsdbChange({ scope: 'tags' })
    assert.equal(peekListCache('/tasks', 'all'), undefined)

    rememberListCache('/tasks', { items: [row], total: 1, stat: null }, 'all')
    invalidateListCacheForFsdbChange({ scope: 'records' })
    assert.equal(peekListCache('/tasks', 'all'), undefined)
  })

  it('crumb-cache allows explicitly clearing emoji while partial patches without emoji keep previous emoji', () => {
    rememberRecords('/pages', [{ id: 'p1', label: '文档', emoji: '🔥' }], 'all')
    assert.equal(peekRecord('/pages', 'p1')?.emoji, '🔥')

    // Partial patch without emoji field preserves existing emoji
    publishListedMutation({ path: '/pages', op: 'patch', row: { id: 'p1', updatedAt: 123 } })
    assert.equal(peekRecord('/pages', 'p1')?.emoji, '🔥')

    // Explicit emoji clear resets cached emoji to empty string
    publishListedMutation({ path: '/pages', op: 'patch', row: { id: 'p1', emoji: '' } })
    assert.equal(peekRecord('/pages', 'p1')?.emoji, '')
  })

  it('invalidatePreviewTotalsForFsdbChange clears affected table and /data overview totals', () => {
    invalidatePreviewTotals()
    rememberPreviewTotal('/pages\0all\0title\0asc\0\0{}\0', 12)
    rememberPreviewTotal('/tasks\0all\0title\0asc\0\0{}\0', 7)
    rememberPreviewTotal(`${DATA_COLLECTION_PATH}\0all\0title\0asc\0\0{}\0`, 19)

    invalidatePreviewTotalsForFsdbChange({ scope: 'records', path: '/pages/p1' })
    assert.equal(getPreviewTotal('/pages\0all\0title\0asc\0\0{}\0'), undefined)
    assert.equal(getPreviewTotal(`${DATA_COLLECTION_PATH}\0all\0title\0asc\0\0{}\0`), undefined)
    assert.equal(getPreviewTotal('/tasks\0all\0title\0asc\0\0{}\0'), 7)

    invalidatePreviewTotalsForFsdbChange({ scope: 'tags' })
    assert.equal(getPreviewTotal('/tasks\0all\0title\0asc\0\0{}\0'), undefined)
  })

  it('recordsFingerprint detects field and nested tag changes without full JSON allocation', () => {
    const base = [
      {
        id: 'p1',
        title: '任务 A',
        running: false,
        updatedAt: 1700000000000,
        tag: { tags: ['t1'], values: { t1: { status: 'open', score: 3.5 } } },
      },
      {
        id: 'p2',
        title: '任务 B',
        running: true,
        updatedAt: 1700000000001,
        dependsOn: ['p1'],
      },
    ]
    const fp0 = recordsFingerprint(base)
    assert.equal(fp0, recordsFingerprint(structuredClone(base)))
    assert.ok(fp0.length < 40, `expected compact fingerprint, got len=${fp0.length}`)

    const toggled = structuredClone(base)
    toggled[0]!.running = true
    assert.notEqual(recordsFingerprint(toggled), fp0)

    const retagged = structuredClone(base)
    ;(retagged[0]!.tag as { values: { t1: { status: string } } }).values.t1.status = 'done'
    assert.notEqual(recordsFingerprint(retagged), fp0)

    assert.notEqual(recordsFingerprint([base[1]!, base[0]!]), fp0)
    assert.equal(recordsFingerprint([]), '0')
  })

  it('arrayVersionToken and sameRecordsFast provide O(1) versioning and early-exit equality', () => {
    const a = [{ id: '1', title: 'A', updatedAt: 10 }]
    const b = [{ id: '1', title: 'A', updatedAt: 10 }]
    const c = [{ id: '1', title: 'B', updatedAt: 11 }]
    assert.equal(arrayVersionToken(a), arrayVersionToken(a))
    assert.notEqual(arrayVersionToken(a), arrayVersionToken(b))
    assert.equal(sameRecordsFast(a, a), true)
    assert.equal(sameRecordsFast(a, b), true)
    assert.equal(sameRecordsFast(a, c), false)
    assert.equal(sameRecordsFast(a, []), false)
  })

  it('SparseRowWindow manages bounded 100k-row blocks with adjacent prefetch and delta patching', () => {
    const win = new SparseRowWindow({ blockSize: 100, maxBlocks: 8 })
    win.setTotal(100_000)

    // Visible rows 200..220 need block 2 plus adjacent prefetch blocks 1 and 3
    assert.deepEqual(win.missingBlocksForRange(200, 220, 1), [1, 2, 3])
    win.setBlock(
      2,
      Array.from({ length: 100 }, (_, i) => ({ id: `r-${200 + i}`, title: `Row ${200 + i}` })),
    )
    assert.equal(win.getRow(205)?.id, 'r-205')
    assert.equal(win.getRow(50), undefined)
    assert.deepEqual(win.missingBlocksForRange(200, 220, 1), [1, 3])

    // Apply delta in place inside loaded block
    assert.equal(
      win.applyDelta({ op: 'update', collection: '/pages', recordId: 'r-205', patch: { title: 'Updated 205' } }),
      true,
    )
    assert.equal(win.getRow(205)?.title, 'Updated 205')

    // Bounded block page cache also patches on delta
    rememberBlockPage('/pages', 'id-1', 1, 100, {
      items: [{ id: 'p-100', title: 'Old' }],
      total: 500,
    })
    assert.equal(peekBlockPage('id-1', 1, 100)?.items[0]?.title, 'Old')
    applyDeltaToListCache({ op: 'update', collection: '/pages', recordId: 'p-100', patch: { title: 'New' } })
    assert.equal(peekBlockPage('id-1', 1, 100)?.items[0]?.title, 'New')
  })

  it('computeCachedColumnSummary offloads >500-row aggregations to table-compute worker without blocking main thread', async () => {
    let workerDispatches = 0
    setTableWorkerFactoryForTest(() => {
      const channel = new MessageChannel()
      Comlink.expose(
        {
          queryStatic() {
            return { items: [], total: 0 }
          },
          listGroups() {
            return []
          },
          columnSummaries() {
            workerDispatches += 1
            return { points: { op: 'sum', label: '求和', value: '12345' } }
          },
        },
        channel.port1,
      )
      channel.port1.start()
      channel.port2.start()
      return {
        postMessage: (msg, transfer) => channel.port2.postMessage(msg, transfer ?? []),
        addEventListener: (type, listener, options) => channel.port2.addEventListener(type, listener, options),
        removeEventListener: (type, listener, options) => channel.port2.removeEventListener(type, listener, options),
        terminate: () => {
          channel.port1.close()
          channel.port2.close()
        },
      }
    })
    try {
      const bigRows = Array.from({ length: SUMMARY_WORKER_ROW_THRESHOLD + 50 }, (_, i) => ({
        id: `r-${i}`,
        points: i + 1,
      }))
      // First synchronous call returns null immediately and schedules worker
      const initial = computeCachedColumnSummary(bigRows, 'v1', 'points', { type: 'number' }, 'sum')
      assert.equal(initial, null)
      // Wait for dynamic import + worker microtask
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(workerDispatches, 1)
      // Second call returns cached worker result synchronously
      const resolved = computeCachedColumnSummary(bigRows, 'v1', 'points', { type: 'number' }, 'sum')
      assert.equal(resolved?.value, '12345')
    } finally {
      setTableWorkerFactoryForTest(null)
    }
  })
})
