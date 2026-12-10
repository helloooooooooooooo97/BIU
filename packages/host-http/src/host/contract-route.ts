import type { ServerResponse } from 'node:http'
import type { RouteContext } from '@biu/types/http'
import {
  formatValidationIssues,
  safeParse,
  type SafeParseResult,
  type SchemaIssue,
} from '@biu/types/api-schema'
import type { ApiContract, ContractBody, ContractQuery } from '@biu/types/api-contracts'

export interface ValidationErrorPayload {
  error: string
  code: 'INVALID_REQUEST'
  issues: SchemaIssue[]
}

export type ValidationErrorTarget =
  | Pick<RouteContext, 'send'>
  | Pick<ServerResponse, 'writeHead' | 'end' | 'writableEnded' | 'destroyed'>

/**
 * Validates a decoded JSON request body against an API contract's `body` schema.
 * When the contract declares no `body` schema, returns `{ ok: true, data: undefined }`.
 */
export function parseContractBody<C extends ApiContract>(
  contract: C,
  rawBody: unknown,
): SafeParseResult<ContractBody<C>> {
  if (!contract.body) {
    return { ok: true, data: undefined as ContractBody<C> }
  }
  return safeParse(contract.body, rawBody) as SafeParseResult<ContractBody<C>>
}

/**
 * Validates query parameters (`URLSearchParams` or plain string map) against
 * an API contract's `query` schema.
 */
export function parseContractQuery<C extends ApiContract>(
  contract: C,
  searchParams: URLSearchParams | Record<string, string | string[] | undefined>,
): SafeParseResult<ContractQuery<C>> {
  if (!contract.query) {
    return { ok: true, data: undefined as ContractQuery<C> }
  }
  const raw: Record<string, unknown> = {}
  if (searchParams instanceof URLSearchParams) {
    for (const [key, value] of searchParams.entries()) {
      if (!(key in raw)) raw[key] = value
    }
  } else {
    for (const [key, value] of Object.entries(searchParams)) {
      if (value === undefined) continue
      raw[key] = Array.isArray(value) ? value[0] : value
    }
  }
  return safeParse(contract.query, raw) as SafeParseResult<ContractQuery<C>>
}

function isRouteSendTarget(target: ValidationErrorTarget): target is Pick<RouteContext, 'send'> {
  return 'send' in target && typeof target.send === 'function'
}

/**
 * Sends a uniform HTTP 400 validation error payload:
 * `{ error, code: 'INVALID_REQUEST', issues }`.
 *
 * Accepts either a `RouteContext` (using `route.send` so CORS/headers are preserved)
 * or a raw Node `ServerResponse`.
 */
export function sendValidationError(
  res: ValidationErrorTarget,
  issues: readonly SchemaIssue[],
  message?: string,
): void {
  const normalizedIssues = issues.map((issue) => ({ path: issue.path, message: issue.message }))
  const payload: ValidationErrorPayload = {
    error: message ?? formatValidationIssues(normalizedIssues),
    code: 'INVALID_REQUEST',
    issues: normalizedIssues,
  }
  if (isRouteSendTarget(res)) {
    res.send(400, payload)
    return
  }
  if (('headersSent' in res && (res as { headersSent?: boolean }).headersSent) || res.writableEnded || res.destroyed) return
  const buf = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(400, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buf.length),
  })
  res.end(buf)
}
