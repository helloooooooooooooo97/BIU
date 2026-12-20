// @vitest-environment node
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { palette } from '../io.ts'
import {
  displayWidth,
  filterItems,
  fuzzyScore,
  initialPickerState,
  interactiveSelect,
  reducePicker,
  renderPicker,
  truncateWidth,
  type PickerItem,
} from './picker.ts'

const pal = palette({ stdoutIsTTY: false, env: {} })

const items: Array<PickerItem<string>> = [
  { value: 'a1', label: 'Refactor billing module', detail: 'biu · 2m ago · a1' },
  { value: 'b2', label: 'Fix login redirect', detail: 'claude · 3h ago · b2' },
  { value: 'c3', label: '修复支付回调', detail: 'biu · 1d ago · c3' },
  { value: 'd4', label: 'Write release notes', detail: 'codex · 5d ago · d4' },
]

function fakeTty() {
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
  let written = ''
  const stdout = { columns: 60, rows: 30, write: (chunk: string) => ((written += chunk), true) }
  return { stdin, stdout, output: () => written }
}

describe('fuzzyScore / filterItems', () => {
  it('matches subsequences case-insensitively and rejects non-matches', () => {
    expect(fuzzyScore('rbm', 'Refactor billing module')).not.toBeNull()
    expect(fuzzyScore('zzz', 'Refactor billing module')).toBeNull()
    expect(fuzzyScore('', 'anything')).toBe(0)
  })

  it('ranks contiguous / word-start matches higher', () => {
    expect(fuzzyScore('bill', 'Refactor billing module')!).toBeGreaterThan(fuzzyScore('bill', 'big old lazy lion')!)
  })

  it('keeps order for an empty query and ANDs multiple terms', () => {
    expect(filterItems(items, '').map((i) => i.value)).toEqual(['a1', 'b2', 'c3', 'd4'])
    expect(filterItems(items, 'biu 1d').map((i) => i.value)).toEqual(['c3'])
    expect(filterItems(items, 'login').map((i) => i.value)).toEqual(['b2'])
    expect(filterItems(items, '支付').map((i) => i.value)).toEqual(['c3'])
    expect(filterItems(items, 'nope')).toEqual([])
  })

  it('matches against the id in the detail and searchText', () => {
    expect(filterItems(items, 'd4').map((i) => i.value)).toEqual(['d4'])
    expect(filterItems([{ value: 1, label: 'x', searchText: 'secret-key' }], 'secret')).toHaveLength(1)
  })
})

describe('width helpers', () => {
  it('counts CJK as double width and truncates on display width', () => {
    expect(displayWidth('ab')).toBe(2)
    expect(displayWidth('修复')).toBe(4)
    expect(truncateWidth('修复支付回调', 7)).toBe('修复支…')
    expect(truncateWidth('short', 10)).toBe('short')
    expect(truncateWidth('abcdef', 4)).toBe('abc…')
  })
})

describe('reducePicker', () => {
  const step = (state = initialPickerState(), name: string, extra: { ctrl?: boolean } = {}, str?: string) =>
    reducePicker(state, { name, ...extra }, str, items, 3)

  it('moves with wrap-around and selects with Enter', () => {
    let s = step(undefined, 'up').state
    expect(s.cursor).toBe(3)
    expect(s.scroll).toBe(1) // 3 visible rows keep the cursor in view
    s = step(s, 'down').state
    expect(s.cursor).toBe(0)
    expect(s.scroll).toBe(0)
    expect(step(s, 'return').action).toBe('select')
    expect(step(s, 'escape').action).toBe('cancel')
    expect(step(s, 'c', { ctrl: true }).action).toBe('cancel')
  })

  it('types, backspaces and clears the query; enter is a no-op without matches', () => {
    let s = step(undefined, 'l', {}, 'l').state
    s = step(s, 'o', {}, 'o').state
    expect(s.query).toBe('lo')
    s = step(s, 'backspace').state
    expect(s.query).toBe('l')
    s = step(s, 'u', { ctrl: true }).state
    expect(s.query).toBe('')
    const none = reducePicker(initialPickerState('zzzz'), { name: 'return' }, undefined, items, 3)
    expect(none.action).toBe('none')
  })

  it('resets the cursor when the query changes', () => {
    const moved = step(undefined, 'down').state
    expect(moved.cursor).toBe(1)
    expect(step(moved, 'g', {}, 'g').state.cursor).toBe(0)
  })
})

