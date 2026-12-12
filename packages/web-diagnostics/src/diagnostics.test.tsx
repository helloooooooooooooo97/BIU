import assert from 'node:assert/strict'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { removeStorageKey } from '@biu/web-client/client-storage'
import { clientLog, resetClientLogs } from '@biu/web-client/event-log'
import {
  recordPerfSample,
  recordWebVital,
  resetPerfRum,
  startPerfRum,
  stopPerfRum,
} from '@biu/web-client/perf-rum'
import {
  ObservabilityWorkbenchTab,
  ShellSettingsDiagnostics,
  consumePendingObservabilityTarget,
  stashPendingObservabilityTarget,
} from './index.tsx'
import { formatBytes, formatCls, formatMs, formatUptime, type DiagnosticsSnapshot } from './types.ts'

function makeSnapshot(overrides: Partial<DiagnosticsSnapshot> = {}): DiagnosticsSnapshot {
  const now = 1_760_000_000_000
  return {
    ts: now,
    window: '15m',
    health: 'degraded',
    healthReasons: ['Event Loop P95 > 40ms', '发现 N+1 SQL 慢请求'],
    runtime: {
      profile: 'cloud-api',
      nodeVersion: 'v22.17.1',
      pid: 4242,
      uptimeSec: 7540,
      uvThreadpoolSize: 16,
      eventLoop: { p50Ms: 4.2, p95Ms: 48.6, p99Ms: 92.1, maxMs: 164.5 },
      libuvQueueMs: { latest: 3.1, p95: 9.4, max: 22.8 },
      memory: {
        rssBytes: 512 * 1024 * 1024,
        heapUsedBytes: 240 * 1024 * 1024,
        heapTotalBytes: 320 * 1024 * 1024,
        externalBytes: 18 * 1024 * 1024,
        arrayBuffersBytes: 6 * 1024 * 1024,
      },
      gc: {
        count: 34,
        totalPauseMs: 142.4,
        maxPauseMs: 28.5,
        byKind: { minor: { count: 29, totalMs: 60.2 }, major: { count: 5, totalMs: 82.2 } },
      },
      cpu: { userMs: 18_420, systemMs: 3_110 },
      dbFiles: {
        biuBytes: 120 * 1024 * 1024,
        biuWalBytes: 14 * 1024 * 1024,
        eventsBytes: 64 * 1024 * 1024,
        eventsWalBytes: 4 * 1024 * 1024,
        poolConnections: 6,
        poolRefs: 18,
      },
    },
    timeseries: [
      {
        ts: now - 60_000,
        elP95Ms: 18.2,
        elMaxMs: 42.0,
        libuvMs: 2.1,
        heapUsedMb: 210,
        rssMb: 480,
        httpRps: 54.2,
        httpP95Ms: 62.5,
        wsConnections: 140,
        sqlQps: 310,
        activeAgents: 12,
      },
      {
        ts: now - 30_000,
        elP95Ms: 32.5,
        elMaxMs: 98.4,
        libuvMs: 5.4,
        heapUsedMb: 225,
        rssMb: 496,
        httpRps: 78.6,
        httpP95Ms: 112.0,
        wsConnections: 165,
        sqlQps: 420,
        activeAgents: 16,
      },
      {
        ts: now,
        elP95Ms: 48.6,
        elMaxMs: 164.5,
        libuvMs: 3.1,
        heapUsedMb: 240,
        rssMb: 512,
        httpRps: 92.4,
        httpP95Ms: 148.2,
        wsConnections: 188,
        sqlQps: 505,
        activeAgents: 19,
      },
    ],
    http: {
      totalRequests: 14_230,
      inFlight: 7,
      error4xx: 31,
      error5xx: 2,
      p50Ms: 14.5,
      p95Ms: 148.2,
      p99Ms: 310.4,
      routes: [
        {
          method: 'GET',
          pattern: '/api/db/list',
          count: 4200,
          errors: 1,
          p50Ms: 12.1,
          p95Ms: 138.4,
          p99Ms: 280.2,
          maxMs: 612.0,
        },
        {
          method: 'POST',
          pattern: '/api/agents/:id/send',
          count: 980,
          errors: 2,
          p50Ms: 24.0,
          p95Ms: 220.5,
          p99Ms: 410.0,
          maxMs: 890.0,
        },
      ],
    },
    ws: {
      connections: 188,
      broadcastFrames: 82_400,
      droppedFrames: 4,
      kickedSlowClients: 1,
      maxBufferedBytes: 512 * 1024,
      lastSweepMs: 2.4,
    },
    sqlite: {
      totalQueries: 195_000,
      slowQueryCount: 41,
      busyCount: 3,
      txCount: 8420,
      txMaxMs: 122.4,
      txP95Ms: 26.8,
      activeSql: 'SELECT * FROM records WHERE workspace_id = ? ORDER BY updated_at DESC',
      topSlowSql: [
        {
          fingerprint: 'SELECT * FROM records WHERE workspace_id = ? AND collection = ?',
          count: 120,
          totalMs: 4800,
          avgMs: 40,
          p95Ms: 95,
          maxMs: 210,
          busyCount: 2,
          lastRoute: 'GET /api/db/list',
          lastSeenAt: now - 1000,
        },
        {
          fingerprint: 'UPDATE sessions SET meta = ? WHERE id = ?',
          count: 350,
          totalMs: 2600,
          avgMs: 7.4,
          p95Ms: 32,
          maxMs: 480,
          busyCount: 1,
          lastRoute: 'POST /api/agents/:id/send',
          lastSeenAt: now - 2000,
        },
      ],
    },
    agentAndRuntime: {
      activeAgents: 19,
      activeSubagents: 6,
      queuedInbox: 3,
      sessionCacheEntries: 42,
      sessionCacheBytes: 28 * 1024 * 1024,
      llm: { requests: 610, errors: 4, timeouts: 1, ttftP50Ms: 620, ttftP95Ms: 1840 },
      subprocess: { active: 4, limit: 16, queued: 1, queueWaitP95Ms: 42.3 },
      jobs: { active: 3, retained: 48 },
      webCurl: { active: 2, queued: 0, timeouts: 1 },
      mcp: { connections: 5, calls: 215, errors: 2 },
    },
    slowTraces: [
      {
        traceId: 'tr_slow_001',
        ts: now - 5000,
        method: 'GET',
        pattern: '/api/db/list',
        status: 200,
        workspaceId: 'ws_alpha',
        totalMs: 462.5,
        authMs: 18.2,
        sqlMs: 340.0,
        sqlCount: 44,
        compressMs: 24.3,
        nPlusOne: true,
        topSql: [
          { fingerprint: 'SELECT * FROM records WHERE workspace_id = ?', durationMs: 182.4 },
          { fingerprint: 'SELECT * FROM attachments WHERE page_id = ?', durationMs: 98.1 },
        ],
      },
    ],
    stallSnapshots: [
      {
        ts: now - 12_000,
        lagMs: 285.4,
        activeSql: 'BEGIN IMMEDIATE; UPDATE attachments SET status = ? WHERE id IN (?)',
        inFlightCount: 14,
        inFlightRoutes: ['POST /api/pages/:id', 'GET /api/db/list'],
        heapUsedMb: 238.5,
        activeAgents: 18,
        subprocessActive: 4,
      },
    ],
    hotWorkspaces: [
      {
        workspaceId: 'ws_alpha',
        httpRequests: 6120,
        sqlCount: 84_200,
        sqlTotalMs: 12_450,
        wsBroadcasts: 31_000,
        activeAgents: 9,
      },
      {
        workspaceId: 'ws_beta',
        httpRequests: 2410,
        sqlCount: 22_000,
        sqlTotalMs: 3_120,
        wsBroadcasts: 9_400,
        activeAgents: 4,
      },
    ],
    caches: [
      { name: 'sql.fingerprint', size: 1840, maxSize: 2048, utilization: 0.898 },
      { name: 'auth.tokenCache', size: 320, maxSize: 1024, utilization: 0.3125 },
    ],
    profiler: {
      cpuProfiling: false,
      heapSpaces: [
        {
          name: 'old_space',
          usedBytes: 180 * 1024 * 1024,
          sizeBytes: 240 * 1024 * 1024,
          availableBytes: 60 * 1024 * 1024,
        },
        {
          name: 'new_space',
          usedBytes: 12 * 1024 * 1024,
          sizeBytes: 32 * 1024 * 1024,
          availableBytes: 20 * 1024 * 1024,
        },
      ],
    },
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
  consumePendingObservabilityTarget()
  removeStorageKey('biu.diagnostics.window')
  removeStorageKey('biu.diagnostics.refreshMs')
  resetClientLogs()
  stopPerfRum()
  resetPerfRum()
  vi.restoreAllMocks()
})

