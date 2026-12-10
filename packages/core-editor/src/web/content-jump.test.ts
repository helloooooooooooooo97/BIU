import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Editor } from '@tiptap/core'
import { CONTENT_JUMP_EVENT } from '@biu/type-file-system'
import { recordEditorExtensions } from './kit.ts'
import {
  applyContentJump,
  clearContentJump,
  consumeContentJump,
  findBlockRangeById,
  markdownToPlainText,
  peekContentJump,
  posRangeForJump,
  posRangesForJump,
  rememberContentJump,
  snippetAtLine,
  stripMarkdownLine,
  tryContentJump,
} from './content-jump.ts'

function editorOf(markdown: string) {
  return new Editor({
    extensions: recordEditorExtensions(),
    content: markdown,
    contentType: 'markdown',
  })
}

function textAtCaret(editor: Editor, span = 24) {
  const from = editor.state.selection.from
  const size = editor.state.doc.content.size
  return editor.state.doc.textBetween(Math.max(0, from), Math.min(size, from + span), '\n')
}

test('content jump remembers then consumes for the matching record', () => {
  clearContentJump()
  rememberContentJump({ path: '/pages/home', start_line: 4, end_line: 6 })
  assert.equal(consumeContentJump('other'), null)
  const jump = consumeContentJump('home')
  assert.deepEqual(jump, { path: '/pages/home', start_line: 4, end_line: 6 })
  assert.equal(consumeContentJump('home'), null)
})

test('window content-jump event is remembered', () => {
  clearContentJump()
  window.dispatchEvent(
    new CustomEvent(CONTENT_JUMP_EVENT, { detail: { path: '/tasks/t1', start_line: 2, end_line: 2 } }),
  )
  assert.deepEqual(consumeContentJump('t1'), { path: '/tasks/t1', start_line: 2, end_line: 2 })
})

test('snippetAtLine strips markdown markers', () => {
  assert.equal(stripMarkdownLine('## Hello `x`'), 'Hello x')
  assert.equal(snippetAtLine('# Title\n\n- **item**\nmore', 3), 'item')
})

test('applyContentJump marks the replaced markdown without focusing', () => {
  const md = '# 欢迎\n\n第一段\n\nUNIQUE_JUMP_ANCHOR 改到这\n\n末段'
  const editor = editorOf(md)
  const caret = editor.state.selection.from
  applyContentJump(editor, md, { path: '/pages/home', start_line: 5, end_line: 5 })
  assert.equal(editor.isFocused, false)
  assert.equal(editor.state.selection.from, caret)
  assert.match(editor.view.dom.innerHTML, /page-agent-edit/)
  assert.match(editor.view.dom.textContent ?? '', /UNIQUE_JUMP_ANCHOR/)
  editor.destroy()
})

test('applyContentJump navigate still moves the caret when asked', () => {
  const md = '# 欢迎\n\n第一段\n\nUNIQUE_NAV_ANCHOR 改到这\n\n末段'
  const editor = editorOf(md)
  applyContentJump(editor, md, { path: '/pages/home', start_line: 5, end_line: 5 }, { navigate: true })
  assert.match(textAtCaret(editor), /UNIQUE_NAV_ANCHOR/)
  assert.match(editor.view.dom.innerHTML, /page-agent-edit/)
  editor.destroy()
})

test('applyContentJump marks the whole added span, not the first 48 characters', () => {
  const md = '# 欢迎\n\n这是第一段很长的正文需要整段高亮\n\n这是第二段同样要被标出来'
  const editor = editorOf(md)
  applyContentJump(editor, md, {
    path: '/pages/home',
    start_line: 1,
    end_line: 5,
    text: '欢迎\n这是第一段很长的正文需要整段高亮\n这是第二段同样要被标出来',
  })
  const marked = [...editor.view.dom.querySelectorAll('.page-agent-edit')].map((node) => node.textContent ?? '').join('')
  assert.match(marked, /第一段很长的正文需要整段高亮/)
  assert.match(marked, /第二段同样要被标出来/)
  const range = posRangeForJump(editor.state.doc, md, { path: '/pages/home', start_line: 1, end_line: 5, text: '欢迎\n这是第一段很长的正文需要整段高亮\n这是第二段同样要被标出来' })
  assert.ok(range)
  const span = editor.state.doc.textBetween(range!.from, range!.to, '\n')
  assert.match(span, /第一段/)
  assert.match(span, /第二段/)
  editor.destroy()
})

