import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { getAccountPort, getCloudBridgePort } from '@biu/host-plugin-loader/ports'
import * as account from './index.ts'
import * as desktopCloudLink from './desktop-cloud-link.ts'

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
  try {
    await ctx.plugin(account, { sqlitePath: join(dir, 'biu.sqlite') })
    const accountSvc = getAccountPort(ctx) as account.AccountService | undefined
    assert.ok(accountSvc, 'AccountService should activate immediately without http')
    assert.equal(getCloudBridgePort(ctx), undefined, 'cloudBridge must not be registered in headless cloud mode')

    const ada = accountSvc.store.register('Ada', Date.now(), 'secret1', 'ada-worker@example.com')
    const ws = accountSvc.store.createWorkspace(ada.id, 'Worker Space')
    assert.equal(accountSvc.workspaceLocation(ws.id), 'cloud')
    assert.equal(accountSvc.cloudConnection(ada.id), null)
    assert.equal(accountSvc.linkedCloud(ada.id), null)
    assert.equal(accountSvc.resolveCloudTarget(ws.id, ada.id), null)
  } finally {
    await ctx.fiber.dispose()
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
  try {
    await desktopCtx.plugin(account, { sqlitePath: join(dir, 'desktop.sqlite') })
    await desktopCtx.plugin(desktopCloudLink)

    const accountSvc = desktopCtx.get('account') as account.AccountService
    const bridge = getCloudBridgePort(desktopCtx) as desktopCloudLink.DesktopCloudBridgeService | undefined
    assert.ok(bridge, 'desktop-cloud-link must register cloudBridge service')

    const ada = accountSvc.store.register('Ada', Date.now(), 'secret1', 'ada-desktop@example.com')
    const localWs = accountSvc.store.createWorkspace(ada.id, 'Local Space')
    accountSvc.store.setActive(ada.id, localWs.id)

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

    // Deprecated delegators on AccountService forward cleanly to CloudBridgePort
    assert.equal(accountSvc.cloudConnection(ada.id)?.token, 'tok_remote_1')
    assert.equal(accountSvc.workspaceLocation(localWs.id), 'device')

    bridge.markCloudWorkspace('ws_cloud_1')
    assert.equal(bridge.workspaceLocation('ws_cloud_1'), 'cloud')
    assert.equal(accountSvc.workspaceLocation('ws_cloud_1'), 'cloud')
    assert.deepEqual(bridge.resolveCloudTarget('ws_cloud_1', ada.id), {
      origin: 'https://cloud.biu.example',
      token: 'tok_remote_1',
      workspaceId: 'ws_cloud_1',
    })
    assert.deepEqual(accountSvc.resolveCloudTarget('ws_cloud_1', ada.id), {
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
  }

  // 2. Cloud mode: desktop-cloud-link is a no-op and does NOT register cloudBridge
  process.env.BIU_ONLINE = '1'
  const cloudCtx = new Context()
  try {
    await cloudCtx.plugin(account, { sqlitePath: join(dir, 'cloud.sqlite') })
    await cloudCtx.plugin(desktopCloudLink)
    assert.equal(getCloudBridgePort(cloudCtx), undefined)
  } finally {
    await cloudCtx.fiber.dispose()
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
  try {
    await ctx.plugin(account, { sqlitePath: join(dir, 'proxy.sqlite') })
    await ctx.plugin(desktopCloudLink)

    const accountSvc = ctx.get('account') as account.AccountService
    const bridge = getCloudBridgePort(ctx) as desktopCloudLink.DesktopCloudBridgeService
    const ada = accountSvc.store.register('Ada', Date.now(), 'secret1', 'ada-proxy@example.com')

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
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})
