import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openAndMigrateBiu } from './biu-migrate.ts'
import {
  EditorContentConflictError,
  deleteEditorContent,
  listContentMentionsForTarget,
  listEditorBlocks,
  mutateEditorBlock,
  patchEditorBlock,
  readEditorContent,
  readEditorContentRecord,
  readEditorDocRecord,
  rebuildContentRefs,
  replaceContentRefs,
  writeEditorContent,
} from './editor-content.ts'
import { liveAssetNames } from './gc-assets.ts'
import type { EditorDoc } from '@biu/type-file-system/editor-doc'
import { assetNamesFromHtml, assetNamesFromMarkdown } from '../../../type-file-system/src/asset-ref.ts'

test('writeEditorContent rewrites content refs without dropping banner refs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'refs-g9-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  db.prepare(
    `INSERT INTO record_banners (collection, record_id, kind, html) VALUES (?, ?, ?, ?)`,
  ).run('/pages', 'p1', 'html', '<img src="/api/db/file/cover.png">')
  writeEditorContent(db, '/pages', 'p1', '![a](/api/db/file/keep.png)\n')
  writeEditorContent(db, '/pages', 'p1', '![b](/api/db/file/next.png)\n')
  const rows = db
    .prepare('SELECT name, source FROM content_refs WHERE collection = ? AND record_id = ?')
    .all('/pages', 'p1') as Array<{ name: string; source: string }>
  assert.deepEqual(
    rows.map((row) => `${row.source}:${row.name}`).sort(),
    ['banner:cover.png', 'content:next.png'],
  )
  db.close()
})

test('writeEditorContent versions changed bodies and rejects stale writers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'editor-version-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  const first = writeEditorContent(db, '/pages', 'p1', 'one')
  assert.equal(first.version, 1)
  const second = writeEditorContent(db, '/pages', 'p1', 'two', { expectedVersion: first.version })
  assert.equal(second.version, 2)
  assert.throws(
    () => writeEditorContent(db, '/pages', 'p1', 'stale', { expectedVersion: first.version }),
    EditorContentConflictError,
  )
  assert.deepEqual(readEditorContentRecord(db, '/pages', 'p1'), { body: 'two', version: 2 })
  const same = writeEditorContent(db, '/pages', 'p1', 'two', { expectedVersion: second.version })
  assert.equal(same.version, 2)
  db.close()
})

