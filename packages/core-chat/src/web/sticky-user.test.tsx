/**
 * Cursor 式用户消息贴顶：data-chat-kind=user 的行应 sticky，
 * 且包在 .chat-turn 里，同时只会有一条贴顶。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import { ChatNodeList, groupNodesIntoTurns, userBubbleClips } from './thread.tsx'
import type { ChatNode } from '@biu/web-session-view'
import { resetMarkdownRenderForTests } from './markdown-render.ts'

afterEach(() => {
  cleanup()
  resetMarkdownRenderForTests()
  vi.restoreAllMocks()
})

function sampleNodes(): ChatNode[] {
  return [
    { id: 'u-1', kind: 'user', text: 'first question', ts: Date.parse('2026-08-22T10:30:00') },
    {
      id: 'r-1',
      kind: 'reply',
      parts: [{ id: 'a-1', kind: 'assistant', text: 'first answer **md**' }],
      copyText: 'first answer **md**',
      durationMs: 10,
      stepCount: 2,
      turn: 1,
    },
    { id: 'u-2', kind: 'user', text: 'second question', ts: Date.parse('2026-08-22T11:05:00') },
    {
      id: 'r-2',
      kind: 'reply',
      parts: [{ id: 'a-2', kind: 'assistant', text: 'second answer' }],
      copyText: 'second answer',
      durationMs: 10,
      turn: 2,
    },
  ]
}

describe('sticky user message markers', () => {
  it('puts the newest turn first when newestFirst is set', () => {
    const onInspect = vi.fn()
    const onFork = vi.fn(async () => {})
    render(<ChatNodeList nodes={sampleNodes()} newestFirst onInspect={onInspect} onFork={onFork} />)
    const turns = document.querySelectorAll('[data-testid="chat-turn"]')
    expect(turns[0]?.getAttribute('data-turn-anchor')).toBe('u-2')
    expect(turns[1]?.getAttribute('data-turn-anchor')).toBe('u-1')
    expect(turns[0]?.className).toMatch(/is-live/)
  })

  it('groups one user + following reply into a turn sticky container', () => {
    const turns = groupNodesIntoTurns(sampleNodes())
    expect(turns).toHaveLength(2)
    expect(turns[0]?.map((n) => n.id)).toEqual(['u-1', 'r-1'])
    expect(turns[1]?.map((n) => n.id)).toEqual(['u-2', 'r-2'])
  })

  it('marks user rows with data-chat-kind=user for CSS sticky', () => {
    const onInspect = vi.fn()
    const onFork = vi.fn(async () => {})
    render(<ChatNodeList nodes={sampleNodes()} onInspect={onInspect} onFork={onFork} />)

    const turns = document.querySelectorAll('[data-testid="chat-turn"]')
    const userRows = document.querySelectorAll('[data-chat-kind="user"]')
    const replyRows = document.querySelectorAll('[data-chat-kind="reply"]')
    expect(turns).toHaveLength(2)
    expect(userRows).toHaveLength(2)
    expect(replyRows).toHaveLength(2)
    expect(turns[0]?.querySelectorAll('[data-chat-kind="user"]')).toHaveLength(1)
    expect(turns[1]?.querySelectorAll('[data-chat-kind="user"]')).toHaveLength(1)
    expect(userRows[0]?.getAttribute('data-node-id')).toBe('u-1')
    expect(userRows[1]?.getAttribute('data-node-id')).toBe('u-2')
    expect(userRows[0]?.className).toMatch(/sticky top-0 z-1 bg-transparent/)
    expect(userRows[1]?.className).toMatch(/sticky top-0 z-1 bg-transparent/)
    expect(turns[1]?.className).toMatch(/is-live/)
    expect(userRows[0]?.className).not.toMatch(/bg-\(--biu-color-bg\)/)
    const liveBar = document.querySelector('.is-live [data-testid="user-turn-bar"]')
    expect(liveBar?.className).toMatch(/bg-\(--biu-color-bg-subtle\)/)
    expect(liveBar?.className).not.toMatch(/(?<!min-)h-\[30px\]/)
    expect(userRows[0]?.getAttribute('data-biu-kind')).toBeNull()
    expect(userRows[0]?.querySelectorAll('[data-biu-kind="message"]')).toHaveLength(1)
    expect(userRows[0]?.querySelector('.chat-user-card')?.getAttribute('data-biu-kind')).toBe('message')
    expect(userRows[0]?.querySelector('.chat-user-card')?.getAttribute('data-biu-id')).toBe('u-1')
    expect(document.querySelector('[data-testid="user-bubble"]')?.getAttribute('data-biu-kind')).toBeNull()
    expect(replyRows[0]?.getAttribute('data-biu-kind')).toBeNull()
    expect(replyRows[0]?.querySelectorAll('[data-biu-kind="reply"]')).toHaveLength(1)
    expect(replyRows[0]?.querySelector('.chat-reply-block')?.getAttribute('data-biu-kind')).toBe('reply')
  })

  it('keeps user sticky markers after re-render (scroll-back safe)', () => {
    const nodes = sampleNodes()
    const onInspect = vi.fn()
    const onFork = vi.fn(async () => {})
    const { rerender } = render(<ChatNodeList nodes={nodes} onInspect={onInspect} onFork={onFork} />)
    rerender(<ChatNodeList nodes={nodes} onInspect={onInspect} onFork={onFork} />)
    expect(document.querySelectorAll('[data-chat-kind="user"]')).toHaveLength(2)
    expect(document.querySelectorAll('[data-testid="chat-turn"]')).toHaveLength(2)
    expect(document.querySelector('[data-node-id="u-2"]')?.getAttribute('data-chat-kind')).toBe('user')
  })

  it('puts sender avatar left of sent time on the turn bar', () => {
    const onInspect = vi.fn()
    const onFork = vi.fn(async () => {})
    render(<ChatNodeList nodes={sampleNodes()} onInspect={onInspect} onFork={onFork} />)

    const bar = document.querySelector('[data-node-id="u-1"] [data-testid="user-turn-bar"]')
    const end = bar?.querySelector('[data-testid="user-turn-bar-end"]')
    const kids = end ? Array.from(end.children) : []
    const senderIdx = kids.findIndex((el) => el.getAttribute('data-testid') === 'user-sender-human')
    const timeIdx = kids.findIndex((el) => el.getAttribute('data-testid') === 'user-sent-at')
    expect(senderIdx).toBeGreaterThanOrEqual(0)
    expect(timeIdx).toBeGreaterThan(senderIdx)
    const statusIdx = kids.findIndex((el) => el.getAttribute('data-testid') === 'user-turn-end-status')
    expect(statusIdx).toBeGreaterThan(timeIdx)
    expect(end?.querySelector('[data-testid="user-turn-end-status"]')?.className).toMatch(/is-ok/)
    expect(document.querySelector('.chat-reply-actions-row .chat-reply-end-status')).toBeNull()
    expect(document.querySelector('[data-testid="user-bubble"] [data-testid="user-sender-human"]')).toBeNull()
  })

  it('treats ACP end_turn and done as completed (is-ok), cancelled/aborted as neutral (is-cancelled), and real errors as failed (is-fail)', () => {
    const onInspect = vi.fn()
    const onFork = vi.fn(async () => {})
    const nodes: ChatNode[] = [
      { id: 'u-acp-1', kind: 'user', text: 'hi 1', ts: 1 },
      { id: 'r-acp-1', kind: 'reply', parts: [{ id: 'a-1', kind: 'assistant', text: 'ok 1' }], copyText: 'ok 1', finished: true, endReason: 'end_turn' },
      { id: 'u-acp-2', kind: 'user', text: 'hi 2', ts: 2 },
      { id: 'r-acp-2', kind: 'reply', parts: [{ id: 'a-2', kind: 'assistant', text: 'ok 2' }], copyText: 'ok 2', finished: true, endReason: 'done' },
      { id: 'u-acp-3', kind: 'user', text: 'hi 3', ts: 3 },
      { id: 'r-acp-3', kind: 'reply', parts: [{ id: 'a-3', kind: 'assistant', text: 'cancel' }], copyText: 'cancel', finished: true, endReason: 'cancelled' },
      { id: 'u-acp-4', kind: 'user', text: 'hi 4', ts: 4 },
      { id: 'r-acp-4', kind: 'reply', parts: [{ id: 'a-4', kind: 'assistant', text: 'err' }], copyText: 'err', finished: true, endReason: 'timeout' },
    ]
    render(<ChatNodeList nodes={nodes} onInspect={onInspect} onFork={onFork} />)

    expect(document.querySelector('[data-node-id="u-acp-1"] [data-testid="user-turn-end-status"]')?.className).toMatch(/is-ok/)
    expect(document.querySelector('[data-node-id="u-acp-2"] [data-testid="user-turn-end-status"]')?.className).toMatch(/is-ok/)
    const cancelledEl = document.querySelector('[data-node-id="u-acp-3"] [data-testid="user-turn-end-status"]')
    expect(cancelledEl?.className).toMatch(/is-cancelled/)
    expect(cancelledEl?.className).not.toMatch(/is-fail/)
    expect(document.querySelector('[data-node-id="u-acp-4"] [data-testid="user-turn-end-status"]')?.className).toMatch(/is-fail/)
  })

  it('shows live usage while the reply is still streaming', () => {
    const onInspect = vi.fn()
    const onFork = vi.fn(async () => {})
    render(
      <ChatNodeList
        nodes={[
          { id: 'u-live', kind: 'user', text: 'go', ts: Date.parse('2026-08-22T10:30:00') },
          {
            id: 'r-live',
            kind: 'reply',
            parts: [
              { id: 'a-live', kind: 'assistant', text: 'thinking' },
              { id: 't-live', kind: 'tool', callId: 'c1', name: 'bash', arguments: '{}' },
            ],
            copyText: 'thinking',
            streaming: true,
            finished: false,
            turn: 1,
            stepCount: 1,
            usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
          },
        ]}
        onInspect={onInspect}
        onFork={onFork}
      />,
    )
    const user = document.querySelector('[data-node-id="u-live"]')
    expect(user?.querySelector('[data-testid="user-turn-bar"]')).toBeTruthy()
    expect(user?.querySelector('[data-testid="user-tool-count"]')?.textContent).toBe('1')
    expect(user?.querySelector('.chat-reply-meta')?.textContent).toMatch(/12/)
    expect(user?.querySelector('[data-testid="user-turn-running-status"]')?.className).toMatch(/is-running/)
    expect(user?.querySelector('[data-testid="user-turn-end-status"]')).toBeNull()
    expect(user?.querySelector('[data-testid="details-toggle"]')).toBeNull()
  })

  it('puts stats under user message; copy/fork stay on reply', () => {
    const onInspect = vi.fn()
    const onFork = vi.fn(async () => {})
    render(<ChatNodeList nodes={sampleNodes()} onInspect={onInspect} onFork={onFork} />)

    const user1 = document.querySelector('[data-node-id="u-1"]')
    const reply1 = document.querySelector('[data-node-id="r-1"]')
    expect(user1?.querySelector('[data-testid="user-turn-bar"]')).toBeTruthy()
    expect(user1?.querySelector('[data-testid="user-tool-count"]')?.textContent).toBe('0')
    expect(user1?.querySelector('[data-testid="user-sent-at"]')?.textContent).toMatch(/\d{1,2}:\d{2}/)
    expect(user1?.querySelector('[aria-label="回合操作"]')).toBeNull()
    expect(user1?.querySelector('[data-testid="user-turn-end-status"]')).toBeTruthy()
    expect(reply1?.querySelector('[aria-label="回合操作"]')).toBeTruthy()
    expect(reply1?.querySelector('[data-testid="user-turn-end-status"]')).toBeNull()
    expect(document.querySelectorAll('.chat-reply-bar')).toHaveLength(0)
  })

  it('passes the clicked reply lastSeq to onFork so earlier turns exclude later turns', async () => {
    const onInspect = vi.fn()
    const onFork = vi.fn(async (_upToSeq?: number) => {})
    const nodes: ChatNode[] = [
      { id: 'u-1', kind: 'user', text: '第一条', ts: 1 },
      { id: 'r-1', kind: 'reply', parts: [{ id: 'a-1', kind: 'assistant', text: '回复一' }], copyText: '回复一', lastSeq: 4, finished: true },
      { id: 'u-2', kind: 'user', text: '第二条', ts: 2 },
      { id: 'r-2', kind: 'reply', parts: [{ id: 'a-2', kind: 'assistant', text: '回复二' }], copyText: '回复二', lastSeq: 8, finished: true },
    ]
    render(<ChatNodeList nodes={nodes} onInspect={onInspect} onFork={onFork} />)

    const reply1 = document.querySelector('[data-node-id="r-1"]')
    const forkBtn1 = reply1?.querySelector('button[aria-label="Fork 代理"]') as HTMLButtonElement | null
    expect(forkBtn1).toBeTruthy()
    forkBtn1?.click()
    await waitFor(() => {
      expect(onFork).toHaveBeenCalledWith(4)
    })
  })

  it('renders pick handles as chips in the user bubble', async () => {
    const onInspect = vi.fn()
    const onFork = vi.fn(async () => {})
    render(
      <ChatNodeList
        nodes={[
          {
            id: 'u-pick',
            kind: 'user',
            text: '<pick kind="task" id="t1" action="open" route="/tasks" label="写需求" />\n处理这个',
            ts: 1,
          },
        ]}
        onInspect={onInspect}
        onFork={onFork}
      />,
    )
    await waitFor(() => {
      expect(document.querySelectorAll('[data-testid="user-pick-chip"]')).toHaveLength(1)
    })
    const chips = document.querySelectorAll('[data-testid="user-pick-chip"]')
    expect(chips[0]?.querySelector('[data-pick-kind="task"]')).toBeTruthy()
    expect(chips[0]?.textContent).toContain('写需求 · open')
    const bubble = document.querySelector('[data-testid="user-bubble"]')
    const html = bubble?.innerHTML ?? ''
    expect(html.indexOf('user-pick-chip')).toBeGreaterThanOrEqual(0)
    expect(html.indexOf('user-pick-chip')).toBeLessThan(html.indexOf('处理这个'))
    expect(bubble?.textContent).toContain('处理这个')
  })

  it('hides the expand toggle until the bubble actually clips', () => {
    expect(userBubbleClips({ scrollHeight: 80, clientHeight: 80 })).toBe(false)
    expect(userBubbleClips({ scrollHeight: 81, clientHeight: 80 })).toBe(false)
    expect(userBubbleClips({ scrollHeight: 82, clientHeight: 80 })).toBe(true)

    const onInspect = vi.fn()
    const onFork = vi.fn(async () => {})
    render(
      <ChatNodeList
        nodes={[{ id: 'u-short', kind: 'user', text: 'short ask that still fits', ts: 1 }]}
        onInspect={onInspect}
        onFork={onFork}
      />,
    )
    expect(document.querySelector('[data-testid="user-expand-toggle"]')).toBeNull()
    const bubble = document.querySelector('[data-testid="user-bubble"]') as HTMLElement | null
    expect(bubble?.style.maxHeight).toBe('80px')
  })

  it('shows the expand toggle when the clamped bubble overflows', async () => {
    const proto = HTMLElement.prototype
    const clientDesc = Object.getOwnPropertyDescriptor(proto, 'clientHeight')
    const scrollDesc = Object.getOwnPropertyDescriptor(proto, 'scrollHeight')
    Object.defineProperty(proto, 'clientHeight', {
      configurable: true,
      get() {
        return (this as HTMLElement).getAttribute?.('data-testid') === 'user-bubble' ? 80 : 0
      },
    })
    Object.defineProperty(proto, 'scrollHeight', {
      configurable: true,
      get() {
        return (this as HTMLElement).getAttribute?.('data-testid') === 'user-bubble' ? 160 : 0
      },
    })
    try {
    const onInspect = vi.fn()
    const onFork = vi.fn(async () => {})
    render(
      <ChatNodeList
        nodes={[{ id: 'u-long', kind: 'user', text: 'long user request\n'.repeat(20), ts: 1 }]}
        onInspect={onInspect}
        onFork={onFork}
      />,
    )
    await waitFor(() => {
      expect(document.querySelector('[data-testid="user-expand-toggle"]')).toBeTruthy()
    })
    } finally {
      if (clientDesc) Object.defineProperty(proto, 'clientHeight', clientDesc)
      else delete (proto as { clientHeight?: unknown }).clientHeight
      if (scrollDesc) Object.defineProperty(proto, 'scrollHeight', scrollDesc)
      else delete (proto as { scrollHeight?: unknown }).scrollHeight
    }
  })

  it('positions virtualized rows with top offset instead of transform so sticky user cards stay at top', () => {
    const scroller = document.createElement('div')
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 })
    const scrollRef = { current: scroller }
    const onInspect = vi.fn()
    const onFork = vi.fn(async () => {})
    const nodes: ChatNode[] = []
    for (let i = 1; i <= 18; i += 1) {
      nodes.push(
        { id: `u-${i}`, kind: 'user', text: `question ${i}`, ts: i * 1000 },
        {
          id: `r-${i}`,
          kind: 'reply',
          parts: [{ id: `a-${i}`, kind: 'assistant', text: `answer ${i}` }],
          copyText: `answer ${i}`,
          durationMs: 10,
          stepCount: 1,
          turn: i,
        },
      )
    }
    render(
      <ChatNodeList
        nodes={nodes}
        virtualize
        scrollRef={scrollRef}
        onInspect={onInspect}
        onFork={onFork}
      />,
    )
    const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="chat-virtual-list"] > [data-index]'))
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row.style.transform).toBe('')
      expect(row.style.top).toMatch(/^\d+px$/)
    }
  })
})
