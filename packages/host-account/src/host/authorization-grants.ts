import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import {
  collectionScanKey,
  maxRole,
  normalizeStoredAccessMode,
  POLICY_SELECT,
  type AccessMode,
  type CollectionScan,
  type GrantSubjectType,
  type MembershipPair,
  type PolicyRow,
  type RecordResourceRef,
  type ResourcePolicyInput,
  type ResourceRole,
  type ScanGrant,
  type WorkspaceRole,
} from './authorization-types.ts'


export function scanGrantsForRecord(scan: CollectionScan, recordId: string): ScanGrant[] {
  return (scan.grants.get(recordId) ?? []).filter((row) => {
    if (row.subject_type === 'account') return row.subject_id === scan.accountId
    if (row.subject_type === 'member_view') return scan.matchedMemberViews.has(row.subject_id)
    if (row.subject_type === 'channel') return scan.matchedChannels.has(row.subject_id)
    return false
  })
}

export async function readMemberRowAsync(
  sql: SqlDriverPort | SqlTx,
  accountId: string,
  workspaceId: string,
): Promise<MembershipPair> {
  const row = await sql.queryOne<{ role?: string; member_kind?: string }>(
    'SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?',
    [workspaceId, accountId],
  )
  const role: WorkspaceRole | null =
    row?.role === 'owner' || row?.role === 'admin' || row?.role === 'member' || row?.role === 'viewer'
      ? row.role
      : null
  const kind: 'member' | 'external' | 'guest' =
    row?.member_kind === 'external' || row?.member_kind === 'guest' ? row.member_kind : 'member'
  return { role, kind }
}

export async function matchesChannelRowAsync(
  sql: SqlDriverPort,
  workspaceId: string,
  channelId: string,
  accountId: string,
  channelSql: SqlDriverPort = sql,
  skipWorkspaceMemberCheck = false,
): Promise<boolean> {
  if (!workspaceId || !channelId || !accountId) return false
  try {
    if (!skipWorkspaceMemberCheck) {
      const wsMember = await sql.queryOne<{ ok?: number }>(
        'SELECT 1 AS ok FROM workspace_members WHERE workspace_id = ? AND account_id = ? LIMIT 1',
        [workspaceId, accountId],
      )
      if (!wsMember?.ok) return false
    }
    const row = await channelSql.queryOne<{ ok?: number }>(
      `SELECT 1 AS ok
       FROM channels c
       JOIN channel_members cm ON cm.channel_id = c.id
       WHERE c.id = ?
         AND c.workspace_id = ?
         AND COALESCE(c.kind, 'channel') != 'dm'
         AND cm.member_type = 'account'
         AND cm.member_id = ?
       LIMIT 1`,
      [channelId, workspaceId, accountId],
    )
    return Boolean(row?.ok)
  } catch {
    return false
  }
}

export async function isGrantableChannelRowAsync(
  sql: SqlDriverPort,
  workspaceId: string,
  channelId: string,
  actorId: string,
  membershipOfAsync: (accountId: string, workspaceId: string) => Promise<WorkspaceRole | null>,
  channelSql: SqlDriverPort = sql,
): Promise<boolean> {
  if (!workspaceId || !channelId || !actorId) return false
  try {
    const ch = await channelSql.queryOne<{ id?: string; access_mode?: string; kind?: string }>(
      `SELECT id, access_mode, kind FROM channels
       WHERE id = ? AND workspace_id = ? LIMIT 1`,
      [channelId, workspaceId],
    )
    if (!ch || ch.kind === 'dm') return false
    if (ch.access_mode === 'workspace') return true
    const wsRole = await membershipOfAsync(actorId, workspaceId)
    if (wsRole === 'owner' || wsRole === 'admin') return true
    return matchesChannelRowAsync(sql, workspaceId, channelId, actorId, channelSql)
  } catch {
    return false
  }
}

