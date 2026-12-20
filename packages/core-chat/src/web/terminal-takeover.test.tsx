/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { MemoryRouter } from 'react-router-dom'
import { onAppEvent } from '@biu/web-client/app-events'
import {
  clearTerminalTakeoverByPane,
  resetTerminalTakeovers,
  setTerminalTakeover,
} from '@biu/web-client/terminal-takeover'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetChatConfigGet } from './chat-config.ts'
import { EmbeddedChatComposer, type ChatComposerTarget } from './composer.tsx'

beforeEach(() => {
  localStorage.clear()
  resetChatConfigGet()
  resetTerminalTakeovers()
  const rect = () => ({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) })
  if (typeof Range !== 'undefined' && !Range.prototype.getClientRects) {
    Range.prototype.getClientRects = (() => [rect()]) as unknown as Range['getClientRects']
    Range.prototype.getBoundingClientRect = rect as unknown as Range['getBoundingClientRect']
  }
  if (typeof Element !== 'undefined' && !Element.prototype.getClientRects) {
    Element.prototype.getClientRects = (() => [rect()]) as unknown as Element['getClientRects']
  }
  if (typeof Text !== 'undefined' && !(Text.prototype as unknown as { getClientRects?: unknown }).getClientRects) {
    ;(Text.prototype as unknown as { getClientRects: unknown }).getClientRects = () => [rect()]
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/chat/config')) {
        return new Response(
          JSON.stringify({
            agentMode: 'standard',
            provider: 'deepseek',
            model: 'deepseek-v4',
            toolCatalog: [],
            providers: { deepseek: { configured: true } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 })
    }),
  )
})

afterEach(() => {
  cleanup()
  resetTerminalTakeovers()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function makeTarget(agentId: string, sent: string[] = []): ChatComposerTarget {
  return {
    agentId,
    pending: false,
    inbox: [],
    send: async (text) => {
      sent.push(text)
    },
    cancel: async () => undefined,
    flushInbox: async () => true,
    dropInboxItem: async () => true,
    controlGoal: async () => undefined,
    ensureSession: async () => agentId,
  }
}

function renderComposer(agentId: string, sent: string[] = []) {
  return render(
    <MemoryRouter initialEntries={[`/agents/${agentId}`]}>
      <EmbeddedChatComposer target={makeTarget(agentId, sent)} />
    </MemoryRouter>,
  )
}

function takeoverFor(agentId: string, paneId = 'pane-1') {
  return {
    agentId,
    paneId,
    sessionId: 'term-1',
    cliId: 'agy',
    cliLabel: 'Antigravity CLI',
    title: 'My agent',
  }
}

test('active takeover locks the composer, shows the CLI banner and wires focus / release events', async () => {
  const focus: Array<Record<string, unknown>> = []
  const release: Array<Record<string, unknown>> = []
  const offFocus = onAppEvent('biu:focus-terminal-tab', (p) => focus.push(p as Record<string, unknown>))
  const offRelease = onAppEvent('biu:release-terminal-takeover', (p) => release.push(p as Record<string, unknown>))
  try {
    setTerminalTakeover(takeoverFor('agent-a'))
    renderComposer('agent-a')

    const banner = await screen.findByTestId('composer-takeover')
    assert.ok(banner.classList.contains('composer-pill'))
    assert.ok(banner.classList.contains('is-takeover'))
    assert.equal(banner.getAttribute('aria-disabled'), 'true')
    assert.ok(banner.textContent?.includes('Antigravity CLI 终端正在接管此会话'))
    assert.equal(screen.queryByRole('textbox', { name: '会话输入' }), null)
    assert.equal(document.querySelector('form.composer-pill'), null)
    assert.equal(document.querySelector('.composer-send'), null)

    fireEvent.click(screen.getByRole('button', { name: '聚焦终端' }))
    assert.deepEqual(focus, [{ paneId: 'pane-1' }])

    fireEvent.click(screen.getByRole('button', { name: '切回 Web' }))
    assert.deepEqual(release, [{ agentId: 'agent-a', paneId: 'pane-1' }])
  } finally {
    offFocus()
    offRelease()
  }
})

test('clearing the takeover by pane immediately restores the editable composer', async () => {
  const sent: string[] = []
  setTerminalTakeover(takeoverFor('agent-a'))
  renderComposer('agent-a', sent)
  await screen.findByTestId('composer-takeover')
  assert.equal(screen.queryByRole('textbox', { name: '会话输入' }), null)

  act(() => clearTerminalTakeoverByPane('pane-1'))

  assert.equal(screen.queryByTestId('composer-takeover'), null)
  const textbox = await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
  assert.ok(textbox)
  assert.ok(document.querySelector('.composer-pill'))
})

test('takeover set for a different agent leaves the current composer unlocked', async () => {
  setTerminalTakeover(takeoverFor('agent-b'))
  renderComposer('agent-a')

  const textbox = await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
  assert.ok(textbox)
  assert.equal(screen.queryByTestId('composer-takeover'), null)

  // takeover arriving later for the same agent locks live; releasing unlocks again
  act(() => setTerminalTakeover(takeoverFor('agent-a', 'pane-2')))
  await screen.findByTestId('composer-takeover')
  assert.equal(screen.queryByRole('textbox', { name: '会话输入' }), null)
  act(() => clearTerminalTakeoverByPane('pane-2'))
  await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
})
