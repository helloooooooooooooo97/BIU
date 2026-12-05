/**
 * Zod-backed, tree-shakeable, strict TypeScript runtime schema library
 * shared between Host and Web (`@biu/types/api-schema`).
 *
 * Uses `zod/mini` internally to keep the Web bundle minimal while preserving
 * 100% API compatibility and exposing JSON Schema export via `toJsonSchema`.
 */

import {
  array as zArray,
  boolean as zBoolean,
  enum as zEnum,
  int as zInt,
  literal as zLiteral,
  looseObject as zLooseObject,
  maximum as zMaximum,
  maxLength as zMaxLength,
  minimum as zMinimum,
  minLength as zMinLength,
  nullable as zNullable,
  number as zNumber,
  object as zObject,
  optional as zOptional,
  pipe as zPipe,
  record as zRecord,
  refine as zRefine,
  regex as zRegex,
  strictObject as zStrictObject,
  string as zString,
  toJSONSchema as zToJSONSchema,
  transform as zTransform,
  trim as zTrim,
  union as zUnion,
  unknown as zUnknown,
  type core as zCore,
  type ZodMiniType,
} from 'zod/mini'

export interface SchemaIssue {
  path: string
  message: string
}

export type SafeParseResult<T> = { ok: true; data: T } | { ok: false; issues: SchemaIssue[] }

export function formatValidationIssues(issues: readonly SchemaIssue[]): string {
  if (!issues.length) return 'Invalid request payload'
  return issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ')
}

export class SchemaValidationError extends Error {
  readonly code = 'INVALID_REQUEST' as const
  readonly issues: SchemaIssue[]
  constructor(issues: SchemaIssue[], message?: string) {
    super(message ?? formatValidationIssues(issues))
    this.name = 'SchemaValidationError'
    this.issues = issues
  }
}

export interface Schema<T = unknown> {
  readonly kind: string
  readonly _output?: T
  readonly _zod: ZodMiniType<T>
  parse(input: unknown, path?: string): SafeParseResult<T>
}

export interface OptionalSchema<T = unknown> extends Schema<T | undefined> {
  readonly _optional: true
}

export type Infer<S> = S extends Schema<infer T> ? T : never

type OptionalKeys<Shape extends Record<string, Schema<unknown>>> = {
  [K in keyof Shape]: Shape[K] extends OptionalSchema<unknown> ? K : never
}[keyof Shape]
type RequiredKeys<Shape extends Record<string, Schema<unknown>>> = Exclude<keyof Shape, OptionalKeys<Shape>>
type Prettify<T> = { [K in keyof T]: T[K] } & {}

export type ObjectOutput<Shape extends Record<string, Schema<unknown>>> = Prettify<
  { [K in RequiredKeys<Shape>]: Infer<Shape[K]> } & {
    [K in OptionalKeys<Shape>]?: Exclude<Infer<Shape[K]>, undefined>
  }
>

export interface StringSchemaOptions {
  minLength?: number
  maxLength?: number
  nonEmpty?: boolean
  trim?: boolean
  pattern?: RegExp
}
export interface NumberSchemaOptions {
  min?: number
  max?: number
  int?: boolean
  coerce?: boolean
}
export interface BooleanSchemaOptions {
  coerce?: boolean
}
export interface ArraySchemaOptions {
  minLength?: number
  maxLength?: number
}
export interface ObjectSchemaOptions {
  strict?: boolean
  passthrough?: boolean
}

export type JsonSchemaOptions = zCore.ToJSONSchemaParams
export type JsonSchema = zCore.JSONSchema.BaseSchema

interface RawZodIssue {
  readonly code: string
  readonly path: readonly PropertyKey[]
  readonly message?: string
  readonly keys?: readonly string[]
}

function formatIssuePath(basePath: string, segments: readonly PropertyKey[]): string {
  let out = basePath
  for (const seg of segments) {
    if (typeof seg === 'number') {
      out = `${out}[${seg}]`
    } else {
      const key = String(seg)
      out = out ? `${out}.${key}` : key
    }
  }
  return out
}

