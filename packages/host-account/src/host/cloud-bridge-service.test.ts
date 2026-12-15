import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { ObservabilityService } from '@biu/host-observability'
import { getAccountPort, getCloudBridgePort } from '@biu/host-runtime/ports'
import { emitWorkspaceDeleted } from '@biu/host-runtime/tenant-state'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import * as account from './index.ts'
import * as desktopCloudLink from './desktop-cloud-link.ts'
import { cacheWorkspaceListAsync } from './route-helpers.ts'
import { CollabStore } from './store.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('host-account activates without http service (cloud-worker profile) and physically excludes cloud-bridge-service', async () => {
  const prevOnline = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  const dir = mkdtempSync(join(tmpdir(), 'biu-account-headless-'))
  dirs.push(dir)

  // Verify static isolation: host-account/src/host/index.ts must not import cloud-bridge-service or desktop-cloud-link
  const indexSrc = readFileSync(resolve(import.meta.dirname, './index.ts'), 'utf8')
  assert.doesNotMatch(indexSrc, /from\s+['"][^'"]*(?:cloud-bridge-service|desktop-cloud-link)/)
  assert.doesNotMatch(indexSrc, /import\(\s*['"][^'"]*(?:cloud-bridge-service|desktop-cloud-link)/)
  assert.deepEqual(account.inject, [])

  const ctx = new Context()
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  try {
    await ctx.plugin(account, { sqlDriver: driver })
    const accountSvc = getAccountPort(ctx) as account.AccountService | undefined
    assert.ok(accountSvc, 'AccountService should activate immediately without http')
    assert.equal(getCloudBridgePort(ctx), undefined, 'cloudBridge must not be registered in headless cloud mode')

    const ada = await accountSvc.store.registerAsync('Ada', Date.now(), 'secret1', 'ada-worker@example.com')
    const ws = await accountSvc.store.createWorkspaceAsync(ada.id, 'Worker Space')
    assert.equal(accountSvc.workspaceLocation(ws.id), 'cloud')
    assert.equal(accountSvc.linkedCloud(ada.id), null)
  } finally {
    await ctx.fiber.dispose()
    await driver.close()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test('desktop-cloud-link registers CloudBridgePort in desktop mode and omits it in cloud mode', async () => {
  const prevOnline = process.env.BIU_ONLINE
  const dir = mkdtempSync(join(tmpdir(), 'biu-cloud-bridge-'))
  dirs.push(dir)

  // 1. Desktop mode: registers cloudBridge service implementing CloudBridgePort
  process.env.BIU_ONLINE = '0'
  const desktopCtx = new Context()
  const desktopDriver = new SqliteAsyncDriver({ path: join(dir, 'desktop.sqlite') })
  try {
    await desktopCtx.plugin(account, { sqlDriver: desktopDriver })
    await desktopCtx.plugin(desktopCloudLink)

    const accountSvc = desktopCtx.get('account') as account.AccountService
    const bridge = getCloudBridgePort(desktopCtx) as desktopCloudLink.DesktopCloudBridgeService | undefined
    assert.ok(bridge, 'desktop-cloud-link must register cloudBridge service')

    const ada = await accountSvc.store.registerAsync('Ada', Date.now(), 'secret1', 'ada-desktop@example.com')
    const localWs = await accountSvc.store.createWorkspaceAsync(ada.id, 'Local Space')
    await accountSvc.store.setActiveAsync(ada.id, localWs.id)

    assert.equal(bridge.setConfiguredCloudOrigin('https://cloud.biu.example/'), 'https://cloud.biu.example')
    assert.equal(bridge.configuredCloudOrigin(), 'https://cloud.biu.example')

    const saved = bridge.saveCloudConnection({
      localAccountId: ada.id,
      origin: 'https://cloud.biu.example',
      remoteAccountId: 'remote_ada',
      remoteName: 'Remote Ada',
      remoteEmail: 'ada-desktop@example.com',
      token: 'tok_remote_1',
    })
    assert.equal(saved.remoteAccountId, 'remote_ada')
    assert.equal(bridge.cloudConnection(ada.id)?.token, 'tok_remote_1')
    assert.equal(bridge.linkedCloud(ada.id)?.origin, 'https://cloud.biu.example')
    assert.equal(bridge.listCloudConnections(ada.id).length, 1)

    // Remaining workspaceLocation delegator on AccountService forwards cleanly to CloudBridgePort
    assert.equal(accountSvc.workspaceLocation(localWs.id), 'device')

    bridge.markCloudWorkspace('ws_cloud_1')
    assert.equal(bridge.workspaceLocation('ws_cloud_1'), 'cloud')
    assert.equal(accountSvc.workspaceLocation('ws_cloud_1'), 'cloud')
    assert.deepEqual(bridge.resolveCloudTarget('ws_cloud_1', ada.id), {
      origin: 'https://cloud.biu.example',
      token: 'tok_remote_1',
      workspaceId: 'ws_cloud_1',
    })

    // Disconnect falls back cleanly and clears active connection
    bridge.removeCloudConnection(ada.id)
    assert.equal(bridge.cloudConnection(ada.id), null)
    assert.equal(bridge.resolveCloudTarget('ws_cloud_1', ada.id), null)
  } finally {
    await desktopCtx.fiber.dispose()
    await desktopDriver.close()
  }

  // 2. Cloud mode: desktop-cloud-link is a no-op and does NOT register cloudBridge
  process.env.BIU_ONLINE = '1'
  const cloudCtx = new Context()
  const cloudDriver = new SqliteAsyncDriver({ path: join(dir, 'cloud.sqlite') })
  try {
    await cloudCtx.plugin(account, { sqlDriver: cloudDriver })
    await cloudCtx.plugin(desktopCloudLink)
    assert.equal(getCloudBridgePort(cloudCtx), undefined)
  } finally {
    await cloudCtx.fiber.dispose()
    await cloudDriver.close()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test('workspace-routes.ts contains zero raw fetch() calls and account-service.ts has no workspace_place SQL duplication', () => {
  const workspaceRoutesSrc = readFileSync(resolve(import.meta.dirname, './workspace-routes.ts'), 'utf8')
  assert.doesNotMatch(workspaceRoutesSrc, /\bfetch\s*\(/, 'workspace-routes.ts must delegate cloud HTTP calls to CloudBridgePort')

  const accountServiceSrc = readFileSync(resolve(import.meta.dirname, './account-service.ts'), 'utf8')
  assert.doesNotMatch(accountServiceSrc, /\bworkspace_place\b/, 'account-service.ts must delegate workspace_place to CloudBridgePort')
})

test('DesktopCloudBridgeService.proxyWorkspaceJson forwards auth/body and maps missing connection & network failures', async () => {
  const prevOnline = process.env.BIU_ONLINE
  const prevFetch = globalThis.fetch
  process.env.BIU_ONLINE = '0'
  const dir = mkdtempSync(join(tmpdir(), 'biu-cloud-proxy-'))
  dirs.push(dir)

  const ctx = new Context()
  const driver = new SqliteAsyncDriver({ path: join(dir, 'proxy.sqlite') })
  try {
    await ctx.plugin(account, { sqlDriver: driver })
    await ctx.plugin(desktopCloudLink)

    const accountSvc = ctx.get('account') as account.AccountService
    const bridge = getCloudBridgePort(ctx) as desktopCloudLink.DesktopCloudBridgeService
    const ada = await accountSvc.store.registerAsync('Ada', Date.now(), 'secret1', 'ada-proxy@example.com')

    // 1. Unlinked account -> 401 CollabError
    await assert.rejects(
      () => bridge.proxyWorkspaceJson(ada.id, '/api/account/workspaces'),
      (err: unknown) => (err as { status?: number; message?: string })?.status === 401,
    )

    bridge.saveCloudConnection({
      localAccountId: ada.id,
      origin: 'https://cloud.biu.example/',
      remoteAccountId: 'remote_ada',
      remoteName: 'Remote Ada',
      remoteEmail: 'ada-proxy@example.com',
      token: 'tok_proxy_1',
    })

    // 2. GET and POST forwarding with headers & JSON body
    const calls: Array<{ url: string; init?: RequestInit }> = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'ws_remote_1', name: 'Cloud Team' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (String(input).endsWith('/error')) {
        return new Response(JSON.stringify({ error: 'forbidden' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ workspaces: [{ id: 'ws_remote_1' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const listed = await bridge.proxyWorkspaceJson(ada.id, '/api/account/workspaces')
    assert.equal(listed.status, 200)
    assert.equal(listed.ok, true)
    assert.deepEqual(listed.payload, { workspaces: [{ id: 'ws_remote_1' }] })
    assert.equal(calls[0]?.url, 'https://cloud.biu.example/api/account/workspaces')
    assert.equal(calls[0]?.init?.method, 'GET')
    assert.equal((calls[0]?.init?.headers as Record<string, string>)?.authorization, 'Bearer tok_proxy_1')
    assert.equal((calls[0]?.init?.headers as Record<string, string>)?.['content-type'], undefined)
    assert.equal(calls[0]?.init?.body, undefined)

    const created = await bridge.proxyWorkspaceJson(ada.id, '/api/account/workspaces', {
      method: 'POST',
      body: { name: 'Cloud Team', location: 'cloud' },
    })
    assert.equal(created.status, 201)
    assert.equal(created.ok, true)
    assert.deepEqual(created.payload, { id: 'ws_remote_1', name: 'Cloud Team' })
    assert.equal(calls[1]?.init?.method, 'POST')
    assert.equal((calls[1]?.init?.headers as Record<string, string>)?.['content-type'], 'application/json')
    assert.equal(calls[1]?.init?.body, JSON.stringify({ name: 'Cloud Team', location: 'cloud' }))

    // 3. Non-2xx response returns { status, ok: false, payload }
    const denied = await bridge.proxyWorkspaceJson(ada.id, '/api/account/workspaces/error')
    assert.equal(denied.status, 403)
    assert.equal(denied.ok, false)
    assert.deepEqual(denied.payload, { error: 'forbidden' })

    // 4. Network error -> 503 CollabError
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch

    await assert.rejects(
      () => bridge.proxyWorkspaceJson(ada.id, '/api/account/workspaces'),
      (err: unknown) =>
        (err as { status?: number; message?: string })?.status === 503 &&
        (err as { message?: string })?.message === '云端暂时连不上',
    )
  } finally {
    globalThis.fetch = prevFetch
    await ctx.fiber.dispose()
    await driver.close()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

function createCountedSqlite(sqlitePath: string) {
  const rawDb = openAndMigrateBiu(sqlitePath)
  let sqlCalls = 0
  let sqlWrites = 0
  const execLog: string[] = []
  const db = new Proxy(rawDb, {
    get(target, prop, receiver) {
      if (prop === 'exec') {
        return (sql: string) => {
          execLog.push(sql)
          return target.exec(sql)
        }
      }
      if (prop === 'prepare') {
        return (sql: string) => {
          const stmt = target.prepare(sql)
          return new Proxy(stmt, {
            get(sTarget, sProp, sReceiver) {
              if (sProp === 'get' || sProp === 'all' || sProp === 'run') {
                return (...args: unknown[]) => {
                  sqlCalls += 1
                  if (sProp === 'run') sqlWrites += 1
                  return (sTarget[sProp] as (...a: unknown[]) => unknown)(...args)
                }
              }
              const val = Reflect.get(sTarget, sProp, sReceiver)
              return typeof val === 'function' ? val.bind(sTarget) : val
            },
          })
        }
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  return {
    db,
    reset() {
      sqlCalls = 0
      sqlWrites = 0
      execLog.length = 0
    },
    getCalls: () => sqlCalls,
    getWrites: () => sqlWrites,
    getExecLog: () => execLog,
  }
}

test('DesktopCloudBridgeService caches workspace_place, configuredCloudOrigin, and cloudConnection and registers cache stats', async () => {
  const prevOnline = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '0'
  const dir = mkdtempSync(join(tmpdir(), 'biu-cloud-bridge-cache-'))
  dirs.push(dir)

  const registeredCaches = new Map<
    string,
    () => { size: number; maxSize: number; hits?: number; misses?: number }
  >()
  const ctx = new Context()
  ctx.provide('observability')
  ctx.set('observability', {
    registerCacheStat(
      name: string,
      fn: () => { size: number; maxSize: number; hits?: number; misses?: number },
    ) {
      registeredCaches.set(name, fn)
      return () => registeredCaches.delete(name)
    },
  } as never)

  const countedPath = join(dir, 'counted-bridge.sqlite')
  const counted = createCountedSqlite(countedPath)
  const cacheDriver = new SqliteAsyncDriver({ path: join(dir, 'cache.sqlite') })
  const countedDriver = new SqliteAsyncDriver({ db: counted.db, path: countedPath, ownsDb: false, migrate: false })
  try {
    await ctx.plugin(account, { sqlDriver: cacheDriver })
    await ctx.plugin(desktopCloudLink)

    // All account & cloudBridge caches are registered with observability and expose hits/misses
    for (const cacheName of [
      'account.tokenAuthCache',
      'account.memberRoleCache',
      'account.memberDisplayCache',
      'account.accountBasicCache',
      'account.stateValueCache',
      'account.activeWorkspaceCache',
      'account.cloudWorkspacesCache',
      'account.pluginTakedownCache',
      'account.workspaceOwnerCache',
      'account.recordPolicyCache',
      'cloudBridge.workspacePlaceCache',
      'cloudBridge.cloudConnectionCache',
    ]) {
      const getter = registeredCaches.get(cacheName)
      assert.ok(getter, `expected cache stat ${cacheName} to be registered`)
      const snap = getter()
      assert.equal(typeof snap.size, 'number', `${cacheName}.size must be a number`)
      assert.equal(typeof snap.maxSize, 'number', `${cacheName}.maxSize must be a number`)
      assert.equal(typeof snap.hits, 'number', `${cacheName}.hits must be a number`)
      assert.equal(typeof snap.misses, 'number', `${cacheName}.misses must be a number`)
    }

    // Verify account.cloudWorkspacesCache tracks hits & misses
    const accountSvc = ctx.get('account') as account.AccountService
    assert.equal(accountSvc.getCloudWorkspacesCache('acc_1', 'https://cloud.biu.example', 'rem_1'), undefined)
    accountSvc.setCloudWorkspacesCache('acc_1', 'https://cloud.biu.example', 'rem_1', {
      workspaces: [],
      fetchedAt: Date.now(),
      unavailable: false,
    })
    assert.ok(accountSvc.getCloudWorkspacesCache('acc_1', 'https://cloud.biu.example', 'rem_1'))
    const cwStats = accountSvc.getCloudWorkspacesCacheStats()
    assert.equal(cwStats.size, 1)
    assert.equal(cwStats.misses, 1)
    assert.equal(cwStats.hits, 1)

    // Use a counted SQLite handle to verify zero-SQL cache hits on DesktopCloudBridgeService
    const countedStore = new CollabStore(countedDriver)
    const bridgeCtx = new Context()
    const bridge = new desktopCloudLink.DesktopCloudBridgeService(bridgeCtx, {
      store: countedStore,
    })
    try {
      await bridge.ready()
      const ada = await countedStore.registerAsync('Ada', Date.now(), 'secret1', 'ada-cache@example.com')

      bridge.setConfiguredCloudOrigin('https://cloud.biu.example/')
      bridge.saveCloudConnection({
        localAccountId: ada.id,
        origin: 'https://cloud.biu.example',
        remoteAccountId: 'remote_ada',
        remoteName: 'Remote Ada',
        remoteEmail: 'ada-cache@example.com',
        token: 'tok_cache_1',
      })
      bridge.markCloudWorkspace('ws_cloud_cached')
      await bridge.flushWritesAsync()
      assert.equal(bridge.workspaceLocation('ws_cloud_cached'), 'cloud')
      assert.equal(bridge.workspaceLocation('ws_local_cached'), 'device')

      // Repeat reads & no-op writes hit ZERO SQL queries
      counted.reset()
      for (let i = 0; i < 10; i += 1) {
        assert.equal(bridge.configuredCloudOrigin(), 'https://cloud.biu.example')
        assert.equal(bridge.workspaceLocation('ws_cloud_cached'), 'cloud')
        assert.equal(bridge.workspaceLocation('ws_local_cached'), 'device')
        assert.equal(bridge.cloudConnection(ada.id)?.remoteName, 'Remote Ada')
      }
      bridge.markCloudWorkspace('ws_cloud_cached')
      bridge.updateCloudIdentity(ada.id, 'https://cloud.biu.example', 'remote_ada', {
        name: 'Remote Ada',
        email: 'ada-cache@example.com',
      })
      assert.equal(counted.getCalls(), 0)
      assert.equal(counted.getWrites(), 0)

      // Verify cloudBridge cache hits/misses counters incremented accurately
      const placeStats = bridge.getWorkspacePlaceCacheStats()
      assert.ok(placeStats.hits >= 20, `expected workspacePlaceCache hits >= 20, got ${placeStats.hits}`)
      assert.ok(placeStats.misses >= 1, `expected workspacePlaceCache misses >= 1, got ${placeStats.misses}`)
      const connStats = bridge.getCloudConnectionCacheStats()
      assert.ok(connStats.hits >= 10, `expected cloudConnectionCache hits >= 10, got ${connStats.hits}`)
      assert.equal(bridge.cloudConnection('acc_unlinked'), null)
      assert.ok(bridge.getCloudConnectionCacheStats().misses >= 1)

      // Mutations invalidate/update cache immediately
      bridge.clearWorkspacePlace('ws_cloud_cached')
      assert.equal(bridge.workspaceLocation('ws_cloud_cached'), 'device')

      bridge.markCloudWorkspace('ws_cloud_del')
      assert.equal(bridge.workspaceLocation('ws_cloud_del'), 'cloud')
      emitWorkspaceDeleted(bridgeCtx, 'ws_cloud_del')
      assert.equal(bridge.getWorkspacePlaceCacheStats().size > 0, true)

      bridge.setConfiguredCloudOrigin('')
      assert.equal(bridge.configuredCloudOrigin(), '')
    } finally {
      await bridge.flushWritesAsync()
      await bridgeCtx.fiber.dispose()
    }
  } finally {
    await countedDriver.close()
    counted.db.close()
    await ctx.fiber.dispose()
    await cacheDriver.close()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test('cacheWorkspaceListAsync batches writes in a single transaction and skips unchanged syncs with zero writes', async () => {
  const prevOnline = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '0'
  const dir = mkdtempSync(join(tmpdir(), 'biu-cache-ws-list-'))
  dirs.push(dir)

  const wsListPath = join(dir, 'wslist.sqlite')
  const counted = createCountedSqlite(wsListPath)
  const driver = new SqliteAsyncDriver({ db: counted.db, path: wsListPath, ownsDb: false, migrate: false })
  const ctx = new Context()
  try {
    const store = new CollabStore(driver)
    const fakeAccount = { store } as unknown as account.AccountService
    const bridge = new desktopCloudLink.DesktopCloudBridgeService(ctx, fakeAccount)
    await bridge.ready()
    const ada = await store.registerAsync('Ada', Date.now(), 'secret1', 'ada-wslist@example.com')

    const payload = {
      workspaces: Array.from({ length: 6 }, (_, i) => ({
        id: `ws_cloud_${i + 1}`,
        name: `Cloud Space ${i + 1}`,
        ownerId: 'remote_ada',
        role: 'owner',
        createdAt: 1000 + i,
      })),
    }

    // First sync: all 6 workspaces written inside ONE BEGIN IMMEDIATE ... COMMIT transaction
    counted.reset()
    const synced1 = await cacheWorkspaceListAsync(fakeAccount, ada.id, payload, bridge)
    assert.equal(synced1, 6)
    assert.equal(counted.getExecLog().filter((s) => s === 'BEGIN IMMEDIATE').length, 1)
    assert.equal(counted.getExecLog().filter((s) => s === 'COMMIT').length, 1)
    assert.ok(counted.getWrites() > 0)

    // Second identical sync: ZERO writes and ZERO transactions
    counted.reset()
    const synced2 = await cacheWorkspaceListAsync(fakeAccount, ada.id, payload, bridge)
    assert.equal(synced2, 0)
    assert.equal(counted.getWrites(), 0)
    assert.equal(counted.getExecLog().length, 0)

    // Mutate 1 workspace name: only 1 item dirty inside 1 transaction
    counted.reset()
    const modifiedPayload = {
      workspaces: payload.workspaces.map((ws, idx) => (idx === 0 ? { ...ws, name: 'Cloud Space 1 Updated' } : ws)),
    }
    const synced3 = await cacheWorkspaceListAsync(fakeAccount, ada.id, modifiedPayload, bridge)
    assert.equal(synced3, 1)
    assert.equal(counted.getExecLog().filter((s) => s === 'BEGIN IMMEDIATE').length, 1)
    assert.equal(counted.getExecLog().filter((s) => s === 'COMMIT').length, 1)
    assert.equal(counted.getWrites(), 1)
  } finally {
    await ctx.fiber.dispose()
    await driver.close()
    counted.db.close()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test('GET /api/account/cloud uses SWR with singleflight + cooldown and supports ?refresh=1', async () => {
  const prevOnline = process.env.BIU_ONLINE
  const prevFetch = globalThis.fetch
  process.env.BIU_ONLINE = '0'
  const dir = mkdtempSync(join(tmpdir(), 'biu-cloud-swr-'))
  dirs.push(dir)

  const routes = new Map<string, (route: Record<string, unknown>) => Promise<void>>()
  const ctx = new Context()
  ctx.provide('http')
  ctx.set('http', {
    route(method: string, path: string, handler: (route: Record<string, unknown>) => Promise<void>) {
      routes.set(`${method} ${path}`, handler)
    },
    broadcast() {},
    disconnectRevokedSessions() {},
  } as never)

  const driver = new SqliteAsyncDriver({ path: join(dir, 'cloud-swr.sqlite') })
  try {
    await ctx.plugin(account, { sqlDriver: driver })
    await ctx.plugin(desktopCloudLink)

    const accountSvc = ctx.get('account') as account.AccountService
    const bridge = getCloudBridgePort(ctx) as desktopCloudLink.DesktopCloudBridgeService
    const ada = await accountSvc.store.registerAsync('Ada', Date.now(), 'secret1', 'ada-cloud-swr@example.com')
    const session = await accountSvc.store.openSessionAsync(ada.id, 'desktop')
    bridge.saveCloudConnection({
      localAccountId: ada.id,
      origin: 'https://cloud.biu.example',
      remoteAccountId: 'remote_ada',
      remoteName: 'Cached Ada',
      remoteEmail: 'ada-cloud-swr@example.com',
      token: 'tok_remote_swr',
    })

    let remoteMeCalls = 0
    let remoteName = 'Fresh Ada v1'
    const fetchGate: { release?: () => void } = {}
    globalThis.fetch = (async (input: string | URL | Request) => {
      assert.equal(String(input), 'https://cloud.biu.example/api/account/me')
      remoteMeCalls += 1
      const currentName = remoteName
      if (remoteMeCalls === 1) {
        await new Promise<void>((resolve) => {
          fetchGate.release = resolve
        })
      }
      return new Response(JSON.stringify({ name: currentName, email: 'ada-cloud-swr@example.com' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const getCloud = routes.get('GET /api/account/cloud')
    assert.ok(getCloud)

    const invoke = async (queryStr = '') => {
      let status = 0
      let body: Record<string, unknown> = {}
      const t0 = performance.now()
      await getCloud({
        req: { headers: { authorization: `Bearer ${session.token}` }, method: 'GET' },
        res: { setHeader() {} },
        query: new URLSearchParams(queryStr),
        params: {},
        async json() {
          return {}
        },
        send(code: number, payload: Record<string, unknown>) {
          status = code
          body = payload
        },
      })
      return { status, body, elapsedMs: performance.now() - t0 }
    }

    // 1. First request returns cached local identity immediately without waiting for slow remote fetch
    const r1 = await invoke()
    assert.equal(r1.status, 200)
    assert.equal((r1.body.account as { name?: string })?.name, 'Cached Ada')
    assert.ok(r1.elapsedMs < 100, `expected immediate SWR response, got ${r1.elapsedMs.toFixed(1)}ms`)
    assert.equal(remoteMeCalls, 1)

    // 2. Concurrent second request coalesces via singleflight (no duplicate upstream fetch)
    const r2 = await invoke()
    assert.equal(r2.status, 200)
    assert.equal(remoteMeCalls, 1)

    // Let background refresh finish
    fetchGate.release?.()
    await new Promise((resolve) => setTimeout(resolve, 20))

    // 3. Third request sees refreshed name AND stays within 60s cooldown (still 1 remote fetch!)
    const r3 = await invoke()
    assert.equal(r3.status, 200)
    assert.equal((r3.body.account as { name?: string })?.name, 'Fresh Ada v1')
    assert.equal(remoteMeCalls, 1)

    // 4. Explicit ?refresh=1 bypasses cooldown and synchronously awaits fresh remote data
    remoteName = 'Fresh Ada v2'
    const r4 = await invoke('refresh=1')
    assert.equal(r4.status, 200)
    assert.equal((r4.body.account as { name?: string })?.name, 'Fresh Ada v2')
    assert.equal(remoteMeCalls, 2)
  } finally {
    globalThis.fetch = prevFetch
    await ctx.fiber.dispose()
    await driver.close()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test('GET /api/account/workspaces uses remote-first when uncached, SWR when cached, ?refresh=1 bypass, and invalidates on mutations', async () => {
  const prevOnline = process.env.BIU_ONLINE
  const prevFetch = globalThis.fetch
  process.env.BIU_ONLINE = '0'
  const dir = mkdtempSync(join(tmpdir(), 'biu-workspaces-swr-'))
  dirs.push(dir)

  const routes = new Map<string, (route: Record<string, unknown>) => Promise<void>>()
  const broadcasts: Array<{ type: string; payload: unknown }> = []
  const ctx = new Context()
  ctx.provide('http')
  ctx.set('http', {
    route(method: string, path: string, handler: (route: Record<string, unknown>) => Promise<void>) {
      routes.set(`${method} ${path}`, handler)
    },
    broadcast(type: string, payload: unknown) {
      broadcasts.push({ type, payload })
    },
    disconnectRevokedSessions() {},
  } as never)

  const driver = new SqliteAsyncDriver({ path: join(dir, 'ws-swr.sqlite') })
  try {
    await ctx.plugin(account, { sqlDriver: driver })
    await ctx.plugin(desktopCloudLink)

    const accountSvc = ctx.get('account') as account.AccountService
    const bridge = getCloudBridgePort(ctx) as desktopCloudLink.DesktopCloudBridgeService
    const ada = await accountSvc.store.registerAsync('Ada', Date.now(), 'secret1', 'ada-ws-swr@example.com')
    const localWs = await accountSvc.store.createWorkspaceAsync(ada.id, 'Device Space')
    await accountSvc.store.setActiveAsync(ada.id, localWs.id)
    const session = await accountSvc.store.openSessionAsync(ada.id, 'desktop')
    bridge.saveCloudConnection({
      localAccountId: ada.id,
      origin: 'https://cloud.biu.example',
      remoteAccountId: 'remote_ada',
      remoteName: 'Remote Ada',
      remoteEmail: 'ada-ws-swr@example.com',
      token: 'tok_ws_swr',
    })

    let remoteListCalls = 0
    let remoteWorkspaces = [{ id: 'ws_cloud_1', name: 'Cloud v1', ownerId: 'remote_ada', role: 'owner', createdAt: 100 }]
    let holdNextFetch = false
    const heldGate: { release?: () => void } = {}

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url === 'https://cloud.biu.example/api/account/workspaces' && (!init?.method || init.method === 'GET')) {
        remoteListCalls += 1
        if (holdNextFetch) {
          holdNextFetch = false
          await new Promise<void>((resolve) => {
            heldGate.release = resolve
          })
        }
        return new Response(JSON.stringify({ workspaces: remoteWorkspaces }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === 'https://cloud.biu.example/api/account/workspaces' && init?.method === 'POST') {
        const created = { id: 'ws_cloud_2', name: 'Cloud New', ownerId: 'remote_ada', role: 'owner', createdAt: 200 }
        remoteWorkspaces = [...remoteWorkspaces, created]
        return new Response(JSON.stringify(created), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), { status: 404 })
    }) as typeof fetch

    const getWorkspaces = routes.get('GET /api/account/workspaces')
    const postWorkspaces = routes.get('POST /api/account/workspaces')
    assert.ok(getWorkspaces)
    assert.ok(postWorkspaces)

    const callGet = async (queryStr = '') => {
      let status = 0
      let body: Record<string, unknown> = {}
      const t0 = performance.now()
      await getWorkspaces({
        req: { headers: { authorization: `Bearer ${session.token}` }, method: 'GET' },
        res: { setHeader() {} },
        query: new URLSearchParams(queryStr),
        params: {},
        async json() {
          return {}
        },
        send(code: number, payload: Record<string, unknown>) {
          status = code
          body = payload
        },
      })
      return { status, body, elapsedMs: performance.now() - t0 }
    }

    // 1. No local cloud workspaces cached yet -> remote-first synchronous fetch
    const r1 = await callGet()
    assert.equal(r1.status, 200)
    assert.equal(remoteListCalls, 1)
    assert.deepEqual(
      (r1.body.workspaces as Array<{ id: string; name: string }>).map((w) => [w.id, w.name]),
      [
        [localWs.id, 'Device Space'],
        ['ws_cloud_1', 'Cloud v1'],
      ],
    )

    // 2. Within 30s TTL -> instant memory cache hit, ZERO remote calls
    const r2 = await callGet()
    assert.equal(r2.status, 200)
    assert.equal(remoteListCalls, 1)

    // 3. Cold memory cache (e.g. after app boot/invalidation) with local SQLite cached cloud workspaces ->
    //    SWR returns local cached cloud immediately without stalling on slow remote, refreshes in background, and broadcasts change
    accountSvc.invalidateCloudWorkspacesCache(ada.id)
    remoteWorkspaces = [{ id: 'ws_cloud_1', name: 'Cloud v2', ownerId: 'remote_ada', role: 'owner', createdAt: 100 }]
    holdNextFetch = true
    broadcasts.length = 0
    const r3 = await callGet()
    assert.equal(r3.status, 200)
    assert.ok(r3.elapsedMs < 100, `expected fast SWR response from SQLite cache, got ${r3.elapsedMs.toFixed(1)}ms`)
    assert.equal(remoteListCalls, 2)
    assert.equal((r3.body.workspaces as Array<{ id: string; name: string }>).find((w) => w.id === 'ws_cloud_1')?.name, 'Cloud v1')

    // Finish background refresh -> cache & SQLite updated + broadcast emitted
    heldGate.release?.()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.ok(broadcasts.some((b) => b.type === 'database'))
    const r4 = await callGet()
    assert.equal(remoteListCalls, 2)
    assert.equal((r4.body.workspaces as Array<{ id: string; name: string }>).find((w) => w.id === 'ws_cloud_1')?.name, 'Cloud v2')

    // 4. Explicit ?refresh=1 bypasses TTL and synchronously fetches fresh cloud data
    remoteWorkspaces = [{ id: 'ws_cloud_1', name: 'Cloud v3', ownerId: 'remote_ada', role: 'owner', createdAt: 100 }]
    const r5 = await callGet('refresh=1')
    assert.equal(remoteListCalls, 3)
    assert.equal((r5.body.workspaces as Array<{ id: string; name: string }>).find((w) => w.id === 'ws_cloud_1')?.name, 'Cloud v3')

    // 5. Creating a cloud workspace invalidates the SWR cache
    let postStatus = 0
    await postWorkspaces({
      req: { headers: { authorization: `Bearer ${session.token}` }, method: 'POST' },
      res: { setHeader() {} },
      query: new URLSearchParams(),
      params: {},
      async json() {
        return { name: 'Cloud New', location: 'cloud' }
      },
      send(code: number) {
        postStatus = code
      },
    })
    assert.equal(postStatus, 201)
    assert.equal(accountSvc.getCloudWorkspacesCache(ada.id, 'https://cloud.biu.example', 'remote_ada'), undefined)
  } finally {
    globalThis.fetch = prevFetch
    await ctx.fiber.dispose()
    await driver.close()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test('background SWR refreshes in desktop-cloud-link and workspace-routes attribute SQL to task:account.cloud-swr and task:account.workspaces-swr', async () => {
  const prevOnline = process.env.BIU_ONLINE
  const prevFetch = globalThis.fetch
  process.env.BIU_ONLINE = '0'
  const dir = mkdtempSync(join(tmpdir(), 'biu-account-swr-obs-'))
  dirs.push(dir)

  const routes = new Map<string, (route: Record<string, unknown>) => Promise<void>>()
  const ctx = new Context()
  const obs = new ObservabilityService(ctx)
  ctx.provide('http')
  ctx.set('http', {
    route(method: string, path: string, handler: (route: Record<string, unknown>) => Promise<void>) {
      routes.set(`${method} ${path}`, handler)
    },
    broadcast() {},
    disconnectRevokedSessions() {},
  } as never)

  const driver = new SqliteAsyncDriver({ path: join(dir, 'swr-obs.sqlite') })
  try {
    await ctx.plugin(account, { sqlDriver: driver })
    await ctx.plugin(desktopCloudLink)

    const accountSvc = ctx.get('account') as account.AccountService
    const bridge = getCloudBridgePort(ctx) as desktopCloudLink.DesktopCloudBridgeService
    const ada = await accountSvc.store.registerAsync('Ada', Date.now(), 'secret1', 'ada-swr-obs@example.com')
    const localWs = await accountSvc.store.createWorkspaceAsync(ada.id, 'Device Space')
    await accountSvc.store.setActiveAsync(ada.id, localWs.id)
    const session = await accountSvc.store.openSessionAsync(ada.id, 'desktop')
    bridge.saveCloudConnection({
      localAccountId: ada.id,
      origin: 'https://cloud.biu.example',
      remoteAccountId: 'remote_ada',
      remoteName: 'Cached Ada',
      remoteEmail: 'ada-swr-obs@example.com',
      token: 'tok_swr_obs',
    })
    // Pre-populate a cached cloud workspace so GET /api/account/workspaces takes the background SWR path
    await accountSvc.store.upsertPulledWorkspaceAsync({
      accountId: ada.id,
      id: 'ws_cloud_obs_1',
      name: 'Cloud Old',
      ownerId: 'remote_ada',
      role: 'owner',
      createdAt: 100,
    })
    bridge.markCloudWorkspace('ws_cloud_obs_1')
    await bridge.flushWritesAsync()

    const gates: { me?: () => void; ws?: () => void } = {}
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url === 'https://cloud.biu.example/api/account/me') {
        await new Promise<void>((resolve) => {
          gates.me = resolve
        })
        return new Response(JSON.stringify({ name: 'Fresh Ada SWR', email: 'ada-swr-obs@example.com' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === 'https://cloud.biu.example/api/account/workspaces') {
        await new Promise<void>((resolve) => {
          gates.ws = resolve
        })
        return new Response(
          JSON.stringify({
            workspaces: [{ id: 'ws_cloud_obs_1', name: 'Cloud Fresh SWR', ownerId: 'remote_ada', role: 'owner', createdAt: 100 }],
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        )
      }
      return new Response(JSON.stringify({}), { status: 404 })
    }) as typeof fetch

    const getCloud = routes.get('GET /api/account/cloud')!
    const getWorkspaces = routes.get('GET /api/account/workspaces')!

    const makeRoute = () => ({
      req: { headers: { authorization: `Bearer ${session.token}` }, method: 'GET' },
      res: { setHeader() {} },
      query: new URLSearchParams(),
      params: {},
      async json() {
        return {}
      },
      send() {},
    })

    // 1. Trigger background /api/account/cloud SWR inside a real HTTP trace that completes before fetch resolves
    await obs.runWithTrace({ method: 'GET', pattern: '/api/account/cloud', traceId: 'tr-cloud-swr' }, async () => {
      await getCloud(makeRoute())
    })
    obs.reset()
    gates.me?.()
    await new Promise((resolve) => setTimeout(resolve, 25))

    const cloudSnap = obs.getDiagnostics('15m')
    const cloudUpdateSql = cloudSnap.sqlite.topHotSql?.find((q) => /UPDATE\s+cloud_connections\b/i.test(q.fingerprint))
    assert.ok(cloudUpdateSql, 'expected cloud_connections update SQL from background SWR')
    assert.equal(cloudUpdateSql.lastRoute, 'task:account.cloud-swr')

    // 2. Trigger background /api/account/workspaces SWR inside a real HTTP trace that completes before fetch resolves
    await obs.runWithTrace({ method: 'GET', pattern: '/api/account/workspaces', traceId: 'tr-ws-swr' }, async () => {
      await getWorkspaces(makeRoute())
    })
    obs.reset()
    gates.ws?.()
    await new Promise((resolve) => setTimeout(resolve, 25))

    const wsSnap = obs.getDiagnostics('15m')
    const wsUpsertSql = wsSnap.sqlite.topHotSql?.find(
      (q) => /\bworkspaces\b/i.test(q.fingerprint) && q.lastRoute === 'task:account.workspaces-swr',
    )
    assert.ok(wsUpsertSql, 'expected workspaces SQL attributed to task:account.workspaces-swr')
    assert.equal(
      wsSnap.sqlite.topHotSql?.some((q) => q.lastRoute === ''),
      false,
      'expected zero unattributed background SQL queries during workspaces SWR',
    )
  } finally {
    globalThis.fetch = prevFetch
    await ctx.fiber.dispose()
    await driver.close()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})
