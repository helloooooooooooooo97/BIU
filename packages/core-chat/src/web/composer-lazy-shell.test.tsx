import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { emitAppEvent } from '@biu/web-client/app-events'
import { bindSessionView, type SessionViewService } from '@biu/web-session-view'
import { LazyChatComposerShell } from './composer-lazy-shell.tsx'

function makeSessionFixture(overrides: Partial<{ pending: boolean; agentId: string | null }> = {}) {
  const state = {
    agentId: overrides.agentId ?? 's-lazy-1',
    sessions: [{ id: 's-lazy-1', title: 'Test', eventCount: 0, updatedAt: 1 }],
    events: [],
    nodes: [],
    trajectory: [],
    view: 'chat' as const,
    agentStatus: 'idle' as const,
    pending: overrides.pending ?? false,
    inbox: [],
    busyAgents: {},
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
    ensureSession: async () => 's-lazy-1',
  } as unknown as SessionViewService
  return { source, useSessionView: bindSessionView(source) }
}

describe('LazyChatComposerShell', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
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
      agentStatus: 'idle' as const,
      pending: false,
      inbox: [],
      busyAgents: {},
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
    // Emitting focus event is also safe after hydration starts
    emitAppEvent('biu:composer-focus', undefined)
    assert.ok(view.container.querySelector('.composer-stack'))
  })

  it('does not read localStorage for stored drafts on re-renders after hydration', () => {
    const { source, useSessionView } = makeSessionFixture({ pending: true })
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
})
