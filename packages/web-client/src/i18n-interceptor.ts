import {
  ERRORS_NAMESPACE,
  ensureCommonErrorsLoaded,
  getLocale,
  hasMessage,
  registerLazyCommonErrors,
  t,
  type Locale,
} from '@biu/public-i18n'
import { registerApiRequestInterceptor, type ApiRequestInterceptor } from './transport-hooks.ts'

export interface ApiErrorLike {
  status?: number
  message?: string
  body?: {
    error?: string
    code?: string
  }
}

function isApiPath(path: string): boolean {
  if (path === '/api' || path.startsWith('/api/')) return true
  if (path.startsWith('http://') || path.startsWith('https://')) {
    try {
      const { pathname } = new URL(path)
      return pathname === '/api' || pathname.startsWith('/api/')
    } catch {
      return false
    }
  }
  return false
}

/**
 * Request interceptor that attaches `Accept-Language` and `X-Biu-Locale` headers to
 * `/api/*` requests based on the active `@biu/public-i18n` locale (preserving any
 * explicit caller-provided headers).
 */
export function createApiI18nInterceptor(): ApiRequestInterceptor {
  return (path, init) => {
    if (!isApiPath(path)) return
    const locale = getLocale()
    void ensureCommonErrorsLoaded(locale)
    const headers = new Headers(init.headers)
    let changed = false
    if (!headers.has('accept-language')) {
      headers.set('Accept-Language', locale)
      changed = true
    }
    if (!headers.has('x-biu-locale')) {
      headers.set('X-Biu-Locale', locale)
      changed = true
    }
    return changed ? { ...init, headers } : undefined
  }
}

let uninstallI18nInterceptor: (() => void) | null = null

/**
 * Install the built-in `/api/*` locale header interceptor once (idempotent).
 */
export function installApiI18nInterceptor(): () => void {
  registerLazyCommonErrors()
  if (!uninstallI18nInterceptor) {
    const unregister = registerApiRequestInterceptor(createApiI18nInterceptor())
    uninstallI18nInterceptor = () => {
      unregister()
      uninstallI18nInterceptor = null
    }
  }
  return uninstallI18nInterceptor
}

function mapHttpStatusToErrorCode(status: number): string | null {
  switch (status) {
    case 400:
      return 'BAD_REQUEST'
    case 401:
      return 'UNAUTHORIZED'
    case 403:
      return 'FORBIDDEN'
    case 404:
      return 'NOT_FOUND'
    case 408:
      return 'TIMEOUT'
    case 409:
      return 'CONFLICT'
    case 429:
      return 'RATE_LIMITED'
    case 431:
      return 'REQUEST_HEADERS_TOO_LARGE'
    case 503:
      return 'SERVICE_UNAVAILABLE'
    default:
      return status >= 500 ? 'INTERNAL_ERROR' : null
  }
}

function isNetworkFailureError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'TypeError') {
    return /failed to fetch|load failed|networkerror|network request failed|fetch failed/i.test(
      error.message,
    )
  }
  return false
}

/**
 * Extract the machine-readable `body.code` from an `ApiHttpError` or error-like object.
 */
export function getApiErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const body = (error as ApiErrorLike).body
  if (body && typeof body.code === 'string' && body.code.trim()) {
    return body.code.trim()
  }
  return undefined
}

/**
 * Translate an `ApiHttpError` (or any thrown API error) to a localized user-facing string.
 * Priority:
 * 1. `body.code` translated via `@biu/public-i18n` `errors` namespace
 * 2. `body.error` raw server message
 * 3. Network error detection (`errors:NETWORK_ERROR`)
 * 4. `error.message` (non-empty)
 * 5. Standard HTTP status fallback (`errors:<STATUS_CODE>`)
 * 6. Caller `fallback` -> `errors:UNKNOWN_ERROR`
 */
export function translateApiError(
  error: unknown,
  fallback?: string,
  locale?: Locale,
): string {
  const activeLocale = locale ?? getLocale()

  if (error && typeof error === 'object') {
    const apiErr = error as ApiErrorLike
    const code = getApiErrorCode(apiErr)
    if (code) {
      const key = `${ERRORS_NAMESPACE}:${code}`
      if (hasMessage(key, { locale: activeLocale })) {
        return t(key, undefined, { locale: activeLocale })
      }
    }
    const bodyError = apiErr.body?.error
    if (typeof bodyError === 'string' && bodyError.trim()) {
      return bodyError
    }
  }

  if (isNetworkFailureError(error)) {
    const key = `${ERRORS_NAMESPACE}:NETWORK_ERROR`
    if (hasMessage(key, { locale: activeLocale })) {
      return t(key, undefined, { locale: activeLocale })
    }
    return activeLocale === 'en-US'
      ? 'Network error. Please check your connection and try again'
      : '网络连接异常，请检查网络后重试'
  }

  if (error instanceof Error && error.message.trim()) {
    return error.message
  }

  if (error && typeof error === 'object') {
    const status = (error as ApiErrorLike).status
    if (typeof status === 'number') {
      const statusCode = mapHttpStatusToErrorCode(status)
      if (statusCode && hasMessage(`${ERRORS_NAMESPACE}:${statusCode}`, { locale: activeLocale })) {
        return t(`${ERRORS_NAMESPACE}:${statusCode}`, undefined, { locale: activeLocale })
      }
    }
  }

  if (fallback) return fallback
  const unknownKey = `${ERRORS_NAMESPACE}:UNKNOWN_ERROR`
  if (hasMessage(unknownKey, { locale: activeLocale })) {
    return t(unknownKey, undefined, { locale: activeLocale })
  }
  return activeLocale === 'en-US'
    ? 'An unknown error occurred. Please try again'
    : '发生未知错误，请稍后重试'
}
