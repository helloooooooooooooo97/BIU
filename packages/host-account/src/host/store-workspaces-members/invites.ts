import { createHash, randomBytes } from 'node:crypto'
import type { SqlTx } from '@biu/host-runtime/ports'
import type { ResourceRole, WorkspaceRole } from '../authorization.ts'
import type { StoreCore } from '../store-core.ts'
import { CollabError, id, inviteToken, tokenHash } from '../store-types.ts'

async function validInviteAsync(core: StoreCore, token: string, kind: 'workspace' | 'guest', now: number) {
  const normalized = token.trim()
  if (!normalized) throw new CollabError('邀请链接无效', 400)
  const row = await core.sql.queryOne<{
    id: string
    workspace_id: string
    kind: string
    role: WorkspaceRole
    collection: string
    record_id: string
    view_id: string
    resource_role: ResourceRole
    expires_at: number
    max_uses: number
    use_count: number
    created_by: string
    revoked_at: number | null
  }>(
    `SELECT id, workspace_id, kind, role, collection, record_id, view_id, resource_role,
            expires_at, max_uses, use_count, created_by, revoked_at
     FROM workspace_invites
     WHERE token_hash = ? AND kind = ?`,
    [tokenHash(normalized), kind],
  )
  if (!row) throw new CollabError('邀请链接无效', 404)
  if (row.revoked_at || Number(row.expires_at) <= now || Number(row.use_count) >= Number(row.max_uses)) {
    throw new CollabError('邀请链接已过期或已使用', 410)
  }
  return row
}

async function useInviteAsync(inviteId: string, tx: SqlTx): Promise<void> {
  const result = await tx.execute(
    'UPDATE workspace_invites SET use_count = use_count + 1 WHERE id = ? AND use_count < max_uses',
    [inviteId],
  )
  if (!result.changes) throw new CollabError('邀请链接已使用', 410)
}

export async function createWorkspaceInviteAsync(
  core: StoreCore,
  actorId: string,
  workspaceId: string,
  role: 'member' | 'viewer' = 'viewer',
  expiresInHours = 168,
  now = Date.now(),
) {
  await core.requireManagerAsync(actorId, workspaceId)
  if (role !== 'member' && role !== 'viewer') throw new CollabError('邀请角色只能是成员或访客', 400)
  const raw = inviteToken()
  const invite = {
    id: id('inv'),
    token: raw,
    workspaceId,
    kind: 'workspace' as const,
    role,
    expiresAt: now + Math.max(1, Math.min(24 * 30, expiresInHours)) * 60 * 60 * 1000,
  }
  await core.sql.execute(
    `INSERT INTO workspace_invites
      (id, token_hash, workspace_id, kind, role, collection, record_id, resource_role,
       expires_at, max_uses, use_count, created_by, created_at)
     VALUES (?, ?, ?, 'workspace', ?, '', '', 'viewer', ?, 1, 0, ?, ?)`,
    [invite.id, tokenHash(raw), workspaceId, role, invite.expiresAt, actorId, now],
  )
  return invite
}

