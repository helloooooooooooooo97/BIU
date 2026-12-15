import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithActorContext, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CollabStore } from './store.ts'

const dirs: string[] = []
const drivers: SqliteAsyncDriver[] = []

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-authz-'))
  dirs.push(dir)
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  drivers.push(driver)
  const store = new CollabStore(driver)
  const ada = await store.registerAsync('Ada', 100, 'secret1', 'ada@example.com')
  const bob = await store.registerAsync('Bob', 101, 'secret1', 'bob@example.com')
  const cara = await store.registerAsync('Cara', 102, 'secret1', 'cara@example.com')
  const workspace = await store.createWorkspaceAsync(ada.id, 'Studio', 103)
  await store.addMemberAsync(ada.id, workspace.id, bob.id, 104)
  await store.addMemberAsync(ada.id, workspace.id, cara.id, 105)
  const auth = store.authorization
  const actor = (accountId: string, workspaceId = workspace.id) => ({
    type: 'account' as const,
    accountId,
    workspaceId,
  })
  const page = (recordId: string, workspaceId = workspace.id) => ({
    type: 'record' as const,
    workspaceId,
    collection: '/pages',
    recordId,
  })
  return { driver, store, auth, ada, bob, cara, workspace, actor, page }
}

afterEach(async () => {
  while (drivers.length) await drivers.pop()!.close()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

test('private records are visible only to their owner until explicitly granted', async () => {
  const { auth, ada, bob, actor, page } = await setup()
  await auth.attachAsync(actor(ada.id), page('secret'), { accessMode: 'private' })

  assert.deepEqual(await auth.authorizeAsync(actor(ada.id), 'resource:delete', page('secret')), {
    allowed: true,
    effectiveRole: 'owner',
    source: 'ownership',
  })
  assert.deepEqual(await auth.authorizeAsync(actor(bob.id), 'resource:read', page('secret')), {
    allowed: false,
    reason: 'PRIVATE_RESOURCE',
  })

  await auth.grantAsync(ada.id, page('secret'), 'account', bob.id, 'viewer')
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', page('secret'))).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:update', page('secret'))).allowed, false)
})

test('workspace viewers are capped at read/comment even if directly granted editor', async () => {
  const { store, auth, ada, bob, cara, workspace, actor, page } = await setup()
  await store.updateMemberRoleAsync(ada.id, workspace.id, bob.id, 'viewer')
  const collection = { type: 'collection' as const, workspaceId: workspace.id, collection: '/pages' }
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', collection)).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:create', collection)).allowed, false)

  await auth.attachAsync(actor(ada.id), page('shared'), { accessMode: 'members' })
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', page('shared'))).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:update', page('shared'))).allowed, false)
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:update', page('shared'))).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:delete', page('shared'))).allowed, false)

  await store.updateMemberRoleAsync(ada.id, workspace.id, cara.id, 'admin')
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:delete', page('shared'))).allowed, true)

  await auth.grantAsync(ada.id, page('shared'), 'account', bob.id, 'editor')
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:update', page('shared'))).allowed, false)

  await auth.attachAsync(actor(ada.id), page('private-doc'), { accessMode: 'private' })
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', page('private-doc'))).allowed, false)
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:read', page('private-doc'))).allowed, false)
})

test('locked member_view grants evaluate dynamically with cache invalidation and lock enforcement', async () => {
  const { auth, ada, bob, cara, actor, page } = await setup()
  await auth.attachAsync(actor(ada.id), page('dynamic'), { accessMode: 'private' })
  const lockedIds = new Set(['mv_eng'])
  auth.setMemberViewLockChecker((_ws, viewId) => lockedIds.has(viewId))

  await assert.rejects(
    () => auth.grantAsync(ada.id, page('dynamic'), 'member_view', 'v_unlocked', 'viewer'),
    /LOCKED_MEMBER_VIEW_REQUIRED/,
  )

  let matching = new Set([bob.id])
  let calls = 0
  auth.setMemberViewMatcher((_ws, viewId, accountId) => {
    calls += 1
    return viewId === 'mv_eng' && matching.has(accountId)
  })

  await auth.grantAsync(ada.id, page('dynamic'), 'member_view', 'mv_eng', 'editor')
  const firstBob = await auth.authorizeAsync(actor(bob.id), 'resource:update', page('dynamic'))
  assert.equal(firstBob.allowed, true)
  if (firstBob.allowed) assert.equal(firstBob.source, 'member-view-grant')
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:read', page('dynamic'))).allowed, false)

  // Cached hit does not re-invoke matcher
  const callsBefore = calls
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', page('dynamic'))).allowed, true)
  assert.equal(calls, callsBefore)

  // After invalidation, dynamic audience updates immediately
  matching = new Set([cara.id])
  auth.invalidateAll()
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', page('dynamic'))).allowed, false)
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:update', page('dynamic'))).allowed, true)
})

