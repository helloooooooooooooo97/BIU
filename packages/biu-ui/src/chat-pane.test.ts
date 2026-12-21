import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import {
  CHAT_DOCK_STACK,
  CHAT_STAGE_CENTER,
  CHAT_STAGE_EMBED,
  CHAT_STAGE_PANE,
  ChatDockStack,
  ChatPane,
  ChatStage,
} from './chat-pane.tsx'

afterEach(() => cleanup())

test('ChatPane wraps thread inside chat-overlay-thread, keeps aside/footer as siblings, and toggles embed mode', () => {
  const { container, rerender } = render(
    createElement(ChatPane, {
      aside: createElement('nav', { 'data-testid': 'outline-aside' }, 'Outline'),
      thread: createElement('div', { 'data-testid': 'reply-thread' }, 'Messages'),
      footer: createElement('div', { 'data-testid': 'composer-footer' }, 'Composer'),
    }),
  )

  const pane = container.querySelector('[data-testid="chat-pane"]') as HTMLElement
  assert.ok(pane)
  assert.equal(pane.classList.contains('chat-pane'), true)
  assert.equal(pane.classList.contains('chat-pane-embed'), false)
  assert.equal(pane.querySelector('.chat-composer-dock'), null)

  const threadWrap = pane.querySelector('.chat-overlay-thread') as HTMLElement
  assert.ok(threadWrap)
  assert.ok(threadWrap.querySelector('[data-testid="reply-thread"]'))
  assert.equal(threadWrap.querySelector('[data-testid="composer-footer"]'), null)
  assert.equal(threadWrap.querySelector('[data-testid="outline-aside"]'), null)
  assert.equal(pane.children[0]?.getAttribute('data-testid'), 'outline-aside')
  assert.equal(pane.children[1], threadWrap)
  assert.equal(pane.children[2]?.getAttribute('data-testid'), 'composer-footer')

  rerender(
    createElement(ChatPane, {
      embed: true,
      thread: createElement('div', null, 'Embedded'),
    }),
  )
  const embedded = container.querySelector('[data-testid="session-record-chat"]') as HTMLElement
  assert.ok(embedded)
  assert.equal(embedded.classList.contains('chat-pane-embed'), true)
})

test('ChatStage and ChatDockStack apply responsive token spacing classes', () => {
  assert.match(CHAT_STAGE_CENTER, /px-\[var\(--biu-pad-page\)\]/)
  assert.match(CHAT_STAGE_CENTER, /pb-72/)
  assert.doesNotMatch(CHAT_STAGE_CENTER, /px-6|md:px-8|lg:px-10/)
  assert.match(CHAT_STAGE_PANE, /px-1 py-1/)
  assert.match(CHAT_STAGE_EMBED, /\bflex-none\b/)
  assert.match(CHAT_STAGE_EMBED, /\boverflow-visible\b/)
  assert.match(CHAT_STAGE_EMBED, /\boverscroll-auto\b/)
  assert.match(CHAT_STAGE_EMBED, /\bpx-0\b/)
  assert.match(CHAT_STAGE_EMBED, /\bpb-3\b/)
  assert.match(CHAT_STAGE_EMBED, /\bpt-1\b/)
  assert.doesNotMatch(CHAT_STAGE_EMBED, /\bflex-1\b|\boverflow-y-auto\b|\boverflow-x-hidden\b|\boverscroll-contain\b/)
  assert.match(CHAT_DOCK_STACK, /space-y-2/)

  const { container } = render(
    createElement(
      'div',
      null,
      createElement(ChatStage, { variant: 'center', className: 'extra-stage' }, 'Center'),
      createElement(ChatStage, { variant: 'pane' }, 'Pane'),
      createElement(ChatStage, { variant: 'embed' }, 'Embed'),
      createElement(ChatDockStack, null, 'Dock'),
    ),
  )
  const [centerEl, paneEl, embedEl, dockEl] = Array.from(container.firstElementChild!.children) as HTMLElement[]
  assert.ok(centerEl!.className.includes(CHAT_STAGE_CENTER))
  assert.ok(centerEl!.classList.contains('extra-stage'))
  assert.equal(paneEl!.className, CHAT_STAGE_PANE)
  assert.equal(embedEl!.className, CHAT_STAGE_EMBED)
  assert.equal(dockEl!.className, CHAT_DOCK_STACK)
})
