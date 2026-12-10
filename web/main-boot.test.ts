/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'
import { describe, expect, test, vi } from 'vitest'
import type { Plugin } from 'cordis'
import {
  CRITICAL_BOOT_PLUGIN_IDS,
  partitionBootLoaders,
  registerProductionServiceWorker,
  routePromotedPluginIds,
  runTwoTierBoot,
  yieldToMain,
  type WebRuntimeLoaderEntry,
} from './main.tsx'
import {
  CRITICAL_WEB_BOOT_IDS,
  cordisPluginsVite,
  findRepoRoot,
  resolveWebBootTier,
} from '../packages/host-plugin-loader/src/host/plugin-loader.ts'

const FULL_PLUGIN_IDS = [
  'slots',
  'app-modules',
  'session-view',
  'project-view',
  'snapshot',
  'react-host',
  'shell',
  'ui-hub',
  'core-pick',
  'core-chat',
  'core-channels',
  'core-file-system',
  'core-notices',
  'core-editor',
  'core-plugin-system',
  'skills',
  'core-page',
  'mcp',
] as const

function makeLoaders(ids: readonly string[]): WebRuntimeLoaderEntry[] {
  return ids.map((id) => ({
    id,
    tier: CRITICAL_BOOT_PLUGIN_IDS.has(id) ? 'critical' : 'deferred',
    load: async () => ({ name: id, apply() {} }) as unknown as Plugin,
    config: null,
  }))
}

