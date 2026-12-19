import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import { Context } from 'cordis'
import * as Y from 'yjs'
import { serializeDocCleanMarkdown } from '@biu/type-file-system/editor-doc'
import { recordEditorExtensions } from './kit.ts'
import {
  ensureTrailingParagraph,
  ensureTrailingParagraphAndFocus,
  handleTrailingLineArrowDown,
} from './trailing-paragraph.ts'
import { filterSlashItems } from './slash-catalog.ts'
import { BlockEditorService } from './service.ts'
import { RecordEditor } from './record-editor.tsx'
import { getLivePageEditor } from './editor-live-instance.ts'
import { HTML_BLOCK_PLUGIN_NAME } from './html/register.tsx'

afterEach(() => {
  cleanup()
})

function createCollabEditor() {
  const ydoc = new Y.Doc()
  const host = document.createElement('div')
  document.body.append(host)
  const editor = new Editor({
    element: host,
    extensions: recordEditorExtensions({ collaboration: { document: ydoc } }),
  })
  return { editor, ydoc, cleanup: () => { editor.destroy(); ydoc.destroy(); host.remove() } }
}

test('ensureTrailingParagraphAndFocus appends a paragraph below a trailing HTML block in Yjs collab mode without duplicating', () => {
  const { editor, cleanup: dispose } = createCollabEditor()
  try {
    editor.commands.setContent({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '标题下方' }] },
        {
          type: 'editorBlock',
          attrs: {
            kind: 'html',
            plugin: HTML_BLOCK_PLUGIN_NAME,
            id: 'html0001',
            data: { title: 'HTML Block', html: '<div>hi</div>' },
          },
        },
      ],
    })
    assert.equal(editor.state.doc.childCount, 2)
    assert.equal(editor.state.doc.lastChild?.type.name, 'editorBlock')

    assert.equal(ensureTrailingParagraphAndFocus(editor), true)
    assert.equal(editor.state.doc.childCount, 3)
    assert.equal(editor.state.doc.lastChild?.type.name, 'paragraph')
    assert.equal(editor.state.selection instanceof TextSelection, true)
    assert.equal(editor.state.selection.$from.parent.type.name, 'paragraph')

    // Calling again when a trailing paragraph already exists focuses it without creating duplicates
    assert.equal(ensureTrailingParagraphAndFocus(editor), true)
    assert.equal(editor.state.doc.childCount, 3)
    assert.equal(editor.state.doc.lastChild?.type.name, 'paragraph')
  } finally {
    dispose()
  }
})

test('ensureTrailingParagraph is a no-op when editor is read-only or already ends with a paragraph', () => {
  const { editor, cleanup: dispose } = createCollabEditor()
  try {
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'editorBlock',
          attrs: { kind: 'html', plugin: HTML_BLOCK_PLUGIN_NAME, id: 'html0002', data: {} },
        },
      ],
    })
    editor.setEditable(false)
    assert.equal(ensureTrailingParagraph(editor), false)
    assert.equal(ensureTrailingParagraphAndFocus(editor), false)
    assert.equal(editor.state.doc.childCount, 1)

    editor.setEditable(true)
    assert.equal(ensureTrailingParagraph(editor), true)
    assert.equal(editor.state.doc.childCount, 2)
    assert.equal(editor.state.doc.lastChild?.type.name, 'paragraph')
    assert.equal(ensureTrailingParagraph(editor), false)
    assert.equal(editor.state.doc.childCount, 2)
  } finally {
    dispose()
  }
})

test('slash command inserting an HTML block in Yjs collab mode leaves a trailing paragraph below it', () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  ctx.blockEditor.registerBlock({
    kind: 'html',
    plugin: HTML_BLOCK_PLUGIN_NAME,
    label: 'HTML 块',
    defaults: () => ({ title: 'HTML 块', html: '<div>demo</div>' }),
    View: () => <div data-testid="html-demo" />,
  })

  const { editor, cleanup: dispose } = createCollabEditor()
  try {
    editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '/html' }] }] })
    const item = filterSlashItems('html').find((entry) => entry.id === 'html')
    assert.ok(item, 'expected html slash command item')
    item.command({ editor, range: { from: 1, to: 6 } })

    const types: string[] = []
    editor.state.doc.forEach((node) => {
      types.push(node.type.name)
    })
    assert.equal(types.includes('editorBlock'), true)
    assert.equal(types[types.length - 1], 'paragraph', 'inserted HTML block should leave a trailing paragraph below it')
  } finally {
    dispose()
  }
})

