import {
  cloneElement,
  createContext,
  isValidElement,
  lazy,
  memo,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { useLocale } from '@biu/public-i18n/react'
import type { VirtualItem } from '@tanstack/react-virtual'
import type { DbRecord } from '@biu/type-file-system'
import { colWidthStyle } from './saved-view.ts'
import { usePinnedTableHead } from './pinned-table-head.ts'
import { useTableColumnViewport } from './table-column-viewport.ts'
import { useTableViewport, type ViewportScrollDirection } from './table-viewport.ts'
import {
  NOOP_STORE_SUBSCRIBE,
  prepareNativeTableWindow,
  prepareTableBodyWindow,
  resolveNativePortalCell,
  resolveTableBodyRow,
  rowPaintStamp,
  useSyncWindowedLayoutRefs,
} from './table-ref-helpers.ts'
export { rowPaintStamp } from './table-ref-helpers.ts'
import {
  TABLE_ROW_PX,
  TABLE_VIEWPORT_OVERSCAN,
  padColBox,
  tableColWidthVar,
  tableColumnWidth,
  type TableColumnSlice,
} from './table-window.ts'
export { padColBox } from './table-window.ts'
import {
  getNativeTitleHandler,
  NativeRowPool,
  type NativeCellDescribe,
  type NativePoolFrame,
  type NativePoolRowInput,
  type NativeTitleAction,
  type NativeTitleActionHandler,
  type PortalCellMount,
} from './table-native-pool.ts'
import { cancelRecordPrefetch, prefetchRecordNow, scheduleRecordPrefetch } from './record-prefetch.ts'
import { subscribeTags, tagCatalogRevision } from './tag-catalog.ts'

const LazyNativeEmojiBoard = lazy(() =>
  import('@biu/biu-ui/emoji-board').then((m) => ({ default: m.RecordEmojiBoard })),
)
import {
  isElementInResizingSplit,
  subscribeSplitResizeEnd,
} from './inspector-pane-cost.ts'

const subscribeTagCatalog = (fn: () => void) => subscribeTags(undefined, fn)

export type TablePaintNode =
  | { kind: 'empty'; key: string }
  | { kind: 'group-head'; key: string; groupKey: string; label: string; count: number; folded?: boolean }
  | { kind: 'row'; key: string; keyPrefix: string; row: DbRecord; depth: number; hasKids: boolean; kidCount: number; rowNumber?: number; fold?: boolean; treeOn?: boolean }
  | { kind: 'group-pager'; key: string; groupKey: string; count: number; pageIndex: number; pageSize?: number }
  | { kind: 'summary'; key: string; rows: DbRecord[]; stamp: string; partial?: boolean }

export type TablePaintBag = {
  colSpan: number
  error: string
  renderNode: (node: TablePaintNode) => ReactNode
  /** 行壳。单元格由 renderCell 按列缓存，横滚只补新列。 */
  renderRow?: (node: TablePaintNode, cells: ReactNode) => ReactNode
  renderCell?: (node: TablePaintNode, colKey: string) => ReactNode
  /** AG Grid 风格原生 DOM 行池：描述单元格是否走原生直绘或 React Portal。 */
  describeNativeCell?: (node: Extract<TablePaintNode, { kind: 'row' }>, colKey: string) => NativeCellDescribe | null
  /** Portal 单元格内部 React 内容（直接挂载到原生行池复用的 <td> 内）。 */
  renderPortalCellContent?: (node: Extract<TablePaintNode, { kind: 'row' }>, colKey: string) => ReactNode
  /** 写入原生 <tr> 的附加 data-* 属性（如 recordPick）。 */
  recordPickAttrs?: (row: DbRecord) => Record<string, string>
  /** 原生可写布尔单元格点击切换回调。 */
  onNativeBoolToggle?: (rowId: string, colKey: string) => void
  /** 原生标题单元格委托动作回调（open / split / tree-toggle / emoji）。 */
  onNativeTitleAction?: NativeTitleActionHandler
  /** 调试/压测钩子：暴露当前 NativeRowPool 实例以读取复用统计。 */
  onPoolReady?: (pool: NativeRowPool | null) => void
  /** 需要按整行 stamp 失效的复合列（如 actions、tag:*、自定义 chrome.cells） */
  compositeCells?: ReadonlySet<string>
  /** 每列属性沙箱视图版本戳，变化时仅重绘对应列单元格。 */
  columnViewStamp?: (colKey: string) => string
  revealRow?: (id: string, rowKey?: string) => void
  revealColumn?: (key: string) => void
  paintSelection?: () => void
}

export type TableChromeBag = {
  paintHeadTh: (col: { key: string }) => ReactNode
  onPointerDown: ComponentProps<'table'>['onPointerDown']
  onPointerMove: ComponentProps<'table'>['onPointerMove']
  onClick: (event: { target: EventTarget | null; currentTarget: EventTarget; clientX: number; clientY: number }) => void
  onKeyDown?: (event: ReactKeyboardEvent<HTMLTableElement>) => void
  onMouseOver: ComponentProps<'table'>['onMouseOver']
  onContextMenu?: ComponentProps<'table'>['onContextMenu']
}

export type TableCheckStore = {
  subscribe: (listener: () => void) => () => void
  getVersion: () => number
  hasPicked: () => boolean
  renderHead: () => ReactNode
  renderRow: (id: string) => ReactNode
}

const TABLE_PAINT_REF: RefObject<TablePaintBag> = {
  current: { colSpan: 1, error: '', renderNode: () => null },
}

export const TablePaintCtx = createContext<RefObject<TablePaintBag>>(TABLE_PAINT_REF)

const NOOP_SUBSCRIBE = () => () => {}
const ZERO_VERSION = () => 0

type CheckSlot = { kind: 'head' | 'gap' | 'row'; id?: string; top: number; h: number }

function rowTopInTable(table: HTMLTableElement, tr: HTMLTableRowElement) {
  if (tr.dataset.rowTop != null) {
    const y = Number(tr.dataset.rowTop)
    if (Number.isFinite(y)) return (table.tHead?.offsetHeight ?? 0) + y + table.clientTop
  }
  let top = tr.offsetTop
  let parent = tr.offsetParent
  while (parent instanceof HTMLElement && parent !== table && table.contains(parent)) {
    top += parent.offsetTop + parent.clientTop
    parent = parent.offsetParent
  }
  return top + table.clientTop
}

export function measureTableCheckSlots(table: HTMLTableElement): CheckSlot[] | null {
  if (!table.offsetHeight) return null
  const next: CheckSlot[] = []
  const head = table.tHead?.rows[0]
  if (head && head.offsetHeight > 0) next.push({ kind: 'head', top: 0, h: head.offsetHeight })
  const rows = table.tBodies[0]?.rows
  if (rows) {
    for (let i = 0; i < rows.length; i += 1) {
      const tr = rows[i]!
      if (
        tr.classList.contains('fsdb-table-pad') ||
        tr.classList.contains('fsdb-group-row') ||
        tr.classList.contains('fsdb-group-pager') ||
        tr.classList.contains('fsdb-summary-row')
      ) {
        continue
      }
      const id = tr.dataset.recordId
      if (!id) continue
      const h = tr.offsetHeight
      if (h <= 0) continue
      next.push({ kind: 'row', id, top: rowTopInTable(table, tr), h })
    }
  }
  return next
}

export const TableCheckRail = memo(function TableCheckRail({
  tableRef,
  stackRef,
  stageRef,
  hoverRef,
  items,
  nodes,
  margin,
  isScrolling: _isScrolling = false,
  forceLive,
  paintCheckHover,
  renderHead,
  renderRow,
  checkStore,
}: {
  tableRef: RefObject<HTMLTableElement | null>
  stackRef: RefObject<HTMLDivElement | null>
  stageRef: RefObject<HTMLDivElement | null>
  hoverRef: RefObject<string | 'head' | null>
  items: VirtualItem[]
  nodes: TablePaintNode[]
  margin: number
  isScrolling?: boolean
  forceLive: boolean
  paintCheckHover: (next: string | 'head' | null, force?: boolean) => void
  renderHead: () => ReactNode
  renderRow: (id: string) => ReactNode
  checkStore?: TableCheckStore
}) {
  const [live, setLive] = useState(false)
  const [headHeight, setHeadHeight] = useState(37)
  // Subscribe to pick store locally so checkbox toggles never force WindowedTable to re-render.
  const checkVersion = useSyncExternalStore(
    checkStore ? checkStore.subscribe : NOOP_SUBSCRIBE,
    checkStore ? checkStore.getVersion : ZERO_VERSION,
    ZERO_VERSION,
  )
  const active = live || forceLive || (checkVersion >= 0 && Boolean(checkStore?.hasPicked()))

  useEffect(() => {
    const stage = stageRef.current
    if (!stage || live) return
    const arm = () => setLive(true)
    stage.addEventListener('mouseenter', arm)
    return () => stage.removeEventListener('mouseenter', arm)
  }, [live, stageRef])

  // Track thead height passively via ResizeObserver (zero synchronous offsetHeight/offsetTop reads on scroll).
  useEffect(() => {
    if (!active) return
    const thead = tableRef.current?.tHead
    if (!thead || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const box = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect?.height ?? 0
      const next = Math.round(box)
      if (next > 0) setHeadHeight((prev) => (prev === next ? prev : next))
    })
    ro.observe(thead)
    return () => {
      ro.disconnect()
    }
  }, [active, tableRef])

  // Derive checkbox rail positions directly from TanStack virtualizer row metrics (zero forced layout reflow).
  const checkSlots = useMemo<CheckSlot[]>(() => {
    if (!active) return []
    const slots: CheckSlot[] = [{ kind: 'head', top: 0, h: headHeight }]
    for (const item of items) {
      const node = nodes[item.index]
      if (!node || node.kind !== 'row') continue
      const top = headHeight + Math.max(0, Math.round(item.start - margin))
      const h = Math.max(1, Math.round(item.size))
      slots.push({ kind: 'row', id: String(node.row.id), top, h })
    }
    return slots
  }, [active, headHeight, items, margin, nodes])

  useLayoutEffect(() => {
    paintCheckHover(hoverRef.current, true)
  }, [checkSlots, hoverRef, paintCheckHover])

  const drawHead = checkStore ? checkStore.renderHead : renderHead
  const drawRow = checkStore ? checkStore.renderRow : renderRow
  // 显式把 checkVersion 绑定进 slot 渲染表达式，防止 React 19 Compiler 按稳定引用
  // [checkSlots, drawHead, drawRow] 缓存整棵勾选栏 JSX 而忽略外部 checkStore 变更。
  const renderedSlots =
    checkVersion >= 0
      ? checkSlots.map((slot, index) => (
          <div
            key={slot.kind === 'row' ? `${slot.id}-${index}` : `${slot.kind}-${index}`}
            className={`fsdb-check-slot${slot.kind === 'head' ? ' is-head' : ''}`}
            data-check={slot.kind === 'head' ? 'head' : slot.id}
            style={slot.kind === 'head' ? { height: slot.h } : { top: slot.top, height: slot.h }}
            onMouseEnter={() => {
              if (slot.kind === 'head') paintCheckHover('head')
              else if (slot.id) paintCheckHover(slot.id)
            }}
          >
            {slot.kind === 'head' ? drawHead() : null}
            {slot.kind === 'row' && slot.id ? drawRow(slot.id) : null}
          </div>
        ))
      : null

  return (
    <div className="fsdb-check-rail" data-testid="fsdb-check-rail">
      <div className="fsdb-check-stack" ref={stackRef} data-check-version={checkVersion}>
        {renderedSlots}
      </div>
    </div>
  )
})

