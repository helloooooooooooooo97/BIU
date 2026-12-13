import { createHash, randomBytes } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { DatabaseSync } from 'node:sqlite'
import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import {
  WorkspaceShardLruCache,
  deleteWorkspaceShardForBase,
  openWorkspaceBiuForBase,
  workspaceShardExistsForBase,
} from '@biu/host-storage/shards'
import { SqliteAsyncDriver } from '@biu/host-storage/sql-driver'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { superAdminEmail, superAdminPassword } from '@biu/host-runtime/env'
import { wrapPreparedStmtCache } from '@biu/host-storage/sqlite'
import { ResourceActivationStore } from '@biu/host-storage/activation'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { AuthorizationService, type ResourceRole, type WorkspaceRole } from './authorization.ts'
import {
  agentShareRoleCeiling,
  defaultWorkspacePermissionPolicy,
  isPolicyAgentEditShareAllowed,
  isPolicyExternalShareAllowed,
  normalizeWorkspacePermissionPolicy,
  type WorkspacePermissionPolicy,
} from './workspace-permissions.ts'
import {
  CollabError,
  PRESENCE_STALE_MS,
  hashPassword,
  hashPasswordAsync,
  id,
  type Account,
  type PresenceRow,
} from './store-types.ts'

export type PresenceEntry = {
  accountId: string
  collection: string
  recordId: string
  seenAt: number
}

export type CachedTokenAuth = {
  account: Account
  kind: 'auth' | 'guest'
  sessionId?: string
  expiresAt: number | null
  lastSeenAt: number
  cachedAt: number
  authzMode: string
}

export type CachedAccountBasic = {
  id: string
  name: string
  email: string
  avatar: string
  createdAt: number
}

export type CachedMemberDisplay = {
  isMember: boolean
  displayName: string
  memberAvatar: string
  accountName: string
  accountEmail: string
  accountAvatar: string
}

export type CacheStatsSnapshot = {
  size: number
  maxSize: number
  hits: number
  misses: number
}

type PolicyWorkspacesState =
  | null
  | { kind: 'empty' }
  | { kind: 'single'; workspaceId: string }
  | { kind: 'multi' }

/** `resource_policies` 中集合级策略图所需的精简行。 */
export type CollectionPolicySummary = {
  record_id: string
  access_mode: string
  owner_account_id: string
  parent_collection: string
  parent_record_id: string
}

/** 批量后台任务（如 boot:plugins）期间的集合策略读缓存：同一 (workspace, collection) 只扫一次。 */
type PolicyReadScope = {
  policies: Map<string, CollectionPolicySummary[]>
  /** 作用域结束后置 true：在作用域内创建的长生命周期异步资源（定时器/监听器）仍会继承该 store，必须视为无作用域。 */
  closed: boolean
}

export const HOT_CACHE_MAX_ENTRIES = 4096
export const COLLECTION_POLICY_CACHE_MAX_ENTRIES = 512
export const RECORD_POLICY_CACHE_MAX_ENTRIES = HOT_CACHE_MAX_ENTRIES * 2 + COLLECTION_POLICY_CACHE_MAX_ENTRIES
export const TOKEN_AUTH_CACHE_MAX_ENTRIES = 2048
/**
 * 令牌鉴权热缓存 TTL。显式登出 / 吊销 / 改密 / 资料修改 / 远端 biu:authz:invalidate 都会立即驱逐条目，
 * 且每次命中都会校验 `expiresAt > now`，因此 TTL 仅用于兜底跨节点直写 SQLite 的极端情况。
 * 5s 时单用户桌面端约 25% 请求落到 auth_sessions JOIN accounts；60s 与 last_seen_at 合并窗口一致。
 */
export const TOKEN_AUTH_CACHE_TTL_MS = 60_000
export const MAX_PRESENCE_WORKSPACES = 1024
export const MAX_PRESENCE_PER_WORKSPACE = 1024
const ACTIVITY_FLUSH_MS = 50
const ACTIVITY_FLUSH_BATCH_SIZE = 256
const ACTIVITY_COALESCE_WINDOW_MS = 5 * 60 * 1000

type PendingActivityItem = {
  workspaceId: string
  actorId: string
  via: 'user' | 'agent' | 'mcp'
  category: 'data' | 'access' | 'member' | 'session' | 'automation'
  action: string
  collection: string
  recordId: string
  recordTitle: string
  detail: string
  count: number
  createdAt: number
  updatedAt: number
}

export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
  if (map.has(key)) map.delete(key)
  else if (map.size >= max) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

export class StoreCore {
  readonly db: DatabaseSync
  readonly sql: SqlDriverPort
  readonly hasExplicitSqlDriver: boolean
  readonly isPostgres: boolean
  readonly dbFilePath: string
  readonly authorization: AuthorizationService
  readonly activations: ResourceActivationStore
  private readyPromise: Promise<void> = Promise.resolve()
  private workspaceShardDbs = new WorkspaceShardLruCache<DatabaseSync>((db) => {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  })
  lastActiveAccount: { accountId: string; at: number } | null = null
  readonly permissionPolicyCache = new Map<string, WorkspacePermissionPolicy>()
  readonly presenceByWorkspace = new Map<string, Map<string, PresenceEntry>>()
  readonly memberRoleCache = new Map<string, WorkspaceRole | null>()
  readonly memberDisplayCache = new Map<string, CachedMemberDisplay | null>()
  readonly accountBasicCache = new Map<string, CachedAccountBasic | null>()
  readonly stateValueCache = new Map<string, string | null>()
  readonly accountActiveWorkspaceCache = new Map<string, string | null>()
  readonly tokenAuthCache = new Map<string, CachedTokenAuth>()
  readonly workspaceOwnerCache = new Map<string, string | null>()
  readonly recordTakenCache = new Map<string, boolean>()
  readonly collectionHasOtherPolicyCache = new Map<string, boolean>()
  readonly knownRecordPolicyCache = new Map<string, true>()
  private policyWorkspacesState: PolicyWorkspacesState = null
  memberRoleCacheHits = 0
  memberRoleCacheMisses = 0
  memberDisplayCacheHits = 0
  memberDisplayCacheMisses = 0
  accountBasicCacheHits = 0
  accountBasicCacheMisses = 0
  stateValueCacheHits = 0
  stateValueCacheMisses = 0
  accountActiveWorkspaceCacheHits = 0
  accountActiveWorkspaceCacheMisses = 0
  tokenAuthCacheHits = 0
  tokenAuthCacheMisses = 0
  workspaceOwnerCacheHits = 0
  workspaceOwnerCacheMisses = 0
  recordPolicyCacheHits = 0
  recordPolicyCacheMisses = 0
  readonly membershipMineCache = new Map<string, Set<string>>()
  membershipAnyCache: Set<string> | null = null
  private pendingActivityLog: PendingActivityItem[] = []
  private pendingActivityUpdateIndex = new Map<string, PendingActivityItem>()
  private activityFlushTimer: ReturnType<typeof setTimeout> | null = null
  private backgroundContextRunner: (<T>(label: string, fn: () => T) => T) | null = null
  private readonly policyReadScopeStorage = new AsyncLocalStorage<PolicyReadScope>()
  private readonly activePolicyReadScopes = new Set<PolicyReadScope>()

