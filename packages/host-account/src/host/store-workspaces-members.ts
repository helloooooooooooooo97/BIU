import { createHash, randomBytes } from 'node:crypto'
import type { SqlTx } from '@biu/host-runtime/ports'
import { createSqlParams, executeNativeOrFallback } from '@biu/host-storage/sql-portable'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { ResourceRole, WorkspaceRole } from './authorization.ts'
import type { StoreCore } from './store-core.ts'
import { CollabError, id, inviteToken, tokenHash, type Workspace } from './store-types.ts'

export type WorkspaceMemberDeps = {
  revokeMcpForMember: (accountId: string, workspaceId: string, now?: number) => void
  revokeMcpForMemberAsync?: (accountId: string, workspaceId: string, now?: number, tx?: SqlTx) => Promise<void>
  flushLastSeenUpdates?: () => void
  flushLastSeenUpdatesAsync?: () => Promise<number>
}

export class WorkspaceMemberStore {
  constructor(
    private readonly core: StoreCore,
    private readonly deps: WorkspaceMemberDeps,
  ) {}

  private get db() {
    return this.core.db
  }

  private get sql() {
    return this.core.sql
  }

  createWorkspace(ownerId: string, name: string, now = Date.now(), ownTransaction = true): Workspace {
    this.core.requireAccount(ownerId)
    const trimmed = name.trim()
    if (!trimmed) throw new CollabError('工作区名字不能为空', 400)
    const workspace = { id: id('ws'), name: trimmed, ownerId, createdAt: now }
    const write = () => {
      this.db
        .prepare('INSERT INTO workspaces (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)')
        .run(workspace.id, workspace.name, ownerId, now)
      this.db
        .prepare(
          'INSERT INTO workspace_members (workspace_id, account_id, role, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(workspace.id, ownerId, 'owner', now)
      this.core.invalidateMemberCache(workspace.id, ownerId)
    }
    if (!ownTransaction) {
      write()
      this.core.setWorkspaceOwnerCache(workspace.id, ownerId)
      return { ...workspace, role: 'owner' }
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      write()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.core.setWorkspaceOwnerCache(workspace.id, ownerId)
    return { ...workspace, role: 'owner' }
  }

  updateWorkspace(actorId: string, workspaceId: string, patch: { name?: string; avatar?: string }): Workspace {
    this.core.requireManager(actorId, workspaceId)
    if (patch.name !== undefined) {
      const trimmed = patch.name.trim()
      if (!trimmed) throw new CollabError('空间名称不能为空', 400)
      if (trimmed.length > 40) throw new CollabError('空间名称不能超过 40 个字符', 400)
      this.db.prepare('UPDATE workspaces SET name = ? WHERE id = ?').run(trimmed, workspaceId)
    }
    if (patch.avatar !== undefined) {
      const avatar = String(patch.avatar ?? '').trim()
      if (avatar.length > 512_000) throw new CollabError('空间头像图片过大', 400)
      this.db.prepare('UPDATE workspaces SET avatar = ? WHERE id = ?').run(avatar, workspaceId)
    }
    const workspace = this.listWorkspaces(actorId).find((row) => row.id === workspaceId)
    if (!workspace) throw new CollabError('空间不存在', 404)
    return workspace
  }

  renameWorkspace(actorId: string, workspaceId: string, name: string): Workspace {
    return this.updateWorkspace(actorId, workspaceId, { name })
  }

  /** 所有者输入完整空间名称后，硬删除空间及其记录、成员和授权。 */
  deleteWorkspace(actorId: string, workspaceId: string, confirmName: string) {
    this.core.requireRole(actorId, workspaceId, 'owner')
    const row = this.db.prepare('SELECT name FROM workspaces WHERE id = ?').get(workspaceId) as { name?: string } | undefined
    if (!row) throw new CollabError('空间不存在', 404)
    if (confirmName !== row.name) throw new CollabError('请输入完整的空间名称以确认删除', 400)
    const records = this.db
      .prepare('SELECT collection, record_id FROM resource_policies WHERE workspace_id = ?')
      .all(workspaceId) as Array<{ collection: string; record_id: string }>
    const tables = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .all() as Array<{ name: string }>
    const tableSet = new Set<string>()
    const tableColumns = new Map<string, Set<string>>()
    for (const table of tables) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table.name)) continue
      tableSet.add(table.name)
      const cols = (this.db.prepare(`PRAGMA table_info(${table.name})`).all() as Array<{ name: string }>).map(
        (column) => column.name,
      )
      tableColumns.set(table.name, new Set(cols))
    }
    const sessionIds = records.filter((record) => record.collection === '/agents').map((record) => record.record_id)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const [tableName, columns] of tableColumns) {
        if (tableName === 'auth_sessions' && columns.has('workspace_id')) {
          this.db.prepare('UPDATE auth_sessions SET workspace_id = ? WHERE workspace_id = ?').run('', workspaceId)
          continue
        }
        if (!columns.has('workspace_id')) continue
        this.db.prepare(`DELETE FROM ${tableName} WHERE workspace_id = ?`).run(workspaceId)
      }
      const direct: Record<string, string> = {
        '/pages': 'pages',
        '/agents': 'agents',
        '/tags': 'tags',
      }
      for (const [collection, table] of Object.entries(direct)) {
        if (!tableSet.has(table)) continue
        const stmt = this.db.prepare(`DELETE FROM ${table} WHERE id = ?`)
        for (const record of records) {
          if (record.collection === collection) stmt.run(record.record_id)
        }
      }
      for (const [tableName, columns] of tableColumns) {
        if (!columns.has('record_id')) continue
        const hasCollection = columns.has('collection')
        const stmt = this.db.prepare(
          hasCollection
            ? `DELETE FROM ${tableName} WHERE collection = ? AND record_id = ?`
            : `DELETE FROM ${tableName} WHERE record_id = ?`,
        )
        for (const record of records) {
          if (hasCollection) stmt.run(record.collection, record.record_id)
          else stmt.run(record.record_id)
        }
      }
      for (const [tableName, columns] of tableColumns) {
        if (!columns.has('page_id')) continue
        const stmt = this.db.prepare(`DELETE FROM ${tableName} WHERE page_id = ?`)
        for (const record of records) {
          if (record.collection === '/pages') stmt.run(record.record_id)
        }
      }
      if (tableSet.has('tag_stamps')) {
        const stmt = this.db.prepare('DELETE FROM tag_stamps WHERE tag_id = ?')
        for (const record of records) {
          if (record.collection === '/tags') stmt.run(record.record_id)
        }
      }
      if (tableSet.has('shares')) {
        const shareCols = tableColumns.get('shares')
        if (shareCols?.has('workspace_id')) {
          this.db.prepare('DELETE FROM shares WHERE workspace_id = ?').run(workspaceId)
          const stmt = this.db.prepare(`DELETE FROM shares WHERE workspace_id = '' AND (record_id = ? OR view_id = ?)`)
          for (const record of records) stmt.run(record.record_id, record.record_id)
        } else {
          const stmt = this.db.prepare('DELETE FROM shares WHERE record_id = ? OR view_id = ?')
          for (const record of records) stmt.run(record.record_id, record.record_id)
        }
      }
      this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(workspaceId)
      this.db.prepare('UPDATE accounts SET active_workspace_id = ? WHERE active_workspace_id = ?').run('', workspaceId)
      if (this.core.stateValue('active') === workspaceId) this.core.writeState('active', '')
      if (this.core.stateValue('home') === workspaceId) this.core.writeState('home', '')
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      this.core.stateValueCache.clear()
      this.core.accountActiveWorkspaceCache.clear()
      throw error
    }
    this.core.invalidateWorkspaceCaches(workspaceId)
    this.core.deleteWorkspaceDataShard(workspaceId)
    const next = this.listWorkspaces(actorId)[0]
    if (next) this.core.setActive(actorId, next.id)
    return { id: workspaceId, deleted: true as const, sessionIds, activeWorkspaceId: next?.id ?? '' }
  }

  addMember(actorId: string, workspaceId: string, accountId: string, now = Date.now()) {
    this.core.requireManager(actorId, workspaceId)
    this.core.requireAccount(accountId)
    this.db
      .prepare(
        `INSERT INTO workspace_members (workspace_id, account_id, role, created_at)
         VALUES (?, ?, 'member', ?)
         ON CONFLICT(workspace_id, account_id) DO UPDATE SET
           role = CASE WHEN workspace_members.member_kind = 'external' AND workspace_members.role != 'owner' THEN 'member' ELSE workspace_members.role END,
           member_kind = CASE WHEN workspace_members.member_kind = 'external' THEN 'member' ELSE workspace_members.member_kind END`,
      )
      .run(workspaceId, accountId, now)
    this.core.invalidateMemberCache(workspaceId, accountId)
    this.core.authorization.invalidateWorkspace(workspaceId)
    return this.members(actorId, workspaceId)
  }

  addMemberByEmail(actorId: string, workspaceId: string, email: string, now = Date.now()) {
    const normalized = email.trim().toLowerCase()
    if (!normalized) throw new CollabError('邮箱不能为空', 400)
    const row = this.db.prepare('SELECT id FROM accounts WHERE email = ?').get(normalized) as { id: string } | undefined
    if (!row) throw new CollabError('没有这个邮箱，对方需要先注册', 404)
    return this.addMember(actorId, workspaceId, row.id, now)
  }

  createWorkspaceInvite(
    actorId: string,
    workspaceId: string,
    role: 'member' | 'viewer' = 'viewer',
    expiresInHours = 168,
    now = Date.now(),
  ) {
    this.core.requireManager(actorId, workspaceId)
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
    this.db
      .prepare(
        `INSERT INTO workspace_invites
          (id, token_hash, workspace_id, kind, role, collection, record_id, resource_role,
           expires_at, max_uses, use_count, created_by, created_at)
         VALUES (?, ?, ?, 'workspace', ?, '', '', 'viewer', ?, 1, 0, ?, ?)`,
      )
      .run(invite.id, tokenHash(raw), workspaceId, role, invite.expiresAt, actorId, now)
    return invite
  }

  acceptWorkspaceInvite(actorId: string, token: string, now = Date.now()) {
    this.core.requireAccount(actorId)
    const guest = this.db.prepare('SELECT 1 AS ok FROM guest_sessions WHERE account_id = ?').get(actorId)
    if (guest) throw new CollabError('临时访客不能加入其他空间', 403)
    const invite = this.validInvite(token, 'workspace', now)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `INSERT INTO workspace_members (workspace_id, account_id, role, member_kind, created_at)
           VALUES (?, ?, ?, 'member', ?)
           ON CONFLICT(workspace_id, account_id) DO UPDATE SET
             role = CASE WHEN workspace_members.member_kind = 'external' AND workspace_members.role != 'owner' THEN excluded.role ELSE workspace_members.role END,
             member_kind = CASE WHEN workspace_members.member_kind = 'external' THEN 'member' ELSE workspace_members.member_kind END`,
        )
        .run(invite.workspace_id, actorId, invite.role, now)
      this.core.authorization.invalidateWorkspace(invite.workspace_id)
      this.useInvite(invite.id)
      this.core.rememberActive(actorId, invite.workspace_id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      this.core.accountActiveWorkspaceCache.delete(actorId)
      this.core.stateValueCache.delete('active')
      throw error
    }
    this.core.invalidateMemberCache(invite.workspace_id, actorId)
    return { workspaceId: invite.workspace_id, role: invite.role }
  }

  createGuestInvite(
    actorId: string,
    collection: string,
    recordId: string,
    resourceRole: 'viewer' | 'editor' = 'viewer',
    expiresInHours = 24,
    now = Date.now(),
    viewId = '',
  ) {
    const workspaceId = this.core.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    if (viewId.trim()) throw new CollabError('视图不支持独立访客邀请，请使用访问规则分享', 400)
    const targetResource = { type: 'record' as const, workspaceId, ...this.core.recordKey(collection, recordId) }
    if (targetResource.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (targetResource.collection === '/comments' || targetResource.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    this.core.assertExternalShareAllowed(workspaceId, targetResource.collection)
    const effectiveResourceRole: 'viewer' | 'editor' =
      targetResource.collection === '/agents' ? 'viewer' : resourceRole
    const decision = this.core.authorization.authorize(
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
    this.db
      .prepare(
        `INSERT INTO workspace_invites
          (id, token_hash, workspace_id, kind, role, collection, record_id, view_id, resource_role,
           expires_at, max_uses, use_count, created_by, created_at)
         VALUES (?, ?, ?, 'guest', 'viewer', ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
      )
      .run(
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
      )
    return invite
  }

  acceptGuestInvite(token: string, displayName = '', now = Date.now()) {
    const invite = this.validInvite(token, 'guest', now)
    const accountId = id('guest')
    const sessionId = id('gss')
    const accountToken = randomBytes(24).toString('hex')
    const name = displayName.trim().slice(0, 40) || `临时访客-${accountId.slice(-4)}`
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `INSERT INTO accounts (id, name, token, password_hash, created_at, email, active_workspace_id)
           VALUES (?, ?, ?, '', ?, NULL, ?)`,
        )
        .run(accountId, name, accountToken, now, invite.workspace_id)
      this.db
        .prepare(
          `INSERT INTO workspace_members
            (workspace_id, account_id, role, member_kind, created_at, display_name)
           VALUES (?, ?, 'viewer', 'guest', ?, ?)`,
        )
        .run(invite.workspace_id, accountId, now, name)
      this.db
        .prepare(
          `INSERT INTO guest_sessions
            (id, account_id, workspace_id, expires_at, created_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(sessionId, accountId, invite.workspace_id, invite.expires_at, now, now)
      const grantCollection = invite.collection
      const grantRecordId = invite.record_id
      this.db
        .prepare(
          `INSERT INTO record_grants
            (workspace_id, collection, record_id, subject_type, subject_id, role, granted_by, created_at)
           VALUES (?, ?, ?, 'account', ?, ?, ?, ?)
           ON CONFLICT(workspace_id, collection, record_id, subject_type, subject_id)
           DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, created_at = excluded.created_at`,
        )
        .run(
          invite.workspace_id,
          grantCollection,
          grantRecordId,
          accountId,
          invite.resource_role,
          invite.created_by,
          now,
        )
      this.core.authorization.invalidate(invite.workspace_id, grantCollection)
      this.useInvite(invite.id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.core.invalidateAccountCaches(accountId)
    this.core.invalidateMemberCache(invite.workspace_id, accountId)
    return {
      id: accountId,
      name,
      email: '',
      token: accountToken,
      workspaceId: invite.workspace_id,
      expiresAt: invite.expires_at,
      collection: invite.collection,
      recordId: invite.record_id,
      viewId: invite.view_id,
    }
  }

  members(actorId: string, workspaceId: string, now = Date.now()) {
    this.core.requireMember(actorId, workspaceId)
    this.deps.flushLastSeenUpdates?.()
    const rows = this.db
      .prepare(
        `SELECT a.id,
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
         JOIN accounts a ON a.id = m.account_id
         WHERE m.workspace_id = ?
         ORDER BY m.created_at`,
      )
      .all(workspaceId) as Array<{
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
    }>
    const ONLINE_WINDOW_MS = 5 * 60 * 1000
    return rows.map(({ auth_seen_at, guest_seen_at, guest_expires_at, activity_at, ...row }) => {
      const last_active_at = Math.max(auth_seen_at, guest_seen_at, activity_at, row.created_at)
      const status: 'online' | 'active' | 'expired' =
        row.member_kind === 'guest' && guest_expires_at > 0 && guest_expires_at < now
          ? 'expired'
          : last_active_at > row.created_at && now - last_active_at <= ONLINE_WINDOW_MS
            ? 'online'
            : 'active'
      return { ...row, last_active_at, status }
    })
  }

  memberProfile(actorId: string, workspaceId: string, memberId: string, now = Date.now()) {
    this.core.requireMember(actorId, workspaceId)
    this.deps.flushLastSeenUpdates?.()
    const row = this.db
      .prepare(
        `SELECT a.id,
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
         JOIN accounts a ON a.id = m.account_id
         WHERE m.workspace_id = ? AND m.account_id = ?
         LIMIT 1`,
      )
      .get(workspaceId, memberId) as
      | {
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
      | undefined
    if (!row) return null
    const ONLINE_WINDOW_MS = 5 * 60 * 1000
    const { auth_seen_at, guest_seen_at, guest_expires_at, activity_at, ...rest } = row
    const last_active_at = Math.max(auth_seen_at, guest_seen_at, activity_at, rest.created_at)
    const status: 'online' | 'active' | 'expired' =
      rest.member_kind === 'guest' && guest_expires_at > 0 && guest_expires_at < now
        ? 'expired'
        : last_active_at > rest.created_at && now - last_active_at <= ONLINE_WINDOW_MS
          ? 'online'
          : 'active'
    return { ...rest, last_active_at, status }
  }

  currentMembers() {
    const actorId = currentAccountId()
    const workspaceId = this.core.activeWorkspaceId()
    if (!actorId || !workspaceId) return []
    return this.members(actorId, workspaceId)
  }

  /** 局域网分享访客：浏览器 localStorage 随机码稳定对应一名访客。 */
  rememberLanMember(workspaceId: string, deviceCode: string, now = Date.now()) {
    const raw = deviceCode.trim().slice(0, 80)
    if (!workspaceId || raw.length < 8 || !/^[0-9a-zA-Z._-]+$/.test(raw)) return null
    const accountId = `lan_${createHash('sha256').update(`lan-member:${raw}`).digest('hex').slice(0, 22)}`
    const name = `局域网 ${accountId.slice(4, 12)}`
    // Skip opening a write transaction on repeat GET /api/share/:token when the lan_* member is already active.
    const existing = this.db
      .prepare(
        `SELECT gs.expires_at, gs.revoked_at
         FROM workspace_members wm
         JOIN guest_sessions gs ON gs.account_id = wm.account_id AND gs.workspace_id = wm.workspace_id
         WHERE wm.workspace_id = ? AND wm.account_id = ?
         LIMIT 1`,
      )
      .get(workspaceId, accountId) as { expires_at?: number | null; revoked_at?: number | null } | undefined
    if (existing && !existing.revoked_at && (!existing.expires_at || Number(existing.expires_at) > now)) {
      return { id: accountId, name }
    }
    const token = `lan.${createHash('sha256').update(`lan-token:${raw}`).digest('hex').slice(0, 40)}`
    const sessionId = `gss_${accountId.slice(4)}`
    const expiresAt = now + 400 * 24 * 60 * 60 * 1000
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `INSERT INTO accounts (id, name, token, password_hash, created_at, email, active_workspace_id)
           VALUES (?, ?, ?, '', ?, NULL, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name`,
        )
        .run(accountId, name, token, now, workspaceId)
      this.db
        .prepare(
          `INSERT INTO workspace_members (workspace_id, account_id, role, member_kind, created_at, display_name)
           VALUES (?, ?, 'viewer', 'guest', ?, ?)
           ON CONFLICT(workspace_id, account_id) DO UPDATE SET display_name = excluded.display_name`,
        )
        .run(workspaceId, accountId, now, name)
      this.db
        .prepare(
          `INSERT INTO guest_sessions (id, account_id, workspace_id, expires_at, created_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(account_id) DO UPDATE SET last_seen_at = excluded.last_seen_at, workspace_id = excluded.workspace_id, expires_at = excluded.expires_at, revoked_at = NULL`,
        )
        .run(sessionId, accountId, workspaceId, expiresAt, now, now)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.core.invalidateAccountCaches(accountId)
    this.core.invalidateMemberCache(workspaceId, accountId)
    return { id: accountId, name }
  }

  removeMember(
    actorId: string,
    workspaceId: string,
    accountId: string,
    options: { transferToAccountId?: string; transferAccessRules?: boolean } = {},
  ) {
    const actorRole = this.core.requireManager(actorId, workspaceId)
    const target = this.db
      .prepare('SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
      .get(workspaceId, accountId) as { role: string; member_kind: string } | undefined
    if (!target) throw new CollabError('成员不存在', 404)
    if (target.role === 'owner') throw new CollabError('不能移除工作区所有者', 400)
    if (actorRole === 'admin' && target.role === 'admin') throw new CollabError('管理员不能移除其他管理员', 403)

    // 确定离职资产归属接收人：显式指定（须为本空间有效成员）或默认转交给空间所有者，杜绝孤儿私密数据
    const wsOwnerId = this.core.getWorkspaceOwnerId(workspaceId)?.trim() || ''
    let transferTo = options.transferToAccountId?.trim() || wsOwnerId || actorId
    if (transferTo === accountId || !this.core.isMember(transferTo, workspaceId)) {
      transferTo = wsOwnerId && wsOwnerId !== accountId ? wsOwnerId : actorId
    }

    const ownedPolicies = this.db
      .prepare(
        `SELECT collection, record_id, access_mode FROM resource_policies
         WHERE workspace_id = ? AND owner_account_id = ?`,
      )
      .all(workspaceId, accountId) as Array<{ collection: string; record_id: string; access_mode?: string }>
    const now = Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      // 1. 批量转交离职成员名下记录的所有权给接收人
      if (transferTo && transferTo !== accountId) {
        this.db
          .prepare(
            `UPDATE resource_policies SET owner_account_id = ?
             WHERE workspace_id = ? AND owner_account_id = ?`,
          )
          .run(transferTo, workspaceId, accountId)
        if (ownedPolicies.length > 0) {
          const upsertOwnerGrant = this.db.prepare(
            `INSERT INTO record_grants
              (workspace_id, collection, record_id, subject_type, subject_id, role, effect, granted_by, created_at)
             VALUES (?, ?, ?, 'account', ?, 'owner', 'allow', ?, ?)
             ON CONFLICT(workspace_id, collection, record_id, subject_type, subject_id)
             DO UPDATE SET role = 'owner', effect = 'allow', granted_by = excluded.granted_by, created_at = excluded.created_at`,
          )
          for (const rec of ownedPolicies) {
            upsertOwnerGrant.run(workspaceId, rec.collection, rec.record_id, transferTo, actorId, now)
          }
        }
      }
      // 2. 清理个人授权与插件分发
      this.db
        .prepare(
          `DELETE FROM record_grants
           WHERE workspace_id = ? AND subject_type = 'account' AND subject_id = ?`,
        )
        .run(workspaceId, accountId)
      this.db
        .prepare(
          `DELETE FROM plugin_assignments
           WHERE workspace_id = ? AND subject_type = 'account' AND subject_id = ?`,
        )
        .run(workspaceId, accountId)
      // 3. 清理实时编辑锁、本空间 Agent 执行租约、以及该成员签发的 Agent/MCP/外链 Scope
      this.db
        .prepare('DELETE FROM edit_locks WHERE workspace_id = ? AND account_id = ?')
        .run(workspaceId, accountId)
      this.db
        .prepare(
          `DELETE FROM session_execution_leases
           WHERE account_id = ?
             AND session_id IN (
               SELECT record_id FROM resource_policies
               WHERE workspace_id = ? AND collection = '/agents'
             )`,
        )
        .run(accountId, workspaceId)
      this.core.authorization.revokeActorScopesByIssuer(workspaceId, accountId, now)
      this.db
        .prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
        .run(workspaceId, accountId)
      this.deps.revokeMcpForMember(accountId, workspaceId)
      if (target.member_kind === 'guest') {
        this.db.prepare('DELETE FROM guest_sessions WHERE account_id = ?').run(accountId)
        this.db.prepare('DELETE FROM accounts WHERE id = ?').run(accountId)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    // 4. 在主库事务提交后再清理独立分片 wsDb 中的群聊成员关系，避免主库回滚时已对分片造成不可逆写入
    const removedChannelIds = this.cleanupMemberChannels(workspaceId, accountId, transferTo)
    this.core.invalidateMemberCache(workspaceId, accountId)
    this.core.clearMemberPresence(workspaceId, accountId)
    if (target.member_kind === 'guest') {
      this.core.invalidateAccountCaches(accountId)
    }
    this.core.authorization.invalidateWorkspace(workspaceId)
    return {
      id: accountId,
      transferredTo: transferTo,
      transferredRecords: ownedPolicies.length,
      removedChannelIds,
    }
  }

  updateMemberRole(actorId: string, workspaceId: string, accountId: string, role: WorkspaceRole) {
    this.core.requireRole(actorId, workspaceId, 'owner')
    const target = this.db
      .prepare('SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
      .get(workspaceId, accountId) as { role: string; member_kind?: string } | undefined
    if (!target) throw new CollabError('成员不存在', 404)
    if (target.role === 'owner' && role !== 'owner') throw new CollabError('请先把所有者角色转交给其他成员', 400)
    if (role === 'owner' && accountId !== actorId) {
      if (target.member_kind && target.member_kind !== 'member') {
        throw new CollabError('只能将所有者角色转交给空间正式成员', 400)
      }
      this.db.exec('BEGIN IMMEDIATE')
      try {
        this.db
          .prepare(`UPDATE workspace_members SET role = 'admin' WHERE workspace_id = ? AND account_id = ?`)
          .run(workspaceId, actorId)
        this.db
          .prepare(`UPDATE workspace_members SET role = 'owner', member_kind = 'member' WHERE workspace_id = ? AND account_id = ?`)
          .run(workspaceId, accountId)
        this.db.prepare('UPDATE workspaces SET owner_id = ? WHERE id = ?').run(accountId, workspaceId)
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
      this.core.invalidateMemberCache(workspaceId, actorId)
      this.core.invalidateMemberCache(workspaceId, accountId)
      this.core.authorization.invalidateWorkspace(workspaceId)
      this.core.setWorkspaceOwnerCache(workspaceId, accountId)
      return this.members(accountId, workspaceId).find((row) => row.id === accountId)!
    }
    this.db
      .prepare('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND account_id = ?')
      .run(role, workspaceId, accountId)
    this.core.invalidateMemberCache(workspaceId, accountId)
    this.core.authorization.invalidateWorkspace(workspaceId)
    return this.members(actorId, workspaceId).find((row) => row.id === accountId)!
  }

  workspaceOwnerId(workspaceId: string): string | null {
    const ownerId = this.core.getWorkspaceOwnerId(workspaceId)
    return ownerId?.trim() || null
  }

  workspaceProfile(actorId: string) {
    const workspaceId = this.core.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.core.requireMember(actorId, workspaceId)
    const entry = this.core.getMemberDisplay(workspaceId, actorId)
    if (!entry || !entry.isMember) throw new CollabError('不在这个工作区', 403)
    const email = entry.accountEmail
    const fallbackName = entry.accountName.trim() || email
    return {
      workspaceId,
      accountId: actorId,
      email,
      name: entry.displayName.trim(),
      fallbackName,
      avatar: entry.memberAvatar,
    }
  }

  workspacePerson(actorId: string) {
    const requested = currentRequestWorkspaceId()
    const workspaceId =
      requested && this.core.isMember(actorId, requested)
        ? requested
        : this.core.accountActiveWorkspace(actorId)
    if (workspaceId) {
      const entry = this.core.getMemberDisplay(workspaceId, actorId)
      if (!entry) return null
      if (entry.isMember) {
        const name = entry.displayName || entry.accountName || entry.accountEmail || '用户'
        const avatar = entry.memberAvatar.trim()
        return { accountId: actorId, workspaceId, name, ...(avatar ? { avatar } : {}) }
      }
      const name = entry.accountName || entry.accountEmail || '用户'
      const avatar = entry.accountAvatar.trim()
      return { accountId: actorId, workspaceId, name, ...(avatar ? { avatar } : {}) }
    }
    const account = this.core.getAccountBasic(actorId)
    if (!account) return null
    const name = account.name || account.email || '用户'
    const avatar = account.avatar.trim()
    return { accountId: actorId, workspaceId: workspaceId ?? '', name, ...(avatar ? { avatar } : {}) }
  }

  /** 读取指定工作区成员用于公开分享页展示的昵称与头像（不暴露邮箱等私密信息）。 */
  publicMemberProfile(workspaceId: string, accountId: string): { accountId: string; name: string; avatar: string } | null {
    const cleanId = String(accountId ?? '').trim()
    if (!cleanId) return null
    const ws = String(workspaceId ?? '').trim()
    if (ws) {
      const entry = this.core.getMemberDisplay(ws, cleanId)
      if (!entry) return null
      if (entry.isMember) {
        const name = (entry.displayName || entry.accountName || entry.accountEmail || '').trim()
        return { accountId: cleanId, name, avatar: entry.memberAvatar.trim() }
      }
      const name = (entry.accountName || entry.accountEmail || '').trim()
      return { accountId: cleanId, name, avatar: entry.accountAvatar.trim() }
    }
    const account = this.core.getAccountBasic(cleanId)
    if (!account) return null
    const name = (account.name || account.email || '').trim()
    return { accountId: cleanId, name, avatar: account.avatar.trim() }
  }

  saveWorkspaceProfile(actorId: string, patch: { name?: string; avatar?: string }) {
    const current = this.workspaceProfile(actorId)
    const name = patch.name !== undefined ? patch.name.trim().slice(0, 40) : current.name
    let avatar = patch.avatar !== undefined ? patch.avatar.trim() : current.avatar
    if (avatar && !avatar.startsWith('data:image/')) avatar = ''
    if (avatar.length > 240_000) throw new CollabError('头像太大', 400)
    const display = name
    this.db
      .prepare(
        `UPDATE workspace_members SET display_name = ?, avatar = ? WHERE workspace_id = ? AND account_id = ?`,
      )
      .run(display, avatar, current.workspaceId, actorId)
    this.core.invalidateMemberCache(current.workspaceId, actorId)
    return { ...current, name: display, avatar }
  }

  private prefsKey(workspaceId: string, actorId: string) {
    return `prefs:${workspaceId}:${actorId}`
  }

  private sanitizeStarredViews(raw: unknown): Array<{ path: string; viewId: string; name?: string }> {
    if (!Array.isArray(raw)) return []
    const seen = new Set<string>()
    const out: Array<{ path: string; viewId: string; name?: string }> = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const path = String(rec.path ?? '').trim()
      const viewId = String(rec.viewId ?? '').trim()
      const name = String(rec.name ?? '').trim().slice(0, 80)
      if (!path || !viewId) continue
      const key = `${path}\0${viewId}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(name ? { path, viewId, name } : { path, viewId })
    }
    return out
  }

  private sanitizeStarredRecords(raw: unknown): Array<{ path: string; recordId: string; label?: string; emoji?: string }> {
    if (!Array.isArray(raw)) return []
    const seen = new Set<string>()
    const out: Array<{ path: string; recordId: string; label?: string; emoji?: string }> = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const path = String(rec.path ?? '').trim()
      const recordId = String(rec.recordId ?? '').trim()
      const label = String(rec.label ?? '').trim().slice(0, 120)
      const emoji = String(rec.emoji ?? '').trim().slice(0, 16)
      if (!path || !recordId) continue
      const key = `${path}\0${recordId}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ path, recordId, ...(label ? { label } : {}), ...(emoji ? { emoji } : {}) })
    }
    return out
  }

  private sanitizePinnedAgents(raw: unknown): string[] {
    if (!Array.isArray(raw)) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of raw) {
      const cleanId = String(item ?? '').trim()
      if (!cleanId || seen.has(cleanId)) continue
      seen.add(cleanId)
      out.push(cleanId)
    }
    return out
  }

  private sanitizeViewOrder(raw: unknown): Record<string, string[]> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, string[]> = {}
    let tableCount = 0
    for (const [rawPath, rawIds] of Object.entries(raw as Record<string, unknown>)) {
      if (tableCount >= 128) break
      const path = String(rawPath ?? '').trim()
      if (!path || !Array.isArray(rawIds)) continue
      const seen = new Set<string>()
      const ids: string[] = []
      for (const item of rawIds) {
        const cleanId = String(item ?? '').trim()
        if (!cleanId || seen.has(cleanId)) continue
        seen.add(cleanId)
        ids.push(cleanId)
        if (ids.length >= 200) break
      }
      if (ids.length > 0) {
        out[path] = ids
        tableCount += 1
      }
    }
    return out
  }

  workspacePrefs(actorId: string, requestedWorkspaceId = '') {
    const workspaceId = requestedWorkspaceId.trim() || currentRequestWorkspaceId() || this.core.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.core.requireMember(actorId, workspaceId)
    const rawValue = this.core.stateValue(this.prefsKey(workspaceId, actorId))
    const empty = {
      workspaceId,
      starredViews: [] as Array<{ path: string; viewId: string; name?: string }>,
      starredRecords: [] as Array<{ path: string; recordId: string; label?: string; emoji?: string }>,
      pinnedAgents: [] as string[],
      viewOrder: {} as Record<string, string[]>,
      theme: undefined as 'light' | 'dark' | undefined,
      accent: undefined as 'blue' | 'purple' | 'green' | 'orange' | 'pink' | 'red' | undefined,
      pagePrefs: undefined as Record<string, unknown> | undefined,
    }
    if (!rawValue) return empty
    try {
      const parsed = JSON.parse(rawValue) as Record<string, unknown>
      const theme = parsed.theme === 'dark' || parsed.theme === 'light' ? parsed.theme : undefined
      const accent =
        parsed.accent === 'blue' ||
        parsed.accent === 'purple' ||
        parsed.accent === 'green' ||
        parsed.accent === 'orange' ||
        parsed.accent === 'pink' ||
        parsed.accent === 'red'
          ? parsed.accent
          : undefined
      const pagePrefs =
        parsed.pagePrefs && typeof parsed.pagePrefs === 'object' && !Array.isArray(parsed.pagePrefs)
          ? (parsed.pagePrefs as Record<string, unknown>)
          : undefined
      return {
        workspaceId,
        starredViews: this.sanitizeStarredViews(parsed.starredViews),
        starredRecords: this.sanitizeStarredRecords(parsed.starredRecords),
        pinnedAgents: this.sanitizePinnedAgents(parsed.pinnedAgents),
        viewOrder: this.sanitizeViewOrder(parsed.viewOrder),
        theme,
        accent,
        pagePrefs,
      }
    } catch {
      return empty
    }
  }

  saveWorkspacePrefs(
    actorId: string,
    patch: {
      starredViews?: unknown
      starredRecords?: unknown
      pinnedAgents?: unknown
      viewOrder?: unknown
      theme?: unknown
      accent?: unknown
      pagePrefs?: unknown
    },
    requestedWorkspaceId = '',
  ) {
    const current = this.workspacePrefs(actorId, requestedWorkspaceId)
    const theme = patch.theme === 'dark' || patch.theme === 'light' ? patch.theme : current.theme
    const accent =
      patch.accent === 'blue' ||
      patch.accent === 'purple' ||
      patch.accent === 'green' ||
      patch.accent === 'orange' ||
      patch.accent === 'pink' ||
      patch.accent === 'red'
        ? patch.accent
        : current.accent
    const pagePrefs =
      patch.pagePrefs && typeof patch.pagePrefs === 'object' && !Array.isArray(patch.pagePrefs)
        ? { ...(current.pagePrefs ?? {}), ...(patch.pagePrefs as Record<string, unknown>) }
        : current.pagePrefs
    const viewOrder =
      patch.viewOrder !== undefined
        ? { ...current.viewOrder, ...this.sanitizeViewOrder(patch.viewOrder) }
        : current.viewOrder
    const next = {
      starredViews: patch.starredViews !== undefined ? this.sanitizeStarredViews(patch.starredViews) : current.starredViews,
      starredRecords:
        patch.starredRecords !== undefined ? this.sanitizeStarredRecords(patch.starredRecords) : current.starredRecords,
      pinnedAgents: patch.pinnedAgents !== undefined ? this.sanitizePinnedAgents(patch.pinnedAgents) : current.pinnedAgents,
      viewOrder,
      ...(theme ? { theme } : {}),
      ...(accent ? { accent } : {}),
      ...(pagePrefs ? { pagePrefs } : {}),
    }
    this.core.writeState(this.prefsKey(current.workspaceId, actorId), JSON.stringify(next))
    return { workspaceId: current.workspaceId, ...next }
  }

  setAgentPinned(actorId: string, agentId: string, pinned: boolean, requestedWorkspaceId = '') {
    const cleanId = String(agentId ?? '').trim()
    if (!cleanId) throw new CollabError('需要代理 ID', 400)
    const current = this.workspacePrefs(actorId, requestedWorkspaceId)
    const nextPinned = pinned
      ? [...current.pinnedAgents.filter((item) => item !== cleanId), cleanId]
      : current.pinnedAgents.filter((item) => item !== cleanId)
    return this.saveWorkspacePrefs(actorId, { pinnedAgents: nextPinned }, current.workspaceId)
  }

  /** 远程工作区在本机留一份成员关系，方便文件权限查询。 */
  upsertPulledWorkspace(input: {
    accountId: string
    id: string
    name: string
    avatar?: string
    ownerId?: string
    role?: string
    createdAt?: number
  }): boolean {
    const cleanId = input.id.trim()
    if (!cleanId || cleanId === this.core.homeWorkspaceId()) return false
    const name = input.name.trim() || '在线'
    const now = input.createdAt || Date.now()
    let wrote = false
    const existing = this.db
      .prepare(`SELECT id, name, COALESCE(avatar, '') AS avatar FROM workspaces WHERE id = ?`)
      .get(cleanId) as { id: string; name?: string; avatar?: string } | undefined
    if (!existing) {
      const ownerId = input.ownerId || input.accountId
      this.db
        .prepare('INSERT INTO workspaces (id, name, owner_id, created_at, avatar) VALUES (?, ?, ?, ?, ?)')
        .run(cleanId, name, ownerId, now, input.avatar ?? '')
      this.core.setWorkspaceOwnerCache(cleanId, ownerId)
      wrote = true
    } else if (input.avatar !== undefined) {
      if (existing.name !== name || (existing.avatar ?? '') !== input.avatar) {
        this.db.prepare('UPDATE workspaces SET name = ?, avatar = ? WHERE id = ?').run(name, input.avatar, cleanId)
        wrote = true
      }
    } else if (existing.name !== name) {
      this.db.prepare('UPDATE workspaces SET name = ? WHERE id = ?').run(name, cleanId)
      wrote = true
    }
    const role = input.role === 'owner' || input.role === 'admin' || input.role === 'viewer' ? input.role : 'member'
    if (this.core.memberRole(input.accountId, cleanId) !== role) {
      this.db
        .prepare(
          `INSERT INTO workspace_members (workspace_id, account_id, role, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(workspace_id, account_id) DO UPDATE SET role = excluded.role`,
        )
        .run(cleanId, input.accountId, role, now)
      this.core.invalidateMemberCache(cleanId, input.accountId)
      wrote = true
    }
    return wrote
  }

  listWorkspaces(accountId: string): Workspace[] {
    const rows = this.db
      .prepare(
        `SELECT w.id, w.name, COALESCE(w.avatar, '') AS avatar, w.owner_id, w.created_at, m.role
         FROM workspace_members m
         JOIN workspaces w ON w.id = m.workspace_id
         WHERE m.account_id = ?
         ORDER BY w.created_at`,
      )
      .all(accountId) as Array<{
      id: string
      name: string
      avatar?: string
      owner_id: string
      created_at: number
      role: WorkspaceRole
    }>
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      ...(row.avatar ? { avatar: row.avatar } : {}),
      ownerId: row.owner_id,
      role: row.role,
      createdAt: row.created_at,
    }))
  }

  canManageWorkspaceActivation(accountId: string, workspaceId: string): boolean {
    if (!accountId || !workspaceId) return false
    if (this.core.isSuperAdmin(accountId)) return true
    const role = this.core.memberRole(accountId, workspaceId)
    return role === 'owner' || role === 'admin'
  }

  /**
   * 成员移出空间时，将其从该空间的所有群聊（非 1v1 私聊）成员表中移除并保留历史消息；
   * 若该成员是某群聊创建者，优先将群主转交给群内剩余成员（admin/最早成员）或资产接收人。
   */
  private cleanupMemberChannels(workspaceId: string, accountId: string, transferTo?: string): string[] {
    if (!workspaceId || !accountId) return []
    const wsDb = this.core.workspaceDataDb(workspaceId)
    const tableCount = wsDb
      .prepare(
        `SELECT COUNT(*) AS cnt FROM sqlite_master
         WHERE type = 'table' AND name IN ('channels', 'channel_members')`,
      )
      .get() as { cnt?: number } | undefined
    if (Number(tableCount?.cnt ?? 0) < 2) return []

    const hasFollows = Boolean(
      wsDb
        .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'channel_thread_follows' LIMIT 1`)
        .get(),
    )

    const affected = wsDb
      .prepare(
        `SELECT DISTINCT c.id, c.created_by
         FROM channels c
         LEFT JOIN channel_members cm
           ON cm.channel_id = c.id AND cm.member_type = 'account' AND cm.member_id = ?
         WHERE c.workspace_id = ?
           AND COALESCE(c.kind, 'channel') != 'dm'
           AND (cm.member_id IS NOT NULL OR c.created_by = ?)`,
      )
      .all(accountId, workspaceId, accountId) as Array<{ id: string; created_by?: string }>
    if (!affected.length) return []

    const delMember = wsDb.prepare(
      `DELETE FROM channel_members WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
    )
    const delFollow = hasFollows
      ? wsDb.prepare(`DELETE FROM channel_thread_follows WHERE channel_id = ? AND account_id = ?`)
      : null
    const nextOwnerStmt = wsDb.prepare(
      `SELECT member_id FROM channel_members
       WHERE channel_id = ? AND member_type = 'account' AND member_id != ?
       ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END ASC, added_at ASC, member_id ASC
       LIMIT 1`,
    )
    const updateCreator = wsDb.prepare(`UPDATE channels SET created_by = ? WHERE id = ?`)
    const promoteOwner = wsDb.prepare(
      `UPDATE channel_members SET role = 'owner' WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
    )

    const removedChannelIds: string[] = []
    for (const ch of affected) {
      const delRes = delMember.run(ch.id, accountId)
      delFollow?.run(ch.id, accountId)
      let ownerChanged = false
      if (ch.created_by === accountId) {
        const nextMember = nextOwnerStmt.get(ch.id, accountId) as { member_id?: string } | undefined
        if (nextMember?.member_id) {
          updateCreator.run(nextMember.member_id, ch.id)
          promoteOwner.run(ch.id, nextMember.member_id)
          ownerChanged = true
        } else if (transferTo && transferTo !== accountId) {
          updateCreator.run(transferTo, ch.id)
          ownerChanged = true
        }
      }
      if (Number(delRes.changes ?? 0) > 0 || ownerChanged) {
        removedChannelIds.push(ch.id)
      }
    }
    return removedChannelIds
  }

  cleanupExternalMembership(workspaceId: string, accountId: string) {
    const membership = this.db
      .prepare(
        `SELECT role, member_kind FROM workspace_members
         WHERE workspace_id = ? AND account_id = ?`,
      )
      .get(workspaceId, accountId) as { role?: string; member_kind?: string } | undefined
    if (membership?.member_kind !== 'external' || membership?.role === 'owner') return
    const recordGrant = this.db
      .prepare(
        `SELECT 1 AS ok FROM record_grants
         WHERE workspace_id = ? AND subject_type = 'account' AND subject_id = ?
         LIMIT 1`,
      )
      .get(workspaceId, accountId)
    const pluginGrant = this.db
      .prepare(
        `SELECT 1 AS ok FROM plugin_assignments
         WHERE workspace_id = ? AND subject_type = 'account' AND subject_id = ?
         LIMIT 1`,
      )
      .get(workspaceId, accountId)
    if (recordGrant || pluginGrant) return
    this.cleanupMemberChannels(workspaceId, accountId)
    this.db
      .prepare(
        `DELETE FROM workspace_members WHERE workspace_id = ? AND account_id = ? AND member_kind = 'external' AND role != 'owner'`,
      )
      .run(workspaceId, accountId)
    this.core.invalidateMemberCache(workspaceId, accountId)
    this.core.clearMemberPresence(workspaceId, accountId)
    this.deps.revokeMcpForMember(accountId, workspaceId)
  }

  private validInvite(token: string, kind: 'workspace' | 'guest', now: number) {
    const normalized = token.trim()
    if (!normalized) throw new CollabError('邀请链接无效', 400)
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, kind, role, collection, record_id, view_id, resource_role,
                expires_at, max_uses, use_count, created_by, revoked_at
         FROM workspace_invites
         WHERE token_hash = ? AND kind = ?`,
      )
      .get(tokenHash(normalized), kind) as
      | {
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
        }
      | undefined
    if (!row) throw new CollabError('邀请链接无效', 404)
    if (row.revoked_at || row.expires_at <= now || row.use_count >= row.max_uses) {
      throw new CollabError('邀请链接已过期或已使用', 410)
    }
    return row
  }

  private useInvite(inviteId: string) {
    const result = this.db
      .prepare('UPDATE workspace_invites SET use_count = use_count + 1 WHERE id = ? AND use_count < max_uses')
      .run(inviteId)
    if (!result.changes) throw new CollabError('邀请链接已使用', 410)
  }

  // ---------------------------------------------------------------------------
  // Native Async SqlDriverPort Workspace & Member Methods (ZERO Atomics.wait)
  // ---------------------------------------------------------------------------

  async createWorkspaceAsync(ownerId: string, name: string, now = Date.now(), externalTx?: SqlTx): Promise<Workspace> {
    await this.core.requireAccountAsync(ownerId)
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
      this.core.invalidateMemberCache(workspace.id, ownerId)
    }
    if (externalTx) {
      await write(externalTx)
    } else {
      await this.sql.transaction(write)
    }
    this.core.setWorkspaceOwnerCache(workspace.id, ownerId)
    this.core.authorization.primeMembershipCache(workspace.id, ownerId, { role: 'owner', kind: 'member' })
    return { ...workspace, role: 'owner' }
  }

  async updateWorkspaceAsync(
    actorId: string,
    workspaceId: string,
    patch: { name?: string; avatar?: string },
  ): Promise<Workspace> {
    await this.core.requireManagerAsync(actorId, workspaceId)
    if (patch.name !== undefined) {
      const trimmed = patch.name.trim()
      if (!trimmed) throw new CollabError('空间名称不能为空', 400)
      if (trimmed.length > 40) throw new CollabError('空间名称不能超过 40 个字符', 400)
      await this.sql.execute('UPDATE workspaces SET name = ? WHERE id = ?', [trimmed, workspaceId])
    }
    if (patch.avatar !== undefined) {
      const avatar = String(patch.avatar ?? '').trim()
      if (avatar.length > 512_000) throw new CollabError('空间头像图片过大', 400)
      await this.sql.execute('UPDATE workspaces SET avatar = ? WHERE id = ?', [avatar, workspaceId])
    }
    const workspace = (await this.listWorkspacesAsync(actorId)).find((row) => row.id === workspaceId)
    if (!workspace) throw new CollabError('空间不存在', 404)
    return workspace
  }

  /**
   * 异步硬删除空间及其控制面记录、成员、授权与底层分片（SQLite 分片目录 / PostgreSQL `ws_<id>` schema）。
   * 零 `sqlite_master` / `PRAGMA` 运行时反射。
   */
  async deleteWorkspaceAsync(actorId: string, workspaceId: string, confirmName: string) {
    await this.core.requireRoleAsync(actorId, workspaceId, 'owner')
    const row = await this.sql.queryOne<{ name?: string }>('SELECT name FROM workspaces WHERE id = ?', [workspaceId])
    if (!row) throw new CollabError('空间不存在', 404)
    if (confirmName !== row.name) throw new CollabError('请输入完整的空间名称以确认删除', 400)
    const records = await this.sql.query<{ collection: string; record_id: string }>(
      'SELECT collection, record_id FROM resource_policies WHERE workspace_id = ?',
      [workspaceId],
    )
    const sessionIds = records.filter((record) => record.collection === '/agents').map((record) => record.record_id)
    const activeState = await this.core.stateValueAsync('active')
    const homeState = await this.core.stateValueAsync('home')

    // All control-plane workspace-scoped tables present in both PG_SCHEMA_DDL and SQLite migrations
    const controlPlaneWsTables = [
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

    const uniqueRecordIds = [...new Set(records.map((r) => r.record_id).filter(Boolean))]
    const pageIds = [...new Set(records.filter((r) => r.collection === '/pages').map((r) => r.record_id))]
    const taskIds = [...new Set(records.filter((r) => r.collection === '/tasks').map((r) => r.record_id))]
    const tagIds = [...new Set(records.filter((r) => r.collection === '/tags').map((r) => r.record_id))]

    const deleteByInList = async (tx: SqlTx, table: string, column: string, values: string[]) => {
      if (!values.length) return
      const b = createSqlParams(tx.dialect)
      const pred = b.inList(values)
      await executeNativeOrFallback(tx, `DELETE FROM ${table} WHERE ${column} ${pred}`, b.params)
    }

    try {
      await this.sql.transaction(async (tx) => {
        for (const table of controlPlaneWsTables) {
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
        if (tx.dialect === 'sqlite') {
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
        if (activeState === workspaceId) await this.core.writeStateAsync('active', '', tx)
        if (homeState === workspaceId) await this.core.writeStateAsync('home', '', tx)
      })
    } catch (error) {
      this.core.stateValueCache.clear()
      this.core.accountActiveWorkspaceCache.clear()
      throw error
    }

    this.core.invalidateWorkspaceCaches(workspaceId)
    await this.core.dropWorkspaceSql(workspaceId)
    const next = (await this.listWorkspacesAsync(actorId))[0]
    if (next) await this.core.setActiveAsync(actorId, next.id)
    return { id: workspaceId, deleted: true as const, sessionIds, activeWorkspaceId: next?.id ?? '' }
  }

  async addMemberAsync(actorId: string, workspaceId: string, accountId: string, now = Date.now()) {
    await this.core.requireManagerAsync(actorId, workspaceId)
    await this.core.requireAccountAsync(accountId)
    await this.sql.execute(
      `INSERT INTO workspace_members (workspace_id, account_id, role, created_at)
       VALUES (?, ?, 'member', ?)
       ON CONFLICT(workspace_id, account_id) DO UPDATE SET
         role = CASE WHEN workspace_members.member_kind = 'external' AND workspace_members.role != 'owner' THEN 'member' ELSE workspace_members.role END,
         member_kind = CASE WHEN workspace_members.member_kind = 'external' THEN 'member' ELSE workspace_members.member_kind END`,
      [workspaceId, accountId, now],
    )
    this.core.invalidateMemberCache(workspaceId, accountId)
    this.core.authorization.invalidateWorkspace(workspaceId)
    return this.membersAsync(actorId, workspaceId)
  }

  async addMemberByEmailAsync(actorId: string, workspaceId: string, email: string, now = Date.now()) {
    const normalized = email.trim().toLowerCase()
    if (!normalized) throw new CollabError('邮箱不能为空', 400)
    const row = await this.sql.queryOne<{ id: string }>('SELECT id FROM accounts WHERE email = ?', [normalized])
    if (!row) throw new CollabError('没有这个邮箱，对方需要先注册', 404)
    return this.addMemberAsync(actorId, workspaceId, row.id, now)
  }

  async createWorkspaceInviteAsync(
    actorId: string,
    workspaceId: string,
    role: 'member' | 'viewer' = 'viewer',
    expiresInHours = 168,
    now = Date.now(),
  ) {
    await this.core.requireManagerAsync(actorId, workspaceId)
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
    await this.sql.execute(
      `INSERT INTO workspace_invites
        (id, token_hash, workspace_id, kind, role, collection, record_id, resource_role,
         expires_at, max_uses, use_count, created_by, created_at)
       VALUES (?, ?, ?, 'workspace', ?, '', '', 'viewer', ?, 1, 0, ?, ?)`,
      [invite.id, tokenHash(raw), workspaceId, role, invite.expiresAt, actorId, now],
    )
    return invite
  }

  private async validInviteAsync(token: string, kind: 'workspace' | 'guest', now: number) {
    const normalized = token.trim()
    if (!normalized) throw new CollabError('邀请链接无效', 400)
    const row = await this.sql.queryOne<{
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

  private async useInviteAsync(inviteId: string, tx: SqlTx): Promise<void> {
    const result = await tx.execute(
      'UPDATE workspace_invites SET use_count = use_count + 1 WHERE id = ? AND use_count < max_uses',
      [inviteId],
    )
    if (!result.changes) throw new CollabError('邀请链接已使用', 410)
  }

  async acceptWorkspaceInviteAsync(actorId: string, token: string, now = Date.now()) {
    await this.core.requireAccountAsync(actorId)
    const guest = await this.sql.queryOne<{ ok?: number }>('SELECT 1 AS ok FROM guest_sessions WHERE account_id = ?', [
      actorId,
    ])
    if (guest) throw new CollabError('临时访客不能加入其他空间', 403)
    const invite = await this.validInviteAsync(token, 'workspace', now)
    try {
      await this.sql.transaction(async (tx) => {
        await tx.execute(
          `INSERT INTO workspace_members (workspace_id, account_id, role, member_kind, created_at)
           VALUES (?, ?, ?, 'member', ?)
           ON CONFLICT(workspace_id, account_id) DO UPDATE SET
             role = CASE WHEN workspace_members.member_kind = 'external' AND workspace_members.role != 'owner' THEN excluded.role ELSE workspace_members.role END,
             member_kind = CASE WHEN workspace_members.member_kind = 'external' THEN 'member' ELSE workspace_members.member_kind END`,
          [invite.workspace_id, actorId, invite.role, now],
        )
        await this.useInviteAsync(invite.id, tx)
        await this.core.rememberActiveAsync(actorId, invite.workspace_id, tx)
      })
    } catch (error) {
      this.core.accountActiveWorkspaceCache.delete(actorId)
      this.core.stateValueCache.delete('active')
      throw error
    }
    this.core.invalidateMemberCache(invite.workspace_id, actorId)
    this.core.authorization.invalidateWorkspace(invite.workspace_id)
    return { workspaceId: invite.workspace_id, role: invite.role }
  }

  async createGuestInviteAsync(
    actorId: string,
    collection: string,
    recordId: string,
    resourceRole: 'viewer' | 'editor' = 'viewer',
    expiresInHours = 24,
    now = Date.now(),
    viewId = '',
  ) {
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    if (viewId.trim()) throw new CollabError('视图不支持独立访客邀请，请使用访问规则分享', 400)
    const targetResource = { type: 'record' as const, workspaceId, ...this.core.recordKey(collection, recordId) }
    if (targetResource.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (targetResource.collection === '/comments' || targetResource.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    await this.core.assertExternalShareAllowedAsync(workspaceId, targetResource.collection)
    const effectiveResourceRole: 'viewer' | 'editor' =
      targetResource.collection === '/agents' ? 'viewer' : resourceRole
    const decision = await this.core.authorization.authorizeAsync(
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
    await this.sql.execute(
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

  async acceptGuestInviteAsync(token: string, displayName = '', now = Date.now()) {
    const invite = await this.validInviteAsync(token, 'guest', now)
    const accountId = id('guest')
    const sessionId = id('gss')
    const accountToken = randomBytes(24).toString('hex')
    const name = displayName.trim().slice(0, 40) || `临时访客-${accountId.slice(-4)}`
    const grantCollection = invite.collection
    const grantRecordId = invite.record_id
    await this.sql.transaction(async (tx) => {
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
      await this.useInviteAsync(invite.id, tx)
    })
    this.core.authorization.invalidate(invite.workspace_id, grantCollection)
    this.core.invalidateAccountCaches(accountId)
    this.core.invalidateMemberCache(invite.workspace_id, accountId)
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

  async membersAsync(actorId: string, workspaceId: string, now = Date.now()) {
    await this.core.requireMemberAsync(actorId, workspaceId)
    await this.deps.flushLastSeenUpdatesAsync?.()
    const rows = await this.sql.query<{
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
    }>(
      `SELECT a.id,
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
       JOIN accounts a ON a.id = m.account_id
       WHERE m.workspace_id = ?
       ORDER BY m.created_at`,
      [workspaceId],
    )
    const ONLINE_WINDOW_MS = 5 * 60 * 1000
    return rows.map(({ auth_seen_at, guest_seen_at, guest_expires_at, activity_at, ...row }) => {
      const createdAt = Number(row.created_at)
      const last_active_at = Math.max(
        Number(auth_seen_at),
        Number(guest_seen_at),
        Number(activity_at),
        createdAt,
      )
      const status: 'online' | 'active' | 'expired' =
        row.member_kind === 'guest' && Number(guest_expires_at) > 0 && Number(guest_expires_at) < now
          ? 'expired'
          : last_active_at > createdAt && now - last_active_at <= ONLINE_WINDOW_MS
            ? 'online'
            : 'active'
      return { ...row, created_at: createdAt, last_active_at, status }
    })
  }

  async memberProfileAsync(actorId: string, workspaceId: string, memberId: string, now = Date.now()) {
    await this.core.requireMemberAsync(actorId, workspaceId)
    await this.deps.flushLastSeenUpdatesAsync?.()
    const row = await this.sql.queryOne<{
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
    }>(
      `SELECT a.id,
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
       JOIN accounts a ON a.id = m.account_id
       WHERE m.workspace_id = ? AND m.account_id = ?
       LIMIT 1`,
      [workspaceId, memberId],
    )
    if (!row) return null
    const ONLINE_WINDOW_MS = 5 * 60 * 1000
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

  async currentMembersAsync() {
    const actorId = currentAccountId()
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (!actorId || !workspaceId) return []
    return this.membersAsync(actorId, workspaceId)
  }

  async cleanupMemberChannelsAsync(workspaceId: string, accountId: string, transferTo?: string): Promise<string[]> {
    if (!workspaceId || !accountId) return []
    const wsSql = this.core.workspaceSql(workspaceId)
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

  async removeMemberAsync(
    actorId: string,
    workspaceId: string,
    accountId: string,
    options: { transferToAccountId?: string; transferAccessRules?: boolean } = {},
  ) {
    const actorRole = await this.core.requireManagerAsync(actorId, workspaceId)
    const target = await this.sql.queryOne<{ role: string; member_kind: string }>(
      'SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?',
      [workspaceId, accountId],
    )
    if (!target) throw new CollabError('成员不存在', 404)
    if (target.role === 'owner') throw new CollabError('不能移除工作区所有者', 400)
    if (actorRole === 'admin' && target.role === 'admin') throw new CollabError('管理员不能移除其他管理员', 403)

    const wsOwnerId = (await this.core.getWorkspaceOwnerIdAsync(workspaceId))?.trim() || ''
    let transferTo = options.transferToAccountId?.trim() || wsOwnerId || actorId
    if (transferTo === accountId || !(await this.core.isMemberAsync(transferTo, workspaceId))) {
      transferTo = wsOwnerId && wsOwnerId !== accountId ? wsOwnerId : actorId
    }

    const ownedPolicies = await this.sql.query<{ collection: string; record_id: string; access_mode?: string }>(
      `SELECT collection, record_id, access_mode FROM resource_policies
       WHERE workspace_id = ? AND owner_account_id = ?`,
      [workspaceId, accountId],
    )
    const now = Date.now()
    await this.sql.transaction(async (tx) => {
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
      await this.core.authorization.revokeActorScopesByIssuerAsync(workspaceId, accountId, now, tx)
      await tx.execute('DELETE FROM workspace_members WHERE workspace_id = ? AND account_id = ?', [
        workspaceId,
        accountId,
      ])
      if (this.deps.revokeMcpForMemberAsync) {
        await this.deps.revokeMcpForMemberAsync(accountId, workspaceId, now, tx)
      }
      if (target.member_kind === 'guest') {
        await tx.execute('DELETE FROM guest_sessions WHERE account_id = ?', [accountId])
        await tx.execute('DELETE FROM accounts WHERE id = ?', [accountId])
      }
    })
    const removedChannelIds = await this.cleanupMemberChannelsAsync(workspaceId, accountId, transferTo)
    this.core.invalidateMemberCache(workspaceId, accountId)
    this.core.clearMemberPresence(workspaceId, accountId)
    if (target.member_kind === 'guest') {
      this.core.invalidateAccountCaches(accountId)
    }
    this.core.authorization.invalidateWorkspace(workspaceId)
    return {
      id: accountId,
      transferredTo: transferTo,
      transferredRecords: ownedPolicies.length,
      removedChannelIds,
    }
  }

  async updateMemberRoleAsync(actorId: string, workspaceId: string, accountId: string, role: WorkspaceRole) {
    await this.core.requireRoleAsync(actorId, workspaceId, 'owner')
    const target = await this.sql.queryOne<{ role: string; member_kind?: string }>(
      'SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?',
      [workspaceId, accountId],
    )
    if (!target) throw new CollabError('成员不存在', 404)
    if (target.role === 'owner' && role !== 'owner') throw new CollabError('请先把所有者角色转交给其他成员', 400)
    if (role === 'owner' && accountId !== actorId) {
      if (target.member_kind && target.member_kind !== 'member') {
        throw new CollabError('只能将所有者角色转交给空间正式成员', 400)
      }
      await this.sql.transaction(async (tx) => {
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
      this.core.invalidateMemberCache(workspaceId, actorId)
      this.core.invalidateMemberCache(workspaceId, accountId)
      this.core.authorization.invalidateWorkspace(workspaceId)
      this.core.setWorkspaceOwnerCache(workspaceId, accountId)
      return (await this.membersAsync(accountId, workspaceId)).find((row) => row.id === accountId)!
    }
    await this.sql.execute('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND account_id = ?', [
      role,
      workspaceId,
      accountId,
    ])
    this.core.invalidateMemberCache(workspaceId, accountId)
    this.core.authorization.invalidateWorkspace(workspaceId)
    return (await this.membersAsync(actorId, workspaceId)).find((row) => row.id === accountId)!
  }

  async workspaceOwnerIdAsync(workspaceId: string): Promise<string | null> {
    const ownerId = await this.core.getWorkspaceOwnerIdAsync(workspaceId)
    return ownerId?.trim() || null
  }

  async workspaceProfileAsync(actorId: string) {
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    await this.core.requireMemberAsync(actorId, workspaceId)
    const entry = await this.core.getMemberDisplayAsync(workspaceId, actorId)
    if (!entry || !entry.isMember) throw new CollabError('不在这个工作区', 403)
    const email = entry.accountEmail
    const fallbackName = entry.accountName.trim() || email
    return {
      workspaceId,
      accountId: actorId,
      email,
      name: entry.displayName.trim(),
      fallbackName,
      avatar: entry.memberAvatar,
    }
  }

  async workspacePersonAsync(
    actorId: string,
  ): Promise<{ accountId: string; workspaceId: string; name: string; avatar?: string } | null> {
    const requested = currentRequestWorkspaceId()
    const workspaceId =
      requested && (await this.core.isMemberAsync(actorId, requested))
        ? requested
        : await this.core.accountActiveWorkspaceAsync(actorId)
    if (workspaceId) {
      const entry = await this.core.getMemberDisplayAsync(workspaceId, actorId)
      if (!entry) return null
      if (entry.isMember) {
        const name = entry.displayName || entry.accountName || entry.accountEmail || '用户'
        const avatar = entry.memberAvatar.trim()
        return { accountId: actorId, workspaceId, name, ...(avatar ? { avatar } : {}) }
      }
      const name = entry.accountName || entry.accountEmail || '用户'
      const avatar = entry.accountAvatar.trim()
      return { accountId: actorId, workspaceId, name, ...(avatar ? { avatar } : {}) }
    }
    const account = await this.core.getAccountBasicAsync(actorId)
    if (!account) return null
    const name = account.name || account.email || '用户'
    const avatar = account.avatar.trim()
    return { accountId: actorId, workspaceId: workspaceId ?? '', name, ...(avatar ? { avatar } : {}) }
  }

  async publicMemberProfileAsync(
    workspaceId: string,
    accountId: string,
  ): Promise<{ accountId: string; name: string; avatar: string } | null> {
    const cleanId = String(accountId ?? '').trim()
    if (!cleanId) return null
    const ws = String(workspaceId ?? '').trim()
    if (ws) {
      const entry = await this.core.getMemberDisplayAsync(ws, cleanId)
      if (!entry) return null
      if (entry.isMember) {
        const name = (entry.displayName || entry.accountName || entry.accountEmail || '').trim()
        return { accountId: cleanId, name, avatar: entry.memberAvatar.trim() }
      }
      const name = (entry.accountName || entry.accountEmail || '').trim()
      return { accountId: cleanId, name, avatar: entry.accountAvatar.trim() }
    }
    const account = await this.core.getAccountBasicAsync(cleanId)
    if (!account) return null
    const name = (account.name || account.email || '').trim()
    return { accountId: cleanId, name, avatar: account.avatar.trim() }
  }

  async saveWorkspaceProfileAsync(actorId: string, patch: { name?: string; avatar?: string }) {
    const current = await this.workspaceProfileAsync(actorId)
    const name = patch.name !== undefined ? patch.name.trim().slice(0, 40) : current.name
    let avatar = patch.avatar !== undefined ? patch.avatar.trim() : current.avatar
    if (avatar && !avatar.startsWith('data:image/')) avatar = ''
    if (avatar.length > 240_000) throw new CollabError('头像太大', 400)
    const display = name
    await this.sql.execute(
      `UPDATE workspace_members SET display_name = ?, avatar = ? WHERE workspace_id = ? AND account_id = ?`,
      [display, avatar, current.workspaceId, actorId],
    )
    this.core.invalidateMemberCache(current.workspaceId, actorId)
    return { ...current, name: display, avatar }
  }

  async workspacePrefsAsync(actorId: string, requestedWorkspaceId = '') {
    const workspaceId =
      requestedWorkspaceId.trim() || currentRequestWorkspaceId() || (await this.core.activeWorkspaceIdAsync())
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    await this.core.requireMemberAsync(actorId, workspaceId)
    const rawValue = await this.core.stateValueAsync(this.prefsKey(workspaceId, actorId))
    const empty = {
      workspaceId,
      starredViews: [] as Array<{ path: string; viewId: string; name?: string }>,
      starredRecords: [] as Array<{ path: string; recordId: string; label?: string; emoji?: string }>,
      pinnedAgents: [] as string[],
      viewOrder: {} as Record<string, string[]>,
      theme: undefined as 'light' | 'dark' | undefined,
      accent: undefined as 'blue' | 'purple' | 'green' | 'orange' | 'pink' | 'red' | undefined,
      pagePrefs: undefined as Record<string, unknown> | undefined,
    }
    if (!rawValue) return empty
    try {
      const parsed = JSON.parse(rawValue) as Record<string, unknown>
      const theme = parsed.theme === 'dark' || parsed.theme === 'light' ? parsed.theme : undefined
      const accent =
        parsed.accent === 'blue' ||
        parsed.accent === 'purple' ||
        parsed.accent === 'green' ||
        parsed.accent === 'orange' ||
        parsed.accent === 'pink' ||
        parsed.accent === 'red'
          ? parsed.accent
          : undefined
      const pagePrefs =
        parsed.pagePrefs && typeof parsed.pagePrefs === 'object' && !Array.isArray(parsed.pagePrefs)
          ? (parsed.pagePrefs as Record<string, unknown>)
          : undefined
      return {
        workspaceId,
        starredViews: this.sanitizeStarredViews(parsed.starredViews),
        starredRecords: this.sanitizeStarredRecords(parsed.starredRecords),
        pinnedAgents: this.sanitizePinnedAgents(parsed.pinnedAgents),
        viewOrder: this.sanitizeViewOrder(parsed.viewOrder),
        theme,
        accent,
        pagePrefs,
      }
    } catch {
      return empty
    }
  }

  async saveWorkspacePrefsAsync(
    actorId: string,
    patch: {
      starredViews?: unknown
      starredRecords?: unknown
      pinnedAgents?: unknown
      viewOrder?: unknown
      theme?: unknown
      accent?: unknown
      pagePrefs?: unknown
    },
    requestedWorkspaceId = '',
  ) {
    const current = await this.workspacePrefsAsync(actorId, requestedWorkspaceId)
    const theme = patch.theme === 'dark' || patch.theme === 'light' ? patch.theme : current.theme
    const accent =
      patch.accent === 'blue' ||
      patch.accent === 'purple' ||
      patch.accent === 'green' ||
      patch.accent === 'orange' ||
      patch.accent === 'pink' ||
      patch.accent === 'red'
        ? patch.accent
        : current.accent
    const pagePrefs =
      patch.pagePrefs && typeof patch.pagePrefs === 'object' && !Array.isArray(patch.pagePrefs)
        ? { ...(current.pagePrefs ?? {}), ...(patch.pagePrefs as Record<string, unknown>) }
        : current.pagePrefs
    const viewOrder =
      patch.viewOrder !== undefined
        ? { ...current.viewOrder, ...this.sanitizeViewOrder(patch.viewOrder) }
        : current.viewOrder
    const next = {
      starredViews: patch.starredViews !== undefined ? this.sanitizeStarredViews(patch.starredViews) : current.starredViews,
      starredRecords:
        patch.starredRecords !== undefined ? this.sanitizeStarredRecords(patch.starredRecords) : current.starredRecords,
      pinnedAgents: patch.pinnedAgents !== undefined ? this.sanitizePinnedAgents(patch.pinnedAgents) : current.pinnedAgents,
      viewOrder,
      ...(theme ? { theme } : {}),
      ...(accent ? { accent } : {}),
      ...(pagePrefs ? { pagePrefs } : {}),
    }
    await this.core.writeStateAsync(this.prefsKey(current.workspaceId, actorId), JSON.stringify(next))
    return { workspaceId: current.workspaceId, ...next }
  }

  async setAgentPinnedAsync(actorId: string, agentId: string, pinned: boolean, requestedWorkspaceId = '') {
    const cleanId = String(agentId ?? '').trim()
    if (!cleanId) throw new CollabError('需要代理 ID', 400)
    const current = await this.workspacePrefsAsync(actorId, requestedWorkspaceId)
    const nextPinned = pinned
      ? [...current.pinnedAgents.filter((item) => item !== cleanId), cleanId]
      : current.pinnedAgents.filter((item) => item !== cleanId)
    return this.saveWorkspacePrefsAsync(actorId, { pinnedAgents: nextPinned }, current.workspaceId)
  }

  async listWorkspacesAsync(accountId: string): Promise<Workspace[]> {
    const rows = await this.sql.query<{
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

  async canManageWorkspaceActivationAsync(accountId: string, workspaceId: string): Promise<boolean> {
    if (!accountId || !workspaceId) return false
    if (await this.core.isSuperAdminAsync(accountId)) return true
    const role = await this.core.memberRoleAsync(accountId, workspaceId)
    return role === 'owner' || role === 'admin'
  }

  async cleanupExternalMembershipAsync(workspaceId: string, accountId: string, tx?: SqlTx): Promise<void> {
    const conn = tx ?? this.sql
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
    await this.cleanupMemberChannelsAsync(workspaceId, accountId)
    await conn.execute(
      `DELETE FROM workspace_members WHERE workspace_id = ? AND account_id = ? AND member_kind = 'external' AND role != 'owner'`,
      [workspaceId, accountId],
    )
    this.core.invalidateMemberCache(workspaceId, accountId)
    this.core.clearMemberPresence(workspaceId, accountId)
    if (this.deps.revokeMcpForMemberAsync) {
      await this.deps.revokeMcpForMemberAsync(accountId, workspaceId, Date.now(), tx)
    }
  }
}
