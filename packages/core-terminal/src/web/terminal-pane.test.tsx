// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Profiler, useEffect } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { emitAppEvent, onAppEvent, type InspectorCaptionEventDetail } from '@biu/web-client/app-events'
import { resetWorkspaceClientCaches } from '@biu/web-client/cache'
import {
  REVIEW_DWELL_MS,
  applyHostAgentState,
  clearAgentStatusesForTests,
  getAgentStatus,
  getAgentTerminalBinding,
  type AgentActivityState,
  type AgentStatusMascot,
  type HostAgentStateSnapshot,
} from '@biu/web-client/agent-status'
import type { TerminalCanvasProps } from './terminal-canvas.tsx'
import { TerminalToolbar } from './terminal-toolbar.tsx'
import type { Context } from 'cordis'
import { apply as applyTerminalWeb, openTerminalWorkbenchTab } from './index.tsx'
import {
  peekTerminalPendingCommand,
  consumeTerminalPendingCommand,
  getTerminalPaneMeta,
  getTerminalPaneRuntimeState,
  getTerminalPanesSnapshot,
  reconcileTerminalSessionsFromHost,
  removeTerminalPaneMeta,
  syncAllTerminalPaneCaptions,
  syncTerminalPaneCaption,
  upsertTerminalPaneMeta,
} from './terminal-store.ts'

const testRevisions = new Map<string, number>()

function nextRev(agentId: string): number {
  const n = (testRevisions.get(agentId) ?? 0) + 1
  testRevisions.set(agentId, n)
  return n
}

function setAgentStatuses(
  input:
    | ReadonlyMap<
        string,
        {
          state: AgentActivityState
          waitingCount?: number
          summary?: string
          title?: string
          mascot?: AgentStatusMascot
        }
      >
    | Record<
        string,
        {
          state: AgentActivityState
          waitingCount?: number
          summary?: string
          title?: string
          mascot?: AgentStatusMascot
        }
      >,
): void {
  const entries = input instanceof Map ? [...input.entries()] : Object.entries(input)
  for (const [id, entry] of entries) {
    const existing = getAgentStatus(id)
    if (
      existing &&
      existing.state === entry.state &&
      (existing.waitingCount ?? 0) === (entry.waitingCount ?? 0) &&
      (existing.title ?? '') === (entry.title ?? '') &&
      JSON.stringify(existing.mascot ?? null) === JSON.stringify(entry.mascot ?? null)
    ) {
      continue
    }
    const rev = nextRev(id)
    const snap: HostAgentStateSnapshot = {
      agentId: id,
      revision: rev,
      state: entry.state === 'review' ? 'idle' : entry.state,
      ...(entry.state === 'waiting' ? { waitingCount: entry.waitingCount ?? 1 } : {}),
      ...(entry.state === 'error' ? { errorReason: entry.summary || 'error' } : {}),
      ...(entry.state === 'review'
        ? { lastCompletedRevision: rev, lastTurnEndedAt: rev * 1000, lastTurnEndReason: 'complete' }
        : {}),
      engine: existing?.engine ?? { kind: 'native' },
      updatedAt: rev * 1000,
    }
    applyHostAgentState(snap, {
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      ...(entry.mascot !== undefined ? { mascot: entry.mascot } : {}),
    })
  }
}

function setTerminalEngine(
  agentId: string,
  cliId: string,
  sessionId = `agent-${agentId}`,
  state?: HostAgentStateSnapshot['state'],
): void {
  const existing = getAgentStatus(agentId)
  const rev = nextRev(agentId)
  applyHostAgentState({
    agentId,
    revision: rev,
    state: state ?? existing?.hostState ?? 'idle',
    engine: {
      kind: 'terminal-cli',
      terminal: { cliId, terminalSessionId: sessionId, fallbackKind: 'native' },
    },
    updatedAt: rev * 1000,
  })
}

const mockSendInputs = vi.hoisted(() => new Map<string, ReturnType<typeof vi.fn>>())
const mockStateHandlers = vi.hoisted(() => new Map<string, TerminalCanvasProps['onStateChange']>())
const mockCanvasProps = vi.hoisted(() => new Map<string, TerminalCanvasProps>())
const mockApiJson = vi.hoisted(() =>
  vi.fn(async (path: string): Promise<unknown> => {
    if (path === '/api/terminal/status') {
      return { supported: false, platform: '', defaultShell: '', activeCount: 0, maxSessions: 0 }
    }
    return {}
  }),
)

vi.mock('@biu/web-client/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@biu/web-client/api-client')>()),
  apiJson: mockApiJson,
}))

vi.mock('./terminal-canvas.tsx', () => ({
  TerminalCanvas: (props: TerminalCanvasProps) => {
    const { sessionId, onRegisterControls, onStateChange } = props
    mockCanvasProps.set(sessionId, props)
    useEffect(() => {
      const sendInput = vi.fn()
      mockSendInputs.set(sessionId, sendInput)
      mockStateHandlers.set(sessionId, onStateChange)
      onRegisterControls({
        clear: vi.fn(),
        restart: vi.fn(async () => {}),
        focus: vi.fn(),
        sendInput,
      })
      return () => {
        onRegisterControls(null)
        mockSendInputs.delete(sessionId)
        mockStateHandlers.delete(sessionId)
        mockCanvasProps.delete(sessionId)
      }
    }, [sessionId, onRegisterControls, onStateChange])
    return <div data-testid="mock-terminal-canvas" />
  },
}))

import { TerminalWorkbenchPane } from './terminal-pane.tsx'

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  testRevisions.clear()
  clearAgentStatusesForTests()
  mockApiJson.mockClear()
  localStorage.clear()
  mockSendInputs.clear()
  mockStateHandlers.clear()
  mockCanvasProps.clear()
  vi.unstubAllGlobals()
})

