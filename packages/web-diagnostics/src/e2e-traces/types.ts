import type {
  ClientRouteFetchItem,
  ClientRouteTraceSample,
  DiagnosticsClientErrorItem,
  DiagnosticsServerLogItem,
  DiagnosticsSnapshot,
  DiagnosticsTraceItem,
  DiagnosticsTraceSpan,
} from '../types.ts'

export type E2eFilterMode = 'all' | 'slow' | 'errors' | 'sql' | 'agent'

export const FILTER_MODES: readonly E2eFilterMode[] = ['all', 'slow', 'errors', 'sql', 'agent']
export const SLOW_ROUTE_LATENCY_MS = 300
export const MIN_LEFT_PANE_WIDTH = 220
export const MAX_LEFT_PANE_WIDTH = 480
export const DEFAULT_LEFT_PANE_WIDTH = 310
export const SYNTHETIC_CLOCK_DRIFT_MS = 86_400_000

export interface JoinedFetchRow {
  key: string
  fetch: ClientRouteFetchItem
  clientDurationMs: number
  effectiveDurationMs: number
  trailingAsync?: boolean
  trace?: DiagnosticsTraceItem
  spans: DiagnosticsTraceSpan[]
  synthesizedSpans: boolean
}

export interface E2eTimelineEntry {
  id: string
  kind: 'route' | 'unlinked'
  routeGroup: string
  navId?: string
  route: string
  rawPath?: string
  trigger: ClientRouteTraceSample['trigger'] | 'direct'
  startedAt: number
  clientDurationMs?: number
  durationMs: number
  fetchRows: JoinedFetchRow[]
  linkedTraces: DiagnosticsTraceItem[]
  derivedAgentTraces: DiagnosticsTraceItem[]
  serverLogs: DiagnosticsServerLogItem[]
  clientErrors: DiagnosticsClientErrorItem[]
  totalApiCount: number
  totalSqlCount: number
  totalSqlMs: number
  errorCount: number
  hasSlow: boolean
  hasSql: boolean
  hasAgent: boolean
}

export interface E2eDatasetSnapshot {
  entries: E2eTimelineEntry[]
  linkedBackendTraceCount: number
  totalBackendCount: number
}

export interface ClearSessionWatermark {
  clearedAfterTs: number
  maxEntryTsAtClear: number
  clearedIds: ReadonlySet<string>
}

export interface WaterfallHoverBarInfo {
  title: string
  badge: string
  startMs: number
  durationMs: number
  sharePct: number
  isCritical?: boolean
}

export interface WaterfallZoomState {
  entryId: string
  startMs: number
  endMs: number
}

export interface E2eRouteAggregationRow {
  route: string
  visits: number
  p50Ms: number
  p95Ms: number
  avgApiPerNav: number
  avgSqlPerNav: number
  maxSqlPerNav: number
  avgSqlMsPerNav: number
  totalSqlCount: number
  errorVisits: number
}

export type InspectedNode =
  | { kind: 'entry' }
  | { kind: 'fetch'; fetchKey: string }
  | { kind: 'span'; fetchKey: string; spanId: string; traceId?: string; isAgentSpan?: boolean }
  | { kind: 'agent'; traceId: string }
  | { kind: 'server-log'; index: number }
  | { kind: 'client-error'; index: number }

export interface DiagnosticsE2eTracesTabProps {
  snapshot: DiagnosticsSnapshot
  initialNavId?: string
  initialTraceId?: string
  initialSqlFilter?: string
  onInitialTargetConsumed?: () => void
  onClearInitialSqlFilter?: () => void
  onInspectSlowTrace?: (traceId: string) => void
}
