/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { useRef } from 'react'
import { afterEach, describe, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { HeightGrip, NavTitle, cssBoxSize } from './page-block-chrome.tsx'

afterEach(() => {
  cleanup()
})

function GripHarness({ onHeight, initialHeight = 240 }: { onHeight: (h: number) => void; initialHeight?: number }) {
  const boxRef = useRef<HTMLDivElement | null>(null)
  return (
    <div
      ref={(el) => {
        boxRef.current = el
        if (el) {
          Object.defineProperty(el, 'offsetHeight', { configurable: true, value: initialHeight })
        }
      }}
      data-testid="grip-box"
      style={{ height: `${initialHeight}px` }}
    >
      <HeightGrip boxRef={boxRef} onHeight={onHeight} testId="test-grip" label="Resize" />
    </div>
  )
}

describe('page-block-chrome', () => {
  it('HeightGrip previews height in DOM during pointermove and commits once on pointerup', () => {
    const onHeight = vi.fn()
    const view = render(<GripHarness onHeight={onHeight} initialHeight={240} />)
    const box = view.getByTestId('grip-box')
    const grip = view.getByTestId('test-grip')

    fireEvent.pointerDown(grip, { clientY: 100 })
    window.dispatchEvent(new MouseEvent('pointermove', { clientY: 150 }))
    window.dispatchEvent(new MouseEvent('pointermove', { clientY: 220 }))

    assert.equal(box.style.height, '360px')
    assert.equal(onHeight.mock.calls.length, 0)

    window.dispatchEvent(new MouseEvent('pointerup'))
    assert.equal(onHeight.mock.calls.length, 1)
    assert.deepEqual(onHeight.mock.calls[0], [360])
  })

  it('HeightGrip reverts inline height on pointercancel without committing', () => {
    const onHeight = vi.fn()
    const view = render(<GripHarness onHeight={onHeight} initialHeight={240} />)
    const box = view.getByTestId('grip-box')
    const grip = view.getByTestId('test-grip')

    fireEvent.pointerDown(grip, { clientY: 100 })
    window.dispatchEvent(new MouseEvent('pointermove', { clientY: 180 }))
    assert.equal(box.style.height, '320px')

    window.dispatchEvent(new MouseEvent('pointercancel'))
    assert.equal(box.style.height, '240px')
    assert.equal(onHeight.mock.calls.length, 0)
  })

  it('cssBoxSize normalizes numbers and strings', () => {
    assert.equal(cssBoxSize(320.4), '320px')
    assert.equal(cssBoxSize(0), undefined)
    assert.equal(cssBoxSize(' 50% '), '50%')
    assert.equal(cssBoxSize('   '), undefined)
  })

  it('NavTitle commits trimmed updates and reverts on Escape', () => {
    const onCommit = vi.fn()
    const view = render(<NavTitle value="Original" testId="nav-title" onCommit={onCommit} />)
    const input = view.getByTestId('nav-title') as HTMLInputElement

    fireEvent.change(input, { target: { value: '  Updated  ' } })
    fireEvent.blur(input)
    assert.deepEqual(onCommit.mock.calls, [['Updated']])

    fireEvent.change(input, { target: { value: 'Aborted' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    assert.equal(input.value, 'Original')
  })
})
