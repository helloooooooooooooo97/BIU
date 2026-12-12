import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import pino, { type Logger as PinoLogger } from 'pino'
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client'
import type { ObservabilityPort } from '@biu/host-runtime/ports'

import { DEFAULT_LOCALE, type SupportedLocale } from './locale.ts'

export const REQUEST_ID_HEADER = 'x-request-id'
export const PARENT_TRACE_ID_HEADER = 'x-parent-trace-id'
export const CLIENT_ROUTE_HEADER = 'x-client-route'
export const TRACEPARENT_HEADER = 'traceparent'
export const RESPONSE_TRACE_ID_HEADER = 'X-Trace-Id'
export const MAX_REQUEST_ID_LENGTH = 64
export const MAX_CLIENT_ROUTE_LENGTH = 128
export const DEFAULT_MAX_METRIC_ROUTES = 256
export const OVERFLOW_ROUTE_KEY = '__other__'

const HTTP_DURATION_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]

export interface RequestContext {
  readonly requestId: string
  readonly method: string
  readonly path: string
  readonly startedAt: number
  readonly locale?: SupportedLocale
}

const requestContextStorage = new AsyncLocalStorage<RequestContext>()

export function generateRequestId(): string {
  return randomBytes(8).toString('hex')
}

export function sanitizeRequestId(raw: string | string[] | undefined): string | null {
  const first = Array.isArray(raw) ? raw[0] : raw
  if (typeof first !== 'string') return null
  const cleaned = first.trim().replace(/[^A-Za-z0-9._:-]/g, '').slice(0, MAX_REQUEST_ID_LENGTH)
  return cleaned.length > 0 ? cleaned : null
}

export function resolveRequestId(raw: string | string[] | undefined): string {
  return sanitizeRequestId(raw) ?? generateRequestId()
}

const W3C_TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i
const ALL_ZEROS_RE = /^0+$/

export function parseW3cTraceparent(raw: string | string[] | undefined): string | null {
  const first = Array.isArray(raw) ? raw[0] : raw
  if (typeof first !== 'string') return null
  const match = W3C_TRACEPARENT_RE.exec(first.trim())
  if (!match) return null
  const traceId = match[1]!.toLowerCase()
  const parentSpanId = match[2]!.toLowerCase()
  if (ALL_ZEROS_RE.test(traceId) || ALL_ZEROS_RE.test(parentSpanId)) return null
  return traceId
}

export function resolveParentTraceId(
  headers: Record<string, string | string[] | undefined> | undefined,
): string | undefined {
  if (!headers) return undefined
  const direct = sanitizeRequestId(headers[PARENT_TRACE_ID_HEADER])
  if (direct) return direct
  return parseW3cTraceparent(headers[TRACEPARENT_HEADER]) ?? undefined
}

