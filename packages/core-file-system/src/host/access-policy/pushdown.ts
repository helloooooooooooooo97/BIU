import { actorCacheKey, isNonPushdownCollection, shouldBypassActorReadCache } from './scope-helpers.ts'
import type { AccessPolicyCacheStore } from './cache-store.ts'
import {
  asSyncAuthz,
  type AccessPolicyHost,
  type OwnershipBucket,
  type PushdownAuthzSnapshot,
} from './types.ts'

function readDeletedRevision(host: AccessPolicyHost): number {
  const tags = host.tags as { deletedRevision?: () => number }
  return typeof tags.deletedRevision === 'function' ? tags.deletedRevision() : -1
}

function filterByDeletedSet(baseIds: string[], deleted: Set<string>, trash: boolean): string[] {
  if (deleted.size === 0) return trash ? [] : baseIds
  return trash ? baseIds.filter((id) => deleted.has(id)) : baseIds.filter((id) => !deleted.has(id))
}

/**
 * 100% 静态元数据预计算当前用户可见的 ID 集合（支持锁定成员视图动态组与 `$scope` / 回收站过滤，不读任何业务行内容），
 * 使云端 RBAC 与 `$scope` 场景全量走 spec.listPage / spec.groupPage SQL 下推快路径。
 * 复用 `ownershipCache` / `ownerCache` 并缓存单次扫描产出的权限与域快照，消除 4x 重复全表扫。
 */
export function resolvePushdownAllowedIds(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  collection: string,
  scope: OwnershipBucket | '' = '',
  trash = false,
): string[] | null {
  if (isNonPushdownCollection(collection)) return null
  const authorization = asSyncAuthz(host.authorization())
  const actor = authorization?.currentActor?.()
  if (!authorization?.authorize || !actor) return null

  const sharesVer = typeof host.shares?.mutationVersion === 'function' ? host.shares.mutationVersion() : -1
  const device = host.deviceWorkspace()
  const bypassCache = shouldBypassActorReadCache(actor)
  const snapKey = `${actor.workspaceId}\t${collection}\t${actorCacheKey(actor)}`
  let snapshot: PushdownAuthzSnapshot | undefined = bypassCache ? undefined : cache.pushdownAuthzCache.get(snapKey)
  if (snapshot && device && snapshot.sharesVersion !== sharesVer) {
    snapshot = undefined
  }

  if (!snapshot) {
    const ownershipMap = cache.getOwnershipMap(actor.workspaceId, collection)
    const ownerMap = ownershipMap ? null : cache.getOwnerMap(actor.workspaceId, collection)
    const candidateMap = ownershipMap ?? ownerMap
    if (!candidateMap) return null

    authorization.preloadCollection?.(actor.workspaceId, collection, actor.accountId)
    try {
      const isExternal = cache.isCurrentActorExternal()
      const publicShareIds = device ? cache.recordShareIds(collection) : null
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
            cachedOwners = cache.getOwnerMap(actor.workspaceId, collection)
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
        cache.pushdownAuthzCache.set(snapKey, snapshot)
      }
    } finally {
      authorization.releaseCollection(actor.workspaceId, collection, actor.accountId)
    }
  }

  const baseIds = scope ? snapshot[scope] : snapshot.all
  if (baseIds.length === 0) return baseIds

  const deletedRev = readDeletedRevision(host)
  const filterKey = `${scope}\0${trash ? 1 : 0}`
  if (deletedRev >= 0) {
    const cached = snapshot.filteredCache.get(filterKey)
    if (cached && cached.deletedRev === deletedRev) return cached.ids
  }

  const deleted = typeof host.tags.deletedIds === 'function' ? host.tags.deletedIds(collection) : null
  let result: string[]
  if (deleted) {
    result = filterByDeletedSet(baseIds, deleted, trash)
  } else {
    result = baseIds.filter((id) => {
      const isDel = host.tags.isDeleted(collection, id)
      return trash ? isDel : !isDel
    })
  }

  if (deletedRev >= 0) {
    snapshot.filteredCache.set(filterKey, { deletedRev, ids: result })
  }
  return result
}

export async function resolvePushdownAllowedIdsAsync(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  collection: string,
  scope: OwnershipBucket | '' = '',
  trash = false,
): Promise<string[] | null> {
  if (isNonPushdownCollection(collection)) return null
  const authorization = host.authorization()
  const actor = await cache.currentActorAsync(authorization)
  if (!authorization || !actor) return null

  const sharesVer = typeof host.shares?.mutationVersion === 'function' ? host.shares.mutationVersion() : -1
  const device = host.deviceWorkspace()
  const bypassCache = shouldBypassActorReadCache(actor)
  const snapKey = `${actor.workspaceId}\t${collection}\t${actorCacheKey(actor)}`
  let snapshot: PushdownAuthzSnapshot | undefined = bypassCache ? undefined : cache.pushdownAuthzCache.get(snapKey)
  if (snapshot && device && snapshot.sharesVersion !== sharesVer) {
    snapshot = undefined
  }

  if (!snapshot) {
    const ownershipMap = await cache.getOwnershipMapAsync(actor.workspaceId, collection)
    const ownerMap = ownershipMap ? null : await cache.getOwnerMapAsync(actor.workspaceId, collection)
    const candidateMap = ownershipMap ?? ownerMap
    if (!candidateMap) return null

    await authorization.preloadCollectionAsync(actor.workspaceId, collection, actor.accountId)
    try {
      const isExternal = await cache.isCurrentActorExternalAsync()
      const publicShareIds = device ? await cache.recordShareIdsAsync(collection, actor.workspaceId) : null
      let cachedOwners: Map<string, string> | null = ownerMap
      const all: string[] = []
      const personal: string[] = []
      const workspace: string[] = []
      const shared: string[] = []

      for (const id of candidateMap.keys()) {
        const resource = {
          type: 'record' as const,
          workspaceId: actor.workspaceId,
          collection,
          recordId: id,
        }
        const decision = await authorization.authorizeAsync(actor, 'resource:read', resource)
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
            cachedOwners = await cache.getOwnerMapAsync(actor.workspaceId, collection)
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
        cache.pushdownAuthzCache.set(snapKey, snapshot)
      }
    } finally {
      authorization.releaseCollection(actor.workspaceId, collection, actor.accountId)
    }
  }

  const baseIds = scope ? snapshot[scope] : snapshot.all
  if (baseIds.length === 0) return baseIds

  const deletedRev = readDeletedRevision(host)
  const filterKey = `${scope}\0${trash ? 1 : 0}`
  if (deletedRev >= 0) {
    const cached = snapshot.filteredCache.get(filterKey)
    if (cached && cached.deletedRev === deletedRev) return cached.ids
  }

  const deleted =
    typeof host.tags.deletedIdsAsync === 'function'
      ? await host.tags.deletedIdsAsync(collection)
      : typeof host.tags.deletedIds === 'function'
        ? host.tags.deletedIds(collection)
        : null
  let result: string[]
  if (deleted) {
    result = filterByDeletedSet(baseIds, deleted, trash)
  } else {
    result = []
    for (const id of baseIds) {
      const isDel =
        typeof host.tags.isDeletedAsync === 'function'
          ? await host.tags.isDeletedAsync(collection, id)
          : host.tags.isDeleted(collection, id)
      if (trash ? isDel : !isDel) result.push(id)
    }
  }

  if (deletedRev >= 0) {
    snapshot.filteredCache.set(filterKey, { deletedRev, ids: result })
  }
  return result
}
