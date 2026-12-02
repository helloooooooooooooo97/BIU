import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { currentAccountId, currentRequestWorkspaceId, superAdminEmail, superAdminPassword, wrapPreparedStmtCache } from '@biu/host-plugin-loader/data-dir'
import { ResourceActivationStore } from '@biu/host-plugin-loader/activation'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'
import { AuthorizationService, ROLE_RANK, type ResourcePolicyInput, type ResourceRole, type WorkspaceRole } from './authorization.ts'
import {
  PERMISSION_MANAGED_COLLECTIONS,
  agentShareRoleCeiling,
  defaultWorkspacePermissionPolicy,
  isPolicyAgentEditShareAllowed,
  isPolicyExternalShareAllowed,
  normalizeWorkspacePermissionPolicy,
  type CollectionPermissionSetting,
  type WorkspacePermissionPolicy,
} from './workspace-permissions.ts'
import {
  CollabError,
  DEFAULT_LOCK_MS,
  DEFAULT_MCP_CREDENTIAL_MS,
  DEFAULT_SESSION_MS,
  PRESENCE_STALE_MS,
  hashPassword,
  hashPasswordAsync,
  id,
  inviteToken,
  isRegisteredBuiltinPlugin,
  registerBuiltinPluginLookup,
  tokenHash,
  verifyPassword,
  verifyPasswordAsync,
  type AccessRequestRecord,
  type AccessRequestRole,
  type AccessRequestStatus,
  type Account,
  type BatchPermissionApplyInput,
  type BatchPermissionApplyResult,
  type BatchPermissionPreviewResult,
  type BatchPermissionSubject,
  type EditLock,
  type PluginAssignmentSubject,
  type PresenceRow,
  type RecordHead,
  type SyncOp,
  type Workspace,
} from './store-types.ts'

export {
  CollabError,
  DEFAULT_LOCK_MS,
  DEFAULT_MCP_CREDENTIAL_MS,
  DEFAULT_SESSION_MS,
  PRESENCE_STALE_MS,
  isRegisteredBuiltinPlugin,
  registerBuiltinPluginLookup,
  type AccessRequestRecord,
  type AccessRequestRole,
  type AccessRequestStatus,
  type Account,
  type BatchPermissionApplyInput,
  type BatchPermissionApplyResult,
  type BatchPermissionPreviewResult,
  type BatchPermissionSubject,
  type EditLock,
  type PluginAssignmentSubject,
  type PresenceRow,
  type RecordHead,
  type SyncOp,
  type Workspace,
  PERMISSION_MANAGED_COLLECTIONS,
  type CollectionPermissionSetting,
  type WorkspacePermissionPolicy,
}

type PresenceEntry = {
  accountId: string
  collection: string
  recordId: string
  seenAt: number
}

type CachedTokenAuth = {
  account: Account
  kind: 'auth' | 'guest'
  sessionId?: string
  expiresAt: number | null
  lastSeenAt: number
  cachedAt: number
  authzMode: string
}

const HOT_CACHE_MAX_ENTRIES = 4096
const TOKEN_AUTH_CACHE_MAX_ENTRIES = 2048
const TOKEN_AUTH_CACHE_TTL_MS = 5_000

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
  if (map.has(key)) map.delete(key)
  else if (map.size >= max) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

export class CollabStore {
  readonly authorization: AuthorizationService
  readonly activations: ResourceActivationStore
  private lastActiveAccount: { accountId: string; at: number } | null = null
  private permissionPolicyCache = new Map<string, WorkspacePermissionPolicy>()
  private presenceByWorkspace = new Map<string, Map<string, PresenceEntry>>()
  private memberRoleCache = new Map<string, WorkspaceRole | null>()
  private memberDisplayCache = new Map<string, { name: string; avatar: string }>()
  private accountBasicCache = new Map<string, { id: string; name: string; createdAt: number }>()
  private tokenAuthCache = new Map<string, CachedTokenAuth>()
  private db: DatabaseSync

  constructor(rawDb: DatabaseSync) {
    // 复用高频 SQLite prepared statement，避免 200+ 处鉴权/成员查询每次重复编译 SQL。
    this.db = wrapPreparedStmtCache(rawDb, 512)
    this.activations = new ResourceActivationStore(this.db)
    this.authorization = new AuthorizationService(this.db, (accountId) => {
      const requested = currentRequestWorkspaceId()
      if (requested && this.isMember(accountId, requested)) return requested
      return this.accountActiveWorkspace(accountId)
    })
    this.ensureBuiltInRoot()
    this.ensureActivityTable()
    this.ensureWorkspaceAvatarColumn()
    this.ensureWorkspacePermissionPolicyTable()
    this.authorization.setWorkspaceAgentShareCap((wsId) => agentShareRoleCeiling(this.workspacePermissionPolicy(wsId)))
  }

