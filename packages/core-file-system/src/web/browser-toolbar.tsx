import { lazy, memo, Suspense, useEffect, useRef, useState, type ReactElement, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowDownTrayIcon,
  ChatBubbleLeftRightIcon,
  CheckCircleIcon,
  Cog6ToothIcon,
  EllipsisHorizontalIcon,
  ShieldCheckIcon,
  TagIcon,
  TrashIcon,
  UserGroupIcon,
  UserIcon,
} from '@heroicons/react/16/solid'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { HEADLESS_DISMISS_IGNORE, HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { RecordIconView, isRecordImageIcon } from '@biu/biu-ui/record-icon'
import { emitFsdbChange, type CollectionInfo, type CollectionSchema, type DbRecord, type FieldSpec } from '@biu/type-file-system'
import type { CollectionRowViewType, CollectionViewType } from '@biu/type-file-system/ui'
import { collectionNoun } from '../catalog-views.ts'
import { normalizeCollectionPath, savedViewRecordPath } from '../paths.ts'
import { countFilterRules, type FilterGroup, type SortRule } from '../query-logic.ts'
import type { BrowserDialogState } from './browser-dialogs.tsx'
import { askNewPlugin } from './browser-row-title.tsx'
import { LocalText } from './controls.tsx'
import {
  PAGES_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
  isBatchPermissionsCollection,
} from './database-path.ts'
import { readJson } from './db-client.ts'
import type { GroupBucket, ViewMode } from './fields.ts'
import { ModeGlyph, VIEW_MODES } from './fsdb-cells.tsx'
import { TableGlyph, UiGlyph, ViewModeGlyph } from './nav-glyphs.tsx'
import { PageBanner } from './page-banner.tsx'
import { ViewPaneMenu } from './pane-more-menu.tsx'
import type { QueryField } from './query-menus.tsx'
import { ViewOrderMenu, ViewStatusBadge } from './view-order-menu.tsx'
import { canEditSavedView, canManageSavedView, viewStateKey, type GroupConfig, type SavedView } from './saved-view.ts'
import type { TableSandboxItem } from '../shared/table-sandbox-model.ts'
import { SandboxKindIcon } from './sandbox-kind-icon.tsx'
import { FSDB_OPEN_VIEW_SHARE_EVENT } from './fsdb-events.ts'
import { normalizeRecordEmoji } from './sidebar-preview.ts'
import { rememberViewEmoji } from './view-storage.ts'

const RecordEmojiBoard = lazy(() => import('@biu/biu-ui/emoji-board').then((m) => ({ default: m.RecordEmojiBoard })))

const QueryFlyout = lazy(() => import('./query-menus.tsx').then((m) => ({ default: m.QueryFlyout })))
const ViewSettingsMenu = lazy(() => import('./view-settings-menu.tsx').then((m) => ({ default: m.ViewSettingsMenu })))
const BatchShareDialog = lazy(() => import('./batch-share-dialog.tsx').then((m) => ({ default: m.BatchShareDialog })))
const TableCollaboratorsButton = lazy(() =>
  import('./table-collaborators-button.tsx').then((m) => ({ default: m.TableCollaboratorsButton })),
)
const LazyShareButton = lazy(() => import('./share-popover.tsx').then((m) => ({ default: m.ShareButton })))
import type { ViewSettingsTab } from './view-settings-menu.tsx'

const QUERY_NEST_IGNORE = `${HEADLESS_DISMISS_IGNORE}, .db-search-menu, .fsdb-cellselect-menu, .fsdb-query-drag-overlay, [data-fsdb-sort-overlay]`

export type BrowserListChromeProps = {
  sheet: boolean
  collectionPath: string
  title: string
  activeViewId: string | null
  activeView?: SavedView
  views: SavedView[]
  viewBanner: unknown
  setViewBanner: (next: unknown) => void
  viewEmoji?: string
  setViewEmoji?: (next: string) => void
  commitViewName: (viewId: string, raw: string) => void
  bindToolbar: (node: HTMLDivElement | null) => void
  viewRef: RefObject<HTMLDivElement | null>
  viewMenuOpen: boolean
  setViewMenuOpen: (open: boolean) => void
  toggleMenu: (which: 'view' | 'mode' | 'sort' | 'columns' | 'filter' | 'config' | 'group' | 'layout') => void
  selectView: (view: SavedView) => void
  copyView: (source?: SavedView, overrides?: Partial<SavedView> & { accessMode?: 'private' | 'members' }) => void
  deleteView: (view: SavedView, path?: string) => void
  toggleViewLock?: (view: SavedView) => void
  persistViewOrder: (ids: string[]) => void
  addEmptyView: () => void
  pickedIds: string[]
  setPickedIds: (ids: string[]) => void
  sendPickedRowsToChat: () => void
  canBulkDelete: boolean
  inTrash: boolean
  items: DbRecord[]
  setDlg: (dlg: BrowserDialogState | null) => void
  bulkRef: RefObject<HTMLDivElement | null>
  bulkMenuRef: RefObject<HTMLDivElement | null>
  bulkMenuOpen: boolean
  setBulkMenuOpen: (next: boolean | ((open: boolean) => boolean)) => void
  bulkMenuBox: { top: number; left: number }
  canTag: boolean
  setBulkTagIds: (ids: string[]) => void
  exportPicked: () => Promise<void> | void
  lockedKind?: string
  lockedKindLabel?: string
  toolbarRightRef: RefObject<HTMLDivElement | null>
  searchExpanded: boolean
  viewsSaveError: string
  setViewsSaveError: (next: string) => void
  query: string
  setQuery: (next: string) => void
  setSearchOpen: (next: boolean | ((open: boolean) => boolean)) => void
  searchRef: RefObject<HTMLDivElement | null>
  searchInputRef: RefObject<HTMLInputElement | null>
  modeRef: RefObject<HTMLDivElement | null>
  modeMenuOpen: boolean
  setModeMenuOpen: (open: boolean) => void
  mode: ViewMode
  setMode: (mode: ViewMode) => void
  extraViews: CollectionViewType[]
  extraRows: CollectionRowViewType[]
  sandboxViews?: TableSandboxItem[]
  onCreateSandboxView?: () => void
  patchActiveView: (patch: Partial<SavedView>) => void
  sortRef: RefObject<HTMLDivElement | null>
  sortMenuOpen: boolean
  setSortMenuOpen: (open: boolean) => void
  sortCustom: boolean
  sorts: SortRule[]
  sortFields: QueryField[]
  applySorts: (next: SortRule[]) => void
  filterRef: RefObject<HTMLDivElement | null>
  filterOpen: boolean
  setFilterOpen: (open: boolean) => void
  filterActive: boolean
  filterTree: FilterGroup
  filterFields: QueryField[]
  filterValueOptions: (field: QueryField) => { value: string; label: string }[]
  applyFilterTree: (next: FilterGroup) => void
  groupRef: RefObject<HTMLDivElement | null>
  groupOpen: boolean
  setGroupOpen: (open: boolean) => void
  grouping: boolean
  activeGroup?: { key: string; field: FieldSpec } | null
  groupBy: string
  groupConfig?: GroupConfig
  panelGroups: GroupBucket[]
  groupFields: QueryField[]
  setGroupKey: (next: string) => void
  setGroupSettings: (next: GroupConfig | undefined) => void
  columnRef: RefObject<HTMLDivElement | null>
  columnMenuOpen: boolean
  setColumnMenuOpen: (open: boolean) => void
  renderVisibleColumnsFlyout: () => ReactElement
  configRef: RefObject<HTMLDivElement | null>
  configOpen: boolean
  setConfigOpen: (open: boolean) => void
  schema?: CollectionSchema
  parentKey?: string | null
  wrapCells: boolean
  setWrap: (next: boolean) => void
  truncateCells: boolean
  setTruncate: (next: boolean) => void
  showRowNumbers: boolean
  setRowNumbers: (next: boolean) => void
  freezeTitle: boolean
  setFreezeTitleCol: (next: boolean) => void
  showTree: boolean
  setTree: (next: boolean) => void
  pageSize: number
  changePageSize: (next: number) => void
  refreshing: boolean
  refreshNow: () => Promise<void> | void
  notice: string
  canCreate: boolean
  canAskNewPlugin: boolean
  createRecord: () => Promise<void> | void
  isDataOverview: boolean
  createTypeOpen: boolean
  setCreateTypeOpen: (next: boolean | ((open: boolean) => boolean)) => void
  createTypeTable?: CollectionInfo
  createTypePath: string
  setCreateTypePath: (next: string) => void
  overviewCreateTables: CollectionInfo[]
  createScopeOpen: boolean
  setCreateScopeOpen: (next: boolean | ((open: boolean) => boolean)) => void
  createScope: 'personal' | 'workspace' | 'shared' | 'local'
  setCreateScope: (next: 'personal' | 'workspace' | 'shared' | 'local') => void
  localData: boolean
  hasExternalViews?: boolean
}

export const BrowserListChrome = memo(function BrowserListChrome(props: BrowserListChromeProps) {
  const {
    sheet,
    collectionPath,
    title,
    activeViewId,
    activeView,
    views,
    viewBanner,
    setViewBanner,
    viewEmoji = '',
    setViewEmoji,
    commitViewName,
    bindToolbar,
    viewRef,
    viewMenuOpen,
    setViewMenuOpen,
    toggleMenu,
    selectView,
    copyView,
    deleteView,
    toggleViewLock,
    persistViewOrder,
    addEmptyView,
    pickedIds,
    setPickedIds,
    sendPickedRowsToChat,
    canBulkDelete,
    inTrash,
    items,
    setDlg,
    bulkRef,
    bulkMenuRef,
    bulkMenuOpen,
    setBulkMenuOpen,
    bulkMenuBox,
    canTag,
    setBulkTagIds,
    exportPicked,
    lockedKind,
    lockedKindLabel,
    toolbarRightRef,
    searchExpanded,
    viewsSaveError,
    setViewsSaveError,
    query,
    setQuery,
    setSearchOpen,
    searchRef,
    searchInputRef,
    modeRef,
    modeMenuOpen,
    setModeMenuOpen,
    mode,
    setMode,
    extraViews,
    extraRows,
    sandboxViews = [],
    onCreateSandboxView,
    patchActiveView,
    sortRef,
    sortMenuOpen,
    setSortMenuOpen,
    sortCustom,
    sorts,
    sortFields,
    applySorts,
    filterRef,
    filterOpen,
    setFilterOpen,
    filterActive,
    filterTree,
    filterFields,
    filterValueOptions,
    applyFilterTree,
    groupRef,
    groupOpen,
    setGroupOpen,
    grouping,
    activeGroup,
    groupBy,
    groupConfig,
    panelGroups,
    groupFields,
    setGroupKey,
    setGroupSettings,
    columnRef,
    columnMenuOpen,
    setColumnMenuOpen,
    renderVisibleColumnsFlyout,
    configRef,
    configOpen,
    setConfigOpen,
    schema,
    parentKey,
    wrapCells,
    setWrap,
    truncateCells,
    setTruncate,
    showRowNumbers,
    setRowNumbers,
    freezeTitle,
    setFreezeTitleCol,
    showTree,
    setTree,
    pageSize,
    changePageSize,
    refreshing,
    refreshNow,
    notice,
    canCreate,
    canAskNewPlugin,
    createRecord,
    isDataOverview,
    createTypeOpen,
    setCreateTypeOpen,
    createTypeTable,
    createTypePath,
    setCreateTypePath,
    overviewCreateTables,
    createScopeOpen,
    setCreateScopeOpen,
    createScope,
    setCreateScope,
    localData,
    hasExternalViews = false,
  } = props

  const [settingsTab, setSettingsTab] = useState<ViewSettingsTab>('view')
  const [batchShareOpen, setBatchShareOpen] = useState(false)
  const savedBaselineRef = useRef<Map<string, SavedView>>(new Map())

  // 记录只读视图初次载入/服务端更新时的基准快照，用于识别前端会话临时修改（重置 / 另存为个人视图）。
  useEffect(() => {
    if (!activeView || canEditSavedView(activeView)) return
    const key = `${collectionPath}::${activeView.id}`
    const prev = savedBaselineRef.current.get(key)
    if (!prev || prev.updatedAt !== activeView.updatedAt) {
      savedBaselineRef.current.set(key, activeView)
    }
  }, [collectionPath, activeView?.id, activeView?.updatedAt])

  const readOnlyBaseline =
    activeView && !canEditSavedView(activeView)
      ? savedBaselineRef.current.get(`${collectionPath}::${activeView.id}`) ?? null
      : null
  const hasReadOnlyDraftChanges = Boolean(
    activeView &&
      readOnlyBaseline &&
      viewStateKey(activeView) !== viewStateKey(readOnlyBaseline),
  )

  const isMembersCollection = normalizeCollectionPath(collectionPath) === WORKSPACE_MEMBERS_COLLECTION_PATH
  const isCloud = !localData
  const openViewShare = (targetView?: SavedView) => {
    const view = targetView ?? activeView
    if (!view || view.ephemeral) return
    if (view.id !== activeViewId) selectView(view)
    const recId = `${normalizeCollectionPath(collectionPath).replace(/^\/+/, '')}::${view.id}`
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent(FSDB_OPEN_VIEW_SHARE_EVENT, { detail: { recordId: recId } }))
    }, 0)
  }

  const canBulkPermissions =
    !localData &&
    !inTrash &&
    !isDataOverview &&
    isBatchPermissionsCollection(collectionPath, schema)

  const openSettingsTab = (tab: ViewSettingsTab) => {
    if (configOpen && settingsTab === tab) {
      setConfigOpen(false)
      return
    }
    setSettingsTab(tab)
    setConfigOpen(true)
  }

  const [iconOpen, setIconOpen] = useState(false)
  const [iconAnchor, setIconAnchor] = useState<HTMLElement | null>(null)
  const effectiveViewEmoji = normalizeRecordEmoji(viewEmoji || activeView?.emoji)
  const viewRecordPath = activeViewId ? savedViewRecordPath(collectionPath, activeViewId) : ''
  const canEditViewIcon = Boolean(activeViewId && viewRecordPath) && (!activeView || canEditSavedView(activeView))

  const commitViewEmoji = (raw: string) => {
    if (!activeViewId || !viewRecordPath) return
    const next = normalizeRecordEmoji(raw)
    const prev = effectiveViewEmoji
    setViewEmoji?.(next)
    rememberViewEmoji(collectionPath, activeViewId, next)
    if (activeView && canEditSavedView(activeView)) {
      patchActiveView({ emoji: next })
    }
    void readJson<{ value?: { emoji?: unknown } }>('/api/db/update', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: viewRecordPath, content: { emoji: next } }),
    })
      .then((data) => {
        const saved = normalizeRecordEmoji(data.value?.emoji ?? next)
        setViewEmoji?.(saved)
        rememberViewEmoji(collectionPath, activeViewId, saved)
        emitFsdbChange({ scope: 'content', path: viewRecordPath })
        emitFsdbChange({ scope: 'views' })
      })
      .catch(() => {
        setViewEmoji?.(prev)
        rememberViewEmoji(collectionPath, activeViewId, prev)
      })
  }

  return (
    <>
      {sheet ? null : (
        <>
          <PageBanner
            value={viewBanner}
            writable={Boolean(activeViewId)}
            path={activeViewId ? savedViewRecordPath(collectionPath, activeViewId) : undefined}
            title={activeView?.name ?? title}
            onChange={(next) => {
              if (!activeViewId) return
              const path = savedViewRecordPath(collectionPath, activeViewId)
              if (!path) return
              const prev = viewBanner
              void readJson<{ value?: { banner?: unknown } }>('/api/db/update', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ path, content: { banner: next } }),
              })
                .then((data) => {
                  setViewBanner(data.value?.banner ?? next)
                  emitFsdbChange({ scope: 'content', path })
                })
                .catch(() => {
                  setViewBanner(prev)
                })
            }}
          />
          <div className="fsdb-detail-icon-slot">
            {canEditViewIcon ? (
              <span className="fsdb-detail-title-icon-wrap">
                <button
                  type="button"
                  className={`fsdb-detail-title-icon${isRecordImageIcon(effectiveViewEmoji) ? ' is-avatar' : ''}`}
                  data-testid="fsdb-view-title-icon"
                  title={effectiveViewEmoji ? '更换视图图标' : '设置视图图标'}
                  aria-label={effectiveViewEmoji ? `更换 ${activeView?.name ?? title} 的图标` : `设置 ${activeView?.name ?? title} 的图标`}
                  onClick={(event) => {
                    const btn = event.currentTarget
                    setIconOpen((prev) => {
                      if (prev) {
                        setIconAnchor(null)
                        return false
                      }
                      setIconAnchor(btn)
                      return true
                    })
                  }}
                >
                  {effectiveViewEmoji ? (
                    <RecordIconView value={effectiveViewEmoji} className="fsdb-record-emoji" alt={activeView?.name ?? title} />
                  ) : (
                    <ViewModeGlyph mode={activeView?.mode} className="" />
                  )}
                </button>
                {iconOpen && iconAnchor ? (
                  <Suspense fallback={null}>
                    <RecordEmojiBoard
                      anchor={iconAnchor}
                      value={effectiveViewEmoji}
                      resourcePath={viewRecordPath}
                      onPick={(next) => {
                        commitViewEmoji(next)
                        setIconOpen(false)
                        setIconAnchor(null)
                      }}
                      onClear={() => {
                        commitViewEmoji('')
                        setIconOpen(false)
                        setIconAnchor(null)
                      }}
                      onClose={() => {
                        setIconOpen(false)
                        setIconAnchor(null)
                      }}
                    />
                  </Suspense>
                ) : null}
              </span>
            ) : (
              <span className={`fsdb-detail-title-icon${isRecordImageIcon(effectiveViewEmoji) ? ' is-avatar' : ''}`} aria-hidden>
                {effectiveViewEmoji ? (
                  <RecordIconView value={effectiveViewEmoji} className="fsdb-record-emoji" alt={activeView?.name ?? title} />
                ) : (
                  <ViewModeGlyph mode={activeView?.mode} className="" />
                )}
              </span>
            )}
          </div>
          <div className="fsdb-detail-title-row">
            <div className="fsdb-detail-title-block">
              {activeView && canEditSavedView(activeView) ? (
                <h1 className="fsdb-detail-title">
                  <LocalText
                    as="textarea"
                    className="fsdb-detail-title-input"
                    value={activeView.name}
                    autoSize
                    aria-label="视图名称"
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return
                      if (event.key !== 'Enter' || event.shiftKey) return
                      event.preventDefault()
                      event.currentTarget.blur()
                    }}
                    onCommit={(raw) => commitViewName(activeView.id, raw)}
                  />
                </h1>
              ) : (
                <h1 className="fsdb-detail-title">{activeView ? activeView.name : title}</h1>
              )}
            </div>
          </div>
        </>
      )}

      <div
        className="tasks-toolbar"
        ref={bindToolbar}
        data-biu-ignore
        onMouseDown={(event) => {
          const target = event.target as HTMLElement
          if (target.closest('input,textarea,select,[contenteditable="true"]')) return
          if (target.closest('button,[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]')) {
            event.preventDefault()
          }
        }}
      >
        <div className="tasks-toolbar-left">
          {sheet && !hasExternalViews ? (
            <div className="tasks-viewtabs">
              <span className="tasks-viewdd-btn tasks-viewtab is-active" style={{ cursor: 'default' }}>
                <ViewModeGlyph mode={mode} />
                <span className="tasks-viewdd-name">{title || '收集'}</span>
              </span>
            </div>
          ) : (
            <div className="tasks-viewdd-wrap" ref={viewRef}>
              <div className="tasks-viewtabs">
                <button
                  type="button"
                  className={`tasks-viewdd-btn tasks-viewtab is-active${viewMenuOpen ? ' is-menu' : ''}`}
                  data-testid="fsdb-view-tab"
                  aria-haspopup="menu"
                  aria-expanded={viewMenuOpen}
                  onClick={() => toggleMenu('view')}
                >
                  {effectiveViewEmoji ? (
                    <RecordIconView value={effectiveViewEmoji} className="fsdb-record-emoji" />
                  ) : activeView ? (
                    <ViewModeGlyph mode={activeView.mode} />
                  ) : (
                    <UiGlyph icon="squares" />
                  )}
                  <span className="tasks-viewdd-name">{activeView?.name ?? '未保存'}</span>
                  {activeView ? (
                    <ViewStatusBadge view={activeView} isCloud={isCloud} isMembersCollection={isMembersCollection} />
                  ) : null}
                </button>
              </div>
              {viewMenuOpen ? (
                <Suspense fallback={null}>
                  <QueryFlyout
                    anchorRef={viewRef}
                    onClose={() => setViewMenuOpen(false)}
                    ignoreSelector={QUERY_NEST_IGNORE}
                    align="start"
                  >
                    <ViewOrderMenu
                      views={views}
                      activeViewId={activeViewId}
                      isCloud={isCloud}
                      isMembersCollection={isMembersCollection}
                      onSelect={(view) => {
                        selectView(view)
                        setViewMenuOpen(false)
                      }}
                      onCopy={copyView}
                      onDelete={deleteView}
                      onToggleLock={toggleViewLock}
                      onOpenShare={isCloud ? (view) => {
                        setViewMenuOpen(false)
                        openViewShare(view)
                      } : undefined}
                      onReorder={persistViewOrder}
                      onAdd={() => addEmptyView()}
                    />
                  </QueryFlyout>
                </Suspense>
              ) : null}
            </div>
          )}
          {pickedIds.length ? (
            <div className="fsdb-bulk-slot">
              <div className="fsdb-bulk" data-testid="fsdb-bulk-bar">
                <span
                  className="fsdb-bulk-count"
                  role="button"
                  tabIndex={0}
                  title="取消选择"
                  onClick={() => setPickedIds([])}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      setPickedIds([])
                    }
                  }}
                >
                  {pickedIds.length} 已选
                </span>
                <button
                  type="button"
                  className="tasks-icon-btn"
                  data-testid="fsdb-bulk-chat"
                  aria-label="送到会话"
                  title="送到会话 ⌘L"
                  onClick={() => sendPickedRowsToChat()}
                >
                  <ChatBubbleLeftRightIcon aria-hidden className="size-[14px]" />
                </button>
                {canBulkPermissions ? (
                  <button
                    type="button"
                    className="tasks-icon-btn"
                    data-testid="fsdb-bulk-permissions"
                    aria-label="批量权限"
                    title={`对选中的 ${pickedIds.length} 条记录批量设置权限`}
                    onClick={() => setBatchShareOpen(true)}
                  >
                    <ShieldCheckIcon aria-hidden className="size-[14px]" />
                  </button>
                ) : null}
                {canBulkDelete && pickedIds.some((id) => !(collectionPath === PLUGINS_COLLECTION_PATH && items.find((row) => row.id === id)?.builtin === true)) ? (
                  <button
                    type="button"
                    className="tasks-icon-btn is-danger"
                    data-testid="fsdb-bulk-delete"
                    aria-label={inTrash ? '彻底删除选中' : '删除选中'}
                    title={`${inTrash ? '彻底删除' : '删除'}选中的 ${pickedIds.length} 条`}
                    onClick={() =>
                      setDlg({
                        kind: 'delete-records',
                        ids: pickedIds.filter((id) => !(collectionPath === PLUGINS_COLLECTION_PATH && items.find((row) => row.id === id)?.builtin === true)),
                      })
                    }
                  >
                    <TrashIcon aria-hidden className="size-[14px]" />
                  </button>
                ) : null}
                <div className="fsdb-bulk-more" ref={bulkRef}>
                  <button
                    type="button"
                    className={`tasks-icon-btn${bulkMenuOpen ? ' is-active' : ''}`}
                    data-testid="fsdb-bulk-more"
                    aria-label="更多操作"
                    aria-expanded={bulkMenuOpen}
                    title="更多"
                    onClick={() => setBulkMenuOpen((open) => !open)}
                  >
                    <EllipsisHorizontalIcon aria-hidden className="size-[14px]" />
                  </button>
                  {bulkMenuOpen
                    ? createPortal(
                        <HeadlessDismiss
                          onDismiss={() => setBulkMenuOpen(false)}
                          inside={(node) =>
                            Boolean(
                              node instanceof Node &&
                                (bulkRef.current?.contains(node) || bulkMenuRef.current?.contains(node)),
                            )
                          }
                        >
                          <div
                            ref={bulkMenuRef}
                            className="fsdb-tool-flyout fsdb-bulk-menu is-fixed"
                            role="menu"
                            style={{ top: bulkMenuBox.top, left: bulkMenuBox.left, zIndex: overlayZ(200) }}
                          >
                            {canTag ? (
                              <button
                                type="button"
                                className="tasks-sort-item fsdb-tool-row"
                                data-testid="fsdb-bulk-tag"
                                onClick={() => {
                                  setBulkTagIds([])
                                  setDlg({ kind: 'bulk-tag', ids: pickedIds })
                                  setBulkMenuOpen(false)
                                }}
                              >
                                <span className="tasks-sort-item-label">
                                  <TagIcon aria-hidden className="size-[14px]" />
                                  标签
                                </span>
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="tasks-sort-item fsdb-tool-row"
                              data-testid="fsdb-bulk-export"
                              onClick={() => {
                                void exportPicked()
                                setBulkMenuOpen(false)
                              }}
                            >
                              <span className="tasks-sort-item-label">
                                <ArrowDownTrayIcon aria-hidden className="size-[14px]" />
                                导出
                              </span>
                            </button>
                          </div>
                        </HeadlessDismiss>,
                        overlayPortalRoot() ?? document.body,
                      )
                    : null}
                </div>
              </div>
            </div>
          ) : null}
          {lockedKind ? (
            <span className="fsdb-locked-filter" data-testid="fsdb-locked-kind" title="按组件类型筛选，不可更改">
              {lockedKindLabel}
            </span>
          ) : null}
        </div>
        <div className={`tasks-toolbar-right${searchExpanded ? ' is-searching' : ''}`} ref={toolbarRightRef}>
          {viewsSaveError ? (
            <div className="fsdb-views-error" role="alert" data-testid="fsdb-views-error">
              <span>{viewsSaveError}</span>
              <button type="button" onClick={() => setViewsSaveError('')}>
                知道了
              </button>
            </div>
          ) : null}
          <HeadlessDismiss
            enabled={searchExpanded}
            onDismiss={() => {
              if (!query) setSearchOpen(false)
            }}
            onEscapeKeyDown={(event) => {
              if (query) event.preventDefault()
            }}
          >
            <div className={`tasks-search-wrap${searchExpanded ? ' is-open' : ''}`} ref={searchRef}>
              <button
                type="button"
                className={`tasks-sort-btn${searchExpanded ? ' is-active' : ''}`}
                aria-label="搜索"
                aria-expanded={searchExpanded}
                title="搜索"
                onClick={() => {
                  if (query) {
                    searchInputRef.current?.focus({ preventScroll: true })
                    return
                  }
                  setSearchOpen((open) => !open)
                }}
              >
                <UiGlyph icon="search" />
              </button>
              {searchExpanded ? (
                <input
                  ref={searchInputRef}
                  className="tasks-search"
                  value={query}
                  placeholder="搜索"
                  aria-label="搜索"
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Escape') return
                    if (!query) setSearchOpen(false)
                    else e.currentTarget.blur()
                  }}
                />
              ) : null}
            </div>
          </HeadlessDismiss>
          {!searchExpanded ? (
            <>
              {mode !== 'table' ? (
                <div className="tasks-sort-wrap" ref={modeRef}>
                  <button
                    type="button"
                    className={`tasks-sort-btn${configOpen && settingsTab === 'view' ? ' is-active' : ''}`}
                    aria-label="查看模式"
                    title={`模式：${
                      VIEW_MODES.find((item) => item.id === mode)?.label ??
                      sandboxViews.find((item) => item.id === mode)?.name ??
                      extraRows.find((item) => item.id === mode)?.label ??
                      extraViews.find((item) => item.id === mode)?.label ??
                      mode
                    }`}
                    onClick={() => openSettingsTab('view')}
                  >
                    {sandboxViews.some((item) => item.id === mode) ? (
                      <SandboxKindIcon />
                    ) : (
                      <ModeGlyph id={mode} extra={extraViews} rows={extraRows} />
                    )}
                  </button>
                </div>
              ) : null}
              {sortCustom ? (
                <div className="tasks-sort-wrap" ref={sortRef}>
                  <button
                    type="button"
                    className={`tasks-sort-btn is-custom${configOpen && settingsTab === 'sort' ? ' is-active' : ''}`}
                    aria-label="排序"
                    title={`${sorts.length} 个排序`}
                    onClick={() => openSettingsTab('sort')}
                  >
                    <UiGlyph icon="sort" />
                    <span className="tasks-sort-dot" aria-hidden />
                  </button>
                </div>
              ) : null}
              {filterActive ? (
                <div className="tasks-filter-btn-wrap" ref={filterRef}>
                  <button
                    type="button"
                    className="tasks-refresh tasks-rbar-btn is-active"
                    aria-label="筛选"
                    title={`${countFilterRules(filterTree)} 条筛选`}
                    onClick={() => openSettingsTab('filter')}
                  >
                    <UiGlyph icon="filter" />
                    <span className="tasks-filter-dot" aria-hidden />
                  </button>
                </div>
              ) : null}
              {grouping ? (
                <div className="tasks-sort-wrap" ref={groupRef}>
                  <button
                    type="button"
                    className={`tasks-sort-btn is-custom${configOpen && settingsTab === 'group' ? ' is-active' : ''}`}
                    aria-label="分组"
                    title={activeGroup ? `分组：${activeGroup.field.label ?? activeGroup.key}` : '分组'}
                    onClick={() => openSettingsTab('group')}
                  >
                    <UiGlyph icon="stack" />
                    <span className="tasks-sort-dot" aria-hidden />
                  </button>
                </div>
              ) : null}
              {!sheet && !hasExternalViews && canBulkPermissions ? (
                <Suspense fallback={null}>
                  <TableCollaboratorsButton
                    collectionPath={collectionPath}
                    activeView={activeView}
                    localOnly={localData}
                  />
                </Suspense>
              ) : null}
              {!sheet && !hasExternalViews && activeView && !activeView.ephemeral ? (
                <>
                  <ViewPaneMenu
                    collectionPath={collectionPath}
                    viewId={activeView.id}
                    buttonClassName="tasks-refresh tasks-rbar-btn"
                  />
                  <Suspense fallback={null}>
                    <LazyShareButton
                      localOnly={localData}
                      buttonClassName="tasks-refresh tasks-rbar-btn"
                      target={{
                        kind: 'record' as const,
                        collection: VIEWS_COLLECTION_PATH,
                        recordId: `${normalizeCollectionPath(collectionPath).replace(/^\/+/, '')}::${activeView.id}`,
                        title: activeView.name || title,
                      }}
                    />
                  </Suspense>
                </>
              ) : null}
              <div className="tasks-filter-btn-wrap" ref={configRef}>
                <button
                  type="button"
                  className={`tasks-refresh tasks-rbar-btn${configOpen ? ' is-active' : ''}`}
                  aria-label="视图设置"
                  title="视图设置"
                  data-testid="fsdb-view-settings-btn"
                  onClick={() => {
                    if (configOpen) {
                      setConfigOpen(false)
                    } else {
                      setSettingsTab('view')
                      setConfigOpen(true)
                    }
                  }}
                >
                  <Cog6ToothIcon aria-hidden className="size-[15px]" />
                </button>
                {configOpen ? (
                  <Suspense fallback={null}>
                    <QueryFlyout
                      anchorRef={configRef}
                      onClose={() => setConfigOpen(false)}
                      ignoreSelector={`${QUERY_NEST_IGNORE}, [data-fsdb-col-flyout], [data-fsdb-col-tag-trigger]`}
                      inside={(node) =>
                        Boolean(
                          (node instanceof Node &&
                            (modeRef.current?.contains(node) ||
                              sortRef.current?.contains(node) ||
                              filterRef.current?.contains(node) ||
                              groupRef.current?.contains(node))) ||
                            (node instanceof Element &&
                              node.closest(
                                '.db-search-menu, .fsdb-cellselect-menu, [data-fsdb-col-flyout], [data-fsdb-col-tag-trigger], .fsdb-query-drag-overlay, [data-fsdb-sort-overlay]',
                              )),
                        )
                      }
                    >
                      <ViewSettingsMenu
                        tab={settingsTab}
                        onTabChange={setSettingsTab}
                        sheet={sheet && !hasExternalViews}
                        collectionPath={collectionPath}
                        title={title}
                        activeView={activeView}
                        commitViewName={commitViewName}
                        onSaveAsPersonal={activeView ? () => copyView(activeView, { accessMode: 'private' }) : undefined}
                        onToggleViewLock={toggleViewLock}
                        mode={mode}
                        setMode={setMode}
                        extraViews={extraViews}
                        extraRows={extraRows}
                        sandboxViews={sandboxViews}
                        onCreateSandboxView={onCreateSandboxView}
                        patchActiveView={patchActiveView}
                        wrapCells={wrapCells}
                        setWrap={setWrap}
                        truncateCells={truncateCells}
                        setTruncate={setTruncate}
                        showRowNumbers={showRowNumbers}
                        setRowNumbers={setRowNumbers}
                        parentKey={parentKey}
                        showTree={showTree}
                        setTree={setTree}
                        pageSize={pageSize}
                        changePageSize={changePageSize}
                        renderVisibleColumnsFlyout={renderVisibleColumnsFlyout}
                        filterActive={filterActive}
                        filterTree={filterTree}
                        filterFields={filterFields}
                        filterValueOptions={filterValueOptions}
                        applyFilterTree={applyFilterTree}
                        sortCustom={sortCustom}
                        sorts={sorts}
                        sortFields={sortFields}
                        applySorts={applySorts}
                        grouping={grouping}
                        groupBy={groupBy}
                        groupConfig={groupConfig}
                        panelGroups={panelGroups.map((item) => ({
                          key: item.key,
                          label: item.label,
                          count: item.total ?? item.rows.length,
                        }))}
                        groupFields={groupFields}
                        setGroupKey={setGroupKey}
                        setGroupSettings={setGroupSettings}
                        onClose={() => setConfigOpen(false)}
                      />
                    </QueryFlyout>
                  </Suspense>
                ) : null}
              </div>
              <div className="fsdb-refresh-wrap">
                <button
                  type="button"
                  className={`tasks-refresh${refreshing ? ' is-spinning' : ''}`}
                  aria-label="刷新"
                  title="刷新"
                  disabled={refreshing}
                  onClick={() => void refreshNow()}
                >
                  <UiGlyph icon="refresh" className={refreshing ? 'fsdb-spin' : undefined} />
                </button>
                {notice ? (
                  <span className="fsdb-refresh-toast" role="status">
                    <CheckCircleIcon aria-hidden className="size-[14px]" />
                    {notice}
                  </span>
                ) : null}
              </div>
              {canCreate || canAskNewPlugin ? (
                <div className="fsdb-create-group">
                  <button
                    type="button"
                    className="fsdb-create-btn"
                    aria-label={canAskNewPlugin ? '新建插件' : '新建记录'}
                    title="新建"
                    data-testid={canAskNewPlugin ? 'fsdb-ask-new-plugin' : undefined}
                    onClick={() => {
                      if (canAskNewPlugin) askNewPlugin(createScope)
                      else void createRecord()
                    }}
                  >
                    新建
                  </button>
                  {isDataOverview ? (
                    <HeadlessDismiss enabled={createTypeOpen} onDismiss={() => setCreateTypeOpen(false)}>
                      <div className="fsdb-create-scope-wrap">
                        <button
                          type="button"
                          className="fsdb-create-scope"
                          aria-label="新建类型"
                          aria-expanded={createTypeOpen}
                          title={`新建${collectionNoun({
                            path: createTypeTable?.path ?? PAGES_COLLECTION_PATH,
                            label: createTypeTable?.label,
                            view: createTypeTable?.view,
                          })}`}
                          onClick={() => setCreateTypeOpen((open) => !open)}
                        >
                          <TableGlyph icon={createTypeTable?.view?.icon} />
                        </button>
                        {createTypeOpen ? (
                          <div className="fsdb-create-scope-menu" role="menu">
                            {overviewCreateTables.map((table) => (
                              <button
                                key={table.path}
                                type="button"
                                role="menuitem"
                                className={table.path === (createTypeTable?.path ?? createTypePath) ? 'is-on' : ''}
                                onClick={() => {
                                  setCreateTypePath(table.path)
                                  setCreateTypeOpen(false)
                                }}
                              >
                                <TableGlyph icon={table.view?.icon} />
                                {collectionNoun(table)}
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    </HeadlessDismiss>
                  ) : (
                    <HeadlessDismiss enabled={createScopeOpen} onDismiss={() => setCreateScopeOpen(false)}>
                      <div className="fsdb-create-scope-wrap">
                        <button
                          type="button"
                          className="fsdb-create-scope"
                          aria-label="新建归属"
                          aria-expanded={createScopeOpen}
                          title={
                            createScope === 'workspace'
                              ? '空间内容，全部成员可编辑'
                              : createScope === 'shared'
                                ? localData
                                  ? '共享到局域网，数据仍留在本机'
                                  : '公开链接，所有人可查看'
                                : localData
                                  ? '私人内容，仅自己可处理，数据留在本机'
                                  : '私人内容，仅自己可处理'
                          }
                          onClick={() => setCreateScopeOpen((open) => !open)}
                        >
                          <UiGlyph icon={createScope === 'workspace' ? 'user-group' : createScope === 'shared' ? 'users' : 'user'} />
                        </button>
                        {createScopeOpen ? (
                          <div className="fsdb-create-scope-menu" role="menu">
                            <button
                              type="button"
                              role="menuitem"
                              className={createScope === 'personal' ? 'is-on' : ''}
                              onClick={() => {
                                setCreateScope('personal')
                                setCreateScopeOpen(false)
                              }}
                            >
                              <UserIcon aria-hidden className="size-[14px]" />
                              私人
                            </button>
                            {localData ? null : (
                              <button
                                type="button"
                                role="menuitem"
                                className={createScope === 'workspace' ? 'is-on' : ''}
                                onClick={() => {
                                  setCreateScope('workspace')
                                  setCreateScopeOpen(false)
                                }}
                              >
                                <UserGroupIcon aria-hidden className="size-[14px]" />
                                空间
                              </button>
                            )}
                          </div>
                        ) : null}
                      </div>
                    </HeadlessDismiss>
                  )}
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
      {batchShareOpen && pickedIds.length > 0 ? (
        <Suspense fallback={null}>
          <BatchShareDialog
            open={batchShareOpen}
            target={{
              collectionPath,
              collectionLabel: title,
              recordIds: pickedIds,
            }}
            onClose={() => setBatchShareOpen(false)}
          />
        </Suspense>
      ) : null}
    </>
  )
})
