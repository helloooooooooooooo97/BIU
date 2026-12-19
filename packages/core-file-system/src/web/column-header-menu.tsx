import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowsUpDownIcon,
  CalculatorIcon,
  CheckIcon,
  ChevronRightIcon,
  CodeBracketIcon,
  CodeBracketSquareIcon,
  EyeSlashIcon,
  FunnelIcon,
  InformationCircleIcon,
  LockClosedIcon,
  PlusIcon,
  SparklesIcon,
  Squares2X2Icon,
  TrashIcon,
} from '@heroicons/react/24/outline'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import { OVERLAY_Z } from '@biu/biu-ui/overlay-portal'
import { useT } from '@biu/public-i18n/react'
import type { CollectionSchemaPack, FieldSpec, FieldType } from '@biu/type-file-system'
import {
  summaryOpLabel,
  summaryOpsForKind,
  type ColumnSummaryOp,
} from './column-summary.ts'
import {
  defaultColumnSandboxCode,
  resolveColumnSandboxItems,
  type ColumnSandboxItem,
  type ColumnViewConfig,
} from './column-sandbox-model.ts'
import { parseTagFlatColumnKey, tagColumnHeadLabel } from './fields.ts'
import { FieldGlyph } from './fsdb-cells.tsx'
import { FS_NAMESPACE } from './locales/index.ts'
import { persistTags, tagFieldLabelOk } from './tag-catalog.ts'

const loadColumnSandboxView = () => import('./column-sandbox-view.tsx')

const HostSourceEditor = lazy(() =>
  import('./host-source-editor.tsx').then((m) => ({ default: m.HostSourceEditor })),
)

export type ColumnHeaderMenuTarget = {
  col: {
    key: string
    field: FieldSpec
    kind: FieldType
    packId?: string
    packLabel?: string
  }
  rect: DOMRect
  anchorEl?: HTMLElement | null
  mode: 'header' | 'summary'
}

export type ColumnHeaderMenuProps = {
  target: ColumnHeaderMenuTarget
  collectionPath: string
  activeViewId: string | null
  activeViewName?: string
  tagCatalog: CollectionSchemaPack[]
  isTitle: boolean
  canHide: boolean
  canSort: boolean
  canFilter: boolean
  canGroup: boolean
  activeSortDir: 'asc' | 'desc' | null
  activeGrouped: boolean
  isFrozenEdge: boolean
  summaryOp: ColumnSummaryOp
  columnView?: ColumnViewConfig
  onClose: () => void
  onFilter: (colKey: string) => void
  onSort: (colKey: string, dir: 'asc' | 'desc' | null) => void
  onGroup: (colKey: string) => void
  onSummary: (colKey: string, op: ColumnSummaryOp) => void
  onChangeColumnView: (colKey: string, next: ColumnViewConfig | undefined) => void
  onToggleFreeze: () => void
  onHide: (colKey: string) => void
}