test('nested pages inherit, while a private child cuts inheritance cleanly', async () => {
  const { auth, ada, bob, actor, page } = await setup()
  await auth.attachAsync(actor(ada.id), page('parent'), { accessMode: 'private' })
  await auth.grantAsync(ada.id, page('parent'), 'account', bob.id, 'editor')
  await auth.attachAsync(actor(ada.id), page('child'), {
    accessMode: 'inherit',
    parentCollection: '/pages',
    parentRecordId: 'parent',
  })
  await auth.attachAsync(actor(ada.id), page('secret-child'), {
    accessMode: 'private',
    parentCollection: '/pages',
    parentRecordId: 'parent',
  })

  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:update', page('child'))).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', page('secret-child'))).allowed, false)
})

test('Notion orthogonal slots: private <-> shared <-> workspace lossless transitions', async () => {
  const { store, auth, workspace, ada, bob, cara, actor, page } = await setup()
  const asAda = <T>(op: () => Promise<T>) => runWithAccount(ada.id, () => runWithRequestWorkspace(workspace.id, op))
  await asAda(() => store.attachAsync(workspace.id, '/pages', 'doc', 110, { accessMode: 'private' }))

  assert.equal((await asAda(() => store.recordAccessAsync(ada.id, '/pages', 'doc'))).scope, 'personal')

  // Private -> Shared (add Bob as manager)
  await asAda(() => store.shareWithEmailAsync(ada.id, '/pages', 'doc', bob.email, 'manager', 'internal'))
  assert.equal((await asAda(() => store.recordAccessAsync(ada.id, '/pages', 'doc'))).scope, 'shared')
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:manage-permissions', page('doc'))).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:read', page('doc'))).allowed, false)

  // Shared -> Workspace (enable workspace members viewer; Bob keeps manager!)
  await asAda(() => store.setRecordAccessModeAsync(ada.id, '/pages', 'doc', 'members', 'viewer'))
  const wsAccess = await asAda(() => store.recordAccessAsync(ada.id, '/pages', 'doc'))
  assert.equal(wsAccess.scope, 'workspace')
  assert.equal(wsAccess.accessMode, 'members')
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:read', page('doc'))).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:update', page('doc'))).allowed, false)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:manage-permissions', page('doc'))).allowed, true)

  // Workspace -> Shared (disable workspace members; Bob is still preserved!)
  await asAda(() => store.setRecordAccessModeAsync(ada.id, '/pages', 'doc', 'private'))
  const backShared = await asAda(() => store.recordAccessAsync(ada.id, '/pages', 'doc'))
  assert.equal(backShared.scope, 'shared')
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:read', page('doc'))).allowed, false)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:manage-permissions', page('doc'))).allowed, true)

  // Shared -> Private (remove Bob)
  await asAda(() => store.revokeRecordGrantAsync(ada.id, '/pages', 'doc', 'account', bob.id))
  const backPrivate = await asAda(() => store.recordAccessAsync(ada.id, '/pages', 'doc'))
  assert.equal(backPrivate.scope, 'personal')
  assert.equal(backPrivate.private, true)
})

