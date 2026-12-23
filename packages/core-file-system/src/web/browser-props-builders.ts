import type { ComponentProps, ReactElement, ReactNode } from 'react'
import type { CollectionInfo, DbRecord, FieldSpec } from '@biu/type-file-system'
import { normalizeAuthzRole } from '../shared/authz-labels.ts'
import {
  buildColumnHeaderOverlayProps,
  buildListChromeLock,
  buildListHeaderLock,
} from './browser-chrome-locks.ts'
import type { BrowserHeader } from './browser-header.tsx'
import type { BrowserOverlays } from './browser-overlays.tsx'
import type { BrowserRecordStage } from './browser-record-stage.tsx'
import type { createBrowserTablePaint } from './browser-table-paint.tsx'
import type { BrowserListChrome } from './browser-toolbar.tsx'
import type { ColumnViewConfig } from './column-sandbox-model.ts'
import type { ColumnSummaryOp } from './column-summary.ts'
import type { DataSidebarLive } from './data-sidebar-host.ts'
import { PAGES_COLLECTION_PATH } from './database-path.ts'
import { cellFieldWritable } from './use-browser-cell-selection.ts'
import type { BrowserControllerState, CollectionBrowserProps } from './use-browser-controller.ts'
import { recordMatchesExternalView } from './view-detail-template.tsx'

const EMPTY_TABLES: CollectionInfo[] = []

type RefKeys<T> = Extract<
  {
    [K in keyof T]-?: K extends `${string}Ref` ? K : never
  }[keyof T],
  keyof T
>

export type BrowserPaintRenderers = {
  renderCell: (row: DbRecord, key: string, field: FieldSpec, surface?: 'table' | 'detail') => ReactNode
  renderRecordActions: (row: DbRecord) => ReactNode
  onOpenRowActions?: (row: DbRecord, anchor: HTMLElement) => void
  renderVisibleColumnsFlyout: () => ReactElement
}

export function buildTablePaintNonRefOpts(
  props: CollectionBrowserProps,
  s: BrowserControllerState,
  renderers: Pick<BrowserPaintRenderers, 'renderCell' | 'renderRecordActions' | 'onOpenRowActions'>,
) {
  const { collectionPath, chrome, routeViewId, sheet = false, embed = false } = props
  return {
    collectionPath,
    activeViewId: s.activeViewId,
    routeViewId,
    detailId: s.detailCtrl.detailId,
    mode: s.viewConfig.mode,
    sheet,
    embed,
    schema: s.tableModel.schema,
    columns: s.tableModel.tableColumns,
    columnsByKey: s.tableModel.columnsByKey,
    chrome,
    currentTable: s.currentTable,
    tableIcons: s.tableIcons,
    groupBy: s.viewConfig.groupBy,
    collapsedGroups: s.collapsedGroups,
    setCollapsedGroups: s.setCollapsedGroups,
    collapsed: s.collapsed,
    setCollapsed: s.setCollapsed,
    treeOn: s.tableModel.treeOn,
    canCreate: s.canCreate,
    creatingGroup: s.creatingGroup,
    pinOffsets: s.tableModel.pinOffsets,
    queryFields: s.queryFields,
    resizingCol: s.resizingCol,
    columnSummaries: s.viewConfig.columnSummaries,
    columnViews: s.viewConfig.columnViews,
    openColMenuKey: s.colHeaderMenu?.col.key ?? null,
    onOpenColMenu: (target: NonNullable<BrowserControllerState['colHeaderMenu']>) => {
      s.setColHeaderMenu((prev: BrowserControllerState['colHeaderMenu']) =>
        prev && prev.col.key === target.col.key && prev.mode === target.mode ? null : target,
      )
    },
    onReorderColumns: s.viewActions.setVisibleColumns,
    pageSize: s.viewConfig.pageSize,
    error: s.error,
    setGroupPages: s.setGroupPages,
    captureTableFoldSnapshot: s.tableModel.captureTableFoldSnapshot,
    groupCreateSeed: s.mutations.groupCreateSeed,
    createInGroup: s.mutations.createInGroup,
    startColResize: s.tableModel.startColResize,
    renderCell: renderers.renderCell,
    cellValueText: s.cellValueText,
    cellPickOf: s.cellPickOf,
    cellFieldWritable,
    recordPick: s.recordPick,
    renderRecordActions: renderers.renderRecordActions,
    onOpenRowActions: renderers.onOpenRowActions,
    openRow: s.openRow,
    openRowSplit: s.detailCtrl.openRowSplit,
    writePatch: s.mutations.writePatch,
    writeCellValue: s.mutations.writeCellValue,
    items: s.items,
    findPaintedRow: s.tableNav.findPaintedRow,
    loadTreeKids: s.tableModel.loadTreeKids,
  }
}

