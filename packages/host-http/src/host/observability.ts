import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks'
import pino, { type Logger as PinoLogger } from 'pino'
import { Counter, Gauge, Registry } from 'prom-client'
import type { ObservabilityPort } from '@biu/host-plugin-loader/ports'

export const REQUEST_ID_HEADER = 'x-request-id'
export const MAX_REQUEST_ID_LENGTH = 64
export const DEFAULT_MAX_METRIC_ROUTES = 256
export const DEFAULT_RESERVOIR_SIZE = 1024
export const OVERFLOW_ROUTE_KEY = '__other__'

export interface RequestContext {
  readonly requestId: string
  readonly method: string
  readonly path: string
  readonly startedAt: number
}

const requestContextStorage = new AsyncLocalStorage<RequestContext>()

/** Generate a compact, URL- and log-safe 16-char hex request ID. */
export function generateRequestId(): string {
  return randomBytes(8).toString('hex')
}

/**
 * Sanitize an incoming `x-request-id` header value.
 * Strips disallowed characters, enforces a 64-char maximum, and returns `null` if nothing valid remains.
 */
export function sanitizeRequestId(raw: string | string[] | undefined): string | null {
  const first = Array.isArray(raw) ? raw[0] : raw
  if (typeof first !== 'string') return null
  const trimmed = first.trim()
  if (!trimmed) return null
  const cleaned = trimmed.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, MAX_REQUEST_ID_LENGTH)
  return cleaned.length > 0 ? cleaned : null
}

/** Resolve an incoming `x-request-id` header or generate a fresh request ID. */
export function resolveRequestId(raw: string | string[] | undefined): string {
  return sanitizeRequestId(raw) ?? generateRequestId()
}

/** Run `fn` inside an AsyncLocalStorage request context. */
export function runWithRequestContext<T>(ctx: RequestContext, fn: () => T): T {
  return requestContextStorage.run(ctx, fn)
}

/** Read the active request context, if currently executing inside a request. */
export function getRequestContext(): RequestContext | undefined {
  return requestContextStorage.getStore()
}

/** Read the active request ID, if currently executing inside a request. */
export function getCurrentRequestId(): string | undefined {
  return requestContextStorage.getStore()?.requestId
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export type LogFormat = 'json' | 'pretty'

const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}

export interface StructuredLogEntry {
  ts: string
  level: LogLevel
  scope: string
  msg: string
  requestId?: string
  [key: string]: unknown
}

export interface StructuredLoggerOptions {
  format?: LogFormat
  minLevel?: LogLevel
  write?: (line: string, level: LogLevel) => void
  now?: () => Date
}

export interface StructuredLogger {
  debug(msg: string, fields?: Record<string, unknown>): void
  info(msg: string, fields?: Record<string, unknown>): void
  warn(msg: string, fields?: Record<string, unknown>): void
  error(msg: string | Error, fields?: Record<string, unknown>): void
  child(subScope: string): StructuredLogger
}

/** Resolve log format from env (`BIU_LOG_FORMAT=json|pretty` or `NODE_ENV=production`). */
export function resolveLogFormat(): LogFormat {
  const explicit = String(process.env.BIU_LOG_FORMAT ?? '')
    .trim()
    .toLowerCase()
  if (explicit === 'json') return 'json'
  if (explicit === 'pretty' || explicit === 'text' || explicit === 'dev') return 'pretty'
  return process.env.NODE_ENV === 'production' ? 'json' : 'pretty'
}

/** Resolve minimum log level from `BIU_LOG_LEVEL` (default: `info`). */
export function resolveLogLevel(): LogLevel {
  const raw = String(process.env.BIU_LOG_LEVEL ?? '')
    .trim()
    .toLowerCase()
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') return raw
  return 'info'
}

function serializePinoError(value: unknown): unknown {
  if (!(value instanceof Error)) return value
  const serialized = pino.stdSerializers.err(value)
  return {
    ...serialized,
    name: value.name,
    message: value.message,
    ...(value.stack ? { stack: value.stack } : {}),
    ...('code' in value && (value as { code?: unknown }).code !== undefined
      ? { code: (value as { code?: unknown }).code }
      : {}),
  }
}

function serializePrettyValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value !== 'object') return value
  if (value instanceof Error) return serializePinoError(value)
  if (value instanceof Date) return value.toISOString()
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => serializePrettyValue(item, seen))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue
    out[k] = serializePrettyValue(v, seen)
  }
  return out
}

function formatPrettyValue(value: unknown): string {
  if (typeof value === 'string') {
    return /[\s="]/.test(value) ? JSON.stringify(value) : value
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(serializePrettyValue(value, new WeakSet<object>()))
  } catch {
    return String(value)
  }
}

function defaultLogWriter(line: string, level: LogLevel): void {
  const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout
  stream.write(`${line}\n`)
}

/**
 * Create a lightweight structured logger bound to `scope`, backed by `pino` for JSON emission.
 * Automatically enriches entries with `ts`, `level`, `scope`, and the active `requestId` from AsyncLocalStorage.
 */
export function createStructuredLogger(scope: string, options?: StructuredLoggerOptions): StructuredLogger {
  const write = options?.write ?? defaultLogWriter
  const now = options?.now ?? (() => new Date())
  let activeLevel: LogLevel = 'info'

  const pinoLogger: PinoLogger = pino(
    {
      base: null,
      level: 'debug',
      timestamp: () => `,"ts":${JSON.stringify(now().toISOString())}`,
      formatters: {
        level: (label) => ({ level: label }),
      },
      serializers: {
        error: serializePinoError,
        err: serializePinoError,
      },
    },
    {
      write(chunk: string) {
        const line = chunk.endsWith('\n') ? chunk.slice(0, -1) : chunk
        write(line, activeLevel)
      },
    },
  )

  const emit = (level: LogLevel, msgOrErr: string | Error, fields?: Record<string, unknown>) => {
    const minLevel = options?.minLevel ?? resolveLogLevel()
    if (LOG_LEVEL_WEIGHT[level] < LOG_LEVEL_WEIGHT[minLevel]) return

    const requestId = getCurrentRequestId()
    const format = options?.format ?? resolveLogFormat()

    let msg: string
    const mergedFields: Record<string, unknown> = {}
    if (fields) {
      for (const [k, v] of Object.entries(fields)) {
        if (v !== undefined) mergedFields[k] = v
      }
    }
    if (msgOrErr instanceof Error) {
      msg = msgOrErr.message || msgOrErr.name
      if (mergedFields.err === undefined && mergedFields.error === undefined) {
        mergedFields.error = msgOrErr
      }
    } else {
      msg = msgOrErr
    }

    if (format === 'json') {
      const payload: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(mergedFields)) {
        if (k === 'ts' || k === 'level' || k === 'scope' || k === 'msg' || k === 'requestId') continue
        payload[k] = v
      }
      payload.scope = scope
      if (requestId) payload.requestId = requestId
      activeLevel = level
      pinoLogger[level](payload, msg)
      return
    }

    const ts = now().toISOString()
    const reqTag = requestId ? ` [req=${requestId}]` : ''
    const extraParts: string[] = []
    for (const [k, v] of Object.entries(mergedFields)) {
      if (k === 'ts' || k === 'level' || k === 'scope' || k === 'msg' || k === 'requestId') continue
      extraParts.push(`${k}=${formatPrettyValue(v)}`)
    }
    const suffix = extraParts.length > 0 ? ` ${extraParts.join(' ')}` : ''
    write(`${ts} [${level.toUpperCase()}] [${scope}]${reqTag} ${msg}${suffix}`, level)
  }

  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
    child: (subScope: string) => createStructuredLogger(`${scope}:${subScope}`, options),
  }
}

const UUID_SEG_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NUMERIC_SEG_RE = /^\d+$/
const HEX_TOKEN_RE = /^[0-9a-f]{8,}$/i
const OPAQUE_ID_RE = /^[A-Za-z0-9_-]{16,}$/

/**
 * Normalize a request pathname into a low-cardinality route key for metrics.
 * Uses the matched router pattern whenever available; otherwise collapses dynamic IDs/assets.
 */