test('collection scan preload matches live sqlite authorization including locked member views', async () => {
  const { auth, workspace, ada, bob, cara, actor, page } = await setup()
  await auth.attachAsync(actor(ada.id), page('own'), { accessMode: 'private' })
  await auth.attachAsync(actor(ada.id), page('shared'), { accessMode: 'members' })
  await auth.attachAsync(actor(ada.id), page('mv'), { accessMode: 'private' })
  auth.setMemberViewLockChecker((_ws, viewId) => viewId === 'mv_team')
  auth.setMemberViewMatcher((_ws, viewId, accountId) => viewId === 'mv_team' && accountId === bob.id)
  await auth.grantAsync(ada.id, page('mv'), 'member_view', 'mv_team', 'editor')

  await auth.preloadCollectionAsync(workspace.id, '/pages', bob.id)
  try {
    assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', page('own'))).allowed, false)
    assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:update', page('shared'))).allowed, true)
    assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:update', page('mv'))).allowed, true)
  } finally {
    auth.releaseCollection(workspace.id, '/pages', bob.id)
  }
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:read', page('mv'))).allowed, false)
})

test('moving a private record under a workspace parent preserves privacy unless inheritOnExpand is set', async () => {
  const { auth, ada, bob, actor, page } = await setup()
  await auth.attachAsync(actor(ada.id), page('ws-parent'), { accessMode: 'members' })
  await auth.attachAsync(actor(ada.id), page('my-note'), { accessMode: 'private' })

  const safeMove = await auth.moveAsync(actor(ada.id), page('my-note'), page('ws-parent'))
  assert.equal(safeMove.preservedPrivate, true)
  assert.equal(safeMove.scopeExpanded, false)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', page('my-note'))).allowed, false)

  const expanded = await auth.moveAsync(actor(ada.id), page('my-note'), page('ws-parent'), { inheritOnExpand: true })
  assert.equal(expanded.scopeExpanded, true)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', page('my-note'))).allowed, true)
})

test('move detects parent cycles and requires move + create-child permissions', async () => {
  const { auth, ada, bob, actor, page } = await setup()
  await auth.attachAsync(actor(ada.id), page('a'), { accessMode: 'private' })
  await auth.attachAsync(actor(ada.id), page('b'), { accessMode: 'inherit', parentCollection: '/pages', parentRecordId: 'a' })
  await assert.rejects(() => auth.moveAsync(actor(ada.id), page('a'), page('b')), /cycle/)
  await assert.rejects(() => auth.moveAsync(actor(bob.id), page('b'), null), /permission denied/)
})

test('anti-self-lock and anti-role-escalation protect record grants', async () => {
  const { auth, ada, bob, cara, actor, page } = await setup()
  await auth.attachAsync(actor(ada.id), page('doc'), { accessMode: 'private' })
  await auth.grantAsync(ada.id, page('doc'), 'account', bob.id, 'manager')

  await assert.rejects(
    () => auth.grantAsync(bob.id, page('doc'), 'account', bob.id, 'viewer'),
    /CANNOT_MODIFY_OWN_GRANT/,
  )
  await assert.rejects(
    () => auth.grantAsync(bob.id, page('doc'), 'account', cara.id, 'owner'),
    /CANNOT_EXCEED_OWN_ROLE/,
  )
  await auth.grantAsync(bob.id, page('doc'), 'account', cara.id, 'manager')
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:manage-permissions', page('doc'))).allowed, true)
})

