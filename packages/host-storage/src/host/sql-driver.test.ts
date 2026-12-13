import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import type { Pool, PoolClient, QueryResult } from 'pg'
import { test } from 'vitest'
import { getSqlDriverPort, type SqlMetricEvent } from '@biu/host-runtime/ports'
import { getSqliteObserver, setSqliteObserver } from './sqlite-pool.ts'
import * as sqlDriverPlugin from './sql-driver.ts'
import {
  PG_SCHEMA_DDL,
  PostgresSqlDriver,
  SqliteAsyncDriver,
  createConfiguredSqlDriver,
  normalizePgParamValue,
  translateSqlForPostgres,
} from './sql-driver.ts'

// ============================================================================
// Lightweight pg.Pool Test Double
// ============================================================================

interface RecordedQuery {
  sql: string
  params: unknown[] | undefined
}

function createMockPgPool(
  handler?: (sql: string, params: unknown[] | undefined) => Partial<QueryResult> | Promise<Partial<QueryResult>>,
) {
  const queries: RecordedQuery[] = []
  const clientReleases: Array<boolean | Error | undefined> = []
  let endCalls = 0

  const runQuery = async (sql: string, params?: unknown[]): Promise<QueryResult> => {
    queries.push({ sql, params })
    const custom = handler ? await handler(sql, params) : undefined
    return {
      command: custom?.command ?? 'OK',
      rowCount: custom?.rowCount ?? (custom?.rows ? custom.rows.length : 0),
      oid: custom?.oid ?? 0,
      fields: custom?.fields ?? [],
      rows: custom?.rows ?? [],
    }
  }

  const pool = {
    on: () => pool,
    query: (sql: string, params?: unknown[]) => runQuery(sql, params),
    connect: async (): Promise<PoolClient> =>
      ({
        query: (sql: string, params?: unknown[]) => runQuery(sql, params),
        release: (err?: boolean | Error) => {
          clientReleases.push(err)
        },
      }) as unknown as PoolClient,
    end: async () => {
      endCalls += 1
    },
  } as unknown as Pool

  return { pool, queries, clientReleases, getEndCalls: () => endCalls }
}

// ============================================================================
// 1. SqliteAsyncDriver Tests
// ============================================================================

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

// ============================================================================
// 2. SQL Translation & Schema Helpers Tests
// ============================================================================

test('translateSqlForPostgres rewrites placeholders, INSERT OR IGNORE, BEGIN IMMEDIATE, and eventsdb while preserving literals & comments', () => {
  const complex = `
    SELECT * FROM eventsdb.events
    WHERE note = 'what? ''really?'' eventsdb.fake'
      AND label = "col?name"
      AND body = $$dollar ? eventsdb.raw$$
      -- line comment with ? and eventsdb.ignored
      AND session_id = ?
      /* block /* nested ? */ comment ? eventsdb.nope */
      AND seq > ?
  `
  const translated = translateSqlForPostgres(complex)
  assert.ok(translated.includes('FROM events.events'))
  assert.ok(translated.includes("'what? ''really?'' eventsdb.fake'"))
  assert.ok(translated.includes('"col?name"'))
  assert.ok(translated.includes('$$dollar ? eventsdb.raw$$'))
  assert.ok(translated.includes('-- line comment with ? and eventsdb.ignored'))
  assert.ok(translated.includes('/* block /* nested ? */ comment ? eventsdb.nope */'))
  assert.ok(translated.includes('AND session_id = $1'))
  assert.ok(translated.includes('AND seq > $2'))
  assert.ok(!translated.includes('$3'))

  assert.equal(
    translateSqlForPostgres('INSERT OR IGNORE INTO content_refs (collection, record_id, name, source) VALUES (?, ?, ?, ?)'),
    'INSERT INTO content_refs (collection, record_id, name, source) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
  )
  assert.equal(
    translateSqlForPostgres('INSERT OR IGNORE INTO items (id, title) VALUES (?, ?) RETURNING id'),
    'INSERT INTO items (id, title) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id',
  )
  assert.equal(
    translateSqlForPostgres('INSERT OR IGNORE INTO items (id) VALUES (?) ON CONFLICT (id) DO NOTHING'),
    'INSERT INTO items (id) VALUES ($1) ON CONFLICT (id) DO NOTHING',
  )
  assert.equal(translateSqlForPostgres('BEGIN IMMEDIATE;'), 'BEGIN;')
  assert.equal(translateSqlForPostgres('BEGIN EXCLUSIVE'), 'BEGIN')
  assert.equal(translateSqlForPostgres('SELECT * FROM my_eventsdb.items WHERE id = ?'), 'SELECT * FROM my_eventsdb.items WHERE id = $1')
})

