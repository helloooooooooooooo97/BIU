/**
 * 轻量零侵入前端性能 RUM 探针：
 * - 集成 `web-vitals`（LCP / INP / CLS / TTFB / FCP）与 LoAF / Long Tasks (>50ms) / 交互延迟 / 慢 API 请求采集
 * - 提供自定义关键路径打点（如 cold-boot / record-switch / view-switch），保留滚动环形窗口计算 p50 / p95 / max
 * - 挂载 `window.__BIU_PERF__` 供开发/诊断面板实时读取
 * - 采集到新指标后自动防抖（默认 3s）并在 pagehide / visibilitychange(hidden) 时通过 `navigator.sendBeacon('/api/ops/rum', ...)` 轻量批量上报（端点不可用时静默忽略）
 */

import { registerSlowFetchBridge } from './obs-bridge.ts'
import { getWorkspaceTransportHooks } from './transport-hooks.ts'
import {
  drainPendingRouteTraces,
  getRouteTracesSnapshot,
  hasPendingRouteTraces,
  resetRouteTraces,
  restorePendingRouteTraces,
  startRouteActionTrace,
  startRouteTracer,
  subscribePendingRouteTraces,
  subscribeRouteTraces,
  type ClientRouteFetchItem,
  type ClientRouteTraceSample,
} from './route-trace.ts'

export {
  getRouteTracesSnapshot,
  startRouteActionTrace,
  startRouteTracer,
  subscribeRouteTraces,
  type ClientRouteFetchItem,
  type ClientRouteTraceSample,
}

export type WebVitalName = 'LCP' | 'INP' | 'CLS' | 'TTFB' | 'FCP'

export interface PerfMetricSummary {
  count: number
  lastMs: number
  p50Ms: number
  p95Ms: number
  maxMs: number
}

export interface PerfMetricDeltaSummary extends PerfMetricSummary {
  samples: number[]
}

export interface RumVitalMetric {
  name: WebVitalName
  value: number
  route: string
  ts: number
}

export interface WebVitalsSnapshot {
  lcpMs: number | null
  inpMs: number | null
  cls: number | null
  ttfbMs: number | null
  fcpMs: number | null
}

export interface PerfLongTaskSample {
  route: string
  durationMs: number
  blockingMs: number
  script?: string
  name?: string
  ts: number
}

export interface PerfSlowFetchSample {
  path: string
  durationMs: number
  status?: number
  route: string
  ts: number
  traceId?: string
  navId?: string
}

export interface PerfSnapshot {
  startedAt: number
  fcpMs: number | null
  vitals: WebVitalsSnapshot
  longTasks: {
    count: number
    maxMs: number
    totalBlockingMs: number
    samples?: PerfLongTaskSample[]
  }
  interactions: {
    count: number
    worstMs: number
    p95Ms: number
  }
  marks: Record<string, PerfMetricSummary>
  slowFetches?: PerfSlowFetchSample[]
}

const MAX_SAMPLES = 50
const MAX_PENDING_MARK_SAMPLES = 200
const MAX_DISTINCT_MARKS = 100
const MAX_PENDING_MARKS = 200
const MAX_MARK_NAME_LEN = 64
const MAX_BEACON_BYTES = 56_000
const MAX_CONSECUTIVE_BEACON_FAILURES = 5
const LONG_TASK_LIMIT_MS = 50
export const SLOW_FETCH_THRESHOLD_MS = 300
const SLOW_FETCH_DEDUP_WINDOW_MS = 2_000
const MAX_RECENT_TAGGED_SLOW_FETCH_KEYS = 64
const MAX_LONG_TASK_SAMPLES = 10
const MAX_LONG_TASK_SAMPLES_PER_FLUSH = 5
const MAX_SLOW_FETCH_SAMPLES = 20
const MAX_SLOW_FETCH_PER_FLUSH = 10
const MAX_SCRIPT_LEN = 120
const RUM_BEACON_ENDPOINT = '/api/ops/rum'
export const AUTO_FLUSH_DELAY_MS = 3000
export const AUTO_FLUSH_MAX_WAIT_MS = 15_000

