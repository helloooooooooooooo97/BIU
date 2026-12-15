/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test, vi } from 'vitest'
import { Context } from 'cordis'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { setSqliteObserver } from '@biu/host-drivers-local/sqlite-raw'
import { writeEditorContentAsync } from '@biu/host-storage/editor-content'
import { REQUIRED_RECORD_FIELDS, type CollectionSpec, type DbRecord } from '@biu/type-file-system'
import { DatabaseService } from './index.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function registerMockPages(db: DatabaseService, rows: Map<string, DbRecord>, spies?: { listCalls: unknown[]; getCalls: string[]; updateOpts: unknown[] }) {
  let seq = 0
  const spec: CollectionSpec = {
    id: 'pages',
    path: '/pages',
    records: { create: true, update: true, delete: true },
    schema: {
      contentField: 'notes',
      contentBackend: 'editorContent',
      parentField: 'parentId',
      builtins: ['tag'],
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', label: '标题', writable: true },
        notes: { type: 'file', label: '正文', writable: true },
        parentId: { type: 'ref', label: '父级', writable: true },
        dependsOn: { type: 'multi-ref', label: '依赖', writable: true },
      },
    },
    list: async (q) => {
      spies?.listCalls.push(q)
      if (q?.ids?.length) {
        const set = new Set(q.ids)
        return [...rows.values()].filter((r) => set.has(String(r.id)))
      }
      return [...rows.values()]
    },
    listPage: async () => null,
    get: async (id) => {
      spies?.getCalls.push(id)
      return rows.get(id) ?? null
    },
    create: async (items) => {
      const out: DbRecord[] = []
      const driver = db.tags.ensureDriver()
      for (const item of items) {
        seq += 1
        const id = String(item.id || `pg_${seq}`)
        const now = Date.now()
        const rec: DbRecord = {
          id,
          title: String(item.title ?? '未命名页面'),
          notes: '',
          parentId: item.parentId ? String(item.parentId) : null,
          dependsOn: Array.isArray(item.dependsOn) ? item.dependsOn.map(String) : [],
          createdAt: now,
          updatedAt: now,
        }
        rows.set(id, rec)
        await driver.execute(
          `INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at)
           VALUES (?, ?, ?, '[]', '', ?, ?)`,
          [id, String(rec.title), rec.parentId as string | null, now, now],
        )
        out.push(rec)
      }
      return out
    },
    update: async (id, patch, opts) => {
      spies?.updateOpts.push({ id, patch, opts })
      const cur = rows.get(id)
      if (!cur) throw new Error(`unknown page: ${id}`)
      if (patch.title !== undefined) cur.title = String(patch.title)
      if (patch.parentId !== undefined) cur.parentId = patch.parentId ? String(patch.parentId) : null
      const driver = db.tags.ensureDriver()
      if (patch.notes !== undefined && opts?.persistContent !== false) {
        await writeEditorContentAsync(driver, '/pages', id, String(patch.notes))
      }
      cur.updatedAt = Date.now()
      await driver.execute('UPDATE pages SET title = ?, parent_id = ?, updated_at = ? WHERE id = ?', [
        String(cur.title),
        cur.parentId as string | null,
        Number(cur.updatedAt),
        id,
      ])
      return { ...cur }
    },
    remove: async (q) => {
      const driver = db.tags.ensureDriver()
      for (const id of q.ids ?? []) {
        rows.delete(id)
        await driver.execute('DELETE FROM pages WHERE id = ?', [id])
      }
      return q.ids ?? []
    },
  }
  db.register(spec)
  return spec
}

