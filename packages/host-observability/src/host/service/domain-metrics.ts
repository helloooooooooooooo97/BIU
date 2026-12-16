import { BoundedMap } from '@biu/web-client/cache'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { OutboundFetchInput, RequestTraceContext, SqlMetricEvent } from '@biu/host-runtime/ports'
import { RingBuffer, computePercentile, round2 } from '../metrics-registry.ts'
import type { OutboundTracker } from '../outbound-tracker.ts'
import type { SqlProfiler } from '../sql-profiler.ts'
import type { TenantHotspotTracker } from '../tenant-hotspot.ts'
import type { TraceStore } from '../trace-store.ts'
import {
  MAX_LABEL_LEN,
  MAX_PROM_HTTP_ROUTES,
  MAX_ROUTE_PATTERN_LEN,
  MAX_TRACKED_ROUTES,
  OVERFLOW_LABEL,
  boundHttpMethod,
  boundPromLabel,
  boundSqlOp,
  boundedTrim,
  type RouteAccumulator,
} from './constants.ts'
import type { ObsPromInstruments } from './prom-instruments.ts'

export interface DomainMetricsDeps {
  instruments: ObsPromInstruments
  sqlProfiler: SqlProfiler
  traceStore: TraceStore
  outboundTracker: OutboundTracker
  tenantHotspots: TenantHotspotTracker
  getActiveTrace: () => RequestTraceContext | undefined
}

export class DomainMetricsTracker {
  readonly httpRoutes = new BoundedMap<string, RouteAccumulator>(MAX_TRACKED_ROUTES)
  readonly trackedPromHttpRoutes = new Set<string>()
  readonly httpDurations = new RingBuffer<number>(512)
  readonly llmTtftSamples = new RingBuffer<number>(256)
  readonly subprocessQueueWaitSamples = new RingBuffer<number>(256)
  private readonly trackedLlmProviders = new Set<string>()

  httpTotalRequests = 0
  httpError4xx = 0
  httpError5xx = 0
  wsBroadcastFrames = 0
  wsDroppedFrames = 0
  wsKickedSlowClients = 0
  wsLastSweepMs = 0
  llmRequests = 0
  llmErrors = 0
  llmTimeouts = 0
  webTimeouts = 0
  mcpCalls = 0
  mcpErrors = 0

  constructor(private readonly deps: DomainMetricsDeps) {}

  getHttpRuntimeStats(): { totalRequests: number; p95Ms: number } {
    return {
      totalRequests: this.httpTotalRequests,
      p95Ms: computePercentile(this.httpDurations.toArray(), 0.95),
    }
  }

  getHttpRoutesCacheStats(): { size: number; maxSize: number } {
    return { size: this.httpRoutes.size, maxSize: this.httpRoutes.maxSize }
  }

  getPromHttpRoutesCacheStats(): { size: number; maxSize: number } {
    return { size: this.trackedPromHttpRoutes.size, maxSize: MAX_PROM_HTTP_ROUTES }
  }

  handleSqliteEvent(ev: SqlMetricEvent): void {
    const trace = this.deps.getActiveTrace()
    const route = trace ? `${trace.method} ${trace.pattern}` : ''
    const outcome = this.deps.sqlProfiler.record(ev, route)
    const promOp = boundSqlOp(ev.op)

    this.deps.instruments.sqlQueriesCounter.inc({ op: promOp, status: ev.errorCode ? 'error' : 'ok' })
    this.deps.instruments.sqlDurationHistogram.observe({ op: promOp }, outcome.durationMs)
    if (outcome.isBusy) this.deps.instruments.sqlBusyCounter.inc()
    if (trace) {
      this.deps.traceStore.recordSql(outcome.fingerprint, outcome.durationMs, {
        op: promOp,
        ...(ev.rows !== undefined ? { rows: ev.rows } : {}),
        ...(ev.errorCode !== undefined ? { errorCode: ev.errorCode } : {}),
      })
    }
    const wsId = trace?.workspaceId || currentRequestWorkspaceId()
    if (wsId) this.deps.tenantHotspots.recordSql(wsId, outcome.durationMs)
  }

  recordOutboundFetch(entry: OutboundFetchInput): void {
    const call = this.deps.outboundTracker.record(entry)
    const promMethod = boundHttpMethod(call.method)
    const statusClass = call.error
      ? 'error'
      : call.status > 0
        ? `${Math.floor(call.status / 100)}xx`
        : 'error'
    this.deps.instruments.outboundRequestsCounter.inc({ method: promMethod, status: statusClass })
    this.deps.instruments.outboundDurationHistogram.observe({ method: promMethod }, call.durationMs)
    if (this.deps.getActiveTrace()) this.deps.traceStore.recordOutbound(call)
  }

