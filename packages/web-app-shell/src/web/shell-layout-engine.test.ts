/** @vitest-environment jsdom */
import { createElement, useState } from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  LAYOUT_PHASE_EVENT as CLIENT_LAYOUT_PHASE_EVENT,
  SPLIT_RESIZE_END_EVENT as CLIENT_SPLIT_RESIZE_END_EVENT,
  onAppEvent,
} from '@biu/web-client/app-events'
import {
  LAYOUT_PHASE_EVENT,
  LayoutPhaseController,
  SPLIT_RESIZE_END_EVENT,
  ShellLayoutEngine,
  sharedLayoutPhaseController,
  type LayoutPhase,
} from './shell-layout-engine.ts'
import { useShellLayout } from './use-shell-layout.ts'
import { ShellSidebarFrame } from './shell-sidebar-frame.tsx'

function installFakeRaf() {
  let nextId = 1
  const queue = new Map<number, FrameRequestCallback>()
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
    const id = nextId++
    queue.set(id, cb)
    return id
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
    queue.delete(id)
  })
  return {
    flushNext() {
      const entries = [...queue.entries()]
      queue.clear()
      for (const [, cb] of entries) cb(performance.now())
    },
    pendingCount() {
      return queue.size
    },
  }
}

afterEach(() => {
  cleanup()
  sharedLayoutPhaseController.dispose()
  window.localStorage.clear()
  window.sessionStorage.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('LayoutPhaseController', () => {
  test('emits biu:layout-phase on transitions, manages imperative classes, and deduplicates end()', () => {
    const raf = installFakeRaf()
    const controller = new LayoutPhaseController()
    const shellEl = document.createElement('div')
    const stageEl = document.createElement('div')

    const phases: LayoutPhase[] = []
    let splitResizeEnds = 0
    const onPhase = (e: Event) => phases.push((e as CustomEvent<{ phase: LayoutPhase }>).detail.phase)
    const onResizeEnd = () => {
      splitResizeEnds += 1
    }
    window.addEventListener(LAYOUT_PHASE_EVENT, onPhase)
    window.addEventListener(SPLIT_RESIZE_END_EVENT, onResizeEnd)

    try {
      expect(controller.getPhase()).toBe('idle')

      // Column drag begin
      expect(controller.begin('column', shellEl)).toBe(true)
      expect(controller.getPhase()).toBe('dragging')
      expect(shellEl.classList.contains('is-resizing')).toBe(true)
      expect(phases).toEqual(['dragging'])

      // Overlapping split drag keeps phase in 'dragging'
      expect(controller.begin('split', stageEl)).toBe(true)
      expect(stageEl.classList.contains('is-split-resizing')).toBe(true)
      expect(phases).toEqual(['dragging'])

      // Ending column while split is still active removes .is-resizing but stays 'dragging'
      expect(controller.end('column', shellEl)).toBe(true)
      expect(shellEl.classList.contains('is-resizing')).toBe(false)
      expect(controller.getPhase()).toBe('dragging')
      expect(splitResizeEnds).toBe(0)

      // Ending split returns to 'settled' and emits biu:split-resize-end ONCE
      expect(controller.end('split', stageEl)).toBe(true)
      expect(stageEl.classList.contains('is-split-resizing')).toBe(false)
      expect(controller.getPhase()).toBe('settled')
      expect(phases).toEqual(['dragging', 'settled'])
      expect(splitResizeEnds).toBe(1)

      // Duplicate end() calls are no-ops and never double-fire
      expect(controller.end('split', stageEl)).toBe(false)
      expect(controller.end('column', shellEl)).toBe(false)
      expect(splitResizeEnds).toBe(1)
      expect(phases).toEqual(['dragging', 'settled'])

      // Next animation frame returns cleanly to 'idle'
      raf.flushNext()
      expect(controller.getPhase()).toBe('idle')
      expect(phases).toEqual(['dragging', 'settled', 'idle'])
      expect(splitResizeEnds).toBe(1)
    } finally {
      controller.dispose()
      window.removeEventListener(LAYOUT_PHASE_EVENT, onPhase)
      window.removeEventListener(SPLIT_RESIZE_END_EVENT, onResizeEnd)
    }
  })

  test('scheduleLayoutSettled coalesces multiple panel toggles into one next-rAF split-resize-end', () => {
    const raf = installFakeRaf()
    const controller = new LayoutPhaseController()
    const phases: LayoutPhase[] = []
    let splitResizeEnds = 0
    const onPhase = (e: Event) => phases.push((e as CustomEvent<{ phase: LayoutPhase }>).detail.phase)
    const onResizeEnd = () => {
      splitResizeEnds += 1
    }
    window.addEventListener(LAYOUT_PHASE_EVENT, onPhase)
    window.addEventListener(SPLIT_RESIZE_END_EVENT, onResizeEnd)

    try {
      controller.scheduleLayoutSettled()
      controller.scheduleLayoutSettled()
      controller.scheduleLayoutSettled()
      expect(splitResizeEnds).toBe(0)

      raf.flushNext()
      expect(splitResizeEnds).toBe(1)
      expect(phases).toEqual(['settled'])

      raf.flushNext()
      expect(phases).toEqual(['settled', 'idle'])
      expect(splitResizeEnds).toBe(1)
    } finally {
      controller.dispose()
      window.removeEventListener(LAYOUT_PHASE_EVENT, onPhase)
      window.removeEventListener(SPLIT_RESIZE_END_EVENT, onResizeEnd)
    }
  })

  test('publishes biu:layout-phase and biu:split-resize-end through @biu/web-client/app-events onAppEvent', () => {
    const raf = installFakeRaf()
    const controller = new LayoutPhaseController()
    const phases: LayoutPhase[] = []
    let splitResizeEnds = 0

    expect(LAYOUT_PHASE_EVENT).toBe(CLIENT_LAYOUT_PHASE_EVENT)
    expect(SPLIT_RESIZE_END_EVENT).toBe(CLIENT_SPLIT_RESIZE_END_EVENT)

    const offPhase = onAppEvent(LAYOUT_PHASE_EVENT, (detail) => {
      phases.push(detail.phase)
    })
    const offResizeEnd = onAppEvent(SPLIT_RESIZE_END_EVENT, () => {
      splitResizeEnds += 1
    })

    try {
      controller.begin('column')
      controller.end('column')
      raf.flushNext()

      expect(phases).toEqual(['dragging', 'settled', 'idle'])
      expect(splitResizeEnds).toBe(1)
    } finally {
      controller.dispose()
      offPhase()
      offResizeEnd()
    }
  })
})

describe('ShellLayoutEngine', () => {
  test('drives imperative column resize via rAF, emits events once, and handles window resize debounce', () => {
    vi.useFakeTimers()
    const raf = installFakeRaf()
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })

    const shellEl = document.createElement('div')
    const controller = new LayoutPhaseController()
    const persistedSidebar: Array<{ width: number; collapsed: boolean }> = []
    const persistedInspector: number[] = []
    const structuralChanges: number[] = []

    const engine = new ShellLayoutEngine({
      initialState: {
        viewportWidth: 1440,
        leftPane: true,
        sidebarWidth: 240,
        sidebarCollapsed: false,
        inspectorOpen: true,
        inspectorWidth: 480,
        chatCollapsed: false,
      },
      phaseController: controller,
      windowResizeDebounceMs: 160,
      callbacks: {
        onPersistSidebar: (width, collapsed) => persistedSidebar.push({ width, collapsed }),
        onPersistInspectorWidth: (width) => persistedInspector.push(width),
        onStructuralBreakpointChange: (vw) => structuralChanges.push(vw),
      },
    })
    engine.attach(shellEl)

    expect(shellEl.style.getPropertyValue('--sidebar-col')).toBe('240px')
    expect(shellEl.style.getPropertyValue('--inspector-width')).toBe('480px')
    expect(shellEl.style.getPropertyValue('--center-col')).toBe('720px')
    expect(shellEl.style.getPropertyValue('--sidebar-flyout-width')).toBe('240px')

    const phases: LayoutPhase[] = []
    let splitResizeEnds = 0
    const onPhase = (e: Event) => phases.push((e as CustomEvent<{ phase: LayoutPhase }>).detail.phase)
    const onResizeEnd = () => {
      splitResizeEnds += 1
    }
    window.addEventListener(LAYOUT_PHASE_EVENT, onPhase)
    window.addEventListener(SPLIT_RESIZE_END_EVENT, onResizeEnd)

    try {
      // 1. Inspector drag
      engine.beginColumnDrag('inspector')
      expect(shellEl.classList.contains('is-resizing')).toBe(true)
      engine.updateColumnDrag({ inspector: 520 })
      engine.updateColumnDrag({ inspector: 600 })
      expect(raf.pendingCount()).toBe(1) // coalesced to 1 rAF
      raf.flushNext()
      expect(shellEl.style.getPropertyValue('--inspector-width')).toBe('600px')
      expect(shellEl.style.getPropertyValue('--center-col')).toBe('600px')

      expect(engine.endColumnDrag({ inspector: 620 })).toBe(true)
      expect(engine.endColumnDrag()).toBe(false) // deduplicated!
      expect(shellEl.classList.contains('is-resizing')).toBe(false)
      expect(shellEl.style.getPropertyValue('--inspector-width')).toBe('620px')
      expect(persistedInspector).toEqual([620])
      expect(splitResizeEnds).toBe(1)
      expect(phases).toEqual(['dragging', 'settled'])

      raf.flushNext()
      expect(phases).toEqual(['dragging', 'settled', 'idle'])

      // 2. Window resize within desktop range (no structural breakpoint crossed)
      engine.handleWindowResize(1300)
      expect(shellEl.classList.contains('is-window-resizing')).toBe(true)
      expect(phases).toEqual(['dragging', 'settled', 'idle', 'dragging'])
      raf.flushNext()
      expect(shellEl.style.getPropertyValue('--center-col')).toBe('440px')
      expect(structuralChanges).toEqual([])

      // Cross overlay breakpoint (< 720px) -> triggers structural callback
      engine.handleWindowResize(680)
      raf.flushNext()
      expect(structuralChanges).toEqual([680])

      // Debounce settles window resize and emits biu:split-resize-end ONCE
      vi.advanceTimersByTime(160)
      expect(shellEl.classList.contains('is-window-resizing')).toBe(false)
      expect(splitResizeEnds).toBe(2)
      expect(phases).toEqual(['dragging', 'settled', 'idle', 'dragging', 'settled'])
    } finally {
      engine.dispose()
      controller.dispose()
      window.removeEventListener(LAYOUT_PHASE_EVENT, onPhase)
      window.removeEventListener(SPLIT_RESIZE_END_EVENT, onResizeEnd)
    }
  })
})

