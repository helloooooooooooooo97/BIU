import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { BoundedMap } from '@biu/web-client/cache'
import type { DiagnosticsSnapshot, OutboundTraceCall, RequestTraceContext } from '@biu/host-runtime/ports'
import { RingBuffer, round2 } from './metrics-registry.ts'

const MAX_SLOW_TRACES = 200
const MAX_IN_FLIGHT_TRACKED = 10_000
const DEFAULT_STUCK_IN_FLIGHT_MS = 30_000
const DEFAULT_SLOW_REQ_MS = 300
const DEFAULT_N_PLUS_ONE_SQL = 30
const MAX_PATTERN_LEN = 128
const MAX_ID_LEN = 64

export type SlowTraceRecord = DiagnosticsSnapshot['slowTraces'][number]

export function resolveSlowReqMs(): number {
  const parsed = Number(process.env.BIU_OBS_SLOW_REQ_MS)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_SLOW_REQ_MS
}

export function resolveNPlusOneThreshold(): number {
  const parsed = Number(process.env.BIU_OBS_N_PLUS_ONE_SQL)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_N_PLUS_ONE_SQL
}

interface InFlightRequest {
  traceId: string
  method: string
  pattern: string
  startedAt: number
}

export class TraceStore {
  private readonly als = new AsyncLocalStorage<RequestTraceContext>()
  private readonly slowTraces = new RingBuffer<SlowTraceRecord>(MAX_SLOW_TRACES)
  private readonly traceById = new BoundedMap<string, SlowTraceRecord>(MAX_SLOW_TRACES)
  private readonly inFlight = new Map<number, InFlightRequest>()
  private readonly traceCleanup = new WeakMap<RequestTraceContext, () => void>()
  private nextInFlightId = 1
  private activeInFlightTotal = 0
  private readonly slowReqOverride?: number
  private readonly nPlusOneOverride?: number

  constructor(opts?: { slowReqMs?: number; nPlusOneSql?: number }) {
    this.slowReqOverride = opts?.slowReqMs
    this.nPlusOneOverride = opts?.nPlusOneSql
  }

  slowReqMs(): number {
    return this.slowReqOverride ?? resolveSlowReqMs()
  }

  nPlusOneThreshold(): number {
    return this.nPlusOneOverride ?? resolveNPlusOneThreshold()
  }

  runWithTrace<T>(
    meta: { method: string; pattern: string; workspaceId?: string; traceId?: string },
    fn: () => Promise<T> | T,
  ): Promise<T> | T {
    const rawTraceId = typeof meta.traceId === 'string' ? meta.traceId.trim().slice(0, MAX_ID_LEN) : ''
    const traceId = rawTraceId || randomBytes(8).toString('hex')
    const method = String(meta.method || 'GET').trim().slice(0, 16) || 'GET'
    const pattern = String(meta.pattern || '/').slice(0, MAX_PATTERN_LEN) || '/'
    const workspaceId = typeof meta.workspaceId === 'string' ? meta.workspaceId.trim().slice(0, MAX_ID_LEN) : ''
    const trace: RequestTraceContext = {
      traceId,
      startedAt: Date.now(),
      method,
      pattern,
      workspaceId,
      authMs: 0,
      sqlMs: 0,
      sqlCount: 0,
      compressMs: 0,
      topSql: [],
      outboundMs: 0,
      outboundCount: 0,
      topOutbound: [],
    }
    const inFlightId = this.nextInFlightId++
    this.activeInFlightTotal += 1
    const trackedInMap = this.inFlight.size < MAX_IN_FLIGHT_TRACKED
    if (trackedInMap) {
      this.inFlight.set(inFlightId, {
        traceId,
        method: trace.method,
        pattern: trace.pattern,
        startedAt: trace.startedAt,
      })
    }

    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      this.traceCleanup.delete(trace)
      if (this.activeInFlightTotal > 0) this.activeInFlightTotal -= 1
      if (trackedInMap) this.inFlight.delete(inFlightId)
    }
    this.traceCleanup.set(trace, cleanup)

