import type {
  DiagnosticsClientErrorItem,
  DiagnosticsServerLogItem,
  DiagnosticsSnapshot,
  SqlExplainResult,
} from './diagnostics.ts'
import type {
  OutboundFetchInput,
  RequestTraceContext,
  TraceKind,
  TraceSpanRecord,
} from './observability-types.ts'

export interface ObservabilityPort {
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
  ): Promise<T> | T
  currentTrace(): RequestTraceContext | undefined
  runWithObsContext?<T>(label: string, fn: () => T): T
  currentObsContext?(): string | null
  recordSpan?(span: Omit<TraceSpanRecord, 'spanId'> & { spanId?: string }): void
  recordAuthMs(ms: number): void
  recordCompressMs(ms: number): void
  markTraceStreaming?(): void
  recordOutboundFetch?(entry: OutboundFetchInput): void
  setTraceWorkspace(workspaceId: string): void
  setWorkspaceAgents?(byWorkspace: Record<string, number>): void
  registerWorkspaceAgentsProvider?(fn: () => Record<string, number>): () => void
  recordHttpFinish(info: {
    method: string
    pattern: string
    status: number
    totalMs: number
    workspaceId?: string
  }): void
  recordWsEvent(event: 'broadcast' | 'drop' | 'kick', count?: number, workspaceId?: string): void
  recordWsSweep(ms: number): void
  recordLlmMetric(info: {
    ttftMs?: number
    totalMs?: number
    error?: boolean
    timeout?: boolean
    provider?: string
    model?: string
    inputTokens?: number
    outputTokens?: number
  }): void
  recordSubprocessQueueWait(waitMs: number): void
  recordWebEvent(event: 'timeout'): void
  recordMcpCall(info: {
    error?: boolean
    toolName?: string
    serverName?: string
    durationMs?: number
  }): void
  recordLogEvent?(entry: Omit<DiagnosticsServerLogItem, 'ts'> & { ts?: number }): void
  recordClientErrors?(
    errors: ReadonlyArray<Omit<DiagnosticsClientErrorItem, 'ts' | 'level'> & { ts?: number; level?: 'warn' | 'error' }>,
  ): number
  recordProcessEvent?(
    kind: 'unhandledRejection' | 'uncaughtException' | 'warning',
    detail?: { name?: string; message?: string },
  ): void
  registerGauge(name: string, fn: () => Record<string, number>): () => void
  registerCacheStat(
    name: string,
    fn: () => { size: number; maxSize: number; hits?: number; misses?: number },
  ): () => void
  getDiagnostics(window?: '5m' | '15m' | '60m'): DiagnosticsSnapshot
  renderPrometheusMetrics(): Promise<string>
  explainSql?(sql: string, workspaceId?: string): SqlExplainResult | Promise<SqlExplainResult>
}
