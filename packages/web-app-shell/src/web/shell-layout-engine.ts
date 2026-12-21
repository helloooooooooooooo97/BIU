import {
  emitAppEvent,
  LAYOUT_PHASE_EVENT,
  SPLIT_RESIZE_END_EVENT,
  type LayoutPhase,
  type LayoutPhaseEventDetail,
} from '@biu/web-client/app-events'
import {
  allocateShellColumns,
  applyShellColumnCssVars,
  clampSidebarWidth,
  INSPECTOR_MAX,
  INSPECTOR_MIN,
  INSPECTOR_OVERLAY_FULL_BELOW,
  publishShellLayout,
  SIDEBAR_MIN,
  sidebarColumnWidth,
  type ShellColumns,
} from './chat-overlay.ts'

export {
  LAYOUT_PHASE_EVENT,
  SPLIT_RESIZE_END_EVENT,
  type LayoutPhase,
  type LayoutPhaseEventDetail,
}
export type LayoutDragKind = 'column' | 'window' | 'split'
export type ColumnDragAxis = 'sidebar' | 'inspector'

export const LAYOUT_DRAG_CLASS: Record<LayoutDragKind, string> = {
  column: 'is-resizing',
  window: 'is-window-resizing',
  split: 'is-split-resizing',
}

interface ScheduledFrame {
  id: number
  isTimeout: boolean
}

function scheduleRaf(cb: () => void): ScheduledFrame {
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    return { id: window.requestAnimationFrame(cb), isTimeout: false }
  }
  return { id: globalThis.setTimeout(cb, 0) as unknown as number, isTimeout: true }
}

function cancelScheduledRaf(handle: ScheduledFrame | null): void {
  if (!handle) return
  if (handle.isTimeout) {
    globalThis.clearTimeout(handle.id)
  } else if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(handle.id)
  }
}

/**
 * Pure TypeScript layout phase state machine (`'idle' | 'dragging' | 'settled'`).
 * Coordinates `.is-resizing`, `.is-window-resizing`, and `.is-split-resizing` DOM classes
 * imperatively without React re-renders, emits `biu:layout-phase` on transitions, and emits
 * `biu:split-resize-end` once when returning to `settled` / `idle`.
 */
export class LayoutPhaseController {
  private phase: LayoutPhase = 'idle'
  private readonly activeKinds = new Map<LayoutDragKind, HTMLElement | null>()
  private idleFrame: ScheduledFrame | null = null
  private settleFrame: ScheduledFrame | null = null

  getPhase(): LayoutPhase {
    return this.phase
  }

  isDragging(): boolean {
    return this.activeKinds.size > 0 || this.phase === 'dragging'
  }

  isKindActive(kind: LayoutDragKind): boolean {
    return this.activeKinds.has(kind)
  }

  begin(kind: LayoutDragKind, el?: HTMLElement | null): boolean {
    this.cancelPendingFrames()
    const prevEl = this.activeKinds.get(kind) ?? null
    const targetEl = el !== undefined ? el : prevEl
    if (prevEl && prevEl !== targetEl) {
      prevEl.classList.remove(LAYOUT_DRAG_CLASS[kind])
    }
    if (targetEl) {
      targetEl.classList.add(LAYOUT_DRAG_CLASS[kind])
    }
    const wasActive = this.activeKinds.has(kind)
    this.activeKinds.set(kind, targetEl)
    this.transition('dragging')
    return !wasActive
  }

  syncClass(kind: LayoutDragKind, el: HTMLElement | null): void {
    if (!this.activeKinds.has(kind)) return
    const prevEl = this.activeKinds.get(kind) ?? null
    if (prevEl && prevEl !== el) {
      prevEl.classList.remove(LAYOUT_DRAG_CLASS[kind])
    }
    this.activeKinds.set(kind, el)
    if (el) {
      el.classList.add(LAYOUT_DRAG_CLASS[kind])
    }
  }

  end(kind: LayoutDragKind, el?: HTMLElement | null): boolean {
    const prevEl = this.activeKinds.get(kind) ?? null
    const className = LAYOUT_DRAG_CLASS[kind]
    if (el) el.classList.remove(className)
    if (prevEl && prevEl !== el) prevEl.classList.remove(className)

    if (!this.activeKinds.has(kind)) {
      return false
    }
    this.activeKinds.delete(kind)

    if (this.activeKinds.size === 0) {
      this.cancelPendingFrames()
      this.transition('settled')
      this.emitSplitResizeEnd()
      this.scheduleIdleTransition()
    }
    return true
  }

