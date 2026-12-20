/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest'
import { flushDeferredStorageWrites } from '@biu/web-client/client-storage'
import {
  FOLLOW_LAST_CONTEXT_KEY,
  FOLLOW_LAST_SPLIT_TREE_STORAGE_KEY,
  WORKBENCH_CATALOG_TAB_ID,
  createWorkbenchLayoutStore,
  readStoredSplitTree,
  sameSplitTree,
  writeStoredSplitTree,
} from './workbench-layout-store.ts'
import { createSingleLeaf, isSplitTree, listLeaves, ROOT_LEAF_ID, type SplitNode } from './workbench-split-tree.ts'

afterEach(() => {
  flushDeferredStorageWrites()
  window.localStorage.clear()
})

describe('workbench-layout-store (pure TS split-tree & tab state machine)', () => {
  it('opens, activates, pins, reorders, and protects pinned tabs on close', () => {
    const store = createWorkbenchLayoutStore()
    const api = store.getState()

    const s1 = api.openOrActivateTab(ROOT_LEAF_ID, 'database:pages')
    expect(s1.opened).toEqual(['database:pages'])
    expect(s1.activeTab).toBe('database:pages')

    const s2 = store.getState().openOrActivateTab(ROOT_LEAF_ID, 'database:tasks')
    expect(s2.opened).toEqual(['database:pages', 'database:tasks'])
    expect(s2.activeTab).toBe('database:tasks')

    // Pinning moves the tab to the front of its leaf
    const s3 = store.getState().togglePinTab(ROOT_LEAF_ID, 'database:tasks')
    expect(s3.pinned).toEqual(['database:tasks'])
    expect(s3.opened).toEqual(['database:tasks', 'database:pages'])

    // Closing a pinned tab is rejected
    expect(store.getState().closeTab('database:tasks')).toBeNull()

    // Closing an unpinned tab succeeds and falls back to the pinned tab
    const closed = store.getState().closeTab('database:pages')
    expect(closed?.removed).toEqual(['database:pages'])
    expect(closed?.snapshot.opened).toEqual(['database:tasks'])
    expect(closed?.snapshot.activeTab).toBe('database:tasks')
  })

  it('splits leaves, moves tabs across leaves, updates ratios, and collapses back', () => {
    const store = createWorkbenchLayoutStore({
      splitTree: createSingleLeaf(['tab-a', 'tab-b'], 'tab-a'),
    })

    const split = store.getState().splitLeafWithClone(ROOT_LEAF_ID, 'row', 'tab-a#2')
    expect(isSplitTree(split.tree)).toBe(true)
    const leaves = listLeaves(split.tree)
    expect(leaves).toHaveLength(2)
    expect(split.focusedLeafId).toBe(leaves[1]!.id)
    expect(split.activeTab).toBe('tab-a#2')

    // Drag tab-b onto right leaf center
    const dropped = store.getState().dropTabOnStage('tab-b', leaves[1]!.id, 'center')
    expect(dropped).not.toBeNull()
    const afterDropLeaves = listLeaves(dropped!.tree)
    expect(afterDropLeaves[0]!.opened).toEqual(['tab-a'])
    expect(afterDropLeaves[1]!.opened).toEqual(['tab-a#2', 'tab-b'])

    // Collapse back to single leaf
    const collapsed = store.getState().collapseSplits()
    expect(isSplitTree(collapsed.tree)).toBe(false)
    expect(collapsed.opened).toEqual(['tab-a', 'tab-a#2', 'tab-b'])
  })

  it('handles closeOtherTabsInLeaf, closeTabsToRightInLeaf, and addCatalogTab on empty leaf', () => {
    const store = createWorkbenchLayoutStore()
    const cat = store.getState().addCatalogTab(ROOT_LEAF_ID, 'catalog#2')
    expect(cat.opened).toEqual([WORKBENCH_CATALOG_TAB_ID, 'catalog#2'])
    expect(cat.activeTab).toBe('catalog#2')

    store.getState().openOrActivateTab(ROOT_LEAF_ID, 'tab-1')
    store.getState().openOrActivateTab(ROOT_LEAF_ID, 'tab-2')
    store.getState().togglePinTab(ROOT_LEAF_ID, 'tab-1')

    const right = store.getState().closeTabsToRightInLeaf(ROOT_LEAF_ID, WORKBENCH_CATALOG_TAB_ID)
    expect(right?.removed).toEqual(['catalog#2', 'tab-2'])
    expect(right?.snapshot.opened).toEqual(['tab-1', WORKBENCH_CATALOG_TAB_ID])

    const others = store.getState().closeOtherTabsInLeaf(ROOT_LEAF_ID, 'tab-1')
    expect(others?.removed).toEqual([WORKBENCH_CATALOG_TAB_ID])
    expect(others?.snapshot.opened).toEqual(['tab-1'])
  })

  it('persists follow:<agentId> splitTree to follow.__last__ fallback and restores it when agentId is empty', () => {
    const threePaneTree: SplitNode = {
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
    const opened = ['catalog', 'database:/pages::1', 'directory::1']

    writeStoredSplitTree('follow:sess-42', threePaneTree)
    flushDeferredStorageWrites()
    expect(window.localStorage.getItem(FOLLOW_LAST_SPLIT_TREE_STORAGE_KEY)).toBeTruthy()

    // Empty agentId ('follow:') and explicit 'follow:__last__' both fall back to follow.__last__
    const fromEmptyFollow = readStoredSplitTree('follow:', opened, 'directory::1')
    const fromLastKey = readStoredSplitTree(FOLLOW_LAST_CONTEXT_KEY, opened, 'directory::1')
    const fromRealSession = readStoredSplitTree('follow:sess-42', opened, 'directory::1')

    expect(sameSplitTree(fromEmptyFollow, threePaneTree)).toBe(true)
    expect(sameSplitTree(fromLastKey, threePaneTree)).toBe(true)
    expect(sameSplitTree(fromRealSession, threePaneTree)).toBe(true)

    // Writing an independent workbench splitTree must NOT overwrite follow.__last__
    const indTree = createSingleLeaf(['catalog'], 'catalog')
    writeStoredSplitTree('independent:default', indTree)
    flushDeferredStorageWrites()
    expect(sameSplitTree(readStoredSplitTree('follow:', opened, 'directory::1'), threePaneTree)).toBe(true)
  })

  it('skips store state notification when commitTree receives an identical tree, focus, and pinned list', () => {
    const tree = createSingleLeaf(['catalog', 'directory::1'], 'directory::1')
    const store = createWorkbenchLayoutStore({
      splitTree: tree,
      focusedLeafId: ROOT_LEAF_ID,
      pinned: ['catalog'],
    })

    let notifications = 0
    const unsub = store.subscribe(() => {
      notifications += 1
    })

    const clonedTree = createSingleLeaf(['catalog', 'directory::1'], 'directory::1')
    store.getState().commitTree(clonedTree, ROOT_LEAF_ID, {
      pinned: ['catalog'],
      emitOpened: false,
      persist: false,
    })
    expect(notifications).toBe(0)

    // Changing activeTab DOES notify
    store.getState().setTabInLeaf(ROOT_LEAF_ID, 'catalog', { persist: false })
    expect(notifications).toBe(1)
    unsub()
  })

  it('supports openTabWithPlacement in all 6 placements (tab/right/left/top/bottom/replace) with ratio, focus, and pin', () => {
    const store = createWorkbenchLayoutStore({
      splitTree: createSingleLeaf(['database:/pages::1'], 'database:/pages::1', ROOT_LEAF_ID),
    })

    // 1. Open right with custom ratio (new pane gets 0.4 -> first child ratio = 0.6)
    const right = store.getState().openTabWithPlacement(ROOT_LEAF_ID, 'terminal::t1', 'right', {
      ratio: 0.4,
      pin: true,
    })
    expect(listLeaves(right.snapshot.tree)).toHaveLength(2)
    expect(right.snapshot.tree.kind === 'split' && right.snapshot.tree.direction === 'row').toBe(true)
    expect(right.snapshot.tree.kind === 'split' ? right.snapshot.tree.ratio : 0).toBe(0.6)
    expect(right.snapshot.pinned).toContain('terminal::t1')
    expect(right.snapshot.focusedLeafId).toBe(right.leafId)

    // 2. Open bottom from the right leaf without stealing focus
    const bottom = store.getState().openTabWithPlacement(right.leafId, 'observability', 'bottom', {
      ratio: 0.3,
      focus: false,
    })
    expect(listLeaves(bottom.snapshot.tree)).toHaveLength(3)
    expect(bottom.snapshot.focusedLeafId).toBe(right.leafId)

    // 3. Open left from ROOT_LEAF_ID (first child gets 0.25)
    const left = store.getState().openTabWithPlacement(ROOT_LEAF_ID, 'directory::d1', 'left', {
      ratio: 0.25,
    })
    expect(listLeaves(left.snapshot.tree)).toHaveLength(4)
    expect(left.snapshot.focusedLeafId).toBe(left.leafId)

    // 4. Open top from left leaf
    const top = store.getState().openTabWithPlacement(left.leafId, 'plugin:demo', 'top', {
      ratio: 0.35,
    })
    expect(listLeaves(top.snapshot.tree)).toHaveLength(5)

    // 5. Replace active tab in top leaf
    const replaced = store.getState().openTabWithPlacement(top.leafId, 'database:/pages::2', 'replace')
    expect(listLeaves(replaced.snapshot.tree)).toHaveLength(5)
    expect(replaced.snapshot.activeTab).toBe('database:/pages::2')
    expect(replaced.snapshot.opened).not.toContain('plugin:demo')
  })

  it('supports moveTabWithPlacement, setPinTab, resizeBranch, applyDeclarativeLayout, and windowMeta pruning', () => {
    const store = createWorkbenchLayoutStore({
      splitTree: createSingleLeaf(['a', 'b'], 'a', ROOT_LEAF_ID),
      windowMeta: { a: { traceId: 'tr-1' }, b: { cwd: '/tmp' } },
    })

    const moved = store.getState().moveTabWithPlacement('b', 'right', ROOT_LEAF_ID, { ratio: 0.35 })
    expect(moved).not.toBeNull()
    expect(listLeaves(moved!.tree)).toHaveLength(2)
    expect(moved!.tree.kind === 'split' ? moved!.tree.ratio : 0).toBe(0.65)

    const resized = store.getState().resizeBranch({ paneId: ROOT_LEAF_ID }, 0.45)
    expect(resized?.tree.kind === 'split' ? resized.tree.ratio : 0).toBe(0.45)

    const pinned = store.getState().setPinTab('b', true)
    expect(pinned?.pinned).toEqual(['b'])
    const unpinned = store.getState().setPinTab('b', false)
    expect(unpinned?.pinned).toEqual([])

    // Closing 'b' prunes its windowMeta entry automatically
    const closed = store.getState().closeTab('b')
    expect(closed?.snapshot.windowMeta).toEqual({ a: { traceId: 'tr-1' } })

    // applyDeclarativeLayout builds a complete nested tree
    const applied = store.getState().applyDeclarativeLayout(
      {
        kind: 'split',
        direction: 'row',
        ratio: 0.55,
        first: { kind: 'leaf', focused: true, windows: ['doc-1'] },
        second: {
          kind: 'split',
          direction: 'column',
          ratio: 0.5,
          first: { kind: 'leaf', windows: ['term-1'] },
          second: { kind: 'leaf', windows: ['obs-1'] },
        },
      },
      { windowMeta: { 'term-1': { cwd: '/repo' } } },
    )
    expect(listLeaves(applied.tree)).toHaveLength(3)
    expect(applied.activeTab).toBe('doc-1')
    expect(applied.windowMeta).toEqual({ 'term-1': { cwd: '/repo' } })
  })
})
