import { useEffect, useRef, useState } from 'react'
import {
  TAG_PROPERTY_TYPES,
  type AtomicFieldType,
  type CollectionSchemaPack,
  type FieldType,
  type SchemaPackField,
} from '@biu/type-file-system'
import {
  ArchiveBoxIcon,
  ArrowUturnLeftIcon,
  ChevronDownIcon,
  InformationCircleIcon,
  PlusIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline'
import { HeadlessPopover, TagChips } from '@biu/biu-ui'
import type { TranslateFn } from '@biu/public-i18n'
import { useT } from '@biu/public-i18n/react'
import { FieldGlyph } from './field-glyph.tsx'
import { isLossyFieldTypeChange } from './fields.ts'
import { FS_NAMESPACE, fsT } from './locales/index.ts'
import { PropertyDescriptionPop } from './property-row.tsx'
import { loadTags, persistTags, registerTagFieldKey, subscribeTags, tagFieldLabelOk } from './tag-catalog.ts'
import { SchemaChip } from './tag-chip-helpers.tsx'

export const TYPE_LABEL: Partial<Record<FieldType, string>> = {
  string: '文本',
  number: '数字',
  boolean: '是/否',
  select: '单选',
  'multi-select': '多选',
  datetime: '时间',
  url: '链接',
  image: '图片',
  attachment: '附件',
  document: '文档',
  file: '正文',
  action: '动作',
  tag: '标签',
  person: '人物',
  ref: '引用',
  'multi-ref': '多引用',
}

export function fieldTypeLabel(type: FieldType, t: TranslateFn = fsT): string {
  return type in TYPE_LABEL ? t(`field.type.${type}`) : type
}

export function TypeMenu({ value, onChange }: { value: AtomicFieldType; onChange: (next: AtomicFieldType) => void }) {
  const t = useT(FS_NAMESPACE)
  const [open, setOpen] = useState(false)
  return (
    <div className="fsdb-schema-type">
      <HeadlessPopover
        open={open}
        onOpenChange={setOpen}
        trigger={
          <button type="button" className="fsdb-schema-type-btn">
            <FieldGlyph kind={value} />
            <span>{fieldTypeLabel(value, t)}</span>
            <ChevronDownIcon aria-hidden className="size-3 fsdb-schema-type-caret" />
          </button>
        }
      >
        <div className="fsdb-schema-type-menu" role="listbox">
          {TAG_PROPERTY_TYPES.map((type) => (
            <button
              key={type}
              type="button"
              className={`fsdb-schema-type-option${type === value ? ' is-on' : ''}`}
              onClick={() => {
                onChange(type)
                setOpen(false)
              }}
            >
              <FieldGlyph kind={type} />
              {fieldTypeLabel(type, t)}
            </button>
          ))}
        </div>
      </HeadlessPopover>
    </div>
  )
}

export function SchemaPropName({
  name,
  kind,
  description,
  onRename,
  onDescribe,
}: {
  name: string
  kind: FieldType
  description?: string
  onRename?: (next: string) => boolean | void
  onDescribe?: (next: string) => void
}) {
  const t = useT(FS_NAMESPACE)
  const desc = String(description ?? '').trim()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(name)
  const [descDraft, setDescDraft] = useState(desc)
  const [showDesc, setShowDesc] = useState(Boolean(desc))
  const [error, setError] = useState('')
  const wrapRef = useRef<HTMLSpanElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const descInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setDraft(name)
  }, [name])

  useEffect(() => {
    setDescDraft(desc)
    if (desc) setShowDesc(true)
  }, [desc])

  useEffect(() => {
    if (editing) inputRef.current?.focus()
  }, [editing])

  function finish(next = name, nextDesc = desc) {
    setEditing(false)
    setDraft(next)
    setDescDraft(nextDesc)
    setShowDesc(Boolean(nextDesc))
    setError('')
  }

  function commit() {
    const next = draft.trim()
    const nextDesc = descDraft.trim()
    let finalName = name
    if (next && next !== name) {
      if (onRename?.(next) === false) {
        setError(t('tag.schema.duplicateNameError'))
        return
      }
      finalName = next
    }
    if (onDescribe && nextDesc !== desc) {
      onDescribe(nextDesc)
    }
    finish(finalName, nextDesc)
  }

  if (!onRename) {
    return (
      <span className="fsdb-schema-prop-k">
        <FieldGlyph kind={kind} />
        <span className="fsdb-schema-prop-name" title={name}>{name}</span>
        {desc ? <PropertyDescriptionPop label={name} description={desc} /> : null}
      </span>
    )
  }

  if (!editing) {
    return (
      <span className="fsdb-schema-prop-k-row">
        <button
          type="button"
          className="fsdb-schema-prop-k is-rename"
          title={t('tag.pack.editTitle', { name })}
          onClick={() => {
            setShowDesc(Boolean(desc))
            setEditing(true)
          }}
        >
          <FieldGlyph kind={kind} />
          <span className="fsdb-schema-prop-name">{name}</span>
        </button>
        {desc ? <PropertyDescriptionPop label={name} description={desc} /> : null}
      </span>
    )
  }

  return (
    <span
      ref={wrapRef}
      className="fsdb-schema-prop-k is-editing"
      onBlur={(event) => {
        if (event.relatedTarget && wrapRef.current?.contains(event.relatedTarget as Node)) return
        commit()
      }}
    >
      <span className="fsdb-schema-prop-edit-row">
        <FieldGlyph kind={kind} />
        <input
          ref={inputRef}
          className="fsdb-schema-prop-rename"
          value={draft}
          aria-label={t('tag.pack.renameAria', { name })}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              finish()
            }
          }}
        />
        {onDescribe ? (
          <button
            type="button"
            className={`fsdb-schema-prop-info-btn${showDesc ? ' is-on' : ''}`}
            aria-label={showDesc ? t('tag.pack.descCollapseAria') : t('tag.pack.descEditAria')}
            aria-pressed={showDesc}
            data-dock-tip={t('column.header.descTip')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              const nextOpen = !showDesc
              setShowDesc(nextOpen)
              if (nextOpen) requestAnimationFrame(() => descInputRef.current?.focus())
            }}
          >
            <InformationCircleIcon aria-hidden className="size-3.5" />
          </button>
        ) : null}
      </span>
      {onDescribe && showDesc ? (
        <input
          ref={descInputRef}
          className="fsdb-schema-prop-desc"
          value={descDraft}
          placeholder={t('column.header.descPlaceholder')}
          aria-label={t('field.description.ariaFor', { label: name })}
          onChange={(event) => setDescDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              finish()
            }
          }}
        />
      ) : null}
      {error ? <span className="fsdb-schema-addprop-err">{error}</span> : null}
    </span>
  )
}

