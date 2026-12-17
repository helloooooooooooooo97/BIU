import type { SqlTx } from '@biu/host-runtime/ports'
import { currentAccountId } from '@biu/host-runtime/data-paths'
import type { WorkspaceRole } from '../authorization.ts'
import type { StoreCore } from '../store-core.ts'
import { CollabError } from '../store-types.ts'
import type { WorkspaceMemberDeps } from './types.ts'

const ONLINE_WINDOW_MS = 5 * 60 * 1000

type MemberActivityRow = {
  id: string
  name: string
  display_name: string
  avatar: string
  email: string
  role: string
  member_kind: 'member' | 'external' | 'guest'
  created_at: number
  auth_seen_at: number
  guest_seen_at: number
  guest_expires_at: number
  activity_at: number
}

const MEMBER_SELECT_COLUMNS = `
  SELECT a.id,
         COALESCE(NULLIF(m.display_name, ''), NULLIF(a.name, ''), NULLIF(a.email, ''), '未设置') AS name,
         COALESCE(NULLIF(m.display_name, ''), NULLIF(a.name, ''), NULLIF(a.email, ''), '') AS display_name,
         COALESCE(m.avatar, '') AS avatar,
         COALESCE(a.email, '') AS email, m.role, m.member_kind, m.created_at,
         COALESCE((
           SELECT MAX(COALESCE(s.last_seen_at, s.created_at, 0))
           FROM auth_sessions s
           WHERE s.account_id = a.id AND s.revoked_at IS NULL
         ), 0) AS auth_seen_at,
         COALESCE((
           SELECT MAX(COALESCE(g.last_seen_at, g.created_at, 0))
           FROM guest_sessions g
           WHERE g.account_id = a.id AND g.workspace_id = m.workspace_id
         ), 0) AS guest_seen_at,
         COALESCE((
           SELECT MAX(g.expires_at)
           FROM guest_sessions g
           WHERE g.account_id = a.id AND g.workspace_id = m.workspace_id AND g.revoked_at IS NULL
         ), 0) AS guest_expires_at,
         COALESCE((
           SELECT MAX(l.updated_at)
           FROM workspace_activity_log l
           WHERE l.workspace_id = m.workspace_id AND l.actor_id = a.id
         ), 0) AS activity_at
  FROM workspace_members m
  JOIN accounts a ON a.id = m.account_id`

function formatMemberSummary(row: MemberActivityRow, now: number) {
  const { auth_seen_at, guest_seen_at, guest_expires_at, activity_at, ...rest } = row
  const createdAt = Number(rest.created_at)
  const last_active_at = Math.max(Number(auth_seen_at), Number(guest_seen_at), Number(activity_at), createdAt)
  const status: 'online' | 'active' | 'expired' =
    rest.member_kind === 'guest' && Number(guest_expires_at) > 0 && Number(guest_expires_at) < now
      ? 'expired'
      : last_active_at > createdAt && now - last_active_at <= ONLINE_WINDOW_MS
        ? 'online'
        : 'active'
  return { ...rest, created_at: createdAt, last_active_at, status }
}

export async function membersAsync(
  core: StoreCore,
  deps: WorkspaceMemberDeps,
  actorId: string,
  workspaceId: string,
  now = Date.now(),
) {
  await core.requireMemberAsync(actorId, workspaceId)
  await deps.flushLastSeenUpdatesAsync?.()
  const rows = await core.sql.query<MemberActivityRow>(
    `${MEMBER_SELECT_COLUMNS}
     WHERE m.workspace_id = ?
     ORDER BY m.created_at`,
    [workspaceId],
  )
  return rows.map((row) => formatMemberSummary(row, now))
}

export async function memberProfileAsync(
  core: StoreCore,
  deps: WorkspaceMemberDeps,
  actorId: string,
  workspaceId: string,
  memberId: string,
  now = Date.now(),
) {
  await core.requireMemberAsync(actorId, workspaceId)
  await deps.flushLastSeenUpdatesAsync?.()
  const row = await core.sql.queryOne<MemberActivityRow>(
    `${MEMBER_SELECT_COLUMNS}
     WHERE m.workspace_id = ? AND m.account_id = ?
     LIMIT 1`,
    [workspaceId, memberId],
  )
  if (!row) return null
  return formatMemberSummary(row, now)
}

