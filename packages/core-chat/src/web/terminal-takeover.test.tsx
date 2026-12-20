/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { MemoryRouter } from 'react-router-dom'
import { onAppEvent } from '@biu/web-client/app-events'
import { clearAgentStatusesForTests, setAgentStatuses } from '@biu/web-client/agent-status'
import {
  clearTerminalTakeoverByPane,
  resetTerminalTakeovers,
  setTerminalTakeover,
} from '@biu/web-client/terminal-takeover'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { inferModelCapabilities } from '../shared/model-catalog.ts'
import { resetChatConfigGet } from './chat-config.ts'
import { EmbeddedChatComposer, type ChatComposerTarget } from './composer.tsx'
import { ComposerModelMenu, type ComposerModelOption } from './composer-model-menu.tsx'

beforeEach(() => {
  localStorage.clear()
  resetChatConfigGet()
  resetTerminalTakeovers()
  clearAgentStatusesForTests()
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
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/chat/config')) {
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
      return new Response(JSON.stringify({ items: [] }), { status: 200 })
    }),
  )
})

afterEach(() => {
  cleanup()
  resetTerminalTakeovers()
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

function takeoverFor(agentId: string, paneId = `terminal::agent-${agentId}`) {
  return {
    agentId,
    paneId,
    sessionId: `agent-${agentId}`,
    cliId: 'agy',
    cliLabel: 'Antigravity CLI',
    title: 'My agent',
  }
}

test('active takeover locks composer, hides inbox steer/flush, shows Open Terminal recall, and requires confirmation to release', async () => {
  const release: Array<Record<string, unknown>> = []
  const focused: Array<Record<string, unknown>> = []
  const offRelease = onAppEvent('biu:release-terminal-takeover', (p) => release.push(p as Record<string, unknown>))
  const offFocus = onAppEvent('biu:focus-terminal-tab', (p) => focused.push(p as Record<string, unknown>))
  try {
    setTerminalTakeover(takeoverFor('agent-a'))
    setAgentStatuses({ 'agent-a': { state: 'working', title: 'My agent' } })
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
    // Code Review P0 #1: composer-inbox steer/flush is hidden while taken over
    assert.equal(document.querySelector('.composer-inbox'), null)
    assert.equal(screen.queryByTestId('composer-inbox-steer'), null)

    // Secondary "打开终端" button recalls / focuses the deterministic terminal pane
    const openBtn = screen.getByTestId('composer-takeover-focus')
    assert.equal(openBtn.textContent, '打开终端')
    fireEvent.click(openBtn)
    assert.deepEqual(focused, [{ paneId: 'terminal::agent-agent-a' }])
    assert.deepEqual(release, [])

    // Clicking "切回 Web" opens confirmation dialog (does NOT silently kill PTY)
    fireEvent.click(screen.getByTestId('composer-takeover-release'))
    const dialog = await screen.findByTestId('composer-takeover-release-confirm')
    assert.ok(dialog.textContent?.includes('Antigravity CLI'))
    assert.ok(dialog.textContent?.includes('停止该终端进程'))
    assert.deepEqual(release, [])

    // Cancel closes dialog without emitting release
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    assert.equal(screen.queryByTestId('composer-takeover-release-confirm'), null)
    assert.deepEqual(release, [])

    // Confirm emits biu:release-terminal-takeover
    fireEvent.click(screen.getByTestId('composer-takeover-release'))
    const dialog2 = await screen.findByTestId('composer-takeover-release-confirm')
    fireEvent.click(within(dialog2).getByRole('button', { name: '停止并切回 Web' }))
    assert.deepEqual(release, [{ agentId: 'agent-a', paneId: 'terminal::agent-agent-a' }])
  } finally {
    offFocus()
    offRelease()
  }
})

test('clearing the takeover by pane immediately restores the editable composer and queued inbox', async () => {
  const sent: string[] = []
  setTerminalTakeover(takeoverFor('agent-a', 'pane-1'))
  renderComposer('agent-a', sent, {
    inbox: [{ id: 'q-1', kind: 'inject', text: 'Queued message' }],
  })
  await screen.findByTestId('composer-takeover')
  assert.equal(screen.queryByRole('textbox', { name: '会话输入' }), null)
  assert.equal(document.querySelector('.composer-inbox'), null)

  act(() => clearTerminalTakeoverByPane('pane-1'))

  assert.equal(screen.queryByTestId('composer-takeover'), null)
  const textbox = await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
  assert.ok(textbox)
  assert.ok(document.querySelector('.composer-pill'))
  assert.ok(document.querySelector('.composer-inbox'))
})

test('takeover set for a different agent leaves the current composer unlocked', async () => {
  setTerminalTakeover(takeoverFor('agent-b'))
  renderComposer('agent-a')

  const textbox = await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
  assert.ok(textbox)
  assert.equal(screen.queryByTestId('composer-takeover'), null)

  // takeover arriving later for the same agent locks live; releasing unlocks again
  act(() => setTerminalTakeover(takeoverFor('agent-a', 'pane-2')))
  await screen.findByTestId('composer-takeover')
  assert.equal(screen.queryByRole('textbox', { name: '会话输入' }), null)
  act(() => clearTerminalTakeoverByPane('pane-2'))
  await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
})

test('ComposerModelMenu prompts confirmation before switching engine while external CLI takeover is active', async () => {
  const releases: Array<Record<string, unknown>> = []
  const offRelease = onAppEvent('biu:release-terminal-takeover', (p) => releases.push(p as Record<string, unknown>))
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
  const onSelectNative = vi.fn()
  const onSelectAcp = vi.fn()
  const onOpenCliTerminal = vi.fn()

  try {
    setTerminalTakeover(takeoverFor('agent-switch'))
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

    // Open runtime flyout
    fireEvent.click(screen.getByTestId('composer-acp-row'))

    // 1) Switching from agy -> BIU 内置 shows confirmation dialog
    fireEvent.click(screen.getByTestId('composer-acp-option-native'))
    const dialogNative = await screen.findByTestId('composer-engine-switch-confirm')
    assert.ok(dialogNative.textContent?.includes('当前 Antigravity CLI 终端正在运行'))
    assert.ok(dialogNative.textContent?.includes('BIU 内置'))
    assert.equal(onSelectNative.mock.calls.length, 0)
    assert.equal(releases.length, 0)

    // Cancel keeps everything unchanged
    fireEvent.click(within(dialogNative).getByRole('button', { name: '取消' }))
    assert.equal(screen.queryByTestId('composer-engine-switch-confirm'), null)
    assert.equal(onSelectNative.mock.calls.length, 0)
    assert.equal(releases.length, 0)

    // Confirm releases takeover and switches to BIU 内置
    fireEvent.click(screen.getByTestId('composer-acp-option-native'))
    const dialogNative2 = await screen.findByTestId('composer-engine-switch-confirm')
    fireEvent.click(within(dialogNative2).getByRole('button', { name: '停止并切换' }))
    assert.deepEqual(releases, [{ agentId: 'agent-switch', paneId: 'terminal::agent-agent-switch' }])
    assert.equal(onSelectNative.mock.calls.length, 1)

    // 2) Switching from agy -> Claude Code also prompts confirmation
    releases.length = 0
    fireEvent.click(screen.getByTestId('composer-acp-option-claude-code'))
    const dialogClaude = await screen.findByTestId('composer-engine-switch-confirm')
    assert.ok(dialogClaude.textContent?.includes('Claude Code'))
    fireEvent.click(within(dialogClaude).getByRole('button', { name: '停止并切换' }))
    assert.deepEqual(releases, [{ agentId: 'agent-switch', paneId: 'terminal::agent-agent-switch' }])
    assert.equal(onSelectAcp.mock.calls.length, 1)
    assert.equal(onSelectAcp.mock.calls[0]?.[0]?.id, 'claude-code')

    // 3) Opening the SAME CLI (agy) terminal icon does NOT prompt confirmation
    releases.length = 0
    fireEvent.click(screen.getByTestId('composer-acp-terminal-agy'))
    assert.equal(screen.queryByTestId('composer-engine-switch-confirm'), null)
    assert.equal(releases.length, 0)
    assert.equal(onOpenCliTerminal.mock.calls.length, 1)
    assert.equal(onOpenCliTerminal.mock.calls[0]?.[0], 'agy')

    // 4) Opening a DIFFERENT CLI (claude-code) terminal icon prompts confirmation first
    fireEvent.click(screen.getByTestId('composer-acp-terminal-claude-code'))
    const dialogTermSwitch = await screen.findByTestId('composer-engine-switch-confirm')
    assert.ok(dialogTermSwitch.textContent?.includes('Claude Code'))
    fireEvent.click(within(dialogTermSwitch).getByRole('button', { name: '停止并切换' }))
    assert.deepEqual(releases, [{ agentId: 'agent-switch', paneId: 'terminal::agent-agent-switch' }])
    assert.equal(onOpenCliTerminal.mock.calls.length, 2)
    assert.equal(onOpenCliTerminal.mock.calls[1]?.[0], 'claude-code')
  } finally {
    offRelease()
  }
})