test('translateSqlForPostgres rewrites INSERT OR REPLACE, json_each, json_extract, COLLATE NOCASE, instr, CAST AS INTEGER, temp/WITHOUT ROWID, CROSS JOIN ON, and FTS5 DDL', () => {
  // INSERT OR REPLACE with explicit columns
  assert.equal(
    translateSqlForPostgres('INSERT OR REPLACE INTO collab_state (key, value) VALUES (?, ?)'),
    'INSERT INTO collab_state (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
  )
  // INSERT OR REPLACE omitting column list (uses PG_SCHEMA_DDL metadata)
  assert.equal(
    translateSqlForPostgres('INSERT OR REPLACE INTO tag_group_fields VALUES (?, ?, ?)'),
    'INSERT INTO tag_group_fields (collection, field, signature) VALUES ($1, $2, $3) ON CONFLICT (collection, field) DO UPDATE SET signature = EXCLUDED.signature',
  )
  // json_each subquery & aliased table function + CROSS JOIN ... ON
  const groupQuery = translateSqlForPostgres(
    'SELECT v.value AS key, COUNT(*) AS total FROM json_each(?) a CROSS JOIN tag_group_values v ON a.value = v.record_id WHERE v.collection = ? GROUP BY v.value',
  )
  assert.ok(groupQuery.includes('FROM jsonb_array_elements_text(($1)::jsonb) AS a(value)'))
  assert.ok(groupQuery.includes('INNER JOIN tag_group_values v ON a.value = v.record_id'))
  assert.ok(groupQuery.includes('WHERE v.collection = $2'))

  const inJsonEach = translateSqlForPostgres('SELECT id FROM notices n WHERE n.id IN (SELECT value FROM json_each(?))')
  assert.ok(inJsonEach.includes('SELECT jsonb_array_elements_text(($1)::jsonb) AS value'))

  // json_extract + CAST AS BIGINT + COLLATE NOCASE
  const sessionOrder = translateSqlForPostgres(
    "SELECT id FROM agents a WHERE json_extract(a.config_json, '$.provider') = ? ORDER BY COALESCE(CAST(json_extract(a.config_json, '$.createdAt') AS INTEGER), a.updated_at) DESC, a.title COLLATE NOCASE ASC",
  )
  assert.ok(sessionOrder.includes("#>> '{provider}') = $1"))
  assert.ok(sessionOrder.includes('AS BIGINT)'))
  assert.ok(sessionOrder.includes('lower(a.title) ASC'))

  // COLLATE NOCASE in keyset comparison lowercases both sides
  const keyset = translateSqlForPostgres('SELECT id FROM pages p WHERE (p.title COLLATE NOCASE > ? OR (p.title COLLATE NOCASE = ? AND p.id > ?))')
  assert.ok(keyset.includes('lower(p.title) > lower($1)'))
  assert.ok(keyset.includes('lower(p.title) = lower($2)'))

  // instr -> strpos, temp. -> pg_temp., WITHOUT ROWID stripped
  assert.equal(
    translateSqlForPostgres('CREATE TEMP TABLE IF NOT EXISTS _biu_pushdown_ids (id TEXT PRIMARY KEY) WITHOUT ROWID'),
    'CREATE TEMP TABLE IF NOT EXISTS _biu_pushdown_ids (id TEXT PRIMARY KEY)',
  )
  assert.equal(translateSqlForPostgres('DELETE FROM temp._biu_pushdown_ids'), 'DELETE FROM pg_temp._biu_pushdown_ids')
  assert.ok(translateSqlForPostgres("SELECT 1 FROM events e WHERE instr(e.event_json, '\"partial\":true') > 0").includes('strpos(e.event_json,'))

  // FTS5 virtual table and trigger DDL safely no-op
  assert.equal(
    translateSqlForPostgres("CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(id UNINDEXED, title, body, tokenize='trigram')"),
    'SELECT 1 WHERE FALSE',
  )
  assert.equal(translateSqlForPostgres('DROP TRIGGER IF EXISTS pages_fts_ai'), 'SELECT 1 WHERE FALSE')
})

