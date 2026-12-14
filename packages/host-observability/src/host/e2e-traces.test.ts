import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Context } from 'cordis'
import { afterEach, describe, test } from 'vitest'
import type { Method, RouteContext, RouteHandler, RouteOptions } from '@biu/types/http'
import type { ClientRouteTraceSample, DiagnosticsSnapshot } from '@biu/host-runtime/ports'
import { destroySharedSqliteReadPool, getSharedSqliteReadPool } from '@biu/host-drivers-local/sqlite-read-pool'
import { setSqliteObserver } from '@biu/host-drivers-local/sqlite-raw'
import type { HttpRouteRegistrar } from './http-routes.ts'
import {
  ObservabilityService,
  normalizeSqlFingerprint,
  registerObservabilityRoutes,
  type SlowTraceRecord,
} from './index.ts'

function createMockHttp() {
  const handlers = new Map<string, { pattern: string; keys: string[]; regex: RegExp; handler: RouteHandler }>()
  const http: HttpRouteRegistrar = {
    route(method: Method, pattern: string, handler: RouteHandler, _options?: RouteOptions) {
      const keys: string[] = []
      const regexSrc =
        '^' +
        pattern.replace(/:([A-Za-z0-9_]+)/g, (_m, k: string) => {
          keys.push(k)
          return '([^/]+)'
        }) +
        '$'
      handlers.set(`${method} ${pattern}`, { pattern, keys, regex: new RegExp(regexSrc), handler })
      return () => handlers.delete(`${method} ${pattern}`)
    },
  }

  async function invoke(
    method: Method,
    rawUrl: string,
    opts?: { headers?: Record<string, string>; body?: unknown },
  ): Promise<{ status: number; headers: Record<string, string>; text: string; json: unknown }> {
    const parsed = new URL(rawUrl, 'http://localhost')
    let matched: { entry: { handler: RouteHandler }; params: Record<string, string> } | null = null
    for (const [key, entry] of handlers) {
      if (!key.startsWith(`${method} `)) continue
      const m = entry.regex.exec(parsed.pathname)
      if (m) {
        const params: Record<string, string> = {}
        entry.keys.forEach((k, idx) => {
          params[k] = decodeURIComponent(m[idx + 1] ?? '')
        })
        matched = { entry, params }
        break
      }
    }
    if (!matched) return { status: 404, headers: {}, text: '', json: null }

    let status = 200
    const resHeaders: Record<string, string> = {}
    let outBuf: Buffer = Buffer.alloc(0)
    const res = {
      setHeader(k: string, v: string) {
        resHeaders[k.toLowerCase()] = String(v)
      },
      writeHead(code: number, hdrs?: Record<string, string>) {
        status = code
        if (hdrs) {
          for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = String(v)
        }
        return this
      },
      end(chunk?: Buffer | string) {
        if (chunk !== undefined) {
          outBuf = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk), 'utf8')
        }
      },
    } as unknown as ServerResponse

    const req = {
      method,
      url: rawUrl,
      headers: opts?.headers ?? {},
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as IncomingMessage

    const routeCtx: RouteContext = {
      req,
      res,
      params: matched.params,
      query: parsed.searchParams,
      async json<T = unknown>() {
        if (opts?.body === undefined) throw new Error('empty body')
        return opts.body as T
      },
      async bytes() {
        return Buffer.from(JSON.stringify(opts?.body ?? null), 'utf8')
      },
      send(code: number, payload: unknown) {
        status = code
        resHeaders['content-type'] = 'application/json; charset=utf-8'
        outBuf = Buffer.from(JSON.stringify(payload), 'utf8')
      },
    }

    await matched.entry.handler(routeCtx)
    const text = outBuf.toString('utf8')
    let json: unknown = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status, headers: resHeaders, text, json }
  }

  return { http, invoke }
}

afterEach(async () => {
  setSqliteObserver(null)
  await destroySharedSqliteReadPool()
})

