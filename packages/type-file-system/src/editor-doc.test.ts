import { test } from 'vitest'
import assert from 'node:assert/strict'
import { editorSchema } from './editor-schema.ts'
import {
  applyEditorDocPatch,
  blockRowsToDoc,
  buildStructuredColumnsNode,
  buildStructuredTableNode,
  collectBlockDataAssetNames,
  computeEditorDocPatch,
  deleteBlockInDoc,
  docToBlockRows,
  editorNodeBlockId,
  extractDocAssets,
  extractDocEditorBlocks,
  fenceMarkerForBody,
  findBlockLocation,
  formatBlockTreeOutline,
  formatEditorBlockFence,
  insertBlockInDoc,
  mergeEditorDocs,
  moveBlockInDoc,
  normalizeEditorDoc,
  parseEditorBlockData,
  parseEditorBlockMeta,
  parseFenceAttrs,
  parseFenceOpenLine,
  parseInlineMarkdownToNodes,
  parseMarkdownBlocks,
  patchBlockInDoc,
  patchEditorBlockInDoc,
  replaceBlockInDoc,
  sanitizeTextblockChildren,
  scanEditorBlockFences,
  serializeDocCleanMarkdown,
  serializeDocFallbackMarkdown,
  takeEditorBlockFence,
  type EditorDoc,
  type EditorNode,
} from './editor-doc.ts'

test('parseFenceAttrs and parseFenceOpenLine handle escaped quotes and braces inside title', () => {
  const line = ':::editorBlock {kind=sandbox plugin=page-sandbox id=ab12cd34 title="f(x) { return \\"ok\\" }" width=80% height=420px}'
  const open = parseFenceOpenLine(line)
  assert.ok(open)
  assert.equal(open.colons, 3)
  assert.equal(open.name, 'editorBlock')
  const meta = parseEditorBlockMeta(open.header)
  assert.equal(meta.kind, 'sandbox')
  assert.equal(meta.plugin, 'page-sandbox')
  assert.equal(meta.id, 'ab12cd34')
  assert.equal(meta.extras.title, 'f(x) { return "ok" }')
  assert.equal(meta.extras.width, '80%')
  assert.equal(meta.extras.height, '420px')
  assert.deepEqual(parseFenceAttrs('a="x \\"y\\"" b=\'z\' c=plain'), { a: 'x "y"', b: 'z', c: 'plain' })
})

test('variable-length colon fences safely wrap bodies containing :::', () => {
  const script = '<timeline>\n:::\n# comment\n<track />\n</timeline>'
  assert.equal(fenceMarkerForBody(script, 3), '::::')
  const formatted = formatEditorBlockFence('video', 'page-video', { script, title: '演示', height: '360px' }, 'vid12345')
  assert.ok(formatted.startsWith('::::editorBlock '))
  assert.ok(formatted.endsWith('\n::::'))
  const taken = takeEditorBlockFence(formatted + '\n\n普通正文段落\n\n:::code {lang=ts id=cd123456}\nconst x = 1\n:::')
  assert.ok(taken)
  assert.equal(taken.colons, 4)
  assert.equal(taken.body, script)
  const meta = parseEditorBlockMeta(taken.header)
  assert.equal(meta.extras.title, '演示')
  assert.equal(meta.extras.height, '360px')
})

test('scanEditorBlockFences ignores editorBlock examples inside backtick and :::code fences', () => {
  const md = [
    '# 文档',
    '',
    '```markdown',
    ':::editorBlock {kind=sandbox plugin=page-sandbox id=fake1111}',
    '<div>教程示例</div>',
    ':::',
    '```',
    '',
    ':::code {lang=md id=code1111}',
    ':::editorBlock {kind=html plugin=page-html-blocks id=fake2222}',
    '<div>代码围栏示例</div>',
    ':::',
    ':::',
    '',
    '普通段落',
    '',
    ':::editorBlock {kind=excalidraw plugin=page-excalidraw id=real1111}',
    '{"file":"assets/board.json"}',
    ':::',
  ].join('\n')
  const fences = scanEditorBlockFences(md)
  assert.equal(fences.length, 1)
  assert.equal(fences[0]?.id, 'real1111')
  assert.equal(fences[0]?.kind, 'excalidraw')
})

test('legacy 3-colon editorBlock does not swallow paragraphs before a second block', () => {
  const md = [
    ':::editorBlock {kind=sandbox plugin=page-sandbox id=blk11111}',
    '<div>one</div>',
    ':::',
    '',
    '中间的普通正文段落，绝对不能被吞掉！',
    '',
    ':::editorBlock {kind=sandbox plugin=page-sandbox id=blk22222}',
    '<div>two</div>',
    ':::',
  ].join('\n')
  const fences = scanEditorBlockFences(md)
  assert.equal(fences.length, 2)
  assert.equal(fences[0]?.id, 'blk11111')
  assert.equal(fences[0]?.body, '<div>one</div>')
  assert.equal(fences[1]?.id, 'blk22222')
  assert.equal(fences[1]?.body, '<div>two</div>')
})

test('formatEditorBlockFence preserves custom plugin fields on sandbox and html file blocks', () => {
  const fence = formatEditorBlockFence(
    'sandbox',
    'page-sandbox',
    {
      file: 'assets/a.jsx',
      dataFile: 'assets/a.json',
      title: '面板',
      width: '100%',
      height: '500px',
      theme: 'ocean',
    },
    'sand1234',
  )
  const taken = takeEditorBlockFence(fence)
  assert.ok(taken)
  const meta = parseEditorBlockMeta(taken.header)
  const data = parseEditorBlockData(meta.kind, taken.body, meta.extras)
  assert.equal(data.file, 'assets/a.jsx')
  assert.equal(data.dataFile, 'assets/a.json')
  assert.equal(data.title, '面板')
  assert.equal(data.width, '100%')
  assert.equal(data.height, '500px')
  assert.equal(data.theme, 'ocean')
})

