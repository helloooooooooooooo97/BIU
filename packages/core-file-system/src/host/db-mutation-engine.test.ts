import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { REQUIRED_RECORD_FIELDS, attachRecordWarnings } from '@biu/type-file-system'
import {
  deleteEditorContentAsync,
  mutateEditorBlockAsync,
  patchEditorBlockAsync,
  readEditorContentAsync,
  writeEditorContentAsync,
} from '@biu/host-storage/editor-content'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CollabStore } from '@biu/host-account/store'
import { DatabaseService } from './index.ts'

const dirs: string[] = []
const collabs: CollabStore[] = []
afterEach(async () => {
  for (const collab of collabs.splice(0)) {
    await collab.flushLastSeenUpdatesAsync().catch(() => undefined)
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function pagesSpec(
  rows = new Map<string, DbRecord>(),
  hooks?: {
    onCreate?: (records: Array<Record<string, unknown>>) => Promise<void> | void
    onUpdate?: (id: string, patch: Record<string, unknown>) => Promise<void> | void
  },
): CollectionSpec {
  return {
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: {
      labelField: 'title',
      parentField: 'parentId',
      contentField: 'notes',
      contentBackend: 'editorContent',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        parentId: { type: 'ref', label: '父级', writable: true },
        notes: { type: 'file', label: '正文', writable: true },
      },
    },
    records: { create: true, update: true, delete: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    create: async (records) => {
      await hooks?.onCreate?.(records)
      return records.map((rec, i) => {
        const id = String(rec.id ?? `p_${rows.size + i + 1}`)
        const saved: DbRecord = {
          id,
          title: String(rec.title ?? ''),
          parentId: rec.parentId == null || rec.parentId === '' ? null : String(rec.parentId),
        }
        rows.set(id, saved)
        return saved
      })
    },
    update: async (id, patch) => {
      await hooks?.onUpdate?.(id, patch)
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

function sqlBackedPagesSpec(driver: SqlDriverPort): CollectionSpec {
  return {
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: {
      labelField: 'title',
      parentField: 'parentId',
      contentField: 'notes',
      contentBackend: 'editorContent',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        parentId: { type: 'ref', label: '父级', writable: true },
        notes: { type: 'file', label: '正文', writable: true },
      },
    },
    records: { create: true, update: true, delete: true },
    list: async (query) => {
      const ids = query?.ids?.filter(Boolean) ?? []
      const rows = ids.length
        ? await driver.query<{ id: string; title: string; parent_id: string | null }>(
            `SELECT id, title, parent_id FROM pages WHERE id IN (${ids.map(() => '?').join(',')})`,
            ids,
          )
        : await driver.query<{ id: string; title: string; parent_id: string | null }>(
            'SELECT id, title, parent_id FROM pages',
          )
      return rows.map((r) => ({ id: r.id, title: r.title, parentId: r.parent_id ?? null }))
    },
    get: async (id) => {
      const r = await driver.queryOne<{ id: string; title: string; parent_id: string | null }>(
        'SELECT id, title, parent_id FROM pages WHERE id = ?',
        [id],
      )
      return r ? { id: r.id, title: r.title, parentId: r.parent_id ?? null } : null
    },
    create: async (records) => {
      const out: DbRecord[] = []
      for (let i = 0; i < records.length; i += 1) {
        const rec = records[i]!
        const id = String(rec.id ?? `sql_p_${i + 1}`)
        const title = String(rec.title ?? '')
        const parentId = rec.parentId == null || rec.parentId === '' ? null : String(rec.parentId)
        const now = Date.now()
        await driver.execute(
          'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [id, title, parentId, '[]', '', now, now],
        )
        out.push({ id, title, parentId })
      }
      return out
    },
    update: async (id, patch) => {
      const cur = await driver.queryOne<{ id: string; title: string; parent_id: string | null }>(
        'SELECT id, title, parent_id FROM pages WHERE id = ?',
        [id],
      )
      if (!cur) throw new Error(`unknown page: ${id}`)
      const nextTitle = patch.title !== undefined ? String(patch.title) : cur.title
      const nextParent =
        patch.parentId !== undefined ? (patch.parentId === '' || patch.parentId == null ? null : String(patch.parentId)) : cur.parent_id
      await driver.execute('UPDATE pages SET title = ?, parent_id = ?, updated_at = ? WHERE id = ?', [
        nextTitle,
        nextParent,
        Date.now(),
        id,
      ])
      return { id, title: nextTitle, parentId: nextParent }
    },
    remove: async (query) => {
      const ids = query.ids ?? []
      for (const id of ids) await driver.execute('DELETE FROM pages WHERE id = ?', [id])
      return ids
    },
  }
}

async function setupRbacEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-mut-rbac-'))
  dirs.push(dir)
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const rows = new Map<string, DbRecord>()
  db.register(pagesSpec(rows))
  const collabPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(collabPath), path: collabPath, ownsDb: false, migrate: false }))
  collabs.push(collab)

  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)

  const alice = await collab.registerAsync('Alice', Date.now(), 'secret1', 'alice@example.com')
  const bob = await collab.registerAsync('Bob', Date.now(), 'secret1', 'bob@example.com')
  const workspace = await collab.createWorkspaceAsync(alice.id, 'Team')
  await collab.addMemberByEmailAsync(alice.id, workspace.id, bob.email)
  await collab.setActiveAsync(alice.id, workspace.id)
  await collab.setActiveAsync(bob.id, workspace.id)
  return { ctx, db, collab, alice, bob, workspace, rows }
}

