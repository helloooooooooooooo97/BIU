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
  SparklesIcon,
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
import { AGENTS_COLLECTION_PATH, WORKSPACE_MEMBERS_COLLECTION_PATH, normalizeCollectionPath } from '../paths.ts'
import { emitAppEvent } from '@biu/web-client/app-events'
import type { FilterGroup, SortRule } from '../query-logic.ts'
import { localizeSeededViewName } from '../shared/locales/index.ts'
import { LocalText } from './controls.tsx'
import { recordContentFallback, useDatabaseUi } from './database-ui.ts'
import {
  askAgentEditViewDetailSandbox,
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
import { useLocale, useT } from '@biu/public-i18n/react'
import { SandboxKindIcon } from '@biu/web-sandbox/kind-icon'
import { FS_NAMESPACE } from './locales/index.ts'

export type ViewSettingsTab = 'view' | 'columns' | 'filter' | 'sort' | 'group'

const TABS: Array<{ id: ViewSettingsTab; labelKey: string }> = [
  { id: 'view', labelKey: 'view.settings.tab.view' },
  { id: 'columns', labelKey: 'view.settings.tab.columns' },
  { id: 'filter', labelKey: 'view.settings.tab.filter' },
  { id: 'sort', labelKey: 'view.settings.tab.sort' },
  { id: 'group', labelKey: 'view.settings.tab.group' },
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
  automationCount,
  boundViewAutomationsCount,
  onOpenAutomations,
  onDetachViewAutomations,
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
  automationCount?: number
  boundViewAutomationsCount?: number
  onOpenAutomations?: () => void
  onDetachViewAutomations?: () => Promise<void>
  onClose: () => void
}) {
  const locale = useLocale()
  const t = useT(FS_NAMESPACE)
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
  const customDetailLayouts = detailLayouts.filter((item) => item.id !== DEFAULT_RECORD_LAYOUT_ID)
  const detailPropViews = activeView?.detailPropViews ?? []
  const detailViews = activeView?.detailViews ?? []
  const activeDetailLayoutId = activeView?.defaultDetailLayoutId || DEFAULT_RECORD_LAYOUT_ID
  const activeDetailLayout = detailLayouts.find((item) => item.id === activeDetailLayoutId)
  const activeDetailSlotLayoutId =
    activeDetailLayoutId === DEFAULT_RECORD_LAYOUT_ID
      ? DEFAULT_RECORD_LAYOUT_ID
      : (activeDetailLayout?.id ?? DEFAULT_RECORD_LAYOUT_ID)
  const activeDetailLabel =
    activeDetailLayoutId === DEFAULT_RECORD_LAYOUT_ID
      ? t('view.defaultName')
      : (activeDetailLayout?.name ?? t('view.defaultName'))

  const registeredContentModes = dbUi?.contentViews(collectionPath) ?? []
  const fallbackContentId = registeredContentModes[0]?.id || recordContentFallback(collectionPath)
  const builtinContentModes: Array<{ id: string; label: string; Icon?: ComponentType<{ className?: string }> }> =
    registeredContentModes.length
      ? [...registeredContentModes, { id: HIDDEN_CONTENT_VIEW_ID, label: t('view.catalog.builtin.hidden'), Icon: EyeSlashIcon }]
      : fallbackContentId === 'chat'
        ? [
            { id: 'chat', label: t('view.catalog.builtin.dialog'), Icon: DocumentTextIcon },
            { id: HIDDEN_CONTENT_VIEW_ID, label: t('view.catalog.builtin.hidden'), Icon: EyeSlashIcon },
          ]
        : [
            { id: 'doc', label: t('view.catalog.builtin.doc'), Icon: DocumentTextIcon },
            { id: 'outline', label: t('view.catalog.builtin.outline'), Icon: ListBulletIcon },
            { id: 'source', label: t('view.catalog.builtin.source'), Icon: CodeBracketIcon },
            { id: HIDDEN_CONTENT_VIEW_ID, label: t('view.catalog.builtin.hidden'), Icon: EyeSlashIcon },
          ]

  const activeLayoutPropId = activeDetailLayout?.propViewId || DEFAULT_RECORD_PROP_VIEW_ID
  const activeLayoutContentId = activeDetailLayout?.contentViewId || fallbackContentId
  const activeLayoutPropLabel =
    activeLayoutPropId === DEFAULT_RECORD_PROP_VIEW_ID
      ? t('view.catalog.builtin.table')
      : activeLayoutPropId === SOURCE_RECORD_PROP_VIEW_ID
        ? t('view.catalog.builtin.source')
        : activeLayoutPropId === HIDDEN_CONTENT_VIEW_ID
          ? t('view.catalog.builtin.hidden')
          : (detailPropViews.find((item) => item.id === activeLayoutPropId)?.name ?? t('view.catalog.builtin.table'))
  const activeLayoutContentLabel =
    builtinContentModes.find((item) => item.id === activeLayoutContentId)?.label ??
    detailViews.find((item) => item.id === activeLayoutContentId)?.name ??
    builtinContentModes[0]?.label ??
    t('view.catalog.builtin.doc')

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
    label: t('view.settings.pageSizeOption', { count: size }),
  }))

  const hasDot = (id: ViewSettingsTab) =>
    (id === 'filter' && filterActive) ||
    (id === 'sort' && sortCustom) ||
    (id === 'group' && grouping)

  return (
    <div className="fsdb-vset" role="dialog" aria-label={t('view.settings.dialogAria')} data-testid="fsdb-view-settings">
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
              <span>{t(item.labelKey)}</span>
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
                  ? t('view.settings.banner.lockedMembers')
                  : t('view.settings.banner.locked')
                : t('view.settings.banner.readonly')}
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
                  <span>{t('view.settings.unlock')}</span>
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
                  <span>{t('view.settings.saveAsPersonal')}</span>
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
                value={localizeSeededViewName(activeView.name, collectionPath, activeView.id, locale)}
                aria-label={t('view.settings.viewNameAria')}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  event.currentTarget.blur()
                }}
                onCommit={(raw) => {
                  const shown = localizeSeededViewName(activeView.name, collectionPath, activeView.id, locale)
                  if (raw.trim() === shown) return
                  commitViewName(activeView.id, raw)
                }}
              />
            ) : null}

            {canEdit || sheet ? (
              <GroupAccordionSelect
                testId="fsdb-vset-mode-row"
                label={t('view.settings.viewType')}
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
                <span>{t('view.settings.createSandboxView')}</span>
              </button>
            ) : null}

            {mode === 'table' ? (
              <>
                <div className="fsdb-group-panel-row">
                  <span className="fsdb-group-panel-label">{t('view.settings.wrapCells')}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={wrapCells}
                    aria-label={t('view.settings.wrapCells')}
                    className={`fsdb-group-switch${wrapCells ? ' is-on' : ''}`}
                    onClick={() => setWrap(!wrapCells)}
                  >
                    <span className="fsdb-group-switch-thumb" />
                  </button>
                </div>

                <div className="fsdb-group-panel-row">
                  <span className="fsdb-group-panel-label">{t('view.settings.showRowNumbers')}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={showRowNumbers}
                    aria-label={t('view.settings.showRowNumbers')}
                    className={`fsdb-group-switch${showRowNumbers ? ' is-on' : ''}`}
                    onClick={() => setRowNumbers(!showRowNumbers)}
                  >
                    <span className="fsdb-group-switch-thumb" />
                  </button>
                </div>

                <div className="fsdb-group-panel-row">
                  <span className="fsdb-group-panel-label">{t('view.settings.truncateCells')}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={truncateCells}
                    aria-label={t('view.settings.truncateCells')}
                    className={`fsdb-group-switch${truncateCells ? ' is-on' : ''}`}
                    onClick={() => setTruncate(!truncateCells)}
                  >
                    <span className="fsdb-group-switch-thumb" />
                  </button>
                </div>

                {parentKey ? (
                  <div className="fsdb-group-panel-row">
                    <span className="fsdb-group-panel-label">{t('view.settings.showTree')}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={showTree}
                      aria-label={t('view.settings.showTree')}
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
                  <span className="fsdb-group-panel-label">{t('view.settings.detailDisplay')}</span>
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
                          <span className="tasks-viewdd-item-name">{t('view.defaultName')}</span>
                          {activeDetailLayoutId === DEFAULT_RECORD_LAYOUT_ID ? (
                            <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check ml-auto" />
                          ) : null}
                        </button>
                      </div>
                      {customDetailLayouts.map((item) => {
                        const active = item.id === activeDetailLayoutId
                        return (
                          <div key={item.id} className={`tasks-viewdd-item${active ? ' is-active' : ''}`}>
                            {renamingDetailId === item.id ? (
                              <div className="tasks-viewdd-item-main fsdb-tool-row">
                                <Squares2X2Icon aria-hidden className="tasks-viewdd-item-ico" />
                                <input
                                  className="tasks-viewdd-item-name"
                                  aria-label={t('view.settings.detailLayoutNameAria', { name: item.name })}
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
                                  title={t('view.settings.renameTitle')}
                                  aria-label={t('view.settings.renameAria', { name: item.name })}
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
                                  title={t('view.catalog.deleteTitle')}
                                  aria-label={t('view.catalog.deleteAria', { name: item.name })}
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
                            <span className="tasks-viewdd-item-name">{t('view.settings.createDetailLayout')}</span>
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                </div>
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
                      <span className="fsdb-group-panel-label">{t('view.settings.propView')}</span>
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
                              { id: DEFAULT_RECORD_PROP_VIEW_ID, label: t('view.catalog.builtin.table'), Icon: TableCellsIcon },
                              { id: SOURCE_RECORD_PROP_VIEW_ID, label: t('view.catalog.builtin.source'), Icon: CodeBracketIcon },
                              { id: HIDDEN_CONTENT_VIEW_ID, label: t('view.catalog.builtin.hidden'), Icon: EyeSlashIcon },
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
                                    patchViewDetailLayout(activeView, activeDetailSlotLayoutId, { propViewId: id }, patchActiveView, fallbackContentId)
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
                                    patchViewDetailLayout(activeView, activeDetailSlotLayoutId, { propViewId: item.id }, patchActiveView, fallbackContentId)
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
                                      className="tasks-viewdd-act"
                                      title={t('view.settings.askAgentEditTip')}
                                      aria-label={t('view.settings.askAgentEditPropSandboxAria', { name: item.name })}
                                      data-testid={`fsdb-vset-detail-prop-ask-agent-${item.id}`}
                                      onMouseDown={(event) => event.preventDefault()}
                                      onClick={(event) => {
                                        event.preventDefault()
                                        event.stopPropagation()
                                        askAgentEditViewDetailSandbox({
                                          collectionPath,
                                          activeView,
                                          kind: 'prop',
                                          sandbox: item,
                                        })
                                        onClose()
                                      }}
                                    >
                                      <SparklesIcon aria-hidden className="size-[14px]" />
                                    </button>
                                    <button
                                      type="button"
                                      className="tasks-viewdd-act is-danger"
                                      title={t('view.catalog.deleteTitle')}
                                      aria-label={t('view.settings.deletePropSandboxAria', { name: item.name })}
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
                                    layoutId: activeDetailSlotLayoutId,
                                    kind: 'prop',
                                    fallbackContent: fallbackContentId,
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
                                  {creatingDetail === 'prop' ? t('view.settings.creating') : t('view.settings.createPropSandbox')}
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
                      <span className="fsdb-group-panel-label">{t('view.settings.contentView')}</span>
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
                                    patchViewDetailLayout(activeView, activeDetailSlotLayoutId, { contentViewId: id }, patchActiveView, fallbackContentId)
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
                                    patchViewDetailLayout(activeView, activeDetailSlotLayoutId, { contentViewId: item.id }, patchActiveView, fallbackContentId)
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
                                      className="tasks-viewdd-act"
                                      title={t('view.settings.askAgentEditTip')}
                                      aria-label={t('view.settings.askAgentEditContentSandboxAria', { name: item.name })}
                                      data-testid={`fsdb-vset-detail-content-ask-agent-${item.id}`}
                                      onMouseDown={(event) => event.preventDefault()}
                                      onClick={(event) => {
                                        event.preventDefault()
                                        event.stopPropagation()
                                        askAgentEditViewDetailSandbox({
                                          collectionPath,
                                          activeView,
                                          kind: 'content',
                                          sandbox: item,
                                        })
                                        onClose()
                                      }}
                                    >
                                      <SparklesIcon aria-hidden className="size-[14px]" />
                                    </button>
                                    <button
                                      type="button"
                                      className="tasks-viewdd-act is-danger"
                                      title={t('view.catalog.deleteTitle')}
                                      aria-label={t('view.settings.deleteContentSandboxAria', { name: item.name })}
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
                                    layoutId: activeDetailSlotLayoutId,
                                    kind: 'content',
                                    fallbackContent: fallbackContentId,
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
                                  {creatingDetail === 'content' ? t('view.settings.creating') : t('view.settings.createContentSandbox')}
                                </span>
                              </button>
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            {!sheet && activeView && normalizeCollectionPath(collectionPath) === AGENTS_COLLECTION_PATH ? (
              <div className="fsdb-group-acc-row" data-testid="fsdb-vset-view-templates-row">
                <button
                  type="button"
                  className="fsdb-group-acc-btn"
                  data-testid="fsdb-vset-view-templates-btn"
                  onClick={() => {
                    emitAppEvent('biu:open-view-templates', {
                      collectionPath: normalizeCollectionPath(collectionPath),
                      viewId: activeView.id,
                      viewName: activeView.name,
                    })
                    onClose()
                  }}
                >
                  <span className="fsdb-group-panel-label">{t('view.settings.recordTemplates')}</span>
                  <span className="fsdb-group-acc-val">
                    <span className="fsdb-group-acc-val-text">
                      {t('view.settings.recordTemplatesCount', {
                        count: activeView.recordTemplates?.length ?? 0,
                      })}
                    </span>
                    <ChevronRightIcon aria-hidden className="size-3.5 fsdb-col-menu-chev" />
                  </span>
                </button>
              </div>
            ) : null}

            {!sheet && onOpenAutomations ? (
              <div className="fsdb-group-acc-row" data-testid="fsdb-vset-automations-row">
                <button
                  type="button"
                  className="fsdb-group-acc-btn"
                  data-testid="fsdb-vset-automations-btn"
                  onClick={() => {
                    onClose()
                    onOpenAutomations()
                  }}
                >
                  <span className="fsdb-group-panel-label">{t('automation.settings.row')}</span>
                  <span className="fsdb-group-acc-val">
                    <span className="fsdb-group-acc-val-text">
                      {t('automation.settings.count', { count: automationCount ?? 0 })}
                    </span>
                    <ChevronRightIcon aria-hidden className="size-3.5 fsdb-col-menu-chev" />
                  </span>
                </button>
              </div>
            ) : null}

            <GroupAccordionSelect
              testId="fsdb-vset-pagesize-row"
              label={t('view.settings.pageSize')}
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
          <>
            {boundViewAutomationsCount && boundViewAutomationsCount > 0 ? (
              <div className="fsdb-auto-banner is-warn" style={{ margin: '6px 8px 4px' }} data-testid="fsdb-filter-viewref-banner">
                <span>{t('automation.viewRef.filterBanner', { count: boundViewAutomationsCount })}</span>
                {onDetachViewAutomations ? (
                  <button
                    type="button"
                    className="fsdb-auto-btn"
                    onClick={() => void onDetachViewAutomations()}
                  >
                    {t('automation.viewRef.detachAll')}
                  </button>
                ) : null}
              </div>
            ) : null}
            <FilterQueryMenu
              tree={filterTree}
              fields={filterFields}
              valueOptions={filterValueOptions}
              onChange={applyFilterTree}
            />
          </>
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
