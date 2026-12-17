import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { StoreCore } from '../store-core.ts'
import { CollabError } from '../store-types.ts'
import type { StarredRecordItem, StarredViewItem, WorkspacePrefsPatch } from './types.ts'

function prefsKey(workspaceId: string, actorId: string): string {
  return `prefs:${workspaceId}:${actorId}`
}

function sanitizeStarredViews(raw: unknown): StarredViewItem[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: StarredViewItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const path = String(rec.path ?? '').trim()
    const viewId = String(rec.viewId ?? '').trim()
    const name = String(rec.name ?? '').trim().slice(0, 80)
    if (!path || !viewId) continue
    const key = `${path}\0${viewId}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(name ? { path, viewId, name } : { path, viewId })
  }
  return out
}

function sanitizeStarredRecords(raw: unknown): StarredRecordItem[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: StarredRecordItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const path = String(rec.path ?? '').trim()
    const recordId = String(rec.recordId ?? '').trim()
    const label = String(rec.label ?? '').trim().slice(0, 120)
    const emoji = String(rec.emoji ?? '').trim().slice(0, 16)
    if (!path || !recordId) continue
    const key = `${path}\0${recordId}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ path, recordId, ...(label ? { label } : {}), ...(emoji ? { emoji } : {}) })
  }
  return out
}

function sanitizePinnedAgents(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const cleanId = String(item ?? '').trim()
    if (!cleanId || seen.has(cleanId)) continue
    seen.add(cleanId)
    out.push(cleanId)
  }
  return out
}

function sanitizeViewOrder(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string[]> = {}
  let tableCount = 0
  for (const [rawPath, rawIds] of Object.entries(raw as Record<string, unknown>)) {
    if (tableCount >= 128) break
    const path = String(rawPath ?? '').trim()
    if (!path || !Array.isArray(rawIds)) continue
    const seen = new Set<string>()
    const ids: string[] = []
    for (const item of rawIds) {
      const cleanId = String(item ?? '').trim()
      if (!cleanId || seen.has(cleanId)) continue
      seen.add(cleanId)
      ids.push(cleanId)
      if (ids.length >= 200) break
    }
    if (ids.length > 0) {
      out[path] = ids
      tableCount += 1
    }
  }
  return out
}

function sanitizeTheme(value: unknown): 'light' | 'dark' | undefined {
  return value === 'dark' || value === 'light' ? value : undefined
}

function sanitizeAccent(value: unknown): 'blue' | 'purple' | 'green' | 'orange' | 'pink' | 'red' | undefined {
  return value === 'blue' ||
    value === 'purple' ||
    value === 'green' ||
    value === 'orange' ||
    value === 'pink' ||
    value === 'red'
    ? value
    : undefined
}

export async function workspaceProfileAsync(core: StoreCore, actorId: string) {
  const workspaceId = await core.activeWorkspaceIdAsync()
  if (!workspaceId) throw new CollabError('没有工作区', 400)
  await core.requireMemberAsync(actorId, workspaceId)
  const entry = await core.getMemberDisplayAsync(workspaceId, actorId)
  if (!entry || !entry.isMember) throw new CollabError('不在这个工作区', 403)
  const email = entry.accountEmail
  const fallbackName = entry.accountName.trim() || email
  return {
    workspaceId,
    accountId: actorId,
    email,
    name: entry.displayName.trim(),
    fallbackName,
    avatar: entry.memberAvatar,
  }
}

export async function workspacePersonAsync(
  core: StoreCore,
  actorId: string,
): Promise<{ accountId: string; workspaceId: string; name: string; avatar?: string } | null> {
  const requested = currentRequestWorkspaceId()
  const workspaceId =
    requested && (await core.isMemberAsync(actorId, requested))
      ? requested
      : await core.accountActiveWorkspaceAsync(actorId)
  if (workspaceId) {
    const entry = await core.getMemberDisplayAsync(workspaceId, actorId)
    if (!entry) return null
    if (entry.isMember) {
      const name = entry.displayName || entry.accountName || entry.accountEmail || '用户'
      const avatar = entry.memberAvatar.trim()
      return { accountId: actorId, workspaceId, name, ...(avatar ? { avatar } : {}) }
    }
    const name = entry.accountName || entry.accountEmail || '用户'
    const avatar = entry.accountAvatar.trim()
    return { accountId: actorId, workspaceId, name, ...(avatar ? { avatar } : {}) }
  }
  const account = await core.getAccountBasicAsync(actorId)
  if (!account) return null
  const name = account.name || account.email || '用户'
  const avatar = account.avatar.trim()
  return { accountId: actorId, workspaceId: workspaceId ?? '', name, ...(avatar ? { avatar } : {}) }
}

export async function publicMemberProfileAsync(
  core: StoreCore,
  workspaceId: string,
  accountId: string,
): Promise<{ accountId: string; name: string; avatar: string } | null> {
  const cleanId = String(accountId ?? '').trim()
  if (!cleanId) return null
  const ws = String(workspaceId ?? '').trim()
  if (ws) {
    const entry = await core.getMemberDisplayAsync(ws, cleanId)
    if (!entry) return null
    if (entry.isMember) {
      const name = (entry.displayName || entry.accountName || entry.accountEmail || '').trim()
      return { accountId: cleanId, name, avatar: entry.memberAvatar.trim() }
    }
    const name = (entry.accountName || entry.accountEmail || '').trim()
    return { accountId: cleanId, name, avatar: entry.accountAvatar.trim() }
  }
  const account = await core.getAccountBasicAsync(cleanId)
  if (!account) return null
  const name = (account.name || account.email || '').trim()
  return { accountId: cleanId, name, avatar: account.avatar.trim() }
}

