import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Context } from 'cordis'
import { afterEach, describe, test } from 'vitest'
import type { Method, RouteContext, RouteHandler, RouteOptions } from '@biu/types/http'
import { runWithAccount } from '@biu/host-runtime/data-paths'
import { ObservabilityService, registerObservabilityRoutes } from './index.ts'

const prevProfile = process.env.BIU_PROFILE

afterEach(() => {
  if (prevProfile === undefined) delete process.env.BIU_PROFILE
  else process.env.BIU_PROFILE = prevProfile
})

describe('POST /api/ops/rum Web Vitals ingestion', () => {
  test('ingests LCP/INP/CLS/TTFB batches into diagnostics & Prometheus and enforces auth in RBAC mode', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    const routes: Array<{ method: Method; pattern: string; handler: RouteHandler; options?: RouteOptions }> = []
    registerObservabilityRoutes(
      ctx,
      {
        route(method, pattern, handler, options) {
          routes.push({ method, pattern, handler, options })
        },
      },
      obs,
    )

    const invoke = async (method: Method, path: string, opts?: { body?: unknown; accountId?: string }) => {
      const matched = routes.find((r) => r.method === method && r.pattern === path)
      assert.ok(matched)
      let status = 200
      let json: unknown
      const routeCtx: RouteContext = {
        req: { headers: {} } as unknown as IncomingMessage,
        res: { setHeader() {} } as unknown as ServerResponse,
        params: {},
        query: new URLSearchParams(),
        json: async <T = unknown>() => (opts?.body ?? null) as T,
        bytes: async () => Buffer.alloc(0),
        send(s, payload) {
          status = s
          json = payload
        },
      }
      if (opts?.accountId) {
        await runWithAccount(opts.accountId, () => matched.handler(routeCtx))
      } else {
        await matched.handler(routeCtx)
      }
      return { status, json }
    }

    try {
      process.env.BIU_PROFILE = 'cloud-api'
      const unauth = await invoke('POST', '/api/ops/rum', { body: { name: 'LCP', value: 1200 } })
      assert.equal(unauth.status, 401)

      const okBatch = await invoke('POST', '/api/ops/rum', {
        accountId: 'user-1',
        body: {
          metrics: [
            { name: 'LCP', value: 1450, route: '/pages/123456' },
            { name: 'INP', value: 85, route: '/pages/999999' },
            { name: 'CLS', value: 0.04, route: '/pages/123456' },
            { name: 'TTFB', value: 210, route: '/agents/abc' },
            { name: 'UNKNOWN', value: 99 },
            { name: 'LCP', value: -5 },
          ],
        },
      })
      assert.equal(okBatch.status, 200)
      assert.deepEqual(okBatch.json, { ok: true, accepted: 4 })

      const diag = obs.getDiagnostics('15m')
      assert.equal(diag.rum.totalSamples, 4)
      assert.equal(diag.rum.metrics.LCP?.p75, 1450)
      assert.equal(diag.rum.metrics.INP?.p75, 85)
      assert.equal(diag.rum.metrics.CLS?.p75, 0.04)
      assert.equal(diag.rum.metrics.TTFB?.p75, 210)
      assert.ok(diag.rum.byRoute.some((r) => r.route === '/pages/:id' && r.count === 3))

      const prom = await obs.renderPrometheusMetrics()
      assert.match(prom, /biu_rum_web_vital_count\{metric="LCP"\} 1/)

      obs.reset()
      assert.equal(obs.getDiagnostics('15m').rum.totalSamples, 0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('ingests perf-rum.ts beacon payload (vitals, longTasks, marks) and flags degraded health on poor LCP/INP', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    const routes: Array<{ method: Method; pattern: string; handler: RouteHandler; options?: RouteOptions }> = []
    registerObservabilityRoutes(
      ctx,
      {
        route(method, pattern, handler, options) {
          routes.push({ method, pattern, handler, options })
        },
      },
      obs,
    )

    const invoke = async (body: unknown) => {
      const matched = routes.find((r) => r.method === 'POST' && r.pattern === '/api/ops/rum')
      assert.ok(matched)
      let status = 200
      let json: unknown
      const routeCtx: RouteContext = {
        req: { headers: {} } as unknown as IncomingMessage,
        res: { setHeader() {} } as unknown as ServerResponse,
        params: {},
        query: new URLSearchParams(),
        json: async <T = unknown>() => body as T,
        bytes: async () => Buffer.alloc(0),
        send(s, payload) {
          status = s
          json = payload
        },
      }
      await matched.handler(routeCtx)
      return { status, json }
    }

    try {
      process.env.BIU_PROFILE = 'desktop'
      const beacon = await invoke({
        ts: Date.now(),
        path: '/pages/987654?tab=blocks',
        vitals: {
          lcpMs: 1850.5,
          inpMs: 92.3,
          cls: 0.032,
          ttfbMs: 140.2,
          fcpMs: 620.4,
        },
        longTasks: {
          count: 3,
          maxMs: 112.5,
          totalBlockingMs: 95.0,
        },
        interactions: {
          count: 4,
          worstMs: 92.3,
          p95Ms: 88.0,
        },
        marks: {
          'cold-boot': { count: 1, lastMs: 310.2, p50Ms: 310.2, p95Ms: 310.2, maxMs: 310.2 },
          'record-switch': { count: 10, lastMs: 42.0, p50Ms: 30.0, p95Ms: 75.0, maxMs: 90.0 },
        },
      })
      assert.equal(beacon.status, 200)
      assert.deepEqual(beacon.json, { ok: true, accepted: 8 })

      const diag = obs.getDiagnostics('15m')
      assert.equal(diag.rum.totalSamples, 8)
      assert.equal(diag.rum.metrics.LCP?.p75, 1850.5)
      assert.equal(diag.rum.metrics.INP?.p75, 92.3)
      assert.equal(diag.rum.metrics.CLS?.p75, 0.032)
      assert.equal(diag.rum.metrics.TTFB?.p75, 140.2)
      assert.equal(diag.rum.metrics.FCP?.p75, 620.4)
      assert.ok(diag.rum.byRoute.some((r) => r.route === '/pages/:id' && r.lcpP75Ms === 1850.5))
      assert.deepEqual(diag.rum.longTasks, { count: 3, maxMs: 112.5, totalBlockingMs: 95 })
      assert.deepEqual(diag.rum.marks?.['cold-boot'], { count: 1, p50Ms: 310.2, p95Ms: 310.2, maxMs: 310.2 })
      // Legacy summary payload without raw `samples` pushes a single representative value (lastMs ?? p50Ms ?? maxMs)
      assert.deepEqual(diag.rum.marks?.['record-switch'], { count: 10, p50Ms: 42, p95Ms: 42, maxMs: 90 })

      // Fewer than 5 poor samples should NOT degrade health
      obs.reset()
      for (let i = 0; i < 4; i += 1) {
        await invoke({ path: '/pages/1', vitals: { lcpMs: 5200, inpMs: 650, cls: null, ttfbMs: null, fcpMs: null } })
      }
      const beforeThreshold = obs.getDiagnostics('15m')
      assert.equal(
        beforeThreshold.healthReasons.some((r) => r.includes('Frontend LCP') || r.includes('Frontend INP')),
        false,
      )

      // 5th poor sample triggers gentle degraded health reasons for LCP and INP
      await invoke({ path: '/pages/1', vitals: { lcpMs: 5400, inpMs: 700, cls: null, ttfbMs: null, fcpMs: null } })
      const afterThreshold = obs.getDiagnostics('15m')
      assert.equal(afterThreshold.health, 'degraded')
      assert.ok(afterThreshold.healthReasons.some((r) => r.includes('Frontend LCP p75 poor')))
      assert.ok(afterThreshold.healthReasons.some((r) => r.includes('Frontend INP p75 poor')))

      obs.reset()
      const cleared = obs.getDiagnostics('15m')
      assert.equal(cleared.rum.totalSamples, 0)
      assert.equal(cleared.rum.longTasks, undefined)
      assert.equal(cleared.rum.marks, undefined)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('ingests longTasks.samples (topLongTasks) and slowFetches while excluding /api/ops/rum and bounding buffers', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    const routes: Array<{ method: Method; pattern: string; handler: RouteHandler; options?: RouteOptions }> = []
    registerObservabilityRoutes(
      ctx,
      {
        route(method, pattern, handler, options) {
          routes.push({ method, pattern, handler, options })
        },
      },
      obs,
    )

    const invoke = async (body: unknown) => {
      const matched = routes.find((r) => r.method === 'POST' && r.pattern === '/api/ops/rum')
      assert.ok(matched)
      let status = 200
      let json: unknown
      const routeCtx: RouteContext = {
        req: { headers: {} } as unknown as IncomingMessage,
        res: { setHeader() {} } as unknown as ServerResponse,
        params: {},
        query: new URLSearchParams(),
        json: async <T = unknown>() => body as T,
        bytes: async () => Buffer.alloc(0),
        send(s, payload) {
          status = s
          json = payload
        },
      }
      await matched.handler(routeCtx)
      return { status, json }
    }

    try {
      process.env.BIU_PROFILE = 'desktop'
      const res = await invoke({
        ts: Date.now(),
        path: '/w/default/directory',
        longTasks: {
          count: 2,
          maxMs: 412.5,
          totalBlockingMs: 362.5,
          samples: [
            {
              route: '/w/default/directory?tab=1',
              durationMs: 412.5,
              blockingMs: 362.5,
              script: '/assets/index.js?v=123#renderList',
              name: 'long-animation-frame',
              ts: 1_760_000_001_000,
            },
            {
              route: '/pages/999888',
              durationMs: 145.0,
              blockingMs: 95.0,
              name: 'longtask',
              ts: 1_760_000_002_000,
            },
          ],
        },
        slowFetches: [
          {
            path: '/api/account/workspaces?token=secret',
            durationMs: 2069.2,
            status: 200,
            route: '/w/default/directory',
            ts: 1_760_000_001_500,
          },
          {
            path: '/api/ops/rum',
            durationMs: 900,
            status: 200,
            route: '/w/default/directory',
            ts: 1_760_000_001_600,
          },
          {
            path: '/static/app.js',
            durationMs: 800,
            status: 200,
            route: '/w/default/directory',
            ts: 1_760_000_001_700,
          },
        ],
      })
      assert.equal(res.status, 200)
      assert.deepEqual(res.json, { ok: true, accepted: 2 })

      const diag = obs.getDiagnostics('15m')
      assert.equal(diag.rum.topLongTasks?.length, 2)
      assert.equal(diag.rum.topLongTasks?.[0]?.durationMs, 412.5)
      assert.equal(diag.rum.topLongTasks?.[0]?.script, '/assets/index.js#renderList')
      assert.equal(diag.rum.topLongTasks?.[1]?.route, '/pages/:id')

      assert.equal(diag.rum.slowFetches?.length, 1)
      assert.equal(diag.rum.slowFetches?.[0]?.path, '/api/account/workspaces')
      assert.equal(diag.rum.slowFetches?.[0]?.durationMs, 2069.2)
      assert.equal(diag.rum.slowFetches?.[0]?.status, 200)

      obs.reset()
      const afterReset = obs.getDiagnostics('15m')
      assert.equal(afterReset.rum.topLongTasks, undefined)
      assert.equal(afterReset.rum.slowFetches, undefined)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('aggregates raw mark samples accurately across batches without percentile-of-percentiles distortion', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    try {
      const accepted1 = obs.recordRumTelemetry({
        marks: {
          'doc-open': {
            count: 5,
            samples: [10, 20, 30, 40, 50, -5, Number.NaN],
          },
          'empty-mark': {
            count: 3,
            samples: [],
          },
        },
      })
      assert.equal(accepted1, 1)

      const accepted2 = obs.recordRumTelemetry({
        marks: {
          'doc-open': {
            samples: [60, 70, 80, 90, 100],
          },
        },
      })
      assert.equal(accepted2, 1)

      const diag = obs.getDiagnostics('15m')
      assert.equal(diag.rum.marks?.['empty-mark'], undefined)
      assert.deepEqual(diag.rum.marks?.['doc-open'], {
        count: 10,
        p50Ms: 50,
        p95Ms: 100,
        maxMs: 100,
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
