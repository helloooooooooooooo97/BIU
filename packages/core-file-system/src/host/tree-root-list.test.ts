import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseService, collectCascadeDescendants, selectTreeRootRows } from './index.ts'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CollabStore } from '@biu/host-account/store'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function pagesFixture(): CollectionSpec {
  const rows = new Map<string, DbRecord>()
  return {
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: {
      labelField: 'title',
      parentField: 'parentId',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        parentId: { type: 'ref', label: '父级', writable: true },
      },
    },
    records: { create: true, update: true, delete: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    create: (records) =>
      records.map((rec, i) => {
        const id = String(rec.id ?? `p_${rows.size + i + 1}`)
        const saved: DbRecord = {
          id,
          title: String(rec.title ?? ''),
          parentId: rec.parentId == null || rec.parentId === '' ? null : String(rec.parentId),
        }
        rows.set(id, saved)
        return saved
      }),
    update: (id, patch) => {
      const current = rows.get(id)
      if (!current) throw new Error(`unknown page: ${id}`)
      const next: DbRecord = { ...current, ...patch, id }
      rows.set(id, next)
      return next
    },
    remove: (query) => {
      const ids = query.ids ?? []
      for (const id of ids) rows.delete(id)
      return ids
    },
  }
}

async function setupEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-tree-root-'))
  dirs.push(dir)
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  db.register(pagesFixture())
  const collabPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(collabPath), path: collabPath, ownsDb: false, migrate: false }))

  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)

  const ada = await collab.registerAsync('Ada', Date.now(), 'secret1', 'ada@example.com')
  const bob = await collab.registerAsync('Bob', Date.now(), 'secret1', 'bob@example.com')
  const workspace = await collab.createWorkspaceAsync(ada.id, 'Team')
  await collab.addMemberByEmailAsync(ada.id, workspace.id, bob.email)
  await collab.setActiveAsync(ada.id, workspace.id)
  await collab.setActiveAsync(bob.id, workspace.id)
  return { db, collab, ada, bob, workspace }
}

test('selectTreeRootRows promotes orphans, cross-scope children, and cycle roots while keeping normal children nested', () => {
  const rows: DbRecord[] = [
    { id: 'root', title: '根', parentId: null },
    { id: 'child', title: '子', parentId: 'root' },
    { id: 'orphan', title: '孤儿', parentId: 'deleted-parent' },
    { id: 'cycA', title: '环A', parentId: 'cycB' },
    { id: 'cycB', title: '环B', parentId: 'cycA' },
  ]
  assert.deepEqual(
    selectTreeRootRows(rows, 'parentId').map((r) => r.id),
    ['root', 'orphan', 'cycA'],
  )
})

test('$treeRoot promotes children whose parent is soft-deleted or in another shareScope group', async () => {
  const { db, ada, workspace } = await setupEnv()
  const run = <T,>(fn: () => Promise<T>) =>
    runWithRequestWorkspace(workspace.id, () => runWithAccount(ada.id, fn))

  await run(async () => {
    await db.create(
      '/pages',
      [
        { id: 'ws-parent', title: '空间父页', parentId: '' },
        { id: 'del-parent', title: '待删父页', parentId: '' },
      ],
      { scope: 'workspace' },
    )
    await db.create(
      '/pages',
      [
        { id: 'ws-child', title: '空间子页', parentId: 'ws-parent' },
        { id: 'orphan-page', title: '父页已删的子页', parentId: 'del-parent' },
      ],
      { scope: 'workspace' },
    )
    await db.create(
      '/pages',
      [{ id: 'priv-child', title: '私人跨组子页', parentId: '' }],
      { scope: 'personal' },
    )
    // Link personal page under a workspace parent (cross-scope parent-child)
    await db.update('/pages/priv-child', { parentId: 'ws-parent' })

    // Soft-delete del-parent into trash while orphan-page still points to it
    await db.tags.markDeletedAsync('/pages', 'del-parent')
    db.bump('/pages')

    // Workspace tree roots: ws-parent (normal root) + orphan-page (parent in trash); ws-child stays nested under ws-parent
    const wsListed = await db.list('/pages', { $scope: 'workspace', $treeRoot: 'parentId' })
    assert.equal(wsListed.kind, 'collection')
    assert.deepEqual(
      wsListed.items.map((r) => r.id).sort(),
      ['orphan-page', 'ws-parent'],
    )

    // Personal tree roots: priv-child's parent is in workspace, so priv-child is promoted to root in personal!
    const privListed = await db.list('/pages', { $scope: 'personal', $treeRoot: 'parentId' })
    assert.equal(privListed.kind, 'collection')
    assert.deepEqual(
      privListed.items.map((r) => r.id),
      ['priv-child'],
    )

    // Restoring del-parent automatically re-nests orphan-page under del-parent
    await db.tags.restoreDeletedAsync('/pages', 'del-parent')
    db.bump('/pages')
    const wsAfterRestore = await db.list('/pages', { $scope: 'workspace', $treeRoot: 'parentId' })
    assert.equal(wsAfterRestore.kind, 'collection')
    assert.deepEqual(
      wsAfterRestore.items.map((r) => r.id).sort(),
      ['del-parent', 'ws-parent'],
    )

    // Search in tree mode still finds matching child pages even if parent does not match
    const searched = await db.list('/pages', { $scope: 'workspace', $treeRoot: 'parentId' }, { q: '空间子页' })
    assert.equal(searched.kind, 'collection')
    assert.deepEqual(
      searched.items.map((r) => r.id),
      ['ws-child'],
    )
  })
})