const UUID_SEG_RE = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i
const NUMERIC_SEG_RE = /^\d+$/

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
let vitalRoutes: Partial<Record<WebVitalName, string>> = {}
let vitalTs: Partial<Record<WebVitalName, number>> = {}
let flushedVitals: Partial<Record<WebVitalName, number>> = {}
let dirtyForBeacon = false
let vitalsRegistered = false
let longTaskCount = 0
let longTaskMaxMs = 0
let longTaskBlockingMs = 0
let flushedLongTaskCount = 0
let flushedLongTaskBlockingMs = 0
let pendingLongTaskMaxMs = 0
let longTaskSamples: PerfLongTaskSample[] = []
let pendingLongTaskSamples: PerfLongTaskSample[] = []
let slowFetches: PerfSlowFetchSample[] = []
let pendingSlowFetches: PerfSlowFetchSample[] = []
let interactionSamples: number[] = []
let interactionCount = 0
let interactionWorstMs = 0
const pendingMarks = new Map<string, number>()
const markSamples = new Map<string, number[]>()
const pendingMarkSamples = new Map<string, number[]>()
const observers: PerformanceObserver[] = []
let beaconCleanup: (() => void) | null = null
let autoFlushTimer: ReturnType<typeof setTimeout> | null = null
let autoFlushMaxTimer: ReturnType<typeof setTimeout> | null = null
let consecutiveBeaconFailures = 0
const recentTaggedSlowFetchByPath = new Map<string, number>()

const IS_NODE_RUNTIME =
  typeof process !== 'undefined' &&
  typeof process.versions === 'object' &&
  Boolean(process.versions?.node)
const INITIAL_GLOBAL_FETCH = typeof fetch === 'function' ? fetch : undefined

function canUseKeepaliveFetchFallback(): boolean {
  const curFetch = typeof fetch === 'function' ? fetch : undefined
  if (!curFetch) return false
  if (!IS_NODE_RUNTIME) return true
  return curFetch !== INITIAL_GLOBAL_FETCH
}

subscribePendingRouteTraces(() => {
  dirtyForBeacon = true
  scheduleAutoFlush()
})

function clearAutoFlushTimer(): void {
  if (autoFlushTimer !== null) {
    clearTimeout(autoFlushTimer)
    autoFlushTimer = null
  }
  if (autoFlushMaxTimer !== null) {
    clearTimeout(autoFlushMaxTimer)
    autoFlushMaxTimer = null
  }
}

function scheduleAutoFlush(): void {
  if (!started || typeof setTimeout !== 'function') return
  if (autoFlushTimer !== null) {
    clearTimeout(autoFlushTimer)
    autoFlushTimer = null
  }
  autoFlushTimer = setTimeout(() => {
    clearAutoFlushTimer()
    flushPerfRum()
  }, AUTO_FLUSH_DELAY_MS)
  if (autoFlushMaxTimer === null) {
    autoFlushMaxTimer = setTimeout(() => {
      clearAutoFlushTimer()
      flushPerfRum()
    }, AUTO_FLUSH_MAX_WAIT_MS)
  }
}

function currentRoute(): string {
  if (typeof window !== 'undefined' && window.location && typeof window.location.pathname === 'string') {
    return window.location.pathname || '/'
  }
  return '/'
}

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

function currentPathname(): string {
  return typeof window !== 'undefined' && window.location ? window.location.pathname || '/' : '/'
}

function normalizePath(raw: string | undefined): string {
  const clean = String(raw ?? '/')
    .split('?')[0]
    ?.split('#')[0]
    ?.trim()
  if (!clean || clean === '/') return '/'
  const parts = clean.split('/').filter(Boolean).slice(0, 6)
  return (
    '/' +
    parts
      .map((seg) => (UUID_SEG_RE.test(seg) || NUMERIC_SEG_RE.test(seg) || seg.length > 24 ? ':id' : seg))
      .join('/')
  )
}

