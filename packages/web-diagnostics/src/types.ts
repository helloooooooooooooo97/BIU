import type { DiagnosticsTab, OpenObservabilityTabDetail } from './target.ts'

export type { DiagnosticsTab, OpenObservabilityTabDetail }
export type DiagnosticsWindow = '5m' | '15m' | '60m'
export type DiagnosticsRefreshInterval = 0 | 2000 | 5000
export type DiagnosticsHealth = 'healthy' | 'degraded' | 'critical'

export type TraceSpanKind =
  | 'auth'
  | 'sql'
  | 'outbound'
  | 'llm'
  | 'mcp'
  | 'subprocess'
  | 'compress'
  | 'ws'
  | 'storage'
  | 'handler'

export interface DiagnosticsTraceSpan {
  spanId: string
  parentSpanId?: string
  kind: TraceSpanKind
  name: string
  startOffsetMs: number
  durationMs: number
  status: 'ok' | 'error'
  meta?: Record<string, string | number | boolean>
}

export interface SqlExplainStep {
  id: number
  parent: number
  detail: string
  isFullScan: boolean
  usesIndex: boolean
  usesTempBTree: boolean
}

export interface SqlExplainResult {
  normalizedSql: string
  preparedSql: string
  steps: SqlExplainStep[]
  summary: {
    hasFullScan: boolean
    hasTempBTree: boolean
    indexCount: number
  }
}

export interface V8CpuProfileCallFrame {
  functionName: string
  scriptId?: string | number
  url?: string
  lineNumber?: number
  columnNumber?: number
}

export interface V8CpuProfileNode {
  id: number
  callFrame: V8CpuProfileCallFrame
  hitCount?: number
  children?: number[]
}

export interface V8CpuProfile {
  nodes: V8CpuProfileNode[]
  startTime: number
  endTime: number
  samples?: number[]
  timeDeltas?: number[]
}

export interface CapturedCpuProfileBundle {
  filename: string
  profile: V8CpuProfile | null
  rawText: string
}

export interface ClientRouteFetchItem {
  traceId?: string
  method: string
  path: string
  status?: number
  startOffsetMs: number
  durationMs: number
  error?: boolean
}

export interface ClientRouteTraceSample {
  navId: string
  route: string
  rawPath?: string
  trigger: 'initial' | 'push' | 'replace' | 'popstate' | 'action'
  startedAt: number
  durationMs: number
  fetchCount: number
  errorCount: number
  fetches?: ClientRouteFetchItem[]
}


export interface DiagnosticsTimeseriesPoint {
  ts: number
  elP95Ms: number
  elMaxMs: number
  elUtilization?: number
  libuvMs: number
  heapUsedMb: number
  rssMb: number
  httpRps: number
  httpP95Ms: number
  wsConnections: number
  sqlQps: number
  activeAgents: number
}

export interface DiagnosticsHttpRoute {
  method: string
  pattern: string
  count: number
  errors: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
}

export interface DiagnosticsSlowSqlItem {
  fingerprint: string
  count: number
  totalMs: number
  avgMs: number
  p95Ms: number
  maxMs: number
  busyCount: number
  lastRoute: string
  lastSeenAt: number
}

export interface DiagnosticsHotSqlItem {
  fingerprint: string
  count: number
  totalMs: number
  avgMs: number
  maxMs: number
  lastRoute: string
  lastSeenAt: number
}

export type RumMetricName = 'LCP' | 'INP' | 'CLS' | 'TTFB' | 'FCP'
export type RumRating = 'good' | 'needs-improvement' | 'poor'

export interface RumMetricSummary {
  count: number
  p50: number
  p75: number
  p95: number
  max: number
  goodRate: number
}

export interface RumRouteSummary {
  route: string
  count: number
  lcpP75Ms?: number
  inpP75Ms?: number
  clsP75?: number
  ttfbP75Ms?: number
}

export interface RumLongTasksSummary {
  count: number
  maxMs: number
  totalBlockingMs: number
}

export interface RumLongTaskSample {
  route: string
  durationMs: number
  blockingMs: number
  script?: string
  name?: string
  ts: number
}

export interface RumSlowFetchSample {
  path: string
  durationMs: number
  status?: number
  route: string
  ts: number
  traceId?: string
  navId?: string
}

export interface RumMarkSummary {
  count: number
  p50Ms: number
  p95Ms: number
  maxMs: number
}

