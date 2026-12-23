/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { useEffect, type ReactNode } from 'react'
import { Context } from 'cordis'
import * as slots from '@biu/web-slots'
import type { SlotsService } from '@biu/web-slots'
import type { SessionInspectorBind } from '@biu/types/session'
import { flushDeferredStorageWrites } from '@biu/web-client/client-storage'
import { INSPECTOR_KEEP_ALIVE_LIMIT } from './inspector-panels.ts'
import { Workbench } from './workbench.tsx'
import { createWorkbenchLayoutStore, writeStoredSplitTree } from './workbench-layout-store.ts'
import type { SplitNode } from './workbench-split-tree.ts'
import {
  DEFAULT_CUSTOM_WORKBENCH_ID,
  getCustomWorkbenchBind,
  getWorkbenchState,
  resetWorkbenchStoreForTests,
  sameInspectorBind,
  saveCustomWorkbenchBind,
  setWorkbenchMode,
} from './workbench-store.ts'
import { WorkbenchLeafStage, WorkbenchStagePane, type WorkbenchTabMeta } from './workbench-stage-pane.tsx'
import { useWorkbenchDisplayState } from './workbench/use-workbench-catalog.ts'

afterEach(() => {
  cleanup()
  flushDeferredStorageWrites()
  resetWorkbenchStoreForTests()
  window.localStorage.clear()
  window.sessionStorage.clear()
  vi.restoreAllMocks()
})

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

function makeFourLeafTree(): SplitNode {
  return {
    kind: 'split',
    id: 'split-root',
    direction: 'row',
    ratio: 0.5,
    first: {
      kind: 'split',
      id: 'split-left',
      direction: 'column',
      ratio: 0.5,
      first: {
        kind: 'leaf',
        id: 'leaf-1',
        opened: ['terminal::t1', 'terminal::t5'],
        activeTab: 'terminal::t1',
      },
      second: {
        kind: 'leaf',
        id: 'leaf-2',
        opened: ['terminal::t2', 'terminal::t6'],
        activeTab: 'terminal::t2',
      },
    },
    second: {
      kind: 'split',
      id: 'split-right',
      direction: 'column',
      ratio: 0.5,
      first: {
        kind: 'leaf',
        id: 'leaf-3',
        opened: ['terminal::t3'],
        activeTab: 'terminal::t3',
      },
      second: {
        kind: 'leaf',
        id: 'leaf-4',
        opened: ['terminal::t4'],
        activeTab: 'terminal::t4',
      },
    },
  }
}

function makeSixLeafTree(): Extract<SplitNode, { kind: 'split' }> {
  return {
    kind: 'split',
    id: 'split-root',
    direction: 'row',
    ratio: 0.5,
    first: {
      kind: 'split',
      id: 'split-left',
      direction: 'column',
      ratio: 0.5,
      first: {
        kind: 'leaf',
        id: 'leaf-1',
        opened: ['terminal::t1', 'terminal::bg-1'],
        activeTab: 'terminal::t1',
      },
      second: {
        kind: 'split',
        id: 'split-left-bottom',
        direction: 'row',
        ratio: 0.5,
        first: {
          kind: 'leaf',
          id: 'leaf-2',
          opened: ['terminal::t2', 'terminal::bg-2'],
          activeTab: 'terminal::t2',
        },
        second: {
          kind: 'leaf',
          id: 'leaf-3',
          opened: ['terminal::t3'],
          activeTab: 'terminal::t3',
        },
      },
    },
    second: {
      kind: 'split',
      id: 'split-right',
      direction: 'column',
      ratio: 0.5,
      first: {
        kind: 'leaf',
        id: 'leaf-4',
        opened: ['terminal::t4'],
        activeTab: 'terminal::t4',
      },
      second: {
        kind: 'split',
        id: 'split-right-bottom',
        direction: 'row',
        ratio: 0.5,
        first: {
          kind: 'leaf',
          id: 'leaf-5',
          opened: ['terminal::t5'],
          activeTab: 'terminal::t5',
        },
        second: {
          kind: 'leaf',
          id: 'leaf-6',
          opened: ['terminal::t6'],
          activeTab: 'terminal::t6',
        },
      },
    },
  }
}