test('PG_SCHEMA_DDL mirrors BIU core tables and events schema idempotently', () => {
  const requiredTables = [
    'CREATE SCHEMA IF NOT EXISTS events',
    'CREATE TABLE IF NOT EXISTS events.events',
    'CREATE TABLE IF NOT EXISTS accounts',
    'CREATE TABLE IF NOT EXISTS workspaces',
    'CREATE TABLE IF NOT EXISTS workspace_members',
    'CREATE TABLE IF NOT EXISTS auth_sessions',
    'CREATE TABLE IF NOT EXISTS resource_policies',
    'CREATE TABLE IF NOT EXISTS record_grants',
    'CREATE TABLE IF NOT EXISTS resource_activations',
    'CREATE TABLE IF NOT EXISTS agents',
    'CREATE TABLE IF NOT EXISTS pages',
    'CREATE TABLE IF NOT EXISTS editor_content',
    'CREATE TABLE IF NOT EXISTS attachments',
    'CREATE TABLE IF NOT EXISTS content_refs',
    'CREATE TABLE IF NOT EXISTS channels',
    'CREATE TABLE IF NOT EXISTS channel_messages',
    'CREATE TABLE IF NOT EXISTS channel_members',
    'CREATE TABLE IF NOT EXISTS notices',
    'CREATE TABLE IF NOT EXISTS content_turns',
    'CREATE TABLE IF NOT EXISTS session_execution_leases',
  ]
  for (const snippet of requiredTables) {
    assert.ok(PG_SCHEMA_DDL.includes(snippet), `PG_SCHEMA_DDL missing: ${snippet}`)
  }
})

// ============================================================================
// 3. PostgresSqlDriver Direct Unit Tests (Mocked pg.Pool)
// ============================================================================

test('PostgresSqlDriver runs schema init once, translates SQL, returns rows/changes/rowid, and reports health', async () => {
  const mock = createMockPgPool((sql, params) => {
    if (sql.includes('INSERT INTO items')) {
      return { rowCount: 1, rows: [{ id: params?.[0] ?? 'item-1' }] }
    }
    if (sql.includes('FROM items WHERE id = $1')) {
      return params?.[0] === 'item-1' ? { rows: [{ id: 'item-1', title: 'Alpha' }] } : { rows: [] }
    }
    return { rows: [{ ok: 1 }], rowCount: 1 }
  })

  const driver = new PostgresSqlDriver('postgres://biu:secret@127.0.0.1:5432/biu', { pool: mock.pool })

  assert.equal(driver.driver, 'postgres')
  assert.equal(driver.dialect, 'postgres')
  assert.equal(driver.isDistributed, true)

  const hc = await driver.healthCheck()
  assert.equal(hc.ok, true)
  assert.equal(hc.dialect, 'postgres')
  assert.ok(hc.latencyMs >= 0)

  const ins = await driver.execute(
    'INSERT OR IGNORE INTO items (id, title) VALUES (?, ?) RETURNING id',
    ['item-1', 'Alpha'],
  )
  assert.equal(ins.changes, 1)
  assert.equal(ins.lastInsertRowid, 'item-1')

  const row = await driver.queryOne<{ id: string; title: string }>('SELECT * FROM items WHERE id = ?', ['item-1'])
  assert.deepEqual(row, { id: 'item-1', title: 'Alpha' })
  assert.equal(await driver.queryOne('SELECT * FROM items WHERE id = ?', ['missing']), null)

  await driver.execRaw('DELETE FROM eventsdb.events')

  // Schema DDL ran exactly once across multiple queries
  const schemaCalls = mock.queries.filter((q) => q.sql === PG_SCHEMA_DDL)
  assert.equal(schemaCalls.length, 1)

  // SQL was translated before reaching pg.Pool
  assert.ok(
    mock.queries.some(
      (q) =>
        q.sql === 'INSERT INTO items (id, title) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id' &&
        q.params?.[0] === 'item-1',
    ),
  )
  assert.ok(mock.queries.some((q) => q.sql === 'DELETE FROM events.events'))

  // Idempotent close
  await driver.close()
  await driver.close()
  assert.equal(mock.getEndCalls(), 1)
})

