import { describe, expect, it } from 'vitest'
import { createWorkbenchLayoutStore, WORKBENCH_CATALOG_TAB_ID } from './workbench-layout-store.ts'
import { createSingleLeaf, isSplitTree, listLeaves, ROOT_LEAF_ID } from './workbench-split-tree.ts'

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
})
