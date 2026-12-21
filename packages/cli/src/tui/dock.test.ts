// @vitest-environment node
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { palette } from '../io.ts'
import { displayWidth, stripAnsi } from './card.ts'
import { TerminalDock, type TerminalDockOptions } from './dock.ts'

const pal = palette({ stdoutIsTTY: false, env: {} })

/**
 * Minimal fixed-viewport VT emulator: `rows x cols` grid, CSI H/f/A/B/C/D/J/K, DEC private modes
 * (?1049 alt screen, ?25 cursor, ?1000/?1006 mouse, ?2026 sync), wide chars, auto-wrap (counted) and
 * line-feed scrolling. Alt-screen content is never reflowed on resize (like xterm.js), only truncated.
 */
class Screen {
  rows: number
  cols: number
  grid: string[][]
  mainGrid: string[][] | null = null
  mainCursor = { row: 0, col: 0 }
  row = 0
  col = 0
  alt = false
  cursorVisible = true
  mouse = { x1000: false, x1006: false }
  syncDepth = 0
  syncBalanced = true
  autoWraps = 0
  constructor(cols: number, rows: number) {
    this.cols = cols
    this.rows = rows
    this.grid = this.blank()
  }

  private blank(): string[][] {
    return Array.from({ length: this.rows }, () => [] as string[])
  }

  resize(cols: number, rows: number) {
    this.cols = cols
    this.rows = rows
    const next = this.blank()
    for (let r = 0; r < Math.min(rows, this.grid.length); r++) next[r] = this.grid[r]!.slice(0, cols)
    this.grid = next
    this.row = Math.min(this.row, rows - 1)
    this.col = Math.min(this.col, cols - 1)
  }

  private scrollUp() {
    this.grid.shift()
    this.grid.push([])
  }

  private lineFeed() {
    if (this.row >= this.rows - 1) this.scrollUp()
    else this.row++
  }

  private put(ch: string) {
    const w = displayWidth(ch)
    if (this.col + w > this.cols) {
      this.autoWraps++
      this.col = 0
      this.lineFeed()
    }
    const line = this.grid[this.row]!
    while (line.length < this.col) line.push(' ')
    line[this.col] = ch
    if (w === 2) line[this.col + 1] = ''
    this.col += w
  }

  private mode(params: string, on: boolean) {
    for (const p of params.replace('?', '').split(';')) {
      if (p === '1049') {
        if (on && !this.alt) {
          this.mainGrid = this.grid
          this.mainCursor = { row: this.row, col: this.col }
          this.grid = this.blank()
          this.row = 0
          this.col = 0
          this.alt = true
        } else if (!on && this.alt) {
          this.grid = this.mainGrid ?? this.blank()
          this.row = this.mainCursor.row
          this.col = this.mainCursor.col
          this.alt = false
        }
      } else if (p === '25') this.cursorVisible = on
      else if (p === '1000') this.mouse.x1000 = on
      else if (p === '1006') this.mouse.x1006 = on
      else if (p === '2026') {
        this.syncDepth += on ? 1 : -1
        if (this.syncDepth < 0 || this.syncDepth > 1) this.syncBalanced = false
      }
    }
  }

  write(data: string) {
    for (let i = 0; i < data.length; ) {
      const ch = data[i]!
      if (ch === '\x1b' && data[i + 1] === '[') {
        const m = /^\x1b\[([0-9;?]*)([A-Za-z])/.exec(data.slice(i))!
        const nums = m[1]!.replace('?', '').split(';').map((s) => Number(s) || 0)
        const n = nums[0] || 1
        const fin = m[2]
        if (fin === 'H' || fin === 'f') {
          this.row = Math.min(this.rows - 1, Math.max(0, (nums[0] || 1) - 1))
          this.col = Math.min(this.cols - 1, Math.max(0, (nums[1] || 1) - 1))
        } else if (fin === 'A') this.row = Math.max(0, this.row - n)
        else if (fin === 'B') this.row = Math.min(this.rows - 1, this.row + n)
        else if (fin === 'C') this.col = Math.min(this.cols - 1, this.col + n)
        else if (fin === 'D') this.col = Math.max(0, this.col - n)
        else if (fin === 'J') {
          const mode = nums[0] ?? 0
          if (mode === 2 || mode === 3) this.grid = this.blank()
          else if (mode === 0) {
            this.grid[this.row] = this.grid[this.row]!.slice(0, this.col)
            for (let r = this.row + 1; r < this.rows; r++) this.grid[r] = []
          }
        } else if (fin === 'K') {
          const mode = nums[0] ?? 0
          this.grid[this.row] = mode === 2 ? [] : this.grid[this.row]!.slice(0, this.col)
        } else if (fin === 'h') this.mode(m[1]!, true)
        else if (fin === 'l') this.mode(m[1]!, false)
        i += m[0].length
        continue
      }
      i++
      if (ch === '\n') {
        this.col = 0
        this.lineFeed()
      } else if (ch === '\r') this.col = 0
      else {
        const full = String.fromCodePoint(data.codePointAt(i - 1)!)
        if (full.length === 2) i++
        this.put(full)
      }
    }
  }

  /** Every screen row as plain text (trailing blanks trimmed); length is always `rows`. */
  text(): string[] {
    return this.grid.map((l) => l.join('').replace(/\s+$/, ''))
  }
}

function setup(over: Partial<TerminalDockOptions> = {}, cols = 40, rows = 12) {
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    rawCalls: [] as boolean[],
    setRawMode(mode: boolean) {
      this.isRaw = mode
      this.rawCalls.push(mode)
      return this
    },
  })
  const screen = new Screen(cols, rows)
  let raw = ''
  const stdout = Object.assign(new PassThrough(), {
    columns: cols,
    rows,
    write: ((chunk: string) => {
      raw += chunk
      screen.write(chunk)
      return true
    }) as unknown as PassThrough['write'],
  })
  const calls = { submit: [] as string[], esc: 0, sigint: [] as string[], eof: 0, expand: 0 }
  const dock = new TerminalDock({
    stdin,
    stdout,
    pal,
    onSubmit: (l) => calls.submit.push(l),
    onEscape: () => calls.esc++,
    onSigint: (l) => calls.sigint.push(l),
    onEof: () => calls.eof++,
    onExpand: () => calls.expand++,
    ...over,
  })
  const type = (s: string) => stdin.write(s)
  /** Resize both the fake terminal and the values the dock reads, then fire the `resize` event. */
  const resizeTo = (nextCols: number, nextRows = stdout.rows) => {
    stdout.columns = nextCols
    stdout.rows = nextRows
    screen.resize(nextCols, nextRows)
    stdout.emit('resize')
  }
  return { dock, stdin, stdout, screen, calls, type, resizeTo, raw: () => raw, clearRaw: () => (raw = '') }
}

