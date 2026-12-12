import assert from 'node:assert/strict'
import fc from 'fast-check'
import { afterEach, describe, test } from 'vitest'
import { Editor } from '@tiptap/core'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import {
  ADDRESSABLE_BLOCK_TYPES,
  applyEditorDocPatch,
  cloneEditorNode,
  computeEditorDocPatch,
  editorNodeBlockId,
  isEditorBlockId,
  mergeEditorDocs,
  normalizeEditorDoc,
  parseMarkdownBlocks,
  sanitizeTextblockChildren,
  stableNodeJson,
  type EditorDoc,
  type EditorNode,
} from '@biu/type-file-system/editor-doc'
import { createPageBlockId } from '../page-block-fence.ts'
import {
  assignTopLevelBlockIds,
  editorDocSignatureIncremental,
  encodeBlankParagraphsForParse,
  getBlockIdCounts,
  serializePmDocIncremental,
  stripBlockIdStamps,
} from './block-id.ts'
import {
  assertEditorInvariants,
  createInvariantCheckerExtension,
  invariantCheckerPluginKey,
  type InvariantCheckOptions,
} from './invariant-checker.ts'
import { recordEditorExtensions } from './kit.ts'
import { SLIDE_LAYOUTS, type SlideLayout } from './slide-md.ts'

// ---------------------------------------------------------------------------
// Shared AST inspection helpers
// ---------------------------------------------------------------------------

const BLOCK_LEVEL_NODE_TYPES = new Set([
  'image',
  'blockMath',
  'codeBlock',
  'editorBlock',
  'horizontalRule',
  'blockquote',
  'bulletList',
  'orderedList',
  'taskList',
  'table',
  'heading',
  'slide',
  'columns',
  'paragraph',
])

const TEXTBLOCK_NODE_TYPES = new Set(['paragraph', 'heading'])

const NON_EMPTY_DOC_CONTAINERS = new Set([
  'blockquote',
  'listItem',
  'taskItem',
  'tableCell',
  'tableHeader',
  'column',
  'slide',
  'slideCell',
])

function assertNormalizedEditorDocInvariants(doc: EditorDoc, label: string): void {
  assert.equal(doc.type, 'doc', `${label}: root type must be "doc"`)
  assert.ok(Array.isArray(doc.content), `${label}: root content must be an array`)

  const seenIds = new Set<string>()

  const walk = (node: EditorNode, isTop: boolean, path: string): void => {
    const addressable = isTop || ADDRESSABLE_BLOCK_TYPES.has(node.type)
    if (addressable) {
      const id = editorNodeBlockId(node)
      assert.ok(isEditorBlockId(id), `${label}: ${path} (${node.type}) missing valid blockId`)
      assert.equal(
        node.attrs?.blockId,
        id,
        `${label}: ${path} (${node.type}) attrs.blockId must match canonical id`,
      )
      if (node.type === 'editorBlock') {
        assert.equal(
          node.attrs?.id,
          node.attrs?.blockId,
          `${label}: ${path} editorBlock must have attrs.id === attrs.blockId`,
        )
      }
      assert.equal(
        seenIds.has(id),
        false,
        `${label}: duplicate blockId "${id}" at ${path} (${node.type})`,
      )
      seenIds.add(id)
    }

    const children = Array.isArray(node.content) ? node.content : []
    if (TEXTBLOCK_NODE_TYPES.has(node.type)) {
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i]!
        assert.equal(
          BLOCK_LEVEL_NODE_TYPES.has(child.type),
          false,
          `${label}: textblock ${path} (${node.type}) contains block-level child "${child.type}"`,
        )
      }
    }

    if (NON_EMPTY_DOC_CONTAINERS.has(node.type)) {
      assert.ok(
        children.length > 0,
        `${label}: non-empty container ${path} (${node.type}) has 0 children`,
      )
    }

    for (let i = 0; i < children.length; i += 1) {
      walk(children[i]!, false, `${path}/${node.type}[${i}]`)
    }
  }

  for (let i = 0; i < doc.content.length; i += 1) {
    walk(doc.content[i]!, true, `doc[${i}]`)
  }
}

function collectAllBlockIds(doc: EditorDoc): string[] {
  const ids: string[] = []
  const walk = (node: EditorNode, isTop: boolean): void => {
    if (isTop || ADDRESSABLE_BLOCK_TYPES.has(node.type)) {
      ids.push(editorNodeBlockId(node))
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) {
        walk(child, false)
      }
    }
  }
  for (const child of doc.content) {
    walk(child, true)
  }
  return ids
}

// ---------------------------------------------------------------------------
// Parallel-branch compatibility probes
// ---------------------------------------------------------------------------
// Note: In Phase 1 parallel execution, `schema-core` fixes `page-block.ts`
// (removing redundant `assignIdsKey` so `editorBlock` keeps `id === blockId`)
// and `plugins-hardening` fixes `filter-plugin.ts` for headless `element: null`.
// `invariant-checker.ts` enforces strict `attrs.id === attrs.blockId` by default.
// These probes let Suite B run cleanly on this standalone branch today and
// automatically switch to full strict mode + full headless extensions as soon
// as `schema-core` and `plugins-hardening` are merged by the coordinator.

function probeLegacyPageBlockIdSplit(): boolean {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const editor = new Editor({
    element: el,
    extensions: recordEditorExtensions(),
    content: {
      type: 'doc',
      content: [{ type: 'paragraph', attrs: { blockId: 'probe111' }, content: [{ type: 'text', text: 'hi' }] }],
    },
  })
  try {
    editor.commands.insertContent({ type: 'editorBlock', attrs: { kind: 'card', plugin: '', data: {} } })
    let splitDetected = false
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'editorBlock' && node.attrs.id !== node.attrs.blockId) {
        splitDetected = true
        return false
      }
      return true
    })
    return splitDetected
  } finally {
    editor.destroy()
    el.remove()
  }
}

function probeHeadlessDomPluginCrash(): boolean {
  let editor: Editor | null = null
  try {
    editor = new Editor({
      element: null,
      extensions: recordEditorExtensions(),
      content: {
        type: 'doc',
        content: [{ type: 'paragraph', attrs: { blockId: 'probe222' }, content: [{ type: 'text', text: 'hi' }] }],
      },
    })
    // TipTap v3 only binds extensionManager.plugins during mount(); reconfigure explicitly for headless state
    editor.view.updateState(editor.state.reconfigure({ plugins: editor.extensionManager.plugins }))
    editor.commands.insertContent('!')
    editor.commands.splitBlock()
    return false
  } catch {
    return true
  } finally {
    try {
      editor?.destroy()
    } catch {
      // ignore cleanup error if constructor failed partially
    }
  }
}

