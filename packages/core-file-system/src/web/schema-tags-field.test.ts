/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { FieldValuePop } from './field-value-pop.tsx'
import { getInspectorDbPath, resetInspectorDbPathMemory } from './inspector-db-route.ts'
import { TagPackEditor, tagChipLabel, tagPropertyCount } from './schema-field.tsx'
import { SchemaChips, TagFieldChips } from './tag-chip-helpers.tsx'
import { OPEN_TAG_EVENT, hydrateTagsFromBootstrap, jumpTag, listenOpenTag, registerTagFieldKey } from './tag-catalog.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  resetInspectorDbPathMemory()
})

test('type pack fields cannot reuse file-system keys or labels', () => {
  assert.equal(registerTagFieldKey('标签'), null)
  assert.equal(registerTagFieldKey('tag'), null)
  assert.equal(registerTagFieldKey('标题'), null)
  assert.equal(registerTagFieldKey('title'), null)
  const ok = registerTagFieldKey('复杂度')
  assert.match(String(ok), /^\d+$/)
  assert.equal(registerTagFieldKey('复杂度', { keys: [ok!], labels: ['复杂度'] }), null)
})

test('tag chips jump to the tag record in inspector or delegate to custom onOpen handler', () => {
  const customOpened: string[] = []
  const view = render(
    createElement(SchemaChips, {
      value: { tags: ['need'] },
      tags: [{ id: 'need', label: '需求', fields: [{ key: 'p1', label: '优先级', type: 'string' }] }],
      onOpen: (id: string) => customOpened.push(id),
    }),
  )
  const chip = view.container.querySelector<HTMLElement>('.biu-tag')
  assert.ok(chip)
  fireEvent.click(chip)
  assert.deepEqual(customOpened, ['need'])
  cleanup()

  // Without custom handler, jumpTag opens the tag in the right inspector, and listenOpenTag handles OPEN_TAG_EVENT
  hydrateTagsFromBootstrap([{ id: 'need', title: '需求', fields: [] }])
  assert.equal(OPEN_TAG_EVENT, 'biu:open-tag')
  jumpTag('need')
  assert.match(getInspectorDbPath('database:/tags'), /\/tags\/(?:view\/[^/]+\/)?record\/need$/)

  resetInspectorDbPathMemory()
  const stop = listenOpenTag()
  try {
    window.dispatchEvent(new CustomEvent(OPEN_TAG_EVENT, { detail: { id: 'need' } }))
    assert.match(getInspectorDbPath('database:/tags'), /\/tags\/(?:view\/[^/]+\/)?record\/need$/)
  } finally {
    stop()
  }
})

test('FieldValuePop opens popover on host click but ignores clicks inside .biu-tag-wrap', () => {
  hydrateTagsFromBootstrap([{ id: 'need', title: '需求', fields: [] }])
  const view = render(
    createElement(FieldValuePop, {
      record: { id: 'p1', title: '页面一' },
      fieldKey: 'tag',
      field: { type: 'tag', label: '标签', writable: true },
      value: { tags: ['need'] },
      collectionPath: '/pages',
      onSubmit: () => undefined,
    }),
  )

  // Clicking on the tag chip inside .biu-tag-wrap does not open the cell popover
  const tagWrap = view.container.querySelector<HTMLElement>('.biu-tag-wrap')
  assert.ok(tagWrap)
  fireEvent.click(tagWrap)
  assert.equal(document.body.querySelector('.fsdb-cell-pop'), null)

  // Clicking on the surrounding host opens the cell popover
  const host = view.container.querySelector<HTMLElement>('.fsdb-pop-host')
  assert.ok(host)
  fireEvent.click(host)
  assert.ok(document.body.querySelector('.fsdb-cell-pop'))

  const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  assert.match(css, /\.fsdb-page \.fsdb-detail-aside \.tasks-table\.is-wrap \.fsdb-pop-host:has\(\.biu-tags\)[\s\S]*?width:100%/)
})

test('tag pack editor persists single-pack deletion and archives/restores fields cleanly', async () => {
  hydrateTagsFromBootstrap([
    {
      id: 'pack-hard-del',
      title: '需求',
      fields: [
        { key: 'f1', label: '估算', type: 'number' },
        { key: 'f2', label: '备注', type: 'string' },
      ],
    },
  ])
  const updates: Array<Record<string, unknown>> = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.includes('/api/db/tags') && init?.body) {
      updates.push(JSON.parse(String(init.body)) as Record<string, unknown>)
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const view = render(createElement(TagPackEditor, { tagId: 'pack-hard-del' }))
  assert.ok(view.getByTestId('fsdb-tag-fields'))
  const deleteBtn = view.container.querySelector<HTMLButtonElement>('button[aria-label="删除 估算"]')
  assert.ok(deleteBtn)

  fireEvent.click(deleteBtn)
  await waitFor(() => {
    assert.equal(updates.length >= 1, true)
  })
  // Persists only the modified single pack, marks deleted field archived, and shows archived section
  const sentTags = (updates[0]?.tags ?? []) as Array<{ id?: string; fields?: Array<{ key?: string; deleted?: boolean }> }>
  assert.equal(sentTags.length, 1)
  assert.equal(sentTags[0]?.id, 'pack-hard-del')
  assert.equal(sentTags[0]?.fields?.find((f) => f.key === 'f1')?.deleted, true)
  assert.equal(sentTags[0]?.fields?.find((f) => f.key === 'f2')?.deleted, undefined)
  assert.ok(view.getByTestId('fsdb-tag-archived-fields'))
})

test('tag pack property chips use the field glyph instead of the tag icon', () => {
  const view = render(
    createElement(TagFieldChips, {
      value: [
        { key: 'num1', label: '评分', type: 'number' },
        { key: 'dead', label: '已删除', type: 'string', deleted: true },
      ],
    }),
  )
  const glyph = view.container.querySelector('.fsdb-field-glyph')
  assert.ok(glyph)
  assert.equal(glyph.getAttribute('data-kind'), 'num')
  assert.match(view.container.textContent ?? '', /评分/)
  assert.doesNotMatch(view.container.textContent ?? '', /已删除/)
})

test('tag tag label appends the live property count', () => {
  assert.equal(tagPropertyCount({ fields: [{}, { deleted: true }, {}] }), 2)
  assert.equal(tagChipLabel({ id: 'need', label: '需求', fields: [{}, {}, {}] }), '需求 3')
  assert.equal(tagChipLabel(undefined, '需求'), '需求 0')
})
