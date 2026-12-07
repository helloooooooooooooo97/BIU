import { useState, type ComponentType, type ReactElement } from 'react'
import {
  CheckIcon,
  ChevronRightIcon,
  CodeBracketIcon,
  DocumentTextIcon,
  EyeSlashIcon,
  ListBulletIcon,
  LockOpenIcon,
  PencilSquareIcon,
  PlusIcon,
  Squares2X2Icon,
  TableCellsIcon,
  TrashIcon,
} from '@heroicons/react/16/solid'
import type { CollectionRowViewType, CollectionViewType } from '@biu/type-file-system/ui'
import {
  DEFAULT_RECORD_LAYOUT_ID,
  DEFAULT_RECORD_PROP_VIEW_ID,
  HIDDEN_CONTENT_VIEW_ID,
  SOURCE_RECORD_PROP_VIEW_ID,
} from '@biu/type-file-system/record-views'
import { WORKSPACE_MEMBERS_COLLECTION_PATH, normalizeCollectionPath } from '../paths.ts'
import type { FilterGroup, SortRule } from '../query-logic.ts'
import { LocalText } from './controls.tsx'
import { recordContentFallback, useDatabaseUi } from './database-ui.ts'
import {
  createViewDetailLayout,
  createViewDetailSlotSandbox,
  deleteViewDetailLayout,
  deleteViewDetailSlotSandbox,
  patchViewDetailLayout,
  renameViewDetailLayout,
} from './view-detail-template.tsx'
import type { ViewMode } from './fields.ts'
import { ModeGlyph, VIEW_MODES } from './fsdb-cells.tsx'
import {
  FilterQueryMenu,
  GroupAccordionSelect,
  GroupQueryMenu,
  SortQueryMenu,
  type GroupMenuBucket,
  type QueryField,
} from './query-menus.tsx'
import { canEditSavedView, canManageSavedView, PAGE_SIZES, type GroupConfig, type SavedView } from './saved-view.ts'
import type { TableSandboxItem } from '../shared/table-sandbox-model.ts'
import { SandboxKindIcon } from '@biu/web-sandbox/kind-icon'

export type ViewSettingsTab = 'view' | 'columns' | 'filter' | 'sort' | 'group'

const TABS: Array<{ id: ViewSettingsTab; label: string }> = [
  { id: 'view', label: '视图' },
  { id: 'columns', label: '属性' },
  { id: 'filter', label: '筛选' },
  { id: 'sort', label: '排序' },
  { id: 'group', label: '分组' },
]

