import { Fragment, lazy, Suspense, useEffect, useRef, useState } from 'react'
import type { AtomicFieldType, CollectionSchemaPack, SchemaFieldView, SchemaPackField } from '@biu/type-file-system'
import {
  ArchiveBoxIcon,
  ArrowUturnLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClipboardDocumentIcon,
  CodeBracketIcon,
  PlusIcon,
  SparklesIcon,
  TrashIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { TagChip } from '@biu/biu-ui'
import { defaultColumnSandboxCode } from './column-sandbox-model.ts'
import { TAGS_COLLECTION_PATH } from './database-path.ts'
import { enumDisplayLabel, isLossyFieldTypeChange, tagFlatColumnKey } from './fields.ts'
import { FieldGlyph } from './fsdb-cells.tsx'
import { TYPE_LABEL, TypeMenu } from './schema-field.tsx'
import { loadTags, persistTags, pullTags, registerTagFieldKey, subscribeTags, tagFieldLabelOk } from './tag-catalog.ts'

const loadColumnSandboxView = () => import('./column-sandbox-view.tsx')

const HostSourceEditor = lazy(() =>
  import('./host-source-editor.tsx').then((m) => ({ default: m.HostSourceEditor })),
)

function persistPack(pack: CollectionSchemaPack) {
  void persistTags([pack])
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

function softDeleteField(fields: SchemaPackField[], key: string): SchemaPackField[] {
  return fields.map((row) => (row.key === key ? { ...row, deleted: true } : row))
}

function restoreArchivedField(fields: SchemaPackField[], key: string): SchemaPackField[] {
  return fields.map((row) => {
    if (row.key !== key) return row
    const next = { ...row }
    delete next.deleted
    return next
  })
}

function moveLiveField(fields: SchemaPackField[], key: string, direction: -1 | 1): SchemaPackField[] {
  const liveIndices = fields.reduce<number[]>((acc, item, index) => {
    if (!item.deleted) acc.push(index)
    return acc
  }, [])
  const currentPos = liveIndices.findIndex((index) => fields[index]?.key === key)
  const targetPos = currentPos + direction
  if (currentPos < 0 || targetPos < 0 || targetPos >= liveIndices.length) return fields
  const fromIdx = liveIndices[currentPos]!
  const toIdx = liveIndices[targetPos]!
  const next = [...fields]
  const tmp = next[fromIdx]!
  next[fromIdx] = next[toIdx]!
  next[toIdx] = tmp
  return next
}

function FieldNameCell({
  field,
  onRename,
}: {
  field: SchemaPackField
  onRename: (next: string) => boolean
}) {
  const name = field.label ?? field.key
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(name)
  const [error, setError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setDraft(name)
  }, [name])

  useEffect(() => {
    if (editing) inputRef.current?.focus()
  }, [editing])

  function finish(next = name) {
    setEditing(false)
    setDraft(next)
    setError('')
  }

  function commit() {
    const clean = draft.trim()
    if (!clean || clean === name) {
      finish(name)
      return
    }
    if (!onRename(clean)) {
      setError('不能与系统字段或已有属性重名')
      return
    }
    finish(clean)
  }

  if (!editing) {
    return (
      <button
        type="button"
        className="fsdb-tag-ft-name-btn"
        title={`点击重命名 ${name}`}
        onClick={() => setEditing(true)}
      >
        <FieldGlyph kind={field.type} />
        <span className="fsdb-tag-ft-name-text">{name}</span>
      </button>
    )
  }

  return (
    <div className="fsdb-tag-ft-name-edit">
      <div className="fsdb-tag-ft-name-edit-row">
        <FieldGlyph kind={field.type} />
        <input
          ref={inputRef}
          className="fsdb-tag-ft-input"
          value={draft}
          aria-label={`重命名 ${name}`}
          onChange={(event) => {
            setDraft(event.target.value)
            if (error) setError('')
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              finish(name)
            }
          }}
        />
      </div>
      {error ? <span className="fsdb-schema-addprop-err">{error}</span> : null}
    </div>
  )
}

