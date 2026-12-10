import { randomBytes } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  PerformanceObserver,
  constants as perfConstants,
  monitorEventLoopDelay,
  performance,
  type IntervalHistogram,
} from 'node:perf_hooks'
import { collectDefaultMetrics, type Registry } from 'prom-client'
import { DATA_DIR_NAME, dataHome } from '@biu/host-runtime/data-paths'
import { sharedSqlitePoolStats } from '@biu/host-storage/sqlite'
import type { DiagnosticsSnapshot } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { RingBuffer, computePercentile, round2 } from './metrics-registry.ts'

const TIMESERIES_INTERVAL_MS = 5_000
const TIMESERIES_CAPACITY = 720 // 60m at 5s intervals
const STALL_CAPACITY = 50
const LIBUV_SAMPLES_CAPACITY = 120
const DEFAULT_STALL_MS = 100
const EVENT_LOOP_RESOLUTION_MS = 10

function mapGcKind(kind: number | undefined): string {
  switch (kind) {
    case perfConstants.NODE_PERFORMANCE_GC_MINOR:
      return 'minor'
    case perfConstants.NODE_PERFORMANCE_GC_MAJOR:
      return 'major'
    case perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL:
      return 'incremental'
    case perfConstants.NODE_PERFORMANCE_GC_WEAKCB:
      return 'weakcb'
    default:
      return 'other'
  }
}

export type TimeseriesPoint = DiagnosticsSnapshot['timeseries'][number]
export type StallSnapshot = DiagnosticsSnapshot['stallSnapshots'][number]

export function resolveStallThresholdMs(): number {
  const parsed = Number(process.env.BIU_OBS_STALL_MS)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_STALL_MS
}

export interface RuntimeCollectorHooks {
  getActiveSql: () => string | null
  getInFlight: () => { count: number; routes: string[] }
  getHttpStats: () => { totalRequests: number; p95Ms: number }
  getSqlTotalQueries: () => number
  getWsConnections: () => number
  getActiveAgents: () => number
  getSubprocessActive: () => number
  getActiveTasks?: () => string[]
  getRecentSqlSummary?: (windowMs?: number) => {
    count: number
    topSql: Array<{ fingerprint: string; count: number; totalMs: number }>
  }
}

async function safeFileSize(filePath: string): Promise<number> {
  try {
    const info = await stat(filePath)
    return info.isFile() ? info.size : 0
  } catch {
    return 0
  }
}

/**
 * Lightweight runtime snapshot & timeseries collector for `/api/ops/diagnostics`.
 * Prometheus process/Node.js metrics (`process_*`, `nodejs_*`, GC, handles, heap, event loop)
 * are delegated directly to `prom-client`'s `collectDefaultMetrics({ register })`.
 */
export class RuntimeCollector {
  private elMonitor: IntervalHistogram | null = null
  private gcObserver: PerformanceObserver | null = null
  private sampleTimer: ReturnType<typeof setInterval> | null = null
  private dbStatInFlight = false
  private libuvProbeInFlight = false
  private probeEpoch = 0
  private started = false
  private defaultMetricsEnabled = false

  private lastEventLoop = { p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 }
  private readonly timeseries = new RingBuffer<TimeseriesPoint>(TIMESERIES_CAPACITY)
  private readonly stalls = new RingBuffer<StallSnapshot>(STALL_CAPACITY)
  private readonly libuvSamples = new RingBuffer<number>(LIBUV_SAMPLES_CAPACITY)
  private libuvMaxMs = 0
  private gcCount = 0
  private gcTotalPauseMs = 0
  private gcMaxPauseMs = 0
  private readonly gcByKind = new Map<string, { count: number; totalMs: number }>()
  private dbFiles = { biuBytes: 0, biuWalBytes: 0, eventsBytes: 0, eventsWalBytes: 0 }

  private lastSampleTs = Date.now()
  private lastHttpTotal = 0
  private lastSqlTotal = 0
  private readonly stallThresholdOverride?: number
  private readonly promRegistry?: Registry

  constructor(
    private readonly hooks: RuntimeCollectorHooks,
    opts?: { stallMs?: number; promRegistry?: Registry },
  ) {
    this.stallThresholdOverride = opts?.stallMs
    this.promRegistry = opts?.promRegistry
  }

  enablePromDefaultMetrics(): void {
    if (this.defaultMetricsEnabled || !this.promRegistry) return
    this.defaultMetricsEnabled = true
    collectDefaultMetrics({ register: this.promRegistry, eventLoopMonitoringPrecision: EVENT_LOOP_RESOLUTION_MS })
  }