export function ViewSettingsMenu({
  tab,
  onTabChange,
  sheet,
  collectionPath,
  activeView,
  commitViewName,
  onSaveAsPersonal,
  onToggleViewLock,
  mode,
  setMode,
  extraViews,
  extraRows,
  sandboxViews = [],
  onCreateSandboxView,
  patchActiveView,
  wrapCells,
  setWrap,
  truncateCells,
  setTruncate,
  showRowNumbers,
  setRowNumbers,
  parentKey,
  showTree,
  setTree,
  pageSize,
  changePageSize,
  renderVisibleColumnsFlyout,
  filterActive,
  filterTree,
  filterFields,
  filterValueOptions,
  applyFilterTree,
  sortCustom,
  sorts,
  sortFields,
  applySorts,
  grouping,
  groupBy,
  groupConfig,
  panelGroups,
  groupFields,
  setGroupKey,
  setGroupSettings,
  onClose,
}: {
  tab: ViewSettingsTab
  onTabChange: (next: ViewSettingsTab) => void
  sheet: boolean
  collectionPath: string
  title?: string
  activeView?: SavedView
  commitViewName: (viewId: string, raw: string) => void
  onSaveAsPersonal?: () => void
  onToggleViewLock?: (view: SavedView) => void
  mode: ViewMode
  setMode: (next: ViewMode) => void
  extraViews: CollectionViewType[]
  extraRows: CollectionRowViewType[]
  sandboxViews?: TableSandboxItem[]
  onCreateSandboxView?: () => void
  patchActiveView: (patch: Partial<SavedView>) => void
  wrapCells: boolean
  setWrap: (next: boolean) => void
  truncateCells: boolean
  setTruncate: (next: boolean) => void
  showRowNumbers: boolean
  setRowNumbers: (next: boolean) => void
  parentKey?: string | null
  showTree: boolean
  setTree: (next: boolean) => void
  pageSize: number
  changePageSize: (next: number) => void
  renderVisibleColumnsFlyout: () => ReactElement
  filterActive: boolean
  filterTree: FilterGroup
  filterFields: QueryField[]
  filterValueOptions: (field: QueryField) => Array<{ value: string; label: string }>
  applyFilterTree: (next: FilterGroup) => void
  sortCustom: boolean
  sorts: SortRule[]
  sortFields: QueryField[]
  applySorts: (next: SortRule[]) => void
  grouping: boolean
  groupBy: string
  groupConfig?: GroupConfig
  panelGroups: GroupMenuBucket[]
  groupFields: QueryField[]
  setGroupKey: (next: string) => void
  setGroupSettings: (next: GroupConfig | undefined) => void
  onClose: () => void
}) {
  const [openAcc, setOpenAcc] = useState<'mode' | 'detail' | 'detailProp' | 'detailContent' | 'pageSize' | null>(null)
  const [creatingDetail, setCreatingDetail] = useState<'prop' | 'content' | null>(null)
  const [renamingDetailId, setRenamingDetailId] = useState('')
  const [renameDetailDraft, setRenameDetailDraft] = useState('')
  const dbUi = useDatabaseUi()
  const isMembersCollection = normalizeCollectionPath(collectionPath) === WORKSPACE_MEMBERS_COLLECTION_PATH
  const isLocked = Boolean(activeView?.locked)
  const canEdit = Boolean(!sheet && activeView && canEditSavedView(activeView))
  const canManage = Boolean(!sheet && activeView && canManageSavedView(activeView))
  const readOnlyOrLocked = Boolean(!sheet && activeView && !canEdit)
  const detailLayouts = activeView?.detailLayouts ?? []
  const detailPropViews = activeView?.detailPropViews ?? []
  const detailViews = activeView?.detailViews ?? []
  const activeDetailLayoutId = activeView?.defaultDetailLayoutId || DEFAULT_RECORD_LAYOUT_ID
  const activeDetailLayout =
    activeDetailLayoutId === DEFAULT_RECORD_LAYOUT_ID
      ? undefined
      : detailLayouts.find((item) => item.id === activeDetailLayoutId)
  const activeDetailLabel = activeDetailLayout?.name ?? '默认视图'

  const registeredContentModes = dbUi?.contentViews(collectionPath) ?? []
  const fallbackContentId = registeredContentModes[0]?.id || recordContentFallback(collectionPath)
  const builtinContentModes: Array<{ id: string; label: string; Icon?: ComponentType<{ className?: string }> }> =
    registeredContentModes.length
      ? [...registeredContentModes, { id: HIDDEN_CONTENT_VIEW_ID, label: '隐藏', Icon: EyeSlashIcon }]
      : fallbackContentId === 'chat'
        ? [
            { id: 'chat', label: '对话', Icon: DocumentTextIcon },
            { id: HIDDEN_CONTENT_VIEW_ID, label: '隐藏', Icon: EyeSlashIcon },
          ]
        : [
            { id: 'doc', label: '文档', Icon: DocumentTextIcon },
            { id: 'outline', label: '大纲', Icon: ListBulletIcon },
            { id: 'table', label: '表格', Icon: TableCellsIcon },
            { id: 'source', label: '源码', Icon: CodeBracketIcon },
            { id: HIDDEN_CONTENT_VIEW_ID, label: '隐藏', Icon: EyeSlashIcon },
          ]

  const activeLayoutPropId = activeDetailLayout?.propViewId || DEFAULT_RECORD_PROP_VIEW_ID
  const activeLayoutContentId = activeDetailLayout?.contentViewId || fallbackContentId
  const activeLayoutPropLabel =
    activeLayoutPropId === DEFAULT_RECORD_PROP_VIEW_ID
      ? '表格'
      : activeLayoutPropId === SOURCE_RECORD_PROP_VIEW_ID
        ? '源码'
        : activeLayoutPropId === HIDDEN_CONTENT_VIEW_ID
          ? '隐藏'
          : (detailPropViews.find((item) => item.id === activeLayoutPropId)?.name ?? '表格')
  const activeLayoutContentLabel =
    builtinContentModes.find((item) => item.id === activeLayoutContentId)?.label ??
    detailViews.find((item) => item.id === activeLayoutContentId)?.name ??
    builtinContentModes[0]?.label ??
    '文档'

  function commitRenameDetail(layoutId: string, raw: string) {
    setRenamingDetailId('')
    if (!activeView || !canEdit) return
    renameViewDetailLayout(activeView, layoutId, raw, patchActiveView)
  }

  function removeDetailLayout(layoutId: string) {
    if (!activeView || !canEdit) return
    if (activeDetailLayoutId === layoutId) setOpenAcc(null)
    deleteViewDetailLayout(activeView, layoutId, patchActiveView)
  }

  const modeOptions = [
    ...VIEW_MODES.map((opt) => ({
      value: opt.id,
      label: opt.label,
      icon: <ModeGlyph id={opt.id} extra={extraViews} rows={extraRows} />,
    })),
    ...sandboxViews.map((opt) => ({
      value: opt.id,
      label: opt.name,
      icon: <SandboxKindIcon />,
    })),
    ...extraViews.map((opt) => ({
      value: opt.id,
      label: opt.label,
      icon: <ModeGlyph id={opt.id} extra={extraViews} rows={extraRows} />,
    })),
    ...extraRows.map((opt) => ({
      value: opt.id,
      label: opt.label,
      icon: <ModeGlyph id={opt.id} extra={extraViews} rows={extraRows} />,
    })),
  ]

  const pageSizeOptions = PAGE_SIZES.map((size) => ({
    value: String(size),
    label: `${size}条`,
  }))

  const hasDot = (id: ViewSettingsTab) =>
    (id === 'filter' && filterActive) ||
    (id === 'sort' && sortCustom) ||
    (id === 'group' && grouping)

  return (
    <div className="fsdb-vset" role="dialog" aria-label="视图设置" data-testid="fsdb-view-settings">
      <div className="fsdb-vset-tabs" role="tablist">
        {TABS.map((item) => {
          const active = tab === item.id
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`fsdb-vset-tab${active ? ' is-active' : ''}`}
              data-testid={`fsdb-vset-tab-${item.id}`}
              onClick={() => {
                setOpenAcc(null)
                onTabChange(item.id)
              }}
            >
              <span>{item.label}</span>
              {hasDot(item.id) ? <span className="fsdb-vset-tab-dot" aria-hidden /> : null}
            </button>
          )
        })}
      </div>

      <div className="fsdb-vset-body">
        {readOnlyOrLocked && activeView ? (
          <div
            className="fsdb-vset-readonly-banner"
            data-testid="fsdb-vset-readonly-banner"
            style={{
              padding: '8px 10px',
              marginBottom: 8,
              borderRadius: 8,
              background: 'var(--bg-subtle, rgba(255,255,255,0.04))',
              fontSize: 12,
              lineHeight: 1.5,
              color: 'var(--text-muted, #9aa0a6)',
            }}
          >
            <div>
              {isLocked
                ? isMembersCollection
                  ? '当前视图已由管理员锁定（动态成员组），筛选与排序仅临时预览，解锁后可修改。'
                  : '当前视图已锁定，筛选与排序仅临时预览，解锁后可修改配置。'
                : '当前视图为只读，筛选、排序、分组与排版仅临时预览，不会修改原视图。'}
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
              {isLocked && canManage && onToggleViewLock ? (
                <button
                  type="button"
                  className="fsdb-vset-mode-add"
                  data-testid="fsdb-vset-unlock-btn"
                  onClick={() => {
                    onToggleViewLock(activeView)
                  }}
                >
                  <LockOpenIcon aria-hidden className="size-[13px]" />
                  <span>解锁</span>
                </button>
              ) : null}
              {onSaveAsPersonal ? (
                <button
                  type="button"
                  className="fsdb-vset-mode-add"
                  data-testid="fsdb-vset-save-as-personal"
                  onClick={() => {
                    setOpenAcc(null)
                    onSaveAsPersonal()
                    onClose()
                  }}
                >
                  <PlusIcon aria-hidden className="size-[14px]" />
                  <span>另存为我的视图</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {tab === 'view' ? (
          <>
            {!sheet && activeView && canEdit ? (
              <LocalText
                className="fsdb-vset-name-input"
                value={activeView.name}
                aria-label="视图名称"
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  event.currentTarget.blur()
                }}
                onCommit={(raw) => commitViewName(activeView.id, raw)}
              />
            ) : null}

            {canEdit || sheet ? (
              <GroupAccordionSelect
                testId="fsdb-vset-mode-row"
                label="视图类型"
                value={mode}
                options={modeOptions}
                open={openAcc === 'mode'}
                onToggle={() => setOpenAcc((prev) => (prev === 'mode' ? null : 'mode'))}
                onSelect={(next) => {
                  setOpenAcc(null)
                  setMode(next as ViewMode)
                  patchActiveView({ mode: next as ViewMode })
                }}
              />
            ) : null}

            {canEdit && openAcc === 'mode' && onCreateSandboxView && !sheet ? (
              <button
                type="button"
                className="fsdb-vset-mode-add"
                data-testid="fsdb-sandbox-view-create"
                onClick={() => {
                  setOpenAcc(null)
                  onCreateSandboxView()
                  onClose()
                }}
              >
                <PlusIcon aria-hidden className="size-[14px]" />
                <span>新建沙箱视图</span>
              </button>
            ) : null}

            {mode === 'table' ? (
              <>
                <div className="fsdb-group-panel-row">
                  <span className="fsdb-group-panel-label">单元格换行</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={wrapCells}
                    aria-label="单元格换行"
                    className={`fsdb-group-switch${wrapCells ? ' is-on' : ''}`}
                    onClick={() => setWrap(!wrapCells)}
                  >
                    <span className="fsdb-group-switch-thumb" />
                  </button>
                </div>

                <div className="fsdb-group-panel-row">
                  <span className="fsdb-group-panel-label">显示序号</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={showRowNumbers}
                    aria-label="显示序号"
                    className={`fsdb-group-switch${showRowNumbers ? ' is-on' : ''}`}
                    onClick={() => setRowNumbers(!showRowNumbers)}
                  >
                    <span className="fsdb-group-switch-thumb" />
                  </button>
                </div>

                <div className="fsdb-group-panel-row">
                  <span className="fsdb-group-panel-label">文本缩略</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={truncateCells}
                    aria-label="文本缩略"
                    className={`fsdb-group-switch${truncateCells ? ' is-on' : ''}`}
                    onClick={() => setTruncate(!truncateCells)}
                  >
                    <span className="fsdb-group-switch-thumb" />
                  </button>
                </div>

                {parentKey ? (
                  <div className="fsdb-group-panel-row">
                    <span className="fsdb-group-panel-label">树形展示</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={showTree}
                      aria-label="树形展示"
                      className={`fsdb-group-switch${showTree ? ' is-on' : ''}`}
                      onClick={() => setTree(!showTree)}
                    >
                      <span className="fsdb-group-switch-thumb" />
                    </button>
                  </div>
                ) : null}
              </>
            ) : null}

            {!sheet && activeView ? (
              <div className="fsdb-group-acc-row" data-testid="fsdb-vset-detail-row">
                <button
                  type="button"
                  className={`fsdb-group-acc-btn${openAcc === 'detail' ? ' is-open' : ''}`}
                  aria-expanded={openAcc === 'detail'}
                  onClick={() => setOpenAcc((prev) => (prev === 'detail' ? null : 'detail'))}
                >
                  <span className="fsdb-group-panel-label">详情页展示</span>
                  <span className="fsdb-group-acc-val">
                    <span className="fsdb-group-acc-val-text">{activeDetailLabel}</span>
                    <ChevronRightIcon
                      aria-hidden
                      className={`size-3.5 fsdb-col-menu-chev sidebar-chevron${openAcc === 'detail' ? ' is-open' : ''}`}
                    />
                  </span>
                </button>
                <div className={`fsdb-inline-fold${openAcc === 'detail' ? ' is-open' : ''}`} aria-hidden={openAcc !== 'detail'}>
                  <div className="fsdb-inline-fold-inner">
                    <div className="fsdb-inline-sub" role="menu">
                      <div className={`tasks-viewdd-item${activeDetailLayoutId === DEFAULT_RECORD_LAYOUT_ID ? ' is-active' : ''}`}>
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={activeDetailLayoutId === DEFAULT_RECORD_LAYOUT_ID}
                          className="tasks-viewdd-item-main fsdb-tool-row"
                          data-testid="fsdb-vset-detail-default"
                          disabled={!canEdit}
                          onClick={() => {
                            if (!canEdit) return
                            patchActiveView({ defaultDetailLayoutId: undefined })
                            setOpenAcc(null)
                          }}
                        >
                          <Squares2X2Icon aria-hidden className="tasks-viewdd-item-ico" />
                          <span className="tasks-viewdd-item-name">默认视图</span>
                          {activeDetailLayoutId === DEFAULT_RECORD_LAYOUT_ID ? (
                            <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check ml-auto" />
                          ) : null}
                        </button>
                      </div>
                      {detailLayouts.map((item) => {
                        const active = item.id === activeDetailLayoutId
                        return (
                          <div key={item.id} className={`tasks-viewdd-item${active ? ' is-active' : ''}`}>
                            {renamingDetailId === item.id ? (
                              <div className="tasks-viewdd-item-main fsdb-tool-row">
                                <Squares2X2Icon aria-hidden className="tasks-viewdd-item-ico" />
                                <input
                                  className="tasks-viewdd-item-name"
                                  aria-label={`详情模板名称 ${item.name}`}
                                  value={renameDetailDraft}
                                  autoFocus
                                  onChange={(event) => setRenameDetailDraft(event.target.value)}
                                  onKeyDown={(event) => {
                                    if (event.nativeEvent.isComposing) return
                                    if (event.key === 'Enter') {
                                      event.preventDefault()
                                      commitRenameDetail(item.id, renameDetailDraft)
                                    }
                                    if (event.key === 'Escape') {
                                      event.preventDefault()
                                      setRenamingDetailId('')
                                    }
                                  }}
                                  onBlur={() => {
                                    if (renamingDetailId === item.id) {
                                      commitRenameDetail(item.id, renameDetailDraft)
                                    }
                                  }}
                                />
                              </div>
                            ) : (
                              <button
                                type="button"
                                role="menuitemradio"
                                aria-checked={active}
                                className="tasks-viewdd-item-main fsdb-tool-row"
                                data-testid={`fsdb-vset-detail-${item.id}`}
                                disabled={!canEdit}
                                onClick={() => {
                                  if (!canEdit) return
                                  patchActiveView({ defaultDetailLayoutId: item.id })
                                  setOpenAcc(null)
                                }}
                              >
                                <Squares2X2Icon aria-hidden className="tasks-viewdd-item-ico" />
                                <span className="tasks-viewdd-item-name">{item.name}</span>
                                {active ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check ml-auto" /> : null}
                              </button>
                            )}
                            {canEdit ? (
                              <span className="tasks-viewdd-item-actions">
                                <button
                                  type="button"
                                  className="tasks-viewdd-act"
                                  title="重命名"
                                  aria-label={`重命名 ${item.name}`}
                                  onMouseDown={(event) => event.preventDefault()}
                                  onClick={(event) => {
                                    event.preventDefault()
                                    event.stopPropagation()
                                    setRenamingDetailId(item.id)
                                    setRenameDetailDraft(item.name)
                                  }}
                                >
                                  <PencilSquareIcon aria-hidden className="size-[14px]" />
                                </button>
                                <button
                                  type="button"
                                  className="tasks-viewdd-act is-danger"
                                  title="删除"
                                  aria-label={`删除 ${item.name}`}
                                  data-testid={`fsdb-vset-detail-delete-${item.id}`}
                                  onMouseDown={(event) => event.preventDefault()}
                                  onClick={(event) => {
                                    event.preventDefault()
                                    event.stopPropagation()
                                    removeDetailLayout(item.id)
                                  }}
                                >
                                  <TrashIcon aria-hidden className="size-[14px]" />
                                </button>
                              </span>
                            ) : null}
                          </div>
                        )
                      })}
                      {canEdit ? (
                        <div className="tasks-viewdd-item">
                          <button
                            type="button"
                            role="menuitem"
                            className="tasks-viewdd-item-main fsdb-tool-row"
                            data-testid="fsdb-vset-detail-create-layout"
                            onClick={() => {
                              createViewDetailLayout({
                                activeView,
                                fallbackContent: fallbackContentId,
                                patchView: patchActiveView,
                              })
                              setOpenAcc(null)
                            }}
                          >
                            <PlusIcon aria-hidden className="tasks-viewdd-item-ico" />
                            <span className="tasks-viewdd-item-name">新建详情模板</span>
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                </div>
                {activeDetailLayout ? (
                  <div
                    data-testid="fsdb-vset-detail-slots"
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 1,
                      margin: '2px 0 4px 12px',
                      paddingLeft: 8,
                      borderLeft: '1px solid var(--biu-color-border)',
                    }}
                  >
                    <div className="fsdb-group-acc-row" data-testid="fsdb-vset-detail-prop-row">
                      <button
                        type="button"
                        className={`fsdb-group-acc-btn${openAcc === 'detailProp' ? ' is-open' : ''}`}
                        aria-expanded={openAcc === 'detailProp'}
                        onClick={() => setOpenAcc((prev) => (prev === 'detailProp' ? null : 'detailProp'))}
                      >
                        <span className="fsdb-group-panel-label">属性视图</span>
                        <span className="fsdb-group-acc-val">
                          <span className="fsdb-group-acc-val-text">{activeLayoutPropLabel}</span>
                          <ChevronRightIcon
                            aria-hidden
                            className={`size-3.5 fsdb-col-menu-chev sidebar-chevron${openAcc === 'detailProp' ? ' is-open' : ''}`}
                          />
                        </span>
                      </button>
                      <div
                        className={`fsdb-inline-fold${openAcc === 'detailProp' ? ' is-open' : ''}`}
                        aria-hidden={openAcc !== 'detailProp'}
                      >
                        <div className="fsdb-inline-fold-inner">
                          <div className="fsdb-inline-sub" role="menu">
                            {(
                              [
                                { id: DEFAULT_RECORD_PROP_VIEW_ID, label: '表格', Icon: TableCellsIcon },
                                { id: SOURCE_RECORD_PROP_VIEW_ID, label: '源码', Icon: CodeBracketIcon },
                                { id: HIDDEN_CONTENT_VIEW_ID, label: '隐藏', Icon: EyeSlashIcon },
                              ] as const
                            ).map(({ id, label, Icon }) => {
                              const selected = activeLayoutPropId === id
                              return (
                                <div key={id} className={`tasks-viewdd-item${selected ? ' is-active' : ''}`}>
                                  <button
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={selected}
                                    className="tasks-viewdd-item-main fsdb-tool-row"
                                    data-testid={`fsdb-vset-detail-prop-${id}`}
                                    disabled={!canEdit}
                                    onClick={() => {
                                      if (!canEdit) return
                                      patchViewDetailLayout(activeView, activeDetailLayout.id, { propViewId: id }, patchActiveView)
                                      setOpenAcc(null)
                                    }}
                                  >
                                    <Icon aria-hidden className="tasks-viewdd-item-ico" />
                                    <span className="tasks-viewdd-item-name">{label}</span>
                                    {selected ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check ml-auto" /> : null}
                                  </button>
                                </div>
                              )
                            })}
                            {detailPropViews.map((item) => {
                              const selected = activeLayoutPropId === item.id
                              return (
                                <div key={item.id} className={`tasks-viewdd-item${selected ? ' is-active' : ''}`}>
                                  <button
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={selected}
                                    className="tasks-viewdd-item-main fsdb-tool-row"
                                    data-testid={`fsdb-vset-detail-prop-${item.id}`}
                                    disabled={!canEdit}
                                    onClick={() => {
                                      if (!canEdit) return
                                      patchViewDetailLayout(activeView, activeDetailLayout.id, { propViewId: item.id }, patchActiveView)
                                      setOpenAcc(null)
                                    }}
                                  >
                                    <SandboxKindIcon className="tasks-viewdd-item-ico" />
                                    <span className="tasks-viewdd-item-name">{item.name}</span>
                                    {selected ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check ml-auto" /> : null}
                                  </button>
                                  {canEdit ? (
                                    <span className="tasks-viewdd-item-actions">
                                      <button
                                        type="button"
                                        className="tasks-viewdd-act is-danger"
                                        title="删除"
                                        aria-label={`删除属性沙箱 ${item.name}`}
                                        data-testid={`fsdb-vset-detail-prop-delete-${item.id}`}
                                        onMouseDown={(event) => event.preventDefault()}
                                        onClick={(event) => {
                                          event.preventDefault()
                                          event.stopPropagation()
                                          deleteViewDetailSlotSandbox(activeView, 'prop', item.id, fallbackContentId, patchActiveView)
                                        }}
                                      >
                                        <TrashIcon aria-hidden className="size-[14px]" />
                                      </button>
                                    </span>
                                  ) : null}
                                </div>
                              )
                            })}
                            {canEdit ? (
                              <div className="tasks-viewdd-item">
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="tasks-viewdd-item-main fsdb-tool-row"
                                  data-testid="fsdb-vset-detail-create-prop"
                                  disabled={creatingDetail !== null}
                                  onClick={() => {
                                    if (creatingDetail) return
                                    setCreatingDetail('prop')
                                    void createViewDetailSlotSandbox({
                                      collectionPath,
                                      activeView,
                                      layoutId: activeDetailLayout.id,
                                      kind: 'prop',
                                      patchView: patchActiveView,
                                    })
                                      .then(() => setOpenAcc(null))
                                      .catch((error) => {
                                        console.warn('[view-settings] create detail prop sandbox failed', error)
                                      })
                                      .finally(() => {
                                        setCreatingDetail(null)
                                      })
                                  }}
                                >
                                  <PlusIcon aria-hidden className="tasks-viewdd-item-ico" />
                                  <span className="tasks-viewdd-item-name">
                                    {creatingDetail === 'prop' ? '正在创建…' : '新建属性沙箱'}
                                  </span>
                                </button>
                              </div>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="fsdb-group-acc-row" data-testid="fsdb-vset-detail-content-row">
                      <button
                        type="button"
                        className={`fsdb-group-acc-btn${openAcc === 'detailContent' ? ' is-open' : ''}`}
                        aria-expanded={openAcc === 'detailContent'}
                        onClick={() => setOpenAcc((prev) => (prev === 'detailContent' ? null : 'detailContent'))}
                      >
                        <span className="fsdb-group-panel-label">内容视图</span>
                        <span className="fsdb-group-acc-val">
                          <span className="fsdb-group-acc-val-text">{activeLayoutContentLabel}</span>
                          <ChevronRightIcon
                            aria-hidden
                            className={`size-3.5 fsdb-col-menu-chev sidebar-chevron${openAcc === 'detailContent' ? ' is-open' : ''}`}
                          />
                        </span>
                      </button>
                      <div
                        className={`fsdb-inline-fold${openAcc === 'detailContent' ? ' is-open' : ''}`}
                        aria-hidden={openAcc !== 'detailContent'}
                      >
                        <div className="fsdb-inline-fold-inner">
                          <div className="fsdb-inline-sub" role="menu">
                            {builtinContentModes.map(({ id, label, Icon }) => {
                              const selected = activeLayoutContentId === id
                              const ModeIcon = Icon ?? DocumentTextIcon
                              return (
                                <div key={id} className={`tasks-viewdd-item${selected ? ' is-active' : ''}`}>
                                  <button
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={selected}
                                    className="tasks-viewdd-item-main fsdb-tool-row"
                                    data-testid={`fsdb-vset-detail-content-${id}`}
                                    disabled={!canEdit}
                                    onClick={() => {
                                      if (!canEdit) return
                                      patchViewDetailLayout(activeView, activeDetailLayout.id, { contentViewId: id }, patchActiveView)
                                      setOpenAcc(null)
                                    }}
                                  >
                                    <ModeIcon aria-hidden className="tasks-viewdd-item-ico" />
                                    <span className="tasks-viewdd-item-name">{label}</span>
                                    {selected ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check ml-auto" /> : null}
                                  </button>
                                </div>
                              )
                            })}
                            {detailViews.map((item) => {
                              const selected = activeLayoutContentId === item.id
                              return (
                                <div key={item.id} className={`tasks-viewdd-item${selected ? ' is-active' : ''}`}>
                                  <button
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={selected}
                                    className="tasks-viewdd-item-main fsdb-tool-row"
                                    data-testid={`fsdb-vset-detail-content-${item.id}`}
                                    disabled={!canEdit}
                                    onClick={() => {
                                      if (!canEdit) return
                                      patchViewDetailLayout(activeView, activeDetailLayout.id, { contentViewId: item.id }, patchActiveView)
                                      setOpenAcc(null)
                                    }}
                                  >
                                    <SandboxKindIcon className="tasks-viewdd-item-ico" />
                                    <span className="tasks-viewdd-item-name">{item.name}</span>
                                    {selected ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check ml-auto" /> : null}
                                  </button>
                                  {canEdit ? (
                                    <span className="tasks-viewdd-item-actions">
                                      <button
                                        type="button"
                                        className="tasks-viewdd-act is-danger"
                                        title="删除"
                                        aria-label={`删除内容沙箱 ${item.name}`}
                                        data-testid={`fsdb-vset-detail-content-delete-${item.id}`}
                                        onMouseDown={(event) => event.preventDefault()}
                                        onClick={(event) => {
                                          event.preventDefault()
                                          event.stopPropagation()
                                          deleteViewDetailSlotSandbox(activeView, 'content', item.id, fallbackContentId, patchActiveView)
                                        }}
                                      >
                                        <TrashIcon aria-hidden className="size-[14px]" />
                                      </button>
                                    </span>
                                  ) : null}
                                </div>
                              )
                            })}
                            {canEdit ? (
                              <div className="tasks-viewdd-item">
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="tasks-viewdd-item-main fsdb-tool-row"
                                  data-testid="fsdb-vset-detail-create-content"
                                  disabled={creatingDetail !== null}
                                  onClick={() => {
                                    if (creatingDetail) return
                                    setCreatingDetail('content')
                                    void createViewDetailSlotSandbox({
                                      collectionPath,
                                      activeView,
                                      layoutId: activeDetailLayout.id,
                                      kind: 'content',
                                      patchView: patchActiveView,
                                    })
                                      .then(() => setOpenAcc(null))
                                      .catch((error) => {
                                        console.warn('[view-settings] create detail content sandbox failed', error)
                                      })
                                      .finally(() => {
                                        setCreatingDetail(null)
                                      })
                                  }}
                                >
                                  <PlusIcon aria-hidden className="tasks-viewdd-item-ico" />
                                  <span className="tasks-viewdd-item-name">
                                    {creatingDetail === 'content' ? '正在创建…' : '新建内容沙箱'}
                                  </span>
                                </button>
                              </div>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <GroupAccordionSelect
              testId="fsdb-vset-pagesize-row"
              label="每页大小"
              value={String(pageSize)}
              options={pageSizeOptions}
              open={openAcc === 'pageSize'}
              onToggle={() => setOpenAcc((prev) => (prev === 'pageSize' ? null : 'pageSize'))}
              onSelect={(next) => {
                setOpenAcc(null)
                const parsed = Number(next)
                if (Number.isFinite(parsed) && parsed > 0) changePageSize(parsed)
              }}
            />
          </>
        ) : null}

        {tab === 'columns' ? renderVisibleColumnsFlyout() : null}

        {tab === 'filter' ? (
          <FilterQueryMenu
            tree={filterTree}
            fields={filterFields}
            valueOptions={filterValueOptions}
            onChange={applyFilterTree}
          />
        ) : null}

        {tab === 'sort' ? (
          <SortQueryMenu sorts={sorts} fields={sortFields} onChange={applySorts} />
        ) : null}

        {tab === 'group' ? (
          <GroupQueryMenu
            groupBy={groupBy}
            groupConfig={groupConfig}
            groups={panelGroups}
            fields={groupFields}
            onChange={setGroupKey}
            onChangeConfig={setGroupSettings}
            onClose={onClose}
          />
        ) : null}
      </div>
    </div>
  )
}
