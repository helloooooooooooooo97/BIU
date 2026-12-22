/** @vitest-environment jsdom */
import { createElement, useState } from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyHostAgentState, clearAgentStatusesForTests } from '@biu/web-client/agent-status'
import { bindSessionView, type ChatNode, type SessionViewService, type SessionViewState } from '@biu/web-session-view'
import { ApprovalsRail } from './approvals.tsx'
import { resetChatConfigGet } from './chat-config.ts'
import {
  CHAT_SCROLL_BOTTOM_HIDE_PX,
  CHAT_SCROLL_BOTTOM_SHOW_PX,
  getChatScrollAway,
  getChatScrollUnread,
  nextAwayFromBottom,
  registerChatScrollToBottom,
  requestChatScrollToBottom,
  resetChatScrollBottomForTests,
  setChatScrollAway,
  setChatScrollUnread,
} from './thread/scroll-bottom-store.ts'
import { useThreadScroll } from './thread/use-thread-scroll.ts'
import { zhCN } from './locales/zh-CN.ts'
import { enUS } from './locales/en-US.ts'

beforeEach(() => {
  localStorage.clear()
  resetChatConfigGet()
  resetChatScrollBottomForTests()
  clearAgentStatusesForTests()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ agentMode: 'standard' }), { status: 200 })),
  )
})

