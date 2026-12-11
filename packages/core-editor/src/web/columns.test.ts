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
import { handleColumnsDrop } from './columns.ts'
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

test('dragging multi-paragraph TextSelection or multi-block handle selection into a populated column moves both paragraphs cleanly', async () => {
  const { editor } = await mountColumnsEditor(
    {
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { blockId: 'topa1111' }, content: [{ type: 'text', text: '的的的的的的' }] },
        { type: 'paragraph', attrs: { blockId: 'topb2222' }, content: [{ type: 'text', text: '的的的' }] },
        {
          type: 'columns',
          attrs: { blockId: 'cols3333', ratios: [1, 1, 1] },
          content: [
            { type: 'column', attrs: { blockId: 'col00001' }, content: [{ type: 'paragraph', attrs: { blockId: 'c0p00001' } }] },
            {
              type: 'column',
              attrs: { blockId: 'col00002' },
              content: [{ type: 'paragraph', attrs: { blockId: 'c1p00001' }, content: [{ type: 'text', text: 'e de de' }] }],
            },
            { type: 'column', attrs: { blockId: 'col00003' }, content: [{ type: 'paragraph', attrs: { blockId: 'c2p00001' } }] },
          ],
        },
      ],
    },
    3,
  )
  const origElementFromPoint = document.elementFromPoint
  document.elementFromPoint = () => null
  try {
    const initTr = assignTopLevelBlockIds(editor.state)
    if (initTr) editor.view.dispatch(initTr)

    // 1. Multi-block handle drag of both top-level paragraphs into middle column (col 1) below 'e de de'
    const p0 = editor.state.doc.child(0)
    const p1 = editor.state.doc.child(1)
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, p0.nodeSize + p1.nodeSize - 1)))
    assert.equal(beginHandleDrag(editor, 0, null), true)

    const cols = [...editor.view.dom.querySelectorAll('[data-column]')] as HTMLElement[]
    const { ev: dragOverEv, dt: overDt } = makeDomDragEvent('dragover', { clientY: 999 })
    cols[1]!.dispatchEvent(dragOverEv)
    assert.equal(dragOverEv.defaultPrevented, true)
    assert.equal(overDt.dropEffect, 'move')

    const { ev: dropEv } = makeDomDragEvent('drop', { clientY: 999 })
    cols[1]!.dispatchEvent(dropEv)
    assert.equal(dropEv.defaultPrevented, true)

    assert.equal(editor.state.doc.firstChild!.type.name, 'columns', 'both top-level source paragraphs above columns were removed')
    const midCol = editor.state.doc.firstChild!.child(1)
    assert.equal(midCol.childCount, 3)
    assert.equal(midCol.child(0).textContent, 'e de de')
    assert.equal(midCol.child(1).textContent, '的的的的的的')
    assert.equal(midCol.child(2).textContent, '的的的')
    assert.equal(nodeBlockId(midCol.child(1)), 'topa1111')
    assert.equal(nodeBlockId(midCol.child(2)), 'topb2222')

    // 2. Native open-slice multi-paragraph TextSelection drag (without handle) from middle column into empty column 2
    let midP1Start = -1
    let midP2End = -1
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'paragraph' && node.textContent === '的的的的的的') midP1Start = pos + 1
      if (node.type.name === 'paragraph' && node.textContent === '的的的') midP2End = pos + node.nodeSize - 1
    })
    assert.ok(midP1Start > 0 && midP2End > midP1Start)
    const textSel = TextSelection.create(editor.state.doc, midP1Start, midP2End)
    editor.view.dispatch(editor.state.tr.setSelection(textSel))
    ;(editor.view as unknown as { dragging: unknown }).dragging = {
      slice: textSel.content(),
      move: true,
    }
    const freshCols = [...editor.view.dom.querySelectorAll('[data-column]')] as HTMLElement[]
    const { ev: textDropEv } = makeDomDragEvent('drop')
    freshCols[2]!.dispatchEvent(textDropEv)
    assert.equal(textDropEv.defaultPrevented, true)

    const rightCol = editor.state.doc.firstChild!.child(2)
    assert.equal(rightCol.childCount, 2)
    assert.equal(rightCol.child(0).textContent, '的的的的的的')
    assert.equal(rightCol.child(1).textContent, '的的的')
  } finally {
    document.elementFromPoint = origElementFromPoint
    editor.destroy()
  }
})