const KEY = {
  left: '\x1b[D',
  right: '\x1b[C',
  up: '\x1b[A',
  down: '\x1b[B',
  home: '\x1b[H',
  end: '\x1b[F',
  del: '\x1b[3~',
  backspace: '\x7f',
  enter: '\r',
  tab: '\t',
  esc: '\x1b',
  pageUp: '\x1b[5~',
  pageDown: '\x1b[6~',
  shiftUp: '\x1b[1;2A',
  shiftDown: '\x1b[1;2B',
  wheelUp: '\x1b[<64;10;5M',
  wheelDown: '\x1b[<65;10;5M',
  click: '\x1b[<0;10;5M',
  release: '\x1b[<0;10;5m',
  ctrl: (c: string) => String.fromCharCode(c.charCodeAt(0) - 96),
}

/** Every screen row as plain text. */
function plain(screen: Screen) {
  return screen.text()
}

/** The composer row = wherever the cursor is parked. */
function cur(t: { screen: Screen }) {
  return plain(t.screen)[t.screen.row]!
}

const isRule = (l: string) => /^─+$/.test(l)
const numbered = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `L${from + i}`)

const tick = () => new Promise((r) => setImmediate(r))

let docks: TerminalDock[] = []
afterEach(() => {
  for (const d of docks) d.close()
  docks = []
  vi.useRealTimers()
})
function make(over: Partial<TerminalDockOptions> = {}, cols = 40, rows = 12) {
  const s = setup(over, cols, rows)
  docks.push(s.dock)
  return s
}

