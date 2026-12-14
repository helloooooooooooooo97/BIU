import type { CollectionInfo, CollectionSchema, CollectionSchemaPack, DbRecord, FieldSpec } from '@biu/type-file-system'
import type { CollectionRowViewType, CollectionViewType } from '@biu/type-file-system/ui'
import {
  catalogLockFilters,
  viewDomainOf,
  type DataScope,
  type ViewDomain,
} from '../catalog-views.ts'
import {
  collectQueryFields,
  countFilterRules,
  isCustomSorts,
  sortsStateKey,
} from '../query-logic.ts'
import { normalizeTableSandboxViews, type TableSandboxItem } from '../shared/table-sandbox-model.ts'
import {
  DATA_COLLECTION_PATH,
  PAGES_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  TRASH_COLLECTION_PATH,
  isOverviewCreatableCollection,
} from './database-path.ts'
import {
  formatField,
  parentFieldKey,
  parseTagFlatColumnKey,
  readTagFlatValue,
  tagSourceKey,
} from './fields.ts'
import { fieldPickAttrs, pickDomAttrs, recordPickKind, recordSourcePath } from './pick-dom.ts'
import { type SavedView } from './saved-view.ts'
import { crumbRecordLabel } from './sidebar-preview.ts'
import { isViewCatalogField, selectedViewCatalogOption } from './view-catalog.ts'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import type { GroupBucket } from './fields.ts'
import type { encodeListFilter } from '../query-logic.ts'
import type { EditorContentConflictState, EditorDoc } from '@biu/type-file-system/editor-doc'
import type { PagePrefs, PageWidth } from './page-width.ts'
import type { ColumnHeaderMenuTarget } from './column-header-menu.tsx'
import type { buildTableIconLookup } from './browser-table-paint.tsx'
import type { StaticCollectionSource } from './static-collection.ts'
import type { TableEditHistory } from './table-edit-history.ts'
import type { TableCellCursor } from './table-keys.ts'
import type { StatResult } from './browser-list-cache.ts'
import type {
  ApplyViewDisplayFn,
  BrowserNavCallbacks,
  BulkUiBag,
  ControllerBags,
  CellSelectionBag,
  ControllerSettersBag,
  DataActionsBag,
  DetailCallback,
  DetailCtrlBag,
  DetailLoaderBag,
  DetailStateBag,
  MutationsBag,
  OpenViewFn,
  PatchActiveViewFn,
  PopoversBag,
  RowReorderBag,
  ShellChromeBag,
  TableModelBag,
  TableNavBag,
  TableNavCallbacks,
  ViewActionsBag,
  ViewConfigBag,
  ViewCrudBag,
  ViewLifecycleBag,
  ViewLifecycleCallbacks,
} from './browser-controller-bags.ts'

const EMPTY_SANDBOX_VIEWS: TableSandboxItem[] = []
const EMPTY_PICK = {}

export function computeBrowserKeys(params: {
  dataPath: string
  pageSize: number
  fetchQuery: string
  sortField: string
  sortDir: 'asc' | 'desc'
  sorts: Parameters<typeof sortsStateKey>[0]
  queryFilters: unknown
  activeViewId: string | null
  customView: CollectionViewType | undefined
  groupBy: string
  showTree: boolean
  schema: CollectionSchema | undefined
  page: number
  groupPages: Record<string, number>
  groupFillKeys: string[]
  listColumnsKey: string
}) {
  const treeParentKey = parentFieldKey(params.schema)
  const listIdentityKey = `${params.dataPath}\0${params.pageSize}\0${params.fetchQuery}\0${params.sortField}\0${params.sortDir}\0${sortsStateKey(params.sorts)}\0${JSON.stringify(params.queryFilters)}\0${params.activeViewId ?? ''}\0${params.customView ? 'full' : 'proj'}\0${params.groupBy}\0tree:${params.showTree && treeParentKey && params.dataPath !== DATA_COLLECTION_PATH ? treeParentKey : ''}`
  const nonColumnReloadKey = `${listIdentityKey}\0${params.groupBy ? JSON.stringify(params.groupPages) : params.page}\0${params.groupFillKeys.join('\0')}`
  const reloadKey = `${nonColumnReloadKey}\0${params.listColumnsKey}`
  return { treeParentKey, listIdentityKey, nonColumnReloadKey, reloadKey }
}