function sanitizeScriptLabel(raw: string | undefined): string | undefined {
  const input = String(raw ?? '').trim()
  if (!input) return undefined
  const hashIdx = input.indexOf('#')
  const urlPart = hashIdx >= 0 ? input.slice(0, hashIdx) : input
  const fnPart = hashIdx >= 0 ? input.slice(hashIdx + 1).trim().slice(0, 48) : ''
  let cleaned = urlPart
  try {
    const parsed = new URL(
      urlPart,
      typeof window !== 'undefined' && window.location ? window.location.origin : 'http://localhost',
    )
    cleaned = parsed.pathname || urlPart
  } catch {
    cleaned = urlPart.split('?')[0] ?? urlPart
  }
  cleaned = cleaned.trim()
  if (!cleaned) return undefined
  const combined = fnPart && /^[A-Za-z0-9_$.<>():-]+$/.test(fnPart) ? `${cleaned}#${fnPart}` : cleaned
  return combined.length > MAX_SCRIPT_LEN ? combined.slice(0, MAX_SCRIPT_LEN - 3) + '...' : combined
}

export function normalizeSlowFetchPath(rawUrl: string): string | null {
  const input = String(rawUrl ?? '').trim()
  if (!input) return null
  let pathname = ''
  try {
    const rawOrigin = typeof window !== 'undefined' ? window.location?.origin : ''
    const winOrigin = rawOrigin && rawOrigin !== 'null' ? rawOrigin : ''
    const cloudOriginRaw = getWorkspaceTransportHooks().getActiveWorkspaceOrigin?.() ?? ''
    const cloudOrigin = cloudOriginRaw ? new URL(cloudOriginRaw).origin : ''
    const base = winOrigin || 'http://localhost'
    const parsed = new URL(input, base)
    if (winOrigin && parsed.origin !== winOrigin && (!cloudOrigin || parsed.origin !== cloudOrigin)) {
      return null
    }
    pathname = parsed.pathname
  } catch {
    pathname = input.split('?')[0]?.split('#')[0] ?? ''
  }
  if (!pathname.startsWith('/api/')) return null
  if (
    pathname === RUM_BEACON_ENDPOINT ||
    pathname.startsWith(`${RUM_BEACON_ENDPOINT}/`) ||
    pathname === '/api/ops' ||
    pathname.startsWith('/api/ops/')
  ) {
    return null
  }
  return normalizePath(pathname)
}

function pushSample(bucket: number[], value: number, limit = MAX_SAMPLES) {
  bucket.push(value)
  if (bucket.length > limit) bucket.shift()
}

function pushTopLongTask(list: PerfLongTaskSample[], sample: PerfLongTaskSample, maxCount: number): void {
  list.push(sample)
  list.sort((a, b) => b.durationMs - a.durationMs || b.blockingMs - a.blockingMs || b.ts - a.ts)
  if (list.length > maxCount) list.length = maxCount
}

function pushSlowFetch(list: PerfSlowFetchSample[], sample: PerfSlowFetchSample, maxCount: number): void {
  list.push(sample)
  if (list.length > maxCount) {
    list.sort((a, b) => b.durationMs - a.durationMs || b.ts - a.ts)
    list.length = maxCount
  }
}

export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return round1(sorted[idx] ?? 0)
}

function getVitalValue(name: WebVitalName): number | null {
  if (name === 'LCP') return vitals.lcpMs
  if (name === 'INP') return vitals.inpMs
  if (name === 'CLS') return vitals.cls
  if (name === 'TTFB') return vitals.ttfbMs
  return vitals.fcpMs
}

export function recordWebVital(name: WebVitalName, value: number, route?: string): void {
  if (!Number.isFinite(value) || value < 0) return
  const rounded = name === 'CLS' ? round4(value) : round1(value)
  const prev = getVitalValue(name)
  if (prev === rounded && vitalRoutes[name] !== undefined) {
    return
  }
  if (name === 'LCP') vitals.lcpMs = rounded
  else if (name === 'INP') vitals.inpMs = rounded
  else if (name === 'CLS') vitals.cls = rounded
  else if (name === 'TTFB') vitals.ttfbMs = rounded
  else if (name === 'FCP') {
    vitals.fcpMs = rounded
    fcpMs = rounded
  }
  vitalRoutes[name] = route ?? currentRoute()
  vitalTs[name] = Date.now()
  dirtyForBeacon = true
  scheduleAutoFlush()
}

