import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { useStore } from 'zustand'
import type { CollectionActionInfo, CollectionInfo, DbRecord } from '@biu/type-file-system'
import type { EditorContentConflictState, EditorDoc } from '@biu/type-file-system/editor-doc'
import type { CollectionChrome, CollectionRowViewType, CollectionViewType } from '@biu/type-file-system/ui'
import { ephemeralFallbackView, viewDomainOf, type DataScope } from '../catalog-views.ts'
import { encodeListFilter } from '../query-logic.ts'
import { useViewerIdentity } from './authz-api.ts'
import {
  assembleControllerState,
  buildDetailCtrlNonRef,
  buildListLoaderNonRef,
  buildMutationsNonRef,
  buildTableModelNonRef,
  buildTableNavNonRef,
  buildViewActionsNonRef,
  buildViewDisplaySetterBag,
  buildViewLifecycleNonRef,
  computeBrowserKeys,
  deriveBrowserCapabilities,
  deriveCatalogLocksMeta,
  makeBrowserRecordHelpers,
} from './browser-controller-helpers.ts'
import { createBrowserDataStore, type BrowserDataStore } from './browser-data-store.ts'
import { collectSheetColumns, peekListCache, type TableHoldSnap } from './browser-list-cache.ts'
import { buildTableIconLookup } from './browser-table-paint.tsx'
import type { ColumnHeaderMenuTarget } from './column-header-menu.tsx'
import { DATA_COLLECTION_PATH } from './database-path.ts'
import { useDatabaseUi } from './database-ui.ts'
import { collectionListCachePath } from './list-cache-scope.ts'
import { usePagePrefs, usePageWidth } from './page-width.ts'
import { normalizeSavedView, rankListedViews, type SavedView } from './saved-view.ts'
import type { CrumbTarget } from './sidebar-nav.ts'
import type { StaticCollectionSource } from './static-collection.ts'
import { useStickyToolbar } from './sticky-toolbar.ts'
import { TableEditHistory } from './table-edit-history.ts'
import type { TableCellCursor } from './table-keys.ts'
import {
  useBrowserMutations,
  useBrowserTableNav,
  useBrowserViewCrud,
} from './table-ref-helpers.ts'
import type { TableColumnSlice } from './table-window.ts'
import { jumpTag, loadTags } from './tag-catalog.ts'
import { useToolbarOverflow } from './toolbar-overflow.ts'
import { useBrowserBulkUi } from './use-browser-bulk-ui.ts'
import { cellFieldWritable, markCellOn, useBrowserCellSelection } from './use-browser-cell-selection.ts'
import { useBrowserDetailController, type OriginViewNav } from './use-browser-detail-controller.ts'
import { useBrowserDetailLoader } from './use-browser-detail-loader.ts'
import { useBrowserDetailState } from './use-browser-detail-state.ts'
import {
  isDefaultViewSortRules,
  isManualOrderSortRules,
  useBrowserListLoader,
  withManualOrderSorts,
  type PendingPathQuery,
} from './use-browser-list-loader.ts'
import { useBrowserPopovers } from './use-browser-popovers.ts'
import { useBrowserRowReorder } from './use-browser-row-reorder.tsx'
import { useBrowserShellChrome } from './use-browser-shell-chrome.ts'
import { useBrowserSseSync } from './use-browser-sse-sync.ts'
import { useBrowserTableModel } from './use-browser-table-model.ts'
import { useBrowserViewActions } from './use-browser-view-actions.ts'
import { useBrowserViewConfig } from './use-browser-view-config.ts'
import { useViewDisplayApplier } from './use-browser-view-display.ts'
import { useBrowserViewLifecycle } from './use-browser-view-lifecycle.ts'
import {
  applyUserViewOrder,
  hasPulledSavedViews,
  loadCollapsedGroups,
  loadViews,
  pickViewForRoute,
  routeViewNeedsFetch,
  viewForPath,
} from './view-storage.ts'
import { ViewSyncController } from './view-sync-controller.ts'
import type { TableChromeBag, TablePaintBag } from './windowed-table.tsx'

const EMPTY_VIEWS: CollectionViewType[] = []
const EMPTY_ROW_VIEWS: CollectionRowViewType[] = []
const EMPTY_FILTERS: Record<string, string> = {}
const EMPTY_TABLES: CollectionInfo[] = []

export interface CollectionBrowserProps {
  moduleId?: string
  collectionPath: string
  title: string
  blurb: string
  chrome?: CollectionChrome
  tables?: CollectionInfo[]
  onOpenTable?: (path: string, viewId?: string, opts?: { newTab?: boolean; split?: 'right' }) => void
  lockedFilters?: Record<string, string>
  routeRecordId?: string | null
  routeViewId?: string
  expandedViewKey?: string | null
  onExpandedViewKeyChange?: (key: string | null) => void
  onOpenView?: (viewId: string) => void
  onOpenRecord?: (recordId: string, viewId?: string | null, collection?: string) => void
  onCloseRecord?: () => void
  onCrumbTarget?: (target: CrumbTarget) => void
  crumbFromData?: boolean
  embed?: boolean
  inspectorPaneId?: string
  sheet?: boolean
  externalViews?: {
    views: SavedView[]
    activeViewId?: string
    onChange?: (views: SavedView[], activeViewId: string) => void
  }
  staticSource?: StaticCollectionSource
  openOnRowClick?: boolean
  onOpenRow?: (row: DbRecord) => boolean
  resolveViews?: (path: string, user: SavedView[]) => SavedView[]
  onViewCaptionChange?: (caption: { label: string; emoji?: string }) => void
}

