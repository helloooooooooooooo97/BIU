import v8 from 'node:v8'
import type { CacheStatSnapshot, DiagnosticsSnapshot, RumDiagnosticsSnapshot } from '@biu/host-runtime/ports'
import { round2 } from '../metrics-registry.ts'
import { MB } from './constants.ts'

export function evaluateHealth(
  runtime: DiagnosticsSnapshot['runtime'],
  http: DiagnosticsSnapshot['http'],
  ws: DiagnosticsSnapshot['ws'],
  sqlite: DiagnosticsSnapshot['sqlite'],
  caches: CacheStatSnapshot[],
  rum: RumDiagnosticsSnapshot,
): { health: 'healthy' | 'degraded' | 'critical'; healthReasons: string[] } {
  const reasons: string[] = []
  let level: 'healthy' | 'degraded' | 'critical' = 'healthy'

  const bump = (next: 'degraded' | 'critical', reason: string) => {
    reasons.push(reason)
    if (next === 'critical' || level === 'healthy') {
      level = next
    }
  }

  if (runtime.eventLoop.p99Ms >= 250 || runtime.eventLoop.maxMs >= 500) {
    bump('critical', `Event loop stall (p99=${runtime.eventLoop.p99Ms}ms, max=${runtime.eventLoop.maxMs}ms)`)
  } else if (runtime.eventLoop.p95Ms >= 50 || runtime.eventLoop.maxMs >= 100) {
    bump('degraded', `Event loop lag elevated (p95=${runtime.eventLoop.p95Ms}ms, max=${runtime.eventLoop.maxMs}ms)`)
  }

  const elu = runtime.eventLoop.utilization
  if (typeof elu === 'number' && Number.isFinite(elu)) {
    if (elu >= 0.95) {
      bump('critical', `Event loop utilization saturated (${Math.round(elu * 100)}%)`)
    } else if (elu >= 0.85) {
      bump('degraded', `Event loop utilization high (${Math.round(elu * 100)}%)`)
    }
  }

  if (runtime.libuvQueueMs.p95 >= 50) {
    bump('degraded', `libuv threadpool queue delay elevated (p95=${runtime.libuvQueueMs.p95}ms)`)
  }

  const heapLimit = runtime.memory.heapLimitBytes ?? v8.getHeapStatistics().heap_size_limit
  if (heapLimit > 0) {
    const heapRatio = runtime.memory.heapUsedBytes / heapLimit
    if (heapRatio >= 0.9) {
      bump('critical', `V8 heap usage critical (${Math.round(heapRatio * 100)}% of limit)`)
    } else if (heapRatio >= 0.8) {
      bump('degraded', `V8 heap usage high (${Math.round(heapRatio * 100)}% of limit)`)
    }
  }

  if (typeof runtime.memory.heapGrowthMbPerMin === 'number') {
    if (runtime.memory.heapGrowthMbPerMin >= 15) {
      bump('critical', `Rapid V8 heap growth (+${runtime.memory.heapGrowthMbPerMin} MB/min)`)
    } else if (runtime.memory.heapGrowthMbPerMin >= 5) {
      bump('degraded', `Sustained V8 heap growth (+${runtime.memory.heapGrowthMbPerMin} MB/min)`)
    }
  }

  const nativeBytes = runtime.memory.externalBytes + runtime.memory.arrayBuffersBytes
  if (nativeBytes >= 512 * MB) {
    bump('critical', `Native/ArrayBuffer memory critical (${round2(nativeBytes / MB)} MB)`)
  } else if (nativeBytes >= 256 * MB) {
    bump('degraded', `Native/ArrayBuffer memory elevated (${round2(nativeBytes / MB)} MB)`)
  }

  if (runtime.gc.maxPauseMs >= 300) {
    bump('critical', `Severe GC pause detected (max=${runtime.gc.maxPauseMs}ms)`)
  } else if (runtime.gc.maxPauseMs >= 150) {
    bump('degraded', `Long GC pause detected (max=${runtime.gc.maxPauseMs}ms)`)
  }

  const procHealth = runtime.processHealth
  if (procHealth) {
    if (procHealth.uncaughtExceptions > 0) {
      bump('critical', `Uncaught exception(s) observed (${procHealth.uncaughtExceptions})`)
    }
    if (procHealth.unhandledRejections > 0) {
      bump('critical', `Unhandled promise rejection(s) observed (${procHealth.unhandledRejections})`)
    }
    if (procHealth.maxListenersWarnings > 0) {
      bump('critical', `EventEmitter listener leak warnings (${procHealth.maxListenersWarnings})`)
    } else if (procHealth.warnings >= 5) {
      bump('degraded', `Elevated process warnings (${procHealth.warnings})`)
    }
  }

  const activeRes = runtime.activeResources
  if (activeRes) {
    const timeouts = activeRes.byType.Timeout ?? 0
    if (activeRes.total >= 2000 || timeouts >= 1000) {
      bump('critical', `Active handles/resources critical (${activeRes.total} total, ${timeouts} timers)`)
    } else if (activeRes.total >= 500 || timeouts >= 200) {
      bump('degraded', `Active handles/resources elevated (${activeRes.total} total, ${timeouts} timers)`)
    }
  }

  if (sqlite.busyCount >= 10) {
    bump('critical', `Frequent SQLITE_BUSY contention (${sqlite.busyCount} errors)`)
  } else if (sqlite.busyCount > 0) {
    bump('degraded', `SQLITE_BUSY detected (${sqlite.busyCount} errors)`)
  }

  if (sqlite.txMaxMs >= 500) {
    bump('degraded', `Long SQLite transaction detected (max=${sqlite.txMaxMs}ms)`)
  }

  const totalWalBytes =
    runtime.dbFiles.biuWalBytes + runtime.dbFiles.eventsWalBytes + (runtime.dbFiles.workspaceWalBytes ?? 0)
  const maxWsWalBytes = runtime.dbFiles.maxWorkspaceWalBytes ?? 0
  if (totalWalBytes >= 256 * MB || maxWsWalBytes >= 128 * MB) {
    bump('critical', `SQLite WAL bloat critical (${round2(totalWalBytes / MB)} MB)`)
  } else if (totalWalBytes >= 64 * MB || maxWsWalBytes >= 64 * MB) {
    bump('degraded', `SQLite WAL bloat elevated (${round2(totalWalBytes / MB)} MB)`)
  }

  if (http.totalRequests >= 20 && http.error5xx / http.totalRequests >= 0.05) {
    bump('critical', `High HTTP 5xx error rate (${http.error5xx}/${http.totalRequests})`)
  } else if (http.totalRequests >= 10 && http.error5xx / http.totalRequests >= 0.01) {
    bump('degraded', `Elevated HTTP 5xx errors (${http.error5xx}/${http.totalRequests})`)
  }

  if (http.p95Ms >= 500) {
    bump('degraded', `Slow HTTP p95 latency (${http.p95Ms}ms)`)
  }

  const stuckInFlight = http.stuckInFlightCount ?? 0
  if (stuckInFlight >= 10) {
    bump('critical', `Stuck in-flight HTTP requests (${stuckInFlight} >30s)`)
  } else if (stuckInFlight > 0) {
    bump('degraded', `Stuck in-flight HTTP request(s) (${stuckInFlight} >30s)`)
  }

  if (ws.droppedFrames > 0 || ws.kickedSlowClients > 0) {
    bump('degraded', `WS backpressure active (dropped=${ws.droppedFrames}, kicked=${ws.kickedSlowClients})`)
  }

  for (const c of caches) {
    if (c.maxSize > 0 && c.utilization >= 0.95) {
      const churning =
        c.hitRate !== undefined
          ? (c.misses ?? 0) > c.size && c.hitRate < 0.5
          : !c.name.startsWith('obs:')
      if (churning) {
        bump('degraded', `Cache ${c.name} near capacity (${c.size}/${c.maxSize})`)
      }
    }
  }

  const lcp = rum.metrics.LCP
  if (lcp && lcp.count >= 5 && lcp.p75 > 4000) {
    bump('degraded', `Frontend LCP p75 poor (${lcp.p75}ms across ${lcp.count} samples)`)
  }
  const inp = rum.metrics.INP
  if (inp && inp.count >= 5 && inp.p75 > 500) {
    bump('degraded', `Frontend INP p75 poor (${inp.p75}ms across ${inp.count} samples)`)
  }

  return { health: level, healthReasons: reasons }
}