export function buildTableBindingsNonRefOpts(
  props: CollectionBrowserProps,
  s: BrowserControllerState,
  paint: ReturnType<typeof createBrowserTablePaint>,
) {
  const { collectionPath, sheet = false, embed = false } = props
  return {
    sheet,
    embed,
    nested: s.nested,
    mode: s.viewConfig.mode,
    collectionPath,
    dataPath: s.dataPath,
    activeViewId: s.activeViewId,
    detailId: s.detailCtrl.detailId,
    schema: s.tableModel.schema,
    columns: s.tableModel.columns,
    tableColumns: s.tableModel.tableColumns,
    columnWidths: s.viewConfig.columnWidths,
    columnPinCount: s.tableModel.columnPinCount,
    columnViews: s.viewConfig.columnViews,
    pinOffsets: s.tableModel.pinOffsets,
    wrapCells: s.viewConfig.wrapCells,
    truncateCells: s.viewConfig.truncateCells,
    freezeTitle: s.viewConfig.freezeTitle,
    tablePaintNodes: s.tableModel.tablePaintNodes,
    tableResetKey: s.tableModel.tableResetKey,
    error: s.error,
    crumbs: s.detailCtrl.crumbs,
    compositeCellKeys: s.tableModel.compositeCellKeys,
    pathSwitchTransition: s.lifecycle.pathSwitchTransition,
    tableNavRowIds: s.tableNav.tableNavRowIds,
    findPaintedCellTd: s.tableNav.findPaintedCellTd,
    paintCellRangeClasses: s.cellSelection.paintCellRangeClasses,
    clearTableCellPick: s.cellSelection.clearTableCellPick,
    claimThisTableCell: s.cellSelection.claimThisTableCell,
    tablePaneOwnsFocus: s.tableNav.tablePaneOwnsFocus,
    rememberThisPaneRest: s.tableNav.rememberThisPaneRest,
    landPaneSurface: s.tableNav.landPaneSurface,
    landFirstTableCell: s.tableNav.landFirstTableCell,
    landCreatedTitleCell: s.tableNav.landCreatedTitleCell,
    onTableKeyDown: s.tableNav.onTableKeyDown,
    onTablePaste: s.tableNav.onTablePaste,
    onTablePointerDown: s.tableNav.onTablePointerDown,
    onTablePointerMove: s.tableNav.onTablePointerMove,
    onTableClick: s.tableNav.onTableClick,
    onTableContextMenu: s.tableNav.onTableContextMenu,
    paintHeadTh: paint.paintHeadTh,
    renderPaintNode: paint.renderPaintNode,
    renderPaintCell: paint.renderPaintCell,
    renderPaintRow: paint.renderPaintRow,
    describeNativeCell: paint.describeNativeCell,
    renderPortalCellContent: paint.renderPortalCellContent,
    recordPick: s.recordPick,
    onNativeBoolToggle: paint.onNativeBoolToggle,
    paintCheckHover: s.rowReorder.paintCheckHover,
    pickCrumbTarget: s.detailCtrl.pickCrumbTarget,
  }
}