test('collectBlockDataAssetNames and extractDocAssets protect 3rd-party plugin assets automatically', () => {
  const doc: EditorDoc = {
    type: 'doc',
    content: [
      { type: 'image', attrs: { blockId: 'img11111', src: '/api/db/file/hero.png', alt: 'hero' } },
      {
        type: 'editorBlock',
        attrs: {
          id: 'blk33333',
          blockId: 'blk33333',
          kind: 'custom-3rd-party',
          plugin: 'community-widget',
          data: {
            file: 'assets/widget-state.json',
            poster: '/api/db/file/poster.webp',
            nested: { items: [{ src: 'assets/item-1.png' }] },
          },
        },
      },
    ],
  }
  const { contentAssets, blockAssets } = extractDocAssets(doc)
  assert.ok(contentAssets.has('hero.png'))
  assert.ok(contentAssets.has('widget-state.json'))
  assert.ok(contentAssets.has('poster.webp'))
  assert.ok(contentAssets.has('item-1.png'))
  assert.equal(blockAssets.length, 1)
  assert.equal(blockAssets[0]?.blockId, 'blk33333')
  assert.deepEqual(blockAssets[0]?.names, ['item-1.png', 'poster.webp', 'widget-state.json'])

  const direct = collectBlockDataAssetNames('unknown', 'unknown', { cover: 'assets/c.jpg' })
  assert.ok(direct.has('c.jpg'))
})

test('normalizeEditorDoc, docToBlockRows, blockRowsToDoc, and patchEditorBlockInDoc roundtrip cleanly', () => {
  const raw: EditorDoc = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 1, blockId: 'head1111' }, content: [{ type: 'text', text: 'Title' }] },
      {
        type: 'editorBlock',
        attrs: { id: 'edbk1111', kind: 'sandbox', plugin: 'page-sandbox', data: { file: 'assets/x.jsx', title: 'Old' } },
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'No ID yet' }] },
    ],
  }
  const { doc, changed } = normalizeEditorDoc(raw)
  assert.equal(changed, true)
  assert.equal(doc.content[0]?.attrs?.blockId, 'head1111')
  assert.equal(doc.content[1]?.attrs?.id, 'edbk1111')
  assert.equal(doc.content[1]?.attrs?.blockId, 'edbk1111')
  assert.ok(typeof doc.content[2]?.attrs?.blockId === 'string' && doc.content[2]!.attrs!.blockId)

  const rows = docToBlockRows(doc)
  assert.equal(rows.length, 3)
  assert.deepEqual(blockRowsToDoc(rows), doc)

  const patched = patchEditorBlockInDoc(doc, 'edbk1111', { data: { title: 'New', width: '90%' } })
  assert.equal(patched.found, true)
  const blocks = extractDocEditorBlocks(patched.doc)
  assert.equal(blocks[0]?.data.title, 'New')
  assert.equal(blocks[0]?.data.width, '90%')
  assert.equal(blocks[0]?.data.file, 'assets/x.jsx')
})

test('mergeEditorDocs auto-merges non-overlapping edits and reports true same-block conflicts', () => {
  const base: EditorDoc = {
    type: 'doc',
    content: [
      { type: 'paragraph', attrs: { blockId: 'b1111111' }, content: [{ type: 'text', text: 'First' }] },
      { type: 'paragraph', attrs: { blockId: 'b2222222' }, content: [{ type: 'text', text: 'Second' }] },
      { type: 'paragraph', attrs: { blockId: 'b3333333' }, content: [{ type: 'text', text: 'Third' }] },
    ],
  }
  // User edits b1 and appends b4; Agent edits b3 concurrently
  const local: EditorDoc = {
    type: 'doc',
    content: [
      { type: 'paragraph', attrs: { blockId: 'b1111111' }, content: [{ type: 'text', text: 'First (User)' }] },
      { type: 'paragraph', attrs: { blockId: 'b2222222' }, content: [{ type: 'text', text: 'Second' }] },
      { type: 'paragraph', attrs: { blockId: 'b3333333' }, content: [{ type: 'text', text: 'Third' }] },
      { type: 'paragraph', attrs: { blockId: 'b4444444' }, content: [{ type: 'text', text: 'User added' }] },
    ],
  }
  const remote: EditorDoc = {
    type: 'doc',
    content: [
      { type: 'paragraph', attrs: { blockId: 'b1111111' }, content: [{ type: 'text', text: 'First' }] },
      { type: 'paragraph', attrs: { blockId: 'b2222222' }, content: [{ type: 'text', text: 'Second' }] },
      { type: 'paragraph', attrs: { blockId: 'b3333333' }, content: [{ type: 'text', text: 'Third (Agent)' }] },
    ],
  }
  const merged = mergeEditorDocs(base, local, remote)
  assert.equal(merged.ok, true)
  if (merged.ok) {
    assert.equal(merged.doc.content.length, 4)
    assert.equal(merged.doc.content[0]?.content?.[0]?.text, 'First (User)')
    assert.equal(merged.doc.content[2]?.content?.[0]?.text, 'Third (Agent)')
    assert.equal(merged.doc.content[3]?.content?.[0]?.text, 'User added')
  }

  // Same-block conflict -> ok: false, preserves local in mergedPreview
  const remoteConflict: EditorDoc = {
    type: 'doc',
    content: [
      { type: 'paragraph', attrs: { blockId: 'b1111111' }, content: [{ type: 'text', text: 'First (Agent Conflict)' }] },
      { type: 'paragraph', attrs: { blockId: 'b2222222' }, content: [{ type: 'text', text: 'Second' }] },
      { type: 'paragraph', attrs: { blockId: 'b3333333' }, content: [{ type: 'text', text: 'Third' }] },
    ],
  }
  const conflict = mergeEditorDocs(base, local, remoteConflict)
  assert.equal(conflict.ok, false)
  if (!conflict.ok) {
    assert.equal(conflict.conflicts.length, 1)
    assert.equal(conflict.conflicts[0]?.blockId, 'b1111111')
    assert.equal(conflict.conflicts[0]?.reason, 'both-modified')
    assert.equal(conflict.mergedPreview.content[0]?.content?.[0]?.text, 'First (User)')
  }
})

test('parseMarkdownBlocks preserves blockIds without shifting across code and editorBlock fences', () => {
  const md = [
    '第一段 <!-- biu:para1111 -->',
    '',
    ':::code {lang=ts id=code2222}',
    'const x = 1',
    ':::',
    '',
    ':::editorBlock {kind=sandbox plugin=page-sandbox id=sand3333 title="演示"}',
    '{"file":"assets/demo.jsx"}',
    ':::',
    '',
    '最后一段 <!-- biu:para4444 -->',
  ].join('\n')
  const { doc } = parseMarkdownBlocks(md)
  assert.deepEqual(
    doc.content.map((n) => ({ type: n.type, id: n.attrs?.blockId })),
    [
      { type: 'paragraph', id: 'para1111' },
      { type: 'codeBlock', id: 'code2222' },
      { type: 'editorBlock', id: 'sand3333' },
      { type: 'paragraph', id: 'para4444' },
    ],
  )
})

