import type { ReactNode, RefObject } from 'react'
import type { VirtualItem } from '@tanstack/react-virtual'
import { seedRecordFromViewFilters } from '../query-logic.ts'
import { createBrowserTablePaint } from './browser-table-paint.tsx'
import { seedGroupRecord } from './group-create.ts'
import type { BrowserMutationsOptions, createBrowserMutations } from './use-browser-mutations.ts'
import { createBrowserTableNav } from './use-browser-table-nav.ts'
import type { BrowserViewCrudOptions, createBrowserViewCrud } from './use-browser-view-crud.ts'
import {
  evictCellCache,
  isCellStampSame,
  makeCellStampEntry,
  reuseRowStamp,
  type CellStampEntry,
  type RowStampEntry,
} from './table-paint-cache.ts'
import { directionalRowDelayMs, type ViewportScrollDirection } from './table-viewport.ts'
import type { TableColumnSlice } from './table-window.ts'
import type { TableChromeBag, TablePaintBag, TablePaintNode } from './windowed-table.tsx'

export const NOOP_STORE_SUBSCRIBE = () => () => {}

export function assignRef<T>(ref: { current: T }, value: T): void {
  ref.current = value
}

export function useSyncRef<T>(ref: { current: T }, value: T): void {
  ref.current = value
}

type ViewCrudMod = typeof import('./use-browser-view-crud.ts')
let cachedViewCrudMod: ViewCrudMod | null = null
let pendingViewCrudMod: Promise<ViewCrudMod> | null = null
function loadViewCrudMod(): Promise<ViewCrudMod> {
  if (!pendingViewCrudMod) {
    pendingViewCrudMod = import('./use-browser-view-crud.ts').then((mod) => {
      cachedViewCrudMod = mod
      return mod
    })
  }
  return pendingViewCrudMod
}

type MutationsMod = typeof import('./use-browser-mutations.ts')
let cachedMutationsMod: MutationsMod | null = null
let pendingMutationsMod: Promise<MutationsMod> | null = null
function loadMutationsMod(): Promise<MutationsMod> {
  if (!pendingMutationsMod) {
    pendingMutationsMod = import('./use-browser-mutations.ts').then((mod) => {
      cachedMutationsMod = mod
      return mod
    })
  }
  return pendingMutationsMod
}

/**
 * Custom hook aliases for pure browser closure factories that capture stable React refs
 * solely for event handlers, effects, and table render callbacks (never reading `.current`
 * synchronously during render). View CRUD and record mutations are code-split lazily on
 * first user action to keep the initial browser chunk lean.
 */
export function useBrowserViewCrud(opts: BrowserViewCrudOptions): ReturnType<typeof createBrowserViewCrud> {
  const call = <K extends keyof ReturnType<typeof createBrowserViewCrud>>(
    key: K,
    ...args: Parameters<ReturnType<typeof createBrowserViewCrud>[K]>
  ) => {
    if (cachedViewCrudMod) {
      return (cachedViewCrudMod.createBrowserViewCrud(opts)[key] as (...a: unknown[]) => unknown)(...args)
    }
    return loadViewCrudMod().then((mod) =>
      (mod.createBrowserViewCrud(opts)[key] as (...a: unknown[]) => unknown)(...args),
    )
  }
  return {
    persistViewOrder: (ids) => {
      void call('persistViewOrder', ids)
    },
    commitView: (view, path) => Promise.resolve(call('commitView', view, path)) as Promise<void>,
    addEmptyView: (path, scope) => {
      void call('addEmptyView', path, scope)
    },
    copyView: (source, overrides) => {
      void call('copyView', source, overrides)
    },
    patchActiveView: (patch) => {
      void call('patchActiveView', patch)
    },
    toggleViewLock: (view) => {
      void call('toggleViewLock', view)
    },
    commitViewName: (viewId, raw) => {
      void call('commitViewName', viewId, raw)
    },
    renameView: (view) => {
      void call('renameView', view)
    },
    deleteView: (view, path) => {
      void call('deleteView', view, path)
    },
  }
}

