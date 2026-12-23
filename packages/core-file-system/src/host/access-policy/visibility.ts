import { isUiElementCommentAnchor } from '@biu/type-file-system'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import type { AuthorizationPort, PermissionAction } from '@biu/host-runtime/ports'
import {
  AUTOMATIONS_COLLECTION_PATH,
  CHANNELS_COLLECTION_PATH,
  COMMENTS_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
} from '../../paths.ts'
import { canActOnAutomationRecord } from '../automations/auth.ts'
import type { AccessPolicyCacheStore } from './cache-store.ts'
import { isBuiltinReadOnlyRow, isRecordInWorkspace, resolveScopeTarget } from './scope-helpers.ts'
import {
  asSyncAuthz,
  type AccessPolicyHost,
  type CacheableActor,
  type ScopedRecordRow,
  type SyncAuthorizationMock,
} from './types.ts'

type CommentTargetResource = {
  type: 'record'
  workspaceId: string
  collection: string
  recordId: string
  record?: Record<string, unknown>
}

/** 标签目录只留下当前用户能读到的源记录上贴过的标签；还没贴到公开数据上的，只留给创建人。 */
export function indexTagVisible(host: AccessPolicyHost, id: string, accountId: string) {
  const createdBy = host.tags.recordMeta(TAGS_COLLECTION_PATH, id)?.createdBy?.accountId
  if (createdBy) return createdBy === accountId
  if (getRuntimePolicy().authzMode === 'rbac') return false
  return Boolean(host.tags.get(id))
}

export async function resolveAutomationActorFromHostAsync(
  host: AccessPolicyHost,
  actor: CacheableActor,
): Promise<{ accountId: string; isAdmin: boolean; isGuest: boolean }> {
  if (host.deviceWorkspace()) {
    return { accountId: actor.accountId || 'local', isAdmin: true, isGuest: false }
  }
  const collabStore = host.collabStore()
  if (!collabStore || !actor.workspaceId) {
    return { accountId: actor.accountId, isAdmin: true, isGuest: false }
  }
  if (!actor.accountId) {
    return { accountId: '', isAdmin: false, isGuest: true }
  }
  const [ownerId, role, member] = await Promise.all([
    collabStore.workspaceOwnerIdAsync?.(actor.workspaceId) ?? Promise.resolve(null),
    collabStore.memberRoleAsync?.(actor.accountId, actor.workspaceId) ?? Promise.resolve(null),
    collabStore.memberByIdAsync?.(actor.workspaceId, actor.accountId) ?? Promise.resolve(null),
  ])
  const isGuest = !member || member.member_kind !== 'member'
  const isAdmin = !isGuest && (ownerId === actor.accountId || role === 'owner' || role === 'admin')
  return { accountId: actor.accountId, isAdmin, isGuest }
}

/** 批注为文档衍生数据：禁止独立分享；读/改/删跟随源文档，且批注作者本人在仍有批注权时可修改/删除自己的批注。 */
export function canActOnComment(
  host: AccessPolicyHost,
  authorization: AuthorizationPort & SyncAuthorizationMock,
  actor: CacheableActor,
  commentId: string,
  action: PermissionAction,
  targetResource: CommentTargetResource,
): boolean {
  if (action === 'resource:share' || action === 'resource:manage-permissions') {
    return false
  }
  if (targetResource.collection === COMMENTS_COLLECTION_PATH) {
    if (isUiElementCommentAnchor(targetResource.record?.anchor)) {
      if (action === 'resource:read' || action === 'resource:list' || action === 'resource:comment' || action === 'resource:update') {
        return Boolean(actor.accountId)
      }
      if (action === 'resource:delete') {
        const authorId = host.tags.recordMeta(COMMENTS_COLLECTION_PATH, commentId)?.createdBy?.accountId
        if (!authorId || authorId === actor.accountId) return true
        return Boolean(host.collabStore()?.isSuperAdmin?.(actor.accountId))
      }
    }
    return false
  }
  if (!authorization.authorize) return false
  if (authorization.authorize(actor, action, targetResource).allowed) {
    return true
  }
  if (action === 'resource:update' || action === 'resource:delete') {
    const authorId = host.tags.recordMeta(COMMENTS_COLLECTION_PATH, commentId)?.createdBy?.accountId
    if (authorId && authorId === actor.accountId) {
      return authorization.authorize(actor, 'resource:comment', targetResource).allowed
    }
  }
  return false
}