test('sanitizeTextblockChildren lifts block nodes out of paragraphs/headings and preserves valid references', () => {
  const clean: EditorDoc = {
    type: 'doc',
    content: [{ type: 'paragraph', attrs: { blockId: 'a1111111' }, content: [{ type: 'text', text: 'hello' }] }],
  }
  assert.equal(sanitizeTextblockChildren(clean), clean)

  const mixed: EditorDoc = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        attrs: { blockId: 'b1111111' },
        content: [
          { type: 'text', text: '{{' },
          { type: 'image', attrs: { src: '/api/db/file/a.png', alt: '图 1' }, marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] },
          { type: 'text', text: '}}' },
        ],
      },
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              {
                type: 'paragraph',
                content: [
                  { type: 'image', attrs: { src: '/api/db/file/b.png' } },
                  { type: 'text', text: ' 说明' },
                ],
              },
            ],
          },
        ],
      },
    ],
  }
  const { doc, changed } = normalizeEditorDoc(mixed)
  assert.equal(changed, true)
  assert.deepEqual(
    doc.content.map((n) => n.type),
    ['paragraph', 'image', 'paragraph', 'bulletList'],
  )
  assert.equal((doc.content[1] as { marks?: unknown }).marks, undefined)
  assert.equal(doc.content[0]?.attrs?.blockId, 'b1111111')
  assert.notEqual(doc.content[2]?.attrs?.blockId, 'b1111111')
  const listItemContent = doc.content[3]?.content?.[0]?.content ?? []
  assert.deepEqual(
    listItemContent.map((n) => n.type),
    ['paragraph', 'image', 'paragraph'],
  )
})

