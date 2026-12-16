import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { register as globalPromRegister } from 'prom-client'
import { afterEach, describe, test } from 'vitest'
import type { Method, RouteContext, RouteHandler, RouteOptions } from '@biu/types/http'
import { closeAllSharedBiuConnections, openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { runWithAccount } from '@biu/host-runtime/data-paths'
import { getObservabilityPort, type DiagnosticsSnapshot, type SqlMetricEvent } from '@biu/host-runtime/ports'
import { getSqliteObserver, setSqliteObserver } from '@biu/host-drivers-local/sqlite-raw'
import { registerPgPoolStatsProvider } from '@biu/host-storage/sql-observer'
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
  registerPgPoolStatsProvider(null)
  closeAllSharedBiuConnections()
  for (const key of [
    'BIU_ONLINE',
    'BIU_PROFILE',
    'BIU_METRICS_TOKEN',
    'BIU_WORKER_METRICS_PORT',
    'BIU_WORKER_METRICS_HOST',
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
  test('uses native prom-client Counter, Gauge, Histogram and renders Prometheus v0.0.4 asynchronously', async () => {
    const reg = new MetricsRegistry()
    const c = reg.counter('test_requests_total', 'Total test requests', ['route', 'note'])
    c.inc({ route: '/a', note: 'hello "world"\nline2' }, 2)
    c.inc({ route: '/b', note: '' }, 1)

    const g = reg.gauge('test_active', 'Active items')
    g.set(42)

    const h = reg.histogram('test_latency_ms', 'Latency ms', [10, 50, 100], ['op'])
    for (const v of [5, 15, 25, 60, 120]) h.observe({ op: 'read' }, v)

    const text = await reg.renderPrometheus()
    assert.ok(text.includes('# HELP test_requests_total Total test requests'))
    assert.ok(text.includes('# TYPE test_requests_total counter'))
    assert.ok(text.includes('note="hello \\"world\\"\\nline2"'))
    assert.ok(text.includes('test_active 42'))
    assert.ok(text.includes('# TYPE test_latency_ms histogram'))
    assert.ok(text.includes('test_latency_ms_bucket{le="10",op="read"} 1'))
    assert.ok(text.includes('test_latency_ms_bucket{le="50",op="read"} 3'))
    assert.ok(text.includes('test_latency_ms_bucket{le="100",op="read"} 4'))
    assert.ok(text.includes('test_latency_ms_bucket{le="+Inf",op="read"} 5'))
    assert.ok(text.includes('test_latency_ms_count{op="read"} 5'))
    assert.ok(text.endsWith('\n'))
  })

  test('isolates each MetricsRegistry from the global prom-client registry and supports dynamic collectors', async () => {
    const regA = new MetricsRegistry()
    const regB = new MetricsRegistry()

    const cA = regA.counter('isolated_counter_total', 'Counter in registry A', ['env'])
    const cB = regB.counter('isolated_counter_total', 'Counter in registry B', ['env'])
    cA.inc({ env: 'a' }, 3)
    cB.inc({ env: 'b' }, 9)

    // Neither registry pollutes prom-client's global default registry
    assert.equal(globalPromRegister.getMetricsAsArray().length, 0)
    assert.notEqual(regA.getPromRegistry(), regB.getPromRegistry())

    const outA = await regA.renderPrometheus()
    assert.ok(outA.includes('isolated_counter_total{env="a"} 3'))
    assert.ok(!outA.includes('env="b"'))

    const outB = await regB.renderPrometheus()
    assert.ok(outB.includes('isolated_counter_total{env="b"} 9'))
    assert.ok(!outB.includes('env="a"'))

    // Unregistering dynamic collectors cleans up stale prom-client gauges
    let active = true
    const unsub = regB.registerCollector('ephemeral', () =>
      active ? [{ name: 'ephemeral_gauge', help: 'Ephemeral gauge', value: 7 }] : [],
    )
    assert.ok((await regB.renderPrometheus()).includes('ephemeral_gauge 7'))
    active = false
    assert.ok(!(await regB.renderPrometheus()).includes('ephemeral_gauge'))
    unsub()

    // Labeled dynamic gauges update in-place when label set is stable and drop stale series when label set shrinks
    let labels = [
      { cache: 'a', val: 1 },
      { cache: 'b', val: 2 },
    ]
    const unsubLabeled = regB.registerCollector('labeled', () =>
      labels.map((item) => ({ name: 'labeled_dynamic_gauge', help: 'Labeled gauge', value: item.val, labels: { cache: item.cache } })),
    )
    let labeledOut = await regB.renderPrometheus()
    assert.ok(labeledOut.includes('labeled_dynamic_gauge{cache="a"} 1'))
    assert.ok(labeledOut.includes('labeled_dynamic_gauge{cache="b"} 2'))

    labels = [
      { cache: 'a', val: 10 },
      { cache: 'b', val: 20 },
    ]
    labeledOut = await regB.renderPrometheus()
    assert.ok(labeledOut.includes('labeled_dynamic_gauge{cache="a"} 10'))
    assert.ok(labeledOut.includes('labeled_dynamic_gauge{cache="b"} 20'))

    labels = [{ cache: 'a', val: 11 }]
    labeledOut = await regB.renderPrometheus()
    assert.ok(labeledOut.includes('labeled_dynamic_gauge{cache="a"} 11'))
    assert.ok(!labeledOut.includes('cache="b"'))
    unsubLabeled()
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

  test('tracks topHotSql for high-frequency fast (<slowSqlMs) queries without polluting topSlowSql', () => {
    const profiler = new SqlProfiler({ slowSqlMs: 15 })
    for (let i = 0; i < 25; i += 1) {
      profiler.record({ sql: `SELECT id FROM fast_poll WHERE id = ${i}`, op: 'get', durationMs: 0.2 }, 'GET /api/poll')
    }
    profiler.record({ sql: 'SELECT * FROM heavy_table', op: 'all', durationMs: 30 }, 'GET /api/heavy')

    const snap = profiler.getSnapshot()
    assert.equal(snap.totalQueries, 26)
    assert.equal(snap.slowQueryCount, 1)
    assert.equal(snap.topSlowSql.length, 1)
    assert.equal(snap.topSlowSql[0]!.fingerprint, 'SELECT * FROM heavy_table')

    assert.ok(Array.isArray(snap.topHotSql))
    assert.equal(snap.topHotSql!.length, 2)
    assert.equal(snap.topHotSql![0]!.fingerprint, 'SELECT id FROM fast_poll WHERE id = ?')
    assert.equal(snap.topHotSql![0]!.count, 25)
    assert.equal(snap.topHotSql![0]!.totalMs, 5)
    assert.equal(snap.topHotSql![0]!.avgMs, 0.2)
    assert.equal(snap.topHotSql![0]!.maxMs, 0.2)
    assert.equal(snap.topHotSql![0]!.lastRoute, 'GET /api/poll')
    assert.equal(profiler.getHotSqlMapStats().size, 2)

    profiler.reset()
    assert.equal(profiler.getSnapshot().topHotSql!.length, 0)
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
        socket: { remoteAddress: '127.0.0.1' },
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
    assert.ok(snap.caches.some((c) => c.name === 'obs:hot-sql'))
    assert.equal(snap.profiler.cpuProfiling, false)
    assert.ok(snap.profiler.heapSpaces.length > 0)

    const prom = await obs.renderPrometheusMetrics()
    assert.ok(prom.includes('biu_http_requests_total'))
    assert.ok(prom.includes('biu_ws_connections 7'))
    assert.ok(prom.includes('biu_cache_entries{cache="test-cache"} 10'))
    assert.ok(prom.includes('nodejs_heap_size_used_bytes'))

    // Event-loop stall threshold filter
    assert.equal(obs.runtimeCollector.recordStallIfNeeded(10), null)
    assert.ok(obs.runtimeCollector.recordStallIfNeeded(250))
    assert.equal(obs.runtimeCollector.getStallSnapshots().length, 2)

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
        accountByTokenAsync: async (token: string) =>
          token === 'tok-admin' ? { id: 'acc-admin' } : token === 'tok-user' ? { id: 'acc-user' } : null,
        isSuperAdminAsync: async (accountId: string) => accountId === 'acc-admin',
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

      // Desktop offline mode allows local access without RBAC, but rejects proxied non-loopback requests
      process.env.BIU_PROFILE = 'desktop'
      res = await mock.invoke('GET', '/metrics')
      assert.equal(res.status, 200)
      res = await mock.invoke('GET', '/metrics', { headers: { 'x-forwarded-for': '203.0.113.42' } })
      assert.equal(res.status, 401)
      res = await mock.invoke('GET', '/api/ops/diagnostics')
      assert.equal(res.status, 200)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('records recentLogs & clientErrors ring buffers, exposes Prometheus counters, and handles POST /api/ops/client-errors', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    const mock = createMockHttp()
    registerObservabilityRoutes(ctx, mock.http, obs)

    try {
      // Server log ring buffer (bounded to 200) + Prometheus counter
      for (let i = 0; i < 205; i += 1) {
        obs.recordLogEvent({
          ts: 1_700_000_000_000 + i,
          level: i % 2 === 0 ? 'warn' : 'error',
          scope: 'http',
          message: `log-entry-${i}`,
          traceId: `tr-${i}`,
          workspaceId: 'ws-log',
        })
      }

      // RBAC auth check on POST /api/ops/client-errors
      process.env.BIU_PROFILE = 'cloud-api'
      const unauth = await mock.invoke('POST', '/api/ops/client-errors', {
        body: { source: 'window.onerror', message: 'boom' },
      })
      assert.equal(unauth.status, 401)

      // Authenticated batch ingestion with oversized message/stack truncation
      const hugeMessage = 'M'.repeat(1500)
      const hugeStack = 'S'.repeat(5000)
      const batchRes = await mock.invoke('POST', '/api/ops/client-errors', {
        accountId: 'user-1',
        body: {
          errors: [
            {
              ts: 1_700_000_100_000,
              level: 'error',
              source: 'render-boundary:page',
              message: hugeMessage,
              stack: hugeStack,
              route: '/pages/abc?secret=1',
              traceId: 'tr-client-1',
            },
            {
              source: 'window.unhandledrejection',
              level: 'warn',
              message: 'minor warning',
            },
            { source: 'empty', message: '   ' },
          ],
        },
      })
      assert.equal(batchRes.status, 200)
      assert.deepEqual(batchRes.json, { ok: true, accepted: 2 })

      // Desktop mode open + single error object payload
      process.env.BIU_PROFILE = 'desktop'
      const singleRes = await mock.invoke('POST', '/api/ops/client-errors', {
        body: { source: 'event-log', message: 'single failure' },
      })
      assert.equal(singleRes.status, 200)
      assert.deepEqual(singleRes.json, { ok: true, accepted: 1 })

      const diag = obs.getDiagnostics('15m')
      assert.equal(diag.recentLogs?.length, 200)
      assert.equal(diag.recentLogs?.[0]?.message, 'log-entry-204')
      assert.equal(diag.recentLogs?.[0]?.traceId, 'tr-204')
      assert.equal(diag.recentLogs?.[0]?.workspaceId, 'ws-log')
      assert.equal(diag.recentLogs?.[199]?.message, 'log-entry-5')

      assert.equal(diag.clientErrors?.length, 3)
      assert.equal(diag.clientErrors?.[0]?.source, 'event-log')
      assert.equal(diag.clientErrors?.[2]?.source, 'render-boundary:page')
      assert.equal(diag.clientErrors?.[2]?.message.length, 1000)
      assert.equal(diag.clientErrors?.[2]?.stack?.length, 4000)
      assert.equal(diag.clientErrors?.[2]?.route, '/pages/abc')
      assert.equal(diag.clientErrors?.[2]?.traceId, 'tr-client-1')

      const prom = await obs.renderPrometheusMetrics()
      assert.match(prom, /biu_server_error_logs_total\{level="warn",scope="http"\} 103/)
      assert.match(prom, /biu_server_error_logs_total\{level="error",scope="http"\} 102/)
      assert.match(prom, /biu_client_errors_total\{source="render-boundary:page"\} 1/)
      assert.match(prom, /biu_client_errors_total\{source="event-log"\} 1/)

      // Reset clears both ring buffers
      obs.reset()
      const afterReset = obs.getDiagnostics('15m')
      assert.equal(afterReset.recentLogs?.length, 0)
      assert.equal(afterReset.clientErrors?.length, 0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('BIU_WORKER_METRICS_PORT serves /healthz and /metrics in headless worker mode and disposes cleanly', async () => {
    const net = await import('node:net')
    const freePort = await new Promise<number>((resolve, reject) => {
      const probe = net.createServer()
      probe.once('error', reject)
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address()
        const p = addr && typeof addr !== 'string' ? addr.port : 0
        probe.close(() => resolve(p))
      })
    })

    process.env.BIU_PROFILE = 'cloud-worker'
    process.env.BIU_WORKER_METRICS_PORT = String(freePort)
    process.env.BIU_METRICS_TOKEN = 'worker-secret'

    const ctx = new Context()
    await ctx.plugin({ name: 'observability', inject: [], apply })
    // Give the listener a brief tick to bind
    await new Promise((r) => setTimeout(r, 30))

    try {
      const health = await fetch(`http://127.0.0.1:${freePort}/healthz`)
      assert.equal(health.status, 200)
      assert.deepEqual(await health.json(), { ok: true, profile: 'cloud-worker' })

      // Without token -> 401
      const unauth = await fetch(`http://127.0.0.1:${freePort}/metrics`)
      assert.equal(unauth.status, 401)

      // Even if BIU_METRICS_TOKEN is unset in cloud-worker (rbac), loopback without token must still be rejected (401)
      delete process.env.BIU_METRICS_TOKEN
      const unauthNoToken = await fetch(`http://127.0.0.1:${freePort}/metrics`)
      assert.equal(unauthNoToken.status, 401)
      process.env.BIU_METRICS_TOKEN = 'worker-secret'

      // With valid token -> 200 Prometheus text
      const ok = await fetch(`http://127.0.0.1:${freePort}/metrics`, {
        headers: { authorization: 'Bearer worker-secret' },
      })
      assert.equal(ok.status, 200)
      assert.match(ok.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/)
      const text = await ok.text()
      assert.ok(text.includes('biu_http_requests_total'))

      const notFound = await fetch(`http://127.0.0.1:${freePort}/other`)
      assert.equal(notFound.status, 404)
    } finally {
      await ctx.fiber.dispose()
    }

    // Verify port is released after dispose
    await assert.rejects(() => fetch(`http://127.0.0.1:${freePort}/healthz`))
  })

  test('RuntimeCollector removes event-loop resolution bias while capturing real stalls, GC pauses, and libuv queue latency', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    const collector = obs.runtimeCollector

    try {
      collector.start()

      // 1. Wait idle briefly and verify P50 is NOT inflated by timer resolution (~20ms)
      await new Promise((r) => setTimeout(r, 90))
      const idleSnap = collector.getRuntimeSnapshot()
      assert.ok(
        idleSnap.eventLoop.p50Ms < 15,
        `Expected idle event loop p50Ms < 15ms (no 20ms resolution inflation), got ${idleSnap.eventLoop.p50Ms}ms`,
      )

      // 2. Introduce a genuine ~110ms synchronous event-loop block and verify maxMs reports it accurately
      collector.reset()
      await new Promise((r) => setTimeout(r, 25))
      const blockUntil = performance.now() + 110
      while (performance.now() < blockUntil) {
        // intentional busy-wait to simulate sync stall
      }
      await new Promise((r) => setTimeout(r, 35))
      const stalledSnap = collector.getRuntimeSnapshot()
      assert.ok(
        stalledSnap.eventLoop.maxMs >= 80,
        `Expected event loop maxMs >= 80ms after 110ms sync block, got ${stalledSnap.eventLoop.maxMs}ms`,
      )

      // 3. Allocate short-lived objects to trigger real V8 GC and verify PerformanceObserver records it
      const junk: Array<{ n: number; s: string }> = []
      for (let i = 0; i < 150_000; i += 1) {
        junk.push({ n: i, s: 'gc-probe-payload-0123456789' })
      }
      junk.length = 0
      await new Promise((r) => setTimeout(r, 30))
      const gcSnap = collector.getRuntimeSnapshot()
      assert.ok(gcSnap.gc.count > 0, `Expected real GC count > 0, got ${gcSnap.gc.count}`)
      assert.ok(gcSnap.gc.totalPauseMs >= 0)
      assert.ok(gcSnap.gc.maxPauseMs >= 0)
      assert.ok(Object.keys(gcSnap.gc.byKind).length > 0)

      // 4. Measure real libuv queue latency and verify timeseries + runtime snapshot wire it
      const probeMs = await collector.probeLibuvQueue()
      assert.ok(probeMs !== null && Number.isFinite(probeMs) && probeMs >= 0)
      const pt = collector.sampleTimeseries()
      const uvSnap = collector.getRuntimeSnapshot()
      assert.equal(uvSnap.libuvQueueMs.latest, probeMs)
      assert.ok(uvSnap.libuvQueueMs.max >= probeMs)
      assert.equal(pt.libuvMs, probeMs)

      // 5. Reset clears GC & libuv metrics cleanly
      collector.reset()
      const resetSnap = collector.getRuntimeSnapshot()
      assert.equal(resetSnap.gc.count, 0)
      assert.deepEqual(resetSnap.gc.byKind, {})
      assert.deepEqual(resetSnap.libuvQueueMs, { latest: 0, p95: 0, max: 0 })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('exposes live pgPool Prometheus gauge and reflects PG pool counts in runtime dbFiles snapshot while keeping SQLite fallback unchanged', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    const dir = mkdtempSync(join(tmpdir(), 'biu-obs-pgpool-'))
    const dbFile = join(dir, 'biu.sqlite')

    try {
      // 1. Unregistered PG pool -> pgPool gauge emits nothing; SQLite pool stats remain unchanged
      registerPgPoolStatsProvider(null)
      const db = openAndMigrateBiu(dbFile)
      try {
        const sqliteDbFiles = obs.runtimeCollector.getDbFilesSnapshot()
        const sqliteRuntime = obs.runtimeCollector.getRuntimeSnapshot()
        assert.ok(sqliteDbFiles.poolConnections >= 1)
        assert.ok(sqliteDbFiles.poolRefs >= 1)
        assert.equal(sqliteRuntime.dbFiles.poolConnections, sqliteDbFiles.poolConnections)
        assert.equal(sqliteRuntime.dbFiles.poolRefs, sqliteDbFiles.poolRefs)

        const promWithoutPg = await obs.renderPrometheusMetrics()
        assert.ok(!promWithoutPg.includes('biu_pgPool_'))

        // 2. Registered live PG pool -> pgPool gauge & runtime dbFiles reflect PG pool metrics
        let stats = { totalCount: 8, idleCount: 5, waitingCount: 2, max: 20 }
        registerPgPoolStatsProvider(() => stats)

        const pgDbFiles = obs.runtimeCollector.getDbFilesSnapshot()
        const pgRuntime = obs.runtimeCollector.getRuntimeSnapshot()
        assert.equal(pgDbFiles.poolConnections, 8)
        assert.equal(pgDbFiles.poolRefs, 3)
        assert.equal(pgRuntime.dbFiles.poolConnections, 8)
        assert.equal(pgRuntime.dbFiles.poolRefs, 3)

        const promWithPg = await obs.renderPrometheusMetrics()
        assert.match(promWithPg, /biu_pgPool_totalCount 8/)
        assert.match(promWithPg, /biu_pgPool_idleCount 5/)
        assert.match(promWithPg, /biu_pgPool_activeCount 3/)
        assert.match(promWithPg, /biu_pgPool_waitingCount 2/)
        assert.match(promWithPg, /biu_pgPool_max 20/)
        assert.match(promWithPg, /biu_sqlite_pool_connections 8/)
        assert.match(promWithPg, /biu_sqlite_pool_refs 3/)

        // 3. Edge case: idleCount > totalCount clamps activeCount and poolRefs to 0
        stats = { totalCount: 2, idleCount: 5, waitingCount: 0, max: 20 }
        assert.equal(obs.runtimeCollector.getDbFilesSnapshot().poolRefs, 0)
        const promClamped = await obs.renderPrometheusMetrics()
        assert.match(promClamped, /biu_pgPool_activeCount 0/)

        // 4. Unregistering cleans up pgPool gauge and restores SQLite fallback
        registerPgPoolStatsProvider(null)
        const promAfterClose = await obs.renderPrometheusMetrics()
        assert.ok(!promAfterClose.includes('biu_pgPool_'))
        assert.equal(obs.runtimeCollector.getDbFilesSnapshot().poolConnections, sqliteDbFiles.poolConnections)
      } finally {
        db.close()
      }
    } finally {
      registerPgPoolStatsProvider(null)
      closeAllSharedBiuConnections()
      rmSync(dir, { recursive: true, force: true })
      await ctx.fiber.dispose()
    }
  })
})