export function buildLockedListChromeNonRefProps(
  props: CollectionBrowserProps,
  s: BrowserControllerState,
  renderVisibleColumnsFlyout: () => ReactElement,
): Omit<ComponentProps<typeof BrowserListChrome>, RefKeys<ComponentProps<typeof BrowserListChrome>>> & {
  lock: string
} {
  const { collectionPath, title, sheet = false } = props
  const lock = buildListChromeLock({
    sheet,
    searchExpanded: s.searchExpanded,
    query: s.query,
    viewMenuOpen: s.popovers.viewMenuOpen,
    modeMenuOpen: s.popovers.modeMenuOpen,
    sortMenuOpen: s.popovers.sortMenuOpen,
    filterOpen: s.popovers.filterOpen,
    groupOpen: s.popovers.groupOpen,
    columnMenuOpen: s.popovers.columnMenuOpen,
    configOpen: s.popovers.configOpen,
    createScopeOpen: s.popovers.createScopeOpen,
    createScope: s.shellChrome.createScope,
    createTypeOpen: s.popovers.createTypeOpen,
    createTypePath: s.shellChrome.createTypePath,
    isDataOverview: s.isDataOverview,
    overviewCreateTables: s.overviewCreateTables,
    hasExternalViews: s.hasExternalViews,
    localData: s.shellChrome.localData,
    canCreate: s.canCreate,
    canAskNewPlugin: s.canAskNewPlugin,
    refreshing: s.lifecycle.refreshing,
    notice: s.bulkUi.notice,
    activeViewId: s.activeViewId,
    views: s.views,
    lockedSource: s.lockedSource,
    lockedKind: s.lockedKind,
    lockedKindLabel: s.lockedKindLabel,
    mode: s.viewConfig.mode,
    extraViews: s.extraViews,
    viewsSaveError: s.viewsSaveError,
    extraRows: s.extraRows,
    sandboxViews: s.sandboxViews,
    sortCustom: s.sortCustom,
    sorts: s.viewConfig.sorts,
    filterActive: s.filterActive,
    catalogLocks: s.catalogLocks,
    filterTree: s.viewConfig.filterTree,
    grouping: s.tableModel.grouping,
    groupBy: s.viewConfig.groupBy,
    groupConfig: s.viewConfig.groupConfig,
    panelGroups: s.tableModel.panelGroups,
    wrapCells: s.viewConfig.wrapCells,
    truncateCells: s.viewConfig.truncateCells,
    showRowNumbers: s.viewConfig.showRowNumbers,
    showTree: s.viewConfig.showTree,
    freezeTitle: s.viewConfig.freezeTitle,
    pageSize: s.viewConfig.pageSize,
    columns: s.tableModel.columns,
    allColumnKeys: s.tableModel.allColumnKeys,
    schema: s.tableModel.schema,
    tagCatalog: s.shellChrome.tagCatalog,
    viewBanner: s.shellChrome.viewBanner,
    viewEmoji: s.shellChrome.viewEmoji,
    activeView: s.activeView,
    title,
    pickedIds: s.bulkUi.pickedIds,
    bulkMenuOpen: s.popovers.bulkMenuOpen,
    bulkMenuBox: s.bulkUi.bulkMenuBox,
  })
  return {
    lock,
    sheet,
    collectionPath,
    title,
    activeViewId: s.activeViewId,
    activeView: s.activeView,
    views: s.domainViews,
    viewBanner: s.shellChrome.viewBanner,
    setViewBanner: s.shellChrome.setViewBanner,
    viewEmoji: s.shellChrome.viewEmoji || s.activeView?.emoji || '',
    setViewEmoji: s.shellChrome.setViewEmoji,
    commitViewName: s.viewCrud.commitViewName,
    bindToolbar: s.bindToolbar,
    viewMenuOpen: s.popovers.viewMenuOpen,
    setViewMenuOpen: s.popovers.setViewMenuOpen,
    toggleMenu: s.popovers.toggleMenu,
    selectView: s.lifecycle.selectView,
    copyView: s.viewCrud.copyView,
    deleteView: s.viewCrud.deleteView,
    toggleViewLock: s.viewCrud.toggleViewLock,
    persistViewOrder: s.viewCrud.persistViewOrder,
    addEmptyView: () => s.viewCrud.addEmptyView(),
    pickedIds: s.bulkUi.pickedIds,
    setPickedIds: s.bulkUi.setPickedIds,
    sendPickedRowsToChat: s.tableNav.sendPickedRowsToChat,
    canBulkDelete: s.canBulkDelete,
    inTrash: s.inTrash,
    items: s.items,
    setDlg: s.bulkUi.setDlg,
    bulkMenuOpen: s.popovers.bulkMenuOpen,
    setBulkMenuOpen: s.popovers.setBulkMenuOpen,
    bulkMenuBox: s.bulkUi.bulkMenuBox,
    canTag: s.canTag,
    setBulkTagIds: s.bulkUi.setBulkTagIds,
    exportPicked: s.mutations.exportPicked,
    lockedKind: s.lockedKind,
    lockedKindLabel: s.lockedKindLabel,
    searchExpanded: s.searchExpanded,
    viewsSaveError: s.viewsSaveError,
    setViewsSaveError: s.setViewsSaveError,
    query: s.query,
    setQuery: s.viewActions.changeQuery,
    setSearchOpen: s.bulkUi.setSearchOpen,
    modeMenuOpen: s.popovers.modeMenuOpen,
    setModeMenuOpen: s.popovers.setModeMenuOpen,
    mode: s.viewConfig.mode,
    setMode: s.viewConfig.setMode,
    extraViews: s.extraViews,
    extraRows: s.extraRows,
    sandboxViews: s.sandboxViews,
    onCreateSandboxView: s.viewActions.createSandboxView,
    patchActiveView: s.viewCrud.patchActiveView,
    sortMenuOpen: s.popovers.sortMenuOpen,
    setSortMenuOpen: s.popovers.setSortMenuOpen,
    sortCustom: s.sortCustom,
    sorts: s.viewConfig.sorts,
    sortFields: s.tableModel.sortFields,
    applySorts: s.viewActions.applySorts,
    filterOpen: s.popovers.filterOpen,
    setFilterOpen: s.popovers.setFilterOpen,
    filterActive: s.filterActive,
    filterTree: s.viewConfig.filterTree,
    filterFields: s.tableModel.filterFields,
    filterValueOptions: s.tableModel.filterValueOptions,
    applyFilterTree: s.viewActions.applyFilterTree,
    groupOpen: s.popovers.groupOpen,
    setGroupOpen: s.popovers.setGroupOpen,
    grouping: s.tableModel.grouping,
    activeGroup: s.tableModel.activeGroup,
    groupBy: s.viewConfig.groupBy,
    groupConfig: s.viewConfig.groupConfig,
    panelGroups: s.tableModel.panelGroups,
    groupFields: s.tableModel.groupFields,
    setGroupKey: s.viewActions.setGroupKey,
    setGroupSettings: s.viewActions.setGroupSettings,
    columnMenuOpen: s.popovers.columnMenuOpen,
    setColumnMenuOpen: s.popovers.setColumnMenuOpen,
    renderVisibleColumnsFlyout,
    configOpen: s.popovers.configOpen,
    setConfigOpen: s.popovers.setConfigOpen,
    schema: s.tableModel.schema,
    parentKey: s.tableModel.parentKey,
    wrapCells: s.viewConfig.wrapCells,
    setWrap: s.viewActions.setWrap,
    truncateCells: s.viewConfig.truncateCells,
    setTruncate: s.viewActions.setTruncate,
    showRowNumbers: s.viewConfig.showRowNumbers,
    setRowNumbers: s.viewActions.setRowNumbers,
    freezeTitle: s.viewConfig.freezeTitle,
    setFreezeTitleCol: s.viewActions.setFreezeTitleCol,
    showTree: s.viewConfig.showTree,
    setTree: s.viewActions.setTree,
    pageSize: s.viewConfig.pageSize,
    changePageSize: s.viewActions.changePageSize,
    refreshing: s.lifecycle.refreshing,
    refreshNow: s.lifecycle.refreshNow,
    notice: s.bulkUi.notice,
    canCreate: s.canCreate,
    canAskNewPlugin: s.canAskNewPlugin,
    createRecord: s.mutations.createRecord,
    onOpenImportedRecord: (col, recordId) => {
      if (col === '/pages') {
        props.onOpenRecord?.(recordId, s.activeViewId ?? undefined, '/pages')
      } else if (typeof window !== 'undefined') {
        window.history.pushState(null, '', `/agents/${encodeURIComponent(recordId)}`)
        window.dispatchEvent(new PopStateEvent('popstate'))
      }
    },
    isDataOverview: s.isDataOverview,
    createTypeOpen: s.popovers.createTypeOpen,
    setCreateTypeOpen: s.popovers.setCreateTypeOpen,
    createTypeTable: s.createTypeTable,
    createTypePath: s.shellChrome.createTypePath,
    setCreateTypePath: s.shellChrome.setCreateTypePath,
    overviewCreateTables: s.overviewCreateTables,
    createScopeOpen: s.popovers.createScopeOpen,
    setCreateScopeOpen: s.popovers.setCreateScopeOpen,
    createScope: s.shellChrome.createScope,
    setCreateScope: s.shellChrome.setCreateScope,
    localData: s.shellChrome.localData,
    hasExternalViews: s.hasExternalViews,
  }
}

