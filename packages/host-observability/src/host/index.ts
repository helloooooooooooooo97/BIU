import { createServer, type Server } from 'node:http'
import v8 from 'node:v8'
import { Service, type Context } from 'cordis'
import type { Counter, Histogram } from 'prom-client'
import { BoundedMap } from '@biu/web-client/cache'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import {
  getPgPoolStatsSnapshot,
  getSharedSqliteReadPoolStatsSnapshot,
  getSqlObserver,
  setSqlObserver,
} from '@biu/host-storage/sql-observer'
import {
  getSqlDriverPort,
  type CacheStatSnapshot,
  ClientRouteFetchItem,
  ClientRouteTraceSample,
  DiagnosticsClientErrorItem,
  DiagnosticsInsight,
  DiagnosticsServerLogItem,
  DiagnosticsSnapshot,
  HotSqlEntry,
  ObservabilityPort,
  OutboundDiagnosticsSnapshot,
  OutboundFetchInput,
  OutboundTargetSummary,
  OutboundTraceCall,
  RequestTraceContext,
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
  SqlMetricEvent,
  TraceKind,
  TraceSpanKind,
  TraceSpanRecord,
} from '@biu/host-runtime/ports'
import {
  MetricsRegistry,
  RingBuffer,
  computePercentile,
  computePercentiles,
  getSanitizedNameCacheStats,
  round2,
  sanitizePrometheusName,
} from './metrics-registry.ts'
import {
  SqlProfiler,
  getFingerprintCacheStats,
  normalizeSqlFingerprint,
  type RecentSqlSummary,
} from './sql-profiler.ts'
import {
  TraceStore,
  isSelfNoiseTracePattern,
  sanitizeClientRoutePattern,
  sanitizeTraceIdentifier,
  type SlowTraceRecord,
} from './trace-store.ts'
import { RuntimeCollector } from './runtime-collector.ts'
import { TenantHotspotTracker } from './tenant-hotspot.ts'
import { ProfilerBusyError, RuntimeProfiler, clampProfileDurationSec } from './profiler.ts'
import {
  authorizeMetricsTokenOrLoopback,
  registerObservabilityRoutes,
  type HttpRouteRegistrar,
} from './http-routes.ts'
import { currentObsContext, getActiveObsContexts, runWithObsContext } from './obs-context.ts'
import {
  OutboundTracker,
  installFetchInstrumentation,
  sanitizeOutboundTarget,
  traceOutboundFetch,
} from './outbound-tracker.ts'
import { computeDiagnosticsInsights } from './insights.ts'
import {
  MAX_EXPLAIN_SQL_LENGTH,
  SqlExplainNotFoundError,
  SqlExplainValidationError,
  classifyExplainDetail,
  executeExplainPlanAsync,
  executeSqliteExplainPlan,
  parsePostgresExplainPlan,
  prepareReadOnlyExplainSql,
  type PrepareReadOnlyExplainResult,
} from './sql-explain.ts'

export {
  MetricsRegistry,
  RingBuffer,
  sanitizePrometheusName,
  SqlProfiler,
  TraceStore,
  isSelfNoiseTracePattern,
  sanitizeClientRoutePattern,
  sanitizeTraceIdentifier,
  RuntimeCollector,
  TenantHotspotTracker,
  RuntimeProfiler,
  ProfilerBusyError,
  clampProfileDurationSec,
  normalizeSqlFingerprint,
  registerObservabilityRoutes,
  runWithObsContext,
  currentObsContext,
  getActiveObsContexts,
  OutboundTracker,
  sanitizeOutboundTarget,
  installFetchInstrumentation,
  traceOutboundFetch,
  computeDiagnosticsInsights,
  MAX_EXPLAIN_SQL_LENGTH,
  SqlExplainNotFoundError,
  SqlExplainValidationError,
  classifyExplainDetail,
  executeExplainPlanAsync,
  executeSqliteExplainPlan,
  parsePostgresExplainPlan,
  prepareReadOnlyExplainSql,
}

const HTTP_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]
const OUTBOUND_BUCKETS_MS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 15000]
const SQL_BUCKETS_MS = [1, 2, 5, 10, 15, 25, 50, 100, 250, 500, 1000]
const LLM_TTFT_BUCKETS_MS = [100, 250, 500, 1000, 2000, 5000, 10000, 30000]
const SUBPROCESS_WAIT_BUCKETS_MS = [5, 15, 50, 100, 250, 500, 1000, 5000]
const RUM_LATENCY_BUCKETS_MS = [50, 100, 200, 500, 800, 1800, 2500, 4000, 8000]
const MAX_TRACKED_ROUTES = 500
const MAX_PROM_HTTP_ROUTES = 256
const MAX_ROUTE_PATTERN_LEN = 128
const MAX_GAUGE_KEYS_PER_GROUP = 64
const MAX_RUM_ROUTES = 128
const MAX_RUM_MARKS = 64
const MAX_RUM_TOP_LONG_TASKS = 20
const MAX_RUM_SLOW_FETCHES = 30
const MAX_ROUTE_TRACES = 150
const MAX_ROUTE_TRACES_PER_BATCH = 30
const MAX_FETCHES_PER_ROUTE_TRACE = 30
const MAX_RECENT_LOGS = 200
const MAX_CLIENT_ERRORS = 200
const MAX_CLIENT_ERRORS_PER_BATCH = 50
const MAX_LOG_MESSAGE_LEN = 2000
const MAX_CLIENT_ERROR_MESSAGE_LEN = 1000
const MAX_CLIENT_ERROR_STACK_LEN = 4000
const MAX_LABEL_LEN = 64
const MAX_PROM_LABEL_CARDINALITY = 64
const OVERFLOW_LABEL = '__other__'
const ALLOWED_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'WS'])
const ALLOWED_SQL_OPS = new Set(['get', 'all', 'run', 'exec', 'tx', 'iterate'])
const ALLOWED_ROUTE_TRIGGERS = new Set<ClientRouteTraceSample['trigger']>([
  'initial',
  'push',
  'replace',
  'popstate',
  'action',
])
const MB = 1024 * 1024

function isSelfNoiseClientRoute(route: string | undefined, rawPath?: string): boolean {
  for (const candidate of [route, rawPath]) {
    if (!candidate) continue
    const clean = candidate.split('?')[0]?.split('#')[0]?.trim().toLowerCase() ?? ''
    if (!clean) continue
    if (
      clean === '/metrics' ||
      clean === '/api/ops' ||
      clean.startsWith('/api/ops/') ||
      clean === '/observability' ||
      clean === '/diagnostics' ||
      clean.endsWith('/observability') ||
      clean.endsWith('/diagnostics')
    ) {
      return true
    }
  }
  return false
}

function boundHttpMethod(raw: string | undefined): string {
  const clean = String(raw ?? 'GET')
    .slice(0, 16)
    .trim()
    .toUpperCase()
  return ALLOWED_HTTP_METHODS.has(clean) ? clean : 'OTHER'
}

function boundSqlOp(raw: string | undefined): string {
  const clean = String(raw ?? '')
    .slice(0, 16)
    .trim()
    .toLowerCase()
  return ALLOWED_SQL_OPS.has(clean) ? clean : 'other'
}

function boundedTrim(raw: unknown, maxLen: number): string {
  const str = String(raw ?? '')
  const slice = str.length > maxLen * 2 ? str.slice(0, maxLen * 2) : str
  return slice.trim().slice(0, maxLen)
}

export function parseWorkerMetricsPort(raw: string | undefined = process.env.BIU_WORKER_METRICS_PORT): number | null {
  const clean = String(raw ?? '').trim()
  if (!clean) return null
  const port = Number(clean)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
}

export interface ObservabilityServiceOptions {
  /** Override automatic globalThis.fetch instrumentation (defaults to true outside tests unless BIU_OBS_FETCH=0). */
  autoInstallFetch?: boolean
}

export function shouldAutoInstallFetchInstrumentation(
  env: NodeJS.ProcessEnv = process.env,
  override?: boolean,
): boolean {
  if (typeof override === 'boolean') return override
  const raw = String(env.BIU_OBS_FETCH ?? '')
    .trim()
    .toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off') return false
  if (raw === '1' || raw === 'true' || raw === 'on') return true
  if (env.VITEST || env.NODE_ENV === 'test') return false
  return true
}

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
  PrepareReadOnlyExplainResult,
  RecentSqlSummary,
  RumDiagnosticsSnapshot,
  RumLongTaskSample,
  RumLongTasksSummary,
  RumMarkSummary,
  RumMetricName,
  RumMetricSummary,
  RumRating,
  RumRouteSummary,
  RumSlowFetchSample,
  SlowTraceRecord,
  SqlExplainResult,
  SqlExplainStep,
  TraceKind,
  TraceSpanKind,
  TraceSpanRecord,
}

export interface RumSampleInput {
  name: string
  value: number
  route?: string
  rating?: RumRating
  ts?: number
}

interface RumMarkBucket {
  count: number
  maxMs: number
  samples: RingBuffer<number>
}

const VALID_RUM_METRICS = new Set<RumMetricName>(['LCP', 'INP', 'CLS', 'TTFB', 'FCP'])

const RUM_GOOD_THRESHOLD: Record<RumMetricName, number> = {
  LCP: 2500,
  INP: 200,
  CLS: 0.1,
  TTFB: 800,
  FCP: 1800,
}

function normalizeRumRoute(raw: string | undefined, maxSegments = 4): string {
  const rawStr = String(raw ?? '/')
  const bounded = rawStr.length > 512 ? rawStr.slice(0, 512) : rawStr
  const clean = bounded
    .split('?')[0]
    ?.split('#')[0]
    ?.trim()
  if (!clean || clean === '/') return '/'
  const parts = clean.split('/').filter(Boolean).slice(0, maxSegments)
  return (
    '/' +
    parts
      .map((seg) =>
        /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(seg) || /^\d+$/.test(seg) || seg.length > 24 ? ':id' : seg,
      )
      .join('/')
  )
}

interface RumBucket {
  count: number
  goodCount: number
  max: number
  samples: RingBuffer<number>
}

interface RumRouteBucket {
  route: string
  count: number
  lcp: RingBuffer<number>
  inp: RingBuffer<number>
  cls: RingBuffer<number>
  ttfb: RingBuffer<number>
}

interface RouteAccumulator {
  method: string
  pattern: string
  count: number
  errors: number
  errors4xx: number
  errors5xx: number
  maxMs: number
  durations: RingBuffer<number>
}