  recordHttpFinish(info: {
    method: string
    pattern: string
    status: number
    totalMs: number
    workspaceId?: string
  }): void {
    const method = boundHttpMethod(info.method)
    const pattern = boundedTrim(info.pattern || '/', MAX_ROUTE_PATTERN_LEN) || '/'
    const status = Number.isFinite(info.status) ? info.status : 200
    const totalMs = Number.isFinite(info.totalMs) && info.totalMs >= 0 ? info.totalMs : 0
    const statusClass = `${Math.floor(status / 100)}xx`

    this.httpTotalRequests += 1
    if (status >= 400 && status < 500) this.httpError4xx += 1
    if (status >= 500) this.httpError5xx += 1
    this.httpDurations.push(totalMs)

    const routeKey = `${method} ${pattern}`
    let acc = this.httpRoutes.get(routeKey)
    if (!acc) {
      acc = {
        method,
        pattern,
        count: 0,
        errors: 0,
        errors4xx: 0,
        errors5xx: 0,
        maxMs: 0,
        durations: new RingBuffer<number>(128),
      }
      this.httpRoutes.set(routeKey, acc)
    }
    acc.count += 1
    if (status >= 400 && status < 500) acc.errors4xx += 1
    if (status >= 500) acc.errors5xx += 1
    if (status >= 400) acc.errors += 1
    if (totalMs > acc.maxMs) acc.maxMs = totalMs
    acc.durations.push(totalMs)

    let promRoute = pattern
    if (!this.trackedPromHttpRoutes.has(routeKey)) {
      if (this.trackedPromHttpRoutes.size < MAX_PROM_HTTP_ROUTES) {
        this.trackedPromHttpRoutes.add(routeKey)
      } else {
        promRoute = OVERFLOW_LABEL
      }
    }
    this.deps.instruments.httpRequestsCounter.inc({ method, route: promRoute, status: statusClass })
    this.deps.instruments.httpDurationHistogram.observe({ method, route: promRoute }, totalMs)
    this.deps.traceStore.recordHttpFinish({ ...info, method, pattern })

    const wsId = info.workspaceId || this.deps.getActiveTrace()?.workspaceId || currentRequestWorkspaceId()
    if (wsId) this.deps.tenantHotspots.recordHttp(wsId)
  }

  recordWsEvent(event: 'broadcast' | 'drop' | 'kick', count = 1, workspaceId?: string): void {
    const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 1
    if (event === 'broadcast') {
      this.wsBroadcastFrames += n
      const wsId = workspaceId || currentRequestWorkspaceId()
      if (wsId) this.deps.tenantHotspots.recordWsBroadcast(wsId, n)
    } else if (event === 'drop') {
      this.wsDroppedFrames += n
    } else if (event === 'kick') {
      this.wsKickedSlowClients += n
    }
    this.deps.instruments.wsEventsCounter.inc({ event }, n)
  }

  recordWsSweep(ms: number): void {
    if (Number.isFinite(ms) && ms >= 0) this.wsLastSweepMs = ms
  }

