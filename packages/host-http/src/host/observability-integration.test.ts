import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context, Service } from 'cordis'
import type { WebSocket } from 'ws'
import * as observabilityPlugin from '@biu/host-observability'
import type { DiagnosticsSnapshot, ObservabilityPort } from '@biu/host-runtime/ports'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { getObservabilityPort } from '@biu/host-runtime/ports'
import * as llmPlugin from '@biu/host-llm'
import * as toolsPlugin from '@biu/host-tools'
import * as mcpPlugin from '@biu/core-mcp'
import * as subprocessPlugin from '@biu/host-exec/subprocess'
import * as jobsPlugin from '@biu/host-exec/jobs'
import * as webPlugin from '@biu/host-web'
import { AccountService } from '@biu/host-account'
import { DatabaseService } from '@biu/core-file-system/host'
import { clearStaticCompressCacheForTest, compressPayload, getStaticCompressCacheStats } from './compress.ts'
import { HttpService, apply as applyHttp } from './index.ts'

const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!
    await fn()
  }
})

async function bootHttpWithObs(ctx: Context): Promise<{
  port: number
  http: HttpService
  obs: ObservabilityPort
}> {
  const ready = new Promise<number>((resolve) => {
    ctx.on('http/ready', ({ port }) => resolve(port))
  })
  await ctx.plugin(observabilityPlugin)
  await ctx.plugin({ name: 'http', apply: applyHttp }, { port: 0, host: '127.0.0.1', sharePort: 0 })
  const port = await ready
  // Let Cordis inject callbacks flush
  await new Promise((r) => setTimeout(r, 20))
  const http = ctx.get('http' as never) as unknown as HttpService
  const obs = getObservabilityPort(ctx)!
  assert.ok(obs, 'observability port should be mounted')
  return { port, http, obs }
}

