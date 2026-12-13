/**
 * 轻量前端路由导航与交互动作全链路追踪器（零外部依赖叶子模块）：
 * - 自动采集首屏冷启动（initial）、History pushState / replaceState、popstate 与显式交互动作（action）
 * - 生成 16 位小写十六进制 `navId`，维护当前活跃路由上下文供 `apiFetch`、`perf-rum` 与 `event-log` 关联
 * - 自动聚合导航期间并发子 `/api/*` 请求瀑布（bounded 30 条/导航），首屏/路由跳转 0 请求时等待 450ms、有请求完成后在安静窗口（250ms 0 in-flight）或上限（5000ms）自动结算
 * - 路由结算后若有后续 API 请求或变更发起，立即懒创建独立 `'action'` 链路，严禁将已结算的旧 `navId` 透传到新请求的 `x-parent-trace-id`
 * - 自动过滤 `/observability`、`/diagnostics` 与 `/api/ops/*` 自观测噪声，避免诊断面板污染业务链路
 */

export type ClientRouteTrigger = 'initial' | 'push' | 'replace' | 'popstate' | 'action'

export interface ClientRouteFetchItem {
  traceId?: string
  method: string
  path: string
  status?: number
  startOffsetMs: number
  durationMs: number
  error?: boolean
}

export interface ClientRouteTraceSample {
  navId: string
  route: string
  rawPath?: string
  trigger: ClientRouteTrigger
  startedAt: number
  durationMs: number
  fetchCount: number
  errorCount: number
  fetches?: ClientRouteFetchItem[]
}

export interface ActiveRouteTraceContext {
  navId: string
  route: string
  startedAtPerf: number
}

export interface RecordRouteFetchInput {
  navId?: string
  traceId?: string
  method: string
  path: string
  status?: number
  startOffsetMs?: number
  startPerf?: number
  endPerf?: number
  durationMs?: number
  error?: boolean
}

export interface RouteFetchTrackHandle {
  ctx: { navId: string; route: string } | null
  finish: (result: {
    traceId?: string
    method: string
    path: string
    status?: number
    startPerf: number
    endPerf: number
    error?: boolean
  }) => void
  cancel: () => void
}

const MAX_COMPLETED_ROUTE_TRACES = 80
const MAX_PENDING_ROUTE_TRACES = 30
const MAX_FETCHES_PER_ROUTE_TRACE = 30
const MAX_ROUTE_SEGMENTS = 6
const MAX_ROUTE_PATTERN_LEN = 128
const MAX_RAW_PATH_LEN = 160
export const ROUTE_SETTLE_QUIET_MS = 250
export const ROUTE_NAV_INITIAL_QUIET_MS = 450
export const ROUTE_SETTLE_MAX_MS = 5_000
export const ROUTE_LAZY_ACTION_IDLE_MS = 5_000

import {
  consumeSeededBootRouteContext,
  extractCleanRawPathname,
  generateTraceHex16,
  isObservabilityRoutePath,
  isObservabilitySelfApiPath,
  normalizeClientRoute,
  registerRouteTraceBridge,
  resetObsBridgeSeed,
  sanitizeRawRoutePath,
} from './obs-bridge.ts'

export {
  generateTraceHex16,
  isObservabilityRoutePath,
  isObservabilitySelfApiPath,
  normalizeClientRoute,
  sanitizeRawRoutePath,
}

interface OpenRouteTraceState {
  navId: string
  route: string
  rawPath: string
  trigger: ClientRouteTrigger
  startedAt: number
  startedAtPerf: number
  lastActivityPerf: number
  inflightCount: number
  fetchCount: number
  errorCount: number
  fetches: ClientRouteFetchItem[]
  frameReady: boolean
  settled: boolean
  quietTimer: ReturnType<typeof setTimeout> | null
  maxCapTimer: ReturnType<typeof setTimeout> | null
  frameFallbackTimer: ReturnType<typeof setTimeout> | null
  rafId: number | null
}

interface SettledRouteContext {
  navId: string
  route: string
  startedAtPerf: number
  settledAtPerf: number
}