export class ObservabilityService extends Service implements ObservabilityPort {
  readonly registry = new MetricsRegistry()
  readonly sqlProfiler = new SqlProfiler()
  readonly traceStore = new TraceStore()
  readonly outboundTracker = new OutboundTracker()
  readonly tenantHotspots = new TenantHotspotTracker()
  readonly profiler = new RuntimeProfiler()
  readonly runtimeCollector: RuntimeCollector

  private readonly httpRequestsCounter: Counter<string>
  private readonly httpDurationHistogram: Histogram<string>
  private readonly outboundRequestsCounter: Counter<string>
  private readonly outboundDurationHistogram: Histogram<string>
  private readonly sqlQueriesCounter: Counter<string>
  private readonly sqlDurationHistogram: Histogram<string>
  private readonly sqlBusyCounter: Counter<string>
  private readonly wsEventsCounter: Counter<string>
  private readonly llmRequestsCounter: Counter<string>
  private readonly llmTokensCounter: Counter<string>
  private readonly llmTtftHistogram: Histogram<string>
  private readonly subprocessWaitHistogram: Histogram<string>
  private readonly webTimeoutsCounter: Counter<string>
  private readonly mcpCallsCounter: Counter<string>
  private readonly rumVitalsHistogram: Histogram<string>
  private readonly serverErrorLogsCounter: Counter<string>
  private readonly clientErrorsCounter: Counter<string>
  private readonly processUnhandledRejectionsCounter: Counter<string>
  private readonly processUncaughtExceptionsCounter: Counter<string>
  private readonly processWarningsCounter: Counter<string>

  private readonly httpRoutes = new BoundedMap<string, RouteAccumulator>(MAX_TRACKED_ROUTES)
  private readonly trackedPromHttpRoutes = new Set<string>()
  private readonly httpDurations = new RingBuffer<number>(512)
  private readonly recentLogs = new RingBuffer<DiagnosticsServerLogItem>(MAX_RECENT_LOGS)
  private readonly clientErrors = new RingBuffer<DiagnosticsClientErrorItem>(MAX_CLIENT_ERRORS)
  private readonly trackedLogScopes = new Set<string>()
  private readonly trackedClientErrorSources = new Set<string>()
  private readonly trackedProcessWarningNames = new Set<string>()
  private readonly trackedLlmProviders = new Set<string>()
  private readonly rumMetrics = new Map<RumMetricName, RumBucket>()
  private readonly rumRoutes = new BoundedMap<string, RumRouteBucket>(MAX_RUM_ROUTES)
  private readonly rumMarks = new BoundedMap<string, RumMarkBucket>(MAX_RUM_MARKS)
  private readonly routeTraces = new RingBuffer<ClientRouteTraceSample>(MAX_ROUTE_TRACES)
  private readonly routeTraceByNavId = new BoundedMap<string, ClientRouteTraceSample>(MAX_ROUTE_TRACES)
  private rumTopLongTasks: RumLongTaskSample[] = []
  private rumSlowFetches: RumSlowFetchSample[] = []
  private rumLongTaskCount = 0
  private rumLongTaskMaxMs = 0
  private rumLongTaskBlockingMs = 0
  private rumTotalSamples = 0
  private httpTotalRequests = 0
  private httpError4xx = 0
  private httpError5xx = 0

  private wsBroadcastFrames = 0
  private wsDroppedFrames = 0
  private wsKickedSlowClients = 0
  private wsLastSweepMs = 0

  private llmRequests = 0
  private llmErrors = 0
  private llmTimeouts = 0
  private readonly llmTtftSamples = new RingBuffer<number>(256)

  private readonly subprocessQueueWaitSamples = new RingBuffer<number>(256)
  private webTimeouts = 0
  private mcpCalls = 0
  private mcpErrors = 0

  private readonly gauges = new Map<string, () => Record<string, number>>()
  private readonly cacheStats = new Map<
    string,
    () => { size: number; maxSize: number; hits?: number; misses?: number }
  >()
  private manualWorkspaceAgents: Record<string, number> = {}
  private readonly workspaceAgentProviders = new Set<() => Record<string, number>>()
  private fetchInstrumentationCleanup: (() => void) | null = null
  private readonly finishedTraces = new WeakSet<RequestTraceContext>()

  constructor(ctx: Context, opts?: ObservabilityServiceOptions) {
    super(ctx, 'observability')

    this.httpRequestsCounter = this.registry.counter('biu_http_requests_total', 'Total HTTP requests handled', [
      'method',
      'route',
      'status',
    ])
    this.httpDurationHistogram = this.registry.histogram(
      'biu_http_request_duration_ms',
      'HTTP request duration in milliseconds',
      HTTP_BUCKETS_MS,
      ['method', 'route'],
    )
    this.outboundRequestsCounter = this.registry.counter(
      'biu_outbound_requests_total',
      'Total outbound HTTP requests',
      ['method', 'status'],
    )
    this.outboundDurationHistogram = this.registry.histogram(
      'biu_outbound_request_duration_ms',
      'Outbound HTTP request duration in milliseconds',
      OUTBOUND_BUCKETS_MS,
      ['method'],
    )
    this.sqlQueriesCounter = this.registry.counter('biu_sqlite_queries_total', 'Total SQLite queries executed', [
      'op',
      'status',
    ])
    this.sqlDurationHistogram = this.registry.histogram(
      'biu_sqlite_query_duration_ms',
      'SQLite query duration in milliseconds',
      SQL_BUCKETS_MS,
      ['op'],
    )
    this.sqlBusyCounter = this.registry.counter('biu_sqlite_busy_total', 'Total SQLITE_BUSY errors')
    this.wsEventsCounter = this.registry.counter('biu_ws_events_total', 'Total WebSocket events', ['event'])
    this.llmRequestsCounter = this.registry.counter('biu_llm_requests_total', 'Total LLM requests', ['status'])
    this.llmTokensCounter = this.registry.counter('biu_llm_tokens_total', 'Total LLM tokens consumed', [
      'direction',
      'provider',
    ])
    this.llmTtftHistogram = this.registry.histogram(
      'biu_llm_ttft_ms',
      'LLM time-to-first-token in milliseconds',
      LLM_TTFT_BUCKETS_MS,
    )
    this.subprocessWaitHistogram = this.registry.histogram(
      'biu_subprocess_queue_wait_ms',
      'Subprocess queue wait duration in milliseconds',
      SUBPROCESS_WAIT_BUCKETS_MS,
    )
    this.webTimeoutsCounter = this.registry.counter('biu_web_timeouts_total', 'Total web fetch/curl timeouts')
    this.mcpCallsCounter = this.registry.counter('biu_mcp_calls_total', 'Total MCP tool calls', ['status'])
    this.rumVitalsHistogram = this.registry.histogram(
      'biu_rum_web_vital',
      'Frontend Real User Monitoring Web Vitals',
      RUM_LATENCY_BUCKETS_MS,
      ['metric'],
    )
    this.serverErrorLogsCounter = this.registry.counter(
      'biu_server_error_logs_total',
      'Total warn/error server log events',
      ['level', 'scope'],
    )
    this.clientErrorsCounter = this.registry.counter(
      'biu_client_errors_total',
      'Total frontend client error reports',
      ['source'],
    )
    this.processUnhandledRejectionsCounter = this.registry.counter(
      'biu_process_unhandled_rejections_total',
      'Total unhandled promise rejections recorded by host process',
    )
    this.processUncaughtExceptionsCounter = this.registry.counter(
      'biu_process_uncaught_exceptions_total',
      'Total uncaught exceptions observed by host process',
    )
    this.processWarningsCounter = this.registry.counter(
      'biu_process_warnings_total',
      'Total Node.js process warnings',
      ['name'],
    )

    this.runtimeCollector = new RuntimeCollector(
      {
        getActiveSql: () => this.sqlProfiler.getStallSql(),
        getInFlight: () => ({
          count: this.traceStore.getInFlightCount(),
          routes: this.traceStore.getInFlightRoutes(10),
        }),
        getHttpStats: () => ({
          totalRequests: this.httpTotalRequests,
          p95Ms: computePercentile(this.httpDurations.toArray(), 0.95),
        }),
        getSqlTotalQueries: () => this.sqlProfiler.getTotalQueries(),
        getWsConnections: () => this.readGaugeValue(['ws.connections', 'ws_connections'], 0),
        getActiveAgents: () =>
          this.readGaugeValue(['agents.activeAgents', 'agents.active', 'agent.activeAgents', 'activeAgents'], 0),
        getSubprocessActive: () => this.readGaugeValue(['subprocess.active', 'subprocessActive'], 0),
        getActiveTasks: () => getActiveObsContexts(10),
        getRecentSqlSummary: (windowMs) => this.sqlProfiler.getRecentSqlSummary(windowMs),
      },
      {
        promRegistry: this.registry.promRegistry,
        onProcessEvent: (kind, detail) => {
          if (kind === 'unhandledRejection') {
            this.processUnhandledRejectionsCounter.inc()
          } else if (kind === 'uncaughtException') {
            this.processUncaughtExceptionsCounter.inc()
          } else if (kind === 'warning') {
            const rawName = boundedTrim(detail?.name || 'Warning', MAX_LABEL_LEN) || 'Warning'
            const promName = this.boundPromLabel(rawName, this.trackedProcessWarningNames)
            this.processWarningsCounter.inc({ name: promName })
          }
        },
      },
    )

    // Register core internal observability caches so utilization is always visible
    this.registerCacheStat('obs:sql-fingerprints', () => getFingerprintCacheStats())
    this.registerCacheStat('obs:slow-sql', () => this.sqlProfiler.getSlowSqlMapStats())
    this.registerCacheStat('obs:hot-sql', () => this.sqlProfiler.getHotSqlMapStats())
    this.registerCacheStat('obs:traces', () => this.traceStore.getCacheStats())
    this.registerCacheStat('obs:outbound-targets', () => this.outboundTracker.getCacheStats())
    this.registerCacheStat('obs:hot-workspaces', () => this.tenantHotspots.getCacheStats())
    this.registerCacheStat('obs:http-routes', () => ({ size: this.httpRoutes.size, maxSize: this.httpRoutes.maxSize }))
    this.registerCacheStat('obs:prom-http-routes', () => ({
      size: this.trackedPromHttpRoutes.size,
      maxSize: MAX_PROM_HTTP_ROUTES,
    }))
    this.registerCacheStat('obs:rum-routes', () => ({ size: this.rumRoutes.size, maxSize: this.rumRoutes.maxSize }))
    this.registerCacheStat('obs:rum-marks', () => ({ size: this.rumMarks.size, maxSize: this.rumMarks.maxSize }))
    this.registerCacheStat('obs:prom-sanitized-names', () => getSanitizedNameCacheStats())
    this.registerGauge('sqliteReadPool', (): Record<string, number> => {
      const stats = getSharedSqliteReadPoolStatsSnapshot()
      if (!stats) return {}
      return {
        threads: stats.threads,
        completed: stats.completed,
        queueSize: stats.queueSize,
      }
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

    // Register dynamic Prometheus scrape collectors for runtime + registered gauges + caches
    this.registry.registerCollector('runtime-and-gauges', () => this.collectDynamicPrometheusSamples())

    // Mount SQL observer, runtime collector, and auto outbound fetch instrumentation under Cordis lifecycle
    ctx.effect(() => {
      const observer = (ev: SqlMetricEvent) => this.handleSqliteEvent(ev)
      setSqlObserver(observer)
      this.runtimeCollector.start()
      if (shouldAutoInstallFetchInstrumentation(process.env, opts?.autoInstallFetch)) {
        this.installFetchInstrumentation()
      }
      return () => {
        if (getSqlObserver() === observer) {
          setSqlObserver(null)
        }
        if (this.fetchInstrumentationCleanup) {
          this.fetchInstrumentationCleanup()
          this.fetchInstrumentationCleanup = null
        }
        this.runtimeCollector.stop()
        this.profiler.dispose()
      }
    }, 'observability.lifecycle')
  }

  private activeTrace(): RequestTraceContext | undefined {
    const trace = this.traceStore.currentTrace()
    if (!trace || this.finishedTraces.has(trace)) return undefined
    return trace
  }

  private handleSqliteEvent(ev: SqlMetricEvent): void {
    const trace = this.activeTrace()
    const route = trace ? `${trace.method} ${trace.pattern}` : ''
    const outcome = this.sqlProfiler.record(ev, route)
    const promOp = boundSqlOp(ev.op)

    this.sqlQueriesCounter.inc({ op: promOp, status: ev.errorCode ? 'error' : 'ok' })
    this.sqlDurationHistogram.observe({ op: promOp }, outcome.durationMs)
    if (outcome.isBusy) {
      this.sqlBusyCounter.inc()
    }
    if (trace) {
      this.traceStore.recordSql(outcome.fingerprint, outcome.durationMs, {
        op: promOp,
        ...(ev.rows !== undefined ? { rows: ev.rows } : {}),
        ...(ev.errorCode !== undefined ? { errorCode: ev.errorCode } : {}),
      })
    }
    const wsId = trace?.workspaceId || currentRequestWorkspaceId()
    if (wsId) {
      this.tenantHotspots.recordSql(wsId, outcome.durationMs)
    }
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
    let trace: RequestTraceContext | undefined
    let isAsync = false
    try {
      const result = this.traceStore.runWithTrace(meta, () => {
        trace = this.traceStore.currentTrace()
        return fn()
      })
      if (result && typeof (result as PromiseLike<T>).then === 'function') {
        isAsync = true
        return (result as Promise<T>).finally(() => {
          if (trace) this.finishedTraces.add(trace)
        })
      }
      return result
    } finally {
      if (!isAsync && trace) {
        this.finishedTraces.add(trace)
      }
    }
  }

  currentTrace(): RequestTraceContext | undefined {
    return this.activeTrace()
  }

  runWithObsContext<T>(label: string, fn: () => T): T {
    return runWithObsContext(label, fn)
  }

  currentObsContext(): string | null {
    return currentObsContext()
  }

  recordSpan(span: Omit<TraceSpanRecord, 'spanId'> & { spanId?: string }): void {
    const trace = this.activeTrace()
    if (!trace) return
    this.traceStore.recordSpan(span, trace)
  }

  recordAuthMs(ms: number): void {
    if (!this.activeTrace()) return
    this.traceStore.recordAuthMs(ms)
  }

  recordCompressMs(ms: number): void {
    if (!this.activeTrace()) return
    this.traceStore.recordCompressMs(ms)
  }

  markTraceStreaming(): void {
    this.traceStore.markTraceStreaming(this.activeTrace())
  }

  recordOutboundFetch(entry: OutboundFetchInput): void {
    const call = this.outboundTracker.record(entry)
    const promMethod = boundHttpMethod(call.method)
    const statusClass = call.error
      ? 'error'
      : call.status > 0
        ? `${Math.floor(call.status / 100)}xx`
        : 'error'
    this.outboundRequestsCounter.inc({ method: promMethod, status: statusClass })
    this.outboundDurationHistogram.observe({ method: promMethod }, call.durationMs)
    if (this.activeTrace()) {
      this.traceStore.recordOutbound(call)
    }
  }

  installFetchInstrumentation(): () => void {
    if (this.fetchInstrumentationCleanup) {
      return this.fetchInstrumentationCleanup
    }
    const dispose = installFetchInstrumentation(this)
    const cleanup = () => {
      dispose()
      if (this.fetchInstrumentationCleanup === cleanup) {
        this.fetchInstrumentationCleanup = null
      }
    }
    this.fetchInstrumentationCleanup = cleanup
    return cleanup
  }

  setTraceWorkspace(workspaceId: string): void {
    if (!this.activeTrace()) return
    this.traceStore.setTraceWorkspace(workspaceId)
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
      } catch {
        /* ignore faulty workspace agent provider */
      }
    }
    this.tenantHotspots.setWorkspaceAgents(combined, now)
  }

