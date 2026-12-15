import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { SQLInputValue } from 'node:sqlite'
import { biuSqlitePath } from '@biu/host-storage/data-dir'
import { adoptCasAssets } from './sqlite/adopt-cas-assets.ts'
import {
  migrateEvents,
  openAndMigrateBiu,
  openAndMigrateEvents,
  type MigrateCtx,
} from './sqlite/migrate.ts'
import { openSqlite } from './sqlite/sqlite-open.ts'
import {
  WorkspaceShardLruCache,
  deleteWorkspaceShardForBase,
  ensureWorkspaceEventsSeeded,
  ensureWorkspaceShardSeeded,
  isWorkspaceShardingEnabled,
  workspaceEventsPathForBase,
  workspaceShardPathForBase,
} from './sqlite/workspace-shards.ts'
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

type DatabaseSync = import('node:sqlite').DatabaseSync

const activeTxAls = new AsyncLocalStorage<Map<string | object, SqlTx>>()
const dbMutexTails = new WeakMap<object, Promise<void>>()
const pathMutexTails = new Map<string, Promise<void>>()
let sqliteSavepointSeq = 0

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

interface SqliteChildDriverConfig extends SqliteAsyncDriverOptions {
  kind: 'workspace' | 'events'
  workspaceId?: string
  baseSqlitePath: string
  root: SqliteAsyncDriver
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
 * (`openAndMigrateBiu` / pooled `DatabaseSync`), with LRU workspace-shard and events-shard scoping.
 */
export class SqliteAsyncDriver implements SqlDriverPort {
  readonly driver = 'sqlite'
  readonly dialect: SqlDialect = 'sqlite'
  readonly isDistributed = false

  private readonly sqlitePath?: string
  private readonly shouldMigrate: boolean
  private readonly migrateCtx?: MigrateCtx
  private readonly ownsDb: boolean
  private readonly kind: 'root' | 'workspace' | 'events'
  private readonly workspaceId: string
  private readonly baseSqlitePath?: string
  private readonly root: SqliteAsyncDriver
  private readonly workspaceCache: WorkspaceShardLruCache<SqliteAsyncDriver> | null
  private readonly eventsCache: WorkspaceShardLruCache<SqliteAsyncDriver> | null
  private db: DatabaseSync | null
  private closed = false

  constructor(opts: SqliteAsyncDriverOptions = {}, internal?: SqliteChildDriverConfig) {
    this.sqlitePath = internal?.path ?? opts.path
    this.shouldMigrate = (internal?.migrate ?? opts.migrate) !== false
    this.migrateCtx = internal?.migrateCtx ?? opts.migrateCtx
    this.db = internal?.db ?? opts.db ?? null
    this.ownsDb = this.db ? (internal?.ownsDb ?? opts.ownsDb) === true : true
    this.kind = internal?.kind ?? 'root'
    this.workspaceId = internal?.workspaceId ?? ''
    this.baseSqlitePath = internal?.baseSqlitePath
    this.root = internal?.root ?? this
    if (this.kind === 'root') {
      this.workspaceCache = new WorkspaceShardLruCache<SqliteAsyncDriver>((child) => {
        void child.close().catch(() => undefined)
      })
      this.eventsCache = new WorkspaceShardLruCache<SqliteAsyncDriver>((child) => {
        void child.close().catch(() => undefined)
      })
    } else {
      this.workspaceCache = null
      this.eventsCache = null
    }
  }

  private resolveBaseSqlitePath(): string {
    if (this.kind !== 'root') {
      return this.root.resolveBaseSqlitePath()
    }
    return this.sqlitePath ?? biuSqlitePath()
  }

