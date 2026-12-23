import { statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

type DatabaseSync = import('node:sqlite').DatabaseSync

export type WalCheckpointMode = 'PASSIVE' | 'TRUNCATE'

export const WAL_CHECKPOINT_INTERVAL_MS = 15_000
export const WAL_PASSIVE_THRESHOLD_BYTES = 4 * 1024 * 1024
export const WAL_IDLE_TRUNCATE_MS = 60_000
export const WAL_IDLE_TRUNCATE_BYTES = 2 * 1024 * 1024
export const WAL_HARD_CAP_BYTES = 32 * 1024 * 1024

const CAP_CHECK_WRITE_INTERVAL = 64
const CAP_CHECK_TIME_INTERVAL_MS = 2_000
const WORKER_TIMEOUT_MS = 10_000

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback
}

function isWalCheckpointerEnabled(): boolean {
  return process.env.BIU_SQLITE_WAL_CHECKPOINTER !== '0'
}

function resolveWorkerFilename(): string {
  if (typeof import.meta.dirname === 'string' && import.meta.dirname) {
    return join(import.meta.dirname, 'wal-checkpointer-worker.mjs')
  }
  return fileURLToPath(new URL('./wal-checkpointer-worker.mjs', import.meta.url))
}

function isMemoryPath(path: string): boolean {
  return !path || path === ':memory:' || path.includes('mode=memory')
}

function isHandleInTransaction(db: DatabaseSync | undefined): boolean {
  if (!db) return false
  try {
    return Boolean((db as unknown as { isTransaction?: boolean }).isTransaction)
  } catch {
    return false
  }
}

function isHandleOpen(db: DatabaseSync | undefined): boolean {
  if (!db) return false
  try {
    const flag = (db as unknown as { isOpen?: boolean }).isOpen
    return flag === undefined ? true : Boolean(flag)
  } catch {
    return false
  }
}

export interface WalCheckpointResult {
  ok: boolean
  mode: WalCheckpointMode
  via: 'worker' | 'fallback'
  row?: Record<string, unknown>
  error?: string
}

export interface WalCheckpointerOptions {
  intervalMs?: number
  passiveThresholdBytes?: number
  idleTruncateMs?: number
  idleTruncateBytes?: number
  hardCapBytes?: number
  useWorker?: boolean
  capCheckWriteInterval?: number
  capCheckTimeIntervalMs?: number
}

export interface WalCheckpointerPassSummary {
  checked: number
  passive: number
  truncate: number
  errors: number
}

export interface WalCheckpointerStats {
  registered: number
  inFlight: number
  passiveCheckpoints: number
  truncateCheckpoints: number
  hardCapCheckpoints: number
  fallbackCheckpoints: number
  errors: number
}

interface TrackedWalDb {
  dbPath: string
  raw?: DatabaseSync
  lastWriteAt: number
  writesSinceCapCheck: number
  lastCapCheckAt: number
}

/**
 * Runs `PRAGMA wal_checkpoint(PASSIVE|TRUNCATE)` in a short-lived worker thread so
 * heavy WAL page flushes do not stall the main Node.js event loop.
 */