const PinnedCheckHead = memo(function PinnedCheckHead({
  checkStore,
  renderHead,
}: {
  checkStore?: TableCheckStore
  renderHead: () => ReactNode
}) {
  const checkVersion = useSyncExternalStore(
    checkStore ? checkStore.subscribe : NOOP_SUBSCRIBE,
    checkStore ? checkStore.getVersion : ZERO_VERSION,
    ZERO_VERSION,
  )
  const content = checkVersion >= 0 ? (checkStore ? checkStore.renderHead() : renderHead()) : null
  return (
    <div className="fsdb-pinned-head-check" data-check-version={checkVersion}>
      {content}
    </div>
  )
})

type TableBodyProps = {
  nodes: TablePaintNode[]
  items: VirtualItem[]
  margin: number
  totalSize: number
  measureRow?: (row: HTMLTableRowElement | null) => void
  colSpan: number
  colKeys: string
  error: string
  pickMode: boolean
  activeRowId: string | null
  cellViewStamp?: string
  actionStamp?: string
  scrollDirection?: ViewportScrollDirection
}

export function columnLayout(colKeys: string) {
  const split = colKeys.split('\0')
  const meta = split[0]?.split(':') ?? []
  if (meta.length !== 3) return null
  const pin = Number(meta[0])
  const padLeft = Number(meta[1])
  const padRight = Number(meta[2])
  if (![pin, padLeft, padRight].every(Number.isFinite)) return null
  return { pin, padLeft, padRight, keys: split.slice(1).filter(Boolean) }
}

