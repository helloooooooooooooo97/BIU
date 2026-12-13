import { Service, type Context } from 'cordis'
import { CLOUD_POSTGRES_REQUIRED_ERROR, isCloudDeploymentEnv } from '@biu/host-runtime/env'
import { PostgresSqlDriver, type PostgresSqlDriverOptions } from './pg-driver.ts'
import { SqliteAsyncDriver, type SqliteAsyncDriverOptions } from './sqlite-async-driver.ts'
import type {
  SqlBatchQuery,
  SqlBatchStatement,
  SqlDialect,
  SqlDriverPort,
  SqlHealthResult,
  SqlRow,
  SqlRunResult,
  SqlTx,
} from '@biu/host-runtime/ports'

export { SqliteAsyncDriver, type SqliteAsyncDriverOptions } from './sqlite-async-driver.ts'
export {
  BIU_PG_TABLE_META,
  PG_TYPES,
  PostgresSqlDriver,
  createPgTypeOverrides,
  emulatePgControlCommand,
  normalizePgParamValue,
  normalizePgParams,
  translateSqlForPostgres,
  type PostgresSqlDriverOptions,
  type TranslateSqlOptions,
} from './pg-driver.ts'
export {
  PG_CORE_TABLES_DDL,
  PG_SCHEMA_DDL,
  buildPgEventsSchemaDdl,
  isPostgresDatabaseUrl,
  pgWorkspaceEventsSchemaName,
  pgWorkspaceSchemaName,
  quotePgIdentifier,
  resolvePgSchemasForSqlitePath,
  resolvePostgresDatabaseUrl,
  type PgResolvedSchemas,
} from './pg-schema.ts'
export * from './sql-portable.ts'
import { resolvePostgresDatabaseUrl } from './pg-schema.ts'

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

/**
 * Selects the configured `SqlDriverPort` implementation:
 * - When `BIU_DATABASE_URL` (or `DATABASE_URL`) starts with `postgres://` or `postgresql://`, returns `PostgresSqlDriver`.
 * - When running in cloud mode without PostgreSQL (and without an explicit test `sqlitePath` override), fails fast.
 * - Otherwise (local desktop mode), returns `SqliteAsyncDriver`.
 */
export function createConfiguredSqlDriver(opts: CreateSqlDriverOptions = {}): SqlDriverPort {
  const env = opts.env ?? process.env
  const databaseUrl = resolvePostgresDatabaseUrl(env)
  if (databaseUrl) {
    const max = opts.pgOptions?.max ?? parsePositiveInt(env.BIU_PG_POOL_MAX, 4)
    return new PostgresSqlDriver(databaseUrl, {
      ...opts.pgOptions,
      max,
    })
  }
  if (!opts.sqlitePath && isCloudDeploymentEnv(env)) {
    throw new Error(CLOUD_POSTGRES_REQUIRED_ERROR)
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

  forWorkspace(workspaceId: string): SqlDriverPort {
    return this.inner.forWorkspace(workspaceId)
  }

  forEvents(workspaceId?: string): SqlDriverPort {
    return this.inner.forEvents(workspaceId)
  }

  hasWorkspace(workspaceId: string): Promise<boolean> {
    return this.inner.hasWorkspace(workspaceId)
  }

  dropWorkspace(workspaceId: string): Promise<void> {
    return this.inner.dropWorkspace(workspaceId)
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

  queryNative<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    return this.inner.queryNative
      ? this.inner.queryNative<T>(sql, params)
      : this.inner.query<T>(sql, params)
  }

  queryOneNative<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null> {
    return this.inner.queryOneNative
      ? this.inner.queryOneNative<T>(sql, params)
      : this.inner.queryOne<T>(sql, params)
  }

  executeNative(sql: string, params?: readonly unknown[]): Promise<SqlRunResult> {
    return this.inner.executeNative
      ? this.inner.executeNative(sql, params)
      : this.inner.execute(sql, params)
  }

  execRaw(sql: string): Promise<void> {
    return this.inner.execRaw(sql)
  }

  queryBatch(queries: readonly SqlBatchQuery[]): Promise<unknown[]> {
    if (this.inner.queryBatch) {
      return this.inner.queryBatch(queries)
    }
    return Promise.all(
      queries.map((q) => (q.single ? this.inner.queryOne(q.sql, q.params) : this.inner.query(q.sql, q.params))),
    )
  }

  executeBatch(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]> {
    if (this.inner.executeBatch) {
      return this.inner.executeBatch(statements)
    }
    return this.inner.transaction(async (tx) => {
      const out: SqlRunResult[] = []
      for (const stmt of statements) {
        out.push(await tx.execute(stmt.sql, stmt.params))
      }
      return out
    })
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
