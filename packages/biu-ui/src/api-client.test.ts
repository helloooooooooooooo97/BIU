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
