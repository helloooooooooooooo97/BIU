import { Service, type Context } from 'cordis'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import {
  getPgPoolStatsSnapshot,
  getSharedSqliteReadPoolStatsSnapshot,
  getSqlObserver,
  setSqlObserver,
} from '@biu/host-storage/sql-observer'
import {
  getSqlDriverPort,
  type ClientRouteTraceSample,
  type DiagnosticsClientErrorItem,
  type DiagnosticsServerLogItem,
  type DiagnosticsSnapshot,
  type ObservabilityPort,
  type OutboundFetchInput,
  type RequestTraceContext,
  type RumDiagnosticsSnapshot,
  type SqlExplainResult,
  type SqlMetricEvent,
  type TraceKind,
  type TraceSpanRecord,
} from '@biu/host-runtime/ports'
import { MetricsRegistry, getSanitizedNameCacheStats } from './metrics-registry.ts'
import { SqlProfiler, getFingerprintCacheStats } from './sql-profiler.ts'
import { TraceStore, type SlowTraceRecord } from './trace-store.ts'
import { RuntimeCollector } from './runtime-collector.ts'
import { TenantHotspotTracker } from './tenant-hotspot.ts'
import { RuntimeProfiler } from './profiler.ts'
import { registerObservabilityRoutes, type HttpRouteRegistrar } from './http-routes.ts'
import { currentObsContext, getActiveObsContexts, runWithObsContext } from './obs-context.ts'
import { OutboundTracker, installFetchInstrumentation } from './outbound-tracker.ts'
import { SqlExplainNotFoundError, executeExplainPlanAsync } from './sql-explain.ts'
import {
  MAX_LABEL_LEN,
  boundPromLabel,
  boundedTrim,
  parseWorkerMetricsPort,
  shouldAutoInstallFetchInstrumentation,
  type ObservabilityServiceOptions,
  type RumSampleInput,
} from './service/constants.ts'
import { createObsPromInstruments, type ObsPromInstruments } from './service/prom-instruments.ts'
import { DomainMetricsTracker } from './service/domain-metrics.ts'
import { EventLogStore } from './service/event-log.ts'
import { GaugeAndCacheRegistry } from './service/gauge-registry.ts'
import { RumTracker } from './service/rum-tracker.ts'
import { buildDynamicPrometheusSamples } from './service/prometheus-collector.ts'
import { buildDiagnosticsSnapshot } from './service/snapshot-builder.ts'
import { startWorkerMetricsServer, type WorkerMetricsServerHandle } from './service/worker-metrics-server.ts'

export { MetricsRegistry, RingBuffer, sanitizePrometheusName } from './metrics-registry.ts'
export { SqlProfiler, normalizeSqlFingerprint, type RecentSqlSummary } from './sql-profiler.ts'
export {
  TraceStore,
  isSelfNoiseTracePattern,
  sanitizeClientRoutePattern,
  sanitizeTraceIdentifier,
  type SlowTraceRecord,
} from './trace-store.ts'
export { RuntimeCollector } from './runtime-collector.ts'
export { TenantHotspotTracker } from './tenant-hotspot.ts'
export { ProfilerBusyError, RuntimeProfiler, clampProfileDurationSec } from './profiler.ts'
export { registerObservabilityRoutes } from './http-routes.ts'
export { currentObsContext, getActiveObsContexts, runWithObsContext } from './obs-context.ts'
export {
  OutboundTracker,
  installFetchInstrumentation,
  sanitizeOutboundTarget,
  traceOutboundFetch,
} from './outbound-tracker.ts'
export { computeDiagnosticsInsights } from './insights.ts'
export {
  MAX_EXPLAIN_SQL_LENGTH,
  SqlExplainNotFoundError,
  SqlExplainValidationError,
  classifyExplainDetail,
  executeExplainPlanAsync,
  parsePostgresExplainPlan,
  prepareReadOnlyExplainSql,
  type PrepareReadOnlyExplainResult,
} from './sql-explain.ts'
export {
  parseWorkerMetricsPort,
  shouldAutoInstallFetchInstrumentation,
  type ObservabilityServiceOptions,
  type RumSampleInput,
} from './service/constants.ts'
export { startWorkerMetricsServer, type WorkerMetricsServerHandle } from './service/worker-metrics-server.ts'