  setWorkspaceAgents(byWorkspace: Record<string, number>): void {
    this.manualWorkspaceAgents =
      byWorkspace && typeof byWorkspace === 'object' ? { ...byWorkspace } : {}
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
    this.httpRequestsCounter.inc({ method, route: promRoute, status: statusClass })
    this.httpDurationHistogram.observe({ method, route: promRoute }, totalMs)

    this.traceStore.recordHttpFinish({ ...info, method, pattern })

    const wsId = info.workspaceId || this.activeTrace()?.workspaceId || currentRequestWorkspaceId()
    if (wsId) {
      this.tenantHotspots.recordHttp(wsId)
    }
  }

  recordWsEvent(event: 'broadcast' | 'drop' | 'kick', count = 1, workspaceId?: string): void {
    const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 1
    if (event === 'broadcast') {
      this.wsBroadcastFrames += n
      const wsId = workspaceId || currentRequestWorkspaceId()
      if (wsId) this.tenantHotspots.recordWsBroadcast(wsId, n)
    } else if (event === 'drop') {
      this.wsDroppedFrames += n
    } else if (event === 'kick') {
      this.wsKickedSlowClients += n
    }
    this.wsEventsCounter.inc({ event }, n)
  }

  recordWsSweep(ms: number): void {
    if (Number.isFinite(ms) && ms >= 0) {
      this.wsLastSweepMs = ms
    }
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
      this.llmTtftHistogram.observe(info.ttftMs)
    }
    const outcome = info.timeout ? 'timeout' : info.error ? 'error' : 'ok'
    this.llmRequestsCounter.inc({ status: outcome })

    const hasInputTokens =
      typeof info.inputTokens === 'number' && Number.isFinite(info.inputTokens) && info.inputTokens > 0
    const hasOutputTokens =
      typeof info.outputTokens === 'number' && Number.isFinite(info.outputTokens) && info.outputTokens > 0
    if (hasInputTokens || hasOutputTokens) {
      const rawProvider = boundedTrim(info.provider || 'unknown', MAX_LABEL_LEN) || 'unknown'
      const promProvider = this.boundPromLabel(rawProvider, this.trackedLlmProviders)
      if (hasInputTokens) {
        this.llmTokensCounter.inc({ direction: 'input', provider: promProvider }, Math.floor(info.inputTokens!))
      }
      if (hasOutputTokens) {
        this.llmTokensCounter.inc({ direction: 'output', provider: promProvider }, Math.floor(info.outputTokens!))
      }
    }

    const trace = this.activeTrace()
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
      this.traceStore.recordSpan(
        {
          kind: 'llm',
          name,
          startOffsetMs: this.traceStore.computeStartOffsetMs(trace, durationMs),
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
    this.subprocessWaitHistogram.observe(waitMs)
  }

  recordWebEvent(event: 'timeout'): void {
    if (event === 'timeout') {
      this.webTimeouts += 1
      this.webTimeoutsCounter.inc()
    }
  }

  recordMcpCall(info: {
    error?: boolean
    toolName?: string
    serverName?: string
    durationMs?: number
  }): void {
    this.mcpCalls += 1
    if (info.error) this.mcpErrors += 1
    this.mcpCallsCounter.inc({ status: info.error ? 'error' : 'ok' })
    const trace = this.activeTrace()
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
      this.traceStore.recordSpan(
        {
          kind: 'mcp',
          name,
          startOffsetMs: this.traceStore.computeStartOffsetMs(trace, durationMs),
          durationMs,
          status: info.error ? 'error' : 'ok',
          ...(Object.keys(meta).length > 0 ? { meta } : {}),
        },
        trace,
      )
    }
  }

  private boundPromLabel(raw: string, tracked: Set<string>): string {
    if (tracked.has(raw)) return raw
    if (tracked.size < MAX_PROM_LABEL_CARDINALITY) {
      tracked.add(raw)
      return raw
    }
    return OVERFLOW_LABEL
  }