test('closing a split leaf in a 4-leaf split does not re-render or remount surviving WorkbenchStagePane contents', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = ctx.get('slots') as SlotsService

  const renderCounts = new Map<string, number>()
  const mountCounts = new Map<string, number>()
  const unmountCounts = new Map<string, number>()
  const leafStageRenders = new Map<string, number>()

  const memoObj = WorkbenchLeafStage as unknown as {
    type: (props: { leaf: { id: string } }) => unknown
  }
  const origLeafStageRender = memoObj.type
  vi.spyOn(memoObj, 'type').mockImplementation((props) => {
    leafStageRenders.set(props.leaf.id, (leafStageRenders.get(props.leaf.id) ?? 0) + 1)
    return origLeafStageRender(props)
  })

  function HeavyTerminalPane(props: Record<string, unknown>) {
    const paneId = String(props.paneId ?? '')
    renderCounts.set(paneId, (renderCounts.get(paneId) ?? 0) + 1)
    useEffect(() => {
      mountCounts.set(paneId, (mountCounts.get(paneId) ?? 0) + 1)
      return () => {
        unmountCounts.set(paneId, (unmountCounts.get(paneId) ?? 0) + 1)
      }
    }, [paneId])
    return <div data-testid={`heavy-pane-${paneId}`}>Pane {paneId}</div>
  }

  slotSvc.place('workbench-tabs', HeavyTerminalPane, {
    key: 'terminal',
    props: () => ({ tabId: 'terminal', tabLabel: 'Terminal', repeatable: true, requiresSession: false }),
  })

  const fourLeafTree = makeFourLeafTree()
  setWorkbenchMode('independent')
  saveCustomWorkbenchBind(DEFAULT_CUSTOM_WORKBENCH_ID, {
    tab: 'terminal::t1',
    opened: ['terminal::t1', 'terminal::t5', 'terminal::t2', 'terminal::t6', 'terminal::t3', 'terminal::t4'],
    pinned: [],
    splitTree: fourLeafTree,
    focusedLeafId: 'leaf-1',
  })
  writeStoredSplitTree(`independent:${DEFAULT_CUSTOM_WORKBENCH_ID}`, fourLeafTree)
  flushDeferredStorageWrites()

  const { useSessionView, sessionView } = makeFakeSessionView(null)

  const view = render(
    <Workbench
      open
      width={1200}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
      collections={[]}
    />,
  )

  await waitFor(() => {
    expect(view.getByTestId('heavy-pane-terminal::t1')).toBeTruthy()
    expect(view.getByTestId('heavy-pane-terminal::t2')).toBeTruthy()
    expect(view.getByTestId('heavy-pane-terminal::t3')).toBeTruthy()
    expect(view.getByTestId('heavy-pane-terminal::t4')).toBeTruthy()
  })

  // Record baseline render counts before closing an unfocused leaf
  const beforeCloseUnfocused = {
    t1: renderCounts.get('terminal::t1') ?? 0,
    t2: renderCounts.get('terminal::t2') ?? 0,
    t3: renderCounts.get('terminal::t3') ?? 0,
    leaf1: leafStageRenders.get('leaf-1') ?? 0,
    leaf2: leafStageRenders.get('leaf-2') ?? 0,
    leaf3: leafStageRenders.get('leaf-3') ?? 0,
  }

  fireEvent.click(view.getByTestId('workbench-pane-close-leaf-4'))

  await waitFor(() => {
    expect(view.queryByTestId('heavy-pane-terminal::t4')).toBeNull()
  })

  // Closing leaf-4 must NOT re-render surviving WorkbenchLeafStage or heavy WorkbenchStagePane contents
  expect(unmountCounts.get('terminal::t4')).toBe(1)
  expect(leafStageRenders.get('leaf-1')).toBe(beforeCloseUnfocused.leaf1)
  expect(leafStageRenders.get('leaf-2')).toBe(beforeCloseUnfocused.leaf2)
  expect(leafStageRenders.get('leaf-3')).toBe(beforeCloseUnfocused.leaf3)
  expect(renderCounts.get('terminal::t1')).toBe(beforeCloseUnfocused.t1)
  expect(renderCounts.get('terminal::t2')).toBe(beforeCloseUnfocused.t2)
  expect(renderCounts.get('terminal::t3')).toBe(beforeCloseUnfocused.t3)
  expect(unmountCounts.get('terminal::t1') ?? 0).toBe(0)
  expect(unmountCounts.get('terminal::t2') ?? 0).toBe(0)
  expect(unmountCounts.get('terminal::t3') ?? 0).toBe(0)

  // Now close the FOCUSED leaf (leaf-1) — focus shifts to leaf-2 (only leaf-2 receives focused=true);
  // leaf-3 stage and heavy pane must have 0 renders, and leaf-2 must never unmount/remount!
  fireEvent.click(view.getByTestId('workbench-pane-close-leaf-1'))

  await waitFor(() => {
    expect(view.queryByTestId('heavy-pane-terminal::t1')).toBeNull()
  })

  expect(unmountCounts.get('terminal::t1')).toBe(1)
  expect(leafStageRenders.get('leaf-3')).toBe(beforeCloseUnfocused.leaf3)
  expect(renderCounts.get('terminal::t2')).toBe(beforeCloseUnfocused.t2 + 1)
  expect(renderCounts.get('terminal::t3')).toBe(beforeCloseUnfocused.t3)
  expect(mountCounts.get('terminal::t2')).toBe(1)
  expect(mountCounts.get('terminal::t3')).toBe(1)
  expect(unmountCounts.get('terminal::t2') ?? 0).toBe(0)
  expect(unmountCounts.get('terminal::t3') ?? 0).toBe(0)
})

