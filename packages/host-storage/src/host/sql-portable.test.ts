import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool, PoolClient, QueryResult } from 'pg'
import { test } from 'vitest'
import { PostgresSqlDriver } from '@biu/host-drivers-cloud/pg-driver'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import {
  BATCH_INSERT_MAX_PARAMS,
  batchInsertSql,
  bigIntTypeSql,
  bindSql,
  buildBatchInsertChunks,
  caseInsensitiveCmpSql,
  caseInsensitiveLikeSql,
  caseInsensitiveOrderSql,
  castBigIntSql,
  createSqlParams,
  epochMsNowSql,
  executeBatchInsert,
  executeNativeOrFallback,
  greatestSql,
  inListSql,
  insertOrIgnoreSql,
  jsonFieldTextSql,
  leastSql,
  notInListSql,
  placeholder,
  placeholders,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
  rawSql,
  sqlBatchChunkSize,
  sqlTableExists,
  strposSql,
  toByteParam,
  toUint8Array,
  typedPlaceholder,
  upsertSql,
} from './sql-portable.ts'

test('sql-portable generates dialect-aware placeholders, predicates, JSON extracts, and scalar helpers', () => {
  assert.equal(placeholder('sqlite', 1), '?')
  assert.equal(placeholder('postgres', 3), '$3')
  assert.equal(placeholders('sqlite', 3), '?, ?, ?')
  assert.equal(placeholders('postgres', 3, 2), '$2, $3, $4')
  assert.equal(placeholders('postgres', 0), '')

  // inListSql & notInListSql
  assert.deepEqual(inListSql('sqlite', ['a', 'b'], 2), {
    sql: 'IN (?, ?)',
    params: ['a', 'b'],
    nextParamIdx: 4,
  })
  assert.deepEqual(inListSql('postgres', ['a', 'b'], 2), {
    sql: '= ANY($2::text[])',
    params: [['a', 'b']],
    nextParamIdx: 3,
  })
  assert.deepEqual(inListSql('sqlite', [], 1), {
    sql: 'IN (SELECT 1 WHERE 0)',
    params: [],
    nextParamIdx: 1,
  })
  assert.deepEqual(inListSql('postgres', [], 1, 'bigint'), {
    sql: '= ANY($1::bigint[])',
    params: [[]],
    nextParamIdx: 2,
  })
  assert.deepEqual(notInListSql('postgres', ['x'], 4), {
    sql: '<> ALL($4::text[])',
    params: [['x']],
    nextParamIdx: 5,
  })
  assert.deepEqual(notInListSql('sqlite', [], 1), {
    sql: 'NOT IN (SELECT 1 WHERE 0)',
    params: [],
    nextParamIdx: 1,
  })

  // jsonFieldTextSql
  assert.equal(jsonFieldTextSql('sqlite', 'a.config_json', 'provider'), "json_extract(a.config_json, '$.provider')")
  assert.equal(
    jsonFieldTextSql('postgres', 'a.config_json', 'provider'),
    "(NULLIF((a.config_json)::text, '')::jsonb ->> 'provider')",
  )
  assert.equal(
    jsonFieldTextSql('postgres', 'a.config_json', '$.nested.key'),
    "(NULLIF((a.config_json)::text, '')::jsonb #>> '{nested,key}')",
  )

  // case-insensitive order & comparison
  assert.equal(caseInsensitiveOrderSql('sqlite', 'p.title', 'ASC'), 'p.title COLLATE NOCASE ASC')
  assert.equal(caseInsensitiveOrderSql('postgres', 'p.title', 'DESC'), 'lower(p.title) DESC')
  assert.equal(caseInsensitiveCmpSql('sqlite', 'p.title', '>', '?'), 'p.title COLLATE NOCASE > ?')
  assert.equal(caseInsensitiveCmpSql('postgres', 'p.title', '=', '$1'), 'lower(p.title) = lower($1)')

  // greatest / least / strpos / castBigInt
  assert.equal(greatestSql('sqlite', 'last_read_seq', '?'), 'MAX(last_read_seq, ?)')
  assert.equal(greatestSql('postgres', 'last_read_seq', '$1'), 'GREATEST(last_read_seq, $1)')
  assert.equal(leastSql('sqlite', 'a', 'b', 'c'), 'MIN(a, b, c)')
  assert.equal(leastSql('postgres', 'a', 'b', 'c'), 'LEAST(a, b, c)')
  assert.equal(strposSql('sqlite', 'e.event_json', '?'), 'instr(e.event_json, ?)')
  assert.equal(strposSql('postgres', 'e.event_json', '$1'), 'strpos(e.event_json, $1)')
  assert.equal(castBigIntSql('sqlite', 'val'), 'CAST(val AS INTEGER)')
  assert.equal(castBigIntSql('postgres', 'val'), 'CAST(val AS BIGINT)')

  // Binary helpers
  const bytes = new Uint8Array([0, 1, 2, 255])
  const buf = toByteParam(bytes)
  assert.ok(Buffer.isBuffer(buf))
  assert.deepEqual([...toUint8Array(buf)], [0, 1, 2, 255])
  assert.deepEqual([...toUint8Array('\\x000102ff')], [0, 1, 2, 255])

  // SqlParamBuilder
  const pgP = createSqlParams('postgres')
  const sql = `SELECT * FROM pages WHERE parent_id = ${pgP.add('root')} AND id ${pgP.inList(['p1', 'p2'])} AND title = ${pgP.addTyped('Hi', 'text')}`
  assert.equal(sql, 'SELECT * FROM pages WHERE parent_id = $1 AND id = ANY($2::text[]) AND title = $3::text')
  assert.deepEqual(pgP.params, ['root', ['p1', 'p2'], 'Hi'])

  const sqP = createSqlParams('sqlite')
  assert.equal(sqP.addTyped('Hi', 'text'), '?')
  assert.deepEqual(sqP.params, ['Hi'])
})