test('batch db.create and db.batchUpdate execute inside a single BEGIN IMMEDIATE transaction', async () => {
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const rows = new Map<string, DbRecord>()
  registerMockPages(db, rows)

  const beginCalls: string[] = []
  setSqliteObserver((ev) => {
    const trimmed = ev.sql.trim()
    if (/^BEGIN\b/i.test(trimmed)) beginCalls.push(trimmed)
  })
  try {
    // Batch create 60 pages -> must wrap in 1 single BEGIN IMMEDIATE transaction
    const batchInput = Array.from({ length: 60 }, (_, i) => ({
      title: `Batch Page ${i}`,
      notes: `# Heading ${i}\nBody ${i}`,
    }))
    const created = await db.create('/pages', batchInput)
    assert.equal(created.items.length, 60)
    assert.equal(beginCalls.length, 1, `expected 1 BEGIN IMMEDIATE for 60-row create, got ${beginCalls.length}`)
    assert.equal(beginCalls[0], 'BEGIN IMMEDIATE')

    // Verify revisions were also recorded cleanly inside the same tx
    const firstId = String(created.items[0]!.value.id)
    const revs = await db.listPageRevisions(firstId)
    assert.equal(revs.total, 1)

    // Batch update 60 pages (plus 1 invalid id to verify SAVEPOINT isolation) -> 1 BEGIN IMMEDIATE transaction
    beginCalls.length = 0
    const targetIds = [...created.items.map((item) => String(item.value.id)), 'nonexistent-id']
    const batchRes = await db.batchUpdate('/pages', {
      ids: targetIds,
      fields: { title: 'Bulk Updated Title' },
    })
    assert.ok('updated' in batchRes)
    assert.equal(batchRes.updated, 60)
    assert.equal(batchRes.failed?.length, 1)
    assert.equal(beginCalls.length, 1, `expected 1 BEGIN IMMEDIATE for 60-row batchUpdate, got ${beginCalls.length}`)
    assert.equal(rows.get(firstId)?.title, 'Bulk Updated Title')
  } finally {
    setSqliteObserver(null)
    await ctx.fiber.dispose()
  }
})

test('db.update avoids redundant editor_content reads/writes and db.writeContent skips duplicate replaceContentRefs', async () => {
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const rows = new Map<string, DbRecord>()
  const spies = { listCalls: [] as unknown[], getCalls: [] as string[], updateOpts: [] as unknown[] }
  registerMockPages(db, rows, spies)

  const created = await db.create('/pages', [{ title: 'Original', notes: 'Line 1\nLine 2' }])
  const pageId = String(created.items[0]!.value.id)

  // Metadata-only update: shallow lookup via list({ ids }), persistContent: false passed to spec.update,
  // and replaceContentRefsAsync is NOT called because neither body nor banner changed.
  spies.listCalls.length = 0
  spies.getCalls.length = 0
  spies.updateOpts.length = 0
  const replaceContentRefsSpy = vi.spyOn(db.tags, 'replaceContentRefsAsync')

  await db.update(`/pages/${pageId}`, { title: 'Renamed' })
  assert.equal(spies.getCalls.length, 0, 'metadata-only update on /pages must use shallow list({ ids }) instead of full spec.get')
  assert.equal(spies.listCalls.length, 1)
  assert.deepEqual(spies.listCalls[0], { ids: [pageId] })
  assert.equal((spies.updateOpts[0] as { opts?: { persistContent?: boolean } }).opts?.persistContent, false)
  assert.equal(replaceContentRefsSpy.mock.calls.length, 0, 'metadata-only update must not rewrite content_refs')

  // Content write: writeEditorContentAsync already synced content_refs transactionally, so tags.replaceContentRefsAsync must not duplicate it
  replaceContentRefsSpy.mockClear()
  await db.writeContent(`/pages/${pageId}`, 'Line 1\nLine 2\n![img](/api/db/file/pic.png)')
  assert.equal(replaceContentRefsSpy.mock.calls.length, 0, 'writeContent must not duplicate replaceContentRefsAsync after writeEditorContentAsync')
  // Verify writeEditorContentAsync DID record the asset reference in content_refs
  const refRow = await db.tags
    .ensureDriver()
    .queryOne<{ name?: string }>(
      `SELECT name FROM content_refs WHERE collection = '/pages' AND record_id = ? AND name = 'pic.png'`,
      [pageId],
    )
  assert.equal(refRow?.name, 'pic.png')

  await ctx.fiber.dispose()
})

