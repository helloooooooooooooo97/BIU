import { Service, type Context } from 'cordis'
import { PostgresSqlDriver, type PostgresSqlDriverOptions } from './pg-driver.ts'
import { SqliteAsyncDriver, type SqliteAsyncDriverOptions } from './sqlite-async-driver.ts'
import type {
  SqlDialect,
  SqlDriverPort,
  SqlHealthResult,
  SqlRow,
  SqlRunResult,
  SqlTx,
} from './ports.ts'

export { SqliteAsyncDriver, type SqliteAsyncDriverOptions } from './sqlite-async-driver.ts'
export {
  PostgresSqlDriver,
  translateSqlForPostgres,
  upsertSql,
  currentTimestampSql,
  type PostgresSqlDriverOptions,
  type UpsertSqlOptions,
} from './pg-driver.ts'
export { PG_SCHEMA_DDL, ensurePostgresSchema } from './pg-schema.ts'
export {
  PgWireConnection,
  PgWirePool,
  PgWireError,
  PG_OID,
  parsePostgresUrl,
  decodePgValue,
  type PgSslMode,
  type PgConnectionConfig,
  type PgFieldInfo,
  type PgQueryResult,
  type PgErrorFields,
  type PgWirePoolOptions,
  type PgWirePoolStats,
} from './pg-wire-client.ts'

export interface CreateSqlDriverOptions {
  env?: NodeJS.ProcessEnv
  sqlitePath?: string
  sqliteOptions?: Omit<SqliteAsyncDriverOptions, 'path'>
  pgOptions?: PostgresSqlDriverOptions
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const parsed = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function isPostgresDatabaseUrl(url: string | undefined): boolean {
  const trimmed = String(url ?? '').trim()
  return /^postgres(?:ql)?:\/\//i.test(trimmed)
}

/**
 * Selects the configured `SqlDriverPort` implementation:
 * - When `BIU_DATABASE_URL` starts with `postgres://` or `postgresql://`, returns `PostgresSqlDriver`.
 * - Otherwise (default zero-config single-node mode), returns `SqliteAsyncDriver`.
 */
export function createConfiguredSqlDriver(opts: CreateSqlDriverOptions = {}): SqlDriverPort {
  const env = opts.env ?? process.env
  const databaseUrl = String(env.BIU_DATABASE_URL ?? '').trim()
  if (isPostgresDatabaseUrl(databaseUrl)) {
    const maxConnections =
      opts.pgOptions?.maxConnections ?? parsePositiveInt(env.BIU_PG_POOL_MAX, 16)
    return new PostgresSqlDriver(databaseUrl, {
      ...opts.pgOptions,
      maxConnections,
    })
  }
  return new SqliteAsyncDriver({
    ...opts.sqliteOptions,
    path: opts.sqlitePath,
  })
}

export class SqlDriverService extends Service implements SqlDriverPort {
  private readonly inner: SqlDriverPort

  constructor(ctx: Context, config?: CreateSqlDriverOptions) {
    super(ctx, 'sqlDriver')
    this.inner = createConfiguredSqlDriver(config)
    ctx.effect(() => {
      return () => {
        void this.inner.close().catch(() => undefined)
      }
    }, 'driver-sql.dispose')
  }

  get driver(): string {
    return this.inner.driver
  }

  get dialect(): SqlDialect {
    return this.inner.dialect
  }

  get isDistributed(): boolean {
    return this.inner.isDistributed
  }

  query<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    return this.inner.query<T>(sql, params)
  }

  queryOne<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null> {
    return this.inner.queryOne<T>(sql, params)
  }

  execute(sql: string, params?: readonly unknown[]): Promise<SqlRunResult> {
    return this.inner.execute(sql, params)
  }

  execRaw(sql: string): Promise<void> {
    return this.inner.execRaw(sql)
  }

  transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T> {
    return this.inner.transaction(fn)
  }

  healthCheck(): Promise<SqlHealthResult> {
    return this.inner.healthCheck()
  }

  close(): Promise<void> {
    return this.inner.close()
  }
}

export const name = 'driver-sql'
export const inject = [] as const

export function apply(ctx: Context, config?: CreateSqlDriverOptions) {
  new SqlDriverService(ctx, config)
}
