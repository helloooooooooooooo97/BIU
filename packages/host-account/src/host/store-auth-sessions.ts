import { randomBytes } from 'node:crypto'
import type { SqlTx } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import {
  HOT_CACHE_MAX_ENTRIES,
  TOKEN_AUTH_CACHE_MAX_ENTRIES,
  TOKEN_AUTH_CACHE_TTL_MS,
  setBounded,
  type StoreCore,
} from './store-core.ts'
import {
  CollabError,
  DEFAULT_MCP_CREDENTIAL_MS,
  DEFAULT_SESSION_MS,
  hashPassword,
  hashPasswordAsync,
  id,
  verifyPassword,
  verifyPasswordAsync,
  type Account,
  type Workspace,
} from './store-types.ts'

export type AuthSessionDeps = {
  listWorkspaces: (accountId: string) => Workspace[]
  listWorkspacesAsync: (accountId: string) => Promise<Workspace[]>
  createWorkspace: (ownerId: string, name: string, now?: number, ownTransaction?: boolean) => Workspace
  createWorkspaceAsync: (ownerId: string, name: string, now?: number, tx?: SqlTx) => Promise<Workspace>
  listMembers: (
    actorId: string,
    workspaceId: string,
    now?: number,
  ) => Array<{
    id: string
    name: string
    display_name: string
    avatar: string
    email: string
    role: string
    member_kind: 'member' | 'external' | 'guest'
    created_at: number
    last_active_at: number
    status: 'online' | 'active' | 'expired'
  }>
  listMembersAsync: (
    actorId: string,
    workspaceId: string,
    now?: number,
  ) => Promise<
    Array<{
      id: string
      name: string
      display_name: string
      avatar: string
      email: string
      role: string
      member_kind: 'member' | 'external' | 'guest'
      created_at: number
      last_active_at: number
      status: 'online' | 'active' | 'expired'
    }>
  >
}

const LAST_SEEN_TOUCH_MS = 60_000
const LAST_SEEN_FLUSH_MS = 5_000
const LAST_SEEN_FLUSH_BATCH_SIZE = 512

