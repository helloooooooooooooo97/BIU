import {
  isLayoutFrozen,
  subscribeLayoutPhase,
} from './terminal-write-queue.ts'

export const INACTIVE_STAGE_PANE_SELECTOR = '.inspector-stage-pane:not(.is-active)'

const SESSION_INSPECTOR_SELECTOR = '.inspector-split-leaf, .session-inspector'
const CONTAINER_QUERY_PADDING_BREAKPOINT_PX = 960
const MIN_FIT_COLS = 2
const MIN_FIT_ROWS = 1
const DEFAULT_SCROLLBAR_WIDTH = 14

export interface CachedCellMetrics {
  cellWidth: number
  cellHeight: number
  paddingX: number
  paddingY: number
  scrollbarWidth: number
  fontFamily: string
  fontSize: number
  lineHeight: number
}

export interface FitScheduleTerminalLike {
  cols: number
  rows: number
  element?: HTMLElement
  buffer?: {
    active?: {
      type?: string
      viewportY: number
      baseY: number
    }
  }
  scrollToBottom?: () => void
  options: {
    fontFamily?: string
    fontSize?: number
    lineHeight?: number
    scrollback?: number
    overviewRuler?: { width?: number }
  }
  _core?: {
    _renderService?: {
      dimensions?: {
        css?: {
          cell?: {
            width: number
            height: number
          }
        }
      }
    }
    _viewport?: {
      _latestYDisp?: number
      _sync?: (yDisp?: number) => void
      scrollToLine?: (line: number, disableSmoothScroll?: boolean) => void
    }
  }
}

export function isTerminalAtBottom(terminal: FitScheduleTerminalLike): boolean {
  const active = terminal.buffer?.active
  if (!active) return false
  if (active.type !== 'normal') return false
  return active.viewportY >= active.baseY
}

export function clearStaleViewportYDisp(terminal: FitScheduleTerminalLike): void {
  const viewport = terminal._core?._viewport
  if (!viewport) return
  viewport._latestYDisp = undefined
}

export function anchorTerminalToBottom(terminal: FitScheduleTerminalLike): void {
  const active = terminal.buffer?.active
  if (active && active.type !== undefined && active.type !== 'normal') return
  terminal.scrollToBottom?.()
  const viewport = terminal._core?._viewport
  if (viewport && active) {
    try {
      // Clear xterm 6's Viewport._latestYDisp before & after syncing so future
      // queueSync() / _sync() calls never reuse a stale pre-resize ydisp.
      viewport._latestYDisp = undefined
      viewport._sync?.(active.baseY)
      viewport.scrollToLine?.(active.baseY, true)
      viewport._latestYDisp = undefined
    } catch {
      /* ignore internal xterm viewport sync failures */
    }
  }
}

export interface FitScheduleAddonLike {
  fit(): void
  proposeDimensions?: () => { cols: number; rows: number } | undefined
}

export interface FitScheduleTarget {
  id: string
  container: HTMLElement
  terminal: FitScheduleTerminalLike
  fitAddon: FitScheduleAddonLike
  isActive: () => boolean
  isFocused: () => boolean
  onFitted?: (cols: number, rows: number) => void
  onBeforeFit?: () => void
}

interface RegisteredFitEntry {
  target: FitScheduleTarget
  dirty: boolean
  dirtyOrder: number
  forceNextFit: boolean
  lastWidth: number
  lastHeight: number
  lastInspectorWidth: number
  cachedMetrics: CachedCellMetrics | null
}

function measureInspectorWidth(container: HTMLElement, fallbackWidth: number): number {
  if (typeof container.closest === 'function') {
    const inspector = container.closest(SESSION_INSPECTOR_SELECTOR)
    if (inspector && inspector.clientWidth > 0) {
      return inspector.clientWidth
    }
  }
  return fallbackWidth
}

