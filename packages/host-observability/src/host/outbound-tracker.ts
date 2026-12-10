import { performance } from 'node:perf_hooks'
import { BoundedMap } from '@biu/web-client/cache'
import type {
  OutboundDiagnosticsSnapshot,
  OutboundFetchInput,
  OutboundTraceCall,
} from '@biu/host-runtime/ports'
import { RingBuffer, computePercentile, computePercentiles, round2 } from './metrics-registry.ts'

const MAX_OUTBOUND_TARGETS = 256
const TOP_OUTBOUND_TARGETS_LIMIT = 30
const OUTBOUND_DURATION_CAPACITY = 512
const TARGET_DURATION_CAPACITY = 128
const MAX_TARGET_LEN = 180
const MAX_RAW_URL_LEN = 2048
const MAX_PATH_SEGMENTS = 12
const MAX_ERROR_LEN = 120

const TIMEOUT_ERROR_RE = /timeout|timed\s*out|abort|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT/i
const UUID_SEG_RE = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i
const NUMERIC_SEG_RE = /^\d+$/

function normalizePathSegments(pathname: string): string {
  if (!pathname || pathname === '/') return '/'
  const parts = pathname.split('/').filter(Boolean)
  if (parts.length === 0) return '/'
  const bounded = parts.length > MAX_PATH_SEGMENTS ? parts.slice(0, MAX_PATH_SEGMENTS) : parts
  const mapped = bounded.map((seg) => (UUID_SEG_RE.test(seg) || NUMERIC_SEG_RE.test(seg) || seg.length > 32 ? ':id' : seg))
  if (parts.length > MAX_PATH_SEGMENTS) mapped.push('*')
  return '/' + mapped.join('/')
}

/**
 * Sanitizes an outbound URL to `origin + pathname` (stripping credentials, query strings,
 * fragments, and high-cardinality ID/token segments) to avoid secret leakage and label blowup.
 */
export function sanitizeOutboundTarget(rawUrl: string): string {
  const str = String(rawUrl ?? '')
  const input = (str.length > MAX_RAW_URL_LEN ? str.slice(0, MAX_RAW_URL_LEN) : str).trim()
  if (!input) return 'unknown'
  try {
    const parsed = new URL(input)
    const origin = parsed.origin && parsed.origin !== 'null' ? parsed.origin : `${parsed.protocol}//${parsed.host}`
    const path = normalizePathSegments(parsed.pathname)
    const combined = `${origin}${path}`
    return combined.length > MAX_TARGET_LEN ? combined.slice(0, MAX_TARGET_LEN - 3) + '...' : combined
  } catch {
    const stripped = input.split('?')[0]?.split('#')[0]?.trim() || 'unknown'
    return stripped.length > MAX_TARGET_LEN ? stripped.slice(0, MAX_TARGET_LEN - 3) + '...' : stripped
  }
}

interface OutboundTargetAccumulator {
  method: string
  target: string
  count: number
  errors: number
  maxMs: number
  durations: RingBuffer<number>
}

export class OutboundTracker {
  private totalRequests = 0
  private errors = 0
  private timeouts = 0
  private readonly durations = new RingBuffer<number>(OUTBOUND_DURATION_CAPACITY)
  private readonly targets = new BoundedMap<string, OutboundTargetAccumulator>(MAX_OUTBOUND_TARGETS)

  record(entry: OutboundFetchInput): OutboundTraceCall {
    const method = String(entry.method || 'GET')
      .trim()
      .toUpperCase() || 'GET'
    const target = sanitizeOutboundTarget(entry.url)
    const status = Number.isFinite(entry.status) ? Math.max(0, Math.floor(entry.status)) : 0
    const durationMs = Number.isFinite(entry.durationMs) && entry.durationMs >= 0 ? entry.durationMs : 0
    const error = entry.error ? String(entry.error).trim().slice(0, MAX_ERROR_LEN) : undefined

    const isError = Boolean(error) || status === 0 || status >= 400
    const isTimeout = Boolean(error && TIMEOUT_ERROR_RE.test(error)) || status === 408 || status === 504

    this.totalRequests += 1
    if (isError) this.errors += 1
    if (isTimeout) this.timeouts += 1
    this.durations.push(durationMs)

    const key = `${method} ${target}`
    let acc = this.targets.get(key)
    if (!acc) {
      acc = {
        method,
        target,
        count: 0,
        errors: 0,
        maxMs: 0,
        durations: new RingBuffer<number>(TARGET_DURATION_CAPACITY),
      }
      this.targets.set(key, acc)
    }
    acc.count += 1
    if (isError) acc.errors += 1
    if (durationMs > acc.maxMs) acc.maxMs = durationMs
    acc.durations.push(durationMs)

    return {
      method,
      target,
      status,
      durationMs: round2(durationMs),
      ...(error ? { error } : {}),
    }
  }