describe('TerminalDock layout', () => {
  it('enters the alt screen and paints rule / composer / rule / footer pinned to the bottom rows', () => {
    const t = make()
    t.dock.setFooter('model · main')
    t.dock.start()
    const rule = '─'.repeat(40)
    expect(t.screen.alt).toBe(true)
    expect(t.screen.mouse).toEqual({ x1000: true, x1006: true })
    expect(plain(t.screen).slice(-4)).toEqual([rule, '❯', rule, '  model · main'])
    expect(plain(t.screen).slice(0, 8).every((l) => l === '')).toBe(true)
    expect(t.screen.row).toBe(9)
    expect(t.screen.col).toBe(2)
    expect(t.screen.cursorVisible).toBe(true)
  })

  it('paints every frame inside synchronized output, hides the cursor and never uses relative cursor-up', () => {
    const t = make()
    t.dock.start()
    t.type('abc')
    t.dock.writeOutput('hello\n')
    expect(t.screen.syncBalanced).toBe(true)
    expect(t.screen.syncDepth).toBe(0)
    const raw = t.raw()
    expect(raw).toContain('\x1b[?2026h\x1b[?25l\x1b[1;1H\x1b[2K')
    expect(raw).toContain('\x1b[12;1H\x1b[2K')
    expect(raw).not.toMatch(/\x1b\[\d*A/)
    expect(raw).not.toContain('\x1b[J')
  })

  it('pins the composer to rows-4..rows-1 even with a single transcript line', () => {
    const t = make({}, 40, 20)
    t.dock.start()
    t.dock.writeOutput('only line\n')
    const lines = plain(t.screen)
    expect(lines).toHaveLength(20)
    expect(lines[0]).toBe('only line')
    expect(lines.slice(1, 16).every((l) => l === '')).toBe(true)
    expect(isRule(lines[16]!)).toBe(true)
    expect(lines[17]).toBe('❯')
    expect(isRule(lines[18]!)).toBe(true)
    expect(t.screen.row).toBe(17)
  })

  it('streams partial chunks (top-aligned) and commits full lines', () => {
    const t = make()
    t.dock.start()
    t.dock.writeOutput('hello wor')
    expect(plain(t.screen).slice(0, 2)).toEqual(['hello wor', ''])
    t.dock.writeOutput('ld\nsecond li')
    t.dock.writeOutput('ne\nthird')
    expect(plain(t.screen).slice(0, 4)).toEqual(['hello world', 'second line', 'third', ''])
    expect(isRule(plain(t.screen)[8]!)).toBe(true)
  })

  it('never loses or corrupts typed input while output streams', () => {
    const t = make()
    t.dock.start()
    t.type('ab')
    t.dock.writeOutput('line1\npart')
    t.type('c')
    t.dock.writeOutput('ial\nmore')
    expect(t.dock.getLine()).toBe('abc')
    const lines = plain(t.screen)
    expect(lines.slice(0, 3)).toEqual(['line1', 'partial', 'more'])
    expect(lines[9]).toBe('❯ abc')
    expect(t.screen.row).toBe(9)
    expect(t.screen.col).toBe(5)
  })

  it('wraps long transcript lines to the width and never auto-wraps a painted row', () => {
    const t = make({}, 20)
    t.dock.start()
    t.dock.writeOutput('x'.repeat(45))
    expect(plain(t.screen).slice(0, 4)).toEqual(['x'.repeat(20), 'x'.repeat(20), 'x'.repeat(5), ''])
    t.dock.writeOutput('\n')
    t.dock.writeOutput('日本語'.repeat(10) + '\n')
    expect(t.screen.autoWraps).toBe(0)
    for (const l of plain(t.screen)) expect(displayWidth(l)).toBeLessThanOrEqual(20)
  })

  it('exposes `output` that writes into the transcript', () => {
    const t = make()
    t.dock.start()
    t.dock.output.write('via output\n')
    expect(plain(t.screen)[0]).toBe('via output')
  })

  it('writeLines commits a pending partial line first', () => {
    const t = make()
    t.dock.start()
    t.dock.writeOutput('streaming')
    t.dock.writeLines(['A', 'B'])
    expect(plain(t.screen).slice(0, 4)).toEqual(['streaming', 'A', 'B', ''])
  })

  it('strips cursor-moving escape sequences from output but keeps colours', () => {
    const t = make()
    t.dock.start()
    t.dock.writeOutput('a\x1b[2Jb\x1b[1;1Hc\x1b[31mred\x1b[0m\n')
    expect(plain(t.screen)[0]).toBe('abcred')
    expect(t.screen.alt).toBe(true)
    expect(isRule(plain(t.screen)[8]!)).toBe(true)
  })

  it('renders activity spinner with elapsed time and animates', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const t = make({}, 80)
    t.dock.start()
    t.dock.setActivity('Running bash', 'ls -la')
    expect(plain(t.screen)[7]).toBe('⠋ Running bash… (0.0s · Esc interrupt) ls -la')
    vi.advanceTimersByTime(1920)
    const row = plain(t.screen)[7]!
    expect(row).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Running bash… \(1\.9s · Esc interrupt\) ls -la$/)
    expect(row.startsWith('⠋')).toBe(false)
    expect(isRule(plain(t.screen)[8]!)).toBe(true)
    expect(t.screen.row).toBe(9)
    t.dock.setActivity(null)
    expect(plain(t.screen)[7]).toBe('')
    expect(isRule(plain(t.screen)[8]!)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('renders the inbox bar (clipped to width) and removes it when empty', () => {
    const t = make({}, 80)
    t.dock.start()
    t.dock.setInbox([{ id: '1', kind: 'inject', text: '先查单测' }])
    expect(plain(t.screen)[7]).toBe('↳ Queued (1): "先查单测"  · Enter to interrupt & send · /drop to clear')
    t.dock.setInbox([
      { id: '1', kind: 'wake', text: 'a' },
      { id: '2', kind: 'inject', text: 'b' },
      { id: '3', kind: 'inject', text: 'c' },
    ])
    expect(plain(t.screen)[7]).toContain('↳ Queued (3): "a" "b" +1')
    t.dock.setInbox([])
    expect(plain(t.screen)[7]).toBe('')

    const narrow = make({}, 30)
    narrow.dock.start()
    narrow.dock.setInbox([{ id: '1', kind: 'inject', text: '很长很长很长很长很长很长很长很长很长很长很长很长' }])
    const row = plain(narrow.screen)[7]!
    expect(displayWidth(row)).toBeLessThanOrEqual(30)
    expect(row.endsWith('…')).toBe(true)
    expect(narrow.screen.autoWraps).toBe(0)
  })

  it('clips the footer to the terminal width', () => {
    const t = make({}, 20)
    t.dock.setFooter('f'.repeat(50))
    t.dock.start()
    const footer = plain(t.screen)[11]!
    expect(displayWidth(footer)).toBeLessThanOrEqual(20)
    expect(footer.endsWith('…')).toBe(true)
  })

  it('drops optional rows on tiny screens so the composer always fits', () => {
    const t = make({}, 30, 6)
    t.dock.start()
    t.dock.setActivity('Thinking')
    t.dock.setInbox([{ id: '1', kind: 'wake', text: 'x' }])
    t.dock.writeOutput('a\nb\nc\n')
    expect(plain(t.screen)).toHaveLength(6)
    expect(plain(t.screen).filter(isRule)).toHaveLength(2)
    expect(plain(t.screen).filter((l) => l.startsWith('❯'))).toHaveLength(1)
  })

  it('parks the cursor on the composer with activity + inbox + partial all present', () => {
    const t = make()
    t.dock.start()
    t.dock.setActivity('Thinking')
    t.dock.setInbox([{ id: '1', kind: 'wake', text: 'x' }])
    t.dock.writeOutput('partial')
    t.type('hi')
    const lines = plain(t.screen)
    expect(lines[0]).toBe('partial')
    expect(lines[6]).toMatch(/Thinking/)
    expect(lines[7]).toMatch(/Queued/)
    expect(lines[9]).toBe('❯ hi')
    expect(t.screen.row).toBe(9)
    expect(t.screen.col).toBe(4)
  })

  it('honours custom prompt, getColumns and getRows', () => {
    const t = make({ prompt: '> ', getColumns: () => 12, getRows: () => 9 }, 12, 9)
    t.dock.start()
    expect(plain(t.screen)[5]).toBe('─'.repeat(12))
    t.type('a')
    expect(plain(t.screen)[6]).toBe('> a')
    expect(plain(t.screen)).toHaveLength(9)
    expect(t.screen.col).toBe(3)
  })
})

describe('TerminalDock line editor', () => {
  it('types text, supports backspace/delete/left/right/home/end', () => {
    const t = make()
    t.dock.start()
    t.type('hello')
    expect(t.dock.getLine()).toBe('hello')
    t.type(KEY.backspace)
    expect(t.dock.getLine()).toBe('hell')
    t.type(KEY.left + KEY.left)
    t.type('X')
    expect(t.dock.getLine()).toBe('heXll')
    expect(t.screen.col).toBe(2 + 3)
    t.type(KEY.del)
    expect(t.dock.getLine()).toBe('heXl')
    t.type(KEY.home)
    expect(t.screen.col).toBe(2)
    t.type(KEY.right)
    expect(t.screen.col).toBe(3)
    t.type(KEY.end)
    expect(t.screen.col).toBe(2 + 4)
    t.type(KEY.ctrl('a'))
    expect(t.screen.col).toBe(2)
    t.type(KEY.ctrl('e'))
    expect(t.screen.col).toBe(6)
  })

  it('counts CJK as two columns for cursor math', () => {
    const t = make()
    t.dock.start()
    t.type('你好a')
    expect(t.dock.getLine()).toBe('你好a')
    expect(cur(t)).toBe('❯ 你好a')
    expect(t.screen.col).toBe(2 + 5)
    t.type(KEY.left + KEY.left)
    expect(t.screen.col).toBe(2 + 2)
    t.type(KEY.backspace)
    expect(t.dock.getLine()).toBe('好a')
    expect(t.screen.col).toBe(2)
  })

  it('Ctrl+U / Ctrl+K / Ctrl+W edit around the cursor', () => {
    const t = make()
    t.dock.start()
    t.type('foo bar baz')
    t.type(KEY.ctrl('w'))
    expect(t.dock.getLine()).toBe('foo bar ')
    t.type(KEY.left + KEY.left + KEY.left)
    t.type(KEY.ctrl('k'))
    expect(t.dock.getLine()).toBe('foo b')
    t.type(KEY.ctrl('u'))
    expect(t.dock.getLine()).toBe('')
    expect(t.screen.col).toBe(2)
  })

  it('keeps the composer on one row by scrolling horizontally around the cursor', () => {
    const t = make({}, 20)
    t.dock.start()
    t.type('0123456789'.repeat(4))
    const row = cur(t)
    expect(displayWidth(row)).toBeLessThanOrEqual(18)
    expect(row.endsWith('789')).toBe(true)
    expect(t.screen.row).toBe(9)
    t.type(KEY.home)
    expect(cur(t).startsWith('❯ 0123')).toBe(true)
    expect(t.screen.col).toBe(2)
    // CJK window
    t.type(KEY.ctrl('u') + KEY.ctrl('k'))
    t.type('你好世界'.repeat(6))
    expect(displayWidth(cur(t))).toBeLessThanOrEqual(19)
    expect(t.screen.row).toBe(9)
    expect(t.screen.col).toBeLessThan(20)
    expect(plain(t.screen).filter(isRule)).toHaveLength(2)
    expect(t.screen.autoWraps).toBe(0)
  })

  it('replaces newlines in pasted multi-char chunks with spaces', () => {
    const t = make()
    t.dock.start()
    t.stdin.emit('keypress', 'a\nb\r\nc', { sequence: 'a\nb\r\nc' })
    expect(t.dock.getLine()).toBe('a b c')
  })

  it('submits on Enter, records history, clears and redraws the composer', () => {
    const t = make()
    t.dock.start()
    t.type('first')
    t.type(KEY.enter)
    expect(t.calls.submit).toEqual(['first'])
    expect(t.dock.getLine()).toBe('')
    expect(plain(t.screen)[9]).toBe('❯')
    t.type('second' + KEY.enter)
    expect(t.calls.submit).toEqual(['first', 'second'])
  })

  it('navigates history with Up/Down and restores the draft', () => {
    const t = make()
    t.dock.start()
    t.type('one' + KEY.enter + 'two' + KEY.enter)
    t.type('dra')
    t.type(KEY.up)
    expect(t.dock.getLine()).toBe('two')
    t.type(KEY.up)
    expect(t.dock.getLine()).toBe('one')
    t.type(KEY.up)
    expect(t.dock.getLine()).toBe('one')
    t.type(KEY.down)
    expect(t.dock.getLine()).toBe('two')
    t.type(KEY.down)
    expect(t.dock.getLine()).toBe('dra')
    expect(t.screen.col).toBe(5)
  })

  it('does not record blank lines in history', () => {
    const t = make()
    t.dock.start()
    t.type('   ' + KEY.enter)
    t.type(KEY.up)
    expect(t.dock.getLine()).toBe('')
  })

  it('Tab fills a single completion', () => {
    const t = make({ completer: (line) => [line.startsWith('/he') ? ['/help'] : [], line] })
    t.dock.start()
    t.type('/he' + KEY.tab)
    expect(t.dock.getLine()).toBe('/help')
    expect(t.screen.col).toBe(2 + 5)
  })

  it('Tab lists multiple completions in the transcript and extends the common prefix', () => {
    const t = make({ completer: (line) => [['/session', '/sessions', '/status'].filter((c) => c.startsWith(line)), line] })
    t.dock.start()
    t.type('/se' + KEY.tab)
    expect(t.dock.getLine()).toBe('/session')
    expect(plain(t.screen)[0]).toBe('/session  /sessions')
    expect(cur(t)).toBe('❯ /session')
    t.type(KEY.ctrl('u') + '/s' + KEY.tab)
    expect(t.dock.getLine()).toBe('/s')
    expect(plain(t.screen).some((l) => l === '/session  /sessions  /status')).toBe(true)
  })

  it('setLine / clearLine / getLine drive the buffer', () => {
    const t = make()
    t.dock.start()
    t.dock.setLine('abc\ndef')
    expect(t.dock.getLine()).toBe('abc def')
    expect(t.screen.col).toBe(2 + 7)
    t.dock.clearLine()
    expect(t.dock.getLine()).toBe('')
    expect(t.screen.col).toBe(2)
  })
})

describe('TerminalDock callbacks', () => {
  it('Esc / Ctrl+O / Ctrl+C / Ctrl+D invoke their callbacks', async () => {
    const t = make()
    t.dock.start()
    t.type('draft')
    t.stdin.emit('keypress', undefined, { name: 'escape', sequence: '\x1b' })
    expect(t.calls.esc).toBe(1)
    t.type(KEY.ctrl('o'))
    expect(t.calls.expand).toBe(1)
    t.type(KEY.ctrl('c'))
    expect(t.calls.sigint).toEqual(['draft'])
    t.type(KEY.ctrl('d'))
    expect(t.calls.eof).toBe(0) // non-empty: deletes instead
    t.dock.clearLine()
    t.type(KEY.ctrl('d'))
    expect(t.calls.eof).toBe(1)
    expect(t.dock.getLine()).toBe('')
    await tick()
  })

  it('Ctrl+D with a non-empty buffer deletes the char under the cursor', () => {
    const t = make()
    t.dock.start()
    t.type('abc' + KEY.left + KEY.left)
    t.type(KEY.ctrl('d'))
    expect(t.dock.getLine()).toBe('ac')
  })

  it('ignores Ctrl/meta keys without handlers instead of inserting text', () => {
    const t = make()
    t.dock.start()
    t.stdin.emit('keypress', 'x', { name: 'x', ctrl: true, sequence: 'x' })
    t.stdin.emit('keypress', 'x', { name: 'x', meta: true, sequence: '\x1bx' })
    expect(t.dock.getLine()).toBe('')
  })
})

describe('TerminalDock scrolling', () => {
  // cols 30 x rows 12 → dock = 4 rows, viewport = 8 rows
  function scrolled() {
    const t = make({}, 30, 12)
    t.dock.start()
    t.dock.writeLines(numbered(40))
    return t
  }
  const top = (t: { screen: Screen }) => plain(t.screen).slice(0, 8)
  const footer = (t: { screen: Screen }) => plain(t.screen)[11]!

  it('follows the bottom of the transcript by default', () => {
    const t = scrolled()
    expect(top(t)).toEqual(numbered(8, 33))
    expect(footer(t)).not.toContain('End to bottom')
  })

  it('PageUp / PageDown scroll by 70% of the viewport and show a scroll hint', () => {
    const t = scrolled()
    t.type(KEY.pageUp)
    expect(top(t)).toEqual(numbered(8, 28)) // 8 rows * 0.7 = 5 lines
    expect(footer(t)).toContain('↑5 (End to bottom)')
    t.type(KEY.pageUp)
    expect(top(t)[0]).toBe('L23')
    t.type(KEY.pageDown + KEY.pageDown)
    expect(top(t)).toEqual(numbered(8, 33))
    expect(footer(t)).not.toContain('↑')
    t.type(KEY.pageDown)
    expect(top(t)).toEqual(numbered(8, 33)) // clamped at the bottom
  })

  it('Shift+Up / Shift+Down scroll line by line without touching history', () => {
    const t = scrolled()
    t.type('one' + KEY.enter)
    t.type('abc')
    t.type(KEY.shiftUp)
    expect(top(t)[0]).toBe('L32')
    t.type(KEY.shiftUp)
    expect(top(t)[0]).toBe('L31')
    t.type(KEY.shiftDown)
    expect(top(t)[0]).toBe('L32')
    expect(t.dock.getLine()).toBe('abc')
  })

  it('SGR mouse wheel scrolls 3 lines and never leaks characters into the input', () => {
    const t = scrolled()
    t.type('hi')
    t.type(KEY.wheelUp)
    expect(top(t)[0]).toBe('L30')
    t.type(KEY.wheelUp)
    expect(top(t)[0]).toBe('L27')
    t.type(KEY.wheelDown)
    expect(top(t)[0]).toBe('L30')
    t.type(KEY.click + KEY.release + '\x1b[<35;11;6M' + '\x1b[<2;10;5M' + '\x1b[<2;10;5m')
    expect(top(t)[0]).toBe('L30')
    expect(t.dock.getLine()).toBe('hi')
    expect(cur(t)).toBe('❯ hi')
  })

  it('handles SGR mouse reports split across stdin chunks and delivered as a single keypress', () => {
    const t = scrolled()
    t.type('\x1b[<6')
    t.type('4;10;')
    t.type('5M')
    expect(top(t)[0]).toBe('L30')
    t.stdin.emit('keypress', undefined, { sequence: '\x1b[<65;3;4M' })
    expect(top(t)[0]).toBe('L33')
    t.stdin.emit('keypress', undefined, { sequence: '\x1b[<0;3;4M' })
    expect(t.dock.getLine()).toBe('')
    // a malformed report must not wedge the editor
    t.type('\x1b[<x')
    t.type('ok')
    expect(t.dock.getLine()).toContain('ok')
  })

  it('wheel with modifier bits still scrolls; motion and release are ignored', () => {
    const t = scrolled()
    t.type('\x1b[<68;1;1M') // shift + wheel up
    expect(top(t)[0]).toBe('L30')
    t.type('\x1b[<64;1;1m')
    expect(top(t)[0]).toBe('L30')
    expect(t.dock.getLine()).toBe('')
  })

  it('clamps at the top of the history and End jumps back to the bottom', () => {
    const t = scrolled()
    for (let i = 0; i < 30; i++) t.type(KEY.pageUp)
    expect(top(t)).toEqual(numbered(8, 1))
    expect(footer(t)).toContain('↑32')
    t.type(KEY.pageDown)
    expect(top(t)[0]).toBe('L6')
    t.type('xyz')
    t.type(KEY.pageUp)
    t.type(KEY.end)
    expect(top(t)).toEqual(numbered(8, 33))
    expect(t.screen.col).toBe(2 + 3)
    t.type(KEY.end)
    expect(t.screen.col).toBe(2 + 3)
  })

  it('keeps the reading position stable while scrolled up and follows when at the bottom', () => {
    const t = scrolled()
    t.type(KEY.pageUp)
    expect(top(t)[0]).toBe('L28')
    t.dock.writeLines(['N1', 'N2'])
    expect(top(t)[0]).toBe('L28')
    expect(footer(t)).toContain('↑7')
    t.type(KEY.end)
    expect(top(t)).toEqual(['L35', 'L36', 'L37', 'L38', 'L39', 'L40', 'N1', 'N2'])
    t.dock.writeLines(['N3'])
    expect(top(t)[7]).toBe('N3')
  })

  it('typing a character or submitting returns to the bottom', () => {
    const t = scrolled()
    t.type(KEY.pageUp)
    t.type('a')
    expect(top(t)).toEqual(numbered(8, 33))
    t.type(KEY.pageUp)
    t.type(KEY.enter)
    expect(top(t)).toEqual(numbered(8, 33))
  })

  it('re-wraps history to the new width and caps the transcript at 5000 lines', () => {
    const t = make({ getRows: () => 1000 }, 30, 1000)
    t.dock.start()
    t.dock.writeLines(numbered(6000))
    expect(plain(t.screen)[995]).toBe('L6000')
    for (let i = 0; i < 10; i++) t.type(KEY.pageUp)
    expect(plain(t.screen)[0]).toBe('L1001')
  })

  it('re-wraps wrapped history when the terminal narrows and widens', () => {
    const t = make({ resizeDebounceMs: 0 }, 40, 12)
    t.dock.start()
    t.dock.writeOutput('abcdefghij'.repeat(4) + '\n')
    expect(plain(t.screen)[0]).toBe('abcdefghij'.repeat(4))
    t.resizeTo(20)
    expect(plain(t.screen).slice(0, 3)).toEqual(['abcdefghij'.repeat(2), 'abcdefghij'.repeat(2), ''])
    t.resizeTo(40)
    expect(plain(t.screen).slice(0, 2)).toEqual(['abcdefghij'.repeat(4), ''])
  })
})

describe('TerminalDock clearScreen', () => {
  it('clears the transcript and partial line, keeps the dock pinned and the input intact', () => {
    const t = make()
    t.dock.start()
    t.dock.writeLines(numbered(30))
    t.dock.writeOutput('partial')
    t.type('keep')
    t.type(KEY.pageUp)
    t.dock.clearScreen()
    const lines = plain(t.screen)
    expect(lines.slice(0, 8).every((l) => l === '')).toBe(true)
    expect(lines.filter(isRule)).toHaveLength(2)
    expect(lines[9]).toBe('❯ keep')
    expect(lines[11]).not.toContain('↑')
    t.dock.writeOutput('fresh\n')
    expect(plain(t.screen)[0]).toBe('fresh')
    expect(plain(t.screen).filter((l) => l.startsWith('L'))).toEqual([])
  })

  it('is safe before start()', () => {
    const t = make()
    expect(() => t.dock.clearScreen()).not.toThrow()
    expect(t.raw()).toBe('')
  })
})

describe('TerminalDock lifecycle', () => {
  it('enables raw mode on start and restores the prior mode on close', () => {
    const t = make()
    t.dock.start()
    expect(t.stdin.isRaw).toBe(true)
    expect(t.stdin.listenerCount('keypress')).toBe(1)
    expect(t.stdout.listenerCount('resize')).toBe(1)
    t.dock.close()
    expect(t.stdin.isRaw).toBe(false)
    expect(t.stdin.listenerCount('keypress')).toBe(0)
    expect(t.stdout.listenerCount('resize')).toBe(0)
  })

  it('restores raw=true when stdin was already raw', () => {
    const t = make()
    t.stdin.isRaw = true
    t.dock.start()
    t.dock.close()
    expect(t.stdin.isRaw).toBe(true)
  })

  it('start enables SGR mouse tracking inside the alt screen', () => {
    const t = make()
    t.dock.start()
    expect(t.raw().startsWith('\x1b[?1049h\x1b[?1000h\x1b[?1006h')).toBe(true)
  })

  it('suspend clears the viewport and detaches; resume repaints the whole viewport with the buffer intact', () => {
    const t = make()
    t.dock.start()
    t.dock.writeOutput('out\n')
    t.type('keep')
    t.clearRaw()
    t.dock.suspend()
    expect(t.raw()).toBe('\x1b[?1006l\x1b[?1000l\x1b[2J\x1b[H\x1b[?25h')
    expect(plain(t.screen).every((l) => l === '')).toBe(true)
    expect(t.screen.alt).toBe(true)
    expect(t.screen.mouse).toEqual({ x1000: false, x1006: false })
    expect(t.screen.cursorVisible).toBe(true)
    expect(t.stdin.isRaw).toBe(false)
    expect(t.stdin.listenerCount('keypress')).toBe(0)
    expect(t.stdout.listenerCount('resize')).toBe(0)
    t.clearRaw()
    t.type('zzz') // ignored while suspended
    t.clearRaw()
    t.dock.writeOutput('while suspended\n')
    expect(t.raw()).toBe('') // buffered only: never leak raw bytes onto the picker's viewport
    expect(plain(t.screen).every((l) => l === '')).toBe(true)
    t.dock.resume()
    expect(t.stdin.isRaw).toBe(true)
    expect(t.stdin.listenerCount('keypress')).toBe(1)
    expect(t.screen.mouse).toEqual({ x1000: true, x1006: true })
    const lines = plain(t.screen)
    expect(lines.slice(0, 3)).toEqual(['out', 'while suspended', ''])
    expect(lines[9]).toBe('❯ keep')
    expect(lines.filter(isRule)).toHaveLength(2)
    expect(t.dock.getLine()).toBe('keep')
    expect(t.screen.col).toBe(6)
    expect(t.screen.alt).toBe(true)
    expect(t.raw()).not.toMatch(/\x1b\[\?1049h.*\x1b\[\?1049h/s)
  })

  it('buffers streaming chunks while suspended without corrupting picker output on stdout', () => {
    const t = make()
    t.dock.start()
    t.dock.writeOutput('before\n')
    t.dock.suspend()
    // Simulate a fuzzy picker owning stdout while background stream chunks arrive
    t.stdout.write('Select model:\n> gemini-3\n')
    t.clearRaw()
    t.dock.writeOutput('stream-1 ')
    t.dock.writeOutput('stream-2\n')
    expect(t.raw()).toBe('')
    expect(plain(t.screen).slice(0, 2)).toEqual(['Select model:', '> gemini-3'])
    // On resume, dock repaints the full viewport including buffered chunks
    t.dock.resume()
    expect(plain(t.screen).slice(0, 3)).toEqual(['before', 'stream-1 stream-2', ''])
  })

  it('writeOutput during suspend emits zero bytes to stdout and replays buffered lines on resume', () => {
    const t = make()
    t.dock.start()
    t.dock.writeOutput('before\n')
    t.dock.suspend()
    t.clearRaw()

    // Simulate background output arriving while interactiveSelect owns the terminal.
    t.dock.writeOutput('bg-chunk-1 ')
    t.dock.writeOutput('continued\n')
    t.dock.output.write('bg-via-output\n')
    t.dock.writeLines(['bg-line-1', 'bg-line-2'])

    expect(t.raw()).toBe('')
    expect(plain(t.screen).every((l) => l === '')).toBe(true)

    t.dock.resume()
    const lines = plain(t.screen)
    expect(lines.slice(0, 6)).toEqual([
      'before',
      'bg-chunk-1 continued',
      'bg-via-output',
      'bg-line-1',
      'bg-line-2',
      '',
    ])
    expect(lines.filter(isRule)).toHaveLength(2)
  })

  it('suspend / resume are idempotent and pause the spinner timer', () => {
    vi.useFakeTimers()
    const t = make()
    t.dock.start()
    t.dock.setActivity('Working')
    expect(vi.getTimerCount()).toBe(1)
    t.dock.suspend()
    t.dock.suspend()
    expect(vi.getTimerCount()).toBe(0)
    t.dock.resume()
    t.dock.resume()
    expect(vi.getTimerCount()).toBe(1)
    expect(t.stdin.listenerCount('keypress')).toBe(1)
  })

  it('close disables mouse, shows the cursor, leaves the alt screen, stops timers and restores raw mode', () => {
    vi.useFakeTimers()
    const t = make()
    t.screen.write('main screen\n')
    t.dock.start()
    t.dock.setActivity('Working')
    t.dock.writeOutput('done\nunfinished')
    t.type('typed')
    t.clearRaw()
    t.dock.close()
    expect(t.raw()).toBe('\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l')
    expect(t.screen.alt).toBe(false)
    expect(t.screen.cursorVisible).toBe(true)
    expect(t.screen.mouse).toEqual({ x1000: false, x1006: false })
    expect(plain(t.screen)[0]).toBe('main screen') // the main screen is untouched
    expect(vi.getTimerCount()).toBe(0)
    expect(t.stdin.isRaw).toBe(false)
    expect(t.stdin.listenerCount('keypress')).toBe(0)
    expect(t.stdout.listenerCount('resize')).toBe(0)
    t.dock.close() // idempotent
    t.dock.writeOutput('after\n')
    expect(plain(t.screen)[1]).toBe('after')
    expect(t.raw().match(/\x1b\[\?1049l/g)).toHaveLength(1)
  })

  it('close after suspend still leaves the alt screen and restores raw mode', () => {
    const t = make()
    t.dock.start()
    t.dock.suspend()
    t.clearRaw()
    t.dock.close()
    expect(t.raw()).toBe('\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l')
    expect(t.screen.alt).toBe(false)
    expect(t.stdin.isRaw).toBe(false)
    expect(t.stdin.rawCalls.at(-1)).toBe(false)
  })

  it('close on a never-started dock writes nothing', () => {
    const t = make()
    t.dock.close()
    expect(t.raw()).toBe('')
  })

  it('redraws on terminal resize using the new width', () => {
    let cols = 40
    const t = make({ getColumns: () => cols, resizeDebounceMs: 0 })
    t.dock.start()
    cols = 30
    t.resizeTo(30)
    expect(stripAnsi(plain(t.screen)[8]!)).toBe('─'.repeat(30))
  })

  it('ALWAYS leaves exactly 2 rules, 1 prompt and no orphans across rapid width + height resizes', () => {
    let cols = 100
    let rows = 30
    const t = make({ getColumns: () => cols, getRows: () => rows, resizeDebounceMs: 0 }, cols, rows)
    t.dock.start()
    t.dock.setFooter('local · deepseek-flash')
    t.dock.writeOutput('hello\n')
    t.dock.setActivity('Running bash', 'ls')
    t.dock.setInbox([{ id: '1', kind: 'wake', text: 'next' }])
    t.type('draft message while resizing')

    const sizes: Array<[number, number]> = [[100, 30], [70, 16], [45, 28], [30, 16], [95, 30], [40, 28], [85, 20], [35, 16], [60, 30]]
    for (const [c, r] of sizes) {
      cols = c
      rows = r
      t.resizeTo(c, r)
      const lines = plain(t.screen)
      expect(lines).toHaveLength(r)
      expect(lines.filter(isRule)).toHaveLength(2)
      expect(lines.filter((l) => l.startsWith('❯'))).toHaveLength(1)
      expect(lines.filter((l) => l !== '')).toHaveLength(1 + 2 + 2 + 2) // hello + activity/inbox + rules + composer + footer
      expect(lines[0]).toBe('hello')
      expect(lines[r - 4]).toBe('─'.repeat(c))
      expect(lines[r - 2]).toBe('─'.repeat(c))
      expect(lines[r - 3]).toMatch(/^❯ /)
      expect(lines[r - 1]).toMatch(/^ {2}local/)
      expect(t.screen.row).toBe(r - 3)
      expect(t.screen.autoWraps).toBe(0)
    }
    expect(t.screen.syncBalanced).toBe(true)
  })

  it('recovers from an in-flight frame that was drawn at a stale (wider) width', () => {
    let cols = 100
    const t = make({ getColumns: () => cols, resizeDebounceMs: 0 }, cols, 16)
    t.dock.start()
    t.dock.writeOutput('hello\n')
    t.clearRaw()
    t.dock.redraw()
    const stale = t.raw() // a 100-col frame still travelling over the WebSocket
    cols = 30
    t.stdout.columns = 30
    t.screen.resize(30, 16)
    t.screen.write(stale) // arrives AFTER the pane shrank: wraps and scrolls
    expect(t.screen.autoWraps).toBeGreaterThan(0)
    t.stdout.emit('resize')
    const lines = plain(t.screen)
    expect(lines.filter(isRule)).toHaveLength(2)
    expect(lines.filter((l) => l.startsWith('❯'))).toHaveLength(1)
    expect(lines.filter((l) => l !== '')).toHaveLength(1 + 3) // hello + rule + composer + rule (footer text is empty)
    expect(lines[0]).toBe('hello')
  })

  it('debounces rapid resize drags into a single clean full-viewport redraw', () => {
    vi.useFakeTimers()
    let cols = 100
    const t = make({ getColumns: () => cols, resizeDebounceMs: 60 }, cols)
    t.dock.start()
    t.dock.writeOutput('above\n')
    t.clearRaw()

    for (const next of [92, 84, 72, 60, 50]) {
      cols = next
      t.resizeTo(next)
      vi.advanceTimersByTime(10)
    }
    expect(t.raw()).toBe('') // not redrawn mid-drag

    vi.advanceTimersByTime(60)
    const lines = plain(t.screen)
    expect(lines[0]).toBe('above')
    expect(lines.slice(-4)).toEqual(['─'.repeat(50), '❯', '─'.repeat(50), ''])
    expect(lines.filter(isRule)).toHaveLength(2)
  })

  it('does not require setRawMode (non-TTY stdin)', () => {
    const stdin = new PassThrough()
    const out: string[] = []
    const dock = new TerminalDock({ stdin, stdout: { write: (c: string) => out.push(c) }, pal, onSubmit: () => {} })
    expect(() => dock.start()).not.toThrow()
    dock.close()
    expect(stdin.listenerCount('keypress')).toBe(0)
  })

  it('writes straight through before start()', () => {
    const t = make()
    t.dock.writeOutput('plain\n')
    expect(plain(t.screen)[0]).toBe('plain')
    expect(t.screen.alt).toBe(false)
    expect(t.stdin.listenerCount('keypress')).toBe(0)
  })

  it('subscribes to DECSET 2031 / queries theme, swallows DSR 997 & OSC 11 reports, and rethemes existing user bands', () => {
    const themes: Array<'light' | 'dark'> = []
    const t = make({
      onThemeChange: (theme) => {
        themes.push(theme)
        t.dock.rethemeTranscript(theme)
      },
    })
    t.dock.start()
    expect(t.raw()).toContain('\x1b[?2031h\x1b[?996n\x1b]11;?\x1b\\')

    t.dock.writeOutput('\x1b[48;5;236;38;5;252m ❯ hello dark   \x1b[0m\n')
    t.clearRaw()

    // Fragmented DSR 997 light report (how Node readline emits CSI ? 997 ; 2 n)
    t.type('\x1b[?997;2n')
    expect(themes).toEqual(['light'])
    expect(t.dock.getLine()).toBe('')
    expect(t.raw()).toContain('\x1b[48;5;254;38;5;235m ❯ hello dark')
    expect(t.raw()).not.toContain('48;5;236')

    t.clearRaw()
    // Fragmented OSC 11 dark report with ST terminator
    t.type('\x1b]11;rgb:1919/1919/1919\x1b\\')
    expect(themes).toEqual(['light', 'dark'])
    expect(t.dock.getLine()).toBe('')
    expect(t.raw()).toContain('\x1b[48;5;236;38;5;252m ❯ hello dark')

    // Fragmented OSC 11 light report with BEL terminator, followed by normal typing
    t.type('\x1b]11;rgb:ffff/ffff/ffff\x07ok')
    expect(themes).toEqual(['light', 'dark', 'light'])
    expect(t.dock.getLine()).toBe('ok')

    t.clearRaw()
    t.dock.close()
    expect(t.raw()).toContain('\x1b[?2031l')
  })
})
