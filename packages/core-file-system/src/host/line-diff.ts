export type LineDiffStats = {
  added: number
  removed: number
  jump_line: number
}

function firstChangeLine(beforeLines: string[], afterLines: string[]) {
  const n = Math.min(beforeLines.length, afterLines.length)
  let i = 0
  while (i < n && beforeLines[i] === afterLines[i]) i += 1
  return Math.min(i + 1, Math.max(afterLines.length, 1))
}

const MAX_LCS_CELLS = 40_000

function lcsLength(a: string[], b: string[]) {
  // Ensure inner loop iterates over the shorter dimension to keep row buffers tiny.
  const [rows, cols] = a.length >= b.length ? [a, b] : [b, a]
  const n = rows.length
  const m = cols.length
  let prev = new Uint32Array(m + 1)
  let cur = new Uint32Array(m + 1)
  for (let i = 1; i <= n; i++) {
    const rowVal = rows[i - 1]
    cur[0] = 0
    for (let j = 1; j <= m; j++) {
      cur[j] = rowVal === cols[j - 1] ? prev[j - 1]! + 1 : prev[j]! > cur[j - 1]! ? prev[j]! : cur[j - 1]!
    }
    const tmp = prev
    prev = cur
    cur = tmp
  }
  return prev[m]!
}

function bagCounts(lines: string[], start: number, end: number) {
  const bag = new Map<string, number>()
  for (let i = start; i < end; i++) {
    const line = lines[i]!
    bag.set(line, (bag.get(line) ?? 0) + 1)
  }
  return bag
}

export function diffLineStats(before: string, after: string): LineDiffStats {
  if (before === after) return { added: 0, removed: 0, jump_line: 1 }
  const a = before.split('\n')
  const b = after.split('\n')

  // Trim identical prefix & suffix lines first so edits to large docs avoid O(N*M) DP work.
  const minLen = Math.min(a.length, b.length)
  let start = 0
  while (start < minLen && a[start] === b[start]) start += 1
  const jump_line = Math.min(start + 1, Math.max(b.length, 1))

  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1
    endB -= 1
  }

  const lenA = endA - start
  const lenB = endB - start
  if (lenA === 0 || lenB === 0) {
    return { added: lenB, removed: lenA, jump_line }
  }

  if (lenA * lenB <= MAX_LCS_CELLS) {
    const lcs = lcsLength(a.slice(start, endA), b.slice(start, endB))
    return { added: lenB - lcs, removed: lenA - lcs, jump_line }
  }

  const left = bagCounts(a, start, endA)
  let shared = 0
  for (let i = start; i < endB; i++) {
    const line = b[i]!
    const n = left.get(line) ?? 0
    if (n > 0) {
      shared += 1
      left.set(line, n - 1)
    }
  }
  return { added: lenB - shared, removed: lenA - shared, jump_line }
}

function visibleChars(s: string) {
  let n = 0
  for (let k = 0; k < s.length; k++) {
    const c = s.charCodeAt(k)
    if (c !== 10 && c !== 13) n += 1
  }
  return n
}

/** 共同前后缀之外的中间段：多了多少字、少了多少字（不计换行）。跳行仍按第一处行变化。 */
export function diffCharStats(before: string, after: string): LineDiffStats {
  if (before === after) return { added: 0, removed: 0, jump_line: 1 }
  let i = 0
  const min = Math.min(before.length, after.length)
  while (i < min && before[i] === after[i]) i += 1
  let j = 0
  while (j < min - i && before[before.length - 1 - j] === after[after.length - 1 - j]) j += 1
  return {
    added: visibleChars(after.slice(i, after.length - j)),
    removed: visibleChars(before.slice(i, before.length - j)),
    jump_line: firstChangeLine(before.split('\n'), after.split('\n')),
  }
}
