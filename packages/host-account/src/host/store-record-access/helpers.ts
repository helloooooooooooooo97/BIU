import type { SqlTx } from '@biu/host-runtime/ports'
import type { StoreCore } from '../store-core.ts'
import { CollabError } from '../store-types.ts'
import type { AccessRowsResult } from './types.ts'

export function assertShareableCollection(collection: string): void {
  if (collection === '/notices') {
    throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
  }
  if (collection === '/comments' || collection === '/editor-blocks') {
    throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
  }
}

export async function channelNameAsync(core: StoreCore, workspaceId: string, channelId: string): Promise<string> {
  try {
    const wsSql = core.workspaceSql(workspaceId)
    const row = await wsSql.queryOne<{ name?: string }>(
      `SELECT name FROM channels WHERE id = ? AND workspace_id = ? LIMIT 1`,
      [channelId, workspaceId],
    )
    if (row?.name && row.name.trim()) return row.name.trim()
  } catch {
    /* ignore */
  }
  return channelId
}

export async function channelMemberCountAsync(
  core: StoreCore,
  workspaceId: string,
  channelId: string,
): Promise<number> {
  try {
    const wsSql = core.workspaceSql(workspaceId)
    const row = await wsSql.queryOne<{ cnt?: number }>(
      `SELECT COUNT(*) AS cnt FROM channel_members WHERE channel_id = ? AND member_type = 'account'`,
      [channelId],
    )
    return Number(row?.cnt ?? 0)
  } catch {
    return 0
  }
}

export async function memberViewNameAsync(core: StoreCore, workspaceId: string, viewId: string): Promise<string> {
  try {
    const wsSql = core.workspaceSql(workspaceId)
    const row = await wsSql.queryOne<{ payload_json?: string }>(
      `SELECT payload_json FROM saved_views
       WHERE (workspace_id = ? OR workspace_id = '') AND collection = '/workspace-members' AND view_id = ?
       ORDER BY CASE WHEN workspace_id = ? THEN 0 ELSE 1 END
       LIMIT 1`,
      [workspaceId, viewId, workspaceId],
    )
    if (row?.payload_json) {
      const parsed = JSON.parse(row.payload_json) as { name?: unknown }
      if (typeof parsed.name === 'string' && parsed.name.trim()) return parsed.name.trim()
    }
  } catch {
    /* ignore */
  }
  return viewId
}