export interface RumDiagnosticsSnapshot {
  totalSamples: number
  metrics: Partial<Record<RumMetricName, RumMetricSummary>>
  byRoute: RumRouteSummary[]
  longTasks?: RumLongTasksSummary
  marks?: Record<string, RumMarkSummary>
  topLongTasks?: RumLongTaskSample[]
  slowFetches?: RumSlowFetchSample[]
  routeTraces?: ClientRouteTraceSample[]
}

export interface DiagnosticsOutboundCall {
  method: string
  target: string
  status: number
  durationMs: number
  error?: string
}

export interface DiagnosticsOutboundTarget {
  method: string
  target: string
  count: number
  errors: number
  p95Ms: number
  maxMs: number
}

export interface DiagnosticsOutboundSnapshot {
  totalRequests: number
  errors: number
  timeouts: number
  p50Ms: number
  p95Ms: number
  topTargets: DiagnosticsOutboundTarget[]
}

export interface DiagnosticsInsight {
  id: string
  severity: 'warn' | 'critical' | 'info'
  title: string
  detail: string
}

export interface DiagnosticsTraceItem {
  traceId: string
  ts: number
  method: string
  pattern: string
  status: number
  workspaceId: string
  totalMs: number
  authMs: number
  sqlMs: number
  sqlCount: number
  compressMs: number
  nPlusOne: boolean
  topSql: Array<{ fingerprint: string; durationMs: number }>
  outboundMs?: number
  outboundCount?: number
  topOutbound?: DiagnosticsOutboundCall[]
  parentTraceId?: string
  clientRoute?: string
  kind?: 'http' | 'agent' | 'ws' | 'task'
  spans?: DiagnosticsTraceSpan[]
  spanCount?: number
}

export interface DiagnosticsTraceLookupPayload {
  trace?: DiagnosticsTraceItem | null
  relatedTraces?: DiagnosticsTraceItem[]
  routeTrace?: ClientRouteTraceSample
}

export interface DiagnosticsStallSnapshot {
  ts: number
  lagMs: number
  activeSql: string | null
  inFlightCount: number
  inFlightRoutes: string[]
  heapUsedMb: number
  activeAgents: number
  subprocessActive: number
  activeTasks?: string[]
  recentSqlCount?: number
  recentTopSql?: Array<{ fingerprint: string; count: number; totalMs: number }>
}

export interface DiagnosticsHotWorkspace {
  workspaceId: string
  httpRequests: number
  sqlCount: number
  sqlTotalMs: number
  wsBroadcasts: number
  activeAgents: number
}

export interface DiagnosticsCacheEntry {
  name: string
  size: number
  maxSize: number
  utilization: number
  hits?: number
  misses?: number
  hitRate?: number
}

export interface DiagnosticsHeapSpace {
  name: string
  usedBytes: number
  sizeBytes: number
  availableBytes: number
}

export interface DiagnosticsServerLogItem {
  ts: number
  level: 'warn' | 'error'
  scope: string
  message: string
  traceId?: string
  workspaceId?: string
}

export interface DiagnosticsClientErrorItem {
  ts: number
  level: 'warn' | 'error'
  source: string
  message: string
  stack?: string
  route?: string
  traceId?: string
  navId?: string
}

