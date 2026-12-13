import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { isAllocatedRecordId } from '@biu/type-file-system'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
import { openWorkspaceBiuForBase, workspaceShardPathForBase } from '@biu/host-storage/shards'
import { runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CommentsStore, MAX_COMMENTS_LIMIT } from './comments-store.ts'
import { commentsCollection } from './comments-collection.ts'

test('CommentsStore persists threads, replies, status updates, and cascades root delete', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-comments-'))
  try {
    const file = join(dir, 'comments.json')
    const store = new CommentsStore().open(file)
    const root = store.create({
      body: '这里需要补充边界说明',
      targetPath: '/pages/p1',
      anchor: {
        blockId: 'blk12345',
        quote: '按天分组',
        originalQuote: '按天分组',
        prefix: '支持',
        suffix: '和按月分组',
        offset: 2,
      },
      author: 'Alice',
    })
    assert.equal(isAllocatedRecordId(root.id), true)
    assert.equal(root.threadId, root.id)
    assert.equal(root.status, 'open')
    assert.equal(root.anchor?.quote, '按天分组')

    const reply = store.create({
      body: '好的，我来补上',
      targetPath: '/pages/p1',
      threadId: root.id,
      parentId: root.id,
      author: 'Bob',
    })
    assert.equal(reply.threadId, root.id)
    assert.equal(reply.parentId, root.id)

    store.update(root.id, { status: 'resolved' })

    // Re-open from disk
    const reloaded = new CommentsStore().open(file)
    assert.equal(reloaded.list('/pages/p1').length, 2)
    assert.equal(reloaded.get(root.id)?.status, 'resolved')

    // Deleting root cascades to replies
    assert.equal(reloaded.remove(root.id), true)
    assert.equal(reloaded.list('/pages/p1').length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('commentsCollection hides from sidebar by default and filters by targetPath', async () => {
  const store = new CommentsStore()
  const col = commentsCollection(store)
  assert.equal(col.view?.sidebar, false)
  const created = await col.create!([
    { body: '批注 A', targetPath: '/pages/a', anchor: JSON.stringify({ blockId: 'b1', quote: 'A', prefix: '', suffix: '', offset: 0 }) },
    { body: '批注 B', targetPath: '/pages/b' },
  ])
  assert.equal(created.length, 2)
  const listA = await col.list!({ filter: { targetPath: '/pages/a' } })
  assert.equal(listA.length, 1)
  assert.equal(listA[0]!.body, '批注 A')
})

test('CommentsStore SQLite mode migrates legacy JSON atomically and supports CRUD + target cleanup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-comments-sql-'))
  try {
    const legacy = join(dir, 'editor-comments.json')
    const legacyStore = new CommentsStore().open(legacy)
    const migratedRoot = legacyStore.create({
      body: '旧批注',
      targetPath: '/pages/legacy',
      author: 'LegacyUser',
    })

    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const sqlStore = new CommentsStore().openSqlite(db, legacy)
    assert.equal(sqlStore.list('/pages/legacy').length, 1)
    assert.equal(sqlStore.get(migratedRoot.id)?.body, '旧批注')

    const created = sqlStore.create({
      body: 'SQLite 批注',
      targetPath: '/pages/p2',
      anchor: { blockId: 'b1234567', quote: 'hello', prefix: '', suffix: '', offset: 0 },
      author: 'Alice',
    })
    const reply = sqlStore.create({
      body: '回复',
      targetPath: '/pages/p2',
      threadId: created.id,
      parentId: created.id,
    })
    assert.equal(sqlStore.list('/pages/p2').length, 2)
    sqlStore.update(created.id, { status: 'resolved' })
    assert.equal(sqlStore.get(created.id)?.status, 'resolved')

    // Re-open on same db confirms durable persistence
    const reopened = new CommentsStore().openSqlite(db)
    assert.equal(reopened.list('/pages/p2').length, 2)
    assert.equal(reopened.get(reply.id)?.parentId, created.id)

    assert.equal(reopened.removeByTarget('/pages/p2'), 2)
    assert.equal(reopened.list('/pages/p2').length, 0)
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CommentsStore.dispose closes owned SQLite handle, and list/get/remove enforce pagination and workspaceId scoping', async () => {
  const { createRequire } = await import('node:module')
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  const store = new CommentsStore().openSqlite(db)

  // Create comments across two workspaces on the same targetPath with deterministic order
  const wsAIds: string[] = []
  runWithRequestWorkspace('ws-a', () => {
    for (let i = 0; i < 5; i += 1) {
      const c = store.create({ id: `cmt_a_${i}`, body: `A-${i}`, targetPath: '/pages/shared' })
      wsAIds.push(c.id)
    }
  })
  const wsB = runWithRequestWorkspace('ws-b', () =>
    store.create({ id: 'cmt_b_0', body: 'B-0', targetPath: '/pages/shared' }),
  )

  // Strict workspace isolation on list/get/update/removeByTarget
  runWithRequestWorkspace('ws-a', () => {
    const allA = store.list('/pages/shared')
    assert.equal(allA.length, 5)
    assert.equal(store.get(wsB.id), null)
    assert.throws(() => store.update(wsB.id, { status: 'resolved' }), /unknown comment/)
    // Bounded pagination slices match full ordered result
    const page1 = store.list('/pages/shared', { limit: 2, offset: 0 })
    const page2 = store.list('/pages/shared', { limit: 2, offset: 2 })
    const page3 = store.list('/pages/shared', { limit: 2, offset: 4 })
    assert.deepEqual(
      page1.map((r) => r.id),
      allA.slice(0, 2).map((r) => r.id),
    )
    assert.deepEqual(
      page2.map((r) => r.id),
      allA.slice(2, 4).map((r) => r.id),
    )
    assert.deepEqual(
      page3.map((r) => r.id),
      allA.slice(4, 6).map((r) => r.id),
    )
    assert.ok(MAX_COMMENTS_LIMIT >= 500)
  })

  runWithRequestWorkspace('ws-b', () => {
    assert.equal(store.list('/pages/shared').length, 1)
    assert.equal(store.get(wsAIds[0]!), null)
    assert.equal(store.removeByTarget('/pages/shared'), 1)
    assert.equal(store.list('/pages/shared').length, 0)
  })

  // Removing ws-b target comments must not touch ws-a
  assert.equal(store.list('/pages/shared', { workspaceId: 'ws-a' }).length, 5)

  // dispose() closes the raw SQLite handle so it never leaks
  store.dispose()
  assert.throws(() => db.prepare('SELECT 1').get())
})

test('CommentsStore.openShardedSqlite shares workspace shard with record_meta so soft-deleted comments vanish from listPage and legacy root rows migrate cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-comments-sharded-'))
  try {
    const basePath = join(dir, 'biu.sqlite')
    // Simulate pre-fix state: root biu.sqlite holds two comments for workspace "default",
    // while workspace shard already exists and holds soft-delete metadata for zombie_1.
    const legacyRoot = openAndMigrateBiu(basePath, { foreignKeys: false })
    const legacyStore = new CommentsStore().openSqlite(legacyRoot, undefined, { closeOnDispose: false })
    runWithRequestWorkspace('default', () => {
      legacyStore.create({ id: 'live_1', body: '正常批注', targetPath: '/pages/p1', author: 'Alice' })
      legacyStore.create({ id: 'zombie_1', body: '已删僵尸批注', targetPath: '/pages/p1', author: 'Alice' })
    })
    legacyStore.dispose()
    legacyRoot.close()

    const preShard = openWorkspaceBiuForBase(basePath, 'default', { foreignKeys: false })
    preShard
      .prepare(
        `INSERT INTO record_meta (collection, record_id, deleted_at) VALUES ('/comments', ?, ?)
         ON CONFLICT(collection, record_id) DO UPDATE SET deleted_at = excluded.deleted_at`,
      )
      .run('zombie_1', Date.now())
    preShard.close()

    const store = new CommentsStore().openShardedSqlite(basePath)
    const col = commentsCollection(store)

    // 1. On first workspace access, root rows catch-up migrate into the shard;
    //    zombie_1 is immediately excluded by shard record_meta.deleted_at, while live_1 stays visible.
    await runWithRequestWorkspace('default', async () => {
      const livePage = await col.listPage!({
        filter: { targetPath: '/pages/p1' },
        trash: false,
        sortField: 'createdAt',
        sortDir: 'asc',
        limit: 50,
        offset: 0,
      })
      assert.ok(livePage)
      assert.equal(livePage.total, 1)
      assert.deepEqual(
        livePage.rows.map((r) => r.id),
        ['live_1'],
      )

      const trashPage = await col.listPage!({
        filter: { targetPath: '/pages/p1' },
        trash: true,
        sortField: 'createdAt',
        sortDir: 'asc',
        limit: 50,
        offset: 0,
      })
      assert.ok(trashPage)
      assert.equal(trashPage.total, 1)
      assert.deepEqual(
        trashPage.rows.map((r) => r.id),
        ['zombie_1'],
      )

      // 2. Soft-deleting live_1 in the workspace shard immediately hides it from listPage pushdown
      const shardDb = store.sqliteForWorkspace('default')!
      shardDb
        .prepare(
          `INSERT INTO record_meta (collection, record_id, deleted_at) VALUES ('/comments', ?, ?)
           ON CONFLICT(collection, record_id) DO UPDATE SET deleted_at = excluded.deleted_at`,
        )
        .run('live_1', Date.now())

      const afterDelete = await col.listPage!({
        filter: { targetPath: '/pages/p1' },
        trash: false,
        sortField: 'createdAt',
        sortDir: 'asc',
        limit: 50,
        offset: 0,
      })
      assert.ok(afterDelete)
      assert.equal(afterDelete.total, 0)
      assert.deepEqual(afterDelete.rows, [])
    })

    // 3. Separate workspace writes to its own shard file without leaking into default
    runWithRequestWorkspace('ws-other', () => {
      store.create({ id: 'other_1', body: '其他空间批注', targetPath: '/pages/p1' })
      assert.equal(store.list('/pages/p1').length, 1)
    })
    assert.equal(existsSync(workspaceShardPathForBase(basePath, 'default')), true)
    assert.equal(existsSync(workspaceShardPathForBase(basePath, 'ws-other')), true)

    // Root DB no longer holds migrated default workspace rows
    const checkRoot = openAndMigrateBiu(basePath, { foreignKeys: false })
    const remainingRoot = checkRoot
      .prepare(`SELECT COUNT(*) AS cnt FROM editor_comments WHERE workspace_id = 'default'`)
      .get() as { cnt: number }
    assert.equal(remainingRoot.cnt, 0)
    checkRoot.close()

    store.closeWorkspace('ws-other')
    store.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