test('RecordEditor clicking page-editor-tail below a trailing editorBlock appends a paragraph and focuses it', async () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  ctx.blockEditor.registerBlock({
    kind: 'html',
    plugin: HTML_BLOCK_PLUGIN_NAME,
    label: 'HTML 块',
    defaults: () => ({ title: 'HTML 块' }),
    View: () => <div data-testid="html-tail-view">HTML</div>,
  })

  const view = render(
    <RecordEditor
      path="/pages/tail-test"
      record={{ id: 'tail-test', title: 'Tail Test' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value=""
      writable
      status="ready"
    />,
  )

  await waitFor(() => {
    assert.ok(view.container.querySelector('[data-testid="page-editor"]'))
  })
  const live = getLivePageEditor()
  assert.ok(live)

  // Replace doc with a single trailing editorBlock (no paragraph after it)
  const blockType = live.schema.nodes.editorBlock
  assert.ok(blockType)
  const blockNode = blockType.create({
    kind: 'html',
    plugin: HTML_BLOCK_PLUGIN_NAME,
    id: 'html0003',
    data: { title: 'HTML 块' },
  })
  live.view.dispatch(
    live.state.tr
      .replaceWith(0, live.state.doc.content.size, blockNode)
      .setMeta('skipTrailingNode', true),
  )
  assert.equal(live.state.doc.lastChild?.type.name, 'editorBlock')

  const tail = await view.findByTestId('page-editor-tail')
  fireEvent.mouseDown(tail, { button: 0 })

  assert.equal(live.state.doc.lastChild?.type.name, 'paragraph')
  assert.equal(live.state.selection instanceof TextSelection, true)
  assert.equal(live.state.selection.$from.parent.type.name, 'paragraph')

  const countAfterFirstClick = live.state.doc.childCount
  fireEvent.mouseDown(tail, { button: 0 })
  assert.equal(live.state.doc.childCount, countAfterFirstClick, 'second click on tail must not add duplicate paragraphs')
})

test('RecordEditor hides page-editor-tail when read-only', async () => {
  const view = render(
    <RecordEditor
      path="/pages/tail-ro"
      record={{ id: 'tail-ro', title: 'Read Only' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: false }}
      value="只读正文"
      writable={false}
      status="ready"
    />,
  )
  await waitFor(() => {
    assert.ok(view.container.querySelector('[data-testid="page-editor"]'))
  })
  assert.equal(view.queryByTestId('page-editor-tail'), null)
})

test('RecordEditor clicking page-editor-tail below a normal non-empty text paragraph appends a fresh empty line without duplicating', async () => {
  const view = render(
    <RecordEditor
      path="/pages/tail-text"
      record={{ id: 'tail-text', title: 'Text Tail Test' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value="这是一段普通文本"
      writable
      status="ready"
    />,
  )
  await waitFor(() => {
    assert.ok(view.container.querySelector('[data-testid="page-editor"]'))
  })
  const live = getLivePageEditor()
  assert.ok(live)
  assert.equal(live.state.doc.childCount, 1)
  assert.equal(live.state.doc.lastChild?.type.name, 'paragraph')
  assert.equal(live.state.doc.lastChild?.textContent, '这是一段普通文本')

  const tail = await view.findByTestId('page-editor-tail')
  fireEvent.mouseDown(tail, { button: 0 })

  assert.equal(live.state.doc.childCount, 2)
  assert.equal(live.state.doc.lastChild?.type.name, 'paragraph')
  assert.equal(live.state.doc.lastChild?.content.size, 0)
  assert.equal(live.state.selection instanceof TextSelection, true)
  assert.equal(live.state.selection.$from.parent.content.size, 0)

  // Clicking below again while the trailing line is still empty must not add a 3rd paragraph
  fireEvent.mouseDown(tail, { button: 0 })
  assert.equal(live.state.doc.childCount, 2)

  // Typing into that new line and clicking below again creates the next fresh trailing empty line
  live.commands.insertContent('第二段文本')
  assert.equal(live.state.doc.lastChild?.textContent, '第二段文本')
  fireEvent.mouseDown(tail, { button: 0 })
  assert.equal(live.state.doc.childCount, 3)
  assert.equal(live.state.doc.lastChild?.content.size, 0)
})

test('ArrowDown on the last line (even after a single space or code/list block) creates and focuses a trailing empty line without Y.Doc sync side effects', () => {
  const { editor, cleanup: dispose } = createCollabEditor()
  const arrowDown = () => new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
  try {
    // Empty single paragraph: ArrowDown does not spawn duplicate empty lines
    editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] }, { emitUpdate: false })
    editor.chain().setTextSelection(1).run()
    assert.equal(handleTrailingLineArrowDown(editor.view, arrowDown()), false)
    assert.equal(editor.state.doc.childCount, 1)

    // Typing even a single space into the last paragraph makes ArrowDown immediately open a new line below it
    editor.view.dispatch(editor.state.tr.insertText(' ', 1))
    assert.equal(handleTrailingLineArrowDown(editor.view, arrowDown()), true)
    assert.equal(editor.state.doc.childCount, 2)
    assert.equal(editor.state.doc.child(0).textContent, ' ')
    assert.equal(editor.state.doc.lastChild?.type.name, 'paragraph')
    assert.equal(editor.state.doc.lastChild?.content.size, 0)
    assert.equal(editor.state.selection instanceof TextSelection, true)
    assert.equal(editor.state.selection.$from.parent.content.size, 0)

    // Pressing ArrowDown again while already on the empty trailing line does not create a 3rd line
    assert.equal(handleTrailingLineArrowDown(editor.view, arrowDown()), false)
    assert.equal(editor.state.doc.childCount, 2)

    // Inside a multi-item bullet list: ArrowDown on item 1 stays in list, ArrowDown on final item opens trailing line
    editor.commands.setContent(
      {
        type: 'doc',
        content: [
          {
            type: 'bulletList',
            content: [
              { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item 1' }] }] },
              { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item 2' }] }] },
            ],
          },
        ],
      },
      { emitUpdate: false },
    )
    // Caret at end of item 1
    editor.chain().setTextSelection(9).run()
    assert.equal(handleTrailingLineArrowDown(editor.view, arrowDown()), false)
    assert.equal(editor.state.doc.childCount, 1)

    // Caret at end of item 2 (last item in last block)
    const endOfList = editor.state.doc.content.size - 3
    editor.chain().setTextSelection(endOfList).run()
    assert.equal(handleTrailingLineArrowDown(editor.view, arrowDown()), true)
    assert.equal(editor.state.doc.childCount, 2)
    assert.equal(editor.state.doc.lastChild?.type.name, 'paragraph')
    assert.equal(editor.state.doc.lastChild?.content.size, 0)

    // Clean Markdown export automatically omits a trailing empty paragraph
    const cleanMd = serializeDocCleanMarkdown({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '第一行' }] },
        { type: 'paragraph' },
      ],
    })
    assert.equal(cleanMd, '第一行')
  } finally {
    dispose()
  }
})