function normalizeZodIssues(rawIssues: readonly RawZodIssue[], basePath: string): SchemaIssue[] {
  const issues: SchemaIssue[] = []
  const invalidTypePaths = new Set<string>()
  for (const issue of rawIssues) {
    if (issue.code === 'unrecognized_keys' && Array.isArray(issue.keys)) {
      for (const key of issue.keys) {
        issues.push({
          path: formatIssuePath(basePath, [...issue.path, key]),
          message: 'unrecognized key',
        })
      }
      continue
    }
    const path = formatIssuePath(basePath, issue.path)
    if (issue.code === 'invalid_type') {
      if (invalidTypePaths.has(path)) continue
      invalidTypePaths.add(path)
    } else if (invalidTypePaths.has(path)) {
      continue
    }
    issues.push({ path, message: issue.message || 'Invalid input' })
  }
  return issues
}

function wrapZod<T>(kind: string, zodSchema: ZodMiniType<T>): Schema<T> {
  return {
    kind,
    _zod: zodSchema,
    parse(input, path = ''): SafeParseResult<T> {
      const res = zodSchema.safeParse(input)
      if (res.success) return { ok: true, data: res.data }
      return {
        ok: false,
        issues: normalizeZodIssues(res.error.issues as readonly RawZodIssue[], path),
      }
    },
  }
}

export function string(opts?: StringSchemaOptions): Schema<string> {
  const checks: Array<Parameters<ReturnType<typeof zString>['check']>[number]> = []
  if (opts?.trim) checks.push(zTrim())
  if (opts?.nonEmpty) {
    checks.push(zRefine((v) => v.trim().length > 0, { error: 'must not be empty', abort: true }))
    if (opts.minLength === undefined) {
      checks.push(zMinLength(1, { error: 'must not be empty', abort: true }))
    }
  }
  if (opts?.minLength !== undefined) {
    checks.push(zMinLength(opts.minLength, { error: `expected length >= ${opts.minLength}`, abort: true }))
  }
  if (opts?.maxLength !== undefined) {
    checks.push(zMaxLength(opts.maxLength, { error: `expected length <= ${opts.maxLength}`, abort: true }))
  }
  if (opts?.pattern) {
    checks.push(zRegex(opts.pattern, { error: `must match pattern ${opts.pattern}`, abort: true }))
  }
  const base = zString({ error: 'expected string' })
  const zodSchema = checks.length ? base.check(...checks) : base
  return wrapZod('string', zodSchema)
}

export function number(opts?: NumberSchemaOptions): Schema<number> {
  const checks: Array<Parameters<ReturnType<typeof zNumber>['check']>[number]> = []
  if (opts?.min !== undefined) {
    checks.push(zMinimum(opts.min, { error: `expected >= ${opts.min}`, abort: true }))
  }
  if (opts?.max !== undefined) {
    checks.push(zMaximum(opts.max, { error: `expected <= ${opts.max}`, abort: true }))
  }
  const base = opts?.int
    ? zInt({ error: (iss) => (iss.expected === 'int' ? 'expected integer' : 'expected finite number') })
    : zNumber({ error: 'expected finite number' })
  const checked = checks.length ? base.check(...checks) : base
  const zodSchema = opts?.coerce
    ? zPipe(
        zTransform((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v)),
        checked,
      )
    : checked
  return wrapZod('number', zodSchema)
}

export function boolean(opts?: BooleanSchemaOptions): Schema<boolean> {
  const base = zBoolean({ error: 'expected boolean' })
  const zodSchema = opts?.coerce
    ? zPipe(
        zTransform((v) => {
          if (typeof v === 'string') {
            if (v === 'true' || v === '1') return true
            if (v === 'false' || v === '0') return false
          }
          return v
        }),
        base,
      )
    : base
  return wrapZod('boolean', zodSchema)
}

