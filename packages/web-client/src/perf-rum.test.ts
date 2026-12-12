/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import {
  AUTO_FLUSH_DELAY_MS,
  flushPerfRum,
  getPerfSnapshot,
  getRouteTracesSnapshot,
  markPerfEnd,
  markPerfStart,
  normalizeSlowFetchPath,
  percentile,
  recordLongTaskSample,
  recordPerfSample,
  recordSlowFetch,
  recordWebVital,
  resetPerfRum,
  startPerfRum,
  startRouteActionTrace,
  stopPerfRum,
  subscribeRouteTraces,
} from './perf-rum.ts'
import { notifyRouteFetchStart, resetRouteTraces, ROUTE_SETTLE_QUIET_MS, stopRouteTracer } from './route-trace.ts'

afterEach(() => {
  stopRouteTracer()
  resetRouteTraces()
  stopPerfRum()
  resetPerfRum()
  vi.useRealTimers()
})

test('percentile computes p50 and p95 accurately and handles empty arrays', () => {
  assert.equal(percentile([], 95), 0)
  const samples = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]
  assert.equal(percentile(samples, 50), 50)
  assert.equal(percentile(samples, 95), 100)
})

test('markPerfStart / markPerfEnd and recordPerfSample maintain bounded rolling statistics', () => {
  assert.equal(markPerfEnd('missing'), null)

  markPerfStart('cold-boot')
  const elapsed = markPerfEnd('cold-boot')
  assert.ok(elapsed !== null && elapsed >= 0)
  assert.equal(markPerfEnd('cold-boot'), null)

  for (let i = 1; i <= 60; i += 1) {
    recordPerfSample('record-switch', i)
  }
  const snap = getPerfSnapshot()
  assert.equal(snap.marks['record-switch']?.count, 50)
  assert.equal(snap.marks['record-switch']?.lastMs, 60)
  assert.equal(snap.marks['record-switch']?.maxMs, 60)
  assert.equal(snap.marks['record-switch']?.p50Ms, 35)
  assert.equal(snap.marks['record-switch']?.p95Ms, 58)
})

test('startPerfRum is idempotent and exposes window.__BIU_PERF__ cleanly in jsdom', () => {
  const stopA = startPerfRum()
  const stopB = startPerfRum()
  assert.equal(stopA, stopB)
  const api = (window as Window & { __BIU_PERF__?: { snapshot: () => ReturnType<typeof getPerfSnapshot>; flush: () => boolean } }).__BIU_PERF__
  assert.ok(api && typeof api.snapshot === 'function' && typeof api.flush === 'function')
  recordPerfSample('view-switch', 12.4)
  assert.equal(api.snapshot().marks['view-switch']?.lastMs, 12.4)
})

test('records web-vitals (LCP/INP/CLS/TTFB/FCP) and flushes batched sendBeacon to /api/ops/rum on pagehide', async () => {
  const beacons: Array<{ url: string; body: BodyInit | null | undefined }> = []
  const prevSendBeacon = navigator.sendBeacon
  window.history.replaceState({}, '', '/')
  Object.defineProperty(navigator, 'sendBeacon', {
    configurable: true,
    value: (url: string, data?: BodyInit | null) => {
      beacons.push({ url, body: data })
      return true
    },
  })
  try {
    startPerfRum()
    // Empty flush is a no-op
    assert.equal(flushPerfRum(), false)
    assert.equal(beacons.length, 0)

    recordWebVital('LCP', 412.34)
    recordWebVital('INP', 28.6)
    recordWebVital('CLS', 0.01234)
    recordWebVital('TTFB', 19.2)
    recordWebVital('FCP', 180.5)

    const snap = getPerfSnapshot()
    assert.equal(snap.fcpMs, 180.5)
    assert.deepEqual(snap.vitals, {
      lcpMs: 412.3,
      inpMs: 28.6,
      cls: 0.0123,
      ttfbMs: 19.2,
      fcpMs: 180.5,
    })

    window.dispatchEvent(new Event('pagehide'))
    assert.equal(beacons.length, 1)
    assert.equal(beacons[0]?.url, '/api/ops/rum')

    const rawBody = beacons[0]?.body
    const parsed = JSON.parse(
      rawBody instanceof Blob ? await rawBody.text() : String(rawBody ?? '{}'),
    ) as {
      ts: number
      path: string
      metrics: Array<{ name: string; value: number; route: string; ts: number }>
      longTasks: { count: number; maxMs: number; totalBlockingMs: number }
      marks: Record<string, unknown>
    }
    assert.equal(typeof parsed.ts, 'number')
    assert.equal(parsed.path, '/')
    assert.equal(parsed.metrics.length, 5)
    assert.deepEqual(
      parsed.metrics.map(({ name, value, route }) => ({ name, value, route })),
      [
        { name: 'LCP', value: 412.3, route: '/' },
        { name: 'INP', value: 28.6, route: '/' },
        { name: 'CLS', value: 0.0123, route: '/' },
        { name: 'TTFB', value: 19.2, route: '/' },
        { name: 'FCP', value: 180.5, route: '/' },
      ],
    )
    for (const metric of parsed.metrics) {
      assert.equal(typeof metric.ts, 'number')
    }
    assert.deepEqual(parsed.longTasks, { count: 0, maxMs: 0, totalBlockingMs: 0 })

    // Subsequent pagehide without new samples does not re-send duplicate beacon
    window.dispatchEvent(new Event('pagehide'))
    assert.equal(beacons.length, 1)
  } finally {
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: prevSendBeacon,
    })
  }
})

