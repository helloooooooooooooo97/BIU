import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import Piscina from 'piscina'
import { assertSqliteAllowed } from './sqlite-open.ts'
import { registerSqliteReadPoolStatsProvider } from './sql-observer.ts'
import { getSqliteObserver } from './sqlite-pool.ts'

export interface SqliteReadPoolOptions {
  minThreads?: number
  maxThreads?: number
  idleTimeout?: number
  maxQueue?: number
}

export interface SqliteBatchQuery {
  sql: string
  params?: readonly unknown[]
  single?: boolean
}

export interface SqliteReadPoolStats {
  threads: number
  completed: number
  queueSize: number
  destroyed: boolean
}

function resolveWorkerFilename(): string {
  if (typeof import.meta.dirname === 'string' && import.meta.dirname) {
    return join(import.meta.dirname, 'sqlite-read-worker.mjs')
  }
  return fileURLToPath(new URL('./sqlite-read-worker.mjs', import.meta.url))
}

function defaultMaxThreads(): number {
  const envRaw = Number(process.env.BIU_SQLITE_READ_WORKERS)
  if (Number.isInteger(envRaw) && envRaw > 0) return Math.min(envRaw, 16)
  const cpus = typeof availableParallelism === 'function' ? availableParallelism() : 4
  return Math.max(1, Math.min(4, cpus - 1))
}

/**
 * Off-main-thread read-only SQLite worker pool built on `piscina` (`worker_threads`).
 * Strictly local desktop-only: cloud deployments must execute reads via `SqlDriverPort` (PostgreSQL).
 */
export class SqliteReadPool {
  private readonly options: SqliteReadPoolOptions
  private pool: Piscina | null = null
  private destroyed = false

  constructor(options: SqliteReadPoolOptions = {}) {
    assertSqliteAllowed()
    this.options = options
    this.pool = this.createPiscina()
  }

  private createPiscina(): Piscina {
    const maxThreads = Math.max(1, this.options.maxThreads ?? defaultMaxThreads())
    const minThreads = Math.max(0, Math.min(maxThreads, this.options.minThreads ?? 1))
    return new Piscina({
      filename: resolveWorkerFilename(),
      minThreads,
      maxThreads,
      idleTimeout: this.options.idleTimeout ?? 30_000,
      ...(this.options.maxQueue !== undefined ? { maxQueue: this.options.maxQueue } : {}),
    })
  }

  private getOrCreatePiscina(): Piscina {
    if (!this.pool) {
      this.pool = this.createPiscina()
    }
    return this.pool
  }

  private assertOpen() {
    if (this.destroyed) {
      throw new Error('SqliteReadPool has been destroyed')
    }
  }

  private async runObserved<T>(sql: string, op: 'all' | 'get', fn: () => Promise<T>): Promise<T> {
    const obs = getSqliteObserver()
    if (!obs) return fn()
    const start = performance.now()
    try {
      const res = await fn()
      try {
        obs({ sql, op, durationMs: performance.now() - start })
      } catch {
        /* ignore observer error */
      }
      return res
    } catch (err) {
      const e = err as { errstr?: unknown; code?: unknown; errcode?: unknown; message?: unknown } | undefined
      const errorCode =
        typeof e?.errstr === 'string' && e.errstr
          ? e.errstr
          : typeof e?.code === 'string' && e.code
            ? e.code
            : typeof e?.errcode === 'number'
              ? e.errcode
              : undefined
      try {
        obs({ sql, op, durationMs: performance.now() - start, ...(errorCode !== undefined ? { errorCode } : {}) })
      } catch {
        /* ignore observer error */
      }
      throw err
    }
  }

  async queryAll<T = Record<string, unknown>>(
    dbPath: string,
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<T[]> {
    this.assertOpen()
    if (dbPath !== ':memory:') assertSqliteAllowed()
    return this.runObserved(sql, 'all', async () =>
      (await this.getOrCreatePiscina().run({
        dbPath,
        op: 'all',
        sql,
        params: [...params],
      })) as T[],
    )
  }

  async queryOne<T = Record<string, unknown>>(
    dbPath: string,
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<T | null> {
    this.assertOpen()
    if (dbPath !== ':memory:') assertSqliteAllowed()
    return this.runObserved(sql, 'get', async () =>
      (await this.getOrCreatePiscina().run({
        dbPath,
        op: 'get',
        sql,
        params: [...params],
      })) as T | null,
    )
  }

  async queryBatch(dbPath: string, queries: readonly SqliteBatchQuery[]): Promise<unknown[]> {
    this.assertOpen()
    if (dbPath !== ':memory:') assertSqliteAllowed()
    if (queries.length === 0) return []
    const label = queries.length === 1 ? queries[0]!.sql : `/* read-pool batch(${queries.length}) */ ${queries[0]!.sql}`
    return this.runObserved(label, 'all', async () =>
      (await this.getOrCreatePiscina().run({
        dbPath,
        op: 'batch',
        queries: queries.map((q) => ({
          sql: q.sql,
          params: q.params ? [...q.params] : [],
          single: Boolean(q.single),
        })),
      })) as unknown[],
    )
  }

  stats(): SqliteReadPoolStats {
    return {
      threads: this.pool ? this.pool.threads.length : 0,
      completed: this.pool ? this.pool.completed : 0,
      queueSize: this.pool ? this.pool.queueSize : 0,
      destroyed: this.destroyed,
    }
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return
    this.destroyed = true
    if (this.pool) {
      const p = this.pool
      this.pool = null
      await p.destroy()
    }
  }
}

let sharedPool: SqliteReadPool | null = null

export function getSharedSqliteReadPool(options?: SqliteReadPoolOptions): SqliteReadPool {
  if (!sharedPool) {
    sharedPool = new SqliteReadPool(options)
  }
  return sharedPool
}

export function peekSharedSqliteReadPoolStats(): SqliteReadPoolStats | null {
  if (!sharedPool) return null
  const stats = sharedPool.stats()
  return stats.destroyed ? null : stats
}

registerSqliteReadPoolStatsProvider(peekSharedSqliteReadPoolStats)

export async function destroySharedSqliteReadPool(): Promise<void> {
  if (!sharedPool) return
  const pool = sharedPool
  sharedPool = null
  await pool.destroy()
}
