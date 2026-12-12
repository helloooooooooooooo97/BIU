import { describe, test } from 'vitest'
import assert from 'node:assert/strict'
import fc from 'fast-check'
import * as Y from 'yjs'
import { editorSchema } from '@biu/type-file-system/editor-schema'
import {
  normalizeEditorDoc,
  type EditorDoc,
  type EditorMark,
  type EditorNode,
} from '@biu/type-file-system/editor-doc'
import {
  YJS_DOC_FIELD,
  applyBlockMutationToYDoc,
  deduplicateYDocBlockIds,
  editorDocToYDoc,
  reconcileEditorDocIntoYDoc,
  yDocToEditorDoc,
} from './yjs-doc-codec.ts'

function assertSchemaEquivalent(actual: EditorDoc, expected: EditorDoc) {
  const pmActual = editorSchema.nodeFromJSON(actual)
  pmActual.check()
  const pmExpected = editorSchema.nodeFromJSON(expected)
  pmExpected.check()
  assert.ok(
    pmActual.eq(pmExpected),
    `Docs not schema-equivalent.\nActual:   ${JSON.stringify(actual)}\nExpected: ${JSON.stringify(expected)}`,
  )
}

function collectYDocBlockIds(ydoc: Y.Doc): Array<{ type: string; blockId: string; id?: string }> {
  const out: Array<{ type: string; blockId: string; id?: string }> = []
  const walk = (container: Y.XmlFragment) => {
    for (const child of container.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue
      const spec = editorSchema.nodes[child.nodeName]?.spec
      if (spec?.attrs && 'blockId' in spec.attrs) {
        const entry: { type: string; blockId: string; id?: string } = {
          type: child.nodeName,
          blockId: String(child.getAttribute('blockId') ?? ''),
        }
        if (child.nodeName === 'editorBlock') {
          entry.id = String(child.getAttribute('id') ?? '')
        }
        out.push(entry)
      }
      if (child.length > 0) walk(child)
    }
  }
  walk(ydoc.getXmlFragment(YJS_DOC_FIELD))
  return out
}

// --- fast-check generators for arbitrary schema-valid nested EditorDocs ---

const arbBlockId = fc.stringMatching(/^[a-z0-9]{8}$/)
const arbSafeText = fc.string({ minLength: 1, maxLength: 24 }).filter((s) => s.length > 0)

const arbMarks: fc.Arbitrary<EditorMark[] | undefined> = fc.oneof(
  fc.constant(undefined),
  fc.constant([{ type: 'code' }] as EditorMark[]),
  fc
    .subarray(
      [
        { type: 'bold' } as EditorMark,
        { type: 'italic' } as EditorMark,
        { type: 'strike' } as EditorMark,
        { type: 'underline' } as EditorMark,
        { type: 'textStyle', attrs: { color: '#ef4444' } } as EditorMark,
        { type: 'highlight', attrs: { color: '#fef08a' } } as EditorMark,
        {
          type: 'link',
          attrs: {
            href: 'https://example.com',
            target: '_blank',
            rel: 'noopener noreferrer nofollow',
            class: null,
            title: null,
          },
        } as EditorMark,
      ],
      { minLength: 1, maxLength: 3 },
    ),
)

const arbInlineNode: fc.Arbitrary<EditorNode> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ text: arbSafeText, marks: arbMarks }).map(({ text, marks }) => (marks ? { type: 'text', text, marks } : { type: 'text', text })) },
  { weight: 1, arbitrary: fc.constant({ type: 'hardBreak' }) },
  { weight: 1, arbitrary: fc.record({ latex: fc.string({ maxLength: 12 }) }).map(({ latex }) => ({ type: 'inlineMath', attrs: { latex } })) },
  {
    weight: 1,
    arbitrary: fc.record({ id: arbBlockId, label: fc.string({ minLength: 1, maxLength: 10 }) }).map(({ id, label }) => ({
      type: 'mention',
      attrs: { id, label, mentionSuggestionChar: '@' },
    })),
  },
)

const arbParagraph: fc.Arbitrary<EditorNode> = fc
  .record({
    blockId: arbBlockId,
    content: fc.array(arbInlineNode, { minLength: 0, maxLength: 4 }),
  })
  .map(({ blockId, content }) =>
    content.length > 0
      ? { type: 'paragraph', attrs: { blockId }, content }
      : { type: 'paragraph', attrs: { blockId } },
  )