test('useWorkbenchDisplayState avoids double synchronous renders, stabilizes meta/mountedSet, and uses dynamic keep-alive capacity', () => {
  expect(INSPECTOR_KEEP_ALIVE_LIMIT).toBe(5)

  const sixLeafTree = makeSixLeafTree()
  const layoutStore = createWorkbenchLayoutStore({
    splitTree: sixLeafTree,
    focusedLeafId: 'leaf-1',
    pinned: [],
  })

  const displayTabs: WorkbenchTabMeta[] = [
    {
      entry: { id: 'terminal', order: 1, Component: () => null },
      id: 'terminal',
      label: 'Terminal',
      Icon: undefined,
      iconName: '',
      description: '',
      Tab: undefined,
      ensureTrajectory: false,
      focusOnCall: false,
      common: false,
      repeatable: true,
      action: '',
    },
  ]
  const t = ((key: string) => key) as never

  let renders = 0
  let latest: ReturnType<typeof useWorkbenchDisplayState> | null = null

  function Harness({ splitTree, opened }: { splitTree: SplitNode; opened: string[] }) {
    renders += 1
    latest = useWorkbenchDisplayState({
      open: true,
      splitTree,
      opened,
      displayTabs,
      layoutStore,
      t,
      locale: 'zh-CN',
    })
    return null
  }

  const initialOpened = [
    'terminal::t1',
    'terminal::bg-1',
    'terminal::t2',
    'terminal::bg-2',
    'terminal::t3',
    'terminal::t4',
    'terminal::t5',
    'terminal::t6',
  ]

  const view = render(<Harness splitTree={sixLeafTree} opened={initialOpened} />)

  // Initial mount must complete in a single synchronous render (no useLayoutEffect setState bounce)
  expect(renders).toBe(1)
  expect(latest).not.toBeNull()

  // All 6 visible leaves must be mounted simultaneously (dynamic limit = Math.max(5, 6 + 3) = 9)
  for (const id of ['terminal::t1', 'terminal::t2', 'terminal::t3', 'terminal::t4', 'terminal::t5', 'terminal::t6']) {
    expect(latest!.mountedSet.has(id)).toBe(true)
  }

  const initialMountedSet = latest!.mountedSet
  const initialMetaById = new Map(latest!.headerTabById)

  // Updating split ratio (same visible tabs) must keep mountedSet & headerTabById referentially identical in 1 render
  const resizedTree: SplitNode = { ...sixLeafTree, ratio: 0.62 }
  view.rerender(<Harness splitTree={resizedTree} opened={initialOpened} />)
  expect(renders).toBe(2)
  expect(latest!.mountedSet).toBe(initialMountedSet)
  expect(latest!.headerTabById.get('terminal::t1')).toBe(initialMetaById.get('terminal::t1'))

  // Activate background tabs bg-1 and bg-2 in leaf-1 and leaf-2, then switch back to t1 and t2:
  // Dynamic keep-alive limit (9) keeps all 6 visible + 2 recent background tabs = 8 panes mounted with no eviction!
  const withBgActive = layoutStore.getState().setTabInLeaf('leaf-1', 'terminal::bg-1').tree
  view.rerender(<Harness splitTree={withBgActive} opened={initialOpened} />)
  expect(renders).toBe(3)
  const withBothBg = layoutStore.getState().setTabInLeaf('leaf-2', 'terminal::bg-2').tree
  view.rerender(<Harness splitTree={withBothBg} opened={initialOpened} />)
  expect(renders).toBe(4)
  const backToT1 = layoutStore.getState().setTabInLeaf('leaf-1', 'terminal::t1').tree
  view.rerender(<Harness splitTree={backToT1} opened={initialOpened} />)
  expect(renders).toBe(5)
  const backToT2 = layoutStore.getState().setTabInLeaf('leaf-2', 'terminal::t2').tree
  view.rerender(<Harness splitTree={backToT2} opened={initialOpened} />)
  expect(renders).toBe(6)

  for (const id of initialOpened) {
    expect(latest!.mountedSet.has(id)).toBe(true)
  }

  // Close leaf-6: must complete in exactly 1 render (no double render) and keep surviving WorkbenchTabMeta references stable
  const afterClose = layoutStore.getState().closeLeaf('leaf-6').snapshot
  view.rerender(<Harness splitTree={afterClose.tree} opened={afterClose.opened} />)
  expect(renders).toBe(7)
  expect(latest!.mountedSet.has('terminal::t6')).toBe(false)
  for (const id of ['terminal::t1', 'terminal::t2', 'terminal::t3', 'terminal::t4', 'terminal::t5', 'terminal::bg-1', 'terminal::bg-2']) {
    expect(latest!.mountedSet.has(id)).toBe(true)
    expect(latest!.headerTabById.get(id)).toBe(initialMetaById.get(id))
  }
})