test('captures LoAF / longtask attribution and slow /api/* fetches (excluding /api/ops/rum) via PerformanceObserver and flushes top samples', async () => {
  const prevPO = globalThis.PerformanceObserver
  const prevSendBeacon = navigator.sendBeacon
  const observed: Array<{ type: string; cb: (list: { getEntries: () => unknown[] }) => void }> = []
  const beacons: string[] = []

  class MockPerformanceObserver {
    static supportedEntryTypes = ['long-animation-frame', 'resource']
    private readonly cb: (list: { getEntries: () => unknown[] }) => void
    constructor(cb: (list: { getEntries: () => unknown[] }) => void) {
      this.cb = cb
    }
    observe(opts: { type?: string }) {
      if (opts.type) observed.push({ type: opts.type, cb: this.cb })
    }
    disconnect() {}
  }

  Object.defineProperty(globalThis, 'PerformanceObserver', {
    configurable: true,
    value: MockPerformanceObserver,
  })
  Object.defineProperty(navigator, 'sendBeacon', {
    configurable: true,
    value: (_url: string, data?: BodyInit | null) => {
      if (typeof data === 'string') beacons.push(data)
      else if (data instanceof Blob) {
        beacons.push('__BLOB__')
      }
      return true
    },
  })

  try {
    // Path normalization strips tokens & excludes /api/ops/rum
    assert.equal(normalizeSlowFetchPath('/api/account/workspaces?token=abc'), '/api/account/workspaces')
    assert.equal(normalizeSlowFetchPath('/api/pages/12345?secret=xyz'), '/api/pages/:id')
    assert.equal(normalizeSlowFetchPath('/api/ops/rum'), null)
    assert.equal(normalizeSlowFetchPath('/assets/app.js'), null)

    startPerfRum()
    const loafObserver = observed.find((o) => o.type === 'long-animation-frame')
    const resourceObserver = observed.find((o) => o.type === 'resource')
    assert.ok(loafObserver)
    assert.ok(resourceObserver)

    // Emit 7 LoAF entries -> flush should keep top 5 slowest
    loafObserver.cb({
      getEntries: () =>
        [80, 120, 703, 210, 450, 95, 310].map((d, idx) => ({
          name: 'long-animation-frame',
          duration: d,
          blockingDuration: d - 50,
          scripts: [
            {
              duration: d - 10,
              sourceURL: `http://localhost/assets/chunk-${idx}.js?hash=secret`,
              sourceFunctionName: 'renderTree',
            },
          ],
        })),
    })

    // Emit slow + fast + /api/ops/rum resource entries
    const testOrigin =
      window.location.origin && window.location.origin !== 'null' ? window.location.origin : 'http://localhost'
    resourceObserver.cb({
      getEntries: () => [
        { initiatorType: 'fetch', name: `${testOrigin}/api/account/cloud?token=abc`, duration: 1853.4, responseStatus: 200 },
        { initiatorType: 'fetch', name: `${testOrigin}/api/ops/rum`, duration: 900, responseStatus: 200 },
        { initiatorType: 'fetch', name: `${testOrigin}/api/fast`, duration: 40, responseStatus: 200 },
        { initiatorType: 'script', name: `${testOrigin}/api/not-fetch`, duration: 800, responseStatus: 200 },
      ],
    })

    const snap = getPerfSnapshot()
    assert.equal(snap.longTasks.count, 7)
    assert.equal(snap.longTasks.maxMs, 703)
    assert.equal(snap.longTasks.samples?.[0]?.durationMs, 703)
    assert.equal(snap.longTasks.samples?.[0]?.script, '/assets/chunk-2.js#renderTree')
    assert.equal(snap.slowFetches?.length, 1)
    assert.equal(snap.slowFetches?.[0]?.path, '/api/account/cloud')
    assert.equal(snap.slowFetches?.[0]?.durationMs, 1853.4)
    assert.equal(snap.slowFetches?.[0]?.status, 200)

    // Capture full JSON body by using a string-capable sendBeacon spy
    let flushedPayload: {
      longTasks: { count: number; maxMs: number; samples?: Array<{ durationMs: number; script?: string }> }
      slowFetches?: Array<{ path: string; durationMs: number; status?: number }>
    } | null = null
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: (_url: string, data?: BodyInit | null) => {
        if (data instanceof Blob) {
          void data.text().then((txt) => {
            flushedPayload = JSON.parse(txt)
          })
        } else if (typeof data === 'string') {
          flushedPayload = JSON.parse(data)
        }
        return true
      },
    })

    assert.equal(flushPerfRum(), true)
    await new Promise((r) => setTimeout(r, 10))
    assert.ok(flushedPayload)
    const fp = flushedPayload as {
      longTasks: { count: number; maxMs: number; samples?: Array<{ durationMs: number; script?: string }> }
      slowFetches?: Array<{ path: string; durationMs: number; status?: number }>
    }
    assert.equal(fp.longTasks.count, 7)
    assert.equal(fp.longTasks.samples?.length, 5)
    assert.equal(fp.longTasks.samples?.[0]?.durationMs, 703)
    assert.equal(fp.slowFetches?.length, 1)
    assert.equal(fp.slowFetches?.[0]?.path, '/api/account/cloud')

    // Fallback test: longtask observer when long-animation-frame is unsupported
    stopPerfRum()
    resetPerfRum()
    observed.length = 0
    MockPerformanceObserver.supportedEntryTypes = ['longtask']
    startPerfRum()
    const ltObserver = observed.find((o) => o.type === 'longtask')
    assert.ok(ltObserver)
    ltObserver.cb({
      getEntries: () => [
        { name: 'self', duration: 165, attribution: [{ containerSrc: '/app/main.js?t=1' }] },
      ],
    })
    assert.equal(recordSlowFetch({ url: '/api/account/workspaces?k=1', durationMs: 420, status: 200 }), true)
    assert.equal(recordSlowFetch({ url: '/api/ops/rum', durationMs: 999, status: 200 }), false)
    recordLongTaskSample({ durationMs: 220, script: '/assets/editor.js', route: '/pages/42' })

    const fallbackSnap = getPerfSnapshot()
    assert.equal(fallbackSnap.longTasks.count, 2)
    assert.equal(fallbackSnap.longTasks.samples?.[0]?.durationMs, 220)
    assert.equal(fallbackSnap.longTasks.samples?.[0]?.route, '/pages/:id')
    assert.equal(fallbackSnap.slowFetches?.[0]?.path, '/api/account/workspaces')
  } finally {
    Object.defineProperty(globalThis, 'PerformanceObserver', {
      configurable: true,
      value: prevPO,
    })
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: prevSendBeacon,
    })
  }
})

