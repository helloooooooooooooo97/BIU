import type { EditorMark, EditorNode } from './types.ts'
import { stableNodeJson } from './block-ids.ts'

const INLINE_ESCAPE_RE = /^[\\`*_{}[\]()#+\-.!~$|<>]/
const MENTION_TOKEN_AT_RE = /^\[@((?:\s+\w+=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))*)\s*\]/
const MENTION_ATTR_RE = /(\w+)=(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/g
const VALID_MENTION_ID_RE = /^(page|block|tag|session)\/\S+$/

function sameEditorMarks(a: readonly EditorMark[] | undefined, b: readonly EditorMark[] | undefined): boolean {
  const al = a?.length ?? 0
  const bl = b?.length ?? 0
  if (al !== bl) return false
  for (let i = 0; i < al; i += 1) {
    if (a![i]!.type !== b![i]!.type) return false
    if (stableNodeJson(a![i]!.attrs ?? null) !== stableNodeJson(b![i]!.attrs ?? null)) return false
  }
  return true
}

function appendInlineText(out: EditorNode[], text: string, marks?: EditorMark[]) {
  if (!text) return
  const cleanMarks = marks && marks.length > 0 ? marks : undefined
  const prev = out[out.length - 1]
  if (prev && prev.type === 'text' && sameEditorMarks(prev.marks, cleanMarks)) {
    prev.text = `${prev.text ?? ''}${text}`
    return
  }
  out.push(cleanMarks ? { type: 'text', text, marks: cleanMarks } : { type: 'text', text })
}

function applyMarkToInlineNodes(nodes: EditorNode[], mark: EditorMark): EditorNode[] {
  return nodes.map((node) => {
    if (node.type !== 'text') return node
    const existing = Array.isArray(node.marks) ? node.marks : []
    if (existing.some((m) => m.type === mark.type)) return node
    return { ...node, marks: [...existing, mark] }
  })
}

function findClosingBackticks(src: string, from: number, tickLen: number): number {
  const len = src.length
  let j = from
  while (j < len) {
    if (src[j] === '`') {
      const start = j
      while (j < len && src[j] === '`') j += 1
      if (j - start === tickLen) return start
    } else {
      j += 1
    }
  }
  return -1
}

function findClosingMathDollar(src: string, openIdx: number): number {
  const len = src.length
  if (openIdx + 1 >= len) return -1
  const first = src[openIdx + 1]!
  if (first === '$' || /\s/.test(first)) return -1
  let j = openIdx + 1
  while (j < len) {
    const ch = src[j]!
    if (ch === '\n') return -1
    if (ch === '\\') {
      j += 2
      continue
    }
    if (ch === '$') {
      if (j > openIdx + 1 && !/\s/.test(src[j - 1]!) && src[j + 1] !== '$' && !/[0-9]/.test(src[j + 1] ?? '')) {
        return j
      }
      return -1
    }
    j += 1
  }
  return -1
}

function findClosingBracket(src: string, openIdx: number): number {
  const len = src.length
  let depth = 1
  let j = openIdx + 1
  while (j < len) {
    const ch = src[j]!
    if (ch === '\\') {
      j += 2
      continue
    }
    if (ch === '`') {
      let end = j
      while (end < len && src[end] === '`') end += 1
      const tickLen = end - j
      const close = findClosingBackticks(src, end, tickLen)
      if (close >= 0) {
        j = close + tickLen
        continue
      }
      j = end
      continue
    }
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) return j
    }
    j += 1
  }
  return -1
}

function parseParenTarget(src: string, openParenIdx: number): { href: string; title?: string; endIdx: number } | null {
  const len = src.length
  if (src[openParenIdx] !== '(') return null
  let j = openParenIdx + 1
  while (j < len && (src[j] === ' ' || src[j] === '\t')) j += 1
  if (j >= len) return null

  let href = ''
  if (src[j] === '<') {
    j += 1
    const start = j
    while (j < len && src[j] !== '>' && src[j] !== '\n') {
      if (src[j] === '\\' && j + 1 < len) {
        j += 2
        continue
      }
      j += 1
    }
    if (j >= len || src[j] !== '>') return null
    href = src.slice(start, j).trim()
    j += 1
  } else {
    const start = j
    let parenDepth = 0
    while (j < len) {
      const ch = src[j]!
      if (ch === '\\' && j + 1 < len) {
        j += 2
        continue
      }
      if (ch === '(') {
        parenDepth += 1
        j += 1
        continue
      }
      if (ch === ')') {
        if (parenDepth === 0) break
        parenDepth -= 1
        j += 1
        continue
      }
      if (/\s/.test(ch)) break
      j += 1
    }
    href = src.slice(start, j).trim()
  }

  while (j < len && (src[j] === ' ' || src[j] === '\t')) j += 1
  let title: string | undefined
  if (j < len && (src[j] === '"' || src[j] === "'")) {
    const quote = src[j]!
    j += 1
    let buf = ''
    while (j < len && src[j] !== quote && src[j] !== '\n') {
      if (src[j] === '\\' && j + 1 < len) {
        buf += src[j + 1]!
        j += 2
        continue
      }
      buf += src[j]!
      j += 1
    }
    if (j >= len || src[j] !== quote) return null
    j += 1
    title = buf
    while (j < len && (src[j] === ' ' || src[j] === '\t')) j += 1
  }

  if (j >= len || src[j] !== ')') return null
  if (!href) return null
  return title !== undefined ? { href, title, endIdx: j + 1 } : { href, endIdx: j + 1 }
}