test('PostgresSqlDriver handles transaction commit, rollback, failed rollback teardown, and post-tx guards', async () => {
  let failRollback = false
  const mock = createMockPgPool((sql) => {
    if (sql === 'ROLLBACK' && failRollback) {
      throw new Error('socket lost during rollback')
    }
    if (sql.includes('INSERT INTO items')) {
      return { rowCount: 1, rows: [{ id: 'tx-1' }] }
    }
    return { rows: [{ title: 'InTx' }], rowCount: 1 }
  })

  const driver = new PostgresSqlDriver('postgres://localhost/biu', {
    pool: mock.pool,
    autoEnsureSchema: false,
  })

  // Commit flow
  let escapedTx: Parameters<Parameters<PostgresSqlDriver['transaction']>[0]>[0] | null = null
  const committed = await driver.transaction(async (tx) => {
    escapedTx = tx
    assert.equal(tx.dialect, 'postgres')
    const res = await tx.execute('INSERT INTO items (id) VALUES (?) RETURNING id', ['tx-1'])
    assert.equal(res.changes, 1)
    assert.equal(res.lastInsertRowid, 'tx-1')
    const found = await tx.queryOne<{ title: string }>('SELECT title FROM items WHERE id = ?', ['tx-1'])
    return found?.title
  })
  assert.equal(committed, 'InTx')
  assert.equal(mock.queries[0]?.sql, 'BEGIN')
  assert.equal(mock.queries[mock.queries.length - 1]?.sql, 'COMMIT')
  assert.deepEqual(mock.clientReleases, [false])

  // Calling tx after completion must reject
  await assert.rejects(() => escapedTx!.query('SELECT 1'), /already completed/)

  // Rollback flow (healthy client returned to pool)
  await assert.rejects(
    driver.transaction(async (tx) => {
      await tx.execRaw('INSERT INTO items (id) VALUES (1)')
      throw new Error('abort pg tx')
    }),
    /abort pg tx/,
  )
  assert.equal(mock.queries[mock.queries.length - 1]?.sql, 'ROLLBACK')
  assert.deepEqual(mock.clientReleases, [false, false])

  // Failed ROLLBACK destroys the client on release
  failRollback = true
  await assert.rejects(
    driver.transaction(async () => {
      throw new Error('broken socket')
    }),
    /broken socket/,
  )
  assert.deepEqual(mock.clientReleases, [false, false, true])
})

test('PostgresSqlDriver healthCheck reports errors and schema init retries after transient failure', async () => {
  let failFirst = true
  const mock = createMockPgPool((sql) => {
    if (sql === 'SELECT 1 AS ok') {
      throw new Error('ECONNREFUSED')
    }
    if (sql === PG_SCHEMA_DDL && failFirst) {
      failFirst = false
      throw new Error('transient startup error')
    }
    return { rows: [{ ok: 1 }], rowCount: 1 }
  })

  const driver = new PostgresSqlDriver('postgres://localhost/biu', { pool: mock.pool })

  const hc = await driver.healthCheck()
  assert.equal(hc.ok, false)
  assert.equal(hc.dialect, 'postgres')
  assert.match(hc.error ?? '', /ECONNREFUSED/)

  // First query fails during schema init; second retries and succeeds
  await assert.rejects(() => driver.query('SELECT 1'), /transient startup error/)
  const rows = await driver.query<{ ok: number }>('SELECT 1')
  assert.deepEqual(rows, [{ ok: 1 }])
})

