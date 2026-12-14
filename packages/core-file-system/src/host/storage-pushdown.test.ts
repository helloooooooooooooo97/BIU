import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it, vi } from 'vitest'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { TagStore } from './tags-store.ts'
import { shareInflight } from './db-query-helpers.ts'
import { trashCollection } from './trash-collection.ts'
import { NoticesStore } from '../../../core-notices/src/host/notices-store.ts'
import { noticesCollection } from '../../../core-notices/src/host/notices-collection.ts'
import { CommentsStore } from '../../../core-editor/src/host/comments-store.ts'
import { commentsCollection } from '../../../core-editor/src/host/comments-collection.ts'
import { queryAgentsListPageAsync, sessionsCollection } from '../../../host-sessions/src/host/sessions-collection.ts'
import { PagesStore } from '../../../core-page/src/host/store.ts'
import { PageBlocksIndex } from '../../../core-page/src/host/page-blocks-index.ts'
import { pageBlocksCollection } from '../../../core-page/src/host/page-blocks-collection.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('storage pushdown & batch overlay optimizations', () => {
  it('TagStore.withPrefetchedOverlays replaces 3N point queries with 2 batched IN queries', () => {
    const store = new TagStore().open(':memory:')
    store.upsert({ id: 'req', label: '需求', fields: [{ key: 'status', type: 'select' }] })
    const ids: string[] = []
    for (let i = 0; i < 40; i += 1) {
      const id = `p-${i}`
      ids.push(id)
      store.writeRecordTag('/pages', id, { tags: ['req'], values: { req: { status: i % 2 ? 'done' : 'open' } } }, `P${i}`)
      store.writeRecordMeta('/pages', id, { emoji: '📄', createdBy: { kind: 'user', accountId: 'u1', name: 'Ada' } })
    }

    const db = store.ensure()
    const prepareSpy = vi.spyOn(db, 'prepare')
    try {
      const pairs = ids.map((recordId) => ({ collection: '/pages', recordId }))
      const results = store.withPrefetchedOverlays(pairs, { tags: true, meta: true }, () =>
        ids.map((id) => ({
          tag: store.recordTag('/pages', id),
          meta1: store.recordMeta('/pages', id),
          meta2: store.recordMeta('/pages', id),
        })),
      )
      assert.equal(results.length, 40)
      assert.equal(results[0]?.tag?.values.req?.status, 'open')
      assert.equal(results[1]?.meta1?.emoji, '📄')
      // Only 2 batched SELECT ... IN (...) queries instead of 120 point queries
      assert.equal(prepareSpy.mock.calls.length, 2)
    } finally {
      prepareSpy.mockRestore()
    }
  })

  it('TagStore.observedFieldOptionsAsync reads from tag_attr_index without scanning tag_record_values', async () => {
    const store = new TagStore().open(':memory:')
    store.upsert({
      id: 'proj',
      label: '项目',
      fields: [
        { key: 'status', type: 'select' },
        { key: 'labels', type: 'multi-select' },
      ],
    })
    store.writeRecordTag('/pages', 'p1', { tags: ['proj'], values: { proj: { status: '进行中', labels: ['前端', '性能'] } } }, '1')
    store.writeRecordTag('/pages', 'p2', { tags: ['proj'], values: { proj: { status: '已完成', labels: ['性能', 'SQLite'] } } }, '2')
    store.writeRecordTag('/pages', 'p3', { tags: ['proj'], values: { proj: { status: '进行中', labels: ['性能'] } } }, '3')

    const prepareSpy = vi.spyOn(store.ensure(), 'prepare')
    try {
      const opts = await store.observedFieldOptionsAsync('proj')
      assert.deepEqual(opts.status, ['进行中', '已完成'])
      assert.deepEqual(opts.labels, ['性能', 'SQLite', '前端'])
      const sqls = prepareSpy.mock.calls.map(([sql]) => String(sql))
      assert.equal(sqls.some((s) => s.includes('tag_attr_index')), true)
      assert.equal(sqls.some((s) => s.includes('tag_record_values')), false)
    } finally {
      prepareSpy.mockRestore()
    }
  })

  it('trashCollection.get(id) performs O(1) point lookup without scanning listTrash()', async () => {
    const tags = new TagStore().open(':memory:')
    tags.markDeleted('/pages', 'p1', 123456)
    let listTrashCalls = 0
    const spec = trashCollection({
      listTrash: async () => {
        listTrashCalls += 1
        return { items: [] }
      },
      restore: async () => {},
      remove: async () => {},
      tags,
      collection: (path) =>
        path === '/pages'
          ? ({
              id: 'pages',
              path: '/pages',
              label: '页面',
              schema: { fields: {} },
              list: () => [],
              get: async (id: string) => (id === 'p1' ? { id: 'p1', title: '被删页面' } : null),
            })
          : undefined,
    })

    const hit = await spec.get('pages::p1')
    assert.ok(hit)
    assert.equal(hit.title, '被删页面')
    assert.equal(hit.deletedAt, 123456)
    assert.equal(await spec.get('pages::nonexistent'), null)
    assert.equal(listTrashCalls, 0, 'O(1) get(id) must never invoke listTrash()')
  })

  it('shareInflight coalesces concurrent calls in the same microtask without 2-tick setImmediate delay', async () => {
    const map = new Map<string, Promise<number>>()
    let runs = 0
    const [a, b, c] = await Promise.all([
      shareInflight(map, 'k', async () => {
        runs += 1
        return 42
      }),
      shareInflight(map, 'k', async () => {
        runs += 1
        return 99
      }),
      shareInflight(map, 'k', async () => {
        runs += 1
        return 100
      }),
    ])
    assert.equal(runs, 1)
    assert.deepEqual([a, b, c], [42, 42, 42])

    // 50 sequential single queries complete rapidly without 2-tick macrotask latency
    const t0 = performance.now()
    for (let i = 0; i < 50; i += 1) {
      await shareInflight(map, `seq-${i}`, async () => i)
    }
    const elapsedMs = performance.now() - t0
    assert.ok(elapsedMs < 100, `expected 50 single shareInflight calls < 100ms, took ${elapsedMs.toFixed(2)}ms`)
  })

  it('supports SQL listPage pushdown on /notices, /comments, /agents, and /editor-blocks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-col-pushdown-'))
    dirs.push(dir)
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const driver = new SqliteAsyncDriver({ db, path: ':memory:', ownsDb: false })
    try {
      // 1. /notices
      const noticesStore = new NoticesStore().attachSqlDriver(driver)
      await noticesStore.pushAsync({ kind: 'system', title: 'Alpha 通知', sourceKey: 'src-1' })
      const n2 = (await noticesStore.pushAsync({ kind: 'task', title: 'Beta 任务', sourceKey: 'src-2' }))!
      await noticesStore.updateAsync(n2.id, { read: true })
      const nSpec = noticesCollection(noticesStore)
      const unreadPage = await nSpec.listPage!({
        filter: { read: false },
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(unreadPage)
      assert.equal(unreadPage.total, 1)
      assert.equal(unreadPage.rows[0]?.title, 'Alpha 通知')

      // 2. /comments
      const commentsStore = new CommentsStore().openSqlDriver(driver)
      await commentsStore.createAsync({ body: '第一条批注', targetPath: '/pages/p1', status: 'open', author: 'Ada' })
      await commentsStore.createAsync({ body: '第二条批注', targetPath: '/pages/p1', status: 'resolved', author: 'Bob' })
      await commentsStore.createAsync({ body: '其它页批注', targetPath: '/pages/p2', status: 'open', author: 'Ada' })
      const cSpec = commentsCollection(commentsStore)
      const cPage = await cSpec.listPage!({
        filter: { targetPath: '/pages/p1', status: 'open' },
        sortField: 'createdAt',
        sortDir: 'asc',
        limit: 10,
        offset: 0,
      })
      assert.ok(cPage)
      assert.equal(cPage.total, 1)
      assert.equal(cPage.rows[0]?.body, '第一条批注')

      // 3. /agents SQL pushdown
      await driver.execRaw('ALTER TABLE agents ADD COLUMN last_message_at INTEGER NOT NULL DEFAULT 0')
      await driver.execRaw('ALTER TABLE agents ADD COLUMN first_event_at INTEGER NOT NULL DEFAULT 0')
      await driver.execute(
        `INSERT INTO agents (id, version, event_count, title, updated_at, config_json) VALUES (?, 1, ?, ?, ?, ?)`,
        ['ag-1', 12, '性能助手', 2000, JSON.stringify({ provider: 'openai', model: 'gpt-5' })],
      )
      await driver.execute(
        `INSERT INTO agents (id, version, event_count, title, updated_at, config_json) VALUES (?, 1, ?, ?, ?, ?)`,
        ['ag-2', 3, '写作助手', 1000, JSON.stringify({ provider: 'anthropic', model: 'claude' })],
      )
      const aPage = await queryAgentsListPageAsync(driver, {
        filter: { provider: 'openai' },
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(aPage)
      assert.equal(aPage.total, 1)
      assert.equal(aPage.rows[0]?.id, 'ag-1')

      const aSpec = sessionsCollection({
        listSummaries: async () => [],
        listPage: (q) => queryAgentsListPageAsync(driver, q),
        rename: async () => {},
        patchConfig: async () => {},
        delete: async () => true,
      })
      const aSpecPage = await aSpec.listPage!({
        q: '写作',
        sortField: 'eventCount',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(aSpecPage)
      assert.equal(aSpecPage.total, 1)
      assert.equal(aSpecPage.rows[0]?.id, 'ag-2')

      // 4. /editor-blocks SQL pushdown & SAVEPOINT nested tx safety
      const pageStore = new PagesStore(
        {
          resolve: (rel) => join(dir, rel),
          read: async () => '',
          write: async () => undefined,
          list: async () => [],
        },
        join(dir, 'assets'),
      )
      const blockIndex = new PageBlocksIndex(pageStore)
      const p1 = await pageStore.create({
        title: '组件测试页',
        notes:
          ':::editorBlock {kind=html plugin=page-html id=ab12cd34}\n<div>hello</div>\n:::\n\n:::editorBlock {kind=excalidraw plugin=page-excalidraw id=ef56ab78}\n{}\n:::\n',
      })
      await blockIndex.reindexPage(p1)
      const bSpec = pageBlocksCollection(pageStore, blockIndex)
      const bPage = await bSpec.listPage!({
        filter: { pageId: p1.id, blockKind: 'html' },
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(bPage)
      assert.equal(bPage.total, 1)
      assert.equal(bPage.rows[0]?.blockId, 'ab12cd34')
      assert.equal(bPage.rows[0]?.blockKind, 'html')
    } finally {
      await driver.close()
      db.close()
    }
  })
})
