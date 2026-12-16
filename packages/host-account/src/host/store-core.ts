import { createHash } from 'node:crypto'
import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { ResourceActivationStore } from '@biu/host-storage/activation'
import { AuthorizationService, type ResourceRole, type WorkspaceRole } from './authorization.ts'
import { agentShareRoleCeiling, type WorkspacePermissionPolicy } from './workspace-permissions.ts'
import type { PresenceRow } from './store-types.ts'
import {
  HOT_CACHE_MAX_ENTRIES,
  type CachedAccountBasic,
  type CachedMemberDisplay,
  type CachedTokenAuth,
  type CollectionPolicySummary,
  type PolicyWorkspacesState,
  type PresenceEntry,
  type RecordActivityInput,
} from './store-core/types.ts'
import { ensureReadyTablesAndRootAsync, wrapAmbientTxDriver } from './store-core/ambient-tx-driver.ts'
import { PolicyReadScopeManager } from './store-core/policy-read-scope.ts'
import * as cacheOps from './store-core/cache-invalidation.ts'
import * as memberOps from './store-core/account-members.ts'
import * as wsStateOps from './store-core/workspace-state.ts'
import { ActivityLogBuffer } from './store-core/activity-log.ts'
import * as presenceOps from './store-core/presence.ts'

export {
  COLLECTION_POLICY_CACHE_MAX_ENTRIES,
  HOT_CACHE_MAX_ENTRIES,
  MAX_PRESENCE_PER_WORKSPACE,
  MAX_PRESENCE_WORKSPACES,
  RECORD_POLICY_CACHE_MAX_ENTRIES,
  TOKEN_AUTH_CACHE_MAX_ENTRIES,
  TOKEN_AUTH_CACHE_TTL_MS,
  setBounded,
  type CacheStatsSnapshot,
  type CachedAccountBasic,
  type CachedMemberDisplay,
  type CachedTokenAuth,
  type CollectionPolicySummary,
  type PresenceEntry,
} from './store-core/types.ts'

export class StoreCore {
  readonly sql: SqlDriverPort
  readonly isPostgres: boolean
  readonly authorization: AuthorizationService
  readonly activations: ResourceActivationStore
  private readyPromise: Promise<void> = Promise.resolve()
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
  policyWorkspacesState: PolicyWorkspacesState = null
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
  private backgroundContextRunner: (<T>(label: string, fn: () => T) => T) | null = null
  private readonly policyReadScopes = new PolicyReadScopeManager()
  private readonly activityLog: ActivityLogBuffer

  constructor(sqlDriver: SqlDriverPort) {
    this.sql = wrapAmbientTxDriver(sqlDriver)
    this.isPostgres = this.sql.dialect === 'postgres'
    this.activations = new ResourceActivationStore(this.sql)
    this.activityLog = new ActivityLogBuffer(this)
    this.authorization = new AuthorizationService(this.sql, async (accountId) => {
      const requested = currentRequestWorkspaceId()
      if (requested && (await this.isMemberAsync(accountId, requested))) return requested
      return this.accountActiveWorkspaceAsync(accountId)
    })
    this.authorization.setWorkspaceSqlResolver((wsId) => this.workspaceSql(wsId))
    this.authorization.onLocalWrite((workspaceId, collection) => {
      this.invalidatePolicyReadScopes(workspaceId, collection)
    })
    this.authorization.onInvalidate((scope) => {
      cacheOps.handleAuthorizationInvalidate(this, scope)
    })
    this.readyPromise = ensureReadyTablesAndRootAsync(this.sql, this.isPostgres).catch(() => undefined)
    this.authorization.setWorkspaceAgentShareCapAsync(async (wsId) =>
      agentShareRoleCeiling(await this.workspacePermissionPolicyAsync(wsId)),
    )
  }

  // --- Policy read scope & background runner ---
  runWithPolicyReadScope<T>(fn: () => T): T {
    return this.policyReadScopes.runWithPolicyReadScope(fn)
  }
  hasPolicyReadScope(): boolean {
    return this.policyReadScopes.hasPolicyReadScope()
  }
  collectionPolicySummariesAsync(workspaceId: string, collection: string): Promise<CollectionPolicySummary[]> {
    return this.policyReadScopes.collectionPolicySummariesAsync(this.sql, workspaceId, collection)
  }
  peekScopedCollectionPolicies(workspaceId: string, collection: string): CollectionPolicySummary[] | undefined {
    return this.policyReadScopes.peekScopedCollectionPolicies(workspaceId, collection)
  }
  invalidatePolicyReadScopes(workspaceId?: string, collection?: string) {
    this.policyReadScopes.invalidatePolicyReadScopes(workspaceId, collection)
  }
  setBackgroundContextRunner(runner: (<T>(label: string, fn: () => T) => T) | null): void {
    this.backgroundContextRunner = runner
  }
  runInBackgroundContext<T>(label: string, fn: () => T): T {
    return this.backgroundContextRunner ? this.backgroundContextRunner(label, fn) : fn()
  }

