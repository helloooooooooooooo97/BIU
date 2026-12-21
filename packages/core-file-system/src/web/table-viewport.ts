import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useVirtualizer, type Range } from '@tanstack/react-virtual'
import {
  isElementInInactivePane,
  isElementInResizingSplit,
  observePaneActive,
  subscribeSplitResizeEnd,
} from './inspector-pane-cost.ts'
import { tableVertScroller } from './table-drag-scroll.ts'
import { TABLE_VIEWPORT_OVERSCAN, tableRowFallbackPx } from './table-window.ts'

export type ViewportScrollDirection = 'idle' | 'forward' | 'backward'

export const VIEWPORT_IDLE_OVERSCAN = 12
export const VIEWPORT_TRAIL_OVERSCAN = 8
export const VIEWPORT_LEAD_OVERSCAN = 20

const ROW_STAGGER_STEP_MS = 14
const ROW_STAGGER_MAX_MS = 84

/** 顺着滚动方向为本帧新挂载行分配极短错峰延迟：下滑自上而下，上滑自下而上，首屏静止 0ms。 */
export function directionalRowDelayMs(
  orderIndex: number,
  batchSize: number,
  direction: ViewportScrollDirection,
): number {
  if (direction === 'idle' || batchSize <= 1) return 0
  const rank = direction === 'backward' ? Math.max(0, batchSize - 1 - orderIndex) : Math.max(0, orderIndex)
  return Math.min(rank * ROW_STAGGER_STEP_MS, ROW_STAGGER_MAX_MS)
}

/**
 * 参考 AG Grid rowBuffer 机制：永不在快滑中缩窄缓冲或用 rAF/startTransition 延后补行；
 * 静止时保持上下各 12 行（384px），滚动时在同一次同步渲染中将前进方向扩展到 20 行（640px）、反方向保留 8 行（256px）。
 */
export function extractDirectionalRange(
  range: Pick<Range, 'startIndex' | 'endIndex' | 'count'>,
  direction: ViewportScrollDirection,
): number[] {
  if (range.count <= 0) return []
  let before = VIEWPORT_IDLE_OVERSCAN
  let after = VIEWPORT_IDLE_OVERSCAN
  if (direction === 'forward') {
    before = VIEWPORT_TRAIL_OVERSCAN
    after = VIEWPORT_LEAD_OVERSCAN
  } else if (direction === 'backward') {
    before = VIEWPORT_LEAD_OVERSCAN
    after = VIEWPORT_TRAIL_OVERSCAN
  }
  const start = Math.max(0, range.startIndex - before)
  const end = Math.min(range.count - 1, range.endIndex + after)
  const arr: number[] = []
  for (let i = start; i <= end; i += 1) arr.push(i)
  return arr
}

type Node = { key: string; kind: string; row?: { id: string } }

/**
 * Lazy O(1)-init node lookup index for 100k-row tables:
 * avoids eagerly allocating two O(N) Maps on every `nodes` array change when no key/row lookup occurs.
 */
export class LazyNodeIndex {
  private readonly nodes: readonly Node[]
  private keyMap: Map<string, number> | null = null
  private rowMap: Map<string, number> | null = null

  constructor(nodes: readonly Node[]) {
    this.nodes = nodes
  }

  getByKey(key: string): number | undefined {
    if (!key) return undefined
    let map = this.keyMap
    if (!map) {
      map = new Map<string, number>()
      const list = this.nodes
      for (let i = 0; i < list.length; i += 1) {
        map.set(list[i]!.key, i)
      }
      this.keyMap = map
    }
    return map.get(key)
  }

  getByRowId(id: string): number | undefined {
    if (!id) return undefined
    let map = this.rowMap
    if (!map) {
      map = new Map<string, number>()
      const list = this.nodes
      for (let i = 0; i < list.length; i += 1) {
        const row = list[i]!.row
        if (row && !map.has(row.id)) map.set(row.id, i)
      }
      this.rowMap = map
    }
    return map.get(id)
  }
}