export async function saveWorkspaceProfileAsync(
  core: StoreCore,
  actorId: string,
  patch: { name?: string; avatar?: string },
) {
  const current = await workspaceProfileAsync(core, actorId)
  const name = patch.name !== undefined ? patch.name.trim().slice(0, 40) : current.name
  let avatar = patch.avatar !== undefined ? patch.avatar.trim() : current.avatar
  if (avatar && !avatar.startsWith('data:image/')) avatar = ''
  if (avatar.length > 240_000) throw new CollabError('头像太大', 400)
  const display = name
  await core.sql.execute(
    `UPDATE workspace_members SET display_name = ?, avatar = ? WHERE workspace_id = ? AND account_id = ?`,
    [display, avatar, current.workspaceId, actorId],
  )
  core.invalidateMemberCache(current.workspaceId, actorId)
  return { ...current, name: display, avatar }
}

export async function workspacePrefsAsync(core: StoreCore, actorId: string, requestedWorkspaceId = '') {
  const workspaceId =
    requestedWorkspaceId.trim() || currentRequestWorkspaceId() || (await core.activeWorkspaceIdAsync())
  if (!workspaceId) throw new CollabError('没有工作区', 400)
  await core.requireMemberAsync(actorId, workspaceId)
  const rawValue = await core.stateValueAsync(prefsKey(workspaceId, actorId))
  const empty = {
    workspaceId,
    starredViews: [] as StarredViewItem[],
    starredRecords: [] as StarredRecordItem[],
    pinnedAgents: [] as string[],
    viewOrder: {} as Record<string, string[]>,
    theme: undefined as 'light' | 'dark' | undefined,
    accent: undefined as 'blue' | 'purple' | 'green' | 'orange' | 'pink' | 'red' | undefined,
    pagePrefs: undefined as Record<string, unknown> | undefined,
  }
  if (!rawValue) return empty
  try {
    const parsed = JSON.parse(rawValue) as Record<string, unknown>
    const theme = sanitizeTheme(parsed.theme)
    const accent = sanitizeAccent(parsed.accent)
    const pagePrefs =
      parsed.pagePrefs && typeof parsed.pagePrefs === 'object' && !Array.isArray(parsed.pagePrefs)
        ? (parsed.pagePrefs as Record<string, unknown>)
        : undefined
    return {
      workspaceId,
      starredViews: sanitizeStarredViews(parsed.starredViews),
      starredRecords: sanitizeStarredRecords(parsed.starredRecords),
      pinnedAgents: sanitizePinnedAgents(parsed.pinnedAgents),
      viewOrder: sanitizeViewOrder(parsed.viewOrder),
      theme,
      accent,
      pagePrefs,
    }
  } catch {
    return empty
  }
}

export async function saveWorkspacePrefsAsync(
  core: StoreCore,
  actorId: string,
  patch: WorkspacePrefsPatch,
  requestedWorkspaceId = '',
) {
  const current = await workspacePrefsAsync(core, actorId, requestedWorkspaceId)
  const theme = sanitizeTheme(patch.theme) ?? current.theme
  const accent = sanitizeAccent(patch.accent) ?? current.accent
  const pagePrefs =
    patch.pagePrefs && typeof patch.pagePrefs === 'object' && !Array.isArray(patch.pagePrefs)
      ? { ...(current.pagePrefs ?? {}), ...(patch.pagePrefs as Record<string, unknown>) }
      : current.pagePrefs
  const viewOrder =
    patch.viewOrder !== undefined
      ? { ...current.viewOrder, ...sanitizeViewOrder(patch.viewOrder) }
      : current.viewOrder
  const next = {
    starredViews: patch.starredViews !== undefined ? sanitizeStarredViews(patch.starredViews) : current.starredViews,
    starredRecords:
      patch.starredRecords !== undefined ? sanitizeStarredRecords(patch.starredRecords) : current.starredRecords,
    pinnedAgents: patch.pinnedAgents !== undefined ? sanitizePinnedAgents(patch.pinnedAgents) : current.pinnedAgents,
    viewOrder,
    ...(theme ? { theme } : {}),
    ...(accent ? { accent } : {}),
    ...(pagePrefs ? { pagePrefs } : {}),
  }
  await core.writeStateAsync(prefsKey(current.workspaceId, actorId), JSON.stringify(next))
  return { workspaceId: current.workspaceId, ...next }
}

export async function setAgentPinnedAsync(
  core: StoreCore,
  actorId: string,
  agentId: string,
  pinned: boolean,
  requestedWorkspaceId = '',
) {
  const cleanId = String(agentId ?? '').trim()
  if (!cleanId) throw new CollabError('需要代理 ID', 400)
  const current = await workspacePrefsAsync(core, actorId, requestedWorkspaceId)
  const nextPinned = pinned
    ? [...current.pinnedAgents.filter((item) => item !== cleanId), cleanId]
    : current.pinnedAgents.filter((item) => item !== cleanId)
  return saveWorkspacePrefsAsync(core, actorId, { pinnedAgents: nextPinned }, current.workspaceId)
}