test('captures per-vital SPA route at recording time and avoids double-counting flushed vitals', async () => {
  const beacons: Array<{ url: string; body: BodyInit | null | undefined }> = []
  const prevSendBeacon = navigator.sendBeacon
  Object.defineProperty(navigator, 'sendBeacon', {
    configurable: true,
    value: (url: string, data?: BodyInit | null) => {
      beacons.push({ url, body: data })
      return true
    },
  })
  try {
    startPerfRum()
    window.history.replaceState({}, '', '/pages/123')
    recordWebVital('LCP', 950.4)
    recordWebVital('FCP', 320.1)

    // SPA navigation before flush must NOT pollute LCP/FCP routes
    window.history.pushState({}, '', '/settings/diagnostics')
    recordWebVital('INP', 42.5)

    assert.equal(flushPerfRum(), true)
    assert.equal(beacons.length, 1)

    const firstBody = beacons[0]?.body
    const first = JSON.parse(
      firstBody instanceof Blob ? await firstBody.text() : String(firstBody ?? '{}'),
    ) as {
      path: string
      metrics: Array<{ name: string; value: number; route: string; ts: number }>
      marks: Record<string, unknown>
    }
    assert.equal(first.path, '/settings/diagnostics')
    assert.deepEqual(
      first.metrics.map(({ name, value, route }) => ({ name, value, route })),
      [
        { name: 'LCP', value: 950.4, route: '/pages/123' },
        { name: 'INP', value: 42.5, route: '/settings/diagnostics' },
        { name: 'FCP', value: 320.1, route: '/pages/123' },
      ],
    )

    // A later mark or visibilitychange flush must NOT re-send already-flushed vitals
    recordPerfSample('view-switch', 14.2)
    assert.equal(flushPerfRum(), true)
    assert.equal(beacons.length, 2)

    const secondBody = beacons[1]?.body
    const second = JSON.parse(
      secondBody instanceof Blob ? await secondBody.text() : String(secondBody ?? '{}'),
    ) as {
      metrics: Array<{ name: string; value: number; route: string; ts: number }>
      marks: Record<string, { count: number; lastMs: number; p50Ms: number; p95Ms: number; maxMs: number; samples: number[] }>
    }
    assert.deepEqual(second.metrics, [])
    assert.deepEqual(second.marks['view-switch'], {
      count: 1,
      lastMs: 14.2,
      p50Ms: 14.2,
      p95Ms: 14.2,
      maxMs: 14.2,
      samples: [14.2],
    })

    // Updating a vital on a new route sends ONLY that changed vital with its new route
    window.history.pushState({}, '', '/channels/general')
    recordWebVital('INP', 125.0)
    assert.equal(flushPerfRum(), true)
    assert.equal(beacons.length, 3)

    const thirdBody = beacons[2]?.body
    const third = JSON.parse(
      thirdBody instanceof Blob ? await thirdBody.text() : String(thirdBody ?? '{}'),
    ) as {
      metrics: Array<{ name: string; value: number; route: string; ts: number }>
      marks: Record<string, unknown>
    }
    assert.deepEqual(
      third.metrics.map(({ name, value, route }) => ({ name, value, route })),
      [{ name: 'INP', value: 125.0, route: '/channels/general' }],
    )
    assert.deepEqual(third.marks, {})
  } finally {
    window.history.replaceState({}, '', '/')
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: prevSendBeacon,
    })
  }
})