export function useBrowserMutations(opts: BrowserMutationsOptions): ReturnType<typeof createBrowserMutations> {
  const call = <K extends keyof ReturnType<typeof createBrowserMutations>>(
    key: K,
    ...args: Parameters<ReturnType<typeof createBrowserMutations>[K]>
  ) => {
    if (cachedMutationsMod) {
      return (cachedMutationsMod.createBrowserMutations(opts)[key] as (...a: unknown[]) => unknown)(...args)
    }
    return loadMutationsMod().then((mod) =>
      (mod.createBrowserMutations(opts)[key] as (...a: unknown[]) => unknown)(...args),
    )
  }
  return {
    groupCreateSeed(groupKey: string) {
      const bucket = opts.grouped.find((item) => (item.key || 'unset') === groupKey)
      if (!bucket) return null
      const base = seedRecordFromViewFilters(opts.catalogLocks, opts.filterTree, opts.schema)
      if (opts.groupBy === 'shareScope' && ['私人', '空间', '共享'].includes(bucket.key)) return base
      if (opts.isDataOverview && (opts.groupBy === 'table' || opts.groupBy === 'tablePath')) {
        return opts.overviewCreateTables.some((table) =>
          opts.groupBy === 'tablePath' ? table.path === bucket.key : (table.view?.title ?? table.label) === bucket.key,
        )
          ? base
          : null
      }
      return seedGroupRecord(base, opts.groupBy, bucket.key, opts.schema, opts.tagCatalog, bucket.rows[0])
    },
    executeAction: (row, action) => Promise.resolve(call('executeAction', row, action)) as Promise<void>,
    writePatch: (row, content) => Promise.resolve(call('writePatch', row, content)) as Promise<void>,
    resolveContentConflict: (strategy) => Promise.resolve(call('resolveContentConflict', strategy)) as Promise<void>,
    insertCreatedRecord: (targetPath, fields, targetTable) =>
      Promise.resolve(call('insertCreatedRecord', targetPath, fields, targetTable)) as Promise<
        ReturnType<typeof createBrowserMutations>['insertCreatedRecord'] extends (...args: never[]) => infer R ? Awaited<R> : never
      >,
    createChildRecord: (parent) => Promise.resolve(call('createChildRecord', parent)) as Promise<void>,
    createInGroup: (groupKey) => Promise.resolve(call('createInGroup', groupKey)) as Promise<void>,
    createRecord: () => Promise.resolve(call('createRecord')) as Promise<void>,
    executeDeleteRecord: (row) => Promise.resolve(call('executeDeleteRecord', row)) as Promise<void>,
    executeDeleteRecords: (ids) => Promise.resolve(call('executeDeleteRecords', ids)) as Promise<void>,
    exportPicked: () => Promise.resolve(call('exportPicked')) as Promise<void>,
    executeBulkEdit: (ids, key, raw) => Promise.resolve(call('executeBulkEdit', ids, key, raw)) as Promise<void>,
    executeBulkTag: (ids, addTags) => Promise.resolve(call('executeBulkTag', ids, addTags)) as Promise<void>,
    writeOne: (row, key, field, raw) => Promise.resolve(call('writeOne', row, key, field, raw)) as Promise<void>,
    writeCellValue: (row, key, field, next) => Promise.resolve(call('writeCellValue', row, key, field, next)) as Promise<void>,
    writeBatchCellValues: (mutations) => Promise.resolve(call('writeBatchCellValues', mutations)) as Promise<void>,
  }
}

export const useBrowserTableNav = createBrowserTableNav
export const useBrowserTablePaint = createBrowserTablePaint

/**
 * Synchronously bridges the latest render callbacks into stable TablePaintBag / TableChromeBag
 * refs passed through memoized `<WindowedTable>` boundaries without breaking memo identity.
 */
export function useSyncTablePaintBag(
  paintRef: RefObject<TablePaintBag>,
  nextBag: Omit<TablePaintBag, 'colSpan' | 'revealRow' | 'revealColumn' | 'onPoolReady'> & {
    fallbackColSpan: number
  },
  active: boolean,
) {
  if (!active) return
  const prev = paintRef.current
  paintRef.current = {
    ...prev,
    colSpan: prev.colSpan > 1 ? prev.colSpan : nextBag.fallbackColSpan,
    error: nextBag.error,
    renderNode: nextBag.renderNode,
    renderCell: nextBag.renderCell,
    renderRow: nextBag.renderRow,
    describeNativeCell: nextBag.describeNativeCell,
    renderPortalCellContent: nextBag.renderPortalCellContent,
    recordPickAttrs: nextBag.recordPickAttrs,
    onNativeBoolToggle: nextBag.onNativeBoolToggle,
    compositeCells: nextBag.compositeCells,
    columnViewStamp: nextBag.columnViewStamp,
    paintSelection: nextBag.paintSelection,
  }
}

