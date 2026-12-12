import assert from 'node:assert/strict'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import {
  DiagnosticsCpuFlamegraphTab,
  parseV8CpuProfile,
} from './cpu-flamegraph.tsx'
import { DiagnosticsOverviewTab } from './overview-tab.tsx'
import { DiagnosticsSlowSqlTab } from './slow-sql-tab.tsx'
import { DiagnosticsSlowTracesTab } from './slow-traces-tab.tsx'
import type {
  CapturedCpuProfileBundle,
  DiagnosticsSnapshot,
  V8CpuProfile,
} from './types.ts'

function makeTestSnapshot(overrides: Partial<DiagnosticsSnapshot> = {}): DiagnosticsSnapshot {
  const now = 1_760_000_000_000
  return {
    ts: now,
    window: '15m',
    health: 'degraded',
    healthReasons: ['Event Loop lag spike'],
    runtime: {
      profile: 'cloud-api',
      nodeVersion: 'v22.17.1',
      pid: 9001,
      uptimeSec: 3600,
      uvThreadpoolSize: 16,
      eventLoop: { p50Ms: 3.5, p95Ms: 44.0, p99Ms: 88.0, maxMs: 140.0 },
      libuvQueueMs: { latest: 2.0, p95: 7.5, max: 18.0 },
      memory: {
        rssBytes: 420 * 1024 * 1024,
        heapUsedBytes: 190 * 1024 * 1024,
        heapTotalBytes: 256 * 1024 * 1024,
        externalBytes: 12 * 1024 * 1024,
        arrayBuffersBytes: 4 * 1024 * 1024,
      },
      gc: {
        count: 12,
        totalPauseMs: 48.2,
        maxPauseMs: 14.0,
        byKind: { minor: { count: 10, totalMs: 28.2 }, major: { count: 2, totalMs: 20.0 } },
      },
      cpu: { userMs: 9200, systemMs: 1500 },
      dbFiles: {
        biuBytes: 64 * 1024 * 1024,
        biuWalBytes: 8 * 1024 * 1024,
        eventsBytes: 32 * 1024 * 1024,
        eventsWalBytes: 2 * 1024 * 1024,
        poolConnections: 4,
        poolRefs: 8,
      },
    },
    timeseries: [
      {
        ts: now - 90_000,
        elP95Ms: 10.0,
        elMaxMs: 24.0,
        libuvMs: 1.5,
        heapUsedMb: 170,
        rssMb: 390,
        httpRps: 40.0,
        httpP95Ms: 55.0,
        wsConnections: 110,
        sqlQps: 200,
        activeAgents: 6,
      },
      {
        ts: now - 60_000,
        elP95Ms: 22.0,
        elMaxMs: 58.0,
        libuvMs: 3.0,
        heapUsedMb: 180,
        rssMb: 400,
        httpRps: 65.0,
        httpP95Ms: 95.0,
        wsConnections: 120,
        sqlQps: 310,
        activeAgents: 9,
      },
      {
        ts: now - 30_000,
        elP95Ms: 68.0,
        elMaxMs: 185.0,
        libuvMs: 9.0,
        heapUsedMb: 195,
        rssMb: 418,
        httpRps: 90.0,
        httpP95Ms: 240.0,
        wsConnections: 132,
        sqlQps: 480,
        activeAgents: 14,
      },
      {
        ts: now,
        elP95Ms: 30.0,
        elMaxMs: 72.0,
        libuvMs: 2.5,
        heapUsedMb: 190,
        rssMb: 420,
        httpRps: 52.0,
        httpP95Ms: 80.0,
        wsConnections: 128,
        sqlQps: 260,
        activeAgents: 10,
      },
    ],
    http: {
      totalRequests: 8400,
      inFlight: 3,
      error4xx: 12,
      error5xx: 2,
      p50Ms: 12.0,
      p95Ms: 110.0,
      p99Ms: 260.0,
      routes: [],
    },
    ws: {
      connections: 128,
      broadcastFrames: 12_000,
      droppedFrames: 0,
      kickedSlowClients: 0,
      maxBufferedBytes: 64 * 1024,
      lastSweepMs: 1.2,
    },
    sqlite: {
      totalQueries: 54_000,
      slowQueryCount: 18,
      busyCount: 1,
      txCount: 2400,
      txMaxMs: 84.0,
      txP95Ms: 19.0,
      activeSql: 'SELECT id, title FROM pages WHERE workspace_id = ? ORDER BY updated_at DESC',
      topSlowSql: [
        {
          fingerprint: 'SELECT * FROM records WHERE workspace_id = ? AND status IN (?,...)',
          count: 150,
          totalMs: 3000,
          avgMs: 20,
          p95Ms: 65,
          maxMs: 180,
          busyCount: 1,
          lastRoute: 'GET /api/db/list',
          lastSeenAt: now - 1000,
        },
        {
          fingerprint: 'UPDATE sessions SET updated_at = ? WHERE id = ?',
          count: 100,
          totalMs: 1000,
          avgMs: 10,
          p95Ms: 25,
          maxMs: 90,
          busyCount: 0,
          lastRoute: 'POST /api/sessions/:id',
          lastSeenAt: now - 3000,
        },
      ],
    },
    agentAndRuntime: {
      activeAgents: 10,
      activeSubagents: 2,
      queuedInbox: 0,
      sessionCacheEntries: 20,
      sessionCacheBytes: 8 * 1024 * 1024,
      llm: { requests: 120, errors: 0, timeouts: 0, ttftP50Ms: 420, ttftP95Ms: 980 },
      subprocess: { active: 1, limit: 16, queued: 0, queueWaitP95Ms: 4.0 },
      jobs: { active: 1, retained: 12 },
      webCurl: { active: 0, queued: 0, timeouts: 0 },
      mcp: { connections: 2, calls: 40, errors: 0 },
    },
    slowTraces: [
      {
        traceId: 'tr_err_502',
        parentTraceId: 'nav_alpha_01',
        ts: now - 31_000,
        method: 'POST',
        pattern: '/api/agents/:id/turn',
        status: 502,
        workspaceId: 'ws_main',
        totalMs: 640,
        authMs: 8,
        sqlMs: 420,
        sqlCount: 12,
        compressMs: 4,
        nPlusOne: true,
        topSql: [
          {
            fingerprint: 'SELECT * FROM records WHERE workspace_id = ? AND collection = ?',
            durationMs: 310,
          },
        ],
      },
    ],
    stallSnapshots: [
      {
        ts: now - 29_000,
        lagMs: 185.0,
        activeSql: 'SELECT * FROM records WHERE workspace_id = ?',
        inFlightCount: 6,
        inFlightRoutes: ['GET /api/db/list'],
        heapUsedMb: 195,
        activeAgents: 14,
        subprocessActive: 2,
      },
    ],
    recentLogs: [
      {
        ts: now - 2000,
        level: 'error',
        scope: 'host-sqlite',
        message: 'SQLITE_BUSY lock contention on records write',
        traceId: 'tr_busy_99',
      },
    ],
    clientErrors: [
      {
        ts: now - 1500,
        level: 'error',
        source: 'api-http-5xx',
        message: 'POST /api/records failed (500)',
        traceId: 'tr_client_500',
        navId: 'nav_client_01',
      },
    ],
    hotWorkspaces: [],
    caches: [],
    profiler: {
      cpuProfiling: false,
      heapSpaces: [],
    },
    ...overrides,
  }
}

