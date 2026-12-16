import type {
  AuthorizationPort,
  AuthzAuthenticatedActor as AuthenticatedActor,
  AuthzDecision as Decision,
  AuthzResourceRef as ResourceRef,
  PermissionAction,
} from '@biu/host-runtime/ports'
import type { SharesStore } from '../shares-store.ts'
import type { TagStore } from '../tags-store.ts'

export type OwnershipBucket = 'personal' | 'workspace' | 'shared'

export type WorkspaceAttachPolicy = {
  accessMode?: 'inherit' | 'private' | 'members'
  memberDefaultRole?: 'viewer' | 'editor'
  parentCollection?: string
  parentRecordId?: string
}

export type WorkspaceMembership = {
  active: string | null
  home: string | null
  mine: Set<string>
  any: Set<string>
}

export type WorkspaceFiles = {
  activeWorkspaceId?(): string | null
  peekActiveWorkspaceId?(): string | null
  activeWorkspaceIdAsync?(): Promise<string | null>
  homeWorkspaceId?(): string | null
  homeWorkspaceIdAsync?(): Promise<string | null>
  workspacePerson?(accountId: string): { accountId: string; workspaceId: string; name: string } | null
  workspacePersonAsync?(accountId: string): Promise<{ accountId: string; workspaceId: string; name: string } | null>
  membership?(): WorkspaceMembership
  membershipAsync?(): Promise<WorkspaceMembership>
  attach?(
    workspaceId: string,
    collection: string,
    recordId: string,
    now?: number,
    policy?: WorkspaceAttachPolicy,
  ): void
  attachAsync?(
    workspaceId: string,
    collection: string,
    recordId: string,
    now?: number,
    policy?: WorkspaceAttachPolicy,
  ): Promise<void>
  collectionOwnership?(workspaceId: string, collection: string): Map<string, OwnershipBucket>
  collectionOwnershipAsync?(workspaceId: string, collection: string): Promise<Map<string, OwnershipBucket>>
  collectionExternalCollaborators?(workspaceId: string, collection: string): Set<string>
  collectionExternalCollaboratorsAsync?(workspaceId: string, collection: string): Promise<Set<string>>
  collectionInheritedSources?(
    workspaceId: string,
    collection: string,
    directKeys: ReadonlySet<string>,
  ): Map<string, { collection: string; recordId: string }>
  collectionInheritedSourcesAsync?(
    workspaceId: string,
    collection: string,
    directKeys: ReadonlySet<string>,
  ): Promise<Map<string, { collection: string; recordId: string }>>
  recordInheritance?(
    workspaceId: string,
    collection: string,
    recordId: string,
  ): {
    mode: 'inherit' | 'custom'
    hasParent: boolean
    parent: { collection: string; recordId: string } | null
    ancestors: Array<{ collection: string; recordId: string }>
  }
  recordInheritanceAsync?(
    workspaceId: string,
    collection: string,
    recordId: string,
  ): Promise<{
    mode: 'inherit' | 'custom'
    hasParent: boolean
    parent: { collection: string; recordId: string } | null
    ancestors: Array<{ collection: string; recordId: string }>
  }>
  collectInheritingDescendants?(
    workspaceId: string,
    collection: string,
    rootRecordId: string,
    maxCount?: number,
  ): Array<{ collection: string; recordId: string; parentCollection: string; parentRecordId: string }>
  collectInheritingDescendantsAsync?(
    workspaceId: string,
    collection: string,
    rootRecordId: string,
    maxCount?: number,
  ): Promise<Array<{ collection: string; recordId: string; parentCollection: string; parentRecordId: string }>>
  collectionRecordOwners?(workspaceId: string, collection: string): Map<string, string>
  collectionRecordOwnersAsync?(workspaceId: string, collection: string): Promise<Map<string, string>>
  isRecordTakenByOtherWorkspace?(workspaceId: string, collection: string, recordId: string): boolean
  isRecordTakenByOtherWorkspaceAsync?(workspaceId: string, collection: string, recordId: string): Promise<boolean>
  isMember?(accountId: string, workspaceId: string): boolean
  isMemberAsync?(accountId: string, workspaceId: string): Promise<boolean>
  members?(accountId: string, workspaceId: string): Array<{ id: string; member_kind?: string }>
  isSuperAdmin?(accountId?: string | null): boolean
  isSuperAdminAsync?(accountId?: string | null): Promise<boolean>
  hasUserPluginInstall?(accountId: string, workspaceId: string, pluginId: string): boolean
  hasUserPluginInstallAsync?(accountId: string, workspaceId: string, pluginId: string): Promise<boolean>
  isPluginTakenDown?(pluginId: string): boolean
  isPluginTakenDownAsync?(pluginId: string): Promise<boolean>
  isPublicPlugin?(pluginId: string): boolean
  isPublicPluginAsync?(pluginId: string): Promise<boolean>
  sql?: { dialect?: string }
}

export type AccessPolicyHost = {
  tags: TagStore
  shares: SharesStore
  collabStore(): WorkspaceFiles | undefined
  authorization(): AuthorizationPort | undefined
  deviceWorkspace(): boolean
}

export type CacheableActor = AuthenticatedActor

/** Minimal sync mock shape accepted only by legacy unit-test helpers on DatabaseAccessPolicy. */
export type SyncAuthorizationMock = {
  currentActor?: () => AuthenticatedActor | null
  preloadCollection?: (workspaceId: string, collection: string, accountId?: string) => void
  authorize?: (actor: AuthenticatedActor, action: PermissionAction, resource: ResourceRef) => Decision
  membershipKind?: (accountId: string, workspaceId: string) => 'member' | 'external' | 'guest' | null
}

export function asSyncAuthz(
  auth: AuthorizationPort | undefined,
): (AuthorizationPort & SyncAuthorizationMock) | undefined {
  return auth as (AuthorizationPort & SyncAuthorizationMock) | undefined
}

export const DEFAULT_CACHE_CAPACITY = 2048

export type PushdownAuthzSnapshot = {
  all: string[]
  personal: string[]
  workspace: string[]
  shared: string[]
  sharesVersion: number
  filteredCache: Map<string, { deletedRev: number; ids: string[] }>
}

export type AccessReadScopeFrame = {
  workspaceId?: string
  hasWorkspaceId: boolean
  deviceWorkspace?: boolean
  hasDeviceWorkspace: boolean
  ownershipMaps: Map<string, Map<string, OwnershipBucket> | null>
  externalSets: Map<string, Set<string> | null>
  shareSets: Map<string, Set<string>>
}

export type ScopedRecordRow = {
  id?: unknown
  pageId?: unknown
  collection?: unknown
  sessionId?: unknown
  sourceId?: unknown
  tablePath?: unknown
  targetPath?: unknown
}