afterEach(() => {
  cleanup()
  resetChatScrollBottomForTests()
  clearAgentStatusesForTests()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function makeSessionView(overrides: Partial<SessionViewState> = {}): SessionViewService {
  const state = {
    agentId: 's-1',
    sessions: [{ id: 's-1', title: 'Test Agent', updatedAt: Date.now() }],
    nodes: [],
    trajectory: [],
    inbox: [],
    approvals: [],
    approvalMode: 'auto',
    pending: false,
    switchingSession: false,
    hasMoreOlder: false,
    loadingOlder: false,
    busyAgents: {},
    ...overrides,
  } as unknown as SessionViewState
  return {
    subscribe: () => () => undefined,
    get: () => state,
    load: async () => undefined,
    loadOlder: async () => false,
    setApprovalMode: async () => undefined,
    decideApproval: async () => undefined,
  } as unknown as SessionViewService
}

function makeTurns(count: number): { nodes: ChatNode[]; turns: ChatNode[][] } {
  const nodes: ChatNode[] = []
  const turns: ChatNode[][] = []
  for (let i = 0; i < count; i += 1) {
    const u: ChatNode = { id: `u-${i}`, kind: 'user', text: `prompt-${i}` }
    const r: ChatNode = {
      id: `r-${i}`,
      kind: 'reply',
      parts: [{ id: `a-${i}`, kind: 'assistant', text: `answer-${i}` }],
      copyText: `answer-${i}`,
    }
    nodes.push(u, r)
    turns.push([u, r])
  }
  return { nodes, turns }
}

function setScrollMetrics(
  el: HTMLElement,
  metrics: { scrollTop: number; scrollHeight: number; clientHeight: number },
) {
  Object.defineProperty(el, 'scrollHeight', { value: metrics.scrollHeight, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: metrics.clientHeight, configurable: true })
  el.scrollTop = metrics.scrollTop
}

describe('scroll-to-bottom threshold & hysteresis', () => {
  it('stays hidden near bottom, shows above 160px, and hides only after returning within 96px', () => {
    expect(nextAwayFromBottom({ away: false, distanceFromBottom: 0 })).toBe(false)
    expect(nextAwayFromBottom({ away: false, distanceFromBottom: 48 })).toBe(false)
    expect(nextAwayFromBottom({ away: false, distanceFromBottom: CHAT_SCROLL_BOTTOM_HIDE_PX })).toBe(false)
    expect(nextAwayFromBottom({ away: false, distanceFromBottom: 120 })).toBe(false)
    expect(nextAwayFromBottom({ away: false, distanceFromBottom: CHAT_SCROLL_BOTTOM_SHOW_PX })).toBe(false)

    expect(nextAwayFromBottom({ away: false, distanceFromBottom: CHAT_SCROLL_BOTTOM_SHOW_PX + 1 })).toBe(true)
    expect(nextAwayFromBottom({ away: true, distanceFromBottom: 140 })).toBe(true)
    expect(nextAwayFromBottom({ away: true, distanceFromBottom: CHAT_SCROLL_BOTTOM_HIDE_PX + 1 })).toBe(true)
    expect(nextAwayFromBottom({ away: true, distanceFromBottom: CHAT_SCROLL_BOTTOM_HIDE_PX })).toBe(false)
    expect(nextAwayFromBottom({ away: true, distanceFromBottom: 0 })).toBe(false)
  })
})

describe('scroll-to-bottom handler registration', () => {
  it('keeps the newer handler when an older registration unmounts', () => {
    const oldHandler = vi.fn()
    const newHandler = vi.fn()
    const unregisterOld = registerChatScrollToBottom(oldHandler)
    const unregisterNew = registerChatScrollToBottom(newHandler)

    unregisterOld()
    expect(requestChatScrollToBottom()).toBe(true)
    expect(oldHandler).not.toHaveBeenCalled()
    expect(newHandler).toHaveBeenCalledTimes(1)

    unregisterNew()
    expect(requestChatScrollToBottom()).toBe(false)
  })
})

describe('useThreadScroll integration', () => {
  it('tracks awayFromBottom with hysteresis, re-pins stickToBottom on click, and avoids re-renders on scroll', () => {
    const sessionView = makeSessionView()
    const { nodes, turns } = makeTurns(4)
    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    const root = document.createElement('div')
    scroller.appendChild(root)
    document.body.appendChild(scroller)

    const scrollTo = vi.fn((opts?: ScrollToOptions) => {
      if (opts && typeof opts.top === 'number') {
        scroller.scrollTop = opts.top
      }
    })
    Object.defineProperty(scroller, 'scrollTo', { value: scrollTo, configurable: true })
    setScrollMetrics(scroller, { scrollTop: 1400, scrollHeight: 2000, clientHeight: 600 })

    let renderCount = 0
    const { result, unmount } = renderHook(
      ({ agentId }) => {
        renderCount += 1
        const [revealStart, setRevealStart] = useState(0)
        const [, setHasMeasuredViewport] = useState(true)
        const hook = useThreadScroll({
          agentId,
          nodes,
          turns,
          mountedTurns: turns,
          totalTurns: turns.length,
          revealStart,
          setRevealStart,
          virtualize: false,
          forceVirtualize: false,
          setHasMeasuredViewport,
          pending: false,
          error: null,
          hasMoreOlder: false,
          loadingOlder: false,
          sessionView,
        })
        if (!hook.scrollRef.current) hook.scrollRef.current = scroller
        if (!hook.rootRef.current) hook.rootRef.current = root
        return hook
      },
      { initialProps: { agentId: 's-1' } },
    )

    try {
      const rendersAfterMount = renderCount
      expect(getChatScrollAway()).toBe(false)

      // Scroll slightly up (120px away < 160px): still hidden, 0 extra renders
      setScrollMetrics(scroller, { scrollTop: 1280, scrollHeight: 2000, clientHeight: 600 })
      fireEvent.scroll(scroller)
      expect(getChatScrollAway()).toBe(false)
      expect(result.current.stickToBottomRef.current).toBe(false)
      expect(renderCount).toBe(rendersAfterMount)

      // Scroll past 160px (200px away): becomes visible, still 0 hook re-renders
      setScrollMetrics(scroller, { scrollTop: 1200, scrollHeight: 2000, clientHeight: 600 })
      fireEvent.scroll(scroller)
      expect(getChatScrollAway()).toBe(true)
      expect(renderCount).toBe(rendersAfterMount)

      // Scroll further up (800px away): stays visible, 0 extra renders
      setScrollMetrics(scroller, { scrollTop: 600, scrollHeight: 2000, clientHeight: 600 })
      fireEvent.scroll(scroller)
      expect(getChatScrollAway()).toBe(true)
      expect(renderCount).toBe(rendersAfterMount)

      // Click scroll-to-bottom: smooth scrolls, re-pins stickToBottom, hides button immediately
      act(() => {
        requestChatScrollToBottom()
      })
      expect(scrollTo).toHaveBeenCalledWith({ top: 2000, behavior: 'smooth' })
      expect(result.current.stickToBottomRef.current).toBe(true)
      expect(getChatScrollAway()).toBe(false)

      // Mid-animation scroll event moving downward should NOT flash the button back on
      setScrollMetrics(scroller, { scrollTop: 1000, scrollHeight: 2000, clientHeight: 600 })
      fireEvent.scroll(scroller)
      expect(getChatScrollAway()).toBe(false)

      // Arriving near bottom clears the guard cleanly
      setScrollMetrics(scroller, { scrollTop: 1350, scrollHeight: 2000, clientHeight: 600 })
      fireEvent.scroll(scroller)
      expect(getChatScrollAway()).toBe(false)

      // Moving up past threshold again shows button again
      setScrollMetrics(scroller, { scrollTop: 1000, scrollHeight: 2000, clientHeight: 600 })
      fireEvent.scroll(scroller)
      expect(getChatScrollAway()).toBe(true)

      // Returning within 96px hides button
      setScrollMetrics(scroller, { scrollTop: 1320, scrollHeight: 2000, clientHeight: 600 })
      fireEvent.scroll(scroller)
      expect(getChatScrollAway()).toBe(false)
    } finally {
      unmount()
      scroller.remove()
    }
  })

  it('uses virtualScrollToRef with align:end and respects prefers-reduced-motion', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)',
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        onchange: null,
        dispatchEvent: () => false,
      })),
    )

    const sessionView = makeSessionView()
    const { nodes, turns } = makeTurns(5)
    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    const root = document.createElement('div')
    scroller.appendChild(root)
    document.body.appendChild(scroller)

    const scrollTo = vi.fn()
    Object.defineProperty(scroller, 'scrollTo', { value: scrollTo, configurable: true })
    setScrollMetrics(scroller, { scrollTop: 400, scrollHeight: 2000, clientHeight: 600 })

    const virtualScrollTo = vi.fn()
    const { result, unmount } = renderHook(() => {
      const [revealStart, setRevealStart] = useState(0)
      const [, setHasMeasuredViewport] = useState(true)
      const hook = useThreadScroll({
        agentId: 's-v',
        nodes,
        turns,
        mountedTurns: turns,
        totalTurns: turns.length,
        revealStart,
        setRevealStart,
        virtualize: true,
        forceVirtualize: true,
        setHasMeasuredViewport,
        pending: true,
        error: null,
        hasMoreOlder: false,
        loadingOlder: false,
        sessionView,
      })
      if (!hook.scrollRef.current) hook.scrollRef.current = scroller
      if (!hook.rootRef.current) hook.rootRef.current = root
      hook.virtualScrollToRef.current = virtualScrollTo
      return hook
    })

    try {
      setScrollMetrics(scroller, { scrollTop: 400, scrollHeight: 2000, clientHeight: 600 })
      fireEvent.scroll(scroller)
      expect(getChatScrollAway()).toBe(true)
      act(() => {
        result.current.scrollToBottom()
      })
      expect(virtualScrollTo).toHaveBeenCalledWith(turns.length - 1, { align: 'end', behavior: 'auto' })
      expect(result.current.stickToBottomRef.current).toBe(true)
      expect(getChatScrollAway()).toBe(false)
    } finally {
      unmount()
      scroller.remove()
    }
  })

  it('resets awayFromBottom when switching sessions', () => {
    const sessionView = makeSessionView()
    const { nodes, turns } = makeTurns(3)
    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    const root = document.createElement('div')
    scroller.appendChild(root)
    document.body.appendChild(scroller)
    setScrollMetrics(scroller, { scrollTop: 200, scrollHeight: 2000, clientHeight: 600 })

    const { rerender, unmount } = renderHook(
      ({ agentId }) => {
        const [revealStart, setRevealStart] = useState(0)
        const [, setHasMeasuredViewport] = useState(true)
        const hook = useThreadScroll({
          agentId,
          nodes,
          turns,
          mountedTurns: turns,
          totalTurns: turns.length,
          revealStart,
          setRevealStart,
          virtualize: false,
          forceVirtualize: false,
          setHasMeasuredViewport,
          pending: false,
          error: null,
          hasMoreOlder: false,
          loadingOlder: false,
          sessionView,
        })
        if (!hook.scrollRef.current) hook.scrollRef.current = scroller
        if (!hook.rootRef.current) hook.rootRef.current = root
        return hook
      },
      { initialProps: { agentId: 's-1' } },
    )

    try {
      setScrollMetrics(scroller, { scrollTop: 200, scrollHeight: 2000, clientHeight: 600 })
      fireEvent.scroll(scroller)
      expect(getChatScrollAway()).toBe(true)
      // Simulate switching to a session scrolled to bottom
      setScrollMetrics(scroller, { scrollTop: 1400, scrollHeight: 2000, clientHeight: 600 })
      rerender({ agentId: 's-2' })
      expect(getChatScrollAway()).toBe(false)
      expect(getChatScrollUnread()).toBe(false)
    } finally {
      unmount()
      scroller.remove()
    }
  })

  it('latches unread when new bottom content arrives while away, ignores older prepends, and clears on return', () => {
    const sessionView = makeSessionView()
    const initial = makeTurns(4)
    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    const root = document.createElement('div')
    scroller.appendChild(root)
    document.body.appendChild(scroller)
    setScrollMetrics(scroller, { scrollTop: 1400, scrollHeight: 2000, clientHeight: 600 })

    const { result, rerender, unmount } = renderHook(
      ({ nodes, turns, mountedTurns, pending }) => {
        const [revealStart, setRevealStart] = useState(0)
        const [, setHasMeasuredViewport] = useState(true)
        const hook = useThreadScroll({
          agentId: 's-unread',
          nodes,
          turns,
          mountedTurns,
          totalTurns: turns.length,
          revealStart,
          setRevealStart,
          virtualize: false,
          forceVirtualize: false,
          setHasMeasuredViewport,
          pending,
          error: null,
          hasMoreOlder: false,
          loadingOlder: false,
          sessionView,
        })
        if (!hook.scrollRef.current) hook.scrollRef.current = scroller
        if (!hook.rootRef.current) hook.rootRef.current = root
        return hook
      },
      {
        initialProps: {
          nodes: initial.nodes,
          turns: initial.turns,
          mountedTurns: initial.turns.slice(1),
          pending: false,
        },
      },
    )

    try {
      // User scrolls up to browse history (idle, no new content)
      setScrollMetrics(scroller, { scrollTop: 600, scrollHeight: 2000, clientHeight: 600 })
      fireEvent.scroll(scroller)
      expect(getChatScrollAway()).toBe(true)
      expect(getChatScrollUnread()).toBe(false)

      // Prepending older turn at top does NOT mark unread
      rerender({
        nodes: initial.nodes,
        turns: initial.turns,
        mountedTurns: initial.turns,
        pending: false,
      })
      expect(getChatScrollUnread()).toBe(false)

      // Appending a new turn while away marks unread
      const grown = makeTurns(5)
      rerender({
        nodes: grown.nodes,
        turns: grown.turns,
        mountedTurns: grown.turns,
        pending: false,
      })
      expect(getChatScrollUnread()).toBe(true)

      // Clicking scroll-to-bottom clears both away and unread
      act(() => {
        result.current.scrollToBottom()
      })
      expect(getChatScrollAway()).toBe(false)
      expect(getChatScrollUnread()).toBe(false)
    } finally {
      unmount()
      scroller.remove()
    }
  })
})

