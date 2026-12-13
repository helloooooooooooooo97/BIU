import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MessageChannel, Worker, receiveMessageOnPort, type MessagePort } from 'node:worker_threads'
import { LATEST_BIU_SCHEMA } from './biu-schema.ts'
import { LATEST_EVENTS_SCHEMA } from './events-migrate.ts'
import { PG_CORE_TABLES_DDL } from './pg-schema.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

function resolvePgSyncWorkerFilename(): string {
  if (typeof import.meta.dirname === 'string' && import.meta.dirname) {
    return join(import.meta.dirname, 'pg-sync-worker.mjs')
  }
  return fileURLToPath(new URL('./pg-sync-worker.mjs', import.meta.url))
}

interface WorkerBridge {
  worker: Worker
  port: MessagePort
  signal: Int32Array
  nextReqId: number
  exited: boolean
  exitError: Error | null
}

let sharedBridge: WorkerBridge | null = null

function getOrCreateBridge(): WorkerBridge {
  if (sharedBridge && !sharedBridge.exited) {
    return sharedBridge
  }
  const sab = new SharedArrayBuffer(8)
  const signal = new Int32Array(sab)
  const { port1, port2 } = new MessageChannel()
  const worker = new Worker(resolvePgSyncWorkerFilename(), {
    workerData: {
      port: port2,
      signal,
      coreTablesDdl: PG_CORE_TABLES_DDL,
      latestBiuSchema: LATEST_BIU_SCHEMA,
      latestEventsSchema: LATEST_EVENTS_SCHEMA,
    },
    transferList: [port2],
  })

  const bridge: WorkerBridge = {
    worker,
    port: port1,
    signal,
    nextReqId: 1,
    exited: false,
    exitError: null,
  }

  worker.on('error', (err) => {
    bridge.exited = true
    bridge.exitError = err instanceof Error ? err : new Error(String(err))
    Atomics.store(signal, 0, -1)
    Atomics.notify(signal, 0, 1)
  })
  worker.on('exit', (code) => {
    bridge.exited = true
    if (!bridge.exitError && code !== 0) {
      bridge.exitError = new Error(`pg-sync-worker exited unexpectedly with code ${code}`)
    }
    Atomics.store(signal, 0, -1)
    Atomics.notify(signal, 0, 1)
  })

  worker.unref()
  port1.unref()
  sharedBridge = bridge
  return bridge
}

interface WorkerErrorPayload {
  message?: string
  code?: string | number
  detail?: string
}

interface WorkerResponsePacket<T = Record<string, unknown>> {
  reqId: number
  ok: boolean
  data?: T
  error?: WorkerErrorPayload
  inTx?: boolean
}

const PG_SYNC_TIMEOUT_MS = 60_000

let pgSyncCallCount = 0
let pgSyncCallsByOp: Record<string, number> = Object.create(null)

/**
 * Returns the cumulative number of synchronous `Atomics.wait` roundtrips made through
 * `PgDatabaseSync` (`callPgWorkerSync`) since process start or last `resetPgSyncCallCount()`.
 */
export function getPgSyncCallCount(): number {
  return pgSyncCallCount
}

/**
 * Returns detailed counts of `PgDatabaseSync` calls broken down by worker operation (`open`, `get`, `all`, `run`, `exec`, etc.).
 */
export function getPgSyncCallStats(): { total: number; byOp: Record<string, number> } {
  return { total: pgSyncCallCount, byOp: { ...pgSyncCallsByOp } }
}

/**
 * Resets the `PgDatabaseSync` synchronous call counters to 0 (for quantitative hot-path audits and tests).
 */
export function resetPgSyncCallCount(): void {
  pgSyncCallCount = 0
  pgSyncCallsByOp = Object.create(null)
}

export function receiveMatchingWorkerPacket<T = Record<string, unknown>>(
  port: MessagePort,
  reqId: number,
): WorkerResponsePacket<T> | null {
  let received = receiveMessageOnPort(port)
  while (received !== undefined) {
    const packet = received.message as WorkerResponsePacket<T> | undefined
    if (packet && packet.reqId === reqId) {
      return packet
    }
    received = receiveMessageOnPort(port)
  }
  return null
}

