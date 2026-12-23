/** @vitest-environment jsdom */
import { createElement, Profiler, useState } from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { MemoryRouter } from 'react-router-dom'
import { act, cleanup, render, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyHostAgentState,
  clearAgentStatusesForTests,
} from '@biu/web-client/agent-status'
import {
  bindSessionView,
  type ChatNode,
  type SessionListItem,
  type SessionViewService,
  type SessionViewState,
} from '@biu/web-session-view'
import { ChatLiveHud } from './live-hud.tsx'
import { ChatThread } from './thread.tsx'
import { LazyChatComposerShell } from './composer-lazy-shell.tsx'
import { ComposerModelMenu, type ComposerModelOption } from './composer-model-menu.tsx'
import { inferModelCapabilities } from '../shared/model-catalog.ts'
import { useThreadScroll } from './thread/use-thread-scroll.ts'

beforeEach(() => {
  localStorage.clear()
  clearAgentStatusesForTests()
})

afterEach(() => {
  cleanup()
  clearAgentStatusesForTests()
  vi.restoreAllMocks()
})

function makeMutableSessionView(initial: Partial<SessionViewState> = {}) {
  const listeners = new Set<() => void>()
  let state = {
    agentId: 'agent-active',
    sessions: [
      { id: 'agent-active', title: 'Active Agent', eventCount: 2, updatedAt: 100, runtime: 'native' as const },
      { id: 'agent-bg-1', title: 'Background 1', eventCount: 1, updatedAt: 90, runtime: 'native' as const },
    ],
    nodes: [
      { id: 'u-1', kind: 'user', text: 'hello', ts: 1 },
      {
        id: 'r-1',
        kind: 'reply',
        parts: [{ id: 'a-1', kind: 'assistant', text: 'world' }],
        copyText: 'world',
        finished: true,
        turn: 1,
      },
    ],
    trajectory: [],
    inbox: [],
    approvals: [],
    approvalMode: 'auto' as const,
    pending: false,
    switchingSession: false,
    hasMoreOlder: false,
    loadingOlder: false,
    busyAgents: {},
    ...initial,
  } as unknown as SessionViewState

  const service = {
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    get: () => state,
    inspectCall: () => undefined,
    forkCurrent: async () => 'fork-1',
    loadOlder: async () => false,
    send: async () => undefined,
    cancel: () => undefined,
    flushInbox: async () => true,
    dropInboxItem: async () => true,
    controlGoal: async () => undefined,
    ensureSession: async () => state.agentId,
  } as unknown as SessionViewService

  const update = (patch: Partial<SessionViewState>) => {
    state = { ...state, ...patch } as SessionViewState
    for (const listener of listeners) listener()
  }

  return { service, useSessionView: bindSessionView(service), update, listenerCount: () => listeners.size }
}

