/**
 * QA Host Launcher for Dual-Engine Parity & Zero-Atomics.wait Audits.
 *
 * Wraps `host/index.ts` identically to production boot while exposing a minimal
 * IPC control channel so E2E tests can reset and read `getPgSyncCallCount()` /
 * `getPgSyncCallStats()` and exact caller stack traces inside the live
 * `cloud-api` / `cloud-worker` process after boot and between workload phases
 * without modifying production HTTP routes or storage code.
 */
import {
  PgDatabaseSync,
  PgStatementSync,
  getPgSyncCallCount,
  getPgSyncCallStats,
  resetPgSyncCallCount,
} from '../../packages/host-storage/src/host/pg-sync-adapter.ts'

interface SyncCallTrace {
  op: string
  sql: string
  caller: string
  count: number
}

const recordedTraces = new Map<string, SyncCallTrace>()

function captureCallerStack(): string {
  const raw = new Error().stack ?? ''
  const lines = raw
    .split('\n')
    .slice(2)
    .map((l) => l.trim())
    .filter((l) => !l.includes('qa-host-launcher.ts') && !l.includes('pg-sync-adapter.ts'))
  return lines.slice(0, 6).join(' <- ')
}

function recordTrace(op: string, sql: string) {
  const caller = captureCallerStack()
  const cleanSql = String(sql ?? '').replace(/\s+/g, ' ').trim().slice(0, 140)
  const key = `${op}|${cleanSql}|${caller}`
  const existing = recordedTraces.get(key)
  if (existing) existing.count += 1
  else recordedTraces.set(key, { op, sql: cleanSql, caller, count: 1 })
}

// Instrument PgStatementSync & PgDatabaseSync prototypes purely inside QA harness
for (const method of ['get', 'all', 'run'] as const) {
  const orig = PgStatementSync.prototype[method] as (...args: unknown[]) => unknown
  ;(PgStatementSync.prototype as unknown as Record<string, unknown>)[method] = function (
    this: { sql?: string },
    ...args: unknown[]
  ) {
    recordTrace(method, String((this as Record<string, unknown>).sql ?? ''))
    return orig.apply(this, args)
  }
}

const origExec = PgDatabaseSync.prototype.exec
PgDatabaseSync.prototype.exec = function (this: PgDatabaseSync, sql: string) {
  recordTrace('exec', sql)
  return origExec.call(this, sql)
}

process.on('message', (raw: unknown) => {
  if (!raw || typeof raw !== 'object') return
  const msg = raw as { type?: unknown; reqId?: unknown }
  if (msg.type === 'biu:qa-pg-sync-reset') {
    resetPgSyncCallCount()
    recordedTraces.clear()
    process.send?.({ type: 'biu:qa-pg-sync-ack', reqId: msg.reqId })
    return
  }

  if (msg.type === 'biu:qa-pg-sync-stats') {
    const stats = getPgSyncCallStats()
    process.send?.({
      type: 'biu:qa-pg-sync-stats-reply',
      reqId: msg.reqId,
      count: getPgSyncCallCount(),
      byOp: stats.byOp,
      traces: Array.from(recordedTraces.values()),
    })
  }
})

await import('../../host/index.ts')

export {}
