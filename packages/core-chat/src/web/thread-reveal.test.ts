import { afterEach, describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { act, cleanup, render } from '@testing-library/react'
import { applyHostAgentState, clearAgentStatusesForTests } from '@biu/web-client/agent-status'
import { bindSessionView, type ChatNode, type SessionViewService, type SessionViewState } from '@biu/web-session-view'
import { ChatThread } from './thread.tsx'
import {
  bumpRevealStart,
  captureChatScroll,
  CHAT_FIRST_PAINT_TURNS,
  didRevealOlderTurns,
  firstPaintStartIndex,
  groupNodesIntoTurns,
  isChatStuckToLatest,
  isChatPinnedToBottom,
  followChatOutput,
  nextStickToLatest,
  pinChatToLatest,
  chatVisibleRoom,
  reserveLiveTurnRoom,
  recalledChatScroll,
  rememberChatScroll,
  resetChatScrollMemoryForTests,
  restoreChatScroll,
  revealStartForMemory,
  shouldRevealFast,
  sliceTurnsFrom,
  turnIndexContaining,
} from './thread-reveal.ts'

afterEach(() => {
  cleanup()
  resetChatScrollMemoryForTests()
})

function user(id: string): ChatNode {
  return { id, kind: 'user', text: id }
}

function reply(id: string, streaming = false): ChatNode {
  return {
    id,
    kind: 'reply',
    parts: [{ id: `${id}-a`, kind: 'assistant', text: id }],
    ...(streaming ? { streaming: true } : {}),
    copyText: id,
  }
}

function longThread(): ChatNode[] {
  const nodes: ChatNode[] = []
  for (let i = 0; i < 10; i += 1) {
    nodes.push(user(`u-${i}`), reply(`r-${i}`))
  }
  return nodes
}

describe('thread reveal (visible first, then older)', () => {
  it('first paint starts at the tail, not turn 0', () => {
    expect(firstPaintStartIndex(10)).toBe(10 - CHAT_FIRST_PAINT_TURNS)
    expect(firstPaintStartIndex(1)).toBe(0)
    expect(firstPaintStartIndex(0)).toBe(0)
  })

  it('sliceTurnsFrom keeps later turns mounted when start decreases', () => {
    const nodes = longThread()
    const tail = sliceTurnsFrom(nodes, 8)
    expect(tail.map((n) => n.id)).toEqual(['u-8', 'r-8', 'u-9', 'r-9'])
    const more = sliceTurnsFrom(nodes, bumpRevealStart(8, 2))
    expect(more.map((n) => n.id).slice(-4)).toEqual(['u-8', 'r-8', 'u-9', 'r-9'])
    expect(more[0]?.id).toBe('u-6')
  })

  it('a start past the new session still mounts that session tail', () => {
    const nodes = [user('u-0'), reply('r-0'), user('u-1'), reply('r-1')]
    const shown = sliceTurnsFrom(nodes, 18)
    expect(shown.map((n) => n.id)).toEqual(['u-0', 'r-0', 'u-1', 'r-1'])
  })

  it('new message at the end stays in the mounted slice without remounting earlier tail', () => {
    const nodes = [...longThread(), user('u-10'), reply('r-10')]
    const start = firstPaintStartIndex(10)
    const shown = sliceTurnsFrom(nodes, start)
    expect(shown.at(-2)?.id).toBe('u-10')
    expect(shown.some((n) => n.id === 'u-8')).toBe(true)
  })

  it('groupNodesIntoTurns still splits on user', () => {
    expect(groupNodesIntoTurns(longThread())).toHaveLength(10)
  })

  it('reveals fast when the tail does not fill the viewport', () => {
    expect(
      shouldRevealFast({ scrollTop: 2000, scrollHeight: 400, clientHeight: 800 }),
    ).toBe(true)
    expect(
      shouldRevealFast({ scrollTop: 2000, scrollHeight: 4000, clientHeight: 800 }),
    ).toBe(false)
    expect(
      shouldRevealFast({ scrollTop: 40, scrollHeight: 4000, clientHeight: 800 }),
    ).toBe(true)
  })

  it('distinguishes prepended history from streaming growth at the tail', () => {
    expect(didRevealOlderTurns(8, 4)).toBe(true)
    expect(didRevealOlderTurns(4, 4)).toBe(false)
    expect(didRevealOlderTurns(4, 5)).toBe(false)
  })
})

function box(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    bottom: top + height,
    left: 0,
    right: 400,
    width: 400,
    height,
    toJSON() {
      return {}
    },
  }
}

