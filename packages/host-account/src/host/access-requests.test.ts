import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount } from '@biu/host-runtime/data-paths'
import { CollabStore } from './store.ts'

function setupStore() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-access-req-'))
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  const store = new CollabStore(driver)
  return {
    driver,
    store,
    cleanup: async () => {
      await driver.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('access request lifecycle: submit, deduplicate pending, approve with role adjustment, and reject concurrent re-approval', async () => {
  const { store, cleanup } = setupStore()
  try {
    const ada = await store.registerAsync('Ada', 1, 'secret1', 'ada@example.com')
    const bob = await store.registerAsync('Bob', 2, 'secret1', 'bob@example.com')
    const cara = await store.registerAsync('Cara', 3, 'secret1', 'cara@example.com')
    const ws = await store.createWorkspaceAsync(ada.id, 'Team')
    await store.addMemberByEmailAsync(ada.id, ws.id, bob.email)
    await store.addMemberByEmailAsync(ada.id, ws.id, cara.email)
    await store.setActiveAsync(ada.id, ws.id)
    await store.setActiveAsync(bob.id, ws.id)
    await store.setActiveAsync(cara.id, ws.id)

    await runWithAccount(ada.id, () => store.attachAsync(ws.id, '/pages', 'doc-1', 10, { accessMode: 'private' }))
    // Cara is explicit manager on doc-1
    await store.authorization.grantAsync(
      ada.id,
      { type: 'record', workspaceId: ws.id, collection: '/pages', recordId: 'doc-1' },
      'account',
      cara.id,
      'manager',
      11,
    )

    // Bob submits viewer request
    const first = await runWithAccount(bob.id, () =>
      store.createAccessRequestAsync(bob.id, '/pages', 'doc-1', 'viewer', '请开只读', 100),
    )
    assert.equal(first.submitted, true)
    assert.equal(first.delivered, true)
    assert.equal(first.updated, false)
    assert.equal(first.request?.requestedRole, 'viewer')
    assert.equal(first.request?.note, '请开只读')
    assert.deepEqual(first.approverIds, [ada.id, cara.id])

    // Duplicate pending request updates in place instead of creating a second row
    const second = await runWithAccount(bob.id, () =>
      store.createAccessRequestAsync(bob.id, '/pages', 'doc-1', 'editor', '改申请编辑', 110),
    )
    assert.equal(second.updated, true)
    assert.equal(second.request?.id, first.request?.id)
    assert.equal(second.request?.requestedRole, 'editor')
    assert.equal(second.request?.note, '改申请编辑')

    // Inbox visibility: Ada (owner) and Cara (manager) see it; Bob does not
    assert.equal((await runWithAccount(ada.id, () => store.listAccessRequestsAsync(ada.id, { scope: 'inbox' }))).length, 1)
    assert.equal((await runWithAccount(cara.id, () => store.listAccessRequestsAsync(cara.id, { scope: 'inbox' }))).length, 1)
    assert.equal((await runWithAccount(bob.id, () => store.listAccessRequestsAsync(bob.id, { scope: 'inbox' }))).length, 0)
    assert.equal((await runWithAccount(bob.id, () => store.listAccessRequestsAsync(bob.id, { scope: 'mine' }))).length, 1)

    // Bob cannot self-approve
    await assert.rejects(
      () => runWithAccount(bob.id, () => store.decideAccessRequestAsync(bob.id, first.request!.id, 'approve')),
      /没有审批/,
    )

    // Cara approves and downgrades grantedRole to viewer
    const approved = await runWithAccount(cara.id, () =>
      store.decideAccessRequestAsync(cara.id, first.request!.id, 'approve', { grantedRole: 'viewer', decisionNote: '先给查看' }, 120),
    )
    assert.equal(approved.request.status, 'approved')
    assert.equal(approved.request.grantedRole, 'viewer')
    assert.equal(approved.request.handledBy, cara.id)

    // Second decision on the same request is rejected (idempotency / concurrency guard)
    await assert.rejects(
      () => runWithAccount(ada.id, () => store.decideAccessRequestAsync(ada.id, first.request!.id, 'reject')),
      /已被处理/,
    )

    // Bob now has viewer access, can request upgrade to editor, but cannot re-request viewer
    const authRead = await store.authorization.authorizeAsync(
      { type: 'account', accountId: bob.id, workspaceId: ws.id },
      'resource:read',
      { type: 'record', workspaceId: ws.id, collection: '/pages', recordId: 'doc-1' },
    )
    assert.equal(authRead.allowed, true)
    assert.equal(authRead.allowed && authRead.effectiveRole, 'viewer')

    await assert.rejects(
      () => runWithAccount(bob.id, () => store.createAccessRequestAsync(bob.id, '/pages', 'doc-1', 'viewer')),
      /已经拥有该权限/,
    )
    const upgrade = await runWithAccount(bob.id, () =>
      store.createAccessRequestAsync(bob.id, '/pages', 'doc-1', 'editor', '需要修改', 130),
    )
    assert.equal(upgrade.delivered, true)
    assert.equal(upgrade.updated, false)
    assert.notEqual(upgrade.request?.id, first.request?.id)

    // Bob can cancel his own pending upgrade request
    const cancelled = await runWithAccount(bob.id, () => store.cancelAccessRequestAsync(bob.id, upgrade.request!.id, 140))
    assert.equal(cancelled.status, 'cancelled')
  } finally {
    await cleanup()
  }
})

test('access request enforces oracle protection, external share policy, guest/viewer caps, and /agents ceiling', async () => {
  const { driver, store, cleanup } = setupStore()
  try {
    const ada = await store.registerAsync('Ada', 1, 'secret1', 'guard-ada@example.com')
    const bob = await store.registerAsync('Bob', 2, 'secret1', 'guard-bob@example.com')
    const viewerUser = await store.registerAsync('View', 3, 'secret1', 'guard-viewer@example.com')
    const ext = await store.registerAsync('Ext', 4, 'secret1', 'guard-ext@example.com')
    const wsA = await store.createWorkspaceAsync(ada.id, 'WS A')
    const wsB = await store.createWorkspaceAsync(bob.id, 'WS B')
    await store.addMemberByEmailAsync(ada.id, wsA.id, bob.email)
    await store.addMemberByEmailAsync(ada.id, wsA.id, viewerUser.email)
    await store.updateMemberRoleAsync(ada.id, wsA.id, viewerUser.id, 'viewer')
    await store.addMemberByEmailAsync(ada.id, wsA.id, ext.email)
    await driver.execute(`UPDATE workspace_members SET member_kind = 'external' WHERE workspace_id = ? AND account_id = ?`, [
      wsA.id,
      ext.id,
    ])
    store.invalidateWorkspaceCaches(wsA.id)
    await store.setActiveAsync(ada.id, wsA.id)
    await store.setActiveAsync(bob.id, wsA.id)
    await store.setActiveAsync(viewerUser.id, wsA.id)
    await store.setActiveAsync(ext.id, wsA.id)

    await runWithAccount(ada.id, () => store.attachAsync(wsA.id, '/agents', 'ag-1', 10, { accessMode: 'private' }))
    await runWithAccount(ada.id, () => store.attachAsync(wsA.id, '/plugins', 'plug-1', 10, { accessMode: 'private' }))

    // Non-existent record or record in another workspace: silent submitted=true, delivered=false (no oracle)
    const missing = await runWithAccount(bob.id, () => store.createAccessRequestAsync(bob.id, '/pages', 'no-such-id', 'viewer'))
    assert.equal(missing.submitted, true)
    assert.equal(missing.delivered, false)
    assert.equal(missing.request, null)

    await store.setActiveAsync(bob.id, wsB.id)
    const crossWs = await runWithAccount(bob.id, () => store.createAccessRequestAsync(bob.id, '/plugins', 'plug-1', 'viewer'))
    assert.equal(crossWs.submitted, true)
    assert.equal(crossWs.delivered, false)
    assert.equal(crossWs.request, null)
    await store.setActiveAsync(bob.id, wsA.id)

    // Personal-only /notices collection rejected
    await assert.rejects(
      () => runWithAccount(bob.id, () => store.createAccessRequestAsync(bob.id, '/notices', 'n-1', 'viewer')),
      /不支持权限申请/,
    )

    // Workspace viewer cannot request editor
    await assert.rejects(
      () => runWithAccount(viewerUser.id, () => store.createAccessRequestAsync(viewerUser.id, '/plugins', 'plug-1', 'editor')),
      /最高仅可申请可查看/,
    )

    // /agents respects allowEditShare=false
    await store.updateWorkspacePermissionsAsync(ada.id, wsA.id, { collections: { '/agents': { allowEditShare: false } } })
    await assert.rejects(
      () => runWithAccount(bob.id, () => store.createAccessRequestAsync(bob.id, '/agents', 'ag-1', 'editor')),
      /关闭代理可编辑分享/,
    )
    const agentViewReq = await runWithAccount(bob.id, () => store.createAccessRequestAsync(bob.id, '/agents', 'ag-1', 'viewer'))
    assert.equal(agentViewReq.delivered, true)

    // External collaborator blocked when allowExternalShare=false
    await store.updateWorkspacePermissionsAsync(ada.id, wsA.id, { collections: { '/plugins': { allowExternalShare: false } } })
    await assert.rejects(
      () => runWithAccount(ext.id, () => store.createAccessRequestAsync(ext.id, '/plugins', 'plug-1', 'viewer')),
      /禁止对外分享/,
    )
  } finally {
    await cleanup()
  }
})