test('replaceContentRefs after writeEditorContent keeps both sources', () => {
  const dir = mkdtempSync(join(tmpdir(), 'refs-g9b-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  writeEditorContent(db, '/pages', 'p1', '![a](/api/db/file/editor.png)\n')
  const body = readEditorContent(db, '/pages', 'p1')
  replaceContentRefs(
    db,
    '/pages',
    'p1',
    assetNamesFromMarkdown(body),
    assetNamesFromHtml('<img src="/api/db/file/cover.png">'),
  )
  const rows = db
    .prepare('SELECT name, source FROM content_refs WHERE collection = ? AND record_id = ?')
    .all('/pages', 'p1') as Array<{ name: string; source: string }>
  assert.deepEqual(
    rows.map((row) => `${row.source}:${row.name}`).sort(),
    ['banner:cover.png', 'content:editor.png'],
  )
  db.close()
})

test('rebuildContentRefs keeps markdown links and drops loose ghosts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'refs-n2-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  writeEditorContent(
    db,
    '/pages',
    'p000',
    'see .biu/assets/page 和 assets/画板-edd9.json 提及。\n![ok](/api/db/file/keep.png)\n[board](/api/db/file/画板-edd9.json)\n',
  )
  db.prepare(
    `INSERT OR IGNORE INTO content_refs (collection, record_id, name, source) VALUES (?, ?, ?, ?)`,
  ).run('/plugins', 'page-excalidraw', 'page', 'content')
  db.prepare(
    `INSERT OR IGNORE INTO content_refs (collection, record_id, name, source) VALUES (?, ?, ?, ?)`,
  ).run('/plugins', 'page-excalidraw', '画板-', 'content')
  const hashed = `${'cd'.repeat(32)}.md`
  db.prepare(
    `INSERT INTO tag_record_values (collection, record_id, tag_json) VALUES (?, ?, ?)`,
  ).run(
    '/pages',
    'p000',
    JSON.stringify({
      tags: ['tag-13'],
      values: { 'tag-13': { file: [{ name: '规划.md', href: `/api/db/file/${hashed}` }] } },
    }),
  )
  rebuildContentRefs(db)
  const rows = db.prepare('SELECT collection, record_id, name FROM content_refs').all() as Array<{
    collection: string
    record_id: string
    name: string
  }>
  assert.deepEqual(
    rows.map((row) => `${row.collection} ${row.record_id} ${row.name}`).sort(),
    [`/pages p000 ${hashed}`, '/pages p000 keep.png', '/pages p000 画板-edd9.json'],
  )
  db.close()
})

test('Route A: structured doc_json + editor_blocks persist losslessly, sync block_refs transactionally, and delete cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'editor-ast-v2-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  const doc: EditorDoc = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 1, blockId: 'h1111111' }, content: [{ type: 'text', text: 'Roadmap' }] },
      {
        type: 'editorBlock',
        attrs: {
          id: 'blk22222',
          blockId: 'blk22222',
          kind: 'custom-chart',
          plugin: 'community-chart',
          data: { file: 'assets/chart-data.json', title: 'Q4', width: '90%', height: '380px' },
        },
      },
      { type: 'paragraph', attrs: { blockId: 'p3333333' }, content: [{ type: 'text', text: 'Done' }] },
    ],
  }
  const written = writeEditorContent(db, '/pages', 'p1', '# Roadmap\n\nDone', { doc })
  assert.equal(written.version, 1)
  assert.equal(written.format, 'doc-v1')

  const loaded = readEditorDocRecord(db, '/pages', 'p1')
  assert.equal(loaded.format, 'doc-v1')
  assert.deepEqual(loaded.doc, doc)

  const blocks = listEditorBlocks(db, '/pages', 'p1')
  assert.equal(blocks.length, 3)
  assert.equal(blocks[1]?.kind, 'custom-chart')
  assert.equal(blocks[1]?.plugin, 'community-chart')

  // 3rd-party plugin block asset is IMMEDIATELY in block_refs & liveAssetNames (zero async GC race!)
  const live = liveAssetNames(db)
  assert.equal(live.has('chart-data.json'), true)

  // Atomic block patch preserves all surrounding attributes
  patchEditorBlock(db, '/pages', 'p1', 'blk22222', { data: { title: 'Q4 Updated' } })
  const afterPatch = readEditorDocRecord(db, '/pages', 'p1')
  const patchedData = afterPatch.doc?.content[1]?.attrs?.data as Record<string, unknown>
  assert.equal(patchedData.title, 'Q4 Updated')
  assert.equal(patchedData.width, '90%')
  assert.equal(patchedData.height, '380px')
  assert.equal(patchedData.file, 'assets/chart-data.json')

  // Atomic block insert/replace/delete
  const ins = mutateEditorBlock(db, '/pages', 'p1', {
    op: 'insert_block',
    afterBlockId: 'h1111111',
    markdown: 'Inserted intro',
  })
  assert.equal(listEditorBlocks(db, '/pages', 'p1').length, 4)
  mutateEditorBlock(db, '/pages', 'p1', { op: 'delete_block', blockId: ins.blockId })
  assert.equal(listEditorBlocks(db, '/pages', 'p1').length, 3)

  // Deleting record cascades across editor_content, editor_blocks, content_refs, block_refs
  deleteEditorContent(db, '/pages', 'p1')
  assert.equal(readEditorContentRecord(db, '/pages', 'p1').version, 0)
  assert.equal(listEditorBlocks(db, '/pages', 'p1').length, 0)
  assert.equal(liveAssetNames(db).has('chart-data.json'), false)
  db.close()
})

