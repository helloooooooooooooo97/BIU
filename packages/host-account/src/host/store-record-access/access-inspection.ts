import type { StoreCore } from '../store-core.ts'
import { CollabError } from '../store-types.ts'
import { isPolicyAgentEditShareAllowed, isPolicyExternalShareAllowed } from '../workspace-permissions.ts'
import {
  accessRowsAsync,
  assertShareableCollection,
  assertWorkspaceViewRemainsForPrivatizeAsync,
} from './helpers.ts'
import { canReadRecordAsync } from './policy-lifecycle.ts'
import type { AccessRowsResult } from './types.ts'

export async function recordAccessAsync(
  core: StoreCore,
  actorId: string,
  collection: string,
  recordId: string,
  record?: Record<string, unknown>,
) {
  const workspaceId = await core.activeWorkspaceIdAsync()
  if (!workspaceId) throw new CollabError('没有工作区', 400)
  await core.requireMemberAsync(actorId, workspaceId)
  const target = core.resolveRecordTarget(collection, recordId)
  if (!(await canReadRecordAsync(core, target.collection, target.recordId, record, actorId))) {
    throw new CollabError('没有权限', 403)
  }
  const resource = {
    type: 'record' as const,
    workspaceId,
    collection: target.collection,
    recordId: target.recordId,
    ...(record ? { record } : {}),
  }
  const actorObj = { type: 'account' as const, accountId: actorId, workspaceId }
  const [canManageDecision, readDecision, inheritance, base, roleChain, wsPolicy] = await Promise.all([
    core.authorization.authorizeAsync(actorObj, 'resource:manage-permissions', resource),
    core.authorization.authorizeAsync(actorObj, 'resource:read', resource),
    core.authorization.inheritanceInfoAsync(resource),
    accessRowsAsync(core, workspaceId, target.collection, target.recordId),
    core.authorization.roleChainAsync(actorId, resource),
    core.workspacePermissionPolicyAsync(workspaceId),
  ])
  const canManage = canManageDecision.allowed
  const effectiveRole = readDecision.allowed ? readDecision.effectiveRole : undefined
  const ancestors: Array<{ collection: string; recordId: string } & AccessRowsResult> = []
  for (const ancestor of inheritance.ancestors) {
    const readable = await core.authorization.authorizeAsync(actorObj, 'resource:read', {
      type: 'record',
      workspaceId,
      collection: ancestor.collection,
      recordId: ancestor.recordId,
    })
    if (readable.allowed) {
      ancestors.push({
        ...ancestor,
        ...(await accessRowsAsync(core, workspaceId, ancestor.collection, ancestor.recordId)),
      })
    }
  }
  let effectiveScope = base.scope
  let effectiveHasExternalCollaborator = base.hasExternalCollaborator
  if (inheritance.mode === 'inherit' && ancestors.length > 0) {
    if (effectiveScope !== 'workspace' && ancestors.some((a) => a.scope === 'workspace')) {
      effectiveScope = 'workspace'
    } else if (
      effectiveScope === 'personal' &&
      ancestors.some(
        (a) =>
          a.scope === 'shared' ||
          a.people.some((p) => p.id !== a.ownerId) ||
          a.memberViews.length > 0 ||
          a.channels.length > 0,
      )
    ) {
      effectiveScope = 'shared'
    }
    if (!effectiveHasExternalCollaborator && ancestors.some((a) => a.hasExternalCollaborator)) {
      effectiveHasExternalCollaborator = true
    }
  }
  return {
    ...base,
    private: effectiveScope === 'personal',
    scope: effectiveScope,
    hasExternalCollaborator: effectiveHasExternalCollaborator,
    canManage,
    ...(effectiveRole ? { effectiveRole } : {}),
    people: base.people.map((row) => {
      const editable = Boolean(canManage && row.role !== 'owner' && row.id !== base.ownerId && row.id !== actorId)
      return { ...row, canEdit: editable, canRevoke: editable }
    }),
    memberViews: base.memberViews.map((row) => ({
      ...row,
      canEdit: canManage,
      canRevoke: canManage,
    })),
    channels: base.channels.map((row) => ({
      ...row,
      canEdit: canManage,
      canRevoke: canManage,
    })),
    currentAccountId: actorId,
    roleChain,
    policy: {
      allowExternalShare: isPolicyExternalShareAllowed(wsPolicy, target.collection),
      allowAgentEditShare: isPolicyAgentEditShareAllowed(wsPolicy),
    },
    inheritance: {
      mode: inheritance.mode,
      hasParent: inheritance.hasParent,
      parent: inheritance.parent,
      ancestors,
    },
  }
}

export async function setRecordInheritanceAsync(
  core: StoreCore,
  actorId: string,
  collection: string,
  recordId: string,
  mode: 'inherit' | 'custom',
) {
  const workspaceId = await core.activeWorkspaceIdAsync()
  if (!workspaceId) throw new CollabError('没有工作区', 400)
  await core.requireMemberAsync(actorId, workspaceId)
  const target = core.resolveRecordTarget(collection, recordId)
  const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
  const active = await core.authorization.currentActorAsync()
  const actor =
    active && (active.type === 'agent' || active.type === 'mcp') && active.accountId === actorId
      ? active
      : { type: 'account' as const, accountId: actorId, workspaceId }
  try {
    await core.authorization.setInheritanceModeAsync(actor, resource, mode)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('permission denied')) throw new CollabError('没有权限', 403)
    throw new CollabError(message, 400)
  }
  core.recordActivity({
    workspaceId,
    actorId,
    category: 'access',
    action: 'access.inherit',
    collection: target.collection,
    recordId: target.recordId,
    detail: mode === 'inherit' ? '开启继承上级权限' : '断开上级继承，改为独立权限',
  })
  return recordAccessAsync(core, actorId, target.collection, target.recordId)
}

export async function setRecordAccessModeAsync(
  core: StoreCore,
  actorId: string,
  collection: string,
  recordId: string,
  accessMode: 'private' | 'members',
  memberDefaultRole?: 'viewer' | 'editor',
) {
  const workspaceId = await core.activeWorkspaceIdAsync()
  if (!workspaceId) throw new CollabError('没有工作区', 400)
  await core.requireMemberAsync(actorId, workspaceId)
  const target = core.resolveRecordTarget(collection, recordId)
  assertShareableCollection(target.collection)
  let effectiveDefaultRole: 'viewer' | 'editor' | undefined = memberDefaultRole
  if (target.collection === '/agents' && accessMode === 'members') {
    if (memberDefaultRole === 'editor') {
      const validated = await core.validateAgentShareRoleAsync(workspaceId, 'editor', 'internal')
      effectiveDefaultRole = validated === 'editor' ? 'editor' : 'viewer'
    } else {
      effectiveDefaultRole = 'viewer'
    }
  }
  if (target.collection === '/views' && accessMode === 'private') {
    await assertWorkspaceViewRemainsForPrivatizeAsync(core, workspaceId, target.recordId)
  }
  const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
  try {
    await core.authorization.setAccessModeAsync(
      { type: 'account', accountId: actorId, workspaceId },
      resource,
      accessMode,
      effectiveDefaultRole,
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('permission denied')) throw new CollabError('没有权限', 403)
    throw new CollabError(message, 400)
  }
  core.recordActivity({
    workspaceId,
    actorId,
    category: 'access',
    action: 'access.mode',
    collection: target.collection,
    recordId: target.recordId,
    detail: accessMode === 'private' ? '切换为仅受邀人员可见' : '切换为空间全员可见',
  })
  return recordAccessAsync(core, actorId, collection, recordId)
}
