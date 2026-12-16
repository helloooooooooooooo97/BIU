import type { ResourcePolicyInput, ResourceRole } from './authorization.ts'
import type { StoreCore } from './store-core.ts'
import type {
  BatchPermissionApplyInput,
  BatchPermissionApplyResult,
  BatchPermissionPreviewResult,
} from './store-types.ts'
import * as policyLifecycle from './store-record-access/policy-lifecycle.ts'
import * as accessInspection from './store-record-access/access-inspection.ts'
import * as grantMutations from './store-record-access/grant-mutations.ts'
import * as channelAndViewGrants from './store-record-access/channel-and-view-grants.ts'
import * as batchPermissions from './store-record-access/batch-permissions.ts'
import type { GrantableChannelSummary, RecordAccessDeps } from './store-record-access/types.ts'

export type { RecordAccessDeps } from './store-record-access/types.ts'

export class RecordAccessStore {
  constructor(
    private readonly core: StoreCore,
    private readonly deps: RecordAccessDeps,
  ) {}

  recordIdsAsync(workspaceId: string, collection: string): Promise<Set<string>> {
    return policyLifecycle.recordIdsAsync(this.core, workspaceId, collection)
  }

  isRecordTakenByOtherWorkspaceAsync(workspaceId: string, collection: string, recordId: string): Promise<boolean> {
    return this.core.isRecordTakenByOtherWorkspaceAsync(workspaceId, collection, recordId)
  }

  attachAsync(
    workspaceId: string,
    collection: string,
    recordId: string,
    now = Date.now(),
    policy: ResourcePolicyInput = {},
  ): Promise<void> {
    return policyLifecycle.attachAsync(this.core, workspaceId, collection, recordId, now, policy)
  }

  attachAsAsync(
    workspaceId: string,
    collection: string,
    recordId: string,
    ownerAccountId: string,
    policy: ResourcePolicyInput = {},
    now = Date.now(),
  ): Promise<void> {
    return policyLifecycle.attachAsAsync(this.core, workspaceId, collection, recordId, ownerAccountId, policy, now)
  }

  detachRecordAsync(workspaceId: string, collection: string, recordId: string): Promise<void> {
    return policyLifecycle.detachRecordAsync(this.core, workspaceId, collection, recordId)
  }

  canReadRecordAsync(
    collection: string,
    recordId: string,
    record?: Record<string, unknown>,
    actorId?: string,
  ): Promise<boolean> {
    return policyLifecycle.canReadRecordAsync(this.core, collection, recordId, record, actorId)
  }

  recordAccessAsync(actorId: string, collection: string, recordId: string, record?: Record<string, unknown>) {
    return accessInspection.recordAccessAsync(this.core, actorId, collection, recordId, record)
  }

  setRecordInheritanceAsync(
    actorId: string,
    collection: string,
    recordId: string,
    mode: 'inherit' | 'custom',
  ) {
    return accessInspection.setRecordInheritanceAsync(this.core, actorId, collection, recordId, mode)
  }

  setRecordAccessModeAsync(
    actorId: string,
    collection: string,
    recordId: string,
    accessMode: 'private' | 'members',
    memberDefaultRole?: 'viewer' | 'editor',
  ) {
    return accessInspection.setRecordAccessModeAsync(
      this.core,
      actorId,
      collection,
      recordId,
      accessMode,
      memberDefaultRole,
    )
  }

  shareWithEmailAsync(
    actorId: string,
    collection: string,
    recordId: string,
    email: string,
    role: ResourceRole = 'editor',
    collaboratorKind: 'internal' | 'external' = 'external',
    now = Date.now(),
  ) {
    return grantMutations.shareWithEmailAsync(
      this.core,
      actorId,
      collection,
      recordId,
      email,
      role,
      collaboratorKind,
      now,
    )
  }

  shareWithAccountAsync(
    actorId: string,
    collection: string,
    recordId: string,
    targetAccountId: string,
    role: ResourceRole = 'editor',
    now = Date.now(),
  ) {
    return grantMutations.shareWithAccountAsync(
      this.core,
      actorId,
      collection,
      recordId,
      targetAccountId,
      role,
      now,
    )
  }

  revokeRecordGrantAsync(
    actorId: string,
    collection: string,
    recordId: string,
    subjectType: 'account' | 'member_view' | 'channel',
    subjectId: string,
  ) {
    return grantMutations.revokeRecordGrantAsync(
      this.core,
      this.deps,
      actorId,
      collection,
      recordId,
      subjectType,
      subjectId,
    )
  }

  grantChannelAsync(
    actorId: string,
    collection: string,
    recordId: string,
    channelId: string,
    role: ResourceRole,
    now = Date.now(),
  ) {
    return grantMutations.grantChannelAsync(this.core, actorId, collection, recordId, channelId, role, now)
  }

  grantMemberViewAsync(
    actorId: string,
    collection: string,
    recordId: string,
    viewId: string,
    role: ResourceRole,
    now = Date.now(),
  ) {
    return grantMutations.grantMemberViewAsync(this.core, actorId, collection, recordId, viewId, role, now)
  }

  channelBatchParticipantsAsync(
    workspaceId: string,
    channelId: string,
  ): Promise<{ accountIds: string[]; agentIds: string[] }> {
    return channelAndViewGrants.channelBatchParticipantsAsync(this.core, workspaceId, channelId)
  }

  listGrantableChannelsAsync(actorId: string, workspaceId: string): Promise<GrantableChannelSummary[]> {
    return channelAndViewGrants.listGrantableChannelsAsync(this.core, actorId, workspaceId)
  }

  cleanupChannelGrantsAsync(workspaceId: string, channelId: string): Promise<number> {
    return channelAndViewGrants.cleanupChannelGrantsAsync(this.core, workspaceId, channelId)
  }

  memberViewGrantCountAsync(workspaceId: string, viewId: string): Promise<number> {
    return channelAndViewGrants.memberViewGrantCountAsync(this.core, workspaceId, viewId)
  }

  memberViewGrantCountsAsync(workspaceId: string): Promise<Map<string, number>> {
    return channelAndViewGrants.memberViewGrantCountsAsync(this.core, workspaceId)
  }

  freezeMemberViewGrantsAsync(
    actorId: string,
    workspaceId: string,
    viewId: string,
    memberIds: string[],
    now = Date.now(),
  ): Promise<{ frozenRecords: number; expandedGrants: number }> {
    return channelAndViewGrants.freezeMemberViewGrantsAsync(
      this.core,
      actorId,
      workspaceId,
      viewId,
      memberIds,
      now,
    )
  }

  revokeAllMemberViewGrantsAsync(
    actorId: string,
    workspaceId: string,
    viewId: string,
  ): Promise<{ revokedRecords: number }> {
    return channelAndViewGrants.revokeAllMemberViewGrantsAsync(this.core, actorId, workspaceId, viewId)
  }

  previewBatchRecordPermissionsAsync(
    actorId: string,
    collection: string,
    recordIds: string[],
  ): Promise<BatchPermissionPreviewResult> {
    return batchPermissions.previewBatchRecordPermissionsAsync(this.core, actorId, collection, recordIds)
  }

  batchUpdateRecordPermissionsAsync(
    actorId: string,
    input: BatchPermissionApplyInput,
    now = Date.now(),
  ): Promise<BatchPermissionApplyResult> {
    return batchPermissions.batchUpdateRecordPermissionsAsync(this.core, this.deps, actorId, input, now)
  }
}
