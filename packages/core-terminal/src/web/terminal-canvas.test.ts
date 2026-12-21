// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'

const mockApiJson = vi.hoisted(() => vi.fn())
const mockResolveWorkspaceWsUrl = vi.hoisted(() =>
  vi.fn(async (path: string) => `ws://localhost${path}`),
)
const mockFitFn = vi.hoisted(() => vi.fn())
const mockTerminalState = vi.hoisted(() => ({
  instances: [] as Array<{
    cols: number
    rows: number
    options: Record<string, unknown>
    buffer: { active: { type: string; viewportY: number; baseY: number } }
    _core: { _viewport: { _latestYDisp: number | undefined } }
    focus: ReturnType<typeof vi.fn>
    write: ReturnType<typeof vi.fn>
    reset: ReturnType<typeof vi.fn>
    clear: ReturnType<typeof vi.fn>
    scrollToBottom: ReturnType<typeof vi.fn>
    oscHandlers: Map<number, Array<(data: string) => boolean>>
    csiHandlers: Array<{ id: { prefix?: string; final: string }; cb: (params: number[]) => boolean }>
    scrollListeners: Array<() => void>
    resizeListeners: Array<(size: { cols: number; rows: number }) => void>
    emitScroll: () => void
    emitResize: (cols: number, rows: number) => void
  }>,
  nextFitCols: 80,
  nextFitRows: 24,
}))

vi.mock('@biu/web-client/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@biu/web-client/api-client')>()),
  apiJson: mockApiJson,
}))

vi.mock('@biu/web-client/workspace-transport', () => ({
  resolveWorkspaceWsUrl: mockResolveWorkspaceWsUrl,
}))

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    cols = 80
    rows = 24
    options: Record<string, unknown> = {}
    buffer = { active: { type: 'normal', viewportY: 0, baseY: 0 } }
    _core = { _viewport: { _latestYDisp: undefined as number | undefined } }
    focus = vi.fn()
    write = vi.fn((_data: string | Uint8Array, cb?: () => void) => {
      cb?.()
    })
    reset = vi.fn()
    clear = vi.fn()
    scrollToBottom = vi.fn()
    oscHandlers = new Map<number, Array<(data: string) => boolean>>()
    csiHandlers: Array<{ id: { prefix?: string; final: string }; cb: (params: number[]) => boolean }> = []
    scrollListeners: Array<() => void> = []
    resizeListeners: Array<(size: { cols: number; rows: number }) => void> = []
    parser = {
      registerOscHandler: (ident: number, cb: (data: string) => boolean) => {
        const list = this.oscHandlers.get(ident) ?? []
        list.push(cb)
        this.oscHandlers.set(ident, list)
        return {
          dispose: () => {
            const cur = this.oscHandlers.get(ident)
            if (!cur) return
            const idx = cur.indexOf(cb)
            if (idx >= 0) cur.splice(idx, 1)
          },
        }
      },
      registerCsiHandler: (id: { prefix?: string; final: string }, cb: (params: number[]) => boolean) => {
        const entry = { id, cb }
        this.csiHandlers.push(entry)
        return {
          dispose: () => {
            const idx = this.csiHandlers.indexOf(entry)
            if (idx >= 0) this.csiHandlers.splice(idx, 1)
          },
        }
      },
    }
    constructor(opts?: Record<string, unknown>) {
      this.options = opts ? { ...opts } : {}
      mockTerminalState.instances.push(this)
    }
    loadAddon() {}
    open() {}
    onData() {
      return { dispose() {} }
    }
    onScroll(cb?: () => void) {
      if (cb) this.scrollListeners.push(cb)
      return {
        dispose: () => {
          if (!cb) return
          const idx = this.scrollListeners.indexOf(cb)
          if (idx >= 0) this.scrollListeners.splice(idx, 1)
        },
      }
    }
    onResize(cb?: (size: { cols: number; rows: number }) => void) {
      if (cb) this.resizeListeners.push(cb)
      return {
        dispose: () => {
          if (!cb) return
          const idx = this.resizeListeners.indexOf(cb)
          if (idx >= 0) this.resizeListeners.splice(idx, 1)
        },
      }
    }
    emitScroll() {
      for (const cb of [...this.scrollListeners]) cb()
    }
    emitResize(cols: number, rows: number) {
      this.cols = cols
      this.rows = rows
      for (const cb of [...this.resizeListeners]) cb({ cols, rows })
    }
    dispose() {}
  },
}))

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon {
    fit() {
      mockFitFn()
      const latest = mockTerminalState.instances.at(-1)
      if (latest) {
        latest.cols = mockTerminalState.nextFitCols
        latest.rows = mockTerminalState.nextFitRows
      }
    }
  },
}))

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class MockWebLinksAddon {},
}))

import {
  RESIZING_SPLIT_SELECTOR,
  TERMINAL_BIN_TAG_OUTPUT,
  TERMINAL_BIN_TAG_REPLAY,
  TERMINAL_BIN_TAG_SNAPSHOT,
  TERMINAL_FONT_SIZE,
  TERMINAL_LINE_HEIGHT,
  TERMINAL_SCROLLBACK,
  TerminalCanvas,
  formatOsc11ColorResponse,
  formatThemeDsrResponse,
  hasClipboardImageWithoutText,
  readTerminalThemeMode,
  replayEndsWithThemeNotify,
  resolveTerminalFontFamily,
} from './terminal-canvas.tsx'
import { terminalFitScheduler } from './terminal-fit-scheduler.ts'
import { terminalWebGLPool } from './terminal-webgl-pool.ts'
import { resetLayoutPhaseForTests } from './terminal-write-queue.ts'

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  terminalFitScheduler.resetForTests()
  terminalWebGLPool.disposeAll()
  resetLayoutPhaseForTests()
  mockApiJson.mockReset()
  mockResolveWorkspaceWsUrl.mockClear()
  mockFitFn.mockReset()
  mockTerminalState.instances.length = 0
  mockTerminalState.nextFitCols = 80
  mockTerminalState.nextFitRows = 24
  document.documentElement.style.removeProperty('--font-mono')
  document.documentElement.classList.remove('is-resizing', 'is-split-resizing', 'is-window-resizing')
  vi.restoreAllMocks()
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

