import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Piscina from 'piscina'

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
 * Keeps heavy FTS5 searches, analytics aggregations, and large exports off the Node.js HTTP/WS event loop.
 */
export class SqliteReadPool {
  private readonly pool: Piscina
  private destroyed = false

  constructor(options: SqliteReadPoolOptions = {}) {
    const maxThreads = Math.max(1, options.maxThreads ?? defaultMaxThreads())
    const minThreads = Math.max(0, Math.min(maxThreads, options.minThreads ?? 1))
    this.pool = new Piscina({
      filename: resolveWorkerFilename(),
      minThreads,
      maxThreads,
      idleTimeout: options.idleTimeout ?? 30_000,
      ...(options.maxQueue !== undefined ? { maxQueue: options.maxQueue } : {}),
    })
  }

  private assertOpen() {
    if (this.destroyed) {
      throw new Error('SqliteReadPool has been destroyed')
    }
  }

  async queryAll<T = Record<string, unknown>>(
    dbPath: string,
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<T[]> {
    this.assertOpen()
    return (await this.pool.run({
      dbPath,
      op: 'all',
      sql,
      params: [...params],
    })) as T[]
  }

  async queryOne<T = Record<string, unknown>>(
    dbPath: string,
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<T | null> {
    this.assertOpen()
    return (await this.pool.run({
      dbPath,
      op: 'get',
      sql,
      params: [...params],
    })) as T | null
  }

  async queryBatch(dbPath: string, queries: readonly SqliteBatchQuery[]): Promise<unknown[]> {
    this.assertOpen()
    if (queries.length === 0) return []
    return (await this.pool.run({
      dbPath,
      op: 'batch',
      queries: queries.map((q) => ({
        sql: q.sql,
        params: q.params ? [...q.params] : [],
        single: Boolean(q.single),
      })),
    })) as unknown[]
  }

  stats(): SqliteReadPoolStats {
    return {
      threads: this.pool.threads.length,
      completed: this.pool.completed,
      queueSize: this.pool.queueSize,
      destroyed: this.destroyed,
    }
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return
    this.destroyed = true
    await this.pool.destroy()
  }
}

let sharedPool: SqliteReadPool | null = null

export function getSharedSqliteReadPool(options?: SqliteReadPoolOptions): SqliteReadPool {
  if (!sharedPool) {
    sharedPool = new SqliteReadPool(options)
  }
  return sharedPool
}

export async function destroySharedSqliteReadPool(): Promise<void> {
  if (!sharedPool) return
  const pool = sharedPool
  sharedPool = null
  await pool.destroy()
}
