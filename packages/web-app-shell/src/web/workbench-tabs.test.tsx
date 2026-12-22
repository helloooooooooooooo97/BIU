/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { Context } from 'cordis'
import * as slots from '@biu/web-slots'
import type { SlotsService } from '@biu/web-slots'
import type { SessionInspectorBind } from '@biu/types/session'
import { flushDeferredStorageWrites } from '@biu/web-client/client-storage'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { restoreInspectorDbPaths, snapshotInspectorDbPaths } from './data-bridge.ts'
import { Workbench } from './workbench.tsx'
import { writeLocalWorkbenchBind, writeStoredSplitTree } from './workbench-layout-store.ts'
import type { SplitNode } from './workbench-split-tree.ts'
import {
  DEFAULT_CUSTOM_WORKBENCH_ID,
  resetWorkbenchStoreForTests,
  saveCustomWorkbenchBind,
  setWorkbenchMode,
} from './workbench-store.ts'

function makeFakeSessionView(agentId: string | null) {
  const state = {
    agentId,
    sessions: [],
    busyAgents: {},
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
  flushDeferredStorageWrites()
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

  // Open plugin tab in independent workbench with agentId === null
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

function makeReactiveSessionView(initial: {
  agentId: string | null
  inspectorReady: boolean
  sessionInspector?: SessionInspectorBind
}) {
  let state = {
    agentId: initial.agentId,
    sessions: [],
    busyAgents: {},
    focusCallId: null,
    inspectorReady: initial.inspectorReady,
    sessionInspector: initial.sessionInspector,
  }
  const listeners = new Set<() => void>()
  const sessionView = {
    get: () => state,
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    patchInspector: async () => undefined,
    ensureTrajectory: async () => undefined,
    releaseTrajectory: () => undefined,
    clearInspectCall: () => undefined,
  }
  const useSessionView = <T,>(selector: (s: typeof state) => T): T => selector(state)
  const update = (patch: Partial<typeof state>) => {
    state = { ...state, ...patch }
    for (const fn of listeners) fn()
  }
  return { useSessionView, sessionView, update }
}

function makeThreePaneTreeWithBottomRightDirectory(): SplitNode {
  return {
    kind: 'split',
    id: 'split-root',
    direction: 'row',
    ratio: 0.5,
    first: {
      kind: 'leaf',
      id: 'leaf-tl',
      opened: ['catalog'],
      activeTab: 'catalog',
    },
    second: {
      kind: 'split',
      id: 'split-right',
      direction: 'column',
      ratio: 0.5,
      first: {
        kind: 'leaf',
        id: 'leaf-tr',
        opened: ['database:/pages::1'],
        activeTab: 'database:/pages::1',
      },
      second: {
        kind: 'leaf',
        id: 'leaf-br',
        opened: ['directory::1'],
        activeTab: 'directory::1',
      },
    },
  }
}

test('Workbench renders saved 3-pane split on Frame 0 without top-left directory flash as agentId resolves (null -> sess-1)', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = ctx.get('slots') as SlotsService
  let pageMounts = 0
  let pageUnmounts = 0

  function TrackedPagesTab(props: Record<string, unknown>) {
    useEffect(() => {
      pageMounts += 1
      return () => {
        pageUnmounts += 1
      }
    }, [])
    return <div data-testid="tracked-pages-pane" data-pane-id={String(props.paneId ?? '')}>Pages</div>
  }

  slotSvc.place('workbench-tabs', TrackedPagesTab, {
    key: 'database:/pages',
    props: () => ({ tabId: 'database:/pages', tabLabel: '页面', repeatable: true, requiresSession: false }),
  })

  const savedTree = makeThreePaneTreeWithBottomRightDirectory()
  const savedBind: SessionInspectorBind = {
    tab: 'directory::1',
    opened: ['catalog', 'database:/pages::1', 'directory::1'],
    pinned: [],
    dbPaths: { 'database:/pages::1': '/pages' },
  }

  // Persist follow-mode bind + splitTree before "refresh"
  setWorkbenchMode('follow')
  writeLocalWorkbenchBind(savedBind)
  writeStoredSplitTree('follow:sess-1', savedTree)
  flushDeferredStorageWrites()

  const { useSessionView, sessionView, update } = makeReactiveSessionView({
    agentId: null,
    inspectorReady: false,
    sessionInspector: undefined,
  })

  const view = render(
    <Workbench
      open
      width={960}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
      collections={[{ path: '/pages' }]}
      locationPathname="/agents/sess-1/w/directory"
    />,
  )

  // Frame 0: ALREADY has 3 split leaves; directory is in bottom-right, NEVER top-left
  expect(view.getByTestId('session-inspector').getAttribute('data-split-count')).toBe('3')
  const leafTl = view.getByTestId('inspector-split-leaf-leaf-tl')
  const leafTr = view.getByTestId('inspector-split-leaf-leaf-tr')
  const leafBr = view.getByTestId('inspector-split-leaf-leaf-br')

  expect(Number.parseFloat(leafTl.style.left)).toBe(0)
  expect(Number.parseFloat(leafTl.style.top)).toBe(0)
  expect(leafTl.querySelector('[data-testid^="inspector-directory"]')).toBeNull()
  expect(leafTl.querySelector('[data-testid^="inspector-catalog"]')).not.toBeNull()

  expect(Number.parseFloat(leafTr.style.left)).toBeGreaterThan(0)
  expect(Number.parseFloat(leafTr.style.top)).toBe(0)
  expect(leafTr.querySelector('[data-testid="tracked-pages-pane"]')).not.toBeNull()

  expect(Number.parseFloat(leafBr.style.left)).toBeGreaterThan(0)
  expect(Number.parseFloat(leafBr.style.top)).toBeGreaterThan(0)
  expect(leafBr.getAttribute('data-focused')).toBe('true')
  expect(leafBr.querySelector('[data-testid="inspector-directory"]')).not.toBeNull()
  expect(pageMounts).toBe(1)
  expect(pageUnmounts).toBe(0)

  // Session resolves asynchronously from /api/agents: must NOT jump, remount, or duplicate directory
  act(() => {
    update({
      agentId: 'sess-1',
      inspectorReady: true,
      sessionInspector: savedBind,
    })
  })

  await waitFor(() => {
    expect(view.getByTestId('session-inspector').getAttribute('data-split-count')).toBe('3')
  })
  expect(view.getByTestId('inspector-split-leaf-leaf-tl').querySelector('[data-testid^="inspector-directory"]')).toBeNull()
  expect(view.getByTestId('inspector-split-leaf-leaf-br').getAttribute('data-focused')).toBe('true')
  expect(view.getByTestId('inspector-split-leaf-leaf-br').querySelector('[data-testid="inspector-directory"]')).not.toBeNull()
  expect(view.container.querySelectorAll('[data-testid^="inspector-tab-slot-directory"]').length).toBe(1)
  expect(pageMounts).toBe(1)
  expect(pageUnmounts).toBe(0)
  expect(view.container.querySelector('.inspector-stage.is-workbench-switching')).toBeNull()
})

test('Workbench /w/default/directory refresh focuses existing bottom-right directory tab instead of duplicating in top-left leaf', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = ctx.get('slots') as SlotsService
  slotSvc.place('workbench-tabs', () => <div data-testid="pages-pane">Pages</div>, {
    key: 'database:/pages',
    props: () => ({ tabId: 'database:/pages', tabLabel: '页面', repeatable: true, requiresSession: false }),
  })

  // Saved 3-pane tree in independent:default where bind.tab points to top-left ('catalog')
  // while directory::1 already lives in bottom-right leaf-br
  const savedTree = makeThreePaneTreeWithBottomRightDirectory()
  setWorkbenchMode('independent')
  saveCustomWorkbenchBind(DEFAULT_CUSTOM_WORKBENCH_ID, {
    tab: 'catalog',
    opened: ['catalog', 'database:/pages::1', 'directory::1'],
    pinned: [],
    dbPaths: { 'database:/pages::1': '/pages' },
  })
  writeStoredSplitTree(`independent:${DEFAULT_CUSTOM_WORKBENCH_ID}`, savedTree)
  flushDeferredStorageWrites()

  const { useSessionView, sessionView } = makeReactiveSessionView({
    agentId: null,
    inspectorReady: true,
  })

  const view = render(
    <Workbench
      open
      width={960}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
      collections={[{ path: '/pages' }]}
      locationPathname="/w/default/directory"
    />,
  )

  // URL sync for /w/default/directory must focus existing leaf-br in place, NEVER duplicate into leaf-tl
  await waitFor(() => {
    expect(view.getByTestId('inspector-split-leaf-leaf-br').getAttribute('data-focused')).toBe('true')
  })
  expect(view.getByTestId('session-inspector').getAttribute('data-split-count')).toBe('3')
  expect(view.getByTestId('inspector-split-leaf-leaf-tl').querySelector('[data-testid^="inspector-directory"]')).toBeNull()
  expect(view.getByTestId('inspector-split-leaf-leaf-br').querySelector('[data-testid="inspector-directory"]')).not.toBeNull()
  expect(view.container.querySelectorAll('[data-testid^="inspector-tab-slot-directory"]').length).toBe(1)
})