test('single-transaction batch permissions only modify manageable records and skip unmanageable ones', async () => {
  const { store, auth, workspace, ada, bob, cara, actor, page } = await setup()
  const asAda = <T>(op: () => Promise<T>) => runWithAccount(ada.id, () => runWithRequestWorkspace(workspace.id, op))
  const asBob = <T>(op: () => Promise<T>) => runWithAccount(bob.id, () => runWithRequestWorkspace(workspace.id, op))

  await asAda(() => store.attachAsync(workspace.id, '/pages', 'p1', 110, { accessMode: 'private' }))
  await asAda(() => store.attachAsync(workspace.id, '/pages', 'p2', 111, { accessMode: 'private' }))
  await asBob(() => store.attachAsync(workspace.id, '/pages', 'p3', 112, { accessMode: 'private' }))
  // Bob can only edit p2 (not manage), can manage p1 (via manager grant), and owns p3
  await asAda(() => store.shareWithEmailAsync(ada.id, '/pages', 'p1', bob.email, 'manager', 'internal'))
  await asAda(() => store.shareWithEmailAsync(ada.id, '/pages', 'p2', bob.email, 'editor', 'internal'))

  const preview = await asBob(() => store.previewBatchRecordPermissionsAsync(bob.id, '/pages', ['p1', 'p2', 'p3']))
  assert.equal(preview.totalCount, 3)
  assert.equal(preview.manageableCount, 2)
  assert.equal(preview.skippedCount, 1)
  assert.deepEqual(preview.manageableIds.sort(), ['p1', 'p3'])

  const granted = await asBob(() =>
    store.batchUpdateRecordPermissionsAsync(bob.id, {
      collection: '/pages',
      recordIds: ['p1', 'p2', 'p3'],
      mode: 'grant',
      subjects: [{ subjectType: 'account', subjectId: cara.id }],
      role: 'editor',
    }),
  )
  assert.equal(granted.updatedCount, 2)
  assert.equal(granted.skippedCount, 1)
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:update', page('p1'))).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:read', page('p2'))).allowed, false)
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:update', page('p3'))).allowed, true)

  // Batch switch to workspace members
  const madeWs = await asBob(() =>
    store.batchUpdateRecordPermissionsAsync(bob.id, {
      collection: '/pages',
      recordIds: ['p1', 'p2', 'p3'],
      mode: 'access_mode',
      accessMode: 'members',
      memberDefaultRole: 'viewer',
    }),
  )
  assert.equal(madeWs.updatedCount, 2)
  assert.equal(await auth.effectiveAccessModeAsync(page('p1')), 'members')
  assert.equal(await auth.effectiveAccessModeAsync(page('p2')), 'private')
  assert.equal(await auth.effectiveAccessModeAsync(page('p3')), 'members')
})

test('freezeMemberViewGrantsAsync and revokeAllMemberViewGrantsAsync guard locked view unlock/delete', async () => {
  const { store, auth, workspace, ada, bob, cara, actor, page } = await setup()
  const asAda = <T>(op: () => Promise<T>) => runWithAccount(ada.id, () => runWithRequestWorkspace(workspace.id, op))
  await asAda(() => store.attachAsync(workspace.id, '/pages', 'p1', 110, { accessMode: 'private' }))
  await asAda(() => store.attachAsync(workspace.id, '/pages', 'p2', 111, { accessMode: 'private' }))
  auth.setMemberViewLockChecker((_ws, viewId) => viewId === 'mv_rd' || viewId === 'mv_ops')
  await asAda(() => store.grantMemberViewAsync(ada.id, '/pages', 'p1', 'mv_rd', 'editor'))
  await asAda(() => store.grantMemberViewAsync(ada.id, '/pages', 'p2', 'mv_rd', 'viewer'))

  assert.equal(await store.memberViewGrantCountAsync(workspace.id, 'mv_rd'), 2)

  // Freeze converts dynamic member_view grants into static account grants for current members
  const frozen = await store.freezeMemberViewGrantsAsync(ada.id, workspace.id, 'mv_rd', [bob.id, cara.id])
  assert.equal(frozen.frozenRecords, 2)
  assert.equal(await store.memberViewGrantCountAsync(workspace.id, 'mv_rd'), 0)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:update', page('p1'))).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:read', page('p2'))).allowed, true)

  // Revoke removes dynamic member_view grants directly
  await asAda(() => store.grantMemberViewAsync(ada.id, '/pages', 'p1', 'mv_ops', 'viewer'))
  assert.equal(await store.memberViewGrantCountAsync(workspace.id, 'mv_ops'), 1)
  const revoked = await store.revokeAllMemberViewGrantsAsync(ada.id, workspace.id, 'mv_ops')
  assert.equal(revoked.revokedRecords, 1)
  assert.equal(await store.memberViewGrantCountAsync(workspace.id, 'mv_ops'), 0)
})