export type {
  ClientRouteFetchItem,
  ClientRouteTraceSample,
  DiagnosticsClientErrorItem,
  DiagnosticsInsight,
  DiagnosticsServerLogItem,
  HotSqlEntry,
  OutboundDiagnosticsSnapshot,
  OutboundFetchInput,
  OutboundTargetSummary,
  OutboundTraceCall,
  RumDiagnosticsSnapshot,
  RumLongTaskSample,
  RumLongTasksSummary,
  RumMarkSummary,
  RumMetricName,
  RumMetricSummary,
  RumRating,
  RumRouteSummary,
  RumSlowFetchSample,
  SqlExplainResult,
  SqlExplainStep,
  TraceKind,
  TraceSpanKind,
  TraceSpanRecord,
} from '@biu/host-runtime/ports'

export class ObservabilityService extends Service implements ObservabilityPort {
  readonly registry = new MetricsRegistry()
  readonly sqlProfiler = new SqlProfiler()
  readonly traceStore = new TraceStore()
  readonly outboundTracker = new OutboundTracker()
  readonly tenantHotspots = new TenantHotspotTracker()
  readonly profiler = new RuntimeProfiler()
  readonly runtimeCollector: RuntimeCollector

  private readonly instruments: ObsPromInstruments
  private readonly domainMetrics: DomainMetricsTracker
  private readonly eventLog: EventLogStore
  private readonly gaugeRegistry = new GaugeAndCacheRegistry()
  private readonly rumTracker: RumTracker
  private readonly trackedProcessWarningNames = new Set<string>()
  private manualWorkspaceAgents: Record<string, number> = {}
  private readonly workspaceAgentProviders = new Set<() => Record<string, number>>()
  private fetchInstrumentationCleanup: (() => void) | null = null
  private readonly finishedTraces = new WeakSet<RequestTraceContext>()

