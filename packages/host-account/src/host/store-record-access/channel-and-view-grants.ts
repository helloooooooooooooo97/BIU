import { ROLE_RANK, type ResourceRole } from '../authorization.ts'
import type { StoreCore } from '../store-core.ts'
import type { GrantableChannelSummary } from './types.ts'

export async function channelBatchParticipantsAsync(
  core: StoreCore,
  workspaceId: string,
  channelId: string,
): Promise<{ accountIds: string[]; agentIds: string[] }> {
  if (!workspaceId || !channelId) return { accountIds: [], agentIds: [] }
  try {
    const wsSql = core.workspaceSql(workspaceId)
    const channel = await wsSql.queryOne<{ id: string; access_mode?: string }>(
      `SELECT id, access_mode FROM channels WHERE id = ? AND workspace_id = ? LIMIT 1`,
      [channelId, workspaceId],
    )
    if (!channel) return { accountIds: [], agentIds: [] }
    const rows = await wsSql.query<{ member_type: string; member_id: string }>(
      `SELECT member_type, member_id FROM channel_members WHERE channel_id = ?`,
      [channelId],
    )
    const accountIds = new Set<string>()
    const agentIds = new Set<string>()
    for (const row of rows) {
      const cleanId = String(row.member_id ?? '').trim()
      if (!cleanId) continue
      if (row.member_type === 'agent') agentIds.add(cleanId)
      else if (row.member_type === 'account' && (await core.isMemberAsync(cleanId, workspaceId))) {
        accountIds.add(cleanId)
      }
    }
    if (channel.access_mode === 'workspace') {
      const internal = await core.sql.query<{ account_id: string }>(
        `SELECT account_id FROM workspace_members
         WHERE workspace_id = ? AND COALESCE(member_kind, 'member') = 'member'`,
        [workspaceId],
      )
      for (const row of internal) {
        const cleanId = String(row.account_id ?? '').trim()
        if (cleanId) accountIds.add(cleanId)
      }
    }
    return { accountIds: [...accountIds], agentIds: [...agentIds] }
  } catch {
    return { accountIds: [], agentIds: [] }
  }
}

export async function listGrantableChannelsAsync(
  core: StoreCore,
  actorId: string,
  workspaceId: string,
): Promise<GrantableChannelSummary[]> {
  if (!workspaceId || !actorId) return []
  try {
    const wsSql = core.workspaceSql(workspaceId)
    const [memberRow, wsMemberRows, grantRows] = await Promise.all([
      core.sql.queryOne<{ role?: string }>(
        `SELECT role FROM workspace_members WHERE workspace_id = ? AND account_id = ? LIMIT 1`,
        [workspaceId, actorId],
      ),
      core.sql.query<{ account_id: string }>(
        `SELECT account_id FROM workspace_members WHERE workspace_id = ?`,
        [workspaceId],
      ),
      core.sql.query<{ subject_id: string; cnt: number }>(
        `SELECT subject_id, COUNT(*) AS cnt FROM record_grants
         WHERE workspace_id = ? AND subject_type = 'channel'
         GROUP BY subject_id`,
        [workspaceId],
      ),
    ])
    const isWsAdmin = memberRow?.role === 'owner' || memberRow?.role === 'admin'
    const wsMemberIds = new Set(wsMemberRows.map((r) => r.account_id))
    const grantCounts = new Map<string, number>()
    for (const g of grantRows) grantCounts.set(g.subject_id, Number(g.cnt ?? 0))

    const rows = await wsSql.query<{ id: string; name: string; access_mode: string }>(
      `SELECT c.id, c.name, c.access_mode
       FROM channels c
       WHERE c.workspace_id = ?
         AND COALESCE(c.kind, 'channel') != 'dm'
         AND (
           ? = 1
           OR c.access_mode = 'workspace'
           OR EXISTS (
             SELECT 1 FROM channel_members cm2
             WHERE cm2.channel_id = c.id AND cm2.member_type = 'account' AND cm2.member_id = ?
           )
         )
       ORDER BY c.updated_at DESC, c.created_at DESC
       LIMIT 200`,
      [workspaceId, isWsAdmin ? 1 : 0, actorId],
    )
    if (rows.length === 0) return []
    const channelIds = rows.map((r) => r.id)
    const placeholders = channelIds.map(() => '?').join(', ')
    const cmRows = await wsSql.query<{ channel_id: string; member_id: string }>(
      `SELECT channel_id, member_id FROM channel_members
       WHERE channel_id IN (${placeholders}) AND member_type = 'account'`,
      channelIds,
    )
    const memberCounts = new Map<string, number>()
    for (const cm of cmRows) {
      if (!wsMemberIds.has(cm.member_id)) continue
      memberCounts.set(cm.channel_id, (memberCounts.get(cm.channel_id) ?? 0) + 1)
    }
    return rows.map((r) => ({
      id: r.id,
      name: String(r.name || r.id).trim(),
      memberCount: memberCounts.get(r.id) ?? 0,
      accessMode: r.access_mode === 'workspace' ? 'workspace' : 'private',
      grantCount: grantCounts.get(r.id) ?? 0,
    }))
  } catch {
    return []
  }
}

