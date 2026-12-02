/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'vitest'
import { removeStorageKey, writeStorageString } from '@biu/biu-ui/client-storage'
import { hydrateListCacheFromIdb, listCache, rememberListCache } from './browser-list-cache.ts'
import { clearEntityStore, peekEntity } from './entity-store.ts'
import {
  flushIdbMirrorWrites,
  idbClearWorkspace,
  setIdbMirrorAdapterForTest,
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
  }
  return { adapter, store, getBatchCount: () => batchCount }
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