test('flushes only delta mark samples with raw samples while keeping full session snapshot and retrying on beacon failure', async () => {
  const beacons: Array<{ url: string; body: BodyInit | null | undefined }> = []
  let shouldSucceed = false
  const prevSendBeacon = navigator.sendBeacon
  Object.defineProperty(navigator, 'sendBeacon', {
    configurable: true,
    value: (url: string, data?: BodyInit | null) => {
      if (!shouldSucceed) return false
      beacons.push({ url, body: data })
      return true
    },
  })
  try {
    startPerfRum()
    recordPerfSample('record-switch', 10)
    recordPerfSample('record-switch', 20)

    // Failed beacon must preserve pending samples
    assert.equal(flushPerfRum(), false)
    assert.equal(beacons.length, 0)

    // Retry succeeds and emits the buffered delta samples
    shouldSucceed = true
    assert.equal(flushPerfRum(), true)
    assert.equal(beacons.length, 1)

    const firstBody = beacons[0]?.body
    const first = JSON.parse(
      firstBody instanceof Blob ? await firstBody.text() : String(firstBody ?? '{}'),
    ) as {
      marks: Record<string, { count: number; lastMs: number; p50Ms: number; p95Ms: number; maxMs: number; samples: number[] }>
    }
    assert.deepEqual(first.marks['record-switch'], {
      count: 2,
      lastMs: 20,
      p50Ms: 10,
      p95Ms: 20,
      maxMs: 20,
      samples: [10, 20],
    })

    // Record another sample: next flush sends ONLY the new delta, while getPerfSnapshot keeps all 3 samples
    recordPerfSample('record-switch', 50)
    assert.equal(flushPerfRum(), true)
    assert.equal(beacons.length, 2)

    const secondBody = beacons[1]?.body
    const second = JSON.parse(
      secondBody instanceof Blob ? await secondBody.text() : String(secondBody ?? '{}'),
    ) as {
      marks: Record<string, { count: number; lastMs: number; p50Ms: number; p95Ms: number; maxMs: number; samples: number[] }>
    }
    assert.deepEqual(second.marks['record-switch'], {
      count: 1,
      lastMs: 50,
      p50Ms: 50,
      p95Ms: 50,
      maxMs: 50,
      samples: [50],
    })

    const snap = getPerfSnapshot()
    assert.equal(snap.marks['record-switch']?.count, 3)
    assert.equal(snap.marks['record-switch']?.lastMs, 50)
    assert.equal(snap.marks['record-switch']?.maxMs, 50)
  } finally {
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: prevSendBeacon,
    })
  }
})

