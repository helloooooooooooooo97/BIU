/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, test } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { Context } from 'cordis'
import { SANDBOX_PICK_MODE_CSS } from '../../../core-editor/src/web/sandbox/runtime.ts'
import { PICK_NAV_GUARD, PickOverlay, ignorePickCapture } from './overlay.tsx'
import { SANDBOX_PICK_EVENT } from './sandbox-relay.ts'
import { PickService } from './service.ts'

afterEach(() => {
  cleanup()
  document.documentElement.classList.remove('pick-mode')
})

function mountOverlay() {
  const ctx = new Context()
  const pick = new PickService(ctx)
  const view = render(createElement(PickOverlay, { ctx, renderSlot: () => null }))
  return { ctx, pick, view }
}

test('pick capture guards ignored chrome and chat overlay, while allowing rail and inspector items', () => {
  assert.match(PICK_NAV_GUARD, /data-biu-ignore/)
  assert.match(PICK_NAV_GUARD, /chat-overlay-panel/)
  assert.doesNotMatch(PICK_NAV_GUARD, /\.app-side-bar/)
  assert.doesNotMatch(PICK_NAV_GUARD, /data-os-dock/)
  assert.doesNotMatch(PICK_NAV_GUARD, /\.app-rail/)
  assert.doesNotMatch(PICK_NAV_GUARD, /\.session-inspector/)

  const rail = document.createElement('div')
  rail.className = 'app-rail'
  const inspector = document.createElement('div')
  inspector.className = 'session-inspector'
  document.body.append(rail, inspector)
  assert.equal(ignorePickCapture(rail), false)
  assert.equal(ignorePickCapture(inspector), false)
  rail.remove()
  inspector.remove()
})

test('page-host preview stamps are pickable even if a page-editor host is on the path', () => {
  const shell = document.createElement('div')
  shell.className = 'page-editor is-host'
  const pane = document.createElement('div')
  pane.setAttribute('data-sandbox', '')
  pane.setAttribute('data-biu-kind', 'sandbox')
  const chip = document.createElement('button')
  chip.setAttribute('data-sandbox-pick', '')
  chip.setAttribute('data-biu-kind', 'sandbox')
  pane.append(chip)
  shell.append(pane)
  document.body.append(shell)
  const event = {
    target: chip,
    composedPath: () => [chip, pane, shell, document.body],
  } as unknown as Event
  assert.equal(ignorePickCapture(chip, event), false)
  shell.remove()
})

test('sandbox inner stamps are pickable even if a page-bubble ancestor is on the path', () => {
  const bubble = document.createElement('div')
  bubble.className = 'page-bubble'
  const cell = document.createElement('div')
  cell.setAttribute('data-sandbox-pick', '')
  cell.setAttribute('data-biu-kind', 'sandbox')
  document.body.append(bubble, cell)
  const event = {
    target: cell,
    composedPath: () => [cell, bubble, document.body],
  } as unknown as Event
  assert.equal(ignorePickCapture(cell, event), false)
  bubble.remove()
  cell.remove()
})

test('sidebar list content can start a pick drag; chrome stays ignored', () => {
  const bar = document.createElement('aside')
  bar.className = 'app-side-bar'
  const row = document.createElement('div')
  row.setAttribute('data-biu-kind', 'session')
  row.setAttribute('data-biu-id', 's1')
  const head = document.createElement('div')
  head.className = 'app-side-bar-head'
  head.setAttribute('data-biu-ignore', '')
  bar.append(head, row)
  document.body.append(bar)
  assert.equal(ignorePickCapture(row), false)
  assert.equal(ignorePickCapture(head), true)
  bar.remove()
})

test('close button inside the chat overlay is not captured while picking', () => {
  const panel = document.createElement('div')
  panel.setAttribute('data-testid', 'chat-overlay-panel')
  const close = document.createElement('button')
  close.setAttribute('data-testid', 'chat-overlay-close')
  panel.append(close)
  document.body.append(panel)
  assert.equal(ignorePickCapture(close), true)
  panel.remove()
})

test('replies inside the chat overlay stay pickable', () => {
  const panel = document.createElement('div')
  panel.setAttribute('data-testid', 'chat-overlay-panel')
  const reply = document.createElement('div')
  reply.setAttribute('data-biu-kind', 'reply')
  reply.setAttribute('data-biu-id', 'r1')
  panel.append(reply)
  document.body.append(panel)
  const event = {
    target: reply,
    composedPath: () => [reply, panel, document.body],
  } as unknown as Event
  assert.equal(ignorePickCapture(reply, event), false)
  panel.remove()
})

test('Escape exits pick mode and blurs the focused control', () => {
  const { pick } = mountOverlay()
  const btn = document.createElement('button')
  document.body.append(btn)
  btn.focus()
  assert.equal(document.activeElement, btn)

  act(() => pick.enter())
  assert.equal(pick.picking, true)
  assert.equal(document.documentElement.classList.contains('pick-mode'), true)

  act(() => {
    fireEvent.keyDown(window, { key: 'Escape' })
  })
  assert.equal(pick.picking, false)
  assert.equal(document.documentElement.classList.contains('pick-mode'), false)
  assert.notEqual(document.activeElement, btn)
  btn.remove()
})

