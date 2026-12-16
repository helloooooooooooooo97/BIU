import type { SqlDriverPort } from '@biu/host-runtime/ports'
import type { AuthorizationService, WorkspaceRole } from '../authorization.ts'
import type { WorkspacePermissionPolicy } from '../workspace-permissions.ts'
import type { Account } from '../store-types.ts'

export type PresenceEntry = {
  accountId: string
  collection: string
  recordId: string
  seenAt: number
}

export type CachedTokenAuth = {
  account: Account
  kind: 'auth' | 'guest'
  sessionId?: string
  expiresAt: number | null
  lastSeenAt: number
  cachedAt: number
  authzMode: string
}

export type CachedAccountBasic = {
  id: string
  name: string
  email: string
  avatar: string
  createdAt: number
}

export type CachedMemberDisplay = {
  isMember: boolean
  displayName: string
  memberAvatar: string
  accountName: string
  accountEmail: string
  accountAvatar: string
}

export type CacheStatsSnapshot = {
  size: number
  maxSize: number
  hits: number
  misses: number
}

export type PolicyWorkspacesState =
  | null
  | { kind: 'empty' }
  | { kind: 'single'; workspaceId: string }
  | { kind: 'multi' }

/** `resource_policies` 中集合级策略图所需的精简行。 */
export type CollectionPolicySummary = {
  record_id: string
  access_mode: string
  owner_account_id: string
  parent_collection: string
  parent_record_id: string
}

/** 批量后台任务（如 boot:plugins）期间的集合策略读缓存：同一 (workspace, collection) 只扫一次。 */
export type PolicyReadScope = {
  policies: Map<string, CollectionPolicySummary[]>
  /** 作用域结束后置 true：在作用域内创建的长生命周期异步资源（定时器/监听器）仍会继承该 store，必须视为无作用域。 */
  closed: boolean
}

export const HOT_CACHE_MAX_ENTRIES = 4096
export const COLLECTION_POLICY_CACHE_MAX_ENTRIES = 512
export const RECORD_POLICY_CACHE_MAX_ENTRIES = HOT_CACHE_MAX_ENTRIES * 2 + COLLECTION_POLICY_CACHE_MAX_ENTRIES
export const TOKEN_AUTH_CACHE_MAX_ENTRIES = 2048
/**
 * 令牌鉴权热缓存 TTL。显式登出 / 吊销 / 改密 / 资料修改 / 远端 biu:authz:invalidate 都会立即驱逐条目，
 * 且每次命中都会校验 `expiresAt > now`，因此 TTL 仅用于兜底跨节点直写 SQLite 的极端情况。
 * 5s 时单用户桌面端约 25% 请求落到 auth_sessions JOIN accounts；60s 与 last_seen_at 合并窗口一致。
 */
export const TOKEN_AUTH_CACHE_TTL_MS = 60_000
export const MAX_PRESENCE_WORKSPACES = 1024
export const MAX_PRESENCE_PER_WORKSPACE = 1024
export const ACTIVITY_FLUSH_MS = 50
export const ACTIVITY_FLUSH_BATCH_SIZE = 256
export const ACTIVITY_COALESCE_WINDOW_MS = 5 * 60 * 1000

export type RecordActivityInput = {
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

export type PendingActivityItem = {
  workspaceId: string
  actorId: string
  via: 'user' | 'agent' | 'mcp'
  category: 'data' | 'access' | 'member' | 'session' | 'automation'
  action: string
  collection: string
  recordId: string
  recordTitle: string
  detail: string
  count: number
  createdAt: number
  updatedAt: number
}

export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
  if (map.has(key)) map.delete(key)
  else if (map.size >= max) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

export interface StoreCoreCacheHost {
  readonly sql: SqlDriverPort
  readonly authorization: AuthorizationService
  readonly permissionPolicyCache: Map<string, WorkspacePermissionPolicy>
  readonly presenceByWorkspace: Map<string, Map<string, PresenceEntry>>
  readonly memberRoleCache: Map<string, WorkspaceRole | null>
  readonly memberDisplayCache: Map<string, CachedMemberDisplay | null>
  readonly accountBasicCache: Map<string, CachedAccountBasic | null>
  readonly stateValueCache: Map<string, string | null>
  readonly accountActiveWorkspaceCache: Map<string, string | null>
  readonly tokenAuthCache: Map<string, CachedTokenAuth>
  readonly workspaceOwnerCache: Map<string, string | null>
  readonly recordTakenCache: Map<string, boolean>
  readonly collectionHasOtherPolicyCache: Map<string, boolean>
  readonly knownRecordPolicyCache: Map<string, true>
  readonly membershipMineCache: Map<string, Set<string>>
  policyWorkspacesState: PolicyWorkspacesState
  membershipAnyCache: Set<string> | null
  memberRoleCacheHits: number
  memberRoleCacheMisses: number
  memberDisplayCacheHits: number
  memberDisplayCacheMisses: number
  accountBasicCacheHits: number
  accountBasicCacheMisses: number
  stateValueCacheHits: number
  stateValueCacheMisses: number
  accountActiveWorkspaceCacheHits: number
  accountActiveWorkspaceCacheMisses: number
  tokenAuthCacheHits: number
  tokenAuthCacheMisses: number
  workspaceOwnerCacheHits: number
  workspaceOwnerCacheMisses: number
  recordPolicyCacheHits: number
  recordPolicyCacheMisses: number
  invalidatePolicyReadScopes(workspaceId?: string, collection?: string): void
}