test('automatically debounces and flushes cold-boot + Web Vitals after ~3s without pagehide and avoids duplicate sends on later pagehide', async () => {
  vi.useFakeTimers()
  const beacons: Array<{ url: string; body: BodyInit | null | undefined }> = []
  const prevSendBeacon = navigator.sendBeacon
  window.history.replaceState({}, '', '/workspace/demo')
  Object.defineProperty(navigator, 'sendBeacon', {
    configurable: true,
    value: (url: string, data?: BodyInit | null) => {
      beacons.push({ url, body: data })
      return true
    },
  })

  try {
    startPerfRum()

    // Initial cold-boot + Web Vitals arrive staggered; debounced timer coalesces them into one beacon
    recordPerfSample('cold-boot-shell', 140.2)
    recordWebVital('TTFB', 24.5)
    vi.advanceTimersByTime(AUTO_FLUSH_DELAY_MS - 500)
    assert.equal(beacons.length, 0)

    recordPerfSample('cold-boot', 480.6)
    recordWebVital('FCP', 210.4)
    recordWebVital('LCP', 590.8)
    recordLongTaskSample({ durationMs: 92, script: '/assets/boot.js' })
    recordSlowFetch({ url: '/api/account/workspaces', durationMs: 410, status: 200 })

    // Still debounced for another AUTO_FLUSH_DELAY_MS after the latest sample
    vi.advanceTimersByTime(AUTO_FLUSH_DELAY_MS - 1)
    assert.equal(beacons.length, 0)

    vi.advanceTimersByTime(1)
    assert.equal(beacons.length, 1)
    assert.equal(beacons[0]?.url, '/api/ops/rum')

    const firstBody = beacons[0]?.body
    const first = JSON.parse(
      firstBody instanceof Blob ? await firstBody.text() : String(firstBody ?? '{}'),
    ) as {
      metrics: Array<{ name: string; value: number; route: string }>
      marks: Record<string, { count: number; lastMs: number; samples: number[] }>
      longTasks: { count: number; maxMs: number }
      slowFetches?: Array<{ path: string; durationMs: number }>
    }
    assert.deepEqual(
      first.metrics.map(({ name, value, route }) => ({ name, value, route })),
      [
        { name: 'LCP', value: 590.8, route: '/workspace/demo' },
        { name: 'TTFB', value: 24.5, route: '/workspace/demo' },
        { name: 'FCP', value: 210.4, route: '/workspace/demo' },
      ],
    )
    assert.deepEqual(first.marks['cold-boot-shell']?.samples, [140.2])
    assert.deepEqual(first.marks['cold-boot']?.samples, [480.6])
    assert.equal(first.longTasks.count, 1)
    assert.equal(first.slowFetches?.length, 1)

    // Subsequent pagehide with no new telemetry must NOT re-send already-flushed vitals or marks
    window.dispatchEvent(new Event('pagehide'))
    assert.equal(beacons.length, 1)

    // Recording a new mark later and firing pagehide sends ONLY the new delta and clears the pending timer
    recordPerfSample('view-switch', 18.5)
    window.dispatchEvent(new Event('pagehide'))
    assert.equal(beacons.length, 2)

    const secondBody = beacons[1]?.body
    const second = JSON.parse(
      secondBody instanceof Blob ? await secondBody.text() : String(secondBody ?? '{}'),
    ) as {
      metrics: Array<{ name: string; value: number }>
      marks: Record<string, { count: number; samples: number[] }>
      longTasks: { count: number }
    }
    assert.deepEqual(second.metrics, [])
    assert.deepEqual(Object.keys(second.marks), ['view-switch'])
    assert.deepEqual(second.marks['view-switch']?.samples, [18.5])
    assert.equal(second.longTasks.count, 0)

    // Advancing timers after pagehide must not trigger another flush
    vi.advanceTimersByTime(AUTO_FLUSH_DELAY_MS * 2)
    assert.equal(beacons.length, 2)
  } finally {
    window.history.replaceState({}, '', '/')
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: prevSendBeacon,
    })
  }
})

