/** @vitest-environment node */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Pool, PoolClient, QueryResult } from 'pg'
import { describe, test } from 'vitest'
import {
  createLatestSchema,
  getSqliteObserver,
  openSqlite,
  setSqliteObserver,
  tableColumnNames,
  tableNames,
} from '@biu/host-drivers-local/sqlite-raw'
import { migrateEvents } from '@biu/host-drivers-local/sqlite-migrate'
import {
  getPgPoolStatsProvider,
  getPgPoolStatsSnapshot,
  getSqlObserver,
  registerPgPoolStatsProvider,
  setSqlObserver,
} from '@biu/host-storage/sql-observer'
import { WORKSPACES_DIR_NAME, safeWorkspaceDirName } from '@biu/host-storage/workspace-name'
import { PostgresSqlDriver } from './pg-driver.ts'
import {
  LATEST_PG_SCHEMA_VERSION,
  PG_CORE_MIGRATIONS,
  PG_SCHEMA_VERSION_KEY,
  assertPgMigrationLog,
  ensurePgCoreMigrations,
  getPgSchemaVersion,
  setPgSchemaVersion,
  type PgQueryable,
} from './pg-migrate.ts'
import { PG_CORE_TABLES_DDL, PG_SCHEMA_DDL, buildPgEventsSchemaDdl } from './pg-schema.ts'
import { parsePgSchemaTableMeta } from './pg-sql-translate.mjs'

const CLOUD_HOST_DIR = dirname(fileURLToPath(import.meta.url))
const STORAGE_HOST_DIR = resolve(CLOUD_HOST_DIR, '../../../host-storage/src/host')
const STORAGE_PKG_JSON = resolve(CLOUD_HOST_DIR, '../../../host-storage/package.json')

interface RecordedPgCall {
  sql: string
  params: unknown[] | undefined
}

function createStatefulMockPgPool(opts?: {
  initialVersions?: Record<string, number>
  missingMetaSchemas?: Set<string>
  failOnSql?: (sql: string, attempt: number) => Error | null
}) {
  const schemaVersions = new Map<string, number>(Object.entries(opts?.initialVersions ?? {}))
  const missingMetaSchemas = new Set<string>(opts?.missingMetaSchemas ?? [])
  const queries: RecordedPgCall[] = []
  let attempts = 0

  const extractSchema = (sql: string): string => {
    const m = /(?:\bFROM|\bINTO|\bEXISTS)\s+(?:"([^"]+)"|([a-zA-Z_][a-zA-Z0-9_]*))\.biu_schema_meta\b/i.exec(sql)
    return m?.[1] || m?.[2] || 'public'
  }

  const runQuery = async (sql: string, params?: unknown[]): Promise<QueryResult> => {
    attempts += 1
    queries.push({ sql, params })
    const injectedErr = opts?.failOnSql?.(sql, attempts)
    if (injectedErr) throw injectedErr

    if (/CREATE TABLE IF NOT EXISTS .*biu_schema_meta/i.test(sql)) {
      missingMetaSchemas.delete(extractSchema(sql))
    }

    if (/SELECT value FROM .*biu_schema_meta WHERE key = \$1/i.test(sql)) {
      const schema = extractSchema(sql)
      if (missingMetaSchemas.has(schema)) {
        const err = new Error(`relation "${schema}.biu_schema_meta" does not exist`) as Error & { code?: string }
        err.code = '42P01'
        throw err
      }
      const ver = schemaVersions.get(schema)
      return {
        command: 'SELECT',
        rowCount: ver === undefined ? 0 : 1,
        oid: 0,
        fields: [],
        rows: ver === undefined ? [] : [{ value: String(ver) }],
      }
    }

    if (/INSERT INTO .*biu_schema_meta\s*\(key, value\)/i.test(sql) && params?.[0] === PG_SCHEMA_VERSION_KEY) {
      const schema = extractSchema(sql)
      const next = Number.parseInt(String(params[1] ?? '0'), 10) || 0
      const prev = schemaVersions.get(schema) ?? 0
      if (next > prev) schemaVersions.set(schema, next)
      return { command: 'INSERT', rowCount: 1, oid: 0, fields: [], rows: [] }
    }

    return { command: 'OK', rowCount: 0, oid: 0, fields: [], rows: [] }
  }

  const pool = {
    on: () => pool,
    query: (sql: string, params?: unknown[]) => runQuery(sql, params),
    connect: async (): Promise<PoolClient> =>
      ({
        query: (sql: string, params?: unknown[]) => runQuery(sql, params),
        release: () => undefined,
      }) as unknown as PoolClient,
    end: async () => undefined,
  } as unknown as Pool

  return { pool, queries, schemaVersions }
}

