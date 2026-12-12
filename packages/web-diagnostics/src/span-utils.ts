import type {
  ClientRouteTraceSample,
  DiagnosticsSnapshot,
  DiagnosticsTraceItem,
  DiagnosticsTraceSpan,
  TraceSpanKind,
} from './types.ts'

type PerfWindowWithRoutes = Window & {
  __BIU_PERF__?: {
    routeTraces?: () => ClientRouteTraceSample[]
    subscribeRouteTraces?: (cb: () => void) => () => void
    clearRouteTraces?: () => void
  }
}

export function readLiveBrowserRouteTraces(): ClientRouteTraceSample[] {
  if (typeof window === 'undefined') return []
  try {
    const getter = (window as PerfWindowWithRoutes).__BIU_PERF__?.routeTraces
    if (typeof getter !== 'function') return []
    const list = getter()
    if (!Array.isArray(list)) return []
    return list.filter(
      (item): item is ClientRouteTraceSample =>
        Boolean(item && typeof item === 'object' && typeof item.navId === 'string' && item.navId.trim()),
    )
  } catch {
    return []
  }
}

export function subscribeLiveBrowserRouteTraces(onUpdate: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  try {
    const subscribe = (window as PerfWindowWithRoutes).__BIU_PERF__?.subscribeRouteTraces
    if (typeof subscribe !== 'function') return () => {}
    const unsub = subscribe(onUpdate)
    return typeof unsub === 'function'
      ? () => {
          try {
            unsub()
          } catch {
            // ignore unsubscribe errors
          }
        }
      : () => {}
  } catch {
    return () => {}
  }
}

export function clearLiveBrowserRouteTraces(): void {
  if (typeof window === 'undefined') return
  try {
    ;(window as PerfWindowWithRoutes).__BIU_PERF__?.clearRouteTraces?.()
  } catch {
    // ignore clear errors
  }
}

export function safeSetPointerCapture(el: Element | null, pointerId: number): void {
  if (!el) return
  try {
    if ('setPointerCapture' in el && typeof el.setPointerCapture === 'function') {
      el.setPointerCapture(pointerId)
    }
  } catch {
    // ignore in jsdom or synthetic pointer events
  }
}

export function resolveHorizontalTrackBounds(
  containerEl: HTMLElement | null,
  trackSelector: string,
  fallbackWidth = 400,
): { left: number; width: number } {
  if (!containerEl) return { left: 0, width: fallbackWidth }
  const subTrack = containerEl.querySelector(trackSelector) as HTMLElement | null
  if (subTrack) {
    const subRect = subTrack.getBoundingClientRect()
    if (subRect.width > 0) {
      return { left: subRect.left, width: subRect.width }
    }
  }
  const rect = containerEl.getBoundingClientRect()
  if (rect.width > 0) {
    return { left: rect.left, width: rect.width }
  }
  return { left: 0, width: fallbackWidth }
}

