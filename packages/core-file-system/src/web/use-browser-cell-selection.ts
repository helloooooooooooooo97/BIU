import { useLayoutEffect, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { FieldSpec } from '@biu/type-file-system'
import type { TableHoldSnap } from './browser-list-cache.ts'
import { resolveFieldType } from './fields.ts'
import {
  tableCursorFromCell,
  type LiveTableCellSelection,
  type TableSelectionModel,
} from './table-cell-selection.ts'
import { claimTableCellPick, type TableCellCursor } from './table-keys.ts'

export function cellFieldWritable(field: FieldSpec) {
  const kind = resolveFieldType(field)
  return Boolean(field.writable) && kind !== 'file' && kind !== 'action'
}

export function markCellOn(td: HTMLElement, writable: boolean) {
  const table = td.closest('table')
  table?.querySelectorAll('td.is-cell-on, td.is-cell-range').forEach((node) => {
    if (node === td) return
    node.classList.remove('is-cell-on', 'is-cell-ro', 'is-cell-range')
  })
  td.classList.add('is-cell-on')
  td.classList.remove('is-cell-range')
  td.classList.toggle('is-cell-ro', !writable)
}

export interface UseBrowserCellSelectionOptions {
  sheet: boolean
  embed: boolean
  collectionPath: string
  dataPath: string
  activeViewId: string | null
  selectionModel: TableSelectionModel
  tableRef: RefObject<HTMLTableElement | null>
  pageRef: RefObject<HTMLDivElement | null>
  tableHoldRef: RefObject<TableHoldSnap | null>
  liveSelectionRef: RefObject<LiveTableCellSelection | null>
  cellPickRef: RefObject<TableCellCursor | null>
  cellRangeRef: RefObject<{ anchor: TableCellCursor; focus: TableCellCursor } | null>
  cellRangeSetRef: RefObject<Set<string>>
  cellAnchorRef: RefObject<HTMLElement | null>
  tableDragScrollStopRef: RefObject<(() => void) | null>
  tableAutoLandedRef: RefObject<string>
  tableAutoLandLiveRef: RefObject<() => void>
  cellPopActive: boolean
  setCellPop: Dispatch<SetStateAction<any>>
  setCellPickEpoch: Dispatch<SetStateAction<number>>
}

/**
 * 无头表格单元格选区、焦点声明与 DOM 范围绘制控制器。
 */
export function useBrowserCellSelection(opts: UseBrowserCellSelectionOptions) {
  const {
    sheet,
    embed,
    collectionPath,
    dataPath,
    activeViewId,
    selectionModel,
    tableRef,
    pageRef,
    tableHoldRef,
    liveSelectionRef,
    cellPickRef,
    cellRangeRef,
    cellRangeSetRef,
    cellAnchorRef,
    tableDragScrollStopRef,
    tableAutoLandedRef,
    tableAutoLandLiveRef,
    cellPopActive,
    setCellPop,
    setCellPickEpoch,
  } = opts

  function paintCellRangeClasses() {
    if (tableHoldRef.current) return
    liveSelectionRef.current?.paint(tableRef.current)
  }

  function applyCellRange(anchor: TableCellCursor, focus: TableCellCursor, commit = true) {
    liveSelectionRef.current?.apply(anchor, focus, tableRef.current)
    if (commit) setCellPickEpoch((n) => n + 1)
  }

  useLayoutEffect(() => {
    if (tableHoldRef.current) return
    liveSelectionRef.current?.reconcile(tableRef.current)
  }, [liveSelectionRef, selectionModel, tableHoldRef, tableRef])

  function tableCellFromPoint(x: number, y: number) {
    const table = tableRef.current
    if (!table) return null
    const stack =
      typeof document.elementsFromPoint === 'function'
        ? document.elementsFromPoint(x, y)
        : [document.elementFromPoint(x, y)]
    for (const hit of stack) {
      if (!(hit instanceof Element) || !table.contains(hit)) continue
      const td = hit.closest('td')
      if (!td || !table.contains(td)) continue
      const id = td.closest('tr')?.dataset.recordId
      const key = td.dataset.colKey
      if (!id || !key || key.startsWith('pad:') || key === 'fsdb-col-fill') continue
      const cursor = tableCursorFromCell(td)
      return cursor ? { td, ...cursor } : null
    }
    return null
  }

  function blurPaneCaret() {
    const root = pageRef.current
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (!(active instanceof HTMLElement) || !root?.contains(active)) return
    if (active === tableRef.current) {
      active.blur()
      return
    }
    if (active.closest('input, textarea, select, [contenteditable="true"], .tiptap, .page-editor, .fsdb-detail-title-input')) {
      active.blur()
    }
  }

  function clearTableCellPick() {
    const had = Boolean(cellPickRef.current || cellPopActive)
    cellPickRef.current = null
    cellRangeRef.current = null
    cellRangeSetRef.current = new Set()
    cellAnchorRef.current = null
    tableRef.current?.querySelectorAll('td.is-cell-on, td.is-cell-range').forEach((node) => {
      node.classList.remove('is-cell-on', 'is-cell-ro', 'is-cell-range')
    })
    blurPaneCaret()
    if (had) {
      setCellPop(null)
      setCellPickEpoch((n) => n + 1)
    }
  }

  useLayoutEffect(() => {
    tableDragScrollStopRef.current?.()
    tableDragScrollStopRef.current = null
    clearTableCellPick()
    tableAutoLandedRef.current = ''
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collectionPath, dataPath, activeViewId])

  useLayoutEffect(() => {
    tableAutoLandLiveRef.current()
  })

  function claimThisTableCell() {
    if (sheet) return
    claimTableCellPick(embed ? 'inspector' : 'main')
  }

  return {
    paintCellRangeClasses,
    applyCellRange,
    tableCellFromPoint,
    blurPaneCaret,
    clearTableCellPick,
    claimThisTableCell,
  }
}
