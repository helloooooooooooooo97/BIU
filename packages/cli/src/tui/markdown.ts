import type { CliWritable, Palette } from '../io.ts'
import { displayWidth } from './card.ts'

export interface MarkdownStreamState {
  inCodeBlock: boolean
  codeLang: string
}

export function createMarkdownState(): MarkdownStreamState {
  return { inCodeBlock: false, codeLang: '' }
}

const FENCE_RE = /^\s*(`{3,}|~{3,})\s*([\w+-]*)/
const HR_RE = /^\s*([-*_])(?:\s*\1){2,}\s*$/

/** Color one unified-diff line (`+` green, `-` red, `@@` cyan, file headers bold). */
export function renderDiffLine(line: string, pal: Palette): string {
  if (line.startsWith('@@')) return pal.cyan(line)
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) return pal.bold(line)
  if (line.startsWith('+')) return pal.green(line)
  if (line.startsWith('-')) return pal.red(line)
  return line
}

/** Heuristic: does this text contain a unified diff hunk? */
export function looksLikeDiff(text: string): boolean {
  return /^@@ .*@@/m.test(text) && /^[+-][^+-]|^[+-]$/m.test(text)
}

/** Inline markdown: `code` (cyan) and **bold**. */
export function renderInline(text: string, pal: Palette): string {
  return text
    .split(/(`[^`\n]+`)/g)
    .map((part) => {
      if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) return pal.cyan(part.slice(1, -1))
      return part.replace(/\*\*([^*\n]+?)\*\*/g, (_m, inner: string) => pal.bold(inner))
    })
    .join('')
}

