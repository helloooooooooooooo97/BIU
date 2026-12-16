import type { Context } from 'cordis'
import { getAccountPort, getAgentsPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { isIndexCollection, isSystemCollection } from '../../paths.ts'

/**
 * Checks whether an account store's SQL port is backed by a distributed database
 * without branching on concrete dialect/driver names.
 */
export function isDistributedAccountSql(
  sql: { readonly dialect?: unknown; readonly isDistributed?: boolean } | undefined,
): boolean {
  return sql?.isDistributed === true
}

/** 本机空间：私人与共享都留在这台设备。 */
export function isDeviceWorkspace(ctx: Context): boolean {
  if (getRuntimeCapabilities().isCloudMode) return false
  const account = getAccountPort(ctx)
  if (isDistributedAccountSql(account?.store?.sql)) return false
  const workspaceId = account?.store?.peekActiveWorkspaceId?.() ?? ''
  if (workspaceId && account?.workspaceLocation) return account.workspaceLocation(workspaceId) === 'device'
  return true
}

export function resolveActiveDataLocation(ctx: Context): 'device' | 'cloud' {
  const account = getAccountPort(ctx)
  if (getRuntimeCapabilities().isCloudMode || isDistributedAccountSql(account?.store?.sql)) return 'cloud'
  const workspaceId = account?.store?.peekActiveWorkspaceId?.()
  return workspaceId && account?.workspaceLocation?.(workspaceId) === 'cloud' ? 'cloud' : 'device'
}

export function markDeviceRecord(ctx: Context, collection: string, id: string): void {
  void getAccountPort(ctx)?.markLocalAsync?.(collection, id).catch(() => undefined)
}

export function disposeSessionAgents(ctx: Context, ids: string[]): void {
  const agents = getAgentsPort(ctx)
  for (const id of ids) agents?.get?.(id)?.dispose?.()
}

export function logMemberActivity(
  ctx: Context,
  input: {
    action: string
    collection: string
    recordId?: string
    recordTitle?: string
    detail?: string
  },
): void {
  if (isSystemCollection(input.collection) || isIndexCollection(input.collection)) return
  try {
    getAccountPort(ctx)?.store?.recordActivity?.({
      category: 'data',
      action: input.action,
      collection: input.collection,
      recordId: input.recordId,
      recordTitle: input.recordTitle,
      detail: input.detail,
    })
  } catch {
    /* 活动日志失败不影响主写入流程 */
  }
}
