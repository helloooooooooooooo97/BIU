/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'vitest'
import { removeStorageKey, writeStorageString } from '@biu/web-client/client-storage'
import { hydrateListCacheFromIdb, listCache, rememberListCache } from './browser-list-cache.ts'
import { clearEntityStore, peekEntity } from './entity-store.ts'
import {
  flushIdbMirrorWrites,
  IDB_SWEEP_WRITE_INTERVAL,
  idbClearWorkspace,
  idbGet,
  idbPut,
  MAX_IDB_ENTRIES,
  setIdbMirrorAdapterForTest,
  sweepIdbMirrorCache,
  type IdbMirrorAdapter,
  type IdbMirrorRow,
} from './idb-cache.ts'
import {
  clearRecordPrefetchCache,
  hydrateContentFromIdb,
  hydrateRecordFromIdb,
  invalidatePrefetchedForFsdbChange,
  rememberPrefetchedContent,
  rememberPrefetchedRecord,
} from './record-prefetch.ts'

function createMemoryIdbAdapter() {
  const store = new Map<string, IdbMirrorRow>()
  let batchCount = 0
  let pruneCount = 0
  const adapter: IdbMirrorAdapter = {
    async get(fullKey) {
      return store.get(fullKey) ?? null
    },
    async applyBatch(ops) {
      batchCount += 1
      for (const item of ops) {
        if (item.op === 'put') store.set(item.row.fullKey, item.row)
        else store.delete(item.fullKey)
      }
    },
    async deleteByPrefix(workspaceId, kind, logicalPrefix) {
      const prefix = `${workspaceId}::${kind}::${logicalPrefix}`
      for (const key of [...store.keys()]) {
        if (key.startsWith(prefix)) store.delete(key)
      }
    },
    async clearWorkspace(workspaceId) {
      const prefix = `${workspaceId}::`
      for (const key of [...store.keys()]) {
        if (key.startsWith(prefix)) store.delete(key)
      }
    },
    async prune({ now, maxAgeMs, maxEntries }) {
      pruneCount += 1
      let deleted = 0
      const live: IdbMirrorRow[] = []
      for (const [key, row] of [...store.entries()]) {
        if (now - row.savedAt > maxAgeMs) {
          store.delete(key)
          deleted += 1
        } else {
          live.push(row)
        }
      }
      if (live.length > maxEntries) {
        live.sort((a, b) => a.savedAt - b.savedAt)
        const excess = live.length - maxEntries
        for (let i = 0; i < excess; i += 1) {
          store.delete(live[i]!.fullKey)
          deleted += 1
        }
      }
      return deleted
    },
  }
  return { adapter, store, getBatchCount: () => batchCount, getPruneCount: () => pruneCount }
}

beforeEach(() => {
  listCache.clear()
  clearEntityStore()
  clearRecordPrefetchCache()
  removeStorageKey('biu.workspaceId', 'session')
  removeStorageKey('biu.workspaceId', 'local')
})

afterEach(() => {
  setIdbMirrorAdapterForTest(null)
  removeStorageKey('biu.workspaceId', 'session')
  removeStorageKey('biu.workspaceId', 'local')
})

