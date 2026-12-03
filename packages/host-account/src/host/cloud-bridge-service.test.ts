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