  recordLlmMetric(info: {
    ttftMs?: number
    totalMs?: number
    error?: boolean
    timeout?: boolean
    provider?: string
    model?: string
    inputTokens?: number
    outputTokens?: number
  }): void {
    this.llmRequests += 1
    if (info.error) this.llmErrors += 1
    if (info.timeout) this.llmTimeouts += 1
    if (info.ttftMs !== undefined && Number.isFinite(info.ttftMs) && info.ttftMs >= 0) {
      this.llmTtftSamples.push(info.ttftMs)
      this.deps.instruments.llmTtftHistogram.observe(info.ttftMs)
    }
    const outcome = info.timeout ? 'timeout' : info.error ? 'error' : 'ok'
    this.deps.instruments.llmRequestsCounter.inc({ status: outcome })

    const hasInputTokens =
      typeof info.inputTokens === 'number' && Number.isFinite(info.inputTokens) && info.inputTokens > 0
    const hasOutputTokens =
      typeof info.outputTokens === 'number' && Number.isFinite(info.outputTokens) && info.outputTokens > 0
    if (hasInputTokens || hasOutputTokens) {
      const rawProvider = boundedTrim(info.provider || 'unknown', MAX_LABEL_LEN) || 'unknown'
      const promProvider = boundPromLabel(rawProvider, this.trackedLlmProviders)
      if (hasInputTokens) {
        this.deps.instruments.llmTokensCounter.inc({ direction: 'input', provider: promProvider }, Math.floor(info.inputTokens!))
      }
      if (hasOutputTokens) {
        this.deps.instruments.llmTokensCounter.inc({ direction: 'output', provider: promProvider }, Math.floor(info.outputTokens!))
      }
    }

    const trace = this.deps.getActiveTrace()
    if (trace) {
      const durationMs =
        typeof info.totalMs === 'number' && Number.isFinite(info.totalMs) && info.totalMs >= 0
          ? info.totalMs
          : typeof info.ttftMs === 'number' && Number.isFinite(info.ttftMs) && info.ttftMs >= 0
            ? info.ttftMs
            : 0
      const provider = typeof info.provider === 'string' ? boundedTrim(info.provider, 48) : ''
      const model = typeof info.model === 'string' ? boundedTrim(info.model, 96) : ''
      const name = model ? (provider ? `${provider}/${model}` : model) : provider || 'llm.chat'
      const meta: Record<string, string | number | boolean> = {}
      if (provider) meta.provider = provider
      if (model) meta.model = model
      if (typeof info.ttftMs === 'number' && Number.isFinite(info.ttftMs) && info.ttftMs >= 0) {
        meta.ttftMs = round2(info.ttftMs)
      }
      if (typeof info.inputTokens === 'number' && Number.isFinite(info.inputTokens) && info.inputTokens >= 0) {
        meta.inputTokens = Math.floor(info.inputTokens)
      }
      if (typeof info.outputTokens === 'number' && Number.isFinite(info.outputTokens) && info.outputTokens >= 0) {
        meta.outputTokens = Math.floor(info.outputTokens)
      }
      if (info.timeout) meta.timeout = true
      this.deps.traceStore.recordSpan(
        {
          kind: 'llm',
          name,
          startOffsetMs: this.deps.traceStore.computeStartOffsetMs(trace, durationMs),
          durationMs,
          status: info.error || info.timeout ? 'error' : 'ok',
          ...(Object.keys(meta).length > 0 ? { meta } : {}),
        },
        trace,
      )
    }
  }

  recordSubprocessQueueWait(waitMs: number): void {
    if (!Number.isFinite(waitMs) || waitMs < 0) return
    this.subprocessQueueWaitSamples.push(waitMs)
    this.deps.instruments.subprocessWaitHistogram.observe(waitMs)
  }

  recordWebEvent(event: 'timeout'): void {
    if (event === 'timeout') {
      this.webTimeouts += 1
      this.deps.instruments.webTimeoutsCounter.inc()
    }
  }

  recordMcpCall(info: { error?: boolean; toolName?: string; serverName?: string; durationMs?: number }): void {
    this.mcpCalls += 1
    if (info.error) this.mcpErrors += 1
    this.deps.instruments.mcpCallsCounter.inc({ status: info.error ? 'error' : 'ok' })
    const trace = this.deps.getActiveTrace()
    if (trace) {
      const durationMs =
        typeof info.durationMs === 'number' && Number.isFinite(info.durationMs) && info.durationMs >= 0
          ? info.durationMs
          : 0
      const serverName = typeof info.serverName === 'string' ? boundedTrim(info.serverName, 64) : ''
      const toolName = typeof info.toolName === 'string' ? boundedTrim(info.toolName, 96) : ''
      const name = serverName && toolName ? `${serverName}/${toolName}` : toolName || serverName || 'mcp.call'
      const meta: Record<string, string | number | boolean> = {}
      if (serverName) meta.server = serverName
      if (toolName) meta.tool = toolName
      this.deps.traceStore.recordSpan(
        {
          kind: 'mcp',
          name,
          startOffsetMs: this.deps.traceStore.computeStartOffsetMs(trace, durationMs),
          durationMs,
          status: info.error ? 'error' : 'ok',
          ...(Object.keys(meta).length > 0 ? { meta } : {}),
        },
        trace,
      )
    }
  }

  reset(): void {
    this.httpRoutes.clear()
    this.trackedPromHttpRoutes.clear()
    this.httpDurations.clear()
    this.httpTotalRequests = 0
    this.httpError4xx = 0
    this.httpError5xx = 0
    this.wsBroadcastFrames = 0
    this.wsDroppedFrames = 0
    this.wsKickedSlowClients = 0
    this.wsLastSweepMs = 0
    this.llmRequests = 0
    this.llmErrors = 0
    this.llmTimeouts = 0
    this.llmTtftSamples.clear()
    this.subprocessQueueWaitSamples.clear()
    this.webTimeouts = 0
    this.mcpCalls = 0
    this.mcpErrors = 0
    this.trackedLlmProviders.clear()
  }
}
