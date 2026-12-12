import assert from 'node:assert/strict'
import { afterEach, describe, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { removeStorageKey } from '@biu/web-client/client-storage'
import { resetClientLogs } from '@biu/web-client/event-log'
import { resetPerfRum, stopPerfRum } from '@biu/web-client/perf-rum'
import { ObservabilityWorkbenchTab } from './index.tsx'
import type { ClientRouteTraceSample, DiagnosticsSnapshot } from './types.ts'

type PerfWin = Window & {
  __BIU_PERF__?: {
    routeTraces?: () => ClientRouteTraceSample[]
  }
}

function makeE2eSnapshot(overrides: Partial<DiagnosticsSnapshot> = {}): DiagnosticsSnapshot {
  const now = 1_760_000_000_000
  return {
    ts: now,
    window: '15m',
    health: 'healthy',
    healthReasons: [],
    runtime: {
      profile: 'cloud-api',
      nodeVersion: 'v22.17.1',
      pid: 4242,
      uptimeSec: 3600,
      uvThreadpoolSize: 16,
      eventLoop: { p50Ms: 2.1, p95Ms: 8.4, p99Ms: 14.2, maxMs: 22.0 },
      libuvQueueMs: { latest: 0.8, p95: 2.1, max: 4.5 },
      memory: {
        rssBytes: 256 * 1024 * 1024,
        heapUsedBytes: 128 * 1024 * 1024,
        heapTotalBytes: 192 * 1024 * 1024,
        externalBytes: 12 * 1024 * 1024,
        arrayBuffersBytes: 4 * 1024 * 1024,
      },
      gc: { count: 12, totalPauseMs: 24.0, maxPauseMs: 5.2, byKind: {} },
      cpu: { userMs: 4200, systemMs: 880 },
      dbFiles: {
        biuBytes: 32 * 1024 * 1024,
        biuWalBytes: 2 * 1024 * 1024,
        eventsBytes: 16 * 1024 * 1024,
        eventsWalBytes: 1 * 1024 * 1024,
        poolConnections: 4,
        poolRefs: 8,
      },
    },
    timeseries: [],
    http: {
      totalRequests: 420,
      inFlight: 0,
      error4xx: 1,
      error5xx: 1,
      p50Ms: 12,
      p95Ms: 180,
      p99Ms: 360,
      routes: [],
    },
    ws: {
      connections: 8,
      broadcastFrames: 120,
      droppedFrames: 0,
      kickedSlowClients: 0,
      maxBufferedBytes: 2048,
      lastSweepMs: 0.5,
    },
    sqlite: {
      totalQueries: 1400,
      slowQueryCount: 2,
      busyCount: 0,
      txCount: 80,
      txMaxMs: 24,
      txP95Ms: 10,
      activeSql: null,
      topSlowSql: [],
    },
    agentAndRuntime: {
      activeAgents: 1,
      activeSubagents: 0,
      queuedInbox: 0,
      sessionCacheEntries: 8,
      sessionCacheBytes: 1024 * 1024,
      llm: { requests: 12, errors: 0, timeouts: 0, ttftP50Ms: 410, ttftP95Ms: 890 },
      subprocess: { active: 0, limit: 16, queued: 0, queueWaitP95Ms: 0 },
      jobs: { active: 0, retained: 2 },
      webCurl: { active: 0, queued: 0, timeouts: 0 },
      mcp: { connections: 2, calls: 15, errors: 0 },
    },
    routeTraces: [
      {
        navId: 'nav_page_01',
        route: '/w/:id/pages/:id',
        rawPath: '/w/ws_alpha/pages/pg_123',
        trigger: 'push',
        startedAt: now - 4000,
        durationMs: 420,
        fetchCount: 2,
        errorCount: 1,
        fetches: [
          {
            traceId: 'tr_fast_db',
            method: 'GET',
            path: '/api/db/read',
            status: 200,
            startOffsetMs: 12,
            durationMs: 85,
          },
          {
            traceId: 'tr_err_send',
            method: 'POST',
            path: '/api/agents/ses_1/send',
            status: 500,
            startOffsetMs: 95,
            durationMs: 315,
            error: true,
          },
        ],
      },
    ],
    recentTraces: [
      {
        traceId: 'tr_fast_db',
        parentTraceId: 'nav_page_01',
        clientRoute: '/w/:id/pages/:id',
        kind: 'http',
        ts: now - 3988,
        method: 'GET',
        pattern: '/api/db/read',
        status: 200,
        workspaceId: 'ws_alpha',
        totalMs: 78,
        authMs: 4,
        sqlMs: 52,
        sqlCount: 2,
        compressMs: 3,
        nPlusOne: false,
        topSql: [{ fingerprint: 'SELECT * FROM pages WHERE id = ?', durationMs: 44 }],
        spans: [
          {
            spanId: 'sp_auth_1',
            kind: 'auth',
            name: 'jwt.verify',
            startOffsetMs: 0,
            durationMs: 4,
            status: 'ok',
          },
          {
            spanId: 'sp_sql_1',
            kind: 'sql',
            name: 'SELECT * FROM pages WHERE id = ?',
            startOffsetMs: 6,
            durationMs: 44,
            status: 'ok',
            meta: { op: 'SELECT', rows: 1 },
          },
          {
            spanId: 'sp_compress_1',
            kind: 'compress',
            name: 'gzip',
            startOffsetMs: 74,
            durationMs: 3,
            status: 'ok',
          },
        ],
      },
      {
        traceId: 'tr_agent_turn_1',
        parentTraceId: 'nav_page_01',
        clientRoute: '/w/:id/pages/:id',
        kind: 'agent',
        ts: now - 3600,
        method: 'AGENT',
        pattern: 'agent:turn',
        status: 200,
        workspaceId: 'ws_alpha',
        totalMs: 640,
        authMs: 0,
        sqlMs: 18,
        sqlCount: 1,
        compressMs: 0,
        nPlusOne: false,
        topSql: [],
        spans: [
          {
            spanId: 'sp_llm_1',
            kind: 'llm',
            name: 'claude-sonnet-4-5',
            startOffsetMs: 10,
            durationMs: 510,
            status: 'ok',
            meta: { provider: 'anthropic', model: 'claude-sonnet-4-5', inputTokens: 1240, outputTokens: 320 },
          },
          {
            spanId: 'sp_mcp_1',
            kind: 'mcp',
            name: 'biu:db_read',
            startOffsetMs: 525,
            durationMs: 95,
            status: 'ok',
            meta: { serverName: 'biu', toolName: 'db_read' },
          },
        ],
      },
      {
        traceId: 'tr_direct_cron',
        clientRoute: '/background/sync',
        kind: 'http',
        ts: now - 1500,
        method: 'POST',
        pattern: '/api/sync/pull',
        status: 200,
        workspaceId: 'ws_beta',
        totalMs: 140,
        authMs: 5,
        sqlMs: 90,
        sqlCount: 3,
        compressMs: 2,
        nPlusOne: false,
        topSql: [{ fingerprint: 'SELECT * FROM sync_cursor WHERE ws = ?', durationMs: 65 }],
      },
    ],
    slowTraces: [
      {
        traceId: 'tr_err_send',
        parentTraceId: 'nav_page_01',
        clientRoute: '/w/:id/pages/:id',
        kind: 'http',
        ts: now - 3905,
        method: 'POST',
        pattern: '/api/agents/:id/send',
        status: 500,
        workspaceId: 'ws_alpha',
        totalMs: 308,
        authMs: 6,
        sqlMs: 240,
        sqlCount: 4,
        compressMs: 0,
        nPlusOne: false,
        topSql: [{ fingerprint: 'INSERT INTO messages (session_id, body) VALUES (?, ?)', durationMs: 215 }],
        spans: [
          {
            spanId: 'sp_sql_err',
            kind: 'sql',
            name: 'INSERT INTO messages (session_id, body) VALUES (?, ?)',
            startOffsetMs: 15,
            durationMs: 215,
            status: 'error',
            meta: { op: 'INSERT', error: 'SQLITE_BUSY' },
          },
        ],
      },
    ],
    rum: {
      totalSamples: 4,
      metrics: {},
      byRoute: [],
      slowFetches: [
        {
          path: '/api/agents/ses_1/send',
          durationMs: 315,
          status: 500,
          route: '/w/:id/pages/:id',
          ts: now - 3900,
          traceId: 'tr_err_send',
          navId: 'nav_page_01',
        },
      ],
    },
    recentLogs: [
      {
        ts: now - 3800,
        level: 'error',
        scope: 'host-sessions',
        message: 'Dispatch queue write encountered SQLITE_BUSY',
        traceId: 'tr_err_send',
        workspaceId: 'ws_alpha',
      },
    ],
    clientErrors: [
      {
        ts: now - 3750,
        level: 'error',
        source: 'api-http-5xx',
        message: 'POST /api/agents/ses_1/send failed (500)',
        stack: 'ApiHttpError: 500 Internal Server Error\n  at fetchJsonNow (api-client.ts:188:11)',
        route: '/w/:id/pages/:id',
        traceId: 'tr_err_send',
        navId: 'nav_page_01',
      },
    ],
    stallSnapshots: [],
    hotWorkspaces: [],
    caches: [],
    profiler: { cpuProfiling: false, heapSpaces: [] },
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
  delete (window as PerfWin).__BIU_PERF__
  removeStorageKey('biu.diagnostics.window')
  removeStorageKey('biu.diagnostics.refreshMs')
  resetClientLogs()
  stopPerfRum()
  resetPerfRum()
  vi.restoreAllMocks()
})

describe('DiagnosticsE2eTracesTab & Cross-Tab Correlation', () => {
  it('joins routeTraces + recentTraces + slowTraces + window.__BIU_PERF__.routeTraces, renders multi-layer span waterfall, inspects spans, and filters', async () => {
    const now = 1_760_000_000_000
    // Inject a live browser route trace via window.__BIU_PERF__.routeTraces() (plus duplicate nav_page_01 to verify dedup)
    ;(window as PerfWin).__BIU_PERF__ = {
      routeTraces: () => [
        {
          navId: 'nav_live_local_02',
          route: '/s/:id',
          rawPath: '/s/share_xyz',
          trigger: 'initial',
          startedAt: now - 500,
          durationMs: 92,
          fetchCount: 1,
          errorCount: 0,
          fetches: [
            {
              traceId: 'tr_live_share',
              method: 'GET',
              path: '/api/share/resolve',
              status: 200,
              startOffsetMs: 5,
              durationMs: 48,
            },
          ],
        },
        {
          navId: 'nav_page_01',
          route: '/w/:id/pages/:id',
          trigger: 'push',
          startedAt: now - 4000,
          durationMs: 420,
          fetchCount: 2,
          errorCount: 1,
        },
      ],
    }

    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(makeE2eSnapshot()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      const view = render(<ObservabilityWorkbenchTab paneId="observability" active={true} />)
      await waitFor(() => assert.ok(view.queryByTestId('diag-tab-e2e-traces')))

      // KPI cards: 2 deduplicated route navigations (nav_live_local_02 + nav_page_01), 3 linked backend traces out of 4 total
      assert.equal(view.getByTestId('diag-e2e-kpi-routes').querySelector('.biu-diag-kpi-val')?.textContent, '2')
      assert.match(view.getByTestId('diag-e2e-kpi-linked').textContent ?? '', /3 \/ 4/)
      assert.equal(view.getByTestId('diag-e2e-kpi-errors').querySelector('.biu-diag-kpi-val')?.textContent, '1')

      // Both merged routeTraces AND unlinked direct backend trace group are listed
      assert.ok(view.getByTestId('diag-e2e-route-item-nav_live_local_02'))
      assert.ok(view.getByTestId('diag-e2e-route-item-nav_page_01'))
      assert.ok(view.getByTestId('diag-e2e-unlinked-group'))
      assert.ok(view.getByTestId('diag-e2e-unlinked-item-tr_direct_cron'))

      // Select nav_page_01 to inspect its full 4-layer E2E waterfall
      fireEvent.click(view.getByTestId('diag-e2e-route-item-nav_page_01'))
      assert.ok(view.getByTestId('diag-e2e-bar-route'))
      assert.ok(view.getByTestId('diag-e2e-fetch-row-0'))
      assert.ok(view.getByTestId('diag-e2e-fetch-row-1'))

      // Layer 3 internal spans auto-expanded (<= 5 fetches)
      assert.ok(view.getByTestId('diag-e2e-span-sp_sql_1'))
      assert.ok(view.getByTestId('diag-e2e-span-sp_sql_err'))

      // Layer 4 async derived agent turn + llm/mcp spans + correlated server log + client error
      assert.ok(view.getByTestId('diag-e2e-layer-async'))
      assert.ok(view.getByTestId('diag-e2e-agent-tr_agent_turn_1'))
      assert.ok(view.getByTestId('diag-e2e-span-sp_llm_1'))
      assert.ok(view.getByTestId('diag-e2e-span-sp_mcp_1'))
      assert.ok(view.getByTestId('diag-e2e-log-0'))
      assert.ok(view.getByTestId('diag-e2e-client-error-0'))

      // Click SQL error span -> inspector displays exact navId, traceId, SQL fingerprint, and error meta
      fireEvent.click(view.getByTestId('diag-e2e-span-sp_sql_err'))
      const inspector = view.getByTestId('diag-e2e-inspector')
      assert.equal(view.getByTestId('diag-e2e-inspector-nav-id').textContent, 'nav_page_01')
      assert.equal(view.getByTestId('diag-e2e-inspector-trace-id').textContent, 'tr_err_send')
      assert.match(view.getByTestId('diag-e2e-inspector-span-name').textContent ?? '', /INSERT INTO messages/)
      assert.match(view.getByTestId('diag-e2e-inspector-meta').textContent ?? '', /error=SQLITE_BUSY/)

      // Click LLM span on derived agent turn -> inspector displays model & token metadata
      fireEvent.click(view.getByTestId('diag-e2e-span-sp_llm_1'))
      assert.equal(view.getByTestId('diag-e2e-inspector-trace-id').textContent, 'tr_agent_turn_1')
      assert.match(view.getByTestId('diag-e2e-inspector-meta').textContent ?? '', /model=claude-sonnet-4-5/)
      assert.match(view.getByTestId('diag-e2e-inspector-meta').textContent ?? '', /inputTokens=1240/)

      // Click Unlinked direct backend trace (legacy summary fields without spans[]) -> synthesizes phase spans cleanly
      fireEvent.click(view.getByTestId('diag-e2e-unlinked-item-tr_direct_cron'))
      assert.ok(view.getByTestId('diag-e2e-span-tr_direct_cron:syn:sql:0'))

      // Filter chips: Errors only -> keeps only nav_page_01
      fireEvent.click(view.getByTestId('diag-e2e-filter-errors'))
      assert.ok(view.queryByTestId('diag-e2e-route-item-nav_page_01'))
      assert.equal(view.queryByTestId('diag-e2e-route-item-nav_live_local_02'), null)
      assert.equal(view.queryByTestId('diag-e2e-unlinked-item-tr_direct_cron'), null)

      // Filter chips: With Agent -> keeps nav_page_01
      fireEvent.click(view.getByTestId('diag-e2e-filter-agent'))
      assert.ok(view.queryByTestId('diag-e2e-route-item-nav_page_01'))

      // Clear filters & test route dropdown selector
      fireEvent.click(view.getByTestId('diag-e2e-clear-filters'))
      fireEvent.change(view.getByTestId('diag-e2e-route-select'), { target: { value: '/s/:id' } })
      assert.ok(view.queryByTestId('diag-e2e-route-item-nav_live_local_02'))
      assert.equal(view.queryByTestId('diag-e2e-route-item-nav_page_01'), null)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('supports cross-tab navigation from Slow Traces, Overview RUM Slow Fetches, and Logs & Errors straight into E2E Waterfall', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(makeE2eSnapshot()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      const view = render(<ObservabilityWorkbenchTab paneId="observability" active={true} initialTab="slow-traces" />)
      await waitFor(() => assert.ok(view.queryByTestId('diag-tab-slow-traces')))

      // Expand slow trace -> displays clientRoute, parentTraceId, internal spans waterfall, and View Route E2E button
      assert.ok(view.getByTestId('diag-trace-client-route-tr_err_send'))
      assert.ok(view.getByTestId('diag-trace-parent-tr_err_send'))
      const headBtn = view.getByTestId('diag-trace-tr_err_send').querySelector('button')!
      fireEvent.click(headBtn)
      assert.ok(view.getByTestId('diag-trace-spans-tr_err_send'))

      // Click "查看所属前端路由链路" -> jumps to e2e-traces focused on nav_page_01
      fireEvent.click(view.getByTestId('diag-trace-view-route-tr_err_send'))
      await waitFor(() => assert.ok(view.queryByTestId('diag-tab-e2e-traces')))
      assert.equal(view.getByTestId('diag-e2e-inspector-trace-id').textContent, 'tr_err_send')

      // Jump from Overview RUM Slow Fetches trace link -> jumps to e2e-traces
      fireEvent.click(view.getByTestId('diag-tab-btn-overview'))
      await waitFor(() => assert.ok(view.queryByTestId('diag-rum-fetch-trace-tr_err_send')))
      fireEvent.click(view.getByTestId('diag-rum-fetch-trace-tr_err_send'))
      await waitFor(() => assert.ok(view.queryByTestId('diag-tab-e2e-traces')))

      // Jump from Logs & Errors client error navId link -> jumps to e2e-traces
      fireEvent.click(view.getByTestId('diag-tab-btn-logs-errors'))
      await waitFor(() => assert.ok(view.queryByTestId('diag-log-nav-nav_page_01')))
      fireEvent.click(view.getByTestId('diag-log-nav-nav_page_01'))
      await waitFor(() => assert.ok(view.queryByTestId('diag-tab-e2e-traces')))
      assert.equal(view.getByTestId('diag-e2e-inspector-nav-id').textContent, 'nav_page_01')

      // Deep-link via biu:open-observability-tab event updates active tab immediately
      act(() => {
        window.dispatchEvent(
          new CustomEvent('biu:open-observability-tab', { detail: { tab: 'slow-sql' } }),
        )
      })
      await waitFor(() => assert.ok(view.queryByTestId('diag-tab-slow-sql')))
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
