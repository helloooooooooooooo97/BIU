/**
 * Tree-shakeable Zod v4 (`zod/mini`) runtime schema facade shared between Host and Web (`@biu/types/api-schema`).
 */

import * as z from 'zod/mini'

export { z }
export type Schema<T = unknown> = z.ZodMiniType<T>
export type Infer<S extends z.ZodMiniType> = z.infer<S>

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

export function formatIssuePath(segments: readonly PropertyKey[]): string {
  return segments.reduce<string>(
    (out, seg) => (typeof seg === 'number' ? `${out}[${seg}]` : out ? `${out}.${String(seg)}` : String(seg)),
    '',
  )
}

export function safeParse<T>(schema: z.ZodMiniType<T>, input: unknown): SafeParseResult<T> {
  const res = schema.safeParse(input)
  if (res.success) return { ok: true, data: res.data }
  return {
    ok: false,
    issues: res.error.issues.map((i) => ({
      path: formatIssuePath(i.path),
      message: i.message || 'Invalid input',
    })),
  }
}

export function parse<T>(schema: z.ZodMiniType<T>, input: unknown): T {
  const res = safeParse(schema, input)
  if (!res.ok) throw new SchemaValidationError(res.issues)
  return res.data
}

export function toJsonSchema<T>(schema: z.ZodMiniType<T>, opts?: z.core.ToJSONSchemaParams) {
  return z.toJSONSchema(schema, { unrepresentable: 'any', ...opts })
}
