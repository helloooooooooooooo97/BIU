/** @vitest-environment jsdom */
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, render } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import { recordEditorExtensions } from './kit.ts'
import {
  findTopLevelBlockPosById,
  listPageTableBlocks,
  PageBlocksTable,
  pageBlockTagPath,
  replaceBlockPlainText,
  writeBackTableBlock,
} from './page-blocks-table.tsx'
import { PAGE_EDITOR_STYLE } from './style.ts'

afterEach(() => {
  cleanup()
})

test('table view lists every top-level block', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '# 甲\n\n乙\n\n- 丙',
    contentType: 'markdown',
  })
  const rows = listPageTableBlocks(editor.state.doc)
  assert.deepEqual(
    rows.map((item) => [item.kind, item.label, item.type]),
    [
      ['标题 1', '甲', 'heading'],
      ['段落', '乙', 'paragraph'],
      ['列表', '丙', 'bulletList'],
    ],
  )
  assert.equal(rows.every((item) => 'id' in item), true)
  editor.destroy()
})

test('replaceBlockPlainText writes the first textblock back', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '# 甲\n\n乙',
    contentType: 'markdown',
  })
  const rows = listPageTableBlocks(editor.state.doc)
  const para = rows.find((item) => item.type === 'paragraph')
  assert.ok(para)
  assert.equal(replaceBlockPlainText(editor, para.pos, '回改后'), true)
  assert.equal(listPageTableBlocks(editor.state.doc).find((item) => item.type === 'paragraph')?.label, '回改后')
  editor.destroy()
})

test('table mode hides the document and keeps the content peek', () => {
  assert.match(PAGE_EDITOR_STYLE, /\.page-editor\.is-table \.page-editor-doc/)
  assert.match(PAGE_EDITOR_STYLE, /\.page-editor-doc\{display:none/)
  assert.match(PAGE_EDITOR_STYLE, /\.page-editor\.is-table \.page-blocks-table-preview \.tiptap\{display:block/)
  assert.match(PAGE_EDITOR_STYLE, /tr:hover \.page-blocks-table-kind-expand/)
})

test('table view renders a tag column for blocks with block ids', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '# 甲\n\n乙',
    contentType: 'markdown',
  })
  const view = render(
    createElement(PageBlocksTable, {
      editor,
      recordId: 'p001',
      path: '/pages/p001',
    }),
  )
  const headers = Array.from(view.container.querySelectorAll('th')).map((th) => th.textContent?.trim())
  assert.ok(headers.includes('标签'))
  assert.ok(view.container.querySelectorAll('tbody tr').length >= 2)
  editor.destroy()
})

test('tag path skips headings and empty block ids', () => {
  assert.equal(pageBlockTagPath('/tags', 'tag-4', ''), null)
  assert.equal(pageBlockTagPath('/pages', 'p001', ''), null)
  assert.equal(pageBlockTagPath('/pages', 'p001', 'ab12cd34'), '/editor-blocks//pages::p001::ab12cd34')
})

test('writeBackTableBlock replaces the row with a different block', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '乙',
    contentType: 'markdown',
  })
  const row = listPageTableBlocks(editor.state.doc)[0]
  assert.ok(row)
  assert.equal(writeBackTableBlock(editor, row.pos, { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '标题' }] }), true)
  const after = listPageTableBlocks(editor.state.doc)
  assert.equal(after[0]?.type, 'heading')
  assert.equal(after[0]?.label, '标题')
  editor.destroy()
})

test('writeBackTableBlock replaces one row with several blocks', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '乙',
    contentType: 'markdown',
  })
  const row = listPageTableBlocks(editor.state.doc)[0]
  assert.ok(row)
  assert.equal(
    writeBackTableBlock(editor, row.pos, [
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: '甲' }] },
      { type: 'paragraph', content: [{ type: 'text', text: '乙' }] },
    ]),
    true,
  )
  assert.deepEqual(
    listPageTableBlocks(editor.state.doc).map((item) => [item.type, item.label]),
    [
      ['heading', '甲'],
      ['paragraph', '乙'],
    ],
  )
  editor.destroy()
})

