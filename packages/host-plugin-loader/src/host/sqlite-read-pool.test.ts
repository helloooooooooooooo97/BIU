/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, test } from 'vitest'
import { SqliteReadPool } from './sqlite-read-pool.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('SqliteReadPool (piscina worker_threads)', () => {
  test('executes concurrent read-only queries, FTS5 search, and batches off-main-thread while blocking writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-read-pool-'))
    dirs.push(dir)
    const dbPath = join(dir, 'test.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec(`
      CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL);
      CREATE VIRTUAL TABLE docs_fts USING fts5(title, body, content='docs', content_rowid='id');
    `)
    const insert = db.prepare('INSERT INTO docs (id, title, body) VALUES (?, ?, ?)')
    const insertFts = db.prepare('INSERT INTO docs_fts (rowid, title, body) VALUES (?, ?, ?)')
    for (let i = 1; i <= 50; i += 1) {
      const title = `Document ${i}`
      const body = i % 5 === 0 ? `piscina worker sqlite performance benchmark ${i}` : `regular note ${i}`
      insert.run(i, title, body)
      insertFts.run(i, title, body)
    }
    db.close()

    const pool = new SqliteReadPool({ minThreads: 1, maxThreads: 2 })
    try {
      // 1. Concurrent read queries + FTS5 full-text search
      const [allMatches, singleRow, batchRes] = await Promise.all([
        pool.queryAll<{ id: number; title: string }>(
          dbPath,
          'SELECT d.id, d.title FROM docs_fts f JOIN docs d ON d.id = f.rowid WHERE docs_fts MATCH ? ORDER BY d.id ASC',
          ['piscina'],
        ),
        pool.queryOne<{ cnt: number }>(dbPath, 'SELECT COUNT(*) AS cnt FROM docs'),
        pool.queryBatch(dbPath, [
          { sql: 'SELECT id, title FROM docs WHERE id = ?', params: [10], single: true },
          { sql: 'SELECT id FROM docs WHERE id <= ? ORDER BY id ASC', params: [3] },
        ]),
      ])

      assert.equal(allMatches.length, 10)
      assert.equal(allMatches[0]?.id, 5)
      assert.equal(singleRow?.cnt, 50)
      assert.deepEqual(batchRes[0], { id: 10, title: 'Document 10' })
      assert.deepEqual(batchRes[1], [{ id: 1 }, { id: 2 }, { id: 3 }])

      // 2. Strict read-only enforcement rejects write attempts
      await assert.rejects(
        () => pool.queryAll(dbPath, "INSERT INTO docs (id, title, body) VALUES (999, 'bad', 'write')"),
        /readonly/i,
      )

      const stats = pool.stats()
      assert.ok(stats.completed >= 4)
      assert.equal(stats.destroyed, false)
    } finally {
      await pool.destroy()
      assert.equal(pool.stats().destroyed, true)
    }

    await assert.rejects(() => pool.queryOne(dbPath, 'SELECT 1'), /destroyed/)
  })
})
