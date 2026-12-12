/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { listPageHostBlocks, PageHostView, writePageHostBlock } from './page-host-view.tsx'
import { resetRecordViewFileState } from '@biu/core-file-system/record-sandboxes'
import { patchRecordViewCatalog } from '@biu/core-file-system/record-view-catalog'

afterEach(() => {
  cleanup()
})

test('host view paints the default sandbox when the view file is missing', async () => {
  resetRecordViewFileState()
  patchRecordViewCatalog('/pages', 'home', { views: [
    { id: 'site1', name: '官网', kind: 'sandbox', file: 'missing-view.jsx', dataFile: 'missing-data.json' },
  ] })
  const { getByTestId, queryByTestId } = render(<PageHostView record={{ id: 'home', title: '演示页' }} viewId="site1" collectionPath="/pages" />)
  await waitFor(() => {
    assert.ok(getByTestId('page-host-view-root'))
  })
  assert.ok(getByTestId('page-host-side-bar'))
  assert.ok(getByTestId('page-host-type-icon'))
  assert.equal((getByTestId('page-host-title') as HTMLInputElement).value, '官网')
  assert.ok(getByTestId('page-host-edit'))
  assert.ok(getByTestId('page-host-split'))
  assert.ok(getByTestId('page-host-expand'))
  assert.ok(getByTestId('page-host-preview'))
  assert.equal(queryByTestId('page-host-code'), null)
  assert.match(getByTestId('page-host-view-root').textContent ?? '', /内容视图/)
  assert.match(getByTestId('page-host-view-root').textContent ?? '', /页面概览/)
  const pane = getByTestId('page-host-preview')
  assert.equal(pane.hasAttribute('data-sandbox'), true)
  assert.equal(pane.getAttribute('data-biu-kind'), 'sandbox')
  assert.equal(pane.getAttribute('data-biu-name'), 'missing-view.jsx')
  assert.equal(getByTestId('page-host-view').querySelector('.page-slide-bar'), null)
  const viewRoot = getByTestId('page-host-view-root')
  assert.equal(viewRoot.getAttribute('data-sandbox-pick'), '')
  assert.equal(viewRoot.getAttribute('data-biu-kind'), 'sandbox')
  const heading = viewRoot.querySelector('h1')
  assert.ok(heading)
  assert.equal(heading.getAttribute('data-sandbox-pick'), '')
  assert.equal(heading.getAttribute('data-biu-kind'), 'sandbox')
})

test('host view stays mounted when the page record object changes', async () => {
  resetRecordViewFileState()
  patchRecordViewCatalog('/pages', 'home', { views: [
    { id: 'site1', name: '官网', kind: 'sandbox', file: 'missing-view.jsx', dataFile: 'missing-data.json' },
  ] })
  const { getByTestId, rerender } = render(<PageHostView record={{ id: 'home', title: '演示页' }} viewId="site1" collectionPath="/pages" />)
  await waitFor(() => {
    assert.ok(getByTestId('page-host-view-root'))
  })
  const root = getByTestId('page-host-view-root')
  root.dataset.stay = '1'
  rerender(<PageHostView record={{ id: 'home', title: '演示页', touched: 1 }} viewId="site1" collectionPath="/pages" />)
  assert.equal(getByTestId('page-host-view-root').dataset.stay, '1')
})

test('host view shares sandbox block preview, code, split, and portal expand chrome', async () => {
  resetRecordViewFileState()
  patchRecordViewCatalog('/pages', 'home', { views: [
    { id: 'site1', name: '官网', kind: 'sandbox', file: 'missing-view.jsx', dataFile: 'missing-data.json' },
  ] })
  const { container, getByTestId, queryByTestId } = render(
    <PageHostView record={{ id: 'home', title: '演示页' }} viewId="site1" collectionPath="/pages" />,
  )
  await waitFor(() => {
    assert.ok(getByTestId('page-host-view-root'))
  })
  fireEvent.click(getByTestId('page-host-edit'))
  assert.ok(getByTestId('page-host-code'))
  assert.equal(getByTestId('page-host-code').getAttribute('data-biu-kind'), 'sandbox')
  assert.match(getByTestId('page-host-code').getAttribute('data-biu-id') ?? '', /:source$/)
  assert.equal(queryByTestId('page-host-preview'), null)
  fireEvent.click(getByTestId('page-host-split'))
  assert.ok(getByTestId('page-host-preview'))
  assert.ok(getByTestId('page-host-code'))
  assert.ok(getByTestId('page-host-split-resize'))
  fireEvent.click(getByTestId('page-host-expand'))
  // Expanded host view portals directly into document.body (no native requestFullscreen)
  assert.equal(container.querySelector('[data-testid="page-host-view"]'), null)
  const expanded = document.body.querySelector('[data-testid="page-host-view"]')
  assert.ok(expanded)
  assert.equal(expanded.getAttribute('data-page-host-expanded'), '1')
  assert.equal(expanded.querySelector('.page-slide-bar'), null)
  assert.ok(getByTestId('page-host-expand-nav'))
  assert.ok(getByTestId('page-host-type-icon'))
  assert.equal(queryByTestId('page-host-side-bar'), null)
  assert.ok(getByTestId('page-host-edit'))
  assert.ok(getByTestId('page-host-split'))
  assert.ok(getByTestId('page-host-expand'))
})

