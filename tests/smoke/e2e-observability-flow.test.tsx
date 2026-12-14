/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import * as observabilityPlugin from '@biu/host-observability'
import { apply as applyHttp, type HttpService } from '@biu/host-http'
import { getObservabilityPort, type ObservabilityPort } from '@biu/host-runtime/ports'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { apiJson, invalidateApiInflight } from '@biu/web-client/api-client'
import { flushClientErrors, resetClientLogs } from '@biu/web-client/event-log'
import { flushPerfRum, resetPerfRum, startPerfRum, stopPerfRum } from '@biu/web-client/perf-rum'
import {
  getCurrentRouteTraceContext,
  getRouteTracesSnapshot,
  resetRouteTraces,
  startRouteTracer,
  stopRouteTracer,
} from '@biu/web-client/route-trace'
import { ObservabilityWorkbenchTab } from '@biu/web-diagnostics'
import { installJsdomPolyfills } from './smoke-helpers.ts'

const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  cleanup()
  stopRouteTracer()
  stopPerfRum()
  resetRouteTraces()
  resetPerfRum()
  resetClientLogs()
  invalidateApiInflight()
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!
    await fn()
  }
})

test('Full-stack E2E observability: Frontend Route -> apiJson headers -> HTTP + SQLite + Async Agent spans -> RUM/Error beacons -> ObservabilityWorkbenchTab waterfall', async () => {
  installJsdomPolyfills()

  const dir = mkdtempSync(join(tmpdir(), 'biu-fullstack-e2e-obs-'))
  const dbPath = join(dir, 'biu.sqlite')
  const ctx = new Context()
  const origFetch = globalThis.fetch
  const origSendBeacon = navigator.sendBeacon

  cleanupFns.push(async () => {
    globalThis.fetch = origFetch
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      writable: true,
      value: origSendBeacon,
    })
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  // 1. Boot real backend ObservabilityService + HttpService + real SQLite DB
  const ready = new Promise<number>((resolve) => {
    ctx.on('http/ready', ({ port }) => resolve(port))
  })
  await ctx.plugin(observabilityPlugin, { autoInstallFetch: false })
  await ctx.plugin({ name: 'http', apply: applyHttp }, { port: 0, host: '127.0.0.1', sharePort: 0 })
  const port = await ready
  await new Promise((r) => setTimeout(r, 25))

  const http = ctx.get('http' as never) as unknown as HttpService
  const obs = getObservabilityPort(ctx) as ObservabilityPort
  assert.ok(obs, 'ObservabilityService should be mounted')

  const db = openAndMigrateBiu(dbPath)
  cleanupFns.push(() => db.close())
  db.exec('CREATE TABLE IF NOT EXISTS e2e_docs (id TEXT PRIMARY KEY, title TEXT)')
  db.prepare('INSERT OR REPLACE INTO e2e_docs (id, title) VALUES (?, ?)').run('42', 'Observability Architecture')

  let receivedHeaders: Record<string, string | string[] | undefined> = {}
  let spawnedAgentPromise: Promise<void> | null = null

  http.route(
    'GET',
    '/api/pages/:id',
    async (route) => {
      receivedHeaders = route.req.headers
      const row = db.prepare('SELECT id, title FROM e2e_docs WHERE id = ?').get(route.params.id)
      obs.recordOutboundFetch?.({
        method: 'POST',
        url: 'https://api.openai.com/v1/embeddings?secret=strip-me',
        status: 200,
        durationMs: 18.4,
      })

      // Spawn a derived async Agent turn inheriting the request's traceId as parentTraceId
      const parentTrace = obs.currentTrace()
      if (parentTrace) {
        spawnedAgentPromise = Promise.resolve().then(async () => {
          await obs.runWithTrace(
            {
              method: 'AGENT',
              pattern: 'agent:turn',
              workspaceId: 'ws-demo',
              parentTraceId: parentTrace.traceId,
              clientRoute: parentTrace.clientRoute,
              kind: 'agent',
            } as Parameters<ObservabilityPort['runWithTrace']>[0],
            async () => {
              obs.recordLlmMetric({
                ttftMs: 45,
                totalMs: 120,
              })
              obs.recordSpan?.({
                kind: 'llm',
                name: 'openai:gpt-4.1',
                startOffsetMs: 2,
                durationMs: 42,
                status: 'ok',
                meta: { provider: 'openai', model: 'gpt-4.1', inputTokens: 320, outputTokens: 64 },
              })
              db.prepare('SELECT id, title FROM e2e_docs WHERE id = ?').get('42')
            },
          )
        })
      }

      route.send(200, { doc: row })
    },
    { scope: 'public' },
  )

  http.route(
    'GET',
    '/api/broken-widget',
    (route) => {
      db.prepare('SELECT id FROM e2e_docs WHERE id = ?').get('42')
      route.send(500, { error: 'Widget query crashed' })
    },
    { scope: 'public' },
  )

  // 2. Bridge jsdom relative URLs & sendBeacon to the real local HTTP server
  const baseOrigin = `http://127.0.0.1:${port}`
  const pendingBeacons: Promise<unknown>[] = []
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === 'string' && input.startsWith('/')) {
      return origFetch(`${baseOrigin}${input}`, init)
    }
    return origFetch(input, init)
  }) as typeof fetch

  Object.defineProperty(navigator, 'sendBeacon', {
    configurable: true,
    writable: true,
    value: (url: string, body?: BodyInit | null) => {
      const target = url.startsWith('/') ? `${baseOrigin}${url}` : url
      const p = (async () => {
        const text =
          typeof body === 'string'
            ? body
            : body && typeof (body as Blob).text === 'function'
              ? await (body as Blob).text()
              : body
                ? await new Response(body).text()
                : ''
        return origFetch(target, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: text,
        })
      })()
      pendingBeacons.push(p)
      return true
    },
  })

  // 3. Start frontend RUM + Route Tracer and navigate to a business route
  window.history.replaceState({}, '', '/')
  startPerfRum()
  startRouteTracer()

  window.history.pushState({}, '', '/w/550e8400-e29b-41d4-a716-446655440000/pages/42')
  const routeCtx = getCurrentRouteTraceContext()
  assert.ok(routeCtx, 'Active frontend route trace context should exist after pushState')
  assert.equal(routeCtx.route, '/w/:id/pages/:id')
  const navId = routeCtx.navId
  assert.match(navId, /^[0-9a-f]{16}$/)

  // 4. Fire real frontend API calls under this route navigation (one 200 OK, one 500 error)
  const pageRes = await apiJson<{ doc: { id: string; title: string } }>('/api/pages/42')
  assert.equal(pageRes.doc.title, 'Observability Architecture')

  let caughtTraceId = ''
  await assert.rejects(
    async () => {
      await apiJson('/api/broken-widget')
    },
    (err: unknown) => {
      const apiErr = err as { status?: number; traceId?: string; navId?: string }
      assert.equal(apiErr.status, 500)
      assert.ok(apiErr.traceId, 'ApiHttpError should carry backend X-Trace-Id')
      assert.equal(apiErr.navId, navId)
      caughtTraceId = apiErr.traceId!
      return true
    },
  )

  if (spawnedAgentPromise) await spawnedAgentPromise

  // Verify backend received exact E2E correlation headers over the wire
  assert.equal(receivedHeaders['x-parent-trace-id'], navId)
  assert.equal(receivedHeaders['x-client-route'], '/w/:id/pages/:id')
  assert.ok(typeof receivedHeaders['x-request-id'] === 'string' && receivedHeaders['x-request-id'].length === 16)

  // Wait for frontend route trace 250ms quiet window to settle, then flush RUM & client errors
  await new Promise((r) => setTimeout(r, 320))
  const localRoutes = getRouteTracesSnapshot()
  const settledNav = localRoutes.find((r) => r.navId === navId)
  assert.ok(settledNav, 'Frontend route trace should settle in browser snapshot')
  assert.equal(settledNav.fetchCount, 2)
  assert.equal(settledNav.errorCount, 1)

  flushPerfRum(true)
  flushClientErrors()
  await Promise.all(pendingBeacons)

  // 5. Verify GET /api/ops/traces/:navId joins routeTrace + child HTTP traces + 2nd-hop async agent trace
  const lookupRes = await origFetch(`${baseOrigin}/api/ops/traces/${navId}`)
  assert.equal(lookupRes.status, 200)
  const lookupBody = (await lookupRes.json()) as {
    routeTrace?: { navId: string; route: string }
    relatedTraces?: Array<{ traceId: string; kind?: string; pattern: string; spans?: Array<{ kind: string; name: string }> }>
  }
  assert.equal(lookupBody.routeTrace?.navId, navId)
  assert.ok((lookupBody.relatedTraces?.length ?? 0) >= 3, 'Should join both HTTP traces and derived async agent trace')
  assert.ok(lookupBody.relatedTraces?.some((t) => t.kind === 'agent' && t.pattern === 'agent:turn'))
  assert.ok(lookupBody.relatedTraces?.some((t) => t.traceId === caughtTraceId))

  // 6. Render dedicated ObservabilityWorkbenchTab against the live backend and verify waterfall UI
  const view = render(<ObservabilityWorkbenchTab mode="workbench" active={true} initialNavId={navId} />)

  await waitFor(() => {
    assert.ok(view.getByTestId('diag-tab-e2e-traces'))
    assert.ok(view.getByTestId('diag-e2e-waterfall'))
    assert.ok(view.getByTestId('diag-e2e-bar-route'))
  })

  // Waterfall displays the route pattern, child fetch rows, backend spans, async agent layer, and auto-reported 5xx client error
  assert.ok(view.container.textContent?.includes('/w/:id/pages/:id'))
  assert.ok(view.getByTestId('diag-e2e-fetch-row-0'))
  assert.ok(view.getByTestId('diag-e2e-layer-async'))
  assert.ok(view.getByTestId('diag-e2e-client-error-0'))

  // Clicking a backend SQL/outbound span opens the Span Detail Inspector with exact metadata
  const spanButtons = view.container.querySelectorAll('[data-testid^="diag-e2e-span-"]')
  assert.ok(spanButtons.length > 0, 'Backend spans should be rendered inside the E2E waterfall')
  fireEvent.click(spanButtons[0]!)
  await waitFor(() => {
    assert.ok(view.getByTestId('diag-e2e-inspector'))
    assert.ok(view.getByTestId('diag-e2e-inspector-span-name').textContent?.trim().length)
  })
})
