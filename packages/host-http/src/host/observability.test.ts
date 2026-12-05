import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context, Service } from 'cordis'
import { register as globalPromRegister } from 'prom-client'
import { WebSocket } from 'ws'
import * as http from './index.ts'
import {
  HostMetricsRegistry,
  MAX_REQUEST_ID_LENGTH,
  OVERFLOW_ROUTE_KEY,
  REQUEST_ID_HEADER,
  createStructuredLogger,
  getCurrentRequestId,
  getRequestContext,
  isLoopbackAddress,
  normalizeRoutePath,
  resolveLogFormat,
  resolveRequestId,
  runWithRequestContext,
  sanitizeRequestId,
} from './observability.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('request id & AsyncLocalStorage context', () => {
  test('sanitizes incoming x-request-id and generates fallback when empty or invalid', () => {
    assert.equal(sanitizeRequestId('req_123-abc:4.5'), 'req_123-abc:4.5')
    assert.equal(sanitizeRequestId(['first-id', 'second-id']), 'first-id')
    assert.equal(sanitizeRequestId('  abc\r\n<script>def  '), 'abcscriptdef')
    assert.equal(sanitizeRequestId('   \r\n\t   '), null)
    assert.equal(sanitizeRequestId(undefined), null)

    const longId = 'a'.repeat(120)
    const sanitized = sanitizeRequestId(longId)
    assert.ok(sanitized)
    assert.equal(sanitized.length, MAX_REQUEST_ID_LENGTH)

    const generated = resolveRequestId(undefined)
    assert.match(generated, /^[0-9a-f]{16}$/)
    assert.equal(resolveRequestId('client-trace-42'), 'client-trace-42')
  })

  test('propagates request context across async boundaries without cross-request leakage', async () => {
    assert.equal(getRequestContext(), undefined)
    assert.equal(getCurrentRequestId(), undefined)

    const results = await Promise.all([
      runWithRequestContext(
        { requestId: 'req-alpha', method: 'GET', path: '/a', startedAt: 100 },
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 15))
          return { id: getCurrentRequestId(), ctx: getRequestContext() }
        },
      ),
      runWithRequestContext(
        { requestId: 'req-beta', method: 'POST', path: '/b', startedAt: 200 },
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 5))
          return { id: getCurrentRequestId(), ctx: getRequestContext() }
        },
      ),
    ])

    assert.equal(results[0]?.id, 'req-alpha')
    assert.equal(results[0]?.ctx?.path, '/a')
    assert.equal(results[1]?.id, 'req-beta')
    assert.equal(results[1]?.ctx?.method, 'POST')
    assert.equal(getCurrentRequestId(), undefined)
  })
})

describe('structured logger', () => {
  test('emits single-line JSON enriched with requestId, handles errors and circular references', () => {
    const lines: Array<{ line: string; level: string }> = []
    const logger = createStructuredLogger('http', {
      format: 'json',
      minLevel: 'debug',
      now: () => new Date('2026-01-02T03:04:05.000Z'),
      write: (line, level) => lines.push({ line, level }),
    })

    const circular: Record<string, unknown> = { ok: true }
    circular.self = circular

    runWithRequestContext({ requestId: 'trace-99', method: 'GET', path: '/x', startedAt: 0 }, () => {
      logger.info('request handled', { status: 200, circular })
      logger.child('auth').error(new Error('boom'), { code: 'E_AUTH' })
    })

    assert.equal(lines.length, 2)
    assert.ok(!lines[0]!.line.includes('\n'))
    const parsed0 = JSON.parse(lines[0]!.line)
    assert.equal(parsed0.ts, '2026-01-02T03:04:05.000Z')
    assert.equal(parsed0.level, 'info')
    assert.equal(parsed0.scope, 'http')
    assert.equal(parsed0.requestId, 'trace-99')
    assert.equal(parsed0.msg, 'request handled')
    assert.equal(parsed0.status, 200)
    assert.equal(parsed0.circular.self, '[Circular]')

    const parsed1 = JSON.parse(lines[1]!.line)
    assert.equal(parsed1.level, 'error')
    assert.equal(parsed1.scope, 'http:auth')
    assert.equal(parsed1.requestId, 'trace-99')
    assert.equal(parsed1.msg, 'boom')
    assert.equal(parsed1.error.name, 'Error')
    assert.equal(parsed1.error.message, 'boom')
    assert.equal(parsed1.code, 'E_AUTH')
  })

  test('emits concise pretty format in dev and switches via BIU_LOG_FORMAT / NODE_ENV', () => {
    const prevFormat = process.env.BIU_LOG_FORMAT
    const prevNodeEnv = process.env.NODE_ENV
    try {
      delete process.env.BIU_LOG_FORMAT
      process.env.NODE_ENV = 'development'
      assert.equal(resolveLogFormat(), 'pretty')

      process.env.NODE_ENV = 'production'
      assert.equal(resolveLogFormat(), 'json')

      process.env.BIU_LOG_FORMAT = 'pretty'
      assert.equal(resolveLogFormat(), 'pretty')

      process.env.BIU_LOG_FORMAT = 'json'
      process.env.NODE_ENV = 'development'
      assert.equal(resolveLogFormat(), 'json')
    } finally {
      if (prevFormat === undefined) delete process.env.BIU_LOG_FORMAT
      else process.env.BIU_LOG_FORMAT = prevFormat
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
    }

    const lines: string[] = []
    const logger = createStructuredLogger('host', {
      format: 'pretty',
      minLevel: 'info',
      now: () => new Date('2026-01-02T03:04:05.000Z'),
      write: (line) => lines.push(line),
    })

    logger.debug('suppressed')
    runWithRequestContext({ requestId: 'dev-1', method: 'GET', path: '/', startedAt: 0 }, () => {
      logger.warn('slow query', { ms: 42 })
    })

    assert.equal(lines.length, 1)
    assert.equal(lines[0], '2026-01-02T03:04:05.000Z [WARN] [host] [req=dev-1] slow query ms=42')
  })
})

