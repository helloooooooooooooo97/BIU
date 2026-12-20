import { emitKeypressEvents } from 'node:readline'
import type { CliWritable, Palette } from '../io.ts'

/**
 * Dependency-free interactive fuzzy picker (Claude Code / Codex `/resume` style).
 *
 * The state machine (`fuzzyScore`, `filterItems`, `reducePicker`, `renderPicker`) is pure so it can be unit tested;
 * `interactiveSelect` wires it to a raw-mode TTY and ALWAYS restores terminal state in a `finally`.
 */

export interface PickerItem<T = string> {
  value: T
  /** Main (plain) text; matched by the fuzzy filter. */
  label: string
  /** Secondary dim text shown after the label (engine · time · id …). Also searchable. */
  detail?: string
  /** One already-coloured visible character (e.g. a status dot) shown before the label. */
  marker?: string
  /** Extra text that only participates in matching. */
  searchText?: string
}

export interface PickerState {
  query: string
  /** Index into the *filtered* list. */
  cursor: number
  /** First visible row of the filtered list. */
  scroll: number
}

export interface PickerKey {
  name?: string
  ctrl?: boolean
  meta?: boolean
  shift?: boolean
  sequence?: string
}

export type PickerAction = 'none' | 'select' | 'cancel'

export interface PickerStep {
  state: PickerState
  action: PickerAction
}

// ── fuzzy matching ─────────────────────────────────────────────────────────────

/** Subsequence match score (higher = better) or `null` when `needle` is not a subsequence of `haystack`. */
export function fuzzyScore(needle: string, haystack: string): number | null {
  const n = needle.toLowerCase()
  const h = haystack.toLowerCase()
  if (!n) return 0
  let score = 0
  let hi = 0
  let prev = -2
  for (let ni = 0; ni < n.length; ni++) {
    const ch = n[ni]!
    const found = h.indexOf(ch, hi)
    if (found < 0) return null
    score += 1
    if (found === prev + 1) score += 4 // consecutive run
    const before = found === 0 ? ' ' : h[found - 1]!
    if (found === 0 || /[\s\-_/.:·]/.test(before)) score += 3 // word start
    score -= Math.min(2, (found - hi) * 0.1) // small penalty for gaps
    prev = found
    hi = found + 1
  }
  const contiguous = h.indexOf(n)
  if (contiguous >= 0) score += 8 + (contiguous === 0 ? 4 : 0)
  return score
}

function itemHaystack(item: PickerItem<unknown>): string {
  return [item.label, item.detail ?? '', item.searchText ?? ''].join(' ')
}

/** Filter + rank items for a (whitespace separated, AND-ed) query. An empty query keeps the original order. */
export function filterItems<T>(items: Array<PickerItem<T>>, query: string): Array<PickerItem<T>> {
  const terms = query.trim().split(/\s+/).filter(Boolean)
  if (!terms.length) return items
  const scored: Array<{ item: PickerItem<T>; score: number; index: number }> = []
  items.forEach((item, index) => {
    const hay = itemHaystack(item)
    let total = 0
    for (const term of terms) {
      const score = fuzzyScore(term, hay)
      if (score === null) return
      total += score
    }
    scored.push({ item, score: total, index })
  })
  scored.sort((a, b) => b.score - a.score || a.index - b.index)
  return scored.map((entry) => entry.item)
}

// ── display width helpers ──────────────────────────────────────────────────────

function charWidth(code: number): number {
  if (code < 32 || (code >= 0x7f && code < 0xa0)) return 0
  if (code >= 0x300 && code <= 0x36f) return 0 // combining marks
  if (code === 0x200b || code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)) return 0
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) {
    return 2
  }
  return 1
}

/** Terminal display width of plain text (CJK / emoji count as 2 columns). */
export function displayWidth(text: string): number {
  let width = 0
  for (const ch of text) width += charWidth(ch.codePointAt(0)!)
  return width
}

/** Truncate plain text to at most `max` columns, ending with `…` when cut. */
export function truncateWidth(text: string, max: number): string {
  if (max <= 0) return ''
  if (displayWidth(text) <= max) return text
  let out = ''
  let width = 0
  for (const ch of text) {
    const w = charWidth(ch.codePointAt(0)!)
    if (width + w > max - 1) break
    out += ch
    width += w
  }
  return `${out}…`
}