describe('Zero-render column drag and zero-animation instant toggle integration', () => {
  test('sidebar and inspector drags trigger 0 AppShell React re-renders and deduplicated biu:split-resize-end', () => {
    const raf = installFakeRaf()
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })

    let renders = 0
    let splitResizeEnds = 0
    const phases: LayoutPhase[] = []
    const onResizeEnd = () => {
      splitResizeEnds += 1
    }
    const onPhase = (e: Event) => phases.push((e as CustomEvent<{ phase: LayoutPhase }>).detail.phase)
    window.addEventListener(SPLIT_RESIZE_END_EVENT, onResizeEnd)
    window.addEventListener(LAYOUT_PHASE_EVENT, onPhase)

    function Harness() {
      renders += 1
      const [inspectorOpen, setInspectorOpen] = useState(true)
      const [chatCollapsed, setChatCollapsed] = useState(false)
      const layout = useShellLayout({
        leftPane: true,
        locationPathname: '/',
        settingsOpen: false,
        searchOpen: false,
        configOpen: false,
        inspectorOpen,
        chatCollapsed,
        onSetInspectorOpen: setInspectorOpen,
        applyChatCollapsed: setChatCollapsed,
      })

      return createElement(
        'div',
        { ref: layout.shellRef, className: 'app-shell app-shell-agent', 'data-testid': 'app-shell' },
        createElement(
          ShellSidebarFrame,
          {
            visible: !layout.leftHidden,
            narrow: layout.sidebarNarrow,
            drawerOpen: layout.leftDrawerOpen,
            onCollapse: layout.collapseSidebar,
            onExpand: layout.expandSidebar,
            onWidthChange: layout.onSidebarWidthChange,
            onWidthLive: layout.onSidebarWidthLive,
            children: createElement('div', null, 'sidebar-body'),
          },
        ),
        createElement('button', {
          type: 'button',
          'data-testid': 'toggle-inspector',
          onClick: layout.toggleInspector,
        }),
        createElement('button', {
          type: 'button',
          'data-testid': 'collapse-chat',
          onClick: () => setChatCollapsed((v) => !v),
        }),
        createElement('div', {
          className: 'inspector-resize',
          'data-testid': 'inspector-resize',
          onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
            event.preventDefault()
            const startX = event.clientX
            let last = 480
            const onMove = (e: PointerEvent) => {
              last = 480 + (e.clientX - startX)
              layout.onInspectorWidthLive(last)
            }
            const onUp = () => {
              window.removeEventListener('pointermove', onMove)
              window.removeEventListener('pointerup', onUp, true)
              layout.onInspectorWidthChange(last)
            }
            window.addEventListener('pointermove', onMove)
            window.addEventListener('pointerup', onUp, true)
          },
        }),
      )
    }

    try {
      const view = render(createElement(Harness))
      const shellEl = view.getByTestId('app-shell')
      const baselineRenders = renders

      // 1. Sidebar drag: pointerdown -> multiple pointermove -> pointerup = 0 React re-renders!
      const sidebarHandle = view.getByTestId('sidebar-resize')
      fireEvent.pointerDown(sidebarHandle, { clientX: 240 })
      expect(shellEl.classList.contains('is-resizing')).toBe(true)
      expect(renders).toBe(baselineRenders)

      fireEvent.pointerMove(window, { clientX: 260 })
      fireEvent.pointerMove(window, { clientX: 280 })
      fireEvent.pointerMove(window, { clientX: 300 })
      raf.flushNext()
      expect(shellEl.style.getPropertyValue('--sidebar-col')).toBe('300px')
      expect(renders).toBe(baselineRenders)

      fireEvent.pointerUp(window)
      expect(shellEl.classList.contains('is-resizing')).toBe(false)
      expect(renders).toBe(baselineRenders)
      expect(splitResizeEnds).toBe(1) // NEVER double-fired!
      raf.flushNext()

      // 2. Inspector drag: pointerdown -> pointermove -> pointerup = 0 React re-renders!
      const inspectorHandle = view.getByTestId('inspector-resize')
      fireEvent.pointerDown(inspectorHandle, { clientX: 480 })
      expect(shellEl.classList.contains('is-resizing')).toBe(true)
      fireEvent.pointerMove(window, { clientX: 540 })
      raf.flushNext()
      expect(shellEl.style.getPropertyValue('--inspector-width')).toBe('540px')
      fireEvent.pointerUp(window)
      expect(shellEl.classList.contains('is-resizing')).toBe(false)
      expect(renders).toBe(baselineRenders)
      expect(splitResizeEnds).toBe(2) // Exactly once for inspector drag!
      raf.flushNext()

      // 3. Zero-animation instant sidebar collapse & expand (no .is-entering, next-rAF split-resize-end, deduplicated layout events)
      const sidebarWidthEvents: number[] = []
      const shellLayoutEvents: Array<{ left: number; inspector: number }> = []
      const offWidth = onAppEvent('biu:shell-sidebar-width', (detail) => {
        if (typeof detail === 'number') sidebarWidthEvents.push(detail)
      })
      const offLayout = onAppEvent('biu:shell-layout', (detail) => {
        if (detail && typeof detail.left === 'number' && typeof detail.inspector === 'number') {
          shellLayoutEvents.push({ left: detail.left, inspector: detail.inspector })
        }
      })
      const setPropSpy = vi.spyOn(shellEl.style, 'setProperty')
      try {
        fireEvent.click(view.getByTestId('sidebar-collapse'))
        expect(shellEl.style.getPropertyValue('--sidebar-col')).toBe('0px')
        expect(sidebarWidthEvents).toEqual([0])
        expect(shellLayoutEvents).toEqual([{ left: 0, inspector: 540 }])
        expect(setPropSpy).toHaveBeenCalledTimes(4)
        raf.flushNext()
        expect(splitResizeEnds).toBe(3)
        raf.flushNext()

        setPropSpy.mockClear()
        fireEvent.click(view.getByTestId('sidebar-expand'))
        const aside = view.container.querySelector('aside.app-side-bar')
        expect(aside?.classList.contains('is-entering')).toBe(false)
        expect(shellEl.style.getPropertyValue('--sidebar-col')).toBe('300px')
        expect(sidebarWidthEvents).toEqual([0, 300])
        expect(shellLayoutEvents).toEqual([
          { left: 0, inspector: 540 },
          { left: 300, inspector: 540 },
        ])
        expect(setPropSpy).toHaveBeenCalledTimes(4)
        raf.flushNext()
        expect(splitResizeEnds).toBe(4)
        raf.flushNext()
      } finally {
        offWidth()
        offLayout()
        setPropSpy.mockRestore()
      }

      // 4. Instant inspector close & chat collapse trigger next-rAF split-resize-end
      fireEvent.click(view.getByTestId('collapse-chat'))
      raf.flushNext()
      expect(splitResizeEnds).toBe(5)
      raf.flushNext()

      fireEvent.click(view.getByTestId('toggle-inspector'))
      raf.flushNext()
      expect(splitResizeEnds).toBe(6)
    } finally {
      window.removeEventListener(SPLIT_RESIZE_END_EVENT, onResizeEnd)
      window.removeEventListener(LAYOUT_PHASE_EVENT, onPhase)
    }
  })

  test('ShellSidebarFrame re-opening never adds .is-entering class', () => {
    const view = render(
      createElement(ShellSidebarFrame, {
        visible: false,
        children: createElement('div', null, 'list'),
      }),
    )
    act(() => {
      view.rerender(
        createElement(ShellSidebarFrame, {
          visible: true,
          children: createElement('div', null, 'list'),
        }),
      )
    })
    const aside = view.container.querySelector('aside.app-side-bar')
    expect(aside).toBeTruthy()
    expect(aside?.classList.contains('is-entering')).toBe(false)
    expect(aside?.classList.contains('is-closed')).toBe(false)
  })
})

