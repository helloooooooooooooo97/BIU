// @vitest-environment node
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { palette } from '../io.ts'
import { displayWidth, stripAnsi } from './card.ts'
import { TerminalDock, type TerminalDockOptions } from './dock.ts'

const pal = palette({ stdoutIsTTY: false, env: {} })

/** Minimal VT emulator (unbounded buffer): \n (ONLCR), \r, CSI A/C/J/K, wide chars, auto-wrap, and xterm-style reflow on resize. */
class Screen {
  lines: string[][] = [[]]
  wrapped: boolean[] = [false] // true when lines[r] is a soft-wrap continuation of lines[r-1]
  row = 0
  col = 0
  cols: number
  constructor(cols: number) {
    this.cols = cols
  }

  /** Simulate xterm.js reflow when the viewport width changes. */
  resize(newCols: number) {
    // Group physical rows back into logical lines, tracking cursor's logical (lineIdx, colOffset).
    const logical: string[][] = []
    let curLogical = 0
    let curOffset = 0
    for (let r = 0; r < this.lines.length; r++) {
      const cells = this.lines[r]!
      if (r === 0 || !this.wrapped[r]) {
        logical.push([...cells])
      } else {
        const prev = logical[logical.length - 1]!
        if (r === this.row) curOffset = prev.length + this.col
        prev.push(...cells)
      }
      if (r === this.row && (r === 0 || !this.wrapped[r])) {
        curLogical = logical.length - 1
        curOffset = this.col
      } else if (r === this.row) {
        curLogical = logical.length - 1
      }
    }
    this.cols = newCols
    this.lines = []
    this.wrapped = []
    let newRow = 0
    let newCol = 0
    for (let li = 0; li < logical.length; li++) {
      const cells = logical[li]!
      // Trim trailing empty slots
      let end = cells.length
      while (end > 0 && (cells[end - 1] === ' ' || cells[end - 1] === undefined)) end--
      const trimmed = cells.slice(0, end)
      if (trimmed.length === 0) {
        if (li === curLogical) {
          newRow = this.lines.length
          newCol = Math.min(curOffset, newCols - 1)
        }
        this.lines.push([])
        this.wrapped.push(false)
        continue
      }
      const chunks: string[][] = []
      for (let off = 0; off < trimmed.length; off += newCols) {
        chunks.push(trimmed.slice(off, off + newCols))
      }
      const baseRow = this.lines.length
      for (let ci = 0; ci < chunks.length; ci++) {
        this.lines.push(chunks[ci]!)
        this.wrapped.push(ci > 0)
      }
      if (li === curLogical) {
        const idx = curOffset >= trimmed.length && curOffset > 0 ? curOffset - 1 : curOffset
        const subRow = Math.min(chunks.length - 1, Math.floor(idx / newCols))
        newRow = baseRow + subRow
        newCol = curOffset - subRow * newCols
      }
    }
    this.row = newRow
    this.col = newCol
  }

  private put(ch: string) {
    const w = displayWidth(ch)
    if (this.col + w > this.cols) {
      this.row++
      this.col = 0
      while (this.lines.length <= this.row) {
        this.lines.push([])
        this.wrapped.push(false)
      }
      this.wrapped[this.row] = true
    }
    while (this.lines.length <= this.row) {
      this.lines.push([])
      this.wrapped.push(false)
    }
    const line = this.lines[this.row]!
    while (line.length < this.col) line.push(' ')
    line[this.col] = ch
    if (w === 2) line[this.col + 1] = ''
    this.col += w
  }

