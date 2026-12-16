import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import type { Context } from 'cordis'
import type { ActorRoomContext, McpTenant } from './data-paths.ts'

export { isRegisteredBuiltinPlugin, registerBuiltinPluginLookup } from './builtin-plugins.ts'

export type ActivationResourceKind = 'plugin' | 'mcp' | 'skill'
export type ActivationScopeKind = 'account' | 'agent'
export type ActivationTargetMode = 'all' | 'selected' | 'manual'

export interface ActivationRule {
  enabled: boolean
  targetMode: ActivationTargetMode
  agentIds: string[]
  updatedBy?: string
  updatedAt?: number
}

export interface ResourceActivationRow {
  workspaceId: string
  resourceKind: ActivationResourceKind
  resourceId: string
  scopeKind: ActivationScopeKind
  accountId: string
  agentId: string
  enabled: boolean
  targetMode: ActivationTargetMode
  agentIds: string[]
  updatedBy: string
  updatedAt: number
}

export interface ResourceActivationBundle {
  personalRule: ActivationRule | null
  agentRules: Map<string, boolean>
}

export interface EffectiveViewerActivation {
  enabled: boolean
  targetMode: ActivationTargetMode
  agentIds: string[]
  source: 'personal' | 'legacy' | 'agent-only' | 'off'
  summary: string
  personalRule: ActivationRule | null
  agentOnIds: string[]
  agentOffIds: string[]
}

export interface EffectiveAgentActivation {
  active: boolean
  autoInject: boolean
  reason: 'agent-on' | 'agent-off' | 'all' | 'selected' | 'manual' | 'off'
  sourceLabel: string
}

export interface ResourceActivationStorePort {
  setRuleAsync?(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    scopeKind: ActivationScopeKind
    accountId?: string
    agentId?: string
    enabled: boolean
    targetMode?: ActivationTargetMode
    agentIds?: string[]
    updatedBy?: string
    now?: number
  }): Promise<ResourceActivationRow>
  clearRuleAsync?(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    scopeKind: ActivationScopeKind
    accountId?: string
    agentId?: string
  }): Promise<void>
  deleteResourceAsync?(resourceKind: ActivationResourceKind, resourceId: string, workspaceId?: string): Promise<void>
  deleteResourceForWorkspaceAsync?(
    workspaceId: string,
    resourceKind: ActivationResourceKind,
    resourceId: string,
  ): Promise<void>
  bundleForAsync?(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    accountId?: string
    agentOwnerAccountId?: string
  }): Promise<ResourceActivationBundle>
  bundlesForKindAsync?(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    accountId?: string
    agentOwnerAccountId?: string
  }): Promise<Map<string, ResourceActivationBundle>>
  hasAnyEnabledRuleAsync?(
    workspaceId: string,
    resourceKind: ActivationResourceKind,
    resourceId: string,
  ): Promise<boolean>
  hasAnyEnabledRuleAcrossWorkspacesAsync?(
    resourceKind: ActivationResourceKind,
    resourceId: string,
    exclude?: { workspaceId?: string; accountId?: string },
  ): Promise<boolean>
}

export type MaybePromise<T> = T | Promise<T>

export type AsyncifyPort<T> = {
  [K in keyof T]: NonNullable<T[K]> extends (...args: infer A) => infer R
    ? undefined extends T[K]
      ? ((...args: A) => MaybePromise<R>) | undefined
      : (...args: A) => MaybePromise<R>
    : T[K]
}

export interface RemoteCloudTargetPort {
  origin: string
  token: string
  workspaceId: string
}

export type PermissionAction =
  | 'resource:list'
  | 'resource:read'
  | 'resource:comment'
  | 'resource:create'
  | 'resource:create-child'
  | 'resource:update'
  | 'resource:move'
  | 'resource:delete'
  | 'resource:restore'
  | 'resource:share'
  | 'resource:manage-permissions'
  | 'workspace:invite'
  | 'workspace:remove-member'
  | 'workspace:update'
  | 'workspace:delete'

export type AuthzResourceRole = 'viewer' | 'commenter' | 'editor' | 'manager' | 'owner'
export type AuthzAccessMode = 'inherit' | 'private' | 'members'
export type AuthzWorkspaceRole = 'viewer' | 'member' | 'admin' | 'owner'
export type AuthzGrantSubjectType = 'account' | 'member_view' | 'channel'

export type AuthzActorScopeRule = {
  allowedCollections?: string[] | null
  allowedViews?: string[] | null
  maxRole?: AuthzResourceRole
  expiresAt?: number | null
  revokedAt?: number | null
}

export type AuthzActor =
  | { type: 'account'; accountId: string; workspaceId: string }
  | {
      type: 'agent'
      accountId: string
      delegatedBy: string
      workspaceId: string
      sessionId?: string
      invokerId?: string
      scope?: AuthzActorScopeRule
      roomContext?: ActorRoomContext
    }
  | {
      type: 'mcp'
      accountId: string
      delegatedBy: string
      workspaceId: string
      credentialId?: string
      invokerId?: string
      scope?: AuthzActorScopeRule
    }
  | { type: 'public-link'; shareTokenId: string; accountId?: string; workspaceId?: string }

export type AuthzAuthenticatedActor = Exclude<AuthzActor, { type: 'public-link' }>

export type AccountActorPort = AuthzAuthenticatedActor

export type AuthzResourceRef =
  | { type: 'workspace'; workspaceId: string }
  | { type: 'collection'; workspaceId: string; collection: string }
  | { type: 'record'; workspaceId: string; collection: string; recordId: string; record?: Record<string, unknown> }

export type AuthzRecordResourceRef = Extract<AuthzResourceRef, { type: 'record' }>

export type AuthzDecision =
  | {
      allowed: true
      effectiveRole: AuthzResourceRole
      source: 'ownership' | 'direct-grant' | 'member-view-grant' | 'channel-grant' | 'workspace-default' | 'inherited'
    }
  | {
      allowed: false
      reason:
        | 'UNAUTHENTICATED'
        | 'NOT_A_MEMBER'
        | 'WRONG_WORKSPACE'
        | 'UNKNOWN_RESOURCE'
        | 'PRIVATE_RESOURCE'
        | 'INSUFFICIENT_PERMISSION'
        | 'RELATION_CYCLE'
    }

export type AuthzResourcePolicyInput = {
  accessMode?: AuthzAccessMode
  memberDefaultRole?: 'viewer' | 'editor'
  parentCollection?: string
  parentRecordId?: string
}

export type AuthzInvalidationScope = {
  workspaceId?: string
  collection?: string
  recordId?: string
}

export type MemberViewMatcherPort = (workspaceId: string, viewId: string, accountId: string) => boolean
export type MemberViewMatcherAsyncPort = (workspaceId: string, viewId: string, accountId: string) => Promise<boolean>
export type MemberViewLockCheckerPort = (workspaceId: string, viewId: string) => boolean
export type MemberViewLockCheckerAsyncPort = (workspaceId: string, viewId: string) => Promise<boolean>

