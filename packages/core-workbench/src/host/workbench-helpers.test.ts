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

  it('aligns Host/Web parity: terminal::<id> format, pinned close guard, leaf-scoped closeOthers, and unknown paneId errors', () => {
    // 1. Terminal window ID uses terminal::<id> format and never persists command in windowMeta
    const base = buildBindFromDeclarativeLayout(WORKBENCH_PRESETS.general.defaultLayout)
    const termExplicit = applyOpToBind(base, {
      action: 'open',
      target: { kind: 'terminal', terminalId: 'ops-1', command: 'rm -rf /' },
      placement: 'right',
    })
    expect(termExplicit.ok).toBe(true)
    if (!termExplicit.ok) return
    expect(termExplicit.windowId).toBe('terminal::ops-1')
    expect(termExplicit.bind.windowMeta?.['terminal::ops-1']?.command).toBeUndefined()

    const termAnon = applyOpToBind(termExplicit.bind, {
      action: 'open',
      target: { kind: 'terminal' },
      placement: 'tab',
      reuseExisting: false,
    })
    expect(termAnon.ok).toBe(true)
    if (!termAnon.ok) return
    expect(termAnon.windowId).toMatch(/^terminal::[a-f0-9]+$/)

    // 2. Pinned window cannot be closed by windowId OR by default focused close
    const pinnedRes = applyOpToBind(termAnon.bind, { action: 'pin', windowId: 'terminal::ops-1' })
    expect(pinnedRes.ok).toBe(true)
    if (!pinnedRes.ok) return

    const closePinnedExplicit = applyOpToBind(pinnedRes.bind, { action: 'close', windowId: 'terminal::ops-1' })
    expect(closePinnedExplicit.ok).toBe(false)
    if (!closePinnedExplicit.ok) expect(closePinnedExplicit.error).toMatch(/pinned/i)

    const focusPinned = applyOpToBind(pinnedRes.bind, { action: 'focus', windowId: 'terminal::ops-1' })
    expect(focusPinned.ok).toBe(true)
    if (!focusPinned.ok) return
    const closePinnedDefault = applyOpToBind(focusPinned.bind, { action: 'close' })
    expect(closePinnedDefault.ok).toBe(false)
    if (!closePinnedDefault.ok) expect(closePinnedDefault.error).toMatch(/pinned/i)

    // 3. closeOthers only closes unpinned tabs inside the target leaf and preserves unrelated split panes
    const withExtraTab = applyOpToBind(pinnedRes.bind, {
      action: 'open',
      target: { kind: 'record', path: '/pages/extra-in-right' },
      placement: 'tab',
      relativeTo: 'right',
    })
    expect(withExtraTab.ok).toBe(true)
    if (!withExtraTab.ok) return
    const leavesBefore = listLeaves(withExtraTab.bind.splitTree!)
    expect(leavesBefore).toHaveLength(2)
    const leftTabBefore = leavesBefore[0]!.opened[0]!

    const closeOthersRight = applyOpToBind(withExtraTab.bind, {
      action: 'close',
      windowId: withExtraTab.windowId,
      closeOthers: true,
    })
    expect(closeOthersRight.ok).toBe(true)
    if (!closeOthersRight.ok) return
    // Unrelated left split pane is STILL intact!
    const leavesAfter = listLeaves(closeOthersRight.bind.splitTree!)
    expect(leavesAfter).toHaveLength(2)
    expect(leavesAfter[0]!.opened).toContain(leftTabBefore)
    // Pinned terminal::ops-1 and kept window remain in right leaf, while unpinned termAnon was closed
    expect(leavesAfter[1]!.opened).toContain('terminal::ops-1')
    expect(leavesAfter[1]!.opened).toContain(withExtraTab.windowId)
    expect(leavesAfter[1]!.opened).not.toContain(termAnon.windowId)

    // 4. Unknown paneId errors cleanly for closeOthers, move, and resize
    const badCloseOthers = applyOpToBind(withExtraTab.bind, {
      action: 'close',
      paneId: 'stale-pane',
      closeOthers: true,
    })
    expect(badCloseOthers.ok).toBe(false)
    const badMove = applyOpToBind(withExtraTab.bind, {
      action: 'move',
      windowId: leftTabBefore,
      placement: 'right',
      targetPaneId: 'stale-pane',
    })
    expect(badMove.ok).toBe(false)
    const badResize = applyOpToBind(withExtraTab.bind, {
      action: 'resize',
      paneId: 'stale-pane',
      ratio: 0.4,
    })
    expect(badResize.ok).toBe(false)
  })
})