test('tryContentJump waits until new text is in the doc then marks it', () => {
  clearContentJump()
  const before = '# 欢迎\n\n旧段落'
  const after = '# 欢迎\n\n改动段落 XYZ'
  const editor = editorOf(before)
  rememberContentJump({ path: '/pages/home', start_line: 3, end_line: 3 })
  assert.equal(tryContentJump(editor, after, 'home', false), false)
  editor.commands.setContent(after, { contentType: 'markdown', emitUpdate: false })
  assert.equal(tryContentJump(editor, after, 'home', true), true)
  assert.equal(editor.isFocused, false)
  assert.match(editor.view.dom.innerHTML, /page-agent-edit/)
  assert.match(editor.view.dom.textContent ?? '', /改动段落 XYZ/)
  editor.destroy()
})

test('tryContentJump applies on every live editor before consuming', async () => {
  clearContentJump()
  const md = '# 欢迎\n\nUNIQUE_MULTI_JUMP'
  const a = editorOf(md)
  const b = editorOf(md)
  rememberContentJump({ path: '/pages/home', start_line: 3, end_line: 3 })
  assert.equal(tryContentJump(a, md, 'home', true), true)
  assert.equal(tryContentJump(b, md, 'home', true), true)
  assert.match(a.view.dom.innerHTML, /page-agent-edit/)
  assert.match(b.view.dom.innerHTML, /page-agent-edit/)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(peekContentJump(), null)
  a.destroy()
  b.destroy()
})

test('applyContentJump highlights entire newly created markdown document with headings and bold', () => {
  const md = [
    '# 滕王阁序',
    '',
    '**唐·王勃**',
    '',
    '豫章故郡，洪都新府。星分翼轸，地接衡庐。',
    '',
    '时维九月，序属三秋。潦水尽而寒潭清，烟光凝而暮山紫。',
    '',
    '落霞与孤鹜齐飞，秋水共长天一色。',
  ].join('\n')
  const editor = editorOf(md)
  applyContentJump(editor, md, {
    path: '/pages/pg07',
    start_line: 1,
    end_line: 9,
    text: md,
  })
  const marked = [...editor.view.dom.querySelectorAll('.page-agent-edit')]
    .map((node) => node.textContent ?? '')
    .join('\n')
  assert.match(marked, /滕王阁序/)
  assert.match(marked, /唐·王勃/)
  assert.match(marked, /豫章故郡，洪都新府/)
  assert.match(marked, /落霞与孤鹜齐飞，秋水共长天一色/)
  editor.destroy()
})

test('markdownToPlainText and posRangesForJump handle rich markdown (links, marks, lists, quotes, code, tables)', () => {
  const md = [
    '# 概览',
    '',
    '参考 [官方文档](https://example.com) 中的 *关键说明* 与 ~~旧方案~~。',
    '',
    '> 引用段落含 **加粗** 和 `inlineCode`',
    '',
    '- 列表第一项',
    '- 列表第二项',
    '',
    '| 列一 | 列二 |',
    '| --- | --- |',
    '| 值A | 值B |',
  ].join('\n')
  const editor = editorOf(md)
  assert.match(markdownToPlainText(md, editor), /参考 官方文档 中的 关键说明 与 旧方案/)
  const ranges = posRangesForJump(editor.state.doc, md, { path: '/pages/rich', start_line: 1, end_line: 12, text: md }, editor)
  assert.equal(ranges.length, 1)
  const text = editor.state.doc.textBetween(ranges[0]!.from, ranges[0]!.to, '\n')
  assert.match(text, /概览/)
  assert.match(text, /官方文档/)
  assert.match(text, /值B/)
  editor.destroy()
})

