import { getLocale, subscribeLocale, t } from '@biu/public-i18n'
import { KeyedSingleflight, registerWorkspaceCache } from './cache.ts'
import { reportClientError } from './event-log.ts'
import {
  getApiErrorCode,
  installApiI18nInterceptor,
  translateApiError,
  type ApiErrorLike,
} from './i18n-interceptor.ts'
import {
  bridgeGetCurrentRouteTraceContext,
  bridgeNotifyRouteFetchStart,
  bridgeRecordSlowFetch,
  generateTraceHex16,
  isObservabilitySelfApiPath,
  normalizeClientRoute,
  OBS_SLOW_FETCH_MS,
} from './obs-bridge.ts'
import {
  applyApiRequestInterceptors,
  getWorkspaceTransportHooks,
  registerApiRequestInterceptor,
  registerApiScopeAborter,
  type ApiRequestInterceptor,
} from './transport-hooks.ts'

export {
  getApiErrorCode,
  installApiI18nInterceptor,
  registerApiRequestInterceptor,
  translateApiError,
  type ApiErrorLike,
  type ApiRequestInterceptor,
}

export interface ApiHttpErrorMeta {
  traceId?: string
  navId?: string
}

/**
 * Unified frontend HTTP API client singleton.
 * Centralizes `/api/*` requests with:
 * - consistent `ApiHttpError` error handling and JSON parsing
 * - GET in-flight deduplication and single reconnect retry on truncated JSON
 * - workspace-scope AbortController cancellation on account/workspace switch
 */
export class ApiHttpError extends Error {
  public readonly traceId?: string
  public readonly navId?: string

  constructor(
    message: string,
    public readonly status: number,
    public readonly body: { error?: string; code?: string } = {},
    traceOrMeta?: string | ApiHttpErrorMeta,
    navId?: string,
  ) {
    super(message)
    this.name = 'ApiHttpError'
    if (typeof traceOrMeta === 'string') {
      if (traceOrMeta.trim()) this.traceId = traceOrMeta.trim()
      if (navId?.trim()) this.navId = navId.trim()
    } else if (traceOrMeta && typeof traceOrMeta === 'object') {
      if (traceOrMeta.traceId?.trim()) this.traceId = traceOrMeta.traceId.trim()
      if (traceOrMeta.navId?.trim()) this.navId = traceOrMeta.navId.trim()
    }
  }
}

const responseTraceMeta = new WeakMap<
  Response,
  { traceId: string; navId?: string; route: string }
>()

export function getApiResponseTraceMeta(res: Response): ApiHttpErrorMeta {
  const cached = responseTraceMeta.get(res)
  const headerTraceId =
    res.headers?.get?.('x-trace-id')?.trim() ||
    res.headers?.get?.('x-request-id')?.trim() ||
    undefined
  const traceId = headerTraceId || cached?.traceId
  const navId = cached?.navId ?? bridgeGetCurrentRouteTraceContext()?.navId
  return {
    ...(traceId ? { traceId } : {}),
    ...(navId ? { navId } : {}),
  }
}

function nowPerf(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

function extractCleanPathname(raw: string): string {
  if (/^https?:\/\//i.test(raw)) {
    try {
      const p = new URL(raw).pathname || '/'
      return p.length > 1 ? p.replace(/\/+$/, '') || '/' : p
    } catch {
      /* fall through */
    }
  }
  const clean = (raw.split('?')[0]?.split('#')[0] || '/').trim()
  return clean.length > 1 ? clean.replace(/\/+$/, '') || '/' : clean || '/'
}

function isTraceableBiuApiRequest(path: string, activeCloudOriginRaw: string): boolean {
  const trimmed = String(path ?? '').trim()
  if (!trimmed) return false
  if (isObservabilitySelfApiPath(trimmed)) return false
  if (trimmed === '/api' || trimmed.startsWith('/api/')) return true
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.pathname !== '/api' && !parsed.pathname.startsWith('/api/')) {
        return false
      }
      const rawWinOrigin = typeof window !== 'undefined' ? window.location?.origin : ''
      const winOrigin = rawWinOrigin && rawWinOrigin !== 'null' ? rawWinOrigin.toLowerCase() : ''
      let cloudOrigin = ''
      if (activeCloudOriginRaw) {
        try {
          cloudOrigin = new URL(activeCloudOriginRaw).origin.toLowerCase()
        } catch {
          cloudOrigin = activeCloudOriginRaw.replace(/\/+$/, '').toLowerCase()
        }
      }
      const targetOrigin = parsed.origin.toLowerCase()
      if (winOrigin && targetOrigin === winOrigin) return true
      if (cloudOrigin && targetOrigin === cloudOrigin) return true
      return false
    } catch {
      return false
    }
  }
  return false
}