describe('Two-tier boot partitioning & route-aware promotion', () => {
  test('home route "/" keeps only Tier 0 critical shell plugins and defers everything else', () => {
    const loaders = makeLoaders(FULL_PLUGIN_IDS)
    const { critical, deferred } = partitionBootLoaders(loaders, '/')

    assert.deepEqual(
      critical.map((x) => x.id),
      ['slots', 'app-modules', 'session-view', 'project-view', 'snapshot', 'react-host', 'shell'],
    )
    assert.ok(deferred.some((x) => x.id === 'ui-hub'))
    assert.ok(deferred.some((x) => x.id === 'core-pick'))
    assert.ok(deferred.some((x) => x.id === 'core-chat'))
    assert.ok(deferred.some((x) => x.id === 'core-channels'))
    assert.ok(deferred.some((x) => x.id === 'core-file-system'))
    assert.ok(deferred.some((x) => x.id === 'core-notices'))
    assert.ok(deferred.some((x) => x.id === 'core-editor'))
    assert.ok(deferred.some((x) => x.id === 'core-plugin-system'))
    assert.ok(deferred.some((x) => x.id === 'skills'))
    assert.ok(deferred.some((x) => x.id === 'core-page'))
    assert.ok(deferred.some((x) => x.id === 'mcp'))
    assert.equal(critical.length + deferred.length, loaders.length)
  })

  test('route-aware promotion promotes core-file-system and core-page on /pages routes', () => {
    const loaders = makeLoaders(FULL_PLUGIN_IDS)
    assert.deepEqual(routePromotedPluginIds('/pages').sort(), ['core-file-system', 'core-page'])
    assert.deepEqual(routePromotedPluginIds('/pages/doc-42?view=doc').sort(), ['core-file-system', 'core-page'])
    assert.deepEqual(routePromotedPluginIds('/w/default/pages/record').sort(), ['core-file-system', 'core-page'])

    const { critical, deferred } = partitionBootLoaders(loaders, '/pages/doc-42')
    const critIds = critical.map((x) => x.id)
    const defIds = deferred.map((x) => x.id)

    assert.ok(critIds.includes('core-file-system'))
    assert.ok(critIds.includes('core-page'))
    assert.ok(critIds.indexOf('core-file-system') < critIds.indexOf('core-page'))
    assert.ok(defIds.includes('ui-hub'))
    assert.ok(defIds.includes('core-chat'))
    assert.ok(defIds.includes('core-channels'))
    assert.ok(defIds.includes('core-editor'))
    assert.ok(defIds.includes('skills'))
    assert.ok(defIds.includes('mcp'))
  })

  test('route-aware promotion promotes core-channels on /channels and core-chat on /agents routes', () => {
    const loaders = makeLoaders(FULL_PLUGIN_IDS)

    for (const pathname of ['/channels', '/channels/ch-general']) {
      const { critical, deferred } = partitionBootLoaders(loaders, pathname)
      const critIds = critical.map((x) => x.id)
      const defIds = deferred.map((x) => x.id)
      assert.ok(critIds.includes('core-channels'), `${pathname} should promote core-channels`)
      assert.ok(!critIds.includes('core-page'), `${pathname} should not promote core-page`)
      assert.ok(defIds.includes('ui-hub'))
      assert.ok(defIds.includes('core-notices'))
    }

    for (const pathname of ['/agents', '/agents/agent-1']) {
      const { critical, deferred } = partitionBootLoaders(loaders, pathname)
      const critIds = critical.map((x) => x.id)
      const defIds = deferred.map((x) => x.id)
      assert.ok(critIds.includes('core-chat'), `${pathname} should promote core-chat`)
      assert.ok(!critIds.includes('core-page'), `${pathname} should not promote core-page`)
      assert.ok(defIds.includes('ui-hub'))
      assert.ok(defIds.includes('core-notices'))
    }

    // Workbench pages route inside /agents promotes chat + file-system + page together
    const { critical } = partitionBootLoaders(loaders, '/agents/agent-1/w/pages/p-1')
    const critIds = critical.map((x) => x.id)
    assert.ok(critIds.includes('core-chat'))
    assert.ok(critIds.includes('core-file-system'))
    assert.ok(critIds.includes('core-page'))
  })

  test('preserves Cordis dependency order: databaseUi provider before all consumers even when scrambled', () => {
    const scrambled = makeLoaders([
      'core-page',
      'core-editor',
      'core-notices',
      'core-plugin-system',
      'skills',
      'mcp',
      'shell',
      'react-host',
      'ui-hub',
      'core-file-system',
      'snapshot',
      'project-view',
      'session-view',
      'app-modules',
      'slots',
    ])

    // On "/" home: core-file-system stays in Tier 1, ordered before every databaseUi consumer
    const home = partitionBootLoaders(scrambled, '/')
    const homeCrit = home.critical.map((x) => x.id)
    const homeDef = home.deferred.map((x) => x.id)

    for (const provider of ['slots', 'app-modules', 'session-view', 'project-view', 'snapshot']) {
      assert.ok(homeCrit.indexOf(provider) < homeCrit.indexOf('shell'), `${provider} must precede shell`)
    }
    assert.ok(homeCrit.indexOf('slots') < homeCrit.indexOf('react-host'))
    assert.ok(homeCrit.indexOf('app-modules') < homeCrit.indexOf('react-host'))

    const fsIdx = homeDef.indexOf('core-file-system')
    assert.ok(fsIdx >= 0)
    for (const consumer of ['core-page', 'core-editor', 'core-notices', 'core-plugin-system', 'skills', 'mcp']) {
      assert.ok(fsIdx < homeDef.indexOf(consumer), `core-file-system must precede ${consumer}`)
    }

    // Explicit critical annotation on a databaseUi consumer transitively promotes core-file-system
    const custom = makeLoaders(['slots', 'app-modules', 'core-file-system', 'core-notices']).map((item) =>
      item.id === 'core-notices' ? { ...item, tier: 'critical' as const } : item,
    )
    const promoted = partitionBootLoaders(custom, '/')
    const promotedCrit = promoted.critical.map((x) => x.id)
    assert.ok(promotedCrit.includes('core-file-system'))
    assert.ok(promotedCrit.indexOf('core-file-system') < promotedCrit.indexOf('core-notices'))
  })
})

