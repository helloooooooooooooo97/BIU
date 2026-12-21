import { emitKeypressEvents } from 'node:readline'
import {
  parseOsc11Theme,
  rethemeUserBandLine,
  type CliWritable,
  type Palette,
  type TerminalThemeMode,
} from '../io.ts'
import { clipWidth, displayWidth, formatElapsed, stripAnsi } from './card.ts'

/**
 * TerminalDock — a Claude Code v2.1-style fixed bottom composer for the BIU CLI.
 *
 * The dock owns the Alternate Screen Buffer (`CSI ?1049h`) and repaints the WHOLE viewport on every
 * frame with absolute positioning (`CSI row;1H CSI 2K <line>`) inside DEC synchronized output. There is
 * no relative cursor-up erasing anywhere, so resizing a browser xterm.js pane over an async WebSocket PTY
 * can never leave orphan rules / prompt lines behind: a stale frame is simply overwritten by the next one.
 *
 * Layout (top to bottom): transcript viewport (top-aligned, wrapped to the current width, scrollable with
 * PageUp/PageDown, Shift+Up/Down and the SGR mouse wheel) · activity row · queued-inbox row · rule ·
 * composer · rule · footer. Every painted row is guaranteed to be at most `cols` display columns wide so
 * the terminal never auto-wraps mid-frame.
 *
 * The composer is always exactly ONE visual row (horizontal scrolling window around the cursor), which keeps
 * cursor positioning immune to CJK / wide character wrap drift.
 */

export interface DockInboxItem {
  id: string
  kind: 'wake' | 'inject' | string
  text: string
}

export interface TerminalDockOptions {
  stdin: NodeJS.ReadableStream
  stdout: CliWritable
  pal: Palette
  prompt?: string // default '❯ '
  getColumns?: () => number // default () => (stdout as { columns?: number }).columns || 80
  getRows?: () => number // default () => (stdout as { rows?: number }).rows || 24
  completer?: (line: string) => [string[], string]
  onSubmit: (line: string) => void
  onEscape?: () => void
  onSigint?: (currentLine: string) => void
  onEof?: () => void
  onExpand?: () => void // Ctrl+O
  onPasteImage?: () => void // Ctrl+V
  onDropLastAttachment?: () => void // Backspace on empty input removes last attached image
  /** Called when the host terminal reports a light/dark polarity via DSR 997 / DECSET 2031 or OSC 11. */
  onThemeChange?: (theme: TerminalThemeMode) => void
  /** Debounce resize redraws so dragging the browser/terminal window doesn't send stale-width frames (default 60ms). */
  resizeDebounceMs?: number
}

interface DockKey {
  name?: string
  ctrl?: boolean
  meta?: boolean
  shift?: boolean
  sequence?: string
}

type RawStdin = NodeJS.ReadableStream & {
  isRaw?: boolean
  setRawMode?: (mode: boolean) => unknown
}

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const SPINNER_INTERVAL_MS = 80
const RESIZE_DEBOUNCE_MS = 60
const SYNC_START = '\x1b[?2026h'
const SYNC_END = '\x1b[?2026l'
const ALT_ON = '\x1b[?1049h'
const ALT_OFF = '\x1b[?1049l'
const MOUSE_ON = '\x1b[?1000h\x1b[?1006h'
const MOUSE_OFF = '\x1b[?1006l\x1b[?1000l'
const THEME_NOTIFY_ON = '\x1b[?2031h'
const THEME_NOTIFY_OFF = '\x1b[?2031l'
const THEME_QUERY = '\x1b[?996n\x1b]11;?\x1b\\'
const CURSOR_HIDE = '\x1b[?25l'
const CURSOR_SHOW = '\x1b[?25h'
const MAX_HISTORY = 500
const MAX_TRANSCRIPT_LINES = 5000
const WHEEL_LINES = 3
const SHIFT_SCROLL_LINES = 1
const ANSI_AT = /\x1b\[[0-9;?]*[A-Za-z]/y
const SGR_MOUSE_FULL = /^\x1b\[<(\d+);\d+;\d+([Mm])$/
const DSR_THEME_FULL = /^\x1b\[\?997;([12])n$/
const OSC_11_FULL = /^\x1b\](11;rgb:[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4})(?:\x07|\x1b\\)$/

function charCols(ch: string): number {
  return displayWidth(ch)
}

/**
 * Split text into rows of at most `cols` display columns, ANSI-aware (escape sequences take 0 columns).
 * Active SGR styling is closed at the end of every row and re-opened at the start of the next one.
 */
function wrapRows(text: string, cols: number): string[] {
  const width = Math.max(1, cols)
  const rows: string[] = []
  let active = '' // SGR sequences currently in effect
  let row = ''
  let used = 0
  const flush = () => {
    rows.push(active ? `${row}\x1b[0m` : row)
    row = active
    used = 0
  }
  let i = 0
  while (i < text.length) {
    if (text[i] === '\x1b') {
      ANSI_AT.lastIndex = i
      const m = ANSI_AT.exec(text)
      if (m) {
        row += m[0]
        if (m[0].endsWith('m')) {
          const params = m[0].slice(2, -1)
          active = params === '' || /^0+$/.test(params) ? '' : active + m[0]
        }
        i += m[0].length
        continue
      }
    }
    const cp = text.codePointAt(i)!
    const ch = String.fromCodePoint(cp)
    i += ch.length
    const w = charCols(ch)
    if (used + w > width && used > 0) flush()
    row += ch
    used += w
  }
  rows.push(active ? `${row}\x1b[0m` : row)
  return rows
}

/** Strip everything that could move the cursor / corrupt absolute painting; keep SGR colours only. */
function sanitizeTranscript(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;:?<>=! ]*[@-ln-~]/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
      .replace(/\t/g, '  ')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b(?!\[)/g, '')
  )
}