export function recordLongTaskSample(input: {
  durationMs: number
  blockingMs?: number
  script?: string
  name?: string
  route?: string
  ts?: number
}): void {
  const duration = Number(input.durationMs)
  if (!Number.isFinite(duration) || duration <= 0) return
  const blocking =
    input.blockingMs !== undefined && Number.isFinite(input.blockingMs) && input.blockingMs >= 0
      ? input.blockingMs
      : Math.max(0, duration - LONG_TASK_LIMIT_MS)

  longTaskCount += 1
  if (duration > longTaskMaxMs) longTaskMaxMs = duration
  if (duration > pendingLongTaskMaxMs) pendingLongTaskMaxMs = duration
  longTaskBlockingMs += blocking

  const sample: PerfLongTaskSample = {
    route: normalizePath(input.route ?? currentPathname()),
    durationMs: round1(duration),
    blockingMs: round1(blocking),
    ...(input.script ? { script: sanitizeScriptLabel(input.script) } : {}),
    ...(input.name ? { name: String(input.name).trim().slice(0, 64) } : {}),
    ts: typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : Date.now(),
  }
  if (!sample.script) delete sample.script
  if (!sample.name) delete sample.name

  pushTopLongTask(longTaskSamples, sample, MAX_LONG_TASK_SAMPLES)
  pushTopLongTask(pendingLongTaskSamples, sample, MAX_LONG_TASK_SAMPLES_PER_FLUSH)
  dirtyForBeacon = true
  scheduleAutoFlush()
}

export function recordSlowFetch(input: {
  url: string
  durationMs: number
  status?: number
  route?: string
  ts?: number
  traceId?: string
  navId?: string
}): boolean {
  const duration = Number(input.durationMs)
  if (!Number.isFinite(duration) || duration < SLOW_FETCH_THRESHOLD_MS) return false
  const path = normalizeSlowFetchPath(input.url)
  if (!path) return false
  const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : Date.now()
  const traceId =
    typeof input.traceId === 'string' && input.traceId.trim() ? input.traceId.trim().slice(0, 64) : undefined
  const navId =
    typeof input.navId === 'string' && input.navId.trim() ? input.navId.trim().slice(0, 64) : undefined

  if (!traceId && !navId) {
    const taggedTs = recentTaggedSlowFetchByPath.get(path)
    if (taggedTs !== undefined && Math.abs(ts - taggedTs) <= SLOW_FETCH_DEDUP_WINDOW_MS) {
      return false
    }
  } else {
    recentTaggedSlowFetchByPath.delete(path)
    recentTaggedSlowFetchByPath.set(path, ts)
    if (recentTaggedSlowFetchByPath.size > MAX_RECENT_TAGGED_SLOW_FETCH_KEYS) {
      for (const [k, prevTs] of recentTaggedSlowFetchByPath) {
        if (Math.abs(ts - prevTs) > SLOW_FETCH_DEDUP_WINDOW_MS) {
          recentTaggedSlowFetchByPath.delete(k)
        }
      }
      while (recentTaggedSlowFetchByPath.size > MAX_RECENT_TAGGED_SLOW_FETCH_KEYS) {
        const oldest = recentTaggedSlowFetchByPath.keys().next()
        if (oldest.done) break
        recentTaggedSlowFetchByPath.delete(oldest.value)
      }
    }
  }

  const status =
    typeof input.status === 'number' && Number.isFinite(input.status) && input.status > 0
      ? Math.floor(input.status)
      : undefined
  const sample: PerfSlowFetchSample = {
    path,
    durationMs: round1(duration),
    ...(status !== undefined ? { status } : {}),
    route: normalizePath(input.route ?? currentPathname()),
    ts,
    ...(traceId ? { traceId } : {}),
    ...(navId ? { navId } : {}),
  }

  if (traceId || navId) {
    const replaceRecentUntagged = (list: PerfSlowFetchSample[]): boolean => {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const existing = list[i]!
        if (
          existing.path === path &&
          !existing.traceId &&
          !existing.navId &&
          Math.abs(ts - existing.ts) <= SLOW_FETCH_DEDUP_WINDOW_MS
        ) {
          list[i] = sample
          return true
        }
      }
      return false
    }
    if (!replaceRecentUntagged(slowFetches)) {
      pushSlowFetch(slowFetches, sample, MAX_SLOW_FETCH_SAMPLES)
    }
    if (!replaceRecentUntagged(pendingSlowFetches)) {
      pushSlowFetch(pendingSlowFetches, sample, MAX_SLOW_FETCH_PER_FLUSH)
    }
  } else {
    pushSlowFetch(slowFetches, sample, MAX_SLOW_FETCH_SAMPLES)
    pushSlowFetch(pendingSlowFetches, sample, MAX_SLOW_FETCH_PER_FLUSH)
  }
  dirtyForBeacon = true
  scheduleAutoFlush()
  return true
}