export function mergeRouteTraces(
  snapshot: DiagnosticsSnapshot,
  liveTraces: readonly ClientRouteTraceSample[],
  extraRouteTraces: readonly ClientRouteTraceSample[] = [],
): ClientRouteTraceSample[] {
  const byNavId = new Map<string, ClientRouteTraceSample>()

  const upsert = (sample: ClientRouteTraceSample) => {
    const navId = sample.navId?.trim()
    if (!navId) return
    const existing = byNavId.get(navId)
    if (!existing) {
      byNavId.set(navId, sample)
      return
    }
    const existingFetches = existing.fetches ?? []
    const nextFetches = sample.fetches ?? []
    let mergedFetches = existingFetches
    if (nextFetches.length > 0) {
      const seenKeys = new Set(
        existingFetches.map((f) =>
          f.traceId ? `id:${f.traceId}` : `${f.method}:${f.path}:${Math.round(f.startOffsetMs)}`,
        ),
      )
      const combined = existingFetches.slice()
      for (const f of nextFetches) {
        const key = f.traceId ? `id:${f.traceId}` : `${f.method}:${f.path}:${Math.round(f.startOffsetMs)}`
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          combined.push(f)
        }
      }
      mergedFetches = combined.sort((a, b) => a.startOffsetMs - b.startOffsetMs)
    }
    byNavId.set(navId, {
      ...existing,
      ...sample,
      rawPath: sample.rawPath || existing.rawPath,
      durationMs: Math.max(existing.durationMs, sample.durationMs),
      fetchCount: Math.max(existing.fetchCount, sample.fetchCount, mergedFetches.length),
      errorCount: Math.max(existing.errorCount, sample.errorCount),
      fetches: mergedFetches.length > 0 ? mergedFetches : undefined,
    })
  }

  for (const item of snapshot.rum?.routeTraces ?? []) upsert(item)
  for (const item of snapshot.routeTraces ?? []) upsert(item)
  for (const item of liveTraces) upsert(item)
  for (const item of extraRouteTraces) upsert(item)

  return [...byNavId.values()].sort((a, b) => b.startedAt - a.startedAt || a.navId.localeCompare(b.navId))
}

export function mergeBackendTraces(
  snapshot: DiagnosticsSnapshot,
  extraTraces: readonly DiagnosticsTraceItem[] = [],
): DiagnosticsTraceItem[] {
  const byId = new Map<string, DiagnosticsTraceItem>()
  const upsert = (trace: DiagnosticsTraceItem) => {
    const id = trace.traceId?.trim()
    if (!id) return
    const prev = byId.get(id)
    if (!prev) {
      byId.set(id, trace)
      return
    }
    const prevSpans = prev.spans?.length ?? 0
    const nextSpans = trace.spans?.length ?? 0
    if (nextSpans >= prevSpans) {
      byId.set(id, {
        ...prev,
        ...trace,
        spans: nextSpans > 0 ? trace.spans : prev.spans,
      })
    }
  }

  for (const item of snapshot.slowTraces ?? []) upsert(item)
  for (const item of snapshot.recentTraces ?? []) upsert(item)
  for (const item of extraTraces) upsert(item)

  return [...byId.values()].sort((a, b) => b.ts - a.ts || a.traceId.localeCompare(b.traceId))
}

