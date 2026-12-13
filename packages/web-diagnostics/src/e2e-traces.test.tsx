import assert from 'node:assert/strict'
import { afterEach, describe, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { removeStorageKey } from '@biu/web-client/client-storage'
import { resetClientLogs } from '@biu/web-client/event-log'
import { resetPerfRum, stopPerfRum } from '@biu/web-client/perf-rum'
import {
  DiagnosticsE2eTracesTab,
  buildE2eDataset,
  buildE2eRouteAggregations,
  computeBarStyle,
  computeGroupBarLayout,
} from './e2e-traces-tab.tsx'
import { ObservabilityWorkbenchTab } from './index.tsx'
import { clampZoomWindow, computeCriticalPath, computeZoomedBarStyle } from './span-utils.ts'
import type { ClientRouteTraceSample, DiagnosticsSnapshot } from './types.ts'

type PerfWin = Window & {
  __BIU_PERF__?: {
    routeTraces?: () => ClientRouteTraceSample[]
    subscribeRouteTraces?: (cb: () => void) => () => void
    clearRouteTraces?: () => void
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
      assert.ok(view.getByTestId('diag-e2e-inspector'))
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

      assert.ok(view.getByTestId('diag-trace-client-route-tr_err_send'))
      assert.ok(view.getByTestId('diag-trace-parent-tr_err_send'))
      const headBtn = view.getByTestId('diag-trace-tr_err_send').querySelector('button')!
      fireEvent.click(headBtn)
      assert.ok(view.getByTestId('diag-trace-spans-tr_err_send'))

      fireEvent.click(view.getByTestId('diag-trace-view-route-tr_err_send'))
      await waitFor(() => assert.ok(view.queryByTestId('diag-tab-e2e-traces')))
      assert.equal(view.getByTestId('diag-e2e-inspector-trace-id').textContent, 'tr_err_send')

      fireEvent.click(view.getByTestId('diag-tab-btn-overview'))
      await waitFor(() => assert.ok(view.queryByTestId('diag-rum-fetch-trace-tr_err_send')))
      fireEvent.click(view.getByTestId('diag-rum-fetch-trace-tr_err_send'))
      await waitFor(() => assert.ok(view.queryByTestId('diag-tab-e2e-traces')))

      fireEvent.click(view.getByTestId('diag-tab-btn-logs-errors'))
      await waitFor(() => assert.ok(view.queryByTestId('diag-log-nav-nav_page_01')))
      fireEvent.click(view.getByTestId('diag-log-nav-nav_page_01'))
      await waitFor(() => assert.ok(view.queryByTestId('diag-tab-e2e-traces')))
      assert.equal(view.getByTestId('diag-e2e-inspector-nav-id').textContent, 'nav_page_01')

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

  it('streams 0ms live window.__BIU_PERF__.subscribeRouteTraces updates, supports Pause/Freeze (+N new), Clear View + Restore All, and Companion Split', async () => {
    const now = 1_760_000_000_000
    let liveRoutes: ClientRouteTraceSample[] = []
    const listeners = new Set<() => void>()
    const clearSpy = vi.fn(() => {
      liveRoutes = []
    })

    ;(window as PerfWin).__BIU_PERF__ = {
      routeTraces: () => liveRoutes,
      subscribeRouteTraces: (cb) => {
        listeners.add(cb)
        return () => {
          listeners.delete(cb)
        }
      },
      clearRouteTraces: clearSpy,
    }

    const emitLivePush = () => {
      for (const fn of listeners) fn()
    }

    const view = render(<DiagnosticsE2eTracesTab snapshot={makeE2eSnapshot()} />)
    assert.ok(view.getByTestId('diag-e2e-route-item-nav_page_01'))
    assert.equal(view.queryByTestId('diag-e2e-route-item-nav_zero_ms_01'), null)

    // 1. 0ms Live Push: pushing a route transition into __BIU_PERF__ updates the waterfall immediately
    act(() => {
      liveRoutes = [
        {
          navId: 'nav_zero_ms_01',
          route: '/w/:id/channels/:id',
          rawPath: '/w/ws_alpha/channels/ch_9',
          trigger: 'push',
          startedAt: now - 200,
          durationMs: 64,
          fetchCount: 1,
          errorCount: 0,
        },
      ]
      emitLivePush()
    })
    assert.ok(view.getByTestId('diag-e2e-route-item-nav_zero_ms_01'))

    // 2. Pause & Freeze: freezes current snapshot while counting incoming new traces
    fireEvent.click(view.getByTestId('diag-e2e-record-toggle'))
    assert.equal(view.getByTestId('diag-e2e-record-toggle').getAttribute('aria-pressed'), 'true')

    act(() => {
      liveRoutes = [
        {
          navId: 'nav_while_paused_02',
          route: '/w/:id/search',
          trigger: 'action',
          startedAt: now - 50,
          durationMs: 118,
          fetchCount: 2,
          errorCount: 0,
        },
        ...liveRoutes,
      ]
      emitLivePush()
    })

    // List stays frozen (nav_while_paused_02 NOT rendered yet), while toggle badge shows (+1)
    assert.equal(view.queryByTestId('diag-e2e-route-item-nav_while_paused_02'), null)
    assert.match(view.getByTestId('diag-e2e-record-toggle').textContent ?? '', /\+1/)

    // Resuming immediately unfreezes and reveals nav_while_paused_02
    fireEvent.click(view.getByTestId('diag-e2e-record-toggle'))
    assert.ok(view.getByTestId('diag-e2e-route-item-nav_while_paused_02'))

    // 3. Clear View sets watermark, calls __BIU_PERF__.clearRouteTraces(), shows Restore All, and lets post-clear traces appear
    fireEvent.click(view.getByTestId('diag-e2e-clear-session'))
    assert.equal(clearSpy.mock.calls.length, 1)
    assert.ok(view.getByTestId('diag-e2e-empty'))
    assert.ok(view.getByTestId('diag-e2e-restore-session'))

    // Fresh interaction after Clear View appears cleanly on the clean slate
    act(() => {
      liveRoutes = [
        {
          navId: 'nav_fresh_after_clear',
          route: '/w/:id/inbox',
          trigger: 'push',
          startedAt: now + 500,
          durationMs: 45,
          fetchCount: 1,
          errorCount: 0,
        },
      ]
      emitLivePush()
    })
    assert.ok(view.getByTestId('diag-e2e-route-item-nav_fresh_after_clear'))
    assert.equal(view.queryByTestId('diag-e2e-route-item-nav_page_01'), null)

    // Clicking Restore All brings back historical pre-clear entries
    fireEvent.click(view.getByTestId('diag-e2e-restore-session'))
    assert.ok(view.getByTestId('diag-e2e-route-item-nav_page_01'))

    // 4. Companion Split button emits biu:open-observability-tab with split: 'right'
    const splitEvents: unknown[] = []
    const onOpenEvent = (ev: Event) => splitEvents.push((ev as CustomEvent).detail)
    window.addEventListener('biu:open-observability-tab', onOpenEvent)
    try {
      fireEvent.click(view.getByTestId('diag-e2e-split-right-btn'))
      assert.deepEqual(splitEvents, [{ tab: 'e2e-traces', split: 'right' }])
    } finally {
      window.removeEventListener('biu:open-observability-tab', onOpenEvent)
    }
  })

  it('renders Route Health Matrix with sortable columns and click-to-filter, plus Mini Phase Breakdown sparkbars and Critical Path highlighting', () => {
    const now = 1_760_000_000_000
    const snap = makeE2eSnapshot({
      routeTraces: [
        ...(makeE2eSnapshot().routeTraces ?? []),
        {
          navId: 'nav_fast_02',
          route: '/s/:id',
          rawPath: '/s/doc_1',
          trigger: 'initial',
          startedAt: now - 2000,
          durationMs: 80,
          fetchCount: 1,
          errorCount: 0,
        },
        {
          navId: 'nav_fast_03',
          route: '/s/:id',
          rawPath: '/s/doc_2',
          trigger: 'push',
          startedAt: now - 1000,
          durationMs: 110,
          fetchCount: 1,
          errorCount: 0,
        },
      ],
    })

    const view = render(<DiagnosticsE2eTracesTab snapshot={snap} />)

    // Every entry card renders a Mini Phase Breakdown sparkbar
    const sparkbars = view.getAllByTestId('diag-e2e-mini-breakdown')
    assert.ok(sparkbars.length >= 4)
    const pageItem = view.getByTestId('diag-e2e-route-item-nav_page_01')
    assert.ok(pageItem.querySelector('[data-phase="sql"]'))
    assert.ok(pageItem.querySelector('[data-phase="llm-mcp"]'))

    // Toggle Route Health Matrix open
    assert.equal(view.queryByTestId('diag-e2e-route-matrix'), null)
    fireEvent.click(view.getByTestId('diag-e2e-matrix-toggle'))
    const matrix = view.getByTestId('diag-e2e-route-matrix')
    assert.ok(matrix)

    // Default sorted by P95 desc -> /w/:id/pages/:id (420ms, 100% error rate) first, /s/:id (2 hits) second
    const initialRows = Array.from(matrix.querySelectorAll('tbody tr'))
    assert.equal(initialRows.length, 2)
    assert.match(initialRows[0]?.textContent ?? '', /\/w\/:id\/pages\/:id/)
    assert.match(initialRows[0]?.textContent ?? '', /100\.0%/)

    // Sort by Hits desc -> /s/:id (2 hits) moves first
    fireEvent.click(view.getByTestId('diag-e2e-matrix-sort-hits'))
    const hitsRows = Array.from(matrix.querySelectorAll('tbody tr'))
    assert.match(hitsRows[0]?.textContent ?? '', /\/s\/:id/)

    // Clicking /s/:id row filters the E2E trace list to /s/:id
    fireEvent.click(view.getByTestId('diag-e2e-matrix-row-/s/:id'))
    assert.ok(view.queryByTestId('diag-e2e-route-item-nav_fast_02'))
    assert.equal(view.queryByTestId('diag-e2e-route-item-nav_page_01'), null)

    // Clicking /s/:id row again clears the route filter
    fireEvent.click(view.getByTestId('diag-e2e-matrix-row-/s/:id'))
    assert.ok(view.queryByTestId('diag-e2e-route-item-nav_page_01'))

    // Select nav_page_01 and toggle Critical Path highlighting
    fireEvent.click(view.getByTestId('diag-e2e-route-item-nav_page_01'))
    const critResult = computeCriticalPath([
      { key: 'f0', startOffsetMs: 12, durationMs: 85, spans: [{ spanId: 's0', kind: 'sql', name: 'q0', startOffsetMs: 6, durationMs: 44, status: 'ok' }] },
      { key: 'f1', startOffsetMs: 95, durationMs: 315, spans: [{ spanId: 's1', kind: 'sql', name: 'q1', startOffsetMs: 15, durationMs: 215, status: 'error' }] },
      { key: 'f_side', startOffsetMs: 20, durationMs: 18, spans: [] },
    ])
    assert.ok(critResult.criticalFetchKeys.has('f1'))
    assert.ok(critResult.criticalFetchKeys.has('f0'))
    assert.equal(critResult.criticalFetchKeys.has('f_side'), false)
    assert.ok(critResult.criticalSpanIds.has('s1'))

    fireEvent.click(view.getByTestId('diag-e2e-critical-path-toggle'))
    assert.equal(view.getByTestId('diag-e2e-fetch-row-1').getAttribute('data-critical'), 'true')
    assert.equal(view.getByTestId('diag-e2e-span-sp_sql_err').getAttribute('data-critical'), 'true')
    // Async non-blocking agent row dims when Critical Path is enabled
    assert.ok(view.getByTestId('diag-e2e-agent-tr_agent_turn_1').classList.contains('is-dimmed'))
  })

  it('supports ruler pointer-drag Brush Zoom ([zoomStartMs, zoomEndMs]), Reset Zoom, Hover Crosshair, Splitter resize, and Keyboard navigation', () => {
    // Pure zoom geometry verification
    assert.deepEqual(clampZoomWindow(50, 52, 400, 5), { startMs: 48.5, endMs: 53.5 })
    assert.deepEqual(computeZoomedBarStyle(60, 30, 45, 120), { left: '20.00%', width: '40.00%' })

    const view = render(<DiagnosticsE2eTracesTab snapshot={makeE2eSnapshot()} />)
    fireEvent.click(view.getByTestId('diag-e2e-route-item-nav_page_01'))

    const ruler = view.getByTestId('diag-e2e-ruler')
    const ticks = ruler.querySelector('.biu-diag-gantt-ticks') as HTMLElement
    vi.spyOn(ticks, 'getBoundingClientRect').mockReturnValue({
      x: 100,
      y: 0,
      left: 100,
      right: 500,
      top: 0,
      bottom: 24,
      width: 400,
      height: 24,
      toJSON: () => ({}),
    })

    // Before zoom: fetch-row-0 starts at 12ms on a ~1040ms timeline -> left ~1.15%
    const fetch0Bar = view.getByTestId('diag-e2e-fetch-row-0').querySelector('.biu-diag-gantt-bar') as HTMLElement
    const initialLeft = fetch0Bar.style.left

    // Drag horizontally on ruler from 10% (140px) to 50% (300px)
    fireEvent.pointerDown(ruler, { clientX: 140, button: 0, pointerId: 1 })
    fireEvent.pointerMove(ruler, { clientX: 300, pointerId: 1 })
    assert.ok(view.getByTestId('diag-e2e-brush-overlay'))
    fireEvent.pointerUp(ruler, { clientX: 300, pointerId: 1 })

    // Zoom range pill & Reset Zoom button appear, and bar position recalculates into the zoomed window
    assert.ok(view.getByTestId('diag-e2e-zoom-pill'))
    assert.ok(view.getByTestId('diag-e2e-zoom-reset'))
    assert.notEqual(fetch0Bar.style.left, initialLeft)

    // Hover crosshair + floating bar tooltip
    fireEvent.mouseMove(ruler, { clientX: 220 })
    assert.ok(view.getByTestId('diag-e2e-crosshair'))
    assert.ok(view.getByTestId('diag-e2e-crosshair-pill'))
    fireEvent.mouseEnter(view.getByTestId('diag-e2e-fetch-row-1'))
    assert.ok(view.getByTestId('diag-e2e-hover-tooltip'))

    // Escape key: 1st Escape clears active zoom; 2nd Escape collapses inspector drawer
    const root = view.getByTestId('diag-tab-e2e-traces')
    fireEvent.keyDown(root, { key: 'Escape' })
    assert.equal(view.queryByTestId('diag-e2e-zoom-reset'), null)
    assert.equal(fetch0Bar.style.left, initialLeft)

    assert.ok(view.queryByTestId('diag-e2e-inspector'))
    fireEvent.keyDown(root, { key: 'Escape' })
    assert.equal(view.queryByTestId('diag-e2e-inspector'), null)
    // Re-open inspector via header button
    fireEvent.click(view.getByTestId('diag-e2e-inspector-open'))
    assert.ok(view.getByTestId('diag-e2e-inspector'))

    // ArrowDown / ArrowUp steps through entries
    fireEvent.keyDown(root, { key: 'ArrowDown' })
    assert.ok(view.getByTestId('diag-e2e-unlinked-item-tr_direct_cron').classList.contains('is-selected'))
    fireEvent.keyDown(root, { key: 'ArrowUp' })
    assert.ok(view.getByTestId('diag-e2e-route-item-nav_page_01').classList.contains('is-selected'))

    // Left-pane pointer-drag splitter clamps to [220, 480]
    const splitter = view.getByTestId('diag-e2e-splitter-left')
    fireEvent.pointerDown(splitter, { clientX: 310, pointerId: 2 })
    fireEvent.pointerMove(splitter, { clientX: 410, pointerId: 2 })
    fireEvent.pointerUp(splitter, { clientX: 410, pointerId: 2 })
    assert.equal(view.getByTestId('diag-e2e-list').getAttribute('data-left-width'), '410')
  })

  it('renders SQL syntax highlighting & inline EXPLAIN QUERY PLAN in SQL span inspector and supports initialSqlFilter', async () => {
    const origFetch = globalThis.fetch
    const explainCalls: Array<{ sql: string; workspaceId?: string }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/ops/sql/explain') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { sql: string; workspaceId?: string }
        explainCalls.push(body)
        return new Response(
          JSON.stringify({
            normalizedSql: body.sql,
            preparedSql: 'SELECT * FROM pages WHERE id = NULL',
            steps: [
              {
                id: 3,
                parent: 0,
                detail: 'SEARCH pages USING PRIMARY KEY (id=?)',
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
      const onClearSqlSpy = vi.fn()
      const view = render(
        <DiagnosticsE2eTracesTab
          snapshot={makeE2eSnapshot()}
          initialSqlFilter="SELECT * FROM pages WHERE id = ?"
          onClearInitialSqlFilter={onClearSqlSpy}
        />,
      )

      // initialSqlFilter pre-filters entries to nav_page_01 (hiding tr_direct_cron which queries sync_cursor)
      assert.ok(view.getByTestId('diag-e2e-sql-filter-pill'))
      assert.ok(view.queryByTestId('diag-e2e-route-item-nav_page_01'))
      assert.equal(view.queryByTestId('diag-e2e-unlinked-item-tr_direct_cron'), null)

      // Clearing SQL filter pill invokes onClearInitialSqlFilter and restores all entries
      fireEvent.click(view.getByTestId('diag-e2e-clear-sql-filter'))
      assert.equal(onClearSqlSpy.mock.calls.length, 1)
      assert.ok(view.queryByTestId('diag-e2e-unlinked-item-tr_direct_cron'))

      // Click SQL span sp_sql_1 -> renders SqlHighlightedCode + SqlExplainPlanBox + Filter Traces button
      fireEvent.click(view.getByTestId('diag-e2e-route-item-nav_page_01'))
      fireEvent.click(view.getByTestId('diag-e2e-span-sp_sql_1'))

      const sqlCode = view.getByTestId('diag-e2e-inspector-span-name')
      assert.ok(sqlCode.querySelector('.biu-sql-kw'), 'SQL keywords should be syntax-highlighted')
      assert.ok(sqlCode.querySelector('.biu-sql-ph'), 'SQL ? placeholder should be syntax-highlighted')
      assert.ok(view.getByTestId('diag-e2e-inspector-share'))

      // Run inline EXPLAIN QUERY PLAN inside the waterfall inspector
      fireEvent.click(view.getByTestId('diag-sql-explain-btn'))
      await waitFor(() => assert.ok(view.queryByTestId('diag-sql-plan-steps')))
      assert.equal(explainCalls.length, 1)
      assert.equal(explainCalls[0]?.workspaceId, 'ws_alpha')
      assert.match(view.getByTestId('diag-sql-plan-step-3').textContent ?? '', /SEARCH pages USING PRIMARY KEY/)

      // Click "筛选含此 SQL 的全部链路" inside inspector -> activates SQL filter
      fireEvent.click(view.getByTestId('diag-e2e-filter-this-sql'))
      assert.ok(view.getByTestId('diag-e2e-sql-filter-pill'))
      assert.equal(view.queryByTestId('diag-e2e-unlinked-item-tr_direct_cron'), null)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('computes realistic effective duration/offsets without squashing waterfall bars and renders per-navigation Avg/Max SQL in Route Aggregation table', async () => {
    const now = 1_760_000_000_000
    const routeTraces: ClientRouteTraceSample[] = [
      {
        navId: 'nav_premature_01',
        route: '/w/:id/pages/:id',
        rawPath: '/w/ws_1/pages/pg_1',
        trigger: 'push',
        startedAt: now - 5_000,
        durationMs: 2, // Prematurely settled on client before +320ms lazy fetch
        fetchCount: 0,
        errorCount: 0,
      },
      {
        navId: 'nav_visit_02',
        route: '/w/:id/pages/:id',
        rawPath: '/w/ws_1/pages/pg_2',
        trigger: 'push',
        startedAt: now - 3_000,
        durationMs: 120,
        fetchCount: 1,
        errorCount: 0,
        fetches: [
          {
            traceId: 'tr_trailing_span',
            method: 'GET',
            path: '/api/db/read',
            status: 200,
            startOffsetMs: 15,
            durationMs: 60,
          },
        ],
      },
      {
        navId: 'nav_visit_03',
        route: '/w/:id/pages/:id',
        rawPath: '/w/ws_1/pages/pg_3',
        trigger: 'push',
        startedAt: now - 1_000,
        durationMs: 180,
        fetchCount: 1,
        errorCount: 0,
        fetches: [
          {
            traceId: 'tr_heavy_sql',
            method: 'GET',
            path: '/api/db/list',
            status: 200,
            startOffsetMs: 10,
            durationMs: 160,
          },
        ],
      },
    ]

    const snapshot = makeE2eSnapshot({
      routeTraces,
      recentTraces: [
        {
          traceId: 'tr_delayed_320',
          parentTraceId: 'nav_premature_01',
          clientRoute: '/w/:id/pages/:id',
          kind: 'http',
          ts: now - 5_000 + 320,
          method: 'GET',
          pattern: '/api/db/read',
          status: 200,
          workspaceId: 'ws_1',
          totalMs: 85,
          authMs: 2,
          sqlMs: 18,
          sqlCount: 4,
          compressMs: 1,
          nPlusOne: false,
          topSql: [],
        },
        {
          traceId: 'tr_trailing_span',
          parentTraceId: 'nav_visit_02',
          clientRoute: '/w/:id/pages/:id',
          kind: 'http',
          ts: now - 3_000 + 15,
          method: 'GET',
          pattern: '/api/db/read',
          status: 200,
          workspaceId: 'ws_1',
          totalMs: 65,
          authMs: 2,
          sqlMs: 40,
          sqlCount: 10,
          compressMs: 1,
          nPlusOne: false,
          topSql: [],
          spans: [
            {
              spanId: 'sp_trailing_flush',
              kind: 'storage',
              name: 'async.audit_flush',
              startOffsetMs: 45,
              durationMs: 195, // Extends to 45 + 195 = 240ms (> 60ms fetch & > 120ms rt.durationMs)
              status: 'ok',
            },
          ],
        },
        {
          traceId: 'tr_far_late_poll',
          parentTraceId: 'nav_visit_02',
          clientRoute: '/w/:id/pages/:id',
          kind: 'http',
          ts: now - 3_000 + 3_400, // Far-delayed post-settle poll (+3.4s)
          method: 'GET',
          pattern: '/api/agents/:id/inbox',
          status: 200,
          workspaceId: 'ws_1',
          totalMs: 30,
          authMs: 1,
          sqlMs: 2,
          sqlCount: 0,
          compressMs: 0,
          nPlusOne: false,
          topSql: [],
        },
        {
          traceId: 'tr_heavy_sql',
          parentTraceId: 'nav_visit_03',
          clientRoute: '/w/:id/pages/:id',
          kind: 'http',
          ts: now - 1_000 + 10,
          method: 'GET',
          pattern: '/api/db/list',
          status: 200,
          workspaceId: 'ws_1',
          totalMs: 155,
          authMs: 3,
          sqlMs: 110,
          sqlCount: 22,
          compressMs: 4,
          nPlusOne: true,
          topSql: [],
        },
      ],
      slowTraces: [],
      rum: { totalSamples: 0, metrics: {}, byRoute: [] },
      recentLogs: [],
      clientErrors: [],
    })

    const dataset = buildE2eDataset(
      snapshot.routeTraces ?? [],
      snapshot.recentTraces ?? [],
      snapshot.recentLogs ?? [],
      snapshot.clientErrors ?? [],
    )
    const entry1 = dataset.entries.find((e) => e.navId === 'nav_premature_01')!
    assert.ok(entry1)
    // Realistic +320ms offset preserved (NOT clamped to max(2, 85) = 85ms) and effective duration expanded to 320 + 85 = 405ms
    assert.equal(entry1.fetchRows[0]?.fetch.startOffsetMs, 320)
    assert.equal(entry1.durationMs, 405)

    const entry2 = dataset.entries.find((e) => e.navId === 'nav_visit_02')!
    assert.ok(entry2)
    // Trailing internal span (15 + 45 + 195 = 255ms) expands effective duration to 255ms, while +3400ms late poll is marked trailingAsync so it doesn't blow up entry2.durationMs to 3430ms
    assert.equal(entry2.fetchRows[0]?.effectiveDurationMs, 240)
    assert.equal(entry2.fetchRows[1]?.trailingAsync, true)
    assert.equal(entry2.durationMs, 255)

    // Primary bar width on 255ms timeline is ~94% (never squashed to 1.5%), and far-trailing +3400ms group maps cleanly onto [65%..100%] (35% width, never squashed to 1.5%)
    const primaryBar = computeBarStyle(15, 240, 255)
    assert.ok(Number.parseFloat(primaryBar.width) > 85)
    const trailingGroup = computeGroupBarLayout(3_400, 30, 255)
    assert.equal(trailingGroup.overflowed, true)
    assert.equal(trailingGroup.parentStyle.left, '65.00%')
    assert.equal(trailingGroup.parentStyle.width, '35.00%')
    const trailingChild = trailingGroup.childStyle(5, 15)
    assert.ok(Number.parseFloat(trailingChild.width) >= 15)

    // Route Aggregation across 3 visits (SQL counts: 4, 10, 22 -> Avg = 12, Max = 22, Total = 36)
    const agg = buildE2eRouteAggregations(dataset.entries)
    assert.equal(agg.length, 1)
    assert.equal(agg[0]?.route, '/w/:id/pages/:id')
    assert.equal(agg[0]?.visits, 3)
    assert.equal(agg[0]?.avgSqlPerNav, 12)
    assert.equal(agg[0]?.maxSqlPerNav, 22)
    assert.equal(agg[0]?.totalSqlCount, 36)

    // Render UI and verify Route Aggregation Summary Table displays Avg SQL / Max SQL per nav clearly
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(snapshot), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      const view = render(<ObservabilityWorkbenchTab paneId="observability" active={true} />)
      await waitFor(() => assert.ok(view.queryByTestId('diag-e2e-route-summary-table')))
      assert.equal(view.getByTestId('diag-e2e-route-avg-sql-/w/:id/pages/:id').textContent, '12')
      assert.equal(view.getByTestId('diag-e2e-route-max-sql-/w/:id/pages/:id').textContent, '22')
      assert.match(view.getByTestId('diag-e2e-route-total-sql-/w/:id/pages/:id').textContent ?? '', /\(36\)/)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