registerSlowFetchBridge(recordSlowFetch)

function normalizeMarkName(raw: string): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  return trimmed.length > MAX_MARK_NAME_LEN ? trimmed.slice(0, MAX_MARK_NAME_LEN) : trimmed
}

function getOrCreateBoundedMarkBucket(map: Map<string, number[]>, name: string, maxKeys: number): number[] {
  let bucket = map.get(name)
  if (bucket) {
    // Refresh LRU recency
    map.delete(name)
    map.set(name, bucket)
    return bucket
  }
  while (map.size >= maxKeys) {
    const first = map.keys().next()
    if (first.done) break
    map.delete(first.value)
  }
  bucket = []
  map.set(name, bucket)
  return bucket
}

export function recordPerfSample(name: string, durationMs: number): number {
  const safe = Number.isFinite(durationMs) && durationMs >= 0 ? round1(durationMs) : 0
  const key = normalizeMarkName(name)
  if (!key) return safe
  const bucket = getOrCreateBoundedMarkBucket(markSamples, key, MAX_DISTINCT_MARKS)
  pushSample(bucket, safe, MAX_SAMPLES)
  const pendingBucket = getOrCreateBoundedMarkBucket(pendingMarkSamples, key, MAX_DISTINCT_MARKS)
  pushSample(pendingBucket, safe, MAX_PENDING_MARK_SAMPLES)
  dirtyForBeacon = true
  scheduleAutoFlush()
  return safe
}

export function markPerfStart(name: string): void {
  const key = normalizeMarkName(name)
  if (!key) return
  if (pendingMarks.has(key)) {
    pendingMarks.delete(key)
  } else if (pendingMarks.size >= MAX_PENDING_MARKS) {
    const first = pendingMarks.keys().next()
    if (!first.done) pendingMarks.delete(first.value)
  }
  pendingMarks.set(key, nowMs())
}

export function markPerfEnd(name: string): number | null {
  const key = normalizeMarkName(name)
  if (!key) return null
  const start = pendingMarks.get(key)
  if (start === undefined) return null
  pendingMarks.delete(key)
  return recordPerfSample(key, nowMs() - start)
}

function summarizeMarkSamples(samples: readonly number[]): PerfMetricSummary {
  let maxVal = 0
  for (const v of samples) {
    if (v > maxVal) maxVal = v
  }
  return {
    count: samples.length,
    lastMs: round1(samples[samples.length - 1] ?? 0),
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    maxMs: round1(maxVal),
  }
}

export function getPerfSnapshot(): PerfSnapshot {
  const marks: Record<string, PerfMetricSummary> = {}
  for (const [name, samples] of markSamples) {
    if (samples.length === 0) continue
    marks[name] = summarizeMarkSamples(samples)
  }
  return {
    startedAt,
    fcpMs: fcpMs ?? vitals.fcpMs,
    vitals: { ...vitals },
    longTasks: {
      count: longTaskCount,
      maxMs: round1(longTaskMaxMs),
      totalBlockingMs: round1(longTaskBlockingMs),
      ...(longTaskSamples.length > 0 ? { samples: longTaskSamples.slice() } : {}),
    },
    interactions: {
      count: interactionCount,
      worstMs: round1(interactionWorstMs),
      p95Ms: percentile(interactionSamples, 95),
    },
    marks,
    ...(slowFetches.length > 0 ? { slowFetches: slowFetches.slice() } : {}),
  }
}