let tracerStarted = false
let tracerCleanup: (() => void) | null = null
let lastLocationPathname = ''
let openTrace: OpenRouteTraceState | null = null
let lastSettledContext: SettledRouteContext | null = null
let completedTraces: ClientRouteTraceSample[] = []
let pendingTraces: ClientRouteTraceSample[] = []
const listeners = new Set<() => void>()
const pendingListeners = new Set<() => void>()

function nowPerf(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | null): void {
  if (timer && typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref()
  }
}

function extractRawPathname(raw: string | undefined): string {
  return extractCleanRawPathname(raw)
}

function currentWindowPathname(): string {
  if (typeof window !== 'undefined' && window.location && typeof window.location.pathname === 'string') {
    return window.location.pathname || '/'
  }
  return '/'
}

function cloneSample(sample: ClientRouteTraceSample): ClientRouteTraceSample {
  return {
    ...sample,
    ...(sample.fetches ? { fetches: sample.fetches.map((f) => ({ ...f })) } : {}),
  }
}

function snapshotFromOpenTrace(trace: OpenRouteTraceState): ClientRouteTraceSample {
  const endPerf = trace.inflightCount > 0 ? Math.max(trace.lastActivityPerf, nowPerf()) : trace.lastActivityPerf
  const durationMs = round1(Math.max(0, endPerf - trace.startedAtPerf))
  return {
    navId: trace.navId,
    route: trace.route,
    ...(trace.rawPath ? { rawPath: trace.rawPath } : {}),
    trigger: trace.trigger,
    startedAt: trace.startedAt,
    durationMs,
    fetchCount: trace.fetchCount,
    errorCount: trace.errorCount,
    ...(trace.fetches.length > 0 ? { fetches: trace.fetches.map((f) => ({ ...f })) } : {}),
  }
}

function notifySubscribers(): void {
  for (const fn of listeners) {
    try {
      fn()
    } catch {
      /* isolate listener errors */
    }
  }
}

function notifyPendingSubscribers(): void {
  for (const fn of pendingListeners) {
    try {
      fn()
    } catch {
      /* isolate listener errors */
    }
  }
}

function clearTraceTimers(trace: OpenRouteTraceState): void {
  if (trace.quietTimer !== null) {
    clearTimeout(trace.quietTimer)
    trace.quietTimer = null
  }
  if (trace.maxCapTimer !== null) {
    clearTimeout(trace.maxCapTimer)
    trace.maxCapTimer = null
  }
  if (trace.frameFallbackTimer !== null) {
    clearTimeout(trace.frameFallbackTimer)
    trace.frameFallbackTimer = null
  }
  if (trace.rafId !== null && typeof cancelAnimationFrame === 'function') {
    try {
      cancelAnimationFrame(trace.rafId)
    } catch {
      /* ignore */
    }
    trace.rafId = null
  }
}

function resolveQuietSettleDelayMs(trace: OpenRouteTraceState): number {
  if (trace.trigger !== 'action' && trace.fetchCount === 0) {
    return ROUTE_NAV_INITIAL_QUIET_MS
  }
  return ROUTE_SETTLE_QUIET_MS
}

function scheduleQuietSettle(trace: OpenRouteTraceState): void {
  if (trace.settled || openTrace !== trace) return
  if (!trace.frameReady || trace.inflightCount > 0) return
  if (trace.quietTimer !== null) {
    clearTimeout(trace.quietTimer)
    trace.quietTimer = null
  }
  const quietDelayMs = resolveQuietSettleDelayMs(trace)
  trace.quietTimer = setTimeout(() => {
    trace.quietTimer = null
    if (!trace.settled && trace.inflightCount === 0) {
      settleOpenTrace(trace)
    }
  }, quietDelayMs)
  unrefTimer(trace.quietTimer)
}