describe('HostMetricsRegistry', () => {
  test('normalizes dynamic paths and enforces maxRoutes cardinality bound', () => {
    assert.equal(normalizeRoutePath('/api/agents/123', '/api/agents/:id'), '/api/agents/:id')
    assert.equal(normalizeRoutePath('/assets/index-Abc123.js'), '/assets/:file')
    assert.equal(normalizeRoutePath('/api/items/550e8400-e29b-41d4-a716-446655440000/detail'), '/api/items/:id/detail')
    assert.equal(normalizeRoutePath('/api/users/987654/profile'), '/api/users/:id/profile')
    assert.equal(isLoopbackAddress('127.0.0.1'), true)
    assert.equal(isLoopbackAddress('::1'), true)
    assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true)
    assert.equal(isLoopbackAddress('192.168.1.5'), false)

    const registry = new HostMetricsRegistry({ maxRoutes: 2, enableEventLoopMonitor: false })
    try {
      registry.recordHttpRequest({ method: 'GET', route: '/r1', statusCode: 200, durationMs: 5 })
      registry.recordHttpRequest({ method: 'GET', route: '/r2', statusCode: 200, durationMs: 10 })
      registry.recordHttpRequest({ method: 'GET', route: '/r3', statusCode: 404, durationMs: 15 })
      registry.recordHttpRequest({ method: 'GET', route: '/r4', statusCode: 500, durationMs: 20 })

      const snap = registry.snapshot()
      assert.equal(snap.http.totalRequests, 4)
      assert.equal(snap.http.errors4xx, 1)
      assert.equal(snap.http.errors5xx, 1)
      const overflow = snap.http.routes.find((r) => r.route === OVERFLOW_ROUTE_KEY)
      assert.ok(overflow)
      assert.equal(overflow.count, 2)
      assert.equal(overflow.errors4xx, 1)
      assert.equal(overflow.errors5xx, 1)
    } finally {
      registry.dispose()
    }
  })

  test('computes exact rolling P50/P95/P99 latency percentiles and Prometheus exposition text', async () => {
    const registry = new HostMetricsRegistry({
      reservoirSize: 100,
      getWsStats: () => ({ activeConnections: 7, customConnections: 2, workspaces: 3, accounts: 5 }),
    })
    try {
      for (let i = 1; i <= 100; i++) {
        registry.recordHttpRequest({
          method: 'GET',
          route: '/api/items/:id',
          statusCode: i === 100 ? 500 : i >= 96 ? 404 : 200,
          durationMs: i,
        })
      }

      const snap = registry.snapshot()
      assert.equal(snap.eventLoopDelayMs.enabled, true)
      assert.ok(Number.isFinite(snap.eventLoopDelayMs.p99))
      assert.deepEqual(snap.ws, { activeConnections: 7, customConnections: 2, workspaces: 3, accounts: 5 })

      const route = snap.http.routes.find((r) => r.route === '/api/items/:id')
      assert.ok(route)
      assert.equal(route.count, 100)
      assert.equal(route.status2xx, 95)
      assert.equal(route.errors4xx, 4)
      assert.equal(route.errors5xx, 1)
      assert.equal(route.latencyMs.p50, 50)
      assert.equal(route.latencyMs.p95, 95)
      assert.equal(route.latencyMs.p99, 99)
      assert.equal(route.latencyMs.avg, 50.5)
      assert.equal(route.latencyMs.max, 100)

      // Push 100 fresh samples of 10ms to confirm rolling reservoir evicts stale values
      for (let i = 0; i < 100; i++) {
        registry.recordHttpRequest({ method: 'GET', route: '/api/items/:id', statusCode: 200, durationMs: 10 })
      }
      const rolled = registry.snapshot().http.routes.find((r) => r.route === '/api/items/:id')!
      assert.equal(rolled.latencyMs.p50, 10)
      assert.equal(rolled.latencyMs.p95, 10)
      assert.equal(rolled.latencyMs.p99, 10)

      const prom = registry.formatPrometheus()
      assert.match(prom, /# TYPE biu_http_requests_total counter/)
      assert.match(prom, /biu_http_requests_total\{method="GET",route="\/api\/items\/:id"\} 200/)
      assert.match(prom, /biu_http_request_errors_total\{method="GET",route="\/api\/items\/:id",class="4xx"\} 4/)
      assert.match(prom, /biu_http_request_errors_total\{method="GET",route="\/api\/items\/:id",class="5xx"\} 1/)
      assert.match(prom, /biu_http_request_duration_ms\{method="GET",route="\/api\/items\/:id",quantile="0\.95"\} 10/)
      assert.match(prom, /biu_ws_connections_active 7/)
      assert.match(prom, /biu_event_loop_delay_milliseconds\{quantile="0\.99"\}/)

      // Isolated prom-client Registry: async metrics() works and global default registry stays clean
      assert.equal(globalPromRegister.getMetricsAsArray().length, 0)
      const promAsync = await registry.formatPrometheusAsync()
      assert.match(promAsync, /biu_http_requests_total\{method="GET",route="\/api\/items\/:id"\} 200/)
      assert.match(promAsync, /biu_ws_connections_active 7/)
    } finally {
      registry.dispose()
      registry.dispose() // idempotent
      assert.equal(registry.snapshot().eventLoopDelayMs.enabled, false)
    }
  })
})

