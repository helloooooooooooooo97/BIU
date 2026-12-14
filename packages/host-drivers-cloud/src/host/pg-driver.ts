import { performance } from 'node:perf_hooks'
import { Pool, TypeOverrides, type PoolClient, type PoolConfig, type QueryResult } from 'pg'
import {
  PG_CORE_TABLES_DDL,
  PG_SCHEMA_DDL,
  buildPgEventsSchemaDdl,
  pgWorkspaceEventsSchemaName,
  pgWorkspaceSchemaName,
  quotePgIdentifier,
} from './pg-schema.ts'
import { ensurePgCoreMigrations } from './pg-migrate.ts'
import {
  parsePgSchemaTableMeta,
  parseSqliteControlCommand,
  quoteIdent,
  translateSql,
} from './pg-sql-translate.mjs'
import {
  getPgPoolStatsProvider,
  getSqlObserver,
  registerPgPoolStatsProvider,
  type PgPoolStatsSnapshot,
} from '@biu/host-storage/sql-observer'
import { safeWorkspaceDirName } from '@biu/host-storage/workspace-name'
import type {
  SqlBatchQuery,
  SqlBatchStatement,
  SqlDialect,
  SqlDriverPort,
  SqlHealthResult,
  SqlMetricEvent,
  SqlRow,
  SqlRunResult,
  SqlTx,
} from '@biu/host-runtime/ports'

export interface TranslateSqlOptions {
  eventsSchema?: string
  tableMeta?: Map<string, { columns: string[]; pkColumns: string[]; hasIdColumn?: boolean; hasSerialId?: boolean }>
}

export const BIU_PG_TABLE_META = parsePgSchemaTableMeta(PG_SCHEMA_DDL)

/** Fast-path detector for SQLite control commands (`PRAGMA`, `ATTACH`, `DETACH`). */
const PG_CONTROL_CMD_RE = /^\s*(?:PRAGMA|ATTACH|DETACH)\b/i

/**
 * Fast-path detector for SQLite-specific syntax that requires translation.
 * Native portable PostgreSQL SQL (`$1..$N`, `INSERT ... ON CONFLICT DO UPDATE`, `= ANY($1::text[])`,
 * `lower(...)`, `GREATEST(...)`, `strpos(...)`, `CAST(... AS BIGINT)`) fails this single regex test
 * in nanoseconds and bypasses full tokenization & regex rewriting completely.
 */
const PG_SQLITE_SYNTAX_RE =
  /\?|\bINSERT\s+OR\b|\bBEGIN\s+(?:IMMEDIATE|EXCLUSIVE|DEFERRED)\b|\b(?:eventsdb|temp)\.|\bWITHOUT\s+ROWID\b|\b(?:json_each|json_extract|instr|sqlite_master)\b|\bCOLLATE\s+NOCASE\b|\bCROSS\s+JOIN\b|\browid\b|\bAS\s+INTEGER\b|\b(?:CREATE\s+VIRTUAL\s+TABLE|CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER|DROP\s+TRIGGER|VACUUM|pages_fts|channel_messages_fts)\b|\b(?:MAX|MIN)\s*\([^)]*,/i

/**
 * Translates SQLite-flavored SQL into PostgreSQL-compatible SQL:
 * - Converts `?` placeholders (outside literals & comments) to `$1, $2, ...`
 * - Rewrites `INSERT OR IGNORE INTO ...` -> `INSERT INTO ... ON CONFLICT DO NOTHING`
 * - Rewrites `INSERT OR REPLACE INTO ...` -> `INSERT INTO ... ON CONFLICT (<pk>) DO UPDATE SET ...`
 * - Rewrites `BEGIN IMMEDIATE|EXCLUSIVE|DEFERRED` -> `BEGIN`
 * - Rewrites `eventsdb.` schema prefix -> `events.` (or workspace events schema)
 * - Rewrites `temp.` -> `pg_temp.`, strips `WITHOUT ROWID`
 * - Rewrites `json_each`, `json_extract`, `COLLATE NOCASE`, `instr`, `CAST(... AS INTEGER)`, `CROSS JOIN ... ON`, `sqlite_master`
 */
export function translateSqlForPostgres(sql: string, opts?: TranslateSqlOptions): string {
  return translateSql(sql, {
    eventsSchema: opts?.eventsSchema ?? 'events',
    tableMeta: opts?.tableMeta ?? BIU_PG_TABLE_META,
  })
}