  recordLogEvent(entry: Omit<DiagnosticsServerLogItem, 'ts'> & { ts?: number }): void {
    if (!entry || typeof entry !== 'object') return
    if (entry.level !== 'warn' && entry.level !== 'error') return
    const message = boundedTrim(entry.message, MAX_LOG_MESSAGE_LEN)
    if (!message) return
    const scope = boundedTrim(entry.scope ?? 'app', MAX_LABEL_LEN) || 'app'
    const ts =
      typeof entry.ts === 'number' && Number.isFinite(entry.ts) && entry.ts > 0 ? Math.floor(entry.ts) : Date.now()
    const traceId = typeof entry.traceId === 'string' ? boundedTrim(entry.traceId, 64) || undefined : undefined
    const workspaceId =
      typeof entry.workspaceId === 'string' ? boundedTrim(entry.workspaceId, 64) || undefined : undefined

    this.recentLogs.push({
      ts,
      level: entry.level,
      scope,
      message,
      ...(traceId ? { traceId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    })
    const promScope = this.boundPromLabel(scope, this.trackedLogScopes)
    this.serverErrorLogsCounter.inc({ level: entry.level, scope: promScope })
  }

  recordProcessEvent(
    kind: 'unhandledRejection' | 'uncaughtException' | 'warning',
    detail?: { name?: string; message?: string },
  ): void {
    this.runtimeCollector.recordProcessEvent(kind, detail)
  }

  recordClientErrors(
    errors: ReadonlyArray<Omit<DiagnosticsClientErrorItem, 'ts' | 'level'> & { ts?: number; level?: 'warn' | 'error' }>,
  ): number {
    if (!Array.isArray(errors)) return 0
    let accepted = 0
    const limit = Math.min(errors.length, MAX_CLIENT_ERRORS_PER_BATCH)
    for (let i = 0; i < limit; i++) {
      const item = errors[i]
      if (!item || typeof item !== 'object') continue
      const message = boundedTrim(item.message, MAX_CLIENT_ERROR_MESSAGE_LEN)
      if (!message) continue
      const level: 'warn' | 'error' = item.level === 'warn' ? 'warn' : 'error'
      const source = boundedTrim(item.source ?? 'unknown', MAX_LABEL_LEN) || 'unknown'
      const stack =
        typeof item.stack === 'string' ? boundedTrim(item.stack, MAX_CLIENT_ERROR_STACK_LEN) || undefined : undefined
      const rawRoute = typeof item.route === 'string' ? item.route.slice(0, 512).split('?')[0]?.trim() : ''
      const route = rawRoute ? rawRoute.slice(0, 200) : undefined
      const traceId = typeof item.traceId === 'string' ? sanitizeTraceIdentifier(item.traceId) || undefined : undefined
      const navId = typeof item.navId === 'string' ? sanitizeTraceIdentifier(item.navId) || undefined : undefined
      const ts =
        typeof item.ts === 'number' && Number.isFinite(item.ts) && item.ts > 0 ? Math.floor(item.ts) : Date.now()

      this.clientErrors.push({
        ts,
        level,
        source,
        message,
        ...(stack ? { stack } : {}),
        ...(route ? { route } : {}),
        ...(traceId ? { traceId } : {}),
        ...(navId ? { navId } : {}),
      })
      const promSource = this.boundPromLabel(source, this.trackedClientErrorSources)
      this.clientErrorsCounter.inc({ source: promSource })
      accepted += 1
    }
    return accepted
  }

  recordRumSamples(samples: readonly RumSampleInput[]): number {
    if (!Array.isArray(samples)) return 0
    let accepted = 0
    const limit = Math.min(samples.length, 50)
    for (let i = 0; i < limit; i++) {
      const sample = samples[i]
      if (!sample || typeof sample !== 'object') continue
      const metric = String(sample.name ?? '')
        .trim()
        .toUpperCase() as RumMetricName
      if (!VALID_RUM_METRICS.has(metric)) continue
      const value = Number(sample.value)
      if (!Number.isFinite(value) || value < 0 || value > 3_600_000) continue

      accepted += 1
      this.rumTotalSamples += 1

      let bucket = this.rumMetrics.get(metric)
      if (!bucket) {
        bucket = { count: 0, goodCount: 0, max: 0, samples: new RingBuffer<number>(512) }
        this.rumMetrics.set(metric, bucket)
      }
      bucket.count += 1
      const isGood =
        sample.rating === 'good' || (sample.rating === undefined && value <= RUM_GOOD_THRESHOLD[metric])
      if (isGood) bucket.goodCount += 1
      if (value > bucket.max) bucket.max = value
      bucket.samples.push(value)

      if (metric !== 'CLS') {
        this.rumVitalsHistogram.observe({ metric }, value)
      } else {
        this.rumVitalsHistogram.observe({ metric: 'CLS_x1000' }, Math.round(value * 1000))
      }

      if (sample.route) {
        const normRoute = normalizeRumRoute(sample.route)
        let routeBucket = this.rumRoutes.get(normRoute)
        if (!routeBucket) {
          routeBucket = {
            route: normRoute,
            count: 0,
            lcp: new RingBuffer<number>(64),
            inp: new RingBuffer<number>(64),
            cls: new RingBuffer<number>(64),
            ttfb: new RingBuffer<number>(64),
          }
          this.rumRoutes.set(normRoute, routeBucket)
        }
        routeBucket.count += 1
        if (metric === 'LCP') routeBucket.lcp.push(value)
        else if (metric === 'INP') routeBucket.inp.push(value)
        else if (metric === 'CLS') routeBucket.cls.push(value)
        else if (metric === 'TTFB') routeBucket.ttfb.push(value)
      }
    }
    return accepted
  }

  recordRouteTraces(rawList: unknown): number {
    if (!Array.isArray(rawList)) return 0
    let accepted = 0
    const toValidMs = (raw: unknown): number | undefined => {
      const n = Number(raw)
      return Number.isFinite(n) && n >= 0 && n <= 3_600_000 ? n : undefined
    }
    const batchLimit = Math.min(rawList.length, MAX_ROUTE_TRACES_PER_BATCH)
    for (let i = 0; i < batchLimit; i += 1) {
      const item = rawList[i]
      if (!item || typeof item !== 'object') continue
      const raw = item as {
        navId?: unknown
        route?: unknown
        rawPath?: unknown
        trigger?: unknown
        startedAt?: unknown
        durationMs?: unknown
        fetchCount?: unknown
        errorCount?: unknown
        fetches?: unknown
      }
      const navId = sanitizeTraceIdentifier(raw.navId)
      if (!navId) continue
      const routeStr = sanitizeClientRoutePattern(raw.route, MAX_ROUTE_PATTERN_LEN) || '/'
      const rawPathStr =
        typeof raw.rawPath === 'string' ? sanitizeClientRoutePattern(raw.rawPath, 160) || undefined : undefined
      if (isSelfNoiseClientRoute(routeStr, rawPathStr)) continue

      const durationMs = toValidMs(raw.durationMs)
      if (durationMs === undefined) continue
      const triggerRaw = String(raw.trigger ?? 'action').trim() as ClientRouteTraceSample['trigger']
      const trigger: ClientRouteTraceSample['trigger'] = ALLOWED_ROUTE_TRIGGERS.has(triggerRaw)
        ? triggerRaw
        : 'action'
      const startedAtNum = Number(raw.startedAt)
      const startedAt =
        Number.isFinite(startedAtNum) && startedAtNum > 0 ? Math.floor(startedAtNum) : Date.now()

      let fetches: ClientRouteFetchItem[] | undefined
      if (Array.isArray(raw.fetches)) {
        const cleanFetches: ClientRouteFetchItem[] = []
        const fetchLimit = Math.min(raw.fetches.length, MAX_FETCHES_PER_ROUTE_TRACE)
        for (let j = 0; j < fetchLimit; j += 1) {
          const fItem = raw.fetches[j]
          if (!fItem || typeof fItem !== 'object') continue
          const f = fItem as {
            traceId?: unknown
            method?: unknown
            path?: unknown
            status?: unknown
            startOffsetMs?: unknown
            durationMs?: unknown
            error?: unknown
          }
          const fPath = sanitizeClientRoutePattern(f.path, 160)
          if (!fPath || isSelfNoiseClientRoute(fPath)) continue
          const fDur = toValidMs(f.durationMs) ?? 0
          const fStart = toValidMs(f.startOffsetMs) ?? 0
          const fMethod = boundHttpMethod(typeof f.method === 'string' ? f.method : 'GET')
          const fTraceId = sanitizeTraceIdentifier(f.traceId) || undefined
          const statusNum = Number(f.status)
          const fStatus =
            Number.isFinite(statusNum) && statusNum >= 0 && statusNum <= 599
              ? Math.floor(statusNum)
              : undefined
          cleanFetches.push({
            ...(fTraceId ? { traceId: fTraceId } : {}),
            method: fMethod,
            path: fPath,
            ...(fStatus !== undefined ? { status: fStatus } : {}),
            startOffsetMs: round2(fStart),
            durationMs: round2(fDur),
            ...(typeof f.error === 'boolean' ? { error: f.error } : {}),
          })
        }
        if (cleanFetches.length > 0) fetches = cleanFetches
      }

      const rawFetchCount = Number(raw.fetchCount)
      const fetchCount = Math.min(
        10_000,
        Math.max(
          fetches?.length ?? 0,
          Number.isFinite(rawFetchCount) && rawFetchCount >= 0 ? Math.floor(rawFetchCount) : 0,
        ),
      )
      const rawErrorCount = Number(raw.errorCount)
      const errorCount = Math.min(
        10_000,
        Math.max(
          fetches ? fetches.filter((f) => f.error || (f.status !== undefined && f.status >= 400)).length : 0,
          Number.isFinite(rawErrorCount) && rawErrorCount >= 0 ? Math.floor(rawErrorCount) : 0,
        ),
      )

      const sample: ClientRouteTraceSample = {
        navId,
        route: routeStr,
        ...(rawPathStr ? { rawPath: rawPathStr } : {}),
        trigger,
        startedAt,
        durationMs: round2(durationMs),
        fetchCount,
        errorCount,
        ...(fetches ? { fetches } : {}),
      }
      this.routeTraces.push(sample)
      this.routeTraceByNavId.set(navId, sample)
      this.rumTotalSamples += 1
      accepted += 1
    }
    return accepted
  }

  getRouteTraces(): ClientRouteTraceSample[] {
    const raw = this.routeTraces.toArrayReverse()
    if (raw.length <= 1) return raw
    const seen = new Set<string>()
    const deduped: ClientRouteTraceSample[] = []
    for (const item of raw) {
      if (seen.has(item.navId)) continue
      seen.add(item.navId)
      deduped.push(this.routeTraceByNavId.get(item.navId) ?? item)
    }
    return deduped
  }

  getRouteTrace(navId: string): ClientRouteTraceSample | undefined {
    const clean = sanitizeTraceIdentifier(navId)
    if (!clean) return undefined
    return this.routeTraceByNavId.get(clean)
  }

  getRelatedTraces(traceId: string, trace?: SlowTraceRecord): SlowTraceRecord[] {
    return this.traceStore.getRelatedTraces(traceId, trace)
  }

  recordRumTelemetry(telemetry: {
    longTasks?: unknown
    marks?: unknown
    slowFetches?: unknown
    routeTraces?: unknown
    route?: string
  }): number {
    let accepted = 0
    const toValidMs = (raw: unknown): number | undefined => {
      const n = Number(raw)
      return Number.isFinite(n) && n >= 0 && n <= 3_600_000 ? n : undefined
    }
    const fallbackRoute = normalizeRumRoute(telemetry.route)

    if (telemetry.longTasks && typeof telemetry.longTasks === 'object' && !Array.isArray(telemetry.longTasks)) {
      const lt = telemetry.longTasks as {
        count?: unknown
        maxMs?: unknown
        totalBlockingMs?: unknown
        samples?: unknown
      }
      const rawCount = Number(lt.count)
      if (Number.isFinite(rawCount) && rawCount > 0 && rawCount <= 100_000) {
        const count = Math.floor(rawCount)
        const maxMs = toValidMs(lt.maxMs) ?? 0
        const tbt = toValidMs(lt.totalBlockingMs) ?? 0
        this.rumLongTaskCount += count
        if (maxMs > this.rumLongTaskMaxMs) this.rumLongTaskMaxMs = maxMs
        this.rumLongTaskBlockingMs += tbt
        this.rumTotalSamples += 1
        accepted += 1
      }
      if (Array.isArray(lt.samples)) {
        const limit = Math.min(lt.samples.length, 10)
        for (let i = 0; i < limit; i += 1) {
          const item = lt.samples[i]
          if (!item || typeof item !== 'object') continue
          const s = item as {
            route?: unknown
            durationMs?: unknown
            blockingMs?: unknown
            script?: unknown
            name?: unknown
            ts?: unknown
          }
          const durationMs = toValidMs(s.durationMs)
          if (durationMs === undefined || durationMs <= 0) continue
          const blockingMs = toValidMs(s.blockingMs) ?? Math.max(0, durationMs - 50)
          const route = typeof s.route === 'string' ? normalizeRumRoute(s.route) : fallbackRoute
          const script = (() => {
            if (typeof s.script !== 'string') return undefined
            const trimmed = boundedTrim(s.script, 256)
            if (!trimmed) return undefined
            const hashIdx = trimmed.indexOf('#')
            const urlPart = (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed).split('?')[0]!.trim()
            const fnPart = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim().slice(0, 48) : ''
            if (!urlPart) return undefined
            const combined = fnPart && /^[A-Za-z0-9_$.<>():-]+$/.test(fnPart) ? `${urlPart}#${fnPart}` : urlPart
            return combined.slice(0, 120)
          })()
          const name = typeof s.name === 'string' ? boundedTrim(s.name, 64) || undefined : undefined
          const ts = typeof s.ts === 'number' && Number.isFinite(s.ts) ? s.ts : Date.now()
          this.rumTopLongTasks.push({
            route,
            durationMs: round2(durationMs),
            blockingMs: round2(blockingMs),
            ...(script ? { script } : {}),
            ...(name ? { name } : {}),
            ts,
          })
        }
        if (this.rumTopLongTasks.length > MAX_RUM_TOP_LONG_TASKS) {
          this.rumTopLongTasks.sort((a, b) => b.durationMs - a.durationMs || b.blockingMs - a.blockingMs || b.ts - a.ts)
          this.rumTopLongTasks.length = MAX_RUM_TOP_LONG_TASKS
        } else if (this.rumTopLongTasks.length > 1) {
          this.rumTopLongTasks.sort((a, b) => b.durationMs - a.durationMs || b.blockingMs - a.blockingMs || b.ts - a.ts)
        }
      }
    }

    if (Array.isArray(telemetry.slowFetches)) {
      const limit = Math.min(telemetry.slowFetches.length, 20)
      for (let i = 0; i < limit; i += 1) {
        const item = telemetry.slowFetches[i]
        if (!item || typeof item !== 'object') continue
        const f = item as {
          path?: unknown
          durationMs?: unknown
          status?: unknown
          route?: unknown
          ts?: unknown
          traceId?: unknown
          navId?: unknown
        }
        const rawPath = typeof f.path === 'string' ? f.path.split('?')[0]?.trim() ?? '' : ''
        if (!rawPath.startsWith('/api/') || rawPath === '/api/ops' || rawPath.startsWith('/api/ops/')) {
          continue
        }
        const durationMs = toValidMs(f.durationMs)
        if (durationMs === undefined || durationMs <= 0) continue
        const statusNum = Number(f.status)
        const status =
          Number.isFinite(statusNum) && statusNum >= 100 && statusNum <= 599 ? Math.floor(statusNum) : undefined
        const route = typeof f.route === 'string' ? normalizeRumRoute(f.route) : fallbackRoute
        const ts = typeof f.ts === 'number' && Number.isFinite(f.ts) ? f.ts : Date.now()
        const traceId = sanitizeTraceIdentifier(f.traceId) || undefined
        const navId = sanitizeTraceIdentifier(f.navId) || undefined
        this.rumSlowFetches.push({
          path: normalizeRumRoute(rawPath, 6),
          durationMs: round2(durationMs),
          ...(status !== undefined ? { status } : {}),
          route,
          ts,
          ...(traceId ? { traceId } : {}),
          ...(navId ? { navId } : {}),
        })
        this.rumTotalSamples += 1
        accepted += 1
      }
      if (this.rumSlowFetches.length > MAX_RUM_SLOW_FETCHES) {
        this.rumSlowFetches.sort((a, b) => b.durationMs - a.durationMs || b.ts - a.ts)
        this.rumSlowFetches.length = MAX_RUM_SLOW_FETCHES
      } else if (this.rumSlowFetches.length > 1) {
        this.rumSlowFetches.sort((a, b) => b.durationMs - a.durationMs || b.ts - a.ts)
      }
    }

    if (telemetry.marks && typeof telemetry.marks === 'object' && !Array.isArray(telemetry.marks)) {
      const marksObj = telemetry.marks as Record<string, unknown>
      let seenMarks = 0
      for (const rawName in marksObj) {
        if (!Object.prototype.hasOwnProperty.call(marksObj, rawName)) continue
        if (seenMarks >= 32) break
        seenMarks += 1
        const rawVal = marksObj[rawName]
        const markName = boundedTrim(rawName, 64)
        if (!markName || !rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue
        const m = rawVal as {
          count?: unknown
          lastMs?: unknown
          p50Ms?: unknown
          p95Ms?: unknown
          maxMs?: unknown
          samples?: unknown
        }

        if (Array.isArray(m.samples)) {
          const validSamples: number[] = []
          let sampleMax = 0
          const limit = Math.min(m.samples.length, 256)
          for (let i = 0; i < limit; i += 1) {
            const v = toValidMs(m.samples[i])
            if (v !== undefined) {
              validSamples.push(v)
              if (v > sampleMax) sampleMax = v
            }
          }
          if (validSamples.length === 0) continue

          let bucket = this.rumMarks.get(markName)
          if (!bucket) {
            bucket = { count: 0, maxMs: 0, samples: new RingBuffer<number>(256) }
            this.rumMarks.set(markName, bucket)
          }
          for (const sample of validSamples) {
            bucket.samples.push(sample)
          }
          bucket.count += validSamples.length
          const declaredMax = toValidMs(m.maxMs) ?? 0
          const effectiveMax = Math.max(sampleMax, declaredMax)
          if (effectiveMax > bucket.maxMs) bucket.maxMs = effectiveMax
          this.rumTotalSamples += 1
          accepted += 1
          continue
        }

        const rawCount = Number(m.count)
        if (!Number.isFinite(rawCount) || rawCount <= 0 || rawCount > 100_000) continue
        const count = Math.floor(rawCount)
        const p50 = toValidMs(m.p50Ms)
        const p95 = toValidMs(m.p95Ms)
        const last = toValidMs(m.lastMs)
        const max = toValidMs(m.maxMs)
        const effectiveMax = max ?? p95 ?? p50 ?? last
        if (effectiveMax === undefined) continue

        let bucket = this.rumMarks.get(markName)
        if (!bucket) {
          bucket = { count: 0, maxMs: 0, samples: new RingBuffer<number>(256) }
          this.rumMarks.set(markName, bucket)
        }
        bucket.count += count
        if (effectiveMax > bucket.maxMs) bucket.maxMs = effectiveMax
        bucket.samples.push(last ?? p50 ?? effectiveMax)
        this.rumTotalSamples += 1
        accepted += 1
      }
    }

    if (telemetry.routeTraces !== undefined) {
      accepted += this.recordRouteTraces(telemetry.routeTraces)
    }

    return accepted
  }

  getRumSnapshot(): RumDiagnosticsSnapshot {
    const metrics: Partial<Record<RumMetricName, RumMetricSummary>> = {}
    for (const [name, bucket] of this.rumMetrics) {
      const arr = bucket.samples.toArray()
      const p50 = computePercentile(arr, 0.5)
      const p75 = computePercentile(arr, 0.75)
      const p95 = computePercentile(arr, 0.95)
      const roundVal = name === 'CLS' ? (v: number) => Math.round(v * 10000) / 10000 : round2
      metrics[name] = {
        count: bucket.count,
        p50: roundVal(p50),
        p75: roundVal(p75),
        p95: roundVal(p95),
        max: roundVal(bucket.max),
        goodRate: bucket.count > 0 ? round2(bucket.goodCount / bucket.count) : 1,
      }
    }
    const byRoute = [...this.rumRoutes.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 20)
      .map((r) => {
        const lcpArr = r.lcp.toArray()
        const inpArr = r.inp.toArray()
        const clsArr = r.cls.toArray()
        const ttfbArr = r.ttfb.toArray()
        return {
          route: r.route,
          count: r.count,
          ...(lcpArr.length > 0 ? { lcpP75Ms: round2(computePercentile(lcpArr, 0.75)) } : {}),
          ...(inpArr.length > 0 ? { inpP75Ms: round2(computePercentile(inpArr, 0.75)) } : {}),
          ...(clsArr.length > 0 ? { clsP75: Math.round(computePercentile(clsArr, 0.75) * 10000) / 10000 } : {}),
          ...(ttfbArr.length > 0 ? { ttfbP75Ms: round2(computePercentile(ttfbArr, 0.75)) } : {}),
        }
      })
    let marksOut: Record<string, RumMarkSummary> | undefined
    if (this.rumMarks.size > 0) {
      marksOut = {}
      for (const [markName, bucket] of this.rumMarks) {
        const arr = bucket.samples.toArray()
        marksOut[markName] = {
          count: bucket.count,
          p50Ms: round2(computePercentile(arr, 0.5)),
          p95Ms: round2(computePercentile(arr, 0.95)),
          maxMs: round2(bucket.maxMs),
        }
      }
    }
    const routeTraces = this.getRouteTraces()
    return {
      totalSamples: this.rumTotalSamples,
      metrics,
      byRoute,
      ...(this.rumLongTaskCount > 0
        ? {
            longTasks: {
              count: this.rumLongTaskCount,
              maxMs: round2(this.rumLongTaskMaxMs),
              totalBlockingMs: round2(this.rumLongTaskBlockingMs),
            },
          }
        : {}),
      ...(marksOut ? { marks: marksOut } : {}),
      ...(this.rumTopLongTasks.length > 0 ? { topLongTasks: this.rumTopLongTasks.slice(0, 20) } : {}),
      ...(this.rumSlowFetches.length > 0 ? { slowFetches: this.rumSlowFetches.slice(0, 20) } : {}),
      ...(routeTraces.length > 0 ? { routeTraces } : {}),
    }
  }

  registerGauge(name: string, fn: () => Record<string, number>): () => void {
    const clean = String(name ?? '').trim()
    if (!clean) return () => {}
    this.gauges.set(clean, fn)
    return () => {
      if (this.gauges.get(clean) === fn) this.gauges.delete(clean)
    }
  }

  registerCacheStat(
    name: string,
    fn: () => { size: number; maxSize: number; hits?: number; misses?: number },
  ): () => void {
    const clean = String(name ?? '').trim()
    if (!clean) return () => {}
    this.cacheStats.set(clean, fn)
    return () => {
      if (this.cacheStats.get(clean) === fn) this.cacheStats.delete(clean)
    }
  }

  private collectAllGauges(): Map<string, number> {
    const flat = new Map<string, number>()
    for (const [group, fn] of this.gauges) {
      try {
        const values = fn()
        if (!values || typeof values !== 'object') continue
        let seen = 0
        for (const key in values) {
          if (!Object.prototype.hasOwnProperty.call(values, key)) continue
          if (seen >= MAX_GAUGE_KEYS_PER_GROUP) break
          seen += 1
          let val: unknown
          try {
            val = values[key]
          } catch {
            continue
          }
          if (typeof val !== 'number' || !Number.isFinite(val)) continue
          flat.set(`${group}.${key}`, val)
          if (!flat.has(key)) flat.set(key, val)
        }
      } catch {
        continue
      }
    }
    return flat
  }

  private readGaugeValue(keys: string[], fallback = 0, flat?: Map<string, number>): number {
    if (flat) {
      for (const k of keys) {
        const val = flat.get(k)
        if (val !== undefined) return val
      }
      return fallback
    }
    let evaluatedGroups: Map<string, Record<string, number> | null> | null = null
    for (const k of keys) {
      const dot = k.indexOf('.')
      if (dot <= 0) continue
      const group = k.slice(0, dot)
      const subKey = k.slice(dot + 1)
      if (!evaluatedGroups) evaluatedGroups = new Map()
      let values = evaluatedGroups.get(group)
      if (values === undefined) {
        const fn = this.gauges.get(group)
        if (!fn) {
          evaluatedGroups.set(group, null)
          continue
        }
        try {
          const res = fn()
          values = res && typeof res === 'object' ? res : null
        } catch {
          values = null
        }
        evaluatedGroups.set(group, values)
      }
      let val: unknown
      try {
        val = values?.[subKey]
      } catch {
        val = undefined
      }
      if (typeof val === 'number' && Number.isFinite(val)) return val
    }
    const map = this.collectAllGauges()
    for (const k of keys) {
      const val = map.get(k)
      if (val !== undefined) return val
    }
    return fallback
  }

  private collectCacheStats(): CacheStatSnapshot[] {
    const out: CacheStatSnapshot[] = []
    for (const [name, fn] of this.cacheStats) {
      try {
        const res = fn()
        const size = Math.max(0, Number(res?.size) || 0)
        const maxSize = Math.max(0, Number(res?.maxSize) || 0)
        const utilization = maxSize > 0 ? round2(size / maxSize) : 0
        const hasHits = typeof res?.hits === 'number' && Number.isFinite(res.hits)
        const hasMisses = typeof res?.misses === 'number' && Number.isFinite(res.misses)
        if (hasHits || hasMisses) {
          const hits = Math.max(0, Math.floor(hasHits ? res.hits! : 0))
          const misses = Math.max(0, Math.floor(hasMisses ? res.misses! : 0))
          const total = hits + misses
          const hitRate = total > 0 ? round2(hits / total) : 0
          out.push({ name, size, maxSize, utilization, hits, misses, hitRate })
        } else {
          out.push({ name, size, maxSize, utilization })
        }
      } catch {
        /* ignore faulty cache stat provider */
      }
    }
    out.sort((a, b) => b.utilization - a.utilization || a.name.localeCompare(b.name))
    return out
  }

  private collectDynamicPrometheusSamples() {
    const runtime = this.runtimeCollector.getRuntimeSnapshot()
    const dbFiles = runtime.dbFiles
    const activeResources = runtime.activeResources ?? this.runtimeCollector.getActiveResourcesSnapshot()
    const now = Date.now()
    const gauges = this.collectAllGauges()
    const httpPerc = computePercentiles(this.httpDurations.toArray())
    const stuckInFlightCount = this.traceStore.getStuckInFlightCount(30_000, now)
    const healthEval = this.evaluateHealth(
      runtime,
      {
        totalRequests: this.httpTotalRequests,
        inFlight: this.traceStore.getInFlightCount(),
        ...(stuckInFlightCount > 0 ? { stuckInFlightCount } : {}),
        error4xx: this.httpError4xx,
        error5xx: this.httpError5xx,
        p50Ms: round2(httpPerc.p50),
        p95Ms: round2(httpPerc.p95),
        p99Ms: round2(httpPerc.p99),
        routes: [],
      },
      {
        connections: this.readGaugeValue(['ws.connections', 'ws_connections'], 0, gauges),
        broadcastFrames: this.wsBroadcastFrames,
        droppedFrames: this.wsDroppedFrames,
        kickedSlowClients: this.wsKickedSlowClients,
        maxBufferedBytes: this.readGaugeValue(['ws.maxBufferedBytes', 'ws.max_buffered_bytes'], 0, gauges),
        lastSweepMs: round2(this.wsLastSweepMs),
      },
      this.sqlProfiler.getSnapshot(),
      this.collectCacheStats(),
      this.getRumSnapshot(),
    )
    const healthStatusValue =
      healthEval.health === 'critical' ? 2 : healthEval.health === 'degraded' ? 1 : 0
    const samples: Array<{ name: string; help?: string; value: number; labels?: Record<string, string> }> = [
      {
        name: 'biu_health_status',
        help: 'Host runtime health status (0=healthy, 1=degraded, 2=critical)',
        value: healthStatusValue,
      },
      { name: 'biu_http_in_flight_requests', help: 'Currently in-flight HTTP requests', value: this.traceStore.getInFlightCount() },
      { name: 'biu_http_in_flight_oldest_ms', help: 'Age in milliseconds of oldest in-flight HTTP request', value: this.traceStore.getOldestInFlightMs(now) },
      { name: 'biu_http_in_flight_stuck_total', help: 'Currently in-flight HTTP requests exceeding 30s', value: this.traceStore.getStuckInFlightCount(30_000, now) },
      { name: 'biu_event_loop_utilization_ratio', help: 'Node.js event loop utilization ratio (0..1)', value: this.runtimeCollector.getEventLoopUtilization() },
      { name: 'biu_process_active_resources_total', help: 'Total active Node.js handles and resources', value: activeResources.total },
      { name: 'biu_sqlite_pool_connections', help: 'Active shared SQLite pool connections', value: dbFiles.poolConnections },
      { name: 'biu_sqlite_pool_refs', help: 'Active shared SQLite handle references', value: dbFiles.poolRefs },
      { name: 'biu_db_file_bytes', help: 'SQLite database file size in bytes', value: dbFiles.biuBytes, labels: { file: 'biu.sqlite' } },
      { name: 'biu_db_file_bytes', help: 'SQLite database file size in bytes', value: dbFiles.biuWalBytes, labels: { file: 'biu.sqlite-wal' } },
      { name: 'biu_db_file_bytes', help: 'SQLite database file size in bytes', value: dbFiles.eventsBytes, labels: { file: 'events.sqlite' } },
      { name: 'biu_db_file_bytes', help: 'SQLite database file size in bytes', value: dbFiles.eventsWalBytes, labels: { file: 'events.sqlite-wal' } },
      ...(dbFiles.workspaceWalBytes
        ? [
            { name: 'biu_db_file_bytes', help: 'SQLite database file size in bytes', value: dbFiles.workspaceWalBytes, labels: { file: 'workspaces-wal' } },
            { name: 'biu_db_file_bytes', help: 'SQLite database file size in bytes', value: dbFiles.maxWorkspaceWalBytes ?? 0, labels: { file: 'workspaces-wal-max' } },
          ]
        : []),
    ]

    for (const [group, fn] of this.gauges) {
      try {
        const values = fn()
        if (!values || typeof values !== 'object') continue
        let seen = 0
        for (const key in values) {
          if (!Object.prototype.hasOwnProperty.call(values, key)) continue
          if (seen >= MAX_GAUGE_KEYS_PER_GROUP) break
          seen += 1
          let value: unknown
          try {
            value = values[key]
          } catch {
            continue
          }
          if (typeof value !== 'number' || !Number.isFinite(value)) continue
          const metricName = sanitizePrometheusName(`biu_${group}_${key}`)
          samples.push({ name: metricName, help: `Registered gauge ${group}.${key}`, value })
        }
      } catch {
        continue
      }
    }

    for (const [name, fn] of this.cacheStats) {
      try {
        const res = fn()
        const size = Math.max(0, Number(res?.size) || 0)
        const maxSize = Math.max(0, Number(res?.maxSize) || 0)
        const utilization = maxSize > 0 ? round2(size / maxSize) : 0
        samples.push({
          name: 'biu_cache_entries',
          help: 'Current entries in bounded caches',
          value: size,
          labels: { cache: name },
        })
        samples.push({
          name: 'biu_cache_utilization_ratio',
          help: 'Bounded cache utilization ratio (size / maxSize)',
          value: utilization,
          labels: { cache: name },
        })
        const hasHits = typeof res?.hits === 'number' && Number.isFinite(res.hits)
        const hasMisses = typeof res?.misses === 'number' && Number.isFinite(res.misses)
        if (hasHits || hasMisses) {
          const hits = Math.max(0, Math.floor(hasHits ? res.hits! : 0))
          const misses = Math.max(0, Math.floor(hasMisses ? res.misses! : 0))
          const total = hits + misses
          samples.push({
            name: 'biu_cache_hit_ratio',
            help: 'Bounded cache hit ratio (hits / (hits + misses))',
            value: total > 0 ? round2(hits / total) : 0,
            labels: { cache: name },
          })
        }
      } catch {
        /* ignore faulty cache stat provider */
      }
    }

    return samples
  }

  private evaluateHealth(
    runtime: DiagnosticsSnapshot['runtime'],
    http: DiagnosticsSnapshot['http'],
    ws: DiagnosticsSnapshot['ws'],
    sqlite: DiagnosticsSnapshot['sqlite'],
    caches: CacheStatSnapshot[],
    rum: RumDiagnosticsSnapshot,
  ): { health: 'healthy' | 'degraded' | 'critical'; healthReasons: string[] } {
    const reasons: string[] = []
    let level: 'healthy' | 'degraded' | 'critical' = 'healthy'

    const bump = (next: 'degraded' | 'critical', reason: string) => {
      reasons.push(reason)
      if (next === 'critical' || level === 'healthy') {
        level = next
      }
    }

    if (runtime.eventLoop.p99Ms >= 250 || runtime.eventLoop.maxMs >= 500) {
      bump('critical', `Event loop stall (p99=${runtime.eventLoop.p99Ms}ms, max=${runtime.eventLoop.maxMs}ms)`)
    } else if (runtime.eventLoop.p95Ms >= 50 || runtime.eventLoop.maxMs >= 100) {
      bump('degraded', `Event loop lag elevated (p95=${runtime.eventLoop.p95Ms}ms, max=${runtime.eventLoop.maxMs}ms)`)
    }

    const elu = runtime.eventLoop.utilization
    if (typeof elu === 'number' && Number.isFinite(elu)) {
      if (elu >= 0.95) {
        bump('critical', `Event loop utilization saturated (${Math.round(elu * 100)}%)`)
      } else if (elu >= 0.85) {
        bump('degraded', `Event loop utilization high (${Math.round(elu * 100)}%)`)
      }
    }

    if (runtime.libuvQueueMs.p95 >= 50) {
      bump('degraded', `libuv threadpool queue delay elevated (p95=${runtime.libuvQueueMs.p95}ms)`)
    }

    const heapLimit = runtime.memory.heapLimitBytes ?? v8.getHeapStatistics().heap_size_limit
    if (heapLimit > 0) {
      const heapRatio = runtime.memory.heapUsedBytes / heapLimit
      if (heapRatio >= 0.9) {
        bump('critical', `V8 heap usage critical (${Math.round(heapRatio * 100)}% of limit)`)
      } else if (heapRatio >= 0.8) {
        bump('degraded', `V8 heap usage high (${Math.round(heapRatio * 100)}% of limit)`)
      }
    }

    if (typeof runtime.memory.heapGrowthMbPerMin === 'number') {
      if (runtime.memory.heapGrowthMbPerMin >= 15) {
        bump('critical', `Rapid V8 heap growth (+${runtime.memory.heapGrowthMbPerMin} MB/min)`)
      } else if (runtime.memory.heapGrowthMbPerMin >= 5) {
        bump('degraded', `Sustained V8 heap growth (+${runtime.memory.heapGrowthMbPerMin} MB/min)`)
      }
    }

    const nativeBytes = runtime.memory.externalBytes + runtime.memory.arrayBuffersBytes
    if (nativeBytes >= 512 * MB) {
      bump('critical', `Native/ArrayBuffer memory critical (${round2(nativeBytes / MB)} MB)`)
    } else if (nativeBytes >= 256 * MB) {
      bump('degraded', `Native/ArrayBuffer memory elevated (${round2(nativeBytes / MB)} MB)`)
    }

    if (runtime.gc.maxPauseMs >= 300) {
      bump('critical', `Severe GC pause detected (max=${runtime.gc.maxPauseMs}ms)`)
    } else if (runtime.gc.maxPauseMs >= 150) {
      bump('degraded', `Long GC pause detected (max=${runtime.gc.maxPauseMs}ms)`)
    }

    const procHealth = runtime.processHealth
    if (procHealth) {
      if (procHealth.uncaughtExceptions > 0) {
        bump('critical', `Uncaught exception(s) observed (${procHealth.uncaughtExceptions})`)
      }
      if (procHealth.unhandledRejections > 0) {
        bump('critical', `Unhandled promise rejection(s) observed (${procHealth.unhandledRejections})`)
      }
      if (procHealth.maxListenersWarnings > 0) {
        bump('critical', `EventEmitter listener leak warnings (${procHealth.maxListenersWarnings})`)
      } else if (procHealth.warnings >= 5) {
        bump('degraded', `Elevated process warnings (${procHealth.warnings})`)
      }
    }

    const activeRes = runtime.activeResources
    if (activeRes) {
      const timeouts = activeRes.byType.Timeout ?? 0
      if (activeRes.total >= 2000 || timeouts >= 1000) {
        bump('critical', `Active handles/resources critical (${activeRes.total} total, ${timeouts} timers)`)
      } else if (activeRes.total >= 500 || timeouts >= 200) {
        bump('degraded', `Active handles/resources elevated (${activeRes.total} total, ${timeouts} timers)`)
      }
    }

    if (sqlite.busyCount >= 10) {
      bump('critical', `Frequent SQLITE_BUSY contention (${sqlite.busyCount} errors)`)
    } else if (sqlite.busyCount > 0) {
      bump('degraded', `SQLITE_BUSY detected (${sqlite.busyCount} errors)`)
    }

    if (sqlite.txMaxMs >= 500) {
      bump('degraded', `Long SQLite transaction detected (max=${sqlite.txMaxMs}ms)`)
    }

    const totalWalBytes =
      runtime.dbFiles.biuWalBytes + runtime.dbFiles.eventsWalBytes + (runtime.dbFiles.workspaceWalBytes ?? 0)
    const maxWsWalBytes = runtime.dbFiles.maxWorkspaceWalBytes ?? 0
    if (totalWalBytes >= 256 * MB || maxWsWalBytes >= 128 * MB) {
      bump('critical', `SQLite WAL bloat critical (${round2(totalWalBytes / MB)} MB)`)
    } else if (totalWalBytes >= 64 * MB || maxWsWalBytes >= 64 * MB) {
      bump('degraded', `SQLite WAL bloat elevated (${round2(totalWalBytes / MB)} MB)`)
    }

    if (http.totalRequests >= 20 && http.error5xx / http.totalRequests >= 0.05) {
      bump('critical', `High HTTP 5xx error rate (${http.error5xx}/${http.totalRequests})`)
    } else if (http.totalRequests >= 10 && http.error5xx / http.totalRequests >= 0.01) {
      bump('degraded', `Elevated HTTP 5xx errors (${http.error5xx}/${http.totalRequests})`)
    }

    if (http.p95Ms >= 500) {
      bump('degraded', `Slow HTTP p95 latency (${http.p95Ms}ms)`)
    }

    const stuckInFlight = http.stuckInFlightCount ?? 0
    if (stuckInFlight >= 10) {
      bump('critical', `Stuck in-flight HTTP requests (${stuckInFlight} >30s)`)
    } else if (stuckInFlight > 0) {
      bump('degraded', `Stuck in-flight HTTP request(s) (${stuckInFlight} >30s)`)
    }

    if (ws.droppedFrames > 0 || ws.kickedSlowClients > 0) {
      bump('degraded', `WS backpressure active (dropped=${ws.droppedFrames}, kicked=${ws.kickedSlowClients})`)
    }

    for (const c of caches) {
      if (c.maxSize > 0 && c.utilization >= 0.95) {
        const churning =
          c.hitRate !== undefined
            ? (c.misses ?? 0) > c.size && c.hitRate < 0.5
            : !c.name.startsWith('obs:')
        if (churning) {
          bump('degraded', `Cache ${c.name} near capacity (${c.size}/${c.maxSize})`)
        }
      }
    }

    const lcp = rum.metrics.LCP
    if (lcp && lcp.count >= 5 && lcp.p75 > 4000) {
      bump('degraded', `Frontend LCP p75 poor (${lcp.p75}ms across ${lcp.count} samples)`)
    }
    const inp = rum.metrics.INP
    if (inp && inp.count >= 5 && inp.p75 > 500) {
      bump('degraded', `Frontend INP p75 poor (${inp.p75}ms across ${inp.count} samples)`)
    }

    return { health: level, healthReasons: reasons }
  }

  getDiagnostics(window: '5m' | '15m' | '60m' = '15m'): DiagnosticsSnapshot & { rum: RumDiagnosticsSnapshot } {
    const now = Date.now()
    const gauges = this.collectAllGauges()
    const runtime = this.runtimeCollector.getRuntimeSnapshot()
    const sqlite = this.sqlProfiler.getSnapshot()
    const caches = this.collectCacheStats()

    const httpPerc = computePercentiles(this.httpDurations.toArray())
    const routes = [...this.httpRoutes.values()]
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

    const oldestInFlightMs = this.traceStore.getOldestInFlightMs(now)
    const stuckInFlightCount = this.traceStore.getStuckInFlightCount(30_000, now)
    const sseConnections = this.readGaugeValue(['sse.active', 'http.sseActive', 'ws.sseConnections'], 0, gauges)

    const http: DiagnosticsSnapshot['http'] = {
      totalRequests: this.httpTotalRequests,
      inFlight: this.traceStore.getInFlightCount(),
      ...(oldestInFlightMs > 0 ? { oldestInFlightMs } : {}),
      ...(stuckInFlightCount > 0 ? { stuckInFlightCount } : {}),
      ...(sseConnections > 0 ? { sseConnections } : {}),
      error4xx: this.httpError4xx,
      error5xx: this.httpError5xx,
      p50Ms: round2(httpPerc.p50),
      p95Ms: round2(httpPerc.p95),
      p99Ms: round2(httpPerc.p99),
      routes,
    }

    const customConnections = this.readGaugeValue(['ws.customConnections'], -1, gauges)
    const pendingChunkBuffers = this.readGaugeValue(['ws.pendingChunkBuffers'], -1, gauges)
    const seqRingFrames = this.readGaugeValue(['ws.seqRingFrames'], -1, gauges)
    const ws: DiagnosticsSnapshot['ws'] = {
      connections: this.readGaugeValue(['ws.connections', 'ws_connections'], 0, gauges),
      broadcastFrames: this.wsBroadcastFrames,
      droppedFrames: this.wsDroppedFrames,
      kickedSlowClients: this.wsKickedSlowClients,
      maxBufferedBytes: this.readGaugeValue(['ws.maxBufferedBytes', 'ws.max_buffered_bytes'], 0, gauges),
      lastSweepMs: round2(this.wsLastSweepMs),
      ...(customConnections >= 0 ? { customConnections } : {}),
      ...(pendingChunkBuffers >= 0 ? { pendingChunkBuffers } : {}),
      ...(seqRingFrames >= 0 ? { seqRingFrames } : {}),
    }

    const llmTtftArr = this.llmTtftSamples.toArray()
    const llmInFlight = this.readGaugeValue(['llm.inFlight', 'llmInFlight'], -1, gauges)
    const mcpInFlightConnects = this.readGaugeValue(['mcp.inFlightConnects'], -1, gauges)
    const mcpInFlightCalls = this.readGaugeValue(['mcp.inFlightCalls'], -1, gauges)
    const lspActive = this.readGaugeValue(['lsp.activeProcesses'], -1, gauges)
    const lspSessions = this.readGaugeValue(['lsp.sessions'], -1, gauges)
    const lspPendingRpc = this.readGaugeValue(['lsp.pendingRpc'], -1, gauges)
    const approvalsPending = this.readGaugeValue(['approvals.pending'], -1, gauges)

    const agentAndRuntime: DiagnosticsSnapshot['agentAndRuntime'] = {
      activeAgents: this.readGaugeValue(['agents.activeAgents', 'agents.active', 'agent.activeAgents', 'activeAgents'], 0, gauges),
      activeSubagents: this.readGaugeValue(['agents.activeSubagents', 'subagents.active', 'activeSubagents'], 0, gauges),
      queuedInbox: this.readGaugeValue(['agents.queuedInbox', 'inbox.queued', 'queuedInbox'], 0, gauges),
      sessionCacheEntries: this.readGaugeValue(['sessions.cacheEntries', 'session-store.entries', 'sessions.entries', 'sessionCacheEntries'], 0, gauges),
      sessionCacheBytes: this.readGaugeValue(['sessions.cacheBytes', 'session-store.bytes', 'sessions.bytes', 'sessionCacheBytes'], 0, gauges),
      llm: {
        requests: this.llmRequests,
        errors: this.llmErrors,
        timeouts: this.llmTimeouts,
        ttftP50Ms: round2(computePercentile(llmTtftArr, 0.5)),
        ttftP95Ms: round2(computePercentile(llmTtftArr, 0.95)),
        ...(llmInFlight >= 0 ? { inFlight: llmInFlight } : {}),
      },
      subprocess: {
        active: this.readGaugeValue(['subprocess.active', 'subprocessActive'], 0, gauges),
        limit: this.readGaugeValue(['subprocess.limit', 'subprocessLimit'], 0, gauges),
        queued: this.readGaugeValue(['subprocess.queued', 'subprocessQueued'], 0, gauges),
        queueWaitP95Ms: round2(computePercentile(this.subprocessQueueWaitSamples.toArray(), 0.95)),
      },
      jobs: {
        active: this.readGaugeValue(['jobs.active', 'jobsActive'], 0, gauges),
        retained: this.readGaugeValue(['jobs.retained', 'jobsRetained'], 0, gauges),
      },
      webCurl: {
        active: this.readGaugeValue(['web.active', 'webCurl.active', 'webActive'], 0, gauges),
        queued: this.readGaugeValue(['web.queued', 'webCurl.queued', 'webQueued'], 0, gauges),
        timeouts: this.webTimeouts,
      },
      mcp: {
        connections: this.readGaugeValue(['mcp.connections', 'mcp.activeConnections', 'mcpConnections'], 0, gauges),
        calls: this.mcpCalls,
        errors: this.mcpErrors,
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

    const rum = this.getRumSnapshot()
    const outbound = this.outboundTracker.getSnapshot()
    const timeseries = this.runtimeCollector.getTimeseries(window, now)
    const slowTraces = this.traceStore.getSlowTraces()
    const recentTraces = this.traceStore.getRecentTraces()
    const routeTraces = this.getRouteTraces()
    const stallSnapshots = this.runtimeCollector.getStallSnapshots()
    const recentLogs = this.recentLogs.toArrayReverse()
    const clientErrors = this.clientErrors.toArrayReverse()
    const { health, healthReasons } = this.evaluateHealth(runtime, http, ws, sqlite, caches, rum)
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
    if (this.workspaceAgentProviders.size > 0) {
      this.syncWorkspaceAgents(now)
    }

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
      hotWorkspaces: this.tenantHotspots.getTopWorkspaces(20, windowMinutes, now),
      caches,
      profiler: {
        cpuProfiling: this.profiler.isCpuProfiling(),
        heapSpaces: this.profiler.getHeapSpaces(),
      },
      outbound,
      rum,
      ...(diagnosticsInsights.length > 0 ? { diagnosticsInsights } : {}),
      recentLogs,
      clientErrors,
    }
  }

  renderPrometheusMetrics(): Promise<string> {
    return this.registry.renderPrometheus()
  }

  getTrace(traceId: string): SlowTraceRecord | undefined {
    return this.traceStore.getTraceById(traceId)
  }

  captureCpuProfile(durationSec?: number): Promise<Record<string, unknown>> {
    return this.profiler.captureCpuProfile(durationSec)
  }

  isCpuProfiling(): boolean {
    return this.profiler.isCpuProfiling()
  }

  explainSql(sql: string, workspaceId?: string): SqlExplainResult | Promise<SqlExplainResult> {
    const effectiveWsId = workspaceId?.trim() || currentRequestWorkspaceId().trim() || undefined
    const sqlDriver = getSqlDriverPort(this.ctx)
    if (sqlDriver) {
      return executeExplainPlanAsync(sqlDriver, sql, effectiveWsId)
    }
    return executeSqliteExplainPlan(sql, effectiveWsId)
  }

  reset(): void {
    this.registry.reset()
    this.sqlProfiler.reset()
    this.traceStore.reset()
    this.outboundTracker.reset()
    this.runtimeCollector.reset()
    this.tenantHotspots.reset()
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
    this.rumMetrics.clear()
    this.rumRoutes.clear()
    this.rumMarks.clear()
    this.rumTopLongTasks = []
    this.rumSlowFetches = []
    this.routeTraces.clear()
    this.routeTraceByNavId.clear()
    this.rumLongTaskCount = 0
    this.rumLongTaskMaxMs = 0
    this.rumLongTaskBlockingMs = 0
    this.rumTotalSamples = 0
    this.recentLogs.clear()
    this.clientErrors.clear()
    this.trackedLogScopes.clear()
    this.trackedClientErrorSources.clear()
    this.trackedProcessWarningNames.clear()
    this.trackedLlmProviders.clear()
    this.manualWorkspaceAgents = {}
  }
}

export interface WorkerMetricsServerHandle {
  server: Server
  port(): number | null
  close(): Promise<void>
}

export function startWorkerMetricsServer(
  ctx: Context,
  obs: Pick<ObservabilityService, 'renderPrometheusMetrics'>,
  opts: { port: number; host?: string },
): WorkerMetricsServerHandle {
  const host = opts.host?.trim() || String(process.env.BIU_WORKER_METRICS_HOST ?? '').trim() || '127.0.0.1'
  let listeningPort: number | null = null
  let closed = false

  const server = createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase()
      let url: URL
      try {
        url = new URL(req.url ?? '/', 'http://localhost')
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: 'bad request' }))
        return
      }

      if (method === 'GET' && url.pathname === '/healthz') {
        const payload = Buffer.from(JSON.stringify({ ok: true, profile: getRuntimePolicy().profile }), 'utf8')
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(payload.length),
          'cache-control': 'no-store',
        })
        res.end(payload)
        return
      }

      if (method === 'GET' && url.pathname === '/metrics') {
        const queryToken = String(url.searchParams.get('token') ?? '').trim()
        const { allowed, configuredToken } = authorizeMetricsTokenOrLoopback(req, queryToken)

        if (!allowed) {
          const errPayload = Buffer.from(
            JSON.stringify({ error: configuredToken ? 'Unauthorized: invalid or missing metrics token' : 'Unauthorized' }),
            'utf8',
          )
          res.writeHead(401, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(errPayload.length),
            'cache-control': 'no-store',
          })
          res.end(errPayload)
          return
        }

        const promPayload = Buffer.from(await obs.renderPrometheusMetrics(), 'utf8')
        res.writeHead(200, {
          'content-type': 'text/plain; version=0.0.4; charset=utf-8',
          'content-length': String(promPayload.length),
          'cache-control': 'no-store',
        })
        res.end(promPayload)
        return
      }

      const notFound = Buffer.from(JSON.stringify({ error: 'not found' }), 'utf8')
      res.writeHead(404, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(notFound.length),
        'cache-control': 'no-store',
      })
      res.end(notFound)
    })().catch((error) => {
      ctx.logger?.('observability')?.warn(`worker metrics request error: ${String(error)}`)
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'internal error' }))
      }
    })
  })

  server.on('error', (err) => {
    ctx.logger?.('observability')?.warn(`worker metrics server error on ${host}:${opts.port}: ${String(err)}`)
  })

  server.listen(opts.port, host, () => {
    const addr = server.address()
    listeningPort = addr && typeof addr !== 'string' ? addr.port : opts.port
    ctx.logger?.('observability')?.info(`worker metrics listening on http://${host}:${listeningPort}/metrics`)
  })
  server.unref?.()

  const close = (): Promise<void> => {
    if (closed) return Promise.resolve()
    closed = true
    listeningPort = null
    return new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
    })
  }

  return {
    server,
    port: () => listeningPort,
    close,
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
    try {
      return Boolean(ctx.get('http' as never))
    } catch {
      return false
    }
  }

  if (configuredWorkerPort !== null && !hasHttpMounted()) {
    ctx.effect(() => {
      if (!hasHttpMounted()) {
        workerHandle = startWorkerMetricsServer(ctx, obs, { port: configuredWorkerPort })
      }
      return () => stopWorkerServer()
    }, 'observability.worker-metrics')
  }

  ctx.inject(['http'], (httpCtx) => {
    void stopWorkerServer()
    const http = httpCtx.get('http' as never) as HttpRouteRegistrar | undefined
    if (http) {
      registerObservabilityRoutes(httpCtx, http, obs)
    }
  })
}