export function flushPerfRum(force = false): boolean {
  clearAutoFlushTimer()
  if (!force && !dirtyForBeacon && !hasPendingRouteTraces()) return false
  const hasBeacon = typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function'
  const canFallbackFetch = canUseKeepaliveFetchFallback()
  if (!hasBeacon && !canFallbackFetch) return false
  const now = Date.now()
  const fallbackPath = currentRoute()
  const vitalEntries: ReadonlyArray<readonly [WebVitalName, number | null]> = [
    ['LCP', vitals.lcpMs],
    ['INP', vitals.inpMs],
    ['CLS', vitals.cls],
    ['TTFB', vitals.ttfbMs],
    ['FCP', vitals.fcpMs],
  ]
  const metrics: RumVitalMetric[] = []
  for (const [name, value] of vitalEntries) {
    if (value === null) continue
    if (flushedVitals[name] === value) continue
    metrics.push({
      name,
      value,
      route: vitalRoutes[name] ?? fallbackPath,
      ts: vitalTs[name] ?? now,
    })
  }

  const deltaMarks: Record<string, PerfMetricDeltaSummary> = {}
  for (const [name, samples] of pendingMarkSamples) {
    if (samples.length === 0) continue
    deltaMarks[name] = {
      ...summarizeMarkSamples(samples),
      samples: [...samples],
    }
  }

  const deltaLongTaskCount = Math.max(0, longTaskCount - flushedLongTaskCount)
  const deltaLongTaskBlockingMs = Math.max(0, round1(longTaskBlockingMs - flushedLongTaskBlockingMs))
  const deltaLongTaskMaxMs = deltaLongTaskCount > 0 ? round1(pendingLongTaskMaxMs) : 0

  const drainedRouteTraces = drainPendingRouteTraces(30)
  const hasDeltaMarks = Object.keys(deltaMarks).length > 0
  const hasSlowFetches = pendingSlowFetches.length > 0
  const hasRouteTraces = drainedRouteTraces.length > 0
  if (
    !force &&
    metrics.length === 0 &&
    !hasDeltaMarks &&
    deltaLongTaskCount === 0 &&
    !hasSlowFetches &&
    !hasRouteTraces
  ) {
    dirtyForBeacon = false
    return false
  }

  const payload: {
    ts: number
    path: string
    metrics: RumVitalMetric[]
    longTasks: {
      count: number
      maxMs: number
      totalBlockingMs: number
      samples?: PerfLongTaskSample[]
    }
    interactions: {
      count: number
      worstMs: number
      p95Ms: number
    }
    marks: Record<string, PerfMetricDeltaSummary>
    slowFetches?: PerfSlowFetchSample[]
    routeTraces?: ClientRouteTraceSample[]
  } = {
    ts: now,
    path: fallbackPath,
    metrics,
    longTasks: {
      count: deltaLongTaskCount,
      maxMs: deltaLongTaskMaxMs,
      totalBlockingMs: deltaLongTaskBlockingMs,
      ...(pendingLongTaskSamples.length > 0 ? { samples: pendingLongTaskSamples.slice() } : {}),
    },
    interactions: {
      count: interactionCount,
      worstMs: round1(interactionWorstMs),
      p95Ms: percentile(interactionSamples, 95),
    },
    marks: deltaMarks,
    ...(pendingSlowFetches.length > 0 ? { slowFetches: pendingSlowFetches.slice() } : {}),
    ...(hasRouteTraces
      ? {
          routeTraces: drainedRouteTraces.map((rt) => ({
            ...rt,
            ...(rt.fetches ? { fetches: rt.fetches.map((f) => ({ ...f })) } : {}),
          })),
        }
      : {}),
  }
  try {
    let serialized = JSON.stringify(payload)
    if (serialized.length > MAX_BEACON_BYTES) {
      // Keep beacon strictly below browser 64KB sendBeacon quota by trimming raw sample arrays first
      for (const entry of Object.values(deltaMarks)) {
        if (entry.samples.length > 10) {
          entry.samples = entry.samples.slice(-10)
        }
      }
      serialized = JSON.stringify(payload)
      if (serialized.length > MAX_BEACON_BYTES && payload.routeTraces) {
        for (const rt of payload.routeTraces) {
          if (rt.fetches && rt.fetches.length > 10) {
            rt.fetches = rt.fetches.slice(0, 10)
          }
        }
        serialized = JSON.stringify(payload)
      }
      if (serialized.length > MAX_BEACON_BYTES) {
        for (const entry of Object.values(deltaMarks)) {
          entry.samples = entry.samples.slice(-1)
        }
        if (payload.routeTraces) {
          payload.routeTraces = payload.routeTraces.slice(-10).map(({ fetches: _fetches, ...rest }) => rest)
        }
        serialized = JSON.stringify(payload)
      }
      if (serialized.length > MAX_BEACON_BYTES && payload.routeTraces) {
        payload.routeTraces = payload.routeTraces.slice(-3)
        serialized = JSON.stringify(payload)
      }
    }

    let ok = false
    if (hasBeacon) {
      try {
        const body =
          typeof Blob === 'function'
            ? new Blob([serialized], { type: 'application/json' })
            : serialized
        ok = navigator.sendBeacon(RUM_BEACON_ENDPOINT, body)
      } catch {
        ok = false
      }
    }
    if (!ok && canFallbackFetch) {
      const curFetch = typeof fetch === 'function' ? fetch : undefined
      if (curFetch) {
        try {
          void curFetch(RUM_BEACON_ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: serialized,
            keepalive: true,
          }).catch(() => undefined)
          ok = true
        } catch {
          ok = false
        }
      }
    }

    if (ok) {
      consecutiveBeaconFailures = 0
      dirtyForBeacon = false
      for (const m of metrics) {
        flushedVitals[m.name] = m.value
      }
      pendingMarkSamples.clear()
      flushedLongTaskCount = longTaskCount
      flushedLongTaskBlockingMs = longTaskBlockingMs
      pendingLongTaskMaxMs = 0
      pendingLongTaskSamples = []
      pendingSlowFetches = []
    } else {
      restorePendingRouteTraces(drainedRouteTraces)
      consecutiveBeaconFailures += 1
      if (consecutiveBeaconFailures >= MAX_CONSECUTIVE_BEACON_FAILURES) {
        // Bound offline pending memory while keeping recent telemetry for eventual recovery
        for (const [key, samples] of pendingMarkSamples) {
          if (samples.length > 20) pendingMarkSamples.set(key, samples.slice(-20))
        }
      }
    }
    return ok
  } catch {
    restorePendingRouteTraces(drainedRouteTraces)
    consecutiveBeaconFailures += 1
    return false
  }
}