test('dragging inline text selection into a column wraps into a paragraph and padded left-rail drop resolves to column 0', async () => {
  const { editor } = await mountColumnsEditor(
    {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Inline phrase' }] },
        {
          type: 'columns',
          attrs: { ratios: [1, 1] },
          content: [
            { type: 'column', content: [{ type: 'paragraph' }] },
            { type: 'column', content: [{ type: 'paragraph' }] },
          ],
        },
      ],
    },
    2,
  )
  try {
    // Select 'Inline' (positions 1..7)
    const sel = TextSelection.create(editor.state.doc, 1, 7)
    editor.view.dispatch(editor.state.tr.setSelection(sel))
    ;(editor.view as unknown as { dragging: unknown }).dragging = {
      slice: sel.content(),
      move: true,
    }

    const columnsEl = editor.view.dom.querySelector('[data-columns]') as HTMLElement
    const cols = [...editor.view.dom.querySelectorAll('[data-column]')] as HTMLElement[]
    assert.ok(columnsEl && cols.length === 2)
    columnsEl.getBoundingClientRect = () => ({
      x: 100,
      y: 200,
      left: 100,
      top: 200,
      right: 500,
      bottom: 320,
      width: 400,
      height: 120,
      toJSON: () => ({}),
    })
    cols[0]!.getBoundingClientRect = () => ({
      x: 100,
      y: 200,
      left: 100,
      top: 200,
      right: 290,
      bottom: 320,
      width: 190,
      height: 120,
      toJSON: () => ({}),
    })
    cols[1]!.getBoundingClientRect = () => ({
      x: 310,
      y: 200,
      left: 310,
      top: 200,
      right: 500,
      bottom: 320,
      width: 190,
      height: 120,
      toJSON: () => ({}),
    })

    const origPosAtCoords = editor.view.posAtCoords.bind(editor.view)
    editor.view.posAtCoords = () => null
    try {
      // Drop 18px to the left of [data-columns] (over the left block-handle rail)
      const { ev: railDropEv } = makeDomDragEvent('drop', { clientX: 82, clientY: 240 })
      editor.view.dom.dispatchEvent(railDropEv)
      assert.equal(railDropEv.defaultPrevented, true)
    } finally {
      editor.view.posAtCoords = origPosAtCoords
    }

    assert.equal(editor.state.doc.child(0).textContent, ' phrase')
    const col0 = editor.state.doc.child(1).child(0)
    assert.equal(col0.childCount, 1)
    assert.equal(col0.child(0).type.name, 'paragraph')
    assert.equal(col0.child(0).textContent, 'Inline')
  } finally {
    editor.destroy()
  }
})

test('dragging the sole block out of a slideCell into a column or top-level keeps the slideCell non-empty', async () => {
  const { editor } = await mountColumnsEditor(
    {
      type: 'doc',
      content: [
        {
          type: 'slide',
          attrs: { layout: 'split' },
          content: [
            { type: 'slideCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Slide Sole 1' }] }] },
            { type: 'slideCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Slide Sole 2' }] }] },
          ],
        },
        {
          type: 'columns',
          attrs: { ratios: [1, 1] },
          content: [
            { type: 'column', content: [{ type: 'paragraph' }] },
            { type: 'column', content: [{ type: 'paragraph' }] },
          ],
        },
      ],
    },
    2,
  )
  try {
    // 1. Drag sole block of slideCell[0] INTO column 0
    let sole1Pos = -1
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'paragraph' && node.textContent === 'Slide Sole 1') sole1Pos = pos
    })
    assert.ok(sole1Pos > 0)
    assert.equal(beginHandleDrag(editor, sole1Pos, null), true)
    const cols = [...editor.view.dom.querySelectorAll('[data-column]')] as HTMLElement[]
    const { ev: intoColEv } = makeDomDragEvent('drop')
    cols[0]!.dispatchEvent(intoColEv)
    assert.equal(intoColEv.defaultPrevented, true)

    const slideAfter1 = editor.state.doc.firstChild!
    assert.equal(slideAfter1.type.name, 'slide')
    assert.equal(slideAfter1.child(0).type.name, 'slideCell')
    assert.equal(slideAfter1.child(0).childCount, 1, 'source slideCell must keep a placeholder paragraph')
    assert.equal(slideAfter1.child(0).firstChild?.type.name, 'paragraph')
    assert.equal(slideAfter1.child(0).textContent, '')
    assert.equal(editor.state.doc.child(1).child(0).textContent, 'Slide Sole 1')

    // 2. Drag sole block of slideCell[1] OUT onto top-level document
    let sole2Pos = -1
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'paragraph' && node.textContent === 'Slide Sole 2') sole2Pos = pos
    })
    assert.ok(sole2Pos > 0)
    assert.equal(beginHandleDrag(editor, sole2Pos, null), true)
    const topEnd = editor.state.doc.content.size
    const origPosAtCoords = editor.view.posAtCoords.bind(editor.view)
    editor.view.posAtCoords = () => ({ pos: topEnd, inside: -1 })
    try {
      const { ev: outDropEv } = makeDomDragEvent('drop', { clientX: 40, clientY: 600 })
      editor.view.dom.dispatchEvent(outDropEv)
      assert.equal(outDropEv.defaultPrevented, true)
    } finally {
      editor.view.posAtCoords = origPosAtCoords
    }

    const slideAfter2 = editor.state.doc.firstChild!
    assert.equal(slideAfter2.child(1).childCount, 1, 'second slideCell must also stay non-empty after moving its sole block out')
    assert.equal(slideAfter2.child(1).firstChild?.type.name, 'paragraph')
    assert.equal(slideAfter2.child(1).textContent, '')
    assert.equal(editor.state.doc.lastChild?.textContent, 'Slide Sole 2')
    assert.doesNotThrow(() => editor.state.doc.check())

    // 3. Invalid drop coordinates / destroyed view return false safely
    const { ev: nanEv } = makeDomDragEvent('drop', { clientX: Number.NaN, clientY: Number.NaN })
    const slice = editor.state.doc.slice(0, 1)
    assert.equal(handleColumnsDrop(editor.view, nanEv, slice, true), false)
  } finally {
    editor.destroy()
  }
})
