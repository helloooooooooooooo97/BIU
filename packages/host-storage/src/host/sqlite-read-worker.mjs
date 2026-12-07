import { DatabaseSync } from 'node:sqlite'

const MAX_WORKER_HANDLES = 32
const MAX_STMT_CACHE_PER_DB = 128

/** @type {Map<string, { db: DatabaseSync, stmts: Map<string, import('node:sqlite').StatementSync> }>} */
const handles = new Map()

function getHandle(dbPath) {
  let entry = handles.get(dbPath)
  if (entry) {
    handles.delete(dbPath)
    handles.set(dbPath, entry)
    return entry
  }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  db.exec('PRAGMA query_only = ON')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA temp_store = MEMORY')
  if (handles.size >= MAX_WORKER_HANDLES) {
    const oldestKey = handles.keys().next().value
    if (oldestKey !== undefined) {
      const oldest = handles.get(oldestKey)
      handles.delete(oldestKey)
      try {
        oldest?.db.close()
      } catch {
        /* ignore */
      }
    }
  }
  entry = { db, stmts: new Map() }
  handles.set(dbPath, entry)
  return entry
}

function getStmt(entry, sql) {
  let stmt = entry.stmts.get(sql)
  if (stmt) return stmt
  stmt = entry.db.prepare(sql)
  if (entry.stmts.size >= MAX_STMT_CACHE_PER_DB) {
    const oldestSql = entry.stmts.keys().next().value
    if (oldestSql !== undefined) entry.stmts.delete(oldestSql)
  }
  entry.stmts.set(sql, stmt)
  return stmt
}

function runSingleQuery(entry, sql, params, single) {
  const stmt = getStmt(entry, sql)
  const bind = Array.isArray(params) ? params : []
  if (single) {
    const row = stmt.get(...bind)
    return row === undefined ? null : row
  }
  return stmt.all(...bind)
}

/**
 * Piscina worker entrypoint for off-main-thread read-only SQLite queries / FTS / exports.
 * @param {{ dbPath: string, op: 'all' | 'get' | 'batch' | 'close', sql?: string, params?: unknown[], queries?: Array<{ sql: string, params?: unknown[], single?: boolean }> }} task
 */
export default function executeReadTask(task) {
  if (!task || typeof task.dbPath !== 'string' || !task.dbPath.trim()) {
    throw new Error('sqlite-read-worker: dbPath is required')
  }
  if (task.op === 'close') {
    const existing = handles.get(task.dbPath)
    if (existing) {
      handles.delete(task.dbPath)
      try {
        existing.db.close()
      } catch {
        /* ignore */
      }
    }
    return true
  }
  const entry = getHandle(task.dbPath)
  if (task.op === 'batch') {
    const list = Array.isArray(task.queries) ? task.queries : []
    return list.map((q) => runSingleQuery(entry, q.sql, q.params, Boolean(q.single)))
  }
  return runSingleQuery(entry, task.sql ?? '', task.params, task.op === 'get')
}
