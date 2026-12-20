import { describe, expect, it } from 'vitest'
import {
  buildWorkbenchLayoutView,
  computePositionHints,
  listLeaves,
  WORKBENCH_PRESETS,
} from '@biu/types/workbench'
import {
  applyOpToBind,
  buildBindFromDeclarativeLayout,
  normalizeDeclarativeLayout,
} from './workbench-helpers.ts'

describe('workbench-helpers', () => {
  it('normalizes declarative layout with shorthand strings and builds split tree bind', () => {
    const normalized = normalizeDeclarativeLayout({
      kind: 'split',
      direction: 'row',
      ratio: 0.6,
      first: { kind: 'leaf', focused: true, windows: ['/pages/p1', '/pages'] },
      second: {
        kind: 'split',
        direction: 'column',
        ratio: 0.5,
        first: { kind: 'leaf', windows: ['terminal'] },
        second: { kind: 'leaf', windows: ['observability'] },
      },
    })
    expect(normalized).not.toBeNull()
    const bind = buildBindFromDeclarativeLayout(normalized!)
    expect(bind.splitTree?.kind).toBe('split')
    expect(bind.opened?.length).toBe(4)
    expect(Object.values(bind.dbPaths ?? {})).toContain('/database/pages/record/p1')
    expect(Object.values(bind.dbPaths ?? {})).toContain('/database/pages')

    const view = buildWorkbenchLayoutView({
      workbenchId: 'default',
      mode: 'independent',
      name: 'Test',
      bind,
    })
    expect(view.panes).toHaveLength(3)
    const hints = view.panes.map((p) => p.positionHint)
    expect(hints).toContain('left')
    expect(hints).toContain('top-right')
    expect(hints).toContain('bottom-right')
  })

  it('opens windows with 4-direction splits, ratio, pin, reuseExisting, and positionHint relativeTo', () => {
    const initial = buildBindFromDeclarativeLayout(WORKBENCH_PRESETS.general.defaultLayout)

    const r1 = applyOpToBind(initial, {
      action: 'open',
      target: { kind: 'record', path: '/pages/doc1' },
      placement: 'right',
      ratio: 0.4,
      pin: true,
    })
    expect(r1.ok).toBe(true)
    if (!r1.ok) return
    expect(r1.windowId).toBeTruthy()
    expect(r1.bind.pinned).toContain(r1.windowId)
    expect(r1.bind.dbPaths?.[r1.windowId!]).toBe('/database/pages/record/doc1')
    expect(listLeaves(r1.bind.splitTree!)).toHaveLength(2)

    // Reuse existing record on tab placement keeps window count unchanged
    const r2 = applyOpToBind(r1.bind, {
      action: 'open',
      target: { kind: 'record', path: '/pages/doc1' },
      placement: 'tab',
      reuseExisting: true,
    })
    expect(r2.ok).toBe(true)
    if (!r2.ok) return
    expect(r2.windowId).toBe(r1.windowId)
    expect(r2.bind.opened).toHaveLength(2)

    // Open terminal below the right pane using positionHint 'right'
    const r3 = applyOpToBind(r2.bind, {
      action: 'open',
      target: { kind: 'terminal', cwd: '/tmp' },
      placement: 'bottom',
      relativeTo: 'right',
      ratio: 0.35,
    })
    expect(r3.ok).toBe(true)
    if (!r3.ok) return
    expect(listLeaves(r3.bind.splitTree!)).toHaveLength(3)
    const hints = computePositionHints(r3.bind.splitTree!)
    expect(Object.values(hints)).toContain('bottom-right')
    expect(r3.bind.windowMeta?.[r3.windowId!]?.cwd).toBe('/tmp')

    // Force duplicate with reuseExisting: false
    const r4 = applyOpToBind(r3.bind, {
      action: 'open',
      target: { kind: 'record', path: '/pages/doc1' },
      placement: 'tab',
      reuseExisting: false,
    })
    expect(r4.ok).toBe(true)
    if (!r4.ok) return
    expect(r4.windowId).not.toBe(r1.windowId)
    expect(r4.bind.opened).toHaveLength(4)
  })

  it('supports focus, move, pin/unpin, resize, close, and collapse_splits', () => {
    const start = buildBindFromDeclarativeLayout(WORKBENCH_PRESETS.coding.defaultLayout)
    const leaves = listLeaves(start.splitTree!)
    expect(leaves).toHaveLength(2)
    const rightTab = leaves[1]!.activeTab

    // Focus by positionHint
    const focused = applyOpToBind(start, { action: 'focus', paneId: 'right' })
    expect(focused.ok).toBe(true)
    if (!focused.ok) return
    expect(focused.paneId).toBe(leaves[1]!.id)

    // Pin then unpin
    const pinned = applyOpToBind(focused.bind, { action: 'pin', windowId: rightTab })
    expect(pinned.ok).toBe(true)
    if (!pinned.ok) return
    expect(pinned.bind.pinned).toContain(rightTab)

    const unpinned = applyOpToBind(pinned.bind, { action: 'unpin', windowId: rightTab })
    expect(unpinned.ok).toBe(true)
    if (!unpinned.ok) return
    expect(unpinned.bind.pinned).not.toContain(rightTab)

    // Resize root split
    const resized = applyOpToBind(unpinned.bind, { action: 'resize', paneId: 'left', ratio: 0.7 })
    expect(resized.ok).toBe(true)
    if (!resized.ok) return
    expect(resized.bind.splitTree?.kind === 'split' && resized.bind.splitTree.ratio).toBe(0.7)

    // Collapse splits back to single leaf
    const collapsed = applyOpToBind(resized.bind, { action: 'collapse_splits' })
    expect(collapsed.ok).toBe(true)
    if (!collapsed.ok) return
    expect(collapsed.bind.splitTree?.kind).toBe('leaf')
    expect(collapsed.bind.opened).toHaveLength(2)

    // Move rightTab to top split edge
    const moved = applyOpToBind(collapsed.bind, {
      action: 'move',
      windowId: rightTab,
      placement: 'top',
      ratio: 0.3,
    })
    expect(moved.ok).toBe(true)
    if (!moved.ok) return
    expect(moved.bind.splitTree?.kind).toBe('split')
    if (moved.bind.splitTree?.kind === 'split') {
      expect(moved.bind.splitTree.direction).toBe('column')
      expect(moved.bind.splitTree.ratio).toBe(0.3)
    }

    // Close rightTab collapses split back to 1 pane
    const closed = applyOpToBind(moved.bind, { action: 'close', windowId: rightTab })
    expect(closed.ok).toBe(true)
    if (!closed.ok) return
    expect(listLeaves(closed.bind.splitTree!)).toHaveLength(1)
    expect(closed.bind.opened).not.toContain(rightTab)
  })
})