test('recursive normalizeEditorDoc + docToBlockRows/blockRowsToDoc preserve parentId tree across columns and tables', () => {
  const cols = buildStructuredColumnsNode({
    ratios: [1, 2],
    columns: ['左栏第一段', '右栏内容'],
  })
  const tbl = buildStructuredTableNode({
    rows: [
      ['字段', { text: '说明', header: true, align: 'center' }],
      ['速度', { text: '极快', background: '#fef3c7' }],
    ],
  })
  const doc = normalizeEditorDoc({ type: 'doc', content: [cols, tbl] }).doc

  const rows = docToBlockRows(doc)
  // Every row has a unique blockId; columns children have parentId = columns.blockId, paragraphs have parentId = column.blockId
  const idSet = new Set(rows.map((r) => r.blockId))
  assert.equal(idSet.size, rows.length)

  const colsRow = rows.find((r) => r.type === 'columns')!
  assert.equal(colsRow.parentId, '')
  const columnRows = rows.filter((r) => r.type === 'column')
  assert.equal(columnRows.length, 2)
  assert.ok(columnRows.every((c) => c.parentId === colsRow.blockId))
  const paraInLeft = rows.find((r) => r.type === 'paragraph' && r.textPlain === '左栏第一段')!
  assert.equal(paraInLeft.parentId, columnRows[0]!.blockId)

  const cellRows = rows.filter((r) => r.type === 'tableCell' || r.type === 'tableHeader')
  assert.equal(cellRows.length, 4)
  assert.ok(cellRows.every((c) => c.parentId !== ''))

  // Lossless round-trip back to nested EditorDoc
  assert.deepEqual(blockRowsToDoc(rows), doc)

  // Clean Markdown omits <!-- biu:... --> comments completely
  const cleanMd = serializeDocCleanMarkdown(doc)
  assert.doesNotMatch(cleanMd, /<!-- biu:/)
  assert.match(cleanMd, /::::columns \{ratios=/)
  assert.match(cleanMd, /左栏第一段/)

  // Compact indented block tree outline for Agents
  const outline = formatBlockTreeOutline(doc)
  assert.match(outline, /columns \(ratios=/)
  assert.match(outline, /  \[[a-z0-9]+\] column/)
  assert.match(outline, /    \[[a-z0-9]+\] paragraph: 左栏第一段/)
})

test('recursive tree mutations (insert/replace/move/delete/patch) work inside columns and table cells', () => {
  const cols = buildStructuredColumnsNode({ columns: ['', '右列原文'] })
  const doc0 = normalizeEditorDoc({
    type: 'doc',
    content: [cols, { type: 'paragraph', attrs: { blockId: 'toppara1' }, content: [{ type: 'text', text: '顶层段落' }] }],
  }).doc

  const colsId = String(doc0.content[0]!.attrs!.blockId)
  const leftColId = String(doc0.content[0]!.content![0]!.attrs!.blockId)
  const rightColId = String(doc0.content[0]!.content![1]!.attrs!.blockId)
  const rightParaId = String(doc0.content[0]!.content![1]!.content![0]!.attrs!.blockId)

  // Replace paragraph inside right column
  const r1 = replaceBlockInDoc(doc0, rightParaId, [{ type: 'paragraph', content: [{ type: 'text', text: '右列改后' }] }])
  assert.equal(findBlockLocation(r1.doc, rightParaId)?.node.content?.[0]?.text, '右列改后')

  // Move top-level paragraph into empty left column -> preserves exact blockId 'toppara1' and replaces empty placeholder
  const r2 = moveBlockInDoc(r1.doc, 'toppara1', { targetParentId: leftColId })
  const movedLoc = findBlockLocation(r2.doc, 'toppara1')
  assert.ok(movedLoc)
  assert.equal(movedLoc.parentId, leftColId)
  assert.equal(r2.doc.content.length, 1) // moved out of top-level

  // Insert sibling inside right column after rightParaId (parentId inferred automatically!)
  const r3 = insertBlockInDoc(r2.doc, [{ type: 'paragraph', content: [{ type: 'text', text: '右列第二段' }] }], {
    afterBlockId: rightParaId,
  })
  assert.equal(r3.parentId, rightColId)
  assert.equal(r3.rank, 1)

  // Patch columns ratios via patchBlockInDoc
  const r4 = patchBlockInDoc(r3.doc, colsId, { attrs: { ratios: [1, 3] } })
  assert.equal(r4.found, true)
  assert.deepEqual(r4.updatedNode?.attrs?.ratios, [0.5, 1.5])

  // Delete sole paragraph in left column -> keeps valid empty placeholder paragraph
  const r5 = deleteBlockInDoc(r4.doc, 'toppara1')
  const leftAfter = findBlockLocation(r5.doc, leftColId)!
  assert.equal(leftAfter.node.content?.length, 1)
  assert.equal(leftAfter.node.content?.[0]?.type, 'paragraph')

  // Guard: cannot nest columns inside columns
  assert.throws(() => {
    insertBlockInDoc(r5.doc, [buildStructuredColumnsNode({ columns: ['a', 'b'] })], { parentId: leftColId })
  }, /cannot nest columns inside columns/)
})

test('recursive 3-way mergeEditorDocs merges concurrent edits in different columns with zero conflicts', () => {
  const base = normalizeEditorDoc({
    type: 'doc',
    content: [buildStructuredColumnsNode({ columns: ['左列初稿', '右列初稿'] })],
  }).doc

  const leftParaId = String(base.content[0]!.content![0]!.content![0]!.attrs!.blockId)
  const rightParaId = String(base.content[0]!.content![1]!.content![0]!.attrs!.blockId)

  const local = replaceBlockInDoc(base, leftParaId, [{ type: 'paragraph', content: [{ type: 'text', text: '用户改左列' }] }]).doc
  const remote = replaceBlockInDoc(base, rightParaId, [{ type: 'paragraph', content: [{ type: 'text', text: 'Agent 改右列' }] }]).doc

  const merged = mergeEditorDocs(base, local, remote)
  assert.equal(merged.ok, true)
  if (merged.ok) {
    assert.equal(findBlockLocation(merged.doc, leftParaId)?.node.content?.[0]?.text, '用户改左列')
    assert.equal(findBlockLocation(merged.doc, rightParaId)?.node.content?.[0]?.text, 'Agent 改右列')
  }
})

test('parseMarkdownBlocks parses columns and GFM tables into real nested AST with recursive blockIds', () => {
  const md = [
    '::::columns {ratios=1,1} <!-- biu:cols1111 -->',
    ':::column',
    '左栏段落',
    ':::',
    '',
    ':::column',
    '右栏段落',
    ':::',
    '::::',
    '',
    '| 名称 | 值 |',
    '| :--- | ---: |',
    '| A | 100 |',
  ].join('\n')
  const { doc } = parseMarkdownBlocks(md)
  assert.equal(doc.content.length, 2)
  assert.equal(doc.content[0]?.type, 'columns')
  assert.equal(doc.content[0]?.attrs?.blockId, 'cols1111')
  assert.equal(doc.content[0]?.content?.length, 2)
  assert.ok(doc.content[0]?.content?.[0]?.attrs?.blockId)
  assert.ok(doc.content[0]?.content?.[0]?.content?.[0]?.attrs?.blockId)
  assert.equal(doc.content[1]?.type, 'table')
  assert.equal(doc.content[1]?.content?.length, 2)
  assert.equal(doc.content[1]?.content?.[0]?.content?.[0]?.type, 'tableHeader')
  assert.equal(doc.content[1]?.content?.[1]?.content?.[1]?.attrs?.align, 'right')
})

function collectAllBlockIds(nodes: readonly EditorNode[]): string[] {
  const ids: string[] = []
  const walk = (list: readonly EditorNode[]) => {
    for (const n of list) {
      const id = editorNodeBlockId(n)
      if (id) ids.push(id)
      if (Array.isArray(n.content)) walk(n.content)
    }
  }
  walk(nodes)
  return ids
}

test('Bug 1: applyEditorDocPatch handles duplicate insert IDs safely in both non-strict and strict modes', () => {
  const remote: EditorDoc = {
    type: 'doc',
    content: [
      { type: 'paragraph', attrs: { blockId: 'blk11111' }, content: [{ type: 'text', text: 'First' }] },
      { type: 'paragraph', attrs: { blockId: 'blk22222' }, content: [{ type: 'text', text: 'Old Draft' }] },
      { type: 'paragraph', attrs: { blockId: 'blk33333' }, content: [{ type: 'text', text: 'Third' }] },
    ],
  }
  const staleInsertPatch = {
    kind: 'editor-doc-patch-v1' as const,
    insert: [
      {
        after: 'blk11111',
        node: { type: 'paragraph', attrs: { blockId: 'blk22222' }, content: [{ type: 'text', text: 'Updated Draft' }] },
      },
    ],
  }

  // !strict (version matched / stale-base retry): replaces existing node in place instead of silently dropping edits
  const nonStrictRes = applyEditorDocPatch(remote, staleInsertPatch, { strictMerge: false })
  assert.equal(nonStrictRes.ok, true)
  if (nonStrictRes.ok) {
    assert.equal(nonStrictRes.doc.content.length, 3)
    assert.deepEqual(
      nonStrictRes.doc.content.map((n) => editorNodeBlockId(n)),
      ['blk11111', 'blk22222', 'blk33333'],
    )
    assert.equal(nonStrictRes.doc.content[1]?.content?.[0]?.text, 'Updated Draft')
    assert.ok(nonStrictRes.changedBlockIds.includes('blk22222'))
  }

  // strict: different content on same insert ID -> records both-modified conflict instead of silently dropping
  const strictConflict = applyEditorDocPatch(remote, staleInsertPatch, { strictMerge: true })
  assert.equal(strictConflict.ok, false)
  if (!strictConflict.ok) {
    assert.equal(strictConflict.conflicts.length, 1)
    assert.equal(strictConflict.conflicts[0]?.blockId, 'blk22222')
    assert.equal(strictConflict.conflicts[0]?.reason, 'both-modified')
    assert.equal(strictConflict.mergedPreview.content.length, 3)
    assert.equal(strictConflict.mergedPreview.content[1]?.content?.[0]?.text, 'Updated Draft')
  }

  // strict: identical content on same insert ID -> idempotent, zero conflict
  const sameInsertPatch = {
    kind: 'editor-doc-patch-v1' as const,
    insert: [{ after: 'blk11111', node: remote.content[1]! }],
  }
  const strictSame = applyEditorDocPatch(remote, sameInsertPatch, { strictMerge: true })
  assert.equal(strictSame.ok, true)
  if (strictSame.ok) {
    assert.equal(strictSame.doc.content.length, 3)
  }
})

test('Bug 3: EditorDocPatch attaches baseNodes ONLY for recursive containers and 3-way merges columns/tables without 409', () => {
  // Plain paragraph edit -> zero baseNodes overhead
  const plainBase: EditorDoc = {
    type: 'doc',
    content: [{ type: 'paragraph', attrs: { blockId: 'p1111111' }, content: [{ type: 'text', text: 'A' }] }],
  }
  const plainNext: EditorDoc = {
    type: 'doc',
    content: [{ type: 'paragraph', attrs: { blockId: 'p1111111' }, content: [{ type: 'text', text: 'B' }] }],
  }
  const plainPatch = computeEditorDocPatch(plainBase, plainNext)
  assert.equal(plainPatch.baseNodes, undefined)

  // Columns: user edits left column, agent edits right column -> strictMerge patch merges with ZERO conflict
  const base = normalizeEditorDoc({
    type: 'doc',
    content: [
      buildStructuredColumnsNode({ columns: ['左列原文', '右列原文'] }),
      buildStructuredTableNode({
        rows: [
          ['指标', '数值'],
          ['延迟', '20ms'],
        ],
      }),
    ],
  }).doc

  const colsId = editorNodeBlockId(base.content[0]!)
  const tblId = editorNodeBlockId(base.content[1]!)
  const leftParaId = editorNodeBlockId(base.content[0]!.content![0]!.content![0]!)
  const rightParaId = editorNodeBlockId(base.content[0]!.content![1]!.content![0]!)
  const cell00ParaId = editorNodeBlockId(base.content[1]!.content![0]!.content![0]!.content![0]!)
  const cell11ParaId = editorNodeBlockId(base.content[1]!.content![1]!.content![1]!.content![0]!)

  const userLocal1 = replaceBlockInDoc(base, leftParaId, [{ type: 'paragraph', content: [{ type: 'text', text: '用户改左列' }] }]).doc
  const userLocal = replaceBlockInDoc(userLocal1, cell00ParaId, [{ type: 'paragraph', content: [{ type: 'text', text: '核心指标' }] }]).doc
  const agentRemote1 = replaceBlockInDoc(base, rightParaId, [{ type: 'paragraph', content: [{ type: 'text', text: 'Agent改右列' }] }]).doc
  const agentRemote = replaceBlockInDoc(agentRemote1, cell11ParaId, [{ type: 'paragraph', content: [{ type: 'text', text: '12ms' }] }]).doc

  const patch = computeEditorDocPatch(base, userLocal)
  assert.ok(patch.baseNodes?.[colsId])
  assert.ok(patch.baseNodes?.[tblId])

  const merged = applyEditorDocPatch(agentRemote, patch, { strictMerge: true })
  assert.equal(merged.ok, true)
  if (merged.ok) {
    assert.equal(findBlockLocation(merged.doc, leftParaId)?.node.content?.[0]?.text, '用户改左列')
    assert.equal(findBlockLocation(merged.doc, rightParaId)?.node.content?.[0]?.text, 'Agent改右列')
    assert.equal(findBlockLocation(merged.doc, cell00ParaId)?.node.content?.[0]?.text, '核心指标')
    assert.equal(findBlockLocation(merged.doc, cell11ParaId)?.node.content?.[0]?.text, '12ms')
  }

  // Same inner paragraph conflict inside columns -> reports conflict on inner blockId, keeps non-conflicting sibling edit
  const conflictRemote = replaceBlockInDoc(agentRemote, leftParaId, [{ type: 'paragraph', content: [{ type: 'text', text: 'Agent也改左列' }] }]).doc
  const conflicted = applyEditorDocPatch(conflictRemote, patch, { strictMerge: true })
  assert.equal(conflicted.ok, false)
  if (!conflicted.ok) {
    assert.equal(conflicted.conflicts.length, 1)
    assert.equal(conflicted.conflicts[0]?.blockId, leftParaId)
    assert.equal(conflicted.conflicts[0]?.reason, 'both-modified')
    assert.equal(findBlockLocation(conflicted.mergedPreview, leftParaId)?.node.content?.[0]?.text, '用户改左列')
    assert.equal(findBlockLocation(conflicted.mergedPreview, rightParaId)?.node.content?.[0]?.text, 'Agent改右列')
  }
})

test('Bug 4: mergeEditorDocs deduplicates cross-container moves cleanly (move+edit and conflicting moves)', () => {
  const base = normalizeEditorDoc({
    type: 'doc',
    content: [
      buildStructuredColumnsNode({
        ratios: [1, 1, 1],
        columns: ['块A1\n\n块A2', '块B1', '块C1'],
      }),
    ],
  }).doc

  const cols = base.content[0]!
  const colAId = editorNodeBlockId(cols.content![0]!)
  const colBId = editorNodeBlockId(cols.content![1]!)
  const colCId = editorNodeBlockId(cols.content![2]!)
  const pA1Id = editorNodeBlockId(cols.content![0]!.content![0]!)

  // 1. Local moves pA1 from colA -> colB; Remote edits pA1 in colA -> merges cleanly, pA1 ONLY in colB with Remote's edit
  const localMovedB = moveBlockInDoc(base, pA1Id, { targetParentId: colBId, afterBlockId: '$end' }).doc
  const remoteEditedA1 = replaceBlockInDoc(base, pA1Id, [{ type: 'paragraph', content: [{ type: 'text', text: '块A1(远端更新)' }] }]).doc
  const res1 = mergeEditorDocs(base, localMovedB, remoteEditedA1)
  assert.equal(res1.ok, true)
  if (res1.ok) {
    const allIds = collectAllBlockIds(res1.doc.content)
    assert.equal(new Set(allIds).size, allIds.length)
    assert.equal(allIds.filter((id) => id === pA1Id).length, 1)
    const loc = findBlockLocation(res1.doc, pA1Id)
    assert.equal(loc?.parentId, colBId)
    assert.equal(loc?.node.content?.[0]?.text, '块A1(远端更新)')
    const colANode = findBlockLocation(res1.doc, colAId)!.node
    assert.equal(colANode.content?.some((n) => editorNodeBlockId(n) === pA1Id), false)
  }

  // 2. Symmetric: Remote moves pA1 from colA -> colC; Local edits pA1 in colA -> merges cleanly, pA1 ONLY in colC with Local's edit
  const remoteMovedC = moveBlockInDoc(base, pA1Id, { targetParentId: colCId, afterBlockId: '$end' }).doc
  const localEditedA1 = replaceBlockInDoc(base, pA1Id, [{ type: 'paragraph', content: [{ type: 'text', text: '块A1(本地更新)' }] }]).doc
  const res2 = mergeEditorDocs(base, localEditedA1, remoteMovedC)
  assert.equal(res2.ok, true)
  if (res2.ok) {
    const allIds = collectAllBlockIds(res2.doc.content)
    assert.equal(new Set(allIds).size, allIds.length)
    const loc = findBlockLocation(res2.doc, pA1Id)
    assert.equal(loc?.parentId, colCId)
    assert.equal(loc?.node.content?.[0]?.text, '块A1(本地更新)')
  }

  // 3. Local moves pA1 -> colB AND edits it; Remote edits pA1 in colA -> both-modified conflict, zero duplicate in mergedPreview
  const localMovedAndEdited = replaceBlockInDoc(localMovedB, pA1Id, [{ type: 'paragraph', content: [{ type: 'text', text: '块A1(本地改)' }] }]).doc
  const res3 = mergeEditorDocs(base, localMovedAndEdited, remoteEditedA1)
  assert.equal(res3.ok, false)
  if (!res3.ok) {
    assert.equal(res3.conflicts.length, 1)
    assert.equal(res3.conflicts[0]?.blockId, pA1Id)
    assert.equal(res3.conflicts[0]?.reason, 'both-modified')
    const allIds = collectAllBlockIds(res3.mergedPreview.content)
    assert.equal(new Set(allIds).size, allIds.length)
    const loc = findBlockLocation(res3.mergedPreview, pA1Id)
    assert.equal(loc?.parentId, colBId)
    assert.equal(loc?.node.content?.[0]?.text, '块A1(本地改)')
  }

  // 4. Both sides move pA1 to TWO DIFFERENT containers (colB vs colC) -> both-modified conflict, deduplicated preferring local (colB)
  const res4 = mergeEditorDocs(base, localMovedB, remoteMovedC)
  assert.equal(res4.ok, false)
  if (!res4.ok) {
    assert.equal(res4.conflicts.length, 1)
    assert.equal(res4.conflicts[0]?.blockId, pA1Id)
    assert.equal(res4.conflicts[0]?.reason, 'both-modified')
    const allIds = collectAllBlockIds(res4.mergedPreview.content)
    assert.equal(new Set(allIds).size, allIds.length)
    assert.equal(allIds.filter((id) => id === pA1Id).length, 1)
    assert.equal(findBlockLocation(res4.mergedPreview, pA1Id)?.parentId, colBId)
    const colCNode = findBlockLocation(res4.mergedPreview, colCId)!.node
    assert.equal(colCNode.content?.some((n) => editorNodeBlockId(n) === pA1Id), false)
  }

  // 5. Both sides move pA1 to the SAME container colB while Remote edited pA1 -> merges cleanly with single copy + Remote's edit
  const remoteMovedBAndEdited = replaceBlockInDoc(
    moveBlockInDoc(base, pA1Id, { targetParentId: colBId, afterBlockId: '$end' }).doc,
    pA1Id,
    [{ type: 'paragraph', content: [{ type: 'text', text: '同目标更新' }] }],
  ).doc
  const res5 = mergeEditorDocs(base, localMovedB, remoteMovedBAndEdited)
  assert.equal(res5.ok, true)
  if (res5.ok) {
    const allIds = collectAllBlockIds(res5.doc.content)
    assert.equal(new Set(allIds).size, allIds.length)
    const loc = findBlockLocation(res5.doc, pA1Id)
    assert.equal(loc?.parentId, colBId)
    assert.equal(loc?.node.content?.[0]?.text, '同目标更新')
  }
})

test('Bug 5A: parseInlineMarkdownToNodes parses marks, code, math, images, links, mentions, escapes, and hardBreaks', () => {
  // Bold, italic, strike, nested marks, inline code
  assert.deepEqual(parseInlineMarkdownToNodes('Hello **bold**, *italic*, ~~strike~~, and `**raw**`!'), [
    { type: 'text', text: 'Hello ' },
    { type: 'text', text: 'bold', marks: [{ type: 'bold' }] },
    { type: 'text', text: ', ' },
    { type: 'text', text: 'italic', marks: [{ type: 'italic' }] },
    { type: 'text', text: ', ' },
    { type: 'text', text: 'strike', marks: [{ type: 'strike' }] },
    { type: 'text', text: ', and ' },
    { type: 'text', text: '**raw**', marks: [{ type: 'code' }] },
    { type: 'text', text: '!' },
  ])

  // Double backticks & nested marks (***...*** and **bold `code`**)
  assert.deepEqual(parseInlineMarkdownToNodes('`` `tick` `` ***both*** **bold `code`**'), [
    { type: 'text', text: '`tick`', marks: [{ type: 'code' }] },
    { type: 'text', text: ' ' },
    { type: 'text', text: 'both', marks: [{ type: 'italic' }, { type: 'bold' }] },
    { type: 'text', text: ' ' },
    { type: 'text', text: 'bold ', marks: [{ type: 'bold' }] },
    { type: 'text', text: 'code', marks: [{ type: 'code' }, { type: 'bold' }] },
  ])

  // Underscore intraword protection vs valid emphasis
  assert.deepEqual(parseInlineMarkdownToNodes('foo_bar_baz and __strong__ and _em_'), [
    { type: 'text', text: 'foo_bar_baz and ' },
    { type: 'text', text: 'strong', marks: [{ type: 'bold' }] },
    { type: 'text', text: ' and ' },
    { type: 'text', text: 'em', marks: [{ type: 'italic' }] },
  ])

  // Inline math vs currency ($100)
  assert.deepEqual(parseInlineMarkdownToNodes('Formula $E = mc^2$ costs $100 to $200 or $ 50 $.'), [
    { type: 'text', text: 'Formula ' },
    { type: 'inlineMath', attrs: { latex: 'E = mc^2' } },
    { type: 'text', text: ' costs $100 to $200 or $ 50 $.' },
  ])

  // Inline image, link with recursive marks, and mention round-trip
  assert.deepEqual(
    parseInlineMarkdownToNodes('![pic](/api/db/file/a.png) [**docs** `v2`](https://biu.dev) [Plan](page/p1)'),
    [
      { type: 'image', attrs: { src: '/api/db/file/a.png', alt: 'pic' } },
      { type: 'text', text: ' ' },
      { type: 'text', text: 'docs', marks: [{ type: 'bold' }, { type: 'link', attrs: { href: 'https://biu.dev' } }] },
      { type: 'text', text: ' ', marks: [{ type: 'link', attrs: { href: 'https://biu.dev' } }] },
      { type: 'text', text: 'v2', marks: [{ type: 'code' }, { type: 'link', attrs: { href: 'https://biu.dev' } }] },
      { type: 'text', text: ' ' },
      { type: 'mention', attrs: { id: 'page/p1', label: 'Plan' } },
    ],
  )

  // Backslash escapes and hard breaks
  assert.deepEqual(parseInlineMarkdownToNodes('a \\*b\\* \\`c\\` \\[d\\]\nnext  \nend'), [
    { type: 'text', text: 'a *b* `c` [d]' },
    { type: 'hardBreak' },
    { type: 'text', text: 'next' },
    { type: 'hardBreak' },
    { type: 'text', text: 'end' },
  ])

  // Round-trip through serializeDocCleanMarkdown -> parseMarkdownBlocks
  const origDoc: EditorDoc = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        attrs: { blockId: 'rt111111' },
        content: [
          { type: 'text', text: 'See ' },
          { type: 'text', text: 'bold', marks: [{ type: 'bold' }] },
          { type: 'text', text: ' ' },
          { type: 'inlineMath', attrs: { latex: 'x^2' } },
          { type: 'text', text: ' ' },
          { type: 'mention', attrs: { id: 'page/p42', label: 'Spec' } },
          { type: 'hardBreak' },
          { type: 'text', text: 'link', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] },
        ],
      },
    ],
  }
  const md = serializeDocCleanMarkdown(origDoc)
  const reparsed = parseMarkdownBlocks(md).doc
  assert.deepEqual(reparsed.content[0]?.content, origDoc.content[0]?.content)
})