// ── pure state machine ─────────────────────────────────────────────────────────

export function initialPickerState(query = ''): PickerState {
  return { query, cursor: 0, scroll: 0 }
}

function clampState(state: PickerState, count: number, maxVisible: number): PickerState {
  const cursor = count === 0 ? 0 : Math.min(Math.max(state.cursor, 0), count - 1)
  let scroll = Math.min(Math.max(state.scroll, 0), Math.max(0, count - maxVisible))
  if (cursor < scroll) scroll = cursor
  if (cursor >= scroll + maxVisible) scroll = cursor - maxVisible + 1
  return { query: state.query, cursor, scroll }
}

/** Apply one keypress. `count` is the number of currently filtered rows (before this key). */
export function reducePicker<T>(state: PickerState, key: PickerKey, str: string | undefined, items: Array<PickerItem<T>>, maxVisible: number): PickerStep {
  const name = key.name ?? ''
  const count = filterItems(items, state.query).length
  const move = (delta: number): PickerStep => {
    const next = count === 0 ? 0 : (state.cursor + delta + count) % count
    const wraps = delta === 1 || delta === -1
    const cursor = wraps ? next : Math.min(Math.max(state.cursor + delta, 0), Math.max(0, count - 1))
    return { state: clampState({ ...state, cursor }, count, maxVisible), action: 'none' }
  }
  const requery = (query: string): PickerStep => {
    const nextCount = filterItems(items, query).length
    return { state: clampState({ query, cursor: 0, scroll: 0 }, nextCount, maxVisible), action: 'none' }
  }

  if (key.ctrl && (name === 'c' || name === 'd' || name === 'g')) return { state, action: 'cancel' }
  if (name === 'escape') return { state, action: 'cancel' }
  if (name === 'return' || name === 'enter') return { state, action: count > 0 ? 'select' : 'none' }
  if (name === 'up' || (key.ctrl && name === 'p')) return move(-1)
  if (name === 'down' || name === 'tab' || (key.ctrl && name === 'n')) return move(1)
  if (name === 'pageup') return move(-maxVisible)
  if (name === 'pagedown') return move(maxVisible)
  if (name === 'home') return move(-count)
  if (name === 'end') return move(count)
  if (name === 'backspace' || name === 'delete') return requery([...state.query].slice(0, -1).join(''))
  if (key.ctrl && name === 'u') return requery('')
  if (key.ctrl && name === 'w') return requery(state.query.replace(/\s*\S+\s*$/, ''))
  if (!key.ctrl && !key.meta && str && str >= ' ' && !/[\x00-\x1f\x7f]/.test(str)) return requery(state.query + str)
  return { state, action: 'none' }
}

// ── rendering ──────────────────────────────────────────────────────────────────

export interface RenderOptions {
  title: string
  columns: number
  maxVisible: number
  hint?: string
}

/** Render the picker as lines (no trailing newline). The line count is stable while the picker is open. */
export function renderPicker<T>(state: PickerState, items: Array<PickerItem<T>>, pal: Palette, options: RenderOptions): string[] {
  const filtered = filterItems(items, state.query)
  const { columns, maxVisible } = options
  const lines: string[] = []
  lines.push(`${pal.bold(pal.cyan('?'))} ${pal.bold(options.title)} ${pal.dim(`(${filtered.length}/${items.length})`)}`)
  lines.push(`  ${pal.dim('search ›')} ${state.query}${pal.dim('▏')}`)
  const visible = filtered.slice(state.scroll, state.scroll + maxVisible)
  const usable = Math.max(10, columns - 1)
  for (let i = 0; i < maxVisible; i++) {
    const item = visible[i]
    if (!item) {
      if (!filtered.length && i === 0) lines.push(`  ${pal.dim('(no matches)')}`)
      else lines.push('')
      continue
    }
    const selected = state.scroll + i === state.cursor
    const pointer = selected ? pal.cyan('❯') : ' '
    const markerWidth = item.marker ? 2 : 0
    const budget = usable - 2 - markerWidth - 1
    const label = truncateWidth(item.label, Math.max(8, Math.min(displayWidth(item.label), Math.floor(budget * 0.6))))
    const detailBudget = budget - displayWidth(label) - 2
    const detail = item.detail && detailBudget > 3 ? truncateWidth(item.detail, detailBudget) : ''
    const labelText = selected ? pal.bold(pal.cyan(label)) : label
    lines.push(`${pointer} ${item.marker ? `${item.marker} ` : ''}${labelText}${detail ? `  ${pal.dim(detail)}` : ''}`)
  }
  const more = filtered.length - (state.scroll + maxVisible)
  const footer = options.hint ?? '↑/↓ move · type to filter · Enter select · Esc cancel'
  lines.push(pal.dim(more > 0 ? `${footer} · ${more} more ↓` : footer))
  return lines
}