test('Workbench supports terminal tab inline rename on double-click without tab-bar terminal shortcut button', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = ctx.get('slots') as SlotsService
  slotSvc.place('workbench-tabs', (props: Record<string, unknown>) => (
    <div data-testid="mock-terminal-pane" data-pane-id={String(props.paneId ?? '')}>Terminal</div>
  ), {
    key: 'terminal',
    props: () => ({ tabId: 'terminal', tabLabel: '终端', repeatable: true, requiresSession: false }),
  })

  const renamedEvents: unknown[] = []
  const offRename = onAppEvent('biu:workbench-rename-tab', (detail) => renamedEvents.push(detail))

  const { useSessionView, sessionView } = makeReactiveSessionView({
    agentId: null,
    inspectorReady: true,
  })

  const view = render(
    <Workbench
      open
      width={960}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
      collections={[]}
    />,
  )

  // Tab bar does not render an extra terminal button next to +
  expect(view.queryByTestId('inspector-add-terminal')).toBeNull()

  // Open a terminal tab instance via event
  act(() => {
    emitAppEvent('biu:workbench-tab', { tabId: 'terminal::t1' })
  })

  const tabEl = await view.findByTestId('inspector-tab-terminal::t1')
  const mainBtn = tabEl.querySelector('.inspector-tab-main')!
  fireEvent.doubleClick(mainBtn)

  const input = view.getByTestId('inspector-tab-rename-input-terminal::t1') as HTMLInputElement
  fireEvent.change(input, { target: { value: 'API Server' } })
  fireEvent.keyDown(input, { key: 'Enter' })

  expect(renamedEvents).toEqual([{ paneId: 'terminal::t1', label: 'API Server' }])
  expect(view.getByTestId('inspector-tab-terminal::t1').textContent).toContain('API Server')

  emitAppEvent('biu:inspector-caption', { id: 'terminal::t1', label: '' })
  offRename()
})

