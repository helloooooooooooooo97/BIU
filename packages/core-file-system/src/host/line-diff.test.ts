import { test } from 'vitest'
import assert from 'node:assert/strict'
import { diffLineStats, diffCharStats } from './line-diff.ts'

test('diffLineStats counts inserted and deleted lines', () => {
  const stats = diffLineStats('a\nb\nc', 'a\nB\nc\nd')
  assert.equal(stats.removed, 1)
  assert.equal(stats.added, 2)
  assert.equal(stats.jump_line, 2)
})

test('diffCharStats counts inserted and deleted characters', () => {
  const stats = diffCharStats('hello', 'helXXlo')
  assert.equal(stats.added, 2)
  assert.equal(stats.removed, 0)
  const swapped = diffCharStats('abc', 'aXc')
  assert.equal(swapped.added, 1)
  assert.equal(swapped.removed, 1)
})

test('diffLineStats is zero when text is unchanged', () => {
  assert.deepEqual(diffLineStats('same\n', 'same\n'), { added: 0, removed: 0, jump_line: 1 })
})

test('diffLineStats trims common prefix/suffix and avoids synchronous DP stalls on large documents', () => {
  // 5000-line doc with 1 middle line changed: prefix/suffix trim makes DP O(1)
  const lines = Array.from({ length: 5000 }, (_, i) => `line-${i}`)
  const edited = [...lines]
  edited[2500] = 'line-2500-edited'
  const t0 = performance.now()
  const singleEdit = diffLineStats(lines.join('\n'), edited.join('\n'))
  const dtSingle = performance.now() - t0
  assert.deepEqual(singleEdit, { added: 1, removed: 1, jump_line: 2501 })
  assert.ok(dtSingle < 100, `expected fast prefix/suffix trim, got ${dtSingle}ms`)

  // 2000 completely rewritten lines: falls back to linear bag counts instead of O(N*M) DP
  const beforeBig = Array.from({ length: 2000 }, (_, i) => `old-${i}`).join('\n')
  const afterBig = Array.from({ length: 2000 }, (_, i) => `new-${i}`).join('\n')
  const t1 = performance.now()
  const bigStats = diffLineStats(beforeBig, afterBig)
  const dtBig = performance.now() - t1
  assert.deepEqual(bigStats, { added: 2000, removed: 2000, jump_line: 1 })
  assert.ok(dtBig < 100, `expected fast linear fallback, got ${dtBig}ms`)
})