test('Agent and MCP actors intersect delegatedBy, invokerId, and ActorScopeRule ceilings', async () => {
  const { auth, workspace, ada, bob, actor, page } = await setup()
  await auth.attachAsync(actor(ada.id), page('doc'), { accessMode: 'private' })
  await auth.grantAsync(ada.id, page('doc'), 'account', bob.id, 'viewer')
  await auth.setActorScopeAsync(workspace.id, 'agent', 'ses_1', ada.id, {
    allowedCollections: ['/pages'],
    maxRole: 'editor',
  })

  const agentByAda = {
    type: 'agent' as const,
    accountId: ada.id,
    delegatedBy: ada.id,
    workspaceId: workspace.id,
    sessionId: 'ses_1',
  }
  assert.equal((await auth.authorizeAsync(agentByAda, 'resource:update', page('doc'))).allowed, true)
  assert.equal((await auth.authorizeAsync(agentByAda, 'resource:delete', page('doc'))).allowed, false)

  // When invoked by Bob (viewer), effective permission attenuates to viewer
  const agentInvokedByBob = { ...agentByAda, invokerId: bob.id }
  assert.equal((await auth.authorizeAsync(agentInvokedByBob, 'resource:read', page('doc'))).allowed, true)
  assert.equal((await auth.authorizeAsync(agentInvokedByBob, 'resource:update', page('doc'))).allowed, false)
})

test('removeMemberAsync transfers owned records to recipient and clears direct grants and scopes', async () => {
  const { store, auth, workspace, ada, bob, cara, actor, page } = await setup()
  const asBob = <T>(op: () => Promise<T>) => runWithAccount(bob.id, () => runWithRequestWorkspace(workspace.id, op))
  await asBob(() => store.attachAsync(workspace.id, '/pages', 'bob-private', 110, { accessMode: 'private' }))
  await auth.setActorScopeAsync(workspace.id, 'mcp', 'mcp_1', bob.id, { maxRole: 'editor' })

  const res = await store.removeMemberAsync(ada.id, workspace.id, bob.id, { transferToAccountId: cara.id })
  assert.equal(res.transferredTo, cara.id)
  assert.deepEqual(res.removedChannelIds, [])
  assert.equal((await auth.authorizeAsync(actor(cara.id), 'resource:delete', page('bob-private'))).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', page('bob-private'))).allowed, false)
  assert.ok((await auth.getActorScopeAsync(workspace.id, 'mcp', 'mcp_1'))?.revokedAt)
})

test('isLockedMemberView fails closed when no lock checker is registered', async () => {
  const { auth, workspace, ada } = await setup()
  const page = (id: string) => ({ type: 'record' as const, workspaceId: workspace.id, collection: '/pages', recordId: id })
  const actor = (id: string) => ({ type: 'account' as const, accountId: id, workspaceId: workspace.id })

  await auth.attachAsync(actor(ada.id), page('p1'), { accessMode: 'private' })
  assert.equal(auth.isLockedMemberView(workspace.id, 'mv-any'), false)
  await assert.rejects(
    () => auth.grantAsync(ada.id, page('p1'), 'member_view', 'mv-any', 'viewer'),
    /LOCKED_MEMBER_VIEW_REQUIRED/,
  )
})

test('notices stays personal-only while mcp supports standard 3-state sharing', async () => {
  const { store, auth, workspace, ada, bob, actor } = await setup()
  const asAda = <T>(op: () => Promise<T>) => runWithAccount(ada.id, () => runWithRequestWorkspace(workspace.id, op))

  // /notices stays strictly personal-only (tenant-scoped without resource_policies rows)
  const ownNotice = {
    type: 'record' as const,
    workspaceId: workspace.id,
    collection: '/notices',
    recordId: 'n1',
    record: { id: 'n1', accountId: ada.id },
  }
  assert.equal((await auth.authorizeAsync(actor(ada.id), 'resource:read', ownNotice)).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(ada.id), 'resource:update', ownNotice)).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(ada.id), 'resource:share', ownNotice)).allowed, false)
  assert.equal((await auth.authorizeAsync(actor(ada.id), 'resource:manage-permissions', ownNotice)).allowed, false)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', ownNotice)).allowed, false)
  await assert.rejects(() => asAda(() => store.shareWithEmailAsync(ada.id, '/notices', 'n1', bob.email, 'viewer')), /不支持分享/)
  await assert.rejects(() => asAda(() => store.setRecordAccessModeAsync(ada.id, '/notices', 'n1', 'members', 'viewer')), /不支持分享/)
  await assert.rejects(() => asAda(() => store.createGuestInviteAsync(ada.id, '/notices', 'n1', 'viewer')), /不支持分享/)
  await assert.rejects(
    () =>
      asAda(() =>
        store.batchUpdateRecordPermissionsAsync(ada.id, {
          collection: '/notices',
          recordIds: ['n1'],
          mode: 'grant',
          subjects: [{ subjectType: 'account', subjectId: bob.id }],
          role: 'viewer',
        }),
      ),
    /不支持分享/,
  )

  // /mcp supports standard 3-state sharing (private -> shared -> workspace)
  const mcpRec = { type: 'record' as const, workspaceId: workspace.id, collection: '/mcp', recordId: 'srv-1' }
  await auth.attachAsync(actor(ada.id), mcpRec, { accessMode: 'private' })
  assert.equal((await auth.authorizeAsync(actor(ada.id), 'resource:share', mcpRec)).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', mcpRec)).allowed, false)

  await asAda(() => store.shareWithEmailAsync(ada.id, '/mcp', 'srv-1', bob.email, 'viewer', 'internal'))
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', mcpRec)).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:update', mcpRec)).allowed, false)

  await asAda(() => store.setRecordAccessModeAsync(ada.id, '/mcp', 'srv-1', 'members', 'editor'))
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:update', mcpRec)).allowed, true)
})

