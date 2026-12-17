import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { isSafeId, rbacEnforced, type StoreAccountStore, type StoreState } from '../plugin-store-types.ts'
import type { PluginVersionStore, TakedownRecord } from '../version-store.ts'

export interface PluginAuthzDeps {
  readonly versionStore: PluginVersionStore
  accountStore(): StoreAccountStore | undefined
  getState(): StoreState
  isEnabled(id: string): boolean
  isBuiltinAsync(id: string): Promise<boolean>
}

export async function isTakenDownAsync(deps: PluginAuthzDeps, id: string): Promise<boolean> {
  if (!isSafeId(id)) return false
  const account = deps.accountStore()
  if (typeof account?.isPluginTakenDownAsync === 'function') return Boolean(await account.isPluginTakenDownAsync(id))
  return Boolean((await deps.versionStore.getTakedownAsync(id))?.active)
}

export async function approvedPublicHashesForAsync(deps: PluginAuthzDeps, id: string): Promise<Set<string>> {
  const out = new Set<string>()
  if (!isSafeId(id) || (await isTakenDownAsync(deps, id))) return out
  const account = deps.accountStore()
  if (typeof account?.listPublicPluginReleasesAsync === 'function') {
    for (const row of await account.listPublicPluginReleasesAsync(id)) {
      if (row.versionHash) out.add(row.versionHash.toLowerCase())
    }
    return out
  }
  for (const hash of await deps.versionStore.getPublicReleaseHashesAsync(id)) {
    if (hash) out.add(hash.toLowerCase())
  }
  return out
}

export async function isPublicPluginAsync(deps: PluginAuthzDeps, id: string): Promise<boolean> {
  if (!isSafeId(id) || (await isTakenDownAsync(deps, id))) return false
  const account = deps.accountStore()
  if (typeof account?.isPublicPluginAsync === 'function') {
    return Boolean(await account.isPublicPluginAsync(id))
  }
  return (await approvedPublicHashesForAsync(deps, id)).size > 0
}

export async function takedownInfoAsync(deps: PluginAuthzDeps, id: string): Promise<TakedownRecord | null> {
  if (!isSafeId(id)) return null
  const account = deps.accountStore()
  if (typeof account?.getPluginTakedownAsync === 'function') {
    const fromDb = await account.getPluginTakedownAsync(id)
    if (!fromDb) return null
    return {
      active: true,
      reason: fromDb.reason,
      by: fromDb.byAccountId,
      at: fromDb.createdAt,
    }
  }
  return deps.versionStore.getTakedownAsync(id)
}

export async function assertNotTakenDownAsync(deps: PluginAuthzDeps, id: string): Promise<void> {
  const info = await takedownInfoAsync(deps, id)
  if (info?.active) {
    throw new Error(`该插件已被超级管理员合规下架${info.reason ? `：${info.reason}` : ''}`)
  }
}

export async function viewerIsSuperAdminAsync(deps: PluginAuthzDeps): Promise<boolean> {
  if (!rbacEnforced()) return true
  const accountId = currentAccountId()
  const account = deps.accountStore()
  if (!accountId || !account) return false
  if (typeof account.isSuperAdminAsync === 'function') {
    return Boolean(await account.isSuperAdminAsync(accountId))
  }
  return false
}

export async function viewerHasOwnInstallAsync(deps: PluginAuthzDeps, id: string): Promise<boolean> {
  const accountId = currentAccountId()
  const workspaceId = currentRequestWorkspaceId()
  const account = deps.accountStore()
  if (accountId && workspaceId && typeof account?.hasUserPluginInstallAsync === 'function') {
    if (await account.hasUserPluginInstallAsync(accountId, workspaceId, id)) return true
  }
  return !rbacEnforced() && Boolean(deps.getState().pinnedVersions[id])
}

export async function viewerCanReadSourceRecordAsync(deps: PluginAuthzDeps, id: string): Promise<boolean> {
  if (!rbacEnforced() || (await viewerIsSuperAdminAsync(deps)) || (await deps.isBuiltinAsync(id))) return true
  const accountId = currentAccountId()
  const workspaceId = currentRequestWorkspaceId()
  const account = deps.accountStore()
  if (!accountId || !workspaceId || !account) return false
  const isMember =
    typeof account.isMemberAsync === 'function' ? await account.isMemberAsync(accountId, workspaceId) : false
  if (!isMember) return false
  const takenByOther =
    typeof account.isRecordTakenByOtherWorkspaceAsync === 'function'
      ? await account.isRecordTakenByOtherWorkspaceAsync(workspaceId, '/plugins', id)
      : false
  if (takenByOther) return false
  if (typeof account.authorization?.authorizeAsync === 'function') {
    return Boolean(
      (
        await account.authorization.authorizeAsync(
          { type: 'account', accountId, workspaceId },
          'resource:read',
          { type: 'record', workspaceId, collection: '/plugins', recordId: id },
        )
      ).allowed,
    )
  }
  if (typeof account.canReadRecordAsync === 'function') {
    return Boolean(await account.canReadRecordAsync('/plugins', id))
  }
  // 单元测试 stub 账户未挂载授权表时，默认工作区成员可读本空间插件
  return true
}

