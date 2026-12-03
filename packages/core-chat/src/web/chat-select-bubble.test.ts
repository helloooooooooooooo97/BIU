/** @vitest-environment jsdom */
import { createElement } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context } from 'cordis'
import * as slots from '@biu/web-slots'
import * as sessionView from '@biu/web-session-view'
import * as projectView from '@biu/web-slots/project-view'
import { PickService } from '@biu/core-pick/web'
import { ChatSelectBubble } from './chat-select-bubble.tsx'
import * as chatUi from './index.ts'

const dir = import.meta.dirname

afterEach(() => {
  cleanup()
  document.documentElement.classList.remove('pick-mode')
  vi.restoreAllMocks()
})

function mockTextSelection(anchorNode: Node, text: string) {
  const removeAllRanges = vi.fn()
  const range = {
    getBoundingClientRect: () => ({
      top: 120,
      bottom: 140,
      left: 80,
      right: 180,
      width: 100,
      height: 20,
      x: 80,
      y: 120,
      toJSON: () => ({}),
    }),
  } as unknown as Range
  vi.spyOn(window, 'getSelection').mockReturnValue({
    rangeCount: 1,
    isCollapsed: false,
    anchorNode,
    toString: () => text,
    getRangeAt: () => range,
    removeAllRanges,
  } as unknown as Selection)
  return { removeAllRanges }
}

test('chat selection bubble renders on chat-stage selection and attaches a text pick on click or Cmd+L', async () => {
  const css =
    readFileSync(resolve(dir, '../../../../web/style.css'), 'utf8') +
    readFileSync(resolve(dir, './chat-dock.css'), 'utf8')
  assert.match(css, /\.chat-select-bubble\s*\{[^}]*height:\s*28px/s)
  assert.match(css, /\.chat-select-bubble\s*\{[^}]*gap:\s*4px/s)
  assert.match(css, /\.chat-select-bubble\s*\{[^}]*padding:\s*0 8px/s)
  assert.match(css, /\.chat-select-bubble\s*\{[^}]*font-size:\s*var\(--biu-font-size-3\)/s)
  assert.match(css, /\.chat-select-bubble-icon\s*\{[^}]*width:\s*14px/s)
  assert.match(css, /\.chat-select-bubble-icon\s*\{[^}]*height:\s*14px/s)

  const ctx = new Context()
  const pick = new PickService(ctx)
  const attachSpy = vi.spyOn(pick, 'attach')

  const stage = document.createElement('div')
  stage.className = 'chat-stage'
  const msg = document.createElement('p')
  msg.textContent = 'Selected assistant reply text'
  stage.appendChild(msg)
  const dock = document.createElement('div')
  dock.className = 'chat-composer-dock'
  const dockText = document.createElement('span')
  dockText.textContent = 'draft text'
  dock.appendChild(dockText)
  stage.appendChild(dock)
  document.body.appendChild(stage)

  try {
    render(createElement(ChatSelectBubble))
    assert.equal(screen.queryByTestId('chat-select-bubble'), null)

    // Selecting inside .chat-composer-dock must NOT show bubble
    mockTextSelection(dockText.firstChild!, 'draft text')
    act(() => {
      document.dispatchEvent(new Event('selectionchange'))
    })
    assert.equal(screen.queryByTestId('chat-select-bubble'), null)

    // Selecting while pick-mode is active must NOT show bubble
    document.documentElement.classList.add('pick-mode')
    mockTextSelection(msg.firstChild!, 'Selected assistant reply text')
    act(() => {
      document.dispatchEvent(new Event('selectionchange'))
    })
    assert.equal(screen.queryByTestId('chat-select-bubble'), null)
    document.documentElement.classList.remove('pick-mode')

    // Selecting inside .chat-stage renders bubble with icon and ⌘L shortcut hint
    const { removeAllRanges } = mockTextSelection(msg.firstChild!, 'Selected assistant reply text')
    act(() => {
      document.dispatchEvent(new Event('selectionchange'))
    })
    const bubble = screen.getByTestId('chat-select-bubble')
    assert.equal(bubble.getAttribute('title'), '加入会话')
    assert.ok(bubble.querySelector('svg.chat-select-bubble-icon'))
    assert.equal(bubble.querySelector('.chat-select-bubble-key')?.textContent, '⌘L')

    // Clicking attaches text pick and clears selection
    fireEvent.click(bubble)
    assert.equal(attachSpy.mock.calls.length, 1)
    assert.equal(attachSpy.mock.calls[0]?.[0]?.[0]?.kind, 'text')
    assert.equal(removeAllRanges.mock.calls.length, 1)
    assert.equal(screen.queryByTestId('chat-select-bubble'), null)

    // Cmd+L hotkey also attaches text pick and hides bubble
    mockTextSelection(msg.firstChild!, 'Hotkey selection')
    act(() => {
      document.dispatchEvent(new Event('selectionchange'))
    })
    assert.ok(screen.getByTestId('chat-select-bubble'))
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', metaKey: true, cancelable: true }))
    })
    assert.equal(attachSpy.mock.calls.length, 2)
    assert.equal(screen.queryByTestId('chat-select-bubble'), null)
  } finally {
    stage.remove()
  }
})

test('chat ui mounts the selection bubble on root overlays', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  await ctx.plugin(sessionView)
  await ctx.plugin(projectView)
  ctx.slots.fill('root', () => null, {
    children: {
      'root-overlays': { kind: 'list' },
    },
  })
  await ctx.plugin(chatUi)
  const overlays = ctx.slots.list('root-overlays')
  const bubbleEntry = overlays.find((item) => item.id === 'chat-select-bubble')
  assert.ok(bubbleEntry)
  assert.equal(bubbleEntry.Component, ChatSelectBubble)
})