export function normalizeRoutePath(pathname: string, matchedPattern?: string): string {
  if (matchedPattern) return matchedPattern
  if (!pathname || pathname === '/') return '/'
  if (pathname.startsWith('/assets/')) return '/assets/:file'
  const rawSegments = pathname.split('/').filter(Boolean)
  if (rawSegments.length === 0) return '/'
  const normalized: string[] = []
  const maxSegments = 6
  for (let i = 0; i < Math.min(rawSegments.length, maxSegments); i++) {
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
  if (rawSegments.length > maxSegments) {
    normalized.push('*')
  }
  return '/' + normalized.join('/')
}

/** Check whether a remote socket address is loopback (IPv4 or IPv6). */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false
  const normalized = address.trim().toLowerCase()
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1' ||
    normalized.startsWith('127.') ||
    normalized.startsWith('::ffff:127.')
  )
}

/**
 * Check whether an incoming HTTP request originates directly from loopback (not forwarded from a remote client).
 */
export function isMetricsRequestLoopback(req: {
  socket?: { remoteAddress?: string }
  headers?: Record<string, string | string[] | undefined>
}): boolean {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false
  const xff = req.headers?.['x-forwarded-for']
  const firstForwarded = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim()
  if (firstForwarded && !isLoopbackAddress(firstForwarded)) return false
  return true
}

/** Constant-time string comparison for bearer/metrics secrets. */
export function timingSafeTokenEqual(a: string, b: string): boolean {
  if (!a || !b) return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export interface WsStatsSnapshot {
  activeConnections: number
  customConnections?: number
  workspaces?: number
  accounts?: number
}

export interface LatencyPercentiles {
  p50: number
  p95: number
  p99: number
  avg: number
  max: number
}

export interface RouteMetricsSnapshot {
  method: string
  route: string
  count: number
  status2xx: number
  status3xx: number
  errors4xx: number
  errors5xx: number
  latencyMs: LatencyPercentiles
}

export interface EventLoopDelaySnapshot {
  enabled: boolean
  min: number
  mean: number
  max: number
  p50: number
  p95: number
  p99: number
}

export interface HostMetricsSnapshot {
  timestamp: string
  uptimeSeconds: number
  memoryBytes: {
    rss: number
    heapUsed: number
    heapTotal: number
    external: number
  }
  eventLoopDelayMs: EventLoopDelaySnapshot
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
  reservoirSize?: number
  eventLoopResolutionMs?: number
  enableEventLoopMonitor?: boolean
  getWsStats?: () => WsStatsSnapshot
}

function roundMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0
  return Math.round(value * 1000) / 1000
}

function nsToMs(ns: number): number {
  if (!Number.isFinite(ns) || ns <= 0) return 0
  return roundMs(ns / 1e6)
}

/** Fixed-capacity rolling ring buffer for exact recent-window latency percentiles. */
class RollingLatencyReservoir {
  private readonly samples: Float64Array
  private writeIndex = 0
  private filled = 0

  constructor(private readonly capacity: number) {
    this.samples = new Float64Array(Math.max(1, capacity))
  }

  push(durationMs: number): void {
    const safe = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0
    this.samples[this.writeIndex] = safe
    this.writeIndex = (this.writeIndex + 1) % this.capacity
    if (this.filled < this.capacity) this.filled += 1
  }

  quantiles(): { p50: number; p95: number; p99: number } {
    if (this.filled === 0) return { p50: 0, p95: 0, p99: 0 }
    const sorted = this.samples.subarray(0, this.filled).slice().sort()
    const pick = (q: number) => {
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))
      return roundMs(sorted[idx] ?? 0)
    }
    return {
      p50: pick(0.5),
      p95: pick(0.95),
      p99: pick(0.99),
    }
  }

  reset(): void {
    this.writeIndex = 0
    this.filled = 0
  }
}

interface RouteBucket {
  method: string
  route: string
  count: number
  status2xx: number
  status3xx: number
  errors4xx: number
  errors5xx: number
  totalDurationMs: number
  maxDurationMs: number
  reservoir: RollingLatencyReservoir
}

function escapePromString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')
}