export function deriveBrowserCapabilities(params: {
  collectionPath: string
  dataPath: string
  sheet: boolean
  tables: CollectionInfo[]
  schema: {
    labelField?: string
    fields: Record<string, FieldSpec>
    records?: { create?: boolean; delete?: boolean }
  } | undefined
  catalogLocks: Record<string, string>
  lockedSource: string
  createTypePath: string
  filterTree: Parameters<typeof countFilterRules>[0]
  activeView: SavedView | undefined
  routeScope: DataScope | null
  mode: string
  sorts: Parameters<typeof isCustomSorts>[0]
}) {
  const {
    collectionPath,
    dataPath,
    sheet,
    tables,
    schema,
    catalogLocks,
    lockedSource,
    createTypePath,
    filterTree,
    activeView,
    routeScope,
    mode,
    sorts,
  } = params
  const isDataOverview = dataPath === DATA_COLLECTION_PATH
  const lockedFilterKeys = Object.keys(catalogLocks)
  const nonScopeLockedKeys = lockedFilterKeys.filter((key) => key !== '$scope')
  const subsetLocked = nonScopeLockedKeys.length > 0 && !(isDataOverview && (sheet || lockedSource))
  const isSharedScopeView = catalogLocks.$scope === 'shared'
  const overviewCreateTables = tables.filter((table) => isOverviewCreatableCollection(table))
  const canCreate =
    (isDataOverview ? overviewCreateTables.length > 0 : Boolean(schema?.records?.create)) &&
    !subsetLocked &&
    !isSharedScopeView
  const canAskNewPlugin = collectionPath === PLUGINS_COLLECTION_PATH && !subsetLocked
  const createTypeTable =
    overviewCreateTables.find((table) => table.path === createTypePath) ??
    overviewCreateTables.find((table) => table.path === PAGES_COLLECTION_PATH) ??
    overviewCreateTables[0]
  const canDelete = (Boolean(schema?.records?.delete) || isDataOverview) && !subsetLocked
  const inTrash = collectionPath === TRASH_COLLECTION_PATH
  const canBulkDelete = (canDelete || inTrash) && !subsetLocked
  const canTag = Boolean(schema?.fields.tag?.writable) && !subsetLocked
  const filterActive = countFilterRules(filterTree) > 0
  const activeDomain: ViewDomain = isDataOverview
    ? 'all'
    : activeView
      ? viewDomainOf(activeView)
      : (routeScope ?? 'all')
  const effectiveRouteScope: DataScope | null = isDataOverview
    ? null
    : (routeScope ?? (activeDomain === 'all' ? null : activeDomain))
  const sandboxViews = normalizeTableSandboxViews(activeView?.sandboxViews) ?? EMPTY_SANDBOX_VIEWS
  const activeSandboxView = sandboxViews.find((item) => item.id === mode)
  const sortCustom = isCustomSorts(sorts, schema?.labelField ?? 'title', 'asc')
  const queryFields = collectQueryFields(sorts, filterTree, schema?.labelField ?? 'title')
  const currentTable = tables.find((item) => item.path === collectionPath)
  const recordKind = recordPickKind(currentTable?.view?.moduleId || currentTable?.id)

  return {
    isDataOverview,
    lockedFilterKeys,
    overviewCreateTables,
    canCreate,
    canAskNewPlugin,
    createTypeTable,
    canDelete,
    inTrash,
    canBulkDelete,
    canTag,
    filterActive,
    effectiveRouteScope,
    sandboxViews,
    activeSandboxView,
    sortCustom,
    queryFields,
    currentTable,
    recordKind,
  }
}

export function deriveCatalogLocksMeta(params: {
  sheet: boolean
  activeViewId: string | null
  views: SavedView[]
  viewerAccountId: string | null | undefined
  lockedFilters: Record<string, string>
  tagCatalog: CollectionSchemaPack[]
}) {
  const catalogLocks = params.sheet
    ? params.lockedFilters
    : { ...catalogLockFilters(params.activeViewId, params.views, params.viewerAccountId ?? undefined), ...params.lockedFilters }
  const lockedFilterKeys = Object.keys(catalogLocks)
  const lockedSource = catalogLocks.tablePath ?? ''
  const lockedKind = String(catalogLocks.blockKind ?? '').trim()
  const sheetPackId = String(catalogLocks.tag ?? catalogLocks.tagId ?? '').trim()
  const sheetPack =
    params.sheet && sheetPackId ? params.tagCatalog.find((pack) => pack.id === sheetPackId) : undefined
  const lockedKindLabel = params.views.find((view) => view.id === params.activeViewId)?.name || lockedKind
  return { catalogLocks, lockedFilterKeys, lockedSource, lockedKind, sheetPack, lockedKindLabel }
}

export function makeBrowserRecordHelpers(params: {
  collectionPath: string
  schema: CollectionSchema | undefined
  pickMode: boolean
  recordKind: string
}) {
  const { collectionPath, schema, pickMode, recordKind } = params
  const labelOf = (row: DbRecord) => crumbRecordLabel(row, schema?.labelField)
  const recordPathOf = (row: DbRecord) => recordSourcePath(collectionPath, row.id)
  const recordPick = (row: DbRecord) =>
    pickMode
      ? pickDomAttrs(recordKind, row.id, labelOf(row), { path: recordPathOf(row), title: labelOf(row) })
      : EMPTY_PICK
  const cellValueText = (row: DbRecord, key: string, field: FieldSpec) => {
    if (isViewCatalogField(key)) return selectedViewCatalogOption(collectionPath, row, key)?.name ?? ''
    const raw = parseTagFlatColumnKey(key) ? readTagFlatValue(row, key, tagSourceKey(schema)) : row[key]
    return formatField(field, raw)
  }
  const cellPickOf = (row: DbRecord, key: string, field: FieldSpec) =>
    pickMode
      ? fieldPickAttrs(recordKind, row.id, key, {
          label: field.label ?? key,
          title: labelOf(row),
          path: recordPathOf(row),
          text: cellValueText(row, key, field),
          type: field.type,
        })
      : EMPTY_PICK
  return { labelOf, recordPathOf, recordPick, cellValueText, cellPickOf }
}

