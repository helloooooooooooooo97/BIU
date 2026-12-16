import type { DiagnosticsSnapshot, RumDiagnosticsSnapshot } from '@biu/host-runtime/ports'
import { computePercentiles, round2, sanitizePrometheusName } from '../metrics-registry.ts'
import type { RuntimeCollector } from '../runtime-collector.ts'
import type { SqlProfiler } from '../sql-profiler.ts'
import type { TraceStore } from '../trace-store.ts'
import { MAX_GAUGE_KEYS_PER_GROUP } from './constants.ts'
import type { GaugeAndCacheRegistry } from './gauge-registry.ts'
import { evaluateHealth } from './health-evaluator.ts'

export interface DynamicPrometheusInput {
  runtimeCollector: RuntimeCollector
  traceStore: TraceStore
  sqlProfiler: SqlProfiler
  gaugeRegistry: GaugeAndCacheRegistry
  httpDurations: number[]
  httpTotalRequests: number
  httpError4xx: number
  httpError5xx: number
  wsBroadcastFrames: number
  wsDroppedFrames: number
  wsKickedSlowClients: number
  wsLastSweepMs: number
  rum: RumDiagnosticsSnapshot
}

export function buildDynamicPrometheusSamples(
  input: DynamicPrometheusInput,
): Array<{ name: string; help?: string; value: number; labels?: Record<string, string> }> {
  const {
    runtimeCollector,
    traceStore,
    sqlProfiler,
    gaugeRegistry,
    httpDurations,
    httpTotalRequests,
    httpError4xx,
    httpError5xx,
    wsBroadcastFrames,
    wsDroppedFrames,
    wsKickedSlowClients,
    wsLastSweepMs,
    rum,
  } = input

  const runtime = runtimeCollector.getRuntimeSnapshot()
  const dbFiles = runtime.dbFiles
  const activeResources = runtime.activeResources ?? runtimeCollector.getActiveResourcesSnapshot()
  const now = Date.now()
  const gauges = gaugeRegistry.collectAllGauges()
  const httpPerc = computePercentiles(httpDurations)
  const stuckInFlightCount = traceStore.getStuckInFlightCount(30_000, now)
  const http: DiagnosticsSnapshot['http'] = {
    totalRequests: httpTotalRequests,
    inFlight: traceStore.getInFlightCount(),
    ...(stuckInFlightCount > 0 ? { stuckInFlightCount } : {}),
    error4xx: httpError4xx,
    error5xx: httpError5xx,
    p50Ms: round2(httpPerc.p50),
    p95Ms: round2(httpPerc.p95),
    p99Ms: round2(httpPerc.p99),
    routes: [],
  }
  const ws: DiagnosticsSnapshot['ws'] = {
    connections: gaugeRegistry.readGaugeValue(['ws.connections', 'ws_connections'], 0, gauges),
    broadcastFrames: wsBroadcastFrames,
    droppedFrames: wsDroppedFrames,
    kickedSlowClients: wsKickedSlowClients,
    maxBufferedBytes: gaugeRegistry.readGaugeValue(['ws.maxBufferedBytes', 'ws.max_buffered_bytes'], 0, gauges),
    lastSweepMs: round2(wsLastSweepMs),
  }
  const healthEval = evaluateHealth(
    runtime,
    http,
    ws,
    sqlProfiler.getSnapshot(),
    gaugeRegistry.collectCacheStats(),
    rum,
  )
  const healthStatusValue =
    healthEval.health === 'critical' ? 2 : healthEval.health === 'degraded' ? 1 : 0
  const samples: Array<{ name: string; help?: string; value: number; labels?: Record<string, string> }> = [
    {
      name: 'biu_health_status',
      help: 'Host runtime health status (0=healthy, 1=degraded, 2=critical)',
      value: healthStatusValue,
    },
    { name: 'biu_http_in_flight_requests', help: 'Currently in-flight HTTP requests', value: traceStore.getInFlightCount() },
    { name: 'biu_http_in_flight_oldest_ms', help: 'Age in milliseconds of oldest in-flight HTTP request', value: traceStore.getOldestInFlightMs(now) },
    { name: 'biu_http_in_flight_stuck_total', help: 'Currently in-flight HTTP requests exceeding 30s', value: stuckInFlightCount },
    { name: 'biu_event_loop_utilization_ratio', help: 'Node.js event loop utilization ratio (0..1)', value: runtimeCollector.getEventLoopUtilization() },
    { name: 'biu_process_active_resources_total', help: 'Total active Node.js handles and resources', value: activeResources.total },
    { name: 'biu_sqlite_pool_connections', help: 'Active shared SQLite pool connections', value: dbFiles.poolConnections },
    { name: 'biu_sqlite_pool_refs', help: 'Active shared SQLite handle references', value: dbFiles.poolRefs },
    { name: 'biu_db_file_bytes', help: 'SQLite database file size in bytes', value: dbFiles.biuBytes, labels: { file: 'biu.sqlite' } },
    { name: 'biu_db_file_bytes', help: 'SQLite database file size in bytes', value: dbFiles.biuWalBytes, labels: { file: 'biu.sqlite-wal' } },
    { name: 'biu_db_file_bytes', help: 'SQLite database file size in bytes', value: dbFiles.eventsBytes, labels: { file: 'events.sqlite' } },
    { name: 'biu_db_file_bytes', help: 'SQLite database file size in bytes', value: dbFiles.eventsWalBytes, labels: { file: 'events.sqlite-wal' } },
    ...(dbFiles.workspaceWalBytes
      ? [
          { name: 'biu_db_file_bytes', help: 'SQLite database file size in bytes', value: dbFiles.workspaceWalBytes, labels: { file: 'workspaces-wal' } },
          { name: 'biu_db_file_bytes', help: 'SQLite database file size in bytes', value: dbFiles.maxWorkspaceWalBytes ?? 0, labels: { file: 'workspaces-wal-max' } },
        ]
      : []),
  ]

  for (const [group, fn] of gaugeRegistry.gauges) {
    try {
      const values = fn()
      if (!values || typeof values !== 'object') continue
      let seen = 0
      for (const key in values) {
        if (!Object.prototype.hasOwnProperty.call(values, key)) continue
        if (seen >= MAX_GAUGE_KEYS_PER_GROUP) break
        seen += 1
        let value: unknown
        try {
          value = values[key]
        } catch {
          continue
        }
        if (typeof value !== 'number' || !Number.isFinite(value)) continue
        const metricName = sanitizePrometheusName(`biu_${group}_${key}`)
        samples.push({ name: metricName, help: `Registered gauge ${group}.${key}`, value })
      }
    } catch {
      continue
    }
  }

  for (const [name, fn] of gaugeRegistry.cacheStats) {
    try {
      const res = fn()
      const size = Math.max(0, Number(res?.size) || 0)
      const maxSize = Math.max(0, Number(res?.maxSize) || 0)
      const utilization = maxSize > 0 ? round2(size / maxSize) : 0
      samples.push({
        name: 'biu_cache_entries',
        help: 'Current entries in bounded caches',
        value: size,
        labels: { cache: name },
      })
      samples.push({
        name: 'biu_cache_utilization_ratio',
        help: 'Bounded cache utilization ratio (size / maxSize)',
        value: utilization,
        labels: { cache: name },
      })
      const hasHits = typeof res?.hits === 'number' && Number.isFinite(res.hits)
      const hasMisses = typeof res?.misses === 'number' && Number.isFinite(res.misses)
      if (hasHits || hasMisses) {
        const hits = Math.max(0, Math.floor(hasHits ? res.hits! : 0))
        const misses = Math.max(0, Math.floor(hasMisses ? res.misses! : 0))
        const total = hits + misses
        samples.push({
          name: 'biu_cache_hit_ratio',
          help: 'Bounded cache hit ratio (hits / (hits + misses))',
          value: total > 0 ? round2(hits / total) : 0,
          labels: { cache: name },
        })
      }
    } catch {
      /* ignore faulty cache stat provider */
    }
  }

  return samples
}
