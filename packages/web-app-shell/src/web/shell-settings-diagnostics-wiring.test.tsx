import assert from 'node:assert/strict'
import { Suspense } from 'react'
import { afterEach, describe, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { removeStorageKey } from '@biu/web-client/client-storage'
import { ShellSettingsNav, ShellSettingsOtherPane } from './shell-settings-panes.tsx'

function makeHealthySnapshot() {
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
      uptimeSec: 7540,
      uvThreadpoolSize: 16,
      eventLoop: { p50Ms: 4.2, p95Ms: 8.6, p99Ms: 12.1, maxMs: 16.5 },
      libuvQueueMs: { latest: 1.1, p95: 2.4, max: 5.8 },
      memory: {
        rssBytes: 256 * 1024 * 1024,
        heapUsedBytes: 120 * 1024 * 1024,
        heapTotalBytes: 180 * 1024 * 1024,
        externalBytes: 10 * 1024 * 1024,
        arrayBuffersBytes: 4 * 1024 * 1024,
      },
      gc: {
        count: 10,
        totalPauseMs: 20,
        maxPauseMs: 4,
        byKind: { minor: { count: 9, totalMs: 15 }, major: { count: 1, totalMs: 5 } },
      },
      cpu: { userMs: 1000, systemMs: 200 },
      dbFiles: {
        biuBytes: 12 * 1024 * 1024,
        biuWalBytes: 1 * 1024 * 1024,
        eventsBytes: 6 * 1024 * 1024,
        eventsWalBytes: 1 * 1024 * 1024,
        poolConnections: 2,
        poolRefs: 4,
      },
    },
    timeseries: [
      {
        ts: now,
        elP95Ms: 8.6,
        elMaxMs: 16.5,
        libuvMs: 1.1,
        heapUsedMb: 120,
        rssMb: 256,
        httpRps: 12.4,
        httpP95Ms: 24.2,
        wsConnections: 18,
        sqlQps: 50,
        activeAgents: 2,
      },
    ],
    http: {
      totalRequests: 120,
      inFlight: 1,
      error4xx: 0,
      error5xx: 0,
      p50Ms: 4.5,
      p95Ms: 24.2,
      p99Ms: 40.4,
      routes: [],
    },
    ws: {
      connections: 18,
      broadcastFrames: 240,
      droppedFrames: 0,
      kickedSlowClients: 0,
      maxBufferedBytes: 1024,
      lastSweepMs: 0.4,
    },
    sqlite: {
      totalQueries: 500,
      slowQueryCount: 0,
      busyCount: 0,
      txCount: 40,
      txMaxMs: 12.4,
      txP95Ms: 6.8,
      activeSql: null,
      topSlowSql: [],
    },
    agentAndRuntime: {
      activeAgents: 2,
      activeSubagents: 0,
      queuedInbox: 0,
      sessionCacheEntries: 4,
      sessionCacheBytes: 1024 * 1024,
      llm: { requests: 10, errors: 0, timeouts: 0, ttftP50Ms: 320, ttftP95Ms: 640 },
      subprocess: { active: 0, limit: 16, queued: 0, queueWaitP95Ms: 0 },
      jobs: { active: 0, retained: 4 },
      webCurl: { active: 0, queued: 0, timeouts: 0 },
      mcp: { connections: 1, calls: 5, errors: 0 },
    },
    slowTraces: [],
    stallSnapshots: [],
    hotWorkspaces: [],
    caches: [],
    profiler: { cpuProfiling: false, heapSpaces: [] },
  }
}

afterEach(() => {
  cleanup()
  removeStorageKey('biu.diagnostics.window')
  removeStorageKey('biu.diagnostics.refreshMs')
  vi.restoreAllMocks()
})

describe('ShellSettingsNav and ShellSettingsOtherPane diagnostics wiring', () => {
  it('shows 系统诊断 under 平台管理 only for SuperAdmin and mounts diagnostics pane', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(makeHealthySnapshot()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      const nonAdminNav = render(
        <ShellSettingsNav
          settingsTab="account"
          onSelectTab={() => {}}
          workspaceLocation="cloud"
          isSuperAdmin={false}
        />,
      )
      assert.equal(nonAdminNav.queryByText('系统诊断'), null)
      cleanup()

      const selected: string[] = []
      const adminNav = render(
        <ShellSettingsNav
          settingsTab="account"
          onSelectTab={(tab) => selected.push(tab)}
          workspaceLocation="cloud"
          isSuperAdmin={true}
        />,
      )
      const diagBtn = adminNav.getByText('系统诊断')
      fireEvent.click(diagBtn)
      assert.deepEqual(selected, ['diagnostics'])
      cleanup()

      // Non-admin cannot render diagnostics pane even if settingsTab === 'diagnostics'
      const blockedPane = render(
        <Suspense fallback={<div>loading</div>}>
          <ShellSettingsOtherPane settingsTab="diagnostics" workspaceLocation="cloud" isSuperAdmin={false} />
        </Suspense>,
      )
      assert.equal(blockedPane.container.querySelector('[data-settings-diagnostics]'), null)
      cleanup()

      // SuperAdmin renders diagnostics pane
      const adminPane = render(
        <Suspense fallback={<div>loading</div>}>
          <ShellSettingsOtherPane settingsTab="diagnostics" workspaceLocation="cloud" isSuperAdmin={true} />
        </Suspense>,
      )
      await waitFor(() => {
        assert.ok(adminPane.container.querySelector('[data-settings-diagnostics]'))
        assert.equal(adminPane.getByTestId('diag-health-badge').textContent, '健康')
      })
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