export function createPgTypeOverrides(): TypeOverrides {
  const types = new TypeOverrides()
  // OID 20 = int8 (BIGINT): return JS safe integer number
  types.setTypeParser(20, (val: string) => {
    const num = Number(val)
    return Number.isSafeInteger(num) ? num : val
  })
  // OID 114 = json, OID 3802 = jsonb: return raw UTF-8 JSON string matching SQLite TEXT columns
  types.setTypeParser(114, (val: string) => val)
  types.setTypeParser(3802, (val: string) => val)
  return types
}

export const PG_TYPES = createPgTypeOverrides()

export function normalizePgParamValue(val: unknown): unknown {
  if (val === undefined) return null
  if (typeof val === 'boolean') return val ? 1 : 0
  if (typeof val === 'bigint') {
    const num = Number(val)
    return Number.isSafeInteger(num) ? num : val.toString()
  }
  if (val instanceof Uint8Array && !Buffer.isBuffer(val)) {
    return Buffer.from(val.buffer, val.byteOffset, val.byteLength)
  }
  if (val instanceof ArrayBuffer) {
    return Buffer.from(val)
  }
  return val
}

export function normalizePgParams(params?: readonly unknown[]): unknown[] | undefined {
  if (!params) return undefined
  const out = new Array<unknown>(params.length)
  for (let i = 0; i < params.length; i++) {
    out[i] = normalizePgParamValue(params[i])
  }
  return out
}

