/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { EmbeddedChatComposer, type ChatComposerTarget } from './composer.tsx'
import { ChannelImageLightbox } from './channel-view-overlays.tsx'

beforeEach(() => {
  localStorage.clear()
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
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('EmbeddedChatComposer /slash suggestion supports ArrowDown, IME guard, Escape, and Enter-to-pick before Enter-to-send', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/chat/config')) {
        return new Response(
          JSON.stringify({
            provider: 'deepseek',
            model: 'deepseek-v4',
            toolCatalog: [
              { name: 'bash', description: '运行命令' },
              { name: 'search', description: '搜索代码' },
            ],
            providers: { deepseek: { configured: true } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 })
    }),
  )

  const sent: Array<{ text: string; extraTools?: string[] }> = []
  const target: ChatComposerTarget = {
    sessionId: 'sess-slash',
    pending: false,
    inbox: [],
    send: async (text, _kind, extraTools) => {
      sent.push({ text, extraTools })
    },
    cancel: async () => undefined,
    flushInbox: async () => undefined,
    dropInboxItem: async () => true,
    controlGoal: async () => undefined,
    ensureSession: async () => 'sess-slash',
  }

  render(
    <MemoryRouter initialEntries={['/agents/sess-slash']}>
      <EmbeddedChatComposer target={target} />
    </MemoryRouter>,
  )

  const textbox = await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
  fireEvent.click(screen.getByRole('button', { name: '添加工具' }))

  const listbox = await waitFor(() => screen.getByRole('listbox', { name: '工具列表' }))
  await waitFor(() => {
    assert.equal(listbox.querySelectorAll('[role="option"]').length, 2)
  })

  // ArrowDown moves selection to second tool (/search)
  fireEvent.keyDown(textbox, { key: 'ArrowDown' })
  await waitFor(() => {
    const options = listbox.querySelectorAll('[role="option"]')
    assert.equal(options[1]?.getAttribute('aria-selected'), 'true')
  })

  // Enter picks /search into tool chip without sending
  fireEvent.keyDown(textbox, { key: 'Enter' })
  await waitFor(() => {
    assert.equal(screen.queryByRole('listbox', { name: '工具列表' }), null)
    assert.ok(screen.getByRole('button', { name: /\/search/ }))
  })
  assert.equal(sent.length, 0)

  // IME composing Enter must NOT submit the form
  fireEvent.keyDown(textbox, { key: 'Enter', isComposing: true })
  assert.equal(sent.length, 0)

  // Escape dismisses a reopened slash menu
  fireEvent.click(screen.getByRole('button', { name: '添加工具' }))
  await waitFor(() => assert.ok(screen.queryByRole('listbox', { name: '工具列表' })))
  fireEvent.keyDown(textbox, { key: 'Escape' })
  await waitFor(() => assert.equal(screen.queryByRole('listbox', { name: '工具列表' }), null))

  // Enter with slash menu closed submits with picked tool
  fireEvent.keyDown(textbox, { key: 'Enter' })
  await waitFor(() => {
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0]?.extraTools, ['search'])
  })
})

test('ChannelImageLightbox renders role="dialog" via shared ImageLightbox and closes on Escape', () => {
  const onClose = vi.fn()
  render(<ChannelImageLightbox image={{ url: '/img/demo.png', name: 'demo.png' }} onClose={onClose} />)

  const dialog = screen.getByRole('dialog', { name: 'demo.png' })
  assert.equal(dialog.getAttribute('data-testid'), 'channel-image-lightbox')
  assert.ok(screen.getByText('下载原图'))

  fireEvent.keyDown(dialog, { key: 'Escape' })
  assert.equal(onClose.mock.calls.length, 1)
})
