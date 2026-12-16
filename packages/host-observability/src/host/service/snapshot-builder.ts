import type {
  ClientRouteTraceSample,
  DiagnosticsClientErrorItem,
  DiagnosticsServerLogItem,
  DiagnosticsSnapshot,
  RumDiagnosticsSnapshot,
} from '@biu/host-runtime/ports'
import { computePercentile, computePercentiles, round2 } from '../metrics-registry.ts'
import { computeDiagnosticsInsights } from '../insights.ts'
import type { OutboundTracker } from '../outbound-tracker.ts'
import type { RuntimeProfiler } from '../profiler.ts'
import type { RuntimeCollector } from '../runtime-collector.ts'
import type { SqlProfiler } from '../sql-profiler.ts'
import type { TenantHotspotTracker } from '../tenant-hotspot.ts'
import type { TraceStore } from '../trace-store.ts'
import type { RouteAccumulator } from './constants.ts'
import type { GaugeAndCacheRegistry } from './gauge-registry.ts'
import { evaluateHealth } from './health-evaluator.ts'

export interface DiagnosticsBuilderInput {
  window: '5m' | '15m' | '60m'
  now: number
  runtimeCollector: RuntimeCollector
  sqlProfiler: SqlProfiler
  traceStore: TraceStore
  outboundTracker: OutboundTracker
  tenantHotspots: TenantHotspotTracker
  profiler: RuntimeProfiler
  gaugeRegistry: GaugeAndCacheRegistry
  httpRoutes: Iterable<RouteAccumulator>
  httpDurations: number[]
  httpTotalRequests: number
  httpError4xx: number
  httpError5xx: number
  wsBroadcastFrames: number
  wsDroppedFrames: number
  wsKickedSlowClients: number
  wsLastSweepMs: number
  llmRequests: number
  llmErrors: number
  llmTimeouts: number
  llmTtftSamples: number[]
  subprocessQueueWaitSamples: number[]
  webTimeouts: number
  mcpCalls: number
  mcpErrors: number
  rum: RumDiagnosticsSnapshot
  routeTraces: ClientRouteTraceSample[]
  recentLogs: DiagnosticsServerLogItem[]
  clientErrors: DiagnosticsClientErrorItem[]
}