export async function accessRowsAsync(
  core: StoreCore,
  workspaceId: string,
  collection: string,
  recordId: string,
): Promise<AccessRowsResult> {
  const [rows, memberViewRows, channelRows, policy, effectiveMode] = await Promise.all([
    core.sql.query<{
      id: string
      name: string
      avatar: string
      email: string
      role: string
      member_kind: 'member' | 'external' | 'guest'
    }>(
      `SELECT a.id, COALESCE(NULLIF(m.display_name, ''), NULLIF(a.name, ''), NULLIF(a.email, ''), '未设置') AS name,
              COALESCE(m.avatar, '') AS avatar,
              COALESCE(a.email, '') AS email, g.role, m.member_kind
       FROM record_grants g
       JOIN accounts a ON g.subject_type = 'account' AND a.id = g.subject_id
       LEFT JOIN workspace_members m ON m.workspace_id = g.workspace_id AND m.account_id = g.subject_id
       WHERE g.workspace_id = ? AND g.collection = ? AND g.record_id = ? AND g.subject_type = 'account'
       ORDER BY g.created_at`,
      [workspaceId, collection, recordId],
    ),
    core.sql.query<{ id: string; role: string }>(
      `SELECT subject_id AS id, role
       FROM record_grants
       WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'member_view'
       ORDER BY created_at`,
      [workspaceId, collection, recordId],
    ),
    core.sql.query<{ id: string; role: string }>(
      `SELECT subject_id AS id, role
       FROM record_grants
       WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'channel'
       ORDER BY created_at`,
      [workspaceId, collection, recordId],
    ),
    core.sql.queryOne<{ access_mode: string; member_default_role: 'viewer' | 'editor'; owner_account_id: string }>(
      `SELECT access_mode, member_default_role, owner_account_id FROM resource_policies
       WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      [workspaceId, collection, recordId],
    ),
    core.authorization.effectiveAccessModeAsync({
      type: 'record',
      workspaceId,
      collection,
      recordId,
    }),
  ])
  const memberViews = await Promise.all(
    memberViewRows.map(async (row) => ({
      id: row.id,
      name: await memberViewNameAsync(core, workspaceId, row.id),
      role: row.role,
    })),
  )
  const channels = await Promise.all(
    channelRows.map(async (row) => ({
      id: row.id,
      name: await channelNameAsync(core, workspaceId, row.id),
      role: row.role,
      memberCount: await channelMemberCountAsync(core, workspaceId, row.id),
    })),
  )
  const ownerId = policy?.owner_account_id || ''
  const collaboratorCount = rows.filter((row) => row.id !== ownerId).length + memberViews.length + channels.length
  const hasExternalCollaborator = rows.some(
    (row) => row.id !== ownerId && (row.member_kind === 'external' || row.member_kind === 'guest'),
  )
  const scope =
    effectiveMode === 'members'
      ? ('workspace' as const)
      : collaboratorCount > 0
        ? ('shared' as const)
        : ('personal' as const)
  const rawMode = policy?.access_mode
  const accessMode = (rawMode === 'members' || rawMode === 'inherit' ? rawMode : 'private') as
    | 'inherit'
    | 'private'
    | 'members'
  const memberDefaultRole: 'viewer' | 'editor' = policy?.member_default_role === 'editor' ? 'editor' : 'viewer'
  return {
    private: effectiveMode === 'private' && collaboratorCount === 0,
    scope,
    hasExternalCollaborator,
    accessMode,
    memberDefaultRole,
    ownerId,
    people: rows.map(({ member_kind, ...row }) => ({ ...row, memberKind: member_kind })),
    memberViews,
    channels,
  }
}

export async function loadSavedViewIdsForTableAsync(
  core: StoreCore,
  workspaceId: string,
  tableName: string,
): Promise<Set<string> | null> {
  try {
    const wsSql = core.workspaceSql(workspaceId)
    const svRows = await wsSql.query<{ view_id: string }>(
      `SELECT view_id FROM saved_views
       WHERE (workspace_id = ? OR workspace_id = '') AND collection = ?`,
      [workspaceId, `/${tableName}`],
    )
    return svRows.length > 0 ? new Set(svRows.map((r) => String(r.view_id))) : null
  } catch {
    return null
  }
}

export async function countMembersViewsForTableAsync(
  conn: SqlTx | StoreCore['sql'],
  workspaceId: string,
  tablePrefix: string,
  savedViewIds: Set<string> | null,
): Promise<number> {
  if (savedViewIds) {
    const policyRows = await conn.query<{ record_id: string }>(
      `SELECT record_id FROM resource_policies
       WHERE workspace_id = ? AND collection = '/views'
         AND substr(record_id, 1, ?) = ?
         AND access_mode = 'members'`,
      [workspaceId, tablePrefix.length, tablePrefix],
    )
    let count = 0
    for (const p of policyRows) {
      if (savedViewIds.has(p.record_id.slice(tablePrefix.length))) count += 1
    }
    return count
  }
  const row = await conn.queryOne<{ cnt?: number }>(
    `SELECT COUNT(*) AS cnt FROM resource_policies
     WHERE workspace_id = ? AND collection = '/views'
       AND substr(record_id, 1, ?) = ?
       AND access_mode = 'members'`,
    [workspaceId, tablePrefix.length, tablePrefix],
  )
  return Number(row?.cnt ?? 0)
}

export async function assertWorkspaceViewRemainsForPrivatizeAsync(
  core: StoreCore,
  workspaceId: string,
  recordId: string,
  conn: SqlTx | StoreCore['sql'] = core.sql,
): Promise<void> {
  const sep = recordId.indexOf('::')
  if (sep <= 0) return
  const tableName = recordId.slice(0, sep)
  const tablePrefix = `${tableName}::`
  const current = await conn.queryOne<{ access_mode?: string }>(
    `SELECT access_mode FROM resource_policies
     WHERE workspace_id = ? AND collection = '/views' AND record_id = ?`,
    [workspaceId, recordId],
  )
  if (current?.access_mode !== 'members') return

  const savedViewIds = await loadSavedViewIdsForTableAsync(core, workspaceId, tableName)
  const count = await countMembersViewsForTableAsync(conn, workspaceId, tablePrefix, savedViewIds)
  if (count <= 1) {
    throw new CollabError('至少保留一个空间视图', 400)
  }
}