export async function viewerCanManageSourceAsync(deps: PluginAuthzDeps, id: string): Promise<boolean> {
  if (!rbacEnforced()) return true
  if (await deps.isBuiltinAsync(id)) return viewerIsSuperAdminAsync(deps)
  const accountId = currentAccountId()
  const workspaceId = currentRequestWorkspaceId()
  const account = deps.accountStore()
  if (!accountId || !workspaceId || !account) return false
  const isMember =
    typeof account.isMemberAsync === 'function' ? await account.isMemberAsync(accountId, workspaceId) : false
  if (!isMember) return false
  const takenByOther =
    typeof account.isRecordTakenByOtherWorkspaceAsync === 'function'
      ? await account.isRecordTakenByOtherWorkspaceAsync(workspaceId, '/plugins', id)
      : false
  if (takenByOther) return false
  if (await viewerIsSuperAdminAsync(deps)) return true
  if (typeof account.authorization?.authorizeAsync === 'function') {
    const owners = await account.collectionRecordOwnersAsync?.(workspaceId, '/plugins')
    const hasOwner = Boolean(owners?.has(id))
    const recordAttached = hasOwner || Boolean(await account.tenantForRecordAsync?.('/plugins', id))
    if (!recordAttached) {
      return Boolean(
        (
          await account.authorization.authorizeAsync(
            { type: 'account', accountId, workspaceId },
            'resource:create',
            { type: 'collection', workspaceId, collection: '/plugins' },
          )
        ).allowed,
      )
    }
    return Boolean(
      (
        await account.authorization.authorizeAsync(
          { type: 'account', accountId, workspaceId },
          'resource:update',
          { type: 'record', workspaceId, collection: '/plugins', recordId: id },
        )
      ).allowed,
    )
  }
  return true
}

/** 线上：空间成员即可打包。改沙箱源码仍要写权限。 */
export async function requireWorkspaceMemberAsync(deps: PluginAuthzDeps): Promise<void> {
  const accountId = currentAccountId()
  const workspaceId = currentRequestWorkspaceId()
  const account = deps.accountStore()
  const isMember =
    accountId && workspaceId && typeof account?.isMemberAsync === 'function'
      ? await account.isMemberAsync(accountId, workspaceId)
      : false
  if (!isMember) throw new Error('需要登录')
}

/** 内置插件的安装、卸载、源码与介绍只有超级管理员能改。 */
export async function requireBuiltinManagerAsync(deps: PluginAuthzDeps, id: string): Promise<void> {
  if (!rbacEnforced()) return
  if (!(await deps.isBuiltinAsync(id))) {
    await requireWorkspaceMemberAsync(deps)
    return
  }
  if (!(await viewerIsSuperAdminAsync(deps))) throw new Error('只有超级管理员可以更改内置插件')
}

/** 云端多工作区下禁止修改或覆写已被其他空间占用的非内置插件 ID。 */
export async function assertNotTakenByOtherWorkspaceAsync(deps: PluginAuthzDeps, id: string): Promise<void> {
  if (!rbacEnforced() || (await deps.isBuiltinAsync(id))) return
  const workspaceId = currentRequestWorkspaceId().trim()
  if (!workspaceId) return
  const account = deps.accountStore()
  const taken = Boolean(await account?.isRecordTakenByOtherWorkspaceAsync?.(workspaceId, '/plugins', id))
  if (taken) {
    throw new Error(`该插件 ID 已被其他空间占用：${id}`)
  }
}

/** 空间成员看得到 .plugin-dev；实例草稿权限仍单独放行。 */
export async function canSeeSandboxesAsync(deps: PluginAuthzDeps): Promise<boolean> {
  if (!rbacEnforced()) return true
  const accountId = currentAccountId()
  const workspaceId = currentRequestWorkspaceId()
  const account = deps.accountStore()
  if (!accountId || !workspaceId || typeof account?.isMemberAsync !== 'function') return false
  return Boolean(await account.isMemberAsync(accountId, workspaceId))
}

/**
 * 线上只给当前账号在当前空间加载过或锁定安装过的插件。
 * 本机打开插件写的是 plugin_loads，不一定写 store.json；
 * 页面用动态 import 拉 web.js，不走带 Authorization 的 fetch。
 */
export async function canReadInstalledAsync(deps: PluginAuthzDeps, id: string): Promise<boolean> {
  if (await isTakenDownAsync(deps, id)) return false
  const account = deps.accountStore()
  const accountId = currentAccountId()
  const workspaceId = currentRequestWorkspaceId()
  if (rbacEnforced()) {
    if (!accountId || !workspaceId || typeof account?.canAccessPluginAsync !== 'function') return false
    return Boolean(await account.canAccessPluginAsync(accountId, workspaceId, id))
  }
  if (deps.isEnabled(id) || Boolean(deps.getState().pinnedVersions[id])) return true
  if (accountId && workspaceId && typeof account?.canAccessPluginAsync === 'function') {
    if (await account.canAccessPluginAsync(accountId, workspaceId, id)) return true
  }
  const loadedIds = (await account?.loadedPluginIdsAsync?.()) ?? []
  return loadedIds.includes(id)
}
