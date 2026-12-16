import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  createPageBlockId,
  defaultPageBlockTitle,
  isPageBlockId,
  listPageBlockFences,
  pageBlockData,
  pageBlockRecordId,
  parsePageBlockRecordId,
  uniquifyPageBlockMarkdown,
} from '../editor-doc.ts'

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

test('pageBlockRecordId and parsePageBlockRecordId roundtrip cleanly', () => {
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

test('defaultPageBlockTitle formats page name plus kind label', () => {
  assert.equal(defaultPageBlockTitle('海报', 'HTML'), '海报 HTML')
  assert.equal(defaultPageBlockTitle('', '画板'), '画板')
  assert.equal(defaultPageBlockTitle('海报', ''), '海报')
})

test('createPageBlockId produces valid block ids', () => {
  const id = createPageBlockId()
  assert.equal(isPageBlockId(id), true)
})