// ── TTY driver ─────────────────────────────────────────────────────────────────

type RawStdin = NodeJS.ReadableStream & {
  isTTY?: boolean
  isRaw?: boolean
  setRawMode?: (mode: boolean) => unknown
}

export interface InteractiveSelectOptions<T> {
  title: string
  items: Array<PickerItem<T>>
  stdin: NodeJS.ReadableStream
  stdout: CliWritable
  pal: Palette
  maxVisible?: number
  initialQuery?: string
  /** Initial cursor index into the filtered list (e.g. currently active model). */
  initialCursor?: number
  hint?: string
  /** Override terminal width (defaults to `stdout.columns || 80`). */
  columns?: number
}

/**
 * Show the picker and resolve with the chosen value (`null` when cancelled).
 * Takes over `keypress` handling of `stdin` for the duration and restores listeners, raw mode and the cursor afterwards.
 */
export async function interactiveSelect<T>(options: InteractiveSelectOptions<T>): Promise<T | null> {
  const stdin = options.stdin as RawStdin
  const { stdout, pal, items } = options
  if (typeof stdin.setRawMode !== 'function') throw new Error('interactive picker requires a TTY')
  if (!items.length) return null

  const out = stdout as CliWritable & { columns?: number; rows?: number }
  const rows = out.rows && out.rows > 0 ? out.rows : 24
  const maxVisible = Math.max(3, Math.min(options.maxVisible ?? 10, items.length, rows - 5))
  const columns = () => options.columns ?? (out.columns && out.columns > 0 ? out.columns : 80)

  emitKeypressEvents(stdin)
  const wasRaw = Boolean(stdin.isRaw)
  const savedListeners = stdin.listeners('keypress') as Array<(...args: unknown[]) => void>
  for (const listener of savedListeners) stdin.removeListener('keypress', listener)

  const initialQuery = options.initialQuery ?? ''
  const initialCount = filterItems(items, initialQuery).length
  let state = clampState({ query: initialQuery, cursor: options.initialCursor ?? 0, scroll: 0 }, initialCount, maxVisible)
  let drawn = 0
  const draw = () => {
    const lines = renderPicker(state, items, pal, { title: options.title, columns: columns(), maxVisible, hint: options.hint })
    let buffer = ''
    if (drawn > 0) buffer += `\x1b[${drawn - 1}A\r`
    buffer += lines.map((line) => `${line}\x1b[K`).join('\n')
    drawn = lines.length
    out.write(buffer)
  }
  const erase = () => {
    if (drawn > 0) out.write(`${drawn > 1 ? `\x1b[${drawn - 1}A` : ''}\r\x1b[J`)
    drawn = 0
  }

  try {
    stdin.setRawMode(true)
    stdin.resume()
    out.write('\x1b[?25l')
    draw()
    return await new Promise<T | null>((resolve) => {
      const onKey = (str: string | undefined, key: PickerKey | undefined) => {
        const step = reducePicker(state, key ?? {}, str, items, maxVisible)
        state = step.state
        if (step.action === 'cancel') {
          stdin.removeListener('keypress', onKey)
          resolve(null)
          return
        }
        if (step.action === 'select') {
          const chosen = filterItems(items, state.query)[state.cursor]
          stdin.removeListener('keypress', onKey)
          resolve(chosen ? chosen.value : null)
          return
        }
        draw()
      }
      stdin.on('keypress', onKey)
    })
  } finally {
    for (const listener of stdin.listeners('keypress')) stdin.removeListener('keypress', listener as (...args: unknown[]) => void)
    erase()
    out.write('\x1b[?25h')
    try {
      stdin.setRawMode(wasRaw)
    } catch {
      /* stdin already destroyed */
    }
    for (const listener of savedListeners) stdin.on('keypress', listener)
  }
}
