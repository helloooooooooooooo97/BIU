import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  blockRowsToDoc,
  collectBlockDataAssetNames,
  docToBlockRows,
  extractDocAssets,
  extractDocEditorBlocks,
  fenceMarkerForBody,
  formatEditorBlockFence,
  mergeEditorDocs,
  normalizeEditorDoc,
  parseEditorBlockData,
  parseEditorBlockMeta,
  parseFenceAttrs,
  parseFenceOpenLine,
  parseMarkdownBlocks,
  patchEditorBlockInDoc,
  sanitizeTextblockChildren,
  scanEditorBlockFences,
  takeEditorBlockFence,
  type EditorDoc,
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
