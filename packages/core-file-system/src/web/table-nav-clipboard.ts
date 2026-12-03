import type { MutableRefObject, RefObject } from 'react'
import { rememberPickClipboard } from '@biu/core-pick/web'
import type { CollectionSchema, DbRecord, FieldSpec } from '@biu/type-file-system'
import type { CellPopState } from './browser-cell-renderer.tsx'
import { parseTagFlatColumnKey, readTagFlatValue, resolveFieldType, tagSourceKey } from './fields.ts'
import type { TableSelectionModel } from './table-cell-selection.ts'
import {
  tableCellRange,
  tableNavKeys,
  writeClipboardText,
  type TableCellCursor,
} from './table-keys.ts'
import {
  buildTableClipboardPayload,
  buildTablePastePlan,
  formatTablePasteNotice,
  isPasteColumnWritable,
  parseClipboardMatrix,
  rememberTableClipboard,
  type TableClipboardCell,
} from './table-paste.ts'
import { buildTableSelectionPicks } from './table-pick.ts'

export interface TableNavClipboardCtx {
  collectionPath: string
  collectionLabel?: string
  detailId: string | null
  cellPop: CellPopState | null
  schema?: CollectionSchema
  schemaRef: RefObject<CollectionSchema | undefined>
  columns: Array<{ key: string; field: FieldSpec }>
  pickedIds: string[]
  recordKind: string
  pageRef: RefObject<HTMLDivElement | null>
  selectionModelRef: RefObject<TableSelectionModel>
  cellPickRef: MutableRefObject<TableCellCursor | null>
  cellRangeRef: MutableRefObject<{ anchor: TableCellCursor; focus: TableCellCursor } | null>
  cellFieldWritable: (field: FieldSpec) => boolean
  tableNavRowIds: () => string[]
  findPaintedRow: (id: string) => DbRecord | undefined
  cellValueText: (row: DbRecord, key: string, field: FieldSpec) => string
  recordPathOf: (row: DbRecord) => string
  labelOf: (row: DbRecord) => string
  applyCellRange: (anchor: TableCellCursor, focus: TableCellCursor) => void
  writeBatchCellValues: (
    entries: Array<{ row: DbRecord; key: string; field: FieldSpec; value: unknown }>,
  ) => Promise<void> | void
  flashNotice?: (message: string) => void
}

function readCellRawValue(ctx: TableNavClipboardCtx, row: DbRecord, key: string) {
  if (parseTagFlatColumnKey(key)) {
    return readTagFlatValue(row, key, tagSourceKey(ctx.schemaRef.current ?? ctx.schema))
  }
  return row[key]
}

function navPasteColumns(ctx: TableNavClipboardCtx) {
  const keys = tableNavKeys(ctx.columns)
  const byKey = new Map(ctx.columns.map((col) => [col.key, col]))
  return keys.map((key) => byKey.get(key)).filter((col): col is { key: string; field: FieldSpec } => Boolean(col))
}

function currentSelectionRange(ctx: TableNavClipboardCtx): { anchor: TableCellCursor; focus: TableCellCursor } | null {
  if (ctx.cellRangeRef.current) return ctx.cellRangeRef.current
  if (ctx.cellPickRef.current) return { anchor: ctx.cellPickRef.current, focus: ctx.cellPickRef.current }
  return null
}

