import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { closeAllSharedSqliteConnections, setSqliteObserver } from '@biu/host-drivers-local/sqlite-raw'
import { runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { SqlProfiler } from '@biu/host-observability'
import { queryPagesListPageAsync } from './sql-query-async.ts'
import { PagesStore, type WorkspaceFs } from './store.ts'
import { PageBlocksIndex } from './page-blocks-index.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFs(root: string): WorkspaceFs {
  return {
    resolve: (rel: string) => resolve(root, rel),
    read: async (rel: string) => readFileSync(resolve(root, rel), 'utf8'),
    write: async (rel: string, content: string) => {
      writeFileSync(resolve(root, rel), content, 'utf8')
    },
    list: async (rel = '.') => {
      try {
        return readdirSync(resolve(root, rel))
      } catch {
        return []
      }
    },
  }
}

afterEach(() => {
  setSqliteObserver(null)
  closeAllSharedSqliteConnections()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('core-page stress, concurrency & correctness regressions', () => {
  it('1. queryPagesListPageAsync does not leak stale IDs across two pooled handles to the same DB', async () => {
    const dir = makeTempDir('biu-page-tempid-')
    const dbPath = join(dir, 'biu.sqlite')
    const h1 = openAndMigrateBiu(dbPath)
    const h2 = openAndMigrateBiu(dbPath)
    const d1 = new SqliteAsyncDriver({ db: h1, ownsDb: false })
    const d2 = new SqliteAsyncDriver({ db: h2, ownsDb: false })

    h1.exec('BEGIN IMMEDIATE')
    for (let i = 0; i < 600; i += 1) {
      h1.prepare(
        'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)',
      ).run(`p_${i}`, `Page ${i}`, '[]', '', 1000 + i, 1000 + i)
    }
    h1.exec('COMMIT')

    const idsA = Array.from({ length: 300 }, (_, i) => `p_${i}`)
    const idsB = Array.from({ length: 300 }, (_, i) => `p_${300 + i}`)

    const resA1 = await queryPagesListPageAsync(d1, { ids: idsA, sortField: 'id', sortDir: 'asc', limit: 10, offset: 0 })
    expect(resA1?.total).toBe(300)
    expect(resA1?.rows[0]?.id).toBe('p_0')

    const resB = await queryPagesListPageAsync(d2, { ids: idsB, sortField: 'id', sortDir: 'asc', limit: 10, offset: 0 })
    expect(resB?.total).toBe(300)
    expect(resB?.rows[0]?.id).toBe('p_300')

    const resA2 = await queryPagesListPageAsync(d1, { ids: idsA, sortField: 'id', sortDir: 'asc', limit: 10, offset: 0 })
    expect(resA2?.total).toBe(300)
    expect(resA2?.rows[0]?.id).toBe('p_0')
    expect(resA2?.rows.every((r) => idsA.includes(String(r.id)))).toBe(true)

    h1.close()
    h2.close()
  })

  it('2. $treeRoot SQL pushdown does not vanish cyclic parent_id chains (matches in-memory selectTreeRootRows)', async () => {
    const dir = makeTempDir('biu-page-cycle-')
    const dbPath = join(dir, 'biu.sqlite')
    const db = openAndMigrateBiu(dbPath)
    const driver = new SqliteAsyncDriver({ db, ownsDb: false })

    // Create a 2-node cycle A <-> B and a normal root C
    db.prepare(
      'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('p_a', 'Cycle A', 'p_b', '[]', '', 1000, 1000)
    db.prepare(
      'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('p_b', 'Cycle B', 'p_a', '[]', '', 1001, 1001)
    db.prepare(
      'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)',
    ).run('p_c', 'Normal Root', '[]', '', 1002, 1002)

    const res = await queryPagesListPageAsync(driver, {
      filter: { $treeRoot: 'parentId' },
      sortField: 'id',
      sortDir: 'asc',
      limit: 20,
      offset: 0,
    })
    db.close()

    // Normal root p_c + 1 cycle root from {p_a, p_b} must be returned (total = 2), NOT 1!
    expect(res?.total).toBe(2)
    expect(res?.rows.map((r) => r.id)).toContain('p_c')
    expect(res?.rows.some((r) => r.id === 'p_a' || r.id === 'p_b')).toBe(true)
  })

  it('3. PagesStore.list(ids) handles >1000 IDs cleanly via chunking without SQL variable overflow or stmt thrash', async () => {
    const dir = makeTempDir('biu-page-listids-')
    const rootDriver = new SqliteAsyncDriver({ path: join(dir, '.biu/biu.sqlite') })
    const store = new PagesStore(makeFs(dir), join(dir, '.biu/assets'), undefined, rootDriver)
    try {
      const driver = await store.ensureDriverForWorkspace()
      const allIds: string[] = []
      await driver.transaction(async (tx) => {
        for (let i = 0; i < 1500; i += 1) {
          const id = `pg_${String(i).padStart(4, '0')}`
          allIds.push(id)
          await tx.execute(
            'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)',
            [id, `Title ${i}`, '[]', '', 1000 + i, 1000 + i],
          )
        }
      })

      // Pass 1500 IDs (and also test 35000 IDs with duplicates/non-existent to exceed SQLITE_MAX_VARIABLE_NUMBER=32766)
      const hugeIds = [...allIds, ...Array.from({ length: 34000 }, (_, i) => `missing_${i}`)]
      const t0 = performance.now()
      const rows = await store.list(hugeIds)
      const elapsedMs = performance.now() - t0
      console.log('[METRIC PagesStore.list(35500 ids)]', { found: rows.length, elapsedMs: Math.round(elapsedMs * 100) / 100 })
      expect(rows).toHaveLength(1500)
      expect(rows[0]?.id).toBe('pg_0000')
      expect(rows[1499]?.id).toBe('pg_1499')
    } finally {
      await rootDriver.close()
    }
  })

  it('4. PageBlocksIndex isolates syncIfStale freshness per workspace shard', async () => {
    const dir = makeTempDir('biu-pbi-ws-')
    mkdirSync(join(dir, '.biu/assets'), { recursive: true })
    const driver = new SqliteAsyncDriver({ path: join(dir, '.biu/biu.sqlite') })
    const store = new PagesStore(makeFs(dir), join(dir, '.biu/assets'), undefined, driver)
    const index = new PageBlocksIndex(store, { syncFreshMs: 60_000 })

    try {
      // Create a block in workspace B
      await runWithRequestWorkspace('ws-b', async () => {
        await store.create({
          id: 'p_b1',
          title: 'WS B Page',
          notes: ':::editorBlock {kind=sandbox plugin=page-sandbox id=blk00001}\n<div>hi</div>\n:::\n',
        })
      })
      // Sync workspace A first (empty workspace)
      await runWithRequestWorkspace('ws-a', async () => {
        const resA = await index.syncIfStale()
        expect(resA.scanned).toBe(0)
      })
      // Immediately call syncIfStale in workspace B — MUST NOT be skipped because workspace A just synced!
      await runWithRequestWorkspace('ws-b', async () => {
        const resB = await index.syncIfStale()
        expect(resB.scanned).toBe(1)
        const listB = await index.list()
        expect(listB.length).toBe(1)
      })
    } finally {
      await driver.close()
    }
  })

  it('5. PageBlocksIndex.hydrateRecords batches editor_content fetches instead of N+1 queries', async () => {
    const dir = makeTempDir('biu-pbi-hydrate-')
    mkdirSync(join(dir, '.biu/assets'), { recursive: true })
    const driver = new SqliteAsyncDriver({ path: join(dir, '.biu/biu.sqlite') })
    const store = new PagesStore(makeFs(dir), join(dir, '.biu/assets'), undefined, driver)
    const index = new PageBlocksIndex(store, { hotLimit: 100, warmLimit: 100 })

    try {
      for (let i = 0; i < 40; i += 1) {
        await store.create({
          id: `p_${i}`,
          title: `Page ${i}`,
          notes: `:::editorBlock {kind=sandbox plugin=page-sandbox id=blk${String(i).padStart(5, '0')}}\n<div>${i}</div>\n:::\n`,
        })
      }
      await index.sync()
      const rawRows = await index.list()
      expect(rawRows).toHaveLength(40)

      const profiler = new SqlProfiler({ slowSqlMs: 5 })
      setSqliteObserver((ev) => profiler.record(ev))
      const hydrated = await index.hydrateRecords(rawRows)
      const snap = profiler.getSnapshot()

      console.log('[METRIC PageBlocksIndex.hydrateRecords x40]', {
        hydrated: hydrated.length,
        totalQueries: snap.totalQueries,
      })
      expect(hydrated).toHaveLength(40)
      // Before fix: 40+ individual readEditorDocRecord SQL queries; After fix: 1 batched IN (...) query!
      expect(snap.totalQueries).toBeLessThanOrEqual(4)
    } finally {
      await driver.close()
    }
  })
})