export interface BrowserDomRefs {
  pageRef: React.RefObject<HTMLDivElement | null>
  tableRef: React.RefObject<HTMLTableElement | null>
  tableWrapRef: React.RefObject<HTMLDivElement | null>
  tableStageRef: React.RefObject<HTMLDivElement | null>
  checkStackRef: React.RefObject<HTMLDivElement | null>
  checkHoverRef: React.MutableRefObject<string | 'head' | null>
  colWindowRef: React.MutableRefObject<TableColumnSlice>
  tablePaintRef: React.MutableRefObject<TablePaintBag>
  tableChromeRef: React.MutableRefObject<TableChromeBag>
  crumbRef: React.RefObject<HTMLElement | null>
  viewRef: React.RefObject<HTMLDivElement | null>
  toolbarRef: React.RefObject<HTMLDivElement | null>
  toolbarRightRef: React.RefObject<HTMLDivElement | null>
  modeRef: React.RefObject<HTMLDivElement | null>
  sortRef: React.RefObject<HTMLDivElement | null>
  columnRef: React.RefObject<HTMLDivElement | null>
  filterRef: React.RefObject<HTMLDivElement | null>
  bulkRef: React.RefObject<HTMLDivElement | null>
  bulkMenuRef: React.RefObject<HTMLDivElement | null>
  configRef: React.RefObject<HTMLDivElement | null>
  groupRef: React.RefObject<HTMLDivElement | null>
  layoutRef: React.RefObject<HTMLDivElement | null>
  searchRef: React.RefObject<HTMLDivElement | null>
  searchInputRef: React.RefObject<HTMLInputElement | null>
}

