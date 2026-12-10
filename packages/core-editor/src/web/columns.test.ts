/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import { Editor, type JSONContent } from '@tiptap/core'
import { EditorContent } from '@tiptap/react'
import { TextSelection } from '@tiptap/pm/state'
import { recordEditorExtensions } from './kit.ts'
import { filterSlashItems } from './slash-catalog.ts'
import { normalizeColumnRatios, takeColumnsFence } from './columns-md.ts'
import { beginHandleDrag } from './page-block-handle.ts'
import { assignTopLevelBlockIds, getBlockIdCounts, nodeBlockId } from './block-id.ts'

afterEach(() => {
  cleanup()
})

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
  assert.match(
    css,
    /\.prosemirror-dropcursor-block,\.prosemirror-dropcursor-inline\{[^}]*background-color:var\(--biu-color-emphasis\)!important/,
  )
})

test('recordEditorExtensions configures dropcursor with emphasis accent color and 2px width', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '<p>hello</p>',
  })
  try {
    const dropExt = editor.extensionManager.extensions.find((ext) => ext.name === 'dropCursor')
    assert.ok(dropExt, 'dropCursor extension registered')
    assert.equal(dropExt.options.color, 'var(--biu-color-emphasis)')
    assert.equal(dropExt.options.width, 2)
  } finally {
    editor.destroy()
  }
})

function makeDomDragEvent(type: 'dragenter' | 'dragover' | 'drop', coords?: { clientX?: number; clientY?: number }) {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as DragEvent & {
    clientX: number
    clientY: number
    dataTransfer: { dropEffect: string; effectAllowed: string; files: File[]; types: string[]; getData: () => string }
  }
  const dt = {
    dropEffect: 'none',
    effectAllowed: 'move',
    files: [] as File[],
    types: ['text/plain'],
    getData: () => '',
  }
  Object.defineProperty(ev, 'clientX', { value: coords?.clientX ?? 0 })
  Object.defineProperty(ev, 'clientY', { value: coords?.clientY ?? 0 })
  Object.defineProperty(ev, 'dataTransfer', { value: dt })
  return { ev, dt }
}

async function mountColumnsEditor(content: JSONContent, expectedCols: number) {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content,
  })
  const view = render(createElement(EditorContent, { editor }))
  await waitFor(() => {
    assert.equal(view.container.querySelectorAll('[data-column]').length, expectedCols)
  })
  return { editor, view }
}

test('real DOM dragover and drop on view.dom moves a text paragraph into an empty column even when selection collapsed', async () => {
  const { editor } = await mountColumnsEditor(
    {
      type: 'doc',
      content: [
        {
          type: 'columns',
          attrs: { ratios: [1, 1] },
          content: [
            { type: 'column', content: [{ type: 'paragraph' }] },
            { type: 'column', content: [{ type: 'paragraph' }] },
          ],
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'de de de' }] },
      ],
    },
    2,
  )
  const origElementFromPoint = document.elementFromPoint
  document.elementFromPoint = () => null
  try {
    let paraPos = -1
    editor.state.doc.forEach((node, pos) => {
      if (node.type.name === 'paragraph' && node.textContent === 'de de de') paraPos = pos
    })
    assert.ok(paraPos > 0)

    assert.equal(beginHandleDrag(editor, paraPos, null), true)
    // Simulate a real browser collapsing NodeSelection to a TextSelection before drop fires
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, paraPos + 2)))
    assert.equal(editor.state.selection.empty, true)

    const cols = [...editor.view.dom.querySelectorAll('[data-column]')] as HTMLElement[]
    assert.equal(cols.length, 2)
    const targetP = cols[0]!.querySelector('p') ?? cols[0]!

    const { ev: overEv, dt: overDt } = makeDomDragEvent('dragover', { clientX: 50, clientY: 50 })
    targetP.dispatchEvent(overEv)
    assert.equal(overEv.defaultPrevented, true, 'dragover prevents default on column target')
    assert.equal(overDt.dropEffect, 'move', 'dragover sets dropEffect to move')

    const { ev: dropEv } = makeDomDragEvent('drop', { clientX: 50, clientY: 50 })
    targetP.dispatchEvent(dropEv)
    assert.equal(dropEv.defaultPrevented, true, 'drop prevents default')

    const columnsNode = editor.state.doc.firstChild!
    assert.equal(columnsNode.type.name, 'columns')
    assert.equal(columnsNode.child(0).childCount, 1)
    assert.equal(columnsNode.child(0).textContent, 'de de de')
    assert.equal(columnsNode.child(1).textContent, '')
    const afterCols = editor.state.doc.childCount > 1 ? editor.state.doc.child(1) : null
    assert.equal(afterCols ? afterCols.textContent : '', '', 'source paragraph removed from below columns')
  } finally {
    document.elementFromPoint = origElementFromPoint
    editor.destroy()
  }
})

