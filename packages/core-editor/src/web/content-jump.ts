import type { Node as PmNode } from '@tiptap/pm/model'
import type { Editor, JSONContent } from '@tiptap/core'
import { CONTENT_JUMP_EVENT, parseContentJump, type ContentJump, type ContentJumpHunk } from '@biu/type-file-system'
import { applyAgentEditMark, type AgentEditRange } from './agent-edit-plugin.ts'
import { encodeBlankParagraphsForParse, nodeBlockId, stripBlockIdStamps } from './block-id.ts'
import {
  allOccurrences,
  charRangeToDocRange,
  commonPrefixLen,
  commonSuffixLen,
  fuzzyMatchInText,
  indexDoc,
  type IndexedDoc,
} from './comment-anchor.ts'
import { editorHostIsLive } from './editor-live.ts'
import { scrollOutlineTarget } from './scroll-outline.ts'

let pending: ContentJump | null = null
let consumeTimer = 0

const CONTEXT_LEN = 32
const CONTEXT_LINES = 2
const FUZZY_MAX_QUOTE_LEN = 500
const FUZZY_LOCAL_WINDOW = 800

function jumpMatchesRecord(jump: ContentJump, recordId: string) {
  const id = String(recordId ?? '').trim()
  const path = String(jump.path ?? '').trim()
  if (!id || !path) return true
  return path === `/${id}` || path.endsWith(`/${id}`)
}

export function rememberContentJump(raw: unknown) {
  const jump = parseContentJump(raw)
  if (!jump) return
  pending = jump
  if (consumeTimer && typeof window !== 'undefined') {
    window.clearTimeout(consumeTimer)
    consumeTimer = 0
  }
}

export function consumeContentJump(recordId: string): ContentJump | null {
  if (!pending) return null
  if (!jumpMatchesRecord(pending, recordId)) return null
  const jump = pending
  pending = null
  if (consumeTimer && typeof window !== 'undefined') {
    window.clearTimeout(consumeTimer)
    consumeTimer = 0
  }
  return jump
}

export function peekContentJump() {
  return pending
}

export function contentJumpForRecord(recordId: string) {
  if (!pending || !jumpMatchesRecord(pending, recordId)) return null
  return pending
}

export function clearContentJump() {
  pending = null
  if (consumeTimer && typeof window !== 'undefined') {
    window.clearTimeout(consumeTimer)
    consumeTimer = 0
  }
}

function jumpHostOk(editor: Editor) {
  const el = editor.view?.dom
  if (!(el instanceof HTMLElement) || !el.isConnected) return true
  return editorHostIsLive(editor)
}

function scheduleConsume(ms = 0) {
  if (typeof window === 'undefined') {
    pending = null
    return
  }
  if (consumeTimer) window.clearTimeout(consumeTimer)
  consumeTimer = window.setTimeout(() => {
    consumeTimer = 0
    pending = null
  }, ms)
}

export function stripMarkdownLine(line: string) {
  return line
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:>\s*)+/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+\.\s+/, '')
    .replace(/^\[[ xX]\]\s+/, '')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|[^\w*])\*([^*]+)\*(?=[^\w*]|$)/g, '$1$2')
    .replace(/(^|[^\w_])_([^_]+)_(?=[^\w_]|$)/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/`+/g, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1')
    .trim()
}

function isTableSeparatorLine(trimmed: string) {
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed)
}

function isTableRowLine(trimmed: string) {
  return /^\|.*\|$/.test(trimmed) && trimmed.length > 2
}

function markdownToPlainFallback(raw: string): string {
  const cleaned = stripBlockIdStamps(raw).text.replace(/\r\n?/g, '\n')
  if (!cleaned.trim()) return ''
  const lines = cleaned.split('\n')
  const out: string[] = []
  let tickFence: { char: '`' | '~'; len: number } | null = null
  let colonFence = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (tickFence) {
      const closeRe = tickFence.char === '`' ? /^(`{3,})\s*$/ : /^(~{3,})\s*$/
      const m = closeRe.exec(trimmed)
      if (m && m[1]!.length >= tickFence.len) {
        tickFence = null
      } else {
        out.push(line)
      }
      continue
    }
    if (colonFence) {
      if (/^:{3,}\s*$/.test(trimmed)) {
        colonFence = false
      } else {
        out.push(line)
      }
      continue
    }
    const openTick = /^(`{3,}|~{3,})/.exec(trimmed)
    if (openTick) {
      const marker = openTick[1]!
      tickFence = { char: marker[0] as '`' | '~', len: marker.length }
      continue
    }
    if (/^:{3,}code\b/.test(trimmed)) {
      colonFence = true
      continue
    }
    if (!trimmed) continue
    if (/^(\*{3,}|-{3,}|_{3,})$/.test(trimmed)) continue
    if (isTableSeparatorLine(trimmed)) continue
    if (isTableRowLine(trimmed)) {
      const cells = trimmed
        .slice(1, -1)
        .split('|')
        .map((cell) => stripMarkdownLine(cell))
        .filter(Boolean)
      out.push(...cells)
      continue
    }
    const stripped = stripMarkdownLine(line)
    if (stripped) out.push(stripped)
  }

  return out.join('\n')
}