test('Bug 6: code fences containing ::: inside columns, table cells, and slides never close containers prematurely', () => {
  const md = [
    '::::columns {ratios=1,1} <!-- biu:cols6666 -->',
    ':::column',
    '左栏说明',
    '',
    '```markdown',
    ':::editorBlock {kind=sandbox}',
    '<div>demo</div>',
    ':::',
    '```',
    '',
    '左栏尾部',
    ':::',
    '',
    ':::column',
    '~~~md',
    ':::column',
    ':::',
    '~~~',
    '',
    '右栏尾部',
    ':::',
    '::::',
    '',
    ':::::table <!-- biu:tabl6666 -->',
    '::::row',
    ':::td',
    '```md',
    ':::',
    '```',
    '',
    '单元格尾部',
    ':::',
    ':::td',
    '::::code {lang=md}',
    ':::',
    '::::',
    ':::',
    '::::',
    ':::::',
    '',
    '::::slide {layout=default} <!-- biu:slid6666 -->',
    '```markdown',
    ':::',
    '::::',
    '```',
    '',
    '幻灯片尾部',
    '::::',
  ].join('\n')

  const { doc } = parseMarkdownBlocks(md)
  assert.equal(doc.content.length, 3)

  // Columns
  const cols = doc.content[0]!
  assert.equal(cols.type, 'columns')
  assert.equal(cols.attrs?.blockId, 'cols6666')
  assert.equal(cols.content?.length, 2)
  const leftKids = cols.content![0]!.content!
  assert.deepEqual(leftKids.map((n) => n.type), ['paragraph', 'codeBlock', 'paragraph'])
  assert.ok(leftKids[1]!.content?.[0]?.text?.includes(':::'))
  assert.equal(leftKids[2]!.content?.[0]?.text, '左栏尾部')
  const rightKids = cols.content![1]!.content!
  assert.deepEqual(rightKids.map((n) => n.type), ['codeBlock', 'paragraph'])
  assert.ok(rightKids[0]!.content?.[0]?.text?.includes(':::column'))
  assert.equal(rightKids[1]!.content?.[0]?.text, '右栏尾部')

  // Table
  const tbl = doc.content[1]!
  assert.equal(tbl.type, 'table')
  assert.equal(tbl.attrs?.blockId, 'tabl6666')
  const rowCells = tbl.content![0]!.content!
  assert.equal(rowCells.length, 2)
  assert.deepEqual(rowCells[0]!.content!.map((n) => n.type), ['codeBlock', 'paragraph'])
  assert.equal(rowCells[0]!.content![0]!.content?.[0]?.text, ':::')
  assert.equal(rowCells[0]!.content![1]!.content?.[0]?.text, '单元格尾部')
  assert.deepEqual(rowCells[1]!.content!.map((n) => n.type), ['codeBlock'])
  assert.equal(rowCells[1]!.content![0]!.content?.[0]?.text, ':::')

  // Slide
  const slide = doc.content[2]!
  assert.equal(slide.type, 'slide')
  assert.equal(slide.attrs?.blockId, 'slid6666')
  assert.deepEqual(slide.content!.map((n) => n.type), ['slideCell'])
  const slideCellKids = slide.content![0]!.content!
  assert.deepEqual(slideCellKids.map((n) => n.type), ['codeBlock', 'paragraph'])
  assert.equal(slideCellKids[0]!.content?.[0]?.text, ':::\n::::')
  assert.equal(slideCellKids[1]!.content?.[0]?.text, '幻灯片尾部')

  // Every parsed container document passes strict ProseMirror schema validation
  const pmDoc = editorSchema.nodeFromJSON(doc)
  pmDoc.check()
})