test('sameInspectorBind and saveCustomWorkbenchBind detect structural changes accurately without JSON.stringify diffing', () => {
  const baseTree = makeFourLeafTree()
  const bindA: SessionInspectorBind = {
    tab: 'terminal::t1',
    opened: ['terminal::t1', 'terminal::t2', 'terminal::t3', 'terminal::t4'],
    pinned: ['terminal::t1'],
    focusedLeafId: 'leaf-1',
    dbPaths: {
      'database:/pages::1': '/database/pages/a',
      'database:/pages::2': '/database/pages/b',
    },
    splitTree: baseTree,
    windowMeta: {
      'terminal::t1': { terminalId: 't1', nested: { tags: ['a', 'b'], count: 2 } },
      'plugin:demo': { params: { view: 'grid' } },
    },
  }

  // Deep clone with different property insertion order in dbPaths & windowMeta
  const bindClone: SessionInspectorBind = {
    tab: 'terminal::t1',
    opened: ['terminal::t1', 'terminal::t2', 'terminal::t3', 'terminal::t4'],
    pinned: ['terminal::t1'],
    focusedLeafId: 'leaf-1',
    dbPaths: {
      'database:/pages::2': '/database/pages/b',
      'database:/pages::1': '/database/pages/a',
    },
    splitTree: structuredClone(baseTree),
    windowMeta: {
      'plugin:demo': { params: { view: 'grid' } },
      'terminal::t1': { nested: { count: 2, tags: ['a', 'b'] }, terminalId: 't1' },
    },
  }

  expect(sameInspectorBind(bindA, bindClone)).toBe(true)
  expect(sameInspectorBind(bindA, { ...bindClone, tab: 'terminal::t2' })).toBe(false)
  expect(sameInspectorBind(bindA, { ...bindClone, focusedLeafId: 'leaf-2' })).toBe(false)
  expect(sameInspectorBind(bindA, { ...bindClone, opened: ['terminal::t1', 'terminal::t2'] })).toBe(false)
  expect(sameInspectorBind(bindA, { ...bindClone, pinned: [] })).toBe(false)
  expect(
    sameInspectorBind(bindA, {
      ...bindClone,
      dbPaths: { 'database:/pages::1': '/database/pages/other', 'database:/pages::2': '/database/pages/b' },
    }),
  ).toBe(false)
  expect(
    sameInspectorBind(bindA, {
      ...bindClone,
      splitTree: { ...(baseTree as Extract<SplitNode, { kind: 'split' }>), ratio: 0.65 },
    }),
  ).toBe(false)
  expect(
    sameInspectorBind(bindA, {
      ...bindClone,
      windowMeta: {
        ...bindClone.windowMeta,
        'terminal::t1': { terminalId: 't1', nested: { tags: ['a', 'c'], count: 2 } },
      },
    }),
  ).toBe(false)

  // Verify saveCustomWorkbenchBind skips redundant work & JSON.stringify on identical saves,
  // and does not double-stringify when comparing prevBind vs normalized on ratio changes.
  saveCustomWorkbenchBind(DEFAULT_CUSTOM_WORKBENCH_ID, bindA, { syncRemote: false })
  const stringifySpy = vi.spyOn(JSON, 'stringify')

  // Identical bind: 0 JSON.stringify calls
  saveCustomWorkbenchBind(DEFAULT_CUSTOM_WORKBENCH_ID, bindClone, { syncRemote: false })
  expect(stringifySpy).toHaveBeenCalledTimes(0)

  // Ratio-only change: detected by sameInspectorBind (only storage serialization calls stringify, never diffing)
  const ratioChangedBind: SessionInspectorBind = {
    ...bindClone,
    splitTree: { ...(baseTree as Extract<SplitNode, { kind: 'split' }>), ratio: 0.7 },
  }
  saveCustomWorkbenchBind(DEFAULT_CUSTOM_WORKBENCH_ID, ratioChangedBind, { syncRemote: false })
  // Only 2 writes (workbenches list + legacy active bind), NOT 4 (no prevBind + normalized diff stringify)
  expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(2)
  const stored = getCustomWorkbenchBind(DEFAULT_CUSTOM_WORKBENCH_ID)
  expect(stored?.splitTree?.kind === 'split' ? stored.splitTree.ratio : null).toBe(0.7)
})