export function windowedColumnsOf<T>(columns: T[], colWindow: TableColumnSlice) {
  const next = columns.slice(0, colWindow.pin)
  for (let i = colWindow.start; i < colWindow.end; i += 1) next.push(columns[i]!)
  return next
}

/** 1px rules at each column edge, so a fast scroll shows the grid instead of a blank slab. */
export function padColumnRules(widths: number[]) {
  let edge = 0
  const layers: string[] = []
  for (const width of widths) {
    edge += Math.max(0, Math.round(width))
    if (edge <= 0) continue
    layers.push(`linear-gradient(to right,transparent ${edge - 1}px,var(--fsdb-pad-line) ${edge - 1}px,var(--fsdb-pad-line) ${edge}px,transparent ${edge}px)`)
  }
  return layers.join(',')
}

const TableBody = memo(function TableBody({ nodes, items, margin, totalSize, measureRow, colSpan: _colSpan, colKeys, pickMode, activeRowId, cellViewStamp = '', actionStamp = '', scrollDirection = 'idle' }: TableBodyProps) {
  const locale = useLocale()
  const paintRef = useContext(TablePaintCtx)
  const bag = useSyncExternalStore(NOOP_STORE_SUBSCRIBE, () => paintRef.current, () => paintRef.current)
  const tagRev = useSyncExternalStore(subscribeTagCatalog, tagCatalogRevision, tagCatalogRevision)
  // 同一行数据保持同一份元素。列表刷新会换成新对象，但内容没变就不再画。
  // 单元格按字段值粒度缓存：改一个单元格只重画该格，横滚只创建新进入窗口的列。
  const [cacheToken] = useState(() => ({}))
  const paintedWindow = useRef('')
  const layout = columnLayout(colKeys)
  const { enterDelay, windowKey } = prepareTableBodyWindow(
    cacheToken,
    items,
    nodes,
    colKeys,
    layout?.keys ?? null,
    scrollDirection,
  )
  useLayoutEffect(() => {
    if (paintedWindow.current === windowKey) return
    paintedWindow.current = windowKey
    paintRef.current.paintSelection?.()
  }, [paintRef, windowKey])
  const padRow = items.find((item) => item.size > 1)?.size ?? TABLE_ROW_PX
  const emptyOnly = nodes.length === 1 && nodes[0]?.kind === 'empty'
  const layoutNow = layout
  const children: ReactNode[] = []
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx]!
    const node = nodes[item.index]
    if (!node) continue
    const top = Math.max(0, Math.round(item.start - margin))
    const element = resolveTableBodyRow(cacheToken, {
      node,
      colKeys,
      pickMode,
      activeRowId,
      tagRev,
      cellViewStamp: `${cellViewStamp}\0${locale}`,
      actionStamp,
      layoutNow,
      bag,
      makePadLeft: (px) => <td key="pad-left" className="fsdb-col-pad" aria-hidden style={padColBox(px)} />,
      makePadRight: (px) => <td key="pad-right" className="fsdb-col-pad" aria-hidden style={padColBox(px)} />,
      makeFill: () => <td key="fill" className="fsdb-col-fill" aria-hidden />,
    })
    const delayMs = enterDelay.get(node.key) ?? 0
    children.push(isValidElement(element) ? cloneElement(element as ReactElement<ComponentProps<'tr'>>, {
      key: node.key,
      'data-index': item.index,
      ...(emptyOnly ? {} : { 'data-row-top': String(top) }),
      ...(measureRow ? { ref: measureRow } : {}),
      style: {
        ...(element.props as ComponentProps<'tr'>).style,
        ...(emptyOnly ? {} : { transform: `translate3d(0, ${top}px, 0)` }),
        ...(delayMs > 0 ? ({ '--fsdb-row-delay': `${delayMs}ms` } as unknown as CSSProperties) : {}),
      },
    } as ComponentProps<'tr'>) : element)
  }
  return (
    <tbody
      className={`fsdb-grid-body${emptyOnly ? ' is-empty' : ''}`}
      style={
        emptyOnly
          ? undefined
          : ({ height: `${Math.max(0, Math.round(totalSize))}px`, '--fsdb-pad-row': `${padRow}px` } as CSSProperties)
      }
    >
      {children}
    </tbody>
  )
})

