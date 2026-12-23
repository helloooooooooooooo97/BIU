/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { openSqlite } from './sqlite-open.ts'
import { openPooledSqlite, closeAllSharedSqliteConnections } from './sqlite-pool.ts'
import {
  SqliteWalCheckpointer,
  getWalCheckpointerStats,
} from './wal-checkpointer.ts'

const dirs: string[] = []

afterEach(() => {
  closeAllSharedSqliteConnections()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function walSize(dbPath: string): number {
  try {
    return statSync(`${dbPath}-wal`).size
  } catch {
    return 0
  }
}

function seedWalBytes(db: import('node:sqlite').DatabaseSync, rows: number, payloadSize = 4096) {
  db.exec('CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)')
  const payload = 'x'.repeat(payloadSize)
  const ins = db.prepare('INSERT INTO items (body) VALUES (?)')
  db.exec('BEGIN IMMEDIATE')
  for (let i = 0; i < rows; i += 1) {
    ins.run(payload)
  }
  db.exec('COMMIT')
}

test('SqliteWalCheckpointer runs PASSIVE off-main-thread when WAL exceeds threshold and TRUNCATE when idle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-wal-ckpt-'))
  dirs.push(dir)
  const dbPath = join(dir, 'test.sqlite')
  const db = openSqlite(dbPath)
  const ckpt = new SqliteWalCheckpointer({
    intervalMs: 0,
    passiveThresholdBytes: 32 * 1024,
    idleTruncateMs: 1_000,
    idleTruncateBytes: 16 * 1024,
    hardCapBytes: 10 * 1024 * 1024,
    useWorker: true,
  })
  try {
    seedWalBytes(db, 20, 4096)
    const before = walSize(dbPath)
    assert.ok(before > 32 * 1024, `expected WAL > 32KB with autocheckpoint=0, got ${before}`)

    const now = 10_000
    ckpt.register(dbPath, db, now)

    // Active (idle < 1000ms) and WAL > 32KB -> runs PASSIVE via worker thread
    const pass1 = await ckpt.runPass(now + 200)
    assert.equal(pass1.checked, 1)
    assert.equal(pass1.passive, 1)
    assert.equal(pass1.truncate, 0)
    assert.equal(pass1.errors, 0)
    assert.equal(ckpt.stats().passiveCheckpoints, 1)
    assert.equal(ckpt.stats().fallbackCheckpoints, 0)

    // Write more WAL frames then advance time past idleTruncateMs -> runs TRUNCATE and shrinks WAL to 0
    seedWalBytes(db, 10, 4096)
    ckpt.touchWrite(dbPath, db, now + 500)
    assert.ok(walSize(dbPath) > 16 * 1024)

    const pass2 = await ckpt.runPass(now + 2_000)
    assert.equal(pass2.truncate, 1)
    assert.equal(pass2.errors, 0)
    assert.equal(walSize(dbPath), 0, 'TRUNCATE checkpoint must shrink -wal to 0 bytes')
  } finally {
    ckpt.stop()
    db.close()
  }
})

test('SqliteWalCheckpointer 32MB write-path hard cap prevents unbounded WAL growth and respects disable env', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-wal-cap-'))
  dirs.push(dir)
  const dbPath = join(dir, 'cap.sqlite')
  const db = openSqlite(dbPath)
  const ckpt = new SqliteWalCheckpointer({
    intervalMs: 0,
    hardCapBytes: 32 * 1024,
    capCheckWriteInterval: 1,
    capCheckTimeIntervalMs: 0,
    useWorker: false,
  })
  try {
    seedWalBytes(db, 15, 4096)
    assert.ok(walSize(dbPath) >= 32 * 1024)
    ckpt.register(dbPath, db, 1000)

    const triggered = ckpt.touchWrite(dbPath, db, 1001)
    assert.equal(triggered, true, 'touchWrite must trigger hard-cap checkpoint when WAL >= hardCapBytes')
    assert.equal(ckpt.stats().hardCapCheckpoints, 1)
  } finally {
    ckpt.stop()
    db.close()
  }
})

test('openPooledSqlite registers and unregisters DBs with default WAL checkpointer cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-wal-pool-'))
  dirs.push(dir)
  const dbPath = join(dir, 'pooled.sqlite')
  const before = getWalCheckpointerStats().registered
  const db = openPooledSqlite(dbPath, undefined, (raw) => {
    raw.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)')
  })
  assert.equal(getWalCheckpointerStats().registered, before + 1)
  db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run('a', '1')
  db.close()
  assert.equal(getWalCheckpointerStats().registered, before)
})