describe('PostgreSQL versioned incremental migrations (pg-migrate)', () => {
  test('PG_CORE_MIGRATIONS versions are unique, positive, and strictly increasing', () => {
    assertPgMigrationLog()
    assert.equal(PG_CORE_MIGRATIONS.at(-1)?.version, LATEST_PG_SCHEMA_VERSION)
    assert.ok(LATEST_PG_SCHEMA_VERSION >= 9)
    const v6 = PG_CORE_MIGRATIONS.find((m) => m.version === 6)
    assert.equal(v6?.name, 'pg_trgm_search_indexes')
    const v7 = PG_CORE_MIGRATIONS.find((m) => m.version === 7)
    assert.equal(v7?.name, 'tag_attr_btree_prefix_indexes')
    const v8 = PG_CORE_MIGRATIONS.find((m) => m.version === 8)
    assert.equal(v8?.name, 'account_chat_configs_table')
    const v9 = PG_CORE_MIGRATIONS.find((m) => m.version === 9)
    assert.equal(v9?.name, 'rename_agent_session_id_columns')
    assert.throws(() => assertPgMigrationLog([{ version: 0 }]), /Invalid PostgreSQL migration version/)
    assert.throws(() => assertPgMigrationLog([{ version: 1 }, { version: 1 }]), /Duplicate PostgreSQL migration version/)
    assert.throws(() => assertPgMigrationLog([{ version: 3 }, { version: 2 }]), /strictly increasing/)
  })

  test('ensurePgCoreMigrations upgrades fresh schema, skips when current, and supports partial & workspace-scoped upgrades', async () => {
    const mock = createStatefulMockPgPool()
    const queryable = mock.pool as unknown as PgQueryable

    // 1. Fresh public schema (version 0 -> LATEST)
    const r1 = await ensurePgCoreMigrations(queryable, 'public')
    assert.equal(r1.schema, 'public')
    assert.equal(r1.fromVersion, 0)
    assert.equal(r1.toVersion, LATEST_PG_SCHEMA_VERSION)
    assert.deepEqual(
      r1.appliedVersions,
      PG_CORE_MIGRATIONS.map((m) => m.version),
    )
    assert.equal(await getPgSchemaVersion(queryable, 'public'), LATEST_PG_SCHEMA_VERSION)

    // Verify key DDL statements ran against public.*
    assert.ok(mock.queries.some((q) => q.sql.includes('ALTER TABLE public.agents ADD COLUMN IF NOT EXISTS last_message_at')))
    assert.ok(mock.queries.some((q) => q.sql.includes('ALTER TABLE public.agents ADD COLUMN IF NOT EXISTS first_event_at')))
    assert.ok(mock.queries.some((q) => q.sql.includes('ALTER TABLE public.page_revisions ADD COLUMN IF NOT EXISTS body_encoding')))
    assert.ok(mock.queries.some((q) => q.sql.includes('ALTER TABLE public.page_revisions ADD COLUMN IF NOT EXISTS doc_encoding')))
    assert.ok(mock.queries.some((q) => q.sql.includes('ALTER TABLE public.record_meta ADD COLUMN IF NOT EXISTS sort_order')))
    assert.ok(mock.queries.some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS public.editor_yjs_snapshots')))
    assert.ok(mock.queries.some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS public.mcp_servers')))
    assert.ok(mock.queries.some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS public.mcp_user_enabled')))
    assert.ok(mock.queries.some((q) => q.sql.includes('CREATE EXTENSION IF NOT EXISTS pg_trgm')))
    assert.ok(mock.queries.some((q) => q.sql.includes('insufficient_privilege OR undefined_file OR feature_not_supported')))
    assert.ok(mock.queries.some((q) => q.sql.includes("IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN")))
    assert.ok(mock.queries.some((q) => q.sql.includes('CREATE INDEX IF NOT EXISTS pages_title_trgm_idx ON public.pages USING GIN (lower(title) gin_trgm_ops)')))
    assert.ok(mock.queries.some((q) => q.sql.includes('CREATE INDEX IF NOT EXISTS editor_content_body_trgm_idx ON public.editor_content USING GIN (lower(body) gin_trgm_ops)')))
    assert.ok(mock.queries.some((q) => q.sql.includes('CREATE INDEX IF NOT EXISTS channel_messages_text_trgm_idx ON public.channel_messages USING GIN (lower(text) gin_trgm_ops)')))
    assert.ok(mock.queries.some((q) => q.sql.includes('CREATE INDEX IF NOT EXISTS channel_messages_attachments_trgm_idx ON public.channel_messages USING GIN (lower(attachments_json) gin_trgm_ops)')))
    assert.ok(mock.queries.some((q) => q.sql.includes('CREATE INDEX IF NOT EXISTS tag_attr_text ON public.tag_attr_index(collection, pack_id, field_key, left(val_text, 256), record_id)')))
    assert.ok(mock.queries.some((q) => q.sql.includes('CREATE INDEX IF NOT EXISTS tag_attr_pack_field_val ON public.tag_attr_index(pack_id, field_key, left(val_text, 256))')))
    assert.ok(mock.queries.some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS public.account_chat_configs')))
    assert.ok(mock.queries.some((q) => q.sql.includes("RENAME COLUMN session_id TO agent_id") && q.sql.includes("table_schema = 'public'")))

    // 2. Second run is a zero-DDL no-op (only reads pg_schema_version)
    const countBeforeNoop = mock.queries.length
    const r2 = await ensurePgCoreMigrations(queryable, 'public')
    assert.equal(r2.fromVersion, LATEST_PG_SCHEMA_VERSION)
    assert.equal(r2.toVersion, LATEST_PG_SCHEMA_VERSION)
    assert.deepEqual(r2.appliedVersions, [])
    assert.equal(mock.queries.length - countBeforeNoop, 1)

    // 3. Partial upgrade on a quoted workspace schema starting at v2
    await setPgSchemaVersion(queryable, 2, 'ws_tenant_a')
    const countBeforeWs = mock.queries.length
    const r3 = await ensurePgCoreMigrations(queryable, 'ws_tenant_a')
    assert.equal(r3.schema, 'ws_tenant_a')
    assert.equal(r3.fromVersion, 2)
    assert.equal(r3.toVersion, LATEST_PG_SCHEMA_VERSION)
    assert.deepEqual(
      r3.appliedVersions,
      PG_CORE_MIGRATIONS.filter((m) => m.version > 2).map((m) => m.version),
    )
    const wsQueries = mock.queries.slice(countBeforeWs)
    assert.ok(wsQueries.some((q) => q.sql.includes('ALTER TABLE "ws_tenant_a".record_meta ADD COLUMN IF NOT EXISTS sort_order')))
    assert.ok(wsQueries.some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS "ws_tenant_a".mcp_servers')))
    assert.ok(wsQueries.some((q) => q.sql.includes('CREATE INDEX IF NOT EXISTS pages_title_trgm_idx ON "ws_tenant_a".pages USING GIN (lower(title) gin_trgm_ops)')))
    assert.ok(wsQueries.some((q) => q.sql.includes('CREATE INDEX IF NOT EXISTS editor_content_body_trgm_idx ON "ws_tenant_a".editor_content USING GIN (lower(body) gin_trgm_ops)')))
    assert.ok(wsQueries.some((q) => q.sql.includes('CREATE INDEX IF NOT EXISTS channel_messages_text_trgm_idx ON "ws_tenant_a".channel_messages USING GIN (lower(text) gin_trgm_ops)')))
    assert.ok(wsQueries.some((q) => q.sql.includes('CREATE INDEX IF NOT EXISTS channel_messages_attachments_trgm_idx ON "ws_tenant_a".channel_messages USING GIN (lower(attachments_json) gin_trgm_ops)')))
    assert.ok(wsQueries.some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS "ws_tenant_a".account_chat_configs')))
    assert.ok(!wsQueries.some((q) => q.sql.includes('agents ADD COLUMN')))

    // 4. Incremental v6 -> LATEST upgrade applies v7, v8, v9, v10 and is idempotent on re-run
    await setPgSchemaVersion(queryable, 6, 'ws_v6_upgrade')
    const r4 = await ensurePgCoreMigrations(queryable, 'ws_v6_upgrade')
    assert.equal(r4.fromVersion, 6)
    assert.equal(r4.toVersion, LATEST_PG_SCHEMA_VERSION)
    assert.deepEqual(r4.appliedVersions, [7, 8, 9, 10])
    const r5 = await ensurePgCoreMigrations(queryable, 'ws_v6_upgrade')
    assert.deepEqual(r5.appliedVersions, [])

    // 5. Incremental v7 -> LATEST upgrade applies v8, v9 & v10
    await setPgSchemaVersion(queryable, 7, 'ws_v7_upgrade')
    const countBeforeV7 = mock.queries.length
    const r6 = await ensurePgCoreMigrations(queryable, 'ws_v7_upgrade')
    assert.equal(r6.fromVersion, 7)
    assert.equal(r6.toVersion, LATEST_PG_SCHEMA_VERSION)
    assert.deepEqual(r6.appliedVersions, [8, 9, 10])
    assert.ok(mock.queries.slice(countBeforeV7).some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS "ws_v7_upgrade".account_chat_configs')))

    // 6. Incremental v8 -> LATEST upgrade applies rename_agent_session_id_columns + agent_read_cursors_table
    await setPgSchemaVersion(queryable, 8, 'ws_v8_upgrade')
    const countBeforeV8 = mock.queries.length
    const r7 = await ensurePgCoreMigrations(queryable, 'ws_v8_upgrade')
    assert.equal(r7.fromVersion, 8)
    assert.equal(r7.toVersion, LATEST_PG_SCHEMA_VERSION)
    assert.deepEqual(r7.appliedVersions, [9, 10])
    const v9Queries = mock.queries.slice(countBeforeV8)
    assert.ok(
      v9Queries.some(
        (q) =>
          q.sql.includes("table_schema = 'ws_v8_upgrade'") &&
          q.sql.includes("ARRAY['events', 'content_turns', 'page_revisions', 'session_execution_leases']") &&
          q.sql.includes('idx_content_turns_agent') &&
          q.sql.includes('events_agent_seq'),
      ),
    )
    assert.ok(
      v9Queries.some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS "ws_v8_upgrade".agent_read_cursors')),
    )
  })

  test('ensurePgCoreMigrations handles legacy schemas missing biu_schema_meta and resumes cleanly after mid-run failure', async () => {
    let failV3Once = true
    const mock = createStatefulMockPgPool({
      missingMetaSchemas: new Set(['ws_legacy']),
      failOnSql: (sql) => {
        if (failV3Once && sql.includes('record_meta ADD COLUMN IF NOT EXISTS sort_order')) {
          failV3Once = false
          return new Error('transient lock timeout on v3')
        }
        return null
      },
    })
    const queryable = mock.pool as unknown as PgQueryable

    // First attempt creates biu_schema_meta, applies v1 & v2, then fails on v3
    await assert.rejects(() => ensurePgCoreMigrations(queryable, 'ws_legacy'), /transient lock timeout on v3/)
    assert.equal(await getPgSchemaVersion(queryable, 'ws_legacy'), 2)

    // Retry resumes cleanly from v3 without re-applying v1/v2
    const retry = await ensurePgCoreMigrations(queryable, 'ws_legacy')
    assert.equal(retry.fromVersion, 2)
    assert.equal(retry.toVersion, LATEST_PG_SCHEMA_VERSION)
    assert.deepEqual(
      retry.appliedVersions,
      PG_CORE_MIGRATIONS.filter((m) => m.version >= 3).map((m) => m.version),
    )
  })

  test('PostgresSqlDriver runs ensurePgCoreMigrations once per schema per pool lifetime and re-runs after dropWorkspace', async () => {
    const mock = createStatefulMockPgPool()
    const driver = new PostgresSqlDriver('postgres://localhost/biu', { pool: mock.pool })

    try {
      // Concurrent queries against public schema trigger DDL + migrations exactly once
      await Promise.all([
        driver.query('SELECT 1'),
        driver.query('SELECT 2'),
        driver.query('SELECT 3'),
      ])
      assert.equal(mock.queries.filter((q) => q.sql === PG_SCHEMA_DDL).length, 1)
      assert.equal(mock.schemaVersions.get('public'), LATEST_PG_SCHEMA_VERSION)

      // Workspace driver initializes its own schema once
      const ws = driver.forWorkspace('ws-alpha')
      await Promise.all([ws.query('SELECT 1'), ws.query('SELECT 2')])
      assert.equal(mock.queries.filter((q) => q.sql === PG_CORE_TABLES_DDL).length, 1)
      const wsSchemas = [...mock.schemaVersions.keys()].filter((k) => k.startsWith('ws_'))
      assert.equal(wsSchemas.length, 1)
      assert.equal(mock.schemaVersions.get(wsSchemas[0]!), LATEST_PG_SCHEMA_VERSION)

      // Dropping workspace clears schema cache so next use re-initializes
      await driver.dropWorkspace('ws-alpha')
      mock.schemaVersions.delete(wsSchemas[0]!)
      const wsAgain = driver.forWorkspace('ws-alpha')
      await wsAgain.query('SELECT 1')
      assert.equal(mock.queries.filter((q) => q.sql === PG_CORE_TABLES_DDL).length, 2)
      assert.equal(mock.schemaVersions.get(wsSchemas[0]!), LATEST_PG_SCHEMA_VERSION)
    } finally {
      await driver.close()
    }
  })

  test('sql-observer and workspace-name helpers stay dialect-neutral and backward compatible', () => {
    const prev = getSqlObserver()
    const seen: string[] = []
    try {
      setSqlObserver((ev) => seen.push(ev.sql))
      assert.equal(getSqliteObserver(), getSqlObserver())

      setSqliteObserver((ev) => seen.push(`legacy:${ev.sql}`))
      assert.equal(getSqlObserver(), getSqliteObserver())
      getSqlObserver()?.({ sql: 'SELECT 1', op: 'get', durationMs: 1 })
      assert.deepEqual(seen, ['legacy:SELECT 1'])
    } finally {
      setSqlObserver(prev)
    }

    assert.equal(WORKSPACES_DIR_NAME, 'workspaces')
    assert.equal(safeWorkspaceDirName('ws_abc123'), 'ws_abc123')
    assert.match(safeWorkspaceDirName('../bad/ws'), /^[a-zA-Z0-9._-]+_[0-9a-f]{12}$/)

    const prevPgPoolProvider = getPgPoolStatsProvider()
    try {
      registerPgPoolStatsProvider(null)
      assert.equal(getPgPoolStatsSnapshot(), null)
      registerPgPoolStatsProvider(() => ({ totalCount: 4, idleCount: 1, waitingCount: 0, max: 20 }))
      assert.deepEqual(getPgPoolStatsSnapshot(), { totalCount: 4, idleCount: 1, waitingCount: 0, max: 20 })
      registerPgPoolStatsProvider(null)
      assert.equal(getPgPoolStatsSnapshot(), null)
    } finally {
      registerPgPoolStatsProvider(prevPgPoolProvider)
    }
  })
})

describe('PostgreSQL vs SQLite static decoupling & schema parity', () => {
  test('PG modules have zero SQLite imports and host-storage has zero PG imports or pg-* files', () => {
    const cloudFiles = readdirSync(CLOUD_HOST_DIR).filter((f) => !f.endsWith('.test.ts') && !f.endsWith('.d.mts'))
    const storageFiles = readdirSync(STORAGE_HOST_DIR).filter((f) => !f.endsWith('.test.ts') && !f.endsWith('.d.mts'))
    const importSpecifiers = (dir: string, file: string): string[] => {
      const src = readFileSync(join(dir, file), 'utf8')
      const specs: string[] = []
      for (const m of src.matchAll(/\b(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+['"]([^'"]+)['"]/g)) {
        if (m[1]) specs.push(m[1])
      }
      for (const m of src.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        if (m[1]) specs.push(m[1])
      }
      return specs
    }

    const forbiddenForPg = [
      /^node:sqlite$/,
      /sqlite-/i,
      /\/sqlite(?:\.ts)?$/,
      /workspace-shards/,
      /biu-migrate/,
      /biu-schema/,
      /events-migrate/,
      /^piscina$/,
    ]
    for (const file of cloudFiles) {
      for (const spec of importSpecifiers(CLOUD_HOST_DIR, file)) {
        for (const re of forbiddenForPg) {
          assert.equal(re.test(spec), false, `Cloud/PG module ${file} must not import SQLite module "${spec}"`)
        }
      }
    }

    // host-storage must contain zero pg-* files and zero "pg" dependency
    assert.deepEqual(
      readdirSync(STORAGE_HOST_DIR).filter((f) => f.startsWith('pg-')),
      [],
      'packages/host-storage/src/host/ must contain zero pg-* files',
    )
    const storagePkg = JSON.parse(readFileSync(STORAGE_PKG_JSON, 'utf8')) as {
      dependencies?: Record<string, string>
    }
    assert.equal(storagePkg.dependencies?.pg, undefined, 'packages/host-storage/package.json must not depend on pg')

    const forbiddenForStorage = [/^pg$/, /pg-driver/, /pg-schema/, /pg-migrate/, /pg-sql-translate/, /@biu\/host-drivers-cloud/]
    for (const file of storageFiles) {
      for (const spec of importSpecifiers(STORAGE_HOST_DIR, file)) {
        for (const re of forbiddenForStorage) {
          assert.equal(re.test(spec), false, `host-storage module ${file} must not import PG module "${spec}"`)
        }
      }
    }

    // Dialect-neutral shared helpers must import neither pg nor concrete SQLite drivers/fs
    for (const neutral of ['sql-observer.ts', 'workspace-name.ts']) {
      for (const spec of importSpecifiers(STORAGE_HOST_DIR, neutral)) {
        assert.equal(
          /^pg$|^node:sqlite$|^node:fs|@biu\/host-drivers-local|sqlite-|pg-/.test(spec),
          false,
          `${neutral} must stay dialect-neutral (found "${spec}")`,
        )
      }
    }
  })

  test('SQLite createLatestSchema and PostgreSQL PG_CORE_TABLES_DDL have zero unintentional schema drift', () => {
    const db = openSqlite(':memory:')
    const sqliteTables = new Map<string, { columns: Set<string>; pkColumns: string[] }>()
    try {
      createLatestSchema(db)
      for (const t of tableNames(db)) {
        if (
          t.startsWith('sqlite_') ||
          t.startsWith('pages_fts') ||
          t === 'channel_messages_fts' ||
          t.startsWith('channel_messages_fts_')
        ) {
          continue
        }
        const info = db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string; pk: number }>
        const pkColumns = info
          .filter((r) => r.pk > 0)
          .sort((a, b) => a.pk - b.pk)
          .map((r) => r.name)
        sqliteTables.set(t, {
          columns: new Set(info.map((r) => r.name)),
          pkColumns,
        })
      }

      // Legacy dropped columns must not survive on fresh SQLite schemas
      assert.equal(tableColumnNames(db, 'pages').includes('notes'), false)
      assert.equal(tableColumnNames(db, 'tasks').includes('description'), false)
      assert.equal(tableColumnNames(db, 'tags').includes('notes'), false)
    } finally {
      db.close()
    }

    const pgMeta = parsePgSchemaTableMeta(PG_CORE_TABLES_DDL)

    // Legacy dropped columns must not exist in PG schema either
    assert.equal(pgMeta.get('pages')?.columns.includes('notes'), false)
    assert.equal(pgMeta.get('tasks')?.columns.includes('description'), false)
    assert.equal(pgMeta.get('tags')?.columns.includes('notes'), false)

    // Intentional PG-only tables:
    // - biu_schema_meta: PG metadata store replacing SQLite PRAGMA user_version
    // - workspace_shard_meta: created lazily by workspace-shards.ts in SQLite
    const EXPECTED_PG_ONLY_TABLES = new Set([
      'biu_schema_meta',
      'workspace_shard_meta',
    ])

    // Zero expected column drift between SQLite and PostgreSQL schemas
    const EXPECTED_PG_ONLY_COLUMNS: Record<string, string[]> = {}

    const onlyInSqliteTables = [...sqliteTables.keys()].filter((t) => !pgMeta.has(t)).sort()
    const onlyInPgTables = [...pgMeta.keys()].filter((t) => !sqliteTables.has(t)).sort()

    assert.deepEqual(onlyInSqliteTables, [], `Tables exist in SQLite biu-schema.ts but missing from pg-schema.ts`)
    assert.deepEqual(
      onlyInPgTables,
      [...EXPECTED_PG_ONLY_TABLES].sort(),
      `Unexpected PG-only tables drift detected between biu-schema.ts and pg-schema.ts`,
    )

    for (const [table, sqliteInfo] of sqliteTables.entries()) {
      const pgInfo = pgMeta.get(table)!
      const pgCols = new Set(pgInfo.columns)
      const onlySqliteCols = [...sqliteInfo.columns].filter((c) => !pgCols.has(c)).sort()
      const onlyPgCols = [...pgCols].filter((c) => !sqliteInfo.columns.has(c)).sort()
      const expectedOnlyPg = (EXPECTED_PG_ONLY_COLUMNS[table] ?? []).slice().sort()

      assert.deepEqual(
        onlySqliteCols,
        [],
        `Table "${table}" has columns in SQLite biu-schema.ts missing from pg-schema.ts: ${onlySqliteCols.join(', ')}`,
      )
      assert.deepEqual(
        onlyPgCols,
        expectedOnlyPg,
        `Table "${table}" has unexpected column drift in pg-schema.ts vs biu-schema.ts`,
      )
      assert.deepEqual(
        sqliteInfo.pkColumns,
        pgInfo.pkColumns,
        `Table "${table}" primary key mismatch between SQLite and PostgreSQL`,
      )
    }

    // Verify events schema parity between events-migrate.ts and buildPgEventsSchemaDdl()
    const evDb = openSqlite(':memory:')
    try {
      migrateEvents(evDb)
      const sqliteEventCols = tableColumnNames(evDb, 'events').sort()
      const pgEventsMeta = parsePgSchemaTableMeta(buildPgEventsSchemaDdl('events'))
      const pgEventCols = [...(pgEventsMeta.get('events')?.columns ?? [])].sort()
      assert.deepEqual(sqliteEventCols, pgEventCols, 'events table columns must match between SQLite and PG')
    } finally {
      evDb.close()
    }
  })
})