export function buildDiagnosticsSnapshot(
  input: DiagnosticsBuilderInput,
): DiagnosticsSnapshot & { rum: RumDiagnosticsSnapshot } {
  const {
    window,
    now,
    runtimeCollector,
    sqlProfiler,
    traceStore,
    outboundTracker,
    tenantHotspots,
    profiler,
    gaugeRegistry,
    httpRoutes,
    httpDurations,
    httpTotalRequests,
    httpError4xx,
    httpError5xx,
    wsBroadcastFrames,
    wsDroppedFrames,
    wsKickedSlowClients,
    wsLastSweepMs,
    llmRequests,
    llmErrors,
    llmTimeouts,
    llmTtftSamples,
    subprocessQueueWaitSamples,
    webTimeouts,
    mcpCalls,
    mcpErrors,
    rum,
    routeTraces,
    recentLogs,
    clientErrors,
  } = input

  const gauges = gaugeRegistry.collectAllGauges()
  const runtime = runtimeCollector.getRuntimeSnapshot()
  const sqlite = sqlProfiler.getSnapshot()
  const caches = gaugeRegistry.collectCacheStats()

  const httpPerc = computePercentiles(httpDurations)
  const routes = [...httpRoutes]
    .map((acc) => {
      const p = computePercentiles(acc.durations.toArray())
      return {
        method: acc.method,
        pattern: acc.pattern,
        count: acc.count,
        errors: acc.errors,
        errors4xx: acc.errors4xx,
        errors5xx: acc.errors5xx,
        p50Ms: round2(p.p50),
        p95Ms: round2(p.p95),
        p99Ms: round2(p.p99),
        maxMs: round2(acc.maxMs),
      }
    })
    .sort((a, b) => b.p95Ms - a.p95Ms || b.count - a.count)
    .slice(0, 50)

  const oldestInFlightMs = traceStore.getOldestInFlightMs(now)
  const stuckInFlightCount = traceStore.getStuckInFlightCount(30_000, now)
  const sseConnections = gaugeRegistry.readGaugeValue(['sse.active', 'http.sseActive', 'ws.sseConnections'], 0, gauges)

  const http: DiagnosticsSnapshot['http'] = {
    totalRequests: httpTotalRequests,
    inFlight: traceStore.getInFlightCount(),
    ...(oldestInFlightMs > 0 ? { oldestInFlightMs } : {}),
    ...(stuckInFlightCount > 0 ? { stuckInFlightCount } : {}),
    ...(sseConnections > 0 ? { sseConnections } : {}),
    error4xx: httpError4xx,
    error5xx: httpError5xx,
    p50Ms: round2(httpPerc.p50),
    p95Ms: round2(httpPerc.p95),
    p99Ms: round2(httpPerc.p99),
    routes,
  }

  const customConnections = gaugeRegistry.readGaugeValue(['ws.customConnections'], -1, gauges)
  const pendingChunkBuffers = gaugeRegistry.readGaugeValue(['ws.pendingChunkBuffers'], -1, gauges)
  const seqRingFrames = gaugeRegistry.readGaugeValue(['ws.seqRingFrames'], -1, gauges)
  const ws: DiagnosticsSnapshot['ws'] = {
    connections: gaugeRegistry.readGaugeValue(['ws.connections', 'ws_connections'], 0, gauges),
    broadcastFrames: wsBroadcastFrames,
    droppedFrames: wsDroppedFrames,
    kickedSlowClients: wsKickedSlowClients,
    maxBufferedBytes: gaugeRegistry.readGaugeValue(['ws.maxBufferedBytes', 'ws.max_buffered_bytes'], 0, gauges),
    lastSweepMs: round2(wsLastSweepMs),
    ...(customConnections >= 0 ? { customConnections } : {}),
    ...(pendingChunkBuffers >= 0 ? { pendingChunkBuffers } : {}),
    ...(seqRingFrames >= 0 ? { seqRingFrames } : {}),
  }

  const llmInFlight = gaugeRegistry.readGaugeValue(['llm.inFlight', 'llmInFlight'], -1, gauges)
  const mcpInFlightConnects = gaugeRegistry.readGaugeValue(['mcp.inFlightConnects'], -1, gauges)
  const mcpInFlightCalls = gaugeRegistry.readGaugeValue(['mcp.inFlightCalls'], -1, gauges)
  const lspActive = gaugeRegistry.readGaugeValue(['lsp.activeProcesses'], -1, gauges)
  const lspSessions = gaugeRegistry.readGaugeValue(['lsp.sessions'], -1, gauges)
  const lspPendingRpc = gaugeRegistry.readGaugeValue(['lsp.pendingRpc'], -1, gauges)
  const approvalsPending = gaugeRegistry.readGaugeValue(['approvals.pending'], -1, gauges)

  const agentAndRuntime: DiagnosticsSnapshot['agentAndRuntime'] = {
    activeAgents: gaugeRegistry.readGaugeValue(['agents.activeAgents', 'agents.active', 'agent.activeAgents', 'activeAgents'], 0, gauges),
    activeSubagents: gaugeRegistry.readGaugeValue(['agents.activeSubagents', 'subagents.active', 'activeSubagents'], 0, gauges),
    queuedInbox: gaugeRegistry.readGaugeValue(['agents.queuedInbox', 'inbox.queued', 'queuedInbox'], 0, gauges),
    sessionCacheEntries: gaugeRegistry.readGaugeValue(['sessions.cacheEntries', 'session-store.entries', 'sessions.entries', 'sessionCacheEntries'], 0, gauges),
    sessionCacheBytes: gaugeRegistry.readGaugeValue(['sessions.cacheBytes', 'session-store.bytes', 'sessions.bytes', 'sessionCacheBytes'], 0, gauges),
    llm: {
      requests: llmRequests,
      errors: llmErrors,
      timeouts: llmTimeouts,
      ttftP50Ms: round2(computePercentile(llmTtftSamples, 0.5)),
      ttftP95Ms: round2(computePercentile(llmTtftSamples, 0.95)),
      ...(llmInFlight >= 0 ? { inFlight: llmInFlight } : {}),
    },
    subprocess: {
      active: gaugeRegistry.readGaugeValue(['subprocess.active', 'subprocessActive'], 0, gauges),
      limit: gaugeRegistry.readGaugeValue(['subprocess.limit', 'subprocessLimit'], 0, gauges),
      queued: gaugeRegistry.readGaugeValue(['subprocess.queued', 'subprocessQueued'], 0, gauges),
      queueWaitP95Ms: round2(computePercentile(subprocessQueueWaitSamples, 0.95)),
    },
    jobs: {
      active: gaugeRegistry.readGaugeValue(['jobs.active', 'jobsActive'], 0, gauges),
      retained: gaugeRegistry.readGaugeValue(['jobs.retained', 'jobsRetained'], 0, gauges),
    },
    webCurl: {
      active: gaugeRegistry.readGaugeValue(['web.active', 'webCurl.active', 'webActive'], 0, gauges),
      queued: gaugeRegistry.readGaugeValue(['web.queued', 'webCurl.queued', 'webQueued'], 0, gauges),
      timeouts: webTimeouts,
    },
    mcp: {
      connections: gaugeRegistry.readGaugeValue(['mcp.connections', 'mcp.activeConnections', 'mcpConnections'], 0, gauges),
      calls: mcpCalls,
      errors: mcpErrors,
      ...(mcpInFlightConnects >= 0 ? { inFlightConnects: mcpInFlightConnects } : {}),
      ...(mcpInFlightCalls >= 0 ? { inFlightCalls: mcpInFlightCalls } : {}),
    },
    ...(lspActive >= 0 || lspSessions >= 0 || lspPendingRpc >= 0
      ? {
          lsp: {
            activeProcesses: Math.max(0, lspActive),
            sessions: Math.max(0, lspSessions),
            pendingRpc: Math.max(0, lspPendingRpc),
          },
        }
      : {}),
    ...(approvalsPending >= 0 ? { approvals: { pending: approvalsPending } } : {}),
  }

  const outbound = outboundTracker.getSnapshot()
  const timeseries = runtimeCollector.getTimeseries(window, now)
  const slowTraces = traceStore.getSlowTraces()
  const recentTraces = traceStore.getRecentTraces()
  const stallSnapshots = runtimeCollector.getStallSnapshots()
  const { health, healthReasons } = evaluateHealth(runtime, http, ws, sqlite, caches, rum)
  const diagnosticsInsights = computeDiagnosticsInsights({
    runtime,
    timeseries,
    http,
    ws,
    sqlite,
    agentAndRuntime,
    slowTraces,
    stallSnapshots,
    caches,
    outbound,
    rum,
    recentLogs,
    clientErrors,
  })
  const windowMinutes = window === '5m' ? 5 : window === '15m' ? 15 : 60

  return {
    ts: now,
    window,
    health,
    healthReasons,
    runtime,
    timeseries,
    http,
    ws,
    sqlite,
    agentAndRuntime,
    slowTraces,
    recentTraces,
    routeTraces,
    stallSnapshots,
    hotWorkspaces: tenantHotspots.getTopWorkspaces(20, windowMinutes, now),
    caches,
    profiler: {
      cpuProfiling: profiler.isCpuProfiling(),
      heapSpaces: profiler.getHeapSpaces(),
    },
    outbound,
    rum,
    ...(diagnosticsInsights.length > 0 ? { diagnosticsInsights } : {}),
    recentLogs,
    clientErrors,
  }
}
