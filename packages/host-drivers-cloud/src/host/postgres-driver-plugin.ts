import { Service, type Context } from 'cordis'
import { CLOUD_POSTGRES_REQUIRED_ERROR, isPostgresUrl, resolveDatabaseUrl } from '@biu/host-runtime/env'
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
import {
  DEFAULT_PG_POOL_MAX,
  PostgresSqlDriver,
  type PostgresSqlDriverOptions,
} from './pg-driver.ts'

export { DEFAULT_PG_POOL_MAX }

export interface PostgresDriverPluginConfig {
  env?: NodeJS.ProcessEnv
  databaseUrl?: string
  pgOptions?: PostgresSqlDriverOptions
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const parsed = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * Cloud SQL driver Cordis service backed by `PostgresSqlDriver` (`pg.Pool`).
 * Requires a valid `postgres://` or `postgresql://` connection URL via `BIU_DATABASE_URL` / `DATABASE_URL`.
 */
export class PostgresDriverService extends Service implements SqlDriverPort {
  private readonly inner: PostgresSqlDriver

  constructor(ctx: Context, config?: PostgresDriverPluginConfig) {
    super(ctx, 'sqlDriver')
    const env = config?.env ?? process.env
    const databaseUrl = String(config?.databaseUrl ?? resolveDatabaseUrl(env)).trim()
    if (!isPostgresUrl(databaseUrl)) {
      throw new Error(CLOUD_POSTGRES_REQUIRED_ERROR)
    }
    const max = config?.pgOptions?.max ?? parsePositiveInt(env.BIU_PG_POOL_MAX, DEFAULT_PG_POOL_MAX)
    this.inner = new PostgresSqlDriver(databaseUrl, {
      ...config?.pgOptions,
      max,
    })
    ctx.effect(() => {
      return () => {
        void this.inner.close().catch(() => undefined)
      }
    }, 'driver-sql-postgres.dispose')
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
    return this.inner.queryNative<T>(sql, params)
  }

  queryOneNative<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null> {
    return this.inner.queryOneNative<T>(sql, params)
  }

  executeNative(sql: string, params?: readonly unknown[]): Promise<SqlRunResult> {
    return this.inner.executeNative(sql, params)
  }

  execRaw(sql: string): Promise<void> {
    return this.inner.execRaw(sql)
  }

  queryBatch(queries: readonly SqlBatchQuery[]): Promise<unknown[]> {
    return this.inner.queryBatch(queries)
  }

  executeBatch(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]> {
    return this.inner.executeBatch(statements)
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

export const name = 'driver-sql-postgres'
export const inject = [] as const

export function apply(ctx: Context, config?: PostgresDriverPluginConfig) {
  new PostgresDriverService(ctx, config)
}