function nativeSpecStamp(describe: NativeCellDescribe): string {
  const spec = describe.spec
  if (spec.kind === 'text') return `t\0${spec.text}`
  if (spec.kind === 'bool') return `b\0${spec.on ? 1 : 0}${spec.writable ? 1 : 0}`
  if (spec.kind === 'title') {
    const scopePart = spec.shareScope ? `${spec.shareScope.tone}\0${spec.shareScope.tip}` : ''
    const rolePart = spec.shareRole ? `${spec.shareRole.tone}\0${spec.shareRole.tip}` : ''
    return `T\0${spec.label}\0${spec.emoji ?? ''}\0${spec.iconKind}\0${spec.active ? 1 : 0}\0${spec.treeOn ? 1 : 0}\0${spec.depth}\0${spec.hasKids ? 1 : 0}\0${spec.collapsed ? 1 : 0}\0${spec.prefetchPath ?? ''}\0${scopePart}\0${rolePart}`
  }
  if (spec.kind === 'tags') {
    if (!spec.items.length) return 'g\0'
    let out = 'g'
    for (let i = 0; i < spec.items.length; i += 1) {
      const it = spec.items[i]!
      out += `\x01${it.id}\0${it.label}\0${it.tone}`
    }
    return out
  }
  return 'p'
}

function samePortalMounts(a: PortalCellMount[], b: PortalCellMount[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.id !== b[i]!.id || a[i]!.host !== b[i]!.host) return false
  }
  return true
}

