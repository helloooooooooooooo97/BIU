import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { openAndMigrateBiu } from '@biu/host-plugin-loader/data-dir'
import { PagesStore, type WorkspaceFs } from './store.ts'
import { PageBlocksIndex } from './page-blocks-index.ts'
import { pageBlocksCollection } from './page-blocks-collection.ts'
import { queryPagesGroupPage, queryPagesListPage } from './sql-query.ts'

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
    const store = new PagesStore(fs, join(dir, 'assets'))

    // 20 concurrent cold-start calls share one initPromise and return the exact same handle
    const handles = await Promise.all(Array.from({ length: 20 }, () => store.sqlite()))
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
    first.close()
  })

  it('PagesStore.update avoids double full-content reads on metadata updates and skips reads when persistContent is false', async () => {
    const dir = makeTempDir('biu-page-update-')
    const fs: WorkspaceFs = {
      resolve: (rel) => join(dir, rel),
      read: async () => '',
      write: async () => undefined,
      list: async () => [],
    }
    const store = new PagesStore(fs, join(dir, 'assets'))

    let counting = false
    let contentReads = 0
    const proto = DatabaseSync.prototype
    const origPrepare = proto.prepare
    proto.prepare = function patchedPrepare(sql: string) {
      const stmt = origPrepare.call(this, sql)
      if (/SELECT[\s\S]+FROM\s+editor_content\b/i.test(sql)) {
        const origGet = stmt.get.bind(stmt)
        stmt.get = ((...args: Parameters<typeof stmt.get>) => {
          if (counting) contentReads += 1
          return origGet(...args)
        }) as typeof stmt.get
      }
      return stmt
    }
    try {
      const created = await store.create({ title: 'Initial', notes: '# Body\nLine 2' })
      const db = await store.sqlite()

      // Metadata-only update: exactly 1 content read (eliminates redundant pre+post double full-content read)
      counting = true
      contentReads = 0
      const renamed = await store.update(created.id, { title: 'Renamed' })
      assert.equal(renamed.title, 'Renamed')
      assert.equal(renamed.notes, '# Body\nLine 2')
      assert.equal(contentReads, 1)

      // persistContent: false update: 0 content reads
      contentReads = 0
      const metaOnly = await store.update(created.id, { updatedAt: Date.now() + 10 }, { persistContent: false })
      assert.equal(metaOnly.title, 'Renamed')
      assert.equal(contentReads, 0)

      db.close()
    } finally {
      proto.prepare = origPrepare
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
    const store = new PagesStore(fs, join(dir, 'assets'))
    await store.create({
      title: 'With Block',
      notes: ':::editorBlock {kind=sandbox plugin=page-sandbox id=blk11111}\n<div>hi</div>\n:::\n',
    })
    const index = new PageBlocksIndex(store, { syncFreshMs: 5_000 })
    const col = pageBlocksCollection(store, index)
    const db = await store.sqlite()

    let fullScans = 0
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

    db.close()
  })

  it('sql-query caches hasTable(db, name) per DatabaseSync handle without re-querying sqlite_master', () => {
    const dir = makeTempDir('biu-sql-table-cache-')
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'), { foreignKeys: false })
    try {
      db.prepare(
        `INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at)
         VALUES ('p1', 'Hello World', NULL, '[]', '', 1000, 2000)`,
      ).run()

      let masterChecks = 0
      spySqlitePrepare(
        (sql) => {
          if (sql.includes('sqlite_master')) masterChecks += 1
        },
        () => {
          const r1 = queryPagesListPage(db, {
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
            queryPagesListPage(db, {
              q: 'Hello',
              tagId: 'tag-1',
              filter: { 'tag::tag-1::status': 'open' },
              sortField: 'updatedAt',
              sortDir: 'desc',
              limit: 10,
              offset: 0,
            })
            queryPagesGroupPage(db, { field: 'tag::tag-1::status', tagId: 'tag-1' })
          }
          assert.equal(masterChecks, afterFirst)
        },
      )
    } finally {
      db.close()
    }
  })
})
