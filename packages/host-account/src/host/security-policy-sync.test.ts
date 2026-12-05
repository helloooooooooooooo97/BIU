import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import * as realtimePlugin from '@biu/host-drivers-local/realtime'
import { getRealtimePort } from '@biu/host-plugin-loader/ports'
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

  await ctx.plugin(account, { sqlitePath: join(dir, 'biu.sqlite') })
  try {
    const accountSvc = ctx.get('account' as never) as unknown as account.AccountService
    const ada = accountSvc.store.register('Ada', 1_000, 'secret123', 'ada-policy@example.com')
    const wsA = accountSvc.store.createWorkspace(ada.id, 'WS-Policy-A', 1_000)
    const wsB = accountSvc.store.createWorkspace(ada.id, 'WS-Policy-B', 1_000)
    const ses = accountSvc.store.openSession(ada.id, 'web', null, 1_000)

    // Warm permissionPolicyCache, memberRoleCache, and tokenAuthCache on pod-b
    assert.equal(accountSvc.store.workspacePermissionPolicy(wsA.id).allowExternalShare, true)
    assert.equal(accountSvc.store.workspacePermissionPolicy(wsB.id).allowExternalShare, true)
    assert.equal(accountSvc.store.memberRole(ada.id, wsA.id), 'owner')
    assert.equal(accountSvc.store.accountByToken(ses.token, 1_500)?.id, ada.id)

    // Simulate Pod A writing updated workspace permission policy to shared DB
    accountSvc.database
      .prepare(
        `INSERT INTO workspace_permission_policies (workspace_id, policy_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
      )
      .run(wsA.id, JSON.stringify({ allowExternalShare: false }), 2_000)

    // Before remote event, pod-b still serves cached policy
    assert.equal(accountSvc.store.workspacePermissionPolicy(wsA.id).allowExternalShare, true)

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
      accountSvc.store.workspacePermissionPolicy(wsA.id).allowExternalShare,
      false,
      'permissionPolicyCache for wsA must invalidate on remote /agents policy update',
    )
    assert.equal(accountSvc.store.getTokenAuthCacheStats().size, 1, 'tokenAuthCache must stay warm')

    // Also verify explicit permissionPolicy: true event invalidates permissionPolicyCache
    accountSvc.database
      .prepare('UPDATE workspace_permission_policies SET policy_json = ?, updated_at = ? WHERE workspace_id = ?')
      .run(JSON.stringify({ allowExternalShare: true }), 3_000, wsA.id)
    assert.equal(accountSvc.store.workspacePermissionPolicy(wsA.id).allowExternalShare, false)

    for (const h of remoteHandlers) {
      h({
        channel: 'biu:authz:invalidate',
        payload: { ts: Date.now(), workspaceId: wsA.id, permissionPolicy: true },
        originNodeId: 'pod-a',
        ts: Date.now(),
      })
    }
    assert.equal(
      accountSvc.store.workspacePermissionPolicy(wsA.id).allowExternalShare,
      true,
      'permissionPolicyCache for wsA must invalidate on explicit permissionPolicy event',
    )
  } finally {
    await ctx.fiber.dispose()
  }
})
