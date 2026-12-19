import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Editor } from '@tiptap/core'
import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import * as Y from 'yjs'
import { recordEditorExtensions } from './kit.ts'
import { adjacentPageBlockPos, handlePageBlockArrow } from './page-block-arrow.ts'

function editorOf(md: string) {
  const host = document.createElement('div')
  document.body.append(host)
  return new Editor({
    element: host,
    extensions: recordEditorExtensions(),
    content: md,
    contentType: 'markdown',
  })
}

function pageBlockPos(editor: Editor) {
  let pos = -1
  editor.state.doc.descendants((node, p) => {
    if (node.type.name === 'editorBlock') pos = p
  })
  return pos
}

function key(name: string) {
  return new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })
}

const DOC = `hello

:::editorBlock {kind=sandbox plugin=page-sandbox}
export default function App(){return <div/>}
:::

world
`

test('adjacentPageBlockPos finds the sandbox beside a paragraph', () => {
  const editor = editorOf(DOC)
  const block = pageBlockPos(editor)
  const hello = editor.state.doc.child(0)
  const $end = editor.state.doc.resolve(hello.nodeSize - 1)
  assert.equal(adjacentPageBlockPos($end, 1), block)
  const worldStart = block + editor.state.doc.nodeAt(block)!.nodeSize + 1
  assert.equal(adjacentPageBlockPos(editor.state.doc.resolve(worldStart), -1), block)
  editor.destroy()
})

test('ArrowDown from the paragraph before a pageBlock selects it', () => {
  const editor = editorOf(DOC)
  const hello = editor.state.doc.child(0)
  editor.chain().setTextSelection(hello.nodeSize - 1).run()
  assert.equal(handlePageBlockArrow(editor.view, key('ArrowDown')), true)
  assert.equal(editor.state.selection instanceof NodeSelection, true)
  if (editor.state.selection instanceof NodeSelection) {
    assert.equal(editor.state.selection.node.type.name, 'editorBlock')
  }
  editor.destroy()
})

test('ArrowUp from the paragraph after a pageBlock selects it', () => {
  const editor = editorOf(DOC)
  const block = pageBlockPos(editor)
  const after = block + editor.state.doc.nodeAt(block)!.nodeSize + 1
  editor.chain().setTextSelection(after).run()
  assert.equal(handlePageBlockArrow(editor.view, key('ArrowUp')), true)
  assert.equal(editor.state.selection instanceof NodeSelection, true)
  editor.destroy()
})

test('ArrowDown from a selected pageBlock moves into the next paragraph', () => {
  const editor = editorOf(DOC)
  const block = pageBlockPos(editor)
  editor.chain().setNodeSelection(block).run()
  assert.equal(handlePageBlockArrow(editor.view, key('ArrowDown')), true)
  assert.equal(editor.state.selection instanceof TextSelection, true)
  assert.equal(editor.state.selection.$from.parent.textContent, 'world')
  editor.destroy()
})

test('ArrowDown does not skip a pageBlock when the next sibling is text', () => {
  const editor = editorOf('hello\n\nworld\n')
  editor.chain().setTextSelection(6).run()
  assert.equal(handlePageBlockArrow(editor.view, key('ArrowDown')), false)
  editor.destroy()
})

test('ArrowDown on a trailing pageBlock at doc end inserts a paragraph below and focuses it', () => {
  const ydoc = new Y.Doc()
  const host = document.createElement('div')
  document.body.append(host)
  const editor = new Editor({
    element: host,
    extensions: recordEditorExtensions({ collaboration: { document: ydoc } }),
  })
  editor.commands.setContent({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'intro' }] },
      { type: 'editorBlock', attrs: { kind: 'html', plugin: 'page-html-blocks', id: 'blk00001', data: {} } },
    ],
  })
  assert.equal(editor.state.doc.lastChild?.type.name, 'editorBlock')
  const block = pageBlockPos(editor)
  editor.chain().setNodeSelection(block).run()

  assert.equal(handlePageBlockArrow(editor.view, key('ArrowDown')), true)
  assert.equal(editor.state.doc.lastChild?.type.name, 'paragraph')
  assert.equal(editor.state.selection instanceof TextSelection, true)
  assert.equal(editor.state.selection.$from.parent.type.name, 'paragraph')
  editor.destroy()
  ydoc.destroy()
  host.remove()
})

test('Enter on a selected pageBlock inserts a paragraph right below and moves caret into it', () => {
  const ydoc = new Y.Doc()
  const host = document.createElement('div')
  document.body.append(host)
  const editor = new Editor({
    element: host,
    extensions: recordEditorExtensions({ collaboration: { document: ydoc } }),
  })
  editor.commands.setContent({
    type: 'doc',
    content: [
      { type: 'editorBlock', attrs: { kind: 'html', plugin: 'page-html-blocks', id: 'blk00002', data: {} } },
    ],
  })
  assert.equal(editor.state.doc.childCount, 1)
  editor.chain().setNodeSelection(0).run()

  assert.equal(handlePageBlockArrow(editor.view, key('Enter')), true)
  assert.equal(editor.state.doc.childCount, 2)
  assert.equal(editor.state.doc.lastChild?.type.name, 'paragraph')
  assert.equal(editor.state.selection instanceof TextSelection, true)
  editor.destroy()
  ydoc.destroy()
  host.remove()
})

test('read-only editor does not insert a paragraph on ArrowDown or Enter from a trailing pageBlock', () => {
  const ydoc = new Y.Doc()
  const host = document.createElement('div')
  document.body.append(host)
  const editor = new Editor({
    element: host,
    extensions: recordEditorExtensions({ collaboration: { document: ydoc } }),
  })
  editor.commands.setContent({
    type: 'doc',
    content: [
      { type: 'editorBlock', attrs: { kind: 'html', plugin: 'page-html-blocks', id: 'blk00003', data: {} } },
    ],
  })
  editor.setEditable(false)
  const initialCount = editor.state.doc.childCount
  editor.chain().setNodeSelection(0).run()
  assert.equal(handlePageBlockArrow(editor.view, key('ArrowDown')), false)
  assert.equal(handlePageBlockArrow(editor.view, key('Enter')), false)
  assert.equal(editor.state.doc.childCount, initialCount)
  editor.destroy()
  ydoc.destroy()
  host.remove()
})