test('host blocks come from page markdown, write back through the db api, and keep expand-nav CSS invariants', async () => {
  const blocks = listPageHostBlocks(
    'home',
    `:::editorBlock {kind=sandbox plugin=page-sandbox id=ab12cd34}
{"title":"沙箱"}
:::
`,
    '/pages',
  )
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0]?.id, '/pages::home::ab12cd34')
  assert.equal(blocks[0]?.title, '沙箱')

  const docBlocks = listPageHostBlocks(
    'home',
    '',
    '/pages',
    {
      type: 'doc',
      content: [
        {
          type: 'editorBlock',
          attrs: {
            id: 'docblk99',
            blockId: 'docblk99',
            kind: 'sandbox',
            plugin: 'page-sandbox',
            data: { title: 'AST块' },
          },
        },
      ],
    },
  )
  assert.equal(docBlocks.length, 1)
  assert.equal(docBlocks[0]?.id, '/pages::home::docblk99')
  assert.equal(docBlocks[0]?.blockId, 'docblk99')
  assert.equal(docBlocks[0]?.title, 'AST块')

  const calls: Array<{ url: string; body: string }> = []
  let fsdbEvents = 0
  const onFsdb = () => {
    fsdbEvents += 1
  }
  window.addEventListener('fsdb:change', onFsdb)
  const prevFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: String(init?.body ?? '') })
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    assert.equal(await writePageHostBlock('home', '', { title: 'skip' }, '/pages'), false)
    assert.equal(await writePageHostBlock('home', 'ab12cd34', { title: '更新' }, '/pages'), true)
    assert.equal(calls.length, 1)
    assert.match(calls[0]!.url, /\/api\/db\/update/)
    assert.deepEqual(JSON.parse(calls[0]!.body), {
      path: '/editor-blocks//pages::home::ab12cd34',
      content: { data: { title: '更新' } },
    })
    assert.equal(fsdbEvents, 1)
  } finally {
    globalThis.fetch = prevFetch
    window.removeEventListener('fsdb:change', onFsdb)
  }

  const css = readFileSync(resolve(import.meta.dirname, './editor.css'), 'utf8')
  assert.match(css, /\.page-block-expand-nav,.page-editor \.page-block-expand-nav\{[^}]*grid-template-columns:minmax\(0,1fr\) auto minmax\(0,1fr\)/)
  assert.match(css, /\.page-block-expand-nav,.page-editor \.page-block-expand-nav\{[^}]*height:var\(--biu-size-control-lg\)/)
  assert.match(css, /\.page-block-expand-nav,.page-editor \.page-block-expand-nav\{[^}]*font-size:var\(--biu-font-size-3\)/)
  assert.match(css, /\.page-block-expand-nav-title,.page-editor \.page-block-expand-nav-title\{[^}]*height:24px/)
  assert.match(css, /\.page-block-expand-nav-title,.page-editor \.page-block-expand-nav-title\{[^}]*max-width:min\(560px,92%\)/)
  assert.match(css, /\.page-editor \.page-block-expand-nav svg[^{]*\{[^}]*width:var\(--biu-size-icon\)/)
  assert.match(css, /\.page-block-expand-nav-title,.page-editor \.page-block-expand-nav-title\{[^}]*font-size:var\(--biu-font-size-3\)/)
  assert.match(css, /\.page-block-expand-nav,.page-editor \.page-block-expand-nav\{[^}]*background:var\(--biu-color-bg-subtle\)/)
  assert.match(css, /\.page-block-expand-nav,.page-editor \.page-block-expand-nav\{[^}]*padding:0 4px/)
  assert.match(css, /\.page-block-expand-nav,.page-editor \.page-block-expand-nav\{[^}]*border:0/)
  assert.match(css, /\.page-block-expand-nav,.page-editor \.page-block-expand-nav\{[^}]*border-radius:0/)
  assert.match(css, /\.page-block-expand-nav,.page-editor \.page-block-expand-nav\{[^}]*z-index:0/)
  assert.doesNotMatch(css, /data-sandbox-selected\]::after/)
  assert.match(css, /page-sandbox-block\]\{[^}]*border:0/)
  assert.match(css, /data-page-block=sandbox\]:has\(\[data-sandbox-selected\]\)[^{]*\{[^}]*box-shadow:0 0 0 2px var\(--biu-color-emphasis\)/)
  assert.match(css, /\.page-editor \.react-renderer\.node-editorBlock\.ProseMirror-selectednode\{outline:none;box-shadow:none;border-radius:0\}/)
  assert.match(css, />\.page-block-expand-nav\{border-top-left-radius:0;border-top-right-radius:0\}/)
  assert.doesNotMatch(css, /\.page-block-expand-nav,.page-editor \.page-block-expand-nav\{[^}]*border-bottom:/)
  assert.match(css, /\.page-block-expand-nav-title,.page-editor \.page-block-expand-nav-title\{[^}]*justify-self:center/)
  assert.match(css, /\.page-block-expand-nav-tools\{[^}]*justify-self:end/)
  assert.doesNotMatch(css, /\.page-block-expand-nav-tools\{[^}]*justify-self:center/)
  assert.doesNotMatch(css, /\.page-host-view\.is-expanded>\.page-slide-bar/)
  assert.match(css, /\.sandbox-split-resize\{[^}]*cursor:col-resize/)
  assert.match(css, /\.sandbox-split-resize::after\{[^}]*width:7px/)
  assert.match(css, /\.page-host-view\.is-expanded\{[^}]*z-index:var\(--biu-z-modal\)/)
  assert.match(css, /\.page-host-view\.is-expanded\{[^}]*overflow:visible/)
  assert.doesNotMatch(css, /2147483646/)
  assert.match(css, /\.page-host-view \.page-block iframe\{pointer-events:auto\}/)
  assert.match(css, /\.page-host-view:not\(\.is-expanded\)>\.page-block-expand-nav/)
  assert.match(css, /\.page-host-view \.page-block\{[^}]*line-height:var\(--fsdb-body-leading,1\.7\)/)
  assert.match(css, /\.page-editor \.tiptap table[^{]*\{[^}]*margin:8px 0/)
  assert.doesNotMatch(css, /\.page-tag-block /)
})