describe('virtual:cordis-web-runtime tier annotation in host-plugin-loader', () => {
  test('resolveWebBootTier and virtual:cordis-web-runtime emit critical vs deferred tiers accurately', () => {
    for (const id of CRITICAL_WEB_BOOT_IDS) {
      assert.equal(resolveWebBootTier({ id }), 'critical')
    }
    assert.equal(resolveWebBootTier({ id: 'ui-hub' }), 'deferred')
    assert.equal(resolveWebBootTier({ id: 'custom-critical', tier: 'critical' }), 'critical')
    assert.equal(resolveWebBootTier({ id: 'slots', tier: 'deferred' }), 'deferred')

    const plugin = cordisPluginsVite(findRepoRoot())
    const load = plugin.load as (id: string) => string | null
    const code = load('\0virtual:cordis-web-runtime')
    assert.ok(typeof code === 'string' && code.includes('export const webRuntimeLoaders'))
    assert.match(code, /id:\s*"slots",\s*tier:\s*"critical"/)
    assert.match(code, /id:\s*"shell",\s*tier:\s*"critical"/)
    assert.match(code, /id:\s*"ui-hub",\s*tier:\s*"deferred"/)
  })
})

describe('Two-tier execution & frame-yield scheduling', () => {
  test('mounts Tier 0 shell before loading Tier 1 and yields between every deferred plugin', async () => {
    const events: string[] = []
    const el = document.createElement('div')
    let yieldCount = 0

    const loaders: WebRuntimeLoaderEntry[] = [
      'slots',
      'app-modules',
      'session-view',
      'project-view',
      'snapshot',
      'react-host',
      'shell',
      'ui-hub',
      'core-pick',
      'core-notices',
    ].map((id) => ({
      id,
      tier: CRITICAL_BOOT_PLUGIN_IDS.has(id) ? 'critical' : 'deferred',
      config: id === 'shell' ? { fromConfig: true } : null,
      load: async () => {
        events.push(`load:${id}`)
        return { name: id, apply() {} } as unknown as Plugin
      },
    }))

    const registeredConfigs = new Map<string, unknown>()
    const ctx = {
      plugin: async (mod: unknown, extra?: unknown) => {
        const pluginName = (mod as { name: string }).name
        events.push(`register:${pluginName}`)
        registeredConfigs.set(pluginName, extra)
      },
    }

    const result = await runTwoTierBoot({
      ctx: ctx as unknown as Parameters<typeof runTwoTierBoot>[0]['ctx'],
      el,
      loaders,
      pathname: '/',
      yieldFrame: async () => {
        yieldCount += 1
        events.push(`yield:${yieldCount}`)
      },
      onShellReady: () => {
        events.push('shell-ready')
      },
      onBootComplete: () => {
        events.push('boot-complete')
      },
    })

    assert.deepEqual(result.criticalIds, [
      'slots',
      'app-modules',
      'session-view',
      'project-view',
      'snapshot',
      'react-host',
      'shell',
    ])
    assert.deepEqual(result.deferredIds, ['ui-hub', 'core-pick', 'core-notices'])

    const shellReadyIdx = events.indexOf('shell-ready')
    const firstYieldIdx = events.indexOf('yield:1')
    const firstDeferredLoadIdx = events.indexOf('load:ui-hub')
    const bootCompleteIdx = events.indexOf('boot-complete')

    assert.ok(shellReadyIdx > events.indexOf('register:shell'))
    assert.ok(firstYieldIdx === shellReadyIdx + 1, 'must yield a frame right after shell-ready')
    assert.ok(firstDeferredLoadIdx > firstYieldIdx, 'Tier 1 chunks must only start loading after Tier 0 yields')

    // 3 deferred plugins => 1 yield before Tier 1 + 2 yields between deferred registrations = 3 yields total
    assert.equal(yieldCount, 3)
    assert.ok(events.indexOf('register:ui-hub') < events.indexOf('yield:2'))
    assert.ok(events.indexOf('yield:2') < events.indexOf('register:core-pick'))
    assert.ok(events.indexOf('register:core-pick') < events.indexOf('yield:3'))
    assert.ok(events.indexOf('yield:3') < events.indexOf('register:core-notices'))
    assert.ok(bootCompleteIdx > events.indexOf('register:core-notices'))

    assert.deepEqual(registeredConfigs.get('react-host'), { el })
    assert.deepEqual(registeredConfigs.get('shell'), { fromConfig: true })
  })

  test('yieldToMain resolves promptly both when visible and when document is hidden', async () => {
    await yieldToMain({ preferAnimationFrame: true })
    const desc = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    try {
      await yieldToMain({ preferAnimationFrame: true })
    } finally {
      if (desc) Object.defineProperty(document, 'visibilityState', desc)
      else delete (document as unknown as Record<string, unknown>).visibilityState
    }
  })

  test('yieldToMain uses scheduler.yield() when available and waits for post-paint macrotask after rAF', async () => {
    const order: string[] = []
    const origScheduler = (globalThis as { scheduler?: unknown }).scheduler
    const origRaf = globalThis.requestAnimationFrame
    let schedCalls = 0
    ;(globalThis as { scheduler?: unknown }).scheduler = {
      yield: () => {
        schedCalls += 1
        order.push(`scheduler.yield:${schedCalls}`)
        return Promise.resolve()
      },
    }
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      order.push('raf')
      queueMicrotask(() => cb(16))
      return 1
    }) as typeof requestAnimationFrame
    try {
      await yieldToMain({ preferAnimationFrame: false })
      assert.deepEqual(order, ['scheduler.yield:1'])

      order.length = 0
      await yieldToMain({ preferAnimationFrame: true })
      assert.deepEqual(order, ['raf', 'scheduler.yield:2'])
    } finally {
      if (origScheduler === undefined) delete (globalThis as { scheduler?: unknown }).scheduler
      else (globalThis as { scheduler?: unknown }).scheduler = origScheduler
      globalThis.requestAnimationFrame = origRaf
    }
  })

  test('runTwoTierBoot cooperatively time-slices Tier 0 when registration exceeds 16ms budget', async () => {
    const events: string[] = []
    const el = document.createElement('div')
    let fakeClock = 0
    const loaders = makeLoaders(['slots', 'app-modules', 'shell', 'ui-hub'])
    const ctx = {
      plugin: async (mod: unknown) => {
        const pluginName = (mod as { name: string }).name
        // Simulate a heavy synchronous plugin (>16ms) during Tier 0 registration
        if (pluginName === 'slots') fakeClock += 22
        else fakeClock += 4
        events.push(`register:${pluginName}`)
      },
    }

    await runTwoTierBoot({
      ctx: ctx as unknown as Parameters<typeof runTwoTierBoot>[0]['ctx'],
      el,
      loaders,
      pathname: '/',
      now: () => fakeClock,
      criticalSliceBudgetMs: 16,
      yieldSlice: async () => {
        events.push('tier0-slice-yield')
      },
      yieldFrame: async () => {
        events.push('tier1-frame-yield')
      },
      onShellReady: () => {
        events.push('shell-ready')
      },
      onBootComplete: () => {
        events.push('boot-complete')
      },
    })

    assert.deepEqual(events, [
      'register:slots',
      'tier0-slice-yield',
      'register:app-modules',
      'register:shell',
      'shell-ready',
      'tier1-frame-yield',
      'register:ui-hub',
      'boot-complete',
    ])
  })

  test('registerProductionServiceWorker skips dev/test and registers /sw.js on load+idle in prod', () => {
    const register = vi.fn(async () => ({}))
    const addEventListener = vi.fn()
    const requestIdleCallback = vi.fn((cb: () => void) => {
      cb()
      return 1
    })
    const fakeWin = {
      location: { protocol: 'https:' },
      addEventListener,
      requestIdleCallback,
      setTimeout: globalThis.setTimeout.bind(globalThis),
    } as unknown as Window
    const fakeNav = { serviceWorker: { register } } as unknown as Pick<Navigator, 'serviceWorker'>

    // Non-prod must never register
    registerProductionServiceWorker({
      isProd: false,
      nav: fakeNav,
      win: fakeWin,
      doc: { readyState: 'complete' },
    })
    assert.equal(register.mock.calls.length, 0)

    // Prod with complete document registers via idle callback
    registerProductionServiceWorker({
      isProd: true,
      nav: fakeNav,
      win: fakeWin,
      doc: { readyState: 'complete' },
    })
    assert.equal(requestIdleCallback.mock.calls.length, 1)
    assert.equal(register.mock.calls.length, 1)
    assert.deepEqual(register.mock.calls[0], ['/sw.js', { scope: '/' }])

    // Prod while document is loading waits for window load event
    register.mockClear()
    addEventListener.mockClear()
    registerProductionServiceWorker({
      isProd: true,
      nav: fakeNav,
      win: fakeWin,
      doc: { readyState: 'loading' },
    })
    assert.equal(register.mock.calls.length, 0)
    assert.equal(addEventListener.mock.calls.length, 1)
    assert.equal(addEventListener.mock.calls[0]?.[0], 'load')
    const onLoad = addEventListener.mock.calls[0]?.[1] as () => void
    onLoad()
    assert.equal(register.mock.calls.length, 1)
  })
})

