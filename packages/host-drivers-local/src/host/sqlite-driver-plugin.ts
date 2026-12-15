import { Service, type Context } from 'cordis'
import { isCloudDeploymentEnv, isExplicitDesktopEnv, isPostgresUrl, resolveDatabaseUrl } from '@biu/host-runtime/env'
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
import { getDataDirInitializer, registerDataDirInitializer } from '@biu/host-storage/data-dir-paths'
import { SqliteAsyncDriver, type SqliteAsyncDriverOptions } from './sqlite-async-driver.ts'
import { migrateDesktopDataDir } from './sqlite/data-dir-migrate.ts'
import { closeAllSharedBiuConnections } from './sqlite/migrate.ts'

export interface SqliteDriverPluginConfig {
  env?: NodeJS.ProcessEnv
  sqlitePath?: string
  sqliteOptions?: Omit<SqliteAsyncDriverOptions, 'path'>
}

export const SQLITE_PLUGIN_CLOUD_FORBIDDEN_ERROR =
  'SQLite driver (@biu/host-drivers-local/sqlite) is local desktop-only; cloud deployments must use @biu/host-drivers-cloud/postgres (PostgreSQL 16).'

/**
 * Local desktop SQL driver Cordis service backed by `SqliteAsyncDriver` (`node:sqlite`).
 * Refuses to boot when cloud deployment mode or a PostgreSQL URL is active.
 */
export class SqliteDriverService extends Service implements SqlDriverPort {
  private readonly inner: SqliteAsyncDriver

  constructor(ctx: Context, config?: SqliteDriverPluginConfig) {
    super(ctx, 'sqlDriver')
    const env = config?.env ?? process.env
    if (!isExplicitDesktopEnv(env) && (isCloudDeploymentEnv(env) || isPostgresUrl(resolveDatabaseUrl(env)))) {
      throw new Error(SQLITE_PLUGIN_CLOUD_FORBIDDEN_ERROR)
    }
    if (getDataDirInitializer() !== migrateDesktopDataDir) {
      registerDataDirInitializer(migrateDesktopDataDir)
    }
    this.inner = new SqliteAsyncDriver({
      ...config?.sqliteOptions,
      path: config?.sqlitePath,
    })
    ctx.effect(() => {
      return async () => {
        try {
          await this.inner.close().catch(() => undefined)
        } finally {
          closeAllSharedBiuConnections()
        }
      }
    }, 'driver-sql-sqlite.dispose')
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

  adoptLegacyAssets(): void {
    this.inner.adoptLegacyAssets()
  }

  healthCheck(): Promise<SqlHealthResult> {
    return this.inner.healthCheck()
  }

  close(): Promise<void> {
    return this.inner.close()
  }
}

export const name = 'driver-sql-sqlite'
export const inject = [] as const

export function apply(ctx: Context, config?: SqliteDriverPluginConfig) {
  new SqliteDriverService(ctx, config)
}