test('workbench.css applies CSS containment per split leaf and strict containment while resizing', () => {
  const css = readFileSync(resolve(import.meta.dirname, './workbench.css'), 'utf8')
  expect(css).toMatch(/\.inspector-split-leaf\.is-flat\s*\{[^}]*contain:\s*layout style;/s)
  expect(css).toMatch(/\.inspector-stage\.is-split-resizing\s+\.inspector-split-leaf\s*\{[^}]*contain:\s*strict;/s)
})

test('WorkbenchLeafStage memo stays intact for surviving leaves on close-leaf and unrelated session updates', () => {
  const tree = makeFourLeafTree()
  const layoutStore = createWorkbenchLayoutStore({
    splitTree: tree,
    focusedLeafId: 'leaf-1',
    pinned: [],
  })

  const displayTabs: WorkbenchTabMeta[] = [
    {
      entry: { id: 'terminal', order: 1, Component: ({ paneId }: { paneId: string }) => <div>{paneId}</div> },
      id: 'terminal',
      label: 'Terminal',
      Icon: undefined,
      iconName: '',
      description: '',
      Tab: undefined,
      ensureTrajectory: false,
      focusOnCall: false,
      common: false,
      repeatable: true,
      action: '',
    },
  ]
  const t = ((key: string) => key) as never
  const renderSlot = () => null
  const onPickOffer = () => undefined
  const onOpenDirectory = () => undefined

  const stageRenders = new Map<string, number>()
  const memoObj = WorkbenchLeafStage as unknown as {
    type: (props: { leaf: { id: string } }) => unknown
  }
  const origRender = memoObj.type
  vi.spyOn(memoObj, 'type').mockImplementation((props) => {
    stageRenders.set(props.leaf.id, (stageRenders.get(props.leaf.id) ?? 0) + 1)
    return origRender(props)
  })

  function SplitStagesHarness({
    splitTree,
    opened,
    focusedLeafId,
    sessions,
  }: {
    splitTree: SplitNode
    opened: string[]
    focusedLeafId: string
    sessions: Array<{ id: string; title: string }>
  }) {
    const { headerTabById, mountedSet, homeOffers, homeCatalogItems } = useWorkbenchDisplayState({
      open: true,
      splitTree,
      opened,
      displayTabs,
      layoutStore,
      t,
      locale: 'zh-CN',
    })
    const leaves =
      splitTree.kind === 'leaf'
        ? [splitTree]
        : (function collect(node: SplitNode): Array<Extract<SplitNode, { kind: 'leaf' }>> {
            return node.kind === 'leaf' ? [node] : [...collect(node.first), ...collect(node.second)]
          })(splitTree)

    return (
      <>
        {leaves.map((leaf) => (
          <WorkbenchLeafStage
            key={leaf.id}
            leaf={leaf}
            layoutStore={layoutStore}
            isSingle={false}
            isFocused={leaf.id === focusedLeafId}
            open
            headerTabById={headerTabById}
            mountedSet={mountedSet}
            homeOffers={homeOffers}
            homeCatalogItems={homeCatalogItems}
            sessions={sessions}
            renderSlot={renderSlot}
            onPickOffer={onPickOffer}
            onOpenDirectory={onOpenDirectory}
          />
        ))}
      </>
    )
  }

  const initialOpened = ['terminal::t1', 'terminal::t5', 'terminal::t2', 'terminal::t6', 'terminal::t3', 'terminal::t4']
  const view = render(
    <SplitStagesHarness
      splitTree={tree}
      opened={initialOpened}
      focusedLeafId="leaf-1"
      sessions={[{ id: 'a1', title: 'Agent 1' }]}
    />,
  )

  expect(stageRenders.get('leaf-1')).toBe(1)
  expect(stageRenders.get('leaf-2')).toBe(1)
  expect(stageRenders.get('leaf-3')).toBe(1)
  expect(stageRenders.get('leaf-4')).toBe(1)

  // Close unfocused leaf-4: surviving WorkbenchLeafStage instances must have 0 additional renders
  const closed = layoutStore.getState().closeLeaf('leaf-4').snapshot
  view.rerender(
    <SplitStagesHarness
      splitTree={closed.tree}
      opened={closed.opened}
      focusedLeafId={closed.focusedLeafId}
      sessions={[{ id: 'a1', title: 'Agent 1' }]}
    />,
  )
  expect(stageRenders.get('leaf-1')).toBe(1)
  expect(stageRenders.get('leaf-2')).toBe(1)
  expect(stageRenders.get('leaf-3')).toBe(1)

  // Unrelated sessions list update: leaves displaying terminal panes must have 0 additional renders
  view.rerender(
    <SplitStagesHarness
      splitTree={closed.tree}
      opened={closed.opened}
      focusedLeafId={closed.focusedLeafId}
      sessions={[{ id: 'a1', title: 'Agent 1 updated' }, { id: 'a2', title: 'Agent 2' }]}
    />,
  )
  expect(stageRenders.get('leaf-1')).toBe(1)
  expect(stageRenders.get('leaf-2')).toBe(1)
  expect(stageRenders.get('leaf-3')).toBe(1)
})