function findClosingInlineDelim(src: string, from: number, ch: '*' | '_' | '~', count: number): number {
  const len = src.length
  let j = from
  let innerSingleOpen = false
  let innerDoubleOpen = false

  while (j < len) {
    const c = src[j]!
    if (c === '\\') {
      j += 2
      continue
    }
    if (c === '`') {
      let end = j
      while (end < len && src[end] === '`') end += 1
      const tickLen = end - j
      const close = findClosingBackticks(src, end, tickLen)
      j = close >= 0 ? close + tickLen : end
      continue
    }
    if (c === '$' && src[j + 1] !== '$') {
      const close = findClosingMathDollar(src, j)
      if (close >= 0) {
        j = close + 1
        continue
      }
    }
    if (c === ch) {
      const runStart = j
      while (j < len && src[j] === ch) j += 1
      const runLen = j - runStart
      const prevChar = src[runStart - 1]
      const nextChar = src[j]
      const canCloseHere =
        runStart > from &&
        Boolean(prevChar) &&
        !/\s/.test(prevChar!) &&
        (ch !== '_' || !/[A-Za-z0-9]/.test(nextChar ?? ''))

      if (ch === '~') {
        if (runLen >= count && canCloseHere) return runStart
        continue
      }

      if (count === 3) {
        if (runLen >= 3 && canCloseHere) return runStart + (runLen - 3)
        continue
      }

      if (count === 2) {
        if (runLen === 1) {
          if (!innerSingleOpen) {
            if (
              Boolean(nextChar) &&
              !/\s/.test(nextChar!) &&
              (ch !== '_' || !/[A-Za-z0-9]/.test(prevChar ?? ''))
            ) {
              innerSingleOpen = true
            }
          } else if (canCloseHere) {
            innerSingleOpen = false
          }
          continue
        }
        if (runLen === 2) {
          if (canCloseHere && !innerSingleOpen) return runStart
          continue
        }
        if (runLen >= 3 && canCloseHere) {
          return innerSingleOpen ? runStart + (runLen - 2) : runStart
        }
        continue
      }

      // count === 1
      if (runLen === 2) {
        if (!innerDoubleOpen) {
          if (
            Boolean(nextChar) &&
            !/\s/.test(nextChar!) &&
            (ch !== '_' || !/[A-Za-z0-9]/.test(prevChar ?? ''))
          ) {
            innerDoubleOpen = true
          }
        } else if (canCloseHere) {
          innerDoubleOpen = false
        }
        continue
      }
      if (runLen === 1) {
        if (canCloseHere && !innerDoubleOpen) return runStart
        continue
      }
      if (runLen >= 3 && canCloseHere) {
        return innerDoubleOpen ? runStart + (runLen - 1) : runStart
      }
      continue
    }
    j += 1
  }
  return -1
}