  getSnapshot(): OutboundDiagnosticsSnapshot {
    const perc = computePercentiles(this.durations.toArray())
    const topTargets = [...this.targets.values()]
      .map((acc) => ({
        method: acc.method,
        target: acc.target,
        count: acc.count,
        errors: acc.errors,
        p95Ms: round2(computePercentile(acc.durations.toArray(), 0.95)),
        maxMs: round2(acc.maxMs),
      }))
      .sort((a, b) => b.p95Ms - a.p95Ms || b.maxMs - a.maxMs || b.count - a.count)
      .slice(0, TOP_OUTBOUND_TARGETS_LIMIT)

    return {
      totalRequests: this.totalRequests,
      errors: this.errors,
      timeouts: this.timeouts,
      p50Ms: round2(perc.p50),
      p95Ms: round2(perc.p95),
      topTargets,
    }
  }

  getCacheStats(): { size: number; maxSize: number } {
    return { size: this.targets.size, maxSize: this.targets.maxSize }
  }

  reset(): void {
    this.totalRequests = 0
    this.errors = 0
    this.timeouts = 0
    this.durations.clear()
    this.targets.clear()
  }
}

export type OutboundFetchRecorder = (entry: OutboundFetchInput) => void

function extractRequestMeta(input: RequestInfo | URL, init?: RequestInit): { method: string; url: string } {
  let url = ''
  let method = ''
  if (typeof input === 'string') {
    url = input
  } else if (input instanceof URL) {
    url = input.toString()
  } else if (input && typeof input === 'object') {
    url = typeof input.url === 'string' ? input.url : String(input)
    method = typeof input.method === 'string' ? input.method : ''
  }
  if (init?.method) {
    method = init.method
  }
  return { method: (method || 'GET').toUpperCase(), url }
}

/**
 * Executes a fetch call while recording sanitized outbound HTTP latency & status.
 */
export async function traceOutboundFetch(
  recorder: OutboundFetchRecorder | { recordOutboundFetch(entry: OutboundFetchInput): void },
  input: RequestInfo | URL,
  init?: RequestInit,
  baseFetch: typeof fetch = globalThis.fetch,
): Promise<Response> {
  const emit: OutboundFetchRecorder =
    typeof recorder === 'function' ? recorder : (entry) => recorder.recordOutboundFetch(entry)
  const { method, url } = extractRequestMeta(input, init)
  const startedAt = performance.now()
  try {
    const response = await baseFetch(input, init)
    const durationMs = Math.max(0, performance.now() - startedAt)
    try {
      emit({ method, url, status: response.status, durationMs })
    } catch {
      /* never break caller on instrumentation error */
    }
    return response
  } catch (err) {
    const durationMs = Math.max(0, performance.now() - startedAt)
    const errorMsg = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    try {
      emit({ method, url, status: 0, durationMs, error: errorMsg })
    } catch {
      /* ignore */
    }
    throw err
  }
}

const WRAPPED_FETCH_SYMBOL = Symbol.for('biu.obs.wrappedFetch')

interface FetchInstrumentationState {
  originalFetch: typeof fetch
  wrappedFetch: typeof fetch & { [WRAPPED_FETCH_SYMBOL]?: boolean }
  recorders: Set<OutboundFetchRecorder>
}

let instrumentationState: FetchInstrumentationState | null = null

/**
 * Opt-in globalThis.fetch instrumentation wrapper.
 * Wraps globalThis.fetch at most once, supports multiple disposers cleanly,
 * and avoids clobbering test mocks if globalThis.fetch was replaced externally.
 */
export function installFetchInstrumentation(
  target: OutboundFetchRecorder | { recordOutboundFetch(entry: OutboundFetchInput): void },
): () => void {
  const recorder: OutboundFetchRecorder =
    typeof target === 'function' ? target : (entry) => target.recordOutboundFetch(entry)

  if (typeof globalThis.fetch !== 'function') {
    return () => {}
  }

  const currentFetch = globalThis.fetch as typeof fetch & { [WRAPPED_FETCH_SYMBOL]?: boolean }

  // If external code replaced globalThis.fetch since our last install, reset state cleanly
  if (instrumentationState && currentFetch !== instrumentationState.wrappedFetch) {
    instrumentationState = null
  }

  if (!instrumentationState) {
    const originalFetch = currentFetch
    const recorders = new Set<OutboundFetchRecorder>()
    const wrappedFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (recorders.size === 0) {
        return originalFetch(input, init)
      }
      return traceOutboundFetch(
        (entry) => {
          for (const fn of recorders) {
            try {
              fn(entry)
            } catch {
              /* isolate recorder errors */
            }
          }
        },
        input,
        init,
        originalFetch,
      )
    }) as typeof fetch & { [WRAPPED_FETCH_SYMBOL]?: boolean }
    wrappedFetch[WRAPPED_FETCH_SYMBOL] = true
    globalThis.fetch = wrappedFetch
    instrumentationState = { originalFetch, wrappedFetch, recorders }
  }

  const state = instrumentationState
  state.recorders.add(recorder)

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    state.recorders.delete(recorder)
    if (state.recorders.size === 0 && instrumentationState === state) {
      if (globalThis.fetch === state.wrappedFetch) {
        globalThis.fetch = state.originalFetch
      }
      instrumentationState = null
    }
  }
}
