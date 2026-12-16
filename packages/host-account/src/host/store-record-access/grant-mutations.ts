import type { ResourceRole } from '../authorization.ts'
import type { StoreCore } from '../store-core.ts'
import { CollabError } from '../store-types.ts'
import { accessRowsAsync, assertShareableCollection, channelNameAsync } from './helpers.ts'
import type { RecordAccessDeps } from './types.ts'

export async function shareWithEmailAsync(
  core: StoreCore,
  actorId: string,
  collection: string,
  recordId: string,
  email: string,
  role: ResourceRole = 'editor',
  collaboratorKind: 'internal' | 'external' = 'external',
  now = Date.now(),
) {
  const workspaceId = await core.activeWorkspaceIdAsync()
  if (!workspaceId) throw new CollabError('没有工作区', 400)
  await core.requireMemberAsync(actorId, workspaceId)
  const target = core.resolveRecordTarget(collection, recordId)
  assertShareableCollection(target.collection)
  if (collaboratorKind === 'external') {
    await core.assertExternalShareAllowedAsync(workspaceId, target.collection)
  }
  const effectiveRole: ResourceRole =
    target.collection === '/agents' ? await core.validateAgentShareRoleAsync(workspaceId, role, collaboratorKind) : role
  const owned = await core.sql.queryOne<{ ok: number }>(
    'SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?',
    [workspaceId, target.collection, target.recordId],
  )
  if (!owned) throw new CollabError('记录不在这个工作区', 404)
  const normalized = email.trim().toLowerCase()
  if (!normalized) throw new CollabError('邮箱不能为空', 400)
  const account = await core.sql.queryOne<{ id: string }>('SELECT id FROM accounts WHERE email = ?', [normalized])
  if (!account) throw new CollabError('没有这个邮箱，对方需要先注册', 404)
  const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
  const decision = await core.authorization.authorizeAsync(
    { type: 'account', accountId: actorId, workspaceId },
    'resource:share',
    resource,
  )
  if (!decision.allowed) throw new CollabError('没有权限', 403)
  const membership = await core.sql.queryOne<{ member_kind: string }>(
    'SELECT member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?',
    [workspaceId, account.id],
  )
  if (collaboratorKind === 'internal') {
    if (membership?.member_kind !== 'member') {
      throw new CollabError('内部协作者必须先加入当前空间', 409)
    }
  } else {
    if (membership?.member_kind === 'member') {
      throw new CollabError('这个账号已经是内部空间成员', 409)
    }
    if (membership?.member_kind === 'guest') {
      throw new CollabError('临时访客不能转为外部协作者', 409)
    }
    await core.sql.execute(
      `INSERT INTO workspace_members (workspace_id, account_id, role, member_kind, created_at)
       VALUES (?, ?, 'member', 'external', ?)
       ON CONFLICT(workspace_id, account_id) DO NOTHING`,
      [workspaceId, account.id, now],
    )
    core.invalidateMemberCache(workspaceId, account.id)
  }
  await core.authorization.grantAsync(actorId, resource, 'account', account.id, effectiveRole, now)
  core.recordActivity({
    workspaceId,
    actorId,
    category: 'access',
    action: 'access.grant',
    collection: target.collection,
    recordId: target.recordId,
    detail: `授权给 ${normalized}（${effectiveRole}）`,
    now,
  })
  return accessRowsAsync(core, workspaceId, target.collection, target.recordId)
}