// ---------------------------------------------------------------------------
// Runtime Invariant Checker unit checks
// ---------------------------------------------------------------------------

describe('invariant-checker runtime guard', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!()
    }
  })

  function mountEditor(
    content: EditorDoc,
    checkerOpts?: InvariantCheckOptions,
    extraOptions?: { disableBlockIds?: boolean },
  ): Editor {
    const el = document.createElement('div')
    document.body.appendChild(el)
    const baseExts = extraOptions?.disableBlockIds
      ? recordEditorExtensions().filter((ext) => ext.name !== 'pageBlockIds')
      : recordEditorExtensions()
    const editor = new Editor({
      element: el,
      extensions: [...baseExts, createInvariantCheckerExtension(checkerOpts)],
      content,
    })
    cleanups.push(() => {
      editor.destroy()
      el.remove()
    })
    return editor
  }

  test('passes strictly on valid nested doc with synced editorBlock, columns, table, slide, blockquote, list', () => {
    const editor = mountEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { blockId: 'para1111' },
          content: [{ type: 'text', text: 'Intro' }],
        },
        {
          type: 'editorBlock',
          attrs: { kind: 'card', plugin: '', id: 'eblk2222', blockId: 'eblk2222', data: { title: 'Synced' } },
        },
        {
          type: 'columns',
          attrs: { blockId: 'cols3333', ratios: [1, 1] },
          content: [
            {
              type: 'column',
              attrs: { blockId: 'col04444' },
              content: [{ type: 'paragraph', attrs: { blockId: 'colp5555' }, content: [{ type: 'text', text: 'L' }] }],
            },
            {
              type: 'column',
              attrs: { blockId: 'col16666' },
              content: [{ type: 'paragraph', attrs: { blockId: 'colp7777' }, content: [{ type: 'text', text: 'R' }] }],
            },
          ],
        },
        {
          type: 'slide',
          attrs: { blockId: 'slid8888', layout: 'split', title: 'S1' },
          content: [
            {
              type: 'slideCell',
              content: [{ type: 'paragraph', attrs: { blockId: 'slcp9999' }, content: [{ type: 'text', text: 'C1' }] }],
            },
            {
              type: 'slideCell',
              content: [{ type: 'paragraph', attrs: { blockId: 'slcp0000' }, content: [{ type: 'text', text: 'C2' }] }],
            },
          ],
        },
      ],
    })

    assert.doesNotThrow(() => assertEditorInvariants(editor.state, { label: 'valid-nested' }))
    assert.ok(getBlockIdCounts(editor.state))
  })

  test('strictly rejects editorBlock with attrs.id !== attrs.blockId by default', () => {
    const editor = mountEditor(
      {
        type: 'doc',
        content: [
          {
            type: 'editorBlock',
            attrs: { kind: 'card', plugin: '', id: 'eblk1111', blockId: 'eblk9999', data: {} },
          },
        ],
      },
      { checkEditorBlockIdSync: false },
    )

    assert.throws(
      () => assertEditorInvariants(editor.state),
      /\[invariant I2\].*editorBlock.*unsynced dual IDs/,
    )
  })

  test('fails fast on missing/duplicate blockIds and stale selection bounds', () => {
    const editor = mountEditor({
      type: 'doc',
      content: [{ type: 'paragraph', attrs: { blockId: 'base1111' }, content: [{ type: 'text', text: 'Init' }] }],
    })
    const schema = editor.state.schema
    const checkerPlugin = editor.state.plugins.find((p) => p.spec.key === invariantCheckerPluginKey)
    assert.ok(checkerPlugin, 'invariantChecker ProseMirror plugin must be mounted')

    // Duplicate blockId state (constructed against full schema that includes blockId attrs, without pageBlockIds auto-repair)
    const dupState = EditorState.create({
      schema,
      doc: schema.nodeFromJSON({
        type: 'doc',
        content: [
          { type: 'paragraph', attrs: { blockId: 'dup11111' }, content: [{ type: 'text', text: 'A' }] },
          { type: 'paragraph', attrs: { blockId: 'dup11111' }, content: [{ type: 'text', text: 'B' }] },
        ],
      }),
      plugins: [checkerPlugin],
    })

    assert.throws(
      () => assertEditorInvariants(dupState, { checkIdCounts: false }),
      /\[invariant I2\].*Duplicate blockId "dup11111"/,
    )

    // Applying a transaction with the checker plugin fails fast synchronously
    assert.throws(
      () => dupState.apply(dupState.tr.insertText('!', 2)),
      /\[invariant I2\].*Duplicate blockId "dup11111"/,
    )

    // Missing blockId check
    const missingState = EditorState.create({
      schema,
      doc: schema.nodeFromJSON({
        type: 'doc',
        content: [{ type: 'paragraph', attrs: { blockId: '' }, content: [{ type: 'text', text: 'No ID' }] }],
      }),
    })
    assert.throws(
      () => assertEditorInvariants(missingState, { checkIdCounts: false }),
      /\[invariant I2\].*missing a valid blockId/,
    )

    // Invalid selection check (I3)
    const validState = EditorState.create({
      schema,
      doc: schema.nodeFromJSON({
        type: 'doc',
        content: [{ type: 'paragraph', attrs: { blockId: 'ok111111' }, content: [{ type: 'text', text: 'ok' }] }],
      }),
    })
    const corruptedSelState = Object.create(validState) as EditorState
    Object.defineProperty(corruptedSelState, 'selection', {
      value: { from: 0, to: validState.doc.content.size + 5, anchor: 0, head: validState.doc.content.size + 5 },
    })
    assert.throws(
      () => assertEditorInvariants(corruptedSelState, { checkIdCounts: false }),
      /\[invariant I3\].*Invalid selection/,
    )
  })
})

// ---------------------------------------------------------------------------
// Suite A — `editor-doc` Algebraic Theorems
// ---------------------------------------------------------------------------