  /**
   * Coalesces instant 0ms panel toggles (sidebar/inspector/chat collapse & expand) onto the
   * next animation frame so terminals refit cleanly once after layout commits.
   */
  scheduleLayoutSettled(): void {
    if (this.activeKinds.size > 0) return
    this.cancelPendingFrames()
    this.settleFrame = scheduleRaf(() => {
      this.settleFrame = null
      if (this.activeKinds.size > 0) return
      this.transition('settled')
      this.emitSplitResizeEnd()
      this.scheduleIdleTransition()
    })
  }

  dispose(): void {
    this.cancelPendingFrames()
    for (const [kind, el] of this.activeKinds) {
      el?.classList.remove(LAYOUT_DRAG_CLASS[kind])
    }
    this.activeKinds.clear()
    this.phase = 'idle'
  }

  private cancelPendingFrames(): void {
    if (this.idleFrame) {
      cancelScheduledRaf(this.idleFrame)
      this.idleFrame = null
    }
    if (this.settleFrame) {
      cancelScheduledRaf(this.settleFrame)
      this.settleFrame = null
    }
  }

  private scheduleIdleTransition(): void {
    if (this.idleFrame) {
      cancelScheduledRaf(this.idleFrame)
      this.idleFrame = null
    }
    this.idleFrame = scheduleRaf(() => {
      this.idleFrame = null
      if (this.activeKinds.size === 0 && this.phase === 'settled') {
        this.transition('idle')
      }
    })
  }

  private transition(next: LayoutPhase): void {
    if (this.phase === next) return
    this.phase = next
    emitAppEvent(LAYOUT_PHASE_EVENT, { phase: next })
  }

  private emitSplitResizeEnd(): void {
    emitAppEvent(SPLIT_RESIZE_END_EVENT)
  }
}

export const sharedLayoutPhaseController = new LayoutPhaseController()

export interface ShellLayoutEngineState {
  viewportWidth: number
  leftPane: boolean
  sidebarWidth: number
  sidebarCollapsed: boolean
  inspectorOpen: boolean
  inspectorWidth: number
  chatCollapsed: boolean
}

export interface ShellLayoutEngineCallbacks {
  onSidebarCollapsedChange?: (collapsed: boolean) => void
  onPersistSidebar?: (width: number, collapsed: boolean) => void
  onPersistInspectorWidth?: (width: number) => void
  onStructuralBreakpointChange?: (viewportWidth: number, cols: ShellColumns) => void
}

export interface ShellLayoutEngineOptions {
  initialState: ShellLayoutEngineState
  phaseController?: LayoutPhaseController
  windowResizeDebounceMs?: number
  callbacks?: ShellLayoutEngineCallbacks
}

const DEFAULT_WINDOW_RESIZE_DEBOUNCE_MS = 160

/**
 * Pure TypeScript imperative engine for the outer three-column AppShell layout.
 * Owns CSS custom properties (`--sidebar-col`, `--sidebar-flyout-width`, `--inspector-width`,
 * `--center-col`), rAF-coalesced drag updates, deduplicated `pointerup` teardown, and
 * window resize debouncing with zero React re-renders during drag.
 */
