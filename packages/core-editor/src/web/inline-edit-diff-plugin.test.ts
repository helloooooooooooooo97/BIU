/** @vitest-environment jsdom */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Editor } from '@tiptap/core'
import { recordEditorExtensions } from './kit.ts'
import {
  applyMarkdownInlineEdit,
  computeInlineEditDiffStats,
  getInlineEditDiffRange,
  setInlineEditDiffPreview,
  setInlineEditTargetRange,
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

test('E6a: inline edit plugin maps target/preview range across remote edits and invalidates when deleted', () => {
  const md = '前置内容。需要替换的原文。后置内容。'
  const editor = editorOf(md)
  try {
    const origFrom = 1 + '前置内容。'.length
    const origTo = origFrom + '需要替换的原文。'.length
    setInlineEditTargetRange(editor, { from: origFrom, to: origTo })

    // Remote edit prepends 10 chars before the target while inline-edit popover is open
    const prefix = '远端插入十个字符！'
    editor.commands.insertContentAt(1, prefix)

    const mapped = getInlineEditDiffRange(editor)
    assert.ok(mapped)
    assert.equal(mapped.invalidated, false)
    assert.equal(mapped.from, origFrom + prefix.length)
    assert.equal(mapped.to, origTo + prefix.length)
    assert.equal(editor.state.doc.textBetween(mapped.from, mapped.to), '需要替换的原文。')

    // Streaming preview uses mapped range and tracks subsequent edits
    setInlineEditDiffPreview(editor, {
      from: mapped.from,
      to: mapped.to,
      originalText: '需要替换的原文。',
      proposedText: '全新替换文本。',
      streaming: false,
    })
    editor.commands.insertContentAt(1, '再加')
    const mapped2 = getInlineEditDiffRange(editor)
    assert.ok(mapped2 && !mapped2.invalidated)
    assert.equal(editor.state.doc.textBetween(mapped2.from, mapped2.to), '需要替换的原文。')

    // Accepting at the live mapped range preserves both remote prefixes intact
    applyMarkdownInlineEdit(editor, { from: mapped2.from, to: mapped2.to }, '全新替换文本。')
    assert.equal(editor.getText(), '再加远端插入十个字符！前置内容。全新替换文本。后置内容。')

    // Deleting the entire target span marks the mapped range invalidated and clears decorations
    setInlineEditDiffPreview(editor, {
      from: 5,
      to: 12,
      originalText: editor.state.doc.textBetween(5, 12),
      proposedText: '不会生效',
      streaming: false,
    })
    editor.commands.deleteRange({ from: 1, to: 15 })
    const invalid = getInlineEditDiffRange(editor)
    assert.ok(invalid)
    assert.equal(invalid.invalidated, true)
    assert.equal(editor.view.dom.querySelectorAll('[data-inline-diff]').length, 0)
  } finally {
    editor.destroy()
  }
})

test('E6b: multi-block diff keeps exact alignment when a codeBlock contains internal newlines', () => {
  const md = ['```ts', 'const a = 1', 'const b = 2', 'const c = 3', '```', '', '尾部旧段落'].join('\n')
  const editor = editorOf(md)
  try {
    const from = 1
    const to = editor.state.doc.content.size - 1
    setInlineEditDiffPreview(editor, {
      from,
      to,
      originalText: 'const a = 1\nconst b = 2\nconst c = 3\n尾部旧段落',
      proposedText: ['```ts', 'const a = 1', 'const b = 20', 'const c = 3', '```', '', '尾部新段落'].join('\n'),
      streaming: false,
    })

    const dels = [...editor.view.dom.querySelectorAll('.editor-inline-diff-del')].map((el) => el.textContent)
    const addBlocks = [...editor.view.dom.querySelectorAll('.editor-inline-diff-block-add')].map((el) => el.textContent)
    // Only the changed code line and the changed trailing paragraph are marked deleted — never misaligned or dropped
    assert.deepEqual(dels, ['const b = 2', '尾部旧段落'])
    assert.equal(addBlocks.length, 2)
    assert.match(addBlocks[0] ?? '', /const b = 20/)
    assert.match(addBlocks[1] ?? '', /尾部新段落/)
    // Only the fully-deleted trailing paragraph gets the block-level deletion class (codeBlock only had 1 of 3 lines removed)
    assert.equal(editor.view.dom.querySelectorAll('.editor-inline-diff-del-block').length, 1)
  } finally {
    editor.destroy()
  }
})

test('E6c: concurrent overlapping edit marks modifiedRemotely=true without invalidating partial edits', () => {
  const md = '前置内容。需要替换的原文。后置内容。'
  const editor = editorOf(md)
  try {
    const origFrom = 1 + '前置内容。'.length
    const origTo = origFrom + '需要替换的原文。'.length
    setInlineEditTargetRange(editor, { from: origFrom, to: origTo })

    // 1. Non-overlapping prepend before target & append after target keep modifiedRemotely=false
    editor.commands.insertContentAt(1, '前插')
    const afterPrepend = getInlineEditDiffRange(editor)
    assert.ok(afterPrepend)
    assert.equal(afterPrepend.invalidated, false)
    assert.equal(afterPrepend.modifiedRemotely, false)

    editor.commands.insertContentAt(editor.state.doc.content.size - 1, '后加')
    const afterAppend = getInlineEditDiffRange(editor)
    assert.ok(afterAppend)
    assert.equal(afterAppend.invalidated, false)
    assert.equal(afterAppend.modifiedRemotely, false)

    // 2. Collaborator/Agent inserts characters inside the selected range -> modifiedRemotely=true, invalidated=false
    const insidePos = afterAppend.from + 2
    editor.commands.insertContentAt(insidePos, '协同插入')
    const afterOverlapInsert = getInlineEditDiffRange(editor)
    assert.ok(afterOverlapInsert)
    assert.equal(afterOverlapInsert.invalidated, false)
    assert.equal(afterOverlapInsert.modifiedRemotely, true)

    // Subsequent unrelated edit preserves sticky modifiedRemotely=true
    editor.commands.insertContentAt(1, '再插')
    const afterUnrelated = getInlineEditDiffRange(editor)
    assert.ok(afterUnrelated)
    assert.equal(afterUnrelated.modifiedRemotely, true)

    // 3. Setting a new target range resets modifiedRemotely=false, and partial edge overlap triggers it again
    const freshFrom = 1 + '再插前插前置内容。'.length
    const freshTo = freshFrom + 6
    setInlineEditTargetRange(editor, { from: freshFrom, to: freshTo })
    assert.equal(getInlineEditDiffRange(editor)?.modifiedRemotely, false)

    editor.commands.deleteRange({ from: freshFrom - 2, to: freshFrom + 2 })
    const afterPartialDelete = getInlineEditDiffRange(editor)
    assert.ok(afterPartialDelete)
    assert.equal(afterPartialDelete.invalidated, false)
    assert.equal(afterPartialDelete.modifiedRemotely, true)

    // 4. Collapsed cursor target: unrelated edit keeps false, edit right at cursor sets modifiedRemotely=true
    const cursorPos = 6
    setInlineEditTargetRange(editor, { from: cursorPos, to: cursorPos })
    editor.commands.insertContentAt(1, '远离光标')
    const cursorMoved = getInlineEditDiffRange(editor)
    assert.ok(cursorMoved)
    assert.equal(cursorMoved.modifiedRemotely, false)

    editor.commands.insertContentAt(cursorMoved.from, '正中光标')
    const cursorCollided = getInlineEditDiffRange(editor)
    assert.ok(cursorCollided)
    assert.equal(cursorCollided.modifiedRemotely, true)
  } finally {
    editor.destroy()
  }
})