test('Workbench renders terminal statusDot and subtitle tooltip from biu:inspector-caption', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = ctx.get('slots') as SlotsService
  slotSvc.place('workbench-tabs', (props: Record<string, unknown>) => (
    <div data-testid="mock-terminal-pane" data-pane-id={String(props.paneId ?? '')}>Terminal</div>
  ), {
    key: 'terminal',
    props: () => ({ tabId: 'terminal', tabLabel: '终端', repeatable: true, requiresSession: false }),
  })

  const { useSessionView, sessionView } = makeReactiveSessionView({
    agentId: null,
    inspectorReady: true,
  })

  const view = render(
    <Workbench
      open
      width={960}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
      collections={[]}
    />,
  )

  act(() => {
    emitAppEvent('biu:workbench-tab', { tabId: 'terminal::t1' })
  })
  await view.findByTestId('inspector-tab-terminal::t1')

  act(() => {
    emitAppEvent('biu:inspector-caption', {
      id: 'terminal::t1',
      label: 'zsh',
      icon: 'acp:agy',
      statusDot: 'connected',
      subtitle: '/Users/dev/app',
    })
  })

  await waitFor(() => {
    const dot = view.getByTestId('inspector-tab-status-terminal::t1')
    expect(dot.classList.contains('inspector-tab-status-dot')).toBe(true)
    expect(dot.classList.contains('is-connected')).toBe(true)
    const wrap = dot.closest('.inspector-tab-icon-wrap')
    expect(wrap).not.toBeNull()
    expect(wrap?.querySelector('[data-acp-icon="agy"]')).not.toBeNull()
    expect(view.getByTestId('inspector-tab-terminal::t1').getAttribute('title')).toBe('zsh · /Users/dev/app')
  })

  emitAppEvent('biu:inspector-caption', { id: 'terminal::t1', label: '' })
})

