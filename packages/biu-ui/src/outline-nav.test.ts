import assert from 'node:assert/strict'
import { createElement } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, test, vi } from 'vitest'
import { OutlineNav, scrollOutlineTarget } from './outline-nav.tsx'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

test('OutlineNav renders heading ticks, opens hover panel on rail interaction, invokes onSelect, and closes after leave delay', () => {
  vi.useFakeTimers()
  const prevScrollIntoView = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = vi.fn()
  const picked: string[] = []
  const items = [
    { id: 'h1', text: '概览', level: 1 as const },
    { id: 'h2', text: '架构细节', level: 2 as const, robot: true },
    { id: 'h3', text: '验证清单', level: 3 as const },
  ]

  try {
    const { container } = render(
      createElement(OutlineNav, {
        items,
        onSelect: (id) => picked.push(id),
      }),
    )

    const tick1 = screen.getByTestId('chat-outline-tick-h1')
    const tick2 = screen.getByTestId('chat-outline-tick-h2')
    const tick3 = screen.getByTestId('chat-outline-tick-h3')
    assert.equal(tick1.classList.contains('is-h1'), true)
    assert.equal(tick2.classList.contains('is-h2'), true)
    assert.equal(tick2.classList.contains('is-robot'), true)
    assert.equal(tick3.classList.contains('is-h3'), true)
    assert.equal(screen.queryByTestId('chat-outline-panel'), null)

    // Hovering a tick reveals the expanded panel and marks the active row
    fireEvent.mouseEnter(tick2)
    assert.ok(screen.getByTestId('chat-outline-panel'))
    const item2 = screen.getByTestId('chat-outline-item-h2')
    assert.equal(item2.classList.contains('is-active'), true)
    assert.equal(item2.textContent, '架构细节')

    // Moving pointer over another row updates active item; clicking fires onSelect
    const item3 = screen.getByTestId('chat-outline-item-h3')
    fireEvent.mouseMove(item3)
    assert.equal(item3.classList.contains('is-active'), true)
    fireEvent.click(item3)
    assert.deepEqual(picked, ['h3'])

    // Leaving closes the hover panel after 140ms
    fireEvent.mouseLeave(container.querySelector('.chat-outline')!)
    act(() => {
      vi.advanceTimersByTime(140)
    })
    assert.equal(screen.queryByTestId('chat-outline-panel'), null)
  } finally {
    HTMLElement.prototype.scrollIntoView = prevScrollIntoView
  }
})

test('OutlineNav returns null when items are empty and scrollOutlineTarget sets sticky toolbar scrollMarginTop', () => {
  const { container } = render(createElement(OutlineNav, { items: [], onSelect: () => {} }))
  assert.equal(container.firstChild, null)

  const main = document.createElement('div')
  main.className = 'fsdb-detail-main'
  const toolbar = document.createElement('div')
  toolbar.className = 'tasks-toolbar'
  toolbar.getBoundingClientRect = () => ({ height: 42 } as DOMRect)
  const heading = document.createElement('h2')
  let scrollOpts: ScrollIntoViewOptions | undefined
  heading.scrollIntoView = (opts?: boolean | ScrollIntoViewOptions) => {
    if (opts && typeof opts === 'object') scrollOpts = opts
  }
  main.append(toolbar, heading)
  document.body.append(main)

  try {
    scrollOutlineTarget(heading)
    assert.equal(heading.style.scrollMarginTop, '50px')
    assert.deepEqual(scrollOpts, { block: 'start', behavior: 'smooth' })
  } finally {
    main.remove()
  }
})
