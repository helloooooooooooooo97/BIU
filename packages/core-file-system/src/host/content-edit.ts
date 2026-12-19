import { lineDiff } from '@biu/types/text-diff'
import type { ContentJumpHunk } from '@biu/type-file-system'

const DEFAULT_VIEW_WINDOW = 80

export type ContentCommand =
  | 'view'
  | 'outline'
  | 'blocks'
  | 'str_replace'
  | 'replace_lines'
  | 'insert'
  | 'write'
  | 'find_replace'
  | 'replace_block'
  | 'insert_block'
  | 'delete_block'
  | 'move_block'
  | 'patch_block'

export function asContentText(value: unknown) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2)
}

export function resolveContentCommand(args: Record<string, unknown>): ContentCommand {
  const raw = String(args.command ?? '').trim()
  if (raw) {
    if (
      raw === 'view' ||
      raw === 'outline' ||
      raw === 'blocks' ||
      raw === 'str_replace' ||
      raw === 'replace_lines' ||
      raw === 'insert' ||
      raw === 'write' ||
      raw === 'find_replace' ||
      raw === 'replace_block' ||
      raw === 'insert_block' ||
      raw === 'delete_block' ||
      raw === 'move_block' ||
      raw === 'patch_block'
    ) {
      return raw
    }
    throw new Error(`unsupported command: ${raw}`)
  }
  if (
    args.old_str !== undefined ||
    args.new_str !== undefined ||
    args.insert_line !== undefined ||
    args.start_line !== undefined ||
    args.end_line !== undefined
  ) {
    throw new Error('command is required when using old_str, new_str, insert_line, start_line, or end_line')
  }
  return args.value !== undefined || args.from !== undefined ? 'write' : 'view'
}

function numberLines(text: string) {
  const lines = text.split('\n')
  const width = String(Math.max(lines.length, 1)).length
  return lines.map((line, index) => `${String(index + 1).padStart(width)}\t${line}`)
}

export function outlineContent(text: string) {
  const lines = text.split('\n')
  const total = lines.length
  const width = String(Math.max(total, 1)).length
  const headings: Array<{ line: number; level: number; title: string }> = []
  const formatted: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(lines[i] ?? '')
    if (!m) continue
    const line = i + 1
    headings.push({ line, level: m[1]!.length, title: m[2]!.trim() })
    formatted.push(`${String(line).padStart(width)}\t${lines[i]}`)
  }
  return {
    total,
    headings,
    text: formatted.join('\n'),
  }
}

export function viewContent(text: string, viewRange: unknown, grep?: unknown) {
  const lines = text.split('\n')
  const total = lines.length
  const numbered = numberLines(text)
  const query = typeof grep === 'string' ? grep.trim() : ''
  if (query) {
    const needle = query.toLowerCase()
    const hits = numbered.filter((_, index) => (lines[index] ?? '').toLowerCase().includes(needle))
    const range = parseViewRange(viewRange, Math.max(hits.length, 1))
    const sliced = hits.slice(range.start - 1, range.end)
    return {
      start: range.start,
      end: Math.min(range.end, hits.length),
      total,
      matched: hits.length,
      truncated: range.start > 1 || range.end < hits.length,
      text: sliced.join('\n'),
    }
  }
  const range = parseViewRange(viewRange, total)
  const truncated = range.start > 1 || range.end < total
  return {
    start: range.start,
    end: range.end,
    total,
    truncated,
    text: numbered.slice(range.start - 1, range.end).join('\n'),
  }
}

function parseViewRange(viewRange: unknown, lineCount: number) {
  if (!Array.isArray(viewRange) || viewRange.length === 0) {
    return { start: 1, end: Math.min(DEFAULT_VIEW_WINDOW, Math.max(lineCount, 1)) }
  }
  const start = Number(viewRange[0])
  const endRaw = viewRange.length > 1 ? Number(viewRange[1]) : start
  if (!Number.isInteger(start) || start < 1) throw new Error('view_range start must be a positive integer')
  const end = endRaw === -1 ? lineCount : endRaw
  if (!Number.isInteger(end) || end < start) throw new Error('invalid view_range')
  return { start, end: Math.min(end, Math.max(lineCount, 1)) }
}

type ContentLocus = {
  start_line: number
  end_line: number
  text?: string
  hunks?: ContentJumpHunk[]
}

function lineAtOffset(text: string, offset: number) {
  if (offset <= 0) return 1
  return text.slice(0, offset).split('\n').length
}