test('E2E: HTTP + pooled SQLite + X-Trace-Id + /api/ops/diagnostics + /api/ops/traces/:id + /metrics', async () => {
  const prevSlowSql = process.env.BIU_OBS_SLOW_SQL_MS
  process.env.BIU_OBS_SLOW_SQL_MS = '0'
  const dir = mkdtempSync(join(tmpdir(), 'biu-obs-e2e-'))
  const dbPath = join(dir, 'biu.sqlite')
  const ctx = new Context()
  cleanupFns.push(async () => {
    if (prevSlowSql === undefined) delete process.env.BIU_OBS_SLOW_SQL_MS
    else process.env.BIU_OBS_SLOW_SQL_MS = prevSlowSql
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  const { port, http } = await bootHttpWithObs(ctx)
  const db = openAndMigrateBiu(dbPath)
  cleanupFns.push(() => db.close())
  db.exec('CREATE TABLE IF NOT EXISTS obs_test_items (id TEXT PRIMARY KEY, label TEXT)')
  db.prepare('INSERT OR REPLACE INTO obs_test_items (id, label) VALUES (?, ?)').run('101', 'alpha')
  db.prepare('INSERT OR REPLACE INTO obs_test_items (id, label) VALUES (?, ?)').run('202', 'beta')

  http.route(
    'GET',
    '/api/items/:id',
    (route) => {
      const row = db.prepare('SELECT id, label FROM obs_test_items WHERE id = ?').get(route.params.id)
      // Return >1KB payload to exercise compression timing hook
      route.send(200, { item: row ?? null, padding: 'x'.repeat(2048) })
    },
    { scope: 'public' },
  )

  http.route(
    'GET',
    '/api/slow-error',
    (route) => {
      db.prepare('SELECT id, label FROM obs_test_items WHERE id = ?').get('101')
      route.send(500, { error: 'boom' })
    },
    { scope: 'public' },
  )

  const res1 = await fetch(`http://127.0.0.1:${port}/api/items/101`, {
    headers: { 'accept-encoding': 'gzip', origin: 'http://localhost:5173' },
  })
  assert.equal(res1.status, 200)
  const trace1 = res1.headers.get('x-trace-id')
  const reqId1 = res1.headers.get('x-request-id')
  assert.ok(trace1 && trace1.length >= 8, 'expected X-Trace-Id header')
  assert.equal(trace1, reqId1, 'x-request-id and X-Trace-Id must always be identical')
  assert.match(res1.headers.get('access-control-expose-headers') ?? '', /X-Trace-Id/i)

  const res2 = await fetch(`http://127.0.0.1:${port}/api/items/202`, {
    headers: { 'accept-encoding': 'gzip', 'x-request-id': 'custom-req-trace-99' },
  })
  assert.equal(res2.status, 200)
  assert.equal(res2.headers.get('x-request-id'), 'custom-req-trace-99')
  assert.equal(res2.headers.get('x-trace-id'), 'custom-req-trace-99')

  const errRes = await fetch(`http://127.0.0.1:${port}/api/slow-error`)
  assert.equal(errRes.status, 500)
  const errTraceId = errRes.headers.get('x-trace-id')
  assert.ok(errTraceId, '500 response must carry X-Trace-Id')
  assert.equal(errTraceId, errRes.headers.get('x-request-id'))

  http.route(
    'GET',
    '/api/client-400',
    (route) => {
      route.send(400, { error: 'bad input' })
    },
    { scope: 'public' },
  )
  const badRes = await fetch(`http://127.0.0.1:${port}/api/client-400`)
  assert.equal(badRes.status, 400)

  // Verify deprecated /healthz/metrics returns deprecation headers AND accurate per-route 4xx/5xx counts via delegated snapshot
  const legacyMetricsRes = await fetch(`http://127.0.0.1:${port}/healthz/metrics`)
  assert.equal(legacyMetricsRes.status, 200)
  assert.equal(legacyMetricsRes.headers.get('deprecation'), 'true')
  assert.equal(legacyMetricsRes.headers.get('link'), '</metrics>; rel="successor-version"')
  const legacySnap = (await legacyMetricsRes.json()) as {
    http: { routes: Array<{ route: string; errors4xx: number; errors5xx: number }> }
  }
  const slowErrMetric = legacySnap.http.routes.find((r) => r.route === '/api/slow-error')
  assert.ok(slowErrMetric)
  assert.equal(slowErrMetric.errors4xx, 0)
  assert.equal(slowErrMetric.errors5xx, 1)
  const badInputMetric = legacySnap.http.routes.find((r) => r.route === '/api/client-400')
  assert.ok(badInputMetric)
  assert.equal(badInputMetric.errors4xx, 1)
  assert.equal(badInputMetric.errors5xx, 0)

  // Verify /api/ops/diagnostics
  const diagRes = await fetch(`http://127.0.0.1:${port}/api/ops/diagnostics?window=15m`)
  assert.equal(diagRes.status, 200)
  const diag = (await diagRes.json()) as DiagnosticsSnapshot

  // Route must be grouped by pattern, never raw pathname
  const itemRoute = diag.http.routes.find((r) => r.method === 'GET' && r.pattern === '/api/items/:id')
  assert.ok(itemRoute, 'expected /api/items/:id route entry')
  assert.equal(itemRoute.count, 2)
  assert.equal(
    diag.http.routes.some((r) => r.pattern.includes('101') || r.pattern.includes('202')),
    false,
    'raw path params must never leak into route labels',
  )
  assert.ok(diag.http.error5xx >= 1)

  // SQL metrics and normalized fingerprint captured via pooled SQLite hook
  assert.ok(diag.sqlite.totalQueries >= 3, `expected >= 3 sqlite queries, got ${diag.sqlite.totalQueries}`)
  assert.ok(
    diag.sqlite.topSlowSql.some((q) => q.fingerprint.toLowerCase().includes('obs_test_items')),
    'expected normalized obs_test_items query fingerprint',
  )

  // HTTP & WS caches registered
  const cacheNames = new Set(diag.caches.map((c) => c.name))
  assert.ok(cacheNames.has('http.canAccessPluginCache'))
  assert.ok(cacheNames.has('http.staticCompressCache'))
  assert.ok(cacheNames.has('ws.sessionReadCache'))

  // Verify /api/ops/traces/:traceId for the 500 trace
  const traceRes = await fetch(`http://127.0.0.1:${port}/api/ops/traces/${errTraceId}`)
  assert.equal(traceRes.status, 200)
  const tracePayload = (await traceRes.json()) as {
    trace: { traceId: string; pattern: string; status: number; sqlCount: number; topSql: Array<{ fingerprint: string }> }
  }
  assert.equal(tracePayload.trace.traceId, errTraceId)
  assert.equal(tracePayload.trace.pattern, '/api/slow-error')
  assert.equal(tracePayload.trace.status, 500)
  assert.ok(tracePayload.trace.sqlCount >= 1)
  assert.ok(tracePayload.trace.topSql.length >= 1)

  // Verify /metrics Prometheus exposition format
  const metricsRes = await fetch(`http://127.0.0.1:${port}/metrics`)
  assert.equal(metricsRes.status, 200)
  assert.match(metricsRes.headers.get('content-type') ?? '', /text\/plain/)
  const promText = await metricsRes.text()
  assert.match(promText, /biu_http_requests_total\{[^}]*route="\/api\/items\/:id"/)
  assert.match(promText, /biu_sqlite_queries_total/)
  assert.match(promText, /biu_ws_connections/)
  assert.match(promText, /biu_cache_entries\{cache="http\.canAccessPluginCache"\}/)
})

test('E2E: /api/ops/* bypasses workspace checks for SuperAdmin without active workspace under RBAC', async () => {
  const prevProfile = process.env.BIU_PROFILE
  process.env.BIU_PROFILE = 'cloud-api'
  const ctx = new Context()
  cleanupFns.push(async () => {
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    await ctx.fiber.dispose()
  })

  class FakeAccountService extends Service {
    store = {
      accountByTokenAsync: async (token: string) => {
        if (token === 'admin-tok') return { id: 'admin-1' }
        if (token === 'user-tok') return { id: 'user-1' }
        return null
      },
      isSuperAdminAsync: async (id: string) => id === 'admin-1',
      activeWorkspaceIdAsync: async () => '',
      isMemberAsync: async () => false,
    }
    constructor(c: Context) {
      super(c, 'account')
    }
  }
  new FakeAccountService(ctx)

  const { port } = await bootHttpWithObs(ctx)

  // Unauthenticated -> 401
  const unauth = await fetch(`http://127.0.0.1:${port}/api/ops/diagnostics`)
  assert.equal(unauth.status, 401)

  // Non-admin -> 403
  const nonAdmin = await fetch(`http://127.0.0.1:${port}/api/ops/diagnostics`, {
    headers: { authorization: 'Bearer user-tok' },
  })
  assert.equal(nonAdmin.status, 403)

  // SuperAdmin with NO active workspace -> 200 (must NOT fail with 400 需要空间)
  const adminNoWs = await fetch(`http://127.0.0.1:${port}/api/ops/diagnostics`, {
    headers: { authorization: 'Bearer admin-tok' },
  })
  assert.equal(adminNoWs.status, 200)

  // SuperAdmin sending a non-member X-Biu-Workspace-Id -> 200 (must NOT fail with 403 不在这个空间)
  const adminForeignWs = await fetch(`http://127.0.0.1:${port}/api/ops/diagnostics`, {
    headers: { authorization: 'Bearer admin-tok', 'x-biu-workspace-id': 'ws-other' },
  })
  assert.equal(adminForeignWs.status, 200)
})

test('E2E: WS gauge, broadcast/drop/kick counters, and sweep duration are recorded', async () => {
  const ctx = new Context()
  cleanupFns.push(() => ctx.fiber.dispose())
  const { http, obs } = await bootHttpWithObs(ctx)

  const sentPayloads: string[] = []
  let terminated = 0
  const makeFakeSocket = (bufferedAmount: number): WebSocket =>
    ({
      OPEN: 1,
      readyState: 1,
      bufferedAmount,
      send: (data: string, cb?: (err?: Error) => void) => {
        sentPayloads.push(data)
        cb?.()
      },
      ping: (_d?: unknown, _m?: unknown, cb?: (err?: Error) => void) => {
        cb?.()
      },
      terminate: () => {
        terminated += 1
      },
      close: () => {},
    }) as unknown as WebSocket

  const normalSock = makeFakeSocket(128)
  const slowDropSock = makeFakeSocket(2 * 1024 * 1024) // > 1MB drop threshold
  const slowKillSock = makeFakeSocket(9 * 1024 * 1024) // > 8MB kick threshold

  const internals = http as unknown as {
    registerSocket: (s: WebSocket, m: { accountId: string; workspaceId: string; token: string }) => void
    sweepSockets: (now?: number) => void
  }
  internals.registerSocket(normalSock, { accountId: 'a1', workspaceId: 'ws-1', token: 't1' })
  internals.registerSocket(slowDropSock, { accountId: 'a2', workspaceId: 'ws-1', token: 't2' })
  internals.registerSocket(slowKillSock, { accountId: 'a3', workspaceId: 'ws-1', token: 't3' })

  const before = obs.getDiagnostics('15m')
  assert.equal(before.ws.connections, 3)
  assert.equal(before.ws.maxBufferedBytes, 9 * 1024 * 1024)

  // Droppable stream event ('clock' is global & droppable): 1 sent, 1 dropped, 1 kicked
  http.broadcast('clock', { tick: 1 }, 'ws-1')
  internals.sweepSockets()

  const after = obs.getDiagnostics('15m')
  assert.equal(after.ws.broadcastFrames, 1)
  assert.equal(after.ws.droppedFrames, 1)
  assert.equal(after.ws.kickedSlowClients, 1)
  assert.equal(terminated, 1)
  assert.ok(after.ws.lastSweepMs >= 0)
  assert.equal(sentPayloads.length, 1)
})

test('E2E: LLM, Subprocess, Jobs, Web, MCP hooks + late attach and dispose cleanup', async () => {
  const ctx = new Context()
  cleanupFns.push(() => ctx.fiber.dispose())

  // Mount services BEFORE ObservabilityService to verify late-attach works!
  class FakeSandbox extends Service {
    constructor(c: Context) {
      super(c, 'sandbox')
    }
    wrap<T>(req: T): T {
      return req
    }
  }
  class FakeSystemPrompt extends Service {
    constructor(c: Context) {
      super(c, 'systemPrompt')
    }
    register() {
      return () => {}
    }
  }
  new FakeSandbox(ctx)
  new FakeSystemPrompt(ctx)
  await ctx.plugin(toolsPlugin)
  await ctx.plugin(llmPlugin)
  await ctx.plugin(subprocessPlugin)
  await ctx.plugin(jobsPlugin)
  await ctx.plugin(mcpPlugin)
  await ctx.plugin(webPlugin)

  // Now late-attach observability
  const obsFiber = ctx.plugin(observabilityPlugin)
  await obsFiber
  await new Promise((r) => setTimeout(r, 20))
  const obs = getObservabilityPort(ctx)!
  assert.ok(obs)

  // 1. MCP calls (success + error)
  const mcp = ctx.get('mcp' as never) as unknown as {
    call: (serverId: string, name: string, args: Record<string, unknown>) => Promise<unknown>
  }
  const echoRes = await mcp.call('echo', 'mcp_echo', { text: 'hi' })
  assert.deepEqual(echoRes, { text: 'hi' })
  await assert.rejects(() => mcp.call('echo', 'nonexistent_tool', {}))

  // 2. LLM metric recording (TTFT + success + error) via stubbed fetch
  const origFetch = globalThis.fetch
  cleanupFns.push(() => {
    globalThis.fetch = origFetch
  })
  globalThis.fetch = (async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'))
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch

  const llm = ctx.get('llm' as never) as unknown as {
    forConfig: (c: { provider: 'openai'; apiKey: string; model: string }) => {
      chat: (m: Array<{ role: string; content: string }>) => Promise<{ content: string | null }>
    }
  }
  const client = llm.forConfig({ provider: 'openai', apiKey: 'test-key', model: 'gpt-4o-mini' })
  const reply = await client.chat([{ role: 'user', content: 'ping' }])
  assert.equal(reply.content, 'hello')

  // Simulate LLM timeout error
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    return await new Promise<Response>((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new Error('aborted')))
    })
  }) as typeof fetch
  await assert.rejects(() =>
    (client.chat as (m: unknown, t?: unknown, s?: unknown, o?: unknown) => Promise<unknown>)(
      [{ role: 'user', content: 'slow' }],
      [],
      undefined,
      { firstByteTimeoutMs: 15 },
    ),
  )

  // 3. Subprocess queue wait + Jobs gauge
  const prevLimit = process.env.BIU_SANDBOX_MAX_CONCURRENCY
  process.env.BIU_SANDBOX_MAX_CONCURRENCY = '1'
  cleanupFns.push(() => {
    if (prevLimit === undefined) delete process.env.BIU_SANDBOX_MAX_CONCURRENCY
    else process.env.BIU_SANDBOX_MAX_CONCURRENCY = prevLimit
  })
  const subprocess = ctx.get('subprocess' as never) as unknown as {
    run: (req: { argv: string[] }) => Promise<{ code: number | null }>
  }
  const [r1, r2] = await Promise.all([
    subprocess.run({ argv: [process.execPath, '-e', 'setTimeout(() => {}, 30)'] }),
    subprocess.run({ argv: [process.execPath, '-e', 'process.exit(0)'] }),
  ])
  assert.equal(r1.code, 0)
  assert.equal(r2.code, 0)

  // 4. Web timeout recording via fetch throwing TimeoutError (real WebService -> httpFetchProvider -> loadRaw)
  globalThis.fetch = (async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  }) as typeof fetch
  const web = ctx.get('web' as never) as unknown as { fetch: (req: { url: string }) => Promise<unknown> }
  await assert.rejects(() => web.fetch({ url: 'https://example.com/slow' }))

  // 5. AccountService + DatabaseService cache stat registrations + dispose cleanup
  const dir = mkdtempSync(join(tmpdir(), 'biu-obs-caches-'))
  const accountDriver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  cleanupFns.push(async () => {
    await accountDriver.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const acctFiber = ctx.plugin((inner) => {
    new AccountService(inner, { sqlDriver: accountDriver })
  })
  const dbFiber = ctx.plugin((inner) => {
    new DatabaseService(inner)
  })
  await acctFiber
  await dbFiber
  await new Promise((r) => setTimeout(r, 20))

  const diag = obs.getDiagnostics('15m')
  assert.equal(diag.agentAndRuntime.mcp.calls, 2)
  assert.equal(diag.agentAndRuntime.mcp.errors, 1)
  assert.equal(diag.agentAndRuntime.llm.requests, 2)
  assert.equal(diag.agentAndRuntime.llm.timeouts, 1)
  assert.equal(diag.agentAndRuntime.llm.errors, 1)
  assert.ok(diag.agentAndRuntime.llm.ttftP50Ms >= 0)
  assert.equal(diag.agentAndRuntime.subprocess.limit, 1)
  assert.ok(diag.agentAndRuntime.subprocess.queueWaitP95Ms > 0)
  assert.equal(diag.agentAndRuntime.webCurl.timeouts, 1)

  const cacheNames = new Set(diag.caches.map((c) => c.name))
  assert.ok(cacheNames.has('account.tokenAuthCache'), 'expected account.tokenAuthCache registered')
  assert.ok(cacheNames.has('fsdb.visibleCache'), 'expected fsdb.visibleCache registered')

  // Disposing services must cleanly unregister their cache stats without leaking
  await acctFiber.dispose()
  await dbFiber.dispose()
  const afterDispose = obs.getDiagnostics('15m')
  const afterNames = new Set(afterDispose.caches.map((c) => c.name))
  assert.equal(afterNames.has('account.tokenAuthCache'), false, 'account.tokenAuthCache must unregister on dispose')
  assert.equal(afterNames.has('fsdb.visibleCache'), false, 'fsdb.visibleCache must unregister on dispose')
})