function scheduleAnimationFrame(cb: () => void): { id: number; kind: 'raf' | 'timeout' } {
  if (typeof requestAnimationFrame === 'function') {
    return { id: requestAnimationFrame(cb), kind: 'raf' }
  }
  return { id: Number(setTimeout(cb, 16)), kind: 'timeout' }
}

function cancelScheduledFrame(handle: { id: number; kind: 'raf' | 'timeout' }): void {
  if (handle.kind === 'raf' && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(handle.id)
  } else {
    clearTimeout(handle.id)
  }
}

function readCellMetrics(terminal: FitScheduleTerminalLike): CachedCellMetrics | null {
  const cell = terminal._core?._renderService?.dimensions?.css?.cell
  if (!cell || !(cell.width > 0) || !(cell.height > 0)) return null

  let paddingX = 0
  let paddingY = 0
  if (terminal.element && typeof getComputedStyle === 'function') {
    try {
      const style = getComputedStyle(terminal.element)
      const pt = Number.parseFloat(style.getPropertyValue('padding-top')) || 0
      const pb = Number.parseFloat(style.getPropertyValue('padding-bottom')) || 0
      const pl = Number.parseFloat(style.getPropertyValue('padding-left')) || 0
      const pr = Number.parseFloat(style.getPropertyValue('padding-right')) || 0
      paddingX = pl + pr
      paddingY = pt + pb
    } catch {
      /* ignore */
    }
  }

  const scrollbarWidth =
    terminal.options.scrollback === 0
      ? 0
      : (terminal.options.overviewRuler?.width ?? DEFAULT_SCROLLBAR_WIDTH)

  return {
    cellWidth: cell.width,
    cellHeight: cell.height,
    paddingX,
    paddingY,
    scrollbarWidth,
    fontFamily: String(terminal.options.fontFamily ?? ''),
    fontSize: Number(terminal.options.fontSize ?? 0),
    lineHeight: Number(terminal.options.lineHeight ?? 0),
  }
}

function fontMatchesMetrics(terminal: FitScheduleTerminalLike, metrics: CachedCellMetrics): boolean {
  return (
    metrics.fontFamily === String(terminal.options.fontFamily ?? '') &&
    metrics.fontSize === Number(terminal.options.fontSize ?? 0) &&
    metrics.lineHeight === Number(terminal.options.lineHeight ?? 0)
  )
}

function computeGridFromCache(
  width: number,
  height: number,
  metrics: CachedCellMetrics,
): { cols: number; rows: number } {
  const availableWidth = Math.max(0, width - metrics.paddingX - metrics.scrollbarWidth)
  const availableHeight = Math.max(0, height - metrics.paddingY)
  return {
    cols: Math.max(MIN_FIT_COLS, Math.floor(availableWidth / metrics.cellWidth)),
    rows: Math.max(MIN_FIT_ROWS, Math.floor(availableHeight / metrics.cellHeight)),
  }
}

function isTargetHidden(target: FitScheduleTarget): boolean {
  if (!target.isActive()) return true
  if (typeof target.container.closest === 'function') {
    if (target.container.closest(INACTIVE_STAGE_PANE_SELECTOR)) return true
  }
  return false
}

/**
 * Global staggered terminal fit scheduler.
 * Processes at most 1 dirty terminal per animation frame (prioritizing focused/active visible
 * terminals first), defers hidden/inactive terminals until activated, caches cell metrics to
 * avoid redundant fit storms, and listens to `biu:layout-phase` / `biu:split-resize-end`.
 */
export class TerminalFitScheduler {
  private readonly entries = new Map<string, RegisteredFitEntry>()
  private pendingFrame: { id: number; kind: 'raf' | 'timeout' } | null = null
  private dirtySeq = 0
  private unsubscribePhase: (() => void) | null = null

  constructor() {
    this.ensureSubscribed()
  }