test('parseMarkdownBlocks slide cells and taskList/taskItem pass editorSchema.nodeFromJSON(doc).check()', () => {
  const md = [
    '# 任务与幻灯片',
    '',
    '- [ ] 待办事项 A',
    '- [x] 已完成事项 **B**',
    '',
    ':::slide {layout=split bg=teal title="双栏幻灯片"}',
    ':::cell',
    '左栏内容',
    ':::',
    '',
    ':::cell',
    '- [x] 幻灯片内任务',
    ':::',
    ':::',
  ].join('\n')

  const { doc } = parseMarkdownBlocks(md)
  const pmDoc = editorSchema.nodeFromJSON(doc)
  pmDoc.check()

  const taskList = doc.content[1]!
  assert.equal(taskList.type, 'taskList')
  assert.equal(taskList.content?.length, 2)
  assert.equal(taskList.content![0]!.type, 'taskItem')
  assert.equal(taskList.content![0]!.attrs?.checked, false)
  assert.equal(taskList.content![1]!.type, 'taskItem')
  assert.equal(taskList.content![1]!.attrs?.checked, true)

  const slide = doc.content[2]!
  assert.equal(slide.type, 'slide')
  assert.equal(slide.attrs?.title, '双栏幻灯片')
  assert.equal(slide.content?.length, 2)
  assert.equal(slide.content![0]!.type, 'slideCell')
  assert.equal(slide.content![1]!.type, 'slideCell')
  assert.equal(slide.content![1]!.content?.[0]?.type, 'taskList')
})