  stallThresholdMs(): number {
    return this.stallThresholdOverride ?? resolveStallThresholdMs()
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.lastSampleTs = Date.now()
    this.lastHttpTotal = this.hooks.getHttpStats().totalRequests
    this.lastSqlTotal = this.hooks.getSqlTotalQueries()
    this.enablePromDefaultMetrics()

    try {
      this.elMonitor = monitorEventLoopDelay({ resolution: EVENT_LOOP_RESOLUTION_MS })
      this.elMonitor.enable()
      ;(this.elMonitor as IntervalHistogram & { unref?: () => void }).unref?.()
    } catch {
      this.elMonitor = null
    }

    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const duration = entry.duration
          if (!Number.isFinite(duration) || duration < 0) continue
          const detail = (entry as { detail?: { kind?: number } }).detail
          const kind = mapGcKind(detail?.kind)
          this.gcCount += 1
          this.gcTotalPauseMs += duration
          if (duration > this.gcMaxPauseMs) this.gcMaxPauseMs = duration
          const bucket = this.gcByKind.get(kind)
          if (bucket) {
            bucket.count += 1
            bucket.totalMs += duration
          } else {
            this.gcByKind.set(kind, { count: 1, totalMs: duration })
          }
        }
      })
      obs.observe({ entryTypes: ['gc'] })
      this.gcObserver = obs
    } catch {
      this.gcObserver = null
    }

    void this.refreshDbFiles()
    void this.probeLibuvQueue()
    this.sampleTimer = setInterval(() => {
      this.sampleTimeseries()
      void this.refreshDbFiles()
      void this.probeLibuvQueue()
    }, TIMESERIES_INTERVAL_MS)
    this.sampleTimer.unref?.()
  }

  stop(): void {
    if (!this.started) return
    this.started = false
    this.probeEpoch += 1
    if (this.sampleTimer) {
      clearInterval(this.sampleTimer)
      this.sampleTimer = null
    }
    if (this.elMonitor) {
      try {
        this.elMonitor.disable()
      } catch {
        /* ignore */
      }
      this.elMonitor = null
    }
    if (this.gcObserver) {
      try {
        this.gcObserver.disconnect()
      } catch {
        /* ignore */
      }
      this.gcObserver = null
    }
  }

  probeLibuvQueue(): Promise<number | null> {
    if (this.libuvProbeInFlight) return Promise.resolve(null)
    this.libuvProbeInFlight = true
    const epoch = this.probeEpoch
    const startedAt = performance.now()
    return new Promise<number | null>((resolve) => {
      randomBytes(1, (err) => {
        this.libuvProbeInFlight = false
        if (err || epoch !== this.probeEpoch) {
          resolve(null)
          return
        }
        const delayMs = round2(Math.max(0, performance.now() - startedAt))
        this.libuvSamples.push(delayMs)
        if (delayMs > this.libuvMaxMs) this.libuvMaxMs = delayMs
        resolve(delayMs)
      })
    })
  }

  private getLibuvQueueStats(): { latest: number; p95: number; max: number } {
    const samples = this.libuvSamples.toArray()
    if (samples.length === 0) return { latest: 0, p95: 0, max: 0 }
    return {
      latest: round2(samples[samples.length - 1] ?? 0),
      p95: round2(computePercentile(samples, 0.95)),
      max: round2(this.libuvMaxMs),
    }
  }

  private readEventLoopHistogram(): { p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number } {
    const m = this.elMonitor
    if (!m || m.count === 0) return { ...this.lastEventLoop }
    const toMs = (ns: number) =>
      Number.isFinite(ns) && ns > 0 ? round2(Math.max(0, ns / 1e6 - EVENT_LOOP_RESOLUTION_MS)) : 0
    return {
      p50Ms: toMs(m.percentile(50)),
      p95Ms: toMs(m.percentile(95)),
      p99Ms: toMs(m.percentile(99)),
      maxMs: toMs(m.max),
    }
  }

  recordStallIfNeeded(lagMs: number): StallSnapshot | null {
    if (!Number.isFinite(lagMs) || lagMs <= this.stallThresholdMs()) return null
    const inFlight = this.hooks.getInFlight()
    const activeTasks = this.hooks.getActiveTasks?.() ?? []
    const recentSqlWindowMs = Math.max(5000, Math.ceil(lagMs) + 1500)
    const recentSql = this.hooks.getRecentSqlSummary?.(recentSqlWindowMs)
    const snap: StallSnapshot = {
      ts: Date.now(),
      lagMs: round2(lagMs),
      activeSql: this.hooks.getActiveSql(),
      inFlightCount: inFlight.count,
      inFlightRoutes: inFlight.routes,
      heapUsedMb: round2(process.memoryUsage().heapUsed / (1024 * 1024)),
      activeAgents: this.hooks.getActiveAgents(),
      subprocessActive: this.hooks.getSubprocessActive(),
      ...(activeTasks.length > 0 ? { activeTasks } : {}),
      ...(recentSql && recentSql.count > 0
        ? {
            recentSqlCount: recentSql.count,
            recentTopSql: recentSql.topSql,
          }
        : {}),
    }
    this.stalls.push(snap)
    return snap
  }

  async refreshDbFiles(): Promise<void> {
    if (this.dbStatInFlight) return
    this.dbStatInFlight = true
    try {
      const dir = join(dataHome(), DATA_DIR_NAME)
      const [biuBytes, biuWalBytes, eventsBytes, eventsWalBytes] = await Promise.all([
        safeFileSize(join(dir, 'biu.sqlite')),
        safeFileSize(join(dir, 'biu.sqlite-wal')),
        safeFileSize(join(dir, 'events.sqlite')),
        safeFileSize(join(dir, 'events.sqlite-wal')),
      ])
      this.dbFiles = { biuBytes, biuWalBytes, eventsBytes, eventsWalBytes }
    } finally {
      this.dbStatInFlight = false
    }
  }

  sampleTimeseries(now = Date.now()): TimeseriesPoint {
    const el = this.readEventLoopHistogram()
    this.lastEventLoop = el
    this.recordStallIfNeeded(el.maxMs)
    try {
      this.elMonitor?.reset()
    } catch {
      /* ignore */
    }

    const elapsedSec = Math.max(0.1, (now - this.lastSampleTs) / 1000)
    const http = this.hooks.getHttpStats()
    const sqlTotal = this.hooks.getSqlTotalQueries()
    const httpDelta = Math.max(0, http.totalRequests - this.lastHttpTotal)
    const sqlDelta = Math.max(0, sqlTotal - this.lastSqlTotal)
    this.lastSampleTs = now
    this.lastHttpTotal = http.totalRequests
    this.lastSqlTotal = sqlTotal

    const mem = process.memoryUsage()
    const point: TimeseriesPoint = {
      ts: now,
      elP95Ms: el.p95Ms,
      elMaxMs: el.maxMs,
      libuvMs: round2(this.libuvSamples.latest() ?? 0),
      heapUsedMb: round2(mem.heapUsed / (1024 * 1024)),
      rssMb: round2(mem.rss / (1024 * 1024)),
      httpRps: round2(httpDelta / elapsedSec),
      httpP95Ms: round2(http.p95Ms),
      wsConnections: this.hooks.getWsConnections(),
      sqlQps: round2(sqlDelta / elapsedSec),
      activeAgents: this.hooks.getActiveAgents(),
    }
    this.timeseries.push(point)
    return point
  }

  getDbFilesSnapshot(): DiagnosticsSnapshot['runtime']['dbFiles'] {
    const pool = sharedSqlitePoolStats()
    return { ...this.dbFiles, poolConnections: pool.connections, poolRefs: pool.totalRefs }
  }

  getRuntimeSnapshot(): DiagnosticsSnapshot['runtime'] {
    const mem = process.memoryUsage()
    const cpu = process.cpuUsage()
    const pool = sharedSqlitePoolStats()
    const byKind: Record<string, { count: number; totalMs: number }> = {}
    for (const [kind, rec] of this.gcByKind) {
      byKind[kind] = { count: rec.count, totalMs: round2(rec.totalMs) }
    }
    return {
      profile: getRuntimePolicy().profile,
      nodeVersion: process.version,
      pid: process.pid,
      uptimeSec: Math.floor(process.uptime()),
      uvThreadpoolSize: Number(process.env.UV_THREADPOOL_SIZE) || 4,
      eventLoop: this.readEventLoopHistogram(),
      libuvQueueMs: this.getLibuvQueueStats(),
      memory: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
        externalBytes: mem.external,
        arrayBuffersBytes: mem.arrayBuffers,
      },
      gc: {
        count: this.gcCount,
        totalPauseMs: round2(this.gcTotalPauseMs),
        maxPauseMs: round2(this.gcMaxPauseMs),
        byKind,
      },
      cpu: { userMs: round2(cpu.user / 1000), systemMs: round2(cpu.system / 1000) },
      dbFiles: { ...this.dbFiles, poolConnections: pool.connections, poolRefs: pool.totalRefs },
    }
  }

  getTimeseries(window: '5m' | '15m' | '60m', now = Date.now()): TimeseriesPoint[] {
    const windowMs = window === '5m' ? 5 * 60_000 : window === '15m' ? 15 * 60_000 : 60 * 60_000
    const cutoff = now - windowMs
    return this.timeseries.toArray().filter((pt) => pt.ts >= cutoff)
  }

  getStallSnapshots(): StallSnapshot[] {
    return this.stalls.toArrayReverse()
  }

  reset(): void {
    this.probeEpoch += 1
    this.timeseries.clear()
    this.stalls.clear()
    this.libuvSamples.clear()
    this.libuvMaxMs = 0
    this.gcCount = 0
    this.gcTotalPauseMs = 0
    this.gcMaxPauseMs = 0
    this.gcByKind.clear()
    this.lastEventLoop = { p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 }
    try {
      this.elMonitor?.reset()
    } catch {
      /* ignore */
    }
  }
}