export function ColumnHeaderMenu({
  target,
  collectionPath,
  activeViewId,
  activeViewName,
  tagCatalog,
  isTitle,
  canHide,
  canSort,
  canFilter,
  canGroup,
  activeSortDir,
  activeGrouped,
  isFrozenEdge,
  summaryOp,
  columnView,
  onClose,
  onFilter,
  onSort,
  onGroup,
  onSummary,
  onChangeColumnView,
  onToggleFreeze,
  onHide,
}: ColumnHeaderMenuProps) {
  const t = useT(FS_NAMESPACE)
  const { col, mode } = target
  const flat = parseTagFlatColumnKey(col.key)
  const tagPack = flat ? tagCatalog.find((pack) => pack.id === flat.packId) : undefined
  const tagField = flat && tagPack ? tagPack.fields.find((item) => item.key === flat.fieldKey) : undefined
  const editableTagField = Boolean(tagPack && tagField)

  const initialName = tagColumnHeadLabel(col)
  const initialDesc = String(tagField?.description ?? col.field.description ?? '').trim()

  const [nameDraft, setNameDraft] = useState(initialName)
  const [nameError, setNameError] = useState('')
  const [descDraft, setDescDraft] = useState(initialDesc)
  const [descOpen, setDescOpen] = useState(Boolean(initialDesc))
  const [sub, setSub] = useState<'sort' | 'calculate' | 'views' | null>(mode === 'summary' ? 'calculate' : null)
  const [editingSandboxId, setEditingSandboxId] = useState<string | null>(null)
  const [codeDraft, setCodeDraft] = useState('')
  const [liveAnchor, setLiveAnchor] = useState<HTMLElement | null>(() => target.anchorEl ?? null)

  const descInputRef = useRef<HTMLInputElement>(null)
  const anchorRef = useMemo(() => ({ current: liveAnchor }), [liveAnchor])

  useEffect(() => {
    setNameDraft(initialName)
    setNameError('')
    setDescDraft(initialDesc)
    setDescOpen(Boolean(initialDesc))
    setSub(mode === 'summary' ? 'calculate' : null)
  }, [col.key, initialDesc, initialName, mode])

  useEffect(() => {
    setLiveAnchor(target.anchorEl ?? null)
  }, [target.anchorEl])

  // 滚动吸顶表头与原始 thead 切换时，同步把浮窗锚点切到当前可见的 th，避免锚点卸载或藏在工具栏后
  useEffect(() => {
    if (mode !== 'header') return
    const mainEl = target.anchorEl?.closest('.fsdb-main')
    if (!mainEl) return
    const findColTh = (root: ParentNode | null | undefined): HTMLElement | null => {
      if (!root) return null
      for (const th of root.querySelectorAll<HTMLElement>('th[data-col-key]')) {
        if (th.dataset.colKey === col.key) return th
      }
      return null
    }
    const syncHeaderAnchor = () => {
      const pinnedTh = findColTh(mainEl.querySelector('.fsdb-pinned-head-host'))
      if (pinnedTh) {
        setLiveAnchor((prev) => (prev === pinnedTh ? prev : pinnedTh))
        return
      }
      const normalTh = findColTh(mainEl.querySelector('.tasks-table thead'))
      if (normalTh) {
        setLiveAnchor((prev) => (prev === normalTh ? prev : normalTh))
      }
    }
    const pinnedHost = mainEl.querySelector('.fsdb-pinned-head-host')
    if (!pinnedHost || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(syncHeaderAnchor)
    observer.observe(pinnedHost, { childList: true })
    return () => observer.disconnect()
  }, [col.key, mode, target.anchorEl])

  function commitTagMeta() {
    if (!tagPack || !tagField) return
    const nextLabel = nameDraft.trim()
    const nextDesc = descDraft.trim()
    const labelChanged = Boolean(nextLabel && nextLabel !== (tagField.label ?? tagField.key))
    const descChanged = nextDesc !== String(tagField.description ?? '').trim()
    if (!labelChanged && !descChanged) return
    if (labelChanged) {
      const others = tagPack.fields.filter((item) => item.key !== tagField.key)
      if (!tagFieldLabelOk(nextLabel, others.map((item) => item.label ?? item.key))) {
        setNameError(t('tag.schema.duplicateNameError'))
        return
      }
    }
    setNameError('')
    void persistTags([
      {
        ...tagPack,
        fields: tagPack.fields.map((row) => {
          if (row.key !== tagField.key) return row
          const updated = { ...row }
          if (labelChanged) updated.label = nextLabel
          if (nextDesc) updated.description = nextDesc
          else delete updated.description
          return updated
        }),
      },
    ])
  }

  const dismissRef = useRef<() => void>(() => undefined)
  useLayoutEffect(() => {
    dismissRef.current = () => {
      commitTagMeta()
      onClose()
    }
  })

  const summaryOptions = summaryOpsForKind(col.kind)
  const showInfoButton = editableTagField || Boolean(initialDesc)

  const isTagOwnedViews = Boolean(tagPack && tagField)
  const viewItems = resolveColumnSandboxItems(col.key, columnView, tagCatalog)
  const activeViewKey = columnView?.activeId ?? 'default'
  const activeSandbox = activeViewKey !== 'default' ? viewItems.find((item) => item.id === activeViewKey) ?? null : null
  const editingSandbox = editingSandboxId ? viewItems.find((item) => item.id === editingSandboxId) ?? null : null
  const [compileCheck, setCompileCheck] = useState<{ ok: boolean; error?: string } | null>(null)
  useEffect(() => {
    if (!editingSandbox) {
      setCompileCheck(null)
      return
    }
    let cancelled = false
    void loadColumnSandboxView().then((mod) => {
      if (cancelled) return
      const res = mod.compileColumnSandbox(codeDraft)
      setCompileCheck(res.ok ? { ok: true } : { ok: false, error: res.error })
    })
    return () => {
      cancelled = true
    }
  }, [editingSandbox, codeDraft])

  function persistTagFieldViews(nextViews: ColumnSandboxItem[]) {
    if (!tagPack || !tagField) return
    void persistTags([
      {
        ...tagPack,
        fields: tagPack.fields.map((row) => {
          if (row.key !== tagField.key) return row
          const updated = { ...row }
          if (nextViews.length) updated.views = nextViews
          else delete updated.views
          return updated
        }),
      },
    ])
  }

  function selectSandboxView(nextId: string) {
    if (isTagOwnedViews) {
      onChangeColumnView(col.key, nextId === 'default' ? undefined : { activeId: nextId })
      return
    }
    if (!viewItems.length) {
      onChangeColumnView(col.key, undefined)
      return
    }
    onChangeColumnView(col.key, { activeId: nextId, items: viewItems })
  }

  function addSandboxView() {
    const id = `sv-${Date.now().toString(36)}`
    const name = t('sandbox.column.defaultName', { index: viewItems.length + 1 })
    const code = defaultColumnSandboxCode({ key: col.key, label: initialName, kind: col.kind })
    const created: ColumnSandboxItem = { id, name, code }
    const nextItems = [...viewItems, created]
    if (isTagOwnedViews) {
      persistTagFieldViews(nextItems)
      onChangeColumnView(col.key, { activeId: id })
      return
    }
    onChangeColumnView(col.key, { activeId: id, items: nextItems })
  }

  function removeSandboxView(id: string) {
    const rest = viewItems.filter((item) => item.id !== id)
    if (editingSandboxId === id) setEditingSandboxId(null)
    const nextActive = activeViewKey === id ? 'default' : activeViewKey
    if (isTagOwnedViews) {
      persistTagFieldViews(rest)
      onChangeColumnView(col.key, nextActive === 'default' ? undefined : { activeId: nextActive })
      return
    }
    if (!rest.length) {
      onChangeColumnView(col.key, undefined)
      return
    }
    onChangeColumnView(col.key, { activeId: nextActive, items: rest })
  }

  function saveSandboxCode(id: string, nextCode: string) {
    const nextItems = viewItems.map((item) => (item.id === id ? { ...item, code: nextCode } : item))
    if (isTagOwnedViews) {
      persistTagFieldViews(nextItems)
      // 若之前是旧视图内联 items，顺手清理成轻量 activeId 指针
      if (columnView?.items?.length) {
        onChangeColumnView(col.key, activeViewKey === 'default' ? undefined : { activeId: activeViewKey })
      }
      return
    }
    onChangeColumnView(col.key, {
      activeId: activeViewKey,
      items: nextItems,
    })
  }

  if (!liveAnchor) return null

  return (
    <HeadlessPopover
      open
      anchorRef={anchorRef}
      onOpenChange={(open) => {
        if (!open) dismissRef.current()
      }}
      side={mode === 'summary' ? 'top' : 'bottom'}
      align="start"
      sideOffset={4}
      avoidCollisions
      zIndex={OVERLAY_Z.popover}
      inside={(node) => Boolean(liveAnchor.contains(node) || target.anchorEl?.contains(node))}
    >
      <div
        className={`fsdb-col-menu${editingSandbox ? ' is-wide' : ''}`}
        data-testid="fsdb-col-header-menu"
        onClick={(event) => event.stopPropagation()}
      >
        {mode === 'summary' ? (
          <div className="fsdb-col-menu-list" role="menu" aria-label={t('column.header.summaryAria')}>
            <div className="fsdb-col-menu-subhead">{t('column.header.summaryTitle', { name: initialName })}</div>
            {summaryOptions.map((item) => {
              const active = summaryOp === item.op
              return (
                <button
                  key={item.op}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={`fsdb-col-menu-item${active ? ' is-on' : ''}`}
                  onClick={() => {
                    onSummary(col.key, item.op)
                    onClose()
                  }}
                >
                  <span className="fsdb-col-menu-item-label">{item.label}</span>
                  {active ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check" /> : null}
                </button>
              )
            })}
          </div>
        ) : (
          <>
            <div className="fsdb-col-menu-head">
              <div className="fsdb-col-menu-namebox">
                <span className="fsdb-col-menu-glyph" aria-hidden>
                  <FieldGlyph kind={col.kind} />
                </span>
                {editableTagField ? (
                  <input
                    className="fsdb-col-menu-nameinput"
                    value={nameDraft}
                    aria-label={t('column.header.nameAria')}
                    onChange={(event) => {
                      setNameDraft(event.target.value)
                      if (nameError) setNameError('')
                    }}
                    onBlur={commitTagMeta}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        commitTagMeta()
                        ;(event.currentTarget as HTMLInputElement).blur()
                      }
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        setNameDraft(initialName)
                        onClose()
                      }
                    }}
                  />
                ) : (
                  <span className="fsdb-col-menu-nametext">{initialName}</span>
                )}
                {showInfoButton ? (
                  <button
                    type="button"
                    className={`fsdb-col-menu-info${descOpen ? ' is-on' : ''}`}
                    aria-label={descOpen ? t('column.header.descCollapseAria') : t('column.header.descToggleAria')}
                    aria-pressed={descOpen}
                    data-dock-tip={t('column.header.descTip')}
                    onClick={() => {
                      const next = !descOpen
                      setDescOpen(next)
                      if (next && editableTagField) {
                        requestAnimationFrame(() => descInputRef.current?.focus())
                      }
                    }}
                  >
                    <InformationCircleIcon aria-hidden className="size-4" />
                  </button>
                ) : null}
              </div>
              {nameError ? <div className="fsdb-col-menu-err">{nameError}</div> : null}
              {descOpen ? (
                editableTagField ? (
                  <input
                    ref={descInputRef}
                    className="fsdb-col-menu-descinput"
                    value={descDraft}
                    placeholder={t('column.header.descPlaceholder')}
                    aria-label={t('column.header.descAria')}
                    onChange={(event) => setDescDraft(event.target.value)}
                    onBlur={commitTagMeta}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        commitTagMeta()
                        ;(event.currentTarget as HTMLInputElement).blur()
                      }
                    }}
                  />
                ) : initialDesc ? (
                  <div className="fsdb-col-menu-desctext">{initialDesc}</div>
                ) : null
              ) : null}
            </div>

            <div className="fsdb-col-menu-sep" />

            <div className="fsdb-col-menu-list" role="menu">
              {canFilter ? (
                <button
                  type="button"
                  role="menuitem"
                  className="fsdb-col-menu-item"
                  onClick={() => {
                    commitTagMeta()
                    onFilter(col.key)
                    onClose()
                  }}
                >
                  <FunnelIcon aria-hidden className="size-3.5 fsdb-col-menu-ico" />
                  <span className="fsdb-col-menu-item-label">{t('column.header.filter')}</span>
                </button>
              ) : null}

              {canSort ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    aria-expanded={sub === 'sort'}
                    className={`fsdb-col-menu-item${sub === 'sort' || activeSortDir ? ' is-on' : ''}`}
                    onClick={() => setSub((prev) => (prev === 'sort' ? null : 'sort'))}
                  >
                    <ArrowsUpDownIcon aria-hidden className="size-3.5 fsdb-col-menu-ico" />
                    <span className="fsdb-col-menu-item-label">{t('column.header.sort')}</span>
                    {activeSortDir ? (
                      <span className="fsdb-col-menu-meta">
                        {activeSortDir === 'asc' ? t('column.header.sortAsc') : t('column.header.sortDesc')}
                      </span>
                    ) : null}
                    <ChevronRightIcon
                      aria-hidden
                      className={`size-3.5 fsdb-col-menu-chev sidebar-chevron${sub === 'sort' ? ' is-open' : ''}`}
                    />
                  </button>
                  <div className={`fsdb-inline-fold${sub === 'sort' ? ' is-open' : ''}`} aria-hidden={sub !== 'sort'}>
                    <div className="fsdb-inline-fold-inner">
                      <div className="fsdb-col-menu-sub">
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={activeSortDir === 'asc'}
                          className={`fsdb-col-menu-item${activeSortDir === 'asc' ? ' is-on' : ''}`}
                          onClick={() => {
                            onSort(col.key, 'asc')
                            onClose()
                          }}
                        >
                          <span className="fsdb-col-menu-item-label">{t('column.header.sortAsc')}</span>
                          {activeSortDir === 'asc' ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check" /> : null}
                        </button>
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={activeSortDir === 'desc'}
                          className={`fsdb-col-menu-item${activeSortDir === 'desc' ? ' is-on' : ''}`}
                          onClick={() => {
                            onSort(col.key, 'desc')
                            onClose()
                          }}
                        >
                          <span className="fsdb-col-menu-item-label">{t('column.header.sortDesc')}</span>
                          {activeSortDir === 'desc' ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check" /> : null}
                        </button>
                        {activeSortDir ? (
                          <button
                            type="button"
                            role="menuitem"
                            className="fsdb-col-menu-item"
                            onClick={() => {
                              onSort(col.key, null)
                              onClose()
                            }}
                          >
                            <span className="fsdb-col-menu-item-label">{t('column.header.clearSort')}</span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </>
              ) : null}

              {canGroup ? (
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={activeGrouped}
                  className={`fsdb-col-menu-item${activeGrouped ? ' is-on' : ''}`}
                  onClick={() => {
                    onGroup(col.key)
                    onClose()
                  }}
                >
                  <Squares2X2Icon aria-hidden className="size-3.5 fsdb-col-menu-ico" />
                  <span className="fsdb-col-menu-item-label">{t('column.header.group')}</span>
                  {activeGrouped ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check" /> : null}
                </button>
              ) : null}

              <button
                type="button"
                role="menuitem"
                aria-expanded={sub === 'calculate'}
                className={`fsdb-col-menu-item${sub === 'calculate' || summaryOp !== 'none' ? ' is-on' : ''}`}
                onClick={() => setSub((prev) => (prev === 'calculate' ? null : 'calculate'))}
              >
                <CalculatorIcon aria-hidden className="size-3.5 fsdb-col-menu-ico" />
                <span className="fsdb-col-menu-item-label">{t('column.header.calculate')}</span>
                {summaryOp !== 'none' ? (
                  <span className="fsdb-col-menu-meta">{summaryOpLabel(summaryOp)}</span>
                ) : null}
                <ChevronRightIcon
                  aria-hidden
                  className={`size-3.5 fsdb-col-menu-chev sidebar-chevron${sub === 'calculate' ? ' is-open' : ''}`}
                />
              </button>
              <div className={`fsdb-inline-fold${sub === 'calculate' ? ' is-open' : ''}`} aria-hidden={sub !== 'calculate'}>
                <div className="fsdb-inline-fold-inner">
                  <div className="fsdb-col-menu-sub">
                    {summaryOptions.map((item) => {
                      const active = summaryOp === item.op
                      return (
                        <button
                          key={item.op}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          className={`fsdb-col-menu-item${active ? ' is-on' : ''}`}
                          onClick={() => {
                            onSummary(col.key, item.op)
                            onClose()
                          }}
                        >
                          <span className="fsdb-col-menu-item-label">{item.label}</span>
                          {active ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check" /> : null}
                        </button>
                      )
                    })}
                  </div>
                </div>
              </div>

              {!isTitle ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    aria-expanded={sub === 'views'}
                    className={`fsdb-col-menu-item${sub === 'views' || activeSandbox ? ' is-on' : ''}`}
                    onClick={() => setSub((prev) => (prev === 'views' ? null : 'views'))}
                  >
                    <CodeBracketSquareIcon aria-hidden className="size-3.5 fsdb-col-menu-ico" />
                    <span className="fsdb-col-menu-item-label">{t('column.header.propView')}</span>
                    <span className="fsdb-col-menu-meta">
                      {activeSandbox ? activeSandbox.name : t('column.header.defaultView')}
                    </span>
                    <ChevronRightIcon
                      aria-hidden
                      className={`size-3.5 fsdb-col-menu-chev sidebar-chevron${sub === 'views' ? ' is-open' : ''}`}
                    />
                  </button>
                  <div className={`fsdb-inline-fold${sub === 'views' ? ' is-open' : ''}`} aria-hidden={sub !== 'views'}>
                    <div className="fsdb-inline-fold-inner">
                      <div className="fsdb-col-menu-sub fsdb-col-view-sub">
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={activeViewKey === 'default'}
                          className={`fsdb-col-menu-item${activeViewKey === 'default' ? ' is-on' : ''}`}
                          onClick={() => selectSandboxView('default')}
                        >
                          <span className="fsdb-col-menu-item-label">{t('column.header.defaultView')}</span>
                          {activeViewKey === 'default' ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check" /> : null}
                        </button>
                        {viewItems.map((item) => {
                          const active = activeViewKey === item.id
                          const editing = editingSandboxId === item.id
                          return (
                            <div key={item.id} className="fsdb-col-view-entry">
                              <div className={`fsdb-col-view-row${active ? ' is-on' : ''}`}>
                                <button
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={active}
                                  className="fsdb-col-view-pick"
                                  onClick={() => selectSandboxView(item.id)}
                                >
                                  <span className="fsdb-col-menu-item-label">{item.name}</span>
                                  {active ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check" /> : null}
                                </button>
                                <div className="fsdb-col-view-acts">
                                  <button
                                    type="button"
                                    className="fsdb-col-view-act"
                                    aria-label={t('column.header.askAgentAria', { name: item.name })}
                                    data-dock-tip={t('column.header.askAgentTip')}
                                    onClick={() => {
                                      void loadColumnSandboxView().then((mod) => {
                                        mod.askAgentEditColumnSandbox({
                                          collectionPath,
                                          viewId: activeViewId,
                                          viewName: activeViewName,
                                          columnKey: col.key,
                                          columnLabel: initialName,
                                          kind: col.kind,
                                          sandbox: item,
                                          tagPackId: tagPack?.id,
                                          tagFieldKey: tagField?.key,
                                        })
                                      })
                                      onClose()
                                    }}
                                  >
                                    <SparklesIcon aria-hidden className="size-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    className={`fsdb-col-view-act${editing ? ' is-on' : ''}`}
                                    aria-label={t('column.header.editCodeAria', { name: item.name })}
                                    data-dock-tip={editing ? t('column.header.collapseCodeTip') : t('column.header.editCodeTip')}
                                    onClick={() => {
                                      if (editing) {
                                        setEditingSandboxId(null)
                                      } else {
                                        setEditingSandboxId(item.id)
                                        setCodeDraft(item.code)
                                      }
                                    }}
                                  >
                                    <CodeBracketIcon aria-hidden className="size-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    className="fsdb-col-view-act is-danger"
                                    aria-label={t('column.header.deleteViewAria', { name: item.name })}
                                    data-dock-tip={t('column.header.deleteTip')}
                                    onClick={() => removeSandboxView(item.id)}
                                  >
                                    <TrashIcon aria-hidden className="size-3.5" />
                                  </button>
                                </div>
                              </div>
                              {editing ? (
                                <div className="fsdb-col-view-editor">
                                  <div className="fsdb-col-view-cm">
                                    <Suspense fallback={<div className="fsdb-col-view-loading">{t('column.header.loadingEditor')}</div>}>
                                      <HostSourceEditor
                                        key={item.id}
                                        value={codeDraft}
                                        writable
                                        language="javascript"
                                        testId="fsdb-col-sandbox-editor"
                                        onChange={(nextCode) => {
                                          setCodeDraft(nextCode)
                                          saveSandboxCode(item.id, nextCode)
                                        }}
                                      />
                                    </Suspense>
                                  </div>
                                  <div className="fsdb-col-view-status">
                                    {compileCheck?.ok ? (
                                      <span className="fsdb-col-view-ok">{t('column.header.compileApplied')}</span>
                                    ) : (
                                      <span className="fsdb-col-view-fail" title={compileCheck?.error}>
                                        {compileCheck?.error || t('column.header.compileFailed')}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              ) : null}
                            </div>
                          )
                        })}
                        <button
                          type="button"
                          role="menuitem"
                          className="fsdb-col-menu-item fsdb-col-view-add"
                          data-testid="fsdb-col-sandbox-add"
                          onClick={addSandboxView}
                        >
                          <PlusIcon aria-hidden className="size-3.5 fsdb-col-menu-ico" />
                          <span className="fsdb-col-menu-item-label">{t('column.header.addSandboxView')}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </>
              ) : null}

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={isFrozenEdge}
                className={`fsdb-col-menu-item${isFrozenEdge ? ' is-on' : ''}`}
                onClick={() => {
                  onToggleFreeze()
                  onClose()
                }}
              >
                <LockClosedIcon aria-hidden className="size-3.5 fsdb-col-menu-ico" />
                <span className="fsdb-col-menu-item-label">
                  {isFrozenEdge
                    ? t('column.header.unfreeze')
                    : isTitle
                      ? t('column.header.freezeThis')
                      : t('column.header.freezeUpTo')}
                </span>
                {isFrozenEdge ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check" /> : null}
              </button>

              {canHide ? (
                <>
                  <div className="fsdb-col-menu-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="fsdb-col-menu-item"
                    onClick={() => {
                      onHide(col.key)
                      onClose()
                    }}
                  >
                    <EyeSlashIcon aria-hidden className="size-3.5 fsdb-col-menu-ico" />
                    <span className="fsdb-col-menu-item-label">{t('column.header.hideColumn')}</span>
                  </button>
                </>
              ) : null}
            </div>
          </>
        )}
      </div>
    </HeadlessPopover>
  )
}
