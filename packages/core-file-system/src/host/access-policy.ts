import type { PermissionAction } from '@biu/host-runtime/ports'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { accessLabel, SHARE_SCOPE_LABEL } from '../shared/authz-labels.ts'
import { AccessPolicyCacheStore } from './access-policy/cache-store.ts'
import {
  assertLiveRecord as assertLiveRecordImpl,
  assertLiveRecordAsync as assertLiveRecordAsyncImpl,
  attachWorkspaceRecord as attachWorkspaceRecordImpl,
  attachWorkspaceRecordAsync as attachWorkspaceRecordAsyncImpl,
  markPublicView as markPublicViewImpl,
  markPublicViewAsync as markPublicViewAsyncImpl,
  recordsInScope as recordsInScopeImpl,
  rememberScope as rememberScopeImpl,
  rememberScopeAsync as rememberScopeAsyncImpl,
  scopeBucketFor as scopeBucketForImpl,
  shareRoleLabel as shareRoleLabelImpl,
  shareRoleLabelAsync as shareRoleLabelAsyncImpl,
} from './access-policy/guards-and-scope.ts'
import {
  resolvePushdownAllowedIds as resolvePushdownAllowedIdsImpl,
  resolvePushdownAllowedIdsAsync as resolvePushdownAllowedIdsAsyncImpl,
} from './access-policy/pushdown.ts'
import {
  actorCacheKey,
  isBuiltinPluginRecord,
  isBuiltinPluginRow,
  isBuiltinReadOnlyRecord,
  isBuiltinReadOnlyRow,
  isBuiltinSkillOrTemplateRecord,
  isBuiltinSkillOrTemplateRow,
  isKnownBuiltinReadOnlyId,
  isRecordInWorkspace,
  resolveScopeTarget,
  shouldBypassActorReadCache,
} from './access-policy/scope-helpers.ts'
import type {
  AccessPolicyHost,
  CacheableActor,
  OwnershipBucket,
  ScopedRecordRow,
  WorkspaceAttachPolicy,
  WorkspaceFiles,
  WorkspaceMembership,
} from './access-policy/types.ts'
import {
  indexTagVisible as indexTagVisibleImpl,
  indexTagVisibleAsync as indexTagVisibleAsyncImpl,
  visibleRecords as visibleRecordsImpl,
  visibleRecordsAsync as visibleRecordsAsyncImpl,
} from './access-policy/visibility.ts'

export {
  accessLabel,
  SHARE_SCOPE_LABEL,
  actorCacheKey,
  isBuiltinPluginRecord,
  isBuiltinPluginRow,
  isBuiltinReadOnlyRecord,
  isBuiltinReadOnlyRow,
  isBuiltinSkillOrTemplateRecord,
  isBuiltinSkillOrTemplateRow,
  isKnownBuiltinReadOnlyId,
  isRecordInWorkspace,
  resolveScopeTarget,
  shouldBypassActorReadCache,
}
export type { AccessPolicyHost, CacheableActor, WorkspaceFiles, WorkspaceMembership }

/**
 * 封装单逻辑表工作区数据归属（Notion 三态：私人 / 共享 / 空间 + 正交外部标记）、
 * 静态权限判定与 100% SQL 下推 ID 预计算。
 */
export class DatabaseAccessPolicy {
  private readonly cache: AccessPolicyCacheStore

  constructor(private readonly host: AccessPolicyHost) {
    this.cache = new AccessPolicyCacheStore(host)
  }

  getCacheStats() {
    return this.cache.getCacheStats()
  }

  withReadScope<T>(fn: () => T): T {
    return this.cache.withReadScope(fn)
  }

  clearCaches(workspaceId?: string, collection?: string) {
    this.cache.clearCaches(workspaceId, collection)
  }

  clearShareCaches() {
    this.cache.clearShareCaches()
  }

  workspaceMembership(): WorkspaceMembership | null {
    return this.cache.workspaceMembership()
  }

  ownershipOf(collection: string, id: string): OwnershipBucket {
    return this.cache.ownershipOf(collection, id)
  }

  hasExternalCollaborator(collection: string, id: string): boolean {
    return this.cache.hasExternalCollaborator(collection, id)
  }

  /** 正交外部访问标记：是否开启了公开链接或包含外部协作者/访客（不覆盖内部三态）。 */
  hasExternalAccess(collection: string, id: string): boolean {
    return this.cache.hasExternalAccess(collection, id)
  }

  recordOwner(collection: string, id: string): string {
    return this.cache.recordOwner(collection, id)
  }

  resolvePushdownAllowedIds(
    collection: string,
    scope: OwnershipBucket | '' = '',
    trash = false,
  ): string[] | null {
    return resolvePushdownAllowedIdsImpl(this.host, this.cache, collection, scope, trash)
  }

  indexTagVisible(id: string, accountId: string) {
    return indexTagVisibleImpl(this.host, id, accountId)
  }

  visibleRecords<T extends ScopedRecordRow>(
    collection: string,
    rows: T[],
    action: PermissionAction = 'resource:read',
  ) {
    return visibleRecordsImpl(this.host, this.cache, collection, rows, action)
  }

  isCurrentActorExternal(): boolean {
    return this.cache.isCurrentActorExternal()
  }

  scopeBucketFor(
    collection: string,
    row: ScopedRecordRow,
    isExternal = this.isCurrentActorExternal(),
    resolvedActor?: CacheableActor | null,
  ): { personal: boolean; workspace: boolean; shared: boolean } {
    return scopeBucketForImpl(this.host, this.cache, collection, row, isExternal, resolvedActor)
  }

