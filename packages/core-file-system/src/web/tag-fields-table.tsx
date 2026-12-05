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
} from '@heroicons/react/16/solid'
import { TagChip, TagChips } from '@biu/biu-ui'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import { OVERLAY_Z } from '@biu/biu-ui/overlay-portal'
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
import type { SavedView } from './saved-view.ts'
import { TYPE_LABEL } from './schema-field.tsx'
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

const TYPE_ENUM_LABELS: Record<string, string> = Object.fromEntries(
  TAG_PROPERTY_TYPES.map((type) => [type, TYPE_LABEL[type] ?? type]),
)

const TAG_FIELDS_SCHEMA: CollectionSchema = {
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
      label: '归档',
      for: 'user',
      placement: ['row'],
      tone: 'danger',
      when: { status: '启用' },
    },
    {
      id: 'restore',
      label: '恢复',
      for: 'user',
      placement: ['row'],
      when: { status: '已归档' },
    },
  ],
  fields: {
    ...REQUIRED_RECORD_FIELDS,
    title: { type: 'string', label: '字段', writable: true, sortable: true },
    type: {
      type: 'select',
      label: '类型',
      writable: true,
      sortable: true,
      enum: [...TAG_PROPERTY_TYPES],
      enumLabels: TYPE_ENUM_LABELS,
    },
    summary: { type: 'string', label: '描述', writable: true },
    enum: { type: 'multi-select', label: '选项', writable: true },
    views: { type: 'string', label: '视图', writable: false },
    key: { type: 'string', label: 'Key', writable: false },
    status: {
      type: 'select',
      label: '状态',
      writable: false,
      enum: ['启用', '已归档'],
      sortable: true,
    },
    sortOrder: { type: 'number', label: '顺序', writable: true, sortable: true },
  },
}

