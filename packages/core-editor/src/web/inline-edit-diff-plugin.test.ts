/** @vitest-environment jsdom */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Editor } from '@tiptap/core'
import { recordEditorExtensions } from './kit.ts'
import {
  applyMarkdownInlineEdit,
  computeInlineEditDiffStats,
  setInlineEditDiffPreview,
} from './inline-edit-diff-plugin.ts'

function editorOf(markdown: string) {
  return new Editor({
    extensions: recordEditorExtensions(),
    content: markdown,
    contentType: 'markdown',
  })
}

test('single-block inline diff marks only removed words red and inserted words green without mutating doc', () => {
  const md = '豫章故郡，洪都新府。星分翼轸，地接衡庐。'
  const editor = editorOf(md)
  const beforeText = editor.getText()
  const from = 1
  const to = from + md.length

  setInlineEditDiffPreview(editor, {
    from,
    to,
    originalText: md,
    proposedText: '豫章故郡，南昌新府。星分翼轸，地接衡庐。',
    streaming: false,
  })

  const dels = [...editor.view.dom.querySelectorAll('.editor-inline-diff-del')].map((el) => el.textContent)
  const adds = [...editor.view.dom.querySelectorAll('.editor-inline-diff-add')].map((el) => el.textContent)
  assert.deepEqual(dels, ['洪都'])
  assert.deepEqual(adds, ['南昌'])
  // Real ProseMirror document is untouched before Accept
  assert.equal(editor.getText(), beforeText)

  // Clearing preview restores clean DOM with zero diff artifacts
  setInlineEditDiffPreview(editor, null)
  assert.equal(editor.view.dom.querySelectorAll('[data-inline-diff]').length, 0)
  editor.destroy()
})

test('multi-block diff renders red deleted block and green added block while keeping unchanged paragraphs intact', () => {
  const md = ['第一段保持不变', '', '第二段旧表述', '', '第三段保持不变'].join('\n')
  const editor = editorOf(md)
  const from = 1
  const to = editor.state.doc.content.size - 1

  setInlineEditDiffPreview(editor, {
    from,
    to,
    originalText: '第一段保持不变\n第二段旧表述\n第三段保持不变',
    proposedText: '第一段保持不变\n\n**第二段全新润色**\n\n第三段保持不变',
    streaming: false,
  })

  const dels = [...editor.view.dom.querySelectorAll('.editor-inline-diff-del')].map((el) => el.textContent)
  const addBlocks = [...editor.view.dom.querySelectorAll('.editor-inline-diff-block-add')].map((el) => el.textContent)
  assert.deepEqual(dels, ['第二段旧表述'])
  assert.equal(addBlocks.length, 1)
  assert.match(addBlocks[0] ?? '', /第二段全新润色/)
  assert.ok(editor.view.dom.querySelector('.editor-inline-diff-block-add strong'))
  assert.equal(editor.view.dom.querySelectorAll('.editor-inline-diff-del-block').length, 1)
  editor.destroy()
})

test('empty selection cursor insertion renders streaming green widget with caret', () => {
  const editor = editorOf('已有段落')
  const pos = editor.state.doc.content.size - 1
  setInlineEditDiffPreview(editor, {
    from: pos,
    to: pos,
    originalText: '',
    proposedText: '正在生成的补充句子',
    streaming: true,
  })
  const add = editor.view.dom.querySelector('.editor-inline-diff-add.is-streaming')
  assert.ok(add)
  assert.match(add?.textContent ?? '', /正在生成的补充句子/)
  assert.ok(editor.view.dom.querySelector('.editor-inline-diff-caret'))
  editor.destroy()
})

test('applyMarkdownInlineEdit parses inline and multi-block markdown and supports single-step undo', () => {
  const md = '豫章故郡，洪都新府。'
  const editor = editorOf(md)
  const from = 1 + '豫章故郡，'.length
  const to = from + '洪都'.length

  applyMarkdownInlineEdit(editor, { from, to }, '**南昌**')
  assert.equal(editor.getText(), '豫章故郡，南昌新府。')
  assert.match(editor.getHTML(), /<strong>南昌<\/strong>/)

  // Single undo restores the original word
  editor.commands.undo()
  assert.equal(editor.getText(), '豫章故郡，洪都新府。')

  // Multi-block markdown replaces cleanly into separate blocks
  applyMarkdownInlineEdit(editor, { from: 1, to: editor.state.doc.content.size - 1 }, '# 新标题\n\n第一段\n\n第二段')
  assert.match(editor.getHTML(), /<h1[^>]*>新标题<\/h1>/)
  assert.match(editor.getText(), /第一段/)
  assert.match(editor.getText(), /第二段/)
  editor.destroy()
})

test('computeInlineEditDiffStats reports char stats for single-line and line stats for multi-line edits', () => {
  assert.deepEqual(computeInlineEditDiffStats('豫章故郡，洪都新府。', '豫章故郡，南昌新府。'), {
    mode: 'char',
    added: 2,
    removed: 2,
  })
  assert.deepEqual(computeInlineEditDiffStats('第一行\n旧第二行', '第一行\n新第二行\n新增第三行'), {
    mode: 'line',
    added: 2,
    removed: 1,
  })
})