export async function shareWithAccountAsync(
  core: StoreCore,
  actorId: string,
  collection: string,
  recordId: string,
  targetAccountId: string,
  role: ResourceRole = 'editor',
  now = Date.now(),
) {
  const workspaceId = await core.activeWorkspaceIdAsync()
  if (!workspaceId) throw new CollabError('没有工作区', 400)
  await core.requireMemberAsync(actorId, workspaceId)
  const normalizedId = targetAccountId.trim()
  if (!normalizedId) throw new CollabError('目标账号不能为空', 400)
  if (normalizedId === actorId) throw new CollabError('无需给自己重复授权', 400)
  const target = core.resolveRecordTarget(collection, recordId)
  assertShareableCollection(target.collection)
  const [owned, account, membership] = await Promise.all([
    core.sql.queryOne<{ ok: number }>(
      'SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?',
      [workspaceId, target.collection, target.recordId],
    ),
    core.sql.queryOne<{ id: string; email?: string; name?: string }>(
      'SELECT id, email, name FROM accounts WHERE id = ?',
      [normalizedId],
    ),
    core.sql.queryOne<{ member_kind: string }>(
      'SELECT member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?',
      [workspaceId, normalizedId],
    ),
  ])
  if (!owned) throw new CollabError('记录不在这个工作区', 404)
  if (!account) throw new CollabError('目标账号不存在', 404)
  if (!membership || membership.member_kind === 'guest') {
    throw new CollabError('对方不是当前空间的成员或外部协作者', 409)
  }
  const collabKind: 'internal' | 'external' = membership.member_kind === 'member' ? 'internal' : 'external'
  if (collabKind === 'external') {
    await core.assertExternalShareAllowedAsync(workspaceId, target.collection)
  }
  const effectiveRole: ResourceRole =
    target.collection === '/agents' ? await core.validateAgentShareRoleAsync(workspaceId, role, collabKind) : role
  const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
  const decision = await core.authorization.authorizeAsync(
    { type: 'account', accountId: actorId, workspaceId },
    'resource:share',
    resource,
  )
  if (!decision.allowed) throw new CollabError('没有权限', 403)
  await core.authorization.grantAsync(actorId, resource, 'account', account.id, effectiveRole, now)
  core.recordActivity({
    workspaceId,
    actorId,
    category: 'access',
    action: 'access.grant',
    collection: target.collection,
    recordId: target.recordId,
    detail: `授权给 ${account.name || account.email || account.id}（${effectiveRole}）`,
    now,
  })
  return accessRowsAsync(core, workspaceId, target.collection, target.recordId)
}

