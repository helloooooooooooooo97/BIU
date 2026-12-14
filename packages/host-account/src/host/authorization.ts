import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import { requireLocalSqliteBridge, type SqliteDbHandle } from '@biu/host-runtime/sqlite-bridge'
import { currentAccountId } from '@biu/host-runtime/data-paths'
import {
  collectionScanKey,
  normalizeStoredAccessMode,
  POLICY_SELECT,
  ROLE_CAPABILITIES,
  ROLE_RANK,
  requiredCapability,
  roleCoversAction,
  type AccessMode,
  type Action,
  type Actor,
  type ActorRoomContext,
  type ActorScopeRule,
  type AuthenticatedActor,
  type Capability,
  type CollectionScan,
  type Decision,
  type GrantSubjectType,
  type MemberViewLockChecker,
  type MemberViewLockCheckerAsync,
  type MemberViewMatcher,
  type MemberViewMatcherAsync,
  type MembershipPair,
  type PolicyRow,
  type RecordResourceRef,
  type ResourcePolicyInput,
  type ResourceRef,
  type ResourceRole,
  type WorkspaceRole,
} from './authorization-types.ts'
import {
  evaluateDelegatedActor,
  evaluateDelegatedActorAsync,
  getActorScopeRow,
  getActorScopeRowAsync,
  resolveCurrentActor,
  resolveCurrentActorAsync,
  revokeActorScopeRow,
  revokeActorScopeRowAsync,
  revokeActorScopesByIssuerRow,
  revokeActorScopesByIssuerRowAsync,
  setActorScopeRow,
  setActorScopeRowAsync,
} from './authorization-scopes.ts'
import {
  createLazyCollectionScan,
  detachPurgedParentRows,
  detachPurgedParentRowsAsync,
  insertResourcePolicy,
  insertResourcePolicyAsync,
  isGrantableChannelRow,
  isGrantableChannelRowAsync,
  loadCollectionScanAsync,
  matchesChannelRow,
  matchesChannelRowAsync,
  readMemberRow,
  readMemberRowAsync,
  resolveDirectRole,
  resolveDirectRoleAsync,
  upsertRecordGrantRow,
  upsertRecordGrantRowAsync,
} from './authorization-grants.ts'
import {
  collectRoleChain,
  collectRoleChainAsync,
  computeEffectiveAccessMode,
  computeEffectiveAccessModeAsync,
  computeInheritanceInfo,
  computeInheritanceInfoAsync,
  evaluateAccountAuthorization,
  evaluateAccountAuthorizationAsync,
  findCollectionScan,
  lookupScan,
  type PolicyEvalDeps,
  type PolicyEvalDepsAsync,
} from './authorization-policy-eval.ts'

export {
  ROLE_CAPABILITIES,
  ROLE_RANK,
  requiredCapability,
  roleCoversAction,
  type AccessMode,
  type Action,
  type Actor,
  type ActorRoomContext,
  type ActorScopeRule,
  type AuthenticatedActor,
  type Capability,
  type Decision,
  type GrantSubjectType,
  type MemberViewLockChecker,
  type MemberViewLockCheckerAsync,
  type MemberViewMatcher,
  type MemberViewMatcherAsync,
  type ResourcePolicyInput,
  type ResourceRef,
  type ResourceRole,
  type WorkspaceRole,
}

export type AuthorizationInvalidationScope = {
  workspaceId?: string
  collection?: string
  recordId?: string
}

export const AUTHZ_MEMBERSHIP_CACHE_MAX_ENTRIES = 4096
export const AUTHZ_POLICY_CACHE_MAX_ENTRIES = 8192

function setBoundedAuthz<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
  if (map.has(key)) map.delete(key)
  else if (map.size >= max) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

export class AuthorizationService {
  private memberViewMatcher?: MemberViewMatcher
  private memberViewMatcherAsync?: MemberViewMatcherAsync
  private memberViewLockChecker?: MemberViewLockChecker
  private memberViewLockCheckerAsync?: MemberViewLockCheckerAsync
  private agentShareCap?: (workspaceId: string) => 'viewer' | 'editor'
  private agentShareCapAsync?: (workspaceId: string) => Promise<'viewer' | 'editor'>
  private memberViewMatchCache = new Map<string, boolean>()
  private membershipCache = new Map<string, MembershipPair>()
  private membershipCacheHits = 0
  private membershipCacheMisses = 0
  private policyCache = new Map<string, PolicyRow | null>()
  private policyCacheHits = 0
  private policyCacheMisses = 0
  private scans = new Map<string, CollectionScan>()
  private invalidators = new Set<(scope?: AuthorizationInvalidationScope) => void>()
  private localWriteListeners = new Set<(workspaceId?: string, collection?: string) => void>()
  private batchInvalidateDepth = 0
  private pendingBatchInvalidations = new Map<string, AuthorizationInvalidationScope>()
  private readonly sql: SqlDriverPort
  private readonly activeWorkspaceForAsync: (accountId: string) => Promise<string | null>

  constructor(
    private db: SqliteDbHandle,
    private activeWorkspaceFor: (accountId: string) => string | null,
    sqlDriver?: SqlDriverPort,
    activeWorkspaceForAsync?: (accountId: string) => Promise<string | null>,
  ) {
    this.sql =
      sqlDriver ??
      requireLocalSqliteBridge('host-account:authorization').createDriver({ db: this.db, ownsDb: false })
    this.activeWorkspaceForAsync =
      activeWorkspaceForAsync ?? (async (accountId) => this.activeWorkspaceFor(accountId))
  }

  /** Warm the in-memory membership cache (e.g. from async HTTP/WS auth check) to avoid redundant sync DB lookups. */
  primeMembershipCache(workspaceId: string, accountId: string, pair: MembershipPair): void {
    const ws = String(workspaceId ?? '').trim()
    const acc = String(accountId ?? '').trim()
    if (!ws || !acc) return
    setBoundedAuthz(this.membershipCache, `${ws}\0${acc}`, pair, AUTHZ_MEMBERSHIP_CACHE_MAX_ENTRIES)
  }

  getMembershipCacheStats() {
    return {
      size: this.membershipCache.size,
      maxSize: AUTHZ_MEMBERSHIP_CACHE_MAX_ENTRIES,
      hits: this.membershipCacheHits,
      misses: this.membershipCacheMisses,
    }
  }

  getPolicyCacheStats() {
    return {
      size: this.policyCache.size,
      maxSize: AUTHZ_POLICY_CACHE_MAX_ENTRIES,
      hits: this.policyCacheHits,
      misses: this.policyCacheMisses,
    }
  }

