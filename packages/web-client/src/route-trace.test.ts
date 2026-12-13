/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, describe, it, vi } from 'vitest'
import { apiFetch, ApiHttpError, apiJson, invalidateApiInflight } from './api-client.ts'
import { flushClientErrors, resetClientLogs } from './event-log.ts'
import { flushPerfRum, getPerfSnapshot, resetPerfRum, startPerfRum, stopPerfRum } from './perf-rum.ts'
import {
  drainPendingRouteTraces,
  generateTraceHex16,
  getCurrentRouteTraceContext,
  getRouteTracesSnapshot,
  isObservabilityRoutePath,
  isObservabilitySelfApiPath,
  normalizeClientRoute,
  resetRouteTraces,
  ROUTE_NAV_INITIAL_QUIET_MS,
  ROUTE_SETTLE_MAX_MS,
  ROUTE_SETTLE_QUIET_MS,
  sanitizeRawRoutePath,
  startRouteActionTrace,
  startRouteTracer,
  stopRouteTracer,
  subscribeRouteTraces,
} from './route-trace.ts'
import { resetWorkspaceEndpoint, setWorkspaceEndpoint } from './workspace-transport.ts'

afterEach(() => {
  stopRouteTracer()
  resetRouteTraces()
  stopPerfRum()
  resetPerfRum()
  resetClientLogs()
  resetWorkspaceEndpoint()
  invalidateApiInflight()
  window.history.replaceState({}, '', '/')
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('@biu/web-client/route-trace', () => {
  it('normalizes routes, sanitizes raw paths, generates 16-hex IDs, and identifies observability self-paths', () => {
    const id = generateTraceHex16()
    assert.match(id, /^[0-9a-f]{16}$/)

    assert.equal(normalizeClientRoute('/'), '/')
    assert.equal(
      normalizeClientRoute('/w/550e8400-e29b-41d4-a716-446655440000/pages/12345?view=table#row-1'),
      '/w/:id/pages/:id',
    )
    assert.equal(
      normalizeClientRoute('/s/opaque_share_token_longer_than_24_chars?preview=1'),
      '/s/:id',
    )
    assert.equal(
      normalizeClientRoute('/a/b/c/d/e/f/g/h'),
      '/a/b/c/d/e/f',
    )
    assert.equal(sanitizeRawRoutePath('/w/ws-1/pages/doc-9?secret=token#top'), '/w/ws-1/pages/doc-9')

    assert.equal(isObservabilityRoutePath('/observability'), true)
    assert.equal(isObservabilityRoutePath('/w/ws-1/observability'), true)
    assert.equal(isObservabilityRoutePath('/diagnostics'), true)
    assert.equal(isObservabilityRoutePath('/settings/diagnostics?tab=e2e-traces'), true)
    assert.equal(isObservabilityRoutePath('/pages/123'), false)

    assert.equal(isObservabilitySelfApiPath('/metrics'), true)
    assert.equal(isObservabilitySelfApiPath('/api/ops'), true)
    assert.equal(isObservabilitySelfApiPath('/api/ops/rum'), true)
    assert.equal(isObservabilitySelfApiPath('/api/ops/traces/abc123?full=1'), true)
    assert.equal(isObservabilitySelfApiPath('/api/snapshot'), false)
  })

  it('captures initial boot, pushState, replaceState (only on pathname change), popstate, and ignores observability views', () => {
    vi.useFakeTimers()
    window.history.replaceState({}, '', '/w/550e8400-e29b-41d4-a716-446655440000/pages/42?tab=doc')

    let notifications = 0
    const unsub = subscribeRouteTraces(() => {
      notifications += 1
    })

    const stopA = startRouteTracer()
    const stopB = startRouteTracer()
    assert.equal(stopA, stopB, 'startRouteTracer must be idempotent')

    const initialCtx = getCurrentRouteTraceContext()
    assert.ok(initialCtx)
    assert.match(initialCtx.navId, /^[0-9a-f]{16}$/)
    assert.equal(initialCtx.route, '/w/:id/pages/:id')

    // 0-fetch navigation must NOT settle at 250ms; it waits ROUTE_NAV_INITIAL_QUIET_MS (450ms) after frameReady
    vi.advanceTimersByTime(ROUTE_SETTLE_QUIET_MS + 50)
    assert.equal(getRouteTracesSnapshot({ includeActive: false }).length, 0)

    // Settle initial 0-fetch navigation after ROUTE_NAV_INITIAL_QUIET_MS
    vi.advanceTimersByTime(ROUTE_NAV_INITIAL_QUIET_MS)
    let snap = getRouteTracesSnapshot({ includeActive: false })
    assert.equal(snap.length, 1)
    assert.equal(snap[0]?.navId, initialCtx.navId)
    assert.equal(snap[0]?.trigger, 'initial')
    assert.equal(snap[0]?.route, '/w/:id/pages/:id')
    assert.equal(snap[0]?.rawPath, '/w/550e8400-e29b-41d4-a716-446655440000/pages/42')
    assert.ok(notifications >= 1)

    // replaceState that only changes query/hash must NOT create a new route trace
    window.history.replaceState({}, '', '/w/550e8400-e29b-41d4-a716-446655440000/pages/42?tab=comments#bottom')
    vi.advanceTimersByTime(ROUTE_NAV_INITIAL_QUIET_MS + 50)
    assert.equal(getRouteTracesSnapshot({ includeActive: false }).length, 1)
    assert.equal(getCurrentRouteTraceContext()?.navId, initialCtx.navId)

    // Switching to /observability or /settings/diagnostics must NOT emit or overwrite business route traces
    window.history.pushState({}, '', '/observability')
    vi.advanceTimersByTime(ROUTE_NAV_INITIAL_QUIET_MS + 50)
    window.history.pushState({}, '', '/w/ws-1/diagnostics')
    vi.advanceTimersByTime(ROUTE_NAV_INITIAL_QUIET_MS + 50)
    assert.equal(getRouteTracesSnapshot().length, 1)
    assert.equal(getCurrentRouteTraceContext()?.navId, initialCtx.navId)

    // Navigating to a real business route via pushState creates a 'push' trace
    window.history.pushState({}, '', '/channels/general')
    const pushCtx = getCurrentRouteTraceContext()
    assert.ok(pushCtx && pushCtx.navId !== initialCtx.navId)
    assert.equal(pushCtx.route, '/channels/general')
    vi.advanceTimersByTime(ROUTE_NAV_INITIAL_QUIET_MS + 50)

    // replaceState to a different pathname creates a 'replace' trace
    window.history.replaceState({}, '', '/agents/999')
    const replaceCtx = getCurrentRouteTraceContext()
    assert.ok(replaceCtx && replaceCtx.navId !== pushCtx.navId)
    assert.equal(replaceCtx.route, '/agents/:id')
    vi.advanceTimersByTime(ROUTE_NAV_INITIAL_QUIET_MS + 50)

    // popstate to another pathname creates a 'popstate' trace
    const origStop = stopA
    origStop()
    // Move URL before popstate using raw replaceState then restart or simulate browser back URL change + popstate
    stopRouteTracer()
    window.history.replaceState({}, '', '/agents/999')
    startRouteTracer()
    vi.advanceTimersByTime(ROUTE_NAV_INITIAL_QUIET_MS + 50)
    const beforePopCount = getRouteTracesSnapshot({ includeActive: false }).length

    // Simulate browser updating location on back navigation without going through pushState wrapper:
    // stop wrapper temporarily? Even simpler: popstate checks current window.location.pathname vs lastLocationPathname
    // Let's use History.prototype.replaceState directly to mimic native browser back URL update!
    History.prototype.replaceState.call(window.history, {}, '', '/pages/777')
    window.dispatchEvent(new PopStateEvent('popstate'))
    vi.advanceTimersByTime(ROUTE_NAV_INITIAL_QUIET_MS + 50)

    snap = getRouteTracesSnapshot({ includeActive: false })
    assert.equal(snap.length, beforePopCount + 1)
    assert.equal(snap[0]?.trigger, 'popstate')
    assert.equal(snap[0]?.route, '/pages/:id')
    assert.equal(snap[0]?.rawPath, '/pages/777')

    unsub()
  })

  it('correlates concurrent apiFetch waterfall, preserves apiJson GET singleflight, skips /api/ops/* & third-party CORS, and settles after quiet window', async () => {
    vi.useFakeTimers()
    window.history.replaceState({}, '', '/pages/101')
    startRouteTracer()
    const navCtx = getCurrentRouteTraceContext()
    assert.ok(navCtx)

    const seenRequests: Array<{
      url: string
      reqId: string | null
      parentTraceId: string | null
      clientRoute: string | null
    }> = []

    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })

    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const h = new Headers(init?.headers)
      seenRequests.push({
        url,
        reqId: h.get('x-request-id'),
        parentTraceId: h.get('x-parent-trace-id'),
        clientRoute: h.get('x-client-route'),
      })

      if (url.startsWith('/api/db/slow')) {
        await slowGate
        return new Response(JSON.stringify({ rows: [] }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'X-Trace-Id': 'backend-trace-slow-1',
          },
        })
      }

      if (url.startsWith('/api/pages/101')) {
        return new Response(JSON.stringify({ id: '101' }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-trace-id': 'backend-trace-page-101',
          },
        })
      }

      if (url.startsWith('/api/failing-404')) {
        return new Response(JSON.stringify({ error: 'not found', code: 'NOT_FOUND' }), {
          status: 404,
          headers: {
            'content-type': 'application/json',
            'X-Trace-Id': 'backend-trace-404',
          },
        })
      }

      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    try {
      // 1. Concurrent apiJson GETs must still singleflight-deduplicate into 1 HTTP request!
      const dedupPromise = Promise.all([
        apiJson<{ id: string }>('/api/pages/101?include=meta', undefined, { dedupeHoldMs: 100 }),
        apiJson<{ id: string }>('/api/pages/101?include=meta', undefined, { dedupeHoldMs: 100 }),
      ])
      // 2. Concurrent slow fetch + 404 fetch
      const slowPromise = apiFetch('/api/db/slow?workspace=ws1')
      const errPromise = apiFetch('/api/failing-404')
      // 3. Self-observability & external third-party URLs must NOT receive tracing headers or enter route waterfall
      const opsPromise = apiFetch('/api/ops/diagnostics?window=15m')
      const metricsPromise = apiFetch('/metrics')
      const externalPromise = apiFetch('https://api.stripe.example/api/v1/charges')

      await Promise.all([dedupPromise, errPromise, opsPromise, metricsPromise, externalPromise])

      // Advancing past quiet window while `slowPromise` is still in flight MUST NOT settle prematurely
      vi.advanceTimersByTime(ROUTE_SETTLE_QUIET_MS + 100)
      assert.equal(getRouteTracesSnapshot({ includeActive: false }).length, 0)

      // Advance time by 350ms so slowPromise crosses SLOW_FETCH_THRESHOLD_MS (300ms), then release
      vi.advanceTimersByTime(250)
      releaseSlow()
      await slowPromise

      // Now 0 in-flight fetches: settle triggers after ROUTE_SETTLE_QUIET_MS
      vi.advanceTimersByTime(ROUTE_SETTLE_QUIET_MS + 50)

      const settled = getRouteTracesSnapshot({ includeActive: false })
      assert.equal(settled.length, 1)
      const trace = settled[0]!
      assert.equal(trace.navId, navCtx.navId)
      assert.equal(trace.route, '/pages/:id')
      assert.equal(trace.fetchCount, 3)
      assert.equal(trace.errorCount, 1)
      assert.equal(trace.fetches?.length, 3)

      const paths = trace.fetches!.map((f) => f.path)
      assert.deepEqual(paths, ['/api/pages/:id', '/api/failing-404', '/api/db/slow'])
      assert.equal(trace.fetches![0]?.traceId, 'backend-trace-page-101')
      assert.equal(trace.fetches![1]?.traceId, 'backend-trace-404')
      assert.equal(trace.fetches![1]?.error, true)
      assert.equal(trace.fetches![1]?.status, 404)
      assert.equal(trace.fetches![2]?.traceId, 'backend-trace-slow-1')
      assert.ok(trace.fetches![2]!.durationMs >= 300)

      // Verify singleflight deduplication: /api/pages/101 was only fetched ONCE
      const pageCalls = seenRequests.filter((r) => r.url.startsWith('/api/pages/101'))
      assert.equal(pageCalls.length, 1)
      assert.match(pageCalls[0]?.reqId ?? '', /^[0-9a-f]{16}$/)
      assert.equal(pageCalls[0]?.parentTraceId, navCtx.navId)
      assert.equal(pageCalls[0]?.clientRoute, '/pages/:id')

      // Verify /api/ops/*, /metrics, and external third-party URLs had NO tracing headers injected
      for (const skippedUrl of [
        '/api/ops/diagnostics?window=15m',
        '/metrics',
        'https://api.stripe.example/api/v1/charges',
      ]) {
        const hit = seenRequests.find((r) => r.url === skippedUrl)
        assert.ok(hit, `expected ${skippedUrl} to be called`)
        assert.equal(hit.reqId, null)
        assert.equal(hit.parentTraceId, null)
        assert.equal(hit.clientRoute, null)
      }

      // Verify slow fetch in perf-rum was tagged with traceId + navId
      const perfSnap = getPerfSnapshot()
      assert.equal(perfSnap.slowFetches?.length, 1)
      assert.equal(perfSnap.slowFetches?.[0]?.path, '/api/db/slow')
      assert.equal(perfSnap.slowFetches?.[0]?.traceId, 'backend-trace-slow-1')
      assert.equal(perfSnap.slowFetches?.[0]?.navId, navCtx.navId)

      // Verify active cloud workspace origin URLs DO get traced cleanly
      setWorkspaceEndpoint({
        mode: 'cloud',
        origin: 'https://cloud.biu.example',
        workspaceId: 'ws-cloud-1',
        token: 'tok-cloud-1',
      })
      const actionNavId = startRouteActionTrace('cloud-query')
      await apiFetch('https://cloud.biu.example/api/db/list?path=/pages')
      const cloudReq = seenRequests.find((r) => r.url.startsWith('https://cloud.biu.example/api/db/list'))
      assert.ok(cloudReq)
      assert.match(cloudReq.reqId ?? '', /^[0-9a-f]{16}$/)
      assert.equal(cloudReq.parentTraceId, actionNavId)
      assert.equal(cloudReq.clientRoute, '/pages/:id')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('captures +320ms delayed useEffect fetches in navigation trace and opens distinct action traces for post-settle requests without leaking closed navIds', async () => {
    vi.useFakeTimers()
    window.history.replaceState({}, '', '/channels/team')
    startRouteTracer()
    const initialNavId = getCurrentRouteTraceContext()?.navId
    assert.ok(initialNavId)

    const seenRequests: Array<{ url: string; parentTraceId: string | null }> = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      vi.advanceTimersByTime(45)
      seenRequests.push({
        url: String(input),
        parentTraceId: new Headers(init?.headers).get('x-parent-trace-id'),
      })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    try {
      // 1. Delayed lazy chunk / React useEffect fetch at +320ms (> 250ms, < 450ms) MUST attach to initial navigation trace
      vi.advanceTimersByTime(320)
      assert.equal(getRouteTracesSnapshot({ includeActive: false }).length, 0)
      await apiFetch('/api/channels/team/messages')
      assert.equal(seenRequests[0]?.parentTraceId, initialNavId)

      // Once fetchCount > 0 and inflightCount === 0, navigation settles after standard 250ms ROUTE_SETTLE_QUIET_MS
      vi.advanceTimersByTime(ROUTE_SETTLE_QUIET_MS + 30)
      let settled = getRouteTracesSnapshot({ includeActive: false })
      assert.equal(settled.length, 1)
      assert.equal(settled[0]?.navId, initialNavId)
      assert.equal(settled[0]?.trigger, 'initial')
      assert.equal(settled[0]?.fetchCount, 1)
      assert.ok((settled[0]?.durationMs ?? 0) >= 360)

      // While idle, getCurrentRouteTraceContext still preserves the last settled route context for RUM/error attribution
      assert.equal(getCurrentRouteTraceContext()?.route, '/channels/team')
      assert.equal(getCurrentRouteTraceContext()?.navId, initialNavId)

      // 2. Post-settle mutation at +1250ms (~600ms after settle) MUST immediately open a distinct 'action' trace
      // and NEVER stamp the already-settled navigation's navId onto x-parent-trace-id!
      vi.advanceTimersByTime(605)
      await apiFetch('/api/db/saved-views', { method: 'POST' })
      const firstActionNavId = seenRequests[1]?.parentTraceId
      assert.ok(firstActionNavId && firstActionNavId !== initialNavId)
      assert.match(firstActionNavId, /^[0-9a-f]{16}$/)

      // Another request in the same burst (within 250ms quiet window) coalesces into the same open 'action' trace
      vi.advanceTimersByTime(80)
      await apiFetch('/api/channels/team/send', { method: 'POST' })
      assert.equal(seenRequests[2]?.parentTraceId, firstActionNavId)

      vi.advanceTimersByTime(ROUTE_SETTLE_QUIET_MS + 30)
      settled = getRouteTracesSnapshot({ includeActive: false })
      assert.equal(settled.length, 2)
      assert.equal(settled[0]?.navId, firstActionNavId)
      assert.equal(settled[0]?.trigger, 'action')
      assert.equal(settled[0]?.fetchCount, 2)
      assert.ok((settled[0]?.durationMs ?? 0) >= 170)
      // Initial navigation trace remains immutable (fetchCount still 1)
      assert.equal(settled[1]?.navId, initialNavId)
      assert.equal(settled[1]?.fetchCount, 1)

      // 3. Background fetch while viewing /observability must NOT stamp a closed business navId onto x-parent-trace-id
      window.history.pushState({}, '', '/observability')
      await apiFetch('/api/channels/team/poll')
      assert.equal(seenRequests[3]?.parentTraceId, null)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('enforces 5000ms max settle cap, bounds fetches to 30, and attaches traceId/navId to ApiHttpError & 5xx client errors', async () => {
    vi.useFakeTimers()
    window.history.replaceState({}, '', '/database/88')
    startPerfRum()
    startRouteTracer()
    const navId = getCurrentRouteTraceContext()?.navId
    assert.ok(navId)

    const beacons: Array<{ url: string; payload: unknown }> = []
    const prevBeacon = navigator.sendBeacon
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: (url: string, data?: BodyInit | null) => {
        if (typeof data === 'string') {
          beacons.push({ url, payload: JSON.parse(data) })
        } else if (data instanceof Blob) {
          // Read synchronously via FileReader fallback or text promise in test below
          void data.text().then((txt) => beacons.push({ url, payload: JSON.parse(txt) }))
        }
        return true
      },
    })

    let releaseHanging!: () => void
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/hanging')) {
        await new Promise<void>((r) => {
          releaseHanging = r
        })
        return new Response('{}', { status: 200 })
      }
      if (url.includes('/boom-503')) {
        return new Response(JSON.stringify({ error: 'db unavailable', code: 'SERVICE_UNAVAILABLE' }), {
          status: 503,
          headers: {
            'content-type': 'application/json',
            'X-Trace-Id': 'srv-503-trace-xyz',
          },
        })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    try {
      // Fire 35 fast fetches + 1 503 error + 1 hanging stream
      for (let i = 0; i < 35; i += 1) {
        await apiFetch(`/api/db/item/${i}`)
      }
      await assert.rejects(
        () => apiJson('/api/boom-503?retry=0', { method: 'POST' }),
        (err: unknown) =>
          err instanceof ApiHttpError &&
          err.status === 503 &&
          err.traceId === 'srv-503-trace-xyz' &&
          err.navId === navId,
      )

      const hanging = apiFetch('/api/db/hanging')
      // Advance to ROUTE_SETTLE_MAX_MS (5000ms) -> forces settle despite hanging request
      vi.advanceTimersByTime(ROUTE_SETTLE_MAX_MS + 50)

      const settled = getRouteTracesSnapshot({ includeActive: false })
      assert.equal(settled.length, 1)
      assert.equal(settled[0]?.navId, navId)
      assert.equal(settled[0]?.fetchCount, 36)
      assert.equal(settled[0]?.errorCount, 1)
      assert.equal(settled[0]?.fetches?.length, 30, 'fetches array must be bounded at 30 items')

      // Client error already auto-flushed at 1500ms debounce during the 5000ms advance; flush newly settled RUM route trace now
      flushClientErrors()
      assert.equal(flushPerfRum(), true)
      vi.useRealTimers()
      await new Promise((r) => setTimeout(r, 15))

      const errBeacon = beacons.find((b) => b.url === '/api/ops/client-errors')
      assert.ok(errBeacon)
      const errors = (errBeacon.payload as { errors: Array<Record<string, unknown>> }).errors
      assert.equal(errors.length, 1)
      assert.equal(errors[0]?.source, 'api-http-5xx')
      assert.equal(errors[0]?.message, 'POST /api/boom-503 failed (503)')
      assert.equal(errors[0]?.route, '/database/:id')
      assert.equal(errors[0]?.traceId, 'srv-503-trace-xyz')
      assert.equal(errors[0]?.navId, navId)

      const rumBeacon = beacons.find((b) => b.url === '/api/ops/rum')
      assert.ok(rumBeacon)
      const routeTraces = (rumBeacon.payload as { routeTraces?: Array<{ navId: string }> }).routeTraces
      assert.equal(routeTraces?.length, 1)
      assert.equal(routeTraces?.[0]?.navId, navId)
      assert.equal(drainPendingRouteTraces().length, 0)

      releaseHanging()
      await hanging
    } finally {
      globalThis.fetch = origFetch
      Object.defineProperty(navigator, 'sendBeacon', {
        configurable: true,
        value: prevBeacon,
      })
    }
  })
})
