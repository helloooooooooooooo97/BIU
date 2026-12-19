import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { BugAntIcon, MapIcon } from '@heroicons/react/24/outline'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ChatNodeList, splitReplyForDisplay } from './thread.tsx'
import type { ChatNode } from '@biu/web-session-view'
import { resetMarkdownRenderForTests } from './markdown-render.ts'

afterEach(() => {
  cleanup()
  resetMarkdownRenderForTests()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function loopReply(): Extract<ChatNode, { kind: 'reply' }> {
  return {
    id: 'r-1',
    kind: 'reply',
    copyText: 'final answer here',
    durationMs: 1200,
    stepCount: 2,
    turn: 1,
    steps: [
      { step: 0, inputTokens: 10, outputTokens: 20, toolCount: 1, messageChars: 14 },
      { step: 1, inputTokens: 30, outputTokens: 40, toolCount: 0, messageChars: 17 },
    ],
    parts: [
      { id: 'a-draft', kind: 'assistant', text: 'thinking draft', step: 0 },
      {
        id: 't-1',
        kind: 'tool',
        name: 'read_file',
        callId: 'c1',
        arguments: '{}',
        step: 0,
        result: { ok: true, detail: 'ok' },
      },
      { id: 'a-final', kind: 'assistant', text: 'final answer here', step: 1 },
    ],
  }
}

describe('splitReplyForDisplay', () => {
  it('treats last assistant text as final Message; earlier parts as details', () => {
    const split = splitReplyForDisplay(loopReply())
    expect(split.hasDetails).toBe(true)
    expect(split.finalParts).toHaveLength(1)
    expect(split.finalParts[0]).toMatchObject({ id: 'a-final', kind: 'assistant' })
    expect(split.detailParts.map((part) => part.id)).toEqual(['a-draft', 't-1'])
  })

  it('has no details when reply is a single assistant message', () => {
    const split = splitReplyForDisplay({
      id: 'r-solo',
      kind: 'reply',
      copyText: 'only',
      parts: [{ id: 'a-1', kind: 'assistant', text: 'only' }],
    })
    expect(split.hasDetails).toBe(false)
    expect(split.finalParts).toHaveLength(1)
  })
})

describe('Details collapse UI', () => {
  it('defaults to final message only; Details expands tools/steps', () => {
    const nodes: ChatNode[] = [{ id: 'u-1', kind: 'user', text: 'do the thing' }, loopReply()]
    const onInspect = vi.fn()
    const onFork = vi.fn(async () => {})
    render(<ChatNodeList nodes={nodes} onInspect={onInspect} onFork={onFork} />)

    expect(screen.getByTestId('details-toggle')).toBeTruthy()
    expect(screen.getByText('final answer here')).toBeTruthy()
    // 折叠时不展示最终 step 统计，也不挂载 Details 子树（避免数百条折叠工具/思考节点堆积 DOM）
    expect(screen.queryByRole('group', { name: 'Step 2' })).toBeNull()
    expect(screen.queryByTestId('reply-details')).toBeNull()
    expect(screen.queryByText('thinking draft')).toBeNull()

    fireEvent.click(screen.getByTestId('details-toggle'))
    expect(screen.getByTestId('reply-details')).toHaveProperty('hidden', false)
    expect(screen.getByText('thinking draft')).toBeTruthy()
    expect(screen.getByText('read_file')).toBeTruthy()
    expect(screen.getByLabelText(/成功/)).toBeTruthy()
    expect(screen.getByLabelText('在轨迹中查看')).toBeTruthy()
    expect(screen.queryByText('Debug')).toBeNull()
    expect(screen.getByTestId('user-tool-count').textContent).toBe('1')
    // 展开后最终 Message 所在 step 的统计也要有
    expect(screen.getByRole('group', { name: 'Step 2' })).toBeTruthy()
  })

  it('keeps Details open chrome at sidebar-fg instead of the black active token', () => {
    const nodes: ChatNode[] = [{ id: 'u-1', kind: 'user', text: 'do the thing' }, loopReply()]
    render(<ChatNodeList nodes={nodes} onInspect={() => {}} onFork={async () => {}} />)

    const toggle = screen.getByTestId('details-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const tokens = toggle.className.split(/\s+/)
    expect(tokens).toContain('bg-(--biu-color-bg-hover)')
    expect(tokens).toContain('text-(--biu-color-text-muted)')
    expect(tokens).not.toContain('text-(--biu-color-text)')

    const css =
      readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8') +
      readFileSync(resolve(import.meta.dirname, './chat-thread.css'), 'utf8')
    expect(css).toMatch(/\.chat-reply-details\s*\{[^}]*color:\s*var\(--biu-color-text-muted\)/s)
    expect(css).toMatch(/html:not\(\.dark\) \.chat-reply-details[\s\S]*color:\s*var\(--biu-color-text-muted\)/)
  })

  it('inspect button uses the trajectory map icon and invokes onInspect with callId', () => {
    const nodes: ChatNode[] = [{ id: 'u-1', kind: 'user', text: 'do the thing' }, loopReply()]
    const onInspect = vi.fn()
    render(<ChatNodeList nodes={nodes} onInspect={onInspect} onFork={async () => {}} />)

    fireEvent.click(screen.getByTestId('details-toggle'))
    const inspectBtn = screen.getByLabelText('在轨迹中查看')
    const svg = inspectBtn.querySelector('svg')
    expect(svg).toBeTruthy()
    expect(svg?.getAttribute('aria-hidden')).toBe('true')

    const mapRender = render(<MapIcon className="size-3.5" aria-hidden />)
    const bugRender = render(<BugAntIcon className="size-3.5" aria-hidden />)
    const actualPaths = [...(svg?.querySelectorAll('path') ?? [])].map((p) => p.getAttribute('d'))
    const mapPaths = [...mapRender.container.querySelectorAll('path')].map((p) => p.getAttribute('d'))
    const bugPaths = [...bugRender.container.querySelectorAll('path')].map((p) => p.getAttribute('d'))
    expect(actualPaths.length).toBeGreaterThan(0)
    expect(actualPaths).toEqual(mapPaths)
    expect(actualPaths).not.toEqual(bugPaths)

    fireEvent.click(inspectBtn)
    expect(onInspect).toHaveBeenCalledWith('c1')
  })
})

describe('UserTurnBar running spinner status', () => {
  it('renders spinning status icon in user-turn-bar right slot while waiting/streaming (no text under reply) and transitions to complete icon when done', () => {
    const startTs = Date.parse('2026-01-01T00:00:00.000Z')

    // 1. Optimistic user message right after send (pending=true, before reply arrives)
    const pendingOnlyNodes: ChatNode[] = [{ id: 'u-1', kind: 'user', text: 'hi', ts: startTs }]
    const { rerender } = render(
      <ChatNodeList nodes={pendingOnlyNodes} pending onInspect={() => {}} onFork={async () => {}} />,
    )
    expect(screen.queryByTestId('chat-waiting-model')).toBeNull()
    const runningBeforeReply = screen.getByTestId('user-turn-running-status')
    expect(runningBeforeReply.className).toMatch(/is-running/)
    expect(runningBeforeReply.querySelector('.user-turn-spinner')).toBeTruthy()
    expect(screen.queryByTestId('user-turn-end-status')).toBeNull()

    // 2. Reply started & waiting for first token -> spinner stays in user-turn-bar, no text below reply
    const waitingNodes: ChatNode[] = [
      pendingOnlyNodes[0]!,
      {
        id: 'r-1',
        kind: 'reply',
        parts: [],
        copyText: '',
        turn: 1,
        startTs,
        activeStep: 0,
        activeStepStartTs: startTs,
        streaming: true,
        finished: false,
      },
    ]
    rerender(<ChatNodeList nodes={waitingNodes} pending onInspect={() => {}} onFork={async () => {}} />)
    expect(screen.queryByTestId('chat-waiting-model')).toBeNull()
    expect(screen.getByTestId('user-turn-running-status').className).toMatch(/is-running/)
    expect(screen.queryByTestId('user-turn-end-status')).toBeNull()

    // 3. Streaming assistant text -> spinner stays in user-turn-bar, still no text below reply
    const streamingNodes: ChatNode[] = [
      pendingOnlyNodes[0]!,
      {
        ...(waitingNodes[1] as Extract<ChatNode, { kind: 'reply' }>),
        parts: [{ id: 'a-1', kind: 'assistant', text: '时维九月', streaming: true, step: 0 }],
        copyText: '时维九月',
      },
    ]
    rerender(<ChatNodeList nodes={streamingNodes} pending onInspect={() => {}} onFork={async () => {}} />)
    expect(screen.queryByTestId('chat-waiting-model')).toBeNull()
    expect(screen.getByTestId('user-turn-running-status').className).toMatch(/is-running/)
    expect(screen.queryByTestId('user-turn-end-status')).toBeNull()

    // 4. Turn finished -> spinner is replaced in-place by completed checkmark
    const finishedNodes: ChatNode[] = [
      pendingOnlyNodes[0]!,
      {
        ...(streamingNodes[1] as Extract<ChatNode, { kind: 'reply' }>),
        parts: [{ id: 'a-1', kind: 'assistant', text: '时维九月', streaming: false, step: 0 }],
        streaming: false,
        finished: true,
        endReason: 'complete',
      },
    ]
    rerender(<ChatNodeList nodes={finishedNodes} pending={false} onInspect={() => {}} onFork={async () => {}} />)
    expect(screen.queryByTestId('chat-waiting-model')).toBeNull()
    expect(screen.queryByTestId('user-turn-running-status')).toBeNull()
    expect(screen.getByTestId('user-turn-end-status').className).toMatch(/is-ok/)
  })
})