test('sandbox reports hover and pointerup picks from inside the host', () => {
  const { pick } = mountOverlay()
  const target = document.createElement('div')
  target.setAttribute('data-biu-kind', 'sandbox')
  target.setAttribute('data-biu-id', 'sb-1')
  target.setAttribute('data-biu-label', '卡片')
  target.getBoundingClientRect = () => new DOMRect(12, 24, 120, 48)
  document.body.append(target)

  act(() => pick.enter())
  act(() => {
    window.dispatchEvent(new CustomEvent(SANDBOX_PICK_EVENT, { detail: { el: target, type: 'pointermove' } }))
  })
  assert.deepEqual(pick.hover, { top: 24, left: 12, width: 120, height: 48 })
  assert.ok(document.body.querySelector('.pick-overlay-hit'))

  act(() => {
    window.dispatchEvent(new CustomEvent(SANDBOX_PICK_EVENT, { detail: { el: target, type: 'pointerup' } }))
  })
  assert.equal(pick.refs.length, 1)
  assert.equal(pick.refs[0]?.id, 'sb-1')
  target.remove()
})

test('pointerdown preserves text selection inside readable surfaces and pointerup ignores picks after exit', () => {
  const { pick } = mountOverlay()
  const stage = document.createElement('div')
  stage.className = 'chat-stage'
  const readableItem = document.createElement('div')
  readableItem.setAttribute('data-biu-kind', 'message')
  readableItem.setAttribute('data-biu-id', 'm1')
  stage.append(readableItem)

  const tableItem = document.createElement('div')
  tableItem.setAttribute('data-biu-kind', 'task')
  tableItem.setAttribute('data-biu-id', 't1')
  tableItem.setAttribute('data-biu-label', '任务一')
  tableItem.getBoundingClientRect = () => new DOMRect(0, 0, 120, 40)
  document.body.append(stage, tableItem)

  act(() => pick.enter())

  // Readable surface does not preventDefault on pointerdown
  const readableDown = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })
  readableItem.dispatchEvent(readableDown)
  assert.equal(readableDown.defaultPrevented, false)

  // Non-readable surface prevents default selection on pointerdown
  const tableDown = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })
  tableItem.dispatchEvent(tableDown)
  assert.equal(tableDown.defaultPrevented, true)

  // Exiting before pointerup prevents attaching the pick
  act(() => pick.exit())
  tableItem.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }))
  assert.equal(pick.refs.length, 0)

  // Re-entering and clicking attaches the pick cleanly via elementsFromPoint
  const prevElementsFromPoint = document.elementsFromPoint
  document.elementsFromPoint = () => [tableItem]
  try {
    act(() => pick.enter())
    tableItem.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 10, clientY: 10 }))
    act(() => {
      tableItem.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 10, clientY: 10 }))
    })
    assert.equal(pick.refs.length, 1)
    assert.equal(pick.refs[0]?.id, 't1')
  } finally {
    document.elementsFromPoint = prevElementsFromPoint
  }

  stage.remove()
  tableItem.remove()
})

test('Command/Ctrl+2 toggles pick mode, while Cmd+1 and Cmd+q do not', () => {
  const { pick } = mountOverlay()
  assert.equal(pick.picking, false)

  act(() => {
    fireEvent.keyDown(window, { key: '1', metaKey: true })
    fireEvent.keyDown(window, { key: 'q', metaKey: true })
  })
  assert.equal(pick.picking, false)

  act(() => {
    fireEvent.keyDown(window, { key: '2', metaKey: true })
  })
  assert.equal(pick.picking, true)

  act(() => {
    fireEvent.keyDown(window, { key: '2', ctrlKey: true })
  })
  assert.equal(pick.picking, false)
})

test('pick highlight portals directly to document.body and overlay chat CSS leaves backdrop click-through', () => {
  const { pick, view } = mountOverlay()
  act(() => {
    pick.enter()
    pick.setHover({ top: 10, left: 20, width: 80, height: 30 })
  })
  assert.equal(view.container.querySelector('.pick-overlay-hit'), null)
  const hit = document.body.querySelector<HTMLElement>('.pick-overlay-hit')
  assert.ok(hit)
  assert.equal(hit.style.top, '10px')
  assert.equal(hit.style.left, '20px')

  const css =
    readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, '../../../web-app-shell/src/web/overlay-chat.css'), 'utf8')
  assert.match(css, /box-shadow: none;\n  pointer-events: none;\n\}\n\n\.chat-overlay-panel \.chat-pane,\n\.chat-overlay-panel \.chat-composer-dock \{\n  pointer-events: auto;/)
})

test('pick mode pointer, toggle, and caret follow the active accent color with no hit pulse', () => {
  const css =
    readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './pick-overlay.css'), 'utf8')
  assert.match(css, /html\.pick-mode[\s\S]*cursor: var\(--biu-pick-cursor, url\("data:image\/svg\+xml/)
  assert.match(css, /%231a54c4/)
  assert.match(css, /html\[data-accent="orange"\][\s\S]*%23e15305/)
  assert.match(css, /html\.dark\[data-accent="orange"\][\s\S]*%23e36921/)
  assert.match(css, /caret-color:\s*var\(--biu-color-emphasis\)/)
  assert.doesNotMatch(css, /html\.pick-mode[\s\S]*cursor: crosshair/)
  assert.doesNotMatch(css, /pick-hit-pulse/)
  assert.doesNotMatch(css, /pick-hit-in/)
  assert.match(SANDBOX_PICK_MODE_CSS, /var\(--biu-pick-cursor,url\("data:image\/svg\+xml/)
  assert.match(SANDBOX_PICK_MODE_CSS, /%231a54c4/)
  assert.doesNotMatch(SANDBOX_PICK_MODE_CSS, /cursor:crosshair/)
})
