import { useEffect, useRef, type MutableRefObject } from 'react'
import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import { apiJson } from '@biu/web-client/api-client'
import { resolveWorkspaceWsUrl } from '@biu/web-client/workspace-transport'
import {
  type CreateTerminalSessionRequest,
  type TerminalClientFrame,
  type TerminalServerFrame,
  type TerminalSessionSummary,
} from '../shared/index.ts'
import { waitForPendingTerminalDestroy } from './terminal-store.ts'
import type { TerminalConnectionState } from './terminal-toolbar.tsx'
import {
  INACTIVE_STAGE_PANE_SELECTOR,
  terminalFitScheduler,
  type FitScheduleTerminalLike,
} from './terminal-fit-scheduler.ts'
import { terminalWebGLPool } from './terminal-webgl-pool.ts'
import {
  RESIZING_LAYOUT_SELECTOR,
  TerminalWriteQueue,
  isLayoutFrozen,
} from './terminal-write-queue.ts'

export interface TerminalCanvasControls {
  clear: () => void
  restart: () => Promise<void>
  focus: () => void
  sendInput: (data: string) => void
}

export interface TerminalCanvasProps {
  sessionId: string
  active: boolean
  initialTitle?: string
  initialTitleLocked?: boolean
  cliId?: string
  cwd?: string
  agentId?: string
  /** Optional launch generation bumped when replacing CLI on a deterministic agent paneId */
  launchSeq?: number
  /** Non-destructive read of pendingCommand before POST /api/terminal/sessions */
  peekInitialCommand?: () => string | undefined
  consumeInitialCommand: (expectedCommand?: string) => string | undefined
  onStateChange: (state: TerminalConnectionState, exitCode?: number) => void
  onSessionMeta: (session: TerminalSessionSummary) => void
  onRemoteTitle: (title: string) => void
  onRegisterControls: (controls: TerminalCanvasControls | null) => void
}

interface TerminalCallbacks {
  peekInitialCommand?: () => string | undefined
  consumeInitialCommand: (expectedCommand?: string) => string | undefined
  onStateChange: (state: TerminalConnectionState, exitCode?: number) => void
  onSessionMeta: (session: TerminalSessionSummary) => void
  onRemoteTitle: (title: string) => void
  onRegisterControls: (controls: TerminalCanvasControls | null) => void
}

interface TerminalInitMeta {
  initialTitle?: string
  initialTitleLocked?: boolean
  cliId?: string
  cwd?: string
  agentId?: string
}

interface MountedTerminalHandle {
  setActive: (nextActive: boolean) => void
  focus: () => void
  dispose: () => void
}

const LOCAL_HOST_ENDPOINT = { mode: 'local' as const, origin: '', workspaceId: '' }
const MAX_RECONNECT_ATTEMPTS = 6
const DEFAULT_TERMINAL_FONT_FAMILY =
  '"SF Mono", "JetBrains Mono", "Fira Code", ui-monospace, Menlo, Monaco, Consolas, monospace'

export const RESIZING_SPLIT_SELECTOR = RESIZING_LAYOUT_SELECTOR
export const TERMINAL_BIN_TAG_OUTPUT = 0x01
export const TERMINAL_BIN_TAG_REPLAY = 0x02

export const TERMINAL_FONT_SIZE = 12
export const TERMINAL_LINE_HEIGHT = 1.35
export const TERMINAL_SCROLLBACK = 2500
export const TERMINAL_RESIZE_DEBOUNCE_MIN_MS = 80
export const TERMINAL_RESIZE_DEBOUNCE_STEP_MS = 12
export const TERMINAL_RESIZE_DEBOUNCE_SLOTS = 4

let resizeStaggerCounter = 0
let terminalRuntimeCounter = 0

export type DecodedBinaryTerminalFrame =
  | { type: 'output'; data: Uint8Array }
  | { type: 'replay'; data: Uint8Array }
  | null

export function decodeBinaryTerminalFrame(raw: ArrayBuffer | Uint8Array): DecodedBinaryTerminalFrame {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
  if (bytes.byteLength === 0) return null
  const tag = bytes[0]
  const payload = bytes.subarray(1)
  if (tag === TERMINAL_BIN_TAG_OUTPUT) {
    return { type: 'output', data: payload }
  }
  if (tag === TERMINAL_BIN_TAG_REPLAY) {
    return { type: 'replay', data: payload }
  }
  return null
}

