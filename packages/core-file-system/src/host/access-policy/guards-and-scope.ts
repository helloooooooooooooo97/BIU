import { currentAccountId } from '@biu/host-runtime/data-paths'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import type { PermissionAction } from '@biu/host-runtime/ports'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import {
  AUTOMATIONS_COLLECTION_PATH,
  CHANNELS_COLLECTION_PATH,
  COMMENTS_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
} from '../../paths.ts'
import { canActOnAutomationRecord } from '../automations/auth.ts'
import { accessLabel } from '../../shared/authz-labels.ts'
import type { AccessPolicyCacheStore } from './cache-store.ts'
import {
  isBuiltinPluginRecord,
  isBuiltinReadOnlyRecord,
  isBuiltinReadOnlyRow,
  isBuiltinSkillOrTemplateRecord,
  isRecordInWorkspace,
  resolveScopeTarget,
} from './scope-helpers.ts'
import {
  asSyncAuthz,
  type AccessPolicyHost,
  type CacheableActor,
  type OwnershipBucket,
  type ScopedRecordRow,
  type WorkspaceAttachPolicy,
} from './types.ts'
import {
  canActOnComment,
  canActOnCommentAsync,
  indexTagVisible,
  indexTagVisibleAsync,
  resolveAutomationActorFromHostAsync,
} from './visibility.ts'

function builtinReadOnlyForbiddenError(specPath: string, id: string): Error & { status: number; code: string } {
  const err = new Error(
    `permission denied: built-in read-only record ${specPath}/${id} cannot be modified or deleted`,
  ) as Error & { status: number; code: string }
  err.status = 403
  err.code = 'BUILTIN_READONLY'
  return err
}

/**
 * 判定一条已通过可见性鉴权的记录归属哪些逻辑域（Notion 对齐三态）：
 * - `workspace`：全空间内部成员可见（`access_mode = 'members'`，且当前用户为空间内部成员）；
 * - `shared`：非全空间记录中存在协作者（含他人分享给我、我分享给他人、外部访客看到的记录、官方内置只读资源）；
 * - `personal`：仅创建者本人可见的私密记录。
 */
export function scopeBucketFor(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  collection: string,
  row: ScopedRecordRow,
  isExternal = cache.isCurrentActorExternal(),
  resolvedActor?: CacheableActor | null,
): { personal: boolean; workspace: boolean; shared: boolean } {
  if (isBuiltinReadOnlyRow(collection, row)) {
    return { personal: false, workspace: false, shared: true }
  }
  const authorization = asSyncAuthz(host.authorization())
  const actor = resolvedActor !== undefined ? resolvedActor : authorization?.currentActor?.()
  if (!authorization || !actor) {
    return { personal: true, workspace: true, shared: true }
  }
  const id = String(row.id ?? '')
  if (collection === AUTOMATIONS_COLLECTION_PATH) {
    return row.scope === 'workspace'
      ? { personal: false, workspace: true, shared: false }
      : { personal: true, workspace: false, shared: false }
  }
  if (cache.isDeviceWorkspace()) {
    // 本机空间没有云端多成员「空间/私人」边界，所有记录都归属当前本机空间；
    // 保留 personal / shared 区分，同时让历史或跨端带来的 $scope: 'workspace' 视图正常命中本机全部数据。
    return cache.hasPublicShare(collection, id)
      ? { personal: false, workspace: true, shared: true }
      : { personal: true, workspace: true, shared: false }
  }
  const target = resolveScopeTarget(collection, id, row)
  const wsId = actor.workspaceId || cache.resolveWorkspaceId()
  const ownershipMap = wsId ? cache.ownershipCache.get(`${wsId}\t${target.collection}`) : undefined
  const stored = ownershipMap
    ? (ownershipMap.get(target.id) ?? 'personal')
    : cache.ownershipOf(target.collection, target.id)
  if (stored === 'workspace') {
    if (isExternal) return { personal: false, workspace: false, shared: true }
    return { personal: false, workspace: true, shared: false }
  }
  if (stored === 'shared') {
    return { personal: false, workspace: false, shared: true }
  }
  const ownerMap = wsId ? cache.ownerCache.get(`${wsId}\t${target.collection}`) : undefined
  const ownerId = ownerMap ? (ownerMap.get(target.id) ?? '') : cache.recordOwner(target.collection, target.id)
  if (ownerId && ownerId !== actor.accountId) {
    return { personal: false, workspace: false, shared: true }
  }
  return { personal: true, workspace: false, shared: false }
}

export function recordsInScope<T extends ScopedRecordRow>(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  collection: string,
  rows: T[],
  scope: OwnershipBucket | '',
) {
  if (!scope) return rows
  const authorization = asSyncAuthz(host.authorization())
  const actor = authorization?.currentActor?.()
  if (!authorization || !actor) return rows
  return cache.withReadScope(() => {
    const isExternal = cache.isCurrentActorExternal()
    return rows.filter((row) => scopeBucketFor(host, cache, collection, row, isExternal, actor)[scope])
  })
}