/** Guarantee a painted row never exceeds `cols` display columns (ANSI-aware hard clip). */
function fitRow(line: string, cols: number): string {
  return displayWidth(line) <= cols ? line : (wrapRows(line, cols)[0] ?? '')
}

function sanitizeInput(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n|\r|\n/g, ' ').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').replace(/\t/g, ' ')
}

export class TerminalDock {
  readonly output: CliWritable

  private readonly stdin: RawStdin
  private readonly stdout: CliWritable
  private readonly pal: Palette
  private readonly prompt: string
  private readonly options: TerminalDockOptions

  // editor state
  private chars: string[] = []
  private cursor = 0
  private viewStart = 0
  private history: string[] = []
  private historyIndex = -1 // -1 = editing the live draft
  private draft = ''

  // transcript (logical lines; wrapped to the current width at render time)
  private historyLines: string[] = []
  private partialLine = ''
  private scrollOffset = 0 // visual lines scrolled up from the bottom
  private mouseBuf: string | null = null // collecting the tail of a fragmented SGR mouse report
  private csiPrivateBuf: string | null = null // collecting the tail of a fragmented CSI ? ... report (e.g. DSR 997)
  private oscBuf: string | null = null // collecting the tail of a fragmented OSC report (e.g. OSC 11)

  // dock content
  private activityLabel: string | null = null
  private activityDetail = ''
  private activityStartedAt = 0
  private frame = 0
  private timer: ReturnType<typeof setInterval> | null = null
  private inbox: DockInboxItem[] = []
  private attachments: string[] = []
  private footerText = ''
  private resizeTimer: ReturnType<typeof setTimeout> | null = null

  // lifecycle
  private started = false
  private active = false // keypress listener attached + dock visible
  private suspended = false
  private closed = false
  private inAltScreen = false
  private wasRaw = false
  private rawSaved = false
  private resumedStdin = false

  constructor(options: TerminalDockOptions) {
    this.options = options
    this.stdin = options.stdin as RawStdin
    this.stdout = options.stdout
    this.pal = options.pal
    this.prompt = options.prompt ?? '❯ '
    this.output = {
      write: (chunk: string) => {
        this.writeOutput(String(chunk))
        return true
      },
    }
  }

  // ── lifecycle ────────────────────────────────────────────────────────────────

  start(): void {
    if (this.started || this.closed) return
    this.started = true
    this.attach()
  }

  /** Clear the viewport and give the terminal back (raw mode + listeners) so a picker can run in it. */
  suspend(): void {
    if (!this.active) return
    this.suspended = true
    this.detach()
    this.stopTimer()
    const themeOff = this.options.onThemeChange ? THEME_NOTIFY_OFF : ''
    this.write(`${themeOff}${MOUSE_OFF}\x1b[2J\x1b[H${CURSOR_SHOW}`)
  }

  resume(): void {
    if (!this.started || this.closed || this.active) return
    this.attach()
  }

