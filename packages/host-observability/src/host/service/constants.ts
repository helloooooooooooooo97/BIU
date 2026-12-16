import type { ClientRouteTraceSample, RumRating } from '@biu/host-runtime/ports'
import type { RingBuffer } from '../metrics-registry.ts'

export const HTTP_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]
export const OUTBOUND_BUCKETS_MS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 15000]
export const SQL_BUCKETS_MS = [1, 2, 5, 10, 15, 25, 50, 100, 250, 500, 1000]
export const LLM_TTFT_BUCKETS_MS = [100, 250, 500, 1000, 2000, 5000, 10000, 30000]
export const SUBPROCESS_WAIT_BUCKETS_MS = [5, 15, 50, 100, 250, 500, 1000, 5000]
export const RUM_LATENCY_BUCKETS_MS = [50, 100, 200, 500, 800, 1800, 2500, 4000, 8000]

export const MAX_TRACKED_ROUTES = 500
export const MAX_PROM_HTTP_ROUTES = 256
export const MAX_ROUTE_PATTERN_LEN = 128
export const MAX_GAUGE_KEYS_PER_GROUP = 64
export const MAX_RUM_ROUTES = 128
export const MAX_RUM_MARKS = 64
export const MAX_RUM_TOP_LONG_TASKS = 20
export const MAX_RUM_SLOW_FETCHES = 30
export const MAX_ROUTE_TRACES = 150
export const MAX_ROUTE_TRACES_PER_BATCH = 30
export const MAX_FETCHES_PER_ROUTE_TRACE = 30
export const MAX_RECENT_LOGS = 200
export const MAX_CLIENT_ERRORS = 200
export const MAX_CLIENT_ERRORS_PER_BATCH = 50
export const MAX_LOG_MESSAGE_LEN = 2000
export const MAX_CLIENT_ERROR_MESSAGE_LEN = 1000
export const MAX_CLIENT_ERROR_STACK_LEN = 4000
export const MAX_LABEL_LEN = 64
export const MAX_PROM_LABEL_CARDINALITY = 64
export const OVERFLOW_LABEL = '__other__'
export const MB = 1024 * 1024

export const ALLOWED_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'WS'])
export const ALLOWED_SQL_OPS = new Set(['get', 'all', 'run', 'exec', 'tx', 'iterate'])
export const ALLOWED_ROUTE_TRIGGERS = new Set<ClientRouteTraceSample['trigger']>([
  'initial',
  'push',
  'replace',
  'popstate',
  'action',
])

export interface ObservabilityServiceOptions {
  /** Override automatic globalThis.fetch instrumentation (defaults to true outside tests unless BIU_OBS_FETCH=0). */
  autoInstallFetch?: boolean
}

export interface RumSampleInput {
  name: string
  value: number
  route?: string
  rating?: RumRating
  ts?: number
}

export interface RouteAccumulator {
  method: string
  pattern: string
  count: number
  errors: number
  errors4xx: number
  errors5xx: number
  maxMs: number
  durations: RingBuffer<number>
}

export function isSelfNoiseClientRoute(route: string | undefined, rawPath?: string): boolean {
  for (const candidate of [route, rawPath]) {
    if (!candidate) continue
    const clean = candidate.split('?')[0]?.split('#')[0]?.trim().toLowerCase() ?? ''
    if (!clean) continue
    if (
      clean === '/metrics' ||
      clean === '/api/ops' ||
      clean.startsWith('/api/ops/') ||
      clean === '/observability' ||
      clean === '/diagnostics' ||
      clean.endsWith('/observability') ||
      clean.endsWith('/diagnostics')
    ) {
      return true
    }
  }
  return false
}

export function boundHttpMethod(raw: string | undefined): string {
  const clean = String(raw ?? 'GET')
    .slice(0, 16)
    .trim()
    .toUpperCase()
  return ALLOWED_HTTP_METHODS.has(clean) ? clean : 'OTHER'
}

export function boundSqlOp(raw: string | undefined): string {
  const clean = String(raw ?? '')
    .slice(0, 16)
    .trim()
    .toLowerCase()
  return ALLOWED_SQL_OPS.has(clean) ? clean : 'other'
}

export function boundedTrim(raw: unknown, maxLen: number): string {
  const str = String(raw ?? '')
  const slice = str.length > maxLen * 2 ? str.slice(0, maxLen * 2) : str
  return slice.trim().slice(0, maxLen)
}

export function boundPromLabel(raw: string, tracked: Set<string>): string {
  if (tracked.has(raw)) return raw
  if (tracked.size < MAX_PROM_LABEL_CARDINALITY) {
    tracked.add(raw)
    return raw
  }
  return OVERFLOW_LABEL
}

export function parseWorkerMetricsPort(raw: string | undefined = process.env.BIU_WORKER_METRICS_PORT): number | null {
  const clean = String(raw ?? '').trim()
  if (!clean) return null
  const port = Number(clean)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
}

export function shouldAutoInstallFetchInstrumentation(
  env: NodeJS.ProcessEnv = process.env,
  override?: boolean,
): boolean {
  if (typeof override === 'boolean') return override
  const raw = String(env.BIU_OBS_FETCH ?? '')
    .trim()
    .toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off') return false
  if (raw === '1' || raw === 'true' || raw === 'on') return true
  if (env.VITEST || env.NODE_ENV === 'test') return false
  return true
}