test('agents support viewer and editor tiers only, block manager sharing, and respect external share switches', async () => {
  const { store, auth, workspace, ada, bob, actor } = await setup()
  const asAda = <T>(op: () => Promise<T>) => runWithAccount(ada.id, () => runWithRequestWorkspace(workspace.id, op))
  const agentRec = { type: 'record' as const, workspaceId: workspace.id, collection: '/agents', recordId: 'ag-1' }

  await auth.attachAsync(actor(ada.id), agentRec, { accessMode: 'private' })

  // 1. Viewer (read/fork) & Editor (rename/config update, cannot chat/manage) are supported
  await asAda(() => store.shareWithEmailAsync(ada.id, '/agents', 'ag-1', bob.email, 'viewer', 'internal'))
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', agentRec)).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:update', agentRec)).allowed, false)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:manage-permissions', agentRec)).allowed, false)

  await asAda(() => store.shareWithEmailAsync(ada.id, '/agents', 'ag-1', bob.email, 'editor', 'internal'))
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:update', agentRec)).allowed, true)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:manage-permissions', agentRec)).allowed, false)
  // Only the agent owner retains direct manage/chat permission
  assert.equal((await auth.authorizeAsync(actor(ada.id), 'resource:manage-permissions', agentRec)).allowed, true)

  // 2. Granting manager on /agents is always rejected (others cannot chat/execute via someone else's agent)
  await assert.rejects(
    () => asAda(() => store.shareWithEmailAsync(ada.id, '/agents', 'ag-1', bob.email, 'manager', 'internal')),
    /代理不支持授予「可管理」权限/,
  )

  // Turning off allowEditShare clamps existing editor grants down to viewer
  await asAda(() => store.updateWorkspacePermissionsAsync(ada.id, workspace.id, { collections: { '/agents': { allowEditShare: false } } }))
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:update', agentRec)).allowed, false)
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:read', agentRec)).allowed, true)

  // 3. Disabling external share blocks guest invites & external collaborators
  await asAda(() => store.updateWorkspacePermissionsAsync(ada.id, workspace.id, { allowExternalShare: false }))
  assert.equal(await store.isExternalShareAllowedAsync(workspace.id, '/pages'), false)
  await assert.rejects(
    () => asAda(() => store.createGuestInviteAsync(ada.id, '/agents', 'ag-1', 'viewer')),
    /已关闭该数据类型的外部分享/,
  )
})

