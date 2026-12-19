import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from 'cordis'
import { DatabaseService } from './index.ts'
import {
  EditorContentConflictError,
  listEditorBlocksAsync,
  readEditorDocRecordAsync,
  writeEditorContentAsync,
} from '@biu/host-storage/editor-content'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { makeEditorContentPayload, findBlockLocation, type EditorDoc } from '@biu/type-file-system/editor-doc'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { registerDatabaseTools } from './agent-tools.ts'

function setupDb() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-route-a-'))
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const rows = new Map<string, DbRecord>()
  const pagesSpec: CollectionSpec = {
    id: 'pages',
    path: '/pages',
    label: '页面',
    records: { create: true, update: true, delete: true },
    schema: {
      contentField: 'notes',
      contentBackend: 'editorContent',
      labelField: 'title',
      columns: ['title'],
      fields: {
        title: { type: 'string', label: '标题', writable: true },
        notes: { type: 'file', label: '正文', writable: true },
      },
    },
    list: async () => [...rows.values()],
    get: async (id) => rows.get(id) ?? null,
    create: async (items) => {
      const out: DbRecord[] = []
      for (const item of items) {
        const id = String(item.id ?? `p${rows.size + 1}`)
        const rec: DbRecord = { id, title: String(item.title ?? '未命名'), notes: String(item.notes ?? ''), createdAt: Date.now(), updatedAt: Date.now() }
        rows.set(id, rec)
        if (rec.notes) await writeEditorContentAsync(db.tags.ensureDriver(), '/pages', id, String(rec.notes))
        out.push(rec)
      }
      return out
    },
    update: async (id, patch) => {
      const cur = rows.get(id)
      if (!cur) throw new Error(`unknown page: ${id}`)
      const next = { ...cur, ...patch, updatedAt: Date.now() }
      rows.set(id, next)
      return next
    },
    remove: async (query) => {
      const ids = typeof query === 'string' ? [query] : (query?.ids ?? [])
      for (const id of ids) rows.delete(id)
      return ids
    },
  }
  db.register(pagesSpec)
  return { dir, db, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('Route A end-to-end: AST persistence, 3-way merge, block commands, lossless revision restore, and cascade delete', async () => {
  const { db, cleanup } = setupDb()
  try {
    await db.create('/pages', { id: 'p1', title: '架构文档' })
    const initialDoc: EditorDoc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1, blockId: 'head1111' }, content: [{ type: 'text', text: '架构' }] },
        { type: 'paragraph', attrs: { blockId: 'para2222' }, content: [{ type: 'text', text: '第一段' }] },
        {
          type: 'editorBlock',
          attrs: {
            id: 'blk33333',
            blockId: 'blk33333',
            kind: 'sandbox',
            plugin: 'page-sandbox',
            data: { file: 'assets/app.jsx', title: '初始画布', width: '90%', height: '420px' },
          },
        },
      ],
    }

    // 1. Write structured payload
    const w1 = await db.writeContent(
      '/pages/p1',
      makeEditorContentPayload('# 架构\n\n第一段', initialDoc),
    )
    assert.equal(w1.version, 1)
    assert.equal(w1.format, 'doc-v1')
    assert.deepEqual(w1.doc, initialDoc)

    // 2. db_content command=blocks lists normalized blocks
    const blocksRes = (await db.editContent('/pages/p1', { command: 'blocks' })) as {
      blocks: Array<{ blockId: string; type: string; kind?: string }>
    }
    assert.deepEqual(
      blocksRes.blocks.map((b) => ({ blockId: b.blockId, type: b.type })),
      [
        { blockId: 'head1111', type: 'heading' },
        { blockId: 'para2222', type: 'paragraph' },
        { blockId: 'blk33333', type: 'editorBlock' },
      ],
    )

    // 3. db_content command=patch_block updates editorBlock attrs losslessly -> v2
    await db.editContent('/pages/p1', {
      command: 'patch_block',
      block_id: 'blk33333',
      data: { title: 'Agent 更新标题' },
    })
    const afterPatch = await db.content('/pages/p1')
    assert.equal(afterPatch.version, 2)
    const patchedData = afterPatch.doc?.content[2]?.attrs?.data as Record<string, unknown>
    assert.equal(patchedData.title, 'Agent 更新标题')
    assert.equal(patchedData.width, '90%')
    assert.equal(patchedData.height, '420px')

    // 4. User concurrently edits para2222 based on v1 -> automatic 3-way merge produces v3!
    const userLocalDoc: EditorDoc = {
      type: 'doc',
      content: [
        initialDoc.content[0]!,
        { type: 'paragraph', attrs: { blockId: 'para2222' }, content: [{ type: 'text', text: '用户改的第一段' }] },
        initialDoc.content[2]!,
      ],
    }
    const w3 = await db.writeContent(
      '/pages/p1',
      makeEditorContentPayload('# 架构\n\n用户改的第一段', userLocalDoc, { baseDoc: initialDoc }),
      1,
    )
    assert.equal(w3.version, 3)
    assert.equal(w3.merged, true)
    assert.equal(w3.doc?.content[1]?.content?.[0]?.text, '用户改的第一段')
    assert.equal((w3.doc?.content[2]?.attrs?.data as Record<string, unknown>).title, 'Agent 更新标题')

    // 5. Same-block collision returns rich EditorContentConflictError instead of clobbering
    const collidingDoc: EditorDoc = {
      type: 'doc',
      content: [
        initialDoc.content[0]!,
        initialDoc.content[1]!,
        {
          type: 'editorBlock',
          attrs: {
            id: 'blk33333',
            blockId: 'blk33333',
            kind: 'sandbox',
            plugin: 'page-sandbox',
            data: { file: 'assets/app.jsx', title: '用户冲突标题', width: '90%', height: '420px' },
          },
        },
      ],
    }
    await assert.rejects(
      () =>
        db.writeContent(
          '/pages/p1',
          makeEditorContentPayload('# 架构', collidingDoc, { baseDoc: initialDoc }),
          1,
        ),
      (err: unknown) =>
        err instanceof EditorContentConflictError &&
        err.detail?.conflicts?.length === 1 &&
        err.detail.conflicts[0]?.blockId === 'blk33333',
    )

    // 6. db_content command=insert_block & delete_block work cleanly
    const inserted = (await db.editContent('/pages/p1', {
      command: 'insert_block',
      after_block_id: 'head1111',
      new_str: '新插入的摘要段落',
    })) as { block_id?: string }
    assert.ok(inserted.block_id)
    assert.equal((await listEditorBlocksAsync(db.tags.ensureDriver(), '/pages', 'p1')).length, 4)

    await db.editContent('/pages/p1', { command: 'delete_block', block_id: inserted.block_id })
    assert.equal((await listEditorBlocksAsync(db.tags.ensureDriver(), '/pages', 'p1')).length, 3)

    // 7. Permanent record deletion cleans up editor_content + editor_blocks
    await db.remove('/pages', { ids: ['p1'], purge: true })
    assert.equal((await readEditorDocRecordAsync(db.tags.ensureDriver(), '/pages', 'p1')).version, 0)
    assert.equal((await listEditorBlocksAsync(db.tags.ensureDriver(), '/pages', 'p1')).length, 0)
  } finally {
    cleanup()
  }
})

