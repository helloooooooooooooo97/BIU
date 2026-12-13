import type { DatabaseSync } from 'node:sqlite'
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

export class CollabStore {
  readonly authorization: AuthorizationService
  readonly activations: ResourceActivationStore

  private readonly db: DatabaseSync
  private readonly core: StoreCore
  private readonly auth: AuthSessionStore
  private readonly workspaces: WorkspaceMemberStore
  private readonly plugins: PluginStore
  private readonly recordAccessStore: RecordAccessStore
  private readonly policyGraph: RecordPolicyGraphStore
  private readonly accessRequests: AccessRequestStore

  constructor(rawDb: DatabaseSync) {
    this.core = new StoreCore(rawDb)
    this.db = this.core.db
    this.authorization = this.core.authorization
    this.activations = this.core.activations
    this.workspaces = new WorkspaceMemberStore(this.core, {
      revokeMcpForMember: (accountId, workspaceId, now) => this.auth.revokeMcpForMember(accountId, workspaceId, now),
      flushLastSeenUpdates: () => this.auth.flushLastSeenUpdates(),
    })
    this.auth = new AuthSessionStore(this.core, {
      listWorkspaces: (accountId) => this.workspaces.listWorkspaces(accountId),
      createWorkspace: (ownerId, name, now, ownTransaction) =>
        this.workspaces.createWorkspace(ownerId, name, now, ownTransaction),
      listMembers: (actorId, workspaceId, now) => this.workspaces.members(actorId, workspaceId, now),
      findMember: (actorId, workspaceId, memberId, now) =>
        this.workspaces.memberProfile(actorId, workspaceId, memberId, now),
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
      cleanupExternalMembership: (workspaceId, accountId) =>
        this.workspaces.cleanupExternalMembership(workspaceId, accountId),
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
  // Workspace permission policy, membership lookups, active state & presence
  // ---------------------------------------------------------------------------

  workspacePermissionPolicy(workspaceId: string): WorkspacePermissionPolicy {
    return this.core.workspacePermissionPolicy(workspaceId)
  }

  isExternalShareAllowed(workspaceId: string, collection: string): boolean {
    return this.core.isExternalShareAllowed(workspaceId, collection)
  }

  getWorkspacePermissions(actorId: string, workspaceId: string) {
    return this.core.getWorkspacePermissions(actorId, workspaceId)
  }

  updateWorkspacePermissions(actorId: string, workspaceId: string, patch: unknown, now = Date.now()) {
    return this.core.updateWorkspacePermissions(actorId, workspaceId, patch, now)
  }

  isSuperAdmin(accountId?: string | null) {
    return this.core.isSuperAdmin(accountId)
  }

  activeWorkspaceId() {
    return this.core.activeWorkspaceId()
  }

  isMember(accountId: string, workspaceId: string) {
    return this.core.isMember(accountId, workspaceId)
  }

  memberRole(accountId: string, workspaceId: string): WorkspaceRole | null {
    return this.core.memberRole(accountId, workspaceId)
  }

  memberById(workspaceId: string, accountId: string) {
    return this.core.memberById(workspaceId, accountId)
  }

  recordActivity(input: Parameters<StoreCore['recordActivity']>[0]) {
    return this.core.recordActivity(input)
  }

  noteActiveAccount(accountId: string, now = Date.now()) {
    return this.core.noteActiveAccount(accountId, now)
  }

  pulse(actorId: string, workspaceId: string, collection = '', recordId = '', now = Date.now()): PresenceRow {
    return this.core.pulse(actorId, workspaceId, collection, recordId, now)
  }

  presence(
    actorId: string,
    workspaceId: string,
    now = Date.now(),
    filter?: { collection?: string; recordId?: string },
  ): PresenceRow[] {
    return this.core.presence(actorId, workspaceId, now, filter)
  }

  homeWorkspaceId() {
    return this.core.homeWorkspaceId()
  }

  membership() {
    return this.core.membership()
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

  flushLastSeenUpdates() {
    return this.auth.flushLastSeenUpdates()
  }

  setActive(actorId: string, workspaceId: string) {
    return this.core.setActive(actorId, workspaceId)
  }

  accountActiveWorkspace(accountId: string) {
    return this.core.accountActiveWorkspace(accountId)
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

  register(name: string, now = Date.now(), password = '', email = ''): Account & { token: string } {
    return this.auth.register(name, now, password, email)
  }

  login(email: string, password: string, deviceName = '浏览器'): Account & { token: string } {
    return this.auth.login(email, password, deviceName)
  }

  saveAccountProfile(accountId: string, patch: { name?: string; avatar?: string }): Account {
    return this.auth.saveAccountProfile(accountId, patch)
  }

  assertPassword(accountId: string, password: string) {
    return this.auth.assertPassword(accountId, password)
  }

  changePasswordAsync(accountId: string, currentPassword: string, nextPassword: string, keepToken = '', now = Date.now()) {
    return this.auth.changePasswordAsync(accountId, currentPassword, nextPassword, keepToken, now)
  }

  changePassword(accountId: string, currentPassword: string, nextPassword: string, keepToken = '', now = Date.now()) {
    return this.auth.changePassword(accountId, currentPassword, nextPassword, keepToken, now)
  }

  enter(accountId: string) {
    return this.auth.enter(accountId)
  }

  openSession(accountId: string, deviceName = '', expiresAt: number | null = null, now = Date.now()) {
    return this.auth.openSession(accountId, deviceName, expiresAt, now)
  }

  bindKnownSession(accountId: string, token: string, deviceName = '本机', now = Date.now()) {
    return this.auth.bindKnownSession(accountId, token, deviceName, now)
  }

  revokeSession(token: string, now = Date.now()) {
    return this.auth.revokeSession(token, now)
  }

  listSessions(accountId: string) {
    return this.auth.listSessions(accountId)
  }

  revokeSessionById(actorId: string, sessionId: string, now = Date.now()) {
    return this.auth.revokeSessionById(actorId, sessionId, now)
  }

  issueMcpCredential(
    accountId: string,
    workspaceId: string,
    options: { allowedTools?: string[]; expiresAt?: number } = {},
    now = Date.now(),
  ) {
    return this.auth.issueMcpCredential(accountId, workspaceId, options, now)
  }

  listMcpCredentials(accountId: string, workspaceId: string) {
    return this.auth.listMcpCredentials(accountId, workspaceId)
  }

  revokeMcpCredential(accountId: string, credentialId: string, now = Date.now()) {
    return this.auth.revokeMcpCredential(accountId, credentialId, now)
  }

  resolveMcpCredential(token: string, now = Date.now()) {
    return this.auth.resolveMcpCredential(token, now)
  }

  auditMcp(
    tenant: { credentialId: string; accountId: string; workspaceId: string },
    toolName: string,
    success: boolean,
    now = Date.now(),
  ) {
    return this.auth.auditMcp(tenant, toolName, success, now)
  }

  memberActivity(actorId: string, memberId: string, options: { days?: number; limit?: number; now?: number } = {}) {
    return this.auth.memberActivity(actorId, memberId, options)
  }

  listMcpAudit(accountId: string, workspaceId: string, limit = 100) {
    return this.auth.listMcpAudit(accountId, workspaceId, limit)
  }

  tenantForRecord(collection: string, recordId: string) {
    return this.auth.tenantForRecord(collection, recordId)
  }

  revokeMcpForMember(accountId: string, workspaceId: string, now = Date.now()) {
    return this.auth.revokeMcpForMember(accountId, workspaceId, now)
  }

  accountByToken(token: string, now = Date.now()): Account | null {
    return this.auth.accountByToken(token, now)
  }

  sessionIdByToken(token: string, now = Date.now()): string | null {
    return this.auth.sessionIdByToken(token, now)
  }

  isSessionActive(accountId: string, sessionId: string, now = Date.now()): boolean {
    return this.auth.isSessionActive(accountId, sessionId, now)
  }

  activeLocalActor(requestedWorkspaceId = '', now = Date.now()): { accountId: string; workspaceId: string } | null {
    return this.auth.activeLocalActor(requestedWorkspaceId, now)
  }

  // ---------------------------------------------------------------------------
  // Workspaces, members, invites, profiles & preferences
  // ---------------------------------------------------------------------------

  createWorkspace(ownerId: string, name: string, now = Date.now(), ownTransaction = true): Workspace {
    return this.workspaces.createWorkspace(ownerId, name, now, ownTransaction)
  }

  updateWorkspace(actorId: string, workspaceId: string, patch: { name?: string; avatar?: string }): Workspace {
    return this.workspaces.updateWorkspace(actorId, workspaceId, patch)
  }

  renameWorkspace(actorId: string, workspaceId: string, name: string): Workspace {
    return this.workspaces.renameWorkspace(actorId, workspaceId, name)
  }

  deleteWorkspace(actorId: string, workspaceId: string, confirmName: string) {
    return this.workspaces.deleteWorkspace(actorId, workspaceId, confirmName)
  }

  addMember(actorId: string, workspaceId: string, accountId: string, now = Date.now()) {
    return this.workspaces.addMember(actorId, workspaceId, accountId, now)
  }

  addMemberByEmail(actorId: string, workspaceId: string, email: string, now = Date.now()) {
    return this.workspaces.addMemberByEmail(actorId, workspaceId, email, now)
  }

  createWorkspaceInvite(
    actorId: string,
    workspaceId: string,
    role: 'member' | 'viewer' = 'viewer',
    expiresInHours = 168,
    now = Date.now(),
  ) {
    return this.workspaces.createWorkspaceInvite(actorId, workspaceId, role, expiresInHours, now)
  }

  acceptWorkspaceInvite(actorId: string, token: string, now = Date.now()) {
    return this.workspaces.acceptWorkspaceInvite(actorId, token, now)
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
    return this.workspaces.createGuestInvite(actorId, collection, recordId, resourceRole, expiresInHours, now, viewId)
  }

  acceptGuestInvite(token: string, displayName = '', now = Date.now()) {
    return this.workspaces.acceptGuestInvite(token, displayName, now)
  }

  members(actorId: string, workspaceId: string, now = Date.now()) {
    return this.workspaces.members(actorId, workspaceId, now)
  }

  currentMembers() {
    return this.workspaces.currentMembers()
  }

  rememberLanMember(workspaceId: string, deviceCode: string, now = Date.now()) {
    return this.workspaces.rememberLanMember(workspaceId, deviceCode, now)
  }

  removeMember(
    actorId: string,
    workspaceId: string,
    accountId: string,
    options: { transferToAccountId?: string; transferAccessRules?: boolean } = {},
  ) {
    return this.workspaces.removeMember(actorId, workspaceId, accountId, options)
  }

  updateMemberRole(actorId: string, workspaceId: string, accountId: string, role: WorkspaceRole) {
    return this.workspaces.updateMemberRole(actorId, workspaceId, accountId, role)
  }

  workspaceOwnerId(workspaceId: string): string | null {
    return this.workspaces.workspaceOwnerId(workspaceId)
  }

  workspaceProfile(actorId: string) {
    return this.workspaces.workspaceProfile(actorId)
  }

  workspacePerson(actorId: string) {
    return this.workspaces.workspacePerson(actorId)
  }

  publicMemberProfile(workspaceId: string, accountId: string): { accountId: string; name: string; avatar: string } | null {
    return this.workspaces.publicMemberProfile(workspaceId, accountId)
  }

  saveWorkspaceProfile(actorId: string, patch: { name?: string; avatar?: string }) {
    return this.workspaces.saveWorkspaceProfile(actorId, patch)
  }

  workspacePrefs(actorId: string, requestedWorkspaceId = '') {
    return this.workspaces.workspacePrefs(actorId, requestedWorkspaceId)
  }

  saveWorkspacePrefs(
    actorId: string,
    patch: Parameters<WorkspaceMemberStore['saveWorkspacePrefs']>[1],
    requestedWorkspaceId = '',
  ) {
    return this.workspaces.saveWorkspacePrefs(actorId, patch, requestedWorkspaceId)
  }

  setAgentPinned(actorId: string, agentId: string, pinned: boolean, requestedWorkspaceId = '') {
    return this.workspaces.setAgentPinned(actorId, agentId, pinned, requestedWorkspaceId)
  }

  upsertPulledWorkspace(input: Parameters<WorkspaceMemberStore['upsertPulledWorkspace']>[0]) {
    return this.workspaces.upsertPulledWorkspace(input)
  }

  listWorkspaces(accountId: string): Workspace[] {
    return this.workspaces.listWorkspaces(accountId)
  }

  canManageWorkspaceActivation(accountId: string, workspaceId: string): boolean {
    return this.workspaces.canManageWorkspaceActivation(accountId, workspaceId)
  }

  // ---------------------------------------------------------------------------
  // Plugins: takedowns, user installs, public releases & loads
  // ---------------------------------------------------------------------------

  isPluginTakenDown(pluginId: string): boolean {
    return this.plugins.isPluginTakenDown(pluginId)
  }

  getPluginTakedown(pluginId: string) {
    return this.plugins.getPluginTakedown(pluginId)
  }

  setPluginTakedown(
    pluginId: string,
    active: boolean,
    opts?: { reason?: string; byAccountId?: string; now?: number },
  ) {
    return this.plugins.setPluginTakedown(pluginId, active, opts)
  }

  getUserPluginInstall(accountId: string, workspaceId: string, pluginId: string) {
    return this.plugins.getUserPluginInstall(accountId, workspaceId, pluginId)
  }

  listUserPluginInstalls(accountId: string, workspaceId: string) {
    return this.plugins.listUserPluginInstalls(accountId, workspaceId)
  }

  hasUserPluginInstall(accountId: string, workspaceId: string, pluginId: string): boolean {
    return this.plugins.hasUserPluginInstall(accountId, workspaceId, pluginId)
  }

  pinnedPluginVersion(accountId: string, workspaceId: string, pluginId: string): string | null {
    return this.plugins.pinnedPluginVersion(accountId, workspaceId, pluginId)
  }

  setUserPluginInstall(
    accountId: string,
    workspaceId: string,
    pluginId: string,
    input: Parameters<PluginStore['setUserPluginInstall']>[3],
    now = Date.now(),
  ) {
    return this.plugins.setUserPluginInstall(accountId, workspaceId, pluginId, input, now)
  }

  setUserPluginInstallEnabled(
    accountId: string,
    workspaceId: string,
    pluginId: string,
    enabled: boolean,
    now = Date.now(),
  ) {
    return this.plugins.setUserPluginInstallEnabled(accountId, workspaceId, pluginId, enabled, now)
  }

  removeUserPluginInstall(accountId: string, workspaceId: string, pluginId: string) {
    return this.plugins.removeUserPluginInstall(accountId, workspaceId, pluginId)
  }

  hasAnyUserPluginInstall(pluginId: string, onlyEnabled = false): boolean {
    return this.plugins.hasAnyUserPluginInstall(pluginId, onlyEnabled)
  }

  anyActiveUserPluginVersion(pluginId: string): string | null {
    return this.plugins.anyActiveUserPluginVersion(pluginId)
  }

  submitPublicPlugin(input: Parameters<PluginStore['submitPublicPlugin']>[0], now = Date.now()) {
    return this.plugins.submitPublicPlugin(input, now)
  }

  getPublicPluginSubmission(submissionId: string) {
    return this.plugins.getPublicPluginSubmission(submissionId)
  }

  listPublicPluginSubmissions(opts?: { status?: string; pluginId?: string; submittedBy?: string }) {
    return this.plugins.listPublicPluginSubmissions(opts)
  }

  reviewPublicPluginSubmission(
    submissionId: string,
    decision: Parameters<PluginStore['reviewPublicPluginSubmission']>[1],
    now = Date.now(),
  ) {
    return this.plugins.reviewPublicPluginSubmission(submissionId, decision, now)
  }

  listPublicPluginReleases(pluginId?: string, opts?: { includeTakenDown?: boolean }) {
    return this.plugins.listPublicPluginReleases(pluginId, opts)
  }

  isPublicPlugin(pluginId: string): boolean {
    return this.plugins.isPublicPlugin(pluginId)
  }

  isPublicPluginRelease(pluginId: string, versionHash: string): boolean {
    return this.plugins.isPublicPluginRelease(pluginId, versionHash)
  }

  revokePublicPlugin(pluginId: string, versionHash?: string, actorId = '', now = Date.now()) {
    return this.plugins.revokePublicPlugin(pluginId, versionHash, actorId, now)
  }

  canAccessPlugin(accountId: string, workspaceId: string, pluginId: string) {
    return this.plugins.canAccessPlugin(accountId, workspaceId, pluginId)
  }

  hasPluginLoad(accountId: string, workspaceId: string, pluginId: string) {
    return this.plugins.hasPluginLoad(accountId, workspaceId, pluginId)
  }

  pluginLoadsFor(accountId: string, workspaceId: string) {
    return this.plugins.pluginLoadsFor(accountId, workspaceId)
  }

  forgetPluginLoads(pluginId: string) {
    return this.plugins.forgetPluginLoads(pluginId)
  }

  loadedPluginIds() {
    return this.plugins.loadedPluginIds()
  }

  setPluginLoad(accountId: string, workspaceId: string, pluginId: string, loaded: boolean, now = Date.now()) {
    return this.plugins.setPluginLoad(accountId, workspaceId, pluginId, loaded, now)
  }

  ensurePluginOwnerAssignments(pluginId: string, now = Date.now()) {
    return this.plugins.ensurePluginOwnerAssignments(pluginId, now)
  }

  removePluginPackage(_actorId: string, pluginId: string) {
    return this.plugins.removePluginPackage(_actorId, pluginId)
  }

  // ---------------------------------------------------------------------------
  // Record access, sharing, channel/member-view grants & batch permissions
  // ---------------------------------------------------------------------------

  recordIds(workspaceId: string, collection: string) {
    return this.recordAccessStore.recordIds(workspaceId, collection)
  }

  isRecordTakenByOtherWorkspace(workspaceId: string, collection: string, recordId: string): boolean {
    return this.recordAccessStore.isRecordTakenByOtherWorkspace(workspaceId, collection, recordId)
  }

  attach(
    workspaceId: string,
    collection: string,
    recordId: string,
    now = Date.now(),
    policy: ResourcePolicyInput = {},
  ) {
    return this.recordAccessStore.attach(workspaceId, collection, recordId, now, policy)
  }

  attachAs(
    workspaceId: string,
    collection: string,
    recordId: string,
    ownerAccountId: string,
    policy: ResourcePolicyInput = {},
    now = Date.now(),
  ) {
    return this.recordAccessStore.attachAs(workspaceId, collection, recordId, ownerAccountId, policy, now)
  }

  detachRecord(workspaceId: string, collection: string, recordId: string) {
    return this.recordAccessStore.detachRecord(workspaceId, collection, recordId)
  }

  /**
   * 批量后台任务（如 boot:plugins）专用：在 fn 的异步上下文内复用集合级 resource_policies 扫描结果，
   * 并让 attach / attachAs 对已存在记录跳过冗余写入。任何本地策略/授权变更都会即时失效对应缓存。
   */
  runWithPolicyReadScope<T>(fn: () => T): T {
    return this.core.runWithPolicyReadScope(fn)
  }

  /**
   * 批量同步策略注册：fn 内的所有 attach / attachAs / grant 合并到单个 SQLite 写事务（1 次 fsync），
   * 同 (workspace, collection) 的失效广播折叠为结束时一次，同时启用集合策略读作用域。
   */
  runPolicyBatch<T>(fn: () => T): T {
    return this.core.runWithPolicyReadScope(() => this.core.authorization.runBatch(fn))
  }

  canReadRecord(collection: string, recordId: string, record?: Record<string, unknown>, actorId?: string) {
    return this.recordAccessStore.canReadRecord(collection, recordId, record, actorId)
  }

  recordAccess(actorId: string, collection: string, recordId: string, record?: Record<string, unknown>) {
    return this.recordAccessStore.recordAccess(actorId, collection, recordId, record)
  }

  setRecordInheritance(actorId: string, collection: string, recordId: string, mode: 'inherit' | 'custom') {
    return this.recordAccessStore.setRecordInheritance(actorId, collection, recordId, mode)
  }

  setRecordAccessMode(
    actorId: string,
    collection: string,
    recordId: string,
    accessMode: 'private' | 'members',
    memberDefaultRole?: 'viewer' | 'editor',
  ) {
    return this.recordAccessStore.setRecordAccessMode(actorId, collection, recordId, accessMode, memberDefaultRole)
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
    return this.recordAccessStore.shareWithEmail(actorId, collection, recordId, email, role, collaboratorKind, now)
  }

  shareWithAccount(
    actorId: string,
    collection: string,
    recordId: string,
    targetAccountId: string,
    role: ResourceRole = 'editor',
    now = Date.now(),
  ) {
    return this.recordAccessStore.shareWithAccount(actorId, collection, recordId, targetAccountId, role, now)
  }

  revokeRecordGrant(
    actorId: string,
    collection: string,
    recordId: string,
    subjectType: 'account' | 'member_view' | 'channel',
    subjectId: string,
  ) {
    return this.recordAccessStore.revokeRecordGrant(actorId, collection, recordId, subjectType, subjectId)
  }

  grantChannel(
    actorId: string,
    collection: string,
    recordId: string,
    channelId: string,
    role: ResourceRole,
    now = Date.now(),
  ) {
    return this.recordAccessStore.grantChannel(actorId, collection, recordId, channelId, role, now)
  }

  listGrantableChannels(actorId: string, workspaceId: string) {
    return this.recordAccessStore.listGrantableChannels(actorId, workspaceId)
  }

  channelBatchParticipants(workspaceId: string, channelId: string) {
    return this.recordAccessStore.channelBatchParticipants(workspaceId, channelId)
  }

  cleanupChannelGrants(workspaceId: string, channelId: string): number {
    return this.recordAccessStore.cleanupChannelGrants(workspaceId, channelId)
  }

  grantMemberView(
    actorId: string,
    collection: string,
    recordId: string,
    viewId: string,
    role: ResourceRole,
    now = Date.now(),
  ) {
    return this.recordAccessStore.grantMemberView(actorId, collection, recordId, viewId, role, now)
  }

  memberViewGrantCount(workspaceId: string, viewId: string): number {
    return this.recordAccessStore.memberViewGrantCount(workspaceId, viewId)
  }

  freezeMemberViewGrants(
    actorId: string,
    workspaceId: string,
    viewId: string,
    memberIds: string[],
    now = Date.now(),
  ) {
    return this.recordAccessStore.freezeMemberViewGrants(actorId, workspaceId, viewId, memberIds, now)
  }

  revokeAllMemberViewGrants(actorId: string, workspaceId: string, viewId: string) {
    return this.recordAccessStore.revokeAllMemberViewGrants(actorId, workspaceId, viewId)
  }

  previewBatchRecordPermissions(
    actorId: string,
    collection: string,
    recordIds: string[],
  ): BatchPermissionPreviewResult {
    return this.recordAccessStore.previewBatchRecordPermissions(actorId, collection, recordIds)
  }

  batchUpdateRecordPermissions(
    actorId: string,
    input: BatchPermissionApplyInput,
    now = Date.now(),
  ): BatchPermissionApplyResult {
    return this.recordAccessStore.batchUpdateRecordPermissions(actorId, input, now)
  }

  // ---------------------------------------------------------------------------
  // Collection policy graph & inheritance queries
  // ---------------------------------------------------------------------------

  collectionExternalSharedIds(workspaceId: string, collection: string): Set<string> {
    return this.policyGraph.collectionExternalSharedIds(workspaceId, collection)
  }

  collectionOwnership(workspaceId: string, collection: string) {
    return this.policyGraph.collectionOwnership(workspaceId, collection)
  }

  collectionExternalCollaborators(workspaceId: string, collection: string): Set<string> {
    return this.policyGraph.collectionExternalCollaborators(workspaceId, collection)
  }

  recordInheritance(workspaceId: string, collection: string, recordId: string) {
    return this.policyGraph.recordInheritance(workspaceId, collection, recordId)
  }

  collectionInheritedSources(workspaceId: string, collection: string, directKeys: ReadonlySet<string>) {
    return this.policyGraph.collectionInheritedSources(workspaceId, collection, directKeys)
  }

  collectInheritingDescendants(workspaceId: string, collection: string, rootRecordId: string, maxCount = 2000) {
    return this.policyGraph.collectInheritingDescendants(workspaceId, collection, rootRecordId, maxCount)
  }

  collectionRecordOwners(workspaceId: string, collection: string) {
    return this.policyGraph.collectionRecordOwners(workspaceId, collection)
  }

  externallySharedRecords(actorId: string, workspaceId: string) {
    return this.policyGraph.externallySharedRecords(actorId, workspaceId)
  }

  // ---------------------------------------------------------------------------
  // Access requests
  // ---------------------------------------------------------------------------

  recordApproverIds(workspaceId: string, collection: string, recordId: string): string[] {
    return this.accessRequests.recordApproverIds(workspaceId, collection, recordId)
  }

  createAccessRequest(
    actorId: string,
    collection: string,
    recordId: string,
    requestedRoleRaw: unknown = 'viewer',
    noteRaw = '',
    now = Date.now(),
  ) {
    return this.accessRequests.createAccessRequest(actorId, collection, recordId, requestedRoleRaw, noteRaw, now)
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
    return this.accessRequests.listAccessRequests(actorId, opts)
  }

  decideAccessRequest(
    actorId: string,
    requestId: string,
    decision: 'approve' | 'reject',
    opts: { grantedRole?: AccessRequestRole; decisionNote?: string } = {},
    now = Date.now(),
  ): { request: AccessRequestRecord; approverIds: string[] } {
    return this.accessRequests.decideAccessRequest(actorId, requestId, decision, opts, now)
  }

  cancelAccessRequest(actorId: string, requestId: string, now = Date.now()): AccessRequestRecord {
    return this.accessRequests.cancelAccessRequest(actorId, requestId, now)
  }

  closeWorkspaceShards(): void {
    this.core.closeWorkspaceShards()
  }
}