describe('terminal-canvas resize freeze, inactive sleep, debounce, scrollback & WS resize dedup', () => {
  function setupResizeAndWsHarness() {
    const resizeCallbacks: Array<() => void> = []
    class ControllableResizeObserver {
      private cb: () => void
      constructor(cb: () => void) {
        this.cb = cb
        resizeCallbacks.push(cb)
      }
      observe() {}
      disconnect() {
        const idx = resizeCallbacks.indexOf(this.cb)
        if (idx >= 0) resizeCallbacks.splice(idx, 1)
      }
    }

    const sockets: ControllableWebSocket[] = []
    const sentFrames: Array<Record<string, unknown>> = []
    class ControllableWebSocket {
      static OPEN = 1
      readyState = 0
      binaryType = 'blob'
      url: string
      onopen: (() => void) | null = null
      onmessage: ((e: MessageEvent) => void) | null = null
      onclose: ((e: CloseEvent) => void) | null = null
      constructor(url: string) {
        this.url = url
        sockets.push(this)
      }
      open() {
        this.readyState = ControllableWebSocket.OPEN
        this.onopen?.()
      }
      emitMessage(data: unknown) {
        this.onmessage?.({ data } as MessageEvent)
      }
      closeWithCode(code: number) {
        this.readyState = 3
        this.onclose?.({ code } as CloseEvent)
      }
      send(raw: string) {
        sentFrames.push(JSON.parse(raw) as Record<string, unknown>)
      }
      close() {
        this.readyState = 3
      }
    }

    vi.stubGlobal('ResizeObserver', ControllableResizeObserver)
    vi.stubGlobal('WebSocket', ControllableWebSocket)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)

    mockApiJson.mockResolvedValue({
      session: {
        id: 'perf-session',
        title: 'Shell',
        titleLocked: false,
        cwd: '/tmp',
        shell: '/bin/zsh',
        pid: 1,
        cols: 80,
        rows: 24,
        createdAt: 1,
        lastActiveAt: 1,
        exited: false,
      },
    })

    const triggerResize = () => {
      for (const cb of [...resizeCallbacks]) cb()
    }
    const resizeFrames = () => sentFrames.filter((f) => f.type === 'resize')

    return { sockets, sentFrames, resizeFrames, triggerResize }
  }

  async function flushMicrotasks(turns = 6) {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve()
    }
  }

  test('freezes fit() & WS resize while .is-split-resizing or .is-resizing is active and flushes once on biu:split-resize-end', async () => {
    vi.useFakeTimers()
    const { sockets, sentFrames, resizeFrames, triggerResize } = setupResizeAndWsHarness()

    const view = render(
      createElement(
        'div',
        { className: 'inspector-stage', 'data-testid': 'stage-wrap' },
        createElement(TerminalCanvas, {
          sessionId: 'perf-freeze',
          active: true,
          consumeInitialCommand: () => undefined,
          onStateChange: vi.fn(),
          onSessionMeta: vi.fn(),
          onRemoteTitle: vi.fn(),
          onRegisterControls: vi.fn(),
        }),
      ),
    )

    expect(TERMINAL_SCROLLBACK).toBe(2500)
    expect(mockTerminalState.instances[0]?.options.scrollback).toBe(2500)

    await act(async () => {
      await flushMicrotasks()
    })
    expect(sockets).toHaveLength(1)
    act(() => {
      sockets[0]!.open()
      vi.advanceTimersByTime(50)
    })
    expect(resizeFrames()).toEqual([{ type: 'resize', cols: 80, rows: 24 }])

    // 1) Split drag freeze (.is-split-resizing)
    mockFitFn.mockClear()
    sentFrames.length = 0
    const stageWrap = view.getByTestId('stage-wrap')
    stageWrap.classList.add('is-split-resizing')
    mockTerminalState.nextFitCols = 110
    mockTerminalState.nextFitRows = 32

    act(() => {
      for (let i = 0; i < 8; i += 1) {
        triggerResize()
        vi.advanceTimersByTime(16)
      }
      vi.advanceTimersByTime(300)
    })
    expect(mockFitFn).not.toHaveBeenCalled()
    expect(resizeFrames()).toEqual([])

    // End split drag: does NOT block pointerup synchronously; flushes ONCE on next rAF
    act(() => {
      stageWrap.classList.remove('is-split-resizing')
      window.dispatchEvent(new CustomEvent('biu:split-resize-end'))
    })
    expect(mockFitFn).not.toHaveBeenCalled()
    act(() => {
      vi.advanceTimersByTime(20)
    })
    expect(mockFitFn).toHaveBeenCalledTimes(1)
    expect(resizeFrames()).toEqual([{ type: 'resize', cols: 110, rows: 32 }])

    // Subsequent resize-end with clean dirty flag is a no-op
    act(() => {
      window.dispatchEvent(new CustomEvent('biu:split-resize-end'))
      vi.advanceTimersByTime(20)
    })
    expect(mockFitFn).toHaveBeenCalledTimes(1)
    expect(resizeFrames()).toHaveLength(1)

    // 2) Shell column drag freeze (.is-resizing)
    mockFitFn.mockClear()
    sentFrames.length = 0
    stageWrap.classList.add('is-resizing')
    mockTerminalState.nextFitCols = 95
    mockTerminalState.nextFitRows = 28

    act(() => {
      triggerResize()
      vi.advanceTimersByTime(250)
    })
    expect(mockFitFn).not.toHaveBeenCalled()
    expect(resizeFrames()).toEqual([])

    act(() => {
      stageWrap.classList.remove('is-resizing')
      window.dispatchEvent(new CustomEvent('biu:split-resize-end'))
      vi.advanceTimersByTime(20)
    })
    expect(mockFitFn).toHaveBeenCalledTimes(1)
    expect(resizeFrames()).toEqual([{ type: 'resize', cols: 95, rows: 28 }])

    // 3) Window resize freeze (.is-window-resizing)
    expect(RESIZING_SPLIT_SELECTOR).toContain('.is-window-resizing')
    mockFitFn.mockClear()
    sentFrames.length = 0
    stageWrap.classList.add('is-window-resizing')
    mockTerminalState.nextFitCols = 102
    mockTerminalState.nextFitRows = 30

    act(() => {
      triggerResize()
      vi.advanceTimersByTime(250)
    })
    expect(mockFitFn).not.toHaveBeenCalled()
    expect(resizeFrames()).toEqual([])

    act(() => {
      stageWrap.classList.remove('is-window-resizing')
      window.dispatchEvent(new CustomEvent('biu:layout-phase', { detail: { phase: 'settled' } }))
      vi.advanceTimersByTime(20)
    })
    expect(mockFitFn).toHaveBeenCalledTimes(1)
    expect(resizeFrames()).toEqual([{ type: 'resize', cols: 102, rows: 30 }])
  })

  test('skips fit() & WS resize while inactive/hidden (.inspector-stage-pane:not(.is-active)) until activated', async () => {
    vi.useFakeTimers()
    const { sockets, resizeFrames, triggerResize } = setupResizeAndWsHarness()

    const renderPane = (active: boolean) =>
      createElement(
        'div',
        { className: `inspector-stage-pane${active ? ' is-active' : ''}` },
        createElement(TerminalCanvas, {
          sessionId: 'perf-hidden',
          active,
          consumeInitialCommand: () => undefined,
          onStateChange: vi.fn(),
          onSessionMeta: vi.fn(),
          onRemoteTitle: vi.fn(),
          onRegisterControls: vi.fn(),
        }),
      )

    const view = render(renderPane(false))

    await act(async () => {
      await flushMicrotasks()
    })
    expect(sockets).toHaveLength(1)

    mockTerminalState.nextFitCols = 104
    mockTerminalState.nextFitRows = 30
    act(() => {
      sockets[0]!.open()
      triggerResize()
      triggerResize()
      vi.advanceTimersByTime(300)
      window.dispatchEvent(new CustomEvent('biu:split-resize-end'))
    })

    // While inactive/hidden, fit() and WS resize MUST NOT run
    expect(mockFitFn).not.toHaveBeenCalled()
    expect(resizeFrames()).toEqual([])

    // Activating the tab flushes the deferred fit & sends WS resize once
    act(() => {
      view.rerender(renderPane(true))
    })
    act(() => {
      vi.advanceTimersByTime(50)
    })

    expect(mockFitFn).toHaveBeenCalledTimes(1)
    expect(resizeFrames()).toEqual([{ type: 'resize', cols: 104, rows: 30 }])
  })

  test('deduplicates unchanged cols/rows WS resize frames and resets dedup state on WS reconnect', async () => {
    vi.useFakeTimers()
    const { sockets, sentFrames, resizeFrames, triggerResize } = setupResizeAndWsHarness()

    const renderCanvas = (active: boolean) =>
      createElement(TerminalCanvas, {
        sessionId: 'perf-dedup',
        active,
        consumeInitialCommand: () => undefined,
        onStateChange: vi.fn(),
        onSessionMeta: vi.fn(),
        onRemoteTitle: vi.fn(),
        onRegisterControls: vi.fn(),
      })

    const view = render(renderCanvas(true))

    await act(async () => {
      await flushMicrotasks()
    })
    act(() => {
      sockets[0]!.open()
      vi.advanceTimersByTime(50)
    })
    expect(resizeFrames()).toEqual([{ type: 'resize', cols: 80, rows: 24 }])

    // Non-drag ResizeObserver burst is debounced (~80-120ms) and unchanged cols/rows does NOT re-send WS resize
    mockFitFn.mockClear()
    sentFrames.length = 0
    act(() => {
      triggerResize()
      vi.advanceTimersByTime(20)
      triggerResize()
      vi.advanceTimersByTime(20)
      triggerResize()
      vi.advanceTimersByTime(50)
    })
    // Still inside debounce window after last trigger
    expect(mockFitFn).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(mockFitFn).toHaveBeenCalledTimes(1)
    expect(resizeFrames()).toEqual([])

    // Switching inactive -> active with unchanged dimensions also does NOT re-send WS resize
    act(() => {
      view.rerender(renderCanvas(false))
    })
    act(() => {
      view.rerender(renderCanvas(true))
      vi.advanceTimersByTime(50)
    })
    expect(resizeFrames()).toEqual([])

    // Changing cols/rows sends ONE resize frame after debounce
    mockTerminalState.nextFitCols = 120
    mockTerminalState.nextFitRows = 40
    act(() => {
      triggerResize()
      vi.advanceTimersByTime(150)
    })
    expect(resizeFrames()).toEqual([{ type: 'resize', cols: 120, rows: 40 }])

    // Reconnecting WS resets lastSentCols/lastSentRows so the new connection receives the current size
    sentFrames.length = 0
    await act(async () => {
      sockets[0]!.closeWithCode(1006)
      vi.advanceTimersByTime(400)
      await flushMicrotasks()
    })
    expect(sockets).toHaveLength(2)
    act(() => {
      sockets[1]!.open()
    })
    expect(resizeFrames()).toEqual([{ type: 'resize', cols: 120, rows: 40 }])
  })
  test('connects to /ws/terminal?id=<id>&bin=1 with arraybuffer binaryType and handles binary + JSON frames', async () => {
    vi.useFakeTimers()
    const { sockets } = setupResizeAndWsHarness()
    const onStateChange = vi.fn()
    const onSessionMeta = vi.fn()
    const onRemoteTitle = vi.fn()

    render(
      createElement(TerminalCanvas, {
        sessionId: 'bin-session-1',
        active: true,
        consumeInitialCommand: () => undefined,
        onStateChange,
        onSessionMeta,
        onRemoteTitle,
        onRegisterControls: vi.fn(),
      }),
    )

    await act(async () => {
      await flushMicrotasks()
    })

    expect(mockResolveWorkspaceWsUrl).toHaveBeenCalledWith(
      '/ws/terminal?id=bin-session-1&bin=1',
      expect.any(Object),
    )
    expect(sockets).toHaveLength(1)
    const sock = sockets[0]!
    expect(sock.binaryType).toBe('arraybuffer')
    const term = mockTerminalState.instances[0]!

    act(() => {
      sock.open()
    })

    // Binary replay (0x02) resets terminal and writes Uint8Array payload on next rAF
    const encoder = new TextEncoder()
    const replayPayload = encoder.encode('replay-banner')
    const replayBuf = new Uint8Array(1 + replayPayload.byteLength)
    replayBuf[0] = TERMINAL_BIN_TAG_REPLAY
    replayBuf.set(replayPayload, 1)

    act(() => {
      sock.emitMessage(replayBuf.buffer)
      vi.advanceTimersByTime(20)
    })
    expect(term.reset).toHaveBeenCalledTimes(1)
    expect(term.write).toHaveBeenCalledTimes(1)
    expect(new TextDecoder().decode(term.write.mock.calls[0]![0] as Uint8Array)).toBe('replay-banner')

    // Binary output (0x01) enqueues Uint8Array payload
    const outPayload = encoder.encode('hello-bin')
    const outBuf = new Uint8Array(1 + outPayload.byteLength)
    outBuf[0] = TERMINAL_BIN_TAG_OUTPUT
    outBuf.set(outPayload, 1)

    act(() => {
      sock.emitMessage(outBuf.buffer)
      vi.advanceTimersByTime(20)
    })
    expect(term.write).toHaveBeenCalledTimes(2)
    expect(new TextDecoder().decode(term.write.mock.calls[1]![0] as Uint8Array)).toBe('hello-bin')

    // JSON text fallback & control frames (title, output, pong, exit) still work
    act(() => {
      sock.emitMessage(JSON.stringify({ type: 'title', title: 'Updated Title' }))
      sock.emitMessage(JSON.stringify({ type: 'pong' }))
      sock.emitMessage(JSON.stringify({ type: 'output', data: 'json-fallback' }))
      vi.advanceTimersByTime(20)
      sock.emitMessage(JSON.stringify({ type: 'exit', exitCode: 0 }))
    })
    expect(onRemoteTitle).toHaveBeenCalledWith('Updated Title')
    expect(term.write.mock.calls[2]![0]).toBe('json-fallback')
    expect(onStateChange).toHaveBeenCalledWith('exited', 0)
  })

  test('sends WS visibility frames on hidden onopen & setActive(false/true), pauses writes while hidden, and applies binary & JSON snapshots', async () => {
    vi.useFakeTimers()
    const { sockets, sentFrames } = setupResizeAndWsHarness()
    const onRemoteTitle = vi.fn()
    const onStateChange = vi.fn()

    const renderCanvas = (active: boolean) =>
      createElement(TerminalCanvas, {
        sessionId: 'hidden-gate-1',
        active,
        consumeInitialCommand: () => undefined,
        onStateChange,
        onSessionMeta: vi.fn(),
        onRemoteTitle,
        onRegisterControls: vi.fn(),
      })

    // 1) Mount hidden: WS URL includes &visible=0 and onopen confirms { type: 'visibility', visible: false }
    const view = render(renderCanvas(false))
    await act(async () => {
      await flushMicrotasks()
    })
    expect(mockResolveWorkspaceWsUrl).toHaveBeenCalledWith(
      '/ws/terminal?id=hidden-gate-1&bin=1&visible=0',
      expect.any(Object),
    )
    expect(sockets).toHaveLength(1)
    const sock = sockets[0]!
    const term = mockTerminalState.instances[0]!

    act(() => {
      sock.open()
    })
    const visibilityFrames = () => sentFrames.filter((f) => f.type === 'visibility')
    expect(visibilityFrames()).toEqual([{ type: 'visibility', visible: false }])

    // Output received while hidden MUST NOT be written to xterm.js, while title still updates
    act(() => {
      sock.emitMessage(JSON.stringify({ type: 'output', data: 'stale-hidden-output' }))
      sock.emitMessage(JSON.stringify({ type: 'title', title: 'Background Build' }))
      vi.advanceTimersByTime(100)
    })
    expect(term.write).not.toHaveBeenCalled()
    expect(onRemoteTitle).toHaveBeenCalledWith('Background Build')

    // 2) Reveal tab (setActive(true)): sends { type: 'visibility', visible: true }
    sentFrames.length = 0
    act(() => {
      view.rerender(renderCanvas(true))
    })
    expect(visibilityFrames()).toEqual([{ type: 'visibility', visible: true }])
    // Flush the reveal fit rAF before testing snapshot anchoring in isolation
    act(() => {
      vi.advanceTimersByTime(20)
    })

    // 3) Binary snapshot (0x03) replaces stale buffered output in one burst write, preserves ?2031h theme sync, and anchors to bottom
    const encoder = new TextEncoder()
    const largeSnapshotText = `\x1b[?2031h${'Z'.repeat(120_000)}`
    const snapshotPayload = encoder.encode(largeSnapshotText)
    const snapshotBuf = new Uint8Array(1 + snapshotPayload.byteLength)
    snapshotBuf[0] = TERMINAL_BIN_TAG_SNAPSHOT
    snapshotBuf.set(snapshotPayload, 1)

    sentFrames.length = 0
    term.reset.mockClear()
    term.write.mockClear()
    term.scrollToBottom.mockClear()
    act(() => {
      sock.emitMessage(snapshotBuf.buffer)
      vi.advanceTimersByTime(20)
    })
    expect(term.reset).toHaveBeenCalledTimes(1)
    expect(term.write).toHaveBeenCalledTimes(1)
    expect(new TextDecoder().decode(term.write.mock.calls[0]![0] as Uint8Array)).toBe(largeSnapshotText)
    expect(term.scrollToBottom).toHaveBeenCalledTimes(1)
    expect(sentFrames.some((f) => f.type === 'input' && typeof f.data === 'string' && f.data.startsWith('\x1b[?997;'))).toBe(true)

    // 4) JSON snapshot frame also resets & writes cleanly, and does NOT force scrollToBottom when scrolled up
    term.reset.mockClear()
    term.write.mockClear()
    term.scrollToBottom.mockClear()
    term.buffer.active.baseY = 100
    term.buffer.active.viewportY = 40
    act(() => {
      sock.emitMessage(JSON.stringify({ type: 'snapshot', data: 'json-snapshot-body' }))
      vi.advanceTimersByTime(20)
    })
    expect(term.reset).toHaveBeenCalledTimes(1)
    expect(term.write).toHaveBeenCalledTimes(1)
    expect(term.write.mock.calls[0]![0]).toBe('json-snapshot-body')
    expect(term.scrollToBottom).not.toHaveBeenCalled()
    term.buffer.active.viewportY = 100

    // 5) Switching back to hidden (setActive(false)) sends { type: 'visibility', visible: false } and pauses writes
    sentFrames.length = 0
    term.write.mockClear()
    act(() => {
      view.rerender(renderCanvas(false))
    })
    expect(visibilityFrames()).toEqual([{ type: 'visibility', visible: false }])
    act(() => {
      sock.emitMessage(JSON.stringify({ type: 'output', data: 'paused-again' }))
      vi.advanceTimersByTime(100)
    })
    expect(term.write).not.toHaveBeenCalled()

    // 6) document.visibilitychange to visible MUST NOT unhide an inactive tab
    sentFrames.length = 0
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
      vi.advanceTimersByTime(50)
    })
    expect(visibilityFrames()).toEqual([])
    expect(term.write).not.toHaveBeenCalled()

    // 7) Active tab pauses when document becomes hidden and restores when document becomes visible
    act(() => {
      view.rerender(renderCanvas(true))
    })
    act(() => {
      vi.advanceTimersByTime(20)
    })
    sentFrames.length = 0
    term.write.mockClear()
    let docVisibility: DocumentVisibilityState = 'hidden'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => docVisibility)

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
      sock.emitMessage(JSON.stringify({ type: 'output', data: 'doc-hidden-output' }))
      vi.advanceTimersByTime(100)
    })
    expect(visibilityFrames()).toEqual([{ type: 'visibility', visible: false }])
    expect(term.write).not.toHaveBeenCalled()

    sentFrames.length = 0
    docVisibility = 'visible'
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
      vi.advanceTimersByTime(20)
    })
    expect(visibilityFrames()).toEqual([{ type: 'visibility', visible: true }])
    expect(term.write).toHaveBeenCalledWith('doc-hidden-output', expect.any(Function))
  })

  test('sends visibility: true on open when mounted hidden (&visible=0) and revealed before WS connects, and controls.clear() resets replaying flag', async () => {
    vi.useFakeTimers()
    const { sockets, sentFrames } = setupResizeAndWsHarness()
    let registeredControls: { clear: () => void } | null = null

    const renderCanvas = (active: boolean) =>
      createElement(TerminalCanvas, {
        sessionId: 'hidden-reveal-race-1',
        active,
        consumeInitialCommand: () => undefined,
        onStateChange: vi.fn(),
        onSessionMeta: vi.fn(),
        onRemoteTitle: vi.fn(),
        onRegisterControls: (controls) => {
          registeredControls = controls
        },
      })

    // 1) Mount hidden -> connects with &visible=0
    const view = render(renderCanvas(false))
    await act(async () => {
      await flushMicrotasks()
    })
    expect(mockResolveWorkspaceWsUrl).toHaveBeenCalledWith(
      '/ws/terminal?id=hidden-reveal-race-1&bin=1&visible=0',
      expect.any(Object),
    )
    expect(sockets).toHaveLength(1)
    const sock = sockets[0]!
    const term = mockTerminalState.instances[0]!

    // Become visible BEFORE socket.onopen fires -> onopen MUST immediately send { type: 'visibility', visible: true }
    act(() => {
      view.rerender(renderCanvas(true))
    })
    act(() => {
      sock.open()
    })
    expect(sentFrames.filter((f) => f.type === 'visibility')).toEqual([
      { type: 'visibility', visible: true },
    ])

    // 2) Queue a replay/snapshot (sets replaying = true), then call controls.clear() BEFORE rAF drains it
    act(() => {
      sock.emitMessage(JSON.stringify({ type: 'snapshot', data: 'pending-snapshot' }))
    })
    expect(registeredControls).not.toBeNull()
    act(() => {
      registeredControls!.clear()
    })

    // After controls.clear(), replaying MUST be false so DSR 996 & OSC 11 queries are answered immediately
    sentFrames.length = 0
    const nHandler = term.csiHandlers.find((h) => h.id.prefix === '?' && h.id.final === 'n')!
    const osc11Handler = term.oscHandlers.get(11)![0]!
    expect(nHandler.cb([996])).toBe(true)
    expect(osc11Handler('?')).toBe(true)
    const sentInputs = sentFrames.filter((f) => f.type === 'input').map((f) => f.data)
    expect(sentInputs.some((d) => typeof d === 'string' && d.startsWith('\x1b[?997;'))).toBe(true)
    expect(sentInputs.some((d) => typeof d === 'string' && d.startsWith('\x1b]11;rgb:'))).toBe(true)
  })

  test('TerminalCanvas is memoized and retains WebGL2 in LRU pool across tab switches until document hidden or unmount', async () => {
    expect((TerminalCanvas as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'))

    vi.useFakeTimers()
    setupResizeAndWsHarness()
    const acquireSpy = vi.spyOn(terminalWebGLPool, 'acquire')
    const releaseSpy = vi.spyOn(terminalWebGLPool, 'release')

    const renderCanvas = (active: boolean) =>
      createElement(TerminalCanvas, {
        sessionId: 'webgl-lru-keep-1',
        active,
        consumeInitialCommand: () => undefined,
        onStateChange: vi.fn(),
        onSessionMeta: vi.fn(),
        onRemoteTitle: vi.fn(),
        onRegisterControls: vi.fn(),
      })

    const view = render(renderCanvas(true))
    await act(async () => {
      await flushMicrotasks()
    })
    expect(acquireSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(releaseSpy).not.toHaveBeenCalled()

    // Switching tab away (active=false) must NOT immediately release WebGL2 from the LRU pool
    act(() => {
      view.rerender(renderCanvas(false))
    })
    expect(releaseSpy).not.toHaveBeenCalled()

    // Switching back (active=true) touches the LRU entry without having destroyed it
    act(() => {
      view.rerender(renderCanvas(true))
    })
    expect(releaseSpy).not.toHaveBeenCalled()

    // Document becoming hidden DOES release WebGL2, and returning visible re-acquires it
    let docVis: DocumentVisibilityState = 'hidden'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => docVis)
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(releaseSpy).toHaveBeenCalledTimes(1)

    acquireSpy.mockClear()
    docVis = 'visible'
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(acquireSpy).toHaveBeenCalledTimes(1)

    // Unmount (dispose) releases WebGL2
    releaseSpy.mockClear()
    view.unmount()
    expect(releaseSpy).toHaveBeenCalledTimes(1)
  })

  test('shares 1 MutationObserver, defers theme updates for hidden tabs, pauses hidden cursorBlink/onScroll timers, clears _latestYDisp on resize, and avoids WebGL2 click eviction', async () => {
    vi.useFakeTimers()
    const { sockets } = setupResizeAndWsHarness()
    const root = document.documentElement
    root.classList.remove('dark', 'light')
    root.classList.add('dark')
    root.style.setProperty('--biu-color-bg', '#191919')

    const acquireSpy = vi.spyOn(terminalWebGLPool, 'acquire')

    const renderGroup = (hiddenActive: boolean) =>
      createElement(
        'div',
        null,
        createElement(TerminalCanvas, {
          sessionId: 'perf-vis-1',
          active: true,
          consumeInitialCommand: () => undefined,
          onStateChange: vi.fn(),
          onSessionMeta: vi.fn(),
          onRemoteTitle: vi.fn(),
          onRegisterControls: vi.fn(),
        }),
        createElement(TerminalCanvas, {
          sessionId: 'perf-hid-1',
          active: hiddenActive,
          consumeInitialCommand: () => undefined,
          onStateChange: vi.fn(),
          onSessionMeta: vi.fn(),
          onRemoteTitle: vi.fn(),
          onRegisterControls: vi.fn(),
        }),
        createElement(TerminalCanvas, {
          sessionId: 'perf-hid-2',
          active: false,
          consumeInitialCommand: () => undefined,
          onStateChange: vi.fn(),
          onSessionMeta: vi.fn(),
          onRemoteTitle: vi.fn(),
          onRegisterControls: vi.fn(),
        }),
      )

    const view = render(renderGroup(false))
    await act(async () => {
      await flushMicrotasks()
    })
    expect(sockets).toHaveLength(3)

    const visTerm = mockTerminalState.instances[0]!
    const hidTerm1 = mockTerminalState.instances[1]!
    const hidTerm2 = mockTerminalState.instances[2]!
    const hosts = view.getAllByTestId('terminal-xterm-host')

    // 1) cursorBlink is enabled only on visible terminals, disabled on hidden terminals
    expect(visTerm.options.cursorBlink).toBe(true)
    expect(hidTerm1.options.cursorBlink).toBe(false)
    expect(hidTerm2.options.cursorBlink).toBe(false)

    // 2) Hidden onScroll MUST NOT add `is-scrolling` or arm scrollbar timer
    hidTerm1.buffer.active.baseY = 100
    hidTerm1.buffer.active.viewportY = 20
    act(() => {
      hidTerm1.emitScroll()
    })
    expect(hosts[1]!.classList.contains('is-scrolling')).toBe(false)

    // Visible onScroll reveals scrollbar, and hiding clears it immediately
    visTerm.buffer.active.baseY = 100
    visTerm.buffer.active.viewportY = 20
    act(() => {
      visTerm.emitScroll()
    })
    expect(hosts[0]!.classList.contains('is-scrolling')).toBe(true)

    // 3) term.onResize clears xterm 6 stale _latestYDisp
    visTerm._core._viewport._latestYDisp = 42
    act(() => {
      visTerm.emitResize(70, 24)
    })
    expect(visTerm._core._viewport._latestYDisp).toBeUndefined()

    // 4) Unrelated <html> class mutation (e.g. .is-resizing) MUST NOT rewrite term.options.theme on any terminal
    const prevVisTheme = visTerm.options.theme
    const prevHidTheme1 = hidTerm1.options.theme
    const prevHidTheme2 = hidTerm2.options.theme
    await act(async () => {
      root.classList.add('is-resizing')
      await Promise.resolve()
    })
    expect(visTerm.options.theme).toBe(prevVisTheme)
    expect(hidTerm1.options.theme).toBe(prevHidTheme1)
    expect(hidTerm2.options.theme).toBe(prevHidTheme2)
    root.classList.remove('is-resizing')

    // 5) Real theme toggle updates visible terminal immediately, defers hidden terminals until revealed
    await act(async () => {
      root.classList.remove('dark')
      root.classList.add('light')
      root.style.setProperty('--biu-color-bg', '#ffffff')
      await Promise.resolve()
    })
    expect((visTerm.options.theme as { background?: string }).background).toBe('#ffffff')
    expect(hidTerm1.options.theme).toBe(prevHidTheme1)
    expect(hidTerm2.options.theme).toBe(prevHidTheme2)

    // Revealing hidTerm1 applies its deferred theme + enables cursorBlink; hidTerm2 stays deferred
    act(() => {
      view.rerender(renderGroup(true))
    })
    expect((hidTerm1.options.theme as { background?: string }).background).toBe('#ffffff')
    expect(hidTerm1.options.cursorBlink).toBe(true)
    expect(hidTerm2.options.theme).toBe(prevHidTheme2)
    expect(hidTerm2.options.cursorBlink).toBe(false)

    // 6) Pointerdown / click / focusin on visible terminal passes allowEvict: false to prevent 5+ split LRU thrash
    acquireSpy.mockClear()
    act(() => {
      hosts[0]!.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      hosts[0]!.dispatchEvent(new Event('focusin', { bubbles: true }))
    })
    expect(acquireSpy).toHaveBeenCalled()
    expect(acquireSpy.mock.calls.every((call) => call[2]?.allowEvict === false)).toBe(true)

    // 7) TerminalWriteQueue freezes immediately when ancestor .inspector-stage-pane loses .is-active
    const stagePane = document.createElement('div')
    stagePane.className = 'inspector-stage-pane is-active'
    document.body.appendChild(stagePane)
    const stageView = render(
      createElement(TerminalCanvas, {
        sessionId: 'perf-dom-freeze',
        active: true,
        consumeInitialCommand: () => undefined,
        onStateChange: vi.fn(),
        onSessionMeta: vi.fn(),
        onRemoteTitle: vi.fn(),
        onRegisterControls: vi.fn(),
      }),
      { container: stagePane },
    )
    await act(async () => {
      await flushMicrotasks()
    })
    const domFreezeSock = sockets.at(-1)!
    const domFreezeTerm = mockTerminalState.instances.at(-1)!
    act(() => {
      domFreezeSock.open()
    })
    domFreezeTerm.write.mockClear()
    // Strip .is-active directly on DOM without changing React `active` prop
    stagePane.classList.remove('is-active')
    act(() => {
      domFreezeSock.emitMessage(JSON.stringify({ type: 'output', data: 'must-stay-frozen' }))
      vi.advanceTimersByTime(100)
    })
    expect(domFreezeTerm.write).not.toHaveBeenCalled()
    stageView.unmount()

    root.classList.remove('dark', 'light')
    root.style.removeProperty('--biu-color-bg')
  })
})

