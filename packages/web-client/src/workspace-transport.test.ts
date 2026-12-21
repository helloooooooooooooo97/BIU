import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import { apiFetch, registerApiRequestInterceptor } from './api-client.ts'
import {
  HOST_CONTROL_ROUTE_PATTERNS,
  ensureWorkspaceAssetTicket,
  getPendingWorkspaceEndpointSync,
  installGlobalWorkspaceTransport,
  isHostControlPath,
  resetWorkspaceEndpoint,
  resolveApiRequest,
  resolveAssetUrl,
  resolveWorkspaceWsUrl,
  resolveWsUrl,
  rewriteElementAssetUrls,
  setWorkspaceEndpoint,
  subscribeWorkspaceEndpoint,
  syncWorkspaceEndpoint,
  updateWorkspaceAssetTicket,
} from './workspace-transport.ts'

afterEach(() => {
  resetWorkspaceEndpoint()
})

describe('WorkspaceTransport direct cloud routing', () => {
  it('keeps host-shell control paths local while routing all workspace APIs directly to cloud origin', () => {
    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'https://cloud.biu.example/',
      workspaceId: 'ws_cloud_1',
      token: 'tok_cloud_abc',
    })

    // Host-shell paths stay relative (local 3151)
    for (const hostPath of [
      '/api/runtime',
      '/api/ops',
      '/api/ops/diagnostics',
      '/api/ops/diagnostics?window=15m',
      '/api/ops/diagnostics/export',
      '/api/ops/traces/tr_123',
      '/api/ops/profile/cpu',
      '/api/ops/reset',
      '/api/account/me',
      '/api/account/active',
      '/api/account/cloud',
      '/api/account/cloud/endpoint',
      '/api/account/workspaces',
    ]) {
      assert.equal(isHostControlPath(hostPath), true)
      const res = resolveApiRequest(hostPath)
      assert.equal(res.url, hostPath)
    }

    // All workspace APIs — including plugins, snapshot, db, agents, chat, access, workspace sub-routes — go directly to cloud
    for (const wsPath of [
      '/api/db/list?path=/pages',
      '/api/snapshot',
      '/api/plugins/catalog',
      '/api/plugins/p1',
      '/api/agents',
      '/api/chat/config',
      '/api/account/access?collection=/pages',
      '/api/account/workspaces/ws_cloud_1/members',
      '/api/account/workspaces/ws_cloud_1/actor-scopes',
    ]) {
      assert.equal(isHostControlPath(wsPath), false)
      const res = resolveApiRequest(wsPath, { method: 'GET' })
      assert.equal(res.url, `https://cloud.biu.example${wsPath}`)
      const headers = new Headers(res.init.headers)
      assert.equal(headers.get('authorization'), 'Bearer tok_cloud_abc')
      assert.equal(headers.get('x-biu-workspace-id'), 'ws_cloud_1')
    }
  })

  it('routes /ws and custom WS paths directly to cloud wss origin with workspaceId & token', () => {
    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'https://cloud.biu.example',
      workspaceId: 'ws_cloud_1',
      token: 'tok_cloud_abc',
    })
    assert.equal(
      resolveWsUrl('/ws'),
      'wss://cloud.biu.example/ws?workspaceId=ws_cloud_1&token=tok_cloud_abc',
    )
    assert.equal(
      resolveWsUrl('/ws/terminal?cols=80'),
      'wss://cloud.biu.example/ws/terminal?cols=80&workspaceId=ws_cloud_1&token=tok_cloud_abc',
    )
    // When a single-use wsTicket is provided, long-lived token must NOT appear in the URL
    assert.equal(
      resolveWsUrl('/ws', { wsTicket: 'biu_wst_once123' }),
      'wss://cloud.biu.example/ws?workspaceId=ws_cloud_1&wsTicket=biu_wst_once123',
    )
  })

  it('rewrites relative asset URLs to signed direct cloud URLs with HMAC ticket', () => {
    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'https://cloud.biu.example',
      workspaceId: 'ws_cloud_1',
      token: 'tok_cloud_abc',
    })
    const futureExp = Date.now() + 60_000
    updateWorkspaceAssetTicket({
      uid: 'acc_1',
      ws: 'ws_cloud_1',
      exp: futureExp,
      sig: 'sig_xyz',
    })

    const resolved = resolveAssetUrl('/api/db/file/photo.png')
    assert.equal(
      resolved,
      `https://cloud.biu.example/api/db/file/photo.png?uid=acc_1&ws=ws_cloud_1&exp=${futureExp}&sig=sig_xyz`,
    )
    assert.equal(
      resolveAssetUrl('/api/page/file/doc.pdf?download=1'),
      `https://cloud.biu.example/api/page/file/doc.pdf?download=1&uid=acc_1&ws=ws_cloud_1&exp=${futureExp}&sig=sig_xyz`,
    )
    assert.equal(
      resolveAssetUrl('/api/channels/ch_1/uploads/shot.png'),
      `https://cloud.biu.example/api/channels/ch_1/uploads/shot.png?uid=acc_1&ws=ws_cloud_1&exp=${futureExp}&sig=sig_xyz`,
    )
    // Non-asset or already-absolute URLs are left untouched
    assert.equal(resolveAssetUrl('https://cdn.other.com/a.png'), 'https://cdn.other.com/a.png')
    assert.equal(resolveAssetUrl('data:image/png;base64,AAA'), 'data:image/png;base64,AAA')
    assert.equal(resolveAssetUrl('/api/db/list'), '/api/db/list')
  })

  it('integrates apiFetch directly with active cloud endpoint', async () => {
    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'http://192.168.1.8:3141',
      workspaceId: 'ws_lan_1',
      token: 'tok_lan',
    })
    const calls: Array<{ url: string; auth: string | null; ws: string | null }> = []
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      calls.push({
        url: String(input),
        auth: headers.get('authorization'),
        ws: headers.get('x-biu-workspace-id'),
      })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof globalThis.fetch
    try {
      await apiFetch('/api/snapshot')
      await apiFetch('/api/account/me')
      assert.deepEqual(calls, [
        { url: 'http://192.168.1.8:3141/api/snapshot', auth: 'Bearer tok_lan', ws: 'ws_lan_1' },
        { url: '/api/account/me', auth: null, ws: null },
      ])
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('rewrites DOM img/video/a asset attributes and re-signs on ticket rotation', () => {
    const makeEl = (tagName: string, attrs: Record<string, string>) => {
      const map = new Map(Object.entries(attrs))
      return {
        tagName,
        getAttribute: (k: string) => map.get(k) ?? null,
        setAttribute: (k: string, v: string) => map.set(k, v),
        hasAttribute: (k: string) => map.has(k),
      } as unknown as Element
    }
    const img = makeEl('IMG', { src: '/api/db/file/a.png' })
    const link = makeEl('A', { href: '/api/doc/file/report.pdf?download=1' })
    const ext = makeEl('IMG', { src: 'https://cdn.example.com/logo.png' })
    const root = { querySelectorAll: () => [img, link, ext] }

    const exp1 = Date.now() + 60_000
    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'https://cloud.biu.example',
      workspaceId: 'ws_1',
      token: 'tok',
      assetTicket: { uid: 'acc_1', ws: 'ws_1', exp: exp1, sig: 'sig1' },
    })
    rewriteElementAssetUrls(root)
    assert.equal(img.getAttribute('src'), `https://cloud.biu.example/api/db/file/a.png?uid=acc_1&ws=ws_1&exp=${exp1}&sig=sig1`)
    assert.equal(link.getAttribute('href'), `https://cloud.biu.example/api/doc/file/report.pdf?download=1&uid=acc_1&ws=ws_1&exp=${exp1}&sig=sig1`)
    assert.equal(ext.getAttribute('src'), 'https://cdn.example.com/logo.png')

    // Rotate ticket and verify live DOM elements re-sign cleanly using tracked logical path
    const exp2 = Date.now() + 120_000
    updateWorkspaceAssetTicket({ uid: 'acc_1', ws: 'ws_1', exp: exp2, sig: 'sig2' })
    rewriteElementAssetUrls(root)
    assert.equal(img.getAttribute('src'), `https://cloud.biu.example/api/db/file/a.png?uid=acc_1&ws=ws_1&exp=${exp2}&sig=sig2`)
  })

  it('does not mutate DOM in local mode or inside ProseMirror editors', () => {
    let writes = 0
    const makeEl = (tagName: string, attrs: Record<string, string>, inEditor = false) => {
      const map = new Map(Object.entries(attrs))
      return {
        tagName,
        closest: (selector: string) => (inEditor && selector.includes('.ProseMirror') ? ({} as Element) : null),
        getAttribute: (k: string) => map.get(k) ?? null,
        setAttribute: (k: string, v: string) => {
          writes += 1
          map.set(k, v)
        },
        hasAttribute: (k: string) => map.has(k),
      } as unknown as Element
    }

    // In local/same-origin mode, no attributes should be written at all
    resetWorkspaceEndpoint()
    const localLink = makeEl('A', { href: '/api/db/file/part-001.base64?download=a.base64' })
    rewriteElementAssetUrls({ querySelectorAll: () => [localLink] })
    assert.equal(writes, 0)
    assert.equal(localLink.hasAttribute('data-biu-asset-href'), false)

    // Even in cloud mode, ProseMirror-managed elements must never be mutated externally
    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'https://cloud.biu.example',
      workspaceId: 'ws_1',
      token: 'tok',
      assetTicket: { uid: 'acc_1', ws: 'ws_1', exp: Date.now() + 60_000, sig: 'sig1' },
    })
    const pmLink = makeEl('A', { href: '/api/db/file/part-001.base64?download=a.base64' }, true)
    rewriteElementAssetUrls({ querySelectorAll: () => [pmLink] })
    assert.equal(writes, 0)
    assert.equal(pmLink.getAttribute('href'), '/api/db/file/part-001.base64?download=a.base64')
  })

  it('overwrites local Authorization and X-Biu-Workspace-Id from interceptors with cloud credentials', async () => {
    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'http://localhost:3141',
      workspaceId: 'ws_cloud_9',
      token: 'tok_cloud_real',
    })
    const unregister = registerApiRequestInterceptor((_path, init) => {
      const headers = new Headers(init.headers)
      if (!headers.has('authorization')) headers.set('authorization', 'Bearer tok_local_3151')
      if (!headers.has('x-biu-workspace-id')) headers.set('x-biu-workspace-id', 'ws_stale_local')
      return { ...init, headers }
    })
    const calls: Array<{ url: string; auth: string | null; ws: string | null; credentials: RequestCredentials | undefined }> = []
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      calls.push({
        url: String(input),
        auth: headers.get('authorization'),
        ws: headers.get('x-biu-workspace-id'),
        credentials: init?.credentials,
      })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof globalThis.fetch
    try {
      await apiFetch('/api/db/list?path=/pages')
      await apiFetch('/api/account/me')
      assert.deepEqual(calls, [
        {
          url: 'http://localhost:3141/api/db/list?path=/pages',
          auth: 'Bearer tok_cloud_real',
          ws: 'ws_cloud_9',
          credentials: 'omit',
        },
        {
          url: '/api/account/me',
          auth: 'Bearer tok_local_3151',
          ws: 'ws_stale_local',
          credentials: undefined,
        },
      ])
    } finally {
      unregister()
      globalThis.fetch = prevFetch
    }
  })

  it('waits for in-flight syncWorkspaceEndpoint before dispatching workspace API requests', async () => {
    const unregister = registerApiRequestInterceptor((_path, init) => {
      const headers = new Headers(init.headers)
      if (!headers.has('authorization')) headers.set('authorization', 'Bearer tok_local_3151')
      return { ...init, headers }
    })
    const calls: Array<{ url: string; auth: string | null; ws: string | null }> = []
    let releaseEndpoint!: () => void
    const endpointGate = new Promise<void>((resolve) => {
      releaseEndpoint = resolve
    })
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      calls.push({
        url,
        auth: headers.get('authorization'),
        ws: headers.get('x-biu-workspace-id'),
      })
      if (url.startsWith('/api/account/cloud/endpoint')) {
        await endpointGate
        return new Response(
          JSON.stringify({
            mode: 'cloud',
            origin: 'http://localhost:3141',
            workspaceId: 'ws_cloud_boot',
            token: 'tok_cloud_boot',
          }),
          { status: 200 },
        )
      }
      if (url === 'http://localhost:3141/api/asset-ticket') {
        return new Response(
          JSON.stringify({ uid: 'u1', ws: 'ws_cloud_boot', exp: Date.now() + 60_000, sig: 's1' }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 })
    }) as typeof globalThis.fetch
    try {
      const syncing = syncWorkspaceEndpoint('ws_cloud_boot')
      const dbCall = apiFetch('/api/db/list?path=/pages')
      releaseEndpoint()
      await Promise.all([syncing, dbCall])

      assert.equal(calls[0]?.url, '/api/account/cloud/endpoint?workspaceId=ws_cloud_boot')
      assert.equal(calls[0]?.auth, 'Bearer tok_local_3151')
      const dbReq = calls.find((c) => c.url.includes('/api/db/list'))
      assert.deepEqual(dbReq, {
        url: 'http://localhost:3141/api/db/list?path=/pages',
        auth: 'Bearer tok_cloud_boot',
        ws: 'ws_cloud_boot',
      })
    } finally {
      unregister()
      globalThis.fetch = prevFetch
    }
  })

  it('coalesces concurrent syncWorkspaceEndpoint calls for the same workspace and allows force refresh', async () => {
    let endpointCalls = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/account/cloud/endpoint')) {
        endpointCalls += 1
        if (endpointCalls === 1) await firstGate
        return new Response(
          JSON.stringify({ mode: 'local', origin: '', workspaceId: 'ws_same' }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof globalThis.fetch
    try {
      const p1 = syncWorkspaceEndpoint('ws_same')
      const p2 = syncWorkspaceEndpoint('ws_same')
      assert.equal(endpointCalls, 1)
      releaseFirst()
      const [r1, r2] = await Promise.all([p1, p2])
      assert.equal(endpointCalls, 1)
      assert.equal(r1.workspaceId, 'ws_same')
      assert.equal(r2.workspaceId, 'ws_same')

      // Force option starts a fresh sync
      await syncWorkspaceEndpoint('ws_same', { force: true })
      assert.equal(endpointCalls, 2)
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('only observes DOM mutations for asset URLs in cloud mode and early-returns in local mode', () => {
    let queryCalls = 0
    resetWorkspaceEndpoint()
    rewriteElementAssetUrls({
      querySelectorAll: () => {
        queryCalls += 1
        return []
      },
    })
    assert.equal(queryCalls, 0)

    let observeCount = 0
    let disconnectCount = 0
    const prevDocument = (globalThis as { document?: unknown }).document
    const prevObserver = (globalThis as { MutationObserver?: unknown }).MutationObserver
    class FakeMutationObserver {
      observe() {
        observeCount += 1
      }
      disconnect() {
        disconnectCount += 1
      }
    }
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { documentElement: {}, querySelectorAll: () => [] },
    })
    Object.defineProperty(globalThis, 'MutationObserver', {
      configurable: true,
      value: FakeMutationObserver,
    })
    const stop = installGlobalWorkspaceTransport()
    try {
      // Local mode: never starts observing
      assert.equal(observeCount, 0)
      assert.equal(disconnectCount, 0)

      // Switching to cloud mode connects observer
      setWorkspaceEndpoint({
        mode: 'cloud',
        origin: 'https://cloud.biu.example',
        workspaceId: 'ws_obs',
        token: 'tok',
      })
      assert.equal(observeCount, 1)
      assert.equal(disconnectCount, 0)

      // Switching back to local mode disconnects observer
      resetWorkspaceEndpoint()
      assert.equal(observeCount, 1)
      assert.equal(disconnectCount, 1)
    } finally {
      stop()
      if (prevDocument === undefined) {
        delete (globalThis as { document?: unknown }).document
      } else {
        Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDocument })
      }
      if (prevObserver === undefined) {
        delete (globalThis as { MutationObserver?: unknown }).MutationObserver
      } else {
        Object.defineProperty(globalThis, 'MutationObserver', { configurable: true, value: prevObserver })
      }
    }
  })

  it('covers every backend { scope: "host" } route via HOST_CONTROL_ROUTE_PATTERNS and never intercepts workspace data-plane routes', () => {
    // 1. Every declared pattern in HOST_CONTROL_ROUTE_PATTERNS matches isHostControlPath
    assert.ok(HOST_CONTROL_ROUTE_PATTERNS.length >= 11)
    for (const entry of HOST_CONTROL_ROUTE_PATTERNS) {
      const sample = entry.match === 'prefix' && entry.pattern.endsWith('/') ? `${entry.pattern}tok_123/accept` : entry.pattern
      assert.equal(isHostControlPath(sample), true, `expected ${sample} to match isHostControlPath`)
    }

    // 2. Contract check: every canonical backend { scope: 'host' } route across host-http, host-account,
    //    desktop-cloud-link, and host-observability must match isHostControlPath and stay local in cloud mode.
    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'https://cloud.biu.example',
      workspaceId: 'ws_contract_1',
      token: 'tok_contract',
    })
    const canonicalHostRoutes = [
      '/api/runtime',
      '/api/ops',
      '/api/ops/diagnostics',
      '/api/ops/diagnostics/export',
      '/api/ops/traces/sample_id',
      '/api/ops/profile/cpu',
      '/api/ops/reset',
      '/api/account/me',
      '/api/account/active',
      '/api/account/login',
      '/api/account/register',
      '/api/account/logout',
      '/api/account/password',
      '/api/account/profile',
      '/api/account/workspaces',
      '/api/account/cloud',
      '/api/account/cloud/login',
      '/api/account/cloud/register',
      '/api/account/cloud/logout',
      '/api/account/cloud/endpoint',
      '/api/account/invites/sample_id/accept',
    ]
    for (const concrete of canonicalHostRoutes) {
      assert.equal(
        isHostControlPath(concrete),
        true,
        `backend host-scoped route ${concrete} must be matched by isHostControlPath`,
      )
      assert.equal(
        resolveApiRequest(concrete).url,
        concrete,
        `host-scoped route ${concrete} must stay on local origin even in cloud mode`,
      )
    }

    // 3. Workspace data-plane routes must NEVER be intercepted as host control paths
    const dataPlanePaths = [
      '/api/db/list',
      '/api/db/list?path=/pages',
      '/api/db/create',
      '/api/db/content?path=/pages/p1',
      '/api/db/file/image.png',
      '/api/agents',
      '/api/agents/ag_1/send',
      '/api/agents/ag_1/pin',
      '/api/pages',
      '/api/pages/pg_1',
      '/api/page/file/doc.pdf',
      '/api/mcp',
      '/api/mcp/info',
      '/api/mcp/rotate',
      '/api/snapshot',
      '/api/plugins/catalog',
      '/api/activations/resource?kind=mcp&id=echo',
      '/api/account/workspaces/ws_1',
      '/api/account/workspaces/ws_1/permissions',
      '/api/account/workspaces/ws_1/members',
      '/api/account/workspaces/ws_1/invites',
      '/api/account/workspaces/ws_1/actor-scopes',
      '/api/account/access',
      '/api/account/access-requests',
      '/api/account/workspace-profile',
      '/api/account/starred',
      '/api/account/member-activity',
      '/api/account/presence',
      '/api/account/mcp/credentials',
      '/api/account/cloud-other',
      '/api/ops-other',
    ]
    for (const path of dataPlanePaths) {
      assert.equal(isHostControlPath(path), false, `data-plane route ${path} must NOT be classified as host control`)
    }
  })

  it('decouples asset ticket minting from syncWorkspaceEndpoint so workspace APIs never block behind /api/asset-ticket, and lazily mints on protected asset access without firing 401 URLs', async () => {
    const exp1 = Date.now() + 60_000
    let ticketFetches = 0
    const seenEndpoints: Array<{ mode: string; sig: string | null }> = []
    const unsub = subscribeWorkspaceEndpoint((ep) => {
      if (ep.mode === 'cloud') {
        seenEndpoints.push({ mode: ep.mode, sig: ep.assetTicket?.sig ?? null })
      }
    })
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/account/cloud/endpoint')) {
        return new Response(
          JSON.stringify({
            mode: 'cloud',
            origin: 'https://cloud.biu.example',
            workspaceId: 'ws_no_401',
            token: 'tok_cloud',
          }),
          { status: 200 },
        )
      }
      if (url === 'https://cloud.biu.example/api/asset-ticket') {
        ticketFetches += 1
        return new Response(
          JSON.stringify({ uid: 'acc_1', ws: 'ws_no_401', exp: exp1, sig: 'sig_lazy' }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof globalThis.fetch

    try {
      const ep = await syncWorkspaceEndpoint('ws_no_401')
      assert.equal(ep.mode, 'cloud')
      assert.equal(ep.assetTicket, null)
      assert.equal(ticketFetches, 0, 'syncWorkspaceEndpoint must NOT fetch /api/asset-ticket eagerly')
      assert.deepEqual(seenEndpoints, [{ mode: 'cloud', sig: null }])

      // Rewriting an unloaded protected <img> before ticket arrives must NOT write an unsigned cloud URL;
      // instead it lazily triggers ensureWorkspaceAssetTicket() and signs once ticket arrives.
      const attrs = new Map<string, string>([['src', '/api/db/file/hero.png']])
      const img = {
        tagName: 'IMG',
        getAttribute: (k: string) => attrs.get(k) ?? null,
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        hasAttribute: (k: string) => attrs.has(k),
      } as unknown as Element
      rewriteElementAssetUrls({ querySelectorAll: () => [img] })
      assert.equal(img.getAttribute('src'), '/api/db/file/hero.png')

      const ticket = await ensureWorkspaceAssetTicket()
      assert.equal(ticket?.sig, 'sig_lazy')
      assert.equal(ticketFetches, 1, 'concurrent/on-demand ticket requests share one singleflight fetch')

      rewriteElementAssetUrls({ querySelectorAll: () => [img] })
      assert.equal(
        img.getAttribute('src'),
        `https://cloud.biu.example/api/db/file/hero.png?uid=acc_1&ws=ws_no_401&exp=${exp1}&sig=sig_lazy`,
      )
    } finally {
      unsub()
      globalThis.fetch = prevFetch
    }
  })

  it('deduplicates back-to-back syncWorkspaceEndpoint calls within TTL and skips blocking gate on warm local reload', async () => {
    let endpointCalls = 0
    let releaseSecond!: () => void
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    const prevFetch = globalThis.fetch
    const prevLocalStorage = (globalThis as { localStorage?: Storage }).localStorage
    const store = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size
      },
    } as unknown as Storage
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: fakeStorage })

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/account/cloud/endpoint')) {
        endpointCalls += 1
        if (endpointCalls === 2) await secondGate
        return new Response(
          JSON.stringify({ mode: 'local', origin: '', workspaceId: 'ws_warm_local' }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ items: ['fast'] }), { status: 200 })
    }) as typeof globalThis.fetch

    try {
      // Cold boot resolves & persists local endpoint
      await syncWorkspaceEndpoint('ws_warm_local')
      assert.equal(endpointCalls, 1)

      // Consecutive boot calls (e.g. main.tsx -> useShellBootstrap -> AuthGate) hit TTL cache (0 extra requests)
      await syncWorkspaceEndpoint('ws_warm_local')
      await syncWorkspaceEndpoint('ws_warm_local')
      assert.equal(endpointCalls, 1)

      // Simulate warm reload: persisted local endpoint exists in localStorage, in-memory TTL cleared via cache reset
      // (without calling resetWorkspaceEndpoint which clears persisted storage)
      const persistedRaw = store.get('biu.workspace.endpoint.v1')
      assert.ok(persistedRaw && persistedRaw.includes('ws_warm_local'))
      const { resetWorkspaceClientCaches } = await import('./cache.ts')
      resetWorkspaceClientCaches()

      // Background validation starts for ws_warm_local, but must NOT block /api/db/list
      const bgSync = syncWorkspaceEndpoint('ws_warm_local')
      assert.equal(getPendingWorkspaceEndpointSync(), null, 'warm local reload must NOT block workspace /api/* requests')
      const dbRes = await apiFetch('/api/db/list?path=/pages')
      assert.equal(dbRes.status, 200)

      releaseSecond()
      await bgSync
      assert.equal(endpointCalls, 2)
    } finally {
      globalThis.fetch = prevFetch
      if (prevLocalStorage === undefined) {
        delete (globalThis as { localStorage?: Storage }).localStorage
      } else {
        Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevLocalStorage })
      }
    }
  })

  it('preserves immutable browser cache for already-loaded img on periodic ticket rotation but rewrites unloaded/errored img or origin/workspace change', () => {
    class FakeHTMLImageElement {
      tagName = 'IMG'
      complete: boolean
      naturalWidth: number
      writes = 0
      private attrs: Map<string, string>
      constructor(attrs: Record<string, string>, opts: { complete: boolean; naturalWidth: number }) {
        this.attrs = new Map(Object.entries(attrs))
        this.complete = opts.complete
        this.naturalWidth = opts.naturalWidth
      }
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null
      }
      setAttribute(k: string, v: string) {
        if (k === 'src') this.writes += 1
        this.attrs.set(k, v)
      }
      hasAttribute(k: string) {
        return this.attrs.has(k)
      }
    }

    const prevImgCtor = (globalThis as { HTMLImageElement?: unknown }).HTMLImageElement
    Object.defineProperty(globalThis, 'HTMLImageElement', {
      configurable: true,
      value: FakeHTMLImageElement,
    })

    try {
      const loadedImg = new FakeHTMLImageElement(
        { src: '/api/db/file/cached.png' },
        { complete: true, naturalWidth: 640 },
      )
      const erroredImg = new FakeHTMLImageElement(
        { src: '/api/db/file/broken.png' },
        { complete: true, naturalWidth: 0 },
      )
      const pendingImg = new FakeHTMLImageElement(
        { src: '/api/db/file/loading.png' },
        { complete: false, naturalWidth: 0 },
      )
      const linkMap = new Map<string, string>([['href', '/api/doc/file/spec.pdf']])
      const link = {
        tagName: 'A',
        getAttribute: (k: string) => linkMap.get(k) ?? null,
        setAttribute: (k: string, v: string) => linkMap.set(k, v),
        hasAttribute: (k: string) => linkMap.has(k),
      } as unknown as Element

      const root = {
        querySelectorAll: () => [
          loadedImg as unknown as Element,
          erroredImg as unknown as Element,
          pendingImg as unknown as Element,
          link,
        ],
      }

      const exp1 = Date.now() + 60_000
      setWorkspaceEndpoint({
        mode: 'cloud',
        origin: 'https://cloud.biu.example',
        workspaceId: 'ws_1',
        token: 'tok',
        assetTicket: { uid: 'acc_1', ws: 'ws_1', exp: exp1, sig: 'sig1' },
      })
      rewriteElementAssetUrls(root)
      assert.equal(
        loadedImg.getAttribute('src'),
        `https://cloud.biu.example/api/db/file/cached.png?uid=acc_1&ws=ws_1&exp=${exp1}&sig=sig1`,
      )
      assert.equal(loadedImg.writes, 1)

      // Periodic 10-minute ticket rotation on same origin + workspace:
      // loadedImg MUST NOT mutate src, while errored/pending img and <a> link MUST re-sign
      const exp2 = Date.now() + 120_000
      updateWorkspaceAssetTicket({ uid: 'acc_1', ws: 'ws_1', exp: exp2, sig: 'sig2' })
      rewriteElementAssetUrls(root)
      assert.equal(
        loadedImg.getAttribute('src'),
        `https://cloud.biu.example/api/db/file/cached.png?uid=acc_1&ws=ws_1&exp=${exp1}&sig=sig1`,
      )
      assert.equal(loadedImg.writes, 1)
      assert.equal(
        erroredImg.getAttribute('src'),
        `https://cloud.biu.example/api/db/file/broken.png?uid=acc_1&ws=ws_1&exp=${exp2}&sig=sig2`,
      )
      assert.equal(
        pendingImg.getAttribute('src'),
        `https://cloud.biu.example/api/db/file/loading.png?uid=acc_1&ws=ws_1&exp=${exp2}&sig=sig2`,
      )
      assert.equal(
        link.getAttribute('href'),
        `https://cloud.biu.example/api/doc/file/spec.pdf?uid=acc_1&ws=ws_1&exp=${exp2}&sig=sig2`,
      )

      // Switching workspace on the same origin MUST rewrite even loaded images
      const exp3 = Date.now() + 180_000
      setWorkspaceEndpoint({
        mode: 'cloud',
        origin: 'https://cloud.biu.example',
        workspaceId: 'ws_2',
        token: 'tok2',
        assetTicket: { uid: 'acc_1', ws: 'ws_2', exp: exp3, sig: 'sig3' },
      })
      rewriteElementAssetUrls(root)
      assert.equal(
        loadedImg.getAttribute('src'),
        `https://cloud.biu.example/api/db/file/cached.png?uid=acc_1&ws=ws_2&exp=${exp3}&sig=sig3`,
      )
      assert.equal(loadedImg.writes, 2)

      // Switching cloud origin MUST rewrite even loaded images
      const exp4 = Date.now() + 240_000
      setWorkspaceEndpoint({
        mode: 'cloud',
        origin: 'https://cloud2.biu.example',
        workspaceId: 'ws_2',
        token: 'tok2',
        assetTicket: { uid: 'acc_1', ws: 'ws_2', exp: exp4, sig: 'sig4' },
      })
      rewriteElementAssetUrls(root)
      assert.equal(
        loadedImg.getAttribute('src'),
        `https://cloud2.biu.example/api/db/file/cached.png?uid=acc_1&ws=ws_2&exp=${exp4}&sig=sig4`,
      )
      assert.equal(loadedImg.writes, 3)
    } finally {
      if (prevImgCtor === undefined) {
        delete (globalThis as { HTMLImageElement?: unknown }).HTMLImageElement
      } else {
        Object.defineProperty(globalThis, 'HTMLImageElement', { configurable: true, value: prevImgCtor })
      }
    }
  })

  it('does not self-abort scoped apiFetch requests waiting on blocking syncWorkspaceEndpoint', async () => {
    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'https://cloud-a.biu.example',
      workspaceId: 'ws_a',
      token: 'tok_a',
    })
    let releaseEndpoint!: () => void
    const endpointGate = new Promise<void>((resolve) => {
      releaseEndpoint = resolve
    })
    const calls: Array<{ url: string; ws: string | null; auth: string | null }> = []
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, ws: headers.get('x-biu-workspace-id'), auth: headers.get('authorization') })
      if (url.startsWith('/api/account/cloud/endpoint')) {
        await endpointGate
        return new Response(
          JSON.stringify({
            mode: 'cloud',
            origin: 'https://cloud-b.biu.example',
            workspaceId: 'ws_b',
            token: 'tok_b',
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof globalThis.fetch

    try {
      const syncing = syncWorkspaceEndpoint('ws_b')
      const scopedReq = apiFetch('/api/db/list?path=/pages', { scoped: true })
      const callerAc = new AbortController()
      const callerAbortedReq = apiFetch('/api/db/list?path=/pages', { scoped: true, signal: callerAc.signal })
      callerAc.abort()
      await assert.rejects(
        () => callerAbortedReq,
        (err: unknown) => err instanceof Error && err.name === 'AbortError',
      )

      releaseEndpoint()
      const [ep, res] = await Promise.all([syncing, scopedReq])
      assert.equal(ep.workspaceId, 'ws_b')
      assert.equal(res.status, 200)
      const dbCall = calls.find((c) => c.url.includes('/api/db/list'))
      assert.deepEqual(dbCall, {
        url: 'https://cloud-b.biu.example/api/db/list?path=/pages',
        ws: 'ws_b',
        auth: 'Bearer tok_b',
      })
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('pairs minted wsTicket with the snapshotted endpoint even if activeEndpoint switches mid-flight', async () => {
    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'https://cloud-a.biu.example',
      workspaceId: 'ws_a',
      token: 'tok_a',
    })
    let releaseTicket!: () => void
    const ticketGate = new Promise<void>((resolve) => {
      releaseTicket = resolve
    })
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input) === 'https://cloud-a.biu.example/api/ws-ticket') {
        await ticketGate
        return new Response(JSON.stringify({ ticket: 'wst_for_a' }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 404 })
    }) as typeof globalThis.fetch

    try {
      const urlPromise = resolveWorkspaceWsUrl('/ws')
      // Switch global activeEndpoint to workspace B while ticket for workspace A is in flight
      setWorkspaceEndpoint({
        mode: 'cloud',
        origin: 'https://cloud-b.biu.example',
        workspaceId: 'ws_b',
        token: 'tok_b',
      })
      releaseTicket()
      const wsUrl = await urlPromise
      assert.equal(wsUrl, 'wss://cloud-a.biu.example/ws?workspaceId=ws_a&wsTicket=wst_for_a')
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('adopts updated src/href on reused DOM elements instead of reverting to stale data-biu-asset-src', () => {
    const makeEl = (tagName: string, attrs: Record<string, string>) => {
      const map = new Map(Object.entries(attrs))
      return {
        tagName,
        getAttribute: (k: string) => map.get(k) ?? null,
        setAttribute: (k: string, v: string) => map.set(k, v),
        hasAttribute: (k: string) => map.has(k),
        removeAttribute: (k: string) => map.delete(k),
      } as unknown as Element
    }

    const exp = Date.now() + 60_000
    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'https://cloud.biu.example',
      workspaceId: 'ws_1',
      token: 'tok',
      assetTicket: { uid: 'acc_1', ws: 'ws_1', exp, sig: 'sig1' },
    })

    const img = makeEl('IMG', { src: '/api/db/file/1.png' })
    rewriteElementAssetUrls(img)
    assert.equal(
      img.getAttribute('src'),
      `https://cloud.biu.example/api/db/file/1.png?uid=acc_1&ws=ws_1&exp=${exp}&sig=sig1`,
    )
    assert.equal(img.getAttribute('data-biu-asset-src'), '/api/db/file/1.png')

    // React reuses the same <img> element and sets src to a new asset path
    img.setAttribute('src', '/api/db/file/2.png')
    rewriteElementAssetUrls(img)
    assert.equal(
      img.getAttribute('src'),
      `https://cloud.biu.example/api/db/file/2.png?uid=acc_1&ws=ws_1&exp=${exp}&sig=sig1`,
    )
    assert.equal(img.getAttribute('data-biu-asset-src'), '/api/db/file/2.png')

    // React later sets src to a non-signed external URL: must NOT revert back to /api/db/file/2.png
    img.setAttribute('src', 'https://cdn.other.example/avatar.png')
    rewriteElementAssetUrls(img)
    assert.equal(img.getAttribute('src'), 'https://cdn.other.example/avatar.png')
    assert.equal(img.getAttribute('data-biu-asset-src'), null)
  })

  it('mints same-origin wsTicket when local/online mode has a persisted account Bearer token (Safari HTTP localhost)', async () => {
    resetWorkspaceEndpoint()
    const prevFetch = globalThis.fetch
    const prevWindow = (globalThis as { window?: unknown }).window
    const memLocal = new Map<string, string>([
      ['biu.account.token', 'tok_safari_online'],
      ['biu.workspaceId', 'ws_cloud_shared'],
    ])
    const storageStub = (m: Map<string, string>) => ({
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => {
        m.set(k, v)
      },
      removeItem: (k: string) => {
        m.delete(k)
      },
    })
    ;(globalThis as { window?: unknown }).window = {
      location: { protocol: 'http:', host: 'localhost:3141', origin: 'http://localhost:3141' },
      localStorage: storageStub(memLocal),
      sessionStorage: storageStub(new Map()),
    }
    const calls: Array<{ url: string; auth: string | null; ws: string | null }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      calls.push({
        url: String(input),
        auth: headers.get('authorization'),
        ws: headers.get('x-biu-workspace-id'),
      })
      return new Response(JSON.stringify({ ticket: 'wst_same_origin_safari' }), { status: 200 })
    }) as typeof globalThis.fetch

    try {
      const wsUrl = await resolveWorkspaceWsUrl('/ws/yjs', { sameOriginTicket: true })
      assert.equal(
        wsUrl,
        'ws://localhost:3141/ws/yjs?workspaceId=ws_cloud_shared&wsTicket=wst_same_origin_safari',
      )
      assert.deepEqual(calls, [
        {
          url: '/api/ws-ticket',
          auth: 'Bearer tok_safari_online',
          ws: 'ws_cloud_shared',
        },
      ])
    } finally {
      globalThis.fetch = prevFetch
      ;(globalThis as { window?: unknown }).window = prevWindow
    }
  })

  it('scopes local asset URLs with ?workspaceId, lazily mints local asset tickets, and injects local auth/workspace headers on early API calls', async () => {
    resetWorkspaceEndpoint()
    const prevFetch = globalThis.fetch
    const prevWindow = (globalThis as { window?: unknown }).window
    const memLocal = new Map<string, string>([['biu.account.token', 'tok_local_boot']])
    const memSession = new Map<string, string>([['biu.workspaceId', 'ws_local_tab']])
    const storageStub = (m: Map<string, string>) => ({
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => {
        m.set(k, v)
      },
      removeItem: (k: string) => {
        m.delete(k)
      },
    })
    ;(globalThis as { window?: unknown }).window = {
      location: { protocol: 'http:', host: 'localhost:5174', origin: 'http://localhost:5174', search: '' },
      localStorage: storageStub(memLocal),
      sessionStorage: storageStub(memSession),
    }
    const exp = Date.now() + 60_000
    const ticketCalls: Array<{ url: string; auth: string | null; ws: string | null }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      ticketCalls.push({
        url: String(input),
        auth: headers.get('authorization'),
        ws: headers.get('x-biu-workspace-id'),
      })
      return new Response(JSON.stringify({ uid: 'acc_local', ws: 'ws_local_tab', exp, sig: 'sig_local_1' }), {
        status: 200,
      })
    }) as typeof globalThis.fetch

    try {
      // 1. Early cold-boot local API request gets Authorization + X-Biu-Workspace-Id even before shell interceptors load
      const req = resolveApiRequest('/api/agents')
      const reqHeaders = new Headers(req.init.headers)
      assert.equal(req.url, '/api/agents')
      assert.equal(reqHeaders.get('authorization'), 'Bearer tok_local_boot')
      assert.equal(reqHeaders.get('x-biu-workspace-id'), 'ws_local_tab')

      // 2. Local resolveAssetUrl scopes immediately with ?workspaceId and triggers lazy local ticket minting
      const firstUrl = resolveAssetUrl('/api/agents/ag-1/artifacts/image-3.png')
      assert.equal(firstUrl, '/api/agents/ag-1/artifacts/image-3.png?workspaceId=ws_local_tab')

      const ticket = await ensureWorkspaceAssetTicket()
      assert.equal(ticket?.sig, 'sig_local_1')
      assert.deepEqual(ticketCalls, [
        { url: '/api/asset-ticket', auth: 'Bearer tok_local_boot', ws: 'ws_local_tab' },
      ])

      // 3. Once ticket is cached, resolveAssetUrl signs local artifact URLs directly
      assert.equal(
        resolveAssetUrl('/api/agents/ag-1/artifacts/image-3.png'),
        `/api/agents/ag-1/artifacts/image-3.png?uid=acc_local&ws=ws_local_tab&exp=${exp}&sig=sig_local_1`,
      )
    } finally {
      globalThis.fetch = prevFetch
      ;(globalThis as { window?: unknown }).window = prevWindow
    }
  })
})
