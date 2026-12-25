/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { Context } from 'cordis'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { cleanup, fireEvent, render, within } from '@testing-library/react'
import * as slotsPlugin from '@biu/web-slots'
import { onAppEvent } from '@biu/web-client/app-events'
import {
  clearChatInlineTerminals,
  closeChatInlineTerminal,
  openChatInlineTerminalSession,
} from '@biu/web-client/chat-terminal-mode'
import type { SessionViewService, SessionViewState } from '@biu/web-session-view'
import { SessionRecordChat } from './sessions-chrome.tsx'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeSessionView(): SessionViewService {
  const state = {
    agentId: 'agent-main',
    sessions: [
      { id: 'agent-a', title: 'Agent A', updatedAt: 10 },
      { id: 'agent-b', title: 'Agent B', updatedAt: 20 },
    ],
    nodes: [],
    trajectory: [],
    inbox: [],
    approvals: [],
    approvalMode: 'auto',
    pending: false,
  } as unknown as SessionViewState
  return {
    get: () => state,
    subscribe: () => () => undefined,
    load: async () => undefined,
    setApprovalMode: async () => undefined,
    decideApproval: async () => undefined,
  } as unknown as SessionViewService
}

describe('Chat inline terminal integration in split / embedded chat panes', () => {
  beforeEach(() => {
    localStorage.clear()
    clearChatInlineTerminals()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/db/saved-views?path=%2Fagents')) {
          return jsonResponse({
            views: [{ id: 'all', name: '全部代理', locked: false, viewRole: 'owner', recordTemplates: [] }],
          })
        }
        if (url.includes('/api/agents/')) {
          return jsonResponse({ events: [] })
        }
        return jsonResponse({ agentMode: 'standard', configured: true, toolCatalog: [] })
      }),
    )
  })

  afterEach(() => {
    cleanup()
    clearChatInlineTerminals()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('switches a chat pane inline to terminal mode on dock-open-terminal click, isolates split panes by agentId, and returns to chat', async () => {
    const ctx = new Context()
    await ctx.plugin(slotsPlugin)
    ctx.slots.fill('root', () => null, {
      children: {
        'header-tools': { kind: 'list' },
        'chat-inline-terminal': { kind: 'single' },
      },
    })
    ctx.slots.place(
      'chat-inline-terminal',
      (props: Record<string, unknown>) =>
        createElement(
          'div',
          {
            'data-testid': `inline-term-slot-${String(props.agentId)}`,
            'data-pane-id': String(props.paneId),
          },
          createElement(
            'button',
            {
              type: 'button',
              'data-testid': `inline-term-back-${String(props.agentId)}`,
              onClick: () => {
                if (typeof props.onBackToChat === 'function') {
                  ;(props.onBackToChat as () => void)()
                } else {
                  closeChatInlineTerminal(String(props.agentId))
                }
              },
            },
            '返回聊天',
          ),
        ),
      { key: 'chat-inline-terminal', order: 10 },
    )

    const workbenchEvents: unknown[] = []
    const offWorkbench = onAppEvent('biu:open-terminal-tab', (d) => workbenchEvents.push(d))
    const offChatTerm = onAppEvent('biu:open-chat-terminal', (detail) => {
      if (!detail?.agentId) return
      openChatInlineTerminalSession({
        agentId: detail.agentId,
        paneId: `terminal::agent-${detail.agentId}`,
        cliId: detail.cliId,
        cwd: detail.cwd,
        title: detail.title,
      })
    })

    try {
      const service = makeSessionView()
      const view = render(
        <MemoryRouter>
          <div data-testid="pane-a">
            <SessionRecordChat
              record={{ id: 'agent-a', title: 'Agent A' }}
              field="events"
              spec={{ type: 'file', label: '会话' }}
              value={[]}
              sessionView={service}
              slots={ctx.slots}
            />
          </div>
          <div data-testid="pane-b">
            <SessionRecordChat
              record={{ id: 'agent-b', title: 'Agent B' }}
              field="events"
              spec={{ type: 'file', label: '会话' }}
              value={[]}
              sessionView={service}
              slots={ctx.slots}
            />
          </div>
        </MemoryRouter>,
      )

      const paneA = view.getByTestId('pane-a')
      const paneB = view.getByTestId('pane-b')

      // Both panes start in chat mode
      assert.ok(within(paneA).getByTestId('dock-open-terminal'))
      assert.ok(within(paneB).getByTestId('dock-open-terminal'))

      // Click dock-open-terminal in pane A -> pane A switches to inline terminal, pane B stays in chat mode
      fireEvent.click(within(paneA).getByTestId('dock-open-terminal'))
      assert.equal(workbenchEvents.length, 0)
      assert.ok(within(paneA).getByTestId('inline-term-slot-agent-a'))
      assert.equal(within(paneA).queryByTestId('dock-open-terminal'), null)
      assert.equal(within(paneB).queryByTestId('inline-term-slot-agent-b'), null)
      assert.ok(within(paneB).getByTestId('dock-open-terminal'))

      // Click dock-open-terminal in pane B -> pane B switches to its own inline terminal
      fireEvent.click(within(paneB).getByTestId('dock-open-terminal'))
      assert.ok(within(paneA).getByTestId('inline-term-slot-agent-a'))
      assert.ok(within(paneB).getByTestId('inline-term-slot-agent-b'))

      // Click "返回聊天" in pane A -> pane A returns to chat while pane B remains in terminal mode
      fireEvent.click(within(paneA).getByTestId('inline-term-back-agent-a'))
      assert.equal(within(paneA).queryByTestId('inline-term-slot-agent-a'), null)
      assert.ok(within(paneA).getByTestId('dock-open-terminal'))
      assert.ok(within(paneB).getByTestId('inline-term-slot-agent-b'))
    } finally {
      offWorkbench()
      offChatTerm()
    }
  })
})