/**
 * 将 Markdown 片段转为与编辑器 `indexDoc(doc).text` 同构的纯文本。
 * 优先复用编辑器已挂载的 TipTap Markdown parser（覆盖所有自定义扩展、HTML 标记、表格等），
 * 无 editor 实例或解析异常时退回结构化纯文本清洗。
 */
export function markdownToPlainText(raw: string, editor?: Editor | null): string {
  const cleaned = stripBlockIdStamps(raw).text
  if (!cleaned.trim()) return ''
  if (editor && !editor.isDestroyed) {
    const manager = (
      editor.storage as { markdown?: { manager?: { parse?: (md: string) => JSONContent } } }
    )?.markdown?.manager
    if (manager?.parse && editor.schema) {
      try {
        const json = manager.parse(encodeBlankParagraphsForParse(cleaned))
        const pmDoc = editor.schema.nodeFromJSON(json)
        const plain = indexDoc(pmDoc).text.replace(/^\n+|\n+$/g, '')
        if (plain.trim()) return plain
      } catch {
        /* 退回正则清洗 */
      }
    }
  }
  return markdownToPlainFallback(cleaned)
}

export function snippetAtLine(markdown: string, line: number) {
  const lines = markdown.split('\n')
  const i = Math.min(Math.max(1, line), Math.max(lines.length, 1)) - 1
  for (let k = i; k < lines.length; k++) {
    const text = stripMarkdownLine(lines[k] ?? '')
    if (text) return text
  }
  for (let k = i - 1; k >= 0; k--) {
    const text = stripMarkdownLine(lines[k] ?? '')
    if (text) return text
  }
  return ''
}

type CompactTextIndex = {
  text: string
  toOrig: number[]
}

function buildCompactTextIndex(text: string): CompactTextIndex {
  const chars: string[] = []
  const toOrig: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (/\s/.test(ch)) continue
    chars.push(ch)
    toOrig.push(i)
  }
  return { text: chars.join(''), toOrig }
}

function scoreOccurrenceInText(
  text: string,
  idx: number,
  len: number,
  prefix: string,
  suffix: string,
  offsetHint?: number,
) {
  const left = text.slice(Math.max(0, idx - CONTEXT_LEN), idx)
  const right = text.slice(idx + len, Math.min(text.length, idx + len + CONTEXT_LEN))
  const preRaw = prefix ? commonSuffixLen(left, prefix.slice(-CONTEXT_LEN)) : 0
  const sufRaw = suffix ? commonPrefixLen(right, suffix.slice(0, CONTEXT_LEN)) : 0

  const leftNorm = left.replace(/\s+/g, '')
  const preNorm = prefix.replace(/\s+/g, '').slice(-CONTEXT_LEN)
  const rightNorm = right.replace(/\s+/g, '')
  const sufNorm = suffix.replace(/\s+/g, '').slice(0, CONTEXT_LEN)
  const preScore = Math.max(preRaw, preNorm ? commonSuffixLen(leftNorm, preNorm) : 0)
  const sufScore = Math.max(sufRaw, sufNorm ? commonPrefixLen(rightNorm, sufNorm) : 0)

  const distPenalty = offsetHint != null ? Math.min(12, Math.abs(idx - offsetHint) / 60) : 0
  return preScore * 3 + sufScore * 3 - distPenalty
}

