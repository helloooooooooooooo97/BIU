import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Context } from 'cordis'
import { afterEach, describe, test, vi } from 'vitest'
import type { Method, RouteContext, RouteHandler, RouteOptions } from '@biu/types/http'
import type { DiagnosticsSnapshot } from '@biu/host-runtime/ports'
import { ObservabilityService, registerObservabilityRoutes } from './index.ts'

afterEach(() => {
  vi.useRealTimers()
})

function createMockHttp() {
  const routes: Array<{ method: Method; pattern: string; handler: RouteHandler; options?: RouteOptions }> = []
  const http = {
    route(method: Method, pattern: string, handler: RouteHandler, options?: RouteOptions) {
      routes.push({ method, pattern, handler, options })
    },
  }
  async function invoke(method: Method, rawPath: string) {
    const url = new URL(rawPath, 'http://localhost')
    const matched = routes.find((r) => r.method === method && r.pattern === url.pathname)
    assert.ok(matched, `No route matched ${method} ${rawPath}`)
    let statusCode = 200
    const resHeaders: Record<string, string> = {}
    let jsonBody: unknown = undefined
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
      end() {},
    } as unknown as ServerResponse
    const req = { headers: {}, socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage
    const routeCtx: RouteContext = {
      req,
      res,
      params: {},
      query: url.searchParams,
      json: async () => null as never,
      bytes: async () => Buffer.alloc(0),
      send(status: number, payload: unknown) {
        statusCode = status
        jsonBody = payload
      },
    }
    await matched.handler(routeCtx)
    return { status: statusCode, headers: resHeaders, json: jsonBody }
  }
  return { http, invoke }
}

describe('PERF-10: /api/ops/diagnostics summary mode & 2s cache', () => {
  test('defaults to summary mode stripping trace spans while preserving spanCount/topSql, supports ?mode=full and full export, and caches 2s per window', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-01T00:00:00Z'))
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    const mock = createMockHttp()

    let getDiagnosticsCalls = 0
    const origGetDiagnostics = obs.getDiagnostics.bind(obs)
    obs.getDiagnostics = ((window?: '5m' | '15m' | '60m') => {
      getDiagnosticsCalls += 1
      return origGetDiagnostics(window)
    }) as typeof obs.getDiagnostics

    registerObservabilityRoutes(ctx, mock.http, obs)

    try {
      await obs.runWithTrace({ method: 'GET', pattern: '/api/items', traceId: 'tr-slow-1' }, async () => {
        obs.recordAuthMs(4)
        obs.recordSpan({ kind: 'sql', name: 'SELECT * FROM items', startOffsetMs: 5, durationMs: 350, status: 'ok' })
        obs.recordHttpFinish({ method: 'GET', pattern: '/api/items', status: 200, totalMs: 420 })
      })

      // 1. Default /api/ops/diagnostics -> summary mode (spans stripped, spanCount preserved)
      const s1 = await mock.invoke('GET', '/api/ops/diagnostics?window=15m')
      assert.equal(s1.status, 200)
      assert.equal(getDiagnosticsCalls, 1)
      const snapSummary = s1.json as DiagnosticsSnapshot
      assert.equal(snapSummary.slowTraces.length, 1)
      assert.equal(snapSummary.slowTraces[0]!.spans, undefined)
      assert.ok((snapSummary.slowTraces[0]!.spanCount ?? 0) >= 2)
      assert.equal(snapSummary.recentTraces?.[0]?.spans, undefined)
      assert.ok((snapSummary.recentTraces?.[0]?.spanCount ?? 0) >= 2)

      // 2. Repeated request within 2s hits short cache (no extra getDiagnostics call)
      vi.advanceTimersByTime(1_000)
      const s2 = await mock.invoke('GET', '/api/ops/diagnostics?window=15m')
      assert.equal(s2.status, 200)
      assert.equal(getDiagnosticsCalls, 1)

      // 3. Different window caches independently
      const s5m = await mock.invoke('GET', '/api/ops/diagnostics?window=5m')
      assert.equal(s5m.status, 200)
      assert.equal(getDiagnosticsCalls, 2)

      // 4. ?mode=full returns full spans without stripping
      const sFull = await mock.invoke('GET', '/api/ops/diagnostics?window=15m&mode=full')
      assert.equal(sFull.status, 200)
      assert.equal(getDiagnosticsCalls, 3)
      const snapFull = sFull.json as DiagnosticsSnapshot
      assert.ok(Array.isArray(snapFull.slowTraces[0]!.spans))
      assert.ok(snapFull.slowTraces[0]!.spans!.length >= 2)
      assert.ok(Array.isArray(snapFull.recentTraces?.[0]?.spans))

      // 5. /api/ops/diagnostics/export always returns full payload with spans
      const exp = await mock.invoke('GET', '/api/ops/diagnostics/export?window=15m')
      assert.equal(exp.status, 200)
      const exported = exp.json as DiagnosticsSnapshot
      assert.ok(Array.isArray(exported.slowTraces[0]!.spans))
      assert.ok(exported.slowTraces[0]!.spans!.length >= 2)

      // 6. Cache expires after 2s
      const callsBeforeExpiry = getDiagnosticsCalls
      vi.advanceTimersByTime(2_100)
      await mock.invoke('GET', '/api/ops/diagnostics?window=15m')
      assert.equal(getDiagnosticsCalls, callsBeforeExpiry + 1)

      // 7. POST /api/ops/reset clears cache immediately
      const callsBeforeReset = getDiagnosticsCalls
      await mock.invoke('POST', '/api/ops/reset')
      const afterReset = await mock.invoke('GET', '/api/ops/diagnostics?window=15m')
      assert.equal(getDiagnosticsCalls, callsBeforeReset + 1)
      assert.equal((afterReset.json as DiagnosticsSnapshot).slowTraces.length, 0)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