test('deleting a parent page cascades to all authorized descendants across soft-delete, restore, and purge', async () => {
  const { db, ada, bob, workspace } = await setupEnv()
  const asAda = <T,>(fn: () => Promise<T>) =>
    runWithRequestWorkspace(workspace.id, () => runWithAccount(ada.id, fn))
  const asBob = <T,>(fn: () => Promise<T>) =>
    runWithRequestWorkspace(workspace.id, () => runWithAccount(bob.id, fn))

  await asAda(async () => {
    await db.create(
      '/pages',
      [
        { id: 'root-a', title: '项目文档', parentId: '' },
        { id: 'other', title: '独立页面', parentId: '' },
      ],
      { scope: 'workspace' },
    )
    await db.create(
      '/pages',
      [
        { id: 'child-1', title: '子页 1', parentId: 'root-a' },
        { id: 'child-old', title: '早先已删子页', parentId: 'root-a' },
      ],
      { scope: 'workspace' },
    )
    await db.create(
      '/pages',
      [{ id: 'grand-1', title: '孙页 1', parentId: 'child-1' }],
      { scope: 'workspace' },
    )
  })

  // Bob creates a private page and attaches it under root-a; Ada must NOT be able to delete Bob's private page
  await asBob(async () => {
    await db.create('/pages', [{ id: 'bob-priv', title: 'Bob 私密子页', parentId: '' }], { scope: 'personal' })
    await db.update('/pages/bob-priv', { parentId: 'root-a' })
  })

  await asAda(async () => {
    // Delete child-old earlier with an older deletedAt timestamp
    await db.tags.markDeletedAsync('/pages', 'child-old', 1000)
    db.bump('/pages')

    // Soft-delete root-a: must cascade to child-1 and grand-1, leave other & bob-priv untouched
    const deleted = await db.remove('/pages', { ids: ['root-a'] })
    assert.deepEqual(deleted.ids.sort(), ['child-1', 'grand-1', 'root-a'])
    assert.equal(deleted.trash, true)

    const live = await db.list('/pages')
    assert.equal(live.kind, 'collection')
    assert.deepEqual(live.items.map((r) => r.id), ['other'])
  })

  // Scheme A: while root-a is soft-deleted in trash, Bob's surviving private child keeps parentId
  // so restoring root-a preserves the link, while still rendering as a top-level root in Bob's tree view.
  await asBob(async () => {
    const bobRead = await db.read('/pages/bob-priv')
    assert.equal(bobRead.kind, 'record')
    assert.equal(bobRead.value.parentId, 'root-a')
    const bobPages = await db.list('/pages', { $scope: 'personal', $treeRoot: 'parentId' })
    assert.equal(bobPages.kind, 'collection')
    assert.deepEqual(bobPages.items.map((r) => r.id), ['bob-priv'])
  })

  await asAda(async () => {
    // Restore root-a from trash: must restore root-a + child-1 + grand-1, but NOT child-old deleted earlier!
    const restored = await db.restore('/pages', { ids: ['root-a'] })
    assert.deepEqual(restored.ids.sort(), ['child-1', 'grand-1', 'root-a'])

    const liveAfterRestore = await db.list('/pages')
    assert.equal(liveAfterRestore.kind, 'collection')
    assert.deepEqual(
      liveAfterRestore.items.map((r) => r.id).sort(),
      ['child-1', 'grand-1', 'other', 'root-a'],
    )
    assert.equal(await db.tags.isDeletedAsync('/pages', 'child-old'), true)

    // Soft-delete again, then permanently purge root-a from trash: purges entire subtree including child-old
    await db.remove('/pages', { ids: ['root-a'] })
    const purged = await db.remove('/pages', { ids: ['root-a'], purge: true })
    assert.deepEqual(purged.ids.sort(), ['child-1', 'child-old', 'grand-1', 'root-a'])

    const trashAfterPurge = await db.listTrash()
    assert.deepEqual(trashAfterPurge.items.map((item) => item.id), [])
  })

  // After permanent purge of root-a, Bob's surviving private page is still alive AND detached (parentId & policy parent cleared)!
  await asBob(async () => {
    const bobRead = await db.read('/pages/bob-priv')
    assert.equal(bobRead.kind, 'record')
    assert.equal(bobRead.value.parentId ?? '', '')
    const bobPages = await db.list('/pages', { $scope: 'personal', $treeRoot: 'parentId' })
    assert.equal(bobPages.kind, 'collection')
    assert.deepEqual(bobPages.items.map((r) => r.id), ['bob-priv'])
  })
})

test('collectCascadeDescendants terminates cleanly on parent cycles', () => {
  const rows: DbRecord[] = [
    { id: 'a', parentId: 'b' },
    { id: 'b', parentId: 'a' },
    { id: 'c', parentId: 'b' },
  ]
  assert.deepEqual(
    collectCascadeDescendants(rows, ['a'], 'parentId').map((r) => r.id),
    ['b', 'c'],
  )
})