export function buildViewDisplaySetterBag(
  viewConfig: ViewConfigBag,
  setQuery: (next: string) => void,
) {
  return {
    setMode: viewConfig.setMode,
    setSortField: viewConfig.setSortField,
    setSortDir: viewConfig.setSortDir,
    setSorts: viewConfig.setSorts,
    setFilters: viewConfig.setFilters,
    setFilterTree: viewConfig.setFilterTree,
    setColumnKeys: viewConfig.setColumnKeys,
    setColumnWidths: viewConfig.setColumnWidths,
    setColumnSummaries: viewConfig.setColumnSummaries,
    setColumnViews: viewConfig.setColumnViews,
    setGroupBy: viewConfig.setGroupBy,
    setGroupConfig: viewConfig.setGroupConfig,
    setShowTree: viewConfig.setShowTree,
    setWrapCells: viewConfig.setWrapCells,
    setTruncateCells: viewConfig.setTruncateCells,
    setShowRowNumbers: viewConfig.setShowRowNumbers,
    setFreezeTitle: viewConfig.setFreezeTitle,
    setFreezeUntil: viewConfig.setFreezeUntil,
    setQuery,
    setFetchQuery: viewConfig.setFetchQuery,
    setPageSize: viewConfig.setPageSize,
  }
}

export function buildTableModelNonRef(
  p: {
    collectionPath: string
    dataPath: string
    activeViewId: string | null
    routeViewId: string | undefined
    detailId: string | null
    sheet: boolean
    hasExternalViews: boolean
    sheetPack: CollectionSchemaPack | undefined
    chrome: CollectionChrome | undefined
    customView: CollectionViewType | undefined
    query: string
    lockedFilterKeys: string[]
    collapsed: Record<string, boolean>
    collapsedGroups: Record<string, boolean>
    treeKidsByParent: Record<string, DbRecord[]>
    groupPages: Record<string, number>
  },
  data: { stat: StatResult | null; items: DbRecord[]; total: number; page: number },
  groupBuckets: GroupBucket[],
  viewConfig: ViewConfigBag,
  bulkUi: BulkUiBag,
  shellChrome: ShellChromeBag,
  setters: Pick<
    ControllerSettersBag,
    'setResizingCol' | 'setTreeKidsByParent' | 'setCollapsedGroups' | 'setGroupFillKeys'
  >,
) {
  return {
    collectionPath: p.collectionPath,
    dataPath: p.dataPath,
    activeViewId: p.activeViewId,
    routeViewId: p.routeViewId,
    detailId: p.detailId,
    sheet: p.sheet,
    hasExternalViews: p.hasExternalViews,
    sheetPack: p.sheetPack,
    chrome: p.chrome,
    customView: p.customView,
    stat: data.stat,
    items: data.items,
    total: data.total,
    page: data.page,
    pageSize: viewConfig.pageSize,
    fetchQuery: viewConfig.fetchQuery,
    query: p.query,
    sortField: viewConfig.sortField,
    sortDir: viewConfig.sortDir,
    sorts: viewConfig.sorts,
    filterTree: viewConfig.filterTree,
    lockedFilterKeys: p.lockedFilterKeys,
    columnKeys: viewConfig.columnKeys,
    columnWidths: viewConfig.columnWidths,
    columnSummaries: viewConfig.columnSummaries,
    columnViews: viewConfig.columnViews,
    showRowNumbers: viewConfig.showRowNumbers,
    freezeTitle: viewConfig.freezeTitle,
    freezeUntil: viewConfig.freezeUntil,
    groupBy: viewConfig.groupBy,
    groupConfig: viewConfig.groupConfig,
    groupBuckets,
    groupPages: p.groupPages,
    showTree: viewConfig.showTree,
    collapsed: p.collapsed,
    collapsedGroups: p.collapsedGroups,
    treeKidsByParent: p.treeKidsByParent,
    pickedIds: bulkUi.pickedIds,
    tagCatalog: shellChrome.tagCatalog,
    setColumnKeys: viewConfig.setColumnKeys,
    setColumnWidths: viewConfig.setColumnWidths,
    setResizingCol: setters.setResizingCol,
    setSortField: viewConfig.setSortField,
    setSortDir: viewConfig.setSortDir,
    setTreeKidsByParent: setters.setTreeKidsByParent,
    setCollapsedGroups: setters.setCollapsedGroups,
    setGroupFillKeys: setters.setGroupFillKeys,
  }
}

