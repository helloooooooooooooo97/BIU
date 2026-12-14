import { SQLITE_DESKTOP_ONLY_ERROR } from './env.ts'
import type { SqlDriverPort } from './ports.ts'

/**
 * Lightweight structural representation of a synchronous SQLite prepared statement.
 * Defined in `@biu/host-runtime` with zero `node:sqlite` imports so business packages
 * and dialect-neutral storage modules never reference `node:sqlite` even as a type.
 */
export interface SqliteStatementLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  get(...params: any[]): any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  all(...params: any[]): any[]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run(...params: any[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  iterate(...params: any[]): IterableIterator<any>
}

/**
 * Lightweight structural representation of a synchronous SQLite connection handle.
 * Concrete `node:sqlite` `DatabaseSync` instances satisfy this interface structurally.
 */
export interface SqliteDbHandle {
  prepare(sql: string): SqliteStatementLike
  exec(sql: string): void
  close(): void
  isOpen?: boolean
  isTransaction?: boolean
  isPostgres?: boolean
}

export interface LocalSqliteDriverOptions {
  path?: string
  db?: SqliteDbHandle
  ownsDb?: boolean
  migrate?: boolean
  enableReadPool?: boolean
  migrateCtx?: Record<string, unknown>
}

export interface SqliteExplainRow {
  id?: unknown
  parent?: unknown
  detail?: unknown
}

/**
 * Dependency-inversion bridge implemented exclusively by `@biu/host-drivers-local`.
 *
 * - In Desktop / Node Vitest runs, `@biu/host-drivers-local` registers the concrete
 *   SQLite bridge via `registerLocalSqliteBridge(...)`.
 * - In Cloud builds (`cloud-api`, `cloud-worker`), `@biu/host-drivers-local` is never
 *   imported or bundled, so `getLocalSqliteBridge()` is ALWAYS `null` and
 *   `requireLocalSqliteBridge(caller)` fails fast with `SQLITE_DESKTOP_ONLY_ERROR`.
 */
export interface LocalSqliteBridge {
  createDriver(opts?: LocalSqliteDriverOptions): SqlDriverPort
  openSqlite(path: string, opts?: Record<string, unknown>): SqliteDbHandle
  openReadOnlySqlite(filePath: string): SqliteDbHandle
  openAndMigrateBiu(path: string, opts?: Record<string, unknown>): SqliteDbHandle
  openAndMigrateEvents(path: string): SqliteDbHandle
  openWorkspaceBiuForBase(
    basePath: string,
    workspaceId?: string,
    opts?: Record<string, unknown>,
  ): SqliteDbHandle
  isWorkspaceShardingEnabled(): boolean
  workspaceShardExistsForBase(basePath: string, workspaceId?: string): boolean
  deleteWorkspaceShardForBase(basePath: string, workspaceId: string): boolean
  closeAllSharedBiuConnections(): void
  unwrapSqliteHandle<T>(db: T): T
  isPostgresHandle(db: unknown): boolean
  wrapPreparedStmtCache<T>(db: T, maxSize?: number): T
  isSqliteInTransaction(db: unknown): boolean
  isSqliteTxOwnedByCurrentContext(db: unknown): boolean
  runSqliteSyncTx<T>(db: unknown, fn: () => T): T
  runSqliteSyncTx<T>(db: unknown, transaction: boolean | undefined, fn: () => T): T
  runWithSqliteTxContext<T>(db: unknown, fn: () => T): T
  registerSqliteTxRollback(fn: () => void): void
  registerSqliteTxRollback(db: unknown, fn: () => void): void
  scheduleAfterSqliteCommit(fn: () => void): void
  scheduleAfterSqliteCommit(db: unknown, fn: () => void): void
  ensureBiuAssetSchema(db: SqliteDbHandle): void
  ensureChannelsSchema(db: SqliteDbHandle): void
  createChannelsSql: string
  adoptCasAssets(dir: string): unknown
  adoptTwoSqlite(dir: string): unknown
  scanExternalSqlitePath(filePath: string, scanBodies: (db: SqliteDbHandle) => void): void
  explainSqlitePlan(
    sqlitePath: string,
    sql: string,
    params?: unknown[],
    opts?: { eventsPath?: string },
  ): SqliteExplainRow[]
}

const LOCAL_SQLITE_BRIDGE_KEY = Symbol.for('biu.localSqliteBridge')

type BridgeGlobal = typeof globalThis & {
  [LOCAL_SQLITE_BRIDGE_KEY]?: LocalSqliteBridge | null
}

/**
 * Registers (or clears) the local desktop SQLite bridge.
 * Stored on `globalThis` via `Symbol.for(...)` so Vite/Vitest module instances
 * and linked workspace packages always observe the same bridge registration.
 */
export function registerLocalSqliteBridge(bridge: LocalSqliteBridge | null): void {
  ;(globalThis as BridgeGlobal)[LOCAL_SQLITE_BRIDGE_KEY] = bridge
}

export function getLocalSqliteBridge(): LocalSqliteBridge | null {
  return (globalThis as BridgeGlobal)[LOCAL_SQLITE_BRIDGE_KEY] ?? null
}

export function requireLocalSqliteBridge(caller: string): LocalSqliteBridge {
  const bridge = getLocalSqliteBridge()
  if (!bridge) {
    throw new Error(
      `${caller}: ${SQLITE_DESKTOP_ONLY_ERROR} (sqlDriver not injected and local SQLite bridge is not loaded)`,
    )
  }
  return bridge
}

const DEFAULT_MAX_WORKSPACE_SHARDS = 512

/**
 * Maximum number of active workspace handles kept in a bounded LRU cache.
 */
export function maxOpenWorkspaceShards(): number {
  const raw = Number(process.env.BIU_SQLITE_POOL_MAX)
  return Number.isInteger(raw) && raw >= 4 ? Math.min(raw, 4096) : DEFAULT_MAX_WORKSPACE_SHARDS
}

/**
 * Pure JavaScript bounded LRU cache for per-workspace handles/stores.
 * Zero SQLite dependency; safe for both desktop and cloud runtimes.
 */
export class WorkspaceShardLruCache<T> {
  private map = new Map<string, T>()

  constructor(
    private readonly onEvict?: (value: T, key: string) => void,
    private readonly maxSizeProvider: () => number = maxOpenWorkspaceShards,
  ) {}

  get size(): number {
    return this.map.size
  }

  get(key: string): T | undefined {
    const hit = this.map.get(key)
    if (hit === undefined) return undefined
    this.map.delete(key)
    this.map.set(key, hit)
    return hit
  }

  getOrCreate(key: string, factory: () => T): T {
    const hit = this.get(key)
    if (hit !== undefined) return hit
    const max = Math.max(1, this.maxSizeProvider())
    while (this.map.size >= max) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey === undefined) break
      const oldestVal = this.map.get(oldestKey)!
      this.map.delete(oldestKey)
      try {
        this.onEvict?.(oldestVal, oldestKey)
      } catch {
        /* ignore eviction close error */
      }
    }
    const created = factory()
    this.map.set(key, created)
    return created
  }

  delete(key: string): boolean {
    const hit = this.map.get(key)
    if (hit === undefined) return false
    this.map.delete(key)
    try {
      this.onEvict?.(hit, key)
    } catch {
      /* ignore */
    }
    return true
  }

  clear(): void {
    for (const [key, value] of [...this.map.entries()]) {
      this.map.delete(key)
      try {
        this.onEvict?.(value, key)
      } catch {
        /* ignore */
      }
    }
  }
}
