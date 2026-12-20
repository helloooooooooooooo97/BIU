// @vitest-environment jsdom
import { createElement } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'

const mockApiJson = vi.hoisted(() => vi.fn())

vi.mock('@biu/web-client/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@biu/web-client/api-client')>()),
  apiJson: mockApiJson,
}))

vi.mock('@biu/web-client/workspace-transport', () => ({
  resolveWorkspaceWsUrl: vi.fn(async () => 'ws://localhost/ws/terminal?id=test'),
}))

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    cols = 80
    rows = 24
    options: Record<string, unknown> = {}
    buffer = { active: { viewportY: 0, baseY: 0 } }
    loadAddon() {}
    open() {}
    onData() {
      return { dispose() {} }
    }
    onScroll() {
      return { dispose() {} }
    }
    clear() {}
    reset() {}
    write() {}
    focus() {}
    dispose() {}
  },
}))

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon {
    fit() {}
  },
}))

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class MockWebLinksAddon {},
}))

import {
  TERMINAL_FONT_SIZE,
  TERMINAL_LINE_HEIGHT,
  TerminalCanvas,
  resolveTerminalFontFamily,
} from './terminal-canvas.tsx'

afterEach(() => {
  cleanup()
  mockApiJson.mockReset()
  document.documentElement.style.removeProperty('--font-mono')
  vi.unstubAllGlobals()
})

describe('terminal-canvas font configuration', () => {
  test('uses 12px font size so CLI matches chat visual scale', () => {
    expect(TERMINAL_FONT_SIZE).toBe(12)
    expect(TERMINAL_LINE_HEIGHT).toBe(1.35)
  })

  test('resolves --font-mono to a concrete font stack without CSS var()', () => {
    document.documentElement.style.setProperty(
      '--font-mono',
      '"SF Mono", "JetBrains Mono", ui-monospace, monospace',
    )
    const resolved = resolveTerminalFontFamily()
    expect(resolved).toBe('"SF Mono", "JetBrains Mono", ui-monospace, monospace')
    expect(resolved).not.toContain('var(')
  })

  test('falls back to a concrete monospace stack when --font-mono is unset or unresolved', () => {
    const fallbackUnset = resolveTerminalFontFamily()
    expect(fallbackUnset).not.toContain('var(')
    expect(fallbackUnset).toContain('ui-monospace')

    document.documentElement.style.setProperty('--font-mono', 'var(--font-mono)')
    const fallbackRecursive = resolveTerminalFontFamily()
    expect(fallbackRecursive).not.toContain('var(')
    expect(fallbackRecursive).toContain('ui-monospace')
  })
})

describe('terminal-canvas pendingCommand consumption safety (StrictMode / retry)', () => {
  test('reads pendingCommand non-destructively before POST and only consumes it AFTER POST succeeds', async () => {
    class MockResizeObserver {
      observe() {}
      disconnect() {}
    }
    class MockWebSocket {
      static OPEN = 1
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((e: MessageEvent) => void) | null = null
      onclose: ((e: CloseEvent) => void) | null = null
      send() {}
      close() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver)
    vi.stubGlobal('WebSocket', MockWebSocket)

    let storedPending: string | undefined = 'claude --resume s-1'
    const peek = vi.fn(() => storedPending)
    const consume = vi.fn((expected?: string) => {
      if (expected !== undefined && storedPending !== expected) return undefined
      const cmd = storedPending
      storedPending = undefined
      return cmd
    })
    const onStateChange = vi.fn()

    // 1) First attempt fails transiently: pendingCommand MUST NOT be consumed
    mockApiJson.mockRejectedValueOnce(new Error('network error'))
    const first = render(
      createElement(TerminalCanvas, {
        sessionId: 'agent-retry-1',
        active: true,
        cliId: 'claude-code',
        agentId: 'retry-1',
        peekInitialCommand: peek,
        consumeInitialCommand: consume,
        onStateChange,
        onSessionMeta: vi.fn(),
        onRemoteTitle: vi.fn(),
        onRegisterControls: vi.fn(),
      }),
    )

    await waitFor(() => expect(onStateChange).toHaveBeenCalledWith('error'))
    expect(storedPending).toBe('claude --resume s-1')
    expect(consume).not.toHaveBeenCalled()
    first.unmount()

    // 2) Retry / StrictMode second mount succeeds: sends the preserved initialCommand and consumes it AFTER POST resolves
    mockApiJson.mockResolvedValueOnce({
      session: {
        id: 'agent-retry-1',
        title: 'Claude Code',
        titleLocked: true,
        cwd: '/tmp',
        shell: '/bin/zsh',
        cliId: 'claude-code',
        agentId: 'retry-1',
        pid: 1,
        cols: 80,
        rows: 24,
        createdAt: 1,
        lastActiveAt: 1,
        exited: false,
      },
    })
    render(
      createElement(TerminalCanvas, {
        sessionId: 'agent-retry-1',
        active: true,
        cliId: 'claude-code',
        agentId: 'retry-1',
        peekInitialCommand: peek,
        consumeInitialCommand: consume,
        onStateChange,
        onSessionMeta: vi.fn(),
        onRemoteTitle: vi.fn(),
        onRegisterControls: vi.fn(),
      }),
    )

    await waitFor(() => expect(consume).toHaveBeenCalledWith('claude --resume s-1'))
    expect(storedPending).toBeUndefined()
    const secondPostBody = JSON.parse(String(mockApiJson.mock.calls[1]?.[1]?.body ?? '{}')) as {
      initialCommand?: string
    }
    expect(secondPostBody.initialCommand).toBe('claude --resume s-1')
  })
})