export function attachWorkspaceRecord(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  collection: string,
  recordId: string,
  policy?: WorkspaceAttachPolicy,
) {
  const store = host.collabStore()
  const workspaceId = cache.resolveWorkspaceId()
  if (!store?.attach || !workspaceId) return
  store.attach(workspaceId, collection, recordId, Date.now(), policy)
  cache.invalidateCollectionCaches(workspaceId, collection)
}

export async function attachWorkspaceRecordAsync(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  collection: string,
  recordId: string,
  policy?: WorkspaceAttachPolicy,
): Promise<void> {
  const store = host.collabStore()
  const workspaceId = await cache.resolveWorkspaceIdAsync()
  if (!store || !workspaceId) return
  if (store.attachAsync) {
    await store.attachAsync(workspaceId, collection, recordId, Date.now(), policy)
  } else if (store.attach) {
    store.attach(workspaceId, collection, recordId, Date.now(), policy)
  }
  cache.invalidateCollectionCaches(workspaceId, collection)
}

export async function markPublicViewAsync(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  collection: string,
  recordId: string,
): Promise<void> {
  try {
    const workspaceId = await cache.resolveWorkspaceIdAsync()
    await host.shares.upsertAsync({
      kind: 'record',
      collection,
      recordId,
      password: null,
      allowCopy: false,
      ...(workspaceId ? { workspaceId } : {}),
    })
    cache.clearShareCaches()
  } catch {
    /* 分享库还没打开时，列表仍按协作者计算 */
  }
}

export function markPublicView(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  collection: string,
  recordId: string,
) {
  cache.clearShareCaches()
  void markPublicViewAsync(host, cache, collection, recordId).catch(() => undefined)
}

export function rememberScope(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  collection: string,
  recordId: string,
  scope: OwnershipBucket,
) {
  if (scope === 'shared') {
    const device = host.deviceWorkspace()
    attachWorkspaceRecord(host, cache, collection, recordId, {
      accessMode: device ? 'private' : 'members',
      ...(!device ? { memberDefaultRole: 'viewer' as const } : {}),
    })
    markPublicView(host, cache, collection, recordId)
    return
  }
  attachWorkspaceRecord(host, cache, collection, recordId, {
    accessMode: scope === 'workspace' ? 'members' : 'private',
    ...(scope === 'workspace' ? { memberDefaultRole: 'editor' as const } : {}),
  })
}

export async function rememberScopeAsync(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  collection: string,
  recordId: string,
  scope: OwnershipBucket,
): Promise<void> {
  if (scope === 'shared') {
    const device = host.deviceWorkspace()
    await attachWorkspaceRecordAsync(host, cache, collection, recordId, {
      accessMode: device ? 'private' : 'members',
      ...(!device ? { memberDefaultRole: 'viewer' as const } : {}),
    })
    await markPublicViewAsync(host, cache, collection, recordId)
    return
  }
  await attachWorkspaceRecordAsync(host, cache, collection, recordId, {
    accessMode: scope === 'workspace' ? 'members' : 'private',
    ...(scope === 'workspace' ? { memberDefaultRole: 'editor' as const } : {}),
  })
}

