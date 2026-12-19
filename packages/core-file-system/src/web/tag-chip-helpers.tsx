import type { ReactNode } from 'react'
import { normalizeSchemaValue, type CollectionSchemaPack, type FieldType } from '@biu/type-file-system'
import { TagIcon } from '@heroicons/react/24/outline'
import { RecordIconView } from '@biu/biu-ui/record-icon'
import { TagChip, TagChips, tagTone } from '@biu/biu-ui/tag-chip'
import { TAGS_COLLECTION_PATH } from './database-path.ts'
import { FieldGlyph } from './field-glyph.tsx'
import { jumpTag, tagLabel } from './tag-catalog.ts'
import { peekRecord } from './view-storage.ts'

export const schemaTagTone = tagTone

export function tagChipIcon(id: string) {
  const emoji = peekRecord(TAGS_COLLECTION_PATH, id)?.emoji?.trim()
  if (emoji) return <RecordIconView value={emoji} className="fsdb-record-emoji" />
  return <TagIcon aria-hidden className="size-3.5" />
}

export function tagPropertyCount(tag: { fields?: Array<{ deleted?: boolean }> } | undefined) {
  return (tag?.fields ?? []).filter((field) => !field.deleted).length
}

export function tagChipLabel(
  tag: { id?: string; label?: string; fields?: Array<{ deleted?: boolean }> } | undefined,
  fallback = '',
) {
  const name = String(tag?.label || tagLabel(fallback || tag?.id || '') || fallback || tag?.id || '').trim()
  if (!name) return fallback
  return `${name} ${tagPropertyCount(tag)}`
}

export function SchemaChip({
  id,
  label,
  onRemove,
  onClick,
  active,
  icon,
}: {
  id: string
  label: string
  onRemove?: () => void
  onClick?: () => void
  active?: boolean
  icon?: ReactNode
}) {
  return (
    <TagChip
      id={id}
      label={label}
      icon={icon ?? tagChipIcon(id)}
      onRemove={onRemove}
      onClick={onClick}
      active={active}
    />
  )
}

/** 标签「属性」列：和详情里一样，一个字段一枚带类型图标的标签。 */
export function TagFieldChips({ value }: { value: unknown }) {
  let listed: unknown = value
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return null
    try {
      listed = JSON.parse(text)
    } catch {
      return null
    }
  }
  if (!Array.isArray(listed)) return null
  const fields = listed.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return []
    const row = item as Record<string, unknown>
    if (row.deleted === true) return []
    const label = String(row.label ?? row.key ?? '').trim()
    if (!label) return []
    const type = String(row.type ?? 'string') as FieldType
    return [{ key: String(row.key ?? label), type, label }]
  })
  if (!fields.length) return null
  return (
    <TagChips>
      {fields.map((field) => (
        <SchemaChip key={field.key} id={field.key} label={field.label} icon={<FieldGlyph kind={field.type} />} />
      ))}
    </TagChips>
  )
}

export function SchemaChips({
  value,
  tags,
  onOpen,
}: {
  value: unknown
  tags: CollectionSchemaPack[]
  onOpen?: (id: string) => void
}) {
  const parsed = normalizeSchemaValue(value)
  if (!parsed.tags.length) return null
  const byId = new Map(tags.map((tag) => [tag.id, tag]))
  return (
    <TagChips>
      {parsed.tags.map((id) => (
        <SchemaChip key={id} id={id} label={tagChipLabel(byId.get(id), id)} onClick={() => jumpTag(id, onOpen)} />
      ))}
    </TagChips>
  )
}
