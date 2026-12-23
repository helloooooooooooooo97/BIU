import { randomBytes } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  PerformanceObserver,
  constants as perfConstants,
  monitorEventLoopDelay,
  performance,
  type EventLoopUtilization,
  type IntervalHistogram,
} from 'node:perf_hooks'
import v8 from 'node:v8'
import { collectDefaultMetrics, type Registry } from 'prom-client'
import { getObservabilityEnvConfig } from '@biu/host-runtime'
import { DATA_DIR_NAME, dataHome } from '@biu/host-runtime/data-paths'
import { isPostgresUrl, resolveDatabaseUrl } from '@biu/host-runtime/env'
import { getPgPoolStatsSnapshot, getSharedSqlitePoolStatsSnapshot } from '@biu/host-storage/sql-observer'
import type { DiagnosticsSnapshot } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { RingBuffer, computePercentile, round2 } from './metrics-registry.ts'

const TIMESERIES_INTERVAL_MS = 5_000
const TIMESERIES_CAPACITY = 720 // 60m at 5s intervals
const STALL_CAPACITY = 50
const LIBUV_SAMPLES_CAPACITY = 120
const EVENT_LOOP_RESOLUTION_MS = 10
const MAX_WORKSPACE_WAL_SCAN = 200
const MAX_ACTIVE_RESOURCE_TYPES = 10
const MAX_PROCESS_MSG_LEN = 240
const MIN_SLOPE_POINTS = 6
const MIN_SLOPE_SPAN_MS = 25_000