    let isAsync = false
    try {
      const result = this.als.run(trace, fn)
      if (result && typeof (result as PromiseLike<T>).then === 'function') {
        isAsync = true
        return (result as Promise<T>).finally(cleanup)
      }
      return result
    } finally {
      if (!isAsync) {
        cleanup()
      }
    }
  }

  /**
   * Release a request from in-flight tracking once response headers commit it
   * as a long-lived SSE stream (already tracked via `sseConnections`).
   */
  markTraceStreaming(explicitTrace?: RequestTraceContext): void {
    const trace = explicitTrace ?? this.als.getStore()
    if (!trace) return
    this.traceCleanup.get(trace)?.()
  }

  currentTrace(): RequestTraceContext | undefined {
    return this.als.getStore()
  }

  recordAuthMs(ms: number): void {
    const trace = this.als.getStore()
    if (trace && Number.isFinite(ms) && ms >= 0) {
      trace.authMs += ms
    }
  }

  recordCompressMs(ms: number): void {
    const trace = this.als.getStore()
    if (trace && Number.isFinite(ms) && ms >= 0) {
      trace.compressMs += ms
    }
  }

  setTraceWorkspace(workspaceId: string): void {
    const trace = this.als.getStore()
    if (trace && workspaceId) {
      trace.workspaceId = workspaceId
    }
  }

  recordSql(fingerprint: string, durationMs: number): void {
    const trace = this.als.getStore()
    if (!trace) return
    trace.sqlCount += 1
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      trace.sqlMs += durationMs
    }
    const top = trace.topSql
    if (top.length < 3 || durationMs > top[top.length - 1]!.durationMs) {
      top.push({ fingerprint, durationMs })
      top.sort((a, b) => b.durationMs - a.durationMs)
      if (top.length > 3) top.length = 3
    }
  }

  recordOutbound(call: OutboundTraceCall): void {
    const trace = this.als.getStore()
    if (!trace) return
    const durationMs = Number.isFinite(call.durationMs) && call.durationMs >= 0 ? call.durationMs : 0
    trace.outboundCount = (trace.outboundCount ?? 0) + 1
    trace.outboundMs = (trace.outboundMs ?? 0) + durationMs
    if (!trace.topOutbound) trace.topOutbound = []
    const top = trace.topOutbound
    if (top.length < 3 || durationMs > top[top.length - 1]!.durationMs) {
      top.push({
        method: call.method,
        target: call.target,
        status: call.status,
        durationMs: round2(durationMs),
        ...(call.error ? { error: call.error } : {}),
      })
      top.sort((a, b) => b.durationMs - a.durationMs)
      if (top.length > 3) top.length = 3
    }
  }

  recordHttpFinish(info: {
    method: string
    pattern: string
    status: number
    totalMs: number
    workspaceId?: string
  }): SlowTraceRecord | null {
    const trace = this.als.getStore()
    const sqlCount = trace?.sqlCount ?? 0
    const nPlusOne = sqlCount > this.nPlusOneThreshold()
    const shouldCapture = info.totalMs > this.slowReqMs() || nPlusOne || info.status >= 500
    if (!shouldCapture) return null

    const traceId = trace?.traceId || randomBytes(8).toString('hex')
    const outboundCount = trace?.outboundCount ?? 0
    const record: SlowTraceRecord = {
      traceId,
      ts: Date.now(),
      method: info.method || trace?.method || 'GET',
      pattern: info.pattern || trace?.pattern || '',
      status: info.status,
      workspaceId: info.workspaceId || trace?.workspaceId || '',
      totalMs: round2(info.totalMs),
      authMs: round2(trace?.authMs ?? 0),
      sqlMs: round2(trace?.sqlMs ?? 0),
      sqlCount,
      compressMs: round2(trace?.compressMs ?? 0),
      nPlusOne,
      topSql: (trace?.topSql ?? []).map((item) => ({
        fingerprint: item.fingerprint,
        durationMs: round2(item.durationMs),
      })),
      ...(outboundCount > 0
        ? {
            outboundMs: round2(trace?.outboundMs ?? 0),
            outboundCount,
            topOutbound: (trace?.topOutbound ?? []).map((item) => ({
              method: item.method,
              target: item.target,
              status: item.status,
              durationMs: round2(item.durationMs),
              ...(item.error ? { error: item.error } : {}),
            })),
          }
        : {}),
    }

    this.slowTraces.push(record)
    this.traceById.set(traceId, record)
    return record
  }

  getSlowTraces(): SlowTraceRecord[] {
    return this.slowTraces.toArrayReverse()
  }

  getTraceById(traceId: string): SlowTraceRecord | undefined {
    if (!traceId) return undefined
    return this.traceById.get(traceId)
  }

  getInFlightCount(): number {
    return this.activeInFlightTotal
  }

  getOldestInFlightMs(now = Date.now()): number {
    if (this.inFlight.size === 0) return 0
    let oldest = now
    for (const item of this.inFlight.values()) {
      if (item.startedAt < oldest) oldest = item.startedAt
    }
    return Math.max(0, round2(now - oldest))
  }

  getStuckInFlightCount(thresholdMs = DEFAULT_STUCK_IN_FLIGHT_MS, now = Date.now()): number {
    if (this.inFlight.size === 0) return 0
    const cutoff = now - thresholdMs
    let stuck = 0
    for (const item of this.inFlight.values()) {
      if (item.startedAt <= cutoff) stuck += 1
    }
    return stuck
  }

  getInFlightRoutes(limit = 10): string[] {
    const counts = new Map<string, number>()
    for (const item of this.inFlight.values()) {
      const label = `${item.method} ${item.pattern}`
      counts.set(label, (counts.get(label) ?? 0) + 1)
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([route, n]) => (n > 1 ? `${route} (x${n})` : route))
  }

  getCacheStats(): { size: number; maxSize: number } {
    return { size: this.traceById.size, maxSize: this.traceById.maxSize }
  }

  reset(): void {
    this.slowTraces.clear()
    this.traceById.clear()
  }
}
