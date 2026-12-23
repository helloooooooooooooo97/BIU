/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { EmbeddedChatComposer, type ChatComposerTarget } from './composer.tsx'
import { resetChatConfigGet } from './chat-config.ts'
import { readDraftMap } from './composer-helpers.ts'

beforeEach(() => {
  resetChatConfigGet()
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
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/chat/config')) {
        return new Response(
          JSON.stringify({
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
  resetChatConfigGet()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function setEditorText(textbox: HTMLElement, text: string) {
  const paragraph = textbox.querySelector('p') ?? textbox
  paragraph.textContent = text
  fireEvent.input(textbox)
}

test('queued Enter clears input synchronously and only enqueues once despite repeat and rapid re-entry', async () => {
  let resolveSend: (() => void) | null = null
  const sent: string[] = []
  let flushCalls = 0
  let steerCalls = 0

  const target: ChatComposerTarget = {
    agentId: 'sess-queue-once',
    pending: true,
    inbox: [{ id: 'inq-existing', kind: 'wake', text: 'earlier queued item' }],
    send: async (text) => {
      sent.push(text)
      await new Promise<void>((resolve) => {
        resolveSend = resolve
      })
    },
    cancel: async () => undefined,
    flushInbox: async () => {
      flushCalls += 1
      return true
    },
    steerInbox: async () => {
      steerCalls += 1
      return true
    },
    dropInboxItem: async () => true,
    controlGoal: async () => undefined,
    ensureSession: async () => 'sess-queue-once',
  }

  render(
    <MemoryRouter initialEntries={['/agents/sess-queue-once']}>
      <EmbeddedChatComposer target={target} />
    </MemoryRouter>,
  )

  const textbox = await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
  await act(async () => {
    setEditorText(textbox, 'queued message body')
    await Promise.resolve()
  })

  const form = textbox.closest('form') as HTMLFormElement
  assert.ok(form)

  // First Enter starts async enqueue and must clear the editor synchronously before send resolves
  act(() => {
    fireEvent.keyDown(textbox, { key: 'Enter', repeat: false, cancelable: true })
  })

  assert.equal(textbox.textContent?.trim(), '', 'input must clear synchronously on Enter before async enqueue settles')
  assert.equal(readDraftMap()['sess-queue-once'], undefined)

  // Key-repeat Enter and rapid second Enter/submit while in-flight (even before send microtask runs)
  // must neither re-enqueue nor trigger steer/flush
  act(() => {
    fireEvent.keyDown(textbox, { key: 'Enter', repeat: true, cancelable: true })
    fireEvent.keyDown(textbox, { key: 'Enter', repeat: false, cancelable: true })
    fireEvent.submit(form)
  })

  await waitFor(() => {
    assert.equal(sent.length, 1)
  })
  assert.equal(sent[0], 'queued message body')
  assert.equal(steerCalls, 0, 'in-flight Enter must not accidentally steer existing queue')
  assert.equal(flushCalls, 0, 'in-flight Enter must not accidentally flush existing queue')

  // Repeating again while target.send promise is still pending must stay locked
  act(() => {
    fireEvent.keyDown(textbox, { key: 'Enter', repeat: true, cancelable: true })
    fireEvent.keyDown(textbox, { key: 'Enter', repeat: false, cancelable: true })
    fireEvent.submit(form)
  })
  assert.equal(sent.length, 1, 'duplicate/repeat Enter must not enqueue again')
  assert.equal(steerCalls, 0)
  assert.equal(flushCalls, 0)

  await act(async () => {
    resolveSend?.()
    await Promise.resolve()
  })

  assert.equal(sent.length, 1)
  assert.equal(textbox.textContent?.trim(), '')
})

test('failed queued Enter restores draft so user can retry without losing input', async () => {
  let attempt = 0
  const sent: string[] = []
  const target: ChatComposerTarget = {
    agentId: 'sess-queue-fail',
    pending: true,
    inbox: [],
    send: async (text) => {
      attempt += 1
      if (attempt === 1) throw new Error('network down')
      sent.push(text)
    },
    cancel: async () => undefined,
    flushInbox: async () => false,
    dropInboxItem: async () => true,
    controlGoal: async () => undefined,
    ensureSession: async () => 'sess-queue-fail',
  }

  render(
    <MemoryRouter initialEntries={['/agents/sess-queue-fail']}>
      <EmbeddedChatComposer target={target} />
    </MemoryRouter>,
  )

  const textbox = await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
  await act(async () => {
    setEditorText(textbox, 'retry me')
    await Promise.resolve()
  })

  await act(async () => {
    fireEvent.keyDown(textbox, { key: 'Enter', repeat: false, cancelable: true })
    await Promise.resolve()
    await Promise.resolve()
  })

  await waitFor(() => {
    assert.equal(textbox.textContent?.trim(), 'retry me')
    assert.equal(readDraftMap()['sess-queue-fail'], 'retry me')
  })

  // Retrying succeeds and clears again
  await act(async () => {
    fireEvent.keyDown(textbox, { key: 'Enter', repeat: false, cancelable: true })
    await Promise.resolve()
    await Promise.resolve()
  })

  assert.deepEqual(sent, ['retry me'])
  assert.equal(textbox.textContent?.trim(), '')
  assert.equal(readDraftMap()['sess-queue-fail'], undefined)
})
