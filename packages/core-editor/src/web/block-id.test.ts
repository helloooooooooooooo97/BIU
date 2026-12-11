import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Editor } from '@tiptap/core'
import { ADDRESSABLE_BLOCK_TYPES } from '@biu/type-file-system/editor-doc'
import { recordEditorExtensions } from './kit.ts'
import { applyStoredBlockIds, assignTopLevelBlockIds, encodeBlankParagraphsForParse, getBlockIdCounts, listDocBlocks, markdownWithBlockIds, nodeBlockId, restoreBlankParagraphs, serializePmDocIncremental, stripBlockIdStamps } from './block-id.ts'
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
  editor.state.doc.descendants((node) => {
    if (ADDRESSABLE_BLOCK_TYPES.has(node.type.name)) {
      const id = nodeBlockId(node)
      assert.ok(id.length > 0, `addressable ${node.type.name} must have a non-empty blockId`)
      ids.push(id)
      actual.set(id, (actual.get(id) ?? 0) + 1)
    }
    if (node.isTextblock || node.isLeaf) return false
    return true
  })
  assert.equal(new Set(ids).size, ids.length, `all blockIds must be unique: ${ids.join(', ')}`)
  assert.deepEqual([...counts.entries()].sort(), [...actual.entries()].sort())
}

test('E1: ReplaceAroundStep (lift/wrap) and AttrStep keep idCounts exact and all blockIds unique & non-empty', () => {
  // 1. tr.lift: unwrap blockquote([p(""), p("")]) to top-level
  const liftEditor = editorOf('> first line\n>\n> second line')
  try {
    const initTr = assignTopLevelBlockIds(liftEditor.state)
    if (initTr) liftEditor.view.dispatch(initTr)
    const bqNode = liftEditor.state.doc.child(0)
    assert.equal(bqNode.type.name, 'blockquote')
    assert.equal(bqNode.childCount, 2)
    assertBlockIdCoherence(liftEditor)
    const innerId0 = nodeBlockId(bqNode.child(0))
    const innerId1 = nodeBlockId(bqNode.child(1))

    const beforeChildCount = liftEditor.state.doc.childCount
    const bqRange = liftEditor.state.doc.resolve(2).blockRange(liftEditor.state.doc.resolve(bqNode.nodeSize - 2))
    assert.ok(bqRange)
    const liftTr = liftEditor.state.tr.lift(bqRange, 0)
    liftEditor.view.dispatch(liftTr)

    assert.equal(liftEditor.state.doc.childCount, beforeChildCount + 1)
    assert.equal(liftEditor.state.doc.child(0).type.name, 'paragraph')
    assert.equal(liftEditor.state.doc.child(0).textContent, 'first line')
    assert.equal(nodeBlockId(liftEditor.state.doc.child(0)), innerId0)
    assert.equal(liftEditor.state.doc.child(1).type.name, 'paragraph')
    assert.equal(liftEditor.state.doc.child(1).textContent, 'second line')
    assert.equal(nodeBlockId(liftEditor.state.doc.child(1)), innerId1)
    assertBlockIdCoherence(liftEditor)
  } finally {
    liftEditor.destroy()
  }

  // 2. tr.wrap: wrap top-level paragraph into blockquote preserves inner paragraph blockId and assigns wrapper blockId
  const wrapEditor = editorOf('hello world')
  try {
    applyStoredBlockIds(wrapEditor, ['aaa11111'])
    assertBlockIdCoherence(wrapEditor)
    assert.equal(getBlockIdCounts(wrapEditor.state)?.get('aaa11111'), 1)

    const pRange = wrapEditor.state.doc.resolve(1).blockRange(wrapEditor.state.doc.resolve(wrapEditor.state.doc.content.size - 1))
    assert.ok(pRange)
    const bqType = wrapEditor.state.schema.nodes.blockquote!
    wrapEditor.view.dispatch(wrapEditor.state.tr.wrap(pRange, [{ type: bqType }]))

    const bq = wrapEditor.state.doc.child(0)
    assert.equal(bq.type.name, 'blockquote')
    assert.ok(nodeBlockId(bq).length > 0)
    assert.notEqual(nodeBlockId(bq), 'aaa11111')
    assert.equal(nodeBlockId(bq.child(0)), 'aaa11111')
    assert.equal(getBlockIdCounts(wrapEditor.state)?.get('aaa11111'), 1)
    assertBlockIdCoherence(wrapEditor)
  } finally {
    wrapEditor.destroy()
  }

  // 3. AttrStep: clearing or duplicating a top-level or nested blockId is immediately repaired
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

test('recursive blockId covers columns, tables, slides, lists, and blockquotes with parentId in listDocBlocks', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '',
  })
  try {
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'columns',
          attrs: { ratios: [1, 1] },
          content: [
            { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Col A' }] }] },
            { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Col B' }] }] },
          ],
        },
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'H1' }] }] },
              ],
            },
            {
              type: 'tableRow',
              content: [
                { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'C1' }] }] },
              ],
            },
          ],
        },
        {
          type: 'slide',
          attrs: { layout: 'split', title: 'S1' },
          content: [
            { type: 'slideCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Slide P1' }] }] },
          ],
        },
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item 1' }] }] },
          ],
        },
      ],
    })
    assertBlockIdCoherence(editor)

    const blocks = listDocBlocks(editor.state.doc)
    const byKind = (kind: string) => blocks.filter((b) => b.kind === kind)
    assert.equal(byKind('columns').length, 1)
    assert.equal(byKind('column').length, 2)
    assert.equal(byKind('table').length, 1)
    assert.equal(byKind('tableRow').length, 2)
    assert.equal(byKind('tableHeader').length, 1)
    assert.equal(byKind('tableCell').length, 1)
    assert.equal(byKind('slide').length, 1)
    assert.equal(byKind('bulletList').length, 1)
    assert.equal(byKind('listItem').length, 1)

    const colsId = byKind('columns')[0]!.id
    const col0 = byKind('column')[0]!
    assert.equal(col0.parentId, colsId)
    const colAPara = blocks.find((b) => b.kind === 'paragraph' && b.label === 'Col A')
    assert.equal(colAPara?.parentId, col0.id)

    const cell = byKind('tableCell')[0]!
    const cellPara = blocks.find((b) => b.kind === 'paragraph' && b.label === 'C1')
    assert.equal(cellPara?.parentId, cell.id)

    const slide = byKind('slide')[0]!
    const slidePara = blocks.find((b) => b.kind === 'paragraph' && b.label === 'Slide P1')
    assert.equal(slidePara?.parentId, slide.id)

    const listItem = byKind('listItem')[0]!
    const listPara = blocks.find((b) => b.kind === 'paragraph' && b.label === 'Item 1')
    assert.equal(listPara?.parentId, listItem.id)
  } finally {
    editor.destroy()
  }
})

