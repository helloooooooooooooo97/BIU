import { ROLE_RANK, type ResourceRole } from '../authorization.ts'
import { upsertRecordGrantRowAsync } from '../authorization-grants.ts'
import type { StoreCore } from '../store-core.ts'
import {
  CollabError,
  type BatchPermissionApplyInput,
  type BatchPermissionApplyResult,
  type BatchPermissionPreviewResult,
  type BatchPermissionSubject,
} from '../store-types.ts'
import {
  assertShareableCollection,
  countMembersViewsForTableAsync,
  loadSavedViewIdsForTableAsync,
} from './helpers.ts'
import type { RecordAccessDeps } from './types.ts'

export async function previewBatchRecordPermissionsAsync(
  core: StoreCore,
  actorId: string,
  collection: string,
  recordIds: string[],
): Promise<BatchPermissionPreviewResult> {
  const workspaceId = await core.activeWorkspaceIdAsync()
  if (!workspaceId) throw new CollabError('没有工作区', 400)
  await core.requireMemberAsync(actorId, workspaceId)
  const normalizedCol = collection.trim()
  if (!normalizedCol.startsWith('/')) throw new CollabError('集合路径不合法', 400)
  const uniqueIds = [...new Set(recordIds.map((item) => String(item ?? '').trim()).filter(Boolean))]
  if (!uniqueIds.length) {
    return { collection: normalizedCol, totalCount: 0, manageableCount: 0, skippedCount: 0, manageableIds: [] }
  }
  const actor = { type: 'account' as const, accountId: actorId, workspaceId }
  await core.authorization.preloadCollectionAsync(workspaceId, normalizedCol, actorId)
  try {
    const manageableIds: string[] = []
    for (const rawId of uniqueIds) {
      const target = core.resolveRecordTarget(normalizedCol, rawId)
      const decision = await core.authorization.authorizeAsync(actor, 'resource:manage-permissions', {
        type: 'record',
        workspaceId,
        collection: target.collection,
        recordId: target.recordId,
      })
      if (decision.allowed) manageableIds.push(rawId)
    }
    return {
      collection: normalizedCol,
      totalCount: uniqueIds.length,
      manageableCount: manageableIds.length,
      skippedCount: uniqueIds.length - manageableIds.length,
      manageableIds,
    }
  } finally {
    core.authorization.releaseCollection(workspaceId, normalizedCol, actorId)
  }
}