function pickBestExactHit(
  text: string,
  needle: string,
  prefix: string,
  suffix: string,
  offsetHint?: number,
  minIdx = 0,
): { start: number; end: number } | null {
  if (!needle) return null
  const hits = allOccurrences(text, needle).filter((idx) => idx >= minIdx)
  if (!hits.length) return null
  let bestIdx = hits[0]!
  if (hits.length > 1) {
    let bestScore = -Infinity
    for (const idx of hits) {
      const s = scoreOccurrenceInText(text, idx, needle.length, prefix, suffix, offsetHint)
      if (s > bestScore) {
        bestScore = s
        bestIdx = idx
      }
    }
  }
  return { start: bestIdx, end: bestIdx + needle.length }
}

function pickBestCompactHit(
  text: string,
  compact: CompactTextIndex,
  needle: string,
  prefix: string,
  suffix: string,
  offsetHint?: number,
  minOrigIdx = 0,
): { start: number; end: number } | null {
  const compactNeedle = needle.replace(/\s+/g, '')
  if (!compactNeedle || !compact.text) return null
  const hits = allOccurrences(compact.text, compactNeedle)
  if (!hits.length) return null
  let best: { start: number; end: number } | null = null
  let bestScore = -Infinity
  for (const hit of hits) {
    const start = compact.toOrig[hit]
    const last = compact.toOrig[hit + compactNeedle.length - 1]
    if (start == null || last == null || start < minOrigIdx) continue
    const end = last + 1
    const s = scoreOccurrenceInText(text, start, end - start, prefix, suffix, offsetHint)
    if (s > bestScore) {
      bestScore = s
      best = { start, end }
    }
  }
  return best
}

type TextQuoteQuery = {
  quote: string
  prefix?: string
  suffix?: string
  offsetHint?: number
}

/**
 * 参考 `comment-anchor.ts` 的分层定位模型（W3C TextQuoteSelector）：
 * 1. 全文精确匹配 + prefix/suffix/offsetHint 上下文打分消歧
 * 2. 去空白归一化匹配 + 原坐标上下文打分消歧（兼容空段/软换行差异）
 * 3. 多段首尾锚点块对齐（长改动内部被后续微调时仍能覆盖整段区间）
 * 4. prefix/suffix 边界夹逼与局部 Dice 相似度模糊恢复
 */