function FieldDescCell({
  field,
  onDescribe,
}: {
  field: SchemaPackField
  onDescribe: (next: string) => void
}) {
  const saved = String(field.description ?? '').trim()
  const [draft, setDraft] = useState(saved)
  const name = field.label ?? field.key

  useEffect(() => {
    setDraft(saved)
  }, [saved])

  function commit() {
    const next = draft.trim()
    if (next !== saved) onDescribe(next)
    setDraft(next)
  }

  return (
    <input
      className="fsdb-tag-ft-desc-input"
      value={draft}
      placeholder="添加描述…"
      aria-label={`${name} 描述`}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        if (event.key === 'Enter') {
          event.preventDefault()
          commit()
          ;(event.currentTarget as HTMLInputElement).blur()
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          setDraft(saved)
          ;(event.currentTarget as HTMLInputElement).blur()
        }
      }}
    />
  )
}

function FieldOptionsCell({
  field,
  onChangeEnum,
}: {
  field: SchemaPackField
  onChangeEnum: (nextEnum: string[]) => void
}) {
  const isEnumType = field.type === 'select' || field.type === 'multi-select'
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const name = field.label ?? field.key

  useEffect(() => {
    if (adding) inputRef.current?.focus()
  }, [adding])

  if (!isEnumType) {
    return <span className="fsdb-tag-ft-empty">—</span>
  }

  const options = field.enum ?? []

  function commitAdd() {
    const clean = draft.trim()
    if (clean && !options.includes(clean)) {
      onChangeEnum([...options, clean])
    }
    setDraft('')
    setAdding(false)
  }

  function removeOption(option: string) {
    onChangeEnum(options.filter((item) => item !== option))
  }

  return (
    <div className="fsdb-tag-ft-options" data-testid={`fsdb-tag-field-options-${field.key}`}>
      {options.map((opt) => (
        <TagChip
          key={opt}
          id={opt}
          label={enumDisplayLabel(field, opt)}
          onRemove={() => removeOption(opt)}
        />
      ))}
      {adding ? (
        <input
          ref={inputRef}
          className="fsdb-tag-ft-opt-input"
          value={draft}
          placeholder="输入选项…"
          aria-label={`添加 ${name} 选项`}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commitAdd}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            if (event.key === 'Enter') {
              event.preventDefault()
              commitAdd()
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              setDraft('')
              setAdding(false)
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="fsdb-tag-ft-mini-add"
          aria-label={`为 ${name} 添加选项`}
          onClick={() => setAdding(true)}
        >
          <PlusIcon aria-hidden className="size-3" />
          选项
        </button>
      )}
    </div>
  )
}

function FieldViewsCell({
  field,
  editingViewId,
  onToggleEdit,
  onAddView,
}: {
  field: SchemaPackField
  editingViewId: string | null
  onToggleEdit: (view: SchemaFieldView) => void
  onAddView: () => void
}) {
  const views = field.views ?? []
  const name = field.label ?? field.key

  return (
    <div className="fsdb-tag-ft-views" data-testid={`fsdb-tag-field-views-${field.key}`}>
      {views.map((view) => {
        const active = editingViewId === view.id
        return (
          <button
            key={view.id}
            type="button"
            className={`fsdb-tag-ft-view-pill${active ? ' is-on' : ''}`}
            aria-expanded={active}
            title={`编辑视图「${view.name}」代码`}
            onClick={() => onToggleEdit(view)}
          >
            <CodeBracketIcon aria-hidden className="size-3" />
            <span>{view.name}</span>
          </button>
        )
      })}
      <button
        type="button"
        className="fsdb-tag-ft-mini-add"
        aria-label={`为 ${name} 添加视图`}
        onClick={onAddView}
      >
        <PlusIcon aria-hidden className="size-3" />
        视图
      </button>
    </div>
  )
}

