import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseService, selectTreeRootRows } from './index.ts'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import { openAndMigrateBiu, runWithAccount, runWithRequestWorkspace } from '@biu/host-plugin-loader/data-dir'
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
  const db = new DatabaseService(ctx)
  db.register(pagesFixture())
  const collab = new CollabStore(openAndMigrateBiu(join(dir, 'biu.sqlite')))

  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)

  const ada = collab.register('Ada', Date.now(), 'secret1', 'ada@example.com')
  const workspace = collab.createWorkspace(ada.id, 'Team')
  collab.setActive(ada.id, workspace.id)
  return { db, collab, ada, workspace }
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
    db.tags.markDeleted('/pages', 'del-parent')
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
    db.tags.restoreDeleted('/pages', 'del-parent')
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