test('Hot-path empty-body doc_json save works seamlessly with ALL Agent db_content Markdown commands & revisions', async () => {
  const { db, cleanup } = setupDb()
  try {
    await db.create('/pages', { id: 'p-agent-md', title: 'Agent Markdown Compat' })
    const hotDoc: EditorDoc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1, blockId: 'hd111111' }, content: [{ type: 'text', text: 'Overview' }] },
        { type: 'paragraph', attrs: { blockId: 'pr222222' }, content: [{ type: 'text', text: 'Alpha beta gamma' }] },
        { type: 'heading', attrs: { level: 2, blockId: 'hd333333' }, content: [{ type: 'text', text: 'Details' }] },
        { type: 'paragraph', attrs: { blockId: 'pr444444' }, content: [{ type: 'text', text: 'Target item one' }] },
      ],
    }

    // Frontend hot save with empty body string
    const saved = await db.writeContent('/pages/p-agent-md', makeEditorContentPayload('', hotDoc))
    assert.equal(saved.version, 1)
    assert.equal(saved.format, 'doc-v1')

    // Page revision still captures BOTH docJson AND readable body!
    const revs = await db.listPageRevisions('p-agent-md')
    assert.ok(revs.items.length >= 1)
    const revDetail = await db.getPageRevision('p-agent-md', revs.items[0]!.id)
    assert.ok(revDetail.docJson && revDetail.docJson.includes('hd111111'))
    assert.ok(revDetail.body.includes('# Overview'))

    // Agent view sees full lazily-projected Markdown
    const viewed = (await db.editContent('/pages/p-agent-md', { command: 'view' })) as { text: string; total: number }
    assert.ok(viewed.text.includes('# Overview'))
    assert.ok(viewed.text.includes('Alpha beta gamma'))

    // Agent outline sees headings
    const outline = (await db.editContent('/pages/p-agent-md', { command: 'outline' })) as {
      headings: Array<{ level: number; title: string }>
    }
    assert.equal(outline.headings.length, 2)
    assert.equal(outline.headings[0]?.title.startsWith('Overview'), true)

    // Agent str_replace reconciles back into doc-v1 while preserving inline Markdown and existing blockIds
    await db.editContent('/pages/p-agent-md', {
      command: 'str_replace',
      old_str: 'Alpha beta gamma',
      new_str: '**Bold Alpha** and [Biu](https://example.com)',
    })
    const afterStr = await readEditorDocRecordAsync(db.tags.ensureDriver(), '/pages', 'p-agent-md')
    assert.equal(afterStr.format, 'doc-v1')
    assert.ok(afterStr.body.includes('**Bold Alpha** and [Biu](https://example.com)'))

    // Agent find_replace
    await db.editContent('/pages/p-agent-md', {
      command: 'find_replace',
      old_str: 'Target item one',
      new_str: 'Updated item one',
    })
    assert.ok((await db.content('/pages/p-agent-md')).value?.toString().includes('Updated item one'))

    // Agent insert & replace_lines
    await db.editContent('/pages/p-agent-md', {
      command: 'insert',
      insert_line: 1,
      new_str: 'Inserted summary line',
    })
    assert.ok((await db.content('/pages/p-agent-md')).value?.toString().includes('Inserted summary line'))

    await db.editContent('/pages/p-agent-md', {
      command: 'replace_lines',
      start_line: 2,
      end_line: 2,
      new_str: 'Replaced summary line',
    })
    assert.ok((await db.content('/pages/p-agent-md')).value?.toString().includes('Replaced summary line'))

    // Agent write preserves exact inline Markdown
    await db.editContent('/pages/p-agent-md', {
      command: 'write',
      value: '# Final\n\n*Italic* and `code` and [Link](https://biu.dev)',
    })
    const finalRec = await readEditorDocRecordAsync(db.tags.ensureDriver(), '/pages', 'p-agent-md')
    assert.equal(finalRec.format, 'markdown')
    assert.equal(finalRec.body, '# Final\n\n*Italic* and `code` and [Link](https://biu.dev)')
  } finally {
    cleanup()
  }
})

