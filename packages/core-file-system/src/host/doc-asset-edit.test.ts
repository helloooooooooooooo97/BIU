import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from 'cordis'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import {
  editorNodeBlockId,
  findBlockLocation,
  makeEditorContentPayload,
  type EditorDoc,
  type EditorNode,
} from '@biu/type-file-system/editor-doc'
import {
  listEditorBlocksAsync,
  readEditorDocRecordAsync,
  writeEditorContentAsync,
} from '@biu/host-storage/editor-content'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { DatabaseService } from './index.ts'
import { executeEditContent, executeEditDoc, type DocAssetEditHost } from './doc-asset-edit.ts'

function setupDb() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-doc-asset-edit-'))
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
        const rec: DbRecord = {
          id,
          title: String(item.title ?? '未命名'),
          notes: String(item.notes ?? ''),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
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

function collectAllBlockIds(nodes: readonly EditorNode[] | undefined, out: string[] = []): string[] {
  if (!Array.isArray(nodes)) return out
  for (const node of nodes) {
    const id = editorNodeBlockId(node)
    if (id) out.push(id)
    if (Array.isArray(node.content)) collectAllBlockIds(node.content, out)
  }
  return out
}

function buildComplexDoc(): EditorDoc {
  return {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        attrs: { blockId: 'topp1111' },
        content: [{ type: 'text', text: 'Intro paragraph original' }],
      },
      {
        type: 'columns',
        attrs: { blockId: 'cols1111', ratios: [1, 1] },
        content: [
          {
            type: 'column',
            attrs: { blockId: 'col11111' },
            content: [
              {
                type: 'paragraph',
                attrs: { blockId: 'cp111111' },
                content: [{ type: 'text', text: 'Column one editable text' }],
              },
              {
                type: 'paragraph',
                attrs: { blockId: 'cp122222' },
                content: [
                  { type: 'text', text: 'Column one ' },
                  { type: 'text', text: 'untouched bold', marks: [{ type: 'bold' }] },
                ],
              },
            ],
          },
          {
            type: 'column',
            attrs: { blockId: 'col22222' },
            content: [
              {
                type: 'paragraph',
                attrs: { blockId: 'cp211111' },
                content: [
                  { type: 'text', text: 'Column two ' },
                  { type: 'text', text: 'bold label', marks: [{ type: 'bold' }] },
                  { type: 'text', text: ' and ' },
                  { type: 'text', text: 'Biu Docs', marks: [{ type: 'link', attrs: { href: 'https://biu.dev' } }] },
                ],
              },
            ],
          },
        ],
      },
      {
        type: 'table',
        attrs: { blockId: 'tbl11111' },
        content: [
          {
            type: 'tableRow',
            attrs: { blockId: 'tr111111' },
            content: [
              {
                type: 'tableHeader',
                attrs: { blockId: 'th111111', background: '#f5f5f5', align: 'center', colwidth: [180] },
                content: [
                  {
                    type: 'paragraph',
                    attrs: { blockId: 'tp111111' },
                    content: [{ type: 'text', text: 'Metric' }],
                  },
                ],
              },
              {
                type: 'tableHeader',
                attrs: { blockId: 'th222222', align: 'right', colwidth: [120] },
                content: [
                  {
                    type: 'paragraph',
                    attrs: { blockId: 'tp222222' },
                    content: [{ type: 'text', text: 'Value' }],
                  },
                ],
              },
            ],
          },
          {
            type: 'tableRow',
            attrs: { blockId: 'tr222222' },
            content: [
              {
                type: 'tableCell',
                attrs: { blockId: 'td111111', background: '#eef2ff', colwidth: [180] },
                content: [
                  {
                    type: 'paragraph',
                    attrs: { blockId: 'tp333333' },
                    content: [
                      { type: 'text', text: 'Latency', marks: [{ type: 'bold' }] },
                      { type: 'text', text: ' ' },
                      { type: 'text', text: 'spec', marks: [{ type: 'link', attrs: { href: 'https://biu.dev/spec' } }] },
                    ],
                  },
                ],
              },
              {
                type: 'tableCell',
                attrs: { blockId: 'td222222', background: '#fff7ed', align: 'right', colwidth: [120] },
                content: [
                  {
                    type: 'paragraph',
                    attrs: { blockId: 'tp444444' },
                    content: [{ type: 'text', text: '12ms target' }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  }
}

test('str_replace on top-level paragraph in doc-v1 page with columns + table keeps doc-v1, all nested blockIds, and inline marks', async () => {
  const { db, cleanup } = setupDb()
  try {
    await db.create('/pages', { id: 'p1', title: 'Complex Page' })
    const initialDoc = buildComplexDoc()
    await db.writeContent('/pages/p1', makeEditorContentPayload('', initialDoc))

    await db.editContent('/pages/p1', {
      command: 'str_replace',
      old_str: 'Intro paragraph original',
      new_str: 'Intro paragraph updated',
    })

    const stored = await readEditorDocRecordAsync(db.tags.ensureDriver(), '/pages', 'p1')
    assert.equal(stored.format, 'doc-v1')
    assert.ok(stored.doc)

    // Top-level edited paragraph keeps its blockId and updated text
    assert.equal(editorNodeBlockId(stored.doc.content[0]), 'topp1111')
    assert.equal(stored.doc.content[0]?.content?.[0]?.text, 'Intro paragraph updated')

    // Columns & table subtrees are preserved 100% verbatim (all nested blockIds, marks, and attrs!)
    assert.deepEqual(stored.doc.content[1], initialDoc.content[1])
    assert.deepEqual(stored.doc.content[2], initialDoc.content[2])

    // Check every nested blockId is still indexed in editor_blocks
    const blockIds = new Set((await listEditorBlocksAsync(db.tags.ensureDriver(), '/pages', 'p1')).map((b) => b.blockId))
    for (const expectedId of collectAllBlockIds(initialDoc.content)) {
      assert.ok(blockIds.has(expectedId), `expected blockId ${expectedId} to remain in editor_blocks`)
    }
  } finally {
    cleanup()
  }
})

test('str_replace inside Column 1 preserves Column 1 blockId, edited paragraph blockId, and Column 2 untouched blockIds & marks', async () => {
  const { db, cleanup } = setupDb()
  try {
    await db.create('/pages', { id: 'p2', title: 'Columns Edit' })
    const initialDoc = buildComplexDoc()
    await db.writeContent('/pages/p2', makeEditorContentPayload('', initialDoc))

    await db.editContent('/pages/p2', {
      command: 'str_replace',
      old_str: 'Column one editable text',
      new_str: 'Column one revised text',
    })

    const stored = await readEditorDocRecordAsync(db.tags.ensureDriver(), '/pages', 'p2')
    assert.equal(stored.format, 'doc-v1')
    assert.ok(stored.doc)

    // Columns container & Column 1 & edited paragraph all preserve exact blockIds
    const colsLoc = findBlockLocation(stored.doc, 'cols1111')
    const col1Loc = findBlockLocation(stored.doc, 'col11111')
    const editedParaLoc = findBlockLocation(stored.doc, 'cp111111')
    const untouchedCol1ParaLoc = findBlockLocation(stored.doc, 'cp122222')
    const col2Loc = findBlockLocation(stored.doc, 'col22222')
    const col2ParaLoc = findBlockLocation(stored.doc, 'cp211111')

    assert.ok(colsLoc)
    assert.ok(col1Loc)
    assert.ok(editedParaLoc)
    assert.equal(editedParaLoc.node.content?.[0]?.text, 'Column one revised text')

    // Untouched sibling paragraph inside Column 1 keeps its blockId AND bold mark!
    assert.ok(untouchedCol1ParaLoc)
    assert.deepEqual(untouchedCol1ParaLoc.node, initialDoc.content[1]?.content?.[0]?.content?.[1])

    // Untouched Column 2 keeps its exact blockIds AND bold/link marks!
    assert.ok(col2Loc)
    assert.ok(col2ParaLoc)
    assert.deepEqual(col2Loc.node, initialDoc.content[1]?.content?.[1])

    // Untouched top-level table is also preserved verbatim
    assert.deepEqual(stored.doc.content[2], initialDoc.content[2])
  } finally {
    cleanup()
  }
})

test('str_replace inside a rich tableCell preserves cell blockId, cell attrs, paragraph blockId, and sibling cells verbatim', async () => {
  const { db, cleanup } = setupDb()
  try {
    await db.create('/pages', { id: 'p3', title: 'Table Edit' })
    const initialDoc = buildComplexDoc()
    await db.writeContent('/pages/p3', makeEditorContentPayload('', initialDoc))

    await db.editContent('/pages/p3', {
      command: 'str_replace',
      old_str: '12ms target',
      new_str: '5ms target',
    })

    const stored = await readEditorDocRecordAsync(db.tags.ensureDriver(), '/pages', 'p3')
    assert.equal(stored.format, 'doc-v1')
    assert.ok(stored.doc)

    const cellLoc = findBlockLocation(stored.doc, 'td222222')
    const paraLoc = findBlockLocation(stored.doc, 'tp444444')
    const siblingCellLoc = findBlockLocation(stored.doc, 'td111111')
    const headerRowLoc = findBlockLocation(stored.doc, 'tr111111')

    assert.ok(cellLoc)
    assert.equal(cellLoc.node.attrs?.background, '#fff7ed')
    assert.equal(cellLoc.node.attrs?.align, 'right')
    assert.deepEqual(cellLoc.node.attrs?.colwidth, [120])

    assert.ok(paraLoc)
    assert.equal(paraLoc.node.content?.[0]?.text, '5ms target')

    // Untouched sibling cell keeps blockId, background, colwidth, AND bold/link marks
    assert.ok(siblingCellLoc)
    assert.deepEqual(siblingCellLoc.node, initialDoc.content[2]?.content?.[1]?.content?.[0])
    assert.ok(headerRowLoc)
    assert.deepEqual(headerRowLoc.node, initialDoc.content[2]?.content?.[0])
  } finally {
    cleanup()
  }
})

test('find_replace, insert, and replace_lines keep doc-v1 and preserve nested blockIds & recordContentEdit after text', async () => {
  const { db, cleanup } = setupDb()
  try {
    await db.create('/pages', { id: 'p4', title: 'All Edit Commands' })
    const initialDoc = buildComplexDoc()
    await db.writeContent('/pages/p4', makeEditorContentPayload('', initialDoc))

    // find_replace
    await db.editContent('/pages/p4', {
      command: 'find_replace',
      old_str: 'Intro paragraph original',
      new_str: 'Intro via find_replace',
    })
    let stored = await readEditorDocRecordAsync(db.tags.ensureDriver(), '/pages', 'p4')
    assert.equal(stored.format, 'doc-v1')
    assert.deepEqual(stored.doc?.content[1], initialDoc.content[1])
    assert.deepEqual(stored.doc?.content[2], initialDoc.content[2])

    // insert at top shifts existing blocks down without losing any nested blockIds
    await db.editContent('/pages/p4', {
      command: 'insert',
      insert_line: 0,
      new_str: 'Inserted lead paragraph\n',
    })
    stored = await readEditorDocRecordAsync(db.tags.ensureDriver(), '/pages', 'p4')
    assert.equal(stored.format, 'doc-v1')
    assert.ok(stored.doc)
    assert.equal(stored.doc.content.length, 4)
    const allIds = collectAllBlockIds(stored.doc.content)
    assert.equal(new Set(allIds).size, allIds.length, 'all blockIds must remain globally unique')
    assert.deepEqual(findBlockLocation(stored.doc, 'cols1111')?.node, initialDoc.content[1])
    assert.deepEqual(findBlockLocation(stored.doc, 'tbl11111')?.node, initialDoc.content[2])

    // replace_lines on line 1 preserves remaining blocks
    await db.editContent('/pages/p4', {
      command: 'replace_lines',
      start_line: 1,
      end_line: 1,
      new_str: 'Replaced lead paragraph',
    })
    stored = await readEditorDocRecordAsync(db.tags.ensureDriver(), '/pages', 'p4')
    assert.equal(stored.format, 'doc-v1')
    assert.ok(stored.doc)
    assert.equal(stored.doc.content[0]?.content?.[0]?.text, 'Replaced lead paragraph')
    assert.deepEqual(findBlockLocation(stored.doc, 'cols1111')?.node, initialDoc.content[1])
    assert.deepEqual(findBlockLocation(stored.doc, 'tbl11111')?.node, initialDoc.content[2])

    // Verify executeEditContent passes non-empty Markdown `after` to recordContentEdit even on lazy empty-body write
    const recorded: Array<{ before: string; after: string }> = []
    const hostStub: DocAssetEditHost = {
      collection: (p) => db.collection(p),
      content: (p) => db.content(p),
      writeContent: async (p, v, expectedVersion, opts) => {
        const res = await db.writeContent(p, v, expectedVersion, opts)
        return res
      },
      contentTitle: async () => 'All Edit Commands',
      assertLiveRecordAsync: async () => {},
      tags: db.tags,
      assets: db.assets,
      recordContentEdit: async (_path, before, after) => {
        recorded.push({ before, after })
      },
    }
    await executeEditContent(hostStub, '/pages/p4', {
      command: 'str_replace',
      old_str: 'Replaced lead paragraph',
      new_str: 'Final lead paragraph',
    })
    assert.equal(recorded.length, 1)
    assert.ok(recorded[0]!.after.includes('Final lead paragraph'))
  } finally {
    cleanup()
  }
})

test('executeEditDoc gives actionable guidance when doc is not referenced', async () => {
  const spec = {
    path: '/pages',
    get: async () => ({ id: 'p1', title: 'Page 1' }),
  } as unknown as CollectionSpec

  const host = {
    collection: (pathOrId: string) => (pathOrId === '/pages' ? spec : undefined),
    assertLiveRecordAsync: async () => {},
    tags: {
      recordBannerAsync: async () => '',
      listedAttachmentNamesAsync: async () => [],
    },
  } as unknown as DocAssetEditHost

  await assert.rejects(
    () => executeEditDoc(host, '/pages/p1', { command: 'write', name: 'missing.jsx', value: 'export default () => null' }),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.match(err.message, /doc not referenced: missing\.jsx/)
      assert.match(err.message, /db_file write only overwrites files already referenced by the record/)
      assert.match(err.message, /db_file command=view/)
      return true
    },
  )
})