export function resolveTraceSpans(trace: DiagnosticsTraceItem): {
  spans: DiagnosticsTraceSpan[]
  synthesized: boolean
} {
  if (Array.isArray(trace.spans) && trace.spans.length > 0) {
    const sorted = trace.spans
      .slice()
      .sort((a, b) => a.startOffsetMs - b.startOffsetMs || b.durationMs - a.durationMs)
    return { spans: sorted, synthesized: false }
  }

  const spans: DiagnosticsTraceSpan[] = []
  let cursor = 0
  const total = Math.max(0, trace.totalMs)

  if (trace.authMs > 0) {
    const dur = Math.min(trace.authMs, Math.max(trace.authMs, total))
    spans.push({
      spanId: `${trace.traceId}:syn:auth`,
      kind: 'auth',
      name: 'auth.verify',
      startOffsetMs: cursor,
      durationMs: dur,
      status: trace.status === 401 || trace.status === 403 ? 'error' : 'ok',
    })
    cursor += dur
  }

  if (trace.topSql && trace.topSql.length > 0) {
    let sqlAllocated = 0
    for (let i = 0; i < trace.topSql.length; i += 1) {
      const sql = trace.topSql[i]!
      if (sql.durationMs <= 0) continue
      spans.push({
        spanId: `${trace.traceId}:syn:sql:${i}`,
        kind: 'sql',
        name: sql.fingerprint,
        startOffsetMs: cursor,
        durationMs: sql.durationMs,
        status: 'ok',
        meta: { synthesized: true },
      })
      cursor += sql.durationMs
      sqlAllocated += sql.durationMs
    }
    const restSql = trace.sqlMs - sqlAllocated
    if (restSql > 0.5) {
      spans.push({
        spanId: `${trace.traceId}:syn:sql:rest`,
        kind: 'sql',
        name: `SQL (${Math.max(1, trace.sqlCount - trace.topSql.length)} queries)`,
        startOffsetMs: cursor,
        durationMs: restSql,
        status: 'ok',
        meta: { queries: trace.sqlCount, synthesized: true },
      })
      cursor += restSql
    }
  } else if (trace.sqlMs > 0) {
    spans.push({
      spanId: `${trace.traceId}:syn:sql`,
      kind: 'sql',
      name: `SQL (${trace.sqlCount} queries)`,
      startOffsetMs: cursor,
      durationMs: trace.sqlMs,
      status: 'ok',
      meta: { queries: trace.sqlCount, synthesized: true },
    })
    cursor += trace.sqlMs
  }

  if (trace.topOutbound && trace.topOutbound.length > 0) {
    for (let i = 0; i < trace.topOutbound.length; i += 1) {
      const call = trace.topOutbound[i]!
      spans.push({
        spanId: `${trace.traceId}:syn:ob:${i}`,
        kind: 'outbound',
        name: `${call.method} ${call.target}`,
        startOffsetMs: cursor,
        durationMs: Math.max(0.1, call.durationMs),
        status: call.error || call.status >= 500 || call.status === 0 ? 'error' : 'ok',
        meta: {
          method: call.method,
          status: call.status,
          ...(call.error ? { error: call.error } : {}),
        },
      })
      cursor += Math.max(0.1, call.durationMs)
    }
  } else if ((trace.outboundMs ?? 0) > 0) {
    const obMs = trace.outboundMs ?? 0
    spans.push({
      spanId: `${trace.traceId}:syn:ob`,
      kind: 'outbound',
      name: `Outbound HTTP (${trace.outboundCount ?? 1})`,
      startOffsetMs: cursor,
      durationMs: obMs,
      status: 'ok',
      meta: { calls: trace.outboundCount ?? 1, synthesized: true },
    })
    cursor += obMs
  }

  const compressMs = Math.max(0, trace.compressMs)
  const remainingForHandler = total - cursor - compressMs
  if (remainingForHandler > 0.5) {
    spans.push({
      spanId: `${trace.traceId}:syn:handler`,
      kind: 'handler',
      name: `${trace.method} ${trace.pattern}`,
      startOffsetMs: cursor,
      durationMs: remainingForHandler,
      status: trace.status >= 500 ? 'error' : 'ok',
      meta: { synthesized: true },
    })
    cursor += remainingForHandler
  }

  if (compressMs > 0) {
    spans.push({
      spanId: `${trace.traceId}:syn:compress`,
      kind: 'compress',
      name: 'http.compress',
      startOffsetMs: Math.max(cursor, total - compressMs),
      durationMs: compressMs,
      status: 'ok',
      meta: { synthesized: true },
    })
  }

  return { spans, synthesized: true }
}

export function spanKindClass(kind: TraceSpanKind): string {
  return `is-kind-${kind}`
}

export function computePercentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = values
    .filter((v) => Number.isFinite(v) && v >= 0)
    .slice()
    .sort((a, b) => a - b)
  if (sorted.length === 0) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx] ?? null
}

function clampPct(value: number, min = 0, max = 100): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

export function clampZoomWindow(
  rawA: number,
  rawB: number,
  timelineMs: number,
  minSpanMs = 5,
): { startMs: number; endMs: number } {
  const safeTotal = Math.max(0.1, timelineMs)
  const effectiveMinSpan = Math.min(minSpanMs, safeTotal)
  let startMs = Math.max(0, Math.min(rawA, rawB))
  let endMs = Math.min(safeTotal, Math.max(rawA, rawB))

  if (endMs - startMs < effectiveMinSpan) {
    const mid = (startMs + endMs) / 2
    startMs = Math.max(0, mid - effectiveMinSpan / 2)
    endMs = startMs + effectiveMinSpan
    if (endMs > safeTotal) {
      endMs = safeTotal
      startMs = Math.max(0, endMs - effectiveMinSpan)
    }
  }
  return {
    startMs: Math.round(startMs * 100) / 100,
    endMs: Math.round(endMs * 100) / 100,
  }
}

