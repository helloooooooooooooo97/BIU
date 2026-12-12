import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { test } from 'vitest'
import { Editor } from '@tiptap/core'
import { createEditorSchema, editorSchema } from '@biu/type-file-system/editor-schema'
import { parseMarkdownBlocks } from '@biu/type-file-system/editor-doc'
import { recordEditorExtensions } from './kit.ts'

function sortedKeys(obj: Record<string, unknown> | undefined): string[] {
  return Object.keys(obj ?? {}).sort()
}

function attrDefaults(attrs: Record<string, { default?: unknown }> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of sortedKeys(attrs)) {
    out[key] = attrs![key]?.default
  }
  return out
}

test('shared editorSchema is strictly isomorphic to TipTap recordEditorExtensions() schema', () => {
  const editor = new Editor({
    element: null,
    extensions: recordEditorExtensions(),
  })
  try {
    const tiptapSchema = editor.schema
    const sharedSchema = editorSchema
    const freshSchema = createEditorSchema()

    for (const candidate of [sharedSchema, freshSchema]) {
      assert.equal(candidate.topNodeType.name, tiptapSchema.topNodeType.name)

      // 1. Exact node name set
      const expectedNodes = sortedKeys(tiptapSchema.nodes)
      const actualNodes = sortedKeys(candidate.nodes)
      assert.deepEqual(actualNodes, expectedNodes, 'node name sets must match exactly')

      // 2. Exact mark name set
      const expectedMarks = sortedKeys(tiptapSchema.marks)
      const actualMarks = sortedKeys(candidate.marks)
      assert.deepEqual(actualMarks, expectedMarks, 'mark name sets must match exactly')

      // 3. Per-node structural spec & attrs parity
      for (const name of expectedNodes) {
        const expected = tiptapSchema.nodes[name]!
        const actual = candidate.nodes[name]!

        assert.equal(actual.spec.content ?? '', expected.spec.content ?? '', `${name}.content`)
        assert.equal(actual.spec.group ?? '', expected.spec.group ?? '', `${name}.group`)
        assert.equal(Boolean(actual.spec.inline), Boolean(expected.spec.inline), `${name}.inline`)
        assert.equal(Boolean(actual.spec.atom), Boolean(expected.spec.atom), `${name}.atom`)
        assert.equal(Boolean(actual.spec.isolating), Boolean(expected.spec.isolating), `${name}.isolating`)
        assert.equal(Boolean(actual.spec.defining), Boolean(expected.spec.defining), `${name}.defining`)
        assert.equal(Boolean(actual.spec.code), Boolean(expected.spec.code), `${name}.code`)
        assert.equal(actual.spec.marks ?? undefined, expected.spec.marks ?? undefined, `${name}.marks`)
        assert.equal(
          actual.spec.selectable ?? true,
          expected.spec.selectable ?? true,
          `${name}.selectable`,
        )
        assert.equal(Boolean(actual.spec.draggable), Boolean(expected.spec.draggable), `${name}.draggable`)
        assert.equal(actual.spec.tableRole ?? undefined, expected.spec.tableRole ?? undefined, `${name}.tableRole`)

        // Attr keys (including global blockId) & defaults
        assert.deepEqual(
          sortedKeys(actual.spec.attrs),
          sortedKeys(expected.spec.attrs),
          `${name}.attrs keys`,
        )
        assert.deepEqual(
          attrDefaults(actual.spec.attrs),
          attrDefaults(expected.spec.attrs),
          `${name}.attrs defaults`,
        )
      }

      // 4. Per-mark spec & attrs parity
      for (const name of expectedMarks) {
        const expected = tiptapSchema.marks[name]!
        const actual = candidate.marks[name]!

        assert.equal(actual.spec.excludes ?? undefined, expected.spec.excludes ?? undefined, `mark.${name}.excludes`)
        assert.equal(actual.spec.group ?? undefined, expected.spec.group ?? undefined, `mark.${name}.group`)
        assert.equal(actual.spec.spanning ?? true, expected.spec.spanning ?? true, `mark.${name}.spanning`)
        assert.equal(actual.spec.inclusive ?? true, expected.spec.inclusive ?? true, `mark.${name}.inclusive`)
        assert.equal(Boolean(actual.spec.code), Boolean(expected.spec.code), `mark.${name}.code`)

        assert.deepEqual(
          sortedKeys(actual.spec.attrs),
          sortedKeys(expected.spec.attrs),
          `mark.${name}.attrs keys`,
        )
        assert.deepEqual(
          attrDefaults(actual.spec.attrs),
          attrDefaults(expected.spec.attrs),
          `mark.${name}.attrs defaults`,
        )
      }

      // 5. Default fill behavior matches TipTap (paragraph first in block group)
      for (const container of ['doc', 'blockquote', 'column', 'slideCell', 'tableCell', 'tableHeader']) {
        const filledShared = candidate.nodes[container]!.createAndFill()
        const filledTiptap = tiptapSchema.nodes[container]!.createAndFill()
        assert.ok(filledShared && filledTiptap, `${container}.createAndFill() must succeed`)
        assert.equal(
          filledShared.firstChild?.type.name,
          filledTiptap.firstChild?.type.name,
          `${container} default child type must match`,
        )
      }
    }
  } finally {
    editor.destroy()
  }
})