const NativeTableBody = memo(function NativeTableBody({
  nodes,
  items,
  margin,
  totalSize,
  colKeys,
  pickMode,
  activeRowId,
  cellViewStamp = '',
  actionStamp = '',
  scrollDirection = 'idle',
}: TableBodyProps) {
  const locale = useLocale()
  const paintRef = useContext(TablePaintCtx)
  const bag = useSyncExternalStore(NOOP_STORE_SUBSCRIBE, () => paintRef.current, () => paintRef.current)
  const tagRev = useSyncExternalStore(subscribeTagCatalog, tagCatalogRevision, tagCatalogRevision)

  const poolBodyRef = useRef<HTMLTableSectionElement | null>(null)
  const overlayBodyRef = useRef<HTMLTableSectionElement | null>(null)
  const poolRef = useRef<NativeRowPool | null>(null)
  const [cacheToken] = useState(() => ({}))
  const paintedWindow = useRef('')
  const prevPortalsRef = useRef<PortalCellMount[]>([])
  const [portals, setPortals] = useState<PortalCellMount[]>([])
  const [emojiPicker, setEmojiPicker] = useState<{
    rowId: string
    anchor: HTMLElement
    value: string
    resourcePath?: string
  } | null>(null)

  const layout = columnLayout(colKeys)
  const { rowNodesByKey, structuralItems, enterDelay, windowKey } = prepareNativeTableWindow(
    cacheToken,
    items,
    nodes,
    colKeys,
    scrollDirection,
  )
  const structuralRows: ReactNode[] = []
  for (let i = 0; i < structuralItems.length; i += 1) {
    const { item, node } = structuralItems[i]!
    const top = Math.max(0, Math.round(item.start - margin))
    const element = bag.renderNode(node)
    if (isValidElement(element)) {
      structuralRows.push(
        cloneElement(element as ReactElement<ComponentProps<'tr'>>, {
          key: node.key,
          'data-index': item.index,
          'data-row-top': String(top),
          style: {
            ...(element.props as ComponentProps<'tr'>).style,
            transform: `translate3d(0, ${top}px, 0)`,
          },
        } as ComponentProps<'tr'>),
      )
    }
  }

  const frame: NativePoolFrame = {
    rows: [],
    pinCount: layout?.pin ?? 0,
    padLeft: layout?.padLeft ?? 0,
    padRight: layout?.padRight ?? 0,
    visibleColKeys: layout?.keys ?? [],
  }

  if (layout && bag.describeNativeCell) {
    for (let idx = 0; idx < items.length; idx += 1) {
      const item = items[idx]!
      const node = nodes[item.index]
      if (!node || node.kind !== 'row') continue
      const top = Math.max(0, Math.round(item.start - margin))
      const rowId = String(node.row.id)
      const cells: NativePoolRowInput['cells'] = []
      for (let c = 0; c < layout.keys.length; c += 1) {
        const colKey = layout.keys[c]!
        const described = bag.describeNativeCell(node, colKey)
        if (!described) continue
        cells.push({
          colKey,
          stamp: nativeSpecStamp(described),
          describe: described,
        })
      }
      frame.rows.push({
        key: node.key,
        index: item.index,
        top,
        recordId: rowId,
        active: activeRowId != null && rowId === activeRowId,
        delayMs: enterDelay.get(node.key) ?? 0,
        pickAttrs: bag.recordPickAttrs?.(node.row),
        cells,
      })
    }
  }

  useLayoutEffect(() => {
    const tbody = poolBodyRef.current
    const overlay = overlayBodyRef.current
    if (!tbody || !overlay) return
    const syncOverlayTop = () => {
      const topPx = `${tbody.offsetTop}px`
      if (overlay.style.top !== topPx) overlay.style.top = topPx
    }
    syncOverlayTop()
    const thead = tbody.parentElement?.querySelector('thead')
    if (!thead || typeof ResizeObserver === 'undefined') return
    let deferredByResize = false
    const onResize = () => {
      if (isElementInResizingSplit(thead)) {
        deferredByResize = true
        return
      }
      syncOverlayTop()
    }
    const observer = new ResizeObserver(onResize)
    observer.observe(thead)
    const stopResizeEnd = subscribeSplitResizeEnd(() => {
      if (!deferredByResize) return
      deferredByResize = false
      syncOverlayTop()
    })
    return () => {
      observer.disconnect()
      stopResizeEnd()
    }
  }, [])

  useLayoutEffect(() => {
    const tbody = poolBodyRef.current
    if (!tbody) return
    let pool = poolRef.current
    if (!pool) {
      pool = new NativeRowPool(tbody)
      poolRef.current = pool
      paintRef.current.onPoolReady?.(pool)
    }
    const nextPortals = pool.sync(frame)
    if (!samePortalMounts(prevPortalsRef.current, nextPortals)) {
      prevPortalsRef.current = nextPortals
      setPortals((prev) => (samePortalMounts(prev, nextPortals) ? prev : nextPortals))
    }
    if (paintedWindow.current !== windowKey) {
      paintedWindow.current = windowKey
      paintRef.current.paintSelection?.()
    }
    // 明确列出帧输入依赖，避免 setPortals(nextPortals) 触发的二次 render 重复执行 pool.sync。
  }, [nodes, items, margin, colKeys, activeRowId, pickMode, cellViewStamp, tagRev, scrollDirection, locale])

  useLayoutEffect(() => {
    return () => {
      poolRef.current?.destroy()
      poolRef.current = null
      prevPortalsRef.current = []
      paintRef.current.onPoolReady?.(null)
    }
  }, [paintRef])

  const padRow = items.find((item) => item.size > 1)?.size ?? TABLE_ROW_PX
  const totalPx = Math.max(0, Math.round(totalSize))
  const renderPortal = bag.renderPortalCellContent

  return (
    <>
      <tbody
        ref={poolBodyRef}
        className="fsdb-grid-body"
        style={{ height: `${totalPx}px`, '--fsdb-pad-row': `${padRow}px` } as CSSProperties}
        onPointerDown={(event) => {
          const target = event.target as Element | null
          if (!target) return
          if (target.closest('button.tasks-tree-toggle, button.fsdb-table-emoji-btn')) {
            event.stopPropagation()
            return
          }
          const host = target.closest<HTMLElement>('.fsdb-title-host[data-prefetch-path]')
          const prefetchPath = host?.dataset.prefetchPath
          if (prefetchPath) prefetchRecordNow(prefetchPath)
        }}
        onMouseOver={(event) => {
          const target = event.target as Element | null
          const host = target?.closest<HTMLElement>('.fsdb-title-host[data-prefetch-path]')
          const prefetchPath = host?.dataset.prefetchPath
          if (!prefetchPath) return
          const related = event.relatedTarget as Node | null
          if (related && host.contains(related)) return
          scheduleRecordPrefetch(prefetchPath)
        }}
        onMouseOut={(event) => {
          const target = event.target as Element | null
          const host = target?.closest<HTMLElement>('.fsdb-title-host[data-prefetch-path]')
          const prefetchPath = host?.dataset.prefetchPath
          if (!prefetchPath) return
          const related = event.relatedTarget as Node | null
          if (related && host.contains(related)) return
          cancelRecordPrefetch(prefetchPath)
        }}
        onClick={(event) => {
          const target = event.target as Element | null
          if (!target) return
          const titleActBtn = target.closest<HTMLElement>('[data-native-title-action]')
          if (titleActBtn) {
            const tr = titleActBtn.closest<HTMLTableRowElement>('tr[data-record-id]')
            const rowId = tr?.dataset.recordId
            const action = titleActBtn.dataset.nativeTitleAction as NativeTitleAction | undefined
            if (!rowId || !action) return
            event.stopPropagation()
            if (action === 'emoji') {
              const glyph = titleActBtn.querySelector<HTMLElement>('.fsdb-record-emoji')
              const host = titleActBtn.closest<HTMLElement>('.fsdb-title-host')
              const currentVal = glyph?.textContent ?? ''
              const resourcePath = host?.dataset.prefetchPath || undefined
              setEmojiPicker((prev) =>
                prev && prev.rowId === rowId
                  ? null
                  : { rowId, anchor: titleActBtn, value: currentVal, resourcePath },
              )
              return
            }
            const handler =
              paintRef.current.onNativeTitleAction ?? getNativeTitleHandler(paintRef.current.describeNativeCell)
            handler?.(rowId, action, { anchor: titleActBtn })
            return
          }
          const btn = target.closest('button.fsdb-boolbtn[data-native-bool="1"]')
          if (!btn) return
          const td = btn.closest<HTMLTableCellElement>('td[data-col-key]')
          const tr = btn.closest<HTMLTableRowElement>('tr[data-record-id]')
          const rowId = tr?.dataset.recordId
          const colKey = td?.dataset.colKey
          if (!rowId || !colKey) return
          event.stopPropagation()
          paintRef.current.onNativeBoolToggle?.(rowId, colKey)
        }}
      />
      <tbody
        ref={overlayBodyRef}
        className="fsdb-grid-overlay"
      >
        {structuralRows}
        {renderPortal
          ? portals.map((mount) => {
              const node = rowNodesByKey.get(mount.rowKey)
              if (!node) return null
              const content = resolveNativePortalCell(cacheToken, {
                mountId: mount.id,
                colKey: mount.colKey,
                node,
                pickMode,
                activeRowId,
                tagRev,
                cellViewStamp,
                actionStamp,
                columnViewStamp: bag.columnViewStamp,
                renderPortal,
              })
              return createPortal(content, mount.host, mount.id)
            })
          : null}
      </tbody>
      {emojiPicker ? (
        <Suspense fallback={null}>
          <LazyNativeEmojiBoard
            anchor={emojiPicker.anchor}
            value={emojiPicker.value}
            resourcePath={emojiPicker.resourcePath}
            onPick={(next) => {
              const handler =
                paintRef.current.onNativeTitleAction ?? getNativeTitleHandler(paintRef.current.describeNativeCell)
              handler?.(emojiPicker.rowId, 'emoji', { emoji: next })
              setEmojiPicker(null)
            }}
            onClear={() => {
              const handler =
                paintRef.current.onNativeTitleAction ?? getNativeTitleHandler(paintRef.current.describeNativeCell)
              handler?.(emojiPicker.rowId, 'emoji', { emoji: '' })
              setEmojiPicker(null)
            }}
            onClose={() => setEmojiPicker(null)}
          />
        </Suspense>
      ) : null}
    </>
  )
})

