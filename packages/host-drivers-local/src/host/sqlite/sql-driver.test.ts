import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import {
  getSharedSqlitePoolStatsSnapshot,
  getSharedSqliteReadPoolStatsSnapshot,
} from '@biu/host-storage/sql-observer'
import { peekSharedSqliteReadPoolStats } from '@biu/host-drivers-local'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { sharedSqlitePoolStats } from './sqlite-pool.ts'

test('SqliteAsyncDriver supports CRUD, typed params, transactions, rollback, and healthCheck', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sql-driver-sqlite-'))
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })

  assert.equal(driver.driver, 'sqlite')
  assert.equal(driver.dialect, 'sqlite')
  assert.equal(driver.isDistributed, false)

  const health = await driver.healthCheck()
  assert.equal(health.ok, true)
  assert.equal(health.dialect, 'sqlite')
  assert.ok(health.latencyMs >= 0)

  await driver.execRaw(`
    CREATE TABLE IF NOT EXISTS test_items (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 0,
      payload BLOB,
      created_at INTEGER NOT NULL
    )
  `)

  const createdAt = new Date('2026-01-01T00:00:00.000Z')
  const ins = await driver.execute(
    'INSERT INTO test_items (id, title, active, payload, created_at) VALUES (?, ?, ?, ?, ?)',
    ['a1', 'Hello', true, Buffer.from([1, 2, 3]), createdAt],
  )
  assert.equal(ins.changes, 1)

  const one = await driver.queryOne<{ id: string; title: string; active: number; created_at: number }>(
    'SELECT id, title, active, created_at FROM test_items WHERE id = ?',
    ['a1'],
  )
  assert.ok(one)
  assert.equal(one.title, 'Hello')
  assert.equal(one.active, 1)
  assert.equal(one.created_at, createdAt.getTime())

  assert.equal(await driver.queryOne('SELECT id FROM test_items WHERE id = ?', ['missing']), null)

  // Commit transaction
  const txResult = await driver.transaction(async (tx) => {
    assert.equal(tx.dialect, 'sqlite')
    await tx.execute('INSERT INTO test_items (id, title, active, created_at) VALUES (?, ?, ?, ?)', ['tx1', 'Committed', true, 100])
    const found = await tx.queryOne<{ title: string }>('SELECT title FROM test_items WHERE id = ?', ['tx1'])
    return found?.title
  })
  assert.equal(txResult, 'Committed')

  // Rollback transaction on error
  await assert.rejects(
    driver.transaction(async (tx) => {
      await tx.execute('INSERT INTO test_items (id, title, active, created_at) VALUES (?, ?, ?, ?)', ['tx2', 'RolledBack', false, 200])
      throw new Error('boom rollback')
    }),
    /boom rollback/,
  )
  assert.equal(await driver.queryOne('SELECT id FROM test_items WHERE id = ?', ['tx2']), null)

  // Concurrent async transactions serialize cleanly without SQLite nested-tx failure
  const [r1, r2] = await Promise.all([
    driver.transaction(async (tx) => {
      await new Promise((r) => setTimeout(r, 15))
      await tx.execute('INSERT INTO test_items (id, title, active, created_at) VALUES (?, ?, ?, ?)', ['c1', 'C1', true, 1])
      return 'c1'
    }),
    driver.transaction(async (tx) => {
      await new Promise((r) => setTimeout(r, 5))
      await tx.execute('INSERT INTO test_items (id, title, active, created_at) VALUES (?, ?, ?, ?)', ['c2', 'C2', true, 2])
      return 'c2'
    }),
  ])
  assert.deepEqual([r1, r2], ['c1', 'c2'])
  const all = await driver.query<{ id: string }>('SELECT id FROM test_items ORDER BY id')
  assert.deepEqual(
    all.map((r) => r.id),
    ['a1', 'c1', 'c2', 'tx1'],
  )

  await driver.close()
  const afterClose = await driver.healthCheck()
  assert.equal(afterClose.ok, false)
  assert.equal(afterClose.dialect, 'sqlite')
})

test('sql-observer snapshot providers reflect registered SQLite pool and read-pool stats', () => {
  assert.deepEqual(getSharedSqlitePoolStatsSnapshot(), sharedSqlitePoolStats())
  assert.deepEqual(getSharedSqliteReadPoolStatsSnapshot(), peekSharedSqliteReadPoolStats())
})