/** Render one complete markdown line (no trailing newline), updating the code-fence state. */
export function renderMarkdownLine(line: string, pal: Palette, state: MarkdownStreamState): string {
  const fence = FENCE_RE.exec(line)
  if (state.inCodeBlock) {
    if (/^\s*(`{3,}|~{3,})\s*$/.test(line)) {
      state.inCodeBlock = false
      state.codeLang = ''
      return pal.dim('╰─')
    }
    const body = state.codeLang === 'diff' || state.codeLang === 'patch' ? renderDiffLine(line, pal) : line
    return `${pal.dim('│')} ${body}`
  }
  if (fence) {
    state.inCodeBlock = true
    state.codeLang = fence[2].toLowerCase()
    return pal.dim(`╭─${state.codeLang ? ` ${state.codeLang}` : ''}`)
  }
  const heading = /^(#{1,6})\s+(.*)$/.exec(line)
  if (heading) {
    const text = renderInline(heading[2], pal)
    return heading[1].length <= 2 ? pal.bold(pal.cyan(text)) : pal.bold(text)
  }
  if (HR_RE.test(line)) return pal.dim('─'.repeat(40))
  const quote = /^\s*>\s?(.*)$/.exec(line)
  if (quote) return `${pal.dim('│')} ${pal.dim(renderInline(quote[1], pal))}`
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line)
  if (bullet) return `${bullet[1]}${pal.dim('•')} ${renderInline(bullet[2], pal)}`
  return renderInline(line, pal)
}

const TABLE_ROW_RE = /^\s*\|.*\|\s*$/
const TABLE_SEP_CELL_RE = /^:?-+:?$/
const DEFAULT_MAX_WIDTH = 80
const TABLE_COL_GAP = '  │  '

export function isTableRow(line: string): boolean {
  return TABLE_ROW_RE.test(line)
}

function splitTableRow(line: string): string[] {
  let body = line.trim()
  if (body.startsWith('|')) body = body.slice(1)
  if (body.endsWith('|') && !body.endsWith('\\|')) body = body.slice(0, -1)
  const cells: string[] = []
  let current = ''
  let inCode = false
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === '\\' && body[i + 1] === '|') {
      current += '|'
      i++
    } else if (ch === '`') {
      inCode = !inCode
      current += ch
    } else if (ch === '|' && !inCode) {
      cells.push(current.trim())
      current = ''
    } else current += ch
  }
  cells.push(current.trim())
  return cells
}

/** Plain text of a cell with inline markers removed (for width math). */
function plainInline(text: string): string {
  return text.replace(/`([^`\n]+)`/g, '$1').replace(/\*\*([^*\n]+?)\*\*/g, '$1')
}

type Align = 'left' | 'right' | 'center'

function padCell(rendered: string, plainWidth: number, width: number, align: Align): string {
  const gap = Math.max(0, width - plainWidth)
  if (align === 'right') return `${' '.repeat(gap)}${rendered}`
  if (align === 'center') {
    const left = Math.floor(gap / 2)
    return `${' '.repeat(left)}${rendered}${' '.repeat(gap - left)}`
  }
  return `${rendered}${' '.repeat(gap)}`
}

/** Render buffered table rows; narrow terminals get a compact key-value block per row instead of raw pipes. */
export function renderTable(rows: string[], pal: Palette, state: MarkdownStreamState, maxWidth = DEFAULT_MAX_WIDTH): string[] {
  const fallback = () => rows.map((row) => renderMarkdownLine(row, pal, state))
  if (rows.length < 2) return fallback()
  const header = splitTableRow(rows[0])
  const sepCells = splitTableRow(rows[1])
  if (header.length < 1 || sepCells.length !== header.length || !sepCells.every((cell) => TABLE_SEP_CELL_RE.test(cell))) return fallback()
  const aligns: Align[] = sepCells.map((cell) => (cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : 'left'))
  const data = rows.slice(2).map((row) => {
    const cells = splitTableRow(row)
    while (cells.length < header.length) cells.push('')
    return cells.slice(0, header.length)
  })
  const cols = header.length
  const widths = header.map((cell, col) => Math.max(1, displayWidth(plainInline(cell)), ...data.map((row) => displayWidth(plainInline(row[col])))))
  const total = widths.reduce((sum, w) => sum + w, 0) + TABLE_COL_GAP.length * (cols - 1)
  const limit = Math.max(20, maxWidth)

  if (total <= limit) {
    const line = (cells: string[], bold: boolean) =>
      cells
        .map((cell, col) => {
          const plainWidth = displayWidth(plainInline(cell))
          const rendered = bold ? pal.bold(plainInline(cell)) : renderInline(cell, pal)
          const text = padCell(rendered, plainWidth, widths[col], aligns[col])
          return col === cols - 1 && aligns[col] === 'left' ? text.replace(/\s+$/, '') : text
        })
        .join(pal.dim(TABLE_COL_GAP))
    const rule = cols > 1 ? widths.map((w, col) => '─'.repeat(w + (col === 0 || col === cols - 1 ? 2 : 4))).join('┼') : '─'.repeat(widths[0])
    return [line(header, true), pal.dim(rule), ...data.map((row) => line(row, false))]
  }

  // Narrow: `• Header: value · Header: value`, wrapped at part boundaries.
  const out: string[] = []
  for (const row of data) {
    const parts = row
      .map((cell, col) => ({ cell, col }))
      .filter(({ cell }) => cell.trim() !== '')
      .map(({ cell, col }, index) => {
        const label = plainInline(header[col])
        const plain = `${label}: ${plainInline(cell)}`
        const rendered = `${index === 0 ? pal.bold(`${label}:`) : pal.dim(`${label}:`)} ${renderInline(cell, pal)}`
        return { plain, rendered }
      })
    if (!parts.length) continue
    let linePlain = '• '
    let lineText = `${pal.dim('•')} `
    let lineHasPart = false
    for (const part of parts) {
      const sep = lineHasPart ? ' · ' : ''
      if (lineHasPart && displayWidth(linePlain) + sep.length + displayWidth(part.plain) > limit) {
        out.push(lineText)
        linePlain = '  '
        lineText = '  '
        lineHasPart = false
      }
      const joiner = lineHasPart ? pal.dim(' · ') : ''
      linePlain += `${lineHasPart ? ' · ' : ''}${part.plain}`
      lineText += `${joiner}${part.rendered}`
      lineHasPart = true
    }
    out.push(lineText)
  }
  return out
}

/** Render markdown lines, collapsing consecutive table rows into aligned / compact tables. */
function renderMarkdownLines(lines: string[], pal: Palette, state: MarkdownStreamState, maxWidth: number): string[] {
  const out: string[] = []
  let table: string[] = []
  const flushTable = () => {
    if (table.length) out.push(...renderTable(table, pal, state, maxWidth))
    table = []
  }
  for (const line of lines) {
    if (!state.inCodeBlock && isTableRow(line)) {
      table.push(line)
      continue
    }
    flushTable()
    out.push(renderMarkdownLine(line, pal, state))
  }
  flushTable()
  return out
}

/** Render a whole markdown document (lines joined with `\n`, trailing newline preserved). */
export function renderMarkdown(text: string, pal: Palette, maxWidth = DEFAULT_MAX_WIDTH): string {
  const state = createMarkdownState()
  return renderMarkdownLines(text.split('\n'), pal, state, maxWidth).join('\n')
}

/** Line-buffered markdown renderer for streamed chunks; `enabled=false` passes text through untouched. */
export class StreamingMarkdownWriter {
  private readonly out: CliWritable
  private readonly pal: Palette
  private readonly enabled: boolean
  private maxWidth: number
  private buffer = ''
  private table: string[] = []
  private state = createMarkdownState()

  constructor(out: CliWritable, pal: Palette, enabled: boolean, maxWidth = DEFAULT_MAX_WIDTH) {
    this.out = out
    this.pal = pal
    this.enabled = enabled
    this.maxWidth = maxWidth
  }

  setMaxWidth(maxWidth: number): void {
    this.maxWidth = maxWidth
  }

  private emitTable(trailingNewline: boolean): void {
    if (!this.table.length) return
    const rows = this.table
    this.table = []
    const lines = renderTable(rows, this.pal, this.state, this.maxWidth)
    this.out.write(lines.map((l, i) => (i === lines.length - 1 && !trailingNewline ? l : `${l}\n`)).join(''))
  }

  private writeLine(line: string): void {
    if (!this.state.inCodeBlock && isTableRow(line)) {
      this.table.push(line)
      return
    }
    this.emitTable(true)
    this.out.write(`${renderMarkdownLine(line, this.pal, this.state)}\n`)
  }

  write(chunk: string): void {
    if (!chunk) return
    if (!this.enabled) {
      this.out.write(chunk)
      return
    }
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '')
      this.buffer = this.buffer.slice(index + 1)
      this.writeLine(line)
      index = this.buffer.indexOf('\n')
    }
  }

  /** Emit the pending partial line (without a trailing newline) and any buffered table. */
  flush(): void {
    if (!this.enabled) return
    if (!this.buffer) {
      this.emitTable(true)
      return
    }
    const line = this.buffer
    this.buffer = ''
    if (!this.state.inCodeBlock && isTableRow(line)) {
      this.table.push(line)
      this.emitTable(false)
      return
    }
    this.emitTable(true)
    this.out.write(renderMarkdownLine(line, this.pal, this.state))
  }

  reset(): void {
    this.buffer = ''
    this.table = []
    this.state = createMarkdownState()
  }
}
