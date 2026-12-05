/** @vitest-environment jsdom */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { matchesHotkey } from '@biu/biu-ui/hotkeys'
import { Editor } from '@tiptap/core'
import { recordEditorExtensions } from './kit.ts'
import { pickFromEditor, pickFromLocus } from './editor-ask.ts'

test('chat hotkey is command/ctrl l', () => {
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true }), 'Mod+l'), true)
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'l', metaKey: true, altKey: true }), 'Mod+l'), false)
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'k', metaKey: true }), 'Mod+l'), false)
})

test('pickFromLocus keeps path and markdown lines', () => {
  const ref = pickFromLocus('/pages/p1', { start_line: 3, end_line: 4, text: 'hello block' }, '/pages/p1')
  assert.ok(ref)
  assert.equal(ref?.kind, 'text')
  assert.equal(ref?.path, '/pages/p1')
  assert.equal(ref?.start_line, 3)
  assert.equal(ref?.end_line, 4)
  assert.equal(ref?.text, 'hello block')
  assert.equal(pickFromLocus('/pages/p1', { start_line: 1, end_line: 1, text: '   ' }), null)
  const named = pickFromLocus('/pages/p002', { start_line: 1, end_line: 1, text: '海报', selection: '海报' }, '/pages/p002', '爱乐之城')
  assert.equal(named?.title, '爱乐之城')
  assert.equal(named?.path, '/pages/p002')
})

test('pickFromEditor uses the current selection', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '你好世界',
    contentType: 'markdown',
  })
  editor.commands.setTextSelection({ from: 1, to: 1 + '你好'.length })
  const ref = pickFromEditor(editor, '/pages/home')
  assert.ok(ref)
  assert.equal(ref?.path, '/pages/home')
  assert.match(ref?.text ?? '', /你好/)
  assert.equal(ref?.selection, '你好')
  editor.commands.setTextSelection(1)
  const caret = pickFromEditor(editor, '/pages/home')
  assert.ok(caret)
  assert.equal(caret?.selection, undefined)
  assert.equal(typeof caret?.insert, 'number')
  assert.match(caret?.text ?? '', /你好世界/)
  editor.destroy()
})

test('pickFromEditor on block math uses the latex markdown', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '$$E = mc^2$$',
    contentType: 'markdown',
  })
  let pos = -1
  editor.state.doc.descendants((node, p) => {
    if (node.type.name === 'blockMath') pos = p
  })
  assert.ok(pos >= 0)
  editor.chain().setNodeSelection(pos).run()
  const ref = pickFromEditor(editor, '/pages/math')
  assert.ok(ref)
  assert.match(ref?.text ?? '', /E = mc\^2/)
  editor.destroy()
})
