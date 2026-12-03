import {
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import type { CollectionSchema, CollectionSchemaPack, DbRecord, FieldSpec } from '@biu/type-file-system'
import { EMPTY_HOLD_NODES, type TableHoldSnap } from './browser-list-cache.ts'
import type { BrowserTableColumn } from './browser-table-paint.tsx'
import { activeColumnSandboxItem, resolveColumnSandboxItems, type ColumnViewConfig } from './column-sandbox-model.ts'
import { inspectorPaneAcceptsKeys } from './inspector-pane-cost.ts'
import { crumbHotkeyPane, crumbParentHotkey, parentCrumbTarget, type Crumb, type CrumbTarget } from './sidebar-nav.ts'
import {
  CLEAR_SHELL_TABLE_CELL,
  FOCUS_SHELL_TABLE,
  consumePendingTablePane,
  firstTableTitleCell,
  peekPendingTablePane,
  requestTablePaneFocus,
  tableKeyFromEditingTarget,
  tableNavKeys,
  tablePaneFromEvent,
  tablePaneHotkey,
  tablePaneOther,
  type TableCellCursor,
} from './table-keys.ts'
import type { NativeCellDescribe } from './table-native-pool.ts'
import {
  NOOP_STORE_SUBSCRIBE,
  useSyncTableChromeBag,
  useSyncTablePaintBag,
} from './table-ref-helpers.ts'
import type { TableSelectionModel } from './table-cell-selection.ts'
import type { PinnedColOffset } from './table-window.ts'
import type { PendingPathQuery } from './use-browser-list-loader.ts'
import type { PathSwitchTransitionState } from './use-browser-view-lifecycle.ts'
import type { TableChromeBag, TablePaintBag, TablePaintNode } from './windowed-table.tsx'

export interface UseBrowserTableBindingsOptions {
  sheet: boolean
  embed: boolean
  nested: boolean
  mode: string
  collectionPath: string
  dataPath: string
  activeViewId: string | null
  detailId: string | null
  schema?: CollectionSchema
  columns: Array<{ key: string; field: FieldSpec }>
  tableColumns: BrowserTableColumn[]
  columnWidths: Record<string, number>
  columnPinCount: number
  columnViews: Record<string, ColumnViewConfig>
  pinOffsets?: Map<string, PinnedColOffset>
  wrapCells: boolean
  truncateCells: boolean
  freezeTitle: boolean
  tablePaintNodes: TablePaintNode[]
  tableResetKey: string
  checkLayoutExtra: string
  error: string
  crumbs: Crumb[]
  compositeCellKeys: Set<string>
  pathSwitchTransition: PathSwitchTransitionState | null
  // Refs
  pageRef: RefObject<HTMLDivElement | null>
  tableRef: RefObject<HTMLTableElement | null>
  tableHoldRef: RefObject<TableHoldSnap | null>
  tablePaintSnapshotRef: RefObject<TableHoldSnap | null>
  pendingPathQueryRef: RefObject<PendingPathQuery | null>
  tablePaintRef: RefObject<TablePaintBag>
  tableChromeRef: RefObject<TableChromeBag>
  cellPickRef: RefObject<TableCellCursor | null>
  selectionModelRef: RefObject<TableSelectionModel>
  tableDragScrollStopRef: RefObject<(() => void) | null>
  tableAutoLandedRef: RefObject<string>
  tagCatalogRef: RefObject<CollectionSchemaPack[]>
  landCreatedTitleCellRef: RefObject<(rowId: string) => void>
  // Callbacks
  tableNavRowIds: () => string[]
  findPaintedCellTd: (id: string, key: string, rowKey?: string) => HTMLElement | null
  paintCellRangeClasses: () => void
  clearTableCellPick: () => void
  claimThisTableCell: () => void
  tablePaneOwnsFocus: (pane: 'main' | 'inspector' | null) => boolean
  rememberThisPaneRest: () => void
  landPaneSurface: () => boolean
  landFirstTableCell: (focusDom?: boolean) => boolean
  landCreatedTitleCell: (rowId: string) => void
  onTableKeyDown: (event: KeyboardEvent | React.KeyboardEvent<HTMLElement>) => void
  onTablePaste: (event: ClipboardEvent) => void
  onTablePointerDown: (event: ReactPointerEvent<HTMLTableElement>) => void
  onTablePointerMove: (event: ReactPointerEvent<HTMLTableElement>) => void
  onTableClick: TableChromeBag['onClick']
  onTableContextMenu: (event: ReactMouseEvent<HTMLTableElement>) => void
  paintHeadTh: (col: BrowserTableColumn) => ReactNode
  renderPaintNode: TablePaintBag['renderNode']
  renderPaintCell: TablePaintBag['renderCell']
  renderPaintRow: TablePaintBag['renderRow']
  describeNativeCell: TablePaintBag['describeNativeCell']
  renderPortalCellContent: TablePaintBag['renderPortalCellContent']
  recordPick: TablePaintBag['recordPickAttrs']
  onNativeBoolToggle: TablePaintBag['onNativeBoolToggle']
  paintCheckHover: (target: string | 'head' | null) => void
  pickCrumbTarget: (target: CrumbTarget) => void
}

/**
 * 表格全局事件桥接与渲染袋同步控制器：
 * 注册键盘导航、粘贴、跨窗格焦点、面包屑返回热键，驱动首格自动落焦，
 * 并同步 TablePaintBag / TableChromeBag / hold 快照镜像。
 */
export function useBrowserTableBindings(opts: UseBrowserTableBindingsOptions) {
  const {
    sheet,
    embed,
    nested,
    mode,
    collectionPath,
    dataPath,
    activeViewId,
    detailId,
    schema,
    columns,
    tableColumns,
    columnWidths,
    columnPinCount,
    columnViews,
    pinOffsets,
    wrapCells,
    truncateCells,
    freezeTitle,
    tablePaintNodes,
    tableResetKey,
    checkLayoutExtra,
    error,
    crumbs,
    compositeCellKeys,
    pathSwitchTransition,
    pageRef,
    tableRef,
    tableHoldRef,
    tablePaintSnapshotRef,
    pendingPathQueryRef,
    tablePaintRef,
    tableChromeRef,
    cellPickRef,
    selectionModelRef,
    tableDragScrollStopRef,
    tableAutoLandedRef,
    tagCatalogRef,
    landCreatedTitleCellRef,
    tableNavRowIds,
    findPaintedCellTd,
    paintCellRangeClasses,
    clearTableCellPick,
    claimThisTableCell,
    tablePaneOwnsFocus,
    rememberThisPaneRest,
    landPaneSurface,
    landFirstTableCell,
    landCreatedTitleCell,
    onTableKeyDown,
    onTablePaste,
    onTablePointerDown,
    onTablePointerMove,
    onTableClick,
    onTableContextMenu,
    paintHeadTh,
    renderPaintNode,
    renderPaintCell,
    renderPaintRow,
    describeNativeCell,
    renderPortalCellContent,
    recordPick,
    onNativeBoolToggle,
    paintCheckHover,
    pickCrumbTarget,
  } = opts

  const tableNavLiveRef = useRef<(event: KeyboardEvent) => void>(() => {})
  const tablePaneHotkeyLiveRef = useRef<(event: KeyboardEvent) => void>(() => {})
  const tablePaneFocusLiveRef = useRef<(event?: Event) => void>(() => {})
  const tableAutoLandLiveRef = useRef<() => void>(() => {})
  const crumbBackLiveRef = useRef<(event: KeyboardEvent) => void>(() => {})
  const tableCellClaimLiveRef = useRef<(event: Event) => void>(() => {})
  const tablePaneFocusInLiveRef = useRef<(event: FocusEvent) => void>(() => {})
  const tablePasteLiveRef = useRef<(event: ClipboardEvent) => void>(() => {})

  useEffect(() => {
    const keysLive = () => inspectorPaneAcceptsKeys(embed, pageRef.current)
    const onTableNavKey = (event: KeyboardEvent) => {
      if (!keysLive()) return
      tableNavLiveRef.current(event)
    }
    const onTablePasteEvent = (event: ClipboardEvent) => {
      if (!keysLive()) return
      tablePasteLiveRef.current(event)
    }
    const onPaneHotkey = (event: KeyboardEvent) => {
      if (!keysLive()) return
      tablePaneHotkeyLiveRef.current(event)
    }
    const onCrumbBack = (event: KeyboardEvent) => {
      if (!keysLive()) return
      crumbBackLiveRef.current(event)
    }
    const onFocusTable = (event: Event) => tablePaneFocusLiveRef.current(event)
    const onCellClaim = (event: Event) => tableCellClaimLiveRef.current(event)
    const onFocusIn = (event: FocusEvent) => tablePaneFocusInLiveRef.current(event)
    window.addEventListener('keydown', onTableNavKey)
    window.addEventListener('paste', onTablePasteEvent)
    window.addEventListener('keydown', onPaneHotkey, true)
    window.addEventListener('keydown', onCrumbBack, true)
    window.addEventListener(FOCUS_SHELL_TABLE, onFocusTable)
    window.addEventListener(CLEAR_SHELL_TABLE_CELL, onCellClaim)
    window.addEventListener('focusin', onFocusIn)
    return () => {
      window.removeEventListener('keydown', onTableNavKey)
      window.removeEventListener('paste', onTablePasteEvent)
      window.removeEventListener('keydown', onPaneHotkey, true)
      window.removeEventListener('keydown', onCrumbBack, true)
      window.removeEventListener(FOCUS_SHELL_TABLE, onFocusTable)
      window.removeEventListener(CLEAR_SHELL_TABLE_CELL, onCellClaim)
      window.removeEventListener('focusin', onFocusIn)
      tableDragScrollStopRef.current?.()
      tableDragScrollStopRef.current = null
    }
  }, [embed, pageRef, tableDragScrollStopRef])

  useEffect(() => {
    if (sheet) return
    const pane = embed ? 'inspector' : 'main'
    if (!peekPendingTablePane(pane)) return
    tablePaneFocusLiveRef.current()
  })

  useLayoutEffect(() => {
    landCreatedTitleCellRef.current = landCreatedTitleCell
    tableNavLiveRef.current = (event) => onTableKeyDown(event)
    tablePasteLiveRef.current = (event) => {
      onTablePaste(event)
    }
    tableCellClaimLiveRef.current = (event) => {
      if (sheet) return
      const owner = tablePaneFromEvent(event)
      if (!owner) return
      if (tablePaneOwnsFocus(owner)) return
      rememberThisPaneRest()
      clearTableCellPick()
    }
    tablePaneFocusInLiveRef.current = (event) => {
      if (sheet) return
      const hit = event.target instanceof Element ? event.target : null
      const page = pageRef.current
      if (!hit || !page?.contains(hit)) return
      if (hit.closest('dialog, [role="dialog"], [role="menu"], [role="listbox"]')) return
      if (
        !hit.closest(
          '.fsdb-detail-title-input, .tiptap, .page-editor, .tasks-table, td.is-cell-on, [data-testid="page-editor"]',
        ) &&
        hit !== tableRef.current
      ) {
        return
      }
      claimThisTableCell()
    }
    crumbBackLiveRef.current = (event) => {
      if (sheet || nested) return
      if (!crumbParentHotkey(event)) return
      if (crumbHotkeyPane(event.target) !== 'main') return
      const parent = parentCrumbTarget(crumbs)
      if (!parent) return
      event.preventDefault()
      event.stopPropagation()
      pickCrumbTarget(parent)
    }
    tablePaneFocusLiveRef.current = (event) => {
      const pane = event ? tablePaneFromEvent(event) : embed ? 'inspector' : 'main'
      if (!tablePaneOwnsFocus(pane)) return
      if (landPaneSurface()) consumePendingTablePane(pane ?? (embed ? 'inspector' : 'main'))
    }
    tableAutoLandLiveRef.current = () => {
      if (sheet || embed || mode !== 'table' || detailId) return
      if (peekPendingTablePane('inspector')) return
      if (tableHoldRef.current || pendingPathQueryRef.current) return
      const pick = cellPickRef.current
      if (pick) {
        if (tableNavRowIds().includes(pick.id) && tableNavKeys(columns).includes(pick.key)) {
          // Virtual rows may be unmounted. Restore paint without setting state or
          // scrolling back to the cursor on every commit (which can loop forever).
          const td = findPaintedCellTd(pick.id, pick.key, pick.rowKey)
          if (td && !td.classList.contains('is-cell-on')) paintCellRangeClasses()
          return
        }
        clearTableCellPick()
        tableAutoLandedRef.current = ''
      }
      const stamp = `${collectionPath}\0${activeViewId ?? ''}\0${dataPath}`
      if (tableAutoLandedRef.current === stamp) return
      const live = typeof document !== 'undefined' ? document.activeElement : null
      if (
        live instanceof HTMLElement &&
        tableKeyFromEditingTarget(live) &&
        !tableRef.current?.contains(live) &&
        !live.closest('.fsdb-cell-pop')
      ) {
        return
      }
      const next = firstTableTitleCell(
        tableNavRowIds(),
        tableNavKeys(columns),
        schema?.labelField,
        selectionModelRef.current.rowKeys,
      )
      if (!next) return
      if (!landFirstTableCell(false)) return
      if (!findPaintedCellTd(next.id, next.key, next.rowKey)) return
      tableAutoLandedRef.current = stamp
    }
    tablePaneHotkeyLiveRef.current = (event) => {
      if (sheet) return
      if (!tablePaneHotkey(event)) return
      const hit = event.target instanceof Element ? event.target : null
      if (hit?.closest('dialog, [role="dialog"], [role="menu"], [role="listbox"], .fsdb-headless-pop')) return
      const from = crumbHotkeyPane(event.target) === 'inspector' ? 'inspector' : 'main'
      const pane = tablePaneOther(from)
      if (from === (embed ? 'inspector' : 'main')) rememberThisPaneRest()
      event.preventDefault()
      event.stopPropagation()
      requestTablePaneFocus(pane)
      if (tablePaneOwnsFocus(pane) && landPaneSurface()) consumePendingTablePane(pane)
    }
    tableAutoLandLiveRef.current()
  })

  const refHeld = useSyncExternalStore(
    NOOP_STORE_SUBSCRIBE,
    () => tableHoldRef.current,
    () => tableHoldRef.current,
  )
  const held = pathSwitchTransition ? pathSwitchTransition.holdSnap : refHeld
  const holdingRows = Boolean(held) && held?.nodes !== EMPTY_HOLD_NODES

  useSyncTablePaintBag(
    tablePaintRef,
    {
      fallbackColSpan: Math.max(tableColumns.length + 1, 1),
      error: held ? '' : error,
      renderNode: renderPaintNode,
      renderCell: renderPaintCell,
      renderRow: renderPaintRow,
      describeNativeCell,
      renderPortalCellContent,
      recordPickAttrs: recordPick,
      onNativeBoolToggle,
      compositeCells: compositeCellKeys,
      columnViewStamp: (colKey) => {
        const active = activeColumnSandboxItem(
          columnViews[colKey],
          resolveColumnSandboxItems(colKey, columnViews[colKey], tagCatalogRef.current),
        )
        const pin = pinOffsets?.get(colKey)
        const pinPart = pin ? `${pin.left}:${pin.isEdge ? 1 : 0}` : ''
        const viewPart = active ? `${active.id}\0${active.code}` : ''
        return pinPart || viewPart ? `${viewPart}\0${pinPart}` : ''
      },
      paintSelection: paintCellRangeClasses,
    },
    !holdingRows,
  )

  useSyncTableChromeBag(
    tableChromeRef,
    {
      paintHeadTh: (col) => paintHeadTh(col as BrowserTableColumn),
      onPointerDown: onTablePointerDown,
      onPointerMove: onTablePointerMove,
      onClick: onTableClick,
      onContextMenu: onTableContextMenu,
      onKeyDown: onTableKeyDown,
      onMouseOver: (event) => {
        const hit = event.target as HTMLElement | null
        const tr = hit?.closest('tr')
        if (!tr || !event.currentTarget.contains(tr)) return
        if (tr.closest('thead')) paintCheckHover('head')
        else paintCheckHover(tr.dataset.recordId ?? null)
      },
    },
    !held,
  )

  useLayoutEffect(() => {
    if (!tableHoldRef.current) {
      tablePaintSnapshotRef.current = {
        columns: tableColumns,
        columnWidths,
        columnPinCount,
        wrapCells,
        truncateCells,
        freezeTitle,
        nodes: tablePaintNodes,
        resetKey: tableResetKey,
        checkLayoutExtra,
      }
    }
  })

  return { held }
}