test('posRangesForJump disambiguates duplicate phrases using prefix, suffix, and line offset', () => {
  const md = [
    '# 报告',
    '',
    '阶段一',
    '',
    '状态：已完成',
    '',
    '阶段二',
    '',
    '状态：已完成',
    '',
    '阶段三',
    '',
    '状态：已完成',
  ].join('\n')
  const editor = editorOf(md)
  const ranges = posRangesForJump(
    editor.state.doc,
    md,
    {
      path: '/pages/dup',
      start_line: 13,
      end_line: 13,
      text: '状态：已完成',
      prefix: '阶段三',
    },
    editor,
  )
  assert.equal(ranges.length, 1)
  const beforeHit = editor.state.doc.textBetween(0, ranges[0]!.from, '\n')
  assert.match(beforeHit, /阶段三/)
  assert.equal(editor.state.doc.textBetween(ranges[0]!.from, ranges[0]!.to, '\n'), '状态：已完成')
  editor.destroy()
})

test('applyContentJump highlights multiple scattered hunks without marking unchanged middle blocks', () => {
  const md = [
    '# 滕王阁序',
    '',
    '第一段已更新内容',
    '',
    '中间未改动的第二段',
    '',
    '中间未改动的第三段',
    '',
    '第四段也已更新内容',
  ].join('\n')
  const editor = editorOf(md)
  applyContentJump(editor, md, {
    path: '/pages/multi',
    start_line: 3,
    end_line: 9,
    text: '第一段已更新内容',
    hunks: [
      { start_line: 3, end_line: 3, text: '第一段已更新内容', prefix: '# 滕王阁序', suffix: '中间未改动的第二段' },
      { start_line: 9, end_line: 9, text: '第四段也已更新内容', prefix: '中间未改动的第三段' },
    ],
  })
  const marked = [...editor.view.dom.querySelectorAll('.page-agent-edit')]
    .map((node) => node.textContent ?? '')
    .join('\n')
  assert.match(marked, /第一段已更新内容/)
  assert.match(marked, /第四段也已更新内容/)
  assert.doesNotMatch(marked, /中间未改动的第二段/)
  assert.doesNotMatch(marked, /中间未改动的第三段/)
  editor.destroy()
})

test('posRangesForJump narrows intra-paragraph edits via before_text and keeps full span on format-only edits', () => {
  const md = '豫章故郡，南昌新府。星分翼轸，地接衡庐。\n\n**唐·王勃**'
  const editor = editorOf(md)

  const narrowed = posRangesForJump(
    editor.state.doc,
    md,
    {
      path: '/pages/intra',
      start_line: 1,
      end_line: 1,
      text: '豫章故郡，南昌新府。星分翼轸，地接衡庐。',
      before_text: '豫章故郡，洪都新府。星分翼轸，地接衡庐。',
    },
    editor,
  )
  assert.equal(narrowed.length, 1)
  assert.equal(editor.state.doc.textBetween(narrowed[0]!.from, narrowed[0]!.to, '\n'), '南昌')

  const formattedOnly = posRangesForJump(
    editor.state.doc,
    md,
    {
      path: '/pages/intra',
      start_line: 3,
      end_line: 3,
      text: '**唐·王勃**',
      before_text: '唐·王勃',
    },
    editor,
  )
  assert.equal(formattedOnly.length, 1)
  assert.equal(editor.state.doc.textBetween(formattedOnly[0]!.from, formattedOnly[0]!.to, '\n'), '唐·王勃')
  editor.destroy()
})