export async function loadCollectionScanAsync(
  sql: SqlDriverPort,
  workspaceId: string,
  collection: string,
  accountId: string,
  matchers: {
    matchesMemberViewAsync: (workspaceId: string, viewId: string, accountId: string) => Promise<boolean>
    matchesChannelAsync: (workspaceId: string, channelId: string, accountId: string) => Promise<boolean>
    getMembershipPairAsync?: (accountId: string, workspaceId: string) => Promise<MembershipPair>
  },
): Promise<CollectionScan> {
  const [policyRows, grantRows] = await Promise.all([
    sql.query<PolicyRow>(
      `SELECT ${POLICY_SELECT} FROM resource_policies WHERE workspace_id = ? AND collection = ?`,
      [workspaceId, collection],
    ),
    sql.query<ScanGrant & { record_id: string }>(
      `SELECT record_id, subject_type, subject_id, role
       FROM record_grants
       WHERE workspace_id = ? AND collection = ?`,
      [workspaceId, collection],
    ),
  ])
  const policies = new Map<string, PolicyRow>()
  for (const row of policyRows) {
    policies.set(row.record_id, row)
  }
  const grants = new Map<string, ScanGrant[]>()
  const referencedMemberViews = new Set<string>()
  const referencedChannels = new Set<string>()
  for (const row of grantRows) {
    const list = grants.get(row.record_id) ?? []
    list.push({ subject_type: row.subject_type, subject_id: row.subject_id, role: row.role })
    grants.set(row.record_id, list)
    if (row.subject_type === 'member_view' && row.subject_id) {
      referencedMemberViews.add(row.subject_id)
    } else if (row.subject_type === 'channel' && row.subject_id) {
      referencedChannels.add(row.subject_id)
    }
  }
  const matchedMemberViews = new Set<string>()
  for (const viewId of referencedMemberViews) {
    if (await matchers.matchesMemberViewAsync(workspaceId, viewId, accountId)) {
      matchedMemberViews.add(viewId)
    }
  }
  const matchedChannels = new Set<string>()
  for (const channelId of referencedChannels) {
    if (await matchers.matchesChannelAsync(workspaceId, channelId, accountId)) {
      matchedChannels.add(channelId)
    }
  }
  const memberRow = matchers.getMembershipPairAsync
    ? await matchers.getMembershipPairAsync(accountId, workspaceId)
    : await readMemberRowAsync(sql, accountId, workspaceId)
  return {
    refs: 1,
    hydrated: true,
    workspaceId,
    collection,
    accountId,
    policies,
    grants,
    matchedMemberViews,
    matchedChannels,
    membership: memberRow.role,
    membershipKind: memberRow.kind,
    effectiveRoleCache: new Map(),
  }
}

export async function queryDirectGrantsRowsAsync(
  sql: SqlDriverPort,
  accountId: string,
  resource: RecordResourceRef,
  matchers: {
    matchesMemberViewAsync: (workspaceId: string, viewId: string, accountId: string) => Promise<boolean>
    matchesChannelAsync: (workspaceId: string, channelId: string, accountId: string) => Promise<boolean>
  },
): Promise<ScanGrant[]> {
  const rows = await sql.query<ScanGrant>(
    `SELECT g.subject_type, g.subject_id, g.role
     FROM record_grants g
     WHERE g.workspace_id = ? AND g.collection = ? AND g.record_id = ?
       AND (
         (g.subject_type = 'account' AND g.subject_id = ?)
         OR g.subject_type = 'member_view'
         OR g.subject_type = 'channel'
       )`,
    [resource.workspaceId, resource.collection, resource.recordId, accountId],
  )
  if (!rows.some((row) => row.subject_type === 'member_view' || row.subject_type === 'channel')) return rows
  const out: ScanGrant[] = []
  for (const row of rows) {
    if (row.subject_type === 'member_view') {
      if (await matchers.matchesMemberViewAsync(resource.workspaceId, row.subject_id, accountId)) out.push(row)
    } else if (row.subject_type === 'channel') {
      if (await matchers.matchesChannelAsync(resource.workspaceId, row.subject_id, accountId)) out.push(row)
    } else {
      out.push(row)
    }
  }
  return out
}

export async function resolveDirectRoleAsync(
  sql: SqlDriverPort,
  scans: Map<string, CollectionScan>,
  accountId: string,
  resource: RecordResourceRef,
  matchers: {
    matchesMemberViewAsync: (workspaceId: string, viewId: string, accountId: string) => Promise<boolean>
    matchesChannelAsync: (workspaceId: string, channelId: string, accountId: string) => Promise<boolean>
  },
) {
  const scan = scans.get(collectionScanKey(resource.workspaceId, resource.collection, accountId))
  const matched =
    scan && scan.hydrated !== false
      ? scanGrantsForRecord(scan, resource.recordId)
      : await queryDirectGrantsRowsAsync(sql, accountId, resource, matchers)
  const role = maxRole(matched.map((row) => row.role))
  if (!role) return null
  const source = matched.some((row) => row.subject_type === 'account' && row.role === role)
    ? 'direct-grant'
    : matched.some((row) => row.subject_type === 'member_view' && row.role === role)
      ? 'member-view-grant'
      : 'channel-grant'
  return { effectiveRole: role, source } as const
}

