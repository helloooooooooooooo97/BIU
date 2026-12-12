/** @vitest-environment jsdom */
import { afterEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import {
  clientLog,
  clientLogErrorText,
  clientLogSnapshot,
  flushClientErrors,
  installGlobalClientErrorReporter,
  reportClientError,
  resetClientLogs,
} from './event-log.ts'
import { ApiHttpError } from './api-client.ts'
import { resetRouteTraces, startRouteActionTrace, stopRouteTracer } from './route-trace.ts'

afterEach(() => {
  stopRouteTracer()
  resetRouteTraces()
  resetClientLogs()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

test('client log keeps the newest line and the error text', () => {
  resetClientLogs()
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  clientLog('info', 'page-block', 'page-toc 已在运行，跳过 start')
  clientLog('error', 'ui-hub', 'page-toc web 加载失败: Failed to fetch')
  const rows = clientLogSnapshot()
  assert.equal(rows[0]?.scope, 'ui-hub')
  assert.equal(rows[0]?.level, 'error')
  assert.match(rows[0]?.message ?? '', /web 加载失败/)
  assert.equal(rows[1]?.message, 'page-toc 已在运行，跳过 start')
  assert.equal(clientLogErrorText(new Error('action not available: start')), 'action not available: start')
  resetClientLogs()
  assert.equal(clientLogSnapshot().length, 0)
})

test('reportClientError and clientLog("error") batch and flush via sendBeacon on debounce', async () => {
  vi.useFakeTimers()
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  window.history.replaceState({}, '', '/pages/abc')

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
    clientLog('info', 'ui-hub', 'normal info should not report')
    clientLog('error', 'ui-hub', 'plugin mount failed', new Error('boom stack'))
    assert.equal(
      reportClientError({
        level: 'warn',
        source: 'render-boundary:editor',
        message: 'Recovered crash',
        stack: 'Error: Recovered crash\n  at Editor',
        traceId: 'trace-123',
      }),
      true,
    )

    assert.equal(beacons.length, 0)
    vi.advanceTimersByTime(1_500)
    assert.equal(beacons.length, 1)
    assert.equal(beacons[0]?.url, '/api/ops/client-errors')

    const raw = beacons[0]?.body
    const parsed = JSON.parse(raw instanceof Blob ? await raw.text() : String(raw ?? '{}')) as {
      errors: Array<{
        ts: number
        level: string
        source: string
        message: string
        stack?: string
        route?: string
        traceId?: string
      }>
    }
    assert.equal(parsed.errors.length, 2)
    assert.equal(parsed.errors[0]?.level, 'error')
    assert.equal(parsed.errors[0]?.source, 'client-log:ui-hub')
    assert.equal(parsed.errors[0]?.message, 'plugin mount failed')
    assert.equal(parsed.errors[0]?.route, '/pages/abc')
    assert.match(parsed.errors[0]?.stack ?? '', /boom stack/)
    assert.equal(parsed.errors[1]?.level, 'warn')
    assert.equal(parsed.errors[1]?.source, 'render-boundary:editor')
    assert.equal(parsed.errors[1]?.traceId, 'trace-123')
  } finally {
    window.history.replaceState({}, '', '/')
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: prevSendBeacon,
    })
  }
})

test('deduplicates repeated errors, skips self-errors, and enforces 20/min rate limit', async () => {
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
    // Self-error loop guard
    assert.equal(
      reportClientError({
        source: 'fetch',
        message: 'POST /api/ops/client-errors failed with 500',
      }),
      false,
    )

    // Deduplication within window
    assert.equal(reportClientError({ source: 'app', message: 'duplicate error' }), true)
    assert.equal(reportClientError({ source: 'app', message: 'duplicate error' }), false)

    // Rate limit: 1 already accepted above, 19 more distinct errors succeed, 21st is dropped
    for (let i = 0; i < 19; i += 1) {
      assert.equal(reportClientError({ source: 'app', message: `distinct error ${i}` }), true)
    }
    assert.equal(reportClientError({ source: 'app', message: 'rate limited error' }), false)

    assert.equal(flushClientErrors(), true)
    assert.equal(beacons.length, 1)
    const raw = beacons[0]?.body
    const parsed = JSON.parse(raw instanceof Blob ? await raw.text() : String(raw ?? '{}')) as {
      errors: Array<{ message: string }>
    }
    assert.equal(parsed.errors.length, 20)
    assert.equal(flushClientErrors(), false)
  } finally {
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: prevSendBeacon,
    })
  }
})

