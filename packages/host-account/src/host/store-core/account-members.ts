import type { WorkspaceRole } from '../authorization.ts'
import { CollabError } from '../store-types.ts'
import {
  HOT_CACHE_MAX_ENTRIES,
  setBounded,
  type CachedAccountBasic,
  type CachedMemberDisplay,
  type StoreCoreCacheHost,
} from './types.ts'

export async function getAccountBasicAsync(
  host: StoreCoreCacheHost,
  accountId: string,
): Promise<CachedAccountBasic | null> {
  const cleanId = String(accountId ?? '').trim()
  if (!cleanId) return null
  if (host.accountBasicCache.has(cleanId)) {
    host.accountBasicCacheHits += 1
    return host.accountBasicCache.get(cleanId) ?? null
  }
  host.accountBasicCacheMisses += 1
  const row = await host.sql.queryOne<{ id: string; name: string; email: string; avatar: string; created_at: number }>(
    `SELECT id, name, COALESCE(email, '') AS email, COALESCE(avatar, '') AS avatar, created_at
     FROM accounts WHERE id = ?`,
    [cleanId],
  )
  const entry: CachedAccountBasic | null = row
    ? {
        id: row.id,
        name: row.name ?? '',
        email: row.email ?? '',
        avatar: row.avatar ?? '',
        createdAt: Number(row.created_at),
      }
    : null
  setBounded(host.accountBasicCache, cleanId, entry, HOT_CACHE_MAX_ENTRIES)
  return entry
}

export async function getMemberDisplayAsync(
  host: StoreCoreCacheHost,
  workspaceId: string,
  accountId: string,
): Promise<CachedMemberDisplay | null> {
  const wsId = String(workspaceId ?? '').trim()
  const cleanId = String(accountId ?? '').trim()
  if (!cleanId) return null
  if (!wsId) {
    const basic = await getAccountBasicAsync(host, cleanId)
    if (!basic) return null
    return {
      isMember: false,
      displayName: '',
      memberAvatar: '',
      accountName: basic.name,
      accountEmail: basic.email,
      accountAvatar: basic.avatar,
    }
  }
  const key = `${wsId}\0${cleanId}`
  if (host.memberDisplayCache.has(key)) {
    host.memberDisplayCacheHits += 1
    return host.memberDisplayCache.get(key) ?? null
  }
  host.memberDisplayCacheMisses += 1
  if (host.accountBasicCache.has(cleanId) && host.accountBasicCache.get(cleanId) === null) {
    host.accountBasicCacheHits += 1
    setBounded(host.memberDisplayCache, key, null, HOT_CACHE_MAX_ENTRIES)
    return null
  }
  const row = await host.sql.queryOne<{
    account_id: string
    account_name: string | null
    account_email: string | null
    account_avatar: string | null
    created_at: number
    member_account_id: string | null
    display_name: string | null
    member_avatar: string | null
  }>(
    `SELECT a.id AS account_id,
            a.name AS account_name,
            COALESCE(a.email, '') AS account_email,
            COALESCE(a.avatar, '') AS account_avatar,
            a.created_at AS created_at,
            m.account_id AS member_account_id,
            COALESCE(m.display_name, '') AS display_name,
            COALESCE(m.avatar, '') AS member_avatar
     FROM accounts a
     LEFT JOIN workspace_members m ON m.workspace_id = ? AND m.account_id = a.id
     WHERE a.id = ?`,
    [wsId, cleanId],
  )
  if (!row) {
    setBounded(host.accountBasicCache, cleanId, null, HOT_CACHE_MAX_ENTRIES)
    setBounded(host.memberDisplayCache, key, null, HOT_CACHE_MAX_ENTRIES)
    return null
  }
  const basic: CachedAccountBasic = {
    id: row.account_id,
    name: row.account_name ?? '',
    email: row.account_email ?? '',
    avatar: row.account_avatar ?? '',
    createdAt: Number(row.created_at),
  }
  setBounded(host.accountBasicCache, cleanId, basic, HOT_CACHE_MAX_ENTRIES)
  const entry: CachedMemberDisplay = {
    isMember: Boolean(row.member_account_id),
    displayName: row.display_name ?? '',
    memberAvatar: row.member_avatar ?? '',
    accountName: basic.name,
    accountEmail: basic.email,
    accountAvatar: basic.avatar,
  }
  setBounded(host.memberDisplayCache, key, entry, HOT_CACHE_MAX_ENTRIES)
  return entry
}

export async function resolveMemberDisplayAsync(
  host: StoreCoreCacheHost,
  workspaceId: string,
  accountId: string,
): Promise<{ name: string; avatar: string }> {
  const entry = await getMemberDisplayAsync(host, workspaceId, accountId)
  if (!entry) return { name: '未设置', avatar: '' }
  return {
    name: entry.displayName || entry.accountName || entry.accountEmail || '未设置',
    avatar: entry.memberAvatar || entry.accountAvatar || '',
  }
}