test('O(1) single-step fast path preserves idCounts reference on nested typing/formatting and assigns fresh id on nested split', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '',
  })
  try {
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'columns',
          attrs: { ratios: [1, 1] },
          content: [
            { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello world' }] }] },
            { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Right' }] }] },
          ],
        },
      ],
    })
    assertBlockIdCoherence(editor)

    const col0ParaPos = 2 // columns(0) -> column(1) -> paragraph(2)
    const origParaId = nodeBlockId(editor.state.doc.nodeAt(col0ParaPos)!)
    const countsBefore = getBlockIdCounts(editor.state)

    // Single-step typing inside nested paragraph hits O(1) fast path (reuses exact idCounts Map reference)
    editor.view.dispatch(editor.state.tr.insertText('!', col0ParaPos + 6))
    assert.equal(getBlockIdCounts(editor.state), countsBefore, 'typing inside nested textblock must hit O(1) fast path')
    assert.equal(nodeBlockId(editor.state.doc.nodeAt(col0ParaPos)!), origParaId)

    // Single-step inline deletion hits O(1) fast path
    editor.view.dispatch(editor.state.tr.delete(col0ParaPos + 6, col0ParaPos + 7))
    assert.equal(getBlockIdCounts(editor.state), countsBefore, 'deleting inside nested textblock must hit O(1) fast path')

    // Single-step mark toggle hits O(1) fast path
    const boldMark = editor.state.schema.marks.bold!.create()
    editor.view.dispatch(editor.state.tr.addMark(col0ParaPos + 1, col0ParaPos + 6, boldMark))
    assert.equal(getBlockIdCounts(editor.state), countsBefore, 'adding mark inside nested textblock must hit O(1) fast path')

    // Splitting nested paragraph breaks fast path and assigns a brand-new unique blockId to the second paragraph
    editor.view.dispatch(editor.state.tr.split(col0ParaPos + 6))
    assertBlockIdCoherence(editor)
    const col0 = editor.state.doc.child(0).child(0)
    assert.equal(col0.childCount, 2)
    assert.equal(nodeBlockId(col0.child(0)), origParaId)
    assert.notEqual(nodeBlockId(col0.child(1)), origParaId)
  } finally {
    editor.destroy()
  }
})

test('serializePmDocIncremental guarantees nested blockIds when a container subtree has missing nested ids', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: {
      type: 'doc',
      content: [
        {
          type: 'columns',
          attrs: { blockId: 'cols1111', ratios: [1, 1] },
          content: [
            { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A' }] }] },
            { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'B' }] }] },
          ],
        },
      ],
    },
  })
  try {
    const serialized = serializePmDocIncremental(editor.state.doc)
    const cols = serialized.content[0]!
    assert.equal(cols.attrs?.blockId, 'cols1111')
    const col0 = cols.content?.[0]!
    const col1 = cols.content?.[1]!
    assert.ok(typeof col0.attrs?.blockId === 'string' && col0.attrs.blockId.length >= 6)
    assert.ok(typeof col1.attrs?.blockId === 'string' && col1.attrs.blockId.length >= 6)
    assert.ok(typeof col0.content?.[0]?.attrs?.blockId === 'string' && col0.content[0].attrs.blockId.length >= 6)
    assert.ok(typeof col1.content?.[0]?.attrs?.blockId === 'string' && col1.content[0].attrs.blockId.length >= 6)
  } finally {
    editor.destroy()
  }
})

