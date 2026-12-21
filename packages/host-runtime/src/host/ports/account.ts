import type { McpTenant } from '../data-paths.ts'
import type {
  AuthorizationPort,
  AuthzResourcePolicyInput,
  AuthzResourceRole,
  ResourceActivationStorePort,
} from './authz.ts'
import type { SqlDialect } from './storage.ts'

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
  openSessionAsync?(
    accountId: string,
    deviceName?: string,
    expiresAt?: number | null,
    now?: number,
  ): Promise<{ id: string; token: string; expiresAt: number | null }>
  revokeSessionAsync?(token: string, now?: number): Promise<void>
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