  evictMembershipCache(workspaceId?: string, accountId?: string) {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) {
      this.membershipCache.clear()
      return
    }
    const acc = String(accountId ?? '').trim()
    if (acc) {
      this.membershipCache.delete(`${ws}\0${acc}`)
      for (const [key, scan] of this.scans) {
        if (scan.workspaceId === ws && scan.accountId === acc) this.scans.delete(key)
      }
      return
    }
    const prefix = `${ws}\0`
    for (const key of this.membershipCache.keys()) {
      if (key.startsWith(prefix)) this.membershipCache.delete(key)
    }
  }

  evictPolicyCache(workspaceId?: string, collection?: string, recordId?: string) {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) {
      this.policyCache.clear()
      return
    }
    const col = String(collection ?? '').trim()
    if (!col) {
      const prefix = `${ws}\0`
      for (const key of this.policyCache.keys()) {
        if (key.startsWith(prefix)) this.policyCache.delete(key)
      }
      return
    }
    const rec = String(recordId ?? '').trim()
    if (rec) {
      this.policyCache.delete(`${ws}\0${col}\0${rec}`)
      return
    }
    const prefix = `${ws}\0${col}\0`
    for (const key of this.policyCache.keys()) {
      if (key.startsWith(prefix)) this.policyCache.delete(key)
    }
  }

  evictWorkspaceCaches(workspaceId: string) {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) {
      this.clearLocalCaches()
      return
    }
    this.notifyLocalWrite(ws)
    for (const [key, scan] of this.scans) {
      if (scan.workspaceId === ws) this.scans.delete(key)
    }
    const viewPrefix = `${ws}\t`
    for (const key of this.memberViewMatchCache.keys()) {
      if (key.startsWith(viewPrefix)) this.memberViewMatchCache.delete(key)
    }
    this.evictMembershipCache(ws)
    this.evictPolicyCache(ws)
  }

  clearLocalCaches() {
    this.notifyLocalWrite()
    this.scans.clear()
    this.memberViewMatchCache.clear()
    this.membershipCache.clear()
    this.policyCache.clear()
  }

  /** 绑定工作区级代理最高分享角色上限（最高 editor；关闭可编辑时为 viewer；非创建者绝不允许 manager）。 */
  setWorkspaceAgentShareCap(fn: (workspaceId: string) => 'viewer' | 'editor') {
    this.agentShareCap = fn
    this.scans.clear()
    this.notifyInvalidators()
  }

  setWorkspaceAgentShareCapAsync(fn: (workspaceId: string) => Promise<'viewer' | 'editor'>) {
    this.agentShareCapAsync = fn
  }

  /** 授权表变了之后通知列表清掉可见行缓存。grant / revoke 都走这里。 */
  onInvalidate(fn: (scope?: AuthorizationInvalidationScope) => void) {
    this.invalidators.add(fn)
    return () => {
      this.invalidators.delete(fn)
    }
  }

  /**
   * 本地策略 / 授权写入钩子：与 onInvalidate 不同，即使调用方传入 `skipInvalidate`（延后统一广播）
   * 也会同步触发，供进程内读缓存（如批量任务的集合策略作用域缓存）立即失效。
   */
  onLocalWrite(fn: (workspaceId?: string, collection?: string) => void) {
    this.localWriteListeners.add(fn)
    return () => {
      this.localWriteListeners.delete(fn)
    }
  }

  private notifyLocalWrite(workspaceId?: string, collection?: string) {
    for (const fn of this.localWriteListeners) {
      try {
        fn(workspaceId, collection)
      } catch {
        /* listener failure must never break authorization writes */
      }
    }
  }

  /**
   * 在单个 SQLite 写事务内执行若干条写语句（已处于 runBatch / 外层事务时直接复用），
   * 把 autocommit 下的 N 次 fsync 合并为 1 次。
   */
  private runInWriteTx<T>(fn: () => T): T {
    if (this.batchInvalidateDepth > 0 || Boolean((this.db as unknown as { isTransaction?: boolean }).isTransaction)) {
      return fn()
    }
    try {
      this.db.exec('BEGIN IMMEDIATE')
    } catch (error) {
      if (/within a transaction/i.test(String(error))) return fn()
      throw error
    }
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw error
    }
  }

  /**
   * 批量写入授权策略（如批量创建记录）：合并在单个 SQLite 事务中执行，并把同 (workspaceId, collection)
   * 的失效通知折叠为结束时的一次范围失效，避免每条记录重复广播和清空缓存。
   */
  runBatch<T>(fn: () => T): T {
    let startedTx = false
    this.batchInvalidateDepth += 1
    try {
      this.db.exec('BEGIN IMMEDIATE')
      startedTx = true
    } catch (error) {
      if (!/within a transaction/i.test(String(error))) {
        this.batchInvalidateDepth -= 1
        throw error
      }
    }
    try {
      const result = fn()
      if (startedTx) this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (startedTx) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          /* ignore */
        }
        this.pendingBatchInvalidations.clear()
        this.clearLocalCaches()
        this.notifyInvalidators()
      }
      throw error
    } finally {
      this.batchInvalidateDepth -= 1
      if (this.batchInvalidateDepth === 0 && this.pendingBatchInvalidations.size > 0) {
        const pending = [...this.pendingBatchInvalidations.values()]
        this.pendingBatchInvalidations.clear()
        for (const scope of pending) {
          this.notifyInvalidators(scope)
        }
      }
    }
  }

  invalidate(workspaceId: string, collection: string, recordId?: string) {
    this.dropScans(workspaceId, collection, recordId)
  }

  invalidateWorkspace(workspaceId: string) {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) {
      this.invalidateAll()
      return
    }
    this.evictWorkspaceCaches(ws)
    this.notifyInvalidators({ workspaceId: ws })
  }

  invalidateAll() {
    this.clearLocalCaches()
    this.notifyInvalidators()
  }

  currentActor(): AuthenticatedActor | null {
    return resolveCurrentActor(this.activeWorkspaceFor)
  }

  /** 注册 `/workspace-members` 管理员锁定视图匹配器（动态组），结果按 (ws, viewId, accountId) 缓存。 */
  setMemberViewMatcher(matcher: MemberViewMatcher) {
    this.memberViewMatcher = matcher
    this.memberViewMatchCache.clear()
  }

  /** 注册异步 `/workspace-members` 管理员锁定视图匹配器（PG / SqlDriverPort 路径使用，避免同步 SQLite）。 */
  setMemberViewMatcherAsync(matcher: MemberViewMatcherAsync) {
    this.memberViewMatcherAsync = matcher
    this.memberViewMatchCache.clear()
  }

  /** 注册 `/workspace-members` 锁定视图校验器，防止对非锁定视图建立动态授权。 */
  setMemberViewLockChecker(checker: MemberViewLockChecker) {
    this.memberViewLockChecker = checker
  }

  /** 注册异步 `/workspace-members` 锁定视图校验器（确保 PG 视图水合后再校验）。 */
  setMemberViewLockCheckerAsync(checker: MemberViewLockCheckerAsync) {
    this.memberViewLockCheckerAsync = checker
  }

  isLockedMemberView(workspaceId: string, viewId: string): boolean {
    if (!this.memberViewLockChecker) return false
    return this.memberViewLockChecker(workspaceId, viewId)
  }

  async isLockedMemberViewAsync(workspaceId: string, viewId: string): Promise<boolean> {
    if (this.memberViewLockCheckerAsync) {
      return Boolean(await this.memberViewLockCheckerAsync(workspaceId, viewId))
    }
    return this.isLockedMemberView(workspaceId, viewId)
  }

  matchesMemberView(workspaceId: string, viewId: string, accountId: string): boolean {
    if (!this.memberViewMatcher || !workspaceId || !viewId || !accountId) return false
    const key = `${workspaceId}\t${viewId}\t${accountId}`
    const cached = this.memberViewMatchCache.get(key)
    if (cached !== undefined) return cached
    const matched = Boolean(this.memberViewMatcher(workspaceId, viewId, accountId))
    setBoundedAuthz(this.memberViewMatchCache, key, matched, 4096)
    return matched
  }

  async matchesMemberViewAsync(workspaceId: string, viewId: string, accountId: string): Promise<boolean> {
    if (!workspaceId || !viewId || !accountId) return false
    if (!this.memberViewMatcherAsync && !this.memberViewMatcher) return false
    const key = `${workspaceId}\t${viewId}\t${accountId}`
    const cached = this.memberViewMatchCache.get(key)
    if (cached !== undefined) return cached
    const matched = this.memberViewMatcherAsync
      ? Boolean(await this.memberViewMatcherAsync(workspaceId, viewId, accountId))
      : Boolean(this.memberViewMatcher!(workspaceId, viewId, accountId))
    setBoundedAuthz(this.memberViewMatchCache, key, matched, 4096)
    return matched
  }

  /** 为 Agent / MCP / 外链声明能力边界（Scope），运行时与触发者权限取交集。 */
  setActorScope(
    workspaceId: string,
    actorType: 'agent' | 'mcp' | 'public-link',
    actorId: string,
    issuerId: string,
    scope: ActorScopeRule,
    now = Date.now(),
  ) {
    setActorScopeRow(this.db, workspaceId, actorType, actorId, issuerId, scope, now)
    this.invalidateWorkspace(workspaceId)
  }

  getActorScope(
    workspaceId: string,
    actorType: 'agent' | 'mcp' | 'public-link',
    actorId: string,
  ): (ActorScopeRule & { issuerId: string }) | null {
    return getActorScopeRow(this.db, workspaceId, actorType, actorId)
  }

  revokeActorScope(workspaceId: string, actorType: 'agent' | 'mcp' | 'public-link', actorId: string, now = Date.now()) {
    revokeActorScopeRow(this.db, workspaceId, actorType, actorId, now)
    this.invalidateWorkspace(workspaceId)
  }

  revokeActorScopesByIssuer(workspaceId: string, issuerId: string, now = Date.now()) {
    revokeActorScopesByIssuerRow(this.db, workspaceId, issuerId, now)
    this.invalidateWorkspace(workspaceId)
  }

  /** 列表扫描前把这一张表的策略/授权一次读进内存，避免每行一次 SQLite。 */
  preloadCollection(workspaceId: string, collection: string, accountId = currentAccountId()) {
    if (!workspaceId || !collection || !accountId) return
    const key = collectionScanKey(workspaceId, collection, accountId)
    const hit = this.scans.get(key)
    if (hit) {
      hit.refs += 1
      return
    }
    this.scans.set(
      key,
      createLazyCollectionScan(this.db, workspaceId, collection, accountId, {
        matchesMemberView: (ws, viewId, acc) => this.matchesMemberView(ws, viewId, acc),
        matchesChannel: (ws, chId, acc) => this.matchesChannel(ws, chId, acc),
        getMembershipPair: (acc, ws) => this.membershipPair(acc, ws),
      }),
    )
  }

  releaseCollection(workspaceId: string, collection: string, accountId = currentAccountId()) {
    if (!workspaceId || !collection || !accountId) return
    const key = collectionScanKey(workspaceId, collection, accountId)
    const hit = this.scans.get(key)
    if (!hit) return
    hit.refs -= 1
    if (hit.refs <= 0) this.scans.delete(key)
  }

  authorize(actor: Actor | null, action: Action, resource: ResourceRef): Decision {
    if (!actor || actor.type === 'public-link') return { allowed: false, reason: 'UNAUTHENTICATED' }
    if (actor.workspaceId !== resource.workspaceId) return { allowed: false, reason: 'WRONG_WORKSPACE' }

    // Agent / MCP 代理边界：有效权限 = Eval(delegatedBy) ∩ Eval(invokerId) ∩ Scope(actor)
    if (actor.type === 'agent' || actor.type === 'mcp') {
      return evaluateDelegatedActor(actor, action, resource, {
        authorize: (a, act, res) => this.authorize(a, act, res),
        getActorScope: (ws, t, id) => this.getActorScope(ws, t, id),
        effectiveAccessMode: (res) => this.effectiveAccessMode(res),
      })
    }

    return evaluateAccountAuthorization(actor, action, resource, this.policyEvalDeps())
  }

  authorizeCurrent(action: Action, resource: ResourceRef) {
    return this.authorize(this.currentActor(), action, resource)
  }

  requireCurrent(action: Action, resource: ResourceRef) {
    const decision = this.authorizeCurrent(action, resource)
    if (!decision.allowed) throw new Error(`permission denied: ${decision.reason}`)
    return decision
  }

  filterCurrent<T>(action: Action, resources: Array<{ resource: ResourceRef; value: T }>) {
    const actor = this.currentActor()
    return resources.filter(({ resource }) => this.authorize(actor, action, resource).allowed).map(({ value }) => value)
  }

  /** 解析记录在继承链上的有效通用访问模式（'members' 或 'private'）。 */
  effectiveAccessMode(
    resource: RecordResourceRef,
    visited = new Set<string>(),
    depth = 0,
  ): 'members' | 'private' {
    return computeEffectiveAccessMode(resource, (res) => this.policy(res), visited, depth)
  }

  attach(
    actor: Actor,
    resource: RecordResourceRef,
    input: ResourcePolicyInput = {},
    now = Date.now(),
    options: { skipInvalidate?: boolean } = {},
  ): boolean {
    const accountId = actor.accountId
    if (!accountId) throw new Error('permission denied: UNAUTHENTICATED')
    // 策略行 + owner 授权行合并为单个写事务；记录已存在时 ON CONFLICT DO NOTHING 不写任何页且跳过失效广播。
    const inserted = this.runInWriteTx(() =>
      insertResourcePolicy(this.db, accountId, resource, input, now)
        ? (upsertRecordGrantRow(this.db, accountId, resource, 'account', accountId, 'owner', now), true)
        : false,
    )
    if (inserted) {
      this.evictPolicyCache(resource.workspaceId, resource.collection, resource.recordId)
      if (!options.skipInvalidate) {
        this.dropScans(resource.workspaceId, resource.collection, resource.recordId)
      } else {
        this.dropScansOnly(resource.workspaceId, resource.collection)
      }
    }
    return inserted
  }

  grant(
    actorId: string,
    resource: RecordResourceRef,
    subjectType: GrantSubjectType,
    subjectId: string,
    role: ResourceRole,
    now = Date.now(),
    options: { skipInvalidate?: boolean } = {},
  ) {
    const active = this.currentActor()
    const actor: Actor =
      active && (active.type === 'agent' || active.type === 'mcp') && active.accountId === actorId
        ? active
        : { type: 'account', accountId: actorId, workspaceId: resource.workspaceId }
    const decision = this.authorize(actor, 'resource:manage-permissions', resource)
    const policy = this.policy(resource)
    const isOwner = Boolean(policy && policy.owner_account_id === actorId)
    if (policy && !decision.allowed) {
      throw new Error('permission denied: INSUFFICIENT_PERMISSION')
    }
    // 原则 1（防自锁）：非创建者不能修改自己在当前记录上的直接授权，避免误降级把自己锁在门外
    if (policy && !isOwner && subjectType === 'account' && subjectId === actorId) {
      throw new Error('permission denied: CANNOT_MODIFY_OWN_GRANT')
    }
    // 原则 2（动态成员视图门禁）：member_view 仅允许引用管理员锁定的 /workspace-members 视图
    if (subjectType === 'member_view' && !this.isLockedMemberView(resource.workspaceId, subjectId)) {
      throw new Error('permission denied: LOCKED_MEMBER_VIEW_REQUIRED')
    }
    // 原则 2b（动态聊天组门禁）：channel 仅允许引用当前空间内可见的非私聊群组
    if (subjectType === 'channel' && !this.isGrantableChannel(resource.workspaceId, subjectId, actorId)) {
      throw new Error('permission denied: INVALID_CHANNEL_SUBJECT')
    }
    // 原则 3（禁止角色放大）：授权人不能授予高于自己有效角色的权限（例如 manager 不能授出 owner）
    if (policy) {
      const actorRole: ResourceRole = decision.allowed ? decision.effectiveRole : 'viewer'
      if (ROLE_RANK[role] > ROLE_RANK[actorRole]) {
        throw new Error('permission denied: CANNOT_EXCEED_OWN_ROLE')
      }
    }
    const changed = upsertRecordGrantRow(this.db, actorId, resource, subjectType, subjectId, role, now)
    if (changed) {
      if (!options.skipInvalidate) {
        this.dropScans(resource.workspaceId, resource.collection, resource.recordId)
      } else {
        this.dropScansOnly(resource.workspaceId, resource.collection)
      }
    }
  }

  /**
   * 切换单条记录的通用访问模式（Notion 正交槽位：'private' 仅受邀 ↔ 'members' 空间全员）。
   * 铁律：修改通用访问模式绝不覆写、绝不清空已有的定向协作者（record_grants）。
   */
  setAccessMode(
    actor: Actor,
    resource: RecordResourceRef,
    accessMode: 'private' | 'members',
    memberDefaultRole?: 'viewer' | 'editor',
    options: { skipInvalidate?: boolean } = {},
  ) {
    if (actor.type === 'public-link' || !actor.accountId) {
      throw new Error('permission denied: UNAUTHENTICATED')
    }
    if (actor.workspaceId !== resource.workspaceId) {
      throw new Error('permission denied: WRONG_WORKSPACE')
    }
    const decision = this.authorize(actor, 'resource:manage-permissions', resource)
    if (!decision.allowed) {
      throw new Error('permission denied: INSUFFICIENT_PERMISSION')
    }
    if (accessMode === 'members' && this.membershipKind(actor.accountId, resource.workspaceId) !== 'member') {
      throw new Error('permission denied: INSUFFICIENT_PERMISSION')
    }
    const policy = this.policy(resource)
    if (!policy) throw new Error('unknown resource')
    const nextDefaultRole: 'viewer' | 'editor' =
      memberDefaultRole ??
      (accessMode === 'members'
        ? (policy.access_mode === 'members' ? policy.member_default_role : 'editor')
        : policy.member_default_role)
    this.db
      .prepare(
        `UPDATE resource_policies
         SET access_mode = ?, member_default_role = ?
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      )
      .run(accessMode, nextDefaultRole, resource.workspaceId, resource.collection, resource.recordId)
    this.evictPolicyCache(resource.workspaceId, resource.collection, resource.recordId)
    if (!options.skipInvalidate) this.dropScans(resource.workspaceId, resource.collection, resource.recordId)
    else this.dropScansOnly(resource.workspaceId, resource.collection)
    return { accessMode, memberDefaultRole: nextDefaultRole }
  }

  move(
    actor: Actor,
    resource: RecordResourceRef,
    parent: RecordResourceRef | null,
    options: { inheritOnExpand?: boolean } = {},
  ) {
    this.validateMove(actor, resource, parent)
    const currentPolicy = this.policy(resource)
    const currentEffective = this.effectiveAccessMode(resource)
    const parentEffective = parent ? this.effectiveAccessMode(parent) : null
    // 将私密记录移入空间全员父级时，默认保持独立 private，避免静默扩大可见范围；
    // 仅调用方显式传 inheritOnExpand: true 时才切换为 inherit。
    const scopeExpanding =
      Boolean(parent) &&
      currentEffective === 'private' &&
      parentEffective === 'members'
    const currentMode = normalizeStoredAccessMode(currentPolicy?.access_mode)
    const nextAccessMode: AccessMode =
      scopeExpanding && options.inheritOnExpand
        ? 'inherit'
        : scopeExpanding && !options.inheritOnExpand
          ? 'private'
          : parent
            ? currentMode
            : currentMode === 'inherit'
              ? currentEffective
              : currentMode
    this.db
      .prepare(
        `UPDATE resource_policies
         SET parent_collection = ?, parent_record_id = ?, access_mode = ?
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      )
      .run(
        parent?.collection ?? '',
        parent?.recordId ?? '',
        nextAccessMode,
        resource.workspaceId,
        resource.collection,
        resource.recordId,
      )
    this.dropScans(resource.workspaceId, resource.collection, resource.recordId)
    if (parent && (parent.workspaceId !== resource.workspaceId || parent.collection !== resource.collection)) {
      this.dropScans(parent.workspaceId, parent.collection, parent.recordId)
    }
    return {
      scopeExpanded: scopeExpanding && Boolean(options.inheritOnExpand),
      preservedPrivate: scopeExpanding && !options.inheritOnExpand,
    }
  }

  validateMove(actor: Actor, resource: RecordResourceRef, parent: RecordResourceRef | null) {
    const source = this.authorize(actor, 'resource:move', resource)
    if (!source.allowed) throw new Error(`permission denied: ${source.reason}`)
    if (parent) {
      const target = this.authorize(actor, 'resource:create-child', parent)
      if (!target.allowed) throw new Error(`permission denied: ${target.reason}`)
      if (parent.workspaceId !== resource.workspaceId) throw new Error('permission denied: WRONG_WORKSPACE')
      let cursor: RecordResourceRef | null = parent
      const seen = new Set<string>()
      while (cursor) {
        const key = `${cursor.collection}\t${cursor.recordId}`
        if (key === `${resource.collection}\t${resource.recordId}`) throw new Error('resource parent cycle')
        if (seen.has(key)) throw new Error('resource parent cycle')
        seen.add(key)
        const policy = this.policy(cursor)
        cursor = policy?.parent_record_id
          ? {
              type: 'record',
              workspaceId: cursor.workspaceId,
              collection: policy.parent_collection || cursor.collection,
              recordId: policy.parent_record_id,
            }
          : null
      }
    }
  }

  /** 切换单条记录的父子继承模式（inherit 继承上级 / custom 独立设置，保留 parent_record_id 便于随时切回）。 */
  setInheritanceMode(actor: Actor, resource: RecordResourceRef, mode: 'inherit' | 'custom') {
    if (actor.type === 'public-link' || !actor.accountId) throw new Error('permission denied: UNAUTHENTICATED')
    if (actor.workspaceId !== resource.workspaceId) throw new Error('permission denied: WRONG_WORKSPACE')
    const decision = this.authorize(actor, 'resource:manage-permissions', resource)
    if (!decision.allowed) {
      throw new Error('permission denied: INSUFFICIENT_PERMISSION')
    }
    const policy = this.policy(resource)
    if (!policy) throw new Error('unknown resource')
    if (mode === 'inherit') {
      if (!policy.parent_record_id) throw new Error('这条内容没有上级记录')
      this.db
        .prepare(
          `UPDATE resource_policies
           SET access_mode = 'inherit'
           WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
        )
        .run(resource.workspaceId, resource.collection, resource.recordId)
    } else {
      const effectiveMode = this.effectiveAccessMode(resource)
      this.db
        .prepare(
          `UPDATE resource_policies
           SET access_mode = CASE WHEN access_mode = 'inherit' THEN ? ELSE access_mode END
           WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
        )
        .run(effectiveMode, resource.workspaceId, resource.collection, resource.recordId)
    }
    this.dropScans(resource.workspaceId, resource.collection, resource.recordId)
  }

  /**
   * 系统级清理：当父记录被彻底删除（purge）后，将所有仍指向它的幸存子记录脱钩：
   * 继承模式先固化为当前生效的 access_mode，再清空 parent_collection / parent_record_id，
   * 避免留下悬空外键且不越权修改子记录归属。
   */
  detachPurgedParents(workspaceId: string, parentCollection: string, parentRecordIds: string[]): number {
    return detachPurgedParentRows(
      this.db,
      workspaceId,
      parentCollection,
      parentRecordIds,
      (res) => this.effectiveAccessMode(res),
      (ws, col) => this.dropScans(ws, col),
    )
  }

  /** 返回记录的父子继承配置与祖先链（从最顶层祖先到直接父级）。 */
  inheritanceInfo(resource: RecordResourceRef) {
    return computeInheritanceInfo(resource, (res) => this.policy(res))
  }

  /** 当前用户在这条记录上的权限是怎么来的（含父子继承逐级展开）。 */
  roleChain(accountId: string, resource: RecordResourceRef) {
    return collectRoleChain(accountId, resource, this.policyEvalDeps(), new Set(), 0, true)
  }

  private workspaceDbResolver?: (workspaceId: string) => SqliteDbHandle
  private workspaceSqlResolver?: (workspaceId: string) => SqlDriverPort

  setWorkspaceDbResolver(resolver: (workspaceId: string) => SqliteDbHandle) {
    this.workspaceDbResolver = resolver
  }

  setWorkspaceSqlResolver(resolver: (workspaceId: string) => SqlDriverPort) {
    this.workspaceSqlResolver = resolver
  }

  /** 动态校验账号当前是否仍在指定群聊中（退群/被移出/群解散或移出空间后立即返回 false）。 */
  matchesChannel(workspaceId: string, channelId: string, accountId: string): boolean {
    if (!workspaceId || !channelId || !accountId) return false
    if (!this.membership(accountId, workspaceId)) return false
    const wsDb = this.workspaceDbResolver?.(workspaceId) ?? this.db
    return matchesChannelRow(this.db, workspaceId, channelId, accountId, wsDb, true)
  }

  /** 校验聊天组是否允许作为动态授权对象：必须同空间、非私聊，且授权人对该群可见（群成员、空间公开群或空间管理员）。 */
  isGrantableChannel(workspaceId: string, channelId: string, actorId: string): boolean {
    const wsDb = this.workspaceDbResolver?.(workspaceId) ?? this.db
    return isGrantableChannelRow(this.db, workspaceId, channelId, actorId, (acc, ws) => this.membership(acc, ws), wsDb)
  }

  membershipKind(accountId: string, workspaceId: string): 'member' | 'external' | 'guest' {
    return this.membershipPair(accountId, workspaceId).kind
  }

  private policyEvalDeps(): PolicyEvalDeps {
    return {
      getPolicy: (res) => this.policy(res),
      getDirectRole: (acc, res) =>
        resolveDirectRole(this.db, this.scans, acc, res, {
          matchesMemberView: (ws, viewId, accountId) => this.matchesMemberView(ws, viewId, accountId),
          matchesChannel: (ws, chId, accountId) => this.matchesChannel(ws, chId, accountId),
        }),
      getMembershipPair: (acc, ws) => this.membershipPair(acc, ws),
      getScan: (ws, col, acc) => lookupScan(this.scans, ws, col, acc),
      agentShareCap: this.agentShareCap,
    }
  }

  private dropScansOnly(workspaceId: string, collection: string) {
    this.notifyLocalWrite(workspaceId, collection)
    for (const [key, scan] of this.scans) {
      if (scan.workspaceId === workspaceId && scan.collection === collection) this.scans.delete(key)
    }
  }

  private dropScans(workspaceId: string, collection: string, recordId?: string) {
    this.dropScansOnly(workspaceId, collection)
    this.evictPolicyCache(workspaceId, collection, recordId)
    const scope: AuthorizationInvalidationScope = {
      workspaceId,
      collection,
      ...(recordId ? { recordId } : {}),
    }
    if (this.batchInvalidateDepth > 0) {
      const batchKey = `${workspaceId}\0${collection}`
      const existing = this.pendingBatchInvalidations.get(batchKey)
      if (!existing) {
        this.pendingBatchInvalidations.set(batchKey, scope)
      } else if (existing.recordId && existing.recordId !== recordId) {
        // Multiple records in the same workspace+collection collapse to collection-level scope
        this.pendingBatchInvalidations.set(batchKey, { workspaceId, collection })
      }
      return
    }
    this.notifyInvalidators(scope)
  }

  private notifyInvalidators(scope?: AuthorizationInvalidationScope) {
    for (const fn of this.invalidators) fn(scope)
  }

  private policy(resource: RecordResourceRef) {
    const scan = findCollectionScan(this.scans, resource.workspaceId, resource.collection)
    if (scan) return scan.policies.get(resource.recordId)
    const cacheKey = `${resource.workspaceId}\0${resource.collection}\0${resource.recordId}`
    if (this.policyCache.has(cacheKey)) {
      this.policyCacheHits += 1
      return this.policyCache.get(cacheKey) ?? undefined
    }
    this.policyCacheMisses += 1
    const row = this.db
      .prepare(
        `SELECT ${POLICY_SELECT} FROM resource_policies
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      )
      .get(resource.workspaceId, resource.collection, resource.recordId) as PolicyRow | undefined
    setBoundedAuthz(this.policyCache, cacheKey, row ?? null, AUTHZ_POLICY_CACHE_MAX_ENTRIES)
    return row
  }

  private membershipPair(accountId: string, workspaceId: string): MembershipPair {
    for (const scan of this.scans.values()) {
      if (scan.hydrated !== false && scan.accountId === accountId && scan.workspaceId === workspaceId) {
        return { role: scan.membership, kind: scan.membershipKind }
      }
    }
    const cacheKey = `${workspaceId}\0${accountId}`
    if (this.membershipCache.has(cacheKey)) {
      this.membershipCacheHits += 1
      return this.membershipCache.get(cacheKey)!
    }
    this.membershipCacheMisses += 1
    const pair = readMemberRow(this.db, accountId, workspaceId)
    setBoundedAuthz(this.membershipCache, cacheKey, pair, AUTHZ_MEMBERSHIP_CACHE_MAX_ENTRIES)
    return pair
  }

  private membership(accountId: string, workspaceId: string): WorkspaceRole | null {
    return this.membershipPair(accountId, workspaceId).role
  }

  // ---------------------------------------------------------------------------
  // Native Async SqlDriverPort RBAC Evaluation & Mutations
  // ---------------------------------------------------------------------------

  /**
   * 异步批量写入授权策略（如批量创建记录）：折叠同 `(workspaceId, collection)` 的失效通知为结束时的一次范围失效，
   * 统一走异步 `SqlDriverPort` 事务。
   */
  async runBatchAsync<T>(fn: () => Promise<T>): Promise<T> {
    this.batchInvalidateDepth += 1
    try {
      return await fn()
    } catch (error) {
      if (this.batchInvalidateDepth === 1) {
        this.pendingBatchInvalidations.clear()
        this.clearLocalCaches()
        this.notifyInvalidators()
      }
      throw error
    } finally {
      this.batchInvalidateDepth -= 1
      if (this.batchInvalidateDepth === 0 && this.pendingBatchInvalidations.size > 0) {
        const pending = [...this.pendingBatchInvalidations.values()]
        this.pendingBatchInvalidations.clear()
        for (const scope of pending) {
          this.notifyInvalidators(scope)
        }
      }
    }
  }

  currentActorAsync(): Promise<AuthenticatedActor | null> {
    return resolveCurrentActorAsync(this.activeWorkspaceForAsync)
  }

  async setActorScopeAsync(
    workspaceId: string,
    actorType: 'agent' | 'mcp' | 'public-link',
    actorId: string,
    issuerId: string,
    scope: ActorScopeRule,
    now = Date.now(),
    tx?: SqlTx,
  ): Promise<void> {
    await setActorScopeRowAsync(tx ?? this.sql, workspaceId, actorType, actorId, issuerId, scope, now)
    this.invalidateWorkspace(workspaceId)
  }

  getActorScopeAsync(
    workspaceId: string,
    actorType: 'agent' | 'mcp' | 'public-link',
    actorId: string,
  ): Promise<(ActorScopeRule & { issuerId: string }) | null> {
    return getActorScopeRowAsync(this.sql, workspaceId, actorType, actorId)
  }

  async revokeActorScopeAsync(
    workspaceId: string,
    actorType: 'agent' | 'mcp' | 'public-link',
    actorId: string,
    now = Date.now(),
    tx?: SqlTx,
  ): Promise<void> {
    await revokeActorScopeRowAsync(tx ?? this.sql, workspaceId, actorType, actorId, now)
    this.invalidateWorkspace(workspaceId)
  }

  async revokeActorScopesByIssuerAsync(
    workspaceId: string,
    issuerId: string,
    now = Date.now(),
    tx?: SqlTx,
  ): Promise<void> {
    await revokeActorScopesByIssuerRowAsync(tx ?? this.sql, workspaceId, issuerId, now)
    this.invalidateWorkspace(workspaceId)
  }

  async preloadCollectionAsync(
    workspaceId: string,
    collection: string,
    accountId = currentAccountId(),
  ): Promise<void> {
    if (!workspaceId || !collection || !accountId) return
    const key = collectionScanKey(workspaceId, collection, accountId)
    const hit = this.scans.get(key)
    if (hit && hit.hydrated !== false) {
      hit.refs += 1
      return
    }
    const loaded = await loadCollectionScanAsync(this.sql, workspaceId, collection, accountId, {
      matchesMemberViewAsync: (ws, viewId, acc) => this.matchesMemberViewAsync(ws, viewId, acc),
      matchesChannelAsync: (ws, chId, acc) => this.matchesChannelAsync(ws, chId, acc),
      getMembershipPairAsync: (acc, ws) => this.membershipPairAsync(acc, ws),
    })
    if (hit) {
      loaded.refs = hit.refs + 1
    }
    this.scans.set(key, loaded)
  }

  async authorizeAsync(actor: Actor | null, action: Action, resource: ResourceRef): Promise<Decision> {
    if (!actor || actor.type === 'public-link') return { allowed: false, reason: 'UNAUTHENTICATED' }
    if (actor.workspaceId !== resource.workspaceId) return { allowed: false, reason: 'WRONG_WORKSPACE' }

    if (actor.type === 'agent' || actor.type === 'mcp') {
      return evaluateDelegatedActorAsync(actor, action, resource, {
        authorizeAsync: (a, act, res) => this.authorizeAsync(a, act, res),
        getActorScopeAsync: (ws, t, id) => this.getActorScopeAsync(ws, t, id),
        effectiveAccessModeAsync: (res) => this.effectiveAccessModeAsync(res),
      })
    }

    return evaluateAccountAuthorizationAsync(actor, action, resource, this.policyEvalDepsAsync())
  }

  async authorizeCurrentAsync(action: Action, resource: ResourceRef): Promise<Decision> {
    return this.authorizeAsync(await this.currentActorAsync(), action, resource)
  }

  async requireCurrentAsync(action: Action, resource: ResourceRef): Promise<Decision> {
    const decision = await this.authorizeCurrentAsync(action, resource)
    if (!decision.allowed) throw new Error(`permission denied: ${decision.reason}`)
    return decision
  }

  effectiveAccessModeAsync(
    resource: RecordResourceRef,
    visited = new Set<string>(),
    depth = 0,
  ): Promise<'members' | 'private'> {
    return computeEffectiveAccessModeAsync(resource, (res) => this.policyAsync(res), visited, depth)
  }

  async attachAsync(
    actor: Actor,
    resource: RecordResourceRef,
    input: ResourcePolicyInput = {},
    now = Date.now(),
    options: { skipInvalidate?: boolean; tx?: SqlTx } = {},
  ): Promise<boolean> {
    const accountId = actor.accountId
    if (!accountId) throw new Error('permission denied: UNAUTHENTICATED')
    const write = async (conn: SqlDriverPort | SqlTx): Promise<boolean> => {
      if (await insertResourcePolicyAsync(conn, accountId, resource, input, now)) {
        await upsertRecordGrantRowAsync(conn, accountId, resource, 'account', accountId, 'owner', now)
        return true
      }
      return false
    }
    const inserted = options.tx ? await write(options.tx) : await this.sql.transaction(write)
    if (inserted) {
      this.evictPolicyCache(resource.workspaceId, resource.collection, resource.recordId)
      if (!options.skipInvalidate) {
        this.dropScans(resource.workspaceId, resource.collection, resource.recordId)
      } else {
        this.dropScansOnly(resource.workspaceId, resource.collection)
      }
    }
    return inserted
  }

  async grantAsync(
    actorId: string,
    resource: RecordResourceRef,
    subjectType: GrantSubjectType,
    subjectId: string,
    role: ResourceRole,
    now = Date.now(),
    options: { skipInvalidate?: boolean; tx?: SqlTx } = {},
  ): Promise<void> {
    const active = await this.currentActorAsync()
    const actor: Actor =
      active && (active.type === 'agent' || active.type === 'mcp') && active.accountId === actorId
        ? active
        : { type: 'account', accountId: actorId, workspaceId: resource.workspaceId }
    const [decision, policy] = await Promise.all([
      this.authorizeAsync(actor, 'resource:manage-permissions', resource),
      this.policyAsync(resource),
    ])
    const isOwner = Boolean(policy && policy.owner_account_id === actorId)
    if (policy && !decision.allowed) {
      throw new Error('permission denied: INSUFFICIENT_PERMISSION')
    }
    if (policy && !isOwner && subjectType === 'account' && subjectId === actorId) {
      throw new Error('permission denied: CANNOT_MODIFY_OWN_GRANT')
    }
    if (subjectType === 'member_view' && !(await this.isLockedMemberViewAsync(resource.workspaceId, subjectId))) {
      throw new Error('permission denied: LOCKED_MEMBER_VIEW_REQUIRED')
    }
    if (subjectType === 'channel' && !(await this.isGrantableChannelAsync(resource.workspaceId, subjectId, actorId))) {
      throw new Error('permission denied: INVALID_CHANNEL_SUBJECT')
    }
    if (policy) {
      const actorRole: ResourceRole = decision.allowed ? decision.effectiveRole : 'viewer'
      if (ROLE_RANK[role] > ROLE_RANK[actorRole]) {
        throw new Error('permission denied: CANNOT_EXCEED_OWN_ROLE')
      }
    }
    const changed = await upsertRecordGrantRowAsync(
      options.tx ?? this.sql,
      actorId,
      resource,
      subjectType,
      subjectId,
      role,
      now,
    )
    if (changed) {
      if (!options.skipInvalidate) {
        this.dropScans(resource.workspaceId, resource.collection, resource.recordId)
      } else {
        this.dropScansOnly(resource.workspaceId, resource.collection)
      }
    }
  }

  async setAccessModeAsync(
    actor: Actor,
    resource: RecordResourceRef,
    accessMode: 'private' | 'members',
    memberDefaultRole?: 'viewer' | 'editor',
    options: { skipInvalidate?: boolean; tx?: SqlTx } = {},
  ): Promise<{ accessMode: 'private' | 'members'; memberDefaultRole: 'viewer' | 'editor' }> {
    if (actor.type === 'public-link' || !actor.accountId) {
      throw new Error('permission denied: UNAUTHENTICATED')
    }
    if (actor.workspaceId !== resource.workspaceId) {
      throw new Error('permission denied: WRONG_WORKSPACE')
    }
    const decision = await this.authorizeAsync(actor, 'resource:manage-permissions', resource)
    if (!decision.allowed) {
      throw new Error('permission denied: INSUFFICIENT_PERMISSION')
    }
    if (accessMode === 'members' && (await this.membershipKindAsync(actor.accountId, resource.workspaceId)) !== 'member') {
      throw new Error('permission denied: INSUFFICIENT_PERMISSION')
    }
    const policy = await this.policyAsync(resource)
    if (!policy) throw new Error('unknown resource')
    const nextDefaultRole: 'viewer' | 'editor' =
      memberDefaultRole ??
      (accessMode === 'members'
        ? (policy.access_mode === 'members' ? policy.member_default_role : 'editor')
        : policy.member_default_role)
    await (options.tx ?? this.sql).execute(
      `UPDATE resource_policies
       SET access_mode = ?, member_default_role = ?
       WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      [accessMode, nextDefaultRole, resource.workspaceId, resource.collection, resource.recordId],
    )
    this.evictPolicyCache(resource.workspaceId, resource.collection, resource.recordId)
    if (!options.skipInvalidate) this.dropScans(resource.workspaceId, resource.collection, resource.recordId)
    else this.dropScansOnly(resource.workspaceId, resource.collection)
    return { accessMode, memberDefaultRole: nextDefaultRole }
  }

  async validateMoveAsync(actor: Actor, resource: RecordResourceRef, parent: RecordResourceRef | null): Promise<void> {
    const source = await this.authorizeAsync(actor, 'resource:move', resource)
    if (!source.allowed) throw new Error(`permission denied: ${source.reason}`)
    if (parent) {
      const target = await this.authorizeAsync(actor, 'resource:create-child', parent)
      if (!target.allowed) throw new Error(`permission denied: ${target.reason}`)
      if (parent.workspaceId !== resource.workspaceId) throw new Error('permission denied: WRONG_WORKSPACE')
      let cursor: RecordResourceRef | null = parent
      const seen = new Set<string>()
      while (cursor) {
        const key = `${cursor.collection}\t${cursor.recordId}`
        if (key === `${resource.collection}\t${resource.recordId}`) throw new Error('resource parent cycle')
        if (seen.has(key)) throw new Error('resource parent cycle')
        seen.add(key)
        const policy = await this.policyAsync(cursor)
        cursor = policy?.parent_record_id
          ? {
              type: 'record',
              workspaceId: cursor.workspaceId,
              collection: policy.parent_collection || cursor.collection,
              recordId: policy.parent_record_id,
            }
          : null
      }
    }
  }

  async moveAsync(
    actor: Actor,
    resource: RecordResourceRef,
    parent: RecordResourceRef | null,
    options: { inheritOnExpand?: boolean } = {},
  ) {
    await this.validateMoveAsync(actor, resource, parent)
    const currentPolicy = await this.policyAsync(resource)
    const currentEffective = await this.effectiveAccessModeAsync(resource)
    const parentEffective = parent ? await this.effectiveAccessModeAsync(parent) : null
    const scopeExpanding = Boolean(parent) && currentEffective === 'private' && parentEffective === 'members'
    const currentMode = normalizeStoredAccessMode(currentPolicy?.access_mode)
    const nextAccessMode: AccessMode =
      scopeExpanding && options.inheritOnExpand
        ? 'inherit'
        : scopeExpanding && !options.inheritOnExpand
          ? 'private'
          : parent
            ? currentMode
            : currentMode === 'inherit'
              ? currentEffective
              : currentMode
    await this.sql.execute(
      `UPDATE resource_policies
       SET parent_collection = ?, parent_record_id = ?, access_mode = ?
       WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      [
        parent?.collection ?? '',
        parent?.recordId ?? '',
        nextAccessMode,
        resource.workspaceId,
        resource.collection,
        resource.recordId,
      ],
    )
    this.dropScans(resource.workspaceId, resource.collection, resource.recordId)
    if (parent && (parent.workspaceId !== resource.workspaceId || parent.collection !== resource.collection)) {
      this.dropScans(parent.workspaceId, parent.collection, parent.recordId)
    }
    return {
      scopeExpanded: scopeExpanding && Boolean(options.inheritOnExpand),
      preservedPrivate: scopeExpanding && !options.inheritOnExpand,
    }
  }

  async setInheritanceModeAsync(
    actor: Actor,
    resource: RecordResourceRef,
    mode: 'inherit' | 'custom',
  ): Promise<void> {
    if (actor.type === 'public-link' || !actor.accountId) throw new Error('permission denied: UNAUTHENTICATED')
    if (actor.workspaceId !== resource.workspaceId) throw new Error('permission denied: WRONG_WORKSPACE')
    const decision = await this.authorizeAsync(actor, 'resource:manage-permissions', resource)
    if (!decision.allowed) {
      throw new Error('permission denied: INSUFFICIENT_PERMISSION')
    }
    const policy = await this.policyAsync(resource)
    if (!policy) throw new Error('unknown resource')
    if (mode === 'inherit') {
      if (!policy.parent_record_id) throw new Error('这条内容没有上级记录')
      await this.sql.execute(
        `UPDATE resource_policies
         SET access_mode = 'inherit'
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
        [resource.workspaceId, resource.collection, resource.recordId],
      )
    } else {
      const effectiveMode = await this.effectiveAccessModeAsync(resource)
      await this.sql.execute(
        `UPDATE resource_policies
         SET access_mode = CASE WHEN access_mode = 'inherit' THEN ? ELSE access_mode END
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
        [effectiveMode, resource.workspaceId, resource.collection, resource.recordId],
      )
    }
    this.dropScans(resource.workspaceId, resource.collection, resource.recordId)
  }

  detachPurgedParentsAsync(workspaceId: string, parentCollection: string, parentRecordIds: string[]): Promise<number> {
    return detachPurgedParentRowsAsync(
      this.sql,
      workspaceId,
      parentCollection,
      parentRecordIds,
      (res) => this.effectiveAccessModeAsync(res),
      (ws, col) => this.dropScans(ws, col),
    )
  }

  inheritanceInfoAsync(resource: RecordResourceRef) {
    return computeInheritanceInfoAsync(resource, (res) => this.policyAsync(res))
  }

  roleChainAsync(accountId: string, resource: RecordResourceRef) {
    return collectRoleChainAsync(accountId, resource, this.policyEvalDepsAsync(), new Set(), 0, true)
  }

  async matchesChannelAsync(workspaceId: string, channelId: string, accountId: string): Promise<boolean> {
    if (!workspaceId || !channelId || !accountId) return false
    if (!(await this.membershipAsync(accountId, workspaceId))) return false
    const wsSql = this.workspaceSqlResolver?.(workspaceId) ?? this.sql.forWorkspace(workspaceId)
    return matchesChannelRowAsync(this.sql, workspaceId, channelId, accountId, wsSql, true)
  }

  async isGrantableChannelAsync(workspaceId: string, channelId: string, actorId: string): Promise<boolean> {
    const wsSql = this.workspaceSqlResolver?.(workspaceId) ?? this.sql.forWorkspace(workspaceId)
    return isGrantableChannelRowAsync(
      this.sql,
      workspaceId,
      channelId,
      actorId,
      (acc, ws) => this.membershipAsync(acc, ws),
      wsSql,
    )
  }

  async membershipKindAsync(accountId: string, workspaceId: string): Promise<'member' | 'external' | 'guest'> {
    return (await this.membershipPairAsync(accountId, workspaceId)).kind
  }

  private policyEvalDepsAsync(): PolicyEvalDepsAsync {
    return {
      getPolicyAsync: (res) => this.policyAsync(res),
      getDirectRoleAsync: (acc, res) =>
        resolveDirectRoleAsync(this.sql, this.scans, acc, res, {
          matchesMemberViewAsync: (ws, viewId, accountId) => this.matchesMemberViewAsync(ws, viewId, accountId),
          matchesChannelAsync: (ws, chId, accountId) => this.matchesChannelAsync(ws, chId, accountId),
        }),
      getMembershipPairAsync: (acc, ws) => this.membershipPairAsync(acc, ws),
      getScanIfHydrated: (ws, col, acc) => {
        const scan = this.scans.get(collectionScanKey(ws, col, acc))
        return scan && scan.hydrated !== false ? scan : undefined
      },
      agentShareCapAsync: this.agentShareCapAsync ?? (this.agentShareCap ? async (ws) => this.agentShareCap!(ws) : undefined),
    }
  }

  private async policyAsync(resource: RecordResourceRef): Promise<PolicyRow | undefined> {
    for (const scan of this.scans.values()) {
      if (scan.hydrated !== false && scan.workspaceId === resource.workspaceId && scan.collection === resource.collection) {
        return scan.policies.get(resource.recordId)
      }
    }
    const cacheKey = `${resource.workspaceId}\0${resource.collection}\0${resource.recordId}`
    if (this.policyCache.has(cacheKey)) {
      this.policyCacheHits += 1
      return this.policyCache.get(cacheKey) ?? undefined
    }
    this.policyCacheMisses += 1
    const row = await this.sql.queryOne<PolicyRow>(
      `SELECT ${POLICY_SELECT} FROM resource_policies
       WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      [resource.workspaceId, resource.collection, resource.recordId],
    )
    setBoundedAuthz(this.policyCache, cacheKey, row ?? null, AUTHZ_POLICY_CACHE_MAX_ENTRIES)
    return row ?? undefined
  }

  private async membershipPairAsync(accountId: string, workspaceId: string): Promise<MembershipPair> {
    for (const scan of this.scans.values()) {
      if (scan.hydrated !== false && scan.accountId === accountId && scan.workspaceId === workspaceId) {
        return { role: scan.membership, kind: scan.membershipKind }
      }
    }
    const cacheKey = `${workspaceId}\0${accountId}`
    if (this.membershipCache.has(cacheKey)) {
      this.membershipCacheHits += 1
      return this.membershipCache.get(cacheKey)!
    }
    this.membershipCacheMisses += 1
    const pair = await readMemberRowAsync(this.sql, accountId, workspaceId)
    setBoundedAuthz(this.membershipCache, cacheKey, pair, AUTHZ_MEMBERSHIP_CACHE_MAX_ENTRIES)
    return pair
  }

  private async membershipAsync(accountId: string, workspaceId: string): Promise<WorkspaceRole | null> {
    return (await this.membershipPairAsync(accountId, workspaceId)).role
  }
}