function escapePromLabel(value: string | number): string {
  return escapePromString(String(value)).replace(/"/g, '\\"')
}

function formatPromValue(n: number): string {
  if (Number.isNaN(n)) return 'NaN'
  if (n === Infinity) return '+Inf'
  if (n === -Infinity) return '-Inf'
  return String(n)
}

interface PromHostMetricView {
  name: string
  help: string
  type: 'counter' | 'gauge'
  hashMap?: Record<string, { value: number; labels: Record<string, string | number> }>
}

function renderHostPromRegistrySync(registry: Registry): string {
  const blocks: string[] = []
  const metrics = registry.getMetricsAsArray() as unknown as PromHostMetricView[]
  for (const metric of metrics) {
    const lines = [`# HELP ${metric.name} ${escapePromString(metric.help)}`, `# TYPE ${metric.name} ${metric.type}`]
    for (const entry of Object.values(metric.hashMap ?? {})) {
      const labelEntries = Object.entries(entry.labels)
      const labelStr =
        labelEntries.length > 0
          ? `{${labelEntries.map(([k, v]) => `${k}="${escapePromLabel(v)}"`).join(',')}}`
          : ''
      lines.push(`${metric.name}${labelStr} ${formatPromValue(entry.value)}`)
    }
    blocks.push(lines.join('\n'))
  }
  return blocks.length > 0 ? blocks.join('\n') + '\n' : '\n'
}

/**
 * Bounded in-memory observability registry for the HTTP/WS host, backed by an isolated `prom-client` `Registry`.
 * Tracks per-route HTTP request counts/errors/latency percentiles, event-loop lag, and WS gauges.
 */
export class HostMetricsRegistry {
  readonly promRegistry: Registry
  private readonly maxRoutes: number
  private readonly reservoirSize: number
  private readonly routes = new Map<string, RouteBucket>()
  private totalRequests = 0
  private total4xx = 0
  private total5xx = 0
  private inFlight = 0
  private wsStatsProvider?: () => WsStatsSnapshot
  private eventLoopHistogram: IntervalHistogram | null = null
  private delegatedObs: ObservabilityPort | null = null
  private disposed = false

  private readonly promUptime: Gauge<string>
  private readonly promRss: Gauge<string>
  private readonly promHeapUsed: Gauge<string>
  private readonly promEventLoopDelay: Gauge<'quantile'>
  private readonly promEventLoopMean: Gauge<string>
  private readonly promWsActive: Gauge<string>
  private promWsCustom: Gauge<string> | null = null
  private promWsWorkspaces: Gauge<string> | null = null
  private promWsAccounts: Gauge<string> | null = null
  private readonly promHttpInFlight: Gauge<string>
  private readonly promHttpRequests: Counter<'method' | 'route'>
  private readonly promHttpErrors: Counter<'method' | 'route' | 'class'>
  private readonly promHttpDuration: Gauge<'method' | 'route' | 'quantile'>

  constructor(options: HostMetricsOptions = {}) {
    this.maxRoutes = Math.max(1, options.maxRoutes ?? DEFAULT_MAX_METRIC_ROUTES)
    this.reservoirSize = Math.max(1, options.reservoirSize ?? DEFAULT_RESERVOIR_SIZE)
    this.wsStatsProvider = options.getWsStats

    this.promRegistry = new Registry()
    const registers = [this.promRegistry]
    this.promUptime = new Gauge({
      name: 'biu_process_uptime_seconds',
      help: 'Process uptime in seconds.',
      registers,
    })
    this.promRss = new Gauge({
      name: 'biu_process_resident_memory_bytes',
      help: 'Resident set size memory in bytes.',
      registers,
    })
    this.promHeapUsed = new Gauge({
      name: 'biu_process_heap_used_bytes',
      help: 'V8 heap used in bytes.',
      registers,
    })
    this.promEventLoopDelay = new Gauge({
      name: 'biu_event_loop_delay_milliseconds',
      help: 'Event loop delay quantiles in milliseconds.',
      labelNames: ['quantile'],
      registers,
    })
    this.promEventLoopMean = new Gauge({
      name: 'biu_event_loop_delay_mean_milliseconds',
      help: 'Mean event loop delay in milliseconds.',
      registers,
    })
    this.promWsActive = new Gauge({
      name: 'biu_ws_connections_active',
      help: 'Current active WebSocket connections.',
      registers,
    })
    this.promHttpInFlight = new Gauge({
      name: 'biu_http_requests_in_flight',
      help: 'Current in-flight HTTP requests.',
      registers,
    })
    this.promHttpRequests = new Counter({
      name: 'biu_http_requests_total',
      help: 'Total HTTP requests by method and normalized route.',
      labelNames: ['method', 'route'],
      registers,
    })
    this.promHttpErrors = new Counter({
      name: 'biu_http_request_errors_total',
      help: 'Total HTTP 4xx and 5xx responses by route.',
      labelNames: ['method', 'route', 'class'],
      registers,
    })
    this.promHttpDuration = new Gauge({
      name: 'biu_http_request_duration_ms',
      help: 'HTTP request duration percentiles in milliseconds.',
      labelNames: ['method', 'route', 'quantile'],
      registers,
    })

    if (options.enableEventLoopMonitor !== false) {
      const resolution = Math.max(1, Math.floor(options.eventLoopResolutionMs ?? 20))
      const histogram = monitorEventLoopDelay({ resolution })
      histogram.enable()
      // Safely unref if supported by the current Node.js runtime so tests/short-lived processes never hang.
      ;(histogram as IntervalHistogram & { unref?: () => void }).unref?.()
      this.eventLoopHistogram = histogram
    }
  }

  getPromRegistry(): Registry {
    return this.promRegistry
  }

  /**
   * Delegate HTTP & event-loop metrics to the shared `ObservabilityService` when mounted,
   * disabling our duplicate 20ms `monitorEventLoopDelay` timer and avoiding double-recording every HTTP request.
   */
  attachObservability(obs: ObservabilityPort | undefined): void {
    this.delegatedObs = obs ?? null
    if (obs && this.eventLoopHistogram) {
      try {
        this.eventLoopHistogram.disable()
      } catch {
        // Ignore disable errors during handoff.
      }
      this.eventLoopHistogram = null
    }
  }

  isDelegated(): boolean {
    return this.delegatedObs !== null
  }

  hasEventLoopMonitor(): boolean {
    return this.eventLoopHistogram !== null && !this.disposed
  }

  setWsStatsProvider(provider: (() => WsStatsSnapshot) | undefined): void {
    this.wsStatsProvider = provider
  }

  onRequestStart(): void {
    this.inFlight += 1
  }

  onRequestEnd(): void {
    if (this.inFlight > 0) this.inFlight -= 1
  }

  recordHttpRequest(input: { method: string; route: string; statusCode: number; durationMs: number }): void {
    const method = input.method.toUpperCase()
    const normalizedRoute = input.route || '/'
    const durationMs = Number.isFinite(input.durationMs) && input.durationMs >= 0 ? input.durationMs : 0
    const statusCode = input.statusCode

    this.totalRequests += 1
    if (statusCode >= 400 && statusCode < 500) this.total4xx += 1
    else if (statusCode >= 500) this.total5xx += 1

    const primaryKey = `${method} ${normalizedRoute}`
    let bucket = this.routes.get(primaryKey)
    if (!bucket) {
      if (this.routes.size >= this.maxRoutes) {
        const overflowKey = `${method} ${OVERFLOW_ROUTE_KEY}`
        bucket = this.routes.get(overflowKey)
        if (!bucket) {
          bucket = {
            method,
            route: OVERFLOW_ROUTE_KEY,
            count: 0,
            status2xx: 0,
            status3xx: 0,
            errors4xx: 0,
            errors5xx: 0,
            totalDurationMs: 0,
            maxDurationMs: 0,
            reservoir: new RollingLatencyReservoir(this.reservoirSize),
          }
          this.routes.set(overflowKey, bucket)
        }
      } else {
        bucket = {
          method,
          route: normalizedRoute,
          count: 0,
          status2xx: 0,
          status3xx: 0,
          errors4xx: 0,
          errors5xx: 0,
          totalDurationMs: 0,
          maxDurationMs: 0,
          reservoir: new RollingLatencyReservoir(this.reservoirSize),
        }
        this.routes.set(primaryKey, bucket)
      }
    }

    bucket.count += 1
    if (statusCode >= 200 && statusCode < 300) bucket.status2xx += 1
    else if (statusCode >= 300 && statusCode < 400) bucket.status3xx += 1
    else if (statusCode >= 400 && statusCode < 500) bucket.errors4xx += 1
    else if (statusCode >= 500) bucket.errors5xx += 1

    bucket.totalDurationMs += durationMs
    if (durationMs > bucket.maxDurationMs) bucket.maxDurationMs = durationMs
    bucket.reservoir.push(durationMs)
  }

  private readEventLoopDelay(): EventLoopDelaySnapshot {
    const h = this.eventLoopHistogram
    if (!h || this.disposed) {
      return { enabled: false, min: 0, mean: 0, max: 0, p50: 0, p95: 0, p99: 0 }
    }
    if (h.count === 0) {
      return { enabled: true, min: 0, mean: 0, max: 0, p50: 0, p95: 0, p99: 0 }
    }
    return {
      enabled: true,
      min: nsToMs(h.min),
      mean: nsToMs(h.mean),
      max: nsToMs(h.max),
      p50: nsToMs(h.percentile(50)),
      p95: nsToMs(h.percentile(95)),
      p99: nsToMs(h.percentile(99)),
    }
  }

  private readWsStats(): WsStatsSnapshot {
    if (!this.wsStatsProvider) {
      return { activeConnections: 0 }
    }
    try {
      const stats = this.wsStatsProvider()
      return {
        activeConnections: Math.max(0, Number(stats?.activeConnections) || 0),
        ...(stats?.customConnections !== undefined
          ? { customConnections: Math.max(0, Number(stats.customConnections) || 0) }
          : {}),
        ...(stats?.workspaces !== undefined ? { workspaces: Math.max(0, Number(stats.workspaces) || 0) } : {}),
        ...(stats?.accounts !== undefined ? { accounts: Math.max(0, Number(stats.accounts) || 0) } : {}),
      }
    } catch {
      return { activeConnections: 0 }
    }
  }

  snapshot(): HostMetricsSnapshot {
    const mem = process.memoryUsage()
    if (this.delegatedObs) {
      const diag = this.delegatedObs.getDiagnostics('15m')
      const el = diag.runtime.eventLoop
      const routes: RouteMetricsSnapshot[] = diag.http.routes.map((r) => ({
        method: r.method,
        route: r.pattern,
        count: r.count,
        status2xx: Math.max(0, r.count - r.errors),
        status3xx: 0,
        errors4xx: r.errors,
        errors5xx: 0,
        latencyMs: {
          p50: r.p50Ms,
          p95: r.p95Ms,
          p99: r.p99Ms,
          avg: r.p50Ms,
          max: r.maxMs,
        },
      }))
      return {
        timestamp: new Date(diag.ts).toISOString(),
        uptimeSeconds: roundMs(process.uptime()),
        memoryBytes: {
          rss: mem.rss,
          heapUsed: mem.heapUsed,
          heapTotal: mem.heapTotal,
          external: mem.external,
        },
        eventLoopDelayMs: {
          enabled: true,
          min: 0,
          mean: el.p50Ms,
          max: el.maxMs,
          p50: el.p50Ms,
          p95: el.p95Ms,
          p99: el.p99Ms,
        },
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
    const routes: RouteMetricsSnapshot[] = []
    for (const bucket of this.routes.values()) {
      const q = bucket.reservoir.quantiles()
      routes.push({
        method: bucket.method,
        route: bucket.route,
        count: bucket.count,
        status2xx: bucket.status2xx,
        status3xx: bucket.status3xx,
        errors4xx: bucket.errors4xx,
        errors5xx: bucket.errors5xx,
        latencyMs: {
          p50: q.p50,
          p95: q.p95,
          p99: q.p99,
          avg: bucket.count > 0 ? roundMs(bucket.totalDurationMs / bucket.count) : 0,
          max: roundMs(bucket.maxDurationMs),
        },
      })
    }
    routes.sort((a, b) => b.count - a.count || a.route.localeCompare(b.route) || a.method.localeCompare(b.method))

    return {
      timestamp: new Date().toISOString(),
      uptimeSeconds: roundMs(process.uptime()),
      memoryBytes: {
        rss: mem.rss,
        heapUsed: mem.heapUsed,
        heapTotal: mem.heapTotal,
        external: mem.external,
      },
      eventLoopDelayMs: this.readEventLoopDelay(),
      ws: this.readWsStats(),
      http: {
        totalRequests: this.totalRequests,
        errors4xx: this.total4xx,
        errors5xx: this.total5xx,
        inFlight: this.inFlight,
        trackedRoutes: this.routes.size,
        maxRoutes: this.maxRoutes,
        routes,
      },
    }
  }

  private syncOptionalGauge(
    current: Gauge<string> | null,
    name: string,
    help: string,
    value: number | undefined,
  ): Gauge<string> | null {
    if (value === undefined) {
      if (current) {
        this.promRegistry.removeSingleMetric(name)
      }
      return null
    }
    const gauge =
      current ??
      new Gauge({
        name,
        help,
        registers: [this.promRegistry],
      })
    gauge.set(value)
    return gauge
  }

  private syncPromRegistry(snap: HostMetricsSnapshot): void {
    this.promUptime.set(snap.uptimeSeconds)
    this.promRss.set(snap.memoryBytes.rss)
    this.promHeapUsed.set(snap.memoryBytes.heapUsed)

    this.promEventLoopDelay.reset()
    this.promEventLoopDelay.set({ quantile: '0.5' }, snap.eventLoopDelayMs.p50)
    this.promEventLoopDelay.set({ quantile: '0.95' }, snap.eventLoopDelayMs.p95)
    this.promEventLoopDelay.set({ quantile: '0.99' }, snap.eventLoopDelayMs.p99)
    this.promEventLoopMean.set(snap.eventLoopDelayMs.mean)

    this.promWsActive.set(snap.ws.activeConnections)
    this.promWsCustom = this.syncOptionalGauge(
      this.promWsCustom,
      'biu_ws_connections_custom',
      'Current active custom-path WebSocket connections.',
      snap.ws.customConnections,
    )
    this.promWsWorkspaces = this.syncOptionalGauge(
      this.promWsWorkspaces,
      'biu_ws_workspaces_active',
      'Distinct workspaces with active WebSocket connections.',
      snap.ws.workspaces,
    )
    this.promWsAccounts = this.syncOptionalGauge(
      this.promWsAccounts,
      'biu_ws_accounts_active',
      'Distinct accounts with active WebSocket connections.',
      snap.ws.accounts,
    )

    this.promHttpInFlight.set(snap.http.inFlight)

    this.promHttpRequests.reset()
    this.promHttpErrors.reset()
    this.promHttpDuration.reset()
    for (const r of snap.http.routes) {
      this.promHttpRequests.inc({ method: r.method, route: r.route }, r.count)
      if (r.errors4xx > 0) {
        this.promHttpErrors.inc({ method: r.method, route: r.route, class: '4xx' }, r.errors4xx)
      }
      if (r.errors5xx > 0) {
        this.promHttpErrors.inc({ method: r.method, route: r.route, class: '5xx' }, r.errors5xx)
      }
      this.promHttpDuration.set({ method: r.method, route: r.route, quantile: '0.5' }, r.latencyMs.p50)
      this.promHttpDuration.set({ method: r.method, route: r.route, quantile: '0.95' }, r.latencyMs.p95)
      this.promHttpDuration.set({ method: r.method, route: r.route, quantile: '0.99' }, r.latencyMs.p99)
    }
  }

  /** Serialize current metrics in Prometheus text exposition format (v0.0.4) via `prom-client`. */
  formatPrometheus(): string {
    this.syncPromRegistry(this.snapshot())
    return renderHostPromRegistrySync(this.promRegistry)
  }

  /** Asynchronously serialize current metrics via `prom-client` `Registry.metrics()`. */
  async formatPrometheusAsync(): Promise<string> {
    this.syncPromRegistry(this.snapshot())
    return await this.promRegistry.metrics()
  }

  reset(): void {
    this.routes.clear()
    this.totalRequests = 0
    this.total4xx = 0
    this.total5xx = 0
    this.inFlight = 0
    this.eventLoopHistogram?.reset()
    this.promHttpRequests.reset()
    this.promHttpErrors.reset()
    this.promHttpDuration.reset()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.eventLoopHistogram) {
      try {
        this.eventLoopHistogram.disable()
      } catch {
        // Ignore disable errors during teardown.
      }
      this.eventLoopHistogram = null
    }
  }
}