function stripJumpLine(line: string) {
  return line
    .replace(/\s*<!--\s*biu:[a-z0-9]{6,32}\s*-->\s*$/i, '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^>\s+/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+\.\s+/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim()
}

function withJumpText(next: string, locus: ContentLocus): ContentLocus {
  const lines = next.split('\n')
  const last = Math.max(lines.length, 1)
  const a = Math.min(Math.max(1, locus.start_line), last) - 1
  const b = Math.min(Math.max(a, (locus.end_line ?? locus.start_line) - 1), last - 1)
  const text = lines
    .slice(a, b + 1)
    .map((line) => stripJumpLine(line))
    .filter(Boolean)
    .join('\n')
  return { ...locus, ...(text ? { text } : {}) }
}

function contextAroundLines(lines: readonly string[], startLine: number, endLine: number) {
  const pre: string[] = []
  for (let i = startLine - 2; i >= 0 && pre.length < 2; i -= 1) {
    if (lines[i]?.trim()) pre.unshift(lines[i]!)
  }
  const suf: string[] = []
  for (let i = endLine; i < lines.length && suf.length < 2; i += 1) {
    if (lines[i]?.trim()) suf.push(lines[i]!)
  }
  return { prefix: pre.join('\n'), suffix: suf.join('\n') }
}

function writeDiffHunks(before: string, next: string): ContentJumpHunk[] {
  const normBefore = before.replace(/\r\n?/g, '\n')
  const normNext = next.replace(/\r\n?/g, '\n')
  const nextLines = normNext ? normNext.split('\n') : []
  const diff = lineDiff(normBefore, normNext)
  const hunks: ContentJumpHunk[] = []
  let i = 0
  while (i < diff.length) {
    if (diff[i]!.type === 'equal') {
      i += 1
      continue
    }
    const added: Array<{ line: number; text: string }> = []
    const removed: string[] = []
    while (i < diff.length && diff[i]!.type !== 'equal') {
      const cur = diff[i]!
      if (cur.type === 'add' && cur.newLine != null) added.push({ line: cur.newLine, text: cur.text })
      else if (cur.type === 'remove') removed.push(cur.text)
      i += 1
    }
    let firstIdx = 0
    while (firstIdx < added.length && !added[firstIdx]!.text.trim()) firstIdx += 1
    let lastIdx = added.length - 1
    while (lastIdx >= firstIdx && !added[lastIdx]!.text.trim()) lastIdx -= 1
    if (firstIdx <= lastIdx) {
      const startLine = added[firstIdx]!.line
      const endLine = added[lastIdx]!.line
      const rawText = nextLines.slice(startLine - 1, endLine).join('\n')
      const { prefix, suffix } = contextAroundLines(nextLines, startLine, endLine)
      const beforeText = removed.join('\n').trim()
      hunks.push({
        start_line: startLine,
        end_line: endLine,
        ...(rawText.trim() ? { text: rawText } : {}),
        ...(beforeText && beforeText.length <= 2000 ? { before_text: beforeText } : {}),
        ...(prefix ? { prefix } : {}),
        ...(suffix ? { suffix } : {}),
      })
    }
  }
  return hunks
}

function changedOffsets(before: string, after: string) {
  let i = 0
  const min = Math.min(before.length, after.length)
  while (i < min && before[i] === after[i]) i += 1
  let j = 0
  while (j < min - i && before[before.length - 1 - j] === after[after.length - 1 - j]) j += 1
  return { start: i, end: after.length - j }
}

function locusFromRange(text: string, start: number, end: number): ContentLocus {
  const from = Math.max(0, start)
  const to = Math.max(from, end)
  return withJumpText(text, {
    start_line: lineAtOffset(text, from),
    end_line: lineAtOffset(text, to > from ? to - 1 : from),
  })
}

export function mutationLocus(
  command: ContentCommand,
  before: string,
  next: string,
  args: Record<string, unknown>,
): ContentLocus | null {
  if (command === 'view') return null
  if (command === 'str_replace' || command === 'find_replace') {
    const oldStr = String(args.old_str ?? '')
    const added = typeof args.new_str === 'string' ? args.new_str : ''
    const at = oldStr ? before.indexOf(oldStr) : -1
    if (at < 0) return withJumpText(next, { start_line: 1, end_line: 1 })
    return locusFromRange(next, at, at + Math.max(added.length, 1))
  }
  if (command === 'insert') {
    const start_line = Number(args.insert_line) + 1
    const added = String(args.new_str ?? '')
    const span = Math.max(1, added.split('\n').length)
    return withJumpText(next, { start_line, end_line: start_line + span - 1 })
  }
  if (command === 'replace_lines') {
    const start_line = Number(args.start_line)
    const added = String(args.new_str ?? '')
    if (!added) return withJumpText(next, { start_line, end_line: start_line })
    return withJumpText(next, { start_line, end_line: start_line + added.split('\n').length - 1 })
  }
  if (command === 'write') {
    const hunks = before ? writeDiffHunks(before, next) : []
    if (hunks.length > 1) {
      const first = hunks[0]!
      const last = hunks[hunks.length - 1]!
      return {
        start_line: first.start_line,
        end_line: last.end_line,
        ...(first.text ? { text: first.text } : {}),
        hunks,
      }
    }
    const { start, end } = changedOffsets(before, next)
    return locusFromRange(next, start, end)
  }
  return null
}

function nearestLineHint(text: string, oldStr: string) {
  const anchor = oldStr
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length >= 3)
  if (!anchor) return ''
  const needle = anchor.toLowerCase()
  const hits: number[] = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length && hits.length < 5; i += 1) {
    if ((lines[i] ?? '').toLowerCase().includes(needle)) hits.push(i + 1)
  }
  return hits.length ? ` (nearest line(s): ${hits.join(', ')})` : ''
}