  private getDb(): DatabaseSync {
    if (this.closed) {
      throw new Error('SqliteAsyncDriver is closed')
    }
    if (!this.db) {
      const targetPath = this.sqlitePath ?? biuSqlitePath()
      if (this.kind === 'events') {
        if (targetPath === ':memory:') {
          const mem = openSqlite(':memory:', { foreignKeys: false })
          if (this.shouldMigrate) migrateEvents(mem)
          this.db = mem
        } else {
          mkdirSync(dirname(targetPath), { recursive: true })
          if (this.shouldMigrate && this.workspaceId && this.baseSqlitePath && this.baseSqlitePath !== ':memory:') {
            const baseEventsPath = join(dirname(resolve(this.baseSqlitePath)), 'events.sqlite')
            if (targetPath !== baseEventsPath) {
              ensureWorkspaceEventsSeeded(this.workspaceId, targetPath, baseEventsPath, this.baseSqlitePath)
            }
          }
          this.db = this.shouldMigrate
            ? openAndMigrateEvents(targetPath)
            : openSqlite(targetPath, { foreignKeys: false })
        }
      } else {
        if (targetPath !== ':memory:') {
          mkdirSync(dirname(targetPath), { recursive: true })
        }
        const handle = this.shouldMigrate
          ? openAndMigrateBiu(targetPath, this.migrateCtx)
          : openSqlite(targetPath)
        if (
          this.kind === 'workspace' &&
          this.shouldMigrate &&
          this.workspaceId &&
          this.baseSqlitePath &&
          targetPath !== this.baseSqlitePath &&
          targetPath !== ':memory:'
        ) {
          ensureWorkspaceShardSeeded(handle, this.workspaceId, targetPath, this.baseSqlitePath)
        }
        this.db = handle
      }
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

  private resolveLockKey(db: DatabaseSync): string | object {
    if (this.sqlitePath && this.sqlitePath !== ':memory:') {
      return resolve(this.sqlitePath)
    }
    return db
  }

  private async enqueueForLock<T>(lockKey: string | object, fn: () => Promise<T> | T): Promise<T> {
    if (activeTxAls.getStore()?.has(lockKey)) {
      return await fn()
    }
    if (typeof lockKey === 'string') {
      const prev = pathMutexTails.get(lockKey) ?? Promise.resolve()
      let release!: () => void
      const next = new Promise<void>((r) => {
        release = r
      })
      pathMutexTails.set(lockKey, next)
      await prev
      try {
        return await fn()
      } finally {
        if (pathMutexTails.get(lockKey) === next) pathMutexTails.delete(lockKey)
        release()
      }
    }
    const prev = dbMutexTails.get(lockKey) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((r) => {
      release = r
    })
    dbMutexTails.set(lockKey, next)
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  forWorkspace(workspaceId: string): SqlDriverPort {
    const ws = String(workspaceId ?? '').trim()
    const root = this.root
    if (!ws || !root.ownsDb) return root
    const basePath = root.resolveBaseSqlitePath()
    if (!basePath || basePath === ':memory:' || !isWorkspaceShardingEnabled()) {
      return root
    }
    const targetPath = workspaceShardPathForBase(basePath, ws)
    if (targetPath === basePath) return root
    const cacheKey = resolve(targetPath)
    return root.workspaceCache!.getOrCreate(
      cacheKey,
      () =>
        new SqliteAsyncDriver(
          {},
          {
            kind: 'workspace',
            path: targetPath,
            workspaceId: ws,
            baseSqlitePath: basePath,
            migrate: root.shouldMigrate,
            migrateCtx: root.migrateCtx,
            root,
          },
        ),
    )
  }

  forEvents(workspaceId?: string): SqlDriverPort {
    const ws = String(workspaceId ?? '').trim()
    const root = this.root
    const basePath = root.resolveBaseSqlitePath()
    if (!basePath || basePath === ':memory:') {
      const memKey = ws ? `:memory:events:${ws}` : ':memory:events'
      return root.eventsCache!.getOrCreate(
        memKey,
        () =>
          new SqliteAsyncDriver(
            {},
            {
              kind: 'events',
              path: ':memory:',
              workspaceId: ws,
              baseSqlitePath: ':memory:',
              migrate: root.shouldMigrate,
              root,
            },
          ),
      )
    }
    const baseEventsPath = join(dirname(resolve(basePath)), 'events.sqlite')
    const targetEventsPath = workspaceEventsPathForBase(baseEventsPath, ws)
    const cacheKey = resolve(targetEventsPath)
    return root.eventsCache!.getOrCreate(
      cacheKey,
      () =>
        new SqliteAsyncDriver(
          {},
          {
            kind: 'events',
            path: targetEventsPath,
            workspaceId: ws,
            baseSqlitePath: basePath,
            migrate: root.shouldMigrate,
            root,
          },
        ),
    )
  }

  async hasWorkspace(workspaceId: string): Promise<boolean> {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) return false
    const basePath = this.root.resolveBaseSqlitePath()
    if (!basePath || basePath === ':memory:' || !isWorkspaceShardingEnabled()) return false
    const targetPath = workspaceShardPathForBase(basePath, ws)
    if (targetPath === basePath) return false
    return existsSync(targetPath)
  }

  async dropWorkspace(workspaceId: string): Promise<void> {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) return
    const root = this.root
    const basePath = root.resolveBaseSqlitePath()
    if (!basePath || basePath === ':memory:') return

    const shardPath = workspaceShardPathForBase(basePath, ws)
    const shardKey = resolve(shardPath)
    const baseEventsPath = join(dirname(resolve(basePath)), 'events.sqlite')
    const eventsKey = resolve(workspaceEventsPathForBase(baseEventsPath, ws))

    const wsDriver = root.workspaceCache?.get(shardKey)
    if (wsDriver) {
      root.workspaceCache!.delete(shardKey)
      await wsDriver.close()
    }
    const evDriver = root.eventsCache?.get(eventsKey)
    if (evDriver) {
      root.eventsCache!.delete(eventsKey)
      await evDriver.close()
    }
    deleteWorkspaceShardForBase(basePath, ws)
  }

  async query<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    const db = this.getDb()
    return this.enqueueForLock(this.resolveLockKey(db), () => this.runQuerySync<T>(this.getDb(), sql, params))
  }

