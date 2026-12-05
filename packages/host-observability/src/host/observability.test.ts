import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { register as globalPromRegister } from 'prom-client'
import { afterEach, describe, test } from 'vitest'
import type { Method, RouteContext, RouteHandler, RouteOptions } from '@biu/types/http'
import {
  closeAllSharedBiuConnections,
  openAndMigrateBiu,
  runWithAccount,
} from '@biu/host-plugin-loader/data-dir'
import {
  getObservabilityPort,
  getSqliteObserver,
  setSqliteObserver,
  type DiagnosticsSnapshot,
  type SqlMetricEvent,
} from '@biu/host-plugin-loader/ports'
import {
  MetricsRegistry,
  ObservabilityService,
  ProfilerBusyError,
  RuntimeProfiler,
  SqlProfiler,
  TenantHotspotTracker,
  TraceStore,
  apply,
  clampProfileDurationSec,
  normalizeSqlFingerprint,
  registerObservabilityRoutes,
} from './index.ts'

const savedEnv = { ...process.env }

afterEach(() => {
  setSqliteObserver(null)
  closeAllSharedBiuConnections()
  for (const key of [
    'BIU_ONLINE',
    'BIU_PROFILE',
    'BIU_METRICS_TOKEN',
    'BIU_OBS_SLOW_SQL_MS',
    'BIU_OBS_SLOW_REQ_MS',
    'BIU_OBS_N_PLUS_ONE_SQL',
    'BIU_OBS_STALL_MS',
    'BIU_HOME',
  ]) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

describe('MetricsRegistry', () => {
  test('renders Counter, Gauge, Histogram in Prometheus v0.0.4 text format with cardinality cap', () => {
    const reg = new MetricsRegistry()
    const c = reg.counter('test_requests_total', 'Total test requests', { maxSeries: 3 })
    c.inc({ route: '/a', note: 'hello "world"\nline2' }, 2)
    c.inc({ route: '/b' }, 1)
    c.inc({ route: '/c' }, 1)
    // Exceeds maxSeries=3 -> folds into overflow series
    c.inc({ route: '/d' }, 5)
    c.inc({ route: '/e' }, 7)

    assert.equal(c.seriesCount(), 4) // 3 distinct + 1 overflow
    assert.equal(c.total(), 16)

    const g = reg.gauge('test_active', 'Active items')
    g.set(42)
    assert.equal(g.get(), 42)

    const h = reg.histogram('test_latency_ms', 'Latency ms', [10, 50, 100])
    for (const v of [5, 15, 25, 60, 120]) h.observe(v, { op: 'read' })

    const q = h.quantiles({ op: 'read' })
    assert.equal(q.count, 5)
    assert.equal(q.p50, 25)
    assert.equal(q.max, 120)

    const text = reg.renderPrometheus()
    assert.ok(text.includes('# HELP test_requests_total Total test requests'))
    assert.ok(text.includes('# TYPE test_requests_total counter'))
    assert.ok(text.includes('note="hello \\"world\\"\\nline2"'))
    assert.ok(text.includes('overflow="true"'))
    assert.ok(text.includes('# TYPE test_latency_ms histogram'))
    assert.ok(text.includes('test_latency_ms_bucket{op="read",le="10"} 1'))
    assert.ok(text.includes('test_latency_ms_bucket{op="read",le="50"} 3'))
    assert.ok(text.includes('test_latency_ms_bucket{op="read",le="100"} 4'))
    assert.ok(text.includes('test_latency_ms_bucket{op="read",le="+Inf"} 5'))
    assert.ok(text.includes('test_latency_ms_count{op="read"} 5'))
    assert.ok(text.endsWith('\n'))
  })

  test('isolates each MetricsRegistry from the global prom-client registry and supports collectDefaultMetrics + async metrics()', async () => {
    const regA = new MetricsRegistry({ collectDefaultMetrics: true })
    const regB = new MetricsRegistry()

    const cA = regA.counter('isolated_counter_total', 'Counter in registry A')
    const cB = regB.counter('isolated_counter_total', 'Counter in registry B')
    cA.inc({ env: 'a' }, 3)
    cB.inc({ env: 'b' }, 9)

    // Dynamic label expansion on Histogram preserves prior bucket observations without duplicating series
    const h = regB.histogram('dynamic_hist_ms', 'Dynamic histogram', [10, 50])
    h.observe(5, { op: 'read' })
    h.observe(25, { op: 'read', route: '/items' })
    h.observe(40, { op: 'read' })

    // Neither registry pollutes prom-client's global default registry
    assert.equal(globalPromRegister.getMetricsAsArray().length, 0)
    assert.notEqual(regA.getPromRegistry(), regB.getPromRegistry())

    const syncA = regA.renderPrometheus()
    const asyncA = await regA.renderPrometheusAsync()
    assert.ok(syncA.includes('isolated_counter_total{env="a"} 3'))
    assert.ok(!syncA.includes('env="b"'))
    assert.ok(syncA.includes('nodejs_heap_size_total_bytes'))
    assert.ok(syncA.includes('nodejs_eventloop_lag_seconds'))
    assert.ok(asyncA.includes('isolated_counter_total{env="a"} 3'))
    assert.ok(asyncA.includes('nodejs_version_info'))

    const syncB = regB.renderPrometheus()
    assert.ok(syncB.includes('isolated_counter_total{env="b"} 9'))
    assert.ok(!syncB.includes('env="a"'))
    assert.ok(syncB.includes('dynamic_hist_ms_count{op="read"} 2'))
    assert.ok(syncB.includes('dynamic_hist_ms_count{op="read",route="/items"} 1'))

    // Unregistering dynamic collectors cleans up stale prom-client gauges
    let active = true
    const unsub = regB.registerCollector('ephemeral', () =>
      active ? [{ name: 'ephemeral_gauge', help: 'Ephemeral gauge', value: 7 }] : [],
    )
    assert.ok(regB.renderPrometheus().includes('ephemeral_gauge 7'))
    active = false
    assert.ok(!regB.renderPrometheus().includes('ephemeral_gauge'))
    unsub()
  })
})

describe('SqlProfiler & sqlite-pool observer hook', () => {
  test('normalizes SQL literals, IN lists, and comments into stable fingerprints', () => {
    const fp1 = normalizeSqlFingerprint(
      "/* tag */ SELECT * FROM pages WHERE id IN ('a', 'b', 'c') AND version = 42 -- comment",
    )
    const fp2 = normalizeSqlFingerprint(
      "SELECT *   FROM pages WHERE id IN ('x', 'y', 'z', 'w') AND version = 999",
    )
    assert.equal(fp1, fp2)
    assert.equal(fp1, 'SELECT * FROM pages WHERE id IN (?,...) AND version = ?')
  })

  test('tracks slow SQL top-50, tx duration, and SQLITE_BUSY counts', () => {
    const profiler = new SqlProfiler({ slowSqlMs: 10 })
    profiler.record({ sql: 'SELECT 1', op: 'get', durationMs: 2 })
    profiler.record({ sql: "SELECT * FROM tasks WHERE id = '1'", op: 'all', durationMs: 25 }, 'GET /api/tasks')
    profiler.record({ sql: "SELECT * FROM tasks WHERE id = '2'", op: 'all', durationMs: 40 }, 'GET /api/tasks')
    profiler.record({
      sql: 'UPDATE tasks SET title = ?',
      op: 'run',
      durationMs: 12,
      errorCode: 'SQLITE_BUSY',
    })
    profiler.record({ sql: 'BEGIN IMMEDIATE', op: 'exec', durationMs: 1, isBeginTx: true, isEndTx: false })
    profiler.record({ sql: 'COMMIT', op: 'exec', durationMs: 8, isBeginTx: false, isEndTx: true })

    const snap = profiler.getSnapshot()
    assert.equal(snap.totalQueries, 6)
    assert.equal(snap.slowQueryCount, 3)
    assert.equal(snap.busyCount, 1)
    assert.equal(snap.txCount, 1)
    assert.ok(snap.txMaxMs >= 8)
    assert.equal(snap.topSlowSql.length, 2)
    assert.equal(snap.topSlowSql[0]!.fingerprint, 'SELECT * FROM tasks WHERE id = ?')
    assert.equal(snap.topSlowSql[0]!.count, 2)
    assert.equal(snap.topSlowSql[0]!.maxMs, 40)
    assert.equal(snap.topSlowSql[0]!.lastRoute, 'GET /api/tasks')
  })

  test('setSqliteObserver observes pooled and in-memory SQLite without altering results or errors', () => {
    const events: SqlMetricEvent[] = []
    const dir = mkdtempSync(join(tmpdir(), 'biu-obs-sql-'))
    const file = join(dir, 'biu.sqlite')
    try {
      const db1 = openAndMigrateBiu(file)
      const db2 = openAndMigrateBiu(file)

      // Null observer fast-path preserves statement identity
      assert.equal(getSqliteObserver(), null)
      assert.equal(db1.prepare('SELECT 1 AS v'), db2.prepare('SELECT 1 AS v'))

      setSqliteObserver((ev) => events.push(ev))
      assert.ok(getSqliteObserver() !== null)

      // Observed prepared statements STILL preserve identity across pooled handles
      const s1 = db1.prepare('SELECT 1 AS v')
      const s2 = db2.prepare('SELECT 1 AS v')
      assert.equal(s1, s2)
      assert.equal((s1.get() as { v: number }).v, 1)
      assert.equal((s1.all() as Array<{ v: number }>)[0]!.v, 1)

      db1.exec('BEGIN IMMEDIATE')
      db1.exec('COMMIT')

      // Error propagation is untouched while still recorded
      assert.throws(() => {
        db1.exec('SELECT * FROM table_that_does_not_exist_xyz')
      })

      assert.ok(events.some((e) => e.op === 'get' && e.sql === 'SELECT 1 AS v'))
      assert.ok(events.some((e) => e.op === 'all' && e.sql === 'SELECT 1 AS v'))
      assert.ok(events.some((e) => e.op === 'exec' && e.isBeginTx === true))
      assert.ok(events.some((e) => e.op === 'exec' && e.isEndTx === true))
      assert.ok(events.some((e) => e.op === 'exec' && e.errorCode !== undefined))

      db1.close()
      db2.close()
    } finally {
      setSqliteObserver(null)
      closeAllSharedBiuConnections()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('TraceStore & TenantHotspotTracker', () => {
  test('propagates AsyncLocalStorage trace and captures slow, N+1, and 5xx requests', async () => {
    const store = new TraceStore({ slowReqMs: 100, nPlusOneSql: 3 })

    await store.runWithTrace({ method: 'GET', pattern: '/api/items', traceId: 'trace-n1' }, async () => {
      store.recordAuthMs(4.5)
      store.setTraceWorkspace('ws-hot')
      store.recordSql('SELECT 1', 1)
      store.recordSql('SELECT 2', 8)
      store.recordSql('SELECT 3', 3)
      store.recordSql('SELECT 4', 12)
      await Promise.resolve()
      store.recordCompressMs(2.2)
      assert.equal(store.getInFlightCount(), 1)
      store.recordHttpFinish({ method: 'GET', pattern: '/api/items', status: 200, totalMs: 45 })
    })

    assert.equal(store.getInFlightCount(), 0)
    const found = store.getTraceById('trace-n1')
    assert.ok(found)
    assert.equal(found.nPlusOne, true)
    assert.equal(found.sqlCount, 4)
    assert.equal(found.workspaceId, 'ws-hot')
    assert.equal(found.authMs, 4.5)
    assert.equal(found.compressMs, 2.2)
    assert.equal(found.topSql.length, 3)
    assert.equal(found.topSql[0]!.fingerprint, 'SELECT 4')
    assert.equal(found.topSql[0]!.durationMs, 12)
  })

  test('tracks top workspaces across sliding window including full 60m retention', () => {
    const tracker = new TenantHotspotTracker()
    const now = Date.now()
    // Activity 45m ago should still be retained in 60m window (and excluded from 5m window)
    tracker.recordHttp('ws-old', now - 45 * 60_000)
    tracker.recordHttp('ws-a', now)
    tracker.recordHttp('ws-b', now)
    tracker.recordHttp('ws-b', now)
    tracker.recordSql('ws-b', 25, now)
    tracker.recordWsBroadcast('ws-b', 4, now)
    tracker.setWorkspaceAgents({ 'ws-a': 1, 'ws-b': 3 }, now)

    const top5m = tracker.getTopWorkspaces(20, 5, now)
    assert.equal(top5m[0]!.workspaceId, 'ws-b')
    assert.equal(top5m[0]!.httpRequests, 2)
    assert.equal(top5m[0]!.sqlCount, 1)
    assert.equal(top5m[0]!.wsBroadcasts, 4)
    assert.equal(top5m[0]!.activeAgents, 3)
    assert.equal(top5m.some((w) => w.workspaceId === 'ws-old'), false)

    const top60m = tracker.getTopWorkspaces(20, 60, now)
    assert.equal(top60m.some((w) => w.workspaceId === 'ws-old' && w.httpRequests === 1), true)
  })
})

describe('RuntimeProfiler', () => {
  test('clamps durationSec to 3..30s, captures valid V8 cpuprofile, and prevents concurrent captures', async () => {
    assert.equal(clampProfileDurationSec(undefined), 10)
    assert.equal(clampProfileDurationSec(1), 3)
    assert.equal(clampProfileDurationSec(99), 30)
    assert.equal(clampProfileDurationSec(12.4), 12)

    const profiler = new RuntimeProfiler()
    const spaces = profiler.getHeapSpaces()
    assert.ok(spaces.length > 0)
    assert.equal(typeof spaces[0]!.usedBytes, 'number')

    const p1 = profiler.captureCpuProfile(3, { durationMsOverride: 30 })
    assert.equal(profiler.isCpuProfiling(), true)
    await assert.rejects(() => profiler.captureCpuProfile(3, { durationMsOverride: 30 }), ProfilerBusyError)

    const profile = await p1
    assert.equal(profiler.isCpuProfiling(), false)
    assert.ok(Array.isArray(profile.nodes))
    assert.equal(typeof profile.startTime, 'number')
    assert.equal(typeof profile.endTime, 'number')
  })
})

describe('ObservabilityService & HTTP routes', () => {
  type RegisteredRoute = {
    method: Method
    pattern: string
    handler: RouteHandler
    options?: RouteOptions
  }

  function createMockHttp() {
    const routes: RegisteredRoute[] = []
    const http = {
      route(method: Method, pattern: string, handler: RouteHandler, options?: RouteOptions) {
        routes.push({ method, pattern, handler, options })
      },
    }
    async function invoke(
      method: Method,
      rawPath: string,
      opts?: {
        headers?: Record<string, string>
        body?: unknown
        accountId?: string
      },
    ) {
      const url = new URL(rawPath, 'http://localhost')
      const matched = routes.find((r) => {
        if (r.method !== method) return false
        const rx = new RegExp('^' + r.pattern.replace(/:([A-Za-z0-9_]+)/g, '([^/]+)') + '$')
        return rx.test(url.pathname)
      })
      assert.ok(matched, `No route matched ${method} ${rawPath}`)
      const keys: string[] = []
      const rx = new RegExp(
        '^' +
          matched.pattern.replace(/:([A-Za-z0-9_]+)/g, (_, k) => {
            keys.push(k)
            return '([^/]+)'
          }) +
          '$',
      )
      const m = url.pathname.match(rx)
      const params: Record<string, string> = {}
      keys.forEach((k, i) => {
        params[k] = decodeURIComponent(m?.[i + 1] ?? '')
      })

      let statusCode = 200
      const resHeaders: Record<string, string> = {}
      let jsonBody: unknown = undefined
      let rawText = ''

      const res = {
        setHeader(name: string, value: string) {
          resHeaders[name.toLowerCase()] = value
        },
        writeHead(status: number, headers?: Record<string, string>) {
          statusCode = status
          if (headers) {
            for (const [k, v] of Object.entries(headers)) resHeaders[k.toLowerCase()] = v
          }
        },
        end(chunk?: Buffer | string) {
          if (chunk !== undefined) {
            rawText = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
          }
        },
      } as unknown as ServerResponse

      const req = {
        headers: Object.fromEntries(
          Object.entries(opts?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
        ),
      } as unknown as IncomingMessage

      const routeCtx: RouteContext = {
        req,
        res,
        params,
        query: url.searchParams,
        json: async <T = unknown>() => (opts?.body ?? null) as T,
        bytes: async () => Buffer.from(JSON.stringify(opts?.body ?? null)),
        send(status: number, payload: unknown) {
          statusCode = status
          jsonBody = payload
        },
      }

      const exec = () => matched.handler(routeCtx)
      if (opts?.accountId) {
        await runWithAccount(opts.accountId, exec)
      } else {
        await exec()
      }
      return { status: statusCode, headers: resHeaders, json: jsonBody, text: rawText }
    }
    return { http, routes, invoke }
  }

  test('starts cleanly in headless mode (without http), produces exact DiagnosticsSnapshot contract, and cleans up on dispose', async () => {
    process.env.BIU_PROFILE = 'cloud-worker'
    const ctx = new Context()
    await ctx.plugin({ name: 'observability', inject: [], apply })

    const obs = getObservabilityPort(ctx) as ObservabilityService | undefined
    assert.ok(obs)
    assert.ok(getSqliteObserver() !== null)

    const unsubGauge = obs.registerGauge('ws', () => ({ connections: 7, maxBufferedBytes: 4096 }))
    const unsubAgents = obs.registerGauge('agents', () => ({ activeAgents: 2, activeSubagents: 1, queuedInbox: 3 }))
    const unsubCache = obs.registerCacheStat('test-cache', () => ({ size: 10, maxSize: 100 }))

    await obs.runWithTrace({ method: 'POST', pattern: '/api/chat', workspaceId: 'ws-1', traceId: 't-slow' }, async () => {
      obs.recordAuthMs(5)
      obs.recordCompressMs(3)
      obs.recordHttpFinish({ method: 'POST', pattern: '/api/chat', status: 200, totalMs: 420, workspaceId: 'ws-1' })
    })
    obs.recordWsEvent('broadcast', 5, 'ws-1')
    obs.recordWsSweep(1.5)
    obs.recordLlmMetric({ ttftMs: 250, totalMs: 1200 })
    obs.recordSubprocessQueueWait(12)
    obs.recordWebEvent('timeout')
    obs.recordMcpCall({ error: false })
    obs.recordMcpCall({ error: true })
    obs.runtimeCollector.sampleTimeseries()
    obs.runtimeCollector.recordStallIfNeeded(180)

    const snap: DiagnosticsSnapshot = obs.getDiagnostics('15m')
    assert.equal(snap.window, '15m')
    assert.ok(['healthy', 'degraded', 'critical'].includes(snap.health))
    assert.equal(snap.runtime.profile, 'cloud-worker')
    assert.equal(snap.runtime.pid, process.pid)
    assert.equal(snap.timeseries.length, 1)
    assert.equal(snap.http.totalRequests, 1)
    assert.equal(snap.http.routes[0]!.pattern, '/api/chat')
    assert.equal(snap.ws.connections, 7)
    assert.equal(snap.ws.broadcastFrames, 5)
    assert.equal(snap.ws.maxBufferedBytes, 4096)
    assert.equal(snap.ws.lastSweepMs, 1.5)
    assert.equal(snap.agentAndRuntime.activeAgents, 2)
    assert.equal(snap.agentAndRuntime.activeSubagents, 1)
    assert.equal(snap.agentAndRuntime.queuedInbox, 3)
    assert.equal(snap.agentAndRuntime.llm.requests, 1)
    assert.equal(snap.agentAndRuntime.llm.ttftP50Ms, 250)
    assert.equal(snap.agentAndRuntime.subprocess.queueWaitP95Ms, 12)
    assert.equal(snap.agentAndRuntime.webCurl.timeouts, 1)
    assert.equal(snap.agentAndRuntime.mcp.calls, 2)
    assert.equal(snap.agentAndRuntime.mcp.errors, 1)
    assert.equal(snap.slowTraces.length, 1)
    assert.equal(snap.slowTraces[0]!.traceId, 't-slow')
    assert.equal(snap.stallSnapshots.length, 1)
    assert.equal(snap.stallSnapshots[0]!.lagMs, 180)
    assert.equal(snap.hotWorkspaces[0]!.workspaceId, 'ws-1')
    assert.ok(snap.caches.some((c) => c.name === 'test-cache' && c.utilization === 0.1))
    assert.equal(snap.profiler.cpuProfiling, false)
    assert.ok(snap.profiler.heapSpaces.length > 0)

    const prom = obs.renderPrometheusMetrics()
    assert.ok(prom.includes('biu_http_requests_total'))
    assert.ok(prom.includes('biu_ws_connections 7'))
    assert.ok(prom.includes('biu_cache_entries{cache="test-cache"} 10'))

    // Deduplicate event-loop monitor stalls within a single 5s monitor window
    const collectorAny = obs.runtimeCollector as unknown as {
      elMonitor: { count: number; max: number; percentile: (p: number) => number; reset: () => void } | null
      checkEventLoopStall: () => void
    }
    const origMonitor = collectorAny.elMonitor
    let resetCalls = 0
    collectorAny.elMonitor = {
      count: 10,
      max: 250_000_000, // 250ms in ns
      percentile: () => 20_000_000,
      reset: () => {
        resetCalls += 1
      },
    }
    const beforeCount = obs.runtimeCollector.getStallSnapshots().length
    collectorAny.checkEventLoopStall()
    collectorAny.checkEventLoopStall()
    obs.runtimeCollector.sampleTimeseries()
    assert.equal(obs.runtimeCollector.getStallSnapshots().length, beforeCount + 1)
    assert.equal(resetCalls, 1)
    // Next window after reset can capture again
    collectorAny.checkEventLoopStall()
    assert.equal(obs.runtimeCollector.getStallSnapshots().length, beforeCount + 2)
    collectorAny.elMonitor = origMonitor

    unsubGauge()
    unsubAgents()
    unsubCache()

    await ctx.fiber.dispose()
    assert.equal(getSqliteObserver(), null)
  })

  test('enforces strict auth on /metrics and /api/ops/* in cloud RBAC mode and allows desktop offline mode', async () => {
    const ctx = new Context()
    ctx.provide('account', {
      store: {
        accountByToken: (token: string) =>
          token === 'tok-admin' ? { id: 'acc-admin' } : token === 'tok-user' ? { id: 'acc-user' } : null,
        isSuperAdmin: (accountId: string) => accountId === 'acc-admin',
      },
    } as never)
    const obs = new ObservabilityService(ctx)
    const mock = createMockHttp()
    registerObservabilityRoutes(ctx, mock.http, obs)

    try {
      // Cloud RBAC mode
      process.env.BIU_PROFILE = 'cloud-api'
      process.env.BIU_METRICS_TOKEN = 'secret-prom-token'

      // /metrics: anonymous denied
      let res = await mock.invoke('GET', '/metrics')
      assert.equal(res.status, 401)

      // /metrics & /api/ops/diagnostics: malformed percent-encoded cookie returns 401 instead of 500 URIError
      res = await mock.invoke('GET', '/metrics', { headers: { cookie: 'biu_account=%E0%A4%A' } })
      assert.equal(res.status, 401)
      res = await mock.invoke('GET', '/api/ops/diagnostics', { headers: { cookie: 'biu_account=%E0%A4%A' } })
      assert.equal(res.status, 401)

      // /metrics: wrong bearer denied
      res = await mock.invoke('GET', '/metrics', { headers: { authorization: 'Bearer wrong' } })
      assert.equal(res.status, 401)

      // /metrics: regular cloud user denied (403)
      res = await mock.invoke('GET', '/metrics', { accountId: 'acc-user' })
      assert.equal(res.status, 403)

      // /metrics: valid BIU_METRICS_TOKEN allowed with Prometheus Content-Type
      res = await mock.invoke('GET', '/metrics', { headers: { authorization: 'Bearer secret-prom-token' } })
      assert.equal(res.status, 200)
      assert.equal(res.headers['content-type'], 'text/plain; version=0.0.4; charset=utf-8')
      assert.ok(res.text.includes('# TYPE biu_http_requests_total counter'))

      // /metrics without BIU_METRICS_TOKEN: anonymous 401, regular user 403, superAdmin 200
      delete process.env.BIU_METRICS_TOKEN
      res = await mock.invoke('GET', '/metrics')
      assert.equal(res.status, 401)
      res = await mock.invoke('GET', '/metrics', { accountId: 'acc-user' })
      assert.equal(res.status, 403)
      res = await mock.invoke('GET', '/metrics', { accountId: 'acc-admin' })
      assert.equal(res.status, 200)

      // /api/ops/diagnostics: anonymous 401, regular user 403, superAdmin 200
      res = await mock.invoke('GET', '/api/ops/diagnostics?window=5m')
      assert.equal(res.status, 401)
      res = await mock.invoke('GET', '/api/ops/diagnostics?window=5m', { accountId: 'acc-user' })
      assert.equal(res.status, 403)
      res = await mock.invoke('GET', '/api/ops/diagnostics?window=5m', { accountId: 'acc-admin' })
      assert.equal(res.status, 200)
      assert.equal((res.json as DiagnosticsSnapshot).window, '5m')

      // /api/ops/diagnostics/export: returns attachment header + safe envSummary
      res = await mock.invoke('GET', '/api/ops/diagnostics/export', { accountId: 'acc-admin' })
      assert.equal(res.status, 200)
      assert.ok(res.headers['content-disposition']?.startsWith('attachment; filename="biu-diagnostics-'))
      const exported = res.json as DiagnosticsSnapshot & {
        exportedAt: string
        envSummary: Record<string, string | number | boolean>
      }
      assert.equal(typeof exported.exportedAt, 'string')
      assert.equal(exported.envSummary.profile, 'cloud-api')

      // /api/ops/traces/:traceId: 404 when missing, 200 when present
      res = await mock.invoke('GET', '/api/ops/traces/non-existent', { accountId: 'acc-admin' })
      assert.equal(res.status, 404)

      await obs.runWithTrace({ method: 'GET', pattern: '/api/err', traceId: 'err-500' }, async () => {
        obs.recordHttpFinish({ method: 'GET', pattern: '/api/err', status: 500, totalMs: 12 })
      })
      res = await mock.invoke('GET', '/api/ops/traces/err-500', { accountId: 'acc-admin' })
      assert.equal(res.status, 200)
      assert.equal((res.json as { trace: { traceId: string } }).trace.traceId, 'err-500')

      // /api/ops/profile/cpu: returns 409 if already profiling, and 200 attachment otherwise
      const busyRun = obs.profiler.captureCpuProfile(3, { durationMsOverride: 80 })
      res = await mock.invoke('POST', '/api/ops/profile/cpu', { accountId: 'acc-admin', body: { durationSec: 3 } })
      assert.equal(res.status, 409)
      await busyRun

      // /api/ops/reset: clears traces and counters
      res = await mock.invoke('POST', '/api/ops/reset', { accountId: 'acc-admin' })
      assert.equal(res.status, 200)
      assert.equal((res.json as { ok: boolean }).ok, true)
      res = await mock.invoke('GET', '/api/ops/traces/err-500', { accountId: 'acc-admin' })
      assert.equal(res.status, 404)

      // Desktop offline mode allows local access without RBAC
      process.env.BIU_PROFILE = 'desktop'
      res = await mock.invoke('GET', '/metrics')
      assert.equal(res.status, 200)
      res = await mock.invoke('GET', '/api/ops/diagnostics')
      assert.equal(res.status, 200)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