describe('CSS zero-animation and strict resize containment invariants', () => {
  test('sidebar.css and style.css remove expand/inspector entrance animations and apply strict containment', () => {
    const cssDir = resolve(import.meta.dirname, '../../../../web')
    const styleCss = readFileSync(resolve(cssDir, 'style.css'), 'utf8')
    const sidebarCss = readFileSync(resolve(cssDir, 'sidebar.css'), 'utf8')
    const workbenchCss = readFileSync(resolve(import.meta.dirname, './workbench.css'), 'utf8')

    // Zero-animation instant sidebar & inspector open/close
    expect(sidebarCss).not.toMatch(/@keyframes\s+sidebar-expand-in/)
    expect(sidebarCss).not.toMatch(/animation:\s*sidebar-expand-in/)
    expect(sidebarCss).not.toMatch(/\.app-side-bar\.is-entering/)
    expect(styleCss).not.toMatch(/@keyframes\s+biu-inspector-in/)
    expect(styleCss).not.toMatch(/animation:\s*biu-inspector-in/)

    // No transition: rule in sidebar.css animates layout-triggering width, min-width, padding, or grid-template-rows
    const sidebarTransitions = [...sidebarCss.matchAll(/transition\s*:\s*([^;]+);/g)].map((m) => m[1])
    expect(sidebarTransitions.length).toBeGreaterThan(0)
    for (const value of sidebarTransitions) {
      expect(value).not.toMatch(/(?:^|[\s,])(?:min-)?width\b/i)
      expect(value).not.toMatch(/(?:^|[\s,])padding\b/i)
      expect(value).not.toMatch(/(?:^|[\s,])grid-template-rows\b/i)
    }
    expect(sidebarCss).toMatch(/\.sidebar-flyout-host\.is-collapsed \.app-side-bar\.is-closed\s*\{[^}]*transition:\s*none;/s)
    expect(sidebarCss).not.toMatch(/\.sidebar-fold\.is-animating\s*\{[^}]*transition:\s*grid-template-rows/s)

    // Strict containment across column drag, window resize, and internal split drag
    for (const css of [styleCss, workbenchCss]) {
      expect(css).toMatch(/\.app-shell\.is-resizing\s+\.inspector-split-leaf/)
      expect(css).toMatch(/\.app-shell\.is-window-resizing\s+\.inspector-split-leaf/)
      expect(css).toMatch(/\.inspector-stage\.is-split-resizing\s+\.inspector-split-leaf/)
      expect(css).toMatch(/\.app-shell\.is-resizing\s+\.chat-pane/)
      expect(css).toMatch(/\.app-shell\.is-window-resizing\s+\.chat-pane/)
      expect(css).toMatch(/\.inspector-stage\.is-split-resizing\s+\.chat-pane/)
      expect(css).toMatch(
        /\.inspector-stage\.is-split-resizing\s+\.inspector-split-leaf\s*\{[^}]*pointer-events:\s*none;[^}]*contain:\s*strict;[^}]*transition:\s*none\s*!important;/s,
      )
    }

    // Drop overlay removes backdrop-filter and transition: all
    expect(workbenchCss).not.toMatch(/\.inspector-split-drop-overlay\s*\{[^}]*backdrop-filter:/s)
    expect(workbenchCss).not.toMatch(/\.inspector-split-drop-overlay\s*\{[^}]*transition:\s*all/s)
    expect(workbenchCss).toMatch(/\.inspector-split-drop-overlay\s*\{[^}]*transition:\s*opacity\s+100ms\s+ease;/s)
  })
})
