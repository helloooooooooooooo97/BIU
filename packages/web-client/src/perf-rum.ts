/**
 * 轻量零侵入前端性能 RUM 探针：
 * - 集成 `web-vitals`（LCP / INP / CLS / TTFB / FCP）与 Long Tasks (>50ms) / 交互延迟采集
 * - 提供自定义关键路径打点（如 cold-boot / record-switch / view-switch），保留滚动环形窗口计算 p50 / p95 / max
 * - 挂载 `window.__BIU_PERF__` 供开发/诊断面板实时读取
 * - 在 pagehide / visibilitychange(hidden) 时通过 `navigator.sendBeacon('/api/ops/rum', ...)` 轻量批量上报（端点不可用时静默忽略）
 */

export interface PerfMetricSummary {
  count: number
  lastMs: number
  p50Ms: number
  p95Ms: number
  maxMs: number
}

export interface WebVitalsSnapshot {
  lcpMs: number | null
  inpMs: number | null
  cls: number | null
  ttfbMs: number | null
  fcpMs: number | null
}

export interface PerfSnapshot {
  startedAt: number
  fcpMs: number | null
  vitals: WebVitalsSnapshot
  longTasks: {
    count: number
    maxMs: number
    totalBlockingMs: number
  }
  interactions: {
    count: number
    worstMs: number
    p95Ms: number
  }
  marks: Record<string, PerfMetricSummary>
}

const MAX_SAMPLES = 50
const LONG_TASK_LIMIT_MS = 50
const RUM_BEACON_ENDPOINT = '/api/ops/rum'

let started = false
let startedAt = 0
let fcpMs: number | null = null
let vitals: WebVitalsSnapshot = {
  lcpMs: null,
  inpMs: null,
  cls: null,
  ttfbMs: null,
  fcpMs: null,
}
let dirtyForBeacon = false
let vitalsRegistered = false
let longTaskCount = 0
let longTaskMaxMs = 0
let longTaskBlockingMs = 0
let flushedLongTaskCount = 0
let flushedLongTaskBlockingMs = 0
let pendingLongTaskMaxMs = 0
let interactionSamples: number[] = []
let interactionCount = 0
let interactionWorstMs = 0
const pendingMarks = new Map<string, number>()
const markSamples = new Map<string, number[]>()
const observers: PerformanceObserver[] = []
let beaconCleanup: (() => void) | null = null

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function pushSample(bucket: number[], value: number) {
  bucket.push(value)
  if (bucket.length > MAX_SAMPLES) bucket.shift()
}

export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return round1(sorted[idx] ?? 0)
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

export function recordWebVital(name: 'LCP' | 'INP' | 'CLS' | 'TTFB' | 'FCP', value: number): void {
  if (!Number.isFinite(value) || value < 0) return
  if (name === 'LCP') vitals.lcpMs = round1(value)
  else if (name === 'INP') vitals.inpMs = round1(value)
  else if (name === 'CLS') vitals.cls = round4(value)
  else if (name === 'TTFB') vitals.ttfbMs = round1(value)
  else if (name === 'FCP') {
    const rounded = round1(value)
    vitals.fcpMs = rounded
    fcpMs = rounded
  }
  dirtyForBeacon = true
}

export function recordPerfSample(name: string, durationMs: number): number {
  const safe = Number.isFinite(durationMs) && durationMs >= 0 ? round1(durationMs) : 0
  let bucket = markSamples.get(name)
  if (!bucket) {
    bucket = []
    markSamples.set(name, bucket)
  }
  pushSample(bucket, safe)
  dirtyForBeacon = true
  return safe
}

export function markPerfStart(name: string): void {
  pendingMarks.set(name, nowMs())
}

export function markPerfEnd(name: string): number | null {
  const start = pendingMarks.get(name)
  if (start === undefined) return null
  pendingMarks.delete(name)
  return recordPerfSample(name, nowMs() - start)
}

export function getPerfSnapshot(): PerfSnapshot {
  const marks: Record<string, PerfMetricSummary> = {}
  for (const [name, samples] of markSamples) {
    if (samples.length === 0) continue
    let maxVal = 0
    for (const v of samples) {
      if (v > maxVal) maxVal = v
    }
    marks[name] = {
      count: samples.length,
      lastMs: round1(samples[samples.length - 1] ?? 0),
      p50Ms: percentile(samples, 50),
      p95Ms: percentile(samples, 95),
      maxMs: round1(maxVal),
    }
  }
  return {
    startedAt,
    fcpMs: fcpMs ?? vitals.fcpMs,
    vitals: { ...vitals },
    longTasks: {
      count: longTaskCount,
      maxMs: round1(longTaskMaxMs),
      totalBlockingMs: round1(longTaskBlockingMs),
    },
    interactions: {
      count: interactionCount,
      worstMs: round1(interactionWorstMs),
      p95Ms: percentile(interactionSamples, 95),
    },
    marks,
  }
}