export interface AuthorizationPort {
  currentActorAsync(): Promise<AuthzAuthenticatedActor | null>
  authorizeAsync(actor: AuthzActor | null, action: PermissionAction, resource: AuthzResourceRef): Promise<AuthzDecision>
  requireCurrentAsync(action: PermissionAction, resource: AuthzResourceRef): Promise<AuthzDecision>
  preloadCollectionAsync(workspaceId: string, collection: string, accountId?: string): Promise<void>
  releaseCollection(workspaceId: string, collection: string, accountId?: string): void
  membershipKindAsync(accountId: string, workspaceId: string): Promise<'member' | 'external' | 'guest'>
  runBatchAsync<T>(fn: () => Promise<T>): Promise<T>
  validateMoveAsync(actor: AuthzActor, resource: AuthzRecordResourceRef, parent: AuthzRecordResourceRef | null): Promise<void>
  moveAsync(
    actor: AuthzActor,
    resource: AuthzRecordResourceRef,
    parent: AuthzRecordResourceRef | null,
    options?: { inheritOnExpand?: boolean },
  ): Promise<{ scopeExpanded: boolean; preservedPrivate: boolean }>
  detachPurgedParentsAsync(workspaceId: string, parentCollection: string, parentRecordIds: string[]): Promise<number>
  onInvalidate(fn: (scope?: AuthzInvalidationScope) => void): () => void
  invalidateWorkspace(workspaceId: string): void
  invalidateAll(): void
  setMemberViewLockChecker(checker: MemberViewLockCheckerPort): void
  setMemberViewLockCheckerAsync(checker: MemberViewLockCheckerAsyncPort): void
  setMemberViewMatcherAsync(matcher: MemberViewMatcherAsyncPort): void
  /** @deprecated Legacy optional sync mock hooks kept only for backwards compatibility with existing callers/tests. */
  currentActor?(): AuthzAuthenticatedActor | null
  /** @deprecated Legacy optional sync mock hooks kept only for backwards compatibility with existing callers/tests. */
  authorize?(actor: AuthzActor | null, action: PermissionAction, resource: AuthzResourceRef): AuthzDecision
}

export type AccountAuthorizationPort = AuthorizationPort

export interface AccountWorkspaceMembershipPort {
  active: string | null
  home: string | null
  mine: Set<string>
  any: Set<string>
  strict: boolean
}

export interface AccountActivityInputPort {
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
}

export interface WorkspaceMemberRowPort {
  id: string
  name: string
  display_name: string
  avatar: string
  email: string
  role: string
  member_kind: 'member' | 'external' | 'guest'
  created_at: number
  last_active_at?: number
  status?: 'online' | 'active' | 'expired'
}

export interface WorkspacePrefsPort {
  starredViews: unknown[]
  starredRecords: unknown[]
  pinnedAgents: string[]
  viewOrder?: Record<string, string[]>
  theme?: string
  accent?: string
  pagePrefs?: Record<string, unknown>
}

export interface WorkspacePrefsPatchPort {
  starredViews?: unknown
  starredRecords?: unknown
  pinnedAgents?: unknown
  viewOrder?: unknown
  theme?: unknown
  accent?: unknown
  pagePrefs?: unknown
}

export interface PluginTakedownPort {
  pluginId: string
  reason: string
  byAccountId: string
  createdAt: number
}

export interface UserPluginInstallPort {
  pluginId: string
  versionHash: string
  versionLabel: string
  manifest: Record<string, unknown>
  enabled: boolean
  installedAt: number
  updatedAt: number
}

export interface PublicPluginReleasePort {
  pluginId: string
  versionHash: string
  versionLabel: string
  authorAccountId: string
  authorName: string
  manifest: Record<string, unknown>
  approvedBy: string
  approvedAt: number
}

export interface PublicPluginSubmissionPort {
  id: string
  pluginId: string
  versionHash: string
  versionLabel: string
  workspaceId: string
  submittedBy: string
  submitterName: string
  note: string
  status: 'pending' | 'approved' | 'rejected' | 'revoked'
  promoteBuiltin: boolean
  reviewedBy: string
  reviewNote: string
  manifest: Record<string, unknown>
  createdAt: number
  reviewedAt: number
}

export type BatchPermissionSubjectPort =
  | { subjectType: 'account'; subjectId: string }
  | { subjectType: 'member_view'; subjectId: string }
  | { subjectType: 'channel'; subjectId: string }

export interface BatchPermissionApplyInputPort {
  collection: string
  recordIds: string[]
  mode: 'grant' | 'revoke' | 'access_mode'
  subjects?: BatchPermissionSubjectPort[]
  role?: AuthzResourceRole
  accessMode?: 'private' | 'members'
  memberDefaultRole?: 'viewer' | 'editor'
}

export interface BatchPermissionPreviewPort {
  collection: string
  totalCount: number
  manageableCount: number
  skippedCount: number
  manageableIds: string[]
}

export interface BatchPermissionApplyResultPort {
  collection: string
  totalCount: number
  updatedCount: number
  skippedCount: number
  updatedIds: string[]
}

export interface RecordInheritanceInfoPort {
  mode: 'inherit' | 'custom'
  hasParent: boolean
  parent: { collection: string; recordId: string } | null
  ancestors: Array<{ collection: string; recordId: string }>
}