export function AddProperty({ onAdd }: { onAdd: (label: string, type: AtomicFieldType) => boolean | void }) {
  const t = useT(FS_NAMESPACE)
  const [open, setOpen] = useState(false)
  const [label, setLabel] = useState('')
  const [type, setType] = useState<AtomicFieldType>('string')
  const [error, setError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) inputRef.current?.focus()
  }, [open])

  function commit() {
    const name = label.trim()
    if (!name) {
      setOpen(false)
      setError('')
      return
    }
    if (onAdd(name, type) === false) {
      setError(t('tag.schema.duplicateNameError'))
      return
    }
    setLabel('')
    setType('string')
    setError('')
    setOpen(false)
  }

  if (!open) {
    return (
      <button type="button" className="fsdb-schema-addprop" onClick={() => setOpen(true)}>
        <PlusIcon aria-hidden className="size-3.5" />
        {t('tag.pack.addProperty')}
      </button>
    )
  }

  return (
    <div className="fsdb-schema-addprop-form">
      <input
        ref={inputRef}
        className="fsdb-schema-addprop-input"
        value={label}
        placeholder=""
        onChange={(event) => setLabel(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            commit()
          }
          if (event.key === 'Escape') {
            setOpen(false)
            setLabel('')
            setError('')
          }
        }}
        onBlur={(event) => {
          if (event.relatedTarget && event.currentTarget.parentElement?.contains(event.relatedTarget as Node)) return
          if (!label.trim()) setOpen(false)
        }}
      />
      <TypeMenu value={type} onChange={setType} />
      <button type="button" className="fsdb-schema-addprop-ok" disabled={!label.trim()} onClick={commit}>
        {t('tag.pack.add')}
      </button>
      {error ? <span className="fsdb-schema-addprop-err">{error}</span> : null}
    </div>
  )
}

