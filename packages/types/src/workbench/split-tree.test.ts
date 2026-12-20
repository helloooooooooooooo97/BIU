import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  allOpenedTabs,
  buildSplitTreeFromDeclarativeLayout,
  closeLeafInTree,
  closeTabInTree,
  collapseToSingleLeaf,
  collectTopEdgeLeafIds,
  computePositionHints,
  computeSplitLayout,
  createSingleLeaf,
  findLeaf,
  findParentBranchForLeaf,
  findRightSiblingLeaf,
  findTopLeftLeafId,
  findTopRightLeafId,
  isSplitTree,
  listLeaves,
  moveTabToLeaf,
  moveTabToSplitEdge,
  normalizeSplitTree,
  openTabInRightSplit,
  openTabWithPlacement,
  resolvePaneDropZone,
  ROOT_LEAF_ID,
  sameSplitTree,
  sanitizeSplitTree,
  setSplitRatio,
  splitLeaf,
  type SplitNode,
} from './split-tree.ts'

describe('@biu/types/workbench/split-tree', () => {
  test('supports arbitrary nested Split Right (row) and Split Down (column) with independent tabs', () => {
    const root = createSingleLeaf(['pages::1', 'tags'], 'pages::1')
    assert.equal(isSplitTree(root), false)

    const step1 = splitLeaf(root, root.id, 'row', 'pages::2')
    assert.equal(isSplitTree(step1.tree), true)
    assert.equal(listLeaves(step1.tree).length, 2)
    assert.deepEqual(allOpenedTabs(step1.tree), ['pages::1', 'tags', 'pages::2'])

    const step2 = splitLeaf(step1.tree, step1.newLeafId, 'column', 'pages::3')
    assert.equal(listLeaves(step2.tree).length, 3)
    assert.deepEqual(allOpenedTabs(step2.tree), ['pages::1', 'tags', 'pages::2', 'pages::3'])
    assert.equal(findLeaf(step2.tree, step2.newLeafId)?.activeTab, 'pages::3')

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
    const edgeSplit = moveTabToSplitEdge(root, 'tags', root.id, 'right')
    assert.equal(listLeaves(edgeSplit.tree).length, 2)
    assert.deepEqual(findLeaf(edgeSplit.tree, root.id)?.opened, ['pages::1', 'pages::2'])
    assert.deepEqual(findLeaf(edgeSplit.tree, edgeSplit.focusedLeafId)?.opened, ['tags'])

    const movedBack = moveTabToLeaf(edgeSplit.tree, 'tags', root.id, 'pages::1', 'before')
    assert.equal(isSplitTree(movedBack.tree), false)
    assert.deepEqual(allOpenedTabs(movedBack.tree), ['tags', 'pages::1', 'pages::2'])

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

    const reconciled = normalizeSplitTree(serialized, ['a', 'b', 'd'], 'a')
    assert.equal(isSplitTree(reconciled), false)
    assert.deepEqual(allOpenedTabs(reconciled), ['a', 'b', 'd'])

    const kept = normalizeSplitTree(serialized, ['a', 'b', 'c'], 'a')
    assert.equal(isSplitTree(kept), true)
    assert.equal(listLeaves(kept).length, 2)
  })

  test('finds top-left, top-right, and top-edge leaves accurately across nested splits', () => {
    const root = createSingleLeaf(['a'], 'a', 'leaf-a')
    const { tree: twoCol, newLeafId: leafB } = splitLeaf(root, 'leaf-a', 'row', 'b')
    const three: SplitNode = {
      kind: 'split',
      id: 'split-outer',
      direction: 'column',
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

    const first = openTabInRightSplit(root, 'leaf-left', 'database:/pages::r1')
    assert.equal(isSplitTree(first.tree), true)
    assert.equal(listLeaves(first.tree).length, 2)
    assert.equal(findRightSiblingLeaf(first.tree, 'leaf-left')?.id, first.leafId)
    assert.deepEqual(findLeaf(first.tree, first.leafId)?.opened, ['database:/pages::r1'])

    const second = openTabInRightSplit(first.tree, 'leaf-left', 'database:/pages::r2')
    assert.equal(listLeaves(second.tree).length, 2)
    assert.equal(second.leafId, first.leafId)
    assert.deepEqual(findLeaf(second.tree, second.leafId)?.opened, ['database:/pages::r1', 'database:/pages::r2'])
    assert.equal(findLeaf(second.tree, second.leafId)?.activeTab, 'database:/pages::r2')
  })

  test('openTabWithPlacement supports all 4 split directions with custom ratio, tab, and replace', () => {
    const root = createSingleLeaf(['doc'], 'doc', 'leaf-main')

    // 1. right with ratio 0.4 -> new right pane is 40%, existing left pane is 60%
    const rightRes = openTabWithPlacement(root, 'leaf-main', 'terminal', 'right', { ratio: 0.4 })
    assert.equal(rightRes.tree.kind, 'split')
    if (rightRes.tree.kind === 'split') {
      assert.equal(rightRes.tree.direction, 'row')
      assert.equal(rightRes.tree.ratio, 0.6)
      assert.equal(rightRes.tree.second.kind, 'leaf')
      assert.equal(rightRes.tree.second.id, rightRes.leafId)
    }

    // 2. left with ratio 0.3 -> new left pane is 30% (`first` ratio = 0.3)
    const leftRes = openTabWithPlacement(root, 'leaf-main', 'nav', 'left', { ratio: 0.3 })
    assert.equal(leftRes.tree.kind, 'split')
    if (leftRes.tree.kind === 'split') {
      assert.equal(leftRes.tree.direction, 'row')
      assert.equal(leftRes.tree.ratio, 0.3)
      assert.equal(leftRes.tree.first.kind, 'leaf')
      assert.equal(leftRes.tree.first.id, leftRes.leafId)
    }

    // 3. top with ratio 0.25 -> column, first ratio = 0.25
    const topRes = openTabWithPlacement(root, 'leaf-main', 'header', 'top', { ratio: 0.25 })
    assert.equal(topRes.tree.kind, 'split')
    if (topRes.tree.kind === 'split') {
      assert.equal(topRes.tree.direction, 'column')
      assert.equal(topRes.tree.ratio, 0.25)
      assert.equal(topRes.tree.first.id, topRes.leafId)
    }

    // 4. bottom with ratio 0.35 -> column, first ratio = 0.65
    const bottomRes = openTabWithPlacement(root, 'leaf-main', 'logs', 'bottom', { ratio: 0.35 })
    assert.equal(bottomRes.tree.kind, 'split')
    if (bottomRes.tree.kind === 'split') {
      assert.equal(bottomRes.tree.direction, 'column')
      assert.equal(bottomRes.tree.ratio, 0.65)
      assert.equal(bottomRes.tree.second.id, bottomRes.leafId)
    }

    // 5. tab placement (with focus=false keeps previous active tab)
    const bgTab = openTabWithPlacement(root, 'leaf-main', 'notes', 'tab', { focus: false })
    assert.deepEqual(findLeaf(bgTab.tree, 'leaf-main')?.opened, ['doc', 'notes'])
    assert.equal(findLeaf(bgTab.tree, 'leaf-main')?.activeTab, 'doc')

    // 6. replace replaces active tab in source leaf
    const replaced = openTabWithPlacement(bgTab.tree, 'leaf-main', 'spec', 'replace')
    assert.deepEqual(findLeaf(replaced.tree, 'leaf-main')?.opened, ['spec', 'notes'])
    assert.equal(findLeaf(replaced.tree, 'leaf-main')?.activeTab, 'spec')

    // 7. directional placement on an already-opened tab moves it to the split edge
    const moved = openTabWithPlacement(bgTab.tree, 'leaf-main', 'notes', 'bottom', { ratio: 0.4 })
    assert.equal(listLeaves(moved.tree).length, 2)
    assert.deepEqual(findLeaf(moved.tree, 'leaf-main')?.opened, ['doc'])
    assert.deepEqual(findLeaf(moved.tree, moved.leafId)?.opened, ['notes'])
    assert.equal(moved.tree.kind === 'split' ? moved.tree.ratio : 0, 0.6)

    // 8. empty leaf with fallbackTab seeds fallback before splitting; without fallback places tab directly
    const empty = createSingleLeaf([], '', 'leaf-empty')
    const seeded = openTabWithPlacement(empty, 'leaf-empty', 'pages', 'right', { fallbackTab: 'catalog' })
    assert.equal(listLeaves(seeded.tree).length, 2)
    assert.deepEqual(findLeaf(seeded.tree, 'leaf-empty')?.opened, ['catalog'])
    assert.deepEqual(findLeaf(seeded.tree, seeded.leafId)?.opened, ['pages'])

    const direct = openTabWithPlacement(empty, 'leaf-empty', 'pages', 'right')
    assert.equal(isSplitTree(direct.tree), false)
    assert.deepEqual(findLeaf(direct.tree, 'leaf-empty')?.opened, ['pages'])
  })

  test('computePositionHints returns intuitive spatial hints across single, 2-way, 3-way, and 2x2 layouts', () => {
    // 1. Single pane -> full
    const single = createSingleLeaf(['a'], 'a', 'p1')
    assert.deepEqual(computePositionHints(single), { p1: 'full' })

    // 2. Two asymmetric columns (0.2 / 0.8) -> still left / right
    const twoCol: SplitNode = {
      kind: 'split',
      id: 's1',
      direction: 'row',
      ratio: 0.2,
      first: createSingleLeaf(['a'], 'a', 'l1'),
      second: createSingleLeaf(['b'], 'b', 'l2'),
    }
    assert.deepEqual(computePositionHints(twoCol), { l1: 'left', l2: 'right' })

    // 3. Left + Right split vertically -> left, top-right, bottom-right
    const leftAndTwoRight: SplitNode = {
      kind: 'split',
      id: 's-root',
      direction: 'row',
      ratio: 0.55,
      first: createSingleLeaf(['a'], 'a', 'left-pane'),
      second: {
        kind: 'split',
        id: 's-right',
        direction: 'column',
        ratio: 0.5,
        first: createSingleLeaf(['b'], 'b', 'rt'),
        second: createSingleLeaf(['c'], 'c', 'rb'),
      },
    }
    assert.deepEqual(computePositionHints(leftAndTwoRight), {
      'left-pane': 'left',
      rt: 'top-right',
      rb: 'bottom-right',
    })

    // 4. 2x2 grid -> top-left, top-right, bottom-left, bottom-right
    const grid2x2: SplitNode = {
      kind: 'split',
      id: 's-row',
      direction: 'column',
      ratio: 0.5,
      first: {
        kind: 'split',
        id: 's-top',
        direction: 'row',
        ratio: 0.5,
        first: createSingleLeaf(['a'], 'a', 'tl'),
        second: createSingleLeaf(['b'], 'b', 'tr'),
      },
      second: {
        kind: 'split',
        id: 's-bot',
        direction: 'row',
        ratio: 0.5,
        first: createSingleLeaf(['c'], 'c', 'bl'),
        second: createSingleLeaf(['d'], 'd', 'br'),
      },
    }
    assert.deepEqual(computePositionHints(grid2x2), {
      tl: 'top-left',
      tr: 'top-right',
      bl: 'bottom-left',
      br: 'bottom-right',
    })

    // 5. Three columns -> left, center, right
    const threeCols: SplitNode = {
      kind: 'split',
      id: 's-a',
      direction: 'row',
      ratio: 0.33,
      first: createSingleLeaf(['a'], 'a', 'c1'),
      second: {
        kind: 'split',
        id: 's-b',
        direction: 'row',
        ratio: 0.5,
        first: createSingleLeaf(['b'], 'b', 'c2'),
        second: createSingleLeaf(['c'], 'c', 'c3'),
      },
    }
    assert.deepEqual(computePositionHints(threeCols), { c1: 'left', c2: 'center', c3: 'right' })

    // 6. Four columns -> disambiguates interior panes cleanly
    const fourCols: SplitNode = {
      kind: 'split',
      id: 's-4a',
      direction: 'row',
      ratio: 0.5,
      first: {
        kind: 'split',
        id: 's-4b',
        direction: 'row',
        ratio: 0.5,
        first: createSingleLeaf(['a'], 'a', 'f1'),
        second: createSingleLeaf(['b'], 'b', 'f2'),
      },
      second: {
        kind: 'split',
        id: 's-4c',
        direction: 'row',
        ratio: 0.5,
        first: createSingleLeaf(['c'], 'c', 'f3'),
        second: createSingleLeaf(['d'], 'd', 'f4'),
      },
    }
    assert.deepEqual(computePositionHints(fourCols), {
      f1: 'left',
      f2: 'center-1',
      f3: 'center-2',
      f4: 'right',
    })
  })

  test('buildSplitTreeFromDeclarativeLayout builds nested tree, clamps ratio, tracks focus, and dedupes tabs', () => {
    const built = buildSplitTreeFromDeclarativeLayout(
      {
        kind: 'split',
        id: 'root-split',
        direction: 'row',
        ratio: 0.55,
        first: {
          kind: 'leaf',
          id: 'pane-doc',
          windows: ['/pages/p1', '/pages/p2'],
          activeIndex: 1,
        },
        second: {
          kind: 'split',
          direction: 'column',
          ratio: 0.99, // clamped to 0.85
          first: {
            kind: 'leaf',
            id: 'pane-term',
            windows: ['terminal', '/pages/p1'], // duplicate /pages/p1 ignored
            focused: true,
          },
          second: {
            kind: 'leaf',
            id: 'pane-obs',
            windows: ['observability'],
          },
        },
      },
      (w) => `tab:${w}`,
    )

    assert.equal(built.focusedLeafId, 'pane-term')
    assert.deepEqual(built.opened, ['tab:/pages/p1', 'tab:/pages/p2', 'tab:terminal', 'tab:observability'])
    assert.equal(findLeaf(built.tree, 'pane-doc')?.activeTab, 'tab:/pages/p2')
    assert.deepEqual(findLeaf(built.tree, 'pane-term')?.opened, ['tab:terminal'])
    const layout = computeSplitLayout(built.tree)
    assert.equal(layout.leaves.length, 3)
    const obsBranch = findParentBranchForLeaf(built.tree, 'pane-obs')
    assert.equal(obsBranch?.ratio, 0.85)
  })

  test('sanitizeSplitTree validates standalone trees and drops invalid nodes', () => {
    assert.equal(sanitizeSplitTree(null), undefined)
    assert.equal(sanitizeSplitTree({ kind: 'unknown' }), undefined)
    const clean = sanitizeSplitTree({
      kind: 'split',
      id: 'b1',
      direction: 'row',
      ratio: 0.05,
      first: { kind: 'leaf', id: 'l1', opened: ['a', 'a', ''], activeTab: 'missing' },
      second: { kind: 'leaf', id: 'l1', opened: ['a', 'b'], activeTab: 'b' },
    })
    assert.ok(clean && clean.kind === 'split')
    assert.equal(clean.ratio, 0.15)
    assert.equal(clean.first.kind, 'leaf')
    assert.equal(clean.second.kind, 'leaf')
    assert.notEqual(clean.first.id, clean.second.id)
    assert.deepEqual(allOpenedTabs(clean), ['a', 'b'])
    assert.equal(sameSplitTree(clean, clean), true)
    assert.equal(sameSplitTree(clean, createSingleLeaf(['a'], 'a', ROOT_LEAF_ID)), false)
  })
})