describe('ApprovalsRail scroll-to-bottom button', () => {
  it('places the button immediately before the right-side mode buttons, toggles visibility & accent arrow, and invokes handler', () => {
    const sessionView = makeSessionView({ agentId: 's-1' })
    const handler = vi.fn()
    registerChatScrollToBottom(handler)

    render(
      createElement(ApprovalsRail, {
        sessionView,
        useSessionView: bindSessionView(sessionView),
        renderSlot: () => null,
      }),
    )

    const btn = screen.getByTestId('chat-scroll-to-bottom')
    const endGroup = btn.closest('.chat-dock-toolbar-end')
    expect(endGroup).toBeTruthy()
    expect(btn.closest('.chat-dock-toolbar-start')).toBeNull()
    expect(btn.classList.contains('dock-icon-btn')).toBe(true)
    expect(btn.classList.contains('is-visible')).toBe(false)
    expect(btn.classList.contains('is-streaming')).toBe(false)
    expect(btn.getAttribute('aria-hidden')).toBe('true')
    expect(btn.getAttribute('tabindex')).toBe('-1')
    expect(btn.getAttribute('aria-label')).toBe(zhCN['dock.scrollToBottom'])
    expect(btn.getAttribute('data-dock-tip')).toBe(zhCN['dock.scrollToBottom'])
    expect(enUS['dock.scrollToBottom']).toBe('Scroll to bottom')
    expect(screen.queryByTestId('chat-scroll-bottom-dot')).toBeNull()

    // Ensure it sits immediately to the left of the two DockIconMenu buttons
    const siblings = Array.from(endGroup!.children)
    expect(siblings[0]).toBe(btn)
    expect(siblings[1]?.classList.contains('dock-icon-wrap')).toBe(true)
    expect(siblings[2]?.classList.contains('dock-icon-wrap')).toBe(true)

    // Scroll away while idle: visible with default icon color
    act(() => {
      setChatScrollAway(true)
    })
    expect(btn.classList.contains('is-visible')).toBe(true)
    expect(btn.classList.contains('is-streaming')).toBe(false)
    expect(btn.getAttribute('aria-hidden')).toBe('false')
    expect(btn.getAttribute('tabindex')).toBe('0')

    // Agent becomes active while away: arrow switches to emphasis color (no dot DOM)
    act(() => {
      applyHostAgentState({
        agentId: 's-1',
        revision: 1,
        state: 'working',
        engine: { kind: 'native' },
        updatedAt: Date.now(),
      })
    })
    expect(btn.classList.contains('is-streaming')).toBe(true)
    expect(getChatScrollUnread()).toBe(true)
    expect(screen.queryByTestId('chat-scroll-bottom-dot')).toBeNull()

    // Agent finishes and returns to idle while user is STILL scrolled away: arrow stays lit
    act(() => {
      applyHostAgentState({
        agentId: 's-1',
        revision: 2,
        state: 'idle',
        engine: { kind: 'native' },
        updatedAt: Date.now(),
      })
    })
    expect(btn.classList.contains('is-visible')).toBe(true)
    expect(btn.classList.contains('is-streaming')).toBe(true)

    // Clicking calls the registered scroll-to-bottom handler
    fireEvent.click(btn)
    expect(handler).toHaveBeenCalledTimes(1)

    // Back at bottom: unread, emphasis accent, and button all clear
    act(() => {
      setChatScrollAway(false)
    })
    expect(btn.classList.contains('is-visible')).toBe(false)
    expect(btn.classList.contains('is-streaming')).toBe(false)
    expect(getChatScrollUnread()).toBe(false)

    // Scrolling back up while idle with no new content stays default gray
    act(() => {
      setChatScrollAway(true)
    })
    expect(btn.classList.contains('is-visible')).toBe(true)
    expect(btn.classList.contains('is-streaming')).toBe(false)

    // Review state (completed, unreviewed) while away lights the arrow
    act(() => {
      setChatScrollUnread(false)
      applyHostAgentState({
        agentId: 's-1',
        revision: 3,
        state: 'idle',
        lastCompletedRevision: 3,
        engine: { kind: 'native' },
        updatedAt: Date.now(),
      })
    })
    expect(btn.classList.contains('is-streaming')).toBe(true)
  })

  it('defines non-layout-shifting transition, emphasis arrow, and reduced-motion rules in chat-dock.css', () => {
    const css = readFileSync(resolve(import.meta.dirname, './chat-dock.css'), 'utf8')
    expect(css).toMatch(/\.dock-scroll-bottom-btn\s*\{[^}]*opacity:\s*0/s)
    expect(css).toMatch(/\.dock-scroll-bottom-btn\s*\{[^}]*visibility:\s*hidden/s)
    expect(css).toMatch(/\.dock-scroll-bottom-btn\s*\{[^}]*pointer-events:\s*none/s)
    expect(css).toMatch(/\.dock-scroll-bottom-btn\.is-visible\s*\{[^}]*opacity:\s*1/s)
    expect(css).toMatch(/\.dock-scroll-bottom-btn\.is-visible\s*\{[^}]*pointer-events:\s*auto/s)
    expect(css).not.toMatch(/\.dock-scroll-bottom-dot/)
    expect(css).toMatch(
      /\.dock-scroll-bottom-btn\.is-streaming,\s*\.dock-scroll-bottom-btn\.is-streaming:hover:not\(:disabled\)\s*\{[^}]*color:\s*var\(--biu-color-emphasis\);/s,
    )
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.dock-scroll-bottom-btn\s*\{\s*transition:\s*none/s)
  })
})