test('sql-portable upsertSql, insertOrIgnoreSql, caseInsensitiveLikeSql, epochMsNowSql, bigIntTypeSql, typedPlaceholder, and bindSql', () => {
  // bigIntTypeSql & typedPlaceholder
  assert.equal(bigIntTypeSql('sqlite'), 'INTEGER')
  assert.equal(bigIntTypeSql('postgres'), 'BIGINT')
  assert.equal(typedPlaceholder('sqlite', 1, 'text'), '?')
  assert.equal(typedPlaceholder('postgres', 2, 'text'), '$2::text')
  assert.equal(typedPlaceholder('postgres', 4, 'bigint'), '$4::bigint')

  // upsertSql
  assert.equal(
    upsertSql({
      table: 'collab_state',
      columns: ['key', 'value'],
      dialect: 'postgres',
      conflictColumns: ['key'],
    }),
    'INSERT INTO collab_state (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
  )
  assert.equal(
    upsertSql({
      table: 'collab_state',
      columns: ['key', 'value'],
      dialect: 'sqlite',
      conflictColumns: ['key'],
    }),
    'INSERT INTO collab_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
  )
  assert.equal(
    upsertSql({
      table: 'attachments',
      columns: ['name', 'etag', 'kind', 'created_at'],
      dialect: 'postgres',
      conflictColumns: ['name'],
      updateColumns: ['etag', 'kind'],
      updateExpressions: {
        kind: "CASE WHEN attachments.kind = 'core' THEN 'core' ELSE EXCLUDED.kind END",
      },
      returning: 'name',
      startParamIdx: 3,
    }),
    "INSERT INTO attachments (name, etag, kind, created_at) VALUES ($3, $4, $5, $6) ON CONFLICT (name) DO UPDATE SET etag = EXCLUDED.etag, kind = CASE WHEN attachments.kind = 'core' THEN 'core' ELSE EXCLUDED.kind END RETURNING name",
  )
  // upsertSql with all columns in conflictColumns falls back cleanly to DO NOTHING
  assert.equal(
    upsertSql({
      table: 'tags',
      columns: ['id'],
      dialect: 'postgres',
      conflictColumns: ['id'],
    }),
    'INSERT INTO tags (id) VALUES ($1) ON CONFLICT (id) DO NOTHING',
  )
  // upsertSql with literalValues keeps sequential param numbering
  assert.equal(
    upsertSql({
      table: 'items',
      columns: ['id', 'version', 'body'],
      dialect: 'postgres',
      conflictColumns: ['id'],
      literalValues: { version: '1' },
      updateExpressions: { version: 'items.version + 1' },
    }),
    'INSERT INTO items (id, version, body) VALUES ($1, 1, $2) ON CONFLICT (id) DO UPDATE SET version = items.version + 1, body = EXCLUDED.body',
  )
  assert.throws(() => upsertSql({ table: 't', columns: [], dialect: 'sqlite', conflictColumns: ['id'] }))
  assert.throws(() => upsertSql({ table: 't', columns: ['id'], dialect: 'sqlite', conflictColumns: [] }))

  // insertOrIgnoreSql
  assert.equal(
    insertOrIgnoreSql({
      table: 'editor_yjs_snapshots',
      columns: ['collection', 'record_id', 'snapshot_blob', 'head_seq', 'compacted_seq', 'projected_seq', 'updated_at'],
      dialect: 'postgres',
      conflictColumns: ['collection', 'record_id'],
      literalValues: { head_seq: '0', compacted_seq: '0', projected_seq: '0' },
    }),
    'INSERT INTO editor_yjs_snapshots (collection, record_id, snapshot_blob, head_seq, compacted_seq, projected_seq, updated_at) VALUES ($1, $2, $3, 0, 0, 0, $4) ON CONFLICT (collection, record_id) DO NOTHING',
  )
  assert.equal(
    insertOrIgnoreSql({
      table: 'editor_yjs_snapshots',
      columns: ['collection', 'record_id', 'snapshot_blob', 'head_seq', 'compacted_seq', 'projected_seq', 'updated_at'],
      dialect: 'sqlite',
      conflictColumns: ['collection', 'record_id'],
      literalValues: { head_seq: '0', compacted_seq: '0', projected_seq: '0' },
    }),
    'INSERT INTO editor_yjs_snapshots (collection, record_id, snapshot_blob, head_seq, compacted_seq, projected_seq, updated_at) VALUES (?, ?, ?, 0, 0, 0, ?) ON CONFLICT (collection, record_id) DO NOTHING',
  )
  assert.equal(
    insertOrIgnoreSql({
      table: 'seen_events',
      columns: ['id'],
      dialect: 'postgres',
      returning: 'id',
    }),
    'INSERT INTO seen_events (id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id',
  )
  assert.throws(() => insertOrIgnoreSql({ table: 't', columns: [], dialect: 'postgres' }))

  // caseInsensitiveLikeSql
  assert.equal(caseInsensitiveLikeSql('sqlite', 'p.title', '?'), 'p.title LIKE ?')
  assert.equal(caseInsensitiveLikeSql('postgres', 'p.title', '$1'), 'p.title ILIKE $1')
  assert.equal(caseInsensitiveLikeSql('postgres', 'p.title', '$2', '\\'), "p.title ILIKE $2 ESCAPE '\\'")
  assert.equal(caseInsensitiveLikeSql('sqlite', 'p.title', '?', '\\'), "p.title LIKE ? ESCAPE '\\'")

  // epochMsNowSql
  assert.equal(epochMsNowSql('sqlite'), "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)")
  assert.equal(epochMsNowSql('postgres'), 'CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS BIGINT)')

  // bindSql + rawSql
  const pgBound = bindSql('postgres')`DELETE FROM ${rawSql('editor_blocks')} WHERE collection = ${'/pages'} AND record_id = ${'p1'}`
  assert.equal(pgBound.sql, 'DELETE FROM editor_blocks WHERE collection = $1 AND record_id = $2')
  assert.deepEqual(pgBound.params, ['/pages', 'p1'])

  const sqBound = bindSql('sqlite')`DELETE FROM ${rawSql('editor_blocks')} WHERE collection = ${'/pages'} AND record_id = ${'p1'}`
  assert.equal(sqBound.sql, 'DELETE FROM editor_blocks WHERE collection = ? AND record_id = ?')
  assert.deepEqual(sqBound.params, ['/pages', 'p1'])

  const pgOffset = bindSql('postgres', 3)`WHERE a = ${10} AND b = ${20}`
  assert.equal(pgOffset.sql, 'WHERE a = $3 AND b = $4')
  assert.deepEqual(pgOffset.params, [10, 20])
})

