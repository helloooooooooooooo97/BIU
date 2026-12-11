import { afterEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { useRef } from 'react'
import { cleanup, render, waitFor } from '@testing-library/react'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema, type DbRecord } from '@biu/type-file-system'
import type { EditorDoc } from '@biu/type-file-system/editor-doc'
import {
  BIU_CLIENT_ID_HEADER,
  CLIENT_TAB_ID,
  invalidateListReads,
  readJson,
  withClientTabHeaders,
} from './db-client.ts'
import { emitFsdbChangeWithMeta } from './fsdb-events.ts'
import { liveRecordShouldPull } from './live-db-record.ts'
import {
  clearRecordPrefetchCache,
  invalidatePrefetchedForFsdbChange,
  peekPrefetchedContent,
  prefetchRecordNow,
  rememberPrefetchedContent,
  rememberPrefetchedRecord,
} from './record-prefetch.ts'
import { useBrowserSseSync } from './use-browser-sse-sync.ts'
import { CollectionBrowser } from './browser.tsx'

if (typeof window.matchMedia !== 'function') {
  window.matchMedia = () =>
    ({
      matches: false,
      media: '',
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return false
      },
    }) as MediaQueryList
}

afterEach(() => {
  cleanup()
  invalidateListReads()
  clearRecordPrefetchCache()
})

