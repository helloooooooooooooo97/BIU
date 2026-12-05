import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Editor } from '@tiptap/core'
import { recordEditorExtensions } from './kit.ts'
import { applyStoredBlockIds, assignTopLevelBlockIds, encodeBlankParagraphsForParse, getBlockIdCounts, listDocBlocks, markdownWithBlockIds, nodeBlockId, restoreBlankParagraphs, stripBlockIdStamps } from './block-id.ts'
import { comparePageBlocks } from './filter-plugin.ts'

function editorOf(markdown: string) {
  return new Editor({
    extensions: recordEditorExtensions(),
    content: markdown,
    contentType: 'markdown',
  })
}

test('stripBlockIdStamps pulls ids and leaves source text', () => {
  const { text, ids } = stripBlockIdStamps('Hello <!-- biu:abc12345 -->\n\n## Title <!-- biu:def67890 -->')
  assert.deepEqual(ids, ['abc12345', 'def67890'])
  assert.equal(text.includes('<!--'), false)
  assert.match(text, /Hello/)
  assert.match(text, /## Title/)
})

test('editor assigns and serializes a stable id per top-level block', () => {
  const editor = editorOf('Hello\n\n## Title')
  const stamped = markdownWithBlockIds(editor)
  assert.match(stamped, /<!-- biu:[a-z0-9]{6,32} -->/)
  const { ids } = stripBlockIdStamps(stamped)
  assert.equal(ids.length >= 2, true)
  assert.equal(new Set(ids).size, ids.length)
  const again = editorOf('para')
  applyStoredBlockIds(again, ['aabbccdd'])
  const blocks = listDocBlocks(again.state.doc)
  assert.equal(blocks[0]?.id, 'aabbccdd')
  editor.destroy()
  again.destroy()
})

test('code fences keep id inside {} and still parse old backticks', () => {
  const fromTicks = editorOf('```ts\nconst a = 1\n```\n')
  const stamped = markdownWithBlockIds(fromTicks)
  assert.match(stamped, /:::code \{lang=ts id=[a-z0-9]{6,32}\}/)
  assert.doesNotMatch(stamped, /```/)
  assert.doesNotMatch(stamped, /<!-- biu:/)
  const again = editorOf(stamped)
  const code = [...listDocBlocks(again.state.doc)].find((item) => item.kind === 'codeBlock')
  assert.ok(code?.id)
  assert.match(again.getMarkdown(), /const a = 1/)
  fromTicks.destroy()
  again.destroy()
})

test('jsx in a code fence does not accumulate escapes on reload', () => {
  let md = '```ts\noptions.length ? <CellSelect /> : <input className="fsdb-query-input" />\n```\n'
  const counts: number[] = []
  for (let i = 0; i < 4; i++) {
    const editor = editorOf(md)
    md = markdownWithBlockIds(editor)
    counts.push((md.match(/\\/g) ?? []).length)
    editor.destroy()
  }
  assert.equal(counts[0], counts[3])
  assert.match(md, /<input className="fsdb-query-input" \/>/)
  assert.doesNotMatch(md, /&amp;lt;|&lt;input/)
})

test('page sort ranks blocks by title or kind without rewriting ids', () => {
  const a = { kind: 'paragraph', label: 'zeta', id: 'a' }
  const b = { kind: 'heading', label: 'alpha', id: 'b' }
  assert.equal(comparePageBlocks(a, b, 'title-asc') < 0, false)
  assert.equal(comparePageBlocks(a, b, 'title-desc') < 0, true)
  assert.equal(comparePageBlocks(b, a, 'kind') < 0, true)
})

test('Route A fix: mixed paragraph + codeBlock + editorBlock + paragraph never shifts blockIds on reload', () => {
  const md = [
    '首段 <!-- biu:para1111 -->',
    '',
    ':::code {lang=ts id=code2222}',
    'const x = "<!-- biu:fake9999 -->"',
    ':::',
    '',
    ':::editorBlock {kind=sandbox plugin=page-sandbox id=sand3333 title="面板" width=80% height=420px}',
    '{"file":"assets/demo.jsx"}',
    ':::',
    '',
    '尾段 <!-- biu:para4444 -->',
  ].join('\n')

  const { text, ids } = stripBlockIdStamps(md)
  assert.deepEqual(ids, ['para1111', 'para4444'])
  assert.match(text, /<!-- biu:fake9999 -->/)

  const editor = editorOf('')
  editor.commands.setContent(encodeBlankParagraphsForParse(text), { contentType: 'markdown', emitUpdate: false })
  restoreBlankParagraphs(editor)
  applyStoredBlockIds(editor, ids)

  const blocks = listDocBlocks(editor.state.doc)
  assert.deepEqual(
    blocks.map((b) => ({ kind: b.kind, id: b.id })),
    [
      { kind: 'paragraph', id: 'para1111' },
      { kind: 'codeBlock', id: 'code2222' },
      { kind: 'editorBlock', id: 'sand3333' },
      { kind: 'paragraph', id: 'para4444' },
    ],
  )
  // Also verify title/width/height survive parseMarkdown without loss!
  const sandboxNode = editor.getJSON().content?.find((n) => n.type === 'editorBlock')
  const sandboxData = sandboxNode?.attrs?.data as Record<string, unknown>
  assert.equal(sandboxData.title, '面板')
  assert.equal(sandboxData.width, '80%')
  assert.equal(sandboxData.height, '420px')
  editor.destroy()
})

test('Route A fix: blank lines and indented lines inside :::table do not leak zero-width sentinels', () => {
  const md = [
    ':::table',
    '',
    ':::row',
    '',
    ':::td',
    '单元格第一行',
    '',
    '',
    '  缩进行',
    ':::',
    '',
    ':::td',
    '右格',
    ':::',
    '',
    ':::',
    '',
    ':::',
  ].join('\n')
  const editor = editorOf('')
  editor.commands.setContent(encodeBlankParagraphsForParse(md), { contentType: 'markdown', emitUpdate: false })
  restoreBlankParagraphs(editor)
  const out = editor.getMarkdown()
  assert.equal(out.includes('\u200BBIU_'), false)
  editor.destroy()
})

test('Route A fix: two :::code fences separated by a normal paragraph do not swallow the paragraph', () => {
  const md = [
    ':::code {lang=ts id=codeaaaa}',
    'const a = 1',
    ':::',
    '',
    '中间普通正文段落',
    '',
    ':::code {lang=ts id=codebbbb}',
    'const b = 2',
    ':::',
  ].join('\n')
  const editor = editorOf(md)
  const types = (editor.getJSON().content ?? []).map((n) => n.type)
  assert.deepEqual(types, ['codeBlock', 'paragraph', 'codeBlock'])
  assert.match(editor.getHTML(), /<p>中间普通正文段落<\/p>/)
  editor.destroy()
})

test('Route A fix: valid LaTeX backslash escapes survive markdown roundtrip intact', () => {
  const md = '行内 $a\\_b + \\[c\\]$ 与块级\n\n$$\nx \\\\ [10pt] y\\_z\n$$'
  const editor = editorOf(md)
  const latexes: string[] = []
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'inlineMath' || node.type.name === 'blockMath') {
      latexes.push(String(node.attrs.latex ?? ''))
    }
  })
  assert.ok(latexes.some((l) => l.includes('\\_')))
  assert.ok(latexes.some((l) => l.includes('\\[')))
  editor.destroy()
})

function assertBlockIdCoherence(editor: Editor) {
  const counts = getBlockIdCounts(editor.state)
  assert.ok(counts, 'blockId plugin state must exist')
  const actual = new Map<string, number>()
  const ids: string[] = []
  editor.state.doc.forEach((child) => {
    const id = nodeBlockId(child)
    assert.ok(id.length > 0, `top-level ${child.type.name} must have a non-empty blockId`)
    ids.push(id)
    actual.set(id, (actual.get(id) ?? 0) + 1)
  })
  assert.equal(new Set(ids).size, ids.length, `top-level blockIds must be unique: ${ids.join(', ')}`)
  assert.deepEqual([...counts.entries()].sort(), [...actual.entries()].sort())
}

test('E1: ReplaceAroundStep (lift/wrap) and AttrStep keep idCounts exact and all top-level blockIds unique & non-empty', () => {
  // 1. tr.lift: unwrap blockquote([p(""), p("")]) to top-level
  const liftEditor = editorOf('> first line\n>\n> second line')
  try {
    const initTr = assignTopLevelBlockIds(liftEditor.state)
    if (initTr) liftEditor.view.dispatch(initTr)
    const bqNode = liftEditor.state.doc.child(0)
    assert.equal(bqNode.type.name, 'blockquote')
    assert.equal(bqNode.childCount, 2)
    assertBlockIdCoherence(liftEditor)

    const beforeChildCount = liftEditor.state.doc.childCount
    const bqRange = liftEditor.state.doc.resolve(2).blockRange(liftEditor.state.doc.resolve(bqNode.nodeSize - 2))
    assert.ok(bqRange)
    const liftTr = liftEditor.state.tr.lift(bqRange, 0)
    liftEditor.view.dispatch(liftTr)

    assert.equal(liftEditor.state.doc.childCount, beforeChildCount + 1)
    assert.equal(liftEditor.state.doc.child(0).type.name, 'paragraph')
    assert.equal(liftEditor.state.doc.child(0).textContent, 'first line')
    assert.equal(liftEditor.state.doc.child(1).type.name, 'paragraph')
    assert.equal(liftEditor.state.doc.child(1).textContent, 'second line')
    assertBlockIdCoherence(liftEditor)
  } finally {
    liftEditor.destroy()
  }

  // 2. tr.wrap: wrap top-level paragraph into blockquote without leaving ghost idCounts
  const wrapEditor = editorOf('hello world')
  try {
    applyStoredBlockIds(wrapEditor, ['aaa11111'])
    assertBlockIdCoherence(wrapEditor)
    assert.equal(getBlockIdCounts(wrapEditor.state)?.get('aaa11111'), 1)

    const pRange = wrapEditor.state.doc.resolve(1).blockRange(wrapEditor.state.doc.resolve(wrapEditor.state.doc.content.size - 1))
    assert.ok(pRange)
    const bqType = wrapEditor.state.schema.nodes.blockquote!
    wrapEditor.view.dispatch(wrapEditor.state.tr.wrap(pRange, [{ type: bqType }]))

    assert.equal(wrapEditor.state.doc.child(0).type.name, 'blockquote')
    assert.equal(getBlockIdCounts(wrapEditor.state)?.has('aaa11111'), false)
    assertBlockIdCoherence(wrapEditor)
  } finally {
    wrapEditor.destroy()
  }

  // 3. AttrStep: clearing or duplicating a top-level blockId is immediately repaired
  const attrEditor = editorOf('first block\n\nsecond block')
  try {
    applyStoredBlockIds(attrEditor, ['blk11111', 'blk22222'])
    assertBlockIdCoherence(attrEditor)

    // Clear blockId via AttrStep
    attrEditor.view.dispatch(attrEditor.state.tr.setNodeAttribute(0, 'blockId', ''))
    assertBlockIdCoherence(attrEditor)
    assert.notEqual(nodeBlockId(attrEditor.state.doc.child(0)), '')

    // Duplicate blockId of second block onto first block via AttrStep
    const secondId = nodeBlockId(attrEditor.state.doc.child(1))
    attrEditor.view.dispatch(attrEditor.state.tr.setNodeAttribute(0, 'blockId', secondId))
    assertBlockIdCoherence(attrEditor)
    assert.notEqual(nodeBlockId(attrEditor.state.doc.child(0)), secondId)
  } finally {
    attrEditor.destroy()
  }
})
