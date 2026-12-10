import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Editor, Extension, type JSONContent } from '@tiptap/core'
import { recordEditorExtensions } from './kit.ts'
import {
  markdownLocusFromElement,
  markdownLocusFromRange,
  markdownLocusFromSelection,
  resolveBlockIdsAtPos,
} from './markdown-locus.ts'

const nestedBlockIdAttrExt = Extension.create({
  name: 'testNestedBlockIds',
  addGlobalAttributes() {
    return [
      {
        types: ['column', 'tableRow', 'tableCell', 'tableHeader', 'listItem', 'taskItem'],
        attributes: {
          blockId: { default: '' },
        },
      },
    ]
  },
})

function editorOfJson(content: JSONContent) {
  return new Editor({
    extensions: [...recordEditorExtensions(), nestedBlockIdAttrExt],
    content,
  })
}

function editorOf(markdown: string) {
  return new Editor({
    extensions: recordEditorExtensions(),
    content: markdown,
    contentType: 'markdown',
  })
}

function posOf(editor: Editor, needle: string) {
  let found: number | null = null
  editor.state.doc.descendants((node, pos) => {
    if (found != null || !node.isText || !node.text) return
    const idx = node.text.indexOf(needle)
    if (idx >= 0) found = pos + idx
  })
  return found
}

test('selection maps to markdown source lines, not visual blocks', () => {
  const md = '# 欢迎\n\n第一段\n\nUNIQUESEL\n\n末段'
  const editor = editorOf(md)
  const from = posOf(editor, 'UNIQUESEL')
  assert.ok(from != null)
  editor.commands.setTextSelection({ from, to: from + 'UNIQUESEL'.length })
  const locus = markdownLocusFromSelection(editor)
  assert.ok(locus)
  assert.equal(locus.start_line, 5)
  assert.equal(locus.end_line, 5)
  assert.equal(locus.text, 'UNIQUESEL')
  assert.equal(locus.selection, 'UNIQUESEL')
  editor.destroy()
})

test('multi-line selection spans markdown source lines', () => {
  const md = 'alpha\n\nbravo\n\ncharlie'
  const editor = editorOf(md)
  const from = posOf(editor, 'bravo')
  const to = posOf(editor, 'charlie')
  assert.ok(from != null && to != null)
  const locus = markdownLocusFromRange(editor, from, to + 'charlie'.length)
  assert.ok(locus)
  assert.equal(locus.start_line, 3)
  assert.equal(locus.end_line, 5)
  assert.match(locus.text, /bravo/)
  assert.match(locus.text, /charlie/)
  assert.match(locus.selection ?? '', /bravo/)
  assert.match(locus.selection ?? '', /charlie/)
  editor.destroy()
})

test('heading selection uses the heading markdown line', () => {
  const md = '# Hello title\n\nbody'
  const editor = editorOf(md)
  const from = posOf(editor, 'Hello title')
  assert.ok(from != null)
  const locus = markdownLocusFromRange(editor, from, from + 'Hello title'.length)
  assert.ok(locus)
  assert.equal(locus.start_line, 1)
  assert.match(locus.text, /Hello title/)
  assert.equal(locus.selection, 'Hello title')
  editor.destroy()
})

test('locus keeps source lines in text and the highlight in selection', () => {
  const md = '勃，三尺微命，一介书生。'
  const editor = editorOf(md)
  const from = posOf(editor, '三尺微命')
  assert.ok(from != null)
  editor.commands.setTextSelection({ from, to: from + '三尺微命'.length })
  const locus = markdownLocusFromSelection(editor)
  assert.ok(locus)
  assert.equal(locus.start_line, 1)
  assert.equal(locus.end_line, 1)
  assert.equal(locus.text, '勃，三尺微命，一介书生。')
  assert.equal(locus.selection, '三尺微命')
  editor.destroy()
})