test('shared editorSchema roundtrips complex rich documents with TipTap schema', () => {
  const editor = new Editor({
    element: null,
    extensions: recordEditorExtensions(),
  })
  try {
    const richDocJson = {
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 2, blockId: 'hd111111' },
          content: [
            { type: 'text', text: 'Title ', marks: [{ type: 'bold' }, { type: 'textStyle', attrs: { color: '#333' } }] },
            { type: 'inlineMath', attrs: { latex: 'E=mc^2' } },
          ],
        },
        {
          type: 'paragraph',
          attrs: { blockId: 'pa222222' },
          content: [
            { type: 'text', text: 'Link', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] },
            { type: 'text', text: ' ' },
            { type: 'text', text: 'hl', marks: [{ type: 'highlight', attrs: { color: 'yellow' } }, { type: 'italic' }, { type: 'strike' }, { type: 'underline' }] },
            { type: 'text', text: ' ' },
            { type: 'text', text: 'code', marks: [{ type: 'code' }] },
            { type: 'hardBreak' },
            { type: 'mention', attrs: { id: 'page:abc', label: 'Doc', mentionSuggestionChar: '@' } },
          ],
        },
        {
          type: 'blockquote',
          attrs: { blockId: 'bq333333' },
          content: [{ type: 'paragraph', attrs: { blockId: 'bp333334' }, content: [{ type: 'text', text: 'Quote' }] }],
        },
        {
          type: 'bulletList',
          attrs: { blockId: 'bl444444' },
          content: [
            {
              type: 'listItem',
              attrs: { blockId: 'li444445' },
              content: [{ type: 'paragraph', attrs: { blockId: 'lp444446' }, content: [{ type: 'text', text: 'Item' }] }],
            },
          ],
        },
        {
          type: 'orderedList',
          attrs: { blockId: 'ol555555', start: 2 },
          content: [
            {
              type: 'listItem',
              attrs: { blockId: 'li555556' },
              content: [{ type: 'paragraph', attrs: { blockId: 'lp555557' }, content: [{ type: 'text', text: 'Two' }] }],
            },
          ],
        },
        {
          type: 'taskList',
          attrs: { blockId: 'tl565656' },
          content: [
            {
              type: 'taskItem',
              attrs: { blockId: 'ti565657', checked: true },
              content: [{ type: 'paragraph', attrs: { blockId: 'tp565658' }, content: [{ type: 'text', text: 'Done' }] }],
            },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { blockId: 'cb666666', language: 'ts' },
          content: [{ type: 'text', text: 'const x = 1' }],
        },
        {
          type: 'horizontalRule',
          attrs: { blockId: 'hr777777' },
        },
        {
          type: 'image',
          attrs: { blockId: 'im888888', src: '/api/db/file/a.png', alt: 'A', align: 'center', width: 400 },
        },
        {
          type: 'blockMath',
          attrs: { blockId: 'bm999999', latex: '\\int_0^1 x dx' },
        },
        {
          type: 'table',
          attrs: { blockId: 'tb101010' },
          content: [
            {
              type: 'tableRow',
              attrs: { blockId: 'tr101011' },
              content: [
                {
                  type: 'tableHeader',
                  attrs: { blockId: 'th101012', align: 'center', background: '#eee' },
                  content: [{ type: 'paragraph', attrs: { blockId: 'tp101013' }, content: [{ type: 'text', text: 'H' }] }],
                },
              ],
            },
            {
              type: 'tableRow',
              attrs: { blockId: 'tr101014' },
              content: [
                {
                  type: 'tableCell',
                  attrs: { blockId: 'td101015', colspan: 1, rowspan: 1 },
                  content: [{ type: 'paragraph', attrs: { blockId: 'tp101016' }, content: [{ type: 'text', text: 'C' }] }],
                },
              ],
            },
          ],
        },
        {
          type: 'columns',
          attrs: { blockId: 'cs111111', ratios: [1, 2] },
          content: [
            {
              type: 'column',
              attrs: { blockId: 'cl111112' },
              content: [{ type: 'paragraph', attrs: { blockId: 'cp111113' }, content: [{ type: 'text', text: 'L' }] }],
            },
            {
              type: 'column',
              attrs: { blockId: 'cl111114' },
              content: [{ type: 'paragraph', attrs: { blockId: 'cp111115' }, content: [{ type: 'text', text: 'R' }] }],
            },
          ],
        },
        {
          type: 'slide',
          attrs: { blockId: 'sl121212', layout: 'split', title: 'S', bg: '' },
          content: [
            {
              type: 'slideCell',
              content: [{ type: 'paragraph', attrs: { blockId: 'sp121213' }, content: [{ type: 'text', text: 'Slide' }] }],
            },
          ],
        },
        {
          type: 'editorBlock',
          attrs: {
            blockId: 'eb131313',
            id: 'eb131313',
            kind: 'sandbox',
            plugin: 'page-sandbox',
            data: { source: '<div />' },
          },
        },
      ],
    }

    const fromShared = editorSchema.nodeFromJSON(richDocJson)
    fromShared.check()

    const fromTiptap = editor.schema.nodeFromJSON(fromShared.toJSON())
    fromTiptap.check()

    assert.deepEqual(fromShared.toJSON(), fromTiptap.toJSON())
  } finally {
    editor.destroy()
  }
})

