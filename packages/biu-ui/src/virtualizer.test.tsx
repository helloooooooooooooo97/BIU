/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { cleanup, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, describe, test } from 'vitest'
import { useCompilerSafeVirtualizer } from './virtualizer.ts'

afterEach(() => cleanup())

function mockScrollMetrics(el: HTMLElement, clientHeight: number) {
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight })
  Object.defineProperty(el, 'offsetHeight', { configurable: true, value: clientHeight })
  el.getBoundingClientRect = () =>
    ({
      top: 0,
      left: 0,
      right: 300,
      bottom: clientHeight,
      width: 300,
      height: clientHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect
}

describe('useCompilerSafeVirtualizer', () => {
  test('renders a windowed slice of items and computes totalSize without bailing out React Compiler', () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ id: `row-${i}`, label: `Row ${i}` }))

    function List({ count, enabled = true, rowHeight = 40 }: { count: number; enabled?: boolean; rowHeight?: number }) {
      const scrollRef = useRef<HTMLDivElement | null>(null)
      const virtual = useCompilerSafeVirtualizer({
        count,
        getScrollElement: () => scrollRef.current,
        getItemKey: (index) => rows[index]?.id ?? index,
        estimateSize: () => rowHeight,
        overscan: 2,
        enabled,
        remeasureKey: rowHeight,
      })

      return (
        <div
          ref={(el) => {
            if (el) mockScrollMetrics(el, 200)
            scrollRef.current = el
          }}
          data-testid="scroller"
          style={{ height: 200, overflow: 'auto' }}
        >
          <div data-testid="stage" data-total-size={virtual.totalSize}>
            {virtual.items.map((item) => (
              <div key={String(item.key)} data-testid="vrow" data-index={item.index}>
                {rows[item.index]?.label}
              </div>
            ))}
          </div>
        </div>
      )
    }

    const view = render(<List count={200} />)
    assert.equal(view.getByTestId('stage').getAttribute('data-total-size'), String(200 * 40))
    const renderedRows = view.getAllByTestId('vrow')
    assert.ok(renderedRows.length > 0 && renderedRows.length < 20, `expected windowed subset, got ${renderedRows.length}`)

    // Updating remeasureKey updates totalSize cleanly
    view.rerender(<List count={200} rowHeight={60} />)
    assert.equal(view.getByTestId('stage').getAttribute('data-total-size'), String(200 * 60))

    // Disabling collapses virtual items to 0
    view.rerender(<List count={200} enabled={false} />)
    assert.equal(view.queryAllByTestId('vrow').length, 0)
  })

  test('converges without infinite layout-effect loop when estimateSize or scrollMargin returns NaN', () => {
    let renders = 0
    function NanList() {
      renders += 1
      const scrollRef = useRef<HTMLDivElement | null>(null)
      const virtual = useCompilerSafeVirtualizer({
        count: 10,
        getScrollElement: () => scrollRef.current,
        estimateSize: () => Number.NaN,
        scrollMargin: Number.NaN,
      })

      return (
        <div
          ref={(el) => {
            if (el) mockScrollMetrics(el, 200)
            scrollRef.current = el
          }}
          style={{ height: 200, overflow: 'auto' }}
        >
          <div data-testid="nan-stage" data-total-size={String(virtual.totalSize)}>
            {virtual.items.length}
          </div>
        </div>
      )
    }

    const view = render(<NanList />)
    assert.ok(view.getByTestId('nan-stage'))
    assert.ok(renders < 10, `expected bounded renders on NaN sizes, got ${renders}`)
  })
})