export async function isMemberAsync(
  host: StoreCoreCacheHost,
  accountId: string,
  workspaceId: string,
): Promise<boolean> {
  return (await memberRoleAsync(host, accountId, workspaceId)) !== null
}

export async function memberRoleAsync(
  host: StoreCoreCacheHost,
  accountId: string,
  workspaceId: string,
): Promise<WorkspaceRole | null> {
  const key = `${workspaceId}\0${accountId}`
  if (host.memberRoleCache.has(key)) {
    host.memberRoleCacheHits += 1
    return host.memberRoleCache.get(key) ?? null
  }
  host.memberRoleCacheMisses += 1
  const row = await host.sql.queryOne<{ role?: string; member_kind?: string }>(
    'SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?',
    [workspaceId, accountId],
  )
  const role: WorkspaceRole | null =
    row?.role === 'owner' || row?.role === 'admin' || row?.role === 'member' || row?.role === 'viewer'
      ? row.role
      : null
  const kind: 'member' | 'external' | 'guest' =
    row?.member_kind === 'external' || row?.member_kind === 'guest' ? row.member_kind : 'member'
  setBounded(host.memberRoleCache, key, role, HOT_CACHE_MAX_ENTRIES)
  host.authorization.primeMembershipCache(workspaceId, accountId, { role, kind })
  return role
}

export async function memberByIdAsync(host: StoreCoreCacheHost, workspaceId: string, accountId: string) {
  const row = await host.sql.queryOne<{
    id: string
    name: string
    display_name: string
    avatar: string
    email: string
    role: WorkspaceRole
    member_kind: 'member' | 'external' | 'guest'
    created_at: number
  }>(
    `SELECT a.id, COALESCE(NULLIF(m.display_name, ''), NULLIF(a.name, ''), NULLIF(a.email, ''), '未设置') AS name,
            COALESCE(m.display_name, '') AS display_name,
            COALESCE(m.avatar, '') AS avatar,
            COALESCE(a.email, '') AS email,
            m.role, m.member_kind, m.created_at
     FROM workspace_members m
     JOIN accounts a ON a.id = m.account_id
     WHERE m.workspace_id = ? AND m.account_id = ?`,
    [workspaceId, accountId],
  )
  return row ?? null
}

export async function requireAccountAsync(host: StoreCoreCacheHost, accountId: string) {
  const entry = await getAccountBasicAsync(host, accountId)
  if (!entry) throw new CollabError('账号不存在', 404)
  return { id: entry.id, name: entry.name, createdAt: entry.createdAt }
}

export async function requireMemberAsync(host: StoreCoreCacheHost, accountId: string, workspaceId: string) {
  const role = await memberRoleAsync(host, accountId, workspaceId)
  if (!role) throw new CollabError('不是这个工作区的成员', 403)
  return role
}

export async function requireInternalMemberAsync(host: StoreCoreCacheHost, accountId: string, workspaceId: string) {
  const row = await host.sql.queryOne<{ role: string; member_kind?: string }>(
    'SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?',
    [workspaceId, accountId],
  )
  if (!row) throw new CollabError('不是这个工作区的成员', 403)
  if (row.member_kind === 'external' || row.member_kind === 'guest') {
    throw new CollabError('外部协作者无权访问此空间级接口', 403)
  }
  return row.role
}

export async function requireRoleAsync(
  host: StoreCoreCacheHost,
  accountId: string,
  workspaceId: string,
  role: string,
) {
  const actual = await requireMemberAsync(host, accountId, workspaceId)
  if (actual !== role) throw new CollabError('只有所有者可以这样做', 403)
}

export async function requireManagerAsync(host: StoreCoreCacheHost, accountId: string, workspaceId: string) {
  const actual = await requireMemberAsync(host, accountId, workspaceId)
  if (actual !== 'owner' && actual !== 'admin') throw new CollabError('只有所有者或管理员可以这样做', 403)
  return actual
}

export function recordKey(collection: string, recordId: string) {
  const normalized = collection.trim()
  const idPart = recordId.trim()
  if (!normalized.startsWith('/') || normalized.includes('..') || !idPart || idPart.includes('/')) {
    throw new CollabError('记录路径不合法', 400)
  }
  return { collection: normalized, recordId: idPart }
}

export function resolveRecordTarget(collection: string, recordId: string): { collection: string; recordId: string } {
  const col = collection.trim()
  const idPart = recordId.trim()
  if ((col === '/data' || col === '/trash') && idPart.includes('::')) {
    const sep = idPart.indexOf('::')
    const table = idPart.slice(0, sep).trim().replace(/^\/+/, '')
    const source = idPart.slice(sep + 2).trim()
    if (table && source) return { collection: `/${table}`, recordId: source }
  }
  return { collection: col, recordId: idPart }
}
