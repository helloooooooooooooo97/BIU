// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import { BlockEditorService } from '../service.ts'
import { registerHtmlBlocksLazy, HTML_BLOCK_PLUGIN_NAME } from './register.tsx'
import { htmlNeedsShadowIsolation, scopeShadowDocumentCss } from './sandbox.ts'
import { stampHtmlPickSurfaces, stampHtmlSource } from './stamp-picks.ts'
import { htmlDeckKeyAction, stepHtmlDeck } from './html-deck.ts'

test('registerHtmlBlocksLazy registers builtin html and htmlframe blocks under basic group', () => {
  const ctx = new Context()
  const service = new BlockEditorService(ctx)
  const dispose = registerHtmlBlocksLazy(service)
  try {
    const blocks = service.blocks()
    const html = blocks.find((b) => b.kind === 'html' && b.plugin === HTML_BLOCK_PLUGIN_NAME)
    const frame = blocks.find((b) => b.kind === 'htmlframe' && b.plugin === HTML_BLOCK_PLUGIN_NAME)
    assert.ok(html, 'html block registered')
    assert.ok(frame, 'htmlframe block registered')
    assert.equal(html?.blockType, 'basic')
    assert.equal(frame?.blockType, 'basic')
    const defaults = typeof frame?.defaults === 'function' ? frame.defaults() : frame?.defaults
    assert.match(String(defaults?.file ?? ''), /^assets\/html-[a-z0-9]+\.html$/)
  } finally {
    dispose()
  }
})

test('scopeShadowDocumentCss rewrites :root, html, and body selectors without touching classes or vars', () => {
  const input = [
    ':root { --bg-page: #f6f4ef; --ink-body: #222; }',
    'html, body { margin: 0; background: var(--bg-page); }',
    '.mag-body { color: red; }',
    'tbody tr { border: 0; }',
    'body.dark { color: #fff; }',
  ].join('\n')
  const out = scopeShadowDocumentCss(input)
  assert.match(out, /:host \{ --bg-page: #f6f4ef; --ink-body: #222; \}/)
  assert.match(out, /\[data-html-sandbox-body\], \[data-html-sandbox-body\] \{ margin: 0;/)
  assert.match(out, /\.mag-body \{ color: red; \}/)
  assert.match(out, /tbody tr \{ border: 0; \}/)
  assert.match(out, /\[data-html-sandbox-body\]\.dark \{ color: #fff; \}/)
})

test('htmlNeedsShadowIsolation detects full documents and style tags', () => {
  assert.equal(htmlNeedsShadowIsolation('<div style="color:red">hi</div>'), false)
  assert.equal(htmlNeedsShadowIsolation('<style>body{margin:0}</style><div>hi</div>'), true)
  assert.equal(htmlNeedsShadowIsolation('<!DOCTYPE html><html><body>hi</body></html>'), true)
})

test('stampHtmlPickSurfaces and stampHtmlSource tag interactive HTML nodes', () => {
  const root = document.createElement('div')
  root.innerHTML = '<div><h1>标题</h1><button>点我</button></div>'
  stampHtmlPickSurfaces(root, '0-abcd', { plugin: HTML_BLOCK_PLUGIN_NAME })
  const btn = root.querySelector('button')
  assert.equal(btn?.getAttribute('data-biu-plugin'), HTML_BLOCK_PLUGIN_NAME)
  assert.equal(btn?.getAttribute('data-biu-label'), '点我')

  const stamped = stampHtmlSource('<div><p>hello</p></div>', '0-poster', HTML_BLOCK_PLUGIN_NAME)
  assert.match(stamped, /data-biu-plugin="page-html-blocks"/)
  assert.match(stamped, /data-html-pick=""/)
})

test('htmlDeckKeyAction and stepHtmlDeck clamp navigation', () => {
  assert.equal(htmlDeckKeyAction('Escape'), 'close')
  assert.equal(htmlDeckKeyAction('ArrowRight'), 1)
  assert.equal(htmlDeckKeyAction('ArrowLeft'), -1)
  assert.equal(stepHtmlDeck(0, -1, 3), 0)
  assert.equal(stepHtmlDeck(2, 1, 3), 2)
  assert.equal(stepHtmlDeck(1, 1, 3), 2)
})