export function buildLockedListHeaderNonRefProps(
  props: CollectionBrowserProps,
  s: BrowserControllerState,
): Omit<ComponentProps<typeof BrowserHeader>, RefKeys<ComponentProps<typeof BrowserHeader>>> & {
  lock: string
} {
  const { collectionPath, title, onCrumbTarget } = props
  const hideAccessRules = s.isDataOverview
  const lock = buildListHeaderLock({
    nested: s.nested,
    viewsOpen: s.shellChrome.viewsOpen,
    sidebarGone: s.shellChrome.sidebarGone,
    canCreate: s.canCreate,
    canAskNewPlugin: s.canAskNewPlugin,
    hideAccessRules,
    activeViewId: s.activeViewId,
    selectedId: s.detailCtrl.selected?.id,
    localData: s.shellChrome.localData,
    detailId: s.detailCtrl.detailId,
    detailRow: s.detailRow,
    layoutOpen: s.popovers.layoutOpen,
    inspectorOpen: s.shellChrome.inspectorOpen,
    collectionPath,
    title,
    viewerAccountId: s.viewerAccountId ?? undefined,
    activeView: s.activeView,
    crumbs: s.detailCtrl.crumbs,
    views: s.views,
  })
  return {
    lock,
    sidebarGone: s.shellChrome.sidebarGone,
    crumbs: s.detailCtrl.crumbs,
    canCreate: s.canCreate,
    collectionPath,
    views: s.domainViews,
    activeViewId: s.activeViewId,
    activeView: s.activeView,
    viewerAccountId: s.viewerAccountId ?? undefined,
    selected: s.detailCtrl.selected,
    detailId: s.detailCtrl.detailId,
    detailRow: s.detailRow,
    title,
    nested: s.nested,
    localData: s.shellChrome.localData,
    hideAccessRules,
    schema: s.tableModel.schema,
    filterFields: s.tableModel.filterFields,
    filterValueOptions: s.tableModel.filterValueOptions,
    layoutOpen: s.popovers.layoutOpen,
    inspectorOpen: s.shellChrome.inspectorOpen,
    pagePrefs: s.pagePrefs,
    onCreateRecord: () => void s.mutations.createRecord(),
    onAddEmptyView: () => s.viewCrud.addEmptyView(),
    onSelectView: s.lifecycle.selectView,
    onCrumbTarget,
    onToggleLayout: () => s.popovers.toggleMenu('layout'),
    onCloseLayout: () => s.popovers.setLayoutOpen(false),
  }
}