export function runWalCheckpointInWorker(
  dbPath: string,
  mode: WalCheckpointMode,
  timeoutMs = WORKER_TIMEOUT_MS,
): Promise<WalCheckpointResult> {
  return new Promise((resolvePromise) => {
    let settled = false
    let worker: Worker | null = null
    let timer: ReturnType<typeof setTimeout> | null = null

    const finish = (result: WalCheckpointResult) => {
      if (settled) return
      settled = true
      if (timer != null) {
        clearTimeout(timer)
        timer = null
      }
      resolvePromise(result)
    }

    try {
      worker = new Worker(resolveWorkerFilename(), {
        workerData: { dbPath, mode },
      })
      worker.unref()
    } catch (error) {
      finish({
        ok: false,
        mode,
        via: 'worker',
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }

    timer = setTimeout(() => {
      try {
        void worker?.terminate()
      } catch {
        /* ignore */
      }
      finish({ ok: false, mode, via: 'worker', error: 'wal checkpoint worker timed out' })
    }, timeoutMs)
    timer.unref?.()

    worker.once('message', (msg: { ok?: boolean; row?: Record<string, unknown>; error?: string }) => {
      if (msg?.ok) {
        finish({ ok: true, mode, via: 'worker', row: msg.row })
      } else {
        finish({ ok: false, mode, via: 'worker', error: msg?.error ?? 'worker checkpoint failed' })
      }
    })
    worker.once('error', (err) => {
      finish({
        ok: false,
        mode,
        via: 'worker',
        error: err instanceof Error ? err.message : String(err),
      })
    })
    worker.once('exit', (code) => {
      if (!settled) {
        finish({
          ok: false,
          mode,
          via: 'worker',
          error: `worker exited with code ${code}`,
        })
      }
    })
  })
}

/**
 * Safe in-process fallback when worker thread checkpointing fails or is unavailable.
 */
export function runWalCheckpointFallback(
  dbPath: string,
  mode: WalCheckpointMode,
  rawDb?: DatabaseSync,
): WalCheckpointResult {
  if (rawDb && isHandleOpen(rawDb) && !isHandleInTransaction(rawDb)) {
    try {
      const row = (rawDb.prepare(`PRAGMA wal_checkpoint(${mode})`).get() ?? {}) as Record<string, unknown>
      return { ok: true, mode, via: 'fallback', row }
    } catch {
      /* fall through to isolated handle */
    }
  }
  let isolated: DatabaseSync | null = null
  try {
    const { DatabaseSync: Ctor } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
    isolated = new Ctor(dbPath)
    isolated.exec('PRAGMA busy_timeout = 2000')
    const row = (isolated.prepare(`PRAGMA wal_checkpoint(${mode})`).get() ?? {}) as Record<string, unknown>
    return { ok: true, mode, via: 'fallback', row }
  } catch (error) {
    return {
      ok: false,
      mode,
      via: 'fallback',
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    try {
      isolated?.close()
    } catch {
      /* ignore */
    }
  }
}

/**
 * Periodic off-main-thread WAL checkpointer + 32MB write-path safety hard cap.
 *
 * With `PRAGMA wal_autocheckpoint = 0`, normal writes never stall on synchronous
 * mid-transaction WAL checkpoints. Instead:
 * - Every 15s (`.unref()` timer), stats `-wal` files of registered active DBs;
 * - `-wal > 4MB`: runs `PRAGMA wal_checkpoint(PASSIVE)` off the main thread;
 * - Idle > 60s and `-wal > 2MB`: runs `PRAGMA wal_checkpoint(TRUNCATE)` to shrink `-wal` to 0 bytes;
 * - Write-path 32MB hard-cap fallback guarantees `-wal` can never grow unbounded if background stalls.
 */
export class SqliteWalCheckpointer {
  private readonly entries = new Map<string, TrackedWalDb>()
  private readonly inFlight = new Set<string>()
  private timer: ReturnType<typeof setInterval> | null = null
  private passiveCheckpoints = 0
  private truncateCheckpoints = 0
  private hardCapCheckpoints = 0
  private fallbackCheckpoints = 0
  private errors = 0

  constructor(private readonly opts: WalCheckpointerOptions = {}) {}

  private intervalMs(): number {
    return this.opts.intervalMs ?? positiveIntEnv('BIU_SQLITE_WAL_CHECKPOINT_INTERVAL_MS', WAL_CHECKPOINT_INTERVAL_MS)
  }

  private passiveThresholdBytes(): number {
    return (
      this.opts.passiveThresholdBytes ??
      positiveIntEnv('BIU_SQLITE_WAL_PASSIVE_BYTES', WAL_PASSIVE_THRESHOLD_BYTES)
    )
  }

  private idleTruncateMs(): number {
    return this.opts.idleTruncateMs ?? positiveIntEnv('BIU_SQLITE_WAL_IDLE_TRUNCATE_MS', WAL_IDLE_TRUNCATE_MS)
  }

  private idleTruncateBytes(): number {
    return (
      this.opts.idleTruncateBytes ??
      positiveIntEnv('BIU_SQLITE_WAL_IDLE_TRUNCATE_BYTES', WAL_IDLE_TRUNCATE_BYTES)
    )
  }

  private hardCapBytes(): number {
    return this.opts.hardCapBytes ?? positiveIntEnv('BIU_SQLITE_WAL_HARD_CAP_BYTES', WAL_HARD_CAP_BYTES)
  }

  private ensureTimer(): void {
    if (this.timer != null) return
    if (!isWalCheckpointerEnabled()) return
    const ms = this.intervalMs()
    if (ms <= 0 || this.entries.size === 0) return
    this.timer = setInterval(() => {
      void this.runPass().catch(() => undefined)
    }, ms)
    this.timer.unref?.()
  }

  private stopTimerIfIdle(): void {
    if (this.entries.size > 0 || this.timer == null) return
    clearInterval(this.timer)
    this.timer = null
  }

  register(dbPath: string, raw?: DatabaseSync, now = Date.now()): void {
    if (isMemoryPath(dbPath)) return
    const resolved = resolve(dbPath)
    const existing = this.entries.get(resolved)
    if (existing) {
      if (raw) existing.raw = raw
      existing.lastWriteAt = Math.max(existing.lastWriteAt, now)
    } else {
      this.entries.set(resolved, {
        dbPath: resolved,
        raw,
        lastWriteAt: now,
        writesSinceCapCheck: 0,
        lastCapCheckAt: now,
      })
    }
    this.ensureTimer()
  }

  unregister(dbPath: string): void {
    if (isMemoryPath(dbPath)) return
    const resolved = resolve(dbPath)
    this.entries.delete(resolved)
    this.stopTimerIfIdle()
  }

  touchWrite(dbPath: string, raw?: DatabaseSync, now = Date.now()): boolean {
    if (isMemoryPath(dbPath)) return false
    const resolved = resolve(dbPath)
    let entry = this.entries.get(resolved)
    if (!entry) {
      entry = {
        dbPath: resolved,
        raw,
        lastWriteAt: now,
        writesSinceCapCheck: 0,
        lastCapCheckAt: 0,
      }
      this.entries.set(resolved, entry)
      this.ensureTimer()
    } else {
      if (raw) entry.raw = raw
      entry.lastWriteAt = now
    }
    entry.writesSinceCapCheck += 1
    const writeEvery = this.opts.capCheckWriteInterval ?? CAP_CHECK_WRITE_INTERVAL
    const timeEvery = this.opts.capCheckTimeIntervalMs ?? CAP_CHECK_TIME_INTERVAL_MS
    if (entry.writesSinceCapCheck < writeEvery && now - entry.lastCapCheckAt < timeEvery) {
      return false
    }
    entry.writesSinceCapCheck = 0
    entry.lastCapCheckAt = now
    return this.enforceHardCap(resolved, raw ?? entry.raw)
  }

  /**
   * 32MB safety hard-cap fallback on the write path so WAL can never grow unbounded
   * if the background checkpointer stalls.
   */
  enforceHardCap(dbPath: string, raw?: DatabaseSync): boolean {
    if (isMemoryPath(dbPath)) return false
    const cap = this.hardCapBytes()
    if (cap <= 0) return false
    const resolved = resolve(dbPath)
    let walSize = 0
    try {
      walSize = statSync(`${resolved}-wal`).size
    } catch {
      return false
    }
    if (walSize < cap) return false
    if (raw && isHandleInTransaction(raw)) {
      return false
    }
    const res = runWalCheckpointFallback(resolved, 'PASSIVE', raw)
    if (res.ok) {
      this.hardCapCheckpoints += 1
      return true
    }
    this.errors += 1
    return false
  }

  private async runCheckpoint(entry: TrackedWalDb, mode: WalCheckpointMode): Promise<WalCheckpointResult> {
    if (this.opts.useWorker !== false) {
      const workerRes = await runWalCheckpointInWorker(entry.dbPath, mode)
      if (workerRes.ok) return workerRes
    }
    this.fallbackCheckpoints += 1
    return runWalCheckpointFallback(entry.dbPath, mode, entry.raw)
  }

  async runPass(now = Date.now()): Promise<WalCheckpointerPassSummary> {
    const summary: WalCheckpointerPassSummary = { checked: 0, passive: 0, truncate: 0, errors: 0 }
    if (!isWalCheckpointerEnabled() || this.entries.size === 0) return summary

    const passiveBytes = this.passiveThresholdBytes()
    const idleMsLimit = this.idleTruncateMs()
    const idleBytes = this.idleTruncateBytes()

    const snapshot = [...this.entries.values()]
    for (const entry of snapshot) {
      if (!this.entries.has(entry.dbPath)) continue
      if (this.inFlight.has(entry.dbPath)) continue
      summary.checked += 1

      let walBytes = 0
      try {
        walBytes = (await stat(`${entry.dbPath}-wal`)).size
      } catch {
        continue
      }
      if (walBytes <= 0) continue

      const idleMs = now - entry.lastWriteAt
      let mode: WalCheckpointMode | null = null
      if (idleMs > idleMsLimit && walBytes > idleBytes) {
        mode = 'TRUNCATE'
      } else if (walBytes > passiveBytes) {
        mode = 'PASSIVE'
      }
      if (!mode) continue

      this.inFlight.add(entry.dbPath)
      try {
        const res = await this.runCheckpoint(entry, mode)
        if (res.ok) {
          if (mode === 'TRUNCATE') {
            this.truncateCheckpoints += 1
            summary.truncate += 1
          } else {
            this.passiveCheckpoints += 1
            summary.passive += 1
          }
        } else {
          this.errors += 1
          summary.errors += 1
        }
      } finally {
        this.inFlight.delete(entry.dbPath)
      }
    }

    return summary
  }

  stats(): WalCheckpointerStats {
    return {
      registered: this.entries.size,
      inFlight: this.inFlight.size,
      passiveCheckpoints: this.passiveCheckpoints,
      truncateCheckpoints: this.truncateCheckpoints,
      hardCapCheckpoints: this.hardCapCheckpoints,
      fallbackCheckpoints: this.fallbackCheckpoints,
      errors: this.errors,
    }
  }

  stop(): void {
    if (this.timer != null) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.entries.clear()
    this.inFlight.clear()
  }
}

export const defaultWalCheckpointer = new SqliteWalCheckpointer()

export function registerWalDb(dbPath: string, raw?: DatabaseSync): void {
  defaultWalCheckpointer.register(dbPath, raw)
}

export function unregisterWalDb(dbPath: string): void {
  defaultWalCheckpointer.unregister(dbPath)
}

export function touchWalDbWrite(dbPath: string, raw?: DatabaseSync): boolean {
  return defaultWalCheckpointer.touchWrite(dbPath, raw)
}

export function enforceWalHardCap(dbPath: string, raw?: DatabaseSync): boolean {
  return defaultWalCheckpointer.enforceHardCap(dbPath, raw)
}

export function runWalCheckpointPass(now?: number): Promise<WalCheckpointerPassSummary> {
  return defaultWalCheckpointer.runPass(now)
}

export function getWalCheckpointerStats(): WalCheckpointerStats {
  return defaultWalCheckpointer.stats()
}

export function stopWalCheckpointer(): void {
  defaultWalCheckpointer.stop()
}