export function sanitizeClientRoute(raw: string | string[] | undefined): string | undefined {
  const first = Array.isArray(raw) ? raw[0] : raw
  if (typeof first !== 'string') return undefined
  const stripped = first.slice(0, MAX_CLIENT_ROUTE_LENGTH * 3).split('?')[0]?.split('#')[0] ?? ''
  const cleaned = stripped.replace(/[\x00-\x20\x7f<>'"\\]/g, '').trim().slice(0, MAX_CLIENT_ROUTE_LENGTH)
  return cleaned.length > 0 ? cleaned : undefined
}

export function runWithRequestContext<T>(ctx: RequestContext, fn: () => T): T {
  return requestContextStorage.run(ctx, fn)
}

export function getRequestContext(): RequestContext | undefined {
  return requestContextStorage.getStore()
}

export function getCurrentRequestId(): string | undefined {
  return requestContextStorage.getStore()?.requestId
}

export function getCurrentRequestLocale(fallback: SupportedLocale = DEFAULT_LOCALE): SupportedLocale {
  return requestContextStorage.getStore()?.locale ?? fallback
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface StructuredLoggerOptions {
  minLevel?: LogLevel
  write?: (line: string) => void
  now?: () => Date
}

export interface StructuredLogger {
  debug(msg: string, fields?: Record<string, unknown>): void
  info(msg: string, fields?: Record<string, unknown>): void
  warn(msg: string, fields?: Record<string, unknown>): void
  error(msg: string | Error, fields?: Record<string, unknown>): void
  child(subScope: string): StructuredLogger
}

export function resolveLogLevel(): LogLevel {
  const raw = String(process.env.BIU_LOG_LEVEL ?? '').trim().toLowerCase()
  return raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error' ? raw : 'info'
}

/**
 * Create a structured JSON logger backed directly by `pino`,
 * automatically injecting `scope` and the active AsyncLocalStorage `requestId`.
 *
 * @deprecated Use Cordis `ctx.logger(scope)` instead; host logs are unified and exported via `attachHostLoggerExporter`.
 */
export function createStructuredLogger(scope: string, options?: StructuredLoggerOptions): StructuredLogger {
  const now = options?.now ?? (() => new Date())
  const stream = options?.write
    ? { write: (chunk: string) => options.write!(chunk.endsWith('\n') ? chunk.slice(0, -1) : chunk) }
    : undefined

  const root = pino(
    {
      base: null,
      level: options?.minLevel ?? resolveLogLevel(),
      timestamp: () => `,"ts":${JSON.stringify(now().toISOString())}`,
      formatters: { level: (label) => ({ level: label }) },
      serializers: { err: pino.stdSerializers.err, error: pino.stdSerializers.err },
      mixin: () => {
        const requestId = getCurrentRequestId()
        return requestId ? { requestId } : {}
      },
    },
    stream,
  )

  const wrap = (currentScope: string, instance: PinoLogger): StructuredLogger => ({
    debug: (msg, fields) => (fields ? instance.debug(fields, msg) : instance.debug(msg)),
    info: (msg, fields) => (fields ? instance.info(fields, msg) : instance.info(msg)),
    warn: (msg, fields) => (fields ? instance.warn(fields, msg) : instance.warn(msg)),
    error: (msg, fields) =>
      msg instanceof Error
        ? instance.error({ err: msg, ...fields }, msg.message || msg.name)
        : fields
          ? instance.error(fields, msg)
          : instance.error(msg),
    child: (subScope) => {
      const next = `${currentScope}:${subScope}`
      return wrap(next, root.child({ scope: next }))
    },
  })

  return wrap(scope, root.child({ scope }))
}

const UUID_SEG_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NUMERIC_SEG_RE = /^\d+$/
const HEX_TOKEN_RE = /^[0-9a-f]{8,}$/i
const OPAQUE_ID_RE = /^[A-Za-z0-9_-]{16,}$/

export function normalizeRoutePath(pathname: string, matchedPattern?: string): string {
  if (matchedPattern) return matchedPattern
  if (!pathname || pathname === '/') return '/'
  if (pathname.startsWith('/assets/')) return '/assets/:file'
  const rawSegments = pathname.split('/').filter(Boolean)
  if (rawSegments.length === 0) return '/'
  const normalized: string[] = []
  for (let i = 0; i < Math.min(rawSegments.length, 6); i++) {
    const seg = rawSegments[i]!
    if (
      UUID_SEG_RE.test(seg) ||
      NUMERIC_SEG_RE.test(seg) ||
      (HEX_TOKEN_RE.test(seg) && /\d/.test(seg)) ||
      (OPAQUE_ID_RE.test(seg) && /\d/.test(seg))
    ) {
      normalized.push(':id')
    } else if (seg.length > 32) {
      normalized.push(':param')
    } else {
      normalized.push(seg)
    }
  }
  if (rawSegments.length > 6) normalized.push('*')
  return '/' + normalized.join('/')
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false
  const n = address.trim().toLowerCase()
  return n === '127.0.0.1' || n === '::1' || n === '::ffff:127.0.0.1' || n.startsWith('127.') || n.startsWith('::ffff:127.')
}

export function isMetricsRequestLoopback(req: {
  socket?: { remoteAddress?: string }
  headers?: Record<string, string | string[] | undefined>
}): boolean {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false
  const xff = req.headers?.['x-forwarded-for']
  const firstForwarded = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim()
  return !firstForwarded || isLoopbackAddress(firstForwarded)
}

export function timingSafeTokenEqual(a: string, b: string): boolean {
  if (!a || !b) return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB)
}

export interface WsStatsSnapshot {
  activeConnections: number
  customConnections?: number
  workspaces?: number
  accounts?: number
}

export interface RouteMetricsSnapshot {
  method: string
  route: string
  count: number
  errors4xx: number
  errors5xx: number
  avgMs: number
}

export interface HostMetricsSnapshot {
  timestamp: string
  uptimeSeconds: number
  memoryBytes: { rss: number; heapUsed: number; heapTotal: number; external: number }
  ws: WsStatsSnapshot
  http: {
    totalRequests: number
    errors4xx: number
    errors5xx: number
    inFlight: number
    trackedRoutes: number
    maxRoutes: number
    routes: RouteMetricsSnapshot[]
  }
}

export interface HostMetricsOptions {
  maxRoutes?: number
  collectDefaultMetrics?: boolean
  getWsStats?: () => WsStatsSnapshot
}

function roundMs(value: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.round(value * 1000) / 1000 : 0
}

/**
 * HTTP/WS host metrics registry backed directly by an isolated `prom-client` `Registry`.
 * When `ObservabilityService` is mounted, delegates snapshots & Prometheus scrapes to it.
 */
export class HostMetricsRegistry {
  readonly promRegistry = new Registry()
  private readonly maxRoutes: number
  private readonly trackedRoutes = new Set<string>()
  private inFlight = 0
  private wsStatsProvider?: () => WsStatsSnapshot
  private delegatedObs: ObservabilityPort | null = null

  private readonly httpRequests: Counter<'method' | 'route'>
  private readonly httpErrors: Counter<'method' | 'route' | 'class'>
  private readonly httpDuration: Histogram<'method' | 'route'>
  private readonly httpInFlight: Gauge<string>

  constructor(options: HostMetricsOptions = {}) {
    this.maxRoutes = Math.max(1, options.maxRoutes ?? DEFAULT_MAX_METRIC_ROUTES)
    this.wsStatsProvider = options.getWsStats

    const registers = [this.promRegistry]
    if (options.collectDefaultMetrics) {
      collectDefaultMetrics({ register: this.promRegistry })
    }

    const readWs = () => this.readWsStats()
    new Gauge({
      name: 'biu_ws_connections_active',
      help: 'Current active WebSocket connections.',
      registers,
      collect() {
        this.set(readWs().activeConnections)
      },
    })
    this.httpInFlight = new Gauge({
      name: 'biu_http_requests_in_flight',
      help: 'Current in-flight HTTP requests.',
      registers,
    })
    this.httpRequests = new Counter({
      name: 'biu_http_requests_total',
      help: 'Total HTTP requests by method and normalized route.',
      labelNames: ['method', 'route'],
      registers,
    })
    this.httpErrors = new Counter({
      name: 'biu_http_request_errors_total',
      help: 'Total HTTP 4xx and 5xx responses by route.',
      labelNames: ['method', 'route', 'class'],
      registers,
    })
    this.httpDuration = new Histogram({
      name: 'biu_http_request_duration_ms',
      help: 'HTTP request duration in milliseconds.',
      buckets: HTTP_DURATION_BUCKETS_MS,
      labelNames: ['method', 'route'],
      registers,
    })
  }

  getPromRegistry(): Registry {
    return this.promRegistry
  }

  attachObservability(obs: ObservabilityPort | undefined): void {
    this.delegatedObs = obs ?? null
  }

  isDelegated(): boolean {
    return this.delegatedObs !== null
  }

  setWsStatsProvider(provider: (() => WsStatsSnapshot) | undefined): void {
    this.wsStatsProvider = provider
  }

  onRequestStart(): void {
    this.inFlight += 1
    this.httpInFlight.set(this.inFlight)
  }

  onRequestEnd(): void {
    if (this.inFlight > 0) this.inFlight -= 1
    this.httpInFlight.set(this.inFlight)
  }

  recordHttpRequest(input: { method: string; route: string; statusCode: number; durationMs: number }): void {
    const method = input.method.toUpperCase()
    let route = input.route || '/'
    const key = `${method} ${route}`
    if (!this.trackedRoutes.has(key)) {
      if (this.trackedRoutes.size >= this.maxRoutes) route = OVERFLOW_ROUTE_KEY
      else this.trackedRoutes.add(key)
    }
    const durationMs = Number.isFinite(input.durationMs) && input.durationMs >= 0 ? input.durationMs : 0

    this.httpRequests.inc({ method, route })
    if (input.statusCode >= 500) this.httpErrors.inc({ method, route, class: '5xx' })
    else if (input.statusCode >= 400) this.httpErrors.inc({ method, route, class: '4xx' })
    this.httpDuration.observe({ method, route }, durationMs)
  }

  private readWsStats(): WsStatsSnapshot {
    if (!this.wsStatsProvider) return { activeConnections: 0 }
    try {
      const s = this.wsStatsProvider()
      return {
        activeConnections: Math.max(0, Number(s?.activeConnections) || 0),
        ...(s?.customConnections !== undefined ? { customConnections: Math.max(0, Number(s.customConnections) || 0) } : {}),
        ...(s?.workspaces !== undefined ? { workspaces: Math.max(0, Number(s.workspaces) || 0) } : {}),
        ...(s?.accounts !== undefined ? { accounts: Math.max(0, Number(s.accounts) || 0) } : {}),
      }
    } catch {
      return { activeConnections: 0 }
    }
  }

  async snapshot(): Promise<HostMetricsSnapshot> {
    const mem = process.memoryUsage()
    const memoryBytes = { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal, external: mem.external }

    if (this.delegatedObs) {
      const diag = this.delegatedObs.getDiagnostics('15m')
      const routes: RouteMetricsSnapshot[] = diag.http.routes.map((r) => ({
        method: r.method,
        route: r.pattern,
        count: r.count,
        errors4xx: r.errors4xx ?? r.errors,
        errors5xx: r.errors5xx ?? 0,
        avgMs: r.p50Ms,
      }))
      return {
        timestamp: new Date(diag.ts).toISOString(),
        uptimeSeconds: roundMs(process.uptime()),
        memoryBytes,
        ws: this.readWsStats(),
        http: {
          totalRequests: diag.http.totalRequests,
          errors4xx: diag.http.error4xx,
          errors5xx: diag.http.error5xx,
          inFlight: diag.http.inFlight,
          trackedRoutes: routes.length,
          maxRoutes: this.maxRoutes,
          routes,
        },
      }
    }

    const [reqData, errData, durData] = await Promise.all([
      this.httpRequests.get(),
      this.httpErrors.get(),
      this.httpDuration.get(),
    ])
    const byRoute = new Map<string, RouteMetricsSnapshot>()
    let totalRequests = 0
    let errors4xx = 0
    let errors5xx = 0

    for (const item of reqData.values) {
      const method = String(item.labels.method ?? '')
      const route = String(item.labels.route ?? '')
      const count = item.value
      totalRequests += count
      byRoute.set(`${method} ${route}`, { method, route, count, errors4xx: 0, errors5xx: 0, avgMs: 0 })
    }
    for (const item of errData.values) {
      const entry = byRoute.get(`${String(item.labels.method ?? '')} ${String(item.labels.route ?? '')}`)
      if (item.labels.class === '4xx') {
        errors4xx += item.value
        if (entry) entry.errors4xx += item.value
      } else if (item.labels.class === '5xx') {
        errors5xx += item.value
        if (entry) entry.errors5xx += item.value
      }
    }
    for (const item of durData.values) {
      if (item.metricName !== 'biu_http_request_duration_ms_sum') continue
      const entry = byRoute.get(`${String(item.labels.method ?? '')} ${String(item.labels.route ?? '')}`)
      if (entry && entry.count > 0) entry.avgMs = roundMs(item.value / entry.count)
    }

    const routes = [...byRoute.values()].sort(
      (a, b) => b.count - a.count || a.route.localeCompare(b.route) || a.method.localeCompare(b.method),
    )

    return {
      timestamp: new Date().toISOString(),
      uptimeSeconds: roundMs(process.uptime()),
      memoryBytes,
      ws: this.readWsStats(),
      http: {
        totalRequests,
        errors4xx,
        errors5xx,
        inFlight: this.inFlight,
        trackedRoutes: routes.length,
        maxRoutes: this.maxRoutes,
        routes,
      },
    }
  }

  async formatPrometheus(): Promise<string> {
    if (this.delegatedObs) return await this.delegatedObs.renderPrometheusMetrics()
    return await this.promRegistry.metrics()
  }

  reset(): void {
    this.trackedRoutes.clear()
    this.inFlight = 0
    this.promRegistry.resetMetrics()
  }

  dispose(): void {
    // No timers or monitors to dispose; prom-client metrics are garbage-collected with the registry.
  }
}