export function visibleRecords<T extends ScopedRecordRow>(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  collection: string,
  rows: T[],
  action: PermissionAction = 'resource:read',
) {
  if (collection === '/views' && (action === 'resource:read' || action === 'resource:list')) {
    return rows
  }
  if (collection === AUTOMATIONS_COLLECTION_PATH && (action === 'resource:share' || action === 'resource:manage-permissions')) {
    return []
  }
  const authorization = asSyncAuthz(host.authorization())
  const actor = authorization?.currentActor?.()
  if (authorization?.authorize && actor) {
    const collabStore = host.collabStore()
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
      if (isBuiltinReadOnlyRow(collection, row)) {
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
        return canActOnComment(host, authorization, actor, rowId, action, resource)
      }
      if (collection === AUTOMATIONS_COLLECTION_PATH) {
        return canActOnAutomationRecord(action, row as Record<string, unknown>, {
          accountId: actor.accountId,
          isAdmin: isSuperAdmin,
          isGuest: cache.isCurrentActorExternal(),
        })
      }
      if (collection === TAGS_COLLECTION_PATH && !String(row.sourceId ?? '') && !String(row.tablePath ?? '')) {
        if (authorization.authorize!(actor, action, resource).allowed) return true
        return (action === 'resource:read' || action === 'resource:list') && indexTagVisible(host, rowId, actor.accountId)
      }
      return authorization.authorize!(actor, action, resource).allowed
    })
  }
  const rbac = getRuntimePolicy().authzMode === 'rbac'
  if (rbac && authorization && !actor) {
    return rows.filter(
      (row) =>
        isBuiltinReadOnlyRow(collection, row) &&
        (action === 'resource:read' || action === 'resource:list'),
    )
  }
  const membership = cache.workspaceMembership()
  if (!membership) {
    if (rbac) {
      return rows.filter(
        (row) =>
          isBuiltinReadOnlyRow(collection, row) &&
          (action === 'resource:read' || action === 'resource:list'),
      )
    }
    return rows
  }
  return rows.filter((row) => {
    if (collection === CHANNELS_COLLECTION_PATH) return true
    if (isBuiltinReadOnlyRow(collection, row)) {
      return action === 'resource:read' || action === 'resource:list'
    }
    const target = resolveScopeTarget(collection, String(row.id ?? ''), row)
    return isRecordInWorkspace(membership, target.collection, target.id)
  })
}

export async function canActOnCommentAsync(
  host: AccessPolicyHost,
  authorization: AuthorizationPort,
  actor: CacheableActor,
  commentId: string,
  action: PermissionAction,
  targetResource: CommentTargetResource,
): Promise<boolean> {
  if (action === 'resource:share' || action === 'resource:manage-permissions') {
    return false
  }
  if (targetResource.collection === COMMENTS_COLLECTION_PATH) {
    if (isUiElementCommentAnchor(targetResource.record?.anchor)) {
      if (action === 'resource:read' || action === 'resource:list' || action === 'resource:comment' || action === 'resource:update') {
        return Boolean(actor.accountId)
      }
      if (action === 'resource:delete') {
        const meta =
          typeof host.tags.recordMetaAsync === 'function'
            ? await host.tags.recordMetaAsync(COMMENTS_COLLECTION_PATH, commentId)
            : host.tags.recordMeta(COMMENTS_COLLECTION_PATH, commentId)
        const authorId = meta?.createdBy?.accountId
        if (!authorId || authorId === actor.accountId) return true
        const collabStore = host.collabStore()
        return collabStore?.isSuperAdminAsync
          ? await collabStore.isSuperAdminAsync(actor.accountId)
          : Boolean(collabStore?.isSuperAdmin?.(actor.accountId))
      }
    }
    return false
  }
  const primary = await authorization.authorizeAsync(actor, action, targetResource)
  if (primary.allowed) return true
  if (action === 'resource:update' || action === 'resource:delete') {
    const meta =
      typeof host.tags.recordMetaAsync === 'function'
        ? await host.tags.recordMetaAsync(COMMENTS_COLLECTION_PATH, commentId)
        : host.tags.recordMeta(COMMENTS_COLLECTION_PATH, commentId)
    const authorId = meta?.createdBy?.accountId
    if (authorId && authorId === actor.accountId) {
      const commentDec = await authorization.authorizeAsync(actor, 'resource:comment', targetResource)
      return commentDec.allowed
    }
  }
  return false
}