export type WindowedTableProps = {
  columns: { key: string }[]
  columnWidths: Record<string, number>
  columnPinCount: number
  wrapCells: boolean
  truncateCells: boolean
  resizingCol: string | null
  nodes: TablePaintNode[]
  error: string
  pickMode: boolean
  resetKey: string
  forceLiveChecks: boolean
  checkLayoutExtra: string
  paintRef: RefObject<TablePaintBag>
  chromeRef: RefObject<TableChromeBag>
  colWindowRef: RefObject<TableColumnSlice>
  tableRef: RefObject<HTMLTableElement | null>
  wrapRef: RefObject<HTMLDivElement | null>
  stageRef: RefObject<HTMLDivElement | null>
  checkStackRef: RefObject<HTMLDivElement | null>
  checkHoverRef: RefObject<string | 'head' | null>
  paintCheckHover: (next: string | 'head' | null, force?: boolean) => void
  renderCheckHead: () => ReactNode
  renderCheckRow: (id: string) => ReactNode
  checkStore?: TableCheckStore
  onVisibleRange?: (start: number, end: number) => void
  activeRowId: string | null
  cellViewStamp?: string
  actionStamp?: string
  frozen?: boolean
  retainedRowId?: string | null
  retainedRowKey?: string | null
  retainedColumnKey?: string | null
  preserveMountedRows?: boolean
}