  async queryOne<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null> {
    const db = this.getDb()
    return this.enqueueForLock(this.resolveLockKey(db), () => this.runQueryOneSync<T>(this.getDb(), sql, params))
  }

  async execute(sql: string, params?: readonly unknown[]): Promise<SqlRunResult> {
    const db = this.getDb()
    return this.enqueueForLock(this.resolveLockKey(db), () => this.runExecuteSync(this.getDb(), sql, params))
  }

  queryNative<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    return this.query<T>(sql, params)
  }

  queryOneNative<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null> {
    return this.queryOne<T>(sql, params)
  }

  executeNative(sql: string, params?: readonly unknown[]): Promise<SqlRunResult> {
    return this.execute(sql, params)
  }

  async execRaw(sql: string): Promise<void> {
    const db = this.getDb()
    return this.enqueueForLock(this.resolveLockKey(db), () => {
      this.getDb().exec(sql)
    })
  }

  async queryBatch(queries: readonly SqlBatchQuery[]): Promise<unknown[]> {
    if (queries.length === 0) return []
    const db = this.getDb()
    return this.enqueueForLock(this.resolveLockKey(db), () => {
      const activeDb = this.getDb()
      const out = new Array<unknown>(queries.length)
      for (let i = 0; i < queries.length; i++) {
        const q = queries[i]!
        out[i] = q.single
          ? this.runQueryOneSync(activeDb, q.sql, q.params)
          : this.runQuerySync(activeDb, q.sql, q.params)
      }
      return out
    })
  }

  async executeBatch(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]> {
    if (statements.length === 0) return []
    return this.transaction(async (tx) => {
      const out = new Array<SqlRunResult>(statements.length)
      for (let i = 0; i < statements.length; i++) {
        const stmt = statements[i]!
        out[i] = await tx.execute(stmt.sql, stmt.params)
      }
      return out
    })
  }

  async transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T> {
    const db = this.getDb()
    const lockKey = this.resolveLockKey(db)
    const existingTx = activeTxAls.getStore()?.get(lockKey)
    if (existingTx) {
      const sp = `biu_sp_${++sqliteSavepointSeq}`
      db.exec(`SAVEPOINT ${sp}`)
      try {
        const result = await fn(existingTx)
        db.exec(`RELEASE SAVEPOINT ${sp}`)
        return result
      } catch (error) {
        try {
          db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
          db.exec(`RELEASE SAVEPOINT ${sp}`)
        } catch {
          /* ignore rollback failure if already rolled back */
        }
        throw error
      }
    }
    return this.enqueueForLock(lockKey, async () => {
      const activeDb = this.getDb()
      let active = true
      const ensureActive = () => {
        if (!active) throw new Error('SQLite transaction has already completed')
      }
      const queryFn = async <R = SqlRow>(sql: string, params?: readonly unknown[]) => {
        ensureActive()
        return this.runQuerySync<R>(activeDb, sql, params)
      }
      const queryOneFn = async <R = SqlRow>(sql: string, params?: readonly unknown[]) => {
        ensureActive()
        return this.runQueryOneSync<R>(activeDb, sql, params)
      }
      const executeFn = async (sql: string, params?: readonly unknown[]) => {
        ensureActive()
        return this.runExecuteSync(activeDb, sql, params)
      }
      const tx: SqlTx = {
        dialect: 'sqlite',
        query: queryFn,
        queryOne: queryOneFn,
        execute: executeFn,
        queryNative: queryFn,
        queryOneNative: queryOneFn,
        executeNative: executeFn,
        execRaw: async (sql: string) => {
          ensureActive()
          activeDb.exec(sql)
        },
      }
      const nextStore = new Map(activeTxAls.getStore())
      nextStore.set(lockKey, tx)
      activeDb.exec('BEGIN IMMEDIATE')
      try {
        const result = await activeTxAls.run(nextStore, () => fn(tx))
        activeDb.exec('COMMIT')
        active = false
        return result
      } catch (error) {
        active = false
        try {
          activeDb.exec('ROLLBACK')
        } catch {
          /* ignore rollback failure if already rolled back */
        }
        throw error
      }
    })
  }

  adoptLegacyAssets(): void {
    const basePath = this.root.resolveBaseSqlitePath()
    if (!basePath || basePath === ':memory:') return
    adoptCasAssets(dirname(resolve(basePath)))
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
    if (this.kind === 'root') {
      this.workspaceCache?.clear()
      this.eventsCache?.clear()
    }
    const db = this.db
    if (!db) {
      this.closed = true
      return
    }
    await this.enqueueForLock(this.resolveLockKey(db), () => {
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