function makeSampleCpuProfile(): V8CpuProfile {
  // Total samples = 10_000 us (10.0 ms):
  //   1: (root) [children: 2, 5, 6]
  //   2: handleHttpRequest (packages/host-http/src/router.ts:48:4) -> self 1000us, children: [3, 4] -> total 7000us
  //   3: executeSqliteQuery (packages/host-storage/src/sqlite.ts:142:10) -> self 4000us -> total 4000us
  //   4: zodParsePayload (node_modules/zod/lib/types.js:88:2) -> self 2000us -> total 2000us
  //   5: fsReadSync (node:fs:210:0) -> self 1000us -> total 1000us
  //   6: (idle) -> self 2000us -> total 2000us
  return {
    startTime: 1_000_000,
    endTime: 1_010_000,
    nodes: [
      {
        id: 1,
        callFrame: { functionName: '(root)', url: '' },
        children: [2, 5, 6],
      },
      {
        id: 2,
        callFrame: {
          functionName: 'handleHttpRequest',
          url: 'file:///repo/packages/host-http/src/router.ts',
          lineNumber: 48,
          columnNumber: 4,
        },
        children: [3, 4],
      },
      {
        id: 3,
        callFrame: {
          functionName: 'executeSqliteQuery',
          url: 'file:///repo/packages/host-storage/src/sqlite.ts',
          lineNumber: 142,
          columnNumber: 10,
        },
        children: [],
      },
      {
        id: 4,
        callFrame: {
          functionName: 'zodParsePayload',
          url: 'file:///repo/node_modules/zod/lib/types.js',
          lineNumber: 88,
          columnNumber: 2,
        },
        children: [],
      },
      {
        id: 5,
        callFrame: {
          functionName: 'fsReadSync',
          url: 'node:fs',
          lineNumber: 210,
          columnNumber: 0,
        },
        children: [],
      },
      {
        id: 6,
        callFrame: { functionName: '(idle)', url: '' },
        children: [],
      },
    ],
    samples: [2, 3, 3, 4, 5, 6],
    timeDeltas: [1000, 2500, 1500, 2000, 1000, 2000],
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Synced Multi-Chart Crosshair, Hover Dots, Tooltip & Anomaly Pins', () => {
  it('synchronizes hover index across all 4 Overview timeseries charts and renders dots, tooltip, threshold, and anomaly pins', () => {
    const routedTargets: Array<{ navId?: string; traceId?: string }> = []
    const snap = makeTestSnapshot()
    const view = render(
      <DiagnosticsOverviewTab
        snapshot={snap}
        onViewRouteE2e={(target) => routedTargets.push(target)}
      />,
    )

    const elChart = view.getByTestId('diag-chart-eventloop')
    const memChart = view.getByTestId('diag-chart-memory')
    const httpChart = view.getByTestId('diag-chart-http')
    const sqlChart = view.getByTestId('diag-chart-sql-agents')

    // Threshold line is rendered on Event Loop chart
    assert.ok(elChart.querySelector('[data-testid="diag-chart-threshold"]'))

    // Anomaly pins rendered for bucket 2 (stall + 502 trace around now - 30_000) and bucket 3 (error log + clientError around now)
    const elPins = Array.from(elChart.querySelectorAll('[data-testid="diag-chart-pin"]'))
    assert.equal(elPins.length, 2)
    assert.equal(elPins[0]?.getAttribute('data-bucket-idx'), '2')
    assert.equal(elPins[0]?.getAttribute('data-pin-kind'), 'stall')
    assert.equal(elPins[1]?.getAttribute('data-bucket-idx'), '3')
    assert.equal(elPins[1]?.getAttribute('data-pin-kind'), 'error')

    // Hovering bucket index 2 (ratio ~ 2/3 -> clientX = 240 on 360 fallback width) on Event Loop chart syncs ALL 4 charts
    const elStage = elChart.querySelector('.biu-diag-chart-stage') as HTMLElement
    assert.ok(elStage)
    fireEvent.mouseMove(elStage, { clientX: 240 })

    for (const chart of [elChart, memChart, httpChart, sqlChart]) {
      assert.equal(chart.getAttribute('data-hover-idx'), '2')
      assert.ok(chart.querySelector('[data-testid="diag-chart-crosshair"]'))
      assert.ok(chart.querySelector('[data-testid="diag-chart-tooltip"]'))
      assert.ok(chart.querySelectorAll('circle').length >= 2)
    }

    // Floating tooltip on Event Loop chart shows bucket #3/4 values, delta, peak, and stall/502 anomalies
    const elTooltip = elChart.querySelector('[data-testid="diag-chart-tooltip"]')
    assert.ok(elTooltip)
    assert.match(elTooltip.textContent ?? '', /#3\/4/)
    assert.match(elTooltip.textContent ?? '', /68\.0ms/)
    assert.match(elTooltip.textContent ?? '', /\+46\.0ms/)
    assert.match(elTooltip.textContent ?? '', /EL Stall 185ms/)
    assert.match(elTooltip.textContent ?? '', /502 POST \/api\/agents\/:id\/turn/)

    // Clicking the error pin at bucket 3 navigates via onViewRouteE2e / trace context
    fireEvent.click(elPins[1]!)
    assert.equal(elChart.getAttribute('data-hover-idx'), '3')
    assert.equal(routedTargets.length, 1)
    assert.equal(routedTargets[0]?.traceId, 'tr_busy_99')

    // Mouse leave clears synchronized hover across all 4 charts
    fireEvent.mouseLeave(elStage)
    for (const chart of [elChart, memChart, httpChart, sqlChart]) {
      assert.equal(chart.getAttribute('data-hover-idx'), null)
      assert.equal(chart.querySelector('[data-testid="diag-chart-tooltip"]'), null)
    }
  })
})

describe('Interactive V8 CPU Flamegraph & Hotspots Explorer', () => {
  it('parses V8 .cpuprofile via both samples+timeDeltas and hitCount fallback, categorizing module kinds accurately', () => {
    const profile = makeSampleCpuProfile()
    const parsed = parseV8CpuProfile(profile)
    assert.ok(parsed)
    assert.equal(parsed.totalUs, 10_000)
    assert.equal(parsed.activeUs, 8_000)

    const handleReq = parsed.nodesById.get(2)!
    const sqliteExec = parsed.nodesById.get(3)!
    const zodParse = parsed.nodesById.get(4)!
    const fsRead = parsed.nodesById.get(5)!
    const idleNode = parsed.nodesById.get(6)!

    assert.equal(handleReq.moduleKind, 'app')
    assert.equal(handleReq.selfUs, 1_000)
    assert.equal(handleReq.totalUs, 7_000)
    assert.equal(Math.round(handleReq.totalPct), 70)

    assert.equal(sqliteExec.moduleKind, 'app')
    assert.equal(sqliteExec.selfUs, 4_000)
    assert.equal(sqliteExec.locationLabel, 'packages/host-storage/src/sqlite.ts:142:10')

    assert.equal(zodParse.moduleKind, 'deps')
    assert.equal(fsRead.moduleKind, 'node')
    assert.equal(idleNode.moduleKind, 'idle')

    // Hide idle prunes (idle) and normalizes active CPU percentages to 8000us
    const activeOnly = parseV8CpuProfile(profile, { hideIdle: true })
    assert.ok(activeOnly)
    assert.equal(activeOnly.totalUs, 8_000)
    assert.equal(activeOnly.nodesById.has(6), false)
    assert.equal(Math.round(activeOnly.nodesById.get(3)!.selfPct), 50)

    // hitCount fallback when samples/timeDeltas are omitted
    const hitCountProfile: V8CpuProfile = {
      startTime: 0,
      endTime: 40_000,
      nodes: [
        { id: 1, callFrame: { functionName: '(root)' }, hitCount: 0, children: [2, 3] },
        { id: 2, callFrame: { functionName: 'workerA', url: '/packages/core/a.ts' }, hitCount: 3, children: [] },
        { id: 3, callFrame: { functionName: 'workerB', url: 'node:crypto' }, hitCount: 1, children: [] },
      ],
    }
    const parsedHits = parseV8CpuProfile(hitCountProfile)
    assert.ok(parsedHits)
    assert.equal(parsedHits.totalUs, 40_000)
    assert.equal(parsedHits.nodesById.get(2)!.selfUs, 30_000)
    assert.equal(parsedHits.nodesById.get(3)!.selfUs, 10_000)
  })

  it('supports duration capture, click-to-zoom & reset, search match %, idle toggle, file import/download, and hotspot sorting', async () => {
    const capturedDurations: number[] = []
    const loadedBundles: CapturedCpuProfileBundle[] = []
    const profile = makeSampleCpuProfile()
    const initialBundle: CapturedCpuProfileBundle = {
      filename: 'biu-sample-10s.cpuprofile',
      profile,
      rawText: JSON.stringify(profile),
    }

    const origCreateObjectUrl = URL.createObjectURL
    const origRevokeObjectUrl = URL.revokeObjectURL
    URL.createObjectURL = vi.fn(() => 'blob:cpu-mock-url')
    URL.revokeObjectURL = vi.fn()
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    try {
      const view = render(
        <DiagnosticsCpuFlamegraphTab
          snapshot={makeTestSnapshot()}
          latestBundle={initialBundle}
          isProfiling={false}
          onCaptureProfile={(sec) => {
            if (sec) capturedDurations.push(sec)
          }}
          onBundleLoaded={(b) => loadedBundles.push(b)}
        />,
      )

      assert.ok(view.getByTestId('diag-cpu-flamegraph'))
      assert.equal(view.getByTestId('diag-cpu-active-filename').textContent, 'biu-sample-10s.cpuprofile')

      // Select 20s duration and trigger capture
      fireEvent.click(view.getByTestId('diag-cpu-dur-20'))
      fireEvent.click(view.getByTestId('diag-cpu-capture-btn'))
      assert.deepEqual(capturedDurations, [20])

      // Hover frame #3 -> inspects executeSqliteQuery with formatted location and Self/Total time
      const sqliteFrame = view.getByTestId('diag-cpu-frame-3')
      assert.equal(sqliteFrame.getAttribute('data-module-kind'), 'app')
      fireEvent.mouseEnter(sqliteFrame)
      const detailText = view.getByTestId('diag-cpu-frame-detail').textContent ?? ''
      assert.match(detailText, /executeSqliteQuery/)
      assert.match(detailText, /packages\/host-storage\/src\/sqlite\.ts:142:10/)
      assert.match(detailText, /4\.00ms \(40\.0%\)/)

      // Click frame #2 (handleHttpRequest, 70% of root) -> zooms horizontally to 100% width and shows ancestor breadcrumb
      fireEvent.click(view.getByTestId('diag-cpu-frame-2'))
      assert.equal(view.getByTestId('diag-cpu-flamegraph').getAttribute('data-zoom-node'), '2')
      assert.equal(Number.parseFloat(view.getByTestId('diag-cpu-frame-2').style.width), 100)
      assert.ok(view.getByTestId('diag-cpu-crumb-1'))
      assert.ok(view.getByTestId('diag-cpu-zoom-reset'))

      // Reset zoom restores root view
      fireEvent.click(view.getByTestId('diag-cpu-zoom-reset'))
      assert.equal(view.getByTestId('diag-cpu-flamegraph').getAttribute('data-zoom-node'), '1')
      assert.equal(view.queryByTestId('diag-cpu-zoom-reset'), null)

      // Search filter highlights matching frames and computes exact matched % (zodParsePayload = 2000 / 10000 = 20.0%)
      fireEvent.change(view.getByTestId('diag-cpu-search'), { target: { value: 'zodParse' } })
      assert.equal(view.getByTestId('diag-cpu-frame-4').getAttribute('data-matched'), 'true')
      assert.match(view.getByTestId('diag-cpu-search-match').textContent ?? '', /20\.0%/)
      fireEvent.change(view.getByTestId('diag-cpu-search'), { target: { value: '' } })

      // Hotspots table excludes (idle) by default and sorts by Self Time (executeSqliteQuery 4.00ms first)
      const hotspotTable = view.getByTestId('diag-cpu-hotspots-table')
      const selfRows = Array.from(hotspotTable.querySelectorAll('tbody tr'))
      assert.equal(selfRows.length, 4)
      assert.match(selfRows[0]?.textContent ?? '', /executeSqliteQuery/)
      assert.doesNotMatch(hotspotTable.textContent ?? '', /\(idle\)/)

      // Sort hotspots by Total Time -> handleHttpRequest (7.00ms) jumps to #1
      fireEvent.click(view.getByTestId('diag-cpu-hotspots-sort-total'))
      const totalRows = Array.from(hotspotTable.querySelectorAll('tbody tr'))
      assert.match(totalRows[0]?.textContent ?? '', /handleHttpRequest/)

      // Clicking hotspot row highlights matching frames in flamegraph
      fireEvent.click(totalRows[0]!)
      assert.ok(view.getByTestId('diag-cpu-frame-2').className.includes('is-selected'))

      // Download .cpuprofile triggers blob download
      fireEvent.click(view.getByTestId('diag-cpu-download-btn'))
      expect(anchorClickSpy).toHaveBeenCalledTimes(1)

      // Import a local .cpuprofile file via file input
      const importedProfile: V8CpuProfile = {
        startTime: 0,
        endTime: 5000,
        nodes: [
          { id: 1, callFrame: { functionName: '(root)' }, children: [2] },
          {
            id: 2,
            callFrame: { functionName: 'importedHotFn', url: '/packages/web/app.tsx', lineNumber: 12 },
            children: [],
          },
        ],
        samples: [2],
        timeDeltas: [5000],
      }
      const file = new File([JSON.stringify(importedProfile)], 'local-import.cpuprofile', {
        type: 'application/json',
      })
      fireEvent.change(view.getByTestId('diag-cpu-file-input'), {
        target: { files: [file] },
      })

      await waitFor(() => {
        assert.equal(view.getByTestId('diag-cpu-active-filename').textContent, 'local-import.cpuprofile')
      })
      assert.equal(loadedBundles.length, 1)
      assert.match(view.getByTestId('diag-cpu-hotspots-table').textContent ?? '', /importedHotFn/)
    } finally {
      URL.createObjectURL = origCreateObjectUrl
      URL.revokeObjectURL = origRevokeObjectUrl
    }
  })
})

describe('Upgraded Slow/Hot SQL Explorer & Slow Traces SQL Highlighting', () => {
  it('renders SQL syntax tokens, share-of-total-SQL bar, inline EXPLAIN QUERY PLAN, and onFilterSqlInE2e jump', async () => {
    const origFetch = globalThis.fetch
    const explainCalls: Array<{ sql: string }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/ops/sql/explain') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { sql: string }
        explainCalls.push(body)
        return new Response(
          JSON.stringify({
            normalizedSql: body.sql,
            preparedSql: 'EXPLAIN QUERY PLAN SELECT * FROM records WHERE workspace_id = ? AND status IN (?)',
            steps: [
              {
                id: 4,
                parent: 0,
                detail: 'SEARCH records USING INDEX idx_records_ws (workspace_id=?)',
                isFullScan: false,
                usesIndex: true,
                usesTempBTree: false,
              },
            ],
            summary: {
              hasFullScan: false,
              hasTempBTree: false,
              indexCount: 1,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 404 })
    }) as unknown as typeof fetch

    try {
      const e2eFilteredFingerprints: string[] = []
      const snap = makeTestSnapshot()
      const view = render(
        <DiagnosticsSlowSqlTab
          snapshot={snap}
          onFilterSqlInE2e={(fp) => e2eFilteredFingerprints.push(fp)}
        />,
      )

      // Syntax highlighting tokens applied to SQL fingerprints
      const firstCode = view.getByTestId('diag-sql-code-0')
      assert.ok(firstCode.querySelector('.biu-sql-kw'))
      assert.ok(firstCode.querySelector('.biu-sql-ph'))

      // Share of Total SQL Time bar (3000ms / (3000ms + 1000ms) = 75.0%)
      assert.match(view.getByTestId('diag-sql-share-bar-0').textContent ?? '', /75\.0%/)
      assert.match(view.getByTestId('diag-sql-share-bar-1').textContent ?? '', /25\.0%/)

      // Expand inline EXPLAIN QUERY PLAN without adding extra <tr> rows
      assert.equal(view.getByTestId('diag-slow-sql-table').querySelectorAll('tbody tr').length, 2)
      fireEvent.click(view.getByTestId('diag-sql-row-explain-0'))
      assert.ok(view.getByTestId('diag-sql-explain-box'))
      assert.equal(view.getByTestId('diag-slow-sql-table').querySelectorAll('tbody tr').length, 2)

      // Execute EXPLAIN QUERY PLAN and verify index badge + plan step
      fireEvent.click(view.getByTestId('diag-sql-explain-btn'))
      await waitFor(() => {
        assert.ok(view.queryByTestId('diag-sql-plan-index-badge'))
      })
      assert.equal(explainCalls.length, 1)
      assert.match(view.getByTestId('diag-sql-plan-steps').textContent ?? '', /idx_records_ws/)

      // Click Find Traces / 关联链路 button -> triggers onFilterSqlInE2e with exact SQL fingerprint
      fireEvent.click(view.getByTestId('diag-sql-find-traces-0'))
      assert.deepEqual(e2eFilteredFingerprints, [
        'SELECT * FROM records WHERE workspace_id = ? AND status IN (?,...)',
      ])

      // Also verify Slow Traces topSql renders syntax-highlighted SQL
      cleanup()
      const tracesView = render(<DiagnosticsSlowTracesTab snapshot={snap} />)
      const traceHead = tracesView.getByTestId('diag-trace-tr_err_502').querySelector('button')
      assert.ok(traceHead)
      fireEvent.click(traceHead)
      const detail = tracesView.getByTestId('diag-trace-detail-tr_err_502')
      assert.ok(detail.querySelector('.biu-sql-hl .biu-sql-kw'))
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
