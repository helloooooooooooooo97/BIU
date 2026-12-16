import { currentAccountId } from '@biu/host-runtime/data-paths'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import type { ResourcePolicyInput } from '../authorization.ts'
import type { StoreCore } from '../store-core.ts'
import { CollabError, isRegisteredBuiltinPlugin } from '../store-types.ts'

/** 批量作用域内若该集合策略已被扫描且记录已存在，直接标记已知并跳过冗余写入。 */
function isPolicyRowInReadScope(core: StoreCore, workspaceId: string, collection: string, recordId: string): boolean {
  const scoped = core.peekScopedCollectionPolicies(workspaceId, collection)
  if (!scoped || !scoped.some((row) => row.record_id === recordId)) return false
  core.noteRecordPolicyKnown(workspaceId, collection, recordId)
  return true
}

/** 仅在真正插入新策略行时失效跨空间归属缓存；记录已存在时只记为已知。 */
function notePolicyAttachResult(
  core: StoreCore,
  workspaceId: string,
  collection: string,
  recordId: string,
  inserted: boolean,
): void {
  if (inserted) core.noteRecordPolicyAttached(workspaceId, collection, recordId)
  else core.noteRecordPolicyKnown(workspaceId, collection, recordId)
}

export async function recordIdsAsync(core: StoreCore, workspaceId: string, collection: string): Promise<Set<string>> {
  const rows = await core.sql.query<{ record_id: string }>(
    'SELECT record_id FROM resource_policies WHERE workspace_id = ? AND collection = ?',
    [workspaceId, collection],
  )
  return new Set(rows.map((row) => row.record_id))
}

export async function attachAsync(
  core: StoreCore,
  workspaceId: string,
  collection: string,
  recordId: string,
  now = Date.now(),
  policy: ResourcePolicyInput = {},
): Promise<void> {
  const ownerId = await core.getWorkspaceOwnerIdAsync(workspaceId)
  if (ownerId === null) throw new CollabError('工作区不存在', 404)
  if (collection === '/plugins' && isRegisteredBuiltinPlugin(recordId)) return
  const caller = currentAccountId()
  const recordOwner = caller || ownerId
  if (await core.isRecordTakenByOtherWorkspaceAsync(workspaceId, collection, recordId)) {
    throw new CollabError('这条记录已经属于另一个空间', 409)
  }
  if (core.hasKnownRecordPolicy(workspaceId, collection, recordId)) {
    return
  }
  if (isPolicyRowInReadScope(core, workspaceId, collection, recordId)) return
  const inserted = await core.authorization.attachAsync(
    { type: 'account', accountId: recordOwner, workspaceId },
    { type: 'record', workspaceId, collection, recordId },
    policy,
    now,
  )
  notePolicyAttachResult(core, workspaceId, collection, recordId, inserted)
}

export async function attachAsAsync(
  core: StoreCore,
  workspaceId: string,
  collection: string,
  recordId: string,
  ownerAccountId: string,
  policy: ResourcePolicyInput = {},
  now = Date.now(),
): Promise<void> {
  if (!workspaceId || !collection || !recordId) return
  const ownerId = await core.getWorkspaceOwnerIdAsync(workspaceId)
  if (ownerId === null) return
  const recordOwner = ownerAccountId.trim() || ownerId
  if (!recordOwner) return
  if (core.hasKnownRecordPolicy(workspaceId, collection, recordId)) {
    return
  }
  if (isPolicyRowInReadScope(core, workspaceId, collection, recordId)) return
  const inserted = await core.authorization.attachAsync(
    { type: 'account', accountId: recordOwner, workspaceId },
    { type: 'record', workspaceId, collection, recordId },
    policy,
    now,
  )
  notePolicyAttachResult(core, workspaceId, collection, recordId, inserted)
}

export async function detachRecordAsync(
  core: StoreCore,
  workspaceId: string,
  collection: string,
  recordId: string,
): Promise<void> {
  if (!workspaceId || !collection || !recordId) return
  await core.sql.transaction(async (tx) => {
    await tx.execute('DELETE FROM record_grants WHERE workspace_id = ? AND collection = ? AND record_id = ?', [
      workspaceId,
      collection,
      recordId,
    ])
    await tx.execute('DELETE FROM access_requests WHERE workspace_id = ? AND collection = ? AND record_id = ?', [
      workspaceId,
      collection,
      recordId,
    ])
    await tx.execute('DELETE FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?', [
      workspaceId,
      collection,
      recordId,
    ])
  })
  core.noteRecordPolicyDetached(workspaceId, collection, recordId)
  core.authorization.invalidate(workspaceId, collection, recordId)
}

export async function canReadRecordAsync(
  core: StoreCore,
  collection: string,
  recordId: string,
  record?: Record<string, unknown>,
  actorId?: string,
): Promise<boolean> {
  const caller = actorId || currentAccountId()
  const workspaceId = await core.activeWorkspaceIdAsync()
  if (getRuntimeCapabilities().isMultiTenant && (!caller || !workspaceId)) return false
  if (!caller || !workspaceId) return true
  const decision = await core.authorization.authorizeAsync(
    { type: 'account', accountId: caller, workspaceId },
    'resource:read',
    { type: 'record', workspaceId, collection, recordId, ...(record ? { record } : {}) },
  )
  return decision.allowed
}
