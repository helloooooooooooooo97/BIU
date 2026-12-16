import type { SqlTx } from '@biu/host-runtime/ports'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { superAdminEmail } from '@biu/host-runtime/env'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import type { ResourceRole } from '../authorization.ts'
import {
  defaultWorkspacePermissionPolicy,
  isPolicyAgentEditShareAllowed,
  isPolicyExternalShareAllowed,
  normalizeWorkspacePermissionPolicy,
  type WorkspacePermissionPolicy,
} from '../workspace-permissions.ts'
import { CollabError } from '../store-types.ts'
import {
  HOT_CACHE_MAX_ENTRIES,
  setBounded,
  type RecordActivityInput,
  type StoreCoreCacheHost,
} from './types.ts'
import { getAccountBasicAsync, isMemberAsync, memberRoleAsync, requireMemberAsync } from './account-members.ts'

export interface WorkspaceStateHost extends StoreCoreCacheHost {
  recordActivity(input: RecordActivityInput): void
}

export async function workspacePermissionPolicyAsync(
  host: StoreCoreCacheHost,
  workspaceId: string,
): Promise<WorkspacePermissionPolicy> {
  const wsId = String(workspaceId ?? '').trim()
  if (!wsId) return defaultWorkspacePermissionPolicy()
  const cached = host.permissionPolicyCache.get(wsId)
  if (cached) return cached
  const row = await host.sql.queryOne<{ policy_json?: string }>(
    'SELECT policy_json FROM workspace_permission_policies WHERE workspace_id = ?',
    [wsId],
  )
  let parsed: unknown = null
  if (row?.policy_json) {
    try {
      parsed = JSON.parse(row.policy_json)
    } catch {
      parsed = null
    }
  }
  const policy = normalizeWorkspacePermissionPolicy(parsed)
  setBounded(host.permissionPolicyCache, wsId, policy, HOT_CACHE_MAX_ENTRIES)
  return policy
}

export async function isExternalShareAllowedAsync(
  host: StoreCoreCacheHost,
  workspaceId: string,
  collection: string,
): Promise<boolean> {
  if (!workspaceId) return true
  return isPolicyExternalShareAllowed(await workspacePermissionPolicyAsync(host, workspaceId), collection)
}

export async function assertExternalShareAllowedAsync(
  host: StoreCoreCacheHost,
  workspaceId: string,
  collection: string,
): Promise<void> {
  if (!(await isExternalShareAllowedAsync(host, workspaceId, collection))) {
    throw new CollabError('当前空间已关闭该数据类型的外部分享，请联系管理员在设置 → 工作区 → 权限中开启', 403)
  }
}

export async function validateAgentShareRoleAsync(
  host: StoreCoreCacheHost,
  workspaceId: string,
  role: ResourceRole,
  collaboratorKind: 'internal' | 'external' | 'guest',
): Promise<ResourceRole> {
  if (collaboratorKind === 'guest') return 'viewer'
  if (role === 'manager' || role === 'owner') {
    throw new CollabError(
      '代理不支持授予「可管理」权限，仅创建者本人可直接对话与操作；他人可通过「可查看（可 Fork）」或「可编辑」协作',
      403,
    )
  }
  const policy = await workspacePermissionPolicyAsync(host, workspaceId)
  if (role === 'editor') {
    if (!isPolicyAgentEditShareAllowed(policy)) {
      throw new CollabError('当前空间已关闭代理的「可编辑」分享权限', 403)
    }
    return 'editor'
  }
  return 'viewer'
}

export async function getWorkspacePermissionsAsync(host: StoreCoreCacheHost, actorId: string, workspaceId: string) {
  await requireMemberAsync(host, actorId, workspaceId)
  const role = await memberRoleAsync(host, actorId, workspaceId)
  return {
    workspaceId,
    policy: await workspacePermissionPolicyAsync(host, workspaceId),
    canEdit: role === 'owner' || role === 'admin',
  }
}