function settleOpenTrace(trace: OpenRouteTraceState): void {
  if (trace.settled) return
  trace.settled = true
  clearTraceTimers(trace)
  if (openTrace === trace) {
    openTrace = null
  }
  const settledPerf = nowPerf()
  const endPerf = trace.inflightCount > 0 ? Math.max(trace.lastActivityPerf, settledPerf) : trace.lastActivityPerf
  const durationMs = round1(Math.max(0, endPerf - trace.startedAtPerf))
  const sample: ClientRouteTraceSample = {
    navId: trace.navId,
    route: trace.route,
    ...(trace.rawPath ? { rawPath: trace.rawPath } : {}),
    trigger: trace.trigger,
    startedAt: trace.startedAt,
    durationMs,
    fetchCount: trace.fetchCount,
    errorCount: trace.errorCount,
    ...(trace.fetches.length > 0 ? { fetches: trace.fetches.map((f) => ({ ...f })) } : {}),
  }

  lastSettledContext = {
    navId: trace.navId,
    route: trace.route,
    startedAtPerf: trace.startedAtPerf,
    settledAtPerf: settledPerf,
  }

  completedTraces = [sample, ...completedTraces.filter((item) => item.navId !== sample.navId)].slice(
    0,
    MAX_COMPLETED_ROUTE_TRACES,
  )
  pendingTraces = [...pendingTraces.filter((item) => item.navId !== sample.navId), sample].slice(
    -MAX_PENDING_ROUTE_TRACES,
  )

  notifySubscribers()
  notifyPendingSubscribers()
}

function openRouteTransition(params: {
  rawPath: string
  trigger: ClientRouteTrigger
  startPerfOverride?: number
  navIdOverride?: string
}): OpenRouteTraceState | null {
  const cleanRaw = sanitizeRawRoutePath(params.rawPath)
  if (isObservabilityRoutePath(cleanRaw)) {
    return null
  }
  if (openTrace && !openTrace.settled) {
    settleOpenTrace(openTrace)
  }

  const currentPerf = nowPerf()
  const startedAtPerf =
    typeof params.startPerfOverride === 'number' &&
    Number.isFinite(params.startPerfOverride) &&
    params.startPerfOverride >= 0 &&
    params.startPerfOverride <= currentPerf
      ? params.startPerfOverride
      : currentPerf
  const elapsedSinceStart = Math.max(0, currentPerf - startedAtPerf)
  const startedAt = Math.round(Date.now() - elapsedSinceStart)
  const navId = params.navIdOverride || generateTraceHex16()
  const route = normalizeClientRoute(cleanRaw)

  const trace: OpenRouteTraceState = {
    navId,
    route,
    rawPath: cleanRaw,
    trigger: params.trigger,
    startedAt,
    startedAtPerf,
    lastActivityPerf: currentPerf,
    inflightCount: 0,
    fetchCount: 0,
    errorCount: 0,
    fetches: [],
    frameReady: false,
    settled: false,
    quietTimer: null,
    maxCapTimer: null,
    frameFallbackTimer: null,
    rafId: null,
  }
  openTrace = trace

  const onFrameReady = () => {
    if (trace.settled || trace.frameReady) return
    trace.frameReady = true
    if (trace.frameFallbackTimer !== null) {
      clearTimeout(trace.frameFallbackTimer)
      trace.frameFallbackTimer = null
    }
    trace.rafId = null
    trace.lastActivityPerf = Math.max(trace.lastActivityPerf, nowPerf())
    scheduleQuietSettle(trace)
  }

  const isVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden'
  if (isVisible && typeof requestAnimationFrame === 'function') {
    trace.rafId = requestAnimationFrame(() => {
      onFrameReady()
    })
    trace.frameFallbackTimer = setTimeout(onFrameReady, 32)
    unrefTimer(trace.frameFallbackTimer)
  } else {
    queueMicrotask(onFrameReady)
  }

  trace.maxCapTimer = setTimeout(() => {
    trace.maxCapTimer = null
    settleOpenTrace(trace)
  }, ROUTE_SETTLE_MAX_MS)
  unrefTimer(trace.maxCapTimer)

  notifySubscribers()
  return trace
}

/**
 * 获取当前活跃（或最近已结算保留）的前端路由追踪上下文。
 * 当前若位于 `/observability` 或 `/diagnostics` 自观测路由，则不会覆盖已有业务上下文；若尚未开启追踪则返回 `null`。
 */