test('falls back to fetch with keepalive when sendBeacon is unavailable or returns false', () => {
  const fetchCalls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = []
  const prevSendBeacon = navigator.sendBeacon
  const prevFetch = globalThis.fetch
  Object.defineProperty(navigator, 'sendBeacon', {
    configurable: true,
    value: () => false,
  })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls.push({ input, init })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as typeof fetch

  try {
    assert.equal(
      reportClientError({ source: 'test-fallback', message: 'beacon failed' }),
      true,
    )
    assert.equal(flushClientErrors(), true)
    assert.equal(fetchCalls.length, 1)
    assert.equal(fetchCalls[0]?.input, '/api/ops/client-errors')
    assert.equal(fetchCalls[0]?.init?.method, 'POST')
    assert.equal(fetchCalls[0]?.init?.keepalive, true)
    const parsed = JSON.parse(String(fetchCalls[0]?.init?.body ?? '{}')) as {
      errors: Array<{ source: string; message: string }>
    }
    assert.equal(parsed.errors[0]?.source, 'test-fallback')
    assert.equal(parsed.errors[0]?.message, 'beacon failed')
  } finally {
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: prevSendBeacon,
    })
    globalThis.fetch = prevFetch
  }
})

test('installGlobalClientErrorReporter is idempotent, captures window error/unhandledrejection, flushes on pagehide, and cleans up', async () => {
  const beacons: Array<{ url: string; body: BodyInit | null | undefined }> = []
  const prevSendBeacon = navigator.sendBeacon
  Object.defineProperty(navigator, 'sendBeacon', {
    configurable: true,
    value: (url: string, data?: BodyInit | null) => {
      beacons.push({ url, body: data })
      return true
    },
  })

  const suppressDefault = (ev: Event) => ev.preventDefault()
  window.addEventListener('error', suppressDefault)
  const cleanupA = installGlobalClientErrorReporter()
  const cleanupB = installGlobalClientErrorReporter()
  assert.equal(cleanupA, cleanupB)

  try {
    window.dispatchEvent(
      new ErrorEvent('error', {
        cancelable: true,
        message: 'Uncaught ReferenceError: x is not defined',
        error: new ReferenceError('x is not defined'),
      }),
    )

    const rejectionEvent = new Event('unhandledrejection') as Event & { reason?: unknown }
    rejectionEvent.reason = new Error('async boom')
    window.dispatchEvent(rejectionEvent)

    window.dispatchEvent(new Event('pagehide'))
    assert.equal(beacons.length, 1)
    const raw = beacons[0]?.body
    const parsed = JSON.parse(raw instanceof Blob ? await raw.text() : String(raw ?? '{}')) as {
      errors: Array<{ source: string; message: string }>
    }
    assert.equal(parsed.errors.length, 2)
    assert.equal(parsed.errors[0]?.source, 'window.error')
    assert.equal(parsed.errors[0]?.message, 'x is not defined')
    assert.equal(parsed.errors[1]?.source, 'unhandledrejection')
    assert.equal(parsed.errors[1]?.message, 'async boom')

    cleanupA()
    resetClientLogs()

    // After cleanup, events are no longer captured
    window.dispatchEvent(
      new ErrorEvent('error', {
        cancelable: true,
        message: 'after cleanup',
        error: new Error('after cleanup'),
      }),
    )
    assert.equal(flushClientErrors(), false)
  } finally {
    cleanupA()
    window.removeEventListener('error', suppressDefault)
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: prevSendBeacon,
    })
  }
})

test('auto-populates navId from active route trace and extracts traceId/navId from ApiHttpError in clientLog("error")', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const activeNavId = startRouteActionTrace('submit-form', '/pages/42')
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
    assert.equal(
      reportClientError({
        source: 'render-boundary:table',
        message: 'table cell crashed',
      }),
      true,
    )

    const apiErr = new ApiHttpError('save failed', 500, { code: 'INTERNAL_ERROR' }, {
      traceId: 'trace-from-api-err-1',
      navId: 'explicit-nav-id-9',
    })
    clientLog('error', 'editor', 'failed saving document', apiErr)

    assert.equal(flushClientErrors(), true)
    assert.equal(beacons.length, 1)
    const raw = beacons[0]?.body
    const parsed = JSON.parse(raw instanceof Blob ? await raw.text() : String(raw ?? '{}')) as {
      errors: Array<{ source: string; message: string; traceId?: string; navId?: string }>
    }
    assert.equal(parsed.errors.length, 2)
    assert.equal(parsed.errors[0]?.source, 'render-boundary:table')
    assert.equal(parsed.errors[0]?.navId, activeNavId)
    assert.equal(parsed.errors[1]?.source, 'client-log:editor')
    assert.equal(parsed.errors[1]?.traceId, 'trace-from-api-err-1')
    assert.equal(parsed.errors[1]?.navId, 'explicit-nav-id-9')
  } finally {
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: prevSendBeacon,
    })
  }
})
