import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { isAllocatedRecordId } from '@biu/type-file-system'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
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