const inflightGets = new KeyedSingleflight<string, unknown>()
const activeControllers = new Set<AbortController>()
const DEFAULT_INFLIGHT_HOLD_MS = 300

function mergeSignals(a?: AbortSignal | null, b?: AbortSignal | null): AbortSignal | undefined {
  if (!a) return b ?? undefined
  if (!b) return a
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([a, b])
  }
  const merged = new AbortController()
  const onAbortA = () => {
    b.removeEventListener('abort', onAbortB)
    merged.abort(a.reason)
  }
  const onAbortB = () => {
    a.removeEventListener('abort', onAbortA)
    merged.abort(b.reason)
  }
  if (a.aborted) merged.abort(a.reason)
  else if (b.aborted) merged.abort(b.reason)
  else {
    a.addEventListener('abort', onAbortA, { once: true })
    b.addEventListener('abort', onAbortB, { once: true })
  }
  return merged.signal
}

/**
 * Drop all tracked GET in-flight deduplication entries so subsequent reads fetch fresh data.
 */
export function invalidateApiInflight(): void {
  inflightGets.clear()
}

/**
 * Abort all active scoped API requests (e.g. when switching workspace or logging out).
 */
export function abortApiScope(reason = 'workspace-scope-changed'): number {
  let aborted = 0
  for (const ctrl of [...activeControllers]) {
    activeControllers.delete(ctrl)
    try {
      ctrl.abort(reason)
      aborted += 1
    } catch {
      /* ignore */
    }
  }
  inflightGets.clear()
  return aborted
}

export interface ApiFetchOptions extends RequestInit {
  /** When true, request is tracked under the active workspace scope and cancelled on scope reset. */
  scoped?: boolean
}

/**
 * Unified raw fetch wrapper for `/api/*` endpoints.
 * Always delegates to `globalThis.fetch` so tests stubbing `globalThis.fetch` work seamlessly.
 */
