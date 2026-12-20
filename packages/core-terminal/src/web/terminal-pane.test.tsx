// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { useEffect } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { emitAppEvent, onAppEvent, type InspectorCaptionEventDetail } from '@biu/web-client/app-events'
import {
  clearAgentStatusesForTests,
  setAgentStatuses,
  type AgentActivityState,
} from '@biu/web-client/agent-status'
import type { TerminalCanvasProps } from './terminal-canvas.tsx'
import { TerminalToolbar } from './terminal-toolbar.tsx'
import type { Context } from 'cordis'
import {
  getTerminalTakeoverForAgent,
  getTerminalTakeoversSnapshot,
  resetTerminalTakeovers,
} from '@biu/web-client/terminal-takeover'
import { apply as applyTerminalWeb, openTerminalWorkbenchTab } from './index.tsx'
import {
  peekTerminalPendingCommand,
  consumeTerminalPendingCommand,
  getTerminalPaneMeta,
  publishTerminalTakeoverForPane,
  reconcileTerminalSessionsFromHost,
  removeTerminalPaneMeta,
  syncAllTerminalPaneCaptions,
  syncTerminalPaneCaption,
  upsertTerminalPaneMeta,
} from './terminal-store.ts'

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
  resetTerminalTakeovers()
  clearAgentStatusesForTests()
  mockApiJson.mockClear()
  localStorage.clear()
  mockSendInputs.clear()
  mockStateHandlers.clear()
  mockCanvasProps.clear()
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

  test('openTerminalWorkbenchTab persists agentId only for interactive mode and forwards it to TerminalCanvas', () => {
    const interactivePaneId = openTerminalWorkbenchTab({
      cliId: 'claude-code',
      mode: 'interactive',
      agentId: '  ag-42  ',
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

  test('external CLI with agentId publishes takeover immediately; biu CLI and non-agent tabs do not', () => {
    const agyPane = openTerminalWorkbenchTab({ cliId: 'agy', mode: 'interactive', agentId: 'ag-1', title: 'Agent One' })
    const agyMeta = getTerminalPaneMeta(agyPane)!
    expect(getTerminalTakeoverForAgent('ag-1')).toEqual({
      agentId: 'ag-1',
      paneId: agyPane,
      sessionId: agyMeta.sessionId,
      cliId: 'agy',
      cliLabel: 'Antigravity CLI',
      title: 'Agent One',
    })

    const claudePane = openTerminalWorkbenchTab({ cliId: 'claude-code', mode: 'interactive', agentId: 'ag-2' })
    expect(getTerminalTakeoverForAgent('ag-2')).toMatchObject({ paneId: claudePane, cliLabel: 'Claude Code' })

    openTerminalWorkbenchTab({ cliId: 'biu', mode: 'interactive', agentId: 'ag-3', initialCommand: 'biu attach ag-3' })
    openTerminalWorkbenchTab({ cliId: 'agy', mode: 'interactive' })
    openTerminalWorkbenchTab({ cliId: 'agy', mode: 'install', agentId: 'ag-4' })
    expect(getTerminalTakeoverForAgent('ag-3')).toBeNull()
    expect(getTerminalTakeoverForAgent('ag-4')).toBeNull()
    expect(Array.from(getTerminalTakeoversSnapshot().keys()).sort()).toEqual(['ag-1', 'ag-2'])
  })

  test('TerminalWorkbenchPane keeps takeover while live and clears it on exited/error', () => {
    const paneId = openTerminalWorkbenchTab({ cliId: 'agy', mode: 'interactive', agentId: 'ag-5' })
    const sessionId = getTerminalPaneMeta(paneId)!.sessionId
    render(<TerminalWorkbenchPane paneId={paneId} active={true} />)
    expect(getTerminalTakeoverForAgent('ag-5')?.paneId).toBe(paneId)

    for (const live of ['connected', 'reconnecting', 'connecting'] as const) {
      act(() => mockStateHandlers.get(sessionId)?.(live))
      expect(getTerminalTakeoverForAgent('ag-5')?.paneId).toBe(paneId)
    }
    act(() => mockStateHandlers.get(sessionId)?.('exited', 0))
    expect(getTerminalTakeoverForAgent('ag-5')).toBeNull()
    act(() => mockStateHandlers.get(sessionId)?.('connected'))
    expect(getTerminalTakeoverForAgent('ag-5')?.paneId).toBe(paneId)
    act(() => mockStateHandlers.get(sessionId)?.('error'))
    expect(getTerminalTakeoverForAgent('ag-5')).toBeNull()
  })

  test('closing a bound external CLI tab detaches view only; closing shell/biu or releasing takeover DELETEs the session', async () => {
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
      // 1) Closing a bound external CLI workbench tab detaches view ONLY (does NOT kill PTY or clear takeover/meta)
      const paneA = openTerminalWorkbenchTab({ cliId: 'claude-code', mode: 'interactive', agentId: 'ag-6' })
      expect(paneA).toBe('terminal::agent-ag-6')
      const sessionA = getTerminalPaneMeta(paneA)!.sessionId
      expect(sessionA).toBe('agent-ag-6')
      expect(getTerminalTakeoverForAgent('ag-6')).not.toBeNull()
      emitAppEvent('biu:inspector-pane-closed', paneA)
      expect(getTerminalTakeoverForAgent('ag-6')).toMatchObject({ paneId: paneA, cliId: 'claude-code' })
      expect(getTerminalPaneMeta(paneA)).toMatchObject({ agentId: 'ag-6', cliId: 'claude-code' })
      expect(mockApiJson).not.toHaveBeenCalledWith(`/api/terminal/sessions/${sessionA}`, { method: 'DELETE' })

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

      // 2) Release by agentId — takeover stays locked while DELETE (host flushAndUnregister) is in-flight
      let resolveDeleteB: (() => void) | null = null
      mockApiJson.mockImplementationOnce(
        () =>
          new Promise<Record<string, unknown>>((resolve) => {
            resolveDeleteB = () => resolve({ ok: true })
          }),
      )
      const paneB = openTerminalWorkbenchTab({ cliId: 'agy', mode: 'interactive', agentId: 'ag-7' })
      const sessionB = getTerminalPaneMeta(paneB)!.sessionId
      emitAppEvent('biu:release-terminal-takeover', { agentId: 'ag-7' })
      await vi.waitFor(() =>
        expect(mockApiJson).toHaveBeenCalledWith(`/api/terminal/sessions/${sessionB}`, { method: 'DELETE' }),
      )
      expect(getTerminalTakeoverForAgent('ag-7')).not.toBeNull()
      expect(getTerminalPaneMeta(paneB)).toBeUndefined()
      expect(closedPanes).toContain(paneB)
      resolveDeleteB!()
      await vi.waitFor(() => expect(getTerminalTakeoverForAgent('ag-7')).toBeNull())

      // 3) Release by explicit paneId — even if DELETE fails, finally still clears takeover
      let rejectDeleteC: ((err: Error) => void) | null = null
      mockApiJson.mockImplementationOnce(
        () =>
          new Promise<Record<string, unknown>>((_resolve, reject) => {
            rejectDeleteC = reject
          }),
      )
      const paneC = openTerminalWorkbenchTab({ cliId: 'agy', mode: 'interactive', agentId: 'ag-8' })
      const sessionC = getTerminalPaneMeta(paneC)!.sessionId
      emitAppEvent('biu:release-terminal-takeover', { agentId: 'ag-8', paneId: paneC })
      await vi.waitFor(() =>
        expect(mockApiJson).toHaveBeenCalledWith(`/api/terminal/sessions/${sessionC}`, { method: 'DELETE' }),
      )
      expect(getTerminalTakeoverForAgent('ag-8')).not.toBeNull()
      rejectDeleteC!(new Error('network error'))
      await vi.waitFor(() => expect(getTerminalTakeoverForAgent('ag-8')).toBeNull())
      expect(closedPanes).toContain(paneC)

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
      const paneId = openTerminalWorkbenchTab({ cliId: 'agy', mode: 'interactive', agentId: 'ag-9', title: 'Nine' })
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
      // takeover untouched by focusing
      expect(getTerminalTakeoverForAgent('ag-9')?.paneId).toBe(paneId)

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

  test('openTerminalWorkbenchTab enforces deterministic single-instance terminal::agent-<agentId> and handles CLI switch cleanly', () => {
    const pane1 = openTerminalWorkbenchTab({ cliId: 'agy', mode: 'interactive', agentId: 'ag-det-1' })
    expect(pane1).toBe('terminal::agent-ag-det-1')
    expect(getTerminalPaneMeta(pane1)?.sessionId).toBe('agent-ag-det-1')
    expect(peekTerminalPendingCommand(pane1)).toBe('agy')

    // Consume pendingCommand as if PTY already started
    expect(consumeTerminalPendingCommand(pane1, 'agy')).toBe('agy')
    expect(peekTerminalPendingCommand(pane1)).toBeUndefined()

    // Re-opening SAME (agentId, cliId) focuses existing pane WITHOUT overwriting pendingCommand or deleting PTY
    const pane2 = openTerminalWorkbenchTab({ cliId: 'agy', mode: 'interactive', agentId: 'ag-det-1' })
    expect(pane2).toBe('terminal::agent-ag-det-1')
    expect(peekTerminalPendingCommand(pane2)).toBeUndefined()
    expect(mockApiJson).not.toHaveBeenCalled()

    // Switching to a DIFFERENT cliId on the same Agent destroys old PTY, bumps launchSeq, and reuses terminal::agent-<agentId>
    const seqBefore = getTerminalPaneMeta(pane1)?.launchSeq ?? 0
    expect(seqBefore).toBeGreaterThan(0)
    const pane3 = openTerminalWorkbenchTab({ cliId: 'claude-code', mode: 'interactive', agentId: 'ag-det-1' })
    expect(pane3).toBe('terminal::agent-ag-det-1')
    expect(mockApiJson).toHaveBeenCalledWith('/api/terminal/sessions/agent-ag-det-1', { method: 'DELETE' })
    expect(getTerminalPaneMeta(pane3)?.cliId).toBe('claude-code')
    const seqAfterSwitch = getTerminalPaneMeta(pane3)?.launchSeq ?? 0
    expect(seqAfterSwitch).toBeGreaterThan(seqBefore)
    expect(peekTerminalPendingCommand(pane3)).toBe('claude')
    expect(getTerminalTakeoverForAgent('ag-det-1')?.cliId).toBe('claude-code')

    // Releasing (removing meta) and immediately re-opening the same deterministic paneId still produces a strictly higher launchSeq
    removeTerminalPaneMeta(pane3)
    resetTerminalTakeovers()
    const pane4 = openTerminalWorkbenchTab({ cliId: 'codex', mode: 'interactive', agentId: 'ag-det-1' })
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
        statusSummary: '待确认',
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

  test('terminal.css gives .biu-terminal-stage balanced --biu-pad-page horizontal padding with inspector-pane container fallback', () => {
    const css = readFileSync(resolve(import.meta.dirname, 'terminal.css'), 'utf8')
    expect(css).toMatch(
      /\.biu-terminal-stage\s*\{[^}]*box-sizing:\s*border-box[^}]*padding:\s*10px\s+var\(--biu-pad-page,\s*24px\)\s+12px/s,
    )
    expect(css).toMatch(
      /@container\s+inspector-pane\s*\(max-width:\s*960px\)\s*\{\s*\.biu-terminal-stage\s*\{[^}]*padding-left:\s*clamp\(24px,\s*calc\(\(100cqi\s*-\s*640px\)\s*\/\s*2\),\s*var\(--biu-pad-page,\s*80px\)\)[^}]*padding-right:\s*clamp\(24px,\s*calc\(\(100cqi\s*-\s*640px\)\s*\/\s*2\),\s*var\(--biu-pad-page,\s*80px\)\)/s,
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
    expect(getTerminalTakeoverForAgent('ag-bind-1')?.title).toBe('性能优化专家')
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

    const states: Array<{ state: AgentActivityState; summary?: string }> = [
      { state: 'idle' },
      { state: 'working', summary: '运行中' },
      { state: 'waiting', summary: '待确认' },
      { state: 'review', summary: '刚完成' },
      { state: 'error', summary: '出错了' },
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
      if (item.summary) {
        expect(latest?.statusSummary).toBe(item.summary)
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

    // Non-zero exit code overrides boundAgentStatus to 'error'
    act(() => {
      mockStateHandlers.get('bound-states')?.('exited', 137)
    })
    expect(captions.at(-1)?.agentStatus).toBe('error')
    expect('statusDot' in (captions.at(-1) ?? {})).toBe(false)

    // Connection error also overrides boundAgentStatus to 'error'
    act(() => {
      mockStateHandlers.get('bound-states')?.('connected')
    })
    expect(captions.at(-1)?.agentStatus).toBe('review')
    act(() => {
      mockStateHandlers.get('bound-states')?.('error')
    })
    expect(captions.at(-1)?.agentStatus).toBe('error')
    expect('statusDot' in (captions.at(-1) ?? {})).toBe(false)

    removeTerminalPaneMeta(paneId)
    offCaption()
  })

  test('focusing an active bound terminal tab in review/error state emits biu:agent-reviewed after 500ms dwell', () => {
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

    // Activating tab starts the 500ms dwell timer; leaving before 500ms cancels it
    rerender(<TerminalWorkbenchPane paneId={paneId} active={true} />)
    act(() => {
      vi.advanceTimersByTime(499)
    })
    expect(reviewed).toEqual([])
    rerender(<TerminalWorkbenchPane paneId={paneId} active={false} />)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(reviewed).toEqual([])

    // Staying active for 500ms emits biu:agent-reviewed for review state
    rerender(<TerminalWorkbenchPane paneId={paneId} active={true} />)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(reviewed).toEqual([{ agentId: 'ag-review' }])

    // Also works for error state
    act(() => {
      setAgentStatuses({
        'ag-review': {
          state: 'error',
          title: 'Review Agent',
        },
      })
    })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(reviewed).toEqual([{ agentId: 'ag-review' }, { agentId: 'ag-review' }])

    removeTerminalPaneMeta(paneId)
    offReviewed()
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
      statusSummary: '运行中',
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
    // Live external CLI restores takeover lock; exited session does NOT lock Web composer
    expect(getTerminalTakeoverForAgent('ag-host-2')?.paneId).toBe('terminal::agent-ag-host-2')
    expect(getTerminalTakeoverForAgent('ag-bg-1')).toBeNull()

    // 4. Re-opening terminal for an already-open bound (agentId, cliId) focuses & reuses the deterministic tab
    emitAppEvent('biu:inspector-opened', { opened: ['terminal::agent-ag-host-2'] })
    const reusedPane = openTerminalWorkbenchTab({ cliId: 'claude-code', mode: 'interactive', agentId: 'ag-host-2' })
    expect(reusedPane).toBe('terminal::agent-ag-host-2')

    syncAllTerminalPaneCaptions('终端')
    for (const fn of cleanups) fn()
    removeTerminalPaneMeta(bgPaneId)
    removeTerminalPaneMeta('terminal::agent-ag-host-2')
    offCaption()
  })

  test('re-opening agy for an agent with a legacy random-ID live takeover focuses the legacy pane instead of spawning an empty bare-shell deterministic pane', () => {
    // Simulate a legacy pre-deterministic live agy session hydrated from biu-pty-daemon
    const legacyPaneId = 'terminal::mxvu7djbuwbrr3'
    upsertTerminalPaneMeta(legacyPaneId, {
      title: 'AI 修复专员',
      titleLocked: true,
      cliId: 'agy',
      cwd: '/Users/a97/Documents/ChatGPT/cordis-web',
      agentId: 'vpgmfebj9k1b',
    })
    publishTerminalTakeoverForPane(legacyPaneId)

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
    // Must NOT create a bare empty deterministic pane without cliId/pendingCommand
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
})