export function getCurrentRouteTraceContext(): { navId: string; route: string } | null {
  if (openTrace && !openTrace.settled) {
    return { navId: openTrace.navId, route: openTrace.route }
  }
  if (lastSettledContext) {
    return { navId: lastSettledContext.navId, route: lastSettledContext.route }
  }
  return null
}

/**
 * 显式开启一次用户交互动作链路（`trigger: 'action'`），返回新生成的 16 位 hex `navId`。
 */
export function startRouteActionTrace(_actionName: string, routeOverride?: string): string {
  const targetPath = routeOverride !== undefined ? routeOverride : currentWindowPathname()
  const trace = openRouteTransition({
    rawPath: targetPath,
    trigger: 'action',
  })
  return trace ? trace.navId : generateTraceHex16()
}

/**
 * 在 `apiFetch` 发起业务 API 请求前调用：
 * - 若已有未结算的路由追踪，递增其 `inflightCount` 并暂停安静结算计时器；
 * - 若上次路由已结算（且当前不在可观测性自视图上），立即懒创建一条 `'action'` 路由追踪承载本轮请求突发，
 *   绝不将已关闭路由的旧 `navId` 注入新请求的 `x-parent-trace-id`；
 * - 返回句柄供请求结束时写入瀑布或取消计数。
 */
export function notifyRouteFetchStart(): RouteFetchTrackHandle {
  const curWinPath = currentWindowPathname()
  const onObsView = isObservabilityRoutePath(curWinPath)

  if (!openTrace && (lastSettledContext || tracerStarted) && !onObsView) {
    openRouteTransition({
      rawPath: curWinPath,
      trigger: 'action',
    })
  }

  const attached = !onObsView && openTrace && !openTrace.settled ? openTrace : null
  if (attached) {
    attached.inflightCount += 1
    if (attached.quietTimer !== null) {
      clearTimeout(attached.quietTimer)
      attached.quietTimer = null
    }
  }

  const ctx = attached
    ? { navId: attached.navId, route: attached.route }
    : lastSettledContext
      ? { navId: '', route: onObsView ? normalizeClientRoute(curWinPath) : lastSettledContext.route }
      : null

  let finished = false

  return {
    ctx,
    finish(result) {
      if (finished) return
      finished = true
      if (!attached) return
      recordRouteFetchSample({
        navId: attached.navId,
        traceId: result.traceId,
        method: result.method,
        path: result.path,
        status: result.status,
        startPerf: result.startPerf,
        endPerf: result.endPerf,
        error: result.error,
      })
    },
    cancel() {
      if (finished) return
      finished = true
      if (!attached) return
      attached.inflightCount = Math.max(0, attached.inflightCount - 1)
      if (!attached.settled && openTrace === attached) {
        scheduleQuietSettle(attached)
      }
    },
  }
}

/**
 * 将单次子 API 请求记录到当前打开的路由追踪瀑布中（最多保留前 30 条子请求，总计数与错误计数精确累加）。
 */
export function recordRouteFetchSample(input: RecordRouteFetchInput): boolean {
  const target = openTrace
  if (!target || target.settled) return false
  if (input.navId && input.navId !== target.navId) return false

  const endPerf =
    typeof input.endPerf === 'number' && Number.isFinite(input.endPerf) ? input.endPerf : nowPerf()
  const startPerf =
    typeof input.startPerf === 'number' && Number.isFinite(input.startPerf)
      ? input.startPerf
      : endPerf - Math.max(0, Number(input.durationMs ?? 0))

  const startOffsetMs =
    typeof input.startOffsetMs === 'number' && Number.isFinite(input.startOffsetMs)
      ? round1(Math.max(0, input.startOffsetMs))
      : round1(Math.max(0, startPerf - target.startedAtPerf))

  const durationMs =
    typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
      ? round1(Math.max(0, input.durationMs))
      : round1(Math.max(0, endPerf - startPerf))

  const status =
    typeof input.status === 'number' && Number.isFinite(input.status) && input.status > 0
      ? Math.floor(input.status)
      : undefined
  const isError = Boolean(input.error) || (status !== undefined && status >= 400)

  target.fetchCount += 1
  if (isError) {
    target.errorCount += 1
  }
  if (target.fetches.length < MAX_FETCHES_PER_ROUTE_TRACE) {
    const cleanTraceId = typeof input.traceId === 'string' && input.traceId.trim() ? input.traceId.trim().slice(0, 64) : undefined
    const method = String(input.method || 'GET').trim().toUpperCase().slice(0, 16) || 'GET'
    const normalizedPath = normalizeClientRoute(input.path)
    target.fetches.push({
      ...(cleanTraceId ? { traceId: cleanTraceId } : {}),
      method,
      path: normalizedPath,
      ...(status !== undefined ? { status } : {}),
      startOffsetMs,
      durationMs,
      ...(isError ? { error: true } : {}),
    })
  }

  target.lastActivityPerf = Math.max(target.lastActivityPerf, endPerf)
  target.inflightCount = Math.max(0, target.inflightCount - 1)

  if (!target.settled && openTrace === target && target.inflightCount === 0) {
    scheduleQuietSettle(target)
  }
  notifySubscribers()
  return true
}

