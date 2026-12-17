import type { SqlTx } from '@biu/host-runtime/ports'
import { createSqlParams, executeNativeOrFallback } from '@biu/host-storage/sql-portable'
import type { WorkspaceRole } from '../authorization.ts'
import type { StoreCore } from '../store-core.ts'
import { CollabError, id, type Workspace } from '../store-types.ts'

// All control-plane workspace-scoped tables present in both PG_SCHEMA_DDL and SQLite migrations
const CONTROL_PLANE_WORKSPACE_TABLES = [
  'record_grants',
  'resource_policies',
  'workspace_members',
  'workspace_invites',
  'guest_sessions',
  'mcp_credentials',
  'mcp_audit_log',
  'actor_scopes',
  'resource_activations',
  'workspace_permission_policies',
  'workspace_activity_log',
  'edit_locks',
  'presence',
  'access_requests',
  'plugin_assignments',
  'plugin_workspace_config',
  'plugin_account_config',
  'plugin_user_installs',
  'shares',
] as const

async function deleteByInList(tx: SqlTx, table: string, column: string, values: string[]): Promise<void> {
  if (!values.length) return
  const b = createSqlParams(tx.dialect)
  const pred = b.inList(values)
  await executeNativeOrFallback(tx, `DELETE FROM ${table} WHERE ${column} ${pred}`, b.params)
}

export async function listWorkspacesAsync(core: StoreCore, accountId: string): Promise<Workspace[]> {
  const rows = await core.sql.query<{
    id: string
    name: string
    avatar?: string
    owner_id: string
    created_at: number
    role: WorkspaceRole
  }>(
    `SELECT w.id, w.name, COALESCE(w.avatar, '') AS avatar, w.owner_id, w.created_at, m.role
     FROM workspace_members m
     JOIN workspaces w ON w.id = m.workspace_id
     WHERE m.account_id = ?
     ORDER BY w.created_at`,
    [accountId],
  )
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    ...(row.avatar ? { avatar: row.avatar } : {}),
    ownerId: row.owner_id,
    role: row.role,
    createdAt: Number(row.created_at),
  }))
}

export async function createWorkspaceAsync(
  core: StoreCore,
  ownerId: string,
  name: string,
  now = Date.now(),
  externalTx?: SqlTx,
): Promise<Workspace> {
  await core.requireAccountAsync(ownerId)
  const trimmed = name.trim()
  if (!trimmed) throw new CollabError('工作区名字不能为空', 400)
  const workspace = { id: id('ws'), name: trimmed, ownerId, createdAt: now }
  const write = async (tx: SqlTx) => {
    await tx.execute('INSERT INTO workspaces (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)', [
      workspace.id,
      workspace.name,
      ownerId,
      now,
    ])
    await tx.execute(
      'INSERT INTO workspace_members (workspace_id, account_id, role, created_at) VALUES (?, ?, ?, ?)',
      [workspace.id, ownerId, 'owner', now],
    )
    core.invalidateMemberCache(workspace.id, ownerId)
  }
  if (externalTx) {
    await write(externalTx)
  } else {
    await core.sql.transaction(write)
  }
  core.setWorkspaceOwnerCache(workspace.id, ownerId)
  core.authorization.primeMembershipCache(workspace.id, ownerId, { role: 'owner', kind: 'member' })
  return { ...workspace, role: 'owner' }
}

export async function updateWorkspaceAsync(
  core: StoreCore,
  actorId: string,
  workspaceId: string,
  patch: { name?: string; avatar?: string },
): Promise<Workspace> {
  await core.requireManagerAsync(actorId, workspaceId)
  if (patch.name !== undefined) {
    const trimmed = patch.name.trim()
    if (!trimmed) throw new CollabError('空间名称不能为空', 400)
    if (trimmed.length > 40) throw new CollabError('空间名称不能超过 40 个字符', 400)
    await core.sql.execute('UPDATE workspaces SET name = ? WHERE id = ?', [trimmed, workspaceId])
  }
  if (patch.avatar !== undefined) {
    const avatar = String(patch.avatar ?? '').trim()
    if (avatar.length > 512_000) throw new CollabError('空间头像图片过大', 400)
    await core.sql.execute('UPDATE workspaces SET avatar = ? WHERE id = ?', [avatar, workspaceId])
  }
  const workspace = (await listWorkspacesAsync(core, actorId)).find((row) => row.id === workspaceId)
  if (!workspace) throw new CollabError('空间不存在', 404)
  return workspace
}

