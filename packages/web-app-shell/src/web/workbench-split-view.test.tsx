import assert from 'node:assert/strict'
import { act, createElement, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, test, vi } from 'vitest'
import { WorkbenchSplitDividers } from './workbench-split-view.tsx'
import type { SplitDividerLayout } from './workbench-split-tree.ts'

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

test('WorkbenchSplitDividers coalesces pointermove into rAF live callbacks and commits once on pointerup', () => {
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

  const origRAF = globalThis.requestAnimationFrame
  const origCancelRAF = globalThis.cancelAnimationFrame
  const rafQueue: FrameRequestCallback[] = []
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafQueue.push(cb)
    return rafQueue.length
  }) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame

  const divider: SplitDividerLayout = {
    branchId: 'b1',
    direction: 'row',
    position: 0.5,
    ratio: 0.5,
    branchRect: { left: 0, top: 0, width: 1, height: 1 },
  }

  let starts = 0
  const liveCalls: Array<[string, number]> = []
  const commitCalls: Array<[string, number]> = []
  const endCalls: Array<[string | undefined, number | undefined]> = []

  function Harness() {
    const stageRef = useRef<HTMLDivElement | null>(null)
    return createElement(
      'div',
      {
        ref: (el: HTMLDivElement | null) => {
          stageRef.current = el
          if (el) {
            vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
              left: 0,
              top: 0,
              right: 1000,
              bottom: 600,
              width: 1000,
              height: 600,
              x: 0,
              y: 0,
              toJSON() {},
            })
          }
        },
      },
      createElement(WorkbenchSplitDividers, {
        dividers: [divider],
        stageRef,
        onRatioChange: (id, r) => commitCalls.push([id, r]),
        onRatioLive: (id, r) => liveCalls.push([id, r]),
        onResizeStart: () => {
          starts += 1
        },
        onResizeEnd: (id, r) => endCalls.push([id, r]),
      }),
    )
  }

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)

  try {
    act(() => {
      root.render(createElement(Harness))
    })
    const sash = host.querySelector<HTMLElement>('[data-split-id="b1"]')!
    assert.ok(sash)

    act(() => {
      sash.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 500 }))
    })
    assert.equal(starts, 1)

    // 4 rapid pointermove events before the next animation frame should coalesce into 1 live update.
    act(() => {
      for (const x of [520, 540, 560, 600]) {
        window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: x }))
      }
    })
    assert.equal(liveCalls.length, 0)
    assert.equal(commitCalls.length, 0)
    assert.equal(rafQueue.length, 1)

    act(() => {
      const cb = rafQueue.shift()!
      cb(16)
    })
    assert.equal(liveCalls.length, 1)
    assert.deepEqual(liveCalls[0], ['b1', 0.6])
    assert.equal(commitCalls.length, 0)
    assert.equal(endCalls.length, 0)

    // Releasing pointer commits final ratio once via onResizeEnd.
    act(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 650 }))
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
    })
    assert.equal(commitCalls.length, 0)
    assert.equal(endCalls.length, 1)
    assert.deepEqual(endCalls[0], ['b1', 0.65])

    act(() => {
      root.unmount()
    })
  } finally {
    globalThis.requestAnimationFrame = origRAF
    globalThis.cancelAnimationFrame = origCancelRAF
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv
  }
})
