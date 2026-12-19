import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  REQUIRED_RECORD_FIELDS,
  TAG_PROPERTY_TYPES,
  type AtomicFieldType,
  type CollectionSchema,
  type CollectionSchemaPack,
  type DbRecord,
  type FieldType,
  type SchemaFieldView,
  type SchemaPackField,
} from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import {
  CheckIcon,
  ClipboardDocumentIcon,
  CodeBracketIcon,
  PlusIcon,
  SparklesIcon,
  TrashIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline'
import { TagChip, TagChips } from '@biu/biu-ui'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import { OVERLAY_Z } from '@biu/biu-ui/overlay-portal'
import type { TranslateFn } from '@biu/public-i18n'
import { useT } from '@biu/public-i18n/react'
import { CollectionBrowser } from './browser.tsx'
import { defaultColumnSandboxCode } from './column-sandbox-model.ts'
import { TAGS_COLLECTION_PATH } from './database-path.ts'
import {
  asStringList,
  enumDisplayLabel,
  isLossyFieldTypeChange,
  tagFlatColumnKey,
} from './fields.ts'
import { FieldGlyph } from './fsdb-cells.tsx'
import { FS_NAMESPACE, fsT } from './locales/index.ts'
import type { SavedView } from './saved-view.ts'
import { fieldTypeLabel } from './schema-field.tsx'
import type { StaticCollectionSource } from './static-collection.ts'
import {
  loadTags,
  persistTags,
  pullTags,
  registerTagFieldKey,
  subscribeTags,
  tagFieldLabelOk,
} from './tag-catalog.ts'

const loadColumnSandboxView = () => import('./column-sandbox-view.tsx')

const HostSourceEditor = lazy(() =>
  import('./host-source-editor.tsx').then((m) => ({ default: m.HostSourceEditor })),
)

function buildTagFieldsSchema(t: TranslateFn): CollectionSchema {
  const typeEnumLabels: Record<string, string> = Object.fromEntries(
    TAG_PROPERTY_TYPES.map((type) => [type, fieldTypeLabel(type, t)]),
  )
  return {
    labelField: 'title',
    columns: ['title', 'actions', 'type', 'summary', 'enum', 'views', 'key'],
    records: {
      create: true,
      update: true,
      delete: true,
      share: false,
      batchPermissions: false,
    },
    actions: [
      {
        id: 'archive',
        label: t('tag.fields.action.archive'),
        for: 'user',
        placement: ['row'],
        tone: 'danger',
        when: { status: '启用' },
      },
      {
        id: 'restore',
        label: t('tag.fields.action.restore'),
        for: 'user',
        placement: ['row'],
        when: { status: '已归档' },
      },
    ],
    fields: {
      ...REQUIRED_RECORD_FIELDS,
      title: { type: 'string', label: t('tag.fields.col.title'), writable: true, sortable: true },
      type: {
        type: 'select',
        label: t('tag.fields.col.type'),
        writable: true,
        sortable: true,
        enum: [...TAG_PROPERTY_TYPES],
        enumLabels: typeEnumLabels,
      },
      summary: { type: 'string', label: t('tag.fields.col.summary'), writable: true },
      enum: { type: 'multi-select', label: t('tag.fields.col.enum'), writable: true },
      views: { type: 'string', label: t('tag.fields.col.views'), writable: false },
      key: { type: 'string', label: t('tag.fields.col.key'), writable: false },
      status: {
        type: 'select',
        label: t('tag.fields.col.status'),
        writable: false,
        enum: ['启用', '已归档'],
        enumLabels: {
          启用: t('tag.fields.status.active'),
          已归档: t('tag.fields.status.archived'),
        },
        sortable: true,
      },
      sortOrder: { type: 'number', label: t('tag.fields.col.sortOrder'), writable: true, sortable: true },
    },
  }
}

function buildDefaultTagFieldViews(title: string, t: TranslateFn = fsT): SavedView[] {
  return [
    {
      id: 'live',
      name: title || t('tag.fields.view.liveFallback'),
      mode: 'table',
      sortField: 'sortOrder',
      sortDir: 'asc',
      sorts: [{ id: 'sort-order', field: 'sortOrder', dir: 'asc' }],
      filters: { status: '启用' },
      columns: ['title', 'actions', 'type', 'summary', 'enum', 'views', 'key'],
      pageSize: 100,
    },
    {
      id: 'archived',
      name: t('tag.fields.view.archived'),
      mode: 'table',
      sortField: 'sortOrder',
      sortDir: 'asc',
      sorts: [{ id: 'sort-order', field: 'sortOrder', dir: 'asc' }],
      filters: { status: '已归档' },
      columns: ['title', 'actions', 'type', 'summary', 'key', 'status'],
      pageSize: 100,
    },
    {
      id: 'all',
      name: t('tag.fields.view.all'),
      mode: 'table',
      sortField: 'sortOrder',
      sortDir: 'asc',
      sorts: [{ id: 'sort-order', field: 'sortOrder', dir: 'asc' }],
      filters: {},
      columns: ['title', 'actions', 'type', 'summary', 'enum', 'views', 'key', 'status'],
      pageSize: 100,
    },
  ]
}

function fieldToRecord(field: SchemaPackField, index: number): DbRecord {
  return {
    id: field.key,
    title: field.label ?? field.key,
    type: field.type,
    summary: field.description ?? '',
    enum: field.enum ?? [],
    views: (field.views ?? []).map((item) => item.name).join('、'),
    key: field.key,
    status: field.deleted ? '已归档' : '启用',
    sortOrder: (index + 1) * 1000,
    createdAt: 0,
    updatedAt: 0,
  }
}

function nextDefaultFieldName(liveFields: SchemaPackField[], t: TranslateFn = fsT): string {
  const used = liveFields.map((item) => item.label ?? item.key)
  const baseName = t('tag.fields.newDefaultName')
  if (tagFieldLabelOk(baseName, used)) return baseName
  for (let i = 2; i <= 999; i += 1) {
    const candidate = t('tag.fields.newDefaultNameIndexed', { index: i })
    if (tagFieldLabelOk(candidate, used)) return candidate
  }
  return t('tag.fields.newDefaultNameIndexed', { index: Date.now() })
}

function updateFieldType(fields: SchemaPackField[], key: string, nextType: AtomicFieldType): SchemaPackField[] {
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

function reorderPackFieldsBySortOrder(
  fields: SchemaPackField[],
  movedKey: string,
  nextSortOrder: number,
): SchemaPackField[] {
  const weighted = fields.map((field, idx) => ({
    field,
    weight: field.key === movedKey ? nextSortOrder : (idx + 1) * 1000,
    orig: idx,
  }))
  weighted.sort((a, b) => (a.weight !== b.weight ? a.weight - b.weight : a.orig - b.orig))
  return weighted.map((item) => item.field)
}

function KeyCopyCell({ fieldKey }: { fieldKey: string }) {
  const t = useT(FS_NAMESPACE)
  const [copied, setCopied] = useState(false)

  function copy() {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(fieldKey).catch(() => undefined)
    }
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1400)
  }

  return (
    <div
      className="fsdb-tag-ft-key"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <code className="fsdb-tag-ft-key-code" title={fieldKey}>
        {fieldKey}
      </code>
      <button
        type="button"
        className="fsdb-tag-ft-icon-btn"
        aria-label={t('tag.fields.copyKeyAria', { key: fieldKey })}
        data-dock-tip={copied ? t('tag.fields.copiedTip') : t('tag.fields.copyKeyTip')}
        onClick={copy}
      >
        {copied ? (
          <CheckIcon aria-hidden className="size-3" />
        ) : (
          <ClipboardDocumentIcon aria-hidden className="size-3" />
        )}
      </button>
    </div>
  )
}