export async function emulatePgControlCommand(
  queryable: Pick<PoolClient, 'query'>,
  rawSql: string,
  ctx: { mainSchema: string; eventsSchema: string; dbPath?: string },
): Promise<{ handled: boolean; rows: SqlRow[] }> {
  const cmd = parseSqliteControlCommand(rawSql)
  if (!cmd) return { handled: false, rows: [] }
  if (cmd.kind === 'attach' || cmd.kind === 'detach') {
    return { handled: true, rows: [] }
  }
  const targetSchema =
    cmd.schema.toLowerCase() === 'eventsdb'
      ? ctx.eventsSchema
      : cmd.schema && cmd.schema.toLowerCase() !== 'main'
        ? cmd.schema
        : ctx.mainSchema

  switch (cmd.name) {
    case 'database_list':
      return {
        handled: true,
        rows: [{ seq: 0, name: 'main', file: ctx.dbPath ?? '' }],
      }
    case 'user_version': {
      const qSchema = quoteIdent(targetSchema)
      if (cmd.assignValue !== undefined) {
        const ver = Number.parseInt(String(cmd.assignValue), 10) || 0
        await queryable.query(
          `INSERT INTO ${qSchema}.biu_schema_meta (key, value) VALUES ('user_version', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [String(ver)],
        )
        return { handled: true, rows: [] }
      }
      const res = await queryable.query(`SELECT value FROM ${qSchema}.biu_schema_meta WHERE key = 'user_version'`)
      const ver = Number(res.rows[0]?.value) || 0
      return { handled: true, rows: [{ user_version: ver }] }
    }
    case 'table_info': {
      if (!cmd.arg) return { handled: true, rows: [] }
      const res = await queryable.query(
        `SELECT
           (a.attnum - 1)::int AS cid,
           a.attname::text AS name,
           CASE
             WHEN t.typname IN ('int2', 'int4', 'int8') THEN 'INTEGER'
             WHEN t.typname IN ('float4', 'float8', 'numeric') THEN 'REAL'
             WHEN t.typname = 'bytea' THEN 'BLOB'
             ELSE 'TEXT'
           END AS type,
           CASE WHEN a.attnotnull THEN 1 ELSE 0 END AS notnull,
           pg_get_expr(ad.adbin, ad.adrelid)::text AS dflt_value,
           COALESCE(pk.pk_pos, 0)::int AS pk
         FROM pg_catalog.pg_class c
         INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         INNER JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         INNER JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
         LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = c.oid AND ad.adnum = a.attnum
         LEFT JOIN LATERAL (
           SELECT ord.pos::int AS pk_pos
           FROM pg_catalog.pg_index i,
                unnest(i.indkey) WITH ORDINALITY AS ord(attnum, pos)
           WHERE i.indrelid = c.oid AND i.indisprimary AND ord.attnum = a.attnum
           LIMIT 1
         ) pk ON TRUE
         WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'v', 'm')
         ORDER BY a.attnum ASC`,
        [targetSchema, cmd.arg],
      )
      return { handled: true, rows: res.rows as SqlRow[] }
    }
    case 'index_info': {
      if (!cmd.arg) return { handled: true, rows: [] }
      const res = await queryable.query(
        `SELECT
           (ord.pos - 1)::int AS seqno,
           a.attnum::int AS cid,
           a.attname::text AS name
         FROM pg_catalog.pg_class ic
         INNER JOIN pg_catalog.pg_namespace n ON n.oid = ic.relnamespace
         INNER JOIN pg_catalog.pg_index ix ON ix.indexrelid = ic.oid
         INNER JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS ord(attnum, pos) ON ord.pos <= ix.indnkeyatts
         LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = ord.attnum
         WHERE n.nspname = $1 AND ic.relname = $2
         ORDER BY ord.pos ASC`,
        [targetSchema, cmd.arg],
      )
      return { handled: true, rows: res.rows as SqlRow[] }
    }
    case 'journal_mode':
      return { handled: true, rows: [{ journal_mode: 'wal' }] }
    case 'wal_checkpoint':
      return { handled: true, rows: [{ busy: 0, log: 0, checkpointed: 0 }] }
    case 'synchronous':
      return { handled: true, rows: [{ synchronous: 1 }] }
    case 'busy_timeout':
      return { handled: true, rows: [{ timeout: 5000 }] }
    case 'foreign_keys':
      return { handled: true, rows: [{ foreign_keys: 1 }] }
    default:
      return { handled: true, rows: [] }
  }
}

export const DEFAULT_PG_POOL_MAX = 20

export interface PostgresSqlDriverOptions extends Omit<PoolConfig, 'connectionString'> {
  /** Automatically run idempotent BIU PostgreSQL DDL on first connect (default: true). */
  autoEnsureSchema?: boolean
  /** Optional pre-constructed `pg.Pool` instance (e.g. for dependency injection / tests). */
  pool?: Pool
  /** Optional target schema (default: `public`). */
  mainSchema?: string
  /** Optional target events schema (default: `events`). */
  eventsSchema?: string
}

type TaggedPoolClient = PoolClient & { __biuSearchPath?: string }

interface PgSharedPoolState {
  readonly pool: Pool
  readonly autoEnsureSchema: boolean
  readonly ensuredCoreSchemas: Map<string, Promise<void>>
  readonly ensuredEventSchemas: Map<string, Promise<void>>
  readonly workspaceDrivers: Map<string, PostgresSqlDriver>
  readonly eventsDrivers: Map<string, PostgresSqlDriver>
  hasScopedSearchPath: boolean
  closed: boolean
}

interface PgScopedChildConfig {
  state: PgSharedPoolState
  root: PostgresSqlDriver
  mainSchema: string
  eventsSchema: string
  isEventsOnly: boolean
}

function toRunResult(res: Pick<QueryResult, 'rows' | 'rowCount'>): SqlRunResult {
  const first = res.rows?.[0] as Record<string, unknown> | undefined
  const rowid = first?.id ?? first?.rowid
  const changes = res.rowCount ?? 0
  return typeof rowid === 'number' || typeof rowid === 'string'
    ? { changes, lastInsertRowid: rowid }
    : { changes }
}

function extractPgErrorCode(err: unknown): string | number {
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; errno?: unknown; name?: unknown }
    if (typeof e.code === 'string' && e.code) return e.code
    if (typeof e.code === 'number') return e.code
    if (typeof e.errno === 'number') return e.errno
    if (typeof e.name === 'string' && e.name) return e.name
  }
  return 'PG_ERROR'
}

function formatSearchPath(schema: string): string {
  if (schema === 'public') return 'public'
  return quotePgIdentifier(schema)
}

async function ensureClientSearchPath(client: TaggedPoolClient, desiredSearchPath: string): Promise<void> {
  // Fresh PostgreSQL connections start on default search_path (`"$user", public`),
  // so `public` requires zero roundtrips on untouched connections.
  if (client.__biuSearchPath === undefined && desiredSearchPath === 'public') {
    client.__biuSearchPath = 'public'
    return
  }
  if (client.__biuSearchPath === desiredSearchPath) return
  await client.query(`SET search_path TO ${desiredSearchPath}`)
  client.__biuSearchPath = desiredSearchPath
}

/**
 * Distributed PostgreSQL `SqlDriverPort` backed directly by `pg.Pool`.
 * Supports lightweight schema-scoped workspace & events views sharing the same `pg.Pool`
 * with cached per-client `search_path` (zero extra roundtrips on warm connections) and
 * zero-regex native SQL fast paths.
 */
export class PostgresSqlDriver implements SqlDriverPort {
  readonly driver = 'postgres'
  readonly dialect: SqlDialect = 'postgres'
  readonly isDistributed = true

  private readonly state: PgSharedPoolState
  private readonly root: PostgresSqlDriver
  private readonly isScopedView: boolean
  readonly mainSchema: string
  readonly eventsSchema: string
  private readonly isEventsOnly: boolean
  private readonly desiredSearchPath: string
  private readonly poolStatsProvider: (() => PgPoolStatsSnapshot | null) | null

  constructor(connectionString: string, opts: PostgresSqlDriverOptions = {}, scoped?: PgScopedChildConfig) {
    if (scoped) {
      this.state = scoped.state
      this.root = scoped.root
      this.isScopedView = true
      this.mainSchema = scoped.mainSchema
      this.eventsSchema = scoped.eventsSchema
      this.isEventsOnly = scoped.isEventsOnly
      this.desiredSearchPath = formatSearchPath(scoped.mainSchema)
      this.poolStatsProvider = null
      if (scoped.mainSchema !== 'public') {
        this.state.hasScopedSearchPath = true
      }
      return
    }

    const { autoEnsureSchema = true, pool, mainSchema = 'public', eventsSchema = 'events', ...poolConfig } = opts
    const poolOptionsMax = (pool as unknown as { options?: { max?: unknown } } | undefined)?.options?.max
    const rawMax = poolConfig.max ?? poolOptionsMax ?? DEFAULT_PG_POOL_MAX
    const resolvedMax =
      typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 0 ? rawMax : DEFAULT_PG_POOL_MAX
    const resolvedPool =
      pool ??
      new Pool({
        connectionString,
        application_name: 'biu',
        max: DEFAULT_PG_POOL_MAX,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
        allowExitOnIdle: true,
        types: PG_TYPES,
        ...poolConfig,
      })
    resolvedPool.on?.('error', () => {
      // pg.Pool evicts broken idle clients automatically; keep a listener so Node never crashes.
    })
    this.state = {
      pool: resolvedPool,
      autoEnsureSchema,
      ensuredCoreSchemas: new Map(),
      ensuredEventSchemas: new Map(),
      workspaceDrivers: new Map(),
      eventsDrivers: new Map(),
      hasScopedSearchPath: mainSchema !== 'public',
      closed: false,
    }
    this.root = this
    this.isScopedView = false
    this.mainSchema = mainSchema
    this.eventsSchema = eventsSchema
    this.isEventsOnly = false
    this.desiredSearchPath = formatSearchPath(mainSchema)

    const safeCount = (val: unknown): number =>
      typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : 0
    this.poolStatsProvider = (): PgPoolStatsSnapshot | null => {
      if (this.state.closed) return null
      const p = this.state.pool as unknown as {
        totalCount?: unknown
        idleCount?: unknown
        waitingCount?: unknown
      }
      return {
        totalCount: safeCount(p.totalCount),
        idleCount: safeCount(p.idleCount),
        waitingCount: safeCount(p.waitingCount),
        max: resolvedMax,
      }
    }
    registerPgPoolStatsProvider(this.poolStatsProvider)
  }

  private async ensureSchemaReady(): Promise<void> {
    if (!this.state.autoEnsureSchema) return

    if (this.isEventsOnly) {
      let pending = this.state.ensuredEventSchemas.get(this.mainSchema)
      if (!pending) {
        const schema = this.mainSchema
        pending = this.state.pool
          .query(buildPgEventsSchemaDdl(schema))
          .then(() => undefined)
          .catch((err) => {
            this.state.ensuredEventSchemas.delete(schema)
            throw err
          })
        this.state.ensuredEventSchemas.set(schema, pending)
      }
      await pending
      return
    }

    let pending = this.state.ensuredCoreSchemas.get(this.mainSchema)
    if (!pending) {
      const schema = this.mainSchema
      if (schema === 'public' && this.eventsSchema === 'events') {
        pending = (
          this.state.hasScopedSearchPath
            ? (async () => {
                const client = (await this.state.pool.connect()) as TaggedPoolClient
                let destroy = false
                try {
                  try {
                    await ensureClientSearchPath(client, 'public')
                  } catch (err) {
                    destroy = true
                    throw err
                  }
                  await client.query(PG_SCHEMA_DDL)
                  await ensurePgCoreMigrations(client, 'public')
                } catch (err) {
                  destroy = true
                  throw err
                } finally {
                  client.release(destroy)
                }
              })()
            : (async () => {
                await this.state.pool.query(PG_SCHEMA_DDL)
                await ensurePgCoreMigrations(this.state.pool, 'public')
              })()
        ).catch((err) => {
          this.state.ensuredCoreSchemas.delete(schema)
          throw err
        })
      } else {
        const desiredPath = this.desiredSearchPath
        const ensureEventsToo = !this.isScopedView && this.eventsSchema !== 'events'
        const eventsSchema = this.eventsSchema
        pending = (async () => {
          if (ensureEventsToo) {
            await this.state.pool.query(buildPgEventsSchemaDdl(eventsSchema))
          }
          const client = (await this.state.pool.connect()) as TaggedPoolClient
          let destroy = false
          try {
            if (schema !== 'public') {
              await client.query(`CREATE SCHEMA IF NOT EXISTS ${quotePgIdentifier(schema)}`)
            }
            try {
              await ensureClientSearchPath(client, desiredPath)
            } catch (err) {
              destroy = true
              throw err
            }
            await client.query(PG_CORE_TABLES_DDL)
            await ensurePgCoreMigrations(client, schema)
          } catch (err) {
            destroy = true
            throw err
          } finally {
            client.release(destroy)
          }
        })().catch((err) => {
          this.state.ensuredCoreSchemas.delete(schema)
          throw err
        })
      }
      this.state.ensuredCoreSchemas.set(schema, pending)
    }
    await pending
  }

  private prepareSql(sql: string, native: boolean): string {
    if (native || !PG_SQLITE_SYNTAX_RE.test(sql)) {
      return sql
    }
    return translateSqlForPostgres(sql, { eventsSchema: this.eventsSchema })
  }

  private async runObserved<R>(op: SqlMetricEvent['op'], sql: string, fn: () => Promise<R>): Promise<R> {
    const obs = getSqlObserver()
    if (!obs) return fn()
    const start = performance.now()
    try {
      const result = await fn()
      const durationMs = performance.now() - start
      try {
        obs({ sql, op, durationMs })
      } catch {
        /* observer failure must never affect query results */
      }
      return result
    } catch (err) {
      const durationMs = performance.now() - start
      try {
        obs({ sql, op, durationMs, errorCode: extractPgErrorCode(err) })
      } catch {
        /* observer failure must never mask PostgreSQL errors */
      }
      throw err
    }
  }

  private async withQueryable<R>(fn: (queryable: Pick<PoolClient, 'query'>) => Promise<R>): Promise<R> {
    // Fast direct pool execution when only `public` schema has ever been used on this pool.
    if (this.mainSchema === 'public' && !this.state.hasScopedSearchPath) {
      return fn(this.state.pool)
    }
    const client = (await this.state.pool.connect()) as TaggedPoolClient
    let destroy = false
    try {
      try {
        await ensureClientSearchPath(client, this.desiredSearchPath)
      } catch (err) {
        destroy = true
        throw err
      }
      return await fn(client)
    } finally {
      client.release(destroy)
    }
  }

  forWorkspace(workspaceId: string): SqlDriverPort {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) return this.root
    const wsDir = safeWorkspaceDirName(ws)
    const wsSchema = pgWorkspaceSchemaName(wsDir)
    const wsEventsSchema = pgWorkspaceEventsSchemaName(wsDir)
    const existing = this.state.workspaceDrivers.get(wsSchema)
    if (existing) return existing
    const child = new PostgresSqlDriver('', {}, {
      state: this.state,
      root: this.root,
      mainSchema: wsSchema,
      eventsSchema: wsEventsSchema,
      isEventsOnly: false,
    })
    this.state.workspaceDrivers.set(wsSchema, child)
    return child
  }

  forEvents(workspaceId?: string): SqlDriverPort {
    const ws = String(workspaceId ?? '').trim()
    const evSchema = ws ? pgWorkspaceEventsSchemaName(safeWorkspaceDirName(ws)) : 'events'
    const existing = this.state.eventsDrivers.get(evSchema)
    if (existing) return existing
    const child = new PostgresSqlDriver('', {}, {
      state: this.state,
      root: this.root,
      mainSchema: evSchema,
      eventsSchema: evSchema,
      isEventsOnly: true,
    })
    this.state.eventsDrivers.set(evSchema, child)
    return child
  }

  async hasWorkspace(workspaceId: string): Promise<boolean> {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) return false
    const wsSchema = pgWorkspaceSchemaName(safeWorkspaceDirName(ws))
    const res = await this.state.pool.query(
      'SELECT 1 AS ok FROM pg_catalog.pg_namespace WHERE nspname = $1 LIMIT 1',
      [wsSchema],
    )
    return res.rows.length > 0
  }

  async dropWorkspace(workspaceId: string): Promise<void> {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) return
    const wsDir = safeWorkspaceDirName(ws)
    const wsSchema = pgWorkspaceSchemaName(wsDir)
    const wsEventsSchema = pgWorkspaceEventsSchemaName(wsDir)
    this.state.workspaceDrivers.delete(wsSchema)
    this.state.eventsDrivers.delete(wsEventsSchema)
    this.state.ensuredCoreSchemas.delete(wsSchema)
    this.state.ensuredEventSchemas.delete(wsEventsSchema)
    await this.state.pool.query(
      `DROP SCHEMA IF EXISTS ${quotePgIdentifier(wsSchema)} CASCADE; DROP SCHEMA IF EXISTS ${quotePgIdentifier(wsEventsSchema)} CASCADE`,
    )
  }

  private async runQuery<T>(sql: string, params: readonly unknown[] | undefined, native: boolean): Promise<T[]> {
    await this.ensureSchemaReady()
    return this.withQueryable(async (q) => {
      if (!native && PG_CONTROL_CMD_RE.test(sql)) {
        const ctrl = await emulatePgControlCommand(q, sql, {
          mainSchema: this.mainSchema,
          eventsSchema: this.eventsSchema,
        })
        if (ctrl.handled) return ctrl.rows as T[]
      }
      const prepared = this.prepareSql(sql, native)
      const res = await this.runObserved('all', prepared, () =>
        q.query(prepared, normalizePgParams(params)),
      )
      return res.rows as T[]
    })
  }

  private async runQueryOne<T>(sql: string, params: readonly unknown[] | undefined, native: boolean): Promise<T | null> {
    await this.ensureSchemaReady()
    return this.withQueryable(async (q) => {
      if (!native && PG_CONTROL_CMD_RE.test(sql)) {
        const ctrl = await emulatePgControlCommand(q, sql, {
          mainSchema: this.mainSchema,
          eventsSchema: this.eventsSchema,
        })
        if (ctrl.handled) return ((ctrl.rows[0] as T | undefined) ?? null)
      }
      const prepared = this.prepareSql(sql, native)
      const res = await this.runObserved('get', prepared, () =>
        q.query(prepared, normalizePgParams(params)),
      )
      return (res.rows[0] as T | undefined) ?? null
    })
  }

  private async runExecute(sql: string, params: readonly unknown[] | undefined, native: boolean): Promise<SqlRunResult> {
    await this.ensureSchemaReady()
    return this.withQueryable(async (q) => {
      if (!native && PG_CONTROL_CMD_RE.test(sql)) {
        const ctrl = await emulatePgControlCommand(q, sql, {
          mainSchema: this.mainSchema,
          eventsSchema: this.eventsSchema,
        })
        if (ctrl.handled) return { changes: 0 }
      }
      const prepared = this.prepareSql(sql, native)
      const res = await this.runObserved('run', prepared, () =>
        q.query(prepared, normalizePgParams(params)),
      )
      return toRunResult(res)
    })
  }

  query<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    return this.runQuery<T>(sql, params, false)
  }

  queryOne<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null> {
    return this.runQueryOne<T>(sql, params, false)
  }

  execute(sql: string, params?: readonly unknown[]): Promise<SqlRunResult> {
    return this.runExecute(sql, params, false)
  }

  queryNative<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    return this.runQuery<T>(sql, params, true)
  }

  queryOneNative<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null> {
    return this.runQueryOne<T>(sql, params, true)
  }

  executeNative(sql: string, params?: readonly unknown[]): Promise<SqlRunResult> {
    return this.runExecute(sql, params, true)
  }

  async execRaw(sql: string): Promise<void> {
    await this.ensureSchemaReady()
    await this.withQueryable(async (q) => {
      if (PG_CONTROL_CMD_RE.test(sql)) {
        const ctrl = await emulatePgControlCommand(q, sql, {
          mainSchema: this.mainSchema,
          eventsSchema: this.eventsSchema,
        })
        if (ctrl.handled) return
      }
      const prepared = this.prepareSql(sql, false)
      await this.runObserved('exec', prepared, () => q.query(prepared))
    })
  }

  async queryBatch(queries: readonly SqlBatchQuery[]): Promise<unknown[]> {
    if (queries.length === 0) return []
    await this.ensureSchemaReady()
    const client = (await this.state.pool.connect()) as TaggedPoolClient
    let destroy = false
    try {
      if (this.state.hasScopedSearchPath || this.mainSchema !== 'public') {
        try {
          await ensureClientSearchPath(client, this.desiredSearchPath)
        } catch (err) {
          destroy = true
          throw err
        }
      }
      const out = new Array<unknown>(queries.length)
      for (let i = 0; i < queries.length; i++) {
        const q = queries[i]!
        if (PG_CONTROL_CMD_RE.test(q.sql)) {
          const ctrl = await emulatePgControlCommand(client, q.sql, {
            mainSchema: this.mainSchema,
            eventsSchema: this.eventsSchema,
          })
          if (ctrl.handled) {
            out[i] = q.single ? (ctrl.rows[0] ?? null) : ctrl.rows
            continue
          }
        }
        const prepared = this.prepareSql(q.sql, false)
        const op = q.single ? 'get' : 'all'
        const res = await this.runObserved(op, prepared, () =>
          client.query(prepared, normalizePgParams(q.params)),
        )
        out[i] = q.single ? (res.rows[0] ?? null) : res.rows
      }
      return out
    } finally {
      client.release(destroy)
    }
  }

  async executeBatch(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]> {
    if (statements.length === 0) return []
    return this.transaction(async (tx) => {
      const out = new Array<SqlRunResult>(statements.length)
      for (let i = 0; i < statements.length; i++) {
        const stmt = statements[i]!
        out[i] = await tx.execute(stmt.sql, stmt.params)
      }
      return out
    })
  }

  async transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T> {
    await this.ensureSchemaReady()
    const client = (await this.state.pool.connect()) as TaggedPoolClient
    // Run session-level search_path switch BEFORE BEGIN when switching schemas on a client so:
    // 1) A rolled-back tx never invalidates `client.__biuSearchPath`, and
    // 2) Subsequent transactions on the same workspace pay 0 extra roundtrips.
    if (this.state.hasScopedSearchPath || this.mainSchema !== 'public') {
      try {
        await ensureClientSearchPath(client, this.desiredSearchPath)
      } catch (err) {
        client.release(true)
        throw err
      }
    }
    let destroy = false
    let active = true

    const ensureActive = () => {
      if (!active) throw new Error('PostgreSQL transaction has already completed')
    }

    const txQuery = async <R = SqlRow>(sql: string, params: readonly unknown[] | undefined, native: boolean) => {
      ensureActive()
      if (!native && PG_CONTROL_CMD_RE.test(sql)) {
        const ctrl = await emulatePgControlCommand(client, sql, {
          mainSchema: this.mainSchema,
          eventsSchema: this.eventsSchema,
        })
        if (ctrl.handled) return ctrl.rows as R[]
      }
      const prepared = this.prepareSql(sql, native)
      const res = await this.runObserved('all', prepared, () =>
        client.query(prepared, normalizePgParams(params)),
      )
      return res.rows as R[]
    }

    const txQueryOne = async <R = SqlRow>(sql: string, params: readonly unknown[] | undefined, native: boolean) => {
      ensureActive()
      if (!native && PG_CONTROL_CMD_RE.test(sql)) {
        const ctrl = await emulatePgControlCommand(client, sql, {
          mainSchema: this.mainSchema,
          eventsSchema: this.eventsSchema,
        })
        if (ctrl.handled) return (ctrl.rows[0] as R | undefined) ?? null
      }
      const prepared = this.prepareSql(sql, native)
      const res = await this.runObserved('get', prepared, () =>
        client.query(prepared, normalizePgParams(params)),
      )
      return (res.rows[0] as R | undefined) ?? null
    }

    const txExecute = async (sql: string, params: readonly unknown[] | undefined, native: boolean) => {
      ensureActive()
      if (!native && PG_CONTROL_CMD_RE.test(sql)) {
        const ctrl = await emulatePgControlCommand(client, sql, {
          mainSchema: this.mainSchema,
          eventsSchema: this.eventsSchema,
        })
        if (ctrl.handled) return { changes: 0 }
      }
      const prepared = this.prepareSql(sql, native)
      const res = await this.runObserved('run', prepared, () =>
        client.query(prepared, normalizePgParams(params)),
      )
      return toRunResult(res)
    }

    const tx: SqlTx = {
      dialect: 'postgres',
      query: <R = SqlRow>(sql: string, params?: readonly unknown[]) => txQuery<R>(sql, params, false),
      queryOne: <R = SqlRow>(sql: string, params?: readonly unknown[]) => txQueryOne<R>(sql, params, false),
      execute: (sql: string, params?: readonly unknown[]) => txExecute(sql, params, false),
      queryNative: <R = SqlRow>(sql: string, params?: readonly unknown[]) => txQuery<R>(sql, params, true),
      queryOneNative: <R = SqlRow>(sql: string, params?: readonly unknown[]) => txQueryOne<R>(sql, params, true),
      executeNative: (sql: string, params?: readonly unknown[]) => txExecute(sql, params, true),
      execRaw: async (sql: string) => {
        ensureActive()
        if (PG_CONTROL_CMD_RE.test(sql)) {
          const ctrl = await emulatePgControlCommand(client, sql, {
            mainSchema: this.mainSchema,
            eventsSchema: this.eventsSchema,
          })
          if (ctrl.handled) return
        }
        const prepared = this.prepareSql(sql, false)
        await this.runObserved('exec', prepared, () => client.query(prepared))
      },
    }

    const obsAtStart = getSqlObserver()
    const txStart = obsAtStart ? performance.now() : 0
    try {
      await client.query('BEGIN')
      const result = await fn(tx)
      await client.query('COMMIT')
      active = false
      const obs = getSqlObserver() ?? obsAtStart
      if (obs) {
        try {
          obs({
            sql: 'TRANSACTION COMMIT',
            op: 'exec',
            durationMs: obsAtStart ? performance.now() - txStart : 0,
            isBeginTx: true,
            isEndTx: true,
          })
        } catch {
          /* observer failure must never affect transaction results */
        }
      }
      return result
    } catch (error) {
      active = false
      try {
        await client.query('ROLLBACK')
      } catch {
        destroy = true
      }
      const obs = getSqlObserver() ?? obsAtStart
      if (obs) {
        try {
          obs({
            sql: 'TRANSACTION ROLLBACK',
            op: 'exec',
            durationMs: obsAtStart ? performance.now() - txStart : 0,
            errorCode: extractPgErrorCode(error),
            isBeginTx: true,
            isEndTx: true,
          })
        } catch {
          /* observer failure must never mask transaction errors */
        }
      }
      throw error
    } finally {
      client.release(destroy)
    }
  }

  async healthCheck(): Promise<SqlHealthResult> {
    const start = performance.now()
    try {
      await this.state.pool.query('SELECT 1 AS ok')
      return {
        ok: true,
        dialect: 'postgres',
        latencyMs: Math.max(0, Math.round((performance.now() - start) * 100) / 100),
      }
    } catch (error) {
      return {
        ok: false,
        dialect: 'postgres',
        latencyMs: Math.max(0, Math.round((performance.now() - start) * 100) / 100),
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async close(): Promise<void> {
    // Scoped workspace/events views share the root pool and never tear it down.
    if (this.isScopedView) return
    if (this.state.closed) return
    this.state.closed = true
    if (this.poolStatsProvider && getPgPoolStatsProvider() === this.poolStatsProvider) {
      registerPgPoolStatsProvider(null)
    }
    this.state.workspaceDrivers.clear()
    this.state.eventsDrivers.clear()
    this.state.ensuredCoreSchemas.clear()
    this.state.ensuredEventSchemas.clear()
    await this.state.pool.end()
  }
}