  constructor(ctx: Context, opts?: ObservabilityServiceOptions) {
    super(ctx, 'observability')

    this.instruments = createObsPromInstruments(this.registry)
    this.eventLog = new EventLogStore(this.instruments.serverErrorLogsCounter, this.instruments.clientErrorsCounter)
    this.rumTracker = new RumTracker(this.instruments.rumVitalsHistogram)
    this.domainMetrics = new DomainMetricsTracker({
      instruments: this.instruments,
      sqlProfiler: this.sqlProfiler,
      traceStore: this.traceStore,
      outboundTracker: this.outboundTracker,
      tenantHotspots: this.tenantHotspots,
      getActiveTrace: () => this.activeTrace(),
    })

    this.runtimeCollector = new RuntimeCollector(
      {
        getActiveSql: () => this.sqlProfiler.getStallSql(),
        getInFlight: () => ({ count: this.traceStore.getInFlightCount(), routes: this.traceStore.getInFlightRoutes(10) }),
        getHttpStats: () => this.domainMetrics.getHttpRuntimeStats(),
        getSqlTotalQueries: () => this.sqlProfiler.getTotalQueries(),
        getWsConnections: () => this.gaugeRegistry.readGaugeValue(['ws.connections', 'ws_connections'], 0),
        getActiveAgents: () =>
          this.gaugeRegistry.readGaugeValue(['agents.activeAgents', 'agents.active', 'agent.activeAgents', 'activeAgents'], 0),
        getSubprocessActive: () => this.gaugeRegistry.readGaugeValue(['subprocess.active', 'subprocessActive'], 0),
        getActiveTasks: () => getActiveObsContexts(10),
        getRecentSqlSummary: (windowMs) => this.sqlProfiler.getRecentSqlSummary(windowMs),
      },
      {
        promRegistry: this.registry.promRegistry,
        onProcessEvent: (kind, detail) => {
          if (kind === 'unhandledRejection') {
            this.instruments.processUnhandledRejectionsCounter.inc()
          } else if (kind === 'uncaughtException') {
            this.instruments.processUncaughtExceptionsCounter.inc()
          } else if (kind === 'warning') {
            const rawName = boundedTrim(detail?.name || 'Warning', MAX_LABEL_LEN) || 'Warning'
            const promName = boundPromLabel(rawName, this.trackedProcessWarningNames)
            this.instruments.processWarningsCounter.inc({ name: promName })
          }
        },
      },
    )

    this.registerCoreStats()
    this.registry.registerCollector('runtime-and-gauges', () =>
      buildDynamicPrometheusSamples({
        runtimeCollector: this.runtimeCollector,
        traceStore: this.traceStore,
        sqlProfiler: this.sqlProfiler,
        gaugeRegistry: this.gaugeRegistry,
        httpDurations: this.domainMetrics.httpDurations.toArray(),
        httpTotalRequests: this.domainMetrics.httpTotalRequests,
        httpError4xx: this.domainMetrics.httpError4xx,
        httpError5xx: this.domainMetrics.httpError5xx,
        wsBroadcastFrames: this.domainMetrics.wsBroadcastFrames,
        wsDroppedFrames: this.domainMetrics.wsDroppedFrames,
        wsKickedSlowClients: this.domainMetrics.wsKickedSlowClients,
        wsLastSweepMs: this.domainMetrics.wsLastSweepMs,
        rum: this.rumTracker.getRumSnapshot(),
      }),
    )

    ctx.effect(() => {
      const observer = (ev: SqlMetricEvent) => this.domainMetrics.handleSqliteEvent(ev)
      setSqlObserver(observer)
      this.runtimeCollector.start()
      if (shouldAutoInstallFetchInstrumentation(process.env, opts?.autoInstallFetch)) {
        this.installFetchInstrumentation()
      }
      return () => {
        if (getSqlObserver() === observer) setSqlObserver(null)
        if (this.fetchInstrumentationCleanup) {
          this.fetchInstrumentationCleanup()
          this.fetchInstrumentationCleanup = null
        }
        this.runtimeCollector.stop()
        this.profiler.dispose()
      }
    }, 'observability.lifecycle')
  }

  private registerCoreStats(): void {
    this.registerCacheStat('obs:sql-fingerprints', () => getFingerprintCacheStats())
    this.registerCacheStat('obs:slow-sql', () => this.sqlProfiler.getSlowSqlMapStats())
    this.registerCacheStat('obs:hot-sql', () => this.sqlProfiler.getHotSqlMapStats())
    this.registerCacheStat('obs:traces', () => this.traceStore.getCacheStats())
    this.registerCacheStat('obs:outbound-targets', () => this.outboundTracker.getCacheStats())
    this.registerCacheStat('obs:hot-workspaces', () => this.tenantHotspots.getCacheStats())
    this.registerCacheStat('obs:http-routes', () => this.domainMetrics.getHttpRoutesCacheStats())
    this.registerCacheStat('obs:prom-http-routes', () => this.domainMetrics.getPromHttpRoutesCacheStats())
    this.registerCacheStat('obs:rum-routes', () => this.rumTracker.getRumRoutesCacheStats())
    this.registerCacheStat('obs:rum-marks', () => this.rumTracker.getRumMarksCacheStats())
    this.registerCacheStat('obs:prom-sanitized-names', () => getSanitizedNameCacheStats())
    this.registerGauge('sqliteReadPool', (): Record<string, number> => {
      const stats = getSharedSqliteReadPoolStatsSnapshot()
      return stats ? { threads: stats.threads, completed: stats.completed, queueSize: stats.queueSize } : {}
    })
    this.registerGauge('pgPool', (): Record<string, number> => {
      const stats = getPgPoolStatsSnapshot()
      if (!stats) return {}
      return {
        totalCount: stats.totalCount,
        idleCount: stats.idleCount,
        activeCount: Math.max(0, stats.totalCount - stats.idleCount),
        waitingCount: stats.waitingCount,
        max: stats.max,
      }
    })
  }

