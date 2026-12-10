import { getLocale, subscribeLocale, t } from '@biu/public-i18n'
import { KeyedSingleflight, registerWorkspaceCache } from './cache.ts'
import {
  getApiErrorCode,
  installApiI18nInterceptor,
  translateApiError,
  type ApiErrorLike,
} from './i18n-interceptor.ts'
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

/**
 * Unified frontend HTTP API client singleton.
 * Centralizes `/api/*` requests with:
 * - consistent `ApiHttpError` error handling and JSON parsing
 * - GET in-flight deduplication and single reconnect retry on truncated JSON
 * - workspace-scope AbortController cancellation on account/workspace switch
 */
export class ApiHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: { error?: string; code?: string } = {},
  ) {
    super(message)
    this.name = 'ApiHttpError'
  }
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

async function fetchJsonNow<T>(path: string, init?: ApiFetchOptions, retry = true): Promise<T> {
  const res = await apiFetch(path, init)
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
    )
  }
  if (!res.ok) throw new ApiHttpError(body?.error || res.statusText, res.status, body ?? {})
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
