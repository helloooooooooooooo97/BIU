import { AsyncLocalStorage } from 'node:async_hooks'
import { unwrapSqliteHandle } from './sqlite-pool.ts'

export {
  SQLITE_DESKTOP_ONLY_ERROR,
  assertSqliteAllowed,
  openSqlite,
  configureSqlite,
  quoteSqlitePath,
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_WAL_AUTOCHECKPOINT,
  SQLITE_JOURNAL_SIZE_LIMIT_BYTES,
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
  checkpointTruncatePooledSqlite,
  sharedSqlitePoolStats,
  sharedSqliteStmtCacheStats,
  closeSharedSqliteConnectionsByPrefix,
  sharedWorkspaceShardCount,
  closeAllSharedSqliteConnections,
  type SqliteObserver,
} from './sqlite-pool.ts'
export {
  SqliteWalCheckpointer,
  WAL_CHECKPOINT_INTERVAL_MS,
  WAL_PASSIVE_THRESHOLD_BYTES,
  WAL_IDLE_TRUNCATE_MS,
  WAL_IDLE_TRUNCATE_BYTES,
  WAL_HARD_CAP_BYTES,
  defaultWalCheckpointer,
  registerWalDb,
  unregisterWalDb,
  touchWalDbWrite,
  enforceWalHardCap,
  runWalCheckpointPass,
  getWalCheckpointerStats,
  stopWalCheckpointer,
  type WalCheckpointMode,
  type WalCheckpointResult,
  type WalCheckpointerOptions,
  type WalCheckpointerPassSummary,
  type WalCheckpointerStats,
} from './wal-checkpointer.ts'
export { BIU_SQLITE, EVENTS_SQLITE, adoptTwoSqlite } from './sqlite-two.ts'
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
const sqliteTxContextStore = new AsyncLocalStorage<Set<unknown>>()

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

export function isSqliteTxOwnedByCurrentContext(db: unknown): boolean {
  if (!db) return false
  const store = sqliteTxContextStore.getStore()
  if (!store) return false
  const raw = unwrapSqliteHandle(db as DatabaseSync)
  return store.has(raw)
}

export function runWithSqliteTxContext<T>(db: unknown, fn: () => T): T {
  if (!db) return fn()
  const raw = unwrapSqliteHandle(db as DatabaseSync)
  const current = sqliteTxContextStore.getStore()
  if (current?.has(raw)) return fn()
  const next = new Set<unknown>(current)
  next.add(raw)
  return sqliteTxContextStore.run(next, fn)
}

export function scheduleAfterSqliteCommit(fn: () => void): void
export function scheduleAfterSqliteCommit(db: unknown, fn: () => void): void
export function scheduleAfterSqliteCommit(arg1: unknown, arg2?: () => void): void {
  const fn = typeof arg1 === 'function' ? (arg1 as () => void) : arg2
  if (!fn) return
  const top = sqliteTxStack[sqliteTxStack.length - 1]
  if (top) {
    top.afterCommit.push(fn)
  } else {
    fn()
  }
}

export function registerSqliteTxRollback(fn: () => void): void
export function registerSqliteTxRollback(db: unknown, fn: () => void): void
export function registerSqliteTxRollback(arg1: unknown, arg2?: () => void): void {
  const fn = typeof arg1 === 'function' ? (arg1 as () => void) : arg2
  if (!fn) return
  const top = sqliteTxStack[sqliteTxStack.length - 1]
  if (top) {
    top.onRollback.push(fn)
  }
}

export function runSqliteSyncTx<T>(db: DatabaseSync, run: () => T): T
export function runSqliteSyncTx<T>(
  db: DatabaseSync,
  transaction: boolean | undefined,
  run: () => T,
): T
export function runSqliteSyncTx<T>(
  db: DatabaseSync,
  transactionOrRun: boolean | undefined | (() => T),
  maybeRun?: () => T,
): T {
  const transaction = typeof transactionOrRun === 'function' ? true : transactionOrRun
  const run = typeof transactionOrRun === 'function' ? transactionOrRun : maybeRun!
  if (transaction === false) return run()
  if (isSqliteInTransaction(db)) {
    const sp = `biu_sp_${++sqliteSavepointSeq}`
    const frame: SqliteSyncTxFrame = { afterCommit: [], onRollback: [] }
    sqliteTxStack.push(frame)
    db.exec(`SAVEPOINT ${sp}`)
    try {
      const res = runWithSqliteTxContext(db, run)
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
    const res = runWithSqliteTxContext(db, run)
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
