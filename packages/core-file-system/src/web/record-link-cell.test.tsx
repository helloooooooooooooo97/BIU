import { test } from 'vitest'
import assert from 'node:assert/strict'
import { fireEvent, render, waitFor } from '@testing-library/react'
import { RecordLinkChips } from './record-link-cell.tsx'

test('parent and depend chips show title, not the record id', () => {
  const { container } = render(
    <RecordLinkChips
      field={{ type: 'ref' }}
      fieldKey="parentId"
      value="rec-1"
      records={[{ id: 'rec-1', title: '封面页' }]}
    />,
  )
  const title = container.querySelector('.fsdb-ref-chip-title')
  assert.equal(title?.textContent, '封面页')
  assert.equal(container.textContent?.includes('rec-1'), false)
})

test('depend chips resolve title from the same table when the row is off this page', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    assert.match(url, /\/api\/db\/read/)
    assert.match(url, /n2/)
    return new Response(JSON.stringify({ value: { id: 'n2', title: '依赖页' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const { container } = render(
      <RecordLinkChips
        field={{ type: 'multi-ref' }}
        fieldKey="dependsOn"
        value={['n2']}
        collectionPath="/notes"
        records={[{ id: 'n1', title: '当前' }]}
      />,
    )
    await waitFor(() => {
      assert.equal(container.querySelector('.fsdb-ref-chip-title')?.textContent, '依赖页')
    })
    assert.equal(container.textContent?.includes('n2'), false)
  } finally {
    globalThis.fetch = original
  }
})

test('cross-table ref chips load the title from field.collection', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    assert.match(url, /\/api\/db\/read/)
    assert.match(url, /%2Fpages%2Fp012/)
    return new Response(JSON.stringify({ value: { id: 'p012', title: '算法笔记' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const { container } = render(
      <RecordLinkChips
        field={{ type: 'ref', collection: '/pages' }}
        fieldKey="pageId"
        value="p012"
        collectionPath="/editor-blocks"
        records={[{ id: 'p012::aaaa', title: 'Two Sum' }]}
      />,
    )
    await waitFor(() => {
      assert.equal(container.querySelector('.fsdb-ref-chip-title')?.textContent, '算法笔记')
    })
  } finally {
    globalThis.fetch = original
  }
})

test('table chips do not fetch missing peers on first paint', async () => {
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(JSON.stringify({ value: { id: 'n2', title: '依赖页' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const { container } = render(
      <RecordLinkChips
        field={{ type: 'ref' }}
        fieldKey="parentId"
        value="n2"
        collectionPath="/notes"
        records={[{ id: 'n1', title: '当前' }]}
        deferMissing
      />,
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(calls, 0)
    assert.equal(container.querySelector('.fsdb-ref-chip-title')?.textContent, 'n2')
  } finally {
    globalThis.fetch = original
  }
})

test('cross-table chips share one read for the same peer id', async () => {
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls += 1
    const url = String(input)
    assert.match(url, /%2Fpages%2Fp-share-1/)
    return new Response(JSON.stringify({ value: { id: 'p-share-1', title: '同一页' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const { container } = render(
      <div>
        <RecordLinkChips
          field={{ type: 'ref', collection: '/pages' }}
          fieldKey="pageId"
          value="p-share-1"
          collectionPath="/editor-blocks"
        />
        <RecordLinkChips
          field={{ type: 'ref', collection: '/pages' }}
          fieldKey="pageId"
          value="p-share-1"
          collectionPath="/editor-blocks"
        />
      </div>,
    )
    await waitFor(() => {
      const titles = [...container.querySelectorAll('.fsdb-ref-chip-title')].map((node) => node.textContent)
      assert.deepEqual(titles, ['同一页', '同一页'])
    })
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = original
  }
})

test('ref chips render titles without printing raw ids and invoke onOpen on click', () => {
  const opened: string[] = []
  const { container } = render(
    <RecordLinkChips
      field={{ type: 'ref', collection: '/pages' }}
      fieldKey="pageId"
      value="rec-long-12345678"
      collectionPath="/editor-blocks"
      records={[{ id: 'rec-long-12345678', title: '目标文档' }]}
      onOpen={(id) => opened.push(id)}
    />,
  )
  assert.equal(container.querySelector('.fsdb-ref-id'), null)
  assert.equal(container.querySelector('.fsdb-ref-chip-title')?.textContent, '目标文档')
  assert.equal(container.textContent?.includes('rec-long'), false)
  const btn = container.querySelector('button.fsdb-ref-chip') as HTMLButtonElement
  assert.ok(btn)
  fireEvent.click(btn)
  assert.deepEqual(opened, ['rec-long-12345678'])
})

test('missing or trashed parent ref renders a non-clickable muted badge instead of raw id or 404 link', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: 'not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch
  try {
    const { container } = render(
      <RecordLinkChips
        field={{ type: 'ref' }}
        fieldKey="parentId"
        value="trashed-parent-1"
        collectionPath="/pages"
        records={[]}
      />,
    )
    await waitFor(() => {
      const missing = container.querySelector('[data-testid="fsdb-ref-missing"]')
      assert.ok(missing)
      assert.equal(missing.tagName, 'SPAN')
      assert.equal(missing.textContent, '上级已移除')
    })
    assert.equal(container.querySelector('button'), null)
    assert.equal(container.textContent?.includes('trashed-parent-1'), false)
  } finally {
    globalThis.fetch = original
  }
})

test('multiple missing peer ids across chips batch into a single /api/db/list $ids request', async () => {
  const urls: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    urls.push(url)
    assert.match(url, /\/api\/db\/list/)
    assert.match(url, /batch-a/)
    assert.match(url, /batch-b/)
    return new Response(
      JSON.stringify({
        items: [
          { id: 'batch-a', title: '批量甲' },
          { id: 'batch-b', title: '批量乙' },
        ],
        total: 2,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }) as typeof fetch
  try {
    const { container } = render(
      <div>
        <RecordLinkChips
          field={{ type: 'ref', collection: '/pages' }}
          fieldKey="pageId"
          value="batch-a"
          collectionPath="/editor-blocks"
        />
        <RecordLinkChips
          field={{ type: 'ref', collection: '/pages' }}
          fieldKey="pageId"
          value="batch-b"
          collectionPath="/editor-blocks"
        />
      </div>,
    )
    await waitFor(() => {
      const titles = [...container.querySelectorAll('.fsdb-ref-chip-title')].map((node) => node.textContent)
      assert.deepEqual(titles, ['批量甲', '批量乙'])
    })
    assert.equal(urls.length, 1)
  } finally {
    globalThis.fetch = original
  }
})