export interface AccountStorePort {
  readonly sql?: { readonly dialect?: SqlDialect | string }
  readonly authorization?: AuthorizationPort
  readonly activations?: ResourceActivationStorePort
  /** Pure in-memory non-DB helper returning the last known active workspace ID. */
  peekActiveWorkspaceId?(): string | null
  /** Pure in-memory cache invalidation helper for an account. */
  invalidateAccountCaches?(accountId: string): void
  /** Pure in-memory buffered activity recorder. */
  recordActivity?(input: AccountActivityInputPort): void
  /** Pure in-memory ALS read-scope wrapper for batch background tasks. */
  runWithPolicyReadScope?<T>(fn: () => T): T
  accountByTokenAsync?(token: string): Promise<{ id: string } | null>
  sessionIdByTokenAsync?(token: string): Promise<string | null>
  isSessionActiveAsync?(accountId: string, sessionId: string): Promise<boolean>
  isMemberAsync?(accountId: string, workspaceId: string): Promise<boolean>
  isSuperAdminAsync?(accountId?: string | null): Promise<boolean>
  canAccessPluginAsync?(accountId: string, workspaceId: string, pluginId: string): Promise<boolean>
  hasUserPluginInstallAsync?(accountId: string, workspaceId: string, pluginId: string): Promise<boolean>
  getUserPluginInstallAsync?(
    accountId: string,
    workspaceId: string,
    pluginId: string,
  ): Promise<UserPluginInstallPort | null>
  listUserPluginInstallsAsync?(accountId: string, workspaceId: string): Promise<UserPluginInstallPort[]>
  setUserPluginInstallAsync?(
    accountId: string,
    workspaceId: string,
    pluginId: string,
    input: {
      versionHash: string
      versionLabel?: string
      manifest?: unknown
      enabled?: boolean
    },
    now?: number,
  ): Promise<void>
  setUserPluginInstallEnabledAsync?(
    accountId: string,
    workspaceId: string,
    pluginId: string,
    enabled: boolean,
    now?: number,
  ): Promise<void>
  removeUserPluginInstallAsync?(accountId: string, workspaceId: string, pluginId: string): Promise<void>
  hasAnyUserPluginInstallAsync?(pluginId: string, onlyEnabled?: boolean): Promise<boolean>
  anyActiveUserPluginVersionAsync?(pluginId: string): Promise<string | null>
  pinnedPluginVersionAsync?(accountId: string, workspaceId: string, pluginId: string): Promise<string | null>
  pluginLoadsForAsync?(accountId: string, workspaceId: string): Promise<string[]>
  forgetPluginLoadsAsync?(pluginId: string, workspaceId?: string): Promise<void>
  loadedPluginIdsAsync?(): Promise<string[]>
  setPluginLoadAsync?(
    accountId: string,
    workspaceId: string,
    pluginId: string,
    loaded: boolean,
    now?: number,
  ): Promise<void>
  removePluginPackageAsync?(actorId: string, pluginId: string, workspaceId?: string): Promise<void>
  isPluginTakenDownAsync?(pluginId: string): Promise<boolean>
  getPluginTakedownAsync?(pluginId: string): Promise<PluginTakedownPort | null>
  setPluginTakedownAsync?(
    pluginId: string,
    active: boolean,
    opts?: { reason?: string; byAccountId?: string; now?: number },
  ): Promise<void>
  isPublicPluginAsync?(pluginId: string): Promise<boolean>
  isPublicPluginReleaseAsync?(pluginId: string, versionHash: string): Promise<boolean>
  listPublicPluginReleasesAsync?(
    pluginId?: string,
    opts?: { includeTakenDown?: boolean },
  ): Promise<PublicPluginReleasePort[]>
  submitPublicPluginAsync?(
    input: {
      pluginId: string
      versionHash: string
      versionLabel?: string
      workspaceId?: string
      submittedBy: string
      note?: string
      manifest?: unknown
    },
    now?: number,
  ): Promise<PublicPluginSubmissionPort>
  listPublicPluginSubmissionsAsync?(opts?: {
    status?: string
    pluginId?: string
    submittedBy?: string
  }): Promise<PublicPluginSubmissionPort[]>
  reviewPublicPluginSubmissionAsync?(
    submissionId: string,
    decision: {
      approve: boolean
      promoteBuiltin?: boolean
      reviewNote?: string
      reviewerId: string
    },
    now?: number,
  ): Promise<PublicPluginSubmissionPort>
  revokePublicPluginAsync?(pluginId: string, versionHash?: string, actorId?: string, now?: number): Promise<void>
  canReadRecordAsync?(
    collection: string,
    recordId: string,
    record?: Record<string, unknown>,
    actorId?: string,
  ): Promise<boolean>
  recordAccessAsync?(
    actorId: string,
    collection: string,
    recordId: string,
    record?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>
  activeWorkspaceIdAsync?(): Promise<string | null>
  homeWorkspaceIdAsync?(): Promise<string | null>
  accountActiveWorkspaceAsync?(accountId: string): Promise<string | null>
  activeLocalActorAsync?(requestedWorkspaceId?: string): Promise<{ accountId: string; workspaceId: string } | null>
  tenantForRecordAsync?(collection: string, recordId: string): Promise<{ workspaceId: string; accountId: string } | null>
  resolveMcpCredentialAsync?(token: string): Promise<McpTenant | null>
  auditMcpAsync?(tenant: McpTenant, toolName: string, success: boolean): Promise<void>
  workspaceOwnerIdAsync?(workspaceId: string): Promise<string | null>
  workspacePersonAsync?(
    actorId: string,
  ): Promise<{ accountId: string; workspaceId: string; name: string; avatar?: string } | null>
  workspacePrefsAsync?(actorId: string, workspaceId?: string): Promise<WorkspacePrefsPort>
  saveWorkspacePrefsAsync?(
    actorId: string,
    patch: WorkspacePrefsPatchPort,
    requestedWorkspaceId?: string,
  ): Promise<WorkspacePrefsPort>
  rememberLanMemberAsync?(workspaceId: string, deviceCode: string, now?: number): Promise<{ id: string; name: string } | null>
  membershipAsync?(): Promise<AccountWorkspaceMembershipPort>
  recordIdsAsync?(workspaceId: string, collection: string): Promise<Set<string>>
  attachAsync?(
    workspaceId: string,
    collection: string,
    recordId: string,
    now?: number,
    policy?: AuthzResourcePolicyInput,
  ): Promise<void>
  attachAsAsync?(
    workspaceId: string,
    collection: string,
    recordId: string,
    ownerAccountId: string,
    policy?: AuthzResourcePolicyInput,
    now?: number,
  ): Promise<void>
  detachRecordAsync?(workspaceId: string, collection: string, recordId: string): Promise<void>
  collectionRecordOwnersAsync?(workspaceId: string, collection: string): Promise<Map<string, string>>
  collectionOwnershipAsync?(
    workspaceId: string,
    collection: string,
  ): Promise<Map<string, 'personal' | 'workspace' | 'shared'>>
  collectionExternalCollaboratorsAsync?(workspaceId: string, collection: string): Promise<Set<string>>
  collectionExternalSharedIdsAsync?(workspaceId: string, collection: string): Promise<Set<string>>
  collectionInheritedSourcesAsync?(
    workspaceId: string,
    collection: string,
    directKeys: ReadonlySet<string>,
  ): Promise<Map<string, { collection: string; recordId: string }>>
  recordInheritanceAsync?(
    workspaceId: string,
    collection: string,
    recordId: string,
  ): Promise<RecordInheritanceInfoPort>
  collectInheritingDescendantsAsync?(
    workspaceId: string,
    collection: string,
    rootRecordId: string,
    maxCount?: number,
  ): Promise<Array<{ collection: string; recordId: string; parentCollection: string; parentRecordId: string }>>
  isRecordTakenByOtherWorkspaceAsync?(workspaceId: string, collection: string, recordId: string): Promise<boolean>
  isExternalShareAllowedAsync?(workspaceId: string, collection: string): Promise<boolean>
  externallySharedRecordsAsync?(
    actorId: string,
    workspaceId: string,
  ): Promise<Array<{ collection: string; record_id: string }>>
  memberRoleAsync?(accountId: string, workspaceId: string): Promise<string | null>
  memberByIdAsync?(workspaceId: string, accountId: string): Promise<WorkspaceMemberRowPort | null>
  membersAsync?(actorId: string, workspaceId: string, now?: number): Promise<WorkspaceMemberRowPort[]>
  memberViewGrantCountAsync?(workspaceId: string, viewId: string): Promise<number>
  memberViewGrantCountsAsync?(workspaceId: string): Promise<Map<string, number>>
  listGrantableChannelsAsync?(
    actorId: string,
    workspaceId: string,
  ): Promise<Array<{ id: string; name: string; memberCount: number; accessMode: 'private' | 'workspace'; grantCount: number }>>
  freezeMemberViewGrantsAsync?(
    actorId: string,
    workspaceId: string,
    viewId: string,
    memberIds: string[],
    now?: number,
  ): Promise<{ frozenRecords: number; expandedGrants: number }>
  revokeAllMemberViewGrantsAsync?(
    actorId: string,
    workspaceId: string,
    viewId: string,
  ): Promise<{ revokedRecords: number }>
  previewBatchRecordPermissionsAsync?(
    actorId: string,
    collection: string,
    recordIds: string[],
  ): Promise<BatchPermissionPreviewPort>
  batchUpdateRecordPermissionsAsync?(
    actorId: string,
    input: BatchPermissionApplyInputPort,
    now?: number,
  ): Promise<BatchPermissionApplyResultPort>
  canManageWorkspaceActivationAsync?(accountId: string, workspaceId: string): Promise<boolean>
}

/**
 * Async-ready account store contract for future distributed/async DB drivers (e.g. Postgres).
 * Keeps sync `AccountStorePort` intact for zero breakage at existing synchronous call sites.
 */
export type AsyncAccountStorePort = AsyncifyPort<AccountStorePort>

/**
 * Wraps a synchronous (or already async) `AccountStorePort` into an `AsyncAccountStorePort`
 * whose method calls return Promises while preserving `this` binding and non-function properties.
 */
export function toAsyncAccountStore(store: AccountStorePort | AsyncAccountStorePort): AsyncAccountStorePort {
  return new Proxy(store as AsyncAccountStorePort, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (typeof value === 'function') {
        return (...args: unknown[]) => Promise.resolve(value.apply(target, args))
      }
      return value
    },
  })
}