test('IndexedDB cold-start mirror hydrates list, record, and content after full memory clear', async () => {
  const mock = createMemoryIdbAdapter()
  setIdbMirrorAdapterForTest(mock.adapter)
  writeStorageString('biu.workspaceId', 'ws_alpha', { area: 'session' })

  rememberListCache(
    '/pages',
    {
      items: [{ id: 'p1', title: '架构文档', updatedAt: 100 }],
      total: 1,
      stat: { schema: { labelField: 'title', fields: { id: { type: 'string' }, title: { type: 'string' }, createdAt: { type: 'datetime' }, updatedAt: { type: 'datetime' } } } },
    },
    'all',
  )
  rememberPrefetchedRecord('/pages/p1', { id: 'p1', title: '架构文档', updatedAt: 100 })
  rememberPrefetchedContent('/pages/p1', { value: '# 正文内容', version: 7 })
  await flushIdbMirrorWrites()
  // All 3 writes coalesced into a SINGLE IndexedDB batch transaction
  assert.equal(mock.getBatchCount(), 1)

  // Simulate page reload / Electron cold start: wipe all memory caches
  listCache.clear()
  clearEntityStore()
  clearRecordPrefetchCache()

  const hydratedList = await hydrateListCacheFromIdb('/pages', 'all')
  assert.equal(hydratedList?.items[0]?.title, '架构文档')
  assert.equal(peekEntity('/pages/p1')?.title, '架构文档')

  clearEntityStore()
  const hydratedRec = await hydrateRecordFromIdb('/pages/p1')
  assert.equal(hydratedRec?.title, '架构文档')
  assert.equal(peekEntity('/pages/p1')?.title, '架构文档')

  const hydratedContent = await hydrateContentFromIdb('/pages/p1')
  assert.equal(hydratedContent?.value, '# 正文内容')
  assert.equal(hydratedContent?.version, 7)

  // Workspace isolation: ws_beta sees NOTHING from ws_alpha
  listCache.clear()
  clearRecordPrefetchCache()
  writeStorageString('biu.workspaceId', 'ws_beta', { area: 'session' })
  assert.equal(await hydrateListCacheFromIdb('/pages', 'all'), null)
  assert.equal(await hydrateRecordFromIdb('/pages/p1'), null)
  assert.equal(await hydrateContentFromIdb('/pages/p1'), null)

  // Switch back to ws_alpha and verify surgical fsdb:change invalidation
  writeStorageString('biu.workspaceId', 'ws_alpha', { area: 'session' })
  invalidatePrefetchedForFsdbChange({ scope: 'content', path: '/pages/p1' })
  await flushIdbMirrorWrites()
  assert.equal(await hydrateContentFromIdb('/pages/p1'), null)
  assert.equal((await hydrateRecordFromIdb('/pages/p1'))?.title, '架构文档')

  // Clear workspace removes all remaining ws_alpha entries
  idbClearWorkspace('ws_alpha')
  listCache.clear()
  clearRecordPrefetchCache()
  assert.equal(await hydrateRecordFromIdb('/pages/p1'), null)
})

test('idbGet fire-and-forget deletes expired records and sweep enforces TTL + max-entry cap', async () => {
  const mock = createMemoryIdbAdapter()
  setIdbMirrorAdapterForTest(mock.adapter)
  writeStorageString('biu.workspaceId', 'ws_evict', { area: 'session' })

  const now = Date.now()
  // Seed an expired record directly in the backing store
  const expiredKey = 'ws_evict::record::/pages/stale'
  mock.store.set(expiredKey, {
    fullKey: expiredKey,
    workspaceId: 'ws_evict',
    kind: 'record',
    logicalKey: '/pages/stale',
    payload: { id: 'stale' },
    savedAt: now - 10_000,
  })
  assert.equal(await idbGet('record', '/pages/stale', 1_000), null)
  await flushIdbMirrorWrites()
  assert.equal(mock.store.has(expiredKey), false, 'expired record should be deleted from IDB')

  // Seed entries exceeding a cap + one expired entry, then sweep
  mock.store.set('ws_evict::record::/pages/expired', {
    fullKey: 'ws_evict::record::/pages/expired',
    workspaceId: 'ws_evict',
    kind: 'record',
    logicalKey: '/pages/expired',
    payload: { id: 'expired' },
    savedAt: now - 100_000,
  })
  for (let i = 0; i < 5; i += 1) {
    const key = `ws_evict::record::/pages/r${i}`
    mock.store.set(key, {
      fullKey: key,
      workspaceId: 'ws_evict',
      kind: 'record',
      logicalKey: `/pages/r${i}`,
      payload: { id: `r${i}` },
      savedAt: now - (5 - i) * 100,
    })
  }
  const removed = await sweepIdbMirrorCache({ maxAgeMs: 50_000, maxEntries: 3 })
  assert.equal(removed, 3)
  assert.equal(mock.store.size, 3)
  assert.equal(mock.store.has('ws_evict::record::/pages/r0'), false)
  assert.equal(mock.store.has('ws_evict::record::/pages/r1'), false)
  assert.equal(mock.store.has('ws_evict::record::/pages/r2'), true)
  assert.equal(mock.store.has('ws_evict::record::/pages/r4'), true)

  // Opportunistic sweep triggers automatically after IDB_SWEEP_WRITE_INTERVAL puts
  const pruneBefore = mock.getPruneCount()
  assert.ok(MAX_IDB_ENTRIES >= 500)
  for (let i = 0; i < IDB_SWEEP_WRITE_INTERVAL; i += 1) {
    idbPut('record', `/pages/auto-${i}`, { id: `auto-${i}` })
  }
  await flushIdbMirrorWrites()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(mock.getPruneCount(), pruneBefore + 1)
})
