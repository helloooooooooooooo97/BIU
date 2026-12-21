import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import {
  applyHostAgentState,
  clearAgentStatusesForTests,
} from '@biu/web-client/agent-status'
import { bindSessionView, type SessionViewService } from '@biu/web-session-view'
import { LazyChatComposerShell } from './composer-lazy-shell.tsx'

function makeSessionFixture(overrides: Partial<{ agentId: string | null }> = {}) {
  const agentId = overrides.agentId ?? 's-lazy-1'
  const state = {
    agentId,
    sessions: [{ id: agentId || 's-lazy-1', title: 'Test', eventCount: 0, updatedAt: 1 }],
    events: [],
    nodes: [],
    trajectory: [],
    view: 'chat' as const,
    inbox: [],
    agentStates: {},
    approvalMode: 'auto' as const,
    approvals: [],
    hasMoreOlder: false,
    loadingOlder: false,
    trajectoryHasMore: false,
    trajectoryLoading: false,
    totalTurns: 0,
    switchingSession: false,
    inspectorReady: false,
  }
  const source = {
    subscribe: () => () => {},
    get: () => state,
    send: async () => {},
    cancel: () => {},
    flushInbox: () => {},
    dropInboxItem: () => {},
    controlGoal: () => {},
    ensureSession: async () => agentId || 's-lazy-1',
  } as unknown as SessionViewService
  return { source, useSessionView: bindSessionView(source) }
}

