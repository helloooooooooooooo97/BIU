import fastDiff from 'fast-diff'

export type DiffLine = {
  type: 'same' | 'add' | 'del'
  text: string
  oldLine?: number
  newLine?: number
}

function normalizeNewlines(value: string | null | undefined) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function splitLines(value: string): string[] {
  const norm = normalizeNewlines(value)
  if (!norm) return []
  return norm.split('\n')
}

// UTF-16 BMP single-code-unit space excluding surrogate range 0xD800..0xDFFF (63,488 unique lines)
const SURROGATE_START = 0xd800
const SURROGATE_END = 0xdfff
const MAX_UNIQUE_BMP_LINES = 0x10000 - (SURROGATE_END - SURROGATE_START + 1)

function nextSafeCodeUnit(current: number): number {
  let code = current + 1
  if (code === SURROGATE_START) code = SURROGATE_END + 1
  return code
}

function encodeLinesToCodepoints(
  a: readonly string[],
  b: readonly string[],
): { encodedA: string; encodedB: string; codeToLine: Map<number, string> } | null {
  const lineToCode = new Map<string, number>()
  const codeToLine = new Map<number, string>()
  let nextCode = 0

  const encodeSeq = (lines: readonly string[]): string | null => {
    const chars: string[] = new Array(lines.length)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      let code = lineToCode.get(line)
      if (code === undefined) {
        if (lineToCode.size >= MAX_UNIQUE_BMP_LINES) return null
        code = nextCode
        nextCode = nextSafeCodeUnit(nextCode)
        lineToCode.set(line, code)
        codeToLine.set(code, line)
      }
      chars[i] = String.fromCharCode(code)
    }
    return chars.join('')
  }

  const encodedA = encodeSeq(a)
  if (encodedA === null) return null
  const encodedB = encodeSeq(b)
  if (encodedB === null) return null
  return { encodedA, encodedB, codeToLine }
}

/**
 * 计算两段 Markdown/文本的逐行 Diff（支持行号）。
 * 基于 `fast-diff` 的 Myers O(ND) 算法与 BMP 行编码，消除大文档 500 行退化悬崖。
 */
export function computeLineDiff(before: string, after: string): DiffLine[] {
  const a = splitLines(before)
  const b = splitLines(after)
  if (!a.length && !b.length) return []

  // 先剥离共同前后缀，缩小中间比对范围
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const out: DiffLine[] = []
  for (let i = 0; i < prefix; i++) {
    out.push({ type: 'same', text: a[i]!, oldLine: i + 1, newLine: i + 1 })
  }

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)
  const n = midA.length
  const m = midB.length

  if (n > 0 || m > 0) {
    if (n === 0) {
      for (let j = 0; j < m; j++) {
        out.push({ type: 'add', text: midB[j]!, newLine: prefix + j + 1 })
      }
    } else if (m === 0) {
      for (let i = 0; i < n; i++) {
        out.push({ type: 'del', text: midA[i]!, oldLine: prefix + i + 1 })
      }
    } else {
      const encoded = encodeLinesToCodepoints(midA, midB)
      if (encoded) {
        const diffs = fastDiff(encoded.encodedA, encoded.encodedB)
        let oldCursor = prefix + 1
        let newCursor = prefix + 1
        for (const [op, chunk] of diffs) {
          for (let k = 0; k < chunk.length; k += 1) {
            const text = encoded.codeToLine.get(chunk.charCodeAt(k)) ?? ''
            if (op === fastDiff.EQUAL) {
              out.push({ type: 'same', text, oldLine: oldCursor, newLine: newCursor })
              oldCursor += 1
              newCursor += 1
            } else if (op === fastDiff.DELETE) {
              out.push({ type: 'del', text, oldLine: oldCursor })
              oldCursor += 1
            } else {
              out.push({ type: 'add', text, newLine: newCursor })
              newCursor += 1
            }
          }
        }
      } else {
        for (let i = 0; i < n; i++) {
          out.push({ type: 'del', text: midA[i]!, oldLine: prefix + i + 1 })
        }
        for (let j = 0; j < m; j++) {
          out.push({ type: 'add', text: midB[j]!, newLine: prefix + j + 1 })
        }
      }
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oldIdx = a.length - suffix + k
    const newIdx = b.length - suffix + k
    out.push({ type: 'same', text: a[oldIdx]!, oldLine: oldIdx + 1, newLine: newIdx + 1 })
  }

  return out
}

export type DiffHunkItem =
  | { kind: 'line'; line: DiffLine }
  | { kind: 'collapse'; count: number }

/** 按上下文行折叠未变更的长段，保留变更前后各 `context` 行。 */
export function collapseDiffContext(lines: DiffLine[], context = 3): DiffHunkItem[] {
  if (!lines.length) return []
  const keep = new Uint8Array(lines.length)
  let anyChanged = false
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.type === 'same') continue
    anyChanged = true
    const from = Math.max(0, i - context)
    const to = Math.min(lines.length - 1, i + context)
    for (let k = from; k <= to; k++) keep[k] = 1
  }
  if (!anyChanged) return []
  const out: DiffHunkItem[] = []
  let skipped = 0
  for (let i = 0; i < lines.length; i++) {
    if (keep[i]) {
      if (skipped > 0) {
        out.push({ kind: 'collapse', count: skipped })
        skipped = 0
      }
      out.push({ kind: 'line', line: lines[i]! })
    } else {
      skipped += 1
    }
  }
  if (skipped > 0) out.push({ kind: 'collapse', count: skipped })
  return out
}
