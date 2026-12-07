/** @vitest-environment jsdom */
import { afterEach, expect, test } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { Context } from 'cordis'
import * as slots from '@biu/web-slots'
import type { SlotsService } from '@biu/web-slots'
import { Workbench } from './workbench.tsx'
import { resetWorkbenchStoreForTests, setWorkbenchMode } from './workbench-store.ts'

function makeFakeSessionView(sessionId: string | null) {
  const state = {
    sessionId,
    sessions: [],
    busySessions: {},
    focusCallId: null,
    inspectorReady: true,
    sessionInspector: undefined,
  }
  const useSessionView = <T,>(selector: (s: typeof state) => T): T => selector(state)
  const sessionView = {
    patchInspector: async () => undefined,
    ensureTrajectory: async () => undefined,
    releaseTrajectory: () => undefined,
    clearInspectCall: () => undefined,
  }
  return { useSessionView, sessionView }
}

afterEach(() => {
  cleanup()
  resetWorkbenchStoreForTests()
  window.localStorage.clear()
  window.sessionStorage.clear()
})

test('Workbench opens session-independent workbench-tabs plugins and toggles active prop without fullscreen menu item', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = ctx.get('slots') as SlotsService
  const activeStates: boolean[] = []

  function DemoPluginTab(props: Record<string, unknown>) {
    const active = Boolean(props.active)
    activeStates.push(active)
    return <div data-testid="demo-plugin-body" data-active={String(active)}>Demo Plugin</div>
  }

  function SecondTab() {
    return <div data-testid="second-tab-body">Second</div>
  }

  slotSvc.place('workbench-tabs', DemoPluginTab, {
    key: 'plugin:demo-app',
    props: () => ({ tabId: 'plugin:demo-app', tabLabel: '演示插件', requiresSession: false }),
  })
  slotSvc.place('workbench-tabs', SecondTab, {
    key: 'plugin:second-app',
    props: () => ({ tabId: 'plugin:second-app', tabLabel: '第二页', requiresSession: false }),
  })

  setWorkbenchMode('independent')
  const { useSessionView, sessionView } = makeFakeSessionView(null)

  const view = render(
    <Workbench
      open
      width={600}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
      cornerDock={<div data-testid="corner-dock-stub">CornerMascot</div>}
    />,
  )

  // Corner dock is visible on non-plugin home tab
  expect(view.queryByTestId('corner-dock-stub')).not.toBeNull()

  // Open plugin tab in independent workbench with sessionId === null
  act(() => {
    window.dispatchEvent(new CustomEvent('biu:workbench-tab', { detail: 'plugin:demo-app' }))
  })
  await waitFor(() => {
    const body = view.getByTestId('demo-plugin-body')
    expect(body.getAttribute('data-active')).toBe('true')
  })
  // Corner dock is hidden while a plugin tab is active
  expect(view.queryByTestId('corner-dock-stub')).toBeNull()

  // Switching to another tab sets active=false on the hidden plugin tab
  act(() => {
    window.dispatchEvent(new CustomEvent('biu:workbench-tab', { detail: 'plugin:second-app' }))
  })
  await waitFor(() => {
    expect(view.getByTestId('demo-plugin-body').getAttribute('data-active')).toBe('false')
    expect(view.getByTestId('second-tab-body')).toBeTruthy()
  })
  expect(activeStates).toContain(true)
  expect(activeStates).toContain(false)

  // Fullscreen menu item is removed from pane more menu
  fireEvent.click(view.getByTestId('inspector-pane-more'))
  expect(view.queryByTestId('workbench-fullscreen')).toBeNull()
})

test('Workbench preserves existing pane mounts across 1->2->3 splits and collapse without remounting', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = ctx.get('slots') as SlotsService
  let mounts = 0
  let unmounts = 0

  function TrackedPane(props: Record<string, unknown>) {
    useEffect(() => {
      mounts += 1
      return () => {
        unmounts += 1
      }
    }, [])
    return <div data-testid="tracked-pane" data-active={String(Boolean(props.active))}>Tracked</div>
  }

  slotSvc.place('workbench-tabs', TrackedPane, {
    key: 'plugin:tracked',
    props: () => ({ tabId: 'plugin:tracked', tabLabel: '追踪页', requiresSession: false }),
  })

  setWorkbenchMode('independent')
  const { useSessionView, sessionView } = makeFakeSessionView(null)

  const view = render(
    <Workbench
      open
      width={800}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
    />,
  )

  act(() => {
    window.dispatchEvent(new CustomEvent('biu:workbench-tab', { detail: 'plugin:tracked' }))
  })
  await waitFor(() => expect(view.getByTestId('tracked-pane')).toBeTruthy())
  expect(mounts).toBe(1)
  expect(unmounts).toBe(0)

  // 1 -> 2 split (row) must NOT unmount or remount the existing pane
  fireEvent.click(view.getByTestId('inspector-pane-more'))
  fireEvent.click(view.getByTestId('inspector-split-right'))
  await waitFor(() => expect(view.getByTestId('inspector-split-branch-row')).toBeTruthy())
  expect(mounts).toBe(1)
  expect(unmounts).toBe(0)

  // 2 -> 3 split (column on the newly focused right leaf) must still NOT unmount the first pane
  fireEvent.keyDown(window, { key: '\\', metaKey: true, shiftKey: true })
  await waitFor(() => expect(view.getByTestId('inspector-split-branch-column')).toBeTruthy())
  expect(mounts).toBe(1)
  expect(unmounts).toBe(0)

  // Collapse back to single pane must preserve the surviving pane without remount
  const firstLeafId = view.container.querySelector('[data-testid^="inspector-split-leaf-"]')?.getAttribute('data-testid')?.replace('inspector-split-leaf-', '')
  expect(firstLeafId).toBeTruthy()
  fireEvent.click(view.getByTestId(`inspector-pane-more-${firstLeafId}`))
  fireEvent.click(view.getByTestId(`inspector-pane-collapse-${firstLeafId}`))
  await waitFor(() => expect(view.queryByTestId('inspector-split-branch-row')).toBeNull())
  expect(mounts).toBe(1)
  expect(unmounts).toBe(0)
})

