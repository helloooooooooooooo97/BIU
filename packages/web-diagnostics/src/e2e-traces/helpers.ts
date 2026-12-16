import { computePercentile, resolveTraceSpans } from '../span-utils.ts'
import type {
  ClientRouteFetchItem,
  ClientRouteTraceSample,
  DiagnosticsClientErrorItem,
  DiagnosticsServerLogItem,
  DiagnosticsTraceItem,
} from '../types.ts'
import {
  SLOW_ROUTE_LATENCY_MS,
  SYNTHETIC_CLOCK_DRIFT_MS,
  type ClearSessionWatermark,
  type E2eFilterMode,
  type E2eRouteAggregationRow,
  type E2eTimelineEntry,
  type JoinedFetchRow,
} from './types.ts'

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

const clampPct = clampNumber

export function formatSharePct(partMs: number, totalMs: number): number {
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

export function filterEntriesAfterWatermark(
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

export function matchesE2eEntry(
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

export function computeActiveTimelineScale(activeEntry: E2eTimelineEntry | null): {
  timelineMs: number
  slowestFetchIdx: number
} {
  let timelineMs = 1
  let slowestFetchIdx = -1
  if (!activeEntry) {
    return { timelineMs, slowestFetchIdx }
  }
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
  return { timelineMs, slowestFetchIdx }
}