export function useBrowserController(props: CollectionBrowserProps, dom: BrowserDomRefs) {
  const {
    moduleId,
    collectionPath,
    title,
    chrome,
    tables = EMPTY_TABLES,
    onOpenTable,
    lockedFilters = EMPTY_FILTERS,
    routeRecordId = null,
    routeViewId,
    onOpenView,
    onOpenRecord,
    onCloseRecord,
    onCrumbTarget,
    crumbFromData = false,
    embed = false,
    inspectorPaneId,
    sheet = false,
    externalViews,
    staticSource,
    openOnRowClick = false,
    onOpenRow,
    resolveViews,
    onViewCaptionChange,
  } = props

  const {
    pageRef,
    tableRef,
    tableWrapRef,
    checkStackRef,
    checkHoverRef,
    tablePaintRef,
    toolbarRef,
    bulkRef,
    searchInputRef,
  } = dom

  const nested = embed || sheet
  const routeScope = useMemo<DataScope | null>(() => {
    const stored = routeViewId ? loadViews(collectionPath).find((view) => view.id === routeViewId) : null
    if (!stored) return null
    const domain = viewDomainOf(stored)
    return domain === 'all' ? null : domain
  }, [collectionPath, routeViewId])
  const listedViews = (path: string, user: SavedView[]) => {
    if (resolveViews) return resolveViews(path, user)
    return user.map((view) => normalizeSavedView(view))
  }
  const paintListedViews = (path: string) => {
    const remembered = loadViews(path)
    const ranked = applyUserViewOrder(path, rankListedViews(listedViews(path, remembered), remembered))
    if (ranked.length === 0 && path === collectionPath && hasPulledSavedViews(path)) {
      const table = tables.find((item) => item.path === path) ?? { path, label: title }
      return [ephemeralFallbackView(table)]
    }
    return ranked
  }

  const dataPath = collectionPath
  const cachePath = collectionListCachePath(dataPath, sheet, lockedFilters)
  const tableEditHistory = useMemo(() => new TableEditHistory(), [cachePath])
  const tableEditHistoryRef = useRef(tableEditHistory)
  const staticSourceRef = useRef(staticSource)
  const peekBrowserCache: typeof peekListCache = (path, viewId, minLimit) =>
    peekListCache(collectionListCachePath(path, sheet, lockedFilters), viewId, minLimit)

  const [dataStore] = useState<BrowserDataStore>(() => {
    const seed = peekBrowserCache(dataPath, routeViewId)
    return createBrowserDataStore({
      stat: staticSource?.stat ?? seed?.stat ?? null,
      items: staticSource?.items ?? seed?.items ?? [],
      total: staticSource?.items.length ?? seed?.total ?? 0,
      groupBuckets: seed?.groupBuckets ?? [],
      error: '',
      page: 0,
    })
  })
  const stat = useStore(dataStore, (s) => s.stat)
  const items = useStore(dataStore, (s) => s.items)
  const total = useStore(dataStore, (s) => s.total)
  const groupBuckets = useStore(dataStore, (s) => s.groupBuckets)
  const error = useStore(dataStore, (s) => s.error)
  const page = useStore(dataStore, (s) => s.page)
  const dataActions = dataStore.getState()

  const detailState = useBrowserDetailState<OriginViewNav>(routeRecordId)
  const [detailDoc, setDetailDoc] = useState<EditorDoc | null>(null)
  const [detailYjsSnapshot, setDetailYjsSnapshot] = useState<string | null>(null)
  const [detailConflict, setDetailConflict] = useState<EditorContentConflictState | null>(null)
  const detailConflictRef = useRef<EditorContentConflictState | null>(null)
  const actingRef = useRef(false)
  const [actingKey, setActingKey] = useState<{ rowId: string; actionId: string } | null>(null)

  const [initialViewSeed] = useState<{ view: SavedView | null; listed: SavedView[] }>(() => {
    const stored = viewForPath(collectionPath, routeViewId)
    const listed = paintListedViews(collectionPath)
    const view = pickViewForRoute(listed, collectionPath, routeViewId) || stored || listed[0] || null
    return { view, listed }
  })
  const initialView = initialViewSeed.view
  const dbUi = useDatabaseUi()
  const extraViews = useSyncExternalStore(
    (fn) => (dbUi ? dbUi.subscribe(fn) : () => undefined),
    () => dbUi?.views(collectionPath) ?? EMPTY_VIEWS,
    () => dbUi?.views(collectionPath) ?? EMPTY_VIEWS,
  )
  const extraRows = useSyncExternalStore(
    (fn) => (dbUi ? dbUi.subscribe(fn) : () => undefined),
    () => dbUi?.rowViews(collectionPath) ?? EMPTY_ROW_VIEWS,
    () => dbUi?.rowViews(collectionPath) ?? EMPTY_ROW_VIEWS,
  )
  const hasExternalViews = Boolean(sheet && externalViews?.views?.length)
  const [initialExternalViews] = useState(() =>
    hasExternalViews ? externalViews!.views.map((view) => normalizeSavedView(view)) : undefined,
  )
  const [initialSheetView] = useState(() => {
    if (!initialExternalViews?.length) return undefined
    const wantId = String(externalViews?.activeViewId ?? '').trim()
    return initialExternalViews.find((view) => view.id === wantId) ?? initialExternalViews[0]
  })
  const externalViewsOnChangeRef = useRef(externalViews?.onChange)
  const [query, setQuery] = useState(initialSheetView?.query ?? initialView?.query ?? '')
  const creatingGroupsRef = useRef(new Set<string>())
  const [creatingGroup, setCreatingGroup] = useState<string | null>(null)

  const [initialViewConfigArgs] = useState(() => ({
    view:
      initialSheetView ??
      (sheet && dataPath === DATA_COLLECTION_PATH
        ? initialView
          ? { ...initialView, groupBy: 'table' }
          : ({ groupBy: 'table' } as SavedView)
        : initialView ?? undefined),
    columns: initialSheetView
      ? initialSheetView.columns ?? []
      : sheet
        ? collectSheetColumns(loadTags().find((pack) => pack.id === String(lockedFilters.tag ?? lockedFilters.tagId ?? '').trim()))
        : initialView?.columns ?? [],
  }))

  const viewConfig = useBrowserViewConfig(initialViewConfigArgs.view, initialViewConfigArgs.columns)

  const customView = extraViews.find((view) => view.id === viewConfig.mode)
  const rowView = customView ? undefined : extraRows.find((view) => view.id === viewConfig.mode)
  const columnSummariesRef = useRef(viewConfig.columnSummaries)
  const columnViewsRef = useRef(viewConfig.columnViews)
  const [colHeaderMenu, setColHeaderMenu] = useState<ColumnHeaderMenuTarget | null>(null)
  const [resizingCol, setResizingCol] = useState<string | null>(null)
  const [cellPop, setCellPop] = useState<(TableCellCursor & { seed?: string }) | null>(null)
  const [cellPickEpoch, setCellPickEpoch] = useState(0)
  const cellPickRef = useRef<TableCellCursor | null>(null)
  const cellRangeRef = useRef<{ anchor: TableCellCursor; focus: TableCellCursor } | null>(null)
  const cellRangeSetRef = useRef(new Set<string>())
  const actionHoverIndexRef = useRef(0)
  const cellRepickRef = useRef(false)
  const cellAnchorRef = useRef<HTMLElement | null>(null)
  const [cellAnchorEl, setCellAnchorEl] = useState<HTMLElement | null>(null)
  const cellPopPtrRef = useRef<{ x: number; y: number; dragged: boolean } | null>(null)
  const tableDragScrollStopRef = useRef<(() => void) | null>(null)
  const noopAutoLandRef = useRef<() => void>(() => {})
  const tableAutoLandedRef = useRef('')

  const tablePathsKey = useMemo(
    () =>
      tables
        .map((table) => table.path)
        .slice()
        .sort()
        .join('\n'),
    [tables],
  )
  const [views, setViews] = useState<SavedView[]>(() => initialExternalViews ?? initialViewSeed.listed)
  const [viewsSaveError, setViewsSaveError] = useState('')
  const [activeViewId, setActiveViewId] = useState<string | null>(initialSheetView?.id ?? initialView?.id ?? null)
  const activeView = views.find((view) => view.id === activeViewId)
  const [routeViewReady, setRouteViewReady] = useState(() => !routeViewNeedsFetch(collectionPath, routeViewId))
  const routeViewReadyRef = useRef(routeViewReady)
  const [, setHydrated] = useState(false)

  const popovers = useBrowserPopovers()
  const bulkUi = useBrowserBulkUi(popovers.bulkMenuOpen, bulkRef)

  const listReadySent = useRef(false)
  const shellChrome = useBrowserShellChrome({
    moduleId,
    collectionPath,
    nested,
    sheet,
    routeScope,
    routeRecordId,
    staticSource,
    staticSourceRef,
    activeViewId,
    activeViewName: activeView?.name,
    activeViewEmoji: activeView?.emoji,
    title,
    searchOpen: bulkUi.searchOpen,
    searchInputRef,
    pickedIdsLength: bulkUi.pickedIds.length,
    setBulkMenuOpen: popovers.setBulkMenuOpen,
    setPickMode: bulkUi.setPickMode,
    setNotice: bulkUi.setNotice,
    pageRef,
    listReadySent,
    detailId: detailState.openDetailId,
    onViewCaptionChange,
  })

  const viewerIdentity = useViewerIdentity(!sheet && !staticSource && !shellChrome.localData)
  const viewerAccountId = viewerIdentity.accountId
  const locksMeta = useMemo(
    () =>
      deriveCatalogLocksMeta({
        sheet,
        activeViewId,
        views,
        viewerAccountId,
        lockedFilters,
        tagCatalog: shellChrome.tagCatalog,
      }),
    [activeViewId, lockedFilters, sheet, shellChrome.tagCatalog, viewerAccountId, views],
  )
  const queryFilters = useMemo(
    () => encodeListFilter(locksMeta.catalogLocks, viewConfig.filterTree),
    [locksMeta.catalogLocks, viewConfig.filterTree],
  )
  const queryFiltersKey = useMemo(() => JSON.stringify(queryFilters), [queryFilters])
  const queryFiltersRef = useRef(queryFilters)
  useEffect(() => {
    if (locksMeta.catalogLocks.$scope === 'workspace') shellChrome.setCreateScope('workspace')
    else if (locksMeta.catalogLocks.$scope === 'personal') shellChrome.setCreateScope('personal')
  }, [locksMeta.catalogLocks.$scope, shellChrome.setCreateScope])
  useEffect(() => {
    if (!locksMeta.lockedSource) return
    viewConfig.setMode('table')
    if (dataPath === DATA_COLLECTION_PATH) shellChrome.setCreateTypePath(locksMeta.lockedSource)
  }, [dataPath, locksMeta.lockedSource, shellChrome.setCreateTypePath, viewConfig.setMode])

  const applyViewDisplay = useViewDisplayApplier(buildViewDisplaySetterBag(viewConfig, setQuery))

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [treeKidsByParent, setTreeKidsByParent] = useState<Record<string, DbRecord[]>>({})
  const treeKidsByParentRef = useRef(treeKidsByParent)
  const treeKidsInflight = useRef(new Set<string>())
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(() =>
    loadCollapsedGroups(collectionPath, initialView?.id ?? routeViewId ?? '', initialView?.groupBy ?? ''),
  )
  const [groupPages, setGroupPages] = useState<Record<string, number>>({})
  const [groupFillKeys, setGroupFillKeys] = useState<string[]>([])

  const tablePaintSnapshotRef = useRef<TableHoldSnap | null>(null)
  const tableHoldRef = useRef<TableHoldSnap | null>(null)
  const releaseHoldOnPaintRef = useRef(false)
  const collectionPathRef = useRef(collectionPath)
  const dataPathRef = useRef(dataPath)
  const pendingPathQueryRef = useRef<PendingPathQuery | null>(null)
  const adoptListCacheForViewRef = useRef<(path: string, view: SavedView | null | undefined) => void>(() => undefined)
  const activeViewIdRef = useRef<string | null>(activeViewId)
  const holdNavRef = useRef<(path: string, viewId?: string) => void>(() => undefined)
  const prevSchemaDefaultSig = useRef('')
  const groupPagesRef = useRef(groupPages)
  const groupBucketsRef = useRef(groupBuckets)
  const tagCatalogRef = useRef(shellChrome.tagCatalog)
  const groupByRef = useRef(viewConfig.groupBy)
  const loadedIdentityRef = useRef('')
  const loadedColumnsRef = useRef<Set<string> | null | undefined>(undefined)
  const prevNonColumnReloadKeyRef = useRef('')
  const loadTreeKidsRef = useRef<(parentId: string, force?: boolean) => Promise<void>>(async () => {})
  const loadedPagesRef = useRef<Record<string, number>>({})
  const quietUntil = useRef(0)
  const reloadGen = useRef(0)
  const reloadInflightRef = useRef<{ key: string; promise: Promise<boolean> } | null>(null)
  const confirmedCreates = useRef(new Set<string>())
  const hydratePath = useRef('')
  const viewsRef = useRef<SavedView[]>([])
  const viewsWriteGenRef = useRef(0)
  const pendingQueryTimerRef = useRef<number>(0)
  const pendingQueryDraftRef = useRef<{ viewId: string; query: string } | null>(null)
  const flushPendingQueryRef = useRef<() => void>(() => {})
  const routeViewIdRef = useRef<string | undefined>(routeViewId)
  const viewSyncRef = useRef<ViewSyncController | null>(null)
  const getViewSync = () => {
    if (!viewSyncRef.current) viewSyncRef.current = new ViewSyncController()
    return viewSyncRef.current
  }
  const syncViewsRef = useRef<() => Promise<void>>(async () => {})
  const adoptViewRef = useRef<(view: SavedView) => void>(() => undefined)
  const applyViewRef = useRef<(view: SavedView) => void>(() => {})
  const selectViewRef = useRef<(view: SavedView) => void>(() => {})
  const patchActiveViewRef = useRef<(patch: Partial<SavedView>) => void>(() => {})
  const hydratedDetail = useRef('')

  const bindToolbar = useToolbarOverflow(toolbarRef)
  const searchExpanded = bulkUi.searchOpen || query.length > 0
  useStickyToolbar(toolbarRef)

  const schemaRef = useRef(stat?.schema)
  const statHoldRef = useRef(stat)
  const skipColumnReload = useRef(false)
  const itemsRef = useRef(items)
  const totalRef = useRef(total)
  const detailIdRef = useRef<string | null>(detailState.openDetailId)
  const detailRowRef = useRef(detailState.detailRow)
  const mapListedRecordsRef = useRef<(map: (row: DbRecord) => DbRecord) => void>(() => {})
  const listedMutationOpsRef = useRef({
    findListedRecord: (_id: string): DbRecord | undefined => undefined,
    mapListedRecords: (_map: (row: DbRecord) => DbRecord) => {},
    dropListedRecords: (_ids: string[], _opts?: { keepHistory?: boolean }) => {},
  })

  const tableModelNonRef = buildTableModelNonRef(
    {
      collectionPath,
      dataPath,
      activeViewId,
      routeViewId,
      detailId: detailState.openDetailId,
      sheet,
      hasExternalViews,
      sheetPack: locksMeta.sheetPack,
      chrome,
      customView,
      query,
      lockedFilterKeys: locksMeta.lockedFilterKeys,
      collapsed,
      collapsedGroups,
      treeKidsByParent,
      groupPages,
    },
    { stat, items, total, page },
    groupBuckets,
    viewConfig,
    bulkUi,
    shellChrome,
    { setResizingCol, setTreeKidsByParent, setCollapsedGroups, setGroupFillKeys },
  )
  const tableModel = useBrowserTableModel({
    ...tableModelNonRef,
    tableRef,
    itemsRef,
    schemaRef,
    viewsRef,
    activeViewIdRef,
    prevSchemaDefaultSig,
    queryFiltersRef,
    groupByRef,
    groupBucketsRef,
    tagCatalogRef,
    treeKidsByParentRef,
    treeKidsInflight,
    confirmedCreates,
    loadTreeKidsRef,
    cellPickRef,
    cellRangeRef,
    cellRangeSetRef,
    patchActiveViewRef,
  })

  const keys = computeBrowserKeys({
    dataPath,
    pageSize: viewConfig.pageSize,
    fetchQuery: viewConfig.fetchQuery,
    sortField: viewConfig.sortField,
    sortDir: viewConfig.sortDir,
    sorts: viewConfig.sorts,
    queryFilters,
    activeViewId,
    customView,
    groupBy: viewConfig.groupBy,
    showTree: viewConfig.showTree,
    schema: stat?.schema,
    page,
    groupPages,
    groupFillKeys,
    listColumnsKey: tableModel.listColumnsKey,
  })

  useLayoutEffect(() => {
    tableEditHistoryRef.current = tableEditHistory
    staticSourceRef.current = staticSource
    detailConflictRef.current = detailConflict
    externalViewsOnChangeRef.current = externalViews?.onChange
    columnSummariesRef.current = viewConfig.columnSummaries
    columnViewsRef.current = viewConfig.columnViews
    routeViewReadyRef.current = routeViewReady
    queryFiltersRef.current = queryFilters
    treeKidsByParentRef.current = treeKidsByParent
    collectionPathRef.current = collectionPath
    dataPathRef.current = dataPath
    groupPagesRef.current = groupPages
    groupBucketsRef.current = groupBuckets
    tagCatalogRef.current = shellChrome.tagCatalog
    groupByRef.current = viewConfig.groupBy
    routeViewIdRef.current = routeViewId
    schemaRef.current = stat?.schema
    statHoldRef.current = stat
    itemsRef.current = items
    totalRef.current = total
    detailIdRef.current = detailState.openDetailId
    detailRowRef.current = detailState.detailRow
  })

  const detailLoader = useBrowserDetailLoader({
    dataPath,
    detailIdRef,
    detailRowRef,
    setDetailRow: detailState.setDetailRow,
    setDetailBody: detailState.setDetailBody,
    setDetailDoc,
    setDetailYjsSnapshot,
    setDetailConflict,
    setDetailBodyStatus: detailState.setDetailBodyStatus,
    setDetailBodyError: detailState.setDetailBodyError,
    mapListedRecordsRef,
  })

  const listLoaderNonRef = buildListLoaderNonRef(
    {
      collectionPath,
      dataPath,
      cachePath,
      activeViewId,
      customView,
      sheet,
      sheetPack: locksMeta.sheetPack,
      tables,
      queryFilters,
      groupFillKeys,
      listIdentityKey: keys.listIdentityKey,
      reloadKey: keys.reloadKey,
      page,
    },
    viewConfig,
    shellChrome,
    tableModel,
    detailLoader,
    applyViewDisplay,
    dataActions,
    {
      setViews,
      setActiveViewId,
      setGroupPages,
      setGroupFillKeys,
      setCollapsed,
      setTreeKidsByParent,
      setCollapsedGroups,
      setDetailRow: detailState.setDetailRow,
    },
  )
  const { reload, reloadRef } = useBrowserListLoader({
    ...listLoaderNonRef,
    dataPathRef,
    schemaRef,
    itemsRef,
    groupBucketsRef,
    groupPagesRef,
    loadedPagesRef,
    loadedIdentityRef,
    loadedColumnsRef,
    pendingPathQueryRef,
    tableHoldRef,
    statHoldRef,
    staticSourceRef,
    routeViewReadyRef,
    quietUntil,
    reloadInflightRef,
    reloadGen,
    skipColumnReload,
    confirmedCreates,
    treeKidsInflight,
    treeKidsByParentRef,
    loadTreeKidsRef,
    listReadySent,
    detailIdRef,
  })

  const caps = deriveBrowserCapabilities({
    collectionPath,
    dataPath,
    sheet,
    tables,
    schema: tableModel.schema,
    catalogLocks: locksMeta.catalogLocks,
    lockedSource: locksMeta.lockedSource,
    createTypePath: shellChrome.createTypePath,
    filterTree: viewConfig.filterTree,
    activeView,
    routeScope,
    mode: viewConfig.mode,
    sorts: viewConfig.sorts,
  })
  useEffect(() => {
    bulkUi.setPickedIds([])
  }, [collectionPath, bulkUi.setPickedIds])

  const pageWidth = usePageWidth()
  const pagePrefs = usePagePrefs()

  const lifecycleNonRef = buildViewLifecycleNonRef(
    {
      collectionPath,
      dataPath,
      cachePath,
      nested,
      sheet,
      hasExternalViews,
      sheetPack: locksMeta.sheetPack,
      staticSource,
      lockedFilters,
      routeRecordId,
      routeViewId,
      tablePathsKey,
      views,
      activeViewId,
      routeViewReady,
      query,
      queryFiltersKey,
      keys,
      caps,
      onOpenView,
    },
    viewConfig,
    popovers,
    shellChrome,
    tableModel,
    { peekBrowserCache, paintListedViews, applyViewDisplay },
    dataActions,
    {
      setViews,
      setActiveViewId,
      setRouteViewReady,
      setHydrated,
      setQuery,
      setGroupPages,
      setGroupFillKeys,
      setCollapsedGroups,
      setCollapsed,
      setTreeKidsByParent,
      setDetailRow: detailState.setDetailRow,
    },
  )
  const lifecycle = useBrowserViewLifecycle({
    ...lifecycleNonRef,
    getViewSync,
    collectionPathRef,
    dataPathRef,
    schemaRef,
    statHoldRef,
    itemsRef,
    totalRef,
    groupByRef,
    tagCatalogRef,
    queryFiltersRef,
    viewsRef,
    activeViewIdRef,
    routeViewIdRef,
    routeViewReadyRef,
    externalViewsOnChangeRef,
    pageRef,
    tableHoldRef,
    tablePaintSnapshotRef,
    releaseHoldOnPaintRef,
    pendingPathQueryRef,
    adoptListCacheForViewRef,
    holdNavRef,
    prevSchemaDefaultSig,
    loadedIdentityRef,
    loadedColumnsRef,
    prevNonColumnReloadKeyRef,
    loadedPagesRef,
    skipColumnReload,
    reloadGen,
    reloadRef,
    listReadySent,
    confirmedCreates,
    hydratePath,
    hydratedDetail,
    pendingQueryDraftRef,
    flushPendingQueryRef,
    treeKidsByParentRef,
    treeKidsInflight,
    loadTreeKidsRef,
    syncViewsRef,
    adoptViewRef,
    applyViewRef,
    listedMutationOpsRef,
  })

  const hasStaticSource = Boolean(staticSource)
  useBrowserSseSync({
    hasStaticSource,
    collectionPath,
    dataPath,
    dataPathRef,
    detailIdRef,
    contentVersionsRef: detailLoader.contentVersions,
    pageRef,
    itemsRef,
    totalRef,
    groupByRef,
    quietUntilRef: quietUntil,
    treeKidsByParentRef,
    loadTreeKidsRef,
    reloadRef,
    syncViewsRef,
    deltaView: {
      q: viewConfig.fetchQuery,
      filter: queryFilters as Record<string, unknown> | undefined,
      sortField: viewConfig.sortField,
      sorts: viewConfig.sorts,
      groupBy: viewConfig.groupBy,
      parentField: keys.treeParentKey ?? undefined,
      treeOn: viewConfig.showTree,
    },
    applyPendingDetailPatches: detailLoader.applyPendingDetailPatches,
    setItems: dataActions.setItems,
    setTotal: dataActions.setTotal,
    setGroupBuckets: dataActions.setGroupBuckets,
    setDetailRow: detailState.setDetailRow,
    pullDetailBody: detailLoader.pullDetailBody,
    pullDetailRecord: detailLoader.pullDetailRecord,
    refreshOpenDetail: detailLoader.refreshOpenDetail,
  })

  const viewCrud = useBrowserViewCrud({
    sheet,
    collectionPath,
    title,
    routeScope: caps.effectiveRouteScope,
    catalogLocks: locksMeta.catalogLocks,
    lockedFilters,
    schemaDefaultKeys: tableModel.schemaDefaultKeys,
    views,
    viewsRef,
    setViews,
    activeViewId,
    activeView,
    activeViewIdRef,
    viewsWriteGenRef,
    setViewsSaveError,
    setViewMenuOpen: popovers.setViewMenuOpen,
    pageRef,
    mode: viewConfig.mode,
    sortField: viewConfig.sortField,
    sortDir: viewConfig.sortDir,
    sorts: viewConfig.sorts,
    filterTree: viewConfig.filterTree,
    columnKeys: viewConfig.columnKeys,
    columnWidths: viewConfig.columnWidths,
    groupBy: viewConfig.groupBy,
    groupConfig: viewConfig.groupConfig,
    showTree: viewConfig.showTree,
    wrapCells: viewConfig.wrapCells,
    truncateCells: viewConfig.truncateCells,
    freezeTitle: viewConfig.freezeTitle,
    query,
    listedViews,
    paintListedViews,
    rankListedViews,
    selectView: lifecycle.selectView,
    onOpenTable,
    confirmReleaseMemberView: (info) =>
      new Promise<'freeze' | 'revoke' | null>((resolve) => {
        bulkUi.setDlg({
          kind: 'release-member-view',
          viewName: info.viewName,
          action: info.action,
          grantCount: info.grantCount,
          resolve,
        })
      }),
    externalViews: hasExternalViews
      ? {
          onChange: (nextViews, nextActiveId) => externalViewsOnChangeRef.current?.(nextViews, nextActiveId),
        }
      : undefined,
  })

  const createChildRecordRef = useRef<(row: DbRecord) => Promise<void>>(async () => {})
  const executeActionRef = useRef<(row: DbRecord, action: CollectionActionInfo) => Promise<void>>(async () => {})

  const viewActionsNonRef = buildViewActionsNonRef(
    {
      collectionPath,
      dataPath,
      title,
      sheet,
      hasExternalViews,
      activeViewId,
      activeView,
      sandboxViews: caps.sandboxViews,
    },
    viewConfig,
    tableModel,
    viewCrud.patchActiveView,
    dataActions,
    { setQuery, setTreeKidsByParent },
    bulkUi,
  )
  const viewActions = useBrowserViewActions({
    ...viewActionsNonRef,
    collectionPathRef,
    dataPathRef,
    schemaRef,
    tagCatalogRef,
    groupByRef,
    itemsRef,
    totalRef,
    groupBucketsRef,
    treeKidsByParentRef,
    confirmedCreates,
    tableEditHistoryRef,
    tableHoldRef,
    pendingPathQueryRef,
    activeViewIdRef,
    viewsRef,
    pendingQueryDraftRef,
    pendingQueryTimerRef,
    flushPendingQueryRef,
    mapListedRecordsRef,
    createChildRecord: (row) => createChildRecordRef.current(row),
    executeAction: (row, action) => executeActionRef.current(row, action),
  })

  const detailCtrlNonRef = buildDetailCtrlNonRef(
    {
      collectionPath,
      dataPath,
      title,
      tables,
      chrome,
      isDataOverview: caps.isDataOverview,
      crumbFromData,
      nested,
      sheet,
      inspectorPaneId,
      routeRecordId,
      routeViewId,
      activeViewId,
      activeView,
      views,
      items,
      total,
      page,
      queryFilters,
      routeViewReady,
      hasStaticSource,
      onOpenTable,
      onOpenRecord,
      onCloseRecord,
      onCrumbTarget,
    },
    viewConfig,
    shellChrome,
    tableModel,
    detailState,
    detailLoader,
    dataActions,
    { setDetailDoc, setDetailYjsSnapshot, setDetailConflict, setCellPop },
  )
  const detailCtrl = useBrowserDetailController({
    ...detailCtrlNonRef,
    itemsRef,
    detailRowRef,
    pageRef,
    hydratedDetail,
    contentGen: detailLoader.contentGen,
    contentVersions: detailLoader.contentVersions,
    contentBaseDocs: detailLoader.contentBaseDocs,
    contentWriteQueueRef: detailLoader.contentWriteQueueRef,
    selectViewRef,
  })
  const openRow = (row: DbRecord) => detailCtrl.openRow(row, onOpenRow)

  const tableIcons = useMemo(() => buildTableIconLookup(tables), [tables])
  const rowReorder = useBrowserRowReorder({
    dataPath,
    mode: viewConfig.mode,
    hasStaticSource,
    hasStaticUpdate: Boolean(staticSource?.mutations?.update),
    fetchQuery: viewConfig.fetchQuery,
    schema: tableModel.schema,
    sorts: viewConfig.sorts,
    withManualOrderSorts,
    isDefaultViewSortRules,
    isManualOrderSortRules,
    treeOn: tableModel.treeOn,
    parentKey: tableModel.parentKey,
    grouping: tableModel.grouping,
    grouped: tableModel.grouped,
    visible: tableModel.visible,
    tablePaintNodes: tableModel.tablePaintNodes,
    pickableIds: tableModel.pickableIds,
    pickedIds: bulkUi.pickedIds,
    setPickedIds: bulkUi.setPickedIds,
    setItems: dataActions.setItems,
    setGroupBuckets: dataActions.setGroupBuckets,
    setTreeKidsByParent,
    setCollapsed,
    setNotice: bulkUi.setNotice,
    reload,
    tableWrapRef,
    checkStackRef,
    checkHoverRef,
    treeKidsByParentRef,
    loadTreeKidsRef,
    quietUntilRef: quietUntil,
    tableEditHistoryRef,
    staticSourceRef,
  })

  const landCreatedTitleCellRef = useRef<(rowId: string) => void>(() => {})
  const mutationsNonRef = buildMutationsNonRef(
    {
      collectionPath,
      dataPath,
      title,
      embed,
      items,
      activeViewId,
      routeViewId,
      catalogLocks: locksMeta.catalogLocks,
      tableEditHistory,
      reload,
      onCloseRecord,
      caps,
    },
    viewConfig,
    shellChrome,
    tableModel,
    detailCtrl,
    detailState,
    detailLoader,
    viewActions,
    bulkUi,
    dataActions,
    {
      setDetailDoc,
      setDetailConflict,
      setGroupPages,
      setCollapsedGroups,
      setCollapsed,
      setTreeKidsByParent,
      setActingKey,
      setCreatingGroup,
    },
  )
  const mutations = useBrowserMutations({
    ...mutationsNonRef,
    dataPathRef,
    schemaRef,
    itemsRef,
    totalRef,
    detailIdRef,
    detailRowRef,
    detailConflictRef,
    activeViewIdRef,
    groupByRef,
    treeKidsByParentRef,
    queryFiltersRef,
    tagCatalogRef,
    actingRef,
    creatingGroupsRef,
    confirmedCreates,
    quietUntil,
    contentGen: detailLoader.contentGen,
    contentVersions: detailLoader.contentVersions,
    contentBaseDocs: detailLoader.contentBaseDocs,
    contentWriteQueueRef: detailLoader.contentWriteQueueRef,
    fieldWriteQueueRef: detailLoader.fieldWriteQueueRef,
    pendingFieldTrackerRef: detailLoader.pendingFieldTrackerRef,
    landCreatedTitleCell: (rowId) => landCreatedTitleCellRef.current(rowId),
    staticSourceRef,
  })

  useLayoutEffect(() => {
    selectViewRef.current = lifecycle.selectView
    patchActiveViewRef.current = viewCrud.patchActiveView
    createChildRecordRef.current = mutations.createChildRecord
    executeActionRef.current = mutations.executeAction
    listedMutationOpsRef.current = {
      findListedRecord: viewActions.findListedRecord,
      mapListedRecords: viewActions.mapListedRecords,
      dropListedRecords: viewActions.dropListedRecords,
    }
  })

  const cellSelection = useBrowserCellSelection({
    sheet,
    embed,
    collectionPath,
    dataPath,
    activeViewId,
    selectionModel: tableModel.selectionModel,
    tableRef,
    pageRef,
    tableHoldRef,
    liveSelectionRef: tableModel.liveSelectionRef,
    cellPickRef,
    cellRangeRef,
    cellRangeSetRef,
    cellAnchorRef,
    tableDragScrollStopRef,
    tableAutoLandedRef,
    tableAutoLandLiveRef: noopAutoLandRef,
    cellPopActive: Boolean(cellPop),
    setCellPop,
    setCellPickEpoch,
  })
  useLayoutEffect(() => {
    setCellAnchorEl(cellAnchorRef.current)
  }, [cellPop, cellPickEpoch])

  const helpers = makeBrowserRecordHelpers({
    collectionPath,
    schema: tableModel.schema,
    pickMode: bulkUi.pickMode,
    recordKind: caps.recordKind,
  })

  const tableNavNonRef = buildTableNavNonRef(
    {
      sheet,
      embed,
      collectionPath,
      title,
      activeViewId,
      items,
      cellPop,
      collapsed,
      openOnRowClick,
      tableEditHistory,
      caps,
      helpers,
      openRow,
      cellFieldWritable,
      markCellOn,
      jumpTag,
    },
    shellChrome,
    tableModel,
    detailCtrl,
    bulkUi,
    mutations,
    cellSelection,
    dataActions,
    { setCellPop, setCellPickEpoch, setCollapsed },
  )
  const tableNav = useBrowserTableNav({
    ...tableNavNonRef,
    schemaRef,
    itemsRef,
    treeKidsByParentRef,
    selectionModelRef: tableModel.selectionModelRef,
    tableRef,
    tableWrapRef,
    pageRef,
    tablePaintRef,
    cellAnchorRef,
    cellPickRef,
    cellRangeRef,
    cellRangeSetRef,
    cellRepickRef,
    cellPopPtrRef,
    tableDragScrollStopRef,
    actionHoverIndexRef,
  })

  const state = assembleControllerState(
    {
      nested,
      dataPath,
      hasExternalViews,
      views,
      activeViewId,
      activeView,
      viewsSaveError,
      setViewsSaveError,
      extraViews,
      extraRows,
      customView,
      rowView,
      viewerAccountId,
      pageWidth,
      pagePrefs,
      searchExpanded,
      bindToolbar,
      query,
      items,
      total,
      error,
      page,
      setPage: dataActions.setPage,
      setGroupPages,
      collapsed,
      setCollapsed,
      collapsedGroups,
      setCollapsedGroups,
      creatingGroup,
      colHeaderMenu,
      setColHeaderMenu,
      resizingCol,
      cellPop,
      setCellPop,
      cellAnchorEl,
      detailDoc,
      detailYjsSnapshot,
      detailConflict,
      actingKey,
      tableIcons,
      openRow,
      reload,
      refreshOpenDetail: detailLoader.refreshOpenDetail,
    },
    locksMeta,
    caps,
    helpers,
    detailState,
    {
      viewConfig,
      popovers,
      bulkUi,
      shellChrome,
      tableModel,
      lifecycle,
      viewCrud,
      viewActions,
      detailCtrl,
      rowReorder,
      mutations,
      cellSelection,
      tableNav,
    },
  )

  return {
    state,
    getColumnSummaries: () => columnSummariesRef.current,
    setColumnSummariesRef: (next: typeof viewConfig.columnSummaries) => {
      columnSummariesRef.current = next
    },
    getColumnViews: () => columnViewsRef.current,
    setColumnViewsRef: (next: typeof viewConfig.columnViews) => {
      columnViewsRef.current = next
    },
    getHeldSchema: () => tableHoldRef.current?.schema,
    tableHoldRef,
    tablePaintSnapshotRef,
    pendingPathQueryRef,
    cellPickRef,
    cellRangeSetRef,
    selectionModelRef: tableModel.selectionModelRef,
    tableDragScrollStopRef,
    tableAutoLandedRef,
    tagCatalogRef,
    landCreatedTitleCellRef,
    listReadySent,
  }
}

export type BrowserControllerState = ReturnType<typeof useBrowserController>['state']
