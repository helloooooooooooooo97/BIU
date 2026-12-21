import { memo, useEffect, useRef, type MutableRefObject } from 'react'
import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import { apiJson } from '@biu/web-client/api-client'
import { resolveWorkspaceWsUrl } from '@biu/web-client/workspace-transport'
import {
  TERMINAL_WS_BIN_TAG_OUTPUT,
  TERMINAL_WS_BIN_TAG_REPLAY,
  TERMINAL_WS_BIN_TAG_SNAPSHOT,
  type CreateTerminalSessionRequest,
  type TerminalClientFrame,
  type TerminalServerFrame,
  type TerminalSessionSummary,
} from '../shared/index.ts'
import { waitForPendingTerminalDestroy } from './terminal-store.ts'
import type { TerminalConnectionState } from './terminal-toolbar.tsx'
import {
  INACTIVE_STAGE_PANE_SELECTOR,
  anchorTerminalToBottom,
  clearStaleViewportYDisp,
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
export const TERMINAL_BIN_TAG_OUTPUT = TERMINAL_WS_BIN_TAG_OUTPUT
export const TERMINAL_BIN_TAG_REPLAY = TERMINAL_WS_BIN_TAG_REPLAY
export const TERMINAL_BIN_TAG_SNAPSHOT = TERMINAL_WS_BIN_TAG_SNAPSHOT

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
  | { type: 'snapshot'; data: Uint8Array }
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
  if (tag === TERMINAL_BIN_TAG_SNAPSHOT) {
    return { type: 'snapshot', data: payload }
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

export function formatThemeDsrResponse(mode: 'light' | 'dark'): string {
  return mode === 'light' ? '\x1b[?997;2n' : '\x1b[?997;1n'
}

function parseCssColorRgb(cssColor: string): [number, number, number] | null {
  const raw = cssColor.trim()
  const hex3 = /^#([0-9a-f]{3})$/i.exec(raw)
  if (hex3) {
    const [r, g, b] = hex3[1]!.split('').map((c) => Number.parseInt(c + c, 16))
    return [r!, g!, b!]
  }
  const hex6 = /^#([0-9a-f]{6})$/i.exec(raw)
  if (hex6) {
    const h = hex6[1]!
    return [
      Number.parseInt(h.slice(0, 2), 16),
      Number.parseInt(h.slice(2, 4), 16),
      Number.parseInt(h.slice(4, 6), 16),
    ]
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/i.exec(raw)
  if (rgb) {
    return [
      Math.min(255, Number.parseInt(rgb[1]!, 10)),
      Math.min(255, Number.parseInt(rgb[2]!, 10)),
      Math.min(255, Number.parseInt(rgb[3]!, 10)),
    ]
  }
  return null
}

export function formatOsc11ColorResponse(cssColor: string, fallbackMode: 'light' | 'dark'): string {
  const [r, g, b] =
    parseCssColorRgb(cssColor) ?? (fallbackMode === 'dark' ? [0x19, 0x19, 0x19] : [0xff, 0xff, 0xff])
  const to16 = (c: number) => (c * 257).toString(16).padStart(4, '0')
  return `\x1b]11;rgb:${to16(r)}/${to16(g)}/${to16(b)}\x1b\\`
}

export function replayEndsWithThemeNotify(data: string | Uint8Array): boolean {
  const text = typeof data === 'string' ? data : new TextDecoder().decode(data)
  const lastOn = text.lastIndexOf('\x1b[?2031h')
  if (lastOn < 0) return false
  const lastOff = text.lastIndexOf('\x1b[?2031l')
  return lastOn > lastOff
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

interface TerminalThemeSnapshot {
  mode: 'light' | 'dark'
  theme: ITheme
  fontFamily: string
  fingerprint: string
}

type TerminalThemeListener = (snapshot: TerminalThemeSnapshot) => void

let sharedThemeObserver: MutationObserver | null = null
let lastSharedThemeSnapshot: TerminalThemeSnapshot | null = null
const sharedThemeListeners = new Set<TerminalThemeListener>()

function captureTerminalThemeSnapshot(): TerminalThemeSnapshot {
  const mode = readTerminalThemeMode()
  const theme = readTerminalTheme()
  const fontFamily = resolveTerminalFontFamily()
  const fingerprint = `${mode}|${theme.background ?? ''}|${theme.foreground ?? ''}|${theme.cursor ?? ''}|${fontFamily}`
  return { mode, theme, fontFamily, fingerprint }
}

function subscribeTerminalThemeUpdates(listener: TerminalThemeListener): () => void {
  sharedThemeListeners.add(listener)
  if (!sharedThemeObserver && typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    lastSharedThemeSnapshot = captureTerminalThemeSnapshot()
    sharedThemeObserver = new MutationObserver(() => {
      const next = captureTerminalThemeSnapshot()
      if (lastSharedThemeSnapshot && lastSharedThemeSnapshot.fingerprint === next.fingerprint) {
        return
      }
      lastSharedThemeSnapshot = next
      for (const cb of Array.from(sharedThemeListeners)) {
        cb(next)
      }
    })
    sharedThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-surface', 'data-accent', 'data-font', 'class', 'style'],
    })
  }
  return () => {
    sharedThemeListeners.delete(listener)
    if (sharedThemeListeners.size === 0 && sharedThemeObserver) {
      sharedThemeObserver.disconnect()
      sharedThemeObserver = null
      lastSharedThemeSnapshot = null
    }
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
  let lastSentVisible: boolean | null = null
  let ws: WebSocket | null = null
  const resizeDebounceMs =
    TERMINAL_RESIZE_DEBOUNCE_MIN_MS +
    (resizeStaggerCounter++ % TERMINAL_RESIZE_DEBOUNCE_SLOTS) * TERMINAL_RESIZE_DEBOUNCE_STEP_MS

  const isSplitResizing = (): boolean => isLayoutFrozen(container)

  const isInactiveOrHidden = (): boolean =>
    !activeRef.current || Boolean(container.closest(INACTIVE_STAGE_PANE_SELECTOR))

  const isDocumentHidden = (): boolean =>
    typeof document !== 'undefined' && document.visibilityState === 'hidden'

  const isEffectivelyVisible = (): boolean =>
    !disposed && !isInactiveOrHidden() && !isDocumentHidden()

  const initialThemeSnapshot = captureTerminalThemeSnapshot()
  let appliedThemeFingerprint = initialThemeSnapshot.fingerprint
  let pendingThemeSnapshot: TerminalThemeSnapshot | null = null

  const term = new Terminal({
    cursorBlink: isEffectivelyVisible(),
    fontSize: TERMINAL_FONT_SIZE,
    lineHeight: TERMINAL_LINE_HEIGHT,
    fontFamily: initialThemeSnapshot.fontFamily,
    scrollback: TERMINAL_SCROLLBACK,
    theme: initialThemeSnapshot.theme,
    allowProposedApi: true,
  })
  const fitAddon = new FitAddon()
  const webLinksAddon = new WebLinksAddon()
  term.loadAddon(fitAddon)
  term.loadAddon(webLinksAddon)
  term.open(container)

  const writeQueue = new TerminalWriteQueue(term, {
    container,
    initialHidden: !isEffectivelyVisible(),
    isFrozen: () => isSplitResizing() || isInactiveOrHidden() || isDocumentHidden(),
  })

  const syncCursorBlink = (visible: boolean) => {
    if (term.options.cursorBlink !== visible) {
      term.options.cursorBlink = visible
    }
  }

  const syncWebGL = (allowEvict = true) => {
    if (disposed || isDocumentHidden()) {
      terminalWebGLPool.release(runtimeId)
      return
    }
    if (isInactiveOrHidden()) {
      return
    }
    terminalWebGLPool.acquire(runtimeId, term, { allowEvict })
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

  const sendVisibilityIfChanged = (visible: boolean, force = false) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    if (!force && lastSentVisible === visible) return
    if (sendFrame({ type: 'visibility', visible })) {
      lastSentVisible = visible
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
  syncWebGL(true)
  terminalFitScheduler.fitImmediateIfReady(runtimeId)

  const handleFocusIn = () => {
    if (disposed) return
    focused = true
    syncWebGL(false)
  }

  const handleFocusOut = () => {
    focused = false
  }

  const handlePointerDown = () => {
    if (disposed) return
    focused = true
    syncWebGL(false)
  }

  container.addEventListener('focusin', handleFocusIn)
  container.addEventListener('focusout', handleFocusOut)
  container.addEventListener('pointerdown', handlePointerDown, { passive: true })

  const dataDisposable = term.onData((data) => {
    sendFrame({ type: 'input', data })
  })

  // xterm 6.0.0 Viewport does not clear _latestYDisp on buffer resize; clear it on every
  // resize so the queued refresh callback syncs scrollTop to the reflowed buffer.ydisp.
  const resizeDisposable =
    typeof term.onResize === 'function'
      ? term.onResize(() => {
          clearStaleViewportYDisp(term as unknown as FitScheduleTerminalLike)
        })
      : { dispose() {} }

  // Support standard DECSET 2031 / DSR 996·997 dark/light mode reporting and OSC 11 background
  // queries so BIU CLI (and other modern CLIs) immediately adapt on attach and live theme toggles.
  let themeNotifyEnabled = false
  let replaying = false
  let lastNotifiedTheme: 'light' | 'dark' = readTerminalThemeMode()

  const notifyThemeIfSubscribed = (force = false) => {
    if (disposed || !themeNotifyEnabled) return
    const nextMode = readTerminalThemeMode()
    if (!force && nextMode === lastNotifiedTheme) return
    lastNotifiedTheme = nextMode
    sendFrame({ type: 'input', data: formatThemeDsrResponse(nextMode) })
  }

  const parserDisposables: Array<{ dispose(): void }> = []
  if (term.parser) {
    parserDisposables.push(
      term.parser.registerOscHandler(11, (data) => {
        if (data.trim() !== '?') return false
        if (!replaying && !disposed) {
          const mode = readTerminalThemeMode()
          const bg = readTerminalTheme().background ?? (mode === 'dark' ? '#191919' : '#ffffff')
          sendFrame({ type: 'input', data: formatOsc11ColorResponse(bg, mode) })
        }
        return true
      }),
      term.parser.registerCsiHandler({ prefix: '?', final: 'n' }, (params) => {
        if (params[0] !== 996) return false
        if (!replaying && !disposed) {
          const mode = readTerminalThemeMode()
          lastNotifiedTheme = mode
          sendFrame({ type: 'input', data: formatThemeDsrResponse(mode) })
        }
        return true
      }),
      term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
        if (!params.some((p) => p === 2031)) return false
        themeNotifyEnabled = true
        return params.length === 1
      }),
      term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
        if (!params.some((p) => p === 2031)) return false
        themeNotifyEnabled = false
        return params.length === 1
      }),
    )
  }

  const applyReplay = (data: string | Uint8Array) => {
    const activeBefore = term.buffer?.active
    const wasAtBottom =
      !activeBefore ||
      ((activeBefore.type === undefined || activeBefore.type === 'normal') &&
        activeBefore.viewportY >= activeBefore.baseY)
    themeNotifyEnabled = false
    replaying = true
    writeQueue.reset(data, () => {
      if (disposed) return
      replaying = false
      if (wasAtBottom) {
        anchorTerminalToBottom(term as unknown as FitScheduleTerminalLike)
      }
    })
    if (replayEndsWithThemeNotify(data)) {
      themeNotifyEnabled = true
      notifyThemeIfSubscribed(true)
    }
  }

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
  const clearScrollbarReveal = () => {
    if (scrollHideTimer) {
      clearTimeout(scrollHideTimer)
      scrollHideTimer = null
    }
    container.classList.remove('is-scrolling')
  }

  const revealScrollbarBriefly = () => {
    if (disposed || !isEffectivelyVisible()) return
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
    if (disposed || !isEffectivelyVisible()) return
    const activeBuf = term.buffer?.active
    if (activeBuf && activeBuf.viewportY < activeBuf.baseY) {
      revealScrollbarBriefly()
    }
  })

  const applyBinaryPayload = (raw: ArrayBuffer | Uint8Array) => {
    const decoded = decodeBinaryTerminalFrame(raw)
    if (!decoded) return
    if (decoded.type === 'replay' || decoded.type === 'snapshot') {
      applyReplay(decoded.data)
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
    const connectVisible = isEffectivelyVisible()
    let wsUrl: string
    try {
      const wsPath = `/ws/terminal?id=${encodeURIComponent(sessionId)}&bin=1${connectVisible ? '' : '&visible=0'}`
      wsUrl = await resolveWorkspaceWsUrl(wsPath, {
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
      lastSentVisible = connectVisible
      callbacksRef.current.onStateChange('connected')
      const visibleNow = isEffectivelyVisible()
      writeQueue.setHidden(!visibleNow)
      if (!visibleNow) {
        sendVisibilityIfChanged(false, true)
        terminalFitScheduler.markDirty(runtimeId, { defer: true })
        return
      }
      // If connected with &visible=0 and revealed before onopen, immediately notify host to push snapshot.
      sendVisibilityIfChanged(true)
      if (isSplitResizing()) {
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
      } else if (frame.type === 'replay' || frame.type === 'snapshot') {
        applyReplay(frame.data)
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
        lastSentVisible = null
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
    lastSentVisible = null
    if (prevWs && prevWs.readyState <= WebSocket.OPEN) {
      prevWs.onclose = null
      prevWs.close()
    }
    writeQueue.reset()
    themeNotifyEnabled = false
    replaying = false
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
      replaying = false
      term.clear()
    },
    restart: restartSession,
    focus: () => {
      focused = true
      syncWebGL(false)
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

  const applyThemeSnapshot = (snapshot: TerminalThemeSnapshot) => {
    if (disposed) return
    appliedThemeFingerprint = snapshot.fingerprint
    term.options.theme = snapshot.theme
    terminalWebGLPool.clearTextureAtlas(runtimeId)
    if (term.options.fontFamily !== snapshot.fontFamily) {
      term.options.fontFamily = snapshot.fontFamily
      terminalFitScheduler.invalidateMetrics(runtimeId)
      terminalFitScheduler.markDirty(runtimeId)
    }
  }

  const flushPendingThemeSync = () => {
    const pending = pendingThemeSnapshot
    pendingThemeSnapshot = null
    if (!pending || pending.fingerprint === appliedThemeFingerprint) return
    applyThemeSnapshot(pending)
  }

  const unsubscribeTheme = subscribeTerminalThemeUpdates((snapshot) => {
    if (disposed) return
    notifyThemeIfSubscribed()
    if (!isEffectivelyVisible()) {
      pendingThemeSnapshot = snapshot
      return
    }
    pendingThemeSnapshot = null
    if (snapshot.fingerprint !== appliedThemeFingerprint) {
      applyThemeSnapshot(snapshot)
    }
  })

  const handleDocumentVisibilityChange = () => {
    if (disposed) return
    const visibleNow = isEffectivelyVisible()
    writeQueue.setHidden(!visibleNow)
    syncCursorBlink(visibleNow)
    if (!visibleNow) {
      cancelScheduledResize()
      clearScrollbarReveal()
      sendVisibilityIfChanged(false)
      if (isDocumentHidden()) {
        terminalWebGLPool.release(runtimeId)
      }
      return
    }
    syncWebGL(true)
    flushPendingThemeSync()
    sendVisibilityIfChanged(true)
    terminalFitScheduler.activate(runtimeId)
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleDocumentVisibilityChange)
  }

  return {
    setActive(nextActive: boolean) {
      if (disposed) return
      cancelScheduledResize()
      if (!nextActive) {
        focused = false
        writeQueue.setHidden(true)
        syncCursorBlink(false)
        clearScrollbarReveal()
        sendVisibilityIfChanged(false)
        return
      }
      syncWebGL(true)
      const visibleNow = isEffectivelyVisible()
      writeQueue.setHidden(!visibleNow)
      syncCursorBlink(visibleNow)
      if (visibleNow) {
        flushPendingThemeSync()
        sendVisibilityIfChanged(true)
        terminalFitScheduler.activate(runtimeId)
      }
    },
    focus() {
      if (disposed) return
      focused = true
      syncWebGL(false)
      term.focus()
    },
    dispose() {
      disposed = true
      focused = false
      callbacksRef.current.onRegisterControls(null)
      if (reconnectTimer) clearTimeout(reconnectTimer)
      clearScrollbarReveal()
      cancelScheduledResize()
      unregisterFit()
      writeQueue.dispose()
      terminalWebGLPool.release(runtimeId)
      container.removeEventListener('focusin', handleFocusIn)
      container.removeEventListener('focusout', handleFocusOut)
      container.removeEventListener('pointerdown', handlePointerDown)
      container.removeEventListener('paste', handlePaste, true)
      container.removeEventListener('wheel', handleUserScrollGesture)
      container.removeEventListener('touchmove', handleUserScrollGesture)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleDocumentVisibilityChange)
      }
      resizeObserver.disconnect()
      unsubscribeTheme()
      for (const disposable of parserDisposables) disposable.dispose()
      dataDisposable.dispose()
      resizeDisposable.dispose()
      scrollDisposable.dispose()
      const currentWs = ws
      ws = null
      lastSentCols = null
      lastSentRows = null
      lastSentVisible = null
      if (currentWs && currentWs.readyState <= WebSocket.OPEN) {
        currentWs.onclose = null
        currentWs.close()
      }
      term.dispose()
    },
  }
}

export const TerminalCanvas = memo(function TerminalCanvas({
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
})
