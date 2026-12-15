import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import * as realtimePlugin from '@biu/host-drivers-local/realtime'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { getRealtimePort } from '@biu/host-runtime/ports'
import * as account from './index.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('remote pod workspace permission policy update invalidates permissionPolicyCache without wiping unrelated caches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-policy-sync-'))
  dirs.push(dir)

  const ctx = new Context()
  await ctx.plugin(realtimePlugin, { nodeId: 'pod-b' })
  const realtime = getRealtimePort(ctx)!
  const remoteHandlers: Array<(msg: { channel: string; payload: unknown; originNodeId?: string; ts: number }) => void> = []
  const origSubscribe = realtime.subscribe.bind(realtime)
  realtime.subscribe = ((channel: string, handler: (msg: { channel: string; payload: unknown; originNodeId?: string; ts: number }) => void) => {
    if (channel === 'biu:authz:invalidate') remoteHandlers.push(handler)
    return origSubscribe(channel, handler)
  }) as typeof realtime.subscribe

  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  await ctx.plugin(account, { sqlDriver: driver })
  try {
    const accountSvc = ctx.get('account' as never) as unknown as account.AccountService
    const ada = await accountSvc.store.registerAsync('Ada', 1_000, 'secret123', 'ada-policy@example.com')
    const wsA = await accountSvc.store.createWorkspaceAsync(ada.id, 'WS-Policy-A', 1_000)
    const wsB = await accountSvc.store.createWorkspaceAsync(ada.id, 'WS-Policy-B', 1_000)
    const ses = await accountSvc.store.openSessionAsync(ada.id, 'web', null, 1_000)

    // Warm permissionPolicyCache, memberRoleCache, and tokenAuthCache on pod-b
    assert.equal((await accountSvc.store.workspacePermissionPolicyAsync(wsA.id)).allowExternalShare, true)
    assert.equal((await accountSvc.store.workspacePermissionPolicyAsync(wsB.id)).allowExternalShare, true)
    assert.equal(await accountSvc.store.memberRoleAsync(ada.id, wsA.id), 'owner')
    assert.equal((await accountSvc.store.accountByTokenAsync(ses.token, 1_500))?.id, ada.id)

    // Simulate Pod A writing updated workspace permission policy to shared DB
    await driver.execute(
      `INSERT INTO workspace_permission_policies (workspace_id, policy_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
      [wsA.id, JSON.stringify({ allowExternalShare: false }), 2_000],
    )

    // Before remote event, pod-b still serves cached policy
    assert.equal((await accountSvc.store.workspacePermissionPolicyAsync(wsA.id)).allowExternalShare, true)

    // Pod A's updateWorkspacePermissions publishes { workspaceId: wsA.id, collection: '/agents' }
    for (const h of remoteHandlers) {
      h({
        channel: 'biu:authz:invalidate',
        payload: { ts: Date.now(), workspaceId: wsA.id, collection: '/agents' },
        originNodeId: 'pod-a',
        ts: Date.now(),
      })
    }

    // pod-b MUST immediately reload wsA permission policy while preserving tokenAuthCache & wsB
    assert.equal(
      (await accountSvc.store.workspacePermissionPolicyAsync(wsA.id)).allowExternalShare,
      false,
      'permissionPolicyCache for wsA must invalidate on remote /agents policy update',
    )
    assert.equal(accountSvc.store.getTokenAuthCacheStats().size, 1, 'tokenAuthCache must stay warm')

    // Also verify explicit permissionPolicy: true event invalidates permissionPolicyCache
    await driver.execute(
      'UPDATE workspace_permission_policies SET policy_json = ?, updated_at = ? WHERE workspace_id = ?',
      [JSON.stringify({ allowExternalShare: true }), 3_000, wsA.id],
    )
    assert.equal((await accountSvc.store.workspacePermissionPolicyAsync(wsA.id)).allowExternalShare, false)

    for (const h of remoteHandlers) {
      h({
        channel: 'biu:authz:invalidate',
        payload: { ts: Date.now(), workspaceId: wsA.id, permissionPolicy: true },
        originNodeId: 'pod-a',
        ts: Date.now(),
      })
    }
    assert.equal(
      (await accountSvc.store.workspacePermissionPolicyAsync(wsA.id)).allowExternalShare,
      true,
      'permissionPolicyCache for wsA must invalidate on explicit permissionPolicy event',
    )
  } finally {
    await ctx.fiber.dispose()
    await driver.close()
  }
})