  private ensureSubscribed(): void {
    if (this.unsubscribePhase) return
    this.unsubscribePhase = subscribeLayoutPhase((phase) => {
      if (phase === 'settled' || phase === 'idle') {
        this.scheduleFlush()
      }
    })
  }

  register(target: FitScheduleTarget): () => void {
    this.ensureSubscribed()
    const entry: RegisteredFitEntry = {
      target,
      dirty: false,
      dirtyOrder: 0,
      forceNextFit: true,
      lastWidth: -1,
      lastHeight: -1,
      lastInspectorWidth: -1,
      cachedMetrics: null,
    }
    this.entries.set(target.id, entry)
    return () => {
      this.unregister(target.id)
    }
  }

  unregister(id: string): void {
    this.entries.delete(id)
    if (this.entries.size === 0) {
      this.cancelPendingFrame()
    }
  }

  isDirty(id: string): boolean {
    return Boolean(this.entries.get(id)?.dirty)
  }

  getCachedMetrics(id: string): CachedCellMetrics | null {
    return this.entries.get(id)?.cachedMetrics ?? null
  }

  invalidateMetrics(id: string): void {
    const entry = this.entries.get(id)
    if (!entry) return
    entry.cachedMetrics = null
    entry.forceNextFit = true
  }

  /**
   * Marks a terminal as needing a fit.
   * When `defer` is true (or layout is frozen / terminal hidden), no rAF is scheduled yet;
   * it will be flushed staggered once layout settles or the terminal becomes active.
   */
  markDirty(id: string, options: { defer?: boolean; force?: boolean } = {}): void {
    const entry = this.entries.get(id)
    if (!entry) return
    entry.dirty = true
    entry.dirtyOrder = ++this.dirtySeq
    if (options.force) {
      entry.forceNextFit = true
      entry.cachedMetrics = null
    }
    if (options.defer) return
    if (isTargetHidden(entry.target) || isLayoutFrozen(entry.target.container)) return
    this.scheduleFlush()
  }

  /**
   * Called when a hidden/inactive terminal becomes active.
   * Schedules a fit on the next animation frame (marking dirty if never fitted or size changed).
   */
  activate(id: string, options: { force?: boolean } = {}): void {
    const entry = this.entries.get(id)
    if (!entry) return
    const width = entry.target.container.clientWidth
    const height = entry.target.container.clientHeight
    const inspectorWidth = measureInspectorWidth(entry.target.container, width)
    const sizeChanged =
      width !== entry.lastWidth ||
      height !== entry.lastHeight ||
      inspectorWidth !== entry.lastInspectorWidth
    if (options.force || entry.dirty || entry.lastWidth < 0 || sizeChanged) {
      entry.dirty = true
      entry.dirtyOrder = ++this.dirtySeq
      if (options.force) {
        entry.forceNextFit = true
      }
      if (!isTargetHidden(entry.target) && !isLayoutFrozen(entry.target.container)) {
        this.scheduleFlush()
      }
    }
  }

  /**
   * Performs an immediate synchronous fit ONLY for initial mount when active, visible, and unfrozen.
   * If hidden or frozen, marks the terminal dirty so it is deferred cleanly.
   */
  fitImmediateIfReady(id: string): boolean {
    const entry = this.entries.get(id)
    if (!entry) return false
    if (isTargetHidden(entry.target) || isLayoutFrozen(entry.target.container)) {
      entry.dirty = true
      entry.dirtyOrder = ++this.dirtySeq
      return false
    }
    return this.executeFit(entry)
  }

  scheduleFlush(): void {
    if (this.pendingFrame !== null) return
    if (!this.pickNextEligibleEntry()) return
    this.pendingFrame = scheduleAnimationFrame(() => {
      this.pendingFrame = null
      this.flushOneFrame()
    })
  }

  private cancelPendingFrame(): void {
    if (this.pendingFrame !== null) {
      cancelScheduledFrame(this.pendingFrame)
      this.pendingFrame = null
    }
  }

