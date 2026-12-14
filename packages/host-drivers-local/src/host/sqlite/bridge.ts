import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  getLocalSqliteBridge,
  registerLocalSqliteBridge,
  type LocalSqliteBridge,
  type LocalSqliteDriverOptions,
  type SqliteDbHandle,
  type SqliteExplainRow,
} from '@biu/host-runtime/sqlite-bridge'
import { getDataDirInitializer, registerDataDirInitializer } from '@biu/host-storage/data-dir-paths'
import { SqliteAsyncDriver } from '../sqlite-async-driver.ts'
import { adoptCasAssets } from './adopt-cas-assets.ts'
import { closeAllSharedBiuConnections, openAndMigrateBiu, type MigrateCtx } from './biu-migrate.ts'
import { CREATE_CHANNELS_SQL, ensureBiuAssetSchema, ensureChannelsSchema } from './biu-schema.ts'
import { migrateDesktopDataDir } from './data-dir-migrate.ts'
import { openAndMigrateEvents } from './events-migrate.ts'
import { assertSqliteAllowed, openSqlite } from './sqlite-open.ts'
import { isPostgresHandle, unwrapSqliteHandle, wrapPreparedStmtCache } from './sqlite-pool.ts'
import { adoptTwoSqlite } from './sqlite-two.ts'
import {
  isSqliteInTransaction,
  isSqliteTxOwnedByCurrentContext,
  registerSqliteTxRollback,
  runSqliteSyncTx,
  runWithSqliteTxContext,
  scheduleAfterSqliteCommit,
} from './sqlite.ts'
import {
  deleteWorkspaceShardForBase,
  isWorkspaceShardingEnabled,
  openWorkspaceBiuForBase,
  workspaceShardExistsForBase,
} from './workspace-shards.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync
type SQLInputValue = import('node:sqlite').SQLInputValue

const nodeRequire = createRequire(import.meta.url)

function openReadOnlySqlite(filePath: string): DatabaseSync {
  const isMemory = !filePath || filePath === ':memory:' || filePath.includes('mode=memory')
  if (!isMemory) {
    assertSqliteAllowed()
  }
  const { DatabaseSync: NodeDatabaseSync } = nodeRequire('node:sqlite') as {
    DatabaseSync: new (location: string, options?: { readOnly?: boolean }) => DatabaseSync
  }
  return new NodeDatabaseSync(filePath, { readOnly: true })
}

function toExplainParam(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (Buffer.isBuffer(value)) return value
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof Date) return value.getTime()
  return JSON.stringify(value)
}

function runSqliteSyncTxBridge<T>(db: unknown, fn: () => T): T
function runSqliteSyncTxBridge<T>(db: unknown, transaction: boolean | undefined, fn: () => T): T
function runSqliteSyncTxBridge<T>(
  db: unknown,
  arg2: boolean | undefined | (() => T),
  arg3?: () => T,
): T {
  if (typeof arg2 === 'function') {
    return runSqliteSyncTx(db as DatabaseSync, arg2)
  }
  return runSqliteSyncTx(db as DatabaseSync, arg2, arg3!)
}

function registerSqliteTxRollbackBridge(fn: () => void): void
function registerSqliteTxRollbackBridge(db: unknown, fn: () => void): void
function registerSqliteTxRollbackBridge(arg1: unknown, arg2?: () => void): void {
  if (typeof arg1 === 'function') {
    registerSqliteTxRollback(arg1 as () => void)
  } else if (typeof arg2 === 'function') {
    registerSqliteTxRollback(arg1, arg2)
  }
}

function scheduleAfterSqliteCommitBridge(fn: () => void): void
function scheduleAfterSqliteCommitBridge(db: unknown, fn: () => void): void
function scheduleAfterSqliteCommitBridge(arg1: unknown, arg2?: () => void): void {
  if (typeof arg1 === 'function') {
    scheduleAfterSqliteCommit(arg1 as () => void)
  } else if (typeof arg2 === 'function') {
    scheduleAfterSqliteCommit(arg1, arg2)
  }
}