test('Workbench click-to-rename only triggers on already-active terminal tab in focused leaf', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = ctx.get('slots') as SlotsService
  slotSvc.place('workbench-tabs', (props: Record<string, unknown>) => (
    <div data-testid="mock-terminal-pane" data-pane-id={String(props.paneId ?? '')}>Terminal</div>
  ), {
    key: 'terminal',
    props: () => ({ tabId: 'terminal', tabLabel: '终端', repeatable: true, requiresSession: false }),
  })

  const renamedEvents: unknown[] = []
  const offRename = onAppEvent('biu:workbench-rename-tab', (detail) => renamedEvents.push(detail))

  const { useSessionView, sessionView } = makeReactiveSessionView({
    agentId: null,
    inspectorReady: true,
  })

  const view = render(
    <Workbench
      open
      width={960}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
      collections={[]}
    />,
  )

  act(() => {
    emitAppEvent('biu:workbench-tab', { tabId: 'terminal::t1' })
    emitAppEvent('biu:workbench-tab', { tabId: 'terminal::t2' })
  })

  const tab1 = await view.findByTestId('inspector-tab-terminal::t1')
  const tab2 = await view.findByTestId('inspector-tab-terminal::t2')
  expect(tab1.getAttribute('aria-selected')).toBe('false')
  expect(tab2.getAttribute('aria-selected')).toBe('true')

  // Clicking an inactive terminal tab activates it without opening rename
  fireEvent.click(tab1.querySelector('.inspector-tab-main')!)
  await waitFor(() => {
    expect(view.getByTestId('inspector-tab-terminal::t1').getAttribute('aria-selected')).toBe('true')
  })
  expect(view.queryByTestId('inspector-tab-rename-input-terminal::t1')).toBeNull()

  // Clicking the already-active terminal tab in the focused leaf opens inline rename and commits on Enter
  fireEvent.click(view.getByTestId('inspector-tab-terminal::t1').querySelector('.inspector-tab-main')!)
  const input = view.getByTestId('inspector-tab-rename-input-terminal::t1') as HTMLInputElement
  fireEvent.change(input, { target: { value: 'Build Shell' } })
  fireEvent.keyDown(input, { key: 'Enter' })

  expect(renamedEvents).toEqual([{ paneId: 'terminal::t1', label: 'Build Shell' }])
  expect(view.getByTestId('inspector-tab-terminal::t1').textContent).toContain('Build Shell')

  // Split view: clicking an active tab in an unfocused leaf focuses that leaf without immediately opening rename
  cleanup()
  resetWorkbenchStoreForTests()
  window.localStorage.clear()
  window.sessionStorage.clear()

  const twoPaneTree: SplitNode = {
    kind: 'split',
    id: 'split-root',
    direction: 'row',
    ratio: 0.5,
    first: {
      kind: 'leaf',
      id: 'leaf-left',
      opened: ['terminal::t1'],
      activeTab: 'terminal::t1',
    },
    second: {
      kind: 'leaf',
      id: 'leaf-right',
      opened: ['terminal::t2'],
      activeTab: 'terminal::t2',
    },
  }
  setWorkbenchMode('independent')
  saveCustomWorkbenchBind(DEFAULT_CUSTOM_WORKBENCH_ID, {
    tab: 'terminal::t2',
    opened: ['terminal::t1', 'terminal::t2'],
    pinned: [],
  })
  writeStoredSplitTree(`independent:${DEFAULT_CUSTOM_WORKBENCH_ID}`, twoPaneTree)
  flushDeferredStorageWrites()

  const splitView = render(
    <Workbench
      open
      width={960}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
      collections={[]}
    />,
  )

  await waitFor(() => {
    expect(splitView.getByTestId('inspector-split-leaf-leaf-right').getAttribute('data-focused')).toBe('true')
    expect(splitView.getByTestId('inspector-split-leaf-leaf-left').getAttribute('data-focused')).toBe('false')
  })

  // Real browser sequence (pointerDown + click) on active tab in unfocused leaf-left must focus leaf without opening rename
  const leftMainBtn = splitView.getByTestId('inspector-tab-terminal::t1').querySelector('.inspector-tab-main')!
  fireEvent.pointerDown(leftMainBtn)
  fireEvent.click(leftMainBtn)

  await waitFor(() => {
    expect(splitView.getByTestId('inspector-split-leaf-leaf-left').getAttribute('data-focused')).toBe('true')
  })
  expect(splitView.queryByTestId('inspector-tab-rename-input-terminal::t1')).toBeNull()

  // Direct click on active tab in unfocused leaf-right also focuses without opening rename
  const rightMainBtn = splitView.getByTestId('inspector-tab-terminal::t2').querySelector('.inspector-tab-main')!
  fireEvent.click(rightMainBtn)
  await waitFor(() => {
    expect(splitView.getByTestId('inspector-split-leaf-leaf-right').getAttribute('data-focused')).toBe('true')
  })
  expect(splitView.queryByTestId('inspector-tab-rename-input-terminal::t2')).toBeNull()

  // Second click on now-focused active tab opens inline rename
  fireEvent.pointerDown(splitView.getByTestId('inspector-tab-terminal::t2').querySelector('.inspector-tab-main')!)
  fireEvent.click(splitView.getByTestId('inspector-tab-terminal::t2').querySelector('.inspector-tab-main')!)
  expect(splitView.getByTestId('inspector-tab-rename-input-terminal::t2')).toBeTruthy()

  emitAppEvent('biu:inspector-caption', { id: 'terminal::t1', label: '' })
  emitAppEvent('biu:inspector-caption', { id: 'terminal::t2', label: '' })
  offRename()
})