export function useTableViewport(options: {
  nodes: Node[]; wrapCells: boolean; resetKey: string; layoutKey: string; measureKey?: string
  tableRef: RefObject<HTMLTableElement | null>; wrapRef: RefObject<HTMLDivElement | null>
  retainedRowId?: string | null; retainedRowKey?: string | null; preserveMountedRows?: boolean
}) {
  const { nodes, tableRef, wrapRef } = options
  const [scroller, setScroller] = useState<HTMLElement | null>(null)
  const [geometry, setGeometry] = useState({ margin: 0, padding: 40 })
  const [interactedRow, setInteractedRow] = useState<string | null>(null)
  const scrollDirRef = useRef<ViewportScrollDirection>('idle')
  const lastStartRef = useRef(0)
  const interactedHistory = useMemo(() => new Set<string>(), [options.resetKey])
  const nodeIndex = useMemo(() => new LazyNodeIndex(nodes), [nodes])
  // The wrap belongs to the parent. Passive effects run after all DOM refs are attached.
  useEffect(() => {
    const wrap = wrapRef.current, table = tableRef.current
    const page = tableVertScroller(wrap)
    if (!wrap || !table || !page) return
    setScroller(page)
    let frame = 0
    let deferredByResize = false
    let hasMeasured = false
    let dirtyWhileHidden = false
    const measure = () => {
      frame = 0
      if (isElementInInactivePane(table)) {
        dirtyWhileHidden = true
        return
      }
      if (isElementInResizingSplit(table)) {
        deferredByResize = true
        return
      }
      hasMeasured = true
      dirtyWhileHidden = false
      const head = table.tHead?.offsetHeight ?? 37
      const pageRect = page.getBoundingClientRect(), tableRect = table.getBoundingClientRect()
      const toolbar = table.closest('.fsdb-main')?.querySelector<HTMLElement>(':scope > .tasks-toolbar')
      const margin = tableRect.top - pageRect.top - page.clientTop + page.scrollTop + table.clientTop + head
      const padding = head + (toolbar?.offsetHeight ?? 0) + 10
      setGeometry((prev) => Math.abs(prev.margin - margin) < 0.25 && prev.padding === padding ? prev : { margin, padding })
    }
    const schedule = () => {
      if (isElementInInactivePane(table)) {
        dirtyWhileHidden = true
        return
      }
      if (isElementInResizingSplit(table)) {
        deferredByResize = true
        return
      }
      if (!frame) frame = requestAnimationFrame(measure)
    }
    const retain = (event: Event) => {
      const target = event.target
      if (!(target instanceof Element)) return
      const row = target.closest<HTMLTableRowElement>('tr[data-record-id]')
      if (row && table.contains(row)) setInteractedRow(row.dataset.rowKey ?? row.dataset.recordId ?? null)
    }
    const lockInnerY = () => { if (wrap !== page && wrap.scrollTop) wrap.scrollTop = 0 }
    measure()
    const observer = new ResizeObserver(schedule)
    observer.observe(page); observer.observe(wrap)
    if (table.tHead) observer.observe(table.tHead)
    const content = page.querySelector(':scope > .app-pane-in')
    if (content) observer.observe(content)
    const stopPaneActive = observePaneActive(table, () => {
      if (!hasMeasured || dirtyWhileHidden) schedule()
    })
    const stopResizeEnd = subscribeSplitResizeEnd(() => {
      if (!deferredByResize) return
      deferredByResize = false
      schedule()
    })
    table.addEventListener('pointerdown', retain, true); table.addEventListener('focusin', retain)
    wrap.addEventListener('scroll', lockInnerY, { passive: true })
    page.addEventListener('animationend', schedule)
    return () => {
      cancelAnimationFrame(frame); observer.disconnect(); stopPaneActive(); stopResizeEnd()
      table.removeEventListener('pointerdown', retain, true); table.removeEventListener('focusin', retain)
      wrap.removeEventListener('scroll', lockInnerY); page.removeEventListener('animationend', schedule)
    }
  }, [tableRef, wrapRef])
  const rangeExtractor = useCallback((range: Range) => {
    const delta = range.startIndex - lastStartRef.current
    if (delta !== 0) {
      scrollDirRef.current = delta > 0 ? 'forward' : 'backward'
      lastStartRef.current = range.startIndex
    }
    const indices = new Set(extractDirectionalRange(range, scrollDirRef.current))
    const retained = options.retainedRowKey
      ? nodeIndex.getByKey(options.retainedRowKey)
      : options.retainedRowId
        ? nodeIndex.getByRowId(options.retainedRowId)
        : undefined
    if (retained != null) indices.add(retained)
    const interacted = interactedRow ? nodeIndex.getByKey(interactedRow) ?? nodeIndex.getByRowId(interactedRow) : undefined
    if (interacted != null) indices.add(interacted)
    const focused = document.activeElement
    if (focused instanceof Element && tableRef.current?.contains(focused)) {
      const row = focused.closest<HTMLTableRowElement>('tr[data-record-id]')
      const index = row?.dataset.rowKey
        ? nodeIndex.getByKey(row.dataset.rowKey)
        : nodeIndex.getByRowId(row?.dataset.recordId ?? '')
      if (index != null) indices.add(index)
    }
    if (options.preserveMountedRows) {
      if (interactedRow) {
        interactedHistory.delete(interactedRow)
        interactedHistory.add(interactedRow)
        while (interactedHistory.size > 8) {
          const oldest = interactedHistory.values().next().value
          if (oldest !== undefined) interactedHistory.delete(oldest)
          else break
        }
      }
      for (const key of interactedHistory) {
        const index = nodeIndex.getByKey(key) ?? nodeIndex.getByRowId(key)
        if (index != null) indices.add(index)
      }
    }
    return [...indices].sort((a, b) => a - b)
  }, [nodes, options.retainedRowId, options.retainedRowKey, options.preserveMountedRows, interactedRow, nodeIndex, tableRef, interactedHistory])
  const getScrollElement = useCallback(() => scroller, [scroller])
  const getItemKey = useCallback((index: number) => `${options.resetKey}\0${nodes[index]!.key}`, [nodes, options.resetKey])
  const estimateSize = useCallback(
    (index: number) =>
      nodes[index]?.kind === 'group-head'
        ? 33
        : nodes[index]?.kind === 'group-pager' || nodes[index]?.kind === 'summary'
          ? 32
          : tableRowFallbackPx(options.wrapCells),
    [nodes, options.wrapCells],
  )
  const virtualizer = useVirtualizer({ count: nodes.length, getScrollElement, getItemKey, estimateSize, rangeExtractor,
    overscan: TABLE_VIEWPORT_OVERSCAN, scrollMargin: geometry.margin, scrollPaddingStart: geometry.padding,
    initialRect: { width: 624, height: 560 },
  })
  // 非换行模式下所有行高固定（32px），禁用 scrollTop 反向修正，避免上滑进入未测量行时整表微跳闪烁；换行模式仍屏蔽 <2px 抖动。
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
    if (!options.wrapCells) return false
    if (Math.abs(delta) < 2) return false
    return item.start < (instance.scrollOffset ?? 0) + instance.options.scrollMargin
  }
  const current = useRef(virtualizer); current.current = virtualizer
  const previousLayout = useRef(options.layoutKey)
  useLayoutEffect(() => {
    if (previousLayout.current === options.layoutKey) return
    previousLayout.current = options.layoutKey
    current.current.measure()
    if (options.wrapCells) {
      tableRef.current?.querySelectorAll<HTMLTableRowElement>('tbody tr[data-index]').forEach(current.current.measureElement)
    }
  }, [options.layoutKey, options.wrapCells, tableRef])
  const previousMeasure = useRef(options.measureKey ?? '')
  useLayoutEffect(() => {
    const next = options.measureKey ?? ''
    if (previousMeasure.current === next) return
    previousMeasure.current = next
    if (!next) return
    tableRef.current?.querySelectorAll<HTMLTableRowElement>('tbody tr[data-index]').forEach(current.current.measureElement)
  }, [options.measureKey, tableRef])
  useEffect(() => {
    setInteractedRow(null)
    scrollDirRef.current = 'idle'
    lastStartRef.current = 0
  }, [options.resetKey])
  const revealRow = useCallback((id: string, rowKey?: string) => {
    const index = rowKey ? nodeIndex.getByKey(rowKey) : nodeIndex.getByRowId(id)
    if (index != null) current.current.scrollToIndex(index, { align: 'auto', behavior: 'auto' })
  }, [nodeIndex])
  return {
    virtualizer,
    items: virtualizer.getVirtualItems(),
    margin: geometry.margin,
    isScrolling: virtualizer.isScrolling,
    scrollDirection: scrollDirRef.current,
    revealRow,
  }
}