describe('diagnostics formatting helpers', () => {
  it('formats durations, byte sizes, and uptime cleanly', () => {
    assert.equal(formatMs(4.25), '4.25ms')
    assert.equal(formatMs(48.6), '48.6ms')
    assert.equal(formatMs(1840), '1.84s')
    assert.equal(formatBytes(512), '512 B')
    assert.equal(formatBytes(2048), '2.0 KB')
    assert.equal(formatBytes(240 * 1024 * 1024), '240.0 MB')
    assert.equal(formatUptime(7540), '2h 5m')
    assert.equal(formatUptime(90061), '1d 1h 1m')
    assert.equal(formatCls(0.042), '0.042')
    assert.equal(formatCls(0), '0.000')
    assert.equal(formatCls(undefined), '—')
  })
})

describe('ShellSettingsDiagnostics', () => {
  it('renders KPIs, health reasons, runtime badges, charts, and switches across all 5 sub-tabs', async () => {
    const calls: string[] = []
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.startsWith('/api/ops/diagnostics?window=')) {
        const win = url.includes('window=60m') ? '60m' : url.includes('window=5m') ? '5m' : '15m'
        return new Response(JSON.stringify(makeSnapshot({ window: win })), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch

    try {
      const view = render(<ShellSettingsDiagnostics />)
      await waitFor(() => {
        assert.ok(view.queryByTestId('diag-health-badge'))
      })

      // Health badge + reasons + runtime badges + charts
      assert.equal(view.getByTestId('diag-health-badge').textContent, '轻度延迟')
      assert.match(view.getByTestId('diag-health-reasons').textContent ?? '', /Event Loop P95 > 40ms/)
      const badgesText = view.getByTestId('diag-runtime-badges').textContent ?? ''
      assert.match(badgesText, /cloud-api/)
      assert.match(badgesText, /v22\.17\.1/)
      assert.match(badgesText, /4242/)
      assert.match(badgesText, /16/)
      assert.ok(view.getByTestId('diag-chart-eventloop').querySelector('svg'))
      assert.ok(view.getByTestId('diag-chart-memory').querySelector('svg'))
      assert.match(view.getByTestId('diag-kpi-http').textContent ?? '', /92\.4 req\/s/)
      assert.match(view.getByTestId('diag-kpi-ws').textContent ?? '', /188 连接/)
      assert.match(view.getByTestId('diag-kpi-sqlite').textContent ?? '', /BUSY 3/)

      // Switch time window to 60m -> triggers new diagnostics fetch
      fireEvent.click(view.getByTestId('diag-window-60m'))
      await waitFor(() => {
        assert.ok(calls.some((u) => u.includes('/api/ops/diagnostics?window=60m')))
      })

      // Tab 2: 慢 SQL (filter & sort)
      fireEvent.click(view.getByTestId('diag-tab-btn-slow-sql'))
      assert.ok(view.getByTestId('diag-tab-slow-sql'))
      assert.ok(view.getByTestId('diag-active-sql'))
      const initialRows = Array.from(view.getByTestId('diag-slow-sql-table').querySelectorAll('tbody tr'))
      assert.equal(initialRows.length, 2)
      assert.match(initialRows[0]?.textContent ?? '', /SELECT \* FROM records/)

      // Sort by maxMs -> UPDATE sessions (480ms) comes first
      fireEvent.click(view.getByTestId('diag-sql-sort-maxMs'))
      const maxSortedRows = Array.from(view.getByTestId('diag-slow-sql-table').querySelectorAll('tbody tr'))
      assert.match(maxSortedRows[0]?.textContent ?? '', /UPDATE sessions/)

      // Filter by route/sql
      fireEvent.change(view.getByTestId('diag-sql-filter'), { target: { value: 'records' } })
      const filteredRows = Array.from(view.getByTestId('diag-slow-sql-table').querySelectorAll('tbody tr'))
      assert.equal(filteredRows.length, 1)

      // Manual refresh button & auto-refresh selector
      const callsBeforeRefresh = calls.filter((u) => u.startsWith('/api/ops/diagnostics?window=')).length
      fireEvent.click(view.getByTestId('diag-refresh-2000'))
      fireEvent.click(view.getByTestId('diag-refresh-0'))
      fireEvent.click(view.getByTestId('diag-manual-refresh-btn'))
      await waitFor(() => {
        assert.ok(calls.filter((u) => u.startsWith('/api/ops/diagnostics?window=')).length > callsBeforeRefresh)
      })

      // Tab 3: 慢请求 & N+1 (expandable waterfall)
      fireEvent.click(view.getByTestId('diag-tab-btn-slow-traces'))
      assert.ok(view.getByTestId('diag-tab-slow-traces'))
      assert.ok(view.getByTestId('diag-n-plus-one-badge'))
      const traceHead = view.getByTestId('diag-trace-tr_slow_001').querySelector('button')
      assert.ok(traceHead)
      fireEvent.click(traceHead)
      assert.ok(view.getByTestId('diag-trace-detail-tr_slow_001'))
      assert.match(view.getByTestId('diag-trace-detail-tr_slow_001').textContent ?? '', /SELECT \* FROM attachments/)

      // Tab 4: 卡顿 & 租户
      fireEvent.click(view.getByTestId('diag-tab-btn-stalls-tenants'))
      assert.ok(view.getByTestId('diag-tab-stalls-tenants'))
      assert.match(view.getByTestId('diag-stall-timeline').textContent ?? '', /285ms/)
      assert.match(view.getByTestId('diag-hot-workspaces-table').textContent ?? '', /ws_alpha/)

      // Tab 5: 缓存 & 堆空间
      fireEvent.click(view.getByTestId('diag-tab-btn-caches-heap'))
      assert.ok(view.getByTestId('diag-tab-caches-heap'))
      assert.match(view.getByTestId('diag-caches-grid').textContent ?? '', /sql\.fingerprint/)
      assert.match(view.getByTestId('diag-heap-spaces-table').textContent ?? '', /old_space/)
      assert.match(view.getByTestId('diag-db-files-grid').textContent ?? '', /120\.0 MB/)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('supports X-Trace-Id lookup (200 found and 404 not found)', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/ops/diagnostics')) {
        return new Response(JSON.stringify(makeSnapshot()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/api/ops/traces/tr_found_99')) {
        return new Response(
          JSON.stringify({
            trace: {
              traceId: 'tr_found_99',
              ts: 1_760_000_000_000,
              method: 'POST',
              pattern: '/api/pages/:id',
              status: 500,
              workspaceId: 'ws_prod',
              totalMs: 810.0,
              authMs: 12.0,
              sqlMs: 620.0,
              sqlCount: 52,
              compressMs: 18.0,
              nPlusOne: true,
              topSql: [{ fingerprint: 'UPDATE pages SET body = ? WHERE id = ?', durationMs: 410.0 }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/ops/traces/tr_missing')) {
        return new Response(JSON.stringify({ error: 'Trace 不存在' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), { status: 404 })
    }) as unknown as typeof fetch

    try {
      const view = render(<ShellSettingsDiagnostics />)
      await waitFor(() => assert.ok(view.queryByTestId('diag-tab-btn-slow-traces')))
      fireEvent.click(view.getByTestId('diag-tab-btn-slow-traces'))

      fireEvent.change(view.getByTestId('diag-trace-search-input'), { target: { value: 'tr_found_99' } })
      fireEvent.click(view.getByTestId('diag-trace-search-submit'))

      await waitFor(() => {
        assert.ok(view.queryByTestId('diag-trace-lookup-result'))
      })
      assert.match(view.getByTestId('diag-trace-lookup-result').textContent ?? '', /\/api\/pages\/:id/)
      assert.match(view.getByTestId('diag-trace-lookup-result').textContent ?? '', /UPDATE pages SET body/)

      fireEvent.change(view.getByTestId('diag-trace-search-input'), { target: { value: 'tr_missing' } })
      fireEvent.click(view.getByTestId('diag-trace-search-submit'))

      await waitFor(() => {
        assert.ok(view.queryByTestId('diag-trace-lookup-error'))
      })
      assert.match(view.getByTestId('diag-trace-lookup-error').textContent ?? '', /Trace 不存在/)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('handles export download, CPU profile (200 & 409 conflict), and reset + refresh actions', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = []
    let cpuAttempts = 0
    const origFetch = globalThis.fetch
    const origCreateObjectUrl = URL.createObjectURL
    const origRevokeObjectUrl = URL.revokeObjectURL
    const createdUrls: string[] = []
    URL.createObjectURL = vi.fn(() => {
      const u = `blob:mock-${createdUrls.length}`
      createdUrls.push(u)
      return u
    })
    URL.revokeObjectURL = vi.fn()
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined })
      if (url.startsWith('/api/ops/diagnostics/export')) {
        return new Response(JSON.stringify({ exportedAt: '2026-12-03T00:00:00Z' }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-disposition': 'attachment; filename="biu-diagnostics-123.json"',
          },
        })
      }
      if (url.startsWith('/api/ops/diagnostics')) {
        return new Response(JSON.stringify(makeSnapshot()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === '/api/ops/profile/cpu') {
        cpuAttempts += 1
        if (cpuAttempts === 1) {
          return new Response(JSON.stringify({ error: '已有 CPU Profile 正在抓取中' }), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ nodes: [] }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-disposition': 'attachment; filename="biu-cpu-10s.cpuprofile"',
          },
        })
      }
      if (url === '/api/ops/reset') {
        return new Response(JSON.stringify({ ok: true, resetAt: Date.now() }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch

    try {
      const view = render(<ShellSettingsDiagnostics />)
      await waitFor(() => assert.ok(view.queryByTestId('diag-export-btn')))

      // 1. Export bundle
      fireEvent.click(view.getByTestId('diag-export-btn'))
      await waitFor(() => {
        assert.match(view.getByTestId('diag-notice-banner').textContent ?? '', /biu-diagnostics-123\.json/)
      })
      assert.equal(clickSpy.mock.calls.length, 1)

      // 2. CPU Profile 409 conflict handled gracefully
      fireEvent.click(view.getByTestId('diag-cpu-profile-btn'))
      await waitFor(() => {
        assert.match(view.getByTestId('diag-error-banner').textContent ?? '', /正在抓取中/)
      })

      // 3. CPU Profile 200 downloads .cpuprofile
      fireEvent.click(view.getByTestId('diag-cpu-profile-btn'))
      await waitFor(() => {
        assert.match(view.getByTestId('diag-notice-banner').textContent ?? '', /biu-cpu-10s\.cpuprofile/)
      })
      const cpuCall = calls.find((c) => c.url === '/api/ops/profile/cpu' && c.method === 'POST')
      assert.deepEqual(JSON.parse(cpuCall?.body ?? '{}'), { durationSec: 10 })
      assert.equal(clickSpy.mock.calls.length, 2)

      // 4. Reset metrics calls POST /api/ops/reset and triggers refresh
      const diagBeforeReset = calls.filter((c) => c.url.startsWith('/api/ops/diagnostics?window=')).length
      fireEvent.click(view.getByTestId('diag-reset-btn'))
      await waitFor(() => {
        assert.ok(calls.some((c) => c.url === '/api/ops/reset' && c.method === 'POST'))
        assert.ok(calls.filter((c) => c.url.startsWith('/api/ops/diagnostics?window=')).length > diagBeforeReset)
      })
    } finally {
      globalThis.fetch = origFetch
      URL.createObjectURL = origCreateObjectUrl
      URL.revokeObjectURL = origRevokeObjectUrl
    }
  })

  it('shows clear 403 forbidden state and disables operational buttons', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ error: '仅 SuperAdmin 可访问' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      const view = render(<ShellSettingsDiagnostics />)
      await waitFor(() => {
        assert.ok(view.queryByTestId('diag-forbidden-banner'))
      })
      assert.match(view.getByTestId('diag-forbidden-banner').textContent ?? '', /仅 SuperAdmin 可访问/)
      expect((view.getByTestId('diag-export-btn') as HTMLButtonElement).disabled).toBe(true)
      expect((view.getByTestId('diag-cpu-profile-btn') as HTMLButtonElement).disabled).toBe(true)
      expect((view.getByTestId('diag-reset-btn') as HTMLButtonElement).disabled).toBe(true)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('shows generic error banner when snapshot request fails with 500', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ error: '后端采集服务未就绪' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      const view = render(<ShellSettingsDiagnostics />)
      await waitFor(() => {
        assert.ok(view.queryByTestId('diag-error-banner'))
      })
      assert.match(view.getByTestId('diag-error-banner').textContent ?? '', /后端采集服务未就绪/)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('renders Frontend Web Vitals (RUM) KPIs, threshold tones, longTasks, custom marks, and byRoute table', async () => {
    const origFetch = globalThis.fetch
    const rumSnapshot = makeSnapshot({
      rum: {
        totalSamples: 148,
        metrics: {
          LCP: { count: 40, p50: 1200, p75: 1850, p95: 2900, max: 3600, goodRate: 0.85 },
          INP: { count: 32, p50: 140, p75: 320, p95: 480, max: 620, goodRate: 0.62 },
          CLS: { count: 30, p50: 0.08, p75: 0.31, p95: 0.42, max: 0.55, goodRate: 0.4 },
          TTFB: { count: 24, p50: 210, p75: 620, p95: 940, max: 1400, goodRate: 0.92 },
          FCP: { count: 22, p50: 1100, p75: 2250, p95: 2950, max: 3400, goodRate: 0.73 },
        },
        byRoute: [
          { route: '/workspace/records', count: 96, lcpP75Ms: 1820, inpP75Ms: 310, clsP75: 0.045, ttfbP75Ms: 420 },
          { route: '/settings', count: 52, lcpP75Ms: 4350, inpP75Ms: 140, clsP75: 0.28 },
        ],
        longTasks: {
          count: 14,
          maxMs: 280,
          totalBlockingMs: 740,
        },
        marks: {
          'cold-boot': { count: 12, p50Ms: 640, p95Ms: 1180, maxMs: 1420 },
          'record-switch': { count: 45, p50Ms: 48, p95Ms: 135, maxMs: 210 },
        },
      },
    })

    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(rumSnapshot), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      const view = render(<ShellSettingsDiagnostics />)
      await waitFor(() => assert.ok(view.queryByTestId('diag-rum-section')))

      assert.match(view.getByTestId('diag-rum-total-samples').textContent ?? '', /148 样本/)
      assert.equal(view.queryByTestId('diag-rum-empty'), null)

      const lcpCard = view.getByTestId('diag-rum-kpi-lcp')
      assert.equal(lcpCard.getAttribute('data-tone'), 'ok')
      assert.match(lcpCard.textContent ?? '', /1\.85s/)
      assert.match(lcpCard.textContent ?? '', /2\.90s/)
      assert.match(lcpCard.textContent ?? '', /3\.60s/)
      assert.match(lcpCard.textContent ?? '', /85%/)

      const inpCard = view.getByTestId('diag-rum-kpi-inp')
      assert.equal(inpCard.getAttribute('data-tone'), 'warn')
      assert.match(inpCard.textContent ?? '', /320ms/)
      assert.match(inpCard.textContent ?? '', /62%/)

      const clsCard = view.getByTestId('diag-rum-kpi-cls')
      assert.equal(clsCard.getAttribute('data-tone'), 'danger')
      assert.match(clsCard.textContent ?? '', /0\.310/)
      assert.match(clsCard.textContent ?? '', /40%/)

      const ttfbCard = view.getByTestId('diag-rum-kpi-ttfb')
      assert.equal(ttfbCard.getAttribute('data-tone'), 'ok')
      assert.match(ttfbCard.textContent ?? '', /620ms/)

      const fcpCard = view.getByTestId('diag-rum-kpi-fcp')
      assert.equal(fcpCard.getAttribute('data-tone'), 'warn')
      assert.match(fcpCard.textContent ?? '', /2\.25s/)

      const longTasksText = view.getByTestId('diag-rum-long-tasks').textContent ?? ''
      assert.match(longTasksText, /14/)
      assert.match(longTasksText, /280ms/)
      assert.match(longTasksText, /740ms/)

      const marksText = view.getByTestId('diag-rum-marks').textContent ?? ''
      assert.match(marksText, /cold-boot/)
      assert.match(marksText, /1\.18s/)
      assert.match(marksText, /record-switch/)

      const routeRows = Array.from(view.getByTestId('diag-rum-routes-table').querySelectorAll('tbody tr'))
      assert.equal(routeRows.length, 2)
      assert.match(routeRows[0]?.textContent ?? '', /\/workspace\/records/)
      assert.match(routeRows[0]?.textContent ?? '', /0\.045/)
      assert.match(routeRows[1]?.textContent ?? '', /\/settings/)
      assert.match(routeRows[1]?.textContent ?? '', /4\.35s/)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('renders RUM empty state when rum is absent or totalSamples is 0', async () => {
    const origFetch = globalThis.fetch
    let callCount = 0
    globalThis.fetch = vi.fn(async () => {
      callCount += 1
      const snap =
        callCount === 1
          ? makeSnapshot({ rum: undefined })
          : makeSnapshot({ rum: { totalSamples: 0, metrics: {}, byRoute: [] } })
      return new Response(JSON.stringify(snap), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      const view = render(<ShellSettingsDiagnostics />)
      await waitFor(() => assert.ok(view.queryByTestId('diag-rum-empty')))
      assert.match(view.getByTestId('diag-rum-total-samples').textContent ?? '', /0 样本/)
      assert.equal(view.queryByTestId('diag-rum-kpis'), null)

      fireEvent.click(view.getByTestId('diag-manual-refresh-btn'))
      await waitFor(() => assert.ok(callCount >= 2))
      assert.ok(view.getByTestId('diag-rum-empty'))
      assert.equal(view.queryByTestId('diag-rum-routes-table'), null)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('supports switching between Slow SQL and Hot / High-Frequency SQL when topHotSql is present', async () => {
    const origFetch = globalThis.fetch
    const now = 1_760_000_000_000
    const base = makeSnapshot()
    const snapWithHotSql = makeSnapshot({
      sqlite: {
        ...base.sqlite,
        topHotSql: [
          {
            fingerprint: 'SELECT id FROM permissions WHERE workspace_id = ? AND account_id = ?',
            count: 9800,
            totalMs: 4900,
            avgMs: 0.5,
            maxMs: 4.2,
            lastRoute: 'GET /api/records',
            lastSeenAt: now - 500,
          },
          {
            fingerprint: 'SELECT key, value FROM kv_cache WHERE namespace = ?',
            count: 3200,
            totalMs: 6400,
            avgMs: 2.0,
            maxMs: 11.8,
            lastRoute: 'GET /api/workspace/meta',
            lastSeenAt: now - 1200,
          },
        ],
      },
    })

    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(snapWithHotSql), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      const view = render(<ShellSettingsDiagnostics />)
      await waitFor(() => assert.ok(view.queryByTestId('diag-tab-btn-slow-sql')))
      fireEvent.click(view.getByTestId('diag-tab-btn-slow-sql'))

      assert.ok(view.getByTestId('diag-sql-mode-slow'))
      assert.ok(view.getByTestId('diag-sql-mode-hot'))
      assert.ok(view.getByTestId('diag-slow-sql-table'))

      fireEvent.click(view.getByTestId('diag-sql-mode-hot'))
      assert.ok(view.getByTestId('diag-hot-sql-table'))

      // Default sort is totalMs -> kv_cache (6400ms) first
      const rowsByTotal = Array.from(view.getByTestId('diag-hot-sql-table').querySelectorAll('tbody tr'))
      assert.equal(rowsByTotal.length, 2)
      assert.match(rowsByTotal[0]?.textContent ?? '', /kv_cache/)

      // Sort by count -> permissions (9800) first
      fireEvent.click(view.getByTestId('diag-sql-sort-count'))
      const rowsByCount = Array.from(view.getByTestId('diag-hot-sql-table').querySelectorAll('tbody tr'))
      assert.match(rowsByCount[0]?.textContent ?? '', /permissions/)
      assert.match(rowsByCount[0]?.textContent ?? '', /9,800/)

      // Filter works in hot SQL mode too
      fireEvent.change(view.getByTestId('diag-sql-filter'), { target: { value: 'kv_cache' } })
      const filteredRows = Array.from(view.getByTestId('diag-hot-sql-table').querySelectorAll('tbody tr'))
      assert.equal(filteredRows.length, 1)
      assert.match(filteredRows[0]?.textContent ?? '', /kv_cache/)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('renders automated diagnostics insights, outbound HTTP summary & trace waterfall, stall tasks/recent SQL, cache hit rates, and RUM attribution', async () => {
    const origFetch = globalThis.fetch
    const now = 1_760_000_000_000
    const base = makeSnapshot()
    const richSnapshot = makeSnapshot({
      diagnosticsInsights: [
        {
          id: 'upstream-fetch-dominates-http',
          severity: 'critical',
          title: 'Upstream HTTP dominates GET /api/account/cloud',
          detail: '1853.79ms total with 1820ms (98%) spent across 1 outbound call(s).',
        },
      ],
      outbound: {
        totalRequests: 12,
        errors: 1,
        timeouts: 1,
        p50Ms: 320,
        p95Ms: 1820,
        topTargets: [
          {
            method: 'GET',
            target: 'https://cloud.biu.app/api/account/cloud',
            count: 5,
            errors: 1,
            p95Ms: 1820,
            maxMs: 1850,
          },
        ],
      },
      slowTraces: [
        {
          traceId: 'tr_upstream_01',
          ts: now - 3000,
          method: 'GET',
          pattern: '/api/account/cloud',
          status: 200,
          workspaceId: 'ws_alpha',
          totalMs: 1853.79,
          authMs: 2.1,
          sqlMs: 0.55,
          sqlCount: 5,
          compressMs: 18.36,
          nPlusOne: false,
          topSql: [],
          outboundMs: 1820,
          outboundCount: 2,
          topOutbound: [
            {
              method: 'GET',
              target: 'https://cloud.biu.app/api/account/cloud',
              status: 200,
              durationMs: 1620,
            },
          ],
        },
      ],
      stallSnapshots: [
        {
          ts: now - 10_000,
          lagMs: 1129.8,
          activeSql: null,
          inFlightCount: 0,
          inFlightRoutes: [],
          heapUsedMb: 71.6,
          activeAgents: 0,
          subprocessActive: 0,
          activeTasks: ['collab-sync'],
          recentSqlCount: 64,
          recentTopSql: [
            { fingerprint: 'SELECT value FROM collab_state WHERE key = ?', count: 40, totalMs: 120.5 },
          ],
        },
      ],
      caches: [
        { name: 'auth.tokenCache', size: 320, maxSize: 1024, utilization: 0.3125, hits: 900, misses: 100, hitRate: 0.9 },
      ],
      sqlite: {
        ...base.sqlite,
        topSlowSql: [
          {
            fingerprint: 'SELECT value FROM collab_state WHERE key = ?',
            count: 5,
            totalMs: 179.25,
            avgMs: 35.85,
            p95Ms: 71.86,
            maxMs: 71.86,
            busyCount: 0,
            lastRoute: 'task:collab-sync',
            lastSeenAt: now - 1000,
          },
        ],
      },
      rum: {
        totalSamples: 10,
        metrics: {
          LCP: { count: 2, p50: 4500, p75: 4656, p95: 4700, max: 4700, goodRate: 0 },
        },
        byRoute: [{ route: '/w/default/directory', count: 5, lcpP75Ms: 4656 }],
        longTasks: { count: 14, maxMs: 703, totalBlockingMs: 1111 },
        topLongTasks: [
          {
            route: '/w/default/directory',
            durationMs: 703,
            blockingMs: 653,
            script: '/assets/app.js#renderTree',
            ts: now - 2000,
          },
        ],
        slowFetches: [
          {
            path: '/api/account/workspaces',
            durationMs: 2069.2,
            status: 200,
            route: '/w/default/directory',
            ts: now - 2500,
          },
        ],
      },
    })

    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(richSnapshot), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      const view = render(<ShellSettingsDiagnostics />)
      await waitFor(() => assert.ok(view.queryByTestId('diag-insights-section')))

      // Overview: insights, outbound targets, RUM top long tasks & slow fetches
      assert.match(view.getByTestId('diag-insight-upstream-fetch-dominates-http').textContent ?? '', /Upstream HTTP dominates/)
      assert.match(view.getByTestId('diag-outbound-targets-table').textContent ?? '', /https:\/\/cloud\.biu\.app\/api\/account\/cloud/)
      assert.match(view.getByTestId('diag-rum-top-long-tasks').textContent ?? '', /\/assets\/app\.js#renderTree/)
      assert.match(view.getByTestId('diag-rum-slow-fetches').textContent ?? '', /\/api\/account\/workspaces/)

      // Slow SQL: task: label shown
      fireEvent.click(view.getByTestId('diag-tab-btn-slow-sql'))
      assert.match(view.getByTestId('diag-slow-sql-table').textContent ?? '', /task:collab-sync/)

      // Slow Traces: outbound badge + expanded topOutbound
      fireEvent.click(view.getByTestId('diag-tab-btn-slow-traces'))
      assert.ok(view.getByTestId('diag-outbound-badge'))
      const traceHead = view.getByTestId('diag-trace-tr_upstream_01').querySelector('button')
      assert.ok(traceHead)
      fireEvent.click(traceHead)
      assert.match(view.getByTestId('diag-trace-top-outbound').textContent ?? '', /https:\/\/cloud\.biu\.app\/api\/account\/cloud/)

      // Stalls: activeTasks + recentTopSql
      fireEvent.click(view.getByTestId('diag-tab-btn-stalls-tenants'))
      assert.match(view.getByTestId('diag-stall-active-tasks').textContent ?? '', /collab-sync/)
      assert.match(view.getByTestId('diag-stall-recent-sql').textContent ?? '', /SELECT value FROM collab_state/)

      // Caches: hit rate + hits/misses
      fireEvent.click(view.getByTestId('diag-tab-btn-caches-heap'))
      assert.match(view.getByTestId('diag-cache-hitrate-auth.tokenCache').textContent ?? '', /90%/)
      assert.match(view.getByTestId('diag-caches-grid').textContent ?? '', /900/)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('renders unified Logs & Client Errors tab with recentLogs, clientErrors, local clientLogSnapshot, filtering, stack toggle, and traceId jump', async () => {
    const origFetch = globalThis.fetch
    const now = 1_760_000_000_000
    vi.spyOn(console, 'info').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})

    clientLog('info', 'ws-transport', 'Local websocket reconnected cleanly')
    clientLog('warn', 'editor', 'Local autosave delayed due to lock')

    const snapWithLogs = makeSnapshot({
      recentLogs: [
        {
          ts: now - 4000,
          level: 'warn',
          scope: 'host-http',
          message: 'Rate limit threshold approached',
          workspaceId: 'ws_alpha',
        },
        {
          ts: now - 1000,
          level: 'error',
          scope: 'host-sql',
          message: 'SQLITE_BUSY on batch upsert',
          traceId: 'tr_log_jump_42',
          workspaceId: 'ws_beta',
        },
      ],
      clientErrors: [
        {
          ts: now - 2000,
          level: 'error',
          source: 'window.onerror',
          message: 'TypeError: Cannot read properties of undefined',
          stack: 'TypeError: Cannot read properties of undefined\n    at renderCell (grid.tsx:88:12)',
          route: '/workspace/ws_beta/grid',
          traceId: 'tr_client_77',
        },
      ],
    })

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/ops/diagnostics')) {
        return new Response(JSON.stringify(snapWithLogs), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/api/ops/traces/tr_log_jump_42')) {
        return new Response(
          JSON.stringify({
            trace: {
              traceId: 'tr_log_jump_42',
              ts: now - 1000,
              method: 'POST',
              pattern: '/api/records/batch',
              status: 500,
              workspaceId: 'ws_beta',
              totalMs: 920.0,
              authMs: 10.0,
              sqlMs: 840.0,
              sqlCount: 18,
              compressMs: 5.0,
              nPlusOne: false,
              topSql: [{ fingerprint: 'INSERT INTO records VALUES (?)', durationMs: 610.0 }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 404 })
    }) as unknown as typeof fetch

    try {
      const view = render(<ShellSettingsDiagnostics />)
      await waitFor(() => assert.ok(view.queryByTestId('diag-tab-btn-logs-errors')))

      // Tab count badge equals recentLogs.length (2) + clientErrors.length (1) = 3
      const tabBtn = view.getByTestId('diag-tab-btn-logs-errors')
      assert.match(tabBtn.textContent ?? '', /日志 & 错误/)
      assert.match(tabBtn.querySelector('.biu-diag-tab-count')?.textContent ?? '', /^3$/)

      fireEvent.click(tabBtn)
      assert.ok(view.getByTestId('diag-tab-logs-errors'))

      // Server logs section displays both entries newest-first with scope, workspaceId, traceId
      const serverItems = view.getAllByTestId('diag-server-log-item')
      assert.equal(serverItems.length, 2)
      assert.match(serverItems[0]?.textContent ?? '', /SQLITE_BUSY on batch upsert/)
      assert.match(serverItems[0]?.textContent ?? '', /ws_beta/)
      assert.match(serverItems[0]?.textContent ?? '', /tr_log_jump_42/)
      assert.match(serverItems[1]?.textContent ?? '', /Rate limit threshold approached/)

      // Client errors section merges reported clientErrors (1) + local clientLogSnapshot (2)
      const clientItems = view.getAllByTestId('diag-client-log-item')
      assert.equal(clientItems.length, 3)
      assert.equal(view.getAllByTestId('diag-origin-badge-reported').length, 1)
      assert.equal(view.getAllByTestId('diag-origin-badge-local').length, 2)

      // Stack trace toggle on reported client error
      assert.equal(view.queryByTestId('diag-client-stack-body'), null)
      fireEvent.click(view.getByTestId('diag-client-stack-toggle'))
      assert.match(view.getByTestId('diag-client-stack-body').textContent ?? '', /at renderCell \(grid\.tsx:88:12\)/)
      fireEvent.click(view.getByTestId('diag-client-stack-toggle'))
      assert.equal(view.queryByTestId('diag-client-stack-body'), null)

      // Origin filter: reported only vs local only
      fireEvent.click(view.getByTestId('diag-client-origin-reported'))
      assert.equal(view.getAllByTestId('diag-client-log-item').length, 1)
      assert.match(view.getAllByTestId('diag-client-log-item')[0]?.textContent ?? '', /window\.onerror/)

      fireEvent.click(view.getByTestId('diag-client-origin-local'))
      assert.equal(view.getAllByTestId('diag-client-log-item').length, 2)
      assert.match(view.getByTestId('diag-client-errors-list').textContent ?? '', /Local websocket reconnected cleanly/)
      fireEvent.click(view.getByTestId('diag-client-origin-all'))

      // Level filter: error only
      fireEvent.click(view.getByTestId('diag-logs-level-error'))
      assert.equal(view.getAllByTestId('diag-server-log-item').length, 1)
      assert.equal(view.getAllByTestId('diag-client-log-item').length, 1)

      // Level filter: info only -> server logs filtered-empty, local info log still visible
      fireEvent.click(view.getByTestId('diag-logs-level-info'))
      assert.ok(view.getByTestId('diag-server-logs-empty'))
      assert.equal(view.getAllByTestId('diag-client-log-item').length, 1)
      assert.match(view.getAllByTestId('diag-client-log-item')[0]?.textContent ?? '', /ws-transport/)

      // Clear filters restores everything
      fireEvent.click(view.getByTestId('diag-logs-clear-filter'))
      assert.equal(view.getAllByTestId('diag-server-log-item').length, 2)
      assert.equal(view.getAllByTestId('diag-client-log-item').length, 3)

      // Search filter across both sections
      fireEvent.change(view.getByTestId('diag-logs-filter'), { target: { value: 'autosave' } })
      assert.ok(view.getByTestId('diag-server-logs-empty'))
      assert.equal(view.getAllByTestId('diag-client-log-item').length, 1)
      assert.match(view.getAllByTestId('diag-client-log-item')[0]?.textContent ?? '', /Local autosave delayed/)

      // Clear search and click traceId on server log -> jumps to Slow Traces tab and fetches trace
      fireEvent.click(view.getByTestId('diag-logs-clear-filter'))
      fireEvent.click(view.getByTestId('diag-log-trace-tr_log_jump_42'))

      await waitFor(() => {
        assert.ok(view.queryByTestId('diag-tab-slow-traces'))
        assert.ok(view.queryByTestId('diag-trace-lookup-result'))
      })
      assert.equal((view.getByTestId('diag-trace-search-input') as HTMLInputElement).value, 'tr_log_jump_42')
      assert.match(view.getByTestId('diag-trace-lookup-result').textContent ?? '', /\/api\/records\/batch/)
      assert.match(view.getByTestId('diag-trace-lookup-result').textContent ?? '', /INSERT INTO records/)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('renders empty states in Logs & Client Errors tab when recentLogs, clientErrors, and local logs are empty', async () => {
    const origFetch = globalThis.fetch
    resetClientLogs()
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(makeSnapshot({ recentLogs: undefined, clientErrors: undefined })), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      const view = render(<ShellSettingsDiagnostics />)
      await waitFor(() => assert.ok(view.queryByTestId('diag-tab-btn-logs-errors')))
      assert.equal(view.getByTestId('diag-tab-btn-logs-errors').querySelector('.biu-diag-tab-count'), null)

      fireEvent.click(view.getByTestId('diag-tab-btn-logs-errors'))
      assert.ok(view.getByTestId('diag-server-logs-empty'))
      assert.ok(view.getByTestId('diag-client-errors-empty'))
      assert.match(view.getByTestId('diag-server-logs-empty').textContent ?? '', /暂无服务端/)
      assert.match(view.getByTestId('diag-client-errors-empty').textContent ?? '', /暂无客户端上报错误/)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('proactively flushes pending browser RUM samples on mount and manual refresh before/alongside fetching diagnostics', async () => {
    const origFetch = globalThis.fetch
    const prevSendBeacon = navigator.sendBeacon
    const events: string[] = []
    const beacons: Array<{ url: string; body: BodyInit | null | undefined }> = []

    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: (url: string, data?: BodyInit | null) => {
        events.push(`beacon:${url}`)
        beacons.push({ url, body: data })
        return true
      },
    })

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      events.push(`fetch:${url}`)
      return new Response(JSON.stringify(makeSnapshot()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      startPerfRum()
      recordPerfSample('cold-boot', 360.5)
      recordWebVital('FCP', 195.2)

      const view = render(<ShellSettingsDiagnostics />)
      await waitFor(() => assert.ok(view.queryByTestId('diag-health-badge')))

      // Initial mount flushed pending RUM samples before fetching /api/ops/diagnostics
      assert.equal(beacons.length, 1)
      assert.equal(beacons[0]?.url, '/api/ops/rum')
      assert.equal(events[0], 'beacon:/api/ops/rum')
      assert.ok(events[1]?.startsWith('fetch:/api/ops/diagnostics'))

      const firstRaw = beacons[0]?.body
      const firstPayload = JSON.parse(
        firstRaw instanceof Blob ? await firstRaw.text() : String(firstRaw ?? '{}'),
      ) as {
        metrics: Array<{ name: string; value: number }>
        marks: Record<string, { samples: number[] }>
      }
      assert.deepEqual(
        firstPayload.metrics.map(({ name, value }) => ({ name, value })),
        [{ name: 'FCP', value: 195.2 }],
      )
      assert.deepEqual(firstPayload.marks['cold-boot']?.samples, [360.5])

      // Record a new RUM sample and trigger manual refresh -> flushes delta before re-fetching
      recordPerfSample('view-switch', 22.4)
      fireEvent.click(view.getByTestId('diag-manual-refresh-btn'))
      await waitFor(() => {
        assert.equal(events.filter((e) => e.startsWith('fetch:/api/ops/diagnostics')).length, 2)
      })

      assert.equal(beacons.length, 2)
      const secondRaw = beacons[1]?.body
      const secondPayload = JSON.parse(
        secondRaw instanceof Blob ? await secondRaw.text() : String(secondRaw ?? '{}'),
      ) as {
        metrics: Array<{ name: string; value: number }>
        marks: Record<string, { samples: number[] }>
      }
      assert.deepEqual(secondPayload.metrics, [])
      assert.deepEqual(secondPayload.marks['view-switch']?.samples, [22.4])
    } finally {
      globalThis.fetch = origFetch
      Object.defineProperty(navigator, 'sendBeacon', {
        configurable: true,
        value: prevSendBeacon,
      })
    }
  })

  it('renders ELU, process health alerts, heap slope, SSE/stuck HTTP, LSP, and active handles breakdown', async () => {
    const origFetch = globalThis.fetch
    const enriched = makeSnapshot({
      health: 'critical',
      runtime: {
        ...makeSnapshot().runtime,
        eventLoop: { p50Ms: 5, p95Ms: 22, p99Ms: 40, maxMs: 65, utilization: 0.88 },
        memory: {
          ...makeSnapshot().runtime.memory,
          heapGrowthMbPerMin: 7.4,
        },
        dbFiles: {
          ...makeSnapshot().runtime.dbFiles,
          workspaceWalBytes: 12 * 1024 * 1024,
        },
        activeResources: {
          total: 42,
          byType: { Timeout: 18, TCPSocketWrap: 12, PipeWrap: 4 },
        },
        processHealth: {
          unhandledRejections: 2,
          uncaughtExceptions: 0,
          warnings: 1,
          maxListenersWarnings: 1,
          lastWarning: 'MaxListenersExceededWarning: 11 listeners',
        },
      },
      http: {
        ...makeSnapshot().http,
        sseConnections: 3,
        stuckInFlightCount: 1,
        oldestInFlightMs: 42_000,
      },
      agentAndRuntime: {
        ...makeSnapshot().agentAndRuntime,
        lsp: { activeProcesses: 2, sessions: 3, pendingRpc: 4 },
      },
    })

    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(enriched), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      const view = render(<ShellSettingsDiagnostics />)
      await waitFor(() => assert.ok(view.queryByTestId('diag-elu-stat')))
      assert.match(view.getByTestId('diag-elu-stat').textContent ?? '', /88%/)
      assert.match(view.getByTestId('diag-active-handles-stat').textContent ?? '', /42/)
      assert.match(view.getByTestId('diag-process-health-badge').textContent ?? '', /2 \/ 1/)
      assert.match(view.getByTestId('diag-heap-slope-stat').textContent ?? '', /\+7\.4 MB\/m/)
      assert.match(view.getByTestId('diag-http-sse-stat').textContent ?? '', /3/)
      assert.match(view.getByTestId('diag-http-stuck-stat').textContent ?? '', /1/)
      assert.match(view.getByTestId('diag-lsp-kv').textContent ?? '', /2 \/ 3 \/ 4/)

      fireEvent.click(view.getByTestId('diag-tab-btn-caches-heap'))
      await waitFor(() => assert.ok(view.queryByTestId('diag-active-resources-section')))
      assert.match(view.getByTestId('diag-active-resources-section').textContent ?? '', /Timeout/)
      assert.match(view.getByTestId('diag-workspace-wal-kv').textContent ?? '', /12\.0 MB/)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('emits biu:open-observability-tab from Settings Open-in-Tab button and pauses auto-refresh when ObservabilityWorkbenchTab active={false}', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const origFetch = globalThis.fetch
    let snapshotCalls = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/ops/diagnostics')) {
        snapshotCalls += 1
        return new Response(JSON.stringify(makeSnapshot()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch

    const receivedEvents: unknown[] = []
    const onOpenObs = (event: Event) => {
      receivedEvents.push((event as CustomEvent).detail)
    }
    window.addEventListener('biu:open-observability-tab', onOpenObs)

    try {
      const callbackTargets: unknown[] = []
      const settingsView = render(
        <ShellSettingsDiagnostics onOpenInWorkbench={(target) => callbackTargets.push(target)} />,
      )
      await waitFor(() => assert.ok(settingsView.queryByTestId('diag-open-workbench-tab-btn')))

      fireEvent.click(settingsView.getByTestId('diag-tab-btn-slow-sql'))
      fireEvent.click(settingsView.getByTestId('diag-open-workbench-tab-btn'))

      assert.equal(receivedEvents.length, 1)
      assert.deepEqual(receivedEvents[0], { tab: 'slow-sql' })
      assert.deepEqual(callbackTargets[0], { tab: 'slow-sql' })
      cleanup()

      // Workbench mode defaults to e2e-traces (or consumes stashed target) and pauses interval when active=false
      // Clear stashed target by mounting fresh with explicit initialTab
      snapshotCalls = 0
      const wbView = render(
        <ObservabilityWorkbenchTab paneId="observability" active={true} initialTab="e2e-traces" />,
      )
      await waitFor(() => assert.ok(wbView.queryByTestId('diag-tab-e2e-traces')))
      assert.equal(snapshotCalls, 1)

      //Switch refresh interval to 2s while active=true -> ticks after 2.1s
      fireEvent.click(wbView.getByTestId('diag-refresh-2000'))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2100)
      })
      assert.equal(snapshotCalls, 2)

      // Deactivate tab (active=false) -> advancing 10s MUST NOT poll
      wbView.rerender(<ObservabilityWorkbenchTab paneId="observability" active={false} initialTab="e2e-traces" />)
      const callsBeforePause = snapshotCalls
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000)
      })
      assert.equal(snapshotCalls, callsBeforePause)

      // Reactivate tab (active=true) -> resumes polling
      wbView.rerender(<ObservabilityWorkbenchTab paneId="observability" active={true} initialTab="e2e-traces" />)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2100)
      })
      assert.ok(snapshotCalls > callsBeforePause)
    } finally {
      window.removeEventListener('biu:open-observability-tab', onOpenObs)
      globalThis.fetch = origFetch
      vi.useRealTimers()
    }
  })

  it('renders full-viewport IDE Workbench Shell (.is-workbench, topbar, collapsible health strip, and bottom statusbar with live telemetry)', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(makeSnapshot()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      const view = render(<ObservabilityWorkbenchTab paneId="obs-ide" active={true} mode="workbench" />)
      await waitFor(() => {
        assert.ok(view.queryByTestId('diag-health-badge'))
      })

      const root = view.container.querySelector('.biu-diag-root.is-workbench')
      assert.ok(root, 'root should carry .biu-diag-root.is-workbench')
      assert.equal(root.getAttribute('data-observability-workbench'), '')
      assert.equal(root.getAttribute('data-pane-id'), 'obs-ide')
      assert.equal(view.queryByTestId('diag-open-workbench-tab-btn'), null)
      assert.equal(view.container.querySelector('.settings-account-lead'), null)

      // Topbar houses health badge, all 8 primary navigation tabs (including cpu-profiler), and inline controls
      const topbar = view.container.querySelector('.biu-diag-ide-topbar')
      assert.ok(topbar)
      assert.ok(topbar.querySelector('[data-testid="diag-health-badge"]'))
      assert.ok(topbar.querySelector('[role="tablist"]'))
      assert.ok(topbar.querySelector('[data-testid="diag-tab-btn-e2e-traces"]'))
      assert.ok(topbar.querySelector('[data-testid="diag-tab-btn-cpu-profiler"]'))
      assert.ok(topbar.querySelector('[data-testid="diag-window-15m"]'))
      assert.ok(topbar.querySelector('[data-testid="diag-refresh-5000"]'))
      assert.ok(topbar.querySelector('[data-testid="diag-cpu-profile-btn"]'))
      assert.ok(topbar.querySelector('[data-testid="diag-export-btn"]'))
      assert.ok(topbar.querySelector('[data-testid="diag-reset-btn"]'))

      // Independent scrollable stage body houses collapsible single-row health strip + active tab
      const body = view.container.querySelector('.biu-diag-ide-body')
      assert.ok(body)
      const healthStrip = view.getByTestId('diag-health-reasons')
      assert.ok(body.contains(healthStrip))
      assert.match(healthStrip.textContent ?? '', /Event Loop P95 > 40ms/)
      assert.equal(healthStrip.querySelector('ul'), null)

      const toggleBtn = view.getByTestId('diag-health-reasons-toggle')
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
      fireEvent.click(toggleBtn)
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
      assert.equal(healthStrip.querySelectorAll('ul li').length, 2)

      // Bottom statusbar houses static runtime environment + live Heap, EL P95, In-Flight HTTP, WS, and Updated clock
      const statusbar = view.container.querySelector('.biu-diag-ide-statusbar')
      assert.ok(statusbar)
      assert.equal(statusbar, view.getByTestId('diag-runtime-badges'))
      const statusText = statusbar.textContent ?? ''
      assert.match(statusText, /cloud-api/)
      assert.match(statusText, /2h 5m/)
      assert.match(statusText, /v22\.17\.1/)
      assert.match(statusText, /4242/)
      assert.match(statusText, /16/)
      assert.match(view.getByTestId('diag-statusbar-heap').textContent ?? '', /240\.0 MB/)
      assert.match(view.getByTestId('diag-statusbar-el').textContent ?? '', /48\.6ms/)
      assert.match(view.getByTestId('diag-statusbar-inflight').textContent ?? '', /7/)
      assert.match(view.getByTestId('diag-statusbar-ws').textContent ?? '', /188/)
      assert.ok(statusbar.contains(view.getByTestId('diag-updated-at')))
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('captures CPU profile in mode="workbench" without forced file download and switches directly to cpu-profiler tab', async () => {
    const origFetch = globalThis.fetch
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const mockV8Profile = {
      nodes: [
        { id: 1, callFrame: { functionName: '(root)' }, children: [2] },
        { id: 2, callFrame: { functionName: 'runHotQuery', url: '/packages/host-storage/db.ts', lineNumber: 42 }, hitCount: 18 },
      ],
      startTime: 1000,
      endTime: 11_000,
      samples: [2, 2],
      timeDeltas: [500, 500],
    }

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/ops/diagnostics')) {
        return new Response(JSON.stringify(makeSnapshot()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === '/api/ops/profile/cpu') {
        return new Response(JSON.stringify(mockV8Profile), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-disposition': 'attachment; filename="biu-workbench-10s.cpuprofile"',
          },
        })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch

    try {
      const view = render(<ObservabilityWorkbenchTab mode="workbench" active={true} initialTab="overview" />)
      await waitFor(() => assert.ok(view.queryByTestId('diag-cpu-profile-btn')))
      assert.equal(view.getByTestId('diag-tab-btn-overview').getAttribute('aria-selected'), 'true')
      assert.equal(view.getByTestId('diag-tab-btn-cpu-profiler').querySelector('.biu-diag-tab-count'), null)

      fireEvent.click(view.getByTestId('diag-cpu-profile-btn'))

      await waitFor(() => {
        assert.ok(view.queryByTestId('diag-tab-cpu-profiler'))
      })
      assert.equal(clickSpy.mock.calls.length, 0, 'workbench CPU capture should open in-app without forced download')
      assert.equal(view.getByTestId('diag-tab-btn-cpu-profiler').getAttribute('aria-selected'), 'true')
      assert.equal(view.getByTestId('diag-tab-btn-cpu-profiler').querySelector('.biu-diag-tab-count')?.textContent, '1')
      assert.match(view.getByTestId('diag-tab-cpu-profiler').textContent ?? '', /biu-workbench-10s\.cpuprofile/)
      assert.match(view.getByTestId('diag-notice-banner').textContent ?? '', /biu-workbench-10s\.cpuprofile/)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('activates cpu-profiler and e2e-traces with sqlFilter via biu:open-observability-tab and stashed targets', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(makeSnapshot()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      // 1. Stashed target before mount opens cpu-profiler directly
      stashPendingObservabilityTarget({ tab: 'cpu-profiler' })
      const view = render(<ObservabilityWorkbenchTab mode="workbench" active={true} />)
      await waitFor(() => {
        assert.ok(view.queryByTestId('diag-tab-cpu-profiler'))
      })
      assert.equal(view.getByTestId('diag-tab-btn-cpu-profiler').getAttribute('aria-selected'), 'true')

      // 2. Dispatching biu:open-observability-tab with { tab: 'e2e-traces', sqlFilter } switches to E2E traces with SQL correlation
      const targetSql = 'SELECT * FROM records WHERE workspace_id = ?'
      act(() => {
        window.dispatchEvent(
          new CustomEvent('biu:open-observability-tab', {
            detail: { tab: 'e2e-traces', sqlFilter: targetSql },
          }),
        )
      })

      await waitFor(() => {
        assert.ok(view.queryByTestId('diag-tab-e2e-traces'))
      })
      assert.equal(view.getByTestId('diag-tab-btn-e2e-traces').getAttribute('aria-selected'), 'true')
      const wbRoot = view.container.querySelector('.biu-diag-root.is-workbench')
      assert.equal(wbRoot?.getAttribute('data-sql-correlation'), targetSql)

      // 3. Dispatching { tab: 'cpu-profiler' } switches back to cpu-profiler and clears SQL correlation on manual tab switch
      act(() => {
        window.dispatchEvent(
          new CustomEvent('biu:open-observability-tab', {
            detail: { tab: 'cpu-profiler' },
          }),
        )
      })
      await waitFor(() => {
        assert.ok(view.queryByTestId('diag-tab-cpu-profiler'))
      })
      assert.equal(view.getByTestId('diag-tab-btn-cpu-profiler').getAttribute('aria-selected'), 'true')

      // 4. Dispatching { sqlFilter } without explicit tab defaults to e2e-traces
      act(() => {
        window.dispatchEvent(
          new CustomEvent('biu:open-observability-tab', {
            detail: { sqlFilter: 'UPDATE sessions SET meta = ?' },
          }),
        )
      })
      await waitFor(() => {
        assert.ok(view.queryByTestId('diag-tab-e2e-traces'))
      })
      assert.equal(wbRoot?.getAttribute('data-sql-correlation'), 'UPDATE sessions SET meta = ?')
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
