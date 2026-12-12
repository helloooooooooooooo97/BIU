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
import {
  apiFetch,
  ApiHttpError,
  apiJson,
  getApiResponseTraceMeta,
  type ApiFetchOptions,
  type ApiJsonOptions,
} from './api-client.ts'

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
  credentials?: RequestCredentials
  scoped?: boolean
  /**
   * Optional GET deduplication / brief hold cache options forwarded to `apiJson`.
   * Only applies to GET requests without a body.
   */
  dedupe?: ApiJsonOptions
  /**
   * Allow empty or non-JSON bodies on 2xx responses (returns `{}` instead of throwing
   * `INVALID_JSON_RESPONSE`). Useful for void/fire-and-forget mutations.
   */
  allowEmptyResponse?: boolean
  /**
   * Validate decoded JSON response against `contract.response`.
   * Opt-in (defaults to `false`) so partial backend fields in tests never falsely throw.
   */
  validateResponse?: boolean
  /**
   * Validate request `body` / `query` against contract schemas before sending.
   * Defaults to `false`.
   */
  validateRequest?: boolean
  /** Additional RequestInit options forwarded to `apiFetch`. */
  fetchInit?: Omit<ApiFetchOptions, 'method' | 'body' | 'headers' | 'signal' | 'scoped' | 'credentials'>
}

export type CallApiOptions<C extends ApiContract> = CallApiBaseOptions &
  ParamsOption<C> &
  QueryOption<C> &
  BodyOption<C>

type CallApiArgs<C extends ApiContract> =
  {} extends ParamsOption<C> & QueryOption<C> & BodyOption<C>
    ? [opts?: CallApiOptions<C>]
    : [opts: CallApiOptions<C>]

export type CallApiResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: string; body: Record<string, unknown> }

function isRawBodyInit(body: unknown): body is BodyInit {
  if (typeof Blob !== 'undefined' && body instanceof Blob) return true
  if (typeof FormData !== 'undefined' && body instanceof FormData) return true
  if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer) return true
  if (ArrayBuffer.isView(body)) return true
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

type NormalizedCallOpts = CallApiBaseOptions & {
  params?: Record<string, string>
  query?: Record<string, unknown>
  body?: unknown
}

function prepareRequest<C extends ApiContract>(
  contract: C,
  opts: NormalizedCallOpts,
): { url: string; init: ApiFetchOptions } {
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
    ...(opts.credentials !== undefined ? { credentials: opts.credentials } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  }

  if (opts.body !== undefined) {
    if (isRawBodyInit(opts.body)) {
      init.body = opts.body
    } else {
      if (!headers.has('content-type')) {
        headers.set('content-type', 'application/json')
      }
      init.body = JSON.stringify(opts.body)
    }
  }

  if ([...headers.keys()].length > 0) {
    init.headers = headers
  }

  return { url, init }
}

function finalizeResponse<C extends ApiContract>(
  contract: C,
  payload: unknown,
  validateResponse?: boolean,
): ContractResponse<C> {
  if (validateResponse === true) {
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

/**
 * End-to-end typed HTTP API client wrapping `apiFetch` / `apiJson`.
 *
 * - Automatically interpolates `:param` segments and serializes `query` / JSON `body`
 * - Infers exact request (`params`, `query`, `body`) and response types from `contract`
 * - Preserves `ApiHttpError` status and raw error body on non-2xx responses
 * - Supports opt-in `validateResponse` and `validateRequest` schema validation
 */
export async function callApi<C extends ApiContract>(
  contract: C,
  ...args: CallApiArgs<C>
): Promise<ContractResponse<C>> {
  const opts = (args[0] ?? {}) as NormalizedCallOpts
  const { url, init } = prepareRequest(contract, opts)

  if (opts.dedupe && contract.method === 'GET' && init.body === undefined) {
    const payload = await apiJson<unknown>(url, init, opts.dedupe)
    return finalizeResponse(contract, payload, opts.validateResponse)
  }

  const res = await apiFetch(url, init)
  const traceMeta = getApiResponseTraceMeta(res)
  if (res.status === 431) {
    throw new ApiHttpError(
      `接口 ${url.split('?')[0]} 的请求头或查询地址过大（HTTP 431）`,
      res.status,
      { code: 'REQUEST_HEADERS_TOO_LARGE' },
      traceMeta,
    )
  }

  if (res.ok && res.status === 204) {
    return finalizeResponse(contract, {}, opts.validateResponse)
  }

  let payload: unknown
  try {
    payload = await res.json()
  } catch (error) {
    if (opts.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error
    if (res.ok && opts.allowEmptyResponse) {
      return finalizeResponse(contract, {}, opts.validateResponse)
    }
    throw new ApiHttpError(
      `接口 ${url.split('?')[0]} 返回空或无效的 JSON（HTTP ${res.status}），请重试`,
      res.status,
      { code: 'INVALID_JSON_RESPONSE' },
      traceMeta,
    )
  }

  if (!res.ok) {
    const errBody =
      payload && typeof payload === 'object' ? (payload as Record<string, unknown> & { error?: string; code?: string }) : {}
    throw new ApiHttpError(
      typeof errBody.error === 'string' && errBody.error ? errBody.error : res.statusText,
      res.status,
      errBody,
      traceMeta,
    )
  }

  return finalizeResponse(contract, payload, opts.validateResponse)
}

/**
 * Non-throwing typed HTTP API helper that preserves exact HTTP `status`, `error`,
 * and raw error `body` on non-2xx responses.
 */
export async function callApiResult<C extends ApiContract>(
  contract: C,
  ...args: CallApiArgs<C>
): Promise<CallApiResult<ContractResponse<C>>> {
  const opts = (args[0] ?? {}) as NormalizedCallOpts
  const { url, init } = prepareRequest(contract, opts)

  const res = await apiFetch(url, init)
  if (res.status === 431) {
    return {
      ok: false,
      status: res.status,
      error: `接口 ${url.split('?')[0]} 的请求头或查询地址过大（HTTP 431）`,
      body: { code: 'REQUEST_HEADERS_TOO_LARGE' },
    }
  }

  if (res.ok && res.status === 204) {
    return {
      ok: true,
      status: res.status,
      data: finalizeResponse(contract, {}, opts.validateResponse),
    }
  }

  let payload: unknown
  try {
    payload = await res.json()
  } catch (error) {
    if (opts.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: res.statusText || `HTTP ${res.status}`,
        body: {},
      }
    }
    if (opts.allowEmptyResponse) {
      return {
        ok: true,
        status: res.status,
        data: finalizeResponse(contract, {}, opts.validateResponse),
      }
    }
    return {
      ok: false,
      status: res.status,
      error: `接口 ${url.split('?')[0]} 返回空或无效的 JSON（HTTP ${res.status}），请重试`,
      body: { code: 'INVALID_JSON_RESPONSE' },
    }
  }

  if (!res.ok) {
    const errBody = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
    const errMsg = typeof errBody.error === 'string' && errBody.error ? errBody.error : res.statusText
    return {
      ok: false,
      status: res.status,
      error: errMsg,
      body: errBody,
    }
  }

  return {
    ok: true,
    status: res.status,
    data: finalizeResponse(contract, payload, opts.validateResponse),
  }
}