function resolveQuoteInIndexedDoc(
  indexed: IndexedDoc,
  query: TextQuoteQuery,
  compactRef: { value: CompactTextIndex | null },
  allowFuzzy = true,
): AgentEditRange | null {
  const quote = query.quote.replace(/^\n+|\n+$/g, '')
  if (!quote.trim() || !indexed.text) return null
  const prefix = query.prefix ?? ''
  const suffix = query.suffix ?? ''
  const offsetHint = query.offsetHint

  const toDocRange = (span: { start: number; end: number } | null): AgentEditRange | null => {
    if (!span) return null
    const resolved = charRangeToDocRange(indexed, span.start, span.end)
    return resolved ? { from: resolved.from, to: resolved.to } : null
  }

  // Tier 1: exact match disambiguated by prefix / suffix / offsetHint
  const exact = pickBestExactHit(indexed.text, quote, prefix, suffix, offsetHint)
  if (exact) return toDocRange(exact)

  // Tier 2: whitespace-normalized match disambiguated on original coordinates
  if (!compactRef.value) compactRef.value = buildCompactTextIndex(indexed.text)
  const compact = compactRef.value
  const compactHit = pickBestCompactHit(indexed.text, compact, quote, prefix, suffix, offsetHint)
  if (compactHit) return toDocRange(compactHit)

  // Tier 3: multi-block head + tail anchor alignment (handles large passages with minor later edits)
  const blocks = quote
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (blocks.length >= 2) {
    const head = blocks[0]!
    const tail = blocks[blocks.length - 1]!
    const headSuffix = blocks[1] ?? ''
    const tailPrefix = blocks[blocks.length - 2] ?? ''
    const headHit =
      pickBestExactHit(indexed.text, head, prefix, headSuffix, offsetHint) ??
      pickBestCompactHit(indexed.text, compact, head, prefix, headSuffix, offsetHint)
    if (headHit) {
      const expectedTailOffset = headHit.start + Math.max(0, quote.length - tail.length)
      const tailHit =
        pickBestExactHit(indexed.text, tail, tailPrefix, suffix, expectedTailOffset, headHit.start) ??
        pickBestCompactHit(indexed.text, compact, tail, tailPrefix, suffix, expectedTailOffset, headHit.start)
      if (tailHit && tailHit.end > headHit.start) {
        return toDocRange({ start: headHit.start, end: tailHit.end })
      }
    }
  }

  if (!allowFuzzy) return null

  // Tier 4: prefix+suffix boundary bracket & bounded local/full fuzzy recovery (from comment-anchor)
  const anchor = {
    blockId: '',
    quote,
    prefix: prefix.slice(-CONTEXT_LEN),
    suffix: suffix.slice(0, CONTEXT_LEN),
    offset: offsetHint ?? 0,
  }
  const hasBracket = anchor.prefix.trim().length >= 2 && anchor.suffix.trim().length >= 2
  const canSlide = quote.length <= FUZZY_MAX_QUOTE_LEN
  if (hasBracket || canSlide) {
    if (offsetHint != null) {
      const winStart = Math.max(0, offsetHint - FUZZY_LOCAL_WINDOW)
      const winEnd = Math.min(indexed.text.length, offsetHint + quote.length + FUZZY_LOCAL_WINDOW)
      const localFuzzy = fuzzyMatchInText(indexed.text, anchor, 0.65, winStart, winEnd)
      if (localFuzzy) return toDocRange(localFuzzy)
    }
    if (hasBracket || (canSlide && indexed.text.length <= 4000)) {
      const fullFuzzy = fuzzyMatchInText(indexed.text, anchor, 0.78)
      if (fullFuzzy) return toDocRange(fullFuzzy)
    }
  }

  return null
}

/**
 * 当 hunk 同时给出 `before_text` 与 `text` 时，在**同构纯文本**层面对齐公共前后缀，
 * 精准定位被修改的词句并把未改动的前后内容并入上下文；若几乎整句重写或仅改格式（如加粗），则高亮整段。
 */
function refineQuoteWithBefore(
  quotePlain: string,
  beforePlain: string,
  prefixPlain: string,
  suffixPlain: string,
): { quote: string; prefix: string; suffix: string } {
  if (!beforePlain || !quotePlain || beforePlain === quotePlain) {
    return { quote: quotePlain, prefix: prefixPlain, suffix: suffixPlain }
  }
  const pre = commonPrefixLen(beforePlain, quotePlain)
  const suf = commonSuffixLen(beforePlain.slice(pre), quotePlain.slice(pre))
  const unchanged = pre + suf
  const minLen = Math.min(beforePlain.length, quotePlain.length)
  if (unchanged < 6 && !(minLen > 0 && unchanged >= minLen * 0.3)) {
    return { quote: quotePlain, prefix: prefixPlain, suffix: suffixPlain }
  }
  let start = pre
  let end = quotePlain.length - suf
  while (start < end && quotePlain[start] === '\n') start += 1
  while (end > start && quotePlain[end - 1] === '\n') end -= 1
  const changed = quotePlain.slice(start, end)
  if (!changed.trim() || changed.length >= quotePlain.length) {
    return { quote: quotePlain, prefix: prefixPlain, suffix: suffixPlain }
  }
  const lead = quotePlain.slice(0, start)
  const trail = quotePlain.slice(end)
  const nextPrefix = lead ? (prefixPlain ? `${prefixPlain}\n${lead}` : lead) : prefixPlain
  const nextSuffix = trail ? (suffixPlain ? `${trail}\n${suffixPlain}` : trail) : suffixPlain
  return { quote: changed, prefix: nextPrefix, suffix: nextSuffix }
}