function safeHook<T>(fn: (() => T) | undefined, fallback: T): T {
  if (!fn) return fallback
  try {
    return fn()
  } catch {
    return fallback
  }
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function collectActiveResources(): { total: number; byType: Record<string, number> } {
  const getter = (process as unknown as { getActiveResourcesInfo?: () => string[] }).getActiveResourcesInfo
  if (typeof getter !== 'function') {
    return { total: 0, byType: {} }
  }
  let list: string[]
  try {
    list = getter.call(process)
  } catch {
    return { total: 0, byType: {} }
  }
  if (!Array.isArray(list)) return { total: 0, byType: {} }
  const counts = new Map<string, number>()
  for (let i = 0; i < list.length; i += 1) {
    const kind = String(list[i] ?? 'unknown')
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_ACTIVE_RESOURCE_TYPES)
  const byType: Record<string, number> = {}
  for (const [k, v] of top) {
    byType[k] = v
  }
  return { total: list.length, byType }
}

export function computeGrowthSlopeMbPerMin(
  points: ReadonlyArray<{ ts: number; value: number }>,
): number | undefined {
  if (points.length < MIN_SLOPE_POINTS) return undefined
  const t0 = points[0]!.ts
  const tLast = points[points.length - 1]!.ts
  if (tLast - t0 < MIN_SLOPE_SPAN_MS) return undefined

  let sumX = 0
  let sumY = 0
  let sumXX = 0
  let sumXY = 0
  const n = points.length
  for (let i = 0; i < n; i += 1) {
    const x = (points[i]!.ts - t0) / 60_000 // minutes since t0
    const y = points[i]!.value
    sumX += x
    sumY += y
    sumXX += x * x
    sumXY += x * y
  }
  const denom = n * sumXX - sumX * sumX
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-9) return undefined
  const slope = (n * sumXY - sumX * sumY) / denom
  return Number.isFinite(slope) ? round2(slope) : undefined
}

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
  return getObservabilityEnvConfig().stallMs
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
  private warningListener: ((warning: Error) => void) | null = null
  private dbStatInFlight = false
  private libuvProbeInFlight = false
  private probeEpoch = 0
  private started = false
  private defaultMetricsEnabled = false

  private lastEventLoop = { p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, utilization: 0 }
  private lastElu: EventLoopUtilization | null = null
  private lastEluRatio = 0
  private readonly timeseries = new RingBuffer<TimeseriesPoint>(TIMESERIES_CAPACITY)
  private readonly stalls = new RingBuffer<StallSnapshot>(STALL_CAPACITY)
  private readonly libuvSamples = new RingBuffer<number>(LIBUV_SAMPLES_CAPACITY)
  private libuvMaxMs = 0
  private gcCount = 0
  private gcTotalPauseMs = 0
  private gcMaxPauseMs = 0
  private readonly gcByKind = new Map<string, { count: number; totalMs: number }>()
  private dbFiles = {
    biuBytes: 0,
    biuWalBytes: 0,
    eventsBytes: 0,
    eventsWalBytes: 0,
    workspaceWalBytes: 0,
    maxWorkspaceWalBytes: 0,
  }

  private processUnhandledRejections = 0
  private processUncaughtExceptions = 0
  private processWarnings = 0
  private processMaxListenersWarnings = 0
  private lastProcessWarning: string | undefined
  private lastProcessRejection: string | undefined

  private lastSampleTs = Date.now()
  private lastHttpTotal = 0
  private lastSqlTotal = 0
  private readonly stallThresholdOverride?: number
  private readonly promRegistry?: Registry
  private readonly onProcessEvent?: (
    kind: 'unhandledRejection' | 'uncaughtException' | 'warning',
    detail?: { name?: string; message?: string },
  ) => void

  constructor(
    private readonly hooks: RuntimeCollectorHooks,
    opts?: {
      stallMs?: number
      promRegistry?: Registry
      onProcessEvent?: (
        kind: 'unhandledRejection' | 'uncaughtException' | 'warning',
        detail?: { name?: string; message?: string },
      ) => void
    },
  ) {
    this.stallThresholdOverride = opts?.stallMs
    this.promRegistry = opts?.promRegistry
    this.onProcessEvent = opts?.onProcessEvent
  }

  recordProcessEvent(
    kind: 'unhandledRejection' | 'uncaughtException' | 'warning',
    detail?: { name?: string; message?: string },
  ): void {
    const rawName = typeof detail?.name === 'string' ? detail.name.trim().slice(0, 64) : ''
    const rawMsg = typeof detail?.message === 'string' ? detail.message.slice(0, MAX_PROCESS_MSG_LEN * 2).trim().slice(0, MAX_PROCESS_MSG_LEN) : ''
    const summary = rawName && rawMsg ? `${rawName}: ${rawMsg}` : rawMsg || rawName || undefined
    if (kind === 'unhandledRejection') {
      this.processUnhandledRejections += 1
      if (summary) this.lastProcessRejection = summary
    } else if (kind === 'uncaughtException') {
      this.processUncaughtExceptions += 1
    } else if (kind === 'warning') {
      this.processWarnings += 1
      if (rawName === 'MaxListenersExceededWarning' || /MaxListenersExceededWarning/i.test(rawMsg)) {
        this.processMaxListenersWarnings += 1
      }
      if (summary) this.lastProcessWarning = summary
    }
    try {
      this.onProcessEvent?.(kind, detail)
    } catch {
      /* ignore listener errors */
    }
  }

  getProcessHealthSnapshot(): NonNullable<DiagnosticsSnapshot['runtime']['processHealth']> {
    return {
      unhandledRejections: this.processUnhandledRejections,
      uncaughtExceptions: this.processUncaughtExceptions,
      warnings: this.processWarnings,
      maxListenersWarnings: this.processMaxListenersWarnings,
      ...(this.lastProcessWarning ? { lastWarning: this.lastProcessWarning } : {}),
      ...(this.lastProcessRejection ? { lastRejection: this.lastProcessRejection } : {}),
    }
  }

  getEventLoopUtilization(): number {
    return this.lastEluRatio
  }

  getActiveResourcesSnapshot(): NonNullable<DiagnosticsSnapshot['runtime']['activeResources']> {
    return collectActiveResources()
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
    this.lastHttpTotal = safeHook(() => this.hooks.getHttpStats().totalRequests, 0)
    this.lastSqlTotal = safeHook(() => this.hooks.getSqlTotalQueries(), 0)
    this.enablePromDefaultMetrics()

    try {
      this.lastElu = typeof performance.eventLoopUtilization === 'function' ? performance.eventLoopUtilization() : null
    } catch {
      this.lastElu = null
    }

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

    if (!this.warningListener) {
      this.warningListener = (warning: Error) => {
        this.recordProcessEvent('warning', {
          name: warning?.name || 'Warning',
          message: warning?.message || String(warning),
        })
      }
      process.on('warning', this.warningListener)
    }

    void this.refreshDbFiles().catch(() => undefined)
    void this.probeLibuvQueue().catch(() => undefined)
    if (this.sampleTimer) {
      clearInterval(this.sampleTimer)
      this.sampleTimer = null
    }
    this.sampleTimer = setInterval(() => {
      this.sampleTimeseries()
      void this.refreshDbFiles().catch(() => undefined)
      void this.probeLibuvQueue().catch(() => undefined)
    }, TIMESERIES_INTERVAL_MS)
    this.sampleTimer.unref?.()
  }

  stop(): void {
    if (this.sampleTimer) {
      clearInterval(this.sampleTimer)
      this.sampleTimer = null
    }
    if (!this.started) return
    this.started = false
    this.probeEpoch += 1
    if (this.warningListener) {
      process.off('warning', this.warningListener)
      this.warningListener = null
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

  getLatestLibuvQueueMs(): number {
    const samples = this.libuvSamples.toArray()
    if (samples.length === 0) return 0
    return round2(samples[samples.length - 1] ?? 0)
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

  private readEventLoopHistogram(): { p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number; utilization: number } {
    const m = this.elMonitor
    if (!m || m.count === 0) return { ...this.lastEventLoop, utilization: this.lastEluRatio }
    const toMs = (ns: number) =>
      Number.isFinite(ns) && ns > 0 ? round2(Math.max(0, ns / 1e6 - EVENT_LOOP_RESOLUTION_MS)) : 0
    return {
      p50Ms: toMs(m.percentile(50)),
      p95Ms: toMs(m.percentile(95)),
      p99Ms: toMs(m.percentile(99)),
      maxMs: toMs(m.max),
      utilization: this.lastEluRatio,
    }
  }

  private sampleEluRatio(): number {
    if (typeof performance.eventLoopUtilization !== 'function') return this.lastEluRatio
    try {
      const current = performance.eventLoopUtilization()
      const delta = this.lastElu ? performance.eventLoopUtilization(current, this.lastElu) : current
      this.lastElu = current
      this.lastEluRatio = round2(clampUnit(delta.utilization))
    } catch {
      /* ignore */
    }
    return this.lastEluRatio
  }

  recordStallIfNeeded(lagMs: number): StallSnapshot | null {
    if (!Number.isFinite(lagMs) || lagMs <= this.stallThresholdMs()) return null
    const inFlight = safeHook(() => this.hooks.getInFlight(), { count: 0, routes: [] as string[] })
    const activeTasks = safeHook(() => this.hooks.getActiveTasks?.() ?? [], [] as string[])
    const recentSqlWindowMs = Math.max(5000, Math.ceil(lagMs) + 1500)
    const recentSql = safeHook(() => this.hooks.getRecentSqlSummary?.(recentSqlWindowMs), undefined)
    const snap: StallSnapshot = {
      ts: Date.now(),
      lagMs: round2(lagMs),
      activeSql: safeHook(() => this.hooks.getActiveSql(), null),
      inFlightCount: inFlight.count,
      inFlightRoutes: inFlight.routes,
      heapUsedMb: round2(process.memoryUsage().heapUsed / (1024 * 1024)),
      activeAgents: safeHook(() => this.hooks.getActiveAgents(), 0),
      subprocessActive: safeHook(() => this.hooks.getSubprocessActive(), 0),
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
    if (isPostgresUrl(resolveDatabaseUrl())) {
      this.dbFiles = {
        biuBytes: 0,
        biuWalBytes: 0,
        eventsBytes: 0,
        eventsWalBytes: 0,
        workspaceWalBytes: 0,
        maxWorkspaceWalBytes: 0,
      }
      return
    }
    this.dbStatInFlight = true
    try {
      const dir = join(dataHome(), DATA_DIR_NAME)
      const [biuBytes, biuWalBytes, eventsBytes, eventsWalBytes] = await Promise.all([
        safeFileSize(join(dir, 'biu.sqlite')),
        safeFileSize(join(dir, 'biu.sqlite-wal')),
        safeFileSize(join(dir, 'events.sqlite')),
        safeFileSize(join(dir, 'events.sqlite-wal')),
      ])
      let workspaceWalBytes = 0
      let maxWorkspaceWalBytes = 0
      try {
        const wsDir = join(dir, 'workspaces')
        const entries = await readdir(wsDir, { withFileTypes: true })
        const dirs = entries.filter((e) => e.isDirectory()).slice(0, MAX_WORKSPACE_WAL_SCAN)
        if (dirs.length > 0) {
          const sizes = await Promise.all(
            dirs.map(async (d) => {
              const base = join(wsDir, d.name)
              const [w1, w2] = await Promise.all([
                safeFileSize(join(base, 'biu.sqlite-wal')),
                safeFileSize(join(base, 'events.sqlite-wal')),
              ])
              return w1 + w2
            }),
          )
          for (const sz of sizes) {
            workspaceWalBytes += sz
            if (sz > maxWorkspaceWalBytes) maxWorkspaceWalBytes = sz
          }
        }
      } catch {
        /* workspaces dir may not exist */
      }
      this.dbFiles = {
        biuBytes,
        biuWalBytes,
        eventsBytes,
        eventsWalBytes,
        workspaceWalBytes,
        maxWorkspaceWalBytes,
      }
    } finally {
      this.dbStatInFlight = false
    }
  }

  sampleTimeseries(now = Date.now()): TimeseriesPoint {
    const elUtilization = this.sampleEluRatio()
    const el = this.readEventLoopHistogram()
    this.lastEventLoop = el
    this.recordStallIfNeeded(el.maxMs)
    try {
      this.elMonitor?.reset()
    } catch {
      /* ignore */
    }

    const elapsedSec = Math.max(0.1, (now - this.lastSampleTs) / 1000)
    const http = safeHook(() => this.hooks.getHttpStats(), { totalRequests: this.lastHttpTotal, p95Ms: 0 })
    const sqlTotal = safeHook(() => this.hooks.getSqlTotalQueries(), this.lastSqlTotal)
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
      elUtilization,
      libuvMs: round2(this.libuvSamples.latest() ?? 0),
      heapUsedMb: round2(mem.heapUsed / (1024 * 1024)),
      rssMb: round2(mem.rss / (1024 * 1024)),
      httpRps: round2(httpDelta / elapsedSec),
      httpP95Ms: round2(http.p95Ms),
      wsConnections: safeHook(() => this.hooks.getWsConnections(), 0),
      sqlQps: round2(sqlDelta / elapsedSec),
      activeAgents: safeHook(() => this.hooks.getActiveAgents(), 0),
    }
    this.timeseries.push(point)
    return point
  }

  getDbFilesSnapshot(): DiagnosticsSnapshot['runtime']['dbFiles'] {
    const pgPool = getPgPoolStatsSnapshot()
    if (pgPool) {
      return {
        ...this.dbFiles,
        poolConnections: pgPool.totalCount,
        poolRefs: Math.max(0, pgPool.totalCount - pgPool.idleCount),
      }
    }
    const pool = getSharedSqlitePoolStatsSnapshot()
    return { ...this.dbFiles, poolConnections: pool.connections, poolRefs: pool.totalRefs }
  }

  getRuntimeSnapshot(): DiagnosticsSnapshot['runtime'] {
    const mem = process.memoryUsage()
    const cpu = process.cpuUsage()
    const heapLimitBytes = v8.getHeapStatistics().heap_size_limit
    const heapUsageRatio = heapLimitBytes > 0 ? round2(mem.heapUsed / heapLimitBytes) : 0
    const recentPoints = this.timeseries.toArray().slice(-180) // up to last 15m
    const heapGrowthMbPerMin = computeGrowthSlopeMbPerMin(
      recentPoints.map((pt) => ({ ts: pt.ts, value: pt.heapUsedMb })),
    )
    const rssGrowthMbPerMin = computeGrowthSlopeMbPerMin(
      recentPoints.map((pt) => ({ ts: pt.ts, value: pt.rssMb })),
    )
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
        heapLimitBytes,
        heapUsageRatio,
        ...(heapGrowthMbPerMin !== undefined ? { heapGrowthMbPerMin } : {}),
        ...(rssGrowthMbPerMin !== undefined ? { rssGrowthMbPerMin } : {}),
      },
      gc: {
        count: this.gcCount,
        totalPauseMs: round2(this.gcTotalPauseMs),
        maxPauseMs: round2(this.gcMaxPauseMs),
        byKind,
      },
      cpu: { userMs: round2(cpu.user / 1000), systemMs: round2(cpu.system / 1000) },
      dbFiles: this.getDbFilesSnapshot(),
      activeResources: this.getActiveResourcesSnapshot(),
      processHealth: this.getProcessHealthSnapshot(),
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
    this.lastEventLoop = { p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, utilization: 0 }
    this.lastEluRatio = 0
    this.processUnhandledRejections = 0
    this.processUncaughtExceptions = 0
    this.processWarnings = 0
    this.processMaxListenersWarnings = 0
    this.lastProcessWarning = undefined
    this.lastProcessRejection = undefined
    try {
      this.elMonitor?.reset()
    } catch {
      /* ignore */
    }
  }
}
