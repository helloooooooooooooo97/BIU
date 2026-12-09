import type { FieldSpec, FieldType } from '@biu/type-file-system'
import { isTagFieldType } from '@biu/type-file-system'
import type { Locale } from '@biu/public-i18n'
import { localizeBuiltinEnumLabel } from './locales/index.ts'

export function resolveFieldType(field: FieldSpec): FieldType {
  if (isTagFieldType(field.type)) return 'tag'
  if (field.type === 'string[]') return 'multi-select'
  if (field.type === 'string' && field.enum?.length) return 'select'
  if (field.type === 'number' && field.format === 'datetime') return 'datetime'
  if (
    field.type === 'string' &&
    (field.format === 'url' ||
      field.format === 'image' ||
      field.format === 'attachment' ||
      field.format === 'document' ||
      field.format === 'file')
  ) {
    return field.format
  }
  return field.type
}

export function enumDisplayLabel(field: FieldSpec | undefined, value: unknown, locale?: Locale) {
  const key = String(value ?? '')
  return localizeBuiltinEnumLabel(field, key, locale) ?? (field?.enumLabels?.[key] || key)
}

export function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean)
  if (typeof value === 'string' && value.trim()) {
    return value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  }
  return []
}
