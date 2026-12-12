import type { DiagnosticsInsight, DiagnosticsSnapshot } from '@biu/host-runtime/ports'
import { round2 } from './metrics-registry.ts'

const MAX_INSIGHTS = 10
const MB = 1024 * 1024

const SEVERITY_ORDER: Record<DiagnosticsInsight['severity'], number> = {
  critical: 0,
  warn: 1,
  info: 2,
}

type InsightsInput = Pick<
  DiagnosticsSnapshot,
  'runtime' | 'timeseries' | 'http' | 'sqlite' | 'slowTraces' | 'stallSnapshots' | 'caches' | 'outbound' | 'rum'
> &
  Partial<Pick<DiagnosticsSnapshot, 'ws' | 'agentAndRuntime' | 'recentLogs' | 'clientErrors'>>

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
      const attributedRoute = poorLcp
        ? (worstRoute?.route ?? worstTask?.route)
        : (worstTask?.route ?? worstRoute?.route)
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
        title: `Slow frontend rendering / blocking tasks${attributedRoute ? ` on ${attributedRoute}` : ''}`,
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

  // 8. Process crash / unhandled rejection / EventEmitter listener leak warnings
  const procHealth = snapshot.runtime.processHealth
  if (procHealth) {
    if (procHealth.uncaughtExceptions > 0 || procHealth.unhandledRejections > 0) {
      push({
        id: 'process-crash-or-rejection',
        severity: 'critical',
        title: `Process stability alert (${procHealth.uncaughtExceptions} uncaught, ${procHealth.unhandledRejections} unhandled rejections)`,
        detail: procHealth.lastRejection
          ? `Latest unhandled rejection: ${procHealth.lastRejection}. Inspect recent server logs to prevent silent corruption or crashes.`
          : `Detected ${procHealth.uncaughtExceptions} uncaught exception(s) and ${procHealth.unhandledRejections} unhandled promise rejection(s).`,
      })
    }
    if (procHealth.maxListenersWarnings > 0) {
      push({
        id: 'event-emitter-listener-leak',
        severity: 'critical',
        title: `EventEmitter listener leak detected (${procHealth.maxListenersWarnings} MaxListenersExceededWarning)`,
        detail: procHealth.lastWarning
          ? `Latest warning: ${procHealth.lastWarning}. Missing off()/dispose() on sockets, streams, or Cordis listeners.`
          : `Detected ${procHealth.maxListenersWarnings} MaxListenersExceededWarning event(s); check for uncleaned event listeners.`,
      })
    } else if (procHealth.warnings >= 3) {
      push({
        id: 'process-warnings-elevated',
        severity: 'warn',
        title: `Elevated Node.js process warnings (${procHealth.warnings})`,
        detail: procHealth.lastWarning
          ? `Latest warning: ${procHealth.lastWarning}.`
          : `Observed ${procHealth.warnings} runtime process warnings.`,
      })
    }
  }

  // 9. Event Loop Utilization saturation
  const elu = snapshot.runtime.eventLoop.utilization
  if (typeof elu === 'number' && Number.isFinite(elu) && elu >= 0.85) {
    push({
      id: 'event-loop-utilization-high',
      severity: elu >= 0.95 ? 'critical' : 'warn',
      title: `High Event Loop Utilization (${Math.round(elu * 100)}%)`,
      detail: `Main thread spent ${Math.round(elu * 100)}% of wall time busy executing JS/I/O callbacks (EL P95=${snapshot.runtime.eventLoop.p95Ms}ms). Capture a CPU profile to identify CPU-bound hot paths.`,
    })
  }

  // 10. Memory growth slope (suspected leak) & external/ArrayBuffer pressure
  const mem = snapshot.runtime.memory
  if (typeof mem.heapGrowthMbPerMin === 'number' && mem.heapGrowthMbPerMin >= 5) {
    push({
      id: 'suspected-heap-leak',
      severity: mem.heapGrowthMbPerMin >= 15 ? 'critical' : 'warn',
      title: `Sustained V8 heap growth (+${mem.heapGrowthMbPerMin} MB/min)`,
      detail: `Heap used is ${round2(mem.heapUsedBytes / MB)} MB (RSS ${round2(mem.rssBytes / MB)} MB) with a sustained upward slope; inspect BoundedMap caches, active handles, or capture a heap snapshot.`,
    })
  }
  const nativeBytes = mem.externalBytes + mem.arrayBuffersBytes
  if (nativeBytes >= 256 * MB) {
    push({
      id: 'external-memory-pressure',
      severity: nativeBytes >= 512 * MB ? 'critical' : 'warn',
      title: `High native/ArrayBuffer memory (${round2(nativeBytes / MB)} MB)`,
      detail: `External=${round2(mem.externalBytes / MB)} MB, ArrayBuffers=${round2(mem.arrayBuffersBytes / MB)} MB. Check large in-memory uploads, WS buffers, or binary caches.`,
    })
  }

  // 11. GC pause pressure
  const gc = snapshot.runtime.gc
  if (gc.maxPauseMs >= 150) {
    const major = gc.byKind.major
    push({
      id: 'gc-pause-pressure',
      severity: gc.maxPauseMs >= 300 ? 'critical' : 'warn',
      title: `Long GC pause detected (max=${gc.maxPauseMs}ms, total=${gc.totalPauseMs}ms)`,
      detail: `${gc.count} GC cycle(s)${major ? `, including ${major.count} major GC(s) totaling ${major.totalMs}ms` : ''}. Large short-lived allocations or heap saturation are stalling the event loop.`,
    })
  }

  // 12. Active handles / resources explosion
  const res = snapshot.runtime.activeResources
  if (res) {
    const timeoutCount = res.byType.Timeout ?? 0
    if (res.total >= 500 || timeoutCount >= 200) {
      const topTypes = Object.entries(res.byType)
        .slice(0, 4)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')
      push({
        id: 'active-resources-leak',
        severity: res.total >= 2000 || timeoutCount >= 1000 ? 'critical' : 'warn',
        title: `High active Node.js handles/resources (${res.total} total)`,
        detail: `Top resource types: ${topTypes || 'unknown'}. Check for uncleaned timers, sockets, or child processes.`,
      })
    }
  }

  // 13. SQLite BUSY contention, long transactions, and WAL bloat
  if (snapshot.sqlite.busyCount > 0) {
    const busySql = snapshot.sqlite.topSlowSql.find((s) => s.busyCount > 0)
    push({
      id: 'sqlite-busy-contention',
      severity: snapshot.sqlite.busyCount >= 10 ? 'critical' : 'warn',
      title: `SQLITE_BUSY lock contention (${snapshot.sqlite.busyCount} errors)`,
      detail: busySql
        ? `Contended query: ${busySql.fingerprint} (${busySql.busyCount} busy errors, last route: ${busySql.lastRoute || 'background'}).`
        : `${snapshot.sqlite.busyCount} SQLite busy/locked errors observed; check concurrent write transactions and WAL checkpoints.`,
    })
  }
  if (snapshot.sqlite.txMaxMs >= 500) {
    push({
      id: 'sqlite-long-transaction',
      severity: snapshot.sqlite.txMaxMs >= 2000 ? 'critical' : 'warn',
      title: `Long SQLite write transaction (max=${snapshot.sqlite.txMaxMs}ms, P95=${snapshot.sqlite.txP95Ms}ms)`,
      detail: `${snapshot.sqlite.txCount} transaction(s) recorded; long write transactions block concurrent writers and stall the event loop.`,
    })
  }
  const dbFiles = snapshot.runtime.dbFiles
  const rootWalBytes = dbFiles.biuWalBytes + dbFiles.eventsWalBytes
  const wsWalBytes = dbFiles.workspaceWalBytes ?? 0
  const maxWsWalBytes = dbFiles.maxWorkspaceWalBytes ?? 0
  const totalWalBytes = rootWalBytes + wsWalBytes
  if (totalWalBytes >= 64 * MB || maxWsWalBytes >= 64 * MB) {
    push({
      id: 'sqlite-wal-bloat',
      severity: totalWalBytes >= 256 * MB || maxWsWalBytes >= 128 * MB ? 'critical' : 'warn',
      title: `SQLite WAL bloat (${round2(totalWalBytes / MB)} MB total WAL)`,
      detail: `Root WAL=${round2(rootWalBytes / MB)} MB${wsWalBytes > 0 ? `, workspace shards WAL=${round2(wsWalBytes / MB)} MB (max shard ${round2(maxWsWalBytes / MB)} MB)` : ''}. Usually caused by an open read transaction or unclosed iterator preventing WAL checkpointing.`,
    })
  }

  // 14. WebSocket backpressure & slow consumers
  const ws = snapshot.ws
  if (ws && (ws.droppedFrames > 0 || ws.kickedSlowClients > 0 || ws.maxBufferedBytes >= 4 * MB)) {
    push({
      id: 'ws-backpressure',
      severity: ws.kickedSlowClients >= 5 || ws.maxBufferedBytes >= 16 * MB ? 'critical' : 'warn',
      title: `WebSocket backpressure (${ws.droppedFrames} dropped, ${ws.kickedSlowClients} kicked)`,
      detail: `${ws.connections} active connection(s), max send buffer ${round2(ws.maxBufferedBytes / MB)} MB, last sweep ${ws.lastSweepMs}ms.`,
    })
  }

  // 15. Stuck / leaked in-flight HTTP requests
  const stuckInFlight = snapshot.http.stuckInFlightCount ?? 0
  const oldestInFlightMs = snapshot.http.oldestInFlightMs ?? 0
  if (stuckInFlight > 0 || oldestInFlightMs >= 30_000) {
    push({
      id: 'stuck-http-requests',
      severity: oldestInFlightMs >= 120_000 || stuckInFlight >= 10 ? 'critical' : 'warn',
      title: `Stuck in-flight HTTP request(s) (${Math.max(1, stuckInFlight)} active >30s, oldest=${round2(oldestInFlightMs / 1000)}s)`,
      detail: `${snapshot.http.inFlight} total in-flight request(s); check for unended responses, hung upstream calls, or leaked streams.`,
    })
  }

  // 16. Frontend client errors / RenderBoundary crashes
  const clientErrors = snapshot.clientErrors ?? []
  if (clientErrors.length > 0) {
    const boundaryCrashes = clientErrors.filter((e) => /render-boundary|error-boundary/i.test(e.source))
    const errItems = clientErrors.filter((e) => e.level === 'error')
    if (boundaryCrashes.length > 0) {
      const latest = boundaryCrashes[0]!
      push({
        id: 'frontend-render-crash',
        severity: 'critical',
        title: `Frontend React crash caught by RenderBoundary (${boundaryCrashes.length} recent)`,
        detail: `${latest.route ? `Route ${latest.route}: ` : ''}${latest.message.slice(0, 160)}.`,
      })
    } else if (errItems.length >= 5) {
      const topSource = errItems[0]!.source
      push({
        id: 'frontend-client-errors',
        severity: errItems.length >= 20 ? 'warn' : 'info',
        title: `Elevated frontend client errors (${errItems.length} recent)`,
        detail: `Latest (${topSource}): ${errItems[0]!.message.slice(0, 160)}.`,
      })
    }
  }

  // 17. Runtime subsystem backlog (LSP pending RPC / subprocess queue)
  const ar = snapshot.agentAndRuntime
  if (ar) {
    if ((ar.lsp?.pendingRpc ?? 0) >= 20) {
      push({
        id: 'lsp-pending-rpc-leak',
        severity: (ar.lsp?.pendingRpc ?? 0) >= 100 ? 'critical' : 'warn',
        title: `LSP pending RPC backlog (${ar.lsp!.pendingRpc} pending across ${ar.lsp!.activeProcesses} process(es))`,
        detail: `Pending LSP requests are accumulating without resolving; check for hung language servers or missing timeout cleanup.`,
      })
    }
    if (ar.subprocess.queued >= 10 || ar.subprocess.queueWaitP95Ms >= 1000) {
      push({
        id: 'subprocess-queue-backlog',
        severity: ar.subprocess.queued >= 30 ? 'warn' : 'info',
        title: `Subprocess concurrency queue backlog (${ar.subprocess.queued} queued, P95 wait=${ar.subprocess.queueWaitP95Ms}ms)`,
        detail: `${ar.subprocess.active}/${ar.subprocess.limit} active subprocess slots in use.`,
      })
    }
  }

  return insights
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .slice(0, MAX_INSIGHTS)
}