describe('PERF-05 chat isolation, hidden HUD guard, and ResizeObserver rAF coalescing', () => {
  it('ChatLiveHud returns null without subscribing or rendering Markdown when not explicitly visible', () => {
    const { service, useSessionView, listenerCount } = makeMutableSessionView()
    const { container } = render(
      createElement(ChatLiveHud, {
        sessionView: service,
        useSessionView,
        renderSlot: () => null,
      }),
    )
    expect(container.innerHTML).toBe('')
    expect(listenerCount()).toBe(0)
  })

  it('ChatNodeList passes useFlushSync: false and overscan: 4 to useCompilerSafeVirtualizer', () => {
    const src = readFileSync(resolve(import.meta.dirname, './thread/chat-node-list.tsx'), 'utf8')
    expect(src).toMatch(/useCompilerSafeVirtualizer[\s\S]*overscan:\s*4[\s\S]*useFlushSync:\s*false/)
  })

  it('useThreadScroll defers ResizeObserver pin() and syncViewport() into coalesced rAF and cancels on cleanup', () => {
    const origRo = globalThis.ResizeObserver
    const origRaf = globalThis.requestAnimationFrame
    const origCancel = globalThis.cancelAnimationFrame

    const roCallbacks: Array<{ target: Element | null; cb: ResizeObserverCallback }> = []
    class MockRO {
      private entry: { target: Element | null; cb: ResizeObserverCallback }
      constructor(cb: ResizeObserverCallback) {
        this.entry = { target: null, cb }
        roCallbacks.push(this.entry)
      }
      observe(target: Element) {
        this.entry.target = target
      }
      unobserve() {}
      disconnect() {}
    }

    const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = []
    let nextRafId = 1
    let cancelledIds: number[] = []
    globalThis.ResizeObserver = MockRO as unknown as typeof ResizeObserver
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.push({ id, cb })
      return id
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => {
      cancelledIds.push(id)
      const idx = rafQueue.findIndex((item) => item.id === id)
      if (idx >= 0) rafQueue.splice(idx, 1)
    }) as typeof cancelAnimationFrame

    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true })
    Object.defineProperty(scroller, 'scrollHeight', { value: 1200, configurable: true })
    scroller.scrollTop = 0

    const root = document.createElement('div')
    const turnEl = document.createElement('div')
    turnEl.setAttribute('data-turn-anchor', 'u-1')
    root.appendChild(turnEl)
    scroller.appendChild(root)
    document.body.appendChild(scroller)

    const { service } = makeMutableSessionView()
    const nodes: ChatNode[] = [{ id: 'u-1', kind: 'user', text: 'hi' }]
    const turns: ChatNode[][] = [nodes]

    const { unmount } = renderHook(() => {
      const [revealStart, setRevealStart] = useState(0)
      const [, setHasMeasuredViewport] = useState(true)
      const hook = useThreadScroll({
        agentId: 'agent-active',
        nodes,
        turns,
        mountedTurns: turns,
        totalTurns: 1,
        revealStart,
        setRevealStart,
        virtualize: false,
        forceVirtualize: false,
        setHasMeasuredViewport,
        pending: true,
        error: null,
        hasMoreOlder: false,
        loadingOlder: false,
        sessionView: service,
      })
      if (!hook.scrollRef.current) hook.scrollRef.current = scroller
      if (!hook.rootRef.current) hook.rootRef.current = root
      return hook
    })

    try {
      const rootRo = roCallbacks.find((entry) => entry.target === root)
      const parentRo = roCallbacks.find((entry) => entry.target === scroller)
      expect(rootRo).toBeTruthy()
      expect(parentRo).toBeTruthy()

      // Clear any previous minHeight to test synchronous mutation inside RO callback
      turnEl.style.minHeight = ''
      scroller.scrollTop = 100

      // Fire root ResizeObserver 3 times in the same turn: MUST NOT synchronously write style.minHeight or scrollTop
      act(() => {
        rootRo!.cb([], {} as ResizeObserver)
        rootRo!.cb([], {} as ResizeObserver)
        rootRo!.cb([], {} as ResizeObserver)
      })
      expect(turnEl.style.minHeight).toBe('')
      expect(scroller.scrollTop).toBe(100)
      // All 3 observer deliveries coalesced into 1 rAF
      expect(rafQueue.length).toBe(1)

      // Fire parent ResizeObserver 2 times: coalesces into 1 additional rAF
      act(() => {
        parentRo!.cb([], {} as ResizeObserver)
        parentRo!.cb([], {} as ResizeObserver)
      })
      expect(rafQueue.length).toBe(2)

      // Execute pending rAFs -> now layout writes apply
      act(() => {
        while (rafQueue.length > 0) {
          rafQueue.shift()?.cb(16)
        }
      })
      expect(turnEl.style.minHeight).toBe('600px')

      // Schedule another rAF and unmount -> cleanup cancels pending rAF
      act(() => {
        rootRo!.cb([], {} as ResizeObserver)
      })
      expect(rafQueue.length).toBe(1)
      const pendingId = rafQueue[0]!.id
      unmount()
      expect(cancelledIds).toContain(pendingId)
      expect(rafQueue.length).toBe(0)
    } finally {
      scroller.remove()
      globalThis.ResizeObserver = origRo
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancel
    }
  })

  it('isolates ChatThread, LazyChatComposerShell, and ComposerModelMenu from unrelated background agent updates and sessions[] clones', () => {
    const { service, useSessionView, update } = makeMutableSessionView()
    let threadRenders = 0
    let composerShellRenders = 0
    let modelMenuRenders = 0

    const models: ComposerModelOption[] = [
      { id: 'deepseek:deepseek-v4', label: 'DeepSeek V4', provider: 'deepseek', endpointId: 'deepseek', model: 'deepseek-v4' },
    ]

    render(
      <MemoryRouter>
        <Profiler
          id="thread"
          onRender={() => {
            threadRenders += 1
          }}
        >
          <ChatThread sessionView={service} useSessionView={useSessionView} renderSlot={() => null} />
        </Profiler>
        <Profiler
          id="composer-shell"
          onRender={() => {
            composerShellRenders += 1
          }}
        >
          <LazyChatComposerShell sessionView={service} useSessionView={useSessionView} renderSlot={() => null} />
        </Profiler>
        <Profiler
          id="model-menu"
          onRender={() => {
            modelMenuRenders += 1
          }}
        >
          <ComposerModelMenu
            models={models}
            current={models[0]!}
            endpointLabels={{ deepseek: 'DeepSeek' }}
            mode={{ thinking: 'disabled', speed: 'slow', effort: 'high', context: '200k' }}
            capabilities={inferModelCapabilities('deepseek-v4', 'deepseek')}
            agentId="agent-active"
            onSelect={() => undefined}
            onMode={() => undefined}
            onAddModels={() => undefined}
          />
        </Profiler>
      </MemoryRouter>,
    )

    const baseThread = threadRenders
    const baseShell = composerShellRenders
    const baseMenu = modelMenuRenders

    // 1) 20 unrelated background agents emit status updates -> ZERO re-renders
    act(() => {
      for (let i = 1; i <= 20; i += 1) {
        applyHostAgentState({
          agentId: `agent-bg-${i}`,
          revision: i,
          state: i % 2 === 0 ? 'working' : 'idle',
          step: i,
          engine: { kind: 'native' },
          updatedAt: 1000 + i,
        })
      }
    })
    expect(threadRenders).toBe(baseThread)
    expect(composerShellRenders).toBe(baseShell)
    expect(modelMenuRenders).toBe(baseMenu)

    // 2) sessions[] array is cloned with updated background agent entries -> ChatThread & LazyChatComposerShell ZERO re-renders
    act(() => {
      const currentSessions = service.get().sessions
      const cloned: SessionListItem[] = [
        currentSessions[0]!,
        { id: 'agent-bg-1', title: 'Background 1 updated', eventCount: 99, updatedAt: 9999, runtime: 'native' },
        { id: 'agent-bg-2', title: 'Background 2', eventCount: 3, updatedAt: 9998, runtime: 'acp' },
      ]
      update({ sessions: cloned })
    })
    expect(threadRenders).toBe(baseThread)
    expect(composerShellRenders).toBe(baseShell)

    // 3) Active agent transitions idle -> working -> ChatThread and LazyChatComposerShell DO update, ComposerModelMenu stays isolated
    act(() => {
      applyHostAgentState({
        agentId: 'agent-active',
        revision: 1,
        state: 'working',
        step: 1,
        engine: { kind: 'native' },
        updatedAt: 2000,
      })
    })
    expect(threadRenders).toBeGreaterThan(baseThread)
    expect(composerShellRenders).toBeGreaterThan(baseShell)
    expect(modelMenuRenders).toBe(baseMenu)

    // 4) Subsequent step ticks on active agent while still working/native -> ZERO extra re-renders on ChatThread & ComposerModelMenu
    const afterStartThread = threadRenders
    act(() => {
      applyHostAgentState({
        agentId: 'agent-active',
        revision: 2,
        state: 'working',
        step: 2,
        engine: { kind: 'native' },
        updatedAt: 2001,
      })
      applyHostAgentState({
        agentId: 'agent-active',
        revision: 3,
        state: 'working',
        step: 3,
        engine: { kind: 'native' },
        updatedAt: 2002,
      })
    })
    expect(threadRenders).toBe(afterStartThread)
    expect(modelMenuRenders).toBe(baseMenu)
  })
})