test('PostgresSqlDriver emits SqlMetricEvent to mounted observer for query, queryOne, execute, execRaw, transaction, and errors', async () => {
  const mock = createMockPgPool((sql) => {
    if (sql.includes('FAIL_UNIQUE')) {
      const err = new Error('duplicate key value violates unique constraint') as Error & { code?: string }
      err.code = '23505'
      throw err
    }
    if (sql.includes('FAIL_TX')) {
      const err = new Error('deadlock detected') as Error & { code?: string }
      err.code = '40P01'
      throw err
    }
    if (sql.includes('INSERT INTO items')) {
      return { rowCount: 1, rows: [{ id: 'pg-1' }] }
    }
    return { rows: [{ id: 'pg-1', title: 'Observed' }], rowCount: 1 }
  })

  const driver = new PostgresSqlDriver('postgres://localhost/biu', {
    pool: mock.pool,
    autoEnsureSchema: false,
  })

  const prevObserver = getSqliteObserver()
  const events: SqlMetricEvent[] = []
  setSqliteObserver((ev) => events.push(ev))
  try {
    await driver.query('SELECT * FROM items WHERE id = ?', ['pg-1'])
    await driver.queryOne('SELECT * FROM items WHERE id = ?', ['pg-1'])
    await driver.execute('INSERT INTO items (id) VALUES (?) RETURNING id', ['pg-1'])
    await driver.execRaw('ANALYZE items')

    assert.equal(events.length, 4)
    assert.equal(events[0]?.op, 'all')
    assert.equal(events[0]?.sql, 'SELECT * FROM items WHERE id = $1')
    assert.ok((events[0]?.durationMs ?? -1) >= 0)
    assert.equal(events[0]?.errorCode, undefined)

    assert.equal(events[1]?.op, 'get')
    assert.equal(events[1]?.sql, 'SELECT * FROM items WHERE id = $1')

    assert.equal(events[2]?.op, 'run')
    assert.equal(events[2]?.sql, 'INSERT INTO items (id) VALUES ($1) RETURNING id')

    assert.equal(events[3]?.op, 'exec')
    assert.equal(events[3]?.sql, 'ANALYZE items')

    // Query error records PostgreSQL SQLSTATE code
    await assert.rejects(() => driver.execute('INSERT INTO FAIL_UNIQUE VALUES (?)', ['dup']), /duplicate key/)
    const errEvent = events[events.length - 1]
    assert.equal(errEvent?.op, 'run')
    assert.equal(errEvent?.errorCode, '23505')
    assert.ok((errEvent?.durationMs ?? -1) >= 0)

    // Committed transaction records inner statements + tx completion event
    const beforeTx = events.length
    await driver.transaction(async (tx) => {
      await tx.query('SELECT * FROM items')
      await tx.queryOne('SELECT * FROM items WHERE id = ?', ['pg-1'])
      await tx.execute('INSERT INTO items (id) VALUES (?)', ['pg-2'])
      await tx.execRaw('NOTIFY items_changed')
    })
    const txEvents = events.slice(beforeTx)
    assert.deepEqual(
      txEvents.map((e) => e.op),
      ['all', 'get', 'run', 'exec', 'exec'],
    )
    const txCommitEvent = txEvents[txEvents.length - 1]!
    assert.equal(txCommitEvent.isBeginTx, true)
    assert.equal(txCommitEvent.isEndTx, true)
    assert.equal(txCommitEvent.errorCode, undefined)
    assert.ok(txCommitEvent.durationMs >= 0)

    // Rolled-back transaction records errorCode on both failing statement and tx rollback event
    const beforeRollback = events.length
    await assert.rejects(
      () =>
        driver.transaction(async (tx) => {
          await tx.query('SELECT * FROM FAIL_TX')
        }),
      /deadlock detected/,
    )
    const rollbackEvents = events.slice(beforeRollback)
    assert.equal(rollbackEvents.length, 2)
    assert.equal(rollbackEvents[0]?.op, 'all')
    assert.equal(rollbackEvents[0]?.errorCode, '40P01')
    assert.equal(rollbackEvents[1]?.op, 'exec')
    assert.equal(rollbackEvents[1]?.isBeginTx, true)
    assert.equal(rollbackEvents[1]?.isEndTx, true)
    assert.equal(rollbackEvents[1]?.errorCode, '40P01')

    // Faulty observer must never affect query results or mask DB errors
    setSqliteObserver(() => {
      throw new Error('observer exploded')
    })
    const okRows = await driver.query<{ id: string }>('SELECT * FROM items')
    assert.equal(okRows[0]?.id, 'pg-1')
    await assert.rejects(() => driver.query('SELECT * FROM FAIL_UNIQUE'), /duplicate key/)
  } finally {
    setSqliteObserver(prevObserver)
  }
})

