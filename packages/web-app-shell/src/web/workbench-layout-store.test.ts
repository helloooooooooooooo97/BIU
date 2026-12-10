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

  it('persists follow:<sessionId> splitTree to follow.__last__ fallback and restores it when sessionId is empty', () => {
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

    // Empty sessionId ('follow:') and explicit 'follow:__last__' both fall back to follow.__last__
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
})