export function useSyncTableChromeBag(
  chromeRef: RefObject<TableChromeBag>,
  nextBag: TableChromeBag,
  active: boolean,
) {
  if (!active) return
  chromeRef.current = nextBag
}

/**
 * Synchronously mirrors colSpan and colWindow into the shared layout refs before
 * `<TableBody>` / `<NativeTableBody>` invoke `browser-table-paint.tsx` callbacks.
 */
export function useSyncWindowedLayoutRefs(
  paintRef: RefObject<TablePaintBag>,
  colWindowRef: RefObject<TableColumnSlice>,
  colSpan: number,
  colWindow: TableColumnSlice,
) {
  paintRef.current.colSpan = colSpan
  colWindowRef.current = colWindow
}

export function rowMetaStamp(node: Extract<TablePaintNode, { kind: 'row' }>, pickMode: boolean) {
  const row = node.row as Record<string, unknown>
  return `${pickMode ? 1 : 0}\0${node.depth}\0${node.hasKids ? 1 : 0}\0${node.kidCount}\0${node.fold ? 1 : 0}\0${node.treeOn ? 1 : 0}\0${String(row.emoji ?? '')}\0${String(row.icon ?? '')}\0${String(row.mascot ?? '')}\0${String(row.avatar ?? '')}\0${String(row.status ?? '')}\0${String(row.runtime ?? '')}\0${String(row.acpPreset ?? '')}\0${String(row.acpCommand ?? '')}`
}

export function rowPaintStamp(node: TablePaintNode, stamps: Map<string, RowStampEntry>) {
  if (node.kind === 'summary') {
    return `summary\0${node.key}\0${node.stamp}`
  }
  if (node.kind !== 'row') {
    const label = node.kind === 'group-head' ? node.label : ''
    const count = node.kind === 'group-head' || node.kind === 'group-pager' ? node.count : ''
    const page = node.kind === 'group-pager' ? `${node.pageIndex}:${node.pageSize ?? ''}` : ''
    const folded = node.kind === 'group-head' && node.folded ? 1 : 0
    return `${node.kind}\0${node.key}\0${label}\0${count}\0${page}\0${folded}`
  }
  const body =
    node.row && typeof node.row === 'object'
      ? reuseRowStamp(stamps, node.key, node.row as Record<string, unknown>).body
      : JSON.stringify(node.row)
  return `${node.key}\0${node.depth}\0${node.hasKids ? 1 : 0}\0${node.kidCount}\0${node.fold ? 1 : 0}\0${node.treeOn ? 1 : 0}\0${body}`
}

type RowCacheEntry = {
  node: TablePaintNode
  stamp: string
  colKeys: string
  pickMode: boolean
  activeRowId: string | null
  tagRev: number
  cellViewStamp: string
  actionStamp: string
  element: ReactNode
}

type TableBodyCacheState = {
  rowCache: Map<string, RowCacheEntry>
  cellCache: Map<string, CellStampEntry<ReactNode>>
  stampCache: Map<string, RowStampEntry>
  mountedRowKeys: Set<string>
  keptCols: [Set<string>, Set<string>]
}

const tableBodyCaches = new WeakMap<object, TableBodyCacheState>()

function getTableBodyCache(token: object): TableBodyCacheState {
  let state = tableBodyCaches.get(token)
  if (!state) {
    state = {
      rowCache: new Map(),
      cellCache: new Map(),
      stampCache: new Map(),
      mountedRowKeys: new Set(),
      keptCols: [new Set(), new Set()],
    }
    tableBodyCaches.set(token, state)
  }
  return state
}