function FieldViewEditorPopover({
  tagId,
  field,
  view,
  anchorEl,
  onRenameView,
  onSaveCode,
  onDeleteView,
  onClose,
}: {
  tagId: string
  field: SchemaPackField
  view: SchemaFieldView
  anchorEl: HTMLElement | null
  onRenameView: (nextName: string) => void
  onSaveCode: (nextCode: string) => void
  onDeleteView: () => void
  onClose: () => void
}) {
  const t = useT(FS_NAMESPACE)
  const [nameDraft, setNameDraft] = useState(view.name)
  const [codeDraft, setCodeDraft] = useState(view.code)
  const [compileCheck, setCompileCheck] = useState<{ ok: boolean; error?: string } | null>(null)
  const anchorRef = useMemo<RefObject<HTMLElement | null>>(() => ({ current: anchorEl }), [anchorEl])
  const fieldLabel = field.label ?? field.key

  useEffect(() => {
    setNameDraft(view.name)
  }, [view.id, view.name])

  useEffect(() => {
    setCodeDraft(view.code)
  }, [view.id, view.code])

  useEffect(() => {
    let cancelled = false
    void loadColumnSandboxView().then((mod) => {
      if (cancelled) return
      const res = mod.compileColumnSandbox(codeDraft)
      setCompileCheck(res.ok ? { ok: true } : { ok: false, error: res.error })
    })
    return () => {
      cancelled = true
    }
  }, [codeDraft])

  function commitName() {
    const clean = nameDraft.trim() || view.name
    setNameDraft(clean)
    if (clean !== view.name) onRenameView(clean)
  }

  if (!anchorEl) return null

  return (
    <HeadlessPopover
      open
      anchorRef={anchorRef}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      side="bottom"
      align="start"
      sideOffset={6}
      avoidCollisions
      zIndex={OVERLAY_Z.popover}
      inside={(node) => Boolean(anchorEl.contains(node))}
    >
      <div
        className="fsdb-tag-ft-editor-pop"
        role="dialog"
        aria-label={t('tag.fields.viewEditorAria', { label: fieldLabel })}
        data-testid={`fsdb-tag-field-view-editor-${field.key}`}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <div className="fsdb-tag-ft-editor-head">
          <span className="fsdb-tag-ft-editor-badge">
            <CodeBracketIcon aria-hidden className="size-3.5" />
            {t('tag.fields.viewEditorBadge', { label: fieldLabel })}
          </span>
          <input
            className="fsdb-tag-ft-editor-name"
            value={nameDraft}
            aria-label={t('tag.fields.viewNameAria')}
            onChange={(event) => setNameDraft(event.target.value)}
            onBlur={commitName}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
              if (event.key === 'Enter') {
                event.preventDefault()
                commitName()
                ;(event.currentTarget as HTMLInputElement).blur()
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                setNameDraft(view.name)
                ;(event.currentTarget as HTMLInputElement).blur()
              }
            }}
          />
          <code className="fsdb-tag-ft-key-code">{view.id}</code>
          <div className="fsdb-tag-ft-editor-acts">
            <button
              type="button"
              className="fsdb-tag-ft-icon-btn"
              aria-label={t('column.header.askAgentAria', { name: view.name })}
              data-dock-tip={t('column.header.askAgentTip')}
              onClick={() => {
                void loadColumnSandboxView().then((mod) => {
                  mod.askAgentEditColumnSandbox({
                    collectionPath: TAGS_COLLECTION_PATH,
                    viewId: null,
                    columnKey: tagFlatColumnKey(tagId, field.key),
                    columnLabel: fieldLabel,
                    kind: field.type,
                    sandbox: view,
                    tagPackId: tagId,
                    tagFieldKey: field.key,
                  })
                })
                onClose()
              }}
            >
              <SparklesIcon aria-hidden className="size-3.5" />
            </button>
            <button
              type="button"
              className="fsdb-tag-ft-icon-btn is-danger"
              aria-label={t('tag.fields.deleteViewAria', { name: view.name })}
              data-dock-tip={t('tag.fields.deleteViewTip')}
              onClick={onDeleteView}
            >
              <TrashIcon aria-hidden className="size-3.5" />
            </button>
            <button
              type="button"
              className="fsdb-tag-ft-icon-btn"
              aria-label={t('tag.fields.closeEditorAria')}
              data-dock-tip={t('tag.fields.closeTip')}
              onClick={onClose}
            >
              <XMarkIcon aria-hidden className="size-3.5" />
            </button>
          </div>
        </div>
        <div className="fsdb-col-view-cm">
          <Suspense fallback={<div className="fsdb-col-view-loading">{t('column.header.loadingEditor')}</div>}>
            <HostSourceEditor
              key={`${field.key}:${view.id}`}
              value={codeDraft}
              writable
              language="javascript"
              testId="fsdb-tag-field-sandbox-editor"
              onChange={(nextCode) => {
                setCodeDraft(nextCode)
                onSaveCode(nextCode)
              }}
            />
          </Suspense>
        </div>
        <div className="fsdb-col-view-status">
          {compileCheck?.ok ? (
            <span className="fsdb-col-view-ok">{t('tag.fields.compileSaved')}</span>
          ) : compileCheck ? (
            <span className="fsdb-col-view-fail" title={compileCheck.error}>
              {compileCheck.error || t('column.header.compileFailed')}
            </span>
          ) : (
            <span className="fsdb-col-view-ok">{t('tag.fields.validating')}</span>
          )}
        </div>
      </div>
    </HeadlessPopover>
  )
}

