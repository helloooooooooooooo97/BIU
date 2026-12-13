import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { hasExplicitCloudTopologyEnv, isCloudDeploymentEnv } from '@biu/host-runtime/env'
import { resolvePostgresDatabaseUrl } from './pg-schema.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

export const SQLITE_DESKTOP_ONLY_ERROR =
  'SQLite is local desktop-only; cloud runtime must use SqlDriverPort (PostgreSQL)'

/**
 * Fail-fast guard preventing SQLite handles from opening when PostgreSQL is configured or
 * in a cloud runtime process.
 *
 * Allows Vitest unit tests that toggle only the online RBAC flag without configuring
 * PostgreSQL or an explicit cloud profile / deployment mode.
 */
export function assertSqliteAllowed(env: Record<string, string | undefined> = process.env): void {
  if (resolvePostgresDatabaseUrl(env as NodeJS.ProcessEnv)) {
    throw new Error(SQLITE_DESKTOP_ONLY_ERROR)
  }
  if (!isCloudDeploymentEnv(env)) return
  if (env.VITEST && !hasExplicitCloudTopologyEnv(env)) return
  throw new Error(SQLITE_DESKTOP_ONLY_ERROR)
}

export const SQLITE_BUSY_TIMEOUT_MS = 5000
export const SQLITE_WAL_AUTOCHECKPOINT = 1000
export const SQLITE_CACHE_SIZE_KB = 16_384
export const SQLITE_MMAP_SIZE_BYTES = 64 * 1024 * 1024

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback
}

export function quoteSqlitePath(path: string) {
  return `'${path.replaceAll("'", "''")}'`
}

export function configureSqlite(db: DatabaseSync, opts?: { foreignKeys?: boolean; schema?: string }) {
  const prefix = opts?.schema ? `${opts.schema}.` : ''
  const cacheKb = positiveIntEnv('BIU_SQLITE_CACHE_KB', SQLITE_CACHE_SIZE_KB)
  const mmapBytes = positiveIntEnv('BIU_SQLITE_MMAP_BYTES', SQLITE_MMAP_SIZE_BYTES)
  const walAutocheckpoint = positiveIntEnv('BIU_SQLITE_WAL_AUTOCHECKPOINT', SQLITE_WAL_AUTOCHECKPOINT)
  db.exec(`PRAGMA ${prefix}journal_mode = WAL`)
  db.exec(`PRAGMA ${prefix}synchronous = NORMAL`)
  if (cacheKb > 0) db.exec(`PRAGMA ${prefix}cache_size = -${cacheKb}`)
  if (mmapBytes > 0) {
    try {
      db.exec(`PRAGMA ${prefix}mmap_size = ${mmapBytes}`)
    } catch {
      /* ignore on platforms or memory DBs without mmap */
    }
  }
  if (opts?.schema) return
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`)
  db.exec(`PRAGMA wal_autocheckpoint = ${walAutocheckpoint}`)
  db.exec('PRAGMA temp_store = MEMORY')
  if (opts?.foreignKeys !== false) db.exec('PRAGMA foreign_keys = ON')
}

function ensureSqliteDir(path: string) {
  if (!path || path === ':memory:' || path.includes('mode=memory')) return
  mkdirSync(dirname(path), { recursive: true })
}

function isCorruptSqlite(error: unknown) {
  const err = error as { errcode?: number; code?: string; message?: string }
  return err?.errcode === 11 || err?.errcode === 26 || err?.code === 'SQLITE_CORRUPT' || err?.code === 'SQLITE_NOTADB' || /malformed|corrupt|not a database/i.test(String(err?.message ?? ''))
}

function sqliteSidecars(path: string) {
  return [path, `${path}-wal`, `${path}-shm`]
}

function dropSidecars(path: string) {
  for (const file of [`${path}-wal`, `${path}-shm`]) {
    if (existsSync(file)) rmSync(file, { force: true })
  }
}

function quarantineSqlite(path: string) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  for (const file of sqliteSidecars(path)) {
    if (!existsSync(file)) continue
    renameSync(file, `${file}.corrupt-${stamp}`)
  }
  console.warn(`[sqlite] 数据库已损坏，已移到旁边并重新创建: ${path}`)
}

export function openSqlite(path: string, opts?: { foreignKeys?: boolean; checkpointOnOpen?: boolean }) {
  const isMemory = !path || path === ':memory:' || path.includes('mode=memory')
  if (!isMemory) {
    assertSqliteAllowed()
  }
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  ensureSqliteDir(path)
  const recoverable = !isMemory
  const openFresh = () => {
    const db = new DatabaseSync(path)
    configureSqlite(db, opts)
    return db
  }
  let db: DatabaseSync | undefined
  try {
    db = openFresh()
  } catch (error) {
    try {
      db?.close()
    } catch {
      /* the handle may not exist */
    }
    if (!recoverable || !isCorruptSqlite(error)) {
      if (error instanceof Error && path && !error.message.includes(path)) error.message = `${error.message}: ${path}`
      throw error
    }
    dropSidecars(path)
    try {
      db = openFresh()
    } catch (retry) {
      try {
        db?.close()
      } catch {
        /* the handle may not exist */
      }
      if (!isCorruptSqlite(retry)) throw retry
      quarantineSqlite(path)
      db = openFresh()
    }
  }
  if (opts?.checkpointOnOpen === true) {
    try {
      db.exec('PRAGMA wal_checkpoint(PASSIVE)')
    } catch {
      /* concurrent writers */
    }
  }
  return db
}

export function getSchemaVersion(db: DatabaseSync, schema?: string) {
  const sql = schema ? `PRAGMA ${schema}.user_version` : 'PRAGMA user_version'
  const row = db.prepare(sql).get() as { user_version?: number } | undefined
  return Number(row?.user_version) || 0
}

export function setSchemaVersion(db: DatabaseSync, version: number, schema?: string) {
  const prefix = schema ? `${schema}.` : ''
  db.exec(`PRAGMA ${prefix}user_version = ${Number(version) || 0}`)
}

function sqliteVersion(db: DatabaseSync) {
  const row = db.prepare('SELECT sqlite_version() AS v').get() as { v?: string } | undefined
  return String(row?.v ?? '')
}

export function assertSqliteVersion(db: DatabaseSync, min = '3.35.0') {
  const have = sqliteVersion(db).split('.').map((part) => Number(part) || 0)
  const want = min.split('.').map((part) => Number(part) || 0)
  for (let i = 0; i < 3; i += 1) {
    if ((have[i] ?? 0) > (want[i] ?? 0)) return
    if ((have[i] ?? 0) < (want[i] ?? 0)) {
      throw new Error(`需要 SQLite ${min}+，当前 ${sqliteVersion(db)}`)
    }
  }
}

export function isEmptyDatabase(db: DatabaseSync) {
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .get() as { n?: number }
  return Number(row?.n) === 0
}
