/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { ensureEditorLowlight, isEditorLowlightReady, pageLowlight } from './editor-lowlight.ts'
import { ensureEditorKatex, isEditorKatexReady } from './page-math.ts'

test('pageLowlight starts lazy without blocking first paint, then loads highlight grammars on demand', async () => {
  if (!isEditorLowlightReady()) {
    const fallback = pageLowlight.highlight('ts', 'const x = 1')
    assert.equal(fallback.type, 'root')
    const first = fallback.children[0]
    assert.ok(first && 'value' in first && first.value === 'const x = 1')
  }
  const loaded = await ensureEditorLowlight()
  assert.ok(loaded)
  assert.equal(isEditorLowlightReady(), true)
  const highlighted = pageLowlight.highlight('ts', 'const x = 1')
  assert.equal(highlighted.type, 'root')
  assert.ok(highlighted.children.length > 0)
  // Unknown language safely falls back instead of throwing
  const unknown = pageLowlight.highlight('nonexistent-lang-xyz', 'hello world')
  assert.equal(unknown.type, 'root')
})

test('ensureEditorKatex loads katex lazily on demand', async () => {
  const katex = await ensureEditorKatex()
  assert.ok(katex)
  assert.equal(isEditorKatexReady(), true)
  const host = document.createElement('span')
  katex.render('x^2 + y^2 = z^2', host, { throwOnError: false })
  assert.ok(host.querySelector('.katex'))
})
