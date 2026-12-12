import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { Pool, type PoolClient } from 'pg'
import Piscina from 'piscina'
import {
  PG_TYPES,
  emulatePgControlCommand,
  normalizePgParams,
  translateSqlForPostgres,
} from './pg-driver.ts'
import {
  PG_CORE_TABLES_DDL,
  buildPgEventsSchemaDdl,
  quotePgIdentifier,
  resolvePgSchemasForSqlitePath,
  resolvePostgresDatabaseUrl,
} from './pg-schema.ts'
import { getSqliteObserver } from './sqlite-pool.ts'

export interface SqliteReadPoolOptions {
  minThreads?: number
  maxThreads?: number
  idleTimeout?: number
  maxQueue?: number
}

export interface SqliteBatchQuery {
  sql: string
  params?: readonly unknown[]
  single?: boolean
}

export interface SqliteReadPoolStats {
  threads: number
  completed: number
  queueSize: number
  destroyed: boolean
}

function resolveWorkerFilename(): string {
  if (typeof import.meta.dirname === 'string' && import.meta.dirname) {
    return join(import.meta.dirname, 'sqlite-read-worker.mjs')
  }
  return fileURLToPath(new URL('./sqlite-read-worker.mjs', import.meta.url))
}

function defaultMaxThreads(): number {
  const envRaw = Number(process.env.BIU_SQLITE_READ_WORKERS)
  if (Number.isInteger(envRaw) && envRaw > 0) return Math.min(envRaw, 16)
  const cpus = typeof availableParallelism === 'function' ? availableParallelism() : 4
  return Math.max(1, Math.min(4, cpus - 1))
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const n = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

type TaggedPoolClient = PoolClient & { __biuSearchPath?: string }

async function setClientSearchPath(client: TaggedPoolClient, schemaName: string): Promise<void> {
  const desired = quotePgIdentifier(schemaName)
  if (client.__biuSearchPath !== desired) {
    await client.query(`SET search_path TO ${desired}`)
    client.__biuSearchPath = desired
  }
}

/**
 * Off-main-thread read-only SQLite worker pool built on `piscina` (`worker_threads`).
 * When `BIU_DATABASE_URL` is configured for PostgreSQL, transparently routes async
 * `queryAll` / `queryOne` / `queryBatch` directly through `pg.Pool` with per-workspace
 * schema `search_path` matching `dbPath`, bypassing Piscina SQLite workers.
 */
export class SqliteReadPool {
  private readonly options: SqliteReadPoolOptions
  private pool: Piscina | null = null
  private pgPool: Pool | null = null
  private pgPoolUrl = ''
  private pgEnsuredSchemas = new Set<string>()
  private pgCompleted = 0
  private destroyed = false

  constructor(options: SqliteReadPoolOptions = {}) {
    this.options = options
    if (!resolvePostgresDatabaseUrl()) {
      this.pool = this.createPiscina()
    }
  }

  private createPiscina(): Piscina {
    const maxThreads = Math.max(1, this.options.maxThreads ?? defaultMaxThreads())
    const minThreads = Math.max(0, Math.min(maxThreads, this.options.minThreads ?? 1))
    return new Piscina({
      filename: resolveWorkerFilename(),
      minThreads,
      maxThreads,
      idleTimeout: this.options.idleTimeout ?? 30_000,
      ...(this.options.maxQueue !== undefined ? { maxQueue: this.options.maxQueue } : {}),
    })
  }

  private getOrCreatePiscina(): Piscina {
    if (!this.pool) {
      this.pool = this.createPiscina()
    }
    return this.pool
  }

  private async getOrCreatePgPool(pgUrl: string): Promise<Pool> {
    if (this.pgPool && this.pgPoolUrl === pgUrl) {
      return this.pgPool
    }
    if (this.pgPool) {
      const prev = this.pgPool
      this.pgPool = null
      this.pgEnsuredSchemas.clear()
      await prev.end().catch(() => undefined)
    }
    const max = parsePositiveInt(process.env.BIU_PG_POOL_MAX, 16)
    const pool = new Pool({
      connectionString: pgUrl,
      application_name: 'biu-read-pool',
      max,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      allowExitOnIdle: true,
      types: PG_TYPES,
    })
    pool.on('error', () => {
      // pg.Pool evicts broken idle clients automatically
    })
    this.pgPool = pool
    this.pgPoolUrl = pgUrl
    return pool
  }

  private async ensurePgTargetSchema(
    pool: Pool,
    pgUrl: string,
    mainSchema: string,
    eventsSchema: string,
    isEventsOnly: boolean,
  ): Promise<void> {
    const evKey = `${pgUrl}\0events\0${eventsSchema}`
    if (!this.pgEnsuredSchemas.has(evKey)) {
      await pool.query(buildPgEventsSchemaDdl(eventsSchema))
      this.pgEnsuredSchemas.add(evKey)
    }
    if (isEventsOnly) return
    const coreKey = `${pgUrl}\0core\0${mainSchema}`
    if (this.pgEnsuredSchemas.has(coreKey)) return
    const client = (await pool.connect()) as TaggedPoolClient
    try {
      if (mainSchema !== 'public') {
        await client.query(`CREATE SCHEMA IF NOT EXISTS ${quotePgIdentifier(mainSchema)}`)
      }
      await setClientSearchPath(client, mainSchema)
      await client.query(PG_CORE_TABLES_DDL)
      this.pgEnsuredSchemas.add(coreKey)
    } finally {
      client.release()
    }
  }

  private async executePgSingle(
    client: TaggedPoolClient,
    sql: string,
    params: readonly unknown[],
    single: boolean,
    ctx: { mainSchema: string; eventsSchema: string; dbPath: string },
  ): Promise<unknown> {
    const ctrl = await emulatePgControlCommand(client, sql, ctx)
    if (ctrl.handled) {
      return single ? (ctrl.rows[0] ?? null) : ctrl.rows
    }
    const translated = translateSqlForPostgres(sql, { eventsSchema: ctx.eventsSchema })
    const res = await client.query(translated, normalizePgParams(params))
    if (single) {
      return res.rows[0] ?? null
    }
    return res.rows
  }

  private async withPgSchemaClient<T>(
    pgUrl: string,
    dbPath: string,
    fn: (client: TaggedPoolClient, ctx: { mainSchema: string; eventsSchema: string; dbPath: string }) => Promise<T>,
  ): Promise<T> {
    if (!dbPath || !dbPath.trim()) {
      throw new Error('SqliteReadPool: dbPath is required')
    }
    const pool = await this.getOrCreatePgPool(pgUrl)
    const resolved = resolvePgSchemasForSqlitePath(dbPath)
    await this.ensurePgTargetSchema(
      pool,
      pgUrl,
      resolved.mainSchema,
      resolved.eventsSchema,
      resolved.isEventsOnly,
    )
    const client = (await pool.connect()) as TaggedPoolClient
    try {
      await setClientSearchPath(client, resolved.mainSchema)
      const result = await fn(client, {
        mainSchema: resolved.mainSchema,
        eventsSchema: resolved.eventsSchema,
        dbPath,
      })
      this.pgCompleted += 1
      return result
    } finally {
      client.release()
    }
  }

  private assertOpen() {
    if (this.destroyed) {
      throw new Error('SqliteReadPool has been destroyed')
    }
  }

  private async runObserved<T>(sql: string, op: 'all' | 'get', fn: () => Promise<T>): Promise<T> {
    const obs = getSqliteObserver()
    if (!obs) return fn()
    const start = performance.now()
    try {
      const res = await fn()
      try {
        obs({ sql, op, durationMs: performance.now() - start })
      } catch {
        /* ignore observer error */
      }
      return res
    } catch (err) {
      const e = err as { errstr?: unknown; code?: unknown; errcode?: unknown; message?: unknown } | undefined
      const errorCode =
        typeof e?.errstr === 'string' && e.errstr
          ? e.errstr
          : typeof e?.code === 'string' && e.code
            ? e.code
            : typeof e?.errcode === 'number'
              ? e.errcode
              : undefined
      try {
        obs({ sql, op, durationMs: performance.now() - start, ...(errorCode !== undefined ? { errorCode } : {}) })
      } catch {
        /* ignore observer error */
      }
      throw err
    }
  }

  async queryAll<T = Record<string, unknown>>(
    dbPath: string,
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<T[]> {
    this.assertOpen()
    const pgUrl = resolvePostgresDatabaseUrl()
    if (pgUrl && dbPath !== ':memory:') {
      return this.runObserved(sql, 'all', () =>
        this.withPgSchemaClient(pgUrl, dbPath, async (client, ctx) =>
          (await this.executePgSingle(client, sql, params, false, ctx)) as T[],
        ),
      )
    }
    return this.runObserved(sql, 'all', async () =>
      (await this.getOrCreatePiscina().run({
        dbPath,
        op: 'all',
        sql,
        params: [...params],
      })) as T[],
    )
  }

  async queryOne<T = Record<string, unknown>>(
    dbPath: string,
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<T | null> {
    this.assertOpen()
    const pgUrl = resolvePostgresDatabaseUrl()
    if (pgUrl && dbPath !== ':memory:') {
      return this.runObserved(sql, 'get', () =>
        this.withPgSchemaClient(pgUrl, dbPath, async (client, ctx) =>
          (await this.executePgSingle(client, sql, params, true, ctx)) as T | null,
        ),
      )
    }
    return this.runObserved(sql, 'get', async () =>
      (await this.getOrCreatePiscina().run({
        dbPath,
        op: 'get',
        sql,
        params: [...params],
      })) as T | null,
    )
  }

  async queryBatch(dbPath: string, queries: readonly SqliteBatchQuery[]): Promise<unknown[]> {
    this.assertOpen()
    if (queries.length === 0) return []
    const label = queries.length === 1 ? queries[0]!.sql : `/* read-pool batch(${queries.length}) */ ${queries[0]!.sql}`
    const pgUrl = resolvePostgresDatabaseUrl()
    if (pgUrl && dbPath !== ':memory:') {
      return this.runObserved(label, 'all', () =>
        this.withPgSchemaClient(pgUrl, dbPath, async (client, ctx) => {
          const out: unknown[] = []
          for (const q of queries) {
            out.push(await this.executePgSingle(client, q.sql, q.params ?? [], Boolean(q.single), ctx))
          }
          return out
        }),
      )
    }
    return this.runObserved(label, 'all', async () =>
      (await this.getOrCreatePiscina().run({
        dbPath,
        op: 'batch',
        queries: queries.map((q) => ({
          sql: q.sql,
          params: q.params ? [...q.params] : [],
          single: Boolean(q.single),
        })),
      })) as unknown[],
    )
  }

  stats(): SqliteReadPoolStats {
    return {
      threads: this.pool ? this.pool.threads.length : 0,
      completed: (this.pool ? this.pool.completed : 0) + this.pgCompleted,
      queueSize: this.pool ? this.pool.queueSize : 0,
      destroyed: this.destroyed,
    }
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return
    this.destroyed = true
    const tasks: Array<Promise<unknown>> = []
    if (this.pool) {
      const p = this.pool
      this.pool = null
      tasks.push(p.destroy())
    }
    if (this.pgPool) {
      const pg = this.pgPool
      this.pgPool = null
      this.pgEnsuredSchemas.clear()
      tasks.push(pg.end())
    }
    await Promise.all(tasks)
  }
}

let sharedPool: SqliteReadPool | null = null

export function getSharedSqliteReadPool(options?: SqliteReadPoolOptions): SqliteReadPool {
  if (!sharedPool) {
    sharedPool = new SqliteReadPool(options)
  }
  return sharedPool
}

export function peekSharedSqliteReadPoolStats(): SqliteReadPoolStats | null {
  if (!sharedPool) return null
  const stats = sharedPool.stats()
  return stats.destroyed ? null : stats
}

export async function destroySharedSqliteReadPool(): Promise<void> {
  if (!sharedPool) return
  const pool = sharedPool
  sharedPool = null
  await pool.destroy()
}
