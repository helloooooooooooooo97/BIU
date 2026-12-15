import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { dataCollection } from './data-collection.ts'
import { DatabaseService } from './index.ts'
import { SavedViewsStore, viewsCollection } from './saved-views.ts'
import { VIEWS_COLLECTION_PATH } from '../paths.ts'

test('notifyViewCatalog clears visibleCache so renamed views immediately appear in /views list', async () => {
  const ctx = new Context()
  const broadcasts: Array<{ type: string; payload: unknown }> = []
  ctx.provide('http', {
    broadcast: (type: string, payload: unknown) => {
      broadcasts.push({ type, payload })
    },
  } as never)

  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const db = new DatabaseService(ctx).setSqlDriver(driver, { ownsDriver: true })
  const savedViews = new SavedViewsStore().setSqlDriver(driver)
  db.savedViews = savedViews
  db.viewCatalog = savedViews
  db.register({
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: {
      labelField: 'title',
      fields: { title: { type: 'string', label: '标题' } },
    },
    list: async () => [],
    get: async () => null,
  })
  db.register(viewsCollection(savedViews, () => db.collectionsList().map((item) => db.publishCollection(item))))

  savedViews.applyPatch('/pages', {
    upsert: [{ id: 'v-shared', name: '旧名称', updatedAt: 1000 }],
  })

  // Prime db.visibleCache for /views
  const first = await db.list(VIEWS_COLLECTION_PATH)
  assert.equal(first.kind, 'collection')
  assert.equal(first.items.find((item) => item.viewId === 'v-shared')?.title, '旧名称')

  // Simulate POST /api/db/saved-views renaming the view and calling notifyViewCatalog
  savedViews.applyPatch('/pages', {
    upsert: [{ id: 'v-shared', name: '新名称', updatedAt: 2000 }],
  })
  db.notifyViewCatalog('/pages')

  const second = await db.list(VIEWS_COLLECTION_PATH)
  assert.equal(second.kind, 'collection')
  assert.equal(second.items.find((item) => item.viewId === 'v-shared')?.title, '新名称')
  assert.ok(broadcasts.some((b) => b.type === 'database'))
})

test('notifyTagCatalog clears visibleCache so tag catalog changes invalidate cached list rows', async () => {
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  let listCalls = 0
  db.register({
    id: 'notes',
    path: '/notes',
    label: '笔记',
    schema: { fields: { title: { type: 'string', label: '标题' } } },
    list: async () => {
      listCalls += 1
      return [{ id: 'n1', title: '笔记 1' }]
    },
    get: async () => ({ id: 'n1', title: '笔记 1' }),
  })

  await db.list('/notes')
  await db.list('/notes')
  assert.equal(listCalls, 1)

  db.notifyTagCatalog()
  await db.list('/notes')
  assert.equal(listCalls, 2)
})

test('SavedViewsStore.getCacheStats reports workspace shard capacity instead of false 100% bucket saturation and /data tag overview prunes untagged sources', async () => {
  const savedViews = new SavedViewsStore().setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  for (let i = 0; i < 36; i += 1) {
    savedViews.applyPatch(`/col-${i}`, {
      upsert: [{ id: 'all', name: `视图 ${i}`, updatedAt: 1000 + i }],
    })
  }
  const stats = savedViews.getCacheStats()
  assert.equal(stats.size, 1)
  assert.ok(stats.maxSize >= 64, `expected shard LRU maxSize >= 64, got ${stats.maxSize}`)
  assert.ok(stats.size / stats.maxSize < 0.05, 'single workspace with 36 view buckets must not report 100% cache saturation')

  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  db.register(dataCollection(() => db.collectionsList()))
  await db.tags.upsertAsync({ id: 'tag-10', label: '代码提交', fields: [] })
  let untaggedListPageCalls = 0
  const pageRow = { id: 'p1', title: '提交记录 1' }
  db.register({
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: {
      labelField: 'title',
      fields: { title: { type: 'string', label: '标题' }, tag: { type: 'tag', label: '标签' } },
    },
    records: { update: true },
    list: async () => [pageRow],
    get: async (id) => (id === 'p1' ? pageRow : null),
    update: async (_id, patch) => Object.assign(pageRow, patch),
  })
  db.register({
    id: 'other',
    path: '/other',
    label: '其他表',
    schema: {
      labelField: 'title',
      fields: { title: { type: 'string', label: '标题' }, tag: { type: 'tag', label: '标签' } },
    },
    list: async () => [],
    listPage: async () => {
      untaggedListPageCalls += 1
      return { rows: [], total: 0 }
    },
    get: async () => null,
  })
  await db.update('/pages/p1', { tag: { tags: ['tag-10'], values: {} } })

  const res = await db.list(
    '/data',
    {
      tag: 'tag-10',
      $tree: { id: 'empty-root', kind: 'group', combinator: 'and', children: [] },
    },
    { limit: 20, offset: 0 },
  )
  assert.equal(res.kind, 'collection')
  assert.equal(res.total, 1)
  assert.equal(res.items[0]?.title, '提交记录 1')
  assert.equal(untaggedListPageCalls, 0, 'untagged listPage collection must be pruned before querying')
})
