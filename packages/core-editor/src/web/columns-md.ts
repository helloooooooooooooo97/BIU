import { takePageBlockFence } from './page-block-meta.ts'
import { takeCodeFence } from './code-md.ts'

export const MIN_COLUMNS = 2
export const MAX_COLUMNS = 5
export const MIN_COLUMN_RATIO = 0.2

export type ColumnsFence = {
  raw: string
  ratios: number[]
  columns: string[]
}

const OPEN = /^:::(columns|column|editorBlock|pageBlock|code|slide|table)\b([^\n]*)$/
const CLOSE = /^:::\s*$/
const GLUED_COLUMN = /^(:{6,})(column\b[^\n]*)$/

export function clampColumnCount(count: number): number {
  const n = Math.round(Number(count) || MIN_COLUMNS)
  return Math.max(MIN_COLUMNS, Math.min(MAX_COLUMNS, n))
}

export function normalizeColumnRatios(raw: unknown, count?: number): number[] {
  const parsed: number[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const n = Number(item)
      if (Number.isFinite(n) && n > 0) parsed.push(n)
    }
  } else if (typeof raw === 'string' && raw.trim()) {
    for (const part of raw.split(',')) {
      const n = Number(part.trim())
      if (Number.isFinite(n) && n > 0) parsed.push(n)
    }
  }

  const targetCount = count != null ? clampColumnCount(count) : clampColumnCount(parsed.length || MIN_COLUMNS)
  const base: number[] = []
  for (let i = 0; i < targetCount; i += 1) {
    base.push(parsed[i] && parsed[i]! > 0 ? parsed[i]! : 1)
  }

  const sum = base.reduce((acc, v) => acc + v, 0) || targetCount
  const clamped = base.map((v) => Math.max(MIN_COLUMN_RATIO, (v / sum) * targetCount))
  const sum2 = clamped.reduce((acc, v) => acc + v, 0) || targetCount
  return clamped.map((v) => Math.round(((v / sum2) * targetCount) * 100) / 100)
}

export function columnsRatiosEqual(ratios: readonly number[]): boolean {
  if (ratios.length <= 1) return true
  const first = ratios[0] ?? 1
  return ratios.every((r) => Math.abs(r - first) < 0.03)
}

function attrMap(rest: string): Record<string, string> {
  const out: Record<string, string> = {}
  const body = rest.trim().replace(/^\{|\}$/g, '')
  for (const match of body.matchAll(/(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s}]+))/g)) {
    out[match[1]!] = match[2] ?? match[3] ?? match[4] ?? ''
  }
  return out
}

function closeColumn(cols: string[], col: string[] | null) {
  if (col && cols.length) cols[cols.length - 1] = col.join('\n').replace(/^\n+|\n+$/g, '')
}

function openColumn(cols: string[]) {
  cols.push('')
  return [] as string[]
}

/** ProseMirror 分栏容器围栏：:::columns / :::column，内层 :::editorBlock / :::code 成对消化。 */
export function takeColumnsFence(src: string): ColumnsFence | null {
  const lines = src.split('\n')
  const head = OPEN.exec(lines[0] ?? '')
  if (!head || head[1] !== 'columns') return null
  const attrs = attrMap(head[2] ?? '')
  const columns: string[] = []
  let col: string[] | null = null
  const stack: string[] = ['columns']
  let end = -1

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const glued = GLUED_COLUMN.exec(line)
    if (glued && glued[1]!.length >= 6 && glued[2]?.startsWith('column')) {
      if (col) {
        closeColumn(columns, col)
        stack.pop()
      }
      stack.push('column')
      col = openColumn(columns)
      continue
    }
    const open = OPEN.exec(line)
    if (open) {
      if ((open[1] === 'editorBlock' || open[1] === 'pageBlock') && col) {
        const taken = takePageBlockFence(lines.slice(i).join('\n'))
        if (taken) {
          for (const part of taken.raw.split('\n')) col.push(part)
          i += taken.raw.split('\n').length - 1
          continue
        }
      }
      if (open[1] === 'code' && col) {
        const taken = takeCodeFence(lines.slice(i).join('\n'))
        if (taken) {
          for (const part of taken.raw.split('\n')) col.push(part)
          i += taken.raw.split('\n').length - 1
          continue
        }
      }
      stack.push(open[1] ?? '')
      if (stack.length === 2 && open[1] === 'column') {
        col = openColumn(columns)
        continue
      }
      if (col) col.push(line)
      continue
    }
    if (CLOSE.test(line)) {
      const name = stack.pop()
      if (name === 'column' && col) {
        closeColumn(columns, col)
        col = null
        continue
      }
      if (col) col.push(line)
      if (name === 'columns' && stack.length === 0) {
        end = i
        break
      }
      continue
    }
    if (col) col.push(line)
  }

  if (end < 0) return null
  const raw = lines.slice(0, end + 1).join('\n')
  const list = columns.length >= MIN_COLUMNS ? columns.slice(0, MAX_COLUMNS) : [...columns, ...Array(Math.max(0, MIN_COLUMNS - columns.length)).fill('')]
  const ratios = normalizeColumnRatios(attrs.ratios, list.length)
  return { raw, ratios, columns: list }
}

export function emptyColumnsJSON(count = MIN_COLUMNS, ratios?: number[]) {
  const n = clampColumnCount(count)
  return {
    type: 'columns',
    attrs: { ratios: normalizeColumnRatios(ratios, n) },
    content: Array.from({ length: n }, () => ({
      type: 'column',
      content: [{ type: 'paragraph' }],
    })),
  }
}

export function columnsFenceOpen(ratios: readonly number[]) {
  const norm = normalizeColumnRatios(ratios, ratios.length)
  return `:::columns {ratios=${norm.join(',')}}`
}