test('sql-portable new builders execute cleanly against SqliteAsyncDriver', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sql-portable-exec-'))
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  try {
    await driver.execRaw(`
      CREATE TABLE IF NOT EXISTS portable_kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL,
        updated_at ${bigIntTypeSql(driver.dialect)} NOT NULL
      );
    `)

    // insertOrIgnoreSql inserts once, ignores duplicate
    const insSql = insertOrIgnoreSql({
      table: 'portable_kv',
      columns: ['k', 'v', 'updated_at'],
      dialect: driver.dialect,
      conflictColumns: ['k'],
      literalValues: { updated_at: epochMsNowSql(driver.dialect) },
    })
    const r1 = await executeNativeOrFallback(driver, insSql, ['greeting', 'Hello World'])
    const r2 = await executeNativeOrFallback(driver, insSql, ['greeting', 'Ignored'])
    assert.equal(r1.changes, 1)
    assert.equal(r2.changes, 0)

    const beforeNow = Date.now()
    const row1 = await queryOneNativeOrFallback<{ v: string; updated_at: number }>(
      driver,
      ...(() => {
        const q = bindSql(driver.dialect)`SELECT v, updated_at FROM portable_kv WHERE k = ${'greeting'}`
        return [q.sql, q.params] as const
      })(),
    )
    assert.equal(row1?.v, 'Hello World')
    assert.ok(Math.abs(Number(row1?.updated_at) - beforeNow) < 10_000, 'epochMsNowSql returns current epoch ms')

    // upsertSql updates existing row
    const upSql = upsertSql({
      table: 'portable_kv',
      columns: ['k', 'v', 'updated_at'],
      dialect: driver.dialect,
      conflictColumns: ['k'],
      literalValues: { updated_at: epochMsNowSql(driver.dialect) },
    })
    await executeNativeOrFallback(driver, upSql, ['greeting', 'Updated Hello'])

    // caseInsensitiveLikeSql matches case-insensitively
    const pb = createSqlParams(driver.dialect)
    const likeRows = await queryNativeOrFallback<{ k: string; v: string }>(
      driver,
      `SELECT k, v FROM portable_kv WHERE ${caseInsensitiveLikeSql(driver.dialect, 'v', pb.add('%hello%'))}`,
      pb.params,
    )
    assert.deepEqual(
      likeRows.map((r) => ({ k: r.k, v: r.v })),
      [{ k: 'greeting', v: 'Updated Hello' }],
    )
  } finally {
    await driver.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('batchInsertSql and buildBatchInsertChunks build multi-row upserts and chunk safely at 30,000 params', () => {
  const pgSql = batchInsertSql({
    table: 'editor_blocks',
    columns: ['collection', 'record_id', 'block_id', 'rank'],
    rowCount: 2,
    dialect: 'postgres',
    conflictColumns: ['collection', 'record_id', 'block_id'],
  })
  assert.equal(
    pgSql,
    'INSERT INTO editor_blocks (collection, record_id, block_id, rank) VALUES ($1, $2, $3, $4), ($5, $6, $7, $8) ON CONFLICT (collection, record_id, block_id) DO UPDATE SET rank = EXCLUDED.rank',
  )

  const sqliteDoNothing = batchInsertSql({
    table: 'content_refs',
    columns: ['collection', 'record_id', 'name', 'source'],
    rowCount: 2,
    dialect: 'sqlite',
    conflictColumns: ['collection', 'record_id', 'name', 'source'],
    onConflict: 'nothing',
  })
  assert.equal(
    sqliteDoNothing,
    'INSERT INTO content_refs (collection, record_id, name, source) VALUES (?, ?, ?, ?), (?, ?, ?, ?) ON CONFLICT (collection, record_id, name, source) DO NOTHING',
  )

  // Automatic chunking at 30,000 params: 10,001 rows x 4 cols = 40,004 params -> 2 chunks (7,500 + 2,501 rows)
  const bigRows = Array.from({ length: 10_001 }, (_, i) => ['c', 'r', `b${i}`, i] as const)
  const chunks = buildBatchInsertChunks({
    table: 'editor_blocks',
    columns: ['collection', 'record_id', 'block_id', 'rank'],
    rows: bigRows,
    dialect: 'postgres',
    conflictColumns: ['collection', 'record_id', 'block_id'],
  })
  assert.equal(BATCH_INSERT_MAX_PARAMS, 30_000)
  assert.equal(chunks.length, 2)
  assert.equal(chunks[0]!.rowCount, 7_500)
  assert.equal(chunks[0]!.params.length, 30_000)
  assert.equal(chunks[1]!.rowCount, 2_501)
  assert.equal(chunks[1]!.params.length, 10_004)
})

test('SqliteAsyncDriver supports forWorkspace, forEvents, hasWorkspace, dropWorkspace, queryBatch, executeBatch, and executeBatchInsert', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sql-driver-ws-sqlite-'))
  const basePath = join(dir, 'biu.sqlite')
  const driver = new SqliteAsyncDriver({ path: basePath })

  try {
    assert.equal(await driver.hasWorkspace('ws_alpha'), false)
    assert.equal(driver.forWorkspace(''), driver)

    const wsA = driver.forWorkspace('ws_alpha')
    const wsB = driver.forWorkspace('ws_beta')
    assert.equal(driver.forWorkspace('ws_alpha'), wsA, 'LRU cache returns identical workspace driver instance')
    assert.notEqual(wsA, wsB)

    const now = Date.now()
    const inserted = await executeBatchInsert(wsA, {
      table: 'pages',
      columns: ['id', 'title', 'created_at', 'updated_at'],
      rows: [
        ['p1', 'Alpha 1', now, now],
        ['p2', 'Alpha 2', now, now],
      ],
      conflictColumns: ['id'],
    })
    assert.equal(inserted, 2)
    assert.equal(await driver.hasWorkspace('ws_alpha'), true)
    assert.equal(await driver.hasWorkspace('ws_beta'), false)

    // Batch write on wsB
    const batchWriteRes = await wsB.executeBatch!([
      {
        sql: 'INSERT INTO pages (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
        params: ['pb1', 'Beta 1', now, now],
      },
    ])
    assert.equal(batchWriteRes[0]?.changes, 1)

    // Strict isolation between wsA and wsB
    const [aRows, bCount] = (await wsA.queryBatch!([
      { sql: 'SELECT id, title FROM pages ORDER BY id ASC' },
      { sql: 'SELECT COUNT(*) AS cnt FROM pages', single: true },
    ])) as [Array<{ id: string }>, { cnt: number }]
    assert.deepEqual(
      aRows.map((r) => r.id),
      ['p1', 'p2'],
    )
    assert.equal(bCount.cnt, 2)

    const bRows = await wsB.query<{ id: string }>('SELECT id FROM pages')
    assert.deepEqual(
      bRows.map((r) => r.id),
      ['pb1'],
    )

    // Events scoping
    const evA = driver.forEvents('ws_alpha')
    const evB = driver.forEvents('ws_beta')
    await evA.execute(
      'INSERT INTO events (session_id, seq, ts, type, event_json) VALUES (?, ?, ?, ?, ?)',
      ['s1', 1, now, 'msg', '{"ok":true}'],
    )
    assert.equal((await evA.query('SELECT seq FROM events WHERE session_id = ?', ['s1'])).length, 1)
    assert.equal((await evB.query('SELECT seq FROM events WHERE session_id = ?', ['s1'])).length, 0)

    // Drop workspace cleans shard & events files
    await driver.dropWorkspace('ws_alpha')
    assert.equal(await driver.hasWorkspace('ws_alpha'), false)
    assert.equal(await driver.hasWorkspace('ws_beta'), true)
  } finally {
    await driver.close()
  }
})

test('PostgresSqlDriver workspace scoping shares one pool, switches search_path cleanly, and skips regex translation for portable SQL', async () => {
  const executed: Array<{ sql: string; params: unknown[] | undefined }> = []
  let endCalls = 0

  const sharedClient = {
    query: async (sql: string, params?: unknown[]): Promise<QueryResult> => {
      executed.push({ sql, params })
      if (sql.includes('pg_catalog.pg_namespace')) {
        return {
          command: 'SELECT',
          rowCount: params?.[0] === 'ws_alpha' ? 1 : 0,
          oid: 0,
          fields: [],
          rows: params?.[0] === 'ws_alpha' ? [{ ok: 1 }] : [],
        }
      }
      return { command: 'OK', rowCount: 1, oid: 0, fields: [], rows: [{ id: 'p1' }] }
    },
    release: () => undefined,
  } as unknown as PoolClient

  const pool = {
    on: () => pool,
    query: (sql: string, params?: unknown[]) => sharedClient.query(sql, params),
    connect: async () => sharedClient,
    end: async () => {
      endCalls += 1
    },
  } as unknown as Pool

  const driver = new PostgresSqlDriver('postgres://localhost/biu', {
    pool,
    autoEnsureSchema: true,
  })

  const wsA = driver.forWorkspace('ws_alpha')
  const wsA2 = driver.forWorkspace('ws_alpha')
  assert.equal(wsA, wsA2, 'forWorkspace returns cached lightweight view')
  assert.equal(driver.forWorkspace(''), driver)

  // Calling close() on a scoped view must NOT close the shared pool
  await wsA.close()
  assert.equal(endCalls, 0)

  // Portable native SQL bypasses translation completely and caches search_path on client
  const rows1 = await wsA.query<{ id: string }>('SELECT id FROM pages WHERE id = ANY($1::text[])', [['p1']])
  assert.deepEqual(rows1, [{ id: 'p1' }])
  const setPathCountBefore = executed.filter((q) => q.sql.startsWith('SET search_path')).length
  assert.equal(setPathCountBefore, 1)

  // Second query on same workspace + same client pays 0 SET search_path roundtrips
  await wsA.queryNative!('SELECT id FROM pages WHERE id = $1', ['p1'])
  const setPathCountAfter = executed.filter((q) => q.sql.startsWith('SET search_path')).length
  assert.equal(setPathCountAfter, 1)

  // Switching to root public pins search_path=public BEFORE running PG_SCHEMA_DDL and queries
  await driver.queryOne('SELECT id FROM accounts WHERE id = $1', ['acc1'])
  const setPublicIdx = executed.findIndex((q) => q.sql === 'SET search_path TO public')
  const publicDdlIdx = executed.findIndex((q) => q.sql.includes('CREATE SCHEMA IF NOT EXISTS events'))
  assert.ok(setPublicIdx >= 0, 'must switch search_path back to public')
  assert.ok(publicDdlIdx > setPublicIdx, 'public PG_SCHEMA_DDL must run AFTER SET search_path TO public')

  // Events driver & hasWorkspace & dropWorkspace
  const evA = driver.forEvents('ws_alpha')
  await evA.query('SELECT seq FROM events WHERE session_id = $1', ['s1'])
  assert.ok(executed.some((q) => q.sql.includes('CREATE SCHEMA IF NOT EXISTS "ws_alpha_events"')))

  assert.equal(await driver.hasWorkspace('ws_alpha'), true)
  assert.equal(await driver.hasWorkspace('ws_missing'), false)
  await driver.dropWorkspace('ws_alpha')
  assert.ok(executed.some((q) => q.sql.includes('DROP SCHEMA IF EXISTS "ws_alpha" CASCADE')))

  await driver.close()
  assert.equal(endCalls, 1)
})

test('sqlBatchChunkSize returns dialect-appropriate chunk sizes for all presets and custom limits', () => {
  const pgDriver = { dialect: 'postgres' as const }
  const sqliteDriver = { dialect: 'sqlite' as const }

  // Default preset
  assert.equal(sqlBatchChunkSize(pgDriver), 2000)
  assert.equal(sqlBatchChunkSize(sqliteDriver), 400)
  assert.equal(sqlBatchChunkSize('postgres'), 2000)
  assert.equal(sqlBatchChunkSize('sqlite'), 400)

  // Default preset with custom sqliteFallback
  assert.equal(sqlBatchChunkSize(pgDriver, 'default', 200), 2000)
  assert.equal(sqlBatchChunkSize(sqliteDriver, 'default', 200), 200)

  // Large preset
  assert.equal(sqlBatchChunkSize(pgDriver, 'large'), 5000)
  assert.equal(sqlBatchChunkSize(sqliteDriver, 'large'), 400)
  assert.equal(sqlBatchChunkSize(sqliteDriver, 'large', 300), 300)

  // Unbounded-PG preset (single query on PG, chunked on SQLite)
  assert.equal(sqlBatchChunkSize(pgDriver, 'unbounded-pg', 500), Number.MAX_SAFE_INTEGER)
  assert.equal(sqlBatchChunkSize(sqliteDriver, 'unbounded-pg', 500), 500)
  assert.equal(sqlBatchChunkSize(sqliteDriver, 'unbounded-pg'), 400)

  // Explicit { pg, sqlite } limits and clamping to >= 1
  assert.equal(sqlBatchChunkSize(pgDriver, { pg: 2000, sqlite: 200 }), 2000)
  assert.equal(sqlBatchChunkSize(sqliteDriver, { pg: 2000, sqlite: 200 }), 200)
  assert.equal(sqlBatchChunkSize(sqliteDriver, { pg: 100, sqlite: 0 }), 1)
  assert.equal(sqlBatchChunkSize(pgDriver, { pg: -5, sqlite: 10 }), 1)
  assert.equal(sqlBatchChunkSize(sqliteDriver, 'default', 0), 1)
})

test('inListSql supports sqliteJsonEachThreshold for large text lists on SQLite without affecting PG or non-text', () => {
  const small = ['a', 'b', 'c']
  const large = ['a', 'b', 'c', 'd']

  // At or below threshold -> standard IN (?, ?, ?)
  assert.deepEqual(inListSql('sqlite', small, 1, 'text', { sqliteJsonEachThreshold: 3 }), {
    sql: 'IN (?, ?, ?)',
    params: ['a', 'b', 'c'],
    nextParamIdx: 4,
  })

  // Above threshold -> json_each(?)
  assert.deepEqual(inListSql('sqlite', large, 2, 'text', { sqliteJsonEachThreshold: 3 }), {
    sql: 'IN (SELECT value FROM json_each(?))',
    params: [JSON.stringify(large)],
    nextParamIdx: 3,
  })

  // Non-text array type does NOT use json_each
  assert.deepEqual(inListSql('sqlite', [1, 2, 3, 4], 1, 'bigint', { sqliteJsonEachThreshold: 2 }), {
    sql: 'IN (?, ?, ?, ?)',
    params: [1, 2, 3, 4],
    nextParamIdx: 5,
  })

  // PostgreSQL always uses = ANY($N::text[])
  assert.deepEqual(inListSql('postgres', large, 2, 'text', { sqliteJsonEachThreshold: 1 }), {
    sql: '= ANY($2::text[])',
    params: [large],
    nextParamIdx: 3,
  })
})

test('sqlTableExists checks sqlite_master on SQLite and to_regclass on PostgreSQL', async () => {
  // Real SQLite execution
  const dir = mkdtempSync(join(tmpdir(), 'sql-table-exists-'))
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  try {
    await driver.execRaw('CREATE TABLE IF NOT EXISTS probe_table (id TEXT PRIMARY KEY)')
    assert.equal(await sqlTableExists(driver, 'probe_table'), true)
    assert.equal(await sqlTableExists(driver, 'missing_table'), false)
  } finally {
    await driver.close()
    rmSync(dir, { recursive: true, force: true })
  }

  // PostgreSQL catalog query path
  const pgCalls: Array<{ sql: string; params: readonly unknown[] | undefined }> = []
  const pgConn = {
    dialect: 'postgres' as const,
    async queryOne<T>() {
      return null as T | null
    },
    async queryOneNative<T>(sql: string, params?: readonly unknown[]) {
      pgCalls.push({ sql, params })
      const tbl = params?.[0]
      return (tbl === 'pages' ? { reg: 'public.pages' } : { reg: null }) as T
    },
  }
  assert.equal(await sqlTableExists(pgConn, 'pages'), true)
  assert.equal(await sqlTableExists(pgConn, 'no_such_table'), false)
  assert.equal(pgCalls.length, 2)
  assert.ok(pgCalls[0]!.sql.includes('to_regclass'))
  assert.deepEqual(pgCalls[0]!.params, ['pages'])
})
