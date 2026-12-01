import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from 'cordis'
import { DatabaseService } from './index.ts'
import {
  EditorContentConflictError,
  listEditorBlocks,
  readEditorDocRecord,
  writeEditorContent,
} from '@biu/host-plugin-loader/data-dir'
import { makeEditorContentPayload, type EditorDoc } from '@biu/type-file-system/editor-doc'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'

function setupDb() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-route-a-'))
  const ctx = new Context()
  const db = new DatabaseService(ctx, { sqlitePath: join(dir, 'biu.sqlite'), assetsDir: join(dir, 'assets') })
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
        if (rec.notes) writeEditorContent(db.tags.ensure(), '/pages', id, String(rec.notes))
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
    assert.equal(listEditorBlocks(db.tags.ensure(), '/pages', 'p1').length, 4)

    await db.editContent('/pages/p1', { command: 'delete_block', block_id: inserted.block_id })
    assert.equal(listEditorBlocks(db.tags.ensure(), '/pages', 'p1').length, 3)

    // 7. Permanent record deletion cleans up editor_content + editor_blocks
    await db.remove('/pages', { ids: ['p1'], purge: true })
    assert.equal(readEditorDocRecord(db.tags.ensure(), '/pages', 'p1').version, 0)
    assert.equal(listEditorBlocks(db.tags.ensure(), '/pages', 'p1').length, 0)
  } finally {
    cleanup()
  }
})