export class AuthSessionStore {
  private readonly pendingAuthLastSeen = new Map<string, number>()
  private readonly pendingGuestLastSeen = new Map<string, number>()
  private lastSeenFlushTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly core: StoreCore,
    private readonly deps: AuthSessionDeps,
  ) {}

  private get db() {
    return this.core.db
  }

  private get sql() {
    return this.core.sql
  }

  private queueLastSeenTouch(kind: 'auth' | 'guest', sessionId: string, now: number) {
    const target = kind === 'auth' ? this.pendingAuthLastSeen : this.pendingGuestLastSeen
    const prev = target.get(sessionId)
    if (prev !== undefined && prev >= now) return
    target.set(sessionId, now)
    if (this.pendingAuthLastSeen.size + this.pendingGuestLastSeen.size >= LAST_SEEN_FLUSH_BATCH_SIZE) {
      if (this.core.hasExplicitSqlDriver) void this.flushLastSeenUpdatesAsync()
      else this.flushLastSeenUpdates()
      return
    }
    if (!this.lastSeenFlushTimer) {
      this.lastSeenFlushTimer = setTimeout(() => {
        this.lastSeenFlushTimer = null
        this.core.runInBackgroundContext('account:last-seen-flush', () => {
          if (this.core.hasExplicitSqlDriver) void this.flushLastSeenUpdatesAsync()
          else this.flushLastSeenUpdates()
        })
      }, LAST_SEEN_FLUSH_MS)
      this.lastSeenFlushTimer.unref?.()
    }
  }

  /** Flush coalesced `last_seen_at` session updates and micro-batched activity logs asynchronously via SqlDriverPort. */
  async flushLastSeenUpdatesAsync(): Promise<number> {
    await this.core.flushActivityLogAsync()
    if (this.lastSeenFlushTimer) {
      clearTimeout(this.lastSeenFlushTimer)
      this.lastSeenFlushTimer = null
    }
    const authCount = this.pendingAuthLastSeen.size
    const guestCount = this.pendingGuestLastSeen.size
    if (authCount === 0 && guestCount === 0) return 0
    const authEntries = authCount > 0 ? [...this.pendingAuthLastSeen.entries()] : []
    const guestEntries = guestCount > 0 ? [...this.pendingGuestLastSeen.entries()] : []
    this.pendingAuthLastSeen.clear()
    this.pendingGuestLastSeen.clear()
    try {
      await this.sql.transaction(async (tx) => {
        for (const [sessionId, ts] of authEntries) {
          await tx.execute(
            'UPDATE auth_sessions SET last_seen_at = ? WHERE id = ? AND COALESCE(last_seen_at, 0) < ?',
            [ts, sessionId, ts],
          )
        }
        for (const [sessionId, ts] of guestEntries) {
          await tx.execute(
            'UPDATE guest_sessions SET last_seen_at = ? WHERE id = ? AND COALESCE(last_seen_at, 0) < ?',
            [ts, sessionId, ts],
          )
        }
      })
      return authEntries.length + guestEntries.length
    } catch {
      return 0
    }
  }

  /** Flush coalesced `last_seen_at` session updates and micro-batched activity logs in SQLite. */
  flushLastSeenUpdates(): number {
    this.core.flushActivityLog()
    if (this.lastSeenFlushTimer) {
      clearTimeout(this.lastSeenFlushTimer)
      this.lastSeenFlushTimer = null
    }
    const authCount = this.pendingAuthLastSeen.size
    const guestCount = this.pendingGuestLastSeen.size
    if (authCount === 0 && guestCount === 0) return 0
    const authEntries = authCount > 0 ? [...this.pendingAuthLastSeen.entries()] : []
    const guestEntries = guestCount > 0 ? [...this.pendingGuestLastSeen.entries()] : []
    this.pendingAuthLastSeen.clear()
    this.pendingGuestLastSeen.clear()
    try {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        if (authEntries.length > 0) {
          const stmt = this.db.prepare(
            'UPDATE auth_sessions SET last_seen_at = ? WHERE id = ? AND COALESCE(last_seen_at, 0) < ?',
          )
          for (const [sessionId, ts] of authEntries) stmt.run(ts, sessionId, ts)
        }
        if (guestEntries.length > 0) {
          const stmt = this.db.prepare(
            'UPDATE guest_sessions SET last_seen_at = ? WHERE id = ? AND COALESCE(last_seen_at, 0) < ?',
          )
          for (const [sessionId, ts] of guestEntries) stmt.run(ts, sessionId, ts)
        }
        this.db.exec('COMMIT')
      } catch (error) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          /* ignore */
        }
        throw error
      }
      return authEntries.length + guestEntries.length
    } catch {
      return 0
    }
  }

  async registerAsync(name: string, now = Date.now(), password = '', email = ''): Promise<Account & { token: string }> {
    await this.core.ensureReadyAsync()
    const secret = password.trim()
    const normalized = email.trim().toLowerCase()
    if (secret && secret.length < 6) throw new CollabError('密码至少 6 位', 400)
    if (secret && !normalized) throw new CollabError('邮箱不能为空', 400)
    if (normalized && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) throw new CollabError('邮箱格式不对', 400)
    if (normalized) {
      const taken = await this.sql.queryOne<{ id: string }>('SELECT id FROM accounts WHERE email = ?', [normalized])
      if (taken) throw new CollabError('这个邮箱已经注册过', 409)
    }
    const trimmed = name.trim() || normalized
    if (!trimmed) throw new CollabError('名字不能为空', 400)
    const passwordHash = secret ? await hashPasswordAsync(secret) : ''
    if (normalized) {
      const taken = await this.sql.queryOne<{ id: string }>('SELECT id FROM accounts WHERE email = ?', [normalized])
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
    await this.sql.execute(
      'INSERT INTO accounts (id, name, token, password_hash, created_at, email, password_recall, avatar) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [account.id, account.name, account.token, passwordHash, account.createdAt, normalized || null, '', ''],
    )
    this.core.invalidateAccountCaches(account.id)
    setBounded(
      this.core.accountBasicCache,
      account.id,
      { id: account.id, name: account.name, email: account.email, avatar: '', createdAt: account.createdAt },
      HOT_CACHE_MAX_ENTRIES,
    )
    return account
  }

  async loginAsync(email: string, password: string, deviceName = '浏览器'): Promise<Account & { token: string }> {
    await this.core.ensureReadyAsync()
    const normalized = email.trim().toLowerCase()
    const row = await this.sql.queryOne<{
      id: string
      name: string
      email: string
      avatar: string | null
      token: string
      password_hash: string
      password_recall: string | null
      created_at: number
      must_change_password: number
    }>(
      'SELECT id, name, email, avatar, token, password_hash, password_recall, created_at, must_change_password FROM accounts WHERE email = ?',
      [normalized],
    )
    if (!row) throw new CollabError('账号不存在', 401)
    if (!row.password_hash || !(await verifyPasswordAsync(password, row.password_hash))) {
      throw new CollabError('密码不正确', 401)
    }
    const session = await this.sql.transaction(async (tx) => {
      const opened = await this.openSessionAsync(row.id, deviceName.slice(0, 120), null, Date.now(), tx)
      if (row.password_recall) {
        await tx.execute('UPDATE accounts SET password_recall = ? WHERE id = ?', ['', row.id])
      }
      return opened
    })
    this.core.noteActiveAccount(row.id)
    setBounded(
      this.core.accountBasicCache,
      row.id,
      {
        id: row.id,
        name: row.name,
        email: row.email,
        avatar: row.avatar ?? '',
        createdAt: Number(row.created_at),
      },
      HOT_CACHE_MAX_ENTRIES,
    )
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      avatar: row.avatar ?? '',
      token: session.token,
      createdAt: Number(row.created_at),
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
      .run(account.id, account.name, account.token, secret ? hashPassword(secret) : '', account.createdAt, normalized || null, '', '')
    this.core.invalidateAccountCaches(account.id)
    return account
  }

  login(email: string, password: string, deviceName = '浏览器'): Account & { token: string } {
    const normalized = email.trim().toLowerCase()
    const row = this.db
      .prepare(
        'SELECT id, name, email, avatar, token, password_hash, password_recall, created_at, must_change_password FROM accounts WHERE email = ?',
      )
      .get(normalized) as
      | {
          id: string
          name: string
          email: string
          avatar: string | null
          token: string
          password_hash: string
          password_recall: string | null
          created_at: number
          must_change_password: number
        }
      | undefined
    if (!row) throw new CollabError('账号不存在', 401)
    if (!row.password_hash || !verifyPassword(password, row.password_hash)) {
      throw new CollabError('密码不正确', 401)
    }
    let session: { id: string; token: string; expiresAt: number }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      session = this.openSession(row.id, deviceName.slice(0, 120))
      if (row.password_recall) {
        this.rememberPassword(row.id, '')
      }
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw error
    }
    this.core.noteActiveAccount(row.id)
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
    this.core.invalidateAccountCaches(accountId)
    return {
      id: row.id,
      name: nextName,
      email: row.email ?? '',
      avatar: nextAvatar,
      createdAt: row.created_at,
      mustChangePassword: Boolean(row.must_change_password),
    }
  }

  rememberPassword(accountId: string, _password = '') {
    this.db.prepare('UPDATE accounts SET password_recall = ? WHERE id = ?').run('', accountId)
  }

  recalledPassword(_accountId: string) {
    return ''
  }

  async assertPasswordAsync(accountId: string, password: string): Promise<void> {
    const row = await this.sql.queryOne<{ password_hash: string }>(
      'SELECT password_hash FROM accounts WHERE id = ?',
      [accountId],
    )
    if (!row?.password_hash || !(await verifyPasswordAsync(password, row.password_hash))) {
      throw new CollabError('当前密码不对', 401)
    }
  }

  assertPassword(accountId: string, password: string) {
    const row = this.db.prepare('SELECT password_hash FROM accounts WHERE id = ?').get(accountId) as
      | { password_hash: string }
      | undefined
    if (!row?.password_hash || !verifyPassword(password, row.password_hash)) {
      throw new CollabError('当前密码不对', 401)
    }
  }

  async changePasswordAsync(
    accountId: string,
    currentPassword: string,
    nextPassword: string,
    keepToken = '',
    now = Date.now(),
  ) {
    const next = nextPassword.trim()
    if (next.length < 6) throw new CollabError('密码至少 6 位', 400)
    const row = await this.sql.queryOne<{ password_hash: string }>(
      'SELECT password_hash FROM accounts WHERE id = ?',
      [accountId],
    )
    if (!row?.password_hash || !(await verifyPasswordAsync(currentPassword, row.password_hash))) {
      throw new CollabError('当前密码不对', 401)
    }
    const nextHash = await hashPasswordAsync(next)
    const keepHash = keepToken ? this.core.digestToken(keepToken) : ''
    await this.sql.transaction(async (tx) => {
      await tx.execute(
        'UPDATE accounts SET password_hash = ?, must_change_password = 0, password_recall = ? WHERE id = ?',
        [nextHash, '', accountId],
      )
      await tx.execute(
        'UPDATE auth_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL AND token_hash != ?',
        [now, accountId, keepHash],
      )
    })
    this.core.invalidateTokensForAccount(accountId, keepToken)
    return { ok: true }
  }

  changePassword(
    accountId: string,
    currentPassword: string,
    nextPassword: string,
    keepToken = '',
    now = Date.now(),
  ) {
    const next = nextPassword.trim()
    if (next.length < 6) throw new CollabError('密码至少 6 位', 400)
    this.assertPassword(accountId, currentPassword)
    const nextHash = hashPassword(next)
    const keepHash = keepToken ? this.core.digestToken(keepToken) : ''
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare('UPDATE accounts SET password_hash = ?, must_change_password = 0, password_recall = ? WHERE id = ?')
        .run(nextHash, '', accountId)
      this.db
        .prepare('UPDATE auth_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL AND token_hash != ?')
        .run(now, accountId, keepHash)
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw error
    }
    this.core.invalidateTokensForAccount(accountId, keepToken)
    return { ok: true }
  }

  /** 登录后停在自己的工作区。还没有的话建一个空的。 */
  enter(accountId: string) {
    const rows = this.deps.listWorkspaces(accountId)
    const current = this.core.accountActiveWorkspace(accountId)
    const next =
      current && rows.some((row) => row.id === current)
        ? current
        : (rows[0]?.id ?? this.deps.createWorkspace(accountId, '我的工作区').id)
    this.core.rememberActive(accountId, next)
    return next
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
      .run(sessionId, accountId, this.core.digestToken(token), deviceName, expiration, now, now)
    return { id: sessionId, token, expiresAt: expiration }
  }

  /** 本机登录集中部署后，用对方发的令牌在本地也能认出这个账号。 */
  bindKnownSession(accountId: string, token: string, deviceName = '本机', now = Date.now()) {
    const hash = this.core.digestToken(token)
    const existing = this.db.prepare('SELECT id FROM auth_sessions WHERE token_hash = ?').get(hash) as
      | { id: string }
      | undefined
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
    const hash = this.core.digestToken(token)
    const owner = this.db
      .prepare('SELECT account_id FROM auth_sessions WHERE token_hash = ? AND revoked_at IS NULL')
      .get(hash) as { account_id?: string } | undefined
    this.db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(now, hash)
    this.core.tokenAuthCache.delete(token)
    if (owner?.account_id && this.core.lastActiveAccount?.accountId === owner.account_id) {
      this.core.lastActiveAccount = null
    }
  }

  listSessions(accountId: string) {
    this.flushLastSeenUpdates()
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
    const row = this.db.prepare('SELECT account_id FROM auth_sessions WHERE id = ?').get(sessionId) as
      | { account_id: string }
      | undefined
    if (!row || row.account_id !== actorId) throw new CollabError('代理不存在', 404)
    this.db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, sessionId)
    this.core.invalidateTokenForSession(sessionId)
    return { id: sessionId }
  }

  issueMcpCredential(
    accountId: string,
    workspaceId: string,
    options: { allowedTools?: string[]; expiresAt?: number } = {},
    now = Date.now(),
  ) {
    if (!this.core.isMember(accountId, workspaceId)) throw new CollabError('不在这个空间', 403)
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
      .run(credentialId, this.core.digestToken(token), accountId, workspaceId, JSON.stringify(allowedTools), expiresAt, now)
    return { id: credentialId, token, workspaceId, allowedTools, expiresAt }
  }

  listMcpCredentials(accountId: string, workspaceId: string) {
    if (!this.core.isMember(accountId, workspaceId)) throw new CollabError('不在这个空间', 403)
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
      .get(this.core.digestToken(token)) as
      | {
          id: string
          account_id: string
          workspace_id: string
          allowed_tools: string
          expires_at: number | null
          revoked_at: number | null
          role: string | null
        }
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

  auditMcp(
    tenant: { credentialId: string; accountId: string; workspaceId: string },
    toolName: string,
    success: boolean,
    now = Date.now(),
  ) {
    this.db
      .prepare(
        `INSERT INTO mcp_audit_log
         (credential_id, account_id, workspace_id, tool_name, success, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(tenant.credentialId, tenant.accountId, tenant.workspaceId, toolName, success ? 1 : 0, now)
    this.core.recordActivity({
      workspaceId: tenant.workspaceId,
      actorId: tenant.accountId,
      via: 'mcp',
      category: 'automation',
      action: 'mcp.call',
      detail: `调用 MCP 工具 ${toolName}${success ? '' : '（失败）'}`,
      now,
    })
  }

  memberActivity(actorId: string, memberId: string, options: { days?: number; limit?: number; now?: number } = {}) {
    const workspaceId = this.core.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    const actorRole = this.core.requireInternalMember(actorId, workspaceId)
    const now = options.now ?? Date.now()
    const days = Math.max(7, Math.min(365, Math.floor(options.days ?? 182)))
    const limit = Math.max(10, Math.min(200, Math.floor(options.limit ?? 80)))
    const members = this.deps.listMembers(actorId, workspaceId, now)
    const target = members.find((item) => item.id === memberId)
    if (!target) throw new CollabError('成员不存在', 404)

    const dayMs = 24 * 60 * 60 * 1000
    const startDate = new Date(now - (days - 1) * dayMs)
    startDate.setHours(0, 0, 0, 0)
    const since = startDate.getTime()

    this.core.flushActivityLog()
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
        return this.core.authorization.authorize(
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
    this.core.requireManager(accountId, workspaceId)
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
    const authzMode = getRuntimePolicy().authzMode
    const cached = this.core.tokenAuthCache.get(token)
    if (cached) {
      const fresh = now >= cached.cachedAt && now - cached.cachedAt < TOKEN_AUTH_CACHE_TTL_MS
      const unexpired = !cached.expiresAt || cached.expiresAt > now
      if (fresh && unexpired && cached.authzMode === authzMode) {
        this.core.tokenAuthCacheHits += 1
        if (cached.sessionId && (!cached.lastSeenAt || now - cached.lastSeenAt >= LAST_SEEN_TOUCH_MS)) {
          this.queueLastSeenTouch(cached.kind, cached.sessionId, now)
          cached.lastSeenAt = now
        }
        return { ...cached.account }
      }
      this.core.tokenAuthCache.delete(token)
    }
    this.core.tokenAuthCacheMisses += 1
    const session = this.db
      .prepare(
        `SELECT a.id, a.name, a.email, a.avatar, a.created_at, a.must_change_password,
                s.id AS session_id, s.expires_at, s.revoked_at, s.last_seen_at
         FROM auth_sessions s
         JOIN accounts a ON a.id = s.account_id
         WHERE s.token_hash = ?`,
      )
      .get(this.core.digestToken(token)) as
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
      let lastSeenAt = Math.max(Number(session.last_seen_at ?? 0), this.pendingAuthLastSeen.get(session.session_id) ?? 0)
      if (!lastSeenAt || now - lastSeenAt >= LAST_SEEN_TOUCH_MS) {
        this.queueLastSeenTouch('auth', session.session_id, now)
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
        this.core.tokenAuthCache,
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
    let lastSeenAt = row.guest_session_id
      ? Math.max(Number(row.last_seen_at ?? 0), this.pendingGuestLastSeen.get(row.guest_session_id) ?? 0)
      : Number(row.last_seen_at ?? 0)
    if (row.guest_session_id) {
      if (row.revoked_at || Number(row.expires_at) <= now) return null
      if (!lastSeenAt || now - lastSeenAt >= LAST_SEEN_TOUCH_MS) {
        this.queueLastSeenTouch('guest', row.guest_session_id, now)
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
      this.core.tokenAuthCache,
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

  /** 解析会话令牌对应的会话标识（用于签发与会话生命周期绑定的短效票据）。 */
  sessionIdByToken(token: string, now = Date.now()): string | null {
    const raw = String(token ?? '').trim()
    if (!raw) return null
    const auth = this.db
      .prepare('SELECT id, expires_at, revoked_at FROM auth_sessions WHERE token_hash = ?')
      .get(this.core.digestToken(raw)) as
      | { id: string; expires_at: number | null; revoked_at: number | null }
      | undefined
    if (auth) {
      if (auth.revoked_at || (auth.expires_at && auth.expires_at <= now)) return null
      return auth.id
    }
    const row = this.db
      .prepare(
        `SELECT a.id, gs.id AS guest_session_id, gs.expires_at, gs.revoked_at
         FROM accounts a
         LEFT JOIN guest_sessions gs ON gs.account_id = a.id
         WHERE a.token = ?`,
      )
      .get(raw) as
      | { id: string; guest_session_id?: string | null; expires_at?: number | null; revoked_at?: number | null }
      | undefined
    if (!row) return null
    if (row.guest_session_id) {
      if (row.revoked_at || (row.expires_at && Number(row.expires_at) <= now)) return null
      return `guest:${row.guest_session_id}`
    }
    if (getRuntimePolicy().authzMode === 'rbac') return null
    return `legacy:${this.core.digestToken(raw).slice(0, 24)}`
  }

  /** 校验指定账号的会话标识当前是否仍有效（未吊销、未过期）。 */
  isSessionActive(accountId: string, sessionId: string, now = Date.now()): boolean {
    const acc = String(accountId ?? '').trim()
    const sid = String(sessionId ?? '').trim()
    if (!acc || !sid) return false
    if (sid.startsWith('guest:')) {
      const guestId = sid.slice('guest:'.length)
      const row = this.db
        .prepare('SELECT expires_at, revoked_at FROM guest_sessions WHERE id = ? AND account_id = ?')
        .get(guestId, acc) as { expires_at: number | null; revoked_at: number | null } | undefined
      return Boolean(row && !row.revoked_at && (!row.expires_at || Number(row.expires_at) > now))
    }
    if (sid.startsWith('legacy:')) {
      if (getRuntimePolicy().authzMode === 'rbac') return false
      const expectedDigest = sid.slice('legacy:'.length)
      const row = this.db
        .prepare('SELECT token FROM accounts WHERE id = ?')
        .get(acc) as { token?: string | null } | undefined
      if (!row?.token) return false
      return this.core.digestToken(row.token).slice(0, 24) === expectedDigest
    }
    const row = this.db
      .prepare('SELECT expires_at, revoked_at FROM auth_sessions WHERE id = ? AND account_id = ?')
      .get(sid, acc) as { expires_at: number | null; revoked_at: number | null } | undefined
    return Boolean(row && !row.revoked_at && (!row.expires_at || Number(row.expires_at) > now))
  }

  /** 本机模式下解析当前登录账号与空间（给本机 host MCP token 使用）。 */
  activeLocalActor(requestedWorkspaceId = '', now = Date.now()): { accountId: string; workspaceId: string } | null {
    this.flushLastSeenUpdates()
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
    if (this.core.lastActiveAccount) {
      const exists = this.db
        .prepare('SELECT id FROM accounts WHERE id = ?')
        .get(this.core.lastActiveAccount.accountId) as { id?: string } | undefined
      if (!exists?.id) {
        this.core.lastActiveAccount = null
      } else if (!sessionRow || this.core.lastActiveAccount.at >= sessionRow.seen_at) {
        accountId = exists.id
      }
    }
    if (!accountId && sessionRow?.account_id) accountId = sessionRow.account_id
    if (!accountId) {
      const preferredWs = this.core.activeWorkspaceId() || this.core.homeWorkspaceId()
      const preferredOwnerId = preferredWs ? this.core.getWorkspaceOwnerId(preferredWs)?.trim() || '' : ''
      const fallbackRow = (
        preferredOwnerId
          ? { owner_id: preferredOwnerId }
          : this.db.prepare('SELECT owner_id FROM workspaces ORDER BY created_at LIMIT 1').get()
      ) as { owner_id?: string } | undefined
      accountId = String(fallbackRow?.owner_id ?? '').trim()
    }
    if (!accountId) return null
    const workspaceId =
      requested && this.core.isMember(accountId, requested)
        ? requested
        : this.core.accountActiveWorkspace(accountId) ?? ''
    return { accountId, workspaceId }
  }

  // ---------------------------------------------------------------------------
  // Native Async SqlDriverPort Auth, Session, MCP & Activity Methods
  // ---------------------------------------------------------------------------

  async saveAccountProfileAsync(accountId: string, patch: { name?: string; avatar?: string }): Promise<Account> {
    const row = await this.sql.queryOne<{
      id: string
      name: string
      email: string | null
      avatar: string | null
      created_at: number
      must_change_password: number
    }>('SELECT id, name, email, avatar, created_at, must_change_password FROM accounts WHERE id = ?', [accountId])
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
    await this.sql.execute('UPDATE accounts SET name = ?, avatar = ? WHERE id = ?', [nextName, nextAvatar, accountId])
    this.core.invalidateAccountCaches(accountId)
    return {
      id: row.id,
      name: nextName,
      email: row.email ?? '',
      avatar: nextAvatar,
      createdAt: Number(row.created_at),
      mustChangePassword: Boolean(row.must_change_password),
    }
  }

  async enterAsync(accountId: string): Promise<string> {
    const [rows, current] = await Promise.all([
      this.deps.listWorkspacesAsync(accountId),
      this.core.accountActiveWorkspaceAsync(accountId),
    ])
    const next =
      current && rows.some((row) => row.id === current)
        ? current
        : (rows[0]?.id ?? (await this.deps.createWorkspaceAsync(accountId, '我的工作区')).id)
    await this.core.rememberActiveAsync(accountId, next)
    return next
  }

  async openSessionAsync(
    accountId: string,
    deviceName = '',
    expiresAt: number | null = null,
    now = Date.now(),
    tx?: SqlTx,
  ) {
    const token = randomBytes(24).toString('hex')
    const sessionId = id('ses')
    const expiration = expiresAt ?? now + DEFAULT_SESSION_MS
    await (tx ?? this.sql).execute(
      `INSERT INTO auth_sessions (id, account_id, token_hash, device_name, expires_at, revoked_at, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      [sessionId, accountId, this.core.digestToken(token), deviceName, expiration, now, now],
    )
    return { id: sessionId, token, expiresAt: expiration }
  }

  async bindKnownSessionAsync(accountId: string, token: string, deviceName = '本机', now = Date.now()): Promise<void> {
    const hash = this.core.digestToken(token)
    const existing = await this.sql.queryOne<{ id: string }>('SELECT id FROM auth_sessions WHERE token_hash = ?', [hash])
    if (existing) return
    await this.sql.execute(
      `INSERT INTO auth_sessions (id, account_id, token_hash, device_name, expires_at, revoked_at, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      [id('ses'), accountId, hash, deviceName, now + DEFAULT_SESSION_MS, now, now],
    )
  }

  async revokeSessionAsync(token: string, now = Date.now()): Promise<void> {
    if (!token) return
    const hash = this.core.digestToken(token)
    const owner = await this.sql.queryOne<{ account_id?: string }>(
      'SELECT account_id FROM auth_sessions WHERE token_hash = ? AND revoked_at IS NULL',
      [hash],
    )
    await this.sql.execute('UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL', [
      now,
      hash,
    ])
    this.core.tokenAuthCache.delete(token)
    if (owner?.account_id && this.core.lastActiveAccount?.accountId === owner.account_id) {
      this.core.lastActiveAccount = null
    }
  }

  async listSessionsAsync(accountId: string) {
    await this.flushLastSeenUpdatesAsync()
    return this.sql.query<{
      id: string
      device_name: string
      expires_at: number | null
      revoked_at: number | null
      created_at: number
      last_seen_at: number
    }>(
      `SELECT id, device_name, expires_at, revoked_at, created_at, last_seen_at
       FROM auth_sessions WHERE account_id = ? ORDER BY created_at DESC`,
      [accountId],
    )
  }

  async revokeSessionByIdAsync(actorId: string, sessionId: string, now = Date.now()) {
    const row = await this.sql.queryOne<{ account_id: string }>('SELECT account_id FROM auth_sessions WHERE id = ?', [
      sessionId,
    ])
    if (!row || row.account_id !== actorId) throw new CollabError('代理不存在', 404)
    await this.sql.execute('UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', [
      now,
      sessionId,
    ])
    this.core.invalidateTokenForSession(sessionId)
    return { id: sessionId }
  }

  async issueMcpCredentialAsync(
    accountId: string,
    workspaceId: string,
    options: { allowedTools?: string[]; expiresAt?: number } = {},
    now = Date.now(),
  ) {
    if (!(await this.core.isMemberAsync(accountId, workspaceId))) throw new CollabError('不在这个空间', 403)
    const token = randomBytes(24).toString('hex')
    const credentialId = id('mcp')
    const allowedTools = [...new Set(options.allowedTools?.map(String).filter(Boolean) ?? [])]
    const expiresAt = options.expiresAt ?? now + DEFAULT_MCP_CREDENTIAL_MS
    if (expiresAt <= now) throw new CollabError('凭证有效期必须晚于当前时间', 400)
    await this.sql.execute(
      `INSERT INTO mcp_credentials (id, token_hash, account_id, workspace_id, allowed_tools, expires_at, revoked_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
      [credentialId, this.core.digestToken(token), accountId, workspaceId, JSON.stringify(allowedTools), expiresAt, now],
    )
    return { id: credentialId, token, workspaceId, allowedTools, expiresAt }
  }

  async listMcpCredentialsAsync(accountId: string, workspaceId: string) {
    if (!(await this.core.isMemberAsync(accountId, workspaceId))) throw new CollabError('不在这个空间', 403)
    const rows = await this.sql.query<Record<string, unknown>>(
      `SELECT id, workspace_id, allowed_tools, expires_at, revoked_at, created_at
       FROM mcp_credentials WHERE account_id = ? AND workspace_id = ? ORDER BY created_at DESC`,
      [accountId, workspaceId],
    )
    return rows.map((value) => ({ ...value, allowed_tools: JSON.parse(String(value.allowed_tools || '[]')) }))
  }

  async revokeMcpCredentialAsync(accountId: string, credentialId: string, now = Date.now()) {
    const result = await this.sql.execute(
      'UPDATE mcp_credentials SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL',
      [now, credentialId, accountId],
    )
    if (!result.changes) throw new CollabError('MCP 凭证不存在', 404)
    return { id: credentialId }
  }

  async resolveMcpCredentialAsync(token: string, now = Date.now()) {
    if (!token) return null
    const row = await this.sql.queryOne<{
      id: string
      account_id: string
      workspace_id: string
      allowed_tools: string
      expires_at: number | null
      revoked_at: number | null
      role: string | null
    }>(
      `SELECT c.id, c.account_id, c.workspace_id, c.allowed_tools, c.expires_at, c.revoked_at, m.role
       FROM mcp_credentials c
       LEFT JOIN workspace_members m ON m.workspace_id = c.workspace_id AND m.account_id = c.account_id
       WHERE c.token_hash = ?`,
      [this.core.digestToken(token)],
    )
    if (!row || row.revoked_at || (row.expires_at && Number(row.expires_at) <= now) || !row.role) return null
    return {
      credentialId: row.id,
      accountId: row.account_id,
      workspaceId: row.workspace_id,
      role: row.role,
      allowedTools: JSON.parse(row.allowed_tools || '[]') as string[],
    }
  }

  async auditMcpAsync(
    tenant: { credentialId: string; accountId: string; workspaceId: string },
    toolName: string,
    success: boolean,
    now = Date.now(),
  ): Promise<void> {
    await this.sql.execute(
      `INSERT INTO mcp_audit_log
       (credential_id, account_id, workspace_id, tool_name, success, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [tenant.credentialId, tenant.accountId, tenant.workspaceId, toolName, success ? 1 : 0, now],
    )
    this.core.recordActivity({
      workspaceId: tenant.workspaceId,
      actorId: tenant.accountId,
      via: 'mcp',
      category: 'automation',
      action: 'mcp.call',
      detail: `调用 MCP 工具 ${toolName}${success ? '' : '（失败）'}`,
      now,
    })
  }

  async memberActivityAsync(
    actorId: string,
    memberId: string,
    options: { days?: number; limit?: number; now?: number } = {},
  ) {
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    const actorRole = await this.core.requireInternalMemberAsync(actorId, workspaceId)
    const now = options.now ?? Date.now()
    const days = Math.max(7, Math.min(365, Math.floor(options.days ?? 182)))
    const limit = Math.max(10, Math.min(200, Math.floor(options.limit ?? 80)))
    const members = await this.deps.listMembersAsync(actorId, workspaceId, now)
    const target = members.find((item) => item.id === memberId)
    if (!target) throw new CollabError('成员不存在', 404)

    const dayMs = 24 * 60 * 60 * 1000
    const startDate = new Date(now - (days - 1) * dayMs)
    startDate.setHours(0, 0, 0, 0)
    const since = startDate.getTime()

    await this.core.flushActivityLogAsync()
    const rawRows = await this.sql.query<{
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
    }>(
      `SELECT id, via, category, action, collection, record_id, record_title, detail, count, created_at, updated_at
       FROM workspace_activity_log
       WHERE workspace_id = ? AND actor_id = ? AND updated_at >= ?
       ORDER BY updated_at DESC`,
      [workspaceId, memberId, since],
    )
    const isAdminOrSelf = actorId === memberId || actorRole === 'owner' || actorRole === 'admin'
    const rows: typeof rawRows = []
    for (const row of rawRows) {
      if (row.collection && row.record_id) {
        const decision = await this.core.authorization.authorizeAsync(
          { type: 'account', accountId: actorId, workspaceId },
          'resource:read',
          { type: 'record', workspaceId, collection: row.collection, recordId: row.record_id },
        )
        if (decision.allowed) rows.push(row)
        continue
      }
      if (row.category === 'access' && !isAdminOrSelf) continue
      rows.push(row)
    }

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
      if (Number(row.updated_at) >= since30) last30Days += weight
      if (row.category in byCategory) byCategory[row.category] += weight
      if (row.via in byVia) byVia[row.via] += weight
      const key = formatDay(Number(row.updated_at))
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
        continue
      } else {
        break
      }
    }

    const recordGrants = isAdminOrSelf
      ? await this.sql.query<{ collection: string; record_id: string; role: string }>(
          `SELECT collection, record_id, role
           FROM record_grants
           WHERE workspace_id = ? AND subject_type = 'account' AND subject_id = ?
           ORDER BY created_at DESC LIMIT 50`,
          [workspaceId, memberId],
        )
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
        id: Number(row.id),
        via: row.via,
        category: row.category,
        action: row.action,
        collection: row.collection,
        recordId: row.record_id,
        recordTitle: row.record_title,
        detail: row.detail,
        count: Number(row.count),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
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

  async listMcpAuditAsync(accountId: string, workspaceId: string, limit = 100) {
    await this.core.requireManagerAsync(accountId, workspaceId)
    return this.sql.query(
      `SELECT id, credential_id, account_id, workspace_id, tool_name, success, created_at
       FROM mcp_audit_log WHERE workspace_id = ? ORDER BY id DESC LIMIT ?`,
      [workspaceId, Math.max(1, Math.min(500, limit))],
    )
  }

  async tenantForRecordAsync(collection: string, recordId: string) {
    const row = await this.sql.queryOne<{ workspace_id: string; owner_account_id: string }>(
      `SELECT workspace_id, owner_account_id FROM resource_policies
       WHERE collection = ? AND record_id = ? LIMIT 1`,
      [collection, recordId],
    )
    return row ? { workspaceId: row.workspace_id, accountId: row.owner_account_id } : null
  }

  async revokeMcpForMemberAsync(accountId: string, workspaceId: string, now = Date.now(), tx?: SqlTx): Promise<void> {
    await (tx ?? this.sql).execute(
      'UPDATE mcp_credentials SET revoked_at = ? WHERE account_id = ? AND workspace_id = ? AND revoked_at IS NULL',
      [now, accountId, workspaceId],
    )
  }

  async accountByTokenAsync(token: string, now = Date.now()): Promise<Account | null> {
    await this.core.ensureReadyAsync()
    const authzMode = getRuntimePolicy().authzMode
    const cached = this.core.tokenAuthCache.get(token)
    if (cached) {
      const fresh = now >= cached.cachedAt && now - cached.cachedAt < TOKEN_AUTH_CACHE_TTL_MS
      const unexpired = !cached.expiresAt || cached.expiresAt > now
      if (fresh && unexpired && cached.authzMode === authzMode) {
        this.core.tokenAuthCacheHits += 1
        if (cached.sessionId && (!cached.lastSeenAt || now - cached.lastSeenAt >= LAST_SEEN_TOUCH_MS)) {
          this.queueLastSeenTouch(cached.kind, cached.sessionId, now)
          cached.lastSeenAt = now
        }
        return { ...cached.account }
      }
      this.core.tokenAuthCache.delete(token)
    }
    this.core.tokenAuthCacheMisses += 1
    const session = await this.sql.queryOne<{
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
    }>(
      `SELECT a.id, a.name, a.email, a.avatar, a.created_at, a.must_change_password,
              s.id AS session_id, s.expires_at, s.revoked_at, s.last_seen_at
       FROM auth_sessions s
       JOIN accounts a ON a.id = s.account_id
       WHERE s.token_hash = ?`,
      [this.core.digestToken(token)],
    )
    if (session) {
      if (session.revoked_at || (session.expires_at && Number(session.expires_at) <= now)) return null
      let lastSeenAt = Math.max(Number(session.last_seen_at ?? 0), this.pendingAuthLastSeen.get(session.session_id) ?? 0)
      if (!lastSeenAt || now - lastSeenAt >= LAST_SEEN_TOUCH_MS) {
        this.queueLastSeenTouch('auth', session.session_id, now)
        lastSeenAt = now
      }
      const account: Account = {
        id: session.id,
        name: session.name,
        email: session.email ?? '',
        avatar: session.avatar ?? '',
        createdAt: Number(session.created_at),
        mustChangePassword: Boolean(session.must_change_password),
      }
      setBounded(
        this.core.accountBasicCache,
        account.id,
        {
          id: account.id,
          name: account.name,
          email: account.email,
          avatar: account.avatar ?? '',
          createdAt: account.createdAt,
        },
        HOT_CACHE_MAX_ENTRIES,
      )
      setBounded(
        this.core.tokenAuthCache,
        token,
        {
          account,
          kind: 'auth',
          sessionId: session.session_id,
          expiresAt: session.expires_at != null ? Number(session.expires_at) : null,
          lastSeenAt,
          cachedAt: now,
          authzMode,
        },
        TOKEN_AUTH_CACHE_MAX_ENTRIES,
      )
      return { ...account }
    }
    const row = await this.sql.queryOne<{
      id: string
      name: string
      email: string | null
      avatar: string | null
      created_at: number
      guest_session_id?: string | null
      expires_at?: number | null
      revoked_at?: number | null
      last_seen_at?: number | null
    }>(
      `SELECT a.id, a.name, a.email, a.avatar, a.created_at,
              gs.id AS guest_session_id, gs.expires_at, gs.revoked_at, gs.last_seen_at
       FROM accounts a
       LEFT JOIN guest_sessions gs ON gs.account_id = a.id
       WHERE a.token = ?`,
      [token],
    )
    if (!row) return null
    if (authzMode === 'rbac' && !row.guest_session_id) return null
    let lastSeenAt = row.guest_session_id
      ? Math.max(Number(row.last_seen_at ?? 0), this.pendingGuestLastSeen.get(row.guest_session_id) ?? 0)
      : Number(row.last_seen_at ?? 0)
    if (row.guest_session_id) {
      if (row.revoked_at || Number(row.expires_at) <= now) return null
      if (!lastSeenAt || now - lastSeenAt >= LAST_SEEN_TOUCH_MS) {
        this.queueLastSeenTouch('guest', row.guest_session_id, now)
        lastSeenAt = now
      }
    }
    const account: Account = {
      id: row.id,
      name: row.name,
      email: row.email ?? '',
      avatar: row.avatar ?? '',
      createdAt: Number(row.created_at),
    }
    setBounded(
      this.core.accountBasicCache,
      account.id,
      {
        id: account.id,
        name: account.name,
        email: account.email,
        avatar: account.avatar ?? '',
        createdAt: account.createdAt,
      },
      HOT_CACHE_MAX_ENTRIES,
    )
    setBounded(
      this.core.tokenAuthCache,
      token,
      {
        account,
        kind: 'guest',
        sessionId: row.guest_session_id ?? undefined,
        expiresAt: row.guest_session_id ? Number(row.expires_at ?? 0) : null,
        lastSeenAt,
        cachedAt: now,
        authzMode,
      },
      TOKEN_AUTH_CACHE_MAX_ENTRIES,
    )
    return { ...account }
  }

  async sessionIdByTokenAsync(token: string, now = Date.now()): Promise<string | null> {
    const raw = String(token ?? '').trim()
    if (!raw) return null
    const auth = await this.sql.queryOne<{ id: string; expires_at: number | null; revoked_at: number | null }>(
      'SELECT id, expires_at, revoked_at FROM auth_sessions WHERE token_hash = ?',
      [this.core.digestToken(raw)],
    )
    if (auth) {
      if (auth.revoked_at || (auth.expires_at && Number(auth.expires_at) <= now)) return null
      return auth.id
    }
    const row = await this.sql.queryOne<{
      id: string
      guest_session_id?: string | null
      expires_at?: number | null
      revoked_at?: number | null
    }>(
      `SELECT a.id, gs.id AS guest_session_id, gs.expires_at, gs.revoked_at
       FROM accounts a
       LEFT JOIN guest_sessions gs ON gs.account_id = a.id
       WHERE a.token = ?`,
      [raw],
    )
    if (!row) return null
    if (row.guest_session_id) {
      if (row.revoked_at || (row.expires_at && Number(row.expires_at) <= now)) return null
      return `guest:${row.guest_session_id}`
    }
    if (getRuntimePolicy().authzMode === 'rbac') return null
    return `legacy:${this.core.digestToken(raw).slice(0, 24)}`
  }

  async isSessionActiveAsync(accountId: string, sessionId: string, now = Date.now()): Promise<boolean> {
    const acc = String(accountId ?? '').trim()
    const sid = String(sessionId ?? '').trim()
    if (!acc || !sid) return false
    if (sid.startsWith('guest:')) {
      const guestId = sid.slice('guest:'.length)
      const row = await this.sql.queryOne<{ expires_at: number | null; revoked_at: number | null }>(
        'SELECT expires_at, revoked_at FROM guest_sessions WHERE id = ? AND account_id = ?',
        [guestId, acc],
      )
      return Boolean(row && !row.revoked_at && (!row.expires_at || Number(row.expires_at) > now))
    }
    if (sid.startsWith('legacy:')) {
      if (getRuntimePolicy().authzMode === 'rbac') return false
      const expectedDigest = sid.slice('legacy:'.length)
      const row = await this.sql.queryOne<{ token?: string | null }>('SELECT token FROM accounts WHERE id = ?', [acc])
      if (!row?.token) return false
      return this.core.digestToken(row.token).slice(0, 24) === expectedDigest
    }
    const row = await this.sql.queryOne<{ expires_at: number | null; revoked_at: number | null }>(
      'SELECT expires_at, revoked_at FROM auth_sessions WHERE id = ? AND account_id = ?',
      [sid, acc],
    )
    return Boolean(row && !row.revoked_at && (!row.expires_at || Number(row.expires_at) > now))
  }

  async activeLocalActorAsync(
    requestedWorkspaceId = '',
    now = Date.now(),
  ): Promise<{ accountId: string; workspaceId: string } | null> {
    await this.flushLastSeenUpdatesAsync()
    const requested = String(requestedWorkspaceId ?? '').trim()
    const sessionRow = await this.sql.queryOne<{ account_id: string; seen_at: number }>(
      `SELECT s.account_id, COALESCE(s.last_seen_at, s.created_at, 0) AS seen_at
       FROM auth_sessions s
       JOIN accounts a ON a.id = s.account_id
       WHERE s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?)
       ORDER BY COALESCE(s.last_seen_at, s.created_at, 0) DESC, s.created_at DESC
       LIMIT 1`,
      [now],
    )

    let accountId = ''
    if (this.core.lastActiveAccount) {
      const exists = await this.sql.queryOne<{ id?: string }>('SELECT id FROM accounts WHERE id = ?', [
        this.core.lastActiveAccount.accountId,
      ])
      if (!exists?.id) {
        this.core.lastActiveAccount = null
      } else if (!sessionRow || this.core.lastActiveAccount.at >= Number(sessionRow.seen_at)) {
        accountId = exists.id
      }
    }
    if (!accountId && sessionRow?.account_id) accountId = sessionRow.account_id
    if (!accountId) {
      const preferredWs = (await this.core.activeWorkspaceIdAsync()) || (await this.core.homeWorkspaceIdAsync())
      const preferredOwnerId = preferredWs ? (await this.core.getWorkspaceOwnerIdAsync(preferredWs))?.trim() || '' : ''
      const fallbackRow = preferredOwnerId
        ? { owner_id: preferredOwnerId }
        : await this.sql.queryOne<{ owner_id?: string }>('SELECT owner_id FROM workspaces ORDER BY created_at LIMIT 1')
      accountId = String(fallbackRow?.owner_id ?? '').trim()
    }
    if (!accountId) return null
    const workspaceId =
      requested && (await this.core.isMemberAsync(accountId, requested))
        ? requested
        : ((await this.core.accountActiveWorkspaceAsync(accountId)) ?? '')
    return { accountId, workspaceId }
  }
}