export function flushPerfRum(force = false): boolean {
  if (!force && !dirtyForBeacon) return false
  if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') return false
  const snap = getPerfSnapshot()
  const hasVitals =
    snap.vitals.lcpMs !== null ||
    snap.vitals.inpMs !== null ||
    snap.vitals.cls !== null ||
    snap.vitals.ttfbMs !== null ||
    snap.vitals.fcpMs !== null
  const hasMarks = Object.keys(snap.marks).length > 0
  if (!force && !hasVitals && !hasMarks && snap.longTasks.count === 0) return false
  const deltaLongTaskCount = Math.max(0, longTaskCount - flushedLongTaskCount)
  const deltaLongTaskBlockingMs = Math.max(0, round1(longTaskBlockingMs - flushedLongTaskBlockingMs))
  const deltaLongTaskMaxMs = deltaLongTaskCount > 0 ? round1(pendingLongTaskMaxMs) : 0
  const payload = {
    ts: Date.now(),
    path: typeof window !== 'undefined' && window.location ? window.location.pathname : '/',
    vitals: snap.vitals,
    longTasks: {
      count: deltaLongTaskCount,
      maxMs: deltaLongTaskMaxMs,
      totalBlockingMs: deltaLongTaskBlockingMs,
    },
    interactions: snap.interactions,
    marks: snap.marks,
  }
  try {
    const serialized = JSON.stringify(payload)
    const body =
      typeof Blob === 'function'
        ? new Blob([serialized], { type: 'application/json' })
        : serialized
    const ok = navigator.sendBeacon(RUM_BEACON_ENDPOINT, body)
    if (ok) {
      dirtyForBeacon = false
      flushedLongTaskCount = longTaskCount
      flushedLongTaskBlockingMs = longTaskBlockingMs
      pendingLongTaskMaxMs = 0
    }
    return ok
  } catch {
    return false
  }
}

export function resetPerfRum(): void {
  fcpMs = null
  vitals = {
    lcpMs: null,
    inpMs: null,
    cls: null,
    ttfbMs: null,
    fcpMs: null,
  }
  dirtyForBeacon = false
  longTaskCount = 0
  longTaskMaxMs = 0
  longTaskBlockingMs = 0
  flushedLongTaskCount = 0
  flushedLongTaskBlockingMs = 0
  pendingLongTaskMaxMs = 0
  interactionSamples = []
  interactionCount = 0
  interactionWorstMs = 0
  pendingMarks.clear()
  markSamples.clear()
}

export function stopPerfRum(): void {
  for (const obs of observers) {
    try {
      obs.disconnect()
    } catch {
      // ignore disconnect failures
    }
  }
  observers.length = 0
  if (beaconCleanup) {
    beaconCleanup()
    beaconCleanup = null
  }
  started = false
}

function attachWebVitals(): void {
  if (vitalsRegistered || typeof window === 'undefined' || typeof PerformanceObserver !== 'function') return
  vitalsRegistered = true
  // Dynamically load web-vitals so entry JS budget stays unaffected while still capturing buffered LCP/INP/CLS/TTFB/FCP.
  void import('web-vitals')
    .then(({ onCLS, onFCP, onINP, onLCP, onTTFB }) => {
      if (!started) return
      onLCP((m) => recordWebVital('LCP', m.value))
      onINP((m) => recordWebVital('INP', m.value))
      onCLS((m) => recordWebVital('CLS', m.value))
      onTTFB((m) => recordWebVital('TTFB', m.value))
      onFCP((m) => recordWebVital('FCP', m.value))
    })
    .catch(() => {
      vitalsRegistered = false
    })
}

export function startPerfRum(): () => void {
  if (started) return stopPerfRum
  started = true
  startedAt = Date.now()

  if (typeof window !== 'undefined') {
    ;(window as Window & { __BIU_PERF__?: unknown }).__BIU_PERF__ = {
      snapshot: getPerfSnapshot,
      reset: resetPerfRum,
      markStart: markPerfStart,
      markEnd: markPerfEnd,
      flush: flushPerfRum,
    }
    const onPageHide = () => {
      flushPerfRum()
    }
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        flushPerfRum()
      }
    }
    window.addEventListener('pagehide', onPageHide)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    beaconCleanup = () => {
      window.removeEventListener('pagehide', onPageHide)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }

  attachWebVitals()

  if (typeof PerformanceObserver !== 'function') return stopPerfRum
  const supported = Array.isArray(PerformanceObserver.supportedEntryTypes)
    ? PerformanceObserver.supportedEntryTypes
    : []

  if (supported.includes('paint')) {
    try {
      const paintObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.name === 'first-contentful-paint' && fcpMs === null) {
            fcpMs = round1(entry.startTime)
            if (vitals.fcpMs === null) vitals.fcpMs = fcpMs
            dirtyForBeacon = true
          }
        }
      })
      paintObs.observe({ type: 'paint', buffered: true })
      observers.push(paintObs)
    } catch {
      // ignore unsupported browser flags
    }
  }

  if (supported.includes('longtask')) {
    try {
      const longTaskObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const duration = entry.duration
          if (!Number.isFinite(duration) || duration <= 0) continue
          longTaskCount += 1
          if (duration > longTaskMaxMs) longTaskMaxMs = duration
          if (duration > pendingLongTaskMaxMs) pendingLongTaskMaxMs = duration
          if (duration > LONG_TASK_LIMIT_MS) {
            longTaskBlockingMs += duration - LONG_TASK_LIMIT_MS
          }
          dirtyForBeacon = true
        }
      })
      longTaskObs.observe({ type: 'longtask', buffered: true })
      observers.push(longTaskObs)
    } catch {
      // ignore
    }
  }

  if (supported.includes('event')) {
    try {
      const eventObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const ev = entry as PerformanceEntry & { interactionId?: number }
          if (!ev.interactionId || ev.interactionId <= 0) continue
          const duration = entry.duration
          if (!Number.isFinite(duration) || duration <= 0) continue
          interactionCount += 1
          if (duration > interactionWorstMs) interactionWorstMs = duration
          pushSample(interactionSamples, duration)
        }
      })
      eventObs.observe({
        type: 'event',
        buffered: true,
        durationThreshold: 40,
      } as PerformanceObserverInit)
      observers.push(eventObs)
    } catch {
      // ignore
    }
  }

  return stopPerfRum
}
