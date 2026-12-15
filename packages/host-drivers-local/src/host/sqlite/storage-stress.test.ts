import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { SqliteAsyncDriver, SqliteReadPool } from '@biu/host-drivers-local'
import {
  openPooledSqlite,
  closeAllSharedSqliteConnections,
  setSqliteObserver,
  sharedSqlitePoolStats,
} from './sqlite.ts'
import { openAndMigrateBiu } from './biu-migrate.ts'
import { writeEditorContentAsync, extractContentMentions } from '@biu/host-storage/editor-content'
import { gcCasAssetsAsync } from '@biu/host-storage/gc'
import { SqlProfiler } from '@biu/host-observability'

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

describe('host-storage stress & chaos regressions', () => {
  it('1. gcCasAssetsAsync does not perform O(D*N) full DB scans when deleting many doomed assets', async () => {
    const dir = makeTempDir('biu-gc-stress-')
    const dbPath = join(dir, 'biu.sqlite')
    const assetsDir = join(dir, 'assets')
    const hashDir = join(assetsDir, 'hash')
    mkdirSync(hashDir, { recursive: true })

    const db = openAndMigrateBiu(dbPath)
    // Seed 200 pages with editor_content
    db.exec('BEGIN IMMEDIATE')
    for (let i = 0; i < 200; i += 1) {
      db.prepare('INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)')
        .run(`p_${i}`, `Page ${i}`, '[]', '', 1000 + i, 1000 + i)
      db.prepare('INSERT INTO editor_content (collection, record_id, body, updated_at, version, format, doc_json) VALUES (?, ?, ?, ?, 1, ?, ?)')
        .run('/pages', `p_${i}`, `Some content for page ${i}`, 1000 + i, 'markdown', '')
    }
    db.exec('COMMIT')

    // Create 40 doomed CAS assets and 200 live-referenced CAS assets (so fuseRatio 0.2 doesn't trigger: 40/240 = 0.167)
    const now = Date.now()
    const oldTs = now - 40 * 24 * 60 * 60 * 1000
    db.exec('BEGIN IMMEDIATE')
    for (let i = 0; i < 200; i += 1) {
      const hex = i.toString(16).padStart(64, 'a')
      const name = `${hex}.png`
      const shard = join(hashDir, hex.slice(0, 2), hex.slice(2, 4))
      mkdirSync(shard, { recursive: true })
      writeFileSync(join(shard, name), Buffer.from(`live-${i}`))
      db.prepare('INSERT INTO content_refs (collection, record_id, name, source) VALUES (?, ?, ?, ?)').run('/pages', `p_${i}`, name, 'content')
    }
    db.exec('CREATE TABLE IF NOT EXISTS gc_candidates (name TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL)')
    for (let i = 0; i < 40; i += 1) {
      const hex = i.toString(16).padStart(64, 'b')
      const name = `${hex}.png`
      const shard = join(hashDir, hex.slice(0, 2), hex.slice(2, 4))
      mkdirSync(shard, { recursive: true })
      const fpath = join(shard, name)
      writeFileSync(fpath, Buffer.from(`doomed-${i}`))
      utimesSync(fpath, oldTs / 1000, oldTs / 1000)
      db.prepare('INSERT INTO gc_candidates (name, first_seen, last_seen) VALUES (?, ?, ?)').run(name, oldTs, oldTs)
    }
    db.exec('COMMIT')

    const profiler = new SqlProfiler({ slowSqlMs: 5 })
    setSqliteObserver((ev) => profiler.record(ev))

    const t0 = performance.now()
    const sql = new SqliteAsyncDriver({ db, path: dbPath, ownsDb: false, migrate: false })
    const result = await gcCasAssetsAsync({ sql, assetsDir, dataDir: dir, now })
    const elapsedMs = performance.now() - t0
    const snap = profiler.getSnapshot()

    db.close()

    console.log('[METRIC gcCasAssetsAsync]', {
      deleted: result.deleted.length,
      fused: result.fused,
      totalQueries: snap.totalQueries,
      elapsedMs: Math.round(elapsedMs * 100) / 100,
    })

    expect(result.fused).toBe(false)
    expect(result.deleted.length).toBe(40)
    // With O(D*N) bug, 40 doomed files * ~15 queries per liveAssetNames = 600+ SQL queries!
    expect(snap.totalQueries).toBeLessThan(120)
  })

  it('2. extractContentMentions does not exhibit O(M^2) regex reentrancy on long lines with many mentions', () => {
    const parts: string[] = []
    for (let i = 0; i < 80; i += 1) {
      parts.push(`padding text segment ${i} [@ id="page/p_${i}"]`)
    }
    const longLine = parts.join(' | ')
    const t0 = performance.now()
    const mentions = extractContentMentions(longLine)
    const elapsedMs = performance.now() - t0
    console.log('[METRIC extractContentMentions]', { count: mentions.length, elapsedMs: Math.round(elapsedMs * 100) / 100 })
    expect(mentions).toHaveLength(80)
    // Verify order & correctness
    expect(mentions[0]!.targetId).toBe('p_0')
    expect(mentions[79]!.targetId).toBe('p_79')
    expect(elapsedMs).toBeLessThan(50)
  })

  it('3. openPooledSqlite closes raw handle when migrate throws (no leak) and guards closed shared handles', () => {
    const dir = makeTempDir('biu-pool-chaos-')
    const dbPath = join(dir, 'fail.sqlite')

    expect(() =>
      openPooledSqlite(dbPath, undefined, () => {
        throw new Error('boom-migrate')
      }),
    ).toThrow('boom-migrate')
    expect(sharedSqlitePoolStats().connections).toBe(0)

    const h1 = openPooledSqlite(dbPath, undefined, (db) => {
      db.exec('CREATE TABLE IF NOT EXISTS t (id TEXT PRIMARY KEY)')
    })
    const h2 = openPooledSqlite(dbPath, undefined, () => {})
    h1.close()
    // Closed handle h1 must not be usable even though h2 keeps the underlying raw connection open!
    expect(() => h1.prepare('SELECT 1').get()).toThrow()
    expect(h2.prepare('SELECT 1 AS ok').get()).toEqual({ ok: 1 })
    h2.close()
    expect(sharedSqlitePoolStats().connections).toBe(0)
  })

  it('4. SqliteReadPool detects replaced/recreated DB file inode instead of serving stale deleted data', async () => {
    const dir = makeTempDir('biu-readpool-inode-')
    const dbPath = join(dir, 'data.sqlite')

    const db1 = openPooledSqlite(dbPath, undefined, (d) => {
      d.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)')
      d.prepare('INSERT INTO kv VALUES (?, ?)').run('ver', 'v1')
    })
    db1.close()

    const pool = new SqliteReadPool({ minThreads: 1, maxThreads: 1 })
    try {
      const r1 = await pool.queryOne<{ v: string }>(dbPath, 'SELECT v FROM kv WHERE k = ?', ['ver'])
      expect(r1?.v).toBe('v1')

      // Delete and recreate DB file at same path (new inode!)
      rmSync(dbPath, { force: true })
      rmSync(`${dbPath}-wal`, { force: true })
      rmSync(`${dbPath}-shm`, { force: true })
      const db2 = openPooledSqlite(dbPath, undefined, (d) => {
        d.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)')
        d.prepare('INSERT INTO kv VALUES (?, ?)').run('ver', 'v2')
      })
      db2.close()

      const r2 = await pool.queryOne<{ v: string }>(dbPath, 'SELECT v FROM kv WHERE k = ?', ['ver'])
      expect(r2?.v).toBe('v2')
    } finally {
      await pool.destroy()
    }
  })

  it('5. writeEditorContentAsync avoids repeated sqlite_master scans across writes', async () => {
    const dir = makeTempDir('biu-editor-sql-')
    const dbPath = join(dir, 'biu.sqlite')
    const db = openAndMigrateBiu(dbPath)
    const sql = new SqliteAsyncDriver({ db, path: dbPath, ownsDb: false, migrate: false })
    const profiler = new SqlProfiler({ slowSqlMs: 5 })
    setSqliteObserver((ev) => profiler.record(ev))

    // Warmup 1 write
    await writeEditorContentAsync(sql, '/pages', 'p_warm', 'hello world')
    profiler.reset()

    for (let i = 0; i < 50; i += 1) {
      await writeEditorContentAsync(sql, '/pages', `p_${i}`, `hello world ${i}`)
    }
    const snap = profiler.getSnapshot()
    const masterScans = (snap.topHotSql ?? [])
      .filter((q) => /sqlite_master/i.test(q.fingerprint))
      .reduce((sum, q) => sum + q.count, 0)
    await sql.close()
    db.close()

    console.log('[METRIC writeEditorContentAsync x50]', {
      totalQueries: snap.totalQueries,
      masterScans,
    })
    expect(masterScans).toBe(0)
  })
})