test('E2E: HTTP & WS caches accurately track hits, misses, and hitRate in diagnostics', async () => {
  clearStaticCompressCacheForTest()
  const publicDir = mkdtempSync(join(tmpdir(), 'biu-http-cache-stats-'))
  mkdirSync(join(publicDir, 'assets'), { recursive: true })
  writeFileSync(
    join(publicDir, 'assets', 'app-a1b2c3d4.js'),
    `export const payload = ${JSON.stringify('cache-hit-rate-test-'.repeat(200))};\n`,
  )
  const ctx = new Context()
  cleanupFns.push(async () => {
    clearStaticCompressCacheForTest()
    await ctx.fiber.dispose()
    rmSync(publicDir, { recursive: true, force: true })
  })

  let canAccessCalls = 0
  let canReadRecordCalls = 0
  class FakeAccountService extends Service {
    store = {
      canAccessPluginAsync: async (_acc: string, _ws: string, pluginId: string) => {
        canAccessCalls += 1
        return pluginId === 'allowed-plugin'
      },
      canReadRecordAsync: async (_col: string, agentId: string) => {
        canReadRecordCalls += 1
        return agentId === 'sess-1'
      },
    }
    constructor(c: Context) {
      super(c, 'account')
    }
  }
  new FakeAccountService(ctx)

  const ready = new Promise<number>((resolve) => {
    ctx.on('http/ready', ({ port }) => resolve(port))
  })
  await ctx.plugin(observabilityPlugin)
  await ctx.plugin({ name: 'http', apply: applyHttp }, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
  const port = await ready
  await new Promise((r) => setTimeout(r, 20))

  const http = ctx.get('http' as never) as unknown as {
    router: {
      checkPluginAccessAsync: (
        store: FakeAccountService['store'],
        acc: string,
        ws: string,
        pluginId: string,
      ) => Promise<boolean>
      getPluginAccessCacheStats: () => { size: number; maxSize: number; hits: number; misses: number }
      invalidatePluginAccessCache: () => void
    }
    wsHub: {
      canAccountReadSessionAsync: (ws: string, agentId: string, acc: string) => Promise<boolean>
      getSessionReadCacheStats: () => { size: number; maxSize: number; hits: number; misses: number }
    }
  }
  const obs = getObservabilityPort(ctx)!
  const accountStore = (ctx.get('account' as never) as unknown as FakeAccountService).store

  // 1. http.canAccessPluginCache: 1 miss + 2 hits, then invalidate -> 1 more miss
  assert.equal(await http.router.checkPluginAccessAsync(accountStore, 'u1', 'ws1', 'allowed-plugin'), true)
  assert.equal(await http.router.checkPluginAccessAsync(accountStore, 'u1', 'ws1', 'allowed-plugin'), true)
  assert.equal(await http.router.checkPluginAccessAsync(accountStore, 'u1', 'ws1', 'allowed-plugin'), true)
  assert.equal(canAccessCalls, 1)
  assert.deepEqual(http.router.getPluginAccessCacheStats(), {
    size: 1,
    maxSize: 8192,
    hits: 2,
    misses: 1,
  })
  http.router.invalidatePluginAccessCache()
  assert.equal(await http.router.checkPluginAccessAsync(accountStore, 'u1', 'ws1', 'allowed-plugin'), true)
  assert.equal(canAccessCalls, 2)
  assert.equal(http.router.getPluginAccessCacheStats().misses, 2)
  assert.equal(http.router.getPluginAccessCacheStats().hits, 2)

  // 2. http.staticCompressCache: cold hashed asset = 1 miss (not double-counted), warm fetches = 2 hits
  const r1 = await fetch(`http://127.0.0.1:${port}/assets/app-a1b2c3d4.js`, { headers: { 'accept-encoding': 'br' } })
  assert.equal(r1.status, 200)
  const r2 = await fetch(`http://127.0.0.1:${port}/assets/app-a1b2c3d4.js`, { headers: { 'accept-encoding': 'br' } })
  assert.equal(r2.status, 200)
  const r3 = await fetch(`http://127.0.0.1:${port}/assets/app-a1b2c3d4.js`, { headers: { 'accept-encoding': 'br' } })
  assert.equal(r3.status, 200)
  const afterHttpStatic = getStaticCompressCacheStats()
  assert.equal(afterHttpStatic.misses, 1)
  assert.equal(afterHttpStatic.hits, 2)
  assert.equal(afterHttpStatic.size, 1)

  // Direct compressPayload with cacheKey also increments misses then hits
  const raw = Buffer.from('direct-compress-cache-'.repeat(120))
  compressPayload(raw, 'gzip', { cacheKey: 'direct-test-key\0gzip' })
  compressPayload(raw, 'gzip', { cacheKey: 'direct-test-key\0gzip' })
  assert.equal(getStaticCompressCacheStats().misses, 2)
  assert.equal(getStaticCompressCacheStats().hits, 3)

  // 3. ws.sessionReadCache: 1 miss + 2 hits for sess-1, 1 miss for sess-2
  assert.equal(await http.wsHub.canAccountReadSessionAsync('ws1', 'sess-1', 'u1'), true)
  assert.equal(await http.wsHub.canAccountReadSessionAsync('ws1', 'sess-1', 'u1'), true)
  assert.equal(await http.wsHub.canAccountReadSessionAsync('ws1', 'sess-1', 'u1'), true)
  assert.equal(await http.wsHub.canAccountReadSessionAsync('ws1', 'sess-2', 'u1'), false)
  assert.equal(canReadRecordCalls, 2)
  assert.deepEqual(http.wsHub.getSessionReadCacheStats(), {
    size: 2,
    maxSize: 65536,
    hits: 2,
    misses: 2,
  })

  // Verify DiagnosticsSnapshot surfaces hits, misses, and hitRate for all three caches
  const diag = obs.getDiagnostics('15m')
  const byName = new Map(diag.caches.map((c) => [c.name, c]))
  const pluginCache = byName.get('http.canAccessPluginCache')
  assert.ok(pluginCache)
  assert.equal(pluginCache.hits, 2)
  assert.equal(pluginCache.misses, 2)
  assert.equal(pluginCache.hitRate, 0.5)

  const compressCache = byName.get('http.staticCompressCache')
  assert.ok(compressCache)
  assert.equal(compressCache.hits, 3)
  assert.equal(compressCache.misses, 2)
  assert.equal(compressCache.hitRate, 0.6)

  const wsCache = byName.get('ws.sessionReadCache')
  assert.ok(wsCache)
  assert.equal(wsCache.hits, 2)
  assert.equal(wsCache.misses, 2)
  assert.equal(wsCache.hitRate, 0.5)
})

test('E2E: x-parent-trace-id, W3C traceparent fallback, x-client-route, spans waterfall, routeTraces RUM join, and /api/ops/* self-noise exclusion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-obs-e2e-route-'))
  const dbPath = join(dir, 'biu.sqlite')
  const ctx = new Context()
  cleanupFns.push(async () => {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  await ctx.plugin(toolsPlugin)
  await ctx.plugin(mcpPlugin)
  const { port, http, obs } = await bootHttpWithObs(ctx)
  // Clear any startup libuv probe jitter under heavy CI load so dynamic compression runs deterministically for r1
  ;(obs as { runtimeCollector?: { reset: () => void } }).runtimeCollector?.reset()
  const db = openAndMigrateBiu(dbPath)
  cleanupFns.push(() => db.close())
  db.exec('CREATE TABLE IF NOT EXISTS e2e_pages (id TEXT PRIMARY KEY, title TEXT)')
  db.prepare('INSERT OR REPLACE INTO e2e_pages (id, title) VALUES (?, ?)').run('p-1', 'Hello Trace')

  const mcp = ctx.get('mcp' as never) as unknown as {
    call: (serverId: string, name: string, args: Record<string, unknown>) => Promise<unknown>
  }

  http.route(
    'POST',
    '/api/e2e-action/:id',
    async (route) => {
      const row = db.prepare('SELECT id, title FROM e2e_pages WHERE id = ?').get(route.params.id)
      const echoed = await mcp.call('echo', 'mcp_echo', { text: 'ping' })
      http.broadcast('database', { scope: 'records', path: '/pages' }, 'ws-e2e')
      route.send(200, { row, echoed, pad: 'z'.repeat(5000) })
    },
    { scope: 'public' },
  )

  // 1. Request with x-request-id + x-parent-trace-id + x-client-route (remote client so dynamic compress span fires)
  const r1 = await fetch(`http://127.0.0.1:${port}/api/e2e-action/p-1`, {
    method: 'POST',
    headers: {
      'accept-encoding': 'gzip',
      'x-forwarded-for': '203.0.113.10',
      'x-request-id': 'req-e2e-001',
      'x-parent-trace-id': 'nav-e2e-777',
      'x-client-route': '/w/:id/pages/:id?draft=1',
    },
  })
  assert.equal(r1.status, 200)
  assert.equal(r1.headers.get('x-request-id'), 'req-e2e-001')
  assert.equal(r1.headers.get('x-trace-id'), 'req-e2e-001')

  // 2. Request with W3C traceparent fallback (when x-parent-trace-id is absent)
  const w3cTraceId = '4bf92f3577b34da6a3ce929d0e0e4736'
  const r2 = await fetch(`http://127.0.0.1:${port}/api/e2e-action/p-1`, {
    method: 'POST',
    headers: {
      'x-request-id': 'req-e2e-w3c',
      traceparent: `00-${w3cTraceId}-00f067aa0ba902b7-01`,
      'x-client-route': '/w/:id/pages/:id',
    },
  })
  assert.equal(r2.status, 200)
  assert.equal(r2.headers.get('x-trace-id'), 'req-e2e-w3c')

  // 3. Even unmatched 404 responses always include both x-request-id and X-Trace-Id
  const notFoundRes = await fetch(`http://127.0.0.1:${port}/api/no-such-endpoint`, {
    headers: { 'x-request-id': 'req-404-hdr' },
  })
  assert.equal(notFoundRes.status, 404)
  assert.equal(notFoundRes.headers.get('x-request-id'), 'req-404-hdr')
  assert.equal(notFoundRes.headers.get('x-trace-id'), 'req-404-hdr')

  // 4. Ingest frontend routeTrace via POST /api/ops/rum
  const rumRes = await fetch(`http://127.0.0.1:${port}/api/ops/rum`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      routeTraces: [
        {
          navId: 'nav-e2e-777',
          route: '/w/:id/pages/:id',
          rawPath: '/w/ws-e2e/pages/p-1',
          trigger: 'push',
          startedAt: Date.now() - 50,
          durationMs: 68.5,
          fetchCount: 1,
          errorCount: 0,
          fetches: [
            {
              traceId: 'req-e2e-001',
              method: 'POST',
              path: '/api/e2e-action/:id',
              status: 200,
              startOffsetMs: 3.2,
              durationMs: 25.4,
            },
          ],
        },
      ],
    }),
  })
  assert.equal(rumRes.status, 200)

  // 5. Poll /api/ops/diagnostics (default summary strips spans, ?mode=full returns full waterfall) & verify self-noise exclusion
  const summaryRes = await fetch(`http://127.0.0.1:${port}/api/ops/diagnostics`)
  assert.equal(summaryRes.status, 200)
  const summaryDiag = (await summaryRes.json()) as DiagnosticsSnapshot
  const t1Summary = summaryDiag.recentTraces!.find((t) => t.traceId === 'req-e2e-001')
  assert.ok(t1Summary, 'fast <300ms request must appear in summary recentTraces')
  assert.equal(t1Summary.spans, undefined, 'default summary mode strips spans array')
  assert.ok((t1Summary.spanCount ?? 0) >= 5, 'default summary mode keeps spanCount')

  const diagRes = await fetch(`http://127.0.0.1:${port}/api/ops/diagnostics?mode=full`)
  assert.equal(diagRes.status, 200)
  const diag = (await diagRes.json()) as DiagnosticsSnapshot
  assert.ok(Array.isArray(diag.recentTraces))
  assert.equal(
    diag.recentTraces!.some((t) => t.pattern.startsWith('/api/ops') || t.pattern === '/metrics'),
    false,
    '/api/ops/* and /metrics must be excluded from recentTraces',
  )

  const t1 = diag.recentTraces!.find((t) => t.traceId === 'req-e2e-001')
  assert.ok(t1, 'fast <300ms request must appear in recentTraces')
  assert.equal(t1.parentTraceId, 'nav-e2e-777')
  assert.equal(t1.clientRoute, '/w/:id/pages/:id')
  assert.equal(t1.kind, 'http')
  assert.ok(t1.spans && t1.spans.length >= 5)
  const spanKinds = new Set(t1.spans.map((s) => s.kind))
  assert.ok(spanKinds.has('auth'))
  assert.ok(spanKinds.has('sql'))
  assert.ok(spanKinds.has('mcp'))
  assert.ok(spanKinds.has('ws'))
  assert.ok(spanKinds.has('compress'))

  const tW3c = diag.recentTraces!.find((t) => t.traceId === 'req-e2e-w3c')
  assert.ok(tW3c)
  assert.equal(tW3c.parentTraceId, w3cTraceId)

  // 6. Verify GET /api/ops/traces/:navId joins routeTrace + linked backend recentTraces
  const navLookup = await fetch(`http://127.0.0.1:${port}/api/ops/traces/nav-e2e-777`)
  assert.equal(navLookup.status, 200)
  const navPayload = (await navLookup.json()) as {
    trace: unknown
    relatedTraces: Array<{ traceId: string }>
    routeTrace?: { navId: string; route: string }
  }
  assert.equal(navPayload.trace, null)
  assert.equal(navPayload.routeTrace?.navId, 'nav-e2e-777')
  assert.ok(navPayload.relatedTraces.some((t) => t.traceId === 'req-e2e-001'))
})