  /** Restore the terminal: mouse tracking off, cursor shown, Alt-Screen left; stop timers, listeners & raw mode. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.suspended = false
    const wasStarted = this.started
    this.stopTimer()
    this.detach()
    if (wasStarted || this.inAltScreen) {
      const themeOff = this.options.onThemeChange ? THEME_NOTIFY_OFF : ''
      this.write(`${themeOff}${MOUSE_OFF}${CURSOR_SHOW}${ALT_OFF}`)
      this.inAltScreen = false
    }
    if (this.resumedStdin) {
      this.resumedStdin = false
      ;(this.stdin as { pause?: () => unknown }).pause?.()
    }
    this.started = false
  }

  private attach(): void {
    const stdin = this.stdin
    emitKeypressEvents(stdin)
    if (!this.rawSaved) {
      this.wasRaw = Boolean(stdin.isRaw)
      this.rawSaved = true
    }
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true)
    if (typeof (stdin as { resume?: () => unknown }).resume === 'function') {
      ;(stdin as { resume: () => unknown }).resume()
      this.resumedStdin = true
    }
    stdin.on('keypress', this.onKeypress)
    const out = this.stdout as CliWritable & { on?: (event: string, fn: () => void) => unknown }
    if (typeof out.on === 'function') out.on('resize', this.onResize)
    this.suspended = false
    this.active = true
    this.mouseBuf = null
    this.csiPrivateBuf = null
    this.oscBuf = null
    const themeSubscribe = this.options.onThemeChange ? `${THEME_NOTIFY_ON}${THEME_QUERY}` : ''
    this.write(`${this.inAltScreen ? '' : ALT_ON}${MOUSE_ON}${themeSubscribe}`)
    this.inAltScreen = true
    if (this.activityLabel !== null) this.startTimer()
    this.redraw()
  }

  private detach(): void {
    this.stopResizeTimer()
    this.mouseBuf = null
    this.csiPrivateBuf = null
    this.oscBuf = null
    if (!this.active && !this.rawSaved) return
    this.active = false
    this.stdin.removeListener('keypress', this.onKeypress)
    const out = this.stdout as CliWritable & { off?: (event: string, fn: () => void) => unknown; removeListener?: (event: string, fn: () => void) => unknown }
    if (typeof out.off === 'function') out.off('resize', this.onResize)
    else if (typeof out.removeListener === 'function') out.removeListener('resize', this.onResize)
    if (this.rawSaved) {
      if (typeof this.stdin.setRawMode === 'function') this.stdin.setRawMode(this.wasRaw)
      this.rawSaved = false
    }
  }

  private readonly onResize = (): void => {
    if (!this.active) return
    const delay = this.options.resizeDebounceMs ?? RESIZE_DEBOUNCE_MS
    if (delay <= 0) {
      this.redraw()
      return
    }
    this.stopResizeTimer()
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null
      this.redraw()
    }, delay)
    ;(this.resizeTimer as { unref?: () => void }).unref?.()
  }

  private stopResizeTimer(): void {
    if (this.resizeTimer) clearTimeout(this.resizeTimer)
    this.resizeTimer = null
  }

  // ── public content API ───────────────────────────────────────────────────────

  writeOutput(chunk: string): void {
    if (!chunk) return
    if (!this.started || this.closed) {
      // Not managing the screen (not started / closed): behave like plain stdout.
      this.write(chunk)
      return
    }
    this.ingest(chunk.replace(/\r\n/g, '\n'))
    if (this.active) this.redraw()
    // When suspended, a picker owns the viewport; ingest() already buffered the output for repaint on resume().
    else if (!this.suspended) this.write(chunk)
  }

  /** Write complete lines. A pending partial stream line is committed first so lines never glue onto it. */
  writeLines(lines: string[]): void {
    if (!lines.length) return
    this.writeOutput(`${this.partialLine ? '\n' : ''}${lines.map((line) => `${line}\n`).join('')}`)
  }

  /** Drop the whole transcript (e.g. `/clear`) and repaint with the dock still pinned to the bottom. */
  clearScreen(): void {
    this.historyLines = []
    this.partialLine = ''
    this.scrollOffset = 0
    this.redraw()
  }

