import type { ActorRoomContext } from '@biu/host-runtime/data-paths'

export type { ActorRoomContext }

export type ActorScopeRule = {
  allowedCollections?: string[] | null
  allowedViews?: string[] | null
  maxRole?: ResourceRole
  expiresAt?: number | null
  revokedAt?: number | null
}

export type Actor =
  | { type: 'account'; accountId: string; workspaceId: string }
  | {
      type: 'agent'
      accountId: string
      delegatedBy: string
      workspaceId: string
      sessionId?: string
      invokerId?: string
      scope?: ActorScopeRule
      roomContext?: ActorRoomContext
    }
  | {
      type: 'mcp'
      accountId: string
      delegatedBy: string
      workspaceId: string
      credentialId?: string
      invokerId?: string
      scope?: ActorScopeRule
    }
  | { type: 'public-link'; shareTokenId: string; accountId?: string; workspaceId?: string }

export type AuthenticatedActor = Exclude<Actor, { type: 'public-link' }>

export type Action =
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

export type ResourceRef =
  | { type: 'workspace'; workspaceId: string }
  | { type: 'collection'; workspaceId: string; collection: string }
  | { type: 'record'; workspaceId: string; collection: string; recordId: string; record?: Record<string, unknown> }

export type RecordResourceRef = Extract<ResourceRef, { type: 'record' }>

export type ResourceRole = 'viewer' | 'commenter' | 'editor' | 'manager' | 'owner'
export type Capability = 'read' | 'comment' | 'write' | 'delete' | 'move' | 'grant' | 'owner'
export type AccessMode = 'inherit' | 'private' | 'members'
export type WorkspaceRole = 'viewer' | 'member' | 'admin' | 'owner'
export type GrantSubjectType = 'account' | 'member_view' | 'channel'

export type MemberViewMatcher = (
  workspaceId: string,
  viewId: string,
  accountId: string,
) => boolean

export type MemberViewMatcherAsync = (
  workspaceId: string,
  viewId: string,
  accountId: string,
) => Promise<boolean>

export type MemberViewLockChecker = (
  workspaceId: string,
  viewId: string,
) => boolean

export type MemberViewLockCheckerAsync = (
  workspaceId: string,
  viewId: string,
) => Promise<boolean>

export type Decision =
  | {
      allowed: true
      effectiveRole: ResourceRole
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

export type ResourcePolicyInput = {
  accessMode?: AccessMode
  memberDefaultRole?: 'viewer' | 'editor'
  parentCollection?: string
  parentRecordId?: string
}

export type PolicyRow = {
  workspace_id: string
  collection: string
  record_id: string
  owner_account_id: string
  access_mode: string
  member_default_role: 'viewer' | 'editor'
  parent_collection: string
  parent_record_id: string
}

export type ScanGrant = {
  subject_type: GrantSubjectType
  subject_id: string
  role: ResourceRole
}

export type EffectiveRoleResult =
  | Omit<Extract<Decision, { allowed: true }>, 'allowed'>
  | Extract<Decision, { allowed: false }>
  | null

export type MembershipPair = {
  role: WorkspaceRole | null
  kind: 'member' | 'external' | 'guest'
}

export type CollectionScan = {
  refs: number
  hydrated?: boolean
  hydrate?: () => void
  workspaceId: string
  collection: string
  accountId: string
  policies: Map<string, PolicyRow>
  grants: Map<string, ScanGrant[]>
  matchedMemberViews: Set<string>
  matchedChannels: Set<string>
  membership: WorkspaceRole | null
  membershipKind: 'member' | 'external' | 'guest'
  effectiveRoleCache: Map<string, EffectiveRoleResult>
}

export type RoleChainEntry = {
  id: string
  collection: string
  recordId: string
  title: string
  detail: string
  role: ResourceRole
  source: 'ownership' | 'direct-grant' | 'member-view-grant' | 'channel-grant' | 'workspace-default' | 'inherited'
}

export const POLICY_SELECT = `workspace_id, collection, record_id, owner_account_id, access_mode,
                member_default_role, parent_collection, parent_record_id`

export const ROLE_RANK: Record<ResourceRole, number> = { viewer: 1, commenter: 2, editor: 3, manager: 4, owner: 5 }

export const PERSONAL_ONLY_COLLECTIONS = new Set(['/notices'])

export const ROLE_CAPABILITIES: Record<ResourceRole, ReadonlySet<Capability>> = {
  viewer: new Set<Capability>(['read']),
  commenter: new Set<Capability>(['read', 'comment']),
  editor: new Set<Capability>(['read', 'comment', 'write']),
  manager: new Set<Capability>(['read', 'comment', 'write', 'delete', 'move', 'grant']),
  owner: new Set<Capability>(['read', 'comment', 'write', 'delete', 'move', 'grant', 'owner']),
}

export function requiredCapability(action: Action): Capability {
  switch (action) {
    case 'resource:list':
    case 'resource:read':
      return 'read'
    case 'resource:comment':
      return 'comment'
    case 'resource:create':
    case 'resource:create-child':
    case 'resource:update':
      return 'write'
    case 'resource:move':
      return 'move'
    case 'resource:delete':
    case 'resource:restore':
      return 'delete'
    case 'resource:share':
    case 'resource:manage-permissions':
      return 'grant'
    default:
      return 'owner'
  }
}

export function collectionScanKey(workspaceId: string, collection: string, accountId: string) {
  return `${workspaceId}\t${collection}\t${accountId}`
}

export function maxRole(roles: ResourceRole[]) {
  return roles.sort((a, b) => ROLE_RANK[b] - ROLE_RANK[a])[0] ?? null
}

export function minRole(roles: ResourceRole[]): ResourceRole | null {
  if (!roles.length) return null
  return roles.sort((a, b) => ROLE_RANK[a] - ROLE_RANK[b])[0] ?? null
}

export function roleCoversAction(role: ResourceRole, action: Action) {
  return ROLE_CAPABILITIES[role].has(requiredCapability(action))
}

export function memberAccessRole(policy: PolicyRow, membership: string | null): ResourceRole {
  if (membership === 'viewer') return 'viewer'
  return policy.member_default_role === 'editor' ? 'editor' : 'viewer'
}

export function normalizeStoredAccessMode(raw: string | null | undefined): AccessMode {
  if (raw === 'members' || raw === 'inherit') return raw
  return 'private'
}