export async function insertResourcePolicyAsync(
  sql: SqlDriverPort | SqlTx,
  accountId: string,
  resource: RecordResourceRef,
  input: ResourcePolicyInput,
  now: number,
): Promise<boolean> {
  const parentRecordId = input.parentRecordId?.trim() ?? ''
  const parentCollection = parentRecordId ? (input.parentCollection?.trim() || resource.collection) : ''
  const accessMode: AccessMode = input.accessMode ?? (parentRecordId ? 'inherit' : 'private')
  const memberDefaultRole: 'viewer' | 'editor' =
    input.memberDefaultRole ?? (accessMode === 'members' ? 'editor' : 'viewer')
  const inserted = await sql.execute(
    `INSERT INTO resource_policies
      (workspace_id, collection, record_id, owner_account_id, access_mode,
       member_default_role, parent_collection, parent_record_id, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, collection, record_id) DO NOTHING`,
    [
      resource.workspaceId,
      resource.collection,
      resource.recordId,
      accountId,
      accessMode,
      memberDefaultRole,
      parentCollection,
      parentRecordId,
      accountId,
      now,
    ],
  )
  return Number(inserted.changes) > 0
}

export async function upsertRecordGrantRowAsync(
  sql: SqlDriverPort | SqlTx,
  actorId: string,
  resource: RecordResourceRef,
  subjectType: GrantSubjectType,
  subjectId: string,
  role: ResourceRole,
  now: number,
): Promise<boolean> {
  const written = await sql.execute(
    `INSERT INTO record_grants
      (workspace_id, collection, record_id, subject_type, subject_id, role, granted_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, collection, record_id, subject_type, subject_id)
     DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, created_at = excluded.created_at
     WHERE record_grants.role != excluded.role OR record_grants.granted_by != excluded.granted_by`,
    [
      resource.workspaceId,
      resource.collection,
      resource.recordId,
      subjectType,
      subjectId,
      role,
      actorId,
      now,
    ],
  )
  return Number(written.changes) > 0
}

export async function detachPurgedParentRowsAsync(
  sql: SqlDriverPort,
  workspaceId: string,
  parentCollection: string,
  parentRecordIds: string[],
  effectiveAccessModeAsync: (resource: RecordResourceRef) => Promise<'members' | 'private'>,
  dropScans: (workspaceId: string, collection: string) => void,
): Promise<number> {
  const cleanWs = String(workspaceId ?? '').trim()
  const cleanCol = String(parentCollection ?? '').trim()
  const targets = [...new Set(parentRecordIds.map((id) => String(id ?? '').trim()).filter(Boolean))]
  if (!cleanWs || !cleanCol || !targets.length) return 0
  const touchedCollections = new Set<string>()
  let count = 0
  for (const parentId of targets) {
    const kids = await sql.query<{ collection: string; record_id: string; access_mode: string }>(
      `SELECT collection, record_id, access_mode
       FROM resource_policies
       WHERE workspace_id = ? AND parent_collection = ? AND parent_record_id = ?`,
      [cleanWs, cleanCol, parentId],
    )
    for (const kid of kids) {
      const mode = normalizeStoredAccessMode(kid.access_mode)
      const nextMode: AccessMode =
        mode === 'inherit'
          ? await effectiveAccessModeAsync({
              type: 'record',
              workspaceId: cleanWs,
              collection: kid.collection,
              recordId: kid.record_id,
            })
          : mode
      await sql.execute(
        `UPDATE resource_policies
         SET parent_collection = '', parent_record_id = '', access_mode = ?
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
        [nextMode, cleanWs, kid.collection, kid.record_id],
      )
      touchedCollections.add(kid.collection)
      count += 1
    }
  }
  for (const col of touchedCollections) dropScans(cleanWs, col)
  return count
}