export async function cleanupChannelGrantsAsync(
  core: StoreCore,
  workspaceId: string,
  channelId: string,
): Promise<number> {
  if (!channelId) return 0
  const removed = workspaceId
    ? await core.sql.execute(
        `DELETE FROM record_grants
         WHERE workspace_id = ? AND subject_type = 'channel' AND subject_id = ?`,
        [workspaceId, channelId],
      )
    : await core.sql.execute(
        `DELETE FROM record_grants
         WHERE subject_type = 'channel' AND subject_id = ?`,
        [channelId],
      )
  if (workspaceId) core.authorization.invalidateWorkspace(workspaceId)
  else core.authorization.invalidateAll()
  return Number(removed.changes ?? 0)
}

export async function memberViewGrantCountAsync(
  core: StoreCore,
  workspaceId: string,
  viewId: string,
): Promise<number> {
  if (!workspaceId || !viewId) return 0
  const row = await core.sql.queryOne<{ cnt?: number }>(
    `SELECT COUNT(*) AS cnt FROM record_grants
     WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
    [workspaceId, viewId],
  )
  return Number(row?.cnt ?? 0)
}

export async function memberViewGrantCountsAsync(core: StoreCore, workspaceId: string): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!workspaceId) return out
  const rows = await core.sql.query<{ subject_id: string; cnt: number }>(
    `SELECT subject_id, COUNT(*) AS cnt FROM record_grants
     WHERE workspace_id = ? AND subject_type = 'member_view'
     GROUP BY subject_id`,
    [workspaceId],
  )
  for (const row of rows) {
    if (row.subject_id) out.set(row.subject_id, Number(row.cnt ?? 0))
  }
  return out
}

export async function freezeMemberViewGrantsAsync(
  core: StoreCore,
  actorId: string,
  workspaceId: string,
  viewId: string,
  memberIds: string[],
  now = Date.now(),
): Promise<{ frozenRecords: number; expandedGrants: number }> {
  await core.requireManagerAsync(actorId, workspaceId)
  const normalizedViewId = viewId.trim()
  if (!normalizedViewId) return { frozenRecords: 0, expandedGrants: 0 }
  const refs = await core.sql.query<{
    collection: string
    record_id: string
    role: ResourceRole
    granted_by: string
  }>(
    `SELECT collection, record_id, role, granted_by
     FROM record_grants
     WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
    [workspaceId, normalizedViewId],
  )
  if (!refs.length) return { frozenRecords: 0, expandedGrants: 0 }
  const uniqueMembers = [...new Set(memberIds.map((m) => m.trim()).filter(Boolean))]
  let expandedGrants = 0
  await core.sql.transaction(async (tx) => {
    for (const ref of refs) {
      const ownerRow = await tx.queryOne<{ owner_account_id?: string }>(
        `SELECT owner_account_id FROM resource_policies
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
        [workspaceId, ref.collection, ref.record_id],
      )
      for (const memberId of uniqueMembers) {
        if (ownerRow?.owner_account_id && memberId === ownerRow.owner_account_id) continue
        const existing = await tx.queryOne<{ role: string }>(
          `SELECT role FROM record_grants
           WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'account' AND subject_id = ?`,
          [workspaceId, ref.collection, ref.record_id, memberId],
        )
        if (!existing) {
          await tx.execute(
            `INSERT INTO record_grants
              (workspace_id, collection, record_id, subject_type, subject_id, role, granted_by, created_at)
             VALUES (?, ?, ?, 'account', ?, ?, ?, ?)`,
            [workspaceId, ref.collection, ref.record_id, memberId, ref.role, actorId, now],
          )
          expandedGrants += 1
        } else if ((ROLE_RANK[ref.role] ?? 0) > (ROLE_RANK[existing.role as ResourceRole] ?? 0)) {
          await tx.execute(
            `UPDATE record_grants SET role = ?, granted_by = ?, created_at = ?
             WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'account' AND subject_id = ?`,
            [ref.role, actorId, now, workspaceId, ref.collection, ref.record_id, memberId],
          )
          expandedGrants += 1
        }
      }
    }
    await tx.execute(
      `DELETE FROM record_grants
       WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
      [workspaceId, normalizedViewId],
    )
  })
  core.authorization.invalidateWorkspace(workspaceId)
  return { frozenRecords: refs.length, expandedGrants }
}

export async function revokeAllMemberViewGrantsAsync(
  core: StoreCore,
  actorId: string,
  workspaceId: string,
  viewId: string,
): Promise<{ revokedRecords: number }> {
  await core.requireManagerAsync(actorId, workspaceId)
  const normalizedViewId = viewId.trim()
  if (!normalizedViewId) return { revokedRecords: 0 }
  const res = await core.sql.execute(
    `DELETE FROM record_grants
     WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
    [workspaceId, normalizedViewId],
  )
  core.authorization.invalidateWorkspace(workspaceId)
  return { revokedRecords: Number(res.changes) }
}