function buildDefaultTagFieldViews(title: string): SavedView[] {
  return [
    {
      id: 'live',
      name: title || '属性',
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
      name: '已归档',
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
      name: '全部',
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

function nextDefaultFieldName(liveFields: SchemaPackField[]): string {
  const used = liveFields.map((item) => item.label ?? item.key)
  if (tagFieldLabelOk('新属性', used)) return '新属性'
  for (let i = 2; i <= 999; i += 1) {
    const candidate = `新属性 ${i}`
    if (tagFieldLabelOk(candidate, used)) return candidate
  }
  return `新属性 ${Date.now()}`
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
        aria-label={`复制键 ${fieldKey}`}
        data-dock-tip={copied ? '已复制' : '复制 Key'}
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
        aria-label={`${fieldLabel} 沙箱视图编辑器`}
        data-testid={`fsdb-tag-field-view-editor-${field.key}`}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <div className="fsdb-tag-ft-editor-head">
          <span className="fsdb-tag-ft-editor-badge">
            <CodeBracketIcon aria-hidden className="size-3.5" />
            {fieldLabel} · 沙箱视图
          </span>
          <input
            className="fsdb-tag-ft-editor-name"
            value={nameDraft}
            aria-label="视图名称"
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
              aria-label={`让 Agent 修改 ${view.name}`}
              data-dock-tip="让 Agent 修改"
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
              aria-label={`删除视图 ${view.name}`}
              data-dock-tip="删除视图"
              onClick={onDeleteView}
            >
              <TrashIcon aria-hidden className="size-3.5" />
            </button>
            <button
              type="button"
              className="fsdb-tag-ft-icon-btn"
              aria-label="收起视图代码编辑器"
              data-dock-tip="关闭"
              onClick={onClose}
            >
              <XMarkIcon aria-hidden className="size-3.5" />
            </button>
          </div>
        </div>
        <div className="fsdb-col-view-cm">
          <Suspense fallback={<div className="fsdb-col-view-loading">加载编辑器…</div>}>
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
            <span className="fsdb-col-view-ok">编译正常 · 已实时保存</span>
          ) : compileCheck ? (
            <span className="fsdb-col-view-fail" title={compileCheck.error}>
              {compileCheck.error || '编译失败'}
            </span>
          ) : (
            <span className="fsdb-col-view-ok">校验中…</span>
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
  const [catalog, setCatalog] = useState(() => loadTags())
  const [typeNotice, setTypeNotice] = useState('')
  const [editingView, setEditingView] = useState<{
    fieldKey: string
    viewId: string
    anchorEl: HTMLElement | null
  } | null>(null)
  const [viewState, setViewState] = useState<{ views: SavedView[]; activeViewId: string }>(() => ({
    views: buildDefaultTagFieldViews(tagTitle || '属性'),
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
      views: buildDefaultTagFieldViews(tagTitle || '属性'),
      activeViewId: 'live',
    })
  }, [tagId, tagTitle])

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
      const name = `沙箱视图 ${existing.length + 1}`
      const code = defaultColumnSandboxCode({
        key: tagFlatColumnKey(tagId, field.key),
        label: field.label ?? field.key,
        kind: field.type,
      })
      const created: SchemaFieldView = { id, name, code }
      void updateFieldViews(field.key, [...existing, created])
      setEditingView({ fieldKey: field.key, viewId: id, anchorEl })
    },
    [tagId, updateFieldViews],
  )

  const staticSource = useMemo<StaticCollectionSource>(() => {
    const fields = tag?.fields ?? []
    return {
      stat: { schema: TAG_FIELDS_SCHEMA },
      items: fields.map((field, index) => fieldToRecord(field, index)),
      mutations: {
        create: async (seedFields) => {
          const current = loadTags().find((item) => item.id === tagId)
          if (!current) throw new Error('这条标签已不在目录里')
          const live = current.fields.filter((item) => !item.deleted)
          const rawTitle = String(seedFields.title ?? '').trim()
          const name = rawTitle || nextDefaultFieldName(live)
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
            setTypeNotice(`已恢复同名归档字段「${name}」，关联的历史数据将自动回显。`)
            const idx = nextFields.findIndex((item) => item.key === deletedMatch.key)
            return fieldToRecord(nextFields[idx]!, idx)
          }

          const key = registerTagFieldKey(name, {
            keys: current.fields.map((item) => item.key),
            labels: live.map((item) => item.label ?? item.key),
          })
          if (!key) throw new Error('不能与系统字段或已有属性重名')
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
          if (!current) throw new Error('这条标签已不在目录里')
          const key = String(row.id)
          const target = current.fields.find((item) => item.key === key)
          if (!target) throw new Error(`未找到属性：${key}`)

          let nextFields = current.fields

          if (patch.title !== undefined) {
            const nextName = String(patch.title ?? '').trim()
            const others = nextFields.filter((item) => !item.deleted && item.key !== key)
            if (!tagFieldLabelOk(nextName, others.map((item) => item.label ?? item.key))) {
              throw new Error('不能与系统字段或已有属性重名')
            }
            nextFields = nextFields.map((item) => (item.key === key ? { ...item, label: nextName } : item))
          }

          if (patch.type !== undefined) {
            const nextType = String(patch.type ?? '').trim() as AtomicFieldType
            if (!(TAG_PROPERTY_TYPES as readonly string[]).includes(nextType)) {
              throw new Error(`不支持的属性类型：${nextType}`)
            }
            if (nextType !== target.type) {
              nextFields = updateFieldType(nextFields, key, nextType)
              const label = target.label ?? target.key
              if (isLossyFieldTypeChange(target.type, nextType)) {
                setTypeNotice(
                  `已将「${label}」切换为${TYPE_LABEL[nextType] ?? nextType}：历史旧值已原样保留，不兼容值会在对应记录标出，切回「${TYPE_LABEL[target.type] ?? target.type}」可无损还原。`,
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
              `已归档字段「${targets[0]!.label ?? targets[0]!.key}」：历史数据未删除，可切到「已归档」视图随时恢复。`,
            )
          } else if (targets.length > 1) {
            setTypeNotice(`已归档 ${targets.length} 个字段：历史数据未删除，可切到「已归档」视图随时恢复。`)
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
            const msg = `已归档字段「${label}」：历史数据未删除，可切到「已归档」视图随时恢复。`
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
            return { notice: `已恢复字段「${label}」` }
          }
        },
      },
    }
  }, [editingView, tag, tagId])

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
            return <span className="fsdb-tag-ft-empty">添加选项…</span>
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
                    title={`编辑视图「${view.name}」代码`}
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
                aria-label={`为 ${label} 添加视图`}
                onClick={(event) => {
                  const anchor = event.currentTarget.closest<HTMLElement>('.fsdb-tag-ft-views') ?? event.currentTarget
                  addFieldView(field, anchor)
                }}
              >
                <PlusIcon aria-hidden className="size-3" />
                视图
              </button>
            </div>
          )
        },
        key: ({ record }) => <KeyCopyCell fieldKey={String(record.key ?? record.id)} />,
      },
    }),
    [addFieldView, editingView, fieldByKey],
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
              aria-label="关闭提示"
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
        title={tagTitle || tag?.label || '属性'}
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