export async function apiFetch(path: string, init?: ApiFetchOptions): Promise<Response> {
  const { scoped, signal, ...rest } = init ?? {}
  if (signal?.aborted) {
    throw createCallerAbortError(signal)
  }
  // Await any in-flight blocking workspace endpoint sync BEFORE registering `ctrl` in
  // `activeControllers`. Otherwise `syncWorkspaceEndpoint` -> `setWorkspaceEndpoint` ->
  // `resetWorkspaceClientCaches()` -> `abortApiScope()` aborts the very requests waiting on it.
  const transport = getWorkspaceTransportHooks()
  if (path.startsWith('/api/') && !transport.isHostControlPath(path)) {
    while (true) {
      const pendingSync = transport.getPendingWorkspaceEndpointSync()
      if (!pendingSync) break
      try {
        await withCallerAbortSignal(pendingSync, signal)
      } catch (error) {
        if (signal?.aborted) throw error
        /* fall back to active endpoint */
      }
      if (signal?.aborted) {
        throw createCallerAbortError(signal)
      }
      if (transport.getPendingWorkspaceEndpointSync() === pendingSync) break
    }
  }
  const shouldTrace = isTraceableBiuApiRequest(
    path,
    transport.getActiveWorkspaceOrigin?.() ?? '',
  )
  if (!shouldTrace) {
    if (!scoped) {
      const prepared = applyApiRequestInterceptors(path, rest)
      const resolved = transport.resolveApiRequest(path, prepared)
      const finalInit = signal ? { ...resolved.init, signal } : resolved.init
      return Object.keys(finalInit).length > 0 ? globalThis.fetch(resolved.url, finalInit) : globalThis.fetch(resolved.url)
    }
    const ctrl = new AbortController()
    activeControllers.add(ctrl)
    try {
      const prepared = applyApiRequestInterceptors(path, rest)
      const resolved = transport.resolveApiRequest(path, prepared)
      return await globalThis.fetch(resolved.url, { ...resolved.init, signal: mergeSignals(signal, ctrl.signal) })
    } finally {
      activeControllers.delete(ctrl)
    }
  }

  const method = String(rest.method ?? 'GET').toUpperCase()
  const cleanPath = extractCleanPathname(path)
  const fetchTrack = bridgeNotifyRouteFetchStart()
  const ctx = fetchTrack.ctx ?? bridgeGetCurrentRouteTraceContext()
  const headers = new Headers(rest.headers)
  const existingReqId = headers.get('x-request-id')?.trim()
  const reqId = existingReqId || generateTraceHex16()
  if (!existingReqId) {
    headers.set('x-request-id', reqId)
  }
  const clientRoute =
    headers.get('x-client-route')?.trim() ||
    ctx?.route ||
    normalizeClientRoute(typeof window !== 'undefined' ? window.location?.pathname : '/')
  if (!headers.has('x-client-route')) {
    headers.set('x-client-route', clientRoute)
  }
  const navId = headers.get('x-parent-trace-id')?.trim() || ctx?.navId || undefined
  if (navId && !headers.has('x-parent-trace-id')) {
    headers.set('x-parent-trace-id', navId)
  }
  const tracedRest: RequestInit = { ...rest, headers }
  const startPerf = nowPerf()
  const ctrl = scoped ? new AbortController() : null
  if (ctrl) activeControllers.add(ctrl)
  try {
    const prepared = applyApiRequestInterceptors(path, tracedRest)
    const resolved = transport.resolveApiRequest(path, prepared)
    const effectiveSignal = ctrl ? mergeSignals(signal, ctrl.signal) : signal
    const finalInit = effectiveSignal ? { ...resolved.init, signal: effectiveSignal } : resolved.init
    const res =
      Object.keys(finalInit).length > 0
        ? await globalThis.fetch(resolved.url, finalInit)
        : await globalThis.fetch(resolved.url)
    const endPerf = nowPerf()
    const durationMs = Math.max(0, endPerf - startPerf)
    const traceId =
      res.headers?.get?.('x-trace-id')?.trim() ||
      res.headers?.get?.('x-request-id')?.trim() ||
      reqId
    responseTraceMeta.set(res, { traceId, navId, route: clientRoute })
    fetchTrack.finish({
      traceId,
      method,
      path: cleanPath,
      status: res.status,
      startPerf,
      endPerf,
      error: !res.ok,
    })
    if (durationMs >= OBS_SLOW_FETCH_MS) {
      bridgeRecordSlowFetch({
        url: path,
        durationMs,
        status: res.status,
        route: ctx?.route ?? clientRoute,
        traceId,
        navId,
      })
    }
    if (res.status >= 500) {
      reportClientError({
        level: 'error',
        source: 'api-http-5xx',
        message: `${method} ${cleanPath} failed (${res.status})`,
        route: ctx?.route ?? clientRoute,
        traceId,
        navId,
      })
    }
    return res
  } catch (error) {
    const endPerf = nowPerf()
    const isAbort =
      Boolean(signal?.aborted) ||
      (ctrl !== null && ctrl.signal.aborted) ||
      (error instanceof Error && error.name === 'AbortError')
    if (isAbort) {
      fetchTrack.cancel()
    } else {
      fetchTrack.finish({
        traceId: reqId,
        method,
        path: cleanPath,
        startPerf,
        endPerf,
        error: true,
      })
    }
    throw error
  } finally {
    if (ctrl) activeControllers.delete(ctrl)
  }
}