export const localSqliteBridge: LocalSqliteBridge = {
  createDriver(opts?: LocalSqliteDriverOptions) {
    return new SqliteAsyncDriver({
      path: opts?.path,
      db: opts?.db as DatabaseSync | undefined,
      ownsDb: opts?.ownsDb,
      migrate: opts?.migrate,
      migrateCtx: opts?.migrateCtx as MigrateCtx | undefined,
    })
  },
  openSqlite(path, opts) {
    return openSqlite(path, opts as { foreignKeys?: boolean; checkpointOnOpen?: boolean } | undefined)
  },
  openReadOnlySqlite(filePath) {
    return openReadOnlySqlite(filePath)
  },
  openAndMigrateBiu(path, opts) {
    return openAndMigrateBiu(path, opts as MigrateCtx | undefined)
  },
  openAndMigrateEvents(path) {
    return openAndMigrateEvents(path)
  },
  openWorkspaceBiuForBase(basePath, workspaceId, opts) {
    return openWorkspaceBiuForBase(
      basePath,
      workspaceId,
      opts as { foreignKeys?: boolean; checkpointOnOpen?: boolean } | undefined,
    )
  },
  isWorkspaceShardingEnabled,
  workspaceShardExistsForBase,
  deleteWorkspaceShardForBase,
  closeAllSharedBiuConnections,
  unwrapSqliteHandle<T>(db: T): T {
    return unwrapSqliteHandle(db as unknown as DatabaseSync) as unknown as T
  },
  isPostgresHandle(db: unknown): boolean {
    return isPostgresHandle(db as DatabaseSync | null | undefined)
  },
  wrapPreparedStmtCache<T>(db: T, maxSize?: number): T {
    return wrapPreparedStmtCache(db as unknown as DatabaseSync, maxSize) as unknown as T
  },
  isSqliteInTransaction(db: unknown): boolean {
    return isSqliteInTransaction(db as DatabaseSync)
  },
  isSqliteTxOwnedByCurrentContext(db: unknown): boolean {
    return isSqliteTxOwnedByCurrentContext(db)
  },
  runSqliteSyncTx: runSqliteSyncTxBridge,
  runWithSqliteTxContext<T>(db: unknown, fn: () => T): T {
    return runWithSqliteTxContext(db, fn)
  },
  registerSqliteTxRollback: registerSqliteTxRollbackBridge,
  scheduleAfterSqliteCommit: scheduleAfterSqliteCommitBridge,
  ensureBiuAssetSchema(db: SqliteDbHandle): void {
    ensureBiuAssetSchema(db as unknown as DatabaseSync)
  },
  ensureChannelsSchema(db: SqliteDbHandle): void {
    ensureChannelsSchema(db as unknown as DatabaseSync)
  },
  createChannelsSql: CREATE_CHANNELS_SQL,
  adoptCasAssets(dir: string) {
    return adoptCasAssets(dir)
  },
  adoptTwoSqlite(dir: string) {
    return adoptTwoSqlite(dir)
  },
  scanExternalSqlitePath(filePath: string, scanBodies: (db: SqliteDbHandle) => void): void {
    let extDb: DatabaseSync | null = null
    try {
      try {
        extDb = openReadOnlySqlite(filePath)
        extDb.exec('PRAGMA busy_timeout = 5000')
      } catch {
        extDb = openSqlite(filePath, { foreignKeys: false, checkpointOnOpen: false })
      }
      scanBodies(extDb)
    } finally {
      try {
        extDb?.close()
      } catch {
        /* ignore */
      }
    }
  },
  explainSqlitePlan(
    sqlitePath: string,
    sql: string,
    params?: unknown[],
    opts?: { eventsPath?: string },
  ): SqliteExplainRow[] {
    const db = openReadOnlySqlite(sqlitePath)
    try {
      const eventsPath = opts?.eventsPath
      if (eventsPath && resolve(eventsPath) !== resolve(sqlitePath) && existsSync(eventsPath)) {
        const readOnlyEventsUri = `${pathToFileURL(resolve(eventsPath)).href}?mode=ro`
        const quotedUri = `'${readOnlyEventsUri.replace(/'/g, "''")}'`
        db.exec(`ATTACH DATABASE ${quotedUri} AS eventsdb`)
      }
      const stmt = db.prepare(`EXPLAIN QUERY PLAN ${sql}`)
      const bound = params && params.length > 0 ? params.map(toExplainParam) : []
      return (bound.length > 0 ? stmt.all(...bound) : stmt.all()) as SqliteExplainRow[]
    } finally {
      try {
        db.close()
      } catch {
        /* ignore */
      }
    }
  },
}

/**
 * Registers the local desktop SQLite bridge and desktop data-dir initializer.
 * Safe to call repeatedly (idempotent).
 */
export function installLocalSqliteBridge(): LocalSqliteBridge {
  if (getLocalSqliteBridge() !== localSqliteBridge) {
    registerLocalSqliteBridge(localSqliteBridge)
  }
  if (getDataDirInitializer() !== migrateDesktopDataDir) {
    registerDataDirInitializer(migrateDesktopDataDir)
  }
  return localSqliteBridge
}

export function uninstallLocalSqliteBridge(): void {
  if (getLocalSqliteBridge() === localSqliteBridge) {
    registerLocalSqliteBridge(null)
  }
  if (getDataDirInitializer() === migrateDesktopDataDir) {
    registerDataDirInitializer(null)
  }
}
