import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  createPageBlockId,
  isPageBlockId,
  listPageBlockFences,
  pageBlockData,
  pageBlockRecordId,
  parsePageBlockRecordId,
  uniquifyPageBlockMarkdown,
  defaultPageBlockTitle,
} from './page-block-fence.ts'

const doc = `前言

:::editorBlock {kind=sandbox plugin=page-sandbox id=ab12cd34 deck=true}
<div>旧</div>
:::

中间

:::editorBlock {kind=excalidraw plugin=page-excalidraw id=ef90ab12}
{"file":"assets/board.json"}
:::
`

test('listPageBlockFences reads id kind plugin and body', () => {
  const fences = listPageBlockFences(doc)
  assert.equal(fences.length, 2)
  assert.equal(fences[0]?.id, 'ab12cd34')
  assert.equal(fences[0]?.kind, 'sandbox')
  const first = pageBlockData(fences[0]!) as Record<string, unknown>
  const second = pageBlockData(fences[1]!) as Record<string, unknown>
  assert.equal(first.source, '<div>旧</div>')
  assert.equal(first.deck, true)
  assert.equal(fences[1]?.id, 'ef90ab12')
  assert.equal(second.file, 'assets/board.json')
})

test('html fence with inline styles still yields the poster html', () => {
  const md = `:::editorBlock {kind=sandbox plugin=page-sandbox id=d6ac31a5}
<div style="box-sizing:border-box;height:100%;width:100%;overflow:hidden;position:relative;background:linear-gradient(170deg,#f3ecd8 0%,#eadfc2 100%)">
<div style="position:absolute;left:26px;top:22px">番附</div>
</div>
:::
`
  const fences = listPageBlockFences(md)
  assert.equal(fences.length, 1)
  assert.equal(fences[0]?.kind, 'sandbox')
  const data = pageBlockData(fences[0]!) as Record<string, unknown>
  assert.match(String(data.source), /番附/)
  assert.match(String(data.source), /height:100%/)
})

test('uniquifyPageBlockMarkdown keeps the first id and rewrites duplicates', () => {
  const dup = `:::editorBlock {kind=sandbox plugin=page-sandbox id=ab12cd34}
<div>a</div>
:::

:::editorBlock {kind=sandbox plugin=page-sandbox id=ab12cd34}
<div>b</div>
:::
`
  const next = uniquifyPageBlockMarkdown(dup)
  assert.equal(next.changed, true)
  const ids = listPageBlockFences(next.markdown).map((item) => item.id)
  assert.equal(ids.length, 2)
  assert.equal(ids[0], 'ab12cd34')
  assert.notEqual(ids[1], ids[0])
  assert.match(ids[1]!, /^[a-z0-9]{8}$/i)
  assert.equal(uniquifyPageBlockMarkdown(next.markdown).changed, false)
})

test('pageBlock record id is collection::page::block', () => {
  assert.equal(pageBlockRecordId('/pages', 'p001', 'ab12cd34'), '/pages::p001::ab12cd34')
  assert.deepEqual(parsePageBlockRecordId('/pages::p001::ab12cd34'), {
    collection: '/pages',
    pageId: 'p001',
    blockId: 'ab12cd34',
  })
  assert.deepEqual(parsePageBlockRecordId('p001::ab12cd34'), {
    collection: '/pages',
    pageId: 'p001',
    blockId: 'ab12cd34',
  })
  assert.deepEqual(parsePageBlockRecordId('pages::p001::ab12cd34'), {
    collection: '/pages',
    pageId: 'p001',
    blockId: 'ab12cd34',
  })
  assert.equal(parsePageBlockRecordId('p001'), null)
})

test('default page block title is page name plus kind label', () => {
  assert.equal(defaultPageBlockTitle('海报', 'HTML'), '海报 HTML')
  assert.equal(defaultPageBlockTitle('', '画板'), '画板')
  assert.equal(defaultPageBlockTitle('海报', ''), '海报')
})

test('createPageBlockId works when randomUUID is missing', () => {
  const cryptoObj = globalThis.crypto as Crypto | undefined
  const original = cryptoObj?.randomUUID
  if (cryptoObj && original) {
    Object.defineProperty(cryptoObj, 'randomUUID', { configurable: true, value: undefined })
  }
  try {
    const id = createPageBlockId()
    assert.equal(isPageBlockId(id), true)
  } finally {
    if (cryptoObj && original) {
      Object.defineProperty(cryptoObj, 'randomUUID', { configurable: true, value: original })
    }
  }
})