const arbLeafBlock: fc.Arbitrary<EditorNode> = fc.oneof(
  arbParagraph,
  fc
    .record({
      blockId: arbBlockId,
      level: fc.integer({ min: 1, max: 6 }),
      content: fc.array(arbInlineNode, { minLength: 0, maxLength: 3 }),
    })
    .map(({ blockId, level, content }) =>
      content.length > 0
        ? { type: 'heading', attrs: { blockId, level }, content }
        : { type: 'heading', attrs: { blockId, level } },
    ),
  arbBlockId.map((blockId) => ({ type: 'horizontalRule', attrs: { blockId } })),
  fc
    .record({
      blockId: arbBlockId,
      language: fc.constantFrom(null, 'ts', 'python', 'sql'),
      code: fc.string({ maxLength: 24 }),
    })
    .map(({ blockId, language, code }) =>
      code.length > 0
        ? { type: 'codeBlock', attrs: { blockId, language }, content: [{ type: 'text', text: code }] }
        : { type: 'codeBlock', attrs: { blockId, language } },
    ),
  fc
    .record({
      blockId: arbBlockId,
      src: fc.constantFrom('/api/db/file/a.png', null),
      align: fc.constantFrom('left', 'center', 'right'),
    })
    .map(({ blockId, src, align }) => ({
      type: 'image',
      attrs: { blockId, src, alt: null, title: null, width: null, height: null, align },
    })),
  fc
    .record({ blockId: arbBlockId, latex: fc.string({ maxLength: 16 }) })
    .map(({ blockId, latex }) => ({ type: 'blockMath', attrs: { blockId, latex } })),
  fc
    .record({
      blockId: arbBlockId,
      kind: fc.constantFrom('card', 'board', 'chart'),
      plugin: fc.constantFrom('', 'core-board'),
      title: fc.string({ maxLength: 12 }),
      count: fc.integer({ min: 0, max: 100 }),
    })
    .map(({ blockId, kind, plugin, title, count }) => ({
      type: 'editorBlock',
      attrs: { blockId, id: blockId, kind, plugin, data: { title, count } },
    })),
)

function arbBlock(depth: number): fc.Arbitrary<EditorNode> {
  if (depth <= 0) return arbLeafBlock
  const childBlock = arbBlock(depth - 1)
  return fc.oneof(
    { weight: 5, arbitrary: arbLeafBlock },
    {
      weight: 2,
      arbitrary: fc
        .record({
          blockId: arbBlockId,
          content: fc.array(childBlock, { minLength: 1, maxLength: 2 }),
        })
        .map(({ blockId, content }) => ({ type: 'blockquote', attrs: { blockId }, content })),
    },
    {
      weight: 2,
      arbitrary: fc
        .record({
          listType: fc.constantFrom('bulletList', 'orderedList'),
          blockId: arbBlockId,
          items: fc.array(
            fc.record({
              blockId: arbBlockId,
              first: arbParagraph,
              extra: fc.array(childBlock, { minLength: 0, maxLength: 1 }),
            }),
            { minLength: 1, maxLength: 2 },
          ),
        })
        .map(({ listType, blockId, items }) => ({
          type: listType,
          attrs: listType === 'orderedList' ? { blockId, start: 1, type: null } : { blockId },
          content: items.map((item) => ({
            type: 'listItem',
            attrs: { blockId: item.blockId },
            content: [item.first, ...item.extra],
          })),
        })),
    },
    {
      weight: 2,
      arbitrary: fc
        .record({
          blockId: arbBlockId,
          cols: fc.array(
            fc.record({
              blockId: arbBlockId,
              content: fc.array(childBlock, { minLength: 1, maxLength: 2 }),
            }),
            { minLength: 1, maxLength: 2 },
          ),
        })
        .map(({ blockId, cols }) => ({
          type: 'columns',
          attrs: { blockId, ratios: cols.map(() => 1) },
          content: cols.map((col) => ({
            type: 'column',
            attrs: { blockId: col.blockId },
            content: col.content,
          })),
        })),
    },
    {
      weight: 1,
      arbitrary: fc
        .record({
          blockId: arbBlockId,
          rows: fc.array(
            fc.record({
              blockId: arbBlockId,
              cells: fc.array(
                fc.record({
                  cellType: fc.constantFrom('tableCell', 'tableHeader'),
                  blockId: arbBlockId,
                  content: fc.array(arbLeafBlock, { minLength: 1, maxLength: 2 }),
                }),
                { minLength: 1, maxLength: 2 },
              ),
            }),
            { minLength: 1, maxLength: 2 },
          ),
        })
        .map(({ blockId, rows }) => ({
          type: 'table',
          attrs: { blockId },
          content: rows.map((row) => ({
            type: 'tableRow',
            attrs: { blockId: row.blockId },
            content: row.cells.map((cell) => ({
              type: cell.cellType,
              attrs: { blockId: cell.blockId, colspan: 1, rowspan: 1, colwidth: null, align: null, background: null },
              content: cell.content,
            })),
          })),
        })),
    },
    {
      weight: 1,
      arbitrary: fc
        .record({
          blockId: arbBlockId,
          cells: fc.array(fc.array(arbLeafBlock, { minLength: 1, maxLength: 2 }), { minLength: 1, maxLength: 2 }),
        })
        .map(({ blockId, cells }) => ({
          type: 'slide',
          attrs: { blockId, layout: 'split', title: 'S', bg: '' },
          content: cells.map((content) => ({ type: 'slideCell', content })),
        })),
    },
  )
}

