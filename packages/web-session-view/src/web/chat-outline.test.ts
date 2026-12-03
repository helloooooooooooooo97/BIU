/** @vitest-environment jsdom */
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { OutlineNav } from '@biu/biu-ui'
import { bindSessionView, deriveChatOutline, type ChatNode, type SessionViewService, type SessionViewState } from './index.ts'
import { ChatMessageOutline } from '../../../core-chat/src/web/message-outline.tsx'

afterEach(() => {
  cleanup()
})

function user(id: string, text: string, sender?: Extract<ChatNode, { kind: 'user' }>['sender']): ChatNode {
  return { id, kind: 'user', text, ...(sender ? { sender } : {}) }
}

test('deriveChatOutline can hide robot-initiated user nodes', () => {
  const nodes: ChatNode[] = [
    user('u-1', 'hello from me'),
    { id: 'r-1', kind: 'reply', parts: [], copyText: 'ok' },
    user('u-2', 'wake from live', { type: 'session', sessionId: 's-live' }),
    user('u-3', 'another human'),
  ]
  assert.deepEqual(
    deriveChatOutline(nodes, 'user').map((item) => item.id),
    ['u-1', 'u-3'],
  )
  assert.deepEqual(
    deriveChatOutline(nodes, 'all').map((item) => [item.id, item.robot, item.level]),
    [
      ['u-1', false, 2],
      ['u-2', true, 2],
      ['u-3', false, 2],
    ],
  )
})

