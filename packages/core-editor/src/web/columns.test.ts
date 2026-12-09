/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'vitest'
import { Editor } from '@tiptap/core'
import { recordEditorExtensions } from './kit.ts'
import { filterSlashItems } from './slash-catalog.ts'
import { normalizeColumnRatios, takeColumnsFence } from './columns-md.ts'

test('columns slash items match English and Chinese aliases', () => {
  assert.ok(filterSlashItems('columns').some((item) => item.id === 'columns'))
  assert.ok(filterSlashItems('分栏').some((item) => item.id === 'columns'))
  assert.ok(filterSlashItems('3col').some((item) => item.id === 'columns3'))
  assert.ok(filterSlashItems('三栏').some((item) => item.id === 'columns3'))
})

test('takeColumnsFence parses multi-column markdown with custom ratios and nested blocks', () => {
  const md = [
    ':::columns {ratios=1.4,0.6}',
    ':::column',
    '左栏内容',
    ':::code {lang="ts"}',
    'const x = 1',
    ':::',
    ':::',
    '',
    ':::column',
    '右栏内容',
    ':::',
    ':::',
  ].join('\n')

  const parsed = takeColumnsFence(md)
  assert.ok(parsed)
  assert.deepEqual(parsed.ratios, [1.4, 0.6])
  assert.equal(parsed.columns.length, 2)
  assert.match(parsed.columns[0] ?? '', /左栏内容/)
  assert.match(parsed.columns[0] ?? '', /const x = 1/)
  assert.equal(parsed.columns[1], '右栏内容')
})

test('columns commands support insert, grow, lossless shrink, resize ratios, markdown round-trip, and unwrap', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '',
  })
  try {
    assert.equal(editor.commands.insertColumns(2), true)
    let colNode = editor.getJSON().content?.find((n) => n.type === 'columns')
    assert.ok(colNode)
    assert.equal(colNode.content?.length, 2)
    assert.equal(colNode.content?.[0]?.type, 'column')
    assert.deepEqual(normalizeColumnRatios(colNode.attrs?.ratios, 2), [1, 1])

    // Grow to 3 columns and populate each
    assert.equal(editor.commands.setColumnsCount(3), true)
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'columns',
          attrs: { ratios: [1, 1, 1] },
          content: [
            { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Col 1' }] }] },
            { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Col 2' }] }] },
            { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Col 3' }] }] },
          ],
        },
      ],
    })

    // Shrink 3 -> 2 merges Col 3 content into Col 2 without data loss
    editor.commands.setTextSelection(3)
    assert.equal(editor.commands.setColumnsCount(2), true)
    colNode = editor.getJSON().content?.find((n) => n.type === 'columns')
    assert.equal(colNode?.content?.length, 2)
    assert.match(JSON.stringify(colNode?.content?.[1]), /Col 2/)
    assert.match(JSON.stringify(colNode?.content?.[1]), /Col 3/)

    // Update ratios and round-trip through Markdown
    assert.equal(editor.commands.setColumnsRatios([1.5, 0.5]), true)
    const markdown = editor.getMarkdown()
    assert.match(markdown, /^:::columns \{ratios=1\.5,0\.5\}/m)
    assert.match(markdown, /Col 1/)
    assert.match(markdown, /Col 3/)

    const reparsed = new Editor({
      extensions: recordEditorExtensions(),
      content: markdown,
      contentType: 'markdown',
    })
    try {
      const roundTripped = reparsed.getJSON().content?.find((n) => n.type === 'columns')
      assert.ok(roundTripped)
      assert.equal(roundTripped.content?.length, 2)
      assert.deepEqual(roundTripped.attrs?.ratios, [1.5, 0.5])
    } finally {
      reparsed.destroy()
    }

    // Unwrap flattens all columns back to top-level paragraphs
    assert.equal(editor.commands.unwrapColumns(), true)
    const afterUnwrap = editor.getJSON().content ?? []
    assert.equal(afterUnwrap.some((n) => n.type === 'columns'), false)
    assert.match(JSON.stringify(afterUnwrap), /Col 1/)
    assert.match(JSON.stringify(afterUnwrap), /Col 2/)
    assert.match(JSON.stringify(afterUnwrap), /Col 3/)
  } finally {
    editor.destroy()
  }
})

test('editor stylesheet hides empty-page placeholder when doc has no text and unwraps NodeViewContent grid child', () => {
  const css = readFileSync(resolve(import.meta.dirname, './editor.css'), 'utf8')
  assert.match(
    css,
    /\.page-editor \.tiptap p\.is-editor-empty:first-child::before,\.page-editor\.is-outline \.tiptap>p\.page-outline-block\.is-editor-empty::after\{content:none\}/,
  )
  assert.match(
    css,
    /\.page-editor \.page-columns-grid>\[data-node-view-content-react\],\.page-editor \.page-columns-grid>\[data-node-view-wrapper\]\{display:contents\}/,
  )
})
