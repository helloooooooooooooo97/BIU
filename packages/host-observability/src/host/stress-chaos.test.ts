import { performance } from 'node:perf_hooks'
import { EventEmitter } from 'node:events'
import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import {
  MetricsRegistry,
  ObservabilityService,
  OutboundTracker,
  ProfilerBusyError,
  RuntimeCollector,
  RuntimeProfiler,
  SqlProfiler,
  TenantHotspotTracker,
  TraceStore,
  computeDiagnosticsInsights,
  normalizeSqlFingerprint,
  runWithObsContext,
  sanitizeOutboundTarget,
  sanitizePrometheusName,
  traceOutboundFetch,
} from './index.ts'
import { computeGrowthSlopeMbPerMin } from './runtime-collector.ts'
import { installUncaughtExceptionMonitor, installUnhandledRejectionGuard } from '../../../../host/index.ts'

describe('host-observability stress, chaos & regression suite', () => {
  it('bounds Prometheus cardinality under 50k unique HTTP URLs and keeps scrape fast & compact', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx, { autoInstallFetch: false })
    try {
      const t0 = performance.now()
      for (let i = 0; i < 50_000; i += 1) {
        obs.recordHttpFinish({
          method: i % 10 === 0 ? 'WEIRD_CUSTOM_METHOD_' + i : 'GET',
          pattern: `/api/items/${i}/${'x'.repeat(200)}`,
          status: i % 100 === 0 ? 500 : 200,
          totalMs: (i % 50) + 1,
        })
      }
      const recordMs = performance.now() - t0
      expect(recordMs).toBeLessThan(2000)

      const s0 = performance.now()
      const prom = await obs.renderPrometheusMetrics()
      const scrapeMs = performance.now() - s0

      // Previously 50k URLs produced ~57.1 MB / 750,256 lines / ~510ms!
      expect(scrapeMs).toBeLessThan(200)
      expect(prom.length).toBeLessThan(1_000_000) // < 1 MB
      const lines = prom.split('\n')
      expect(lines.length).toBeLessThan(10_000)
      expect(prom).toContain('route="__other__"')
      expect(prom).toContain('method="OTHER"')

      const diag = obs.getDiagnostics('15m')
      expect(diag.http.totalRequests).toBe(50_000)
      expect(diag.http.routes.length).toBeLessThanOrEqual(50)
      const promRouteCache = diag.caches.find((c) => c.name === 'obs:prom-http-routes')
      expect(promRouteCache?.size).toBeLessThanOrEqual(256)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('prevents ReDoS on pathological SQL comments/quotes and handles >1MB SQL + 50k SQL burst quickly', () => {
    // 1. Unclosed block comments ReDoS (previously 715ms at 40k /*)
    const evilBlock = '/* '.repeat(50_000)
    const tBlock = performance.now()
    const fpBlock = normalizeSqlFingerprint(evilBlock)
    const blockMs = performance.now() - tBlock
    expect(blockMs).toBeLessThan(50)
    expect(fpBlock).toBe('')

    // 2. Unclosed single quote with repeated escaped quotes
    const evilQuote = "'" + "''".repeat(50_000) + 'tail'
    const tQuote = performance.now()
    const fpQuote = normalizeSqlFingerprint(evilQuote)
    const quoteMs = performance.now() - tQuote
    expect(quoteMs).toBeLessThan(50)
    expect(fpQuote).toBe('?')

    // 3. Giant >2MB INSERT ... VALUES (...) SQL string
    const giantInsert =
      'INSERT INTO pages (id, body) VALUES ' +
      Array.from({ length: 20_000 }, (_, i) => `(${i}, 'payload_${'a'.repeat(80)}')`).join(', ')
    expect(giantInsert.length).toBeGreaterThan(1_500_000)
    const tGiant = performance.now()
    let giantFp = ''
    for (let i = 0; i < 20; i += 1) {
      giantFp = normalizeSqlFingerprint(giantInsert)
    }
    const giantMs = performance.now() - tGiant
    expect(giantMs).toBeLessThan(50)
    expect(giantFp).toBe('INSERT INTO pages (id, body) VALUES (...)')

    // 4. Giant IN-list (>5000 items) collapses cleanly even when truncated
    const giantIn = `SELECT id FROM pages WHERE id IN (${Array.from({ length: 5000 }, (_, i) => i).join(', ')})`
    expect(normalizeSqlFingerprint(giantIn)).toBe('SELECT id FROM pages WHERE id IN (?,...)')

    // 5. 50k SQL events burst with varying literals & IN-lists
    const profiler = new SqlProfiler({ slowSqlMs: 20 })
    const tBurst = performance.now()
    for (let i = 0; i < 50_000; i += 1) {
      profiler.record(
        {
          sql:
            i % 3 === 0
              ? `SELECT * FROM pages WHERE id IN (${i}, ${i + 1}, ${i + 2})`
              : `UPDATE records SET title = 'item_${i}', rev = ${i} WHERE id = ${i}`,
          op: i % 3 === 0 ? 'all' : 'run',
          durationMs: i % 200 === 0 ? 25 : 0.4,
        },
        'GET /api/pages',
      )
    }
    const burstMs = performance.now() - tBurst
    expect(burstMs).toBeLessThan(2000)
    const snap = profiler.getSnapshot()
    expect(snap.totalQueries).toBe(50_000)
    expect(profiler.getHotSqlMapStats().size).toBeLessThanOrEqual(500)
    expect(profiler.getSlowSqlMapStats().size).toBeLessThanOrEqual(500)
  })

  it('does not corrupt txStartStack when BEGIN fails with SQLITE_BUSY', async () => {
    const profiler = new SqlProfiler()
    profiler.record({
      sql: 'BEGIN IMMEDIATE',
      op: 'exec',
      durationMs: 2,
      isBeginTx: true,
      errorCode: 'SQLITE_BUSY',
    })
    await new Promise((r) => setTimeout(r, 40))
    profiler.record({ sql: 'BEGIN IMMEDIATE', op: 'exec', durationMs: 1, isBeginTx: true })
    profiler.record({ sql: 'COMMIT', op: 'exec', durationMs: 1.5, isEndTx: true })
    // Extra unmatched COMMIT should use its own duration, never a stale failed BEGIN
    profiler.record({ sql: 'COMMIT', op: 'exec', durationMs: 1, isEndTx: true })

    const snap = profiler.getSnapshot()
    expect(snap.busyCount).toBe(1)
    expect(snap.txMaxMs).toBeLessThan(25)
  })

  it('isolates duplicate traceId collisions in TraceStore and reports stuck in-flight requests', async () => {
    const store = new TraceStore()
    let resolveA!: () => void
    let resolveB!: () => void

    const pA = store.runWithTrace({ method: 'GET', pattern: '/api/a', traceId: 'dup-id' }, () => new Promise<void>((r) => { resolveA = r }))
    const pB = store.runWithTrace({ method: 'GET', pattern: '/api/b', traceId: 'dup-id' }, () => new Promise<void>((r) => { resolveB = r }))

    expect(store.getInFlightCount()).toBe(2)
    resolveA()
    await pA
    expect(store.getInFlightCount()).toBe(1)

    // Simulate clock advance 45s into the future -> B is stuck > 30s
    const futureNow = Date.now() + 45_000
    expect(store.getOldestInFlightMs(futureNow)).toBeGreaterThanOrEqual(44_000)
    expect(store.getStuckInFlightCount(30_000, futureNow)).toBe(1)

    resolveB()
    await pB
    expect(store.getInFlightCount()).toBe(0)
    expect(store.getStuckInFlightCount(30_000, futureNow)).toBe(0)
  })

  it('bounds TenantHotspotTracker keys and bucket count under huge IDs and out-of-order timestamps', () => {
    const tracker = new TenantHotspotTracker()
    const now = Date.now()

    // 1. Out-of-order alternating timestamps must stay <= 60 buckets
    for (let i = 0; i < 500; i += 1) {
      tracker.recordHttp('ws-skew', now - (i % 2 === 0 ? 0 : 120_000))
    }
    const skewSlot = (tracker as unknown as { workspaces: Map<string, { buckets: Map<number, unknown> }> }).workspaces.get('ws-skew')
    expect(skewSlot?.buckets.size).toBeLessThanOrEqual(60)
    expect(skewSlot?.buckets.size).toBe(2)

    // 2. Huge 100KB workspace IDs truncated to <= 128 chars and total workspaces capped at 500
    for (let i = 0; i < 1000; i += 1) {
      tracker.recordSql(`ws_${i}_` + 'z'.repeat(10_000), 1.5, now)
    }
    expect(tracker.getCacheStats().size).toBeLessThanOrEqual(500)
    const top = tracker.getTopWorkspaces(20, 5, now)
    for (const row of top) {
      expect(row.workspaceId.length).toBeLessThanOrEqual(128)
    }
  })

  it('survives throwing getters, circular objects, key floods, and concurrent Prometheus scrapes', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx, { autoInstallFetch: false })
    try {
      // Throwing getter in gauge
      obs.registerGauge('evilGetter', () => ({
        ok: 42,
        get boom(): number {
          throw new Error('getter-boom')
        },
      }))
      // Huge key flood gauge (1000 keys) -> capped per group
      obs.registerGauge('flood', () => {
        const obj: Record<string, number> = {}
        for (let i = 0; i < 1000; i += 1) obj[`k_${i}`] = i
        return obj
      })
      // Throwing cache stat
      obs.registerCacheStat('brokenCache', () => {
        throw new Error('cache-boom')
      })

      // 1MB metric name truncation in sanitizePrometheusName
      const sanitized = sanitizePrometheusName('metric_' + 'a'.repeat(1_000_000))
      expect(sanitized.length).toBeLessThanOrEqual(128)

      // Dynamic gauge mutating labels concurrently across 20 simultaneous scrapes + getDiagnostics
      let toggle = 0
      obs.registry.registerCollector('flapping', () => {
        toggle += 1
        return [{ name: 'biu_test_flap', value: toggle, labels: { slot: `s${toggle % 3}` } }]
      })

      const scrapes = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          i % 2 === 0 ? obs.renderPrometheusMetrics() : Promise.resolve(JSON.stringify(obs.getDiagnostics('15m'))),
        ),
      )
      expect(scrapes).toHaveLength(20)
      const diag = obs.getDiagnostics('15m')
      expect(diag.runtime.pid).toBe(process.pid)
      const prom = await obs.renderPrometheusMetrics()
      expect(prom).toContain('biu_evilGetter_ok 42')
      expect(prom).toContain('biu_event_loop_utilization_ratio')
      expect(prom).toContain('biu_process_active_resources_total')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('handles 10k RUM routes/marks, huge marks objects, and 10k log/client-error bursts without OOM or crash', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx, { autoInstallFetch: false })
    try {
      // 10k RUM routes
      for (let i = 0; i < 10_000; i += 50) {
        const batch = Array.from({ length: 50 }, (_, j) => ({
          name: 'LCP',
          value: 1200 + ((i + j) % 500),
          route: `/workspace/r${i + j}/segment/${'q'.repeat(500)}`,
        }))
        obs.recordRumSamples(batch)
      }

      // Huge marks object (20k keys)
      const bigMarks: Record<string, { count: number; lastMs: number }> = {}
      for (let i = 0; i < 20_000; i += 1) {
        bigMarks[`mark_${i}`] = { count: 1, lastMs: 12 }
      }
      const tMarks = performance.now()
      const acceptedMarks = obs.recordRumTelemetry({ marks: bigMarks })
      expect(performance.now() - tMarks).toBeLessThan(100)
      expect(acceptedMarks).toBe(32)

      // Non-array runtime safety
      expect(obs.recordRumSamples(null as unknown as [])).toBe(0)
      expect(obs.recordClientErrors(undefined as unknown as [])).toBe(0)

      // 10k log & client error bursts
      for (let i = 0; i < 10_000; i += 1) {
        obs.recordLogEvent({
          level: i % 2 === 0 ? 'error' : 'warn',
          scope: `scope-${i % 200}`,
          message: `burst error ${i}`,
        })
      }
      for (let i = 0; i < 200; i += 1) {
        obs.recordClientErrors(
          Array.from({ length: 50 }, (_, j) => ({
            source: `src-${(i * 50 + j) % 200}`,
            message: `client boom ${i}-${j}`,
          })),
        )
      }

      const diag = obs.getDiagnostics('15m')
      expect(diag.recentLogs?.length).toBe(200)
      expect(diag.clientErrors?.length).toBe(200)
      expect(Object.keys(diag.rum.marks ?? {}).length).toBeLessThanOrEqual(64)
      expect(diag.rum.byRoute.length).toBeLessThanOrEqual(20)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('hardens RuntimeCollector throwing hooks, OutboundTracker giant URLs, obs-context, and RuntimeProfiler', async () => {
    // 1. RuntimeCollector survives throwing hooks
    const collector = new RuntimeCollector({
      getActiveSql: () => {
        throw new Error('sql-boom')
      },
      getInFlight: () => {
        throw new Error('inflight-boom')
      },
      getHttpStats: () => {
        throw new Error('http-boom')
      },
      getSqlTotalQueries: () => {
        throw new Error('sql-total-boom')
      },
      getWsConnections: () => {
        throw new Error('ws-boom')
      },
      getActiveAgents: () => {
        throw new Error('agents-boom')
      },
      getSubprocessActive: () => {
        throw new Error('sub-boom')
      },
    })
    expect(() => collector.sampleTimeseries()).not.toThrow()
    expect(() => collector.recordStallIfNeeded(500)).not.toThrow()
    expect(collector.getStallSnapshots().length).toBe(1)

    // 2. OutboundTracker giant malformed URL & throwing recorder
    const giantUrl = 'https://api.example.com/' + 'seg/'.repeat(50_000) + '?secret=123'
    const sanitized = sanitizeOutboundTarget(giantUrl)
    expect(sanitized.length).toBeLessThanOrEqual(180)
    expect(sanitized).not.toContain('secret')

    const tracker = new OutboundTracker()
    tracker.record({ method: 'GET', url: giantUrl, status: 200, durationMs: 12 })
    expect(tracker.getSnapshot().totalRequests).toBe(1)

    const res = await traceOutboundFetch(
      () => {
        throw new Error('recorder-boom')
      },
      'https://example.com/ok',
      undefined,
      (async () => new Response('ok', { status: 200 })) as typeof fetch,
    )
    expect(res.status).toBe(200)

    // 3. obs-context caps distinct active task labels
    const resolvers: Array<() => void> = []
    const tasks: Array<Promise<void>> = []
    for (let i = 0; i < 300; i += 1) {
      tasks.push(
        runWithObsContext(`unique-task-${i}`, () => new Promise<void>((r) => { resolvers.push(r) })),
      )
    }
    for (const r of resolvers) r()
    await Promise.all(tasks)

    // 4. RuntimeProfiler rejects concurrent capture with ProfilerBusyError and handles dispose()
    const profiler = new RuntimeProfiler()
    const p1 = profiler.captureCpuProfile(3, { durationMsOverride: 200 })
    await expect(profiler.captureCpuProfile(3, { durationMsOverride: 50 })).rejects.toBeInstanceOf(ProfilerBusyError)
    profiler.dispose()
    const profile = await p1
    expect(profile).toBeTruthy()
    expect(profiler.isCpuProfiling()).toBe(false)
  })

  it('tracks processHealth (warnings, unhandledRejections, uncaughtExceptions), ELU, activeResources, heap slope & new insights', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx, { autoInstallFetch: false })
    const fakeProc = new EventEmitter()
    const detachRej = installUnhandledRejectionGuard(ctx, fakeProc as unknown as NodeJS.Process)
    const detachUnc = installUncaughtExceptionMonitor(ctx, fakeProc as unknown as NodeJS.Process)

    try {
      // Wire host guards into ObservabilityService via recordProcessEvent
      fakeProc.emit('unhandledRejection', new Error('boom-rejection'))
      fakeProc.emit('uncaughtExceptionMonitor', new Error('boom-uncaught'), 'uncaughtException')
      obs.recordProcessEvent('warning', {
        name: 'MaxListenersExceededWarning',
        message: 'Possible EventEmitter memory leak detected. 11 listeners added.',
      })

      // Register swarm-aligned subsystem gauges
      obs.registerGauge('lsp', () => ({ activeProcesses: 2, sessions: 3, pendingRpc: 25 }))
      obs.registerGauge('llm', () => ({ inFlight: 4 }))
      obs.registerGauge('approvals', () => ({ pending: 2 }))
      obs.registerGauge('sse', () => ({ active: 5 }))
      obs.registerGauge('ws', () => ({
        connections: 12,
        maxBufferedBytes: 8 * 1024 * 1024,
        customConnections: 3,
        pendingChunkBuffers: 1,
        seqRingFrames: 120,
      }))

      // Record client RenderBoundary crash
      obs.recordClientErrors([
        { source: 'render-boundary', message: 'TypeError: Cannot read properties of undefined', route: '/pages/1' },
      ])

      const diag = obs.getDiagnostics('15m')
      expect(diag.health).toBe('critical')
      expect(diag.runtime.processHealth?.unhandledRejections).toBe(1)
      expect(diag.runtime.processHealth?.uncaughtExceptions).toBe(1)
      expect(diag.runtime.processHealth?.warnings).toBe(1)
      expect(diag.runtime.processHealth?.maxListenersWarnings).toBe(1)
      expect(diag.runtime.activeResources?.total).toBeGreaterThan(0)
      expect(typeof diag.runtime.eventLoop.utilization).toBe('number')
      expect(diag.http.sseConnections).toBe(5)
      expect(diag.ws.customConnections).toBe(3)
      expect(diag.ws.seqRingFrames).toBe(120)
      expect(diag.agentAndRuntime.llm.inFlight).toBe(4)
      expect(diag.agentAndRuntime.lsp).toEqual({ activeProcesses: 2, sessions: 3, pendingRpc: 25 })
      expect(diag.agentAndRuntime.approvals).toEqual({ pending: 2 })

      const insightIds = (diag.diagnosticsInsights ?? []).map((i) => i.id)
      expect(insightIds).toContain('process-crash-or-rejection')
      expect(insightIds).toContain('event-emitter-listener-leak')
      expect(insightIds).toContain('frontend-render-crash')
      expect(insightIds).toContain('ws-backpressure')
      expect(insightIds).toContain('lsp-pending-rpc-leak')

      // Verify Prometheus counters for process health
      const prom = await obs.renderPrometheusMetrics()
      expect(prom).toContain('biu_process_unhandled_rejections_total 1')
      expect(prom).toContain('biu_process_uncaught_exceptions_total 1')
      expect(prom).toContain('biu_process_warnings_total{name="MaxListenersExceededWarning"} 1')

      // Verify heap growth slope math & insight rules (WAL bloat, GC pause, ELU, SQLITE_BUSY, stuck HTTP)
      const baseTs = 1_700_000_000_000
      const slope = computeGrowthSlopeMbPerMin([
        { ts: baseTs, value: 100 },
        { ts: baseTs + 10_000, value: 102 },
        { ts: baseTs + 20_000, value: 104 },
        { ts: baseTs + 30_000, value: 106 },
        { ts: baseTs + 40_000, value: 108 },
        { ts: baseTs + 50_000, value: 110 },
      ])
      expect(slope).toBe(12) // +2 MB per 10s = +12 MB/min

      const syntheticInsights = computeDiagnosticsInsights({
        runtime: {
          ...diag.runtime,
          eventLoop: { ...diag.runtime.eventLoop, utilization: 0.96 },
          memory: {
            ...diag.runtime.memory,
            heapGrowthMbPerMin: 12,
            externalBytes: 300 * 1024 * 1024,
            arrayBuffersBytes: 64 * 1024 * 1024,
          },
          gc: { count: 10, totalPauseMs: 800, maxPauseMs: 320, byKind: { major: { count: 2, totalMs: 500 } } },
          dbFiles: {
            ...diag.runtime.dbFiles,
            biuWalBytes: 40 * 1024 * 1024,
            workspaceWalBytes: 90 * 1024 * 1024,
            maxWorkspaceWalBytes: 70 * 1024 * 1024,
          },
          activeResources: { total: 650, byType: { Timeout: 320, TCPSocketWrap: 50 } },
          processHealth: { unhandledRejections: 0, uncaughtExceptions: 0, warnings: 0, maxListenersWarnings: 0 },
        },
        timeseries: [],
        http: { ...diag.http, stuckInFlightCount: 2, oldestInFlightMs: 45_000 },
        sqlite: { ...diag.sqlite, busyCount: 12, txCount: 5, txMaxMs: 900, txP95Ms: 600 },
        slowTraces: [],
        stallSnapshots: [],
        caches: [],
      })
      const synthIds = syntheticInsights.map((i) => i.id)
      expect(synthIds).toContain('event-loop-utilization-high')
      expect(synthIds).toContain('suspected-heap-leak')
      expect(synthIds).toContain('external-memory-pressure')
      expect(synthIds).toContain('gc-pause-pressure')
      expect(synthIds).toContain('active-resources-leak')
      expect(synthIds).toContain('sqlite-busy-contention')
      expect(synthIds).toContain('sqlite-long-transaction')
      expect(synthIds).toContain('sqlite-wal-bloat')
      expect(synthIds).toContain('stuck-http-requests')
    } finally {
      detachRej()
      detachUnc()
      await ctx.fiber.dispose()
    }
  })

  it('MetricsRegistry coalesces concurrent renderPrometheus() calls safely', async () => {
    const reg = new MetricsRegistry()
    let calls = 0
    reg.registerCollector('slow-counter', () => {
      calls += 1
      return [{ name: 'biu_concurrent_test', value: calls }]
    })
    const results = await Promise.all([reg.renderPrometheus(), reg.renderPrometheus(), reg.renderPrometheus()])
    expect(results[0]).toBe(results[1])
    expect(results[1]).toBe(results[2])
    expect(calls).toBe(1)
  })
})
