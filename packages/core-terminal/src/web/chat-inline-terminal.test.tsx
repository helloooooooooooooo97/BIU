/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as slotsPlugin from '@biu/web-slots'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import {
  applyHostAgentState,
  type HostAgentStateSnapshot,
} from '@biu/web-client/agent-status'
import {
  clearChatInlineTerminals,
  closeChatInlineTerminal,
  getChatInlineTerminal,
  isChatInlineTerminalActive,
} from '@biu/web-client/chat-terminal-mode'

vi.mock('./terminal-canvas.tsx', () => ({
  TerminalCanvas: (props: {
    sessionId: string
    active: boolean
    cliId?: string
    cwd?: string
    agentId?: string
    launchSeq?: number
    onStateChange?: (state: string) => void
  }) => {
    return (
      <div
        data-testid="mock-terminal-canvas"
        data-session-id={props.sessionId}
        data-active={String(props.active)}
        data-cli-id={props.cliId ?? ''}
        data-cwd={props.cwd ?? ''}
        data-agent-id={props.agentId ?? ''}
        data-launch-seq={String(props.launchSeq ?? 0)}
      />
    )
  },
}))

import * as coreTerminalWeb from './index.tsx'
import { ChatInlineTerminalPane } from './chat-inline-terminal-pane.tsx'
import { getTerminalPaneMeta } from './terminal-store.ts'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('Chat inline terminal mode (core-terminal)', () => {
  let ctx: Context
  let disposeTerminalPlugin: (() => void) | undefined
  let engineSwitchCalls: Array<{ url: string; body: Record<string, unknown> }>

  beforeEach(async () => {
    localStorage.clear()
    clearChatInlineTerminals()
    engineSwitchCalls = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        if (url.includes('/api/terminal/status')) {
          return jsonResponse({ supported: true, platform: 'darwin' })
        }
        if (url.includes('/api/terminal/sessions') && method === 'GET') {
          return jsonResponse({ sessions: [] })
        }
        if (url.includes('/api/agents/') && url.endsWith('/engine') && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          engineSwitchCalls.push({ url, body })
          const match = url.match(/\/api\/agents\/([^/]+)\/engine$/)
          const agentId = decodeURIComponent(match?.[1] ?? 'agent-1')
          if (body.kind === 'terminal-cli') {
            const sid = `term-${agentId}-${String(body.cliId ?? 'cli')}`
            const snapshot: HostAgentStateSnapshot = {
              agentId,
              revision: 10,
              state: 'idle',
              engine: {
                kind: 'terminal-cli',
                terminal: {
                  cliId: String(body.cliId ?? 'claude-code'),
                  terminalSessionId: sid,
                  fallbackKind: 'acp',
                },
              },
              updatedAt: Date.now(),
            }
            applyHostAgentState(snapshot, { title: String(body.title ?? 'Agent') })
            return jsonResponse({
              ok: true,
              terminalSessionId: sid,
              terminalSession: {
                sessionId: sid,
                cliId: String(body.cliId ?? 'claude-code'),
                title: String(body.title ?? 'Agent'),
                cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
              },
              agentState: snapshot,
            })
          }
          const released: HostAgentStateSnapshot = {
            agentId,
            revision: 11,
            state: 'idle',
            engine: { kind: 'native' },
            updatedAt: Date.now(),
          }
          applyHostAgentState(released)
          return jsonResponse({ ok: true, agentState: released })
        }
        return jsonResponse({ ok: true })
      }),
    )

    ctx = new Context()
    await ctx.plugin(slotsPlugin)
    ctx.slots.fill('root', () => null, {
      children: {
        'workbench-tabs': { kind: 'list' },
        'chat-inline-terminal': { kind: 'single' },
      },
    })
    const fork = ctx.plugin(coreTerminalWeb)
    disposeTerminalPlugin = () => fork.dispose()
  })

  afterEach(async () => {
    cleanup()
    disposeTerminalPlugin?.()
    disposeTerminalPlugin = undefined
    clearChatInlineTerminals()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  test('biu:open-chat-terminal activates inline terminal mode without opening right workbench, and re-entering reuses PTY session', async () => {
    const workbenchOpened: unknown[] = []
    const workbenchTabs: unknown[] = []
    const offOpen = onAppEvent('biu:workbench-open', (d) => workbenchOpened.push(d))
    const offTab = onAppEvent('biu:workbench-tab', (d) => workbenchTabs.push(d))
    try {
      emitAppEvent('biu:open-chat-terminal', {
        cliId: 'biu',
        mode: 'interactive',
        cwd: '/workspace/demo',
        title: 'Demo Agent',
        initialCommand: 'biu attach agent-native',
        agentId: 'agent-native',
      })

      await waitFor(() => {
        expect(isChatInlineTerminalActive('agent-native')).toBe(true)
      })
      expect(workbenchOpened).toHaveLength(0)
      expect(workbenchTabs).toHaveLength(0)

      const inline = getChatInlineTerminal('agent-native')!
      assert.equal(inline.paneId, 'terminal::agent-agent-native')
      assert.equal(inline.cliId, 'biu')
      assert.equal(inline.cwd, '/workspace/demo')

      const firstMeta = getTerminalPaneMeta(inline.paneId)!
      const firstLaunchSeq = firstMeta.launchSeq
      assert.equal(firstMeta.pendingCommand, 'biu attach agent-native')

      // Slot is registered and renders ChatInlineTerminalPane
      const slotEntries = ctx.slots.list('chat-inline-terminal')
      assert.equal(slotEntries.length, 1)

      // Return to chat keeps session metadata intact, only sets active=false
      closeChatInlineTerminal('agent-native')
      assert.equal(isChatInlineTerminalActive('agent-native'), false)
      assert.equal(getChatInlineTerminal('agent-native')?.paneId, 'terminal::agent-agent-native')

      // Re-opening inline terminal re-activates without bumping launchSeq
      emitAppEvent('biu:open-chat-terminal', {
        cliId: 'biu',
        mode: 'interactive',
        cwd: '/workspace/demo',
        title: 'Demo Agent',
        initialCommand: 'biu attach agent-native',
        agentId: 'agent-native',
      })
      await waitFor(() => {
        expect(isChatInlineTerminalActive('agent-native')).toBe(true)
      })
      assert.equal(getTerminalPaneMeta(inline.paneId)?.launchSeq, firstLaunchSeq)
      expect(workbenchOpened).toHaveLength(0)
      expect(workbenchTabs).toHaveLength(0)
    } finally {
      offOpen()
      offTab()
    }
  })

  test('external CLI via biu:open-chat-terminal provisions takeover inline, biu:focus-terminal-tab recalls inline instead of right workbench, and release exits inline mode', async () => {
    const workbenchOpened: unknown[] = []
    const workbenchTabs: unknown[] = []
    const offOpen = onAppEvent('biu:workbench-open', (d) => workbenchOpened.push(d))
    const offTab = onAppEvent('biu:workbench-tab', (d) => workbenchTabs.push(d))
    try {
      emitAppEvent('biu:open-chat-terminal', {
        cliId: 'claude-code',
        mode: 'interactive',
        cwd: '/workspace/acp',
        title: 'Claude Agent',
        agentId: 'agent-acp',
      })

      await waitFor(() => {
        expect(isChatInlineTerminalActive('agent-acp')).toBe(true)
      })
      assert.equal(engineSwitchCalls.length, 1)
      assert.deepEqual(engineSwitchCalls[0]?.body, {
        kind: 'terminal-cli',
        cliId: 'claude-code',
        cwd: '/workspace/acp',
        title: 'Claude Agent',
      })
      expect(workbenchOpened).toHaveLength(0)
      expect(workbenchTabs).toHaveLength(0)

      const inline = getChatInlineTerminal('agent-acp')!
      assert.equal(inline.paneId, 'terminal::term-agent-acp-claude-code')

      // Render ChatInlineTerminalPane and click "返回聊天"
      const view = render(
        <ChatInlineTerminalPane
          paneId={inline.paneId}
          agentId="agent-acp"
          active={true}
          focused={true}
        />,
      )
      expect(view.getByTestId('mock-terminal-canvas').getAttribute('data-session-id')).toBe(
        'term-agent-acp-claude-code',
      )
      fireEvent.click(view.getByTestId('chat-inline-terminal-back'))
      assert.equal(isChatInlineTerminalActive('agent-acp'), false)

      // Clicking "打开终端" in composer takeover bar emits biu:focus-terminal-tab -> recalls inline mode, NOT right workbench
      emitAppEvent('biu:focus-terminal-tab', { paneId: inline.paneId })
      assert.equal(isChatInlineTerminalActive('agent-acp'), true)
      expect(workbenchOpened).toHaveLength(0)
      expect(workbenchTabs).toHaveLength(0)

      // Clicking "切回 Web" opens confirmation dialog and releases terminal
      fireEvent.click(view.getByTestId('chat-inline-terminal-release'))
      const dialog = await screen.findByTestId('chat-inline-terminal-release-confirm')
      fireEvent.click(within(dialog).getByRole('button', { name: '停止并切回 Web' }))

      await waitFor(() => {
        assert.equal(engineSwitchCalls.length, 2)
        assert.equal(getChatInlineTerminal('agent-acp'), null)
      })
      assert.deepEqual(engineSwitchCalls[1]?.body, { kind: 'release-terminal' })
    } finally {
      offOpen()
      offTab()
    }
  })

  test('right workbench terminal (biu:open-terminal-tab & biu:focus-terminal-tab) still opens right workbench as before', async () => {
    const workbenchOpened: unknown[] = []
    const workbenchTabs: Array<{ tabId?: string }> = []
    const offOpen = onAppEvent('biu:workbench-open', (d) => workbenchOpened.push(d))
    const offTab = onAppEvent('biu:workbench-tab', (d) => workbenchTabs.push((d ?? {}) as { tabId?: string }))
    try {
      emitAppEvent('biu:open-terminal-tab', {
        mode: 'shell',
        cwd: '/workspace/shell',
        title: 'Shell',
      })

      await waitFor(() => {
        expect(workbenchOpened.length).toBeGreaterThanOrEqual(1)
        expect(workbenchTabs.length).toBeGreaterThanOrEqual(1)
      })
      const paneId = workbenchTabs[0]!.tabId!
      assert.ok(paneId.startsWith('terminal::'))

      const prevCount = workbenchTabs.length
      emitAppEvent('biu:focus-terminal-tab', { paneId })
      assert.equal(workbenchTabs.length, prevCount + 1)
    } finally {
      offOpen()
      offTab()
    }
  })

  test('Host agent/state transition away from terminal-cli exits inline terminal mode for that agent only', async () => {
    emitAppEvent('biu:open-chat-terminal', {
      cliId: 'claude-code',
      mode: 'interactive',
      agentId: 'agent-1',
    })
    emitAppEvent('biu:open-chat-terminal', {
      cliId: 'biu',
      mode: 'interactive',
      initialCommand: 'biu attach agent-2',
      agentId: 'agent-2',
    })

    await waitFor(() => {
      expect(isChatInlineTerminalActive('agent-1')).toBe(true)
      expect(isChatInlineTerminalActive('agent-2')).toBe(true)
    })

    act(() => {
      applyHostAgentState({
        agentId: 'agent-1',
        revision: 99,
        state: 'idle',
        engine: { kind: 'native' },
        updatedAt: Date.now(),
      })
    })

    await waitFor(() => {
      assert.equal(getChatInlineTerminal('agent-1'), null)
    })
    assert.equal(isChatInlineTerminalActive('agent-2'), true)
  })
})
