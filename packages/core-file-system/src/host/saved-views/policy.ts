import type { SavedViewFieldPatch } from '../../shared/saved-view.ts'
import { WORKSPACE_MEMBERS_COLLECTION_PATH, isIndexCollection } from '../../paths.ts'
import {
  viewRecordId,
  type InitialViewPolicy,
  type PolicyViewGuard,
  type StoredView,
} from './types.ts'

export function isForeignOwned(prev: StoredView | undefined, accountId: string): boolean {
  if (!prev?.createdBy || !accountId || prev.createdBy === accountId) return false
  return true
}

export function canAccountSeeView(
  policyGuard: PolicyViewGuard | undefined,
  workspaceId: string,
  path: string,
  view: StoredView,
  accountId: string,
): boolean {
  if (isIndexCollection(path) && accountId && view.createdBy) {
    return view.createdBy === accountId
  }
  if (accountId && policyGuard?.canSeeView) {
    return policyGuard.canSeeView(workspaceId, path, view, accountId)
  }
  return true
}

export function resolveInitialPolicy(
  policyGuard: PolicyViewGuard | undefined,
  workspaceId: string,
  _path: string,
  incoming: SavedViewFieldPatch & Record<string, unknown>,
  accountId: string,
): InitialViewPolicy {
  const isInternal = !accountId || !policyGuard?.isInternalMember
    ? true
    : policyGuard.isInternalMember(workspaceId, accountId)
  if (!isInternal) {
    return { accessMode: 'private', memberDefaultRole: 'viewer' }
  }
  if (incoming.accessMode === 'private' || incoming.shareScope === 'personal') {
    return { accessMode: 'private', memberDefaultRole: 'viewer' }
  }
  if (incoming.accessMode === 'members' || incoming.shareScope === 'workspace') {
    const defaultRole =
      incoming.memberDefaultRole === 'viewer' || incoming.memberDefaultRole === 'editor'
        ? incoming.memberDefaultRole
        : incoming.locked
          ? 'viewer'
          : 'editor'
    return { accessMode: 'members', memberDefaultRole: defaultRole }
  }
  // 默认新建视图均为私人（仅创建者可见），需共享或公开给全员时通过分享弹窗主动调整
  return {
    accessMode: 'private',
    memberDefaultRole: 'viewer',
  }
}

export function assertCanModifyView(
  policyGuard: PolicyViewGuard | undefined,
  workspaceId: string,
  path: string,
  prev: StoredView | undefined,
  next: StoredView,
  changedFields: string[],
  accountId: string,
) {
  const viewId = String(prev?.id ?? next.id ?? '')
  const prevLocked = Boolean(prev?.locked)
  const nextLocked = Boolean(next.locked)
  const lockChanged = prev ? prevLocked !== nextLocked : nextLocked
  const configFields = changedFields.filter((field) => field !== 'locked' && field !== 'rank')

  // 1. /workspace-members 锁定视图作为动态成员组，严格限管理员开关锁、改配置、删视图
  if (path === WORKSPACE_MEMBERS_COLLECTION_PATH && (prevLocked || nextLocked)) {
    const isAdmin = !accountId || !policyGuard?.isWorkspaceAdmin
      ? true
      : policyGuard.isWorkspaceAdmin(workspaceId, accountId)
    if (!isAdmin) {
      throw new Error('permission denied: MEMBER_LOCKED_VIEW_ADMIN_ONLY')
    }
    if (prevLocked && !nextLocked) {
      const refCount = policyGuard?.memberViewGrantCount?.(workspaceId, viewId) ?? 0
      if (refCount > 0) {
        throw new Error(`MEMBER_VIEW_REFERENCED: 该锁定成员视图正被 ${refCount} 条记录动态引用，请先固化为名单或取消关联授权`)
      }
    }
  }

  if (!prev) return

  // 2. 切换 locked 开关需要管理权限（owner / manager / 空间管理员）
  if (lockChanged) {
    if (accountId && policyGuard?.canManageView) {
      if (!policyGuard.canManageView(workspaceId, path, prev, accountId)) {
        throw new Error('permission denied: VIEW_MANAGE_REQUIRED')
      }
    } else if (isForeignOwned(prev, accountId)) {
      throw new Error('permission denied: VIEW_MANAGE_REQUIRED')
    }
  }

  // 3. 视图处于 locked = true 时冻结配置修改（须先解锁；仅允许解锁或纯排序 rank 调整）
  if (prevLocked && nextLocked && configFields.length > 0) {
    throw new Error('permission denied: VIEW_LOCKED')
  }

  // 4. 修改配置需要 update 权限（owner / manager / editor）
  if (!lockChanged || configFields.length > 0 || changedFields.includes('rank')) {
    if (accountId && policyGuard?.canModifyView) {
      if (!policyGuard.canModifyView(workspaceId, path, prev, accountId)) {
        throw new Error('permission denied: VIEW_EDIT_REQUIRED')
      }
    } else if (isForeignOwned(prev, accountId)) {
      throw new Error('permission denied: VIEW_OWNER_ONLY')
    }
  }
}

export function assertWorkspaceViewRemains(
  policyGuard: PolicyViewGuard | undefined,
  workspaceId: string,
  path: string,
  prevViews: StoredView[],
  remainingViews: StoredView[],
) {
  if (remainingViews.length < 1) {
    throw new Error('至少保留一个视图')
  }
  if (isIndexCollection(path) || !workspaceId || !policyGuard?.shareScopesFor) return
  const scopes = policyGuard.shareScopesFor(workspaceId)
  const countWorkspace = (list: StoredView[]) =>
    list.filter((view) => scopes.get(viewRecordId(path, view.id)) === 'workspace').length
  if (countWorkspace(prevViews) >= 1 && countWorkspace(remainingViews) < 1) {
    throw new Error('至少保留一个空间视图')
  }
}

export function assertCanRemoveView(
  policyGuard: PolicyViewGuard | undefined,
  workspaceId: string,
  path: string,
  viewId: string,
  accountId: string,
  prev?: StoredView,
) {
  if (path === WORKSPACE_MEMBERS_COLLECTION_PATH && prev?.locked === true) {
    const isAdmin = !accountId || !policyGuard?.isWorkspaceAdmin
      ? true
      : policyGuard.isWorkspaceAdmin(workspaceId, accountId)
    if (!isAdmin) {
      throw new Error('permission denied: MEMBER_LOCKED_VIEW_ADMIN_ONLY')
    }
    const refCount = policyGuard?.memberViewGrantCount?.(workspaceId, viewId) ?? 0
    if (refCount > 0) {
      throw new Error(`MEMBER_VIEW_REFERENCED: 该锁定成员视图正被 ${refCount} 条记录动态引用，请先固化为名单或取消关联授权`)
    }
  }
  if (prev?.locked === true) {
    throw new Error('permission denied: VIEW_LOCKED — 视图已锁定，请先解锁后再删除')
  }
  const autoRefCount = policyGuard?.automationViewRefCount?.(workspaceId, path, viewId) ?? 0
  if (autoRefCount > 0) {
    throw new Error(
      `AUTOMATION_VIEW_REFERENCED: 该视图正被 ${autoRefCount} 条自动化规则动态引用，请先将规则条件转为独立快照或暂停后再删除`,
    )
  }
  if (policyGuard?.canRemoveView && accountId && prev) {
    if (!policyGuard.canRemoveView(workspaceId, path, prev, accountId)) {
      throw new Error('permission denied: VIEW_DELETE_REQUIRED')
    }
  } else if (isForeignOwned(prev, accountId)) {
    throw new Error('permission denied: VIEW_OWNER_ONLY')
  }
}