// ============================================================================
// 4. Auto-Switching Factory & Cordis Service Integration Tests
// ============================================================================

test('createConfiguredSqlDriver auto-selects PostgresSqlDriver for BIU_DATABASE_URL=postgres:// and SqliteAsyncDriver by default', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'sql-driver-auto-'))
  const mock = createMockPgPool(() => ({ rows: [{ ok: 1 }], rowCount: 1 }))

  const defaultDriver = createConfiguredSqlDriver({
    env: {},
    sqlitePath: join(tmpDir, 'default.sqlite'),
  })
  const pgDriver = createConfiguredSqlDriver({
    env: {
      BIU_DATABASE_URL: 'postgres://biu:secret@127.0.0.1:5432/biu_test',
      BIU_PG_POOL_MAX: '4',
    },
    pgOptions: { pool: mock.pool },
  })
  const pgDriver2 = createConfiguredSqlDriver({
    env: {
      BIU_DATABASE_URL: 'postgresql://biu:secret@127.0.0.1:5432/biu_test',
    },
  })

  try {
    assert.equal(defaultDriver.driver, 'sqlite')
    assert.equal(defaultDriver.dialect, 'sqlite')
    assert.equal(defaultDriver.isDistributed, false)
    assert.equal((await defaultDriver.healthCheck()).ok, true)

    assert.equal(pgDriver.driver, 'postgres')
    assert.equal(pgDriver.dialect, 'postgres')
    assert.equal(pgDriver.isDistributed, true)
    assert.equal((await pgDriver.healthCheck()).ok, true)

    assert.equal(pgDriver2.driver, 'postgres')
    assert.equal(pgDriver2.dialect, 'postgres')
    assert.equal(pgDriver2.isDistributed, true)
  } finally {
    await defaultDriver.close()
    await pgDriver.close()
    await pgDriver2.close()
  }
})

test('driver-sql Cordis plugin provides ctx.sqlDriver via getSqlDriverPort and closes cleanly on dispose', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'sql-driver-cordis-'))
  const ctx = new Context()
  const fork = ctx.plugin(sqlDriverPlugin, { env: {}, sqlitePath: join(tmpDir, 'cordis.sqlite') })
  await fork

  const port = getSqlDriverPort(ctx)
  assert.ok(port, 'getSqlDriverPort(ctx) should return registered SqlDriverPort')
  assert.equal(port.driver, 'sqlite')
  assert.equal(ctx.sqlDriver.dialect, 'sqlite')
  const hc = await port.healthCheck()
  assert.equal(hc.ok, true)

  await fork.dispose()
  const afterDispose = await port.healthCheck()
  assert.equal(afterDispose.ok, false)
})

