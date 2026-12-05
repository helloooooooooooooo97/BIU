import { pbkdf2 } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  PerformanceObserver,
  monitorEventLoopDelay,
  performance,
  type IntervalHistogram,
  type PerformanceEntry,
} from 'node:perf_hooks'
import { collectDefaultMetrics, type Registry } from 'prom-client'
import { DATA_DIR_NAME, dataHome } from '@biu/host-plugin-loader/data-dir'
import { sharedSqlitePoolStats, type DiagnosticsSnapshot } from '@biu/host-plugin-loader/ports'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'
import { MetricsRegistry, RingBuffer, computePercentile, round2 } from './metrics-registry.ts'

const TIMESERIES_INTERVAL_MS = 5_000
const TIMESERIES_CAPACITY = 720 // 720 * 5s = 60 minutes
const LIBUV_PROBE_INTERVAL_MS = 2_000
const LIBUV_SAMPLE_CAPACITY = 180
const STALL_CAPACITY = 50
const DEFAULT_STALL_MS = 100

export type TimeseriesPoint = DiagnosticsSnapshot['timeseries'][number]
export type StallSnapshot = DiagnosticsSnapshot['stallSnapshots'][number]

export function resolveStallThresholdMs(): number {
  const parsed = Number(process.env.BIU_OBS_STALL_MS)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_STALL_MS
}