async function fetchJsonNow<T>(path: string, init?: ApiFetchOptions, retry = true): Promise<T> {
  const res = await apiFetch(path, init)
  const traceMeta = getApiResponseTraceMeta(res)
  if (res.status === 431) {
    const cleanPath = path.split('?')[0]
    throw new ApiHttpError(
      t(
        'errors:REQUEST_HEADERS_TOO_LARGE',
        { path: cleanPath },
        {
          fallback:
            getLocale() === 'en-US'
              ? `Request headers or URL too large for ${cleanPath} (HTTP 431)`
              : `接口 ${cleanPath} 的请求头或查询地址过大（HTTP 431）`,
        },
      ),
      res.status,
      { code: 'REQUEST_HEADERS_TOO_LARGE' },
      traceMeta,
    )
  }
  let body: T & { error?: string; code?: string }
  try {
    body = (await res.json()) as T & { error?: string; code?: string }
  } catch (error) {
    if (init?.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error
    const method = String(init?.method ?? 'GET').toUpperCase()
    if (retry && res.ok && method === 'GET' && !init?.body && error instanceof SyntaxError) {
      return fetchJsonNow<T>(path, { ...init, cache: 'no-store' }, false)
    }
    const cleanPath = path.split('?')[0]
    throw new ApiHttpError(
      t(
        'errors:INVALID_JSON_RESPONSE',
        { path: cleanPath, status: res.status },
        {
          fallback:
            getLocale() === 'en-US'
              ? `Empty or invalid JSON response from ${cleanPath} (HTTP ${res.status}). Please retry`
              : `接口 ${cleanPath} 返回空或无效的 JSON（HTTP ${res.status}），请重试`,
        },
      ),
      res.status,
      { code: 'INVALID_JSON_RESPONSE' },
      traceMeta,
    )
  }
  if (!res.ok) throw new ApiHttpError(body?.error || res.statusText, res.status, body ?? {}, traceMeta)
  return body
}

export interface ApiJsonOptions {
  /** Bypass GET post-completion hold cache. */
  fresh?: boolean
  /** Hold completed GET in dedupe map briefly (ms). Defaults to 300ms; 0 disables hold. */
  dedupeHoldMs?: number
  /** When true alongside `fresh: true`, still coalesce identical currently-in-flight GETs. */
  shareInflightWhenFresh?: boolean
}

function createCallerAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  if (typeof DOMException !== 'undefined') return new DOMException('The operation was aborted.', 'AbortError')
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
}

function withCallerAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(createCallerAbortError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createCallerAbortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Unified JSON API helper with optional GET in-flight deduplication and uniform `ApiHttpError`.
 */
export async function apiJson<T>(path: string, init?: ApiFetchOptions, opts?: ApiJsonOptions): Promise<T> {
  const method = String(init?.method ?? 'GET').toUpperCase()
  const hasCustomHeaders = init?.headers != null && [...new Headers(init.headers)].length > 0
  if (method !== 'GET' || init?.body || hasCustomHeaders) {
    return fetchJsonNow<T>(path, init)
  }
  const callerSignal = init?.signal
  if (callerSignal?.aborted) throw createCallerAbortError(callerSignal)
  if (opts?.fresh && !opts?.shareInflightWhenFresh) {
    return fetchJsonNow<T>(path, init)
  }
  // Never bind an individual caller's AbortSignal to a shared singleflight GET (even when `fresh: true`,
  // because subsequent callers can still coalesce onto its in-flight entry in `inflightGets`).
  const sharedInit = callerSignal ? (({ signal: _ignored, ...rest }) => rest)(init) : init
  const dedupeKey = `${getLocale()}::${path}`
  const req = inflightGets.run(dedupeKey, () => fetchJsonNow<T>(path, sharedInit), {
    fresh: opts?.fresh,
    holdMs: opts?.dedupeHoldMs ?? DEFAULT_INFLIGHT_HOLD_MS,
    shareInflightWhenFresh: opts?.shareInflightWhenFresh,
  }) as Promise<T>
  return withCallerAbortSignal(req, callerSignal)
}

installApiI18nInterceptor()
subscribeLocale(() => {
  invalidateApiInflight()
})

registerApiScopeAborter(abortApiScope)

registerWorkspaceCache('api-client', () => {
  abortApiScope('workspace-cache-reset')
})