/**
 * Resolve `--font-mono` to a concrete CSS font-family stack without `var(...)`.
 * xterm.js feeds `fontFamily` directly into Canvas 2D `ctx.font` for glyph
 * measurement, and Canvas 2D ignores CSS custom properties (`var(...)`), which
 * would otherwise cause xterm to fall back to the default monospace font.
 */
const ALLOWED_PASTE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export function hasClipboardImageWithoutText(clipboardData: DataTransfer | null | undefined): boolean {
  if (!clipboardData) return false
  const plainText = typeof clipboardData.getData === 'function' ? clipboardData.getData('text/plain') : ''
  if (plainText && plainText.length > 0) return false
  if (clipboardData.items) {
    for (let i = 0; i < clipboardData.items.length; i += 1) {
      const item = clipboardData.items[i]
      if (item && item.kind === 'file' && ALLOWED_PASTE_IMAGE_MIMES.has((item.type || '').toLowerCase())) {
        return true
      }
    }
  }
  if (clipboardData.files) {
    for (let i = 0; i < clipboardData.files.length; i += 1) {
      const file = clipboardData.files[i]
      if (file && ALLOWED_PASTE_IMAGE_MIMES.has((file.type || '').toLowerCase()) && file.size > 0) {
        return true
      }
    }
  }
  return false
}

export function resolveTerminalFontFamily(): string {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return DEFAULT_TERMINAL_FONT_FAMILY
  }
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim()
  if (!raw || raw.includes('var(')) {
    return DEFAULT_TERMINAL_FONT_FAMILY
  }
  return raw
}

export function readTerminalThemeMode(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'light'
  const root = document.documentElement
  const themeAttr = root.getAttribute('data-theme')
  if (root.classList.contains('dark') || themeAttr === 'dark') return 'dark'
  if (root.classList.contains('light') || themeAttr === 'light') return 'light'
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light'
}

function readTerminalTheme(): ITheme {
  const root = document.documentElement
  const style = getComputedStyle(root)
  const isDark = readTerminalThemeMode() === 'dark'
  const bg = style.getPropertyValue('--biu-color-bg').trim() || (isDark ? '#191919' : '#ffffff')
  const fg = style.getPropertyValue('--biu-color-text').trim() || (isDark ? '#e5e7eb' : '#1f2937')
  const cursor =
    style.getPropertyValue('--biu-color-emphasis').trim() ||
    style.getPropertyValue('--biu-color-accent').trim() ||
    (isDark ? '#60a5fa' : '#2563eb')
  const selectionBg = isDark ? 'rgba(96, 165, 250, 0.28)' : 'rgba(37, 99, 235, 0.2)'

  if (isDark) {
    return {
      background: bg,
      foreground: fg,
      cursor,
      cursorAccent: bg,
      selectionBackground: selectionBg,
      scrollbarSliderBackground: 'rgba(156, 163, 175, 0.34)',
      scrollbarSliderHoverBackground: 'rgba(156, 163, 175, 0.52)',
      scrollbarSliderActiveBackground: 'rgba(156, 163, 175, 0.65)',
      black: '#1f2937',
      red: '#f87171',
      green: '#4ade80',
      yellow: '#facc15',
      blue: '#60a5fa',
      magenta: '#c084fc',
      cyan: '#22d3ee',
      white: '#e5e7eb',
      brightBlack: '#6b7280',
      brightRed: '#fca5a5',
      brightGreen: '#86efac',
      brightYellow: '#fde047',
      brightBlue: '#93c5fd',
      brightMagenta: '#d8b4fe',
      brightCyan: '#67e8f9',
      brightWhite: '#f9fafb',
    }
  }
  return {
    background: bg,
    foreground: fg,
    cursor,
    cursorAccent: bg,
    selectionBackground: selectionBg,
    scrollbarSliderBackground: 'rgba(107, 114, 128, 0.32)',
    scrollbarSliderHoverBackground: 'rgba(107, 114, 128, 0.50)',
    scrollbarSliderActiveBackground: 'rgba(107, 114, 128, 0.62)',
    black: '#111827',
    red: '#dc2626',
    green: '#16a34a',
    yellow: '#ca8a04',
    blue: '#2563eb',
    magenta: '#9333ea',
    cyan: '#0891b2',
    white: '#d1d5db',
    brightBlack: '#6b7280',
    brightRed: '#ef4444',
    brightGreen: '#22c55e',
    brightYellow: '#eab308',
    brightBlue: '#3b82f6',
    brightMagenta: '#a855f7',
    brightCyan: '#06b6d4',
    brightWhite: '#f9fafb',
  }
}