test('saveCustomWorkbenchBind skips workbenchStore snapshot updates when only active tab or focusedLeafId changes', () => {
  const baseBind: SessionInspectorBind = {
    tab: 'terminal::t1',
    opened: ['terminal::t1', 'terminal::t2'],
    pinned: [],
    focusedLeafId: 'leaf-1',
  }
  saveCustomWorkbenchBind(DEFAULT_CUSTOM_WORKBENCH_ID, baseBind, { syncRemote: false })
  const stateBefore = getWorkbenchState()

  // Pure active-tab switch: must NOT replace workbenchStore snapshot or clone workbenches for subscribers
  saveCustomWorkbenchBind(
    DEFAULT_CUSTOM_WORKBENCH_ID,
    { ...baseBind, tab: 'terminal::t2' },
    { syncRemote: false },
  )
  expect(getWorkbenchState()).toBe(stateBefore)
  expect(getCustomWorkbenchBind(DEFAULT_CUSTOM_WORKBENCH_ID)?.tab).toBe('terminal::t2')

  // Pure focus switch: also must NOT replace workbenchStore snapshot
  saveCustomWorkbenchBind(
    DEFAULT_CUSTOM_WORKBENCH_ID,
    { ...baseBind, tab: 'terminal::t2', focusedLeafId: 'leaf-2' },
    { syncRemote: false },
  )
  expect(getWorkbenchState()).toBe(stateBefore)
  expect(getCustomWorkbenchBind(DEFAULT_CUSTOM_WORKBENCH_ID)?.focusedLeafId).toBe('leaf-2')

  // Structural opened-tabs change DOES update the store snapshot
  saveCustomWorkbenchBind(
    DEFAULT_CUSTOM_WORKBENCH_ID,
    { ...baseBind, tab: 'terminal::t3', opened: ['terminal::t1', 'terminal::t2', 'terminal::t3'] },
    { syncRemote: false },
  )
  expect(getWorkbenchState()).not.toBe(stateBefore)
  expect(getCustomWorkbenchBind(DEFAULT_CUSTOM_WORKBENCH_ID)?.opened).toEqual([
    'terminal::t1',
    'terminal::t2',
    'terminal::t3',
  ])
})

