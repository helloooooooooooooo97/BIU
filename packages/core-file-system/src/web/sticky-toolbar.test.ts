/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement, useRef } from 'react'
import { afterEach, describe, expect, it, test, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { useStickyToolbar as useEditorStickyToolbar } from '../../../core-editor/src/web/sticky-toolbar.ts'
import { supportsScrollDrivenProgress } from './page-read.ts'
import { stickyHeadOffset, useStickyToolbar } from './sticky-toolbar.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function installFakeIntersectionObserver() {
  const callbacks: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = []
  const roots: Array<Element | Document | null | undefined> = []
  class FakeIO {
    cb: (entries: Array<{ isIntersecting: boolean }>) => void
    constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void, opts?: IntersectionObserverInit) {
      this.cb = cb
      callbacks.push(cb)
      roots.push(opts?.root)
    }
    observe() {}
    disconnect() {}
  }
  const prev = globalThis.IntersectionObserver
  globalThis.IntersectionObserver = FakeIO as unknown as typeof IntersectionObserver
  return {
    roots,
    trigger(isIntersecting: boolean) {
      for (const cb of callbacks) cb([{ isIntersecting }])
    },
    restore() {
      globalThis.IntersectionObserver = prev
    },
  }
}

test('sticky head offset is whole pixels and ignores sub-pixel chatter', () => {
  assert.equal(stickyHeadOffset(120.4, 40.2, 800, 32), 80)
  assert.equal(stickyHeadOffset(120, 119.4, 800, 32), 1)
  assert.equal(stickyHeadOffset(120, 120.2, 800, 32), 0)
})

test('toolbar scrolling toggles stuck class via IntersectionObserver without translating or mutating bulk shift', () => {
  const io = installFakeIntersectionObserver()
  try {
    function Harness() {
      const ref = useRef<HTMLDivElement>(null)
      useStickyToolbar(ref)
      return createElement(
        'div',
        { className: 'fsdb-right-body' },
        createElement('div', { ref, className: 'tasks-toolbar', 'data-testid': 'bar' },
          createElement('div', { className: 'fsdb-bulk-slot' }),
        ),
      )
    }

    const view = render(createElement(Harness))
    const bar = view.getByTestId('bar')
    assert.ok(view.container.querySelector('i[data-fsdb-stick-mark]'))
    assert.equal(bar.classList.contains('is-stuck'), false)

    act(() => io.trigger(false))
    assert.equal(bar.classList.contains('is-stuck'), true)
    assert.equal(bar.style.transform, '')
    assert.equal(bar.style.getPropertyValue('--fsdb-bulk-shift'), '')

    act(() => io.trigger(true))
    assert.equal(bar.classList.contains('is-stuck'), false)
  } finally {
    io.restore()
  }
})

describe('sticky toolbar reading progress bar', () => {
  it('uses GPU transform scaleX and native CSS Scroll-Driven Animation with JS fallback guarded by supportsScrollDrivenProgress', () => {
    const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')

    // Uses compositor-only transform: scaleX instead of background-size linear-gradient repaint
    expect(css).toContain('@keyframes fsdb-page-read{from{transform:scaleX(0)}to{transform:scaleX(1)}}')
    expect(css).toContain('transform:scaleX(var(--page-read,0))')
    expect(css).not.toContain('calc(var(--page-read,0)*100%)')

    // Sticky toolbar widening stays zero-reflow via GPU translate3d on left/right slots instead of max-width/padding transitions
    expect(css).not.toContain('transition:max-width')
    expect(css).toContain('transform:translate3d(var(--fsdb-toolbar-shift),0,0)')
    expect(css).toContain('transform:translate3d(calc(-1 * var(--fsdb-toolbar-shift)),0,0)')
    expect(css).toContain('transform:translate3d(0,0,0)')

    // Native CSS Scroll-Driven Animation binds to .fsdb-right-body
    expect(css).toContain('@supports (animation-timeline:scroll())')
    expect(css).toContain('scroll-timeline-name:--fsdb-page-read')
    expect(css).toContain('animation-timeline:--fsdb-page-read')
    expect(typeof supportsScrollDrivenProgress()).toBe('boolean')

    // When native CSS scroll-driven animation is supported, both hooks skip JS scroll listeners
    const io = installFakeIntersectionObserver()
    const prevCss = globalThis.CSS
    globalThis.CSS = { supports: () => true } as unknown as typeof CSS
    const addSpy = vi.spyOn(HTMLElement.prototype, 'addEventListener')
    try {
      expect(supportsScrollDrivenProgress()).toBe(true)

      function FsHarness() {
        const ref = useRef<HTMLDivElement>(null)
        useStickyToolbar(ref)
        return createElement('div', { className: 'fsdb-right-body' }, createElement('div', { ref }))
      }
      function EditorHarness() {
        const ref = useRef<HTMLDivElement>(null)
        useEditorStickyToolbar(ref)
        return createElement('div', { className: 'fsdb-right-body' }, createElement('div', { ref }))
      }

      const fsView = render(createElement(FsHarness))
      const edView = render(createElement(EditorHarness))
      const scrollers = new Set([
        fsView.container.querySelector('.fsdb-right-body'),
        edView.container.querySelector('.fsdb-right-body'),
      ])
      const scrollListeners = addSpy.mock.calls.filter(
        ([type], idx) => type === 'scroll' && scrollers.has(addSpy.mock.instances[idx] as Element),
      )
      expect(scrollListeners.length).toBe(0)
    } finally {
      globalThis.CSS = prevCss
      io.restore()
    }
  })

  it('observes the outer scrolling .fsdb-right-body when mounted inside an embedded .fsdb-page.is-sheet', () => {
    const io = installFakeIntersectionObserver()
    try {
      function NestedSheetHarness() {
        const ref = useRef<HTMLDivElement>(null)
        useStickyToolbar(ref)
        return createElement(
          'div',
          { className: 'fsdb-page' },
          createElement(
            'div',
            { className: 'fsdb-right-body', 'data-testid': 'outer-scroller' },
            createElement(
              'div',
              { className: 'fsdb-page is-sheet' },
              createElement(
                'div',
                { className: 'fsdb-right-body', 'data-testid': 'inner-scroller' },
                createElement('div', { ref, className: 'tasks-toolbar', 'data-testid': 'sheet-bar' }),
              ),
            ),
          ),
        )
      }

      const view = render(createElement(NestedSheetHarness))
      expect(io.roots[0]).toBe(view.getByTestId('outer-scroller'))
    } finally {
      io.restore()
    }
  })
})