function contextLinesFromMarkdown(lines: readonly string[], startIdx: number, endIdx: number) {
  const pre: string[] = []
  for (let i = startIdx - 1; i >= 0 && pre.length < CONTEXT_LINES; i -= 1) {
    if (lines[i]?.trim()) pre.unshift(lines[i]!)
  }
  const suf: string[] = []
  for (let i = endIdx + 1; i < lines.length && suf.length < CONTEXT_LINES; i += 1) {
    if (lines[i]?.trim()) suf.push(lines[i]!)
  }
  return { prefix: pre.join('\n'), suffix: suf.join('\n') }
}

function estimateOffsetHint(markdown: string, startLine: number, indexedLen: number): number | undefined {
  if (!markdown || indexedLen <= 0) return undefined
  const lines = markdown.split('\n')
  const clamped = Math.min(Math.max(1, startLine), Math.max(lines.length, 1))
  let charsBefore = 0
  for (let i = 0; i < clamped - 1; i += 1) {
    charsBefore += (lines[i]?.length ?? 0) + 1
  }
  return Math.round((charsBefore / Math.max(1, markdown.length)) * indexedLen)
}

function normalizeRanges(ranges: readonly AgentEditRange[]): AgentEditRange[] {
  const sorted = ranges
    .filter((r) => r.to > r.from)
    .sort((a, b) => a.from - b.from || a.to - b.to)
  const merged: AgentEditRange[] = []
  for (const r of sorted) {
    const last = merged[merged.length - 1]
    if (last && r.from <= last.to) {
      if (r.to > last.to) last.to = r.to
    } else {
      merged.push({ from: r.from, to: r.to })
    }
  }
  return merged
}

export function posAtSnippet(doc: PmNode, snippet: string): number | null {
  const range = posRangeForOverlap(doc, snippet)
  return range?.from ?? null
}

/** 兼容导出：按同构纯文本与上下文分层模型匹配改动片段在文档中的区间。 */
export function posRangeForOverlap(
  doc: PmNode,
  added: string,
  editor?: Editor | null,
): { from: number; to: number } | null {
  const indexed = indexDoc(doc)
  if (!indexed.text) return null
  const compactRef: { value: CompactTextIndex | null } = { value: null }
  const plain = markdownToPlainText(added, editor)
  const hit = resolveQuoteInIndexedDoc(indexed, { quote: plain }, compactRef, false)
  if (hit) return hit
  if (plain !== added.trim() && added.trim()) {
    return resolveQuoteInIndexedDoc(indexed, { quote: added.trim() }, compactRef, false)
  }
  return null
}

function resolveHunkRange(
  indexed: IndexedDoc,
  compactRef: { value: CompactTextIndex | null },
  markdown: string,
  mdLines: readonly string[],
  hunk: ContentJumpHunk,
  editor?: Editor | null,
  allowFuzzy = true,
): AgentEditRange | null {
  const last = Math.max(mdLines.length, 1)
  const a = Math.min(Math.max(1, hunk.start_line), last) - 1
  const b = Math.min(Math.max(a, (hunk.end_line ?? hunk.start_line) - 1), last - 1)
  const rawText = hunk.text?.trim() ? hunk.text : mdLines.slice(a, b + 1).join('\n')
  if (!rawText.trim()) return null

  const fallbackCtx = contextLinesFromMarkdown(mdLines, a, b)
  const rawPrefix = hunk.prefix?.trim() ? hunk.prefix : fallbackCtx.prefix
  const rawSuffix = hunk.suffix?.trim() ? hunk.suffix : fallbackCtx.suffix
  const offsetHint = estimateOffsetHint(markdown, hunk.start_line, indexed.text.length)

  const quotePlain = markdownToPlainText(rawText, editor)
  const beforePlain = hunk.before_text?.trim() ? markdownToPlainText(hunk.before_text, editor) : ''
  const prefixPlain = rawPrefix ? markdownToPlainText(rawPrefix, editor) : ''
  const suffixPlain = rawSuffix ? markdownToPlainText(rawSuffix, editor) : ''

  const refined = refineQuoteWithBefore(quotePlain, beforePlain, prefixPlain, suffixPlain)

  // 1) 主路径：TipTap 同构纯文本 + 上下文消歧 + 分层恢复
  const primary = resolveQuoteInIndexedDoc(
    indexed,
    { quote: refined.quote, prefix: refined.prefix, suffix: refined.suffix, offsetHint },
    compactRef,
    allowFuzzy,
  )
  if (primary) return primary

  // 2) 备选路径：局部表格行（缺表头分隔符）或代码块内部行（保留原符号）
  const altFallback = markdownToPlainFallback(rawText)
  if (altFallback && altFallback !== quotePlain) {
    const altRefined = refineQuoteWithBefore(
      altFallback,
      hunk.before_text?.trim() ? markdownToPlainFallback(hunk.before_text) : '',
      prefixPlain,
      suffixPlain,
    )
    const altHit = resolveQuoteInIndexedDoc(
      indexed,
      { quote: altRefined.quote, prefix: altRefined.prefix, suffix: altRefined.suffix, offsetHint },
      compactRef,
      allowFuzzy,
    )
    if (altHit) return altHit
  }

  const rawTrimmed = stripBlockIdStamps(rawText).text.trim()
  if (rawTrimmed && rawTrimmed !== quotePlain && rawTrimmed !== altFallback) {
    const rawHit = resolveQuoteInIndexedDoc(
      indexed,
      { quote: rawTrimmed, prefix: prefixPlain, suffix: suffixPlain, offsetHint },
      compactRef,
      false,
    )
    if (rawHit) return rawHit
  }

  return null
}

