/**
 * Shared contract builder, type helpers, and query coercion primitives.
 *
 * Strictly leaf-level: imports only `../http.ts` and `../api-schema.ts`.
 */

import * as z from 'zod/mini'
import type { Infer, Schema } from '../api-schema.ts'
import type { Method } from '../http.ts'

export type ExtractPathParams<Path extends string> =
  Path extends `${string}:${infer Param}/${infer Rest}`
    ? Param | ExtractPathParams<`/${Rest}`>
    : Path extends `${string}:${infer Param}`
      ? Param
      : never

export type PathParams<Path extends string> = [ExtractPathParams<Path>] extends [never]
  ? undefined
  : Record<ExtractPathParams<Path>, string>

export interface ApiContract<
  TMethod extends Method = Method,
  TPath extends string = string,
  TQuery extends Schema<unknown> | undefined = Schema<unknown> | undefined,
  TBody extends Schema<unknown> | undefined = Schema<unknown> | undefined,
  TResponse extends Schema<unknown> = Schema<unknown>,
> {
  readonly method: TMethod
  readonly path: TPath
  readonly query?: TQuery
  readonly body?: TBody
  readonly response: TResponse
}

export type ContractQuery<C> = C extends ApiContract<
  Method,
  string,
  infer Q,
  Schema<unknown> | undefined,
  Schema<unknown>
>
  ? Q extends Schema<unknown>
    ? Infer<Q>
    : undefined
  : never

export type ContractBody<C> = C extends ApiContract<
  Method,
  string,
  Schema<unknown> | undefined,
  infer B,
  Schema<unknown>
>
  ? B extends Schema<unknown>
    ? Infer<B>
    : undefined
  : never

export type ContractResponse<C> = C extends ApiContract<
  Method,
  string,
  Schema<unknown> | undefined,
  Schema<unknown> | undefined,
  infer R
>
  ? Infer<R>
  : never

export type ContractParams<C> = C extends ApiContract<
  Method,
  infer P,
  Schema<unknown> | undefined,
  Schema<unknown> | undefined,
  Schema<unknown>
>
  ? PathParams<P>
  : never

export function defineApiContract<
  const TMethod extends Method,
  const TPath extends string,
  TQuery extends Schema<unknown> | undefined = undefined,
  TBody extends Schema<unknown> | undefined = undefined,
  TResponse extends Schema<unknown> = Schema<unknown>,
>(spec: {
  readonly method: TMethod
  readonly path: TPath
  readonly query?: TQuery
  readonly body?: TBody
  readonly response: TResponse
}): ApiContract<TMethod, TPath, TQuery, TBody, TResponse> {
  return Object.freeze({ ...spec })
}

export const queryInt = (min: number) =>
  z.pipe(
    z.transform((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v)),
    z.int().check(z.minimum(min)),
  )

export const queryBool = z.pipe(
  z.transform((v) => (v === 'true' || v === '1' ? true : v === 'false' || v === '0' ? false : v)),
  z.boolean(),
)
