import { performance } from 'node:perf_hooks'
import type { SQLInputValue } from 'node:sqlite'
import { openAndMigrateBiu, type MigrateCtx } from './biu-migrate.ts'
import { biuSqlitePath } from './data-dir.ts'
import { openSqlite } from './sqlite-open.ts'
import type {
  SqlDialect,
  SqlDriverPort,
  SqlHealthResult,
  SqlRow,
  SqlRunResult,
  SqlTx,
} from '@biu/host-runtime/ports'

type DatabaseSync = import('node:sqlite').DatabaseSync

export interface SqliteAsyncDriverOptions {
  /** SQLite file path or ':memory:'. Defaults lazily to `biuSqlitePath()`. */
  path?: string
  /** Optional pre-opened DatabaseSync handle to wrap. */
  db?: DatabaseSync
  /** When `db` is passed, whether `close()` should close it (default: false). */
  ownsDb?: boolean
  /** Run BIU schema migrations when opening by path (default: true). */
  migrate?: boolean
  /** Optional migration context passed to `openAndMigrateBiu`. */
  migrateCtx?: MigrateCtx
}

function toSqliteParam(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    return value
  }
  if (typeof value === 'boolean') return value ? 1 : 0
  if (Buffer.isBuffer(value)) return value
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  }
  if (value instanceof Date) return value.getTime()
  return JSON.stringify(value)
}

function bindParams(params?: readonly unknown[]): SQLInputValue[] {
  if (!params || params.length === 0) return []
  return params.map(toSqliteParam)
}

function normalizeRowId(raw: number | bigint | undefined): number | string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw === 'bigint') {
    if (raw >= BigInt(Number.MIN_SAFE_INTEGER) && raw <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(raw)
    }
    return raw.toString()
  }
  return raw
}

/**
 * Zero-config single-node `SqlDriverPort` implementation backed by `node:sqlite`
 * (`openAndMigrateBiu` / pooled `DatabaseSync`).
 */
export class SqliteAsyncDriver implements SqlDriverPort {
  readonly driver = 'sqlite'
  readonly dialect: SqlDialect = 'sqlite'
  readonly isDistributed = false

  private readonly sqlitePath?: string
  private readonly shouldMigrate: boolean
  private readonly migrateCtx?: MigrateCtx
  private readonly ownsDb: boolean
  private db: DatabaseSync | null
  private closed = false
  private txTail: Promise<void> = Promise.resolve()

  constructor(opts: SqliteAsyncDriverOptions = {}) {
    this.sqlitePath = opts.path
    this.shouldMigrate = opts.migrate !== false
    this.migrateCtx = opts.migrateCtx
    this.db = opts.db ?? null
    this.ownsDb = opts.db ? opts.ownsDb === true : true
  }

  private getDb(): DatabaseSync {
    if (this.closed) {
      throw new Error('SqliteAsyncDriver is closed')
    }
    if (!this.db) {
      const targetPath = this.sqlitePath ?? biuSqlitePath()
      this.db = this.shouldMigrate
        ? openAndMigrateBiu(targetPath, this.migrateCtx)
        : openSqlite(targetPath)
    }
    return this.db
  }

  private runQuerySync<T>(db: DatabaseSync, sql: string, params?: readonly unknown[]): T[] {
    const stmt = db.prepare(sql)
    const bound = bindParams(params)
    return (bound.length > 0 ? stmt.all(...bound) : stmt.all()) as T[]
  }

  private runQueryOneSync<T>(db: DatabaseSync, sql: string, params?: readonly unknown[]): T | null {
    const stmt = db.prepare(sql)
    const bound = bindParams(params)
    const row = (bound.length > 0 ? stmt.get(...bound) : stmt.get()) as T | undefined
    return row ?? null
  }

  private runExecuteSync(db: DatabaseSync, sql: string, params?: readonly unknown[]): SqlRunResult {
    const stmt = db.prepare(sql)
    const bound = bindParams(params)
    const res = bound.length > 0 ? stmt.run(...bound) : stmt.run()
    return {
      changes: Number(res.changes ?? 0),
      lastInsertRowid: normalizeRowId(res.lastInsertRowid),
    }
  }

  private async enqueueExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    const prev = this.txTail
    let release!: () => void
    this.txTail = new Promise<void>((resolve) => {
      release = resolve
    })
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  async query<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    return this.enqueueExclusive(() => this.runQuerySync<T>(this.getDb(), sql, params))
  }

  async queryOne<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null> {
    return this.enqueueExclusive(() => this.runQueryOneSync<T>(this.getDb(), sql, params))
  }

  async execute(sql: string, params?: readonly unknown[]): Promise<SqlRunResult> {
    return this.enqueueExclusive(() => this.runExecuteSync(this.getDb(), sql, params))
  }

  async execRaw(sql: string): Promise<void> {
    return this.enqueueExclusive(() => {
      this.getDb().exec(sql)
    })
  }

  async transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T> {
    return this.enqueueExclusive(async () => {
      const db = this.getDb()
      let active = true
      const ensureActive = () => {
        if (!active) throw new Error('SQLite transaction has already completed')
      }
      const tx: SqlTx = {
        dialect: 'sqlite',
        query: async <R = SqlRow>(sql: string, params?: readonly unknown[]) => {
          ensureActive()
          return this.runQuerySync<R>(db, sql, params)
        },
        queryOne: async <R = SqlRow>(sql: string, params?: readonly unknown[]) => {
          ensureActive()
          return this.runQueryOneSync<R>(db, sql, params)
        },
        execute: async (sql: string, params?: readonly unknown[]) => {
          ensureActive()
          return this.runExecuteSync(db, sql, params)
        },
        execRaw: async (sql: string) => {
          ensureActive()
          db.exec(sql)
        },
      }
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = await fn(tx)
        db.exec('COMMIT')
        active = false
        return result
      } catch (error) {
        active = false
        try {
          db.exec('ROLLBACK')
        } catch {
          /* ignore rollback failure if already rolled back */
        }
        throw error
      }
    })
  }

  async healthCheck(): Promise<SqlHealthResult> {
    const start = performance.now()
    try {
      await this.queryOne<{ ok: number }>('SELECT 1 AS ok')
      return {
        ok: true,
        dialect: 'sqlite',
        latencyMs: Math.max(0, Math.round((performance.now() - start) * 100) / 100),
      }
    } catch (error) {
      return {
        ok: false,
        dialect: 'sqlite',
        latencyMs: Math.max(0, Math.round((performance.now() - start) * 100) / 100),
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    await this.enqueueExclusive(() => {
      if (this.closed) return
      this.closed = true
      const handle = this.db
      this.db = null
      if (handle && this.ownsDb) {
        handle.close()
      }
    })
  }
}
