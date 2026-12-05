import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Context } from 'cordis'
import { afterEach, describe, test } from 'vitest'
import type { Method, RouteContext, RouteHandler, RouteOptions } from '@biu/types/http'
import { runWithAccount } from '@biu/host-plugin-loader/data-dir'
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
})
