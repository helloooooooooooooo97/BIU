import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { collapseDiffContext, diffStats, lineDiff } from './text-diff.ts'

describe('@biu/types/text-diff', () => {
  test('handles empty, identical, add/remove, and CRLF inputs', () => {
    assert.deepEqual(lineDiff('', ''), [])
    assert.deepEqual(diffStats([]), { added: 0, removed: 0 })
    const same = lineDiff('alpha\r\nbeta', 'alpha\nbeta')
    assert.deepEqual(same, [
      { type: 'equal', text: 'alpha', oldLine: 1, newLine: 1 },
      { type: 'equal', text: 'beta', oldLine: 2, newLine: 2 },
    ])
    assert.deepEqual(collapseDiffContext(same), [])

    const changed = lineDiff('a\r\nb\r\nc', 'a\nx\nc\nd')
    assert.deepEqual(changed, [
      { type: 'equal', text: 'a', oldLine: 1, newLine: 1 },
      { type: 'remove', text: 'b', oldLine: 2 },
      { type: 'add', text: 'x', newLine: 2 },
      { type: 'equal', text: 'c', oldLine: 3, newLine: 3 },
      { type: 'add', text: 'd', newLine: 4 },
    ])
    assert.deepEqual(diffStats(changed), { added: 2, removed: 1 })
    assert.deepEqual(diffStats(lineDiff('', 'one\ntwo')), { added: 2, removed: 0 })
    assert.deepEqual(diffStats(lineDiff('one\ntwo', '')), { added: 0, removed: 2 })
  })

  test('computes Myers diff on >700-line inputs and collapses context', () => {
    const before = Array.from({ length: 750 }, (_, i) => `line-${i + 1}`)
    const after = [...before]
    after[5] = 'line-6-edited'
    after.splice(350, 0, 'mid-1', 'mid-2')
    after.splice(700, 1)

    const diff = lineDiff(before.join('\n'), after.join('\n'))
    assert.deepEqual(diffStats(diff), { added: 3, removed: 2 })
    assert.equal(diff.filter((l) => l.type === 'equal').length, 748)

    const hunks = collapseDiffContext(diff, 2)
    assert.equal(hunks.filter((h) => h.kind === 'collapse').length, 4)
  })
})