test('editorBlock dual-ID sync: attrs.id === attrs.blockId across insert, setContent, duplicate, and AttrStep', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '',
  })
  try {
    // 1. setContent with missing, partial (only id / only blockId), mismatched, and duplicated editorBlocks
    editor.commands.setContent({
      type: 'doc',
      content: [
        { type: 'editorBlock', attrs: { kind: 'sandbox', data: { source: '1' } } },
        { type: 'editorBlock', attrs: { kind: 'sandbox', id: 'keep1111', data: { source: '2' } } },
        { type: 'editorBlock', attrs: { kind: 'sandbox', blockId: 'keep2222', data: { source: '3' } } },
        { type: 'editorBlock', attrs: { kind: 'sandbox', id: 'canon333', blockId: 'stale999', data: { source: '4' } } },
        { type: 'editorBlock', attrs: { kind: 'sandbox', id: 'keep1111', data: { source: '5' } } },
      ],
    })
    assertBlockIdCoherence(editor)

    const blocks = (editor.getJSON().content ?? []).filter((n) => n.type === 'editorBlock')
    assert.equal(blocks.length, 5)
    for (const block of blocks) {
      assert.match(String(block.attrs?.id ?? ''), /^[a-z0-9]{6,32}$/i)
      assert.equal(block.attrs?.blockId, block.attrs?.id, 'editorBlock attrs.blockId must equal attrs.id')
    }
    assert.equal(blocks[1]?.attrs?.id, 'keep1111')
    assert.equal(blocks[1]?.attrs?.blockId, 'keep1111')
    assert.equal(blocks[2]?.attrs?.id, 'keep2222')
    assert.equal(blocks[2]?.attrs?.blockId, 'keep2222')
    assert.equal(blocks[3]?.attrs?.id, 'canon333')
    assert.equal(blocks[3]?.attrs?.blockId, 'canon333')
    assert.notEqual(blocks[4]?.attrs?.id, 'keep1111')
    assert.equal(blocks[4]?.attrs?.blockId, blocks[4]?.attrs?.id)

    // 2. AttrStep clearing blockId or id on editorBlock is immediately re-aligned synchronously
    const pos1 = editor.state.doc.child(0).nodeSize
    editor.view.dispatch(editor.state.tr.setNodeAttribute(pos1, 'blockId', ''))
    assertBlockIdCoherence(editor)
    assert.equal(editor.state.doc.nodeAt(pos1)?.attrs.id, 'keep1111')
    assert.equal(editor.state.doc.nodeAt(pos1)?.attrs.blockId, 'keep1111')

    editor.view.dispatch(editor.state.tr.setNodeAttribute(pos1, 'id', 'renamed1'))
    assertBlockIdCoherence(editor)
    assert.equal(editor.state.doc.nodeAt(pos1)?.attrs.id, 'renamed1')
    assert.equal(editor.state.doc.nodeAt(pos1)?.attrs.blockId, 'renamed1')
  } finally {
    editor.destroy()
  }
})

test('pageBlockIds skips reassignment on remote y-sync$ transactions while keeping idCounts updated', () => {
  const editor = editorOf('first paragraph')
  try {
    applyStoredBlockIds(editor, ['para1111'])
    assertBlockIdCoherence(editor)

    const schema = editor.state.schema
    const remotePara = schema.nodes.paragraph!.create({ blockId: '' }, schema.text('remote text'))
    const tr = editor.state.tr
      .insert(editor.state.doc.content.size, remotePara)
      .setMeta('y-sync$', { isChangeOrigin: true })
    editor.view.dispatch(tr)

    // Remote paragraph without blockId must NOT be rewritten by local appendTransaction
    assert.equal(editor.state.doc.childCount, 2)
    assert.equal(editor.state.doc.child(1).attrs.blockId, '')

    // Remote block WITH a valid blockId updates idCounts accurately
    const remoteNamed = schema.nodes.paragraph!.create({ blockId: 'rem22222' }, schema.text('named remote'))
    editor.view.dispatch(
      editor.state.tr
        .insert(editor.state.doc.content.size, remoteNamed)
        .setMeta('y-sync$', { isChangeOrigin: true }),
    )
    assert.equal(getBlockIdCounts(editor.state)?.get('rem22222'), 1)

    // Local typing in the first paragraph still hits O(1) fast path without touching remote blocks
    const countsBefore = getBlockIdCounts(editor.state)
    editor.view.dispatch(editor.state.tr.insertText('!', 2))
    assert.equal(getBlockIdCounts(editor.state), countsBefore)
    assert.equal(editor.state.doc.child(1).attrs.blockId, '')
  } finally {
    editor.destroy()
  }
})
