/**
 * 轻量前端路由导航与交互动作全链路追踪器（零外部依赖叶子模块）：
 * - 自动采集首屏冷启动（initial）、History pushState / replaceState、popstate 与显式交互动作（action）
 * - 生成 16 位小写十六进制 `navId`，维护当前活跃路由上下文供 `apiFetch`、`perf-rum` 与 `event-log` 关联
 * - 自动聚合导航期间并发子 `/api/*` 请求瀑布（bounded 30 条/导航），在安静窗口（250ms 0 in-flight）或上限（5000ms）自动结算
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
export const ROUTE_SETTLE_MAX_MS = 5_000
export const ROUTE_LAZY_ACTION_IDLE_MS = 5_000

const UUID_SEG_RE = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i
const NUMERIC_SEG_RE = /^\d+$/
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g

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

/**
 * 生成 16 位小写十六进制追踪 ID（优先使用 Web Crypto，降级使用无状态快速十六进制随机生成）。
 */
export function generateTraceHex16(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(8)
    cryptoObj.getRandomValues(bytes)
    let out = ''
    for (let i = 0; i < bytes.length; i += 1) {
      out += bytes[i]!.toString(16).padStart(2, '0')
    }
    return out
  }
  const hi = Math.floor(Math.random() * 0x1_0000_0000)
    .toString(16)
    .padStart(8, '0')
  const lo = Math.floor(Math.random() * 0x1_0000_0000)
    .toString(16)
    .padStart(8, '0')
  return `${hi}${lo}`.slice(0, 16).toLowerCase()
}

function extractRawPathname(raw: string | undefined): string {
  const input = String(raw ?? '').replace(CONTROL_CHARS_RE, '').trim()
  if (!input) return '/'
  let pathname = input
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(input)) {
    try {
      pathname = new URL(input).pathname || '/'
    } catch {
      pathname = input
    }
  }
  const withoutQueryHash = pathname.split('?')[0]?.split('#')[0]?.trim() || '/'
  const withLeadingSlash = withoutQueryHash.startsWith('/') ? withoutQueryHash : `/${withoutQueryHash}`
  const collapsedSlashes = withLeadingSlash.replace(/\/{2,}/g, '/')
  if (collapsedSlashes.length > 1 && collapsedSlashes.endsWith('/')) {
    return collapsedSlashes.replace(/\/+$/, '') || '/'
  }
  return collapsedSlashes || '/'
}

/**
 * 清理原始路由 pathname（剥离 `?query`、`#hash` 与控制字符，最长 160 字符）。
 */
export function sanitizeRawRoutePath(rawPath: string | undefined): string {
  const clean = extractRawPathname(rawPath)
  return clean.length > MAX_RAW_PATH_LEN ? clean.slice(0, MAX_RAW_PATH_LEN) : clean
}

/**
 * 归一化路由或 API 路径模式：剥离查询与哈希，将 UUID、纯数字段与 >24 字符的不透明 ID 折叠为 `:id`，最多 6 段 / 128 字符。
 */
export function normalizeClientRoute(rawPath: string | undefined): string {
  const clean = extractRawPathname(rawPath)
  if (!clean || clean === '/') return '/'
  const parts = clean.split('/').filter(Boolean).slice(0, MAX_ROUTE_SEGMENTS)
  if (parts.length === 0) return '/'
  const pattern =
    '/' +
    parts
      .map((seg) => (UUID_SEG_RE.test(seg) || NUMERIC_SEG_RE.test(seg) || seg.length > 24 ? ':id' : seg))
      .join('/')
  return pattern.length > MAX_ROUTE_PATTERN_LEN ? pattern.slice(0, MAX_ROUTE_PATTERN_LEN) : pattern
}

/**
 * 判断前端路由路径是否为可观测性/诊断面板自视图，防止切换到诊断 Tab 污染业务路由链路。
 */
export function isObservabilityRoutePath(rawPath: string | undefined): boolean {
  const clean = extractRawPathname(rawPath).toLowerCase()
  if (
    clean === '/observability' ||
    clean.startsWith('/observability/') ||
    clean.endsWith('/observability') ||
    clean === '/diagnostics' ||
    clean.startsWith('/diagnostics/') ||
    clean.endsWith('/diagnostics') ||
    clean === '/metrics' ||
    clean === '/api/ops' ||
    clean.startsWith('/api/ops/')
  ) {
    return true
  }
  return false
}

/**
 * 判断请求路径是否为可观测性/指标自采集接口（跳过 header 注入与链路录制，消除自观测回路噪声）。
 */
export function isObservabilitySelfApiPath(rawPath: string | undefined): boolean {
  const clean = extractRawPathname(rawPath).toLowerCase()
  return clean === '/metrics' || clean === '/api/ops' || clean.startsWith('/api/ops/')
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

function scheduleQuietSettle(trace: OpenRouteTraceState): void {
  if (trace.settled || openTrace !== trace) return
  if (!trace.frameReady || trace.inflightCount > 0) return
  if (trace.quietTimer !== null) {
    clearTimeout(trace.quietTimer)
    trace.quietTimer = null
  }
  trace.quietTimer = setTimeout(() => {
    trace.quietTimer = null
    if (!trace.settled && trace.inflightCount === 0) {
      settleOpenTrace(trace)
    }
  }, ROUTE_SETTLE_QUIET_MS)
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
  const navId = generateTraceHex16()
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
 * - 若上次路由已结算超过 5s（且当前不在可观测性自视图上），自动懒创建一条 `'action'` 路由追踪承载本轮请求突发；
 * - 返回句柄供请求结束时写入瀑布或取消计数。
 */
export function notifyRouteFetchStart(): RouteFetchTrackHandle {
  const curWinPath = currentWindowPathname()
  const onObsView = isObservabilityRoutePath(curWinPath)

  if (!openTrace && lastSettledContext && !onObsView) {
    const idleMs = nowPerf() - lastSettledContext.settledAtPerf
    if (idleMs > ROUTE_LAZY_ACTION_IDLE_MS) {
      openRouteTransition({
        rawPath: curWinPath,
        trigger: 'action',
      })
    }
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
    : !onObsView
      ? getCurrentRouteTraceContext()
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
    openRouteTransition({
      rawPath: initialPathname,
      trigger: 'initial',
      startPerfOverride: options?.bootStartMs,
    })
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
  notifySubscribers()
}
