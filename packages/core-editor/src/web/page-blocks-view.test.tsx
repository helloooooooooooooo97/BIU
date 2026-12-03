/** @vitest-environment jsdom */
import { cleanup, render } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PageBlockStage, mergeLiveBlockData, parsePageBlockRowData, persistBlockDataPatch, writeBlockData } from './page-blocks-view.tsx'

afterEach(() => {
  cleanup()
})

test('parsePageBlockRowData reads json string or object', () => {
  assert.deepEqual(parsePageBlockRowData('{"html":"<p>a</p>"}'), { html: '<p>a</p>' })
  assert.deepEqual(parsePageBlockRowData({ html: '<p>b</p>' }), { html: '<p>b</p>' })
  assert.deepEqual(parsePageBlockRowData(''), {})
})

test('parsePageBlockRowData unpacks slim index envelopes', () => {
  assert.deepEqual(
    parsePageBlockRowData({
      blockId: 'a1',
      kind: 'sandbox',
      plugin: 'page-sandbox',
      attrs: { deck: true },
      assets: ['hero.png'],
    }),
    { deck: true },
  )
  assert.deepEqual(
    parsePageBlockRowData(
      '{"blockId":"a1","kind":"excalidraw","plugin":"page-excalidraw","attrs":{"file":"assets/board.json"},"assets":[]}',
    ),
    { file: 'assets/board.json' },
  )
  assert.deepEqual(parsePageBlockRowData({ html: '<p>keep</p>', attrs: { deck: true }, assets: [] }), {
    html: '<p>keep</p>',
    attrs: { deck: true },
    assets: [],
  })
})

test('live block data keeps the record title and does not persist a stale one', () => {
  const live = mergeLiveBlockData({ title: '旧名', sid: 's1' }, { history: [] }, { title: '新名' })
  assert.equal(live.title, '新名')
  assert.deepEqual(live.history, [])
  assert.deepEqual(persistBlockDataPatch(live, { history: [] }), { sid: 's1', history: [] })
})

test('component gallery can scroll inside the collection stage', () => {
  const css = readFileSync(resolve(import.meta.dirname, './editor.css'), 'utf8')
  assert.match(css, /\.page-blocks-view\{[^}]*min-height:0/)
  assert.match(css, /\.page-blocks-view\{[^}]*overflow:auto/)
  assert.match(css, /\.page-blocks-view-head\{[^}]*display:flex/)
  assert.match(css, /\.page-blocks-view-meta\{[^}]*margin-left:auto/)
})

test('document block writes notify other surfaces and PageBlockStage hosts plugin surface', async () => {
  const prevFetch = globalThis.fetch
  const calls: Array<{ url: string; body: string }> = []
  let changed = 0
  const onChange = () => {
    changed += 1
  }
  window.addEventListener('fsdb:change', onChange)
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: String(init?.body ?? '') })
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    await writeBlockData('blk-1', { count: 2 })
    assert.equal(calls.length, 1)
    assert.match(calls[0]!.url, /\/api\/db\/update/)
    assert.deepEqual(JSON.parse(calls[0]!.body), {
      path: '/editor-blocks/blk-1',
      content: { data: { count: 2 } },
    })
    assert.equal(changed, 1)
  } finally {
    globalThis.fetch = prevFetch
    window.removeEventListener('fsdb:change', onChange)
  }

  const { getByTestId } = render(
    <PageBlockStage
      row={{
        id: '/pages::p1::b1',
        blockId: 'b1',
        blockKind: 'custom-widget',
        plugin: 'page-custom',
        title: '自定义组件',
        data: { count: 1 },
      }}
    />,
  )
  const stage = getByTestId('page-block-stage')
  assert.equal(stage.getAttribute('data-page-block'), 'custom-widget')
  assert.equal(stage.getAttribute('data-page-block-plugin'), 'page-custom')
  assert.equal(stage.getAttribute('data-biu-id'), 'b1')
})