function resolveNextHistoryPathname(urlArg: string | URL | null | undefined): string {
  if (urlArg !== undefined && urlArg !== null && String(urlArg) !== '') {
    try {
      const base =
        typeof window !== 'undefined' && window.location?.href
          ? window.location.href
          : 'http://localhost/'
      return new URL(String(urlArg), base).pathname || '/'
    } catch {
      return extractRawPathname(String(urlArg))
    }
  }
  return currentWindowPathname()
}

/**
 * 幂等启动浏览器端路由导航追踪器（自动捕获首屏 initial、`history.pushState`、`history.replaceState` 与 `popstate`）。
 */
export function startRouteTracer(options?: { bootStartMs?: number }): () => void {
  if (tracerStarted && tracerCleanup) return tracerCleanup
  if (typeof window === 'undefined' || !window.history) {
    return stopRouteTracer
  }

  tracerStarted = true
  const initialPathname = extractRawPathname(currentWindowPathname())
  lastLocationPathname = initialPathname

  if (!isObservabilityRoutePath(initialPathname)) {
    const seeded = consumeSeededBootRouteContext()
    const useSeed = seeded && seeded.rawPath === initialPathname
    const trace = openRouteTransition({
      rawPath: initialPathname,
      trigger: 'initial',
      startPerfOverride: options?.bootStartMs ?? (useSeed ? seeded.startedAtPerf : undefined),
      navIdOverride: useSeed ? seeded.navId : undefined,
    })
    if (trace && useSeed) {
      trace.inflightCount += seeded.pendingCount + seeded.finishedFetches.length
      for (const f of seeded.finishedFetches) {
        recordRouteFetchSample(f)
      }
    }
  }

  const origPushState = window.history.pushState
  const origReplaceState = window.history.replaceState

  const handleHistoryTransition = (
    trigger: 'push' | 'replace',
    urlArg: string | URL | null | undefined,
  ) => {
    const nextPathname = extractRawPathname(currentWindowPathname() || resolveNextHistoryPathname(urlArg))
    if (nextPathname === lastLocationPathname) return
    lastLocationPathname = nextPathname
    if (isObservabilityRoutePath(nextPathname)) return
    openRouteTransition({
      rawPath: nextPathname,
      trigger,
    })
  }

  const wrappedPushState: History['pushState'] = function (this: History, data, unused, url) {
    const targetUrl = url
    const ret = origPushState.call(this, data, unused, url)
    handleHistoryTransition('push', targetUrl)
    return ret
  }

  const wrappedReplaceState: History['replaceState'] = function (this: History, data, unused, url) {
    const targetUrl = url
    const ret = origReplaceState.call(this, data, unused, url)
    handleHistoryTransition('replace', targetUrl)
    return ret
  }

  const onPopState = () => {
    const nextPathname = extractRawPathname(currentWindowPathname())
    if (nextPathname === lastLocationPathname) return
    lastLocationPathname = nextPathname
    if (isObservabilityRoutePath(nextPathname)) return
    openRouteTransition({
      rawPath: nextPathname,
      trigger: 'popstate',
    })
  }

  try {
    window.history.pushState = wrappedPushState
    window.history.replaceState = wrappedReplaceState
  } catch {
    /* ignore read-only history environments */
  }
  window.addEventListener('popstate', onPopState)

  const cleanup = () => {
    if (!tracerStarted) return
    tracerStarted = false
    tracerCleanup = null
    window.removeEventListener('popstate', onPopState)
    try {
      if (window.history.pushState === wrappedPushState) {
        window.history.pushState = origPushState
      }
      if (window.history.replaceState === wrappedReplaceState) {
        window.history.replaceState = origReplaceState
      }
    } catch {
      /* ignore */
    }
  }

  tracerCleanup = cleanup
  return cleanup
}