test('parseMarkdownBlocks output for slide and taskList validates cleanly in both shared editorSchema and TipTap', () => {
  const editor = new Editor({
    element: null,
    extensions: recordEditorExtensions(),
  })
  try {
    const md = [
      '- [ ] Pending item',
      '- [x] Checked item',
      '',
      ':::slide {layout=split}',
      ':::cell',
      'Cell one',
      ':::',
      '',
      ':::cell',
      '- [x] Nested task',
      ':::',
      ':::',
    ].join('\n')
    const { doc } = parseMarkdownBlocks(md)
    const pmShared = editorSchema.nodeFromJSON(doc)
    pmShared.check()
    const pmTiptap = editor.schema.nodeFromJSON(doc)
    pmTiptap.check()

    editor.commands.setContent('- [ ] Pending\n- [x] Done', { contentType: 'markdown' })
    const roundtripMd = editor.getMarkdown()
    assert.match(roundtripMd, /- \[ \] Pending/)
    assert.match(roundtripMd, /- \[x\] Done/)
  } finally {
    editor.destroy()
  }
})

test('editor-schema.ts has zero DOM, React, or TipTap browser dependencies', async () => {
  const src = await readFile(
    resolve(import.meta.dirname, '../../../type-file-system/src/editor-schema.ts'),
    'utf8',
  )
  const imports = [...src.matchAll(/^\s*import\s+.*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
  assert.deepEqual(imports, ['@tiptap/pm/model'])
  assert.doesNotMatch(src, /\b(window|document|HTMLElement|react)\b/)
})