export async function updateWorkspacePermissionsAsync(
  host: WorkspaceStateHost,
  actorId: string,
  workspaceId: string,
  patch: unknown,
  now = Date.now(),
) {
  await requireMemberAsync(host, actorId, workspaceId)
  const role = await memberRoleAsync(host, actorId, workspaceId)
  if (role !== 'owner' && role !== 'admin') {
    throw new CollabError('只有空间所有者或管理员可以修改空间权限设置', 403)
  }
  const prev = await workspacePermissionPolicyAsync(host, workspaceId)
  const next = normalizeWorkspacePermissionPolicy(patch, prev)
  await host.sql.execute(
    `INSERT INTO workspace_permission_policies (workspace_id, policy_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
    [workspaceId, JSON.stringify(next), now],
  )
  host.authorization.invalidate(workspaceId, '/agents')
  setBounded(host.permissionPolicyCache, workspaceId, next, HOT_CACHE_MAX_ENTRIES)
  host.recordActivity({
    workspaceId,
    actorId,
    category: 'access',
    action: 'workspace.permissions.update',
    detail: `更新空间权限设置（外部分享：${next.allowExternalShare ? '开' : '关'}，代理可编辑：${isPolicyAgentEditShareAllowed(next) ? '开' : '关'}）`,
  })
  return {
    workspaceId,
    policy: next,
    canEdit: true,
  }
}

export async function isSuperAdminAsync(host: StoreCoreCacheHost, accountId?: string | null): Promise<boolean> {
  const accId = accountId || currentAccountId()
  if (!accId) return false
  const basic = await getAccountBasicAsync(host, accId)
  return String(basic?.email ?? '').trim().toLowerCase() === superAdminEmail()
}

export async function stateValueAsync(host: StoreCoreCacheHost, key: string): Promise<string | null> {
  if (host.stateValueCache.has(key)) {
    host.stateValueCacheHits += 1
    return host.stateValueCache.get(key) ?? null
  }
  host.stateValueCacheMisses += 1
  const row = await host.sql.queryOne<{ value?: string }>('SELECT value FROM collab_state WHERE key = ?', [key])
  const value = row?.value || null
  setBounded(host.stateValueCache, key, value, HOT_CACHE_MAX_ENTRIES)
  return value
}

export async function writeStateAsync(
  host: StoreCoreCacheHost,
  key: string,
  value: string,
  tx?: SqlTx,
): Promise<void> {
  const conn = tx ?? host.sql
  await conn.execute(
    `INSERT INTO collab_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, value],
  )
  setBounded(host.stateValueCache, key, value || null, HOT_CACHE_MAX_ENTRIES)
}

export async function deleteStateAsync(host: StoreCoreCacheHost, key: string, tx?: SqlTx): Promise<void> {
  const conn = tx ?? host.sql
  await conn.execute('DELETE FROM collab_state WHERE key = ?', [key])
  host.stateValueCache.delete(key)
}

export async function activeWorkspaceIdAsync(host: StoreCoreCacheHost): Promise<string | null> {
  const requested = currentRequestWorkspaceId()
  const caller = currentAccountId()
  if (requested) {
    if (caller && !(await isMemberAsync(host, caller, requested))) return null
    return requested
  }
  if (!getRuntimePolicy().allowImplicitActiveWorkspace) {
    return caller ? accountActiveWorkspaceAsync(host, caller) : null
  }
  if (caller) return accountActiveWorkspaceAsync(host, caller)
  return stateValueAsync(host, 'active')
}

export async function setActiveAsync(
  host: StoreCoreCacheHost,
  actorId: string,
  workspaceId: string,
): Promise<string> {
  await requireMemberAsync(host, actorId, workspaceId)
  await rememberActiveAsync(host, actorId, workspaceId)
  return workspaceId
}

