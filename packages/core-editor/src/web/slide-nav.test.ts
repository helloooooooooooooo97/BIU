import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import { recordEditorExtensions } from './kit.ts'
import {
  adjacentSlideCellPos,
  atSlideCellEdge,
  enterSlideFromOutside,
  moveSlideCellSelection,
  selectionInSlide,
  slideCellDepth,
} from './slide-nav.ts'

function editorOf() {
  return new Editor({
    extensions: recordEditorExtensions(),
    content: '',
    contentType: 'markdown',
  })
}

function cellStarts(editor: Editor) {
  const starts: number[] = []
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'slideCell') starts.push(pos + 1)
  })
  return starts
}

test('slide cells refuse gap cursor like table cells', () => {
  const slideCellConfig = recordEditorExtensions().find((ext) => ext.name === 'slideCell')?.config as unknown as { allowGapCursor?: boolean } | undefined
  const slideConfig = recordEditorExtensions().find((ext) => ext.name === 'slide')?.config as unknown as { allowGapCursor?: boolean } | undefined
  assert.equal(slideCellConfig?.allowGapCursor, false)
  assert.equal(slideConfig?.allowGapCursor, false)
})

test('arrow down at the end of a slide cell enters the next cell', () => {
  const editor = editorOf()
  editor.commands.insertSlide('stack')
  const starts = cellStarts(editor)
  assert.ok(starts.length >= 2)
  editor.commands.setTextSelection(starts[0]!)
  const $from = editor.state.selection.$from
  assert.equal(slideCellDepth($from) > 0, true)
  assert.equal(atSlideCellEdge($from, 1), true)
  const next = adjacentSlideCellPos($from, 1)
  assert.equal(next, starts[1]! + 1)
  const tr = moveSlideCellSelection(editor.state, 1)
  assert.ok(tr)
  editor.view.dispatch(tr!)
  assert.equal(editor.state.selection.$from.start(slideCellDepth(editor.state.selection.$from)), starts[1])
  editor.destroy()
})

test('arrow down does not jump past the last slide cell', () => {
  const editor = editorOf()
  editor.commands.insertSlide('stack')
  const starts = cellStarts(editor)
  editor.commands.setTextSelection(starts[starts.length - 1]!)
  assert.equal(moveSlideCellSelection(editor.state, 1), null)
  editor.destroy()
})

test('selection inside a slide cell is a text caret, not a node gap', () => {
  const editor = editorOf()
  editor.commands.insertSlide('stack')
  assert.equal(editor.state.selection instanceof TextSelection, true)
  assert.equal(slideCellDepth(editor.state.selection.$from) > 0, true)
  assert.equal(editor.state.selection.empty, true)
  editor.destroy()
})

test('arrow down from the block above a slide enters the first cell', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: `上面

:::slide {layout=stack}

:::cell

:::

:::
`,
    contentType: 'markdown',
  })
  editor.commands.setTextSelection(1)
  assert.equal(slideCellDepth(editor.state.selection.$from), -1)
  const tr = enterSlideFromOutside(editor.state, 1)
  assert.ok(tr)
  editor.view.dispatch(tr!)
  assert.equal(slideCellDepth(editor.state.selection.$from) > 0, true)
  editor.destroy()
})

test('selectionInSlide produces a valid selection when slideCells hold only non-text blocks (image, editorBlock, table)', () => {
  const warnOrig = console.warn
  const warnings: string[] = []
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '))
  }
  try {
    // Case 1: Only atom non-text blocks in the entire doc (image + editorBlock)
    const atomEditor = new Editor({
      element: null,
      extensions: recordEditorExtensions(),
      content: {
        type: 'doc',
        content: [
          {
            type: 'slide',
            attrs: { layout: 'split' },
            content: [
              {
                type: 'slideCell',
                content: [{ type: 'image', attrs: { src: '/api/db/file/a.png', alt: 'pic' } }],
              },
              {
                type: 'slideCell',
                content: [
                  {
                    type: 'editorBlock',
                    attrs: { kind: 'sandbox', plugin: 'page-sandbox', id: 'ab12cd34', data: {} },
                  },
                ],
              },
            ],
          },
        ],
      },
    })
    try {
      const slideNode = atomEditor.state.doc.firstChild!
      const firstTr = selectionInSlide(atomEditor.state, 0, slideNode, 'first')
      const lastTr = selectionInSlide(atomEditor.state, 0, slideNode, 'last')
      assert.ok(firstTr.selection.from >= 0 && firstTr.selection.to <= atomEditor.state.doc.content.size)
      assert.ok(lastTr.selection.from >= 0 && lastTr.selection.to <= atomEditor.state.doc.content.size)
      // Must NOT produce an invalid TextSelection pointing at a non-textblock
      if (firstTr.selection instanceof TextSelection) {
        assert.equal(firstTr.selection.$from.parent.isTextblock, true)
      }
      if (lastTr.selection instanceof TextSelection) {
        assert.equal(lastTr.selection.$from.parent.isTextblock, true)
      }
      atomEditor.view.dispatch(firstTr)
      atomEditor.view.dispatch(lastTr)
    } finally {
      atomEditor.destroy()
    }

    // Case 2: slideCell containing only a table resolves to a valid TextSelection inside the table cell
    const tableEditor = new Editor({
      element: null,
      extensions: recordEditorExtensions(),
      content: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Above' }] },
          {
            type: 'slide',
            attrs: { layout: 'stack' },
            content: [
              {
                type: 'slideCell',
                content: [
                  {
                    type: 'table',
                    content: [
                      {
                        type: 'tableRow',
                        content: [
                          {
                            type: 'tableCell',
                            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Cell 1' }] }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    })
    try {
      tableEditor.commands.setTextSelection(1)
      const entered = enterSlideFromOutside(tableEditor.state, 1)
      assert.ok(entered)
      assert.equal(entered.selection instanceof TextSelection, true)
      assert.equal(entered.selection.$from.parent.isTextblock, true)
      assert.equal(slideCellDepth(entered.selection.$from) > 0, true)
      tableEditor.view.dispatch(entered)
    } finally {
      tableEditor.destroy()
    }

    assert.equal(
      warnings.some((msg) => msg.includes('TextSelection endpoint not pointing into a node with inline content')),
      false,
      `unexpected ProseMirror TextSelection warning: ${warnings.join('; ')}`,
    )
  } finally {
    console.warn = warnOrig
  }
})
