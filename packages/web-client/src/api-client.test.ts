import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  abortApiScope,
  apiFetch,
  ApiHttpError,
  apiJson,
  invalidateApiInflight,
  registerApiRequestInterceptor,
} from './api-client.ts'

test('apiJson deduplicates concurrent GET requests and throws ApiHttpError on non-2xx', async () => {
  invalidateApiInflight()
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls += 1
    const url = String(input)
    if (url.includes('/fail')) {
      return new Response(JSON.stringify({ error: 'denied', code: 'FORBIDDEN' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ ok: true, calls }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  try {
    const [a, b] = await Promise.all([
      apiJson<{ ok: boolean; calls: number }>('/api/test-dedupe', undefined, { dedupeHoldMs: 50 }),
      apiJson<{ ok: boolean; calls: number }>('/api/test-dedupe', undefined, { dedupeHoldMs: 50 }),
    ])
    assert.equal(calls, 1)
    assert.deepEqual(a, { ok: true, calls: 1 })
    assert.deepEqual(b, { ok: true, calls: 1 })

    await assert.rejects(
      () => apiJson('/api/fail', undefined, { fresh: true }),
      (err: unknown) => err instanceof ApiHttpError && err.status === 403 && err.body.code === 'FORBIDDEN',
    )
  } finally {
    invalidateApiInflight()
    globalThis.fetch = original
  }
})

test('abortApiScope aborts active scoped apiFetch requests', async () => {
  const original = globalThis.fetch
  let sawAbort = false
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        sawAbort = true
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      })
    })) as typeof fetch

  try {
    const p = apiFetch('/api/slow', { scoped: true })
    const count = abortApiScope('test-reset')
    assert.equal(count, 1)
    await assert.rejects(() => p, /aborted/)
    assert.equal(sawAbort, true)
  } finally {
    globalThis.fetch = original
  }
})

test('registerApiRequestInterceptor injects headers without monkey-patching window.fetch', async () => {
  const original = globalThis.fetch
  let seenAuth = ''
  let seenWs = ''
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const h = new Headers(init?.headers)
    seenAuth = h.get('authorization') ?? ''
    seenWs = h.get('x-biu-workspace-id') ?? ''
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as typeof fetch

  const unregister = registerApiRequestInterceptor((_path, init) => {
    const headers = new Headers(init.headers)
    headers.set('authorization', 'Bearer tok-123')
    headers.set('x-biu-workspace-id', 'ws-42')
    return { ...init, headers }
  })

  try {
    const res = await apiFetch('/api/ping')
    assert.equal(res.ok, true)
    assert.equal(seenAuth, 'Bearer tok-123')
    assert.equal(seenWs, 'ws-42')
  } finally {
    unregister()
    globalThis.fetch = original
  }
})

test('apiJson isolates per-caller AbortSignal so aborting caller 1 does not poison shared GET for caller 2', async () => {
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
    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const p1 = apiJson<{ ok: boolean }>('/api/shared-get-test', { signal: ac1.signal })
    ac1.abort()
    const p2 = apiJson<{ ok: boolean }>('/api/shared-get-test', { signal: ac2.signal })

    await assert.rejects(() => p1, (err: unknown) => err instanceof Error && err.name === 'AbortError')
    resolveFetch(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const data = await p2
    assert.equal(calls, 1)
    assert.equal(data.ok, true)
  } finally {
    globalThis.fetch = original
  }
})

test('apiJson isolates caller AbortSignal even when first caller uses fresh: true and bypasses coalescing for custom headers', async () => {
  invalidateApiInflight()
  const original = globalThis.fetch
  let resolveShared!: (res: Response) => void
  let calls = 0
  const seenHeaders: Array<string | null> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1
    const url = String(input)
    seenHeaders.push(new Headers(init?.headers).get('x-custom'))
    if (url.includes('/fresh-shared')) {
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
        resolveShared = resolve
      })
    }
    return new Response(JSON.stringify({ header: new Headers(init?.headers).get('x-custom') }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  try {
    const ac1 = new AbortController()
    const p1 = apiJson<{ ok: boolean }>(
      '/api/fresh-shared',
      { signal: ac1.signal },
      { fresh: true, shareInflightWhenFresh: true },
    )
    const p2 = apiJson<{ ok: boolean }>('/api/fresh-shared')
    ac1.abort()

    await assert.rejects(() => p1, (err: unknown) => err instanceof Error && err.name === 'AbortError')
    resolveShared(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    assert.deepEqual(await p2, { ok: true })
    assert.equal(calls, 1)

    // Custom headers must NOT coalesce with requests carrying different headers
    const [h1, h2] = await Promise.all([
      apiJson<{ header: string | null }>('/api/header-test', { headers: { 'x-custom': 'A' } }),
      apiJson<{ header: string | null }>('/api/header-test', { headers: { 'x-custom': 'B' } }),
    ])
    assert.deepEqual(h1, { header: 'A' })
    assert.deepEqual(h2, { header: 'B' })
    assert.deepEqual(seenHeaders.slice(-2), ['A', 'B'])
  } finally {
    invalidateApiInflight()
    globalThis.fetch = original
  }
})

test('ApiHttpError accepts backward-compatible traceId/navId and apiJson attaches server X-Trace-Id + route navId', async () => {
  invalidateApiInflight()
  const { resetRouteTraces, startRouteActionTrace } = await import('./route-trace.ts')
  const { resetClientLogs } = await import('./event-log.ts')
  const navId = startRouteActionTrace('test-action', '/pages/55')
  const original = globalThis.fetch
  let sentReqId = ''
  let sentParentId = ''
  let sentClientRoute = ''

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const h = new Headers(init?.headers)
    sentReqId = h.get('x-request-id') ?? ''
    sentParentId = h.get('x-parent-trace-id') ?? ''
    sentClientRoute = h.get('x-client-route') ?? ''
    return new Response(JSON.stringify({ error: 'boom', code: 'INTERNAL_ERROR' }), {
      status: 500,
      headers: {
        'content-type': 'application/json',
        'X-Trace-Id': 'server-trace-abc',
      },
    })
  }) as typeof fetch

  try {
    const positional = new ApiHttpError('msg', 400, { code: 'BAD' }, 'tr-1', 'nav-1')
    assert.equal(positional.traceId, 'tr-1')
    assert.equal(positional.navId, 'nav-1')

    await assert.rejects(
      () => apiJson('/api/test-trace-err', undefined, { fresh: true }),
      (err: unknown) =>
        err instanceof ApiHttpError &&
        err.status === 500 &&
        err.traceId === 'server-trace-abc' &&
        err.navId === navId,
    )
    assert.match(sentReqId, /^[0-9a-f]{16}$/)
    assert.equal(sentParentId, navId)
    assert.equal(sentClientRoute, '/pages/:id')
  } finally {
    resetRouteTraces()
    resetClientLogs()
    invalidateApiInflight()
    globalThis.fetch = original
  }
})