/**
 * 按 blockId 递归查找任意深度（含分栏、表格、幻灯片、引用、列表内嵌套块）对应的 ProseMirror 区间。
 */
export function findBlockRangeById(doc: PmNode, blockId: string): AgentEditRange | null {
  const target = String(blockId ?? '').trim()
  if (!target) return null
  let found: { node: PmNode; pos: number } | null = null
  doc.descendants((node, pos) => {
    if (found) return false
    if (nodeBlockId(node) === target) {
      found = { node, pos }
      return false
    }
    if (node.isTextblock || node.isLeaf) return false
    return true
  })
  if (!found) return null
  const { node, pos } = found as { node: PmNode; pos: number }
  if (node.isTextblock) {
    const from = pos + 1
    const to = pos + node.nodeSize - 1
    return to > from ? { from, to } : { from: pos, to: pos + node.nodeSize }
  }
  let firstTextFrom = -1
  let lastTextTo = -1
  node.descendants((desc, relPos) => {
    if (desc.isTextblock && desc.content.size > 0) {
      const from = pos + 1 + relPos + 1
      const to = pos + 1 + relPos + desc.nodeSize - 1
      if (firstTextFrom < 0) firstTextFrom = from
      lastTextTo = to
      return false
    }
    if (desc.isLeaf) return false
    return true
  })
  if (firstTextFrom >= 0 && lastTextTo > firstTextFrom) {
    return { from: firstTextFrom, to: lastTextTo }
  }
  return { from: pos, to: pos + node.nodeSize }
}

/**
 * 将单处或多处（multi-hunk）数据改动精准解析为编辑器内的 ProseMirror 区间列表。
 */