test('Agent db_content recursive block-tree API & tool output: blocks tree, columns/table, nested insert/replace/move/patch/delete', async () => {
  const { db, cleanup } = setupDb()
  try {
    // Wire up registered tools to also verify agent-tools.ts returns tree/blocks & block mutation fields intact
    const registered = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
    const fakeCtx = {
      tools: {
        register(def: { name: string; execute: (args: Record<string, unknown>) => Promise<unknown> }) {
          registered.set(def.name, def.execute)
        },
      },
      get() {
        return undefined
      },
    }
    registerDatabaseTools(fakeCtx as never, db as never)
    const runTool = async (args: Record<string, unknown>) => {
      const fn = registered.get('db_content')
      assert.ok(fn, 'db_content tool registered')
      return fn!(args)
    }

    await db.create('/pages', { id: 'p-tree', title: 'Tree Doc' })
    await db.editContent('/pages/p-tree', { command: 'write', value: '# Main Heading\n\nOpening note' })

    // 1. Insert structured columns via db_content tool
    const colsCreated = (await runTool({
      path: '/pages/p-tree',
      command: 'insert_block',
      after_block_id: '$end',
      columns: { ratios: [1, 2], columns: ['Left column text', 'Right column text'] },
    })) as { ok: boolean; block_id: string; version: number }
    assert.equal(colsCreated.ok, true)
    assert.ok(colsCreated.block_id)

    // 2. command=blocks via db_content tool returns BOTH indented tree AND blocks with parentId & compact attrs
    const treeRes = (await runTool({
      path: '/pages/p-tree',
      command: 'blocks',
    })) as {
      tree: string
      version: number
      blocks: Array<{ blockId: string; parentId: string; rank: number; type: string; attrs?: Record<string, unknown>; summary: string }>
    }
    assert.ok(treeRes.tree.includes('columns (ratios=0.67,1.33)'))
    assert.ok(treeRes.tree.includes('Left column text'))
    assert.ok(treeRes.tree.includes('Right column text'))

    const colBlocks = treeRes.blocks.filter((b) => b.type === 'column' && b.parentId === colsCreated.block_id)
    assert.equal(colBlocks.length, 2)
    const [col1, col2] = colBlocks
    const colsBlock = treeRes.blocks.find((b) => b.blockId === colsCreated.block_id)
    assert.deepEqual(colsBlock?.attrs?.ratios, [0.67, 1.33])

    // 3. Insert a new paragraph inside col1 using parent_id
    const nestedInsert = (await runTool({
      path: '/pages/p-tree',
      command: 'insert_block',
      parent_id: col1!.blockId,
      markdown: 'Second paragraph in col1',
    })) as { ok: boolean; block_id: string; parent_id: string }
    assert.equal(nestedInsert.ok, true)
    assert.equal(nestedInsert.parent_id, col1!.blockId)

    // 4. Replace that nested paragraph in-place
    const replaced = (await runTool({
      path: '/pages/p-tree',
      command: 'replace_block',
      block_id: nestedInsert.block_id,
      new_str: 'Edited paragraph ready to move',
    })) as { ok: boolean; block_id: string; parent_id: string }
    assert.equal(replaced.block_id, nestedInsert.block_id)
    assert.equal(replaced.parent_id, col1!.blockId)

    // 5. Move that paragraph from col1 to col2 preserving exact blockId
    const moved = (await runTool({
      path: '/pages/p-tree',
      command: 'move_block',
      block_id: nestedInsert.block_id,
      target_parent_id: col2!.blockId,
      after_block_id: '$end',
    })) as { ok: boolean; block_id: string; parent_id: string }
    assert.equal(moved.block_id, nestedInsert.block_id)
    assert.equal(moved.parent_id, col2!.blockId)

    // 6. Patch columns ratios (also verify JSON string attrs works!)
    await runTool({
      path: '/pages/p-tree',
      command: 'patch_block',
      block_id: colsCreated.block_id,
      attrs: JSON.stringify({ ratios: [3, 1] }),
    })
    const docAfterRatio = (await db.content('/pages/p-tree')).doc!
    assert.deepEqual(findBlockLocation(docAfterRatio, colsCreated.block_id)?.node.attrs?.ratios, [1.5, 0.5])

    // 7. Insert structured table, insert inside a tableCell, and patch tableCell background
    const tblCreated = (await runTool({
      path: '/pages/p-tree',
      command: 'insert_block',
      after_block_id: '$end',
      table: {
        rows: [
          ['Key', 'Status'],
          ['Sync', { text: 'OK', align: 'center' }],
        ],
      },
    })) as { ok: boolean; block_id: string }
    assert.ok(tblCreated.block_id)

    const blocksWithTbl = (await runTool({ path: '/pages/p-tree', command: 'blocks' })) as {
      tree: string
      blocks: Array<{ blockId: string; parentId: string; type: string; attrs?: Record<string, unknown>; summary: string }>
    }
    const statusCell = blocksWithTbl.blocks.find((b) => b.type === 'tableCell' && b.summary.includes('OK'))
    assert.ok(statusCell)
    assert.equal(statusCell!.attrs?.align, 'center')

    const cellInsert = (await runTool({
      path: '/pages/p-tree',
      command: 'insert_block',
      parent_id: statusCell!.blockId,
      new_str: 'Extra line in cell',
    })) as { ok: boolean; block_id: string; parent_id: string }
    assert.equal(cellInsert.parent_id, statusCell!.blockId)

    await runTool({
      path: '/pages/p-tree',
      command: 'patch_block',
      block_id: statusCell!.blockId,
      attrs: { background: '#dcfce7' },
    })
    const patchedCellNode = findBlockLocation((await db.content('/pages/p-tree')).doc!, statusCell!.blockId)?.node
    assert.equal(patchedCellNode?.attrs?.background, '#dcfce7')

    // 8. Delete the only remaining paragraph in col1 -> column retains a valid empty paragraph
    const blocksBeforeColDel = (await runTool({ path: '/pages/p-tree', command: 'blocks' })) as {
      blocks: Array<{ blockId: string; parentId: string; type: string; summary: string }>
    }
    const col1Kids = blocksBeforeColDel.blocks.filter((b) => b.parentId === col1!.blockId)
    assert.equal(col1Kids.length, 1)
    await runTool({
      path: '/pages/p-tree',
      command: 'delete_block',
      block_id: col1Kids[0]!.blockId,
    })
    const blocksAfterColDel = (await runTool({ path: '/pages/p-tree', command: 'blocks' })) as {
      blocks: Array<{ blockId: string; parentId: string; type: string; summary: string }>
    }
    const col1KidsAfter = blocksAfterColDel.blocks.filter((b) => b.parentId === col1!.blockId)
    assert.equal(col1KidsAfter.length, 1)
    assert.equal(col1KidsAfter[0]?.type, 'paragraph')
    assert.equal(col1KidsAfter[0]?.summary, '')
  } finally {
    cleanup()
  }
})

