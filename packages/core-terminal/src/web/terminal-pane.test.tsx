// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { useEffect } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { emitAppEvent, onAppEvent, type InspectorCaptionEventDetail } from '@biu/web-client/app-events'
import type { TerminalCanvasProps } from './terminal-canvas.tsx'
import { TerminalToolbar } from './terminal-toolbar.tsx'
import { openTerminalWorkbenchTab } from './index.tsx'
import {
  consumeTerminalPendingCommand,
  getTerminalPaneMeta,
  removeTerminalPaneMeta,
  upsertTerminalPaneMeta,
} from './terminal-store.ts'

const mockSendInputs = vi.hoisted(() => new Map<string, ReturnType<typeof vi.fn>>())
const mockStateHandlers = vi.hoisted(() => new Map<string, TerminalCanvasProps['onStateChange']>())
const mockCanvasProps = vi.hoisted(() => new Map<string, TerminalCanvasProps>())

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
  cleanup()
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
})