export function posRangesForJump(
  doc: PmNode,
  markdown: string,
  jump: ContentJump,
  editor?: Editor | null,
  opts?: { allowFallback?: boolean },
): AgentEditRange[] {
  const jumpRec = jump as ContentJump & { blockId?: string; block_id?: string }
  const jumpBlockId = String(jumpRec.blockId ?? jumpRec.block_id ?? '').trim()
  const indexed = indexDoc(doc)
  if (!indexed.text) {
    if (jumpBlockId) {
      const hit = findBlockRangeById(doc, jumpBlockId)
      return hit ? [hit] : []
    }
    return []
  }
  const compactRef: { value: CompactTextIndex | null } = { value: null }
  const mdLines = markdown ? markdown.split('\n') : []
  const hunks: ContentJumpHunk[] = jump.hunks?.length
    ? jump.hunks
    : [
        {
          start_line: jump.start_line,
          end_line: jump.end_line,
          ...(jump.text ? { text: jump.text } : {}),
          ...(jump.before_text ? { before_text: jump.before_text } : {}),
          ...(jump.prefix ? { prefix: jump.prefix } : {}),
          ...(jump.suffix ? { suffix: jump.suffix } : {}),
        },
      ]

  const allowFallback = opts?.allowFallback !== false
  const ranges: AgentEditRange[] = []
  for (const hunk of hunks) {
    const hit = resolveHunkRange(indexed, compactRef, markdown, mdLines, hunk, editor, allowFallback)
    if (hit) ranges.push(hit)
  }
  if (ranges.length) return normalizeRanges(ranges)

  if (jumpBlockId) {
    const blockHit = findBlockRangeById(doc, jumpBlockId)
    if (blockHit) return [blockHit]
  }

  if (!allowFallback) return []
  const startSnippet = snippetAtLine(markdown, jump.start_line)
  if (!startSnippet) return []
  const offsetHint = estimateOffsetHint(markdown, jump.start_line, indexed.text.length)
  const fallback = resolveQuoteInIndexedDoc(indexed, { quote: startSnippet, offsetHint }, compactRef, false)
  return fallback ? [fallback] : []
}

export function posRangeForJump(
  doc: PmNode,
  markdown: string,
  jump: ContentJump,
  editor?: Editor | null,
): { from: number; to: number } | null {
  return posRangesForJump(doc, markdown, jump, editor)[0] ?? null
}

export function tryContentJump(editor: Editor, markdown: string, recordId: string, force = false) {
  if (!pending || editor.isDestroyed) return false
  if (!jumpMatchesRecord(pending, recordId)) return false
  if (!jumpHostOk(editor)) return false
  if (!force) {
    const hasTarget = Boolean(pending.text?.trim() || pending.hunks?.length || markdown.trim())
    if (hasTarget && posRangesForJump(editor.state.doc, markdown, pending, editor, { allowFallback: false }).length === 0) {
      return false
    }
  }
  applyContentJump(editor, markdown, pending, { navigate: pending.navigate === true })
  scheduleConsume(pending.navigate ? 400 : 0)
  return true
}

/** Agent 写正文：只标改动，不 focus、不滚视口。navigate 仅给用户主动跳转。 */
export function applyContentJump(
  editor: Editor,
  markdown: string,
  jump: ContentJump,
  opts?: { navigate?: boolean },
) {
  const ranges = posRangesForJump(editor.state.doc, markdown, jump, editor)
  applyAgentEditMark(editor, ranges)
  if (!opts?.navigate) return
  const pos = safeTextPos(editor.state.doc, ranges[0]?.from ?? 1)
  try {
    editor.chain().focus().setTextSelection(pos).run()
  } catch {
    editor.commands.focus()
  }
  try {
    editor.commands.scrollIntoView()
  } catch {
    /* jsdom 没有 layout */
  }
  scrollCaret(editor, pos)
  applyAgentEditMark(editor, ranges)
}

export function resolveOutlineBlock(editor: Editor, pos: number): HTMLElement | null {
  const mapped = editor.view.domAtPos(pos)
  const node = mapped.node
  const el = node instanceof Element ? node : node.parentElement
  if (!(el instanceof HTMLElement)) return null
  return el.closest<HTMLElement>('h1, h2, h3, p, li, blockquote, pre, table, .page-block') ?? el
}

function scrollCaret(editor: Editor, pos: number) {
  const block = resolveOutlineBlock(editor, pos)
  if (block) scrollOutlineTarget(block)
}

function safeTextPos(doc: PmNode, pos: number) {
  const size = doc.content.size
  const clamped = Math.min(Math.max(1, pos), Math.max(1, size))
  try {
    const $pos = doc.resolve(clamped)
    if ($pos.parent.inlineContent) return $pos.pos
  } catch {
    /* fall through */
  }
  let found = 1
  doc.descendants((node, at) => {
    if (node.isTextblock) {
      found = Math.min(at + 1, size)
      return false
    }
  })
  return found
}

if (typeof window !== 'undefined') {
  window.addEventListener(CONTENT_JUMP_EVENT, (event) => {
    rememberContentJump((event as CustomEvent).detail)
  })
}
