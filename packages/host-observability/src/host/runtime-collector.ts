import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks'
import { collectDefaultMetrics, type Registry } from 'prom-client'
import { DATA_DIR_NAME, dataHome } from '@biu/host-runtime/data-paths'
import { sharedSqlitePoolStats } from '@biu/host-storage/sqlite'
import type { DiagnosticsSnapshot } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { RingBuffer, round2 } from './metrics-registry.ts'

const TIMESERIES_INTERVAL_MS = 5_000
const TIMESERIES_CAPACITY = 720 // 60m at 5s intervals
const STALL_CAPACITY = 50
const DEFAULT_STALL_MS = 100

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
  private sampleTimer: ReturnType<typeof setInterval> | null = null
  private dbStatInFlight = false
  private started = false
  private defaultMetricsEnabled = false

  private lastEventLoop = { p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 }
  private readonly timeseries = new RingBuffer<TimeseriesPoint>(TIMESERIES_CAPACITY)
  private readonly stalls = new RingBuffer<StallSnapshot>(STALL_CAPACITY)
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
    collectDefaultMetrics({ register: this.promRegistry, eventLoopMonitoringPrecision: 20 })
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
      this.elMonitor = monitorEventLoopDelay({ resolution: 20 })
      this.elMonitor.enable()
      ;(this.elMonitor as IntervalHistogram & { unref?: () => void }).unref?.()
    } catch {
      this.elMonitor = null
    }

    void this.refreshDbFiles()
    this.sampleTimer = setInterval(() => {
      this.sampleTimeseries()
      void this.refreshDbFiles()
    }, TIMESERIES_INTERVAL_MS)
    this.sampleTimer.unref?.()
  }

  stop(): void {
    if (!this.started) return
    this.started = false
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
  }

  private readEventLoopHistogram(): { p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number } {
    const m = this.elMonitor
    if (!m || m.count === 0) return { ...this.lastEventLoop }
    const toMs = (ns: number) => (Number.isFinite(ns) && ns > 0 ? round2(ns / 1e6) : 0)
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
    const snap: StallSnapshot = {
      ts: Date.now(),
      lagMs: round2(lagMs),
      activeSql: this.hooks.getActiveSql(),
      inFlightCount: inFlight.count,
      inFlightRoutes: inFlight.routes,
      heapUsedMb: round2(process.memoryUsage().heapUsed / (1024 * 1024)),
      activeAgents: this.hooks.getActiveAgents(),
      subprocessActive: this.hooks.getSubprocessActive(),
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
      libuvMs: 0,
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

  getRuntimeSnapshot(): DiagnosticsSnapshot['runtime'] {
    const mem = process.memoryUsage()
    const cpu = process.cpuUsage()
    const pool = sharedSqlitePoolStats()
    return {
      profile: getRuntimePolicy().profile,
      nodeVersion: process.version,
      pid: process.pid,
      uptimeSec: Math.floor(process.uptime()),
      uvThreadpoolSize: Number(process.env.UV_THREADPOOL_SIZE) || 4,
      eventLoop: this.readEventLoopHistogram(),
      libuvQueueMs: { latest: 0, p95: 0, max: 0 },
      memory: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
        externalBytes: mem.external,
        arrayBuffersBytes: mem.arrayBuffers,
      },
      gc: { count: 0, totalPauseMs: 0, maxPauseMs: 0, byKind: {} },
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
    this.timeseries.clear()
    this.stalls.clear()
    this.lastEventLoop = { p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 }
    try {
      this.elMonitor?.reset()
    } catch {
      /* ignore */
    }
  }
}