test('real DOM drop on Text node inside populated column and .tiptap coordinate fallback both land in target column', async () => {
  const { editor } = await mountColumnsEditor(
    {
      type: 'doc',
      content: [
        {
          type: 'columns',
          attrs: { ratios: [1, 1] },
          content: [
            { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Existing' }] }] },
            { type: 'column', content: [{ type: 'paragraph' }] },
          ],
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'Above Me' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Fallback Drop' }] },
      ],
    },
    2,
  )
  try {
    // 1. Drop onto a Text node inside a populated column (upper half -> inserts above Existing)
    let para1Pos = -1
    editor.state.doc.forEach((node, pos) => {
      if (node.type.name === 'paragraph' && node.textContent === 'Above Me') para1Pos = pos
    })
    assert.ok(para1Pos > 0)
    assert.equal(beginHandleDrag(editor, para1Pos, null), true)

    const col0 = editor.view.dom.querySelectorAll('[data-column]')[0] as HTMLElement
    const existingP = col0.querySelector('p') as HTMLElement
    existingP.getBoundingClientRect = () =>
      ({ top: 100, bottom: 140, left: 0, right: 200, width: 200, height: 40, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect
    const textNode = existingP.firstChild as Text
    assert.equal(textNode.nodeType, Node.TEXT_NODE)

    const { ev: dropTextEv } = makeDomDragEvent('drop', { clientX: 60, clientY: 105 })
    textNode.dispatchEvent(dropTextEv)
    assert.equal(dropTextEv.defaultPrevented, true)

    const col0Node = editor.state.doc.firstChild!.child(0)
    assert.equal(col0Node.childCount, 2)
    assert.equal(col0Node.child(0).textContent, 'Above Me')
    assert.equal(col0Node.child(1).textContent, 'Existing')

    // 2. Drop whose event.target is .tiptap (outside [data-columns]) but posAtCoords resolves inside Column 2
    let para2Pos = -1
    editor.state.doc.forEach((node, pos) => {
      if (node.type.name === 'paragraph' && node.textContent === 'Fallback Drop') para2Pos = pos
    })
    assert.ok(para2Pos > 0)
    assert.equal(beginHandleDrag(editor, para2Pos, null), true)

    const columnsNode = editor.state.doc.firstChild!
    const col1Start = 1 + columnsNode.child(0).nodeSize + 2
    const origPosAtCoords = editor.view.posAtCoords.bind(editor.view)
    editor.view.posAtCoords = () => ({ pos: col1Start, inside: col1Start })
    try {
      const { ev: dropRootEv } = makeDomDragEvent('drop', { clientX: 320, clientY: 110 })
      editor.view.dom.dispatchEvent(dropRootEv)
      assert.equal(dropRootEv.defaultPrevented, true)
    } finally {
      editor.view.posAtCoords = origPosAtCoords
    }

    assert.equal(editor.state.doc.firstChild!.child(1).textContent, 'Fallback Drop')
  } finally {
    editor.destroy()
  }
})

test('dragging heading, listItem, and sole column block out onto top-level work cleanly even with collapsed selection', async () => {
  const { editor } = await mountColumnsEditor(
    {
      type: 'doc',
      content: [
        {
          type: 'columns',
          attrs: { ratios: [1, 1] },
          content: [
            { type: 'column', content: [{ type: 'paragraph' }] },
            { type: 'column', content: [{ type: 'paragraph' }] },
          ],
        },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Title' }] },
        {
          type: 'bulletList',
          content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item 1' }] }] }],
        },
      ],
    },
    2,
  )
  try {
    // Move heading into col 0
    let headingPos = -1
    editor.state.doc.forEach((node, pos) => {
      if (node.type.name === 'heading') headingPos = pos
    })
    assert.ok(headingPos > 0)
    assert.equal(beginHandleDrag(editor, headingPos, null), true)
    const cols1 = [...editor.view.dom.querySelectorAll('[data-column]')] as HTMLElement[]
    cols1[0]!.dispatchEvent(makeDomDragEvent('drop').ev)
    assert.equal(editor.state.doc.firstChild!.child(0).firstChild!.type.name, 'heading')
    assert.equal(editor.state.doc.firstChild!.child(0).textContent, 'Title')

    // Move listItem into col 1 (wrapped in bulletList so column schema stays valid)
    let listItemPos = -1
    editor.state.doc.descendants((node, pos) => {
      if (listItemPos < 0 && node.type.name === 'listItem') listItemPos = pos
    })
    assert.ok(listItemPos > 0)
    assert.equal(beginHandleDrag(editor, listItemPos, null), true)
    const cols2 = [...editor.view.dom.querySelectorAll('[data-column]')] as HTMLElement[]
    cols2[1]!.dispatchEvent(makeDomDragEvent('drop').ev)
    assert.equal(editor.state.doc.firstChild!.child(1).firstChild!.type.name, 'bulletList')
    assert.equal(editor.state.doc.firstChild!.child(1).textContent, 'Item 1')

    // Move sole heading OUT of col 0 onto top-level doc even after selection collapsed
    const col0HeadingPos = 2 // columns(0) -> column0(1) -> heading(2)
    assert.equal(beginHandleDrag(editor, col0HeadingPos, null), true)
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, col0HeadingPos + 1)))
    const topEnd = editor.state.doc.content.size
    const origPosAtCoords = editor.view.posAtCoords.bind(editor.view)
    editor.view.posAtCoords = () => ({ pos: topEnd, inside: -1 })
    try {
      const { ev: outDropEv } = makeDomDragEvent('drop', { clientX: 40, clientY: 500 })
      editor.view.dom.dispatchEvent(outDropEv)
      assert.equal(outDropEv.defaultPrevented, true)
    } finally {
      editor.view.posAtCoords = origPosAtCoords
    }
    assert.equal(editor.state.doc.firstChild!.child(0).textContent, '', 'source column keeps empty paragraph')
    assert.ok(
      editor.getJSON().content?.some((n) => n.type === 'heading'),
      'heading landed back at top level',
    )
  } finally {
    editor.destroy()
  }
})

test('dragging a paragraph into a column and back out preserves its exact blockId without duplication', async () => {
  const { editor } = await mountColumnsEditor(
    {
      type: 'doc',
      content: [
        {
          type: 'columns',
          attrs: { blockId: 'cols1111', ratios: [1, 1] },
          content: [
            { type: 'column', attrs: { blockId: 'cola1111' }, content: [{ type: 'paragraph', attrs: { blockId: 'empt1111' } }] },
            { type: 'column', attrs: { blockId: 'colb1111' }, content: [{ type: 'paragraph', attrs: { blockId: 'empt2222' } }] },
          ],
        },
        { type: 'paragraph', attrs: { blockId: 'move9999' }, content: [{ type: 'text', text: 'Moved Para' }] },
      ],
    },
    2,
  )
  try {
    const initTr = assignTopLevelBlockIds(editor.state)
    if (initTr) editor.view.dispatch(initTr)

    let paraPos = -1
    editor.state.doc.forEach((node, pos) => {
      if (node.type.name === 'paragraph' && node.textContent === 'Moved Para') paraPos = pos
    })
    assert.ok(paraPos > 0)
    assert.equal(nodeBlockId(editor.state.doc.nodeAt(paraPos)!), 'move9999')

    // 1. Drag paragraph INTO column 0
    assert.equal(beginHandleDrag(editor, paraPos, null), true)
    const cols = [...editor.view.dom.querySelectorAll('[data-column]')] as HTMLElement[]
    cols[0]!.dispatchEvent(makeDomDragEvent('drop').ev)

    const movedInCol = editor.state.doc.firstChild!.child(0).firstChild!
    assert.equal(movedInCol.textContent, 'Moved Para')
    assert.equal(nodeBlockId(movedInCol), 'move9999', 'blockId must be preserved when dragged into a column')
    assert.equal(getBlockIdCounts(editor.state)?.get('move9999'), 1)

    // 2. Drag the same paragraph BACK OUT of column 0 onto top-level document
    const col0ParaPos = 2 // columns(0) -> column0(1) -> paragraph(2)
    assert.equal(beginHandleDrag(editor, col0ParaPos, null), true)
    const topEnd = editor.state.doc.content.size
    const origPosAtCoords = editor.view.posAtCoords.bind(editor.view)
    editor.view.posAtCoords = () => ({ pos: topEnd, inside: -1 })
    try {
      const { ev: outDropEv } = makeDomDragEvent('drop', { clientX: 40, clientY: 500 })
      editor.view.dom.dispatchEvent(outDropEv)
      assert.equal(outDropEv.defaultPrevented, true)
    } finally {
      editor.view.posAtCoords = origPosAtCoords
    }

    const replacementInCol = editor.state.doc.firstChild!.child(0).firstChild!
    assert.equal(replacementInCol.textContent, '')
    assert.ok(nodeBlockId(replacementInCol).length > 0)
    assert.notEqual(nodeBlockId(replacementInCol), 'move9999', 'replacement empty paragraph must receive a distinct blockId')

    let foundTopParaId = ''
    editor.state.doc.forEach((node) => {
      if (node.type.name === 'paragraph' && node.textContent === 'Moved Para') {
        foundTopParaId = nodeBlockId(node)
      }
    })
    assert.equal(foundTopParaId, 'move9999', 'blockId must be preserved when dragged back out of a column')
    assert.equal(getBlockIdCounts(editor.state)?.get('move9999'), 1)
  } finally {
    editor.destroy()
  }
})
