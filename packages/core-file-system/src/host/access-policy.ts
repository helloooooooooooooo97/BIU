import { BoundedMap } from '@biu/web-client/cache'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { type Action as PermissionAction, type AuthorizationService } from '@biu/host-account/authorization'
import { isRegisteredBuiltinPlugin } from '@biu/host-account/store'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import {
  CHANNELS_COLLECTION_PATH,
  COMMENTS_COLLECTION_PATH,
  DATA_COLLECTION_PATH,
  EDITOR_BLOCKS_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  TRASH_COLLECTION_PATH,
  splitResourcePath,
} from '../paths.ts'
import type { SharesStore } from './shares-store.ts'
import { collectEffectivePublicRecordIds, collectEffectivePublicRecordIdsAsync } from './share-payload.ts'
import { parseStampRecordId } from './tags-collection.ts'
import type { TagStore } from './tags-store.ts'

export type WorkspaceMembership = {
  active: string | null
  home: string | null
  mine: Set<string>
  any: Set<string>
}

export type WorkspaceFiles = {
  activeWorkspaceId(): string | null
  activeWorkspaceIdAsync?(): Promise<string | null>
  homeWorkspaceId?(): string | null
  homeWorkspaceIdAsync?(): Promise<string | null>
  workspacePerson?(accountId: string): { accountId: string; workspaceId: string; name: string } | null
  workspacePersonAsync?(accountId: string): Promise<{ accountId: string; workspaceId: string; name: string } | null>
  membership(): WorkspaceMembership
  attach(
    workspaceId: string,
    collection: string,
    recordId: string,
    now?: number,
    policy?: {
      accessMode?: 'inherit' | 'private' | 'members'
      memberDefaultRole?: 'viewer' | 'editor'
      parentCollection?: string
      parentRecordId?: string
    },
  ): void
  attachAsync?(
    workspaceId: string,
    collection: string,
    recordId: string,
    now?: number,
    policy?: {
      accessMode?: 'inherit' | 'private' | 'members'
      memberDefaultRole?: 'viewer' | 'editor'
      parentCollection?: string
      parentRecordId?: string
    },
  ): Promise<void>
  collectionOwnership?(workspaceId: string, collection: string): Map<string, 'personal' | 'workspace' | 'shared'>
  collectionOwnershipAsync?(workspaceId: string, collection: string): Promise<Map<string, 'personal' | 'workspace' | 'shared'>>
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

import { accessLabel, SHARE_SCOPE_LABEL } from '../shared/authz-labels.ts'
export { accessLabel, SHARE_SCOPE_LABEL }

export function resolveScopeTarget(
  collection: string,
  id: string,
  row?: Record<string, unknown> | null,
) {
  if (collection === TRASH_COLLECTION_PATH || collection === DATA_COLLECTION_PATH) {
    const tablePath = String(row?.tablePath ?? '')
    const sourceId = String(row?.sourceId ?? '')
    if (tablePath && sourceId) return { collection: tablePath, id: sourceId }
    const parsed = parseStampRecordId(id)
    if (parsed) return { collection: parsed.collection, id: parsed.recordId }
  }
  if (collection === TAGS_COLLECTION_PATH) {
    const tablePath = String(row?.tablePath ?? '')
    const sourceId = String(row?.sourceId ?? '')
    if (tablePath && sourceId) return { collection: tablePath, id: sourceId }
  }
  if (collection === EDITOR_BLOCKS_COLLECTION_PATH) {
    const pageId = String(row?.pageId ?? '')
    const parent = String(row?.collection ?? '')
    if (pageId && parent) return { collection: parent, id: pageId }
    const parts = id.split('::')
    if (parts.length >= 3) {
      const parent = parts[0]!.startsWith('/') ? parts[0]! : `/${parts[0]}`
      return { collection: parent, id: parts[1]! }
    }
  }
  if (collection === COMMENTS_COLLECTION_PATH) {
    const targetPath = String(row?.targetPath ?? '').trim()
    const parsed = targetPath ? splitResourcePath(targetPath) : null
    if (parsed?.collection && parsed.recordId && parsed.collection !== COMMENTS_COLLECTION_PATH) {
      return { collection: parsed.collection, id: parsed.recordId }
    }
  }
  return { collection, id }
}

export function isRecordInWorkspace(membership: WorkspaceMembership, collection: string, id: string) {
  const key = `${collection}\t${id}`
  if (membership.mine.has(key)) return true
  if (membership.any.has(key)) return false
  return membership.active === membership.home
}

export function isBuiltinPluginRow(collection: string, row?: Record<string, unknown> | null): boolean {
  return collection === PLUGINS_COLLECTION_PATH && row?.builtin === true
}

export function isBuiltinPluginRecord(spec: CollectionSpec, id: string, record?: Record<string, unknown> | null) {
  if (spec.path !== PLUGINS_COLLECTION_PATH) return false
  return record?.builtin === true || isRegisteredBuiltinPlugin(id)
}

export type AccessPolicyHost = {
  tags: TagStore
  shares: SharesStore
  collabStore(): WorkspaceFiles | undefined
  authorization(): AuthorizationService | undefined
  deviceWorkspace(): boolean
}

export type CacheableActor = NonNullable<ReturnType<AuthorizationService['currentActor']>>

function canonicalActorScopeKey(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return ''
  const scope = raw as {
    allowedCollections?: string[] | null
    allowedViews?: string[] | null
    maxRole?: string
    expiresAt?: number | null
    revokedAt?: number | null
  }
  return JSON.stringify({
    c: Array.isArray(scope.allowedCollections)
      ? [...scope.allowedCollections].sort()
      : (scope.allowedCollections ?? null),
    v: Array.isArray(scope.allowedViews) ? [...scope.allowedViews].sort() : (scope.allowedViews ?? null),
    r: String(scope.maxRole ?? ''),
    e: scope.expiresAt ?? null,
    x: scope.revokedAt ?? null,
  })
}

function canonicalRoomContextKey(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return ''
  const room = raw as {
    channelId?: string
    denyPersonal?: boolean
    hasExternalMember?: boolean
    audienceAccountIds?: string[]
  }
  return JSON.stringify({
    ch: String(room.channelId ?? ''),
    dp: Boolean(room.denyPersonal),
    ext: Boolean(room.hasExternalMember),
    aud: Array.isArray(room.audienceAccountIds) ? [...room.audienceAccountIds].sort() : null,
  })
}

/**
 * 构建无碰撞的 Actor 缓存键：覆盖 actor.type、accountId、sessionId/credentialId/shareTokenId、
 * delegatedBy、invokerId、规范化 scope 与规范化 roomContext（含 denyPersonal、排序后的 audienceAccountIds、hasExternalMember）。
 */
export function actorCacheKey(actor: CacheableActor | null | undefined): string {
  if (!actor) return 'anon'
  const rec = actor as unknown as Record<string, unknown>
  const scopePart = canonicalActorScopeKey(rec.scope)
  const roomPart = canonicalRoomContextKey(rec.roomContext)
  if (actor.type === 'account' && !scopePart && !roomPart) {
    return `acc:${actor.accountId}`
  }
  const sessionId = String(rec.sessionId ?? '')
  const credentialId = String(rec.credentialId ?? '')
  const shareTokenId = String(rec.shareTokenId ?? '')
  const legacyActorId = String(rec.actorId ?? '')
  const delegatedBy = String(rec.delegatedBy ?? '')
  const invokerId = String(rec.invokerId ?? '')
  return `${actor.type}:${JSON.stringify([
    String(actor.accountId ?? ''),
    sessionId,
    credentialId,
    shareTokenId,
    legacyActorId,
    delegatedBy,
    invokerId,
    scopePart,
    roomPart,
  ])}`
}

/**
 * 委托或受限 Actor（agent / mcp / public-link，或显式携带 scope / roomContext 的 Actor）
 * 每次查询可能受动态 actor_scopes、过期时间或群聊 RoomFloor 约束，跳过跨请求共享读缓存。
 */
export function shouldBypassActorReadCache(actor: CacheableActor | null | undefined): boolean {
  if (!actor) return false
  if (actor.type !== 'account') return true
  const rec = actor as unknown as Record<string, unknown>
  return Boolean(rec.scope || rec.roomContext)
}

const DEFAULT_CACHE_CAPACITY = 2048

type PushdownAuthzSnapshot = {
  all: string[]
  personal: string[]
  workspace: string[]
  shared: string[]
  sharesVersion: number
  filteredCache: Map<string, { deletedRev: number; ids: string[] }>
}

type AccessReadScopeFrame = {
  workspaceId?: string
  hasWorkspaceId: boolean
  deviceWorkspace?: boolean
  hasDeviceWorkspace: boolean
  ownershipMaps: Map<string, Map<string, 'personal' | 'workspace' | 'shared'> | null>
  externalSets: Map<string, Set<string> | null>
  shareSets: Map<string, Set<string>>
}

/**
 * 封装单逻辑表工作区数据归属（Notion 三态：私人 / 共享 / 空间 + 正交外部标记）、
 * 静态权限判定与 100% SQL 下推 ID 预计算。
 */
export class DatabaseAccessPolicy {
  private readonly ownershipCache = new BoundedMap<string, Map<string, 'personal' | 'workspace' | 'shared'>>(DEFAULT_CACHE_CAPACITY)
  private readonly externalCollaboratorCache = new BoundedMap<string, Set<string>>(DEFAULT_CACHE_CAPACITY)
  private readonly ownerCache = new BoundedMap<string, Map<string, string>>(DEFAULT_CACHE_CAPACITY)
  private readonly recordShareCache = new BoundedMap<string, Set<string>>(DEFAULT_CACHE_CAPACITY)
  private readonly pushdownAuthzCache = new BoundedMap<string, PushdownAuthzSnapshot>(DEFAULT_CACHE_CAPACITY)
  private lastSharesVersion = -1
  private readScope: AccessReadScopeFrame | null = null

  constructor(private readonly host: AccessPolicyHost) {}

  getCacheStats() {
    return {
      ownership: { size: this.ownershipCache.size, maxSize: this.ownershipCache.maxSize },
      externalCollaborator: { size: this.externalCollaboratorCache.size, maxSize: this.externalCollaboratorCache.maxSize },
      owner: { size: this.ownerCache.size, maxSize: this.ownerCache.maxSize },
      recordShare: { size: this.recordShareCache.size, maxSize: this.recordShareCache.maxSize },
      pushdownAuthz: { size: this.pushdownAuthzCache.size, maxSize: this.pushdownAuthzCache.maxSize },
    }
  }

  /**
   * 单次同步列表装饰 / 域切分作用域：
   * 将每行重复调用的 `activeWorkspaceId()`、`workspaceLocation()`、`shares.mutationVersion()` 与集合归属查找
   * 收敛为整个切片 1 次，彻底消除装饰阶段对 `accounts` / `collab_state` / `workspace_place` 的 N+1 查询。
   */
  withReadScope<T>(fn: () => T): T {
    if (this.readScope) return fn()
    this.readScope = {
      hasWorkspaceId: false,
      hasDeviceWorkspace: false,
      ownershipMaps: new Map(),
      externalSets: new Map(),
      shareSets: new Map(),
    }
    try {
      return fn()
    } finally {
      this.readScope = null
    }
  }

  private isDeviceWorkspace(): boolean {
    const scope = this.readScope
    if (scope) {
      if (!scope.hasDeviceWorkspace) {
        scope.deviceWorkspace = this.host.deviceWorkspace()
        scope.hasDeviceWorkspace = true
      }
      return scope.deviceWorkspace!
    }
    return this.host.deviceWorkspace()
  }

  clearCaches(workspaceId?: string, collection?: string) {
    const ws = String(workspaceId ?? '').trim()
    const col = String(collection ?? '').trim()
    if (!ws && !col) {
      this.ownershipCache.clear()
      this.externalCollaboratorCache.clear()
      this.ownerCache.clear()
      this.recordShareCache.clear()
      this.pushdownAuthzCache.clear()
      return
    }
    const matches = (key: string) => {
      const firstTab = key.indexOf('\t')
      const secondTab = firstTab >= 0 ? key.indexOf('\t', firstTab + 1) : -1
      const keyWs = firstTab >= 0 ? key.slice(0, firstTab) : ''
      const keyCol = firstTab >= 0 ? (secondTab >= 0 ? key.slice(firstTab + 1, secondTab) : key.slice(firstTab + 1)) : key
      if (ws && keyWs && keyWs !== ws) return false
      if (col && keyCol !== col) return false
      return true
    }
    for (const cache of [
      this.ownershipCache,
      this.externalCollaboratorCache,
      this.ownerCache,
      this.recordShareCache,
      this.pushdownAuthzCache,
    ]) {
      for (const key of [...cache.keys()]) {
        if (matches(key)) cache.delete(key)
      }
    }
  }

  clearShareCaches() {
    this.recordShareCache.clear()
    if (this.host.deviceWorkspace()) {
      this.pushdownAuthzCache.clear()
    }
  }

  private cacheWorkspaceId(): string {
    return currentRequestWorkspaceId().trim() || String(this.host.collabStore()?.activeWorkspaceId?.() ?? '').trim()
  }

  private resolveWorkspaceId(): string {
    const scope = this.readScope
    if (scope?.hasWorkspaceId) return scope.workspaceId!
    const fromRequest = currentRequestWorkspaceId().trim()
    let resolved = fromRequest
    if (!resolved) {
      const fromActor = this.host.authorization()?.currentActor()?.workspaceId?.trim()
      if (fromActor) resolved = fromActor
      else if (getRuntimePolicy().allowImplicitActiveWorkspace) {
        resolved = String(this.host.collabStore()?.activeWorkspaceId?.() ?? '').trim()
      }
    }
    if (scope) {
      scope.workspaceId = resolved
      scope.hasWorkspaceId = true
    }
    return resolved
  }

  workspaceMembership(): WorkspaceMembership | null {
    const store = this.host.collabStore()
    if (!store || !this.resolveWorkspaceId()) return null
    return store.membership()
  }

  private getOwnershipMap(workspaceId: string, collection: string): Map<string, 'personal' | 'workspace' | 'shared'> | null {
    const store = this.host.collabStore()
    if (!store?.collectionOwnership || !workspaceId) return null
    const key = `${workspaceId}\t${collection}`
    let map = this.ownershipCache.get(key)
    if (!map) {
      map = store.collectionOwnership(workspaceId, collection)
      this.ownershipCache.set(key, map)
    }
    return map
  }

  private getOwnerMap(workspaceId: string, collection: string): Map<string, string> | null {
    const store = this.host.collabStore()
    if (!store?.collectionRecordOwners || !workspaceId) return null
    const key = `${workspaceId}\t${collection}`
    let map = this.ownerCache.get(key)
    if (!map) {
      map = store.collectionRecordOwners(workspaceId, collection)
      this.ownerCache.set(key, map)
    }
    return map
  }

  ownershipOf(collection: string, id: string): 'personal' | 'workspace' | 'shared' {
    const scope = this.readScope
    if (scope) {
      let map = scope.ownershipMaps.get(collection)
      if (map === undefined) {
        map = this.getOwnershipMap(this.resolveWorkspaceId(), collection)
        scope.ownershipMaps.set(collection, map)
      }
      return map ? (map.get(id) ?? 'personal') : 'personal'
    }
    const workspaceId = this.resolveWorkspaceId()
    const map = this.getOwnershipMap(workspaceId, collection)
    if (!map) return 'personal'
    return map.get(id) ?? 'personal'
  }

  hasExternalCollaborator(collection: string, id: string): boolean {
    const scope = this.readScope
    if (scope) {
      let set = scope.externalSets.get(collection)
      if (set === undefined) {
        const store = this.host.collabStore()
        const workspaceId = this.resolveWorkspaceId()
        if (!store?.collectionExternalCollaborators || !workspaceId) {
          set = null
        } else {
          const key = `${workspaceId}\t${collection}`
          set = this.externalCollaboratorCache.get(key) ?? null
          if (!set) {
            set = store.collectionExternalCollaborators(workspaceId, collection)
            this.externalCollaboratorCache.set(key, set)
          }
        }
        scope.externalSets.set(collection, set)
      }
      return set ? set.has(id) : false
    }
    const store = this.host.collabStore()
    const workspaceId = this.resolveWorkspaceId()
    if (!store?.collectionExternalCollaborators || !workspaceId) return false
    const key = `${workspaceId}\t${collection}`
    let set = this.externalCollaboratorCache.get(key)
    if (!set) {
      set = store.collectionExternalCollaborators(workspaceId, collection)
      this.externalCollaboratorCache.set(key, set)
    }
    return set.has(id)
  }

  /** 正交外部访问标记：是否开启了公开链接或包含外部协作者/访客（不覆盖内部三态）。 */
  hasExternalAccess(collection: string, id: string): boolean {
    return this.hasPublicShare(collection, id) || this.hasExternalCollaborator(collection, id)
  }

  recordOwner(collection: string, id: string): string {
    const workspaceId = this.resolveWorkspaceId()
    const map = this.getOwnerMap(workspaceId, collection)
    if (!map) return ''
    return map.get(id) ?? ''
  }

  isRecordTakenByOtherWorkspace(collection: string, id: string): boolean {
    const store = this.host.collabStore()
    const workspaceId = this.resolveWorkspaceId()
    if (!store?.isRecordTakenByOtherWorkspace || !workspaceId) return false
    return store.isRecordTakenByOtherWorkspace(workspaceId, collection, id)
  }

  private actorCacheKey(actor: NonNullable<ReturnType<AuthorizationService['currentActor']>>): string {
    return actorCacheKey(actor)
  }

  /**
   * 100% 静态元数据预计算当前用户可见的 ID 集合（支持锁定成员视图动态组与 `$scope` / 回收站过滤，不读任何业务行内容），
   * 使云端 RBAC 与 `$scope` 场景全量走 spec.listPage / spec.groupPage SQL 下推快路径。
   * 复用 `ownershipCache` / `ownerCache` 并缓存单次扫描产出的权限与域快照，消除 4x 重复全表扫。
   */
  resolvePushdownAllowedIds(
    collection: string,
    scope: 'personal' | 'workspace' | 'shared' | '' = '',
    trash = false,
  ): string[] | null {
    if (
      collection === COMMENTS_COLLECTION_PATH ||
      collection === EDITOR_BLOCKS_COLLECTION_PATH ||
      collection === TRASH_COLLECTION_PATH ||
      collection === TAGS_COLLECTION_PATH ||
      collection === DATA_COLLECTION_PATH ||
      collection === CHANNELS_COLLECTION_PATH
    ) {
      return null
    }
    const authorization = this.host.authorization()
    const actor = authorization?.currentActor()
    if (!authorization || !actor) return null

    const sharesVer = typeof this.host.shares?.mutationVersion === 'function' ? this.host.shares.mutationVersion() : -1
    const device = this.host.deviceWorkspace()
    const bypassCache = shouldBypassActorReadCache(actor)
    const snapKey = `${actor.workspaceId}\t${collection}\t${this.actorCacheKey(actor)}`
    let snapshot = bypassCache ? undefined : this.pushdownAuthzCache.get(snapKey)
    if (snapshot && device && snapshot.sharesVersion !== sharesVer) {
      snapshot = undefined
    }

    if (!snapshot) {
      const ownershipMap = this.getOwnershipMap(actor.workspaceId, collection)
      const ownerMap = ownershipMap ? null : this.getOwnerMap(actor.workspaceId, collection)
      const candidateMap = ownershipMap ?? ownerMap
      if (!candidateMap) return null

      authorization.preloadCollection(actor.workspaceId, collection, actor.accountId)
      try {
        const isExternal = this.isCurrentActorExternal()
        const publicShareIds = device ? this.recordShareIds(collection) : null
        let cachedOwners: Map<string, string> | null = ownerMap
        const all: string[] = []
        const personal: string[] = []
        const workspace: string[] = []
        const shared: string[] = []

        for (const id of candidateMap.keys()) {
          const decision = authorization.authorize(actor, 'resource:read', {
            type: 'record',
            workspaceId: actor.workspaceId,
            collection,
            recordId: id,
          })
          if (!decision.allowed) continue
          all.push(id)

          if (device) {
            workspace.push(id)
            if (publicShareIds?.has(id)) shared.push(id)
            else personal.push(id)
            continue
          }

          const stored = ownershipMap?.get(id) ?? 'personal'
          if (stored === 'workspace') {
            if (isExternal) shared.push(id)
            else workspace.push(id)
          } else if (stored === 'shared') {
            shared.push(id)
          } else {
            if (cachedOwners === null) {
              cachedOwners = this.getOwnerMap(actor.workspaceId, collection)
            }
            const ownerId = cachedOwners?.get(id) ?? ''
            if (ownerId && ownerId !== actor.accountId) shared.push(id)
            else personal.push(id)
          }
        }

        snapshot = {
          all,
          personal,
          workspace,
          shared,
          sharesVersion: sharesVer,
          filteredCache: new Map(),
        }
        if (!bypassCache) {
          this.pushdownAuthzCache.set(snapKey, snapshot)
        }
      } finally {
        authorization.releaseCollection(actor.workspaceId, collection, actor.accountId)
      }
    }

    const baseIds = scope ? snapshot[scope] : snapshot.all
    if (baseIds.length === 0) return baseIds

    const deletedRev =
      typeof (this.host.tags as { deletedRevision?: () => number }).deletedRevision === 'function'
        ? (this.host.tags as { deletedRevision: () => number }).deletedRevision()
        : -1
    const filterKey = `${scope}\0${trash ? 1 : 0}`
    if (deletedRev >= 0) {
      const cached = snapshot.filteredCache.get(filterKey)
      if (cached && cached.deletedRev === deletedRev) return cached.ids
    }

    const deleted =
      typeof this.host.tags.deletedIds === 'function' ? this.host.tags.deletedIds(collection) : null
    let result: string[]
    if (deleted) {
      if (deleted.size === 0) {
        result = trash ? [] : baseIds
      } else if (trash) {
        result = baseIds.filter((id) => deleted.has(id))
      } else {
        result = baseIds.filter((id) => !deleted.has(id))
      }
    } else {
      result = baseIds.filter((id) => {
        const isDel = this.host.tags.isDeleted(collection, id)
        return trash ? isDel : !isDel
      })
    }

    if (deletedRev >= 0) {
      snapshot.filteredCache.set(filterKey, { deletedRev, ids: result })
    }
    return result
  }

  /** 标签目录只留下当前用户能读到的源记录上贴过的标签；还没贴到公开数据上的，只留给创建人。 */
  indexTagVisible(id: string, accountId: string) {
    const found = this.host.tags.collect(id)
    if (found.items.length > 0) {
      const byCol = new Map<string, string[]>()
      for (const item of found.items) {
        if (item.collection === TAGS_COLLECTION_PATH) continue
        const list = byCol.get(item.collection) ?? []
        list.push(item.id)
        byCol.set(item.collection, list)
      }
      const auth = this.host.authorization()
      const actor = auth?.currentActor()
      for (const [col, ids] of byCol) {
        const liveIds =
          typeof this.host.tags.deletedIds === 'function'
            ? (() => {
                const deleted = this.host.tags.deletedIds(col)
                return deleted.size ? ids.filter((recId) => !deleted.has(recId)) : ids
              })()
            : ids.filter((recId) => !this.host.tags.isDeleted(col, recId))
        if (!liveIds.length) continue
        if (auth && actor) auth.preloadCollection(actor.workspaceId, col, actor.accountId)
        try {
          if (this.visibleRecords(col, liveIds.map((recId) => ({ id: recId }))).length > 0) return true
        } finally {
          if (auth && actor) auth.releaseCollection(actor.workspaceId, col, actor.accountId)
        }
      }
    }
    const createdBy = this.host.tags.recordMeta(TAGS_COLLECTION_PATH, id)?.createdBy?.accountId
    if (createdBy) return createdBy === accountId
    if (getRuntimePolicy().authzMode === 'rbac') return false
    return Boolean(this.host.tags.get(id))
  }

  /** 批注为文档衍生数据：禁止独立分享；读/改/删跟随源文档，且批注作者本人在仍有批注权时可修改/删除自己的批注。 */
  private canActOnComment(
    authorization: AuthorizationService,
    actor: NonNullable<ReturnType<AuthorizationService['currentActor']>>,
    commentId: string,
    action: PermissionAction,
    targetResource: {
      type: 'record'
      workspaceId: string
      collection: string
      recordId: string
      record?: Record<string, unknown>
    },
  ): boolean {
    if (action === 'resource:share' || action === 'resource:manage-permissions') {
      return false
    }
    if (targetResource.collection === COMMENTS_COLLECTION_PATH) {
      return false
    }
    if (authorization.authorize(actor, action, targetResource).allowed) {
      return true
    }
    if (action === 'resource:update' || action === 'resource:delete') {
      const authorId = this.host.tags.recordMeta(COMMENTS_COLLECTION_PATH, commentId)?.createdBy?.accountId
      if (authorId && authorId === actor.accountId) {
        return authorization.authorize(actor, 'resource:comment', targetResource).allowed
      }
    }
    return false
  }

  visibleRecords<T extends { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown; targetPath?: unknown }>(
    collection: string,
    rows: T[],
    action: PermissionAction = 'resource:read',
  ) {
    if (collection === '/views' && (action === 'resource:read' || action === 'resource:list')) {
      return rows
    }
    const authorization = this.host.authorization()
    const actor = authorization?.currentActor()
    if (authorization && actor) {
      const collabStore = this.host.collabStore()
      const isSuperAdmin = Boolean(collabStore?.isSuperAdmin?.(actor.accountId))
      return rows.filter((row) => {
        const rowId = String(row.id ?? '')
        if (collection === PLUGINS_COLLECTION_PATH && rowId) {
          if (collabStore?.isPluginTakenDown?.(rowId)) {
            return isSuperAdmin
          }
          if (
            (action === 'resource:read' || action === 'resource:list') &&
            (collabStore?.hasUserPluginInstall?.(actor.accountId, actor.workspaceId, rowId) ||
              collabStore?.isPublicPlugin?.(rowId))
          ) {
            return true
          }
          if (
            action === 'resource:delete' &&
            (row as { detached?: unknown }).detached === true &&
            collabStore?.hasUserPluginInstall?.(actor.accountId, actor.workspaceId, rowId)
          ) {
            return true
          }
        }
        if (isBuiltinPluginRow(collection, row as { builtin?: unknown })) {
          return action === 'resource:read' || action === 'resource:list'
        }
        const target = resolveScopeTarget(collection, rowId, row)
        const resource = {
          type: 'record' as const,
          workspaceId: actor.workspaceId,
          collection: target.collection,
          recordId: target.id,
          record: row as Record<string, unknown>,
        }
        if (collection === COMMENTS_COLLECTION_PATH) {
          return this.canActOnComment(authorization, actor, rowId, action, resource)
        }
        if (collection === TAGS_COLLECTION_PATH && !String(row.sourceId ?? '') && !String(row.tablePath ?? '')) {
          if (authorization.authorize(actor, action, resource).allowed) return true
          return (action === 'resource:read' || action === 'resource:list') && this.indexTagVisible(rowId, actor.accountId)
        }
        return authorization.authorize(actor, action, resource).allowed
      })
    }
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (rbac && authorization && !actor) {
      return rows.filter(
        (row) => isBuiltinPluginRow(collection, row as { builtin?: unknown }) && (action === 'resource:read' || action === 'resource:list'),
      )
    }
    const membership = this.workspaceMembership()
    if (!membership) {
      if (rbac) {
        return rows.filter(
          (row) => isBuiltinPluginRow(collection, row as { builtin?: unknown }) && (action === 'resource:read' || action === 'resource:list'),
        )
      }
      return rows
    }
    return rows.filter((row) => {
      if (collection === CHANNELS_COLLECTION_PATH) return true
      if (isBuiltinPluginRow(collection, row as { builtin?: unknown })) {
        return action === 'resource:read' || action === 'resource:list'
      }
      const target = resolveScopeTarget(collection, String(row.id ?? ''), row)
      return isRecordInWorkspace(membership, target.collection, target.id)
    })
  }

  isCurrentActorExternal(): boolean {
    if (this.isDeviceWorkspace()) return false
    const authorization = this.host.authorization()
    const actor = authorization?.currentActor()
    if (!authorization || !actor?.workspaceId || !actor.accountId) return false
    if (typeof authorization.membershipKind !== 'function') return false
    return authorization.membershipKind(actor.accountId, actor.workspaceId) !== 'member'
  }

  /**
   * 判定一条已通过可见性鉴权的记录归属哪些逻辑域（Notion 对齐三态）：
   * - `workspace`：全空间内部成员可见（`access_mode = 'members'`，且当前用户为空间内部成员）；
   * - `shared`：非全空间记录中存在协作者（含他人分享给我、我分享给他人、外部访客看到的记录、内置插件）；
   * - `personal`：仅创建者本人可见的私密记录。
   */
  scopeBucketFor(
    collection: string,
    row: { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown },
    isExternal = this.isCurrentActorExternal(),
    resolvedActor?: ReturnType<AuthorizationService['currentActor']>,
  ): { personal: boolean; workspace: boolean; shared: boolean } {
    if (isBuiltinPluginRow(collection, row as { builtin?: unknown })) {
      return { personal: false, workspace: false, shared: true }
    }
    const authorization = this.host.authorization()
    const actor = resolvedActor !== undefined ? resolvedActor : authorization?.currentActor()
    if (!authorization || !actor) {
      return { personal: true, workspace: true, shared: true }
    }
    const id = String(row.id ?? '')
    if (this.isDeviceWorkspace()) {
      // 本机空间没有云端多成员「空间/私人」边界，所有记录都归属当前本机空间；
      // 保留 personal / shared 区分，同时让历史或跨端带来的 $scope: 'workspace' 视图正常命中本机全部数据。
      return this.hasPublicShare(collection, id)
        ? { personal: false, workspace: true, shared: true }
        : { personal: true, workspace: true, shared: false }
    }
    const target = resolveScopeTarget(collection, id, row)
    const wsId = actor.workspaceId || this.resolveWorkspaceId()
    const ownershipMap = wsId ? this.ownershipCache.get(`${wsId}\t${target.collection}`) : undefined
    const stored = ownershipMap ? (ownershipMap.get(target.id) ?? 'personal') : this.ownershipOf(target.collection, target.id)
    if (stored === 'workspace') {
      if (isExternal) return { personal: false, workspace: false, shared: true }
      return { personal: false, workspace: true, shared: false }
    }
    if (stored === 'shared') {
      return { personal: false, workspace: false, shared: true }
    }
    const ownerMap = wsId ? this.ownerCache.get(`${wsId}\t${target.collection}`) : undefined
    const ownerId = ownerMap ? (ownerMap.get(target.id) ?? '') : this.recordOwner(target.collection, target.id)
    if (ownerId && ownerId !== actor.accountId) {
      return { personal: false, workspace: false, shared: true }
    }
    return { personal: true, workspace: false, shared: false }
  }

  recordsInScope<T extends { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown }>(
    collection: string,
    rows: T[],
    scope: 'personal' | 'workspace' | 'shared' | '',
  ) {
    if (!scope) return rows
    const authorization = this.host.authorization()
    const actor = authorization?.currentActor()
    if (!authorization || !actor) return rows
    return this.withReadScope(() => {
      const isExternal = this.isCurrentActorExternal()
      return rows.filter((row) => this.scopeBucketFor(collection, row, isExternal)[scope])
    })
  }

  attachWorkspaceRecord(
    collection: string,
    recordId: string,
    policy?: {
      accessMode?: 'inherit' | 'private' | 'members'
      memberDefaultRole?: 'viewer' | 'editor'
      parentCollection?: string
      parentRecordId?: string
    },
  ) {
    const store = this.host.collabStore()
    const workspaceId = this.resolveWorkspaceId()
    if (!store || !workspaceId) return
    store.attach(workspaceId, collection, recordId, Date.now(), policy)
    const key = `${workspaceId}\t${collection}`
    this.ownerCache.delete(key)
    this.ownershipCache.delete(key)
    this.externalCollaboratorCache.delete(key)
    this.recordShareCache.delete(key)
    const snapPrefix = `${key}\t`
    for (const k of [...this.pushdownAuthzCache.keys()]) {
      if (k.startsWith(snapPrefix)) this.pushdownAuthzCache.delete(k)
    }
  }

  markPublicView(collection: string, recordId: string) {
    this.clearShareCaches()
    void this.markPublicViewAsync(collection, recordId)
  }

  rememberScope(collection: string, recordId: string, scope: 'personal' | 'workspace' | 'shared') {
    if (scope === 'shared') {
      const device = this.host.deviceWorkspace()
      this.attachWorkspaceRecord(collection, recordId, {
        accessMode: device ? 'private' : 'members',
        ...(!device ? { memberDefaultRole: 'viewer' as const } : {}),
      })
      this.markPublicView(collection, recordId)
      return
    }
    this.attachWorkspaceRecord(collection, recordId, {
      accessMode: scope === 'workspace' ? 'members' : 'private',
      ...(scope === 'workspace' ? { memberDefaultRole: 'editor' as const } : {}),
    })
  }

  assertLiveRecord(
    spec: CollectionSpec,
    id: string,
    action: PermissionAction = 'resource:read',
    record?: { id?: unknown },
  ) {
    const collabStore = this.host.collabStore()
    const authorization = this.host.authorization()
    const actor = authorization?.currentActor()
    if (spec.path === PLUGINS_COLLECTION_PATH) {
      if (collabStore?.isPluginTakenDown?.(id)) {
        if (this.host.deviceWorkspace() || collabStore?.isSuperAdmin?.(currentAccountId())) return
        throw new Error('该插件已被超级管理员合规下架')
      }
      if (
        (action === 'resource:read' || action === 'resource:list') &&
        actor &&
        (collabStore?.hasUserPluginInstall?.(actor.accountId, actor.workspaceId, id) ||
          collabStore?.isPublicPlugin?.(id))
      ) {
        return
      }
    }
    if (isBuiltinPluginRecord(spec, id, record)) {
      if (action === 'resource:read' || action === 'resource:list') return
      if (this.host.deviceWorkspace() || collabStore?.isSuperAdmin?.(currentAccountId())) return
      throw new Error('permission denied: INSUFFICIENT_PERMISSION')
    }
    if (this.host.tags.isDeleted(spec.path, id)) throw new Error(`unknown record: ${spec.path}/${id}`)
    if (authorization && actor) {
      const target = resolveScopeTarget(spec.path, id, record)
      const resource = {
        type: 'record' as const,
        workspaceId: actor.workspaceId,
        collection: target.collection,
        recordId: target.id,
        ...(record ? { record: record as Record<string, unknown> } : {}),
      }
      if (spec.path === COMMENTS_COLLECTION_PATH) {
        if (!this.canActOnComment(authorization, actor, id, action, resource)) {
          throw new Error(`unknown record: ${spec.path}/${id}`)
        }
        return
      }
      const decision = authorization.authorize(actor, action, resource)
      if (!decision.allowed) {
        if (
          spec.path === TAGS_COLLECTION_PATH &&
          (action === 'resource:read' || action === 'resource:list') &&
          this.indexTagVisible(id, actor.accountId)
        ) {
          return
        }
        throw new Error(`unknown record: ${spec.path}/${id}`)
      }
      return
    }
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (rbac && authorization && !actor) {
      throw new Error(`unknown record: ${spec.path}/${id}`)
    }
    const membership = this.workspaceMembership()
    if (!membership) {
      if (rbac) throw new Error(`unknown record: ${spec.path}/${id}`)
      return
    }
    if (spec.path === CHANNELS_COLLECTION_PATH) return
    const target = resolveScopeTarget(spec.path, id, record)
    if (!isRecordInWorkspace(membership, target.collection, target.id)) {
      throw new Error(`unknown record: ${spec.path}/${id}`)
    }
  }

  recordShareIds(collection: string) {
    const scope = this.readScope
    if (scope) {
      const hit = scope.shareSets.get(collection)
      if (hit) return hit
    }
    const sharesVer = typeof this.host.shares?.mutationVersion === 'function' ? this.host.shares.mutationVersion() : -1
    if (sharesVer !== this.lastSharesVersion) {
      this.recordShareCache.clear()
      this.lastSharesVersion = sharesVer
    }
    const workspaceId = this.resolveWorkspaceId()
    const key = `${workspaceId || this.cacheWorkspaceId()}\t${collection}`
    const cached = this.recordShareCache.get(key)
    if (cached) {
      if (scope) scope.shareSets.set(collection, cached)
      return cached
    }
    let ids = new Set<string>()
    try {
      ids = collectEffectivePublicRecordIds(
        this.host.shares,
        collection,
        workspaceId,
        this.host.collabStore() ?? undefined,
      )
    } catch {
      /* 分享库还没打开时按无分享处理 */
    }
    this.recordShareCache.set(key, ids)
    if (scope) scope.shareSets.set(collection, ids)
    return ids
  }

  hasPublicShare(collection: string, id: string) {
    return this.recordShareIds(collection).has(id)
  }

  /** Notion 对齐三态内部展示文案：私人 / 共享 / 空间（公开外链与外部协作者由 hasExternalAccess 正交呈现）。 */
  shareScopeLabel(collection: string, id: string, _record: DbRecord, stored: 'personal' | 'workspace' | 'shared') {
    if (this.isDeviceWorkspace()) {
      return this.hasPublicShare(collection, id) ? '共享' : '私人'
    }
    return SHARE_SCOPE_LABEL[stored]
  }

  shareRoleLabel(spec: CollectionSpec, record: DbRecord) {
    const authorization = this.host.authorization()
    const actor = authorization?.currentActor()
    if (!authorization || !actor) return '管理'
    const target = resolveScopeTarget(spec.path, String(record.id ?? ''), record)
    const decision = authorization.authorize(actor, 'resource:read', {
      type: 'record',
      workspaceId: actor.workspaceId,
      collection: target.collection,
      recordId: target.id,
      record: record as Record<string, unknown>,
    })
    return accessLabel(decision.allowed ? decision.effectiveRole : null)
  }

  // ---- Native Async SqlDriverPort-backed APIs ----

  private useAsyncAuthz(): boolean {
    if (typeof this.host.tags.hasSqlDriver === 'function' && this.host.tags.hasSqlDriver()) return true
    return this.host.collabStore()?.sql?.dialect === 'postgres'
  }

  private async currentActorAsync(
    authorization?: AuthorizationService,
  ): Promise<ReturnType<AuthorizationService['currentActor']>> {
    const auth = authorization ?? this.host.authorization()
    if (!auth) return null
    if (this.useAsyncAuthz() && typeof auth.currentActorAsync === 'function') {
      return auth.currentActorAsync()
    }
    return auth.currentActor()
  }

  private async resolveWorkspaceIdAsync(): Promise<string> {
    const fromRequest = currentRequestWorkspaceId().trim()
    if (fromRequest) return fromRequest
    const actor = await this.currentActorAsync()
    const fromActor = actor?.workspaceId?.trim()
    if (fromActor) return fromActor
    if (getRuntimePolicy().allowImplicitActiveWorkspace) {
      const store = this.host.collabStore()
      if (store?.activeWorkspaceIdAsync) {
        return String((await store.activeWorkspaceIdAsync()) ?? '').trim()
      }
      return String(store?.activeWorkspaceId?.() ?? '').trim()
    }
    return ''
  }

  private async getOwnershipMapAsync(
    workspaceId: string,
    collection: string,
  ): Promise<Map<string, 'personal' | 'workspace' | 'shared'> | null> {
    const store = this.host.collabStore()
    if (!workspaceId || (!store?.collectionOwnershipAsync && !store?.collectionOwnership)) return null
    const key = `${workspaceId}\t${collection}`
    let map = this.ownershipCache.get(key)
    if (!map) {
      map = store.collectionOwnershipAsync
        ? await store.collectionOwnershipAsync(workspaceId, collection)
        : store.collectionOwnership!(workspaceId, collection)
      this.ownershipCache.set(key, map)
    }
    return map
  }

  private async getOwnerMapAsync(workspaceId: string, collection: string): Promise<Map<string, string> | null> {
    const store = this.host.collabStore()
    if (!workspaceId || (!store?.collectionRecordOwnersAsync && !store?.collectionRecordOwners)) return null
    const key = `${workspaceId}\t${collection}`
    let map = this.ownerCache.get(key)
    if (!map) {
      map = store.collectionRecordOwnersAsync
        ? await store.collectionRecordOwnersAsync(workspaceId, collection)
        : store.collectionRecordOwners!(workspaceId, collection)
      this.ownerCache.set(key, map)
    }
    return map
  }

  private async getExternalCollaboratorsAsync(workspaceId: string, collection: string): Promise<Set<string> | null> {
    const store = this.host.collabStore()
    if (!workspaceId || (!store?.collectionExternalCollaboratorsAsync && !store?.collectionExternalCollaborators)) {
      return null
    }
    const key = `${workspaceId}\t${collection}`
    let set = this.externalCollaboratorCache.get(key)
    if (!set) {
      set = store.collectionExternalCollaboratorsAsync
        ? await store.collectionExternalCollaboratorsAsync(workspaceId, collection)
        : store.collectionExternalCollaborators!(workspaceId, collection)
      this.externalCollaboratorCache.set(key, set)
    }
    return set
  }

  async recordShareIdsAsync(collection: string, workspaceIdOverride?: string): Promise<Set<string>> {
    const sharesVer = typeof this.host.shares?.mutationVersion === 'function' ? this.host.shares.mutationVersion() : -1
    if (sharesVer !== this.lastSharesVersion) {
      this.recordShareCache.clear()
      this.lastSharesVersion = sharesVer
    }
    const workspaceId = workspaceIdOverride ?? (await this.resolveWorkspaceIdAsync())
    const key = `${workspaceId}\t${collection}`
    const cached = this.recordShareCache.get(key)
    if (cached) return cached
    let ids = new Set<string>()
    try {
      ids = await collectEffectivePublicRecordIdsAsync(
        this.host.shares,
        collection,
        workspaceId,
        this.host.collabStore() ?? undefined,
      )
    } catch {
      /* 分享库还没打开时按无分享处理 */
    }
    this.recordShareCache.set(key, ids)
    return ids
  }

  /**
   * 异步预热指定集合的归属、所有者、外部协作者与公开外链缓存，
   * 使后续同步装饰 / 域划分 / 广播可见性计算 100% 命中内存缓存。
   */
  async warmCollectionOverlayAsync(collection: string, workspaceIdOverride?: string): Promise<void> {
    const workspaceId = workspaceIdOverride ?? (await this.resolveWorkspaceIdAsync())
    if (!workspaceId) return
    await Promise.all([
      this.getOwnershipMapAsync(workspaceId, collection),
      this.getOwnerMapAsync(workspaceId, collection),
      this.getExternalCollaboratorsAsync(workspaceId, collection),
      this.recordShareIdsAsync(collection, workspaceId),
    ])
  }

  async ownershipOfAsync(collection: string, id: string): Promise<'personal' | 'workspace' | 'shared'> {
    const workspaceId = await this.resolveWorkspaceIdAsync()
    const map = await this.getOwnershipMapAsync(workspaceId, collection)
    if (!map) return 'personal'
    return map.get(id) ?? 'personal'
  }

  async recordOwnerAsync(collection: string, id: string): Promise<string> {
    const workspaceId = await this.resolveWorkspaceIdAsync()
    const map = await this.getOwnerMapAsync(workspaceId, collection)
    if (!map) return ''
    return map.get(id) ?? ''
  }

  async hasExternalCollaboratorAsync(collection: string, id: string): Promise<boolean> {
    const workspaceId = await this.resolveWorkspaceIdAsync()
    const set = await this.getExternalCollaboratorsAsync(workspaceId, collection)
    return set ? set.has(id) : false
  }

  async hasExternalAccessAsync(collection: string, id: string): Promise<boolean> {
    const shareIds = await this.recordShareIdsAsync(collection)
    if (shareIds.has(id)) return true
    return this.hasExternalCollaboratorAsync(collection, id)
  }

  async isRecordTakenByOtherWorkspaceAsync(collection: string, id: string): Promise<boolean> {
    const store = this.host.collabStore()
    const workspaceId = await this.resolveWorkspaceIdAsync()
    if (!workspaceId) return false
    if (store?.isRecordTakenByOtherWorkspaceAsync) {
      return store.isRecordTakenByOtherWorkspaceAsync(workspaceId, collection, id)
    }
    if (store?.isRecordTakenByOtherWorkspace) {
      return store.isRecordTakenByOtherWorkspace(workspaceId, collection, id)
    }
    return false
  }

  async isRecordInWorkspaceAsync(collection: string, id: string): Promise<boolean> {
    const store = this.host.collabStore()
    if (!store) return true
    if (!this.useAsyncAuthz()) {
      const membership = this.workspaceMembership()
      return !membership || isRecordInWorkspace(membership, collection, id)
    }
    const workspaceId = await this.resolveWorkspaceIdAsync()
    if (!workspaceId) return true
    const ownershipMap = await this.getOwnershipMapAsync(workspaceId, collection)
    if (ownershipMap) {
      if (ownershipMap.has(id)) return true
      if (currentAccountId()) return false
      const home = store.homeWorkspaceIdAsync
        ? await store.homeWorkspaceIdAsync()
        : store.homeWorkspaceId?.() ?? null
      if (workspaceId !== home) return false
      return !(await this.isRecordTakenByOtherWorkspaceAsync(collection, id))
    }
    const membership = this.workspaceMembership()
    return !membership || isRecordInWorkspace(membership, collection, id)
  }

  async isCurrentActorExternalAsync(): Promise<boolean> {
    if (this.host.deviceWorkspace()) return false
    const authorization = this.host.authorization()
    const actor = await this.currentActorAsync(authorization)
    if (!authorization || !actor?.workspaceId || !actor.accountId) return false
    if (typeof authorization.membershipKindAsync === 'function') {
      return (await authorization.membershipKindAsync(actor.accountId, actor.workspaceId)) !== 'member'
    }
    if (typeof authorization.membershipKind !== 'function') return false
    return authorization.membershipKind(actor.accountId, actor.workspaceId) !== 'member'
  }

  async resolvePushdownAllowedIdsAsync(
    collection: string,
    scope: 'personal' | 'workspace' | 'shared' | '' = '',
    trash = false,
  ): Promise<string[] | null> {
    if (
      collection === COMMENTS_COLLECTION_PATH ||
      collection === EDITOR_BLOCKS_COLLECTION_PATH ||
      collection === TRASH_COLLECTION_PATH ||
      collection === TAGS_COLLECTION_PATH ||
      collection === DATA_COLLECTION_PATH ||
      collection === CHANNELS_COLLECTION_PATH
    ) {
      return null
    }
    const authorization = this.host.authorization()
    const actor = await this.currentActorAsync(authorization)
    if (!authorization || !actor) return null

    const sharesVer = typeof this.host.shares?.mutationVersion === 'function' ? this.host.shares.mutationVersion() : -1
    const device = this.host.deviceWorkspace()
    const bypassCache = shouldBypassActorReadCache(actor)
    const snapKey = `${actor.workspaceId}\t${collection}\t${this.actorCacheKey(actor)}`
    let snapshot = bypassCache ? undefined : this.pushdownAuthzCache.get(snapKey)
    if (snapshot && device && snapshot.sharesVersion !== sharesVer) {
      snapshot = undefined
    }

    if (!snapshot) {
      const ownershipMap = await this.getOwnershipMapAsync(actor.workspaceId, collection)
      const ownerMap = ownershipMap ? null : await this.getOwnerMapAsync(actor.workspaceId, collection)
      const candidateMap = ownershipMap ?? ownerMap
      if (!candidateMap) return null

      if (this.useAsyncAuthz() && typeof authorization.preloadCollectionAsync === 'function') {
        await authorization.preloadCollectionAsync(actor.workspaceId, collection, actor.accountId)
      } else {
        authorization.preloadCollection(actor.workspaceId, collection, actor.accountId)
      }
      try {
        const isExternal = await this.isCurrentActorExternalAsync()
        const publicShareIds = device ? await this.recordShareIdsAsync(collection, actor.workspaceId) : null
        let cachedOwners: Map<string, string> | null = ownerMap
        const all: string[] = []
        const personal: string[] = []
        const workspace: string[] = []
        const shared: string[] = []
        const useAsyncAuth = this.useAsyncAuthz() && typeof authorization.authorizeAsync === 'function'

        for (const id of candidateMap.keys()) {
          const resource = {
            type: 'record' as const,
            workspaceId: actor.workspaceId,
            collection,
            recordId: id,
          }
          const decision = useAsyncAuth
            ? await authorization.authorizeAsync(actor, 'resource:read', resource)
            : authorization.authorize(actor, 'resource:read', resource)
          if (!decision.allowed) continue
          all.push(id)

          if (device) {
            workspace.push(id)
            if (publicShareIds?.has(id)) shared.push(id)
            else personal.push(id)
            continue
          }

          const stored = ownershipMap?.get(id) ?? 'personal'
          if (stored === 'workspace') {
            if (isExternal) shared.push(id)
            else workspace.push(id)
          } else if (stored === 'shared') {
            shared.push(id)
          } else {
            if (cachedOwners === null) {
              cachedOwners = await this.getOwnerMapAsync(actor.workspaceId, collection)
            }
            const ownerId = cachedOwners?.get(id) ?? ''
            if (ownerId && ownerId !== actor.accountId) shared.push(id)
            else personal.push(id)
          }
        }

        snapshot = {
          all,
          personal,
          workspace,
          shared,
          sharesVersion: sharesVer,
          filteredCache: new Map(),
        }
        if (!bypassCache) {
          this.pushdownAuthzCache.set(snapKey, snapshot)
        }
      } finally {
        authorization.releaseCollection(actor.workspaceId, collection, actor.accountId)
      }
    }

    const baseIds = scope ? snapshot[scope] : snapshot.all
    if (baseIds.length === 0) return baseIds

    const deletedRev =
      typeof (this.host.tags as { deletedRevision?: () => number }).deletedRevision === 'function'
        ? (this.host.tags as { deletedRevision: () => number }).deletedRevision()
        : -1
    const filterKey = `${scope}\0${trash ? 1 : 0}`
    if (deletedRev >= 0) {
      const cached = snapshot.filteredCache.get(filterKey)
      if (cached && cached.deletedRev === deletedRev) return cached.ids
    }

    const deleted =
      typeof this.host.tags.deletedIdsAsync === 'function'
        ? await this.host.tags.deletedIdsAsync(collection)
        : typeof this.host.tags.deletedIds === 'function'
          ? this.host.tags.deletedIds(collection)
          : null
    let result: string[]
    if (deleted) {
      if (deleted.size === 0) {
        result = trash ? [] : baseIds
      } else if (trash) {
        result = baseIds.filter((id) => deleted.has(id))
      } else {
        result = baseIds.filter((id) => !deleted.has(id))
      }
    } else {
      result = []
      for (const id of baseIds) {
        const isDel =
          typeof this.host.tags.isDeletedAsync === 'function'
            ? await this.host.tags.isDeletedAsync(collection, id)
            : this.host.tags.isDeleted(collection, id)
        if (trash ? isDel : !isDel) result.push(id)
      }
    }

    if (deletedRev >= 0) {
      snapshot.filteredCache.set(filterKey, { deletedRev, ids: result })
    }
    return result
  }

  async indexTagVisibleAsync(id: string, accountId: string): Promise<boolean> {
    const found =
      typeof this.host.tags.collectAsync === 'function'
        ? await this.host.tags.collectAsync(id)
        : this.host.tags.collect(id)
    if (found.items.length > 0) {
      const byCol = new Map<string, string[]>()
      for (const item of found.items) {
        if (item.collection === TAGS_COLLECTION_PATH) continue
        const list = byCol.get(item.collection) ?? []
        list.push(item.id)
        byCol.set(item.collection, list)
      }
      const auth = this.host.authorization()
      const actor = await this.currentActorAsync(auth)
      for (const [col, ids] of byCol) {
        const deleted =
          typeof this.host.tags.deletedIdsAsync === 'function'
            ? await this.host.tags.deletedIdsAsync(col)
            : typeof this.host.tags.deletedIds === 'function'
              ? this.host.tags.deletedIds(col)
              : null
        const liveIds = deleted
          ? deleted.size
            ? ids.filter((recId) => !deleted.has(recId))
            : ids
          : ids.filter((recId) => !this.host.tags.isDeleted(col, recId))
        if (!liveIds.length) continue
        if (auth && actor) {
          if (this.useAsyncAuthz() && typeof auth.preloadCollectionAsync === 'function') {
            await auth.preloadCollectionAsync(actor.workspaceId, col, actor.accountId)
          } else {
            auth.preloadCollection(actor.workspaceId, col, actor.accountId)
          }
        }
        try {
          const visible = await this.visibleRecordsAsync(
            col,
            liveIds.map((recId) => ({ id: recId })),
          )
          if (visible.length > 0) return true
        } finally {
          if (auth && actor) auth.releaseCollection(actor.workspaceId, col, actor.accountId)
        }
      }
    }
    const meta =
      typeof this.host.tags.recordMetaAsync === 'function'
        ? await this.host.tags.recordMetaAsync(TAGS_COLLECTION_PATH, id)
        : this.host.tags.recordMeta(TAGS_COLLECTION_PATH, id)
    const createdBy = meta?.createdBy?.accountId
    if (createdBy) return createdBy === accountId
    if (getRuntimePolicy().authzMode === 'rbac') return false
    const tag =
      typeof this.host.tags.getAsync === 'function' ? await this.host.tags.getAsync(id) : this.host.tags.get(id)
    return Boolean(tag)
  }

  private async canActOnCommentAsync(
    authorization: AuthorizationService,
    actor: NonNullable<ReturnType<AuthorizationService['currentActor']>>,
    commentId: string,
    action: PermissionAction,
    targetResource: {
      type: 'record'
      workspaceId: string
      collection: string
      recordId: string
      record?: Record<string, unknown>
    },
  ): Promise<boolean> {
    if (action === 'resource:share' || action === 'resource:manage-permissions') {
      return false
    }
    if (targetResource.collection === COMMENTS_COLLECTION_PATH) {
      return false
    }
    const useAsyncAuth = this.useAsyncAuthz() && typeof authorization.authorizeAsync === 'function'
    const primary = useAsyncAuth
      ? await authorization.authorizeAsync(actor, action, targetResource)
      : authorization.authorize(actor, action, targetResource)
    if (primary.allowed) return true
    if (action === 'resource:update' || action === 'resource:delete') {
      const meta =
        typeof this.host.tags.recordMetaAsync === 'function'
          ? await this.host.tags.recordMetaAsync(COMMENTS_COLLECTION_PATH, commentId)
          : this.host.tags.recordMeta(COMMENTS_COLLECTION_PATH, commentId)
      const authorId = meta?.createdBy?.accountId
      if (authorId && authorId === actor.accountId) {
        const commentDec = useAsyncAuth
          ? await authorization.authorizeAsync(actor, 'resource:comment', targetResource)
          : authorization.authorize(actor, 'resource:comment', targetResource)
        return commentDec.allowed
      }
    }
    return false
  }

  async visibleRecordsAsync<
    T extends {
      id?: unknown
      pageId?: unknown
      collection?: unknown
      sessionId?: unknown
      sourceId?: unknown
      tablePath?: unknown
      targetPath?: unknown
    },
  >(collection: string, rows: T[], action: PermissionAction = 'resource:read'): Promise<T[]> {
    if (collection === '/views' && (action === 'resource:read' || action === 'resource:list')) {
      return rows
    }
    const authorization = this.host.authorization()
    const actor = await this.currentActorAsync(authorization)
    if (authorization && actor) {
      const collabStore = this.host.collabStore()
      const isSuperAdmin = collabStore?.isSuperAdminAsync
        ? await collabStore.isSuperAdminAsync(actor.accountId)
        : Boolean(collabStore?.isSuperAdmin?.(actor.accountId))
      const useAsyncAuth = this.useAsyncAuthz() && typeof authorization.authorizeAsync === 'function'
      const out: T[] = []
      for (const row of rows) {
        const rowId = String(row.id ?? '')
        if (collection === PLUGINS_COLLECTION_PATH && rowId) {
          const takenDown = collabStore?.isPluginTakenDownAsync
            ? await collabStore.isPluginTakenDownAsync(rowId)
            : Boolean(collabStore?.isPluginTakenDown?.(rowId))
          if (takenDown) {
            if (isSuperAdmin) out.push(row)
            continue
          }
          if (action === 'resource:read' || action === 'resource:list') {
            const installed = collabStore?.hasUserPluginInstallAsync
              ? await collabStore.hasUserPluginInstallAsync(actor.accountId, actor.workspaceId, rowId)
              : Boolean(collabStore?.hasUserPluginInstall?.(actor.accountId, actor.workspaceId, rowId))
            const isPublic = installed
              ? false
              : collabStore?.isPublicPluginAsync
                ? await collabStore.isPublicPluginAsync(rowId)
                : Boolean(collabStore?.isPublicPlugin?.(rowId))
            if (installed || isPublic) {
              out.push(row)
              continue
            }
          }
          if (action === 'resource:delete' && (row as { detached?: unknown }).detached === true) {
            const installed = collabStore?.hasUserPluginInstallAsync
              ? await collabStore.hasUserPluginInstallAsync(actor.accountId, actor.workspaceId, rowId)
              : Boolean(collabStore?.hasUserPluginInstall?.(actor.accountId, actor.workspaceId, rowId))
            if (installed) {
              out.push(row)
              continue
            }
          }
        }
        if (isBuiltinPluginRow(collection, row as { builtin?: unknown })) {
          if (action === 'resource:read' || action === 'resource:list') out.push(row)
          continue
        }
        const target = resolveScopeTarget(collection, rowId, row)
        const resource = {
          type: 'record' as const,
          workspaceId: actor.workspaceId,
          collection: target.collection,
          recordId: target.id,
          record: row as Record<string, unknown>,
        }
        if (collection === COMMENTS_COLLECTION_PATH) {
          if (await this.canActOnCommentAsync(authorization, actor, rowId, action, resource)) out.push(row)
          continue
        }
        if (collection === TAGS_COLLECTION_PATH && !String(row.sourceId ?? '') && !String(row.tablePath ?? '')) {
          const dec = useAsyncAuth
            ? await authorization.authorizeAsync(actor, action, resource)
            : authorization.authorize(actor, action, resource)
          if (dec.allowed) {
            out.push(row)
            continue
          }
          if (
            (action === 'resource:read' || action === 'resource:list') &&
            (await this.indexTagVisibleAsync(rowId, actor.accountId))
          ) {
            out.push(row)
          }
          continue
        }
        const dec = useAsyncAuth
          ? await authorization.authorizeAsync(actor, action, resource)
          : authorization.authorize(actor, action, resource)
        if (dec.allowed) out.push(row)
      }
      return out
    }
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (rbac && authorization && !actor) {
      return rows.filter(
        (row) => isBuiltinPluginRow(collection, row as { builtin?: unknown }) && (action === 'resource:read' || action === 'resource:list'),
      )
    }
    if (this.useAsyncAuthz()) {
      const store = this.host.collabStore()
      if (!store) {
        if (rbac) {
          return rows.filter(
            (row) =>
              isBuiltinPluginRow(collection, row as { builtin?: unknown }) &&
              (action === 'resource:read' || action === 'resource:list'),
          )
        }
        return rows
      }
      const out: T[] = []
      for (const row of rows) {
        if (collection === CHANNELS_COLLECTION_PATH) {
          out.push(row)
          continue
        }
        if (isBuiltinPluginRow(collection, row as { builtin?: unknown })) {
          if (action === 'resource:read' || action === 'resource:list') out.push(row)
          continue
        }
        const target = resolveScopeTarget(collection, String(row.id ?? ''), row)
        if (await this.isRecordInWorkspaceAsync(target.collection, target.id)) out.push(row)
      }
      return out
    }
    return this.visibleRecords(collection, rows, action)
  }

  async attachWorkspaceRecordAsync(
    collection: string,
    recordId: string,
    policy?: {
      accessMode?: 'inherit' | 'private' | 'members'
      memberDefaultRole?: 'viewer' | 'editor'
      parentCollection?: string
      parentRecordId?: string
    },
  ): Promise<void> {
    const store = this.host.collabStore()
    const workspaceId = await this.resolveWorkspaceIdAsync()
    if (!store || !workspaceId) return
    if (store.attachAsync) {
      await store.attachAsync(workspaceId, collection, recordId, Date.now(), policy)
    } else {
      store.attach(workspaceId, collection, recordId, Date.now(), policy)
    }
    const key = `${workspaceId}\t${collection}`
    this.ownerCache.delete(key)
    this.ownershipCache.delete(key)
    this.externalCollaboratorCache.delete(key)
    this.recordShareCache.delete(key)
    const snapPrefix = `${key}\t`
    for (const k of [...this.pushdownAuthzCache.keys()]) {
      if (k.startsWith(snapPrefix)) this.pushdownAuthzCache.delete(k)
    }
  }

  async markPublicViewAsync(collection: string, recordId: string): Promise<void> {
    try {
      const workspaceId = await this.resolveWorkspaceIdAsync()
      await this.host.shares.upsertAsync({
        kind: 'record',
        collection,
        recordId,
        password: null,
        allowCopy: false,
        ...(workspaceId ? { workspaceId } : {}),
      })
      this.clearShareCaches()
    } catch {
      /* 分享库还没打开时，列表仍按协作者计算 */
    }
  }

  async rememberScopeAsync(
    collection: string,
    recordId: string,
    scope: 'personal' | 'workspace' | 'shared',
  ): Promise<void> {
    if (scope === 'shared') {
      const device = this.host.deviceWorkspace()
      await this.attachWorkspaceRecordAsync(collection, recordId, {
        accessMode: device ? 'private' : 'members',
        ...(!device ? { memberDefaultRole: 'viewer' as const } : {}),
      })
      await this.markPublicViewAsync(collection, recordId)
      return
    }
    await this.attachWorkspaceRecordAsync(collection, recordId, {
      accessMode: scope === 'workspace' ? 'members' : 'private',
      ...(scope === 'workspace' ? { memberDefaultRole: 'editor' as const } : {}),
    })
  }

  async assertLiveRecordAsync(
    spec: CollectionSpec,
    id: string,
    action: PermissionAction = 'resource:read',
    record?: { id?: unknown },
  ): Promise<void> {
    const collabStore = this.host.collabStore()
    const authorization = this.host.authorization()
    const actor = await this.currentActorAsync(authorization)
    if (spec.path === PLUGINS_COLLECTION_PATH) {
      const takenDown = collabStore?.isPluginTakenDownAsync
        ? await collabStore.isPluginTakenDownAsync(id)
        : Boolean(collabStore?.isPluginTakenDown?.(id))
      if (takenDown) {
        const isAdmin = collabStore?.isSuperAdminAsync
          ? await collabStore.isSuperAdminAsync(currentAccountId())
          : Boolean(collabStore?.isSuperAdmin?.(currentAccountId()))
        if (this.host.deviceWorkspace() || isAdmin) return
        throw new Error('该插件已被超级管理员合规下架')
      }
      if ((action === 'resource:read' || action === 'resource:list') && actor) {
        const installed = collabStore?.hasUserPluginInstallAsync
          ? await collabStore.hasUserPluginInstallAsync(actor.accountId, actor.workspaceId, id)
          : Boolean(collabStore?.hasUserPluginInstall?.(actor.accountId, actor.workspaceId, id))
        const isPublic = installed
          ? false
          : collabStore?.isPublicPluginAsync
            ? await collabStore.isPublicPluginAsync(id)
            : Boolean(collabStore?.isPublicPlugin?.(id))
        if (installed || isPublic) {
          return
        }
      }
    }
    if (isBuiltinPluginRecord(spec, id, record)) {
      if (action === 'resource:read' || action === 'resource:list') return
      const isAdmin = collabStore?.isSuperAdminAsync
        ? await collabStore.isSuperAdminAsync(currentAccountId())
        : Boolean(collabStore?.isSuperAdmin?.(currentAccountId()))
      if (this.host.deviceWorkspace() || isAdmin) return
      throw new Error('permission denied: INSUFFICIENT_PERMISSION')
    }
    const isDel =
      typeof this.host.tags.isDeletedAsync === 'function'
        ? await this.host.tags.isDeletedAsync(spec.path, id)
        : this.host.tags.isDeleted(spec.path, id)
    if (isDel) throw new Error(`unknown record: ${spec.path}/${id}`)
    if (authorization && actor) {
      const target = resolveScopeTarget(spec.path, id, record)
      const resource = {
        type: 'record' as const,
        workspaceId: actor.workspaceId,
        collection: target.collection,
        recordId: target.id,
        ...(record ? { record: record as Record<string, unknown> } : {}),
      }
      if (spec.path === COMMENTS_COLLECTION_PATH) {
        if (!(await this.canActOnCommentAsync(authorization, actor, id, action, resource))) {
          throw new Error(`unknown record: ${spec.path}/${id}`)
        }
        return
      }
      const decision =
        this.useAsyncAuthz() && typeof authorization.authorizeAsync === 'function'
          ? await authorization.authorizeAsync(actor, action, resource)
          : authorization.authorize(actor, action, resource)
      if (!decision.allowed) {
        if (
          spec.path === TAGS_COLLECTION_PATH &&
          (action === 'resource:read' || action === 'resource:list') &&
          (await this.indexTagVisibleAsync(id, actor.accountId))
        ) {
          return
        }
        throw new Error(`unknown record: ${spec.path}/${id}`)
      }
      return
    }
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (rbac && authorization && !actor) {
      throw new Error(`unknown record: ${spec.path}/${id}`)
    }
    if (this.useAsyncAuthz()) {
      if (!collabStore) {
        if (rbac) throw new Error(`unknown record: ${spec.path}/${id}`)
        return
      }
      if (spec.path === CHANNELS_COLLECTION_PATH) return
      const target = resolveScopeTarget(spec.path, id, record)
      if (!(await this.isRecordInWorkspaceAsync(target.collection, target.id))) {
        throw new Error(`unknown record: ${spec.path}/${id}`)
      }
      return
    }
    this.assertLiveRecord(spec, id, action, record)
  }

  async shareRoleLabelAsync(spec: CollectionSpec, record: DbRecord): Promise<string> {
    const authorization = this.host.authorization()
    const actor = await this.currentActorAsync(authorization)
    if (!authorization || !actor) return '管理'
    const target = resolveScopeTarget(spec.path, String(record.id ?? ''), record)
    const resource = {
      type: 'record' as const,
      workspaceId: actor.workspaceId,
      collection: target.collection,
      recordId: target.id,
      record: record as Record<string, unknown>,
    }
    const decision =
      this.useAsyncAuthz() && typeof authorization.authorizeAsync === 'function'
        ? await authorization.authorizeAsync(actor, 'resource:read', resource)
        : authorization.authorize(actor, 'resource:read', resource)
    return accessLabel(decision.allowed ? decision.effectiveRole : null)
  }
}