export async function currentMembersAsync(core: StoreCore, deps: WorkspaceMemberDeps) {
  const actorId = currentAccountId()
  const workspaceId = await core.activeWorkspaceIdAsync()
  if (!actorId || !workspaceId) return []
  return membersAsync(core, deps, actorId, workspaceId)
}

export async function addMemberAsync(
  core: StoreCore,
  deps: WorkspaceMemberDeps,
  actorId: string,
  workspaceId: string,
  accountId: string,
  now = Date.now(),
) {
  await core.requireManagerAsync(actorId, workspaceId)
  await core.requireAccountAsync(accountId)
  await core.sql.execute(
    `INSERT INTO workspace_members (workspace_id, account_id, role, created_at)
     VALUES (?, ?, 'member', ?)
     ON CONFLICT(workspace_id, account_id) DO UPDATE SET
       role = CASE WHEN workspace_members.member_kind = 'external' AND workspace_members.role != 'owner' THEN 'member' ELSE workspace_members.role END,
       member_kind = CASE WHEN workspace_members.member_kind = 'external' THEN 'member' ELSE workspace_members.member_kind END`,
    [workspaceId, accountId, now],
  )
  core.invalidateMemberCache(workspaceId, accountId)
  core.authorization.invalidateWorkspace(workspaceId)
  return membersAsync(core, deps, actorId, workspaceId)
}

export async function addMemberByEmailAsync(
  core: StoreCore,
  deps: WorkspaceMemberDeps,
  actorId: string,
  workspaceId: string,
  email: string,
  now = Date.now(),
) {
  const normalized = email.trim().toLowerCase()
  if (!normalized) throw new CollabError('邮箱不能为空', 400)
  const row = await core.sql.queryOne<{ id: string }>('SELECT id FROM accounts WHERE email = ?', [normalized])
  if (!row) throw new CollabError('没有这个邮箱，对方需要先注册', 404)
  return addMemberAsync(core, deps, actorId, workspaceId, row.id, now)
}

export async function cleanupMemberChannelsAsync(
  core: StoreCore,
  workspaceId: string,
  accountId: string,
  transferTo?: string,
): Promise<string[]> {
  if (!workspaceId || !accountId) return []
  const wsSql = core.workspaceSql(workspaceId)
  let affected: Array<{ id: string; created_by?: string }>
  try {
    affected = await wsSql.query<{ id: string; created_by?: string }>(
      `SELECT DISTINCT c.id, c.created_by
       FROM channels c
       LEFT JOIN channel_members cm
         ON cm.channel_id = c.id AND cm.member_type = 'account' AND cm.member_id = ?
       WHERE c.workspace_id = ?
         AND COALESCE(c.kind, 'channel') != 'dm'
         AND (cm.member_id IS NOT NULL OR c.created_by = ?)`,
      [accountId, workspaceId, accountId],
    )
  } catch {
    return []
  }
  if (!affected.length) return []

  const removedChannelIds: string[] = []
  for (const ch of affected) {
    const delRes = await wsSql.execute(
      `DELETE FROM channel_members WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
      [ch.id, accountId],
    )
    try {
      await wsSql.execute(`DELETE FROM channel_thread_follows WHERE channel_id = ? AND account_id = ?`, [
        ch.id,
        accountId,
      ])
    } catch {
      /* channel_thread_follows may not exist in older isolated test db */
    }
    let ownerChanged = false
    if (ch.created_by === accountId) {
      const nextMember = await wsSql.queryOne<{ member_id?: string }>(
        `SELECT member_id FROM channel_members
         WHERE channel_id = ? AND member_type = 'account' AND member_id != ?
         ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END ASC, added_at ASC, member_id ASC
         LIMIT 1`,
        [ch.id, accountId],
      )
      if (nextMember?.member_id) {
        await wsSql.execute(`UPDATE channels SET created_by = ? WHERE id = ?`, [nextMember.member_id, ch.id])
        await wsSql.execute(
          `UPDATE channel_members SET role = 'owner' WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
          [ch.id, nextMember.member_id],
        )
        ownerChanged = true
      } else if (transferTo && transferTo !== accountId) {
        await wsSql.execute(`UPDATE channels SET created_by = ? WHERE id = ?`, [transferTo, ch.id])
        ownerChanged = true
      }
    }
    if (Number(delRes.changes ?? 0) > 0 || ownerChanged) {
      removedChannelIds.push(ch.id)
    }
  }
  return removedChannelIds
}