export async function batchUpdateRecordPermissionsAsync(
  core: StoreCore,
  deps: RecordAccessDeps,
  actorId: string,
  input: BatchPermissionApplyInput,
  now = Date.now(),
): Promise<BatchPermissionApplyResult> {
  const workspaceId = await core.activeWorkspaceIdAsync()
  if (!workspaceId) throw new CollabError('没有工作区', 400)
  await core.requireMemberAsync(actorId, workspaceId)
  const normalizedCol = input.collection.trim()
  if (!normalizedCol.startsWith('/')) throw new CollabError('集合路径不合法', 400)
  assertShareableCollection(normalizedCol)
  if (normalizedCol === '/agents') {
    if (input.mode === 'grant' && input.role) {
      const validated = await core.validateAgentShareRoleAsync(workspaceId, input.role, 'internal')
      input = { ...input, role: validated }
    }
    if (input.mode === 'access_mode' && input.accessMode === 'members') {
      if (input.memberDefaultRole === 'editor') {
        const validated = await core.validateAgentShareRoleAsync(workspaceId, 'editor', 'internal')
        input = { ...input, memberDefaultRole: validated === 'editor' ? 'editor' : 'viewer' }
      } else {
        input = { ...input, memberDefaultRole: 'viewer' }
      }
    }
  }
  const uniqueIds = [...new Set((input.recordIds ?? []).map((item) => String(item ?? '').trim()).filter(Boolean))]
  if (!uniqueIds.length) {
    return { collection: normalizedCol, totalCount: 0, updatedCount: 0, skippedCount: 0, updatedIds: [] }
  }
  const actor = { type: 'account' as const, accountId: actorId, workspaceId }
  const subjects: BatchPermissionSubject[] = (input.subjects ?? [])
    .map((s) => ({ subjectType: s.subjectType, subjectId: String(s.subjectId ?? '').trim() }))
    .filter(
      (s): s is BatchPermissionSubject =>
        (s.subjectType === 'account' || s.subjectType === 'member_view' || s.subjectType === 'channel') &&
        Boolean(s.subjectId),
    )

  if (input.mode === 'grant') {
    if (!subjects.length) throw new CollabError('请至少选择一个协作者、成员视图或聊天组', 400)
    if (!input.role || !['viewer', 'commenter', 'editor', 'manager'].includes(input.role)) {
      throw new CollabError('不支持的权限角色', 400)
    }
    for (const s of subjects) {
      if (
        s.subjectType === 'member_view' &&
        !(await core.authorization.isLockedMemberViewAsync(workspaceId, s.subjectId))
      ) {
        throw new CollabError('只有管理员锁定的成员视图可以作为动态组授权', 400)
      }
      if (
        s.subjectType === 'channel' &&
        !(await core.authorization.isGrantableChannelAsync(workspaceId, s.subjectId, actorId))
      ) {
        throw new CollabError('仅支持授权给当前空间内可见的群聊', 400)
      }
    }
  } else if (input.mode === 'revoke') {
    if (!subjects.length) throw new CollabError('请至少选择一个要移除的协作者、成员视图或聊天组', 400)
  } else if (input.mode === 'access_mode') {
    if (input.accessMode !== 'private' && input.accessMode !== 'members') {
      throw new CollabError('不支持的访问模式', 400)
    }
  } else {
    throw new CollabError('不支持的批量授权动作', 400)
  }

  const activeActor = await core.authorization.currentActorAsync()
  const authActor =
    activeActor && (activeActor.type === 'agent' || activeActor.type === 'mcp') && activeActor.accountId === actorId
      ? activeActor
      : actor

  // Pre-check permissions, policies, and view invariants BEFORE opening the write transaction
  // so we never issue out-of-transaction queries on `core.sql` / `wsSql` while holding `tx`
  // (prevents single-connection SQLite deadlocks and PG connection-pool exhaustion).
  const manageable: Array<{
    rawId: string
    target: { collection: string; recordId: string }
    resource: { type: 'record'; workspaceId: string; collection: string; recordId: string }
    effectiveRole: ResourceRole
    ownerId: string
    currentAccessMode: string
    currentMemberDefaultRole: 'viewer' | 'editor'
  }> = []
  if (input.mode === 'access_mode' && input.accessMode === 'members') {
    if ((await core.authorization.membershipKindAsync(actorId, workspaceId)) !== 'member') {
      return {
        collection: normalizedCol,
        totalCount: uniqueIds.length,
        updatedCount: 0,
        skippedCount: uniqueIds.length,
        updatedIds: [],
      }
    }
  }
  await core.authorization.preloadCollectionAsync(workspaceId, normalizedCol, actorId)
  try {
    for (const rawId of uniqueIds) {
      const target = core.resolveRecordTarget(normalizedCol, rawId)
      const resource = {
        type: 'record' as const,
        workspaceId,
        collection: target.collection,
        recordId: target.recordId,
      }
      const decision = await core.authorization.authorizeAsync(authActor, 'resource:manage-permissions', resource)
      if (!decision.allowed) continue
      const policyRow = await core.sql.queryOne<{
        owner_account_id?: string
        access_mode?: string
        member_default_role?: 'viewer' | 'editor'
      }>(
        `SELECT owner_account_id, access_mode, member_default_role FROM resource_policies
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
        [workspaceId, target.collection, target.recordId],
      )
      if (input.mode === 'access_mode' && !policyRow) continue
      manageable.push({
        rawId,
        target,
        resource,
        effectiveRole: decision.effectiveRole,
        ownerId: policyRow?.owner_account_id ?? '',
        currentAccessMode: policyRow?.access_mode ?? 'private',
        currentMemberDefaultRole: policyRow?.member_default_role === 'editor' ? 'editor' : 'viewer',
      })
    }
  } finally {
    core.authorization.releaseCollection(workspaceId, normalizedCol, actorId)
  }

  // For /views privatize checks, prefetch saved_views IDs per table outside `core.sql.transaction`
  const savedViewIdsByTable = new Map<string, Set<string> | null>()
  if (input.mode === 'access_mode' && input.accessMode === 'private') {
    for (const item of manageable) {
      if (item.target.collection !== '/views') continue
      const sep = item.target.recordId.indexOf('::')
      if (sep <= 0) continue
      const tableName = item.target.recordId.slice(0, sep)
      if (savedViewIdsByTable.has(tableName)) continue
      savedViewIdsByTable.set(tableName, await loadSavedViewIdsForTableAsync(core, workspaceId, tableName))
    }
  }

  const touchedCollections = new Set<string>([normalizedCol])
  const updatedIds: string[] = []
  const revokedAccountIds = new Set<string>()
  await core.sql.transaction(async (tx) => {
    for (const item of manageable) {
      const { rawId, target, resource, effectiveRole, ownerId } = item
      if (input.mode === 'access_mode') {
        if (target.collection === '/views' && input.accessMode === 'private') {
          const sep = target.recordId.indexOf('::')
          if (sep > 0) {
            const tableName = target.recordId.slice(0, sep)
            const tablePrefix = `${tableName}::`
            const curRow = await tx.queryOne<{ access_mode?: string }>(
              `SELECT access_mode FROM resource_policies
               WHERE workspace_id = ? AND collection = '/views' AND record_id = ?`,
              [workspaceId, target.recordId],
            )
            if (curRow?.access_mode === 'members') {
              const svIds = savedViewIdsByTable.get(tableName) ?? null
              const count = await countMembersViewsForTableAsync(tx, workspaceId, tablePrefix, svIds)
              if (count <= 1) continue
            }
          }
        }
        const nextDefaultRole: 'viewer' | 'editor' =
          input.memberDefaultRole ??
          (input.accessMode === 'members'
            ? item.currentAccessMode === 'members'
              ? item.currentMemberDefaultRole
              : 'editor'
            : item.currentMemberDefaultRole)
        await tx.execute(
          `UPDATE resource_policies
           SET access_mode = ?, member_default_role = ?
           WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
          [input.accessMode!, nextDefaultRole, workspaceId, target.collection, target.recordId],
        )
        core.authorization.evictPolicyCache(workspaceId, target.collection, target.recordId)
        touchedCollections.add(target.collection)
        updatedIds.push(rawId)
        continue
      }

      let recordChanged = false
      for (const subject of subjects) {
        if (subject.subjectType === 'account' && (subject.subjectId === ownerId || subject.subjectId === actorId)) {
          continue
        }
        if (input.mode === 'grant') {
          if (ownerId && ROLE_RANK[input.role!] > ROLE_RANK[effectiveRole]) {
            continue
          }
          await upsertRecordGrantRowAsync(
            tx,
            actorId,
            resource,
            subject.subjectType,
            subject.subjectId,
            input.role!,
            now,
          )
          recordChanged = true
        } else {
          const removed = await tx.execute(
            `DELETE FROM record_grants
             WHERE workspace_id = ? AND collection = ? AND record_id = ?
               AND subject_type = ? AND subject_id = ?`,
            [workspaceId, target.collection, target.recordId, subject.subjectType, subject.subjectId],
          )
          if (Number(removed.changes) > 0) {
            recordChanged = true
            if (subject.subjectType === 'account') revokedAccountIds.add(subject.subjectId)
          }
        }
      }
      if (recordChanged) {
        touchedCollections.add(target.collection)
        updatedIds.push(rawId)
      }
    }
    for (const accountId of revokedAccountIds) {
      await deps.cleanupExternalMembershipAsync?.(workspaceId, accountId, tx)
    }
  })

  for (const col of touchedCollections) {
    core.authorization.invalidate(workspaceId, col)
  }
  if (updatedIds.length > 0) {
    const detail =
      input.mode === 'access_mode'
        ? `批量修改 ${updatedIds.length} 条记录为${input.accessMode === 'members' ? '空间全员可见' : '仅受邀人员可见'}`
        : input.mode === 'grant'
          ? `批量授权 ${updatedIds.length} 条记录（${input.role}）`
          : `批量移除 ${updatedIds.length} 条记录的协作者`
    core.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.batch',
      collection: normalizedCol,
      detail,
      now,
    })
  }
  return {
    collection: normalizedCol,
    totalCount: uniqueIds.length,
    updatedCount: updatedIds.length,
    skippedCount: uniqueIds.length - updatedIds.length,
    updatedIds,
  }
}
