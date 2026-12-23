import { statSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { assertSqliteAllowed, openSqlite } from './sqlite-open.ts'
import { registerWalDb, touchWalDbWrite, unregisterWalDb } from './wal-checkpointer.ts'
import {
  getSqlObserver,
  registerSqlitePoolStatsProvider,
  setSqlObserver,
  type SqlObserver,
} from '@biu/host-storage/sql-observer'

type DatabaseSync = import('node:sqlite').DatabaseSync
type StatementSync = ReturnType<DatabaseSync['prepare']>

const SQLITE_RAW_TARGET = Symbol('biu.sqliteRawTarget')

export type SqliteObserver = SqlObserver

export function setSqliteObserver(observer: SqliteObserver | null): void {
  setSqlObserver(observer)
}

export function getSqliteObserver(): SqliteObserver | null {
  return getSqlObserver()
}

const BEGIN_TX_RE = /^\s*BEGIN\b/i
const END_TX_RE = /^\s*(?:COMMIT\b|END\b|ROLLBACK\b(?!\s+TO\b))/i
const INLINE_END_TX_RE = /;\s*(?:COMMIT\b|END\b|ROLLBACK\b(?!\s+TO\b))/i

function isBeginTxSql(sql: string): boolean {
  return BEGIN_TX_RE.test(sql)
}

function isEndTxSql(sql: string, isBegin: boolean): boolean {
  if (END_TX_RE.test(sql)) return true
  return isBegin && INLINE_END_TX_RE.test(sql)
}

function extractSqliteErrorCode(err: unknown): string | number | undefined {
  if (!err || typeof err !== 'object') return undefined
  const e = err as { errcode?: unknown; errstr?: unknown; code?: unknown; message?: unknown }
  const text = `${typeof e.errstr === 'string' ? e.errstr : ''} ${typeof e.message === 'string' ? e.message : ''}`
  if (e.errcode === 5 || /SQLITE_BUSY|database is locked/i.test(text)) {
    return 'SQLITE_BUSY'
  }
  if (typeof e.errstr === 'string' && e.errstr) return e.errstr
  if (typeof e.code === 'string' && e.code) return e.code
  if (typeof e.errcode === 'number') return e.errcode
  return undefined
}

const observedStmtCache = new WeakMap<StatementSync, StatementSync>()
const writeTrackedStmtCache = new WeakMap<StatementSync, StatementSync>()

const WRITE_EXEC_RE = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|COMMIT|END|VACUUM)\b/i

