import {
  formatValidationIssues,
  safeParse,
  SchemaValidationError,
} from '@biu/types/api-schema'
import type {
  ApiContract,
  ContractBody,
  ContractParams,
  ContractQuery,
  ContractResponse,
} from '@biu/types/api-contracts'
import { apiFetch, ApiHttpError, type ApiFetchOptions } from './api-client.ts'

type HasPathParams<C> = [ContractParams<C>] extends [undefined] ? false : true
type HasBody<C> = [ContractBody<C>] extends [undefined] ? false : true
type HasQuery<C> = [ContractQuery<C>] extends [undefined] ? false : true

type ParamsOption<C> = HasPathParams<C> extends true
  ? { params: ContractParams<C> }
  : { params?: undefined }

type QueryOption<C> = HasQuery<C> extends true
  ? {} extends ContractQuery<C>
    ? { query?: ContractQuery<C> }
    : { query: ContractQuery<C> }
  : { query?: undefined }

type BodyOption<C> = HasBody<C> extends true
  ? {} extends ContractBody<C>
    ? { body?: ContractBody<C> }
    : { body: ContractBody<C> }
  : { body?: undefined }

export interface CallApiBaseOptions {
  headers?: HeadersInit
  signal?: AbortSignal
  scoped?: boolean
  /**
   * Validate decoded JSON response against `contract.response`.
   * Defaults to `true` in dev/test runtimes and `false` in production.
   */
  validateResponse?: boolean
  /**
   * Validate request `body` / `query` against contract schemas before sending.
   * Defaults to `false`.
   */
  validateRequest?: boolean
  /** Additional RequestInit options forwarded to `apiFetch`. */
  fetchInit?: Omit<ApiFetchOptions, 'method' | 'body' | 'headers' | 'signal' | 'scoped'>
}

export type CallApiOptions<C extends ApiContract> = CallApiBaseOptions &
  ParamsOption<C> &
  QueryOption<C> &
  BodyOption<C>

type CallApiArgs<C extends ApiContract> =
  {} extends ParamsOption<C> & QueryOption<C> & BodyOption<C>
    ? [opts?: CallApiOptions<C>]
    : [opts: CallApiOptions<C>]

function isDevOrTestRuntime(): boolean {
  try {
    if (typeof process !== 'undefined' && process.env) {
      if (process.env.VITEST || process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development') {
        return true
      }
      if (process.env.NODE_ENV === 'production') return false
    }
  } catch {
    /* ignore */
  }
  const metaEnv = (import.meta as unknown as { env?: { DEV?: boolean; MODE?: string } }).env
  if (metaEnv) {
    return Boolean(metaEnv.DEV || metaEnv.MODE === 'test' || metaEnv.MODE === 'development')
  }
  return false
}

/**
 * Interpolates `:param` segments in a contract path and appends serialized query params.
 */
export function buildContractPath(
  path: string,
  params?: Record<string, string>,
  query?: Record<string, unknown>,
): string {
  const interpolated = path.replace(/:([A-Za-z0-9_]+)/g, (_match, key: string) => {
    const raw = params?.[key]
    if (raw === undefined || raw === null || String(raw) === '') {
      throw new Error(`Missing required path parameter "${key}" for ${path}`)
    }
    return encodeURIComponent(String(raw))
  })

  if (!query) return interpolated
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined) search.append(key, String(item))
      }
    } else if (typeof value === 'object' && value !== null) {
      search.set(key, JSON.stringify(value))
    } else {
      search.set(key, String(value))
    }
  }
  const qs = search.toString()
  return qs ? `${interpolated}?${qs}` : interpolated
}

/**
 * End-to-end typed HTTP API client wrapping `apiFetch`.
 *
 * - Automatically interpolates `:param` segments and serializes `query` / JSON `body`
 * - Infers exact request (`params`, `query`, `body`) and response types from `contract`
 * - Optionally validates responses at runtime (enabled by default in dev/test mode)
 */
export async function callApi<C extends ApiContract>(
  contract: C,
  ...args: CallApiArgs<C>
): Promise<ContractResponse<C>> {
  const opts = (args[0] ?? {}) as CallApiBaseOptions & {
    params?: Record<string, string>
    query?: Record<string, unknown>
    body?: unknown
  }

  if (opts.validateRequest) {
    if (contract.query && opts.query !== undefined) {
      const qRes = safeParse(contract.query, opts.query)
      if (!qRes.ok) {
        throw new SchemaValidationError(
          qRes.issues,
          `Request query validation failed for ${contract.method} ${contract.path}: ${formatValidationIssues(qRes.issues)}`,
        )
      }
    }
    if (contract.body && opts.body !== undefined) {
      const bRes = safeParse(contract.body, opts.body)
      if (!bRes.ok) {
        throw new SchemaValidationError(
          bRes.issues,
          `Request body validation failed for ${contract.method} ${contract.path}: ${formatValidationIssues(bRes.issues)}`,
        )
      }
    }
  }

  const url = buildContractPath(contract.path, opts.params, opts.query)
  const headers = new Headers(opts.headers)
  const init: ApiFetchOptions = {
    ...opts.fetchInit,
    method: contract.method,
    ...(opts.scoped !== undefined ? { scoped: opts.scoped } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  }

  if (opts.body !== undefined) {
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/json')
    }
    init.body = JSON.stringify(opts.body)
  }

  if ([...headers.keys()].length > 0) {
    init.headers = headers
  }

  const res = await apiFetch(url, init)
  if (res.status === 431) {
    throw new ApiHttpError(
      `接口 ${url.split('?')[0]} 的请求头或查询地址过大（HTTP 431）`,
      res.status,
      { code: 'REQUEST_HEADERS_TOO_LARGE' },
    )
  }

  let payload: unknown
  try {
    payload = await res.json()
  } catch (error) {
    if (opts.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error
    throw new ApiHttpError(
      `接口 ${url.split('?')[0]} 返回空或无效的 JSON（HTTP ${res.status}），请重试`,
      res.status,
      { code: 'INVALID_JSON_RESPONSE' },
    )
  }

  if (!res.ok) {
    const errBody =
      payload && typeof payload === 'object' ? (payload as { error?: string; code?: string }) : {}
    throw new ApiHttpError(errBody.error || res.statusText, res.status, errBody)
  }

  const shouldValidate = opts.validateResponse ?? isDevOrTestRuntime()
  if (shouldValidate) {
    const parsed = safeParse(contract.response, payload)
    if (!parsed.ok) {
      throw new SchemaValidationError(
        parsed.issues,
        `Response validation failed for ${contract.method} ${contract.path}: ${formatValidationIssues(parsed.issues)}`,
      )
    }
    return parsed.data as ContractResponse<C>
  }

  return payload as ContractResponse<C>
}
