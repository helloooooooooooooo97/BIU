import type { DatabaseSync } from 'node:sqlite'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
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
  readonly sql: SqlDriverPort

  private readonly db: DatabaseSync
  private readonly core: StoreCore
  private readonly auth: AuthSessionStore
  private readonly workspaces: WorkspaceMemberStore
  private readonly plugins: PluginStore
  private readonly recordAccessStore: RecordAccessStore
  private readonly policyGraph: RecordPolicyGraphStore
  private readonly accessRequests: AccessRequestStore

  constructor(rawDb: DatabaseSync, sqlDriver?: SqlDriverPort) {
    this.core = new StoreCore(rawDb, sqlDriver)
    this.db = this.core.db
    this.sql = this.core.sql
    this.authorization = this.core.authorization
    this.activations = this.core.activations
    this.workspaces = new WorkspaceMemberStore(this.core, {
      revokeMcpForMember: (accountId, workspaceId, now) => this.auth.revokeMcpForMember(accountId, workspaceId, now),
      revokeMcpForMemberAsync: (accountId, workspaceId, now, tx) =>
        this.auth.revokeMcpForMemberAsync(accountId, workspaceId, now, tx),
      flushLastSeenUpdates: () => this.auth.flushLastSeenUpdates(),
      flushLastSeenUpdatesAsync: () => this.auth.flushLastSeenUpdatesAsync(),
    })
    this.auth = new AuthSessionStore(this.core, {
      listWorkspaces: (accountId) => this.workspaces.listWorkspaces(accountId),
      listWorkspacesAsync: (accountId) => this.workspaces.listWorkspacesAsync(accountId),
      createWorkspace: (ownerId, name, now, ownTransaction) =>
        this.workspaces.createWorkspace(ownerId, name, now, ownTransaction),
      createWorkspaceAsync: (ownerId, name, now, tx) =>
        this.workspaces.createWorkspaceAsync(ownerId, name, now, tx),
      listMembers: (actorId, workspaceId, now) => this.workspaces.members(actorId, workspaceId, now),
      listMembersAsync: (actorId, workspaceId, now) => this.workspaces.membersAsync(actorId, workspaceId, now),
      findMember: (actorId, workspaceId, memberId, now) =>
        this.workspaces.memberProfile(actorId, workspaceId, memberId, now),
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
      cleanupExternalMembership: (workspaceId, accountId) =>
        this.workspaces.cleanupExternalMembership(workspaceId, accountId),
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

  // ---------------------------------------------------------------------------
  // Native Async SqlDriverPort Facade Methods (ZERO Atomics.wait)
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

  createWorkspaceAsync(ownerId: string, name: string, now = Date.now()): Promise<Workspace> {
    return this.workspaces.createWorkspaceAsync(ownerId, name, now)
  }

  updateWorkspaceAsync(actorId: string, workspaceId: string, patch: { name?: string; avatar?: string }): Promise<Workspace> {
    return this.workspaces.updateWorkspaceAsync(actorId, workspaceId, patch)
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

  listWorkspacesAsync(accountId: string): Promise<Workspace[]> {
    return this.workspaces.listWorkspacesAsync(accountId)
  }

  canManageWorkspaceActivationAsync(accountId: string, workspaceId: string): Promise<boolean> {
    return this.workspaces.canManageWorkspaceActivationAsync(accountId, workspaceId)
  }

  canAccessPluginAsync(accountId: string, workspaceId: string, pluginId: string): Promise<boolean> {
    return this.plugins.canAccessPluginAsync(accountId, workspaceId, pluginId)
  }

  hasPluginLoadAsync(accountId: string, workspaceId: string, pluginId: string): Promise<boolean> {
    return this.plugins.hasPluginLoadAsync(accountId, workspaceId, pluginId)
  }

  setPluginLoadAsync(accountId: string, workspaceId: string, pluginId: string, loaded: boolean, now = Date.now()) {
    return this.plugins.setPluginLoadAsync(accountId, workspaceId, pluginId, loaded, now)
  }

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

  collectionRecordOwnersAsync(workspaceId: string, collection: string) {
    return this.policyGraph.collectionRecordOwnersAsync(workspaceId, collection)
  }

  externallySharedRecordsAsync(actorId: string, workspaceId: string) {
    return this.policyGraph.externallySharedRecordsAsync(actorId, workspaceId)
  }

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