export function sendSelectedCellToChatOp(ctx: TableNavClipboardCtx) {
  const live = typeof document !== 'undefined' ? document.activeElement : null
  if (
    live instanceof Element &&
    live.closest('.page-editor, .composer, .chat-composer-dock, .app-side-bar, .tasks-search-wrap')
  ) {
    return false
  }
  const range = ctx.cellRangeRef.current
  const cursors = range
    ? tableCellRange(
        ctx.tableNavRowIds(),
        tableNavKeys(ctx.columns),
        range.anchor,
        range.focus,
        ctx.selectionModelRef.current.rowKeys,
      )
    : ctx.cellPop || ctx.cellPickRef.current
      ? [ctx.cellPop ?? ctx.cellPickRef.current!]
      : []
  const picks = buildTableSelectionPicks({
    cursors,
    recordKind: ctx.recordKind,
    collectionPath: ctx.collectionPath,
    collectionLabel: ctx.collectionLabel,
    route: typeof window === 'undefined' ? '' : window.location.pathname,
    readCell: (cursor) => {
      const row = ctx.findPaintedRow(cursor.id)
      const col = ctx.columns.find((item) => item.key === cursor.key)
      if (!row || !col) return null
      const stored = ctx.cellValueText(row, cursor.key, col.field)
      const isFocus =
        ctx.cellPickRef.current?.id === cursor.id &&
        ctx.cellPickRef.current.key === cursor.key &&
        (!cursor.rowKey || ctx.cellPickRef.current.rowKey === cursor.rowKey)
      const draft =
        isFocus && (live instanceof HTMLInputElement || live instanceof HTMLTextAreaElement)
          ? live.value
          : isFocus && live instanceof HTMLElement && live.isContentEditable
            ? live.innerText
            : ''
      const sel = typeof window !== 'undefined' ? window.getSelection() : null
      const selected = isFocus && sel && !sel.isCollapsed ? sel.toString().trim() : ''
      const inCell = Boolean(
        live instanceof Element && live.closest('.fsdb-cell-pop, td.is-cell-on, .tasks-table'),
      )
      const text = (isFocus && inCell ? draft.trim() : '') || stored
      return {
        id: row.id,
        path: ctx.recordPathOf(row),
        title: ctx.labelOf(row),
        field: cursor.key,
        label: col.field.label ?? cursor.key,
        type: resolveFieldType(col.field),
        text,
        ...(inCell && selected ? { selection: selected } : {}),
      }
    },
  })
  if (!picks.length) return false
  void import('@biu/core-pick/web').then((mod) => {
    mod.getPick()?.attach(picks)
  })
  return true
}

export function sendPickedRowsToChatOp(ctx: TableNavClipboardCtx) {
  const picks = ctx.pickedIds.flatMap((id) => {
    const row = ctx.findPaintedRow(id)
    if (!row) return []
    const path = ctx.recordPathOf(row)
    const title = ctx.labelOf(row)
    return [
      {
        kind: ctx.recordKind,
        id: row.id,
        label: title || ctx.recordKind,
        route: typeof window === 'undefined' ? '' : window.location.pathname,
        ...(path ? { path } : {}),
        ...(title ? { title } : {}),
      },
    ]
  })
  if (!picks.length) return false
  void import('@biu/core-pick/web').then((mod) => {
    mod.getPick()?.attach(picks)
  })
  return true
}

export function copySelectedTableCellsOp(ctx: TableNavClipboardCtx, cursors: TableCellCursor[]) {
  const payload = buildTableClipboardPayload(cursors, (cursor) => {
    const row = ctx.findPaintedRow(cursor.id)
    const col = ctx.columns.find((item) => item.key === cursor.key)
    if (!row || !col) return null
    const readonly = !isPasteColumnWritable(col, ctx.cellFieldWritable)
    if (cursor.key === 'actions') {
      return { text: '', raw: undefined, fieldType: 'action', fieldKey: cursor.key, readonly: true, empty: true }
    }
    const text = ctx.cellValueText(row, cursor.key, col.field)
    const raw = readCellRawValue(ctx, row, cursor.key)
    const kind = resolveFieldType(col.field)
    const empty =
      raw === null ||
      raw === undefined ||
      raw === '' ||
      (Array.isArray(raw) && raw.length === 0) ||
      (kind !== 'boolean' && text.trim() === '')
    return { text, raw, fieldType: kind, fieldKey: cursor.key, readonly, empty }
  })
  if (!payload) return false
  const copiedPicks = buildTableSelectionPicks({
    cursors,
    recordKind: ctx.recordKind,
    collectionPath: ctx.collectionPath,
    collectionLabel: ctx.collectionLabel,
    route: typeof window === 'undefined' ? '' : window.location.pathname,
    readCell: (cursor) => {
      const row = ctx.findPaintedRow(cursor.id)
      const col = ctx.columns.find((item) => item.key === cursor.key)
      if (!row || !col) return null
      return {
        id: row.id,
        path: ctx.recordPathOf(row),
        title: ctx.labelOf(row),
        field: cursor.key,
        label: col.field.label ?? cursor.key,
        type: resolveFieldType(col.field),
        text: ctx.cellValueText(row, cursor.key, col.field),
      }
    },
  })
  rememberTableClipboard(payload)
  rememberPickClipboard(payload.plain, copiedPicks)
  writeClipboardText(payload.plain)
  return true
}

