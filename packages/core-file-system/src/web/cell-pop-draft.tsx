import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { useT } from '@biu/public-i18n/react'
import { deepEqual } from 'fast-equals'
import { FS_NAMESPACE } from './locales/index.ts'
import {
  normalizeSchemaValue,
  retagSchemaValue,
  type CollectionSchemaPack,
  type DbRecord,
  type FieldSpec,
  type SchemaFieldValue,
} from '@biu/type-file-system'
import { TagChip, TagChips } from '@biu/biu-ui'
import { PickOption, PickPanel } from '@biu/biu-ui/db-search'
import { fieldDraftValue, parseFieldValue } from './fsdb-cells.tsx'
import { FieldEditor } from './field-editor.tsx'
import { createTag, jumpTag, loadTags, subscribeTags } from './tag-catalog.ts'
import { tagChipIcon, tagChipLabel } from './tag-chip-helpers.tsx'
import { TagPackEditor } from './tag-pack-editor.tsx'
import { subscribeCrumbs } from './view-storage.ts'
import { PersonPickPanel } from './person-cell.tsx'
import { RecordPickPanel } from './record-pick-panel.tsx'
import { asStringList, enumDisplayLabel, isRecordLinkField, isSingleRefField, parseTagFlatColumnKey, resolveFieldType } from './fields.ts'
import { isViewCatalogField } from './view-catalog.ts'
const LazyHostSourceEditor = lazy(() =>
  import('./host-source-editor.tsx').then((m) => ({ default: m.HostSourceEditor })),
)
import { TAGS_COLLECTION_PATH } from './database-path.ts'
import { ViewCatalogPickPanel } from './view-catalog-pick.tsx'

type TagOption = { value: string; label: string; icon?: ReactNode }

export function TagPickPanel({
  values,
  options,
  multiple,
  allowCreate = true,
  onChange,
  onPicked,
  onChipClick,
  onJump,
}: {
  values: string[]
  options: TagOption[]
  multiple: boolean
  allowCreate?: boolean
  onChange: (next: string[]) => void
  onPicked?: () => void
  onChipClick?: (value: string) => void
  onJump?: () => void
}) {
  const t = useT(FS_NAMESPACE)
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const byValue = new Map(options.map((item) => [item.value, item]))
  const available = options.filter(
    (item) =>
      Boolean(item.value) &&
      (!q || item.label.toLowerCase().includes(q) || item.value.toLowerCase().includes(q)),
  )
  const draft = query.trim()
  const canCreate =
    allowCreate &&
    Boolean(draft) &&
    !values.includes(draft) &&
    !options.some((item) => item.value === draft || item.label === draft)
  function add(value: string) {
    if (!value) return
    if (values.includes(value)) {
      onChange(values.filter((item) => item !== value))
      setQuery('')
      return
    }
    if (multiple) onChange([...values, value])
    else {
      onChange([value])
      onPicked?.()
    }
    setQuery('')
  }
  return (
    <PickPanel
      className="fsdb-cell-pop-tags"
      query={query}
      onQuery={setQuery}
      onEnter={() => {
        if (available[0]) add(available[0].value)
        else if (canCreate) add(draft)
      }}
      picked={
        values.length ? (
          <TagChips>
            {values.map((value) => (
              <TagChip
                key={value}
                id={value}
                label={byValue.get(value)?.label ?? value}
                icon={byValue.get(value)?.icon}
                onClick={
                  onChipClick
                    ? () => {
                        onChipClick(value)
                        onJump?.()
                      }
                    : undefined
                }
                onRemove={() => onChange(values.filter((item) => item !== value))}
              />
            ))}
          </TagChips>
        ) : null
      }
      empty={!available.length && !canCreate ? <div className="db-search-empty">{t('browser.noMatches')}</div> : null}
    >
      {available.map((item) => (
        <PickOption key={item.value} selected={values.includes(item.value)} onClick={() => add(item.value)}>
          <TagChip id={item.value} label={item.label} icon={item.icon} />
        </PickOption>
      ))}
      {canCreate ? (
        <PickOption onClick={() => add(draft)}>
          {t('browser.add')} <TagChip id={draft} label={draft} />
        </PickOption>
      ) : null}
    </PickPanel>
  )
}