export function buildListLoaderNonRef(
  p: {
    collectionPath: string
    dataPath: string
    cachePath: string
    activeViewId: string | null
    customView: CollectionViewType | undefined
    sheet: boolean
    sheetPack: CollectionSchemaPack | undefined
    tables: CollectionInfo[]
    queryFilters: ReturnType<typeof encodeListFilter>
    groupFillKeys: string[]
    listIdentityKey: string
    reloadKey: string
    page: number
  },
  viewConfig: ViewConfigBag,
  shellChrome: ShellChromeBag,
  tableModel: TableModelBag,
  detailLoader: DetailLoaderBag,
  applyViewDisplay: ApplyViewDisplayFn,
  dataActions: DataActionsBag,
  setters: Pick<
    ControllerSettersBag,
    | 'setViews'
    | 'setActiveViewId'
    | 'setGroupPages'
    | 'setGroupFillKeys'
    | 'setCollapsed'
    | 'setTreeKidsByParent'
    | 'setCollapsedGroups'
    | 'setDetailRow'
  >,
) {
  return {
    collectionPath: p.collectionPath,
    dataPath: p.dataPath,
    cachePath: p.cachePath,
    activeViewId: p.activeViewId,
    customView: p.customView,
    sheet: p.sheet,
    sheetPack: p.sheetPack,
    tables: p.tables,
    tagCatalog: shellChrome.tagCatalog,
    fetchQuery: viewConfig.fetchQuery,
    sortField: viewConfig.sortField,
    sortDir: viewConfig.sortDir,
    sorts: viewConfig.sorts,
    queryFilters: p.queryFilters,
    groupBy: viewConfig.groupBy,
    groupFillKeys: p.groupFillKeys,
    listColumns: tableModel.listColumns,
    listIdentityKey: p.listIdentityKey,
    reloadKey: p.reloadKey,
    page: p.page,
    pageSize: viewConfig.pageSize,
    wrapCells: viewConfig.wrapCells,
    showTree: viewConfig.showTree,
    applyPendingDetailPatches: detailLoader.applyPendingDetailPatches,
    applyViewDisplay,
    setViews: setters.setViews,
    setActiveViewId: setters.setActiveViewId,
    setPage: dataActions.setPage,
    setGroupPages: setters.setGroupPages,
    setGroupFillKeys: setters.setGroupFillKeys,
    setCollapsed: setters.setCollapsed,
    setTreeKidsByParent: setters.setTreeKidsByParent,
    setCollapsedGroups: setters.setCollapsedGroups,
    setStat: dataActions.setStat,
    setGroupBuckets: dataActions.setGroupBuckets,
    setItems: dataActions.setItems,
    setTotal: dataActions.setTotal,
    setDetailRow: setters.setDetailRow,
    setError: dataActions.setError,
  }
}

export function buildViewLifecycleNonRef(
  p: {
    collectionPath: string
    dataPath: string
    cachePath: string
    nested: boolean
    sheet: boolean
    hasExternalViews: boolean
    sheetPack: CollectionSchemaPack | undefined
    staticSource: StaticCollectionSource | undefined
    lockedFilters: Record<string, string>
    routeRecordId: string | null
    routeViewId: string | undefined
    tablePathsKey: string
    views: SavedView[]
    activeViewId: string | null
    routeViewReady: boolean
    query: string
    queryFiltersKey: string
    keys: ReturnType<typeof computeBrowserKeys>
    caps: ReturnType<typeof deriveBrowserCapabilities>
    onOpenView: ((viewId: string) => void) | undefined
  },
  viewConfig: ViewConfigBag,
  popovers: PopoversBag,
  shellChrome: ShellChromeBag,
  tableModel: TableModelBag,
  cbs: ViewLifecycleCallbacks,
  dataActions: DataActionsBag,
  setters: Pick<
    ControllerSettersBag,
    | 'setViews'
    | 'setActiveViewId'
    | 'setRouteViewReady'
    | 'setQuery'
    | 'setGroupPages'
    | 'setGroupFillKeys'
    | 'setCollapsedGroups'
    | 'setCollapsed'
    | 'setTreeKidsByParent'
    | 'setDetailRow'
  >,
) {
  return {
    collectionPath: p.collectionPath,
    dataPath: p.dataPath,
    cachePath: p.cachePath,
    nested: p.nested,
    sheet: p.sheet,
    hasExternalViews: p.hasExternalViews,
    sheetPack: p.sheetPack,
    staticSource: p.staticSource,
    lockedFilters: p.lockedFilters,
    routeRecordId: p.routeRecordId,
    routeViewId: p.routeViewId,
    tablePathsKey: p.tablePathsKey,
    schema: tableModel.schema,
    rowActionColumn: tableModel.rowActionColumn,
    allColumnKeys: tableModel.allColumnKeys,
    schemaDefaultKeys: tableModel.schemaDefaultKeys,
    views: p.views,
    activeViewId: p.activeViewId,
    viewMenuOpen: popovers.viewMenuOpen,
    routeViewReady: p.routeViewReady,
    mode: viewConfig.mode,
    sortField: viewConfig.sortField,
    sortDir: viewConfig.sortDir,
    sorts: viewConfig.sorts,
    filters: viewConfig.filters,
    filterTree: viewConfig.filterTree,
    columnKeys: viewConfig.columnKeys,
    columnWidths: viewConfig.columnWidths,
    columnSummaries: viewConfig.columnSummaries,
    columnViews: viewConfig.columnViews,
    sandboxViews: p.caps.sandboxViews,
    groupBy: viewConfig.groupBy,
    groupConfig: viewConfig.groupConfig,
    showTree: viewConfig.showTree,
    treeParentKey: p.keys.treeParentKey,
    wrapCells: viewConfig.wrapCells,
    truncateCells: viewConfig.truncateCells,
    showRowNumbers: viewConfig.showRowNumbers,
    freezeTitle: viewConfig.freezeTitle,
    freezeUntil: viewConfig.freezeUntil,
    query: p.query,
    fetchQuery: viewConfig.fetchQuery,
    queryFiltersKey: p.queryFiltersKey,
    pageSize: viewConfig.pageSize,
    listColumns: tableModel.listColumns,
    listColumnsKey: tableModel.listColumnsKey,
    listIdentityKey: p.keys.listIdentityKey,
    nonColumnReloadKey: p.keys.nonColumnReloadKey,
    peekBrowserCache: cbs.peekBrowserCache,
    paintListedViews: cbs.paintListedViews,
    applyViewDisplay: cbs.applyViewDisplay,
    flashNotice: shellChrome.flashNotice,
    onOpenView: p.onOpenView,
    setViews: setters.setViews,
    setActiveViewId: setters.setActiveViewId,
    setRouteViewReady: setters.setRouteViewReady,
    setViewMenuOpen: popovers.setViewMenuOpen,
    setQuery: setters.setQuery,
    setFetchQuery: viewConfig.setFetchQuery,
    setFilters: viewConfig.setFilters,
    setFilterTree: viewConfig.setFilterTree,
    setSorts: viewConfig.setSorts,
    setGroupBy: viewConfig.setGroupBy,
    setGroupConfig: viewConfig.setGroupConfig,
    setGroupPages: setters.setGroupPages,
    setGroupFillKeys: setters.setGroupFillKeys,
    setCollapsedGroups: setters.setCollapsedGroups,
    setCollapsed: setters.setCollapsed,
    setTreeKidsByParent: setters.setTreeKidsByParent,
    setItems: dataActions.setItems,
    setStat: dataActions.setStat,
    setTotal: dataActions.setTotal,
    setGroupBuckets: dataActions.setGroupBuckets,
    setDetailRow: setters.setDetailRow,
    setError: dataActions.setError,
    setPage: dataActions.setPage,
  }
}

