import { test } from 'vitest'
import assert from 'node:assert/strict'
import { apiJson } from '@biu/web-client/api-client'
import {
  bootstrapCollectionView,
  invalidateListReads,
  invalidateStatCache,
  listCollection,
  listGroupedCollectionBatch,
  readJson,
  statCollection,
} from './db-client.ts'

test('listCollection shares identical in-flight requests', async () => {
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    calls += 1
    await new Promise((resolve) => setTimeout(resolve, 20))
    return new Response(JSON.stringify({ items: [{ id: 'n1' }], total: 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const [a, b] = await Promise.all([
      listCollection({ path: '/notes', limit: 20 }),
      listCollection({ path: '/notes', limit: 20 }),
    ])
    assert.equal(calls, 1)
    assert.equal(a.total, 1)
    assert.equal(b.items[0]?.id, 'n1')
  } finally {
    globalThis.fetch = original
  }
})

test('listCollection keeps the last page briefly so a remount does not refetch', async () => {
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(JSON.stringify({ items: [{ id: 'n1' }], total: 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    await listCollection({ path: '/notes', limit: 20, query: 'hold' })
    await listCollection({ path: '/notes', limit: 20, query: 'hold' })
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = original
  }
})

test('listCollection shares in-flight fresh requests so grouped reloads do not fan out', async () => {
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    calls += 1
    await new Promise((resolve) => setTimeout(resolve, 20))
    return new Response(JSON.stringify({ items: [{ id: 'n1' }], total: 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const [a, b] = await Promise.all([
      listCollection({ path: '/pages', limit: 50, filters: { $scope: 'personal' }, fresh: true }),
      listCollection({ path: '/pages', limit: 50, filters: { $scope: 'personal' }, fresh: true }),
    ])
    assert.equal(calls, 1)
    assert.equal(a.items[0]?.id, 'n1')
    assert.equal(b.total, 1)
  } finally {
    globalThis.fetch = original
  }
})

test('listCollection fresh skips the brief hold so a write can refetch', async () => {
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(JSON.stringify({ items: [{ id: `n${calls}` }], total: 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const first = await listCollection({ path: '/notes', limit: 20, query: 'fresh-hold' })
    const second = await listCollection({ path: '/notes', limit: 20, query: 'fresh-hold', fresh: true })
    assert.equal(calls, 2)
    assert.equal(first.items[0]?.id, 'n1')
    assert.equal(second.items[0]?.id, 'n2')
  } finally {
    globalThis.fetch = original
  }
})

test('invalidateListReads drops the brief list hold so a write can refetch', async () => {
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(JSON.stringify({ items: [{ id: `n${calls}` }], total: 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const first = await listCollection({ path: '/notes', limit: 20, query: 'after-write' })
    invalidateListReads()
    const second = await listCollection({ path: '/notes', limit: 20, query: 'after-write' })
    assert.equal(calls, 2)
    assert.equal(first.items[0]?.id, 'n1')
    assert.equal(second.items[0]?.id, 'n2')
  } finally {
    globalThis.fetch = original
  }
})

test('readJson shares identical in-flight GET requests', async () => {
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    calls += 1
    await new Promise((resolve) => setTimeout(resolve, 20))
    return new Response(JSON.stringify({ schema: { fields: {} } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const [a, b] = await Promise.all([
      readJson<{ schema: { fields: object } }>('/api/db/stat?path=/tasks'),
      readJson<{ schema: { fields: object } }>('/api/db/stat?path=/tasks'),
    ])
    assert.equal(calls, 1)
    assert.ok(a.schema)
    assert.ok(b.schema)
  } finally {
    globalThis.fetch = original
  }
})

test('view reads recover once from empty or truncated JSON without sharing a failed response', async () => {
  const original = globalThis.fetch
  const options: Array<RequestInit | undefined> = []
  globalThis.fetch = (async (_path, init) => {
    options.push(init)
    return new Response(options.length === 1 ? '' : JSON.stringify({ items: [{ id: 'recovered' }], total: 1 }), { status: 200 })
  }) as typeof fetch
  try {
    invalidateListReads()
    const [a, b] = await Promise.all([
      listCollection({ path: '/pages', limit: 20, query: 'empty-response-retry' }),
      listCollection({ path: '/pages', limit: 20, query: 'empty-response-retry' }),
    ])
    assert.equal(options.length, 2)
    assert.equal(options[1]?.cache, 'no-store')
    assert.equal(a.items[0].id, 'recovered')
    assert.equal(b.items[0].id, 'recovered')
  } finally { globalThis.fetch = original; invalidateListReads() }
})

test('persistent malformed JSON reports the endpoint and status after one read retry', async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => { calls++; return new Response('{"items":', { status: 200 }) }) as typeof fetch
  try {
    await assert.rejects(readJson('/api/db/list?path=/pages', undefined, { fresh: true }), error => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /\/api\/db\/list/)
      assert.match(error.message, /HTTP 200/)
      assert.equal((error as { body?: { code?: string } }).body?.code, 'INVALID_JSON_RESPONSE')
      return true
    })
    assert.equal(calls, 2)
  } finally { globalThis.fetch = original }
})

test('invalid write responses and HTTP errors are never retried automatically', async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => { calls++; return new Response('', { status: 200 }) }) as typeof fetch
  try {
    await assert.rejects(readJson('/api/db/update', { method: 'POST', body: '{}' }))
    assert.equal(calls, 1)
    globalThis.fetch = (async () => { calls++; return new Response('upstream unavailable', { status: 503 }) }) as typeof fetch
    await assert.rejects(readJson('/api/db/list', undefined, { fresh: true }), error => {
      assert.equal((error as { status?: number }).status, 503)
      return true
    })
    assert.equal(calls, 2)
  } finally { globalThis.fetch = original }
})

test('431 responses identify an oversized request instead of a JSON parsing failure', async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => { calls++; return new Response('', { status: 431 }) }) as typeof fetch
  try {
    await assert.rejects(readJson('/api/db/list?path=/pages', undefined, { fresh: true }), error => {
      assert.match((error as Error).message, /请求头或查询地址过大/)
      assert.equal((error as { body?: { code?: string } }).body?.code, 'REQUEST_HEADERS_TOO_LARGE')
      return true
    })
    assert.equal(calls, 1)
  } finally { globalThis.fetch = original }
})

test('invalidateListReads also clears apiJson brief GET hold cache', async () => {
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(JSON.stringify({ v: calls }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    invalidateListReads()
    const first = await apiJson<{ v: number }>('/api/db/stat?path=/sync-hold-test')
    invalidateListReads()
    const second = await apiJson<{ v: number }>('/api/db/stat?path=/sync-hold-test')
    assert.equal(calls, 2)
    assert.equal(first.v, 1)
    assert.equal(second.v, 2)
  } finally {
    invalidateListReads()
    globalThis.fetch = original
  }
})

test('statCollection caches per-path stat and deduplicates concurrent callers', async () => {
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    calls += 1
    await new Promise((r) => setTimeout(r, 15))
    return new Response(JSON.stringify({ kind: 'collection', label: '插件' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    invalidateStatCache()
    const [a, b] = await Promise.all([
      statCollection<{ label: string }>('/plugins'),
      statCollection<{ label: string }>('/plugins'),
    ])
    const c = await statCollection<{ label: string }>('/plugins')
    assert.equal(calls, 1)
    assert.equal(a.label, '插件')
    assert.equal(b.label, '插件')
    assert.equal(c.label, '插件')
  } finally {
    invalidateStatCache()
    globalThis.fetch = original
  }
})

test('listGroupedCollectionBatch deduplicates identical POST requests and clears on invalidateListReads', async () => {
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    calls += 1
    await new Promise((r) => setTimeout(r, 15))
    return new Response(JSON.stringify({ buckets: [{ key: 'a', items: [{ id: '1' }], total: 1 }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    invalidateListReads()
    const opts = { path: '/plugins', groups: [{ key: 'a', filters: { status: 'a' }, limit: 20, offset: 0 }] }
    const [r1, r2] = await Promise.all([listGroupedCollectionBatch(opts), listGroupedCollectionBatch(opts)])
    const r3 = await listGroupedCollectionBatch(opts)
    assert.equal(calls, 1)
    assert.equal(r1.buckets[0]?.total, 1)
    assert.equal(r2.buckets[0]?.total, 1)
    assert.equal(r3.buckets[0]?.total, 1)

    invalidateListReads()
    await listGroupedCollectionBatch(opts)
    assert.equal(calls, 2)
  } finally {
    invalidateListReads()
    globalThis.fetch = original
  }
})

test('bootstrapCollectionView seeds stat cache and gracefully returns null on 404', async () => {
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls += 1
    const url = String(input)
    if (url.includes('/api/db/view-bootstrap') && calls === 1) {
      return new Response(
        JSON.stringify({
          path: '/pages',
          stat: { kind: 'collection', label: '页面' },
          savedViews: [],
          tags: [],
          list: { items: [{ id: 'p1' }], total: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ error: 'not found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    invalidateStatCache()
    invalidateListReads()
    const boot = await bootstrapCollectionView({
      path: '/pages',
      includeSavedViews: true,
      includeTags: true,
      list: { limit: 20, offset: 0 },
    })
    assert.ok(boot?.list)
    assert.equal(boot.list.total, 1)
    // Subsequent statCollection hits seeded cache without a network call
    const stat = await statCollection<{ label: string }>('/pages')
    assert.equal(stat.label, '页面')
    assert.equal(calls, 1)

    // 404 returns null cleanly for fallback
    const fallback = await bootstrapCollectionView({ path: '/legacy', includeSavedViews: true })
    assert.equal(fallback, null)
  } finally {
    invalidateStatCache()
    invalidateListReads()
    globalThis.fetch = original
  }
})

test('scoped invalidateListReads(collection) only invalidates that collection and preserves other collections caches', async () => {
  const counts = new Map<string, number>()
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    let col = ''
    if (url.includes('/api/db/grouped-list') && typeof init?.body === 'string') {
      col = (JSON.parse(init.body) as { path?: string }).path ?? ''
    } else {
      const parsed = new URL(url, 'http://localhost')
      col = parsed.searchParams.get('path') ?? ''
    }
    const nextCount = (counts.get(col) ?? 0) + 1
    counts.set(col, nextCount)
    if (url.includes('/api/db/grouped-list')) {
      return new Response(
        JSON.stringify({ buckets: [{ key: 'a', items: [{ id: `${col}-${nextCount}` }], total: 1 }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(
      JSON.stringify({ items: [{ id: `${col}-${nextCount}` }], total: 1 }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch

  try {
    invalidateListReads()
    const pagesGroup = { path: '/pages', groups: [{ key: 'a', filters: { status: 'a' }, limit: 20, offset: 0 }] }
    const pluginsGroup = { path: '/plugins', groups: [{ key: 'a', filters: { status: 'a' }, limit: 20, offset: 0 }] }

    // Prime listReadCache and groupedBatchCache across /pages, /agents, /plugins, /tags
    await listCollection({ path: '/pages', limit: 20 })
    await listCollection({ path: '/agents', limit: 20 })
    await listCollection({ path: '/tags', limit: 20 })
    await listGroupedCollectionBatch(pagesGroup)
    await listGroupedCollectionBatch(pluginsGroup)

    assert.equal(counts.get('/pages'), 2)
    assert.equal(counts.get('/agents'), 1)
    assert.equal(counts.get('/tags'), 1)
    assert.equal(counts.get('/plugins'), 1)

    // Invalidate ONLY /pages (even with a record sub-path /pages/p1)
    invalidateListReads('/pages/p1')

    // /agents, /tags, /plugins MUST remain cached (0 additional fetches)
    await listCollection({ path: '/agents', limit: 20 })
    await listCollection({ path: '/tags', limit: 20 })
    await listGroupedCollectionBatch(pluginsGroup)
    assert.equal(counts.get('/agents'), 1)
    assert.equal(counts.get('/tags'), 1)
    assert.equal(counts.get('/plugins'), 1)

    // /pages MUST re-fetch both list and grouped batch
    await listCollection({ path: '/pages', limit: 20 })
    await listGroupedCollectionBatch(pagesGroup)
    assert.equal(counts.get('/pages'), 4)
  } finally {
    invalidateListReads()
    globalThis.fetch = original
  }
})

test('aborting one caller does not cancel another caller sharing singleflight bootstrap/list/stat requests', async () => {
  const original = globalThis.fetch
  let resolveFetch!: (res: Response) => void
  let calls = 0
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1
    return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      })
      resolveFetch = resolve
    })
  }) as typeof fetch

  try {
    invalidateStatCache()
    invalidateListReads()
    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const p1 = bootstrapCollectionView({
      path: '/pages',
      includeSavedViews: true,
      signal: ac1.signal,
      list: { limit: 20, offset: 0 },
    })
    // Caller 1 aborts synchronously before Caller 2 joins the same in-flight key (exact browser reload race)
    ac1.abort()
    const p2 = bootstrapCollectionView({
      path: '/pages',
      includeSavedViews: true,
      signal: ac2.signal,
      list: { limit: 20, offset: 0 },
    })

    await assert.rejects(() => p1, (err: unknown) => err instanceof Error && err.name === 'AbortError')
    resolveFetch(
      new Response(
        JSON.stringify({
          path: '/pages',
          stat: { kind: 'collection', schema: { fields: { title: { type: 'string' } } } },
          savedViews: [],
          tags: [],
          list: { items: [{ id: 'p-1', title: '页面一' }], total: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const result = await p2
    assert.equal(calls, 1)
    assert.equal(result?.list?.total, 1)
    assert.equal(result?.list?.items[0]?.id, 'p-1')
  } finally {
    invalidateStatCache()
    invalidateListReads()
    globalThis.fetch = original
  }
})

test('listCollection aborts superseded network fetch when sole caller aborts, and preserves fetch when another caller shares it', async () => {
  const original = globalThis.fetch
  const fetchSignals: AbortSignal[] = []
  const resolvers: Array<(res: Response) => void> = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.signal) fetchSignals.push(init.signal)
    return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      })
      resolvers.push(resolve)
    })
  }) as typeof fetch

  try {
    invalidateListReads()
    // 1. Sole caller aborts -> underlying HTTP signal is aborted immediately
    const soloCtrl = new AbortController()
    const soloPromise = listCollection({ path: '/data', limit: 50, signal: soloCtrl.signal })
    assert.equal(fetchSignals.length, 1)
    soloCtrl.abort()
    await assert.rejects(() => soloPromise, (err: unknown) => err instanceof Error && err.name === 'AbortError')
    assert.equal(fetchSignals[0]?.aborted, true)

    // 2. Two concurrent callers share in-flight request; Caller 1 aborts -> underlying fetch stays alive for Caller 2
    const c1 = new AbortController()
    const c2 = new AbortController()
    const p1 = listCollection({ path: '/data', limit: 50, signal: c1.signal })
    const p2 = listCollection({ path: '/data', limit: 50, signal: c2.signal })
    assert.equal(fetchSignals.length, 2)
    c1.abort()
    await assert.rejects(() => p1, (err: unknown) => err instanceof Error && err.name === 'AbortError')
    assert.equal(fetchSignals[1]?.aborted, false)
    resolvers[1]?.(
      new Response(JSON.stringify({ items: [{ id: 'pages::p1' }], total: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const page2 = await p2
    assert.equal(page2.total, 1)
  } finally {
    invalidateListReads()
    globalThis.fetch = original
  }
})