test('caret maps insert to markdown source offset, not visual marks', () => {
  const md = '前 **粗体** 后'
  const editor = editorOf(md)
  const from = posOf(editor, '粗体')
  assert.ok(from != null)
  editor.commands.setTextSelection(from + '粗体'.length)
  const locus = markdownLocusFromSelection(editor)
  assert.ok(locus)
  assert.equal(locus.start_line, 1)
  assert.equal(locus.end_line, 1)
  assert.equal(locus.text, '前 **粗体** 后')
  assert.equal(locus.selection, undefined)
  assert.equal(locus.insert, '前 **粗体**'.length)
  editor.destroy()
})

test('caret in a heading uses the heading markdown line', () => {
  const md = '# Hello title\n\nbody'
  const editor = editorOf(md)
  const from = posOf(editor, 'Hello title')
  assert.ok(from != null)
  editor.commands.setTextSelection(from + 'Hello'.length)
  const locus = markdownLocusFromSelection(editor)
  assert.ok(locus)
  assert.equal(locus.start_line, 1)
  assert.equal(locus.text, '# Hello title')
  assert.equal(locus.insert, '# Hello'.length)
  editor.destroy()
})

test('page-block locus locates the source and does not claim the whole body as a highlight', () => {
  const md = '能做什么，不能做什么'
  const editor = editorOf(md)
  const p = editor.view.dom.querySelector('p')
  assert.ok(p)
  p.setAttribute('data-page-block', 'sandbox')
  p.classList.add('page-block')
  const whole = markdownLocusFromRange(editor, 0, editor.state.doc.content.size)
  assert.ok(whole?.selection)
  const locus = markdownLocusFromElement(editor, p)
  assert.ok(locus)
  assert.match(locus.text, /能做什么/)
  assert.equal(locus.selection, undefined)
  editor.destroy()
})

test('block math node selection still has a markdown locus for ⌘L', () => {
  const md = '前言\n\n$$\\sum x$$\n\n后记'
  const editor = editorOf(md)
  let pos = -1
  editor.state.doc.descendants((node, p) => {
    if (node.type.name === 'blockMath') pos = p
  })
  assert.ok(pos >= 0)
  editor.chain().setNodeSelection(pos).run()
  const locus = markdownLocusFromSelection(editor)
  assert.ok(locus)
  assert.match(locus.selection ?? locus.text, /\\sum x/)
  editor.destroy()
})

test('top-level paragraph selection carries block_id without parent_block_id', () => {
  const editor = editorOfJson({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        attrs: { blockId: 'para1111' },
        content: [{ type: 'text', text: 'Top level text' }],
      },
    ],
  })
  const from = posOf(editor, 'level')
  assert.ok(from != null)
  editor.commands.setTextSelection({ from, to: from + 'level'.length })
  const locus = markdownLocusFromSelection(editor)
  assert.ok(locus)
  assert.equal(locus.block_id, 'para1111')
  assert.equal(locus.parent_block_id, undefined)
  assert.equal(locus.selection, 'level')
  assert.equal(locus.start_line, 1)
  editor.destroy()
})

test('selection and caret inside columns > column > paragraph resolve exact block_id and parent_block_id', () => {
  const editor = editorOfJson({
    type: 'doc',
    content: [
      {
        type: 'columns',
        attrs: { blockId: 'cols1111' },
        content: [
          {
            type: 'column',
            attrs: { blockId: 'col11111', width: 50 },
            content: [
              {
                type: 'paragraph',
                attrs: { blockId: 'pcol1111' },
                content: [{ type: 'text', text: 'Left column alpha' }],
              },
            ],
          },
          {
            type: 'column',
            attrs: { blockId: 'col22222', width: 50 },
            content: [
              {
                type: 'paragraph',
                attrs: { blockId: 'pcol2222' },
                content: [{ type: 'text', text: 'Right column beta' }],
              },
            ],
          },
        ],
      },
    ],
  })

  const rightFrom = posOf(editor, 'beta')
  assert.ok(rightFrom != null)
  editor.commands.setTextSelection({ from: rightFrom, to: rightFrom + 'beta'.length })
  const selLocus = markdownLocusFromSelection(editor)
  assert.ok(selLocus)
  assert.equal(selLocus.block_id, 'pcol2222')
  assert.equal(selLocus.parent_block_id, 'col22222')
  assert.equal(selLocus.selection, 'beta')
  assert.ok(selLocus.start_line >= 1)

  // Collapsed caret in left column preserves insert offset + block IDs
  const leftFrom = posOf(editor, 'alpha')
  assert.ok(leftFrom != null)
  editor.commands.setTextSelection(leftFrom)
  const caretLocus = markdownLocusFromSelection(editor)
  assert.ok(caretLocus)
  assert.equal(caretLocus.block_id, 'pcol1111')
  assert.equal(caretLocus.parent_block_id, 'col11111')
  assert.equal(typeof caretLocus.insert, 'number')
  editor.destroy()
})

