import { bridgeGetCurrentRouteTraceContext } from './obs-bridge.ts'

export type ClientLogLevel = 'info' | 'warn' | 'error'

export type ClientLogEntry = {
  ts: number
  level: ClientLogLevel
  scope: string
  message: string
}

export type ClientErrorLevel = 'warn' | 'error'

export interface ClientErrorReportInput {
  level?: ClientErrorLevel
  source: string
  message: string
  stack?: string
  route?: string
  traceId?: string
  navId?: string
}

export interface ClientErrorReport {
  ts: number
  level: ClientErrorLevel
  source: string
  message: string
  stack?: string
  route?: string
  traceId?: string
  navId?: string
}

const MAX = 200
const CLIENT_ERRORS_ENDPOINT = '/api/ops/client-errors'
const FLUSH_DEBOUNCE_MS = 1_500
const RATE_LIMIT_WINDOW_MS = 60_000
const MAX_REPORTS_PER_MINUTE = 20
const DEDUP_WINDOW_MS = 10_000
const MAX_PENDING_ERRORS = 50
const MAX_DEDUP_KEYS = 200
const MAX_SOURCE_LEN = 120
const MAX_MESSAGE_LEN = 2_000
const MAX_STACK_LEN = 4_000
const MAX_ROUTE_LEN = 256
const MAX_TRACE_ID_LEN = 128

let entries: ClientLogEntry[] = []
let pendingErrors: ClientErrorReport[] = []
let reportTimestamps: number[] = []
const recentErrorKeys = new Map<string, number>()
let flushTimer: ReturnType<typeof setTimeout> | null = null
let globalReporterCleanup: (() => void) | null = null

function currentRoute(): string | undefined {
  if (typeof window !== 'undefined' && window.location && typeof window.location.pathname === 'string') {
    return (window.location.pathname || '/').slice(0, MAX_ROUTE_LEN)
  }
  return bridgeGetCurrentRouteTraceContext()?.route?.slice(0, MAX_ROUTE_LEN)
}

function extractErrorTraceField(detail: unknown, key: 'traceId' | 'navId'): string | undefined {
  if (!detail || typeof detail !== 'object') return undefined
  const raw = (detail as Record<string, unknown>)[key]
  return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, MAX_TRACE_ID_LEN) : undefined
}

function isSelfClientError(source: string, message: string, stack?: string): boolean {
  return (
    source.includes(CLIENT_ERRORS_ENDPOINT) ||
    message.includes(CLIENT_ERRORS_ENDPOINT) ||
    (stack !== undefined && stack.includes(CLIENT_ERRORS_ENDPOINT))
  )
}

function scheduleClientErrorFlush(): void {
  if (flushTimer !== null || pendingErrors.length === 0) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    flushClientErrors()
  }, FLUSH_DEBOUNCE_MS)
  if (flushTimer && typeof flushTimer === 'object' && 'unref' in flushTimer && typeof flushTimer.unref === 'function') {
    flushTimer.unref()
  }
}

export function clientLogSnapshot() {
  return entries
}

