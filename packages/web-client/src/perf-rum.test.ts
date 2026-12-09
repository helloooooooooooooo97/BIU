/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import {
  flushPerfRum,
  getPerfSnapshot,
  markPerfEnd,
  markPerfStart,
  percentile,
  recordPerfSample,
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
