import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { closeAllSharedSqliteConnections, setSqliteObserver } from '@biu/host-drivers-local/sqlite-raw'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { SqlProfiler } from '@biu/host-observability'
import { TagStore } from './tags-store.ts'
import { SavedViewsStore } from './saved-views.ts'
import { PageRevisionStore } from './page-revisions-store.ts'
import { shareInflight, selectTreeRootRows } from './db-query-helpers.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  setSqliteObserver(null)
  closeAllSharedSqliteConnections()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('core-file-system stress, chaos & perf regressions', () => {
  it('1. shareInflight does not trigger UnhandledPromiseRejection when run() rejects or throws synchronously', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const map = new Map<string, Promise<string>>()
      await expect(
        shareInflight(map, 'k1', async () => {
          throw new Error('async-boom')
        }),
      ).rejects.toThrow('async-boom')

      await expect(
        shareInflight(map, 'k2', () => {
          throw new Error('sync-boom')
        }),
      ).rejects.toThrow('sync-boom')

      // Flush microtasks & macrotasks so any unhandledRejection fires
      await new Promise((r) => setTimeout(r, 20))
      expect(unhandled).toEqual([])
      expect(map.size).toBe(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('2. SavedViewsStore.flushAsync works inside an active outer SQLite transaction without crashing or rolling back outer tx', async () => {
    const dir = makeTempDir('biu-savedviews-tx-')
    const dbPath = join(dir, 'biu.sqlite')
    const driver = new SqliteAsyncDriver({ path: dbPath })
    const store = new SavedViewsStore().setSqlDriver(driver)

    // Inside an outer transaction, ensureSeedViews + flushAsync uses nested SAVEPOINT safely
    await driver.transaction(async (tx) => {
      await tx.execute(
        'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)',
        ['p_outer', 'Outer Page', '[]', '', 1000, 1000],
      )
      store.ensureSeedViews('/pages', { path: '/pages', label: 'Pages' })
      await store.flushAsync()
    })

    const row = await driver.queryOne<{ id?: string }>('SELECT id FROM pages WHERE id = ?', ['p_outer'])
    expect(row?.id).toBe('p_outer')
    expect(store.viewsFor('/pages').length).toBeGreaterThan(0)
    await driver.close()
  })

  it('3. TagStore.ensureGroupIndexAsync avoids N+1 tag lookups and redundant per-row DELETEs on 1000 records', async () => {
    const dir = makeTempDir('biu-tag-group-n1-')
    const dbPath = join(dir, 'biu.sqlite')
    const driver = new SqliteAsyncDriver({ path: dbPath })
    const store = new TagStore().setSqlDriver(driver, { ownsDriver: true })
    await store.upsertAsync({
      id: 'tag-1',
      label: 'Task',
      fields: [{ key: 'labels', label: 'Labels', type: 'multi-select' }],
    })

    await driver.transaction(async (tx) => {
      for (let i = 0; i < 1000; i += 1) {
        const id = `p_${i}`
        const tagJson = JSON.stringify({
          tags: ['tag-1'],
          values: { 'tag-1': { labels: [`L${i % 10}`, `G${i % 5}`] } },
        })
        await tx.execute('INSERT INTO tag_stamps (tag_id, collection, record_id, title) VALUES (?, ?, ?, ?)', [
          'tag-1',
          '/pages',
          id,
          `Page ${i}`,
        ])
        await tx.execute('INSERT INTO tag_record_values (collection, record_id, tag_json) VALUES (?, ?, ?)', [
          '/pages',
          id,
          tagJson,
        ])
      }
    })

    const profiler = new SqlProfiler({ slowSqlMs: 5 })
    setSqliteObserver((ev) => profiler.record(ev))

    const t0 = performance.now()
    const ok = await store.ensureGroupIndexAsync('/pages', 'tag::tag-1::labels')
    const elapsedMs = performance.now() - t0
    const snap = profiler.getSnapshot()

    console.log('[METRIC TagStore.ensureGroupIndexAsync 1000 rows]', {
      ok,
      totalQueries: snap.totalQueries,
      elapsedMs: Math.round(elapsedMs * 100) / 100,
      topHotSql: (snap.topHotSql ?? []).slice(0, 4).map((q) => ({ fp: q.fingerprint.slice(0, 60), count: q.count })),
    })

    expect(ok).toBe(true)
    // Before fix: ~4000+ SQL queries (1000 tag SELECTs + 1000 redundant DELETEs + 2000 single-row INSERTs)
    // After fix: batched inserts -> < 100 SQL queries total!
    expect(snap.totalQueries).toBeLessThan(100)
    await store.dispose()
  })

  it('4. TagStore.migrateRecordBagKeys avoids O(N) full-table scan and unwrapped WAL commits', async () => {
    const dir = makeTempDir('biu-tag-rename-n1-')
    const dbPath = join(dir, 'biu.sqlite')
    const driver = new SqliteAsyncDriver({ path: dbPath })
    const store = new TagStore().setSqlDriver(driver, { ownsDriver: true })
    await store.upsertAsync({
      id: 'tag-1',
      label: 'Project',
      fields: [{ key: 'old_k', label: 'Status', type: 'select' }],
    })
    await store.upsertAsync({
      id: 'tag-2',
      label: 'Other',
      fields: [{ key: 'x', label: 'X', type: 'string' }],
    })

    await driver.transaction(async () => {
      // 200 records with tag-1, 800 unrelated records with tag-2
      for (let i = 0; i < 200; i += 1) {
        await store.writeRecordTagAsync('/pages', `p1_${i}`, { tags: ['tag-1'], values: { 'tag-1': { old_k: 'active' } } }, `P1 ${i}`)
      }
      for (let i = 0; i < 800; i += 1) {
        await store.writeRecordTagAsync('/pages', `p2_${i}`, { tags: ['tag-2'], values: { 'tag-2': { x: 'val' } } }, `P2 ${i}`)
      }
    })

    const profiler = new SqlProfiler({ slowSqlMs: 5 })
    setSqliteObserver((ev) => profiler.record(ev))

    const t0 = performance.now()
    // Rename old_k -> new_k (same label 'Status')
    await store.upsertAsync({
      id: 'tag-1',
      label: 'Project',
      fields: [{ key: 'new_k', label: 'Status', type: 'select' }],
    })
    const elapsedMs = performance.now() - t0
    const snap = profiler.getSnapshot()

    console.log('[METRIC TagStore rename field across 1000 records]', {
      totalQueries: snap.totalQueries,
      elapsedMs: Math.round(elapsedMs * 100) / 100,
    })

    // Verify migrated
    const migrated = await store.recordTagAsync('/pages', 'p1_0')
    expect(migrated?.values['tag-1']?.new_k).toBe('active')
    expect(migrated?.values['tag-1']?.old_k).toBeUndefined()
    // Verify no repeated SELECT FROM tags storm (200x list() misses!)
    const tagListScans = (snap.topHotSql ?? [])
      .filter((q) => /FROM tags t/i.test(q.fingerprint))
      .reduce((s, q) => s + q.count, 0)
    expect(tagListScans).toBeLessThan(10)
    await store.dispose()
  })

  it('5. selectTreeRootRows handles 2000 disjoint 2-node cycles in linear O(N) time', () => {
    const rows: Array<{ id: string; parentId: string }> = []
    for (let i = 0; i < 2000; i += 1) {
      rows.push({ id: `a_${i}`, parentId: `b_${i}` })
      rows.push({ id: `b_${i}`, parentId: `a_${i}` })
    }
    const t0 = performance.now()
    const roots = selectTreeRootRows(rows, 'parentId')
    const elapsedMs = performance.now() - t0
    console.log('[METRIC selectTreeRootRows 2000 cycles]', { roots: roots.length, elapsedMs: Math.round(elapsedMs * 100) / 100 })
    expect(roots).toHaveLength(2000)
    expect(elapsedMs).toBeLessThan(50)
  })

  it('6. PageRevisionStore handles 160 revisions (exceeding MAX_REVISIONS_PER_PAGE=150) cleanly and materializes oldest kept row', async () => {
    const dir = makeTempDir('biu-revisions-stress-')
    const dbPath = join(dir, 'biu.sqlite')
    const driver = new SqliteAsyncDriver({ path: dbPath })
    const revStore = new PageRevisionStore()
    const actor = { kind: 'user' as const, id: 'u1', name: 'Alice' }

    const t0 = performance.now()
    for (let i = 1; i <= 165; i += 1) {
      await revStore.recordAsync(driver, {
        recordId: 'p_1',
        op: i === 1 ? 'create' : 'content',
        actor,
        title: `Title ${i}`,
        body: `Line 1\nRevision content number ${i}\nFooter`,
        fields: { title: `Title ${i}` },
        now: 1_000_000 + i * 600_000, // beyond coalesce window
      })
    }
    const elapsedMs = performance.now() - t0
    console.log('[METRIC PageRevisionStore x165]', { elapsedMs: Math.round(elapsedMs * 100) / 100 })

    const listed = await revStore.listAsync(driver, 'p_1', { limit: 200 })
    expect(listed.total).toBe(150)
    const oldest = listed.items[listed.items.length - 1]!
    const detail = await revStore.getAsync(driver, 'p_1', oldest.id)
    expect(detail?.body).toContain(`Revision content number ${oldest.version}`)
  })
})