test('translateSqlForPostgres rewrites SQLite implicit rowid pseudocolumn in ORDER BY and aggregates', () => {
  const ordered = translateSqlForPostgres(
    'SELECT * FROM channel_members WHERE channel_id = ? ORDER BY added_at ASC, rowid ASC',
  )
  assert.match(ordered, /ORDER BY added_at ASC, ctid ASC/)
  assert.doesNotMatch(ordered, /\browid\b/)

  const agg = translateSqlForPostgres(
    'SELECT COALESCE(MAX(rowid), 0) AS max_rowid, COALESCE(SUM(rowid % 1000000000), 0) AS sum_rowid_mod FROM editor_content',
  )
  assert.match(agg, /AS max_rowid/)
  assert.match(agg, /AS sum_rowid_mod/)
  assert.match(agg, /ctid/)
  assert.doesNotMatch(agg, /\browid\b/)

  const scalarMinMax = translateSqlForPostgres(
    'UPDATE channel_members SET last_read_seq = MAX(last_read_seq, ?), muted = MIN(muted, ?) WHERE channel_id = ?',
  )
  assert.match(scalarMinMax, /GREATEST\(last_read_seq, \$1\)/)
  assert.match(scalarMinMax, /LEAST\(muted, \$2\)/)
})

test('normalizePgParamValue normalizes booleans to 1/0 and bigints, and PostgresSqlDriver applies SET search_path for custom mainSchema', async () => {
  assert.equal(normalizePgParamValue(true), 1)
  assert.equal(normalizePgParamValue(false), 0)
  assert.equal(normalizePgParamValue(42n), 42)
  assert.equal(normalizePgParamValue(9007199254740993n), '9007199254740993')
  assert.equal(normalizePgParamValue(undefined), null)

  const mock = createMockPgPool(() => ({ rows: [{ id: 'row-1' }], rowCount: 1 }))
  const driver = new PostgresSqlDriver('postgres://localhost/biu', {
    pool: mock.pool,
    autoEnsureSchema: false,
    mainSchema: 'ws_tenant_a',
    eventsSchema: 'ws_tenant_a_events',
  })

  await driver.query('SELECT id FROM pages WHERE active = ?', [true])
  assert.equal(mock.queries[0]?.sql, 'SET search_path TO "ws_tenant_a"')
  assert.deepEqual(mock.queries[1]?.params, [1])

  await driver.transaction(async (tx) => {
    await tx.execute('UPDATE pages SET pinned = ? WHERE id = ?', [false, 'row-1'])
  })
  const txSearchPathIdx = mock.queries.findIndex((q, idx) => idx >= 2 && q.sql === 'SET search_path TO "ws_tenant_a"')
  const txBeginIdx = mock.queries.findIndex((q, idx) => idx >= 2 && q.sql === 'BEGIN')
  assert.ok(txSearchPathIdx >= 2 && txBeginIdx > txSearchPathIdx, 'transaction must SET search_path before BEGIN')
  assert.ok(mock.queries.some((q) => q.sql.includes('UPDATE pages SET pinned = $1') && q.params?.[0] === 0))
})

test('createConfiguredSqlDriver fails fast in cloud mode without PostgreSQL URL unless sqlitePath is explicitly overridden', async () => {
  assert.throws(
    () => createConfiguredSqlDriver({ env: { BIU_ONLINE: '1' } }),
    /Cloud deployments require PostgreSQL 16/,
  )
  assert.throws(
    () => createConfiguredSqlDriver({ env: { BIU_PROFILE: 'cloud-api' } }),
    /Cloud deployments require PostgreSQL 16/,
  )
  assert.throws(
    () => createConfiguredSqlDriver({ env: { BIU_PROFILE: 'cloud-worker' } }),
    /Cloud deployments require PostgreSQL 16/,
  )
  assert.throws(
    () => createConfiguredSqlDriver({ env: { BIU_DEPLOYMENT_MODE: 'cloud-monolith' } }),
    /Cloud deployments require PostgreSQL 16/,
  )
  assert.throws(
    () => createConfiguredSqlDriver({ env: { BIU_DEPLOYMENT_MODE: 'cloud-split' } }),
    /Cloud deployments require PostgreSQL 16/,
  )

  // Explicit sqlitePath override remains allowed for unit tests
  const dir = mkdtempSync(join(tmpdir(), 'sql-driver-override-'))
  const overrideDriver = createConfiguredSqlDriver({
    env: { BIU_ONLINE: '1' },
    sqlitePath: join(dir, 'test.sqlite'),
  })
  try {
    assert.equal(overrideDriver.dialect, 'sqlite')
  } finally {
    await overrideDriver.close()
  }
})