function mapGcKind(kind: number | undefined): string {
  switch (kind) {
    case 1:
      return 'scavenge'
    case 2:
      return 'mark-sweep-compact'
    case 4:
      return 'incremental-marking'
    case 8:
      return 'weak-callbacks'
    case 15:
      return 'all'
    default:
      return 'other'
  }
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

export class RuntimeCollector {
  private elMonitor: IntervalHistogram | null = null
  private gcObserver: PerformanceObserver | null = null
  private sampleTimer: ReturnType<typeof setInterval> | null = null
  private libuvTimer: ReturnType<typeof setInterval> | null = null
  private libuvInFlight = false
  private dbStatInFlight = false
  private started = false

  private lastEventLoop = { p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 }
  private stallCapturedInWindow = false
  private readonly libuvSamples = new RingBuffer<number>(LIBUV_SAMPLE_CAPACITY)
  private libuvMax = 0
  private readonly timeseries = new RingBuffer<TimeseriesPoint>(TIMESERIES_CAPACITY)
  private readonly stalls = new RingBuffer<StallSnapshot>(STALL_CAPACITY)

  private gcCount = 0
  private gcTotalPauseMs = 0
  private gcMaxPauseMs = 0
  private readonly gcByKind = new Map<string, { count: number; totalMs: number }>()

  private dbFiles = {
    biuBytes: 0,
    biuWalBytes: 0,
    eventsBytes: 0,
    eventsWalBytes: 0,
  }

  private lastSampleTs = Date.now()
  private lastHttpTotal = 0
  private lastSqlTotal = 0
  private readonly stallThresholdOverride?: number
  private readonly metricsRegistry?: MetricsRegistry
  private readonly promRegistry?: Registry
  private defaultMetricsEnabled = false

  constructor(
    private readonly hooks: RuntimeCollectorHooks,
    opts?: { stallMs?: number; registry?: MetricsRegistry; promRegistry?: Registry },
  ) {
    this.stallThresholdOverride = opts?.stallMs
    this.metricsRegistry = opts?.registry
    this.promRegistry = opts?.promRegistry
  }

  /**
   * Attach `prom-client` default runtime metrics (`process_*` and `nodejs_*`)
   * onto the isolated registry passed to this collector (idempotent).
   */
  enablePromDefaultMetrics(): void {
    if (this.defaultMetricsEnabled) return
    if (this.metricsRegistry) {
      this.defaultMetricsEnabled = true
      this.metricsRegistry.enableDefaultMetrics({ eventLoopMonitoringPrecision: 20 })
      return
    }
    if (this.promRegistry) {
      this.defaultMetricsEnabled = true
      collectDefaultMetrics({
        register: this.promRegistry,
        eventLoopMonitoringPrecision: 20,
      })
    }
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

    // 0. Attach prom-client default runtime metrics to the isolated registry (if provided)
    this.enablePromDefaultMetrics()

    // 1. Event loop delay monitor
    try {
      this.elMonitor = monitorEventLoopDelay({ resolution: 20 })
      this.elMonitor.enable()
    } catch {
      this.elMonitor = null
    }

    // 2. GC observer (safe fallback if unsupported)
    try {
      this.gcObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          this.recordGcEntry(entry)
        }
      })
      this.gcObserver.observe({ entryTypes: ['gc'] })
    } catch {
      this.gcObserver = null
    }

    // 3. Initial non-blocking probes
    this.probeLibuv()
    void this.refreshDbFiles()

    // 4. Periodic libuv queue latency probe (every 2s)
    this.libuvTimer = setInterval(() => {
      this.probeLibuv()
      this.checkEventLoopStall()
    }, LIBUV_PROBE_INTERVAL_MS)
    this.libuvTimer.unref?.()

    // 5. Periodic 5s timeseries + DB file size sampler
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
    if (this.libuvTimer) {
      clearInterval(this.libuvTimer)
      this.libuvTimer = null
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

  private recordGcEntry(entry: PerformanceEntry): void {
    const duration = Number.isFinite(entry.duration) && entry.duration >= 0 ? entry.duration : 0
    const detail = (entry as PerformanceEntry & { detail?: { kind?: number }; kind?: number })
    const kindName = mapGcKind(detail.detail?.kind ?? detail.kind)
    this.gcCount += 1
    this.gcTotalPauseMs += duration
    if (duration > this.gcMaxPauseMs) this.gcMaxPauseMs = duration
    const bucket = this.gcByKind.get(kindName) ?? { count: 0, totalMs: 0 }
    bucket.count += 1
    bucket.totalMs += duration
    this.gcByKind.set(kindName, bucket)
  }

  private probeLibuv(): void {
    if (this.libuvInFlight) return
    this.libuvInFlight = true
    const t0 = performance.now()
    pbkdf2('biu', 'obs', 1, 8, 'sha256', () => {
      this.libuvInFlight = false
      const elapsed = Math.max(0, performance.now() - t0)
      this.libuvSamples.push(elapsed)
      if (elapsed > this.libuvMax) this.libuvMax = elapsed
    })
  }

  private readEventLoopHistogram(): { p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number } {
    const m = this.elMonitor
    if (!m) return { ...this.lastEventLoop }
    const toMs = (ns: number) => {
      if (!Number.isFinite(ns) || ns <= 0) return 0
      return round2(ns / 1e6)
    }
    if (m.count === 0) return { ...this.lastEventLoop }
    return {
      p50Ms: toMs(m.percentile(50)),
      p95Ms: toMs(m.percentile(95)),
      p99Ms: toMs(m.percentile(99)),
      maxMs: toMs(m.max),
    }
  }

  private checkEventLoopStall(): void {
    if (this.stallCapturedInWindow) return
    const m = this.elMonitor
    if (!m || m.count === 0) return
    const maxMs = Number.isFinite(m.max) && m.max > 0 ? m.max / 1e6 : 0
    if (maxMs > this.stallThresholdMs()) {
      this.stallCapturedInWindow = true
      this.captureStall(maxMs)
    }
  }

  /**
   * Records a stall snapshot when `lagMs` exceeds the configured threshold.
   * Exposed for deterministic testing and internal event-loop monitoring.
   */
  recordStallIfNeeded(lagMs: number): StallSnapshot | null {
    if (!Number.isFinite(lagMs) || lagMs <= this.stallThresholdMs()) return null
    return this.captureStall(lagMs)
  }

  private captureStall(lagMs: number): StallSnapshot {
    const inFlight = this.hooks.getInFlight()
    const mem = process.memoryUsage()
    const snap: StallSnapshot = {
      ts: Date.now(),
      lagMs: round2(lagMs),
      activeSql: this.hooks.getActiveSql(),
      inFlightCount: inFlight.count,
      inFlightRoutes: inFlight.routes,
      heapUsedMb: round2(mem.heapUsed / (1024 * 1024)),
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
    if (el.maxMs > this.stallThresholdMs() && !this.stallCapturedInWindow) {
      this.stallCapturedInWindow = true
      this.captureStall(el.maxMs)
    }
    this.stallCapturedInWindow = false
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

  getRuntimeSnapshot(): DiagnosticsSnapshot['runtime'] {
    const el = this.readEventLoopHistogram()
    const mem = process.memoryUsage()
    const cpu = process.cpuUsage()
    const pool = sharedSqlitePoolStats()
    const libuvArr = this.libuvSamples.toArray()
    const byKind: Record<string, { count: number; totalMs: number }> = {}
    for (const [k, v] of this.gcByKind) {
      byKind[k] = { count: v.count, totalMs: round2(v.totalMs) }
    }

    return {
      profile: getRuntimePolicy().profile,
      nodeVersion: process.version,
      pid: process.pid,
      uptimeSec: Math.floor(process.uptime()),
      uvThreadpoolSize: Number(process.env.UV_THREADPOOL_SIZE) || 4,
      eventLoop: el,
      libuvQueueMs: {
        latest: round2(this.libuvSamples.latest() ?? 0),
        p95: round2(computePercentile(libuvArr, 0.95)),
        max: round2(this.libuvMax),
      },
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
      cpu: {
        userMs: round2(cpu.user / 1000),
        systemMs: round2(cpu.system / 1000),
      },
      dbFiles: {
        ...this.dbFiles,
        poolConnections: pool.connections,
        poolRefs: pool.totalRefs,
      },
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
    this.libuvSamples.clear()
    this.libuvMax = 0
    this.gcCount = 0
    this.gcTotalPauseMs = 0
    this.gcMaxPauseMs = 0
    this.gcByKind.clear()
    this.lastEventLoop = { p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 }
    this.stallCapturedInWindow = false
    try {
      this.elMonitor?.reset()
    } catch {
      /* ignore */
    }
  }
}