  private activeTrace(): RequestTraceContext | undefined {
    const trace = this.traceStore.currentTrace()
    return trace && !this.finishedTraces.has(trace) ? trace : undefined
  }

  private handleSqliteEvent(ev: SqlMetricEvent): void {
    this.domainMetrics.handleSqliteEvent(ev)
  }

  runWithTrace<T>(
    meta: { method: string; pattern: string; workspaceId?: string; traceId?: string; parentTraceId?: string; clientRoute?: string; kind?: TraceKind },
    fn: () => Promise<T> | T,
  ): Promise<T> | T {
    let trace: RequestTraceContext | undefined
    let isAsync = false
    try {
      const result = this.traceStore.runWithTrace(meta, () => {
        trace = this.traceStore.currentTrace()
        return fn()
      })
      if (result && typeof (result as PromiseLike<T>).then === 'function') {
        isAsync = true
        return (result as Promise<T>).finally(() => { if (trace) this.finishedTraces.add(trace) })
      }
      return result
    } finally {
      if (!isAsync && trace) this.finishedTraces.add(trace)
    }
  }

  currentTrace(): RequestTraceContext | undefined { return this.activeTrace() }
  runWithObsContext<T>(label: string, fn: () => T): T { return runWithObsContext(label, fn) }
  currentObsContext(): string | null { return currentObsContext() }
  recordSpan(span: Omit<TraceSpanRecord, 'spanId'> & { spanId?: string }): void {
    const trace = this.activeTrace()
    if (trace) this.traceStore.recordSpan(span, trace)
  }
  recordAuthMs(ms: number): void { if (this.activeTrace()) this.traceStore.recordAuthMs(ms) }
  recordCompressMs(ms: number): void { if (this.activeTrace()) this.traceStore.recordCompressMs(ms) }
  markTraceStreaming(): void { this.traceStore.markTraceStreaming(this.activeTrace()) }
  setTraceWorkspace(workspaceId: string): void { if (this.activeTrace()) this.traceStore.setTraceWorkspace(workspaceId) }

  recordOutboundFetch(entry: OutboundFetchInput): void { this.domainMetrics.recordOutboundFetch(entry) }

  installFetchInstrumentation(): () => void {
    if (this.fetchInstrumentationCleanup) return this.fetchInstrumentationCleanup
    const dispose = installFetchInstrumentation(this)
    const cleanup = () => {
      dispose()
      if (this.fetchInstrumentationCleanup === cleanup) this.fetchInstrumentationCleanup = null
    }
    this.fetchInstrumentationCleanup = cleanup
    return cleanup
  }