describe('LazyChatComposerShell', () => {
  beforeEach(() => {
    localStorage.clear()
    clearAgentStatusesForTests()
  })

  afterEach(() => {
    cleanup()
    clearAgentStatusesForTests()
    localStorage.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('renders lightweight composer shell without hydrating Tiptap on idle cold boot', () => {
    const { source, useSessionView } = makeSessionFixture()
    const view = render(
      <MemoryRouter>
        <LazyChatComposerShell sessionView={source} useSessionView={useSessionView} renderSlot={() => null} />
      </MemoryRouter>,
    )
    const shell = view.getByTestId('composer-lazy-shell')
    assert.ok(shell)
    assert.ok(view.getByLabelText('输入消息'))
    const row = shell.querySelector('.composer-pill-row')
    assert.ok(row, 'lazy shell must use .composer-pill-row grid container to match full ChatComposer')
    assert.equal(shell.querySelector('.composer-row'), null)
    const plus = row.querySelector('.composer-plus')
    assert.equal(plus?.parentElement, row, 'lazy shell must reserve the left plus grid area')
    const editor = row.querySelector('.composer-editor')
    assert.equal(editor?.parentElement, row)
    assert.ok(
      editor?.querySelector('input.composer-tiptap.composer-lazy-input'),
      'lazy shell input must sit inside .composer-editor with .composer-tiptap typography',
    )
    const right = row.querySelector('.composer-pill-right')
    assert.equal(right?.parentElement, row)
    assert.ok(
      right?.querySelector('[data-testid="composer-model-trigger"]'),
      'lazy shell must render model trigger button immediately without requiring input focus',
    )
    assert.ok(
      right?.querySelector('[data-biu-official-avatar="brand-mark"]'),
      'native lazy shell model trigger must render BIU round blue logo',
    )
    assert.ok(
      right?.querySelector('.composer-send'),
      'lazy shell send button must sit inside .composer-pill-right grid area',
    )
  })

  it('renders ACP CLI icon and model name immediately in lazy shell before clicking input', () => {
    const state = {
      agentId: 's-acp-lazy',
      sessions: [
        {
          id: 's-acp-lazy',
          title: 'ACP',
          eventCount: 1,
          updatedAt: 1,
          runtime: 'acp' as const,
          acp: {
            preset: 'agy',
            command: 'agy',
            args: ['acp'],
            configOptions: { model: 'gemini-4-neon', thought_level: 'high' },
          },
        },
      ],
      events: [],
      nodes: [],
      trajectory: [],
      view: 'chat' as const,
      inbox: [],
      agentStates: {},
      approvalMode: 'auto' as const,
      approvals: [],
      hasMoreOlder: false,
      loadingOlder: false,
      trajectoryHasMore: false,
      trajectoryLoading: false,
      totalTurns: 0,
      switchingSession: false,
      inspectorReady: false,
    }
    const source = {
      subscribe: () => () => {},
      get: () => state,
      send: async () => {},
      cancel: () => {},
      flushInbox: () => {},
      dropInboxItem: () => {},
      controlGoal: () => {},
      ensureSession: async () => 's-acp-lazy',
    } as unknown as SessionViewService
    const useSessionView = bindSessionView(source)
    const view = render(
      <MemoryRouter>
        <LazyChatComposerShell sessionView={source} useSessionView={useSessionView} renderSlot={() => null} />
      </MemoryRouter>,
    )
    const trigger = view.getByTestId('composer-model-trigger')
    assert.ok(trigger.querySelector('[data-acp-icon="agy"]'))
    assert.match(trigger.textContent ?? '', /Gemini Neon · High/)
  })

  it('triggers hydration when user focuses or clicks the shell, or on biu:composer-focus event', () => {
    const { source, useSessionView } = makeSessionFixture()
    const view = render(
      <MemoryRouter>
        <LazyChatComposerShell sessionView={source} useSessionView={useSessionView} renderSlot={() => null} />
      </MemoryRouter>,
    )
    const input = view.getByLabelText('输入消息')
    fireEvent.focus(input)
    emitAppEvent('biu:composer-focus', undefined)
    assert.ok(view.container.querySelector('.composer-stack'))
  })

  it('does not read localStorage for stored drafts on re-renders after hydration', () => {
    applyHostAgentState({
      agentId: 's-lazy-1',
      revision: 1,
      state: 'working',
      engine: { kind: 'native' },
      updatedAt: 100,
    })
    const { source, useSessionView } = makeSessionFixture()
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem')
    const view = render(
      <MemoryRouter>
        <LazyChatComposerShell sessionView={source} useSessionView={useSessionView} renderSlot={() => null} />
      </MemoryRouter>,
    )
    getItemSpy.mockClear()
    view.rerender(
      <MemoryRouter>
        <LazyChatComposerShell sessionView={source} useSessionView={useSessionView} renderSlot={() => null} />
      </MemoryRouter>,
    )
    const draftReads = getItemSpy.mock.calls.filter(([key]) => key === 'chat.draft')
    assert.equal(draftReads.length, 0)
    getItemSpy.mockRestore()
  })

  it('renders disabled takeover pill on unhydrated lazy shell and releases atomically via POST /api/agents/:id/engine', async () => {
    const engineCalls: Array<{ url: string; body: unknown }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const body = init?.body ? JSON.parse(String(init.body)) : undefined
        if (url.includes('/engine')) {
          engineCalls.push({ url, body })
          return new Response(
            JSON.stringify({
              ok: true,
              agentId: 's-lazy-1',
              agentState: {
                agentId: 's-lazy-1',
                revision: 2,
                state: 'idle',
                engine: { kind: 'native' },
                updatedAt: 200,
              },
              config: null,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({}), { status: 200 })
      }),
    )

    const focused: Array<Record<string, unknown>> = []
    const offFocus = onAppEvent('biu:focus-terminal-tab', (detail) =>
      focused.push(detail as Record<string, unknown>),
    )
    try {
      applyHostAgentState({
        agentId: 's-lazy-1',
        revision: 1,
        state: 'idle',
        engine: {
          kind: 'terminal-cli',
          terminal: {
            cliId: 'claude-code',
            terminalSessionId: 'term-lazy-1',
            fallbackKind: 'native',
          },
        },
        updatedAt: 100,
      })
      const { source, useSessionView } = makeSessionFixture({ agentId: 's-lazy-1' })
      const view = render(
        <MemoryRouter>
          <LazyChatComposerShell sessionView={source} useSessionView={useSessionView} renderSlot={() => null} />
        </MemoryRouter>,
      )

      const banner = view.getByTestId('composer-takeover')
      assert.ok(banner.classList.contains('composer-pill'))
      assert.ok(banner.classList.contains('is-takeover'))
      assert.equal(banner.getAttribute('aria-disabled'), 'true')
      assert.equal(banner.getAttribute('data-cli-id'), 'claude-code')
      assert.equal(view.queryByTestId('composer-lazy-shell'), null)

      fireEvent.click(view.getByTestId('composer-takeover-focus'))
      assert.deepEqual(focused, [{ paneId: 'terminal::term-lazy-1' }])
      assert.equal(engineCalls.length, 0)

      // Release requires explicit confirmation dialog before calling POST /api/agents/:id/engine
      fireEvent.click(view.getByTestId('composer-takeover-release'))
      const dialog = view.getByTestId('composer-takeover-release-confirm')
      assert.equal(engineCalls.length, 0)
      fireEvent.click(within(dialog).getByRole('button', { name: '停止并切回 Web' }))

      await waitFor(() => {
        assert.equal(engineCalls.length, 1)
        assert.equal(Boolean(view.queryByTestId('composer-takeover')), false)
      })
      assert.deepEqual(engineCalls[0]?.body, { kind: 'release-terminal' })
      assert.ok(view.getByTestId('composer-lazy-shell'))

      // Takeover for another agent leaves this agent's lazy shell unlocked
      act(() => {
        applyHostAgentState({
          agentId: 'other-agent',
          revision: 1,
          state: 'idle',
          engine: {
            kind: 'terminal-cli',
            terminal: {
              cliId: 'codex',
              terminalSessionId: 'term-other',
              fallbackKind: 'native',
            },
          },
          updatedAt: 300,
        })
      })
      assert.equal(view.queryByTestId('composer-takeover'), null)
      assert.ok(view.getByTestId('composer-lazy-shell'))
    } finally {
      offFocus()
    }
  })
})