export class ShellLayoutEngine {
  private shellEl: HTMLElement | null = null
  private lastPaintedEl: HTMLElement | null = null
  private lastPaintedKey = ''
  private readonly phaseController: LayoutPhaseController
  private readonly windowResizeDebounceMs: number
  private callbacks: ShellLayoutEngineCallbacks
  private state: ShellLayoutEngineState
  private paintedCols: ShellColumns
  private activeAxis: ColumnDragAxis | null = null
  private pendingDrag: { sidebar?: number; inspector?: number } = {}
  private dragFrame: ScheduledFrame | null = null
  private pendingWindowWidth: number | null = null
  private windowResizeFrame: ScheduledFrame | null = null
  private windowResizeTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: ShellLayoutEngineOptions) {
    this.phaseController = options.phaseController ?? sharedLayoutPhaseController
    this.windowResizeDebounceMs = options.windowResizeDebounceMs ?? DEFAULT_WINDOW_RESIZE_DEBOUNCE_MS
    this.callbacks = options.callbacks ?? {}
    this.state = { ...options.initialState }
    this.paintedCols = this.computeColumns()
  }

  setCallbacks(callbacks: ShellLayoutEngineCallbacks): void {
    this.callbacks = callbacks
  }

  attach(el: HTMLElement | null): void {
    this.shellEl = el
    if (!el) return
    this.paintColumns(this.paintedCols)
    this.phaseController.syncClass('column', el)
    this.phaseController.syncClass('window', el)
  }

  getState(): Readonly<ShellLayoutEngineState> {
    return this.state
  }

  getColumns(): Readonly<ShellColumns> {
    return this.paintedCols
  }

  getPhase(): LayoutPhase {
    return this.phaseController.getPhase()
  }

  isColumnDragging(): boolean {
    return this.activeAxis !== null
  }

  isWindowResizing(): boolean {
    return this.phaseController.isKindActive('window')
  }

  isDragging(): boolean {
    return this.isColumnDragging() || this.phaseController.isDragging()
  }

  syncFromReact(patch: {
    leftPane: boolean
    inspectorOpen: boolean
    chatCollapsed: boolean
    sidebarCollapsed: boolean
    viewportWidth?: number
  }): ShellColumns {
    this.state.leftPane = patch.leftPane
    this.state.inspectorOpen = patch.inspectorOpen
    this.state.chatCollapsed = patch.chatCollapsed

    if (this.activeAxis === null) {
      this.state.sidebarCollapsed = patch.sidebarCollapsed
      if (patch.viewportWidth != null && !this.isWindowResizing()) {
        this.state.viewportWidth = patch.viewportWidth
      }
      const cols = this.computeColumns()
      this.paintColumns(cols)
    } else {
      this.paintColumns(this.paintedCols)
      this.phaseController.syncClass('column', this.shellEl)
    }

    this.phaseController.syncClass('window', this.shellEl)
    return this.paintedCols
  }

  paintImmediate(
    patch: Partial<ShellLayoutEngineState>,
    opts?: { publish?: boolean; scheduleSettle?: boolean },
  ): ShellColumns {
    const prevCols = this.paintedCols
    if (patch.leftPane !== undefined) this.state.leftPane = patch.leftPane
    if (patch.inspectorOpen !== undefined) this.state.inspectorOpen = patch.inspectorOpen
    if (patch.chatCollapsed !== undefined) this.state.chatCollapsed = patch.chatCollapsed
    if (patch.sidebarCollapsed !== undefined) this.state.sidebarCollapsed = patch.sidebarCollapsed
    if (patch.sidebarWidth !== undefined) {
      const clamped = clampSidebarWidth(patch.sidebarWidth)
      if (clamped >= SIDEBAR_MIN) this.state.sidebarWidth = clamped
    }
    if (patch.inspectorWidth !== undefined) {
      this.state.inspectorWidth = Math.min(INSPECTOR_MAX, Math.max(INSPECTOR_MIN, Math.round(patch.inspectorWidth)))
    }
    if (patch.viewportWidth !== undefined) {
      this.state.viewportWidth = patch.viewportWidth
    } else if (typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0) {
      this.state.viewportWidth = window.innerWidth
    }

    const cols = this.computeColumns()
    this.paintColumns(cols)
    if (opts?.publish !== false) {
      if (cols.left !== prevCols.left) {
        emitAppEvent('biu:shell-sidebar-width', cols.left)
      }
      publishShellLayout(cols)
    }
    if (opts?.scheduleSettle) {
      this.phaseController.scheduleLayoutSettled()
    }
    return cols
  }

  setInspectorWidth(width: number, opts?: { scheduleSettle?: boolean }): number {
    const next = Math.min(INSPECTOR_MAX, Math.max(INSPECTOR_MIN, Math.round(width)))
    this.state.inspectorWidth = next
    const cols = this.computeColumns()
    this.paintColumns(cols)
    publishShellLayout(cols)
    if (opts?.scheduleSettle !== false) {
      this.phaseController.scheduleLayoutSettled()
    }
    return next
  }

  scheduleLayoutSettled(): void {
    this.phaseController.scheduleLayoutSettled()
  }

  beginColumnDrag(axis: ColumnDragAxis): boolean {
    if (this.activeAxis === axis) return false
    this.activeAxis = axis
    this.pendingDrag = {}
    this.phaseController.begin('column', this.shellEl)
    return true
  }

  updateColumnDrag(patch: { sidebar?: number; inspector?: number }): void {
    if (this.activeAxis === null) {
      if (patch.sidebar != null) this.beginColumnDrag('sidebar')
      else if (patch.inspector != null) this.beginColumnDrag('inspector')
    }
    Object.assign(this.pendingDrag, patch)
    if (this.dragFrame) return
    this.dragFrame = scheduleRaf(() => {
      this.dragFrame = null
      this.flushPendingDrag()
    })
  }

  endColumnDrag(patch?: { sidebar?: number; inspector?: number }): boolean {
    const axis = this.activeAxis
    if (axis === null) {
      if (!patch || (patch.sidebar == null && patch.inspector == null)) {
        return false
      }
      return this.applyProgrammaticResize(patch)
    }

    if (this.dragFrame) {
      cancelScheduledRaf(this.dragFrame)
      this.dragFrame = null
    }

    const cols = this.flushPendingDrag(patch)
    this.activeAxis = null

    if (patch?.sidebar != null || axis === 'sidebar') {
      const collapsed = cols.left < SIDEBAR_MIN
      const nextWidth = collapsed ? this.state.sidebarWidth : clampSidebarWidth(cols.left)
      this.state.sidebarCollapsed = collapsed
      if (!collapsed && nextWidth >= SIDEBAR_MIN) {
        this.state.sidebarWidth = nextWidth
      }
      this.paintColumns(cols)
      this.callbacks.onPersistSidebar?.(this.state.sidebarWidth, collapsed)
    }

    if (patch?.inspector != null || axis === 'inspector') {
      const nextInspector = Math.min(INSPECTOR_MAX, Math.max(INSPECTOR_MIN, Math.round(cols.inspector)))
      this.state.inspectorWidth = nextInspector
      this.paintColumns(cols)
      this.callbacks.onPersistInspectorWidth?.(nextInspector)
    }

    emitAppEvent('biu:shell-sidebar-width', cols.left)
    publishShellLayout(cols)
    this.phaseController.end('column', this.shellEl)
    return true
  }

  handleWindowResize(nextWidth: number): void {
    if (!Number.isFinite(nextWidth) || nextWidth <= 0) return
    this.phaseController.begin('window', this.shellEl)
    this.pendingWindowWidth = nextWidth

    if (!this.windowResizeFrame) {
      this.windowResizeFrame = scheduleRaf(() => {
        this.windowResizeFrame = null
        this.applyPendingWindowWidth()
      })
    }

    if (this.windowResizeTimer !== null) {
      globalThis.clearTimeout(this.windowResizeTimer)
    }
    this.windowResizeTimer = globalThis.setTimeout(() => {
      this.windowResizeTimer = null
      if (this.windowResizeFrame) {
        cancelScheduledRaf(this.windowResizeFrame)
        this.windowResizeFrame = null
        this.applyPendingWindowWidth()
      }
      this.phaseController.end('window', this.shellEl)
    }, this.windowResizeDebounceMs)
  }

  bindWindowListeners(): () => void {
    if (typeof window === 'undefined') return () => {}

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest('.sidebar-resize')) {
        if (target.closest('.app-side-bar.is-narrow')) return
        this.beginColumnDrag('sidebar')
        return
      }
      if (target.closest('.inspector-resize')) {
        this.beginColumnDrag('inspector')
      }
    }

    // Runs in bubble phase AFTER capture-phase pointerup handlers in ShellSidebarFrame /
    // useWorkbenchActions so active drags are never double-ended, while still acting as a
    // safety net if a handle unmounts mid-drag.
    const onPointerUp = () => {
      if (!this.isColumnDragging()) return
      this.endColumnDrag()
    }

    const onResize = () => {
      this.handleWindowResize(window.innerWidth)
    }

    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerUp)
    window.addEventListener('resize', onResize)

    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerUp)
      window.removeEventListener('resize', onResize)
    }
  }

  dispose(): void {
    if (this.dragFrame) {
      cancelScheduledRaf(this.dragFrame)
      this.dragFrame = null
    }
    if (this.windowResizeFrame) {
      cancelScheduledRaf(this.windowResizeFrame)
      this.windowResizeFrame = null
    }
    if (this.windowResizeTimer !== null) {
      globalThis.clearTimeout(this.windowResizeTimer)
      this.windowResizeTimer = null
    }
    this.pendingDrag = {}
    this.pendingWindowWidth = null
    if (this.activeAxis !== null) {
      this.activeAxis = null
      this.phaseController.end('column', this.shellEl)
    }
    if (this.phaseController.isKindActive('window')) {
      this.phaseController.end('window', this.shellEl)
    }
    this.shellEl = null
    this.lastPaintedEl = null
    this.lastPaintedKey = ''
  }

  private applyProgrammaticResize(patch: { sidebar?: number; inspector?: number }): boolean {
    let changed = false
    if (patch.sidebar != null) {
      const clamped = clampSidebarWidth(patch.sidebar)
      const collapsed = clamped < SIDEBAR_MIN
      this.state.sidebarCollapsed = collapsed
      if (!collapsed) this.state.sidebarWidth = clamped
      this.callbacks.onPersistSidebar?.(this.state.sidebarWidth, collapsed)
      changed = true
    }
    if (patch.inspector != null) {
      const next = Math.min(INSPECTOR_MAX, Math.max(INSPECTOR_MIN, Math.round(patch.inspector)))
      this.state.inspectorWidth = next
      this.callbacks.onPersistInspectorWidth?.(next)
      changed = true
    }
    if (!changed) return false
    const cols = this.computeColumns()
    this.paintColumns(cols)
    emitAppEvent('biu:shell-sidebar-width', cols.left)
    publishShellLayout(cols)
    this.phaseController.scheduleLayoutSettled()
    return true
  }

  private flushPendingDrag(patch?: { sidebar?: number; inspector?: number }): ShellColumns {
    if (patch) Object.assign(this.pendingDrag, patch)
    const pending = this.pendingDrag
    const hasPending = pending.sidebar != null || pending.inspector != null
    this.pendingDrag = {}
    if (!hasPending) return this.paintedCols

    const viewportWidth = this.getLiveViewportWidth()
    this.state.viewportWidth = viewportWidth
    const cols = allocateShellColumns({
      viewportWidth,
      leftPane: this.state.leftPane,
      leftWidth: this.state.leftPane
        ? (pending.sidebar ?? sidebarColumnWidth(this.state.sidebarCollapsed, this.state.sidebarWidth))
        : undefined,
      inspectorOpen: this.state.inspectorOpen,
      inspectorWidth: pending.inspector ?? this.state.inspectorWidth,
      chatCollapsed: this.state.chatCollapsed,
    })

    const flyoutWidth =
      pending.sidebar != null && cols.left >= SIDEBAR_MIN ? cols.left : this.state.sidebarWidth
    this.paintColumns(cols, flyoutWidth)

    if (pending.sidebar != null) {
      const wantCollapsed = !cols.leftAutoCollapsed && cols.left <= 0
      if (wantCollapsed !== this.state.sidebarCollapsed) {
        this.state.sidebarCollapsed = wantCollapsed
        this.callbacks.onSidebarCollapsedChange?.(wantCollapsed)
      }
    }
    return cols
  }

  private applyPendingWindowWidth(): void {
    const nextWidth = this.pendingWindowWidth
    if (nextWidth == null) return
    this.pendingWindowWidth = null

    const prevCols = this.paintedCols
    const prevFullOverlay =
      prevCols.inspectorMode === 'overlay' && this.state.viewportWidth < INSPECTOR_OVERLAY_FULL_BELOW

    this.state.viewportWidth = nextWidth
    const cols = this.computeColumns()
    this.paintColumns(cols)

    if (cols.left !== prevCols.left) {
      emitAppEvent('biu:shell-sidebar-width', cols.left)
    }
    if (cols.left !== prevCols.left || cols.inspector !== prevCols.inspector) {
      publishShellLayout(cols)
    }

    const nextFullOverlay =
      cols.inspectorMode === 'overlay' && nextWidth < INSPECTOR_OVERLAY_FULL_BELOW
    const structuralChanged =
      cols.leftMode !== prevCols.leftMode ||
      cols.inspectorMode !== prevCols.inspectorMode ||
      cols.leftCanDock !== prevCols.leftCanDock ||
      nextFullOverlay !== prevFullOverlay

    if (structuralChanged) {
      this.callbacks.onStructuralBreakpointChange?.(nextWidth, cols)
    }
  }

  private getLiveViewportWidth(): number {
    if (typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0) {
      return window.innerWidth
    }
    return this.state.viewportWidth
  }

  private computeColumns(): ShellColumns {
    return allocateShellColumns({
      viewportWidth: this.state.viewportWidth,
      leftPane: this.state.leftPane,
      leftWidth: this.state.leftPane
        ? sidebarColumnWidth(this.state.sidebarCollapsed, this.state.sidebarWidth)
        : undefined,
      inspectorOpen: this.state.inspectorOpen,
      inspectorWidth: this.state.inspectorWidth,
      chatCollapsed: this.state.chatCollapsed,
    })
  }

  private paintColumns(cols: ShellColumns, flyoutWidth?: number): void {
    this.paintedCols = cols
    if (!this.shellEl) return
    const flyout = Math.max(SIDEBAR_MIN, flyoutWidth ?? this.state.sidebarWidth)
    const key = `${cols.left}|${cols.inspector}|${cols.center}|${flyout}`
    if (this.lastPaintedEl === this.shellEl && this.lastPaintedKey === key) return
    this.lastPaintedEl = this.shellEl
    this.lastPaintedKey = key
    applyShellColumnCssVars(this.shellEl, cols)
    this.shellEl.style.setProperty('--sidebar-flyout-width', `${flyout}px`)
  }
}