export interface CloudConnectionPort {
  localAccountId: string
  origin: string
  remoteAccountId: string
  remoteName: string
  remoteEmail: string
  token: string
  connectedAt: number
}

/**
 * Explicit desktop-only cloud-bridge port (`'cloudBridge'`), registered ONLY by
 * `@biu/host-account/desktop-cloud-link` under `profiles: ["desktop"]`.
 * Absent in `cloud-api` and `cloud-worker` profiles.
 */
export interface CloudBridgePort {
  configuredCloudOrigin(): string
  setConfiguredCloudOrigin(raw: string): string
  workspaceLocation(workspaceId: string): 'device' | 'cloud'
  cloudConnection(localAccountId: string): CloudConnectionPort | null
  linkedCloud(localAccountId?: string): { origin: string; token: string } | null
  resolveCloudTarget(workspaceId?: string, localAccountId?: string): RemoteCloudTargetPort | null
  markCloudWorkspace(workspaceId: string): void
  listCloudConnections?(localAccountId: string): Array<CloudConnectionPort & { active: boolean }>
  relayAccount?(
    route: unknown,
    localAccountId: string,
    path: string,
    opts?: { body?: unknown; workspaceId?: string },
  ): Promise<{ status: number; payload: Record<string, unknown> } | null>
  proxyWorkspaceJson?(
    localAccountId: string,
    path: string,
    opts?: { method?: string; body?: unknown },
  ): Promise<{ status: number; ok: boolean; payload: Record<string, unknown> }>
  purgeWorkspaceCache?(workspaceId: string): void
}

export interface AccountServicePort {
  store?: AccountStorePort
  authorization?: AuthorizationPort
  isLocalAsync?(collection: string, id: string): Promise<boolean>
  markLocalAsync?(collection: string, id: string): Promise<void>
  /** @deprecated Prefer `getCloudBridgePort(ctx)` */
  workspaceLocation?(workspaceId: string): 'device' | 'cloud'
  /** @deprecated Prefer `getCloudBridgePort(ctx)` */
  cloudConnection?(localAccountId: string): { origin: string; token: string } | null
  /** @deprecated Prefer `getCloudBridgePort(ctx)` */
  linkedCloud?(localAccountId?: string): { origin: string; token: string } | null
  /** @deprecated Prefer `getCloudBridgePort(ctx)` */
  resolveCloudTarget?(workspaceId?: string, localAccountId?: string): RemoteCloudTargetPort | null
}

export interface ChatEffectivePort {
  effective: {
    agentMode?: string
    extraTools?: string[]
  }
}

export interface ChatServicePort {
  resolveLlm?<T = unknown>(sessionId?: string | null): T
  resolveEffective?(sessionId?: string | null): ChatEffectivePort
  contextWindowFor?(sessionId: string): string
}

export interface NoticesServicePort {
  markSourceRead?(key: string): unknown
  push?(input: {
    title: string
    body?: string
    kind: 'approval' | 'task' | 'session' | 'channel' | 'system' | 'access_request' | string
    href?: string
    sourceKey?: string
    accountId?: string
    workspaceId?: string
    content?: unknown
  }): unknown
  updateBySource?(
    sourceKey: string,
    workspaceId: string,
    updater: (prev: { title: string; body: string; content?: unknown; read: boolean }) => {
      title?: string
      body?: string
      content?: unknown
      read?: boolean
    },
  ): number
}

export interface PluginStorePort {
  list?(): Promise<Array<{ id: string; name: string; enabled: boolean; builtin?: boolean }>>
  syncActivationMount?(id: string): Promise<void>
  openPlugin?(id: string): Promise<unknown>
  close?(id: string): Promise<void>
  isBuiltin?(id: string): boolean
  isTakenDown?(pluginId: string): boolean
}

export interface McpPort {
  listServers?(): Array<{
    id: string
    status: string
    enabled: boolean
    builtin: boolean
    toolCount: number
    totalToolCount: number
    error?: string
  }>
  listServersAsync?(): Promise<
    Array<{
      id: string
      status: string
      enabled: boolean
      builtin: boolean
      toolCount: number
      totalToolCount: number
      error?: string
    }>
  >
  configOf?(id: string): { enabled: boolean }
  syncActivationConnection?(id: string): Promise<void>
}

export interface SkillsPort {
  list?(): Array<{ id: string; name: string; description: string; source: string; enabled: boolean }>
  listAsync?(): Promise<Array<{ id: string; name: string; description: string; source: string; enabled: boolean }>>
}

export interface HttpBroadcastPort {
  broadcast?(type: string, payload: unknown, workspaceId?: string, accountId?: string): void
  broadcastAccount?(accountId: string, type: string, payload: unknown): void
}

export interface SessionsPort {
  peek?(id: string): {
    events?: Array<{ type?: string; turn?: number; [key: string]: unknown }>
    project?: { path?: string; [key: string]: unknown }
    [key: string]: unknown
  } | undefined
  get?(id: string): Promise<{
    events?: Array<{ type?: string; turn?: number; [key: string]: unknown }>
    project?: { path?: string; [key: string]: unknown }
    [key: string]: unknown
  } | undefined>
  append?(id: string, body: unknown): Promise<unknown>
}

export interface DatabasePort {
  touchActor?(collection: string, recordId: string): Promise<void>
  notifyShareChange?(): void
  bump?(path?: string): void
  collectionsList?(): Array<{ id: string; path: string; label?: string; view?: unknown }>
  purgeWorkspaceCaches?(path?: string): void
  list?(
    path: string,
    filter?: Record<string, unknown>,
    page?: { columns?: string[]; limit?: number; offset?: number },
  ): Promise<{ items?: Array<Record<string, unknown>> }>
  read?(path: string): Promise<{ value?: Record<string, unknown> }>
  action?(
    path: string,
    actionId: string,
    args?: Record<string, unknown>,
  ): Promise<{ result?: Record<string, unknown> }>
  collection?(path: string):
    | {
        label?: string
        schema?: { labelField?: string }
        get?: (id: string) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null
      }
    | undefined
  viewCatalog?: { viewsFor(path: string): Array<{ id?: unknown; name?: unknown }> }
}