async function applySelectedTags(parsed: SchemaFieldValue, catalog: CollectionSchemaPack[], nextIds: string[]) {
  let packs = catalog
  const used = new Set(packs.map((tag) => tag.id))
  const resolved: string[] = []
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
    const created = await createTag(item)
    packs = [...packs, created]
    used.add(created.id)
    resolved.push(created.id)
  }
  return retagSchemaValue(parsed, resolved)
}

function RecordTagsPicker({
  value,
  onChange,
  onJump,
}: {
  value: unknown
  onChange: (next: SchemaFieldValue) => void
  onJump?: () => void
}) {
  const parsed = normalizeSchemaValue(value)
  const liveRef = useRef(parsed)
  const [catalog, setCatalog] = useState(() => loadTags())
  const [, setTagMarks] = useState(0)
  useEffect(() => subscribeTags(undefined, () => setCatalog(loadTags())), [])
  useEffect(() => subscribeCrumbs(() => setTagMarks((n) => n + 1)), [])
  return (
    <TagPickPanel
      values={parsed.tags}
      options={catalog.map((tag) => ({ value: tag.id, label: tagChipLabel(tag), icon: tagChipIcon(tag.id) }))}
      multiple
      onChipClick={(id) => jumpTag(id)}
      onJump={onJump}
      onChange={(next) => {
        void applySelectedTags(liveRef.current, catalog, next).then((updated) => {
          liveRef.current = updated
          onChange(updated)
        })
      }}
    />
  )
}

function placeCaretEnd(el: HTMLInputElement | HTMLTextAreaElement | null) {
  if (!el) return
  el.focus()
  const n = el.value.length
  try {
    el.setSelectionRange(n, n)
  } catch {
    /* ignore */
  }
}

function CellPopCaretField({
  as,
  className,
  value,
  placeholder,
  rows,
  onChange,
  onKeyDown,
}: {
  as: 'input' | 'textarea'
  className: string
  value: string
  placeholder?: string
  rows?: number
  onChange: (next: string) => void
  onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => void
}) {
  const ref = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null)
  useLayoutEffect(() => {
    placeCaretEnd(ref.current)
  }, [])
  const shared = {
    ref: ref as never,
    className,
    autoFocus: true,
    value,
    placeholder,
    onChange: (event: { target: { value: string } }) => onChange(event.target.value),
    onKeyDown,
  }
  if (as === 'textarea') return <textarea {...shared} rows={rows} />
  return <input {...shared} />
}

function sameDraft(left: unknown, right: unknown) {
  return deepEqual(left, right)
}

function prettyTagFieldsJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text || '[]'), null, 2)
  } catch {
    return text
  }
}

