/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { BrandCornerMascot, BrandMascot, SidebarBrandLockup } from './brand-mascot.tsx'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

test('brand mascot renders the grok blob on a white rounded square', () => {
  const geo = readFileSync(resolve(import.meta.dirname, '../../../../public/grok-bot/geometry-data.js'), 'utf8')
  const blob = geo.match(/"blobPath":"([^"]+)"/)?.[1]
  assert.ok(blob)

  const { container } = render(createElement(BrandMascot, { size: 32 }))
  const svg = container.querySelector('[data-testid="brand-mascot"]')
  assert.ok(svg)
  const rect = svg.querySelector('rect')
  assert.equal(rect?.getAttribute('fill'), '#fff')
  assert.equal(rect?.getAttribute('rx'), '8')

  const blobPath = Array.from(svg.querySelectorAll('path')).find((el) => el.getAttribute('fill') === '#000')
  assert.equal(blobPath?.getAttribute('d'), blob)
  assert.doesNotMatch(container.innerHTML, /#0066B0/i)
})

test('SidebarBrandLockup renders the brand mascot without legacy marketing copy', () => {
  const { container } = render(createElement(SidebarBrandLockup))
  const lockup = container.querySelector('[data-testid="sidebar-brand-lockup"]')
  assert.ok(lockup)
  assert.ok(lockup.querySelector('[data-testid="brand-mascot"]'))
  assert.doesNotMatch(lockup.textContent ?? '', /Biu Agent OS/)
  assert.doesNotMatch(container.innerHTML, /#0066B0/i)
})

test('BrandCornerMascot supports tapToDance, custom face/label, and onToggle pointerDown guard', () => {
  vi.useFakeTimers()
  const agents = [{ id: 's1', title: 'Agent One', updatedAt: 100 }]

  // tapToDance mode toggles dancing state on click
  const danceView = render(createElement(BrandCornerMascot, { agents, activeId: 's1', tapToDance: true }))
  const danceBtn = danceView.getByTestId('brand-corner-mascot-toggle')
  assert.equal(danceBtn.getAttribute('aria-label'), '跳舞')
  assert.equal(danceBtn.classList.contains('is-dancing'), false)
  fireEvent.click(danceBtn)
  assert.equal(danceBtn.classList.contains('is-dancing'), true)
  assert.equal(danceBtn.getAttribute('aria-label'), '跳舞中')
  cleanup()

  // onToggle mode prevents default on pointerDown and calls onToggle on click
  const onToggle = vi.fn()
  const toggleView = render(
    createElement(BrandCornerMascot, {
      agents,
      activeId: 's1',
      onToggle,
      open: false,
    }),
  )
  const toggleBtn = toggleView.getByTestId('brand-corner-mascot-toggle')
  const downEvent = new Event('pointerdown', { bubbles: true, cancelable: true })
  toggleBtn.dispatchEvent(downEvent)
  assert.equal(downEvent.defaultPrevented, true)
  fireEvent.click(toggleBtn)
  assert.equal(onToggle.mock.calls.length, 1)
  cleanup()

  // Custom face and label render without needing agents
  const faceToggle = vi.fn()
  const faceView = render(
    createElement(BrandCornerMascot, {
      face: createElement('span', { 'data-testid': 'custom-face' }, 'hi'),
      label: '自定义标签',
      onToggle: faceToggle,
    }),
  )
  const faceBtn = faceView.getByTestId('brand-corner-mascot-toggle')
  assert.equal(faceBtn.getAttribute('aria-label'), '自定义标签')
  assert.ok(faceView.getByTestId('custom-face'))
  fireEvent.click(faceBtn)
  assert.equal(faceToggle.mock.calls.length, 1)
})
