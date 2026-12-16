import { PRESENCE_STALE_MS, type PresenceRow } from '../store-types.ts'
import {
  MAX_PRESENCE_PER_WORKSPACE,
  MAX_PRESENCE_WORKSPACES,
  type StoreCoreCacheHost,
} from './types.ts'
import { requireAccountAsync, requireMemberAsync, resolveMemberDisplayAsync } from './account-members.ts'

export function getPresenceCacheStats(host: StoreCoreCacheHost): { size: number; maxSize: number } {
  let entries = 0
  for (const map of host.presenceByWorkspace.values()) entries += map.size
  return {
    size: entries,
    maxSize: MAX_PRESENCE_WORKSPACES * MAX_PRESENCE_PER_WORKSPACE,
  }
}

export function clearMemberPresence(host: StoreCoreCacheHost, workspaceId: string, accountId: string) {
  host.presenceByWorkspace.get(workspaceId)?.delete(accountId)
}

function pruneStalePresence(host: StoreCoreCacheHost, now: number) {
  const cutoff = now - PRESENCE_STALE_MS
  for (const [wsId, wsPresence] of host.presenceByWorkspace) {
    for (const [accId, entry] of wsPresence) {
      if (entry.seenAt < cutoff) wsPresence.delete(accId)
    }
    if (wsPresence.size === 0) host.presenceByWorkspace.delete(wsId)
  }
}

export async function pulseAsync(
  host: StoreCoreCacheHost,
  actorId: string,
  workspaceId: string,
  collection = '',
  recordId = '',
  now = Date.now(),
): Promise<PresenceRow> {
  await requireMemberAsync(host, actorId, workspaceId)
  await requireAccountAsync(host, actorId)
  let wsPresence = host.presenceByWorkspace.get(workspaceId)
  if (!wsPresence) {
    if (host.presenceByWorkspace.size >= MAX_PRESENCE_WORKSPACES) {
      pruneStalePresence(host, now)
      while (host.presenceByWorkspace.size >= MAX_PRESENCE_WORKSPACES) {
        const oldestWs = host.presenceByWorkspace.keys().next().value
        if (oldestWs === undefined) break
        host.presenceByWorkspace.delete(oldestWs)
      }
    }
    wsPresence = new Map()
    host.presenceByWorkspace.set(workspaceId, wsPresence)
  } else {
    host.presenceByWorkspace.delete(workspaceId)
    host.presenceByWorkspace.set(workspaceId, wsPresence)
  }
  if (wsPresence.has(actorId)) {
    wsPresence.delete(actorId)
  } else if (wsPresence.size >= MAX_PRESENCE_PER_WORKSPACE) {
    const cutoff = now - PRESENCE_STALE_MS
    for (const [accId, entry] of wsPresence) {
      if (entry.seenAt < cutoff) wsPresence.delete(accId)
    }
    while (wsPresence.size >= MAX_PRESENCE_PER_WORKSPACE) {
      const oldestAcc = wsPresence.keys().next().value
      if (oldestAcc === undefined) break
      wsPresence.delete(oldestAcc)
    }
  }
  wsPresence.set(actorId, {
    accountId: actorId,
    collection,
    recordId,
    seenAt: now,
  })
  const display = await resolveMemberDisplayAsync(host, workspaceId, actorId)
  return {
    workspaceId,
    accountId: actorId,
    name: display.name,
    avatar: display.avatar,
    collection,
    recordId,
    seenAt: now,
  }
}

export async function presenceAsync(
  host: StoreCoreCacheHost,
  actorId: string,
  workspaceId: string,
  now = Date.now(),
  filter?: { collection?: string; recordId?: string },
): Promise<PresenceRow[]> {
  await requireMemberAsync(host, actorId, workspaceId)
  const wsPresence = host.presenceByWorkspace.get(workspaceId)
  if (!wsPresence || wsPresence.size === 0) return []
  const cutoff = now - PRESENCE_STALE_MS
  const filterCollection = filter?.collection?.trim() ?? ''
  const filterRecordId = filter?.recordId?.trim() ?? ''
  const rows: PresenceRow[] = []
  for (const [accountId, entry] of wsPresence) {
    if (entry.seenAt < cutoff) {
      wsPresence.delete(accountId)
      continue
    }
    if (filterCollection) {
      if (entry.collection !== filterCollection) continue
      if (filterRecordId && entry.recordId !== filterRecordId) continue
    }
    const display = await resolveMemberDisplayAsync(host, workspaceId, accountId)
    rows.push({
      workspaceId,
      accountId,
      name: display.name,
      avatar: display.avatar,
      collection: entry.collection,
      recordId: entry.recordId,
      seenAt: entry.seenAt,
    })
  }
  if (wsPresence.size === 0) host.presenceByWorkspace.delete(workspaceId)
  rows.sort((a, b) => b.seenAt - a.seenAt)
  return rows
}