export function prepareTableBodyWindow(
  token: object,
  items: VirtualItem[],
  nodes: TablePaintNode[],
  colKeys: string,
  layoutKeys: string[] | null,
  scrollDirection: ViewportScrollDirection,
) {
  const cache = getTableBodyCache(token)
  const liveRows = new Set<string>()
  const enteringRows: string[] = []
  const hadMounted = cache.mountedRowKeys.size > 0
  for (const item of items) {
    const node = nodes[item.index]
    const key = node?.key
    if (!key) continue
    liveRows.add(key)
    if (hadMounted && node.kind === 'row' && !cache.mountedRowKeys.has(key)) {
      enteringRows.push(key)
    }
  }
  const enterDelay = new Map<string, number>()
  if (enteringRows.length > 1 && scrollDirection !== 'idle') {
    for (let i = 0; i < enteringRows.length; i += 1) {
      const ms = directionalRowDelayMs(i, enteringRows.length, scrollDirection)
      if (ms > 0) enterDelay.set(enteringRows[i]!, ms)
    }
  }
  cache.mountedRowKeys = liveRows
  if (cache.rowCache.size > liveRows.size + 8) {
    for (const key of cache.rowCache.keys()) if (!liveRows.has(key)) cache.rowCache.delete(key)
    for (const key of cache.stampCache.keys()) if (!liveRows.has(key)) cache.stampCache.delete(key)
  }
  if (layoutKeys && layoutKeys.length) {
    const [older, prev] = cache.keptCols
    const cols = new Set(older)
    for (const key of prev) cols.add(key)
    for (const key of layoutKeys) cols.add(key)
    evictCellCache(cache.cellCache, liveRows, cols)
    cache.keptCols = [prev, new Set(layoutKeys)]
  }
  const windowKey = `${colKeys}\0${[...liveRows].join('\0')}`
  return { enterDelay, windowKey }
}

export function resolveTableBodyRow(
  token: object,
  params: {
    node: TablePaintNode
    colKeys: string
    pickMode: boolean
    activeRowId: string | null
    tagRev: number
    cellViewStamp: string
    actionStamp: string
    layoutNow: { pin: number; padLeft: number; padRight: number; keys: string[] } | null
    bag: TablePaintBag
    makePadLeft: (px: number) => ReactNode
    makePadRight: (px: number) => ReactNode
    makeFill: () => ReactNode
  },
): ReactNode {
  const cache = getTableBodyCache(token)
  const { node, colKeys, pickMode, activeRowId, tagRev, cellViewStamp, actionStamp, layoutNow, bag } = params
  const stamp = rowPaintStamp(node, cache.stampCache)
  const hit = cache.rowCache.get(node.key)
  let element: ReactNode
  if (
    hit &&
    hit.stamp === stamp &&
    hit.colKeys === colKeys &&
    hit.pickMode === pickMode &&
    hit.activeRowId === activeRowId &&
    hit.tagRev === tagRev &&
    hit.cellViewStamp === cellViewStamp &&
    hit.actionStamp === actionStamp
  ) {
    element = hit.element
  } else if (node.kind === 'row' && bag.renderCell && bag.renderRow && layoutNow) {
    const cells: ReactNode[] = []
    const rowObj = (node.row && typeof node.row === 'object' ? node.row : {}) as Record<string, unknown>
    const meta = `${rowMetaStamp(node, pickMode)}\0pin:${layoutNow.pin}`
    const compositeCells = bag.compositeCells
    const paint = (key: string) => {
      const id = `${node.key}\0${key}`
      const isTagCol = key === 'tag' || key === 'tags' || key.startsWith('tag:')
      const composite = key === 'actions' || isTagCol || Boolean(compositeCells?.has(key)) || !(key in rowObj)
      const viewStamp = bag.columnViewStamp?.(key) ?? ''
      const actPart = key === 'actions' && actionStamp ? `\0act:${actionStamp}` : ''
      const cellMeta = `${meta}${isTagCol ? `\0tag:${tagRev}` : ''}${viewStamp ? `\0view:${viewStamp}` : ''}${actPart}`
      const cached = cache.cellCache.get(id)
      if (isCellStampSame(cached, rowObj, key, cellMeta, stamp, composite)) return cached!.element
      const next = bag.renderCell!(node, key)
      cache.cellCache.set(id, makeCellStampEntry(rowObj, key, cellMeta, stamp, composite, next))
      return next
    }
    for (let i = 0; i < layoutNow.pin && i < layoutNow.keys.length; i += 1) cells.push(paint(layoutNow.keys[i]!))
    if (layoutNow.padLeft > 0) cells.push(params.makePadLeft(layoutNow.padLeft))
    for (let i = layoutNow.pin; i < layoutNow.keys.length; i += 1) cells.push(paint(layoutNow.keys[i]!))
    if (layoutNow.padRight > 0) cells.push(params.makePadRight(layoutNow.padRight))
    cells.push(params.makeFill())
    element = bag.renderRow(node, cells)
  } else {
    element = bag.renderNode(node)
  }
  cache.rowCache.set(node.key, {
    node,
    stamp,
    colKeys,
    pickMode,
    activeRowId,
    tagRev,
    cellViewStamp,
    actionStamp,
    element,
  })
  return element
}

