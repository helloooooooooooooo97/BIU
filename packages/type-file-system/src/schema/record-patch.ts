import {
  asAttachmentList,
  asHttpHref,
  asImageSrcList,
  asPerson,
  asPersonList,
  type FieldSpec,
} from './field-values.ts'
import { isTagFieldType, normalizeSchemaValue, type CollectionSchemaPack } from './schema-pack.ts'
import type { CollectionSchema } from './collection.ts'

function sandboxStringList(value: unknown) {
  if (value == null || value === '') return []
  if (Array.isArray(value)) return value.map((item) => String(item)).filter((item) => item !== '')
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return []
    if (text.startsWith('[')) {
      try {
        const parsed = JSON.parse(text) as unknown
        if (Array.isArray(parsed)) return parsed.map((item) => String(item)).filter((item) => item !== '')
      } catch {
        /* csv */
      }
    }
    return text.split(',').map((item) => item.trim()).filter(Boolean)
  }
  return [String(value)]
}

function sandboxFieldKind(field: FieldSpec) {
  if (field.type === 'string[]') return 'multi-select'
  if (field.type === 'string' && field.enum?.length) return 'select'
  if (field.format && field.type === 'string') return field.format
  return field.type
}

/** Same writability rule as db update: must be explicitly writable and not computed. */
export function fieldIsWritable(field: FieldSpec | undefined) {
  return Boolean(field && field.writable && !field.computed)
}

/** 自定义属性的存储 key 常是数字 id；显示名在 label。按 key 或 label 找字段。 */
export function matchSchemaField<T extends { key: string; label?: string; deleted?: boolean }>(
  fields: readonly T[] | undefined,
  name: string,
): T | undefined {
  const want = String(name ?? '').trim()
  if (!want) return undefined
  const list = (fields ?? []).filter((item) => !item.deleted)
  const byKey = list.find((item) => item.key === want)
  if (byKey) return byKey
  const byLabel = list.find((item) => String(item.label ?? '').trim() === want)
  if (byLabel) return byLabel
  const lower = want.toLowerCase()
  return list.find((item) => String(item.label ?? item.key).trim().toLowerCase() === lower)
}

export function resolveSchemaFieldKey(
  fields: ReadonlyArray<{ key: string; label?: string; deleted?: boolean }> | CollectionSchema | undefined,
  name: string,
) {
  const list = !fields
    ? []
    : Array.isArray(fields)
      ? fields
      : Object.entries((fields as CollectionSchema).fields ?? {}).map(([key, field]) => ({ key, label: field.label }))
  return matchSchemaField(list, name)?.key ?? String(name ?? '').trim()
}

function coerceSandboxValue(field: FieldSpec, value: unknown): unknown {
  const kind = sandboxFieldKind(field)
  if (kind === 'boolean') return value === true || value === 'true'
  if (kind === 'multi-select') {
    const list = sandboxStringList(value)
    if (field.enum?.length && list.some((item) => !field.enum!.includes(item))) throw new Error('value not in enum')
    return list
  }
  if (kind === 'select') {
    const selected = String(value ?? '')
    if (selected && field.enum?.length && !field.enum.includes(selected)) throw new Error('value not in enum')
    return selected
  }
  if (kind === 'number' || kind === 'datetime') {
    if (value == null || value === '') return null
    const n = Number(value)
    if (!Number.isFinite(n)) throw new Error(`expected ${kind}`)
    return n
  }
  if (kind === 'url') {
    if (value == null || value === '') return ''
    const href = asHttpHref(value)
    if (!href) throw new Error('expected url')
    return href
  }
  if (kind === 'person') {
    if (value == null || value === '') return field.multiple ? [] : null
    if (field.multiple) return asPersonList(value)
    const person = asPerson(value)
    if (!person) throw new Error('expected person')
    return person
  }
  if (kind === 'ref') {
    if (value == null || value === '') return ''
    if (Array.isArray(value)) return String(value[0] ?? '').trim()
    return String(value).trim()
  }
  if (kind === 'multi-ref') {
    return [...new Set(sandboxStringList(value).map((item) => item.trim()).filter(Boolean))]
  }
  if (kind === 'image') {
    if (value == null || value === '') return ''
    const list = asImageSrcList(value)
    if (!list.length) throw new Error('expected image')
    return list.length === 1 ? list[0] : list
  }
  if (kind === 'attachment' || kind === 'document') {
    if (value == null || value === '') return ''
    const list = asAttachmentList(value)
    if (!list.length) return ''
    return list.length === 1 ? list[0] : list
  }
  if (kind === 'file') {
    if (value == null) return null
    if (value === '') return ''
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
    if (typeof value === 'object') return value
    throw new Error('expected file')
  }
  if (kind === 'action') return value == null ? '' : value
  if (isTagFieldType(kind)) return normalizeSchemaValue(value)
  if (Array.isArray(value)) return JSON.stringify(value)
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>
    if (typeof rec.agentId === 'string' || typeof rec.sessionId === 'string' || rec.kind === 'agent' || rec.kind === 'user') return value
    return JSON.stringify(value)
  }
  return String(value ?? '')
}

export function sanitizeRecordPatch(schema: CollectionSchema, patch: unknown): Record<string, unknown> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('patch values must be an object')
  const bag = patch as Record<string, unknown>
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(bag)) {
    if (key === 'id' || key === 'ID') throw new Error('field not writable: id')
    const resolved = resolveSchemaFieldKey(schema, key)
    const field = schema.fields[resolved]
    if (!field) {
      const keys = Object.entries(schema.fields)
        .filter(([, item]) => fieldIsWritable(item))
        .map(([item, spec]) => (spec.label && spec.label !== item ? `${spec.label} (${item})` : item))
      throw new Error(`unknown field: ${key}. writable: ${keys.length ? keys.join(', ') : '(none)'}`)
    }
    if (!fieldIsWritable(field)) throw new Error(`field not writable: ${resolved}`)
    next[resolved] = coerceSandboxValue(field, value)
  }
  return next
}

export function sanitizeTagValuesPatch(pack: CollectionSchemaPack, values: unknown): Record<string, unknown> {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('patch values must be an object')
  const bag = values as Record<string, unknown>
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(bag)) {
    const want = String(key ?? '').trim()
    const field = pack.fields.find((item) => !item.deleted && (item.key === want || item.label === want))
    if (!field) throw new Error(`unknown tag field: ${key}`)
    if (!fieldIsWritable(field)) throw new Error(`field not writable: ${field.key}`)
    next[field.key] = coerceSandboxValue(field, value)
  }
  return next
}
