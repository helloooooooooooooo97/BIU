import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { BoundedMap } from '@biu/web-client/cache'
import type {
  DiagnosticsSnapshot,
  OutboundTraceCall,
  RequestTraceContext,
  TraceKind,
  TraceSpanRecord,
} from '@biu/host-runtime/ports'
import { RingBuffer, round2 } from './metrics-registry.ts'

const MAX_SLOW_TRACES = 200
const MAX_RECENT_TRACES = 200
const MAX_TRACE_BY_ID = 400
const MAX_PARENT_TRACE_GROUPS = 256
const MAX_CHILDREN_PER_PARENT = 64
const MAX_SPANS_PER_TRACE = 64
const MAX_SPAN_META_KEYS = 16
const MAX_SPAN_META_STR_LEN = 160
const MAX_SPAN_NAME_LEN = 240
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

export function sanitizeTraceIdentifier(raw: unknown, maxLen = MAX_ID_LEN): string {
  if (typeof raw !== 'string') return ''
  return raw
    .trim()
    .replace(/[^A-Za-z0-9._:-]/g, '')
    .slice(0, maxLen)
}

export function sanitizeClientRoutePattern(raw: unknown, maxLen = MAX_PATTERN_LEN): string {
  if (typeof raw !== 'string') return ''
  const withoutQuery = raw.slice(0, maxLen * 3).split('?')[0]?.split('#')[0] ?? ''
  return withoutQuery
    .replace(/[\x00-\x20\x7f<>'"\\]/g, '')
    .trim()
    .slice(0, maxLen)
}

export function isSelfNoiseTracePattern(pattern: string | undefined): boolean {
  if (!pattern) return false
  const clean = pattern.trim()
  return clean === '/metrics' || clean === '/api/ops' || clean.startsWith('/api/ops/')
}

function sanitizeSpanMeta(
  raw: Record<string, string | number | boolean> | undefined,
): Record<string, string | number | boolean> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Record<string, string | number | boolean> = {}
  let count = 0
  for (const [k, v] of Object.entries(raw)) {
    if (count >= MAX_SPAN_META_KEYS) break
    const key = String(k).trim().slice(0, 48)
    if (!key) continue
    if (typeof v === 'string') {
      out[key] = v.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, MAX_SPAN_META_STR_LEN)
      count += 1
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[key] = round2(v)
      count += 1
    } else if (typeof v === 'boolean') {
      out[key] = v
      count += 1
    }
  }
  return count > 0 ? out : undefined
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
  private readonly recentTraces = new RingBuffer<SlowTraceRecord>(MAX_RECENT_TRACES)
  private readonly traceById = new BoundedMap<string, SlowTraceRecord>(MAX_TRACE_BY_ID)
  private readonly tracesByParentId = new BoundedMap<string, SlowTraceRecord[]>(MAX_PARENT_TRACE_GROUPS)
  private readonly inFlight = new Map<number, InFlightRequest>()
  private readonly traceCleanup = new WeakMap<RequestTraceContext, () => void>()
  private readonly traceStartedPerf = new WeakMap<RequestTraceContext, number>()
  private readonly recordedTraces = new WeakSet<RequestTraceContext>()
  private nextInFlightId = 1
  private nextSpanSeq = 0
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
    meta: {
      method: string
      pattern: string
      workspaceId?: string
      traceId?: string
      parentTraceId?: string
      clientRoute?: string
      kind?: TraceKind
    },
    fn: () => Promise<T> | T,
  ): Promise<T> | T {
    const rawTraceId = sanitizeTraceIdentifier(meta.traceId)
    const traceId = rawTraceId || randomBytes(8).toString('hex')
    const method = String(meta.method || 'GET').trim().slice(0, 16) || 'GET'
    const pattern = String(meta.pattern || '/').slice(0, MAX_PATTERN_LEN) || '/'
    const workspaceId = typeof meta.workspaceId === 'string' ? meta.workspaceId.trim().slice(0, MAX_ID_LEN) : ''
    const parentTraceId = sanitizeTraceIdentifier(meta.parentTraceId) || undefined
    const clientRoute = sanitizeClientRoutePattern(meta.clientRoute) || undefined
    const kind: TraceKind =
      meta.kind === 'agent' || meta.kind === 'ws' || meta.kind === 'task' ? meta.kind : 'http'
    const startedAt = Date.now()
    const startedPerf = performance.now()
    const trace: RequestTraceContext = {
      traceId,
      startedAt,
      method,
      pattern,
      workspaceId,
      ...(parentTraceId ? { parentTraceId } : {}),
      ...(clientRoute ? { clientRoute } : {}),
      kind,
      authMs: 0,
      sqlMs: 0,
      sqlCount: 0,
      compressMs: 0,
      topSql: [],
      outboundMs: 0,
      outboundCount: 0,
      topOutbound: [],
      spans: [],
      spanCount: 0,
    }
    this.traceStartedPerf.set(trace, startedPerf)

    const trackHttpInFlight = kind === 'http'
    let inFlightId = 0
    let trackedInMap = false
    if (trackHttpInFlight) {
      inFlightId = this.nextInFlightId++
      this.activeInFlightTotal += 1
      trackedInMap = this.inFlight.size < MAX_IN_FLIGHT_TRACKED
      if (trackedInMap) {
        this.inFlight.set(inFlightId, {
          traceId,
          method: trace.method,
          pattern: trace.pattern,
          startedAt: trace.startedAt,
        })
      }
    }

    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      this.traceCleanup.delete(trace)
      if (trackHttpInFlight) {
        if (this.activeInFlightTotal > 0) this.activeInFlightTotal -= 1
        if (trackedInMap) this.inFlight.delete(inFlightId)
      }
    }
    this.traceCleanup.set(trace, cleanup)

    const finalizeNonHttpIfNeeded = (status: number) => {
      if (kind === 'http' || this.recordedTraces.has(trace)) return
      const elapsed = Math.max(0, performance.now() - startedPerf)
      this.storeFinishedTrace(
        trace,
        {
          method: trace.method,
          pattern: trace.pattern,
          status,
          totalMs: elapsed,
          workspaceId: trace.workspaceId,
        },
        false,
      )
    }

    let isAsync = false
    try {
      const result = this.als.run(trace, fn)
      if (result && typeof (result as PromiseLike<T>).then === 'function') {
        isAsync = true
        return (result as Promise<T>).then(
          (val) => {
            finalizeNonHttpIfNeeded(200)
            cleanup()
            return val
          },
          (err) => {
            const isCancelled = /cancelled|AbortError|aborted/i.test(String(err))
            finalizeNonHttpIfNeeded(isCancelled ? 499 : 500)
            cleanup()
            throw err
          },
        )
      }
      finalizeNonHttpIfNeeded(200)
      return result
    } catch (err) {
      if (!isAsync) {
        const isCancelled = /cancelled|AbortError|aborted/i.test(String(err))
        finalizeNonHttpIfNeeded(isCancelled ? 499 : 500)
      }
      throw err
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

  computeStartOffsetMs(trace: RequestTraceContext, durationMs: number): number {
    const safeDur = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0
    const startedPerf = this.traceStartedPerf.get(trace)
    const wallElapsed = Date.now() - trace.startedAt
    if (startedPerf !== undefined) {
      const perfElapsed = performance.now() - startedPerf
      if (Math.abs(wallElapsed - perfElapsed) < 50) {
        return round2(Math.max(0, perfElapsed - safeDur))
      }
    }
    return round2(Math.max(0, wallElapsed - safeDur))
  }

  recordSpan(
    span: Omit<TraceSpanRecord, 'spanId'> & { spanId?: string },
    explicitTrace?: RequestTraceContext,
  ): void {
    const trace = explicitTrace ?? this.als.getStore()
    if (!trace || !span || typeof span !== 'object') return
    const durationMs = round2(Number.isFinite(span.durationMs) && span.durationMs >= 0 ? span.durationMs : 0)
    const startOffsetMs = round2(
      Number.isFinite(span.startOffsetMs) && span.startOffsetMs >= 0
        ? span.startOffsetMs
        : this.computeStartOffsetMs(trace, durationMs),
    )
    const spanId =
      sanitizeTraceIdentifier(span.spanId, 32) || `sp-${(++this.nextSpanSeq).toString(36)}`
    const parentSpanId = sanitizeTraceIdentifier(span.parentSpanId, 32) || undefined
    const name =
      String(span.name || span.kind || 'span')
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .trim()
        .slice(0, MAX_SPAN_NAME_LEN) || span.kind
    const status: 'ok' | 'error' = span.status === 'error' ? 'error' : 'ok'
    const meta = sanitizeSpanMeta(span.meta)

    trace.spanCount = (trace.spanCount ?? 0) + 1
    if (!trace.spans) trace.spans = []
    const record: TraceSpanRecord = {
      spanId,
      ...(parentSpanId ? { parentSpanId } : {}),
      kind: span.kind,
      name,
      startOffsetMs,
      durationMs,
      status,
      ...(meta ? { meta } : {}),
    }

    if (trace.spans.length < MAX_SPANS_PER_TRACE) {
      trace.spans.push(record)
      return
    }
    // When at cap, preserve error or slower spans over tiny ok spans
    if (status === 'error' || durationMs > 0) {
      let minIdx = -1
      let minDur = durationMs
      for (let i = 0; i < trace.spans.length; i += 1) {
        const candidate = trace.spans[i]!
        if (candidate.status === 'error') continue
        if (candidate.kind === 'auth' || candidate.kind === 'compress') continue
        if (status === 'error' || candidate.durationMs < minDur) {
          minDur = candidate.durationMs
          minIdx = i
          if (status === 'error' && candidate.durationMs === 0) break
        }
      }
      if (minIdx >= 0) {
        trace.spans[minIdx] = record
      }
    }
  }

  recordAuthMs(ms: number): void {
    const trace = this.als.getStore()
    if (trace && Number.isFinite(ms) && ms >= 0) {
      trace.authMs += ms
      this.recordSpan(
        {
          kind: 'auth',
          name: 'auth',
          startOffsetMs: this.computeStartOffsetMs(trace, ms),
          durationMs: ms,
          status: 'ok',
        },
        trace,
      )
    }
  }

  recordCompressMs(ms: number): void {
    const trace = this.als.getStore()
    if (trace && Number.isFinite(ms) && ms >= 0) {
      trace.compressMs += ms
      this.recordSpan(
        {
          kind: 'compress',
          name: 'compress',
          startOffsetMs: this.computeStartOffsetMs(trace, ms),
          durationMs: ms,
          status: 'ok',
        },
        trace,
      )
    }
  }

  setTraceWorkspace(workspaceId: string): void {
    const trace = this.als.getStore()
    if (trace && workspaceId) {
      trace.workspaceId = workspaceId
    }
  }

  recordSql(
    fingerprint: string,
    durationMs: number,
    meta?: { op?: string; rows?: number; errorCode?: string | number },
  ): void {
    const trace = this.als.getStore()
    if (!trace) return
    const cleanDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0
    trace.sqlCount += 1
    trace.sqlMs += cleanDuration
    const top = trace.topSql
    if (top.length < 3 || cleanDuration > top[top.length - 1]!.durationMs) {
      top.push({ fingerprint, durationMs: cleanDuration })
      top.sort((a, b) => b.durationMs - a.durationMs)
      if (top.length > 3) top.length = 3
    }
    const spanMeta: Record<string, string | number | boolean> = {}
    if (meta?.op) spanMeta.op = meta.op
    if (typeof meta?.rows === 'number' && Number.isFinite(meta.rows)) spanMeta.rows = meta.rows
    if (meta?.errorCode !== undefined) spanMeta.error = String(meta.errorCode)
    this.recordSpan(
      {
        kind: 'sql',
        name: fingerprint || meta?.op || 'sql',
        startOffsetMs: this.computeStartOffsetMs(trace, cleanDuration),
        durationMs: cleanDuration,
        status: meta?.errorCode !== undefined ? 'error' : 'ok',
        ...(Object.keys(spanMeta).length > 0 ? { meta: spanMeta } : {}),
      },
      trace,
    )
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
    this.recordSpan(
      {
        kind: 'outbound',
        name: `${call.method} ${call.target}`,
        startOffsetMs: this.computeStartOffsetMs(trace, durationMs),
        durationMs,
        status: call.error || call.status >= 400 || call.status === 0 ? 'error' : 'ok',
        meta: {
          method: call.method,
          status: call.status,
          ...(call.error ? { error: call.error } : {}),
        },
      },
      trace,
    )
  }

  private indexByParentTraceId(parentTraceId: string, record: SlowTraceRecord): void {
    if (!parentTraceId) return
    let list = this.tracesByParentId.get(parentTraceId)
    if (!list) {
      list = []
      this.tracesByParentId.set(parentTraceId, list)
    } else {
      const existingIdx = list.findIndex((item) => item.traceId === record.traceId)
      if (existingIdx >= 0) {
        list[existingIdx] = record
        return
      }
      if (list.length >= MAX_CHILDREN_PER_PARENT) {
        list.shift()
      }
    }
    list.push(record)
  }

  private storeFinishedTrace(
    trace: RequestTraceContext | undefined,
    info: {
      method: string
      pattern: string
      status: number
      totalMs: number
      workspaceId?: string
    },
    requireSlowForReturn: boolean,
  ): SlowTraceRecord | null {
    if (trace) this.recordedTraces.add(trace)
    const pattern = info.pattern || trace?.pattern || ''
    const isSelfNoise = isSelfNoiseTracePattern(pattern)
    const sqlCount = trace?.sqlCount ?? 0
    const nPlusOne = sqlCount > this.nPlusOneThreshold()
    const shouldCaptureSlow = info.totalMs > this.slowReqMs() || nPlusOne || info.status >= 500

    if (isSelfNoise && (!shouldCaptureSlow || info.status < 500)) {
      return null
    }

    const traceId = trace?.traceId || randomBytes(8).toString('hex')
    const outboundCount = trace?.outboundCount ?? 0
    const spans =
      trace?.spans && trace.spans.length > 0
        ? [...trace.spans].sort((a, b) => a.startOffsetMs - b.startOffsetMs)
        : undefined
    const spanCount = trace?.spanCount && trace.spanCount > 0 ? trace.spanCount : spans?.length

    const record: SlowTraceRecord = {
      traceId,
      ts: Date.now(),
      method: info.method || trace?.method || 'GET',
      pattern,
      status: info.status,
      workspaceId: info.workspaceId || trace?.workspaceId || '',
      ...(trace?.parentTraceId ? { parentTraceId: trace.parentTraceId } : {}),
      ...(trace?.clientRoute ? { clientRoute: trace.clientRoute } : {}),
      kind: trace?.kind ?? 'http',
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
      ...(spans ? { spans, spanCount: spanCount ?? spans.length } : {}),
    }

    if (!isSelfNoise) {
      this.recentTraces.push(record)
      this.traceById.set(traceId, record)
      if (record.parentTraceId) {
        this.indexByParentTraceId(record.parentTraceId, record)
      }
    }

    if (shouldCaptureSlow) {
      this.slowTraces.push(record)
      this.traceById.set(traceId, record)
      return record
    }

    return requireSlowForReturn ? null : record
  }

  recordHttpFinish(info: {
    method: string
    pattern: string
    status: number
    totalMs: number
    workspaceId?: string
  }): SlowTraceRecord | null {
    const trace = this.als.getStore()
    return this.storeFinishedTrace(trace, info, true)
  }

  getSlowTraces(): SlowTraceRecord[] {
    return this.slowTraces.toArrayReverse()
  }

  getRecentTraces(): SlowTraceRecord[] {
    return this.recentTraces.toArrayReverse()
  }

  getTraceById(traceId: string): SlowTraceRecord | undefined {
    if (!traceId) return undefined
    return this.traceById.get(traceId)
  }

  getRelatedTraces(traceId: string, primary?: SlowTraceRecord): SlowTraceRecord[] {
    const cleanId = sanitizeTraceIdentifier(traceId)
    if (!cleanId) return []
    const target = primary ?? this.traceById.get(cleanId)
    const seen = new Set<string>([cleanId])
    if (target?.traceId) seen.add(target.traceId)
    const out: SlowTraceRecord[] = []

    const pushUnique = (item: SlowTraceRecord | undefined) => {
      if (!item || seen.has(item.traceId)) return
      seen.add(item.traceId)
      out.push(item)
    }

    // 1. Direct children where parentTraceId === traceId (e.g. navId -> HTTP traces, or HTTP trace -> agent turns)
    const directChildren = this.tracesByParentId.get(cleanId) ?? []
    for (const child of directChildren) {
      pushUnique(child)
    }

    // 2. Second-hop async children (e.g. navId -> HTTP trace -> async agent:turn trace)
    for (const child of directChildren) {
      const grandChildren = this.tracesByParentId.get(child.traceId)
      if (grandChildren) {
        for (const gc of grandChildren) pushUnique(gc)
      }
    }

    // 3. Siblings & parent trace when looking up a child trace
    if (target?.parentTraceId) {
      pushUnique(this.traceById.get(target.parentTraceId))
      const siblings = this.tracesByParentId.get(target.parentTraceId) ?? []
      for (const sib of siblings) {
        pushUnique(sib)
      }
    }

    out.sort((a, b) => a.ts - b.ts)
    return out.slice(0, 64)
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
    this.recentTraces.clear()
    this.traceById.clear()
    this.tracesByParentId.clear()
  }
}
