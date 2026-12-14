import { unwrapSqliteHandle } from './sqlite-pool.ts'

export {
  SQLITE_DESKTOP_ONLY_ERROR,
  assertSqliteAllowed,
  openSqlite,
  configureSqlite,
  quoteSqlitePath,
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_WAL_AUTOCHECKPOINT,
  SQLITE_CACHE_SIZE_KB,
  SQLITE_MMAP_SIZE_BYTES,
  getSchemaVersion,
  setSchemaVersion,
} from './sqlite-open.ts'
export {
  setSqliteObserver,
  getSqliteObserver,
  wrapPreparedStmtCache,
  unwrapSqliteHandle,
  isPostgresHandle,
  openPooledSqlite,
  sharedSqlitePoolStats,
  sharedSqliteStmtCacheStats,
  closeSharedSqliteConnectionsByPrefix,
  sharedWorkspaceShardCount,
  closeAllSharedSqliteConnections,
  type SqliteObserver,
} from './sqlite-pool.ts'
export { BIU_SQLITE, EVENTS_SQLITE, adoptTwoSqlite } from './sqlite-two.ts'
export {
  SqliteReadPool,
  getSharedSqliteReadPool,
  peekSharedSqliteReadPoolStats,
  destroySharedSqliteReadPool,
  type SqliteReadPoolOptions,
  type SqliteBatchQuery,
  type SqliteReadPoolStats,
} from './sqlite-read-pool.ts'
export {
  ensureBiuAssetSchema,
  ensureChannelsSchema,
  ensureEditorBlockStorageSchema,
  LATEST_BIU_SCHEMA,
  createLatestSchema,
  CREATE_CHANNELS_SQL,
  CREATE_EDITOR_V2_SQL,
  CREATE_EDITOR_YJS_SQL,
  tableColumnNames,
  tableNames,
} from './biu-schema.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

type SqliteSyncTxFrame = {
  afterCommit: Array<() => void>
  onRollback: Array<() => void>
}

let sqliteSavepointSeq = 0
const sqliteTxStack: SqliteSyncTxFrame[] = []

function flushTxCallbacks(callbacks: Array<() => void>): void {
  for (const fn of callbacks) {
    try {
      fn()
    } catch {
      /* isolate post-commit/rollback hook errors */
    }
  }
}

export function isSqliteInTransaction(db: DatabaseSync): boolean {
  const raw = unwrapSqliteHandle(db)
  try {
    return Boolean((raw as unknown as { isTransaction?: boolean }).isTransaction)
  } catch {
    return false
  }
}

export function scheduleAfterSqliteCommit(fn: () => void): void {
  const top = sqliteTxStack[sqliteTxStack.length - 1]
  if (top) {
    top.afterCommit.push(fn)
  } else {
    fn()
  }
}

export function registerSqliteTxRollback(fn: () => void): void {
  const top = sqliteTxStack[sqliteTxStack.length - 1]
  if (top) {
    top.onRollback.push(fn)
  }
}

export function runSqliteSyncTx<T>(
  db: DatabaseSync,
  transaction: boolean | undefined,
  run: () => T,
): T {
  if (transaction === false) return run()
  if (isSqliteInTransaction(db)) {
    const sp = `biu_sp_${++sqliteSavepointSeq}`
    const frame: SqliteSyncTxFrame = { afterCommit: [], onRollback: [] }
    sqliteTxStack.push(frame)
    db.exec(`SAVEPOINT ${sp}`)
    try {
      const res = run()
      db.exec(`RELEASE SAVEPOINT ${sp}`)
      sqliteTxStack.pop()
      const parent = sqliteTxStack[sqliteTxStack.length - 1]
      if (parent) {
        parent.afterCommit.push(...frame.afterCommit)
        parent.onRollback.push(...frame.onRollback)
      } else {
        flushTxCallbacks(frame.afterCommit)
      }
      return res
    } catch (error) {
      sqliteTxStack.pop()
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        db.exec(`RELEASE SAVEPOINT ${sp}`)
      } catch {
        /* ignore */
      }
      flushTxCallbacks(frame.onRollback)
      throw error
    }
  }
  const frame: SqliteSyncTxFrame = { afterCommit: [], onRollback: [] }
  sqliteTxStack.push(frame)
  db.exec('BEGIN IMMEDIATE')
  try {
    const res = run()
    db.exec('COMMIT')
    sqliteTxStack.pop()
    flushTxCallbacks(frame.afterCommit)
    return res
  } catch (error) {
    sqliteTxStack.pop()
    try {
      db.exec('ROLLBACK')
    } catch {
      /* ignore */
    }
    flushTxCallbacks(frame.onRollback)
    throw error
  }
}