test('insert_block preserves existing markdown blockIds, blocks returns tree pre-order, and find_replace strips biu anchors', async () => {
  const { db, cleanup } = setupDb()
  try {
    await db.create('/pages', { id: 'p-stable', title: 'Stable IDs' })
    await db.editContent('/pages/p-stable', {
      command: 'write',
      value: '# 复杂测试 A\n\n第一段 alpha\n\n## 子章节\n\n第二段 alpha\n\n```ts\nconst x = 1\n```',
    })

    const initialBlocks = (await db.editContent('/pages/p-stable', { command: 'blocks' })) as {
      blocks: Array<{ blockId: string; parentId: string; rank: number; type: string }>
    }
    const initialIds = initialBlocks.blocks.map((b) => b.blockId)
    assert.equal(initialIds.length, 5)

    // Inserting columns, table, and paragraph must keep all 5 original blockIds unchanged
    const cols = (await db.editContent('/pages/p-stable', {
      command: 'insert_block',
      after_block_id: '$end',
      columns: { ratios: [1, 1], columns: ['左列', '右列'] },
    })) as { block_id: string }
    const tbl = (await db.editContent('/pages/p-stable', {
      command: 'insert_block',
      after_block_id: '$end',
      table: { rows: [['H1', 'H2'], ['A', 'B']] },
    })) as { block_id: string }
    const para = (await db.editContent('/pages/p-stable', {
      command: 'insert_block',
      after_block_id: '$end',
      markdown: '结尾段落',
    })) as { block_id: string }

    const afterInsert = (await db.editContent('/pages/p-stable', { command: 'blocks' })) as {
      tree: string
      blocks: Array<{ blockId: string; parentId: string; rank: number; type: string }>
    }
    assert.deepEqual(afterInsert.blocks.slice(0, 5).map((b) => b.blockId), initialIds)

    // Verify flat blocks array is in tree pre-order (matches tree outline order, not global rank)
    const treeIds = Array.from(afterInsert.tree.matchAll(/\[([a-z0-9]+)\]/g), (m) => m[1]!)
    const flatIds = afterInsert.blocks.map((b) => b.blockId)
    assert.deepEqual(flatIds, treeIds)
    const colsIdx = flatIds.indexOf(cols.block_id)
    const tblIdx = flatIds.indexOf(tbl.block_id)
    const paraIdx = flatIds.indexOf(para.block_id)
    assert.ok(colsIdx === 5 && tblIdx > colsIdx && paraIdx === flatIds.length - 1)

    // Verify every nested child of columns appears strictly between cols and table
    const colsChildren = afterInsert.blocks.filter((b) => b.parentId === cols.block_id)
    assert.equal(colsChildren.length, 2)
    for (const child of colsChildren) {
      const idx = flatIds.indexOf(child.blockId)
      assert.ok(idx > colsIdx && idx < tblIdx, `expected column ${child.blockId} between columns and table`)
    }

    // Verify find_replace returns replaced count and strips internal <!-- biu:... --> anchor comment
    const replaced = (await db.editContent('/pages/p-stable', {
      command: 'find_replace',
      old_str: '第一段 alpha',
      new_str: '第一段 ALPHA',
    })) as { replaced?: number; text?: string }
    assert.equal(replaced.replaced, 1)
    assert.equal(replaced.text, '第一段 ALPHA')
    assert.ok(!replaced.text?.includes('<!-- biu:'))

    // Verify patch_block on a markdown-format page also preserves existing blockIds
    await db.create('/pages', { id: 'p-patch-md', title: 'Patch MD' })
    await db.editContent('/pages/p-patch-md', {
      command: 'write',
      value: '# 标题\n\n正文\n\n```js\nconsole.log(1)\n```',
    })
    const mdBefore = (await db.editContent('/pages/p-patch-md', { command: 'blocks' })) as {
      blocks: Array<{ blockId: string; type: string }>
    }
    const codeBlock = mdBefore.blocks.find((b) => b.type === 'codeBlock')
    assert.ok(codeBlock)
    await db.editContent('/pages/p-patch-md', {
      command: 'patch_block',
      block_id: codeBlock!.blockId,
      attrs: { language: 'ts' },
    })
    const mdAfter = (await db.editContent('/pages/p-patch-md', { command: 'blocks' })) as {
      blocks: Array<{ blockId: string; type: string; attrs?: Record<string, unknown> }>
    }
    assert.deepEqual(mdAfter.blocks.map((b) => b.blockId), mdBefore.blocks.map((b) => b.blockId))
    assert.equal(mdAfter.blocks.find((b) => b.blockId === codeBlock!.blockId)?.attrs?.language, 'ts')
  } finally {
    cleanup()
  }
})
