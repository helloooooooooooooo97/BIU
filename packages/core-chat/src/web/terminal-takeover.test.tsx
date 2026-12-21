/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { MemoryRouter } from 'react-router-dom'
import { onAppEvent } from '@biu/web-client/app-events'
import {
  applyHostAgentState,
  clearAgentStatusesForTests,
  type HostAgentStateSnapshot,
} from '@biu/web-client/agent-status'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { inferModelCapabilities } from '../shared/model-catalog.ts'
import { resetChatConfigGet } from './chat-config.ts'
import { EmbeddedChatComposer, type ChatComposerTarget } from './composer.tsx'
import { ComposerModelMenu, type ComposerModelOption } from './composer-model-menu.tsx'

let engineSwitchCalls: Array<{ url: string; body: unknown }> = []

beforeEach(() => {
  localStorage.clear()
  resetChatConfigGet()
  clearAgentStatusesForTests()
  engineSwitchCalls = []
  const rect = () => ({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) })
  if (typeof Range !== 'undefined' && !Range.prototype.getClientRects) {
    Range.prototype.getClientRects = (() => [rect()]) as unknown as Range['getClientRects']
    Range.prototype.getBoundingClientRect = rect as unknown as Range['getBoundingClientRect']
  }
  if (typeof Element !== 'undefined' && !Element.prototype.getClientRects) {
    Element.prototype.getClientRects = (() => [rect()]) as unknown as Element['getClientRects']
  }
  if (typeof Text !== 'undefined' && !(Text.prototype as unknown as { getClientRects?: unknown }).getClientRects) {
    ;(Text.prototype as unknown as { getClientRects: unknown }).getClientRects = () => [rect()]
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/chat/config')) {
        return new Response(
          JSON.stringify({
            agentMode: 'standard',
            provider: 'deepseek',
            model: 'deepseek-v4',
            toolCatalog: [],
            providers: { deepseek: { configured: true } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/engine')) {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined
        engineSwitchCalls.push({ url, body })
        const agentId = url.split('/api/agents/')[1]?.split('/')[0] ?? 'agent-a'
        return new Response(
          JSON.stringify({
            ok: true,
            agentId,
            agentState: {
              agentId,
              revision: 99,
              state: 'idle',
              engine: { kind: 'native' },
              updatedAt: Date.now(),
            },
            config: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 })
    }),
  )
})

afterEach(() => {
  cleanup()
  clearAgentStatusesForTests()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function makeTarget(
  agentId: string,
  sent: string[] = [],
  overrides: Partial<ChatComposerTarget> = {},
): ChatComposerTarget {
  return {
    agentId,
    pending: false,
    inbox: [],
    send: async (text) => {
      sent.push(text)
    },
    cancel: async () => undefined,
    flushInbox: async () => true,
    dropInboxItem: async () => true,
    controlGoal: async () => undefined,
    ensureSession: async () => agentId,
    ...overrides,
  }
}

function renderComposer(agentId: string, sent: string[] = [], overrides: Partial<ChatComposerTarget> = {}) {
  return render(
    <MemoryRouter initialEntries={[`/agents/${agentId}`]}>
      <EmbeddedChatComposer target={makeTarget(agentId, sent, overrides)} />
    </MemoryRouter>,
  )
}

function terminalStateFor(
  agentId: string,
  opts: { sessionId?: string; cliId?: string; revision?: number; state?: HostAgentStateSnapshot['state'] } = {},
): HostAgentStateSnapshot {
  return {
    agentId,
    revision: opts.revision ?? 1,
    state: opts.state ?? 'working',
    engine: {
      kind: 'terminal-cli',
      terminal: {
        cliId: opts.cliId ?? 'agy',
        terminalSessionId: opts.sessionId ?? `agent-${agentId}`,
        fallbackKind: 'native',
      },
    },
    updatedAt: 1000,
  }
}

test('active terminal-cli engine locks composer, hides inbox steer/flush, recalls terminal, and releases atomically via POST /api/agents/:id/engine', async () => {
  const focused: Array<Record<string, unknown>> = []
  const offFocus = onAppEvent('biu:focus-terminal-tab', (p) => focused.push(p as Record<string, unknown>))
  try {
    applyHostAgentState(terminalStateFor('agent-a'), { title: 'My agent' })
    renderComposer('agent-a', [], {
      inbox: [{ id: 'q-1', kind: 'inject', text: 'Queued message' }],
    })

    const banner = await screen.findByTestId('composer-takeover')
    assert.ok(banner.classList.contains('composer-pill'))
    assert.ok(banner.classList.contains('is-takeover'))
    assert.equal(banner.getAttribute('aria-disabled'), 'true')
    assert.ok(banner.textContent?.includes('Antigravity CLI 终端正在接管此会话'))
    assert.equal(screen.queryByRole('textbox', { name: '会话输入' }), null)
    assert.equal(document.querySelector('form.composer-pill'), null)
    assert.equal(document.querySelector('.composer-send'), null)
    assert.equal(document.querySelector('.composer-inbox'), null)
    assert.equal(screen.queryByTestId('composer-inbox-steer'), null)

    // Secondary "打开终端" button recalls / focuses the terminal pane
    const openBtn = screen.getByTestId('composer-takeover-focus')
    assert.equal(openBtn.textContent, '打开终端')
    fireEvent.click(openBtn)
    assert.deepEqual(focused, [{ paneId: 'terminal::agent-agent-a' }])
    assert.equal(engineSwitchCalls.length, 0)

    // Clicking "切回 Web" opens confirmation dialog
    fireEvent.click(screen.getByTestId('composer-takeover-release'))
    const dialog = await screen.findByTestId('composer-takeover-release-confirm')
    assert.ok(dialog.textContent?.includes('Antigravity CLI'))
    assert.ok(dialog.textContent?.includes('停止该终端进程'))
    assert.equal(engineSwitchCalls.length, 0)

    // Cancel closes dialog without calling engine switch
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    assert.equal(screen.queryByTestId('composer-takeover-release-confirm'), null)
    assert.equal(engineSwitchCalls.length, 0)

    // Confirm invokes POST /api/agents/agent-a/engine { kind: 'release-terminal' } and unlocks composer
    fireEvent.click(screen.getByTestId('composer-takeover-release'))
    const dialog2 = await screen.findByTestId('composer-takeover-release-confirm')
    fireEvent.click(within(dialog2).getByRole('button', { name: '停止并切回 Web' }))
    await waitFor(() => {
      assert.equal(engineSwitchCalls.length, 1)
      assert.equal(Boolean(screen.queryByTestId('composer-takeover')), false)
    })
    assert.deepEqual(engineSwitchCalls[0]?.body, { kind: 'release-terminal' })
  } finally {
    offFocus()
  }
})

test('Host agent/state transition away from terminal-cli immediately restores editable composer and queued inbox', async () => {
  const sent: string[] = []
  applyHostAgentState(terminalStateFor('agent-a', { sessionId: 'pane-1', revision: 1 }))
  renderComposer('agent-a', sent, {
    inbox: [{ id: 'q-1', kind: 'inject', text: 'Queued message' }],
  })
  await screen.findByTestId('composer-takeover')
  assert.equal(screen.queryByRole('textbox', { name: '会话输入' }), null)
  assert.equal(document.querySelector('.composer-inbox'), null)

  act(() => {
    applyHostAgentState({
      agentId: 'agent-a',
      revision: 2,
      state: 'idle',
      engine: { kind: 'native' },
      updatedAt: 2000,
    })
  })

  assert.equal(screen.queryByTestId('composer-takeover'), null)
  const textbox = await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
  assert.ok(textbox)
  assert.ok(document.querySelector('.composer-pill'))
  assert.ok(document.querySelector('.composer-inbox'))
})

test('terminal-cli engine set for a different agent leaves the current composer unlocked', async () => {
  applyHostAgentState(terminalStateFor('agent-b', { revision: 1 }))
  renderComposer('agent-a')

  const textbox = await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
  assert.ok(textbox)
  assert.equal(screen.queryByTestId('composer-takeover'), null)

  act(() => applyHostAgentState(terminalStateFor('agent-a', { sessionId: 'pane-2', revision: 1 })))
  await screen.findByTestId('composer-takeover')
  assert.equal(screen.queryByRole('textbox', { name: '会话输入' }), null)
  act(() =>
    applyHostAgentState({
      agentId: 'agent-a',
      revision: 2,
      state: 'idle',
      engine: { kind: 'native' },
      updatedAt: 2000,
    }),
  )
  await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
})

test('ComposerModelMenu prompts confirmation, guards double-confirm, and awaits proceed when switching away from terminal-cli', async () => {
  const models: ComposerModelOption[] = [
    { id: 'deepseek:deepseek-v4', label: 'DeepSeek V4', provider: 'deepseek', endpointId: 'deepseek', model: 'deepseek-v4' },
  ]
  const presets = [
    {
      id: 'agy',
      label: 'Antigravity CLI',
      shortLabel: 'Antigravity',
      command: 'agy',
      args: ['acp'],
      commandLine: 'agy acp',
      note: 'Google Antigravity CLI',
      available: true,
      installedNative: true,
      viaNpx: false,
    },
    {
      id: 'claude-code',
      label: 'Claude Code',
      shortLabel: 'Claude Code',
      command: 'npx',
      args: ['-y', '@zed-industries/claude-code-acp'],
      commandLine: 'npx -y @zed-industries/claude-code-acp',
      note: 'Claude Code CLI',
      available: true,
      installedNative: true,
      viaNpx: false,
    },
  ]
  let resolveNativeSwitch: (() => void) | null = null
  const onSelectNative = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveNativeSwitch = resolve
      }),
  )
  const onSelectAcp = vi.fn()
  const onOpenCliTerminal = vi.fn()

  applyHostAgentState(terminalStateFor('agent-switch', { revision: 1 }))
  render(
    <ComposerModelMenu
      models={models}
      current={models[0]}
      endpointLabels={{ deepseek: 'DeepSeek' }}
      mode={{ thinking: 'disabled', speed: 'slow', effort: 'high', context: '200k' }}
      capabilities={inferModelCapabilities('deepseek-v4', 'deepseek')}
      acpSupported
      acpPresets={presets}
      activeAcp={{ preset: 'agy', command: 'agy', args: ['acp'] }}
      agentId="agent-switch"
      agentTitle="Switch Test Agent"
      onSelect={vi.fn()}
      onSelectNative={onSelectNative}
      onSelectAcp={onSelectAcp}
      onOpenCliTerminal={onOpenCliTerminal}
      onMode={vi.fn()}
      onAddModels={vi.fn()}
    />,
  )

  fireEvent.click(screen.getByTestId('composer-acp-row'))

  // 1) Switching from agy -> BIU 内置 shows confirmation dialog
  fireEvent.click(screen.getByTestId('composer-acp-option-native'))
  const dialogNative = await screen.findByTestId('composer-engine-switch-confirm')
  assert.ok(dialogNative.textContent?.includes('当前 Antigravity CLI 终端正在运行'))
  assert.ok(dialogNative.textContent?.includes('BIU 内置'))
  assert.equal(onSelectNative.mock.calls.length, 0)

  // Cancel keeps everything unchanged
  fireEvent.click(within(dialogNative).getByRole('button', { name: '取消' }))
  assert.equal(screen.queryByTestId('composer-engine-switch-confirm'), null)
  assert.equal(onSelectNative.mock.calls.length, 0)

  // Confirm calls proceed once, disables confirm button while in-flight, and ignores double-confirm/cancel
  fireEvent.click(screen.getByTestId('composer-acp-option-native'))
  const dialogNative2 = await screen.findByTestId('composer-engine-switch-confirm')
  const confirmBtn = within(dialogNative2).getByRole('button', { name: '停止并切换' }) as HTMLButtonElement
  fireEvent.click(confirmBtn)
  fireEvent.click(confirmBtn)
  fireEvent.click(within(dialogNative2).getByRole('button', { name: '取消' }))
  assert.equal(confirmBtn.disabled, true)
  assert.equal(onSelectNative.mock.calls.length, 1)

  await act(async () => {
    resolveNativeSwitch?.()
  })
  assert.equal(screen.queryByTestId('composer-engine-switch-confirm'), null)

  // 2) Switching from agy -> Claude Code prompts confirmation
  fireEvent.click(screen.getByTestId('composer-acp-option-claude-code'))
  const dialogClaude = await screen.findByTestId('composer-engine-switch-confirm')
  assert.ok(dialogClaude.textContent?.includes('Claude Code'))
  fireEvent.click(within(dialogClaude).getByRole('button', { name: '停止并切换' }))
  await waitFor(() => {
    assert.equal(onSelectAcp.mock.calls.length, 1)
  })
  assert.equal(onSelectAcp.mock.calls[0]?.[0]?.id, 'claude-code')

  // 3) Opening the SAME CLI (agy) terminal icon does NOT prompt confirmation
  fireEvent.click(screen.getByTestId('composer-acp-terminal-agy'))
  assert.equal(screen.queryByTestId('composer-engine-switch-confirm'), null)
  assert.equal(onOpenCliTerminal.mock.calls.length, 1)
  assert.equal(onOpenCliTerminal.mock.calls[0]?.[0], 'agy')

  // 4) Opening a DIFFERENT CLI (claude-code) terminal icon prompts confirmation first
  fireEvent.click(screen.getByTestId('composer-acp-terminal-claude-code'))
  const dialogTermSwitch = await screen.findByTestId('composer-engine-switch-confirm')
  assert.ok(dialogTermSwitch.textContent?.includes('Claude Code'))
  fireEvent.click(within(dialogTermSwitch).getByRole('button', { name: '停止并切换' }))
  await waitFor(() => {
    assert.equal(onOpenCliTerminal.mock.calls.length, 2)
  })
  assert.equal(onOpenCliTerminal.mock.calls[1]?.[0], 'claude-code')
})