  private ensureWorkspacePermissionPolicyTable() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_permission_policies (
        workspace_id TEXT PRIMARY KEY,
        policy_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `)
  }

  workspacePermissionPolicy(workspaceId: string): WorkspacePermissionPolicy {
    const wsId = String(workspaceId ?? '').trim()
    if (!wsId) return defaultWorkspacePermissionPolicy()
    const cached = this.permissionPolicyCache.get(wsId)
    if (cached) return cached
    const row = this.db
      .prepare('SELECT policy_json FROM workspace_permission_policies WHERE workspace_id = ?')
      .get(wsId) as { policy_json?: string } | undefined
    let parsed: unknown = null
    if (row?.policy_json) {
      try {
        parsed = JSON.parse(row.policy_json)
      } catch {
        parsed = null
      }
    }
    const policy = normalizeWorkspacePermissionPolicy(parsed)
    this.permissionPolicyCache.set(wsId, policy)
    return policy
  }

  isExternalShareAllowed(workspaceId: string, collection: string): boolean {
    if (!workspaceId) return true
    return isPolicyExternalShareAllowed(this.workspacePermissionPolicy(workspaceId), collection)
  }

  private assertExternalShareAllowed(workspaceId: string, collection: string) {
    if (!this.isExternalShareAllowed(workspaceId, collection)) {
      throw new CollabError('当前空间已关闭该数据类型的外部分享，请联系管理员在设置 → 工作区 → 权限中开启', 403)
    }
  }

  private validateAgentShareRole(
    workspaceId: string,
    role: ResourceRole,
    collaboratorKind: 'internal' | 'external' | 'guest',
  ): ResourceRole {
    if (collaboratorKind === 'guest') return 'viewer'
    if (role === 'manager' || role === 'owner') {
      throw new CollabError('代理不支持授予「可管理」权限，仅创建者本人可直接对话与操作；他人可通过「可查看（可 Fork）」或「可编辑」协作', 403)
    }
    const policy = this.workspacePermissionPolicy(workspaceId)
    if (role === 'editor') {
      if (!isPolicyAgentEditShareAllowed(policy)) {
        throw new CollabError('当前空间已关闭代理的「可编辑」分享权限', 403)
      }
      return 'editor'
    }
    return 'viewer'
  }

  getWorkspacePermissions(actorId: string, workspaceId: string) {
    this.requireMember(actorId, workspaceId)
    const role = this.memberRole(actorId, workspaceId)
    return {
      workspaceId,
      policy: this.workspacePermissionPolicy(workspaceId),
      canEdit: role === 'owner' || role === 'admin',
    }
  }

  updateWorkspacePermissions(actorId: string, workspaceId: string, patch: unknown, now = Date.now()) {
    this.requireMember(actorId, workspaceId)
    const role = this.memberRole(actorId, workspaceId)
    if (role !== 'owner' && role !== 'admin') {
      throw new CollabError('只有空间所有者或管理员可以修改空间权限设置', 403)
    }
    const prev = this.workspacePermissionPolicy(workspaceId)
    const next = normalizeWorkspacePermissionPolicy(patch, prev)
    this.db
      .prepare(
        `INSERT INTO workspace_permission_policies (workspace_id, policy_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
      )
      .run(workspaceId, JSON.stringify(next), now)
    this.permissionPolicyCache.set(workspaceId, next)
    this.authorization.invalidate(workspaceId, '/agents')
    this.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'workspace.permissions.update',
      detail: `更新空间权限设置（外部分享：${next.allowExternalShare ? '开' : '关'}，代理可编辑：${isPolicyAgentEditShareAllowed(next) ? '开' : '关'}）`,
    })
    return {
      workspaceId,
      policy: next,
      canEdit: true,
    }
  }

  private ensureWorkspaceAvatarColumn() {
    const wsCols = (this.db.prepare('PRAGMA table_info(workspaces)').all() as Array<{ name: string }>).map((c) => c.name)
    if (wsCols.length > 0 && !wsCols.includes('avatar')) {
      this.db.exec(`ALTER TABLE workspaces ADD COLUMN avatar TEXT NOT NULL DEFAULT ''`)
    }
  }

  private ensureActivityTable() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_activity_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        via TEXT NOT NULL DEFAULT 'user',
        category TEXT NOT NULL,
        action TEXT NOT NULL,
        collection TEXT NOT NULL DEFAULT '',
        record_id TEXT NOT NULL DEFAULT '',
        record_title TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        count INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_activity_actor
        ON workspace_activity_log(workspace_id, actor_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_activity_actor_record
        ON workspace_activity_log(workspace_id, actor_id, collection, record_id, updated_at DESC);
    `)
  }

  isSuperAdmin(accountId?: string | null) {
    const id = accountId || currentAccountId()
    if (!id) return false
    const row = this.db.prepare('SELECT email FROM accounts WHERE id = ?').get(id) as { email?: string } | undefined
    return String(row?.email ?? '').trim().toLowerCase() === superAdminEmail()
  }

  async registerAsync(name: string, now = Date.now(), password = '', email = ''): Promise<Account & { token: string }> {
    const secret = password.trim()
    const normalized = email.trim().toLowerCase()
    if (secret && secret.length < 6) throw new CollabError('密码至少 6 位', 400)
    if (secret && !normalized) throw new CollabError('邮箱不能为空', 400)
    if (normalized && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) throw new CollabError('邮箱格式不对', 400)
    if (normalized) {
      const taken = this.db.prepare('SELECT id FROM accounts WHERE email = ?').get(normalized) as { id: string } | undefined
      if (taken) throw new CollabError('这个邮箱已经注册过', 409)
    }
    const trimmed = name.trim() || normalized
    if (!trimmed) throw new CollabError('名字不能为空', 400)
    const passwordHash = secret ? await hashPasswordAsync(secret) : ''
    if (normalized) {
      const taken = this.db.prepare('SELECT id FROM accounts WHERE email = ?').get(normalized) as { id: string } | undefined
      if (taken) throw new CollabError('这个邮箱已经注册过', 409)
    }
    const account = {
      id: id('acc'),
      name: trimmed,
      email: normalized,
      avatar: '',
      token: randomBytes(24).toString('hex'),
      createdAt: now,
    }
    this.db
      .prepare('INSERT INTO accounts (id, name, token, password_hash, created_at, email, password_recall, avatar) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(account.id, account.name, account.token, passwordHash, account.createdAt, normalized || null, secret, '')
    return account
  }

  async loginAsync(email: string, password: string, deviceName = '浏览器'): Promise<Account & { token: string }> {
    const normalized = email.trim().toLowerCase()
    const row = this.db
      .prepare('SELECT id, name, email, avatar, token, password_hash, created_at, must_change_password FROM accounts WHERE email = ?')
      .get(normalized) as
      | {
          id: string
          name: string
          email: string
          avatar: string | null
          token: string
          password_hash: string
          created_at: number
          must_change_password: number
        }
      | undefined
    if (!row) throw new CollabError('账号不存在', 401)
    if (!row.password_hash || !(await verifyPasswordAsync(password, row.password_hash))) {
      throw new CollabError('密码不正确', 401)
    }
    const session = this.openSession(row.id, deviceName.slice(0, 120))
    this.noteActiveAccount(row.id)
    this.rememberPassword(row.id, password)
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      avatar: row.avatar ?? '',
      token: session.token,
      createdAt: row.created_at,
      mustChangePassword: Boolean(row.must_change_password),
    }
  }

  register(name: string, now = Date.now(), password = '', email = ''): Account & { token: string } {
    const secret = password.trim()
    const normalized = email.trim().toLowerCase()
    if (secret && secret.length < 6) throw new CollabError('密码至少 6 位', 400)
    if (secret && !normalized) throw new CollabError('邮箱不能为空', 400)
    if (normalized && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) throw new CollabError('邮箱格式不对', 400)
    if (normalized) {
      const taken = this.db.prepare('SELECT id FROM accounts WHERE email = ?').get(normalized) as { id: string } | undefined
      if (taken) throw new CollabError('这个邮箱已经注册过', 409)
    }
    const trimmed = name.trim() || normalized
    if (!trimmed) throw new CollabError('名字不能为空', 400)
    const account = {
      id: id('acc'),
      name: trimmed,
      email: normalized,
      avatar: '',
      token: randomBytes(24).toString('hex'),
      createdAt: now,
    }
    this.db
      .prepare('INSERT INTO accounts (id, name, token, password_hash, created_at, email, password_recall, avatar) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(account.id, account.name, account.token, secret ? hashPassword(secret) : '', account.createdAt, normalized || null, secret, '')
    return account
  }

  login(email: string, password: string, deviceName = '浏览器'): Account & { token: string } {
    const normalized = email.trim().toLowerCase()
    const row = this.db
      .prepare('SELECT id, name, email, avatar, token, password_hash, created_at, must_change_password FROM accounts WHERE email = ?')
      .get(normalized) as
      | {
          id: string
          name: string
          email: string
          avatar: string | null
          token: string
          password_hash: string
          created_at: number
          must_change_password: number
        }
      | undefined
    if (!row) throw new CollabError('账号不存在', 401)
    if (!row.password_hash || !verifyPassword(password, row.password_hash)) {
      throw new CollabError('密码不正确', 401)
    }
    const session = this.openSession(row.id, deviceName.slice(0, 120))
    this.noteActiveAccount(row.id)
    this.rememberPassword(row.id, password)
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      avatar: row.avatar ?? '',
      token: session.token,
      createdAt: row.created_at,
      mustChangePassword: Boolean(row.must_change_password),
    }
  }

  saveAccountProfile(accountId: string, patch: { name?: string; avatar?: string }): Account {
    const row = this.db
      .prepare('SELECT id, name, email, avatar, created_at, must_change_password FROM accounts WHERE id = ?')
      .get(accountId) as
      | {
          id: string
          name: string
          email: string | null
          avatar: string | null
          created_at: number
          must_change_password: number
        }
      | undefined
    if (!row) throw new CollabError('账号不存在', 404)
    let nextName = row.name
    if (patch.name !== undefined) {
      const trimmed = patch.name.trim().slice(0, 40)
      if (!trimmed) throw new CollabError('账号名不能为空', 400)
      nextName = trimmed
    }
    let nextAvatar = row.avatar ?? ''
    if (patch.avatar !== undefined) {
      nextAvatar = patch.avatar.trim()
      if (nextAvatar && !nextAvatar.startsWith('data:image/')) {
        throw new CollabError('头像格式不对', 400)
      }
      if (nextAvatar.length > 240_000) throw new CollabError('头像太大', 400)
    }
    this.db.prepare('UPDATE accounts SET name = ?, avatar = ? WHERE id = ?').run(nextName, nextAvatar, accountId)
    this.invalidateAccountCaches(accountId)
    return {
      id: row.id,
      name: nextName,
      email: row.email ?? '',
      avatar: nextAvatar,
      createdAt: row.created_at,
      mustChangePassword: Boolean(row.must_change_password),
    }
  }

  rememberPassword(accountId: string, password: string) {
    this.db.prepare('UPDATE accounts SET password_recall = ? WHERE id = ?').run(password, accountId)
  }

  recalledPassword(accountId: string) {
    const row = this.db.prepare('SELECT password_recall FROM accounts WHERE id = ?').get(accountId) as { password_recall?: string } | undefined
    return row?.password_recall || ''
  }

  assertPassword(accountId: string, password: string) {
    const row = this.db.prepare('SELECT password_hash FROM accounts WHERE id = ?').get(accountId) as { password_hash: string } | undefined
    if (!row?.password_hash || !verifyPassword(password, row.password_hash)) {
      throw new CollabError('当前密码不对', 401)
    }
  }

  async changePasswordAsync(accountId: string, currentPassword: string, nextPassword: string, keepToken = '', now = Date.now()) {
    const next = nextPassword.trim()
    if (next.length < 6) throw new CollabError('密码至少 6 位', 400)
    const row = this.db.prepare('SELECT password_hash FROM accounts WHERE id = ?').get(accountId) as { password_hash: string } | undefined
    if (!row?.password_hash || !(await verifyPasswordAsync(currentPassword, row.password_hash))) {
      throw new CollabError('当前密码不对', 401)
    }
    const nextHash = await hashPasswordAsync(next)
    this.db
      .prepare('UPDATE accounts SET password_hash = ?, must_change_password = 0, password_recall = ? WHERE id = ?')
      .run(nextHash, next, accountId)
    const keepHash = keepToken ? this.digestToken(keepToken) : ''
    this.db
      .prepare('UPDATE auth_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL AND token_hash != ?')
      .run(now, accountId, keepHash)
    this.invalidateTokensForAccount(accountId, keepToken)
    return { ok: true }
  }

  changePassword(accountId: string, currentPassword: string, nextPassword: string, keepToken = '', now = Date.now()) {
    const next = nextPassword.trim()
    if (next.length < 6) throw new CollabError('密码至少 6 位', 400)
    this.assertPassword(accountId, currentPassword)
    this.db
      .prepare('UPDATE accounts SET password_hash = ?, must_change_password = 0, password_recall = ? WHERE id = ?')
      .run(hashPassword(next), next, accountId)
    const keepHash = keepToken ? this.digestToken(keepToken) : ''
    this.db
      .prepare('UPDATE auth_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL AND token_hash != ?')
      .run(now, accountId, keepHash)
    this.invalidateTokensForAccount(accountId, keepToken)
    return { ok: true }
  }

  /** 登录后停在自己的工作区。还没有的话建一个空的。 */
  enter(accountId: string) {
    const rows = this.listWorkspaces(accountId)
    const current = this.accountActiveWorkspace(accountId)
    const next = current && rows.some((row) => row.id === current) ? current : (rows[0]?.id ?? this.createWorkspace(accountId, '我的工作区').id)
    this.rememberActive(accountId, next)
    return next
  }

  activeWorkspaceId() {
    const requested = currentRequestWorkspaceId()
    const caller = currentAccountId()
    if (requested) {
      if (caller && !this.isMember(caller, requested)) return null
      return requested
    }
    if (!getRuntimePolicy().allowImplicitActiveWorkspace) return caller ? this.accountActiveWorkspace(caller) : null
    if (caller) return this.accountActiveWorkspace(caller)
    return this.stateValue('active')
  }

  private invalidateMemberCache(workspaceId: string, accountId: string) {
    const key = `${workspaceId}\0${accountId}`
    this.memberRoleCache.delete(key)
    this.memberDisplayCache.delete(key)
  }

  private invalidateWorkspaceCaches(workspaceId: string) {
    this.permissionPolicyCache.delete(workspaceId)
    this.presenceByWorkspace.delete(workspaceId)
    const prefix = `${workspaceId}\0`
    for (const key of this.memberRoleCache.keys()) {
      if (key.startsWith(prefix)) this.memberRoleCache.delete(key)
    }
    for (const key of this.memberDisplayCache.keys()) {
      if (key.startsWith(prefix)) this.memberDisplayCache.delete(key)
    }
    for (const [tok, entry] of this.tokenAuthCache) {
      if (entry.kind === 'guest') this.tokenAuthCache.delete(tok)
    }
  }

  private invalidateAccountCaches(accountId: string) {
    this.accountBasicCache.delete(accountId)
    const suffix = `\0${accountId}`
    for (const key of this.memberDisplayCache.keys()) {
      if (key.endsWith(suffix)) this.memberDisplayCache.delete(key)
    }
    this.invalidateTokensForAccount(accountId)
  }

  private invalidateTokensForAccount(accountId: string, keepToken = '') {
    for (const [tok, entry] of this.tokenAuthCache) {
      if (entry.account.id === accountId && (!keepToken || tok !== keepToken)) {
        this.tokenAuthCache.delete(tok)
      }
    }
  }

  private invalidateTokenForSession(sessionId: string) {
    for (const [tok, entry] of this.tokenAuthCache) {
      if (entry.sessionId === sessionId) this.tokenAuthCache.delete(tok)
    }
  }

  private resolveMemberDisplay(workspaceId: string, accountId: string): { name: string; avatar: string } {
    const key = `${workspaceId}\0${accountId}`
    const cached = this.memberDisplayCache.get(key)
    if (cached) return cached
    const row = this.db
      .prepare(
        `SELECT COALESCE(NULLIF(m.display_name, ''), NULLIF(a.name, ''), NULLIF(a.email, ''), '未设置') AS name,
                COALESCE(NULLIF(m.avatar, ''), NULLIF(a.avatar, ''), '') AS avatar
         FROM accounts a
         LEFT JOIN workspace_members m ON m.workspace_id = ? AND m.account_id = a.id
         WHERE a.id = ?`,
      )
      .get(workspaceId, accountId) as { name?: string; avatar?: string } | undefined
    const resolved = {
      name: row?.name || '未设置',
      avatar: row?.avatar || '',
    }
    setBounded(this.memberDisplayCache, key, resolved, HOT_CACHE_MAX_ENTRIES)
    return resolved
  }

  isMember(accountId: string, workspaceId: string) {
    return this.memberRole(accountId, workspaceId) !== null
  }

  memberRole(accountId: string, workspaceId: string): WorkspaceRole | null {
    const key = `${workspaceId}\0${accountId}`
    if (this.memberRoleCache.has(key)) {
      return this.memberRoleCache.get(key) ?? null
    }
    const row = this.db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
      .get(workspaceId, accountId) as { role?: string } | undefined
    const role: WorkspaceRole | null =
      row?.role === 'owner' || row?.role === 'admin' || row?.role === 'member' || row?.role === 'viewer'
        ? row.role
        : null
    setBounded(this.memberRoleCache, key, role, HOT_CACHE_MAX_ENTRIES)
    return role
  }

  /** 按主键单行查询成员资料（O(1)），用于锁定成员视图匹配，避免全员表扫描。 */
  memberById(workspaceId: string, accountId: string) {
    const row = this.db
      .prepare(
        `SELECT a.id, COALESCE(NULLIF(m.display_name, ''), NULLIF(a.name, ''), NULLIF(a.email, ''), '未设置') AS name,
                COALESCE(m.display_name, '') AS display_name,
                COALESCE(m.avatar, '') AS avatar,
                COALESCE(a.email, '') AS email,
                m.role, m.member_kind, m.created_at
         FROM workspace_members m
         JOIN accounts a ON a.id = m.account_id
         WHERE m.workspace_id = ? AND m.account_id = ?`,
      )
      .get(workspaceId, accountId) as
      | {
          id: string
          name: string
          display_name: string
          avatar: string
          email: string
          role: WorkspaceRole
          member_kind: 'member' | 'external' | 'guest'
          created_at: number
        }
      | undefined
    return row ?? null
  }

  private digestToken(token: string) {
    return createHash('sha256').update(token).digest('hex')
  }

  openSession(accountId: string, deviceName = '', expiresAt: number | null = null, now = Date.now()) {
    const token = randomBytes(24).toString('hex')
    const sessionId = id('ses')
    const expiration = expiresAt ?? now + DEFAULT_SESSION_MS
    this.db
      .prepare(
        `INSERT INTO auth_sessions (id, account_id, token_hash, device_name, expires_at, revoked_at, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(sessionId, accountId, this.digestToken(token), deviceName, expiration, now, now)
    return { id: sessionId, token, expiresAt: expiration }
  }

  /** 本机登录集中部署后，用对方发的令牌在本地也能认出这个账号。 */
  bindKnownSession(accountId: string, token: string, deviceName = '本机', now = Date.now()) {
    const hash = this.digestToken(token)
    const existing = this.db.prepare('SELECT id FROM auth_sessions WHERE token_hash = ?').get(hash) as { id: string } | undefined
    if (existing) return
    this.db
      .prepare(
        `INSERT INTO auth_sessions (id, account_id, token_hash, device_name, expires_at, revoked_at, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(id('ses'), accountId, hash, deviceName, now + DEFAULT_SESSION_MS, now, now)
  }

  revokeSession(token: string, now = Date.now()) {
    if (!token) return
    const hash = this.digestToken(token)
    const owner = this.db
      .prepare('SELECT account_id FROM auth_sessions WHERE token_hash = ? AND revoked_at IS NULL')
      .get(hash) as { account_id?: string } | undefined
    this.db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(now, hash)
    this.tokenAuthCache.delete(token)
    if (owner?.account_id && this.lastActiveAccount?.accountId === owner.account_id) {
      this.lastActiveAccount = null
    }
  }

  listSessions(accountId: string) {
    return this.db
      .prepare(
        `SELECT id, device_name, expires_at, revoked_at, created_at, last_seen_at
         FROM auth_sessions WHERE account_id = ? ORDER BY created_at DESC`,
      )
      .all(accountId) as Array<{
      id: string
      device_name: string
      expires_at: number | null
      revoked_at: number | null
      created_at: number
      last_seen_at: number
    }>
  }

  revokeSessionById(actorId: string, sessionId: string, now = Date.now()) {
    const row = this.db.prepare('SELECT account_id FROM auth_sessions WHERE id = ?').get(sessionId) as { account_id: string } | undefined
    if (!row || row.account_id !== actorId) throw new CollabError('代理不存在', 404)
    this.db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, sessionId)
    this.invalidateTokenForSession(sessionId)
    return { id: sessionId }
  }

  issueMcpCredential(
    accountId: string,
    workspaceId: string,
    options: { allowedTools?: string[]; expiresAt?: number } = {},
    now = Date.now(),
  ) {
    if (!this.isMember(accountId, workspaceId)) throw new CollabError('不在这个空间', 403)
    const token = randomBytes(24).toString('hex')
    const credentialId = id('mcp')
    const allowedTools = [...new Set(options.allowedTools?.map(String).filter(Boolean) ?? [])]
    const expiresAt = options.expiresAt ?? now + DEFAULT_MCP_CREDENTIAL_MS
    if (expiresAt <= now) throw new CollabError('凭证有效期必须晚于当前时间', 400)
    this.db
      .prepare(
        `INSERT INTO mcp_credentials (id, token_hash, account_id, workspace_id, allowed_tools, expires_at, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(credentialId, this.digestToken(token), accountId, workspaceId, JSON.stringify(allowedTools), expiresAt, now)
    return { id: credentialId, token, workspaceId, allowedTools, expiresAt }
  }

  listMcpCredentials(accountId: string, workspaceId: string) {
    if (!this.isMember(accountId, workspaceId)) throw new CollabError('不在这个空间', 403)
    return this.db
      .prepare(
        `SELECT id, workspace_id, allowed_tools, expires_at, revoked_at, created_at
         FROM mcp_credentials WHERE account_id = ? AND workspace_id = ? ORDER BY created_at DESC`,
      )
      .all(accountId, workspaceId)
      .map((row) => {
        const value = row as Record<string, unknown>
        return { ...value, allowed_tools: JSON.parse(String(value.allowed_tools || '[]')) }
      })
  }

  revokeMcpCredential(accountId: string, credentialId: string, now = Date.now()) {
    const result = this.db
      .prepare('UPDATE mcp_credentials SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL')
      .run(now, credentialId, accountId)
    if (!result.changes) throw new CollabError('MCP 凭证不存在', 404)
    return { id: credentialId }
  }

  resolveMcpCredential(token: string, now = Date.now()) {
    if (!token) return null
    const row = this.db
      .prepare(
        `SELECT c.id, c.account_id, c.workspace_id, c.allowed_tools, c.expires_at, c.revoked_at, m.role
         FROM mcp_credentials c
         LEFT JOIN workspace_members m ON m.workspace_id = c.workspace_id AND m.account_id = c.account_id
         WHERE c.token_hash = ?`,
      )
      .get(this.digestToken(token)) as
      | { id: string; account_id: string; workspace_id: string; allowed_tools: string; expires_at: number | null; revoked_at: number | null; role: string | null }
      | undefined
    if (!row || row.revoked_at || (row.expires_at && row.expires_at <= now) || !row.role) return null
    return {
      credentialId: row.id,
      accountId: row.account_id,
      workspaceId: row.workspace_id,
      role: row.role,
      allowedTools: JSON.parse(row.allowed_tools || '[]') as string[],
    }
  }

  auditMcp(tenant: { credentialId: string; accountId: string; workspaceId: string }, toolName: string, success: boolean, now = Date.now()) {
    this.db
      .prepare(
        `INSERT INTO mcp_audit_log
         (credential_id, account_id, workspace_id, tool_name, success, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(tenant.credentialId, tenant.accountId, tenant.workspaceId, toolName, success ? 1 : 0, now)
    this.recordActivity({
      workspaceId: tenant.workspaceId,
      actorId: tenant.accountId,
      via: 'mcp',
      category: 'automation',
      action: 'mcp.call',
      detail: `调用 MCP 工具 ${toolName}${success ? '' : '（失败）'}`,
      now,
    })
  }

  recordActivity(input: {
    workspaceId?: string
    actorId?: string
    via?: 'user' | 'agent' | 'mcp'
    category: 'data' | 'access' | 'member' | 'session' | 'automation'
    action: string
    collection?: string
    recordId?: string
    recordTitle?: string
    detail?: string
    now?: number
  }) {
    const workspaceId = input.workspaceId || this.activeWorkspaceId() || ''
    const actorId = input.actorId || currentAccountId() || ''
    if (!workspaceId || !actorId) return
    const now = input.now ?? Date.now()
    const via = input.via ?? 'user'
    const collection = input.collection ?? ''
    const recordId = input.recordId ?? ''
    const recordTitle = (input.recordTitle ?? '').slice(0, 120)
    const detail = (input.detail ?? '').slice(0, 240)
    // 同一成员 5 分钟内连续编辑同一条记录，自动合并计数防止刷屏
    if (input.action === 'record.update' && collection && recordId) {
      const recent = this.db
        .prepare(
          `SELECT id, updated_at FROM workspace_activity_log
           WHERE workspace_id = ? AND actor_id = ? AND via = ? AND action = 'record.update'
             AND collection = ? AND record_id = ?
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(workspaceId, actorId, via, collection, recordId) as { id: number; updated_at: number } | undefined
      if (recent && now - recent.updated_at <= 5 * 60 * 1000) {
        this.db
          .prepare(
            `UPDATE workspace_activity_log
             SET count = count + 1, updated_at = ?,
                 record_title = CASE WHEN ? != '' THEN ? ELSE record_title END,
                 detail = CASE WHEN ? != '' THEN ? ELSE detail END
             WHERE id = ?`,
          )
          .run(now, recordTitle, recordTitle, detail, detail, recent.id)
        return
      }
    }
    this.db
      .prepare(
        `INSERT INTO workspace_activity_log
         (workspace_id, actor_id, via, category, action, collection, record_id, record_title, detail, count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(workspaceId, actorId, via, input.category, input.action, collection, recordId, recordTitle, detail, now, now)
  }

  memberActivity(actorId: string, memberId: string, options: { days?: number; limit?: number; now?: number } = {}) {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    const actorRole = this.requireInternalMember(actorId, workspaceId)
    const now = options.now ?? Date.now()
    const days = Math.max(7, Math.min(365, Math.floor(options.days ?? 182)))
    const limit = Math.max(10, Math.min(200, Math.floor(options.limit ?? 80)))
    const members = this.members(actorId, workspaceId, now)
    const target = members.find((item) => item.id === memberId)
    if (!target) throw new CollabError('成员不存在', 404)

    const dayMs = 24 * 60 * 60 * 1000
    const startDate = new Date(now - (days - 1) * dayMs)
    startDate.setHours(0, 0, 0, 0)
    const since = startDate.getTime()

    const rawRows = this.db
      .prepare(
        `SELECT id, via, category, action, collection, record_id, record_title, detail, count, created_at, updated_at
         FROM workspace_activity_log
         WHERE workspace_id = ? AND actor_id = ? AND updated_at >= ?
         ORDER BY updated_at DESC`,
      )
      .all(workspaceId, memberId, since) as Array<{
        id: number
        via: 'user' | 'agent' | 'mcp'
        category: 'data' | 'access' | 'member' | 'session' | 'automation'
        action: string
        collection: string
        record_id: string
        record_title: string
        detail: string
        count: number
        created_at: number
        updated_at: number
      }>
    const isAdminOrSelf = actorId === memberId || actorRole === 'owner' || actorRole === 'admin'
    const rows = rawRows.filter((row) => {
      if (row.collection && row.record_id) {
        return this.authorization.authorize(
          { type: 'account', accountId: actorId, workspaceId },
          'resource:read',
          { type: 'record', workspaceId, collection: row.collection, recordId: row.record_id },
        ).allowed
      }
      if (row.category === 'access' && !isAdminOrSelf) return false
      return true
    })

    const formatDay = (ts: number) => {
      const d = new Date(ts)
      const y = d.getFullYear()
      const m = String(d.getMonth() + 1).padStart(2, '0')
      const day = String(d.getDate()).padStart(2, '0')
      return `${y}-${m}-${day}`
    }

    const dailyCounts = new Map<string, number>()
    const byCategory = { data: 0, access: 0, member: 0, session: 0, automation: 0 }
    const byVia = { user: 0, agent: 0, mcp: 0 }
    let totalEvents = 0
    let last30Days = 0
    const since30 = now - 30 * dayMs

    for (const row of rows) {
      const weight = Math.max(1, Number(row.count) || 1)
      totalEvents += weight
      if (row.updated_at >= since30) last30Days += weight
      if (row.category in byCategory) byCategory[row.category] += weight
      if (row.via in byVia) byVia[row.via] += weight
      const key = formatDay(row.updated_at)
      dailyCounts.set(key, (dailyCounts.get(key) ?? 0) + weight)
    }

    const levelOf = (count: number): 0 | 1 | 2 | 3 | 4 => {
      if (count <= 0) return 0
      if (count <= 2) return 1
      if (count <= 5) return 2
      if (count <= 10) return 3
      return 4
    }

    const heatmap: Array<{ date: string; count: number; level: 0 | 1 | 2 | 3 | 4 }> = []
    for (let i = 0; i < days; i += 1) {
      const key = formatDay(since + i * dayMs)
      const count = dailyCounts.get(key) ?? 0
      heatmap.push({ date: key, count, level: levelOf(count) })
    }

    const activeDays = heatmap.filter((cell) => cell.count > 0).length
    let currentStreak = 0
    for (let i = heatmap.length - 1; i >= 0; i -= 1) {
      const cell = heatmap[i]!
      if (cell.count > 0) {
        currentStreak += 1
      } else if (i === heatmap.length - 1) {
        // 今天还没操作不算断签，允许从昨天起算连续天数
        continue
      } else {
        break
      }
    }

    const recordGrants = isAdminOrSelf
      ? (this.db
          .prepare(
            `SELECT collection, record_id, role
             FROM record_grants
             WHERE workspace_id = ? AND subject_type = 'account' AND subject_id = ?
             ORDER BY created_at DESC LIMIT 50`,
          )
          .all(workspaceId, memberId) as Array<{ collection: string; record_id: string; role: string }>)
      : []

    const viewGrants = recordGrants
      .filter((row) => row.collection === '/views')
      .map((row) => {
        const sep = row.record_id.indexOf('::')
        return {
          collection: sep > 0 ? row.record_id.slice(0, sep) : '/views',
          view_id: sep > 0 ? row.record_id.slice(sep + 2) : row.record_id,
          role: row.role,
        }
      })

    return {
      member: {
        id: target.id,
        name: target.name,
        displayName: target.display_name,
        email: target.email,
        role: target.role,
        memberKind: target.member_kind,
        status: target.status,
        joinedAt: target.created_at,
        lastActiveAt: target.last_active_at,
      },
      stats: {
        totalEvents,
        activeDays,
        currentStreak,
        last30Days,
        byCategory,
        byVia,
      },
      heatmap,
      recent: rows.slice(0, limit).map((row) => ({
        id: row.id,
        via: row.via,
        category: row.category,
        action: row.action,
        collection: row.collection,
        recordId: row.record_id,
        recordTitle: row.record_title,
        detail: row.detail,
        count: row.count,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      grants: {
        records: recordGrants.map((row) => ({
          collection: row.collection,
          recordId: row.record_id,
          role: row.role,
        })),
        views: viewGrants.map((row) => ({
          collection: row.collection,
          viewId: row.view_id,
          role: row.role,
        })),
      },
    }
  }

  listMcpAudit(accountId: string, workspaceId: string, limit = 100) {
    this.requireManager(accountId, workspaceId)
    return this.db
      .prepare(
        `SELECT id, credential_id, account_id, workspace_id, tool_name, success, created_at
         FROM mcp_audit_log WHERE workspace_id = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(workspaceId, Math.max(1, Math.min(500, limit)))
  }

  tenantForRecord(collection: string, recordId: string) {
    const row = this.db
      .prepare(
        `SELECT workspace_id, owner_account_id FROM resource_policies
         WHERE collection = ? AND record_id = ? LIMIT 1`,
      )
      .get(collection, recordId) as { workspace_id: string; owner_account_id: string } | undefined
    return row ? { workspaceId: row.workspace_id, accountId: row.owner_account_id } : null
  }

  revokeMcpForMember(accountId: string, workspaceId: string, now = Date.now()) {
    this.db
      .prepare('UPDATE mcp_credentials SET revoked_at = ? WHERE account_id = ? AND workspace_id = ? AND revoked_at IS NULL')
      .run(now, accountId, workspaceId)
  }

  accountByToken(token: string, now = Date.now()): Account | null {
    const LAST_SEEN_TOUCH_MS = 60_000
    const authzMode = getRuntimePolicy().authzMode
    const cached = this.tokenAuthCache.get(token)
    if (cached) {
      const fresh = now >= cached.cachedAt && now - cached.cachedAt < TOKEN_AUTH_CACHE_TTL_MS
      const unexpired = !cached.expiresAt || cached.expiresAt > now
      if (fresh && unexpired && cached.authzMode === authzMode) {
        if (cached.sessionId && (!cached.lastSeenAt || now - cached.lastSeenAt >= LAST_SEEN_TOUCH_MS)) {
          const table = cached.kind === 'auth' ? 'auth_sessions' : 'guest_sessions'
          this.db.prepare(`UPDATE ${table} SET last_seen_at = ? WHERE id = ?`).run(now, cached.sessionId)
          cached.lastSeenAt = now
        }
        return { ...cached.account }
      }
      this.tokenAuthCache.delete(token)
    }
    const session = this.db
      .prepare(
        `SELECT a.id, a.name, a.email, a.avatar, a.created_at, a.must_change_password,
                s.id AS session_id, s.expires_at, s.revoked_at, s.last_seen_at
         FROM auth_sessions s
         JOIN accounts a ON a.id = s.account_id
         WHERE s.token_hash = ?`,
      )
      .get(this.digestToken(token)) as
      | {
          id: string
          name: string
          email: string | null
          avatar: string | null
          created_at: number
          must_change_password: number
          session_id: string
          expires_at: number | null
          revoked_at: number | null
          last_seen_at: number | null
        }
      | undefined
    if (session) {
      if (session.revoked_at || (session.expires_at && session.expires_at <= now)) return null
      let lastSeenAt = Number(session.last_seen_at ?? 0)
      if (!session.last_seen_at || now - lastSeenAt >= LAST_SEEN_TOUCH_MS) {
        this.db.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE id = ?').run(now, session.session_id)
        lastSeenAt = now
      }
      const account: Account = {
        id: session.id,
        name: session.name,
        email: session.email ?? '',
        avatar: session.avatar ?? '',
        createdAt: session.created_at,
        mustChangePassword: Boolean(session.must_change_password),
      }
      setBounded(
        this.tokenAuthCache,
        token,
        {
          account,
          kind: 'auth',
          sessionId: session.session_id,
          expiresAt: session.expires_at ?? null,
          lastSeenAt,
          cachedAt: now,
          authzMode,
        },
        TOKEN_AUTH_CACHE_MAX_ENTRIES,
      )
      return { ...account }
    }
    const row = this.db
      .prepare(
        `SELECT a.id, a.name, a.email, a.avatar, a.created_at,
                gs.id AS guest_session_id, gs.expires_at, gs.revoked_at, gs.last_seen_at
         FROM accounts a
         LEFT JOIN guest_sessions gs ON gs.account_id = a.id
         WHERE a.token = ?`,
      )
      .get(token) as
      | {
          id: string
          name: string
          email: string | null
          avatar: string | null
          created_at: number
          guest_session_id?: string
          expires_at?: number
          revoked_at?: number | null
          last_seen_at?: number | null
        }
      | undefined
    if (!row) return null
    if (authzMode === 'rbac' && !row.guest_session_id) return null
    let lastSeenAt = Number(row.last_seen_at ?? 0)
    if (row.guest_session_id) {
      if (row.revoked_at || Number(row.expires_at) <= now) return null
      if (!row.last_seen_at || now - lastSeenAt >= LAST_SEEN_TOUCH_MS) {
        this.db.prepare('UPDATE guest_sessions SET last_seen_at = ? WHERE id = ?').run(now, row.guest_session_id)
        lastSeenAt = now
      }
    }
    const account: Account = {
      id: row.id,
      name: row.name,
      email: row.email ?? '',
      avatar: row.avatar ?? '',
      createdAt: row.created_at,
    }
    setBounded(
      this.tokenAuthCache,
      token,
      {
        account,
        kind: 'guest',
        sessionId: row.guest_session_id,
        expiresAt: row.guest_session_id ? Number(row.expires_at ?? 0) : null,
        lastSeenAt,
        cachedAt: now,
        authzMode,
      },
      TOKEN_AUTH_CACHE_MAX_ENTRIES,
    )
    return { ...account }
  }

  createWorkspace(ownerId: string, name: string, now = Date.now(), ownTransaction = true): Workspace {
    this.requireAccount(ownerId)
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
      this.invalidateMemberCache(workspace.id, ownerId)
    }
    if (!ownTransaction) {
      write()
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
    return { ...workspace, role: 'owner' }
  }

  updateWorkspace(actorId: string, workspaceId: string, patch: { name?: string; avatar?: string }): Workspace {
    this.requireManager(actorId, workspaceId)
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
    this.requireRole(actorId, workspaceId, 'owner')
    const row = this.db.prepare('SELECT name FROM workspaces WHERE id = ?').get(workspaceId) as { name?: string } | undefined
    if (!row) throw new CollabError('空间不存在', 404)
    if (confirmName !== row.name) throw new CollabError('请输入完整的空间名称以确认删除', 400)
    const records = this.db
      .prepare('SELECT collection, record_id FROM resource_policies WHERE workspace_id = ?')
      .all(workspaceId) as Array<{ collection: string; record_id: string }>
    const tables = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .all() as Array<{ name: string }>
    const columnsOf = (table: string) =>
      (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name)
    const sessionIds = records.filter((record) => record.collection === '/agents').map((record) => record.record_id)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const table of tables) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table.name)) continue
        const columns = columnsOf(table.name)
        if (table.name === 'auth_sessions' && columns.includes('workspace_id')) {
          this.db.prepare('UPDATE auth_sessions SET workspace_id = ? WHERE workspace_id = ?').run('', workspaceId)
          continue
        }
        if (!columns.includes('workspace_id')) continue
        this.db.prepare(`DELETE FROM ${table.name} WHERE workspace_id = ?`).run(workspaceId)
      }
      const direct: Record<string, string> = {
        '/pages': 'pages',
        '/tasks': 'tasks',
        '/agents': 'agents',
        '/tags': 'tags',
      }
      for (const [collection, table] of Object.entries(direct)) {
        if (!tables.some((item) => item.name === table)) continue
        const stmt = this.db.prepare(`DELETE FROM ${table} WHERE id = ?`)
        for (const record of records) {
          if (record.collection === collection) stmt.run(record.record_id)
        }
      }
      for (const table of tables) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table.name)) continue
        const columns = columnsOf(table.name)
        if (!columns.includes('record_id')) continue
        const hasCollection = columns.includes('collection')
        const stmt = this.db.prepare(
          hasCollection
            ? `DELETE FROM ${table.name} WHERE collection = ? AND record_id = ?`
            : `DELETE FROM ${table.name} WHERE record_id = ?`,
        )
        for (const record of records) {
          if (hasCollection) stmt.run(record.collection, record.record_id)
          else stmt.run(record.record_id)
        }
      }
      for (const table of tables) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table.name)) continue
        if (!columnsOf(table.name).includes('page_id')) continue
        const stmt = this.db.prepare(`DELETE FROM ${table.name} WHERE page_id = ?`)
        for (const record of records) {
          if (record.collection === '/pages') stmt.run(record.record_id)
        }
      }
      if (tables.some((item) => item.name === 'tag_stamps')) {
        const stmt = this.db.prepare('DELETE FROM tag_stamps WHERE tag_id = ?')
        for (const record of records) {
          if (record.collection === '/tags') stmt.run(record.record_id)
        }
      }
      if (tables.some((item) => item.name === 'shares')) {
        const stmt = this.db.prepare('DELETE FROM shares WHERE record_id = ? OR view_id = ?')
        for (const record of records) stmt.run(record.record_id, record.record_id)
      }
      this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(workspaceId)
      this.db.prepare('UPDATE accounts SET active_workspace_id = ? WHERE active_workspace_id = ?').run('', workspaceId)
      if (this.stateValue('active') === workspaceId) this.writeState('active', '')
      if (this.stateValue('home') === workspaceId) this.writeState('home', '')
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.invalidateWorkspaceCaches(workspaceId)
    const next = this.listWorkspaces(actorId)[0]
    if (next) this.setActive(actorId, next.id)
    return { id: workspaceId, deleted: true as const, sessionIds, activeWorkspaceId: next?.id ?? '' }
  }

  addMember(actorId: string, workspaceId: string, accountId: string, now = Date.now()) {
    this.requireManager(actorId, workspaceId)
    this.requireAccount(accountId)
    this.db
      .prepare(
        `INSERT INTO workspace_members (workspace_id, account_id, role, created_at)
         VALUES (?, ?, 'member', ?)
         ON CONFLICT(workspace_id, account_id) DO UPDATE SET
           role = CASE WHEN workspace_members.member_kind = 'external' THEN 'member' ELSE workspace_members.role END,
           member_kind = CASE WHEN workspace_members.member_kind = 'external' THEN 'member' ELSE workspace_members.member_kind END`,
      )
      .run(workspaceId, accountId, now)
    this.invalidateMemberCache(workspaceId, accountId)
    this.authorization.invalidateAll()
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
    this.requireManager(actorId, workspaceId)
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
    this.requireAccount(actorId)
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
             role = CASE WHEN workspace_members.member_kind = 'external' THEN excluded.role ELSE workspace_members.role END,
             member_kind = CASE WHEN workspace_members.member_kind = 'external' THEN 'member' ELSE workspace_members.member_kind END`,
        )
        .run(invite.workspace_id, actorId, invite.role, now)
      this.authorization.invalidateAll()
      this.useInvite(invite.id)
      this.rememberActive(actorId, invite.workspace_id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.invalidateMemberCache(invite.workspace_id, actorId)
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
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    if (viewId.trim()) throw new CollabError('视图不支持独立访客邀请，请使用访问规则分享', 400)
    const targetResource = { type: 'record' as const, workspaceId, ...this.recordKey(collection, recordId) }
    if (targetResource.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (targetResource.collection === '/comments' || targetResource.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    this.assertExternalShareAllowed(workspaceId, targetResource.collection)
    const effectiveResourceRole: 'viewer' | 'editor' =
      targetResource.collection === '/agents' ? 'viewer' : resourceRole
    const decision = this.authorization.authorize(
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
      collection,
      recordId,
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
        collection,
        recordId,
        '',
        resourceRole,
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
      this.authorization.invalidate(invite.workspace_id, grantCollection)
      this.useInvite(invite.id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.invalidateMemberCache(invite.workspace_id, accountId)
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
    this.requireMember(actorId, workspaceId)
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

  currentMembers() {
    const actorId = currentAccountId()
    const workspaceId = this.activeWorkspaceId()
    if (!actorId || !workspaceId) return []
    return this.members(actorId, workspaceId)
  }

  /** 局域网分享访客：浏览器 localStorage 随机码稳定对应一名访客。 */
  rememberLanMember(workspaceId: string, deviceCode: string, now = Date.now()) {
    const raw = deviceCode.trim().slice(0, 80)
    if (!workspaceId || raw.length < 8 || !/^[0-9a-zA-Z._-]+$/.test(raw)) return null
    const accountId = `lan_${createHash('sha256').update(`lan-member:${raw}`).digest('hex').slice(0, 22)}`
    const name = `局域网 ${accountId.slice(4, 12)}`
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
    this.invalidateAccountCaches(accountId)
    this.invalidateMemberCache(workspaceId, accountId)
    return { id: accountId, name }
  }

  removeMember(
    actorId: string,
    workspaceId: string,
    accountId: string,
    options: { transferToAccountId?: string; transferAccessRules?: boolean } = {},
  ) {
    const actorRole = this.requireManager(actorId, workspaceId)
    const target = this.db
      .prepare('SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
      .get(workspaceId, accountId) as { role: string; member_kind: string } | undefined
    if (!target) throw new CollabError('成员不存在', 404)
    if (target.role === 'owner') throw new CollabError('不能移除工作区所有者', 400)
    if (actorRole === 'admin' && target.role === 'admin') throw new CollabError('管理员不能移除其他管理员', 403)

    // 确定离职资产归属接收人：显式指定（须为本空间有效成员）或默认转交给空间所有者，杜绝孤儿私密数据
    const wsOwner = this.db.prepare('SELECT owner_id FROM workspaces WHERE id = ?').get(workspaceId) as { owner_id?: string } | undefined
    let transferTo = options.transferToAccountId?.trim() || wsOwner?.owner_id || actorId
    if (transferTo === accountId || !this.isMember(transferTo, workspaceId)) {
      transferTo = wsOwner?.owner_id && wsOwner.owner_id !== accountId ? wsOwner.owner_id : actorId
    }

    const ownedPolicies = this.db
      .prepare(
        `SELECT collection, record_id, access_mode FROM resource_policies
         WHERE workspace_id = ? AND owner_account_id = ?`,
      )
      .all(workspaceId, accountId) as Array<{ collection: string; record_id: string; access_mode?: string }>
    const now = Date.now()
    let removedChannelIds: string[] = []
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
        for (const rec of ownedPolicies) {
          this.db
            .prepare(
              `INSERT INTO record_grants
                (workspace_id, collection, record_id, subject_type, subject_id, role, effect, granted_by, created_at)
               VALUES (?, ?, ?, 'account', ?, 'owner', 'allow', ?, ?)
               ON CONFLICT(workspace_id, collection, record_id, subject_type, subject_id)
               DO UPDATE SET role = 'owner', effect = 'allow', granted_by = excluded.granted_by, created_at = excluded.created_at`,
            )
            .run(workspaceId, rec.collection, rec.record_id, transferTo, actorId, now)
        }
      }
      // 2. 清理个人授权与插件分发
      this.db.prepare(
        `DELETE FROM record_grants
         WHERE workspace_id = ? AND subject_type = 'account' AND subject_id = ?`,
      ).run(workspaceId, accountId)
      this.db.prepare(
        `DELETE FROM plugin_assignments
         WHERE workspace_id = ? AND subject_type = 'account' AND subject_id = ?`,
      ).run(workspaceId, accountId)
      // 3. 清理实时编辑锁、Agent 执行租约、以及该成员签发的 Agent/MCP/外链 Scope
      this.db
        .prepare('DELETE FROM edit_locks WHERE workspace_id = ? AND account_id = ?')
        .run(workspaceId, accountId)
      this.db
        .prepare('DELETE FROM session_execution_leases WHERE account_id = ?')
        .run(accountId)
      this.authorization.revokeActorScopesByIssuer(workspaceId, accountId, now)
      // 4. 将离职成员从该空间的所有群聊成员表中移出（保留历史消息与 1v1 私聊上下文）
      removedChannelIds = this.cleanupMemberChannels(workspaceId, accountId, transferTo)
      this.db
        .prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
        .run(workspaceId, accountId)
      this.revokeMcpForMember(accountId, workspaceId)
      if (target.member_kind === 'guest') {
        this.db.prepare('DELETE FROM guest_sessions WHERE account_id = ?').run(accountId)
        this.db.prepare('DELETE FROM accounts WHERE id = ?').run(accountId)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.invalidateMemberCache(workspaceId, accountId)
    this.presenceByWorkspace.get(workspaceId)?.delete(accountId)
    if (target.member_kind === 'guest') {
      this.invalidateAccountCaches(accountId)
    }
    this.authorization.invalidateAll()
    return {
      id: accountId,
      transferredTo: transferTo,
      transferredRecords: ownedPolicies.length,
      removedChannelIds,
    }
  }

  updateMemberRole(actorId: string, workspaceId: string, accountId: string, role: WorkspaceRole) {
    this.requireRole(actorId, workspaceId, 'owner')
    const target = this.db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
      .get(workspaceId, accountId) as { role: string } | undefined
    if (!target) throw new CollabError('成员不存在', 404)
    if (target.role === 'owner' && role !== 'owner') throw new CollabError('请先把所有者角色转交给其他成员', 400)
    if (role === 'owner' && accountId !== actorId) {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        this.db
          .prepare(`UPDATE workspace_members SET role = 'admin' WHERE workspace_id = ? AND account_id = ?`)
          .run(workspaceId, actorId)
        this.db
          .prepare(`UPDATE workspace_members SET role = 'owner' WHERE workspace_id = ? AND account_id = ?`)
          .run(workspaceId, accountId)
        this.db.prepare('UPDATE workspaces SET owner_id = ? WHERE id = ?').run(accountId, workspaceId)
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
      this.invalidateMemberCache(workspaceId, actorId)
      this.invalidateMemberCache(workspaceId, accountId)
      this.authorization.invalidateAll()
      return this.members(accountId, workspaceId).find((row) => row.id === accountId)!
    }
    this.db
      .prepare('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND account_id = ?')
      .run(role, workspaceId, accountId)
    this.invalidateMemberCache(workspaceId, accountId)
    this.authorization.invalidateAll()
    return this.members(actorId, workspaceId).find((row) => row.id === accountId)!
  }

  /** 将单条记录动态授权给聊天组（成员入群自动生效、退群/被移出/群解散自动失效）。 */
  grantChannel(
    actorId: string,
    collection: string,
    recordId: string,
    channelId: string,
    role: ResourceRole,
    now = Date.now(),
  ) {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const normalizedChannelId = channelId.trim()
    if (!normalizedChannelId) throw new CollabError('聊天组不能为空', 400)
    const target = this.resolveRecordTarget(collection, recordId)
    if (target.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (target.collection === '/comments' || target.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    const effectiveRole: ResourceRole =
      target.collection === '/agents' ? this.validateAgentShareRole(workspaceId, role, 'internal') : role
    const owned = this.db
      .prepare('SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?')
      .get(workspaceId, target.collection, target.recordId) as { ok: number } | undefined
    if (!owned) throw new CollabError('记录不在这个工作区', 404)
    try {
      this.authorization.grant(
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
    const chName = this.channelName(workspaceId, normalizedChannelId)
    this.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.grant',
      collection: target.collection,
      recordId: target.recordId,
      detail: `授权给聊天组「${chName}」（${effectiveRole}）`,
      now,
    })
    return this.accessRows(workspaceId, target.collection, target.recordId)
  }

  /** 列出当前用户在工作区内可用于动态授权的群聊（排除 1v1 私聊）。 */
  listGrantableChannels(
    actorId: string,
    workspaceId: string,
  ): Array<{ id: string; name: string; memberCount: number; accessMode: 'private' | 'workspace'; grantCount: number }> {
    if (!workspaceId || !actorId) return []
    try {
      const memberRow = this.db
        .prepare(`SELECT role FROM workspace_members WHERE workspace_id = ? AND account_id = ? LIMIT 1`)
        .get(workspaceId, actorId) as { role?: string } | undefined
      const isWsAdmin = memberRow?.role === 'owner' || memberRow?.role === 'admin'
      const rows = this.db
        .prepare(
          `SELECT c.id, c.name, c.access_mode,
                  (SELECT COUNT(*) FROM channel_members cm
                   JOIN workspace_members wm
                     ON wm.workspace_id = c.workspace_id AND wm.account_id = cm.member_id
                   WHERE cm.channel_id = c.id AND cm.member_type = 'account') AS member_count,
                  (SELECT COUNT(*) FROM record_grants g
                   WHERE g.workspace_id = c.workspace_id AND g.subject_type = 'channel' AND g.subject_id = c.id) AS grant_count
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
        )
        .all(workspaceId, isWsAdmin ? 1 : 0, actorId) as Array<{
          id: string
          name: string
          access_mode: string
          member_count: number
          grant_count: number
        }>
      return rows.map((r) => ({
        id: r.id,
        name: String(r.name || r.id).trim(),
        memberCount: Number(r.member_count ?? 0),
        accessMode: r.access_mode === 'workspace' ? 'workspace' : 'private',
        grantCount: Number(r.grant_count ?? 0),
      }))
    } catch {
      return []
    }
  }

  /** 解析指定群聊当前命中的成员账号与 Agent 列表（用于一次性批量启停，非动态继承）。 */
  channelBatchParticipants(
    workspaceId: string,
    channelId: string,
  ): { accountIds: string[]; agentIds: string[] } {
    if (!workspaceId || !channelId) return { accountIds: [], agentIds: [] }
    try {
      const channel = this.db
        .prepare(`SELECT id, access_mode FROM channels WHERE id = ? AND workspace_id = ? LIMIT 1`)
        .get(channelId, workspaceId) as { id: string; access_mode?: string } | undefined
      if (!channel) return { accountIds: [], agentIds: [] }
      const rows = this.db
        .prepare(`SELECT member_type, member_id FROM channel_members WHERE channel_id = ?`)
        .all(channelId) as Array<{ member_type: string; member_id: string }>
      const accountIds = new Set<string>()
      const agentIds = new Set<string>()
      for (const row of rows) {
        const id = String(row.member_id ?? '').trim()
        if (!id) continue
        if (row.member_type === 'agent') agentIds.add(id)
        else if (row.member_type === 'account' && this.isMember(id, workspaceId)) accountIds.add(id)
      }
      if (channel.access_mode === 'workspace') {
        const internal = this.db
          .prepare(
            `SELECT account_id FROM workspace_members
             WHERE workspace_id = ? AND COALESCE(member_kind, 'member') = 'member'`,
          )
          .all(workspaceId) as Array<{ account_id: string }>
        for (const row of internal) {
          const id = String(row.account_id ?? '').trim()
          if (id) accountIds.add(id)
        }
      }
      return { accountIds: [...accountIds], agentIds: [...agentIds] }
    } catch {
      return { accountIds: [], agentIds: [] }
    }
  }

  /** 群聊解散时清理所有绑定该聊天组的动态授权记录，并立即失效权限缓存。 */
  cleanupChannelGrants(workspaceId: string, channelId: string): number {
    if (!channelId) return 0
    const removed = workspaceId
      ? this.db
          .prepare(
            `DELETE FROM record_grants
             WHERE workspace_id = ? AND subject_type = 'channel' AND subject_id = ?`,
          )
          .run(workspaceId, channelId)
      : this.db
          .prepare(
            `DELETE FROM record_grants
             WHERE subject_type = 'channel' AND subject_id = ?`,
          )
          .run(channelId)
    this.authorization.invalidateAll()
    return Number(removed.changes ?? 0)
  }

  /** 将单条记录授权给 `/workspace-members` 管理员锁定视图（动态成员组）。 */
  grantMemberView(
    actorId: string,
    collection: string,
    recordId: string,
    viewId: string,
    role: ResourceRole,
    now = Date.now(),
  ) {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const normalizedViewId = viewId.trim()
    if (!normalizedViewId) throw new CollabError('成员视图不能为空', 400)
    const target = this.resolveRecordTarget(collection, recordId)
    if (target.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (target.collection === '/comments' || target.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    const effectiveRole: ResourceRole =
      target.collection === '/agents' ? this.validateAgentShareRole(workspaceId, role, 'internal') : role
    const owned = this.db
      .prepare('SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?')
      .get(workspaceId, target.collection, target.recordId) as { ok: number } | undefined
    if (!owned) throw new CollabError('记录不在这个工作区', 404)
    try {
      this.authorization.grant(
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
    this.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.grant',
      collection: target.collection,
      recordId: target.recordId,
      detail: `授权给锁定成员视图 ${normalizedViewId}（${role}）`,
      now,
    })
    return this.accessRows(workspaceId, target.collection, target.recordId)
  }

  /** 统计指定 `/workspace-members` 锁定视图当前被多少条记录动态引用。 */
  memberViewGrantCount(workspaceId: string, viewId: string): number {
    if (!workspaceId || !viewId) return 0
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM record_grants
         WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
      )
      .get(workspaceId, viewId) as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  /**
   * 解锁或删除已被引用的 `/workspace-members` 锁定视图前，将动态引用固化为此刻命中的成员个人授权快照。
   * 仅 space owner / admin 可执行。
   */
  freezeMemberViewGrants(
    actorId: string,
    workspaceId: string,
    viewId: string,
    memberIds: string[],
    now = Date.now(),
  ) {
    this.requireManager(actorId, workspaceId)
    const normalizedViewId = viewId.trim()
    if (!normalizedViewId) return { frozenRecords: 0, expandedGrants: 0 }
    const refs = this.db
      .prepare(
        `SELECT collection, record_id, role, granted_by
         FROM record_grants
         WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
      )
      .all(workspaceId, normalizedViewId) as Array<{
      collection: string
      record_id: string
      role: ResourceRole
      granted_by: string
    }>
    if (!refs.length) return { frozenRecords: 0, expandedGrants: 0 }
    const uniqueMembers = [...new Set(memberIds.map((m) => m.trim()).filter(Boolean))]
    let expandedGrants = 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const ref of refs) {
        const ownerRow = this.db
          .prepare(
            `SELECT owner_account_id FROM resource_policies
             WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
          )
          .get(workspaceId, ref.collection, ref.record_id) as { owner_account_id?: string } | undefined
        for (const memberId of uniqueMembers) {
          if (ownerRow?.owner_account_id && memberId === ownerRow.owner_account_id) continue
          const existing = this.db
            .prepare(
              `SELECT role FROM record_grants
               WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'account' AND subject_id = ?`,
            )
            .get(workspaceId, ref.collection, ref.record_id, memberId) as { role: string } | undefined
          if (!existing) {
            this.db
              .prepare(
                `INSERT INTO record_grants
                  (workspace_id, collection, record_id, subject_type, subject_id, role, granted_by, created_at)
                 VALUES (?, ?, ?, 'account', ?, ?, ?, ?)`,
              )
              .run(workspaceId, ref.collection, ref.record_id, memberId, ref.role, actorId, now)
            expandedGrants += 1
          } else if ((ROLE_RANK[ref.role] ?? 0) > (ROLE_RANK[existing.role as ResourceRole] ?? 0)) {
            this.db
              .prepare(
                `UPDATE record_grants SET role = ?, granted_by = ?, created_at = ?
                 WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'account' AND subject_id = ?`,
              )
              .run(ref.role, actorId, now, workspaceId, ref.collection, ref.record_id, memberId)
            expandedGrants += 1
          }
        }
      }
      this.db
        .prepare(
          `DELETE FROM record_grants
           WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
        )
        .run(workspaceId, normalizedViewId)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.authorization.invalidateAll()
    return { frozenRecords: refs.length, expandedGrants }
  }

  /** 解锁或删除已被引用的 `/workspace-members` 锁定视图时，直接撤销其全部动态授权引用。 */
  revokeAllMemberViewGrants(actorId: string, workspaceId: string, viewId: string) {
    this.requireManager(actorId, workspaceId)
    const normalizedViewId = viewId.trim()
    if (!normalizedViewId) return { revokedRecords: 0 }
    const res = this.db
      .prepare(
        `DELETE FROM record_grants
         WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
      )
      .run(workspaceId, normalizedViewId)
    this.authorization.invalidateAll()
    return { revokedRecords: Number(res.changes) }
  }

  workspaceOwnerId(workspaceId: string): string | null {
    if (!workspaceId) return null
    const row = this.db.prepare('SELECT owner_id FROM workspaces WHERE id = ?').get(workspaceId) as
      | { owner_id?: string }
      | undefined
    return row?.owner_id?.trim() || null
  }

  workspaceProfile(actorId: string) {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const row = this.db
      .prepare(
        `SELECT a.name AS account_name, a.email AS login_email, m.display_name, m.avatar
         FROM workspace_members m
         JOIN accounts a ON a.id = m.account_id
         WHERE m.workspace_id = ? AND m.account_id = ?`,
      )
      .get(workspaceId, actorId) as { account_name: string | null; login_email: string | null; display_name: string; avatar: string } | undefined
    if (!row) throw new CollabError('不在这个工作区', 403)
    const email = row.login_email ?? ''
    const fallbackName = String(row.account_name ?? '').trim() || email
    return {
      workspaceId,
      accountId: actorId,
      email,
      name: row.display_name.trim(),
      fallbackName,
      avatar: row.avatar ?? '',
    }
  }

  noteActiveAccount(accountId: string, now = Date.now()) {
    const id = String(accountId ?? '').trim()
    if (!id) return
    this.lastActiveAccount = { accountId: id, at: now }
  }

  /** 本机模式下解析当前登录账号与空间（给本机 host MCP token 使用）。 */
  activeLocalActor(requestedWorkspaceId = '', now = Date.now()): { accountId: string; workspaceId: string } | null {
    const requested = String(requestedWorkspaceId ?? '').trim()
    const sessionRow = this.db
      .prepare(
        `SELECT s.account_id, COALESCE(s.last_seen_at, s.created_at, 0) AS seen_at
         FROM auth_sessions s
         JOIN accounts a ON a.id = s.account_id
         WHERE s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?)
         ORDER BY COALESCE(s.last_seen_at, s.created_at, 0) DESC, s.created_at DESC
         LIMIT 1`,
      )
      .get(now) as { account_id: string; seen_at: number } | undefined

    let accountId = ''
    if (this.lastActiveAccount) {
      const exists = this.db
        .prepare('SELECT id FROM accounts WHERE id = ?')
        .get(this.lastActiveAccount.accountId) as { id?: string } | undefined
      if (!exists?.id) {
        this.lastActiveAccount = null
      } else if (!sessionRow || this.lastActiveAccount.at >= sessionRow.seen_at) {
        accountId = exists.id
      }
    }
    if (!accountId && sessionRow?.account_id) accountId = sessionRow.account_id
    if (!accountId) {
      const preferredWs = this.activeWorkspaceId() || this.homeWorkspaceId()
      const ownerRow = (
        preferredWs
          ? this.db
              .prepare('SELECT owner_id FROM workspaces WHERE id = ? LIMIT 1')
              .get(preferredWs)
          : undefined
      ) as { owner_id?: string } | undefined
      const fallbackRow = (
        ownerRow?.owner_id
          ? ownerRow
          : this.db.prepare('SELECT owner_id FROM workspaces ORDER BY created_at LIMIT 1').get()
      ) as { owner_id?: string } | undefined
      accountId = String(fallbackRow?.owner_id ?? '').trim()
    }
    if (!accountId) return null
    const workspaceId =
      requested && this.isMember(accountId, requested)
        ? requested
        : this.accountActiveWorkspace(accountId) ?? ''
    return { accountId, workspaceId }
  }

  workspacePerson(actorId: string) {
    const requested = currentRequestWorkspaceId()
    const workspaceId =
      requested && this.isMember(actorId, requested)
        ? requested
        : this.accountActiveWorkspace(actorId)
    if (workspaceId) {
      const row = this.db
        .prepare(
          `SELECT COALESCE(NULLIF(m.display_name, ''), NULLIF(a.name, ''), NULLIF(a.email, ''), '用户') AS name,
                  COALESCE(NULLIF(m.avatar, ''), '') AS avatar
           FROM workspace_members m
           JOIN accounts a ON a.id = m.account_id
           WHERE m.workspace_id = ? AND m.account_id = ?`,
        )
        .get(workspaceId, actorId) as { name: string; avatar: string } | undefined
      if (row) {
        const avatar = row.avatar.trim()
        return { accountId: actorId, workspaceId, name: row.name, ...(avatar ? { avatar } : {}) }
      }
    }
    const account = this.db
      .prepare(
        `SELECT COALESCE(NULLIF(name, ''), NULLIF(email, ''), '用户') AS name,
                COALESCE(NULLIF(avatar, ''), '') AS avatar
         FROM accounts WHERE id = ?`,
      )
      .get(actorId) as { name: string; avatar: string } | undefined
    if (!account) return null
    const avatar = account.avatar.trim()
    return { accountId: actorId, workspaceId: workspaceId ?? '', name: account.name, ...(avatar ? { avatar } : {}) }
  }

  /** 读取指定工作区成员用于公开分享页展示的昵称与头像（不暴露邮箱等私密信息）。 */
  publicMemberProfile(workspaceId: string, accountId: string): { accountId: string; name: string; avatar: string } | null {
    const id = String(accountId ?? '').trim()
    if (!id) return null
    const ws = String(workspaceId ?? '').trim()
    if (ws) {
      const row = this.db
        .prepare(
          `SELECT COALESCE(NULLIF(m.display_name, ''), NULLIF(a.name, ''), NULLIF(a.email, ''), '') AS name,
                  COALESCE(NULLIF(m.avatar, ''), '') AS avatar
           FROM workspace_members m
           JOIN accounts a ON a.id = m.account_id
           WHERE m.workspace_id = ? AND m.account_id = ?`,
        )
        .get(ws, id) as { name: string; avatar: string } | undefined
      if (row) return { accountId: id, name: row.name.trim(), avatar: row.avatar.trim() }
    }
    const account = this.db
      .prepare(
        `SELECT COALESCE(NULLIF(name, ''), NULLIF(email, ''), '') AS name,
                COALESCE(NULLIF(avatar, ''), '') AS avatar
         FROM accounts WHERE id = ?`,
      )
      .get(id) as { name: string; avatar: string } | undefined
    return account ? { accountId: id, name: account.name.trim(), avatar: account.avatar.trim() } : null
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
    this.invalidateMemberCache(current.workspaceId, actorId)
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
      const id = String(item ?? '').trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push(id)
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
        const id = String(item ?? '').trim()
        if (!id || seen.has(id)) continue
        seen.add(id)
        ids.push(id)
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
    const workspaceId = requestedWorkspaceId.trim() || currentRequestWorkspaceId() || this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const row = this.db
      .prepare('SELECT value FROM collab_state WHERE key = ?')
      .get(this.prefsKey(workspaceId, actorId)) as { value?: string } | undefined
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
    if (!row?.value) return empty
    try {
      const parsed = JSON.parse(row.value) as Record<string, unknown>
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
    const theme =
      patch.theme === 'dark' || patch.theme === 'light'
        ? patch.theme
        : current.theme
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
    this.db
      .prepare(
        `INSERT INTO collab_state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(this.prefsKey(current.workspaceId, actorId), JSON.stringify(next))
    return { workspaceId: current.workspaceId, ...next }
  }

  setAgentPinned(actorId: string, agentId: string, pinned: boolean, requestedWorkspaceId = '') {
    const id = String(agentId ?? '').trim()
    if (!id) throw new CollabError('需要代理 ID', 400)
    const current = this.workspacePrefs(actorId, requestedWorkspaceId)
    const nextPinned = pinned
      ? [...current.pinnedAgents.filter((item) => item !== id), id]
      : current.pinnedAgents.filter((item) => item !== id)
    return this.saveWorkspacePrefs(actorId, { pinnedAgents: nextPinned }, current.workspaceId)
  }

  /** 远程工作区在本机留一份成员关系，方便文件权限查询。 */
  upsertPulledWorkspace(input: { accountId: string; id: string; name: string; avatar?: string; ownerId?: string; role?: string; createdAt?: number }) {
    const id = input.id.trim()
    if (!id || id === this.homeWorkspaceId()) return
    const name = input.name.trim() || '在线'
    const now = input.createdAt || Date.now()
    const existing = this.db.prepare('SELECT id FROM workspaces WHERE id = ?').get(id) as { id: string } | undefined
    if (!existing) {
      try {
        this.db
          .prepare('INSERT INTO workspaces (id, name, owner_id, created_at, avatar) VALUES (?, ?, ?, ?, ?)')
          .run(id, name, input.ownerId || input.accountId, now, input.avatar ?? '')
      } catch {
        this.db
          .prepare('INSERT INTO workspaces (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)')
          .run(id, name, input.ownerId || input.accountId, now)
      }
    } else {
      if (input.avatar !== undefined) {
        try {
          this.db.prepare('UPDATE workspaces SET name = ?, avatar = ? WHERE id = ?').run(name, input.avatar, id)
        } catch {
          this.db.prepare('UPDATE workspaces SET name = ? WHERE id = ?').run(name, id)
        }
      } else {
        this.db.prepare('UPDATE workspaces SET name = ? WHERE id = ?').run(name, id)
      }
    }
    const role = input.role === 'owner' || input.role === 'admin' || input.role === 'viewer' ? input.role : 'member'
    this.db
      .prepare(
        `INSERT INTO workspace_members (workspace_id, account_id, role, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_id, account_id) DO UPDATE SET role = excluded.role`,
      )
      .run(id, input.accountId, role, now)
    this.invalidateMemberCache(id, input.accountId)
  }

  listWorkspaces(accountId: string): Workspace[] {
    let rows: Array<{ id: string; name: string; avatar?: string; owner_id: string; created_at: number; role: WorkspaceRole }> = []
    try {
      rows = this.db
        .prepare(
          `SELECT w.id, w.name, COALESCE(w.avatar, '') AS avatar, w.owner_id, w.created_at, m.role
           FROM workspace_members m
           JOIN workspaces w ON w.id = m.workspace_id
           WHERE m.account_id = ?
           ORDER BY w.created_at`,
        )
        .all(accountId) as Array<{ id: string; name: string; avatar?: string; owner_id: string; created_at: number; role: WorkspaceRole }>
    } catch {
      rows = this.db
        .prepare(
          `SELECT w.id, w.name, w.owner_id, w.created_at, m.role
           FROM workspace_members m
           JOIN workspaces w ON w.id = m.workspace_id
           WHERE m.account_id = ?
           ORDER BY w.created_at`,
        )
        .all(accountId) as Array<{ id: string; name: string; owner_id: string; created_at: number; role: WorkspaceRole }>
    }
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
    if (this.isSuperAdmin(accountId)) return true
    const role = this.memberRole(accountId, workspaceId)
    return role === 'owner' || role === 'admin'
  }

  isPluginTakenDown(pluginId: string): boolean {
    const id = pluginId.trim()
    if (!id) return false
    try {
      const row = this.db
        .prepare('SELECT 1 AS ok FROM plugin_takedowns WHERE plugin_id = ?')
        .get(id) as { ok?: number } | undefined
      return Boolean(row)
    } catch {
      return false
    }
  }

  getPluginTakedown(pluginId: string): { pluginId: string; reason: string; byAccountId: string; createdAt: number } | null {
    const id = pluginId.trim()
    if (!id) return null
    try {
      const row = this.db
        .prepare('SELECT plugin_id, reason, by_account_id, created_at FROM plugin_takedowns WHERE plugin_id = ?')
        .get(id) as { plugin_id: string; reason: string; by_account_id: string; created_at: number } | undefined
      if (!row) return null
      return {
        pluginId: row.plugin_id,
        reason: row.reason,
        byAccountId: row.by_account_id,
        createdAt: Number(row.created_at) || 0,
      }
    } catch {
      return null
    }
  }

  setPluginTakedown(
    pluginId: string,
    active: boolean,
    opts?: { reason?: string; byAccountId?: string; now?: number },
  ) {
    const id = pluginId.trim()
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(id)) throw new CollabError('插件 ID 不合法', 400)
    const now = opts?.now ?? Date.now()
    const by = String(opts?.byAccountId ?? '').trim()
    const reason = String(opts?.reason ?? '').trim()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (active) {
        this.db
          .prepare(
            `INSERT INTO plugin_takedowns (plugin_id, reason, by_account_id, created_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(plugin_id) DO UPDATE SET
               reason = excluded.reason,
               by_account_id = excluded.by_account_id,
               created_at = excluded.created_at`,
          )
          .run(id, reason, by, now)
        try {
          this.db.prepare('UPDATE plugin_user_installs SET enabled = 0, updated_at = ? WHERE plugin_id = ?').run(now, id)
        } catch {
          /* table may not exist in older isolated test db */
        }
        this.activations.deleteResource('plugin', id)
      } else {
        this.db.prepare('DELETE FROM plugin_takedowns WHERE plugin_id = ?').run(id)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  getUserPluginInstall(
    accountId: string,
    workspaceId: string,
    pluginId: string,
  ): {
    pluginId: string
    versionHash: string
    versionLabel: string
    manifest: Record<string, unknown>
    enabled: boolean
    installedAt: number
    updatedAt: number
  } | null {
    if (!accountId || !workspaceId || !pluginId) return null
    try {
      const row = this.db
        .prepare(
          `SELECT plugin_id, version_hash, version_label, manifest_json, enabled, installed_at, updated_at
           FROM plugin_user_installs
           WHERE workspace_id = ? AND account_id = ? AND plugin_id = ?`,
        )
        .get(workspaceId, accountId, pluginId) as
        | {
            plugin_id: string
            version_hash: string
            version_label: string
            manifest_json: string
            enabled: number
            installed_at: number
            updated_at: number
          }
        | undefined
      if (!row) return null
      let manifest: Record<string, unknown> = {}
      try {
        const parsed = JSON.parse(row.manifest_json)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) manifest = parsed as Record<string, unknown>
      } catch {
        /* ignore malformed snapshot */
      }
      return {
        pluginId: row.plugin_id,
        versionHash: row.version_hash,
        versionLabel: row.version_label,
        manifest,
        enabled: Number(row.enabled) !== 0,
        installedAt: Number(row.installed_at) || 0,
        updatedAt: Number(row.updated_at) || 0,
      }
    } catch {
      return null
    }
  }

  listUserPluginInstalls(accountId: string, workspaceId: string) {
    if (!accountId || !workspaceId) return []
    try {
      const rows = this.db
        .prepare(
          `SELECT plugin_id, version_hash, version_label, manifest_json, enabled, installed_at, updated_at
           FROM plugin_user_installs
           WHERE workspace_id = ? AND account_id = ?
           ORDER BY plugin_id`,
        )
        .all(workspaceId, accountId) as Array<{
        plugin_id: string
        version_hash: string
        version_label: string
        manifest_json: string
        enabled: number
        installed_at: number
        updated_at: number
      }>
      return rows
        .filter((row) => !this.isPluginTakenDown(row.plugin_id))
        .map((row) => {
          let manifest: Record<string, unknown> = {}
          try {
            const parsed = JSON.parse(row.manifest_json)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) manifest = parsed as Record<string, unknown>
          } catch {
            /* ignore */
          }
          return {
            pluginId: row.plugin_id,
            versionHash: row.version_hash,
            versionLabel: row.version_label,
            manifest,
            enabled: Number(row.enabled) !== 0,
            installedAt: Number(row.installed_at) || 0,
            updatedAt: Number(row.updated_at) || 0,
          }
        })
    } catch {
      return []
    }
  }

  hasUserPluginInstall(accountId: string, workspaceId: string, pluginId: string): boolean {
    if (!accountId || !workspaceId || !pluginId) return false
    if (this.isPluginTakenDown(pluginId)) return false
    return Boolean(this.getUserPluginInstall(accountId, workspaceId, pluginId))
  }

  pinnedPluginVersion(accountId: string, workspaceId: string, pluginId: string): string | null {
    if (!accountId || !workspaceId || !pluginId) return null
    if (this.isPluginTakenDown(pluginId)) return null
    const install = this.getUserPluginInstall(accountId, workspaceId, pluginId)
    if (!install || !install.versionHash) return null
    return install.versionHash
  }

  setUserPluginInstall(
    accountId: string,
    workspaceId: string,
    pluginId: string,
    input: {
      versionHash: string
      versionLabel?: string
      manifest?: unknown
      enabled?: boolean
    },
    now = Date.now(),
  ) {
    this.requireMember(accountId, workspaceId)
    const id = pluginId.trim()
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(id)) throw new CollabError('插件 ID 不合法', 400)
    const hash = String(input.versionHash ?? '').trim()
    if (!hash) throw new CollabError('插件版本哈希不能为空', 400)
    const label = String(input.versionLabel ?? '').trim()
    const enabled = input.enabled !== false ? 1 : 0
    this.db
      .prepare(
        `INSERT INTO plugin_user_installs
          (workspace_id, account_id, plugin_id, version_hash, version_label, manifest_json, enabled, installed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, account_id, plugin_id) DO UPDATE SET
           version_hash = excluded.version_hash,
           version_label = excluded.version_label,
           manifest_json = excluded.manifest_json,
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`,
      )
      .run(workspaceId, accountId, id, hash, label, JSON.stringify(input.manifest ?? {}), enabled, now, now)
  }

  setUserPluginInstallEnabled(
    accountId: string,
    workspaceId: string,
    pluginId: string,
    enabled: boolean,
    now = Date.now(),
  ) {
    if (!accountId || !workspaceId || !pluginId) return
    try {
      this.db
        .prepare(
          `UPDATE plugin_user_installs
           SET enabled = ?, updated_at = ?
           WHERE workspace_id = ? AND account_id = ? AND plugin_id = ?`,
        )
        .run(enabled ? 1 : 0, now, workspaceId, accountId, pluginId)
    } catch {
      /* ignore if table absent */
    }
  }

  removeUserPluginInstall(accountId: string, workspaceId: string, pluginId: string) {
    this.requireMember(accountId, workspaceId)
    const id = pluginId.trim()
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(id)) throw new CollabError('插件 ID 不合法', 400)
    try {
      this.db
        .prepare('DELETE FROM plugin_user_installs WHERE workspace_id = ? AND account_id = ? AND plugin_id = ?')
        .run(workspaceId, accountId, id)
    } catch {
      /* ignore */
    }
    this.setPluginLoad(accountId, workspaceId, id, false)
  }

  hasAnyUserPluginInstall(pluginId: string, onlyEnabled = false): boolean {
    const id = pluginId.trim()
    if (!id || this.isPluginTakenDown(id)) return false
    try {
      const sql = onlyEnabled
        ? 'SELECT 1 AS ok FROM plugin_user_installs WHERE plugin_id = ? AND enabled = 1 LIMIT 1'
        : 'SELECT 1 AS ok FROM plugin_user_installs WHERE plugin_id = ? LIMIT 1'
      const row = this.db.prepare(sql).get(id) as { ok?: number } | undefined
      return Boolean(row)
    } catch {
      return false
    }
  }

  anyActiveUserPluginVersion(pluginId: string): string | null {
    const id = pluginId.trim()
    if (!id || this.isPluginTakenDown(id)) return null
    try {
      const row = this.db
        .prepare(
          `SELECT version_hash FROM plugin_user_installs
           WHERE plugin_id = ? AND enabled = 1
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(id) as { version_hash?: string } | undefined
      return row?.version_hash || null
    } catch {
      return null
    }
  }

  submitPublicPlugin(
    input: {
      pluginId: string
      versionHash: string
      versionLabel?: string
      workspaceId?: string
      submittedBy: string
      note?: string
      manifest?: unknown
    },
    now = Date.now(),
  ) {
    const pluginId = input.pluginId.trim()
    const versionHash = input.versionHash.trim().toLowerCase()
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(pluginId)) throw new CollabError('插件 ID 不合法', 400)
    if (!/^[0-9a-f]{6,64}$/.test(versionHash)) throw new CollabError('插件版本哈希不合法', 400)
    if (this.isPluginTakenDown(pluginId)) throw new CollabError('该插件已被合规下架，无法提交公开审核', 403)
    if (this.isPublicPluginRelease(pluginId, versionHash)) {
      throw new CollabError('该版本已审核通过并公开，无需重复提交', 409)
    }
    const acc = this.db
      .prepare('SELECT name, email FROM accounts WHERE id = ?')
      .get(input.submittedBy) as { name?: string; email?: string } | undefined
    const submitterName = String(acc?.name || acc?.email || input.submittedBy).trim()
    const note = String(input.note ?? '').trim()
    const existingPending = this.db
      .prepare(
        `SELECT id FROM plugin_public_submissions
         WHERE plugin_id = ? AND version_hash = ? AND status = 'pending'
         LIMIT 1`,
      )
      .get(pluginId, versionHash) as { id?: string } | undefined
    if (existingPending?.id) {
      this.db
        .prepare(
          `UPDATE plugin_public_submissions
           SET note = ?, version_label = ?, manifest_json = ?, created_at = ?
           WHERE id = ?`,
        )
        .run(
          note,
          String(input.versionLabel ?? '').trim(),
          JSON.stringify(input.manifest ?? {}),
          now,
          existingPending.id,
        )
      return this.getPublicPluginSubmission(existingPending.id)!
    }
    const subId = id('psub')
    this.db
      .prepare(
        `INSERT INTO plugin_public_submissions
          (id, plugin_id, version_hash, version_label, workspace_id, submitted_by, submitter_name,
           note, status, promote_builtin, reviewed_by, review_note, manifest_json, created_at, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, '', '', ?, ?, 0)`,
      )
      .run(
        subId,
        pluginId,
        versionHash,
        String(input.versionLabel ?? '').trim(),
        String(input.workspaceId ?? '').trim(),
        input.submittedBy,
        submitterName,
        note,
        JSON.stringify(input.manifest ?? {}),
        now,
      )
    return this.getPublicPluginSubmission(subId)!
  }

  private mapPublicSubmission(row: {
    id: string
    plugin_id: string
    version_hash: string
    version_label: string
    workspace_id: string
    submitted_by: string
    submitter_name: string
    note: string
    status: string
    promote_builtin: number
    reviewed_by: string
    review_note: string
    manifest_json: string
    created_at: number
    reviewed_at: number
  }) {
    let manifest: Record<string, unknown> = {}
    try {
      const parsed = JSON.parse(row.manifest_json)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) manifest = parsed as Record<string, unknown>
    } catch {
      /* ignore */
    }
    return {
      id: row.id,
      pluginId: row.plugin_id,
      versionHash: row.version_hash,
      versionLabel: row.version_label,
      workspaceId: row.workspace_id,
      submittedBy: row.submitted_by,
      submitterName: row.submitter_name,
      note: row.note,
      status: row.status as 'pending' | 'approved' | 'rejected' | 'revoked',
      promoteBuiltin: Number(row.promote_builtin) !== 0,
      reviewedBy: row.reviewed_by,
      reviewNote: row.review_note,
      manifest,
      createdAt: Number(row.created_at) || 0,
      reviewedAt: Number(row.reviewed_at) || 0,
    }
  }

  getPublicPluginSubmission(submissionId: string) {
    if (!submissionId) return null
    try {
      const row = this.db
        .prepare('SELECT * FROM plugin_public_submissions WHERE id = ?')
        .get(submissionId) as Parameters<CollabStore['mapPublicSubmission']>[0] | undefined
      return row ? this.mapPublicSubmission(row) : null
    } catch {
      return null
    }
  }

  listPublicPluginSubmissions(opts?: { status?: string; pluginId?: string; submittedBy?: string }) {
    try {
      const conds: string[] = []
      const params: unknown[] = []
      if (opts?.status) {
        conds.push('status = ?')
        params.push(opts.status)
      }
      if (opts?.pluginId) {
        conds.push('plugin_id = ?')
        params.push(opts.pluginId)
      }
      if (opts?.submittedBy) {
        conds.push('submitted_by = ?')
        params.push(opts.submittedBy)
      }
      const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
      const rows = this.db
        .prepare(`SELECT * FROM plugin_public_submissions ${where} ORDER BY created_at DESC LIMIT 200`)
        .all(...(params as string[])) as Array<Parameters<CollabStore['mapPublicSubmission']>[0]>
      return rows.map((row) => this.mapPublicSubmission(row))
    } catch {
      return []
    }
  }

  reviewPublicPluginSubmission(
    submissionId: string,
    decision: {
      approve: boolean
      promoteBuiltin?: boolean
      reviewNote?: string
      reviewerId: string
    },
    now = Date.now(),
  ) {
    const sub = this.getPublicPluginSubmission(submissionId)
    if (!sub) throw new CollabError('未找到对应的插件投稿单', 404)
    const reviewerId = String(decision.reviewerId ?? '').trim()
    const reviewNote = String(decision.reviewNote ?? '').trim()
    const promoteBuiltin = Boolean(decision.approve && decision.promoteBuiltin)
    const nextStatus = decision.approve ? 'approved' : 'rejected'
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `UPDATE plugin_public_submissions
           SET status = ?, promote_builtin = ?, reviewed_by = ?, review_note = ?, reviewed_at = ?
           WHERE id = ?`,
        )
        .run(nextStatus, promoteBuiltin ? 1 : 0, reviewerId, reviewNote, now, sub.id)
      if (decision.approve) {
        this.db
          .prepare(
            `INSERT INTO plugin_public_releases
              (plugin_id, version_hash, version_label, author_account_id, author_name, manifest_json, approved_by, approved_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(plugin_id, version_hash) DO UPDATE SET
               version_label = excluded.version_label,
               author_account_id = excluded.author_account_id,
               author_name = excluded.author_name,
               manifest_json = excluded.manifest_json,
               approved_by = excluded.approved_by,
               approved_at = excluded.approved_at`,
          )
          .run(
            sub.pluginId,
            sub.versionHash,
            sub.versionLabel,
            sub.submittedBy,
            sub.submitterName,
            JSON.stringify(sub.manifest ?? {}),
            reviewerId,
            now,
          )
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return this.getPublicPluginSubmission(sub.id)!
  }

  listPublicPluginReleases(pluginId?: string) {
    try {
      const sql = pluginId
        ? `SELECT plugin_id, version_hash, version_label, author_account_id, author_name, manifest_json, approved_by, approved_at
           FROM plugin_public_releases WHERE plugin_id = ? ORDER BY approved_at DESC`
        : `SELECT plugin_id, version_hash, version_label, author_account_id, author_name, manifest_json, approved_by, approved_at
           FROM plugin_public_releases ORDER BY approved_at DESC`
      const rows = (pluginId ? this.db.prepare(sql).all(pluginId) : this.db.prepare(sql).all()) as Array<{
        plugin_id: string
        version_hash: string
        version_label: string
        author_account_id: string
        author_name: string
        manifest_json: string
        approved_by: string
        approved_at: number
      }>
      return rows
        .filter((row) => !this.isPluginTakenDown(row.plugin_id))
        .map((row) => {
          let manifest: Record<string, unknown> = {}
          try {
            const parsed = JSON.parse(row.manifest_json)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) manifest = parsed as Record<string, unknown>
          } catch {
            /* ignore */
          }
          return {
            pluginId: row.plugin_id,
            versionHash: row.version_hash,
            versionLabel: row.version_label,
            authorAccountId: row.author_account_id,
            authorName: row.author_name,
            manifest,
            approvedBy: row.approved_by,
            approvedAt: Number(row.approved_at) || 0,
          }
        })
    } catch {
      return []
    }
  }

  isPublicPlugin(pluginId: string): boolean {
    const id = pluginId.trim()
    if (!id || this.isPluginTakenDown(id)) return false
    try {
      const row = this.db
        .prepare('SELECT 1 AS ok FROM plugin_public_releases WHERE plugin_id = ? LIMIT 1')
        .get(id) as { ok?: number } | undefined
      return Boolean(row)
    } catch {
      return false
    }
  }

  isPublicPluginRelease(pluginId: string, versionHash: string): boolean {
    const id = pluginId.trim()
    const hash = versionHash.trim().toLowerCase()
    if (!id || !hash || this.isPluginTakenDown(id)) return false
    try {
      const row = this.db
        .prepare('SELECT 1 AS ok FROM plugin_public_releases WHERE plugin_id = ? AND version_hash = ? LIMIT 1')
        .get(id, hash) as { ok?: number } | undefined
      return Boolean(row)
    } catch {
      return false
    }
  }

  revokePublicPlugin(pluginId: string, versionHash?: string, actorId = '', now = Date.now()) {
    const id = pluginId.trim()
    const hash = String(versionHash ?? '').trim().toLowerCase()
    if (!id) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (hash) {
        this.db.prepare('DELETE FROM plugin_public_releases WHERE plugin_id = ? AND version_hash = ?').run(id, hash)
        this.db
          .prepare(
            `UPDATE plugin_public_submissions
             SET status = 'revoked', reviewed_by = ?, reviewed_at = ?
             WHERE plugin_id = ? AND version_hash = ? AND status = 'approved'`,
          )
          .run(actorId, now, id, hash)
      } else {
        this.db.prepare('DELETE FROM plugin_public_releases WHERE plugin_id = ?').run(id)
        this.db
          .prepare(
            `UPDATE plugin_public_submissions
             SET status = 'revoked', reviewed_by = ?, reviewed_at = ?
             WHERE plugin_id = ? AND status = 'approved'`,
          )
          .run(actorId, now, id)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  canAccessPlugin(accountId: string, workspaceId: string, pluginId: string) {
    if (!accountId || !workspaceId || !pluginId || !this.isMember(accountId, workspaceId)) return false
    if (this.isPluginTakenDown(pluginId)) return false
    const bundle = this.activations.bundleFor({
      workspaceId,
      resourceKind: 'plugin',
      resourceId: pluginId,
      accountId,
    })
    if (bundle.personalRule) return bundle.personalRule.enabled
    const install = this.getUserPluginInstall(accountId, workspaceId, pluginId)
    return Boolean(install?.enabled)
  }

  hasPluginLoad(accountId: string, workspaceId: string, pluginId: string) {
    return this.canAccessPlugin(accountId, workspaceId, pluginId)
  }

  pluginLoadsFor(accountId: string, workspaceId: string) {
    if (!accountId || !workspaceId) return []
    const out = new Set<string>()
    for (const install of this.listUserPluginInstalls(accountId, workspaceId)) {
      if (install.enabled) out.add(install.pluginId)
      else out.delete(install.pluginId)
    }
    const bundles = this.activations.bundlesForKind({ workspaceId, resourceKind: 'plugin', accountId })
    for (const [pluginId, bundle] of bundles.entries()) {
      if (this.isPluginTakenDown(pluginId)) {
        out.delete(pluginId)
        continue
      }
      if (bundle.personalRule) {
        if (bundle.personalRule.enabled) out.add(pluginId)
        else out.delete(pluginId)
      }
    }
    return [...out].sort()
  }

  /**
   * 开发者卸载发布槽位时，保留已锁定独立版本的用户安装记录，
   * 仅清理未锁定版本的运行态与空间默认激活（合规强制下架才清空全部运行态）。
   */
  forgetPluginLoads(pluginId: string) {
    const id = pluginId.trim()
    if (!id) return
    this.activations.deleteResource('plugin', id)
  }

  loadedPluginIds() {
    const out = new Set<string>()
    try {
      const installRows = this.db
        .prepare('SELECT DISTINCT plugin_id FROM plugin_user_installs WHERE enabled = 1')
        .all() as Array<{ plugin_id: string }>
      for (const r of installRows) out.add(r.plugin_id)
    } catch {
      /* table not yet migrated in isolated test db */
    }
    try {
      const personalRows = this.db
        .prepare(
          `SELECT DISTINCT resource_id FROM resource_activations
           WHERE resource_kind = 'plugin' AND scope_kind = 'account' AND enabled = 1`,
        )
        .all() as Array<{ resource_id: string }>
      for (const r of personalRows) out.add(r.resource_id)
    } catch {
      /* table not yet migrated in isolated test db */
    }
    return [...out].filter((id) => !this.isPluginTakenDown(id)).sort()
  }

  setPluginLoad(accountId: string, workspaceId: string, pluginId: string, loaded: boolean, now = Date.now()) {
    this.requireMember(accountId, workspaceId)
    const id = pluginId.trim()
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(id)) throw new CollabError('插件 ID 不合法', 400)
    if (loaded && this.isPluginTakenDown(id)) {
      throw new CollabError('该插件已被超级管理员合规下架', 403)
    }
    this.setUserPluginInstallEnabled(accountId, workspaceId, id, loaded, now)
    this.activations.setRule({
      workspaceId,
      resourceKind: 'plugin',
      resourceId: id,
      scopeKind: 'account',
      accountId,
      enabled: loaded,
      updatedBy: accountId,
      now,
    })
  }

  ensurePluginOwnerAssignments(pluginId: string, now = Date.now()) {
    const existing = this.db
      .prepare('SELECT 1 AS ok FROM plugin_assignments WHERE plugin_id = ? LIMIT 1')
      .get(pluginId)
    if (existing) return 0
    const inserted = this.db
      .prepare(
        `INSERT OR IGNORE INTO plugin_assignments
          (workspace_id, plugin_id, plugin_version, subject_type, subject_id, created_by, created_at)
         SELECT w.id, ?, '', 'account', w.owner_id, w.owner_id, ?
         FROM workspaces w`,
      )
      .run(pluginId, now)
    return Number(inserted.changes)
  }

  removePluginPackage(_actorId: string, pluginId: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM plugin_assignments WHERE plugin_id = ?').run(pluginId)
      this.db.prepare('DELETE FROM plugin_workspace_config WHERE plugin_id = ?').run(pluginId)
      this.db.prepare('DELETE FROM plugin_account_config WHERE plugin_id = ?').run(pluginId)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** 只返回这个账号有权阅读的变更。桌面端拉取用这个，避免把同空间其他人的私有记录带下去。 */

  pulse(
    actorId: string,
    workspaceId: string,
    collection = '',
    recordId = '',
    now = Date.now(),
  ): PresenceRow {
    this.requireMember(actorId, workspaceId)
    this.requireAccount(actorId)
    let wsPresence = this.presenceByWorkspace.get(workspaceId)
    if (!wsPresence) {
      wsPresence = new Map()
      this.presenceByWorkspace.set(workspaceId, wsPresence)
    }
    wsPresence.set(actorId, {
      accountId: actorId,
      collection,
      recordId,
      seenAt: now,
    })
    const display = this.resolveMemberDisplay(workspaceId, actorId)
    return {
      workspaceId,
      accountId: actorId,
      name: display.name,
      avatar: display.avatar,
      collection,
      recordId,
      seenAt: now,
    }
  }

  presence(actorId: string, workspaceId: string, now = Date.now()): PresenceRow[] {
    this.requireMember(actorId, workspaceId)
    const wsPresence = this.presenceByWorkspace.get(workspaceId)
    if (!wsPresence || wsPresence.size === 0) return []
    const cutoff = now - PRESENCE_STALE_MS
    const rows: PresenceRow[] = []
    for (const [accountId, entry] of wsPresence) {
      if (entry.seenAt < cutoff) {
        wsPresence.delete(accountId)
        continue
      }
      const display = this.resolveMemberDisplay(workspaceId, accountId)
      rows.push({
        workspaceId,
        accountId,
        name: display.name,
        avatar: display.avatar,
        collection: entry.collection,
        recordId: entry.recordId,
        seenAt: entry.seenAt,
      })
    }
    if (wsPresence.size === 0) this.presenceByWorkspace.delete(workspaceId)
    rows.sort((a, b) => b.seenAt - a.seenAt)
    return rows
  }

  homeWorkspaceId() {
    return this.stateValue('home')
  }

  membership() {
    const active = this.activeWorkspaceId()
    const home = this.homeWorkspaceId()
    const rows = this.db
      .prepare('SELECT workspace_id, collection, record_id FROM resource_policies')
      .all() as Array<{ workspace_id: string; collection: string; record_id: string }>
    const mine = new Set<string>()
    const any = new Set<string>()
    for (const row of rows) {
      const key = `${row.collection}\t${row.record_id}`
      any.add(key)
      if (row.workspace_id === active) mine.add(key)
    }
    return { active, home, mine, any, strict: Boolean(currentAccountId()) }
  }

  private stateValue(key: string) {
    const row = this.db.prepare('SELECT value FROM collab_state WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value || null
  }

  setActive(actorId: string, workspaceId: string) {
    this.requireMember(actorId, workspaceId)
    this.rememberActive(actorId, workspaceId)
    return workspaceId
  }

  accountActiveWorkspace(accountId: string) {
    const row = this.db.prepare('SELECT active_workspace_id FROM accounts WHERE id = ?').get(accountId) as
      | { active_workspace_id?: string }
      | undefined
    return row?.active_workspace_id || null
  }

  private rememberActive(accountId: string, workspaceId: string) {
    this.db.prepare('UPDATE accounts SET active_workspace_id = ? WHERE id = ?').run(workspaceId, accountId)
    const caller = currentAccountId()
    if (!caller || caller === accountId) this.writeState('active', workspaceId)
  }

  recordIds(workspaceId: string, collection: string) {
    const rows = this.db
      .prepare('SELECT record_id FROM resource_policies WHERE workspace_id = ? AND collection = ?')
      .all(workspaceId, collection) as Array<{ record_id: string }>
    return new Set(rows.map((row) => row.record_id))
  }

  isRecordTakenByOtherWorkspace(workspaceId: string, collection: string, recordId: string): boolean {
    if (!workspaceId || !collection || !recordId) return false
    const elsewhere = this.db
      .prepare(
        `SELECT 1 FROM resource_policies
         WHERE collection = ? AND record_id = ? AND workspace_id != ? LIMIT 1`,
      )
      .get(collection, recordId, workspaceId)
    return Boolean(elsewhere)
  }

  attach(
    workspaceId: string,
    collection: string,
    recordId: string,
    now = Date.now(),
    policy: ResourcePolicyInput = {},
  ) {
    const owner = this.db.prepare('SELECT owner_id FROM workspaces WHERE id = ?').get(workspaceId) as
      | { owner_id: string }
      | undefined
    if (!owner) throw new CollabError('工作区不存在', 404)
    if (collection === '/plugins' && isRegisteredBuiltinPlugin(recordId)) return
    const caller = currentAccountId()
    const recordOwner = caller || owner.owner_id
    if (this.isRecordTakenByOtherWorkspace(workspaceId, collection, recordId)) {
      throw new CollabError('这条记录已经属于另一个空间', 409)
    }
    this.authorization.attach(
      { type: 'account', accountId: recordOwner, workspaceId },
      { type: 'record', workspaceId, collection, recordId },
      policy,
      now,
    )
  }

  /** 以显式 owner 挂载记录归属与策略（用于 /views 视图创建与默认种子视图懒初始化）。 */
  attachAs(
    workspaceId: string,
    collection: string,
    recordId: string,
    ownerAccountId: string,
    policy: ResourcePolicyInput = {},
    now = Date.now(),
  ) {
    if (!workspaceId || !collection || !recordId) return
    const ownerRow = this.db.prepare('SELECT owner_id FROM workspaces WHERE id = ?').get(workspaceId) as
      | { owner_id: string }
      | undefined
    if (!ownerRow) return
    const recordOwner = ownerAccountId.trim() || ownerRow.owner_id
    if (!recordOwner) return
    this.authorization.attach(
      { type: 'account', accountId: recordOwner, workspaceId },
      { type: 'record', workspaceId, collection, recordId },
      policy,
      now,
    )
  }

  /** 移除记录在工作区内的归属、策略与定向授权（用于删除视图等硬删场景）。 */
  detachRecord(workspaceId: string, collection: string, recordId: string) {
    if (!workspaceId || !collection || !recordId) return
    this.db
      .prepare('DELETE FROM record_grants WHERE workspace_id = ? AND collection = ? AND record_id = ?')
      .run(workspaceId, collection, recordId)
    this.db
      .prepare('DELETE FROM access_requests WHERE workspace_id = ? AND collection = ? AND record_id = ?')
      .run(workspaceId, collection, recordId)
    this.db
      .prepare('DELETE FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?')
      .run(workspaceId, collection, recordId)
    this.authorization.invalidate(workspaceId, collection)
  }

  private directExternalRecordIds(workspaceId: string, collection: string): Set<string> {
    if (!workspaceId || !collection) return new Set()
    const rows = this.db
      .prepare(
        `SELECT DISTINCT g.record_id
         FROM record_grants g
         JOIN workspace_members m
           ON m.workspace_id = g.workspace_id AND m.account_id = g.subject_id
         WHERE g.workspace_id = ? AND g.collection = ?
           AND g.subject_type = 'account'
           AND m.member_kind IN ('external', 'guest')`,
      )
      .all(workspaceId, collection) as Array<{ record_id: string }>
    return new Set(rows.map((r) => r.record_id))
  }

  /** 查询某集合内存在外部/访客协作者授权的 record_id 集合（正交外部标记）。 */
  collectionExternalSharedIds(workspaceId: string, collection: string): Set<string> {
    return this.directExternalRecordIds(workspaceId, collection)
  }

  canReadRecord(collection: string, recordId: string, record?: Record<string, unknown>, actorId?: string) {
    const caller = actorId || currentAccountId()
    const workspaceId = this.activeWorkspaceId()
    if (getRuntimePolicy().authzMode === 'rbac' && (!caller || !workspaceId)) return false
    if (!caller || !workspaceId) return true
    return this.authorization.authorize(
      { type: 'account', accountId: caller, workspaceId },
      'resource:read',
      { type: 'record', workspaceId, collection, recordId, ...(record ? { record } : {}) },
    ).allowed
  }

  private resolveRecordTarget(collection: string, recordId: string): { collection: string; recordId: string } {
    const col = collection.trim()
    const idPart = recordId.trim()
    if ((col === '/data' || col === '/trash') && idPart.includes('::')) {
      const sep = idPart.indexOf('::')
      const table = idPart.slice(0, sep).trim().replace(/^\/+/, '')
      const source = idPart.slice(sep + 2).trim()
      if (table && source) return { collection: `/${table}`, recordId: source }
    }
    return { collection: col, recordId: idPart }
  }

  recordAccess(actorId: string, collection: string, recordId: string, record?: Record<string, unknown>) {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const target = this.resolveRecordTarget(collection, recordId)
    if (!this.canReadRecord(target.collection, target.recordId, record, actorId)) {
      throw new CollabError('没有权限', 403)
    }
    const resource = {
      type: 'record' as const,
      workspaceId,
      collection: target.collection,
      recordId: target.recordId,
      ...(record ? { record } : {}),
    }
    const actorObj = { type: 'account' as const, accountId: actorId, workspaceId }
    const canManage = this.authorization.authorize(actorObj, 'resource:manage-permissions', resource).allowed
    const readDecision = this.authorization.authorize(actorObj, 'resource:read', resource)
    const effectiveRole = readDecision.allowed ? readDecision.effectiveRole : undefined
    const inheritance = this.authorization.inheritanceInfo(resource)
    const base = this.accessRows(workspaceId, target.collection, target.recordId)
    const ancestors = inheritance.ancestors.map((ancestor) => ({
      ...ancestor,
      ...this.accessRows(workspaceId, ancestor.collection, ancestor.recordId),
    }))
    let effectiveScope = base.scope
    let effectiveHasExternalCollaborator = base.hasExternalCollaborator
    if (inheritance.mode === 'inherit' && ancestors.length > 0) {
      if (effectiveScope !== 'workspace' && ancestors.some((a) => a.scope === 'workspace')) {
        effectiveScope = 'workspace'
      } else if (
        effectiveScope === 'personal' &&
        ancestors.some(
          (a) =>
            a.scope === 'shared' ||
            a.people.some((p) => p.id !== a.ownerId) ||
            a.memberViews.length > 0 ||
            a.channels.length > 0,
        )
      ) {
        effectiveScope = 'shared'
      }
      if (!effectiveHasExternalCollaborator && ancestors.some((a) => a.hasExternalCollaborator)) {
        effectiveHasExternalCollaborator = true
      }
    }
    return {
      ...base,
      private: effectiveScope === 'personal',
      scope: effectiveScope,
      hasExternalCollaborator: effectiveHasExternalCollaborator,
      canManage,
      ...(effectiveRole ? { effectiveRole } : {}),
      people: base.people.map((row) => {
        const editable = Boolean(canManage && row.role !== 'owner' && row.id !== base.ownerId && row.id !== actorId)
        return { ...row, canEdit: editable, canRevoke: editable }
      }),
      memberViews: base.memberViews.map((row) => ({
        ...row,
        canEdit: canManage,
        canRevoke: canManage,
      })),
      channels: base.channels.map((row) => ({
        ...row,
        canEdit: canManage,
        canRevoke: canManage,
      })),
      currentAccountId: actorId,
      roleChain: this.authorization.roleChain(actorId, resource),
      policy: (() => {
        const wsPolicy = this.workspacePermissionPolicy(workspaceId)
        return {
          allowExternalShare: isPolicyExternalShareAllowed(wsPolicy, target.collection),
          allowAgentEditShare: isPolicyAgentEditShareAllowed(wsPolicy),
        }
      })(),
      inheritance: {
        mode: inheritance.mode,
        hasParent: inheritance.hasParent,
        parent: inheritance.parent,
        ancestors,
      },
    }
  }

  setRecordInheritance(
    actorId: string,
    collection: string,
    recordId: string,
    mode: 'inherit' | 'custom',
  ) {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const target = this.resolveRecordTarget(collection, recordId)
    const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
    try {
      this.authorization.setInheritanceMode({ type: 'account', accountId: actorId, workspaceId }, resource, mode)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('permission denied')) throw new CollabError('没有权限', 403)
      throw new CollabError(message, 400)
    }
    this.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.inherit',
      collection: target.collection,
      recordId: target.recordId,
      detail: mode === 'inherit' ? '开启继承上级权限' : '断开上级继承，改为独立权限',
    })
    return this.recordAccess(actorId, target.collection, target.recordId)
  }

  /**
   * 校验将某个 `/views` 视图从空间全员（members）切回仅受邀（private）时，
   * 该表在 `saved_views` 中仍至少保留 1 个有效的空间视图（忽略已删除旧视图残留的幽灵策略行）。
   */
  private assertWorkspaceViewRemainsForPrivatize(workspaceId: string, recordId: string) {
    const sep = recordId.indexOf('::')
    if (sep <= 0) return
    const tableName = recordId.slice(0, sep)
    const tablePrefix = `${tableName}::`
    const collectionPath = `/${tableName}`
    const current = this.db
      .prepare(
        `SELECT access_mode FROM resource_policies
         WHERE workspace_id = ? AND collection = '/views' AND record_id = ?`,
      )
      .get(workspaceId, recordId) as { access_mode?: string } | undefined
    if (current?.access_mode !== 'members') return

    let hasSavedViewsForTable = false
    try {
      hasSavedViewsForTable = Boolean(
        this.db
          .prepare(
            `SELECT 1 AS ok FROM saved_views
             WHERE (workspace_id = ? OR workspace_id = '') AND collection = ?
             LIMIT 1`,
          )
          .get(workspaceId, collectionPath),
      )
    } catch {
      hasSavedViewsForTable = false
    }

    const row = hasSavedViewsForTable
      ? (this.db
          .prepare(
            `SELECT COUNT(DISTINCT p.record_id) AS cnt
             FROM resource_policies p
             JOIN saved_views v
               ON (v.workspace_id = p.workspace_id OR v.workspace_id = '')
              AND v.collection = ?
              AND substr(p.record_id, ?) = v.view_id
             WHERE p.workspace_id = ?
               AND p.collection = '/views'
               AND substr(p.record_id, 1, ?) = ?
               AND p.access_mode = 'members'`,
          )
          .get(collectionPath, tablePrefix.length + 1, workspaceId, tablePrefix.length, tablePrefix) as
          | { cnt?: number }
          | undefined)
      : (this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM resource_policies
             WHERE workspace_id = ? AND collection = '/views'
               AND substr(record_id, 1, ?) = ?
               AND access_mode = 'members'`,
          )
          .get(workspaceId, tablePrefix.length, tablePrefix) as { cnt?: number } | undefined)

    if (Number(row?.cnt ?? 0) <= 1) {
      throw new CollabError('至少保留一个空间视图', 400)
    }
  }

  setRecordAccessMode(
    actorId: string,
    collection: string,
    recordId: string,
    accessMode: 'private' | 'members',
    memberDefaultRole?: 'viewer' | 'editor',
  ) {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const target = this.resolveRecordTarget(collection, recordId)
    if (target.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (target.collection === '/comments' || target.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    let effectiveDefaultRole: 'viewer' | 'editor' | undefined = memberDefaultRole
    if (target.collection === '/agents' && accessMode === 'members') {
      if (memberDefaultRole === 'editor') {
        const validated = this.validateAgentShareRole(workspaceId, 'editor', 'internal')
        effectiveDefaultRole = validated === 'editor' ? 'editor' : 'viewer'
      } else {
        effectiveDefaultRole = 'viewer'
      }
    }
    if (target.collection === '/views' && accessMode === 'private') {
      this.assertWorkspaceViewRemainsForPrivatize(workspaceId, target.recordId)
    }
    const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
    try {
      this.authorization.setAccessMode(
        { type: 'account', accountId: actorId, workspaceId },
        resource,
        accessMode,
        effectiveDefaultRole,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('permission denied')) throw new CollabError('没有权限', 403)
      throw new CollabError(message, 400)
    }
    this.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.mode',
      collection: target.collection,
      recordId: target.recordId,
      detail: accessMode === 'private' ? '切换为仅受邀人员可见' : '切换为空间全员可见',
    })
    return this.recordAccess(actorId, collection, recordId)
  }

  shareWithEmail(
    actorId: string,
    collection: string,
    recordId: string,
    email: string,
    role: ResourceRole = 'editor',
    collaboratorKind: 'internal' | 'external' = 'external',
    now = Date.now(),
  ) {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const target = this.resolveRecordTarget(collection, recordId)
    if (target.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (target.collection === '/comments' || target.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    if (collaboratorKind === 'external') {
      this.assertExternalShareAllowed(workspaceId, target.collection)
    }
    const effectiveRole: ResourceRole =
      target.collection === '/agents' ? this.validateAgentShareRole(workspaceId, role, collaboratorKind) : role
    const owned = this.db
      .prepare('SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?')
      .get(workspaceId, target.collection, target.recordId) as { ok: number } | undefined
    if (!owned) throw new CollabError('记录不在这个工作区', 404)
    const normalized = email.trim().toLowerCase()
    if (!normalized) throw new CollabError('邮箱不能为空', 400)
    const account = this.db.prepare('SELECT id FROM accounts WHERE email = ?').get(normalized) as { id: string } | undefined
    if (!account) throw new CollabError('没有这个邮箱，对方需要先注册', 404)
    const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
    const decision = this.authorization.authorize(
      { type: 'account', accountId: actorId, workspaceId },
      'resource:share',
      resource,
    )
    if (!decision.allowed) throw new CollabError('没有权限', 403)
    const membership = this.db
      .prepare('SELECT member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
      .get(workspaceId, account.id) as { member_kind: string } | undefined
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
      this.db
        .prepare(
          `INSERT INTO workspace_members (workspace_id, account_id, role, member_kind, created_at)
           VALUES (?, ?, 'member', 'external', ?)
           ON CONFLICT(workspace_id, account_id) DO NOTHING`,
        )
        .run(workspaceId, account.id, now)
      this.invalidateMemberCache(workspaceId, account.id)
    }
    this.authorization.grant(actorId, resource, 'account', account.id, effectiveRole, now)
    this.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.grant',
      collection: target.collection,
      recordId: target.recordId,
      detail: `授权给 ${normalized}（${effectiveRole}）`,
      now,
    })
    return this.accessRows(workspaceId, target.collection, target.recordId)
  }

  /** 按账号 ID 直接授权给当前空间内成员（用于 1v1 私聊内一键授权给对方）。 */
  shareWithAccount(
    actorId: string,
    collection: string,
    recordId: string,
    targetAccountId: string,
    role: ResourceRole = 'editor',
    now = Date.now(),
  ) {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const normalizedId = targetAccountId.trim()
    if (!normalizedId) throw new CollabError('目标账号不能为空', 400)
    if (normalizedId === actorId) throw new CollabError('无需给自己重复授权', 400)
    const target = this.resolveRecordTarget(collection, recordId)
    if (target.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (target.collection === '/comments' || target.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    const owned = this.db
      .prepare('SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?')
      .get(workspaceId, target.collection, target.recordId) as { ok: number } | undefined
    if (!owned) throw new CollabError('记录不在这个工作区', 404)
    const account = this.db
      .prepare('SELECT id, email, name FROM accounts WHERE id = ?')
      .get(normalizedId) as { id: string; email?: string; name?: string } | undefined
    if (!account) throw new CollabError('目标账号不存在', 404)
    const membership = this.db
      .prepare('SELECT member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
      .get(workspaceId, account.id) as { member_kind: string } | undefined
    if (!membership || membership.member_kind === 'guest') {
      throw new CollabError('对方不是当前空间的成员或外部协作者', 409)
    }
    const collabKind: 'internal' | 'external' = membership.member_kind === 'member' ? 'internal' : 'external'
    const effectiveRole: ResourceRole =
      target.collection === '/agents' ? this.validateAgentShareRole(workspaceId, role, collabKind) : role
    const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
    const decision = this.authorization.authorize(
      { type: 'account', accountId: actorId, workspaceId },
      'resource:share',
      resource,
    )
    if (!decision.allowed) throw new CollabError('没有权限', 403)
    this.authorization.grant(actorId, resource, 'account', account.id, effectiveRole, now)
    this.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.grant',
      collection: target.collection,
      recordId: target.recordId,
      detail: `授权给 ${account.name || account.email || account.id}（${effectiveRole}）`,
      now,
    })
    return this.accessRows(workspaceId, target.collection, target.recordId)
  }

  revokeRecordGrant(
    actorId: string,
    collection: string,
    recordId: string,
    subjectType: 'account' | 'member_view' | 'channel',
    subjectId: string,
  ) {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    const target = this.resolveRecordTarget(collection, recordId)
    const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
    const decision = this.authorization.authorize(
      { type: 'account', accountId: actorId, workspaceId },
      'resource:manage-permissions',
      resource,
    )
    if (!decision.allowed) throw new CollabError('没有权限', 403)
    const policy = this.db
      .prepare(
        `SELECT owner_account_id FROM resource_policies
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      )
      .get(workspaceId, target.collection, target.recordId) as { owner_account_id?: string } | undefined
    if (subjectType === 'account' && subjectId === policy?.owner_account_id) {
      throw new CollabError('不能移除数据创建者', 400)
    }
    if (subjectType === 'account' && subjectId === actorId) {
      throw new CollabError('不能移除自己的权限', 400)
    }
    const removed = this.db
      .prepare(
        `DELETE FROM record_grants
         WHERE workspace_id = ? AND collection = ? AND record_id = ?
           AND subject_type = ? AND subject_id = ?`,
      )
      .run(workspaceId, target.collection, target.recordId, subjectType, subjectId)
    if (!removed.changes) throw new CollabError('协作者不存在', 404)
    if (subjectType === 'account') this.cleanupExternalMembership(workspaceId, subjectId)
    this.authorization.invalidate(workspaceId, target.collection)
    this.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.revoke',
      collection: target.collection,
      recordId: target.recordId,
      detail: `移除了协作者权限（${subjectType}）`,
    })
    return this.accessRows(workspaceId, target.collection, target.recordId)
  }

  /**
   * 预加载主集合的 `resource_policies`，并为跨集合父子继承提供按需懒查与环路保护的记忆化 DFS 求解器。
   */
  private createCollectionPolicyGraph(workspaceId: string, collection: string) {
    type PolicySummary = {
      record_id: string
      access_mode: string
      owner_account_id: string
      parent_collection: string
      parent_record_id: string
    }
    const policies = this.db
      .prepare(
        `SELECT record_id, access_mode, owner_account_id, parent_collection, parent_record_id
         FROM resource_policies
         WHERE workspace_id = ? AND collection = ?`,
      )
      .all(workspaceId, collection) as PolicySummary[]
    const policyById = new Map(policies.map((row) => [row.record_id, row]))
    const crossPolicyCache = new Map<string, PolicySummary | null>()

    const getPolicy = (col: string, recId: string): PolicySummary | null => {
      if (col === collection) return policyById.get(recId) ?? null
      const key = `${col}\t${recId}`
      if (crossPolicyCache.has(key)) return crossPolicyCache.get(key) ?? null
      const row = this.db
        .prepare(
          `SELECT record_id, access_mode, owner_account_id, parent_collection, parent_record_id
           FROM resource_policies
           WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
        )
        .get(workspaceId, col, recId) as PolicySummary | undefined
      const found = row ?? null
      crossPolicyCache.set(key, found)
      return found
    }

    const createResolver = <T>(
      fallbackOnCycle: T,
      evaluate: (
        col: string,
        recId: string,
        policy: PolicySummary | null,
        resolveParent: (parentCol: string, parentId: string) => T,
      ) => T,
    ) => {
      const memo = new Map<string, T>()
      const walk = (col: string, recId: string, visiting = new Set<string>(), depth = 0): T => {
        const key = `${col}\t${recId}`
        if (memo.has(key)) return memo.get(key)!
        if (visiting.has(key) || depth > 64) return fallbackOnCycle
        visiting.add(key)
        const value = evaluate(col, recId, getPolicy(col, recId), (parentCol, parentId) =>
          walk(parentCol, parentId, visiting, depth + 1),
        )
        visiting.delete(key)
        memo.set(key, value)
        return value
      }
      return walk
    }

    return { policies, policyById, getPolicy, createResolver }
  }

  /** Notion 对齐三态内部域：'workspace'（空间全员） / 'shared'（仅受邀协作者，不论内外，含继承链） / 'personal'（仅创建者）。 */
  collectionOwnership(workspaceId: string, collection: string) {
    const { policies, policyById, createResolver } = this.createCollectionPolicyGraph(workspaceId, collection)

    const grants = this.db
      .prepare(
        `SELECT record_id, subject_type, subject_id
         FROM record_grants
         WHERE workspace_id = ? AND collection = ?`,
      )
      .all(workspaceId, collection) as Array<{ record_id: string; subject_type: string; subject_id: string }>
    const directSharedIds = new Set<string>()
    for (const grant of grants) {
      const ownerId = policyById.get(grant.record_id)?.owner_account_id ?? ''
      if (grant.subject_type === 'account' && ownerId && grant.subject_id === ownerId) continue
      directSharedIds.add(grant.record_id)
    }

    const crossSharedCache = new Map<string, boolean>()
    const hasDirectGrant = (col: string, recId: string, ownerId: string): boolean => {
      if (col === collection) return directSharedIds.has(recId)
      const key = `${col}\t${recId}`
      if (crossSharedCache.has(key)) return crossSharedCache.get(key)!
      const rows = this.db
        .prepare(
          `SELECT subject_type, subject_id FROM record_grants
           WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
        )
        .all(workspaceId, col, recId) as Array<{ subject_type: string; subject_id: string }>
      const shared = rows.some((g) => !(g.subject_type === 'account' && ownerId && g.subject_id === ownerId))
      crossSharedCache.set(key, shared)
      return shared
    }

    const resolveScope = createResolver<'personal' | 'workspace' | 'shared'>(
      'personal',
      (col, recId, policy, resolveParent) => {
        if (!policy) {
          return hasDirectGrant(col, recId, '') ? 'shared' : 'personal'
        }
        if (policy.access_mode === 'members') return 'workspace'
        if (policy.access_mode === 'inherit' && policy.parent_record_id) {
          const parentScope = resolveParent(policy.parent_collection || col, policy.parent_record_id)
          if (parentScope === 'workspace') return 'workspace'
          if (parentScope === 'shared' || hasDirectGrant(col, recId, policy.owner_account_id)) return 'shared'
          return 'personal'
        }
        return hasDirectGrant(col, recId, policy.owner_account_id) ? 'shared' : 'personal'
      },
    )

    const map = new Map<string, 'personal' | 'workspace' | 'shared'>()
    for (const row of policies) {
      map.set(row.record_id, resolveScope(collection, row.record_id))
    }
    return map
  }

  /** 返回该集合下存在外部协作者/访客授权的记录 ID 集合（含继承链，正交外部标记，不覆盖内部三态）。 */
  collectionExternalCollaborators(workspaceId: string, collection: string): Set<string> {
    const directSet = this.directExternalRecordIds(workspaceId, collection)
    const { policies, createResolver } = this.createCollectionPolicyGraph(workspaceId, collection)
    const crossExtCache = new Map<string, boolean>()

    const hasDirectExternal = (col: string, recId: string): boolean => {
      if (col === collection) return directSet.has(recId)
      const key = `${col}\t${recId}`
      if (crossExtCache.has(key)) return crossExtCache.get(key)!
      const hit = Boolean(
        this.db
          .prepare(
            `SELECT 1 FROM record_grants g
             JOIN workspace_members m
               ON g.subject_type = 'account'
              AND m.workspace_id = g.workspace_id
              AND m.account_id = g.subject_id
              AND m.member_kind IN ('external', 'guest')
             WHERE g.workspace_id = ? AND g.collection = ? AND g.record_id = ?
             LIMIT 1`,
          )
          .get(workspaceId, col, recId),
      )
      crossExtCache.set(key, hit)
      return hit
    }

    const hasExternalOn = createResolver<boolean>(false, (col, recId, policy, resolveParent) => {
      if (hasDirectExternal(col, recId)) return true
      if (policy?.access_mode === 'inherit' && policy.parent_record_id) {
        return resolveParent(policy.parent_collection || col, policy.parent_record_id)
      }
      return false
    })

    const out = new Set<string>(directSet)
    for (const p of policies) {
      if (p.access_mode === 'inherit' && p.parent_record_id && hasExternalOn(collection, p.record_id)) {
        out.add(p.record_id)
      }
    }
    return out
  }

  /** 查询单条记录的继承配置与祖先链（从顶层祖先到直接父级），不要求当前账号必须先调用 recordAccess。 */
  recordInheritance(workspaceId: string, collection: string, recordId: string) {
    const target = this.resolveRecordTarget(collection, recordId)
    return this.authorization.inheritanceInfo({
      type: 'record',
      workspaceId,
      collection: target.collection,
      recordId: target.recordId,
    })
  }

  /**
   * 批量解析集合内所有处于 `access_mode = 'inherit'` 的记录，沿继承链向上找到最近的命中 `directKeys` 的祖先。
   * 用于公开链接等随统一继承开关向下传递的能力（不计入本条自身，仅返回继承来源）。
   * `directKeys` 的元素格式为 `${collection}\t${recordId}`。
   */
  collectionInheritedSources(
    workspaceId: string,
    collection: string,
    directKeys: ReadonlySet<string>,
  ): Map<string, { collection: string; recordId: string }> {
    const out = new Map<string, { collection: string; recordId: string }>()
    if (!directKeys.size) return out
    const { policies, createResolver } = this.createCollectionPolicyGraph(workspaceId, collection)

    const findHitOrAncestor = createResolver<{ collection: string; recordId: string } | null>(
      null,
      (col, recId, policy, resolveParent) => {
        if (directKeys.has(`${col}\t${recId}`)) return { collection: col, recordId: recId }
        if (policy?.access_mode === 'inherit' && policy.parent_record_id) {
          return resolveParent(policy.parent_collection || col, policy.parent_record_id)
        }
        return null
      },
    )

    for (const p of policies) {
      if (p.access_mode !== 'inherit' || !p.parent_record_id) continue
      const source = findHitOrAncestor(
        p.parent_collection || collection,
        p.parent_record_id,
        new Set([`${collection}\t${p.record_id}`]),
        1,
      )
      if (source) out.set(p.record_id, source)
    }
    return out
  }

  /**
   * 从指定根记录出发，按 BFS 枚举所有处于有效 `access_mode = 'inherit'` 链上的后代记录。
   * 任意节点关闭继承（private / members）即截断该分支，绝不返回其本身及其后代。
   */
  collectInheritingDescendants(
    workspaceId: string,
    collection: string,
    rootRecordId: string,
    maxCount = 2000,
  ): Array<{ collection: string; recordId: string; parentCollection: string; parentRecordId: string }> {
    const out: Array<{ collection: string; recordId: string; parentCollection: string; parentRecordId: string }> = []
    const visited = new Set<string>([`${collection}\t${rootRecordId}`])
    const queue: Array<{ collection: string; recordId: string }> = [{ collection, recordId: rootRecordId }]
    const stmt = this.db.prepare(
      `SELECT collection, record_id, parent_collection, parent_record_id
       FROM resource_policies
       WHERE workspace_id = ?
         AND access_mode = 'inherit'
         AND parent_record_id = ?
         AND (parent_collection = ? OR (parent_collection = '' AND collection = ?))`,
    )
    while (queue.length > 0 && out.length < maxCount) {
      const current = queue.shift()!
      const children = stmt.all(
        workspaceId,
        current.recordId,
        current.collection,
        current.collection,
      ) as Array<{ collection: string; record_id: string; parent_collection: string; parent_record_id: string }>
      for (const child of children) {
        const key = `${child.collection}\t${child.record_id}`
        if (visited.has(key)) continue
        visited.add(key)
        out.push({
          collection: child.collection,
          recordId: child.record_id,
          parentCollection: child.parent_collection || current.collection,
          parentRecordId: child.parent_record_id,
        })
        if (out.length >= maxCount) break
        queue.push({ collection: child.collection, recordId: child.record_id })
      }
    }
    return out
  }

  collectionRecordOwners(workspaceId: string, collection: string) {
    const map = new Map<string, string>()
    const policies = this.db
      .prepare(
        `SELECT record_id, owner_account_id FROM resource_policies
         WHERE workspace_id = ? AND collection = ?`,
      )
      .all(workspaceId, collection) as Array<{ record_id: string; owner_account_id: string }>
    for (const row of policies) {
      if (row.owner_account_id) map.set(row.record_id, row.owner_account_id)
    }
    return map
  }

  externallySharedRecords(actorId: string, workspaceId: string) {
    this.requireInternalMember(actorId, workspaceId)
    const rows = this.db
      .prepare(
        `SELECT DISTINCT g.collection, g.record_id
         FROM record_grants g
         JOIN workspace_members m
           ON m.workspace_id = g.workspace_id
          AND m.account_id = g.subject_id
          AND m.member_kind IN ('external', 'guest')
         WHERE g.workspace_id = ? AND g.subject_type = 'account'
         ORDER BY g.created_at DESC`,
      )
      .all(workspaceId) as Array<{ collection: string; record_id: string }>
    return rows
      .filter((row) =>
        this.authorization.authorize(
          { type: 'account', accountId: actorId, workspaceId },
          'resource:read',
          { type: 'record', workspaceId, collection: row.collection, recordId: row.record_id },
        ).allowed,
      )
      .map((row) => ({ collection: row.collection, record_id: row.record_id }))
  }

  /** 预览批量静态授权：统计总目标数、当前用户可管理记录数与将跳过的无权记录数。 */
  previewBatchRecordPermissions(
    actorId: string,
    collection: string,
    recordIds: string[],
  ): BatchPermissionPreviewResult {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const normalizedCol = collection.trim()
    if (!normalizedCol.startsWith('/')) throw new CollabError('集合路径不合法', 400)
    const uniqueIds = [...new Set(recordIds.map((item) => String(item ?? '').trim()).filter(Boolean))]
    if (!uniqueIds.length) {
      return { collection: normalizedCol, totalCount: 0, manageableCount: 0, skippedCount: 0, manageableIds: [] }
    }
    const actor = { type: 'account' as const, accountId: actorId, workspaceId }
    this.authorization.preloadCollection(workspaceId, normalizedCol, actorId)
    try {
      const manageableIds: string[] = []
      for (const rawId of uniqueIds) {
        const target = this.resolveRecordTarget(normalizedCol, rawId)
        const allowed = this.authorization.authorize(actor, 'resource:manage-permissions', {
          type: 'record',
          workspaceId,
          collection: target.collection,
          recordId: target.recordId,
        }).allowed
        if (allowed) manageableIds.push(rawId)
      }
      return {
        collection: normalizedCol,
        totalCount: uniqueIds.length,
        manageableCount: manageableIds.length,
        skippedCount: uniqueIds.length - manageableIds.length,
        manageableIds,
      }
    } finally {
      this.authorization.releaseCollection(workspaceId, normalizedCol, actorId)
    }
  }

  /**
   * 单事务批量静态授权：仅对当前操作者具备 resource:manage-permissions 的记录生效，其余自动跳过。
   * 支持增量叠加协作者（不覆写原协作者）、批量移除协作者、批量切换通用访问（private / members）。
   */
  batchUpdateRecordPermissions(
    actorId: string,
    input: BatchPermissionApplyInput,
    now = Date.now(),
  ): BatchPermissionApplyResult {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const normalizedCol = input.collection.trim()
    if (!normalizedCol.startsWith('/')) throw new CollabError('集合路径不合法', 400)
    if (normalizedCol === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (normalizedCol === '/comments' || normalizedCol === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    if (normalizedCol === '/agents') {
      if (input.mode === 'grant' && input.role) {
        const validated = this.validateAgentShareRole(workspaceId, input.role, 'internal')
        input = { ...input, role: validated }
      }
      if (input.mode === 'access_mode' && input.accessMode === 'members') {
        if (input.memberDefaultRole === 'editor') {
          const validated = this.validateAgentShareRole(workspaceId, 'editor', 'internal')
          input = { ...input, memberDefaultRole: validated === 'editor' ? 'editor' : 'viewer' }
        } else {
          input = { ...input, memberDefaultRole: 'viewer' }
        }
      }
    }
    const uniqueIds = [...new Set((input.recordIds ?? []).map((item) => String(item ?? '').trim()).filter(Boolean))]
    if (!uniqueIds.length) {
      return { collection: normalizedCol, totalCount: 0, updatedCount: 0, skippedCount: 0, updatedIds: [] }
    }
    const actor = { type: 'account' as const, accountId: actorId, workspaceId }
    const subjects: BatchPermissionSubject[] = (input.subjects ?? [])
      .map((s) => ({ subjectType: s.subjectType, subjectId: String(s.subjectId ?? '').trim() }))
      .filter(
        (s): s is BatchPermissionSubject =>
          (s.subjectType === 'account' || s.subjectType === 'member_view' || s.subjectType === 'channel') &&
          Boolean(s.subjectId),
      )

    if (input.mode === 'grant') {
      if (!subjects.length) throw new CollabError('请至少选择一个协作者、成员视图或聊天组', 400)
      if (!input.role || !['viewer', 'commenter', 'editor', 'manager'].includes(input.role)) {
        throw new CollabError('不支持的权限角色', 400)
      }
      for (const s of subjects) {
        if (s.subjectType === 'member_view' && !this.authorization.isLockedMemberView(workspaceId, s.subjectId)) {
          throw new CollabError('只有管理员锁定的成员视图可以作为动态组授权', 400)
        }
        if (s.subjectType === 'channel' && !this.authorization.isGrantableChannel(workspaceId, s.subjectId, actorId)) {
          throw new CollabError('仅支持授权给当前空间内可见的群聊', 400)
        }
      }
    } else if (input.mode === 'revoke') {
      if (!subjects.length) throw new CollabError('请至少选择一个要移除的协作者、成员视图或聊天组', 400)
    } else if (input.mode === 'access_mode') {
      if (input.accessMode !== 'private' && input.accessMode !== 'members') {
        throw new CollabError('不支持的访问模式', 400)
      }
    } else {
      throw new CollabError('不支持的批量授权动作', 400)
    }

    const touchedCollections = new Set<string>([normalizedCol])
    const updatedIds: string[] = []
    const revokedAccountIds = new Set<string>()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const rawId of uniqueIds) {
        const target = this.resolveRecordTarget(normalizedCol, rawId)
        const resource = {
          type: 'record' as const,
          workspaceId,
          collection: target.collection,
          recordId: target.recordId,
        }
        const decision = this.authorization.authorize(actor, 'resource:manage-permissions', resource)
        if (!decision.allowed) continue

        if (input.mode === 'access_mode') {
          try {
            if (target.collection === '/views' && input.accessMode === 'private') {
              this.assertWorkspaceViewRemainsForPrivatize(workspaceId, target.recordId)
            }
            this.authorization.setAccessMode(
              actor,
              resource,
              input.accessMode!,
              input.memberDefaultRole,
              { skipInvalidate: true },
            )
            touchedCollections.add(target.collection)
            updatedIds.push(rawId)
          } catch {
            continue
          }
          continue
        }

        const policyRow = this.db
          .prepare(
            `SELECT owner_account_id FROM resource_policies
             WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
          )
          .get(workspaceId, target.collection, target.recordId) as { owner_account_id?: string } | undefined
        const ownerId = policyRow?.owner_account_id ?? ''
        let recordChanged = false

        for (const subject of subjects) {
          if (subject.subjectType === 'account' && (subject.subjectId === ownerId || subject.subjectId === actorId)) {
            continue
          }
          if (input.mode === 'grant') {
            try {
              this.authorization.grant(
                actorId,
                resource,
                subject.subjectType,
                subject.subjectId,
                input.role!,
                now,
                { skipInvalidate: true },
              )
              recordChanged = true
            } catch {
              /* 跳过违反防自锁或防角色放大的单项 */
            }
          } else {
            const removed = this.db
              .prepare(
                `DELETE FROM record_grants
                 WHERE workspace_id = ? AND collection = ? AND record_id = ?
                   AND subject_type = ? AND subject_id = ?`,
              )
              .run(workspaceId, target.collection, target.recordId, subject.subjectType, subject.subjectId)
            if (Number(removed.changes) > 0) {
              recordChanged = true
              if (subject.subjectType === 'account') revokedAccountIds.add(subject.subjectId)
            }
          }
        }
        if (recordChanged) {
          touchedCollections.add(target.collection)
          updatedIds.push(rawId)
        }
      }
      for (const accountId of revokedAccountIds) {
        this.cleanupExternalMembership(workspaceId, accountId)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }

    for (const col of touchedCollections) {
      this.authorization.invalidate(workspaceId, col)
    }
    if (updatedIds.length > 0) {
      const detail =
        input.mode === 'access_mode'
          ? `批量修改 ${updatedIds.length} 条记录为${input.accessMode === 'members' ? '空间全员可见' : '仅受邀人员可见'}`
          : input.mode === 'grant'
            ? `批量授权 ${updatedIds.length} 条记录（${input.role}）`
            : `批量移除 ${updatedIds.length} 条记录的协作者`
      this.recordActivity({
        workspaceId,
        actorId,
        category: 'access',
        action: 'access.batch',
        collection: normalizedCol,
        detail,
        now,
      })
    }
    return {
      collection: normalizedCol,
      totalCount: uniqueIds.length,
      updatedCount: updatedIds.length,
      skippedCount: uniqueIds.length - updatedIds.length,
      updatedIds,
    }
  }

  private channelName(workspaceId: string, channelId: string): string {
    try {
      const row = this.db
        .prepare(`SELECT name FROM channels WHERE id = ? AND workspace_id = ? LIMIT 1`)
        .get(channelId, workspaceId) as { name?: string } | undefined
      if (row?.name && row.name.trim()) return row.name.trim()
    } catch {
      /* ignore */
    }
    return channelId
  }

  private channelMemberCount(channelId: string): number {
    try {
      const row = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM channel_members WHERE channel_id = ? AND member_type = 'account'`)
        .get(channelId) as { cnt?: number } | undefined
      return Number(row?.cnt ?? 0)
    } catch {
      return 0
    }
  }

  private memberViewName(workspaceId: string, viewId: string): string {
    try {
      const row = this.db
        .prepare(
          `SELECT payload_json FROM saved_views
           WHERE (workspace_id = ? OR workspace_id = '') AND collection = '/workspace-members' AND view_id = ?
           ORDER BY CASE WHEN workspace_id = ? THEN 0 ELSE 1 END
           LIMIT 1`,
        )
        .get(workspaceId, viewId, workspaceId) as { payload_json?: string } | undefined
      if (row?.payload_json) {
        const parsed = JSON.parse(row.payload_json) as { name?: unknown }
        if (typeof parsed.name === 'string' && parsed.name.trim()) return parsed.name.trim()
      }
    } catch {
      /* ignore */
    }
    return viewId
  }

  private accessRows(workspaceId: string, collection: string, recordId: string) {
    const rows = this.db
      .prepare(
        `SELECT a.id, COALESCE(NULLIF(m.display_name, ''), NULLIF(a.name, ''), NULLIF(a.email, ''), '未设置') AS name,
                COALESCE(m.avatar, '') AS avatar,
                COALESCE(a.email, '') AS email, g.role, m.member_kind
         FROM record_grants g
         JOIN accounts a ON g.subject_type = 'account' AND a.id = g.subject_id
         LEFT JOIN workspace_members m ON m.workspace_id = g.workspace_id AND m.account_id = g.subject_id
         WHERE g.workspace_id = ? AND g.collection = ? AND g.record_id = ? AND g.subject_type = 'account'
         ORDER BY g.created_at`,
      )
      .all(workspaceId, collection, recordId) as Array<{
        id: string
        name: string
        avatar: string
        email: string
        role: string
        member_kind: 'member' | 'external' | 'guest'
      }>
    const memberViewRows = this.db
      .prepare(
        `SELECT subject_id AS id, role
         FROM record_grants
         WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'member_view'
         ORDER BY created_at`,
      )
      .all(workspaceId, collection, recordId) as Array<{ id: string; role: string }>
    const memberViews = memberViewRows.map((row) => ({
      id: row.id,
      name: this.memberViewName(workspaceId, row.id),
      role: row.role,
    }))
    const channelRows = this.db
      .prepare(
        `SELECT subject_id AS id, role
         FROM record_grants
         WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'channel'
         ORDER BY created_at`,
      )
      .all(workspaceId, collection, recordId) as Array<{ id: string; role: string }>
    const channels = channelRows.map((row) => ({
      id: row.id,
      name: this.channelName(workspaceId, row.id),
      role: row.role,
      memberCount: this.channelMemberCount(row.id),
    }))
    const policy = this.db
      .prepare(
        `SELECT access_mode, member_default_role, owner_account_id FROM resource_policies
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      )
      .get(workspaceId, collection, recordId) as
      | { access_mode: string; member_default_role: 'viewer' | 'editor'; owner_account_id: string }
      | undefined
    const ownerId = policy?.owner_account_id || ''
    const collaboratorCount = rows.filter((row) => row.id !== ownerId).length + memberViews.length + channels.length
    const hasExternalCollaborator = rows.some(
      (row) => row.id !== ownerId && (row.member_kind === 'external' || row.member_kind === 'guest'),
    )
    const effectiveMode = this.authorization.effectiveAccessMode({
      type: 'record',
      workspaceId,
      collection,
      recordId,
    })
    // Notion 对齐三态内部域（外部协作者/外链改为正交标记，不覆盖内部状态）
    const scope = effectiveMode === 'members'
      ? ('workspace' as const)
      : collaboratorCount > 0
        ? ('shared' as const)
        : ('personal' as const)
    const rawMode = policy?.access_mode
    const accessMode = (rawMode === 'members' || rawMode === 'inherit' ? rawMode : 'private') as 'inherit' | 'private' | 'members'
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

  /**
   * 成员移出空间时，将其从该空间的所有群聊（非 1v1 私聊）成员表中移除并保留历史消息；
   * 若该成员是某群聊创建者，优先将群主转交给群内剩余成员（admin/最早成员）或资产接收人。
   */
  private cleanupMemberChannels(workspaceId: string, accountId: string, transferTo?: string): string[] {
    if (!workspaceId || !accountId) return []
    const tableCount = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM sqlite_master
         WHERE type = 'table' AND name IN ('channels', 'channel_members')`,
      )
      .get() as { cnt?: number } | undefined
    if (Number(tableCount?.cnt ?? 0) < 2) return []

    const hasFollows = Boolean(
      this.db
        .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'channel_thread_follows' LIMIT 1`)
        .get(),
    )

    const affected = this.db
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

    const delMember = this.db.prepare(
      `DELETE FROM channel_members WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
    )
    const delFollow = hasFollows
      ? this.db.prepare(`DELETE FROM channel_thread_follows WHERE channel_id = ? AND account_id = ?`)
      : null
    const nextOwnerStmt = this.db.prepare(
      `SELECT member_id FROM channel_members
       WHERE channel_id = ? AND member_type = 'account' AND member_id != ?
       ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END ASC, added_at ASC, rowid ASC
       LIMIT 1`,
    )
    const updateCreator = this.db.prepare(`UPDATE channels SET created_by = ? WHERE id = ?`)
    const promoteOwner = this.db.prepare(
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

  private cleanupExternalMembership(workspaceId: string, accountId: string) {
    const membership = this.db
      .prepare(
        `SELECT member_kind FROM workspace_members
         WHERE workspace_id = ? AND account_id = ?`,
      )
      .get(workspaceId, accountId) as { member_kind?: string } | undefined
    if (membership?.member_kind !== 'external') return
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
      .prepare(`DELETE FROM workspace_members WHERE workspace_id = ? AND account_id = ? AND member_kind = 'external'`)
      .run(workspaceId, accountId)
    this.invalidateMemberCache(workspaceId, accountId)
    this.presenceByWorkspace.get(workspaceId)?.delete(accountId)
    this.revokeMcpForMember(accountId, workspaceId)
  }

  private writeState(key: string, value: string) {
    this.db
      .prepare(`INSERT INTO collab_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(key, value)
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

  private markBootstrapped() {
    this.writeState('bootstrapped', '1')
  }

  private localSession() {
    const row = this.db
      .prepare(
        `SELECT a.id, a.name, a.token, a.created_at, w.id AS workspace_id, w.name AS workspace_name, w.owner_id, w.created_at AS workspace_created
         FROM workspaces w
         JOIN accounts a ON a.id = w.owner_id
         ORDER BY w.created_at
         LIMIT 1`,
      )
      .get() as
      | {
          id: string
          name: string
          token: string
          created_at: number
          workspace_id: string
          workspace_name: string
          owner_id: string
          workspace_created: number
        }
      | undefined
    if (!row) throw new CollabError('还没有本地工作区', 404)
    return {
      account: { id: row.id, name: row.name, email: '', createdAt: row.created_at },
      token: row.token,
      workspace: {
        id: row.workspace_id,
        name: row.workspace_name,
        ownerId: row.owner_id,
        role: 'owner',
        createdAt: row.workspace_created,
      },
    }
  }

  private ensureBuiltInRoot(now = Date.now()) {
    if (getRuntimePolicy().hostMode !== 'cloud') return false
    const email = superAdminEmail()
    const existing = this.db
      .prepare(`SELECT id FROM accounts WHERE lower(email) = ? LIMIT 1`)
      .get(email) as { id?: string } | undefined
    const reserved = 'acc_super'
    const accountId = existing?.id ?? (
      this.db.prepare(`SELECT 1 AS ok FROM accounts WHERE id = ?`).get(reserved) ? id('acc') : reserved
    )
    const name = email.split('@')[0] || 'BIU'
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO accounts
              (id, name, token, password_hash, created_at, email, active_workspace_id, must_change_password)
             VALUES (?, ?, ?, ?, ?, ?, '', 0)`,
          )
          .run(accountId, name, randomBytes(24).toString('hex'), hashPassword(superAdminPassword()), now, email)
      } else {
        this.db.prepare('UPDATE accounts SET must_change_password = 0 WHERE id = ?').run(accountId)
      }
      this.db.exec('COMMIT')
      return !existing
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private workspaceRole(accountId: string, workspaceId: string): WorkspaceRole {
    const role = this.requireMember(accountId, workspaceId)
    if (role === 'owner' || role === 'admin' || role === 'member' || role === 'viewer') return role
    throw new CollabError('空间角色不合法', 403)
  }

  private requireAccount(accountId: string) {
    const cached = this.accountBasicCache.get(accountId)
    if (cached) return cached
    const row = this.db.prepare('SELECT id, name, created_at FROM accounts WHERE id = ?').get(accountId) as
      | { id: string; name: string; created_at: number }
      | undefined
    if (!row) throw new CollabError('账号不存在', 404)
    const entry = { id: row.id, name: row.name, createdAt: row.created_at }
    setBounded(this.accountBasicCache, accountId, entry, HOT_CACHE_MAX_ENTRIES)
    return entry
  }

  private requireMember(accountId: string, workspaceId: string) {
    const role = this.memberRole(accountId, workspaceId)
    if (!role) throw new CollabError('不是这个工作区的成员', 403)
    return role
  }

  private requireInternalMember(accountId: string, workspaceId: string) {
    const row = this.db
      .prepare('SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
      .get(workspaceId, accountId) as { role: string; member_kind?: string } | undefined
    if (!row) throw new CollabError('不是这个工作区的成员', 403)
    if (row.member_kind === 'external' || row.member_kind === 'guest') {
      throw new CollabError('外部协作者无权访问此空间级接口', 403)
    }
    return row.role
  }

  private requireRole(accountId: string, workspaceId: string, role: string) {
    const actual = this.requireMember(accountId, workspaceId)
    if (actual !== role) throw new CollabError('只有所有者可以这样做', 403)
  }

  private requireManager(accountId: string, workspaceId: string) {
    const actual = this.requireMember(accountId, workspaceId)
    if (actual !== 'owner' && actual !== 'admin') throw new CollabError('只有所有者或管理员可以这样做', 403)
    return actual
  }


  private recordKey(collection: string, recordId: string) {
    const normalized = collection.trim()
    const idPart = recordId.trim()
    if (!normalized.startsWith('/') || normalized.includes('..') || !idPart || idPart.includes('/')) {
      throw new CollabError('记录路径不合法', 400)
    }
    return { collection: normalized, recordId: idPart }
  }

  private normalizeAccessRequestRole(raw: unknown): AccessRequestRole {
    if (raw === 'viewer' || raw === 'commenter' || raw === 'editor' || raw === 'manager') return raw
    throw new CollabError('申请角色只能是 viewer、commenter、editor 或 manager', 400)
  }

  private hydrateAccessRequestRow(row: {
    id: string
    workspace_id: string
    collection: string
    record_id: string
    requester_id: string
    requested_role: string
    note: string
    status: string
    granted_role: string | null
    handled_by: string | null
    handled_at: number | null
    decision_note: string
    created_at: number
    updated_at: number
    requester_name: string | null
    requester_display_name: string | null
    requester_email: string | null
    requester_avatar: string | null
    requester_member_kind: string | null
    handler_name: string | null
    handler_display_name: string | null
  }): AccessRequestRecord {
    const requesterName =
      String(row.requester_display_name ?? '').trim() ||
      String(row.requester_name ?? '').trim() ||
      String(row.requester_email ?? '').trim() ||
      row.requester_id
    const handlerName = row.handled_by
      ? String(row.handler_display_name ?? '').trim() || String(row.handler_name ?? '').trim() || row.handled_by
      : undefined
    const memberKind =
      row.requester_member_kind === 'external' || row.requester_member_kind === 'guest'
        ? row.requester_member_kind
        : 'member'
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      collection: row.collection,
      recordId: row.record_id,
      requesterId: row.requester_id,
      requesterName,
      requesterEmail: String(row.requester_email ?? ''),
      ...(row.requester_avatar?.trim() ? { requesterAvatar: row.requester_avatar.trim() } : {}),
      requesterMemberKind: memberKind,
      requestedRole: row.requested_role as AccessRequestRole,
      note: row.note ?? '',
      status: row.status as AccessRequestStatus,
      ...(row.granted_role ? { grantedRole: row.granted_role as AccessRequestRole } : {}),
      ...(row.handled_by ? { handledBy: row.handled_by } : {}),
      ...(handlerName ? { handledByName: handlerName } : {}),
      ...(row.handled_at != null ? { handledAt: row.handled_at } : {}),
      ...(row.decision_note ? { decisionNote: row.decision_note } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  private getAccessRequestRow(workspaceId: string, requestId: string): AccessRequestRecord | null {
    const row = this.db
      .prepare(
        `SELECT r.*,
                ra.name AS requester_name,
                rm.display_name AS requester_display_name,
                ra.email AS requester_email,
                rm.avatar AS requester_avatar,
                rm.member_kind AS requester_member_kind,
                ha.name AS handler_name,
                hm.display_name AS handler_display_name
         FROM access_requests r
         LEFT JOIN accounts ra ON ra.id = r.requester_id
         LEFT JOIN workspace_members rm ON rm.workspace_id = r.workspace_id AND rm.account_id = r.requester_id
         LEFT JOIN accounts ha ON ha.id = r.handled_by
         LEFT JOIN workspace_members hm ON hm.workspace_id = r.workspace_id AND hm.account_id = r.handled_by
         WHERE r.workspace_id = ? AND r.id = ?`,
      )
      .get(workspaceId, requestId) as Parameters<CollabStore['hydrateAccessRequestRow']>[0] | undefined
    return row ? this.hydrateAccessRequestRow(row) : null
  }

  /** 返回记录的所有可审批人（owner + 显式 manager，且仍为空间成员）。 */
  recordApproverIds(workspaceId: string, collection: string, recordId: string): string[] {
    if (!workspaceId || !collection || !recordId) return []
    const policy = this.db
      .prepare(
        `SELECT owner_account_id FROM resource_policies
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      )
      .get(workspaceId, collection, recordId) as { owner_account_id?: string } | undefined
    const grantRows = this.db
      .prepare(
        `SELECT subject_id FROM record_grants
         WHERE workspace_id = ? AND collection = ? AND record_id = ?
           AND subject_type = 'account' AND effect = 'allow' AND role IN ('owner', 'manager')`,
      )
      .all(workspaceId, collection, recordId) as Array<{ subject_id: string }>
    const candidates = [
      ...(policy?.owner_account_id ? [policy.owner_account_id] : []),
      ...grantRows.map((row) => row.subject_id),
    ]
    const out: string[] = []
    const seen = new Set<string>()
    for (const accId of candidates) {
      const clean = String(accId ?? '').trim()
      if (!clean || seen.has(clean)) continue
      if (!this.isMember(clean, workspaceId)) continue
      seen.add(clean)
      out.push(clean)
    }
    return out
  }

  private assertAccessRequestRoleAllowed(
    workspaceId: string,
    collection: string,
    requesterId: string,
    role: AccessRequestRole,
  ) {
    const memberRow = this.db
      .prepare('SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
      .get(workspaceId, requesterId) as { role?: string; member_kind?: string } | undefined
    if (!memberRow) throw new CollabError('申请人不是这个工作区的成员', 403)
    const wsPolicy = this.workspacePermissionPolicy(workspaceId)
    const memberKind =
      memberRow.member_kind === 'external' || memberRow.member_kind === 'guest' ? memberRow.member_kind : 'member'
    if (memberKind !== 'member' && !isPolicyExternalShareAllowed(wsPolicy, collection)) {
      throw new CollabError('当前空间已禁止对外分享，无法申请权限', 403)
    }
    if ((memberKind === 'guest' || memberRow.role === 'viewer') && role !== 'viewer') {
      throw new CollabError('访客或只读成员最高仅可申请可查看权限', 403)
    }
    if (memberKind !== 'member' && role === 'manager') {
      throw new CollabError('外部协作者不支持授予可管理权限', 403)
    }
    if (collection === '/agents') {
      if (role === 'commenter') throw new CollabError('代理权限不支持可评论角色', 400)
      if ((role === 'editor' || role === 'manager') && !isPolicyAgentEditShareAllowed(wsPolicy)) {
        throw new CollabError('当前空间已关闭代理可编辑分享', 403)
      }
    }
  }

  /** 提交或更新一条权限申请（防存在性探测：跨空间或不存在的记录静默返回 delivered=false）。 */
  createAccessRequest(
    actorId: string,
    collection: string,
    recordId: string,
    requestedRoleRaw: unknown = 'viewer',
    noteRaw = '',
    now = Date.now(),
  ): {
    submitted: true
    delivered: boolean
    updated: boolean
    request: AccessRequestRecord | null
    approverIds: string[]
  } {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const target = this.recordKey(collection, recordId)
    if (!(PERMISSION_MANAGED_COLLECTIONS as readonly string[]).includes(target.collection)) {
      throw new CollabError('该数据类型不支持权限申请', 400)
    }
    if (target.collection === '/plugins' && isRegisteredBuiltinPlugin(target.recordId)) {
      throw new CollabError('内置插件不支持申请权限', 400)
    }
    const requestedRole = this.normalizeAccessRequestRole(requestedRoleRaw)
    this.assertAccessRequestRoleAllowed(workspaceId, target.collection, actorId, requestedRole)
    const note = String(noteRaw ?? '').trim().slice(0, 500)

    const policy = this.db
      .prepare(
        `SELECT owner_account_id FROM resource_policies
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      )
      .get(workspaceId, target.collection, target.recordId) as { owner_account_id?: string } | undefined
    if (!policy) {
      // 防存在性探测：记录不存在或属于其他空间时，不返回 404 也不建申请单
      return { submitted: true, delivered: false, updated: false, request: null, approverIds: [] }
    }

    const currentDecision = this.authorization.authorize(
      { type: 'account', accountId: actorId, workspaceId },
      'resource:read',
      { type: 'record', workspaceId, collection: target.collection, recordId: target.recordId },
    )
    if (currentDecision.allowed && ROLE_RANK[currentDecision.effectiveRole] >= ROLE_RANK[requestedRole]) {
      throw new CollabError('你已经拥有该权限或更高权限', 409)
    }

    const approverIds = this.recordApproverIds(workspaceId, target.collection, target.recordId).filter(
      (accId) => accId !== actorId,
    )
    const existing = this.db
      .prepare(
        `SELECT id FROM access_requests
         WHERE workspace_id = ? AND collection = ? AND record_id = ? AND requester_id = ? AND status = 'pending'`,
      )
      .get(workspaceId, target.collection, target.recordId, actorId) as { id?: string } | undefined

    if (existing?.id) {
      this.db
        .prepare(
          `UPDATE access_requests
           SET requested_role = ?, note = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ? AND status = 'pending'`,
        )
        .run(requestedRole, note, now, existing.id, workspaceId)
      return {
        submitted: true,
        delivered: true,
        updated: true,
        request: this.getAccessRequestRow(workspaceId, existing.id),
        approverIds,
      }
    }

    const reqId = id('areq')
    this.db
      .prepare(
        `INSERT INTO access_requests
          (id, workspace_id, collection, record_id, requester_id, requested_role, note, status, decision_note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '', ?, ?)`,
      )
      .run(reqId, workspaceId, target.collection, target.recordId, actorId, requestedRole, note, now, now)
    return {
      submitted: true,
      delivered: true,
      updated: false,
      request: this.getAccessRequestRow(workspaceId, reqId),
      approverIds,
    }
  }

  listAccessRequests(
    actorId: string,
    opts: {
      scope?: 'inbox' | 'mine'
      status?: AccessRequestStatus | 'all'
      collection?: string
      recordId?: string
      limit?: number
    } = {},
  ): AccessRequestRecord[] {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const scope = opts.scope === 'mine' ? 'mine' : 'inbox'
    const status = opts.status ?? 'pending'
    const collection = String(opts.collection ?? '').trim()
    const recordId = String(opts.recordId ?? '').trim()
    const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), 200)

    const where: string[] = ['r.workspace_id = ?']
    const params: Array<string | number> = [workspaceId]
    if (scope === 'mine') {
      where.push('r.requester_id = ?')
      params.push(actorId)
    }
    if (status !== 'all') {
      where.push('r.status = ?')
      params.push(status)
    }
    if (collection) {
      where.push('r.collection = ?')
      params.push(collection)
    }
    if (recordId) {
      where.push('r.record_id = ?')
      params.push(recordId)
    }

    const rows = this.db
      .prepare(
        `SELECT r.*,
                ra.name AS requester_name,
                rm.display_name AS requester_display_name,
                ra.email AS requester_email,
                rm.avatar AS requester_avatar,
                rm.member_kind AS requester_member_kind,
                ha.name AS handler_name,
                hm.display_name AS handler_display_name
         FROM access_requests r
         LEFT JOIN accounts ra ON ra.id = r.requester_id
         LEFT JOIN workspace_members rm ON rm.workspace_id = r.workspace_id AND rm.account_id = r.requester_id
         LEFT JOIN accounts ha ON ha.id = r.handled_by
         LEFT JOIN workspace_members hm ON hm.workspace_id = r.workspace_id AND hm.account_id = r.handled_by
         WHERE ${where.join(' AND ')}
         ORDER BY r.created_at DESC
         LIMIT ?`,
      )
      .all(...params, scope === 'inbox' ? limit * 4 : limit) as Array<
      Parameters<CollabStore['hydrateAccessRequestRow']>[0]
    >

    const hydrated = rows.map((row) => this.hydrateAccessRequestRow(row))
    if (scope === 'mine') return hydrated.slice(0, limit)
    const actor = { type: 'account' as const, accountId: actorId, workspaceId }
    const out: AccessRequestRecord[] = []
    for (const item of hydrated) {
      const decision = this.authorization.authorize(actor, 'resource:manage-permissions', {
        type: 'record',
        workspaceId,
        collection: item.collection,
        recordId: item.recordId,
      })
      if (decision.allowed) {
        out.push(item)
        if (out.length >= limit) break
      }
    }
    return out
  }

  /** 审批权限申请（支持审批人调整授予角色，使用原子条件更新防并发重复审批）。 */
  decideAccessRequest(
    actorId: string,
    requestId: string,
    decision: 'approve' | 'reject',
    opts: { grantedRole?: AccessRequestRole; decisionNote?: string } = {},
    now = Date.now(),
  ): { request: AccessRequestRecord; approverIds: string[] } {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const cleanId = String(requestId ?? '').trim()
    if (!cleanId) throw new CollabError('申请 ID 不能为空', 400)
    const current = this.getAccessRequestRow(workspaceId, cleanId)
    if (!current) throw new CollabError('权限申请不存在', 404)

    const auth = this.authorization.authorize(
      { type: 'account', accountId: actorId, workspaceId },
      'resource:manage-permissions',
      { type: 'record', workspaceId, collection: current.collection, recordId: current.recordId },
    )
    if (!auth.allowed) throw new CollabError('你没有审批该记录权限申请的资格', 403)
    if (current.status !== 'pending') throw new CollabError('该申请已被处理或已撤回', 409)

    const decisionNote = String(opts.decisionNote ?? '').trim().slice(0, 500)
    const approverIds = this.recordApproverIds(workspaceId, current.collection, current.recordId)

    if (decision === 'approve') {
      const grantedRole =
        opts.grantedRole !== undefined ? this.normalizeAccessRequestRole(opts.grantedRole) : current.requestedRole
      this.assertAccessRequestRoleAllowed(workspaceId, current.collection, current.requesterId, grantedRole)
      const updated = this.db
        .prepare(
          `UPDATE access_requests
           SET status = 'approved', granted_role = ?, handled_by = ?, handled_at = ?, decision_note = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ? AND status = 'pending'`,
        )
        .run(grantedRole, actorId, now, decisionNote, now, cleanId, workspaceId)
      if (Number(updated.changes) === 0) throw new CollabError('该申请已被处理或已撤回', 409)
      this.authorization.grant(
        actorId,
        { type: 'record', workspaceId, collection: current.collection, recordId: current.recordId },
        'account',
        current.requesterId,
        grantedRole,
        now,
      )
      return { request: this.getAccessRequestRow(workspaceId, cleanId)!, approverIds }
    }

    const updated = this.db
      .prepare(
        `UPDATE access_requests
         SET status = 'rejected', handled_by = ?, handled_at = ?, decision_note = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ? AND status = 'pending'`,
      )
      .run(actorId, now, decisionNote, now, cleanId, workspaceId)
    if (Number(updated.changes) === 0) throw new CollabError('该申请已被处理或已撤回', 409)
    return { request: this.getAccessRequestRow(workspaceId, cleanId)!, approverIds }
  }

  cancelAccessRequest(actorId: string, requestId: string, now = Date.now()): AccessRequestRecord {
    const workspaceId = this.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.requireMember(actorId, workspaceId)
    const cleanId = String(requestId ?? '').trim()
    if (!cleanId) throw new CollabError('申请 ID 不能为空', 400)
    const current = this.getAccessRequestRow(workspaceId, cleanId)
    if (!current || current.requesterId !== actorId) throw new CollabError('权限申请不存在', 404)
    const updated = this.db
      .prepare(
        `UPDATE access_requests
         SET status = 'cancelled', updated_at = ?
         WHERE id = ? AND workspace_id = ? AND requester_id = ? AND status = 'pending'`,
      )
      .run(now, cleanId, workspaceId, actorId)
    if (Number(updated.changes) === 0) throw new CollabError('该申请已被处理，无法撤回', 409)
    return this.getAccessRequestRow(workspaceId, cleanId)!
  }

}