export function buildViewActionsNonRef(
  p: {
    collectionPath: string
    dataPath: string
    title: string
    sheet: boolean
    hasExternalViews: boolean
    activeViewId: string | null
    activeView: SavedView | undefined
    sandboxViews: TableSandboxItem[]
  },
  viewConfig: ViewConfigBag,
  tableModel: TableModelBag,
  patchActiveView: PatchActiveViewFn,
  dataActions: DataActionsBag,
  setters: Pick<ControllerSettersBag, 'setQuery' | 'setTreeKidsByParent'>,
  bulkUi: BulkUiBag,
) {
  return {
    collectionPath: p.collectionPath,
    dataPath: p.dataPath,
    title: p.title,
    schema: tableModel.schema,
    rowActionColumn: tableModel.rowActionColumn,
    sheet: p.sheet,
    hasExternalViews: p.hasExternalViews,
    activeViewId: p.activeViewId,
    activeView: p.activeView,
    columnKeys: viewConfig.columnKeys,
    columns: tableModel.columns,
    pageSize: viewConfig.pageSize,
    groupBy: viewConfig.groupBy,
    sandboxViews: p.sandboxViews,
    patchActiveView,
    setColumnKeys: viewConfig.setColumnKeys,
    setPageSize: viewConfig.setPageSize,
    setPage: dataActions.setPage,
    setWrapCells: viewConfig.setWrapCells,
    setTruncateCells: viewConfig.setTruncateCells,
    setShowRowNumbers: viewConfig.setShowRowNumbers,
    setMode: viewConfig.setMode,
    setGroupBy: viewConfig.setGroupBy,
    setGroupConfig: viewConfig.setGroupConfig,
    setShowTree: viewConfig.setShowTree,
    setFreezeTitle: viewConfig.setFreezeTitle,
    setFreezeUntil: viewConfig.setFreezeUntil,
    setSorts: viewConfig.setSorts,
    setSortField: viewConfig.setSortField,
    setSortDir: viewConfig.setSortDir,
    setFilterTree: viewConfig.setFilterTree,
    setFilters: viewConfig.setFilters,
    setQuery: setters.setQuery,
    setItems: dataActions.setItems,
    setTotal: dataActions.setTotal,
    setGroupBuckets: dataActions.setGroupBuckets,
    setTreeKidsByParent: setters.setTreeKidsByParent,
    setDlg: bulkUi.setDlg,
  }
}