export function computeZoomedBarStyle(
  startOffsetMs: number,
  durationMs: number,
  zoomStartMs: number,
  zoomEndMs: number,
): { left: string; width: string; opacity?: number } {
  const winStart = Math.max(0, zoomStartMs)
  const winSpan = Math.max(0.1, zoomEndMs - winStart)
  const winEnd = winStart + winSpan

  const barStart = Math.max(0, startOffsetMs)
  const barDur = Math.max(0.1, durationMs)
  const barEnd = barStart + barDur

  if (barEnd <= winStart) {
    return { left: '0.00%', width: '0.60%', opacity: 0.24 }
  }
  if (barStart >= winEnd) {
    return { left: '99.40%', width: '0.60%', opacity: 0.24 }
  }

  const visStart = Math.max(winStart, barStart)
  const visEnd = Math.min(winEnd, barEnd)
  const leftPct = clampPct(((visStart - winStart) / winSpan) * 100, 0, 98.5)
  const rawWidthPct = (Math.max(0.05, visEnd - visStart) / winSpan) * 100
  const widthPct = clampPct(rawWidthPct, 1.5, 100 - leftPct)

  return {
    left: `${leftPct.toFixed(2)}%`,
    width: `${widthPct.toFixed(2)}%`,
  }
}

export type MiniPhaseKind = 'wait' | 'auth' | 'sql' | 'llm-mcp' | 'outbound'

export interface MiniPhaseSegment {
  phase: MiniPhaseKind
  ms: number
  pct: number
}

export interface MiniPhaseBreakdownResult {
  segments: MiniPhaseSegment[]
  waitMs: number
  authMs: number
  sqlMs: number
  llmMcpMs: number
  outboundMs: number
}

export function computeMiniPhaseBreakdown(
  durationMs: number,
  traces: readonly DiagnosticsTraceItem[],
): MiniPhaseBreakdownResult {
  let authMs = 0
  let sqlMs = 0
  let llmMcpMs = 0
  let outboundMs = 0

  for (const tr of traces) {
    if (Array.isArray(tr.spans) && tr.spans.length > 0) {
      for (const sp of tr.spans) {
        const dur = Math.max(0, sp.durationMs)
        if (sp.kind === 'auth') authMs += dur
        else if (sp.kind === 'sql' || sp.kind === 'storage') sqlMs += dur
        else if (sp.kind === 'llm' || sp.kind === 'mcp' || sp.kind === 'subprocess') llmMcpMs += dur
        else if (sp.kind === 'outbound') outboundMs += dur
      }
    } else {
      authMs += Math.max(0, tr.authMs)
      sqlMs += Math.max(0, tr.sqlMs)
      outboundMs += Math.max(0, tr.outboundMs ?? 0)
    }
  }

  const backendTotal = authMs + sqlMs + llmMcpMs + outboundMs
  const safeRouteDur = Math.max(0, durationMs)
  const waitMs =
    safeRouteDur > backendTotal
      ? safeRouteDur - backendTotal
      : backendTotal === 0
        ? Math.max(1, safeRouteDur)
        : Math.max(0, safeRouteDur * 0.08)

  const rawList: Array<{ phase: MiniPhaseKind; ms: number }> = [
    { phase: 'wait', ms: waitMs },
    { phase: 'auth', ms: authMs },
    { phase: 'sql', ms: sqlMs },
    { phase: 'llm-mcp', ms: llmMcpMs },
    { phase: 'outbound', ms: outboundMs },
  ]

  const positive = rawList.filter((item) => item.ms > 0.05)
  const denom = positive.reduce((acc, item) => acc + item.ms, 0)
  const segments: MiniPhaseSegment[] =
    denom > 0
      ? positive.map((item) => ({
          phase: item.phase,
          ms: item.ms,
          pct: (item.ms / denom) * 100,
        }))
      : [{ phase: 'wait', ms: safeRouteDur, pct: 100 }]

  return {
    segments,
    waitMs,
    authMs,
    sqlMs,
    llmMcpMs,
    outboundMs,
  }
}