export interface FsPort {
  workspace: { resolve: (p: string) => string }
  effectiveRoot?(): string
  resolveIn: (r: string, p: string) => string
  readIn: (r: string, p: string) => Promise<string>
  writeIn: (r: string, p: string, c: string) => Promise<unknown>
  listIn: (r: string, p: string) => Promise<string[]>
}

export interface LlmPort {
  forConfig?<TConfig = unknown, TClient = unknown>(config: TConfig): TClient
}

export interface ToolsInvokePort {
  invoke?(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
}

export interface AgentsPort {
  create?(sessionId?: string): Promise<{
    sessionId: string
    send: (text: string, opts?: unknown) => Promise<{ text: string; steps?: unknown[] }>
    cancel?: () => void
    dispose?: () => void
  }>
  get?(id: string): {
    sessionId?: string
    send?: (text: string, opts?: unknown) => Promise<{ text: string; steps?: unknown[] }>
    cancel?: () => void
    dispose?: () => void
  } | undefined
}

// ============================================================================
// Backend Infrastructure Ports (Single-node Local vs Multi-node Distributed)
// ============================================================================

export interface RealtimeMessage<T = unknown> {
  channel: string
  payload: T
  originNodeId?: string
  ts: number
}

export interface WsTicketRecord {
  accountId: string
  workspaceId: string
  sessionToken: string
  exp: number
}

export interface RateLimitCheckResult {
  allowed: boolean
  remaining: number
  retryAfterSec: number
}

export interface RealtimeBusPort {
  readonly driver: string
  readonly nodeId: string
  /** True for cross-node distributed drivers (e.g. Redis); false/omitted for single-node in-memory drivers. */
  readonly isDistributed?: boolean
  publish<T = unknown>(channel: string, payload: T): Promise<void> | void
  subscribe<T = unknown>(channel: string, handler: (message: RealtimeMessage<T>) => void): () => void
  issueWsTicket(input: {
    accountId: string
    workspaceId: string
    sessionToken: string
    ttlMs?: number
    now?: number
  }): Promise<{ ticket: string; exp: number; workspaceId: string }> | { ticket: string; exp: number; workspaceId: string }
  consumeWsTicket(ticket: string, now?: number): Promise<WsTicketRecord | null> | WsTicketRecord | null
  checkRateLimit(
    key: string,
    opts: { windowMs: number; maxAttempts: number; now?: number },
  ): Promise<RateLimitCheckResult> | RateLimitCheckResult
  setEphemeral(key: string, value: string, ttlMs: number): Promise<void> | void
  getEphemeral(key: string): Promise<string | null> | string | null
  deleteEphemeral(key: string): Promise<void> | void
  acquireLock(key: string, owner: string, ttlMs: number): Promise<boolean> | boolean
  releaseLock(key: string, owner: string): Promise<boolean> | boolean
}

export interface BlobObjectMeta {
  key: string
  size: number
  contentType?: string
  etag?: string
  updatedAt?: number
}

export interface BlobSignedTicket {
  uid: string
  ws: string
  exp: number
  sig: string
}

export interface BlobScopeOptions {
  /** Logical storage namespace (e.g. 'assets', 'channel-uploads', 'artifacts/<sessionId>', 'skills', 'plugins'). */
  namespace?: string
  /** Local filesystem root override used only by single-node local drivers; ignored by distributed cloud drivers. */
  rootDir?: string
}

export interface BlobStorePort {
  readonly driver: string
  /** True for cross-node distributed object storage drivers (e.g. S3); false/omitted for single-node local drivers. */
  readonly isDistributed?: boolean
  put(
    key: string,
    data: Buffer | Uint8Array | string,
    opts?: BlobScopeOptions & { contentType?: string },
  ): Promise<BlobObjectMeta>
  get(key: string, opts?: BlobScopeOptions): Promise<Buffer | null>
  head(key: string, opts?: BlobScopeOptions): Promise<BlobObjectMeta | null>
  delete(key: string, opts?: BlobScopeOptions): Promise<boolean>
  list(prefix?: string, opts?: BlobScopeOptions): Promise<string[]>
  putCas(
    data: Buffer | Uint8Array,
    opts?: BlobScopeOptions & { ext?: string; hint?: string },
  ): Promise<{ hash: string; name: string; size: number }>
  getCas(name: string, opts?: BlobScopeOptions): Promise<Buffer | null>
  signAssetTicket(input: { accountId: string; workspaceId: string; ttlMs?: number; now?: number }): BlobSignedTicket
  verifyAssetTicket(query: URLSearchParams, now?: number): { accountId: string; workspaceId: string } | null
  resolveDownloadUrl(name: string, ticket?: BlobSignedTicket): string
}

export interface AgentDispatchPort {
  readonly driver: string
  readonly isDistributed?: boolean
  dispatchSessionTurn(input: {
    sessionId: string
    prompt: string
    workspaceId?: string
    accountId?: string
    locale?: string
    traceId?: string
    clientRoute?: string
  }): Promise<{ text: string; sessionId: string; steps?: number }>
  cancelSessionTurn?(sessionId: string): Promise<boolean> | boolean
}

export type SqlDialect = 'sqlite' | 'postgres'
export type SqlRow = Record<string, unknown>

export interface SqlRunResult {
  changes: number
  lastInsertRowid?: number | string
}

export interface SqlHealthResult {
  ok: boolean
  dialect: SqlDialect
  latencyMs: number
  error?: string
}

export interface SqlBatchQuery {
  sql: string
  params?: readonly unknown[]
  single?: boolean
}

export interface SqlBatchStatement {
  sql: string
  params?: readonly unknown[]
}

export interface SqlTx {
  readonly dialect: SqlDialect
  query<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]>
  queryOne<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null>
  execute(sql: string, params?: readonly unknown[]): Promise<SqlRunResult>
  execRaw(sql: string): Promise<void>
  queryNative?<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]>
  queryOneNative?<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null>
  executeNative?(sql: string, params?: readonly unknown[]): Promise<SqlRunResult>
}

export interface SqlDriverPort {
  readonly driver: string
  readonly dialect: SqlDialect
  readonly isDistributed: boolean
  query<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]>
  queryOne<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null>
  execute(sql: string, params?: readonly unknown[]): Promise<SqlRunResult>
  execRaw(sql: string): Promise<void>
  transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T>
  forWorkspace(workspaceId: string): SqlDriverPort
  forEvents(workspaceId?: string): SqlDriverPort
  hasWorkspace(workspaceId: string): Promise<boolean>
  dropWorkspace(workspaceId: string): Promise<void>
  queryBatch?(queries: readonly SqlBatchQuery[]): Promise<unknown[]>
  executeBatch?(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]>
  queryNative?<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]>
  queryOneNative?<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null>
  executeNative?(sql: string, params?: readonly unknown[]): Promise<SqlRunResult>
  /**
   * Optional desktop-only hook allowing local SQLite drivers to adopt legacy `.biu/assets`
   * trees into the CAS ledger before running asset GC. Cloud/distributed drivers omit this.
   */
  adoptLegacyAssets?(): Promise<void> | void
  healthCheck(): Promise<SqlHealthResult>
  close(): Promise<void>
}

