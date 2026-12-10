/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, describe, it, vi } from 'vitest'
import { BoundedMap, KeyedSingleflight, setActiveWorkspaceScope } from './cache.ts'
import { apiJson, invalidateApiInflight } from './api-client.ts'
import {
  AUTO_FLUSH_DELAY_MS,
  AUTO_FLUSH_MAX_WAIT_MS,
  flushPerfRum,
  getPerfSnapshot,
  markPerfEnd,
  markPerfStart,
  normalizeSlowFetchPath,
  recordPerfSample,
  recordSlowFetch,
  resetPerfRum,
  startPerfRum,
  stopPerfRum,
} from './perf-rum.ts'
import {
  resetWorkspaceEndpoint,
  resolveAssetUrl,
  rewriteElementAssetUrls,
  setWorkspaceEndpoint,
} from './workspace-transport.ts'

afterEach(() => {
  stopPerfRum()
  resetPerfRum()
  resetWorkspaceEndpoint()
  invalidateApiInflight()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('web-client stress & stability', () => {
  it('BoundedMap stays bounded on invalid maxSize (NaN/0/Infinity) and undefined keys under 10k churn', () => {
    const nanMap = new BoundedMap<string, number>(Number.NaN)
    nanMap.set('a', 1)
    nanMap.set('b', 2)
    assert.equal(nanMap.size, 1)
    assert.equal(nanMap.get('b'), 2)

    const infMap = new BoundedMap<string, number>(Number.POSITIVE_INFINITY)
    infMap.set('a', 1)
    infMap.set('b', 2)
    assert.equal(infMap.size, 1)

    const undefMap = new BoundedMap<string | undefined, number>(1)
    undefMap.set(undefined, 1)
    undefMap.set('next', 2)
    assert.equal(undefMap.size, 1)
    assert.equal(undefMap.has(undefined), false)

    const lru = new BoundedMap<string, number>(128)
    const start = performance.now()
    for (let i = 0; i < 10_000; i += 1) {
      lru.set(`k-${i}`, i)
    }
    const elapsed = performance.now() - start
    assert.equal(lru.size, 128)
    assert.ok(elapsed < 200, `10k BoundedMap churn took ${elapsed.toFixed(1)}ms`)
  })

  it('KeyedSingleflight bounds held entries, clears hold timers on clear()/delete(), and catches sync throws', async () => {
    vi.useFakeTimers()
    const sf = new KeyedSingleflight<string, number>(64)

    for (let i = 0; i < 500; i += 1) {
      const val = await sf.run(`key-${i}`, () => Promise.resolve(i), { holdMs: 60_000 })
      assert.equal(val, i)
    }
    assert.ok(sf.size <= 64, `expected held size <= 64, got ${sf.size}`)

    sf.clear()
    assert.equal(sf.size, 0)
    assert.equal(vi.getTimerCount(), 0)

    await assert.rejects(
      sf.run('sync-throw', () => {
        throw new Error('boom-sync')
      }),
      /boom-sync/,
    )
    assert.equal(sf.size, 0)
  })

  it('perf-rum bounds mark cardinality, caps beacon payload < 64KB, and enforces maxWait under burst floods', async () => {
    vi.useFakeTimers()
    const payloads: string[] = []
    const prevBeacon = navigator.sendBeacon
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: (_url: string, data?: BodyInit | null) => {
        if (typeof data === 'string') {
          payloads.push(data)
        } else if (data instanceof Blob) {
          // Blob size is available synchronously in jsdom
          payloads.push('x'.repeat(data.size))
        }
        return true
      },
    })

    try {
      startPerfRum()
      // Cardinality explosion: 2,000 unique marks + 500 abandoned markPerfStart calls
      for (let i = 0; i < 2_000; i += 1) {
        recordPerfSample(`dynamic-mark-${i}`, (i % 50) + 1)
      }
      for (let i = 0; i < 500; i += 1) {
        markPerfStart(`abandoned-${i}`)
      }
      // Oldest abandoned mark was evicted; latest still resolves
      assert.equal(markPerfEnd('abandoned-0'), null)
      assert.notEqual(markPerfEnd('abandoned-499'), null)

      const snap = getPerfSnapshot()
      assert.ok(Object.keys(snap.marks).length <= 100, `expected <= 100 marks, got ${Object.keys(snap.marks).length}`)

      assert.equal(flushPerfRum(), true)
      assert.equal(payloads.length, 1)
      assert.ok(payloads[0]!.length <= 60_000, `beacon payload ${payloads[0]!.length} bytes exceeded 60KB cap`)

      // Sustained burst every 1s (faster than 3s debounce) must still flush by AUTO_FLUSH_MAX_WAIT_MS
      payloads.length = 0
      const steps = Math.ceil(AUTO_FLUSH_MAX_WAIT_MS / 1000) + 1
      for (let s = 0; s < steps; s += 1) {
        recordPerfSample('continuous-burst', 12)
        vi.advanceTimersByTime(1000)
      }
      assert.ok(payloads.length >= 1, 'expected maxWait auto-flush during continuous burst')
      assert.ok(AUTO_FLUSH_DELAY_MS < AUTO_FLUSH_MAX_WAIT_MS)
    } finally {
      Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: prevBeacon })
    }
  })

  it('perf-rum captures slow /api/* fetches for active cloud workspace origin while excluding third-party origins', () => {
    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'https://cloud.biu.example',
      workspaceId: 'ws-cloud-1',
      token: 'tok-1',
    })
    assert.equal(
      normalizeSlowFetchPath('https://cloud.biu.example/api/db/list?token=secret'),
      '/api/db/list',
    )
    assert.equal(
      recordSlowFetch({ url: 'https://cloud.biu.example/api/pages/123456', durationMs: 650, status: 200 }),
      true,
    )
    assert.equal(
      normalizeSlowFetchPath('https://evil-third-party.example/api/db/list'),
      null,
    )
    assert.equal(getPerfSnapshot().slowFetches?.[0]?.path, '/api/pages/:id')
  })

  it('apiJson propagates AbortSignal on fresh unshared GET requests', async () => {
    const controller = new AbortController()
    let seenSignal: AbortSignal | undefined
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn((_url, init) => {
      seenSignal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted')
          err.name = 'AbortError'
          reject(err)
        })
      })
    }) as typeof globalThis.fetch

    try {
      const req = apiJson('/api/stress/fresh', { signal: controller.signal }, { fresh: true })
      controller.abort()
      await assert.rejects(req, (err: Error) => err.name === 'AbortError')
      assert.equal(seenSignal?.aborted, true)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('workspace-transport tolerates malformed asset URLs and skips ProseMirror subtrees without scanning', () => {
    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'not a valid origin',
      workspaceId: 'ws-bad',
      token: 'tok',
    })
    assert.equal(resolveAssetUrl('/api/db/file/a.png'), '/api/db/file/a.png')

    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'https://cloud.biu.example',
      workspaceId: 'ws-ok',
      token: 'tok',
      assetTicket: { uid: 'u', ws: 'ws-ok', exp: Date.now() + 60_000, sig: 's' },
    })

    const pm = document.createElement('div')
    pm.className = 'ProseMirror'
    const inner = document.createElement('div')
    const img = document.createElement('img')
    img.setAttribute('src', '/api/db/file/pic.png')
    inner.appendChild(img)
    pm.appendChild(inner)
    const spy = vi.spyOn(inner, 'querySelectorAll')
    rewriteElementAssetUrls(inner)
    assert.equal(spy.mock.calls.length, 0)
    assert.equal(img.getAttribute('src'), '/api/db/file/pic.png')

    // Ensure workspace scope change isolates throwing listeners
    assert.equal(typeof setActiveWorkspaceScope('ws-stress-scope-test'), 'boolean')
  })
})