test('posRangesForJump recovers span via head/tail anchors or prefix/suffix bracket after minor later edits', () => {
  const currentMd = [
    '# 滕王阁序',
    '',
    '豫章故郡，后来手工改过这里。',
    '',
    '落霞与孤鹜齐飞，秋水共长天一色。',
  ].join('\n')
  const editor = editorOf(currentMd)

  // Long passage whose middle paragraph was later edited -> head/tail anchor still recovers full range
  const longRanges = posRangesForJump(
    editor.state.doc,
    currentMd,
    {
      path: '/pages/recover',
      start_line: 1,
      end_line: 5,
      text: '# 滕王阁序\n\n豫章故郡，洪都新府。\n\n落霞与孤鹜齐飞，秋水共长天一色。',
    },
    editor,
  )
  assert.equal(longRanges.length, 1)
  const span = editor.state.doc.textBetween(longRanges[0]!.from, longRanges[0]!.to, '\n')
  assert.match(span, /滕王阁序/)
  assert.match(span, /落霞与孤鹜齐飞/)

  // Single-sentence edit recovered via prefix/suffix bracket (comment-anchor style)
  const bracketMd = '前文上下文定位锚点。这是后来被润色过的新句子。后文上下文定位锚点。'
  const bracketEditor = editorOf(bracketMd)
  const bracketRanges = posRangesForJump(
    bracketEditor.state.doc,
    bracketMd,
    {
      path: '/pages/bracket',
      start_line: 1,
      end_line: 1,
      text: '这是润色前的句子。',
      prefix: '前文上下文定位锚点。',
      suffix: '后文上下文定位锚点。',
    },
    bracketEditor,
  )
  assert.equal(bracketRanges.length, 1)
  assert.equal(
    bracketEditor.state.doc.textBetween(bracketRanges[0]!.from, bracketRanges[0]!.to, '\n'),
    '这是后来被润色过的新句子。',
  )
  editor.destroy()
  bracketEditor.destroy()
})

test('findBlockRangeById and posRangesForJump resolve nested blockIds inside columns, table, slide, and blockquote', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: {
      type: 'doc',
      content: [
        {
          type: 'columns',
          attrs: { blockId: 'cols1111', ratios: [1, 1] },
          content: [
            { type: 'column', attrs: { blockId: 'col11111' }, content: [{ type: 'paragraph', attrs: { blockId: 'colp1111' }, content: [{ type: 'text', text: '分栏内目标段落' }] }] },
            { type: 'column', attrs: { blockId: 'col22222' }, content: [{ type: 'paragraph', attrs: { blockId: 'colp2222' }, content: [{ type: 'text', text: '右栏内容' }] }] },
          ],
        },
        {
          type: 'table',
          attrs: { blockId: 'tbl11111' },
          content: [
            {
              type: 'tableRow',
              attrs: { blockId: 'row11111' },
              content: [
                { type: 'tableCell', attrs: { blockId: 'cell1111' }, content: [{ type: 'paragraph', attrs: { blockId: 'tblp1111' }, content: [{ type: 'text', text: '单元格目标文本' }] }] },
              ],
            },
          ],
        },
        {
          type: 'slide',
          attrs: { blockId: 'sld11111', layout: 'split', title: 'S1' },
          content: [
            { type: 'slideCell', content: [{ type: 'paragraph', attrs: { blockId: 'sldp1111' }, content: [{ type: 'text', text: '幻灯片目标段落' }] }] },
          ],
        },
        {
          type: 'blockquote',
          attrs: { blockId: 'bq111111' },
          content: [{ type: 'paragraph', attrs: { blockId: 'bqp11111' }, content: [{ type: 'text', text: '引用内目标段落' }] }],
        },
      ],
    },
  })
  try {
    const checks = [
      ['colp1111', '分栏内目标段落'],
      ['tblp1111', '单元格目标文本'],
      ['sldp1111', '幻灯片目标段落'],
      ['bqp11111', '引用内目标段落'],
    ] as const
    for (const [id, expected] of checks) {
      const hit = findBlockRangeById(editor.state.doc, id)
      assert.ok(hit, `expected range for ${id}`)
      assert.equal(editor.state.doc.textBetween(hit.from, hit.to), expected)
      const jumpRanges = posRangesForJump(
        editor.state.doc,
        '',
        { path: '/pages/nested', start_line: 1, end_line: 1, blockId: id } as Parameters<typeof posRangesForJump>[2],
        editor,
      )
      assert.equal(jumpRanges.length, 1)
      assert.equal(editor.state.doc.textBetween(jumpRanges[0]!.from, jumpRanges[0]!.to), expected)
    }
  } finally {
    editor.destroy()
  }
})