export function buildDataSidebarPublisherProps(
  props: CollectionBrowserProps,
  s: BrowserControllerState,
): DataSidebarLive {
  const {
    tables = EMPTY_TABLES,
    collectionPath,
    title,
    onOpenTable,
    onOpenRecord,
    expandedViewKey,
    onExpandedViewKeyChange,
  } = props
  return {
    tables,
    collectionPath,
    title,
    views: s.views,
    activeViewId: s.activeViewId,
    onOpenTable,
    onApplyView: (view) => {
      s.lifecycle.selectView(view)
      s.setOpenDetailId(null)
      s.setDetailRow(null)
      s.setCellPop(null)
    },
    onDeleteView: s.viewCrud.deleteView,
    onAddView: s.viewCrud.addEmptyView,
    onOpenRecord: (path, view, recordId, row) => {
      if (path === collectionPath) {
        s.lifecycle.applyView(view)
        s.setOpenDetailId(recordId)
        if (row) s.setDetailRow(row)
      }
      queueMicrotask(() => onOpenRecord?.(recordId, view.id, path))
    },
    expandedViewKey,
    onExpandedViewKeyChange,
    onCollapse: s.shellChrome.toggleViewsOpen,
  }
}

export function buildRecordStageNonRefProps(
  props: CollectionBrowserProps,
  s: BrowserControllerState,
  listChrome: ReactNode,
  held: ComponentProps<typeof BrowserRecordStage>['held'],
  renderers: BrowserPaintRenderers,
): Omit<ComponentProps<typeof BrowserRecordStage>, RefKeys<ComponentProps<typeof BrowserRecordStage>>> {
  const { collectionPath, title, chrome, staticSource, onOpenRecord, onCloseRecord, inspectorPaneId, routeRecordId, routeViewId, crumbFromData } = props
  const detachedRecord = Boolean(routeRecordId && !routeViewId) || Boolean(crumbFromData)
  const fullDetailLoaded = Boolean(s.detailRow && s.detailRow.id === s.detailCtrl.detailId)
  const externalViewEligible =
    !detachedRecord &&
    Boolean(s.activeView) &&
    (!fullDetailLoaded || recordMatchesExternalView(s.detailRow, s.activeView, s.tableModel.schema, s.shellChrome.tagCatalog))
  const detailPath = s.detailCtrl.selected
    ? s.isDataOverview && s.detailCtrl.selected.tablePath && s.detailCtrl.selected.sourceId
      ? `${String(s.detailCtrl.selected.tablePath)}/${String(s.detailCtrl.selected.sourceId)}`
      : collectionPath
        ? `${collectionPath}/${s.detailCtrl.selected.id}`
        : ''
    : ''
  const bodyKey = s.tableModel.bodyKey
  const collaborativeYjs = Boolean(
    bodyKey && s.tableModel.schema?.fields[bodyKey]?.type === 'file' && !staticSource && detailPath,
  )
  return {
    detailId: s.detailCtrl.detailId,
    detailAccessDenied: s.detailCtrl.detailAccessDenied,
    onCloseAccessDenied: () => {
      s.detailCtrl.setDetailAccessDenied(false)
      s.setOpenDetailId(null)
      s.setDetailRow(null)
      onCloseRecord?.()
    },
    selected: s.detailCtrl.selected,
    schema: s.tableModel.schema,
    listChrome,
    error: s.error,
    customView: s.customView,
    rowView: s.rowView,
    sandboxView: s.activeSandboxView,
    onPatchSandboxView: s.viewActions.patchSandboxView,
    canCreate: s.canCreate,
    onCreateRecord: s.mutations.createRecord,
    onOpenRowSplit: s.detailCtrl.openRowSplit,
    onReload: () => {
      void s.reload({ force: true })
    },
    dataPath: s.dataPath,
    items: s.items,
    columns: s.tableModel.tableColumns,
    columnWidths: s.viewConfig.columnWidths,
    columnPinCount: s.tableModel.columnPinCount,
    wrapCells: s.viewConfig.wrapCells,
    truncateCells: s.viewConfig.truncateCells,
    resizingCol: s.resizingCol,
    held,
    tablePaintNodes: s.tableModel.tablePaintNodes,
    pickMode: s.bulkUi.pickMode,
    tableResetKey: s.tableModel.tableResetKey,
    cellViewStamp: s.tableModel.columnViewsStamp,
    actionStamp: s.acting ? `1:${s.actingKey?.rowId ?? ''}:${s.actingKey?.actionId ?? ''}` : '',
    pickedCount: s.bulkUi.pickedIds.length,
    paintCheckHover: s.rowReorder.paintCheckHover,
    renderCheckHead: s.rowReorder.renderCheckHead,
    renderCheckRow: s.rowReorder.renderCheckRow,
    checkStore: s.rowReorder.checkStore,
    onVisibleRange: s.tableModel.onVisibleRange,
    retainedCell: s.cellPop ? { id: s.cellPop.id, key: s.cellPop.key, rowKey: s.cellPop.rowKey } : null,
    preserveMountedRows:
      s.tableModel.compositeCellKeys.size > 0 &&
      s.tableModel.columns.some((col) => s.tableModel.compositeCellKeys.has(col.key)),
    grouping: s.tableModel.grouping,
    total: s.total,
    page: s.page,
    pageSize: s.viewConfig.pageSize,
    setPage: s.setPage,
    changePageSize: s.viewActions.changePageSize,
    openRow: s.openRow,
    isDataOverview: s.isDataOverview,
    chrome,
    draft: s.draft,
    detailBody: s.detailBody,
    detailDoc: s.detailDoc,
    detailYjsSnapshot: s.detailYjsSnapshot,
    collaborativeYjs,
    detailConflict: s.detailConflict,
    onResolveConflict: s.mutations.resolveContentConflict,
    detailBodyStatus: s.detailBodyStatus,
    detailBodyError: s.detailBodyError,
    refreshOpenDetail: s.refreshOpenDetail,
    labelOf: s.labelOf,
    renderCell: renderers.renderCell,
    setDraft: s.setDraft,
    writeOne: s.mutations.writeOne,
    writePatch: s.mutations.writePatch,
    currentTable: s.currentTable,
    collectionPath,
    localData: s.shellChrome.localData,
    localKnown: s.shellChrome.localKnown,
    rowActionColumn: s.tableModel.rowActionColumn,
    renderRecordActions: renderers.renderRecordActions,
    nested: s.nested,
    activeViewId: externalViewEligible ? s.activeViewId : null,
    activeView: externalViewEligible ? s.activeView : undefined,
    patchActiveView: s.viewCrud.patchActiveView,
    detailRow: s.detailRow,
    title,
    canDelete: s.canDelete,
    onRequestDeleteRecord: (row) => s.bulkUi.setDlg({ kind: 'delete-record', row }),
    onOpenRecord,
    stepViewRecord: s.detailCtrl.stepViewRecord,
    canStepPrev: s.detailCtrl.canStepPrev,
    canStepNext: s.detailCtrl.canStepNext,
    recordKind: s.recordKind,
    inspectorPaneId,
    visibleColumns: s.viewConfig.columnKeys.length ? s.viewConfig.columnKeys : s.tableModel.schemaDefaultKeys,
    setVisibleColumns: s.viewActions.setVisibleColumns,
    renderVisibleColumnsFlyout: renderers.renderVisibleColumnsFlyout,
    onOpenHistory:
      s.detailCtrl.detailId && collectionPath === PAGES_COLLECTION_PATH
        ? () => s.shellChrome.setHistoryOpen(true)
        : undefined,
  }
}