declare module 'cordis' {
  interface Context {
    sqlDriver: SqlDriverPort
  }
}

// ============================================================================
// Runtime Observability Port
// ============================================================================

export interface SqlMetricEvent {
  sql: string
  op: 'get' | 'all' | 'run' | 'exec' | 'tx' | 'iterate'
  durationMs: number
  rows?: number
  errorCode?: string | number
  isBeginTx?: boolean
  isEndTx?: boolean
}

export interface OutboundFetchInput {
  method: string
  url: string
  status: number
  durationMs: number
  error?: string
}

export interface OutboundTraceCall {
  method: string
  target: string
  status: number
  durationMs: number
  error?: string
}

export interface OutboundTargetSummary {
  method: string
  target: string
  count: number
  errors: number
  p95Ms: number
  maxMs: number
}

export interface OutboundDiagnosticsSnapshot {
  totalRequests: number
  errors: number
  timeouts: number
  p50Ms: number
  p95Ms: number
  topTargets: OutboundTargetSummary[]
}

export type TraceSpanKind =
  | 'auth'
  | 'sql'
  | 'outbound'
  | 'llm'
  | 'mcp'
  | 'subprocess'
  | 'compress'
  | 'ws'
  | 'storage'
  | 'handler'

export type TraceKind = 'http' | 'agent' | 'ws' | 'task'

export interface TraceSpanRecord {
  spanId: string
  parentSpanId?: string
  kind: TraceSpanKind
  name: string
  startOffsetMs: number
  durationMs: number
  status: 'ok' | 'error'
  meta?: Record<string, string | number | boolean>
}

export interface ClientRouteFetchItem {
  traceId?: string
  method: string
  path: string
  status?: number
  startOffsetMs: number
  durationMs: number
  error?: boolean
}

export interface ClientRouteTraceSample {
  navId: string
  route: string
  rawPath?: string
  trigger: 'initial' | 'push' | 'replace' | 'popstate' | 'action'
  startedAt: number
  durationMs: number
  fetchCount: number
  errorCount: number
  fetches?: ClientRouteFetchItem[]
}

export interface RequestTraceContext {
  traceId: string
  startedAt: number
  method: string
  pattern: string
  workspaceId: string
  parentTraceId?: string
  clientRoute?: string
  kind?: TraceKind
  authMs: number
  sqlMs: number
  sqlCount: number
  compressMs: number
  topSql: Array<{ fingerprint: string; durationMs: number }>
  outboundMs?: number
  outboundCount?: number
  topOutbound?: OutboundTraceCall[]
  spans?: TraceSpanRecord[]
  spanCount?: number
}

export interface CacheStatSnapshot {
  name: string
  size: number
  maxSize: number
  utilization: number
  hits?: number
  misses?: number
  hitRate?: number
}

export type RumMetricName = 'LCP' | 'INP' | 'CLS' | 'TTFB' | 'FCP'
export type RumRating = 'good' | 'needs-improvement' | 'poor'

export interface RumMetricSummary {
  count: number
  p50: number
  p75: number
  p95: number
  max: number
  goodRate: number
}

export interface RumRouteSummary {
  route: string
  count: number
  lcpP75Ms?: number
  inpP75Ms?: number
  clsP75?: number
  ttfbP75Ms?: number
}

export interface RumLongTasksSummary {
  count: number
  maxMs: number
  totalBlockingMs: number
}

export interface RumLongTaskSample {
  route: string
  durationMs: number
  blockingMs: number
  script?: string
  name?: string
  ts: number
}

export interface RumSlowFetchSample {
  path: string
  durationMs: number
  status?: number
  route: string
  ts: number
  traceId?: string
  navId?: string
}

export interface RumMarkSummary {
  count: number
  p50Ms: number
  p95Ms: number
  maxMs: number
}

export interface RumDiagnosticsSnapshot {
  totalSamples: number
  metrics: Partial<Record<RumMetricName, RumMetricSummary>>
  byRoute: RumRouteSummary[]
  longTasks?: RumLongTasksSummary
  marks?: Record<string, RumMarkSummary>
  topLongTasks?: RumLongTaskSample[]
  slowFetches?: RumSlowFetchSample[]
  routeTraces?: ClientRouteTraceSample[]
}

export interface DiagnosticsInsight {
  id: string
  severity: 'warn' | 'critical' | 'info'
  title: string
  detail: string
}

export interface HotSqlEntry {
  fingerprint: string
  count: number
  totalMs: number
  avgMs: number
  maxMs: number
  lastRoute: string
  lastSeenAt: number
}

export interface SqlExplainStep {
  id: number
  parent: number
  detail: string
  isFullScan: boolean
  usesIndex: boolean
  usesTempBTree: boolean
}

export interface SqlExplainResult {
  normalizedSql: string
  preparedSql: string
  steps: SqlExplainStep[]
  summary: {
    hasFullScan: boolean
    hasTempBTree: boolean
    indexCount: number
  }
}

export interface DiagnosticsServerLogItem {
  ts: number
  level: 'warn' | 'error'
  scope: string
  message: string
  traceId?: string
  workspaceId?: string
}

export interface DiagnosticsClientErrorItem {
  ts: number
  level: 'warn' | 'error'
  source: string
  message: string
  stack?: string
  route?: string
  traceId?: string
  navId?: string
}