test('message outline is a left rail of ticks with a hover menu and outline-go event dispatch', () => {
  const css =
    readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, '../../../biu-ui/src/outline-nav.css'), 'utf8')
  assert.match(css, /\.chat-outline\s*\{[^}]*left:\s*8px/s)
  assert.match(css, /\.chat-outline\s*\{[^}]*opacity:\s*0/s)
  assert.match(css, /\.chat-outline:hover,\s*\n\.chat-outline:focus-within,\s*\nhtml\[data-outline-pin="1"\] \.chat-outline\s*\{[^}]*opacity:\s*1/s)
  assert.match(css, /\.chat-outline::before\s*\{[^}]*width:\s*12px/s)
  assert.match(css, /\.chat-outline-rail\s*\{[^}]*pointer-events:\s*none/s)
  assert.match(css, /\.chat-outline:hover \.chat-outline-rail,\s*\n\.chat-outline:focus-within \.chat-outline-rail,\s*\nhtml\[data-outline-pin="1"\] \.chat-outline-rail\s*\{[^}]*pointer-events:\s*auto/s)
  assert.doesNotMatch(css, /\.chat-outline::before\s*\{[^}]*width:\s*64px/s)
  assert.match(css, /\.chat-outline\s*\{[^}]*max-height:\s*min\(40vh,\s*360px\)/s)
  assert.match(css, /\.chat-outline-rail\s*\{[^}]*max-height:\s*min\(40vh,\s*360px\)/s)
  assert.match(css, /\.chat-outline-rail\s*\{[^}]*overflow-y:\s*auto/s)
  assert.match(css, /\.chat-outline-rail\s*\{[^}]*gap:\s*6px/s)
  assert.match(css, /\.chat-outline-tick\s*\{[^}]*height:\s*2px/s)
  assert.match(css, /\.chat-outline-tick::after/)
  assert.match(css, /\.chat-outline-panel\s*\{[^}]*left:\s*36px/s)
  assert.match(css, /\.chat-outline-panel\s*\{[^}]*top:\s*50%/s)
  assert.match(css, /\.chat-outline-panel\s*\{[^}]*border-radius:\s*var\(--biu-radius-popover\)/s)
  assert.match(css, /\.chat-outline-panel\s*\{[^}]*background:\s*var\(--biu-color-bg-popover\)/s)
  assert.match(css, /\.chat-outline-panel\s*\{[^}]*border:\s*var\(--biu-stroke-width\) solid var\(--biu-color-border-popover\)/s)
  assert.match(css, /\.chat-outline-panel\s*\{[^}]*box-shadow:\s*var\(--biu-shadow-popover\)/s)
  assert.doesNotMatch(css, /html:not\(\.dark\) \.chat-outline-panel/)
  assert.match(css, /\.chat-outline-tick::after\s*\{[^}]*width:\s*10px/s)
  assert.match(css, /\.chat-outline-tick::after\s*\{[^}]*height:\s*2px/s)
  assert.match(css, /\.chat-outline-tick::after\s*\{[^}]*opacity:\s*0\.3/s)
  assert.match(css, /\.chat-outline-tick\.is-h1::after\s*\{[^}]*width:\s*10px/s)
  assert.match(css, /\.chat-outline-tick\.is-h2::after\s*\{[^}]*width:\s*7px/s)
  assert.match(css, /\.chat-outline-tick\.is-h3::after\s*\{[^}]*width:\s*4px/s)
  assert.doesNotMatch(css, /\.chat-outline-tick\.is-h[23]\s*\{[^}]*padding-left/)
  assert.match(css, /\.chat-outline-item\.is-h2\s*\{[^}]*padding-left:\s*22px/s)
  assert.match(css, /\.chat-outline-item\.is-h3\s*\{[^}]*padding-left:\s*36px/s)
  assert.match(css, /\.chat-outline-item\.is-active\s*\{[^}]*background:\s*[^;}]+;/s)
  assert.match(css, /\.chat-outline-item\.is-active\s*\{[^}]*color:\s*var\(--biu-color-text\)/s)
  assert.doesNotMatch(css, /\.chat-outline-item:hover,\s*\.chat-outline-item\.is-active/)

  // OutlineNav renders left tick rail, opens hover panel with [data-outline-row], and has no toggle/title chrome
  const prevScrollIntoView = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = () => {}
  const selected: string[] = []
  try {
    const navView = render(
      createElement(OutlineNav, {
        items: [
          { id: 'h-1', text: 'Intro', level: 1 },
          { id: 'h-2', text: 'Details', level: 2 },
          { id: 'h-3', text: 'Subnote', level: 3, robot: true },
        ],
        onSelect: (id: string) => selected.push(id),
      }),
    )
    assert.equal(navView.container.querySelector('.chat-outline-toggle'), null)
    assert.equal(navView.container.querySelector('.chat-outline-title'), null)
    assert.equal(screen.queryByTestId('chat-outline-panel'), null)

    const tick2 = screen.getByTestId('chat-outline-tick-h-2')
    assert.ok(tick2.classList.contains('chat-outline-tick'))
    assert.ok(tick2.classList.contains('is-h2'))
    fireEvent.mouseEnter(tick2)

    const panel = screen.getByTestId('chat-outline-panel')
    assert.ok(panel)
    const row2 = screen.getByTestId('chat-outline-item-h-2')
    assert.equal(row2.getAttribute('data-outline-row'), 'h-2')
    assert.ok(row2.classList.contains('is-active'))

    fireEvent.click(row2)
    assert.deepEqual(selected, ['h-2'])
  } finally {
    HTMLElement.prototype.scrollIntoView = prevScrollIntoView
  }
  cleanup()

  // ChatMessageOutline binds sessionView nodes into OutlineNav and emits biu:chat-outline-go
  const state = {
    sessionId: 's-outline',
    sessions: [],
    nodes: [user('u-1', 'first question'), user('u-2', 'second question')],
    trajectory: [],
    inbox: [],
    pending: false,
    switchingSession: false,
    hasMoreOlder: false,
    loadingOlder: false,
    busySessions: {},
  } as unknown as SessionViewState
  const sessionView = {
    subscribe: () => () => undefined,
    get: () => state,
  } as unknown as SessionViewService

  const jumped: string[] = []
  const onGo = (event: Event) => {
    const detail = (event as CustomEvent<{ nodeId?: string }>).detail
    if (detail?.nodeId) jumped.push(detail.nodeId)
  }
  window.addEventListener('biu:chat-outline-go', onGo)
  try {
    render(
      createElement(ChatMessageOutline, {
        sessionView: sessionView as never,
        useSessionView: bindSessionView(sessionView) as never,
      }),
    )
    fireEvent.click(screen.getByTestId('chat-outline-tick-u-2'))
    assert.deepEqual(jumped, ['u-2'])
  } finally {
    window.removeEventListener('biu:chat-outline-go', onGo)
  }
})