function callPgWorkerSync<T = Record<string, unknown>>(payload: Record<string, unknown>): T {
  pgSyncCallCount += 1
  const opKey = typeof payload.op === 'string' && payload.op ? payload.op : 'unknown'
  pgSyncCallsByOp[opKey] = (pgSyncCallsByOp[opKey] ?? 0) + 1
  const bridge = getOrCreateBridge()
  const reqId = bridge.nextReqId++

  // Drain any stray queued packets before issuing request
  while (receiveMessageOnPort(bridge.port) !== undefined) {
    /* drain */
  }

  Atomics.store(bridge.signal, 0, 0)
  Atomics.store(bridge.signal, 1, 0)
  bridge.port.postMessage({ ...payload, reqId })

  const deadline = Date.now() + PG_SYNC_TIMEOUT_MS
  let packet: WorkerResponsePacket<T> | null = null
  while (!packet) {
    packet = receiveMatchingWorkerPacket<T>(bridge.port, reqId)
    if (packet) break

    const state = Atomics.load(bridge.signal, 0)
    if (state === -1 || bridge.exited) {
      throw bridge.exitError ?? new Error('pg-sync-worker terminated unexpectedly')
    }
    if (state === 1) {
      const signaledReqId = Atomics.load(bridge.signal, 1)
      if (signaledReqId === reqId) {
        let spins = 0
        while (!packet && spins < 10_000) {
          spins += 1
          packet = receiveMatchingWorkerPacket<T>(bridge.port, reqId)
        }
        if (packet) break
        throw new Error('pg-sync-worker signaled completion without a response packet')
      }
      // Late signal from an earlier timed-out request: discard any queued stale packets and keep waiting for reqId.
      packet = receiveMatchingWorkerPacket<T>(bridge.port, reqId)
      if (packet) break
      Atomics.compareExchange(bridge.signal, 0, 1, 0)
      continue
    }

    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new Error(`PostgreSQL synchronous query timed out after ${PG_SYNC_TIMEOUT_MS}ms`)
    }
    Atomics.wait(bridge.signal, 0, 0, Math.min(remaining, 1_000))
  }

  if (!packet.ok) {
    const err = new Error(packet.error?.message || 'PostgreSQL query error') as Error & {
      code?: string | number
      detail?: string
      inTx?: boolean
    }
    if (packet.error?.code !== undefined) err.code = packet.error.code
    if (packet.error?.detail !== undefined) err.detail = packet.error.detail
    if (packet.inTx !== undefined) err.inTx = packet.inTx
    throw err
  }
  return packet.data as T
}

function hydrateRowBinaryColumns<T>(row: T): T {
  if (!row || typeof row !== 'object') return row
  const rec = row as Record<string, unknown>
  for (const key of Object.keys(rec)) {
    const val = rec[key]
    if (val instanceof Uint8Array && !Buffer.isBuffer(val)) {
      rec[key] = Buffer.from(val.buffer, val.byteOffset, val.byteLength)
    }
  }
  return row
}

export class PgStatementSync {
  readonly sourceSQL: string

  constructor(
    private readonly db: PgDatabaseSync,
    sql: string,
  ) {
    this.sourceSQL = sql
  }

  get expandedSQL(): string {
    return this.sourceSQL
  }

  setReadBigInts(_enable: boolean): void {
    // No-op compatibility stub for node:sqlite StatementSync
  }

  setAllowBareNamedParameters(_enable: boolean): void {
    // No-op compatibility stub for node:sqlite StatementSync
  }

  run(...params: unknown[]): { changes: number; lastInsertRowid: number } {
    return this.db._runStmt(this.sourceSQL, params)
  }

  get(...params: unknown[]): unknown {
    return this.db._getStmt(this.sourceSQL, params)
  }

  all(...params: unknown[]): unknown[] {
    return this.db._allStmt(this.sourceSQL, params)
  }

  *iterate(...params: unknown[]): IterableIterator<unknown> {
    const rows = this.db._allStmt(this.sourceSQL, params)
    for (const row of rows) {
      yield row
    }
  }
}

/**
 * Synchronous `node:sqlite` `DatabaseSync`-compatible handle backed by PostgreSQL (`pg.Pool`)
 * running in a dedicated `worker_threads` worker synchronized via `SharedArrayBuffer` + `Atomics.wait`.
 */
export class PgDatabaseSync {
  readonly isPostgres = true as const
  readonly dbPath: string
  readonly mainSchema: string
  readonly eventsSchema: string

  private handleId: number
  private openState = true
  private txState = false