test('Route A: writeEditorContent auto-merges non-overlapping concurrent edits and exposes rich 409 conflicts on same-block collision', () => {
  const dir = mkdtempSync(join(tmpdir(), 'editor-merge-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  const base: EditorDoc = {
    type: 'doc',
    content: [
      { type: 'paragraph', attrs: { blockId: 'a1111111' }, content: [{ type: 'text', text: 'Block A' }] },
      { type: 'paragraph', attrs: { blockId: 'b2222222' }, content: [{ type: 'text', text: 'Block B' }] },
    ],
  }
  const v1 = writeEditorContent(db, '/pages', 'p1', 'Block A\n\nBlock B', { doc: base })
  // Agent updates Block B -> v2
  const agentDoc: EditorDoc = {
    type: 'doc',
    content: [
      base.content[0]!,
      { type: 'paragraph', attrs: { blockId: 'b2222222' }, content: [{ type: 'text', text: 'Block B (Agent)' }] },
    ],
  }
  const v2 = writeEditorContent(db, '/pages', 'p1', 'Block A\n\nBlock B (Agent)', { doc: agentDoc, expectedVersion: v1.version })
  assert.equal(v2.version, 2)

  // User concurrently edited Block A based on v1 -> auto-merges cleanly to v3!
  const userDoc: EditorDoc = {
    type: 'doc',
    content: [
      { type: 'paragraph', attrs: { blockId: 'a1111111' }, content: [{ type: 'text', text: 'Block A (User)' }] },
      base.content[1]!,
    ],
  }
  const v3 = writeEditorContent(db, '/pages', 'p1', 'Block A (User)\n\nBlock B', {
    doc: userDoc,
    baseDoc: base,
    expectedVersion: v1.version,
  })
  assert.equal(v3.version, 3)
  assert.equal(v3.merged, true)
  assert.equal(v3.doc?.content[0]?.content?.[0]?.text, 'Block A (User)')
  assert.equal(v3.doc?.content[1]?.content?.[0]?.text, 'Block B (Agent)')

  // Same-block conflict -> throws EditorContentConflictError with conflict details & mergedPreview
  const conflictingLocal: EditorDoc = {
    type: 'doc',
    content: [
      base.content[0]!,
      { type: 'paragraph', attrs: { blockId: 'b2222222' }, content: [{ type: 'text', text: 'Block B (User Conflict)' }] },
    ],
  }
  let caught: EditorContentConflictError | null = null
  try {
    writeEditorContent(db, '/pages', 'p1', 'Block A\n\nBlock B (User Conflict)', {
      doc: conflictingLocal,
      baseDoc: base,
      expectedVersion: v1.version,
    })
  } catch (err) {
    caught = err as EditorContentConflictError
  }
  assert.ok(caught instanceof EditorContentConflictError)
  assert.equal(caught?.detail?.conflicts?.length, 1)
  assert.equal(caught?.detail?.conflicts?.[0]?.blockId, 'b2222222')
  assert.equal(caught?.detail?.serverDoc?.content[1]?.content?.[0]?.text, 'Block B (Agent)')
  db.close()
})

test('Route A: liveAssetNames protects assets referenced in page_revisions history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'editor-rev-gc-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  db.prepare(
    `INSERT INTO page_revisions (record_id, version, op, body, doc_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'p1',
    1,
    'content',
    '![old](/api/db/file/rev-only-img.png)',
    JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'editorBlock',
          attrs: { id: 'old11111', blockId: 'old11111', kind: 'excalidraw', plugin: 'page-excalidraw', data: { file: 'assets/rev-board.json' } },
        },
      ],
    }),
    Date.now(),
    Date.now(),
  )
  const live = liveAssetNames(db)
  assert.equal(live.has('rev-only-img.png'), true)
  assert.equal(live.has('rev-board.json'), true)
  db.close()
})

test('writeEditorContent and deleteEditorContent maintain content_mentions for both AST and Markdown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'editor-mentions-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  const doc = {
    type: 'doc' as const,
    content: [
      {
        type: 'paragraph',
        attrs: { blockId: 'aabbcc11' },
        content: [
          { type: 'text', text: '本周复盘涉及 ' },
          { type: 'mention', attrs: { id: 'tag/fish', label: '鱼获' } },
          { type: 'text', text: ' 和 ' },
          { type: 'mention', attrs: { id: 'page/p-target', label: '目标页' } },
        ],
      },
      {
        type: 'codeBlock',
        attrs: { blockId: 'blk-code' },
        content: [{ type: 'text', text: '[@ id="page/ignored"]' }],
      },
    ],
  }
  writeEditorContent(db, '/pages', 'p-src', '本周复盘涉及 [@ id="tag/fish"] 和 [@ id="page/p-target"]', { doc })

  const tagMentions = listContentMentionsForTarget(db, 'tag', 'fish')
  assert.equal(tagMentions.length, 1)
  assert.equal(tagMentions[0]?.sourceCollection, '/pages')
  assert.equal(tagMentions[0]?.sourceId, 'p-src')
  assert.equal(tagMentions[0]?.blockId, 'aabbcc11')
  assert.match(tagMentions[0]?.snippet ?? '', /\[@ id="tag\/fish"\]/)

  const pageMentions = listContentMentionsForTarget(db, 'page', 'p-target')
  assert.equal(pageMentions.length, 1)
  assert.equal(listContentMentionsForTarget(db, 'page', 'ignored').length, 0)

  // Soft-deleting source hides it from backlinks
  db.prepare(`INSERT OR REPLACE INTO record_meta (collection, record_id, deleted_at) VALUES (?, ?, ?)`).run(
    '/pages',
    'p-src',
    Date.now(),
  )
  assert.equal(listContentMentionsForTarget(db, 'tag', 'fish').length, 0)
  db.prepare(`UPDATE record_meta SET deleted_at = 0 WHERE collection = ? AND record_id = ?`).run('/pages', 'p-src')
  assert.equal(listContentMentionsForTarget(db, 'tag', 'fish').length, 1)

  // Updating content replaces mentions
  writeEditorContent(db, '/pages', 'p-src', '不再提及标签，只提 [@ id="page/p-target"]')
  assert.equal(listContentMentionsForTarget(db, 'tag', 'fish').length, 0)
  assert.equal(listContentMentionsForTarget(db, 'page', 'p-target').length, 1)

  // Deleting editor content purges mentions
  deleteEditorContent(db, '/pages', 'p-src')
  assert.equal(listContentMentionsForTarget(db, 'page', 'p-target').length, 0)
  db.close()
})