export function stopRouteTracer(): void {
  if (tracerCleanup) {
    tracerCleanup()
  } else {
    tracerStarted = false
  }
}

/**
 * 返回最新在前（newest-first）的前端路由追踪快照副本。
 * 默认包含当前尚未结算的活跃路由实时快照（传 `{ includeActive: false }` 可仅读取已结算项）。
 */
export function getRouteTracesSnapshot(options?: { includeActive?: boolean }): ClientRouteTraceSample[] {
  const includeActive = options?.includeActive ?? true
  const out: ClientRouteTraceSample[] = []
  if (includeActive && openTrace && !openTrace.settled) {
    out.push(snapshotFromOpenTrace(openTrace))
  }
  for (const item of completedTraces) {
    if (out.length >= MAX_COMPLETED_ROUTE_TRACES) break
    if (out.length > 0 && out[0]?.navId === item.navId) continue
    out.push(cloneSample(item))
  }
  return out
}

export function hasPendingRouteTraces(): boolean {
  return pendingTraces.length > 0
}

/**
 * 取出待通过 `/api/ops/rum` 上报的已结算路由追踪队列（默认最多 30 条，按时间顺序或批量消费）。
 */
export function drainPendingRouteTraces(maxCount = MAX_PENDING_ROUTE_TRACES): ClientRouteTraceSample[] {
  if (pendingTraces.length === 0) return []
  const limit = Number.isFinite(maxCount) && maxCount > 0 ? Math.floor(maxCount) : MAX_PENDING_ROUTE_TRACES
  const taken = pendingTraces.splice(0, limit)
  return taken.map(cloneSample)
}

/**
 * 当 `sendBeacon` / `fetch` 上报失败时，将未发出的路由追踪放回待上报队列尾部（受上限 30 条保护）。
 */
export function restorePendingRouteTraces(items: readonly ClientRouteTraceSample[]): void {
  if (!items || items.length === 0) return
  const existingIds = new Set(pendingTraces.map((t) => t.navId))
  const restored: ClientRouteTraceSample[] = []
  for (const item of items) {
    if (!existingIds.has(item.navId)) {
      existingIds.add(item.navId)
      restored.push(cloneSample(item))
    }
  }
  pendingTraces = [...restored, ...pendingTraces].slice(-MAX_PENDING_ROUTE_TRACES)
}

export function subscribeRouteTraces(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function subscribePendingRouteTraces(listener: () => void): () => void {
  pendingListeners.add(listener)
  return () => {
    pendingListeners.delete(listener)
  }
}

export function resetRouteTraces(): void {
  if (openTrace) {
    openTrace.settled = true
    clearTraceTimers(openTrace)
    openTrace = null
  }
  lastSettledContext = null
  lastLocationPathname = ''
  completedTraces = []
  pendingTraces = []
  resetObsBridgeSeed()
  notifySubscribers()
}

registerRouteTraceBridge({
  getCurrentContext: getCurrentRouteTraceContext,
  notifyFetchStart: notifyRouteFetchStart,
  recordBootFetchFinish(result) {
    recordRouteFetchSample(result)
  },
  cancelBootFetch(navId) {
    if (openTrace && !openTrace.settled && openTrace.navId === navId) {
      openTrace.inflightCount = Math.max(0, openTrace.inflightCount - 1)
      if (openTrace.inflightCount === 0) {
        scheduleQuietSettle(openTrace)
      }
    }
  },
})
