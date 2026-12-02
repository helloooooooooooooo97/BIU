import {
  fieldIsWritable,
  pruneSchemaValue,
  type CollectionSchema,
  type DbRecord,
} from '@biu/type-file-system'
import { loadTags } from './tag-catalog.ts'

const SOURCE_FIELD_SKIP = new Set(['emoji', 'file', 'tablePath', 'sourceId'])
const SOURCE_VIEW_KEYS = ['views', 'propViews', 'layouts'] as const
const SOURCE_VIEW_KEY_SET = new Set<string>(SOURCE_VIEW_KEYS)

/** 库里有的列是 JSON 字符串（如标签 fields），源码里展开成对象，避免二次转义。 */
export function reviveJsonValue(value: unknown): unknown {
  if (typeof value === 'string') {
    const text = value.trim()
    if (
      (text.startsWith('{') && text.endsWith('}')) ||
      (text.startsWith('[') && text.endsWith(']'))
    ) {
      try {
        return reviveJsonValue(JSON.parse(text) as unknown)
      } catch {
        return value
      }
    }
    return value
  }
  if (Array.isArray(value)) return value.map(reviveJsonValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, next]) => [key, reviveJsonValue(next)]),
    )
  }
  return value
}

function sourceFields(schema?: CollectionSchema) {
  return Object.entries(schema?.fields ?? {})
    .filter(([key, field]) => !SOURCE_FIELD_SKIP.has(key) && key !== schema?.contentField && field.type !== 'file')
    .map(([key, field]) => ({
      key,
      type: field.type,
      label: field.label ?? key,
      writable: fieldIsWritable(field),
      spec: field,
    }))
}

export function recordPropSourceText(record: DbRecord, schema?: CollectionSchema) {
  const bag: Record<string, unknown> = {}
  for (const field of sourceFields(schema)) {
    if (!(field.key in record) && !SOURCE_VIEW_KEY_SET.has(field.key)) continue
    const raw = field.key in record ? reviveJsonValue(record[field.key]) : []
    bag[field.key] = field.type === 'tag' ? pruneSchemaValue(raw, loadTags()) : raw
  }
  for (const key of SOURCE_VIEW_KEYS) {
    if (key in bag) continue
    bag[key] = key in record ? reviveJsonValue(record[key]) : []
  }
  return JSON.stringify(bag, null, 2)
}