const schema: CollectionSchema = {
  labelField: 'title',
  fields: {
    ...REQUIRED_RECORD_FIELDS,
    title: { type: 'string' },
    content: { type: 'file' },
  },
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

test('attaches stable X-Biu-Client-Id header on write requests', async () => {
  const seenHeaders: Array<{ url: string; clientId: string | null }> = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    seenHeaders.push({ url: String(input), clientId: headers.get(BIU_CLIENT_ID_HEADER) })
    return jsonResponse({ ok: true })
  }) as typeof fetch
  try {
    await readJson('/api/db/content', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    await readJson('/api/db/update', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    await readJson('/api/db/create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    await readJson('/api/db/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(seenHeaders.length, 4)
    for (const item of seenHeaders) {
      assert.equal(item.clientId, CLIENT_TAB_ID, `expected CLIENT_TAB_ID on ${item.url}`)
    }
    const merged = withClientTabHeaders({ 'content-type': 'application/json' }) as Record<string, string>
    assert.equal(merged[BIU_CLIENT_ID_HEADER], CLIENT_TAB_ID)
    assert.equal(merged['content-type'], 'application/json')
  } finally {
    globalThis.fetch = original
  }
})

test('liveRecordShouldPull suppresses self-write echoes and stale content versions', () => {
  assert.equal(
    liveRecordShouldPull({ scope: 'content', path: '/pages/p1' }, '/pages', 'p1', { originClientId: CLIENT_TAB_ID, version: 5 }, 4),
    false,
  )
  assert.equal(
    liveRecordShouldPull({ scope: 'content', path: '/pages/p1' }, '/pages', 'p1', { originClientId: 'other-tab', version: 4 }, 4),
    false,
  )
  assert.equal(
    liveRecordShouldPull({ scope: 'content', path: '/pages/p1' }, '/pages', 'p1', { originClientId: 'other-tab', version: 5 }, 4),
    true,
  )
  assert.equal(
    liveRecordShouldPull({ scope: 'records', path: '/pages/p1' }, '/pages', 'p1', { originClientId: CLIENT_TAB_ID }),
    false,
  )
  assert.equal(
    liveRecordShouldPull({ scope: 'records', path: '/pages/p1' }, '/pages', 'p1', { originClientId: 'other-tab' }),
    true,
  )
})

test('useBrowserSseSync skips self-write/stale content echoes, respects quietUntil, and avoids pullDetailBody on field-only record updates', async () => {
  const pullDetailBody = vi.fn()
  const pullDetailRecord = vi.fn()
  const refreshOpenDetail = vi.fn()
  const quietUntil = { current: 0 }
  const contentVersions = new Map<string, number>([['/pages/p1', 3]])

  function Harness() {
    const dataPathRef = useRef('/pages')
    const detailIdRef = useRef<string | null>('p1')
    const contentVersionsRef = useRef(contentVersions)
    const pageRef = useRef<HTMLDivElement | null>(null)
    const itemsRef = useRef<DbRecord[]>([{ id: 'p1', title: 'Page 1' }])
    const totalRef = useRef(1)
    const groupByRef = useRef('')
    const treeKidsByParentRef = useRef<Record<string, DbRecord[]>>({})
    const loadTreeKidsRef = useRef(async () => {})
    const reloadRef = useRef(async () => true)
    const syncViewsRef = useRef(async () => {})
    useBrowserSseSync({
      hasStaticSource: false,
      collectionPath: '/pages',
      dataPath: '/pages',
      dataPathRef,
      detailIdRef,
      contentVersionsRef,
      pageRef,
      itemsRef,
      totalRef,
      groupByRef,
      quietUntilRef: quietUntil,
      treeKidsByParentRef,
      loadTreeKidsRef,
      reloadRef,
      syncViewsRef,
      deltaView: {
        q: '',
        filter: undefined,
        sortField: 'title',
        sorts: [],
        groupBy: '',
        parentField: undefined,
        treeOn: false,
      },
      applyPendingDetailPatches: (r) => r,
      setItems: () => {},
      setTotal: () => {},
      setGroupBuckets: () => {},
      setDetailRow: () => {},
      pullDetailBody,
      pullDetailRecord,
      refreshOpenDetail,
    })
    return <div ref={pageRef} />
  }

  render(<Harness />)

  // 1. Self-write content echo -> skipped
  emitFsdbChangeWithMeta({ scope: 'content', path: '/pages/p1' }, { originClientId: CLIENT_TAB_ID, version: 4 })
  assert.equal(pullDetailBody.mock.calls.length, 0)

  // 2. Remote content echo with stale/known version -> skipped
  emitFsdbChangeWithMeta({ scope: 'content', path: '/pages/p1' }, { originClientId: 'other-tab', version: 3 })
  assert.equal(pullDetailBody.mock.calls.length, 0)

  // 3. Remote content update with newer version -> pulls body
  emitFsdbChangeWithMeta({ scope: 'content', path: '/pages/p1' }, { originClientId: 'other-tab', version: 4 })
  assert.equal(pullDetailBody.mock.calls.length, 1)

  // 4. Self-write records event -> skipped
  emitFsdbChangeWithMeta({ scope: 'records', path: '/pages' }, { originClientId: CLIENT_TAB_ID })
  await new Promise((r) => setTimeout(r, 160))
  assert.equal(pullDetailRecord.mock.calls.length, 0)
  assert.equal(refreshOpenDetail.mock.calls.length, 0)

  // 5. Remote records event during quietUntil -> skipped
  quietUntil.current = Date.now() + 2000
  emitFsdbChangeWithMeta({ scope: 'records', path: '/pages' }, { originClientId: 'other-tab' })
  await new Promise((r) => setTimeout(r, 160))
  assert.equal(pullDetailRecord.mock.calls.length, 0)
  assert.equal(refreshOpenDetail.mock.calls.length, 0)

  // 6. Remote pure field-only records update after quietUntil -> pullDetailRecord ONLY (NOT pullDetailBody/refreshOpenDetail)
  quietUntil.current = 0
  emitFsdbChangeWithMeta({ scope: 'records', path: '/pages' }, { originClientId: 'other-tab' })
  await new Promise((r) => setTimeout(r, 160))
  assert.equal(pullDetailRecord.mock.calls.length, 1)
  assert.equal(refreshOpenDetail.mock.calls.length, 0)
  assert.equal(pullDetailBody.mock.calls.length, 1)
})

test('prefetchRecordNow sends includeBody=0 and synthesizes fallback value when doc is returned without value', async () => {
  const urls: string[] = []
  const doc: EditorDoc = {
    type: 'doc',
    content: [{ type: 'paragraph', attrs: { blockId: 'b1' }, content: [{ type: 'text', text: 'Prefetched body' }] }],
  }
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    urls.push(url)
    if (url.includes('/api/db/content?')) return jsonResponse({ doc, version: 7, yjsSnapshot: 'AQIDBA==' })
    if (url.includes('/api/db/read?')) return jsonResponse({ value: { id: 'p9', title: 'Warm Page' } })
    return jsonResponse({})
  }) as typeof fetch
  try {
    prefetchRecordNow('/pages/p9')
    await waitFor(() => {
      assert.ok(peekPrefetchedContent('/pages/p9'))
    })
    assert.ok(urls.some((u) => u.includes('/api/db/content?path=%2Fpages%2Fp9&includeBody=0&includeYjs=1')))
    const cached = peekPrefetchedContent('/pages/p9')!
    assert.equal(cached.version, 7)
    assert.deepEqual(cached.doc, doc)
    assert.equal(cached.yjsSnapshot, 'AQIDBA==')
    assert.equal(cached.value, 'Prefetched body')
  } finally {
    globalThis.fetch = original
  }
})