  /** Re-tint existing user message bands in the transcript buffer when the host switches light/dark theme. */
  rethemeTranscript(theme: TerminalThemeMode): void {
    let changed = false
    for (let i = 0; i < this.historyLines.length; i++) {
      const prev = this.historyLines[i]!
      const next = rethemeUserBandLine(prev, theme)
      if (next !== prev) {
        this.historyLines[i] = next
        changed = true
      }
    }
    const nextPartial = rethemeUserBandLine(this.partialLine, theme)
    if (nextPartial !== this.partialLine) {
      this.partialLine = nextPartial
      changed = true
    }
    if (changed) this.redraw()
  }

  /**
   * Show / hide the animated activity line. The elapsed timer starts when going from idle to active and
   * keeps running across label changes; `null` stops and clears it.
   */
  setActivity(label: string | null, detail = ''): void {
    if (label === null) {
      this.activityLabel = null
      this.activityDetail = ''
      this.stopTimer()
    } else {
      if (this.activityLabel === null) {
        this.activityStartedAt = Date.now()
        this.frame = 0
      }
      this.activityLabel = label
      this.activityDetail = detail
      if (this.active) this.startTimer()
    }
    this.redraw()
  }

  setInbox(items: DockInboxItem[]): void {
    this.inbox = items.slice()
    this.redraw()
  }

  setAttachments(names: string[]): void {
    this.attachments = names.slice()
    this.redraw()
  }

  setFooter(text: string): void {
    this.footerText = text
    this.redraw()
  }

  setLine(text: string): void {
    this.chars = [...sanitizeInput(text)]
    this.cursor = this.chars.length
    this.historyIndex = -1
    this.redraw()
  }

  getLine(): string {
    return this.chars.join('')
  }

  clearLine(): void {
    this.chars = []
    this.cursor = 0
    this.viewStart = 0
    this.historyIndex = -1
    this.redraw()
  }

  redraw(): void {
    if (!this.active) return
    this.write(this.renderFrame())
  }

  // ── transcript ───────────────────────────────────────────────────────────────

  /** Append raw output to the transcript buffer; keeps the reading position stable while scrolled up. */
  private ingest(text: string): void {
    const cols = this.columns()
    const joined = this.partialLine + text
    const parts = joined.split('\n')
    const nextPartial = parts.pop() ?? ''
    if (this.scrollOffset > 0) {
      const countRows = (s: string) => (s ? wrapRows(this.partialDisplay(s), cols).length : 0)
      let added = countRows(nextPartial) - countRows(this.partialLine)
      for (const line of parts) added += wrapRows(sanitizeTranscript(line), cols).length
      if (parts.length > 0 || nextPartial !== this.partialLine) this.scrollOffset += Math.max(0, added)
    }
    for (const line of parts) this.historyLines.push(sanitizeTranscript(line))
    if (this.historyLines.length > MAX_TRANSCRIPT_LINES) this.historyLines.splice(0, this.historyLines.length - MAX_TRANSCRIPT_LINES)
    this.partialLine = nextPartial
  }