export function applySourceMatrixOp(
  ctx: TableNavClipboardCtx,
  sourceMatrix: TableClipboardCell[][],
  selection: { anchor: TableCellCursor; focus: TableCellCursor },
  verb: '粘贴' | '填充' | '清空',
) {
  const plan = buildTablePastePlan({
    sourceMatrix,
    rowIds: ctx.tableNavRowIds(),
    rowKeys: ctx.selectionModelRef.current.rowKeys,
    columns: navPasteColumns(ctx),
    selection,
    findRow: ctx.findPaintedRow,
    readCurrentValue: (row, key) => readCellRawValue(ctx, row, key),
    cellFieldWritable: ctx.cellFieldWritable,
  })
  if (plan.appliedRange) {
    ctx.applyCellRange(plan.appliedRange.anchor, plan.appliedRange.focus)
  }
  if (plan.mutations.length) {
    void ctx.writeBatchCellValues(plan.mutations)
  }
  const msg = formatTablePasteNotice(plan.stats, verb)
  if (msg) ctx.flashNotice?.(msg)
  return plan.stats.totalTargetCells > 0
}

export function pasteClipboardMatrixOp(
  ctx: TableNavClipboardCtx,
  plain: string,
  html: string,
  selection: { anchor: TableCellCursor; focus: TableCellCursor },
) {
  const matrix = parseClipboardMatrix({ plain, html })
  if (!matrix.length) return false
  return applySourceMatrixOp(ctx, matrix, selection, '粘贴')
}

export function fillDownSelectedTableCellsOp(ctx: TableNavClipboardCtx) {
  if (ctx.detailId || ctx.cellPop) return false
  const selection = currentSelectionRange(ctx)
  if (!selection) return false
  const rowIds = ctx.tableNavRowIds()
  const rowKeys = ctx.selectionModelRef.current.rowKeys
  const cols = navPasteColumns(ctx)
  const colKeys = cols.map((col) => col.key)
  const locateRow = (cursor: TableCellCursor) =>
    rowKeys && cursor.rowKey ? rowKeys.indexOf(cursor.rowKey) : rowIds.indexOf(cursor.id)
  const r1 = locateRow(selection.anchor)
  const r2 = locateRow(selection.focus)
  const c1 = colKeys.indexOf(selection.anchor.key)
  const c2 = colKeys.indexOf(selection.focus.key)
  if (r1 < 0 || r2 < 0 || c1 < 0 || c2 < 0) return false

  const rMin = Math.min(r1, r2)
  const rMax = Math.max(r1, r2)
  const cMin = Math.min(c1, c2)
  const cMax = Math.max(c1, c2)

  const sourceRowIdx = rMin === rMax ? rMin - 1 : rMin
  const targetRStart = rMin === rMax ? rMin : rMin + 1
  if (sourceRowIdx < 0 || targetRStart > rMax) return false
  const sourceRowId = rowIds[sourceRowIdx]
  const sourceRow = sourceRowId ? ctx.findPaintedRow(sourceRowId) : undefined
  if (!sourceRow) return false

  const sourceRowCells: TableClipboardCell[] = []
  for (let c = cMin; c <= cMax; c += 1) {
    const col = cols[c]!
    const readonly = !isPasteColumnWritable(col, ctx.cellFieldWritable)
    if (col.key === 'actions') {
      sourceRowCells.push({
        text: '',
        raw: undefined,
        fieldType: 'action',
        fieldKey: col.key,
        readonly: true,
        empty: true,
        fromInternal: true,
      })
      continue
    }
    const text = ctx.cellValueText(sourceRow, col.key, col.field)
    const raw = readCellRawValue(ctx, sourceRow, col.key)
    const kind = resolveFieldType(col.field)
    const empty =
      raw === null ||
      raw === undefined ||
      raw === '' ||
      (Array.isArray(raw) && raw.length === 0) ||
      (kind !== 'boolean' && text.trim() === '')
    sourceRowCells.push({ text, raw, fieldType: kind, fieldKey: col.key, readonly, empty, fromInternal: true })
  }

  const makeCursor = (r: number, c: number): TableCellCursor => ({
    id: rowIds[r]!,
    key: colKeys[c]!,
    ...(rowKeys?.[r] ? { rowKey: rowKeys[r] } : {}),
  })

  return applySourceMatrixOp(
    ctx,
    [sourceRowCells],
    { anchor: makeCursor(targetRStart, cMin), focus: makeCursor(rMax, cMax) },
    '填充',
  )
}

export function clearSelectedTableCellsOp(ctx: TableNavClipboardCtx) {
  const selection = currentSelectionRange(ctx)
  if (!selection) return false
  return applySourceMatrixOp(
    ctx,
    [[{ text: '', raw: null, empty: true, fromInternal: false }]],
    selection,
    '清空',
  )
}
