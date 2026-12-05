import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { collapseDiffContext, diffStats, lineDiff } from './text-diff.ts'

describe('text-diff', () => {
  test('handles empty and identical strings', () => {
    assert.deepEqual(lineDiff('', ''), [])
    assert.deepEqual(diffStats([]), { added: 0, removed: 0 })

    const same = lineDiff('alpha\nbeta', 'alpha\nbeta')
    assert.deepEqual(same, [
      { type: 'equal', text: 'alpha', oldLine: 1, newLine: 1 },
      { type: 'equal', text: 'beta', oldLine: 2, newLine: 2 },
    ])
    assert.deepEqual(diffStats(same), { added: 0, removed: 0 })
    assert.deepEqual(collapseDiffContext(same), [])
  })

  test('computes additions, removals, line numbers, and CRLF normalization', () => {
    const lines = lineDiff('a\r\nb\r\nc', 'a\nx\nc\nd')
    assert.deepEqual(lines, [
      { type: 'equal', text: 'a', oldLine: 1, newLine: 1 },
      { type: 'remove', text: 'b', oldLine: 2 },
      { type: 'add', text: 'x', newLine: 2 },
      { type: 'equal', text: 'c', oldLine: 3, newLine: 3 },
      { type: 'add', text: 'd', newLine: 4 },
    ])
    assert.deepEqual(diffStats(lines), { added: 2, removed: 1 })
  })

  test('handles empty-to-content and content-to-empty cleanly', () => {
    const created = lineDiff('', 'one\ntwo')
    assert.deepEqual(created, [
      { type: 'add', text: 'one', newLine: 1 },
      { type: 'add', text: 'two', newLine: 2 },
    ])
    assert.deepEqual(diffStats(created), { added: 2, removed: 0 })

    const deleted = lineDiff('one\ntwo', '')
    assert.deepEqual(deleted, [
      { type: 'remove', text: 'one', oldLine: 1 },
      { type: 'remove', text: 'two', oldLine: 2 },
    ])
    assert.deepEqual(diffStats(deleted), { added: 0, removed: 2 })
  })

  test('computes accurate Myers diff on >600-line inputs without 400-line degradation cliff', () => {
    const before = Array.from({ length: 700 }, (_, i) => `line-${i + 1}`)
    const after = [...before]
    after[5] = 'line-6-edited'
    after.splice(350, 0, 'inserted-middle-1', 'inserted-middle-2')
    after.splice(690, 1)

    const diff = lineDiff(before.join('\n'), after.join('\n'))
    const stats = diffStats(diff)
    assert.deepEqual(stats, { added: 3, removed: 2 })

    const equalCount = diff.filter((l) => l.type === 'equal').length
    assert.equal(equalCount, 698)
  })

  test('collapses long unchanged context runs around hunks', () => {
    const before = Array.from({ length: 20 }, (_, i) => `row-${i + 1}`)
    const after = [...before]
    after[9] = 'row-10-changed'

    const diff = lineDiff(before.join('\n'), after.join('\n'))
    const hunks = collapseDiffContext(diff, 2)

    assert.equal(hunks[0]?.kind, 'collapse')
    if (hunks[0]?.kind === 'collapse') assert.equal(hunks[0].count, 7)

    const last = hunks.at(-1)
    assert.equal(last?.kind, 'collapse')
    if (last?.kind === 'collapse') assert.equal(last.count, 8)

    const visibleLines = hunks
      .filter((item): item is { kind: 'line'; line: (typeof diff)[number] } => item.kind === 'line')
      .map((item) => `${item.line.type}:${item.line.text}`)
    assert.deepEqual(visibleLines, [
      'equal:row-8',
      'equal:row-9',
      'remove:row-10',
      'add:row-10-changed',
      'equal:row-11',
      'equal:row-12',
    ])
  })
})