export function resetPerfRum(): void {
  clearAutoFlushTimer()
  consecutiveBeaconFailures = 0
  fcpMs = null
  vitals = {
    lcpMs: null,
    inpMs: null,
    cls: null,
    ttfbMs: null,
    fcpMs: null,
  }
  vitalRoutes = {}
  vitalTs = {}
  flushedVitals = {}
  dirtyForBeacon = false
  longTaskCount = 0
  longTaskMaxMs = 0
  longTaskBlockingMs = 0
  flushedLongTaskCount = 0
  flushedLongTaskBlockingMs = 0
  pendingLongTaskMaxMs = 0
  longTaskSamples = []
  pendingLongTaskSamples = []
  slowFetches = []
  pendingSlowFetches = []
  interactionSamples = []
  interactionCount = 0
  interactionWorstMs = 0
  pendingMarks.clear()
  markSamples.clear()
  pendingMarkSamples.clear()
  recentTaggedSlowFetchByPath.clear()
}

export function stopPerfRum(): void {
  clearAutoFlushTimer()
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
      if (!started) {
        vitalsRegistered = false
        return
      }
      onLCP((m) => { if (started) recordWebVital('LCP', m.value) })
      onINP((m) => { if (started) recordWebVital('INP', m.value) })
      onCLS((m) => { if (started) recordWebVital('CLS', m.value) })
      onTTFB((m) => { if (started) recordWebVital('TTFB', m.value) })
      onFCP((m) => { if (started) recordWebVital('FCP', m.value) })
    })
    .catch(() => {
      vitalsRegistered = false
    })
}

interface LoafScriptEntry {
  duration?: number
  sourceURL?: string
  sourceFunctionName?: string
  invoker?: string
}

interface LoafEntry extends PerformanceEntry {
  blockingDuration?: number
  scripts?: LoafScriptEntry[]
}

interface LongTaskAttribution {
  containerSrc?: string
  containerName?: string
  name?: string
}