export const WindowedTable = memo(function WindowedTable({
  columns,
  columnWidths,
  columnPinCount,
  wrapCells,
  truncateCells,
  resizingCol,
  nodes,
  error,
  pickMode,
  resetKey,
  forceLiveChecks,
  paintRef,
  chromeRef,
  colWindowRef,
  tableRef,
  wrapRef,
  stageRef,
  checkStackRef,
  checkHoverRef,
  paintCheckHover,
  renderCheckHead,
  renderCheckRow,
  checkStore,
  onVisibleRange,
  activeRowId,
  cellViewStamp,
  actionStamp,
  frozen: _frozen = false,
  retainedRowId,
  retainedRowKey,
  retainedColumnKey,
  preserveMountedRows,
}: WindowedTableProps) {
  const pinnedHead = usePinnedTableHead(tableRef, wrapRef)
  const dockedViewportRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (dockedViewportRef.current && wrapRef.current) dockedViewportRef.current.scrollLeft = wrapRef.current.scrollLeft
  }, [pinnedHead, wrapRef])
  const layoutKey = useMemo(
    () => JSON.stringify([columns.map((col) => col.key), wrapCells, truncateCells]),
    [columns, wrapCells, truncateCells],
  )
  const measureKey = useMemo(
    () => (wrapCells && !resizingCol ? JSON.stringify(columnWidths) : ''),
    [wrapCells, resizingCol, columnWidths],
  )
  const { virtualizer, items, margin, isScrolling, scrollDirection, revealRow } = useTableViewport({
    nodes,
    wrapCells,
    resetKey,
    layoutKey,
    measureKey,
    tableRef,
    wrapRef,
    retainedRowId,
    retainedRowKey,
    preserveMountedRows,
  })
  const columnPx = useMemo(
    () => columns.map((col, index) => tableColumnWidth(col.key, columnWidths[col.key], index < columnPinCount)),
    [columnPinCount, columnWidths, columns],
  )
  const columnKeys = useMemo(() => columns.map((col) => col.key), [columns])
  const { slice: colWindow, revealColumn } = useTableColumnViewport({
    keys: columnKeys, widths: columnPx, pinCount: columnPinCount, resetKey, wrapCells,
    tableRef, wrapRef, retainedKey: retainedColumnKey, resizingKey: resizingCol, preserveMounted: preserveMountedRows,
  })
  const windowedColumns = useMemo(() => windowedColumnsOf(columns, colWindow), [colWindow, columns])
  const tableColSpan = Math.max(
    windowedColumns.length + (colWindow.padLeft > 0 ? 1 : 0) + (colWindow.padRight > 0 ? 1 : 0) + 1,
    1,
  )
  useSyncWindowedLayoutRefs(paintRef, colWindowRef, tableColSpan, colWindow)
  useLayoutEffect(() => {
    paintRef.current.revealRow = revealRow
    paintRef.current.revealColumn = revealColumn
  }, [paintRef, revealColumn, revealRow])
  const paintedTablePx = useMemo(() => {
    let sum = Math.max(0, colWindow.padLeft) + Math.max(0, colWindow.padRight)
    for (let i = 0; i < colWindow.pin; i += 1) sum += columnPx[i] || 0
    for (let i = colWindow.start; i < colWindow.end; i += 1) sum += columnPx[i] || 0
    return Math.max(sum, 1)
  }, [colWindow.end, colWindow.padLeft, colWindow.padRight, colWindow.pin, colWindow.start, columnPx])
  const padCols = useMemo(() => {
    const widths: number[] = []
    for (let i = 0; i < colWindow.pin; i += 1) widths.push(columnPx[i] || 0)
    if (colWindow.padLeft > 0) widths.push(colWindow.padLeft)
    for (let i = colWindow.start; i < colWindow.end; i += 1) widths.push(columnPx[i] || 0)
    if (colWindow.padRight > 0) widths.push(colWindow.padRight)
    return padColumnRules(widths)
  }, [colWindow.end, colWindow.padLeft, colWindow.padRight, colWindow.pin, colWindow.start, columnPx])
  const rangeStart = virtualizer.range?.startIndex ?? 0
  const rangeEnd = virtualizer.range ? Math.min(nodes.length, virtualizer.range.endIndex + TABLE_VIEWPORT_OVERSCAN + 1) : 0
  useEffect(() => { onVisibleRange?.(rangeStart, rangeEnd) }, [onVisibleRange, rangeStart, rangeEnd])
  const measureRow = useCallback((node: HTMLTableRowElement | null) => virtualizer.measureElement(node), [virtualizer])
  const paintBag = useSyncExternalStore(NOOP_STORE_SUBSCRIBE, () => paintRef.current, () => paintRef.current)
  const chrome = useSyncExternalStore(NOOP_STORE_SUBSCRIBE, () => chromeRef.current, () => chromeRef.current)
  const paintedColStyle = (index: number) => colWidthStyle(columnPx[index]) ?? padColBox(columnPx[index] || 72)
  const colWidthVars = useMemo(() => {
    const vars: Record<string, string> = {}
    for (let i = 0; i < columns.length; i += 1) {
      vars[tableColWidthVar(columns[i]!.key)] = `${columnPx[i] || 72}px`
    }
    return vars
  }, [columnPx, columns])

  const [checkRailHost, setCheckRailHost] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    setCheckRailHost(stageRef.current?.closest<HTMLElement>('.tasks-table-shell') ?? null)
  }, [stageRef])
  const checkRailNode = (
    <TableCheckRail
      tableRef={tableRef}
      stackRef={checkStackRef}
      stageRef={stageRef}
      hoverRef={checkHoverRef}
      items={items}
      nodes={nodes}
      margin={margin}
      isScrolling={isScrolling}
      forceLive={forceLiveChecks}
      paintCheckHover={paintCheckHover}
      renderHead={renderCheckHead}
      renderRow={renderCheckRow}
      checkStore={checkStore}
    />
  )

  return (
    <div className="tasks-table-stage" ref={stageRef} onMouseLeave={checkRailHost ? undefined : () => paintCheckHover(null)}>
      {pinnedHead ? createPortal(
        <div className="fsdb-pinned-head-shell" style={{ width: pinnedHead.width }}>
          <PinnedCheckHead checkStore={checkStore} renderHead={renderCheckHead} />
          <div className="fsdb-pinned-head-viewport" ref={dockedViewportRef} style={{ width: pinnedHead.width }}
            onScroll={(event) => { if (wrapRef.current) wrapRef.current.scrollLeft = event.currentTarget.scrollLeft }}
            onWheel={(event) => { if (event.deltaX && wrapRef.current) wrapRef.current.scrollLeft += event.deltaX }}>
            <div className="fsdb-pinned-head-stage" style={{ width: `${pinnedHead.tableWidth}px` }}>
              <table
                className="tasks-table is-cols-fixed is-grid fsdb-pinned-head-table"
                style={{ ...colWidthVars, width: pinnedHead.tableWidth, '--fsdb-pin-title': `${columnPx[0] || 240}px` } as CSSProperties}
              >
                <colgroup>
                  {columns.slice(0, colWindow.pin).map((col, index) => <col key={col.key} data-col-key={col.key} style={paintedColStyle(index)} />)}
                  {colWindow.padLeft > 0 ? <col key="pad-left" style={padColBox(colWindow.padLeft)} /> : null}
                  {columns.slice(colWindow.start, colWindow.end).map((col, index) => <col key={col.key} data-col-key={col.key} style={paintedColStyle(colWindow.start + index)} />)}
                  {colWindow.padRight > 0 ? <col key="pad-right" style={padColBox(colWindow.padRight)} /> : null}
                  <col key="fill" className="fsdb-col-fill" />
                </colgroup>
                <thead><tr>
                  {columns.slice(0, colWindow.pin).map((col) => chrome.paintHeadTh(col))}
                  {colWindow.padLeft > 0 ? <th key="pad-left" className="fsdb-col-pad" aria-hidden style={padColBox(colWindow.padLeft)} /> : null}
                  {columns.slice(colWindow.start, colWindow.end).map((col) => chrome.paintHeadTh(col))}
                  {colWindow.padRight > 0 ? <th key="pad-right" className="fsdb-col-pad" aria-hidden style={padColBox(colWindow.padRight)} /> : null}
                  <th key="fill" className="fsdb-col-fill" aria-hidden />
                </tr></thead>
              </table>
            </div>
          </div>
        </div>, pinnedHead.host,
      ) : null}
      {checkRailHost ? createPortal(checkRailNode, checkRailHost) : checkRailNode}
      <table
        ref={tableRef}
        tabIndex={0}
        className={`tasks-table${wrapCells ? ' is-wrap' : ''} is-cols-fixed is-grid${truncateCells ? ' is-truncate' : ''}${resizingCol ? ' is-col-resize' : ''}`}
        style={
          {
            ...colWidthVars,
            minWidth: `${paintedTablePx}px`,
            outline: 'none',
            '--fsdb-table-px': `${paintedTablePx}px`,
            '--fsdb-pin-title': `${columnPx[0] || 240}px`,
            ...(padCols ? { '--fsdb-pad-cols': padCols } : {}),
          } as CSSProperties
        }
        onPointerDown={(event) => chromeRef.current.onPointerDown?.(event)}
        onPointerMove={(event) => chromeRef.current.onPointerMove?.(event)}
        onClick={(event) => chromeRef.current.onClick?.(event)}
        onKeyDown={(event) => chromeRef.current.onKeyDown?.(event)}
        onMouseOver={(event) => chromeRef.current.onMouseOver?.(event)}
        onContextMenu={(event) => chromeRef.current.onContextMenu?.(event)}
      >
        <colgroup>
          {columns.slice(0, colWindow.pin).map((col, index) => (
            <col key={col.key} data-col-key={col.key} style={paintedColStyle(index)} />
          ))}
          {colWindow.padLeft > 0 ? <col key="pad-left" style={padColBox(colWindow.padLeft)} /> : null}
          {columns.slice(colWindow.start, colWindow.end).map((col, index) => (
            <col key={col.key} data-col-key={col.key} style={paintedColStyle(colWindow.start + index)} />
          ))}
          {colWindow.padRight > 0 ? <col key="pad-right" style={padColBox(colWindow.padRight)} /> : null}
          <col key="fill" className="fsdb-col-fill" />
        </colgroup>
        <thead>
          <tr>
            {columns.slice(0, colWindow.pin).map((col) => chrome.paintHeadTh(col))}
            {colWindow.padLeft > 0 ? <th key="pad-left" className="fsdb-col-pad" aria-hidden style={padColBox(colWindow.padLeft)} /> : null}
            {columns.slice(colWindow.start, colWindow.end).map((col) => chrome.paintHeadTh(col))}
            {colWindow.padRight > 0 ? <th key="pad-right" className="fsdb-col-pad" aria-hidden style={padColBox(colWindow.padRight)} /> : null}
            <th key="fill" className="fsdb-col-fill" aria-hidden />
          </tr>
        </thead>
        <TablePaintCtx.Provider value={paintRef}>
          {paintBag.describeNativeCell &&
          paintBag.renderPortalCellContent &&
          !wrapCells &&
          !(nodes.length === 1 && nodes[0]?.kind === 'empty') ? (
            <NativeTableBody
              nodes={nodes}
              items={items}
              margin={margin}
              totalSize={virtualizer.getTotalSize()}
              colSpan={tableColSpan}
              colKeys={`${colWindow.pin}:${colWindow.padLeft}:${colWindow.padRight}\0${windowedColumns.map((col) => col.key).join('\0')}`}
              error={error}
              pickMode={pickMode}
              activeRowId={activeRowId}
              cellViewStamp={cellViewStamp}
              actionStamp={actionStamp}
              scrollDirection={scrollDirection}
            />
          ) : (
            <TableBody
              nodes={nodes}
              items={items}
              margin={margin}
              totalSize={virtualizer.getTotalSize()}
              measureRow={wrapCells ? measureRow : undefined}
              colSpan={tableColSpan}
              colKeys={`${colWindow.pin}:${colWindow.padLeft}:${colWindow.padRight}\0${windowedColumns.map((col) => col.key).join('\0')}`}
              error={error}
              pickMode={pickMode}
              activeRowId={activeRowId}
              cellViewStamp={cellViewStamp}
              actionStamp={actionStamp}
              scrollDirection={scrollDirection}
            />
          )}
        </TablePaintCtx.Provider>
      </table>
    </div>
  )
})
