import type {
  CacheStatSnapshot,
  ClientRouteTraceSample,
  OutboundDiagnosticsSnapshot,
  OutboundTraceCall,
  TraceKind,
  TraceSpanRecord,
} from './observability-types.ts'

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

export interface DiagnosticsInsight {
  id: string
  severity: 'warn' | 'critical' | 'info'
  title: string
  detail: string
}

export interface HotSqlEntry {
  fingerprint: string
  count: number
  totalMs: number
  avgMs: number
  maxMs: number
  lastRoute: string
  lastSeenAt: number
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
  window: '5m' | '15m' | '60m'
  health: 'healthy' | 'degraded' | 'critical'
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
    gc: { count: number; totalPauseMs: number; maxPauseMs: number; byKind: Record<string, { count: number; totalMs: number }> }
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
    activeResources?: { total: number; byType: Record<string, number> }
    processHealth?: {
      unhandledRejections: number
      uncaughtExceptions: number
      warnings: number
      maxListenersWarnings: number
      lastWarning?: string
      lastRejection?: string
    }
  }
  timeseries: Array<{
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
  }>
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
    routes: Array<{
      method: string
      pattern: string
      count: number
      errors: number
      errors4xx?: number
      errors5xx?: number
      p50Ms: number
      p95Ms: number
      p99Ms: number
      maxMs: number
    }>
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
    topSlowSql: Array<{ fingerprint: string; count: number; totalMs: number; avgMs: number; p95Ms: number; maxMs: number; busyCount: number; lastRoute: string; lastSeenAt: number }>
    topHotSql?: HotSqlEntry[]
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
  slowTraces: Array<{
    traceId: string
    ts: number
    method: string
    pattern: string
    status: number
    workspaceId: string
    parentTraceId?: string
    clientRoute?: string
    kind?: TraceKind
    totalMs: number
    authMs: number
    sqlMs: number
    sqlCount: number
    compressMs: number
    nPlusOne: boolean
    topSql: Array<{ fingerprint: string; durationMs: number }>
    outboundMs?: number
    outboundCount?: number
    topOutbound?: OutboundTraceCall[]
    spans?: TraceSpanRecord[]
    spanCount?: number
  }>
  recentTraces?: Array<{
    traceId: string
    ts: number
    method: string
    pattern: string
    status: number
    workspaceId: string
    parentTraceId?: string
    clientRoute?: string
    kind?: TraceKind
    totalMs: number
    authMs: number
    sqlMs: number
    sqlCount: number
    compressMs: number
    nPlusOne: boolean
    topSql: Array<{ fingerprint: string; durationMs: number }>
    outboundMs?: number
    outboundCount?: number
    topOutbound?: OutboundTraceCall[]
    spans?: TraceSpanRecord[]
    spanCount?: number
  }>
  routeTraces?: ClientRouteTraceSample[]
  stallSnapshots: Array<{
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
  }>
  hotWorkspaces: Array<{
    workspaceId: string
    httpRequests: number
    sqlCount: number
    sqlTotalMs: number
    wsBroadcasts: number
    activeAgents: number
  }>
  caches: CacheStatSnapshot[]
  profiler: {
    cpuProfiling: boolean
    heapSpaces: Array<{ name: string; usedBytes: number; sizeBytes: number; availableBytes: number }>
  }
  outbound?: OutboundDiagnosticsSnapshot
  rum?: RumDiagnosticsSnapshot
  diagnosticsInsights?: DiagnosticsInsight[]
  recentLogs?: DiagnosticsServerLogItem[]
  clientErrors?: DiagnosticsClientErrorItem[]
}