export function assertLiveRecord(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  spec: CollectionSpec,
  id: string,
  action: PermissionAction = 'resource:read',
  record?: { id?: unknown },
) {
  const collabStore = host.collabStore()
  const authorization = asSyncAuthz(host.authorization())
  const actor = authorization?.currentActor?.()
  if (spec.path === PLUGINS_COLLECTION_PATH) {
    if (collabStore?.isPluginTakenDown?.(id)) {
      if (host.deviceWorkspace() || collabStore?.isSuperAdmin?.(currentAccountId())) return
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
    if (host.deviceWorkspace() || collabStore?.isSuperAdmin?.(currentAccountId())) return
    throw new Error('permission denied: INSUFFICIENT_PERMISSION')
  }
  if (isBuiltinSkillOrTemplateRecord(spec, id, record)) {
    if (action === 'resource:read' || action === 'resource:list') return
    throw builtinReadOnlyForbiddenError(spec.path, id)
  }
  if (host.tags.isDeleted(spec.path, id)) throw new Error(`unknown record: ${spec.path}/${id}`)
  if (authorization?.authorize && actor) {
    const target = resolveScopeTarget(spec.path, id, record)
    const resource = {
      type: 'record' as const,
      workspaceId: actor.workspaceId,
      collection: target.collection,
      recordId: target.id,
      ...(record ? { record: record as Record<string, unknown> } : {}),
    }
    if (spec.path === COMMENTS_COLLECTION_PATH) {
      if (!canActOnComment(host, authorization, actor, id, action, resource)) {
        throw new Error(`unknown record: ${spec.path}/${id}`)
      }
      return
    }
    if (spec.path === AUTOMATIONS_COLLECTION_PATH) {
      const isAdmin = Boolean(collabStore?.isSuperAdmin?.(actor.accountId))
      if (!canActOnAutomationRecord(action, record as Record<string, unknown> | undefined, {
        accountId: actor.accountId,
        isAdmin,
        isGuest: cache.isCurrentActorExternal(),
      })) {
        throw new Error(`unknown record: ${spec.path}/${id}`)
      }
      return
    }
    const decision = authorization.authorize(actor, action, resource)
    if (!decision.allowed) {
      if (
        spec.path === TAGS_COLLECTION_PATH &&
        (action === 'resource:read' || action === 'resource:list') &&
        indexTagVisible(host, id, actor.accountId)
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
  const membership = cache.workspaceMembership()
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

export async function assertLiveRecordAsync(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  spec: CollectionSpec,
  id: string,
  action: PermissionAction = 'resource:read',
  record?: { id?: unknown },
): Promise<void> {
  const collabStore = host.collabStore()
  const authorization = host.authorization()
  const actor = await cache.currentActorAsync(authorization)
  if (spec.path === PLUGINS_COLLECTION_PATH) {
    const takenDown = collabStore?.isPluginTakenDownAsync
      ? await collabStore.isPluginTakenDownAsync(id)
      : Boolean(collabStore?.isPluginTakenDown?.(id))
    if (takenDown) {
      const isAdmin = collabStore?.isSuperAdminAsync
        ? await collabStore.isSuperAdminAsync(currentAccountId())
        : Boolean(collabStore?.isSuperAdmin?.(currentAccountId()))
      if (host.deviceWorkspace() || isAdmin) return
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
    if (host.deviceWorkspace() || isAdmin) return
    throw new Error('permission denied: INSUFFICIENT_PERMISSION')
  }
  if (isBuiltinSkillOrTemplateRecord(spec, id, record)) {
    if (action === 'resource:read' || action === 'resource:list') return
    throw builtinReadOnlyForbiddenError(spec.path, id)
  }
  const isDel =
    typeof host.tags.isDeletedAsync === 'function'
      ? await host.tags.isDeletedAsync(spec.path, id)
      : host.tags.isDeleted(spec.path, id)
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
      if (!(await canActOnCommentAsync(host, authorization, actor, id, action, resource))) {
        throw new Error(`unknown record: ${spec.path}/${id}`)
      }
      return
    }
    if (spec.path === AUTOMATIONS_COLLECTION_PATH) {
      const autoActor = await resolveAutomationActorFromHostAsync(host, actor)
      if (!canActOnAutomationRecord(action, record as Record<string, unknown> | undefined, autoActor)) {
        throw new Error(`unknown record: ${spec.path}/${id}`)
      }
      return
    }
    const decision = await authorization.authorizeAsync(actor, action, resource)
    if (!decision.allowed) {
      if (
        spec.path === TAGS_COLLECTION_PATH &&
        (action === 'resource:read' || action === 'resource:list') &&
        (await indexTagVisibleAsync(host, cache, id, actor.accountId))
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
  if (!collabStore) {
    if (rbac) throw new Error(`unknown record: ${spec.path}/${id}`)
    return
  }
  if (spec.path === CHANNELS_COLLECTION_PATH) return
  const target = resolveScopeTarget(spec.path, id, record)
  if (!(await cache.isRecordInWorkspaceAsync(target.collection, target.id))) {
    throw new Error(`unknown record: ${spec.path}/${id}`)
  }
}

export function shareRoleLabel(host: AccessPolicyHost, spec: CollectionSpec, record: DbRecord) {
  if (isBuiltinReadOnlyRecord(spec, String(record.id ?? ''), record)) return '查看'
  const authorization = asSyncAuthz(host.authorization())
  const actor = authorization?.currentActor?.()
  if (!authorization?.authorize || !actor) return '管理'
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

export async function shareRoleLabelAsync(
  host: AccessPolicyHost,
  cache: AccessPolicyCacheStore,
  spec: CollectionSpec,
  record: DbRecord,
): Promise<string> {
  if (isBuiltinReadOnlyRecord(spec, String(record.id ?? ''), record)) return '查看'
  const authorization = host.authorization()
  const actor = await cache.currentActorAsync(authorization)
  if (!authorization || !actor) return '管理'
  const target = resolveScopeTarget(spec.path, String(record.id ?? ''), record)
  const resource = {
    type: 'record' as const,
    workspaceId: actor.workspaceId,
    collection: target.collection,
    recordId: target.id,
    record: record as Record<string, unknown>,
  }
  const decision = await authorization.authorizeAsync(actor, 'resource:read', resource)
  return accessLabel(decision.allowed ? decision.effectiveRole : null)
}