function wrapWriteTrackedStatement(
  stmt: StatementSync,
  onWrite: () => void,
): StatementSync {
  const existing = writeTrackedStmtCache.get(stmt)
  if (existing) return existing
  const origRun = stmt.run
  const wrappedRun = (...args: unknown[]) => {
    const res = (origRun as (...a: unknown[]) => unknown).apply(stmt, args)
    onWrite()
    return res
  }
  const proxy = new Proxy(stmt, {
    get(target, prop) {
      if (prop === 'run') return wrappedRun
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  writeTrackedStmtCache.set(stmt, proxy)
  return proxy
}

function wrapObservedStatement(stmt: StatementSync, sql: string): StatementSync {
  const existing = observedStmtCache.get(stmt)
  if (existing) return existing
  const isBeginTx = isBeginTxSql(sql)
  const isEndTx = isEndTxSql(sql, isBeginTx)

  const wrapOp = (op: 'get' | 'all' | 'run') => {
    const orig = stmt[op] as (...args: unknown[]) => unknown
    return (...args: unknown[]) => {
      const obs = getSqlObserver()
      if (!obs) return orig.apply(stmt, args)
      const start = performance.now()
      try {
        const result = orig.apply(stmt, args)
        const durationMs = performance.now() - start
        try {
          obs({ sql, op, durationMs, isBeginTx, isEndTx })
        } catch {
          /* observer failure must never affect query results */
        }
        return result
      } catch (err) {
        const durationMs = performance.now() - start
        try {
          obs({
            sql,
            op,
            durationMs,
            errorCode: extractSqliteErrorCode(err),
            isBeginTx,
            isEndTx,
          })
        } catch {
          /* observer failure must never mask SQLite errors */
        }
        throw err
      }
    }
  }

  const wrappedGet = wrapOp('get')
  const wrappedAll = wrapOp('all')
  const wrappedRun = wrapOp('run')
  const wrappedIterate = (...args: unknown[]) => {
    const obs = getSqlObserver()
    const orig = (stmt as unknown as { iterate: (...a: unknown[]) => IterableIterator<unknown> }).iterate
    if (!obs) return orig.apply(stmt, args)
    const start = performance.now()
    let inner: IterableIterator<unknown>
    try {
      inner = orig.apply(stmt, args)
    } catch (err) {
      const durationMs = performance.now() - start
      try {
        obs({ sql, op: 'all', durationMs, errorCode: extractSqliteErrorCode(err), isBeginTx, isEndTx })
      } catch {
        /* observer failure must never mask SQLite errors */
      }
      throw err
    }
    let recorded = false
    const finish = (err?: unknown) => {
      if (recorded) return
      recorded = true
      const durationMs = performance.now() - start
      try {
        obs({
          sql,
          op: 'all',
          durationMs,
          ...(err !== undefined ? { errorCode: extractSqliteErrorCode(err) } : {}),
          isBeginTx,
          isEndTx,
        })
      } catch {
        /* observer failure must never affect query results */
      }
    }
    return (function* () {
      try {
        for (const item of inner) {
          yield item
        }
        finish()
      } catch (err) {
        finish(err)
        throw err
      } finally {
        finish()
      }
    })()
  }

  const proxy = new Proxy(stmt, {
    get(target, prop, receiver) {
      if (prop === 'get') return wrappedGet
      if (prop === 'all') return wrappedAll
      if (prop === 'run') return wrappedRun
      if (prop === 'iterate') return wrappedIterate
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  observedStmtCache.set(stmt, proxy)
  return proxy
}

function createObservedExec(target: DatabaseSync) {
  return (sql: string) => {
    const obs = getSqlObserver()
    if (!obs) return target.exec(sql)
    const isBeginTx = isBeginTxSql(sql)
    const isEndTx = isEndTxSql(sql, isBeginTx)
    const start = performance.now()
    try {
      const result = target.exec(sql)
      const durationMs = performance.now() - start
      try {
        obs({ sql, op: 'exec', durationMs, isBeginTx, isEndTx })
      } catch {
        /* observer failure must never affect exec */
      }
      return result
    } catch (err) {
      const durationMs = performance.now() - start
      try {
        obs({
          sql,
          op: 'exec',
          durationMs,
          errorCode: extractSqliteErrorCode(err),
          isBeginTx,
          isEndTx,
        })
      } catch {
        /* observer failure must never mask SQLite errors */
      }
      throw err
    }
  }
}

/** Unwraps `wrapPreparedStmtCache` / `wrapSharedHandle` proxies to the underlying `DatabaseSync`. */
export function unwrapSqliteHandle(db: DatabaseSync): DatabaseSync {
  let cur: DatabaseSync = db
  for (let i = 0; i < 8; i++) {
    const next = (cur as unknown as Record<symbol, DatabaseSync | undefined>)[SQLITE_RAW_TARGET]
    if (!next || next === cur) break
    cur = next
  }
  return cur
}

/** Returns `true` when `db` (or its unwrapped target) carries the `isPostgres` marker. */
export function isPostgresHandle(db: DatabaseSync | null | undefined): boolean {
  if (!db) return false
  const raw = unwrapSqliteHandle(db)
  return Boolean((raw as unknown as { isPostgres?: boolean }).isPostgres)
}

interface SharedPoolEntry {
  key: string
  resolvedPath: string
  inode: number
  raw: DatabaseSync
  refCount: number
  stmtCache: Map<string, ReturnType<DatabaseSync['prepare']>>
}

const MAX_SHARED_STMTS = 1024
const sharedPool = new Map<string, SharedPoolEntry>()
const migratedInodes = new Map<string, number>()

function fileInode(filePath: string): number {
  try {
    return statSync(filePath).ino
  } catch {
    return 0
  }
}

function createStmtPreparer(
  target: DatabaseSync,
  stmtCache: Map<string, ReturnType<DatabaseSync['prepare']>>,
  maxStmts = MAX_SHARED_STMTS,
  onWrite?: () => void,
) {
  return (sql: string) => {
    let cached = stmtCache.get(sql)
    if (cached) {
      // LRU touch so dynamic IN (...) queries never permanently starve hot statements.
      stmtCache.delete(sql)
      stmtCache.set(sql, cached)
      const tracked = onWrite ? wrapWriteTrackedStatement(cached, onWrite) : cached
      return getSqlObserver() ? wrapObservedStatement(tracked, sql) : tracked
    }
    cached = target.prepare(sql)
    if (maxStmts > 0) {
      if (stmtCache.size >= maxStmts) {
        const oldest = stmtCache.keys().next().value
        if (oldest !== undefined) stmtCache.delete(oldest)
      }
      stmtCache.set(sql, cached)
    }
    const tracked = onWrite ? wrapWriteTrackedStatement(cached, onWrite) : cached
    return getSqlObserver() ? wrapObservedStatement(tracked, sql) : tracked
  }
}

/**
 * Wraps a SQLite `DatabaseSync` handle with a bounded prepared-statement cache so
 * high-frequency queries do not recompile identical SQL on every call.
 */
export function wrapPreparedStmtCache(raw: DatabaseSync, maxStmts = MAX_SHARED_STMTS): DatabaseSync {
  const stmtCache = new Map<string, ReturnType<DatabaseSync['prepare']>>()
  const prepare = createStmtPreparer(raw, stmtCache, maxStmts)
  const exec = createObservedExec(raw)
  return new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === SQLITE_RAW_TARGET) return target
      if (prop === 'prepare') return prepare
      if (prop === 'exec') return exec
      if (prop === 'close') {
        return () => {
          stmtCache.clear()
          return target.close()
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function wrapSharedHandle(entry: SharedPoolEntry): DatabaseSync {
  let closed = false
  const assertOpen = () => {
    if (closed) {
      throw new Error(`database is not open: ${entry.resolvedPath}`)
    }
  }
  const onWrite = () => {
    touchWalDbWrite(entry.resolvedPath, entry.raw)
  }
  const rawPrepare = createStmtPreparer(entry.raw, entry.stmtCache, MAX_SHARED_STMTS, onWrite)
  const rawExec = createObservedExec(entry.raw)
  const prepare = (sql: string) => {
    assertOpen()
    return rawPrepare(sql)
  }
  const exec = (sql: string) => {
    assertOpen()
    const res = rawExec(sql)
    if (WRITE_EXEC_RE.test(sql)) {
      onWrite()
    }
    return res
  }
  return new Proxy(entry.raw, {
    get(target, prop, receiver) {
      if (prop === SQLITE_RAW_TARGET) return target
      if (prop === 'isOpen') return !closed && Boolean((target as unknown as { isOpen?: boolean }).isOpen)
      if (prop === 'prepare') return prepare
      if (prop === 'exec') return exec
      if (prop === 'close') {
        return () => {
          if (closed) return
          closed = true
          entry.refCount = Math.max(0, entry.refCount - 1)
          if (entry.refCount === 0) {
            if (sharedPool.get(entry.key) === entry) sharedPool.delete(entry.key)
            unregisterWalDb(entry.resolvedPath)
            entry.stmtCache.clear()
            try {
              target.close()
            } catch {
              /* already closed */
            }
            const stillOpen = [...sharedPool.values()].some((item) => item.resolvedPath === entry.resolvedPath)
            if (!stillOpen) {
              migratedInodes.delete(entry.resolvedPath)
              migratedInodes.delete(entry.key)
            }
          }
        }
      }
      const value = Reflect.get(target, prop, target)
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          assertOpen()
          return value.apply(target, args)
        }
      }
      return value
    },
  })
}

export function sharedSqlitePoolStats() {
  let totalRefs = 0
  for (const entry of sharedPool.values()) {
    totalRefs += entry.refCount
  }
  return { connections: sharedPool.size, totalRefs }
}

registerSqlitePoolStatsProvider(sharedSqlitePoolStats)

export function sharedSqliteStmtCacheStats() {
  let totalStmts = 0
  for (const entry of sharedPool.values()) {
    totalStmts += entry.stmtCache.size
  }
  return { size: totalStmts, maxSize: sharedPool.size * MAX_SHARED_STMTS }
}

/** Counts pooled SQLite connections currently open under `.../workspaces/...` shards. */
export function sharedWorkspaceShardCount(): number {
  let count = 0
  const marker = `${sep}workspaces${sep}`
  for (const entry of sharedPool.values()) {
    if (entry.resolvedPath.includes(marker)) count += 1
  }
  return count
}

/**
 * Runs `PRAGMA wal_checkpoint(TRUNCATE)` on a currently pooled SQLite handle (if open and not in transaction).
 * Used before evicting/closing idle workspace shard DBs to reclaim `-wal` disk space.
 */
export function checkpointTruncatePooledSqlite(dbPath: string): boolean {
  if (!dbPath || dbPath === ':memory:' || dbPath.includes('mode=memory')) return false
  const resolved = resolve(dbPath)
  const entry = sharedPool.get(resolved)
  if (!entry) return false
  try {
    if ((entry.raw as unknown as { isTransaction?: boolean }).isTransaction) return false
    entry.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return true
  } catch {
    return false
  }
}

/** Closes all pooled SQLite connections located at or under `prefixPath` (e.g. when deleting a workspace shard). */
export function closeSharedSqliteConnectionsByPrefix(prefixPath: string): number {
  const normalized = resolve(prefixPath)
  const dirPrefix = normalized.endsWith(sep) ? normalized : `${normalized}${sep}`
  let closedCount = 0
  for (const [key, entry] of [...sharedPool.entries()]) {
    if (entry.resolvedPath !== normalized && !entry.resolvedPath.startsWith(dirPrefix)) continue
    sharedPool.delete(key)
    unregisterWalDb(entry.resolvedPath)
    migratedInodes.delete(entry.resolvedPath)
    migratedInodes.delete(key)
    entry.stmtCache.clear()
    try {
      entry.raw.close()
    } catch {
      /* ignore */
    }
    closedCount += 1
  }
  return closedCount
}

export function closeAllSharedSqliteConnections() {
  for (const entry of sharedPool.values()) {
    unregisterWalDb(entry.resolvedPath)
    entry.stmtCache.clear()
    try {
      entry.raw.close()
    } catch {
      /* ignore */
    }
  }
  sharedPool.clear()
  migratedInodes.clear()
}

export function openPooledSqlite(
  path: string,
  opts: { foreignKeys?: boolean; checkpointOnOpen?: boolean } | undefined,
  migrate: (db: DatabaseSync) => void,
): DatabaseSync {
  if (!path || path === ':memory:' || path.includes('mode=memory')) {
    const db = openSqlite(path, { ...opts, checkpointOnOpen: opts?.checkpointOnOpen === true })
    try {
      migrate(db)
    } catch (error) {
      try {
        db.close()
      } catch {
        /* ignore */
      }
      throw error
    }
    return wrapPreparedStmtCache(db, MAX_SHARED_STMTS)
  }

  assertSqliteAllowed()
  const resolvedPath = resolve(path)

  // Always unify to a single connection handle per .sqlite file with consistent foreign_keys = ON
  // to eliminate dual-handle SQLITE_BUSY lock contention, duplicate page cache, and split stmt caches.
  const poolKey = resolvedPath
  const existing = sharedPool.get(poolKey)
  const currentIno = fileInode(resolvedPath)

  if (existing && currentIno !== 0 && existing.inode === currentIno) {
    existing.refCount += 1
    return wrapSharedHandle(existing)
  }

  if (existing) {
    sharedPool.delete(poolKey)
    unregisterWalDb(existing.resolvedPath)
    existing.stmtCache.clear()
    try {
      existing.raw.close()
    } catch {
      /* ignore */
    }
  }

  const alreadyMigrated = currentIno !== 0 && migratedInodes.get(resolvedPath) === currentIno
  const raw = openSqlite(path, {
    ...opts,
    foreignKeys: true,
    checkpointOnOpen: !alreadyMigrated && opts?.checkpointOnOpen === true,
  })
  if (!alreadyMigrated) {
    try {
      migrate(raw)
    } catch (error) {
      try {
        raw.close()
      } catch {
        /* ignore */
      }
      throw error
    }
  }
  const finalIno = fileInode(resolvedPath)
  if (finalIno !== 0) migratedInodes.set(resolvedPath, finalIno)

  const entry: SharedPoolEntry = {
    key: poolKey,
    resolvedPath,
    inode: finalIno,
    raw,
    refCount: 1,
    stmtCache: new Map(),
  }
  sharedPool.set(poolKey, entry)
  registerWalDb(resolvedPath, raw)
  return wrapSharedHandle(entry)
}
