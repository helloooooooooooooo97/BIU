import {
  getLocalSqliteBridge,
  requireLocalSqliteBridge,
  type SqliteDbHandle,
} from '@biu/host-runtime/sqlite-bridge'

export function unwrapHandle<T>(db: T): T {
  const bridge = getLocalSqliteBridge()
  return bridge ? bridge.unwrapSqliteHandle(db) : db
}

export function isPostgresDbHandle(db: SqliteDbHandle | null | undefined): boolean {
  if (!db) return false
  const bridge = getLocalSqliteBridge()
  return bridge ? bridge.isPostgresHandle(db) : Boolean(db.isPostgres)
}

export function isDbInTransaction(db: SqliteDbHandle): boolean {
  const bridge = getLocalSqliteBridge()
  return bridge ? bridge.isSqliteInTransaction(db) : Boolean(db.isTransaction)
}

export function runDbSyncTx<T>(
  db: SqliteDbHandle,
  transaction: boolean | undefined,
  run: () => T,
): T {
  if (transaction === false) return run()
  return requireLocalSqliteBridge('runDbSyncTx').runSqliteSyncTx(db, transaction, run)
}

export function registerDbTxRollback(fn: () => void): void {
  requireLocalSqliteBridge('registerDbTxRollback').registerSqliteTxRollback(fn)
}

export function scheduleAfterDbCommit(fn: () => void): void {
  requireLocalSqliteBridge('scheduleAfterDbCommit').scheduleAfterSqliteCommit(fn)
}

export function inspectTableNames(db: SqliteDbHandle): string[] {
  return (
    db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .all() as Array<{ name: string }>
  ).map((row) => row.name)
}

export function inspectTableColumnNames(db: SqliteDbHandle, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  )
}