test('opening a hover-prefetched record reuses fresh cache without firing redundant /api/db/read or /api/db/content', async () => {
  const hits: string[] = []
  const doc: EditorDoc = {
    type: 'doc',
    content: [{ type: 'paragraph', attrs: { blockId: 'b1' }, content: [{ type: 'text', text: 'Instant body' }] }],
  }
  rememberPrefetchedRecord('/pages/p1', { id: 'p1', title: 'Instant Page' })
  rememberPrefetchedContent('/pages/p1', { doc, yjsSnapshot: 'U05BUA==', version: 2 })

  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/db/content?')) {
      hits.push(`content:${url}`)
      return jsonResponse({ doc, version: 2 })
    }
    if (url.includes('/api/db/read?')) {
      hits.push(`read:${url}`)
      return jsonResponse({ value: { id: 'p1', title: 'Instant Page' } })
    }
    if (url.includes('/api/db/stat?')) {
      return jsonResponse({ schema, items: [], total: 0 })
    }
    return jsonResponse({})
  }) as typeof fetch

  try {
    const { rerender } = render(
      <CollectionBrowser
        embed
        collectionPath="/pages"
        title="页面"
        blurb=""
        routeRecordId="p1"
        tables={[{ id: 'pages', path: '/pages', kind: 'collection', label: '页面', view: { moduleId: 'pages', route: '/pages', title: '页面' } }]}
        chrome={{
          Content: ({ value, status, yjsSnapshot, collaborativeYjs }) =>
            status === 'ready' ? (
              <div
                data-testid="instant-editor"
                data-yjs-snapshot={yjsSnapshot ?? ''}
                data-collab-yjs={String(Boolean(collaborativeYjs))}
              >
                {String(value ?? '')}
              </div>
            ) : null,
        }}
      />,
    )
    await waitFor(
      () => {
        const el = document.querySelector('[data-testid="instant-editor"]')
        assert.equal(el?.textContent, 'Instant body')
        assert.equal(el?.getAttribute('data-yjs-snapshot'), 'U05BUA==')
        assert.equal(el?.getAttribute('data-collab-yjs'), 'true')
      },
      { timeout: 5000 },
    )
    assert.equal(hits.length, 0, `expected zero redundant /api/db/read or /api/db/content calls, got ${hits.join(',')}`)

    // After fsdb:change invalidation, opening another/invalidated record DOES fetch with includeBody=0
    invalidatePrefetchedForFsdbChange({ scope: 'records', path: '/pages/p1' })
    rerender(
      <CollectionBrowser
        embed
        collectionPath="/pages"
        title="页面"
        blurb=""
        routeRecordId="p2"
        tables={[{ id: 'pages', path: '/pages', kind: 'collection', label: '页面', view: { moduleId: 'pages', route: '/pages', title: '页面' } }]}
        chrome={{
          Content: ({ value, status }) =>
            status === 'ready' ? <div data-testid="instant-editor">{String(value ?? '')}</div> : null,
        }}
      />,
    )
    await waitFor(() => {
      assert.ok(hits.some((h) => h.includes('/api/db/content?path=%2Fpages%2Fp2&includeBody=0')))
      assert.ok(hits.some((h) => h.includes('/api/db/read?path=%2Fpages%2Fp2')))
    })
  } finally {
    globalThis.fetch = original
  }
})
