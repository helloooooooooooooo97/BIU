/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import {
  resetWorkspaceEndpoint,
  setWorkspaceEndpoint,
  updateWorkspaceAssetTicket,
} from '@biu/web-client/workspace-transport'
import type { ChatNode } from '@biu/web-session-view'
import { extractUserBubbleMedia, mayUserBubbleOverflow, NodeViewMemo } from './node-view.tsx'

afterEach(() => {
  cleanup()
  resetWorkspaceEndpoint()
})

const noopInspect = () => undefined
const noopFork = () => undefined

describe('NodeView user image presentation', () => {
  it('renders pasted image thumbs above text without a file chip when server appends file:paste pick', () => {
    const node: ChatNode = {
      id: 'u-1',
      kind: 'user',
      text: '？？？\n<pick>{"kind":"file","id":"file:paste:image-1.png","label":"image-1.png","title":"image-1.png","path":"/tmp/.biu/artifacts/agent-1/image-1.png"}</pick>',
      images: [{ name: 'image-1.png', mime: 'image/png', url: '/api/agents/agent-1/artifacts/image-1.png' }],
      ts: 1000,
    }
    const { container } = render(
      <NodeViewMemo node={node} agentId="agent-1" onInspect={noopInspect} onFork={noopFork} />,
    )

    const thumbs = container.querySelector('[data-testid="composer-image-thumbs"]')
    const bubble = container.querySelector('[data-testid="user-bubble"]')
    expect(thumbs).toBeTruthy()
    expect(bubble).toBeTruthy()
    // Image thumbs appear BEFORE text bubble, matching the composer layout
    expect(Boolean(thumbs!.compareDocumentPosition(bubble!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    expect(thumbs!.querySelector('img')?.getAttribute('src')).toBe('/api/agents/agent-1/artifacts/image-1.png')
    // No blue file chip for pasted image
    expect(container.querySelector('[data-testid="user-pick-chip"]')).toBeNull()
    expect(bubble!.textContent).toBe('？？？')
  })

  it('recovers image thumbs from historical file:paste picks when node.images was not persisted', () => {
    const node: ChatNode = {
      id: 'u-2',
      kind: 'user',
      text: '看看这张图\n<pick>{"kind":"file","id":"file:paste:shot-2.png","label":"shot-2.png","title":"shot-2.png","path":"/Users/a/.biu/artifacts/agent-9/shot-2.png"}</pick>',
      ts: 2000,
    }
    const { container } = render(
      <NodeViewMemo node={node} agentId="agent-9" onInspect={noopInspect} onFork={noopFork} />,
    )

    const thumbs = container.querySelector('[data-testid="composer-image-thumbs"]')
    const bubble = container.querySelector('[data-testid="user-bubble"]')
    expect(thumbs).toBeTruthy()
    expect(thumbs!.querySelector('img')?.getAttribute('src')).toBe('/api/agents/agent-9/artifacts/shot-2.png')
    expect(container.querySelector('[data-testid="user-pick-chip"]')).toBeNull()
    expect(bubble?.textContent).toBe('看看这张图')
  })

  it('renders image-only messages as thumbs without synthetic placeholder text or chip', () => {
    const node: ChatNode = {
      id: 'u-3',
      kind: 'user',
      text: '（图片）\n<pick>{"kind":"file","id":"file:paste:only.png","label":"only.png","title":"only.png","path":"/tmp/.biu/artifacts/agent-3/only.png"}</pick>',
      images: [{ name: 'only.png', mime: 'image/png', url: '/api/agents/agent-3/artifacts/only.png' }],
      ts: 3000,
    }
    const { container } = render(
      <NodeViewMemo node={node} agentId="agent-3" onInspect={noopInspect} onFork={noopFork} />,
    )

    expect(container.querySelector('[data-testid="composer-image-thumbs"] img')?.getAttribute('src')).toBe(
      '/api/agents/agent-3/artifacts/only.png',
    )
    expect(container.querySelector('[data-testid="user-bubble"]')).toBeNull()
    expect(container.querySelector('[data-testid="user-pick-chip"]')).toBeNull()
  })

  it('preserves regular pick chips inline while rendering pasted image thumbs above', () => {
    const text =
      '看 <pick kind="task" id="t1" action="open" route="/tasks" label="写需求" /> 吧\n<pick>{"kind":"file","id":"file:paste:shot.png","label":"shot.png","title":"shot.png","path":"/tmp/.biu/artifacts/a1/shot.png"}</pick>'
    const extracted = extractUserBubbleMedia(
      text,
      [{ name: 'shot.png', mime: 'image/png', url: '/api/agents/a1/artifacts/shot.png' }],
      'a1',
    )
    expect(extracted.displayImages).toHaveLength(1)
    expect(extracted.displayText).toBe('看 <pick kind="task" id="t1" action="open" route="/tasks" label="写需求" /> 吧')
  })

  it('resolves pasted image artifact URLs with active local workspaceId and reactively updates on asset ticket', () => {
    setWorkspaceEndpoint({
      mode: 'local',
      origin: '',
      workspaceId: 'ws_local_97',
    })
    const node: ChatNode = {
      id: 'u-ws',
      kind: 'user',
      text: '发出去的图片\n<pick>{"kind":"file","id":"file:paste:image-3.png","label":"image-3.png","title":"image-3.png","path":".local-data/.biu/artifacts/ag-1/image-3.png"}</pick>',
      images: [{ name: 'image-3.png', mime: 'image/png', url: '/api/agents/ag-1/artifacts/image-3.png' }],
      ts: 4000,
    }
    const { container } = render(
      <NodeViewMemo node={node} agentId="ag-1" onInspect={noopInspect} onFork={noopFork} />,
    )
    expect(container.querySelector('[data-testid="composer-image-thumbs"] img')?.getAttribute('src')).toBe(
      '/api/agents/ag-1/artifacts/image-3.png?workspaceId=ws_local_97',
    )

    const exp = Date.now() + 60_000
    act(() => {
      updateWorkspaceAssetTicket({ uid: 'acc_1', ws: 'ws_local_97', exp, sig: 'sig_97' })
    })
    expect(container.querySelector('[data-testid="composer-image-thumbs"] img')?.getAttribute('src')).toBe(
      `/api/agents/ag-1/artifacts/image-3.png?uid=acc_1&ws=ws_local_97&exp=${exp}&sig=sig_97`,
    )
  })
})

function mockUserBubbleHeights(clientHeight: number, scrollHeight: number) {
  const proto = HTMLElement.prototype
  const clientDesc = Object.getOwnPropertyDescriptor(proto, 'clientHeight')
  const scrollDesc = Object.getOwnPropertyDescriptor(proto, 'scrollHeight')
  Object.defineProperty(proto, 'clientHeight', {
    configurable: true,
    get() {
      return (this as HTMLElement).getAttribute?.('data-testid') === 'user-bubble' ? clientHeight : 0
    },
  })
  Object.defineProperty(proto, 'scrollHeight', {
    configurable: true,
    get() {
      return (this as HTMLElement).getAttribute?.('data-testid') === 'user-bubble' ? scrollHeight : 0
    },
  })
  return () => {
    if (clientDesc) Object.defineProperty(proto, 'clientHeight', clientDesc)
    else delete (proto as { clientHeight?: unknown }).clientHeight
    if (scrollDesc) Object.defineProperty(proto, 'scrollHeight', scrollDesc)
    else delete (proto as { scrollHeight?: unknown }).scrollHeight
  }
}

describe('NodeView user bubble collapse fade', () => {
  it('renders a bottom fade expand button when collapsed and overflowing, then expands and hides it on click', async () => {
    const restore = mockUserBubbleHeights(80, 180)
    const onParentClick = vi.fn()
    try {
      const node: ChatNode = {
        id: 'u-long-fade',
        kind: 'user',
        text: '很长的用户消息\n'.repeat(20),
        ts: 5000,
      }
      const { container } = render(
        <div onClick={onParentClick}>
          <NodeViewMemo node={node} onInspect={noopInspect} onFork={noopFork} />
        </div>,
      )

      const fade = await waitFor(() => {
        const el = container.querySelector<HTMLButtonElement>('[data-testid="user-expand-fade"]')
        expect(el).toBeTruthy()
        return el!
      })
      const cardBody = container.querySelector('.chat-user-card-body')
      const bubble = container.querySelector<HTMLElement>('[data-testid="user-bubble"]')
      const turnBar = container.querySelector('[data-testid="user-turn-bar"]')
      const toggle = container.querySelector<HTMLButtonElement>('[data-testid="user-expand-toggle"]')

      expect(fade.tagName).toBe('BUTTON')
      expect(fade.getAttribute('type')).toBe('button')
      expect(fade.className).toContain('chat-user-card-fade')
      expect(fade.getAttribute('aria-expanded')).toBe('false')
      expect(fade.getAttribute('aria-label')).toBe('展开请求全文')
      expect(cardBody?.contains(fade)).toBe(true)
      expect(bubble?.contains(fade)).toBe(false)
      expect(turnBar?.contains(fade)).toBe(false)
      expect(bubble?.style.maxHeight).toBe('80px')
      expect(toggle?.getAttribute('aria-expanded')).toBe('false')

      fireEvent.click(fade)

      expect(onParentClick).not.toHaveBeenCalled()
      expect(container.querySelector('[data-testid="user-expand-fade"]')).toBeNull()
      expect(container.querySelector('.chat-user-card')?.classList.contains('is-expanded')).toBe(true)
      expect(bubble?.style.maxHeight).toBe('')
      expect(bubble?.className).toContain('overflow-visible')
      expect(toggle?.getAttribute('aria-expanded')).toBe('true')

      // Collapsing via the turn-bar button brings the fade overlay back in sync
      fireEvent.click(toggle!)
      await waitFor(() => {
        expect(container.querySelector('[data-testid="user-expand-fade"]')).toBeTruthy()
      })
      expect(container.querySelector('.chat-user-card')?.classList.contains('is-expanded')).toBe(false)
      expect(bubble?.style.maxHeight).toBe('80px')
      expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    } finally {
      restore()
    }
  })

  it('does not render the fade overlay for short non-overflowing messages', () => {
    const restore = mockUserBubbleHeights(48, 48)
    try {
      const node: ChatNode = {
        id: 'u-short-fade',
        kind: 'user',
        text: '短消息',
        ts: 6000,
      }
      const { container } = render(
        <NodeViewMemo node={node} onInspect={noopInspect} onFork={noopFork} />,
      )
      expect(container.querySelector('[data-testid="user-expand-fade"]')).toBeNull()
      expect(container.querySelector('[data-testid="user-expand-toggle"]')).toBeNull()
    } finally {
      restore()
    }
  })

  it('keeps UserTurnBar details toggle independent from the fade expand interaction', async () => {
    const restore = mockUserBubbleHeights(80, 200)
    const onToggleDetails = vi.fn()
    try {
      const user: ChatNode = {
        id: 'u-with-reply',
        kind: 'user',
        text: '带有回复详情的长消息\n'.repeat(16),
        ts: 7000,
      }
      const reply: Extract<ChatNode, { kind: 'reply' }> = {
        id: 'r-with-details',
        kind: 'reply',
        parts: [
          { id: 't-1', kind: 'tool', callId: 'c-1', name: 'read_file', arguments: '{}', result: { ok: true, detail: 'ok' } },
          { id: 'a-1', kind: 'assistant', text: '完成' },
        ],
        copyText: '完成',
        finished: true,
        turn: 1,
        stepCount: 1,
      }
      const { container } = render(
        <NodeViewMemo
          node={user}
          replyForUser={reply}
          detailsOpen={false}
          onToggleDetails={onToggleDetails}
          onInspect={noopInspect}
          onFork={noopFork}
        />,
      )

      const fade = await waitFor(() => {
        const el = container.querySelector<HTMLButtonElement>('[data-testid="user-expand-fade"]')
        expect(el).toBeTruthy()
        return el!
      })
      const detailsBtn = container.querySelector<HTMLButtonElement>('[data-testid="details-toggle"]')
      expect(detailsBtn).toBeTruthy()

      // Clicking details toggle does not expand user message or hide fade
      fireEvent.click(detailsBtn!)
      expect(onToggleDetails).toHaveBeenCalledTimes(1)
      expect(onToggleDetails).toHaveBeenCalledWith('r-with-details')
      expect(container.querySelector('[data-testid="user-expand-fade"]')).toBeTruthy()
      expect(container.querySelector<HTMLElement>('[data-testid="user-bubble"]')?.style.maxHeight).toBe('80px')

      // Clicking fade expands user message without triggering details toggle
      fireEvent.click(fade)
      expect(onToggleDetails).toHaveBeenCalledTimes(1)
      expect(container.querySelector('[data-testid="user-expand-fade"]')).toBeNull()
      expect(container.querySelector<HTMLElement>('[data-testid="user-bubble"]')?.style.maxHeight).toBe('')
    } finally {
      restore()
    }
  })

  it('styles the fade overlay with theme card background variable and pointer cursor', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../chat-thread.css'), 'utf8')
    expect(css).toMatch(/\.chat-user-card-body\s*\{[^}]*position:\s*relative;/s)
    expect(css).toMatch(/\.chat-user-card-fade\s*\{[^}]*bottom:\s*0;/s)
    expect(css).toMatch(/\.chat-user-card-fade\s*\{[^}]*height:\s*(?:4\d|5[0-6])px;/s)
    expect(css).toMatch(/\.chat-user-card-fade\s*\{[^}]*cursor:\s*pointer;/s)
    expect(css).toMatch(/\.chat-user-card-fade\s*\{[^}]*linear-gradient\(\s*to top,[^;]*var\(--biu-color-bg-subtle\)[^;]*transparent/s)
  })

  it('caps expanded sticky user cards at 2/3 viewport height with internal scrolling and pinned turn bar', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../chat-thread.css'), 'utf8')
    expect(css).toMatch(/\.chat-user-card\s*\{[^}]*display:\s*flex;/s)
    expect(css).toMatch(/\.chat-user-card\s*\{[^}]*flex-direction:\s*column;/s)
    expect(css).toMatch(/\.chat-user-card\s*\{[^}]*max-height:\s*66\.67vh;/s)
    expect(css).toMatch(/\.chat-user-card\s*\{[^}]*max-height:\s*calc\(100dvh\s*\*\s*2\s*\/\s*3\);/s)
    expect(css).toMatch(/\.chat-user-card\s*\{[^}]*overflow:\s*hidden;/s)
    expect(css).toMatch(/\.chat-user-card-body\s*\{[^}]*min-height:\s*0;/s)
    expect(css).toMatch(/\.chat-user-card-body\s*\{[^}]*flex:\s*0 1 auto;/s)
    expect(css).toMatch(/\.chat-user-card-body\s*\{[^}]*overflow-y:\s*auto;/s)
    expect(css).toMatch(/\.chat-user-card-body\s*\{[^}]*overscroll-behavior:\s*contain;/s)
    expect(css).toMatch(/\.chat-user-card-body\s*\{[^}]*scrollbar-width:\s*thin;/s)
    expect(css).toMatch(/\.chat-user-card\s*>\s*\.user-turn-bar\s*\{[^}]*flex-shrink:\s*0;/s)
  })

  it('keeps image thumbs and expanded long text inside one scrollable card body without double scrollbars', async () => {
    const restore = mockUserBubbleHeights(80, 260)
    try {
      const node: ChatNode = {
        id: 'u-img-long',
        kind: 'user',
        text: '图文长消息\n'.repeat(30),
        images: [{ name: 'shot.png', mime: 'image/png', url: '/api/agents/a1/artifacts/shot.png' }],
        ts: 8000,
      }
      const { container } = render(
        <NodeViewMemo node={node} agentId="a1" onInspect={noopInspect} onFork={noopFork} />,
      )
      const fade = await waitFor(() => {
        const el = container.querySelector<HTMLButtonElement>('[data-testid="user-expand-fade"]')
        expect(el).toBeTruthy()
        return el!
      })
      fireEvent.click(fade)

      const card = container.querySelector('.chat-user-card')
      const body = container.querySelector('.chat-user-card-body')
      const thumbs = container.querySelector('[data-testid="composer-image-thumbs"]')
      const bubble = container.querySelector<HTMLElement>('[data-testid="user-bubble"]')
      const turnBar = container.querySelector('[data-testid="user-turn-bar"]')

      expect(card?.classList.contains('is-expanded')).toBe(true)
      expect(body?.contains(thumbs)).toBe(true)
      expect(body?.contains(bubble)).toBe(true)
      expect(body?.contains(turnBar)).toBe(false)
      expect(bubble?.className).toContain('overflow-visible')
      expect(bubble?.style.maxHeight).toBe('')
    } finally {
      restore()
    }
  })

  it('skips mounting ResizeObserver on short single-line bubbles and defers overflow measurement into rAF', () => {
    expect(mayUserBubbleOverflow('短消息')).toBe(false)
    expect(mayUserBubbleOverflow('short single line')).toBe(false)
    expect(mayUserBubbleOverflow('line1\nline2')).toBe(true)
    expect(mayUserBubbleOverflow('x'.repeat(60))).toBe(true)

    const origRo = globalThis.ResizeObserver
    const origRaf = globalThis.requestAnimationFrame
    const origCancel = globalThis.cancelAnimationFrame
    let observeCalls = 0
    const callbacks: ResizeObserverCallback[] = []
    class MockResizeObserver {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
        callbacks.push(cb)
      }
      observe() {
        observeCalls += 1
      }
      unobserve() {}
      disconnect() {}
    }
    const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = []
    let rafId = 1
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = rafId++
      rafQueue.push({ id, cb })
      return id
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => {
      const idx = rafQueue.findIndex((item) => item.id === id)
      if (idx >= 0) rafQueue.splice(idx, 1)
    }) as typeof cancelAnimationFrame

    const restore = mockUserBubbleHeights(80, 180)
    try {
      // Short single-line bubble mounts zero ResizeObservers
      const shortView = render(
        <NodeViewMemo
          node={{ id: 'u-ro-short', kind: 'user', text: '短消息', ts: 1 }}
          onInspect={noopInspect}
          onFork={noopFork}
        />,
      )
      expect(observeCalls).toBe(0)
      shortView.unmount()

      // Long bubble mounts 1 ResizeObserver and defers setOverflows into rAF (not synchronously in RO callback)
      const longView = render(
        <NodeViewMemo
          node={{ id: 'u-ro-long', kind: 'user', text: '长消息\n'.repeat(12), ts: 2 }}
          onInspect={noopInspect}
          onFork={noopFork}
        />,
      )
      expect(observeCalls).toBe(1)
      expect(longView.container.querySelector('[data-testid="user-expand-fade"]')).toBeNull()

      // Firing ResizeObserver coalesces into the existing pending rAF without synchronous state update
      act(() => {
        callbacks[0]?.([], {} as ResizeObserver)
        callbacks[0]?.([], {} as ResizeObserver)
      })
      expect(rafQueue.length).toBe(1)
      expect(longView.container.querySelector('[data-testid="user-expand-fade"]')).toBeNull()

      // Running rAF applies overflow state
      act(() => {
        rafQueue.shift()?.cb(16)
      })
      expect(longView.container.querySelector('[data-testid="user-expand-fade"]')).toBeTruthy()
      longView.unmount()
    } finally {
      restore()
      globalThis.ResizeObserver = origRo
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancel
    }
  })
})