test('A3: setActorScopeAsync, revokeActorScopeAsync, and revokeActorScopesByIssuerAsync immediately trigger workspace invalidation', async () => {
  const { auth, ada, workspace } = await setup()
  const scopes: Array<{ workspaceId?: string; collection?: string; recordId?: string } | undefined> = []
  const off = auth.onInvalidate((scope) => scopes.push(scope))
  try {
    await auth.setActorScopeAsync(workspace.id, 'mcp', 'cred-a', ada.id, { allowedCollections: ['/pages'], maxRole: 'viewer' })
    await auth.revokeActorScopeAsync(workspace.id, 'mcp', 'cred-a')
    await auth.setActorScopeAsync(workspace.id, 'agent', 'sess-b', ada.id, { allowedCollections: ['/pages'], maxRole: 'editor' })
    await auth.revokeActorScopesByIssuerAsync(workspace.id, ada.id)
    assert.deepEqual(scopes, [
      { workspaceId: workspace.id },
      { workspaceId: workspace.id },
      { workspaceId: workspace.id },
      { workspaceId: workspace.id },
    ])
  } finally {
    off()
  }
})

test('A4: demoted workspace viewer and restricted/revoked delegated actors cannot bypass grant or setInheritanceMode via isOwner', async () => {
  const { store, auth, workspace, ada, bob, cara, actor, page } = await setup()
  const asBob = <T>(op: () => Promise<T>) => runWithAccount(bob.id, () => runWithRequestWorkspace(workspace.id, op))

  // Bob owns parent + child while a normal workspace member
  await auth.attachAsync(actor(bob.id), page('p-parent'), { accessMode: 'members' })
  await auth.attachAsync(actor(bob.id), page('p-child'), {
    accessMode: 'private',
    parentCollection: '/pages',
    parentRecordId: 'p-parent',
  })
  auth.setMemberViewLockChecker((_ws, viewId) => viewId === 'mv_locked')

  // Workspace owner demotes Bob to read-only viewer
  await store.updateMemberRoleAsync(ada.id, workspace.id, bob.id, 'viewer')
  assert.equal((await auth.authorizeAsync(actor(bob.id), 'resource:manage-permissions', page('p-child'))).allowed, false)

  // Demoted viewer owner MUST be rejected on grant and setInheritanceMode
  await assert.rejects(
    () => auth.grantAsync(bob.id, page('p-child'), 'account', cara.id, 'manager'),
    /INSUFFICIENT_PERMISSION/,
  )
  await assert.rejects(
    () => auth.grantAsync(bob.id, page('p-child'), 'member_view', 'mv_locked', 'manager'),
    /INSUFFICIENT_PERMISSION/,
  )
  await assert.rejects(
    () => auth.setInheritanceModeAsync(actor(bob.id), page('p-child'), 'inherit'),
    /INSUFFICIENT_PERMISSION/,
  )
  await assert.rejects(
    () => asBob(() => store.setRecordInheritanceAsync(bob.id, '/pages', 'p-child', 'inherit')),
    /没有权限/,
  )

  // Restore Bob to member; verify delegated agent/mcp with viewer cap or wrong workspace still cannot bypass
  await store.updateMemberRoleAsync(ada.id, workspace.id, bob.id, 'member')
  await auth.setActorScopeAsync(workspace.id, 'mcp', 'cred-ro', bob.id, { maxRole: 'viewer' })
  await assert.rejects(
    () =>
      auth.setInheritanceModeAsync(
        { type: 'mcp', accountId: bob.id, delegatedBy: bob.id, workspaceId: workspace.id, credentialId: 'cred-ro' },
        page('p-child'),
        'inherit',
      ),
    /INSUFFICIENT_PERMISSION/,
  )
  await assert.rejects(
    () =>
      auth.setInheritanceModeAsync(
        { type: 'account', accountId: bob.id, workspaceId: 'ws-other' },
        page('p-child'),
        'inherit',
      ),
    /WRONG_WORKSPACE/,
  )
  await assert.rejects(
    () =>
      runWithAccount(bob.id, () =>
        runWithRequestWorkspace(workspace.id, () =>
          runWithActorContext({ type: 'mcp', actorId: 'cred-ro', delegatedBy: bob.id }, () =>
            auth.grantAsync(bob.id, page('p-child'), 'account', cara.id, 'editor'),
          ),
        ),
      ),
    /INSUFFICIENT_PERMISSION/,
  )

  // Normal member owner Bob succeeds
  await auth.setInheritanceModeAsync(actor(bob.id), page('p-child'), 'inherit')
  assert.equal((await auth.inheritanceInfoAsync(page('p-child'))).mode, 'inherit')
})