test('direct-ID remove and restore avoid full-collection scans on both flat and SQL-backed hierarchical collections', async () => {
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })

  // 1. Flat collection (/tasks) with 50 records: spec.list must be called 0 times for direct-ID remove/restore/purge
  const taskRows = new Map<string, DbRecord>()
  for (let i = 0; i < 50; i += 1) {
    taskRows.set(`t_${i}`, { id: `t_${i}`, title: `Task ${i}`, createdAt: 1000, updatedAt: 1000 })
  }
  let taskListCalls = 0
  db.register({
    id: 'tasks',
    path: '/tasks',
    records: { create: true, update: true, delete: true },
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', label: '标题', writable: true },
      },
    },
    list: async () => {
      taskListCalls += 1
      return [...taskRows.values()]
    },
    get: async (id) => taskRows.get(id) ?? null,
    create: async () => [],
    update: async (id, patch) => {
      const cur = taskRows.get(id)!
      Object.assign(cur, patch)
      return cur
    },
    remove: async (q) => {
      for (const id of q.ids ?? []) taskRows.delete(id)
      return q.ids ?? []
    },
  })

  await db.remove('/tasks', { ids: ['t_1'] })
  assert.equal(taskListCalls, 0, 'direct-ID soft delete on flat collection must not call spec.list()')
  assert.equal(await db.tags.isDeletedAsync('/tasks', 't_1'), true)

  await db.restore('/tasks', { ids: ['t_1'] })
  assert.equal(taskListCalls, 0, 'direct-ID restore on flat collection must not call spec.list()')
  assert.equal(await db.tags.isDeletedAsync('/tasks', 't_1'), false)

  await db.remove('/tasks', { ids: ['t_1'], purge: true })
  assert.equal(taskListCalls, 0, 'direct-ID purge on flat collection must not call spec.list()')
  assert.equal(taskRows.has('t_1'), false)

  // 2. SQL-backed /pages with parentId hierarchy: deleting leaf or parent must NEVER run unscoped spec.list({})
  const pageRows = new Map<string, DbRecord>()
  const pageSpies = { listCalls: [] as unknown[], getCalls: [] as string[], updateOpts: [] as unknown[] }
  registerMockPages(db, pageRows, pageSpies)
  const createdParent = await db.create('/pages', [{ title: 'Parent' }])
  const parentId = String(createdParent.items[0]!.value.id)
  const createdChildren = await db.create('/pages', [
    { title: 'Child', parentId },
    { title: 'Leaf' },
  ])
  const childId = String(createdChildren.items[0]!.value.id)
  const leafId = String(createdChildren.items[1]!.value.id)

  pageSpies.listCalls.length = 0
  await db.remove('/pages', { ids: [leafId] })
  // Only targeted ids lookup, zero full-table unscoped list({}) scans!
  assert.ok(
    pageSpies.listCalls.every((q) => Array.isArray((q as { ids?: unknown }).ids)),
    `expected only targeted ids queries on leaf remove, got ${JSON.stringify(pageSpies.listCalls)}`,
  )

  // Cascade delete parent -> deletes parent + child without full-table list({}) scan
  pageSpies.listCalls.length = 0
  const removedTree = await db.remove('/pages', { ids: [parentId] })
  assert.deepEqual(new Set(removedTree.ids), new Set([parentId, childId]))
  assert.ok(
    pageSpies.listCalls.every((q) => Array.isArray((q as { ids?: unknown }).ids)),
    `expected zero full-table scans on cascade parent remove, got ${JSON.stringify(pageSpies.listCalls)}`,
  )

  // Cascade restore parent -> restores parent + child without full-table list({}) scan
  pageSpies.listCalls.length = 0
  const restoredTree = await db.restore('/pages', { ids: [parentId] })
  assert.deepEqual(new Set(restoredTree.ids), new Set([parentId, childId]))
  assert.ok(
    pageSpies.listCalls.every((q) => Array.isArray((q as { ids?: unknown }).ids)),
    `expected zero full-table scans on cascade restore, got ${JSON.stringify(pageSpies.listCalls)}`,
  )

  // Purge leaf -> zero full-table list({}) scans
  pageSpies.listCalls.length = 0
  await db.remove('/pages', { ids: [leafId], purge: true })
  assert.ok(
    pageSpies.listCalls.every((q) => Array.isArray((q as { ids?: unknown }).ids)),
    `expected zero full-table scans on purge, got ${JSON.stringify(pageSpies.listCalls)}`,
  )

  await ctx.fiber.dispose()
})

test('writeContent uses single SQLite DB cleanly when tags uses disk SqliteAsyncDriver', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-write-perf-disk-'))
  dirs.push(dir)
  const sqlitePath = join(dir, 'biu.sqlite')
  const sql = openAndMigrateBiu(sqlitePath)
  sql.close()
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: sqlitePath }), { ownsDriver: true })
  const rows = new Map<string, DbRecord>()
  registerMockPages(db, rows)

  const created = await db.create('/pages', [{ title: 'Disk Page', notes: 'hello' }])
  const id = String(created.items[0]!.value.id)
  const res = await db.writeContent(`/pages/${id}`, 'hello world')
  assert.equal(res.value, 'hello world')
  await ctx.fiber.dispose()
})