test('stopPerfRum and resetPerfRum cancel pending auto-flush timers and pre-start samples do not auto-flush until started', () => {
  vi.useFakeTimers()
  const beacons: Array<{ url: string; body: BodyInit | null | undefined }> = []
  const prevSendBeacon = navigator.sendBeacon
  Object.defineProperty(navigator, 'sendBeacon', {
    configurable: true,
    value: (url: string, data?: BodyInit | null) => {
      beacons.push({ url, body: data })
      return true
    },
  })

  try {
    // Recording before startPerfRum() does not schedule auto-flush
    recordPerfSample('cold-boot-shell', 85)
    vi.advanceTimersByTime(AUTO_FLUSH_DELAY_MS * 2)
    assert.equal(beacons.length, 0)

    // Starting RUM schedules auto-flush for already-buffered samples; stopPerfRum() cancels it
    startPerfRum()
    stopPerfRum()
    vi.advanceTimersByTime(AUTO_FLUSH_DELAY_MS * 2)
    assert.equal(beacons.length, 0)

    // Starting again and calling resetPerfRum() cancels the pending timer cleanly
    startPerfRum()
    recordWebVital('FCP', 150)
    resetPerfRum()
    vi.advanceTimersByTime(AUTO_FLUSH_DELAY_MS * 2)
    assert.equal(beacons.length, 0)
  } finally {
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: prevSendBeacon,
    })
  }
})

test('exposes routeTraces & startActionTrace on window.__BIU_PERF__, deduplicates tagged slowFetches against untagged observer samples, and falls back to keepalive fetch when sendBeacon fails', () => {
  vi.useFakeTimers()
  startPerfRum()
  const perfApi = (
    window as Window & {
      __BIU_PERF__?: {
        routeTraces?: typeof getRouteTracesSnapshot
        startActionTrace?: typeof startRouteActionTrace
      }
    }
  ).__BIU_PERF__
  assert.equal(perfApi?.routeTraces, getRouteTracesSnapshot)
  assert.equal(perfApi?.startActionTrace, startRouteActionTrace)

  // Tagged slowFetch recorded by apiFetch suppresses duplicate untagged ResourceTiming entry within dedup window
  const now = Date.now()
  assert.equal(
    recordSlowFetch({
      url: '/api/db/list?path=/pages',
      durationMs: 480,
      status: 200,
      route: '/pages/:id',
      ts: now,
      traceId: 'trace-tagged-1',
      navId: 'nav-tagged-1',
    }),
    true,
  )
  assert.equal(
    recordSlowFetch({
      url: '/api/db/list?path=/pages',
      durationMs: 482,
      status: 200,
      ts: now + 50,
    }),
    false,
  )
  // Reverse order: untagged observer sample first, upgraded in-place when tagged apiFetch finishes moments later
  assert.equal(
    recordSlowFetch({
      url: '/api/agents/list',
      durationMs: 510,
      status: 200,
      ts: now + 100,
    }),
    true,
  )
  assert.equal(
    recordSlowFetch({
      url: '/api/agents/list',
      durationMs: 512,
      status: 200,
      route: '/agents',
      ts: now + 120,
      traceId: 'trace-tagged-2',
      navId: 'nav-tagged-2',
    }),
    true,
  )
  const slowList = getPerfSnapshot().slowFetches ?? []
  assert.equal(slowList.length, 2)
  assert.equal(slowList.find((s) => s.path === '/api/db/list')?.traceId, 'trace-tagged-1')
  assert.equal(slowList.find((s) => s.path === '/api/agents/list')?.traceId, 'trace-tagged-2')

  // Settled route trace flushes via keepalive fetch fallback when sendBeacon returns false
  const actionNavId = startRouteActionTrace('create-page', '/pages/new')
  vi.advanceTimersByTime(ROUTE_SETTLE_QUIET_MS + 50)
  assert.equal(perfApi?.routeTraces?.({ includeActive: false })[0]?.navId, actionNavId)

  const fetchCalls: Array<{ url: string; init?: RequestInit }> = []
  const prevSendBeacon = navigator.sendBeacon
  const prevFetch = globalThis.fetch
  Object.defineProperty(navigator, 'sendBeacon', {
    configurable: true,
    value: () => false,
  })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls.push({ url: String(input), init })
    return new Response('{}', { status: 200 })
  }) as typeof fetch

  try {
    assert.equal(flushPerfRum(), true)
    assert.equal(fetchCalls.length, 1)
    assert.equal(fetchCalls[0]?.url, '/api/ops/rum')
    assert.equal(fetchCalls[0]?.init?.method, 'POST')
    assert.equal(fetchCalls[0]?.init?.keepalive, true)
    const body = JSON.parse(String(fetchCalls[0]?.init?.body ?? '{}')) as {
      routeTraces?: Array<{ navId: string; route: string; trigger: string }>
      slowFetches?: Array<{ path: string; traceId?: string; navId?: string }>
    }
    assert.equal(body.routeTraces?.length, 1)
    assert.equal(body.routeTraces?.[0]?.navId, actionNavId)
    assert.equal(body.routeTraces?.[0]?.trigger, 'action')
    assert.equal(body.slowFetches?.length, 2)
  } finally {
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: prevSendBeacon,
    })
    globalThis.fetch = prevFetch
  }
})

