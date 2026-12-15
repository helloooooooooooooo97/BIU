import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import {
  EditorContentConflictError,
  deleteEditorContentAsync,
  listContentMentionsForTargetAsync,
  listEditorBlocksAsync,
  mutateEditorBlockAsync,
  patchEditorBlockAsync,
  readEditorContentAsync,
  readEditorContentRecordAsync,
  readEditorDocRecordAsync,
  replaceContentRefsAsync,
  writeEditorContentAsync,
} from './editor-content.ts'
import { liveAssetNamesAsync } from './gc-assets.ts'
import {
  buildStructuredColumnsNode,
  computeEditorDocPatch,
  editorNodeBlockId,
  findBlockLocation,
  moveBlockInDoc,
  normalizeEditorDoc,
  replaceBlockInDoc,
  type EditorDoc,
} from '@biu/type-file-system/editor-doc'
import { assetNamesFromHtml, assetNamesFromMarkdown } from '../../../type-file-system/src/asset-ref.ts'

function openTestDriver(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const dbPath = join(dir, 'biu.sqlite')
  const db = openAndMigrateBiu(dbPath)
  const driver = new SqliteAsyncDriver({ db, path: dbPath, ownsDb: true, migrate: false })
  return {
    dir,
    driver,
    async cleanup() {
      await driver.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('writeEditorContentAsync rewrites content refs without dropping banner refs', async () => {
  const env = openTestDriver('refs-g9-')
  try {
    await env.driver.execute(
      `INSERT INTO record_banners (collection, record_id, kind, html) VALUES (?, ?, ?, ?)`,
      ['/pages', 'p1', 'html', '<img src="/api/db/file/cover.png">'],
    )
    await writeEditorContentAsync(env.driver, '/pages', 'p1', '![a](/api/db/file/keep.png)\n')
    await writeEditorContentAsync(env.driver, '/pages', 'p1', '![b](/api/db/file/next.png)\n')
    const rows = await env.driver.query<{ name: string; source: string }>(
      'SELECT name, source FROM content_refs WHERE collection = ? AND record_id = ?',
      ['/pages', 'p1'],
    )
    assert.deepEqual(
      rows.map((row) => `${row.source}:${row.name}`).sort(),
      ['banner:cover.png', 'content:next.png'],
    )
  } finally {
    await env.cleanup()
  }
})

test('writeEditorContentAsync versions changed bodies and rejects stale writers', async () => {
  const env = openTestDriver('editor-version-')
  try {
    const first = await writeEditorContentAsync(env.driver, '/pages', 'p1', 'one')
    assert.equal(first.version, 1)
    const second = await writeEditorContentAsync(env.driver, '/pages', 'p1', 'two', { expectedVersion: first.version })
    assert.equal(second.version, 2)
    await assert.rejects(
      async () => writeEditorContentAsync(env.driver, '/pages', 'p1', 'stale', { expectedVersion: first.version }),
      EditorContentConflictError,
    )
    assert.deepEqual(await readEditorContentRecordAsync(env.driver, '/pages', 'p1'), { body: 'two', version: 2 })
    const same = await writeEditorContentAsync(env.driver, '/pages', 'p1', 'two', { expectedVersion: second.version })
    assert.equal(same.version, 2)
  } finally {
    await env.cleanup()
  }
})

test('replaceContentRefsAsync after writeEditorContentAsync keeps both sources', async () => {
  const env = openTestDriver('refs-g9b-')
  try {
    await writeEditorContentAsync(env.driver, '/pages', 'p1', '![a](/api/db/file/editor.png)\n')
    const body = await readEditorContentAsync(env.driver, '/pages', 'p1')
    await replaceContentRefsAsync(
      env.driver,
      '/pages',
      'p1',
      assetNamesFromMarkdown(body),
      assetNamesFromHtml('<img src="/api/db/file/cover.png">'),
    )
    const rows = await env.driver.query<{ name: string; source: string }>(
      'SELECT name, source FROM content_refs WHERE collection = ? AND record_id = ?',
      ['/pages', 'p1'],
    )
    assert.deepEqual(
      rows.map((row) => `${row.source}:${row.name}`).sort(),
      ['banner:cover.png', 'content:editor.png'],
    )
  } finally {
    await env.cleanup()
  }
})

test('writeEditorContentAsync extracts markdown links into content_refs and ignores loose path ghosts', async () => {
  const env = openTestDriver('refs-n2-')
  try {
    await writeEditorContentAsync(
      env.driver,
      '/pages',
      'p000',
      'see .biu/assets/page 和 assets/画板-edd9.json 提及。\n![ok](/api/db/file/keep.png)\n[board](/api/db/file/画板-edd9.json)\n',
    )
    const rows = await env.driver.query<{ collection: string; record_id: string; name: string }>(
      'SELECT collection, record_id, name FROM content_refs',
    )
    assert.deepEqual(
      rows.map((row) => `${row.collection} ${row.record_id} ${row.name}`).sort(),
      ['/pages p000 keep.png', '/pages p000 画板-edd9.json'],
    )
  } finally {
    await env.cleanup()
  }
})

test('Route A: structured doc_json + editor_blocks persist losslessly, sync block_refs transactionally, and delete cleanly', async () => {
  const env = openTestDriver('editor-ast-v2-')
  try {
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
    const written = await writeEditorContentAsync(env.driver, '/pages', 'p1', '# Roadmap\n\nDone', { doc })
    assert.equal(written.version, 1)
    assert.equal(written.format, 'doc-v1')

    const loaded = await readEditorDocRecordAsync(env.driver, '/pages', 'p1')
    assert.equal(loaded.format, 'doc-v1')
    assert.deepEqual(loaded.doc, doc)

    const blocks = await listEditorBlocksAsync(env.driver, '/pages', 'p1')
    assert.equal(blocks.length, 3)
    assert.equal(blocks[1]?.kind, 'custom-chart')
    assert.equal(blocks[1]?.plugin, 'community-chart')

    // 3rd-party plugin block asset is IMMEDIATELY in block_refs & liveAssetNamesAsync (zero async GC race!)
    const live = await liveAssetNamesAsync(env.driver)
    assert.equal(live.has('chart-data.json'), true)

    // Atomic block patch preserves all surrounding attributes
    await patchEditorBlockAsync(env.driver, '/pages', 'p1', 'blk22222', { data: { title: 'Q4 Updated' } })
    const afterPatch = await readEditorDocRecordAsync(env.driver, '/pages', 'p1')
    const patchedData = afterPatch.doc?.content[1]?.attrs?.data as Record<string, unknown>
    assert.equal(patchedData.title, 'Q4 Updated')
    assert.equal(patchedData.width, '90%')
    assert.equal(patchedData.height, '380px')
    assert.equal(patchedData.file, 'assets/chart-data.json')

    // Atomic block insert/replace/delete
    const ins = await mutateEditorBlockAsync(env.driver, '/pages', 'p1', {
      op: 'insert_block',
      afterBlockId: 'h1111111',
      markdown: 'Inserted intro',
    })
    assert.equal((await listEditorBlocksAsync(env.driver, '/pages', 'p1')).length, 4)
    await mutateEditorBlockAsync(env.driver, '/pages', 'p1', { op: 'delete_block', blockId: ins.blockId })
    assert.equal((await listEditorBlocksAsync(env.driver, '/pages', 'p1')).length, 3)

    // Deleting record cascades across editor_content, editor_blocks, content_refs, block_refs
    await deleteEditorContentAsync(env.driver, '/pages', 'p1')
    assert.equal((await readEditorContentRecordAsync(env.driver, '/pages', 'p1')).version, 0)
    assert.equal((await listEditorBlocksAsync(env.driver, '/pages', 'p1')).length, 0)
    assert.equal((await liveAssetNamesAsync(env.driver)).has('chart-data.json'), false)
  } finally {
    await env.cleanup()
  }
})

test('Route A: writeEditorContentAsync auto-merges non-overlapping concurrent edits and exposes rich 409 conflicts on same-block collision', async () => {
  const env = openTestDriver('editor-merge-')
  try {
    const base: EditorDoc = {
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { blockId: 'a1111111' }, content: [{ type: 'text', text: 'Block A' }] },
        { type: 'paragraph', attrs: { blockId: 'b2222222' }, content: [{ type: 'text', text: 'Block B' }] },
      ],
    }
    const v1 = await writeEditorContentAsync(env.driver, '/pages', 'p1', 'Block A\n\nBlock B', { doc: base })
    // Agent updates Block B -> v2
    const agentDoc: EditorDoc = {
      type: 'doc',
      content: [
        base.content[0]!,
        { type: 'paragraph', attrs: { blockId: 'b2222222' }, content: [{ type: 'text', text: 'Block B (Agent)' }] },
      ],
    }
    const v2 = await writeEditorContentAsync(env.driver, '/pages', 'p1', 'Block A\n\nBlock B (Agent)', {
      doc: agentDoc,
      expectedVersion: v1.version,
    })
    assert.equal(v2.version, 2)

    // User concurrently edited Block A based on v1 -> auto-merges cleanly to v3!
    const userDoc: EditorDoc = {
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { blockId: 'a1111111' }, content: [{ type: 'text', text: 'Block A (User)' }] },
        base.content[1]!,
      ],
    }
    const v3 = await writeEditorContentAsync(env.driver, '/pages', 'p1', 'Block A (User)\n\nBlock B', {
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
      await writeEditorContentAsync(env.driver, '/pages', 'p1', 'Block A\n\nBlock B (User Conflict)', {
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
  } finally {
    await env.cleanup()
  }
})

test('Route A: liveAssetNamesAsync protects assets referenced in page_revisions history', async () => {
  const env = openTestDriver('editor-rev-gc-')
  try {
    await env.driver.execute(
      `INSERT INTO page_revisions (record_id, version, op, body, doc_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        'p1',
        1,
        'content',
        '![old](/api/db/file/rev-only-img.png)',
        JSON.stringify({
          type: 'doc',
          content: [
            {
              type: 'editorBlock',
              attrs: {
                id: 'old11111',
                blockId: 'old11111',
                kind: 'excalidraw',
                plugin: 'page-excalidraw',
                data: { file: 'assets/rev-board.json' },
              },
            },
          ],
        }),
        Date.now(),
        Date.now(),
      ],
    )
    const live = await liveAssetNamesAsync(env.driver)
    assert.equal(live.has('rev-only-img.png'), true)
    assert.equal(live.has('rev-board.json'), true)
  } finally {
    await env.cleanup()
  }
})

test('writeEditorContentAsync and deleteEditorContentAsync maintain content_mentions for both AST and Markdown', async () => {
  const env = openTestDriver('editor-mentions-')
  try {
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
    await writeEditorContentAsync(
      env.driver,
      '/pages',
      'p-src',
      '本周复盘涉及 [@ id="tag/fish"] 和 [@ id="page/p-target"]',
      { doc },
    )

    const tagMentions = await listContentMentionsForTargetAsync(env.driver, 'tag', 'fish')
    assert.equal(tagMentions.length, 1)
    assert.equal(tagMentions[0]?.sourceCollection, '/pages')
    assert.equal(tagMentions[0]?.sourceId, 'p-src')
    assert.equal(tagMentions[0]?.blockId, 'aabbcc11')
    assert.match(tagMentions[0]?.snippet ?? '', /\[@ id="tag\/fish"\]/)

    const pageMentions = await listContentMentionsForTargetAsync(env.driver, 'page', 'p-target')
    assert.equal(pageMentions.length, 1)
    assert.equal((await listContentMentionsForTargetAsync(env.driver, 'page', 'ignored')).length, 0)

    // Soft-deleting source hides it from backlinks
    await env.driver.execute(
      `INSERT OR REPLACE INTO record_meta (collection, record_id, deleted_at) VALUES (?, ?, ?)`,
      ['/pages', 'p-src', Date.now()],
    )
    assert.equal((await listContentMentionsForTargetAsync(env.driver, 'tag', 'fish')).length, 0)
    await env.driver.execute(
      `UPDATE record_meta SET deleted_at = 0 WHERE collection = ? AND record_id = ?`,
      ['/pages', 'p-src'],
    )
    assert.equal((await listContentMentionsForTargetAsync(env.driver, 'tag', 'fish')).length, 1)

    // Updating content replaces mentions
    await writeEditorContentAsync(env.driver, '/pages', 'p-src', '不再提及标签，只提 [@ id="page/p-target"]')
    assert.equal((await listContentMentionsForTargetAsync(env.driver, 'tag', 'fish')).length, 0)
    assert.equal((await listContentMentionsForTargetAsync(env.driver, 'page', 'p-target')).length, 1)

    // Deleting editor content purges mentions
    await deleteEditorContentAsync(env.driver, '/pages', 'p-src')
    assert.equal((await listContentMentionsForTargetAsync(env.driver, 'page', 'p-target')).length, 0)
  } finally {
    await env.cleanup()
  }
})

test('Hot-path empty-body doc_json save: stores body="", lazily projects Markdown on read, syncs recursive blocks/refs/mentions', async () => {
  const env = openTestDriver('editor-lazy-md-')
  try {
    const doc: EditorDoc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1, blockId: 'hd111111' }, content: [{ type: 'text', text: 'Q4 Plan' }] },
        {
          type: 'columns',
          attrs: { blockId: 'cols2222', ratios: [1, 2] },
          content: [
            {
              type: 'column',
              attrs: { blockId: 'colA3333' },
              content: [
                {
                  type: 'paragraph',
                  attrs: { blockId: 'para4444' },
                  content: [
                    { type: 'text', text: 'See ' },
                    { type: 'mention', attrs: { id: 'page/p-ref', label: 'Ref' } },
                  ],
                },
              ],
            },
            {
              type: 'column',
              attrs: { blockId: 'colB5555' },
              content: [
                {
                  type: 'editorBlock',
                  attrs: {
                    id: 'blk66666',
                    blockId: 'blk66666',
                    kind: 'sandbox',
                    plugin: 'page-sandbox',
                    data: { file: 'assets/nested-widget.jsx', title: 'Widget' },
                  },
                },
              ],
            },
          ],
        },
      ],
    }

    const w1 = await writeEditorContentAsync(env.driver, '/pages', 'p1', '', { doc })
    assert.equal(w1.version, 1)
    assert.equal(w1.format, 'doc-v1')
    assert.equal(w1.body, '')

    // Stored SQLite body is literally empty string (no synchronous serialization on save hot path)
    const rawRow = await env.driver.queryOne<{ body: string; format: string }>(
      'SELECT body, format FROM editor_content WHERE collection = ? AND record_id = ?',
      ['/pages', 'p1'],
    )
    assert.equal(rawRow?.body, '')
    assert.equal(rawRow?.format, 'doc-v1')

    // Idempotent empty-body doc save does not bump version
    const w1Dup = await writeEditorContentAsync(env.driver, '/pages', 'p1', '', { doc })
    assert.equal(w1Dup.version, 1)

    // Lazy Markdown projection on ALL readers
    const loadedDocRec = await readEditorDocRecordAsync(env.driver, '/pages', 'p1')
    assert.ok(loadedDocRec.body.includes('# Q4 Plan'))
    assert.ok(loadedDocRec.body.includes(':::columns'))
    assert.ok(loadedDocRec.body.includes('nested-widget.jsx'))
    assert.equal(await readEditorContentAsync(env.driver, '/pages', 'p1'), loadedDocRec.body)
    assert.equal((await readEditorContentRecordAsync(env.driver, '/pages', 'p1')).body, loadedDocRec.body)

    // Recursive editor_blocks rows have real parentId, accurate textPlain, and empty markdown (zero per-row md overhead)
    const blocks = await listEditorBlocksAsync(env.driver, '/pages', 'p1')
    const byId = new Map(blocks.map((b) => [b.blockId, b]))
    assert.equal(byId.get('cols2222')?.parentId, '')
    assert.equal(byId.get('colA3333')?.parentId, 'cols2222')
    assert.equal(byId.get('para4444')?.parentId, 'colA3333')
    assert.equal(byId.get('colB5555')?.parentId, 'cols2222')
    assert.equal(byId.get('blk66666')?.parentId, 'colB5555')
    assert.equal(byId.get('para4444')?.markdown, '')
    assert.ok(byId.get('para4444')?.textPlain.includes('See'))

    // Nested assets & mentions synced cleanly despite empty body
    assert.equal((await liveAssetNamesAsync(env.driver)).has('nested-widget.jsx'), true)
    const mentions = await listContentMentionsForTargetAsync(env.driver, 'page', 'p-ref')
    assert.equal(mentions.length, 1)
    assert.equal(mentions[0]?.blockId, 'para4444')

    // Patch write on nested doc delegates safely to recursive diff sync and cleans up deleted descendants
    const nextDoc: EditorDoc = {
      type: 'doc',
      content: [
        doc.content[0]!,
        {
          type: 'columns',
          attrs: { blockId: 'cols2222', ratios: [1, 2] },
          content: [
            {
              type: 'column',
              attrs: { blockId: 'colA3333' },
              content: [
                { type: 'paragraph', attrs: { blockId: 'para4444' }, content: [{ type: 'text', text: 'Updated left col' }] },
              ],
            },
            doc.content[1]!.content![1]!,
          ],
        },
      ],
    }
    const patch = computeEditorDocPatch(doc, nextDoc)
    const w2 = await writeEditorContentAsync(env.driver, '/pages', 'p1', '', { patch, expectedVersion: 1 })
    assert.equal(w2.version, 2)
    assert.equal(w2.body, '')
    const blocksAfterPatch = await listEditorBlocksAsync(env.driver, '/pages', 'p1')
    const updatedPara = blocksAfterPatch.find((b) => b.blockId === 'para4444')
    assert.equal(updatedPara?.parentId, 'colA3333')
    assert.equal(updatedPara?.textPlain, 'Updated left col')

    // Removing the columns container via patch deletes all nested child rows cleanly
    const trimmedDoc: EditorDoc = { type: 'doc', content: [doc.content[0]!] }
    const delPatch = computeEditorDocPatch(nextDoc, trimmedDoc)
    await writeEditorContentAsync(env.driver, '/pages', 'p1', '', { patch: delPatch, expectedVersion: 2 })
    const blocksAfterDelete = await listEditorBlocksAsync(env.driver, '/pages', 'p1')
    assert.deepEqual(blocksAfterDelete.map((b) => b.blockId), ['hd111111'])
  } finally {
    await env.cleanup()
  }
})

test('Recursive mutateEditorBlockAsync: structured columns/table, nested insert/replace/move/patch/delete & markdown upgrade', async () => {
  const env = openTestDriver('editor-recursive-mutate-')
  try {
    // Start as legacy format: 'markdown'
    await writeEditorContentAsync(env.driver, '/pages', 'p1', '# Roadmap\n\nIntro paragraph')
    assert.equal((await readEditorDocRecordAsync(env.driver, '/pages', 'p1')).format, 'markdown')

    // Insert structured columns -> upgrades cleanly to doc-v1
    const colsRes = await mutateEditorBlockAsync(env.driver, '/pages', 'p1', {
      op: 'insert_block',
      afterBlockId: '$end',
      columns: { ratios: [1, 2], columns: ['Left item', 'Right item'] },
    })
    assert.equal(colsRes.format, 'doc-v1')
    const afterCols = await readEditorDocRecordAsync(env.driver, '/pages', 'p1')
    assert.equal(afterCols.format, 'doc-v1')
    assert.ok(afterCols.doc)

    const blocks1 = await listEditorBlocksAsync(env.driver, '/pages', 'p1')
    const colRows = blocks1.filter((b) => b.type === 'column' && b.parentId === colsRes.blockId)
    assert.equal(colRows.length, 2)
    const [col1, col2] = colRows

    // Insert a second paragraph inside col1
    const insInCol1 = await mutateEditorBlockAsync(env.driver, '/pages', 'p1', {
      op: 'insert_block',
      parentId: col1!.blockId,
      markdown: 'Movable note in col1',
    })
    assert.equal(insInCol1.parentId, col1!.blockId)

    // Move that paragraph from col1 into col2 -> preserves exact blockId!
    const moved = await mutateEditorBlockAsync(env.driver, '/pages', 'p1', {
      op: 'move_block',
      blockId: insInCol1.blockId,
      targetParentId: col2!.blockId,
      afterBlockId: '$end',
    })
    assert.equal(moved.blockId, insInCol1.blockId)
    assert.equal(moved.parentId, col2!.blockId)
    const locAfterMove = findBlockLocation((await readEditorDocRecordAsync(env.driver, '/pages', 'p1')).doc!, insInCol1.blockId)
    assert.equal(locAfterMove?.parentId, col2!.blockId)

    // Patch columns ratios via mutateEditorBlockAsync op=patch_block
    await mutateEditorBlockAsync(env.driver, '/pages', 'p1', {
      op: 'patch_block',
      blockId: colsRes.blockId,
      attrs: { ratios: [2, 1] },
    })
    const colsNode = findBlockLocation((await readEditorDocRecordAsync(env.driver, '/pages', 'p1')).doc!, colsRes.blockId)?.node
    assert.deepEqual(colsNode?.attrs?.ratios, [1.33, 0.67])

    // Insert structured table and patch a tableCell's background/align
    await mutateEditorBlockAsync(env.driver, '/pages', 'p1', {
      op: 'insert_block',
      afterBlockId: '$end',
      table: {
        rows: [
          [{ text: 'Metric', header: true }, { text: 'Value', header: true }],
          ['Latency', { text: '12ms', align: 'right' }],
        ],
      },
    })
    const tblBlocks = await listEditorBlocksAsync(env.driver, '/pages', 'p1')
    const valueCell = tblBlocks.find((b) => b.type === 'tableCell' && b.textPlain.includes('12ms'))
    assert.ok(valueCell)
    await mutateEditorBlockAsync(env.driver, '/pages', 'p1', {
      op: 'patch_block',
      blockId: valueCell!.blockId,
      attrs: { background: '#fef3c7', align: 'center' },
    })
    const patchedCell = findBlockLocation((await readEditorDocRecordAsync(env.driver, '/pages', 'p1')).doc!, valueCell!.blockId)?.node
    assert.equal(patchedCell?.attrs?.background, '#fef3c7')
    assert.equal(patchedCell?.attrs?.align, 'center')

    // Delete the only paragraph inside col1 -> column retains a valid empty placeholder paragraph!
    const col1ChildrenBefore = (await listEditorBlocksAsync(env.driver, '/pages', 'p1')).filter(
      (b) => b.parentId === col1!.blockId,
    )
    assert.equal(col1ChildrenBefore.length, 1)
    await mutateEditorBlockAsync(env.driver, '/pages', 'p1', {
      op: 'delete_block',
      blockId: col1ChildrenBefore[0]!.blockId,
    })
    const col1ChildrenAfter = (await listEditorBlocksAsync(env.driver, '/pages', 'p1')).filter(
      (b) => b.parentId === col1!.blockId,
    )
    assert.equal(col1ChildrenAfter.length, 1)
    assert.equal(col1ChildrenAfter[0]?.type, 'paragraph')
    assert.equal(col1ChildrenAfter[0]?.textPlain, '')
  } finally {
    await env.cleanup()
  }
})

test('writeEditorContentAsync: Bug 1 duplicate-ID patch.insert & Bug 3 recursive container EditorDocPatch 3-way merge', async () => {
  const env = openTestDriver('editor-patch-recursive-')
  try {
    // Bug 3: User edits left column via EditorDocPatch while Agent concurrently edits right column -> zero 409!
    const baseDoc = normalizeEditorDoc({
      type: 'doc',
      content: [buildStructuredColumnsNode({ columns: ['左列初稿', '右列初稿'] })],
    }).doc
    const leftParaId = editorNodeBlockId(baseDoc.content[0]!.content![0]!.content![0]!)
    const rightParaId = editorNodeBlockId(baseDoc.content[0]!.content![1]!.content![0]!)

    const v1 = await writeEditorContentAsync(env.driver, '/pages', 'p1', '', { doc: baseDoc })
    assert.equal(v1.version, 1)

    // Agent edits right column -> v2
    const agentDoc = replaceBlockInDoc(baseDoc, rightParaId, [
      { type: 'paragraph', content: [{ type: 'text', text: 'Agent 改右列' }] },
    ]).doc
    const v2 = await writeEditorContentAsync(env.driver, '/pages', 'p1', '', { doc: agentDoc, expectedVersion: 1 })
    assert.equal(v2.version, 2)

    // User edits left column based on v1 and submits lightweight EditorDocPatch with expectedVersion: 1
    const userDoc = replaceBlockInDoc(baseDoc, leftParaId, [
      { type: 'paragraph', content: [{ type: 'text', text: '用户改左列' }] },
    ]).doc
    const patch = computeEditorDocPatch(baseDoc, userDoc)
    const v3 = await writeEditorContentAsync(env.driver, '/pages', 'p1', '', { patch, expectedVersion: 1 })
    assert.equal(v3.version, 3)
    assert.equal(v3.merged, true)
    assert.equal(findBlockLocation(v3.doc!, leftParaId)?.node.content?.[0]?.text, '用户改左列')
    assert.equal(findBlockLocation(v3.doc!, rightParaId)?.node.content?.[0]?.text, 'Agent 改右列')

    const blocks = await listEditorBlocksAsync(env.driver, '/pages', 'p1')
    assert.equal(blocks.find((b) => b.blockId === leftParaId)?.textPlain, '用户改左列')
    assert.equal(blocks.find((b) => b.blockId === rightParaId)?.textPlain, 'Agent 改右列')

    // Bug 1: stale-base insert colliding with an existing blockId
    const p2Doc: EditorDoc = {
      type: 'doc',
      content: [{ type: 'paragraph', attrs: { blockId: 'ins11111' }, content: [{ type: 'text', text: 'Initial' }] }],
    }
    const p2v1 = await writeEditorContentAsync(env.driver, '/pages', 'p2', '', { doc: p2Doc })
    const staleInsertPatch = {
      kind: 'editor-doc-patch-v1' as const,
      insert: [
        {
          after: '',
          node: { type: 'paragraph', attrs: { blockId: 'ins11111' }, content: [{ type: 'text', text: 'Retried Edit' }] },
        },
      ],
    }
    // Version matches (!strict) -> replaces in place, never drops edits
    const p2v2 = await writeEditorContentAsync(env.driver, '/pages', 'p2', '', {
      patch: staleInsertPatch,
      expectedVersion: p2v1.version,
    })
    assert.equal(p2v2.version, 2)
    assert.equal(p2v2.doc?.content[0]?.content?.[0]?.text, 'Retried Edit')
    assert.equal((await listEditorBlocksAsync(env.driver, '/pages', 'p2'))[0]?.textPlain, 'Retried Edit')

    // Version mismatch (strict) with different content on same insert ID -> throws 409 conflict
    const conflictingInsert = {
      kind: 'editor-doc-patch-v1' as const,
      insert: [
        {
          after: '',
          node: { type: 'paragraph', attrs: { blockId: 'ins11111' }, content: [{ type: 'text', text: 'Conflicting Edit' }] },
        },
      ],
    }
    let caught: EditorContentConflictError | null = null
    try {
      await writeEditorContentAsync(env.driver, '/pages', 'p2', '', {
        patch: conflictingInsert,
        expectedVersion: p2v1.version,
      })
    } catch (err) {
      caught = err as EditorContentConflictError
    }
    assert.ok(caught instanceof EditorContentConflictError)
    assert.equal(caught?.detail?.conflicts?.[0]?.blockId, 'ins11111')
    assert.equal(caught?.detail?.conflicts?.[0]?.reason, 'both-modified')
  } finally {
    await env.cleanup()
  }
})

test('writeEditorContentAsync: Bug 4 cross-container move merge + Bug 5A/6 inline & container code fence Markdown', async () => {
  const env = openTestDriver('editor-move-md-')
  try {
    const baseDoc = normalizeEditorDoc({
      type: 'doc',
      content: [buildStructuredColumnsNode({ columns: ['移动块\n\n保留块', '目标列'] })],
    }).doc
    const colBId = editorNodeBlockId(baseDoc.content[0]!.content![1]!)
    const movableId = editorNodeBlockId(baseDoc.content[0]!.content![0]!.content![0]!)

    await writeEditorContentAsync(env.driver, '/pages', 'p-move', '', { doc: baseDoc })
    // Remote edits movableId in colA -> v2
    const remoteDoc = replaceBlockInDoc(baseDoc, movableId, [
      { type: 'paragraph', content: [{ type: 'text', text: '移动块(已编辑)' }] },
    ]).doc
    await writeEditorContentAsync(env.driver, '/pages', 'p-move', '', { doc: remoteDoc, expectedVersion: 1 })

    // Local moves movableId from colA -> colB based on v1 -> auto-merges cleanly to v3 with single block row!
    const localDoc = moveBlockInDoc(baseDoc, movableId, { targetParentId: colBId, afterBlockId: '$end' }).doc
    const merged = await writeEditorContentAsync(env.driver, '/pages', 'p-move', '', {
      doc: localDoc,
      baseDoc,
      expectedVersion: 1,
    })
    assert.equal(merged.version, 3)
    assert.equal(merged.merged, true)
    const moveRows = (await listEditorBlocksAsync(env.driver, '/pages', 'p-move')).filter((b) => b.blockId === movableId)
    assert.equal(moveRows.length, 1)
    assert.equal(moveRows[0]?.parentId, colBId)
    assert.equal(moveRows[0]?.textPlain, '移动块(已编辑)')

    // Bug 5A & 6: mutateEditorBlockAsync with inline Markdown + columns containing code fence with :::
    await writeEditorContentAsync(env.driver, '/pages', 'p-md', 'Intro')
    const md = [
      '::::columns {ratios=1,1}',
      ':::column',
      'Hello **bold** `$x$` $x^2$ [BIU](https://biu.dev)',
      '',
      '```markdown',
      ':::',
      '```',
      ':::',
      '',
      ':::column',
      'Right col',
      ':::',
      '::::',
    ].join('\n')
    await mutateEditorBlockAsync(env.driver, '/pages', 'p-md', { op: 'insert_block', afterBlockId: '$end', markdown: md })
    const rec = await readEditorDocRecordAsync(env.driver, '/pages', 'p-md')
    const colsNode = rec.doc?.content[1]
    assert.equal(colsNode?.type, 'columns')
    assert.equal(colsNode?.content?.length, 2)
    const leftKids = colsNode?.content?.[0]?.content ?? []
    assert.deepEqual(leftKids.map((n) => n.type), ['paragraph', 'codeBlock'])
    assert.equal(leftKids[1]?.content?.[0]?.text, ':::')
    assert.ok(leftKids[0]?.content?.some((n) => n.type === 'text' && n.text === 'bold' && n.marks?.[0]?.type === 'bold'))
    assert.ok(leftKids[0]?.content?.some((n) => n.type === 'inlineMath' && n.attrs?.latex === 'x^2'))
    assert.ok(leftKids[0]?.content?.some((n) => n.type === 'text' && n.text === 'BIU' && n.marks?.[0]?.type === 'link'))
  } finally {
    await env.cleanup()
  }
})

test('readEditorDocRecordAsync repairs legacy malformed flat orderedList/bulletList doc_json and eliminates double-prefixed body', async () => {
  const env = openTestDriver('editor-legacy-list-repair-')
  try {
    const brokenDoc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { blockId: '8e236ad5', level: 2 }, content: [{ type: 'text', text: '根因与功能说明' }] },
        {
          type: 'orderedList',
          attrs: { blockId: '6d8172ec', start: 1, type: null },
          content: [{ type: 'text', text: '1. **第一项**：`a.ts`\n2. **第二项**：`b.ts`' }],
        },
        { type: 'heading', attrs: { blockId: 'f3372d23', level: 2 }, content: [{ type: 'text', text: '修复与改动说明' }] },
        {
          type: 'bulletList',
          attrs: { blockId: '5c36520e' },
          content: [{ type: 'text', text: '- `c.ts`：修改' }],
        },
      ],
    }
    const corruptedBody =
      '## 根因与功能说明 <!-- biu:8e236ad5 -->\n\n1. 1. **第一项**：`a.ts`\n2. **第二项**：`b.ts` <!-- biu:6d8172ec -->\n\n## 修复与改动说明 <!-- biu:f3372d23 -->\n\n- - `c.ts`：修改 <!-- biu:5c36520e -->'

    await env.driver.execute(
      `INSERT INTO editor_content (collection, record_id, body, version, updated_at, doc_json, format)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['/pages', 'wmkac2f7ewb5', corruptedBody, 19, Date.now(), JSON.stringify(brokenDoc), 'doc-v1'],
    )

    const rec = await readEditorDocRecordAsync(env.driver, '/pages', 'wmkac2f7ewb5')
    assert.equal(rec.format, 'doc-v1')
    assert.ok(rec.doc)
    assert.equal(rec.doc.content[1]?.type, 'orderedList')
    assert.equal(rec.doc.content[1]?.attrs?.blockId, '6d8172ec')
    assert.equal(rec.doc.content[1]?.content?.length, 2)
    assert.equal(rec.doc.content[1]?.content?.[0]?.type, 'listItem')
    assert.equal(rec.doc.content[3]?.type, 'bulletList')
    assert.equal(rec.doc.content[3]?.content?.[0]?.type, 'listItem')
    assert.ok(!rec.body.includes('1. 1.'))
    assert.ok(!rec.body.includes('- - '))
    assert.ok(rec.body.includes('1. **第一项**：`a.ts`'))
  } finally {
    await env.cleanup()
  }
})