export function persistPack(pack: CollectionSchemaPack) {
  void persistTags([pack])
}

export function updateFieldType(fields: SchemaPackField[], key: string, nextType: AtomicFieldType): SchemaPackField[] {
  return fields.map((row) => {
    if (row.key !== key) return row
    const keepEnum =
      (row.type === 'select' || row.type === 'multi-select') &&
      (nextType === 'select' || nextType === 'multi-select')
    const updated: SchemaPackField = { ...row, type: nextType }
    if (!keepEnum) {
      delete updated.enum
      delete updated.enumLabels
    }
    return updated
  })
}

export function softDeleteField(fields: SchemaPackField[], key: string): SchemaPackField[] {
  return fields.map((row) => (row.key === key ? { ...row, deleted: true } : row))
}

export function restoreArchivedField(fields: SchemaPackField[], key: string): SchemaPackField[] {
  return fields.map((row) => {
    if (row.key !== key) return row
    const next = { ...row }
    delete next.deleted
    return next
  })
}

export function TagPackEditor({ tagId }: { tagId: string }) {
  const t = useT(FS_NAMESPACE)
  const [catalog, setCatalog] = useState(() => loadTags())
  const [typeNotice, setTypeNotice] = useState('')
  const [archivedOpen, setArchivedOpen] = useState(false)
  useEffect(() => subscribeTags(undefined, () => setCatalog(loadTags())), [])
  const tag = catalog.find((item) => item.id === tagId)

  if (!tag) return <p className="fsdb-muted">{t('tag.pack.notFound')}</p>
  const pack = tag
  const live = pack.fields.filter((field) => !field.deleted)
  const archived = pack.fields.filter((field) => field.deleted)

  function addField(name: string, type: AtomicFieldType) {
    const clean = name.trim()
    const deletedMatch = pack.fields.find(
      (item) => item.deleted && (item.label ?? item.key).trim().toLowerCase() === clean.toLowerCase(),
    )
    if (deletedMatch) {
      persistPack({
        ...pack,
        fields: pack.fields.map((row) => {
          if (row.key !== deletedMatch.key) return row
          const restored: SchemaPackField = { ...row, type, label: clean }
          delete restored.deleted
          return restored
        }),
      })
      setTypeNotice(t('tag.pack.restoredSameName', { name: clean }))
      return true
    }
    const key = registerTagFieldKey(name, {
      keys: pack.fields.map((item) => item.key),
      labels: live.map((item) => item.label ?? item.key),
    })
    if (!key) return false
    const field: SchemaPackField = { key, type, label: clean, writable: true }
    persistPack({ ...pack, fields: [...pack.fields, field] })
    return true
  }

  function renameField(from: string, name: string) {
    const others = live.filter((item) => item.key !== from)
    if (!tagFieldLabelOk(name, others.map((item) => item.label ?? item.key))) return false
    const label = name.trim()
    persistPack({
      ...pack,
      fields: pack.fields.map((row) => {
        if (row.key !== from) return row
        return { ...row, label }
      }),
    })
    return true
  }

  function describeField(key: string, next: string) {
    const desc = next.trim()
    persistPack({
      ...pack,
      fields: pack.fields.map((row) => {
        if (row.key !== key) return row
        const updated = { ...row }
        if (desc) updated.description = desc
        else delete updated.description
        return updated
      }),
    })
  }

  function changeFieldType(key: string, nextType: AtomicFieldType) {
    const current = pack.fields.find((row) => row.key === key)
    if (!current || current.type === nextType) return
    persistPack({ ...pack, fields: updateFieldType(pack.fields, key, nextType) })
    const label = current.label ?? current.key
    if (isLossyFieldTypeChange(current.type, nextType)) {
      setTypeNotice(
        t('tag.pack.lossyTypeChange', {
          label,
          nextType: fieldTypeLabel(nextType, t),
          prevType: fieldTypeLabel(current.type, t),
        }),
      )
    } else {
      setTypeNotice('')
    }
  }

  function removeField(key: string) {
    const target = pack.fields.find((row) => row.key === key)
    persistPack({ ...pack, fields: softDeleteField(pack.fields, key) })
    if (target) {
      setTypeNotice(t('tag.pack.archivedNotice', { label: target.label ?? target.key }))
    }
  }

  function restoreFieldByKey(key: string) {
    persistPack({ ...pack, fields: restoreArchivedField(pack.fields, key) })
    setTypeNotice('')
  }

  return (
    <div className="fsdb-schema" data-testid="fsdb-tag-fields">
      {live.length ? (
        <TagChips>
          {live.map((field) => (
            <SchemaChip
              key={field.key}
              id={field.key}
              label={field.label ?? field.key}
              icon={<FieldGlyph kind={field.type} />}
            />
          ))}
        </TagChips>
      ) : (
        <span className="fsdb-muted">{t('tag.pack.addProperty')}</span>
      )}
      {typeNotice ? (
        <div className="fsdb-schema-compat-notice" data-testid="fsdb-type-change-hint" role="status">
          <span>{typeNotice}</span>
          <button type="button" className="fsdb-schema-compat-close" aria-label={t('tag.schema.closeNoticeAria')} onClick={() => setTypeNotice('')}>
            <XMarkIcon aria-hidden className="size-3" />
          </button>
        </div>
      ) : null}
      <div className="fsdb-schema-pack">
        <div className="fsdb-schema-pack-inner">
          {live.map((field) => (
            <div key={field.key} className="fsdb-schema-prop">
              <SchemaPropName
                name={field.label ?? field.key}
                kind={field.type}
                description={field.description}
                onRename={(next) => renameField(field.key, next)}
                onDescribe={(next) => describeField(field.key, next)}
              />
              <div className="fsdb-schema-prop-v">
                <span className="fsdb-schema-prop-type">
                  <TypeMenu value={field.type} onChange={(next) => changeFieldType(field.key, next)} />
                </span>
                <button
                  type="button"
                  className="fsdb-schema-prop-del"
                  aria-label={t('tag.schema.deletePropAria', { label: field.label ?? field.key })}
                  onClick={() => removeField(field.key)}
                >
                  <XMarkIcon aria-hidden className="size-3" />
                </button>
              </div>
            </div>
          ))}
          <AddProperty onAdd={addField} />
          {archived.length ? (
            <div className="fsdb-schema-archived" data-testid="fsdb-tag-archived-fields">
              <button
                type="button"
                className="fsdb-schema-archived-head"
                aria-expanded={archivedOpen}
                onClick={() => setArchivedOpen((open) => !open)}
              >
                <ArchiveBoxIcon aria-hidden className="size-3.5" />
                <span>{t('tag.pack.archivedFieldsCount', { count: archived.length })}</span>
                <ChevronDownIcon aria-hidden className={`size-3 fsdb-schema-archived-caret${archivedOpen ? ' is-open' : ''}`} />
              </button>
              {archivedOpen
                ? archived.map((field) => (
                    <div key={`archived:${field.key}`} className="fsdb-schema-prop is-orphan">
                      <span className="fsdb-schema-prop-k" title={field.label ?? field.key}>
                        <FieldGlyph kind={field.type} />
                        <span className="fsdb-schema-prop-name">{field.label ?? field.key}</span>
                      </span>
                      <div className="fsdb-schema-prop-v">
                        <span className="fsdb-muted">{fieldTypeLabel(field.type, t)}</span>
                        <button
                          type="button"
                          className="fsdb-schema-prop-restore"
                          aria-label={t('tag.schema.restoreAria', { label: field.label ?? field.key })}
                          data-dock-tip={t('tag.schema.restoreTip')}
                          onClick={() => restoreFieldByKey(field.key)}
                        >
                          <ArrowUturnLeftIcon aria-hidden className="size-3" />
                        </button>
                      </div>
                    </div>
                  ))
                : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