  // --- Stats, readiness & workspace SQL ---
  getPresenceCacheStats(): { size: number; maxSize: number } {
    return presenceOps.getPresenceCacheStats(this)
  }
  getPermissionPolicyCacheStats(): { size: number; maxSize: number } {
    return { size: this.permissionPolicyCache.size, maxSize: HOT_CACHE_MAX_ENTRIES }
  }
  ensureReadyAsync(): Promise<void> {
    return this.readyPromise
  }
  workspaceSql(workspaceId: string): SqlDriverPort {
    const ws = String(workspaceId ?? '').trim()
    return ws ? this.sql.forWorkspace(ws) : this.sql
  }
  async dropWorkspaceSql(workspaceId: string): Promise<void> {
    const ws = String(workspaceId ?? '').trim()
    if (ws) await this.sql.dropWorkspace(ws)
  }

  // --- Workspace permissions & state ---
  workspacePermissionPolicyAsync(workspaceId: string): Promise<WorkspacePermissionPolicy> {
    return wsStateOps.workspacePermissionPolicyAsync(this, workspaceId)
  }
  isExternalShareAllowedAsync(workspaceId: string, collection: string): Promise<boolean> {
    return wsStateOps.isExternalShareAllowedAsync(this, workspaceId, collection)
  }
  assertExternalShareAllowedAsync(workspaceId: string, collection: string): Promise<void> {
    return wsStateOps.assertExternalShareAllowedAsync(this, workspaceId, collection)
  }
  validateAgentShareRoleAsync(
    workspaceId: string,
    role: ResourceRole,
    collaboratorKind: 'internal' | 'external' | 'guest',
  ): Promise<ResourceRole> {
    return wsStateOps.validateAgentShareRoleAsync(this, workspaceId, role, collaboratorKind)
  }
  getWorkspacePermissionsAsync(actorId: string, workspaceId: string) {
    return wsStateOps.getWorkspacePermissionsAsync(this, actorId, workspaceId)
  }
  updateWorkspacePermissionsAsync(actorId: string, workspaceId: string, patch: unknown, now = Date.now()) {
    return wsStateOps.updateWorkspacePermissionsAsync(this, actorId, workspaceId, patch, now)
  }
  isSuperAdminAsync(accountId?: string | null): Promise<boolean> {
    return wsStateOps.isSuperAdminAsync(this, accountId)
  }
  noteActiveAccount(accountId: string, now = Date.now()) {
    const accId = String(accountId ?? '').trim()
    if (accId) this.lastActiveAccount = { accountId: accId, at: now }
  }
  digestToken(token: string) {
    return createHash('sha256').update(token).digest('hex')
  }
  stateValueAsync(key: string): Promise<string | null> {
    return wsStateOps.stateValueAsync(this, key)
  }
  writeStateAsync(key: string, value: string, tx?: SqlTx): Promise<void> {
    return wsStateOps.writeStateAsync(this, key, value, tx)
  }
  deleteStateAsync(key: string, tx?: SqlTx): Promise<void> {
    return wsStateOps.deleteStateAsync(this, key, tx)
  }
  homeWorkspaceIdAsync(): Promise<string | null> {
    return this.stateValueAsync('home')
  }
  activeWorkspaceIdAsync(): Promise<string | null> {
    return wsStateOps.activeWorkspaceIdAsync(this)
  }
  setActiveAsync(actorId: string, workspaceId: string): Promise<string> {
    return wsStateOps.setActiveAsync(this, actorId, workspaceId)
  }
  accountActiveWorkspaceAsync(accountId: string): Promise<string | null> {
    return wsStateOps.accountActiveWorkspaceAsync(this, accountId)
  }
  getWorkspaceOwnerIdAsync(workspaceId: string): Promise<string | null> {
    return wsStateOps.getWorkspaceOwnerIdAsync(this, workspaceId)
  }
  rememberActiveAsync(accountId: string, workspaceId: string, tx?: SqlTx): Promise<void> {
    return wsStateOps.rememberActiveAsync(this, accountId, workspaceId, tx)
  }
  peekActiveWorkspaceId(): string | null {
    return wsStateOps.peekActiveWorkspaceId(this)
  }
  membershipAsync() {
    return wsStateOps.membershipAsync(this)
  }