export function strReplaceText(text: string, oldStr: unknown, newStr: unknown) {
  if (typeof oldStr !== 'string' || !oldStr) throw new Error('old_str is required for str_replace')
  const nextNew = typeof newStr === 'string' ? newStr : ''
  const occurrences = countOccurrences(text, oldStr)
  if (occurrences === 0) throw new Error(`old_str not found${nearestLineHint(text, oldStr)}`)
  if (occurrences > 1) throw new Error(`old_str is not unique (${occurrences} matches)`)
  return text.replace(oldStr, nextNew)
}

/**
 * Batch replace with optional regex and multi-match support.
 * - all=false (default): behaves like str_replace, requires the old text to be unique.
 * - all=true: replaces every occurrence, optionally capped by `count`.
 * - regex=true: old_str is compiled as a global RegExp.
 */
const MAX_REGEX_PATTERN_LENGTH = 512
const MAX_REGEX_TEXT_LENGTH = 2 * 1024 * 1024
const MAX_REGEX_MATCHES = 10_000
const MAX_REGEX_REPEAT = 1000

/**
 * 静态拦截高危 ReDoS 正则（嵌套量词、重复分支、超大重复次数、量词内反向引用），
 * 防止单个 db_content / db_file 请求将 Node.js 事件循环永久卡死。
 */
function assertSafeRegexPattern(source: string) {
  if (source.length > MAX_REGEX_PATTERN_LENGTH) {
    throw new Error(`regex pattern too long (max ${MAX_REGEX_PATTERN_LENGTH} chars)`)
  }
  type GroupFrame = { hasQuantifier: boolean; hasAlternation: boolean; hasBackref: boolean }
  const stack: GroupFrame[] = []
  let inCharClass = false

  const readQuantifier = (idx: number): { next: number; repeating: boolean } | null => {
    const ch = source[idx]
    if (!ch) return null
    if (ch === '*' || ch === '+') {
      const next = source[idx + 1] === '?' ? idx + 2 : idx + 1
      return { next, repeating: true }
    }
    if (ch === '?') {
      const next = source[idx + 1] === '?' ? idx + 2 : idx + 1
      return { next, repeating: false }
    }
    if (ch === '{') {
      const m = /^\{(\d+)(?:,(\d*))?\}\??/.exec(source.slice(idx))
      if (!m) return null
      const min = Number(m[1])
      const max = m[2] === undefined ? min : m[2] === '' ? Number.POSITIVE_INFINITY : Number(m[2])
      if (min > MAX_REGEX_REPEAT || (Number.isFinite(max) && max > MAX_REGEX_REPEAT)) {
        throw new Error(`unsafe regex: repetition bound exceeds ${MAX_REGEX_REPEAT}`)
      }
      return { next: idx + m[0].length, repeating: max > 1 }
    }
    return null
  }

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!
    if (ch === '\\') {
      const next = source[i + 1]
      if (!inCharClass && next && next >= '1' && next <= '9') {
        for (const frame of stack) frame.hasBackref = true
      }
      i += 1
      continue
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false
      continue
    }
    if (ch === '[') {
      inCharClass = true
      continue
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false, hasBackref: false })
      continue
    }
    if (ch === '|') {
      const top = stack[stack.length - 1]
      if (top) top.hasAlternation = true
      continue
    }
    if (ch === ')') {
      const closed = stack.pop()
      const q = readQuantifier(i + 1)
      if (q) {
        if (q.repeating && closed && (closed.hasQuantifier || closed.hasAlternation || closed.hasBackref)) {
          throw new Error('unsafe regex: nested quantifier or quantified alternation/backreference is not allowed')
        }
        if (q.repeating) {
          for (const frame of stack) frame.hasQuantifier = true
        }
        i = q.next - 1
      } else if (closed) {
        const parent = stack[stack.length - 1]
        if (parent) {
          if (closed.hasQuantifier) parent.hasQuantifier = true
          if (closed.hasBackref) parent.hasBackref = true
        }
      }
      continue
    }
    const q = readQuantifier(i)
    if (q) {
      if (q.repeating) {
        for (const frame of stack) frame.hasQuantifier = true
      }
      i = q.next - 1
    }
  }
}

