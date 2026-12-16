// ============================================================================
// Runtime Observability Trace, Outbound & Cache Metric Types
// ============================================================================

export interface SqlMetricEvent {
  sql: string
  op: 'get' | 'all' | 'run' | 'exec' | 'tx' | 'iterate'
  durationMs: number
  rows?: number
  errorCode?: string | number
  isBeginTx?: boolean
  isEndTx?: boolean
}

export interface OutboundFetchInput {
  method: string
  url: string
  status: number
  durationMs: number
  error?: string
}

export interface OutboundTraceCall {
  method: string
  target: string
  status: number
  durationMs: number
  error?: string
}

export interface OutboundTargetSummary {
  method: string
  target: string
  count: number
  errors: number
  p95Ms: number
  maxMs: number
}

export interface OutboundDiagnosticsSnapshot {
  totalRequests: number
  errors: number
  timeouts: number
  p50Ms: number
  p95Ms: number
  topTargets: OutboundTargetSummary[]
}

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

export type TraceKind = 'http' | 'agent' | 'ws' | 'task'

export interface TraceSpanRecord {
  spanId: string
  parentSpanId?: string
  kind: TraceSpanKind
  name: string
  startOffsetMs: number
  durationMs: number
  status: 'ok' | 'error'
  meta?: Record<string, string | number | boolean>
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

export interface RequestTraceContext {
  traceId: string
  startedAt: number
  method: string
  pattern: string
  workspaceId: string
  parentTraceId?: string
  clientRoute?: string
  kind?: TraceKind
  authMs: number
  sqlMs: number
  sqlCount: number
  compressMs: number
  topSql: Array<{ fingerprint: string; durationMs: number }>
  outboundMs?: number
  outboundCount?: number
  topOutbound?: OutboundTraceCall[]
  spans?: TraceSpanRecord[]
  spanCount?: number
}

export interface CacheStatSnapshot {
  name: string
  size: number
  maxSize: number
  utilization: number
  hits?: number
  misses?: number
  hitRate?: number
}