  // --- Record policy & cache invalidation ---
  isRecordTakenByOtherWorkspaceAsync(workspaceId: string, collection: string, recordId: string): Promise<boolean> {
    return cacheOps.isRecordTakenByOtherWorkspaceAsync(this, workspaceId, collection, recordId)
  }
  setWorkspaceOwnerCache(workspaceId: string, ownerId: string) {
    cacheOps.setWorkspaceOwnerCache(this, workspaceId, ownerId)
  }
  invalidateWorkspaceOwnerCache(workspaceId?: string) {
    cacheOps.invalidateWorkspaceOwnerCache(this, workspaceId)
  }
  hasKnownRecordPolicy(workspaceId: string, collection: string, recordId: string): boolean {
    return cacheOps.hasKnownRecordPolicy(this, workspaceId, collection, recordId)
  }
  noteRecordPolicyAttached(workspaceId: string, collection: string, recordId: string) {
    cacheOps.noteRecordPolicyAttached(this, workspaceId, collection, recordId)
  }
  noteRecordPolicyKnown(workspaceId: string, collection: string, recordId: string) {
    cacheOps.noteRecordPolicyKnown(this, workspaceId, collection, recordId)
  }
  noteRecordPolicyDetached(workspaceId: string, collection: string, recordId: string) {
    cacheOps.noteRecordPolicyDetached(this, workspaceId, collection, recordId)
  }
  invalidateRecordPolicyCaches() {
    cacheOps.invalidateRecordPolicyCaches(this)
  }
  invalidateRecordPolicyCachesForCollection(workspaceId: string, collection: string, recordId?: string) {
    cacheOps.invalidateRecordPolicyCachesForCollection(this, workspaceId, collection, recordId)
  }
  invalidateRemoteRecordPolicyCaches(workspaceId: string, collection: string, recordId?: string) {
    cacheOps.invalidateRemoteRecordPolicyCaches(this, workspaceId, collection, recordId)
  }
  invalidateMembershipCache(workspaceId?: string) {
    cacheOps.invalidateMembershipCache(this, workspaceId)
  }
  clearAllCaches() {
    cacheOps.clearAllCaches(this)
  }
  invalidateMemberCache(workspaceId: string, accountId: string) {
    cacheOps.invalidateMemberCache(this, workspaceId, accountId)
  }
  invalidateWorkspaceAuthCaches(workspaceId: string) {
    cacheOps.invalidateWorkspaceAuthCaches(this, workspaceId)
  }
  invalidateWorkspaceCaches(workspaceId: string) {
    cacheOps.invalidateWorkspaceCaches(this, workspaceId)
  }
  invalidateAccountCaches(accountId: string) {
    cacheOps.invalidateAccountCaches(this, accountId)
  }
  invalidateTokensForAccount(accountId: string, keepToken = '') {
    cacheOps.invalidateTokensForAccount(this, accountId, keepToken)
  }
  invalidateTokenForSession(sessionId: string) {
    cacheOps.invalidateTokenForSession(this, sessionId)
  }

  // --- Accounts, members & record keys ---
  getAccountBasicAsync(accountId: string): Promise<CachedAccountBasic | null> {
    return memberOps.getAccountBasicAsync(this, accountId)
  }
  getMemberDisplayAsync(workspaceId: string, accountId: string): Promise<CachedMemberDisplay | null> {
    return memberOps.getMemberDisplayAsync(this, workspaceId, accountId)
  }
  resolveMemberDisplayAsync(workspaceId: string, accountId: string): Promise<{ name: string; avatar: string }> {
    return memberOps.resolveMemberDisplayAsync(this, workspaceId, accountId)
  }
  isMemberAsync(accountId: string, workspaceId: string): Promise<boolean> {
    return memberOps.isMemberAsync(this, accountId, workspaceId)
  }
  memberRoleAsync(accountId: string, workspaceId: string): Promise<WorkspaceRole | null> {
    return memberOps.memberRoleAsync(this, accountId, workspaceId)
  }
  memberByIdAsync(workspaceId: string, accountId: string) {
    return memberOps.memberByIdAsync(this, workspaceId, accountId)
  }
  requireAccountAsync(accountId: string) {
    return memberOps.requireAccountAsync(this, accountId)
  }
  requireMemberAsync(accountId: string, workspaceId: string) {
    return memberOps.requireMemberAsync(this, accountId, workspaceId)
  }
  requireInternalMemberAsync(accountId: string, workspaceId: string) {
    return memberOps.requireInternalMemberAsync(this, accountId, workspaceId)
  }
  requireRoleAsync(accountId: string, workspaceId: string, role: string) {
    return memberOps.requireRoleAsync(this, accountId, workspaceId, role)
  }
  requireManagerAsync(accountId: string, workspaceId: string) {
    return memberOps.requireManagerAsync(this, accountId, workspaceId)
  }
  recordKey(collection: string, recordId: string) {
    return memberOps.recordKey(collection, recordId)
  }
  resolveRecordTarget(collection: string, recordId: string): { collection: string; recordId: string } {
    return memberOps.resolveRecordTarget(collection, recordId)
  }

  // --- Activity log & presence ---
  recordActivity(input: RecordActivityInput) {
    this.activityLog.recordActivity(input)
  }
  flushActivityLogAsync(): Promise<number> {
    return this.activityLog.flushActivityLogAsync()
  }
  clearMemberPresence(workspaceId: string, accountId: string) {
    presenceOps.clearMemberPresence(this, workspaceId, accountId)
  }
  pulseAsync(
    actorId: string,
    workspaceId: string,
    collection = '',
    recordId = '',
    now = Date.now(),
  ): Promise<PresenceRow> {
    return presenceOps.pulseAsync(this, actorId, workspaceId, collection, recordId, now)
  }
  presenceAsync(
    actorId: string,
    workspaceId: string,
    now = Date.now(),
    filter?: { collection?: string; recordId?: string },
  ): Promise<PresenceRow[]> {
    return presenceOps.presenceAsync(this, actorId, workspaceId, now, filter)
  }
}
