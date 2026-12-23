import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { isAllocatedRecordId } from '@biu/type-file-system'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { openWorkspaceBiuForBase, workspaceShardPathForBase } from '@biu/host-drivers-local/sqlite-shards'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CommentsStore, MAX_COMMENTS_LIMIT } from './comments-store.ts'
import { commentsCollection } from './comments-collection.ts'

test('CommentsStore persists threads, replies, status updates, and cascades root delete via SqliteAsyncDriver', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-comments-'))
  try {
    const dbPath = join(dir, 'biu.sqlite')
    const driver = new SqliteAsyncDriver({ path: dbPath })
    const store = new CommentsStore().openSqlDriver(driver)
    const root = await store.createAsync({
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
    assert.equal(root.anchor && 'quote' in root.anchor ? root.anchor.quote : undefined, '按天分组')

    const reply = await store.createAsync({
      body: '好的，我来补上',
      targetPath: '/pages/p1',
      threadId: root.id,
      parentId: root.id,
      author: 'Bob',
    })
    assert.equal(reply.threadId, root.id)
    assert.equal(reply.parentId, root.id)

    await store.updateAsync(root.id, { status: 'resolved' })
    await driver.close()

    // Re-open from disk
    const driver2 = new SqliteAsyncDriver({ path: dbPath })
    const reloaded = new CommentsStore().openSqlDriver(driver2)
    assert.equal((await reloaded.listAsync('/pages/p1')).length, 2)
    assert.equal((await reloaded.getAsync(root.id))?.status, 'resolved')

    // Deleting root cascades to replies
    assert.equal(await reloaded.removeAsync(root.id), true)
    assert.equal((await reloaded.listAsync('/pages/p1')).length, 0)
    await driver2.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('commentsCollection hides from sidebar by default and filters by targetPath', async () => {
  const unmounted = new CommentsStore()
  await assert.rejects(() => unmounted.listAsync(), /CommentsStore requires an injected SqlDriverPort/)

  const store = new CommentsStore(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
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
  store.dispose()
})

test('CommentsStore and commentsCollection persist ui-element anchors and optional titles', async () => {
  const store = new CommentsStore(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const col = commentsCollection(store)
  const uiAnchor = {
    kind: 'ui-element' as const,
    route: '/agents/s-1?tab=chat',
    selector: '[data-testid="chrome-settings"]',
    testId: 'chrome-settings',
    tagName: 'button',
    textPreview: '设置',
    rect: { x: 10, y: 20, width: 180, height: 32, viewportW: 1440, viewportH: 900 },
    computedStyles: { fontSize: '14px', padding: '8px', display: 'flex' },
    screenshotUrl: '/api/db/file/ui-shot-1.png',
  }
  const [created] = await col.create!([
    {
      title: '侧栏按钮间距偏大',
      body: '建议将左右内边距从 8px 调整为 6px',
      targetPath: '/agents/s-1',
      status: 'open',
      anchor: JSON.stringify(uiAnchor),
    },
  ])
  assert.ok(created)
  assert.equal(created.title, '侧栏按钮间距偏大')
  assert.equal(created.targetPath, '/agents/s-1')
  assert.equal(created.status, 'open')
  const parsed = JSON.parse(String(created.anchor)) as typeof uiAnchor
  assert.equal(parsed.kind, 'ui-element')
  assert.equal(parsed.selector, '[data-testid="chrome-settings"]')
  assert.equal(parsed.screenshotUrl, '/api/db/file/ui-shot-1.png')
  assert.equal(parsed.computedStyles.fontSize, '14px')

  const updated = await col.update!(created.id, { status: 'resolved' })
  assert.equal(updated.status, 'resolved')
  assert.equal(updated.title, '侧栏按钮间距偏大')
  store.dispose()
})

test('CommentsStore SQLite driver supports CRUD, persistence, and target cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-comments-sql-'))
  try {
    const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
    const sqlStore = new CommentsStore().openSqlDriver(driver)

    const created = await sqlStore.createAsync({
      body: 'SQLite 批注',
      targetPath: '/pages/p2',
      anchor: { blockId: 'b1234567', quote: 'hello', prefix: '', suffix: '', offset: 0 },
      author: 'Alice',
    })
    const reply = await sqlStore.createAsync({
      body: '回复',
      targetPath: '/pages/p2',
      threadId: created.id,
      parentId: created.id,
    })
    assert.equal((await sqlStore.listAsync('/pages/p2')).length, 2)
    await sqlStore.updateAsync(created.id, { status: 'resolved' })
    assert.equal((await sqlStore.getAsync(created.id))?.status, 'resolved')

    // Re-open on same driver confirms durable persistence
    const reopened = new CommentsStore().openSqlDriver(driver)
    assert.equal((await reopened.listAsync('/pages/p2')).length, 2)
    assert.equal((await reopened.getAsync(reply.id))?.parentId, created.id)

    assert.equal(await reopened.removeByTargetAsync('/pages/p2'), 2)
    assert.equal((await reopened.listAsync('/pages/p2')).length, 0)
    await driver.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CommentsStore.dispose closes owned driver, and list/get/remove enforce pagination and workspaceId scoping', async () => {
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const store = new CommentsStore().openSqlDriver(driver, { ownsDriver: true })

  // Create comments across two workspaces on the same targetPath with deterministic order
  const wsAIds: string[] = []
  await runWithRequestWorkspace('ws-a', async () => {
    for (let i = 0; i < 5; i += 1) {
      const c = await store.createAsync({ id: `cmt_a_${i}`, body: `A-${i}`, targetPath: '/pages/shared' })
      wsAIds.push(c.id)
    }
  })
  const wsB = await runWithRequestWorkspace('ws-b', async () =>
    store.createAsync({ id: 'cmt_b_0', body: 'B-0', targetPath: '/pages/shared' }),
  )

  // Strict workspace isolation on list/get/update/removeByTarget
  await runWithRequestWorkspace('ws-a', async () => {
    const allA = await store.listAsync('/pages/shared')
    assert.equal(allA.length, 5)
    assert.equal(await store.getAsync(wsB.id), null)
    await assert.rejects(() => store.updateAsync(wsB.id, { status: 'resolved' }), /unknown comment/)
    const page1 = await store.listAsync('/pages/shared', { limit: 2, offset: 0 })
    const page2 = await store.listAsync('/pages/shared', { limit: 2, offset: 2 })
    const page3 = await store.listAsync('/pages/shared', { limit: 2, offset: 4 })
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

  await runWithRequestWorkspace('ws-b', async () => {
    assert.equal((await store.listAsync('/pages/shared')).length, 1)
    assert.equal(await store.getAsync(wsAIds[0]!), null)
    assert.equal(await store.removeByTargetAsync('/pages/shared'), 1)
    assert.equal((await store.listAsync('/pages/shared')).length, 0)
  })

  // Removing ws-b target comments must not touch ws-a
  assert.equal((await store.listAsync('/pages/shared', { workspaceId: 'ws-a' })).length, 5)

  store.dispose()
})

test('CommentsStore with SqliteAsyncDriver shares workspace shard with record_meta so soft-deleted comments vanish from listPage and legacy root rows migrate cleanly (#2823)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-comments-sharded-'))
  try {
    const basePath = join(dir, 'biu.sqlite')
    // Simulate pre-fix state: root biu.sqlite holds two comments for workspace "default",
    // while workspace shard already exists and holds soft-delete metadata for zombie_1.
    const legacyRoot = openAndMigrateBiu(basePath, { foreignKeys: false })
    const legacyDriver = new SqliteAsyncDriver({ db: legacyRoot, path: ':memory:', ownsDb: false })
    const legacyStore = new CommentsStore().openSqlDriver(legacyDriver)
    await runWithRequestWorkspace('default', async () => {
      await legacyStore.createAsync({ id: 'live_1', body: '正常批注', targetPath: '/pages/p1', author: 'Alice' })
      await legacyStore.createAsync({ id: 'zombie_1', body: '已删僵尸批注', targetPath: '/pages/p1', author: 'Alice' })
    })
    legacyStore.dispose()
    await legacyDriver.close()
    legacyRoot.close()

    const preShard = openWorkspaceBiuForBase(basePath, 'default', { foreignKeys: false })
    preShard
      .prepare(
        `INSERT INTO record_meta (collection, record_id, deleted_at) VALUES ('/comments', ?, ?)
         ON CONFLICT(collection, record_id) DO UPDATE SET deleted_at = excluded.deleted_at`,
      )
      .run('zombie_1', Date.now())
    preShard.close()

    const driver = new SqliteAsyncDriver({ path: basePath })
    const store = new CommentsStore().openSqlDriver(driver)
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
      const shardDriver = store.driverFor('default')
      await shardDriver.execute(
        `INSERT INTO record_meta (collection, record_id, deleted_at) VALUES ('/comments', ?, ?)
         ON CONFLICT(collection, record_id) DO UPDATE SET deleted_at = excluded.deleted_at`,
        ['live_1', Date.now()],
      )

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
    await runWithRequestWorkspace('ws-other', async () => {
      await store.createAsync({ id: 'other_1', body: '其他空间批注', targetPath: '/pages/p1' })
      assert.equal((await store.listAsync('/pages/p1')).length, 1)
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
    await driver.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
