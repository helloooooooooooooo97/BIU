// @vitest-environment jsdom
import { useEffect } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { onAppEvent } from '@biu/web-client/app-events'
import type { TerminalCanvasProps } from './terminal-canvas.tsx'
import { TerminalToolbar } from './terminal-toolbar.tsx'
import { openTerminalWorkbenchTab } from './index.tsx'
import {
  consumeTerminalPendingCommand,
  getTerminalPaneMeta,
  removeTerminalPaneMeta,
} from './terminal-store.ts'

const mockSendInputs = vi.hoisted(() => new Map<string, ReturnType<typeof vi.fn>>())

vi.mock('./terminal-canvas.tsx', () => ({
  TerminalCanvas: ({ sessionId, onRegisterControls }: TerminalCanvasProps) => {
    useEffect(() => {
      const sendInput = vi.fn()
      mockSendInputs.set(sessionId, sendInput)
      onRegisterControls({
        clear: vi.fn(),
        restart: vi.fn(async () => {}),
        focus: vi.fn(),
        sendInput,
      })
      return () => {
        onRegisterControls(null)
        mockSendInputs.delete(sessionId)
      }
    }, [sessionId, onRegisterControls])
    return <div data-testid="mock-terminal-canvas" />
  },
}))

import { TerminalWorkbenchPane } from './terminal-pane.tsx'

afterEach(() => {
  cleanup()
  localStorage.clear()
  mockSendInputs.clear()
})

describe('core-terminal web UI', () => {
  test('TerminalToolbar supports inline rename commit & cancel and launches CLI tabs', () => {
    const onRename = vi.fn()
    const onClear = vi.fn()
    const onRestart = vi.fn()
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
        onClear={onClear}
        onRestart={onRestart}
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

    fireEvent.click(screen.getByTestId('terminal-clear-btn'))
    expect(onClear).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('terminal-restart-btn'))
    expect(onRestart).toHaveBeenCalledTimes(1)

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

  test('TerminalWorkbenchPane injects formatted BIU context on button click and handles biu:terminal-send-context only when active', () => {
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

    const injectButtons = screen.getAllByTestId('terminal-inject-context')
    fireEvent.click(injectButtons[0])

    expect(activeSend).toHaveBeenCalledTimes(1)
    const injected = activeSend?.mock.calls[0]?.[0] as string
    expect(injected).toContain('[BIU Context]')
    expect(injected).toContain('route: /w/ws-demo/pages/record/page-42')
    expect(injected).toContain('workspace: ws-demo')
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
})
