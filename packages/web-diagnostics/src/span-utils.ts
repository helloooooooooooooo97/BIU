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