export interface DiagnosticsSnapshot {
  ts: number
  window: DiagnosticsWindow
  health: DiagnosticsHealth
  healthReasons: string[]
  runtime: {
    profile: string
    nodeVersion: string
    pid: number
    uptimeSec: number
    uvThreadpoolSize: number
    eventLoop: { p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number; utilization?: number }
    libuvQueueMs: { latest: number; p95: number; max: number }
    memory: {
      rssBytes: number
      heapUsedBytes: number
      heapTotalBytes: number
      externalBytes: number
      arrayBuffersBytes: number
      heapLimitBytes?: number
      heapUsageRatio?: number
      heapGrowthMbPerMin?: number
      rssGrowthMbPerMin?: number
    }
    gc: {
      count: number
      totalPauseMs: number
      maxPauseMs: number
      byKind: Record<string, { count: number; totalMs: number }>
    }
    cpu: { userMs: number; systemMs: number }
    dbFiles: {
      biuBytes: number
      biuWalBytes: number
      eventsBytes: number
      eventsWalBytes: number
      poolConnections: number
      poolRefs: number
      workspaceWalBytes?: number
      maxWorkspaceWalBytes?: number
    }
    activeResources?: {
      total: number
      byType: Record<string, number>
    }
    processHealth?: {
      unhandledRejections: number
      uncaughtExceptions: number
      warnings: number
      maxListenersWarnings: number
      lastWarning?: string
      lastRejection?: string
    }
  }
  timeseries: DiagnosticsTimeseriesPoint[]
  http: {
    totalRequests: number
    inFlight: number
    oldestInFlightMs?: number
    stuckInFlightCount?: number
    sseConnections?: number
    error4xx: number
    error5xx: number
    p50Ms: number
    p95Ms: number
    p99Ms: number
    routes: DiagnosticsHttpRoute[]
  }
  ws: {
    connections: number
    broadcastFrames: number
    droppedFrames: number
    kickedSlowClients: number
    maxBufferedBytes: number
    lastSweepMs: number
    customConnections?: number
    pendingChunkBuffers?: number
    seqRingFrames?: number
  }
  sqlite: {
    totalQueries: number
    slowQueryCount: number
    busyCount: number
    txCount: number
    txMaxMs: number
    txP95Ms: number
    activeSql: string | null
    topSlowSql: DiagnosticsSlowSqlItem[]
    topHotSql?: DiagnosticsHotSqlItem[]
  }
  agentAndRuntime: {
    activeAgents: number
    activeSubagents: number
    queuedInbox: number
    sessionCacheEntries: number
    sessionCacheBytes: number
    llm: { requests: number; errors: number; timeouts: number; ttftP50Ms: number; ttftP95Ms: number; inFlight?: number }
    subprocess: { active: number; limit: number; queued: number; queueWaitP95Ms: number }
    jobs: { active: number; retained: number }
    webCurl: { active: number; queued: number; timeouts: number }
    mcp: { connections: number; calls: number; errors: number; inFlightConnects?: number; inFlightCalls?: number }
    lsp?: { activeProcesses: number; sessions: number; pendingRpc: number }
    approvals?: { pending: number }
  }
  slowTraces: DiagnosticsTraceItem[]
  recentTraces?: DiagnosticsTraceItem[]
  routeTraces?: ClientRouteTraceSample[]
  stallSnapshots: DiagnosticsStallSnapshot[]
  hotWorkspaces: DiagnosticsHotWorkspace[]
  caches: DiagnosticsCacheEntry[]
  profiler: {
    cpuProfiling: boolean
    heapSpaces: DiagnosticsHeapSpace[]
  }
  outbound?: DiagnosticsOutboundSnapshot
  rum?: RumDiagnosticsSnapshot
  diagnosticsInsights?: DiagnosticsInsight[]
  recentLogs?: DiagnosticsServerLogItem[]
  clientErrors?: DiagnosticsClientErrorItem[]
}

export const HEALTH_TONES: Record<DiagnosticsHealth, 'ok' | 'warn' | 'danger'> = {
  healthy: 'ok',
  degraded: 'warn',
  critical: 'danger',
}

export function formatMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—'
  if (ms >= 10_000) return `${(ms / 1000).toFixed(1)}s`
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`
  if (ms >= 100) return `${Math.round(ms)}ms`
  if (ms >= 10) return `${ms.toFixed(1)}ms`
  return `${ms.toFixed(2)}ms`
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return '—'
  const abs = Math.abs(bytes)
  if (abs >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (abs >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (abs >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${Math.round(bytes)} B`
}

export function formatCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (Math.abs(value) >= 10_000) return `${(value / 1000).toFixed(1)}k`
  return Math.round(value).toLocaleString('en-US')
}

export function formatRate(value: number | null | undefined, unit = '/s'): string {
  if (value == null || !Number.isFinite(value)) return '—'
  if (value >= 100) return `${Math.round(value)}${unit}`
  if (value >= 10) return `${value.toFixed(1)}${unit}`
  return `${value.toFixed(2)}${unit}`
}

export function formatUptime(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return '—'
  const total = Math.floor(sec)
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (days > 0) return `${days}d ${hours}h ${mins}m`
  if (hours > 0) return `${hours}h ${mins}m`
  if (mins > 0) return `${mins}m ${secs}s`
  return `${secs}s`
}

export function formatClock(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '—'
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export function formatPercent(ratio: number | null | undefined): string {
  if (ratio == null || !Number.isFinite(ratio)) return '—'
  return `${Math.round(Math.max(0, ratio) * 100)}%`
}

export function formatCls(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return value.toFixed(3)
}
