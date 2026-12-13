import { performance } from 'node:perf_hooks'
import { Pool, TypeOverrides, type PoolClient, type PoolConfig, type QueryResult } from 'pg'
import { PG_CORE_TABLES_DDL, PG_SCHEMA_DDL, buildPgEventsSchemaDdl } from './pg-schema.ts'
import {
  parsePgSchemaTableMeta,
  parseSqliteControlCommand,
  quoteIdent,
  translateSql,
} from './pg-sql-translate.mjs'
import { getSqliteObserver } from './sqlite-pool.ts'
import type {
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

type TaggedPoolClient = PoolClient & { __biuSearchPath?: string }

/**
 * Distributed PostgreSQL `SqlDriverPort` backed directly by `pg.Pool`.
 */
export class PostgresSqlDriver implements SqlDriverPort {
  readonly driver = 'postgres'
  readonly dialect: SqlDialect = 'postgres'
  readonly isDistributed = true

  private readonly pool: Pool
  private readonly autoEnsureSchema: boolean
  private readonly mainSchema: string
  private readonly eventsSchema: string
  private schemaReadyPromise: Promise<void> | null = null
  private schemaEnsured = false
  private closed = false

  constructor(connectionString: string, opts: PostgresSqlDriverOptions = {}) {
    const { autoEnsureSchema = true, pool, mainSchema = 'public', eventsSchema = 'events', ...poolConfig } = opts
    this.pool =
      pool ??
      new Pool({
        connectionString,
        application_name: 'biu',
        max: 4,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
        allowExitOnIdle: true,
        types: PG_TYPES,
        ...poolConfig,
      })
    this.pool.on?.('error', () => {
      // pg.Pool evicts broken idle clients automatically; keep a listener so Node never crashes.
    })
    this.autoEnsureSchema = autoEnsureSchema
    this.mainSchema = mainSchema
    this.eventsSchema = eventsSchema
  }

  private async applySearchPath(client: TaggedPoolClient): Promise<void> {
    const desired = quoteIdent(this.mainSchema)
    if (client.__biuSearchPath !== desired) {
      await client.query(`SET search_path TO ${desired}`)
      client.__biuSearchPath = desired
    }
  }

  private async withSchemaQueryable<R>(fn: (queryable: Pick<PoolClient, 'query'>) => Promise<R>): Promise<R> {
    if (this.mainSchema === 'public') {
      return fn(this.pool)
    }
    const client = (await this.pool.connect()) as TaggedPoolClient
    let destroy = false
    try {
      try {
        await this.applySearchPath(client)
      } catch (err) {
        destroy = true
        throw err
      }
      return await fn(client)
    } finally {
      client.release(destroy)
    }
  }

  private async ensureSchemaReady(): Promise<void> {
    if (!this.autoEnsureSchema || this.schemaEnsured) return
    if (!this.schemaReadyPromise) {
      this.schemaReadyPromise = (async () => {
        if (this.mainSchema === 'public' && this.eventsSchema === 'events') {
          await this.pool.query(PG_SCHEMA_DDL)
        } else {
          await this.pool.query(buildPgEventsSchemaDdl(this.eventsSchema))
          const client = (await this.pool.connect()) as TaggedPoolClient
          let destroy = false
          try {
            if (this.mainSchema !== 'public') {
              await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(this.mainSchema)}`)
            }
            await this.applySearchPath(client)
            await client.query(PG_CORE_TABLES_DDL)
          } catch (err) {
            destroy = true
            throw err
          } finally {
            client.release(destroy)
          }
        }
        this.schemaEnsured = true
      })().catch((err) => {
        this.schemaReadyPromise = null
        throw err
      })
    }
    await this.schemaReadyPromise
  }

  private async runObserved<R>(op: SqlMetricEvent['op'], sql: string, fn: () => Promise<R>): Promise<R> {
    const obs = getSqliteObserver()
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

  async query<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    await this.ensureSchemaReady()
    return this.withSchemaQueryable(async (queryable) => {
      const ctrl = await emulatePgControlCommand(queryable, sql, {
        mainSchema: this.mainSchema,
        eventsSchema: this.eventsSchema,
      })
      if (ctrl.handled) return ctrl.rows as T[]
      const translated = translateSqlForPostgres(sql, { eventsSchema: this.eventsSchema })
      const res = await this.runObserved('all', translated, () =>
        queryable.query(translated, normalizePgParams(params)),
      )
      return res.rows as T[]
    })
  }

  async queryOne<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null> {
    await this.ensureSchemaReady()
    return this.withSchemaQueryable(async (queryable) => {
      const ctrl = await emulatePgControlCommand(queryable, sql, {
        mainSchema: this.mainSchema,
        eventsSchema: this.eventsSchema,
      })
      if (ctrl.handled) return ((ctrl.rows[0] as T | undefined) ?? null)
      const translated = translateSqlForPostgres(sql, { eventsSchema: this.eventsSchema })
      const res = await this.runObserved('get', translated, () =>
        queryable.query(translated, normalizePgParams(params)),
      )
      return (res.rows[0] as T | undefined) ?? null
    })
  }

  async execute(sql: string, params?: readonly unknown[]): Promise<SqlRunResult> {
    await this.ensureSchemaReady()
    return this.withSchemaQueryable(async (queryable) => {
      const ctrl = await emulatePgControlCommand(queryable, sql, {
        mainSchema: this.mainSchema,
        eventsSchema: this.eventsSchema,
      })
      if (ctrl.handled) return { changes: 0 }
      const translated = translateSqlForPostgres(sql, { eventsSchema: this.eventsSchema })
      const res = await this.runObserved('run', translated, () =>
        queryable.query(translated, normalizePgParams(params)),
      )
      return toRunResult(res)
    })
  }

  async execRaw(sql: string): Promise<void> {
    await this.ensureSchemaReady()
    await this.withSchemaQueryable(async (queryable) => {
      const ctrl = await emulatePgControlCommand(queryable, sql, {
        mainSchema: this.mainSchema,
        eventsSchema: this.eventsSchema,
      })
      if (ctrl.handled) return
      const translated = translateSqlForPostgres(sql, { eventsSchema: this.eventsSchema })
      await this.runObserved('exec', translated, () => queryable.query(translated))
    })
  }

  async transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T> {
    await this.ensureSchemaReady()
    const client = (await this.pool.connect()) as TaggedPoolClient
    if (this.mainSchema !== 'public') {
      try {
        await this.applySearchPath(client)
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

    const tx: SqlTx = {
      dialect: 'postgres',
      query: async <R = SqlRow>(sql: string, params?: readonly unknown[]) => {
        ensureActive()
        const ctrl = await emulatePgControlCommand(client, sql, {
          mainSchema: this.mainSchema,
          eventsSchema: this.eventsSchema,
        })
        if (ctrl.handled) return ctrl.rows as R[]
        const translated = translateSqlForPostgres(sql, { eventsSchema: this.eventsSchema })
        const res = await this.runObserved('all', translated, () =>
          client.query(translated, normalizePgParams(params)),
        )
        return res.rows as R[]
      },
      queryOne: async <R = SqlRow>(sql: string, params?: readonly unknown[]) => {
        ensureActive()
        const ctrl = await emulatePgControlCommand(client, sql, {
          mainSchema: this.mainSchema,
          eventsSchema: this.eventsSchema,
        })
        if (ctrl.handled) return (ctrl.rows[0] as R | undefined) ?? null
        const translated = translateSqlForPostgres(sql, { eventsSchema: this.eventsSchema })
        const res = await this.runObserved('get', translated, () =>
          client.query(translated, normalizePgParams(params)),
        )
        return (res.rows[0] as R | undefined) ?? null
      },
      execute: async (sql: string, params?: readonly unknown[]) => {
        ensureActive()
        const ctrl = await emulatePgControlCommand(client, sql, {
          mainSchema: this.mainSchema,
          eventsSchema: this.eventsSchema,
        })
        if (ctrl.handled) return { changes: 0 }
        const translated = translateSqlForPostgres(sql, { eventsSchema: this.eventsSchema })
        const res = await this.runObserved('run', translated, () =>
          client.query(translated, normalizePgParams(params)),
        )
        return toRunResult(res)
      },
      execRaw: async (sql: string) => {
        ensureActive()
        const ctrl = await emulatePgControlCommand(client, sql, {
          mainSchema: this.mainSchema,
          eventsSchema: this.eventsSchema,
        })
        if (ctrl.handled) return
        const translated = translateSqlForPostgres(sql, { eventsSchema: this.eventsSchema })
        await this.runObserved('exec', translated, () => client.query(translated))
      },
    }

    const obsAtStart = getSqliteObserver()
    const txStart = obsAtStart ? performance.now() : 0
    try {
      await client.query('BEGIN')
      const result = await fn(tx)
      await client.query('COMMIT')
      active = false
      const obs = getSqliteObserver() ?? obsAtStart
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
      const obs = getSqliteObserver() ?? obsAtStart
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
      await this.pool.query('SELECT 1 AS ok')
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
    if (this.closed) return
    this.closed = true
    await this.pool.end()
  }
}
