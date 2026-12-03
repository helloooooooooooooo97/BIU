/**
 * Zero-dependency, tree-shakeable, strict TypeScript runtime schema library
 * shared between Host and Web (`@biu/types/api-schema`).
 */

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

const ok = <T>(data: T): SafeParseResult<T> => ({ ok: true, data })
const fail = <T = never>(path: string, message: string): SafeParseResult<T> => ({ ok: false, issues: [{ path, message }] })
const joinPath = (base: string, key: string): string => (base ? `${base}.${key}` : key)
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function string(opts?: StringSchemaOptions): Schema<string> {
  return {
    kind: 'string',
    parse(input, path = '') {
      if (typeof input !== 'string') return fail(path, 'expected string')
      const value = opts?.trim ? input.trim() : input
      if (opts?.nonEmpty && value.trim().length === 0) return fail(path, 'must not be empty')
      if (opts?.minLength !== undefined && value.length < opts.minLength) return fail(path, `expected length >= ${opts.minLength}`)
      if (opts?.maxLength !== undefined && value.length > opts.maxLength) return fail(path, `expected length <= ${opts.maxLength}`)
      if (opts?.pattern && !opts.pattern.test(value)) return fail(path, `must match pattern ${opts.pattern}`)
      return ok(value)
    },
  }
}

export function number(opts?: NumberSchemaOptions): Schema<number> {
  return {
    kind: 'number',
    parse(input, path = '') {
      const value = opts?.coerce && typeof input === 'string' && input.trim() !== '' ? Number(input) : input
      if (typeof value !== 'number' || !Number.isFinite(value)) return fail(path, 'expected finite number')
      if (opts?.int && !Number.isInteger(value)) return fail(path, 'expected integer')
      if (opts?.min !== undefined && value < opts.min) return fail(path, `expected >= ${opts.min}`)
      if (opts?.max !== undefined && value > opts.max) return fail(path, `expected <= ${opts.max}`)
      return ok(value)
    },
  }
}

export function boolean(opts?: BooleanSchemaOptions): Schema<boolean> {
  return {
    kind: 'boolean',
    parse(input, path = '') {
      if (typeof input === 'boolean') return ok(input)
      if (opts?.coerce && typeof input === 'string') {
        if (input === 'true' || input === '1') return ok(true)
        if (input === 'false' || input === '0') return ok(false)
      }
      return fail(path, 'expected boolean')
    },
  }
}

export function literal<const T extends string | number | boolean | null>(expected: T): Schema<T> {
  return {
    kind: 'literal',
    parse: (input, path = '') => (input === expected ? ok(expected) : fail(path, `expected literal ${JSON.stringify(expected)}`)),
  }
}

export function enumSchema<const T extends readonly [string, ...string[]]>(values: T): Schema<T[number]> {
  const allowed = new Set<string>(values)
  const label = values.map((v) => JSON.stringify(v)).join(' | ')
  return {
    kind: 'enum',
    parse: (input, path = '') =>
      typeof input === 'string' && allowed.has(input) ? ok(input as T[number]) : fail(path, `expected one of ${label}`),
  }
}

export function union<const T extends readonly [Schema<unknown>, ...Schema<unknown>[]]>(schemas: T): Schema<Infer<T[number]>> {
  return {
    kind: 'union',
    parse(input, path = '') {
      for (const branch of schemas) {
        const res = branch.parse(input, path)
        if (res.ok) return res as SafeParseResult<Infer<T[number]>>
      }
      return fail(path, `expected value matching one of ${schemas.length} union branches`)
    },
  }
}

export function array<T>(item: Schema<T>, opts?: ArraySchemaOptions): Schema<T[]> {
  return {
    kind: 'array',
    parse(input, path = '') {
      if (!Array.isArray(input)) return fail(path, 'expected array')
      if (opts?.minLength !== undefined && input.length < opts.minLength) return fail(path, `expected at least ${opts.minLength} items`)
      if (opts?.maxLength !== undefined && input.length > opts.maxLength) return fail(path, `expected at most ${opts.maxLength} items`)
      const out: T[] = []
      const issues: SchemaIssue[] = []
      for (let i = 0; i < input.length; i += 1) {
        const res = item.parse(input[i], `${path}[${i}]`)
        if (res.ok) out.push(res.data)
        else issues.push(...res.issues)
      }
      return issues.length ? { ok: false, issues } : ok(out)
    },
  }
}

export function record<V>(valueSchema: Schema<V>): Schema<Record<string, V>> {
  return {
    kind: 'record',
    parse(input, path = '') {
      if (!isPlainObject(input)) return fail(path, 'expected object')
      const out: Record<string, V> = {}
      const issues: SchemaIssue[] = []
      for (const [k, v] of Object.entries(input)) {
        const res = valueSchema.parse(v, joinPath(path, k))
        if (res.ok) out[k] = res.data
        else issues.push(...res.issues)
      }
      return issues.length ? { ok: false, issues } : ok(out)
    },
  }
}

export function object<Shape extends Record<string, Schema<unknown>>>(
  shape: Shape,
  opts?: ObjectSchemaOptions,
): Schema<ObjectOutput<Shape>> {
  const keys = Object.keys(shape)
  const keySet = new Set(keys)
  return {
    kind: 'object',
    parse(input, path = '') {
      if (!isPlainObject(input)) return fail(path, 'expected object')
      const out: Record<string, unknown> = {}
      const issues: SchemaIssue[] = []
      for (const key of keys) {
        const res = shape[key]!.parse(input[key], joinPath(path, key))
        if (res.ok) {
          if (res.data !== undefined || Object.prototype.hasOwnProperty.call(input, key)) out[key] = res.data
        } else issues.push(...res.issues)
      }
      if (opts?.strict || opts?.passthrough) {
        for (const key of Object.keys(input)) {
          if (keySet.has(key)) continue
          if (opts.strict) issues.push({ path: joinPath(path, key), message: 'unrecognized key' })
          else out[key] = input[key]
        }
      }
      return issues.length ? { ok: false, issues } : ok(out as ObjectOutput<Shape>)
    },
  }
}

export function optional<T>(inner: Schema<T>): OptionalSchema<T> {
  return { kind: 'optional', _optional: true, parse: (input, path = '') => (input === undefined ? ok(undefined) : inner.parse(input, path)) }
}

export function nullable<T>(inner: Schema<T>): Schema<T | null> {
  return { kind: 'nullable', parse: (input, path = '') => (input === null ? ok(null) : inner.parse(input, path)) }
}

export function unknown(): Schema<unknown> {
  return { kind: 'unknown', parse: (input) => ok(input) }
}

export function safeParse<T>(schema: Schema<T>, input: unknown): SafeParseResult<T> {
  return schema.parse(input, '')
}

export function parse<T>(schema: Schema<T>, input: unknown): T {
  const result = schema.parse(input, '')
  if (!result.ok) throw new SchemaValidationError(result.issues)
  return result.data
}

export const s = {
  string, number, boolean, literal, enum: enumSchema, union, array, record, object, optional, nullable, unknown,
} as const
