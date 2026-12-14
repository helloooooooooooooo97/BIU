import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { afterEach, describe, test } from 'vitest'
import {
  ObservabilityService,
  OutboundTracker,
  SqlProfiler,
  apply as applyObservability,
  computeDiagnosticsInsights,
  currentObsContext,
  getActiveObsContexts,
  installFetchInstrumentation,
  runWithObsContext,
  sanitizeOutboundTarget,
  shouldAutoInstallFetchInstrumentation,
  traceOutboundFetch,
} from './index.ts'
import { clearFingerprintCache, getFingerprintCacheStats, normalizeSqlFingerprint } from './sql-profiler.ts'
import { TraceStore } from './trace-store.ts'

describe('Async obs context, recent SQL window, and stall enrichment', () => {
  test('runWithObsContext propagates sync/async context, cleans up on error, and attributes background SQL', async () => {
    assert.equal(currentObsContext(), null)
    assert.deepEqual(getActiveObsContexts(), [])

    const profiler = new SqlProfiler({ slowSqlMs: 10 })

    // Sync context + SQL attribution
    const syncVal = runWithObsContext('cloud-sync', () => {
      assert.equal(currentObsContext(), 'cloud-sync')
      assert.deepEqual(getActiveObsContexts(), ['cloud-sync'])
      profiler.record({ sql: 'SELECT value FROM collab_state WHERE key = 1', op: 'get', durationMs: 25 })
      return 42
    })
    assert.equal(syncVal, 42)
    assert.equal(currentObsContext(), null)
    assert.deepEqual(getActiveObsContexts(), [])

    // Async context + concurrency counting + cleanup on rejection
    const p1 = runWithObsContext('bg-index', async () => {
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(currentObsContext(), 'bg-index')
      profiler.record({ sql: 'SELECT id FROM pages WHERE id = 99', op: 'all', durationMs: 2 })
      return 'ok'
    })
    const p2 = runWithObsContext('bg-index', async () => {
      await new Promise((r) => setTimeout(r, 5))
      throw new Error('boom')
    })

    assert.deepEqual(getActiveObsContexts(), ['bg-index (x2)'])
    const p2Result = assert.rejects(() => p2, /boom/)
    assert.equal(await p1, 'ok')
    await p2Result
    assert.equal(currentObsContext(), null)
    assert.deepEqual(getActiveObsContexts(), [])

    const snap = profiler.getSnapshot()
    assert.equal(snap.topSlowSql[0]?.lastRoute, 'task:cloud-sync')
    assert.ok(snap.topHotSql?.some((h) => h.lastRoute === 'task:bg-index'))

    // Explicit HTTP route takes priority over obs context
    runWithObsContext('bg-index', () => {
      profiler.record({ sql: 'SELECT * FROM accounts WHERE id = 7', op: 'get', durationMs: 20 }, 'GET /api/account/me')
    })
    const updated = profiler.getSnapshot()
    assert.ok(updated.topSlowSql.some((s) => s.lastRoute === 'GET /api/account/me'))

    // Recent SQL rolling window aggregates fingerprints cleanly
    const recent = profiler.getRecentSqlSummary(5000)
    assert.equal(recent.count, 3)
    assert.ok(recent.topSql.length >= 2)
    assert.equal(recent.topSql[0]?.fingerprint, 'SELECT value FROM collab_state WHERE key = ?')
  })

  test('stallSnapshots capture activeTasks, recentSqlCount, and recentTopSql even with 0 in-flight HTTP', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    try {
      await obs.runWithObsContext('workspace-indexer', async () => {
        obs.sqlProfiler.record({ sql: 'SELECT value FROM collab_state WHERE key = 1', op: 'get', durationMs: 4 })
        obs.sqlProfiler.record({ sql: 'SELECT value FROM collab_state WHERE key = 2', op: 'get', durationMs: 6 })
        obs.sqlProfiler.record({ sql: 'SELECT id FROM pages WHERE id = 3', op: 'all', durationMs: 1.5 })
        const stall = obs.runtimeCollector.recordStallIfNeeded(1129.8)
        assert.ok(stall)
        assert.equal(stall.inFlightCount, 0)
        assert.equal(stall.activeSql, null)
        assert.deepEqual(stall.activeTasks, ['workspace-indexer'])
        assert.equal(stall.recentSqlCount, 3)
        assert.equal(stall.recentTopSql?.[0]?.fingerprint, 'SELECT value FROM collab_state WHERE key = ?')
        assert.equal(stall.recentTopSql?.[0]?.count, 2)
        assert.equal(stall.recentTopSql?.[0]?.totalMs, 10)
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('Outbound HTTP profiling & fetch instrumentation', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test('sanitizeOutboundTarget strips query strings, tokens, credentials, and high-cardinality IDs', () => {
    assert.equal(
      sanitizeOutboundTarget('https://user:secret@cloud.biu.app/api/account/workspaces?token=abc&sig=xyz#frag'),
      'https://cloud.biu.app/api/account/workspaces',
    )
    assert.equal(
      sanitizeOutboundTarget('https://cloud.biu.app/api/items/550e8400-e29b-41d4-a716-446655440000/12345'),
      'https://cloud.biu.app/api/items/:id/:id',
    )
    assert.equal(
      sanitizeOutboundTarget('not a valid url?secret=1'),
      'not a valid url',
    )
  })

  test('attaches outboundMs, outboundCount, and top 3 topOutbound calls to slowTraces and DiagnosticsSnapshot.outbound', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    try {
      await obs.runWithTrace({ method: 'GET', pattern: '/api/account/workspaces', traceId: 'tr-upstream' }, async () => {
        obs.recordOutboundFetch({
          method: 'get',
          url: 'https://cloud.biu.app/api/account/workspaces?token=supersecret',
          status: 200,
          durationMs: 1420.5,
        })
        obs.recordOutboundFetch({
          method: 'GET',
          url: 'https://cloud.biu.app/api/account/profile?access_token=xyz',
          status: 200,
          durationMs: 410.2,
        })
        obs.recordOutboundFetch({
          method: 'POST',
          url: 'https://cloud.biu.app/api/telemetry/ping',
          status: 504,
          durationMs: 120.0,
          error: 'TimeoutError: request timed out',
        })
        obs.recordOutboundFetch({
          method: 'GET',
          url: 'https://cloud.biu.app/api/health',
          status: 200,
          durationMs: 25.0,
        })
        obs.recordHttpFinish({
          method: 'GET',
          pattern: '/api/account/workspaces',
          status: 200,
          totalMs: 2010.0,
          workspaceId: 'ws-1',
        })
      })

      const snap = obs.getDiagnostics('15m')
      assert.ok(snap.outbound)
      assert.equal(snap.outbound.totalRequests, 4)
      assert.equal(snap.outbound.errors, 1)
      assert.equal(snap.outbound.timeouts, 1)
      assert.ok(snap.outbound.p95Ms >= 1420)
      assert.equal(snap.outbound.topTargets[0]?.target, 'https://cloud.biu.app/api/account/workspaces')
      assert.equal(snap.outbound.topTargets[0]?.target.includes('supersecret'), false)

      const trace = snap.slowTraces[0]!
      assert.equal(trace.traceId, 'tr-upstream')
      assert.equal(trace.outboundCount, 4)
      assert.equal(trace.outboundMs, 1975.7)
      assert.equal(trace.topOutbound?.length, 3)
      assert.equal(trace.topOutbound?.[0]?.target, 'https://cloud.biu.app/api/account/workspaces')
      assert.equal(trace.topOutbound?.[0]?.durationMs, 1420.5)
      assert.equal(trace.topOutbound?.[2]?.error, 'TimeoutError: request timed out')

      const prom = await obs.renderPrometheusMetrics()
      assert.ok(prom.includes('biu_outbound_requests_total'))
      assert.ok(prom.includes('biu_outbound_request_duration_ms'))

      // Diagnostics insights automatically pinpoint upstream HTTP latency
      assert.ok(snap.diagnosticsInsights?.some((i) => i.id === 'upstream-fetch-dominates-http' && i.severity === 'critical'))

      obs.reset()
      assert.equal(obs.getDiagnostics('15m').outbound?.totalRequests, 0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('installFetchInstrumentation wraps once, cleans up without clobbering test mocks, and traceOutboundFetch propagates errors', async () => {
    const tracker = new OutboundTracker()
    const mockFetch = async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('fail')) throw new Error('ETIMEDOUT')
      return new Response('ok', { status: 201 })
    }
    globalThis.fetch = mockFetch as typeof fetch

    const disposeA = installFetchInstrumentation((entry) => tracker.record(entry))
    const wrappedRef = globalThis.fetch
    const disposeB = installFetchInstrumentation(() => {})
    // Idempotent: second install reuses same single wrapper
    assert.equal(globalThis.fetch, wrappedRef)

    const res = await fetch('https://api.example.com/v1/sync?key=secret', { method: 'POST' })
    assert.equal(res.status, 201)
    await assert.rejects(() => fetch('https://api.example.com/v1/fail?token=123'), /ETIMEDOUT/)

    const snap = tracker.getSnapshot()
    assert.equal(snap.totalRequests, 2)
    assert.equal(snap.errors, 1)
    assert.equal(snap.timeouts, 1)
    assert.ok(snap.topTargets.some((t) => t.target === 'https://api.example.com/v1/sync' && t.method === 'POST'))

    // Disposing first keeps wrapper until last is disposed
    disposeA()
    assert.equal(globalThis.fetch, wrappedRef)
    disposeB()
    assert.equal(globalThis.fetch, mockFetch)

    // External test mock replacement is never clobbered on dispose
    const disposeC = installFetchInstrumentation((entry) => tracker.record(entry))
    const externalMock = (async () => new Response('mock')) as typeof fetch
    globalThis.fetch = externalMock
    disposeC()
    assert.equal(globalThis.fetch, externalMock)

    // Direct traceOutboundFetch helper
    const directRes = await traceOutboundFetch(
      (entry) => tracker.record(entry),
      new URL('https://api.example.com/v1/direct?foo=bar'),
      undefined,
      mockFetch as typeof fetch,
    )
    assert.equal(directRes.status, 201)
    assert.equal(tracker.getSnapshot().totalRequests, 3)
  })

  test('shouldAutoInstallFetchInstrumentation defaults off under test env, on in production, and honors BIU_OBS_FETCH & explicit override', () => {
    assert.equal(shouldAutoInstallFetchInstrumentation({}), true)
    assert.equal(shouldAutoInstallFetchInstrumentation({ NODE_ENV: 'production' }), true)
    assert.equal(shouldAutoInstallFetchInstrumentation({ VITEST: 'true' }), false)
    assert.equal(shouldAutoInstallFetchInstrumentation({ NODE_ENV: 'test' }), false)
    assert.equal(shouldAutoInstallFetchInstrumentation({ NODE_ENV: 'production', BIU_OBS_FETCH: '0' }), false)
    assert.equal(shouldAutoInstallFetchInstrumentation({ NODE_ENV: 'production', BIU_OBS_FETCH: 'false' }), false)
    assert.equal(shouldAutoInstallFetchInstrumentation({ NODE_ENV: 'production', BIU_OBS_FETCH: 'off' }), false)
    assert.equal(shouldAutoInstallFetchInstrumentation({ VITEST: 'true', BIU_OBS_FETCH: '1' }), true)
    assert.equal(shouldAutoInstallFetchInstrumentation({ NODE_ENV: 'test', BIU_OBS_FETCH: 'true' }), true)
    assert.equal(shouldAutoInstallFetchInstrumentation({ VITEST: 'true' }, true), true)
    assert.equal(shouldAutoInstallFetchInstrumentation({ NODE_ENV: 'production' }, false), false)
  })

  test('ObservabilityService auto-installs fetch instrumentation when explicitly enabled, records slowTraces + snapshot.outbound + aborted/timeout calls, and restores on dispose', async () => {
    const prevEnv = process.env.BIU_OBS_FETCH
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/slow-abort')) {
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            reject(init?.signal?.reason ?? new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
          }
          if (init?.signal?.aborted) {
            onAbort()
            return
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch
    globalThis.fetch = mockFetch

    // 1. Default under Vitest does NOT auto-wrap globalThis.fetch
    const defaultCtx = new Context()
    new ObservabilityService(defaultCtx)
    try {
      assert.equal(globalThis.fetch, mockFetch)
    } finally {
      await defaultCtx.fiber.dispose()
    }

    // 2. Explicit autoInstallFetch: true attaches wrapper, records into slowTraces & snapshot.outbound, and cleans up on dispose
    const optCtx = new Context()
    const obs = new ObservabilityService(optCtx, { autoInstallFetch: true })
    try {
      assert.notEqual(globalThis.fetch, mockFetch)

      await obs.runWithTrace(
        { method: 'GET', pattern: '/api/account/workspaces', workspaceId: 'ws-1', traceId: 'tr-auto-fetch' },
        async () => {
          const okRes = await fetch('https://cloud.biu.example/api/account/workspaces?token=secret123')
          assert.equal(okRes.status, 200)

          await assert.rejects(() =>
            fetch('https://cloud.biu.example/api/slow-abort?sig=abc', {
              method: 'POST',
              signal: AbortSignal.timeout(15),
            }),
          )

          obs.recordHttpFinish({
            method: 'GET',
            pattern: '/api/account/workspaces',
            status: 200,
            totalMs: 420,
            workspaceId: 'ws-1',
          })
        },
      )

      const snap = obs.getDiagnostics('15m')
      assert.ok(snap.outbound)
      assert.equal(snap.outbound.totalRequests, 2)
      assert.equal(snap.outbound.errors, 1)
      assert.equal(snap.outbound.timeouts, 1)
      assert.ok(
        snap.outbound.topTargets.some(
          (t) => t.method === 'GET' && t.target === 'https://cloud.biu.example/api/account/workspaces' && t.errors === 0,
        ),
      )
      const abortedTarget = snap.outbound.topTargets.find(
        (t) => t.method === 'POST' && t.target === 'https://cloud.biu.example/api/slow-abort',
      )
      assert.ok(abortedTarget)
      assert.equal(abortedTarget.errors, 1)
      assert.ok(abortedTarget.maxMs >= 0)

      const slowTrace = snap.slowTraces.find((t) => t.traceId === 'tr-auto-fetch')
      assert.ok(slowTrace)
      assert.equal(slowTrace.outboundCount, 2)
      assert.ok((slowTrace.outboundMs ?? 0) >= 0)
      assert.equal(slowTrace.topOutbound?.length, 2)
      const abortedCall = slowTrace.topOutbound?.find((c) => c.target === 'https://cloud.biu.example/api/slow-abort')
      assert.ok(abortedCall)
      assert.equal(abortedCall.status, 0)
      assert.ok(abortedCall.durationMs >= 0)
      assert.match(abortedCall.error ?? '', /timeout|abort/i)
    } finally {
      await optCtx.fiber.dispose()
    }
    assert.equal(globalThis.fetch, mockFetch, 'dispose must restore original globalThis.fetch')

    // 3. BIU_OBS_FETCH=1 env var enables auto-install via plugin apply() and restores on dispose
    process.env.BIU_OBS_FETCH = '1'
    const envCtx = new Context()
    try {
      await envCtx.plugin({ name: 'observability', apply: applyObservability })
      assert.notEqual(globalThis.fetch, mockFetch)
      const res = await fetch('https://cloud.biu.example/api/account/me')
      assert.equal(res.status, 200)
      const envObs = envCtx.get('observability' as never) as unknown as ObservabilityService
      assert.equal(envObs.getDiagnostics('15m').outbound?.totalRequests, 1)
    } finally {
      await envCtx.fiber.dispose()
      if (prevEnv === undefined) delete process.env.BIU_OBS_FETCH
      else process.env.BIU_OBS_FETCH = prevEnv
    }
    assert.equal(globalThis.fetch, mockFetch, 'plugin dispose must restore original globalThis.fetch')
  })

  test('detached background task launched inside an HTTP trace attributes post-response SQL to task:<label> instead of the finished HTTP route', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    const { getSqliteObserver } = await import('@biu/host-drivers-local/sqlite-raw')
    try {
      let releaseBg!: () => void
      let bgTask!: Promise<void>

      await obs.runWithTrace({ method: 'GET', pattern: '/api/account/cloud', traceId: 'tr-swr-parent' }, async () => {
        getSqliteObserver()?.({ sql: 'SELECT id FROM accounts WHERE id = 1', op: 'get', durationMs: 1 })
        bgTask = obs.runWithObsContext('account.cloud-swr', async () => {
          await new Promise<void>((resolve) => {
            releaseBg = resolve
          })
          getSqliteObserver()?.({ sql: 'UPDATE cloud_connections SET remote_name = ? WHERE id = 1', op: 'run', durationMs: 2 })
        })
      })

      // Parent HTTP trace has finished; background SWR now completes its SQL write
      releaseBg()
      await bgTask

      const snap = obs.getDiagnostics('15m')
      const reqSql = snap.sqlite.topHotSql?.find((q) => q.fingerprint.includes('FROM accounts'))
      const bgSql = snap.sqlite.topHotSql?.find((q) => q.fingerprint.includes('UPDATE cloud_connections'))
      assert.equal(reqSql?.lastRoute, 'GET /api/account/cloud')
      assert.equal(bgSql?.lastRoute, 'task:account.cloud-swr')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('Cache hit/miss telemetry & automated diagnostics insights', () => {
  test('computes hitRate in DiagnosticsSnapshot.caches and exports biu_cache_hit_ratio to Prometheus', async () => {
    clearFingerprintCache()
    normalizeSqlFingerprint('SELECT * FROM docs WHERE id = 1')
    normalizeSqlFingerprint('SELECT * FROM docs WHERE id = 1')
    normalizeSqlFingerprint('SELECT * FROM docs WHERE id = 2')
    const fpStats = getFingerprintCacheStats()
    assert.equal(fpStats.hits, 1)
    assert.equal(fpStats.misses, 2)

    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    try {
      const unsubHot = obs.registerCacheStat('auth.tokenCache', () => ({
        size: 120,
        maxSize: 1000,
        hits: 90,
        misses: 10,
      }))
      const unsubCold = obs.registerCacheStat('cold.brokenCache', () => ({
        size: 5,
        maxSize: 500,
        hits: 0,
        misses: 80,
      }))

      const snap = obs.getDiagnostics('15m')
      const authCache = snap.caches.find((c) => c.name === 'auth.tokenCache')
      assert.ok(authCache)
      assert.equal(authCache.hits, 90)
      assert.equal(authCache.misses, 10)
      assert.equal(authCache.hitRate, 0.9)

      const coldCache = snap.caches.find((c) => c.name === 'cold.brokenCache')
      assert.ok(coldCache)
      assert.equal(coldCache.hitRate, 0)

      assert.ok(snap.diagnosticsInsights?.some((i) => i.id === 'low-cache-hit-rate' && i.title.includes('cold.brokenCache')))

      const prom = await obs.renderPrometheusMetrics()
      assert.ok(prom.includes('biu_cache_hit_ratio{cache="auth.tokenCache"} 0.9'))
      assert.ok(prom.includes('biu_cache_hit_ratio{cache="obs:sql-fingerprints"}'))

      unsubHot()
      unsubCold()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('computeDiagnosticsInsights surfaces N+1, background stall, background SQL spike, and slow RUM', () => {
    const insights = computeDiagnosticsInsights({
      runtime: {
        profile: 'desktop',
        nodeVersion: 'v22',
        pid: 1,
        uptimeSec: 100,
        uvThreadpoolSize: 16,
        eventLoop: { p50Ms: 1, p95Ms: 5, p99Ms: 12, maxMs: 40 },
        libuvQueueMs: { latest: 0.2, p95: 0.5, max: 0.5 },
        memory: { rssBytes: 100, heapUsedBytes: 50, heapTotalBytes: 80, externalBytes: 10, arrayBuffersBytes: 5 },
        gc: { count: 1, totalPauseMs: 5, maxPauseMs: 5, byKind: {} },
        cpu: { userMs: 100, systemMs: 20 },
        dbFiles: { biuBytes: 0, biuWalBytes: 0, eventsBytes: 0, eventsWalBytes: 0, poolConnections: 1, poolRefs: 1 },
      },
      timeseries: [
        {
          ts: Date.now(),
          elP95Ms: 28,
          elMaxMs: 1129,
          libuvMs: 0.2,
          heapUsedMb: 71,
          rssMb: 210,
          httpRps: 0.4,
          httpP95Ms: 2069,
          wsConnections: 0,
          sqlQps: 65,
          activeAgents: 0,
        },
      ],
      http: { totalRequests: 10, inFlight: 0, error4xx: 0, error5xx: 0, p50Ms: 5, p95Ms: 2069, p99Ms: 2069, routes: [] },
      sqlite: {
        totalQueries: 600,
        slowQueryCount: 8,
        busyCount: 0,
        txCount: 2,
        txMaxMs: 2,
        txP95Ms: 2,
        activeSql: null,
        topSlowSql: [],
        topHotSql: [
          {
            fingerprint: 'SELECT value FROM collab_state WHERE key = ?',
            count: 253,
            totalMs: 210,
            avgMs: 0.83,
            maxMs: 71,
            lastRoute: 'task:collab-sync',
            lastSeenAt: Date.now(),
          },
        ],
      },
      slowTraces: [
        {
          traceId: 'tr-n1',
          ts: Date.now(),
          method: 'GET',
          pattern: '/api/account/workspaces',
          status: 200,
          workspaceId: 'ws-1',
          totalMs: 2069,
          authMs: 1,
          sqlMs: 4,
          sqlCount: 53,
          compressMs: 7,
          nPlusOne: true,
          topSql: [{ fingerprint: 'INSERT INTO workspace_members ...', durationMs: 0.5 }],
        },
      ],
      stallSnapshots: [
        {
          ts: Date.now(),
          lagMs: 1129.8,
          activeSql: null,
          inFlightCount: 0,
          inFlightRoutes: [],
          heapUsedMb: 71.6,
          activeAgents: 0,
          subprocessActive: 0,
          activeTasks: ['collab-sync'],
          recentSqlCount: 120,
          recentTopSql: [{ fingerprint: 'SELECT value FROM collab_state WHERE key = ?', count: 80, totalMs: 95 }],
        },
      ],
      caches: [],
      rum: {
        totalSamples: 10,
        metrics: { LCP: { count: 2, p50: 4500, p75: 4656, p95: 4800, max: 4800, goodRate: 0 } },
        byRoute: [{ route: '/w/default/directory', count: 5, lcpP75Ms: 4656 }],
        longTasks: { count: 14, maxMs: 703, totalBlockingMs: 1111 },
        topLongTasks: [
          { route: '/w/default/directory', durationMs: 703, blockingMs: 653, script: '/assets/app.js#renderTree', ts: Date.now() },
        ],
        slowFetches: [
          { path: '/api/account/workspaces', durationMs: 2070, status: 200, route: '/w/default/directory', ts: Date.now() },
        ],
      },
    })

    const ids = insights.map((i) => i.id)
    assert.ok(ids.includes('n-plus-one-sql'))
    assert.ok(ids.includes('background-event-loop-stall'))
    assert.ok(ids.includes('background-sql-spike'))
    assert.ok(ids.includes('frontend-rum-slow'))
    assert.ok(ids.includes('unattributed-http-latency'))

    const stallInsight = insights.find((i) => i.id === 'background-event-loop-stall')!
    assert.match(stallInsight.detail, /collab-sync/)
    assert.match(stallInsight.detail, /120 recent SQL/)

    const rumInsight = insights.find((i) => i.id === 'frontend-rum-slow')!
    assert.match(rumInsight.detail, /\/assets\/app\.js#renderTree/)
    assert.match(rumInsight.detail, /\/api\/account\/workspaces/)
  })

  test('suppresses false-positive low-cache-hit-rate on cold-filled caches (hits=0, misses<=size) and suppresses steady-state LRU saturation noise while keeping real churn warnings', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    try {
      // 1. Desktop cold boot static asset cache: 125 unique immutable assets fetched once (hits=0, misses=125, size=125)
      // plus steady-state LRU sessions.cache at capacity with high hit rate (size=128/128, hits=600, misses=140)
      const unsubStatic = obs.registerCacheStat('http.staticCompressCache', () => ({
        size: 125,
        maxSize: 512,
        hits: 0,
        misses: 125,
      }))
      const unsubSessions = obs.registerCacheStat('sessions.cache', () => ({
        size: 128,
        maxSize: 128,
        hits: 600,
        misses: 140,
      }))

      const healthySnap = obs.getDiagnostics('15m')
      assert.equal(
        (healthySnap.diagnosticsInsights ?? []).some((i) => i.id === 'low-cache-hit-rate'),
        false,
        'purely cold-filled http.staticCompressCache must NOT trigger low-cache-hit-rate',
      )
      assert.equal(
        (healthySnap.diagnosticsInsights ?? []).some((i) => i.id === 'cache-near-capacity'),
        false,
        'high-hit-rate LRU sessions.cache at maxSize must NOT trigger cache-near-capacity churn warning',
      )
      assert.equal(
        healthySnap.healthReasons.some((r) => r.includes('sessions.cache near capacity')),
        false,
        'high-hit-rate LRU sessions.cache at maxSize must NOT degrade server health',
      )

      unsubSessions()

      // 2. Genuinely churning full cache (size=128/128, misses > size, hitRate < 0.5) DOES degrade health & emit insight
      const unsubChurning = obs.registerCacheStat('sessions.cache', () => ({
        size: 128,
        maxSize: 128,
        hits: 60,
        misses: 180,
      }))
      const churnSnap = obs.getDiagnostics('15m')
      assert.equal(churnSnap.health, 'degraded')
      assert.equal(
        churnSnap.healthReasons.some((r) => r.includes('Cache sessions.cache near capacity (128/128)')),
        true,
      )
      assert.equal(
        churnSnap.diagnosticsInsights?.some((i) => i.id === 'cache-near-capacity' && i.title.includes('sessions.cache')),
        true,
      )

      unsubChurning()
      unsubStatic()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('markTraceStreaming excludes long-lived SSE streams from stuckInFlight and frontend-rum-slow attributes healthy-LCP long tasks to worstTask.route', async () => {
    const store = new TraceStore()
    let closeSse!: () => void
    const ssePromise = store.runWithTrace({ method: 'GET', pattern: '/api/mcp', traceId: 'mcp-sse-1' }, () => {
      store.markTraceStreaming()
      return new Promise<void>((resolve) => {
        closeSse = resolve
      })
    })

    const futureNow = Date.now() + 440_000
    assert.equal(store.getInFlightCount(), 0, 'active SSE stream must be released from HTTP inFlight once headers commit')
    assert.equal(store.getStuckInFlightCount(30_000, futureNow), 0)
    assert.equal(store.getOldestInFlightMs(futureNow), 0)
    closeSse()
    await ssePromise
    assert.equal(store.getInFlightCount(), 0)

    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    try {
      const baseSnap = obs.getDiagnostics('15m')
      const insights = computeDiagnosticsInsights({
        runtime: baseSnap.runtime,
        timeseries: [],
        http: baseSnap.http,
        sqlite: baseSnap.sqlite,
        slowTraces: [],
        stallSnapshots: [],
        caches: [],
        rum: {
          totalSamples: 10,
          metrics: {
            LCP: { count: 1, p50: 917.4, p75: 917.4, p95: 917.4, max: 917.4, goodRate: 1 },
          },
          byRoute: [{ route: '/w/default/pages/record', count: 3, lcpP75Ms: 917.4 }],
          longTasks: { count: 89, maxMs: 798, totalBlockingMs: 4852 },
          topLongTasks: [
            {
              route: '/w/default/tags/record',
              durationMs: 798,
              blockingMs: 698,
              script: '/assets/react-vendor.js#At',
              ts: Date.now(),
            },
          ],
        },
      })
      const rumInsight = insights.find((i) => i.id === 'frontend-rum-slow')!
      assert.ok(rumInsight)
      assert.match(rumInsight.title, /\/w\/default\/tags\/record/)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
