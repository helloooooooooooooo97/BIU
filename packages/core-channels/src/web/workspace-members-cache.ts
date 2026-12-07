import { useEffect, useSyncExternalStore } from 'react'
import { apiFetch } from '@biu/web-client/api-client'
import { onAppEvents } from '@biu/web-client/app-events'
import { KeyedSingleflight, registerWorkspaceCache } from '@biu/web-client/cache'

export type CachedWorkspaceMember = {
  id: string
  name: string
  email?: string
  avatar?: string
  status?: string
  online: boolean
}

type WorkspaceMembersSnapshot = {
  members: CachedWorkspaceMember[]
  byId: Map<string, CachedWorkspaceMember>
  loaded: boolean
}

const EMPTY_SNAPSHOT: WorkspaceMembersSnapshot = {
  members: [],
  byId: new Map(),
  loaded: false,
}

const CACHE_TTL_MS = 15_000

let snapshot: WorkspaceMembersSnapshot = EMPTY_SNAPSHOT
let fetchedAt = 0
let eventsBound = false
const listeners = new Set<() => void>()
const singleflight = new KeyedSingleflight<string, WorkspaceMembersSnapshot>()

function emit() {
  for (const fn of listeners) fn()
}

export function resetWorkspaceMembersCache() {
  singleflight.clear()
  fetchedAt = 0
  snapshot = EMPTY_SNAPSHOT
  emit()
}

registerWorkspaceCache('core-channels-workspace-members', resetWorkspaceMembersCache)

function ensureEventsBound() {
  if (eventsBound || typeof window === 'undefined') return
  eventsBound = true
  onAppEvents(['biu:account-token', 'biu:workspace-profile'], () => {
    fetchedAt = 0
    void refreshWorkspaceMembers({ force: true })
  })
}

export async function refreshWorkspaceMembers(opts?: { force?: boolean }): Promise<WorkspaceMembersSnapshot> {
  ensureEventsBound()
  const now = Date.now()
  if (!opts?.force && snapshot.loaded && now - fetchedAt < CACHE_TTL_MS) {
    return snapshot
  }
  if (opts?.force) singleflight.delete('members')
  return singleflight.run(
    'members',
    async () => {
      try {
        const params = new URLSearchParams({
          path: '/workspace-members',
          limit: '500',
          columns: 'title,email,avatar,status',
        })
        const res = await apiFetch(`/api/db/list?${params.toString()}`)
        if (!res.ok) return snapshot
        const body = (await res.json().catch(() => null)) as { items?: Array<Record<string, unknown>> } | null
        const rows = Array.isArray(body?.items) ? body.items : []
        const members: CachedWorkspaceMember[] = []
        const byId = new Map<string, CachedWorkspaceMember>()
        for (const row of rows) {
          const id = String(row?.id ?? '').trim()
          if (!id) continue
          const avatar = typeof row.avatar === 'string' ? row.avatar.trim() : ''
          const email = typeof row.email === 'string' ? row.email.trim() : ''
          const name = String(row.title ?? row.name ?? email ?? id.slice(0, 8)).trim()
          const status = typeof row.status === 'string' ? row.status : undefined
          const item: CachedWorkspaceMember = {
            id,
            name,
            ...(email ? { email } : {}),
            ...(avatar ? { avatar } : {}),
            ...(status ? { status } : {}),
            online: status === 'online',
          }
          members.push(item)
          byId.set(id, item)
        }
        snapshot = { members, byId, loaded: true }
        fetchedAt = Date.now()
        emit()
        return snapshot
      } catch {
        return snapshot
      }
    },
    { holdMs: 400 },
  )
}

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function getSnapshot() {
  return snapshot
}

export function useSharedWorkspaceMembers(): WorkspaceMembersSnapshot {
  const current = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_SNAPSHOT)
  useEffect(() => {
    void refreshWorkspaceMembers()
  }, [])
  return current
}
