import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { Context } from 'cordis'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as tools from '@biu/host-tools'
import { registerChatHttpRoutes } from './chat-http-routes.ts'
import type { ChatService } from './index.ts'

type RouteHandler = (route: {
  params: Record<string, string>
  query: URLSearchParams
  req: { headers: Record<string, string> }
  res: {
    headersSent: boolean
    statusCode: number
    headers: Record<string, string | number>
    body: Buffer | null
    writeHead: (status: number, headers: Record<string, string | number>) => void
    end: (data?: Buffer | string) => void
  }
  json: () => Promise<unknown>
  bytes: () => Promise<Buffer>
  send: (status: number, body: unknown) => void
}) => Promise<void> | void

async function setupHarness() {
  const ctx = new Context()
  const routes = new Map<string, RouteHandler>()
  ctx.provide('http' as never)
  ctx.set('http' as never, {
    route(method: string, path: string, handler: RouteHandler) {
      routes.set(`${method} ${path}`, handler)
    },
  } as never)
  ctx.provide('agents' as never)
  ctx.set('agents' as never, {
    isBusy: () => false,
    listInbox: () => [],
  } as never)

  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)

  let publicViewCalls = 0
  let currentModel = 'gpt-4o'
  const stubChat = {
    activateAccount: async () => {},
    patch: async (next: { model?: string }) => {
      if (next.model) currentModel = next.model
      return { model: currentModel }
    },
    publicView: () => {
      publicViewCalls += 1
      return { model: currentModel, toolCatalog: ['read', 'write'] }
    },
    resolveEffective: () => ({ defaults: {}, effective: {} }),
    contextWindowFor: () => '200k',
    testConnection: async () => ({ ok: true, endpointId: 'default' }),
    markEndpointReachable: async () => ({ model: currentModel }),
    invalidateEndpoint: async () => ({ model: currentModel }),
    complete: async () => ({ text: '' }),
  } as unknown as ChatService

  registerChatHttpRoutes(ctx, stubChat)

  async function invoke(
    method: string,
    pattern: string,
    opts: {
      params?: Record<string, string>
      query?: Record<string, string>
      headers?: Record<string, string>
      json?: unknown
    } = {},
  ) {
    const handler = routes.get(`${method} ${pattern}`)
    assert.ok(handler, `route not registered: ${method} ${pattern}`)
    let status = 0
    let jsonBody: unknown = undefined
    const res = {
      headersSent: false,
      statusCode: 0,
      headers: {} as Record<string, string | number>,
      body: null as Buffer | null,
      writeHead(s: number, headers: Record<string, string | number>) {
        res.statusCode = s
        status = s
        res.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
      },
      end(data?: Buffer | string) {
        res.headersSent = true
        if (data !== undefined) {
          res.body = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data)
        }
      },
    }
    await handler({
      params: opts.params ?? {},
      query: new URLSearchParams(opts.query ?? {}),
      req: { headers: Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])) },
      res,
      json: async () => opts.json ?? {},
      bytes: async () => Buffer.alloc(0),
      send: (s, body) => {
        status = s
        jsonBody = body
      },
    })
    const parsedBody =
      jsonBody !== undefined
        ? jsonBody
        : res.body && res.body.length > 0
          ? (JSON.parse(res.body.toString('utf8')) as unknown)
          : undefined
    return { status, json: parsedBody, body: res.body, headers: res.headers }
  }

  return { ctx, invoke, getPublicViewCalls: () => publicViewCalls }
}

