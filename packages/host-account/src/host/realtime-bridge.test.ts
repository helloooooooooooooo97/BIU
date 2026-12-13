import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import * as realtimePlugin from '@biu/host-drivers-local/realtime'
import * as http from '@biu/host-http'
import { getRealtimePort } from '@biu/host-runtime/ports'
import * as account from './index.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('host-account bridges authorization invalidation over RealtimeBusPort and omits desktop cloud-link mutations in cloud mode', async () => {
  const prevOnline = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  const dir = mkdtempSync(join(tmpdir(), 'biu-account-realtime-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'public'))
  writeFileSync(join(dir, 'public', 'index.html'), '<html></html>')

  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(realtimePlugin, { nodeId: 'node-a' })
  const realtime = getRealtimePort(ctx)!
  const capturedHandlers: Array<(msg: { channel: string; payload: unknown; originNodeId?: string; ts: number }) => void> = []
  const origSubscribe = realtime.subscribe.bind(realtime)
  realtime.subscribe = ((channel: string, handler: (msg: { channel: string; payload: unknown; originNodeId?: string; ts: number }) => void) => {
    if (channel === 'biu:authz:invalidate') capturedHandlers.push(handler)
    return origSubscribe(channel, handler)
  }) as typeof realtime.subscribe
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: join(dir, 'public'), sharePort: 0 })
  await ctx.plugin(account, { sqlitePath: join(dir, 'biu.sqlite') })
  const port = await ready
  const origin = `http://127.0.0.1:${port}`

  try {
    const published: number[] = []
    const unsub = realtime.subscribe('biu:authz:invalidate', () => published.push(Date.now()))

    const accountSvc = ctx.get('account' as never) as unknown as account.AccountService
    accountSvc.store.authorization.invalidateAll()
    assert.equal(published.length, 1, 'local invalidation must publish to RealtimeBusPort')

    // Warm StoreCore caches (permissionPolicy, memberRole, memberDisplay, accountBasic, tokenAuth)
    const ada = accountSvc.store.register('Ada', 1_000, 'secret123', 'ada-bridge@example.com')
    const ws = accountSvc.store.createWorkspace(ada.id, 'BridgeWS')
    const ses = accountSvc.store.openSession(ada.id, 'web', null, 1_000)
    accountSvc.store.workspacePermissionPolicy(ws.id)
    assert.equal(accountSvc.store.memberRole(ada.id, ws.id), 'owner')
    await accountSvc.store.pulseAsync(ada.id, ws.id, '/pages', 'p1', 1_500)
    assert.equal(accountSvc.store.accountByToken(ses.token, 1_500)?.id, ada.id)

    // Mutate SQLite directly as if another node updated DB, then simulate remote biu:authz:invalidate
    accountSvc.database
      .prepare(
        `INSERT INTO workspace_permission_policies (workspace_id, policy_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
      )
      .run(ws.id, JSON.stringify({ allowExternalShare: false }), 1_600)
    accountSvc.database.prepare('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND account_id = ?').run('admin', ws.id, ada.id)
    accountSvc.database.prepare('UPDATE accounts SET name = ? WHERE id = ?').run('Ada Remote', ada.id)
    accountSvc.database.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE id = ?').run(1_600, ses.id)
    // Before remote invalidation, caches still hold stale values
    assert.equal(accountSvc.store.workspacePermissionPolicy(ws.id).allowExternalShare, true)
    assert.equal(accountSvc.store.memberRole(ada.id, ws.id), 'owner')
    assert.equal(accountSvc.store.accountByToken(ses.token, 1_700)?.name, 'Ada')

    // Simulate remote node publishing biu:authz:invalidate (originNodeId != node-a)
    for (const handler of capturedHandlers) {
      handler({ channel: 'biu:authz:invalidate', payload: { ts: Date.now() }, originNodeId: 'node-b', ts: Date.now() })
    }
    assert.equal(
      accountSvc.store.workspacePermissionPolicy(ws.id).allowExternalShare,
      false,
      'permissionPolicyCache must be cleared on remote invalidation',
    )
    assert.equal(accountSvc.store.memberRole(ada.id, ws.id), 'admin', 'memberRoleCache must be cleared on remote invalidation')
    assert.equal(accountSvc.store.accountByToken(ses.token, 1_800), null, 'tokenAuthCache must be cleared on remote invalidation')
    const updatedPresence = await accountSvc.store.presenceAsync(ada.id, ws.id, 1_800)
    assert.equal(updatedPresence[0]?.name, 'Ada Remote', 'memberDisplayCache & accountBasicCache must be cleared on remote invalidation')

    // Cloud mode returns lightweight available=false stub and does NOT mount desktop-only cloud mutation routes
    const cloudProbe = await fetch(`${origin}/api/account/cloud`)
    assert.equal(cloudProbe.status, 200)
    assert.deepEqual(await cloudProbe.json(), { available: false, connected: false, configuredOrigin: '' })

    const desktopMutation = await fetch(`${origin}/api/account/cloud/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.com', password: 'pw' }),
    })
    assert.equal(desktopMutation.status, 404, 'cloud-api must not register desktop cloud-link mutation routes')

    unsub()
  } finally {
    await ctx.fiber.dispose()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test('host-account awaits async RealtimeBusPort.publish and catches rejections cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-account-async-bus-'))
  dirs.push(dir)
  const ctx = new Context()
  await ctx.plugin(realtimePlugin, { nodeId: 'node-async' })
  const realtime = getRealtimePort(ctx)!
  let publishAttempts = 0
  let rejectedHandled = false
  realtime.publish = (async () => {
    publishAttempts += 1
    if (publishAttempts === 2) {
      rejectedHandled = true
      throw new Error('simulated redis disconnect')
    }
  }) as typeof realtime.publish

  const warnings: string[] = []
  ctx.logger.exporter({
    export(message) {
      if (message.type === 'warn') warnings.push(message.args.map(String).join(' '))
    },
  })

  await ctx.plugin(account, { sqlitePath: join(dir, 'biu.sqlite') })
  try {
    const accountSvc = ctx.get('account' as never) as unknown as account.AccountService
    accountSvc.store.authorization.invalidateAll()
    accountSvc.store.authorization.invalidateAll()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(publishAttempts, 2)
    assert.equal(rejectedHandled, true)
    assert.ok(warnings.some((w) => w.includes('failed to publish authz invalidation')))
  } finally {
    await ctx.fiber.dispose()
  }
})