describe('core-terminal web UI', () => {
  test('TerminalToolbar supports inline rename commit & cancel and launches CLI tabs', () => {
    const onRename = vi.fn()
    const openedDetails: unknown[] = []
    const offOpen = onAppEvent('biu:open-terminal-tab', (detail) => {
      openedDetails.push(detail)
    })

    render(
      <TerminalToolbar
        title="终端"
        cwd="/Users/dev/my-app"
        state="connected"
        onRename={onRename}
      />,
    )

    // Inline rename commit with Enter
    fireEvent.click(screen.getByTestId('terminal-title-btn'))
    const input = screen.getByTestId('terminal-title-input') as HTMLInputElement
    expect(input.value).toBe('终端')
    fireEvent.change(input, { target: { value: 'Frontend Dev' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onRename).toHaveBeenCalledWith('Frontend Dev')

    // Inline rename cancel with Escape does not call onRename again
    fireEvent.click(screen.getByTestId('terminal-title-btn'))
    const input2 = screen.getByTestId('terminal-title-input') as HTMLInputElement
    fireEvent.change(input2, { target: { value: 'Cancelled Name' } })
    fireEvent.keyDown(input2, { key: 'Escape' })
    expect(onRename).toHaveBeenCalledTimes(1)

    // Launch CLI dropdown emits biu:open-terminal-tab with cwd & cliId
    fireEvent.click(screen.getByTestId('terminal-launch-cli-btn'))
    fireEvent.click(screen.getByTestId('terminal-launch-cli-agy'))
    expect(openedDetails).toEqual([
      {
        cliId: 'agy',
        mode: 'interactive',
        cwd: '/Users/dev/my-app',
        title: 'Antigravity CLI',
      },
    ])

    expect(screen.queryByTestId('terminal-inject-context')).toBeNull()
    expect(screen.queryByTestId('terminal-clear-btn')).toBeNull()
    expect(screen.queryByTestId('terminal-restart-btn')).toBeNull()

    offOpen()
  })

  test('openTerminalWorkbenchTab seeds metadata, emits workbench tab event, and consumes initialCommand once', () => {
    const tabEvents: unknown[] = []
    const captions: unknown[] = []
    const offTab = onAppEvent('biu:workbench-tab', (detail) => tabEvents.push(detail))
    const offCaption = onAppEvent('biu:inspector-caption', (detail) => captions.push(detail))

    const paneId = openTerminalWorkbenchTab({
      cliId: 'gemini',
      mode: 'install',
      cwd: '/tmp/proj',
    })

    expect(paneId.startsWith('terminal::')).toBe(true)
    const meta = getTerminalPaneMeta(paneId)
    expect(meta?.cliId).toBe('gemini')
    expect(meta?.cwd).toBe('/tmp/proj')
    expect(meta?.titleLocked).toBe(true)
    expect(meta?.title).toContain('Gemini CLI')

    // Pending command is not persisted to localStorage
    const rawStored = localStorage.getItem('biu.terminal.panes.v1') ?? ''
    expect(rawStored).not.toContain('npm i -g @google/gemini-cli')

    // Pending command is consumed exactly once
    expect(consumeTerminalPendingCommand(paneId)).toBe('npm i -g @google/gemini-cli')
    expect(consumeTerminalPendingCommand(paneId)).toBeUndefined()

    expect(tabEvents).toEqual([{ tabId: paneId, split: undefined }])
    expect(captions).toEqual([
      expect.objectContaining({
        id: paneId,
        icon: 'acp:gemini',
      }),
    ])

    removeTerminalPaneMeta(paneId)
    offTab()
    offCaption()
  })

  test('openTerminalWorkbenchTab launches BIU CLI attach with acp:biu icon', () => {
    const captions: unknown[] = []
    const offCaption = onAppEvent('biu:inspector-caption', (detail) => captions.push(detail))

    const paneId = openTerminalWorkbenchTab({
      cliId: 'biu',
      mode: 'interactive',
      initialCommand: 'biu attach ag-1',
      title: 'BIU CLI',
    })

    expect(getTerminalPaneMeta(paneId)?.cliId).toBe('biu')
    expect(consumeTerminalPendingCommand(paneId)).toBe('biu attach ag-1')
    expect(captions).toEqual([expect.objectContaining({ id: paneId, icon: 'acp:biu' })])

    removeTerminalPaneMeta(paneId)
    offCaption()
  })

  test('openTerminalWorkbenchTab uses agent title (locked) over CLI label, and falls back to CLI label without it', () => {
    const agentPaneId = openTerminalWorkbenchTab({
      cliId: 'claude-code',
      mode: 'interactive',
      agentId: 'ag-7',
      title: '测试6',
      terminalSessionId: 'agent-ag-7',
    })
    const agentMeta = getTerminalPaneMeta(agentPaneId)
    expect(agentMeta?.title).toBe('测试6')
    expect(agentMeta?.titleLocked).toBe(true)
    expect(agentMeta?.cliId).toBe('claude-code')

    const plainPaneId = openTerminalWorkbenchTab({ cliId: 'claude-code', mode: 'interactive' })
    const plainMeta = getTerminalPaneMeta(plainPaneId)
    expect(plainMeta?.title).toBe('Claude Code')
    expect(plainMeta?.titleLocked).toBe(true)

    removeTerminalPaneMeta(agentPaneId)
    removeTerminalPaneMeta(plainPaneId)
  })

  test('openTerminalWorkbenchTab persists agentId only for interactive mode and forwards it to TerminalCanvas', () => {
    const interactivePaneId = openTerminalWorkbenchTab({
      cliId: 'claude-code',
      mode: 'interactive',
      agentId: '  ag-42  ',
      terminalSessionId: 'agent-ag-42',
    })
    const interactiveMeta = getTerminalPaneMeta(interactivePaneId)
    expect(interactiveMeta?.cliId).toBe('claude-code')
    expect(interactiveMeta?.agentId).toBe('ag-42')

    const persistedRaw = localStorage.getItem('biu.terminal.panes.v1') ?? '[]'
    const persisted = JSON.parse(persistedRaw) as Array<{ paneId: string; agentId?: string }>
    expect(persisted.find((item) => item.paneId === interactivePaneId)?.agentId).toBe('ag-42')

    render(<TerminalWorkbenchPane paneId={interactivePaneId} active={true} />)
    expect(mockCanvasProps.get(interactiveMeta!.sessionId)?.agentId).toBe('ag-42')

    const installPaneId = openTerminalWorkbenchTab({
      cliId: 'claude-code',
      mode: 'install',
      agentId: 'ag-42',
    })
    expect(getTerminalPaneMeta(installPaneId)?.agentId).toBeUndefined()

    const shellPaneId = openTerminalWorkbenchTab({
      mode: 'shell',
    })
    expect(getTerminalPaneMeta(shellPaneId)?.agentId).toBeUndefined()

    removeTerminalPaneMeta(interactivePaneId)
    removeTerminalPaneMeta(installPaneId)
    removeTerminalPaneMeta(shellPaneId)
  })

  test('TerminalWorkbenchPane handles biu:terminal-send-context only when active', () => {
    window.history.replaceState({}, '', '/w/ws-demo/pages/record/page-42')
    document.title = 'Q2 Roadmap - BIU'

    render(
      <>
        <TerminalWorkbenchPane paneId="terminal::active-pane" active={true} />
        <TerminalWorkbenchPane paneId="terminal::inactive-pane" active={false} />
      </>,
    )

    const activeSend = mockSendInputs.get('active-pane')
    const inactiveSend = mockSendInputs.get('inactive-pane')
    expect(activeSend).toBeDefined()
    expect(inactiveSend).toBeDefined()

    // Event without explicit text formats current BIU context into active pane
    window.dispatchEvent(new CustomEvent('biu:terminal-send-context'))
    expect(activeSend).toHaveBeenCalledTimes(1)
    const injected = activeSend?.mock.calls[0]?.[0] as string
    expect(injected).toContain('[BIU Context]')
    expect(injected).toContain('route: /w/ws-demo/pages/record/page-42')
    // /w/<id> is a workbench ID, never reported as the workspace.
    expect(injected).not.toContain('workspace:')
    expect(injected).toContain('record: /pages/page-42')
    expect(injected).toContain('title: Q2 Roadmap - BIU')
    expect(injected.endsWith('\r')).toBe(false)
    expect(injected.endsWith('\n')).toBe(false)

    // Custom app event pushes snippet only into active pane
    window.dispatchEvent(
      new CustomEvent('biu:terminal-send-context', {
        detail: { text: '[BIU Context] custom snippet ' },
      }),
    )
    expect(activeSend).toHaveBeenCalledTimes(2)
    expect(activeSend).toHaveBeenLastCalledWith('[BIU Context] custom snippet ')
    expect(inactiveSend).not.toHaveBeenCalled()
  })

  test('TerminalWorkbenchPane omits internal toolbar row and reports statusDot + cwd subtitle on caption updates', () => {
    const paneId = 'terminal::caption-pane'
    upsertTerminalPaneMeta(paneId, {
      title: 'Dev Shell',
      titleLocked: true,
      cliId: 'agy',
      cwd: '/Users/dev/cordis-web',
    })

    const captions: Array<InspectorCaptionEventDetail | undefined> = []
    const offCaption = onAppEvent('biu:inspector-caption', (detail) => {
      if (detail?.id === paneId) captions.push(detail)
    })

    const { container } = render(<TerminalWorkbenchPane paneId={paneId} active={true} />)

    // Internal toolbar row is completely removed
    expect(container.querySelector('.biu-terminal-toolbar')).toBeNull()
    expect(screen.queryByTestId('terminal-toolbar')).toBeNull()

    // Initial mount emits connecting statusDot and cwd subtitle
    expect(captions.at(-1)).toMatchObject({
      id: paneId,
      label: 'Dev Shell',
      icon: 'acp:agy',
      statusDot: 'connecting',
      subtitle: '/Users/dev/cordis-web',
    })

    // Connection state transition updates statusDot while preserving cwd subtitle
    act(() => {
      mockStateHandlers.get('caption-pane')?.('connected')
    })
    expect(captions.at(-1)).toMatchObject({
      id: paneId,
      label: 'Dev Shell',
      icon: 'acp:agy',
      statusDot: 'connected',
      subtitle: '/Users/dev/cordis-web',
    })

    // Tab rename preserves connected statusDot and cwd subtitle
    act(() => {
      emitAppEvent('biu:workbench-rename-tab', { paneId, label: 'API Server' })
    })
    expect(captions.at(-1)).toMatchObject({
      id: paneId,
      label: 'API Server',
      icon: 'acp:agy',
      statusDot: 'connected',
      subtitle: '/Users/dev/cordis-web',
    })

    // Exited state still shows restart banner
    act(() => {
      mockStateHandlers.get('caption-pane')?.('exited', 1)
    })
    expect(screen.getByTestId('terminal-exited-banner')).toBeTruthy()
    expect(captions.at(-1)).toMatchObject({
      id: paneId,
      label: 'API Server',
      statusDot: 'exited',
      subtitle: '/Users/dev/cordis-web',
    })

    removeTerminalPaneMeta(paneId)
    offCaption()
  })

  test('external CLI with agentId invokes atomic POST /api/agents/:id/engine; biu CLI and non-agent tabs open directly', async () => {
    const engineCalls: Array<{ url: string; body: unknown }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const body = init?.body ? JSON.parse(String(init.body)) : undefined
        if (url.includes('/engine')) {
          engineCalls.push({ url, body })
          const agentId = url.split('/api/agents/')[1]?.split('/')[0] ?? 'ag-1'
          const cliId = String((body as { cliId?: string })?.cliId ?? 'agy')
          return new Response(
            JSON.stringify({
              ok: true,
              agentId,
              terminalSessionId: `agent-${agentId}`,
              terminalSession: { id: `agent-${agentId}`, cliId, agentId, title: 'Agent One' },
              agentState: {
                agentId,
                revision: nextRev(agentId),
                state: 'idle',
                engine: {
                  kind: 'terminal-cli',
                  terminal: { cliId, terminalSessionId: `agent-${agentId}`, fallbackKind: 'native' },
                },
                updatedAt: Date.now(),
              },
              config: null,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({}), { status: 200 })
      }),
    )

    const agyPane = openTerminalWorkbenchTab({ cliId: 'agy', mode: 'interactive', agentId: 'ag-1', title: 'Agent One' })
    expect(agyPane).toBe('terminal::agent-ag-1')
    await vi.waitFor(() => expect(getAgentTerminalBinding('ag-1')).not.toBeNull())
    expect(getAgentTerminalBinding('ag-1')).toEqual({
      cliId: 'agy',
      terminalSessionId: 'agent-ag-1',
      fallbackKind: 'native',
    })

    openTerminalWorkbenchTab({ cliId: 'biu', mode: 'interactive', agentId: 'ag-3', initialCommand: 'biu attach ag-3' })
    openTerminalWorkbenchTab({ cliId: 'agy', mode: 'interactive' })
    openTerminalWorkbenchTab({ cliId: 'agy', mode: 'install', agentId: 'ag-4' })
    expect(engineCalls).toHaveLength(1)
    expect(getAgentTerminalBinding('ag-3')).toBeNull()
    expect(getAgentTerminalBinding('ag-4')).toBeNull()
  })

  test('closing a bound external CLI tab detaches view only; closing shell/biu DELETEs session; Host agent/state switch closes stale bound tab', async () => {
    const offApply = (() => {
      let dispose: (() => void) | undefined
      const ctx = {
        slots: { place: () => ({}) },
        effect: (fn: () => () => void) => {
          dispose = fn()
        },
      } as unknown as Context
      applyTerminalWeb(ctx)
      return () => dispose?.()
    })()
    const closedPanes: unknown[] = []
    const offClosed = onAppEvent('biu:workbench-pane-closed', (id) => closedPanes.push(id))

    try {
      // 1) Closing a bound external CLI workbench tab detaches view ONLY (does NOT kill PTY)
      setTerminalEngine('ag-6', 'claude-code', 'agent-ag-6')
      const paneA = openTerminalWorkbenchTab({
        cliId: 'claude-code',
        mode: 'interactive',
        agentId: 'ag-6',
        terminalSessionId: 'agent-ag-6',
      })
      expect(paneA).toBe('terminal::agent-ag-6')
      emitAppEvent('biu:inspector-pane-closed', paneA)
      expect(getAgentTerminalBinding('ag-6')).toMatchObject({ cliId: 'claude-code', terminalSessionId: 'agent-ag-6' })
      expect(getTerminalPaneMeta(paneA)).toMatchObject({ agentId: 'ag-6', cliId: 'claude-code' })
      expect(mockApiJson).not.toHaveBeenCalledWith('/api/terminal/sessions/agent-ag-6', { method: 'DELETE' })

      // 1b) Closing an unbound plain shell tab DOES destroy the remote PTY & remove metadata
      const shellPane = openTerminalWorkbenchTab({ mode: 'shell' })
      const shellSession = getTerminalPaneMeta(shellPane)!.sessionId
      emitAppEvent('biu:inspector-pane-closed', shellPane)
      expect(getTerminalPaneMeta(shellPane)).toBeUndefined()
      expect(mockApiJson).toHaveBeenCalledWith(`/api/terminal/sessions/${shellSession}`, { method: 'DELETE' })

      // 1c) Closing a bound `biu` (`biu attach`) tab DOES destroy the remote PTY & remove metadata
      const biuPane = openTerminalWorkbenchTab({
        cliId: 'biu',
        mode: 'interactive',
        agentId: 'ag-biu-close',
        initialCommand: 'biu attach ag-biu-close',
      })
      const biuSession = getTerminalPaneMeta(biuPane)!.sessionId
      emitAppEvent('biu:inspector-pane-closed', biuPane)
      expect(getTerminalPaneMeta(biuPane)).toBeUndefined()
      expect(mockApiJson).toHaveBeenCalledWith(`/api/terminal/sessions/${biuSession}`, { method: 'DELETE' })

      // 2) Host agent/state switching away from terminal-cli closes the stale bound pane automatically
      setTerminalEngine('ag-7', 'agy', 'agent-ag-7')
      const paneB = openTerminalWorkbenchTab({
        cliId: 'agy',
        mode: 'interactive',
        agentId: 'ag-7',
        terminalSessionId: 'agent-ag-7',
      })
      expect(getTerminalPaneMeta(paneB)).toBeDefined()
      applyHostAgentState({
        agentId: 'ag-7',
        revision: nextRev('ag-7'),
        state: 'idle',
        engine: { kind: 'native' },
        updatedAt: Date.now(),
      })
      expect(getTerminalPaneMeta(paneB)).toBeUndefined()
      expect(closedPanes).toContain(paneB)

      // 3) Host agent/state migrating to a DIFFERENT terminalSessionId also closes the superseded bound pane
      setTerminalEngine('ag-8', 'agy', 'legacy-rand-88')
      const legacyPane = openTerminalWorkbenchTab({
        cliId: 'agy',
        mode: 'interactive',
        agentId: 'ag-8',
        terminalSessionId: 'legacy-rand-88',
      })
      expect(getTerminalPaneMeta(legacyPane)).toBeDefined()
      applyHostAgentState({
        agentId: 'ag-8',
        revision: nextRev('ag-8'),
        state: 'idle',
        engine: {
          kind: 'terminal-cli',
          terminal: { cliId: 'claude-code', terminalSessionId: 'agent-ag-8', fallbackKind: 'native' },
        },
        updatedAt: Date.now(),
      })
      expect(getTerminalPaneMeta(legacyPane)).toBeUndefined()
      expect(closedPanes).toContain(legacyPane)

      // Clean up detached paneA
      removeTerminalPaneMeta(paneA)
    } finally {
      offClosed()
      offApply()
    }
  })

  test('biu:focus-terminal-tab re-syncs caption and re-activates even a previously closed/detached tab', () => {
    const ctxDispose = (() => {
      let dispose: (() => void) | undefined
      applyTerminalWeb({
        slots: { place: () => ({}) },
        effect: (fn: () => () => void) => {
          dispose = fn()
        },
      } as unknown as Context)
      return () => dispose?.()
    })()
    const tabEvents: unknown[] = []
    const opens: unknown[] = []
    const captions: Array<InspectorCaptionEventDetail | undefined> = []
    const offTab = onAppEvent('biu:workbench-tab', (detail) => tabEvents.push(detail))
    const offOpen = onAppEvent('biu:workbench-open', () => opens.push(true))
    const offCaption = onAppEvent('biu:inspector-caption', (detail) => captions.push(detail))

    try {
      setAgentStatuses({
        'ag-9': { state: 'working', title: 'Nine Agent', summary: '运行中' },
      })
      setTerminalEngine('ag-9', 'agy', 'agent-ag-9')
      const paneId = openTerminalWorkbenchTab({
        cliId: 'agy',
        mode: 'interactive',
        agentId: 'ag-9',
        title: 'Nine',
        terminalSessionId: 'agent-ag-9',
      })
      // Simulate closing (detaching) the tab while CLI keeps running
      emitAppEvent('biu:inspector-pane-closed', paneId)
      tabEvents.length = 0
      opens.length = 0
      captions.length = 0

      emitAppEvent('biu:focus-terminal-tab', { paneId })
      expect(tabEvents).toEqual([{ tabId: paneId, split: undefined }])
      expect(opens).toHaveLength(1)
      expect(captions.at(-1)).toMatchObject({
        id: paneId,
        label: 'Nine Agent',
        icon: 'acp:agy',
        agentId: 'ag-9',
        agentStatus: 'working',
      })
      // Host terminal binding untouched by focusing
      expect(getAgentTerminalBinding('ag-9')?.terminalSessionId).toBe('agent-ag-9')

      // non-terminal pane ids are ignored
      emitAppEvent('biu:focus-terminal-tab', { paneId: 'database:/pages' })
      expect(tabEvents).toHaveLength(1)

      removeTerminalPaneMeta(paneId)
    } finally {
      offCaption()
      offTab()
      offOpen()
      ctxDispose()
    }
  })

  test('openTerminalWorkbenchTab reuses deterministic terminal::agent-<agentId> and bumps launchSeq when switching provisioned CLIs', () => {
    setTerminalEngine('ag-det-1', 'agy', 'agent-ag-det-1')
    const pane1 = openTerminalWorkbenchTab({
      cliId: 'agy',
      mode: 'interactive',
      agentId: 'ag-det-1',
      terminalSessionId: 'agent-ag-det-1',
    })
    expect(pane1).toBe('terminal::agent-ag-det-1')
    expect(getTerminalPaneMeta(pane1)?.sessionId).toBe('agent-ag-det-1')
    const seqBefore = getTerminalPaneMeta(pane1)?.launchSeq ?? 0
    expect(seqBefore).toBeGreaterThan(0)

    // Re-opening SAME (agentId, cliId) focuses existing pane without bumping launchSeq
    const pane2 = openTerminalWorkbenchTab({ cliId: 'agy', mode: 'interactive', agentId: 'ag-det-1' })
    expect(pane2).toBe('terminal::agent-ag-det-1')
    expect(getTerminalPaneMeta(pane2)?.launchSeq).toBe(seqBefore)
    expect(mockApiJson).not.toHaveBeenCalled()

    // Switching to a DIFFERENT provisioned cliId bumps launchSeq and updates cliId on terminal::agent-<agentId>
    setTerminalEngine('ag-det-1', 'claude-code', 'agent-ag-det-1')
    const pane3 = openTerminalWorkbenchTab({
      cliId: 'claude-code',
      mode: 'interactive',
      agentId: 'ag-det-1',
      terminalSessionId: 'agent-ag-det-1',
    })
    expect(pane3).toBe('terminal::agent-ag-det-1')
    expect(getTerminalPaneMeta(pane3)?.cliId).toBe('claude-code')
    const seqAfterSwitch = getTerminalPaneMeta(pane3)?.launchSeq ?? 0
    expect(seqAfterSwitch).toBeGreaterThan(seqBefore)
    expect(getAgentTerminalBinding('ag-det-1')?.cliId).toBe('claude-code')

    // Releasing (removing meta) and re-opening produces a strictly higher launchSeq
    removeTerminalPaneMeta(pane3)
    setTerminalEngine('ag-det-1', 'codex', 'agent-ag-det-1')
    const pane4 = openTerminalWorkbenchTab({
      cliId: 'codex',
      mode: 'interactive',
      agentId: 'ag-det-1',
      terminalSessionId: 'agent-ag-det-1',
    })
    expect(pane4).toBe('terminal::agent-ag-det-1')
    expect(getTerminalPaneMeta(pane4)?.launchSeq ?? 0).toBeGreaterThan(seqAfterSwitch)

    // Unbound shells and install tabs keep random unique session IDs
    const shellA = openTerminalWorkbenchTab({ mode: 'shell' })
    const shellB = openTerminalWorkbenchTab({ mode: 'shell' })
    const installPane = openTerminalWorkbenchTab({ cliId: 'agy', mode: 'install', agentId: 'ag-det-1' })
    expect(shellA).not.toBe(shellB)
    expect(shellA.startsWith('terminal::agent-')).toBe(false)
    expect(installPane.startsWith('terminal::agent-')).toBe(false)

    removeTerminalPaneMeta(pane1)
    removeTerminalPaneMeta(shellA)
    removeTerminalPaneMeta(shellB)
    removeTerminalPaneMeta(installPane)
  })

  test('empty localStorage hard-refresh derives agentId from deterministic terminal::agent-<agentId> paneId', () => {
    const paneId = 'terminal::agent-ag-cold'
    localStorage.clear()
    expect(getTerminalPaneMeta(paneId)).toBeUndefined()

    setAgentStatuses({
      'ag-cold': {
        state: 'waiting',
        title: '冷启动智能体',
        mascot: { shape: 'circle', color: '#f59e0b', eye: 1 },
        summary: '待确认',
      },
    })

    const captions: Array<InspectorCaptionEventDetail | undefined> = []
    const offCaption = onAppEvent('biu:inspector-caption', (detail) => {
      if (detail?.id === paneId) captions.push(detail)
    })

    try {
      // Even before TerminalWorkbenchPane mounts and with zero localStorage metadata, caption never shows bare "终端"
      syncTerminalPaneCaption(paneId, '终端')
      expect(captions.at(-1)).toMatchObject({
        id: paneId,
        label: '冷启动智能体',
        agentId: 'ag-cold',
        agentStatus: 'waiting',
        statusSummary: 'Waiting for approval',
      })

      // Mounting TerminalWorkbenchPane also derives agentId and forwards it to TerminalCanvas
      render(<TerminalWorkbenchPane paneId={paneId} active={true} />)
      expect(mockCanvasProps.get('agent-ag-cold')?.agentId).toBe('ag-cold')
      expect(mockCanvasProps.get('agent-ag-cold')?.initialTitle).toBe('冷启动智能体')
    } finally {
      offCaption()
    }
  })

  test('terminal.css hides xterm 6 scrollbar by default and reveals thin pill slider only while scrolling', () => {
    const css = readFileSync(resolve(import.meta.dirname, 'terminal.css'), 'utf8')
    expect(css).toMatch(
      /\.biu-terminal-xterm-host\s+\.xterm\s+\.xterm-scrollable-element\s*>\s*\.scrollbar\s*\{[^}]*opacity:\s*0\s*!important/s,
    )
    expect(css).toMatch(
      /\.biu-terminal-xterm-host\.is-scrolling\s+\.xterm\s+\.xterm-scrollable-element\s*>\s*\.scrollbar\.visible[^{]*\{[^}]*opacity:\s*1\s*!important/s,
    )
    expect(css).toMatch(
      /\.xterm-scrollable-element\s*>\s*\.scrollbar\.vertical\s*\{[^}]*width:\s*10px\s*!important/s,
    )
    expect(css).toMatch(
      /\.xterm-scrollable-element\s*>\s*\.scrollbar\.vertical\s*>\s*\.slider\s*\{[^}]*width:\s*6px\s*!important/s,
    )
    expect(css).toMatch(
      /\.xterm-scrollable-element\s*>\s*\.scrollbar\.vertical\s*>\s*\.slider\s*\{[^}]*border-radius:\s*var\(--biu-radius-full,\s*9999px\)\s*!important/s,
    )
    expect(css).not.toMatch(/\.xterm-viewport\s*\{[^}]*scrollbar-width:\s*thin/s)
  })

  test('terminal.css keeps horizontal --biu-pad-page padding on .xterm so the scrollbar stays flush right on .biu-terminal-stage', () => {
    const css = readFileSync(resolve(import.meta.dirname, 'terminal.css'), 'utf8')
    expect(css).toMatch(
      /\.biu-terminal-stage\s*\{[^}]*box-sizing:\s*border-box[^}]*padding:\s*10px\s+0\s+12px/s,
    )
    expect(css).toMatch(
      /\.biu-terminal-xterm-host\s+\.xterm\s*\{[^}]*padding:\s*0\s+var\(--biu-pad-page,\s*24px\)/s,
    )
    expect(css).toMatch(
      /@container\s+inspector-pane\s*\(max-width:\s*960px\)\s*\{\s*\.biu-terminal-xterm-host\s+\.xterm\s*\{[^}]*padding-left:\s*clamp\(24px,\s*calc\(\(100cqi\s*-\s*640px\)\s*\/\s*2\),\s*var\(--biu-pad-page,\s*80px\)\)[^}]*padding-right:\s*clamp\(24px,\s*calc\(\(100cqi\s*-\s*640px\)\s*\/\s*2\),\s*var\(--biu-pad-page,\s*80px\)\)/s,
    )
  })

  test('bound CLI terminal title stays strictly synced with AgentStatusSnapshot.title and ignores OSC titles', () => {
    const mascot = { shape: 'circle', color: '#4ade80', eye: 1 }
    setAgentStatuses({
      'ag-bind-1': {
        state: 'idle',
        title: '代码审查助手',
        mascot,
      },
    })

    const captions: Array<InspectorCaptionEventDetail | undefined> = []
    const offCaption = onAppEvent('biu:inspector-caption', (detail) => {
      if (detail?.id) captions.push(detail)
    })

    const paneId = openTerminalWorkbenchTab({
      cliId: 'claude-code',
      mode: 'interactive',
      agentId: 'ag-bind-1',
      title: 'Stale Title',
      cwd: '/Users/dev/repo',
      terminalSessionId: 'agent-ag-bind-1',
    })
    const sessionId = getTerminalPaneMeta(paneId)!.sessionId

    // Opening a bound tab immediately uses the agent's canonical name and binding metadata
    expect(getTerminalPaneMeta(paneId)?.title).toBe('代码审查助手')
    expect(getTerminalPaneMeta(paneId)?.titleLocked).toBe(true)
    expect(captions.at(-1)).toMatchObject({
      id: paneId,
      label: '代码审查助手',
      agentId: 'ag-bind-1',
      agentStatus: 'idle',
      agentMascot: mascot,
    })
    expect('statusDot' in (captions.at(-1) ?? {})).toBe(false)

    render(<TerminalWorkbenchPane paneId={paneId} active={true} />)
    act(() => {
      mockStateHandlers.get(sessionId)?.('connected')
    })
    // Initial title already matched; no redundant PATCH should be sent
    expect(mockApiJson).not.toHaveBeenCalled()

    // OSC remote title from shell/CLI must be ignored when bound to an agent
    act(() => {
      mockCanvasProps.get(sessionId)?.onRemoteTitle('zsh — ~/tmp')
    })
    expect(getTerminalPaneMeta(paneId)?.title).toBe('代码审查助手')
    expect(captions.at(-1)?.label).toBe('代码审查助手')

    // Live rename on the bound Agent immediately updates tab caption, pane meta, takeover, and sends one PATCH
    act(() => {
      setAgentStatuses({
        'ag-bind-1': {
          state: 'working',
          title: '性能优化专家',
          mascot,
        },
      })
    })
    expect(getTerminalPaneMeta(paneId)?.title).toBe('性能优化专家')
    expect(captions.at(-1)).toMatchObject({
      id: paneId,
      label: '性能优化专家',
      agentId: 'ag-bind-1',
      agentStatus: 'working',
    })
    expect(mockApiJson).toHaveBeenCalledTimes(1)
    expect(mockApiJson).toHaveBeenCalledWith(
      `/api/terminal/sessions/${sessionId}`,
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ title: '性能优化专家', titleLocked: true }),
      }),
    )

    // Subsequent status-only updates with the same title must NOT spam PATCH requests
    act(() => {
      setAgentStatuses({
        'ag-bind-1': {
          state: 'review',
          title: '性能优化专家',
          mascot,
          summary: '刚完成',
        },
      })
    })
    expect(mockApiJson).toHaveBeenCalledTimes(1)

    removeTerminalPaneMeta(paneId)
    offCaption()
  })

  test('bound CLI terminal syncs all 5 agent states + non-zero exit error, includes mascot/summary, and omits statusDot', () => {
    const mascot = { shape: 'squircle', color: '#60a5fa', eye: 2 }
    const paneId = 'terminal::bound-states'
    upsertTerminalPaneMeta(paneId, {
      title: 'Agent Five',
      titleLocked: true,
      cliId: 'agy',
      agentId: 'ag-states',
      cwd: '/Users/dev/app',
    })

    const captions: Array<InspectorCaptionEventDetail | undefined> = []
    const offCaption = onAppEvent('biu:inspector-caption', (detail) => {
      if (detail?.id === paneId) captions.push(detail)
    })

    render(<TerminalWorkbenchPane paneId={paneId} active={true} />)
    act(() => {
      mockStateHandlers.get('bound-states')?.('connected')
    })

    const states: Array<{ state: AgentActivityState; summary?: string; expectedSummary?: string }> = [
      { state: 'idle' },
      { state: 'working', expectedSummary: 'Working' },
      { state: 'waiting', expectedSummary: 'Waiting for approval' },
      { state: 'review', expectedSummary: 'Ready for review' },
      { state: 'error', summary: '出错了', expectedSummary: 'Stopped (出错了)' },
    ]

    for (const item of states) {
      act(() => {
        setAgentStatuses({
          'ag-states': {
            state: item.state,
            title: 'Agent Five',
            mascot,
            summary: item.summary,
          },
        })
      })
      const latest = captions.at(-1)
      expect(latest).toMatchObject({
        id: paneId,
        label: 'Agent Five',
        icon: 'acp:agy',
        agentId: 'ag-states',
        agentStatus: item.state,
        agentMascot: mascot,
        subtitle: '/Users/dev/app',
      })
      if (item.expectedSummary) {
        expect(latest?.statusSummary).toBe(item.expectedSummary)
      }
      expect('statusDot' in (latest ?? {})).toBe(false)
    }

    // Zero exit code preserves agent state
    act(() => {
      setAgentStatuses({
        'ag-states': {
          state: 'review',
          title: 'Agent Five',
          mascot,
        },
      })
    })
    act(() => {
      mockStateHandlers.get('bound-states')?.('exited', 0)
    })
    expect(captions.at(-1)?.agentStatus).toBe('review')
    expect('statusDot' in (captions.at(-1) ?? {})).toBe(false)

    // Non-zero exit code / local connection error do NOT synthesize client-side error;
    // Host `agent/state` is the single authoritative source of bound agent error status.
    act(() => {
      mockStateHandlers.get('bound-states')?.('exited', 137)
    })
    expect(captions.at(-1)?.agentStatus).toBe('review')
    expect('statusDot' in (captions.at(-1) ?? {})).toBe(false)

    act(() => {
      setAgentStatuses({
        'ag-states': {
          state: 'error',
          title: 'Agent Five',
          mascot,
          summary: 'exit 137',
        },
      })
    })
    expect(captions.at(-1)?.agentStatus).toBe('error')
    expect(captions.at(-1)?.statusSummary).toBe('Stopped (exit 137)')
    expect('statusDot' in (captions.at(-1) ?? {})).toBe(false)

    removeTerminalPaneMeta(paneId)
    offCaption()
  })

  test('focusing an active visible bound terminal tab auto-clears review after REVIEW_DWELL_MS, never auto-clears error, and clears error on explicit user interaction', () => {
    vi.useFakeTimers()
    const paneId = 'terminal::review-dwell'
    upsertTerminalPaneMeta(paneId, {
      title: 'Review Agent',
      titleLocked: true,
      cliId: 'claude-code',
      agentId: 'ag-review',
    })
    setAgentStatuses({
      'ag-review': {
        state: 'review',
        title: 'Review Agent',
      },
    })

    const reviewed: Array<{ agentId: string }> = []
    const offReviewed = onAppEvent('biu:agent-reviewed', (detail) => {
      if (detail) reviewed.push(detail)
    })

    // Inactive tab must not emit biu:agent-reviewed even after 1s
    const { rerender } = render(<TerminalWorkbenchPane paneId={paneId} active={false} />)
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(reviewed).toEqual([])

    // Activating tab (standalone caller omitting focused -> focused defaults to active) starts dwell timer; leaving before 500ms cancels it
    rerender(<TerminalWorkbenchPane paneId={paneId} active={true} />)
    act(() => {
      vi.advanceTimersByTime(REVIEW_DWELL_MS - 1)
    })
    expect(reviewed).toEqual([])
    rerender(<TerminalWorkbenchPane paneId={paneId} active={false} />)
    act(() => {
      vi.advanceTimersByTime(REVIEW_DWELL_MS)
    })
    expect(reviewed).toEqual([])

    // Staying active & focused for REVIEW_DWELL_MS emits biu:agent-reviewed for review state
    rerender(<TerminalWorkbenchPane paneId={paneId} active={true} />)
    act(() => {
      vi.advanceTimersByTime(REVIEW_DWELL_MS)
    })
    expect(reviewed).toEqual([{ agentId: 'ag-review' }])

    // Error state must NEVER be auto-cleared after 500ms (or even 2000ms) without user interaction
    act(() => {
      setAgentStatuses({
        'ag-review': {
          state: 'error',
          title: 'Review Agent',
        },
      })
    })
    act(() => {
      vi.advanceTimersByTime(REVIEW_DWELL_MS * 4)
    })
    expect(reviewed).toEqual([{ agentId: 'ag-review' }])

    // Modifier-only keyDown (e.g. Shift) does not clear error
    const paneEl = screen.getByTestId(`terminal-pane-${paneId}`)
    fireEvent.keyDown(paneEl, { key: 'Shift' })
    expect(reviewed).toEqual([{ agentId: 'ag-review' }])

    // Explicit user click (pointerDown) or typing (keyDown) clears error immediately
    fireEvent.pointerDown(paneEl)
    expect(reviewed).toEqual([{ agentId: 'ag-review' }, { agentId: 'ag-review' }])

    fireEvent.keyDown(paneEl, { key: 'Enter' })
    expect(reviewed).toEqual([
      { agentId: 'ag-review' },
      { agentId: 'ag-review' },
      { agentId: 'ag-review' },
    ])

    removeTerminalPaneMeta(paneId)
    offReviewed()
  })

  test('4-way split view only auto-clears review on the focused visible pane and respects document visibilityState', () => {
    vi.useFakeTimers()
    const origVisDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    let visibilityState: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    })

    const paneIds = [
      'terminal::agent-split-1',
      'terminal::agent-split-2',
      'terminal::agent-split-3',
      'terminal::agent-split-4',
    ]
    const statuses: Record<string, { state: AgentActivityState; title: string }> = {}
    for (let i = 0; i < paneIds.length; i += 1) {
      const id = `split-${i + 1}`
      upsertTerminalPaneMeta(paneIds[i]!, {
        title: `Agent ${i + 1}`,
        titleLocked: true,
        cliId: 'agy',
        agentId: id,
      })
      statuses[id] = { state: 'review', title: `Agent ${i + 1}` }
    }
    setAgentStatuses(statuses)

    const reviewed: string[] = []
    const offReviewed = onAppEvent('biu:agent-reviewed', (detail) => {
      if (detail?.agentId) reviewed.push(detail.agentId)
    })

    try {
      // All 4 panes are visible (`active={true}`), only pane 2 is focused (`focused={true}`)
      render(
        <>
          <TerminalWorkbenchPane paneId={paneIds[0]!} active={true} focused={false} />
          <TerminalWorkbenchPane paneId={paneIds[1]!} active={true} focused={true} />
          <TerminalWorkbenchPane paneId={paneIds[2]!} active={true} focused={false} />
          <TerminalWorkbenchPane paneId={paneIds[3]!} active={true} focused={false} />
        </>,
      )

      act(() => {
        vi.advanceTimersByTime(REVIEW_DWELL_MS)
      })
      // ONLY split-2 (focused) auto-cleared review; split-1/3/4 were NOT wiped!
      expect(reviewed).toEqual(['split-2'])

      // Now hide document and set split-2 back to review -> must NOT clear while hidden
      act(() => {
        visibilityState = 'hidden'
        document.dispatchEvent(new Event('visibilitychange'))
      })
      act(() => {
        setAgentStatuses({ ...statuses, 'split-2': { state: 'idle', title: 'Agent 2' } })
      })
      act(() => {
        setAgentStatuses({ ...statuses, 'split-2': { state: 'review', title: 'Agent 2' } })
      })
      act(() => {
        vi.advanceTimersByTime(REVIEW_DWELL_MS * 3)
      })
      expect(reviewed).toEqual(['split-2'])

      // Becoming visible starts the dwell timer and clears split-2 after REVIEW_DWELL_MS
      act(() => {
        visibilityState = 'visible'
        document.dispatchEvent(new Event('visibilitychange'))
      })
      act(() => {
        vi.advanceTimersByTime(REVIEW_DWELL_MS)
      })
      expect(reviewed).toEqual(['split-2', 'split-2'])
    } finally {
      if (origVisDescriptor) {
        Object.defineProperty(document, 'visibilityState', origVisDescriptor)
      } else {
        delete (document as { visibilityState?: unknown }).visibilityState
      }
      offReviewed()
      for (const id of paneIds) removeTerminalPaneMeta(id)
    }
  })

  test('plain unbound shell tab still emits statusDot and accepts OSC remote title updates', () => {
    const paneId = 'terminal::unbound-shell'
    upsertTerminalPaneMeta(paneId, {
      title: '终端',
      titleLocked: false,
      cwd: '/Users/dev/plain',
    })

    const captions: Array<InspectorCaptionEventDetail | undefined> = []
    const offCaption = onAppEvent('biu:inspector-caption', (detail) => {
      if (detail?.id === paneId) captions.push(detail)
    })

    render(<TerminalWorkbenchPane paneId={paneId} active={true} />)
    act(() => {
      mockStateHandlers.get('unbound-shell')?.('connected')
    })
    expect(captions.at(-1)).toMatchObject({
      id: paneId,
      label: '终端',
      icon: 'terminal',
      statusDot: 'connected',
      subtitle: '/Users/dev/plain',
    })
    expect('agentId' in (captions.at(-1) ?? {})).toBe(false)
    expect('agentStatus' in (captions.at(-1) ?? {})).toBe(false)

    // Unbound, unlocked shell tab allows OSC remote title updates
    act(() => {
      mockCanvasProps.get('unbound-shell')?.onRemoteTitle('vim README.md')
    })
    expect(getTerminalPaneMeta(paneId)?.title).toBe('vim README.md')
    expect(captions.at(-1)).toMatchObject({
      id: paneId,
      label: 'vim README.md',
      statusDot: 'connected',
    })

    removeTerminalPaneMeta(paneId)
    offCaption()
  })

  test('startup plugin hydrates unmounted background terminal tabs, reacts to agent status updates, and reconciles host sessions + takeover locks', async () => {
    const bgPaneId = 'terminal::bg-reload-1'
    upsertTerminalPaneMeta(bgPaneId, {
      title: '旧名字',
      titleLocked: true,
      cliId: 'agy',
      cwd: '/Users/dev/app',
      agentId: 'ag-bg-1',
    })

    const captions = new Map<string, InspectorCaptionEventDetail>()
    const offCaption = onAppEvent('biu:inspector-caption', (detail) => {
      if (detail?.id) captions.set(detail.id, detail)
    })

    const cleanups: Array<() => void> = []
    const fakeCtx = {
      slots: {
        place: vi.fn(() => ({ dispose: vi.fn() })),
      },
      effect: (fn: () => void | (() => void)) => {
        const res = fn()
        if (typeof res === 'function') cleanups.push(res)
      },
    } as unknown as Context

    // 1. Apply plugin WITHOUT mounting <TerminalWorkbenchPane>: persisted pane hydrates immediately!
    applyTerminalWeb(fakeCtx)
    expect(captions.get(bgPaneId)).toMatchObject({
      id: bgPaneId,
      label: '旧名字',
      icon: 'acp:agy',
      agentId: 'ag-bg-1',
      agentStatus: 'idle',
    })

    // 2. When GET /api/agents later populates agent-status, unmounted background tab updates live!
    setAgentStatuses({
      'ag-bg-1': {
        state: 'working',
        title: '后台智能体',
        mascot: { shape: 'gem', color: 'sky', eye: 2 },
        summary: '运行中',
      },
    })
    expect(captions.get(bgPaneId)).toMatchObject({
      id: bgPaneId,
      label: '后台智能体',
      icon: 'acp:agy',
      agentId: 'ag-bg-1',
      agentStatus: 'working',
      agentMascot: { shape: 'gem', color: 'sky', eye: 2 },
      statusSummary: 'Working',
    })

    // 3. Reconciling from GET /api/terminal/sessions recovers host-known panes & restores takeover locks
    mockApiJson.mockImplementationOnce(async (path: string) => {
      if (path === '/api/terminal/sessions') {
        return {
          sessions: [
            {
              id: 'agent-ag-host-2',
              title: 'Host Agent',
              titleLocked: true,
              cwd: '/Users/dev/host',
              shell: '/bin/zsh',
              cliId: 'claude-code',
              agentId: 'ag-host-2',
              pid: 123,
              cols: 80,
              rows: 24,
              createdAt: 1,
              lastActiveAt: 1,
              exited: false,
            },
            {
              id: 'bg-reload-1',
              title: '后台智能体',
              titleLocked: true,
              cwd: '/Users/dev/app',
              shell: '/bin/zsh',
              cliId: 'agy',
              agentId: 'ag-bg-1',
              pid: 124,
              cols: 80,
              rows: 24,
              createdAt: 1,
              lastActiveAt: 1,
              exited: true,
              exitCode: 0,
            },
          ],
        }
      }
      return {}
    })

    await reconcileTerminalSessionsFromHost('终端')
    expect(getTerminalPaneMeta('terminal::agent-ag-host-2')).toMatchObject({
      agentId: 'ag-host-2',
      cliId: 'claude-code',
    })
    expect(captions.get('terminal::agent-ag-host-2')).toMatchObject({
      id: 'terminal::agent-ag-host-2',
      icon: 'acp:claude-code',
      agentId: 'ag-host-2',
    })

    // 4. Re-opening terminal for an already-bound (agentId, cliId) focuses & reuses the deterministic tab
    setTerminalEngine('ag-host-2', 'claude-code', 'agent-ag-host-2')
    emitAppEvent('biu:inspector-opened', { opened: ['terminal::agent-ag-host-2'] })
    const reusedPane = openTerminalWorkbenchTab({ cliId: 'claude-code', mode: 'interactive', agentId: 'ag-host-2' })
    expect(reusedPane).toBe('terminal::agent-ag-host-2')

    syncAllTerminalPaneCaptions('终端')
    for (const fn of cleanups) fn()
    removeTerminalPaneMeta(bgPaneId)
    removeTerminalPaneMeta('terminal::agent-ag-host-2')
    offCaption()
  })

  test('re-opening agy for an agent with a legacy random-ID live Host binding focuses the legacy pane instead of spawning a new pane', () => {
    const legacyPaneId = 'terminal::mxvu7djbuwbrr3'
    upsertTerminalPaneMeta(legacyPaneId, {
      title: 'AI 修复专员',
      titleLocked: true,
      cliId: 'agy',
      cwd: '/Users/a97/Documents/ChatGPT/cordis-web',
      agentId: 'vpgmfebj9k1b',
    })
    setTerminalEngine('vpgmfebj9k1b', 'agy', 'mxvu7djbuwbrr3')

    const activatedTabs: string[] = []
    const offTab = onAppEvent('biu:workbench-tab', (detail) => {
      const tabId = typeof detail === 'string' ? detail : detail?.tabId
      if (tabId) activatedTabs.push(tabId)
    })

    const returnedPane = openTerminalWorkbenchTab({
      cliId: 'agy',
      mode: 'interactive',
      cwd: '/Users/a97/Documents/ChatGPT/cordis-web',
      title: 'AI 修复专员',
      agentId: 'vpgmfebj9k1b',
    })

    expect(returnedPane).toBe(legacyPaneId)
    expect(activatedTabs.at(-1)).toBe(legacyPaneId)
    expect(getTerminalPaneMeta('terminal::agent-vpgmfebj9k1b')).toBeUndefined()

    offTab()
    removeTerminalPaneMeta(legacyPaneId)
  })

  test('reconcileTerminalSessionsFromHost removes stale dead paneStore meta while keeping open tabs intact', async () => {
    const stalePaneId = 'terminal::stale-dead-session'
    const openPaneId = 'terminal::still-open-session'
    const livePaneId = 'terminal::live-host-session'

    upsertTerminalPaneMeta(stalePaneId, {
      title: 'Stale CLI',
      cliId: 'agy',
      agentId: 'agent-stale',
    })
    upsertTerminalPaneMeta(openPaneId, {
      title: 'Open Local Tab',
      cliId: 'agy',
      agentId: 'agent-open',
    })

    mockApiJson.mockImplementationOnce(async (path: string) => {
      if (path === '/api/terminal/sessions') {
        return {
          sessions: [
            {
              id: 'live-host-session',
              title: 'Live CLI',
              cwd: '/tmp',
              cliId: 'agy',
              agentId: 'agent-live',
              exited: false,
            },
          ],
        }
      }
      return {}
    })

    try {
      await reconcileTerminalSessionsFromHost('终端', new Set([openPaneId]))
      expect(getTerminalPaneMeta(stalePaneId)).toBeUndefined()
      expect(getTerminalPaneMeta(openPaneId)?.agentId).toBe('agent-open')
      expect(getTerminalPaneMeta(livePaneId)?.agentId).toBe('agent-live')
    } finally {
      removeTerminalPaneMeta(stalePaneId)
      removeTerminalPaneMeta(openPaneId)
      removeTerminalPaneMeta(livePaneId)
    }
  })

  test('biu:terminal-session-exit updates plain shell runtime state and Host agent/state drives bound agent error status', () => {
    const cleanups: Array<() => void> = []
    const fakeCtx = {
      slots: {
        place: vi.fn(() => ({ dispose: vi.fn() })),
      },
      effect: (fn: () => void | (() => void)) => {
        const res = fn()
        if (typeof res === 'function') cleanups.push(res)
      },
    } as unknown as Context

    const captions = new Map<string, InspectorCaptionEventDetail>()
    const offCaption = onAppEvent('biu:inspector-caption', (detail) => {
      if (detail?.id) captions.set(detail.id, detail)
    })

    try {
      applyTerminalWeb(fakeCtx)
      setTerminalEngine('ag-detached', 'agy', 'agent-ag-detached')
      const paneId = openTerminalWorkbenchTab({
        cliId: 'agy',
        mode: 'interactive',
        agentId: 'ag-detached',
        title: 'Detached CLI',
        terminalSessionId: 'agent-ag-detached',
      })
      emitAppEvent('biu:inspector-pane-closed', paneId)

      // Host emits terminal/session-exit + authoritative agent/state with error & cleared binding
      emitAppEvent('biu:terminal-session-exit', {
        sessionId: 'agent-ag-detached',
        agentId: 'ag-detached',
        exitCode: 137,
      })
      applyHostAgentState({
        agentId: 'ag-detached',
        revision: nextRev('ag-detached'),
        state: 'error',
        errorReason: 'exit_137',
        engine: { kind: 'native' },
        updatedAt: Date.now(),
      })
      expect(getAgentTerminalBinding('ag-detached')).toBeNull()
      expect(getTerminalPaneRuntimeState(paneId)).toEqual({ connState: 'exited', exitCode: 137 })
      expect(captions.get(paneId)?.agentStatus).toBe('error')
    } finally {
      for (const fn of cleanups) fn()
      offCaption()
      removeTerminalPaneMeta('terminal::agent-ag-detached')
    }
  })

  test('resetWorkspaceClientCaches clears terminal paneStore, runtimeStateByPane, and agent-status store', () => {
    setTerminalEngine('ag-ws-1', 'claude-code', 'agent-ag-ws-1')
    const paneId = openTerminalWorkbenchTab({
      cliId: 'claude-code',
      mode: 'interactive',
      agentId: 'ag-ws-1',
      title: 'Workspace 1 CLI',
      terminalSessionId: 'agent-ag-ws-1',
    })
    expect(getTerminalPanesSnapshot().has(paneId)).toBe(true)
    expect(getAgentTerminalBinding('ag-ws-1')?.terminalSessionId).toBe('agent-ag-ws-1')

    resetWorkspaceClientCaches()
    expect(getTerminalPanesSnapshot().size).toBe(0)
    expect(getTerminalPaneMeta(paneId)).toBeUndefined()
    expect(getTerminalPaneRuntimeState(paneId)).toBeUndefined()
    expect(getAgentTerminalBinding('ag-ws-1')).toBeNull()
  })

  test('switching CLIs from a legacy random-ID binding awaits POST /api/agents/:id/engine before focusing the new CLI tab', async () => {
    const legacySessionId = 'legacyrand99'
    const legacyPaneId = `terminal::${legacySessionId}`
    const agentId = 'ag-legacy-switch'
    const newSessionId = `agent-${agentId}`
    const newPaneId = `terminal::${newSessionId}`

    upsertTerminalPaneMeta(legacyPaneId, {
      title: 'Legacy Agent',
      titleLocked: true,
      cliId: 'agy',
      agentId,
    })
    setTerminalEngine(agentId, 'agy', legacySessionId)

    let resolveSwitch!: () => void
    const switchGate = new Promise<void>((resolve) => {
      resolveSwitch = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes(`/api/agents/${agentId}/engine`)) {
          await switchGate
          return new Response(
            JSON.stringify({
              ok: true,
              agentId,
              terminalSessionId: newSessionId,
              terminalSession: { id: newSessionId, cliId: 'claude-code', agentId, title: 'Legacy Agent' },
              agentState: {
                agentId,
                revision: nextRev(agentId),
                state: 'idle',
                engine: {
                  kind: 'terminal-cli',
                  terminal: { cliId: 'claude-code', terminalSessionId: newSessionId, fallbackKind: 'native' },
                },
                updatedAt: Date.now(),
              },
              config: null,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({}), { status: 200 })
      }),
    )

    const activatedTabs: string[] = []
    const offTab = onAppEvent('biu:workbench-tab', (detail) => {
      const tabId = typeof detail === 'string' ? detail : detail?.tabId
      if (tabId) activatedTabs.push(tabId)
    })

    try {
      const returnedPane = openTerminalWorkbenchTab({
        cliId: 'claude-code',
        mode: 'interactive',
        agentId,
        title: 'Legacy Agent',
      })
      expect(returnedPane).toBe(newPaneId)

      // Before Host atomic engine switch finishes, new tab must NOT have been focused yet
      await Promise.resolve()
      expect(activatedTabs).toEqual([])

      resolveSwitch()
      await vi.waitFor(() => expect(activatedTabs).toEqual([newPaneId]))
      expect(getAgentTerminalBinding(agentId)).toEqual({
        cliId: 'claude-code',
        terminalSessionId: newSessionId,
        fallbackKind: 'native',
      })
    } finally {
      offTab()
      removeTerminalPaneMeta(legacyPaneId)
      removeTerminalPaneMeta(newPaneId)
    }
  })

  test('unrelated agent status updates and unrelated terminal pane updates do not re-render TerminalWorkbenchPane', () => {
    const boundPaneId = 'terminal::agent-ag-a'
    const shellPaneId = 'terminal::plain-shell-1'
    const otherPaneId = 'terminal::other-shell-2'

    upsertTerminalPaneMeta(boundPaneId, {
      title: 'Agent A',
      titleLocked: true,
      cliId: 'claude-code',
      agentId: 'ag-a',
    })
    upsertTerminalPaneMeta(shellPaneId, {
      title: 'Plain Shell',
      titleLocked: true,
    })

    const initialAgA = { state: 'idle' as AgentActivityState, title: 'Agent A', summary: '空闲' }
    setAgentStatuses(
      new Map([
        ['ag-a', initialAgA],
        ['ag-b', { state: 'idle' as AgentActivityState, title: 'Agent B', summary: '空闲' }],
      ]),
    )

    let boundRenderCount = 0
    let shellRenderCount = 0

    render(
      <>
        <Profiler
          id="bound-pane"
          onRender={() => {
            boundRenderCount += 1
          }}
        >
          <TerminalWorkbenchPane paneId={boundPaneId} active={true} />
        </Profiler>
        <Profiler
          id="shell-pane"
          onRender={() => {
            shellRenderCount += 1
          }}
        >
          <TerminalWorkbenchPane paneId={shellPaneId} active={false} />
        </Profiler>
      </>,
    )

    // Reset counts after initial mount & effects settle
    boundRenderCount = 0
    shellRenderCount = 0

    // 1) Unrelated agent status ticks MUST NOT re-render either pane
    act(() => {
      setAgentStatuses(
        new Map([
          ['ag-a', initialAgA],
          ['ag-b', { state: 'working', title: 'Agent B', summary: '执行工具' }],
        ]),
      )
      setAgentStatuses(
        new Map([
          ['ag-a', initialAgA],
          ['ag-b', { state: 'review', title: 'Agent B', summary: '刚完成' }],
          ['ag-c', { state: 'waiting', title: 'Agent C', summary: '等待确认' }],
        ]),
      )
    })
    expect(boundRenderCount).toBe(0)
    expect(shellRenderCount).toBe(0)

    // 2) Unrelated terminal pane store updates MUST NOT re-render either pane
    act(() => {
      upsertTerminalPaneMeta(otherPaneId, { title: 'Other Shell', titleLocked: true })
      upsertTerminalPaneMeta(otherPaneId, { title: 'Other Shell Renamed', titleLocked: true })
    })
    expect(boundRenderCount).toBe(0)
    expect(shellRenderCount).toBe(0)

    // 3) Bound agent's own status change re-renders ONLY the bound pane, NOT the plain shell pane
    act(() => {
      setAgentStatuses(
        new Map([
          ['ag-a', { state: 'working', title: 'Agent A', summary: '思考中' }],
          ['ag-b', { state: 'review', title: 'Agent B', summary: '刚完成' }],
        ]),
      )
    })
    expect(boundRenderCount).toBeGreaterThanOrEqual(1)
    expect(shellRenderCount).toBe(0)

    removeTerminalPaneMeta(boundPaneId)
    removeTerminalPaneMeta(shellPaneId)
    removeTerminalPaneMeta(otherPaneId)
  })
})
