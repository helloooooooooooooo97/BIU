import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { collapseDiffContext, computeLineDiff } from './text-diff.ts'

describe('core-file-system shared text-diff (fast-diff Myers O(ND))', () => {
  it('handles empty inputs, identical inputs, and CRLF normalization', () => {
    assert.deepEqual(computeLineDiff('', ''), [])
    assert.deepEqual(computeLineDiff('a\r\nb', 'a\nb'), [
      { type: 'same', text: 'a', oldLine: 1, newLine: 1 },
      { type: 'same', text: 'b', oldLine: 2, newLine: 2 },
    ])
    assert.deepEqual(collapseDiffContext(computeLineDiff('a\nb', 'a\nb')), [])
  })

  it('produces minimal Myers diff on >500-line documents without a 500-line cliff', () => {
    const base = Array.from({ length: 800 }, (_, i) => `line-${i + 1}`)
    const next = [...base]
    next[100] = 'line-101-edited'
    next[650] = 'line-651-edited'

    const lines = computeLineDiff(base.join('\n'), next.join('\n'))
    const dels = lines.filter((l) => l.type === 'del')
    const adds = lines.filter((l) => l.type === 'add')
    const sames = lines.filter((l) => l.type === 'same')

    assert.deepEqual(
      dels.map((l) => [l.oldLine, l.text]),
      [
        [101, 'line-101'],
        [651, 'line-651'],
      ],
    )
    assert.deepEqual(
      adds.map((l) => [l.newLine, l.text]),
      [
        [101, 'line-101-edited'],
        [651, 'line-651-edited'],
      ],
    )
    assert.equal(sames.length, 798)

    const hunks = collapseDiffContext(lines, 2)
    assert.equal(hunks.filter((h) => h.kind === 'collapse').length, 3)
  })
})