  constructor(connectionString: string, dbPath: string) {
    this.dbPath = dbPath
    const res = callPgWorkerSync<{
      handleId: number
      mainSchema: string
      eventsSchema: string
      inTx: boolean
    }>({
      op: 'open',
      connectionString,
      dbPath,
    })
    this.handleId = res.handleId
    this.mainSchema = res.mainSchema
    this.eventsSchema = res.eventsSchema
    this.txState = Boolean(res.inTx)
  }

  get isOpen(): boolean {
    return this.openState
  }

  get isTransaction(): boolean {
    return this.openState && this.txState
  }

  location(): string {
    return this.dbPath
  }

  private assertOpen(): void {
    if (!this.openState) {
      throw new Error(`database is not open: ${this.dbPath}`)
    }
  }

  prepare(sql: string): ReturnType<DatabaseSync['prepare']> {
    this.assertOpen()
    return new PgStatementSync(this, sql) as unknown as ReturnType<DatabaseSync['prepare']>
  }

  exec(sql: string): void {
    this.assertOpen()
    try {
      const res = callPgWorkerSync<{ inTx: boolean }>({
        op: 'exec',
        handleId: this.handleId,
        sql,
      })
      this.txState = Boolean(res.inTx)
    } catch (err) {
      if (err && typeof err === 'object' && 'inTx' in err) {
        this.txState = Boolean((err as { inTx?: boolean }).inTx)
      }
      throw err
    }
  }

  _runStmt(sql: string, params: unknown[]): { changes: number; lastInsertRowid: number } {
    this.assertOpen()
    try {
      const res = callPgWorkerSync<{ changes: number; lastInsertRowid: number; inTx: boolean }>({
        op: 'run',
        handleId: this.handleId,
        sql,
        params,
      })
      this.txState = Boolean(res.inTx)
      return {
        changes: res.changes ?? 0,
        lastInsertRowid: res.lastInsertRowid ?? 0,
      }
    } catch (err) {
      if (err && typeof err === 'object' && 'inTx' in err) {
        this.txState = Boolean((err as { inTx?: boolean }).inTx)
      }
      throw err
    }
  }

  _getStmt(sql: string, params: unknown[]): unknown {
    this.assertOpen()
    try {
      const res = callPgWorkerSync<{ row: Record<string, unknown> | undefined; inTx: boolean }>({
        op: 'get',
        handleId: this.handleId,
        sql,
        params,
      })
      this.txState = Boolean(res.inTx)
      return res.row === undefined ? undefined : hydrateRowBinaryColumns(res.row)
    } catch (err) {
      if (err && typeof err === 'object' && 'inTx' in err) {
        this.txState = Boolean((err as { inTx?: boolean }).inTx)
      }
      throw err
    }
  }

  _allStmt(sql: string, params: unknown[]): unknown[] {
    this.assertOpen()
    try {
      const res = callPgWorkerSync<{ rows: Array<Record<string, unknown>>; inTx: boolean }>({
        op: 'all',
        handleId: this.handleId,
        sql,
        params,
      })
      this.txState = Boolean(res.inTx)
      const rows = res.rows ?? []
      for (let i = 0; i < rows.length; i++) {
        hydrateRowBinaryColumns(rows[i])
      }
      return rows
    } catch (err) {
      if (err && typeof err === 'object' && 'inTx' in err) {
        this.txState = Boolean((err as { inTx?: boolean }).inTx)
      }
      throw err
    }
  }

  close(): void {
    if (!this.openState) return
    this.openState = false
    this.txState = false
    const id = this.handleId
    this.handleId = 0
    try {
      callPgWorkerSync({ op: 'close', handleId: id })
    } catch {
      /* ignore teardown error */
    }
  }
}

export function openPgDatabaseSync(connectionString: string, dbPath: string): DatabaseSync {
  return new PgDatabaseSync(connectionString, dbPath) as unknown as DatabaseSync
}

export function pgSchemaExistsSync(connectionString: string, schemaName: string): boolean {
  const res = callPgWorkerSync<{ exists: boolean }>({
    op: 'schemaExists',
    connectionString,
    schemaName,
  })
  return Boolean(res.exists)
}

export function pgDropWorkspaceSchemasSync(connectionString: string, schemas: readonly string[]): boolean {
  const res = callPgWorkerSync<{ dropped: boolean }>({
    op: 'dropSchemas',
    connectionString,
    schemas: [...schemas],
  })
  return Boolean(res.dropped)
}