  write(data: string) {
    for (let i = 0; i < data.length; ) {
      const ch = data[i]!
      if (ch === '\x1b' && data[i + 1] === '[') {
        const m = /^\x1b\[([0-9;?]*)([A-Za-z])/.exec(data.slice(i))!
        const n = Number(m[1]) || 1
        if (m[2] === 'A') this.row = Math.max(0, this.row - n)
        else if (m[2] === 'C') this.col += n
        else if (m[2] === 'J') {
          this.lines[this.row] = (this.lines[this.row] ?? []).slice(0, this.col)
          this.lines.length = this.row + 1
          this.wrapped.length = this.row + 1
        } else if (m[2] === 'K') this.lines[this.row] = (this.lines[this.row] ?? []).slice(0, this.col)
        i += m[0].length
        continue
      }
      i++
      if (ch === '\n') {
        this.row++
        this.col = 0
        while (this.lines.length <= this.row) {
          this.lines.push([])
          this.wrapped.push(false)
        }
        this.wrapped[this.row] = false
      } else if (ch === '\r') this.col = 0
      else {
        const cp = data.codePointAt(i - 1)!
        const full = String.fromCodePoint(cp)
        if (full.length === 2) i++
        this.put(full)
      }
    }
  }

  text(): string[] {
    return this.lines.map((l) => l.join('').replace(/\s+$/, ''))
  }
}

function setup(over: Partial<TerminalDockOptions> = {}, cols = 40) {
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
  const screen = new Screen(cols)
  let raw = ''
  const stdout = Object.assign(new PassThrough(), {
    columns: cols,
    rows: 30,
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
  return { dock, stdin, stdout, screen, calls, type, raw: () => raw, clearRaw: () => (raw = '') }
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
  ctrl: (c: string) => String.fromCharCode(c.charCodeAt(0) - 96),
}

/** Dock rows = everything from the first rule up (plus nothing else), as plain text. */
function plain(screen: Screen) {
  return screen.text()
}

const tick = () => new Promise((r) => setImmediate(r))

let docks: TerminalDock[] = []
afterEach(() => {
  for (const d of docks) d.close()
  docks = []
  vi.useRealTimers()
})
function make(over: Partial<TerminalDockOptions> = {}, cols = 40) {
  const s = setup(over, cols)
  docks.push(s.dock)
  return s
}

describe('TerminalDock layout', () => {
  it('draws rule / composer / rule / footer with the cursor on the composer after the prompt', () => {
    const t = make()
    t.dock.setFooter('model · main')
    t.dock.start()
    const rule = '─'.repeat(40)
    expect(plain(t.screen)).toEqual([rule, '❯', rule, '  model · main'])
    expect(t.screen.row).toBe(1)
    expect(t.screen.col).toBe(2)
  })

  it('streams partial chunks above the composer and commits full lines to scrollback', () => {
    const t = make()
    t.dock.start()
    t.dock.writeOutput('hello wor')
    expect(plain(t.screen).slice(0, 2)).toEqual(['hello wor', '─'.repeat(40)])
    t.dock.writeOutput('ld\nsecond li')
    t.dock.writeOutput('ne\nthird')
    const lines = plain(t.screen)
    expect(lines.slice(0, 4)).toEqual(['hello world', 'second line', 'third', '─'.repeat(40)])
    expect(lines).toHaveLength(7)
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
    expect(lines[4]).toBe('❯ abc')
    expect(t.screen.row).toBe(4)
    expect(t.screen.col).toBe(5)
  })

  it('wraps long partial lines so the dock height stays exact', () => {
    const t = make({}, 20)
    t.dock.start()
    t.dock.writeOutput('x'.repeat(45))
    const lines = plain(t.screen)
    expect(lines.slice(0, 3)).toEqual(['x'.repeat(20), 'x'.repeat(20), 'x'.repeat(5)])
    t.dock.writeOutput('\n')
    expect(plain(t.screen).slice(0, 4)).toEqual(['x'.repeat(20), 'x'.repeat(20), 'x'.repeat(5), '─'.repeat(20)])
    expect(plain(t.screen)).toHaveLength(7)
  })

  it('exposes `output` that writes into the scrolling area', () => {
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
    expect(plain(t.screen).slice(0, 4)).toEqual(['streaming', 'A', 'B', '─'.repeat(40)])
  })

  it('renders activity spinner with elapsed time and animates', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const t = make({}, 80)
    t.dock.start()
    t.dock.setActivity('Running bash', 'ls -la')
    expect(plain(t.screen)[0]).toBe('⠋ Running bash… (0.0s · Esc interrupt) ls -la')
    vi.advanceTimersByTime(1920)
    const row = plain(t.screen)[0]!
    expect(row).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Running bash… \(1\.9s · Esc interrupt\) ls -la$/)
    expect(row.startsWith('⠋')).toBe(false)
    expect(plain(t.screen)).toHaveLength(5)
    expect(t.screen.row).toBe(2)
    t.dock.setActivity(null)
    expect(plain(t.screen)).toHaveLength(4)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('renders the inbox bar (clipped to width) and removes it when empty', () => {
    const t = make({}, 80)
    t.dock.start()
    t.dock.setInbox([{ id: '1', kind: 'inject', text: '先查单测' }])
    expect(plain(t.screen)[0]).toBe('↳ Queued (1): "先查单测"  · Enter to interrupt & send · /drop to clear')
    t.dock.setInbox([
      { id: '1', kind: 'wake', text: 'a' },
      { id: '2', kind: 'inject', text: 'b' },
      { id: '3', kind: 'inject', text: 'c' },
    ])
    expect(plain(t.screen)[0]).toContain('↳ Queued (3): "a" "b" +1')
    t.dock.setInbox([])
    expect(plain(t.screen)).toHaveLength(4)

    const narrow = make({}, 30)
    narrow.dock.start()
    narrow.dock.setInbox([{ id: '1', kind: 'inject', text: '很长很长很长很长很长很长很长很长很长很长很长很长' }])
    const row = plain(narrow.screen)[0]!
    expect(displayWidth(row)).toBeLessThanOrEqual(30)
    expect(row.endsWith('…')).toBe(true)
    expect(plain(narrow.screen)).toHaveLength(5)
  })

  it('clips the footer to the terminal width', () => {
    const t = make({}, 20)
    t.dock.setFooter('f'.repeat(50))
    t.dock.start()
    const footer = plain(t.screen)[3]!
    expect(displayWidth(footer)).toBeLessThanOrEqual(20)
    expect(footer.endsWith('…')).toBe(true)
  })

  it('restores the cursor to the composer with activity + inbox + partial all present', () => {
    const t = make()
    t.dock.start()
    t.dock.setActivity('Thinking')
    t.dock.setInbox([{ id: '1', kind: 'wake', text: 'x' }])
    t.dock.writeOutput('partial')
    t.type('hi')
    const lines = plain(t.screen)
    expect(lines[0]).toBe('partial')
    expect(lines[4]).toBe('❯ hi')
    expect(t.screen.row).toBe(4)
    expect(t.screen.col).toBe(4)
  })

  it('honours custom prompt and getColumns', () => {
    const t = make({ prompt: '> ', getColumns: () => 12 }, 12)
    t.dock.start()
    expect(plain(t.screen)[0]).toBe('─'.repeat(12))
    t.type('a')
    expect(plain(t.screen)[1]).toBe('> a')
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
    expect(plain(t.screen)[1]).toBe('❯ 你好a')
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
    expect(plain(t.screen)).toHaveLength(4)
    const row = plain(t.screen)[1]!
    expect(displayWidth(row)).toBeLessThanOrEqual(18)
    expect(row.endsWith('789')).toBe(true)
    expect(t.screen.row).toBe(1)
    t.type(KEY.home)
    expect(plain(t.screen)[1]!.startsWith('❯ 0123')).toBe(true)
    expect(t.screen.col).toBe(2)
    expect(plain(t.screen)).toHaveLength(4)
    // CJK window
    t.type(KEY.ctrl('u') + KEY.ctrl('k'))
    t.type('你好世界'.repeat(6))
    expect(plain(t.screen)).toHaveLength(4)
    expect(displayWidth(plain(t.screen)[1]!)).toBeLessThanOrEqual(19)
    expect(t.screen.row).toBe(1)
    expect(t.screen.col).toBeLessThan(20)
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
    expect(plain(t.screen)[1]).toBe('❯')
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

  it('Tab lists multiple completions above the dock and extends the common prefix', () => {
    const t = make({ completer: (line) => [['/session', '/sessions', '/status'].filter((c) => c.startsWith(line)), line] })
    t.dock.start()
    t.type('/se' + KEY.tab)
    expect(t.dock.getLine()).toBe('/session')
    expect(plain(t.screen)[0]).toBe('/session  /sessions')
    expect(plain(t.screen)[2]).toBe('❯ /session')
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

  it('suspend erases the dock and detaches; resume redraws with the buffer intact', () => {
    const t = make()
    t.dock.start()
    t.dock.writeOutput('out\n')
    t.type('keep')
    t.dock.suspend()
    expect(plain(t.screen)).toEqual(['out', ''])
    expect(t.stdin.isRaw).toBe(false)
    expect(t.stdin.listenerCount('keypress')).toBe(0)
    expect(t.stdout.listenerCount('resize')).toBe(0)
    t.type('zzz') // ignored while suspended
    t.dock.writeOutput('while suspended\n')
    expect(plain(t.screen).slice(0, 3)).toEqual(['out', 'while suspended', ''])
    t.dock.resume()
    expect(t.stdin.isRaw).toBe(true)
    expect(t.stdin.listenerCount('keypress')).toBe(1)
    const lines = plain(t.screen)
    expect(lines.slice(0, 2)).toEqual(['out', 'while suspended'])
    expect(lines[3]).toBe('❯ keep')
    expect(t.dock.getLine()).toBe('keep')
    expect(t.screen.col).toBe(6)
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

  it('close commits the partial stream line, erases the dock and stops timers', () => {
    vi.useFakeTimers()
    const t = make()
    t.dock.start()
    t.dock.setActivity('Working')
    t.dock.writeOutput('done\nunfinished')
    t.type('typed')
    t.dock.close()
    expect(plain(t.screen)).toEqual(['done', 'unfinished', ''])
    expect(t.screen.row).toBe(2)
    expect(t.screen.col).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(t.stdin.isRaw).toBe(false)
    expect(t.stdin.listenerCount('keypress')).toBe(0)
    t.dock.close() // idempotent
    t.dock.writeOutput('after\n')
    expect(plain(t.screen)[2]).toBe('after')
  })

  it('close after suspend does not double-erase or leave raw mode on', () => {
    const t = make()
    t.dock.start()
    t.dock.suspend()
    t.clearRaw()
    t.dock.close()
    expect(t.raw()).toBe('')
    expect(t.stdin.isRaw).toBe(false)
    expect(t.stdin.rawCalls.at(-1)).toBe(false)
  })

  it('redraws on terminal resize using the new width', () => {
    let cols = 40
    const t = make({ getColumns: () => cols, resizeDebounceMs: 0 })
    t.dock.start()
    cols = 40
    t.stdout.emit('resize')
    expect(plain(t.screen)).toHaveLength(4)
    expect(stripAnsi(plain(t.screen)[0]!)).toBe('─'.repeat(40))
  })

  it('leaves zero orphan horizontal rules when narrowing and widening across multiple resizes', () => {
    let cols = 100
    const t = make({ getColumns: () => cols, resizeDebounceMs: 0 }, cols)
    t.dock.start()
    t.dock.setFooter('local · deepseek-flash')
    t.dock.writeOutput('hello\n')
    t.dock.setActivity('Running bash', 'ls')
    t.dock.setInbox([{ id: '1', kind: 'wake', text: 'next' }])
    t.type('draft message while resizing')

    for (const next of [85, 70, 50, 35, 60, 90, 42]) {
      cols = next
      t.stdout.columns = next
      t.screen.resize(next)
      t.stdout.emit('resize')
      const lines = plain(t.screen)
      // Scrollback line 0 must remain 'hello', followed strictly by the 6 dock rows (activity + inbox + rule + composer + rule + footer)
      expect(lines[0]).toBe('hello')
      expect(lines).toHaveLength(7)
      expect(lines.filter((l) => /^─+$/.test(l))).toHaveLength(2)
      expect(lines[3]).toBe('─'.repeat(next))
      expect(lines[5]).toBe('─'.repeat(next))
    }
  })

  it('debounces rapid resize drags into a single clean redraw without leaving orphan rules', () => {
    vi.useFakeTimers()
    let cols = 100
    const t = make({ getColumns: () => cols, resizeDebounceMs: 60 }, cols)
    t.dock.start()
    t.dock.writeOutput('above\n')
    t.clearRaw()

    // Simulate 5 rapid drag steps 10ms apart from 100 -> 50 cols
    for (const next of [92, 84, 72, 60, 50]) {
      cols = next
      t.stdout.columns = next
      t.screen.resize(next)
      t.stdout.emit('resize')
      vi.advanceTimersByTime(10)
    }
    // Not redrawn yet mid-drag
    expect(t.raw()).toBe('')

    // After drag settles (60ms), single atomic redraw erases reflowed 100-col rule cleanly
    vi.advanceTimersByTime(60)
    const lines = plain(t.screen)
    expect(lines).toEqual(['above', '─'.repeat(50), '❯', '─'.repeat(50), ''])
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
    expect(t.stdin.listenerCount('keypress')).toBe(0)
  })
})
