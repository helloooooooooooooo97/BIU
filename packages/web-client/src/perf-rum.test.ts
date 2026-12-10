/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import {
  flushPerfRum,
  getPerfSnapshot,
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
  stopPerfRum,
} from './perf-rum.ts'

afterEach(() => {
  stopPerfRum()
  resetPerfRum()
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
      vitals: { lcpMs: number; inpMs: number; cls: number; ttfbMs: number; fcpMs: number }
      longTasks: { count: number; maxMs: number; totalBlockingMs: number }
      marks: Record<string, unknown>
    }
    assert.equal(typeof parsed.ts, 'number')
    assert.equal(parsed.path, '/')
    assert.deepEqual(parsed.vitals, {
      lcpMs: 412.3,
      inpMs: 28.6,
      cls: 0.0123,
      ttfbMs: 19.2,
      fcpMs: 180.5,
    })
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
