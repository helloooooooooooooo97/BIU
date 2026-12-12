import assert from 'node:assert/strict'
import { describe, expectTypeOf, it } from 'vitest'
import { ACCOUNT_CONTRACTS, CHANNEL_CONTRACTS, defineApiContract, FSDB_CONTRACTS, SESSION_CONTRACTS } from '@biu/types/api-contracts'
import { SchemaValidationError, z } from '@biu/types/api-schema'
import { ApiHttpError, registerApiRequestInterceptor } from './api-client.ts'
import { buildContractPath, callApi, callApiResult } from './typed-api.ts'

describe('@biu/web-client/typed-api', () => {
  it('interpolates :param segments and serializes query parameters accurately', () => {
    assert.equal(
      buildContractPath('/api/channels/:id/messages', { id: 'ch/42' }, { limit: 50, beforeSeq: 100, aroundMsgId: undefined }),
      '/api/channels/ch%2F42/messages?limit=50&beforeSeq=100',
    )

    assert.equal(
      buildContractPath('/api/db/list', undefined, { path: '/pages', includeSchema: false }),
      '/api/db/list?path=%2Fpages&includeSchema=false',
    )

    assert.throws(
      () => buildContractPath('/api/channels/:id/messages', {}),
      /Missing required path parameter "id"/,
    )
  })

  it('infers exact request & response types and executes end-to-end typed requests through apiFetch', async () => {
    const original = globalThis.fetch
    const seen: Array<{ url: string; method: string; contentType: string | null; auth: string | null; body: string | null }> = []

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      seen.push({
        url: String(input),
        method: init?.method ?? 'GET',
        contentType: headers.get('content-type'),
        auth: headers.get('authorization'),
        body: typeof init?.body === 'string' ? init.body : null,
      })
      const url = String(input)
      if (url === '/api/account/me') {
        return new Response(
          JSON.stringify({ id: 'u1', name: 'Ada', avatar: '/api/account/avatar/u1', online: true, isSuperAdmin: false }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.startsWith('/api/channels/ch-9/messages')) {
        return new Response(
          JSON.stringify({ messages: [{ id: 'm1', text: 'hello' }], hasMore: false }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === '/api/account/login') {
        return new Response(
          JSON.stringify({
            id: 'u1',
            name: 'Ada',
            avatar: '',
            createdAt: 1700000000000,
            token: 'tok-abc',
            workspaceId: 'ws-1',
            mustChangePassword: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    const unregister = registerApiRequestInterceptor((_path, init) => {
      const h = new Headers(init.headers)
      h.set('authorization', 'Bearer test-token')
      return { ...init, headers: h }
    })

    try {
      // 1. Parameterless GET: opts is completely optional
      const me = await callApi(ACCOUNT_CONTRACTS.me)
      expectTypeOf(me.id).toEqualTypeOf<string>()
      expectTypeOf(me.online).toEqualTypeOf<boolean>()
      assert.equal(me.name, 'Ada')

      // 2. Path params + query GET
      const page = await callApi(CHANNEL_CONTRACTS.listMessages, {
        params: { id: 'ch-9' },
        query: { limit: 20, beforeSeq: 5 },
      })
      expectTypeOf(page.hasMore).toEqualTypeOf<boolean>()
      assert.equal(page.messages.length, 1)
      assert.equal(seen[1]?.url, '/api/channels/ch-9/messages?limit=20&beforeSeq=5')
      assert.equal(seen[1]?.auth, 'Bearer test-token')

      // 3. Typed JSON POST
      const session = await callApi(ACCOUNT_CONTRACTS.login, {
        body: { email: 'ada@biu.dev', password: 'secret' },
      })
      expectTypeOf(session.token).toEqualTypeOf<string>()
      expectTypeOf(session.workspaceId).toEqualTypeOf<string>()
      assert.equal(session.token, 'tok-abc')
      assert.equal(seen[2]?.method, 'POST')
      assert.equal(seen[2]?.contentType, 'application/json')
      assert.deepEqual(JSON.parse(seen[2]?.body ?? '{}'), { email: 'ada@biu.dev', password: 'secret' })
    } finally {
      unregister()
      globalThis.fetch = original
    }
  })

  it('keeps validateResponse opt-in by default and enforces schema when validateResponse: true', async () => {
    const original = globalThis.fetch
    const contract = defineApiContract({
      method: 'GET',
      path: '/api/demo/item',
      response: z.object({ id: z.string(), count: z.number() }),
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'x1', count: 'not-a-number' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch

    try {
      // Default: lightweight (opt-in) so partial test payloads never falsely throw
      const raw = await callApi(contract)
      assert.equal(raw.id, 'x1')

      // Opt-in runtime validation catches schema mismatch
      await assert.rejects(
        () => callApi(contract, { validateResponse: true }),
        (err: unknown) =>
          err instanceof SchemaValidationError &&
          err.issues.some((i) => i.path === 'count'),
      )
    } finally {
      globalThis.fetch = original
    }
  })

  it('forwards credentials, headers, allowEmptyResponse, and preserves raw status/body in callApiResult', async () => {
    const original = globalThis.fetch
    const seen: Array<{ url: string; credentials?: RequestCredentials; auth: string | null }> = []

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      seen.push({ url, credentials: init?.credentials, auth: headers.get('authorization') })
      if (url === '/api/agents/s1/messages') {
        return new Response(
          JSON.stringify({ error: 'agent busy', busy: true, inbox: [{ id: 'q1', text: 'hi' }] }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === '/api/account/logout') {
        return new Response('', { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    try {
      const conflict = await callApiResult(SESSION_CONTRACTS.sendMessage, {
        params: { id: 's1' },
        body: { text: 'hello' },
        headers: { authorization: 'Bearer explicit-tok' },
        credentials: 'omit',
      })
      assert.equal(conflict.ok, false)
      if (!conflict.ok) {
        assert.equal(conflict.status, 409)
        assert.equal(conflict.error, 'agent busy')
        assert.equal(conflict.body.busy, true)
        assert.equal(Array.isArray(conflict.body.inbox), true)
      }
      assert.equal(seen[0]?.credentials, 'omit')
      assert.equal(seen[0]?.auth, 'Bearer explicit-tok')

      // allowEmptyResponse handles empty 200 bodies cleanly
      const logoutRes = await callApi(ACCOUNT_CONTRACTS.logout, { allowEmptyResponse: true })
      assert.deepEqual(logoutRes, {})
    } finally {
      globalThis.fetch = original
    }
  })

  it('supports GET deduplication via dedupe option and raw Blob body uploads', async () => {
    const original = globalThis.fetch
    let statCalls = 0
    let uploadContentType: string | null = null
    let uploadIsBlob = false

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/db/stat')) {
        statCalls += 1
        await new Promise((resolve) => setTimeout(resolve, 15))
        return new Response(JSON.stringify({ kind: 'collection', path: '/pages' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.startsWith('/api/channels/ch-1/uploads')) {
        const headers = new Headers(init?.headers)
        uploadContentType = headers.get('content-type')
        uploadIsBlob = init?.body instanceof Blob
        return new Response(JSON.stringify({ attachment: { id: 'att-1', name: 'note.txt' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    try {
      const [s1, s2] = await Promise.all([
        callApi(FSDB_CONTRACTS.stat, { query: { path: '/pages' }, dedupe: { dedupeHoldMs: 200 } }),
        callApi(FSDB_CONTRACTS.stat, { query: { path: '/pages' }, dedupe: { dedupeHoldMs: 200 } }),
      ])
      assert.equal(statCalls, 1)
      assert.equal(s1.path, '/pages')
      assert.equal(s2.path, '/pages')

      const file = new Blob(['hello'], { type: 'text/plain' })
      const uploaded = await callApi(CHANNEL_CONTRACTS.uploadAttachment, {
        params: { id: 'ch-1' },
        query: { name: 'note.txt' },
        headers: { 'content-type': 'text/plain' },
        body: file,
      })
      assert.equal(uploadIsBlob, true)
      assert.equal(uploadContentType, 'text/plain')
      assert.equal((uploaded.attachment as { id?: string } | undefined)?.id, 'att-1')
    } finally {
      globalThis.fetch = original
    }
  })

  it('supports optional client-side request validation and throws ApiHttpError on non-2xx responses', async () => {
    const original = globalThis.fetch
    let fetched = 0
    globalThis.fetch = (async () => {
      fetched += 1
      return new Response(
        JSON.stringify({
          error: 'scope: expected one of "personal" | "workspace" | "shared" | "local"',
          code: 'INVALID_REQUEST',
          issues: [{ path: 'scope', message: 'expected one of "personal" | "workspace" | "shared" | "local"' }],
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    try {
      // Client-side validateRequest catches bad payload before hitting fetch
      await assert.rejects(
        () =>
          callApi(FSDB_CONTRACTS.create, {
            body: { path: '/pages', scope: 'bogus' as never },
            validateRequest: true,
          }),
        (err: unknown) => err instanceof SchemaValidationError && err.issues[0]?.path === 'scope',
      )
      assert.equal(fetched, 0)

      // Server 400 INVALID_REQUEST surfaces as ApiHttpError with body.code === 'INVALID_REQUEST'
      await assert.rejects(
        () => callApi(FSDB_CONTRACTS.create, { body: { path: '/pages' } }),
        (err: unknown) =>
          err instanceof ApiHttpError &&
          err.status === 400 &&
          err.body.code === 'INVALID_REQUEST' &&
          typeof err.traceId === 'string' &&
          err.traceId.length > 0,
      )
      assert.equal(fetched, 1)
    } finally {
      globalThis.fetch = original
    }
  })
})