export function findReplaceText(
  text: string,
  oldStr: unknown,
  newStr: unknown,
  options: { regex?: unknown; all?: unknown; count?: unknown } = {},
): { text: string; replaced: number } {
  if (typeof oldStr !== 'string' || !oldStr) throw new Error('old_str is required for find_replace')
  const nextNew = typeof newStr === 'string' ? newStr : ''
  const useRegex = options.regex === true
  const all = options.all === true
  const rawCount = options.count
  const count = rawCount == null ? undefined : Number(rawCount)
  if (count != null && (!Number.isInteger(count) || count < 1)) {
    throw new Error('count must be a positive integer')
  }

  if (!useRegex) {
    const occurrences = countOccurrences(text, oldStr)
    if (occurrences === 0) throw new Error('old_str not found')
    const limit = all ? (count == null ? occurrences : Math.min(count, occurrences)) : 1
    if (!all && occurrences > 1) throw new Error(`old_str is not unique (${occurrences} matches); pass all=true to replace every match`)
    let replaced = 0
    let result = ''
    let from = 0
    for (let i = 0; i < limit; i += 1) {
      const idx = text.indexOf(oldStr, from)
      if (idx === -1) break
      result += text.slice(from, idx) + nextNew
      from = idx + oldStr.length
      replaced += 1
    }
    result += text.slice(from)
    return { text: result, replaced }
  }

  if (text.length > MAX_REGEX_TEXT_LENGTH) {
    throw new Error(`document too large for regex replace (max ${MAX_REGEX_TEXT_LENGTH} chars)`)
  }
  assertSafeRegexPattern(oldStr)
  let pattern: RegExp
  let singlePattern: RegExp
  try {
    pattern = new RegExp(oldStr, 'g')
    singlePattern = new RegExp(oldStr)
  } catch (error) {
    throw new Error(`invalid regex: ${(error as Error).message}`)
  }
  const matches: RegExpExecArray[] = []
  let m: RegExpExecArray | null
  while ((m = pattern.exec(text)) !== null) {
    matches.push(m)
    if (matches.length > MAX_REGEX_MATCHES) {
      throw new Error(`regex matched too many occurrences (max ${MAX_REGEX_MATCHES})`)
    }
    if (m[0].length === 0) pattern.lastIndex += 1
  }
  if (matches.length === 0) throw new Error('old_str not found')
  if (!all && matches.length > 1) {
    throw new Error(`old_str is not unique (${matches.length} matches); pass all=true to replace every match`)
  }
  const limit = all ? (count == null ? matches.length : Math.min(count, matches.length)) : 1
  let replaced = 0
  let result = ''
  let from = 0
  for (let i = 0; i < limit; i += 1) {
    const match = matches[i]!
    const idx = match.index ?? 0
    result += text.slice(from, idx) + match[0].replace(singlePattern, nextNew)
    from = idx + match[0].length
    replaced += 1
  }
  result += text.slice(from)
  return { text: result, replaced }
}

export function insertText(text: string, insertLine: unknown, newStr: unknown) {
  if (typeof newStr !== 'string') throw new Error('new_str is required for insert')
  const line = Number(insertLine)
  if (!Number.isInteger(line) || line < 0) throw new Error('insert_line must be a non-negative integer')
  const lines = text.split('\n')
  if (line > lines.length) throw new Error(`insert_line ${line} is beyond end of content (${lines.length} lines)`)
  lines.splice(line, 0, newStr)
  return lines.join('\n')
}

export function replaceLinesText(text: string, startLine: unknown, endLine: unknown, newStr: unknown) {
  if (typeof newStr !== 'string') throw new Error('new_str is required for replace_lines')
  const start = Number(startLine)
  const end = Number(endLine)
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
    throw new Error('replace_lines needs 1-based start_line and end_line')
  }
  const lines = text.split('\n')
  if (start > lines.length) throw new Error(`start_line ${start} is beyond end of content (${lines.length} lines)`)
  const last = Math.min(end, lines.length)
  const parts = newStr === '' ? [] : newStr.split('\n')
  lines.splice(start - 1, last - start + 1, ...parts)
  return lines.join('\n')
}

function countOccurrences(haystack: string, needle: string) {
  let count = 0
  let from = 0
  while (true) {
    const idx = haystack.indexOf(needle, from)
    if (idx === -1) break
    count += 1
    from = idx + needle.length
  }
  return count
}

export function writeContentText(value: unknown) {
  if (typeof value !== 'string') throw new Error('write needs string value or from')
  return value
}
