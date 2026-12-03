import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { Context } from 'cordis'
import * as http from '@biu/host-http'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-plugin-loader/data-dir'
import { HubService, registerSnapshotRoute } from './index.ts'

async function rawGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

test('host-hub does not broadcast internal/dispatch events and snapshotFor only exposes tenant-filtered plugins and collections', () => {
  const broadcasts: Array<{ type: string; payload: unknown }> = []
  const ctx = new Context()
  ctx.provide('http')
  ctx.set('http', {
    broadcast: (type: string, payload: unknown) => {
      broadcasts.push({ type, payload })
    },
  } as never)
  ctx.provide('account')
  ctx.set('account', {
    store: {
      canAccessPlugin: (_acct: string, wsId: string, pluginId: string) => wsId === 'ws-a' && pluginId === 'demo',
      pinnedPluginVersion: () => 'v1hash',
    },
  } as never)

  const hub = new HubService(ctx, [
    {
      id: 'demo',
      name: 'Demo',
      layer: 'capability',
      blurb: 'Demo plugin',
      packageName: 'store:demo',
      web: '/api/plugin-store/files/demo/web.js',
      togglable: true,
      enabled: false,
      plugin: { name: 'demo', apply: () => {} },
    },
  ])

  ;(ctx as unknown as { emit: (...args: unknown[]) => void }).emit('internal/dispatch', 'emit', 'session/event', [
    { sessionId: 'sess-secret', text: 'TOP_SECRET' },
  ])
  assert.equal(broadcasts.some((b) => b.type === 'event'), false)

  const wsA = hub.snapshotFor('acc-user', 'ws-a')
  assert.deepEqual(Object.keys(wsA).sort(), ['collections', 'plugins', 'seq'])
  const demoA = wsA.plugins.find((p) => p.id === 'demo')
  assert.ok(demoA)
  assert.equal(demoA.web, '/api/plugin-store/files/demo/web.js?v=v1hash&workspaceId=ws-a')

  const wsB = hub.snapshotFor('acc-user', 'ws-b')
  assert.equal(wsB.plugins.some((p) => p.id === 'demo'), false)
})

test('snapshotEtag reflects per-tenant plugin ACL and pinned version changes without stale 304', () => {
  let allowed = false
  let pinned = 'v1hash'
  const ctx = new Context()
  ctx.provide('http')
  ctx.set('http', { broadcast: () => {} } as never)
  ctx.provide('account')
  ctx.set('account', {
    store: {
      canAccessPlugin: (_acct: string, wsId: string, pluginId: string) =>
        wsId === 'ws-a' && pluginId === 'demo' && allowed,
      pinnedPluginVersion: () => pinned,
    },
  } as never)

  const hub = new HubService(ctx, [
    {
      id: 'demo',
      name: 'Demo',
      layer: 'capability',
      blurb: 'Demo plugin',
      packageName: 'store:demo',
      web: '/api/plugin-store/files/demo/web.js',
      togglable: true,
      enabled: false,
      plugin: { name: 'demo', apply: () => {} },
    },
  ])

  const etagBefore = hub.snapshotEtag('acc-1', 'ws-a')
  allowed = true
  const etagAfterGrant = hub.snapshotEtag('acc-1', 'ws-a')
  assert.notEqual(etagBefore, etagAfterGrant, 'granting plugin ACL must invalidate snapshotEtag')

  pinned = 'v2hash'
  const etagAfterPin = hub.snapshotEtag('acc-1', 'ws-a')
  assert.notEqual(etagAfterGrant, etagAfterPin, 'changing pinned plugin version must invalidate snapshotEtag')

  assert.equal(hub.snapshotEtag('acc-1', 'ws-a'), etagAfterPin, 'stable state produces identical ETag')
})