export async function acceptWorkspaceInviteAsync(
  core: StoreCore,
  actorId: string,
  token: string,
  now = Date.now(),
) {
  await core.requireAccountAsync(actorId)
  const guest = await core.sql.queryOne<{ ok?: number }>('SELECT 1 AS ok FROM guest_sessions WHERE account_id = ?', [
    actorId,
  ])
  if (guest) throw new CollabError('临时访客不能加入其他空间', 403)
  const invite = await validInviteAsync(core, token, 'workspace', now)
  try {
    await core.sql.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO workspace_members (workspace_id, account_id, role, member_kind, created_at)
         VALUES (?, ?, ?, 'member', ?)
         ON CONFLICT(workspace_id, account_id) DO UPDATE SET
           role = CASE WHEN workspace_members.member_kind = 'external' AND workspace_members.role != 'owner' THEN excluded.role ELSE workspace_members.role END,
           member_kind = CASE WHEN workspace_members.member_kind = 'external' THEN 'member' ELSE workspace_members.member_kind END`,
        [invite.workspace_id, actorId, invite.role, now],
      )
      await useInviteAsync(invite.id, tx)
      await core.rememberActiveAsync(actorId, invite.workspace_id, tx)
    })
  } catch (error) {
    core.accountActiveWorkspaceCache.delete(actorId)
    core.stateValueCache.delete('active')
    throw error
  }
  core.invalidateMemberCache(invite.workspace_id, actorId)
  core.authorization.invalidateWorkspace(invite.workspace_id)
  return { workspaceId: invite.workspace_id, role: invite.role }
}

export async function createGuestInviteAsync(
  core: StoreCore,
  actorId: string,
  collection: string,
  recordId: string,
  resourceRole: 'viewer' | 'editor' = 'viewer',
  expiresInHours = 24,
  now = Date.now(),
  viewId = '',
) {
  const workspaceId = await core.activeWorkspaceIdAsync()
  if (!workspaceId) throw new CollabError('没有工作区', 400)
  if (viewId.trim()) throw new CollabError('视图不支持独立访客邀请，请使用访问规则分享', 400)
  const targetResource = { type: 'record' as const, workspaceId, ...core.recordKey(collection, recordId) }
  if (targetResource.collection === '/notices') {
    throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
  }
  if (targetResource.collection === '/comments' || targetResource.collection === '/editor-blocks') {
    throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
  }
  await core.assertExternalShareAllowedAsync(workspaceId, targetResource.collection)
  const effectiveResourceRole: 'viewer' | 'editor' =
    targetResource.collection === '/agents' ? 'viewer' : resourceRole
  const decision = await core.authorization.authorizeAsync(
    { type: 'account', accountId: actorId, workspaceId },
    'resource:manage-permissions',
    targetResource,
  )
  if (!decision.allowed) throw new CollabError('没有权限', 403)
  const raw = inviteToken()
  const invite = {
    id: id('inv'),
    token: raw,
    workspaceId,
    kind: 'guest' as const,
    collection: targetResource.collection,
    recordId: targetResource.recordId,
    viewId: '',
    role: effectiveResourceRole,
    expiresAt: now + Math.max(1, Math.min(24 * 30, expiresInHours)) * 60 * 60 * 1000,
  }
  await core.sql.execute(
    `INSERT INTO workspace_invites
      (id, token_hash, workspace_id, kind, role, collection, record_id, view_id, resource_role,
       expires_at, max_uses, use_count, created_by, created_at)
     VALUES (?, ?, ?, 'guest', 'viewer', ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
    [
      invite.id,
      tokenHash(raw),
      workspaceId,
      targetResource.collection,
      targetResource.recordId,
      '',
      effectiveResourceRole,
      invite.expiresAt,
      actorId,
      now,
    ],
  )
  return invite
}

export async function acceptGuestInviteAsync(
  core: StoreCore,
  token: string,
  displayName = '',
  now = Date.now(),
) {
  const invite = await validInviteAsync(core, token, 'guest', now)
  const accountId = id('guest')
  const sessionId = id('gss')
  const accountToken = randomBytes(24).toString('hex')
  const name = displayName.trim().slice(0, 40) || `临时访客-${accountId.slice(-4)}`
  const grantCollection = invite.collection
  const grantRecordId = invite.record_id
  await core.sql.transaction(async (tx) => {
    await tx.execute(
      `INSERT INTO accounts (id, name, token, password_hash, created_at, email, active_workspace_id)
       VALUES (?, ?, ?, '', ?, NULL, ?)`,
      [accountId, name, accountToken, now, invite.workspace_id],
    )
    await tx.execute(
      `INSERT INTO workspace_members
        (workspace_id, account_id, role, member_kind, created_at, display_name)
       VALUES (?, ?, 'viewer', 'guest', ?, ?)`,
      [invite.workspace_id, accountId, now, name],
    )
    await tx.execute(
      `INSERT INTO guest_sessions
        (id, account_id, workspace_id, expires_at, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [sessionId, accountId, invite.workspace_id, invite.expires_at, now, now],
    )
    await tx.execute(
      `INSERT INTO record_grants
        (workspace_id, collection, record_id, subject_type, subject_id, role, granted_by, created_at)
       VALUES (?, ?, ?, 'account', ?, ?, ?, ?)
       ON CONFLICT(workspace_id, collection, record_id, subject_type, subject_id)
       DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, created_at = excluded.created_at`,
      [invite.workspace_id, grantCollection, grantRecordId, accountId, invite.resource_role, invite.created_by, now],
    )
    await useInviteAsync(invite.id, tx)
  })
  core.authorization.invalidate(invite.workspace_id, grantCollection)
  core.invalidateAccountCaches(accountId)
  core.invalidateMemberCache(invite.workspace_id, accountId)
  return {
    id: accountId,
    name,
    email: '',
    token: accountToken,
    workspaceId: invite.workspace_id,
    expiresAt: Number(invite.expires_at),
    collection: invite.collection,
    recordId: invite.record_id,
    viewId: invite.view_id,
  }
}

/** 局域网分享访客：浏览器 localStorage 随机码稳定对应一名访客。 */
export async function rememberLanMemberAsync(
  core: StoreCore,
  workspaceId: string,
  deviceCode: string,
  now = Date.now(),
) {
  const raw = deviceCode.trim().slice(0, 80)
  if (!workspaceId || raw.length < 8 || !/^[0-9a-zA-Z._-]+$/.test(raw)) return null
  const accountId = `lan_${createHash('sha256').update(`lan-member:${raw}`).digest('hex').slice(0, 22)}`
  const name = `局域网 ${accountId.slice(4, 12)}`
  const existing = await core.sql.queryOne<{ expires_at?: number | null; revoked_at?: number | null }>(
    `SELECT gs.expires_at, gs.revoked_at
     FROM workspace_members wm
     JOIN guest_sessions gs ON gs.account_id = wm.account_id AND gs.workspace_id = wm.workspace_id
     WHERE wm.workspace_id = ? AND wm.account_id = ?
     LIMIT 1`,
    [workspaceId, accountId],
  )
  if (existing && !existing.revoked_at && (!existing.expires_at || Number(existing.expires_at) > now)) {
    return { id: accountId, name }
  }
  const token = `lan.${createHash('sha256').update(`lan-token:${raw}`).digest('hex').slice(0, 40)}`
  const sessionId = `gss_${accountId.slice(4)}`
  const expiresAt = now + 400 * 24 * 60 * 60 * 1000
  await core.sql.transaction(async (tx) => {
    await tx.execute(
      `INSERT INTO accounts (id, name, token, password_hash, created_at, email, active_workspace_id)
       VALUES (?, ?, ?, '', ?, NULL, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name`,
      [accountId, name, token, now, workspaceId],
    )
    await tx.execute(
      `INSERT INTO workspace_members (workspace_id, account_id, role, member_kind, created_at, display_name)
       VALUES (?, ?, 'viewer', 'guest', ?, ?)
       ON CONFLICT(workspace_id, account_id) DO UPDATE SET display_name = excluded.display_name`,
      [workspaceId, accountId, now, name],
    )
    await tx.execute(
      `INSERT INTO guest_sessions (id, account_id, workspace_id, expires_at, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET last_seen_at = excluded.last_seen_at, workspace_id = excluded.workspace_id, expires_at = excluded.expires_at, revoked_at = NULL`,
      [sessionId, accountId, workspaceId, expiresAt, now, now],
    )
  })
  core.invalidateAccountCaches(accountId)
  core.invalidateMemberCache(workspaceId, accountId)
  return { id: accountId, name }
}