test('normalizeEditorDoc repairs legacy flat orderedList/bulletList/blockquote/table containers losslessly and prevents double-prefix serialization', () => {
  const legacyDoc: EditorDoc = {
    type: 'doc',
    content: [
      {
        type: 'heading',
        attrs: { blockId: '8e236ad5', level: 2 },
        content: [{ type: 'text', text: '根因与功能说明' }],
      },
      {
        type: 'orderedList',
        attrs: { blockId: '6d8172ec', start: 1, type: null },
        content: [
          {
            type: 'text',
            text: [
              '1. **悬浮导航栏固定在左侧**：在容器宽度 `<= 1000px` 时隐藏。',
              '2. **收藏星标显示黄色**：覆盖 `fsdb.css` 样式。',
              '3. **避免中止共享请求**：隔离 `AbortSignal`。',
            ].join('\n'),
          },
        ],
      },
      {
        type: 'heading',
        attrs: { blockId: 'f3372d23', level: 2 },
        content: [{ type: 'text', text: '修复与改动说明' }],
      },
      {
        type: 'bulletList',
        attrs: { blockId: '5c36520e', rawMarkdown: '- `workbench-home.css`：样式\n- `db-client.ts`：请求隔离' },
        content: [
          {
            type: 'text',
            text: '- `workbench-home.css`：样式\n- `db-client.ts`：请求隔离',
          },
        ],
      },
      {
        type: 'blockquote',
        attrs: { blockId: 'bq111111', rawMarkdown: '> **提示**：引用内容' },
        content: [{ type: 'text', text: '> **提示**：引用内容' }],
      },
      {
        type: 'table',
        attrs: { blockId: 'tb111111', rawMarkdown: '| 字段 | 值 |\n| --- | --- |\n| `id` | **ok** |' },
        content: [{ type: 'text', text: '| 字段 | 值 |\n| --- | --- |\n| `id` | **ok** |' }],
      },
    ],
  }

  // Fallback serialization on raw legacy doc must NOT emit double "1. 1." or "- -" prefixes
  const fallbackMd = serializeDocFallbackMarkdown(legacyDoc)
  assert.ok(!fallbackMd.includes('1. 1.'))
  assert.ok(!fallbackMd.includes('- - '))
  assert.ok(fallbackMd.includes('1. **悬浮导航栏固定在左侧**'))
  assert.ok(fallbackMd.includes('- `workbench-home.css`'))

  const { doc, changed } = normalizeEditorDoc(legacyDoc)
  assert.equal(changed, true)

  // Must pass strict ProseMirror schema check
  editorSchema.nodeFromJSON(doc).check()

  // Ordered list repaired into 3 listItem > paragraph nodes with parsed bold & code marks, keeping original blockId
  const ol = doc.content[1]!
  assert.equal(ol.type, 'orderedList')
  assert.equal(ol.attrs?.blockId, '6d8172ec')
  assert.equal(ol.content?.length, 3)
  assert.deepEqual(
    ol.content?.map((li) => li.type),
    ['listItem', 'listItem', 'listItem'],
  )
  const firstPara = ol.content![0]!.content![0]!
  assert.equal(firstPara.type, 'paragraph')
  assert.ok(firstPara.content?.some((n) => n.text === '悬浮导航栏固定在左侧' && n.marks?.[0]?.type === 'bold'))
  assert.ok(firstPara.content?.some((n) => n.text === '<= 1000px' && n.marks?.[0]?.type === 'code'))

  // Bullet list repaired into 2 listItem > paragraph nodes, rawMarkdown stripped
  const ul = doc.content[3]!
  assert.equal(ul.type, 'bulletList')
  assert.equal(ul.attrs?.blockId, '5c36520e')
  assert.equal('rawMarkdown' in (ul.attrs ?? {}), false)
  assert.equal(ul.content?.length, 2)
  assert.ok(ul.content![0]!.content![0]!.content?.some((n) => n.text === 'workbench-home.css' && n.marks?.[0]?.type === 'code'))

  // Blockquote repaired into paragraph child with bold mark
  const bq = doc.content[4]!
  assert.equal(bq.type, 'blockquote')
  assert.equal(bq.attrs?.blockId, 'bq111111')
  assert.equal('rawMarkdown' in (bq.attrs ?? {}), false)
  assert.equal(bq.content?.[0]?.type, 'paragraph')
  assert.ok(bq.content?.[0]?.content?.some((n) => n.text === '提示' && n.marks?.[0]?.type === 'bold'))

  // Table repaired into tableRow > tableHeader/tableCell > paragraph
  const tbl = doc.content[5]!
  assert.equal(tbl.type, 'table')
  assert.equal(tbl.attrs?.blockId, 'tb111111')
  assert.equal('rawMarkdown' in (tbl.attrs ?? {}), false)
  assert.equal(tbl.content?.length, 2)
  assert.equal(tbl.content?.[0]?.type, 'tableRow')
  assert.equal(tbl.content?.[0]?.content?.[0]?.type, 'tableHeader')

  // Strictly idempotent on second normalization
  const second = normalizeEditorDoc(doc)
  assert.equal(second.changed, false)
  assert.deepEqual(second.doc, doc)
})

test('parseMarkdownBlocks extracts trailing blockId stamp from last line of multi-line list and blockquote', () => {
  const md = [
    '1. 第一项',
    '2. 第二项 <!-- biu:6d8172ec -->',
    '',
    '- 项 A',
    '- 项 B <!-- biu:5c36520e -->',
  ].join('\n')
  const { doc } = parseMarkdownBlocks(md)
  assert.equal(doc.content[0]?.type, 'orderedList')
  assert.equal(doc.content[0]?.attrs?.blockId, '6d8172ec')
  assert.equal(doc.content[0]?.content?.[1]?.content?.[0]?.content?.[0]?.text, '第二项')
  assert.equal(doc.content[1]?.type, 'bulletList')
  assert.equal(doc.content[1]?.attrs?.blockId, '5c36520e')
  assert.equal(doc.content[1]?.content?.[1]?.content?.[0]?.content?.[0]?.text, '项 B')
})
