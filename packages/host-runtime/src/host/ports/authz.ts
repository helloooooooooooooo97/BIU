import type { ActorRoomContext } from '../data-paths.ts'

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