  private partialDisplay(raw = this.partialLine): string {
    // eslint-disable-next-line no-control-regex
    return sanitizeTranscript(raw.replace(/\x1b\[[0-9;:?<>=! ]*$/, ''))
  }

  /** Visual transcript rows for the viewport, wrapping only as many logical lines as needed (bottom-up). */
  private transcriptRows(cols: number, viewportRows: number): string[] {
    const partial = this.partialLine ? this.partialDisplay() : ''
    const hasPartial = partial !== ''
    const total = this.historyLines.length + (hasPartial ? 1 : 0)
    const need = viewportRows + this.scrollOffset
    const chunks: string[][] = []
    let count = 0
    for (let i = total - 1; i >= 0 && count < need; i--) {
      const line = i < this.historyLines.length ? this.historyLines[i]! : partial
      const rows = wrapRows(line, cols)
      chunks.push(rows)
      count += rows.length
    }
    const flat: string[] = []
    for (let i = chunks.length - 1; i >= 0; i--) flat.push(...chunks[i]!)
    if (count < need) this.scrollOffset = Math.max(0, flat.length - viewportRows) // ran out of history: clamp
    const end = flat.length - this.scrollOffset
    return flat.slice(Math.max(0, end - viewportRows), end)
  }

  // ── rendering ────────────────────────────────────────────────────────────────

  private write(chunk: string): void {
    if (chunk) this.stdout.write(chunk)
  }

  private columns(): number {
    const raw = this.options.getColumns
      ? this.options.getColumns()
      : (this.stdout as { columns?: number }).columns || 80
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 80
  }

  private rowCount(): number {
    const raw = this.options.getRows ? this.options.getRows() : (this.stdout as { rows?: number }).rows || 24
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 24
  }

  /** Pinned bottom rows (activity / inbox / rule / composer / rule / footer) for a `rows`-tall screen. */
  private buildDock(cols: number, rows: number): { dock: string[]; composerIdx: number; cursorCol: number; viewportRows: number } {
    const pal = this.pal
    const optional: string[] = []
    if (this.activityLabel !== null) optional.push(this.activityRow(cols))
    if (this.inbox.length > 0) optional.push(this.inboxRow(cols))
    if (this.attachments.length > 0) optional.push(this.attachmentsRow(cols))
    // On tiny screens drop the optional rows first (activity before inbox) so the composer always fits.
    while (optional.length > 0 && optional.length + 4 > rows - 1) optional.shift()
    const rule = pal.dim('─'.repeat(cols))
    const composer = this.composerRow(cols)
    const dock = [...optional, rule, composer.text, rule, this.footerRow(cols)]
    return { dock, composerIdx: optional.length + 1, cursorCol: composer.cursorCol, viewportRows: Math.max(1, rows - dock.length) }
  }

  /** One complete frame: every row 1..rows painted at absolute coordinates, then the cursor parked on the composer. */
  private renderFrame(): string {
    this.stopResizeTimer()
    const cols = this.columns()
    const rows = this.rowCount()
    const { dock, composerIdx, cursorCol, viewportRows } = this.buildDock(cols, rows)
    const transcript = this.transcriptRows(cols, viewportRows)
    dock[dock.length - 1] = this.footerRow(cols) // after transcriptRows: it may have clamped scrollOffset
    const screen: string[] = [...transcript]
    while (screen.length < viewportRows) screen.push('')
    let composerRow = viewportRows + composerIdx
    screen.push(...dock)
    if (screen.length > rows) {
      const cut = screen.length - rows
      screen.splice(0, cut)
      composerRow = Math.max(0, composerRow - cut)
    }
    let out = `${SYNC_START}${CURSOR_HIDE}`
    for (let r = 0; r < screen.length; r++) out += `\x1b[${r + 1};1H\x1b[2K${fitRow(screen[r]!, cols)}`
    out += `\x1b[${composerRow + 1};${Math.min(cols, cursorCol + 1)}H${CURSOR_SHOW}${SYNC_END}`
    return out
  }

  private footerRow(cols: number): string {
    const width = Math.max(1, cols - 1)
    const hint = this.scrollOffset > 0 ? ` · ↑${this.scrollOffset} (End to bottom)` : ''
    const hintWidth = displayWidth(hint)
    if (!hint || hintWidth >= width) return this.pal.dim(clipWidth(`  ${this.footerText}${hint}`, width))
    return this.pal.dim(`${clipWidth(`  ${this.footerText}`, width - hintWidth)}${hint}`)
  }

  private activityRow(cols: number): string {
    const spin = FRAMES[this.frame % FRAMES.length]!
    const elapsed = formatElapsed(Date.now() - this.activityStartedAt)
    const label = this.activityLabel!.endsWith('…') ? this.activityLabel! : `${this.activityLabel}…`
    const detail = this.activityDetail ? ` ${this.activityDetail.replace(/\s+/g, ' ')}` : ''
    const plain = `${spin} ${label} (${elapsed} · Esc interrupt)${detail}`
    const clipped = clipWidth(plain, cols)
    // Colour only the spinner glyph; the rest stays dim so streaming text above remains the focus.
    return clipped.startsWith(spin) ? `${this.pal.cyan(spin)}${this.pal.dim(clipped.slice(spin.length))}` : this.pal.dim(clipped)
  }

  private inboxRow(cols: number): string {
    const items = this.inbox
    const shown = items.slice(0, 2).map((item) => `"${clipWidth(item.text.replace(/\s+/g, ' ').trim(), 28)}"`)
    const more = items.length > 2 ? ` +${items.length - 2}` : ''
    const plain = `↳ Queued (${items.length}): ${shown.join(' ')}${more}  · Enter to interrupt & send · /drop to clear`
    return this.pal.yellow(clipWidth(plain, cols))
  }

  private attachmentsRow(cols: number): string {
    const count = this.attachments.length
    const chips = this.attachments
      .slice(0, 3)
      .map((name, idx) => (/^clipboard-\d+\.png$/i.test(name) ? `[Image #${idx + 1}]` : `[Image #${idx + 1}: ${clipWidth(name, 20)}]`))
      .join(' ')
    const more = count > 3 ? ` +${count - 3}` : ''
    const plain = `  ${chips}${more}  · Backspace or /clear-images to remove`
    return this.pal.cyan(clipWidth(plain, cols))
  }

  private composerRow(cols: number): { text: string; cursorCol: number } {
    const promptWidth = displayWidth(this.prompt)
    const avail = Math.max(2, cols - promptWidth - 2)
    const chars = this.chars
    this.cursor = Math.max(0, Math.min(this.cursor, chars.length))

    // Keep the cursor inside the horizontally-scrolling window (leaving one column for the cursor itself).
    if (this.viewStart > this.cursor) this.viewStart = this.cursor
    if (this.viewStart > chars.length) this.viewStart = chars.length
    const widthBetween = (from: number, to: number) => {
      let w = 0
      for (let i = from; i < to; i++) w += charCols(chars[i]!)
      return w
    }
    while (this.viewStart < this.cursor && widthBetween(this.viewStart, this.cursor) > avail - 1) this.viewStart++
    // If the tail fits entirely, pull the window back so we do not waste space after deletions.
    while (this.viewStart > 0 && widthBetween(this.viewStart - 1, chars.length) <= avail - 1) this.viewStart--

    let visible = ''
    let used = 0
    for (let i = this.viewStart; i < chars.length; i++) {
      const w = charCols(chars[i]!)
      if (used + w > avail) break
      visible += chars[i]
      used += w
    }
    const cursorCol = promptWidth + widthBetween(this.viewStart, this.cursor)
    return { text: `${this.pal.bold(this.prompt)}${visible}`, cursorCol }
  }

  // ── timer ────────────────────────────────────────────────────────────────────

  private startTimer(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      this.frame = (this.frame + 1) % FRAMES.length
      // Don't fight an in-progress window resize drag; the debounced resize will redraw cleanly.
      if (!this.resizeTimer) this.redraw()
    }, SPINNER_INTERVAL_MS)
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  // ── keyboard ─────────────────────────────────────────────────────────────────