describe('E2E Trace Spans, Route Traces, PG SQL Fingerprinting & Health Metrics', () => {
  test('captures fast (<300ms) and 4xx requests in recentTraces with sorted spans waterfall while excluding /api/ops/* self-noise', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    try {
      await obs.runWithTrace(
        {
          method: 'POST',
          pattern: '/api/db/list',
          workspaceId: 'ws-e2e',
          traceId: 'req-fast-1',
          parentTraceId: 'nav-abc123',
          clientRoute: '/w/:id/pages/:id',
          kind: 'http',
        },
        async () => {
          obs.recordAuthMs(1.2)
          // Simulate SQLite events via registered observer
          obs['handleSqliteEvent']({
            sql: 'SELECT id, title FROM pages WHERE workspace_id = $1 AND id IN ($2, $3, $4)',
            op: 'all',
            durationMs: 4.8,
            rows: 3,
          })
          obs.recordOutboundFetch({
            method: 'POST',
            url: 'https://api.openai.com/v1/embeddings?key=secret',
            status: 200,
            durationMs: 18.5,
          })
          obs.recordLlmMetric({
            ttftMs: 42,
            totalMs: 95,
            provider: 'openai',
            model: 'gpt-4o-mini',
            inputTokens: 320,
            outputTokens: 85,
          })
          obs.recordMcpCall({
            error: false,
            serverName: 'echo',
            toolName: 'mcp_echo',
            durationMs: 2.4,
          })
          obs.recordSpan({
            kind: 'ws',
            name: 'ws:database',
            startOffsetMs: 100,
            durationMs: 0.5,
            status: 'ok',
            meta: { event: 'database' },
          })
          obs.recordCompressMs(0.9)
          obs.recordHttpFinish({
            method: 'POST',
            pattern: '/api/db/list',
            status: 200,
            totalMs: 125,
            workspaceId: 'ws-e2e',
          })
        },
      )

      // Fast 404 request is also retained in recentTraces
      await obs.runWithTrace(
        {
          method: 'GET',
          pattern: '/api/db/read',
          traceId: 'req-404',
          parentTraceId: 'nav-abc123',
          clientRoute: '/w/:id/pages/:id',
          kind: 'http',
        },
        () => {
          obs.recordHttpFinish({ method: 'GET', pattern: '/api/db/read', status: 404, totalMs: 8 })
        },
      )

      // Self-noise polling endpoints MUST NOT pollute recentTraces, while keeping HTTP counters alive
      for (const noisyPattern of ['/api/ops', '/api/ops/diagnostics', '/api/ops/rum', '/metrics']) {
        await obs.runWithTrace({ method: 'GET', pattern: noisyPattern, traceId: `noise-${noisyPattern}` }, () => {
          obs.recordHttpFinish({ method: 'GET', pattern: noisyPattern, status: 200, totalMs: 15 })
        })
      }

      const snap = obs.getDiagnostics('15m')
      assert.equal(snap.http.totalRequests, 6)
      assert.equal(snap.slowTraces.length, 0, 'fast <300ms 200/404 traces should not enter slowTraces')
      assert.ok(Array.isArray(snap.recentTraces))
      assert.equal(snap.recentTraces!.length, 2, 'self-noise /api/ops/* and /metrics must be excluded from recentTraces')

      const trace = snap.recentTraces!.find((t) => t.traceId === 'req-fast-1')!
      assert.ok(trace)
      assert.equal(trace.parentTraceId, 'nav-abc123')
      assert.equal(trace.clientRoute, '/w/:id/pages/:id')
      assert.equal(trace.kind, 'http')
      assert.ok(Array.isArray(trace.spans))
      assert.equal(trace.spans!.length, 7)
      assert.equal(trace.spanCount, 7)

      const kinds = trace.spans!.map((s) => s.kind)
      for (const expectedKind of ['auth', 'sql', 'outbound', 'llm', 'mcp', 'ws', 'compress'] as const) {
        assert.ok(kinds.includes(expectedKind), `missing span kind ${expectedKind}`)
      }
      // Verify spans are sorted monotonically by startOffsetMs
      for (let i = 1; i < trace.spans!.length; i += 1) {
        assert.ok(trace.spans![i]!.startOffsetMs >= trace.spans![i - 1]!.startOffsetMs)
      }

      const sqlSpan = trace.spans!.find((s) => s.kind === 'sql')!
      assert.equal(sqlSpan.name, 'SELECT id, title FROM pages WHERE workspace_id = ? AND id IN (?,...)')
      assert.equal(sqlSpan.meta?.op, 'all')
      assert.equal(sqlSpan.meta?.rows, 3)

      const llmSpan = trace.spans!.find((s) => s.kind === 'llm')!
      assert.equal(llmSpan.name, 'openai/gpt-4o-mini')
      assert.equal(llmSpan.meta?.inputTokens, 320)
      assert.equal(llmSpan.meta?.outputTokens, 85)

      const mcpSpan = trace.spans!.find((s) => s.kind === 'mcp')!
      assert.equal(mcpSpan.name, 'echo/mcp_echo')
      assert.equal(mcpSpan.meta?.server, 'echo')
      assert.equal(mcpSpan.meta?.tool, 'mcp_echo')

      const prom = await obs.renderPrometheusMetrics()
      assert.match(prom, /biu_llm_tokens_total\{direction="input",provider="openai"\} 320/)
      assert.match(prom, /biu_llm_tokens_total\{direction="output",provider="openai"\} 85/)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('ingests routeTraces via POST /api/ops/rum, preserves navId/traceId on slowFetches & clientErrors, and joins traces in GET /api/ops/traces/:traceId', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    const mock = createMockHttp()
    registerObservabilityRoutes(ctx, mock.http, obs)

    try {
      // 1. Record two HTTP requests under nav-route-1, and an async child agent turn under req-chat-1
      await obs.runWithTrace(
        {
          method: 'GET',
          pattern: '/api/db/list',
          traceId: 'req-list-1',
          parentTraceId: 'nav-route-1',
          clientRoute: '/w/:id/chat',
          kind: 'http',
        },
        () => {
          obs.recordHttpFinish({ method: 'GET', pattern: '/api/db/list', status: 200, totalMs: 22 })
        },
      )

      await obs.runWithTrace(
        {
          method: 'POST',
          pattern: '/api/agents/:id/send',
          traceId: 'req-chat-1',
          parentTraceId: 'nav-route-1',
          clientRoute: '/w/:id/chat',
          kind: 'http',
        },
        () => {
          obs.recordHttpFinish({ method: 'POST', pattern: '/api/agents/:id/send', status: 200, totalMs: 35 })
        },
      )

      // Non-HTTP child agent trace auto-records on completion without affecting HTTP inFlight
      await obs.runWithTrace(
        {
          method: 'AGENT',
          pattern: 'agent:turn',
          workspaceId: 'ws-chat',
          traceId: 'agent-turn-1',
          parentTraceId: 'req-chat-1',
          clientRoute: '/w/:id/chat',
          kind: 'agent',
        },
        async () => {
          assert.equal(obs.traceStore.getInFlightCount(), 0, 'agent trace must not increment HTTP inFlight')
          obs.recordLlmMetric({ totalMs: 55, provider: 'deepseek', model: 'deepseek-chat' })
        },
      )

      // 2. Ingest POST /api/ops/rum with valid routeTrace + self-noise /observability routeTrace + slowFetch
      const rumRes = await mock.invoke('POST', '/api/ops/rum', {
        body: {
          route: '/w/ws-1/chat',
          slowFetches: [
            {
              path: '/api/agents/sess-1/send?foo=1',
              durationMs: 380,
              status: 200,
              route: '/w/:id/chat',
              traceId: 'req-chat-1',
              navId: 'nav-route-1',
            },
            {
              path: '/api/ops/diagnostics',
              durationMs: 420,
              status: 200,
            },
          ],
          routeTraces: [
            {
              navId: 'nav-route-1',
              route: '/w/:id/chat',
              rawPath: '/w/ws-1/chat',
              trigger: 'push',
              startedAt: 1_700_000_000_000,
              durationMs: 145.4,
              fetchCount: 2,
              errorCount: 0,
              fetches: [
                {
                  traceId: 'req-list-1',
                  method: 'GET',
                  path: '/api/db/list',
                  status: 200,
                  startOffsetMs: 4,
                  durationMs: 24,
                  error: false,
                },
                {
                  traceId: 'req-chat-1',
                  method: 'POST',
                  path: '/api/agents/:id/send',
                  status: 200,
                  startOffsetMs: 30,
                  durationMs: 38,
                  error: false,
                },
              ],
            },
            {
              navId: 'nav-self-noise',
              route: '/observability',
              trigger: 'push',
              startedAt: 1_700_000_000_500,
              durationMs: 20,
              fetchCount: 0,
              errorCount: 0,
            },
          ],
        },
      })
      assert.equal(rumRes.status, 200)
      assert.equal((rumRes.json as { accepted: number }).accepted, 2)

      // 3. Ingest POST /api/ops/client-errors with navId
      const errRes = await mock.invoke('POST', '/api/ops/client-errors', {
        body: {
          source: 'api-http-5xx',
          message: 'POST /api/agents/:id/send failed',
          route: '/w/:id/chat',
          traceId: 'req-chat-1',
          navId: 'nav-route-1',
        },
      })
      assert.equal(errRes.status, 200)

      const diag = obs.getDiagnostics('15m')
      assert.equal(diag.routeTraces?.length, 1, '/observability self-route must be ignored')
      assert.equal(diag.routeTraces?.[0]?.navId, 'nav-route-1')
      assert.equal(diag.rum?.slowFetches?.length, 1)
      assert.equal(diag.rum?.slowFetches?.[0]?.traceId, 'req-chat-1')
      assert.equal(diag.rum?.slowFetches?.[0]?.navId, 'nav-route-1')
      assert.equal(diag.clientErrors?.[0]?.navId, 'nav-route-1')

      // 4. Lookup by frontend navId returns routeTrace + HTTP children + 2nd-hop async agent trace
      const byNav = await mock.invoke('GET', '/api/ops/traces/nav-route-1')
      assert.equal(byNav.status, 200)
      const byNavBody = byNav.json as {
        trace: SlowTraceRecord | null
        relatedTraces: SlowTraceRecord[]
        routeTrace?: ClientRouteTraceSample
      }
      assert.equal(byNavBody.trace, null)
      assert.equal(byNavBody.routeTrace?.navId, 'nav-route-1')
      assert.deepEqual(
        byNavBody.relatedTraces.map((t) => t.traceId).sort(),
        ['agent-turn-1', 'req-chat-1', 'req-list-1'],
      )

      // 5. Lookup by backend HTTP traceId returns trace + sibling HTTP + child agent trace + parent routeTrace
      const byReq = await mock.invoke('GET', '/api/ops/traces/req-chat-1')
      assert.equal(byReq.status, 200)
      const byReqBody = byReq.json as {
        trace: SlowTraceRecord | null
        relatedTraces: SlowTraceRecord[]
        routeTrace?: ClientRouteTraceSample
      }
      assert.equal(byReqBody.trace?.traceId, 'req-chat-1')
      assert.equal(byReqBody.routeTrace?.navId, 'nav-route-1')
      assert.deepEqual(
        byReqBody.relatedTraces.map((t) => t.traceId).sort(),
        ['agent-turn-1', 'req-list-1'],
      )

      // 6. Unknown ID still 404s
      const missing = await mock.invoke('GET', '/api/ops/traces/does-not-exist')
      assert.equal(missing.status, 404)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('normalizes PostgreSQL positional parameters ($1, $2) and IN ($1, $2, $3) lists without corrupting $ identifiers', () => {
    const pgIn1 = normalizeSqlFingerprint(
      'SELECT id, title FROM pages WHERE workspace_id = $1 AND id IN ($2, $3, $4) ORDER BY updated_at DESC LIMIT $5',
    )
    const pgIn2 = normalizeSqlFingerprint(
      'SELECT id, title FROM pages WHERE workspace_id = $1 AND id IN ($2, $3, $4, $5, $6, $7) ORDER BY updated_at DESC LIMIT $8',
    )
    const sqliteEquiv = normalizeSqlFingerprint(
      "SELECT id, title FROM pages WHERE workspace_id = 'ws-1' AND id IN ('a', 'b', 'c') ORDER BY updated_at DESC LIMIT 50",
    )
    assert.equal(pgIn1, 'SELECT id, title FROM pages WHERE workspace_id = ? AND id IN (?,...) ORDER BY updated_at DESC LIMIT ?')
    assert.equal(pgIn1, pgIn2)
    assert.equal(pgIn1, sqliteEquiv)

    // Identifiers containing $N must remain intact
    assert.equal(
      normalizeSqlFingerprint('SELECT json$1, col_2 FROM t$9 WHERE a = $1 AND b = $12'),
      'SELECT json$1, col_2 FROM t$9 WHERE a = ? AND b = ?',
    )
  })

  test('wires live workspace activeAgents, exports biu_health_status (0/1/2), and registers sqliteReadPool gauge when shared pool exists', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    try {
      let liveAgents: Record<string, number> = { 'ws-alpha': 2 }
      const unsubAgents = obs.registerWorkspaceAgentsProvider(() => liveAgents)

      let diag: DiagnosticsSnapshot = obs.getDiagnostics('15m')
      assert.equal(diag.hotWorkspaces.find((w) => w.workspaceId === 'ws-alpha')?.activeAgents, 2)

      // Healthy -> biu_health_status 0; no read pool spawned yet
      let prom = await obs.renderPrometheusMetrics()
      assert.match(prom, /biu_health_status 0\b/)
      assert.doesNotMatch(prom, /biu_sqliteReadPool_threads/)

      // Instantiate shared SqliteReadPool -> gauge automatically appears
      const pool = getSharedSqliteReadPool({ minThreads: 0, maxThreads: 1 })
      assert.ok(pool)
      prom = await obs.renderPrometheusMetrics()
      assert.match(prom, /biu_sqliteReadPool_threads \d+/)
      assert.match(prom, /biu_sqliteReadPool_queueSize 0/)

      // Trigger degraded health (1 SQLITE_BUSY error) -> biu_health_status 1
      obs['handleSqliteEvent']({ sql: 'UPDATE t SET v = 1', op: 'run', durationMs: 5, errorCode: 'SQLITE_BUSY' })
      prom = await obs.renderPrometheusMetrics()
      assert.match(prom, /biu_health_status 1\b/)

      // Trigger critical health (unhandledRejection) -> biu_health_status 2
      obs.recordProcessEvent('unhandledRejection', { name: 'Error', message: 'fatal test' })
      prom = await obs.renderPrometheusMetrics()
      assert.match(prom, /biu_health_status 2\b/)

      // Agent finishes -> activeAgents drops to 0
      liveAgents = {}
      obs.tenantHotspots.recordHttp('ws-alpha')
      diag = obs.getDiagnostics('15m')
      assert.equal(diag.hotWorkspaces.find((w) => w.workspaceId === 'ws-alpha')?.activeAgents, 0)

      unsubAgents()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
