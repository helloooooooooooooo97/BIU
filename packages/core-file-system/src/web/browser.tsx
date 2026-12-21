import { lazy, memo, Suspense, type ComponentProps, useLayoutEffect, useRef, useState } from 'react'
import type { CollectionInfo, DbRecord, FieldSpec } from '@biu/type-file-system'
import { BrowserCellPopOverlay, renderBrowserCell } from './browser-cell-renderer.tsx'
import { BrowserHeader } from './browser-header.tsx'
import { BrowserOverlays } from './browser-overlays.tsx'
import {
  buildDataSidebarPublisherProps,
  buildLockedListChromeNonRefProps,
  buildLockedListHeaderNonRefProps,
  buildOverlaysProps,
  buildRecordStageNonRefProps,
  buildTableBindingsNonRefOpts,
  buildTablePaintNonRefOpts,
} from './browser-props-builders.ts'
import { BrowserRecordStage } from './browser-record-stage.tsx'
import { RecordActions, RowActionsPopover } from './browser-row-controls.tsx'
import { BrowserListChrome } from './browser-toolbar.tsx'
import { publishDataSidebar, releaseDataSidebar, type DataSidebarLive } from './data-sidebar-host.ts'
import { PLUGINS_COLLECTION_PATH, isShareableCollection } from './database-path.ts'
import { ensureFsdbStyle } from './fsdb-style.ts'
import { RecordViewersRail } from './record-viewers-rail.tsx'
import { useBrowserTablePaint } from './table-ref-helpers.ts'
import type { TableColumnSlice } from './table-window.ts'
import { jumpTag } from './tag-catalog.ts'
import { useBrowserController, type CollectionBrowserProps } from './use-browser-controller.ts'
import { useBrowserTableBindings } from './use-browser-table-bindings.ts'
import type { TableChromeBag, TablePaintBag } from './windowed-table.tsx'

export { WindowedTable } from './windowed-table.tsx'

const VisibleColumnsFlyout = lazy(() =>
  import('./column-order-menu.tsx').then((m) => ({ default: m.VisibleColumnsFlyout })),
)

function DataSidebarPublisher(props: DataSidebarLive) {
  useLayoutEffect(() => {
    publishDataSidebar(props)
  })
  useLayoutEffect(() => () => releaseDataSidebar(), [])
  return null
}

const LockedListChrome = memo(
  function LockedListChrome({ lock: _lock, ...props }: ComponentProps<typeof BrowserListChrome> & { lock: string }) {
    return <BrowserListChrome {...props} />
  },
  (prev, next) => prev.lock === next.lock,
)

const LockedListHeader = memo(
  function LockedListHeader({ lock: _lock, ...props }: ComponentProps<typeof BrowserHeader> & { lock: string }) {
    return <BrowserHeader {...props} />
  },
  (prev, next) => prev.lock === next.lock,
)

const EMPTY_TABLES: CollectionInfo[] = []
const EMPTY_COL_WINDOW: TableColumnSlice = { pin: 0, start: 0, end: 0, padLeft: 0, padRight: 0 }

