import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { Context } from 'cordis'
import { ObservabilityService } from '@biu/host-observability'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { setSqliteObserver } from '@biu/host-drivers-local/sqlite-raw'
import { deleteEditorContentAsync, writeEditorContentAsync } from '@biu/host-storage/editor-content'
import type { SqlMetricEvent } from '@biu/host-runtime/ports'
import { PagesStore, type WorkspaceFs } from './store.ts'
import { PageBlocksIndex } from './page-blocks-index.ts'
import { pageBlocksCollection } from './page-blocks-collection.ts'
import { queryPagesGroupPageAsync, queryPagesListPageAsync } from './sql-query-async.ts'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

const temps: string[] = []

function makeTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function spySqlitePrepare<T>(onSql: (sql: string) => void, run: () => T): T {
  const proto = DatabaseSync.prototype
  const orig = proto.prepare
  proto.prepare = function patchedPrepare(sql: string) {
    onSql(sql)
    return orig.call(this, sql)
  }
  const restore = () => {
    proto.prepare = orig
  }
  try {
    const out = run()
    if (out && typeof (out as unknown as Promise<unknown>).then === 'function') {
      return (out as unknown as Promise<unknown>).finally(restore) as T
    }
    restore()
    return out
  } catch (error) {
    restore()
    throw error
  }
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

describe('core-page concurrency and caching fixes', () => {
  it('PagesStore.openDb deduplicates cold-start init and skips ensureDirs on warm calls', async () => {
    const dir = makeTempDir('biu-page-open-')
    let dotResolves = 0
    let listCalls = 0
    const fs: WorkspaceFs = {
      resolve: (rel) => {
        if (rel === '.') dotResolves += 1
        return join(dir, rel)
      },
      read: async () => '',
      write: async () => undefined,
      list: async () => {
        listCalls += 1
        await new Promise((resolve) => setTimeout(resolve, 15))
        return []
      },
    }
    const driver = new SqliteAsyncDriver({ path: join(dir, '.biu/biu.sqlite') })
    const store = new PagesStore(fs, join(dir, 'assets'), undefined, driver)

    // 20 concurrent cold-start calls share one initPromise and return the exact same handle
    const handles = await Promise.all(Array.from({ length: 20 }, () => store.ensureDriverForWorkspace()))
    const first = handles[0]!
    assert.ok(handles.every((h) => h === first))
    assert.equal(dotResolves, 1)
    assert.equal(listCalls, 1)

    // Subsequent warm calls bypass ensureDirs() completely
    await store.list()
    await store.list()
    await store.get('missing')
    assert.equal(dotResolves, 1)
    assert.equal(listCalls, 1)
    store.dispose()
    await driver.close()
  })

  it('PagesStore.update avoids double full-content reads on metadata updates and skips reads when persistContent is false', async () => {
    const dir = makeTempDir('biu-page-update-')
    const fs: WorkspaceFs = {
      resolve: (rel) => join(dir, rel),
      read: async () => '',
      write: async () => undefined,
      list: async () => [],
    }
    const driver = new SqliteAsyncDriver({ path: join(dir, '.biu/biu.sqlite') })
    const store = new PagesStore(fs, join(dir, 'assets'), undefined, driver)

    let counting = false
    let contentReads = 0
    setSqliteObserver((ev) => {
      if (counting && (ev.op === 'get' || ev.op === 'all') && /SELECT[\s\S]+FROM\s+editor_content\b/i.test(ev.sql)) {
        contentReads += 1
      }
    })
    try {
      const created = await store.create({ title: 'Initial', notes: '# Body\nLine 2' })
      await store.ensureDriverForWorkspace()

      // Metadata-only update: at most 1 content read (0 when served from content cache; never double-reads)
      counting = true
      contentReads = 0
      const renamed = await store.update(created.id, { title: 'Renamed' })
      assert.equal(renamed.title, 'Renamed')
      assert.equal(renamed.notes, '# Body\nLine 2')
      assert.ok(contentReads <= 1, `expected <= 1 editor_content read, got ${contentReads}`)

      // persistContent: false update: 0 content reads
      contentReads = 0
      const metaOnly = await store.update(created.id, { updatedAt: Date.now() + 10 }, { persistContent: false })
      assert.equal(metaOnly.title, 'Renamed')
      assert.equal(contentReads, 0)

      store.dispose()
    } finally {
      setSqliteObserver(null)
      await driver.close()
    }
  })

  it('PageBlocksIndex.sync coalesces concurrent calls and syncIfStale skips freshly synced reads', async () => {
    const dir = makeTempDir('biu-page-blocks-sync-')
    const fs: WorkspaceFs = {
      resolve: (rel) => join(dir, rel),
      read: async () => '',
      write: async () => undefined,
      list: async () => [],
    }
    const driver = new SqliteAsyncDriver({ path: join(dir, '.biu/biu.sqlite') })
    const store = new PagesStore(fs, join(dir, 'assets'), undefined, driver)
    await store.create({
      title: 'With Block',
      notes: ':::editorBlock {kind=sandbox plugin=page-sandbox id=blk11111}\n<div>hi</div>\n:::\n',
    })
    const index = new PageBlocksIndex(store, { syncFreshMs: 5_000 })
    const col = pageBlocksCollection(store, index)
    await store.ensureDriverForWorkspace()

    let fullScans = 0
    try {
      await spySqlitePrepare(
        (sql) => {
          if (sql.includes('SELECT collection, record_id AS page_id, updated_at AS page_updated_at FROM editor_content')) {
            fullScans += 1
          }
        },
        async () => {
          // 10 concurrent sync() calls coalesce into 1 scan via syncInFlight lock
          const results = await Promise.all(Array.from({ length: 10 }, () => index.sync()))
          assert.equal(fullScans, 1)
          assert.equal(results[0]!.scanned, 1)

          // Repeated /editor-blocks list/get calls within syncFreshMs do not re-scan
          const listed = await col.list!({})
          assert.equal(listed.length, 1)
          const fetched = await col.get!(listed[0]!.id)
          assert.ok(fetched)
          await col.list!({})
          assert.equal(fullScans, 1)
        },
      )
    } finally {
      store.dispose()
      await driver.close()
    }
  })

  it('PageBlocksIndex.sync performs zero SQLite writes and skips full table scans when idle, while still detecting mutations', async () => {
    const dir = makeTempDir('biu-page-blocks-idle-')
    const fs: WorkspaceFs = {
      resolve: (rel) => join(dir, rel),
      read: async () => '',
      write: async () => undefined,
      list: async () => [],
    }
    const rootDriver = new SqliteAsyncDriver({ path: join(dir, '.biu/biu.sqlite') })
    const store = new PagesStore(fs, join(dir, 'assets'), undefined, rootDriver)
    const created = await store.create({
      title: 'Page 1',
      notes: ':::editorBlock {kind=sandbox plugin=page-sandbox id=idle1111}\n<div>v1</div>\n:::\n',
    })
    const index = new PageBlocksIndex(store, { syncFreshMs: 5_000 })
    const driver = await store.ensureDriverForWorkspace()

    const events: SqlMetricEvent[] = []
    setSqliteObserver((ev) => events.push(ev))
    try {
      // Initial sync indexes the dirty page and records meta
      const first = await index.sync(10_000)
      assert.equal(first.scanned, 1)
      assert.equal(first.dirty, 1)
      assert.equal(first.lastRunAt, 10_000)

      // Idle sync ticks perform ZERO writes (op === 'run') and ZERO full editor_content scans
      events.length = 0
      const idle1 = await index.sync(25_000)
      const idle2 = await index.sync(40_000)
      assert.equal(idle1.scanned, 0)
      assert.equal(idle1.dirty, 0)
      assert.equal(idle1.lastRunAt, 10_000)
      assert.equal(idle2.lastRunAt, 10_000)
      const idleWrites = events.filter((ev) => ev.op === 'run')
      const idleFullScans = events.filter(
        (ev) => ev.op === 'all' && ev.sql.includes('SELECT collection, record_id AS page_id, updated_at AS page_updated_at FROM editor_content'),
      )
      assert.equal(idleWrites.length, 0, `expected 0 SQLite writes on idle ticks, got: ${idleWrites.map((e) => e.sql).join('; ')}`)
      assert.equal(idleFullScans.length, 0, 'expected idle fast-path to skip full editor_content scans')

      // syncIfStale right after an idle tick stays fresh without querying SQLite at all
      events.length = 0
      const fresh = await index.syncIfStale(41_000, 5_000)
      assert.equal(fresh.scanned, 0)
      assert.equal(fresh.lastRunAt, 10_000)
      assert.equal(events.length, 0)

      // Direct reindexPage updates both editor_content and cover; next sync verifies clean with ZERO writes
      const secondPage = await store.create({
        title: 'Page 2',
        notes: ':::editorBlock {kind=sandbox plugin=page-sandbox id=idle2222}\n<div>v2</div>\n:::\n',
      })
      await index.reindexPage(secondPage)
      events.length = 0
      const afterReindex = await index.sync(55_000)
      assert.equal(afterReindex.scanned, 0)
      assert.equal(afterReindex.dirty, 0)
      assert.equal(events.filter((ev) => ev.op === 'run').length, 0)

      // Delete + replace with the EXACT SAME updated_at timestamp is still detected via fingerprint change
      const sameTsRow = await driver.queryOne<{ updated_at: number }>(
        `SELECT updated_at FROM editor_content WHERE collection = '/pages' AND record_id = ?`,
        [created.id],
      )
      const sameTs = Number(sameTsRow?.updated_at)
      await driver.execute(`DELETE FROM editor_content WHERE collection = '/pages' AND record_id = ?`, [created.id])
      await driver.execute(
        `INSERT INTO editor_content (collection, record_id, body, updated_at, version, format, doc_json)
         VALUES ('/pages', 'replaced-page', ':::editorBlock {kind=sandbox plugin=page-sandbox id=repl3333}\n<div>v3</div>\n:::\n', ?, 1, 'markdown', '')`,
        [sameTs],
      )
      const afterReplace = await index.sync(70_000)
      assert.equal(afterReplace.scanned, 1)
      assert.equal(afterReplace.dirty, 1)
      const listed = await index.list()
      assert.equal(listed.some((row) => row.blockId === 'repl3333'), true)
      assert.equal(listed.some((row) => row.blockId === 'idle1111'), false)

      // Direct non-page editor_content update is also detected after idle
      await writeEditorContentAsync(
        driver,
        '/skills',
        's-idle',
        ':::editorBlock {kind=sandbox plugin=page-sandbox id=skil4444}\n<div>skill</div>\n:::\n',
      )
      const afterSkill = await index.sync(85_000)
      assert.equal(afterSkill.scanned, 1)
      assert.equal((await index.list()).some((row) => row.blockId === 'skil4444'), true)

      // Deletion cleans up cover and subsequent idle tick returns to 0 writes
      await deleteEditorContentAsync(driver, '/skills', 's-idle')
      await index.sync(100_000)
      events.length = 0
      await index.sync(115_000)
      assert.equal(events.filter((ev) => ev.op === 'run').length, 0)
      assert.equal(events.filter((ev) => ev.op === 'exec' && ev.errorCode !== undefined).length, 0)
    } finally {
      setSqliteObserver(null)
      store.dispose()
      await rootDriver.close()
    }
  })

  it('sql-query-async caches hasTableAsync per SqlDriverPort without re-querying sqlite_master', async () => {
    const dir = makeTempDir('biu-sql-table-cache-')
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'), { foreignKeys: false })
    const driver = new SqliteAsyncDriver({ db, ownsDb: false })
    try {
      db.prepare(
        `INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at)
         VALUES ('p1', 'Hello World', NULL, '[]', '', 1000, 2000)`,
      ).run()

      let masterChecks = 0
      await spySqlitePrepare(
        (sql) => {
          if (sql.includes('sqlite_master')) masterChecks += 1
        },
        async () => {
          const r1 = await queryPagesListPageAsync(driver, {
            q: 'Hello',
            tagId: 'tag-1',
            filter: { 'tag::tag-1::status': 'open' },
            sortField: 'updatedAt',
            sortDir: 'desc',
            limit: 10,
            offset: 0,
          })
          assert.ok(r1)
          const afterFirst = masterChecks
          assert.ok(afterFirst > 0 && afterFirst <= 4)

          // Subsequent 20 queries + group queries hit WeakMap cache with 0 additional sqlite_master lookups
          for (let i = 0; i < 20; i += 1) {
            await queryPagesListPageAsync(driver, {
              q: 'Hello',
              tagId: 'tag-1',
              filter: { 'tag::tag-1::status': 'open' },
              sortField: 'updatedAt',
              sortDir: 'desc',
              limit: 10,
              offset: 0,
            })
            await queryPagesGroupPageAsync(driver, { field: 'tag::tag-1::status', tagId: 'tag-1' })
          }
          assert.equal(masterChecks, afterFirst)
        },
      )
    } finally {
      db.close()
    }
  })

  it('queryPagesListPageAsync handles orphan deleted record_meta rows accurately', async () => {
    const dir = makeTempDir('biu-sql-deleted-count-')
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'), { foreignKeys: false })
    const driver = new SqliteAsyncDriver({ db, ownsDb: false })
    try {
      const ins = db.prepare(
        `INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at)
         VALUES (?, ?, NULL, '[]', '', ?, ?)`,
      )
      for (let i = 1; i <= 5; i += 1) ins.run(`p${i}`, `Page ${i}`, 1000 + i, 2000 + i)
      // Soft-delete p2 and add an orphan deleted row for a non-existent page
      db.prepare(`INSERT INTO record_meta (collection, record_id, deleted_at) VALUES ('/pages', 'p2', 9999)`).run()
      db.prepare(`INSERT INTO record_meta (collection, record_id, deleted_at) VALUES ('/pages', 'ghost-page', 9999)`).run()

      const res = await queryPagesListPageAsync(driver, {
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(res)
      assert.equal(res.total, 4)
      assert.deepEqual(
        res.rows.map((r) => r.id),
        ['p5', 'p4', 'p3', 'p1'],
      )
    } finally {
      db.close()
    }
  })

  it('PageBlocksIndex.sync yields to the event loop while reindexing multiple dirty pages', async () => {
    const dir = makeTempDir('biu-page-blocks-yield-')
    const fs: WorkspaceFs = {
      resolve: (rel) => join(dir, rel),
      read: async () => '',
      write: async () => undefined,
      list: async () => [],
    }
    const driver = new SqliteAsyncDriver({ path: join(dir, '.biu/biu.sqlite') })
    const store = new PagesStore(fs, join(dir, 'assets'), undefined, driver)
    for (let i = 0; i < 4; i += 1) {
      await store.create({
        title: `Dirty ${i}`,
        notes: `:::editorBlock {kind=sandbox plugin=page-sandbox id=yld${i}0001}\n<div>${i}</div>\n:::\n`,
      })
    }
    const index = new PageBlocksIndex(store, { yieldBudgetMs: 0 })
    await store.ensureDriverForWorkspace()
    try {
      let interleavedRan = false
      const syncPromise = index.sync(50_000)
      setImmediate(() => {
        interleavedRan = true
      })
      const result = await syncPromise
      assert.equal(result.scanned, 4)
      assert.equal(interleavedRan, true, 'expected macrotask to run during multi-page reindex')
    } finally {
      store.dispose()
      await driver.close()
    }
  })

  it('PageBlocksIndex.sync attributes background SQL queries to task:page-blocks-index.sync instead of ""', async () => {
    const dir = makeTempDir('biu-page-blocks-obs-')
    const fs: WorkspaceFs = {
      resolve: (rel) => join(dir, rel),
      read: async () => '',
      write: async () => undefined,
      list: async () => [],
    }
    const driver = new SqliteAsyncDriver({ path: join(dir, '.biu/biu.sqlite') })
    const store = new PagesStore(fs, join(dir, 'assets'), undefined, driver)
    await store.create({
      title: 'Observed Page',
      notes: ':::editorBlock {kind=sandbox plugin=page-sandbox id=obs11111}\n<div>obs</div>\n:::\n',
    })
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    const index = new PageBlocksIndex(store, {
      getObservability: () => obs,
    })
    await store.ensureDriverForWorkspace()
    try {
      obs.reset()
      const res = await index.sync(60_000)
      assert.equal(res.scanned, 1)

      const snap = obs.getDiagnostics('15m')
      const coverQuery = snap.sqlite.topHotSql?.find((q) => q.fingerprint.includes('page_block_cover'))
      assert.ok(coverQuery, 'expected page_block_cover SQL to be recorded')
      assert.equal(coverQuery.lastRoute, 'task:page-blocks-index.sync')

      const indexQuery = snap.sqlite.topHotSql?.find((q) => q.fingerprint.includes('page_block_index'))
      assert.ok(indexQuery, 'expected page_block_index SQL to be recorded')
      assert.equal(indexQuery.lastRoute, 'task:page-blocks-index.sync')
    } finally {
      store.dispose()
      await driver.close()
      await ctx.fiber.dispose()
    }
  })
})