export function parseInlineMarkdownToNodes(raw: string): EditorNode[] {
  if (!raw) return []
  const src = String(raw)
  const len = src.length
  const out: EditorNode[] = []
  let i = 0

  while (i < len) {
    const ch = src[i]!

    // 1. Backslash escape or trailing backslash hard break
    if (ch === '\\' && i + 1 < len) {
      const next = src[i + 1]!
      if (next === '\n') {
        out.push({ type: 'hardBreak' })
        i += 2
        continue
      }
      if (INLINE_ESCAPE_RE.test(next)) {
        appendInlineText(out, next)
        i += 2
        continue
      }
    }

    // 2. Hard break (\n inside inline text)
    if (ch === '\n') {
      const prev = out[out.length - 1]
      if (prev && prev.type === 'text' && (!prev.marks || prev.marks.length === 0) && typeof prev.text === 'string') {
        if (/ {2,}$/.test(prev.text)) {
          prev.text = prev.text.replace(/ {2,}$/, '')
          if (!prev.text) out.pop()
        }
      }
      out.push({ type: 'hardBreak' })
      i += 1
      continue
    }

    // 3. Inline code (`...`, ``...``, etc.) — no inner formatting parsed
    if (ch === '`') {
      let end = i
      while (end < len && src[end] === '`') end += 1
      const tickLen = end - i
      const close = findClosingBackticks(src, end, tickLen)
      if (close >= 0) {
        let code = src.slice(end, close)
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0) {
          code = code.slice(1, -1)
        }
        if (code.length > 0) {
          appendInlineText(out, code, [{ type: 'code' }])
        } else {
          appendInlineText(out, src.slice(i, close + tickLen))
        }
        i = close + tickLen
        continue
      }
      appendInlineText(out, src.slice(i, end))
      i = end
      continue
    }

    // 4. Inline math ($latex$) — skips $$ and currency like $100
    if (ch === '$' && src[i + 1] !== '$') {
      const close = findClosingMathDollar(src, i)
      if (close >= 0) {
        const latex = src.slice(i + 1, close)
        out.push({ type: 'inlineMath', attrs: { latex } })
        i = close + 1
        continue
      }
    }

    // 5. BIU mention token [@ id="page/..." label="..."]
    if (ch === '[' && src[i + 1] === '@') {
      const m = MENTION_TOKEN_AT_RE.exec(src.slice(i))
      if (m) {
        const attrs: Record<string, string> = {}
        MENTION_ATTR_RE.lastIndex = 0
        let am: RegExpExecArray | null
        while ((am = MENTION_ATTR_RE.exec(m[1] ?? ''))) {
          attrs[am[1]!] = (am[2] ?? am[3] ?? '').replace(/\\(["'\\])/g, '$1')
        }
        const mentionId = (attrs.id ?? '').trim()
        if (VALID_MENTION_ID_RE.test(mentionId)) {
          const label = (attrs.label ?? '').trim()
          out.push({
            type: 'mention',
            attrs: label ? { id: mentionId, label } : { id: mentionId },
          })
          i += m[0].length
          continue
        }
      }
    }

    // 6. Inline image ![alt](src)
    if (ch === '!' && src[i + 1] === '[') {
      const closeBracket = findClosingBracket(src, i + 1)
      if (closeBracket >= 0 && src[closeBracket + 1] === '(') {
        const target = parseParenTarget(src, closeBracket + 1)
        if (target) {
          const alt = src.slice(i + 2, closeBracket)
          out.push({
            type: 'image',
            attrs: target.title !== undefined
              ? { src: target.href, alt, title: target.title }
              : { src: target.href, alt },
          })
          i = target.endIdx
          continue
        }
      }
    }

    // 7. Inline link [text](href) (or serialized BIU mention [label](page|block|tag|session/...))
    if (ch === '[') {
      const closeBracket = findClosingBracket(src, i)
      if (closeBracket >= 0 && src[closeBracket + 1] === '(') {
        const target = parseParenTarget(src, closeBracket + 1)
        if (target) {
          const linkText = src.slice(i + 1, closeBracket)
          if (VALID_MENTION_ID_RE.test(target.href)) {
            out.push({
              type: 'mention',
              attrs: linkText ? { id: target.href, label: linkText } : { id: target.href },
            })
            i = target.endIdx
            continue
          }
          const inner = parseInlineMarkdownToNodes(linkText)
          const linkMark: EditorMark = { type: 'link', attrs: { href: target.href } }
          for (const node of applyMarkToInlineNodes(inner, linkMark)) {
            if (node.type === 'text') appendInlineText(out, node.text ?? '', node.marks)
            else out.push(node)
          }
          i = target.endIdx
          continue
        }
      }
    }

    // 8. Strikethrough ~~...~~
    if (ch === '~' && src[i + 1] === '~' && src[i + 2] !== '~' && src[i + 2] !== undefined && !/\s/.test(src[i + 2]!)) {
      const close = findClosingInlineDelim(src, i + 2, '~', 2)
      if (close >= 0) {
        const inner = parseInlineMarkdownToNodes(src.slice(i + 2, close))
        for (const node of applyMarkToInlineNodes(inner, { type: 'strike' })) {
          if (node.type === 'text') appendInlineText(out, node.text ?? '', node.marks)
          else out.push(node)
        }
        i = close + 2
        continue
      }
    }

    // 9. Emphasis & Strong (* / ** / *** and _ / __ / ___)
    if (ch === '*' || ch === '_') {
      let runEnd = i
      while (runEnd < len && src[runEnd] === ch) runEnd += 1
      const runLen = runEnd - i
      const prevChar = src[i - 1]
      const nextChar = src[runEnd]
      const canOpen =
        runLen <= 3 &&
        Boolean(nextChar) &&
        !/\s/.test(nextChar!) &&
        (ch !== '_' || !/[A-Za-z0-9]/.test(prevChar ?? ''))

      if (canOpen) {
        if (runLen === 3) {
          const close3 = findClosingInlineDelim(src, i + 3, ch, 3)
          if (close3 >= 0) {
            const inner = parseInlineMarkdownToNodes(src.slice(i + 3, close3))
            const marked = applyMarkToInlineNodes(applyMarkToInlineNodes(inner, { type: 'italic' }), { type: 'bold' })
            for (const node of marked) {
              if (node.type === 'text') appendInlineText(out, node.text ?? '', node.marks)
              else out.push(node)
            }
            i = close3 + 3
            continue
          }
          // Try outer ** (e.g. ***italic* bold**), then outer * (e.g. ***bold** italic*)
          const close2 = findClosingInlineDelim(src, i + 2, ch, 2)
          if (close2 >= 0) {
            const inner = parseInlineMarkdownToNodes(src.slice(i + 2, close2))
            for (const node of applyMarkToInlineNodes(inner, { type: 'bold' })) {
              if (node.type === 'text') appendInlineText(out, node.text ?? '', node.marks)
              else out.push(node)
            }
            i = close2 + 2
            continue
          }
          const close1 = findClosingInlineDelim(src, i + 1, ch, 1)
          if (close1 >= 0) {
            const inner = parseInlineMarkdownToNodes(src.slice(i + 1, close1))
            for (const node of applyMarkToInlineNodes(inner, { type: 'italic' })) {
              if (node.type === 'text') appendInlineText(out, node.text ?? '', node.marks)
              else out.push(node)
            }
            i = close1 + 1
            continue
          }
        } else if (runLen === 2) {
          const close2 = findClosingInlineDelim(src, i + 2, ch, 2)
          if (close2 >= 0) {
            const inner = parseInlineMarkdownToNodes(src.slice(i + 2, close2))
            for (const node of applyMarkToInlineNodes(inner, { type: 'bold' })) {
              if (node.type === 'text') appendInlineText(out, node.text ?? '', node.marks)
              else out.push(node)
            }
            i = close2 + 2
            continue
          }
        } else if (runLen === 1) {
          const close1 = findClosingInlineDelim(src, i + 1, ch, 1)
          if (close1 >= 0) {
            const inner = parseInlineMarkdownToNodes(src.slice(i + 1, close1))
            for (const node of applyMarkToInlineNodes(inner, { type: 'italic' })) {
              if (node.type === 'text') appendInlineText(out, node.text ?? '', node.marks)
              else out.push(node)
            }
            i = close1 + 1
            continue
          }
        }
      }

      appendInlineText(out, src.slice(i, runEnd))
      i = runEnd
      continue
    }

    // 10. Plain text run up to next special inline character
    const textStart = i
    i += 1
    while (i < len) {
      const next = src[i]!
      if (
        next === '\\' ||
        next === '\n' ||
        next === '`' ||
        next === '$' ||
        next === '!' ||
        next === '[' ||
        next === '~' ||
        next === '*' ||
        next === '_'
      ) {
        break
      }
      i += 1
    }
    appendInlineText(out, src.slice(textStart, i))
  }

  return out
}

function parseGfmRowCells(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  return trimmed.split('|').map((cell) => cell.trim())
}

function parseGfmAlignments(line: string): Array<'left' | 'center' | 'right' | null> {
  return parseGfmRowCells(line).map((spec) => {
    const s = spec.trim()
    const left = s.startsWith(':')
    const right = s.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    if (left) return 'left'
    return null
  })
}

export function parseGfmTableToNode(blockLines: string[]): EditorNode {
  const headerCells = parseGfmRowCells(blockLines[0] ?? '')
  const aligns = parseGfmAlignments(blockLines[1] ?? '')
  const colCount = Math.max(headerCells.length, aligns.length, 1)
  const rows: EditorNode[] = []

  const buildRow = (cells: string[], isHeader: boolean): EditorNode => {
    const rowCells: EditorNode[] = []
    for (let c = 0; c < colCount; c += 1) {
      const text = cells[c] ?? ''
      const align = aligns[c] ?? null
      const attrs: Record<string, unknown> = align ? { align } : {}
      rowCells.push({
        type: isHeader ? 'tableHeader' : 'tableCell',
        attrs,
        content: [{ type: 'paragraph', content: parseInlineMarkdownToNodes(text) }],
      })
    }
    return { type: 'tableRow', attrs: {}, content: rowCells }
  }

  rows.push(buildRow(headerCells, true))
  for (let r = 2; r < blockLines.length; r += 1) {
    rows.push(buildRow(parseGfmRowCells(blockLines[r] ?? ''), false))
  }
  return { type: 'table', attrs: {}, content: rows }
}
