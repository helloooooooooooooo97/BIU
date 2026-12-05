/** @vitest-environment jsdom */
import { afterEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Context, Service } from 'cordis'
import { CordisProvider } from '@biu/web-slots'
import { InlineEditPopover, bindInlineEditSessionView, isInlineEditHotkey } from './inline-edit-popover.tsx'

afterEach(() => {
  cleanup()
  bindInlineEditSessionView(null)
  vi.unstubAllGlobals()
})

test('isInlineEditHotkey matches Cmd/Ctrl+K only and guards isComposing', () => {
  assert.equal(isInlineEditHotkey({ key: 'k', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }), true)
  assert.equal(isInlineEditHotkey({ key: 'K', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }), true)
  assert.equal(isInlineEditHotkey({ key: 'k', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, isComposing: true }), false)
  assert.equal(isInlineEditHotkey({ key: 'k', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }), false)
  assert.equal(isInlineEditHotkey({ key: 'l', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }), false)
})

test('InlineEditPopover uses global agent avatar, forwards sessionId, submits on Enter, and closes on Escape', async () => {
  const applied: string[] = []
  let closed = 0
  const captured: { sentBody: Record<string, unknown> | null } = { sentBody: null }

  bindInlineEditSessionView({
    get: (key) =>
      key === 'sessionView'
        ? {
            get: () => ({
              sessionId: 'sess-global-42',
              sessions: [{ id: 'sess-global-42', title: '金叶真', mascot: { shape: 'leaf', color: 'yellow', eye: 15 } }],
            }),
            subscribe: () => () => undefined,
          }
        : undefined,
  })

  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      captured.sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return new Response(JSON.stringify({ ok: true, text: '精简后的结果' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }),
  )

  const target = {
    from: 10,
    to: 20,
    selection: '需要修改的原文',
    before: '前文',
    after: '后文',
    top: 100,
    left: 100,
  }

  render(
    <InlineEditPopover
      target={target}
      title="测试页"
      onApply={(text) => applied.push(text)}
      onClose={() => {
        closed += 1
      }}
    />,
  )

  assert.ok(screen.getByTitle('金叶真'))
  const input = screen.getByLabelText('原地修改指令')
  fireEvent.change(input, { target: { value: '精简一下' } })
  await act(async () => {
    fireEvent.keyDown(input, { key: 'Enter' })
  })
  assert.deepEqual(applied, ['精简后的结果'])
  assert.equal(captured.sentBody?.sessionId, 'sess-global-42')

  fireEvent.keyDown(input, { key: 'Escape' })
  assert.equal(closed, 1)
})

test('InlineEditPopover prefers CordisProvider sessionView service over module global', async () => {
  class FakeSessionView extends Service {
    private readonly title: string
    constructor(ctx: Context, title: string) {
      super(ctx, 'sessionView')
      this.title = title
    }
    get() {
      return {
        sessionId: `sess-${this.title}`,
        sessions: [{ id: `sess-${this.title}`, title: this.title, mascot: { shape: 'leaf', color: 'yellow', eye: 15 } }],
      }
    }
    subscribe() {
      return () => undefined
    }
  }

  const ctxA = new Context()
  const ctxB = new Context()
  const fiberA = ctxA.plugin((c) => {
    new FakeSessionView(c, '上下文A代理')
  })
  const fiberB = ctxB.plugin((c) => {
    new FakeSessionView(c, '上下文B代理')
  })
  await fiberA
  await fiberB

  const target = {
    from: 0,
    to: 4,
    selection: '测试',
    before: '',
    after: '',
    top: 40,
    left: 40,
  }

  render(
    <>
      <CordisProvider ctx={ctxA}>
        <InlineEditPopover target={target} title="A" onApply={() => {}} onClose={() => {}} />
      </CordisProvider>
      <CordisProvider ctx={ctxB}>
        <InlineEditPopover target={target} title="B" onApply={() => {}} onClose={() => {}} />
      </CordisProvider>
    </>,
  )

  assert.ok(screen.getByTitle('上下文A代理'))
  assert.ok(screen.getByTitle('上下文B代理'))

  fiberA.dispose()
  fiberB.dispose()
})