export const CollectionBrowser = memo(function CollectionBrowser(props: CollectionBrowserProps) {
  const {
    collectionPath,
    chrome,
    tables = EMPTY_TABLES,
    onOpenTable,
    embed = false,
    sheet = false,
    openOnRowClick = false,
  } = props

  ensureFsdbStyle()

  const pageRef = useRef<HTMLDivElement>(null)
  const tableRef = useRef<HTMLTableElement>(null)
  const tableWrapRef = useRef<HTMLDivElement>(null)
  const tableStageRef = useRef<HTMLDivElement>(null)
  const checkStackRef = useRef<HTMLDivElement>(null)
  const checkHoverRef = useRef<string | 'head' | null>(null)
  const colWindowRef = useRef<TableColumnSlice>(EMPTY_COL_WINDOW)
  const tablePaintRef = useRef<TablePaintBag>({ colSpan: 1, error: '', renderNode: () => null })
  const tableChromeRef = useRef<TableChromeBag>({
    paintHeadTh: () => null,
    onPointerDown: undefined,
    onPointerMove: undefined,
    onClick: () => undefined,
    onKeyDown: undefined,
    onMouseOver: undefined,
  })
  const crumbRef = useRef<HTMLElement>(null)
  const viewRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const toolbarRightRef = useRef<HTMLDivElement>(null)
  const modeRef = useRef<HTMLDivElement>(null)
  const sortRef = useRef<HTMLDivElement>(null)
  const columnRef = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLDivElement>(null)
  const bulkRef = useRef<HTMLDivElement>(null)
  const bulkMenuRef = useRef<HTMLDivElement>(null)
  const configRef = useRef<HTMLDivElement>(null)
  const groupRef = useRef<HTMLDivElement>(null)
  const layoutRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)

  const ctrl = useBrowserController(props, {
    pageRef,
    tableRef,
    tableWrapRef,
    tableStageRef,
    checkStackRef,
    checkHoverRef,
    colWindowRef,
    tablePaintRef,
    tableChromeRef,
    crumbRef,
    viewRef,
    toolbarRef,
    toolbarRightRef,
    modeRef,
    sortRef,
    columnRef,
    filterRef,
    bulkRef,
    bulkMenuRef,
    configRef,
    groupRef,
    layoutRef,
    searchRef,
    searchInputRef,
  })
  const s = ctrl.state

  function renderCell(row: DbRecord, key: string, field: FieldSpec, surface: 'table' | 'detail' = 'detail') {
    return renderBrowserCell(
      {
        collectionPath,
        currentTable: s.currentTable,
        localData: s.shellChrome.localData,
        localKnown: s.shellChrome.localKnown,
        schema: s.tableModel.schema,
        items: s.items,
        tables,
        chrome,
        onOpenTable,
        jumpTag,
        runAction: s.viewActions.runAction,
        writeCellValue: s.mutations.writeCellValue,
        writePatch: s.mutations.writePatch,
      },
      row,
      key,
      field,
      surface,
    )
  }

  function renderVisibleColumnsFlyout() {
    return (
      <Suspense fallback={null}>
        <VisibleColumnsFlyout
          columns={s.tableModel.columns}
          allColumns={s.tableModel.allColumns}
          labelField={s.tableModel.schema?.labelField}
          tagCatalog={s.sheetPack ? [s.sheetPack] : s.shellChrome.tagCatalog}
          onToggle={s.viewActions.toggleColumn}
          onToggleMany={s.viewActions.toggleManyColumns}
          onReorder={s.viewActions.setVisibleColumns}
        />
      </Suspense>
    )
  }

  function renderRecordActions(row: DbRecord) {
    const paintSchema = ctrl.getHeldSchema() ?? s.tableModel.schema
    return (
      <RecordActions
        row={row}
        paintSchema={paintSchema}
        chrome={chrome}
        useChrome={paintSchema === s.tableModel.schema}
        busy={s.acting}
        busyActionId={s.actingKey && s.actingKey.rowId === String(row.id) ? s.actingKey.actionId : null}
        nested={s.nested}
        labelOf={s.labelOf}
        share={
          isShareableCollection(collectionPath, paintSchema)
            ? { collectionPath, localOnly: s.shellChrome.localData }
            : null
        }
        onRunAction={(target, action) => {
          void s.viewActions.runAction(target, action)
        }}
      />
    )
  }

  function renderCellPop() {
    return (
      <BrowserCellPopOverlay
        cellPop={s.cellPop}
        schema={s.tableModel.schema}
        columns={s.tableModel.columns}
        items={s.items}
        collectionPath={collectionPath}
        anchor={s.cellAnchorEl}
        findPaintedRow={s.tableNav.findPaintedRow}
        onClose={() => s.setCellPop(null)}
        onSubmit={(row, key, field, next) => s.tableNav.submitCellPopValue(row, key, field, next)}
      />
    )
  }

  const [rowActionsMenu, setRowActionsMenu] = useState<{ row: DbRecord; anchor: HTMLElement } | null>(null)
  const handleOpenRowActions = (row: DbRecord, anchor: HTMLElement) => {
    setRowActionsMenu((prev) => (prev && prev.row.id === row.id ? null : { row, anchor }))
  }

  const paintNonRef = buildTablePaintNonRefOpts(props, s, {
    renderCell,
    renderRecordActions,
    onOpenRowActions: handleOpenRowActions,
  })
  const paint = useBrowserTablePaint({
    ...paintNonRef,
    tableHoldRef: ctrl.tableHoldRef,
    cellPickRef: ctrl.cellPickRef,
    cellRangeSetRef: ctrl.cellRangeSetRef,
    colWindowRef,
    tablePaintRef,
    listReadySent: ctrl.listReadySent,
  })

  const bindingsNonRef = buildTableBindingsNonRefOpts(props, s, paint)
  const { held } = useBrowserTableBindings({
    ...bindingsNonRef,
    pageRef,
    tableRef,
    tableHoldRef: ctrl.tableHoldRef,
    tablePaintSnapshotRef: ctrl.tablePaintSnapshotRef,
    pendingPathQueryRef: ctrl.pendingPathQueryRef,
    tablePaintRef,
    tableChromeRef,
    cellPickRef: ctrl.cellPickRef,
    selectionModelRef: ctrl.selectionModelRef,
    tableDragScrollStopRef: ctrl.tableDragScrollStopRef,
    tableAutoLandedRef: ctrl.tableAutoLandedRef,
    tagCatalogRef: ctrl.tagCatalogRef,
    landCreatedTitleCellRef: ctrl.landCreatedTitleCellRef,
  })

  const listChrome = s.detailCtrl.detailId ? null : (
    <LockedListChrome
      {...buildLockedListChromeNonRefProps(props, s, renderVisibleColumnsFlyout)}
      viewRef={viewRef}
      bulkRef={bulkRef}
      bulkMenuRef={bulkMenuRef}
      toolbarRightRef={toolbarRightRef}
      searchRef={searchRef}
      searchInputRef={searchInputRef}
      modeRef={modeRef}
      sortRef={sortRef}
      filterRef={filterRef}
      groupRef={groupRef}
      columnRef={columnRef}
      configRef={configRef}
    />
  )

  const listHeader = s.nested ? null : (
    <LockedListHeader
      {...buildLockedListHeaderNonRefProps(props, s)}
      layoutRef={layoutRef}
      crumbRef={crumbRef}
    />
  )

  const stageProps = buildRecordStageNonRefProps(props, s, listChrome, held, {
    renderCell,
    renderRecordActions,
    renderVisibleColumnsFlyout,
  })
  const overlaysProps = buildOverlaysProps(
    props,
    s,
    {
      getColumnSummaries: ctrl.getColumnSummaries,
      setColumnSummariesRef: ctrl.setColumnSummariesRef,
      getColumnViews: ctrl.getColumnViews,
      setColumnViewsRef: ctrl.setColumnViewsRef,
    },
    renderCellPop(),
  )

  return (
    <div
      ref={pageRef}
      className={`fsdb-page tasks-root${s.nested ? ' inspector-database-page' : ''}${sheet ? ' is-sheet' : ''}${openOnRowClick ? ' is-row-openable' : ''}${!sheet && s.pageWidth === 'full' ? ' is-full-width' : ''}${collectionPath === PLUGINS_COLLECTION_PATH ? ' is-plugins' : ''}`}
      data-testid={embed ? 'inspector-database' : sheet ? 'fsdb-collect-sheet' : undefined}
    >
      {!s.nested ? <DataSidebarPublisher {...buildDataSidebarPublisherProps(props, s)} /> : null}
      {!sheet && !props.staticSource && !s.detailCtrl.detailId ? (
        <RecordViewersRail
          collectionPath={collectionPath}
          recordId={s.activeViewId ? `view:${s.activeViewId}` : '__collection__'}
          localOnly={s.shellChrome.localKnown ? s.shellChrome.localData : null}
          viewMode
        />
      ) : null}
      <div className="fsdb-right">
        {listHeader}
        <div className="fsdb-right-body">
          <div key={s.nested ? 'embed' : s.detailCtrl.detailId ?? 'list'} className="app-pane-in">
            <BrowserRecordStage
              {...stageProps}
              tablePaintRef={tablePaintRef}
              tableChromeRef={tableChromeRef}
              colWindowRef={colWindowRef}
              tableRef={tableRef}
              tableWrapRef={tableWrapRef}
              tableStageRef={tableStageRef}
              checkStackRef={checkStackRef}
              checkHoverRef={checkHoverRef}
            />
          </div>
        </div>
      </div>
      <BrowserOverlays {...overlaysProps} />
      {rowActionsMenu ? (
        <RowActionsPopover
          anchor={rowActionsMenu.anchor}
          onClose={() => setRowActionsMenu(null)}
        >
          {renderRecordActions(
            s.items.find((item) => String(item.id) === String(rowActionsMenu.row.id)) ?? rowActionsMenu.row,
          )}
        </RowActionsPopover>
      ) : null}
    </div>
  )
})