  /**
   * 在异步上下文内开启集合策略读缓存：期间 `collectionOwnership` 等对同一 (workspace, collection)
   * 的 `resource_policies` 全集合扫描只执行一次，`attachAs` 对已存在记录也不再发起写语句。
   * 任何本进程内的策略 / 授权变更都会同步失效所有活动作用域中受影响的缓存条目。
   */
  runWithPolicyReadScope<T>(fn: () => T): T {
    if (this.activePolicyReadScope()) return fn()
    const scope: PolicyReadScope = { policies: new Map(), closed: false }
    const release = () => {
      scope.closed = true
      this.activePolicyReadScopes.delete(scope)
      scope.policies.clear()
    }
    this.activePolicyReadScopes.add(scope)
    let result: T
    try {
      result = this.policyReadScopeStorage.run(scope, fn)
    } catch (error) {
      release()
      throw error
    }
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
      ;(result as unknown as PromiseLike<unknown>).then(release, release)
    } else {
      release()
    }
    return result
  }

  /** 当前异步上下文中仍在生效的策略读作用域（已关闭的作用域视为不存在，绝不读写其缓存）。 */
  private activePolicyReadScope(): PolicyReadScope | undefined {
    const scope = this.policyReadScopeStorage.getStore()
    return scope && !scope.closed ? scope : undefined
  }

  hasPolicyReadScope(): boolean {
    return Boolean(this.activePolicyReadScope())
  }

  /** 读取集合策略行；处于 `runWithPolicyReadScope` 内时同一 (workspace, collection) 只查询一次。 */
  collectionPolicySummaries(workspaceId: string, collection: string): CollectionPolicySummary[] {
    const scope = this.activePolicyReadScope()
    const key = `${workspaceId}\0${collection}`
    const hit = scope?.policies.get(key)
    if (hit) return hit
    const rows = this.db
      .prepare(
        `SELECT record_id, access_mode, owner_account_id, parent_collection, parent_record_id
         FROM resource_policies
         WHERE workspace_id = ? AND collection = ?`,
      )
      .all(workspaceId, collection) as CollectionPolicySummary[]
    if (scope && !scope.closed) scope.policies.set(key, rows)
    return rows
  }

  /** 异步读取集合策略行；处于 `runWithPolicyReadScope` 内时同一 (workspace, collection) 只查询一次。 */
  async collectionPolicySummariesAsync(workspaceId: string, collection: string): Promise<CollectionPolicySummary[]> {
    const scope = this.activePolicyReadScope()
    const key = `${workspaceId}\0${collection}`
    const hit = scope?.policies.get(key)
    if (hit) return hit
    const rows = await this.sql.query<CollectionPolicySummary>(
      `SELECT record_id, access_mode, owner_account_id, parent_collection, parent_record_id
       FROM resource_policies
       WHERE workspace_id = ? AND collection = ?`,
      [workspaceId, collection],
    )
    if (scope && !scope.closed) scope.policies.set(key, rows)
    return rows
  }

  /** 仅在已存在作用域缓存时返回该集合的策略行（否则 undefined，不触发查询）。 */
  peekScopedCollectionPolicies(workspaceId: string, collection: string): CollectionPolicySummary[] | undefined {
    return this.activePolicyReadScope()?.policies.get(`${workspaceId}\0${collection}`)
  }

  invalidatePolicyReadScopes(workspaceId?: string, collection?: string) {
    if (this.activePolicyReadScopes.size === 0) return
    const ws = String(workspaceId ?? '').trim()
    const col = String(collection ?? '').trim()
    for (const scope of this.activePolicyReadScopes) {
      if (!ws) {
        scope.policies.clear()
      } else if (col) {
        scope.policies.delete(`${ws}\0${col}`)
      } else {
        const prefix = `${ws}\0`
        for (const key of [...scope.policies.keys()]) {
          if (key.startsWith(prefix)) scope.policies.delete(key)
        }
      }
    }
  }

  setBackgroundContextRunner(runner: (<T>(label: string, fn: () => T) => T) | null): void {
    this.backgroundContextRunner = runner
  }

  runInBackgroundContext<T>(label: string, fn: () => T): T {
    if (this.backgroundContextRunner) return this.backgroundContextRunner(label, fn)
    return fn()
  }

  getPresenceCacheStats(): { size: number; maxSize: number } {
    let entries = 0
    for (const map of this.presenceByWorkspace.values()) entries += map.size
    return {
      size: entries,
      maxSize: MAX_PRESENCE_WORKSPACES * MAX_PRESENCE_PER_WORKSPACE,
    }
  }

  getPermissionPolicyCacheStats(): { size: number; maxSize: number } {
    return {
      size: this.permissionPolicyCache.size,
      maxSize: HOT_CACHE_MAX_ENTRIES,
    }
  }

  constructor(rawDb: DatabaseSync, sqlDriver?: SqlDriverPort) {
    // 复用高频 SQLite prepared statement，避免 200+ 处鉴权/成员查询每次重复编译 SQL。
    this.db = wrapPreparedStmtCache(rawDb, 512)
    this.hasExplicitSqlDriver = Boolean(sqlDriver)
    this.sql = sqlDriver ?? new SqliteAsyncDriver({ db: this.db, ownsDb: false })
    this.isPostgres = this.sql.dialect === 'postgres'
    let detectedPath = ''
    if (!this.isPostgres) {
      try {
        const dbs = this.db.prepare('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>
        detectedPath = String(dbs.find((row) => row.name === 'main')?.file ?? '').trim()
      } catch {
        detectedPath = ''
      }
    }
    this.dbFilePath = detectedPath
    this.activations = new ResourceActivationStore(this.db)
    this.authorization = new AuthorizationService(
      this.db,
      (accountId) => {
        const requested = currentRequestWorkspaceId()
        if (requested && this.isMember(accountId, requested)) return requested
        return this.accountActiveWorkspace(accountId)
      },
      this.sql,
      async (accountId) => {
        const requested = currentRequestWorkspaceId()
        if (requested && (await this.isMemberAsync(accountId, requested))) return requested
        return this.accountActiveWorkspaceAsync(accountId)
      },
    )
    this.authorization.setWorkspaceDbResolver((wsId) => this.workspaceDataDb(wsId))
    this.authorization.setWorkspaceSqlResolver((wsId) => this.workspaceSql(wsId))
    this.authorization.onLocalWrite((workspaceId, collection) => {
      this.invalidatePolicyReadScopes(workspaceId, collection)
    })
    this.authorization.onInvalidate((scope) => {
      this.invalidatePolicyReadScopes(scope?.workspaceId, scope?.collection)
      if (!scope?.workspaceId) {
        this.permissionPolicyCache.clear()
        this.workspaceOwnerCache.clear()
        this.invalidateRecordPolicyCaches()
        this.invalidateMembershipCache()
      } else if (!scope.collection) {
        this.invalidateWorkspaceAuthCaches(scope.workspaceId)
      } else {
        if (scope.collection === '/agents' || scope.collection === '/workspace-permissions') {
          this.permissionPolicyCache.delete(scope.workspaceId)
        }
        this.invalidateRecordPolicyCachesForCollection(scope.workspaceId, scope.collection, scope.recordId)
        this.invalidateMembershipCache(scope.workspaceId)
      }
    })
    if (this.isPostgres) {
      // PG_SCHEMA_DDL already provisions all control-plane tables & columns (avatar, activity log, permission policies).
      this.readyPromise = this.ensureBuiltInRootAsync()
        .then(() => undefined)
        .catch(() => undefined)
    } else {
      this.ensureBuiltInRoot()
      this.ensureActivityTable()
      this.ensureWorkspaceAvatarColumn()
      this.ensureWorkspacePermissionPolicyTable()
    }
    this.authorization.setWorkspaceAgentShareCap((wsId) => agentShareRoleCeiling(this.workspacePermissionPolicy(wsId)))
    this.authorization.setWorkspaceAgentShareCapAsync(async (wsId) =>
      agentShareRoleCeiling(await this.workspacePermissionPolicyAsync(wsId)),
    )
  }

  ensureReadyAsync(): Promise<void> {
    return this.readyPromise
  }

  /** 返回该工作区的异步 SqlDriverPort（PG 为独立 ws_<id> schema，SQLite 为对应分片或主库）。 */
  workspaceSql(workspaceId: string): SqlDriverPort {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) return this.sql
    return this.sql.forWorkspace(ws)
  }

  /** 异步删除该空间的底层工作区分片（PG DROP SCHEMA CASCADE / SQLite 删除分片目录）。 */
  async dropWorkspaceSql(workspaceId: string): Promise<void> {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) return
    this.workspaceShardDbs.delete(ws)
    await this.sql.dropWorkspace(ws)
  }

  /** 若该空间存在独立分片 SQLite，则返回对应分片连接（读 channels/saved_views）；否则回退主库。 */
  workspaceDataDb(workspaceId: string): DatabaseSync {
    const ws = String(workspaceId ?? '').trim()
    if (!ws || !this.dbFilePath || !workspaceShardExistsForBase(this.dbFilePath, ws)) {
      return this.db
    }
    return this.workspaceShardDbs.getOrCreate(ws, () =>
      openWorkspaceBiuForBase(this.dbFilePath, ws, { foreignKeys: false }),
    )
  }

  /** 物理关闭并删除该空间的 SQLite 分片目录。 */
  deleteWorkspaceDataShard(workspaceId: string): boolean {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) return false
    this.workspaceShardDbs.delete(ws)
    if (!this.dbFilePath) return false
    return deleteWorkspaceShardForBase(this.dbFilePath, ws)
  }

  closeWorkspaceShards(): void {
    this.flushActivityLog()
    this.workspaceShardDbs.clear()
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

  private ensureBuiltInRoot(now = Date.now()) {
    if (getRuntimePolicy().hostMode !== 'cloud') return false
    const email = superAdminEmail()
    const existing = this.db
      .prepare(`SELECT id FROM accounts WHERE lower(email) = ? LIMIT 1`)
      .get(email) as { id?: string } | undefined
    const reserved = 'acc_super'
    const accountId =
      existing?.id ??
      (this.db.prepare(`SELECT 1 AS ok FROM accounts WHERE id = ?`).get(reserved) ? id('acc') : reserved)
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

  private async ensureBuiltInRootAsync(now = Date.now()): Promise<boolean> {
    if (getRuntimePolicy().hostMode !== 'cloud') return false
    const email = superAdminEmail()
    const existing = await this.sql.queryOne<{ id?: string }>(
      `SELECT id FROM accounts WHERE lower(email) = ? LIMIT 1`,
      [email],
    )
    const reserved = 'acc_super'
    const accountId =
      existing?.id ??
      ((await this.sql.queryOne<{ ok?: number }>(`SELECT 1 AS ok FROM accounts WHERE id = ?`, [reserved]))
        ? id('acc')
        : reserved)
    const name = email.split('@')[0] || 'BIU'
    const passwordHash = existing ? '' : await hashPasswordAsync(superAdminPassword())
    return this.sql.transaction(async (tx) => {
      if (!existing) {
        await tx.execute(
          `INSERT INTO accounts
            (id, name, token, password_hash, created_at, email, active_workspace_id, must_change_password)
           VALUES (?, ?, ?, ?, ?, ?, '', 0)
           ON CONFLICT(id) DO NOTHING`,
          [accountId, name, randomBytes(24).toString('hex'), passwordHash, now, email],
        )
      } else {
        await tx.execute('UPDATE accounts SET must_change_password = 0 WHERE id = ?', [accountId])
      }
      return !existing
    })
  }

  async workspacePermissionPolicyAsync(workspaceId: string): Promise<WorkspacePermissionPolicy> {
    const wsId = String(workspaceId ?? '').trim()
    if (!wsId) return defaultWorkspacePermissionPolicy()
    const cached = this.permissionPolicyCache.get(wsId)
    if (cached) return cached
    const row = await this.sql.queryOne<{ policy_json?: string }>(
      'SELECT policy_json FROM workspace_permission_policies WHERE workspace_id = ?',
      [wsId],
    )
    let parsed: unknown = null
    if (row?.policy_json) {
      try {
        parsed = JSON.parse(row.policy_json)
      } catch {
        parsed = null
      }
    }
    const policy = normalizeWorkspacePermissionPolicy(parsed)
    setBounded(this.permissionPolicyCache, wsId, policy, HOT_CACHE_MAX_ENTRIES)
    return policy
  }

  async isExternalShareAllowedAsync(workspaceId: string, collection: string): Promise<boolean> {
    if (!workspaceId) return true
    return isPolicyExternalShareAllowed(await this.workspacePermissionPolicyAsync(workspaceId), collection)
  }

  async assertExternalShareAllowedAsync(workspaceId: string, collection: string): Promise<void> {
    if (!(await this.isExternalShareAllowedAsync(workspaceId, collection))) {
      throw new CollabError('当前空间已关闭该数据类型的外部分享，请联系管理员在设置 → 工作区 → 权限中开启', 403)
    }
  }

  async validateAgentShareRoleAsync(
    workspaceId: string,
    role: ResourceRole,
    collaboratorKind: 'internal' | 'external' | 'guest',
  ): Promise<ResourceRole> {
    if (collaboratorKind === 'guest') return 'viewer'
    if (role === 'manager' || role === 'owner') {
      throw new CollabError('代理不支持授予「可管理」权限，仅创建者本人可直接对话与操作；他人可通过「可查看（可 Fork）」或「可编辑」协作', 403)
    }
    const policy = await this.workspacePermissionPolicyAsync(workspaceId)
    if (role === 'editor') {
      if (!isPolicyAgentEditShareAllowed(policy)) {
        throw new CollabError('当前空间已关闭代理的「可编辑」分享权限', 403)
      }
      return 'editor'
    }
    return 'viewer'
  }

  async getWorkspacePermissionsAsync(actorId: string, workspaceId: string) {
    await this.requireMemberAsync(actorId, workspaceId)
    const role = await this.memberRoleAsync(actorId, workspaceId)
    return {
      workspaceId,
      policy: await this.workspacePermissionPolicyAsync(workspaceId),
      canEdit: role === 'owner' || role === 'admin',
    }
  }

  async updateWorkspacePermissionsAsync(actorId: string, workspaceId: string, patch: unknown, now = Date.now()) {
    await this.requireMemberAsync(actorId, workspaceId)
    const role = await this.memberRoleAsync(actorId, workspaceId)
    if (role !== 'owner' && role !== 'admin') {
      throw new CollabError('只有空间所有者或管理员可以修改空间权限设置', 403)
    }
    const prev = await this.workspacePermissionPolicyAsync(workspaceId)
    const next = normalizeWorkspacePermissionPolicy(patch, prev)
    await this.sql.execute(
      `INSERT INTO workspace_permission_policies (workspace_id, policy_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
      [workspaceId, JSON.stringify(next), now],
    )
    this.authorization.invalidate(workspaceId, '/agents')
    setBounded(this.permissionPolicyCache, workspaceId, next, HOT_CACHE_MAX_ENTRIES)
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

  async isSuperAdminAsync(accountId?: string | null): Promise<boolean> {
    const accId = accountId || currentAccountId()
    if (!accId) return false
    const basic = await this.getAccountBasicAsync(accId)
    return String(basic?.email ?? '').trim().toLowerCase() === superAdminEmail()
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
    setBounded(this.permissionPolicyCache, wsId, policy, HOT_CACHE_MAX_ENTRIES)
    return policy
  }

  isExternalShareAllowed(workspaceId: string, collection: string): boolean {
    if (!workspaceId) return true
    return isPolicyExternalShareAllowed(this.workspacePermissionPolicy(workspaceId), collection)
  }

  assertExternalShareAllowed(workspaceId: string, collection: string) {
    if (!this.isExternalShareAllowed(workspaceId, collection)) {
      throw new CollabError('当前空间已关闭该数据类型的外部分享，请联系管理员在设置 → 工作区 → 权限中开启', 403)
    }
  }

  validateAgentShareRole(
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
    this.authorization.invalidate(workspaceId, '/agents')
    setBounded(this.permissionPolicyCache, workspaceId, next, HOT_CACHE_MAX_ENTRIES)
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

  isSuperAdmin(accountId?: string | null) {
    const accId = accountId || currentAccountId()
    if (!accId) return false
    const basic = this.getAccountBasic(accId)
    return String(basic?.email ?? '').trim().toLowerCase() === superAdminEmail()
  }

  noteActiveAccount(accountId: string, now = Date.now()) {
    const accId = String(accountId ?? '').trim()
    if (!accId) return
    this.lastActiveAccount = { accountId: accId, at: now }
  }

  digestToken(token: string) {
    return createHash('sha256').update(token).digest('hex')
  }

  stateValue(key: string) {
    if (this.stateValueCache.has(key)) {
      this.stateValueCacheHits += 1
      return this.stateValueCache.get(key) ?? null
    }
    this.stateValueCacheMisses += 1
    const row = this.db.prepare('SELECT value FROM collab_state WHERE key = ?').get(key) as { value?: string } | undefined
    const value = row?.value || null
    setBounded(this.stateValueCache, key, value, HOT_CACHE_MAX_ENTRIES)
    return value
  }

  writeState(key: string, value: string) {
    this.db
      .prepare(`INSERT INTO collab_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(key, value)
    setBounded(this.stateValueCache, key, value || null, HOT_CACHE_MAX_ENTRIES)
  }

  deleteState(key: string) {
    this.db.prepare('DELETE FROM collab_state WHERE key = ?').run(key)
    this.stateValueCache.delete(key)
  }

  async stateValueAsync(key: string): Promise<string | null> {
    if (this.stateValueCache.has(key)) {
      this.stateValueCacheHits += 1
      return this.stateValueCache.get(key) ?? null
    }
    this.stateValueCacheMisses += 1
    const row = await this.sql.queryOne<{ value?: string }>('SELECT value FROM collab_state WHERE key = ?', [key])
    const value = row?.value || null
    setBounded(this.stateValueCache, key, value, HOT_CACHE_MAX_ENTRIES)
    return value
  }

  async writeStateAsync(key: string, value: string, tx?: SqlTx): Promise<void> {
    const conn = tx ?? this.sql
    await conn.execute(
      `INSERT INTO collab_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, value],
    )
    setBounded(this.stateValueCache, key, value || null, HOT_CACHE_MAX_ENTRIES)
  }

  async deleteStateAsync(key: string, tx?: SqlTx): Promise<void> {
    const conn = tx ?? this.sql
    await conn.execute('DELETE FROM collab_state WHERE key = ?', [key])
    this.stateValueCache.delete(key)
  }

  homeWorkspaceIdAsync(): Promise<string | null> {
    return this.stateValueAsync('home')
  }

  async activeWorkspaceIdAsync(): Promise<string | null> {
    const requested = currentRequestWorkspaceId()
    const caller = currentAccountId()
    if (requested) {
      if (caller && !(await this.isMemberAsync(caller, requested))) return null
      return requested
    }
    if (!getRuntimePolicy().allowImplicitActiveWorkspace) return caller ? this.accountActiveWorkspaceAsync(caller) : null
    if (caller) return this.accountActiveWorkspaceAsync(caller)
    return this.stateValueAsync('active')
  }

  async setActiveAsync(actorId: string, workspaceId: string): Promise<string> {
    await this.requireMemberAsync(actorId, workspaceId)
    await this.rememberActiveAsync(actorId, workspaceId)
    return workspaceId
  }

  async accountActiveWorkspaceAsync(accountId: string): Promise<string | null> {
    const cleanId = String(accountId ?? '').trim()
    if (!cleanId) return null
    if (this.accountActiveWorkspaceCache.has(cleanId)) {
      this.accountActiveWorkspaceCacheHits += 1
      return this.accountActiveWorkspaceCache.get(cleanId) ?? null
    }
    this.accountActiveWorkspaceCacheMisses += 1
    const row = await this.sql.queryOne<{ active_workspace_id?: string }>(
      'SELECT active_workspace_id FROM accounts WHERE id = ?',
      [cleanId],
    )
    const value = row?.active_workspace_id || null
    setBounded(this.accountActiveWorkspaceCache, cleanId, value, HOT_CACHE_MAX_ENTRIES)
    return value
  }

  async getWorkspaceOwnerIdAsync(workspaceId: string): Promise<string | null> {
    const wsId = String(workspaceId ?? '').trim()
    if (!wsId) return null
    if (this.workspaceOwnerCache.has(wsId)) {
      this.workspaceOwnerCacheHits += 1
      return this.workspaceOwnerCache.get(wsId) ?? null
    }
    this.workspaceOwnerCacheMisses += 1
    const row = await this.sql.queryOne<{ owner_id?: string | null }>(
      'SELECT owner_id FROM workspaces WHERE id = ?',
      [wsId],
    )
    const ownerId = row ? String(row.owner_id ?? '') : null
    setBounded(this.workspaceOwnerCache, wsId, ownerId, HOT_CACHE_MAX_ENTRIES)
    return ownerId
  }

  async isRecordTakenByOtherWorkspaceAsync(workspaceId: string, collection: string, recordId: string): Promise<boolean> {
    if (!workspaceId || !collection || !recordId) return false
    let loadedWorkspacesState = false
    if (this.policyWorkspacesState === null) {
      loadedWorkspacesState = true
      const rows = await this.sql.query<{ workspace_id: string }>(
        'SELECT DISTINCT workspace_id FROM resource_policies LIMIT 2',
      )
      if (rows.length === 0) {
        this.policyWorkspacesState = { kind: 'empty' }
      } else if (rows.length === 1) {
        this.policyWorkspacesState = { kind: 'single', workspaceId: rows[0]!.workspace_id }
      } else {
        this.policyWorkspacesState = { kind: 'multi' }
      }
    }
    if (
      this.policyWorkspacesState.kind === 'empty' ||
      (this.policyWorkspacesState.kind === 'single' && this.policyWorkspacesState.workspaceId === workspaceId)
    ) {
      if (loadedWorkspacesState) this.recordPolicyCacheMisses += 1
      else this.recordPolicyCacheHits += 1
      return false
    }

    const colKey = `${workspaceId}\0${collection}`
    const colHasOther = this.collectionHasOtherPolicyCache.get(colKey)
    if (colHasOther === false) {
      this.recordPolicyCacheHits += 1
      return false
    }

    const recKey = `${workspaceId}\0${collection}\0${recordId}`
    if (this.recordTakenCache.has(recKey)) {
      this.recordPolicyCacheHits += 1
      return this.recordTakenCache.get(recKey)!
    }

    this.recordPolicyCacheMisses += 1
    if (colHasOther === undefined) {
      const otherInCol = await this.sql.queryOne(
        'SELECT 1 AS ok FROM resource_policies WHERE collection = ? AND workspace_id != ? LIMIT 1',
        [collection, workspaceId],
      )
      if (!otherInCol) {
        setBounded(this.collectionHasOtherPolicyCache, colKey, false, COLLECTION_POLICY_CACHE_MAX_ENTRIES)
        return false
      }
      setBounded(this.collectionHasOtherPolicyCache, colKey, true, COLLECTION_POLICY_CACHE_MAX_ENTRIES)
    }

    const elsewhere = await this.sql.queryOne(
      `SELECT 1 AS ok FROM resource_policies
       WHERE collection = ? AND record_id = ? AND workspace_id != ? LIMIT 1`,
      [collection, recordId, workspaceId],
    )
    const taken = Boolean(elsewhere)
    setBounded(this.recordTakenCache, recKey, taken, HOT_CACHE_MAX_ENTRIES)
    return taken
  }

  async rememberActiveAsync(accountId: string, workspaceId: string, tx?: SqlTx): Promise<void> {
    const conn = tx ?? this.sql
    await conn.execute('UPDATE accounts SET active_workspace_id = ? WHERE id = ?', [workspaceId, accountId])
    setBounded(this.accountActiveWorkspaceCache, accountId, workspaceId || null, HOT_CACHE_MAX_ENTRIES)
    const caller = currentAccountId()
    if (!caller || caller === accountId) await this.writeStateAsync('active', workspaceId, tx)
  }

  homeWorkspaceId() {
    return this.stateValue('home')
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

  setActive(actorId: string, workspaceId: string) {
    this.requireMember(actorId, workspaceId)
    this.rememberActive(actorId, workspaceId)
    return workspaceId
  }

  accountActiveWorkspace(accountId: string) {
    const cleanId = String(accountId ?? '').trim()
    if (!cleanId) return null
    if (this.accountActiveWorkspaceCache.has(cleanId)) {
      this.accountActiveWorkspaceCacheHits += 1
      return this.accountActiveWorkspaceCache.get(cleanId) ?? null
    }
    this.accountActiveWorkspaceCacheMisses += 1
    const row = this.db.prepare('SELECT active_workspace_id FROM accounts WHERE id = ?').get(cleanId) as
      | { active_workspace_id?: string }
      | undefined
    const value = row?.active_workspace_id || null
    setBounded(this.accountActiveWorkspaceCache, cleanId, value, HOT_CACHE_MAX_ENTRIES)
    return value
  }

  getWorkspaceOwnerId(workspaceId: string): string | null {
    const wsId = String(workspaceId ?? '').trim()
    if (!wsId) return null
    if (this.workspaceOwnerCache.has(wsId)) {
      this.workspaceOwnerCacheHits += 1
      return this.workspaceOwnerCache.get(wsId) ?? null
    }
    this.workspaceOwnerCacheMisses += 1
    const row = this.db.prepare('SELECT owner_id FROM workspaces WHERE id = ?').get(wsId) as
      | { owner_id?: string | null }
      | undefined
    const ownerId = row ? String(row.owner_id ?? '') : null
    setBounded(this.workspaceOwnerCache, wsId, ownerId, HOT_CACHE_MAX_ENTRIES)
    return ownerId
  }

  setWorkspaceOwnerCache(workspaceId: string, ownerId: string) {
    const wsId = String(workspaceId ?? '').trim()
    if (!wsId) return
    setBounded(this.workspaceOwnerCache, wsId, String(ownerId ?? ''), HOT_CACHE_MAX_ENTRIES)
  }

  invalidateWorkspaceOwnerCache(workspaceId?: string) {
    if (workspaceId) {
      this.workspaceOwnerCache.delete(workspaceId)
    } else {
      this.workspaceOwnerCache.clear()
    }
  }

  hasKnownRecordPolicy(workspaceId: string, collection: string, recordId: string): boolean {
    if (!workspaceId || !collection || !recordId) return false
    const key = `${workspaceId}\0${collection}\0${recordId}`
    if (this.knownRecordPolicyCache.has(key)) {
      this.recordPolicyCacheHits += 1
      return true
    }
    const mine = this.membershipMineCache.get(workspaceId)
    if (mine?.has(`${collection}\t${recordId}`)) {
      setBounded(this.knownRecordPolicyCache, key, true, HOT_CACHE_MAX_ENTRIES)
      this.recordPolicyCacheHits += 1
      return true
    }
    return false
  }

  isRecordTakenByOtherWorkspace(workspaceId: string, collection: string, recordId: string): boolean {
    if (!workspaceId || !collection || !recordId) return false
    let loadedWorkspacesState = false
    if (this.policyWorkspacesState === null) {
      loadedWorkspacesState = true
      const rows = this.db
        .prepare('SELECT DISTINCT workspace_id FROM resource_policies LIMIT 2')
        .all() as Array<{ workspace_id: string }>
      if (rows.length === 0) {
        this.policyWorkspacesState = { kind: 'empty' }
      } else if (rows.length === 1) {
        this.policyWorkspacesState = { kind: 'single', workspaceId: rows[0]!.workspace_id }
      } else {
        this.policyWorkspacesState = { kind: 'multi' }
      }
    }
    if (
      this.policyWorkspacesState.kind === 'empty' ||
      (this.policyWorkspacesState.kind === 'single' && this.policyWorkspacesState.workspaceId === workspaceId)
    ) {
      if (loadedWorkspacesState) this.recordPolicyCacheMisses += 1
      else this.recordPolicyCacheHits += 1
      return false
    }

    const colKey = `${workspaceId}\0${collection}`
    const colHasOther = this.collectionHasOtherPolicyCache.get(colKey)
    if (colHasOther === false) {
      this.recordPolicyCacheHits += 1
      return false
    }

    const recKey = `${workspaceId}\0${collection}\0${recordId}`
    if (this.recordTakenCache.has(recKey)) {
      this.recordPolicyCacheHits += 1
      return this.recordTakenCache.get(recKey)!
    }

    this.recordPolicyCacheMisses += 1
    if (colHasOther === undefined) {
      const otherInCol = this.db
        .prepare('SELECT 1 FROM resource_policies WHERE collection = ? AND workspace_id != ? LIMIT 1')
        .get(collection, workspaceId)
      if (!otherInCol) {
        setBounded(this.collectionHasOtherPolicyCache, colKey, false, COLLECTION_POLICY_CACHE_MAX_ENTRIES)
        return false
      }
      setBounded(this.collectionHasOtherPolicyCache, colKey, true, COLLECTION_POLICY_CACHE_MAX_ENTRIES)
    }

    const elsewhere = this.db
      .prepare(
        `SELECT 1 FROM resource_policies
         WHERE collection = ? AND record_id = ? AND workspace_id != ? LIMIT 1`,
      )
      .get(collection, recordId, workspaceId)
    const taken = Boolean(elsewhere)
    setBounded(this.recordTakenCache, recKey, taken, HOT_CACHE_MAX_ENTRIES)
    return taken
  }

  noteRecordPolicyAttached(workspaceId: string, collection: string, recordId: string) {
    if (!workspaceId || !collection || !recordId) return
    setBounded(this.knownRecordPolicyCache, `${workspaceId}\0${collection}\0${recordId}`, true, HOT_CACHE_MAX_ENTRIES)
    this.invalidateRecordPolicyCachesForCollection(workspaceId, collection, recordId)
  }

  /** 记录策略行已存在（未发生写入）：只记入已知缓存，不失效任何跨空间归属缓存。 */
  noteRecordPolicyKnown(workspaceId: string, collection: string, recordId: string) {
    if (!workspaceId || !collection || !recordId) return
    setBounded(this.knownRecordPolicyCache, `${workspaceId}\0${collection}\0${recordId}`, true, HOT_CACHE_MAX_ENTRIES)
  }

  noteRecordPolicyDetached(workspaceId: string, collection: string, recordId: string) {
    if (!workspaceId || !collection || !recordId) return
    this.knownRecordPolicyCache.delete(`${workspaceId}\0${collection}\0${recordId}`)
    this.policyWorkspacesState = null
    this.dropOtherWorkspacePolicyCaches(workspaceId, collection, recordId)
  }

  invalidateRecordPolicyCaches() {
    this.policyWorkspacesState = null
    this.collectionHasOtherPolicyCache.clear()
    this.recordTakenCache.clear()
    this.knownRecordPolicyCache.clear()
  }

  invalidateRecordPolicyCachesForCollection(workspaceId: string, collection: string, recordId?: string) {
    if (this.policyWorkspacesState !== null) {
      if (this.policyWorkspacesState.kind === 'empty') {
        this.policyWorkspacesState = { kind: 'single', workspaceId }
      } else if (this.policyWorkspacesState.kind === 'single' && this.policyWorkspacesState.workspaceId !== workspaceId) {
        this.policyWorkspacesState = { kind: 'multi' }
      }
    }
    this.dropOtherWorkspacePolicyCaches(workspaceId, collection, recordId)
  }

  invalidateRemoteRecordPolicyCaches(workspaceId: string, collection: string, recordId?: string) {
    this.authorization.evictPolicyCache(workspaceId, collection, recordId)
    this.policyWorkspacesState = null
    this.dropOtherWorkspacePolicyCaches(workspaceId, collection, recordId)
    if (recordId) {
      this.knownRecordPolicyCache.delete(`${workspaceId}\0${collection}\0${recordId}`)
      this.recordTakenCache.delete(`${workspaceId}\0${collection}\0${recordId}`)
    } else {
      const wsColPrefix = `${workspaceId}\0${collection}\0`
      for (const key of this.knownRecordPolicyCache.keys()) {
        if (key.startsWith(wsColPrefix)) this.knownRecordPolicyCache.delete(key)
      }
      for (const key of this.recordTakenCache.keys()) {
        if (key.startsWith(wsColPrefix)) this.recordTakenCache.delete(key)
      }
    }
    this.collectionHasOtherPolicyCache.delete(`${workspaceId}\0${collection}`)
  }

  private dropOtherWorkspacePolicyCaches(workspaceId: string, collection: string, recordId?: string) {
    const wsPrefix = `${workspaceId}\0`
    const colSuffix = `\0${collection}`
    for (const key of this.collectionHasOtherPolicyCache.keys()) {
      if (!key.startsWith(wsPrefix) && key.endsWith(colSuffix)) {
        this.collectionHasOtherPolicyCache.delete(key)
      }
    }
    if (recordId) {
      const recSuffix = `\0${collection}\0${recordId}`
      for (const key of this.recordTakenCache.keys()) {
        if (!key.startsWith(wsPrefix) && key.endsWith(recSuffix)) {
          this.recordTakenCache.delete(key)
        }
      }
    } else {
      const colInfix = `\0${collection}\0`
      for (const key of this.recordTakenCache.keys()) {
        if (!key.startsWith(wsPrefix) && key.includes(colInfix)) {
          this.recordTakenCache.delete(key)
        }
      }
    }
  }

  rememberActive(accountId: string, workspaceId: string) {
    this.db.prepare('UPDATE accounts SET active_workspace_id = ? WHERE id = ?').run(workspaceId, accountId)
    setBounded(this.accountActiveWorkspaceCache, accountId, workspaceId || null, HOT_CACHE_MAX_ENTRIES)
    const caller = currentAccountId()
    if (!caller || caller === accountId) this.writeState('active', workspaceId)
  }

  invalidateMembershipCache(workspaceId?: string) {
    if (workspaceId) {
      this.membershipMineCache.delete(workspaceId)
    } else {
      this.membershipMineCache.clear()
    }
    this.membershipAnyCache = null
  }

  clearAllCaches() {
    this.invalidatePolicyReadScopes()
    this.authorization.clearLocalCaches()
    this.permissionPolicyCache.clear()
    this.memberRoleCache.clear()
    this.memberDisplayCache.clear()
    this.accountBasicCache.clear()
    this.stateValueCache.clear()
    this.accountActiveWorkspaceCache.clear()
    this.tokenAuthCache.clear()
    this.workspaceOwnerCache.clear()
    this.invalidateRecordPolicyCaches()
    this.invalidateMembershipCache()
  }

  membership() {
    const active = this.activeWorkspaceId()
    const home = this.homeWorkspaceId()
    const strict = Boolean(currentAccountId())

    let mine: Set<string>
    if (!active) {
      mine = new Set<string>()
    } else {
      const cachedMine = this.membershipMineCache.get(active)
      if (cachedMine) {
        mine = cachedMine
      } else {
        const rows = this.db
          .prepare('SELECT collection, record_id FROM resource_policies WHERE workspace_id = ?')
          .all(active) as Array<{ collection: string; record_id: string }>
        mine = new Set<string>()
        for (const row of rows) {
          mine.add(`${row.collection}\t${row.record_id}`)
        }
        setBounded(this.membershipMineCache, active, mine, HOT_CACHE_MAX_ENTRIES)
      }
    }

    // In strict mode (authenticated user) or non-home workspace, callers reject any record not in `mine`
    // regardless of `any`, avoiding an unconditional full-table scan of other workspaces' rows.
    let any: Set<string>
    if (strict || active !== home) {
      any = mine
    } else if (this.membershipAnyCache) {
      any = this.membershipAnyCache
    } else {
      const rows = this.db
        .prepare('SELECT collection, record_id FROM resource_policies')
        .all() as Array<{ collection: string; record_id: string }>
      any = new Set<string>()
      for (const row of rows) {
        any.add(`${row.collection}\t${row.record_id}`)
      }
      this.membershipAnyCache = any
    }

    return { active, home, mine, any, strict }
  }

  invalidateMemberCache(workspaceId: string, accountId: string) {
    const key = `${workspaceId}\0${accountId}`
    this.memberRoleCache.delete(key)
    this.memberDisplayCache.delete(key)
    this.authorization.evictMembershipCache(workspaceId, accountId)
  }

  invalidateWorkspaceAuthCaches(workspaceId: string) {
    this.invalidatePolicyReadScopes(workspaceId)
    this.authorization.evictWorkspaceCaches(workspaceId)
    this.permissionPolicyCache.delete(workspaceId)
    this.workspaceOwnerCache.delete(workspaceId)
    this.policyWorkspacesState = null
    this.collectionHasOtherPolicyCache.clear()
    this.recordTakenCache.clear()
    this.invalidateMembershipCache(workspaceId)
    const prefix = `${workspaceId}\0`
    for (const key of this.knownRecordPolicyCache.keys()) {
      if (key.startsWith(prefix)) this.knownRecordPolicyCache.delete(key)
    }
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

  invalidateWorkspaceCaches(workspaceId: string) {
    this.presenceByWorkspace.delete(workspaceId)
    for (const [accId, activeWs] of this.accountActiveWorkspaceCache) {
      if (activeWs === workspaceId) this.accountActiveWorkspaceCache.delete(accId)
    }
    this.invalidateWorkspaceAuthCaches(workspaceId)
  }

  invalidateAccountCaches(accountId: string) {
    this.accountBasicCache.delete(accountId)
    this.accountActiveWorkspaceCache.delete(accountId)
    const suffix = `\0${accountId}`
    for (const key of this.memberDisplayCache.keys()) {
      if (key.endsWith(suffix)) this.memberDisplayCache.delete(key)
    }
    this.invalidateTokensForAccount(accountId)
  }

  invalidateTokensForAccount(accountId: string, keepToken = '') {
    for (const [tok, entry] of this.tokenAuthCache) {
      if (entry.account.id === accountId && (!keepToken || tok !== keepToken)) {
        this.tokenAuthCache.delete(tok)
      }
    }
  }

  invalidateTokenForSession(sessionId: string) {
    for (const [tok, entry] of this.tokenAuthCache) {
      if (entry.sessionId === sessionId) this.tokenAuthCache.delete(tok)
    }
  }

  clearMemberPresence(workspaceId: string, accountId: string) {
    this.presenceByWorkspace.get(workspaceId)?.delete(accountId)
  }

  getAccountBasic(accountId: string): CachedAccountBasic | null {
    const cleanId = String(accountId ?? '').trim()
    if (!cleanId) return null
    if (this.accountBasicCache.has(cleanId)) {
      this.accountBasicCacheHits += 1
      return this.accountBasicCache.get(cleanId) ?? null
    }
    this.accountBasicCacheMisses += 1
    const row = this.db
      .prepare(
        `SELECT id, name, COALESCE(email, '') AS email, COALESCE(avatar, '') AS avatar, created_at
         FROM accounts WHERE id = ?`,
      )
      .get(cleanId) as
      | { id: string; name: string; email: string; avatar: string; created_at: number }
      | undefined
    const entry: CachedAccountBasic | null = row
      ? {
          id: row.id,
          name: row.name ?? '',
          email: row.email ?? '',
          avatar: row.avatar ?? '',
          createdAt: row.created_at,
        }
      : null
    setBounded(this.accountBasicCache, cleanId, entry, HOT_CACHE_MAX_ENTRIES)
    return entry
  }

  getMemberDisplay(workspaceId: string, accountId: string): CachedMemberDisplay | null {
    const wsId = String(workspaceId ?? '').trim()
    const cleanId = String(accountId ?? '').trim()
    if (!cleanId) return null
    if (!wsId) {
      const basic = this.getAccountBasic(cleanId)
      if (!basic) return null
      return {
        isMember: false,
        displayName: '',
        memberAvatar: '',
        accountName: basic.name,
        accountEmail: basic.email,
        accountAvatar: basic.avatar,
      }
    }
    const key = `${wsId}\0${cleanId}`
    if (this.memberDisplayCache.has(key)) {
      this.memberDisplayCacheHits += 1
      return this.memberDisplayCache.get(key) ?? null
    }
    this.memberDisplayCacheMisses += 1
    // Fast negative path: if accountBasicCache already proved this account does not exist, avoid SQL entirely.
    if (this.accountBasicCache.has(cleanId) && this.accountBasicCache.get(cleanId) === null) {
      this.accountBasicCacheHits += 1
      setBounded(this.memberDisplayCache, key, null, HOT_CACHE_MAX_ENTRIES)
      return null
    }
    const row = this.db
      .prepare(
        `SELECT a.id AS account_id,
                a.name AS account_name,
                COALESCE(a.email, '') AS account_email,
                COALESCE(a.avatar, '') AS account_avatar,
                a.created_at AS created_at,
                m.account_id AS member_account_id,
                COALESCE(m.display_name, '') AS display_name,
                COALESCE(m.avatar, '') AS member_avatar
         FROM accounts a
         LEFT JOIN workspace_members m ON m.workspace_id = ? AND m.account_id = a.id
         WHERE a.id = ?`,
      )
      .get(wsId, cleanId) as
      | {
          account_id: string
          account_name: string | null
          account_email: string | null
          account_avatar: string | null
          created_at: number
          member_account_id: string | null
          display_name: string | null
          member_avatar: string | null
        }
      | undefined
    if (!row) {
      setBounded(this.accountBasicCache, cleanId, null, HOT_CACHE_MAX_ENTRIES)
      setBounded(this.memberDisplayCache, key, null, HOT_CACHE_MAX_ENTRIES)
      return null
    }
    const basic: CachedAccountBasic = {
      id: row.account_id,
      name: row.account_name ?? '',
      email: row.account_email ?? '',
      avatar: row.account_avatar ?? '',
      createdAt: row.created_at,
    }
    setBounded(this.accountBasicCache, cleanId, basic, HOT_CACHE_MAX_ENTRIES)
    const entry: CachedMemberDisplay = {
      isMember: Boolean(row.member_account_id),
      displayName: row.display_name ?? '',
      memberAvatar: row.member_avatar ?? '',
      accountName: basic.name,
      accountEmail: basic.email,
      accountAvatar: basic.avatar,
    }
    setBounded(this.memberDisplayCache, key, entry, HOT_CACHE_MAX_ENTRIES)
    return entry
  }

  resolveMemberDisplay(workspaceId: string, accountId: string): { name: string; avatar: string } {
    const entry = this.getMemberDisplay(workspaceId, accountId)
    if (!entry) return { name: '未设置', avatar: '' }
    return {
      name: entry.displayName || entry.accountName || entry.accountEmail || '未设置',
      avatar: entry.memberAvatar || entry.accountAvatar || '',
    }
  }

  isMember(accountId: string, workspaceId: string) {
    return this.memberRole(accountId, workspaceId) !== null
  }

  memberRole(accountId: string, workspaceId: string): WorkspaceRole | null {
    const key = `${workspaceId}\0${accountId}`
    if (this.memberRoleCache.has(key)) {
      this.memberRoleCacheHits += 1
      return this.memberRoleCache.get(key) ?? null
    }
    this.memberRoleCacheMisses += 1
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

  requireAccount(accountId: string) {
    const entry = this.getAccountBasic(accountId)
    if (!entry) throw new CollabError('账号不存在', 404)
    return { id: entry.id, name: entry.name, createdAt: entry.createdAt }
  }

  requireMember(accountId: string, workspaceId: string) {
    const role = this.memberRole(accountId, workspaceId)
    if (!role) throw new CollabError('不是这个工作区的成员', 403)
    return role
  }

  requireInternalMember(accountId: string, workspaceId: string) {
    const row = this.db
      .prepare('SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
      .get(workspaceId, accountId) as { role: string; member_kind?: string } | undefined
    if (!row) throw new CollabError('不是这个工作区的成员', 403)
    if (row.member_kind === 'external' || row.member_kind === 'guest') {
      throw new CollabError('外部协作者无权访问此空间级接口', 403)
    }
    return row.role
  }

  requireRole(accountId: string, workspaceId: string, role: string) {
    const actual = this.requireMember(accountId, workspaceId)
    if (actual !== role) throw new CollabError('只有所有者可以这样做', 403)
  }

  requireManager(accountId: string, workspaceId: string) {
    const actual = this.requireMember(accountId, workspaceId)
    if (actual !== 'owner' && actual !== 'admin') throw new CollabError('只有所有者或管理员可以这样做', 403)
    return actual
  }

  async getAccountBasicAsync(accountId: string): Promise<CachedAccountBasic | null> {
    const cleanId = String(accountId ?? '').trim()
    if (!cleanId) return null
    if (this.accountBasicCache.has(cleanId)) {
      this.accountBasicCacheHits += 1
      return this.accountBasicCache.get(cleanId) ?? null
    }
    this.accountBasicCacheMisses += 1
    const row = await this.sql.queryOne<{ id: string; name: string; email: string; avatar: string; created_at: number }>(
      `SELECT id, name, COALESCE(email, '') AS email, COALESCE(avatar, '') AS avatar, created_at
       FROM accounts WHERE id = ?`,
      [cleanId],
    )
    const entry: CachedAccountBasic | null = row
      ? {
          id: row.id,
          name: row.name ?? '',
          email: row.email ?? '',
          avatar: row.avatar ?? '',
          createdAt: Number(row.created_at),
        }
      : null
    setBounded(this.accountBasicCache, cleanId, entry, HOT_CACHE_MAX_ENTRIES)
    return entry
  }

  async getMemberDisplayAsync(workspaceId: string, accountId: string): Promise<CachedMemberDisplay | null> {
    const wsId = String(workspaceId ?? '').trim()
    const cleanId = String(accountId ?? '').trim()
    if (!cleanId) return null
    if (!wsId) {
      const basic = await this.getAccountBasicAsync(cleanId)
      if (!basic) return null
      return {
        isMember: false,
        displayName: '',
        memberAvatar: '',
        accountName: basic.name,
        accountEmail: basic.email,
        accountAvatar: basic.avatar,
      }
    }
    const key = `${wsId}\0${cleanId}`
    if (this.memberDisplayCache.has(key)) {
      this.memberDisplayCacheHits += 1
      return this.memberDisplayCache.get(key) ?? null
    }
    this.memberDisplayCacheMisses += 1
    if (this.accountBasicCache.has(cleanId) && this.accountBasicCache.get(cleanId) === null) {
      this.accountBasicCacheHits += 1
      setBounded(this.memberDisplayCache, key, null, HOT_CACHE_MAX_ENTRIES)
      return null
    }
    const row = await this.sql.queryOne<{
      account_id: string
      account_name: string | null
      account_email: string | null
      account_avatar: string | null
      created_at: number
      member_account_id: string | null
      display_name: string | null
      member_avatar: string | null
    }>(
      `SELECT a.id AS account_id,
              a.name AS account_name,
              COALESCE(a.email, '') AS account_email,
              COALESCE(a.avatar, '') AS account_avatar,
              a.created_at AS created_at,
              m.account_id AS member_account_id,
              COALESCE(m.display_name, '') AS display_name,
              COALESCE(m.avatar, '') AS member_avatar
       FROM accounts a
       LEFT JOIN workspace_members m ON m.workspace_id = ? AND m.account_id = a.id
       WHERE a.id = ?`,
      [wsId, cleanId],
    )
    if (!row) {
      setBounded(this.accountBasicCache, cleanId, null, HOT_CACHE_MAX_ENTRIES)
      setBounded(this.memberDisplayCache, key, null, HOT_CACHE_MAX_ENTRIES)
      return null
    }
    const basic: CachedAccountBasic = {
      id: row.account_id,
      name: row.account_name ?? '',
      email: row.account_email ?? '',
      avatar: row.account_avatar ?? '',
      createdAt: Number(row.created_at),
    }
    setBounded(this.accountBasicCache, cleanId, basic, HOT_CACHE_MAX_ENTRIES)
    const entry: CachedMemberDisplay = {
      isMember: Boolean(row.member_account_id),
      displayName: row.display_name ?? '',
      memberAvatar: row.member_avatar ?? '',
      accountName: basic.name,
      accountEmail: basic.email,
      accountAvatar: basic.avatar,
    }
    setBounded(this.memberDisplayCache, key, entry, HOT_CACHE_MAX_ENTRIES)
    return entry
  }

  async resolveMemberDisplayAsync(workspaceId: string, accountId: string): Promise<{ name: string; avatar: string }> {
    const entry = await this.getMemberDisplayAsync(workspaceId, accountId)
    if (!entry) return { name: '未设置', avatar: '' }
    return {
      name: entry.displayName || entry.accountName || entry.accountEmail || '未设置',
      avatar: entry.memberAvatar || entry.accountAvatar || '',
    }
  }

  async isMemberAsync(accountId: string, workspaceId: string): Promise<boolean> {
    return (await this.memberRoleAsync(accountId, workspaceId)) !== null
  }

  async memberRoleAsync(accountId: string, workspaceId: string): Promise<WorkspaceRole | null> {
    const key = `${workspaceId}\0${accountId}`
    if (this.memberRoleCache.has(key)) {
      this.memberRoleCacheHits += 1
      return this.memberRoleCache.get(key) ?? null
    }
    this.memberRoleCacheMisses += 1
    const row = await this.sql.queryOne<{ role?: string; member_kind?: string }>(
      'SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?',
      [workspaceId, accountId],
    )
    const role: WorkspaceRole | null =
      row?.role === 'owner' || row?.role === 'admin' || row?.role === 'member' || row?.role === 'viewer'
        ? row.role
        : null
    const kind: 'member' | 'external' | 'guest' =
      row?.member_kind === 'external' || row?.member_kind === 'guest' ? row.member_kind : 'member'
    setBounded(this.memberRoleCache, key, role, HOT_CACHE_MAX_ENTRIES)
    this.authorization.primeMembershipCache(workspaceId, accountId, { role, kind })
    return role
  }

  async memberByIdAsync(workspaceId: string, accountId: string) {
    const row = await this.sql.queryOne<{
      id: string
      name: string
      display_name: string
      avatar: string
      email: string
      role: WorkspaceRole
      member_kind: 'member' | 'external' | 'guest'
      created_at: number
    }>(
      `SELECT a.id, COALESCE(NULLIF(m.display_name, ''), NULLIF(a.name, ''), NULLIF(a.email, ''), '未设置') AS name,
              COALESCE(m.display_name, '') AS display_name,
              COALESCE(m.avatar, '') AS avatar,
              COALESCE(a.email, '') AS email,
              m.role, m.member_kind, m.created_at
       FROM workspace_members m
       JOIN accounts a ON a.id = m.account_id
       WHERE m.workspace_id = ? AND m.account_id = ?`,
      [workspaceId, accountId],
    )
    return row ?? null
  }

  async requireAccountAsync(accountId: string) {
    const entry = await this.getAccountBasicAsync(accountId)
    if (!entry) throw new CollabError('账号不存在', 404)
    return { id: entry.id, name: entry.name, createdAt: entry.createdAt }
  }

  async requireMemberAsync(accountId: string, workspaceId: string) {
    const role = await this.memberRoleAsync(accountId, workspaceId)
    if (!role) throw new CollabError('不是这个工作区的成员', 403)
    return role
  }

  async requireInternalMemberAsync(accountId: string, workspaceId: string) {
    const row = await this.sql.queryOne<{ role: string; member_kind?: string }>(
      'SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?',
      [workspaceId, accountId],
    )
    if (!row) throw new CollabError('不是这个工作区的成员', 403)
    if (row.member_kind === 'external' || row.member_kind === 'guest') {
      throw new CollabError('外部协作者无权访问此空间级接口', 403)
    }
    return row.role
  }

  async requireRoleAsync(accountId: string, workspaceId: string, role: string) {
    const actual = await this.requireMemberAsync(accountId, workspaceId)
    if (actual !== role) throw new CollabError('只有所有者可以这样做', 403)
  }

  async requireManagerAsync(accountId: string, workspaceId: string) {
    const actual = await this.requireMemberAsync(accountId, workspaceId)
    if (actual !== 'owner' && actual !== 'admin') throw new CollabError('只有所有者或管理员可以这样做', 403)
    return actual
  }

  recordKey(collection: string, recordId: string) {
    const normalized = collection.trim()
    const idPart = recordId.trim()
    if (!normalized.startsWith('/') || normalized.includes('..') || !idPart || idPart.includes('/')) {
      throw new CollabError('记录路径不合法', 400)
    }
    return { collection: normalized, recordId: idPart }
  }

  resolveRecordTarget(collection: string, recordId: string): { collection: string; recordId: string } {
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

    // 同一成员 5 分钟内连续编辑同一条记录：先在内存微批中折叠计数，避免高频写锁争用全局 biu.sqlite
    if (input.action === 'record.update' && collection && recordId) {
      const mergeKey = `${workspaceId}\0${actorId}\0${via}\0${collection}\0${recordId}`
      const queued = this.pendingActivityUpdateIndex.get(mergeKey)
      if (queued && now >= queued.updatedAt && now - queued.updatedAt <= ACTIVITY_COALESCE_WINDOW_MS) {
        queued.count += 1
        queued.updatedAt = now
        if (recordTitle) queued.recordTitle = recordTitle
        if (detail) queued.detail = detail
        return
      }
      const item: PendingActivityItem = {
        workspaceId,
        actorId,
        via,
        category: input.category,
        action: input.action,
        collection,
        recordId,
        recordTitle,
        detail,
        count: 1,
        createdAt: now,
        updatedAt: now,
      }
      this.pendingActivityLog.push(item)
      this.pendingActivityUpdateIndex.set(mergeKey, item)
    } else {
      this.pendingActivityLog.push({
        workspaceId,
        actorId,
        via,
        category: input.category,
        action: input.action,
        collection,
        recordId,
        recordTitle,
        detail,
        count: 1,
        createdAt: now,
        updatedAt: now,
      })
    }

    if (this.pendingActivityLog.length >= ACTIVITY_FLUSH_BATCH_SIZE) {
      if (this.hasExplicitSqlDriver) void this.flushActivityLogAsync()
      else this.flushActivityLog()
      return
    }
    if (!this.activityFlushTimer) {
      this.activityFlushTimer = setTimeout(() => {
        this.activityFlushTimer = null
        this.runInBackgroundContext('account:activity-flush', () => {
          if (this.hasExplicitSqlDriver) void this.flushActivityLogAsync()
          else this.flushActivityLog()
        })
      }, ACTIVITY_FLUSH_MS)
      this.activityFlushTimer.unref?.()
    }
  }

  /** 异步将缓冲的活动日志在单个 SqlDriverPort 事务中批量落库，零 Atomics.wait。 */
  async flushActivityLogAsync(): Promise<number> {
    if (this.activityFlushTimer) {
      clearTimeout(this.activityFlushTimer)
      this.activityFlushTimer = null
    }
    if (this.pendingActivityLog.length === 0) return 0
    const batch = this.pendingActivityLog
    this.pendingActivityLog = []
    this.pendingActivityUpdateIndex.clear()

    try {
      await this.sql.transaction(async (tx) => {
        for (const item of batch) {
          if (item.action === 'record.update' && item.collection && item.recordId) {
            const recent = await tx.queryOne<{ id: number; updated_at: number }>(
              `SELECT id, updated_at FROM workspace_activity_log
               WHERE workspace_id = ? AND actor_id = ? AND via = ? AND action = 'record.update'
                 AND collection = ? AND record_id = ?
               ORDER BY updated_at DESC LIMIT 1`,
              [item.workspaceId, item.actorId, item.via, item.collection, item.recordId],
            )
            if (recent && item.updatedAt - Number(recent.updated_at) <= ACTIVITY_COALESCE_WINDOW_MS) {
              await tx.execute(
                `UPDATE workspace_activity_log
                 SET count = count + ?, updated_at = ?,
                     record_title = CASE WHEN ? != '' THEN ? ELSE record_title END,
                     detail = CASE WHEN ? != '' THEN ? ELSE detail END
                 WHERE id = ?`,
                [
                  item.count,
                  item.updatedAt,
                  item.recordTitle,
                  item.recordTitle,
                  item.detail,
                  item.detail,
                  recent.id,
                ],
              )
              continue
            }
          }
          await tx.execute(
            `INSERT INTO workspace_activity_log
             (workspace_id, actor_id, via, category, action, collection, record_id, record_title, detail, count, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              item.workspaceId,
              item.actorId,
              item.via,
              item.category,
              item.action,
              item.collection,
              item.recordId,
              item.recordTitle,
              item.detail,
              item.count,
              item.createdAt,
              item.updatedAt,
            ],
          )
        }
      })
      return batch.length
    } catch {
      return 0
    }
  }

  /** 将缓冲的活动日志在单个 SQLite 事务中批量落库，消除高频记录写入时的同步锁竞争。 */
  flushActivityLog(): number {
    if (this.activityFlushTimer) {
      clearTimeout(this.activityFlushTimer)
      this.activityFlushTimer = null
    }
    if (this.pendingActivityLog.length === 0) return 0
    const batch = this.pendingActivityLog
    this.pendingActivityLog = []
    this.pendingActivityUpdateIndex.clear()

    const writeBatch = () => {
      const findRecentStmt = this.db.prepare(
        `SELECT id, updated_at FROM workspace_activity_log
         WHERE workspace_id = ? AND actor_id = ? AND via = ? AND action = 'record.update'
           AND collection = ? AND record_id = ?
         ORDER BY updated_at DESC LIMIT 1`,
      )
      const updateRecentStmt = this.db.prepare(
        `UPDATE workspace_activity_log
         SET count = count + ?, updated_at = ?,
             record_title = CASE WHEN ? != '' THEN ? ELSE record_title END,
             detail = CASE WHEN ? != '' THEN ? ELSE detail END
         WHERE id = ?`,
      )
      const insertStmt = this.db.prepare(
        `INSERT INTO workspace_activity_log
         (workspace_id, actor_id, via, category, action, collection, record_id, record_title, detail, count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const item of batch) {
        if (item.action === 'record.update' && item.collection && item.recordId) {
          const recent = findRecentStmt.get(
            item.workspaceId,
            item.actorId,
            item.via,
            item.collection,
            item.recordId,
          ) as { id: number; updated_at: number } | undefined
          if (recent && item.updatedAt - recent.updated_at <= ACTIVITY_COALESCE_WINDOW_MS) {
            updateRecentStmt.run(
              item.count,
              item.updatedAt,
              item.recordTitle,
              item.recordTitle,
              item.detail,
              item.detail,
              recent.id,
            )
            continue
          }
        }
        insertStmt.run(
          item.workspaceId,
          item.actorId,
          item.via,
          item.category,
          item.action,
          item.collection,
          item.recordId,
          item.recordTitle,
          item.detail,
          item.count,
          item.createdAt,
          item.updatedAt,
        )
      }
    }

    try {
      let ownTx = false
      const inTx = Boolean((this.db as unknown as { isTransaction?: boolean }).isTransaction)
      if (!inTx) {
        try {
          this.db.exec('BEGIN IMMEDIATE')
          ownTx = true
        } catch (error) {
          if (!/within a transaction/i.test(String(error))) throw error
        }
      }
      try {
        writeBatch()
        if (ownTx) this.db.exec('COMMIT')
      } catch (error) {
        if (ownTx) {
          try {
            this.db.exec('ROLLBACK')
          } catch {
            /* ignore */
          }
        }
        throw error
      }
      return batch.length
    } catch {
      return 0
    }
  }

  private pruneStalePresence(now: number) {
    const cutoff = now - PRESENCE_STALE_MS
    for (const [wsId, wsPresence] of this.presenceByWorkspace) {
      for (const [accId, entry] of wsPresence) {
        if (entry.seenAt < cutoff) wsPresence.delete(accId)
      }
      if (wsPresence.size === 0) this.presenceByWorkspace.delete(wsId)
    }
  }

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
      if (this.presenceByWorkspace.size >= MAX_PRESENCE_WORKSPACES) {
        this.pruneStalePresence(now)
        while (this.presenceByWorkspace.size >= MAX_PRESENCE_WORKSPACES) {
          const oldestWs = this.presenceByWorkspace.keys().next().value
          if (oldestWs === undefined) break
          this.presenceByWorkspace.delete(oldestWs)
        }
      }
      wsPresence = new Map()
      this.presenceByWorkspace.set(workspaceId, wsPresence)
    } else {
      // Touch workspace LRU order
      this.presenceByWorkspace.delete(workspaceId)
      this.presenceByWorkspace.set(workspaceId, wsPresence)
    }
    if (wsPresence.has(actorId)) {
      wsPresence.delete(actorId)
    } else if (wsPresence.size >= MAX_PRESENCE_PER_WORKSPACE) {
      const cutoff = now - PRESENCE_STALE_MS
      for (const [accId, entry] of wsPresence) {
        if (entry.seenAt < cutoff) wsPresence.delete(accId)
      }
      while (wsPresence.size >= MAX_PRESENCE_PER_WORKSPACE) {
        const oldestAcc = wsPresence.keys().next().value
        if (oldestAcc === undefined) break
        wsPresence.delete(oldestAcc)
      }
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

  presence(
    actorId: string,
    workspaceId: string,
    now = Date.now(),
    filter?: { collection?: string; recordId?: string },
  ): PresenceRow[] {
    this.requireMember(actorId, workspaceId)
    const wsPresence = this.presenceByWorkspace.get(workspaceId)
    if (!wsPresence || wsPresence.size === 0) return []
    const cutoff = now - PRESENCE_STALE_MS
    const filterCollection = filter?.collection?.trim() ?? ''
    const filterRecordId = filter?.recordId?.trim() ?? ''
    const rows: PresenceRow[] = []
    for (const [accountId, entry] of wsPresence) {
      if (entry.seenAt < cutoff) {
        wsPresence.delete(accountId)
        continue
      }
      if (filterCollection) {
        if (entry.collection !== filterCollection) continue
        if (filterRecordId && entry.recordId !== filterRecordId) continue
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

  async pulseAsync(
    actorId: string,
    workspaceId: string,
    collection = '',
    recordId = '',
    now = Date.now(),
  ): Promise<PresenceRow> {
    await this.requireMemberAsync(actorId, workspaceId)
    await this.requireAccountAsync(actorId)
    let wsPresence = this.presenceByWorkspace.get(workspaceId)
    if (!wsPresence) {
      if (this.presenceByWorkspace.size >= MAX_PRESENCE_WORKSPACES) {
        this.pruneStalePresence(now)
        while (this.presenceByWorkspace.size >= MAX_PRESENCE_WORKSPACES) {
          const oldestWs = this.presenceByWorkspace.keys().next().value
          if (oldestWs === undefined) break
          this.presenceByWorkspace.delete(oldestWs)
        }
      }
      wsPresence = new Map()
      this.presenceByWorkspace.set(workspaceId, wsPresence)
    } else {
      this.presenceByWorkspace.delete(workspaceId)
      this.presenceByWorkspace.set(workspaceId, wsPresence)
    }
    if (wsPresence.has(actorId)) {
      wsPresence.delete(actorId)
    } else if (wsPresence.size >= MAX_PRESENCE_PER_WORKSPACE) {
      const cutoff = now - PRESENCE_STALE_MS
      for (const [accId, entry] of wsPresence) {
        if (entry.seenAt < cutoff) wsPresence.delete(accId)
      }
      while (wsPresence.size >= MAX_PRESENCE_PER_WORKSPACE) {
        const oldestAcc = wsPresence.keys().next().value
        if (oldestAcc === undefined) break
        wsPresence.delete(oldestAcc)
      }
    }
    wsPresence.set(actorId, {
      accountId: actorId,
      collection,
      recordId,
      seenAt: now,
    })
    const display = await this.resolveMemberDisplayAsync(workspaceId, actorId)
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

  async presenceAsync(
    actorId: string,
    workspaceId: string,
    now = Date.now(),
    filter?: { collection?: string; recordId?: string },
  ): Promise<PresenceRow[]> {
    await this.requireMemberAsync(actorId, workspaceId)
    const wsPresence = this.presenceByWorkspace.get(workspaceId)
    if (!wsPresence || wsPresence.size === 0) return []
    const cutoff = now - PRESENCE_STALE_MS
    const filterCollection = filter?.collection?.trim() ?? ''
    const filterRecordId = filter?.recordId?.trim() ?? ''
    const rows: PresenceRow[] = []
    for (const [accountId, entry] of wsPresence) {
      if (entry.seenAt < cutoff) {
        wsPresence.delete(accountId)
        continue
      }
      if (filterCollection) {
        if (entry.collection !== filterCollection) continue
        if (filterRecordId && entry.recordId !== filterRecordId) continue
      }
      const display = await this.resolveMemberDisplayAsync(workspaceId, accountId)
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
}
