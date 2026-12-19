import { emitKeypressEvents } from 'node:readline'
import type { CliWritable, Palette } from '../io.ts'
import { clipWidth, displayWidth, formatElapsed, stripAnsi } from './card.ts'

/**
 * TerminalDock — a Claude Code-style fixed bottom composer for the BIU CLI.
 *
 * No alt-screen, no scroll regions: completed output lines are written to the native scrollback
 * (so terminal scrollback + mouse selection keep working) while the dock — an ephemeral streaming
 * partial line, activity spinner, queued-inbox bar, rule / composer / rule / footer — is re-drawn
 * below the cursor after every write. Before ANY scrollback write the dock is erased using exact
 * `dockHeight` / `cursorRow` bookkeeping, so streaming output and typing never collide.
 *
 * The composer is always exactly ONE visual row (horizontal scrolling window around the cursor),
 * which keeps cursor positioning immune to terminal wrap drift with CJK / wide characters.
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
  completer?: (line: string) => [string[], string]
  onSubmit: (line: string) => void
  onEscape?: () => void
  onSigint?: (currentLine: string) => void
  onEof?: () => void
  onExpand?: () => void // Ctrl+O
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
const MAX_PARTIAL_ROWS = 8
const SYNC_START = '\x1b[?2026h'
const SYNC_END = '\x1b[?2026l'
const MAX_HISTORY = 500
const ANSI_AT = /\x1b\[[0-9;?]*[A-Za-z]/y

function charCols(ch: string): number {
  return displayWidth(ch)
}

/** Split text into rows of at most `cols` display columns, ANSI-aware (escape sequences take 0 columns). */
function wrapRows(text: string, cols: number): string[] {
  const width = Math.max(1, cols)
  const rows: string[] = []
  let row = ''
  let used = 0
  let styled = false
  const flush = () => {
    rows.push(styled ? `${row}\x1b[0m` : row)
    row = ''
    used = 0
    styled = false
  }
  let i = 0
  while (i < text.length) {
    if (text[i] === '\x1b') {
      ANSI_AT.lastIndex = i
      const m = ANSI_AT.exec(text)
      if (m) {
        row += m[0]
        styled = true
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
  flush()
  return rows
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

  // dock content
  private partialLine = ''
  private activityLabel: string | null = null
  private activityDetail = ''
  private activityStartedAt = 0
  private frame = 0
  private timer: ReturnType<typeof setInterval> | null = null
  private inbox: DockInboxItem[] = []
  private footerText = ''

  // terminal bookkeeping
  private dockHeight = 0
  private cursorRow = 0
  private cursorCol = 0
  private rowWidths: number[] = []
  private resizeTimer: ReturnType<typeof setTimeout> | null = null

  // lifecycle
  private started = false
  private active = false // keypress listener attached + dock visible
  private closed = false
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

  /** Erase the dock and give the terminal back (raw mode + keypress listener) so a picker can run. */
  suspend(): void {
    if (!this.active) return
    this.detach()
    this.stopTimer()
    this.write(this.eraseSeq())
  }

  resume(): void {
    if (!this.started || this.closed || this.active) return
    this.attach()
  }

  /** Commit any partial stream line, erase the dock, stop timers, restore raw mode & listeners. */
  close(): void {
    if (this.closed) return
    this.closed = true
    const wasActive = this.active
    this.stopTimer()
    this.detach()
    let seq = wasActive ? this.eraseSeq() : ''
    if (this.partialLine) {
      seq += `${this.partialLine}\n`
      this.partialLine = ''
    }
    if (seq) this.write(seq)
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
    this.active = true
    if (this.activityLabel !== null) this.startTimer()
    this.redraw()
  }

  private detach(): void {
    this.stopResizeTimer()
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
    const text = this.partialLine + chunk.replace(/\r\n/g, '\n')
    const cut = text.lastIndexOf('\n')
    if (cut < 0) {
      this.partialLine = text
      this.refresh('')
      return
    }
    this.partialLine = text.slice(cut + 1)
    this.refresh(text.slice(0, cut + 1))
  }

  /** Write complete lines. A pending partial stream line is committed first so lines never glue onto it. */
  writeLines(lines: string[]): void {
    if (!lines.length) return
    let commit = ''
    if (this.partialLine) {
      commit += `${this.partialLine}\n`
      this.partialLine = ''
    }
    commit += lines.map((line) => `${line}\n`).join('')
    this.refresh(commit)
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
    this.write(`${SYNC_START}${this.eraseSeq()}${this.drawSeq()}${SYNC_END}`)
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

  /** Commit `scrollback` (complete lines) above the dock and redraw the dock, in one terminal write. */
  private refresh(scrollback: string): void {
    if (!this.active) {
      // Not showing a dock (not started / suspended / closed): behave like plain stdout.
      this.write(scrollback)
      return
    }
    this.write(`${SYNC_START}${this.eraseSeq()}${scrollback}${this.drawSeq()}${SYNC_END}`)
  }

  /**
   * Erase the previously drawn dock, accounting for terminal reflow when the viewport narrowed since
   * the last draw (a logical row of width `w` wraps to `ceil(w / cols)` visual rows in xterm.js).
   */
  private eraseSeq(): string {
    if (this.dockHeight <= 0) return ''
    const cols = this.columns()
    let visualUp = 0
    for (let i = 0; i < this.cursorRow; i++) {
      const w = this.rowWidths[i] ?? 0
      visualUp += w > 0 ? Math.ceil(w / cols) : 1
    }
    if (this.cursorCol >= cols) {
      const composerWidth = this.rowWidths[this.cursorRow] ?? this.cursorCol
      const colIndex = this.cursorCol >= composerWidth ? this.cursorCol - 1 : this.cursorCol
      visualUp += Math.floor(colIndex / cols)
    }
    const up = visualUp > 0 ? `\x1b[${visualUp}A` : ''
    this.dockHeight = 0
    this.cursorRow = 0
    this.cursorCol = 0
    this.rowWidths = []
    return `${up}\r\x1b[J`
  }

  private drawSeq(): string {
    this.stopResizeTimer()
    const cols = this.columns()
    const { rows, composerRow, cursorCol } = this.layout(cols)
    const body = rows.join('\n')
    const up = rows.length - 1 - composerRow
    this.dockHeight = rows.length
    this.cursorRow = composerRow
    this.cursorCol = cursorCol
    this.rowWidths = rows.map((row) => displayWidth(stripAnsi(row)))
    return `${body}${up > 0 ? `\x1b[${up}A` : ''}\r${cursorCol > 0 ? `\x1b[${cursorCol}C` : ''}`
  }

  private layout(cols: number): { rows: string[]; composerRow: number; cursorCol: number } {
    const pal = this.pal
    const rows: string[] = []

    if (this.partialLine) {
      const display = this.partialLine.replace(/\r/g, '').replace(/\t/g, '  ')
      let wrapped = wrapRows(display, cols)
      const termRows = (this.stdout as { rows?: number }).rows
      const cap = termRows && termRows > 0 ? Math.max(1, Math.min(MAX_PARTIAL_ROWS, termRows - 8)) : MAX_PARTIAL_ROWS
      if (wrapped.length > cap) wrapped = wrapped.slice(wrapped.length - cap)
      rows.push(...wrapped)
    }

    if (this.activityLabel !== null) rows.push(this.activityRow(cols))

    if (this.inbox.length > 0) rows.push(this.inboxRow(cols))

    const rule = pal.dim('─'.repeat(cols))
    rows.push(rule)
    const composerRow = rows.length
    const composer = this.composerRow(cols)
    rows.push(composer.text)
    rows.push(rule)
    rows.push(pal.dim(clipWidth(`  ${this.footerText}`, Math.max(1, cols - 1))))
    return { rows, composerRow, cursorCol: composer.cursorCol }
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
        this.cursor = this.chars.length
        break
      case 'up':
        this.historyMove(-1)
        break
      case 'down':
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
      }
    }
    if (changed) this.redraw()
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
