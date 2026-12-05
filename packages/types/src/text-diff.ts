import fastDiff from 'fast-diff'

export type DiffLine = { type: 'add' | 'remove' | 'equal'; text: string; oldLine?: number; newLine?: number }
export type DiffSpan = { type: 'add' | 'remove' | 'equal'; text: string }
export type DiffStats = { added: number; removed: number }
export type DiffHunkItem = { kind: 'line'; line: DiffLine } | { kind: 'collapse'; count: number }

/** Character-level Myers diff via `fast-diff`. */
export function textDiff(oldText: string, newText: string): DiffSpan[] {
  const a = String(oldText ?? '')
  const b = String(newText ?? '')
  if (a === b) return a ? [{ type: 'equal', text: a }] : []
  return fastDiff(a, b)
    .filter(([, text]) => text.length > 0)
    .map(([op, text]) => ({
      type: op === fastDiff.INSERT ? 'add' : op === fastDiff.DELETE ? 'remove' : 'equal',
      text,
    }))
}

const MAX_BMP_LINES = 0x10000 - (0xdfff - 0xd800 + 1)

function splitLines(value: string | null | undefined): string[] {
  const norm = String(value ?? '').replace(/\r\n?/g, '\n')
  return norm ? norm.split('\n') : []
}

function encodeLines(a: readonly string[], b: readonly string[]) {
  const toCode = new Map<string, number>()
  const toLine = new Map<number, string>()
  let next = 0
  const encode = (lines: readonly string[]): string | null => {
    const out = new Array<string>(lines.length)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      let code = toCode.get(line)
      if (code === undefined) {
        if (toCode.size >= MAX_BMP_LINES) return null
        code = next
        next = next + 1 === 0xd800 ? 0xe000 : next + 1
        toCode.set(line, code)
        toLine.set(code, line)
      }
      out[i] = String.fromCharCode(code)
    }
    return out.join('')
  }
  const encodedA = encode(a)
  const encodedB = encodedA === null ? null : encode(b)
  return encodedA !== null && encodedB !== null ? { encodedA, encodedB, toLine } : null
}

/** Myers O(ND) line diff via `fast-diff` with BMP line encoding and O(N) prefix/suffix stripping. */
export function lineDiff(oldText: string, newText: string): DiffLine[] {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  if (!a.length && !b.length) return []

  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++

  const out: DiffLine[] = []
  for (let i = 0; i < prefix; i++) out.push({ type: 'equal', text: a[i]!, oldLine: i + 1, newLine: i + 1 })

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)
  const encoded = midA.length && midB.length ? encodeLines(midA, midB) : null
  if (encoded) {
    let oldLine = prefix + 1
    let newLine = prefix + 1
    for (const [op, chunk] of fastDiff(encoded.encodedA, encoded.encodedB)) {
      for (let k = 0; k < chunk.length; k++) {
        const text = encoded.toLine.get(chunk.charCodeAt(k)) ?? ''
        if (op === fastDiff.EQUAL) out.push({ type: 'equal', text, oldLine: oldLine++, newLine: newLine++ })
        else if (op === fastDiff.DELETE) out.push({ type: 'remove', text, oldLine: oldLine++ })
        else out.push({ type: 'add', text, newLine: newLine++ })
      }
    }
  } else {
    for (let i = 0; i < midA.length; i++) out.push({ type: 'remove', text: midA[i]!, oldLine: prefix + i + 1 })
    for (let j = 0; j < midB.length; j++) out.push({ type: 'add', text: midB[j]!, newLine: prefix + j + 1 })
  }

  for (let k = 0; k < suffix; k++) {
    const oi = a.length - suffix + k
    const ni = b.length - suffix + k
    out.push({ type: 'equal', text: a[oi]!, oldLine: oi + 1, newLine: ni + 1 })
  }
  return out
}

export function diffStats(lines: readonly DiffLine[]): DiffStats {
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.type === 'add') added++
    else if (line.type === 'remove') removed++
  }
  return { added, removed }
}

/** Collapse long unchanged runs while preserving `context` equal lines around each change. */
export function collapseDiffContext(lines: readonly DiffLine[], context = 3): DiffHunkItem[] {
  const radius = Math.max(0, Math.floor(context))
  const keep = new Uint8Array(lines.length)
  let changed = false
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.type === 'equal') continue
    changed = true
    for (let k = Math.max(0, i - radius), end = Math.min(lines.length - 1, i + radius); k <= end; k++) keep[k] = 1
  }
  if (!changed) return []
  const out: DiffHunkItem[] = []
  let skipped = 0
  for (let i = 0; i < lines.length; i++) {
    if (keep[i]) {
      if (skipped) {
        out.push({ kind: 'collapse', count: skipped })
        skipped = 0
      }
      out.push({ kind: 'line', line: lines[i]! })
    } else skipped++
  }
  if (skipped) out.push({ kind: 'collapse', count: skipped })
  return out
}