describe('HttpService observability integration', () => {
  test('propagates x-request-id, records normalized route metrics, exposes JSON & Prometheus /healthz/metrics, and tracks live WS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-http-obs-'))
    dirs.push(dir)
    mkdirSync(join(dir, 'public'))
    writeFileSync(join(dir, 'public', 'index.html'), '<html></html>')

    const prevMetricsToken = process.env.BIU_METRICS_TOKEN
    process.env.BIU_METRICS_TOKEN = 'secret-metrics-token'

    const ctx = new Context()
    class FakeAccount extends Service {
      store = {
        accountByToken: (token: string) => (token === 'valid-account-token' ? { id: 'acc-1' } : null),
        activeWorkspaceId: () => 'ws-1',
        isMember: () => true,
      }
      constructor(inner: Context) {
        super(inner, 'account')
      }
    }
    await ctx.plugin(FakeAccount)

    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: join(dir, 'public'), sharePort: 0 })
    const port = await ready
    const origin = `http://127.0.0.1:${port}`

    ctx.http.route(
      'GET',
      '/api/obs-items/:id',
      async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 2))
        route.send(200, {
          id: route.params.id,
          requestId: getCurrentRequestId(),
          ctxPath: getRequestContext()?.path,
        })
      },
      { scope: 'public' },
    )
    ctx.http.route(
      'GET',
      '/api/obs-fail',
      () => {
        throw new Error('simulated failure')
      },
      { scope: 'public' },
    )

    let ws: WebSocket | null = null
    try {
      // 1. /healthz remains untouched and receives x-request-id
      const health = await fetch(`${origin}/healthz`)
      assert.equal(health.status, 200)
      assert.deepEqual(await health.json(), { ok: true, draining: false })
      assert.match(health.headers.get(REQUEST_ID_HEADER) ?? '', /^[0-9a-f]{16}$/)

      // 2. Incoming x-request-id is echoed back and available via AsyncLocalStorage in async handlers
      const customRes = await fetch(`${origin}/api/obs-items/item-1`, {
        headers: { 'x-request-id': 'client-req-123' },
      })
      assert.equal(customRes.status, 200)
      assert.equal(customRes.headers.get(REQUEST_ID_HEADER), 'client-req-123')
      const customBody = (await customRes.json()) as { id: string; requestId: string; ctxPath: string }
      assert.deepEqual(customBody, {
        id: 'item-1',
        requestId: 'client-req-123',
        ctxPath: '/api/obs-items/item-1',
      })

      // 3. Multiple dynamic IDs collapse into the single route pattern /api/obs-items/:id
      await fetch(`${origin}/api/obs-items/item-2`)
      await fetch(`${origin}/api/obs-items/item-3`)
      const failRes = await fetch(`${origin}/api/obs-fail`)
      assert.equal(failRes.status, 500)
      const notFoundRes = await fetch(`${origin}/api/does-not-exist-404`)
      assert.equal(notFoundRes.status, 404)
      assert.ok(notFoundRes.headers.get(REQUEST_ID_HEADER))

      // 4. Open a WebSocket and verify live WS gauge increments
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws?workspaceId=ws-1`, {
        headers: { Cookie: 'biu_account=valid-account-token' },
      })
      await new Promise<void>((resolve, reject) => {
        ws!.once('error', reject)
        ws!.once('message', () => resolve())
      })

      // 5. GET /healthz/metrics from loopback returns JSON snapshot
      const metricsRes = await fetch(`${origin}/healthz/metrics`)
      assert.equal(metricsRes.status, 200)
      assert.equal(metricsRes.headers.get('cache-control'), 'no-store')
      const snap = (await metricsRes.json()) as http.HostMetricsSnapshot
      assert.equal(snap.ws.activeConnections, 1)
      const itemsMetric = snap.http.routes.find((r) => r.route === '/api/obs-items/:id')
      assert.ok(itemsMetric)
      assert.equal(itemsMetric.count, 3)
      assert.equal(itemsMetric.status2xx, 3)
      assert.ok(itemsMetric.latencyMs.p50 >= 0)

      const failMetric = snap.http.routes.find((r) => r.route === '/api/obs-fail')
      assert.ok(failMetric)
      assert.equal(failMetric.errors5xx, 1)

      // 6. Prometheus text format via ?format=prometheus and Accept: text/plain
      const promQuery = await fetch(`${origin}/healthz/metrics?format=prometheus`)
      assert.equal(promQuery.status, 200)
      assert.match(promQuery.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/)
      const promText = await promQuery.text()
      assert.match(promText, /biu_http_requests_total\{method="GET",route="\/api\/obs-items\/:id"\} 3/)
      assert.match(promText, /biu_ws_connections_active 1/)

      const promAccept = await fetch(`${origin}/healthz/metrics`, {
        headers: { Accept: 'text/plain' },
      })
      assert.equal(promAccept.status, 200)
      assert.match(promAccept.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/)

      // 7. Non-loopback (proxied X-Forwarded-For) requires authentication
      const denied = await fetch(`${origin}/healthz/metrics`, {
        headers: { 'x-forwarded-for': '203.0.113.42' },
      })
      assert.equal(denied.status, 403)

      const allowedByMetricsToken = await fetch(`${origin}/healthz/metrics`, {
        headers: {
          'x-forwarded-for': '203.0.113.42',
          Authorization: 'Bearer secret-metrics-token',
        },
      })
      assert.equal(allowedByMetricsToken.status, 200)

      const allowedByAccount = await fetch(`${origin}/healthz/metrics`, {
        headers: {
          'x-forwarded-for': '203.0.113.42',
          Authorization: 'Bearer valid-account-token',
        },
      })
      assert.equal(allowedByAccount.status, 200)

      // 8. Close WS and verify gauge drops to 0
      const closed = new Promise<void>((resolve) => ws!.once('close', () => resolve()))
      ws.close()
      await closed
      ws = null
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(ctx.http.getWsStats().activeConnections, 0)
    } finally {
      ws?.close()
      if (prevMetricsToken === undefined) delete process.env.BIU_METRICS_TOKEN
      else process.env.BIU_METRICS_TOKEN = prevMetricsToken
      await ctx.fiber.dispose()
    }
  })
})
