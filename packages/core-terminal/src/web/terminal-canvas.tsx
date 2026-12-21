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
  fitAndFocus: () => void
  focus: () => void
  dispose: () => void
}

const LOCAL_HOST_ENDPOINT = { mode: 'local' as const, origin: '', workspaceId: '' }
const MAX_RECONNECT_ATTEMPTS = 6
const DEFAULT_TERMINAL_FONT_FAMILY =
  '"SF Mono", "JetBrains Mono", "Fira Code", ui-monospace, Menlo, Monaco, Consolas, monospace'
const RESIZING_SPLIT_SELECTOR = '.is-resizing, .is-split-resizing'
const INACTIVE_STAGE_PANE_SELECTOR = '.inspector-stage-pane:not(.is-active)'
const SPLIT_RESIZE_END_EVENT = 'biu:split-resize-end'

export const TERMINAL_FONT_SIZE = 12
export const TERMINAL_LINE_HEIGHT = 1.35
export const TERMINAL_SCROLLBACK = 2500
export const TERMINAL_RESIZE_DEBOUNCE_MIN_MS = 80
export const TERMINAL_RESIZE_DEBOUNCE_STEP_MS = 12
export const TERMINAL_RESIZE_DEBOUNCE_SLOTS = 4

let resizeStaggerCounter = 0

/**
 * Resolve `--font-mono` to a concrete CSS font-family stack without `var(...)`.
 * xterm.js feeds `fontFamily` directly into Canvas 2D `ctx.font` for glyph
 * measurement, and Canvas 2D ignores CSS custom properties (`var(...)`), which
 * would otherwise cause xterm to fall back to the default monospace font.
 */
export const ALLOWED_PASTE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const MAX_TERMINAL_PASTE_IMAGE_BYTES = 20 * 1024 * 1024

function quotePathForTerminal(filePath: string): string {
  return /[\s'"\\()[\]&;$`]/.test(filePath) ? `'${filePath.replace(/'/g, "'\\''")}'` : filePath
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result)
      else reject(new Error('unexpected FileReader result'))
    }
    reader.onerror = () => reject(reader.error ?? new Error('failed to read pasted image'))
    reader.readAsDataURL(blob)
  })
}

export function extractClipboardImageFile(clipboardData: DataTransfer | null | undefined): File | null {
  if (!clipboardData) return null
  if (clipboardData.items) {
    for (let i = 0; i < clipboardData.items.length; i += 1) {
      const item = clipboardData.items[i]
      if (!item || item.kind !== 'file') continue
      const mime = (item.type || '').toLowerCase()
      if (!ALLOWED_PASTE_IMAGE_MIMES.has(mime)) continue
      const file = item.getAsFile()
      if (file && file.size > 0 && file.size <= MAX_TERMINAL_PASTE_IMAGE_BYTES) return file
    }
  }
  if (clipboardData.files) {
    for (let i = 0; i < clipboardData.files.length; i += 1) {
      const file = clipboardData.files[i]
      if (!file) continue
      const mime = (file.type || '').toLowerCase()
      if (ALLOWED_PASTE_IMAGE_MIMES.has(mime) && file.size > 0 && file.size <= MAX_TERMINAL_PASTE_IMAGE_BYTES) {
        return file
      }
    }
  }
  return null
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
  let disposed = false
  let exited = false
  let reconnectAttempt = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let scrollHideTimer: ReturnType<typeof setTimeout> | null = null
  let resizeTimer: ReturnType<typeof setTimeout> | null = null
  let resizeDirty = false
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

  const isSplitResizing = (): boolean => Boolean(container.closest(RESIZING_SPLIT_SELECTOR))

  const isInactiveOrHidden = (): boolean =>
    !activeRef.current || Boolean(container.closest(INACTIVE_STAGE_PANE_SELECTOR))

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

  const fitAndNotifyResize = () => {
    if (disposed) return
    if (isSplitResizing() || isInactiveOrHidden()) {
      resizeDirty = true
      return
    }
    if (container.clientWidth < 16 || container.clientHeight < 16) return
    resizeDirty = false
    try {
      fitAddon.fit()
    } catch {
      return
    }
    sendResizeIfChanged()
  }

  fitAndNotifyResize()

  const dataDisposable = term.onData((data) => {
    sendFrame({ type: 'input', data })
  })

  const handlePaste = (event: ClipboardEvent) => {
    if (disposed) return
    const imageFile = extractClipboardImageFile(event.clipboardData)
    if (!imageFile) return
    event.preventDefault()
    event.stopPropagation()
    void readBlobAsDataUrl(imageFile)
      .then((dataUrl) =>
        apiJson<{ ok?: boolean; path?: string }>('/api/terminal/paste-image', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: imageFile.name || 'paste.png',
            mime: imageFile.type || 'image/png',
            dataUrl,
          }),
        }),
      )
      .then((res) => {
        if (disposed || !res?.path) return
        sendFrame({ type: 'input', data: `${quotePathForTerminal(res.path)} ` })
        term.focus()
      })
      .catch(() => {
        /* ignore failed clipboard image upload */
      })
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
      wsUrl = await resolveWorkspaceWsUrl(`/ws/terminal?id=${encodeURIComponent(sessionId)}`, {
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
      fitAndNotifyResize()
    }

    socket.onmessage = (event) => {
      if (disposed) return
      let frame: TerminalServerFrame | null = null
      try {
        frame = JSON.parse(String(event.data)) as TerminalServerFrame
      } catch {
        return
      }
      if (!frame) return
      if (frame.type === 'ready') {
        callbacksRef.current.onSessionMeta(frame.session)
      } else if (frame.type === 'replay') {
        term.reset()
        term.write(frame.data)
      } else if (frame.type === 'output') {
        term.write(frame.data)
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
    term.reset()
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
    clear: () => term.clear(),
    restart: restartSession,
    focus: () => term.focus(),
    sendInput,
  })

  void connectWs(true)

  const resizeObserver = new ResizeObserver(() => {
    if (disposed) return
    if (isSplitResizing() || isInactiveOrHidden()) {
      resizeDirty = true
      cancelScheduledResize()
      return
    }
    cancelScheduledResize()
    resizeTimer = setTimeout(() => {
      resizeTimer = null
      fitAndNotifyResize()
    }, resizeDebounceMs)
  })
  resizeObserver.observe(container)

  const onSplitResizeEnd = () => {
    if (disposed || !resizeDirty) return
    cancelScheduledResize()
    fitAndNotifyResize()
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener(SPLIT_RESIZE_END_EVENT, onSplitResizeEnd)
  }

  const themeObserver = new MutationObserver(() => {
    term.options.theme = readTerminalTheme()
    const nextFont = resolveTerminalFontFamily()
    if (term.options.fontFamily !== nextFont) {
      term.options.fontFamily = nextFont
      fitAndNotifyResize()
    }
  })
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-surface', 'data-accent', 'data-font', 'class', 'style'],
  })

  return {
    fitAndFocus() {
      cancelScheduledResize()
      fitAndNotifyResize()
      term.focus()
    },
    focus() {
      term.focus()
    },
    dispose() {
      disposed = true
      callbacksRef.current.onRegisterControls(null)
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (scrollHideTimer) clearTimeout(scrollHideTimer)
      cancelScheduledResize()
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(SPLIT_RESIZE_END_EVENT, onSplitResizeEnd)
      }
      container.classList.remove('is-scrolling')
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
    activeRef.current = active
  }, [active])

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
    if (!active) return
    const raf = requestAnimationFrame(() => {
      handleRef.current?.fitAndFocus()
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