  private readonly onKeypress = (str: string | undefined, key: DockKey | undefined): void => {
    if (!this.active) return
    const k = key ?? {}
    if (this.consumeMouse(str, k) || this.consumeTerminalReport(str, k)) return
    const name = k.name
    let changed = true

    if (k.ctrl) {
      switch (name) {
        case 'c':
          this.options.onSigint?.(this.getLine())
          return
        case 'd':
          if (this.chars.length === 0) {
            this.options.onEof?.()
            return
          }
          this.deleteForward()
          break
        case 'o':
          this.options.onExpand?.()
          return
        case 'v':
          this.options.onPasteImage?.()
          return
        case 'a':
          this.cursor = 0
          break
        case 'e':
          this.cursor = this.chars.length
          break
        case 'u':
          this.chars.splice(0, this.cursor)
          this.cursor = 0
          break
        case 'k':
          this.chars.splice(this.cursor)
          break
        case 'w':
          this.deleteWordBack()
          break
        case 'b':
          this.cursor = Math.max(0, this.cursor - 1)
          break
        case 'f':
          this.cursor = Math.min(this.chars.length, this.cursor + 1)
          break
        case 'p':
          this.historyMove(-1)
          break
        case 'n':
          this.historyMove(1)
          break
        case 'left':
          this.cursor = this.wordLeft()
          break
        case 'right':
          this.cursor = this.wordRight()
          break
        case 'backspace':
          this.deleteWordBack()
          break
        case 'return':
        case 'enter':
          this.submit()
          return
        default:
          changed = false
      }
      if (changed) this.redraw()
      return
    }

    switch (name) {
      case 'escape':
        this.options.onEscape?.()
        return
      case 'return':
      case 'enter':
        this.submit()
        return
      case 'backspace':
        if (k.meta) this.deleteWordBack()
        else if (this.cursor > 0) {
          this.chars.splice(this.cursor - 1, 1)
          this.cursor--
        } else if (this.chars.length === 0 && this.attachments.length > 0) {
          this.options.onDropLastAttachment?.()
          return
        }
        break
      case 'delete':
        this.deleteForward()
        break
      case 'left':
        this.cursor = k.meta ? this.wordLeft() : Math.max(0, this.cursor - 1)
        break
      case 'right':
        this.cursor = k.meta ? this.wordRight() : Math.min(this.chars.length, this.cursor + 1)
        break
      case 'home':
        this.cursor = 0
        break
      case 'end':
        if (this.scrollOffset > 0) {
          this.scrollOffset = 0 // End jumps back to the live bottom first (see footer hint)
          break
        }
        this.cursor = this.chars.length
        break
      case 'pageup':
        this.scrollBy(Math.max(3, Math.floor(this.buildDock(this.columns(), this.rowCount()).viewportRows * 0.7)))
        return
      case 'pagedown':
        this.scrollBy(-Math.max(3, Math.floor(this.buildDock(this.columns(), this.rowCount()).viewportRows * 0.7)))
        return
      case 'up':
        if (k.shift) {
          this.scrollBy(SHIFT_SCROLL_LINES)
          return
        }
        this.historyMove(-1)
        break
      case 'down':
        if (k.shift) {
          this.scrollBy(-SHIFT_SCROLL_LINES)
          return
        }
        this.historyMove(1)
        break
      case 'tab':
        this.complete()
        return
      default: {
        if (k.meta && name === 'b') {
          this.cursor = this.wordLeft()
          break
        }
        if (k.meta && name === 'f') {
          this.cursor = this.wordRight()
          break
        }
        if (k.meta || !str || str.includes('\x1b')) {
          changed = false
          break
        }
        const text = sanitizeInput(str)
        if (!text) {
          changed = false
          break
        }
        const inserted = [...text]
        this.chars.splice(this.cursor, 0, ...inserted)
        this.cursor += inserted.length
        this.historyIndex = -1
        this.scrollOffset = 0
      }
    }
    if (changed) this.redraw()
  }