function FieldViewEditorRow({
  tagId,
  field,
  view,
  onRenameView,
  onSaveCode,
  onDeleteView,
  onClose,
}: {
  tagId: string
  field: SchemaPackField
  view: SchemaFieldView
  onRenameView: (nextName: string) => void
  onSaveCode: (nextCode: string) => void
  onDeleteView: () => void
  onClose: () => void
}) {
  const [nameDraft, setNameDraft] = useState(view.name)
  const [codeDraft, setCodeDraft] = useState(view.code)
  const [compileCheck, setCompileCheck] = useState<{ ok: boolean; error?: string } | null>(null)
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

  return (
    <tr className="fsdb-tag-ft-editor-tr" data-testid={`fsdb-tag-field-view-editor-${field.key}`}>
      <td colSpan={7}>
        <div className="fsdb-tag-ft-editor-card">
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
                data-dock-tip="收起"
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
      </td>
    </tr>
  )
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
    <div className="fsdb-tag-ft-key">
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
        {copied ? <CheckIcon aria-hidden className="size-3" /> : <ClipboardDocumentIcon aria-hidden className="size-3" />}
      </button>
    </div>
  )
}

function AddFieldBar({
  onAdd,
}: {
  onAdd: (name: string, type: AtomicFieldType, description: string) => boolean
}) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [type, setType] = useState<AtomicFieldType>('string')
  const [desc, setDesc] = useState('')
  const [error, setError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) inputRef.current?.focus()
  }, [open])

  function reset() {
    setName('')
    setType('string')
    setDesc('')
    setError('')
    setOpen(false)
  }

  function commit() {
    const clean = name.trim()
    if (!clean) {
      reset()
      return
    }
    if (!onAdd(clean, type, desc.trim())) {
      setError('不能与系统字段或已有属性重名')
      return
    }
    reset()
  }

  if (!open) {
    return (
      <button
        type="button"
        className="fsdb-tag-ft-add-btn"
        data-testid="fsdb-tag-fields-add"
        onClick={() => setOpen(true)}
      >
        <PlusIcon aria-hidden className="size-3.5" />
        添加属性
      </button>
    )
  }

  return (
    <div className="fsdb-tag-ft-add-form" data-testid="fsdb-tag-fields-add-form">
      <input
        ref={inputRef}
        className="fsdb-tag-ft-input fsdb-tag-ft-add-name"
        value={name}
        placeholder="属性名称"
        aria-label="新属性名称"
        onChange={(event) => {
          setName(event.target.value)
          if (error) setError('')
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          if (event.key === 'Enter') {
            event.preventDefault()
            commit()
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            reset()
          }
        }}
      />
      <TypeMenu value={type} onChange={setType} />
      <input
        className="fsdb-tag-ft-input fsdb-tag-ft-add-desc"
        value={desc}
        placeholder="描述（可选）"
        aria-label="新属性描述"
        onChange={(event) => setDesc(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          if (event.key === 'Enter') {
            event.preventDefault()
            commit()
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            reset()
          }
        }}
      />
      <button
        type="button"
        className="fsdb-schema-addprop-ok"
        disabled={!name.trim()}
        onClick={commit}
      >
        添加
      </button>
      <button
        type="button"
        className="fsdb-tag-ft-cancel-btn"
        onClick={reset}
      >
        取消
      </button>
      {error ? <span className="fsdb-schema-addprop-err">{error}</span> : null}
    </div>
  )
}