export async function removeMemberAsync(
  core: StoreCore,
  deps: WorkspaceMemberDeps,
  actorId: string,
  workspaceId: string,
  accountId: string,
  options: { transferToAccountId?: string; transferAccessRules?: boolean } = {},
) {
  const actorRole = await core.requireManagerAsync(actorId, workspaceId)
  const target = await core.sql.queryOne<{ role: string; member_kind: string }>(
    'SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?',
    [workspaceId, accountId],
  )
  if (!target) throw new CollabError('成员不存在', 404)
  if (target.role === 'owner') throw new CollabError('不能移除工作区所有者', 400)
  if (actorRole === 'admin' && target.role === 'admin') throw new CollabError('管理员不能移除其他管理员', 403)

  const wsOwnerId = (await core.getWorkspaceOwnerIdAsync(workspaceId))?.trim() || ''
  let transferTo = options.transferToAccountId?.trim() || wsOwnerId || actorId
  if (transferTo === accountId || !(await core.isMemberAsync(transferTo, workspaceId))) {
    transferTo = wsOwnerId && wsOwnerId !== accountId ? wsOwnerId : actorId
  }

  const ownedPolicies = await core.sql.query<{ collection: string; record_id: string; access_mode?: string }>(
    `SELECT collection, record_id, access_mode FROM resource_policies
     WHERE workspace_id = ? AND owner_account_id = ?`,
    [workspaceId, accountId],
  )
  const now = Date.now()
  await core.sql.transaction(async (tx) => {
    if (transferTo && transferTo !== accountId) {
      await tx.execute(
        `UPDATE resource_policies SET owner_account_id = ?
         WHERE workspace_id = ? AND owner_account_id = ?`,
        [transferTo, workspaceId, accountId],
      )
      for (const rec of ownedPolicies) {
        await tx.execute(
          `INSERT INTO record_grants
            (workspace_id, collection, record_id, subject_type, subject_id, role, effect, granted_by, created_at)
           VALUES (?, ?, ?, 'account', ?, 'owner', 'allow', ?, ?)
           ON CONFLICT(workspace_id, collection, record_id, subject_type, subject_id)
           DO UPDATE SET role = 'owner', effect = 'allow', granted_by = excluded.granted_by, created_at = excluded.created_at`,
          [workspaceId, rec.collection, rec.record_id, transferTo, actorId, now],
        )
      }
    }
    await tx.execute(
      `DELETE FROM record_grants WHERE workspace_id = ? AND subject_type = 'account' AND subject_id = ?`,
      [workspaceId, accountId],
    )
    await tx.execute(
      `DELETE FROM plugin_assignments WHERE workspace_id = ? AND subject_type = 'account' AND subject_id = ?`,
      [workspaceId, accountId],
    )
    await tx.execute('DELETE FROM edit_locks WHERE workspace_id = ? AND account_id = ?', [workspaceId, accountId])
    await tx.execute(
      `DELETE FROM session_execution_leases
       WHERE account_id = ?
         AND session_id IN (
           SELECT record_id FROM resource_policies
           WHERE workspace_id = ? AND collection = '/agents'
         )`,
      [accountId, workspaceId],
    )
    await core.authorization.revokeActorScopesByIssuerAsync(workspaceId, accountId, now, tx)
    await tx.execute('DELETE FROM workspace_members WHERE workspace_id = ? AND account_id = ?', [
      workspaceId,
      accountId,
    ])
    if (deps.revokeMcpForMemberAsync) {
      await deps.revokeMcpForMemberAsync(accountId, workspaceId, now, tx)
    }
    if (target.member_kind === 'guest') {
      await tx.execute('DELETE FROM guest_sessions WHERE account_id = ?', [accountId])
      await tx.execute('DELETE FROM accounts WHERE id = ?', [accountId])
    }
  })
  const removedChannelIds = await cleanupMemberChannelsAsync(core, workspaceId, accountId, transferTo)
  core.invalidateMemberCache(workspaceId, accountId)
  core.clearMemberPresence(workspaceId, accountId)
  if (target.member_kind === 'guest') {
    core.invalidateAccountCaches(accountId)
  }
  core.authorization.invalidateWorkspace(workspaceId)
  return {
    id: accountId,
    transferredTo: transferTo,
    transferredRecords: ownedPolicies.length,
    removedChannelIds,
  }
}