test('Workbench sinks drag, context-menu, caption, and pane-menu updates without re-rendering mounted panes', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })

  let paneRenders = 0
  function TrackedPane() {
    paneRenders += 1
    return <div data-testid="iso-pane">Isolated</div>
  }
  ctx.slots.fill('workbench-tabs', TrackedPane, {
    props: () => ({ tabId: 'plugin:iso-a', tabLabel: 'Tab A', common: true, requiresSession: false }),
  })
  ctx.slots.fill('workbench-tabs', () => <div data-testid="iso-pane-b">B</div>, {
    props: () => ({ tabId: 'plugin:iso-b', tabLabel: 'Tab B', common: true, requiresSession: false }),
  })

  const slotSvc = (ctx as unknown as { slots: SlotsService }).slots
  const { useSessionView, sessionView } = makeFakeSessionView(null)
  setWorkbenchMode('independent')

  const view = render(
    <Workbench
      open
      width={800}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
    />,
  )

  act(() => {
    window.dispatchEvent(new CustomEvent('biu:workbench-tab', { detail: 'plugin:iso-a' }))
    window.dispatchEvent(new CustomEvent('biu:workbench-tab', { detail: 'plugin:iso-b' }))
  })
  await waitFor(() => expect(view.getByTestId('inspector-tab-slot-plugin:iso-b')).toBeTruthy())

  const paneRendersBefore = paneRenders

  // Dragging over tabs and opening/closing context menu must NOT re-render mounted panes
  const slotA = view.getByTestId('inspector-tab-slot-plugin:iso-a')
  const slotB = view.getByTestId('inspector-tab-slot-plugin:iso-b')
  fireEvent.dragStart(slotA)
  fireEvent.dragOver(slotB, { clientX: 10 })
  fireEvent.dragEnd(slotA)
  fireEvent.contextMenu(slotA, { clientX: 40, clientY: 40 })
  expect(view.getByTestId('inspector-tab-context-menu')).toBeTruthy()
  fireEvent.keyDown(window, { key: 'Escape' })

  expect(paneRenders).toBe(paneRendersBefore)
})

test('Workbench moves expand-chat action into the pane more (...) menu in both single and split headers', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = (ctx as unknown as { slots: SlotsService }).slots
  const { useSessionView, sessionView } = makeFakeSessionView(null)
  setWorkbenchMode('independent')
  let expandCalls = 0

  const view = render(
    <Workbench
      open
      width={800}
      chatCollapsed
      onExpandChat={() => {
        expandCalls += 1
      }}
      onCloseWorkbench={() => undefined}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
    />,
  )

  expect(view.getByTestId('workbench-close')).toBeTruthy()
  expect(view.queryByTestId('chat-pane-expand')).toBeNull()

  fireEvent.click(view.getByTestId('inspector-pane-more'))
  const singleExpand = view.getByTestId('chat-pane-expand')
  expect(singleExpand.textContent).toContain('打开会话区')
  fireEvent.click(singleExpand)
  expect(expandCalls).toBe(1)
  expect(view.queryByTestId('inspector-pane-more-menu')).toBeNull()

  // Split right -> top-right pane header still has no standalone expand button, and its ... menu offers 打开会话区
  fireEvent.click(view.getByTestId('inspector-pane-more'))
  fireEvent.click(view.getByTestId('inspector-split-right'))

  await waitFor(() => {
    expect(view.queryByTestId('chat-pane-expand')).toBeNull()
    const splitMoreButtons = view.container.querySelectorAll('[data-testid^="inspector-pane-more-"]')
    expect(splitMoreButtons.length).toBeGreaterThanOrEqual(2)
  })

  const splitMoreButtons = view.container.querySelectorAll<HTMLButtonElement>('[data-testid^="inspector-pane-more-"]')
  fireEvent.click(splitMoreButtons[splitMoreButtons.length - 1]!)
  const splitExpand = view.getByTestId('chat-pane-expand')
  expect(splitExpand.textContent).toContain('打开会话区')
  fireEvent.click(splitExpand)
  expect(expandCalls).toBe(2)
})