describe('renderPicker', () => {
  it('renders title, query, rows with a pointer and a footer', () => {
    const lines = renderPicker(initialPickerState('b'), items, pal, { title: 'Resume', columns: 80, maxVisible: 4 })
    expect(lines[0]).toContain('Resume')
    expect(lines[1]).toContain('search › b')
    expect(lines[2]!.startsWith('❯ ')).toBe(true)
    expect(lines.at(-1)).toContain('Enter select')
    expect(lines).toHaveLength(2 + 4 + 1)
  })

  it('shows (no matches) and keeps line count stable', () => {
    const lines = renderPicker(initialPickerState('zzz'), items, pal, { title: 'T', columns: 80, maxVisible: 4 })
    expect(lines[2]).toContain('(no matches)')
    expect(lines).toHaveLength(7)
  })

  it('never exceeds the terminal width', () => {
    const lines = renderPicker(initialPickerState(), items, pal, { title: 'T', columns: 30, maxVisible: 4 })
    for (const line of lines.slice(2, 6)) expect(displayWidth(line)).toBeLessThanOrEqual(30)
  })
})

describe('interactiveSelect', () => {
  it('throws without a TTY stdin', async () => {
    await expect(interactiveSelect({ title: 't', items, stdin: new PassThrough(), stdout: { write: () => true }, pal })).rejects.toThrow(/TTY/)
  })

  it('selects the filtered item and restores raw mode and listeners', async () => {
    const tty = fakeTty()
    const keep = () => undefined
    tty.stdin.on('keypress', keep)
    const promise = interactiveSelect({ title: 'Resume', items, stdin: tty.stdin, stdout: tty.stdout, pal })
    tty.stdin.emit('keypress', 'r', { name: 'r' })
    tty.stdin.emit('keypress', 'e', { name: 'e' })
    tty.stdin.emit('keypress', 'l', { name: 'l' })
    tty.stdin.emit('keypress', undefined, { name: 'return' })
    await expect(promise).resolves.toBe('d4') // "rel" → "Write release notes"
    expect(tty.stdin.rawCalls).toEqual([true, false])
    expect(tty.stdin.listeners('keypress')).toEqual([keep])
    expect(tty.output()).toContain('\x1b[?25l')
    expect(tty.output().endsWith('\x1b[?25h')).toBe(true)
  })

  it('resolves null on Esc and on Ctrl+C', async () => {
    for (const key of [{ name: 'escape' }, { name: 'c', ctrl: true }]) {
      const tty = fakeTty()
      const promise = interactiveSelect({ title: 'Resume', items, stdin: tty.stdin, stdout: tty.stdout, pal })
      tty.stdin.emit('keypress', undefined, key)
      await expect(promise).resolves.toBeNull()
      expect(tty.stdin.isRaw).toBe(false)
    }
  })

  it('handles real escape sequences written to the stream', async () => {
    const tty = fakeTty()
    const promise = interactiveSelect({ title: 'Resume', items, stdin: tty.stdin, stdout: tty.stdout, pal })
    tty.stdin.write('\x1b[B') // down
    await new Promise((resolve) => setTimeout(resolve, 20))
    tty.stdin.write('\r')
    await expect(promise).resolves.toBe('b2')
  })

  it('starts on initialCursor when provided', async () => {
    const tty = fakeTty()
    const promise = interactiveSelect({ title: 'Select model', items, stdin: tty.stdin, stdout: tty.stdout, pal, initialCursor: 2 })
    tty.stdin.emit('keypress', undefined, { name: 'return' })
    await expect(promise).resolves.toBe('c3')
  })
})