export function buildDetailCtrlNonRef<OriginNav = unknown>(
  p: {
    collectionPath: string
    dataPath: string
    title: string
    tables: CollectionInfo[]
    chrome: CollectionChrome | undefined
    isDataOverview: boolean
    crumbFromData: boolean
    nested: boolean
    sheet: boolean
    inspectorPaneId: string | undefined
    routeRecordId: string | null
    routeViewId: string | undefined
    activeViewId: string | null
    activeView: SavedView | undefined
    views: SavedView[]
    items: DbRecord[]
    total: number
    page: number
    queryFilters: ReturnType<typeof encodeListFilter>
    routeViewReady: boolean
    hasStaticSource: boolean
    onOpenTable: BrowserNavCallbacks['onOpenTable']
    onOpenRecord: BrowserNavCallbacks['onOpenRecord']
    onCloseRecord: BrowserNavCallbacks['onCloseRecord']
    onCrumbTarget: BrowserNavCallbacks['onCrumbTarget']
  },
  viewConfig: ViewConfigBag,
  shellChrome: ShellChromeBag,
  tableModel: TableModelBag,
  detailState: DetailStateBag<OriginNav>,
  detailLoader: DetailLoaderBag,
  dataActions: DataActionsBag,
  setters: Pick<
    ControllerSettersBag,
    'setDetailDoc' | 'setDetailYjsSnapshot' | 'setDetailConflict' | 'setCellPop'
  >,
) {
  return {
    collectionPath: p.collectionPath,
    dataPath: p.dataPath,
    title: p.title,
    tables: p.tables,
    chrome: p.chrome,
    schema: tableModel.schema,
    bodyKey: tableModel.bodyKey,
    isDataOverview: p.isDataOverview,
    crumbFromData: p.crumbFromData,
    nested: p.nested,
    sheet: p.sheet,
    localData: shellChrome.localData,
    inspectorPaneId: p.inspectorPaneId,
    routeRecordId: p.routeRecordId,
    routeViewId: p.routeViewId,
    routeViewReady: p.routeViewReady,
    hasStaticSource: p.hasStaticSource,
    activeViewId: p.activeViewId,
    activeView: p.activeView,
    views: p.views,
    items: p.items,
    total: p.total,
    page: p.page,
    pageSize: viewConfig.pageSize,
    fetchQuery: viewConfig.fetchQuery,
    sortField: viewConfig.sortField,
    sortDir: viewConfig.sortDir,
    sorts: viewConfig.sorts,
    queryFilters: p.queryFilters,
    listColumns: tableModel.listColumns,
    openDetailId: detailState.openDetailId,
    detailRow: detailState.detailRow,
    originNav: detailState.originNav,
    detailBody: detailState.detailBody,
    bumpContentGen: detailLoader.bumpContentGen,
    sourceRecordPath: detailLoader.sourceRecordPath,
    applyPendingDetailPatches: detailLoader.applyPendingDetailPatches,
    pullDetailBody: detailLoader.pullDetailBody,
    setOpenDetailId: detailState.setOpenDetailId,
    setDetailRow: detailState.setDetailRow,
    setOriginNav: detailState.setOriginNav,
    setDetailBody: detailState.setDetailBody,
    setDetailDoc: setters.setDetailDoc,
    setDetailYjsSnapshot: setters.setDetailYjsSnapshot,
    setDetailConflict: setters.setDetailConflict,
    setDetailBodyStatus: detailState.setDetailBodyStatus,
    setDetailBodyError: detailState.setDetailBodyError,
    setDraft: detailState.setDraft,
    setError: dataActions.setError,
    setPage: dataActions.setPage,
    setCellPop: setters.setCellPop,
    onOpenTable: p.onOpenTable,
    onOpenRecord: p.onOpenRecord,
    onCloseRecord: p.onCloseRecord,
    onCrumbTarget: p.onCrumbTarget,
  }
}

export function buildMutationsNonRef<OriginNav = unknown>(
  p: {
    collectionPath: string
    dataPath: string
    title: string
    embed: boolean
    items: DbRecord[]
    activeViewId: string | null
    routeViewId: string | undefined
    catalogLocks: Record<string, string>
    tableEditHistory: TableEditHistory
    reload: (opts?: { force?: boolean; silent?: boolean }) => Promise<boolean>
    onCloseRecord: BrowserNavCallbacks['onCloseRecord']
    caps: ReturnType<typeof deriveBrowserCapabilities>
  },
  viewConfig: ViewConfigBag,
  shellChrome: ShellChromeBag,
  tableModel: TableModelBag,
  detailCtrl: DetailCtrlBag,
  detailState: DetailStateBag<OriginNav>,
  detailLoader: DetailLoaderBag,
  viewActions: ViewActionsBag,
  bulkUi: BulkUiBag,
  dataActions: DataActionsBag,
  setters: Pick<
    ControllerSettersBag,
    | 'setDetailDoc'
    | 'setDetailConflict'
    | 'setGroupPages'
    | 'setCollapsedGroups'
    | 'setCollapsed'
    | 'setTreeKidsByParent'
    | 'setActingKey'
    | 'setCreatingGroup'
  >,
) {
  return {
    collectionPath: p.collectionPath,
    dataPath: p.dataPath,
    title: p.title,
    embed: p.embed,
    isDataOverview: p.caps.isDataOverview,
    canCreate: p.caps.canCreate,
    schema: tableModel.schema,
    bodyKey: tableModel.bodyKey,
    items: p.items,
    setItems: dataActions.setItems,
    setTotal: dataActions.setTotal,
    detailId: detailCtrl.detailId,
    setDetailRow: detailState.setDetailRow,
    setDetailBody: detailState.setDetailBody,
    setDetailDoc: setters.setDetailDoc,
    setDetailConflict: setters.setDetailConflict,
    setDetailBodyStatus: detailState.setDetailBodyStatus,
    setDetailBodyError: detailState.setDetailBodyError,
    activeViewId: p.activeViewId,
    routeViewId: p.routeViewId,
    groupBy: viewConfig.groupBy,
    grouped: tableModel.grouped,
    setGroupBuckets: dataActions.setGroupBuckets,
    setGroupPages: setters.setGroupPages,
    setCollapsedGroups: setters.setCollapsedGroups,
    setCollapsed: setters.setCollapsed,
    setTreeKidsByParent: setters.setTreeKidsByParent,
    catalogLocks: p.catalogLocks,
    filterTree: viewConfig.filterTree,
    tagCatalog: shellChrome.tagCatalog,
    createScope: shellChrome.createScope,
    createTypeTable: p.caps.createTypeTable,
    overviewCreateTables: p.caps.overviewCreateTables,
    pickedIds: bulkUi.pickedIds,
    setPickedIds: bulkUi.setPickedIds,
    setActing: detailState.setActing,
    setActingKey: setters.setActingKey,
    flashNotice: shellChrome.flashNotice,
    setCreatingGroup: setters.setCreatingGroup,
    tableEditHistory: p.tableEditHistory,
    setDlg: bulkUi.setDlg,
    setError: dataActions.setError,
    sourceRecordPath: detailLoader.sourceRecordPath,
    sourceDeleteTarget: detailLoader.sourceDeleteTarget,
    applyPendingDetailPatches: detailLoader.applyPendingDetailPatches,
    mapListedRecords: viewActions.mapListedRecords,
    dropListedRecords: viewActions.dropListedRecords,
    announceListChange: viewActions.announceListChange,
    reload: p.reload,
    loadTreeKids: tableModel.loadTreeKids,
    onCloseRecord: p.onCloseRecord,
  }
}