  private scrollBy(delta: number): void {
    this.scrollOffset = Math.max(0, this.scrollOffset + delta) // renderFrame clamps to the available history
    this.redraw()
  }

  /**
   * Swallow SGR mouse reports (`CSI < b;x;y M|m`). Node's keypress decoder only recognises the `CSI <` prefix and
   * then emits the remaining `64;10;5M` bytes as ordinary key events, so reassemble them here — nothing from a mouse
   * report may ever reach the editor. Wheel up/down scroll the transcript; clicks / drags / motion are ignored.
   */
  private consumeMouse(str: string | undefined, k: DockKey): boolean {
    const seq = k.sequence ?? str ?? ''
    const full = SGR_MOUSE_FULL.exec(seq)
    if (full) {
      this.mouseEvent(Number(full[1]), full[2]!)
      return true
    }
    if (this.mouseBuf !== null) {
      if (/^[0-9;]$/.test(seq) && this.mouseBuf.length < 24) {
        this.mouseBuf += seq
        return true
      }
      const buf = this.mouseBuf
      this.mouseBuf = null
      if ((seq === 'M' || seq === 'm') && /^\d+;\d+;\d+$/.test(buf)) {
        this.mouseEvent(Number(buf.split(';')[0]), seq)
        return true
      }
      return false // malformed report: let this key through normally
    }
    if (seq === '\x1b[<') {
      this.mouseBuf = ''
      return true
    }
    return false
  }

  private mouseEvent(button: number, final: string): void {
    if (final !== 'M') return
    const base = button & ~(4 | 8 | 16 | 32) // strip shift / meta / ctrl / motion modifier bits
    if (base === 64) this.scrollBy(WHEEL_LINES)
    else if (base === 65) this.scrollBy(-WHEEL_LINES)
  }