describe('Suite A — editor-doc algebraic theorems (fast-check)', () => {
  const dirtyIdArb = fc.constantFrom(
    undefined,
    '',
    'bad',
    'dup11111',
    'dup22222',
    'dup33333',
    'blk44444',
    'blk55555',
    'blk66666',
  )

  const shortTextArb = fc.string({ minLength: 1, maxLength: 16 }).map((s) => s.replace(/[\r\n]/g, ' ') || 'x')

  const inlineMarksArb = fc.subarray(
    [{ type: 'bold' }, { type: 'italic' }, { type: 'code' }],
    { minLength: 0, maxLength: 2 },
  )

  const inlineChildArb: fc.Arbitrary<EditorNode> = fc.oneof(
    {
      weight: 5,
      arbitrary: fc.record({
        type: fc.constant('text'),
        text: shortTextArb,
        marks: inlineMarksArb,
      }).map((item) => (item.marks.length ? item : { type: 'text', text: item.text })),
    },
    {
      weight: 1,
      arbitrary: fc.constant<EditorNode>({ type: 'hardBreak' }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        type: fc.constant('inlineMath'),
        attrs: fc.record({ latex: fc.constantFrom('x^2', 'a+b', '\\alpha') }),
      }),
    },
    // Intentionally inject block-level image inside paragraph/heading to verify textblock sanitization
    {
      weight: 2,
      arbitrary: fc.record({
        src: fc.constantFrom('assets/a.png', 'assets/b.png', 'https://example.com/pic.png'),
        alt: fc.constantFrom('', 'pic', 'chart'),
        blockId: dirtyIdArb,
      }).map(({ src, alt, blockId }) => ({
        type: 'image',
        attrs: blockId === undefined ? { src, alt } : { src, alt, blockId },
      })),
    },
  )

  const leafBlockArb: fc.Arbitrary<EditorNode> = fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({
        blockId: dirtyIdArb,
        content: fc.array(inlineChildArb, { minLength: 0, maxLength: 4 }),
      }).map(({ blockId, content }) => ({
        type: 'paragraph',
        ...(blockId !== undefined ? { attrs: { blockId } } : {}),
        ...(content.length ? { content } : {}),
      })),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        level: fc.constantFrom(1, 2, 3),
        blockId: dirtyIdArb,
        content: fc.array(inlineChildArb, { minLength: 0, maxLength: 3 }),
      }).map(({ level, blockId, content }) => ({
        type: 'heading',
        attrs: blockId !== undefined ? { level, blockId } : { level },
        ...(content.length ? { content } : {}),
      })),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        language: fc.constantFrom('ts', 'py', 'json', null),
        blockId: dirtyIdArb,
        code: fc.constantFrom('', 'const x = 1', 'print("hi")'),
      }).map(({ language, blockId, code }) => ({
        type: 'codeBlock',
        attrs: blockId !== undefined ? { language, blockId } : { language },
        ...(code ? { content: [{ type: 'text', text: code }] } : {}),
      })),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constantFrom('card', 'sandbox', 'html'),
        id: dirtyIdArb,
        blockId: dirtyIdArb,
        title: fc.constantFrom('A', 'B', 'Panel'),
      }).map(({ kind, id, blockId, title }) => {
        const attrs: Record<string, unknown> = { kind, plugin: '', data: { title } }
        if (id !== undefined) attrs.id = id
        if (blockId !== undefined) attrs.blockId = blockId
        return { type: 'editorBlock', attrs }
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        blockId: dirtyIdArb,
        src: fc.constantFrom('assets/hero.png', 'assets/diagram.svg'),
      }).map(({ blockId, src }) => ({
        type: 'image',
        attrs: blockId !== undefined ? { src, alt: 'img', blockId } : { src, alt: 'img' },
      })),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        blockId: dirtyIdArb,
        latex: fc.constantFrom('E=mc^2', '\\sum_i x_i'),
      }).map(({ blockId, latex }) => ({
        type: 'blockMath',
        attrs: blockId !== undefined ? { latex, blockId } : { latex },
      })),
    },
  )

  const blockNodeArb: fc.Arbitrary<EditorNode> = fc.letrec((tie) => ({
    node: fc.oneof(
      { maxDepth: 3, depthSize: 'small' },
      leafBlockArb,
      // blockquote (occasionally empty to verify non-empty repair)
      fc.record({
        blockId: dirtyIdArb,
        content: fc.array(tie('node') as fc.Arbitrary<EditorNode>, { minLength: 0, maxLength: 3 }),
      }).map(({ blockId, content }) => ({
        type: 'blockquote',
        ...(blockId !== undefined ? { attrs: { blockId } } : {}),
        content,
      })),
      // bulletList
      fc.record({
        blockId: dirtyIdArb,
        items: fc.array(
          fc.record({
            itemId: dirtyIdArb,
            content: fc.array(tie('node') as fc.Arbitrary<EditorNode>, { minLength: 0, maxLength: 2 }),
          }),
          { minLength: 1, maxLength: 3 },
        ),
      }).map(({ blockId, items }) => ({
        type: 'bulletList',
        ...(blockId !== undefined ? { attrs: { blockId } } : {}),
        content: items.map(({ itemId, content }) => ({
          type: 'listItem',
          ...(itemId !== undefined ? { attrs: { blockId: itemId } } : {}),
          content,
        })),
      })),
      // columns
      fc.record({
        blockId: dirtyIdArb,
        cols: fc.array(
          fc.record({
            colId: dirtyIdArb,
            content: fc.array(tie('node') as fc.Arbitrary<EditorNode>, { minLength: 0, maxLength: 2 }),
          }),
          { minLength: 2, maxLength: 3 },
        ),
      }).map(({ blockId, cols }) => ({
        type: 'columns',
        attrs: {
          ratios: cols.map(() => 1),
          ...(blockId !== undefined ? { blockId } : {}),
        },
        content: cols.map(({ colId, content }) => ({
          type: 'column',
          ...(colId !== undefined ? { attrs: { blockId: colId } } : {}),
          content,
        })),
      })),
      // table
      fc.record({
        blockId: dirtyIdArb,
        rows: fc.array(
          fc.record({
            rowId: dirtyIdArb,
            cells: fc.array(
              fc.record({
                isHeader: fc.boolean(),
                cellId: dirtyIdArb,
                content: fc.array(leafBlockArb, { minLength: 0, maxLength: 2 }),
              }),
              { minLength: 1, maxLength: 2 },
            ),
          }),
          { minLength: 1, maxLength: 2 },
        ),
      }).map(({ blockId, rows }) => ({
        type: 'table',
        ...(blockId !== undefined ? { attrs: { blockId } } : {}),
        content: rows.map(({ rowId, cells }) => ({
          type: 'tableRow',
          ...(rowId !== undefined ? { attrs: { blockId: rowId } } : {}),
          content: cells.map(({ isHeader, cellId, content }) => ({
            type: isHeader ? 'tableHeader' : 'tableCell',
            ...(cellId !== undefined ? { attrs: { blockId: cellId } } : {}),
            content,
          })),
        })),
      })),
    ),
  })).node

  const editorDocArb: fc.Arbitrary<EditorDoc> = fc
    .array(blockNodeArb, { minLength: 0, maxLength: 6 })
    .map((content) => ({ type: 'doc', content }))

  type DocMutationOp =
    | { kind: 'edit-text'; idx: number; suffix: string }
    | { kind: 'insert'; idx: number; node: EditorNode }
    | { kind: 'delete'; idx: number }
    | { kind: 'swap'; i: number; j: number }
    | { kind: 'edit-nested'; idx: number; suffix: string }
    | { kind: 'move-into-first-col'; idx: number }

  const mutationOpArb: fc.Arbitrary<DocMutationOp> = fc.oneof(
    fc.record({
      kind: fc.constant('edit-text' as const),
      idx: fc.nat(10),
      suffix: fc.constantFrom('!', ' edited', ' v2', ' #1'),
    }),
    fc.record({
      kind: fc.constant('insert' as const),
      idx: fc.nat(10),
      node: leafBlockArb,
    }),
    fc.record({
      kind: fc.constant('delete' as const),
      idx: fc.nat(10),
    }),
    fc.record({
      kind: fc.constant('swap' as const),
      i: fc.nat(10),
      j: fc.nat(10),
    }),
    fc.record({
      kind: fc.constant('edit-nested' as const),
      idx: fc.nat(10),
      suffix: fc.constantFrom(' [nested]', ' *'),
    }),
    fc.record({
      kind: fc.constant('move-into-first-col' as const),
      idx: fc.nat(10),
    }),
  )

  function appendTextToFirstParagraph(node: EditorNode, suffix: string): boolean {
    if (node.type === 'paragraph' || node.type === 'heading') {
      if (!Array.isArray(node.content) || node.content.length === 0) {
        node.content = [{ type: 'text', text: suffix.trim() || 'x' }]
      } else {
        const last = node.content[node.content.length - 1]
        if (last?.type === 'text') last.text = `${last.text ?? ''}${suffix}`
        else node.content.push({ type: 'text', text: suffix })
      }
      return true
    }
    if (node.type === 'codeBlock') {
      node.content = [{ type: 'text', text: `${node.content?.[0]?.text ?? ''}${suffix}` }]
      return true
    }
    if (node.type === 'editorBlock') {
      const prevData = (node.attrs?.data && typeof node.attrs.data === 'object' ? node.attrs.data : {}) as Record<string, unknown>
      node.attrs = { ...(node.attrs ?? {}), data: { ...prevData, title: `${String(prevData.title ?? '')}${suffix}` } }
      return true
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) {
        if (appendTextToFirstParagraph(child, suffix)) return true
      }
    }
    return false
  }

  function applyDocMutations(base: EditorDoc, ops: readonly DocMutationOp[]): EditorDoc {
    const doc = cloneEditorNode(base)
    for (const op of ops) {
      const len = doc.content.length
      if (op.kind === 'edit-text' && len > 0) {
        appendTextToFirstParagraph(doc.content[op.idx % len]!, op.suffix)
      } else if (op.kind === 'insert') {
        const pos = len > 0 ? op.idx % (len + 1) : 0
        const fresh = normalizeEditorDoc({ type: 'doc', content: [cloneEditorNode(op.node)] }).doc.content[0]
        if (fresh) doc.content.splice(pos, 0, fresh)
      } else if (op.kind === 'delete' && len > 0) {
        doc.content.splice(op.idx % len, 1)
      } else if (op.kind === 'swap' && len >= 2) {
        const a = op.i % len
        const b = op.j % len
        if (a !== b) {
          const tmp = doc.content[a]!
          doc.content[a] = doc.content[b]!
          doc.content[b] = tmp
        }
      } else if (op.kind === 'edit-nested' && len > 0) {
        const target = doc.content[op.idx % len]!
        if (Array.isArray(target.content) && target.content.length > 0) {
          const nested = target.content[target.content.length - 1]!
          appendTextToFirstParagraph(nested, op.suffix)
        }
      } else if (op.kind === 'move-into-first-col' && len >= 2) {
        const colContainerIdx = doc.content.findIndex((n) => n.type === 'columns' && Array.isArray(n.content) && n.content.length > 0)
        if (colContainerIdx >= 0) {
          const srcIdx = op.idx % len
          if (srcIdx !== colContainerIdx && doc.content[srcIdx]?.type === 'paragraph') {
            const [moved] = doc.content.splice(srcIdx, 1)
            const adjColIdx = srcIdx < colContainerIdx ? colContainerIdx - 1 : colContainerIdx
            const col = doc.content[adjColIdx]?.content?.[0]
            if (moved && col && Array.isArray(col.content)) {
              col.content.push(moved)
            }
          }
        }
      }
    }
    return normalizeEditorDoc(doc).doc
  }

  test('[I1][I2] Theorem 1: sanitizeTextblockChildren & normalizeEditorDoc are idempotent and enforce schema compliance & unique IDs', () => {
    fc.assert(
      fc.property(editorDocArb, (raw) => {
        // sanitizeTextblockChildren idempotence (I1)
        const san1 = sanitizeTextblockChildren(raw)
        const san2 = sanitizeTextblockChildren(san1)
        assert.equal(san2, san1, 'second sanitizeTextblockChildren must return the exact same reference (idempotent)')

        // normalizeEditorDoc idempotence & compliance (I1 + I2)
        const first = normalizeEditorDoc(raw)
        const second = normalizeEditorDoc(first.doc)

        assert.equal(second.changed, false, 'second normalizeEditorDoc must report changed === false')
        assert.equal(
          stableNodeJson(second.doc),
          stableNodeJson(first.doc),
          'second normalizeEditorDoc must produce identical canonical JSON',
        )
        assertNormalizedEditorDocInvariants(first.doc, 'I1+I2:Theorem1')
      }),
      { numRuns: 100 },
    )
  })

  test('[I5] Theorem 2: computeEditorDocPatch + applyEditorDocPatch(strictMerge: false) is a lossless round-trip', () => {
    // 2a: arbitrary independent (base, next) pairs
    fc.assert(
      fc.property(editorDocArb, editorDocArb, (baseRaw, nextRaw) => {
        const base = normalizeEditorDoc(baseRaw).doc
        const next = normalizeEditorDoc(nextRaw).doc
        const patch = computeEditorDocPatch(base, next)
        const applied = applyEditorDocPatch(base, patch, { strictMerge: false })

        assert.equal(applied.ok, true, 'non-strict patch apply must always succeed')
        assert.equal(
          stableNodeJson(applied.doc),
          stableNodeJson(next),
          'applied patch output must be semantically equivalent to next',
        )
      }),
      { numRuns: 80 },
    )

    // 2b: correlated mutations (shared IDs, reorders, nested edits, inserts, deletes)
    fc.assert(
      fc.property(
        editorDocArb,
        fc.array(mutationOpArb, { minLength: 1, maxLength: 8 }),
        (baseRaw, ops) => {
          const base = normalizeEditorDoc(baseRaw).doc
          const next = applyDocMutations(base, ops)
          const patch = computeEditorDocPatch(base, next)
          const applied = applyEditorDocPatch(base, patch, { strictMerge: false })

          assert.equal(applied.ok, true, 'correlated non-strict patch apply must succeed')
          assert.equal(
            stableNodeJson(applied.doc),
            stableNodeJson(next),
            'correlated patch round-trip must equal next',
          )
        },
      ),
      { numRuns: 80 },
    )
  })

  test('[I5] Theorem 3: mergeEditorDocs never throws and always yields globally unique blockIds', () => {
    // 3a: 3-way mutations derived from a shared base (concurrent edits, moves, inserts, deletes)
    fc.assert(
      fc.property(
        editorDocArb,
        fc.array(mutationOpArb, { minLength: 0, maxLength: 6 }),
        fc.array(mutationOpArb, { minLength: 0, maxLength: 6 }),
        (baseRaw, localOps, remoteOps) => {
          const base = normalizeEditorDoc(baseRaw).doc
          const local = applyDocMutations(base, localOps)
          const remote = applyDocMutations(base, remoteOps)

          const res = mergeEditorDocs(base, local, remote)
          const outDoc = res.ok ? res.doc : res.mergedPreview
          const ids = collectAllBlockIds(outDoc)

          assert.equal(
            ids.every((id) => isEditorBlockId(id)),
            true,
            `all merged blockIds must be valid: ${ids.join(', ')}`,
          )
          assert.equal(
            new Set(ids).size,
            ids.length,
            `merged doc must have globally unique blockIds: ${ids.join(', ')}`,
          )

          // Convergence laws: when one side is unchanged or both sides match, merge must succeed cleanly
          // with the exact same block set (mergeEditorDocs preserves base order for surviving siblings)
          const localOnly = mergeEditorDocs(base, local, base)
          assert.equal(localOnly.ok, true)
          assert.deepEqual(
            [...collectAllBlockIds(localOnly.doc)].sort(),
            [...collectAllBlockIds(local)].sort(),
          )

          const sameBoth = mergeEditorDocs(base, local, local)
          assert.equal(sameBoth.ok, true)
          assert.deepEqual(
            [...collectAllBlockIds(sameBoth.doc)].sort(),
            [...collectAllBlockIds(local)].sort(),
          )
        },
      ),
      { numRuns: 80 },
    )

    // 3b: completely independent arbitrary (base, local, remote) triples
    fc.assert(
      fc.property(editorDocArb, editorDocArb, editorDocArb, (bRaw, lRaw, rRaw) => {
        const res = mergeEditorDocs(bRaw, lRaw, rRaw)
        const outDoc = res.ok ? res.doc : res.mergedPreview
        const ids = collectAllBlockIds(outDoc)
        assert.equal(new Set(ids).size, ids.length, 'arbitrary 3-way merge must produce unique blockIds')
      }),
      { numRuns: 50 },
    )
  })

  test('[I5] Theorem 4: editorDocSignatureIncremental is referentially transparent across WeakMap cache hits, clones, and partial mutations', () => {
    fc.assert(
      fc.property(
        editorDocArb,
        fc.array(mutationOpArb, { minLength: 1, maxLength: 4 }),
        (raw, ops) => {
          const doc = normalizeEditorDoc(raw).doc
          const cloned = cloneEditorNode(doc)

          // Cold vs warm WeakMap cache must match fresh canonical stableNodeJson serialization
          const sigCold = editorDocSignatureIncremental(doc)
          const sigWarm = editorDocSignatureIncremental(doc)
          const sigClone = editorDocSignatureIncremental(cloned)
          const expected = doc.content.map((node) => stableNodeJson(node)).join('\0')

          assert.equal(sigCold, expected)
          assert.equal(sigWarm, sigCold)
          assert.equal(sigClone, sigCold)

          // Reusing untouched top-level node references alongside mutated blocks must still equal a cold clone
          const mutated = applyDocMutations(doc, ops)
          const hybrid: EditorDoc = {
            type: 'doc',
            content: mutated.content.map((node) => {
              const orig = doc.content.find((candidate) => stableNodeJson(candidate) === stableNodeJson(node))
              return orig ?? node
            }),
          }
          const sigHybrid = editorDocSignatureIncremental(hybrid)
          const sigMutatedClone = editorDocSignatureIncremental(cloneEditorNode(mutated))
          assert.equal(sigHybrid, sigMutatedClone)
          assert.equal(
            sigCold === sigHybrid,
            stableNodeJson(doc) === stableNodeJson(hybrid),
            'incremental signature equality must be equivalent to canonical stableNodeJson equality',
          )
        },
      ),
      { numRuns: 80 },
    )
  })
})

