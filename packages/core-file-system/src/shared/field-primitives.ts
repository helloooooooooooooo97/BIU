import type { FieldSpec, FieldType } from '@biu/type-file-system'
import { isTagFieldType } from '@biu/type-file-system'
import type { Locale } from '@biu/public-i18n'
import { AGENT_ACTIVITY_STATE_ORDER, type AgentActivityState } from '@biu/types/session'
import { localizeBuiltinEnumLabel } from './locales/index.ts'

/**
 * Semantic TagChip tones for `/agents` `activityState` matching the mascot status ring
 * (`agent-status-ring.css`) and sidebar status chips (`web/sidebar.css`) while keeping
 * readable light/dark contrast via theme-aware CSS variables.
 */
export const AGENT_ACTIVITY_STATE_TONES: Readonly<Record<AgentActivityState, string>> = {
  working: 'var(--biu-color-ink-blue)',
  waiting: 'var(--biu-color-warning, #f59e0b)',
  review: 'var(--biu-color-ink-green)',
  error: 'var(--biu-color-danger, #ef4444)',
  idle: 'var(--biu-color-ink-gray)',
}

export function isAgentActivityStateField(field: { enum?: readonly string[] } | undefined): boolean {
  const values = field?.enum
  if (!values || values.length !== AGENT_ACTIVITY_STATE_ORDER.length) return false
  return AGENT_ACTIVITY_STATE_ORDER.every((state) => values.includes(state))
}

export function enumDisplayTone(
  field: { enum?: readonly string[] } | undefined,
  value: unknown,
): string | undefined {
  if (!isAgentActivityStateField(field)) return undefined
  const key = String(value ?? '') as AgentActivityState
  return Object.prototype.hasOwnProperty.call(AGENT_ACTIVITY_STATE_TONES, key)
    ? AGENT_ACTIVITY_STATE_TONES[key]
    : undefined
}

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