export async function renameWorkspaceAsync(
  core: StoreCore,
  actorId: string,
  workspaceId: string,
  name: string,
): Promise<Workspace> {
  return updateWorkspaceAsync(core, actorId, workspaceId, { name })
}

/**
 * 异步硬删除空间及其控制面记录、成员、授权与底层分片（SQLite 分片目录 / PostgreSQL `ws_<id>` schema）。
 * 零 `sqlite_master` / `PRAGMA` 运行时反射。
 */
export async function deleteWorkspaceAsync(
  core: StoreCore,
  actorId: string,
  workspaceId: string,
  confirmName: string,
) {
  await core.requireRoleAsync(actorId, workspaceId, 'owner')
  const row = await core.sql.queryOne<{ name?: string }>('SELECT name FROM workspaces WHERE id = ?', [workspaceId])
  if (!row) throw new CollabError('空间不存在', 404)
  if (confirmName !== row.name) throw new CollabError('请输入完整的空间名称以确认删除', 400)
  const records = await core.sql.query<{ collection: string; record_id: string }>(
    'SELECT collection, record_id FROM resource_policies WHERE workspace_id = ?',
    [workspaceId],
  )
  const sessionIds = records.filter((record) => record.collection === '/agents').map((record) => record.record_id)
  const activeState = await core.stateValueAsync('active')
  const homeState = await core.stateValueAsync('home')

  const uniqueRecordIds = [...new Set(records.map((r) => r.record_id).filter(Boolean))]
  const pageIds = [...new Set(records.filter((r) => r.collection === '/pages').map((r) => r.record_id))]
  const taskIds = [...new Set(records.filter((r) => r.collection === '/tasks').map((r) => r.record_id))]
  const tagIds = [...new Set(records.filter((r) => r.collection === '/tags').map((r) => r.record_id))]

  try {
    await core.sql.transaction(async (tx) => {
      for (const table of CONTROL_PLANE_WORKSPACE_TABLES) {
        await tx.execute(`DELETE FROM ${table} WHERE workspace_id = ?`, [workspaceId])
      }
      if (uniqueRecordIds.length > 0) {
        const b = createSqlParams(tx.dialect)
        const p1 = b.inList(uniqueRecordIds)
        const p2 = b.inList(uniqueRecordIds)
        await executeNativeOrFallback(
          tx,
          `DELETE FROM shares WHERE workspace_id = '' AND (record_id ${p1} OR view_id ${p2})`,
          b.params,
        )
      }
      // In legacy single-DB SQLite mode (unsharded), clean up co-located workspace data tables in the main DB.
      if (!core.sql.isDistributed) {
        await deleteByInList(tx, 'pages', 'id', pageIds)
        await deleteByInList(tx, 'tasks', 'id', taskIds)
        await deleteByInList(tx, 'agents', 'id', sessionIds)
        await deleteByInList(tx, 'tags', 'id', tagIds)
        await deleteByInList(tx, 'tag_stamps', 'tag_id', tagIds)
        await deleteByInList(tx, 'page_revisions', 'record_id', uniqueRecordIds)
        await deleteByInList(tx, 'page_block_index', 'page_id', pageIds)
        await deleteByInList(tx, 'page_block_cover', 'page_id', pageIds)
        await deleteByInList(tx, 'record_meta', 'record_id', uniqueRecordIds)
        await deleteByInList(tx, 'editor_content', 'record_id', uniqueRecordIds)
        await deleteByInList(tx, 'editor_blocks', 'record_id', uniqueRecordIds)
        const commentTargetPaths = [...new Set(records.map((r) => `${r.collection}/${r.record_id}`))]
        await deleteByInList(tx, 'editor_comments', 'target_path', commentTargetPaths)
        await deleteByInList(tx, 'record_banners', 'record_id', uniqueRecordIds)
        await deleteByInList(tx, 'record_views', 'record_id', uniqueRecordIds)
        await tx.execute('DELETE FROM saved_views WHERE workspace_id = ?', [workspaceId])
        await tx.execute('DELETE FROM channels WHERE workspace_id = ?', [workspaceId])
        await tx.execute('DELETE FROM notices WHERE workspace_id = ?', [workspaceId])
      }
      await tx.execute('DELETE FROM workspaces WHERE id = ?', [workspaceId])
      await tx.execute('UPDATE accounts SET active_workspace_id = ? WHERE active_workspace_id = ?', ['', workspaceId])
      if (activeState === workspaceId) await core.writeStateAsync('active', '', tx)
      if (homeState === workspaceId) await core.writeStateAsync('home', '', tx)
    })
  } catch (error) {
    core.stateValueCache.clear()
    core.accountActiveWorkspaceCache.clear()
    throw error
  }

  core.invalidateWorkspaceCaches(workspaceId)
  await core.dropWorkspaceSql(workspaceId)
  const next = (await listWorkspacesAsync(core, actorId))[0]
  if (next) await core.setActiveAsync(actorId, next.id)
  return { id: workspaceId, deleted: true as const, sessionIds, activeWorkspaceId: next?.id ?? '' }
}