test('CLI brand icons in workbench tabs match standard tab icon optical size (13px)', () => {
  const css = readFileSync(resolve(import.meta.dirname, 'workbench.css'), 'utf8')
  expect(css).toMatch(
    /\.inspector-tab\s+\[data-acp-icon\][^{]*\{[^}]*width:\s*13px[^}]*height:\s*13px/s,
  )
  const tsx = readFileSync(resolve(import.meta.dirname, 'workbench-tab-bar.tsx'), 'utf8')
  expect(tsx).toMatch(/<AcpCliIcon\s+preset=\{itemCaption\.icon\.slice\(4\)\}\s+size=\{13\}\s*\/>/)
})

test('Workbench renders bound agent SidebarMascot + 5-state orbital ring instead of legacy statusDot', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = ctx.get('slots') as SlotsService
  slotSvc.place('workbench-tabs', (props: Record<string, unknown>) => (
    <div data-testid="mock-terminal-pane" data-pane-id={String(props.paneId ?? '')}>Terminal</div>
  ), {
    key: 'terminal',
    props: () => ({ tabId: 'terminal', tabLabel: '终端', repeatable: true, requiresSession: false }),
  })

  const { useSessionView, sessionView } = makeReactiveSessionView({
    agentId: null,
    inspectorReady: true,
  })

  const view = render(
    <Workbench
      open
      width={960}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
      collections={[]}
    />,
  )

  act(() => {
    emitAppEvent('biu:workbench-tab', { tabId: 'terminal::agent-cli' })
  })
  await view.findByTestId('inspector-tab-terminal::agent-cli')

  act(() => {
    emitAppEvent('biu:inspector-caption', {
      id: 'terminal::agent-cli',
      label: '架构师 Agent',
      icon: 'acp:claude-code',
      statusDot: 'connected',
      subtitle: '/Users/dev/project',
      agentId: 'agent-99',
      agentStatus: 'waiting',
      agentMascot: { shape: 'gem', color: 'mint', eye: 1 },
      statusSummary: '等待审批',
    })
  })

  await waitFor(() => {
    const tab = view.getByTestId('inspector-tab-terminal::agent-cli')
    expect(tab.getAttribute('data-agent-id')).toBe('agent-99')
    expect(tab.getAttribute('data-agent-status')).toBe('waiting')
    expect(tab.getAttribute('title')).toBe('架构师 Agent · 等待审批 · /Users/dev/project')
    // Legacy statusDot is replaced by the bound agent mascot + orbital ring, with the CLI engine icon right beside it
    expect(tab.querySelector('.inspector-tab-status-dot')).toBeNull()
    const mascot = tab.querySelector('.sidebar-mascot')
    expect(mascot).not.toBeNull()
    expect(mascot?.getAttribute('data-agent-status')).toBe('waiting')
    const ring = mascot?.querySelector('.agent-status-ring.is-waiting')
    expect(ring).not.toBeNull()
    const engineWrap = view.getByTestId('inspector-tab-engine-terminal::agent-cli')
    expect(engineWrap.querySelector('[data-acp-icon="claude-code"]')).not.toBeNull()
  })

  // Transition to review and idle updates the ring cleanly
  act(() => {
    emitAppEvent('biu:inspector-caption', {
      id: 'terminal::agent-cli',
      label: '架构师 Agent',
      agentId: 'agent-99',
      agentStatus: 'review',
      agentMascot: { shape: 'gem', color: 'mint', eye: 1 },
    })
  })
  await waitFor(() => {
    const tab = view.getByTestId('inspector-tab-terminal::agent-cli')
    expect(tab.querySelector('.agent-status-ring.is-review')).not.toBeNull()
  })

  act(() => {
    emitAppEvent('biu:inspector-caption', {
      id: 'terminal::agent-cli',
      label: '架构师 Agent',
      agentId: 'agent-99',
      agentStatus: 'idle',
      agentMascot: { shape: 'gem', color: 'mint', eye: 1 },
    })
  })
  await waitFor(() => {
    const tab = view.getByTestId('inspector-tab-terminal::agent-cli')
    expect(tab.querySelector('.sidebar-mascot')).not.toBeNull()
    expect(tab.querySelector('.agent-status-ring')).toBeNull()
  })

  emitAppEvent('biu:inspector-caption', { id: 'terminal::agent-cli', label: '' })
})