describe('Production Service Worker (public/sw.js)', () => {
  const swSource = readFileSync(resolve(import.meta.dirname, '../public/sw.js'), 'utf8')

  function createSwHarness(options?: { failCacheOpen?: boolean; maxEntriesOverride?: number }) {
    const listeners = new Map<string, Array<(event: any) => void>>()
    const stores = new Map<string, Map<string, Response>>()
    let skipWaitingCalls = 0
    let claimCalls = 0
    const networkFetches: string[] = []

    const cachesMock = {
      async open(name: string) {
        if (options?.failCacheOpen) throw new Error('QuotaExceededError')
        let store = stores.get(name)
        if (!store) {
          store = new Map()
          stores.set(name, store)
        }
        return {
          async match(req: Request | string) {
            const key = typeof req === 'string' ? req : req.url
            return store!.get(key)
          },
          async put(req: Request | string, res: Response) {
            const key = typeof req === 'string' ? req : req.url
            store!.set(key, res)
          },
          async keys() {
            return [...store!.keys()].map((url) => ({ url }))
          },
          async delete(req: { url: string } | string) {
            const key = typeof req === 'string' ? req : req.url
            return store!.delete(key)
          },
        }
      },
      async keys() {
        return [...stores.keys()]
      },
      async delete(name: string) {
        return stores.delete(name)
      },
    }

    const fetchMock = vi.fn(async (req: Request | string) => {
      const url = typeof req === 'string' ? req : req.url
      networkFetches.push(url)
      if (url.includes('html-fallback')) {
        return new Response('<html>fallback</html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      }
      if (url.includes('no-store')) {
        return new Response('console.log(1)', {
          status: 200,
          headers: { 'content-type': 'application/javascript', 'cache-control': 'no-store' },
        })
      }
      return new Response(`/* ${url} */`, {
        status: 200,
        headers: { 'content-type': 'application/javascript; charset=utf-8' },
      })
    })

    const selfMock: Record<string, unknown> = {
      location: { origin: 'https://biu.example.com' },
      addEventListener(type: string, handler: (event: any) => void) {
        const list = listeners.get(type) ?? []
        list.push(handler)
        listeners.set(type, list)
      },
      skipWaiting() {
        skipWaitingCalls += 1
        return Promise.resolve()
      },
      clients: {
        claim() {
          claimCalls += 1
          return Promise.resolve()
        },
      },
    }

    const source =
      options?.maxEntriesOverride !== undefined
        ? swSource.replace(/const MAX_CACHE_ENTRIES = \d+/, `const MAX_CACHE_ENTRIES = ${options.maxEntriesOverride}`)
        : swSource

    const sandbox: Record<string, unknown> = {
      self: selfMock,
      caches: cachesMock,
      fetch: fetchMock,
      URL,
      Response,
      Headers,
      Promise,
    }
    vm.runInNewContext(
      `${source}\n;globalThis.__swExports = { isImmutableAssetPath, shouldHandleRequest, isCacheableAssetResponse, CACHE_NAME };`,
      sandbox,
    )

    const swExports = sandbox.__swExports as {
      isImmutableAssetPath: (pathname: string) => boolean
      shouldHandleRequest: (request: any, selfOrigin: string) => boolean
      isCacheableAssetResponse: (response: any) => boolean
      CACHE_NAME: string
    }

    return {
      listeners,
      stores,
      fetchMock,
      networkFetches,
      swExports,
      getSkipWaitingCalls: () => skipWaitingCalls,
      getClaimCalls: () => claimCalls,
    }
  }

  test('isImmutableAssetPath accepts only Vite hashed /assets/* files and excludes /api/*, /sw.js, HTML', () => {
    const { swExports } = createSwHarness()
    const { isImmutableAssetPath } = swExports

    // Valid Vite immutable hashed assets
    expect(isImmutableAssetPath('/assets/index--Pskurik.js')).toBe(true)
    expect(isImmutableAssetPath('/assets/markdown-D_GffSe-.js')).toBe(true)
    expect(isImmutableAssetPath('/assets/index-BVBhSZRu.css')).toBe(true)
    expect(isImmutableAssetPath('/assets/KaTeX_Main-B1a2C3d4.woff2')).toBe(true)
    expect(isImmutableAssetPath('/assets/logo-deadbeef.svg')).toBe(true)

    // Excluded paths
    expect(isImmutableAssetPath('/api/snapshot')).toBe(false)
    expect(isImmutableAssetPath('/api/assets/chunk-12345678.js')).toBe(false)
    expect(isImmutableAssetPath('/sw.js')).toBe(false)
    expect(isImmutableAssetPath('/')).toBe(false)
    expect(isImmutableAssetPath('/index.html')).toBe(false)
    expect(isImmutableAssetPath('/pages/doc-1')).toBe(false)
    expect(isImmutableAssetPath('/ws')).toBe(false)
    expect(isImmutableAssetPath('/assets/index-12345678.html')).toBe(false)
    expect(isImmutableAssetPath('/assets/unhashed.js')).toBe(false)
    expect(isImmutableAssetPath('/assets/../secret-12345678.js')).toBe(false)
    expect(isImmutableAssetPath('/assets/nested/chunk-12345678.js')).toBe(false)
  })

  test('never intercepts /api/*, WebSockets, SSE, /sw.js, HTML navigation, POST, or cross-origin', () => {
    const { listeners } = createSwHarness()
    const fetchHandler = listeners.get('fetch')?.[0]
    assert.ok(fetchHandler)

    const bypassRequests = [
      { url: 'https://biu.example.com/api/snapshot', method: 'GET', mode: 'cors', destination: '', headers: new Headers() },
      { url: 'https://biu.example.com/sw.js', method: 'GET', mode: 'same-origin', destination: 'serviceworker', headers: new Headers() },
      { url: 'https://biu.example.com/pages/1', method: 'GET', mode: 'navigate', destination: 'document', headers: new Headers() },
      { url: 'https://biu.example.com/assets/app-12345678.js', method: 'GET', mode: 'navigate', destination: 'document', headers: new Headers() },
      { url: 'https://biu.example.com/assets/app-12345678.js', method: 'GET', mode: 'cors', destination: '', headers: new Headers({ accept: 'text/event-stream' }) },
      { url: 'https://biu.example.com/assets/app-12345678.js', method: 'GET', mode: 'cors', destination: '', headers: new Headers({ upgrade: 'websocket' }) },
      { url: 'https://biu.example.com/assets/app-12345678.js', method: 'POST', mode: 'cors', destination: '', headers: new Headers() },
      { url: 'https://other.example.com/assets/app-12345678.js', method: 'GET', mode: 'cors', destination: 'script', headers: new Headers() },
    ]

    for (const request of bypassRequests) {
      let responded = false
      fetchHandler({
        request,
        respondWith: () => {
          responded = true
        },
      })
      assert.equal(responded, false, `must not intercept ${request.method} ${request.url} (mode=${request.mode})`)
    }
  })

  test('serves cache-first for /assets/*, skips caching HTML/no-store, prunes bounded cache, and recovers on cache error', async () => {
    const harness = createSwHarness({ maxEntriesOverride: 2 })
    const fetchHandler = harness.listeners.get('fetch')?.[0]!

    const dispatchFetch = async (url: string) => {
      let responsePromise: Promise<Response> | undefined
      fetchHandler({
        request: { url, method: 'GET', mode: 'cors', destination: 'script', headers: new Headers() },
        respondWith(p: Promise<Response>) {
          responsePromise = p
        },
      })
      assert.ok(responsePromise, `expected SW to handle ${url}`)
      return await responsePromise
    }

    // First fetch hits network and caches; second fetch serves from cache without hitting network
    const res1 = await dispatchFetch('https://biu.example.com/assets/chunkA-12345678.js')
    assert.equal(res1.status, 200)
    assert.equal(harness.networkFetches.length, 1)

    const res2 = await dispatchFetch('https://biu.example.com/assets/chunkA-12345678.js')
    assert.equal(res2.status, 200)
    assert.equal(harness.networkFetches.length, 1)

    // Bounded max entries (max=2): adding B and C evicts oldest A
    await dispatchFetch('https://biu.example.com/assets/chunkB-12345678.js')
    await dispatchFetch('https://biu.example.com/assets/chunkC-12345678.js')
    const store = harness.stores.get(harness.swExports.CACHE_NAME)!
    assert.equal(store.size, 2)
    assert.equal(store.has('https://biu.example.com/assets/chunkA-12345678.js'), false)
    assert.equal(store.has('https://biu.example.com/assets/chunkC-12345678.js'), true)

    // HTML fallback and no-store responses are never stored in cache
    await dispatchFetch('https://biu.example.com/assets/html-fallback-12345678.js')
    await dispatchFetch('https://biu.example.com/assets/no-store-12345678.js')
    assert.equal(store.has('https://biu.example.com/assets/html-fallback-12345678.js'), false)
    assert.equal(store.has('https://biu.example.com/assets/no-store-12345678.js'), false)

    // Cache storage failure falls back cleanly to network
    const failing = createSwHarness({ failCacheOpen: true })
    let fallbackPromise: Promise<Response> | undefined
    failing.listeners.get('fetch')![0]!({
      request: {
        url: 'https://biu.example.com/assets/resilient-12345678.js',
        method: 'GET',
        mode: 'cors',
        destination: 'script',
        headers: new Headers(),
      },
      respondWith(p: Promise<Response>) {
        fallbackPromise = p
      },
    })
    const fallbackRes = await fallbackPromise!
    assert.equal(fallbackRes.status, 200)
    assert.equal(failing.networkFetches.length, 1)
  })

  test('prunes old cache versions on activate and supports SKIP_WAITING message', async () => {
    const harness = createSwHarness()
    harness.stores.set('biu-assets-v0', new Map())
    harness.stores.set(harness.swExports.CACHE_NAME, new Map())
    harness.stores.set('other-app-cache', new Map())

    let activatePromise: Promise<unknown> | undefined
    harness.listeners.get('activate')![0]!({
      waitUntil(p: Promise<unknown>) {
        activatePromise = p
      },
    })
    await activatePromise
    assert.equal(harness.stores.has('biu-assets-v0'), false)
    assert.equal(harness.stores.has(harness.swExports.CACHE_NAME), true)
    assert.equal(harness.stores.has('other-app-cache'), true)
    assert.equal(harness.getClaimCalls(), 1)

    const beforeSkip = harness.getSkipWaitingCalls()
    harness.listeners.get('message')![0]!({ data: { type: 'SKIP_WAITING' } })
    assert.equal(harness.getSkipWaitingCalls(), beforeSkip + 1)
  })
})