function mountTerminalRuntime(
  container: HTMLDivElement,
  sessionId: string,
  callbacksRef: MutableRefObject<TerminalCallbacks>,
  initMetaRef: MutableRefObject<TerminalInitMeta>,
  activeRef: MutableRefObject<boolean>,
): MountedTerminalHandle {
  const runtimeId = `${sessionId}#${++terminalRuntimeCounter}`
  let disposed = false
  let exited = false
  let focused = false
  let reconnectAttempt = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let scrollHideTimer: ReturnType<typeof setTimeout> | null = null
  let resizeTimer: ReturnType<typeof setTimeout> | null = null
  let lastSentCols: number | null = null
  let lastSentRows: number | null = null
  let ws: WebSocket | null = null
  const resizeDebounceMs =
    TERMINAL_RESIZE_DEBOUNCE_MIN_MS +
    (resizeStaggerCounter++ % TERMINAL_RESIZE_DEBOUNCE_SLOTS) * TERMINAL_RESIZE_DEBOUNCE_STEP_MS

  const term = new Terminal({
    cursorBlink: true,
    fontSize: TERMINAL_FONT_SIZE,
    lineHeight: TERMINAL_LINE_HEIGHT,
    fontFamily: resolveTerminalFontFamily(),
    scrollback: TERMINAL_SCROLLBACK,
    theme: readTerminalTheme(),
    allowProposedApi: true,
  })
  const fitAddon = new FitAddon()
  const webLinksAddon = new WebLinksAddon()
  term.loadAddon(fitAddon)
  term.loadAddon(webLinksAddon)
  term.open(container)

  const writeQueue = new TerminalWriteQueue(term, { container })

  const isSplitResizing = (): boolean => isLayoutFrozen(container)

  const isInactiveOrHidden = (): boolean =>
    !activeRef.current || Boolean(container.closest(INACTIVE_STAGE_PANE_SELECTOR))

  const syncWebGL = () => {
    if (disposed || isInactiveOrHidden()) {
      terminalWebGLPool.release(runtimeId)
      return
    }
    terminalWebGLPool.acquire(runtimeId, term)
  }

  const cancelScheduledResize = () => {
    if (resizeTimer !== null) {
      clearTimeout(resizeTimer)
      resizeTimer = null
    }
  }

  const sendFrame = (frame: TerminalClientFrame): boolean => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    try {
      ws.send(JSON.stringify(frame))
      return true
    } catch {
      /* ignore broken socket */
      return false
    }
  }

  const sendResizeIfChanged = () => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    const cols = term.cols
    const rows = term.rows
    if (cols <= 0 || rows <= 0) return
    if (cols === lastSentCols && rows === lastSentRows) return
    if (sendFrame({ type: 'resize', cols, rows })) {
      lastSentCols = cols
      lastSentRows = rows
    }
  }

  const unregisterFit = terminalFitScheduler.register({
    id: runtimeId,
    container,
    terminal: term as unknown as FitScheduleTerminalLike,
    fitAddon,
    isActive: () => !disposed && activeRef.current,
    isFocused: () =>
      !disposed &&
      (focused || (typeof document !== 'undefined' && container.contains(document.activeElement))),
    onBeforeFit: () => {
      cancelScheduledResize()
    },
    onFitted: () => {
      sendResizeIfChanged()
    },
  })

  // Lazily attach WebGL only for active visible terminals, and perform initial fit if ready.
  syncWebGL()
  terminalFitScheduler.fitImmediateIfReady(runtimeId)

  const handleFocusIn = () => {
    if (disposed) return
    focused = true
    syncWebGL()
  }

  const handleFocusOut = () => {
    focused = false
  }

  const handlePointerDown = () => {
    if (disposed) return
    focused = true
    syncWebGL()
  }

  container.addEventListener('focusin', handleFocusIn)
  container.addEventListener('focusout', handleFocusOut)
  container.addEventListener('pointerdown', handlePointerDown, { passive: true })

  const dataDisposable = term.onData((data) => {
    sendFrame({ type: 'input', data })
  })

  // Only forward Cmd+V image paste as Ctrl+V (\x16) for BIU CLI tabs so BIU CLI reads the OS clipboard
  // natively and shows its media chip above the input box. Leave all other CLIs (agy/claude/codex/shell)
  // completely untouched so their own native clipboard/media handling works unmodified.
  const handlePaste = (event: ClipboardEvent) => {
    if (disposed) return
    if (initMetaRef.current.cliId !== 'biu') return
    if (!hasClipboardImageWithoutText(event.clipboardData)) return
    event.preventDefault()
    event.stopPropagation()
    sendFrame({ type: 'input', data: '\x16' })
    term.focus()
  }
  container.addEventListener('paste', handlePaste, true)

  // 默认隐藏终端滚动条，仅在用户主动滚轮/触控板滚动或翻阅历史缓冲区时短暂淡入
  const revealScrollbarBriefly = () => {
    if (disposed) return
    container.classList.add('is-scrolling')
    if (scrollHideTimer) clearTimeout(scrollHideTimer)
    scrollHideTimer = setTimeout(() => {
      scrollHideTimer = null
      container.classList.remove('is-scrolling')
    }, 900)
  }

  const handleUserScrollGesture = () => {
    revealScrollbarBriefly()
  }
  container.addEventListener('wheel', handleUserScrollGesture, { passive: true })
  container.addEventListener('touchmove', handleUserScrollGesture, { passive: true })

  const scrollDisposable = term.onScroll(() => {
    const activeBuf = term.buffer?.active
    if (activeBuf && activeBuf.viewportY < activeBuf.baseY) {
      revealScrollbarBriefly()
    }
  })

  const applyBinaryPayload = (raw: ArrayBuffer | Uint8Array) => {
    const decoded = decodeBinaryTerminalFrame(raw)
    if (!decoded) return
    if (decoded.type === 'replay') {
      writeQueue.reset(decoded.data)
    } else if (decoded.type === 'output') {
      writeQueue.enqueue(decoded.data)
    }
  }

  const connectWs = async (ensureCreated: boolean) => {
    if (disposed) return
    callbacksRef.current.onStateChange(reconnectAttempt > 0 ? 'reconnecting' : 'connecting')

    if (ensureCreated) {
      await waitForPendingTerminalDestroy(sessionId)
      if (disposed) return
      const meta = initMetaRef.current
      const peek = callbacksRef.current.peekInitialCommand
      // Read pendingCommand non-destructively so React StrictMode double-mount or a
      // transient POST failure does not lose the initial command before creation succeeds.
      const initialCommand = peek ? peek() : callbacksRef.current.consumeInitialCommand()
      const payload: CreateTerminalSessionRequest = {
        id: sessionId,
        cwd: meta.cwd,
        cols: term.cols || 100,
        rows: term.rows || 30,
        title: meta.initialTitle,
        titleLocked: meta.initialTitleLocked,
        cliId: meta.cliId,
        agentId: meta.agentId,
        initialCommand,
        theme: readTerminalThemeMode(),
      }
      try {
        const res = await apiJson<{ session: TerminalSessionSummary }>('/api/terminal/sessions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        if (initialCommand && peek) {
          callbacksRef.current.consumeInitialCommand(initialCommand)
        }
        if (disposed) return
        if (res?.session) {
          callbacksRef.current.onSessionMeta(res.session)
        }
      } catch {
        if (disposed) return
        callbacksRef.current.onStateChange('error')
        return
      }
    }

    if (disposed) return
    let wsUrl: string
    try {
      wsUrl = await resolveWorkspaceWsUrl(`/ws/terminal?id=${encodeURIComponent(sessionId)}&bin=1`, {
        endpoint: LOCAL_HOST_ENDPOINT,
        sameOriginTicket: true,
      })
    } catch {
      if (disposed) return
      callbacksRef.current.onStateChange('error')
      return
    }
    if (disposed) return

    const socket = new WebSocket(wsUrl)
    socket.binaryType = 'arraybuffer'
    ws = socket

    socket.onopen = () => {
      if (disposed) {
        socket.close()
        return
      }
      reconnectAttempt = 0
      exited = false
      lastSentCols = null
      lastSentRows = null
      callbacksRef.current.onStateChange('connected')
      if (isSplitResizing() || isInactiveOrHidden()) {
        terminalFitScheduler.markDirty(runtimeId, { defer: true })
        return
      }
      if (terminalFitScheduler.isDirty(runtimeId)) {
        terminalFitScheduler.scheduleFlush()
      } else {
        sendResizeIfChanged()
      }
    }

    socket.onmessage = (event) => {
      if (disposed) return
      const raw = event.data

      if (raw instanceof ArrayBuffer) {
        applyBinaryPayload(raw)
        return
      }
      if (ArrayBuffer.isView(raw)) {
        applyBinaryPayload(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
        return
      }
      if (typeof Blob !== 'undefined' && raw instanceof Blob) {
        void raw.arrayBuffer().then((buf) => {
          if (disposed || ws !== socket) return
          applyBinaryPayload(buf)
        })
        return
      }

      let frame: TerminalServerFrame | null = null
      try {
        frame = JSON.parse(String(raw)) as TerminalServerFrame
      } catch {
        return
      }
      if (!frame) return
      if (frame.type === 'ready') {
        callbacksRef.current.onSessionMeta(frame.session)
      } else if (frame.type === 'replay') {
        writeQueue.reset(frame.data)
      } else if (frame.type === 'output') {
        writeQueue.enqueue(frame.data)
      } else if (frame.type === 'title') {
        callbacksRef.current.onRemoteTitle(frame.title)
      } else if (frame.type === 'exit') {
        exited = true
        callbacksRef.current.onStateChange('exited', frame.exitCode)
      } else if (frame.type === 'error') {
        callbacksRef.current.onStateChange('error')
      }
    }

    socket.onclose = (event) => {
      if (ws === socket) {
        ws = null
        lastSentCols = null
        lastSentRows = null
      }
      if (disposed || exited) return
      if (event.code === 4403) {
        callbacksRef.current.onStateChange('error')
        return
      }
      if (reconnectAttempt < MAX_RECONNECT_ATTEMPTS) {
        reconnectAttempt += 1
        const delay = Math.min(4000, 350 * 2 ** (reconnectAttempt - 1))
        callbacksRef.current.onStateChange('reconnecting')
        reconnectTimer = setTimeout(() => {
          void connectWs(event.code === 4404)
        }, delay)
      } else {
        callbacksRef.current.onStateChange('error')
      }
    }
  }

  const restartSession = async () => {
    if (disposed) return
    exited = false
    reconnectAttempt = 0
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    const prevWs = ws
    ws = null
    lastSentCols = null
    lastSentRows = null
    if (prevWs && prevWs.readyState <= WebSocket.OPEN) {
      prevWs.onclose = null
      prevWs.close()
    }
    writeQueue.reset()
    callbacksRef.current.onStateChange('connecting')
    try {
      const res = await apiJson<{ session: TerminalSessionSummary }>(
        `/api/terminal/sessions/${encodeURIComponent(sessionId)}/restart`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            cols: term.cols || 100,
            rows: term.rows || 30,
            cwd: initMetaRef.current.cwd,
            cliId: initMetaRef.current.cliId,
            agentId: initMetaRef.current.agentId,
            theme: readTerminalThemeMode(),
          }),
        },
      )
      if (disposed) return
      if (res?.session) callbacksRef.current.onSessionMeta(res.session)
      await connectWs(false)
    } catch {
      if (disposed) return
      await connectWs(true)
    }
  }

  const sendInput = (data: string) => {
    if (disposed || !data) return
    sendFrame({ type: 'input', data })
    term.focus()
  }

  callbacksRef.current.onRegisterControls({
    clear: () => {
      writeQueue.clear()
      term.clear()
    },
    restart: restartSession,
    focus: () => {
      focused = true
      syncWebGL()
      term.focus()
    },
    sendInput,
  })

  void connectWs(true)

  const resizeObserver = new ResizeObserver(() => {
    if (disposed) return
    if (isSplitResizing() || isInactiveOrHidden()) {
      cancelScheduledResize()
      terminalFitScheduler.markDirty(runtimeId, { defer: true })
      return
    }
    cancelScheduledResize()
    resizeTimer = setTimeout(() => {
      resizeTimer = null
      if (disposed) return
      terminalFitScheduler.markDirty(runtimeId)
    }, resizeDebounceMs)
  })
  resizeObserver.observe(container)

  const themeObserver = new MutationObserver(() => {
    term.options.theme = readTerminalTheme()
    terminalWebGLPool.clearTextureAtlas(runtimeId)
    const nextFont = resolveTerminalFontFamily()
    if (term.options.fontFamily !== nextFont) {
      term.options.fontFamily = nextFont
      terminalFitScheduler.invalidateMetrics(runtimeId)
      terminalFitScheduler.markDirty(runtimeId)
    }
  })
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-surface', 'data-accent', 'data-font', 'class', 'style'],
  })

  return {
    setActive(nextActive: boolean) {
      if (disposed) return
      cancelScheduledResize()
      if (!nextActive) {
        focused = false
        terminalWebGLPool.release(runtimeId)
        return
      }
      syncWebGL()
      terminalFitScheduler.activate(runtimeId)
      writeQueue.resume()
    },
    focus() {
      if (disposed) return
      focused = true
      syncWebGL()
      term.focus()
    },
    dispose() {
      disposed = true
      focused = false
      callbacksRef.current.onRegisterControls(null)
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (scrollHideTimer) clearTimeout(scrollHideTimer)
      cancelScheduledResize()
      unregisterFit()
      writeQueue.dispose()
      terminalWebGLPool.release(runtimeId)
      container.classList.remove('is-scrolling')
      container.removeEventListener('focusin', handleFocusIn)
      container.removeEventListener('focusout', handleFocusOut)
      container.removeEventListener('pointerdown', handlePointerDown)
      container.removeEventListener('paste', handlePaste, true)
      container.removeEventListener('wheel', handleUserScrollGesture)
      container.removeEventListener('touchmove', handleUserScrollGesture)
      resizeObserver.disconnect()
      themeObserver.disconnect()
      dataDisposable.dispose()
      scrollDisposable.dispose()
      const currentWs = ws
      ws = null
      lastSentCols = null
      lastSentRows = null
      if (currentWs && currentWs.readyState <= WebSocket.OPEN) {
        currentWs.onclose = null
        currentWs.close()
      }
      term.dispose()
    },
  }
}