test('Clicking Agent-bound terminal tabs activates the tab without switching the main Agent chat, keeps inline rename disabled, and still follows sidebar Agent switches', async () => {
  setWorkbenchMode('independent')
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = ctx.get('slots') as SlotsService
  slotSvc.place(
    'workbench-tabs',
    (props: Record<string, unknown>) => (
      <div data-testid="mock-terminal-pane" data-pane-id={String(props.paneId ?? '')}>
        Terminal
      </div>
    ),
    {
      key: 'terminal',
      props: () => ({ tabId: 'terminal', tabLabel: '终端', repeatable: true, requiresSession: false }),
    },
  )

  const { useSessionView, sessionView, update } = makeReactiveSessionView({
    agentId: 'agent-ctrl',
    inspectorReady: true,
  })

  const openedAgents: Array<{ agentId: string; keepUrl?: boolean }> = []
  const navigatedUrls: string[] = []
  const offOpenAgent = onAppEvent('biu:open-agent', (detail) => {
    if (detail) openedAgents.push(detail)
  })

  const view = render(
    <Workbench
      open
      width={960}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
      collections={[]}
      locationPathname="/w/default"
      onNavigate={(to) => navigatedUrls.push(to)}
    />,
  )

  act(() => {
    emitAppEvent('biu:workbench-tab', { tabId: 'terminal::ta' })
    emitAppEvent('biu:workbench-tab', { tabId: 'terminal::tb' })
    emitAppEvent('biu:inspector-caption', {
      id: 'terminal::ta',
      label: 'Agent A',
      icon: 'acp:agy',
      agentId: 'agent-a',
      agentStatus: 'idle',
    })
    emitAppEvent('biu:inspector-caption', {
      id: 'terminal::tb',
      label: 'Agent B',
      icon: 'acp:claude-code',
      agentId: 'agent-b',
      agentStatus: 'working',
    })
  })

  await waitFor(() => {
    expect(view.getByTestId('inspector-tab-terminal::ta').getAttribute('data-agent-id')).toBe('agent-a')
    expect(view.getByTestId('inspector-tab-terminal::tb').getAttribute('data-agent-id')).toBe('agent-b')
  })

  // Clicking Agent A's terminal tab activates it WITHOUT emitting biu:open-agent or changing main session URL
  const tabABtn = view.getByTestId('inspector-tab-terminal::ta').querySelector('button.inspector-tab-main')!
  fireEvent.click(tabABtn)
  await waitFor(() => {
    expect(view.getByTestId('inspector-tab-terminal::ta').getAttribute('aria-selected')).toBe('true')
  })
  expect(openedAgents).toEqual([])
  expect(navigatedUrls.filter((u) => u.startsWith('/agents/'))).toEqual([])

  // Clicking an already-active bound terminal tab must NOT enter inline rename (name is locked to Agent)
  fireEvent.click(tabABtn)
  expect(view.queryByTestId('inspector-tab-rename-input-terminal::ta')).toBeNull()

  // Clicking Agent B's terminal tab also keeps the left main chat Agent untouched
  const tabBBtn = view.getByTestId('inspector-tab-terminal::tb').querySelector('button.inspector-tab-main')!
  fireEvent.click(tabBBtn)
  await waitFor(() => {
    expect(view.getByTestId('inspector-tab-terminal::tb').getAttribute('aria-selected')).toBe('true')
  })
  expect(openedAgents).toEqual([])
  expect(navigatedUrls.filter((u) => u.startsWith('/agents/'))).toEqual([])

  // Direction B: Switching active Agent from agent-ctrl -> agent-a while viewing a terminal tab
  // still automatically focuses Agent A's open bound terminal tab in the workbench
  act(() => {
    update({ agentId: 'agent-a' })
  })
  await waitFor(() => {
    expect(view.getByTestId('inspector-tab-terminal::ta').getAttribute('aria-selected')).toBe('true')
  })
  expect(openedAgents).toEqual([])

  offOpenAgent()
  emitAppEvent('biu:inspector-caption', { id: 'terminal::ta', label: '' })
  emitAppEvent('biu:inspector-caption', { id: 'terminal::tb', label: '' })
})

