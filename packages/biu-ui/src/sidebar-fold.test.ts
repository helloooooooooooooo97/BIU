import assert from 'node:assert/strict'
import { createElement } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, test, vi } from 'vitest'
import { SidebarFold } from './sidebar-fold.tsx'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

test('SidebarFold reflects open/closed accessibility attributes, inert inner wrapper, and custom className', () => {
  const { container, rerender } = render(
    createElement(SidebarFold, {
      open: false,
      className: 'custom-fold',
      children: createElement('button', { type: 'button' }, 'Child action'),
    }),
  )

  const fold = container.firstElementChild as HTMLElement
  const inner = fold.querySelector('.sidebar-fold-inner') as HTMLElement
  assert.ok(fold.classList.contains('sidebar-fold'))
  assert.ok(fold.classList.contains('custom-fold'))
  assert.equal(fold.classList.contains('is-open'), false)
  assert.equal(fold.classList.contains('is-animating'), false)
  assert.equal(fold.getAttribute('aria-hidden'), 'true')
  assert.equal(inner.hasAttribute('inert'), true)

  rerender(
    createElement(SidebarFold, {
      open: true,
      className: 'custom-fold',
      children: createElement('button', { type: 'button' }, 'Child action'),
    }),
  )

  assert.equal(fold.classList.contains('is-open'), true)
  assert.equal(fold.classList.contains('is-animating'), true)
  assert.equal(fold.getAttribute('aria-hidden'), 'false')
  assert.equal(inner.hasAttribute('inert'), false)
})

test('SidebarFold clears is-animating only on own opacity transitionend or 260ms fallback timer', () => {
  vi.useFakeTimers()
  const { container, rerender } = render(
    createElement(SidebarFold, { open: false, children: createElement('span', null, 'Body') }),
  )
  const fold = container.firstElementChild as HTMLElement
  const inner = fold.querySelector('.sidebar-fold-inner') as HTMLElement
  const child = fold.querySelector('span') as HTMLElement

  rerender(createElement(SidebarFold, { open: true, children: createElement('span', null, 'Body') }))
  assert.equal(fold.classList.contains('is-animating'), true)

  // Transition events on non-matching property or nested descendant must not clear animating early
  const wrongProp = new Event('transitionend', { bubbles: true })
  Object.defineProperty(wrongProp, 'propertyName', { value: 'grid-template-rows' })
  fireEvent(inner, wrongProp)
  assert.equal(fold.classList.contains('is-animating'), true)

  const childEvent = new Event('transitionend', { bubbles: true })
  Object.defineProperty(childEvent, 'propertyName', { value: 'opacity' })
  fireEvent(child, childEvent)
  assert.equal(fold.classList.contains('is-animating'), true)

  // Matching opacity transitionend on .sidebar-fold-inner clears animating immediately
  const ownEvent = new Event('transitionend', { bubbles: true })
  Object.defineProperty(ownEvent, 'propertyName', { value: 'opacity' })
  fireEvent(inner, ownEvent)
  assert.equal(fold.classList.contains('is-animating'), false)

  // Closing again without transitionend falls back to 260ms timer cleanup
  rerender(createElement(SidebarFold, { open: false, children: createElement('span', null, 'Body') }))
  assert.equal(fold.classList.contains('is-animating'), true)
  act(() => {
    vi.advanceTimersByTime(259)
  })
  assert.equal(fold.classList.contains('is-animating'), true)
  act(() => {
    vi.advanceTimersByTime(1)
  })
  assert.equal(fold.classList.contains('is-animating'), false)
})

test('SidebarFold skips is-animating when animate={false}', () => {
  const { container, rerender } = render(
    createElement(SidebarFold, { open: false, animate: false, children: createElement('span', null, 'Static') }),
  )
  const fold = container.firstElementChild as HTMLElement
  rerender(createElement(SidebarFold, { open: true, animate: false, children: createElement('span', null, 'Static') }))
  assert.equal(fold.classList.contains('is-open'), true)
  assert.equal(fold.classList.contains('is-animating'), false)
})