export async function indexTagVisibleAsync(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  id: string,
  accountId: string,
): Promise<boolean> {
  const found = await host.tags.collectAsync(id)
  if (found.items.length > 0) {
    const byCol = new Map<string, string[]>()
    for (const item of found.items) {
      if (item.collection === TAGS_COLLECTION_PATH) continue
      const list = byCol.get(item.collection) ?? []
      list.push(item.id)
      byCol.set(item.collection, list)
    }
    const auth = host.authorization()
    const actor = await cache.currentActorAsync(auth)
    for (const [col, ids] of byCol) {
      const deleted =
        typeof host.tags.deletedIdsAsync === 'function'
          ? await host.tags.deletedIdsAsync(col)
          : typeof host.tags.deletedIds === 'function'
            ? host.tags.deletedIds(col)
            : null
      const liveIds = deleted
        ? deleted.size
          ? ids.filter((recId) => !deleted.has(recId))
          : ids
        : ids.filter((recId) => !host.tags.isDeleted(col, recId))
      if (!liveIds.length) continue
      if (auth && actor) {
        await auth.preloadCollectionAsync(actor.workspaceId, col, actor.accountId)
      }
      try {
        const visible = await visibleRecordsAsync(
          host,
          cache,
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
    typeof host.tags.recordMetaAsync === 'function'
      ? await host.tags.recordMetaAsync(TAGS_COLLECTION_PATH, id)
      : host.tags.recordMeta(TAGS_COLLECTION_PATH, id)
  const createdBy = meta?.createdBy?.accountId
  if (createdBy) return createdBy === accountId
  if (getRuntimePolicy().authzMode === 'rbac') return false
  const tag = typeof host.tags.getAsync === 'function' ? await host.tags.getAsync(id) : host.tags.get(id)
  return Boolean(tag)
}

export async function visibleRecordsAsync<T extends ScopedRecordRow>(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  collection: string,
  rows: T[],
  action: PermissionAction = 'resource:read',
): Promise<T[]> {
  if (collection === '/views' && (action === 'resource:read' || action === 'resource:list')) {
    return rows
  }
  if (collection === AUTOMATIONS_COLLECTION_PATH && (action === 'resource:share' || action === 'resource:manage-permissions')) {
    return []
  }
  const authorization = host.authorization()
  const actor = await cache.currentActorAsync(authorization)
  if (authorization && actor) {
    if (collection === AUTOMATIONS_COLLECTION_PATH) {
      const autoActor = await resolveAutomationActorFromHostAsync(host, actor)
      return rows.filter((row) =>
        canActOnAutomationRecord(action, row as Record<string, unknown>, autoActor),
      )
    }
    const collabStore = host.collabStore()
    const isSuperAdmin = collabStore?.isSuperAdminAsync
      ? await collabStore.isSuperAdminAsync(actor.accountId)
      : Boolean(collabStore?.isSuperAdmin?.(actor.accountId))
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
      if (isBuiltinReadOnlyRow(collection, row)) {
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
        if (await canActOnCommentAsync(host, authorization, actor, rowId, action, resource)) out.push(row)
        continue
      }
      if (collection === TAGS_COLLECTION_PATH && !String(row.sourceId ?? '') && !String(row.tablePath ?? '')) {
        const dec = await authorization.authorizeAsync(actor, action, resource)
        if (dec.allowed) {
          out.push(row)
          continue
        }
        if (
          (action === 'resource:read' || action === 'resource:list') &&
          (await indexTagVisibleAsync(host, cache, rowId, actor.accountId))
        ) {
          out.push(row)
        }
        continue
      }
      const dec = await authorization.authorizeAsync(actor, action, resource)
      if (dec.allowed) out.push(row)
    }
    return out
  }
  const rbac = getRuntimePolicy().authzMode === 'rbac'
  if (rbac && authorization && !actor) {
    return rows.filter(
      (row) =>
        isBuiltinReadOnlyRow(collection, row) &&
        (action === 'resource:read' || action === 'resource:list'),
    )
  }
  const store = host.collabStore()
  if (!store) {
    if (rbac) {
      return rows.filter(
        (row) =>
          isBuiltinReadOnlyRow(collection, row) &&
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
    if (isBuiltinReadOnlyRow(collection, row)) {
      if (action === 'resource:read' || action === 'resource:list') out.push(row)
      continue
    }
    const target = resolveScopeTarget(collection, String(row.id ?? ''), row)
    if (await cache.isRecordInWorkspaceAsync(target.collection, target.id)) out.push(row)
  }
  return out
}