export function TagFieldsTable({
  tagId,
  tagTitle,
  focusFieldKey,
  focusSeq = 0,
}: {
  tagId: string
  tagTitle?: string
  focusFieldKey?: string | null
  focusSeq?: number
}) {
  const t = useT(FS_NAMESPACE)
  const [catalog, setCatalog] = useState(() => loadTags())
  const [typeNotice, setTypeNotice] = useState('')
  const [editingView, setEditingView] = useState<{
    fieldKey: string
    viewId: string
    anchorEl: HTMLElement | null
  } | null>(null)
  const [viewState, setViewState] = useState<{ views: SavedView[]; activeViewId: string }>(() => ({
    views: buildDefaultTagFieldViews(tagTitle || t('tag.fields.view.liveFallback'), t),
    activeViewId: 'live',
  }))
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => subscribeTags(undefined, () => setCatalog(loadTags())), [])

  const tag = useMemo(() => catalog.find((item) => item.id === tagId) ?? null, [catalog, tagId])

  useEffect(() => {
    if (!tag && tagId) {
      void pullTags()
    }
  }, [tag, tagId])

  useEffect(() => {
    setEditingView(null)
    setTypeNotice('')
    setViewState({
      views: buildDefaultTagFieldViews(tagTitle || t('tag.fields.view.liveFallback'), t),
      activeViewId: 'live',
    })
  }, [t, tagId, tagTitle])

  useEffect(() => {
    if (!focusFieldKey) return
    setViewState((prev) => (prev.activeViewId === 'archived' ? { ...prev, activeViewId: 'live' } : prev))
    const frame = requestAnimationFrame(() => {
      const rows = panelRef.current?.querySelectorAll<HTMLElement>('tr[data-record-id]')
      const row = rows ? Array.from(rows).find((item) => item.dataset.recordId === focusFieldKey) : undefined
      if (!row) return
      row.classList.add('fsdb-tag-ft-row-hi')
      row.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
    })
    const timer = window.setTimeout(() => {
      panelRef.current?.querySelectorAll('.fsdb-tag-ft-row-hi').forEach((el) => {
        el.classList.remove('fsdb-tag-ft-row-hi')
      })
    }, 1800)
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }
  }, [focusFieldKey, focusSeq])

  const updateFieldViews = useCallback(
    async (fieldKey: string, nextViews: SchemaFieldView[]) => {
      const current = loadTags().find((item) => item.id === tagId)
      if (!current) return
      const nextPack: CollectionSchemaPack = {
        ...current,
        fields: current.fields.map((row) => {
          if (row.key !== fieldKey) return row
          const updated = { ...row }
          if (nextViews.length) updated.views = nextViews
          else delete updated.views
          return updated
        }),
      }
      await persistTags([nextPack])
    },
    [tagId],
  )

  const addFieldView = useCallback(
    (field: SchemaPackField, anchorEl: HTMLElement | null) => {
      const existing = field.views ?? []
      const id = `sv-${Date.now().toString(36)}`
      const name = t('sandbox.column.defaultName', { index: existing.length + 1 })
      const code = defaultColumnSandboxCode({
        key: tagFlatColumnKey(tagId, field.key),
        label: field.label ?? field.key,
        kind: field.type,
      })
      const created: SchemaFieldView = { id, name, code }
      void updateFieldViews(field.key, [...existing, created])
      setEditingView({ fieldKey: field.key, viewId: id, anchorEl })
    },
    [t, tagId, updateFieldViews],
  )

  const tagFieldsSchema = useMemo(() => buildTagFieldsSchema(t), [t])

  const staticSource = useMemo<StaticCollectionSource>(() => {
    const fields = tag?.fields ?? []
    return {
      stat: { schema: tagFieldsSchema },
      items: fields.map((field, index) => fieldToRecord(field, index)),
      mutations: {
        create: async (seedFields) => {
          const current = loadTags().find((item) => item.id === tagId)
          if (!current) throw new Error(t('tag.pack.notFoundError'))
          const live = current.fields.filter((item) => !item.deleted)
          const rawTitle = String(seedFields.title ?? '').trim()
          const name = rawTitle || nextDefaultFieldName(live, t)
          const rawType = String(seedFields.type ?? '').trim() as AtomicFieldType
          const type: AtomicFieldType = (TAG_PROPERTY_TYPES as readonly string[]).includes(rawType)
            ? rawType
            : 'string'
          const desc = String(seedFields.summary ?? seedFields.description ?? '').trim()

          const deletedMatch = current.fields.find(
            (item) => item.deleted && (item.label ?? item.key).trim().toLowerCase() === name.toLowerCase(),
          )
          if (deletedMatch) {
            const nextFields = current.fields.map((row) => {
              if (row.key !== deletedMatch.key) return row
              const restored: SchemaPackField = { ...row, type, label: name }
              if (desc) restored.description = desc
              delete restored.deleted
              return restored
            })
            await persistTags([{ ...current, fields: nextFields }])
            setTypeNotice(t('tag.pack.restoredSameName', { name }))
            const idx = nextFields.findIndex((item) => item.key === deletedMatch.key)
            return fieldToRecord(nextFields[idx]!, idx)
          }

          const key = registerTagFieldKey(name, {
            keys: current.fields.map((item) => item.key),
            labels: live.map((item) => item.label ?? item.key),
          })
          if (!key) throw new Error(t('tag.schema.duplicateNameError'))
          const created: SchemaPackField = {
            key,
            type,
            label: name,
            writable: true,
            ...(desc ? { description: desc } : {}),
          }
          const nextFields = [...current.fields, created]
          await persistTags([{ ...current, fields: nextFields }])
          return fieldToRecord(created, nextFields.length - 1)
        },

        update: async (row, patch) => {
          const current = loadTags().find((item) => item.id === tagId)
          if (!current) throw new Error(t('tag.pack.notFoundError'))
          const key = String(row.id)
          const target = current.fields.find((item) => item.key === key)
          if (!target) throw new Error(t('tag.fields.notFoundField', { key }))

          let nextFields = current.fields

          if (patch.title !== undefined) {
            const nextName = String(patch.title ?? '').trim()
            const others = nextFields.filter((item) => !item.deleted && item.key !== key)
            if (!tagFieldLabelOk(nextName, others.map((item) => item.label ?? item.key))) {
              throw new Error(t('tag.schema.duplicateNameError'))
            }
            nextFields = nextFields.map((item) => (item.key === key ? { ...item, label: nextName } : item))
          }

          if (patch.type !== undefined) {
            const nextType = String(patch.type ?? '').trim() as AtomicFieldType
            if (!(TAG_PROPERTY_TYPES as readonly string[]).includes(nextType)) {
              throw new Error(t('tag.fields.unsupportedType', { type: nextType }))
            }
            if (nextType !== target.type) {
              nextFields = updateFieldType(nextFields, key, nextType)
              const label = target.label ?? target.key
              if (isLossyFieldTypeChange(target.type, nextType)) {
                setTypeNotice(
                  t('tag.pack.lossyTypeChange', {
                    label,
                    nextType: fieldTypeLabel(nextType, t),
                    prevType: fieldTypeLabel(target.type, t),
                  }),
                )
              } else {
                setTypeNotice('')
              }
            }
          }

          if (patch.summary !== undefined || patch.description !== undefined) {
            const desc = String(patch.summary ?? patch.description ?? '').trim()
            nextFields = nextFields.map((item) => {
              if (item.key !== key) return item
              const updated = { ...item }
              if (desc) updated.description = desc
              else delete updated.description
              return updated
            })
          }

          if (patch.enum !== undefined) {
            const currentAfterType = nextFields.find((item) => item.key === key)
            if (currentAfterType?.type === 'select' || currentAfterType?.type === 'multi-select') {
              const cleaned = [...new Set(asStringList(patch.enum).map((v) => v.trim()).filter(Boolean))]
              nextFields = nextFields.map((item) => {
                if (item.key !== key) return item
                const updated = { ...item }
                if (cleaned.length) {
                  updated.enum = cleaned
                  if (updated.enumLabels) {
                    const kept = Object.fromEntries(
                      Object.entries(updated.enumLabels).filter(([k]) => cleaned.includes(k)),
                    )
                    if (Object.keys(kept).length) updated.enumLabels = kept
                    else delete updated.enumLabels
                  }
                } else {
                  delete updated.enum
                  delete updated.enumLabels
                }
                return updated
              })
            }
          }

          if (patch.sortOrder !== undefined) {
            const order = Number(patch.sortOrder)
            if (Number.isFinite(order)) {
              nextFields = reorderPackFieldsBySortOrder(nextFields, key, order)
            }
          }

          await persistTags([{ ...current, fields: nextFields }])
          const updatedIdx = nextFields.findIndex((item) => item.key === key)
          return fieldToRecord(nextFields[updatedIdx]!, updatedIdx)
        },

        remove: async (rows) => {
          const current = loadTags().find((item) => item.id === tagId)
          if (!current) return []
          const dropSet = new Set(rows.map((item) => String(item.id)))
          if (editingView && dropSet.has(editingView.fieldKey)) setEditingView(null)
          const targets = current.fields.filter((item) => dropSet.has(item.key))
          const nextFields = current.fields.map((item) =>
            dropSet.has(item.key) ? { ...item, deleted: true } : item,
          )
          await persistTags([{ ...current, fields: nextFields }])
          if (targets.length === 1) {
            setTypeNotice(
              t('tag.fields.archivedSingleNotice', { label: targets[0]!.label ?? targets[0]!.key }),
            )
          } else if (targets.length > 1) {
            setTypeNotice(t('tag.fields.archivedMultiNotice', { count: targets.length }))
          }
          return [...dropSet]
        },

        action: async (row, action) => {
          const current = loadTags().find((item) => item.id === tagId)
          if (!current) return
          const key = String(row.id)
          const target = current.fields.find((item) => item.key === key)
          if (!target) return
          const label = target.label ?? target.key
          if (action.id === 'archive') {
            if (editingView?.fieldKey === key) setEditingView(null)
            const nextFields = current.fields.map((item) =>
              item.key === key ? { ...item, deleted: true } : item,
            )
            await persistTags([{ ...current, fields: nextFields }])
            const msg = t('tag.fields.archivedSingleNotice', { label })
            setTypeNotice(msg)
            return { notice: msg }
          }
          if (action.id === 'restore') {
            const nextFields = current.fields.map((item) => {
              if (item.key !== key) return item
              const next = { ...item }
              delete next.deleted
              return next
            })
            await persistTags([{ ...current, fields: nextFields }])
            setTypeNotice('')
            return { notice: t('tag.fields.restoredNotice', { label }) }
          }
        },
      },
    }
  }, [editingView, t, tag, tagFieldsSchema, tagId])

  const fieldByKey = useMemo(
    () => new Map((tag?.fields ?? []).map((field) => [field.key, field])),
    [tag],
  )

  const chrome = useMemo<CollectionChrome>(
    () => ({
      Icon: ({ record }) => <FieldGlyph kind={(record?.type as FieldType) || 'string'} />,
      openRow: () => false,
      cells: {
        enum: ({ record }) => {
          const field = fieldByKey.get(String(record.id))
          const kind = String(field?.type ?? record.type ?? '')
          if (kind !== 'select' && kind !== 'multi-select') {
            return (
              <span
                className="fsdb-tag-ft-empty"
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
              >
                —
              </span>
            )
          }
          const options = field?.enum ?? asStringList(record.enum)
          if (!options.length) {
            return <span className="fsdb-tag-ft-empty">{t('tag.fields.addOptionPlaceholder')}</span>
          }
          return (
            <TagChips>
              {options.map((opt) => (
                <TagChip
                  key={opt}
                  id={opt}
                  label={field ? enumDisplayLabel(field, opt) : opt}
                />
              ))}
            </TagChips>
          )
        },
        views: ({ record }) => {
          const field = fieldByKey.get(String(record.id))
          if (!field) return null
          const views = field.views ?? []
          const label = field.label ?? field.key
          return (
            <div
              className="fsdb-tag-ft-views"
              data-testid={`fsdb-tag-field-views-${field.key}`}
              onClick={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              {views.map((view) => {
                const active = editingView?.fieldKey === field.key && editingView.viewId === view.id
                return (
                  <button
                    key={view.id}
                    type="button"
                    className={`fsdb-tag-ft-view-pill${active ? ' is-on' : ''}`}
                    aria-expanded={active}
                    title={t('tag.fields.editViewTitle', { name: view.name })}
                    onClick={(event) => {
                      const anchor = event.currentTarget
                      setEditingView((prev) =>
                        prev?.fieldKey === field.key && prev.viewId === view.id
                          ? null
                          : { fieldKey: field.key, viewId: view.id, anchorEl: anchor },
                      )
                    }}
                  >
                    <CodeBracketIcon aria-hidden className="size-3" />
                    <span>{view.name}</span>
                  </button>
                )
              })}
              <button
                type="button"
                className="fsdb-tag-ft-mini-add"
                aria-label={t('tag.fields.addViewAria', { label })}
                onClick={(event) => {
                  const anchor = event.currentTarget.closest<HTMLElement>('.fsdb-tag-ft-views') ?? event.currentTarget
                  addFieldView(field, anchor)
                }}
              >
                <PlusIcon aria-hidden className="size-3" />
                {t('tag.fields.addViewShort')}
              </button>
            </div>
          )
        },
        key: ({ record }) => <KeyCopyCell fieldKey={String(record.key ?? record.id)} />,
      },
    }),
    [addFieldView, editingView, fieldByKey, t],
  )

  const externalViews = useMemo(
    () => ({
      views: viewState.views,
      activeViewId: viewState.activeViewId,
      onChange: (nextViews: SavedView[], nextActiveId: string) => {
        setViewState({ views: nextViews, activeViewId: nextActiveId })
      },
    }),
    [viewState],
  )

  const [fallbackAnchorEl, setFallbackAnchorEl] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (!editingView) {
      setFallbackAnchorEl((prev) => (prev === null ? prev : null))
      return
    }
    const next =
      (editingView.anchorEl?.isConnected ? editingView.anchorEl : null) ??
      panelRef.current?.querySelector<HTMLElement>(
        `[data-testid="fsdb-tag-field-views-${editingView.fieldKey}"]`,
      ) ??
      null
    setFallbackAnchorEl((prev) => (prev === next ? prev : next))
  }, [editingView, tag])

  const activeField = editingView ? fieldByKey.get(editingView.fieldKey) ?? null : null
  const activeView =
    activeField && editingView
      ? (activeField.views ?? []).find((item) => item.id === editingView.viewId) ?? null
      : null
  const activeAnchorEl =
    editingView
      ? (editingView.anchorEl?.isConnected ? editingView.anchorEl : null) ?? fallbackAnchorEl
      : null

  return (
    <div ref={panelRef} className="fsdb-tag-fields-browser" data-testid="fsdb-tag-fields-panel">
      {typeNotice ? (
        <div className="fsdb-tag-ft-notice-wrap">
          <div className="fsdb-schema-compat-notice" data-testid="fsdb-type-change-hint" role="status">
            <span>{typeNotice}</span>
            <button
              type="button"
              className="fsdb-schema-compat-close"
              aria-label={t('tag.schema.closeNoticeAria')}
              onClick={() => setTypeNotice('')}
            >
              <XMarkIcon aria-hidden className="size-3" />
            </button>
          </div>
        </div>
      ) : null}

      <CollectionBrowser
        embed
        sheet
        collectionPath={`${TAGS_COLLECTION_PATH}/${tagId}/fields`}
        title={tagTitle || tag?.label || t('tag.fields.view.liveFallback')}
        blurb=""
        chrome={chrome}
        staticSource={staticSource}
        externalViews={externalViews}
        onOpenRow={() => true}
      />

      {activeField && activeView ? (
        <FieldViewEditorPopover
          tagId={tagId}
          field={activeField}
          view={activeView}
          anchorEl={activeAnchorEl}
          onRenameView={(nextName) => {
            const nextViews = (activeField.views ?? []).map((item) =>
              item.id === activeView.id ? { ...item, name: nextName } : item,
            )
            void updateFieldViews(activeField.key, nextViews)
          }}
          onSaveCode={(nextCode) => {
            const nextViews = (activeField.views ?? []).map((item) =>
              item.id === activeView.id ? { ...item, code: nextCode } : item,
            )
            void updateFieldViews(activeField.key, nextViews)
          }}
          onDeleteView={() => {
            const nextViews = (activeField.views ?? []).filter((item) => item.id !== activeView.id)
            setEditingView(null)
            void updateFieldViews(activeField.key, nextViews)
          }}
          onClose={() => setEditingView(null)}
        />
      ) : null}
    </div>
  )
}
