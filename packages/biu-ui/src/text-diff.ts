import fastDiff from 'fast-diff'

export type DiffLine = {
  type: 'add' | 'remove' | 'equal'
  text: string
  oldLine?: number
  newLine?: number
}

export type DiffStats = {
  added: number
  removed: number
}

export type DiffHunkItem =
  | { kind: 'line'; line: DiffLine }
  | { kind: 'collapse'; count: number }

function normalizeNewlines(value: string | null | undefined): string {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function splitLines(value: string): string[] {
  const normalized = normalizeNewlines(value)
  if (!normalized) return []
  return normalized.split('\n')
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
 * Shared Myers O(ND) line-level diff backed by `fast-diff` with BMP line-to-codepoint encoding.
 * Strips common prefix/suffix in O(N) first so arbitrarily large diffs have no 400/500-line cliff.
 */
export function lineDiff(oldText: string, newText: string): DiffLine[] {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  if (!a.length && !b.length) return []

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
  for (let i = 0; i < prefix; i += 1) {
    out.push({ type: 'equal', text: a[i]!, oldLine: i + 1, newLine: i + 1 })
  }

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)

  if (midA.length > 0 || midB.length > 0) {
    if (midA.length === 0) {
      for (let j = 0; j < midB.length; j += 1) {
        out.push({ type: 'add', text: midB[j]!, newLine: prefix + j + 1 })
      }
    } else if (midB.length === 0) {
      for (let i = 0; i < midA.length; i += 1) {
        out.push({ type: 'remove', text: midA[i]!, oldLine: prefix + i + 1 })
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
              out.push({ type: 'equal', text, oldLine: oldCursor, newLine: newCursor })
              oldCursor += 1
              newCursor += 1
            } else if (op === fastDiff.DELETE) {
              out.push({ type: 'remove', text, oldLine: oldCursor })
              oldCursor += 1
            } else {
              out.push({ type: 'add', text, newLine: newCursor })
              newCursor += 1
            }
          }
        }
      } else {
        // Fallback only when >63,488 unique lines differ inside the changed middle region
        for (let i = 0; i < midA.length; i += 1) {
          out.push({ type: 'remove', text: midA[i]!, oldLine: prefix + i + 1 })
        }
        for (let j = 0; j < midB.length; j += 1) {
          out.push({ type: 'add', text: midB[j]!, newLine: prefix + j + 1 })
        }
      }
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    const oldIdx = a.length - suffix + k
    const newIdx = b.length - suffix + k
    out.push({ type: 'equal', text: a[oldIdx]!, oldLine: oldIdx + 1, newLine: newIdx + 1 })
  }

  return out
}

export function diffStats(lines: readonly DiffLine[]): DiffStats {
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.type === 'add') added += 1
    else if (line.type === 'remove') removed += 1
  }
  return { added, removed }
}

/** Collapse long unchanged runs while preserving `context` equal lines around each change. */
export function collapseDiffContext(lines: readonly DiffLine[], context = 3): DiffHunkItem[] {
  if (!lines.length) return []
  const radius = Math.max(0, Math.floor(context))
  const keep = new Uint8Array(lines.length)
  let anyChanged = false
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]!.type === 'equal') continue
    anyChanged = true
    const from = Math.max(0, i - radius)
    const to = Math.min(lines.length - 1, i + radius)
    for (let k = from; k <= to; k += 1) keep[k] = 1
  }
  if (!anyChanged) return []

  const out: DiffHunkItem[] = []
  let skipped = 0
  for (let i = 0; i < lines.length; i += 1) {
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