describe('PERF-10: core-chat HTTP payload slimming & config ETag caching', () => {
  test('GET /api/agents calls listSummaries first and only invokes ensureDefaultSession when empty', async () => {
    const { ctx, invoke } = await setupHarness()
    try {
      let ensureDefaultCalls = 0
      const origEnsure = ctx.sessions.ensureDefaultSession.bind(ctx.sessions)
      ctx.sessions.ensureDefaultSession = async (...args) => {
        ensureDefaultCalls += 1
        return origEnsure(...args)
      }

      // Empty store -> invokes ensureDefaultSession once
      const first = await invoke('GET', '/api/agents')
      assert.equal(first.status, 200)
      assert.equal(ensureDefaultCalls, 1)
      assert.ok((first.json as { sessions: unknown[] }).sessions.length >= 1)

      // Subsequent GET /api/agents when non-empty -> skips ensureDefaultSession completely
      const second = await invoke('GET', '/api/agents')
      assert.equal(second.status, 200)
      assert.equal(ensureDefaultCalls, 1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('GET /api/agents/:id defaults to 20 tail turns, strips system/prompt & truncates >4KB tool/result.detail, with lazy full event fetch', async () => {
    const { ctx, invoke } = await setupHarness()
    try {
      const record = await ctx.sessions.create('long-session')
      const bigPrompt = 'SYSTEM_PROMPT_BODY '.repeat(400)
      const promptEv = await ctx.sessions.append(record.id, { type: 'system/prompt', text: bigPrompt })
      const bigDetail = '你好世界-TOOL_OUTPUT-'.repeat(600) // > 4KB with multi-byte UTF-8 chars
      let toolResultSeq = -1

      for (let turn = 1; turn <= 25; turn += 1) {
        await ctx.sessions.append(record.id, { type: 'turn/start', turn })
        await ctx.sessions.append(record.id, { type: 'user/message', text: `turn ${turn}`, kind: 'wake' })
        if (turn === 24) {
          const ev = await ctx.sessions.append(record.id, {
            type: 'tool/result',
            id: 'call-1',
            name: 'read_file',
            ok: true,
            detail: bigDetail,
          })
          toolResultSeq = ev.seq
        }
        await ctx.sessions.append(record.id, { type: 'assistant/message', text: `reply ${turn}` })
        await ctx.sessions.append(record.id, { type: 'turn/end', turn, reason: 'done' })
      }

      // 1. Default GET /api/agents/:id -> tail 20 turns, slimmed system/prompt + truncated tool/result.detail
      const slim = await invoke('GET', '/api/agents/:id', { params: { id: record.id } })
      assert.equal(slim.status, 200)
      const slimBody = slim.json as {
        hasMore: boolean
        totalTurns: number
        events: Array<{ type: string; seq: number; text?: string; detail?: string; truncated?: boolean; originalBytes?: number }>
      }
      assert.equal(slimBody.totalTurns, 25)
      assert.equal(slimBody.hasMore, true)
      const turnStarts = slimBody.events.filter((e) => e.type === 'turn/start')
      assert.equal(turnStarts.length, 20)

      const slimPrompt = slimBody.events.find((e) => e.type === 'system/prompt')
      assert.ok(slimPrompt)
      assert.equal(slimPrompt.text, '')
      assert.equal(slimPrompt.truncated, true)
      assert.equal(slimPrompt.originalBytes, Buffer.byteLength(bigPrompt, 'utf8'))

      const slimTool = slimBody.events.find((e) => e.seq === toolResultSeq)
      assert.ok(slimTool)
      assert.equal(slimTool.truncated, true)
      assert.ok(Buffer.byteLength(slimTool.detail ?? '', 'utf8') <= 4096)
      assert.equal(slimTool.originalBytes, Buffer.byteLength(bigDetail, 'utf8'))

      // 2. Explicit ?turns=5 respects query param; ?full=1 returns full untruncated payload
      const explicitFive = await invoke('GET', '/api/agents/:id', { params: { id: record.id }, query: { turns: '5' } })
      assert.equal((explicitFive.json as { events: Array<{ type: string }> }).events.filter((e) => e.type === 'turn/start').length, 5)

      const fullRes = await invoke('GET', '/api/agents/:id', { params: { id: record.id }, query: { turns: 'all' } })
      const fullBody = fullRes.json as {
        hasMore: boolean
        events: Array<{ type: string; seq: number; text?: string; detail?: string; truncated?: boolean }>
      }
      assert.equal(fullBody.hasMore, false)
      assert.equal(fullBody.events.find((e) => e.type === 'system/prompt')?.text, bigPrompt)
      assert.equal(fullBody.events.find((e) => e.seq === toolResultSeq)?.detail, bigDetail)

      // 3. Lazy GET /api/agents/:id/events/:seq returns full untruncated event
      const lazyTool = await invoke('GET', '/api/agents/:id/events/:seq', {
        params: { id: record.id, seq: String(toolResultSeq) },
      })
      assert.equal(lazyTool.status, 200)
      assert.equal((lazyTool.json as { event: { detail: string } }).event.detail, bigDetail)

      const lazyPrompt = await invoke('GET', '/api/agents/:id/events/:seq', {
        params: { id: record.id, seq: String(promptEv.seq) },
      })
      assert.equal(lazyPrompt.status, 200)
      assert.equal((lazyPrompt.json as { event: { text: string } }).event.text, bigPrompt)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('GET /api/chat/config caches pre-serialized Buffer with weak ETag, returns 304 on If-None-Match, and invalidates on write/hub:change', async () => {
    const { ctx, invoke, getPublicViewCalls } = await setupHarness()
    try {
      // 1. Cold GET builds and caches Buffer + weak ETag
      const r1 = await invoke('GET', '/api/chat/config')
      assert.equal(r1.status, 200)
      assert.equal(getPublicViewCalls(), 1)
      const etag1 = String(r1.headers.etag ?? '')
      assert.match(etag1, /^W\/"cfg-/)
      assert.deepEqual(r1.json, { model: 'gpt-4o', toolCatalog: ['read', 'write'] })

      // 2. Warm GET reuses cached Buffer without calling publicView() again
      const r2 = await invoke('GET', '/api/chat/config')
      assert.equal(r2.status, 200)
      assert.equal(getPublicViewCalls(), 1)
      assert.equal(r2.headers.etag, etag1)
      assert.deepEqual(r2.body, r1.body)

      // 3. Conditional If-None-Match hit returns 304 Not Modified with empty body
      const r304 = await invoke('GET', '/api/chat/config', {
        headers: { 'if-none-match': etag1 },
      })
      assert.equal(r304.status, 304)
      assert.equal(r304.headers.etag, etag1)
      assert.equal(r304.body, null)
      assert.equal(getPublicViewCalls(), 1)

      // 4. POST /api/chat/config invalidates cache and yields a new ETag
      const postRes = await invoke('POST', '/api/chat/config', { json: { model: 'claude-sonnet' } })
      assert.equal(postRes.status, 200)

      const r3 = await invoke('GET', '/api/chat/config', {
        headers: { 'if-none-match': etag1 },
      })
      assert.equal(r3.status, 200)
      assert.equal(getPublicViewCalls(), 2)
      const etag2 = String(r3.headers.etag ?? '')
      assert.notEqual(etag2, etag1)
      assert.deepEqual(r3.json, { model: 'claude-sonnet', toolCatalog: ['read', 'write'] })

      // 5. hub/change invalidates cache as well
      ctx.emit('hub/change')
      const r4 = await invoke('GET', '/api/chat/config')
      assert.equal(r4.status, 200)
      assert.equal(getPublicViewCalls(), 3)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