type NativeTableCacheState = {
  stampCache: Map<string, RowStampEntry>
  portalCache: Map<string, { stamp: string; element: ReactNode }>
  mountedRowKeys: Set<string>
}

const nativeTableCaches = new WeakMap<object, NativeTableCacheState>()

function getNativeTableCache(token: object): NativeTableCacheState {
  let state = nativeTableCaches.get(token)
  if (!state) {
    state = {
      stampCache: new Map(),
      portalCache: new Map(),
      mountedRowKeys: new Set(),
    }
    nativeTableCaches.set(token, state)
  }
  return state
}

export function prepareNativeTableWindow(
  token: object,
  items: VirtualItem[],
  nodes: TablePaintNode[],
  colKeys: string,
  scrollDirection: ViewportScrollDirection,
) {
  const cache = getNativeTableCache(token)
  const liveRows = new Set<string>()
  const enteringRows: string[] = []
  const hadMounted = cache.mountedRowKeys.size > 0
  const rowNodesByKey = new Map<string, Extract<TablePaintNode, { kind: 'row' }>>()
  const structuralItems: Array<{ item: VirtualItem; node: Exclude<TablePaintNode, { kind: 'row' }> }> = []

  for (const item of items) {
    const node = nodes[item.index]
    if (!node) continue
    liveRows.add(node.key)
    if (node.kind === 'row') {
      rowNodesByKey.set(node.key, node)
      if (hadMounted && !cache.mountedRowKeys.has(node.key)) {
        enteringRows.push(node.key)
      }
    } else {
      structuralItems.push({ item, node })
    }
  }

  const enterDelay = new Map<string, number>()
  if (enteringRows.length > 1 && scrollDirection !== 'idle') {
    for (let i = 0; i < enteringRows.length; i += 1) {
      const ms = directionalRowDelayMs(i, enteringRows.length, scrollDirection)
      if (ms > 0) enterDelay.set(enteringRows[i]!, ms)
    }
  }
  cache.mountedRowKeys = liveRows
  if (cache.stampCache.size > liveRows.size + 16) {
    for (const key of cache.stampCache.keys()) if (!liveRows.has(key)) cache.stampCache.delete(key)
  }
  if (cache.portalCache.size > liveRows.size * 4 + 32) {
    for (const cacheKey of cache.portalCache.keys()) {
      const sep = cacheKey.indexOf('\0')
      const rowKey = sep >= 0 ? cacheKey.slice(0, sep) : cacheKey
      if (!liveRows.has(rowKey)) cache.portalCache.delete(cacheKey)
    }
  }
  const windowKey = `${colKeys}\0${[...liveRows].join('\0')}`
  return { rowNodesByKey, structuralItems, enterDelay, windowKey }
}

export function resolveNativePortalCell(
  token: object,
  params: {
    mountId: string
    colKey: string
    node: Extract<TablePaintNode, { kind: 'row' }>
    pickMode: boolean
    activeRowId: string | null
    tagRev: number
    cellViewStamp: string
    actionStamp: string
    columnViewStamp?: (colKey: string) => string
    renderPortal: (node: Extract<TablePaintNode, { kind: 'row' }>, colKey: string) => ReactNode
  },
): ReactNode {
  const cache = getNativeTableCache(token)
  const { mountId, colKey, node, pickMode, activeRowId, tagRev, cellViewStamp, actionStamp, columnViewStamp, renderPortal } = params
  const rowStamp = rowPaintStamp(node, cache.stampCache)
  const viewStamp = columnViewStamp?.(colKey) ?? ''
  const actPart = colKey === 'actions' ? actionStamp : ''
  const portalStamp = `${rowStamp}\0${rowMetaStamp(node, pickMode)}\0${activeRowId === String(node.row.id) ? 1 : 0}\0${tagRev}\0${cellViewStamp}\0${viewStamp}\0${actPart}`
  const hit = cache.portalCache.get(mountId)
  if (hit && hit.stamp === portalStamp) return hit.element
  const content = renderPortal(node, colKey)
  cache.portalCache.set(mountId, { stamp: portalStamp, element: content })
  return content
}
