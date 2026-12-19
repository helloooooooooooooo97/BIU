import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { BugAntIcon, MapIcon } from '@heroicons/react/16/solid'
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

describe('WaitingModelIndicator', () => {
  it('renders while waiting for Step 0 first token, ticks elapsed seconds, and hides on first token', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    const startTs = Date.now()

    const waitingNodes: ChatNode[] = [
      { id: 'u-1', kind: 'user', text: 'hi' },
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

    const { rerender } = render(<ChatNodeList nodes={waitingNodes} onInspect={() => {}} onFork={async () => {}} />)

    const indicator = screen.getByTestId('chat-waiting-model')
    expect(indicator.textContent).toContain('等待模型响应')

    act(() => {
      vi.advanceTimersByTime(3000)
    })
    expect(screen.getByTestId('chat-waiting-model').textContent).toBe('等待模型响应（3s）')

    // First streaming chunk arrives for Step 0 -> indicator hides
    const streamingTextNodes: ChatNode[] = [
      waitingNodes[0]!,
      {
        ...(waitingNodes[1] as Extract<ChatNode, { kind: 'reply' }>),
        parts: [{ id: 'a-1', kind: 'assistant', text: 'Hel', streaming: true, step: 0 }],
      },
    ]
    rerender(<ChatNodeList nodes={streamingTextNodes} onInspect={() => {}} onFork={async () => {}} />)
    expect(screen.queryByTestId('chat-waiting-model')).toBeNull()
  })

  it('renders while waiting for Step 1 first token after Step 0 tool finishes, and hides once Step 1 part arrives', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:10.000Z'))
    const step1StartTs = Date.now()

    const step0Tool = {
      id: 't-1',
      kind: 'tool' as const,
      callId: 'c1',
      name: 'bash',
      arguments: '{}',
      step: 0,
      result: { ok: true, detail: 'ok' },
    }

    const waitingStep1: ChatNode[] = [
      { id: 'u-1', kind: 'user', text: 'run' },
      {
        id: 'r-1',
        kind: 'reply',
        parts: [step0Tool],
        copyText: '',
        turn: 1,
        startTs: step1StartTs - 5000,
        activeStep: 1,
        activeStepStartTs: step1StartTs,
        streaming: true,
        finished: false,
        steps: [
          { step: 0, inputTokens: 10, outputTokens: 5, toolCount: 1, messageChars: 0 },
          { step: 1, inputTokens: 0, outputTokens: 0, toolCount: 0, messageChars: 0 },
        ],
      },
    ]

    const { rerender } = render(<ChatNodeList nodes={waitingStep1} onInspect={() => {}} onFork={async () => {}} />)

    // Uses activeStepStartTs (0s elapsed), not turn startTs (5s ago)
    expect(screen.getByTestId('chat-waiting-model').textContent).toBe('等待模型响应…')

    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(screen.getByTestId('chat-waiting-model').textContent).toBe('等待模型响应（2s）')

    // Think part arrives in Step 1 -> hides indicator
    const step1Think: ChatNode[] = [
      waitingStep1[0]!,
      {
        ...(waitingStep1[1] as Extract<ChatNode, { kind: 'reply' }>),
        parts: [step0Tool, { id: 'think-2', kind: 'think', text: 'considering', streaming: true, step: 1 }],
      },
    ]
    rerender(<ChatNodeList nodes={step1Think} onInspect={() => {}} onFork={async () => {}} />)
    expect(screen.queryByTestId('chat-waiting-model')).toBeNull()

    // Tool call in Step 1 also hides indicator
    const step1Tool: ChatNode[] = [
      waitingStep1[0]!,
      {
        ...(waitingStep1[1] as Extract<ChatNode, { kind: 'reply' }>),
        parts: [
          step0Tool,
          { id: 't-2', kind: 'tool', callId: 'c2', name: 'read_file', arguments: '{}', streaming: true, step: 1 },
        ],
      },
    ]
    rerender(<ChatNodeList nodes={step1Tool} onInspect={() => {}} onFork={async () => {}} />)
    expect(screen.queryByTestId('chat-waiting-model')).toBeNull()
  })

  it('hides immediately as soon as streaming assistant or reasoning text starts even without part.step', () => {
    const nodes: ChatNode[] = [
      { id: 'u-1', kind: 'user', text: 'hi' },
      {
        id: 'r-1',
        kind: 'reply',
        parts: [{ id: 'a-live', kind: 'assistant', text: '时维九月', streaming: true }],
        copyText: '时维九月',
        turn: 1,
        activeStep: 0,
        activeStepStartTs: Date.now() - 5000,
        streaming: true,
        finished: false,
      },
    ]
    const { rerender } = render(<ChatNodeList nodes={nodes} onInspect={() => {}} onFork={async () => {}} />)
    expect(screen.queryByTestId('chat-waiting-model')).toBeNull()

    rerender(
      <ChatNodeList
        nodes={[
          nodes[0]!,
          {
            ...(nodes[1] as Extract<ChatNode, { kind: 'reply' }>),
            parts: [{ id: 'think-live', kind: 'think', text: '分析中', streaming: true }],
          },
        ]}
        onInspect={() => {}}
        onFork={async () => {}}
      />,
    )
    expect(screen.queryByTestId('chat-waiting-model')).toBeNull()
  })

  it('does not render when reply is not streaming', () => {
    const nodes: ChatNode[] = [
      { id: 'u-1', kind: 'user', text: 'hi' },
      {
        id: 'r-1',
        kind: 'reply',
        parts: [],
        copyText: '',
        turn: 1,
        streaming: false,
        finished: true,
      },
    ]
    render(<ChatNodeList nodes={nodes} onInspect={() => {}} onFork={async () => {}} />)
    expect(screen.queryByTestId('chat-waiting-model')).toBeNull()
  })
})