describe('terminal light mode, scrollbar flush-right layout, and image paste', () => {
  test('readTerminalThemeMode honors html.light even when OS prefers dark scheme', () => {
    const root = document.documentElement
    root.classList.remove('dark', 'light')
    root.removeAttribute('data-theme')
    vi.stubGlobal('matchMedia', () => ({ matches: true }))

    root.classList.add('light')
    expect(readTerminalThemeMode()).toBe('light')

    root.classList.remove('light')
    root.classList.add('dark')
    expect(readTerminalThemeMode()).toBe('dark')

    root.classList.remove('dark', 'light')
  })

  test('terminal.css keeps horizontal padding on .xterm, contain: strict on stage, and pins .xterm-scrollable-element static so scrollbar sits flush right', () => {
    const cssPath = resolve(process.cwd(), 'packages/core-terminal/src/web/terminal.css')
    const css = readFileSync(cssPath, 'utf8')
    expect(css).toMatch(/\.biu-terminal-stage\s*\{[^}]*padding:\s*10px\s+0\s+12px;/)
    expect(css).toMatch(/\.biu-terminal-stage\s*\{[^}]*contain:\s*strict;/)
    expect(css).toMatch(/\.biu-terminal-xterm-host\s+\.xterm\s*\{[^}]*padding:\s*0\s+var\(--biu-pad-page,\s*24px\);/)
    expect(css).toMatch(/\.biu-terminal-xterm-host\s+\.xterm\s+\.xterm-scrollable-element\s*\{[^}]*position:\s*static\s*!important;/)
  })

  test('hasClipboardImageWithoutText detects image-only paste and ignores text or non-image clipboard data', () => {
    const png = new File(['abc'], 'clip.png', { type: 'image/png' })
    const txt = new File(['hello'], 'note.txt', { type: 'text/plain' })
    const imageOnly = {
      getData: () => '',
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => png }],
      files: [png],
    } as unknown as DataTransfer
    expect(hasClipboardImageWithoutText(imageOnly)).toBe(true)

    const withText = {
      getData: () => 'copied text',
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => png }],
      files: [png],
    } as unknown as DataTransfer
    expect(hasClipboardImageWithoutText(withText)).toBe(false)

    const textOnly = {
      getData: () => '',
      items: [{ kind: 'file', type: 'text/plain', getAsFile: () => txt }],
      files: [txt],
    } as unknown as DataTransfer
    expect(hasClipboardImageWithoutText(textOnly)).toBe(false)
  })

  test('formats DSR 997 and OSC 11 theme responses and detects active Mode 2031 in replay payloads', () => {
    expect(formatThemeDsrResponse('light')).toBe('\x1b[?997;2n')
    expect(formatThemeDsrResponse('dark')).toBe('\x1b[?997;1n')
    expect(formatOsc11ColorResponse('#ffffff', 'light')).toBe('\x1b]11;rgb:ffff/ffff/ffff\x1b\\')
    expect(formatOsc11ColorResponse('#191919', 'dark')).toBe('\x1b]11;rgb:1919/1919/1919\x1b\\')
    expect(formatOsc11ColorResponse('rgb(250, 249, 245)', 'light')).toBe('\x1b]11;rgb:fafa/f9f9/f5f5\x1b\\')
    expect(formatOsc11ColorResponse('', 'light')).toBe('\x1b]11;rgb:ffff/ffff/ffff\x1b\\')

    expect(replayEndsWithThemeNotify('\x1b[?1049h\x1b[?2031hhello')).toBe(true)
    expect(replayEndsWithThemeNotify('\x1b[?2031hhello\x1b[?2031l')).toBe(false)
    expect(replayEndsWithThemeNotify('\x1b[?2031l\x1b[?2031hresumed')).toBe(true)
    expect(replayEndsWithThemeNotify('plain shell output')).toBe(false)
    expect(replayEndsWithThemeNotify(new TextEncoder().encode('\x1b[?2031h'))).toBe(true)
  })

  test('TerminalCanvas answers DSR 996 / OSC 11 queries and pushes DSR 997 on live dark/light theme toggle & reconnect replay', async () => {
    const root = document.documentElement
    root.classList.remove('dark', 'light')
    root.classList.add('dark')
    root.style.setProperty('--biu-color-bg', '#191919')

    mockApiJson.mockResolvedValue({
      session: { id: 'theme-sync-1', title: 'BIU', cwd: '/tmp', active: true },
    })

    const sockets: Array<{
      readyState: number
      sent: string[]
      onopen?: () => void
      onmessage?: (ev: { data: unknown }) => void
      onclose?: (ev: { code: number }) => void
      send: (d: string) => void
      close: () => void
    }> = []
    class ThemeMockWebSocket {
      static OPEN = 1
      readyState = 0
      sent: string[] = []
      onopen?: () => void
      onmessage?: (ev: { data: unknown }) => void
      onclose?: (ev: { code: number }) => void
      constructor() {
        sockets.push(this)
      }
      send(data: string) {
        this.sent.push(data)
      }
      close() {
        this.readyState = 3
      }
    }
    vi.stubGlobal('WebSocket', ThemeMockWebSocket)
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )

    render(
      createElement(TerminalCanvas, {
        sessionId: 'theme-sync-1',
        active: true,
        cliId: 'biu',
        consumeInitialCommand: () => undefined,
        onStateChange: vi.fn(),
        onSessionMeta: vi.fn(),
        onRemoteTitle: vi.fn(),
        onRegisterControls: vi.fn(),
      }),
    )

    await waitFor(() => expect(sockets.length).toBe(1))
    const sock = sockets[0]!
    const term = mockTerminalState.instances.at(-1)!

    act(() => {
      sock.readyState = 1
      sock.onopen?.()
    })

    const sentInputs = () =>
      sock.sent
        .map((raw) => JSON.parse(raw) as { type: string; data?: string })
        .filter((f) => f.type === 'input')
        .map((f) => f.data)

    // 1. CLI enables DECSET 2031, queries DSR 996 and OSC 11 while dark
    const hHandler = term.csiHandlers.find((h) => h.id.prefix === '?' && h.id.final === 'h')!
    const nHandler = term.csiHandlers.find((h) => h.id.prefix === '?' && h.id.final === 'n')!
    const osc11Handler = term.oscHandlers.get(11)![0]!

    expect(hHandler.cb([2031])).toBe(true)
    expect(nHandler.cb([996])).toBe(true)
    expect(osc11Handler('?')).toBe(true)

    expect(sentInputs()).toContain('\x1b[?997;1n')
    expect(sentInputs()).toContain('\x1b]11;rgb:1919/1919/1919\x1b\\')

    // 2. User switches BIU from dark -> light mode: terminal pushes DSR 997 light report
    sock.sent.length = 0
    await act(async () => {
      root.classList.remove('dark')
      root.classList.add('light')
      root.style.setProperty('--biu-color-bg', '#ffffff')
      await Promise.resolve()
    })
    await waitFor(() => expect(sentInputs()).toContain('\x1b[?997;2n'))

    // 3. Reconnect replay ending with ?2031h immediately re-syncs current light theme
    sock.sent.length = 0
    act(() => {
      sock.onmessage?.({ data: JSON.stringify({ type: 'replay', data: '\x1b[?1049h\x1b[?2031hhello' }) })
    })
    expect(sentInputs()).toContain('\x1b[?997;2n')

    root.classList.remove('dark', 'light')
    root.style.removeProperty('--biu-color-bg')
  })
})