// ---------------------------------------------------------------------------
// Suite B — ProseMirror Stateful Command Sequence Fuzzing
// ---------------------------------------------------------------------------

describe('Suite B — ProseMirror stateful model testing (fast-check commands)', () => {
  const legacyPageBlockSplit = probeLegacyPageBlockIdSplit()
  const headlessDomPluginCrash = probeHeadlessDomPluginCrash()

  test('[I2][I4] merged editor strictly enforces unified editorBlock IDs and zero-DOM headless safety', () => {
    assert.equal(legacyPageBlockSplit, false, 'editorBlock must keep attrs.id === attrs.blockId synchronously')
    assert.equal(headlessDomPluginCrash, false, 'recordEditorExtensions() must run headless (element: null) without view.dom errors')
  })

  const suiteBCheckerOpts: InvariantCheckOptions = {
    checkIdCounts: true,
    checkEditorBlockIdSync: true,
    label: 'SuiteB',
  }

  type EditorModel = {
    step: number
    ops: string[]
    maxAppendedPerTx: number
  }

  type EditorReal = {
    editor: Editor
    checkerOpts: InvariantCheckOptions
    maxAppendedRef: { current: number }
  }

  const MAX_FUZZ_DOC_SIZE = 3500
  const MAX_ALLOWED_APPENDED_TX = 12

  function nearestTextPos(editor: Editor, ratio: number, bias: 1 | -1 = 1): number {
    const { doc } = editor.state
    const size = doc.content.size
    const raw = Math.max(0, Math.min(size, Math.floor(ratio * size)))
    const near = TextSelection.near(doc.resolve(raw), bias)
    return near.from
  }

  function stepInvariant(model: EditorModel, real: EditorReal, opName: string): void {
    model.step += 1
    model.ops.push(opName)
    model.maxAppendedPerTx = Math.max(model.maxAppendedPerTx, real.maxAppendedRef.current)

    // I3: Multi-plugin appendTransaction finite-step fixed-point termination (potential function -> 0)
    assert.ok(
      real.maxAppendedRef.current <= MAX_ALLOWED_APPENDED_TX,
      `[invariant I3] appendTransaction convergence exceeded ${MAX_ALLOWED_APPENDED_TX} follow-ups (${real.maxAppendedRef.current}) at step #${model.step}:${opName}`,
    )
    assert.equal(
      assignTopLevelBlockIds(real.editor.state),
      null,
      `[invariant I3] blockId potential function must be 0 (no pending repair) after ${opName}`,
    )

    // I1 + I2 + selection bounds
    assertEditorInvariants(real.editor.state, {
      ...real.checkerOpts,
      label: `${real.checkerOpts.label ?? 'SuiteB'}#${model.step}:${opName}`,
    })
  }

  class MoveSelectionCmd implements fc.Command<EditorModel, EditorReal> {
    constructor(readonly fromRatio: number, readonly span: number) {}
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      const { editor } = real
      const size = editor.state.doc.content.size
      const fromPos = nearestTextPos(editor, this.fromRatio, 1)
      const rawTo = Math.min(size, fromPos + this.span)
      const toPos = TextSelection.near(editor.state.doc.resolve(rawTo), -1).from
      const from = Math.min(fromPos, toPos)
      const to = Math.max(fromPos, toPos)
      editor.commands.setTextSelection({ from, to })
      stepInvariant(model, real, `setSel(${from},${to})`)
    }
    toString() {
      return `MoveSelection(${this.fromRatio.toFixed(2)},+${this.span})`
    }
  }

  class InsertTextCmd implements fc.Command<EditorModel, EditorReal> {
    constructor(readonly text: string) {}
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      real.editor.commands.insertContent(this.text)
      stepInvariant(model, real, `insertText(${JSON.stringify(this.text)})`)
    }
    toString() {
      return `InsertText(${JSON.stringify(this.text)})`
    }
  }

  class DeleteSelectionCmd implements fc.Command<EditorModel, EditorReal> {
    constructor(readonly fromRatio: number, readonly span: number) {}
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      const { editor } = real
      const size = editor.state.doc.content.size
      if (size > 3) {
        const fromPos = nearestTextPos(editor, this.fromRatio, 1)
        const rawTo = Math.min(size, fromPos + Math.max(1, this.span))
        const toPos = TextSelection.near(editor.state.doc.resolve(rawTo), -1).from
        const from = Math.min(fromPos, toPos)
        const to = Math.max(fromPos, toPos)
        if (from < to) {
          editor.commands.setTextSelection({ from, to })
          editor.commands.deleteSelection()
        }
      }
      stepInvariant(model, real, 'deleteSelection')
    }
    toString() {
      return `DeleteSelection(${this.fromRatio.toFixed(2)},+${this.span})`
    }
  }

  class SplitBlockCmd implements fc.Command<EditorModel, EditorReal> {
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      const { editor } = real
      if (editor.state.doc.content.size < MAX_FUZZ_DOC_SIZE) {
        // Collapse range selection before splitting to avoid upstream @tiptap/core
        // splitBlock calling canSplit() before tr.deleteSelection() on cross-depth ranges.
        if (!editor.state.selection.empty) {
          editor.commands.deleteSelection()
        }
        editor.commands.splitBlock()
      }
      stepInvariant(model, real, 'splitBlock')
    }
    toString() {
      return 'SplitBlock()'
    }
  }

  class ToggleHeadingCmd implements fc.Command<EditorModel, EditorReal> {
    constructor(readonly level: 1 | 2 | 3) {}
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      real.editor.commands.toggleHeading({ level: this.level })
      stepInvariant(model, real, `toggleHeading(${this.level})`)
    }
    toString() {
      return `ToggleHeading(${this.level})`
    }
  }

  class ToggleCodeBlockCmd implements fc.Command<EditorModel, EditorReal> {
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      real.editor.commands.toggleCodeBlock()
      stepInvariant(model, real, 'toggleCodeBlock')
    }
    toString() {
      return 'ToggleCodeBlock()'
    }
  }

  class ToggleListCmd implements fc.Command<EditorModel, EditorReal> {
    constructor(readonly ordered: boolean) {}
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      if (this.ordered) real.editor.commands.toggleOrderedList()
      else real.editor.commands.toggleBulletList()
      stepInvariant(model, real, this.ordered ? 'toggleOrderedList' : 'toggleBulletList')
    }
    toString() {
      return this.ordered ? 'ToggleOrderedList()' : 'ToggleBulletList()'
    }
  }

  class ToggleBlockquoteCmd implements fc.Command<EditorModel, EditorReal> {
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      real.editor.commands.toggleBlockquote()
      stepInvariant(model, real, 'toggleBlockquote')
    }
    toString() {
      return 'ToggleBlockquote()'
    }
  }

  class InsertColumnsCmd implements fc.Command<EditorModel, EditorReal> {
    constructor(readonly count: 2 | 3 | 4) {}
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      if (real.editor.state.doc.content.size < MAX_FUZZ_DOC_SIZE) {
        real.editor.commands.insertColumns(this.count)
      }
      stepInvariant(model, real, `insertColumns(${this.count})`)
    }
    toString() {
      return `InsertColumns(${this.count})`
    }
  }

  class SetColumnsCountCmd implements fc.Command<EditorModel, EditorReal> {
    constructor(readonly count: 2 | 3 | 4) {}
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      real.editor.commands.setColumnsCount(this.count)
      stepInvariant(model, real, `setColumnsCount(${this.count})`)
    }
    toString() {
      return `SetColumnsCount(${this.count})`
    }
  }

  class UnwrapColumnsCmd implements fc.Command<EditorModel, EditorReal> {
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      real.editor.commands.unwrapColumns()
      stepInvariant(model, real, 'unwrapColumns')
    }
    toString() {
      return 'UnwrapColumns()'
    }
  }

  class InsertSlideCmd implements fc.Command<EditorModel, EditorReal> {
    constructor(readonly layout: SlideLayout) {}
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      if (real.editor.state.doc.content.size < MAX_FUZZ_DOC_SIZE) {
        real.editor.commands.insertSlide(this.layout)
      }
      stepInvariant(model, real, `insertSlide(${this.layout})`)
    }
    toString() {
      return `InsertSlide(${this.layout})`
    }
  }

  class SetSlideLayoutCmd implements fc.Command<EditorModel, EditorReal> {
    constructor(readonly layout: SlideLayout) {}
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      real.editor.commands.setSlideLayout(this.layout)
      stepInvariant(model, real, `setSlideLayout(${this.layout})`)
    }
    toString() {
      return `SetSlideLayout(${this.layout})`
    }
  }

  class InsertEditorBlockCmd implements fc.Command<EditorModel, EditorReal> {
    constructor(readonly kind: string) {}
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      if (real.editor.state.doc.content.size < MAX_FUZZ_DOC_SIZE) {
        const id = createPageBlockId()
        real.editor.commands.insertContent({
          type: 'editorBlock',
          attrs: {
            kind: this.kind,
            plugin: '',
            // When strict dual-ID sync is active on merged branches, also allow bare inserts;
            // on unmerged branch, passing synced id+blockId avoids false positives from legacy page-block.ts
            ...(legacyPageBlockSplit ? { id, blockId: id } : {}),
            data: { title: `blk-${this.kind}` },
          },
        })
      }
      stepInvariant(model, real, `insertEditorBlock(${this.kind})`)
    }
    toString() {
      return `InsertEditorBlock(${this.kind})`
    }
  }

  class InsertBlockMathCmd implements fc.Command<EditorModel, EditorReal> {
    constructor(readonly latex: string) {}
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      if (real.editor.state.doc.content.size < MAX_FUZZ_DOC_SIZE) {
        real.editor.commands.insertBlockMath({ latex: this.latex })
      }
      stepInvariant(model, real, `insertBlockMath(${this.latex})`)
    }
    toString() {
      return `InsertBlockMath(${this.latex})`
    }
  }

  class DuplicateBlockCmd implements fc.Command<EditorModel, EditorReal> {
    constructor(readonly childRatio: number) {}
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      const { editor } = real
      const doc = editor.state.doc
      if (doc.childCount > 0 && doc.content.size < MAX_FUZZ_DOC_SIZE) {
        const idx = Math.min(doc.childCount - 1, Math.floor(this.childRatio * doc.childCount))
        const child = doc.child(idx)
        // Simulate paste of an existing block retaining its duplicate blockId(s)
        const json = child.toJSON()
        editor.commands.insertContentAt(doc.content.size, json)
      }
      stepInvariant(model, real, 'duplicateBlock')
    }
    toString() {
      return `DuplicateBlock(${this.childRatio.toFixed(2)})`
    }
  }

  class UndoCmd implements fc.Command<EditorModel, EditorReal> {
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      real.editor.commands.undo()
      stepInvariant(model, real, 'undo')
    }
    toString() {
      return 'Undo()'
    }
  }

  class RedoCmd implements fc.Command<EditorModel, EditorReal> {
    check() {
      return true
    }
    run(model: EditorModel, real: EditorReal) {
      real.editor.commands.redo()
      stepInvariant(model, real, 'redo')
    }
    toString() {
      return 'Redo()'
    }
  }

  const allCommandsArb = fc.commands(
    [
      fc.tuple(fc.double({ min: 0, max: 1, noNaN: true }), fc.integer({ min: 0, max: 6 })).map(
        ([r, span]) => new MoveSelectionCmd(r, span),
      ),
      fc.constantFrom('a', 'hello ', '中文', '123', 'foo_bar').map((t) => new InsertTextCmd(t)),
      fc.tuple(fc.double({ min: 0, max: 1, noNaN: true }), fc.integer({ min: 1, max: 8 })).map(
        ([r, span]) => new DeleteSelectionCmd(r, span),
      ),
      fc.constant(new SplitBlockCmd()),
      fc.constantFrom(1 as const, 2 as const, 3 as const).map((lvl) => new ToggleHeadingCmd(lvl)),
      fc.constant(new ToggleCodeBlockCmd()),
      fc.boolean().map((ordered) => new ToggleListCmd(ordered)),
      fc.constant(new ToggleBlockquoteCmd()),
      fc.constantFrom(2 as const, 3 as const, 4 as const).map((n) => new InsertColumnsCmd(n)),
      fc.constantFrom(2 as const, 3 as const, 4 as const).map((n) => new SetColumnsCountCmd(n)),
      fc.constant(new UnwrapColumnsCmd()),
      fc.constantFrom(...SLIDE_LAYOUTS).map((layout) => new InsertSlideCmd(layout)),
      fc.constantFrom(...SLIDE_LAYOUTS).map((layout) => new SetSlideLayoutCmd(layout)),
      fc.constantFrom('card', 'html', 'sandbox').map((kind) => new InsertEditorBlockCmd(kind)),
      fc.constantFrom('x^2 + y^2', '\\frac{1}{2}', 'a_1 + b_2').map((latex) => new InsertBlockMathCmd(latex)),
      fc.double({ min: 0, max: 0.999, noNaN: true }).map((r) => new DuplicateBlockCmd(r)),
      fc.constant(new UndoCmd()),
      fc.constant(new RedoCmd()),
    ],
    { maxCommands: 50, size: 'max' },
  )

  function createInitialNormalizedDoc(): EditorDoc {
    return normalizeEditorDoc({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Alpha paragraph' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Beta paragraph' }] },
      ],
    }).doc
  }

  test('[I1][I2][I3] DOM-mounted TipTap Editor preserves schema, unique IDs, idCounts, and finite-step appendTransaction convergence across 30-50 step mixed command sequences', () => {
    fc.assert(
      fc.property(allCommandsArb, (cmds) => {
        const container = document.createElement('div')
        document.body.appendChild(container)
        const maxAppendedRef = { current: 0 }
        const editor = new Editor({
          element: container,
          extensions: [...recordEditorExtensions(), createInvariantCheckerExtension(suiteBCheckerOpts)],
          content: createInitialNormalizedDoc(),
          onTransaction({ appendedTransactions }) {
            maxAppendedRef.current = Math.max(maxAppendedRef.current, appendedTransactions.length)
          },
        })
        try {
          const initTr = assignTopLevelBlockIds(editor.state)
          if (initTr) editor.view.dispatch(initTr)
          assertEditorInvariants(editor.state, suiteBCheckerOpts)

          const setup = () => ({
            model: { step: 0, ops: [], maxAppendedPerTx: 0 },
            real: { editor, checkerOpts: suiteBCheckerOpts, maxAppendedRef },
          })
          fc.modelRun(setup, cmds)

          // I5: incremental PM serializer matches full normalized JSON at end of random sequence
          const incDoc = serializePmDocIncremental(editor.state.doc)
          const fullDoc = normalizeEditorDoc(editor.state.doc.toJSON()).doc
          if (!legacyPageBlockSplit) {
            assert.equal(stableNodeJson(incDoc), stableNodeJson(fullDoc))
          } else {
            assert.equal(incDoc.content.length, fullDoc.content.length)
          }
        } finally {
          editor.destroy()
          container.remove()
        }
      }),
      { numRuns: 20 },
    )
  })

  test('[I3][I4] Headless TipTap Editor (element: null) preserves state/view isolation and invariants across mixed command sequences', () => {
    // When `plugins-hardening` is not yet merged on this standalone branch, `pageFilter`
    // and `pageOutline` access `editor.view.dom` on `element: null`. Once merged,
    // `headlessDomPluginCrash` becomes `false` and the full unmodified `recordEditorExtensions()` runs headless.
    const headlessSkip = new Set(['pageFilter', 'pageOutline'])
    const headlessExts = headlessDomPluginCrash
      ? recordEditorExtensions().filter((ext) => !headlessSkip.has(ext.name))
      : recordEditorExtensions()

    const headlessCheckerOpts: InvariantCheckOptions = {
      ...suiteBCheckerOpts,
      label: 'SuiteB-headless',
    }

    fc.assert(
      fc.property(allCommandsArb, (cmds) => {
        const maxAppendedRef = { current: 0 }
        const editor = new Editor({
          element: null,
          extensions: [...headlessExts, createInvariantCheckerExtension(headlessCheckerOpts)],
          content: createInitialNormalizedDoc(),
          onTransaction({ appendedTransactions }) {
            maxAppendedRef.current = Math.max(maxAppendedRef.current, appendedTransactions.length)
          },
        })
        try {
          // Bind ProseMirror plugins onto headless EditorState (TipTap v3 defers plugin attachment to mount())
          editor.view.updateState(editor.state.reconfigure({ plugins: editor.extensionManager.plugins }))
          assertEditorInvariants(editor.state, headlessCheckerOpts)
          const setup = () => ({
            model: { step: 0, ops: [], maxAppendedPerTx: 0 },
            real: { editor, checkerOpts: headlessCheckerOpts, maxAppendedRef },
          })
          fc.modelRun(setup, cmds)
        } finally {
          editor.destroy()
        }
      }),
      { numRuns: 10 },
    )
  }, 20_000)
})