export function buildTableNavNonRef(
  p: {
    sheet: boolean
    embed: boolean
    collectionPath: string
    title: string
    activeViewId: string | null
    items: DbRecord[]
    cellPop: (TableCellCursor & { seed?: string }) | null
    collapsed: Record<string, boolean>
    openOnRowClick: boolean
    tableEditHistory: TableEditHistory
    caps: ReturnType<typeof deriveBrowserCapabilities>
    helpers: ReturnType<typeof makeBrowserRecordHelpers>
    openRow: TableNavCallbacks['openRow']
    cellFieldWritable: TableNavCallbacks['cellFieldWritable']
    markCellOn: TableNavCallbacks['markCellOn']
    jumpTag: TableNavCallbacks['jumpTag']
  },
  shellChrome: ShellChromeBag,
  tableModel: TableModelBag,
  detailCtrl: DetailCtrlBag,
  bulkUi: BulkUiBag,
  mutations: MutationsBag,
  cellSelection: CellSelectionBag,
  dataActions: DataActionsBag,
  setters: Pick<ControllerSettersBag, 'setCellPop' | 'setCellPickEpoch' | 'setCollapsed'>,
) {
  return {
    sheet: p.sheet,
    embed: p.embed,
    collectionPath: p.collectionPath,
    collectionLabel: p.title,
    activeViewId: p.activeViewId,
    detailId: detailCtrl.detailId,
    schema: tableModel.schema,
    columns: tableModel.columns,
    items: p.items,
    tablePaintNodes: tableModel.tablePaintNodes,
    cellPop: p.cellPop,
    setCellPop: setters.setCellPop,
    setCellPickEpoch: setters.setCellPickEpoch,
    pickedIds: bulkUi.pickedIds,
    setPickedIds: bulkUi.setPickedIds,
    canCreate: p.caps.canCreate,
    treeOn: tableModel.treeOn,
    collapsed: p.collapsed,
    setCollapsed: setters.setCollapsed,
    recordKind: p.caps.recordKind,
    tableEditHistory: p.tableEditHistory,
    setError: dataActions.setError,
    cellFieldWritable: p.cellFieldWritable,
    markCellOn: p.markCellOn,
    applyCellRange: cellSelection.applyCellRange,
    tableCellFromPoint: cellSelection.tableCellFromPoint,
    claimThisTableCell: cellSelection.claimThisTableCell,
    jumpTag: p.jumpTag,
    cellValueText: p.helpers.cellValueText,
    recordPathOf: p.helpers.recordPathOf,
    labelOf: p.helpers.labelOf,
    openRow: p.openRow,
    openRowSplit: detailCtrl.openRowSplit,
    openOnRowClick: p.openOnRowClick,
    createRecord: mutations.createRecord,
    captureTableFoldSnapshot: tableModel.captureTableFoldSnapshot,
    loadTreeKids: tableModel.loadTreeKids,
    writeCellValue: mutations.writeCellValue,
    writeBatchCellValues: mutations.writeBatchCellValues,
    flashNotice: shellChrome.flashNotice,
  }
}

export function assembleControllerState<
  TOriginNav = unknown,
  TBags extends ControllerBags = ControllerBags,