export function literal<const T extends string | number | boolean | null>(expected: T): Schema<T> {
  return wrapZod('literal', zLiteral(expected, { error: `expected literal ${JSON.stringify(expected)}` }))
}

export function enumSchema<const T extends readonly [string, ...string[]]>(values: T): Schema<T[number]> {
  const label = values.map((v) => JSON.stringify(v)).join(' | ')
  return wrapZod('enum', zEnum(values, { error: `expected one of ${label}` }))
}

export function union<const T extends readonly [Schema<unknown>, ...Schema<unknown>[]]>(
  schemas: T,
): Schema<Infer<T[number]>> {
  const zodSchemas = schemas.map((item) => item._zod) as [ZodMiniType<unknown>, ...ZodMiniType<unknown>[]]
  return wrapZod(
    'union',
    zUnion(zodSchemas, {
      error: `expected value matching one of ${schemas.length} union branches`,
    }) as ZodMiniType<Infer<T[number]>>,
  )
}

export function array<T>(item: Schema<T>, opts?: ArraySchemaOptions): Schema<T[]> {
  const checks: Array<Parameters<ReturnType<typeof zArray<ZodMiniType<T>>>['check']>[number]> = []
  if (opts?.minLength !== undefined) {
    checks.push(zMinLength(opts.minLength, { error: `expected at least ${opts.minLength} items`, abort: true }))
  }
  if (opts?.maxLength !== undefined) {
    checks.push(zMaxLength(opts.maxLength, { error: `expected at most ${opts.maxLength} items`, abort: true }))
  }
  const base = zArray(item._zod, { error: 'expected array' })
  const zodSchema = checks.length ? base.check(...checks) : base
  return wrapZod('array', zodSchema)
}

export function record<V>(valueSchema: Schema<V>): Schema<Record<string, V>> {
  return wrapZod('record', zRecord(zString(), valueSchema._zod, { error: 'expected object' }))
}

export function object<Shape extends Record<string, Schema<unknown>>>(
  shape: Shape,
  opts?: ObjectSchemaOptions,
): Schema<ObjectOutput<Shape>> {
  const zodShape: Record<string, ZodMiniType<unknown>> = {}
  for (const [key, field] of Object.entries(shape)) {
    zodShape[key] = field._zod
  }
  const zodSchema = opts?.strict
    ? zStrictObject(zodShape, { error: 'expected object' })
    : opts?.passthrough
      ? zLooseObject(zodShape, { error: 'expected object' })
      : zObject(zodShape, { error: 'expected object' })
  return wrapZod('object', zodSchema as ZodMiniType<ObjectOutput<Shape>>)
}

export function optional<T>(inner: Schema<T>): OptionalSchema<T> {
  return {
    ...wrapZod('optional', zOptional(inner._zod)),
    _optional: true,
  }
}

export function nullable<T>(inner: Schema<T>): Schema<T | null> {
  return wrapZod('nullable', zNullable(inner._zod))
}

export function unknown(): Schema<unknown> {
  return wrapZod('unknown', zUnknown())
}

export function safeParse<T>(schema: Schema<T>, input: unknown): SafeParseResult<T> {
  return schema.parse(input, '')
}

export function parse<T>(schema: Schema<T>, input: unknown): T {
  const result = schema.parse(input, '')
  if (!result.ok) throw new SchemaValidationError(result.issues)
  return result.data
}

/**
 * Exports a `@biu/types/api-schema` schema as a standard JSON Schema object via Zod v4 `toJSONSchema`.
 */
export function toJsonSchema<T>(schema: Schema<T>, opts?: JsonSchemaOptions): JsonSchema {
  return zToJSONSchema(schema._zod, {
    unrepresentable: 'any',
    ...opts,
  })
}

export const s = {
  string,
  number,
  boolean,
  literal,
  enum: enumSchema,
  union,
  array,
  record,
  object,
  optional,
  nullable,
  unknown,
} as const