test('exposes 0ms live subscribeRouteTraces and clearRouteTraces on window.__BIU_PERF__ across start, child fetch, settle, and clear', () => {
  vi.useFakeTimers()
  startPerfRum()

  const perfApi = (
    window as Window & {
      __BIU_PERF__?: {
        routeTraces?: typeof getRouteTracesSnapshot
        startActionTrace?: typeof startRouteActionTrace
        subscribeRouteTraces?: typeof subscribeRouteTraces
        clearRouteTraces?: () => void
      }
    }
  ).__BIU_PERF__

  assert.equal(perfApi?.subscribeRouteTraces, subscribeRouteTraces)
  assert.equal(typeof perfApi?.clearRouteTraces, 'function')

  let pushEvents = 0
  const unsub = perfApi!.subscribeRouteTraces!(() => {
    pushEvents += 1
  })

  // 1. 0ms push notification on navigation/action start
  const navId = perfApi!.startActionTrace!('open-record', '/pages/rec-42')
  assert.equal(pushEvents, 1)
  assert.equal(perfApi!.routeTraces!()[0]?.navId, navId)

  // 2. 0ms push notification when a child API fetch completes on the open route trace
  const fetchTrack = notifyRouteFetchStart()
  assert.equal(fetchTrack.ctx?.navId, navId)
  fetchTrack.finish({
    traceId: 'tr-child-1',
    method: 'GET',
    path: '/api/db/read',
    status: 200,
    startPerf: 10,
    endPerf: 35,
  })
  assert.equal(pushEvents, 2)
  assert.equal(perfApi!.routeTraces!()[0]?.fetchCount, 1)

  // 3. 0ms push notification when the route trace settles after quiet window
  vi.advanceTimersByTime(ROUTE_SETTLE_QUIET_MS + 40)
  assert.equal(pushEvents, 3)
  assert.equal(perfApi!.routeTraces!({ includeActive: false })[0]?.navId, navId)

  // 4. clearRouteTraces resets completed/active traces and notifies subscribers immediately
  perfApi!.clearRouteTraces!()
  assert.equal(pushEvents, 4)
  assert.deepEqual(perfApi!.routeTraces!(), [])

  // 5. Unsubscribing stops subsequent push notifications
  unsub()
  perfApi!.startActionTrace!('after-unsub', '/pages/rec-99')
  assert.equal(pushEvents, 4)
})
