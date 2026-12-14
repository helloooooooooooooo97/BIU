import { AsyncLocalStorage } from 'node:async_hooks'
import { getLocalSqliteBridge, type SqliteDbHandle } from '@biu/host-runtime/sqlite-bridge'

type SqliteDb = SqliteDbHandle

const sqliteDbFileCache = new WeakMap<object, string>()
const sqliteTxQueuesByPath = new Map<string, Promise<void>>()
const sqliteTxQueuesByRef = new WeakMap<object, Promise<void>>()
const activeSqliteTxHolders = new Set<string | object>()
const activeSqliteTxStore = new AsyncLocalStorage<Set<string | object>>()
let sqliteSavepointSeq = 0

export function nextSqliteSavepointName(prefix: string): string {
  sqliteSavepointSeq = (sqliteSavepointSeq + 1) % Number.MAX_SAFE_INTEGER
  return `${prefix}_${sqliteSavepointSeq}`
}

function resolveSqliteLockKey(db: SqliteDb): string | object {
  let cached = sqliteDbFileCache.get(db)
  if (cached === undefined) {
    cached = ''
    try {
      const rows = db.prepare('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>
      const main = rows.find((r) => r.name === 'main') ?? rows[0]
      if (main && typeof main.file === 'string' && main.file.trim()) {
        cached = main.file.trim()
      }
    } catch {
      cached = ''
    }
    sqliteDbFileCache.set(db, cached)
  }
  return cached || db
}

function isRawSqliteTransaction(db: SqliteDb): boolean {
  const bridge = getLocalSqliteBridge()
  const raw = bridge ? bridge.unwrapSqliteHandle(db) : db
  try {
    return Boolean((raw as unknown as { isTransaction?: boolean }).isTransaction)
  } catch {
    return false
  }
}

export function runInSqliteSyncTx<T>(db: SqliteDb, run: () => T): T {
  const runNested = () => {
    const sp = nextSqliteSavepointName('biu_sync_sp')
    db.exec(`SAVEPOINT ${sp}`)
    try {
      const res = run()
      db.exec(`RELEASE SAVEPOINT ${sp}`)
      return res
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        db.exec(`RELEASE SAVEPOINT ${sp}`)
      } catch {
        /* ignore */
      }
      throw error
    }
  }
  if (isRawSqliteTransaction(db)) {
    return runNested()
  }
  try {
    db.exec('BEGIN IMMEDIATE')
  } catch (error) {
    if (!/within a transaction/i.test(String(error))) throw error
    return runNested()
  }
  try {
    const res = run()
    db.exec('COMMIT')
    return res
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* ignore */
    }
    throw error
  }
}

export function isSqliteTxOwnedByCurrentContext(db: SqliteDb | null | undefined): boolean {
  if (!db) return false
  const store = activeSqliteTxStore.getStore()
  return Boolean(store && store.has(resolveSqliteLockKey(db)))
}

export function isSqliteTxActive(db: SqliteDb | null | undefined): boolean {
  if (!db) return false
  const key = resolveSqliteLockKey(db)
  if (activeSqliteTxStore.getStore()?.has(key)) return true
  if (activeSqliteTxHolders.has(key)) return false
  return isRawSqliteTransaction(db)
}

export async function runInSqliteTx<T>(db: SqliteDb | null | undefined, run: () => T | Promise<T>): Promise<T> {
  if (!db) return run()
  const key = resolveSqliteLockKey(db)
  const currentSet = activeSqliteTxStore.getStore()
  if (currentSet?.has(key)) return run()

  const prev =
    typeof key === 'string'
      ? (sqliteTxQueuesByPath.get(key) ?? Promise.resolve())
      : (sqliteTxQueuesByRef.get(key) ?? Promise.resolve())
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => gate, () => gate)
  if (typeof key === 'string') sqliteTxQueuesByPath.set(key, tail)
  else sqliteTxQueuesByRef.set(key, tail)

  await prev

  const nextSet = new Set<string | object>(currentSet)
  nextSet.add(key)
  activeSqliteTxHolders.add(key)

  let startedTx = false
  let savepointName = ''
  try {
    if (isRawSqliteTransaction(db)) {
      savepointName = nextSqliteSavepointName('biu_tx_sp')
      db.exec(`SAVEPOINT ${savepointName}`)
    } else {
      try {
        db.exec('BEGIN IMMEDIATE')
        startedTx = true
      } catch (error) {
        if (!/within a transaction/i.test(String(error))) throw error
        savepointName = nextSqliteSavepointName('biu_tx_sp')
        db.exec(`SAVEPOINT ${savepointName}`)
      }
    }
    const result = await activeSqliteTxStore.run(nextSet, () => run())
    if (startedTx) {
      db.exec('COMMIT')
    } else if (savepointName) {
      db.exec(`RELEASE SAVEPOINT ${savepointName}`)
    }
    return result
  } catch (error) {
    if (startedTx) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
    } else if (savepointName) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`)
        db.exec(`RELEASE SAVEPOINT ${savepointName}`)
      } catch {
        /* ignore */
      }
    }
    throw error
  } finally {
    activeSqliteTxHolders.delete(key)
    release()
    if (typeof key === 'string' && sqliteTxQueuesByPath.get(key) === tail) {
      sqliteTxQueuesByPath.delete(key)
    }
  }
}
