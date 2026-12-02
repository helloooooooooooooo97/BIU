import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  allOpenedTabs,
  closeLeafInTree,
  closeTabInTree,
  collapseToSingleLeaf,
  collectTopEdgeLeafIds,
  createSingleLeaf,
  findLeaf,
  findRightSiblingLeaf,
  findTopLeftLeafId,
  findTopRightLeafId,
  isSplitTree,
  listLeaves,
  moveTabToLeaf,
  moveTabToSplitEdge,
  normalizeSplitTree,
  openTabInRightSplit,
  resolvePaneDropZone,
  setSplitRatio,
  splitLeaf,
} from './workbench-split-tree.ts'

describe('workbench-split-tree', () => {
  test('supports arbitrary nested Split Right (row) and Split Down (column) with independent tabs', () => {
    const root = createSingleLeaf(['pages::1', 'tags'], 'pages::1')
    assert.equal(isSplitTree(root), false)

    // Split right
    const step1 = splitLeaf(root, root.id, 'row', 'pages::2')
    assert.equal(isSplitTree(step1.tree), true)
    assert.equal(listLeaves(step1.tree).length, 2)
    assert.deepEqual(allOpenedTabs(step1.tree), ['pages::1', 'tags', 'pages::2'])

    // Split down inside the right leaf
    const step2 = splitLeaf(step1.tree, step1.newLeafId, 'column', 'pages::3')
    assert.equal(listLeaves(step2.tree).length, 3)
    assert.deepEqual(allOpenedTabs(step2.tree), ['pages::1', 'tags', 'pages::2', 'pages::3'])
    assert.equal(findLeaf(step2.tree, step2.newLeafId)?.activeTab, 'pages::3')

    // Adjust ratio clamps cleanly
    if (step2.tree.kind === 'split') {
      const resized = setSplitRatio(step2.tree, step2.tree.id, 0.95)
      assert.equal(resized.kind === 'split' ? resized.ratio : 0, 0.85)
    }
  })

  test('closing last tab in a split leaf automatically collapses the branch', () => {
    const root = createSingleLeaf(['pages::1'], 'pages::1')
    const { tree: split, newLeafId } = splitLeaf(root, root.id, 'row', 'pages::2')
    assert.equal(listLeaves(split).length, 2)

    const closed = closeTabInTree(split, 'pages::2', newLeafId)
    assert.equal(isSplitTree(closed.tree), false)
    assert.equal(closed.focusedLeafId, root.id)
    assert.deepEqual(allOpenedTabs(closed.tree), ['pages::1'])
  })

  test('moving tab across leaves and to split edges prunes empty source leaves automatically', () => {
    const root = createSingleLeaf(['pages::1', 'pages::2', 'tags'], 'pages::1')
    // Drag 'tags' to right edge of root leaf -> creates a right split with 'tags'
    const edgeSplit = moveTabToSplitEdge(root, 'tags', root.id, 'right')
    assert.equal(listLeaves(edgeSplit.tree).length, 2)
    assert.deepEqual(findLeaf(edgeSplit.tree, root.id)?.opened, ['pages::1', 'pages::2'])
    assert.deepEqual(findLeaf(edgeSplit.tree, edgeSplit.focusedLeafId)?.opened, ['tags'])

    // Drag 'tags' back to center of root leaf -> right leaf becomes empty and auto-collapses!
    const movedBack = moveTabToLeaf(edgeSplit.tree, 'tags', root.id, 'pages::1', 'before')
    assert.equal(isSplitTree(movedBack.tree), false)
    assert.deepEqual(allOpenedTabs(movedBack.tree), ['tags', 'pages::1', 'pages::2'])

    // Splitting a single-tab leaf onto its own edge is a safe no-op
    const single = createSingleLeaf(['only'], 'only')
    const noop = moveTabToSplitEdge(single, 'only', single.id, 'bottom')
    assert.equal(isSplitTree(noop.tree), false)
  })

  test('closeLeafInTree and collapseToSingleLeaf preserve surviving tabs cleanly', () => {
    const root = createSingleLeaf(['a', 'b'], 'a')
    const s1 = splitLeaf(root, root.id, 'row', 'c')
    const s2 = splitLeaf(s1.tree, s1.newLeafId, 'column', 'd')

    const closed = closeLeafInTree(s2.tree, s2.newLeafId, s2.newLeafId)
    assert.deepEqual(closed.removedTabs, ['d'])
    assert.equal(listLeaves(closed.tree).length, 2)

    const merged = collapseToSingleLeaf(closed.tree, closed.focusedLeafId)
    assert.equal(isSplitTree(merged.tree), false)
    assert.deepEqual(merged.tree.opened, ['a', 'b', 'c'])
  })

  test('resolvePaneDropZone classifies left/right/top/bottom edges and center accurately', () => {
    const rect = { left: 100, top: 100, width: 400, height: 200 }
    assert.equal(resolvePaneDropZone(120, 200, rect), 'left')
    assert.equal(resolvePaneDropZone(485, 200, rect), 'right')
    assert.equal(resolvePaneDropZone(300, 110, rect), 'top')
    assert.equal(resolvePaneDropZone(300, 290, rect), 'bottom')
    assert.equal(resolvePaneDropZone(300, 200, rect), 'center')
  })

  test('normalizeSplitTree reconciles persisted layout with updated valid opened tabs', () => {
    const root = createSingleLeaf(['a', 'b'], 'a')
    const { tree } = splitLeaf(root, root.id, 'column', 'c')
    const serialized = JSON.parse(JSON.stringify(tree))

    // 'c' was deleted externally, 'd' was added externally -> split collapses and 'd' attaches cleanly
    const reconciled = normalizeSplitTree(serialized, ['a', 'b', 'd'], 'a')
    assert.equal(isSplitTree(reconciled), false)
    assert.deepEqual(allOpenedTabs(reconciled), ['a', 'b', 'd'])

    // When all split tabs are still valid, structure and ratio survive intact
    const kept = normalizeSplitTree(serialized, ['a', 'b', 'c'], 'a')
    assert.equal(isSplitTree(kept), true)
    assert.equal(listLeaves(kept).length, 2)
  })

  test('finds top-left, top-right, and top-edge leaves accurately across nested splits', () => {
    const root = createSingleLeaf(['a'], 'a', 'leaf-a')
    const { tree: twoCol, newLeafId: leafB } = splitLeaf(root, 'leaf-a', 'row', 'b')
    // Split the whole top row downward by splitting leaf-a downward and checking column(row(A,B), C)
    const three = {
      kind: 'split' as const,
      id: 'split-outer',
      direction: 'column' as const,
      ratio: 0.5,
      first: twoCol,
      second: createSingleLeaf(['c'], 'c', 'leaf-c'),
    }
    assert.equal(findTopLeftLeafId(three), 'leaf-a')
    assert.equal(findTopRightLeafId(three), leafB)
    assert.deepEqual([...collectTopEdgeLeafIds(three)].sort(), ['leaf-a', leafB].sort())
  })

  test('openTabInRightSplit creates a right split once and reuses an existing right sibling leaf', () => {
    const root = createSingleLeaf(['database:/pages'], 'database:/pages', 'leaf-left')
    assert.equal(findRightSiblingLeaf(root, 'leaf-left'), null)

    // 1. Single pane -> splits rightward with new tab focused on right
    const first = openTabInRightSplit(root, 'leaf-left', 'database:/pages::r1')
    assert.equal(isSplitTree(first.tree), true)
    assert.equal(listLeaves(first.tree).length, 2)
    assert.equal(findRightSiblingLeaf(first.tree, 'leaf-left')?.id, first.leafId)
    assert.deepEqual(findLeaf(first.tree, first.leafId)?.opened, ['database:/pages::r1'])

    // 2. Opening another right split from the left pane reuses the existing right pane instead of adding a 3rd column
    const second = openTabInRightSplit(first.tree, 'leaf-left', 'database:/pages::r2')
    assert.equal(listLeaves(second.tree).length, 2)
    assert.equal(second.leafId, first.leafId)
    assert.deepEqual(findLeaf(second.tree, second.leafId)?.opened, ['database:/pages::r1', 'database:/pages::r2'])
    assert.equal(findLeaf(second.tree, second.leafId)?.activeTab, 'database:/pages::r2')

    // 3. Opening a right split from the rightmost pane splits it rightward into a 3rd column
    const third = openTabInRightSplit(second.tree, second.leafId, 'database:/pages::r3')
    assert.equal(listLeaves(third.tree).length, 3)
    assert.deepEqual(findLeaf(third.tree, third.leafId)?.opened, ['database:/pages::r3'])

    // 4. Empty workbench leaf seeds fallback tab before splitting
    const empty = createSingleLeaf([], '', 'leaf-empty')
    const seeded = openTabInRightSplit(empty, 'leaf-empty', 'database:/pages::r4', 'catalog')
    assert.equal(listLeaves(seeded.tree).length, 2)
    assert.deepEqual(findLeaf(seeded.tree, 'leaf-empty')?.opened, ['catalog'])
    assert.deepEqual(findLeaf(seeded.tree, seeded.leafId)?.opened, ['database:/pages::r4'])
  })
})