test('adopt and drop scope plugins/changed to the active workspace or account when tenant context is known', async () => {
  const globalCalls: Array<{ type: string; payload: unknown }> = []
  const workspaceCalls: Array<{ workspaceId: string; type: string }> = []
  const accountCalls: Array<{ accountId: string; type: string }> = []
  const ctx = new Context()
  ctx.provide('http')
  ctx.set('http', {
    broadcast: (type: string, payload: unknown) => {
      globalCalls.push({ type, payload })
    },
    broadcastWorkspace: (workspaceId: string, type: string) => {
      workspaceCalls.push({ workspaceId, type })
    },
    broadcastAccount: (accountId: string, type: string) => {
      accountCalls.push({ accountId, type })
    },
  } as never)

  const hub = new HubService(ctx, [])
  try {
    await runWithAccount('acc-1', () =>
      runWithRequestWorkspace('ws-a', () =>
        hub.adopt({
          id: 'tenant-plugin',
          name: 'Tenant Plugin',
          layer: 'capability',
          blurb: 'Scoped',
          packageName: 'store:tenant-plugin',
          togglable: true,
          enabled: true,
          plugin: { name: 'tenant-plugin', apply: () => {} },
        }),
      ),
    )
    await new Promise((r) => setTimeout(r, 70))
    assert.equal(globalCalls.length, 0, 'workspace-scoped adopt must not broadcast globally')
    assert.deepEqual(workspaceCalls, [{ workspaceId: 'ws-a', type: 'plugins/changed' }])

    workspaceCalls.length = 0
    await runWithAccount('acc-2', () => hub.drop('tenant-plugin'))
    await new Promise((r) => setTimeout(r, 70))
    assert.equal(globalCalls.length, 0, 'account-scoped drop must not broadcast globally')
    assert.deepEqual(accountCalls, [{ accountId: 'acc-2', type: 'plugins/changed' }])

    accountCalls.length = 0
    await hub.adopt({
      id: 'global-plugin',
      name: 'Global Plugin',
      layer: 'capability',
      blurb: 'Global',
      packageName: 'store:global-plugin',
      togglable: true,
      enabled: true,
      plugin: { name: 'global-plugin', apply: () => {} },
    })
    await new Promise((r) => setTimeout(r, 70))
    assert.equal(globalCalls.some((c) => c.type === 'plugins/changed'), true)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('GET /api/snapshot returns CORS-safe 304 and preserves Vary on compressed 200', async () => {
  const prevCors = process.env.BIU_CORS_ORIGINS
  process.env.BIU_CORS_ORIGINS = 'https://desktop.biu.local'
  const base = await mkdtemp(join(tmpdir(), 'hub-snapshot-304-'))
  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  const httpFiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: base, sharePort: 0 })
  try {
    const port = await ready
    new HubService(ctx, [])
    registerSnapshotRoute(ctx)

    const res200 = await rawGet(port, '/api/snapshot', {
      origin: 'https://desktop.biu.local',
      'accept-encoding': 'gzip, br',
    })
    assert.equal(res200.status, 200)
    assert.equal(res200.headers['access-control-allow-origin'], 'https://desktop.biu.local')
    const etag = String(res200.headers.etag ?? '')
    assert.match(etag, /^W\/"snap-/)
    const vary200 = String(res200.headers.vary ?? '')
      .split(',')
      .map((v) => v.trim().toLowerCase())
    assert.ok(vary200.includes('authorization'))
    assert.ok(vary200.includes('cookie'))
    assert.ok(vary200.includes('x-biu-workspace-id'))
    assert.ok(vary200.includes('origin'))

    const res304 = await rawGet(port, '/api/snapshot', {
      origin: 'https://desktop.biu.local',
      'if-none-match': etag,
    })
    assert.equal(res304.status, 304)
    assert.equal(res304.headers['access-control-allow-origin'], 'https://desktop.biu.local')
    assert.equal(res304.headers.etag, etag)
    assert.equal(res304.headers['cache-control'], 'private, no-cache')
    const vary304 = String(res304.headers.vary ?? '')
      .split(',')
      .map((v) => v.trim().toLowerCase())
    assert.ok(vary304.includes('authorization'))
    assert.ok(vary304.includes('cookie'))
    assert.ok(vary304.includes('x-biu-workspace-id'))
    assert.ok(vary304.includes('origin'))
    assert.equal(res304.body.length, 0)
  } finally {
    if (prevCors === undefined) delete process.env.BIU_CORS_ORIGINS
    else process.env.BIU_CORS_ORIGINS = prevCors
    await httpFiber.dispose()
    await rm(base, { recursive: true, force: true })
  }
})
