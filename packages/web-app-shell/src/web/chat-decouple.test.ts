/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import {
  closeChatOverlay,
  consumeComposerFocusPending,
  getChatOverlay,
  getOverlayThread,
  isAgentPagePath,
  isChatPagePath,
  openOverlayComposer,
  setChatOverlay,
  setOverlayThread,
  shouldCloseOverlayOnOutside,
} from './chat-overlay.ts'

afterEach(() => {
  setChatOverlay(false)
  setOverlayThread(false)
  consumeComposerFocusPending()
  window.history.replaceState(null, '', '/')
})

test('overlay chat opens only off chat/agent pages and requests composer focus', () => {
  assert.equal(isAgentPagePath('/'), true)
  assert.equal(isAgentPagePath('/agents/s1'), true)
  assert.equal(isAgentPagePath('/channels/c1'), false)
  assert.equal(isChatPagePath('/channels/c1'), true)
  assert.equal(isChatPagePath('/settings/account'), false)

  // On a chat page: do not pop up the floating overlay, only queue composer focus
  window.history.replaceState(null, '', '/agents/s1')
  openOverlayComposer({ revealThread: true })
  assert.equal(getChatOverlay(), false)
  assert.equal(consumeComposerFocusPending(), true)

  // Off chat pages: opens the resident floating window and optionally expands thread
  window.history.replaceState(null, '', '/settings/account')
  openOverlayComposer()
  assert.equal(getChatOverlay(), true)
  assert.equal(getOverlayThread(), false)
  assert.equal(consumeComposerFocusPending(), true)

  openOverlayComposer({ revealThread: true })
  assert.equal(getOverlayThread(), true)
})

test('outside pointer closes collapsed overlay except clicks inside panel/dialog/flyout, never when expanded', () => {
  const panel = document.createElement('div')
  panel.setAttribute('data-testid', 'chat-overlay-panel')
  const inside = document.createElement('button')
  panel.appendChild(inside)
  const flyout = document.createElement('div')
  flyout.className = 'composer-model-flyout'
  const outside = document.createElement('div')
  document.body.append(panel, flyout, outside)

  try {
    setChatOverlay(true)
    setOverlayThread(false)

    assert.equal(shouldCloseOverlayOnOutside(inside), false)
    assert.equal(shouldCloseOverlayOnOutside(flyout), false)
    assert.equal(shouldCloseOverlayOnOutside(outside), true)

    // Expanded thread stays open when clicking outside
    setOverlayThread(true)
    assert.equal(shouldCloseOverlayOnOutside(outside), false)

    // Closing overlay emits biu:overlay-closed and clears state
    let closedEvents = 0
    const onClosed = () => {
      closedEvents += 1
    }
    window.addEventListener('biu:overlay-closed', onClosed)
    try {
      closeChatOverlay()
      assert.equal(getChatOverlay(), false)
      assert.equal(closedEvents, 1)
    } finally {
      window.removeEventListener('biu:overlay-closed', onClosed)
    }
  } finally {
    panel.remove()
    flyout.remove()
    outside.remove()
  }
})
