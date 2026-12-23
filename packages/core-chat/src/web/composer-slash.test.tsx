/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { EmbeddedChatComposer, type ChatComposerTarget } from './composer.tsx'
import { ComposerSlashMenu } from './composer-slash-menu.tsx'
import { resetChatConfigGet } from './chat-config.ts'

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
})

afterEach(() => {
  cleanup()
  resetChatConfigGet()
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
    agentId: 'sess-slash',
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

test('EmbeddedChatComposer /clear and /compact insert slash commands as text rather than extraTools chips', async () => {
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
              { name: 'clear', description: '清空当前上下文' },
              { name: 'compact', description: '压缩当前上下文' },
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
    agentId: 'sess-clear-slash',
    pending: false,
    inbox: [],
    send: async (text, _kind, extraTools) => {
      sent.push({ text, extraTools })
    },
    cancel: async () => undefined,
    flushInbox: async () => undefined,
    dropInboxItem: async () => true,
    controlGoal: async () => undefined,
    ensureSession: async () => 'sess-clear-slash',
  }

  render(
    <MemoryRouter initialEntries={['/agents/sess-clear-slash']}>
      <EmbeddedChatComposer target={target} />
    </MemoryRouter>,
  )

  const textbox = await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
  fireEvent.click(screen.getByRole('button', { name: '添加工具' }))
  const listbox = await waitFor(() => screen.getByRole('listbox', { name: '工具列表' }))
  await waitFor(() => {
    assert.equal(listbox.querySelectorAll('[role="option"]').length, 2)
  })

  // Enter picks /clear -> inserts "/clear" into editor without creating an extraTool chip
  fireEvent.keyDown(textbox, { key: 'Enter' })
  await waitFor(() => {
    assert.equal(screen.queryByRole('listbox', { name: '工具列表' }), null)
    assert.equal(screen.queryByRole('button', { name: /\/clear/ }), null)
  })

  // Pressing Enter submits "/clear" with empty extraTools
  fireEvent.keyDown(textbox, { key: 'Enter' })
  await waitFor(() => {
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.text, '/clear')
    assert.deepEqual(sent[0]?.extraTools, [])
  })
})

function withViewport<T>(width: number, height: number, run: () => Promise<T>): Promise<T> {
  const prevWidth = window.innerWidth
  const prevHeight = window.innerHeight
  const prevClientWidth = Object.getOwnPropertyDescriptor(document.documentElement, 'clientWidth')
  const prevClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'clientHeight')
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: width })
  Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: height })
  return run().finally(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: prevHeight })
    if (prevClientWidth) Object.defineProperty(document.documentElement, 'clientWidth', prevClientWidth)
    else delete (document.documentElement as unknown as Record<string, unknown>).clientWidth
    if (prevClientHeight) Object.defineProperty(document.documentElement, 'clientHeight', prevClientHeight)
    else delete (document.documentElement as unknown as Record<string, unknown>).clientHeight
  })
}

function mockRect(el: Element, rect: { top: number; left: number; width: number; height: number }) {
  const domRect = {
    x: rect.left,
    y: rect.top,
    top: rect.top,
    left: rect.left,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height,
    toJSON: () => ({}),
  }
  Object.defineProperty(el, 'getBoundingClientRect', { configurable: true, value: () => domRect })
  Object.defineProperty(el, 'offsetWidth', { configurable: true, value: rect.width })
  Object.defineProperty(el, 'offsetHeight', { configurable: true, value: rect.height })
}

test('ComposerSlashMenu portals to body, opens above at bottom composer, and flips below with maxHeight clamp at top', async () => {
  const catalog = Array.from({ length: 12 }, (_, idx) => ({
    name: `tool-${idx}`,
    description: `工具 ${idx}`,
  }))

  await withViewport(1200, 700, async () => {
    const anchor = document.createElement('form')
    document.body.appendChild(anchor)
    mockRect(anchor, { top: 620, left: 40, width: 480, height: 48 })
    const anchorRef = { current: anchor }

    const rendered = render(
      <ComposerSlashMenu
        slash={{ open: true, query: '' }}
        filtered={catalog}
        activeIndex={0}
        keyboardNavSeq={0}
        anchorRef={anchorRef}
        onHoverIndex={() => {}}
        onPickTool={() => {}}
      />,
    )

    try {
      const listbox = await waitFor(() => screen.getByRole('listbox', { name: '工具列表' }))
      assert.equal(listbox.parentElement, document.body)
      assert.equal(listbox.style.position, 'fixed')
      mockRect(listbox, { top: 0, left: 0, width: 480, height: 260 })
      window.dispatchEvent(new Event('resize'))
      await waitFor(() => {
        assert.equal(listbox.getAttribute('data-placement'), 'top-start')
        const top = Number.parseFloat(listbox.style.top)
        assert.ok(top < 620, `expected menu above anchor (top=${top})`)
      })
    } finally {
      rendered.unmount()
      anchor.remove()
    }
  })

  await withViewport(1200, 260, async () => {
    const anchor = document.createElement('form')
    document.body.appendChild(anchor)
    mockRect(anchor, { top: 16, left: 40, width: 480, height: 44 })
    const anchorRef = { current: anchor }

    const rendered = render(
      <ComposerSlashMenu
        slash={{ open: true, query: '' }}
        filtered={catalog}
        activeIndex={0}
        keyboardNavSeq={0}
        anchorRef={anchorRef}
        onHoverIndex={() => {}}
        onPickTool={() => {}}
      />,
    )

    try {
      const listbox = await waitFor(() => screen.getByRole('listbox', { name: '工具列表' }))
      mockRect(listbox, { top: 0, left: 0, width: 480, height: 260 })
      window.dispatchEvent(new Event('resize'))
      await waitFor(() => {
        assert.equal(listbox.getAttribute('data-placement'), 'bottom-start')
        const top = Number.parseFloat(listbox.style.top)
        const maxHeight = Number.parseFloat(listbox.style.maxHeight)
        assert.ok(top >= 60, `expected menu below anchor (top=${top})`)
        assert.ok(top + maxHeight <= 260 - 8, `expected menu clamped within viewport (top=${top}, maxHeight=${maxHeight})`)
      })
    } finally {
      rendered.unmount()
      anchor.remove()
    }
  })
})