  recordsInScope<T extends ScopedRecordRow>(
    collection: string,
    rows: T[],
    scope: OwnershipBucket | '',
  ) {
    return recordsInScopeImpl(this.host, this.cache, collection, rows, scope)
  }

  attachWorkspaceRecord(collection: string, recordId: string, policy?: WorkspaceAttachPolicy) {
    attachWorkspaceRecordImpl(this.host, this.cache, collection, recordId, policy)
  }

  markPublicView(collection: string, recordId: string) {
    markPublicViewImpl(this.host, this.cache, collection, recordId)
  }

  rememberScope(collection: string, recordId: string, scope: OwnershipBucket) {
    rememberScopeImpl(this.host, this.cache, collection, recordId, scope)
  }

  assertLiveRecord(
    spec: CollectionSpec,
    id: string,
    action: PermissionAction = 'resource:read',
    record?: { id?: unknown },
  ) {
    assertLiveRecordImpl(this.host, this.cache, spec, id, action, record)
  }

  recordShareIds(collection: string) {
    return this.cache.recordShareIds(collection)
  }

  hasPublicShare(collection: string, id: string) {
    return this.cache.hasPublicShare(collection, id)
  }

  /** Notion 对齐三态内部展示文案：私人 / 共享 / 空间（公开外链与外部协作者由 hasExternalAccess 正交呈现）。 */
  shareScopeLabel(
    collection: string,
    id: string,
    _record: DbRecord,
    stored: OwnershipBucket,
    hasPublicShareOverride?: boolean,
  ) {
    if (this.cache.isDeviceWorkspace()) {
      const isPublic =
        hasPublicShareOverride !== undefined ? hasPublicShareOverride : this.hasPublicShare(collection, id)
      return isPublic ? '共享' : '私人'
    }
    return SHARE_SCOPE_LABEL[stored]
  }

  shareRoleLabel(spec: CollectionSpec, record: DbRecord) {
    return shareRoleLabelImpl(this.host, spec, record)
  }

  // ---- Native Async SqlDriverPort-backed APIs ----

  recordShareIdsAsync(collection: string, workspaceIdOverride?: string): Promise<Set<string>> {
    return this.cache.recordShareIdsAsync(collection, workspaceIdOverride)
  }

  warmCollectionOverlayAsync(collection: string, workspaceIdOverride?: string): Promise<void> {
    return this.cache.warmCollectionOverlayAsync(collection, workspaceIdOverride)
  }

  ownershipOfAsync(collection: string, id: string): Promise<OwnershipBucket> {
    return this.cache.ownershipOfAsync(collection, id)
  }

  recordOwnerAsync(collection: string, id: string): Promise<string> {
    return this.cache.recordOwnerAsync(collection, id)
  }

  hasExternalCollaboratorAsync(collection: string, id: string): Promise<boolean> {
    return this.cache.hasExternalCollaboratorAsync(collection, id)
  }

  hasExternalAccessAsync(collection: string, id: string): Promise<boolean> {
    return this.cache.hasExternalAccessAsync(collection, id)
  }

  isRecordTakenByOtherWorkspaceAsync(collection: string, id: string): Promise<boolean> {
    return this.cache.isRecordTakenByOtherWorkspaceAsync(collection, id)
  }

  isRecordInWorkspaceAsync(collection: string, id: string): Promise<boolean> {
    return this.cache.isRecordInWorkspaceAsync(collection, id)
  }

  isCurrentActorExternalAsync(): Promise<boolean> {
    return this.cache.isCurrentActorExternalAsync()
  }

  resolvePushdownAllowedIdsAsync(
    collection: string,
    scope: OwnershipBucket | '' = '',
    trash = false,
  ): Promise<string[] | null> {
    return resolvePushdownAllowedIdsAsyncImpl(this.host, this.cache, collection, scope, trash)
  }

  indexTagVisibleAsync(id: string, accountId: string): Promise<boolean> {
    return indexTagVisibleAsyncImpl(this.host, this.cache, id, accountId)
  }

  visibleRecordsAsync<T extends ScopedRecordRow>(
    collection: string,
    rows: T[],
    action: PermissionAction = 'resource:read',
  ): Promise<T[]> {
    return visibleRecordsAsyncImpl(this.host, this.cache, collection, rows, action)
  }

  attachWorkspaceRecordAsync(
    collection: string,
    recordId: string,
    policy?: WorkspaceAttachPolicy,
  ): Promise<void> {
    return attachWorkspaceRecordAsyncImpl(this.host, this.cache, collection, recordId, policy)
  }

  markPublicViewAsync(collection: string, recordId: string): Promise<void> {
    return markPublicViewAsyncImpl(this.host, this.cache, collection, recordId)
  }

  rememberScopeAsync(collection: string, recordId: string, scope: OwnershipBucket): Promise<void> {
    return rememberScopeAsyncImpl(this.host, this.cache, collection, recordId, scope)
  }

  assertLiveRecordAsync(
    spec: CollectionSpec,
    id: string,
    action: PermissionAction = 'resource:read',
    record?: { id?: unknown },
  ): Promise<void> {
    return assertLiveRecordAsyncImpl(this.host, this.cache, spec, id, action, record)
  }

  shareRoleLabelAsync(spec: CollectionSpec, record: DbRecord): Promise<string> {
    return shareRoleLabelAsyncImpl(this.host, this.cache, spec, record)
  }
}