test('Switching to an Agent record tab in the workbench does not emit biu:open-agent or hijack the main session URL', async () => {
  const prevDbPaths = snapshotInspectorDbPaths()
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = ctx.get('slots') as SlotsService
  slotSvc.place(
    'workbench-tabs',
    (props: Record<string, unknown>) => (
      <div data-testid="mock-db-pane" data-pane-id={String(props.paneId ?? '')}>
        Database
      </div>
    ),
    {
      key: 'database:/agents',
      props: () => ({ tabId: 'database:/agents', tabLabel: '代理记录', repeatable: true, requiresSession: false }),
    },
  )

  const agentRecordPaneId = 'database:/agents::rec-other'
  restoreInspectorDbPaths({
    ...prevDbPaths,
    [agentRecordPaneId]: '/database/agents/record/agent-other',
  })

  const openedAgents: Array<{ agentId: string; keepUrl?: boolean }> = []
  const offOpenAgent = onAppEvent('biu:open-agent', (detail) => {
    if (detail) openedAgents.push(detail)
  })

  try {
    // 1. Independent mode: clicking Agent record tab stays under /w/default/... and emits no biu:open-agent
    setWorkbenchMode('independent')
    const independentNavs: string[] = []
    const indSession = makeFakeSessionView('agent-ctrl')
    const indView = render(
      <Workbench
        open
        width={960}
        onWidthChange={() => undefined}
        useSessionView={indSession.useSessionView as never}
        sessionView={indSession.sessionView as never}
        slots={slotSvc}
        renderSlot={() => null}
        collections={[{ path: '/agents' }]}
        locationPathname="/w/default"
        onNavigate={(to) => independentNavs.push(to)}
      />,
    )

    act(() => {
      emitAppEvent('biu:workbench-tab', { tabId: agentRecordPaneId })
    })
    await waitFor(() => {
      expect(indView.getByTestId(`inspector-tab-${agentRecordPaneId}`)).toBeTruthy()
    })
    fireEvent.click(indView.getByTestId(`inspector-tab-${agentRecordPaneId}`).querySelector('button.inspector-tab-main')!)
    await waitFor(() => {
      expect(indView.getByTestId(`inspector-tab-${agentRecordPaneId}`).getAttribute('aria-selected')).toBe('true')
    })
    expect(openedAgents).toEqual([])
    expect(independentNavs.filter((u) => u.startsWith('/agents/'))).toEqual([])
    indView.unmount()

    // 2. Follow mode: clicking Agent record tab keeps main session URL pinned to agent-ctrl
    setWorkbenchMode('follow')
    const followNavs: string[] = []
    const followSession = makeFakeSessionView('agent-ctrl')
    const followView = render(
      <Workbench
        open
        width={960}
        onWidthChange={() => undefined}
        useSessionView={followSession.useSessionView as never}
        sessionView={followSession.sessionView as never}
        slots={slotSvc}
        renderSlot={() => null}
        collections={[{ path: '/agents' }]}
        locationPathname="/agents/agent-ctrl"
        onNavigate={(to) => followNavs.push(to)}
      />,
    )

    act(() => {
      emitAppEvent('biu:workbench-tab', { tabId: agentRecordPaneId })
    })
    await waitFor(() => {
      expect(followView.getByTestId(`inspector-tab-${agentRecordPaneId}`)).toBeTruthy()
    })
    fireEvent.click(followView.getByTestId(`inspector-tab-${agentRecordPaneId}`).querySelector('button.inspector-tab-main')!)
    await waitFor(() => {
      expect(followView.getByTestId(`inspector-tab-${agentRecordPaneId}`).getAttribute('aria-selected')).toBe('true')
    })
    expect(openedAgents).toEqual([])
    expect(followNavs.some((u) => u.startsWith('/agents/agent-other'))).toBe(false)
    expect(followNavs.every((u) => u.startsWith('/agents/agent-ctrl'))).toBe(true)
  } finally {
    offOpenAgent()
    restoreInspectorDbPaths(prevDbPaths)
  }
})

test('Agent-bound terminal tabs disable duplicate & split-duplicate (keeping split-move) and show detach tooltip on close button', async () => {
  setWorkbenchMode('independent')
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = ctx.get('slots') as SlotsService
  slotSvc.place(
    'workbench-tabs',
    (props: Record<string, unknown>) => (
      <div data-testid="mock-terminal-pane" data-pane-id={String(props.paneId ?? '')}>
        Terminal
      </div>
    ),
    {
      key: 'terminal',
      props: () => ({ tabId: 'terminal', tabLabel: '终端', repeatable: true, requiresSession: false }),
    },
  )

  const { useSessionView, sessionView } = makeFakeSessionView(null)
  const view = render(
    <Workbench
      open
      width={960}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
      collections={[]}
    />,
  )

  act(() => {
    emitAppEvent('biu:workbench-tab', { tabId: 'terminal::agent-ag1' })
    emitAppEvent('biu:workbench-tab', { tabId: 'terminal::plain-1' })
    emitAppEvent('biu:inspector-caption', {
      id: 'terminal::agent-ag1',
      label: 'Agent One',
      icon: 'acp:agy',
      agentId: 'ag1',
      agentStatus: 'working',
    })
    emitAppEvent('biu:inspector-caption', {
      id: 'terminal::plain-1',
      label: 'Plain Shell',
      icon: 'terminal',
      statusDot: 'connected',
    })
  })

  await waitFor(() => {
    expect(view.getByTestId('inspector-tab-close-terminal::agent-ag1')).toBeTruthy()
    expect(view.getByTestId('inspector-tab-close-terminal::plain-1')).toBeTruthy()
  })

  // Close button tooltip on bound terminal tab explains background CLI keeps running
  const boundClose = view.getByTestId('inspector-tab-close-terminal::agent-ag1')
  expect(boundClose.getAttribute('title')).toBe('收起终端视图（后台 CLI 继续运行）')
  expect(boundClose.getAttribute('aria-label')).toBe('收起终端视图（后台 CLI 继续运行）')

  const plainClose = view.getByTestId('inspector-tab-close-terminal::plain-1')
  expect(plainClose.getAttribute('title')).toBe('关闭')

  // Right-click bound terminal tab: duplicate & split-duplicate are disabled/hidden, while split-move stays enabled
  fireEvent.contextMenu(view.getByTestId('inspector-tab-slot-terminal::agent-ag1'), { clientX: 80, clientY: 20 })
  await waitFor(() => expect(view.getByTestId('inspector-tab-context-menu')).toBeTruthy())
  expect(view.queryByTestId('inspector-ctx-duplicate')).toBeNull()
  expect(view.queryByTestId('inspector-ctx-split-right')).toBeNull()
  expect(view.queryByTestId('inspector-ctx-split-down')).toBeNull()
  expect(view.getByTestId('inspector-ctx-move-right')).toBeTruthy()
  expect(view.getByTestId('inspector-ctx-move-down')).toBeTruthy()

  // Right-click unbound terminal tab: duplicate & split-duplicate remain available
  fireEvent.contextMenu(view.getByTestId('inspector-tab-slot-terminal::plain-1'), { clientX: 160, clientY: 20 })
  await waitFor(() => expect(view.getByTestId('inspector-ctx-duplicate')).toBeTruthy())
  expect(view.getByTestId('inspector-ctx-split-right')).toBeTruthy()
  expect(view.getByTestId('inspector-ctx-split-down')).toBeTruthy()

  emitAppEvent('biu:inspector-caption', { id: 'terminal::agent-ag1', label: '' })
  emitAppEvent('biu:inspector-caption', { id: 'terminal::plain-1', label: '' })
})


