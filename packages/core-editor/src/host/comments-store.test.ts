import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { isAllocatedRecordId } from '@biu/type-file-system'
import { openAndMigrateBiu } from '@biu/host-plugin-loader/data-dir'
import { CommentsStore } from './comments-store.ts'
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