export async function workspaceOwnerIdAsync(core: StoreCore, workspaceId: string): Promise<string | null> {
  const ownerId = await core.getWorkspaceOwnerIdAsync(workspaceId)
  return ownerId?.trim() || null
}

export async function canManageWorkspaceActivationAsync(
  core: StoreCore,
  accountId: string,
  workspaceId: string,
): Promise<boolean> {
  if (!accountId || !workspaceId) return false
  if (await core.isSuperAdminAsync(accountId)) return true
  const role = await core.memberRoleAsync(accountId, workspaceId)
  return role === 'owner' || role === 'admin'
}

/** 远程工作区在本机留一份成员关系，方便文件权限查询。 */
export async function upsertPulledWorkspaceAsync(
  core: StoreCore,
  input: {
    accountId: string
    id: string
    name: string
    avatar?: string
    ownerId?: string
    role?: string
    createdAt?: number
  },
  tx?: SqlTx,
): Promise<boolean> {
  const cleanId = input.id.trim()
  if (!cleanId || cleanId === (await core.homeWorkspaceIdAsync())) return false
  const conn = tx ?? core.sql
  const name = input.name.trim() || '在线'
  const now = input.createdAt || Date.now()
  let wrote = false
  const existing = await conn.queryOne<{ id: string; name?: string; avatar?: string }>(
    `SELECT id, name, COALESCE(avatar, '') AS avatar FROM workspaces WHERE id = ?`,
    [cleanId],
  )
  if (!existing) {
    const ownerId = input.ownerId || input.accountId
    await conn.execute(
      'INSERT INTO workspaces (id, name, owner_id, created_at, avatar) VALUES (?, ?, ?, ?, ?)',
      [cleanId, name, ownerId, now, input.avatar ?? ''],
    )
    core.setWorkspaceOwnerCache(cleanId, ownerId)
    wrote = true
  } else if (input.avatar !== undefined) {
    if (existing.name !== name || (existing.avatar ?? '') !== input.avatar) {
      await conn.execute('UPDATE workspaces SET name = ?, avatar = ? WHERE id = ?', [
        name,
        input.avatar,
        cleanId,
      ])
      wrote = true
    }
  } else if (existing.name !== name) {
    await conn.execute('UPDATE workspaces SET name = ? WHERE id = ?', [name, cleanId])
    wrote = true
  }
  const role = input.role === 'owner' || input.role === 'admin' || input.role === 'viewer' ? input.role : 'member'
  if ((await core.memberRoleAsync(input.accountId, cleanId)) !== role) {
    await conn.execute(
      `INSERT INTO workspace_members (workspace_id, account_id, role, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id, account_id) DO UPDATE SET role = excluded.role`,
      [cleanId, input.accountId, role, now],
    )
    core.invalidateMemberCache(cleanId, input.accountId)
    wrote = true
  }
  return wrote
}