describe('chat scroll memory per session', () => {
  it('keeps an independent reading position for each session', () => {
    rememberChatScroll('s-a', { kind: 'pin', nodeId: 'u-3' })
    rememberChatScroll('s-b', { kind: 'bottom' })
    expect(recalledChatScroll('s-a')).toEqual({ kind: 'pin', nodeId: 'u-3' })
    expect(recalledChatScroll('s-b')).toEqual({ kind: 'bottom' })
  })

  it('mounts from the pinned turn instead of only the tail', () => {
    const nodes = longThread()
    expect(turnIndexContaining(nodes, 'u-3')).toBe(3)
    expect(revealStartForMemory(nodes, { kind: 'pin', nodeId: 'u-3' }, 10)).toBe(0)
    expect(revealStartForMemory(nodes, { kind: 'bottom' }, 10)).toBe(10 - CHAT_FIRST_PAINT_TURNS)
  })

  it('captures the user message currently stuck to the top', () => {
    const parent = document.createElement('div')
    Object.defineProperty(parent, 'scrollHeight', { value: 4000, configurable: true })
    Object.defineProperty(parent, 'scrollTop', { value: 1200, writable: true, configurable: true })
    Object.defineProperty(parent, 'clientHeight', { value: 800, configurable: true })
    parent.getBoundingClientRect = () => box(0, 800)
    const passed = document.createElement('div')
    passed.dataset.nodeId = 'u-2'
    passed.dataset.chatKind = 'user'
    passed.getBoundingClientRect = () => box(-80, 40)
    const sticky = document.createElement('div')
    sticky.dataset.nodeId = 'u-3'
    sticky.dataset.chatKind = 'user'
    sticky.getBoundingClientRect = () => box(0, 40)
    const later = document.createElement('div')
    later.dataset.nodeId = 'u-4'
    later.dataset.chatKind = 'user'
    later.getBoundingClientRect = () => box(200, 40)
    parent.append(passed, sticky, later)
    expect(captureChatScroll(parent)).toEqual({ kind: 'pin', nodeId: 'u-3' })
  })

  it('captures bottom when close to the latest messages', () => {
    const parent = document.createElement('div')
    Object.defineProperty(parent, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(parent, 'scrollTop', { value: 1180, writable: true, configurable: true })
    Object.defineProperty(parent, 'clientHeight', { value: 800, configurable: true })
    expect(captureChatScroll(parent)).toEqual({ kind: 'bottom' })
  })

  it('still counts as latest inside the composer padding slack', () => {
    const parent = document.createElement('div')
    Object.defineProperty(parent, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(parent, 'scrollTop', { value: 920, writable: true, configurable: true })
    Object.defineProperty(parent, 'clientHeight', { value: 800, configurable: true })
    expect(captureChatScroll(parent)).toEqual({ kind: 'bottom' })
  })

  it('restores by scrolling the turn box to the top, ignoring sticky visual offset', () => {
    const parent = document.createElement('div')
    Object.defineProperty(parent, 'scrollTop', { value: 1800, writable: true, configurable: true })
    parent.getBoundingClientRect = () => box(0, 800)
    const turn = document.createElement('div')
    turn.dataset.turnAnchor = 'u-3'
    turn.className = 'chat-turn'
    turn.getBoundingClientRect = () => box(-80, 200)
    const sticky = document.createElement('div')
    sticky.dataset.nodeId = 'u-3'
    sticky.dataset.chatKind = 'user'
    sticky.getBoundingClientRect = () => box(0, 40)
    turn.append(sticky)
    parent.append(turn)
    expect(restoreChatScroll(parent, { kind: 'pin', nodeId: 'u-3' })).toBe(true)
    expect(parent.scrollTop).toBe(1720)
  })

  it('pins the scroller onto the latest edge', () => {
    const parent = document.createElement('div')
    Object.defineProperty(parent, 'scrollHeight', { value: 2400, configurable: true })
    Object.defineProperty(parent, 'scrollTop', { value: 100, writable: true, configurable: true })
    Object.defineProperty(parent, 'clientHeight', { value: 800, configurable: true })
    pinChatToLatest(parent)
    expect(parent.scrollTop).toBe(2400)
    parent.scrollTop = 2100
    expect(isChatStuckToLatest(parent)).toBe(true)
  })

  it('does not treat the top of a short thread as stuck-to-latest', () => {
    const parent = document.createElement('div')
    Object.defineProperty(parent, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(parent, 'clientHeight', { value: 800, configurable: true })
    Object.defineProperty(parent, 'scrollTop', { value: 0, writable: true, configurable: true })
    expect(isChatStuckToLatest(parent)).toBe(false)
    parent.scrollTop = 200
    expect(isChatStuckToLatest(parent)).toBe(true)
  })

  it('does not keep pin-follow when the user has already scrolled up a little', () => {
    const parent = document.createElement('div')
    Object.defineProperty(parent, 'scrollHeight', { value: 2400, configurable: true })
    Object.defineProperty(parent, 'clientHeight', { value: 800, configurable: true })
    Object.defineProperty(parent, 'scrollTop', { value: 1480, writable: true, configurable: true })
    expect(isChatStuckToLatest(parent)).toBe(true)
    expect(isChatPinnedToBottom(parent)).toBe(false)
    expect(
      nextStickToLatest({ stuck: true, distanceFromBottom: 120, scrollTop: 1480, scrollingUp: true }),
    ).toBe(false)
    expect(
      nextStickToLatest({ stuck: true, distanceFromBottom: 120, scrollTop: 1480, scrollingUp: false }),
    ).toBe(true)
    expect(
      nextStickToLatest({ stuck: false, distanceFromBottom: 120, scrollTop: 1480, scrollingUp: false }),
    ).toBe(false)
    expect(
      nextStickToLatest({ stuck: false, distanceFromBottom: 20, scrollTop: 1580, scrollingUp: false }),
    ).toBe(true)
    expect(
      nextStickToLatest({ stuck: true, distanceFromBottom: 600, scrollTop: 1000, scrollingUp: false }),
    ).toBe(true)
  })
})

describe('follow the sent message from the top', () => {
  function scroller(opts: { scrollHeight: number; clientHeight: number; scrollTop: number }) {
    const parent = document.createElement('div')
    Object.defineProperty(parent, 'scrollHeight', { value: opts.scrollHeight, configurable: true })
    Object.defineProperty(parent, 'clientHeight', { value: opts.clientHeight, configurable: true })
    Object.defineProperty(parent, 'scrollTop', { value: opts.scrollTop, writable: true, configurable: true })
    parent.getBoundingClientRect = () => box(0, opts.clientHeight)
    return parent
  }

  function place(el: HTMLElement, top: number, height: number) {
    el.getBoundingClientRect = () => box(top, height)
    Object.defineProperty(el, 'offsetHeight', { value: height, configurable: true })
  }

  it('puts a short sent turn at the top of the viewport', () => {
    const parent = scroller({ scrollHeight: 2400, clientHeight: 800, scrollTop: 100 })
    const user = document.createElement('div')
    user.dataset.nodeId = 'u-9'
    user.dataset.chatKind = 'user'
    place(user, 900, 48)
    const reply = document.createElement('div')
    reply.dataset.nodeId = 'r-9'
    place(reply, 960, 80)
    parent.append(user, reply)
    followChatOutput(parent, 'u-9')
    expect(parent.scrollTop).toBe(1000)
  })

  it('follows the bottom once the reply is taller than the viewport', () => {
    const parent = scroller({ scrollHeight: 4200, clientHeight: 800, scrollTop: 1000 })
    const turn = document.createElement('div')
    turn.className = 'chat-turn is-live'
    turn.dataset.turnAnchor = 'u-9'
    place(turn, 200, 2048)
    const user = document.createElement('div')
    user.dataset.nodeId = 'u-9'
    user.dataset.chatKind = 'user'
    place(user, 200, 48)
    const reply = document.createElement('div')
    reply.dataset.nodeId = 'r-9'
    reply.dataset.chatKind = 'reply'
    place(reply, 260, 2000)
    turn.append(user, reply)
    parent.append(turn)
    followChatOutput(parent, 'u-9')
    expect(parent.scrollTop).toBe(2460)
  })

  it('does not box the reply in a max-height pane', () => {
    const parent = scroller({ scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    const turn = document.createElement('div')
    turn.className = 'chat-turn is-live'
    turn.dataset.turnAnchor = 'u-9'
    const user = document.createElement('div')
    user.dataset.nodeId = 'u-9'
    user.dataset.chatKind = 'user'
    place(user, 400, 80)
    const reply = document.createElement('div')
    reply.dataset.nodeId = 'r-9'
    reply.dataset.chatKind = 'reply'
    reply.style.maxHeight = '400px'
    place(reply, 504, 1200)
    turn.append(user, reply)
    parent.append(turn)
    followChatOutput(parent, 'u-9')
    expect(reply.style.maxHeight).toBe('')
    expect(parent.scrollTop).toBe(904)
  })

  it('reserves one viewport of room on the live turn only', () => {
    const parent = scroller({ scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    const older = document.createElement('div')
    older.className = 'chat-turn'
    older.dataset.turnAnchor = 'u-1'
    older.style.minHeight = '800px'
    const live = document.createElement('div')
    live.className = 'chat-turn'
    live.dataset.turnAnchor = 'u-9'
    parent.append(older, live)
    reserveLiveTurnRoom(parent, 'u-9')
    expect(live.style.minHeight).toBe('800px')
    expect(older.style.minHeight).toBe('')
  })

  it('reserves the visible room above composer padding, not the full stage height', () => {
    const parent = scroller({ scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    parent.style.paddingBottom = '288px'
    document.body.append(parent)
    expect(chatVisibleRoom(parent)).toBe(512)
    const live = document.createElement('div')
    live.className = 'chat-turn is-live'
    live.dataset.turnAnchor = 'u-9'
    parent.append(live)
    reserveLiveTurnRoom(parent, 'u-9')
    expect(live.style.minHeight).toBe('512px')
    parent.remove()
  })

  it('keeps the first reply line at the document-flow gap under the sent bubble', () => {
    const parent = scroller({ scrollHeight: 2400, clientHeight: 800, scrollTop: 100 })
    parent.style.paddingBottom = '288px'
    document.body.append(parent)
    const turn = document.createElement('div')
    turn.className = 'chat-turn is-live'
    turn.dataset.turnAnchor = 'u-9'
    place(turn, 900, 512)
    const user = document.createElement('div')
    user.dataset.nodeId = 'u-9'
    user.dataset.chatKind = 'user'
    place(user, 900, 80)
    const reply = document.createElement('div')
    reply.dataset.nodeId = 'r-9'
    reply.dataset.chatKind = 'reply'
    place(reply, 1004, 48)
    turn.append(user, reply)
    parent.append(turn)
    followChatOutput(parent, 'u-9')
    expect(parent.scrollTop).toBe(1000)
    parent.remove()
  })

  it('snaps back to the sent turn when sticky has already covered the first reply line', () => {
    const parent = scroller({ scrollHeight: 2400, clientHeight: 800, scrollTop: 1288 })
    const turn = document.createElement('div')
    turn.className = 'chat-turn is-live'
    turn.dataset.turnAnchor = 'u-9'
    place(turn, -288, 800)
    const user = document.createElement('div')
    user.dataset.nodeId = 'u-9'
    user.dataset.chatKind = 'user'
    place(user, 0, 80)
    const reply = document.createElement('div')
    reply.dataset.nodeId = 'r-9'
    reply.dataset.chatKind = 'reply'
    place(reply, -176, 48)
    turn.append(user, reply)
    parent.append(turn)
    followChatOutput(parent, 'u-9')
    expect(parent.scrollTop).toBe(1000)
  })

  it('does not cover the first reply line when composer padding shrinks the remaining room', () => {
    const parent = scroller({ scrollHeight: 1200, clientHeight: 400, scrollTop: 0 })
    parent.style.paddingBottom = '288px'
    document.body.append(parent)
    const turn = document.createElement('div')
    turn.className = 'chat-turn is-live'
    turn.dataset.turnAnchor = 'u-9'
    place(turn, 200, 112)
    const user = document.createElement('div')
    user.dataset.nodeId = 'u-9'
    user.dataset.chatKind = 'user'
    place(user, 200, 80)
    const reply = document.createElement('div')
    reply.dataset.nodeId = 'r-9'
    reply.dataset.chatKind = 'reply'
    place(reply, 304, 48)
    turn.append(user, reply)
    parent.append(turn)
    followChatOutput(parent, 'u-9')
    expect(parent.scrollTop).toBe(200)
    parent.remove()
  })
})

describe('thread follows the latest message', () => {
  it('anchors a sent message and follows ResizeObserver growth until user wheels up', async () => {
    const prevRO = globalThis.ResizeObserver
    const roCallbacks: Array<() => void> = []
    class FakeResizeObserver {
      private cb: () => void
      constructor(cb: () => void) {
        this.cb = cb
        roCallbacks.push(cb)
      }
      observe() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver

    applyHostAgentState({
      agentId: 's-follow',
      revision: 1,
      state: 'working',
      engine: { kind: 'native' },
      updatedAt: 100,
    })
    const listeners = new Set<() => void>()
    let state = {
      agentId: 's-follow',
      sessions: [],
      nodes: [user('u-1'), reply('r-1')],
      trajectory: [],
      inbox: [],
      switchingSession: false,
      hasMoreOlder: false,
      loadingOlder: false,
      agentStates: { 's-follow': 'working' },
    } as unknown as SessionViewState

    const sessionView = {
      subscribe: (fn: () => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      get: () => state,
      inspectCall: () => undefined,
      forkCurrent: async () => 'fork-1',
      loadOlder: async () => false,
    } as unknown as SessionViewService

    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    Object.defineProperty(scroller, 'scrollHeight', { value: 2400, writable: true, configurable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true })
    Object.defineProperty(scroller, 'scrollTop', { value: 0, writable: true, configurable: true })
    scroller.getBoundingClientRect = () => box(0, 800)
    document.body.appendChild(scroller)

    try {
      render(
        createElement(
          MemoryRouter,
          null,
          createElement(ChatThread, {
            sessionView,
            useSessionView: bindSessionView(sessionView),
            renderSlot: () => null,
          }),
        ),
        { container: scroller },
      )

      const liveTurn = scroller.querySelector<HTMLElement>('.chat-turn.is-live')
      expect(liveTurn).toBeTruthy()
      expect(liveTurn?.style.minHeight).toBe('800px')

      const userEl = scroller.querySelector<HTMLElement>('[data-node-id="u-1"]')
      const replyEl = scroller.querySelector<HTMLElement>('[data-node-id="r-1"]')
      expect(userEl).toBeTruthy()
      expect(replyEl).toBeTruthy()
      liveTurn!.getBoundingClientRect = () => box(200, 2048)
      userEl!.getBoundingClientRect = () => box(200, 48)
      replyEl!.getBoundingClientRect = () => box(260, 2000)

      // While stuck to latest, ResizeObserver growth defers layout follow to rAF (never mutates synchronously in RO)
      Object.defineProperty(scroller, 'scrollHeight', { value: 4200, writable: true, configurable: true })
      scroller.scrollTop = 100
      act(() => {
        for (const cb of roCallbacks) cb()
      })
      expect(scroller.scrollTop).toBe(100)
      await act(async () => {
        await new Promise((r) => requestAnimationFrame(() => r(undefined)))
      })
      expect(scroller.scrollTop).toBeGreaterThan(100)

      // Upward wheel immediately releases follow so subsequent ResizeObserver growth does NOT yank scrollTop back
      scroller.scrollTop = 450
      act(() => {
        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }))
      })
      Object.defineProperty(scroller, 'scrollHeight', { value: 4800, writable: true, configurable: true })
      act(() => {
        for (const cb of roCallbacks) cb()
      })
      await act(async () => {
        await new Promise((r) => requestAnimationFrame(() => r(undefined)))
      })
      expect(scroller.scrollTop).toBe(450)
    } finally {
      clearAgentStatusesForTests()
      scroller.remove()
      globalThis.ResizeObserver = prevRO
    }
  })

  it('clears reserved min-height on the previous turn when a new turn arrives externally without pending', () => {
    applyHostAgentState({
      agentId: 's-external-sync',
      revision: 1,
      state: 'working',
      engine: { kind: 'native' },
      updatedAt: 100,
    })
    const listeners = new Set<() => void>()
    let state = {
      agentId: 's-external-sync',
      sessions: [],
      nodes: [user('u-1'), reply('r-1')],
      trajectory: [],
      inbox: [],
      switchingSession: false,
      hasMoreOlder: false,
      loadingOlder: false,
      agentStates: { 's-external-sync': 'working' },
    } as unknown as SessionViewState

    const sessionView = {
      subscribe: (fn: () => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      get: () => state,
      inspectCall: () => undefined,
      forkCurrent: async () => 'fork-1',
      loadOlder: async () => false,
    } as unknown as SessionViewService

    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    Object.defineProperty(scroller, 'scrollHeight', { value: 1600, writable: true, configurable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true })
    Object.defineProperty(scroller, 'scrollTop', { value: 0, writable: true, configurable: true })
    scroller.getBoundingClientRect = () => box(0, 800)
    document.body.appendChild(scroller)

    try {
      render(
        createElement(
          MemoryRouter,
          null,
          createElement(ChatThread, {
            sessionView,
            useSessionView: bindSessionView(sessionView),
            renderSlot: () => null,
          }),
        ),
        { container: scroller },
      )

      const firstTurn = scroller.querySelector<HTMLElement>('[data-turn-anchor="u-1"]')
      expect(firstTurn).toBeTruthy()
      expect(firstTurn?.style.minHeight).toBe('800px')

      // Turn 1 finishes, then Turn 2 arrives from CLI sidecar sync with idle host state
      act(() => {
        applyHostAgentState({
          agentId: 's-external-sync',
          revision: 2,
          state: 'idle',
          engine: { kind: 'native' },
          updatedAt: 200,
        })
        state = {
          ...state,
          nodes: [user('u-1'), reply('r-1'), user('u-2'), reply('r-2')],
        }
        for (const fn of listeners) fn()
      })
      clearAgentStatusesForTests()

      const olderTurn = scroller.querySelector<HTMLElement>('[data-turn-anchor="u-1"]')
      const syncedTurn = scroller.querySelector<HTMLElement>('[data-turn-anchor="u-2"]')
      expect(olderTurn?.style.minHeight).toBe('')
      expect(syncedTurn?.classList.contains('is-live')).toBe(true)
      expect(scroller.scrollTop).toBe(1600)
    } finally {
      scroller.remove()
    }
  })

  it('does not re-pin or yank scrollTop back down when older turns mount during an active streaming turn after user scrolled up', () => {
    applyHostAgentState({
      agentId: 's-away-stream',
      revision: 1,
      state: 'working',
      engine: { kind: 'native' },
      updatedAt: 100,
    })
    const listeners = new Set<() => void>()
    let state = {
      agentId: 's-away-stream',
      sessions: [],
      nodes: [user('u-2'), reply('r-2'), user('u-3'), reply('r-3', true)],
      trajectory: [],
      inbox: [],
      switchingSession: false,
      hasMoreOlder: false,
      loadingOlder: false,
      agentStates: { 's-away-stream': 'working' },
    } as unknown as SessionViewState

    const sessionView = {
      subscribe: (fn: () => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      get: () => state,
      inspectCall: () => undefined,
      forkCurrent: async () => 'fork-1',
      loadOlder: async () => false,
    } as unknown as SessionViewService

    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    Object.defineProperty(scroller, 'scrollHeight', { value: 2400, writable: true, configurable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true })
    Object.defineProperty(scroller, 'scrollTop', { value: 0, writable: true, configurable: true })
    scroller.getBoundingClientRect = () => box(0, 800)
    document.body.appendChild(scroller)

    try {
      render(
        createElement(
          MemoryRouter,
          null,
          createElement(ChatThread, {
            sessionView,
            useSessionView: bindSessionView(sessionView),
            renderSlot: () => null,
          }),
        ),
        { container: scroller },
      )

      // User scrolls up away from the live streaming turn
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
      scroller.scrollTop = 400
      scroller.dispatchEvent(new Event('scroll'))

      // While still pending on the same latest user turn (u-3), mounting an older turn changes mountedTurns.length
      act(() => {
        state = {
          ...state,
          nodes: [user('u-1'), reply('r-1'), user('u-2'), reply('r-2'), user('u-3'), reply('r-3', true)],
        }
        for (const fn of listeners) fn()
      })

      expect(scroller.scrollTop).toBe(400)
    } finally {
      clearAgentStatusesForTests()
      scroller.remove()
    }
  })
})