export async function revokeRecordGrantAsync(
  core: StoreCore,
  deps: RecordAccessDeps,
  actorId: string,
  collection: string,
  recordId: string,
  subjectType: 'account' | 'member_view' | 'channel',
  subjectId: string,
) {
  const workspaceId = await core.activeWorkspaceIdAsync()
  if (!workspaceId) throw new CollabError('没有工作区', 400)
  const target = core.resolveRecordTarget(collection, recordId)
  const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
  const decision = await core.authorization.authorizeAsync(
    { type: 'account', accountId: actorId, workspaceId },
    'resource:manage-permissions',
    resource,
  )
  if (!decision.allowed) throw new CollabError('没有权限', 403)
  const policy = await core.sql.queryOne<{ owner_account_id?: string }>(
    `SELECT owner_account_id FROM resource_policies
     WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
    [workspaceId, target.collection, target.recordId],
  )
  if (subjectType === 'account' && subjectId === policy?.owner_account_id) {
    throw new CollabError('不能移除数据创建者', 400)
  }
  if (subjectType === 'account' && subjectId === actorId) {
    throw new CollabError('不能移除自己的权限', 400)
  }
  const removed = await core.sql.execute(
    `DELETE FROM record_grants
     WHERE workspace_id = ? AND collection = ? AND record_id = ?
       AND subject_type = ? AND subject_id = ?`,
    [workspaceId, target.collection, target.recordId, subjectType, subjectId],
  )
  if (!removed.changes) throw new CollabError('协作者不存在', 404)
  if (subjectType === 'account') {
    await deps.cleanupExternalMembershipAsync?.(workspaceId, subjectId)
  }
  core.authorization.invalidate(workspaceId, target.collection, target.recordId)
  core.recordActivity({
    workspaceId,
    actorId,
    category: 'access',
    action: 'access.revoke',
    collection: target.collection,
    recordId: target.recordId,
    detail: `移除了协作者权限（${subjectType}）`,
  })
  return accessRowsAsync(core, workspaceId, target.collection, target.recordId)
}

export async function grantChannelAsync(
  core: StoreCore,
  actorId: string,
  collection: string,
  recordId: string,
  channelId: string,
  role: ResourceRole,
  now = Date.now(),
) {
  const workspaceId = await core.activeWorkspaceIdAsync()
  if (!workspaceId) throw new CollabError('没有工作区', 400)
  await core.requireMemberAsync(actorId, workspaceId)
  const normalizedChannelId = channelId.trim()
  if (!normalizedChannelId) throw new CollabError('聊天组不能为空', 400)
  const target = core.resolveRecordTarget(collection, recordId)
  assertShareableCollection(target.collection)
  const effectiveRole: ResourceRole =
    target.collection === '/agents' ? await core.validateAgentShareRoleAsync(workspaceId, role, 'internal') : role
  const owned = await core.sql.queryOne<{ ok: number }>(
    'SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?',
    [workspaceId, target.collection, target.recordId],
  )
  if (!owned) throw new CollabError('记录不在这个工作区', 404)
  try {
    await core.authorization.grantAsync(
      actorId,
      { type: 'record', workspaceId, collection: target.collection, recordId: target.recordId },
      'channel',
      normalizedChannelId,
      effectiveRole,
      now,
    )
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (msg.includes('INVALID_CHANNEL_SUBJECT')) {
      throw new CollabError('仅支持授权给当前空间内可见的群聊', 400)
    }
    if (msg.includes('permission denied')) throw new CollabError('没有权限', 403)
    throw new CollabError(msg, 400)
  }
  const chName = await channelNameAsync(core, workspaceId, normalizedChannelId)
  core.recordActivity({
    workspaceId,
    actorId,
    category: 'access',
    action: 'access.grant',
    collection: target.collection,
    recordId: target.recordId,
    detail: `授权给聊天组「${chName}」（${effectiveRole}）`,
    now,
  })
  return accessRowsAsync(core, workspaceId, target.collection, target.recordId)
}

export async function grantMemberViewAsync(
  core: StoreCore,
  actorId: string,
  collection: string,
  recordId: string,
  viewId: string,
  role: ResourceRole,
  now = Date.now(),
) {
  const workspaceId = await core.activeWorkspaceIdAsync()
  if (!workspaceId) throw new CollabError('没有工作区', 400)
  await core.requireMemberAsync(actorId, workspaceId)
  const normalizedViewId = viewId.trim()
  if (!normalizedViewId) throw new CollabError('成员视图不能为空', 400)
  const target = core.resolveRecordTarget(collection, recordId)
  assertShareableCollection(target.collection)
  const effectiveRole: ResourceRole =
    target.collection === '/agents' ? await core.validateAgentShareRoleAsync(workspaceId, role, 'internal') : role
  const owned = await core.sql.queryOne<{ ok: number }>(
    'SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?',
    [workspaceId, target.collection, target.recordId],
  )
  if (!owned) throw new CollabError('记录不在这个工作区', 404)
  try {
    await core.authorization.grantAsync(
      actorId,
      { type: 'record', workspaceId, collection: target.collection, recordId: target.recordId },
      'member_view',
      normalizedViewId,
      effectiveRole,
      now,
    )
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (msg.includes('LOCKED_MEMBER_VIEW_REQUIRED')) {
      throw new CollabError('只有管理员锁定的成员视图可以作为动态组授权', 400)
    }
    if (msg.includes('permission denied')) throw new CollabError('没有权限', 403)
    throw new CollabError(msg, 400)
  }
  core.recordActivity({
    workspaceId,
    actorId,
    category: 'access',
    action: 'access.grant',
    collection: target.collection,
    recordId: target.recordId,
    detail: `授权给锁定成员视图 ${normalizedViewId}（${role}）`,
    now,
  })
  return accessRowsAsync(core, workspaceId, target.collection, target.recordId)
}
