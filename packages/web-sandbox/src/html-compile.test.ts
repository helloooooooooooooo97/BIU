import assert from 'node:assert/strict'
import { test } from 'vitest'
import { compileHtmlSource, formatCompileReport, looksLikeJsx } from './html-compile.ts'

test('compileHtmlSource validates markup, inline scripts, JSX, and rejects bad sources', () => {
  assert.deepEqual(compileHtmlSource('<div>hello</div>'), { ok: true, mode: 'markup' })
  assert.deepEqual(compileHtmlSource('<div>ok</div><script>const a = 1 + 2;</script>'), { ok: true, mode: 'script' })
  assert.deepEqual(
    compileHtmlSource('export default function App() { return <div>hi</div> }'),
    { ok: true, mode: 'jsx' },
  )
  assert.equal(looksLikeJsx('<!DOCTYPE html><html><body><Card/></body></html>'), false)

  const ext = compileHtmlSource('<script src="https://evil.test/x.js"></script>')
  assert.equal(ext.ok, false)
  assert.match(formatCompileReport(ext), /external script src is not allowed/)

  const badJs = compileHtmlSource('<script>function (</script>')
  assert.equal(badJs.ok, false)
  assert.match(formatCompileReport(badJs), /^error mode=script:/)

  const empty = compileHtmlSource('   ')
  assert.equal(empty.ok, false)
})
