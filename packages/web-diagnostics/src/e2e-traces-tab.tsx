import { useEffect, useRef, useState } from 'react'
import {
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  BoltIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClipboardDocumentIcon,
  FunnelIcon,
  MagnifyingGlassIcon,
  NoSymbolIcon,
  PauseIcon,
  PlayIcon,
  RectangleGroupIcon,
  TableCellsIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { useLocale, useT } from '@biu/public-i18n/react'
import { emitAppEvent } from '@biu/web-client/app-events'
import { fetchTraceById } from './api.ts'
import { ensureE2eProStyles } from './e2e-styles.ts'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import {
  buildRouteHealthMatrix,
  clampZoomWindow,
  clearLiveBrowserRouteTraces,
  computeCriticalPath,
  computeMiniPhaseBreakdown,
  computePercentile,
  computeZoomedBarStyle,
  mergeBackendTraces,
  mergeRouteTraces,
  readLiveBrowserRouteTraces,
  resolveHorizontalTrackBounds,
  resolveTraceSpans,
  safeSetPointerCapture,
  spanKindClass,
  subscribeLiveBrowserRouteTraces,
  type RouteHealthMatrixRow,
  type RouteMatrixSortKey,
} from './span-utils.ts'
import { SqlExplainPlanBox, SqlHighlightedCode } from './sql-highlight.tsx'
import {
  formatClock,
  formatCount,
  formatMs,
  type ClientRouteFetchItem,
  type ClientRouteTraceSample,
  type DiagnosticsClientErrorItem,
  type DiagnosticsServerLogItem,
  type DiagnosticsSnapshot,
  type DiagnosticsTraceItem,
  type DiagnosticsTraceSpan,
} from './types.ts'

ensureDiagnosticsLocales()

export type E2eFilterMode = 'all' | 'slow' | 'errors' | 'sql' | 'agent'

const FILTER_MODES: readonly E2eFilterMode[] = ['all', 'slow', 'errors', 'sql', 'agent']
const SLOW_ROUTE_LATENCY_MS = 300
const MIN_LEFT_PANE_WIDTH = 220
const MAX_LEFT_PANE_WIDTH = 480
const DEFAULT_LEFT_PANE_WIDTH = 310
const SYNTHETIC_CLOCK_DRIFT_MS = 86_400_000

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

interface E2eDatasetSnapshot {
  entries: E2eTimelineEntry[]
  linkedBackendTraceCount: number
  totalBackendCount: number
}

interface ClearSessionWatermark {
  clearedAfterTs: number
  maxEntryTsAtClear: number
  clearedIds: ReadonlySet<string>
}

interface WaterfallHoverBarInfo {
  title: string
  badge: string
  startMs: number
  durationMs: number
  sharePct: number
  isCritical?: boolean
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

type InspectedNode =
  | { kind: 'entry' }
  | { kind: 'fetch'; fetchKey: string }
  | { kind: 'span'; fetchKey: string; spanId: string; traceId?: string; isAgentSpan?: boolean }
  | { kind: 'agent'; traceId: string }
  | { kind: 'server-log'; index: number }
  | { kind: 'client-error'; index: number }

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

const clampPct = clampNumber

function formatSharePct(partMs: number, totalMs: number): number {
  const safeTotal = Math.max(0.1, totalMs)
  const pct = (Math.max(0, partMs) / safeTotal) * 100
  return Math.min(100, Math.round(pct * 10) / 10)
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

export function computeBarStyle(
  startOffsetMs: number,
  durationMs: number,
  timelineMs: number,
): { left: string; width: string } {
  const safeTotal = Math.max(timelineMs, 0.1)
  const leftPct = clampPct((Math.max(0, startOffsetMs) / safeTotal) * 100, 0, 98.5)
  const rawWidthPct = (Math.max(0.1, durationMs) / safeTotal) * 100
  const widthPct = clampPct(rawWidthPct, 1.5, 100 - leftPct)
  return {
    left: `${leftPct.toFixed(2)}%`,
    width: `${widthPct.toFixed(2)}%`,
  }
}

export function computeGroupBarLayout(
  groupStartMs: number,
  groupDurationMs: number,
  timelineMs: number,
): {
  overflowed: boolean
  parentStyle: { left: string; width: string }
  childStyle: (spanStartOffsetMs: number, spanDurationMs: number) => { left: string; width: string }
} {
  const safeTimeline = Math.max(timelineMs, 0.1)
  const safeStart = Math.max(0, groupStartMs)
  const safeDur = Math.max(0.1, groupDurationMs)
  if (safeStart + safeDur <= safeTimeline * 1.001) {
    return {
      overflowed: false,
      parentStyle: computeBarStyle(safeStart, safeDur, safeTimeline),
      childStyle: (spStart, spDur) =>
        computeBarStyle(safeStart + Math.max(0, spStart), spDur, safeTimeline),
    }
  }
  if (safeStart < safeTimeline * 0.65) {
    const localTotal = safeStart + safeDur
    return {
      overflowed: true,
      parentStyle: computeBarStyle(safeStart, safeDur, localTotal),
      childStyle: (spStart, spDur) =>
        computeBarStyle(safeStart + Math.max(0, spStart), spDur, localTotal),
    }
  }
  const tailStartPct = 65
  const tailSpanPct = 35
  return {
    overflowed: true,
    parentStyle: {
      left: `${tailStartPct.toFixed(2)}%`,
      width: `${tailSpanPct.toFixed(2)}%`,
    },
    childStyle: (spStart, spDur) => {
      const relStart = clampPct(Math.max(0, spStart) / safeDur, 0, 0.96)
      const leftPct = tailStartPct + relStart * tailSpanPct
      const widthPct = clampPct((Math.max(0.1, spDur) / safeDur) * tailSpanPct, 1.5, 100 - leftPct)
      return {
        left: `${leftPct.toFixed(2)}%`,
        width: `${widthPct.toFixed(2)}%`,
      }
    },
  }
}

function buildJoinedFetchRow(
  key: string,
  fetchItem: ClientRouteFetchItem,
  trace: DiagnosticsTraceItem | undefined,
  trailingAsync = false,
): JoinedFetchRow {
  const clientDurationMs = Math.max(0, fetchItem.durationMs)
  if (!trace) {
    return {
      key,
      fetch: fetchItem,
      clientDurationMs,
      effectiveDurationMs: clientDurationMs,
      ...(trailingAsync ? { trailingAsync: true } : {}),
      spans: [],
      synthesizedSpans: false,
    }
  }
  const resolved = resolveTraceSpans(trace)
  let maxSpanEnd = 0
  for (const sp of resolved.spans) {
    const spEnd = Math.max(0, sp.startOffsetMs) + Math.max(0, sp.durationMs)
    if (spEnd > maxSpanEnd) maxSpanEnd = spEnd
  }
  const effectiveDurationMs = round1(Math.max(clientDurationMs, trace.totalMs, maxSpanEnd))
  return {
    key,
    fetch: {
      ...fetchItem,
      durationMs: effectiveDurationMs,
      status: fetchItem.status ?? trace.status,
      error: Boolean(fetchItem.error || (fetchItem.status ?? trace.status) >= 400),
    },
    clientDurationMs,
    effectiveDurationMs,
    ...(trailingAsync ? { trailingAsync: true } : {}),
    trace,
    spans: resolved.spans,
    synthesizedSpans: resolved.synthesized,
  }
}

export function buildE2eRouteAggregations(entries: readonly E2eTimelineEntry[]): E2eRouteAggregationRow[] {
  const grouped = new Map<
    string,
    {
      durations: number[]
      sqlCounts: number[]
      totalApi: number
      totalSql: number
      totalSqlMs: number
      errorVisits: number
    }
  >()

  for (const entry of entries) {
    if (entry.kind !== 'route') continue
    const route = entry.route || '/'
    let bucket = grouped.get(route)
    if (!bucket) {
      bucket = {
        durations: [],
        sqlCounts: [],
        totalApi: 0,
        totalSql: 0,
        totalSqlMs: 0,
        errorVisits: 0,
      }
      grouped.set(route, bucket)
    }
    bucket.durations.push(entry.durationMs)
    bucket.sqlCounts.push(entry.totalSqlCount)
    bucket.totalApi += entry.totalApiCount
    bucket.totalSql += entry.totalSqlCount
    bucket.totalSqlMs += entry.totalSqlMs
    if (entry.errorCount > 0) bucket.errorVisits += 1
  }

  const rows: E2eRouteAggregationRow[] = []
  for (const [route, bucket] of grouped.entries()) {
    const visits = bucket.durations.length
    if (visits === 0) continue
    let maxSqlPerNav = 0
    for (const c of bucket.sqlCounts) {
      if (c > maxSqlPerNav) maxSqlPerNav = c
    }
    rows.push({
      route,
      visits,
      p50Ms: round1(computePercentile(bucket.durations, 50) ?? 0),
      p95Ms: round1(computePercentile(bucket.durations, 95) ?? 0),
      avgApiPerNav: round1(bucket.totalApi / visits),
      avgSqlPerNav: round1(bucket.totalSql / visits),
      maxSqlPerNav,
      avgSqlMsPerNav: round1(bucket.totalSqlMs / visits),
      totalSqlCount: bucket.totalSql,
      errorVisits: bucket.errorVisits,
    })
  }

  return rows.sort(
    (a, b) =>
      b.maxSqlPerNav - a.maxSqlPerNav ||
      b.avgSqlPerNav - a.avgSqlPerNav ||
      b.p95Ms - a.p95Ms ||
      b.visits - a.visits ||
      a.route.localeCompare(b.route),
  )
}

export function buildE2eDataset(
  routeTraces: readonly ClientRouteTraceSample[],
  backendTraces: readonly DiagnosticsTraceItem[],
  serverLogs: readonly DiagnosticsServerLogItem[],
  clientErrors: readonly DiagnosticsClientErrorItem[],
): {
  entries: E2eTimelineEntry[]
  linkedBackendTraceCount: number
} {
  const traceById = new Map<string, DiagnosticsTraceItem>()
  const tracesByParent = new Map<string, DiagnosticsTraceItem[]>()

  for (const tr of backendTraces) {
    traceById.set(tr.traceId, tr)
    const parent = tr.parentTraceId?.trim()
    if (parent) {
      const list = tracesByParent.get(parent)
      if (list) list.push(tr)
      else tracesByParent.set(parent, [tr])
    }
  }

  const claimedTraceIds = new Set<string>()
  const entries: E2eTimelineEntry[] = []

  for (const rt of routeTraces) {
    const navId = rt.navId.trim()
    const linkedMap = new Map<string, DiagnosticsTraceItem>()

    for (const child of tracesByParent.get(navId) ?? []) {
      linkedMap.set(child.traceId, child)
    }
    for (const f of rt.fetches ?? []) {
      const tid = f.traceId?.trim()
      if (tid) {
        const hit = traceById.get(tid)
        if (hit) linkedMap.set(hit.traceId, hit)
      }
    }
    // Second-hop derived traces (e.g. async agent turn triggered by an HTTP request in this route)
    for (const tr of [...linkedMap.values()]) {
      for (const grandChild of tracesByParent.get(tr.traceId) ?? []) {
        linkedMap.set(grandChild.traceId, grandChild)
      }
    }

    for (const tid of linkedMap.keys()) {
      claimedTraceIds.add(tid)
    }

    const fetchRows: JoinedFetchRow[] = []
    const matchedInFetchRows = new Set<string>()
    const rawFetches = (rt.fetches ?? []).slice().sort((a, b) => a.startOffsetMs - b.startOffsetMs)

    for (let i = 0; i < rawFetches.length; i += 1) {
      const f = rawFetches[i]!
      const tid = f.traceId?.trim()
      const trace = tid ? linkedMap.get(tid) ?? traceById.get(tid) : undefined
      if (trace) {
        matchedInFetchRows.add(trace.traceId)
        claimedTraceIds.add(trace.traceId)
      }
      fetchRows.push(buildJoinedFetchRow(`${navId}:f:${i}:${tid ?? f.path}`, f, trace))
    }

    let clientSyncWindowMs = Math.max(0, rt.durationMs)
    for (const row of fetchRows) {
      clientSyncWindowMs = Math.max(
        clientSyncWindowMs,
        Math.max(0, row.fetch.startOffsetMs) + row.effectiveDurationMs,
      )
    }

    const derivedAgentTraces: DiagnosticsTraceItem[] = []
    for (const tr of linkedMap.values()) {
      if (matchedInFetchRows.has(tr.traceId)) continue
      if (tr.kind === 'agent' || tr.kind === 'task') {
        derivedAgentTraces.push(tr)
      } else {
        const rawDelta = tr.ts - rt.startedAt
        const approxOffset =
          !Number.isFinite(rawDelta) || rawDelta < 0
            ? 0
            : rawDelta > 30_000
              ? clientSyncWindowMs
              : round1(rawDelta)
        const isTrailingAsync =
          clientSyncWindowMs >= 20 &&
          approxOffset > Math.max(clientSyncWindowMs * 3, clientSyncWindowMs + 1_000)
        fetchRows.push(
          buildJoinedFetchRow(
            `${navId}:b:${tr.traceId}`,
            {
              traceId: tr.traceId,
              method: tr.method,
              path: tr.pattern,
              status: tr.status,
              startOffsetMs: approxOffset,
              durationMs: tr.totalMs,
              error: tr.status >= 400,
            },
            tr,
            isTrailingAsync,
          ),
        )
      }
    }

    fetchRows.sort((a, b) => a.fetch.startOffsetMs - b.fetch.startOffsetMs)
    derivedAgentTraces.sort((a, b) => a.ts - b.ts)

    let effectiveRouteDurationMs = Math.max(0, rt.durationMs)
    for (const row of fetchRows) {
      if (!row.trailingAsync) {
        effectiveRouteDurationMs = Math.max(
          effectiveRouteDurationMs,
          Math.max(0, row.fetch.startOffsetMs) + row.effectiveDurationMs,
        )
      }
    }
    effectiveRouteDurationMs = round1(effectiveRouteDurationMs)

    const allLinkedTraces = [...linkedMap.values()]
    const linkedTraceIdSet = new Set<string>(allLinkedTraces.map((tr) => tr.traceId))
    for (const row of fetchRows) {
      if (row.fetch.traceId) linkedTraceIdSet.add(row.fetch.traceId)
    }

    const matchedServerLogs = serverLogs.filter((log) => Boolean(log.traceId && linkedTraceIdSet.has(log.traceId)))
    const matchedClientErrors = clientErrors.filter(
      (err) =>
        err.navId === navId ||
        Boolean(err.traceId && linkedTraceIdSet.has(err.traceId)),
    )

    let totalSqlCount = 0
    let totalSqlMs = 0
    let traceErrors = 0
    let hasSlowTrace = false
    let hasSpanSql = false
    let hasSpanAgent = derivedAgentTraces.length > 0

    for (const tr of allLinkedTraces) {
      totalSqlCount += tr.sqlCount
      totalSqlMs += tr.sqlMs
      if (tr.topSql.length > 0) hasSpanSql = true
      if (tr.status >= 400) traceErrors += 1
      if (tr.totalMs >= SLOW_ROUTE_LATENCY_MS || tr.nPlusOne) hasSlowTrace = true
      if (tr.kind === 'agent') hasSpanAgent = true
      for (const sp of tr.spans ?? []) {
        if (sp.kind === 'sql') hasSpanSql = true
        if (sp.kind === 'llm' || sp.kind === 'mcp') hasSpanAgent = true
        if (sp.status === 'error') traceErrors += 1
      }
    }

    const fetchErrorCount = fetchRows.filter((r) => r.fetch.error || (r.fetch.status ?? 200) >= 400).length
    const errorCount =
      Math.max(rt.errorCount, fetchErrorCount, traceErrors) +
      matchedClientErrors.length +
      matchedServerLogs.filter((l) => l.level === 'error').length
    const totalApiCount = Math.max(rt.fetchCount, fetchRows.length)

    entries.push({
      id: `route:${navId}`,
      kind: 'route',
      routeGroup: rt.route || '/',
      navId,
      route: rt.route || '/',
      rawPath: rt.rawPath,
      trigger: rt.trigger,
      startedAt: rt.startedAt,
      clientDurationMs: rt.durationMs,
      durationMs: effectiveRouteDurationMs,
      fetchRows,
      linkedTraces: allLinkedTraces,
      derivedAgentTraces,
      serverLogs: matchedServerLogs,
      clientErrors: matchedClientErrors,
      totalApiCount,
      totalSqlCount,
      totalSqlMs,
      errorCount,
      hasSlow: effectiveRouteDurationMs >= SLOW_ROUTE_LATENCY_MS || hasSlowTrace,
      hasSql: totalSqlCount > 0 || hasSpanSql,
      hasAgent: hasSpanAgent,
    })
  }

  const linkedBackendTraceCount = claimedTraceIds.size

  // Collect remaining unlinked backend traces so no trace is ever hidden
  const remaining = backendTraces.filter((tr) => !claimedTraceIds.has(tr.traceId))
  const unlinkedVisited = new Set<string>()

  for (const tr of remaining) {
    if (unlinkedVisited.has(tr.traceId)) continue
    if (tr.parentTraceId && traceById.has(tr.parentTraceId) && !claimedTraceIds.has(tr.parentTraceId)) {
      continue
    }

    const sharedParent = tr.parentTraceId?.trim()
    const cluster: DiagnosticsTraceItem[] = [tr]
    unlinkedVisited.add(tr.traceId)

    if (sharedParent) {
      for (const other of remaining) {
        if (!unlinkedVisited.has(other.traceId) && other.parentTraceId?.trim() === sharedParent) {
          cluster.push(other)
          unlinkedVisited.add(other.traceId)
        }
      }
    }
    for (const member of [...cluster]) {
      for (const child of tracesByParent.get(member.traceId) ?? []) {
        if (!claimedTraceIds.has(child.traceId) && !unlinkedVisited.has(child.traceId)) {
          cluster.push(child)
          unlinkedVisited.add(child.traceId)
        }
      }
    }

    cluster.sort((a, b) => a.ts - b.ts)
    const first = cluster[0]!
    const startedAt = first.ts
    const syncTraces = cluster.filter((c) => c.kind !== 'agent' && c.kind !== 'task')
    const agentTraces = cluster.filter((c) => c.kind === 'agent' || c.kind === 'task')
    const primarySync = syncTraces.length > 0 ? syncTraces : cluster

    const fetchRows: JoinedFetchRow[] = primarySync.map((item, idx) =>
      buildJoinedFetchRow(
        `unlinked:${first.traceId}:${idx}`,
        {
          traceId: item.traceId,
          method: item.method,
          path: item.pattern,
          status: item.status,
          startOffsetMs: Math.max(0, item.ts - startedAt),
          durationMs: item.totalMs,
          error: item.status >= 400,
        },
        item,
      ),
    )

    const derivedAgents = syncTraces.length > 0 ? agentTraces : []
    const endTs = Math.max(...primarySync.map((item) => item.ts + item.totalMs), startedAt + first.totalMs)
    const durationMs = Math.max(first.totalMs, endTs - startedAt)
    const clusterIds = new Set(cluster.map((c) => c.traceId))
    const matchedServerLogs = serverLogs.filter((log) => Boolean(log.traceId && clusterIds.has(log.traceId)))
    const matchedClientErrors = clientErrors.filter(
      (err) =>
        (sharedParent && err.navId === sharedParent) ||
        Boolean(err.traceId && clusterIds.has(err.traceId)),
    )

    let totalSqlCount = 0
    let totalSqlMs = 0
    let errorCount = matchedClientErrors.length + matchedServerLogs.filter((l) => l.level === 'error').length
    let hasSlow = durationMs >= SLOW_ROUTE_LATENCY_MS
    let hasSql = false
    let hasAgent = agentTraces.length > 0

    for (const item of cluster) {
      totalSqlCount += item.sqlCount
      totalSqlMs += item.sqlMs
      if (item.sqlCount > 0 || item.topSql.length > 0) hasSql = true
      if (item.status >= 400) errorCount += 1
      if (item.totalMs >= SLOW_ROUTE_LATENCY_MS || item.nPlusOne) hasSlow = true
      if (item.kind === 'agent') hasAgent = true
      for (const sp of item.spans ?? []) {
        if (sp.kind === 'sql') hasSql = true
        if (sp.kind === 'llm' || sp.kind === 'mcp') hasAgent = true
        if (sp.status === 'error') errorCount += 1
      }
    }

    const routeLabel = first.clientRoute || first.pattern || 'direct'
    entries.push({
      id: sharedParent ? `unlinked:nav:${sharedParent}` : `unlinked:tr:${first.traceId}`,
      kind: 'unlinked',
      routeGroup: routeLabel,
      navId: sharedParent || undefined,
      route: routeLabel,
      trigger: 'direct',
      startedAt,
      durationMs,
      fetchRows,
      linkedTraces: cluster,
      derivedAgentTraces: derivedAgents,
      serverLogs: matchedServerLogs,
      clientErrors: matchedClientErrors,
      totalApiCount: fetchRows.length,
      totalSqlCount,
      totalSqlMs,
      errorCount,
      hasSlow,
      hasSql,
      hasAgent,
    })
  }

  return { entries, linkedBackendTraceCount }
}

function filterEntriesAfterWatermark(
  entries: readonly E2eTimelineEntry[],
  watermark: ClearSessionWatermark | null,
): E2eTimelineEntry[] {
  if (!watermark) return [...entries]
  const isSyntheticClock =
    watermark.maxEntryTsAtClear > 0 &&
    Math.abs(watermark.clearedAfterTs - watermark.maxEntryTsAtClear) > SYNTHETIC_CLOCK_DRIFT_MS
  const cutoffTs = isSyntheticClock ? watermark.maxEntryTsAtClear : watermark.clearedAfterTs
  return entries.filter((entry) => !watermark.clearedIds.has(entry.id) && entry.startedAt > cutoffTs)
}

function matchesE2eEntry(
  entry: E2eTimelineEntry,
  filterMode: E2eFilterMode,
  routeFilter: string,
  needle: string,
): boolean {
  if (filterMode === 'slow' && !entry.hasSlow) return false
  if (filterMode === 'errors' && entry.errorCount <= 0) return false
  if (filterMode === 'sql' && !entry.hasSql) return false
  if (filterMode === 'agent' && !entry.hasAgent) return false
  if (routeFilter && entry.route !== routeFilter) return false
  if (!needle) return true

  if (entry.route.toLowerCase().includes(needle)) return true
  if (entry.rawPath?.toLowerCase().includes(needle)) return true
  if (entry.navId?.toLowerCase().includes(needle)) return true

  for (const row of entry.fetchRows) {
    if (row.fetch.path.toLowerCase().includes(needle)) return true
    if (row.fetch.method.toLowerCase().includes(needle)) return true
    if (row.fetch.traceId?.toLowerCase().includes(needle)) return true
    for (const sp of row.spans) {
      if (sp.name.toLowerCase().includes(needle) || sp.kind.toLowerCase().includes(needle)) return true
    }
  }
  for (const tr of entry.linkedTraces) {
    if (tr.traceId.toLowerCase().includes(needle)) return true
    if (tr.pattern.toLowerCase().includes(needle)) return true
    if (tr.workspaceId?.toLowerCase().includes(needle)) return true
    for (const sql of tr.topSql) {
      if (sql.fingerprint.toLowerCase().includes(needle)) return true
    }
    for (const sp of tr.spans ?? []) {
      if (sp.name.toLowerCase().includes(needle)) return true
    }
  }
  for (const ag of entry.derivedAgentTraces) {
    if (ag.traceId.toLowerCase().includes(needle)) return true
    if (ag.pattern.toLowerCase().includes(needle)) return true
    for (const sql of ag.topSql) {
      if (sql.fingerprint.toLowerCase().includes(needle)) return true
    }
    for (const sp of ag.spans ?? []) {
      if (sp.name.toLowerCase().includes(needle)) return true
    }
  }
  return false
}

function CopyableCode({
  value,
  copiedKey,
  activeCopied,
  onCopy,
  copyLabel,
  copiedLabel,
  testId,
}: {
  value: string
  copiedKey: string
  activeCopied: string
  onCopy: (key: string, text: string) => void
  copyLabel: string
  copiedLabel: string
  testId?: string
}) {
  const isCopied = activeCopied === copiedKey
  return (
    <span className="biu-diag-controls">
      <span className="biu-diag-code" data-testid={testId}>
        {value}
      </span>
      <button
        type="button"
        className={`biu-diag-copy-btn${isCopied ? ' is-copied' : ''}`}
        onClick={() => onCopy(copiedKey, value)}
      >
        {isCopied ? (
          <CheckIcon width={11} height={11} aria-hidden />
        ) : (
          <ClipboardDocumentIcon width={11} height={11} aria-hidden />
        )}
        {isCopied ? copiedLabel : copyLabel}
      </button>
    </span>
  )
}

function E2eRouteHealthMatrix({
  rows,
  activeRouteFilter,
  sortBy,
  sortDir,
  onToggleSort,
  onSelectRoute,
}: {
  rows: readonly RouteHealthMatrixRow[]
  activeRouteFilter: string
  sortBy: RouteMatrixSortKey
  sortDir: 'asc' | 'desc'
  onToggleSort: (col: RouteMatrixSortKey) => void
  onSelectRoute: (route: string) => void
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const maxP95 = Math.max(1, ...rows.map((r) => r.p95Ms))

  const sortArrow = (col: RouteMatrixSortKey) => (sortBy === col ? (sortDir === 'asc' ? ' ↑' : ' ↓') : '')

  return (
    <div className="biu-e2e-matrix-card" data-testid="diag-e2e-route-matrix">
      <div className="biu-diag-section-head">
        <div>
          <span className="biu-diag-card-label">{t('e2ePro.routeMatrixTitle', { count: rows.length })}</span>
          <span className="biu-diag-muted" style={{ marginLeft: 8 }}>
            {t('e2ePro.routeMatrixHint')}
          </span>
        </div>
      </div>

      <div className="biu-diag-table-wrap">
        <table className="biu-diag-table">
          <thead>
            <tr>
              <th>
                <button
                  type="button"
                  className={`biu-diag-th-btn${sortBy === 'route' ? ' is-active' : ''}`}
                  data-testid="diag-e2e-matrix-sort-route"
                  onClick={() => onToggleSort('route')}
                >
                  {t('e2ePro.matrixColRoute')}
                  {sortArrow('route')}
                </button>
              </th>
              <th className="is-num">
                <button
                  type="button"
                  className={`biu-diag-th-btn${sortBy === 'hits' ? ' is-active' : ''}`}
                  data-testid="diag-e2e-matrix-sort-hits"
                  onClick={() => onToggleSort('hits')}
                >
                  {t('e2ePro.matrixColHits')}
                  {sortArrow('hits')}
                </button>
              </th>
              <th className="is-num">
                <button
                  type="button"
                  className={`biu-diag-th-btn${sortBy === 'p50' ? ' is-active' : ''}`}
                  data-testid="diag-e2e-matrix-sort-p50"
                  onClick={() => onToggleSort('p50')}
                >
                  {t('e2ePro.matrixColP50')}
                  {sortArrow('p50')}
                </button>
              </th>
              <th className="is-num">
                <button
                  type="button"
                  className={`biu-diag-th-btn${sortBy === 'p95' ? ' is-active' : ''}`}
                  data-testid="diag-e2e-matrix-sort-p95"
                  onClick={() => onToggleSort('p95')}
                >
                  {t('e2ePro.matrixColP95')}
                  {sortArrow('p95')}
                </button>
              </th>
              <th className="is-num">
                <button
                  type="button"
                  className={`biu-diag-th-btn${sortBy === 'avgApis' ? ' is-active' : ''}`}
                  data-testid="diag-e2e-matrix-sort-avgApis"
                  onClick={() => onToggleSort('avgApis')}
                >
                  {t('e2ePro.matrixColAvgApis')}
                  {sortArrow('avgApis')}
                </button>
              </th>
              <th className="is-num">
                <button
                  type="button"
                  className={`biu-diag-th-btn${sortBy === 'avgSqls' ? ' is-active' : ''}`}
                  data-testid="diag-e2e-matrix-sort-avgSqls"
                  onClick={() => onToggleSort('avgSqls')}
                >
                  {t('e2ePro.matrixColAvgSqls')}
                  {sortArrow('avgSqls')}
                </button>
              </th>
              <th className="is-num">
                <button
                  type="button"
                  className={`biu-diag-th-btn${sortBy === 'errorRate' ? ' is-active' : ''}`}
                  data-testid="diag-e2e-matrix-sort-errorRate"
                  onClick={() => onToggleSort('errorRate')}
                >
                  {t('e2ePro.matrixColErrorRate')}
                  {sortArrow('errorRate')}
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const isActive = activeRouteFilter === row.route
              const heatPct = clampNumber((row.p95Ms / maxP95) * 100, 4, 100)
              const heatTone =
                row.p95Ms >= 1000 || row.errorRatePct >= 25
                  ? ' is-danger'
                  : row.p95Ms >= SLOW_ROUTE_LATENCY_MS || row.errorRatePct > 0
                    ? ' is-warn'
                    : ''
              return (
                <tr
                  key={row.route}
                  data-testid={`diag-e2e-matrix-row-${row.route}`}
                  className={`biu-e2e-matrix-row${isActive ? ' is-active' : ''}`}
                  onClick={() => onSelectRoute(row.route)}
                >
                  <td>
                    <span className="biu-diag-code">{row.route}</span>
                  </td>
                  <td className="is-num">{formatCount(row.hits)}</td>
                  <td className="is-num">{formatMs(row.p50Ms)}</td>
                  <td className="is-num">
                    <div className="biu-e2e-matrix-p95-cell">
                      <strong>{formatMs(row.p95Ms)}</strong>
                      <span className="biu-e2e-matrix-heat" aria-hidden>
                        <span
                          className={`biu-e2e-matrix-heat-fill${heatTone}`}
                          style={{ width: `${heatPct.toFixed(1)}%` }}
                        />
                      </span>
                    </div>
                  </td>
                  <td className="is-num">{row.avgApis.toFixed(1)}</td>
                  <td className="is-num">{row.avgSqls.toFixed(1)}</td>
                  <td className="is-num">
                    <span className={`biu-diag-tag ${row.errorRatePct > 0 ? 'is-danger' : 'is-ok'}`}>
                      {row.errorRatePct.toFixed(1)}%
                    </span>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function E2eEntryCard({
  entry,
  isSelected,
  onSelect,
}: {
  entry: E2eTimelineEntry
  isSelected: boolean
  onSelect: (entryId: string) => void
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const testId =
    entry.kind === 'route'
      ? `diag-e2e-route-item-${entry.navId}`
      : `diag-e2e-unlinked-item-${entry.navId ?? entry.linkedTraces[0]?.traceId ?? entry.id}`

  const breakdown = computeMiniPhaseBreakdown(entry.durationMs, entry.linkedTraces)
  const breakdownTooltip = [
    breakdown.waitMs > 0.1 ? t('e2ePro.phaseWait', { ms: formatMs(breakdown.waitMs) }) : '',
    breakdown.authMs > 0.1 ? t('e2ePro.phaseAuth', { ms: formatMs(breakdown.authMs) }) : '',
    breakdown.sqlMs > 0.1 ? t('e2ePro.phaseSql', { ms: formatMs(breakdown.sqlMs) }) : '',
    breakdown.llmMcpMs > 0.1 ? t('e2ePro.phaseLlmMcp', { ms: formatMs(breakdown.llmMcpMs) }) : '',
    breakdown.outboundMs > 0.1 ? t('e2ePro.phaseOutbound', { ms: formatMs(breakdown.outboundMs) }) : '',
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <button
      type="button"
      data-testid={testId}
      className={`biu-diag-e2e-item${isSelected ? ' is-selected' : ''}${entry.errorCount > 0 ? ' is-error' : ''}`}
      onClick={() => onSelect(entry.id)}
    >
      <div className="biu-diag-e2e-item-top">
        <span className="biu-diag-e2e-route-name" title={entry.rawPath || entry.route}>
          {entry.route}
        </span>
        <strong>{formatMs(entry.durationMs)}</strong>
      </div>

      <div
        className="biu-e2e-mini-breakdown"
        data-testid="diag-e2e-mini-breakdown"
        title={breakdownTooltip}
      >
        {breakdown.segments.map((seg) => (
          <span
            key={seg.phase}
            className={`biu-e2e-mini-seg is-${seg.phase}`}
            data-phase={seg.phase}
            style={{ width: `${seg.pct.toFixed(1)}%` }}
          />
        ))}
      </div>

      <div className="biu-diag-e2e-item-meta">
        <span className={`biu-diag-tag${entry.kind === 'unlinked' ? '' : ' is-accent'}`}>
          {t(`e2e.trigger.${entry.trigger}`)}
        </span>
        <span>{formatClock(entry.startedAt)}</span>
        <span className="biu-diag-tag">{t('e2e.apiCount', { count: entry.totalApiCount })}</span>
        {entry.totalSqlCount > 0 ? (
          <span className="biu-diag-tag is-warn">
            {t('e2e.sqlSummary', { count: entry.totalSqlCount, ms: formatMs(entry.totalSqlMs) })}
          </span>
        ) : null}
        {entry.derivedAgentTraces.length > 0 ? (
          <span className="biu-diag-tag is-accent">
            {t('e2e.agentCount', { count: entry.derivedAgentTraces.length })}
          </span>
        ) : null}
        {entry.errorCount > 0 ? (
          <span className="biu-diag-tag is-danger">{t('e2e.errorBadge', { count: entry.errorCount })}</span>
        ) : null}
      </div>
    </button>
  )
}

function TimingShareMeter({
  durationMs,
  timelineMs,
  label,
}: {
  durationMs: number
  timelineMs: number
  label: string
}) {
  const pct = formatSharePct(durationMs, timelineMs)
  return (
    <div className="biu-diag-section" style={{ gap: 4 }}>
      <div className="biu-diag-kv">
        <span className="biu-diag-kv-key">{label}</span>
        <span className="biu-diag-kv-val" data-testid="diag-e2e-inspector-share">
          {pct.toFixed(1)}%
        </span>
      </div>
      <div className="biu-e2e-share-bar" aria-hidden>
        <div className="biu-e2e-share-fill" style={{ width: `${Math.max(2, pct)}%` }} />
      </div>
    </div>
  )
}

function E2eInspectorDrawer({
  entry,
  inspectedNode,
  timelineMs,
  copiedKey,
  remoteLookupBusy,
  onCopy,
  onClose,
  onFilterBySql,
  onFetchRemoteTrace,
  onInspectSlowTrace,
}: {
  entry: E2eTimelineEntry
  inspectedNode: InspectedNode
  timelineMs: number
  copiedKey: string
  remoteLookupBusy: boolean
  onCopy: (key: string, text: string) => void
  onClose: () => void
  onFilterBySql: (sql: string) => void
  onFetchRemoteTrace: (traceId: string) => void
  onInspectSlowTrace?: (traceId: string) => void
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const copyLabel = t('common.copy')
  const copiedLabel = t('common.copied')

  const closeButton = (
    <button
      type="button"
      className="biu-diag-chevron-btn"
      data-testid="diag-e2e-inspector-close"
      title={t('e2ePro.hideInspector')}
      aria-label={t('e2ePro.hideInspector')}
      onClick={onClose}
    >
      <XMarkIcon width={14} height={14} aria-hidden />
    </button>
  )

  if (inspectedNode.kind === 'span') {
    let targetSpan: DiagnosticsTraceSpan | undefined
    let parentTrace: DiagnosticsTraceItem | undefined
    let absOffsetMs = 0
    if (inspectedNode.isAgentSpan && inspectedNode.traceId) {
      parentTrace = entry.derivedAgentTraces.find((a) => a.traceId === inspectedNode.traceId)
      targetSpan = parentTrace
        ? resolveTraceSpans(parentTrace).spans.find((s) => s.spanId === inspectedNode.spanId)
        : undefined
      absOffsetMs = parentTrace
        ? Math.max(0, parentTrace.ts - entry.startedAt) + (targetSpan?.startOffsetMs ?? 0)
        : 0
    } else {
      const row = entry.fetchRows.find((r) => r.key === inspectedNode.fetchKey)
      parentTrace = row?.trace
      targetSpan = row?.spans.find((s) => s.spanId === inspectedNode.spanId)
      absOffsetMs = (row?.fetch.startOffsetMs ?? 0) + (targetSpan?.startOffsetMs ?? 0)
    }

    if (targetSpan) {
      const metaEntries = Object.entries(targetSpan.meta ?? {})
      const isSqlSpan = targetSpan.kind === 'sql'
      return (
        <aside className="biu-e2e-inspector-drawer" data-testid="diag-e2e-inspector">
          <div className="biu-diag-section-head">
            <div className="biu-diag-trace-meta">
              <span className="biu-diag-tag is-accent">{t('e2e.inspectorSpan')}</span>
              <span className={`biu-diag-tag ${targetSpan.status === 'error' ? 'is-danger' : 'is-ok'}`}>
                {t(`e2e.spanKind.${targetSpan.kind}`)} · {targetSpan.status.toUpperCase()}
              </span>
              <strong>{formatMs(targetSpan.durationMs)}</strong>
            </div>
            <div className="biu-diag-controls">
              {parentTrace && onInspectSlowTrace ? (
                <button
                  type="button"
                  className="biu-diag-btn"
                  data-testid="diag-e2e-open-slow-trace"
                  onClick={() => onInspectSlowTrace(parentTrace.traceId)}
                >
                  <ArrowTopRightOnSquareIcon aria-hidden />
                  {t('e2e.openInSlowTraces')}
                </button>
              ) : null}
              {closeButton}
            </div>
          </div>

          {isSqlSpan ? (
            <div className="biu-e2e-sql-card">
              <div className="biu-diag-topsql-row">
                <SqlHighlightedCode sql={targetSpan.name} testId="diag-e2e-inspector-span-name" />
                <button
                  type="button"
                  className={`biu-diag-copy-btn${copiedKey === `span:${targetSpan.spanId}` ? ' is-copied' : ''}`}
                  onClick={() => onCopy(`span:${targetSpan.spanId}`, targetSpan.name)}
                >
                  {copiedKey === `span:${targetSpan.spanId}` ? copiedLabel : copyLabel}
                </button>
              </div>
              <div className="biu-diag-controls">
                <button
                  type="button"
                  className="biu-diag-btn"
                  data-testid="diag-e2e-filter-this-sql"
                  onClick={() => onFilterBySql(targetSpan.name)}
                >
                  <FunnelIcon aria-hidden />
                  {t('e2ePro.filterTracesWithSql')}
                </button>
              </div>
              <SqlExplainPlanBox sql={targetSpan.name} workspaceId={parentTrace?.workspaceId} />
            </div>
          ) : (
            <div className="biu-diag-topsql-row">
              <span className="biu-diag-sql-text" data-testid="diag-e2e-inspector-span-name">
                {targetSpan.name}
              </span>
              <button
                type="button"
                className={`biu-diag-copy-btn${copiedKey === `span:${targetSpan.spanId}` ? ' is-copied' : ''}`}
                onClick={() => onCopy(`span:${targetSpan.spanId}`, targetSpan.name)}
              >
                {copiedKey === `span:${targetSpan.spanId}` ? copiedLabel : copyLabel}
              </button>
            </div>
          )}

          <TimingShareMeter
            durationMs={targetSpan.durationMs}
            timelineMs={timelineMs}
            label={t('e2ePro.shareOfRoute')}
          />

          <div className="biu-diag-inspector-grid">
            {entry.navId ? (
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaNavId')}</span>
                <CopyableCode
                  value={entry.navId}
                  copiedKey={`nav:${entry.navId}`}
                  activeCopied={copiedKey}
                  onCopy={onCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-nav-id"
                />
              </div>
            ) : null}
            {parentTrace ? (
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaTraceId')}</span>
                <CopyableCode
                  value={parentTrace.traceId}
                  copiedKey={`tr:${parentTrace.traceId}`}
                  activeCopied={copiedKey}
                  onCopy={onCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-trace-id"
                />
              </div>
            ) : null}
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaSpanId')}</span>
              <span className="biu-diag-kv-val">{targetSpan.spanId}</span>
            </div>
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaOffset')}</span>
              <span className="biu-diag-kv-val">+{formatMs(absOffsetMs)}</span>
            </div>
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaDuration')}</span>
              <span className="biu-diag-kv-val">{formatMs(targetSpan.durationMs)}</span>
            </div>
            {parentTrace?.workspaceId ? (
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaWorkspace')}</span>
                <span className="biu-diag-kv-val">{parentTrace.workspaceId}</span>
              </div>
            ) : null}
          </div>

          {metaEntries.length > 0 ? (
            <div className="biu-diag-section">
              <span className="biu-diag-card-label">{t('e2e.metaAttributes')}</span>
              <div className="biu-diag-chips" data-testid="diag-e2e-inspector-meta">
                {metaEntries.map(([k, v]) => (
                  <span key={k} className="biu-diag-chip">
                    {k}={String(v)}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </aside>
      )
    }
  }

  if (inspectedNode.kind === 'fetch') {
    const row = entry.fetchRows.find((r) => r.key === inspectedNode.fetchKey)
    if (row) {
      const trace = row.trace
      const traceId = row.fetch.traceId || trace?.traceId
      const effectiveDur = Math.max(row.fetch.durationMs, trace?.totalMs ?? 0)
      return (
        <aside className="biu-e2e-inspector-drawer" data-testid="diag-e2e-inspector">
          <div className="biu-diag-section-head">
            <div className="biu-diag-trace-meta">
              <span className="biu-diag-tag is-accent">{t('e2e.inspectorFetch')}</span>
              <span className="biu-diag-tag">{row.fetch.method}</span>
              {row.fetch.status !== undefined ? (
                <span
                  className={`biu-diag-tag is-${row.fetch.status >= 500 ? 'danger' : row.fetch.status >= 400 ? 'warn' : 'ok'}`}
                >
                  {row.fetch.status}
                </span>
              ) : null}
              <span className="biu-diag-code">{row.fetch.path}</span>
            </div>
            <div className="biu-diag-controls">
              {!trace && traceId ? (
                <button
                  type="button"
                  className="biu-diag-btn"
                  disabled={remoteLookupBusy}
                  onClick={() => onFetchRemoteTrace(traceId)}
                >
                  <MagnifyingGlassIcon aria-hidden />
                  {t('e2e.lookupRemoteTrace')}
                </button>
              ) : null}
              {traceId && onInspectSlowTrace ? (
                <button
                  type="button"
                  className="biu-diag-btn"
                  data-testid="diag-e2e-open-slow-trace"
                  onClick={() => onInspectSlowTrace(traceId)}
                >
                  <ArrowTopRightOnSquareIcon aria-hidden />
                  {t('e2e.openInSlowTraces')}
                </button>
              ) : null}
              {closeButton}
            </div>
          </div>

          <TimingShareMeter
            durationMs={effectiveDur}
            timelineMs={timelineMs}
            label={t('e2ePro.shareOfRoute')}
          />

          <div className="biu-diag-inspector-grid">
            {entry.navId ? (
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaNavId')}</span>
                <CopyableCode
                  value={entry.navId}
                  copiedKey={`nav:${entry.navId}`}
                  activeCopied={copiedKey}
                  onCopy={onCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-nav-id"
                />
              </div>
            ) : null}
            {traceId ? (
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaTraceId')}</span>
                <CopyableCode
                  value={traceId}
                  copiedKey={`tr:${traceId}`}
                  activeCopied={copiedKey}
                  onCopy={onCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-trace-id"
                />
              </div>
            ) : null}
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaOffset')}</span>
              <span className="biu-diag-kv-val">+{formatMs(row.fetch.startOffsetMs)}</span>
            </div>
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaDuration')}</span>
              <span className="biu-diag-kv-val">
                {formatMs(row.fetch.durationMs)}
                {trace ? ` (Server ${formatMs(trace.totalMs)})` : ''}
              </span>
            </div>
            {trace ? (
              <>
                <div className="biu-diag-kv">
                  <span className="biu-diag-kv-key">SQL</span>
                  <span className="biu-diag-kv-val">
                    {trace.sqlCount} ({formatMs(trace.sqlMs)})
                  </span>
                </div>
                <div className="biu-diag-kv">
                  <span className="biu-diag-kv-key">{t('e2e.metaWorkspace')}</span>
                  <span className="biu-diag-kv-val">{trace.workspaceId || 'host'}</span>
                </div>
              </>
            ) : null}
          </div>

          {trace && trace.topSql.length > 0 ? (
            <div className="biu-diag-topsql-list">
              <span className="biu-diag-card-label">Top SQL ({trace.topSql.length})</span>
              {trace.topSql.slice(0, 3).map((sql, i) => (
                <div key={`${trace.traceId}-sql-${i}`} className="biu-e2e-sql-card">
                  <div className="biu-diag-topsql-row">
                    <SqlHighlightedCode sql={sql.fingerprint} />
                    <strong>{formatMs(sql.durationMs)}</strong>
                  </div>
                  <div className="biu-diag-controls">
                    <button
                      type="button"
                      className="biu-diag-btn"
                      data-testid={i === 0 ? 'diag-e2e-filter-this-sql' : `diag-e2e-filter-topsql-${i}`}
                      onClick={() => onFilterBySql(sql.fingerprint)}
                    >
                      <FunnelIcon aria-hidden />
                      {t('e2ePro.filterTracesWithSql')}
                    </button>
                  </div>
                  {i === 0 ? (
                    <SqlExplainPlanBox sql={sql.fingerprint} workspaceId={trace.workspaceId} />
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </aside>
      )
    }
  }

  if (inspectedNode.kind === 'agent') {
    const ag = entry.derivedAgentTraces.find((a) => a.traceId === inspectedNode.traceId)
    if (ag) {
      return (
        <aside className="biu-e2e-inspector-drawer" data-testid="diag-e2e-inspector">
          <div className="biu-diag-section-head">
            <div className="biu-diag-trace-meta">
              <span className="biu-diag-tag is-accent">{t('e2e.derivedAgentLabel')}</span>
              <span className="biu-diag-code">{ag.pattern}</span>
              <strong>{formatMs(ag.totalMs)}</strong>
            </div>
            {closeButton}
          </div>
          <TimingShareMeter
            durationMs={ag.totalMs}
            timelineMs={timelineMs}
            label={t('e2ePro.shareOfRoute')}
          />
          <div className="biu-diag-inspector-grid">
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaTraceId')}</span>
              <CopyableCode
                value={ag.traceId}
                copiedKey={`tr:${ag.traceId}`}
                activeCopied={copiedKey}
                onCopy={onCopy}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
                testId="diag-e2e-inspector-trace-id"
              />
            </div>
            {ag.parentTraceId ? (
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaParentTraceId')}</span>
                <span className="biu-diag-kv-val">{ag.parentTraceId}</span>
              </div>
            ) : null}
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">SQL</span>
              <span className="biu-diag-kv-val">
                {ag.sqlCount} ({formatMs(ag.sqlMs)})
              </span>
            </div>
          </div>
        </aside>
      )
    }
  }

  if (inspectedNode.kind === 'server-log') {
    const log = entry.serverLogs[inspectedNode.index]
    if (log) {
      return (
        <aside className="biu-e2e-inspector-drawer" data-testid="diag-e2e-inspector">
          <div className="biu-diag-section-head">
            <div className="biu-diag-trace-meta">
              <span className={`biu-diag-tag is-${log.level === 'error' ? 'danger' : 'warn'}`}>
                {t('e2e.serverLogLabel')} · {log.level.toUpperCase()}
              </span>
              <span className="biu-diag-chip">{log.scope}</span>
              <span className="biu-diag-muted">{formatClock(log.ts)}</span>
              {log.traceId ? (
                <CopyableCode
                  value={log.traceId}
                  copiedKey={`log-tr:${log.traceId}`}
                  activeCopied={copiedKey}
                  onCopy={onCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-trace-id"
                />
              ) : null}
            </div>
            {closeButton}
          </div>
          <div className="biu-diag-log-msg">{log.message}</div>
        </aside>
      )
    }
  }

  if (inspectedNode.kind === 'client-error') {
    const err = entry.clientErrors[inspectedNode.index]
    if (err) {
      return (
        <aside className="biu-e2e-inspector-drawer" data-testid="diag-e2e-inspector">
          <div className="biu-diag-section-head">
            <div className="biu-diag-trace-meta">
              <span className="biu-diag-tag is-danger">{t('e2e.clientErrorLabel')}</span>
              <span className="biu-diag-chip">{err.source}</span>
              <span className="biu-diag-muted">{formatClock(err.ts)}</span>
              {err.traceId ? (
                <CopyableCode
                  value={err.traceId}
                  copiedKey={`err-tr:${err.traceId}`}
                  activeCopied={copiedKey}
                  onCopy={onCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-trace-id"
                />
              ) : null}
            </div>
            {closeButton}
          </div>
          <div className="biu-diag-log-msg">{err.message}</div>
          {err.stack ? <pre className="biu-diag-stack">{err.stack}</pre> : null}
        </aside>
      )
    }
  }

  // Default: Route / Entry summary inspector
  const primaryTrace = entry.kind === 'unlinked' ? entry.linkedTraces[0] : undefined
  return (
    <aside className="biu-e2e-inspector-drawer" data-testid="diag-e2e-inspector">
      <div className="biu-diag-section-head">
        <div className="biu-diag-trace-meta">
          <span className="biu-diag-tag is-accent">
            {entry.kind === 'route' ? t('e2e.inspectorRoute') : t('e2e.inspectorTrace')}
          </span>
          <span className="biu-diag-code">{entry.route}</span>
          <strong>{formatMs(entry.durationMs)}</strong>
        </div>
        {closeButton}
      </div>

      <TimingShareMeter
        durationMs={entry.durationMs}
        timelineMs={timelineMs}
        label={t('e2ePro.shareOfRoute')}
      />

      <div className="biu-diag-inspector-grid">
        {entry.navId ? (
          <div className="biu-diag-kv">
            <span className="biu-diag-kv-key">{t('e2e.metaNavId')}</span>
            <CopyableCode
              value={entry.navId}
              copiedKey={`nav:${entry.navId}`}
              activeCopied={copiedKey}
              onCopy={onCopy}
              copyLabel={copyLabel}
              copiedLabel={copiedLabel}
              testId="diag-e2e-inspector-nav-id"
            />
          </div>
        ) : null}
        {primaryTrace ? (
          <div className="biu-diag-kv">
            <span className="biu-diag-kv-key">{t('e2e.metaTraceId')}</span>
            <CopyableCode
              value={primaryTrace.traceId}
              copiedKey={`tr:${primaryTrace.traceId}`}
              activeCopied={copiedKey}
              onCopy={onCopy}
              copyLabel={copyLabel}
              copiedLabel={copiedLabel}
              testId="diag-e2e-inspector-trace-id"
            />
          </div>
        ) : null}
        {entry.rawPath ? (
          <div className="biu-diag-kv">
            <span className="biu-diag-kv-key">{t('e2e.metaRawPath')}</span>
            <span className="biu-diag-kv-val">{entry.rawPath}</span>
          </div>
        ) : null}
        <div className="biu-diag-kv">
          <span className="biu-diag-kv-key">{t('e2e.metaTrigger')}</span>
          <span className="biu-diag-kv-val">{t(`e2e.trigger.${entry.trigger}`)}</span>
        </div>
        <div className="biu-diag-kv">
          <span className="biu-diag-kv-key">API / SQL</span>
          <span className="biu-diag-kv-val">
            {entry.totalApiCount} API · {entry.totalSqlCount} SQL ({formatMs(entry.totalSqlMs)})
          </span>
        </div>
      </div>

      {primaryTrace && primaryTrace.topSql.length > 0 ? (
        <div className="biu-diag-topsql-list">
          <span className="biu-diag-card-label">Top SQL ({primaryTrace.topSql.length})</span>
          {primaryTrace.topSql.slice(0, 2).map((sql, i) => (
            <div key={`${primaryTrace.traceId}-entry-sql-${i}`} className="biu-e2e-sql-card">
              <div className="biu-diag-topsql-row">
                <SqlHighlightedCode sql={sql.fingerprint} />
                <strong>{formatMs(sql.durationMs)}</strong>
              </div>
              <div className="biu-diag-controls">
                <button
                  type="button"
                  className="biu-diag-btn"
                  data-testid={i === 0 ? 'diag-e2e-filter-this-sql' : `diag-e2e-filter-entry-sql-${i}`}
                  onClick={() => onFilterBySql(sql.fingerprint)}
                >
                  <FunnelIcon aria-hidden />
                  {t('e2ePro.filterTracesWithSql')}
                </button>
              </div>
              {i === 0 ? (
                <SqlExplainPlanBox sql={sql.fingerprint} workspaceId={primaryTrace.workspaceId} />
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </aside>
  )
}

export interface DiagnosticsE2eTracesTabProps {
  snapshot: DiagnosticsSnapshot
  initialNavId?: string
  initialTraceId?: string
  initialSqlFilter?: string
  onInitialTargetConsumed?: () => void
  onClearInitialSqlFilter?: () => void
  onInspectSlowTrace?: (traceId: string) => void
}

export function DiagnosticsE2eTracesTab({
  snapshot,
  initialNavId,
  initialTraceId,
  initialSqlFilter,
  onInitialTargetConsumed,
  onClearInitialSqlFilter,
  onInspectSlowTrace,
}: DiagnosticsE2eTracesTabProps) {
  ensureE2eProStyles()
  const t = useT(DIAGNOSTICS_I18N_NS)
  const locale = useLocale()
  const isEn = locale === 'en-US'
  const [searchText, setSearchText] = useState(() => initialSqlFilter?.trim() ?? '')
  const [activeSqlFilter, setActiveSqlFilter] = useState(() => initialSqlFilter?.trim() ?? '')
  const [filterMode, setFilterMode] = useState<E2eFilterMode>('all')
  const [routeFilter, setRouteFilter] = useState('')
  const [selectedEntryId, setSelectedEntryId] = useState('')
  const [inspectedNode, setInspectedNode] = useState<InspectedNode>({ kind: 'entry' })
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [expandedFetchMap, setExpandedFetchMap] = useState<Record<string, boolean>>({})
  const [copiedKey, setCopiedKey] = useState('')
  const [extraTraces, setExtraTraces] = useState<DiagnosticsTraceItem[]>([])
  const [extraRouteTraces, setExtraRouteTraces] = useState<ClientRouteTraceSample[]>([])
  const [remoteLookupBusy, setRemoteLookupBusy] = useState(false)

  // Pro Recording, Matrix, Critical Path, Split & Zoom states
  const [isPaused, setIsPaused] = useState(false)
  const [frozenSnapshot, setFrozenSnapshot] = useState<E2eDatasetSnapshot | null>(null)
  const [clearWatermark, setClearWatermark] = useState<ClearSessionWatermark | null>(null)
  const [, setLiveStreamTick] = useState(0)
  const [showCriticalPath, setShowCriticalPath] = useState(false)
  const [showRouteMatrix, setShowRouteMatrix] = useState(false)
  const [matrixSortBy, setMatrixSortBy] = useState<RouteMatrixSortKey>('p95')
  const [matrixSortDir, setMatrixSortDir] = useState<'asc' | 'desc'>('desc')
  const [leftPaneWidth, setLeftPaneWidth] = useState(DEFAULT_LEFT_PANE_WIDTH)
  const [isDraggingSplitter, setIsDraggingSplitter] = useState(false)

  const [zoomState, setZoomState] = useState<{ entryId: string; startMs: number; endMs: number } | null>(null)
  const [brushDraft, setBrushDraft] = useState<{ startPct: number; endPct: number; startMs: number; endMs: number } | null>(null)
  const [crosshairState, setCrosshairState] = useState<{ pct: number; ms: number } | null>(null)
  const [hoveredBar, setHoveredBar] = useState<WaterfallHoverBarInfo | null>(null)

  const splitterDragRef = useRef<{ startX: number; startWidth: number } | null>(null)
  const rulerElRef = useRef<HTMLDivElement | null>(null)
  const ganttElRef = useRef<HTMLDivElement | null>(null)
  const brushDragRef = useRef<{
    entryId: string
    timelineMs: number
    winStart: number
    winEnd: number
    startClientX: number
    anchorMs: number
    trackLeft: number
    trackWidth: number
  } | null>(null)

  // 0ms Live Browser Route Stream Subscription (paused when isPaused === true, with lightweight new-count bump)
  useEffect(() => {
    if (isPaused) {
      let lastKnownTopNavId = readLiveBrowserRouteTraces()[0]?.navId ?? ''
      let lastKnownCount = readLiveBrowserRouteTraces().length
      return subscribeLiveBrowserRouteTraces(() => {
        const cur = readLiveBrowserRouteTraces()
        const topId = cur[0]?.navId ?? ''
        if (cur.length !== lastKnownCount || topId !== lastKnownTopNavId) {
          lastKnownCount = cur.length
          lastKnownTopNavId = topId
          setLiveStreamTick((n) => n + 1)
        }
      })
    }
    return subscribeLiveBrowserRouteTraces(() => {
      setLiveStreamTick((n) => n + 1)
    })
  }, [isPaused])

  // Sync incoming cross-tab SQL fingerprint filter
  useEffect(() => {
    const cleanSql = initialSqlFilter?.trim() ?? ''
    if (!cleanSql) return
    setSearchText(cleanSql)
    setActiveSqlFilter(cleanSql)
    setFilterMode('all')
    setRouteFilter('')
  }, [initialSqlFilter])

  // Global window pointer listeners while dragging left-pane splitter
  useEffect(() => {
    if (!isDraggingSplitter) return
    const onMove = (ev: PointerEvent) => {
      const drag = splitterDragRef.current
      if (!drag) return
      const next = Math.round(
        clampNumber(drag.startWidth + (ev.clientX - drag.startX), MIN_LEFT_PANE_WIDTH, MAX_LEFT_PANE_WIDTH),
      )
      setLeftPaneWidth(next)
    }
    const onUp = () => {
      splitterDragRef.current = null
      setIsDraggingSplitter(false)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [isDraggingSplitter])

  const liveBrowserRoutes = readLiveBrowserRouteTraces()
  const mergedRoutes = mergeRouteTraces(snapshot, liveBrowserRoutes, extraRouteTraces)
  const mergedBackend = mergeBackendTraces(snapshot, extraTraces)
  const serverLogs = snapshot.recentLogs ?? []
  const clientErrors = snapshot.clientErrors ?? []

  const rawLiveDataset = buildE2eDataset(mergedRoutes, mergedBackend, serverLogs, clientErrors)
  const liveEntriesAfterClear = filterEntriesAfterWatermark(rawLiveDataset.entries, clearWatermark)

  const liveDataset: E2eDatasetSnapshot = {
    entries: liveEntriesAfterClear,
    linkedBackendTraceCount: clearWatermark
      ? liveEntriesAfterClear.reduce((sum, e) => sum + (e.kind === 'route' ? e.linkedTraces.length : 0), 0)
      : rawLiveDataset.linkedBackendTraceCount,
    totalBackendCount: clearWatermark
      ? liveEntriesAfterClear.reduce((sum, e) => sum + e.linkedTraces.length, 0)
      : mergedBackend.length,
  }

  const activeDataset = isPaused && frozenSnapshot ? frozenSnapshot : liveDataset
  const entries = activeDataset.entries
  const linkedBackendTraceCount = activeDataset.linkedBackendTraceCount
  const totalBackendCount = activeDataset.totalBackendCount

  let pausedNewCount = 0
  if (isPaused && frozenSnapshot) {
    const frozenIds = new Set(frozenSnapshot.entries.map((e) => e.id))
    for (const liveItem of liveEntriesAfterClear) {
      if (!frozenIds.has(liveItem.id)) pausedNewCount += 1
    }
  }

  const routeOnlyEntries = entries.filter((e) => e.kind === 'route')
  const routeAggregations = buildE2eRouteAggregations(routeOnlyEntries)
  const p95RouteMs = computePercentile(
    routeOnlyEntries.map((e) => e.durationMs),
    95,
  )
  const errorEntryCount = entries.filter((e) => e.errorCount > 0).length

  // Route Health Matrix rows
  const matrixSourceEntries = routeOnlyEntries.length > 0 ? routeOnlyEntries : entries
  const matrixRows = buildRouteHealthMatrix(matrixSourceEntries, matrixSortBy, matrixSortDir)

  // Distinct route options with counts
  const routeCounts = new Map<string, number>()
  for (const e of entries) {
    routeCounts.set(e.route, (routeCounts.get(e.route) ?? 0) + 1)
  }
  const routeOptions = [...routeCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))

  const needle = searchText.trim().toLowerCase()
  const filteredEntries = entries.filter((e) => matchesE2eEntry(e, filterMode, routeFilter, needle))
  const filteredRoutes = filteredEntries.filter((e) => e.kind === 'route')
  const filteredUnlinked = filteredEntries.filter((e) => e.kind === 'unlinked')

  // Group unlinked entries by routeGroup (`clientRoute || pattern`)
  const unlinkedByGroup = new Map<string, E2eTimelineEntry[]>()
  for (const item of filteredUnlinked) {
    const list = unlinkedByGroup.get(item.routeGroup)
    if (list) list.push(item)
    else unlinkedByGroup.set(item.routeGroup, [item])
  }

  const orderedVisibleEntries: E2eTimelineEntry[] = [
    ...filteredRoutes,
    ...[...unlinkedByGroup.values()].flat(),
  ]

  const activeEntry =
    filteredEntries.find((e) => e.id === selectedEntryId) ??
    entries.find((e) => e.id === selectedEntryId) ??
    orderedVisibleEntries[0] ??
    null

  const entriesRef = useRef(entries)
  const onConsumedRef = useRef(onInitialTargetConsumed)
  useEffect(() => {
    entriesRef.current = entries
    onConsumedRef.current = onInitialTargetConsumed
  })

  // Deep-link handling for initialNavId / initialTraceId
  useEffect(() => {
    const targetNav = initialNavId?.trim() ?? ''
    const targetTrace = initialTraceId?.trim() ?? ''
    if (!targetNav && !targetTrace) return

    let cancelled = false
    setFilterMode('all')
    setRouteFilter('')
    setSearchText('')
    setActiveSqlFilter('')
    setInspectorOpen(true)

    const currentEntries = entriesRef.current
    const selectInEntries = (): boolean => {
      if (targetNav) {
        const hit = currentEntries.find((e) => e.navId === targetNav)
        if (hit) {
          setSelectedEntryId(hit.id)
          if (targetTrace) {
            const fetchRow = hit.fetchRows.find(
              (r) => r.fetch.traceId === targetTrace || r.trace?.traceId === targetTrace,
            )
            if (fetchRow) {
              setInspectedNode({ kind: 'fetch', fetchKey: fetchRow.key })
              return true
            }
            const agentHit = hit.derivedAgentTraces.find((a) => a.traceId === targetTrace)
            if (agentHit) {
              setInspectedNode({ kind: 'agent', traceId: agentHit.traceId })
              return true
            }
          }
          setInspectedNode({ kind: 'entry' })
          return true
        }
      }
      if (targetTrace) {
        for (const e of currentEntries) {
          const fetchRow = e.fetchRows.find((r) => r.fetch.traceId === targetTrace || r.trace?.traceId === targetTrace)
          if (fetchRow) {
            setSelectedEntryId(e.id)
            setInspectedNode({ kind: 'fetch', fetchKey: fetchRow.key })
            return true
          }
          const agentHit = e.derivedAgentTraces.find((a) => a.traceId === targetTrace)
          if (agentHit) {
            setSelectedEntryId(e.id)
            setInspectedNode({ kind: 'agent', traceId: agentHit.traceId })
            return true
          }
        }
      }
      return false
    }

    if (selectInEntries()) {
      onConsumedRef.current?.()
      return
    }

    const queryId = targetTrace || targetNav
    setRemoteLookupBusy(true)
    void fetchTraceById(queryId).then((res) => {
      if (cancelled) return
      setRemoteLookupBusy(false)
      if (res.ok) {
        const fetchedTraces: DiagnosticsTraceItem[] = []
        if (res.data.trace) fetchedTraces.push(res.data.trace)
        for (const rel of res.data.relatedTraces ?? []) fetchedTraces.push(rel)
        if (fetchedTraces.length > 0) {
          setExtraTraces((prev) => [...prev, ...fetchedTraces])
        }
        if (res.data.routeTrace) {
          const rt = res.data.routeTrace
          setExtraRouteTraces((prev) => [...prev, rt])
          setSelectedEntryId(`route:${rt.navId}`)
        } else if (res.data.trace?.parentTraceId) {
          setSelectedEntryId(`route:${res.data.trace.parentTraceId}`)
        } else if (res.data.trace) {
          setSelectedEntryId(`unlinked:tr:${res.data.trace.traceId}`)
        }
      }
      onConsumedRef.current?.()
    })

    return () => {
      cancelled = true
    }
  }, [initialNavId, initialTraceId])

  const handleTogglePause = () => {
    if (!isPaused) {
      setFrozenSnapshot(liveDataset)
      setIsPaused(true)
    } else {
      setIsPaused(false)
      setFrozenSnapshot(null)
    }
  }

  const handleClearSession = () => {
    const nowTs = Date.now()
    const maxTs = rawLiveDataset.entries.reduce((m, item) => Math.max(m, item.startedAt), 0)
    const clearedIds = new Set(rawLiveDataset.entries.map((item) => item.id))
    clearLiveBrowserRouteTraces()
    setClearWatermark({
      clearedAfterTs: nowTs,
      maxEntryTsAtClear: maxTs,
      clearedIds,
    })
    if (isPaused) {
      setFrozenSnapshot({ entries: [], linkedBackendTraceCount: 0, totalBackendCount: 0 })
    }
    setSelectedEntryId('')
    setInspectedNode({ kind: 'entry' })
    setZoomState(null)
    setLiveStreamTick((n) => n + 1)
  }

  const handleRestoreSession = () => {
    setClearWatermark(null)
    if (isPaused) {
      setIsPaused(false)
      setFrozenSnapshot(null)
    }
    setLiveStreamTick((n) => n + 1)
  }

  const handleCompanionSplit = () => {
    emitAppEvent('biu:open-observability-tab', { tab: 'e2e-traces', split: 'right' })
  }

  const handleToggleMatrixSort = (col: RouteMatrixSortKey) => {
    if (matrixSortBy === col) {
      setMatrixSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'))
    } else {
      setMatrixSortBy(col)
      setMatrixSortDir(col === 'route' ? 'asc' : 'desc')
    }
  }

  const handleSelectMatrixRoute = (route: string) => {
    setRouteFilter((prev) => (prev === route ? '' : route))
  }

  const handleClearSqlFilter = () => {
    setActiveSqlFilter('')
    setSearchText('')
    onClearInitialSqlFilter?.()
  }

  const handleFilterBySql = (sqlFingerprint: string) => {
    const clean = sqlFingerprint.trim()
    if (!clean) return
    setSearchText(clean)
    setActiveSqlFilter(clean)
    setFilterMode('all')
    setRouteFilter('')
  }

  const handleCopy = (key: string, text: string) => {
    void copyTextToClipboard(text).then((ok) => {
      if (ok) setCopiedKey(key)
    })
  }

  const handleFetchRemoteTrace = async (traceId: string) => {
    const clean = traceId.trim()
    if (!clean || remoteLookupBusy) return
    setRemoteLookupBusy(true)
    const res = await fetchTraceById(clean)
    setRemoteLookupBusy(false)
    if (res.ok) {
      const nextTraces: DiagnosticsTraceItem[] = []
      if (res.data.trace) nextTraces.push(res.data.trace)
      for (const rel of res.data.relatedTraces ?? []) nextTraces.push(rel)
      if (nextTraces.length > 0) setExtraTraces((prev) => [...prev, ...nextTraces])
      if (res.data.routeTrace) {
        const rt = res.data.routeTrace
        setExtraRouteTraces((prev) => [...prev, rt])
      }
    }
  }

  const filterLabel = (mode: E2eFilterMode): string => {
    if (mode === 'slow') return t('e2e.filterSlow')
    if (mode === 'errors') return t('e2e.filterErrors')
    if (mode === 'sql') return t('e2e.filterSql')
    if (mode === 'agent') return t('e2e.filterAgent')
    return t('e2e.filterAll')
  }

  // Compute waterfall scale and critical path for activeEntry without squashing primary bars when trailing async work runs much later
  let timelineMs = 1
  let slowestFetchIdx = -1
  if (activeEntry) {
    let coreSyncEnd = Math.max(activeEntry.durationMs, 1)
    let maxAllSyncEnd = coreSyncEnd
    let slowestDur = -1
    for (let i = 0; i < activeEntry.fetchRows.length; i += 1) {
      const row = activeEntry.fetchRows[i]!
      const dur = row.effectiveDurationMs
      if (dur > slowestDur) {
        slowestDur = dur
        slowestFetchIdx = i
      }
      const rowEnd = Math.max(0, row.fetch.startOffsetMs) + dur
      maxAllSyncEnd = Math.max(maxAllSyncEnd, rowEnd)
      if (!row.trailingAsync) {
        coreSyncEnd = Math.max(coreSyncEnd, rowEnd)
      }
    }
    const syncTimelineMs = maxAllSyncEnd <= coreSyncEnd * 3 ? maxAllSyncEnd : coreSyncEnd
    let maxAsyncEnd = syncTimelineMs
    for (const ag of activeEntry.derivedAgentTraces) {
      const offset = Math.max(0, ag.ts - activeEntry.startedAt)
      let agDur = Math.max(0, ag.totalMs)
      for (const sp of resolveTraceSpans(ag).spans) {
        agDur = Math.max(agDur, Math.max(0, sp.startOffsetMs) + Math.max(0, sp.durationMs))
      }
      maxAsyncEnd = Math.max(maxAsyncEnd, offset + agDur)
    }
    timelineMs = maxAsyncEnd <= syncTimelineMs * 3 ? maxAsyncEnd : syncTimelineMs
  }

  const activeZoom =
    zoomState && activeEntry && zoomState.entryId === activeEntry.id ? zoomState : null
  const viewStartMs = activeZoom ? activeZoom.startMs : 0
  const viewEndMs = activeZoom ? activeZoom.endMs : timelineMs
  const viewSpanMs = Math.max(0.1, viewEndMs - viewStartMs)

  const criticalPath = activeEntry
    ? computeCriticalPath(
        activeEntry.fetchRows.map((row) => ({
          key: row.key,
          startOffsetMs: row.fetch.startOffsetMs,
          durationMs: Math.max(row.fetch.durationMs, row.trace?.totalMs ?? 0),
          spans: row.spans,
        })),
      )
    : { criticalFetchKeys: new Set<string>(), criticalSpanIds: new Set<string>() }

  const isFetchExpanded = (row: JoinedFetchRow, idx: number, totalFetches: number): boolean => {
    const explicit = expandedFetchMap[row.key]
    if (typeof explicit === 'boolean') return explicit
    if (row.spans.length === 0) return false
    if (totalFetches <= 5) return true
    const hasErr = Boolean(
      row.fetch.error || (row.fetch.status ?? 200) >= 400 || row.spans.some((s) => s.status === 'error'),
    )
    return hasErr || idx === slowestFetchIdx
  }

  const toggleFetchExpanded = (row: JoinedFetchRow, currentOpen: boolean) => {
    setExpandedFetchMap((prev) => ({ ...prev, [row.key]: !currentOpen }))
  }

  const handleSelectEntry = (entryId: string) => {
    setSelectedEntryId(entryId)
    setInspectedNode({ kind: 'entry' })
    setCrosshairState(null)
    setHoveredBar(null)
  }

  const handleInspectNode = (node: InspectedNode) => {
    setInspectedNode(node)
    setInspectorOpen(true)
  }

  // Left-pane splitter drag handlers
  const handleSplitterPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    safeSetPointerCapture(e.currentTarget, e.pointerId)
    splitterDragRef.current = { startX: e.clientX, startWidth: leftPaneWidth }
    setIsDraggingSplitter(true)
  }

  const handleSplitterPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = splitterDragRef.current
    if (!drag) return
    const next = Math.round(
      clampNumber(drag.startWidth + (e.clientX - drag.startX), MIN_LEFT_PANE_WIDTH, MAX_LEFT_PANE_WIDTH),
    )
    setLeftPaneWidth(next)
  }

  const handleSplitterPointerUp = () => {
    if (!splitterDragRef.current) return
    splitterDragRef.current = null
    setIsDraggingSplitter(false)
  }

  // Ruler Brush Zoom pointer handlers
  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activeEntry) return
    if (e.button !== 0 && e.pointerType === 'mouse') return
    safeSetPointerCapture(e.currentTarget, e.pointerId)
    const bounds = resolveHorizontalTrackBounds(e.currentTarget, '.biu-diag-gantt-ticks', 400)
    const ratio = clampNumber((e.clientX - bounds.left) / bounds.width, 0, 1)
    const anchorMs = viewStartMs + ratio * viewSpanMs
    brushDragRef.current = {
      entryId: activeEntry.id,
      timelineMs,
      winStart: viewStartMs,
      winEnd: viewEndMs,
      startClientX: e.clientX,
      anchorMs,
      trackLeft: bounds.left,
      trackWidth: bounds.width,
    }
    setBrushDraft({
      startPct: ratio * 100,
      endPct: ratio * 100,
      startMs: anchorMs,
      endMs: anchorMs,
    })
  }

  const handleRulerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = brushDragRef.current
    if (!drag) return
    const ratio = clampNumber((e.clientX - drag.trackLeft) / drag.trackWidth, 0, 1)
    const curMs = drag.winStart + ratio * Math.max(0.1, drag.winEnd - drag.winStart)
    const anchorPct =
      ((drag.anchorMs - drag.winStart) / Math.max(0.1, drag.winEnd - drag.winStart)) * 100
    const curPct = ratio * 100
    setBrushDraft({
      startPct: Math.min(anchorPct, curPct),
      endPct: Math.max(anchorPct, curPct),
      startMs: Math.min(drag.anchorMs, curMs),
      endMs: Math.max(drag.anchorMs, curMs),
    })
  }

  const finishRulerBrush = (clientX: number, cancelled = false) => {
    const drag = brushDragRef.current
    if (!drag) return
    brushDragRef.current = null
    setBrushDraft(null)
    if (cancelled || Math.abs(clientX - drag.startClientX) < 5) return

    const ratio = clampNumber((clientX - drag.trackLeft) / drag.trackWidth, 0, 1)
    const endMs = drag.winStart + ratio * Math.max(0.1, drag.winEnd - drag.winStart)
    const clamped = clampZoomWindow(drag.anchorMs, endMs, drag.timelineMs, 5)
    setZoomState({
      entryId: drag.entryId,
      startMs: clamped.startMs,
      endMs: clamped.endMs,
    })
  }

  // Gantt Hover Crosshair handler
  const handleGanttMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const container = ganttElRef.current ?? e.currentTarget
    const bounds = resolveHorizontalTrackBounds(container, '.biu-diag-gantt-ticks', 400)
    const relX = e.clientX - bounds.left
    if (relX < 0 || relX > bounds.width) {
      setCrosshairState(null)
      return
    }
    const pct = clampNumber((relX / bounds.width) * 100, 0, 100)
    const ms = viewStartMs + (pct / 100) * viewSpanMs
    setCrosshairState({ pct, ms })
  }

  const handleGanttMouseLeave = () => {
    setCrosshairState(null)
    setHoveredBar(null)
  }

  // Keyboard navigation across entries + Escape to clear zoom or collapse inspector
  const handleWorkspaceKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      if (activeZoom) {
        e.preventDefault()
        setZoomState(null)
        return
      }
      if (inspectorOpen) {
        e.preventDefault()
        setInspectorOpen(false)
        return
      }
    }

    const targetTag = (e.target as HTMLElement | null)?.tagName
    if (targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT') {
      return
    }

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (orderedVisibleEntries.length === 0) return
      e.preventDefault()
      const curIdx = orderedVisibleEntries.findIndex((item) => item.id === activeEntry?.id)
      const nextIdx =
        e.key === 'ArrowDown'
          ? curIdx < 0
            ? 0
            : Math.min(orderedVisibleEntries.length - 1, curIdx + 1)
          : curIdx <= 0
            ? 0
            : curIdx - 1
      const nextItem = orderedVisibleEntries[nextIdx]
      if (nextItem && nextItem.id !== activeEntry?.id) {
        handleSelectEntry(nextItem.id)
      }
    }
  }

  const splitCssVars = {
    '--biu-e2e-left-w': `${leftPaneWidth}px`,
  } as React.CSSProperties

  return (
    <div
      className="biu-diag-section biu-e2e-pro-root"
      data-testid="diag-tab-e2e-traces"
      tabIndex={-1}
      onKeyDown={handleWorkspaceKeyDown}
    >
      {/* DevTools Network-Style Recording & Analysis Strip */}
      <div className="biu-e2e-rec-strip" data-testid="diag-e2e-recording-strip">
        <div className="biu-e2e-rec-group">
          <button
            type="button"
            data-testid="diag-e2e-record-toggle"
            aria-pressed={isPaused}
            title={isPaused ? t('e2ePro.resumeHint') : t('e2ePro.pauseHint')}
            className={`biu-diag-btn ${isPaused ? 'is-rec-paused' : 'is-rec-live'}`}
            onClick={handleTogglePause}
          >
            <span className={`biu-e2e-rec-dot${isPaused ? ' is-paused' : ''}`} aria-hidden />
            {isPaused ? <PlayIcon aria-hidden /> : <PauseIcon aria-hidden />}
            <span>
              {isPaused
                ? pausedNewCount > 0
                  ? t('e2ePro.pausedWithNew', { count: pausedNewCount })
                  : t('e2ePro.pausedFrozen')
                : t('e2ePro.liveRecording')}
            </span>
          </button>

          <button
            type="button"
            className="biu-diag-btn"
            data-testid="diag-e2e-clear-session"
            title={t('e2ePro.clearSessionHint')}
            onClick={handleClearSession}
          >
            <NoSymbolIcon aria-hidden />
            {t('e2ePro.clearSession')}
          </button>

          {clearWatermark ? (
            <button
              type="button"
              className="biu-diag-btn is-toggled"
              data-testid="diag-e2e-restore-session"
              onClick={handleRestoreSession}
            >
              <ArrowPathIcon aria-hidden />
              {t('e2ePro.restoreAll')}
            </button>
          ) : null}

          <button
            type="button"
            className={`biu-diag-btn${showCriticalPath ? ' is-toggled' : ''}`}
            data-testid="diag-e2e-critical-path-toggle"
            aria-pressed={showCriticalPath}
            title={t('e2ePro.criticalPathHint')}
            onClick={() => setShowCriticalPath((prev) => !prev)}
          >
            <BoltIcon aria-hidden />
            {t('e2ePro.criticalPath')}
          </button>

          <button
            type="button"
            className={`biu-diag-btn${showRouteMatrix ? ' is-toggled' : ''}`}
            data-testid="diag-e2e-matrix-toggle"
            aria-pressed={showRouteMatrix}
            onClick={() => setShowRouteMatrix((prev) => !prev)}
          >
            <TableCellsIcon aria-hidden />
            {t('e2ePro.routeMatrix')}
          </button>
        </div>

        <div className="biu-e2e-rec-group">
          <span className="biu-diag-muted">{t('e2ePro.kbdHint')}</span>
          <button
            type="button"
            className="biu-diag-btn"
            data-testid="diag-e2e-split-right-btn"
            title={t('e2ePro.companionSplitHint')}
            onClick={handleCompanionSplit}
          >
            <RectangleGroupIcon aria-hidden />
            {t('e2ePro.companionSplit')}
          </button>
        </div>
      </div>

      {/* Top KPI Summary Bar */}
      <div className="biu-diag-grid-4" data-testid="diag-e2e-kpis">
        <div className="biu-diag-card is-flat" data-testid="diag-e2e-kpi-routes">
          <span className="biu-diag-card-label">{t('e2e.kpiRoutes')}</span>
          <div className="biu-diag-kpi-val">{formatCount(routeOnlyEntries.length)}</div>
        </div>
        <div className="biu-diag-card is-flat" data-testid="diag-e2e-kpi-linked">
          <span className="biu-diag-card-label">{t('e2e.kpiLinkedTraces')}</span>
          <div className="biu-diag-kpi-val">
            {formatCount(linkedBackendTraceCount)} / {formatCount(totalBackendCount)}
          </div>
        </div>
        <div className="biu-diag-card is-flat" data-testid="diag-e2e-kpi-p95">
          <span className="biu-diag-card-label">{t('e2e.kpiP95Latency')}</span>
          <div
            className={`biu-diag-kpi-val${
              p95RouteMs != null && p95RouteMs >= 1000
                ? ' is-danger'
                : p95RouteMs != null && p95RouteMs >= SLOW_ROUTE_LATENCY_MS
                  ? ' is-warn'
                  : ''
            }`}
          >
            {formatMs(p95RouteMs)}
          </div>
        </div>
        <div className="biu-diag-card is-flat" data-testid="diag-e2e-kpi-errors">
          <span className="biu-diag-card-label">{t('e2e.kpiErrors')}</span>
          <div className={`biu-diag-kpi-val${errorEntryCount > 0 ? ' is-danger' : ' is-ok'}`}>
            {formatCount(errorEntryCount)}
          </div>
        </div>
      </div>

      {/* Expandable Route Health Matrix */}
      {showRouteMatrix && matrixRows.length > 0 ? (
        <E2eRouteHealthMatrix
          rows={matrixRows}
          activeRouteFilter={routeFilter}
          sortBy={matrixSortBy}
          sortDir={matrixSortDir}
          onToggleSort={handleToggleMatrixSort}
          onSelectRoute={handleSelectMatrixRoute}
        />
      ) : null}

      {/* Route Aggregation Summary Table (Per-Navigation SQL & Latency) */}
      {routeAggregations.length > 0 ? (
        <div className="biu-diag-section" data-testid="diag-e2e-route-summary">
          <div className="biu-diag-section-head">
            <h4 className="biu-diag-section-title">
              {isEn ? 'Route Aggregation (Per-Navigation SQL & Latency)' : '路由聚合统计（单次导航 SQL 与延迟）'}
            </h4>
            <span className="biu-diag-muted">
              {isEn
                ? `${routeAggregations.length} routes · click a row to filter`
                : `${routeAggregations.length} 条路由 · 点击行可按路由筛选`}
            </span>
          </div>
          <div className="biu-diag-table-wrap">
            <table className="biu-diag-table" data-testid="diag-e2e-route-summary-table">
              <thead>
                <tr>
                  <th>{isEn ? 'Route' : '前端路由'}</th>
                  <th className="is-num">{isEn ? 'Visits' : '访问次数'}</th>
                  <th className="is-num">P50</th>
                  <th className="is-num">P95</th>
                  <th className="is-num">{isEn ? 'Avg API / Nav' : '均 API / 次'}</th>
                  <th className="is-num">{isEn ? 'Avg SQL / Nav' : '均 SQL / 次'}</th>
                  <th className="is-num">{isEn ? 'Max SQL / Nav' : '峰值 SQL / 次'}</th>
                  <th className="is-num">{isEn ? 'Avg SQL Time (Total)' : '均 SQL 耗时（累计）'}</th>
                  <th className="is-num">{isEn ? 'Errors' : '异常'}</th>
                </tr>
              </thead>
              <tbody>
                {routeAggregations.map((row) => {
                  const isFiltered = routeFilter === row.route
                  return (
                    <tr
                      key={row.route}
                      data-testid={`diag-e2e-route-agg-${row.route}`}
                      style={{
                        cursor: 'pointer',
                        ...(isFiltered ? { background: 'var(--biu-color-bg-hover)' } : {}),
                      }}
                      onClick={() => setRouteFilter((prev) => (prev === row.route ? '' : row.route))}
                    >
                      <td>
                        <span className="biu-diag-code">{row.route}</span>
                      </td>
                      <td className="is-num">{formatCount(row.visits)}</td>
                      <td className="is-num">{formatMs(row.p50Ms)}</td>
                      <td className="is-num">
                        <strong>{formatMs(row.p95Ms)}</strong>
                      </td>
                      <td className="is-num">{row.avgApiPerNav}</td>
                      <td className="is-num" data-testid={`diag-e2e-route-avg-sql-${row.route}`}>
                        {row.avgSqlPerNav}
                      </td>
                      <td className="is-num" data-testid={`diag-e2e-route-max-sql-${row.route}`}>
                        {row.maxSqlPerNav >= 20 ? (
                          <span className={`biu-diag-tag is-${row.maxSqlPerNav >= 50 ? 'danger' : 'warn'}`}>
                            {formatCount(row.maxSqlPerNav)}
                          </span>
                        ) : (
                          formatCount(row.maxSqlPerNav)
                        )}
                      </td>
                      <td className="is-num" data-testid={`diag-e2e-route-total-sql-${row.route}`}>
                        {formatMs(row.avgSqlMsPerNav)}{' '}
                        <span className="biu-diag-muted">({formatCount(row.totalSqlCount)})</span>
                      </td>
                      <td className="is-num">
                        {row.errorVisits > 0 ? (
                          <span className="biu-diag-tag is-danger">{formatCount(row.errorVisits)}</span>
                        ) : (
                          '0'
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {/* Filter Toolbar */}
      <div className="biu-diag-toolbar">
        <div className="biu-diag-controls" style={{ flex: 1 }}>
          <input
            type="search"
            className="biu-diag-input"
            style={{ flex: 1, minWidth: 200 }}
            data-testid="diag-e2e-search"
            placeholder={t('e2e.searchPlaceholder')}
            value={searchText}
            onChange={(e) => {
              const val = e.target.value
              setSearchText(val)
              if (!val.trim() && activeSqlFilter) {
                setActiveSqlFilter('')
                onClearInitialSqlFilter?.()
              }
            }}
          />
          {activeSqlFilter ? (
            <span className="biu-e2e-sql-pill" data-testid="diag-e2e-sql-filter-pill">
              <span>{t('e2ePro.activeSqlFilter')}:</span>
              <span className="biu-e2e-sql-pill-text" title={activeSqlFilter}>
                {activeSqlFilter}
              </span>
              <button
                type="button"
                className="biu-e2e-sql-pill-clear"
                data-testid="diag-e2e-clear-sql-filter"
                aria-label={t('common.clear')}
                onClick={handleClearSqlFilter}
              >
                ×
              </button>
            </span>
          ) : null}
          <select
            className="biu-diag-select"
            aria-label={t('e2e.routeSelectAria')}
            data-testid="diag-e2e-route-select"
            value={routeFilter}
            onChange={(e) => setRouteFilter(e.target.value)}
          >
            <option value="">{t('e2e.routeAll', { count: entries.length })}</option>
            {routeOptions.map(([route, cnt]) => (
              <option key={route} value={route}>
                {route} ({cnt})
              </option>
            ))}
          </select>
          {searchText || filterMode !== 'all' || routeFilter || activeSqlFilter ? (
            <button
              type="button"
              className="biu-diag-btn"
              data-testid="diag-e2e-clear-filters"
              onClick={() => {
                setSearchText('')
                setActiveSqlFilter('')
                setFilterMode('all')
                setRouteFilter('')
                onClearInitialSqlFilter?.()
              }}
            >
              {t('common.clear')}
            </button>
          ) : null}
        </div>

        <div className="biu-diag-seg" role="group" aria-label={t('e2e.filterAria')}>
          {FILTER_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              data-testid={`diag-e2e-filter-${mode}`}
              className={`biu-diag-seg-btn${filterMode === mode ? ' is-active' : ''}`}
              onClick={() => setFilterMode(mode)}
            >
              {filterLabel(mode)}
            </button>
          ))}
        </div>
      </div>

      {filteredEntries.length === 0 ? (
        <div className="biu-diag-empty" data-testid="diag-e2e-empty">
          <div>{entries.length === 0 ? t('e2e.emptyNone') : t('e2e.emptyFiltered')}</div>
          {clearWatermark ? (
            <div style={{ marginTop: 8 }}>
              <button
                type="button"
                className="biu-diag-btn is-primary"
                onClick={handleRestoreSession}
              >
                <ArrowPathIcon aria-hidden />
                {t('e2ePro.restoreAll')}
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <div
          className={`biu-diag-e2e-split is-pro${inspectorOpen && activeEntry ? ' has-inspector' : ''}`}
          style={splitCssVars}
        >
          {/* Left Resizable Master List */}
          <div
            className="biu-diag-e2e-pane biu-e2e-left-pane"
            data-testid="diag-e2e-list"
            data-left-width={leftPaneWidth}
          >
            {filteredRoutes.length > 0 ? (
              <>
                <div className="biu-diag-e2e-group-label">
                  <span>{t('e2e.groupRoutes', { count: filteredRoutes.length })}</span>
                </div>
                <div className="biu-diag-e2e-list">
                  {filteredRoutes.map((entry) => (
                    <E2eEntryCard
                      key={entry.id}
                      entry={entry}
                      isSelected={activeEntry?.id === entry.id}
                      onSelect={handleSelectEntry}
                    />
                  ))}
                </div>
              </>
            ) : null}

            {filteredUnlinked.length > 0 ? (
              <>
                <div className="biu-diag-e2e-group-label" data-testid="diag-e2e-unlinked-group">
                  <span>{t('e2e.groupUnlinked', { count: filteredUnlinked.length })}</span>
                </div>
                <div className="biu-diag-e2e-list">
                  {[...unlinkedByGroup.entries()].map(([groupName, groupItems]) => (
                    <div key={groupName} className="biu-diag-section" style={{ gap: 4 }}>
                      <span className="biu-diag-muted" style={{ paddingLeft: 4 }}>
                        {groupName} ({groupItems.length})
                      </span>
                      {groupItems.map((entry) => (
                        <E2eEntryCard
                          key={entry.id}
                          entry={entry}
                          isSelected={activeEntry?.id === entry.id}
                          onSelect={handleSelectEntry}
                        />
                      ))}
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </div>

          {/* Draggable Splitter Handle (220px..480px) */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-valuenow={leftPaneWidth}
            aria-valuemin={MIN_LEFT_PANE_WIDTH}
            aria-valuemax={MAX_LEFT_PANE_WIDTH}
            data-testid="diag-e2e-splitter-left"
            className={`biu-e2e-splitter${isDraggingSplitter ? ' is-dragging' : ''}`}
            onPointerDown={handleSplitterPointerDown}
            onPointerMove={handleSplitterPointerMove}
            onPointerUp={handleSplitterPointerUp}
            onPointerCancel={handleSplitterPointerUp}
          />

          {/* Center Interactive Gantt Waterfall */}
          {activeEntry ? (
            <div className="biu-diag-e2e-pane biu-e2e-center-pane" data-testid="diag-e2e-waterfall">
              <div className="biu-diag-section-head">
                <div>
                  <h4 className="biu-diag-section-title">{t('e2e.waterfallTitle')}</h4>
                  <span className="biu-diag-muted">{t('e2ePro.rulerZoomHint')}</span>
                </div>
                <div className="biu-diag-trace-meta">
                  {activeZoom ? (
                    <>
                      <span className="biu-diag-tag is-accent" data-testid="diag-e2e-zoom-pill">
                        {t('e2ePro.zoomRange', {
                          start: formatMs(activeZoom.startMs),
                          end: formatMs(activeZoom.endMs),
                        })}
                      </span>
                      <button
                        type="button"
                        className="biu-diag-btn"
                        data-testid="diag-e2e-zoom-reset"
                        onClick={() => setZoomState(null)}
                      >
                        {t('e2ePro.resetZoom')}
                      </button>
                    </>
                  ) : null}
                  {activeEntry.navId ? <span className="biu-diag-chip">nav:{activeEntry.navId}</span> : null}
                  <span className="biu-diag-tag is-accent">{formatMs(timelineMs)}</span>
                  {!inspectorOpen ? (
                    <button
                      type="button"
                      className="biu-diag-btn"
                      data-testid="diag-e2e-inspector-open"
                      onClick={() => setInspectorOpen(true)}
                    >
                      {t('e2ePro.showInspector')}
                    </button>
                  ) : null}
                </div>
              </div>

              {hoveredBar ? (
                <div className="biu-e2e-hover-tooltip" data-testid="diag-e2e-hover-tooltip">
                  <div className="biu-diag-trace-meta">
                    <span className="biu-diag-tag is-accent">{hoveredBar.badge}</span>
                    {hoveredBar.isCritical ? (
                      <span className="biu-diag-tag is-warn">{t('e2ePro.criticalBadge')}</span>
                    ) : null}
                    <span className="biu-diag-code">{hoveredBar.title}</span>
                  </div>
                  <div className="biu-diag-controls">
                    <span className="biu-diag-muted">+{formatMs(hoveredBar.startMs)}</span>
                    <strong>{formatMs(hoveredBar.durationMs)}</strong>
                    <span className="biu-diag-chip">{hoveredBar.sharePct.toFixed(1)}%</span>
                  </div>
                </div>
              ) : null}

              <div
                ref={ganttElRef}
                className="biu-diag-gantt biu-e2e-gantt-scroll"
                onMouseMove={handleGanttMouseMove}
                onMouseLeave={handleGanttMouseLeave}
              >
                {/* Full-Height Vertical Hover Crosshair Overlay */}
                {crosshairState ? (
                  <div className="biu-e2e-crosshair-overlay" aria-hidden>
                    <div />
                    <div className="biu-e2e-crosshair-track">
                      <div
                        className="biu-e2e-crosshair-line"
                        data-testid="diag-e2e-crosshair"
                        style={{ left: `${crosshairState.pct.toFixed(2)}%` }}
                      />
                      <span
                        className="biu-e2e-crosshair-pill"
                        data-testid="diag-e2e-crosshair-pill"
                        style={{ left: `${clampNumber(crosshairState.pct, 6, 94).toFixed(2)}%` }}
                      >
                        +{formatMs(crosshairState.ms)}
                      </span>
                    </div>
                  </div>
                ) : null}

                {/* Unified sticky millisecond ruler with Brush Zoom */}
                <div
                  ref={rulerElRef}
                  className="biu-diag-gantt-ruler is-interactive"
                  data-testid="diag-e2e-ruler"
                  title={t('e2ePro.rulerZoomHint')}
                  onPointerDown={handleRulerPointerDown}
                  onPointerMove={handleRulerPointerMove}
                  onPointerUp={(e) => finishRulerBrush(e.clientX, false)}
                  onPointerCancel={(e) => finishRulerBrush(e.clientX, true)}
                  onDoubleClick={() => setZoomState(null)}
                >
                  <span>{activeEntry.route}</span>
                  <div className="biu-diag-gantt-ticks biu-e2e-ruler-track">
                    <span>{formatMs(viewStartMs)}</span>
                    <span>{formatMs(viewStartMs + viewSpanMs * 0.25)}</span>
                    <span>{formatMs(viewStartMs + viewSpanMs * 0.5)}</span>
                    <span>{formatMs(viewStartMs + viewSpanMs * 0.75)}</span>
                    <span>{formatMs(viewEndMs)}</span>
                    {brushDraft ? (
                      <div
                        className="biu-e2e-brush-overlay"
                        data-testid="diag-e2e-brush-overlay"
                        style={{
                          left: `${brushDraft.startPct.toFixed(2)}%`,
                          width: `${Math.max(0.5, brushDraft.endPct - brushDraft.startPct).toFixed(2)}%`,
                        }}
                      />
                    ) : null}
                  </div>
                </div>

                {/* Layer 1: Frontend Route Bar */}
                {activeEntry.kind === 'route' ? (
                  <div className="biu-diag-gantt-layer">
                    <div className="biu-diag-gantt-layer-title">{t('e2e.layerRoute')}</div>
                    <div
                      role="button"
                      tabIndex={0}
                      data-testid="diag-e2e-bar-route"
                      className={`biu-diag-gantt-row${inspectedNode.kind === 'entry' ? ' is-selected' : ''}`}
                      onClick={() => handleInspectNode({ kind: 'entry' })}
                      onMouseEnter={() =>
                        setHoveredBar({
                          title: activeEntry.rawPath || activeEntry.route,
                          badge: t(`e2e.trigger.${activeEntry.trigger}`),
                          startMs: 0,
                          durationMs: activeEntry.durationMs,
                          sharePct: formatSharePct(activeEntry.durationMs, timelineMs),
                          isCritical: showCriticalPath,
                        })
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          handleInspectNode({ kind: 'entry' })
                        }
                      }}
                    >
                      <div className="biu-diag-gantt-label">
                        <span className="biu-diag-tag is-accent">
                          {t(`e2e.trigger.${activeEntry.trigger}`)}
                        </span>
                        <span className="biu-diag-gantt-name">{activeEntry.route}</span>
                      </div>
                      <div className="biu-diag-gantt-track">
                        <div
                          className={`biu-diag-gantt-bar is-route${
                            activeEntry.errorCount > 0 ? ' is-error' : ''
                          }${showCriticalPath ? ' is-critical' : ''}`}
                          style={computeZoomedBarStyle(0, activeEntry.durationMs, viewStartMs, viewEndMs)}
                        />
                        <span className="biu-diag-gantt-dur">{formatMs(activeEntry.durationMs)}</span>
                      </div>
                    </div>
                  </div>
                ) : null}

                {/* Layer 2 & Layer 3: API Fetch Bars + Expandable Backend Internal Span Waterfall */}
                <div className="biu-diag-gantt-layer">
                  <div className="biu-diag-gantt-layer-title">
                    {t('e2e.layerFetches', { count: activeEntry.fetchRows.length })}
                  </div>
                  {activeEntry.fetchRows.map((row, idx) => {
                    const expanded = isFetchExpanded(row, idx, activeEntry.fetchRows.length)
                    const isFetchSelected =
                      inspectedNode.kind === 'fetch' && inspectedNode.fetchKey === row.key
                    const status = row.fetch.status ?? row.trace?.status
                    const isErr = Boolean(row.fetch.error || (status !== undefined && status >= 400))
                    const dur = row.effectiveDurationMs
                    const rowLayout = computeGroupBarLayout(row.fetch.startOffsetMs, dur, timelineMs)
                    const isFetchCritical = showCriticalPath && criticalPath.criticalFetchKeys.has(row.key)
                    const isFetchDimmed = showCriticalPath && !isFetchCritical

                    return (
                      <div key={row.key} className="biu-diag-section" style={{ gap: 2 }}>
                        <div
                          role="button"
                          tabIndex={0}
                          data-testid={`diag-e2e-fetch-row-${idx}`}
                          data-trace-id={row.fetch.traceId || row.trace?.traceId || undefined}
                          data-critical={isFetchCritical ? 'true' : undefined}
                          className={`biu-diag-gantt-row${isFetchSelected ? ' is-selected' : ''}${
                            isFetchDimmed ? ' is-dimmed' : ''
                          }`}
                          onClick={() => handleInspectNode({ kind: 'fetch', fetchKey: row.key })}
                          onMouseEnter={() =>
                            setHoveredBar({
                              title: `${row.fetch.method} ${row.fetch.path}`,
                              badge: status !== undefined ? `HTTP ${status}` : row.fetch.method,
                              startMs: row.fetch.startOffsetMs,
                              durationMs: dur,
                              sharePct: formatSharePct(dur, timelineMs),
                              isCritical: isFetchCritical,
                            })
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              handleInspectNode({ kind: 'fetch', fetchKey: row.key })
                            }
                          }}
                        >
                          <div className="biu-diag-gantt-label">
                            {row.spans.length > 0 ? (
                              <button
                                type="button"
                                className="biu-diag-chevron-btn"
                                data-testid={`diag-e2e-fetch-toggle-${idx}`}
                                aria-expanded={expanded}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  toggleFetchExpanded(row, expanded)
                                }}
                              >
                                {expanded ? (
                                  <ChevronDownIcon width={12} height={12} aria-hidden />
                                ) : (
                                  <ChevronRightIcon width={12} height={12} aria-hidden />
                                )}
                              </button>
                            ) : (
                              <span style={{ width: 16, flex: 'none' }} />
                            )}
                            {status !== undefined ? (
                              <span
                                className={`biu-diag-tag is-${status >= 500 ? 'danger' : status >= 400 ? 'warn' : 'ok'}`}
                              >
                                {status}
                              </span>
                            ) : null}
                            <span className="biu-diag-gantt-name" title={`${row.fetch.method} ${row.fetch.path}`}>
                              {row.fetch.method} {row.fetch.path}
                            </span>
                          </div>

                          <div className="biu-diag-gantt-track">
                            <div
                              className={`biu-diag-gantt-bar is-fetch${isErr ? ' is-error' : ''}${
                                isFetchCritical ? ' is-critical' : ''
                              }`}
                              style={
                                !activeZoom && rowLayout.overflowed
                                  ? rowLayout.parentStyle
                                  : computeZoomedBarStyle(
                                      row.fetch.startOffsetMs,
                                      dur,
                                      viewStartMs,
                                      viewEndMs,
                                    )
                              }
                            />
                            <span className="biu-diag-gantt-dur">
                              {rowLayout.overflowed
                                ? `+${formatMs(row.fetch.startOffsetMs)} · ${formatMs(dur)}`
                                : formatMs(dur)}
                            </span>
                          </div>
                        </div>

                        {/* Layer 3: Backend Internal Spans */}
                        {expanded && row.spans.length > 0 ? (
                          <div className="biu-diag-section" style={{ gap: 2 }} data-testid={`diag-e2e-spans-${idx}`}>
                            {row.spans.map((span) => {
                              const isSpanSelected =
                                inspectedNode.kind === 'span' &&
                                inspectedNode.fetchKey === row.key &&
                                inspectedNode.spanId === span.spanId
                              const absStart = row.fetch.startOffsetMs + Math.max(0, span.startOffsetMs)
                              const isSpanCritical =
                                showCriticalPath && criticalPath.criticalSpanIds.has(span.spanId)
                              const isSpanDimmed = showCriticalPath && !isSpanCritical

                              return (
                                <div
                                  key={span.spanId}
                                  role="button"
                                  tabIndex={0}
                                  data-testid={`diag-e2e-span-${span.spanId}`}
                                  data-span-kind={span.kind}
                                  data-critical={isSpanCritical ? 'true' : undefined}
                                  className={`biu-diag-gantt-row is-span${isSpanSelected ? ' is-selected' : ''}${
                                    isSpanDimmed ? ' is-dimmed' : ''
                                  }`}
                                  onClick={() =>
                                    handleInspectNode({
                                      kind: 'span',
                                      fetchKey: row.key,
                                      spanId: span.spanId,
                                      traceId: row.trace?.traceId,
                                    })
                                  }
                                  onMouseEnter={() =>
                                    setHoveredBar({
                                      title: span.name,
                                      badge: t(`e2e.spanKind.${span.kind}`),
                                      startMs: absStart,
                                      durationMs: span.durationMs,
                                      sharePct: formatSharePct(span.durationMs, timelineMs),
                                      isCritical: isSpanCritical,
                                    })
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault()
                                      handleInspectNode({
                                        kind: 'span',
                                        fetchKey: row.key,
                                        spanId: span.spanId,
                                        traceId: row.trace?.traceId,
                                      })
                                    }
                                  }}
                                >
                                  <div className="biu-diag-gantt-label is-nested">
                                    <span className={`biu-diag-swatch ${spanKindClass(span.kind)}`} />
                                    <span className="biu-diag-gantt-name" title={span.name}>
                                      {span.name}
                                    </span>
                                  </div>
                                  <div className="biu-diag-gantt-track">
                                    <div
                                      className={`biu-diag-gantt-bar ${spanKindClass(span.kind)}${
                                        span.status === 'error' ? ' is-error' : ''
                                      }${isSpanCritical ? ' is-critical' : ''}`}
                                      style={
                                        !activeZoom && rowLayout.overflowed
                                          ? rowLayout.childStyle(span.startOffsetMs, span.durationMs)
                                          : computeZoomedBarStyle(
                                              absStart,
                                              span.durationMs,
                                              viewStartMs,
                                              viewEndMs,
                                            )
                                      }
                                    />
                                    <span className="biu-diag-gantt-dur">{formatMs(span.durationMs)}</span>
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        ) : null}
                      </div>
                    )
                  })}
                </div>

                {/* Layer 4: Async Derived Agent Traces & Correlated Logs / Client Errors */}
                {activeEntry.derivedAgentTraces.length > 0 ||
                activeEntry.serverLogs.length > 0 ||
                activeEntry.clientErrors.length > 0 ? (
                  <div className="biu-diag-gantt-layer" data-testid="diag-e2e-layer-async">
                    <div className="biu-diag-gantt-layer-title">
                      {t('e2e.layerAsyncAndLogs', {
                        count:
                          activeEntry.derivedAgentTraces.length +
                          activeEntry.serverLogs.length +
                          activeEntry.clientErrors.length,
                      })}
                    </div>

                    {activeEntry.derivedAgentTraces.map((ag) => {
                      const agOffset = Math.max(0, ag.ts - activeEntry.startedAt)
                      const agSpans = resolveTraceSpans(ag).spans
                      let agDur = Math.max(0, ag.totalMs)
                      for (const sp of agSpans) {
                        agDur = Math.max(agDur, Math.max(0, sp.startOffsetMs) + Math.max(0, sp.durationMs))
                      }
                      const agLayout = computeGroupBarLayout(agOffset, agDur, timelineMs)
                      const isAgSelected = inspectedNode.kind === 'agent' && inspectedNode.traceId === ag.traceId
                      return (
                        <div key={ag.traceId} className="biu-diag-section" style={{ gap: 2 }}>
                          <div
                            role="button"
                            tabIndex={0}
                            data-testid={`diag-e2e-agent-${ag.traceId}`}
                            className={`biu-diag-gantt-row${isAgSelected ? ' is-selected' : ''}${
                              showCriticalPath ? ' is-dimmed' : ''
                            }`}
                            onClick={() => handleInspectNode({ kind: 'agent', traceId: ag.traceId })}
                            onMouseEnter={() =>
                              setHoveredBar({
                                title: ag.pattern,
                                badge: 'AGENT',
                                startMs: agOffset,
                                durationMs: ag.totalMs,
                                sharePct: formatSharePct(ag.totalMs, timelineMs),
                              })
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                handleInspectNode({ kind: 'agent', traceId: ag.traceId })
                              }
                            }}
                          >
                            <div className="biu-diag-gantt-label">
                              <span className="biu-diag-tag is-accent">AGENT</span>
                              <span className="biu-diag-gantt-name">{ag.pattern}</span>
                            </div>
                            <div className="biu-diag-gantt-track">
                              <div
                                className={`biu-diag-gantt-bar is-agent${ag.status >= 400 ? ' is-error' : ''}`}
                                style={
                                  !activeZoom && agLayout.overflowed
                                    ? agLayout.parentStyle
                                    : computeZoomedBarStyle(agOffset, agDur, viewStartMs, viewEndMs)
                                }
                              />
                              <span className="biu-diag-gantt-dur">
                                {agLayout.overflowed ? `+${formatMs(agOffset)} · ${formatMs(agDur)}` : formatMs(agDur)}
                              </span>
                            </div>
                          </div>

                          {agSpans.map((sp) => {
                            const isSelected =
                              inspectedNode.kind === 'span' &&
                              inspectedNode.isAgentSpan &&
                              inspectedNode.spanId === sp.spanId
                            return (
                              <div
                                key={sp.spanId}
                                role="button"
                                tabIndex={0}
                                data-testid={`diag-e2e-span-${sp.spanId}`}
                                className={`biu-diag-gantt-row is-span${isSelected ? ' is-selected' : ''}${
                                  showCriticalPath ? ' is-dimmed' : ''
                                }`}
                                onClick={() =>
                                  handleInspectNode({
                                    kind: 'span',
                                    fetchKey: `agent:${ag.traceId}`,
                                    spanId: sp.spanId,
                                    traceId: ag.traceId,
                                    isAgentSpan: true,
                                  })
                                }
                                onMouseEnter={() =>
                                  setHoveredBar({
                                    title: sp.name,
                                    badge: t(`e2e.spanKind.${sp.kind}`),
                                    startMs: agOffset + sp.startOffsetMs,
                                    durationMs: sp.durationMs,
                                    sharePct: formatSharePct(sp.durationMs, timelineMs),
                                  })
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault()
                                    handleInspectNode({
                                      kind: 'span',
                                      fetchKey: `agent:${ag.traceId}`,
                                      spanId: sp.spanId,
                                      traceId: ag.traceId,
                                      isAgentSpan: true,
                                    })
                                  }
                                }}
                              >
                                <div className="biu-diag-gantt-label is-nested">
                                  <span className={`biu-diag-swatch ${spanKindClass(sp.kind)}`} />
                                  <span className="biu-diag-gantt-name">{sp.name}</span>
                                </div>
                                <div className="biu-diag-gantt-track">
                                  <div
                                    className={`biu-diag-gantt-bar ${spanKindClass(sp.kind)}${
                                      sp.status === 'error' ? ' is-error' : ''
                                    }`}
                                    style={
                                      !activeZoom && agLayout.overflowed
                                        ? agLayout.childStyle(sp.startOffsetMs, sp.durationMs)
                                        : computeZoomedBarStyle(
                                            agOffset + sp.startOffsetMs,
                                            sp.durationMs,
                                            viewStartMs,
                                            viewEndMs,
                                          )
                                    }
                                  />
                                  <span className="biu-diag-gantt-dur">{formatMs(sp.durationMs)}</span>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      )
                    })}

                    {activeEntry.serverLogs.map((log, idx) => (
                      <div
                        key={`srv-log-${log.ts}-${idx}`}
                        role="button"
                        tabIndex={0}
                        data-testid={`diag-e2e-log-${idx}`}
                        className={`biu-diag-log-item is-${log.level}`}
                        style={{ cursor: 'pointer' }}
                        onClick={() => handleInspectNode({ kind: 'server-log', index: idx })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            handleInspectNode({ kind: 'server-log', index: idx })
                          }
                        }}
                      >
                        <div className="biu-diag-trace-meta">
                          <span className={`biu-diag-tag is-${log.level === 'error' ? 'danger' : 'warn'}`}>
                            {log.level.toUpperCase()}
                          </span>
                          <span className="biu-diag-chip">{log.scope}</span>
                          <span className="biu-diag-code">{log.message}</span>
                        </div>
                      </div>
                    ))}

                    {activeEntry.clientErrors.map((err, idx) => (
                      <div
                        key={`cli-err-${err.ts}-${idx}`}
                        role="button"
                        tabIndex={0}
                        data-testid={`diag-e2e-client-error-${idx}`}
                        className="biu-diag-log-item is-error"
                        style={{ cursor: 'pointer' }}
                        onClick={() => handleInspectNode({ kind: 'client-error', index: idx })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            handleInspectNode({ kind: 'client-error', index: idx })
                          }
                        }}
                      >
                        <div className="biu-diag-trace-meta">
                          <span className="biu-diag-tag is-danger">{t('e2e.clientErrorLabel')}</span>
                          <span className="biu-diag-chip">{err.source}</span>
                          <span className="biu-diag-code">{err.message}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Right / Bottom Collapsible Inspector Drawer */}
          {activeEntry && inspectorOpen ? (
            <E2eInspectorDrawer
              entry={activeEntry}
              inspectedNode={inspectedNode}
              timelineMs={timelineMs}
              copiedKey={copiedKey}
              remoteLookupBusy={remoteLookupBusy}
              onCopy={handleCopy}
              onClose={() => setInspectorOpen(false)}
              onFilterBySql={handleFilterBySql}
              onFetchRemoteTrace={(traceId) => void handleFetchRemoteTrace(traceId)}
              onInspectSlowTrace={onInspectSlowTrace}
            />
          ) : null}
        </div>
      )}
    </div>
  )
}