export function buildOverlaysProps(
  props: CollectionBrowserProps,
  s: BrowserControllerState,
  colAccess: {
    getColumnSummaries: () => Record<string, ColumnSummaryOp>
    setColumnSummariesRef: (next: Record<string, ColumnSummaryOp>) => void
    getColumnViews: () => Record<string, ColumnViewConfig>
    setColumnViewsRef: (next: Record<string, ColumnViewConfig>) => void
  },
  cellPopNode: ReactNode,
): ComponentProps<typeof BrowserOverlays> {
  const { collectionPath, sheet = false } = props
  const colHeaderOverlayProps = buildColumnHeaderOverlayProps({
    colHeaderMenu: s.colHeaderMenu,
    colHeaderLabelField: s.tableModel.schema?.labelField ?? 'title',
    sortFields: s.tableModel.sortFields,
    filterFields: s.tableModel.filterFields,
    groupFields: s.tableModel.groupFields,
    sorts: s.viewConfig.sorts,
    filterTree: s.viewConfig.filterTree,
    groupBy: s.viewConfig.groupBy,
    effectiveFreezeUntil: s.tableModel.effectiveFreezeUntil,
    columnSummaries: s.viewConfig.columnSummaries,
    columnViews: s.viewConfig.columnViews,
    getColumnSummaries: colAccess.getColumnSummaries,
    setColumnSummariesRef: colAccess.setColumnSummariesRef,
    getColumnViews: colAccess.getColumnViews,
    setColumnViewsRef: colAccess.setColumnViewsRef,
    sheet,
    hasExternalViews: s.hasExternalViews,
    activeViewId: s.activeViewId,
    setColumnViews: s.viewConfig.setColumnViews,
    setColumnSummaries: s.viewConfig.setColumnSummaries,
    setFilterOpen: s.popovers.setFilterOpen,
    setColHeaderMenu: s.setColHeaderMenu,
    patchActiveView: s.viewCrud.patchActiveView,
    applyFilterTree: s.viewActions.applyFilterTree,
    applySorts: s.viewActions.applySorts,
    setGroupKey: s.viewActions.setGroupKey,
    setFreezeUntilCol: s.viewActions.setFreezeUntilCol,
    toggleColumn: s.viewActions.toggleColumn,
  })
  return {
    dlg: s.bulkUi.dlg,
    setDlg: s.bulkUi.setDlg,
    collectionPath,
    labelOf: s.labelOf,
    bulkFields: s.tableModel.bulkFields,
    bulkEditKey: s.bulkUi.bulkEditKey,
    setBulkEditKey: s.bulkUi.setBulkEditKey,
    bulkEditRaw: s.bulkUi.bulkEditRaw,
    setBulkEditRaw: s.bulkUi.setBulkEditRaw,
    bulkTagIds: s.bulkUi.bulkTagIds,
    setBulkTagIds: s.bulkUi.setBulkTagIds,
    onDeleteRecord: (row) => void s.mutations.executeDeleteRecord(row),
    onDeleteRecords: (ids) => void s.mutations.executeDeleteRecords(ids),
    onBulkEdit: (ids, key, raw) => void s.mutations.executeBulkEdit(ids, key, raw),
    onBulkTag: (ids, tags) => void s.mutations.executeBulkTag(ids, tags),
    onExecuteAction: (row, action) => void s.mutations.executeAction(row, action),
    colHeaderMenu: s.colHeaderMenu,
    activeViewId: s.activeViewId,
    activeViewName: s.activeView?.name,
    tagCatalog: s.shellChrome.tagCatalog,
    ...colHeaderOverlayProps,
    historyOpen: s.shellChrome.historyOpen,
    detailId: s.detailCtrl.detailId,
    historyPageTitle: String(s.detailRow?.title ?? s.detailCtrl.selected?.title ?? ''),
    historyReadOnly: normalizeAuthzRole(s.detailCtrl.selected?.shareRole) === 'viewer' && !s.shellChrome.localData,
    onCloseHistory: () => s.shellChrome.setHistoryOpen(false),
    onRestoredHistory: s.refreshOpenDetail,
    cellPopNode,
  }
}