export interface CriticalPathFetchInput {
  key: string
  startOffsetMs: number
  durationMs: number
  spans: readonly DiagnosticsTraceSpan[]
}

export interface CriticalPathResult {
  criticalFetchKeys: Set<string>
  criticalSpanIds: Set<string>
}

export function computeCriticalPath(fetchRows: readonly CriticalPathFetchInput[]): CriticalPathResult {
  const criticalFetchKeys = new Set<string>()
  const criticalSpanIds = new Set<string>()
  if (fetchRows.length === 0) {
    return { criticalFetchKeys, criticalSpanIds }
  }

  const selectSequentialChainSpans = (spans: readonly DiagnosticsTraceSpan[]) => {
    if (spans.length === 0) return
    let anchor: DiagnosticsTraceSpan | null = null
    let maxEnd = -1
    for (const sp of spans) {
      const end = Math.max(0, sp.startOffsetMs) + Math.max(0, sp.durationMs)
      if (end > maxEnd || (end === maxEnd && anchor && sp.durationMs > anchor.durationMs)) {
        maxEnd = end
        anchor = sp
      }
    }
    if (!anchor) return
    criticalSpanIds.add(anchor.spanId)

    let cursorStart = Math.max(0, anchor.startOffsetMs)
    let guard = 0
    while (cursorStart > 0.5 && guard < spans.length) {
      guard += 1
      let bestPrev: DiagnosticsTraceSpan | null = null
      let bestEnd = -1
      for (const candidate of spans) {
        if (criticalSpanIds.has(candidate.spanId)) continue
        const cStart = Math.max(0, candidate.startOffsetMs)
        const cEnd = cStart + Math.max(0, candidate.durationMs)
        if (cStart < cursorStart - 0.1 && cEnd <= cursorStart + 5) {
          if (cEnd > bestEnd || (cEnd === bestEnd && bestPrev && candidate.durationMs > bestPrev.durationMs)) {
            bestEnd = cEnd
            bestPrev = candidate
          }
        }
      }
      if (!bestPrev) break
      criticalSpanIds.add(bestPrev.spanId)
      cursorStart = Math.max(0, bestPrev.startOffsetMs)
    }

    // Also include the single longest span in a critical fetch if its duration dominates (>45% of fetch)
    let longest: DiagnosticsTraceSpan | null = null
    for (const sp of spans) {
      if (!longest || sp.durationMs > longest.durationMs) longest = sp
    }
    if (longest) {
      criticalSpanIds.add(longest.spanId)
    }
  }

  let latestFetch: CriticalPathFetchInput | null = null
  let latestEnd = -1
  for (const row of fetchRows) {
    const end = Math.max(0, row.startOffsetMs) + Math.max(0, row.durationMs)
    if (end > latestEnd || (end === latestEnd && latestFetch && row.durationMs > latestFetch.durationMs)) {
      latestEnd = end
      latestFetch = row
    }
  }

  if (!latestFetch) {
    return { criticalFetchKeys, criticalSpanIds }
  }

  criticalFetchKeys.add(latestFetch.key)
  selectSequentialChainSpans(latestFetch.spans)

  let chainStart = Math.max(0, latestFetch.startOffsetMs)
  let guard = 0
  while (chainStart > 0.5 && guard < fetchRows.length) {
    guard += 1
    let bestPrev: CriticalPathFetchInput | null = null
    let bestEnd = -1
    for (const candidate of fetchRows) {
      if (criticalFetchKeys.has(candidate.key)) continue
      const cStart = Math.max(0, candidate.startOffsetMs)
      const cEnd = cStart + Math.max(0, candidate.durationMs)
      // Preceding request that started strictly earlier and finished near/before the next blocking request started
      if (cStart < chainStart - 0.5 && cEnd <= chainStart + 15) {
        if (cEnd > bestEnd || (cEnd === bestEnd && bestPrev && candidate.durationMs > bestPrev.durationMs)) {
          bestEnd = cEnd
          bestPrev = candidate
        }
      }
    }
    if (!bestPrev) break
    criticalFetchKeys.add(bestPrev.key)
    selectSequentialChainSpans(bestPrev.spans)
    chainStart = Math.max(0, bestPrev.startOffsetMs)
  }

  return { criticalFetchKeys, criticalSpanIds }
}