  private syncWorkspaceAgents(now = Date.now()): void {
    const combined: Record<string, number> = { ...this.manualWorkspaceAgents }
    for (const provider of this.workspaceAgentProviders) {
      try {
        const snapshot = provider()
        if (!snapshot || typeof snapshot !== 'object') continue
        for (const [wsId, count] of Object.entries(snapshot)) {
          if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
            combined[wsId] = (combined[wsId] ?? 0) + count
          }
        }
      } catch { /* ignore faulty workspace agent provider */ }
    }
    this.tenantHotspots.setWorkspaceAgents(combined, now)
  }

  setWorkspaceAgents(byWorkspace: Record<string, number>): void {
    this.manualWorkspaceAgents = byWorkspace && typeof byWorkspace === 'object' ? { ...byWorkspace } : {}
    this.syncWorkspaceAgents()
  }

  registerWorkspaceAgentsProvider(fn: () => Record<string, number>): () => void {
    if (typeof fn !== 'function') return () => {}
    this.workspaceAgentProviders.add(fn)
    this.syncWorkspaceAgents()
    return () => {
      this.workspaceAgentProviders.delete(fn)
      this.syncWorkspaceAgents()
    }
  }

  recordHttpFinish(info: { method: string; pattern: string; status: number; totalMs: number; workspaceId?: string }): void {
    this.domainMetrics.recordHttpFinish(info)
  }
  recordWsEvent(event: 'broadcast' | 'drop' | 'kick', count = 1, workspaceId?: string): void {
    this.domainMetrics.recordWsEvent(event, count, workspaceId)
  }
  recordWsSweep(ms: number): void { this.domainMetrics.recordWsSweep(ms) }
  recordLlmMetric(info: {
    ttftMs?: number; totalMs?: number; error?: boolean; timeout?: boolean
    provider?: string; model?: string; inputTokens?: number; outputTokens?: number
  }): void {
    this.domainMetrics.recordLlmMetric(info)
  }
  recordSubprocessQueueWait(waitMs: number): void { this.domainMetrics.recordSubprocessQueueWait(waitMs) }
  recordWebEvent(event: 'timeout'): void { this.domainMetrics.recordWebEvent(event) }
  recordMcpCall(info: { error?: boolean; toolName?: string; serverName?: string; durationMs?: number }): void {
    this.domainMetrics.recordMcpCall(info)
  }
  recordLogEvent(entry: Omit<DiagnosticsServerLogItem, 'ts'> & { ts?: number }): void { this.eventLog.recordLogEvent(entry) }
  recordProcessEvent(kind: 'unhandledRejection' | 'uncaughtException' | 'warning', detail?: { name?: string; message?: string }): void {
    this.runtimeCollector.recordProcessEvent(kind, detail)
  }
  recordClientErrors(errors: ReadonlyArray<Omit<DiagnosticsClientErrorItem, 'ts' | 'level'> & { ts?: number; level?: 'warn' | 'error' }>): number {
    return this.eventLog.recordClientErrors(errors)
  }
  recordRumSamples(samples: readonly RumSampleInput[]): number { return this.rumTracker.recordRumSamples(samples) }
  recordRouteTraces(rawList: unknown): number { return this.rumTracker.recordRouteTraces(rawList) }
  getRouteTraces(): ClientRouteTraceSample[] { return this.rumTracker.getRouteTraces() }
  getRouteTrace(navId: string): ClientRouteTraceSample | undefined { return this.rumTracker.getRouteTrace(navId) }
  getRelatedTraces(traceId: string, trace?: SlowTraceRecord): SlowTraceRecord[] { return this.traceStore.getRelatedTraces(traceId, trace) }
  recordRumTelemetry(telemetry: { longTasks?: unknown; marks?: unknown; slowFetches?: unknown; routeTraces?: unknown; route?: string }): number {
    return this.rumTracker.recordRumTelemetry(telemetry)
  }
  getRumSnapshot(): RumDiagnosticsSnapshot { return this.rumTracker.getRumSnapshot() }
  registerGauge(name: string, fn: () => Record<string, number>): () => void { return this.gaugeRegistry.registerGauge(name, fn) }
  registerCacheStat(name: string, fn: () => { size: number; maxSize: number; hits?: number; misses?: number }): () => void {
    return this.gaugeRegistry.registerCacheStat(name, fn)
  }

  getLatestLibuvQueueMs(): number {
    return this.runtimeCollector.getLatestLibuvQueueMs()
  }

  getDiagnostics(window: '5m' | '15m' | '60m' = '15m'): DiagnosticsSnapshot & { rum: RumDiagnosticsSnapshot } {
    const now = Date.now()
    if (this.workspaceAgentProviders.size > 0) this.syncWorkspaceAgents(now)
    return buildDiagnosticsSnapshot({
      window, now, runtimeCollector: this.runtimeCollector, sqlProfiler: this.sqlProfiler,
      traceStore: this.traceStore, outboundTracker: this.outboundTracker, tenantHotspots: this.tenantHotspots,
      profiler: this.profiler, gaugeRegistry: this.gaugeRegistry, httpRoutes: this.domainMetrics.httpRoutes.values(),
      httpDurations: this.domainMetrics.httpDurations.toArray(), httpTotalRequests: this.domainMetrics.httpTotalRequests,
      httpError4xx: this.domainMetrics.httpError4xx, httpError5xx: this.domainMetrics.httpError5xx,
      wsBroadcastFrames: this.domainMetrics.wsBroadcastFrames, wsDroppedFrames: this.domainMetrics.wsDroppedFrames,
      wsKickedSlowClients: this.domainMetrics.wsKickedSlowClients, wsLastSweepMs: this.domainMetrics.wsLastSweepMs,
      llmRequests: this.domainMetrics.llmRequests, llmErrors: this.domainMetrics.llmErrors,
      llmTimeouts: this.domainMetrics.llmTimeouts, llmTtftSamples: this.domainMetrics.llmTtftSamples.toArray(),
      subprocessQueueWaitSamples: this.domainMetrics.subprocessQueueWaitSamples.toArray(),
      webTimeouts: this.domainMetrics.webTimeouts, mcpCalls: this.domainMetrics.mcpCalls, mcpErrors: this.domainMetrics.mcpErrors,
      rum: this.rumTracker.getRumSnapshot(), routeTraces: this.rumTracker.getRouteTraces(),
      recentLogs: this.eventLog.getRecentLogs(), clientErrors: this.eventLog.getClientErrors(),
    })
  }

  renderPrometheusMetrics(): Promise<string> { return this.registry.renderPrometheus() }
  getTrace(traceId: string): SlowTraceRecord | undefined { return this.traceStore.getTraceById(traceId) }
  captureCpuProfile(durationSec?: number): Promise<Record<string, unknown>> { return this.profiler.captureCpuProfile(durationSec) }
  isCpuProfiling(): boolean { return this.profiler.isCpuProfiling() }

  explainSql(sql: string, workspaceId?: string): Promise<SqlExplainResult> {
    const effectiveWsId = workspaceId?.trim() || currentRequestWorkspaceId().trim() || undefined
    const sqlDriver = getSqlDriverPort(this.ctx)
    if (!sqlDriver) return Promise.reject(new SqlExplainNotFoundError('SQL driver is not initialized yet'))
    return executeExplainPlanAsync(sqlDriver, sql, effectiveWsId)
  }

  reset(): void {
    this.registry.reset()
    this.sqlProfiler.reset()
    this.traceStore.reset()
    this.outboundTracker.reset()
    this.runtimeCollector.reset()
    this.tenantHotspots.reset()
    this.domainMetrics.reset()
    this.rumTracker.reset()
    this.eventLog.reset()
    this.trackedProcessWarningNames.clear()
    this.manualWorkspaceAgents = {}
  }
}

export const name = 'observability'
export const inject = [] as const

export function apply(ctx: Context, config?: ObservabilityServiceOptions): void {
  const obs = new ObservabilityService(ctx, config)
  let workerHandle: WorkerMetricsServerHandle | null = null
  const stopWorkerServer = () => {
    const handle = workerHandle
    workerHandle = null
    return handle ? handle.close() : undefined
  }
  const configuredWorkerPort = parseWorkerMetricsPort()
  const hasHttpMounted = () => {
    try { return Boolean(ctx.get('http' as never)) } catch { return false }
  }
  if (configuredWorkerPort !== null && !hasHttpMounted()) {
    ctx.effect(() => {
      if (!hasHttpMounted()) workerHandle = startWorkerMetricsServer(ctx, obs, { port: configuredWorkerPort })
      return () => stopWorkerServer()
    }, 'observability.worker-metrics')
  }
  ctx.inject(['http'], (httpCtx) => {
    void stopWorkerServer()?.catch(() => undefined)
    const http = httpCtx.get('http' as never) as HttpRouteRegistrar | undefined
    if (http) registerObservabilityRoutes(httpCtx, http, obs)
  })
}
