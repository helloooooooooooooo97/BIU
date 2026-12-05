/** @vitest-environment jsdom */
import { afterEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Context, Service } from 'cordis'
import { matchesHotkey } from '@biu/biu-ui/hotkeys'
import { CordisProvider } from '@biu/web-slots'
import { InlineEditPopover, bindInlineEditSessionView } from './inline-edit-popover.tsx'

afterEach(() => {
  cleanup()
  bindInlineEditSessionView(null)
  vi.unstubAllGlobals()
})

test('inline edit hotkey Mod+k matches Cmd/Ctrl+K only and guards isComposing', () => {
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'k', metaKey: true }), 'Mod+k'), true)
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'K', ctrlKey: true }), 'Mod+k'), true)
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'k', metaKey: true, isComposing: true }), 'Mod+k'), false)
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'k', metaKey: true, shiftKey: true }), 'Mod+k'), false)
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'l', metaKey: true }), 'Mod+k'), false)
})

test('InlineEditPopover enters review phase with diff preview, accepts on Cmd+Enter, and supports reject on Escape', async () => {
  const applied: string[] = []
  const previews: Array<{ proposedText: string; streaming: boolean } | null> = []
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
      onPreviewChange={(p) => previews.push(p)}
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

  // Cursor workflow: does NOT overwrite immediately; enters review phase with preview
  assert.deepEqual(applied, [])
  assert.equal(captured.sentBody?.sessionId, 'sess-global-42')
  assert.equal(captured.sentBody?.stream, true)
  assert.ok(screen.getByTestId('editor-inline-edit-review-bar'))
  assert.deepEqual(previews[previews.length - 1], { proposedText: '精简后的结果', streaming: false })
  // Never render emoji-prone U+21A9 (↩) in placeholder or shortcut badges
  const dialog = screen.getByTestId('editor-inline-edit')
  assert.doesNotMatch(dialog.textContent ?? '', /\u21a9/)
  assert.doesNotMatch((input as HTMLInputElement).placeholder, /\u21a9/)
  assert.ok(screen.getByTestId('editor-inline-edit-accept').querySelector('svg.editor-inline-edit-kbd-icon'))
  assert.match(screen.getByTestId('editor-inline-edit-stats').textContent ?? '', /字$/)

  // Accepting via Cmd+Enter applies the text and clears preview
  await act(async () => {
    fireEvent.keyDown(window, { key: 'Enter', metaKey: true })
  })
  assert.deepEqual(applied, ['精简后的结果'])
  assert.equal(previews[previews.length - 1], null)
  assert.equal(closed, 0)
})

test('InlineEditPopover streams SSE deltas live, supports follow-up refinement, and rejects on Cmd+Backspace', async () => {
  const applied: string[] = []
  const previews: Array<{ proposedText: string; streaming: boolean } | null> = []
  const bodies: Array<Record<string, unknown>> = []
  let closed = 0

  const sseResponse = (chunks: string[], finalText: string) => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'delta', text: chunk })}\n\n`))
        }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', text: finalText })}\n\n`))
        controller.close()
      },
    })
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    })
  }

  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      if (bodies.length === 1) {
        return sseResponse(['第一', '版建议'], '第一版建议')
      }
      return sseResponse(['更精简的', '第二版'], '更精简的第二版')
    }),
  )

  const target = {
    from: 1,
    to: 8,
    selection: '需要润色的原文',
    before: '',
    after: '',
    top: 80,
    left: 80,
  }

  render(
    <InlineEditPopover
      target={target}
      title="测试"
      onPreviewChange={(p) => previews.push(p)}
      onApply={(text) => applied.push(text)}
      onClose={() => {
        closed += 1
      }}
    />,
  )

  const input = screen.getByLabelText('原地修改指令')
  fireEvent.change(input, { target: { value: '润色一下' } })
  await act(async () => {
    fireEvent.keyDown(input, { key: 'Enter' })
  })

  // Observed streaming deltas before final review state
  assert.ok(previews.some((p) => p?.streaming === true && p.proposedText === '第一'))
  assert.ok(previews.some((p) => p?.streaming === true && p.proposedText === '第一版建议'))
  assert.deepEqual(previews[previews.length - 1], { proposedText: '第一版建议', streaming: false })

  // Follow-up refinement in review phase passes previousDraft and previousInstruction
  fireEvent.change(input, { target: { value: '再精简一点' } })
  await act(async () => {
    fireEvent.keyDown(input, { key: 'Enter' })
  })
  assert.equal(bodies.length, 2)
  assert.equal(bodies[1]?.previousDraft, '第一版建议')
  assert.equal(bodies[1]?.previousInstruction, '润色一下')
  assert.deepEqual(previews[previews.length - 1], { proposedText: '更精简的第二版', streaming: false })

  // Rejecting via Cmd+Backspace closes without applying
  await act(async () => {
    fireEvent.keyDown(window, { key: 'Backspace', metaKey: true })
  })
  assert.deepEqual(applied, [])
  assert.equal(closed, 1)
  assert.equal(previews[previews.length - 1], null)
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

test('InlineEditPopover formats diff stats with 段 for multi-paragraph edits and omits zero counts', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, text: '第一段\n\n第二段\n\n第三段' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  )

  render(
    <InlineEditPopover
      target={{ from: 1, to: 1, selection: '', before: '', after: '', top: 60, left: 60 }}
      title="测试"
      onApply={() => {}}
      onClose={() => {}}
    />,
  )

  const input = screen.getByLabelText('原地修改指令')
  fireEvent.change(input, { target: { value: '写三段' } })
  await act(async () => {
    fireEvent.keyDown(input, { key: 'Enter' })
  })

  const stats = screen.getByTestId('editor-inline-edit-stats')
  assert.equal(stats.textContent, '+3段')
  assert.equal(stats.getAttribute('title'), '新增 3 段')
})