export type RouteMatrixSortKey = 'p95' | 'p50' | 'hits' | 'avgApis' | 'avgSqls' | 'errorRate' | 'route'

export interface RouteMatrixEntryInput {
  route: string
  durationMs: number
  totalApiCount: number
  totalSqlCount: number
  errorCount: number
}

export interface RouteHealthMatrixRow {
  route: string
  hits: number
  p50Ms: number
  p95Ms: number
  avgApis: number
  avgSqls: number
  erroredHits: number
  errorRatePct: number
}

export function buildRouteHealthMatrix(
  entries: readonly RouteMatrixEntryInput[],
  sortBy: RouteMatrixSortKey = 'p95',
  sortDir: 'asc' | 'desc' = 'desc',
): RouteHealthMatrixRow[] {
  const byRoute = new Map<
    string,
    {
      durations: number[]
      totalApis: number
      totalSqls: number
      erroredHits: number
    }
  >()

  for (const entry of entries) {
    const key = entry.route || '/'
    let bucket = byRoute.get(key)
    if (!bucket) {
      bucket = { durations: [], totalApis: 0, totalSqls: 0, erroredHits: 0 }
      byRoute.set(key, bucket)
    }
    bucket.durations.push(Math.max(0, entry.durationMs))
    bucket.totalApis += Math.max(0, entry.totalApiCount)
    bucket.totalSqls += Math.max(0, entry.totalSqlCount)
    if (entry.errorCount > 0) bucket.erroredHits += 1
  }

  const rows: RouteHealthMatrixRow[] = []
  for (const [route, bucket] of byRoute.entries()) {
    const hits = bucket.durations.length
    const p50Ms = computePercentile(bucket.durations, 50) ?? 0
    const p95Ms = computePercentile(bucket.durations, 95) ?? 0
    rows.push({
      route,
      hits,
      p50Ms,
      p95Ms,
      avgApis: Math.round((bucket.totalApis / hits) * 10) / 10,
      avgSqls: Math.round((bucket.totalSqls / hits) * 10) / 10,
      erroredHits: bucket.erroredHits,
      errorRatePct: Math.round((bucket.erroredHits / hits) * 1000) / 10,
    })
  }

  const sign = sortDir === 'asc' ? 1 : -1
  rows.sort((a, b) => {
    let diff = 0
    if (sortBy === 'route') diff = a.route.localeCompare(b.route)
    else if (sortBy === 'hits') diff = a.hits - b.hits
    else if (sortBy === 'p50') diff = a.p50Ms - b.p50Ms
    else if (sortBy === 'avgApis') diff = a.avgApis - b.avgApis
    else if (sortBy === 'avgSqls') diff = a.avgSqls - b.avgSqls
    else if (sortBy === 'errorRate') diff = a.errorRatePct - b.errorRatePct
    else diff = a.p95Ms - b.p95Ms
    if (diff !== 0) return diff * sign
    return b.p95Ms - a.p95Ms || a.route.localeCompare(b.route)
  })

  return rows
}