export function TerminalCanvas({
  sessionId,
  active,
  initialTitle,
  initialTitleLocked,
  cliId,
  cwd,
  agentId,
  launchSeq = 0,
  peekInitialCommand,
  consumeInitialCommand,
  onStateChange,
  onSessionMeta,
  onRemoteTitle,
  onRegisterControls,
}: TerminalCanvasProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const handleRef = useRef<MountedTerminalHandle | null>(null)
  const callbacksRef = useRef<TerminalCallbacks>({
    peekInitialCommand,
    consumeInitialCommand,
    onStateChange,
    onSessionMeta,
    onRemoteTitle,
    onRegisterControls,
  })
  const initMetaRef = useRef<TerminalInitMeta>({ initialTitle, initialTitleLocked, cliId, cwd, agentId })
  const activeRef = useRef(active)

  useEffect(() => {
    callbacksRef.current = {
      peekInitialCommand,
      consumeInitialCommand,
      onStateChange,
      onSessionMeta,
      onRemoteTitle,
      onRegisterControls,
    }
  })

  useEffect(() => {
    initMetaRef.current = { initialTitle, initialTitleLocked, cliId, cwd, agentId }
  }, [initialTitle, initialTitleLocked, cliId, cwd, agentId])

  useEffect(() => {
    const container = hostRef.current
    if (!container) return
    const handle = mountTerminalRuntime(container, sessionId, callbacksRef, initMetaRef, activeRef)
    handleRef.current = handle
    return () => {
      handleRef.current = null
      handle.dispose()
    }
  }, [sessionId, launchSeq])

  useEffect(() => {
    activeRef.current = active
    handleRef.current?.setActive(active)
    if (!active) return
    const raf = requestAnimationFrame(() => {
      handleRef.current?.focus()
    })
    return () => cancelAnimationFrame(raf)
  }, [active])

  return (
    <div
      className="biu-terminal-stage"
      onClick={() => handleRef.current?.focus()}
      data-testid="terminal-stage"
    >
      <div ref={hostRef} className="biu-terminal-xterm-host" data-testid="terminal-xterm-host" />
    </div>
  )
}
