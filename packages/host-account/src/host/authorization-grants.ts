import type { SqliteDbHandle } from '@biu/host-runtime/sqlite-bridge'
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

export function readMemberRow(db: SqliteDbHandle, accountId: string, workspaceId: string): MembershipPair {
  const row = db
    .prepare('SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
    .get(workspaceId, accountId) as { role?: string; member_kind?: string } | undefined
  const role: WorkspaceRole | null =
    row?.role === 'owner' || row?.role === 'admin' || row?.role === 'member' || row?.role === 'viewer'
      ? row.role
      : null
  const kind: 'member' | 'external' | 'guest' =
    row?.member_kind === 'external' || row?.member_kind === 'guest' ? row.member_kind : 'member'
  return { role, kind }
}

/** 动态校验账号当前是否仍在指定群聊中（退群/被移出/群解散或移出空间后立即返回 false）。 */
export function matchesChannelRow(
  db: SqliteDbHandle,
  workspaceId: string,
  channelId: string,
  accountId: string,
  channelDb: SqliteDbHandle = db,
  skipWorkspaceMemberCheck = false,
): boolean {
  if (!workspaceId || !channelId || !accountId) return false
  try {
    // 先校验空间成员资格（控制面 DB），再校验群聊成员资格（空间分片 DB 或同库）
    if (!skipWorkspaceMemberCheck) {
      const wsMember = db
        .prepare('SELECT 1 AS ok FROM workspace_members WHERE workspace_id = ? AND account_id = ? LIMIT 1')
        .get(workspaceId, accountId) as { ok?: number } | undefined
      if (!wsMember?.ok) return false
    }
    const row = channelDb
      .prepare(
        `SELECT 1 AS ok
         FROM channels c
         JOIN channel_members cm ON cm.channel_id = c.id
         WHERE c.id = ?
           AND c.workspace_id = ?
           AND COALESCE(c.kind, 'channel') != 'dm'
           AND cm.member_type = 'account'
           AND cm.member_id = ?
         LIMIT 1`,
      )
      .get(channelId, workspaceId, accountId) as { ok?: number } | undefined
    return Boolean(row?.ok)
  } catch {
    return false
  }
}

/** 校验聊天组是否允许作为动态授权对象：必须同空间、非私聊，且授权人对该群可见（群成员、空间公开群或空间管理员）。 */
export function isGrantableChannelRow(
  db: SqliteDbHandle,
  workspaceId: string,
  channelId: string,
  actorId: string,
  membershipOf: (accountId: string, workspaceId: string) => WorkspaceRole | null,
  channelDb: SqliteDbHandle = db,
): boolean {
  if (!workspaceId || !channelId || !actorId) return false
  try {
    const ch = channelDb
      .prepare(
        `SELECT id, access_mode, kind FROM channels
         WHERE id = ? AND workspace_id = ? LIMIT 1`,
      )
      .get(channelId, workspaceId) as { id?: string; access_mode?: string; kind?: string } | undefined
    if (!ch || ch.kind === 'dm') return false
    if (ch.access_mode === 'workspace') return true
    const wsRole = membershipOf(actorId, workspaceId)
    if (wsRole === 'owner' || wsRole === 'admin') return true
    return matchesChannelRow(db, workspaceId, channelId, actorId, channelDb)
  } catch {
    return false
  }
}

export function loadCollectionScan(
  db: SqliteDbHandle,
  workspaceId: string,
  collection: string,
  accountId: string,
  matchers: {
    matchesMemberView: (workspaceId: string, viewId: string, accountId: string) => boolean
    matchesChannel: (workspaceId: string, channelId: string, accountId: string) => boolean
    getMembershipPair?: (accountId: string, workspaceId: string) => MembershipPair
  },
): CollectionScan {
  const policies = new Map<string, PolicyRow>()
  const policyRows = db
    .prepare(`SELECT ${POLICY_SELECT} FROM resource_policies WHERE workspace_id = ? AND collection = ?`)
    .all(workspaceId, collection) as PolicyRow[]
  for (const row of policyRows) {
    policies.set(row.record_id, row)
  }
  const grants = new Map<string, ScanGrant[]>()
  const referencedMemberViews = new Set<string>()
  const referencedChannels = new Set<string>()
  for (const row of db
    .prepare(
      `SELECT record_id, subject_type, subject_id, role
       FROM record_grants
       WHERE workspace_id = ? AND collection = ?`,
    )
    .all(workspaceId, collection) as Array<ScanGrant & { record_id: string }>) {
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
    if (matchers.matchesMemberView(workspaceId, viewId, accountId)) {
      matchedMemberViews.add(viewId)
    }
  }
  const matchedChannels = new Set<string>()
  for (const channelId of referencedChannels) {
    if (matchers.matchesChannel(workspaceId, channelId, accountId)) {
      matchedChannels.add(channelId)
    }
  }
  const memberRow = matchers.getMembershipPair
    ? matchers.getMembershipPair(accountId, workspaceId)
    : readMemberRow(db, accountId, workspaceId)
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

export function createLazyCollectionScan(
  db: SqliteDbHandle,
  workspaceId: string,
  collection: string,
  accountId: string,
  matchers: {
    matchesMemberView: (workspaceId: string, viewId: string, accountId: string) => boolean
    matchesChannel: (workspaceId: string, channelId: string, accountId: string) => boolean
    getMembershipPair?: (accountId: string, workspaceId: string) => MembershipPair
  },
): CollectionScan {
  const scan: CollectionScan = {
    refs: 1,
    hydrated: false,
    workspaceId,
    collection,
    accountId,
    policies: new Map(),
    grants: new Map(),
    matchedMemberViews: new Set(),
    matchedChannels: new Set(),
    membership: null,
    membershipKind: 'guest',
    effectiveRoleCache: new Map(),
    hydrate() {
      if (scan.hydrated) return
      const loaded = loadCollectionScan(db, workspaceId, collection, accountId, matchers)
      scan.hydrated = true
      scan.policies = loaded.policies
      scan.grants = loaded.grants
      scan.matchedMemberViews = loaded.matchedMemberViews
      scan.matchedChannels = loaded.matchedChannels
      scan.membership = loaded.membership
      scan.membershipKind = loaded.membershipKind
    },
  }
  return scan
}

export function scanGrantsForRecord(scan: CollectionScan, recordId: string): ScanGrant[] {
  return (scan.grants.get(recordId) ?? []).filter((row) => {
    if (row.subject_type === 'account') return row.subject_id === scan.accountId
    if (row.subject_type === 'member_view') return scan.matchedMemberViews.has(row.subject_id)
    if (row.subject_type === 'channel') return scan.matchedChannels.has(row.subject_id)
    return false
  })
}

export function queryDirectGrantsRows(
  db: SqliteDbHandle,
  accountId: string,
  resource: RecordResourceRef,
  matchers: {
    matchesMemberView: (workspaceId: string, viewId: string, accountId: string) => boolean
    matchesChannel: (workspaceId: string, channelId: string, accountId: string) => boolean
  },
): ScanGrant[] {
  const rows = db
    .prepare(
      `SELECT g.subject_type, g.subject_id, g.role
       FROM record_grants g
       WHERE g.workspace_id = ? AND g.collection = ? AND g.record_id = ?
         AND (
           (g.subject_type = 'account' AND g.subject_id = ?)
           OR g.subject_type = 'member_view'
           OR g.subject_type = 'channel'
         )`,
    )
    .all(resource.workspaceId, resource.collection, resource.recordId, accountId) as ScanGrant[]
  if (!rows.some((row) => row.subject_type === 'member_view' || row.subject_type === 'channel')) return rows
  return rows.filter((row) => {
    if (row.subject_type === 'member_view') return matchers.matchesMemberView(resource.workspaceId, row.subject_id, accountId)
    if (row.subject_type === 'channel') return matchers.matchesChannel(resource.workspaceId, row.subject_id, accountId)
    return true
  })
}

export function resolveDirectRole(
  db: SqliteDbHandle,
  scans: Map<string, CollectionScan>,
  accountId: string,
  resource: RecordResourceRef,
  matchers: {
    matchesMemberView: (workspaceId: string, viewId: string, accountId: string) => boolean
    matchesChannel: (workspaceId: string, channelId: string, accountId: string) => boolean
  },
) {
  const scan = scans.get(collectionScanKey(resource.workspaceId, resource.collection, accountId))
  if (scan && scan.hydrated === false) scan.hydrate?.()
  const matched = scan
    ? scanGrantsForRecord(scan, resource.recordId)
    : queryDirectGrantsRows(db, accountId, resource, matchers)
  const role = maxRole(matched.map((row) => row.role))
  if (!role) return null
  const source = matched.some((row) => row.subject_type === 'account' && row.role === role)
    ? 'direct-grant'
    : matched.some((row) => row.subject_type === 'member_view' && row.role === role)
      ? 'member-view-grant'
      : 'channel-grant'
  return { effectiveRole: role, source } as const
}

export function insertResourcePolicy(
  db: SqliteDbHandle,
  accountId: string,
  resource: RecordResourceRef,
  input: ResourcePolicyInput,
  now: number,
): boolean {
  const parentRecordId = input.parentRecordId?.trim() ?? ''
  const parentCollection = parentRecordId ? (input.parentCollection?.trim() || resource.collection) : ''
  const accessMode: AccessMode = input.accessMode ?? (parentRecordId ? 'inherit' : 'private')
  const memberDefaultRole: 'viewer' | 'editor' =
    input.memberDefaultRole ?? (accessMode === 'members' ? 'editor' : 'viewer')
  const inserted = db
    .prepare(
      `INSERT INTO resource_policies
        (workspace_id, collection, record_id, owner_account_id, access_mode,
         member_default_role, parent_collection, parent_record_id, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, collection, record_id) DO NOTHING`,
    )
    .run(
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
    )
  return Number(inserted.changes) > 0
}

export function upsertRecordGrantRow(
  db: SqliteDbHandle,
  actorId: string,
  resource: RecordResourceRef,
  subjectType: GrantSubjectType,
  subjectId: string,
  role: ResourceRole,
  now: number,
): boolean {
  const written = db
    .prepare(
      `INSERT INTO record_grants
        (workspace_id, collection, record_id, subject_type, subject_id, role, granted_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, collection, record_id, subject_type, subject_id)
       DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, created_at = excluded.created_at
       WHERE record_grants.role != excluded.role OR record_grants.granted_by != excluded.granted_by`,
    )
    .run(
      resource.workspaceId,
      resource.collection,
      resource.recordId,
      subjectType,
      subjectId,
      role,
      actorId,
      now,
    )
  return Number(written.changes) > 0
}

export function detachPurgedParentRows(
  db: SqliteDbHandle,
  workspaceId: string,
  parentCollection: string,
  parentRecordIds: string[],
  effectiveAccessMode: (resource: RecordResourceRef) => 'members' | 'private',
  dropScans: (workspaceId: string, collection: string) => void,
): number {
  const cleanWs = String(workspaceId ?? '').trim()
  const cleanCol = String(parentCollection ?? '').trim()
  const targets = [...new Set(parentRecordIds.map((id) => String(id ?? '').trim()).filter(Boolean))]
  if (!cleanWs || !cleanCol || !targets.length) return 0
  const selectKids = db.prepare(
    `SELECT collection, record_id, access_mode
     FROM resource_policies
     WHERE workspace_id = ? AND parent_collection = ? AND parent_record_id = ?`,
  )
  const updateKid = db.prepare(
    `UPDATE resource_policies
     SET parent_collection = '', parent_record_id = '', access_mode = ?
     WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
  )
  const touchedCollections = new Set<string>()
  let count = 0
  for (const parentId of targets) {
    const kids = selectKids.all(cleanWs, cleanCol, parentId) as Array<{
      collection: string
      record_id: string
      access_mode: string
    }>
    for (const kid of kids) {
      const mode = normalizeStoredAccessMode(kid.access_mode)
      const nextMode: AccessMode =
        mode === 'inherit'
          ? effectiveAccessMode({
              type: 'record',
              workspaceId: cleanWs,
              collection: kid.collection,
              recordId: kid.record_id,
            })
          : mode
      updateKid.run(nextMode, cleanWs, kid.collection, kid.record_id)
      touchedCollections.add(kid.collection)
      count += 1
    }
  }
  for (const col of touchedCollections) dropScans(cleanWs, col)
  return count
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