test('Workbench trajectory tab renders bound agent mascot first, then timeline icon, then label, and degrades gracefully without mascot', async () => {
  const { TimelineGanttIcon } = await import('@biu/biu-ui/timeline-icon')
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = ctx.get('slots') as SlotsService
  slotSvc.place('workbench-tabs', () => <div data-testid="mock-traj-pane">Trajectory</div>, {
    key: 'trajectory',
    props: () => ({
      tabId: 'trajectory',
      tabLabel: '轨迹',
      tabIcon: TimelineGanttIcon,
      tabLeadingMascot: true,
      requiresSession: false,
    }),
  })

  const listeners = new Set<() => void>()
  let state: {
    agentId: string | null
    sessions: Array<{ id: string; title: string; updatedAt: number; mascot?: { shape: string; color: string; eye?: number } }>
    busyAgents: Record<string, boolean>
    focusCallId: null
    inspectorReady: boolean
    sessionInspector: undefined
  } = {
    agentId: 'agent-traj-1',
    sessions: [
      {
        id: 'agent-traj-1',
        title: '调试代理',
        updatedAt: Date.now(),
        mascot: { shape: 'gem', color: 'mint', eye: 1 },
      },
    ],
    busyAgents: {},
    focusCallId: null,
    inspectorReady: true,
    sessionInspector: undefined,
  }
  const sessionView = {
    get: () => state,
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    patchInspector: async () => undefined,
    ensureTrajectory: async () => undefined,
    releaseTrajectory: () => undefined,
    clearInspectCall: () => undefined,
  }
  const useSessionView = <T,>(selector: (s: typeof state) => T): T => selector(state)
  const setState = (patch: Partial<typeof state>) => {
    state = { ...state, ...patch }
    for (const fn of listeners) fn()
  }

  const view = render(
    <Workbench
      open
      width={960}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
      collections={[]}
    />,
  )

  act(() => {
    emitAppEvent('biu:workbench-tab', { tabId: 'trajectory' })
  })

  const tab = await view.findByTestId('inspector-tab-trajectory')
  const mascot = tab.querySelector('.sidebar-mascot')
  const timelineIcon = tab.querySelector('svg[data-icon="trajectory-timeline"]')
  const label = tab.querySelector('.inspector-tab-label')

  expect(mascot).not.toBeNull()
  expect(timelineIcon).not.toBeNull()
  expect(label?.textContent).toBe('轨迹')

  // Verify strict DOM order: mascot -> timeline icon -> label
  expect(Boolean(mascot!.compareDocumentPosition(timelineIcon!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
  expect(Boolean(timelineIcon!.compareDocumentPosition(label!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)

  // Graceful degradation when no agent is bound: no mascot, timeline icon + label remain
  act(() => {
    setState({ agentId: null, sessions: [] })
  })
  await waitFor(() => {
    const degradedTab = view.getByTestId('inspector-tab-trajectory')
    expect(degradedTab.querySelector('.sidebar-mascot')).toBeNull()
    expect(degradedTab.querySelector('svg[data-icon="trajectory-timeline"]')).not.toBeNull()
    expect(degradedTab.querySelector('.inspector-tab-label')?.textContent).toBe('轨迹')
  })
})