test('A5-create: rejects creating a child record under a private parent without resource:create-child permission (no existence oracle)', async () => {
  const { ctx, db, collab, alice, bob, workspace, rows } = await setupRbacEnv()
  try {
    const asAlice = <T>(fn: () => Promise<T>) => runWithAccount(alice.id, () => runWithRequestWorkspace(workspace.id, fn))
    const asBob = <T>(fn: () => Promise<T>) => runWithAccount(bob.id, () => runWithRequestWorkspace(workspace.id, fn))

    await asAlice(async () => {
      await db.create('/pages', [{ id: 'p_secret', title: 'Alice Private' }], { scope: 'personal' })
      await db.create('/pages', [{ id: 'p_shared', title: 'Shared Folder' }], { scope: 'workspace' })
    })

    // Bob has no permission on p_secret -> create child MUST be denied with permission denied
    await asBob(async () => {
      await assert.rejects(
        () => db.create('/pages', [{ id: 'c_bob_injected', title: 'Injected', parentId: 'p_secret' }]),
        /permission denied/i,
      )
      // Non-existent parent must also return permission denied (prevents existence oracle distinguishing private vs missing)
      await assert.rejects(
        () => db.create('/pages', [{ id: 'c_bob_missing', title: 'Probe', parentId: 'p_does_not_exist' }]),
        /permission denied/i,
      )
      // Bob CAN create a child under a workspace-editable folder
      const allowed = await db.create('/pages', [{ id: 'c_bob_ok', title: 'Allowed Child', parentId: 'p_shared' }])
      assert.equal(allowed.items[0]?.value.id, 'c_bob_ok')
      assert.equal(allowed.items[0]?.value.parentId, 'p_shared')
    })

    assert.equal(rows.has('c_bob_injected'), false, 'injected child must never be persisted')
    assert.equal(
      (
        await collab.authorization.authorizeAsync(
          { type: 'account', accountId: alice.id, workspaceId: workspace.id },
          'resource:read',
          { type: 'record', workspaceId: workspace.id, collection: '/pages', recordId: 'c_bob_injected' },
        )
      ).allowed,
      false,
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('B3: SqliteAsyncDriver.transaction serializes concurrent async transactions on shared file, prevents rollback clobber, supports re-entrancy and unique savepoints', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-tx-iso-'))
  dirs.push(dir)
  const sqlitePath = join(dir, 'biu.sqlite')
  const driver1 = new SqliteAsyncDriver({ path: sqlitePath })
  const driver2 = new SqliteAsyncDriver({ path: sqlitePath })

  try {
    // Prepare an initial page
    await writeEditorContentAsync(driver1, '/pages', 'existing', 'initial v1')

    // 1. Re-entrancy inside the SAME AsyncLocalStorage context must not deadlock (uses SAVEPOINT)
    const nested = await driver1.transaction(async () => {
      return driver1.transaction(async () => {
        return 'reentrant-ok'
      })
    })
    assert.equal(nested, 'reentrant-ok')

    // 2. Concurrent R1 (fails & rolls back) vs R2 (commits via driver2 to the same SQLite file):
    //    R2 MUST wait for R1 to finish and MUST NOT be rolled back when R1 fails!
    let r1Entered!: () => void
    let releaseR1!: () => void
    const r1Ready = new Promise<void>((res) => {
      r1Entered = res
    })
    const r1Continue = new Promise<void>((res) => {
      releaseR1 = res
    })

    const r1 = driver1.transaction(async (tx) => {
      await tx.execute(
        'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ['r1-temp', 'Temp', null, '[]', '', 1, 1],
      )
      r1Entered()
      await r1Continue
      throw new Error('R1 simulated failure on item 2')
    })

    await r1Ready

    let r2FinishedBeforeR1Rollback = false
    const r2 = driver2.transaction(async () => {
      await writeEditorContentAsync(driver2, '/pages', 'existing', 'committed by R2')
      r2FinishedBeforeR1Rollback = true
    })

    // Give microtasks a turn to verify R2 is properly queued waiting for R1
    await new Promise((res) => setTimeout(res, 20))
    assert.equal(r2FinishedBeforeR1Rollback, false, 'R2 must wait in FIFO queue until R1 completes')

    // Release R1 so it throws and rolls back; R2 must then execute and commit cleanly
    releaseR1()
    await assert.rejects(() => r1, /R1 simulated failure/)
    await r2

    assert.equal(
      await driver1.queryOne('SELECT id FROM pages WHERE id = ?', ['r1-temp']),
      null,
      'R1 uncommitted row must be rolled back',
    )
    assert.equal(
      await readEditorContentAsync(driver1, '/pages', 'existing'),
      'committed by R2',
      'R2 committed write must NEVER be rolled back by R1',
    )

    // 3. Direct async editor-content helpers (patchEditorBlockAsync, mutateEditorBlockAsync, deleteEditorContentAsync)
    //    must not deadlock or throw when invoked inside an active transaction.
    await writeEditorContentAsync(driver1, '/pages', 'blk-page', 'hello', {
      doc: {
        type: 'doc',
        content: [
          {
            type: 'editorBlock',
            attrs: { id: 'blk11111', blockId: 'blk11111', kind: 'sandbox', plugin: 'page-sandbox', data: { title: 'old' } },
          },
        ],
      },
    })
    await driver1.transaction(async () => {
      await patchEditorBlockAsync(driver1, '/pages', 'blk-page', 'blk11111', { data: { title: 'patched' } })
      await mutateEditorBlockAsync(driver1, '/pages', 'blk-page', { op: 'insert_block', afterBlockId: '$end', markdown: 'extra para' })
      await deleteEditorContentAsync(driver1, '/pages', 'blk-page')
    })
    assert.equal(await readEditorContentAsync(driver1, '/pages', 'blk-page'), '')
  } finally {
    await driver2.close()
    await driver1.close()
  }
})

test('B3: concurrent batchUpdate calls on the same DatabaseService do not collide on savepoint names', async () => {
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const rows = new Map<string, DbRecord>([
    ['a1', { id: 'a1', title: 'A1' }],
    ['a2', { id: 'a2', title: 'A2' }],
    ['b1', { id: 'b1', title: 'B1' }],
  ])
  db.register(
    pagesSpec(rows, {
      onUpdate: async (id) => {
        await new Promise((res) => setTimeout(res, 10))
        if (id === 'a2') throw new Error('boom on a2')
      },
    }),
  )
  try {
    const [res1, res2] = await Promise.all([
      db.batchUpdate('/pages', {
        updates: [
          { id: 'a1', fields: { title: 'A1-updated' } },
          { id: 'a2', fields: { title: 'A2-will-fail' } },
        ],
      }),
      db.batchUpdate('/pages', {
        updates: [{ id: 'b1', fields: { title: 'B1-updated' } }],
      }),
    ])
    assert.ok('ids' in res1)
    assert.ok('ids' in res2)
    assert.deepEqual(res1.ids, ['a1'])
    assert.equal(res1.failed?.length, 1)
    assert.deepEqual(res2.ids, ['b1'])
    assert.equal(rows.get('a1')?.title, 'A1-updated')
    assert.equal(rows.get('a2')?.title, 'A2')
    assert.equal(rows.get('b1')?.title, 'B1-updated')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('B6: purging a trashed parent preserves restored live children and detaches their parentId (both SQL-backed and non-SQL)', async () => {
  // Part 1: SQL-backed /pages
  const ctxSql = new Context()
  const dbSql = new DatabaseService(ctxSql).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  dbSql.register(sqlBackedPagesSpec(dbSql.tags.ensureDriver()))
  try {
    await dbSql.create('/pages', [
      { id: 'parent', title: 'Parent', notes: 'parent body' },
    ])
    await dbSql.create('/pages', [
      { id: 'child-restored', title: 'Restored Child', parentId: 'parent', notes: 'precious restored content' },
      { id: 'child-still-trashed', title: 'Trashed Child', parentId: 'parent', notes: 'stay trashed' },
    ])

    // Soft-delete parent -> cascades soft-delete to both children
    await dbSql.remove('/pages', { ids: ['parent'] })
    assert.equal(await dbSql.tags.isDeletedAsync('/pages', 'parent'), true)
    assert.equal(await dbSql.tags.isDeletedAsync('/pages', 'child-restored'), true)
    assert.equal(await dbSql.tags.isDeletedAsync('/pages', 'child-still-trashed'), true)

    // Restore child-restored -> becomes live while retaining parentId = 'parent'
    await dbSql.restore('/pages', { ids: ['child-restored'] })
    assert.equal(await dbSql.tags.isDeletedAsync('/pages', 'child-restored'), false)

    // Permanently purge trashed parent -> must purge parent + child-still-trashed,
    // MUST preserve child-restored AND its content/revisions AND detach parentId to ''!
    const purged = await dbSql.remove('/pages', { ids: ['parent'], purge: true })
    assert.deepEqual([...purged.ids].sort(), ['child-still-trashed', 'parent'])

    const liveChild = await dbSql.read('/pages/child-restored')
    assert.equal(liveChild.kind, 'record')
    assert.equal(liveChild.value.title, 'Restored Child')
    assert.equal(liveChild.value.parentId ?? '', '', 'surviving live child must have parentId detached')
    assert.equal(
      await readEditorContentAsync(dbSql.tags.ensureDriver(), '/pages', 'child-restored'),
      'precious restored content',
      'surviving live child content must be intact',
    )
    assert.ok((await dbSql.revisions.listAsync(dbSql.tags.ensureDriver(), 'child-restored')).total >= 1, 'surviving live child revisions must be intact')
  } finally {
    await ctxSql.fiber.dispose()
  }

  // Part 2: Non-SQL collection
  const ctxMem = new Context()
  const dbMem = new DatabaseService(ctxMem).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const memRows = new Map<string, DbRecord>()
  dbMem.register({
    ...pagesSpec(memRows),
    id: 'notes',
    path: '/notes',
    schema: {
      labelField: 'title',
      parentField: 'parentId',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        parentId: { type: 'ref', label: '父级', writable: true },
      },
    },
  })
  try {
    await dbMem.create('/notes', [{ id: 'np', title: 'Note Parent' }])
    await dbMem.create('/notes', [
      { id: 'nc-live', title: 'Note Restored', parentId: 'np' },
      { id: 'nc-trash', title: 'Note Trashed', parentId: 'np' },
    ])
    await dbMem.remove('/notes', { ids: ['np'] })
    await dbMem.restore('/notes', { ids: ['nc-live'] })
    const purged = await dbMem.remove('/notes', { ids: ['np'], purge: true })
    assert.deepEqual([...purged.ids].sort(), ['nc-trash', 'np'])
    assert.equal(memRows.has('nc-live'), true)
    assert.equal(memRows.get('nc-live')?.parentId ?? '', '')
  } finally {
    await ctxMem.fiber.dispose()
  }
})

test('db.create rejects self-parent cycle (parentId === id) and cross-workspace parentId across RBAC and workspace-scoped collections', async () => {
  const { ctx, db, collab, alice, workspace, rows } = await setupRbacEnv()
  // Also register a string-typed parentField collection to ensure self-parent is blocked even without ref field type
  const folderRows = new Map<string, DbRecord>()
  db.register({
    ...pagesSpec(folderRows),
    id: 'folders',
    path: '/folders',
    schema: {
      labelField: 'title',
      parentField: 'parentId',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        parentId: { type: 'string', label: '父级', writable: true },
      },
    },
  })
  try {
    const workspaceB = await collab.createWorkspaceAsync(alice.id, 'Other Workspace')
    const inWsA = <T>(fn: () => Promise<T>) => runWithAccount(alice.id, () => runWithRequestWorkspace(workspace.id, fn))
    const inWsB = <T>(fn: () => Promise<T>) => runWithAccount(alice.id, () => runWithRequestWorkspace(workspaceB.id, fn))

    // 1. Self-parent cycle on db.create (both ref-typed /pages and string-typed /folders)
    await inWsA(async () => {
      await assert.rejects(
        () => db.create('/pages', [{ id: 'p_self', title: 'Self Cycle', parentId: 'p_self' }]),
        /cannot link a record to itself/i,
      )
      assert.equal(rows.has('p_self'), false)

      await assert.rejects(
        () => db.create('/folders', [{ id: 'f_self', title: 'Folder Self Cycle', parentId: 'f_self' }]),
        /cannot link a record to itself/i,
      )
      assert.equal(folderRows.has('f_self'), false)

      await db.create('/pages', [{ id: 'p_ws_a', title: 'Workspace A Root' }], { scope: 'workspace' })
    })

    // 2. Cross-workspace parentId on db.create (even by the SAME owner account in Workspace B!)
    await inWsB(async () => {
      await assert.rejects(
        () => db.create('/pages', [{ id: 'c_cross_ws', title: 'Cross Workspace Child', parentId: 'p_ws_a' }]),
        /permission denied|unknown record/i,
      )
    })
    assert.equal(rows.has('c_cross_ws'), false, 'cross-workspace child must never be persisted')

    // 3. Non-RBAC workspace-membership mode: cross-workspace parentId must also be rejected
    const ctxLocal = new Context()
    const dbLocal = new DatabaseService(ctxLocal).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
    const localRows = new Map<string, DbRecord>([['p_other_ws', { id: 'p_other_ws', title: 'Other WS' }]])
    dbLocal.register(pagesSpec(localRows))
    class LocalWorkspaceBridge extends Service {
      store = {
        activeWorkspaceId: () => 'ws-current',
        membership: () => ({
          active: 'ws-current',
          home: 'ws-home',
          mine: new Set<string>(),
          any: new Set<string>(['/pages\tp_other_ws']),
        }),
        attach: () => {},
      }
      workspaceLocation = () => 'device' as const
      constructor(inner: Context) {
        super(inner, 'account')
      }
    }
    await ctxLocal.plugin(LocalWorkspaceBridge)
    try {
      await assert.rejects(
        () => dbLocal.create('/pages', [{ id: 'c_local_cross', title: 'Cross WS', parentId: 'p_other_ws' }]),
        /unknown record/i,
      )
      assert.equal(localRows.has('c_local_cross'), false)
    } finally {
      await ctxLocal.fiber.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
  }
})

test('db.update coalesces record + meta + tag index + content_refs writes into a single COMMIT', async () => {
  const { setSqliteObserver } = await import('@biu/host-drivers-local/sqlite-raw')
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  await db.tags.upsertAsync({ id: 'tag-10', label: '提交', fields: [{ key: '类型', type: 'string' }, { key: '+', type: 'number' }] })
  const rows = new Map<string, DbRecord>([['p1', { id: 'p1', title: 'P1' }]])
  const base = pagesSpec(rows)
  db.register({ ...base, schema: { ...base.schema, builtins: ['all'] } })
  const seen: string[] = []
  setSqliteObserver((ev) => {
    seen.push(ev.sql)
  })
  try {
    await db.update('/pages/p1', {
      title: 'P1-next',
      emoji: '🚀',
      tag: { tags: ['tag-10'], values: { 'tag-10': { 类型: '功能优化', '+': 100 } } },
    })
  } finally {
    setSqliteObserver(null)
  }
  try {
    const commits = seen.filter((sql) => /^\s*COMMIT\b/i.test(sql))
    assert.equal(commits.length, 1, `expected 1 COMMIT, saw ${commits.length}`)
    assert.equal(seen.filter((sql) => /SAVEPOINT tag_value_write|SAVEPOINT tag_stamp_write/.test(sql)).length, 0)
    assert.equal(rows.get('p1')?.title, 'P1-next')
    assert.equal((await db.tags.recordMetaAsync('/pages', 'p1'))?.emoji, '🚀')
    assert.equal((await db.tags.recordTagAsync('/pages', 'p1'))?.values['tag-10']?.['+'], 100)
    assert.deepEqual([...(await db.tags.stampedIdsAsync('/pages', 'tag-10'))], ['p1'])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('db.update rolls back overlay writes when a later step in the coalesced transaction fails', async () => {
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const rows = new Map<string, DbRecord>([['p1', { id: 'p1', title: 'P1' }]])
  const base = pagesSpec(rows)
  db.register({ ...base, schema: { ...base.schema, builtins: ['all'] } })
  const tags = db.tags as unknown as { writeRecordTagAsync: (...args: unknown[]) => Promise<unknown> }
  const original = tags.writeRecordTagAsync.bind(db.tags)
  tags.writeRecordTagAsync = async () => {
    throw new Error('tag write boom')
  }
  try {
    await assert.rejects(
      db.update('/pages/p1', { emoji: '🔥', tag: { tags: ['x'], values: {} } }),
      /tag write boom/,
    )
    assert.equal((await db.tags.recordMetaAsync('/pages', 'p1'))?.emoji ?? null, null, 'emoji write must roll back with the tx')
  } finally {
    tags.writeRecordTagAsync = original
    await ctx.fiber.dispose()
  }
})

test('db.update and db.create pass through backend attachRecordWarnings into result.warnings', async () => {
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const rows = new Map<string, DbRecord>([['a1', { id: 'a1', title: 'Agent 1' }]])
  db.register({
    id: 'mock-agents',
    path: '/mock-agents',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', label: 'Title', writable: true },
        model: { type: 'string', label: 'Model', writable: true },
      },
    },
    records: { create: true, update: true, delete: false },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    create: (inputs) =>
      inputs.map((input, idx) => {
        const id = `created-${idx + 1}`
        const rec: DbRecord = { id, title: String(input.title ?? id), model: String(input.model ?? '') }
        rows.set(id, rec)
        return attachRecordWarnings(rec, ['use acpModel instead of model'])
      }),
    update: (id, patch) => {
      const next: DbRecord = { ...(rows.get(id) ?? { id }), ...patch }
      rows.set(id, next)
      return attachRecordWarnings(next, ['provider ignored under acp'])
    },
  })
  try {
    const created = (await db.create('/mock-agents', [{ title: 'New', model: 'gpt-5' }])) as {
      kind: string
      warnings?: string[]
    }
    assert.equal(created.kind, 'created')
    assert.deepEqual(created.warnings, ['use acpModel instead of model'])

    const updated = (await db.update('/mock-agents/a1', { model: 'gpt-5' })) as {
      kind: string
      warnings?: string[]
    }
    assert.equal(updated.kind, 'record')
    assert.deepEqual(updated.warnings, ['provider ignored under acp'])
  } finally {
    await ctx.fiber.dispose()
  }
})
