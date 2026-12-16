import type { AccountStorePort, SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import type { ResourceActivationStore } from '@biu/host-storage/activation'
import type { AuthorizationService, ResourcePolicyInput, ResourceRole, WorkspaceRole } from './authorization.ts'
import {
  PERMISSION_MANAGED_COLLECTIONS,
  type CollectionPermissionSetting,
  type WorkspacePermissionPolicy,
} from './workspace-permissions.ts'
import {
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
} from './store-types.ts'
import {
  HOT_CACHE_MAX_ENTRIES,
  RECORD_POLICY_CACHE_MAX_ENTRIES,
  StoreCore,
  TOKEN_AUTH_CACHE_MAX_ENTRIES,
  type CacheStatsSnapshot,
} from './store-core.ts'
import { AuthSessionStore } from './store-auth-sessions.ts'
import { WorkspaceMemberStore } from './store-workspaces-members.ts'
import { PluginStore } from './store-plugins.ts'
import { RecordAccessStore } from './store-record-access.ts'
import { RecordPolicyGraphStore } from './store-record-policy-graph.ts'
import { AccessRequestStore } from './store-access-requests.ts'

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

export class CollabStore implements AccountStorePort {
  readonly authorization: AuthorizationService
  readonly activations: ResourceActivationStore
  readonly sql: SqlDriverPort

  private readonly core: StoreCore
  private readonly auth: AuthSessionStore
  private readonly workspaces: WorkspaceMemberStore
  private readonly plugins: PluginStore
  private readonly recordAccessStore: RecordAccessStore
  private readonly policyGraph: RecordPolicyGraphStore
  private readonly accessRequests: AccessRequestStore

  constructor(sqlDriver: SqlDriverPort) {
    this.core = new StoreCore(sqlDriver)
    this.sql = this.core.sql
    this.authorization = this.core.authorization
    this.activations = this.core.activations
    this.workspaces = new WorkspaceMemberStore(this.core, {
      revokeMcpForMemberAsync: (accountId, workspaceId, now, tx) =>
        this.auth.revokeMcpForMemberAsync(accountId, workspaceId, now, tx),
      flushLastSeenUpdatesAsync: () => this.auth.flushLastSeenUpdatesAsync(),
    })
    this.auth = new AuthSessionStore(this.core, {
      listWorkspacesAsync: (accountId) => this.workspaces.listWorkspacesAsync(accountId),
      createWorkspaceAsync: (ownerId, name, now, tx) =>
        this.workspaces.createWorkspaceAsync(ownerId, name, now, tx),
      listMembersAsync: (actorId, workspaceId, now) => this.workspaces.membersAsync(actorId, workspaceId, now),
      findMemberAsync: (actorId, workspaceId, memberId, now) =>
        this.workspaces.memberProfileAsync(actorId, workspaceId, memberId, now),
    })
    this.plugins = new PluginStore(this.core)
    this.authorization.onInvalidate((scope) => {
      if (!scope?.workspaceId) {
        this.plugins.invalidateAllCaches()
      } else if (scope.collection === '/plugins') {
        this.plugins.invalidateTakedownCache()
        this.plugins.invalidatePublicReleasesCache()
        this.plugins.invalidateUserInstallsCache(scope.workspaceId)
      } else if (!scope.collection) {
        this.plugins.invalidateUserInstallsCache(scope.workspaceId)
      }
    })
    this.recordAccessStore = new RecordAccessStore(this.core, {
      cleanupExternalMembershipAsync: (workspaceId, accountId, tx) =>
        this.workspaces.cleanupExternalMembershipAsync(workspaceId, accountId, tx),
    })
    this.policyGraph = new RecordPolicyGraphStore(this.core)
    this.accessRequests = new AccessRequestStore(this.core)
  }

  getTokenAuthCacheStats(): CacheStatsSnapshot {
    return {
      size: this.core.tokenAuthCache.size,
      maxSize: TOKEN_AUTH_CACHE_MAX_ENTRIES,
      hits: this.core.tokenAuthCacheHits,
      misses: this.core.tokenAuthCacheMisses,
    }
  }

  getMemberRoleCacheStats(): CacheStatsSnapshot {
    return {
      size: this.core.memberRoleCache.size,
      maxSize: HOT_CACHE_MAX_ENTRIES,
      hits: this.core.memberRoleCacheHits,
      misses: this.core.memberRoleCacheMisses,
    }
  }

  getMemberDisplayCacheStats(): CacheStatsSnapshot {
    return {
      size: this.core.memberDisplayCache.size,
      maxSize: HOT_CACHE_MAX_ENTRIES,
      hits: this.core.memberDisplayCacheHits,
      misses: this.core.memberDisplayCacheMisses,
    }
  }

  getAccountBasicCacheStats(): CacheStatsSnapshot {
    return {
      size: this.core.accountBasicCache.size,
      maxSize: HOT_CACHE_MAX_ENTRIES,
      hits: this.core.accountBasicCacheHits,
      misses: this.core.accountBasicCacheMisses,
    }
  }

  getStateValueCacheStats(): CacheStatsSnapshot {
    return {
      size: this.core.stateValueCache.size,
      maxSize: HOT_CACHE_MAX_ENTRIES,
      hits: this.core.stateValueCacheHits,
      misses: this.core.stateValueCacheMisses,
    }
  }

  getActiveWorkspaceCacheStats(): CacheStatsSnapshot {
    return {
      size: this.core.accountActiveWorkspaceCache.size,
      maxSize: HOT_CACHE_MAX_ENTRIES,
      hits: this.core.accountActiveWorkspaceCacheHits,
      misses: this.core.accountActiveWorkspaceCacheMisses,
    }
  }

  getPluginTakedownCacheStats(): CacheStatsSnapshot {
    return this.plugins.getPluginTakedownCacheStats()
  }

  getPluginReleaseCacheStats(): CacheStatsSnapshot {
    return this.plugins.getPluginReleaseCacheStats()
  }

  getPluginUserInstallCacheStats(): CacheStatsSnapshot {
    return this.plugins.getPluginUserInstallCacheStats()
  }

  getAuthzMembershipCacheStats(): CacheStatsSnapshot {
    return this.authorization.getMembershipCacheStats()
  }

  getAuthzPolicyCacheStats(): CacheStatsSnapshot {
    return this.authorization.getPolicyCacheStats()
  }

  getWorkspaceOwnerCacheStats(): CacheStatsSnapshot {
    return {
      size: this.core.workspaceOwnerCache.size,
      maxSize: HOT_CACHE_MAX_ENTRIES,
      hits: this.core.workspaceOwnerCacheHits,
      misses: this.core.workspaceOwnerCacheMisses,
    }
  }

  getRecordPolicyCacheStats(): CacheStatsSnapshot {
    return {
      size:
        this.core.recordTakenCache.size +
        this.core.collectionHasOtherPolicyCache.size +
        this.core.knownRecordPolicyCache.size,
      maxSize: RECORD_POLICY_CACHE_MAX_ENTRIES,
      hits: this.core.recordPolicyCacheHits,
      misses: this.core.recordPolicyCacheMisses,
    }
  }

  getPresenceCacheStats(): { size: number; maxSize: number } {
    return this.core.getPresenceCacheStats()
  }

  getPermissionPolicyCacheStats(): { size: number; maxSize: number } {
    return this.core.getPermissionPolicyCacheStats()
  }

  setBackgroundContextRunner(runner: (<T>(label: string, fn: () => T) => T) | null): void {
    this.core.setBackgroundContextRunner(runner)
  }

  // ---------------------------------------------------------------------------
  // Pure in-memory helpers, cache management & scopes
  // ---------------------------------------------------------------------------

  peekActiveWorkspaceId(): string | null {
    return this.core.peekActiveWorkspaceId()
  }

  recordActivity(input: Parameters<StoreCore['recordActivity']>[0]) {
    return this.core.recordActivity(input)
  }

  noteActiveAccount(accountId: string, now = Date.now()) {
    return this.core.noteActiveAccount(accountId, now)
  }

  clearCaches() {
    this.core.clearAllCaches()
    this.plugins.invalidateAllCaches()
  }

  invalidateWorkspaceCaches(workspaceId: string) {
    this.core.invalidateWorkspaceCaches(workspaceId)
    this.plugins.invalidateUserInstallsCache(workspaceId)
  }

  invalidateAccountCaches(accountId: string) {
    this.core.invalidateAccountCaches(accountId)
  }

  invalidateRemoteRecordPolicyCaches(workspaceId: string, collection: string, recordId?: string) {
    this.core.invalidateRemoteRecordPolicyCaches(workspaceId, collection, recordId)
  }

  /**
   * 批量后台任务（如 boot:plugins）专用：在 fn 的异步上下文内复用集合级 resource_policies 扫描结果，
   * 并让 attachAsync / attachAsAsync 对已存在记录跳过冗余写入。任何本地策略/授权变更都会即时失效对应缓存。
   */
  runWithPolicyReadScope<T>(fn: () => T): T {
    return this.core.runWithPolicyReadScope(fn)
  }

  /**
   * 异步批量策略注册：同 (workspace, collection) 的失效广播折叠为结束时一次，同时启用集合策略读作用域。
   */
  runPolicyBatchAsync<T>(fn: () => Promise<T>): Promise<T> {
    return this.core.runWithPolicyReadScope(() => this.core.authorization.runBatchAsync(fn))
  }

  // ---------------------------------------------------------------------------
  // Native Async SqlDriverPort Facade Methods
  // ---------------------------------------------------------------------------

  ensureReadyAsync(): Promise<void> {
    return this.core.ensureReadyAsync()
  }

  workspacePermissionPolicyAsync(workspaceId: string): Promise<WorkspacePermissionPolicy> {
    return this.core.workspacePermissionPolicyAsync(workspaceId)
  }

  isExternalShareAllowedAsync(workspaceId: string, collection: string): Promise<boolean> {
    return this.core.isExternalShareAllowedAsync(workspaceId, collection)
  }

  getWorkspacePermissionsAsync(actorId: string, workspaceId: string) {
    return this.core.getWorkspacePermissionsAsync(actorId, workspaceId)
  }

  updateWorkspacePermissionsAsync(actorId: string, workspaceId: string, patch: unknown, now = Date.now()) {
    return this.core.updateWorkspacePermissionsAsync(actorId, workspaceId, patch, now)
  }

  isSuperAdminAsync(accountId?: string | null): Promise<boolean> {
    return this.core.isSuperAdminAsync(accountId)
  }

  activeWorkspaceIdAsync(): Promise<string | null> {
    return this.core.activeWorkspaceIdAsync()
  }

  isMemberAsync(accountId: string, workspaceId: string): Promise<boolean> {
    return this.core.isMemberAsync(accountId, workspaceId)
  }

  memberRoleAsync(accountId: string, workspaceId: string): Promise<WorkspaceRole | null> {
    return this.core.memberRoleAsync(accountId, workspaceId)
  }

  memberByIdAsync(workspaceId: string, accountId: string) {
    return this.core.memberByIdAsync(workspaceId, accountId)
  }

  membershipAsync() {
    return this.core.membershipAsync()
  }

  pulseAsync(actorId: string, workspaceId: string, collection = '', recordId = '', now = Date.now()): Promise<PresenceRow> {
    return this.core.pulseAsync(actorId, workspaceId, collection, recordId, now)
  }

  presenceAsync(
    actorId: string,
    workspaceId: string,
    now = Date.now(),
    filter?: { collection?: string; recordId?: string },
  ): Promise<PresenceRow[]> {
    return this.core.presenceAsync(actorId, workspaceId, now, filter)
  }

  homeWorkspaceIdAsync(): Promise<string | null> {
    return this.core.homeWorkspaceIdAsync()
  }

  flushLastSeenUpdatesAsync(): Promise<number> {
    return this.auth.flushLastSeenUpdatesAsync()
  }

  flushActivityLogAsync(): Promise<number> {
    return this.core.flushActivityLogAsync()
  }

  setActiveAsync(actorId: string, workspaceId: string): Promise<string> {
    return this.core.setActiveAsync(actorId, workspaceId)
  }

  accountActiveWorkspaceAsync(accountId: string): Promise<string | null> {
    return this.core.accountActiveWorkspaceAsync(accountId)
  }

  // ---------------------------------------------------------------------------
  // Auth, accounts, sessions, MCP credentials & activity
  // ---------------------------------------------------------------------------

  registerAsync(name: string, now = Date.now(), password = '', email = ''): Promise<Account & { token: string }> {
    return this.auth.registerAsync(name, now, password, email)
  }

  loginAsync(email: string, password: string, deviceName = '浏览器'): Promise<Account & { token: string }> {
    return this.auth.loginAsync(email, password, deviceName)
  }

  assertPasswordAsync(accountId: string, password: string) {
    return this.auth.assertPasswordAsync(accountId, password)
  }

  changePasswordAsync(accountId: string, currentPassword: string, nextPassword: string, keepToken = '', now = Date.now()) {
    return this.auth.changePasswordAsync(accountId, currentPassword, nextPassword, keepToken, now)
  }

  saveAccountProfileAsync(accountId: string, patch: { name?: string; avatar?: string }): Promise<Account> {
    return this.auth.saveAccountProfileAsync(accountId, patch)
  }

  enterAsync(accountId: string): Promise<string> {
    return this.auth.enterAsync(accountId)
  }

  openSessionAsync(accountId: string, deviceName = '', expiresAt: number | null = null, now = Date.now()) {
    return this.auth.openSessionAsync(accountId, deviceName, expiresAt, now)
  }

  bindKnownSessionAsync(accountId: string, token: string, deviceName = '本机', now = Date.now()): Promise<void> {
    return this.auth.bindKnownSessionAsync(accountId, token, deviceName, now)
  }

  revokeSessionAsync(token: string, now = Date.now()): Promise<void> {
    return this.auth.revokeSessionAsync(token, now)
  }

  listSessionsAsync(accountId: string) {
    return this.auth.listSessionsAsync(accountId)
  }

  revokeSessionByIdAsync(actorId: string, sessionId: string, now = Date.now()) {
    return this.auth.revokeSessionByIdAsync(actorId, sessionId, now)
  }

  issueMcpCredentialAsync(
    accountId: string,
    workspaceId: string,
    options: { allowedTools?: string[]; expiresAt?: number } = {},
    now = Date.now(),
  ) {
    return this.auth.issueMcpCredentialAsync(accountId, workspaceId, options, now)
  }

  listMcpCredentialsAsync(accountId: string, workspaceId: string) {
    return this.auth.listMcpCredentialsAsync(accountId, workspaceId)
  }

  revokeMcpCredentialAsync(accountId: string, credentialId: string, now = Date.now()) {
    return this.auth.revokeMcpCredentialAsync(accountId, credentialId, now)
  }

  resolveMcpCredentialAsync(token: string, now = Date.now()) {
    return this.auth.resolveMcpCredentialAsync(token, now)
  }

  auditMcpAsync(
    tenant: { credentialId: string; accountId: string; workspaceId: string },
    toolName: string,
    success: boolean,
    now = Date.now(),
  ) {
    return this.auth.auditMcpAsync(tenant, toolName, success, now)
  }

  memberActivityAsync(actorId: string, memberId: string, options: { days?: number; limit?: number; now?: number } = {}) {
    return this.auth.memberActivityAsync(actorId, memberId, options)
  }

  listMcpAuditAsync(accountId: string, workspaceId: string, limit = 100) {
    return this.auth.listMcpAuditAsync(accountId, workspaceId, limit)
  }

  tenantForRecordAsync(collection: string, recordId: string) {
    return this.auth.tenantForRecordAsync(collection, recordId)
  }

  accountByTokenAsync(token: string, now = Date.now()): Promise<Account | null> {
    return this.auth.accountByTokenAsync(token, now)
  }

  sessionIdByTokenAsync(token: string, now = Date.now()): Promise<string | null> {
    return this.auth.sessionIdByTokenAsync(token, now)
  }

  isSessionActiveAsync(accountId: string, sessionId: string, now = Date.now()): Promise<boolean> {
    return this.auth.isSessionActiveAsync(accountId, sessionId, now)
  }

  activeLocalActorAsync(requestedWorkspaceId = '', now = Date.now()) {
    return this.auth.activeLocalActorAsync(requestedWorkspaceId, now)
  }

  // ---------------------------------------------------------------------------
  // Workspaces, members, invites, profiles & preferences
  // ---------------------------------------------------------------------------

  createWorkspaceAsync(ownerId: string, name: string, now = Date.now()): Promise<Workspace> {
    return this.workspaces.createWorkspaceAsync(ownerId, name, now)
  }

  updateWorkspaceAsync(actorId: string, workspaceId: string, patch: { name?: string; avatar?: string }): Promise<Workspace> {
    return this.workspaces.updateWorkspaceAsync(actorId, workspaceId, patch)
  }

  renameWorkspaceAsync(actorId: string, workspaceId: string, name: string): Promise<Workspace> {
    return this.workspaces.renameWorkspaceAsync(actorId, workspaceId, name)
  }

  deleteWorkspaceAsync(actorId: string, workspaceId: string, confirmName: string) {
    return this.workspaces.deleteWorkspaceAsync(actorId, workspaceId, confirmName)
  }

  addMemberAsync(actorId: string, workspaceId: string, accountId: string, now = Date.now()) {
    return this.workspaces.addMemberAsync(actorId, workspaceId, accountId, now)
  }

  addMemberByEmailAsync(actorId: string, workspaceId: string, email: string, now = Date.now()) {
    return this.workspaces.addMemberByEmailAsync(actorId, workspaceId, email, now)
  }

  rememberLanMemberAsync(workspaceId: string, deviceCode: string, now = Date.now()) {
    return this.workspaces.rememberLanMemberAsync(workspaceId, deviceCode, now)
  }

  createWorkspaceInviteAsync(
    actorId: string,
    workspaceId: string,
    role: 'member' | 'viewer' = 'viewer',
    expiresInHours = 168,
    now = Date.now(),
  ) {
    return this.workspaces.createWorkspaceInviteAsync(actorId, workspaceId, role, expiresInHours, now)
  }

  acceptWorkspaceInviteAsync(actorId: string, token: string, now = Date.now()) {
    return this.workspaces.acceptWorkspaceInviteAsync(actorId, token, now)
  }

  createGuestInviteAsync(
    actorId: string,
    collection: string,
    recordId: string,
    resourceRole: 'viewer' | 'editor' = 'viewer',
    expiresInHours = 24,
    now = Date.now(),
    viewId = '',
  ) {
    return this.workspaces.createGuestInviteAsync(actorId, collection, recordId, resourceRole, expiresInHours, now, viewId)
  }

  acceptGuestInviteAsync(token: string, displayName = '', now = Date.now()) {
    return this.workspaces.acceptGuestInviteAsync(token, displayName, now)
  }

  membersAsync(actorId: string, workspaceId: string, now = Date.now()) {
    return this.workspaces.membersAsync(actorId, workspaceId, now)
  }

  currentMembersAsync() {
    return this.workspaces.currentMembersAsync()
  }

  removeMemberAsync(
    actorId: string,
    workspaceId: string,
    accountId: string,
    options: { transferToAccountId?: string; transferAccessRules?: boolean } = {},
  ) {
    return this.workspaces.removeMemberAsync(actorId, workspaceId, accountId, options)
  }

  updateMemberRoleAsync(actorId: string, workspaceId: string, accountId: string, role: WorkspaceRole) {
    return this.workspaces.updateMemberRoleAsync(actorId, workspaceId, accountId, role)
  }

  workspaceOwnerIdAsync(workspaceId: string): Promise<string | null> {
    return this.workspaces.workspaceOwnerIdAsync(workspaceId)
  }

  workspaceProfileAsync(actorId: string) {
    return this.workspaces.workspaceProfileAsync(actorId)
  }

  workspacePersonAsync(actorId: string) {
    return this.workspaces.workspacePersonAsync(actorId)
  }

  publicMemberProfileAsync(workspaceId: string, accountId: string) {
    return this.workspaces.publicMemberProfileAsync(workspaceId, accountId)
  }

  saveWorkspaceProfileAsync(actorId: string, patch: { name?: string; avatar?: string }) {
    return this.workspaces.saveWorkspaceProfileAsync(actorId, patch)
  }

  workspacePrefsAsync(actorId: string, requestedWorkspaceId = '') {
    return this.workspaces.workspacePrefsAsync(actorId, requestedWorkspaceId)
  }

  saveWorkspacePrefsAsync(
    actorId: string,
    patch: Parameters<WorkspaceMemberStore['saveWorkspacePrefsAsync']>[1],
    requestedWorkspaceId = '',
  ) {
    return this.workspaces.saveWorkspacePrefsAsync(actorId, patch, requestedWorkspaceId)
  }

  setAgentPinnedAsync(actorId: string, agentId: string, pinned: boolean, requestedWorkspaceId = '') {
    return this.workspaces.setAgentPinnedAsync(actorId, agentId, pinned, requestedWorkspaceId)
  }

  upsertPulledWorkspaceAsync(
    input: Parameters<WorkspaceMemberStore['upsertPulledWorkspaceAsync']>[0],
    tx?: SqlTx,
  ): Promise<boolean> {
    return this.workspaces.upsertPulledWorkspaceAsync(input, tx)
  }

  listWorkspacesAsync(accountId: string): Promise<Workspace[]> {
    return this.workspaces.listWorkspacesAsync(accountId)
  }

  canManageWorkspaceActivationAsync(accountId: string, workspaceId: string): Promise<boolean> {
    return this.workspaces.canManageWorkspaceActivationAsync(accountId, workspaceId)
  }

  // ---------------------------------------------------------------------------
  // Plugins: takedowns, user installs, public releases & loads
  // ---------------------------------------------------------------------------

  isPluginTakenDownAsync(pluginId: string): Promise<boolean> {
    return this.plugins.isPluginTakenDownAsync(pluginId)
  }

  getPluginTakedownAsync(pluginId: string) {
    return this.plugins.getPluginTakedownAsync(pluginId)
  }

  setPluginTakedownAsync(
    pluginId: string,
    active: boolean,
    opts?: { reason?: string; byAccountId?: string; now?: number },
  ) {
    return this.plugins.setPluginTakedownAsync(pluginId, active, opts)
  }

  getUserPluginInstallAsync(accountId: string, workspaceId: string, pluginId: string) {
    return this.plugins.getUserPluginInstallAsync(accountId, workspaceId, pluginId)
  }

  listUserPluginInstallsAsync(accountId: string, workspaceId: string) {
    return this.plugins.listUserPluginInstallsAsync(accountId, workspaceId)
  }

  hasUserPluginInstallAsync(accountId: string, workspaceId: string, pluginId: string): Promise<boolean> {
    return this.plugins.hasUserPluginInstallAsync(accountId, workspaceId, pluginId)
  }

  pinnedPluginVersionAsync(accountId: string, workspaceId: string, pluginId: string): Promise<string | null> {
    return this.plugins.pinnedPluginVersionAsync(accountId, workspaceId, pluginId)
  }

  setUserPluginInstallAsync(
    accountId: string,
    workspaceId: string,
    pluginId: string,
    input: Parameters<PluginStore['setUserPluginInstallAsync']>[3],
    now = Date.now(),
  ) {
    return this.plugins.setUserPluginInstallAsync(accountId, workspaceId, pluginId, input, now)
  }

  setUserPluginInstallEnabledAsync(
    accountId: string,
    workspaceId: string,
    pluginId: string,
    enabled: boolean,
    now = Date.now(),
  ) {
    return this.plugins.setUserPluginInstallEnabledAsync(accountId, workspaceId, pluginId, enabled, now)
  }

  removeUserPluginInstallAsync(accountId: string, workspaceId: string, pluginId: string): Promise<void> {
    return this.plugins.removeUserPluginInstallAsync(accountId, workspaceId, pluginId)
  }

  hasAnyUserPluginInstallAsync(pluginId: string, onlyEnabled = false): Promise<boolean> {
    return this.plugins.hasAnyUserPluginInstallAsync(pluginId, onlyEnabled)
  }

  anyActiveUserPluginVersionAsync(pluginId: string): Promise<string | null> {
    return this.plugins.anyActiveUserPluginVersionAsync(pluginId)
  }

  submitPublicPluginAsync(input: Parameters<PluginStore['submitPublicPluginAsync']>[0], now = Date.now()) {
    return this.plugins.submitPublicPluginAsync(input, now)
  }

  getPublicPluginSubmissionAsync(submissionId: string) {
    return this.plugins.getPublicPluginSubmissionAsync(submissionId)
  }

  listPublicPluginSubmissionsAsync(opts?: { status?: string; pluginId?: string; submittedBy?: string }) {
    return this.plugins.listPublicPluginSubmissionsAsync(opts)
  }

  reviewPublicPluginSubmissionAsync(
    submissionId: string,
    decision: Parameters<PluginStore['reviewPublicPluginSubmissionAsync']>[1],
    now = Date.now(),
  ) {
    return this.plugins.reviewPublicPluginSubmissionAsync(submissionId, decision, now)
  }

  listPublicPluginReleasesAsync(pluginId?: string, opts?: { includeTakenDown?: boolean }) {
    return this.plugins.listPublicPluginReleasesAsync(pluginId, opts)
  }

  isPublicPluginAsync(pluginId: string): Promise<boolean> {
    return this.plugins.isPublicPluginAsync(pluginId)
  }

  isPublicPluginReleaseAsync(pluginId: string, versionHash: string): Promise<boolean> {
    return this.plugins.isPublicPluginReleaseAsync(pluginId, versionHash)
  }

  revokePublicPluginAsync(pluginId: string, versionHash?: string, actorId = '', now = Date.now()) {
    return this.plugins.revokePublicPluginAsync(pluginId, versionHash, actorId, now)
  }

  canAccessPluginAsync(accountId: string, workspaceId: string, pluginId: string): Promise<boolean> {
    return this.plugins.canAccessPluginAsync(accountId, workspaceId, pluginId)
  }

  hasPluginLoadAsync(accountId: string, workspaceId: string, pluginId: string): Promise<boolean> {
    return this.plugins.hasPluginLoadAsync(accountId, workspaceId, pluginId)
  }

  pluginLoadsForAsync(accountId: string, workspaceId: string): Promise<string[]> {
    return this.plugins.pluginLoadsForAsync(accountId, workspaceId)
  }

  forgetPluginLoadsAsync(pluginId: string, workspaceId?: string): Promise<void> {
    return this.plugins.forgetPluginLoadsAsync(pluginId, workspaceId)
  }

  loadedPluginIdsAsync(): Promise<string[]> {
    return this.plugins.loadedPluginIdsAsync()
  }

  setPluginLoadAsync(accountId: string, workspaceId: string, pluginId: string, loaded: boolean, now = Date.now()) {
    return this.plugins.setPluginLoadAsync(accountId, workspaceId, pluginId, loaded, now)
  }

  removePluginPackageAsync(_actorId: string, pluginId: string, workspaceId?: string): Promise<void> {
    return this.plugins.removePluginPackageAsync(_actorId, pluginId, workspaceId)
  }

  ensurePluginOwnerAssignmentsAsync(pluginId: string, now = Date.now()): Promise<number> {
    return this.plugins.ensurePluginOwnerAssignmentsAsync(pluginId, now)
  }

  // ---------------------------------------------------------------------------
  // Record access, sharing, channel/member-view grants & batch permissions
  // ---------------------------------------------------------------------------

  recordIdsAsync(workspaceId: string, collection: string): Promise<Set<string>> {
    return this.recordAccessStore.recordIdsAsync(workspaceId, collection)
  }

  isRecordTakenByOtherWorkspaceAsync(workspaceId: string, collection: string, recordId: string): Promise<boolean> {
    return this.recordAccessStore.isRecordTakenByOtherWorkspaceAsync(workspaceId, collection, recordId)
  }

  attachAsync(
    workspaceId: string,
    collection: string,
    recordId: string,
    now = Date.now(),
    policy: ResourcePolicyInput = {},
  ): Promise<void> {
    return this.recordAccessStore.attachAsync(workspaceId, collection, recordId, now, policy)
  }

  attachAsAsync(
    workspaceId: string,
    collection: string,
    recordId: string,
    ownerAccountId: string,
    policy: ResourcePolicyInput = {},
    now = Date.now(),
  ): Promise<void> {
    return this.recordAccessStore.attachAsAsync(workspaceId, collection, recordId, ownerAccountId, policy, now)
  }

  detachRecordAsync(workspaceId: string, collection: string, recordId: string): Promise<void> {
    return this.recordAccessStore.detachRecordAsync(workspaceId, collection, recordId)
  }

  canReadRecordAsync(collection: string, recordId: string, record?: Record<string, unknown>, actorId?: string) {
    return this.recordAccessStore.canReadRecordAsync(collection, recordId, record, actorId)
  }

  recordAccessAsync(actorId: string, collection: string, recordId: string, record?: Record<string, unknown>) {
    return this.recordAccessStore.recordAccessAsync(actorId, collection, recordId, record)
  }

  setRecordInheritanceAsync(actorId: string, collection: string, recordId: string, mode: 'inherit' | 'custom') {
    return this.recordAccessStore.setRecordInheritanceAsync(actorId, collection, recordId, mode)
  }

  setRecordAccessModeAsync(
    actorId: string,
    collection: string,
    recordId: string,
    accessMode: 'private' | 'members',
    memberDefaultRole?: 'viewer' | 'editor',
  ) {
    return this.recordAccessStore.setRecordAccessModeAsync(actorId, collection, recordId, accessMode, memberDefaultRole)
  }

  shareWithEmailAsync(
    actorId: string,
    collection: string,
    recordId: string,
    email: string,
    role: ResourceRole = 'editor',
    collaboratorKind: 'internal' | 'external' = 'external',
    now = Date.now(),
  ) {
    return this.recordAccessStore.shareWithEmailAsync(actorId, collection, recordId, email, role, collaboratorKind, now)
  }

  shareWithAccountAsync(
    actorId: string,
    collection: string,
    recordId: string,
    targetAccountId: string,
    role: ResourceRole = 'editor',
    now = Date.now(),
  ) {
    return this.recordAccessStore.shareWithAccountAsync(actorId, collection, recordId, targetAccountId, role, now)
  }

  revokeRecordGrantAsync(
    actorId: string,
    collection: string,
    recordId: string,
    subjectType: 'account' | 'member_view' | 'channel',
    subjectId: string,
  ) {
    return this.recordAccessStore.revokeRecordGrantAsync(actorId, collection, recordId, subjectType, subjectId)
  }

  grantChannelAsync(
    actorId: string,
    collection: string,
    recordId: string,
    channelId: string,
    role: ResourceRole,
    now = Date.now(),
  ) {
    return this.recordAccessStore.grantChannelAsync(actorId, collection, recordId, channelId, role, now)
  }

  grantMemberViewAsync(
    actorId: string,
    collection: string,
    recordId: string,
    viewId: string,
    role: ResourceRole,
    now = Date.now(),
  ) {
    return this.recordAccessStore.grantMemberViewAsync(actorId, collection, recordId, viewId, role, now)
  }

  channelBatchParticipantsAsync(workspaceId: string, channelId: string) {
    return this.recordAccessStore.channelBatchParticipantsAsync(workspaceId, channelId)
  }

  listGrantableChannelsAsync(actorId: string, workspaceId: string) {
    return this.recordAccessStore.listGrantableChannelsAsync(actorId, workspaceId)
  }

  cleanupChannelGrantsAsync(workspaceId: string, channelId: string): Promise<number> {
    return this.recordAccessStore.cleanupChannelGrantsAsync(workspaceId, channelId)
  }

  memberViewGrantCountAsync(workspaceId: string, viewId: string): Promise<number> {
    return this.recordAccessStore.memberViewGrantCountAsync(workspaceId, viewId)
  }

  memberViewGrantCountsAsync(workspaceId: string): Promise<Map<string, number>> {
    return this.recordAccessStore.memberViewGrantCountsAsync(workspaceId)
  }

  freezeMemberViewGrantsAsync(
    actorId: string,
    workspaceId: string,
    viewId: string,
    memberIds: string[],
    now = Date.now(),
  ) {
    return this.recordAccessStore.freezeMemberViewGrantsAsync(actorId, workspaceId, viewId, memberIds, now)
  }

  revokeAllMemberViewGrantsAsync(actorId: string, workspaceId: string, viewId: string) {
    return this.recordAccessStore.revokeAllMemberViewGrantsAsync(actorId, workspaceId, viewId)
  }

  previewBatchRecordPermissionsAsync(actorId: string, collection: string, recordIds: string[]) {
    return this.recordAccessStore.previewBatchRecordPermissionsAsync(actorId, collection, recordIds)
  }

  batchUpdateRecordPermissionsAsync(actorId: string, input: BatchPermissionApplyInput, now = Date.now()) {
    return this.recordAccessStore.batchUpdateRecordPermissionsAsync(actorId, input, now)
  }

  // ---------------------------------------------------------------------------
  // Collection policy graph & inheritance queries
  // ---------------------------------------------------------------------------

  collectionExternalSharedIdsAsync(workspaceId: string, collection: string): Promise<Set<string>> {
    return this.policyGraph.collectionExternalSharedIdsAsync(workspaceId, collection)
  }

  collectionOwnershipAsync(workspaceId: string, collection: string) {
    return this.policyGraph.collectionOwnershipAsync(workspaceId, collection)
  }

  collectionExternalCollaboratorsAsync(workspaceId: string, collection: string): Promise<Set<string>> {
    return this.policyGraph.collectionExternalCollaboratorsAsync(workspaceId, collection)
  }

  recordInheritanceAsync(workspaceId: string, collection: string, recordId: string) {
    return this.policyGraph.recordInheritanceAsync(workspaceId, collection, recordId)
  }

  collectionInheritedSourcesAsync(workspaceId: string, collection: string, directKeys: ReadonlySet<string>) {
    return this.policyGraph.collectionInheritedSourcesAsync(workspaceId, collection, directKeys)
  }

  collectInheritingDescendantsAsync(workspaceId: string, collection: string, rootRecordId: string, maxCount = 2000) {
    return this.policyGraph.collectInheritingDescendantsAsync(workspaceId, collection, rootRecordId, maxCount)
  }

  collectionRecordOwnersAsync(workspaceId: string, collection: string) {
    return this.policyGraph.collectionRecordOwnersAsync(workspaceId, collection)
  }

  externallySharedRecordsAsync(actorId: string, workspaceId: string) {
    return this.policyGraph.externallySharedRecordsAsync(actorId, workspaceId)
  }

  // ---------------------------------------------------------------------------
  // Access requests
  // ---------------------------------------------------------------------------

  recordApproverIdsAsync(workspaceId: string, collection: string, recordId: string): Promise<string[]> {
    return this.accessRequests.recordApproverIdsAsync(workspaceId, collection, recordId)
  }

  createAccessRequestAsync(
    actorId: string,
    collection: string,
    recordId: string,
    requestedRoleRaw: unknown = 'viewer',
    noteRaw = '',
    now = Date.now(),
  ) {
    return this.accessRequests.createAccessRequestAsync(actorId, collection, recordId, requestedRoleRaw, noteRaw, now)
  }

  listAccessRequestsAsync(
    actorId: string,
    opts: {
      scope?: 'inbox' | 'mine'
      status?: AccessRequestStatus | 'all'
      collection?: string
      recordId?: string
      limit?: number
    } = {},
  ): Promise<AccessRequestRecord[]> {
    return this.accessRequests.listAccessRequestsAsync(actorId, opts)
  }

  decideAccessRequestAsync(
    actorId: string,
    requestId: string,
    decision: 'approve' | 'reject',
    opts: { grantedRole?: AccessRequestRole; decisionNote?: string } = {},
    now = Date.now(),
  ): Promise<{ request: AccessRequestRecord; approverIds: string[] }> {
    return this.accessRequests.decideAccessRequestAsync(actorId, requestId, decision, opts, now)
  }

  cancelAccessRequestAsync(actorId: string, requestId: string, now = Date.now()): Promise<AccessRequestRecord> {
    return this.accessRequests.cancelAccessRequestAsync(actorId, requestId, now)
  }
}

export { CollabStore as AccountStore }