export function TagFieldsTable({
  tagId,
  focusFieldKey,
  focusSeq = 0,
}: {
  tagId: string
  focusFieldKey?: string | null
  focusSeq?: number
}) {
  const [catalog, setCatalog] = useState(() => loadTags())
  const [typeNotice, setTypeNotice] = useState('')
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [editingView, setEditingView] = useState<{ fieldKey: string; viewId: string } | null>(null)
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null)
  const tableRef = useRef<HTMLTableElement>(null)

  useEffect(() => subscribeTags(undefined, () => setCatalog(loadTags())), [])

  const tag = catalog.find((item) => item.id === tagId)

  useEffect(() => {
    if (!tag && tagId) {
      void pullTags()
    }
  }, [tag, tagId])

  useEffect(() => {
    setEditingView(null)
    setTypeNotice('')
  }, [tagId])

  useEffect(() => {
    if (!focusFieldKey) return
    setHighlightedKey(focusFieldKey)
    const rows = tableRef.current?.querySelectorAll<HTMLElement>('tr[data-field-key]')
    const row = rows ? Array.from(rows).find((item) => item.dataset.fieldKey === focusFieldKey) : undefined
    row?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
    const timer = window.setTimeout(() => {
      setHighlightedKey((prev) => (prev === focusFieldKey ? null : prev))
    }, 1800)
    return () => window.clearTimeout(timer)
  }, [focusFieldKey, focusSeq])

  if (!tag) {
    return (
      <div className="fsdb-tag-fields-panel" data-testid="fsdb-tag-fields-panel">
        <p className="fsdb-muted">这条标签已不在目录里。</p>
      </div>
    )
  }

  const pack = tag
  const live = pack.fields.filter((field) => !field.deleted)
  const archived = pack.fields.filter((field) => field.deleted)

  function addField(name: string, type: AtomicFieldType, description: string): boolean {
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
          if (description) restored.description = description
          delete restored.deleted
          return restored
        }),
      })
      setTypeNotice(`已恢复同名归档字段「${clean}」，关联的历史数据将自动回显。`)
      return true
    }
    const key = registerTagFieldKey(clean, {
      keys: pack.fields.map((item) => item.key),
      labels: live.map((item) => item.label ?? item.key),
    })
    if (!key) return false
    const field: SchemaPackField = {
      key,
      type,
      label: clean,
      writable: true,
      ...(description ? { description } : {}),
    }
    persistPack({ ...pack, fields: [...pack.fields, field] })
    return true
  }

  function renameField(from: string, name: string): boolean {
    const others = live.filter((item) => item.key !== from)
    if (!tagFieldLabelOk(name, others.map((item) => item.label ?? item.key))) return false
    const label = name.trim()
    persistPack({
      ...pack,
      fields: pack.fields.map((row) => (row.key === from ? { ...row, label } : row)),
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
        `已将「${label}」切换为${TYPE_LABEL[nextType] ?? nextType}：历史旧值已原样保留，不兼容值会在对应记录标出，切回「${TYPE_LABEL[current.type] ?? current.type}」可无损还原。`,
      )
    } else {
      setTypeNotice('')
    }
  }

  function changeFieldEnum(key: string, nextEnum: string[]) {
    persistPack({
      ...pack,
      fields: pack.fields.map((row) => {
        if (row.key !== key) return row
        const updated = { ...row }
        if (nextEnum.length) {
          updated.enum = nextEnum
          if (updated.enumLabels) {
            const kept = Object.fromEntries(
              Object.entries(updated.enumLabels).filter(([k]) => nextEnum.includes(k)),
            )
            if (Object.keys(kept).length) updated.enumLabels = kept
            else delete updated.enumLabels
          }
        } else {
          delete updated.enum
          delete updated.enumLabels
        }
        return updated
      }),
    })
  }

  function updateFieldViews(key: string, nextViews: SchemaFieldView[]) {
    persistPack({
      ...pack,
      fields: pack.fields.map((row) => {
        if (row.key !== key) return row
        const updated = { ...row }
        if (nextViews.length) updated.views = nextViews
        else delete updated.views
        return updated
      }),
    })
  }

  function addFieldView(field: SchemaPackField) {
    const existing = field.views ?? []
    const id = `sv-${Date.now().toString(36)}`
    const name = `沙箱视图 ${existing.length + 1}`
    const code = defaultColumnSandboxCode({
      key: tagFlatColumnKey(tagId, field.key),
      label: field.label ?? field.key,
      kind: field.type,
    })
    const created: SchemaFieldView = { id, name, code }
    updateFieldViews(field.key, [...existing, created])
    setEditingView({ fieldKey: field.key, viewId: id })
  }

  function renameFieldView(field: SchemaPackField, viewId: string, nextName: string) {
    const nextViews = (field.views ?? []).map((item) =>
      item.id === viewId ? { ...item, name: nextName } : item,
    )
    updateFieldViews(field.key, nextViews)
  }

  function saveFieldViewCode(field: SchemaPackField, viewId: string, nextCode: string) {
    const nextViews = (field.views ?? []).map((item) =>
      item.id === viewId ? { ...item, code: nextCode } : item,
    )
    updateFieldViews(field.key, nextViews)
  }

  function removeFieldView(field: SchemaPackField, viewId: string) {
    const nextViews = (field.views ?? []).filter((item) => item.id !== viewId)
    if (editingView?.fieldKey === field.key && editingView.viewId === viewId) {
      setEditingView(null)
    }
    updateFieldViews(field.key, nextViews)
  }

  function reorderField(key: string, direction: -1 | 1) {
    persistPack({ ...pack, fields: moveLiveField(pack.fields, key, direction) })
  }

  function removeField(key: string) {
    const target = pack.fields.find((row) => row.key === key)
    if (editingView?.fieldKey === key) setEditingView(null)
    persistPack({ ...pack, fields: softDeleteField(pack.fields, key) })
    if (target) {
      setTypeNotice(
        `已归档字段「${target.label ?? target.key}」：历史数据未删除，可在下方「已归档字段」或记录属性区随时恢复。`,
      )
    }
  }

  function restoreFieldByKey(key: string) {
    persistPack({ ...pack, fields: restoreArchivedField(pack.fields, key) })
    setTypeNotice('')
  }

  return (
    <div className="fsdb-tag-fields-panel" data-testid="fsdb-tag-fields-panel">
      {typeNotice ? (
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
      ) : null}

      <div className="fsdb-tag-ft-wrap">
        <table ref={tableRef} className="tasks-table fsdb-tag-ft-table" data-testid="fsdb-tag-fields-table">
          <thead>
            <tr>
              <th className="fsdb-tag-ft-col-name">字段</th>
              <th className="fsdb-tag-ft-col-type">类型</th>
              <th className="fsdb-tag-ft-col-desc">描述</th>
              <th className="fsdb-tag-ft-col-opts">选项</th>
              <th className="fsdb-tag-ft-col-views">视图</th>
              <th className="fsdb-tag-ft-col-key">Key</th>
              <th className="fsdb-tag-ft-col-acts">操作</th>
            </tr>
          </thead>
          <tbody>
            {live.length ? (
              live.map((field, index) => {
                const activeView =
                  editingView?.fieldKey === field.key
                    ? (field.views ?? []).find((item) => item.id === editingView.viewId) ?? null
                    : null
                const label = field.label ?? field.key
                return (
                  <Fragment key={field.key}>
                    <tr
                      data-field-key={field.key}
                      className={`fsdb-tag-ft-row${highlightedKey === field.key ? ' is-highlighted' : ''}`}
                    >
                      <td className="fsdb-tag-ft-col-name">
                        <FieldNameCell
                          field={field}
                          onRename={(next) => renameField(field.key, next)}
                        />
                      </td>
                      <td className="fsdb-tag-ft-col-type">
                        <TypeMenu
                          value={field.type}
                          onChange={(next) => changeFieldType(field.key, next)}
                        />
                      </td>
                      <td className="fsdb-tag-ft-col-desc">
                        <FieldDescCell
                          field={field}
                          onDescribe={(next) => describeField(field.key, next)}
                        />
                      </td>
                      <td className="fsdb-tag-ft-col-opts">
                        <FieldOptionsCell
                          field={field}
                          onChangeEnum={(nextEnum) => changeFieldEnum(field.key, nextEnum)}
                        />
                      </td>
                      <td className="fsdb-tag-ft-col-views">
                        <FieldViewsCell
                          field={field}
                          editingViewId={activeView?.id ?? null}
                          onToggleEdit={(view) => {
                            setEditingView((prev) =>
                              prev?.fieldKey === field.key && prev.viewId === view.id
                                ? null
                                : { fieldKey: field.key, viewId: view.id },
                            )
                          }}
                          onAddView={() => addFieldView(field)}
                        />
                      </td>
                      <td className="fsdb-tag-ft-col-key">
                        <KeyCopyCell fieldKey={field.key} />
                      </td>
                      <td className="fsdb-tag-ft-col-acts">
                        <div className="fsdb-tag-ft-acts">
                          <button
                            type="button"
                            className="fsdb-tag-ft-icon-btn"
                            disabled={index === 0}
                            aria-label={`上移 ${label}`}
                            data-dock-tip="上移"
                            onClick={() => reorderField(field.key, -1)}
                          >
                            <ChevronUpIcon aria-hidden className="size-3.5" />
                          </button>
                          <button
                            type="button"
                            className="fsdb-tag-ft-icon-btn"
                            disabled={index === live.length - 1}
                            aria-label={`下移 ${label}`}
                            data-dock-tip="下移"
                            onClick={() => reorderField(field.key, 1)}
                          >
                            <ChevronDownIcon aria-hidden className="size-3.5" />
                          </button>
                          <button
                            type="button"
                            className="fsdb-tag-ft-icon-btn is-danger"
                            aria-label={`删除 ${label}`}
                            data-dock-tip="归档字段"
                            onClick={() => removeField(field.key)}
                          >
                            <TrashIcon aria-hidden className="size-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                    {activeView ? (
                      <FieldViewEditorRow
                        tagId={tagId}
                        field={field}
                        view={activeView}
                        onRenameView={(nextName) => renameFieldView(field, activeView.id, nextName)}
                        onSaveCode={(nextCode) => saveFieldViewCode(field, activeView.id, nextCode)}
                        onDeleteView={() => removeFieldView(field, activeView.id)}
                        onClose={() => setEditingView(null)}
                      />
                    ) : null}
                  </Fragment>
                )
              })
            ) : (
              <tr>
                <td colSpan={7} className="fsdb-tag-ft-empty-row">
                  暂无属性字段，点击下方「添加属性」定义这个标签的结构。
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="fsdb-tag-ft-foot">
        <AddFieldBar onAdd={addField} />
        {archived.length ? (
          <div className="fsdb-schema-archived fsdb-tag-ft-archived" data-testid="fsdb-tag-archived-fields">
            <button
              type="button"
              className="fsdb-schema-archived-head"
              aria-expanded={archivedOpen}
              onClick={() => setArchivedOpen((open) => !open)}
            >
              <ArchiveBoxIcon aria-hidden className="size-3.5" />
              <span>已归档字段（{archived.length}）</span>
              <ChevronDownIcon
                aria-hidden
                className={`size-3 fsdb-schema-archived-caret${archivedOpen ? ' is-open' : ''}`}
              />
            </button>
            {archivedOpen ? (
              <div className="fsdb-tag-ft-archived-list">
                {archived.map((field) => {
                  const label = field.label ?? field.key
                  return (
                    <div key={`archived:${field.key}`} className="fsdb-tag-ft-archived-row">
                      <span className="fsdb-tag-ft-archived-name" title={label}>
                        <FieldGlyph kind={field.type} />
                        <span>{label}</span>
                      </span>
                      <span className="fsdb-muted">{TYPE_LABEL[field.type] ?? field.type}</span>
                      <span className="fsdb-tag-ft-archived-desc">{field.description || '—'}</span>
                      <code className="fsdb-tag-ft-key-code">{field.key}</code>
                      <button
                        type="button"
                        className="fsdb-tag-ft-restore-btn"
                        aria-label={`恢复 ${label}`}
                        onClick={() => restoreFieldByKey(field.key)}
                      >
                        <ArrowUturnLeftIcon aria-hidden className="size-3" />
                        恢复
                      </button>
                    </div>
                  )
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}