export interface DiagnosticsSnapshot {
  ts: number
  window: '5m' | '15m' | '60m'
  health: 'healthy' | 'degraded' | 'critical'
  healthReasons: string[]
  runtime: {
    profile: string
    nodeVersion: string
    pid: number
    uptimeSec: number
    uvThreadpoolSize: number
    eventLoop: { p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number; utilization?: number }
    libuvQueueMs: { latest: number; p95: number; max: number }
    memory: {
      rssBytes: number
      heapUsedBytes: number
      heapTotalBytes: number
      externalBytes: number
      arrayBuffersBytes: number
      heapLimitBytes?: number
      heapUsageRatio?: number
      heapGrowthMbPerMin?: number
      rssGrowthMbPerMin?: number
    }
    gc: { count: number; totalPauseMs: number; maxPauseMs: number; byKind: Record<string, { count: number; totalMs: number }> }
    cpu: { userMs: number; systemMs: number }
    dbFiles: {
      biuBytes: number
      biuWalBytes: number
      eventsBytes: number
      eventsWalBytes: number
      poolConnections: number
      poolRefs: number
      workspaceWalBytes?: number
      maxWorkspaceWalBytes?: number
    }
    activeResources?: { total: number; byType: Record<string, number> }
    processHealth?: {
      unhandledRejections: number
      uncaughtExceptions: number
      warnings: number
      maxListenersWarnings: number
      lastWarning?: string
      lastRejection?: string
    }
  }
  timeseries: Array<{
    ts: number
    elP95Ms: number
    elMaxMs: number
    elUtilization?: number
    libuvMs: number
    heapUsedMb: number
    rssMb: number
    httpRps: number
    httpP95Ms: number
    wsConnections: number
    sqlQps: number
    activeAgents: number
  }>
  http: {
    totalRequests: number
    inFlight: number
    oldestInFlightMs?: number
    stuckInFlightCount?: number
    sseConnections?: number
    error4xx: number
    error5xx: number
    p50Ms: number
    p95Ms: number
    p99Ms: number
    routes: Array<{
      method: string
      pattern: string
      count: number
      errors: number
      errors4xx?: number
      errors5xx?: number
      p50Ms: number
      p95Ms: number
      p99Ms: number
      maxMs: number
    }>
  }
  ws: {
    connections: number
    broadcastFrames: number
    droppedFrames: number
    kickedSlowClients: number
    maxBufferedBytes: number
    lastSweepMs: number
    customConnections?: number
    pendingChunkBuffers?: number
    seqRingFrames?: number
  }
  sqlite: {
    totalQueries: number
    slowQueryCount: number
    busyCount: number
    txCount: number
    txMaxMs: number
    txP95Ms: number
    activeSql: string | null
    topSlowSql: Array<{ fingerprint: string; count: number; totalMs: number; avgMs: number; p95Ms: number; maxMs: number; busyCount: number; lastRoute: string; lastSeenAt: number }>
    topHotSql?: HotSqlEntry[]
  }
  agentAndRuntime: {
    activeAgents: number
    activeSubagents: number
    queuedInbox: number
    sessionCacheEntries: number
    sessionCacheBytes: number
    llm: { requests: number; errors: number; timeouts: number; ttftP50Ms: number; ttftP95Ms: number; inFlight?: number }
    subprocess: { active: number; limit: number; queued: number; queueWaitP95Ms: number }
    jobs: { active: number; retained: number }
    webCurl: { active: number; queued: number; timeouts: number }
    mcp: { connections: number; calls: number; errors: number; inFlightConnects?: number; inFlightCalls?: number }
    lsp?: { activeProcesses: number; sessions: number; pendingRpc: number }
    approvals?: { pending: number }
  }
  slowTraces: Array<{
    traceId: string
    ts: number
    method: string
    pattern: string
    status: number
    workspaceId: string
    parentTraceId?: string
    clientRoute?: string
    kind?: TraceKind
    totalMs: number
    authMs: number
    sqlMs: number
    sqlCount: number
    compressMs: number
    nPlusOne: boolean
    topSql: Array<{ fingerprint: string; durationMs: number }>
    outboundMs?: number
    outboundCount?: number
    topOutbound?: OutboundTraceCall[]
    spans?: TraceSpanRecord[]
    spanCount?: number
  }>
  recentTraces?: Array<{
    traceId: string
    ts: number
    method: string
    pattern: string
    status: number
    workspaceId: string
    parentTraceId?: string
    clientRoute?: string
    kind?: TraceKind
    totalMs: number
    authMs: number
    sqlMs: number
    sqlCount: number
    compressMs: number
    nPlusOne: boolean
    topSql: Array<{ fingerprint: string; durationMs: number }>
    outboundMs?: number
    outboundCount?: number
    topOutbound?: OutboundTraceCall[]
    spans?: TraceSpanRecord[]
    spanCount?: number
  }>
  routeTraces?: ClientRouteTraceSample[]
  stallSnapshots: Array<{
    ts: number
    lagMs: number
    activeSql: string | null
    inFlightCount: number
    inFlightRoutes: string[]
    heapUsedMb: number
    activeAgents: number
    subprocessActive: number
    activeTasks?: string[]
    recentSqlCount?: number
    recentTopSql?: Array<{ fingerprint: string; count: number; totalMs: number }>
  }>
  hotWorkspaces: Array<{
    workspaceId: string
    httpRequests: number
    sqlCount: number
    sqlTotalMs: number
    wsBroadcasts: number
    activeAgents: number
  }>
  caches: CacheStatSnapshot[]
  profiler: {
    cpuProfiling: boolean
    heapSpaces: Array<{ name: string; usedBytes: number; sizeBytes: number; availableBytes: number }>
  }
  outbound?: OutboundDiagnosticsSnapshot
  rum?: RumDiagnosticsSnapshot
  diagnosticsInsights?: DiagnosticsInsight[]
  recentLogs?: DiagnosticsServerLogItem[]
  clientErrors?: DiagnosticsClientErrorItem[]
}

export interface ObservabilityPort {
  runWithTrace<T>(
    meta: {
      method: string
      pattern: string
      workspaceId?: string
      traceId?: string
      parentTraceId?: string
      clientRoute?: string
      kind?: TraceKind
    },
    fn: () => Promise<T> | T,
  ): Promise<T> | T
  currentTrace(): RequestTraceContext | undefined
  runWithObsContext?<T>(label: string, fn: () => T): T
  currentObsContext?(): string | null
  recordSpan?(span: Omit<TraceSpanRecord, 'spanId'> & { spanId?: string }): void
  recordAuthMs(ms: number): void
  recordCompressMs(ms: number): void
  markTraceStreaming?(): void
  recordOutboundFetch?(entry: OutboundFetchInput): void
  setTraceWorkspace(workspaceId: string): void
  setWorkspaceAgents?(byWorkspace: Record<string, number>): void
  registerWorkspaceAgentsProvider?(fn: () => Record<string, number>): () => void
  recordHttpFinish(info: {
    method: string
    pattern: string
    status: number
    totalMs: number
    workspaceId?: string
  }): void
  recordWsEvent(event: 'broadcast' | 'drop' | 'kick', count?: number, workspaceId?: string): void
  recordWsSweep(ms: number): void
  recordLlmMetric(info: {
    ttftMs?: number
    totalMs?: number
    error?: boolean
    timeout?: boolean
    provider?: string
    model?: string
    inputTokens?: number
    outputTokens?: number
  }): void
  recordSubprocessQueueWait(waitMs: number): void
  recordWebEvent(event: 'timeout'): void
  recordMcpCall(info: {
    error?: boolean
    toolName?: string
    serverName?: string
    durationMs?: number
  }): void
  recordLogEvent?(entry: Omit<DiagnosticsServerLogItem, 'ts'> & { ts?: number }): void
  recordClientErrors?(
    errors: ReadonlyArray<Omit<DiagnosticsClientErrorItem, 'ts' | 'level'> & { ts?: number; level?: 'warn' | 'error' }>,
  ): number
  recordProcessEvent?(
    kind: 'unhandledRejection' | 'uncaughtException' | 'warning',
    detail?: { name?: string; message?: string },
  ): void
  registerGauge(name: string, fn: () => Record<string, number>): () => void
  registerCacheStat(
    name: string,
    fn: () => { size: number; maxSize: number; hits?: number; misses?: number },
  ): () => void
  getDiagnostics(window?: '5m' | '15m' | '60m'): DiagnosticsSnapshot
  renderPrometheusMetrics(): Promise<string>
  explainSql?(sql: string, workspaceId?: string): SqlExplainResult | Promise<SqlExplainResult>
}

function safeGet<T>(ctx: Context, name: string): T | undefined {
  try {
    return ctx.get(name as never) as T | undefined
  } catch {
    return undefined
  }
}

export function getAccountPort(ctx: Context): AccountServicePort | undefined {
  return safeGet<AccountServicePort>(ctx, 'account')
}