test('PERF-11: inactive Keep-Alive WorkbenchStagePane freezes hidden re-renders until re-activated', () => {
  let renders = 0
  let lastSeenSlot = ''

  function HeavyKeepAlivePane({ renderSlot }: { renderSlot?: (name: string) => ReactNode }) {
    renders += 1
    lastSeenSlot = String(renderSlot?.('badge') ?? '')
    return <div data-testid="frozen-pane-body">{lastSeenSlot}</div>
  }

  const slotV1 = () => 'v1'
  const slotV2 = () => 'v2'
  const slotV3 = () => 'v3'

  const view = render(
    <WorkbenchStagePane
      paneId="database:/pages"
      active={false}
      focused={false}
      component={HeavyKeepAlivePane}
      entryProps={() => ({ version: 1 })}
      renderSlot={slotV1}
    />,
  )
  expect(renders).toBe(1)
  expect(view.getByTestId('inspector-database:/pages').getAttribute('data-frozen')).toBe('true')

  // Prop churn (new entryProps / renderSlot) while inactive MUST be completely frozen (0 re-renders)
  view.rerender(
    <WorkbenchStagePane
      paneId="database:/pages"
      active={false}
      focused={false}
      component={HeavyKeepAlivePane}
      entryProps={() => ({ version: 2 })}
      renderSlot={slotV2}
    />,
  )
  expect(renders).toBe(1)
  expect(lastSeenSlot).toBe('v1')

  // Activating the pane immediately unfreezes and paints the latest props
  view.rerender(
    <WorkbenchStagePane
      paneId="database:/pages"
      active={true}
      focused={true}
      component={HeavyKeepAlivePane}
      entryProps={() => ({ version: 3 })}
      renderSlot={slotV3}
    />,
  )
  expect(renders).toBe(2)
  expect(lastSeenSlot).toBe('v3')
  expect(view.getByTestId('inspector-database:/pages').getAttribute('data-frozen')).toBe('false')
})
