import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  normalizeSchemaValue,
  retagSchemaValue,
  type AtomicFieldType,
  type CollectionSchemaPack,
  type DbRecord,
  type FieldType,
  type SchemaFieldValue,
  type SchemaPackField,
} from '@biu/type-file-system'
import {
  ArchiveBoxIcon,
  ArrowUturnLeftIcon,
  ChevronDownIcon,
  ClipboardDocumentIcon,
  TrashIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline'
import { TagChips } from '@biu/biu-ui'
import { useT } from '@biu/public-i18n/react'
import { FS_NAMESPACE } from './locales/index.ts'
import {
  SchemaChip,
  SchemaChips,
  TagFieldChips,
  schemaTagTone,
  tagChipIcon,
  tagChipLabel,
  tagPropertyCount,
} from './tag-chip-helpers.tsx'
export {
  SchemaChip,
  SchemaChips,
  TagFieldChips,
  schemaTagTone,
  tagChipIcon,
  tagChipLabel,
  tagPropertyCount,
}
import { DefaultCell, FieldGlyph } from './fsdb-cells.tsx'
import { FieldValuePop } from './field-value-pop.tsx'
import {
  AddProperty,
  SchemaPropName,
  TYPE_LABEL,
  TagPackEditor,
  TypeMenu,
  fieldTypeLabel,
  persistPack,
  restoreArchivedField,
  softDeleteField,
  updateFieldType,
} from './tag-pack-editor.tsx'
export { AddProperty, TYPE_LABEL, TagPackEditor, TypeMenu, fieldTypeLabel }
import {
  adaptTagFieldValue,
  formatRawValuePreview,
  inferPackFieldType,
  isLossyFieldTypeChange,
  orphanPackEntries,
  retainArchivedSchemaValue,
} from './fields.ts'
import { createTag, tagFieldLabelOk, tagLabel, jumpTag, loadTags, registerTagFieldKey, subscribeTags } from './tag-catalog.ts'
import { TAG_DETAIL_TAB_EVENT, emitFsdbEvent } from './fsdb-events.ts'
import { subscribeCrumbs } from './view-storage.ts'

function copyValueToClipboard(value: unknown) {
  const text = formatRawValuePreview(value, 4000)
  if (!text) return
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => undefined)
  }
}

function parseFallbackTagFields(value: unknown): Array<{ key: string; type: FieldType; label: string }> {
  let listed: unknown = value
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return []
    try {
      listed = JSON.parse(text)
    } catch {
      return []
    }
  }
  if (!Array.isArray(listed)) return []
  return listed.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return []
    const row = item as Record<string, unknown>
    if (row.deleted === true) return []
    const label = String(row.label ?? row.key ?? '').trim()
    if (!label) return []
    const type = String(row.type ?? 'string') as FieldType
    return [{ key: String(row.key ?? label), type, label }]
  })
}

export function TagFieldsSummary({ tagId, fallbackValue }: { tagId: string; fallbackValue?: unknown }) {
  const t = useT(FS_NAMESPACE)
  const [catalog, setCatalog] = useState(() => loadTags())
  useEffect(() => subscribeTags(undefined, () => setCatalog(loadTags())), [])
  const tag = catalog.find((item) => item.id === tagId)
  const jumpToFields = (fieldKey?: string) => {
    emitFsdbEvent(TAG_DETAIL_TAB_EVENT, { tagId, tab: 'fields', ...(fieldKey ? { fieldKey } : {}) })
  }

  const items = tag
    ? tag.fields
        .filter((field) => !field.deleted)
        .map((field) => ({ key: field.key, type: field.type as FieldType, label: field.label ?? field.key }))
    : parseFallbackTagFields(fallbackValue)

  if (!items.length) {
    return (
      <button
        type="button"
        className="fsdb-tag-fields-summary-empty"
        data-testid="fsdb-tag-fields-summary"
        onClick={() => jumpToFields()}
      >
        {t('tag.schema.emptyProps')}
      </button>
    )
  }

  return (
    <div className="fsdb-tag-fields-summary" data-testid="fsdb-tag-fields-summary">
      <TagChips>
        {items.map((field) => (
          <SchemaChip
            key={field.key}
            id={field.key}
            label={field.label}
            icon={<FieldGlyph kind={field.type} />}
            onClick={() => jumpToFields(field.key)}
          />
        ))}
      </TagChips>
    </div>
  )
}

