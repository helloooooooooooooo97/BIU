import assert from 'node:assert/strict'
import { act, createElement, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, test, vi } from 'vitest'
import { useTableColumnViewport } from './table-column-viewport.ts'

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

test('useTableColumnViewport avoids re-rendering on width changes that keep the same column slice', () => {
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

  let resizeCb: ResizeObserverCallback | null = null
  const origRO = globalThis.ResizeObserver
  const origRAF = globalThis.requestAnimationFrame
  const origCancelRAF = globalThis.cancelAnimationFrame
  let rafQueue: FrameRequestCallback[] = []

  globalThis.ResizeObserver = class {
    constructor(cb: ResizeObserverCallback) {
      resizeCb = cb
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafQueue.push(cb)
    return rafQueue.length
  }) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame

  let wrapWidth = 400
  let renders = 0
  let lastSlice = { start: 0, end: 0 }

  function Harness({ wrapCells = false }: { wrapCells?: boolean }) {
    renders += 1
    const tableRef = useRef<HTMLTableElement | null>(null)
    const wrapRef = useRef<HTMLDivElement | null>(null)
    const { slice } = useTableColumnViewport({
      keys: ['title', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9', 'c10'],
      widths: [160, 140, 140, 140, 140, 140, 140, 140, 140, 140, 140],
      pinCount: 1,
      resetKey: 'k1',
      wrapCells,
      tableRef,
      wrapRef,
    })
    lastSlice = { start: slice.start, end: slice.end }
    return createElement(
      'div',
      {
        ref: (el: HTMLDivElement | null) => {
          wrapRef.current = el
          if (el) {
            Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => wrapWidth })
          }
        },
      },
      createElement('table', { ref: tableRef }),
    )
  }

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)

  try {
    act(() => {
      root.render(createElement(Harness))
    })
    const baselineRenders = renders
    const baselineSlice = { ...lastSlice }

    // Simulate 10px incremental horizontal drags that do not cross a column boundary.
    act(() => {
      for (const w of [402, 405, 409, 412]) {
        wrapWidth = w
        resizeCb?.([], {} as ResizeObserver)
        const pending = rafQueue.splice(0)
        for (const cb of pending) cb(16)
      }
    })
    assert.equal(renders, baselineRenders, 'width jitter inside same column slice must trigger zero re-renders')
    assert.deepEqual(lastSlice, baselineSlice)

    // Widen far enough to expose additional columns -> should re-render once with expanded slice.
    act(() => {
      wrapWidth = 1200
      resizeCb?.([], {} as ResizeObserver)
      const pending = rafQueue.splice(0)
      for (const cb of pending) cb(32)
    })
    assert.equal(renders, baselineRenders + 1)
    assert.ok(lastSlice.end > baselineSlice.end)

    act(() => {
      root.unmount()
    })
  } finally {
    globalThis.ResizeObserver = origRO
    globalThis.requestAnimationFrame = origRAF
    globalThis.cancelAnimationFrame = origCancelRAF
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv
  }
})