export async function accountActiveWorkspaceAsync(
  host: StoreCoreCacheHost,
  accountId: string,
): Promise<string | null> {
  const cleanId = String(accountId ?? '').trim()
  if (!cleanId) return null
  if (host.accountActiveWorkspaceCache.has(cleanId)) {
    host.accountActiveWorkspaceCacheHits += 1
    return host.accountActiveWorkspaceCache.get(cleanId) ?? null
  }
  host.accountActiveWorkspaceCacheMisses += 1
  const row = await host.sql.queryOne<{ active_workspace_id?: string }>(
    'SELECT active_workspace_id FROM accounts WHERE id = ?',
    [cleanId],
  )
  const value = row?.active_workspace_id || null
  setBounded(host.accountActiveWorkspaceCache, cleanId, value, HOT_CACHE_MAX_ENTRIES)
  return value
}

export async function getWorkspaceOwnerIdAsync(
  host: StoreCoreCacheHost,
  workspaceId: string,
): Promise<string | null> {
  const wsId = String(workspaceId ?? '').trim()
  if (!wsId) return null
  if (host.workspaceOwnerCache.has(wsId)) {
    host.workspaceOwnerCacheHits += 1
    return host.workspaceOwnerCache.get(wsId) ?? null
  }
  host.workspaceOwnerCacheMisses += 1
  const row = await host.sql.queryOne<{ owner_id?: string | null }>(
    'SELECT owner_id FROM workspaces WHERE id = ?',
    [wsId],
  )
  const ownerId = row ? String(row.owner_id ?? '') : null
  setBounded(host.workspaceOwnerCache, wsId, ownerId, HOT_CACHE_MAX_ENTRIES)
  return ownerId
}

export async function rememberActiveAsync(
  host: StoreCoreCacheHost,
  accountId: string,
  workspaceId: string,
  tx?: SqlTx,
): Promise<void> {
  const conn = tx ?? host.sql
  await conn.execute('UPDATE accounts SET active_workspace_id = ? WHERE id = ?', [workspaceId, accountId])
  setBounded(host.accountActiveWorkspaceCache, accountId, workspaceId || null, HOT_CACHE_MAX_ENTRIES)
  const caller = currentAccountId()
  if (!caller || caller === accountId) await writeStateAsync(host, 'active', workspaceId, tx)
}

/** Pure in-memory peek of the active workspace ID from request context or warm caches (never touches SQL). */
export function peekActiveWorkspaceId(host: StoreCoreCacheHost): string | null {
  const requested = currentRequestWorkspaceId()
  if (requested) return requested
  const caller = currentAccountId()
  if (caller) {
    const cached = host.accountActiveWorkspaceCache.get(caller)
    if (cached) return cached
    if (!getRuntimePolicy().allowImplicitActiveWorkspace) return null
  } else if (!getRuntimePolicy().allowImplicitActiveWorkspace) {
    return null
  }
  return host.stateValueCache.get('active') ?? null
}

export async function membershipAsync(host: StoreCoreCacheHost) {
  const active = await activeWorkspaceIdAsync(host)
  const home = await stateValueAsync(host, 'home')
  const strict = Boolean(currentAccountId())

  let mine: Set<string>
  if (!active) {
    mine = new Set<string>()
  } else {
    const cachedMine = host.membershipMineCache.get(active)
    if (cachedMine) {
      mine = cachedMine
    } else {
      const rows = await host.sql.query<{ collection: string; record_id: string }>(
        'SELECT collection, record_id FROM resource_policies WHERE workspace_id = ?',
        [active],
      )
      mine = new Set<string>()
      for (const row of rows) {
        mine.add(`${row.collection}\t${row.record_id}`)
      }
      setBounded(host.membershipMineCache, active, mine, HOT_CACHE_MAX_ENTRIES)
    }
  }

  let any: Set<string>
  if (strict || active !== home) {
    any = mine
  } else if (host.membershipAnyCache) {
    any = host.membershipAnyCache
  } else {
    const rows = await host.sql.query<{ collection: string; record_id: string }>(
      'SELECT collection, record_id FROM resource_policies',
    )
    any = new Set<string>()
    for (const row of rows) {
      any.add(`${row.collection}\t${row.record_id}`)
    }
    host.membershipAnyCache = any
  }

  return { active, home, mine, any, strict }
}