// ---------------------------------------------------------------------------
// Suite C — Malformed Markdown Fuzzing
// ---------------------------------------------------------------------------

describe('Suite C — malformed Markdown fuzzing (fast-check)', () => {
  const adversarialLineArb = fc.oneof(
    fc.constantFrom(
      ':::columns',
      ':::columns {ratios="1,1"}',
      '::::columns {ratios="1,2,1"}',
      ':::col',
      ':::column',
      ':::slide {layout=split title="Deck } Title"}',
      '::::slide {layout=trio bg=sand}',
      ':::cell',
      ':::code {lang=ts id=code1111}',
      '::::code {lang="js\\"}" id=code2222}',
      ':::editorBlock {kind=sandbox id=eblk1111 title="A \\" } B"}',
      ':::editorBlock {kind=html plugin=demo id=eblk1111}',
      '::::pageBlock {kind=video title="v"}',
      ':::table',
      ':::row',
      ':::td',
      ':::th',
      ':::',
      '::::',
      ':::::',
      '::: <!-- biu:close111 -->',
      '```ts',
      '```',
      '~~~',
      '![alt](assets/pic.png)',
      'before ![img](x) after',
      '{{![nested](y)}}',
      '![](broken',
      'Plain text <!-- biu:abc12345 -->',
      'Duplicate <!-- biu:dup11111 --> <!-- biu:dup11111 -->',
      '<!-- biu:short -->',
      '<!-- unclosed comment',
      '## Heading <!-- biu:head1111 -->',
      '- list item ![i](x)',
      '1. ordered item',
      '> quote line',
      '$$x^2 + y^2$$',
      '{"file":"assets/demo.jsx"}',
      '    indented line',
      '  two spaces',
      '',
    ),
    fc.string({ minLength: 0, maxLength: 60 }),
  )

  const malformedMarkdownArb = fc.oneof(
    {
      weight: 4,
      arbitrary: fc
        .tuple(
          fc.array(adversarialLineArb, { minLength: 0, maxLength: 40 }),
          fc.constantFrom('\n', '\r\n'),
        )
        .map(([lines, eol]) => lines.join(eol)),
    },
    {
      weight: 1,
      arbitrary: fc.string({ minLength: 0, maxLength: 240 }),
    },
  )

  test('[I5] parseMarkdownBlocks + normalizeEditorDoc + encodeBlankParagraphsForParse + stripBlockIdStamps never throw or loop', () => {
    fc.assert(
      fc.property(malformedMarkdownArb, (raw) => {
        const stripped = stripBlockIdStamps(raw)
        assert.equal(typeof stripped.text, 'string')
        assert.ok(Array.isArray(stripped.ids))

        const encoded = encodeBlankParagraphsForParse(stripped.text)
        assert.equal(typeof encoded, 'string')

        const parsedRaw = parseMarkdownBlocks(raw)
        assert.equal(parsedRaw.doc.type, 'doc')
        assert.ok(Array.isArray(parsedRaw.doc.content))

        const normalizedRaw = normalizeEditorDoc(parsedRaw.doc)
        const normalizedRawAgain = normalizeEditorDoc(normalizedRaw.doc)
        assert.equal(normalizedRawAgain.changed, false)
        assertNormalizedEditorDocInvariants(normalizedRaw.doc, 'SuiteC-raw')

        const parsedEncoded = parseMarkdownBlocks(encoded)
        const normalizedEncoded = normalizeEditorDoc(parsedEncoded.doc)
        assertNormalizedEditorDocInvariants(normalizedEncoded.doc, 'SuiteC-encoded')
      }),
      { numRuns: 200 },
    )
  })
})