export async function updateMemberRoleAsync(
  core: StoreCore,
  deps: WorkspaceMemberDeps,
  actorId: string,
  workspaceId: string,
  accountId: string,
  role: WorkspaceRole,
) {
  await core.requireRoleAsync(actorId, workspaceId, 'owner')
  const target = await core.sql.queryOne<{ role: string; member_kind?: string }>(
    'SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?',
    [workspaceId, accountId],
  )
  if (!target) throw new CollabError('成员不存在', 404)
  if (target.role === 'owner' && role !== 'owner') throw new CollabError('请先把所有者角色转交给其他成员', 400)
  if (role === 'owner' && accountId !== actorId) {
    if (target.member_kind && target.member_kind !== 'member') {
      throw new CollabError('只能将所有者角色转交给空间正式成员', 400)
    }
    await core.sql.transaction(async (tx) => {
      await tx.execute(`UPDATE workspace_members SET role = 'admin' WHERE workspace_id = ? AND account_id = ?`, [
        workspaceId,
        actorId,
      ])
      await tx.execute(
        `UPDATE workspace_members SET role = 'owner', member_kind = 'member' WHERE workspace_id = ? AND account_id = ?`,
        [workspaceId, accountId],
      )
      await tx.execute('UPDATE workspaces SET owner_id = ? WHERE id = ?', [accountId, workspaceId])
    })
    core.invalidateMemberCache(workspaceId, actorId)
    core.invalidateMemberCache(workspaceId, accountId)
    core.authorization.invalidateWorkspace(workspaceId)
    core.setWorkspaceOwnerCache(workspaceId, accountId)
    return (await membersAsync(core, deps, accountId, workspaceId)).find((row) => row.id === accountId)!
  }
  await core.sql.execute('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND account_id = ?', [
    role,
    workspaceId,
    accountId,
  ])
  core.invalidateMemberCache(workspaceId, accountId)
  core.authorization.invalidateWorkspace(workspaceId)
  return (await membersAsync(core, deps, actorId, workspaceId)).find((row) => row.id === accountId)!
}

export async function cleanupExternalMembershipAsync(
  core: StoreCore,
  deps: WorkspaceMemberDeps,
  workspaceId: string,
  accountId: string,
  tx?: SqlTx,
): Promise<void> {
  const conn = tx ?? core.sql
  const membership = await conn.queryOne<{ role?: string; member_kind?: string }>(
    `SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?`,
    [workspaceId, accountId],
  )
  if (membership?.member_kind !== 'external' || membership?.role === 'owner') return
  const [recordGrant, pluginGrant] = await Promise.all([
    conn.queryOne(
      `SELECT 1 AS ok FROM record_grants
       WHERE workspace_id = ? AND subject_type = 'account' AND subject_id = ?
       LIMIT 1`,
      [workspaceId, accountId],
    ),
    conn.queryOne(
      `SELECT 1 AS ok FROM plugin_assignments
       WHERE workspace_id = ? AND subject_type = 'account' AND subject_id = ?
       LIMIT 1`,
      [workspaceId, accountId],
    ),
  ])
  if (recordGrant || pluginGrant) return
  await cleanupMemberChannelsAsync(core, workspaceId, accountId)
  await conn.execute(
    `DELETE FROM workspace_members WHERE workspace_id = ? AND account_id = ? AND member_kind = 'external' AND role != 'owner'`,
    [workspaceId, accountId],
  )
  core.invalidateMemberCache(workspaceId, accountId)
  core.clearMemberPresence(workspaceId, accountId)
  if (deps.revokeMcpForMemberAsync) {
    await deps.revokeMcpForMemberAsync(accountId, workspaceId, Date.now(), tx)
  }
}