test('writeBackTableBlock writes paragraph text of the same type', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '乙',
    contentType: 'markdown',
  })
  const row = listPageTableBlocks(editor.state.doc).find((item) => item.type === 'paragraph')
  assert.ok(row)
  const id = row.id
  assert.equal(writeBackTableBlock(editor, row.pos, { type: 'paragraph', content: [{ type: 'text', text: '回改' }] }), true)
  const after = listPageTableBlocks(editor.state.doc)[0]
  assert.equal(after?.label, '回改')
  if (id) assert.equal(after?.id, id)
  editor.destroy()
})

test('table view names page blocks by their kind, not 组件', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: `:::editorBlock {kind=algorithm plugin=page-algorithm id=ab12cd34}
{"title":"Two Sum"}
:::
`,
    contentType: 'markdown',
  })
  const row = listPageTableBlocks(editor.state.doc).find((item) => item.type === 'editorBlock')
  assert.ok(row)
  assert.equal(row.kind, 'algorithm')
  assert.notEqual(row.kind, '组件')
  assert.equal(row.label, 'Two Sum')
  editor.destroy()
})

test('writeBackTableBlock resolves target by blockId after external edits shift positions', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { blockId: 'aaaa1111' }, content: [{ type: 'text', text: 'First' }] },
        { type: 'paragraph', attrs: { blockId: 'bbbb2222' }, content: [{ type: 'text', text: 'Second' }] },
      ],
    },
  })
  try {
    const stalePos = findTopLevelBlockPosById(editor.state.doc, 'bbbb2222')
    assert.ok(stalePos > 0)

    // External update inserts a new paragraph before Second, shifting its position
    const inserted = editor.schema.nodes.paragraph!.create(
      { blockId: 'cccc3333' },
      editor.schema.text('Inserted before'),
    )
    editor.view.dispatch(editor.state.tr.insert(0, inserted))

    const shiftedPos = findTopLevelBlockPosById(editor.state.doc, 'bbbb2222')
    assert.notEqual(shiftedPos, stalePos)

    // Passing stalePos alongside blockId still writes to the exact target block
    assert.equal(
      writeBackTableBlock(
        editor,
        stalePos,
        { type: 'paragraph', content: [{ type: 'text', text: 'Updated Second' }] },
        'bbbb2222',
      ),
      true,
    )

    const labels = listPageTableBlocks(editor.state.doc).map((item) => [item.id, item.label])
    assert.deepEqual(labels, [
      ['cccc3333', 'Inserted before'],
      ['aaaa1111', 'First'],
      ['bbbb2222', 'Updated Second'],
    ])
  } finally {
    editor.destroy()
  }
})

test('writeBackTableBlock refuses to overwrite a neighbor block when target blockId was deleted or pos is invalid', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { blockId: 'aaaa1111' }, content: [{ type: 'text', text: 'Alpha' }] },
        { type: 'paragraph', attrs: { blockId: 'bbbb2222' }, content: [{ type: 'text', text: 'Beta' }] },
      ],
    },
  })
  try {
    const firstPos = findTopLevelBlockPosById(editor.state.doc, 'aaaa1111')
    assert.equal(firstPos, 0)
    const firstNode = editor.state.doc.nodeAt(firstPos)!

    // Delete Alpha so Beta moves to pos 0
    editor.view.dispatch(editor.state.tr.delete(0, firstNode.nodeSize))
    assert.equal(findTopLevelBlockPosById(editor.state.doc, 'aaaa1111'), -1)

    // Stale writeback for deleted blockId 'aaaa1111' at pos 0 must NOT overwrite Beta
    assert.equal(
      writeBackTableBlock(
        editor,
        0,
        { type: 'paragraph', content: [{ type: 'text', text: 'Clobbered' }] },
        'aaaa1111',
      ),
      false,
    )
    assert.equal(listPageTableBlocks(editor.state.doc)[0]?.label, 'Beta')

    // Out-of-bounds or mid-block pos safely returns false
    assert.equal(
      writeBackTableBlock(editor, 9999, { type: 'paragraph', content: [{ type: 'text', text: 'Oops' }] }),
      false,
    )
    assert.equal(
      writeBackTableBlock(editor, 1, { type: 'paragraph', content: [{ type: 'text', text: 'Oops' }] }),
      false,
    )
  } finally {
    editor.destroy()
  }
})