export function resetClientLogs() {
  entries = []
  pendingErrors = []
  reportTimestamps = []
  recentErrorKeys.clear()
  if (flushTimer !== null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
}

export function clientLogErrorText(error: unknown) {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

/**
 * 将客户端错误写入限流/去重缓冲队列，经 debounce 或页面离开时批量上报至 `/api/ops/client-errors`。
 * 返回 `true` 表示已入队，返回 `false` 表示因空消息、自上报回路、去重或限流而被跳过。
 */
export function reportClientError(input: ClientErrorReportInput): boolean {
  const level: ClientErrorLevel = input.level === 'warn' ? 'warn' : 'error'
  const source = String(input.source ?? '').trim().slice(0, MAX_SOURCE_LEN) || 'unknown'
  const message = String(input.message ?? '').trim().slice(0, MAX_MESSAGE_LEN)
  if (!message) return false
  const stack =
    typeof input.stack === 'string' && input.stack.trim()
      ? input.stack.trim().slice(0, MAX_STACK_LEN)
      : undefined
  if (isSelfClientError(source, message, stack)) return false

  const ctx = bridgeGetCurrentRouteTraceContext()
  const routeRaw = typeof input.route === 'string' ? input.route.trim() : currentRoute()
  const route = routeRaw ? routeRaw.slice(0, MAX_ROUTE_LEN) : undefined
  const traceId =
    typeof input.traceId === 'string' && input.traceId.trim()
      ? input.traceId.trim().slice(0, MAX_TRACE_ID_LEN)
      : undefined
  const navIdRaw =
    typeof input.navId === 'string' && input.navId.trim()
      ? input.navId.trim()
      : ctx?.navId
  const navId = navIdRaw ? navIdRaw.slice(0, MAX_TRACE_ID_LEN) : undefined

  const now = Date.now()
  const dedupKey = `${level}|${source}|${message}|${route ?? ''}`
  const prevTs = recentErrorKeys.get(dedupKey)
  if (prevTs !== undefined && now - prevTs < DEDUP_WINDOW_MS) {
    return false
  }
  if (recentErrorKeys.size >= MAX_DEDUP_KEYS) {
    for (const [key, ts] of recentErrorKeys) {
      if (now - ts >= DEDUP_WINDOW_MS) recentErrorKeys.delete(key)
    }
    if (recentErrorKeys.size >= MAX_DEDUP_KEYS) {
      const oldest = recentErrorKeys.entries().next()
      if (!oldest.done) recentErrorKeys.delete(oldest.value[0])
    }
  }

  // Sliding 60s window rate limit (max 20 reports/minute)
  const cutoff = now - RATE_LIMIT_WINDOW_MS
  if (reportTimestamps.length > 0) {
    reportTimestamps = reportTimestamps.filter((ts) => ts > cutoff)
  }
  if (reportTimestamps.length >= MAX_REPORTS_PER_MINUTE) {
    return false
  }

  recentErrorKeys.set(dedupKey, now)
  reportTimestamps.push(now)

  const record: ClientErrorReport = {
    ts: now,
    level,
    source,
    message,
    ...(stack ? { stack } : {}),
    ...(route ? { route } : {}),
    ...(traceId ? { traceId } : {}),
    ...(navId ? { navId } : {}),
  }
  pendingErrors.push(record)
  if (pendingErrors.length > MAX_PENDING_ERRORS) {
    pendingErrors.shift()
  }
  scheduleClientErrorFlush()
  return true
}

/** 立即将缓冲中的客户端错误批量上报至 `/api/ops/client-errors`。 */
export function flushClientErrors(): boolean {
  if (flushTimer !== null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  if (pendingErrors.length === 0) return false

  const hasBeacon = typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function'
  const hasBrowserFetch = typeof window !== 'undefined' && typeof fetch === 'function'
  if (!hasBeacon && !hasBrowserFetch) return false

  const batch = pendingErrors.splice(0, pendingErrors.length)
  const serialized = JSON.stringify({ errors: batch })

  if (hasBeacon) {
    try {
      const body =
        typeof Blob === 'function'
          ? new Blob([serialized], { type: 'application/json' })
          : serialized
      if (navigator.sendBeacon(CLIENT_ERRORS_ENDPOINT, body)) {
        return true
      }
    } catch {
      // fall through to fetch fallback
    }
  }

  if (hasBrowserFetch) {
    try {
      void fetch(CLIENT_ERRORS_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: serialized,
        keepalive: true,
      }).catch(() => undefined)
      return true
    } catch {
      // ignore transport errors
    }
  }

  // Restore batch if no transport accepted it
  pendingErrors = [...batch, ...pendingErrors].slice(-MAX_PENDING_ERRORS)
  return false
}

/**
 * 幂等挂载全局未捕获错误与未处理 Promise 拒绝监听器，并在 pagehide/visibilitychange(hidden) 时即时刷出缓冲队列。
 */
export function installGlobalClientErrorReporter(): () => void {
  if (globalReporterCleanup) return globalReporterCleanup
  if (typeof window === 'undefined') {
    return () => {}
  }

  const onError = (event: ErrorEvent) => {
    const err = event.error
    const msg =
      (err instanceof Error && err.message) ||
      (typeof event.message === 'string' && event.message) ||
      ''
    if (!msg && !err) return
    const stack =
      (err instanceof Error && err.stack) ||
      (event.filename ? `${event.filename}:${event.lineno ?? 0}:${event.colno ?? 0}` : undefined)
    const traceId = extractErrorTraceField(err, 'traceId')
    const navId = extractErrorTraceField(err, 'navId')
    reportClientError({
      level: 'error',
      source: 'window.error',
      message: msg || clientLogErrorText(err),
      ...(stack ? { stack } : {}),
      ...(traceId ? { traceId } : {}),
      ...(navId ? { navId } : {}),
    })
  }

  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    const reason = (event as { reason?: unknown }).reason
    const message = clientLogErrorText(reason)
    const stack = reason instanceof Error ? reason.stack : undefined
    const traceId = extractErrorTraceField(reason, 'traceId')
    const navId = extractErrorTraceField(reason, 'navId')
    reportClientError({
      level: 'error',
      source: 'unhandledrejection',
      message,
      ...(stack ? { stack } : {}),
      ...(traceId ? { traceId } : {}),
      ...(navId ? { navId } : {}),
    })
  }

  const onPageHide = () => {
    flushClientErrors()
  }

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      flushClientErrors()
    }
  }

  window.addEventListener('error', onError)
  window.addEventListener('unhandledrejection', onUnhandledRejection)
  window.addEventListener('pagehide', onPageHide)
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }

  const cleanup = () => {
    if (globalReporterCleanup !== cleanup) return
    window.removeEventListener('error', onError)
    window.removeEventListener('unhandledrejection', onUnhandledRejection)
    window.removeEventListener('pagehide', onPageHide)
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    globalReporterCleanup = null
  }
  globalReporterCleanup = cleanup
  return cleanup
}

/** 浏览器侧诊断。设置 → 事件能回看，控制台同时打出原因，不再只剩一个状态码。 */
export function clientLog(level: ClientLogLevel, scope: string, message: string, detail?: unknown) {
  const entry: ClientLogEntry = { ts: Date.now(), level, scope, message }
  entries = [entry, ...entries].slice(0, MAX)
  const line = `[biu:${scope}] ${message}`
  const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.info
  if (detail !== undefined) sink(line, detail)
  else sink(line)
  if (level === 'error') {
    const stack = detail instanceof Error ? detail.stack : undefined
    const traceId = extractErrorTraceField(detail, 'traceId')
    const navId = extractErrorTraceField(detail, 'navId')
    reportClientError({
      level: 'error',
      source: scope ? `client-log:${scope}` : 'client-log',
      message,
      ...(stack ? { stack } : {}),
      ...(traceId ? { traceId } : {}),
      ...(navId ? { navId } : {}),
    })
  }
}
