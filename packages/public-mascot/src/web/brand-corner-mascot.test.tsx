import { act, cleanup, fireEvent, render } from '@testing-library/react'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, test, vi } from 'vitest'
import { BrandCornerMascot, CORNER_TAP_DANCE_MS } from './brand-mascot.tsx'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

test('BrandCornerMascot renders nothing when there is no agent and no custom face', () => {
  const { container } = render(<BrandCornerMascot agents={[]} activeId="missing-session" />)
  assert.equal(container.innerHTML, '')
  assert.equal(container.querySelector('[data-testid="brand-mascot"]'), null)
  assert.equal(container.querySelector('[data-testid="brand-corner-mascot"]'), null)
})

test('BrandCornerMascot renders the agent mascot when an agent exists', () => {
  const { container } = render(
    <BrandCornerMascot
      agents={[{ id: 'agent-1', title: '研究员', mascot: { shape: 'blob', color: '#4f46e5' } }]}
      activeId="agent-1"
    />,
  )
  assert.ok(container.querySelector('[data-testid="brand-corner-mascot"]'))
  assert.equal(container.querySelector('[data-testid="brand-mascot"]'), null)
})

test('BrandCornerMascot tapToDance aligns timeout to 1400ms CSS duration and cleanly re-triggers on rapid clicks', () => {
  assert.equal(CORNER_TAP_DANCE_MS, 1400)

  const css = readFileSync(resolve(import.meta.dirname, './brand-corner.css'), 'utf8')
  assert.match(css, /\.brand-corner-mascot-btn\.is-dancing\s*\{[^}]*brand-corner-tap-dance\s+0\.7s\s+ease-in-out\s+2/s)
  assert.match(css, /\.brand-corner-mascot-btn\.is-dancing\.is-dancing-alt\s*\{[^}]*animation-name:\s*brand-corner-tap-dance-alt/s)
  assert.match(css, /@keyframes\s+brand-corner-tap-dance-alt\s*\{/)

  vi.useFakeTimers()
  const view = render(
    <BrandCornerMascot
      agents={[{ id: 'agent-1', title: '研究员', mascot: { shape: 'blob', color: '#4f46e5' } }]}
      activeId="agent-1"
      tapToDance
    />,
  )
  const btn = view.getByTestId('brand-corner-mascot-toggle')

  // First click starts dancing for 1400ms
  fireEvent.click(btn)
  assert.equal(btn.classList.contains('is-dancing'), true)
  assert.equal(btn.classList.contains('is-dancing-alt'), false)
  assert.equal(btn.getAttribute('data-dance-nonce'), '1')
  assert.equal(btn.getAttribute('aria-label'), '跳舞中')

  // Rapid second click at 600ms restarts CSS animation (alt class) and re-arms timer for another 1400ms
  act(() => {
    vi.advanceTimersByTime(600)
  })
  assert.equal(btn.classList.contains('is-dancing'), true)
  fireEvent.click(btn)
  assert.equal(btn.classList.contains('is-dancing'), true)
  assert.equal(btn.classList.contains('is-dancing-alt'), true)
  assert.equal(btn.getAttribute('data-dance-nonce'), '2')

  // At t=1500ms (past initial 1400ms), still dancing because second click extended to t=2000ms
  act(() => {
    vi.advanceTimersByTime(900)
  })
  assert.equal(btn.classList.contains('is-dancing'), true)

  // Rapid third click toggles alt class back to primary keyframes to guarantee restart
  fireEvent.click(btn)
  assert.equal(btn.classList.contains('is-dancing'), true)
  assert.equal(btn.classList.contains('is-dancing-alt'), false)
  assert.equal(btn.getAttribute('data-dance-nonce'), '3')

  // Just before 1400ms from third click: still dancing
  act(() => {
    vi.advanceTimersByTime(1399)
  })
  assert.equal(btn.classList.contains('is-dancing'), true)

  // At 1400ms from third click: dancing ends cleanly
  act(() => {
    vi.advanceTimersByTime(1)
  })
  assert.equal(btn.classList.contains('is-dancing'), false)
  assert.equal(btn.classList.contains('is-dancing-alt'), false)
  assert.equal(btn.getAttribute('aria-label'), '跳舞')
})

test('mascot status ring is never clipped by paint containment or svg stacking context', () => {
  const sidebarCss = readFileSync(resolve(import.meta.dirname, '../../../../web/sidebar.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  )
  const mascotBlock = sidebarCss.match(/(?:^|\n)\.sidebar-mascot\s*\{[^}]*\}/)?.[0] ?? ''
  assert.ok(mascotBlock, 'expected .sidebar-mascot rule')
  assert.match(mascotBlock, /overflow:\s*visible;/)
  assert.doesNotMatch(mascotBlock, /contain:[^;]*\bpaint\b/)

  const ringCss = readFileSync(resolve(import.meta.dirname, './agent-status-ring.css'), 'utf8')
  const ringBlock = ringCss.match(/\.sidebar-mascot-status\.agent-status-ring\s*\{[^}]*\}/)?.[0] ?? ''
  assert.ok(ringBlock, 'expected .sidebar-mascot-status.agent-status-ring rule')
  assert.match(ringBlock, /inset:\s*-3px;/)
  assert.match(ringBlock, /z-index:\s*1;/)
  assert.match(ringBlock, /overflow:\s*visible;/)
  assert.match(ringBlock, /pointer-events:\s*none;/)
  assert.match(ringBlock, /background:\s*transparent;/)

  const cornerCss = readFileSync(resolve(import.meta.dirname, './brand-corner.css'), 'utf8')
  assert.match(cornerCss, /\.brand-corner-mascot-btn\s*\{[^}]*overflow:\s*visible;/s)
  assert.doesNotMatch(cornerCss, /\.brand-corner-mascot-btn\s+\.sidebar-mascot-status\s*\{/)

  const fsdbCss = readFileSync(resolve(import.meta.dirname, '../../../core-file-system/src/web/fsdb.css'), 'utf8')
  assert.match(fsdbCss, /\.fsdb-record-mark:has\(\.sidebar-mascot\)\{overflow:visible\}/)
  assert.match(fsdbCss, /\.fsdb-page \.fsdb-title-host:has\(\.sidebar-mascot\)\{overflow:visible\}/)
  assert.match(fsdbCss, /\.fsdb-page \.fsdb-table-record-icon\{[^}]*overflow:visible/)
  assert.match(fsdbCss, /\.fsdb-page \.fsdb-table-emoji-btn\{[^}]*overflow:visible/)
  assert.match(fsdbCss, /\.fsdb-page \.tasks-queue-item-title:has\(\.sidebar-mascot\)\{overflow:visible\}/)
  assert.match(fsdbCss, /\.fsdb-page \.tasks-table:not\(\.is-wrap\) \.fsdb-ref-chip:has\(\.sidebar-mascot\)\{overflow:visible\}/)
})