const arbEditorDoc: fc.Arbitrary<EditorDoc> = fc
  .array(arbBlock(2), { minLength: 1, maxLength: 6 })
  .map((content) => normalizeEditorDoc({ type: 'doc', content }).doc)

describe('yjs-doc-codec', () => {
  test('uses default XmlFragment field and random non-zero clientID', () => {
    assert.equal(YJS_DOC_FIELD, 'default')
    const emptyYdoc = new Y.Doc({ gc: true })
    assert.deepEqual(yDocToEditorDoc(emptyYdoc), { type: 'doc', content: [] })
    emptyYdoc.destroy()

    const y1 = editorDocToYDoc({ type: 'doc', content: [] })
    const y2 = editorDocToYDoc({ type: 'doc', content: [] })
    assert.notEqual(y1.clientID, 0)
    assert.notEqual(y2.clientID, 0)
    assert.notEqual(y1.clientID, y2.clientID)

    // Empty doc auto-fills a single empty paragraph to satisfy doc: block+
    const out = yDocToEditorDoc(y1)
    assert.equal(out.content.length, 1)
    assert.equal(out.content[0]!.type, 'paragraph')
    assert.ok(String(out.content[0]!.attrs?.blockId ?? '').length >= 6)
    editorSchema.nodeFromJSON(out).check()
    y1.destroy()
    y2.destroy()
  })

  test('round-trips full rich document covering all node and mark types across Yjs binary encoding', () => {
    const richDoc: EditorDoc = normalizeEditorDoc({
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { blockId: 'hd000001', level: 2 },
          content: [
            { type: 'text', text: 'Title ', marks: [{ type: 'bold' }, { type: 'italic' }] },
            { type: 'inlineMath', attrs: { latex: 'E=mc^2' } },
            { type: 'mention', attrs: { id: 'u1', label: 'Alice', mentionSuggestionChar: '@' } },
          ],
        },
        {
          type: 'paragraph',
          attrs: { blockId: 'pa000002' },
          content: [
            {
              type: 'text',
              text: 'Link',
              marks: [{ type: 'link', attrs: { href: 'https://biu.dev', target: '_blank' } }, { type: 'underline' }],
            },
            { type: 'hardBreak' },
            { type: 'text', text: 'code', marks: [{ type: 'code' }] },
            { type: 'text', text: ' hi', marks: [{ type: 'strike' }, { type: 'highlight', attrs: { color: '#ff0' } }, { type: 'textStyle', attrs: { color: '#333' } }] },
          ],
        },
        {
          type: 'blockquote',
          attrs: { blockId: 'bq000003' },
          content: [{ type: 'paragraph', attrs: { blockId: 'bq000004' }, content: [{ type: 'text', text: 'Quote' }] }],
        },
        {
          type: 'bulletList',
          attrs: { blockId: 'bl000005' },
          content: [
            {
              type: 'listItem',
              attrs: { blockId: 'li000006' },
              content: [{ type: 'paragraph', attrs: { blockId: 'lp000007' }, content: [{ type: 'text', text: 'Item 1' }] }],
            },
          ],
        },
        {
          type: 'orderedList',
          attrs: { blockId: 'ol000008', start: 3, type: null },
          content: [
            {
              type: 'listItem',
              attrs: { blockId: 'li000009' },
              content: [{ type: 'paragraph', attrs: { blockId: 'lp000010' }, content: [{ type: 'text', text: 'Step 3' }] }],
            },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { blockId: 'cb000011', language: 'ts' },
          content: [{ type: 'text', text: 'const x = 1' }],
        },
        { type: 'horizontalRule', attrs: { blockId: 'hr000012' } },
        {
          type: 'image',
          attrs: { blockId: 'im000013', src: '/api/db/file/pic.png', alt: 'pic', width: 320, align: 'center' },
        },
        { type: 'blockMath', attrs: { blockId: 'bm000014', latex: '\\sum_{i=1}^n i' } },
        {
          type: 'table',
          attrs: { blockId: 'tb000015' },
          content: [
            {
              type: 'tableRow',
              attrs: { blockId: 'tr000016' },
              content: [
                {
                  type: 'tableHeader',
                  attrs: { blockId: 'th000017' },
                  content: [{ type: 'paragraph', attrs: { blockId: 'tp000018' }, content: [{ type: 'text', text: 'H1' }] }],
                },
                {
                  type: 'tableCell',
                  attrs: { blockId: 'tc000019' },
                  content: [{ type: 'paragraph', attrs: { blockId: 'tp000020' }, content: [{ type: 'text', text: 'C1' }] }],
                },
              ],
            },
          ],
        },
        {
          type: 'columns',
          attrs: { blockId: 'cs000021', ratios: [1, 2] },
          content: [
            {
              type: 'column',
              attrs: { blockId: 'cl000022' },
              content: [{ type: 'paragraph', attrs: { blockId: 'cp000023' }, content: [{ type: 'text', text: 'Left' }] }],
            },
            {
              type: 'column',
              attrs: { blockId: 'cl000024' },
              content: [{ type: 'paragraph', attrs: { blockId: 'cp000025' }, content: [{ type: 'text', text: 'Right' }] }],
            },
          ],
        },
        {
          type: 'slide',
          attrs: { blockId: 'sl000026', layout: 'split', title: 'Deck', bg: '#fff' },
          content: [
            {
              type: 'slideCell',
              content: [{ type: 'paragraph', attrs: { blockId: 'sp000027' }, content: [{ type: 'text', text: 'Slide 1' }] }],
            },
          ],
        },
        {
          type: 'editorBlock',
          attrs: {
            blockId: 'eb000028',
            id: 'eb000028',
            kind: 'card',
            plugin: 'core-card',
            data: { title: 'Card', nested: [1, 2, { ok: true }] },
          },
        },
      ],
    }).doc

    const ydoc = editorDocToYDoc(richDoc)
    const encoded = Y.encodeStateAsUpdate(ydoc)
    const replica = new Y.Doc({ gc: true })
    Y.applyUpdate(replica, encoded)

    const restored = yDocToEditorDoc(replica)
    assertSchemaEquivalent(restored, richDoc)
    ydoc.destroy()
    replica.destroy()
  })

  test('reconcileEditorDocIntoYDoc preserves untouched blocks CRDT identity and merges concurrently', () => {
    const baseDoc: EditorDoc = {
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { blockId: 'blk00001' }, content: [{ type: 'text', text: 'Alpha' }] },
        { type: 'paragraph', attrs: { blockId: 'blk00002' }, content: [{ type: 'text', text: 'Beta' }] },
        {
          type: 'editorBlock',
          attrs: { blockId: 'blk00003', id: 'blk00003', kind: 'card', plugin: '', data: { v: 1 } },
        },
      ],
    }

    const serverYdoc = editorDocToYDoc(baseDoc)
    const clientYdoc = new Y.Doc({ gc: true })
    Y.applyUpdate(clientYdoc, Y.encodeStateAsUpdate(serverYdoc))

    // No-op reconciliation produces no update even with object attrs (`data: { v: 1 }`)
    const noopRes = reconcileEditorDocIntoYDoc(serverYdoc, baseDoc, 'server')
    assert.equal(noopRes.changed, false)
    assert.equal(noopRes.update, null)

    const frag = serverYdoc.getXmlFragment(YJS_DOC_FIELD)
    const origEl0 = frag.get(0)
    const origEl1 = frag.get(1)
    const origEl2 = frag.get(2)

    // Client concurrently edits block 1 (Alpha -> Alpha!)
    const clientUpdates: Uint8Array[] = []
    clientYdoc.on('update', (u) => clientUpdates.push(u))
    clientYdoc.transact(() => {
      const p0 = clientYdoc.getXmlFragment(YJS_DOC_FIELD).get(0) as Y.XmlElement
      const ytext = p0.get(0) as Y.XmlText
      ytext.insert(ytext.length, '!')
    }, 'client')

    // Server reconciles an edit to block 2 only (Beta -> Beta Updated)
    const serverTarget: EditorDoc = {
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { blockId: 'blk00001' }, content: [{ type: 'text', text: 'Alpha' }] },
        { type: 'paragraph', attrs: { blockId: 'blk00002' }, content: [{ type: 'text', text: 'Beta Updated' }] },
        {
          type: 'editorBlock',
          attrs: { blockId: 'blk00003', id: 'blk00003', kind: 'card', plugin: '', data: { v: 1 } },
        },
      ],
    }
    const serverRes = reconcileEditorDocIntoYDoc(serverYdoc, serverTarget, 'server')
    assert.equal(serverRes.changed, true)
    assert.ok(serverRes.update && serverRes.update.byteLength > 0)

    // Untouched sibling Y.XmlElement identities are preserved in place
    assert.equal(frag.get(0), origEl0)
    assert.equal(frag.get(1), origEl1)
    assert.equal(frag.get(2), origEl2)

    // Exchange concurrent updates -> both edits survive and converge identically
    Y.applyUpdate(clientYdoc, serverRes.update!)
    for (const u of clientUpdates) Y.applyUpdate(serverYdoc, u)

    const finalServer = yDocToEditorDoc(serverYdoc)
    const finalClient = yDocToEditorDoc(clientYdoc)
    assertSchemaEquivalent(finalServer, finalClient)
    assert.equal(finalServer.content[0]!.content?.[0]?.text, 'Alpha!')
    assert.equal(finalServer.content[1]!.content?.[0]?.text, 'Beta Updated')

    serverYdoc.destroy()
    clientYdoc.destroy()
  })

  test('reconcileEditorDocIntoYDoc handles insert, delete, reorder (LIS), and type change cleanly', () => {
    const doc1: EditorDoc = {
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { blockId: 'aaaaaaaa' }, content: [{ type: 'text', text: 'A' }] },
        { type: 'paragraph', attrs: { blockId: 'bbbbbbbb' }, content: [{ type: 'text', text: 'B' }] },
        { type: 'paragraph', attrs: { blockId: 'cccccccc' }, content: [{ type: 'text', text: 'C' }] },
      ],
    }
    const ydoc = editorDocToYDoc(doc1)
    const frag = ydoc.getXmlFragment(YJS_DOC_FIELD)
    const refB = frag.get(1)
    const refC = frag.get(2)

    // Move A to the end and insert D -> B and C are in the LIS so they stay untouched
    const doc2: EditorDoc = {
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { blockId: 'bbbbbbbb' }, content: [{ type: 'text', text: 'B' }] },
        { type: 'paragraph', attrs: { blockId: 'dddddddd' }, content: [{ type: 'text', text: 'D' }] },
        { type: 'paragraph', attrs: { blockId: 'cccccccc' }, content: [{ type: 'text', text: 'C' }] },
        { type: 'heading', attrs: { blockId: 'aaaaaaaa', level: 1 }, content: [{ type: 'text', text: 'A heading' }] },
      ],
    }
    const res = reconcileEditorDocIntoYDoc(ydoc, doc2, 'server')
    assert.equal(res.changed, true)
    assert.ok(res.update)
    assert.equal(frag.get(0), refB)
    assert.equal(frag.get(2), refC)
    assertSchemaEquivalent(yDocToEditorDoc(ydoc), doc2)
    ydoc.destroy()
  })

  test('applyBlockMutationToYDoc protects non-empty containers (column/slideCell/listItem/tableCell)', () => {
    const initial: EditorDoc = {
      type: 'doc',
      content: [
        {
          type: 'columns',
          attrs: { blockId: 'cs111111', ratios: [1, 1] },
          content: [
            {
              type: 'column',
              attrs: { blockId: 'cl111111' },
              content: [{ type: 'paragraph', attrs: { blockId: 'cp111111' }, content: [{ type: 'text', text: 'Keep' }] }],
            },
            {
              type: 'column',
              attrs: { blockId: 'cl222222' },
              content: [{ type: 'paragraph', attrs: { blockId: 'cp222222' }, content: [{ type: 'text', text: 'Delete me' }] }],
            },
          ],
        },
      ],
    }

    const ydoc = editorDocToYDoc(initial)
    // Simulate an agent removing the last child inside column 2, slideCell, tableCell, and listItem
    const mutated: EditorDoc = {
      type: 'doc',
      content: [
        {
          type: 'columns',
          attrs: { blockId: 'cs111111', ratios: [1, 1] },
          content: [
            {
              type: 'column',
              attrs: { blockId: 'cl111111' },
              content: [{ type: 'paragraph', attrs: { blockId: 'cp111111' }, content: [{ type: 'text', text: 'Keep' }] }],
            },
            {
              type: 'column',
              attrs: { blockId: 'cl222222' },
              content: [],
            },
          ],
        },
        {
          type: 'slide',
          attrs: { blockId: 'sl111111', layout: 'split', title: '', bg: '' },
          content: [{ type: 'slideCell', content: [] }],
        },
        {
          type: 'bulletList',
          attrs: { blockId: 'bl111111' },
          content: [{ type: 'listItem', attrs: { blockId: 'li111111' }, content: [] }],
        },
        {
          type: 'table',
          attrs: { blockId: 'tb111111' },
          content: [
            {
              type: 'tableRow',
              attrs: { blockId: 'tr111111' },
              content: [{ type: 'tableCell', attrs: { blockId: 'tc111111' }, content: [] }],
            },
          ],
        },
      ],
    }

    const res = applyBlockMutationToYDoc(ydoc, mutated, 'agent')
    assert.equal(res.changed, true)
    assert.ok(res.update)
    const out = yDocToEditorDoc(ydoc)
    editorSchema.nodeFromJSON(out).check()
    // Column 2 must have an auto-filled paragraph
    assert.equal(out.content[0]!.content?.[1]?.content?.length, 1)
    assert.equal(out.content[0]!.content?.[1]?.content?.[0]?.type, 'paragraph')
    // slideCell, listItem, tableCell must all be non-empty
    assert.equal(out.content[1]!.content?.[0]?.content?.[0]?.type, 'paragraph')
    assert.equal(out.content[2]!.content?.[0]?.content?.[0]?.type, 'paragraph')
    assert.equal(out.content[3]!.content?.[0]?.content?.[0]?.content?.[0]?.type, 'paragraph')
    ydoc.destroy()
  })

  test('deduplicateYDocBlockIds keeps first occurrence, syncs editorBlock id===blockId, and is idempotent', () => {
    const ydoc = new Y.Doc({ gc: true })
    const frag = ydoc.getXmlFragment(YJS_DOC_FIELD)
    ydoc.transact(() => {
      const p1 = new Y.XmlElement('paragraph')
      p1.setAttribute('blockId', 'dup00001')
      const t1 = new Y.XmlText()
      t1.insert(0, 'First')
      p1.insert(0, [t1])

      const p2 = new Y.XmlElement('paragraph')
      p2.setAttribute('blockId', 'dup00001')
      const t2 = new Y.XmlText()
      t2.insert(0, 'Second')
      p2.insert(0, [t2])

      const eb1 = new Y.XmlElement('editorBlock')
      eb1.setAttribute('blockId', 'ebdup001')
      eb1.setAttribute('id', 'ebdup001')
      eb1.setAttribute('kind', 'card')
      eb1.setAttribute('plugin', '')
      eb1.setAttribute('data', {} as unknown as string)

      const eb2 = new Y.XmlElement('editorBlock')
      eb2.setAttribute('blockId', 'ebdup001')
      eb2.setAttribute('id', 'ebdup001')
      eb2.setAttribute('kind', 'card')
      eb2.setAttribute('plugin', '')
      eb2.setAttribute('data', {} as unknown as string)

      const ebMismatch = new Y.XmlElement('editorBlock')
      ebMismatch.setAttribute('blockId', '')
      ebMismatch.setAttribute('id', 'ebonly02')
      ebMismatch.setAttribute('kind', 'card')
      ebMismatch.setAttribute('plugin', '')
      ebMismatch.setAttribute('data', {} as unknown as string)

      frag.insert(0, [p1, p2, eb1, eb2, ebMismatch])
    })

    const res1 = deduplicateYDocBlockIds(ydoc)
    assert.equal(res1.changed, true)
    assert.equal(res1.reassigned, 2)
    assert.ok(res1.update && res1.update.byteLength > 0)

    const ids = collectYDocBlockIds(ydoc)
    assert.equal(ids[0]!.blockId, 'dup00001')
    assert.notEqual(ids[1]!.blockId, 'dup00001')
    assert.equal(ids[2]!.blockId, 'ebdup001')
    assert.equal(ids[2]!.id, 'ebdup001')
    assert.notEqual(ids[3]!.blockId, 'ebdup001')
    assert.equal(ids[3]!.id, ids[3]!.blockId)
    assert.equal(ids[4]!.blockId, 'ebonly02')
    assert.equal(ids[4]!.id, 'ebonly02')
    assert.equal(new Set(ids.map((i) => i.blockId)).size, ids.length)

    // Strictly idempotent on second call
    const res2 = deduplicateYDocBlockIds(ydoc)
    assert.equal(res2.changed, false)
    assert.equal(res2.reassigned, 0)
    assert.equal(res2.update, null)
    ydoc.destroy()
  })

  test('property: arbitrary nested EditorDoc round-trips with schema validity and structural equivalence', () => {
    fc.assert(
      fc.property(arbEditorDoc, (doc) => {
        const ydoc = editorDocToYDoc(doc)
        try {
          const decoded = yDocToEditorDoc(ydoc)
          assertSchemaEquivalent(decoded, doc)

          // Second round-trip through binary update must produce identical structure
          const ydoc2 = new Y.Doc({ gc: true })
          try {
            Y.applyUpdate(ydoc2, Y.encodeStateAsUpdate(ydoc))
            const decoded2 = yDocToEditorDoc(ydoc2)
            assert.deepEqual(decoded2, decoded)
          } finally {
            ydoc2.destroy()
          }
        } finally {
          ydoc.destroy()
        }
      }),
      { numRuns: 50 },
    )
  })

  test('property: reconcileEditorDocIntoYDoc preserves untouched blocks and emits convergent delta', () => {
    fc.assert(
      fc.property(
        arbEditorDoc,
        fc.array(arbLeafBlock, { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 0, max: 10 }),
        (docA, extraBlocks, mutateSeed) => {
          const ydoc = editorDocToYDoc(docA)
          const replica = new Y.Doc({ gc: true })
          try {
            Y.applyUpdate(replica, Y.encodeStateAsUpdate(ydoc))
            const frag = ydoc.getXmlFragment(YJS_DOC_FIELD)
            const origByBlockId = new Map<string, Y.XmlElement>()
            for (const child of frag.toArray()) {
              if (child instanceof Y.XmlElement) {
                const bid = String(child.getAttribute('blockId') ?? '')
                if (bid) origByBlockId.set(bid, child)
              }
            }

            // Build docB keeping some blocks from docA untouched, inserting extraBlocks, maybe removing one
            const kept = docA.content.filter((_, i) => i === 0 || (i + mutateSeed) % 2 === 0)
            const rawNext: EditorDoc = normalizeEditorDoc({
              type: 'doc',
              content: [...kept, ...extraBlocks],
            }).doc

            const res = reconcileEditorDocIntoYDoc(ydoc, rawNext, 'server')
            if (res.changed) {
              assert.ok(res.update && res.update.byteLength > 0)
              Y.applyUpdate(replica, res.update!)
            }

            assertSchemaEquivalent(yDocToEditorDoc(ydoc), rawNext)
            assertSchemaEquivalent(yDocToEditorDoc(replica), rawNext)

            // Every block kept in-order from docA must keep the exact same Y.XmlElement reference
            const keptIds = new Set(kept.map((n) => String(n.attrs?.blockId ?? '')))
            for (const child of frag.toArray()) {
              if (child instanceof Y.XmlElement) {
                const bid = String(child.getAttribute('blockId') ?? '')
                if (keptIds.has(bid) && origByBlockId.has(bid)) {
                  assert.equal(child, origByBlockId.get(bid))
                }
              }
            }
          } finally {
            ydoc.destroy()
            replica.destroy()
          }
        },
      ),
      { numRuns: 40 },
    )
  })

  test('property: deduplicateYDocBlockIds preserves first occurrence and is strictly idempotent', () => {
    fc.assert(
      fc.property(arbEditorDoc, fc.integer({ min: 0, max: 5 }), (doc, dupIdx) => {
        const ydoc = editorDocToYDoc(doc)
        try {
          const allEls: Y.XmlElement[] = []
          const collect = (c: Y.XmlFragment) => {
            for (const ch of c.toArray()) {
              if (!(ch instanceof Y.XmlElement)) continue
              const spec = editorSchema.nodes[ch.nodeName]?.spec
              if (spec?.attrs && 'blockId' in spec.attrs) allEls.push(ch)
              if (ch.length > 0) collect(ch)
            }
          }
          collect(ydoc.getXmlFragment(YJS_DOC_FIELD))
          if (allEls.length < 2) return

          const srcIdx = dupIdx % (allEls.length - 1)
          const dupId = String(allEls[srcIdx]!.getAttribute('blockId') ?? '')
          // Force subsequent elements to collide with `dupId`
          ydoc.transact(() => {
            for (let i = srcIdx + 1; i < allEls.length; i += 2) {
              allEls[i]!.setAttribute('blockId', dupId)
              if (allEls[i]!.nodeName === 'editorBlock') {
                allEls[i]!.setAttribute('id', dupId)
              }
            }
          })

          const first = deduplicateYDocBlockIds(ydoc)
          assert.equal(first.changed, true)
          assert.ok(first.reassigned >= 1)
          assert.ok(first.update && first.update.byteLength > 0)

          // First occurrence of dupId must remain intact
          assert.equal(allEls[srcIdx]!.getAttribute('blockId'), dupId)

          // Every blockId in the doc must now be unique & non-empty, and editorBlock id === blockId
          const finalIds = collectYDocBlockIds(ydoc)
          assert.equal(new Set(finalIds.map((x) => x.blockId)).size, finalIds.length)
          for (const item of finalIds) {
            assert.ok(item.blockId.length > 0)
            if (item.type === 'editorBlock') {
              assert.equal(item.id, item.blockId)
            }
          }

          // Second call must be a strict no-op
          const second = deduplicateYDocBlockIds(ydoc)
          assert.equal(second.changed, false)
          assert.equal(second.reassigned, 0)
          assert.equal(second.update, null)
        } finally {
          ydoc.destroy()
        }
      }),
      { numRuns: 40 },
    )
  })

  test('editorDocToYDoc repairs legacy flat orderedList/bulletList/blockquote/table without losing text', () => {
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
              text: '1. **条目一**：含 `code1`\n2. **条目二**：含 `code2`',
            },
          ],
        },
        {
          type: 'bulletList',
          attrs: { blockId: '5c36520e' },
          content: [
            {
              type: 'text',
              text: '- `a.ts`：修改一\n- `b.ts`：修改二',
            },
          ],
        },
        {
          type: 'blockquote',
          attrs: { blockId: 'bq222222' },
          content: [{ type: 'text', text: '> 重要说明' }],
        },
      ],
    }

    const ydoc = editorDocToYDoc(legacyDoc)
    try {
      const decoded = yDocToEditorDoc(ydoc)
      editorSchema.nodeFromJSON(decoded).check()

      const ol = decoded.content[1]!
      assert.equal(ol.type, 'orderedList')
      assert.equal(ol.attrs?.blockId, '6d8172ec')
      assert.equal(ol.content?.length, 2)
      assert.equal(ol.content?.[0]?.type, 'listItem')
      assert.ok(ol.content?.[0]?.content?.[0]?.content?.some((n) => n.text === '条目一' && n.marks?.[0]?.type === 'bold'))
      assert.ok(ol.content?.[1]?.content?.[0]?.content?.some((n) => n.text === 'code2' && n.marks?.[0]?.type === 'code'))

      const ul = decoded.content[2]!
      assert.equal(ul.type, 'bulletList')
      assert.equal(ul.attrs?.blockId, '5c36520e')
      assert.equal(ul.content?.length, 2)
      assert.ok(ul.content?.[0]?.content?.[0]?.content?.some((n) => n.text === 'a.ts'))

      const bq = decoded.content[3]!
      assert.equal(bq.type, 'blockquote')
      assert.equal(bq.attrs?.blockId, 'bq222222')
      assert.equal(bq.content?.[0]?.content?.[0]?.text, '重要说明')
    } finally {
      ydoc.destroy()
    }
  })
})
