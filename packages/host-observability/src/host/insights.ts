import type { DiagnosticsInsight, DiagnosticsSnapshot } from '@biu/host-runtime/ports'
import { round2 } from './metrics-registry.ts'

const MAX_INSIGHTS = 8

const SEVERITY_ORDER: Record<DiagnosticsInsight['severity'], number> = {
  critical: 0,
  warn: 1,
  info: 2,
}

type InsightsInput = Pick<
  DiagnosticsSnapshot,
  'runtime' | 'timeseries' | 'http' | 'sqlite' | 'slowTraces' | 'stallSnapshots' | 'caches' | 'outbound' | 'rum'
>

/**
 * Computes actionable root-cause hints from a DiagnosticsSnapshot so operators
 * immediately see what drove slow HTTP, event-loop stalls, SQL spikes, cache
 * misses, or poor frontend Web Vitals.
 */
export function computeDiagnosticsInsights(snapshot: InsightsInput): DiagnosticsInsight[] {
  const insights: DiagnosticsInsight[] = []
  const seenIds = new Set<string>()
  const push = (item: DiagnosticsInsight) => {
    if (seenIds.has(item.id)) return
    seenIds.add(item.id)
    insights.push(item)
  }

  // 1. Upstream / outbound fetch dominating slow HTTP traces (or slow/failing outbound calls)
  const outboundTraces = snapshot.slowTraces
    .filter((t) => (t.outboundMs ?? 0) >= 300 && t.totalMs > 0 && (t.outboundMs ?? 0) >= t.totalMs * 0.5)
    .sort((a, b) => (b.outboundMs ?? 0) - (a.outboundMs ?? 0))

  if (outboundTraces.length > 0) {
    const worst = outboundTraces[0]!
    const outboundMs = worst.outboundMs ?? 0
    const sharePct = Math.min(100, Math.round((outboundMs / Math.max(1, worst.totalMs)) * 100))
    const topCall = worst.topOutbound?.[0]
    const targetSuffix = topCall
      ? ` (slowest: ${topCall.method} ${topCall.target} ${topCall.durationMs}ms${topCall.error ? `, ${topCall.error}` : `, HTTP ${topCall.status}`})`
      : ''
    push({
      id: 'upstream-fetch-dominates-http',
      severity: outboundMs >= 1000 ? 'critical' : 'warn',
      title: `Upstream HTTP dominates ${worst.method} ${worst.pattern}`,
      detail: `${worst.totalMs}ms total with ${outboundMs}ms (${sharePct}%) spent across ${worst.outboundCount ?? 1} outbound call(s)${targetSuffix}.`,
    })
  } else if (snapshot.outbound && snapshot.outbound.totalRequests > 0) {
    const ob = snapshot.outbound
    const errRate = ob.errors / ob.totalRequests
    if (ob.timeouts > 0 || ob.p95Ms >= 500 || (ob.errors >= 3 && errRate >= 0.1)) {
      const top = ob.topTargets[0]
      push({
        id: 'upstream-fetch-slow-or-failing',
        severity: ob.timeouts > 0 || ob.p95Ms >= 1500 ? 'critical' : 'warn',
        title: `Slow or failing upstream requests (p95=${ob.p95Ms}ms)`,
        detail: `${ob.totalRequests} outbound calls, ${ob.errors} errors, ${ob.timeouts} timeouts${top ? `; worst target: ${top.method} ${top.target} (p95=${top.p95Ms}ms, max=${top.maxMs}ms)` : ''}.`,
      })
    }
  }

  // 2. N+1 SQL route detection
  const nPlusOneTraces = snapshot.slowTraces
    .filter((t) => t.nPlusOne)
    .sort((a, b) => b.sqlCount - a.sqlCount || b.sqlMs - a.sqlMs)
  if (nPlusOneTraces.length > 0) {
    const worst = nPlusOneTraces[0]!
    const topSql = worst.topSql[0]?.fingerprint
    push({
      id: 'n-plus-one-sql',
      severity: worst.sqlCount >= 50 || worst.sqlMs >= 200 ? 'critical' : 'warn',
      title: `N+1 SQL pattern on ${worst.method} ${worst.pattern}`,
      detail: `${worst.sqlCount} SQL queries (${worst.sqlMs}ms) in a single request across ${nPlusOneTraces.length} slow trace(s)${topSql ? `; top query: ${topSql}` : ''}.`,
    })
  }

  // 3. Background or HTTP-attributed event-loop stalls
  if (snapshot.stallSnapshots.length > 0) {
    const bgStalls = snapshot.stallSnapshots
      .filter((s) => s.inFlightCount === 0)
      .sort((a, b) => b.lagMs - a.lagMs)
    if (bgStalls.length > 0) {
      const worst = bgStalls[0]!
      const clues: string[] = []
      if (worst.activeTasks && worst.activeTasks.length > 0) {
        clues.push(`active tasks: ${worst.activeTasks.slice(0, 3).join(', ')}`)
      }
      if (worst.activeSql) {
        clues.push(`active SQL: ${worst.activeSql}`)
      } else if (worst.recentTopSql && worst.recentTopSql.length > 0) {
        const top = worst.recentTopSql[0]!
        clues.push(
          `${worst.recentSqlCount ?? top.count} recent SQL queries (top: ${top.fingerprint} x${top.count}, ${top.totalMs}ms)`,
        )
      }
      push({
        id: 'background-event-loop-stall',
        severity: worst.lagMs >= 500 ? 'critical' : 'warn',
        title: `Background event-loop stall (${worst.lagMs}ms) with 0 in-flight HTTP`,
        detail:
          clues.length > 0
            ? `${bgStalls.length} background stall(s); ${clues.join('; ')}.`
            : `${bgStalls.length} background stall(s) captured with no active HTTP or SQL attribution; wrap background timers with runWithObsContext() or capture a CPU profile.`,
      })
    } else {
      const worst = [...snapshot.stallSnapshots].sort((a, b) => b.lagMs - a.lagMs)[0]!
      if (worst.lagMs >= 200) {
        const routes = worst.inFlightRoutes.slice(0, 3).join(', ')
        push({
          id: 'http-event-loop-stall',
          severity: worst.lagMs >= 500 ? 'critical' : 'warn',
          title: `Event-loop stall (${worst.lagMs}ms) during HTTP handling`,
          detail: `${worst.inFlightCount} in-flight request(s)${routes ? ` (${routes})` : ''}${worst.activeSql ? `; active SQL: ${worst.activeSql}` : ''}.`,
        })
      }
    }
  }

  // 4. High background / unattributed SQL volume or QPS spike
  const hotSql = snapshot.sqlite.topHotSql ?? []
  const bgHotSql = hotSql.filter((item) => !item.lastRoute || item.lastRoute.startsWith('task:'))
  const totalHotCount = hotSql.reduce((acc, item) => acc + item.count, 0)
  const bgHotCount = bgHotSql.reduce((acc, item) => acc + item.count, 0)
  const peakBgSqlPoint = snapshot.timeseries
    .filter((pt) => pt.sqlQps >= 30 && pt.httpRps <= 2)
    .sort((a, b) => b.sqlQps - a.sqlQps)[0]

  if (
    peakBgSqlPoint ||
    (bgHotCount >= 100 && totalHotCount > 0 && bgHotCount / totalHotCount >= 0.4)
  ) {
    const topBg = [...bgHotSql].sort((a, b) => b.count - a.count || b.totalMs - a.totalMs)[0]
    const sharePct = totalHotCount > 0 ? Math.round((bgHotCount / totalHotCount) * 100) : 0
    const sourceLabel = topBg?.lastRoute || 'unattributed'
    push({
      id: 'background-sql-spike',
      severity: peakBgSqlPoint && peakBgSqlPoint.sqlQps >= 60 ? 'warn' : 'info',
      title: peakBgSqlPoint
        ? `Background SQL spike (${peakBgSqlPoint.sqlQps} QPS at ${peakBgSqlPoint.httpRps} HTTP RPS)`
        : `High background/unattributed SQL volume (${sharePct}% of hot queries)`,
      detail: topBg
        ? `Top background query (${sourceLabel}): ${topBg.fingerprint} (${topBg.count} calls, ${topBg.totalMs}ms total).`
        : `${bgHotCount} background/unattributed SQL queries observed; check periodic timers or background sync jobs.`,
    })
  }

  // 5. Frontend RUM poor LCP / high TBT with route, long-task, and slow-fetch attribution
  const rum = snapshot.rum
  if (rum) {
    const lcp = rum.metrics.LCP
    const lt = rum.longTasks
    const poorLcp = Boolean(lcp && lcp.p75 > 2500)
    const highTbt = Boolean(lt && (lt.totalBlockingMs > 400 || lt.maxMs > 250))
    if (poorLcp || highTbt) {
      const worstRoute = [...rum.byRoute]
        .filter((r) => typeof r.lcpP75Ms === 'number')
        .sort((a, b) => (b.lcpP75Ms ?? 0) - (a.lcpP75Ms ?? 0))[0]
      const worstTask = rum.topLongTasks?.[0]
      const worstFetch = rum.slowFetches?.[0]
      const parts: string[] = []
      if (lcp) parts.push(`LCP P75=${lcp.p75}ms`)
      if (lt) parts.push(`TBT=${lt.totalBlockingMs}ms (max task ${lt.maxMs}ms across ${lt.count} tasks)`)
      if (worstTask) {
        parts.push(
          `slowest task on ${worstTask.route}${worstTask.script ? ` (${worstTask.script})` : ''}: ${worstTask.durationMs}ms`,
        )
      }
      if (worstFetch) {
        parts.push(`slowest API fetch: ${worstFetch.path} (${worstFetch.durationMs}ms)`)
      }
      push({
        id: 'frontend-rum-slow',
        severity: (lcp && lcp.p75 > 4000) || (lt && lt.totalBlockingMs > 800) ? 'critical' : 'warn',
        title: `Slow frontend rendering / blocking tasks${worstRoute ? ` on ${worstRoute.route}` : ''}`,
        detail: `${parts.join('; ')}.`,
      })
    }
  }

  // 6. Cache hit-rate or saturation insights
  const isColdFillCache = (c: DiagnosticsSnapshot['caches'][number]) =>
    (c.hits ?? 0) === 0 && c.size > 0 && (c.misses ?? 0) <= c.size

  const lowHitCache = snapshot.caches
    .filter((c) => {
      if (isColdFillCache(c)) return false
      const total = (c.hits ?? 0) + (c.misses ?? 0)
      return total >= 20 && c.hitRate !== undefined && c.hitRate < 0.2
    })
    .sort((a, b) => (a.hitRate ?? 0) - (b.hitRate ?? 0) || (b.misses ?? 0) - (a.misses ?? 0))[0]

  if (lowHitCache) {
    const pct = Math.round((lowHitCache.hitRate ?? 0) * 100)
    push({
      id: 'low-cache-hit-rate',
      severity: pct === 0 && (lowHitCache.misses ?? 0) >= 50 ? 'warn' : 'info',
      title: `Low hit rate on cache ${lowHitCache.name} (${pct}%)`,
      detail: `${lowHitCache.hits ?? 0} hits vs ${lowHitCache.misses ?? 0} misses (${lowHitCache.size}/${lowHitCache.maxSize} entries). Review cache key normalization or eviction size.`,
    })
  } else {
    const saturatedCache = snapshot.caches
      .filter((c) => {
        if (c.maxSize <= 0 || c.utilization < 0.9) return false
        if (c.hitRate !== undefined) {
          return (c.misses ?? 0) > c.size && c.hitRate < 0.5
        }
        return !c.name.startsWith('obs:')
      })
      .sort((a, b) => b.utilization - a.utilization)[0]
    if (saturatedCache) {
      push({
        id: 'cache-near-capacity',
        severity: saturatedCache.utilization >= 0.98 ? 'warn' : 'info',
        title: `Cache ${saturatedCache.name} near capacity (${Math.round(saturatedCache.utilization * 100)}%)`,
        detail: `${saturatedCache.size}/${saturatedCache.maxSize} entries occupied; eviction churn may increase downstream SQL load.`,
      })
    }
  }

  // 7. Unexplained slow HTTP gap (when slow traces have mostly unattributed wall time)
  if (!seenIds.has('upstream-fetch-dominates-http') && snapshot.slowTraces.length > 0) {
    const unexplained = snapshot.slowTraces
      .filter((t) => {
        if (t.totalMs < 500) return false
        const accounted = t.authMs + t.sqlMs + t.compressMs + (t.outboundMs ?? 0)
        return accounted < t.totalMs * 0.4
      })
      .sort((a, b) => b.totalMs - a.totalMs)[0]
    if (unexplained) {
      const accounted = round2(
        unexplained.authMs + unexplained.sqlMs + unexplained.compressMs + (unexplained.outboundMs ?? 0),
      )
      push({
        id: 'unattributed-http-latency',
        severity: 'info',
        title: `Unattributed latency on ${unexplained.method} ${unexplained.pattern} (${unexplained.totalMs}ms)`,
        detail: `Only ${accounted}ms accounted in auth/SQL/outbound/compress. Enable outbound fetch instrumentation or capture a 10s CPU profile to pinpoint I/O or upstream waits.`,
      })
    }
  }

  return insights
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .slice(0, MAX_INSIGHTS)
}