  private pickNextEligibleEntry(): RegisteredFitEntry | null {
    let best: RegisteredFitEntry | null = null
    let bestFocused = false

    for (const entry of this.entries.values()) {
      if (!entry.dirty) continue
      if (isTargetHidden(entry.target)) continue
      if (isLayoutFrozen(entry.target.container)) continue

      const focused = entry.target.isFocused()
      if (!best) {
        best = entry
        bestFocused = focused
        continue
      }
      if (focused && !bestFocused) {
        best = entry
        bestFocused = true
        continue
      }
      if (focused === bestFocused && entry.dirtyOrder < best.dirtyOrder) {
        best = entry
      }
    }

    return best
  }

  private flushOneFrame(): void {
    const next = this.pickNextEligibleEntry()
    if (!next) return

    this.executeFit(next)

    // Process at most 1 dirty terminal per animation frame; stagger any remaining dirty terminals.
    if (this.pickNextEligibleEntry()) {
      this.scheduleFlush()
    }
  }

  private executeFit(entry: RegisteredFitEntry): boolean {
    const { target } = entry
    const width = target.container.clientWidth
    const height = target.container.clientHeight
    if (width < 16 || height < 16) {
      entry.dirty = false
      return false
    }

    target.onBeforeFit?.()

    if (entry.cachedMetrics && !fontMatchesMetrics(target.terminal, entry.cachedMetrics)) {
      entry.cachedMetrics = null
      entry.forceNextFit = true
    }

    const inspectorWidth = measureInspectorWidth(target.container, width)

    // Fast path: if we have cached cell metrics and container query padding is stable,
    // skip fitAddon.fit() when the resulting (cols, rows) grid is unchanged.
    // `@container inspector-pane (max-width: 960px)` applies to the nearest
    // `.inspector-split-leaf` (or `.session-inspector` fallback), so padding stays
    // constant whenever that container remains > 960px or unchanged.
    const paddingStable =
      (inspectorWidth > CONTAINER_QUERY_PADDING_BREAKPOINT_PX &&
        entry.lastInspectorWidth > CONTAINER_QUERY_PADDING_BREAKPOINT_PX) ||
      (entry.lastInspectorWidth >= 0 && inspectorWidth === entry.lastInspectorWidth)

    if (!entry.forceNextFit && entry.cachedMetrics && paddingStable) {
      const projected = computeGridFromCache(width, height, entry.cachedMetrics)
      if (projected.cols === target.terminal.cols && projected.rows === target.terminal.rows) {
        entry.dirty = false
        entry.lastWidth = width
        entry.lastHeight = height
        entry.lastInspectorWidth = inspectorWidth
        target.onFitted?.(target.terminal.cols, target.terminal.rows)
        return true
      }
    }

    entry.dirty = false
    entry.forceNextFit = false
    const wasAtBottom = isTerminalAtBottom(target.terminal)
    try {
      target.fitAddon.fit()
    } catch {
      return false
    }

    // xterm 6.0.0 Viewport does not clear _latestYDisp on buffer resize; clear it
    // unconditionally (both at-bottom and scrolled-up) so scrollTop stays synced with ydisp.
    clearStaleViewportYDisp(target.terminal)

    if (wasAtBottom) {
      anchorTerminalToBottom(target.terminal)
    }

    entry.lastWidth = width
    entry.lastHeight = height
    entry.lastInspectorWidth = inspectorWidth
    entry.cachedMetrics = readCellMetrics(target.terminal)
    target.onFitted?.(target.terminal.cols, target.terminal.rows)
    return true
  }

  /** Resets all state for unit tests. */
  resetForTests(): void {
    this.cancelPendingFrame()
    this.entries.clear()
    this.dirtySeq = 0
  }

  dispose(): void {
    this.resetForTests()
    this.unsubscribePhase?.()
    this.unsubscribePhase = null
  }
}

export const terminalFitScheduler = new TerminalFitScheduler()