export function getCloudBridgePort(ctx: Context): CloudBridgePort | undefined {
  return safeGet<CloudBridgePort>(ctx, 'cloudBridge')
}

export function getChatPort(ctx: Context): ChatServicePort | undefined {
  return safeGet<ChatServicePort>(ctx, 'chat')
}

export function getNoticesPort(ctx: Context): NoticesServicePort | undefined {
  return safeGet<NoticesServicePort>(ctx, 'notices')
}

export function getHttpPort(ctx: Context): HttpBroadcastPort | undefined {
  return safeGet<HttpBroadcastPort>(ctx, 'http')
}

export function getSessionsPort(ctx: Context): SessionsPort | undefined {
  return safeGet<SessionsPort>(ctx, 'sessions')
}

export function getToolsPort(ctx: Context): ToolsInvokePort | undefined {
  return safeGet<ToolsInvokePort>(ctx, 'tools')
}

export function getAgentsPort(ctx: Context): AgentsPort | undefined {
  return safeGet<AgentsPort>(ctx, 'agents')
}

export function getDatabasePort(ctx: Context): DatabasePort | undefined {
  return safeGet<DatabasePort>(ctx, 'database')
}

export function getFsPort(ctx: Context): FsPort | undefined {
  return safeGet<FsPort>(ctx, 'fs')
}

export function getLlmPort(ctx: Context): LlmPort | undefined {
  return safeGet<LlmPort>(ctx, 'llm')
}

export function getRealtimePort(ctx: Context): RealtimeBusPort | undefined {
  return safeGet<RealtimeBusPort>(ctx, 'realtime')
}

export function getBlobPort(ctx: Context): BlobStorePort | undefined {
  return safeGet<BlobStorePort>(ctx, 'blob')
}

export function getAgentDispatchPort(ctx: Context): AgentDispatchPort | undefined {
  return safeGet<AgentDispatchPort>(ctx, 'agentDispatch')
}

export function getPluginStorePort(ctx: Context): PluginStorePort | undefined {
  return safeGet<PluginStorePort>(ctx, 'pluginStore')
}

export function getMcpPort(ctx: Context): McpPort | undefined {
  return safeGet<McpPort>(ctx, 'mcp')
}

export function getSkillsPort(ctx: Context): SkillsPort | undefined {
  return safeGet<SkillsPort>(ctx, 'skills')
}

export function getObservabilityPort(ctx: Context): ObservabilityPort | undefined {
  return safeGet<ObservabilityPort>(ctx, 'observability')
}

export function bindObservability(
  ctx: Context,
  effectName: string,
  attach: (obs: ObservabilityPort) => (() => void) | Array<() => void>,
): void {
  let attachedObs: ObservabilityPort | undefined
  let detachObs: (() => void) | undefined
  const bindObs = (obs: ObservabilityPort | undefined) => {
    if (!obs || obs === attachedObs) return
    detachObs?.()
    attachedObs = obs
    const cleanup = attach(obs)
    detachObs = Array.isArray(cleanup)
      ? () => {
          for (const dispose of cleanup) dispose()
        }
      : cleanup
  }
  ctx.effect(() => {
    bindObs(getObservabilityPort(ctx))
    return () => {
      detachObs?.()
      detachObs = undefined
      attachedObs = undefined
    }
  }, effectName)
  ctx.inject(['observability'], (obsCtx) => {
    const obs = getObservabilityPort(obsCtx)
    bindObs(obs)
    return () => {
      if (attachedObs === obs) {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }
  })
}

export function getSqlDriverPort(ctx: Context): SqlDriverPort | undefined {
  return safeGet<SqlDriverPort>(ctx, 'sqlDriver')
}

// ============================================================================
// Pure HTTP Request IP Helper (Trusted-Proxy Aware)
// ============================================================================

function normalizeIp(raw: string | undefined): string {
  let ip = String(raw ?? '').trim().replace(/^\[|\]$/g, '').toLowerCase()
  const zoneIdx = ip.indexOf('%')
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx)
  if (ip.startsWith('::ffff:')) {
    const v4 = ip.slice('::ffff:'.length)
    if (isIP(v4) === 4) return v4
  }
  return ip
}

function parseIpv4Uint32(ip: string): number | null {
  if (isIP(ip) !== 4) return null
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return (((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0)
}

function expandIpv6BigInt(ip: string): bigint | null {
  if (isIP(ip) !== 6) return null
  let addr = ip.toLowerCase()
  const lastColon = addr.lastIndexOf(':')
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Uint32(addr.slice(lastColon + 1))
    if (v4 === null) return null
    const hi = ((v4 >>> 16) & 0xffff).toString(16)
    const lo = (v4 & 0xffff).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = addr.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null
  const full = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right]
  let value = 0n
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
    value = (value << 16n) | BigInt(Number.parseInt(part, 16))
  }
  return value
}

function matchesTrustedEntry(ip: string, rawEntry: string): boolean {
  const entry = rawEntry.trim().toLowerCase()
  if (!entry) return false
  if (entry === '*') return true
  if (entry === 'loopback') {
    return ip === '::1' || matchesTrustedEntry(ip, '127.0.0.0/8')
  }
  const slash = entry.indexOf('/')
  if (slash < 0) {
    return ip === normalizeIp(entry)
  }
  const base = normalizeIp(entry.slice(0, slash))
  const prefixLen = Number(entry.slice(slash + 1))
  if (!Number.isInteger(prefixLen) || prefixLen < 0) return false
  const v4Ip = parseIpv4Uint32(ip)
  const v4Base = parseIpv4Uint32(base)
  if (v4Ip !== null && v4Base !== null && prefixLen <= 32) {
    const mask = prefixLen === 0 ? 0 : ((0xffffffff << (32 - prefixLen)) >>> 0)
    return (v4Ip & mask) === (v4Base & mask)
  }
  const v6Ip = expandIpv6BigInt(ip)
  const v6Base = expandIpv6BigInt(base)
  if (v6Ip !== null && v6Base !== null && prefixLen <= 128) {
    const shift = BigInt(128 - prefixLen)
    return (v6Ip >> shift) === (v6Base >> shift)
  }
  return false
}

function isTrustedProxy(ip: string, trustedEntries: string[]): boolean {
  if (!ip || trustedEntries.length === 0) return false
  return trustedEntries.some((entry) => matchesTrustedEntry(ip, entry))
}

export function clientIp(
  req: IncomingMessage,
  trustedProxiesRaw: string | undefined = process.env.BIU_TRUSTED_PROXIES,
): string {
  const socketIp = normalizeIp(req.socket?.remoteAddress)
  const trustedEntries = String(trustedProxiesRaw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (trustedEntries.length === 0 || !socketIp || !isTrustedProxy(socketIp, trustedEntries)) {
    return socketIp || 'unknown'
  }
  const rawXff = req.headers['x-forwarded-for']
  const xffText = Array.isArray(rawXff) ? rawXff.join(',') : String(rawXff ?? '')
  const hops = xffText
    .split(',')
    .map((hop) => normalizeIp(hop))
    .filter(Boolean)
  if (hops.length === 0) return socketIp
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const candidate = hops[i]!
    if (!isTrustedProxy(candidate, trustedEntries)) {
      return candidate
    }
  }
  return hops[0] || socketIp
}