export function SchemaFieldEditor({
  collectionPath: _collectionPath,
  record,
  value,
  writable,
  onChange,
  compact,
}: {
  collectionPath: string
  record: DbRecord
  value: unknown
  writable?: boolean
  onChange: (next: SchemaFieldValue) => void
  /** Table cells: chips only — pack fields flatten as their own columns. */
  compact?: boolean
}) {
  const t = useT(FS_NAMESPACE)
  const parsed = normalizeSchemaValue(value)
  const liveRef = useRef(parsed)
  useLayoutEffect(() => {
    liveRef.current = parsed
  })
  const [catalog, setCatalog] = useState(() => loadTags())
  const [, setTagMarks] = useState(0)
  const [collectorOpen, setCollectorOpen] = useState(true)
  const [typeNotice, setTypeNotice] = useState('')

  useEffect(() => subscribeTags(undefined, () => setCatalog(loadTags())), [])
  useEffect(() => subscribeCrumbs(() => setTagMarks((n) => n + 1)), [])

  const shown = retainArchivedSchemaValue(value, catalog)
  const catalogById = useMemo(() => new Map(catalog.map((tag) => [tag.id, tag])), [catalog])
  const selected = useMemo(
    () =>
      parsed.tags
        .filter((id) => catalogById.has(id))
        .map((id) => catalogById.get(id)!),
    [catalogById, parsed.tags],
  )
  const detachedOrphans = useMemo(() => {
    const entries: Array<{
      tagId: string
      tagLabel: string
      key: string
      label: string
      type: AtomicFieldType
      value: unknown
    }> = []
    for (const [tagId, bag] of Object.entries(shown.values)) {
      if (catalogById.has(tagId)) continue
      for (const orphan of orphanPackEntries([], bag)) {
        entries.push({
          tagId,
          tagLabel: tagLabel(tagId),
          ...orphan,
        })
      }
    }
    return entries
  }, [catalogById, shown.values])

  function patchValue(next: SchemaFieldValue, packs = catalog) {
    const cleaned = retainArchivedSchemaValue(next, packs)
    liveRef.current = cleaned
    onChange(cleaned)
  }

  function dismissOrphan(tagId: string, key: string) {
    const currentBag = { ...(parsed.values[tagId] ?? {}) }
    currentBag[key] = null
    const nextValues = { ...parsed.values, [tagId]: currentBag }
    // 本地预览移除该项，同时把 null 传给服务端让 applyTagBagPatch 显式清理该归档 key
    const localBag = { ...currentBag }
    delete localBag[key]
    liveRef.current = { tags: parsed.tags, values: { ...parsed.values, [tagId]: localBag } }
    onChange({ tags: parsed.tags, values: nextValues })
  }

  function finishTags(resolved: string[]) {
    const next = retagSchemaValue(liveRef.current, resolved)
    liveRef.current = next
    patchValue(next)
  }

  function applyTags(nextIds: string[]) {
    let packs = catalog
    const used = new Set(packs.map((tag) => tag.id))
    const resolved: string[] = []
    const pending: string[] = []
    for (const item of nextIds) {
      if (used.has(item)) {
        resolved.push(item)
        continue
      }
      const hit = packs.find((tag) => tag.label === item)
      if (hit) {
        resolved.push(hit.id)
        continue
      }
      pending.push(item)
    }
    if (!pending.length) {
      finishTags(resolved)
      return
    }
    void (async () => {
      for (const item of pending) {
        const created = await createTag(item)
        packs = [...packs, created]
        used.add(created.id)
        resolved.push(created.id)
      }
      finishTags(resolved)
    })()
  }

  function addField(tag: CollectionSchemaPack, name: string, type: AtomicFieldType) {
    const clean = name.trim()
    const deletedMatch = tag.fields.find(
      (item) => item.deleted && (item.label ?? item.key).trim().toLowerCase() === clean.toLowerCase(),
    )
    if (deletedMatch) {
      persistPack({
        ...tag,
        fields: tag.fields.map((row) => {
          if (row.key !== deletedMatch.key) return row
          const restored: SchemaPackField = { ...row, type, label: clean }
          delete restored.deleted
          return restored
        }),
      })
      return true
    }
    const liveFields = tag.fields.filter((item) => !item.deleted)
    const key = registerTagFieldKey(name, {
      keys: tag.fields.map((item) => item.key),
      labels: liveFields.map((item) => item.label ?? item.key),
    })
    if (!key) return false
    const field: SchemaPackField = { key, type, label: clean, writable: true }
    persistPack({ ...tag, fields: [...tag.fields, field] })
    return true
  }

  function renameField(tag: CollectionSchemaPack, from: string, name: string) {
    const others = tag.fields.filter((item) => !item.deleted && item.key !== from)
    if (!tagFieldLabelOk(name, others.map((item) => item.label ?? item.key))) return false
    const label = name.trim()
    persistPack({
      ...tag,
      fields: tag.fields.map((row) => {
        if (row.key !== from) return row
        return { ...row, label }
      }),
    })
    return true
  }

  function describeField(tag: CollectionSchemaPack, key: string, next: string) {
    const desc = next.trim()
    persistPack({
      ...tag,
      fields: tag.fields.map((row) => {
        if (row.key !== key) return row
        const updated = { ...row }
        if (desc) updated.description = desc
        else delete updated.description
        return updated
      }),
    })
  }

  function changeFieldType(tag: CollectionSchemaPack, key: string, nextType: AtomicFieldType) {
    const current = tag.fields.find((item) => item.key === key)
    if (!current || current.type === nextType) return
    persistPack({ ...tag, fields: updateFieldType(tag.fields, key, nextType) })
    const label = current.label ?? current.key
    if (isLossyFieldTypeChange(current.type, nextType)) {
      setTypeNotice(
        t('tag.schema.lossyTypeChange', {
          label,
          nextType: fieldTypeLabel(nextType, t),
          prevType: fieldTypeLabel(current.type, t),
        }),
      )
    } else {
      setTypeNotice('')
    }
  }

  function removeField(tag: CollectionSchemaPack, key: string) {
    persistPack({ ...tag, fields: softDeleteField(tag.fields, key) })
  }

  function restoreField(tag: CollectionSchemaPack, key: string, value: unknown) {
    const hit = catalog.find((item) => item.id === tag.id)
    const kept = hit?.fields.find((item) => item.key === key)
    if (kept && !kept.deleted) return
    if (kept?.deleted && hit) {
      persistPack({
        ...hit,
        fields: restoreArchivedField(hit.fields, key),
      })
      return
    }
    const type = inferPackFieldType(value)
    const field: SchemaPackField = { key, type, writable: true }
    if (hit) {
      persistPack({ ...hit, fields: [...hit.fields, field] })
      return
    }
    persistPack({ id: tag.id, label: tag.label, fields: [field] })
  }

  const tagPop = (
    <FieldValuePop
      record={record}
      fieldKey="tag"
      field={{ type: 'tag', writable: true }}
      value={value}
      collectionPath={_collectionPath}
      onSubmit={(next) => onChange(normalizeSchemaValue(next))}
    />
  )
  if (!writable) return <SchemaChips value={value} tags={catalog} />
  if (!parsed.tags.length && !detachedOrphans.length) return tagPop

  return (
    <div className="fsdb-schema" data-testid="fsdb-schema">
      {tagPop}
      {typeNotice && !compact ? (
        <div className="fsdb-schema-compat-notice" data-testid="fsdb-type-change-hint" role="status">
          <span>{typeNotice}</span>
          <button type="button" className="fsdb-schema-compat-close" aria-label={t('tag.schema.closeNoticeAria')} onClick={() => setTypeNotice('')}>
            <XMarkIcon aria-hidden className="size-3" />
          </button>
        </div>
      ) : null}
      {compact
        ? null
        : selected.map((tag) => {
        const bag = shown.values[tag.id] ?? {}
        const orphans = orphanPackEntries(tag.fields, bag)
        return (
          <div key={tag.id} className="fsdb-schema-pack">
            <div className="fsdb-schema-pack-inner">
            <div className="fsdb-schema-pack-head">
              <SchemaChip
                id={tag.id}
                label={tagChipLabel(tag)}
                onClick={() => jumpTag(tag.id)}
                onRemove={() => applyTags(parsed.tags.filter((id) => id !== tag.id))}
              />
            </div>
            {tag.fields.filter((field) => !field.deleted).map((field) => {
              const rawVal = bag[field.key]
              const adapted = adaptTagFieldValue(field, rawVal)
              return (
                <div key={field.key} className={`fsdb-schema-prop${adapted.incompatible ? ' is-mismatch' : ''}`}>
                  <SchemaPropName
                    name={field.label ?? field.key}
                    kind={field.type}
                    description={field.description}
                    onRename={(next) => renameField(tag, field.key, next)}
                    onDescribe={(next) => describeField(tag, field.key, next)}
                  />
                  <div className="fsdb-schema-prop-v">
                    <FieldValuePop
                      record={record}
                      fieldKey={field.key}
                      field={field}
                      value={rawVal}
                      collectionPath={_collectionPath}
                      onSubmit={(next) => {
                        const bagNext = { ...(parsed.values[tag.id] ?? {}) }
                        bagNext[field.key] = next
                        patchValue({ tags: parsed.tags, values: { ...parsed.values, [tag.id]: bagNext } })
                      }}
                    />
                    {adapted.incompatible ? (
                      <>
                        <button
                          type="button"
                          className="fsdb-schema-prop-restore"
                          aria-label={t('tag.schema.copyRawAria', { label: field.label ?? field.key })}
                          data-dock-tip={t('tag.schema.copyRawTip')}
                          onClick={() => copyValueToClipboard(rawVal)}
                        >
                          <ClipboardDocumentIcon aria-hidden className="size-3" />
                        </button>
                        <button
                          type="button"
                          className="fsdb-schema-prop-restore"
                          aria-label={t('tag.schema.clearIncompatibleAria', { label: field.label ?? field.key })}
                          data-dock-tip={t('tag.schema.clearTip')}
                          onClick={() => {
                            const bagNext = { ...(parsed.values[tag.id] ?? {}) }
                            bagNext[field.key] = ''
                            patchValue({ tags: parsed.tags, values: { ...parsed.values, [tag.id]: bagNext } })
                          }}
                        >
                          <TrashIcon aria-hidden className="size-3" />
                        </button>
                      </>
                    ) : null}
                    <span className="fsdb-schema-prop-type-mini">
                      <TypeMenu value={field.type} onChange={(next) => changeFieldType(tag, field.key, next)} />
                    </span>
                    <button
                      type="button"
                      className="fsdb-schema-prop-del"
                      aria-label={t('tag.schema.deletePropAria', { label: field.label ?? field.key })}
                      onClick={() => removeField(tag, field.key)}
                    >
                      <XMarkIcon aria-hidden className="size-3" />
                    </button>
                  </div>
                </div>
              )
            })}
            {orphans.length ? (
              <div className="fsdb-schema-archived" data-testid={`fsdb-pack-orphans-${tag.id}`}>
                <div className="fsdb-schema-archived-label">
                  <ArchiveBoxIcon aria-hidden className="size-3" />
                  <span>{t('tag.schema.archivedPropsCount', { count: orphans.length })}</span>
                </div>
                {orphans.map((orphan) => (
                  <div key={`orphan:${orphan.key}`} className="fsdb-schema-prop is-orphan">
                    <span className="fsdb-schema-prop-k" title={orphan.label}>
                      <FieldGlyph kind={orphan.type} />
                      <span className="fsdb-schema-prop-name">{orphan.label}</span>
                    </span>
                    <div className="fsdb-schema-prop-v">
                      <DefaultCell field={{ type: orphan.type, label: orphan.label, writable: false }} value={orphan.value} />
                      <button
                        type="button"
                        className="fsdb-schema-prop-restore"
                        aria-label={t('tag.schema.copyValueAria', { label: orphan.label })}
                        data-dock-tip={t('tag.schema.copyValueTip')}
                        onClick={() => copyValueToClipboard(orphan.value)}
                      >
                        <ClipboardDocumentIcon aria-hidden className="size-3" />
                      </button>
                      <button
                        type="button"
                        className="fsdb-schema-prop-restore"
                        aria-label={t('tag.schema.restoreAria', { label: orphan.label })}
                        data-dock-tip={t('tag.schema.restoreTip')}
                        onClick={() => restoreField(tag, orphan.key, orphan.value)}
                      >
                        <ArrowUturnLeftIcon aria-hidden className="size-3" />
                      </button>
                      <button
                        type="button"
                        className="fsdb-schema-prop-restore"
                        aria-label={t('tag.schema.cleanAria', { label: orphan.label })}
                        data-dock-tip={t('tag.schema.cleanTip')}
                        onClick={() => dismissOrphan(tag.id, orphan.key)}
                      >
                        <TrashIcon aria-hidden className="size-3" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
            <AddProperty onAdd={(name, type) => addField(tag, name, type)} />
            </div>
          </div>
        )
      })}
      {!compact && detachedOrphans.length ? (
        <div className="fsdb-schema-pack is-collector" data-testid="fsdb-orphan-collector">
          <div className="fsdb-schema-pack-inner">
            <button
              type="button"
              className="fsdb-schema-archived-head"
              aria-expanded={collectorOpen}
              onClick={() => setCollectorOpen((open) => !open)}
            >
              <ArchiveBoxIcon aria-hidden className="size-3.5" />
              <span>{t('tag.schema.detachedPropsCount', { count: detachedOrphans.length })}</span>
              <ChevronDownIcon aria-hidden className={`size-3 fsdb-schema-archived-caret${collectorOpen ? ' is-open' : ''}`} />
            </button>
            {collectorOpen
              ? detachedOrphans.map((orphan) => (
                  <div key={`detached:${orphan.tagId}:${orphan.key}`} className="fsdb-schema-prop is-orphan">
                    <span
                      className="fsdb-schema-prop-k"
                      title={t('tag.schema.detachedOrigin', { tagLabel: orphan.tagLabel, label: orphan.label })}
                    >
                      <FieldGlyph kind={orphan.type} />
                      <span className="fsdb-schema-prop-name">{orphan.label}</span>
                    </span>
                    <div className="fsdb-schema-prop-v">
                      <DefaultCell field={{ type: orphan.type, label: orphan.label, writable: false }} value={orphan.value} />
                      <button
                        type="button"
                        className="fsdb-schema-prop-restore"
                        aria-label={t('tag.schema.copyValueAria', { label: orphan.label })}
                        data-dock-tip={t('tag.schema.copyValueTip')}
                        onClick={() => copyValueToClipboard(orphan.value)}
                      >
                        <ClipboardDocumentIcon aria-hidden className="size-3" />
                      </button>
                      <button
                        type="button"
                        className="fsdb-schema-prop-restore"
                        aria-label={t('tag.schema.cleanAria', { label: orphan.label })}
                        data-dock-tip={t('tag.schema.cleanTip')}
                        onClick={() => dismissOrphan(orphan.tagId, orphan.key)}
                      >
                        <TrashIcon aria-hidden className="size-3" />
                      </button>
                    </div>
                  </div>
                ))
              : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