>(
  core: {
    nested: boolean
    dataPath: string
    hasExternalViews: boolean
    views: SavedView[]
    activeViewId: string | null
    activeView: SavedView | undefined
    viewsSaveError: string
    setViewsSaveError: (next: string) => void
    extraViews: CollectionViewType[]
    extraRows: CollectionRowViewType[]
    customView: CollectionViewType | undefined
    rowView: CollectionRowViewType | undefined
    viewerAccountId: string | null | undefined
    pageWidth: PageWidth
    pagePrefs: PagePrefs
    searchExpanded: boolean
    bindToolbar: (node: HTMLDivElement | null) => void
    query: string
    items: DbRecord[]
    total: number
    error: string
    page: number
    setPage: DataActionsBag['setPage']
    setGroupPages: ControllerSettersBag['setGroupPages']
    collapsed: Record<string, boolean>
    setCollapsed: ControllerSettersBag['setCollapsed']
    collapsedGroups: Record<string, boolean>
    setCollapsedGroups: ControllerSettersBag['setCollapsedGroups']
    creatingGroup: string | null
    colHeaderMenu: ColumnHeaderMenuTarget | null
    setColHeaderMenu: ControllerSettersBag['setColHeaderMenu']
    resizingCol: string | null
    cellPop: (TableCellCursor & { seed?: string }) | null
    setCellPop: ControllerSettersBag['setCellPop']
    cellAnchorEl: HTMLElement | null
    detailDoc: EditorDoc | null
    detailYjsSnapshot: string | null
    detailConflict: EditorContentConflictState | null
    actingKey: { rowId: string; actionId: string } | null
    tableIcons: ReturnType<typeof buildTableIconLookup>
    openRow: (row: DbRecord) => void
    reload: (opts?: { force?: boolean; silent?: boolean }) => Promise<boolean>
    refreshOpenDetail: () => void
  },
  locksMeta: ReturnType<typeof deriveCatalogLocksMeta>,
  caps: ReturnType<typeof deriveBrowserCapabilities>,
  helpers: ReturnType<typeof makeBrowserRecordHelpers>,
  detailState: DetailStateBag<TOriginNav>,
  bags: TBags,
) {
  return {
    nested: core.nested,
    dataPath: core.dataPath,
    hasExternalViews: core.hasExternalViews,
    isDataOverview: caps.isDataOverview,
    overviewCreateTables: caps.overviewCreateTables,
    canCreate: caps.canCreate,
    canAskNewPlugin: caps.canAskNewPlugin,
    createTypeTable: caps.createTypeTable,
    canDelete: caps.canDelete,
    inTrash: caps.inTrash,
    canBulkDelete: caps.canBulkDelete,
    canTag: caps.canTag,
    catalogLocks: locksMeta.catalogLocks,
    lockedSource: locksMeta.lockedSource,
    lockedKind: locksMeta.lockedKind,
    lockedKindLabel: locksMeta.lockedKindLabel,
    sheetPack: locksMeta.sheetPack,
    filterActive: caps.filterActive,
    domainViews: core.views,
    views: core.views,
    activeViewId: core.activeViewId,
    activeView: core.activeView,
    viewsSaveError: core.viewsSaveError,
    setViewsSaveError: core.setViewsSaveError,
    extraViews: core.extraViews,
    extraRows: core.extraRows,
    customView: core.customView,
    rowView: core.rowView,
    sandboxViews: caps.sandboxViews,
    activeSandboxView: caps.activeSandboxView,
    sortCustom: caps.sortCustom,
    queryFields: caps.queryFields,
    viewerAccountId: core.viewerAccountId,
    pageWidth: core.pageWidth,
    pagePrefs: core.pagePrefs,
    searchExpanded: core.searchExpanded,
    bindToolbar: core.bindToolbar,
    query: core.query,
    items: core.items,
    total: core.total,
    error: core.error,
    page: core.page,
    setPage: core.setPage,
    setGroupPages: core.setGroupPages,
    collapsed: core.collapsed,
    setCollapsed: core.setCollapsed,
    collapsedGroups: core.collapsedGroups,
    setCollapsedGroups: core.setCollapsedGroups,
    creatingGroup: core.creatingGroup,
    colHeaderMenu: core.colHeaderMenu,
    setColHeaderMenu: core.setColHeaderMenu,
    resizingCol: core.resizingCol,
    cellPop: core.cellPop,
    setCellPop: core.setCellPop,
    cellAnchorEl: core.cellAnchorEl,
    openDetailId: detailState.openDetailId,
    setOpenDetailId: detailState.setOpenDetailId,
    detailRow: detailState.detailRow,
    setDetailRow: detailState.setDetailRow,
    detailBody: detailState.detailBody,
    detailDoc: core.detailDoc,
    detailYjsSnapshot: core.detailYjsSnapshot,
    detailConflict: core.detailConflict,
    detailBodyStatus: detailState.detailBodyStatus,
    detailBodyError: detailState.detailBodyError,
    draft: detailState.draft,
    setDraft: detailState.setDraft,
    acting: detailState.acting,
    actingKey: core.actingKey,
    currentTable: caps.currentTable,
    recordKind: caps.recordKind,
    tableIcons: core.tableIcons,
    labelOf: helpers.labelOf,
    recordPick: helpers.recordPick,
    cellValueText: helpers.cellValueText,
    cellPickOf: helpers.cellPickOf,
    openRow: core.openRow,
    reload: core.reload,
    refreshOpenDetail: core.refreshOpenDetail,
    ...bags,
  }
}