export function CellPopDraft({
  record,
  fieldKey,
  field,
  initial,
  typeChar,
  options,
  collectionPath,
  seed,
  labelField,
  onClose,
  onSubmit,
}: {
  record: DbRecord
  fieldKey: string
  field: FieldSpec
  initial: unknown
  typeChar?: string
  options: string[]
  collectionPath: string
  seed?: DbRecord[]
  labelField?: string
  onClose: () => void
  onSubmit: (raw: unknown) => void
}) {
  const kind = resolveFieldType(field)
  const flat = parseTagFlatColumnKey(fieldKey)
  const [text, setText] = useState(() => {
    const draft = fieldDraftValue(field, initial)
    return typeChar ? `${draft}${typeChar}` : draft
  })
  const [raw, setRaw] = useState<unknown>(() => {
    const draft = fieldDraftValue(field, initial)
    return typeChar ? `${draft}${typeChar}` : initial
  })
  const rawRef = useRef<unknown>(typeChar ? `${fieldDraftValue(field, initial)}${typeChar}` : initial)
  const onSubmitRef = useRef(onSubmit)
  useLayoutEffect(() => {
    onSubmitRef.current = onSubmit
  })
  const live =
    kind === 'select' ||
    kind === 'multi-select' ||
    kind === 'datetime' ||
    kind === 'image' ||
    kind === 'attachment' ||
    kind === 'document' ||
    kind === 'tag' ||
    kind === 'person' ||
    isRecordLinkField(field, fieldKey)

  function put(next: unknown, nextText?: string) {
    rawRef.current = next
    setRaw(next)
    if (nextText != null) setText(nextText)
    if (live && !sameDraft(next, initial)) onSubmitRef.current(next)
  }

  useEffect(
    () => () => {
      const next = rawRef.current
      if (sameDraft(next, initial)) return
      onSubmitRef.current(next)
    },
    [],
  )

  if (isViewCatalogField(fieldKey)) {
    return (
      <ViewCatalogPickPanel
        record={record}
        fieldKey={fieldKey}
        collectionPath={collectionPath}
        onPicked={onClose}
      />
    )
  }

  if (isRecordLinkField(field, fieldKey)) {
    return (
      <RecordPickPanel
        field={field}
        fieldKey={fieldKey}
        value={raw}
        collectionPath={collectionPath}
        excludeId={record.id}
        labelField={labelField}
        seed={seed}
        onChange={(next) => put(next)}
        onPicked={isSingleRefField(field, fieldKey) ? onClose : undefined}
        onJump={onClose}
      />
    )
  }

  if (kind === 'select' || kind === 'multi-select') {
    const selected = kind === 'multi-select' ? asStringList(raw) : text ? [text] : asStringList(raw)
    const list = field.enum?.length ? field.enum : [...new Set([...options, ...selected])].filter(Boolean)
    return (
      <TagPickPanel
        values={selected}
        options={list.map((item) => ({ value: item, label: enumDisplayLabel(field, item) }))}
        multiple={kind === 'multi-select'}
        allowCreate={!field.enum?.length}
        onChange={(next) => {
          if (kind === 'multi-select') {
            setText(next.join(', '))
            put(next)
          } else {
            const value = next[0] ?? ''
            setText(value)
            put(value)
          }
        }}
        onPicked={kind === 'select' ? onClose : undefined}
      />
    )
  }

  if (kind === 'tag') {
    return <RecordTagsPicker value={raw} onChange={(next) => put(next)} onJump={onClose} />
  }

  if (kind === 'person') {
    return <PersonPickPanel value={raw} onChange={(next) => put(next)} onPicked={onClose} />
  }

  if (kind === 'url') {
    return (
      <CellPopCaretField
        as="input"
        className="fsdb-cell-pop-url"
        placeholder="https://"
        value={text}
        onChange={(next) => {
          setText(next)
          rawRef.current = next.trim()
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            onClose()
          }
        }}
      />
    )
  }

  if (fieldKey === 'fields' && collectionPath === TAGS_COLLECTION_PATH) {
    const tagId = String(record.id ?? '').trim()
    if (tagId) {
      return <TagPackEditor tagId={tagId} />
    }
    const pretty = prettyTagFieldsJson(text)
    return (
      <Suspense fallback={null}>
        <LazyHostSourceEditor
          value={pretty}
          language="json"
          writable={field.writable !== false}
          testId="fsdb-tag-fields-json"
          onChange={(next) => {
            rawRef.current = next
            setText(next)
          }}
        />
      </Suspense>
    )
  }

  if (kind === 'datetime' || kind === 'image' || kind === 'attachment' || kind === 'document') {
    return (
      <FieldEditor
        fieldKey={flat ? field.label ?? flat.fieldKey : fieldKey}
        field={field}
        value={text}
        source={raw}
        collectionPath={collectionPath}
        recordId={String(record.id ?? '').trim() || undefined}
        autoOpen
        options={options}
        onChange={(next) => {
          setText(next)
          put(parseFieldValue(field, next))
        }}
        onCommit={(next) => put(next, fieldDraftValue(field, next))}
      />
    )
  }

  return (
    <CellPopCaretField
      as="textarea"
      className="fsdb-cell-pop-text"
      rows={3}
      value={text}
      onChange={(next) => {
        setText(next)
        rawRef.current = next
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault()
          onClose()
        }
      }}
    />
  )
}