test('selection inside table > tableRow > tableCell and tableHeader resolves exact block_id and parent_block_id', () => {
  const editor = editorOfJson({
    type: 'doc',
    content: [
      {
        type: 'table',
        attrs: { blockId: 'tbl11111' },
        content: [
          {
            type: 'tableRow',
            attrs: { blockId: 'row11111' },
            content: [
              {
                type: 'tableHeader',
                attrs: { blockId: 'hdr11111' },
                content: [
                  {
                    type: 'paragraph',
                    attrs: { blockId: 'phdr1111' },
                    content: [{ type: 'text', text: 'HeaderName' }],
                  },
                ],
              },
            ],
          },
          {
            type: 'tableRow',
            attrs: { blockId: 'row22222' },
            content: [
              {
                type: 'tableCell',
                attrs: { blockId: 'cell1111' },
                content: [
                  {
                    type: 'paragraph',
                    attrs: { blockId: 'pcel1111' },
                    content: [{ type: 'text', text: 'CellValue' }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  })

  const hdrFrom = posOf(editor, 'HeaderName')
  assert.ok(hdrFrom != null)
  editor.commands.setTextSelection({ from: hdrFrom, to: hdrFrom + 'HeaderName'.length })
  const hdrLocus = markdownLocusFromSelection(editor)
  assert.ok(hdrLocus)
  assert.equal(hdrLocus.block_id, 'phdr1111')
  assert.equal(hdrLocus.parent_block_id, 'hdr11111')
  assert.equal(hdrLocus.selection, 'HeaderName')

  const cellFrom = posOf(editor, 'CellValue')
  assert.ok(cellFrom != null)
  editor.commands.setTextSelection({ from: cellFrom, to: cellFrom + 'CellValue'.length })
  const cellLocus = markdownLocusFromSelection(editor)
  assert.ok(cellLocus)
  assert.equal(cellLocus.block_id, 'pcel1111')
  assert.equal(cellLocus.parent_block_id, 'cell1111')
  assert.equal(cellLocus.selection, 'CellValue')

  // Element lookup on nested table cell paragraph preserves block_id and parent_block_id
  const cellP = editor.view.dom.querySelector('td p')
  assert.ok(cellP)
  const elLocus = markdownLocusFromElement(editor, cellP)
  assert.ok(elLocus)
  assert.equal(elLocus.block_id, 'pcel1111')
  assert.equal(elLocus.parent_block_id, 'cell1111')
  editor.destroy()
})

test('resolveBlockIdsAtPos resolves editorBlock attrs.id and enclosing column parent_block_id', () => {
  const editor = editorOfJson({
    type: 'doc',
    content: [
      {
        type: 'columns',
        attrs: { blockId: 'cols3333' },
        content: [
          {
            type: 'column',
            attrs: { blockId: 'col33333', width: 100 },
            content: [
              {
                type: 'editorBlock',
                attrs: { id: 'edblk111', kind: 'html', plugin: 'page-html', body: '<p>hi</p>' },
              },
            ],
          },
        ],
      },
    ],
  })
  let ebPos = -1
  editor.state.doc.descendants((node, p) => {
    if (node.type.name === 'editorBlock') ebPos = p
  })
  assert.ok(ebPos >= 0)
  assert.deepEqual(resolveBlockIdsAtPos(editor.state.doc, ebPos), {
    block_id: 'edblk111',
    parent_block_id: 'col33333',
  })
  editor.destroy()
})