interface LongTaskEntry extends PerformanceEntry {
  attribution?: LongTaskAttribution[]
}

interface ResourceTimingEntry extends PerformanceEntry {
  initiatorType?: string
  responseStatus?: number
}

function pickLoafScript(entry: LoafEntry): string | undefined {
  const scripts = Array.isArray(entry.scripts) ? entry.scripts : []
  let best: LoafScriptEntry | undefined
  for (const sc of scripts) {
    if (!best || (sc.duration ?? 0) > (best.duration ?? 0)) {
      best = sc
    }
  }
  if (!best) return undefined
  const src = sanitizeScriptLabel(best.sourceURL)
  const fn = best.sourceFunctionName ? best.sourceFunctionName.trim().slice(0, 40) : ''
  const invoker = best.invoker ? best.invoker.trim().slice(0, 48) : ''
  if (src && fn) return `${src}#${fn}`
  if (src) return src
  if (invoker) return invoker
  return undefined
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
      routeTraces: getRouteTracesSnapshot,
      startActionTrace: startRouteActionTrace,
      subscribeRouteTraces,
      clearRouteTraces: resetRouteTraces,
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
  if (dirtyForBeacon || hasPendingRouteTraces()) {
    dirtyForBeacon = true
    scheduleAutoFlush()
  }

  if (typeof PerformanceObserver !== 'function') return stopPerfRum
  const supported = Array.isArray(PerformanceObserver.supportedEntryTypes)
    ? PerformanceObserver.supportedEntryTypes
    : []

  if (supported.includes('paint')) {
    try {
      const paintObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.name === 'first-contentful-paint' && fcpMs === null) {
            recordWebVital('FCP', entry.startTime)
          }
        }
      })
      paintObs.observe({ type: 'paint', buffered: true })
      observers.push(paintObs)
    } catch {
      // ignore unsupported browser flags
    }
  }

  let loafObserved = false
  if (supported.includes('long-animation-frame')) {
    try {
      const loafObs = new PerformanceObserver((list) => {
        for (const raw of list.getEntries()) {
          const entry = raw as LoafEntry
          const duration = entry.duration
          if (!Number.isFinite(duration) || duration <= 0) continue
          const blocking =
            typeof entry.blockingDuration === 'number' && Number.isFinite(entry.blockingDuration)
              ? entry.blockingDuration
              : Math.max(0, duration - LONG_TASK_LIMIT_MS)
          recordLongTaskSample({
            durationMs: duration,
            blockingMs: blocking,
            script: pickLoafScript(entry),
            name: entry.name || 'long-animation-frame',
          })
        }
      })
      loafObs.observe({ type: 'long-animation-frame', buffered: true })
      observers.push(loafObs)
      loafObserved = true
    } catch {
      loafObserved = false
    }
  }

  if (!loafObserved && supported.includes('longtask')) {
    try {
      const longTaskObs = new PerformanceObserver((list) => {
        for (const raw of list.getEntries()) {
          const entry = raw as LongTaskEntry
          const duration = entry.duration
          if (!Number.isFinite(duration) || duration <= 0) continue
          const attr = Array.isArray(entry.attribution) ? entry.attribution[0] : undefined
          const script = attr?.containerSrc || attr?.containerName || undefined
          recordLongTaskSample({
            durationMs: duration,
            blockingMs: Math.max(0, duration - LONG_TASK_LIMIT_MS),
            script,
            name: entry.name || 'longtask',
          })
        }
      })
      longTaskObs.observe({ type: 'longtask', buffered: true })
      observers.push(longTaskObs)
    } catch {
      // ignore
    }
  }

  if (supported.includes('resource')) {
    try {
      const resObs = new PerformanceObserver((list) => {
        for (const raw of list.getEntries()) {
          const entry = raw as ResourceTimingEntry
          if (entry.initiatorType !== 'fetch' && entry.initiatorType !== 'xmlhttprequest') continue
          if (!Number.isFinite(entry.duration) || entry.duration < SLOW_FETCH_THRESHOLD_MS) continue
          recordSlowFetch({
            url: entry.name,
            durationMs: entry.duration,
            status: entry.responseStatus,
          })
        }
      })
      resObs.observe({ type: 'resource', buffered: true })
      observers.push(resObs)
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