  /**
   * Swallow asynchronous terminal theme reports (DSR 997 `CSI ? 997 ; 1|2 n` and OSC 11 `OSC 11 ; rgb:... ST|BEL`)
   * before they can reach the composer, and notify `onThemeChange` so the CLI re-renders for light/dark switches.
   */
  private consumeTerminalReport(str: string | undefined, k: DockKey): boolean {
    const seq = k.sequence ?? str ?? ''
    const fullDsr = DSR_THEME_FULL.exec(seq)
    if (fullDsr) {
      this.options.onThemeChange?.(fullDsr[1] === '2' ? 'light' : 'dark')
      return true
    }
    const fullOsc = OSC_11_FULL.exec(seq)
    if (fullOsc) {
      const parsed = parseOsc11Theme(fullOsc[1]!)
      if (parsed) this.options.onThemeChange?.(parsed)
      return true
    }
    if (this.csiPrivateBuf !== null) {
      if (/^[0-9;]$/.test(seq) && this.csiPrivateBuf.length < 32) {
        this.csiPrivateBuf += seq
        return true
      }
      const buf = this.csiPrivateBuf
      this.csiPrivateBuf = null
      if (/^[A-Za-z~]$/.test(seq)) {
        if (seq === 'n' && buf === '997;1') this.options.onThemeChange?.('dark')
        else if (seq === 'n' && buf === '997;2') this.options.onThemeChange?.('light')
        return true
      }
      return false
    }
    if (this.oscBuf !== null) {
      if (seq === '\x07' || seq === '\x1b\\') {
        const buf = this.oscBuf
        this.oscBuf = null
        const parsed = parseOsc11Theme(buf)
        if (parsed) this.options.onThemeChange?.(parsed)
        return true
      }
      const validChar =
        this.oscBuf.length === 0 ? /^[0-9]$/.test(seq) : /^[0-9a-zA-Z:;/_-]$/.test(seq)
      if (validChar && this.oscBuf.length < 64) {
        this.oscBuf += seq
        return true
      }
      this.oscBuf = null
      return false
    }
    if (seq === '\x1b[?') {
      this.csiPrivateBuf = ''
      return true
    }
    if (seq === '\x1b]') {
      this.oscBuf = ''
      return true
    }
    return false
  }

  private deleteForward(): void {
    if (this.cursor < this.chars.length) this.chars.splice(this.cursor, 1)
  }

  private wordLeft(): number {
    let i = this.cursor
    while (i > 0 && /\s/.test(this.chars[i - 1]!)) i--
    while (i > 0 && !/\s/.test(this.chars[i - 1]!)) i--
    return i
  }

  private wordRight(): number {
    let i = this.cursor
    while (i < this.chars.length && /\s/.test(this.chars[i]!)) i++
    while (i < this.chars.length && !/\s/.test(this.chars[i]!)) i++
    return i
  }

  private deleteWordBack(): void {
    const to = this.wordLeft()
    this.chars.splice(to, this.cursor - to)
    this.cursor = to
  }

  private historyMove(delta: -1 | 1): void {
    if (!this.history.length) return
    if (delta < 0) {
      if (this.historyIndex === -1) {
        this.draft = this.getLine()
        this.historyIndex = this.history.length - 1
      } else if (this.historyIndex > 0) {
        this.historyIndex--
      } else {
        return
      }
    } else {
      if (this.historyIndex === -1) return
      if (this.historyIndex < this.history.length - 1) this.historyIndex++
      else {
        this.historyIndex = -1
        this.chars = [...this.draft]
        this.cursor = this.chars.length
        return
      }
    }
    this.chars = [...this.history[this.historyIndex]!]
    this.cursor = this.chars.length
  }

  private complete(): void {
    const completer = this.options.completer
    if (!completer) return
    const line = this.getLine()
    let result: [string[], string]
    try {
      result = completer(line)
    } catch {
      return
    }
    const [hits, matched] = result
    if (!hits.length) return
    if (hits.length === 1) {
      this.chars = [...hits[0]!]
      this.cursor = this.chars.length
      this.redraw()
      return
    }
    // Several candidates: extend to the longest common prefix, then list them above the dock.
    const prefix = commonPrefix(hits)
    if (prefix.length > matched.length && prefix.startsWith(matched) && line.endsWith(matched)) {
      this.chars = [...line.slice(0, line.length - matched.length), ...prefix]
      this.cursor = this.chars.length
    }
    this.writeLines([this.pal.dim(hits.join('  '))])
  }

  private submit(): void {
    const line = this.getLine()
    if (line.trim()) {
      if (this.history[this.history.length - 1] !== line) this.history.push(line)
      if (this.history.length > MAX_HISTORY) this.history.shift()
    }
    this.chars = []
    this.cursor = 0
    this.viewStart = 0
    this.historyIndex = -1
    this.draft = ''
    this.scrollOffset = 0
    this.redraw()
    this.options.onSubmit(line)
  }
}

function commonPrefix(items: string[]): string {
  let prefix = items[0] ?? ''
  for (const item of items) {
    let i = 0
    while (i < prefix.length && i < item.length && prefix[i] === item[i]) i++
    prefix = prefix.slice(0, i)
    if (!prefix) break
  }
  return prefix
}
