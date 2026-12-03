import { useEffect, useState } from 'react'
import { apiFetch } from '@biu/biu-ui/api-client'
import { onAppEvents } from '@biu/biu-ui/app-events'
import { TIME_BUCKET_ORDER, timeBucketForTimestamp } from '@biu/biu-ui/sidebar-filter-menu'
import {
  buildSidebarSections,
  compareSessionRows,
  folderNameFromPath,
  sessionActivityAt,
  type SessionListItem,
  type SessionSidebarGroup,
  type SidebarSection,
} from '@biu/web-session-view'

export type ChatMemberInfo = { id: string; name: string; avatar?: string }
export type AgentSubView = '' | 'trajectory'

export type AgentSidebarPrefs = {
  groupBy: string
  orderBy: string
  status: string
  starred: string
  showTime: boolean
}

export function setMoveDragPayload(dt: DataTransfer | null | undefined, paneId: string) {
  if (!dt) return
  try {
    dt.setData('text/plain', paneId)
    dt.effectAllowed = 'move'
  } catch {
    /* ignore */
  }
}

export function resolveSidebarGroupProjectPath(
  group: Pick<SessionSidebarGroup, 'kind' | 'label' | 'path'>,
  isCloudSpace: boolean,
): string | undefined {
  if (group.kind === 'ungrouped') return undefined
  const raw = group.path?.trim()
  if (!raw) return undefined
  if (!isCloudSpace) return raw
  if (raw === '/workspace' || raw.startsWith('/workspace/')) return raw
  // 云端空间里若历史分组还带着宿主机路径（如 /Users/.../hello），自动落到个人隔离目录 /workspace/<folder>
  const name = (group.label || folderNameFromPath(raw))
    .trim()
    .replace(/[/\\:\0\x00-\x1f]/g, '')
    .replace(/^\.+/, '')
    .slice(0, 100)
  return name ? `/workspace/${name}` : '/workspace'
}

export function useCloudSessionCreators(isCloud: boolean) {
  const [myAccountId, setMyAccountId] = useState('')
  const [membersById, setMembersById] = useState<Map<string, ChatMemberInfo>>(() => new Map())

  useEffect(() => {
    if (!isCloud) {
      setMyAccountId('')
      setMembersById(new Map())
      return
    }
    let cancelled = false
    const load = () => {
      const params = new URLSearchParams({
        path: '/workspace-members',
        limit: '500',
        columns: 'title,email,avatar',
      })
      void Promise.all([
        apiFetch('/api/account/workspace-profile').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        apiFetch('/api/account/me').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        apiFetch(`/api/db/list?${params.toString()}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]).then(([wp, me, listed]) => {
        if (cancelled) return
        setMyAccountId(String((wp as { accountId?: string } | null)?.accountId ?? (me as { id?: string } | null)?.id ?? '').trim())
        const map = new Map<string, ChatMemberInfo>()
        const rows = Array.isArray((listed as { items?: unknown[] } | null)?.items)
          ? ((listed as { items: Array<Record<string, unknown>> }).items)
          : []
        for (const item of rows) {
          const id = String(item?.id ?? '').trim()
          if (!id) continue
          const name =
            String(item.title ?? '').trim() ||
            String(item.name ?? '').trim() ||
            String(item.email ?? '').trim() ||
            id.slice(0, 8)
          const avatar = typeof item.avatar === 'string' ? item.avatar.trim() : ''
          map.set(id, { id, name, ...(avatar ? { avatar } : {}) })
        }
        setMembersById(map)
      })
    }
    load()
    const off = onAppEvents(['biu:account-token', 'biu:workspace-profile'], load)
    return () => {
      cancelled = true
      off()
    }
  }, [isCloud])

  return { myAccountId, membersById }
}

export function formatSessionTime(ts?: number, now = Date.now()): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  const cur = new Date(now)
  const pad = (n: number) => String(n).padStart(2, '0')
  if (
    d.getFullYear() === cur.getFullYear() &&
    d.getMonth() === cur.getMonth() &&
    d.getDate() === cur.getDate()
  ) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  const yest = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() - 1)
  if (
    d.getFullYear() === yest.getFullYear() &&
    d.getMonth() === yest.getMonth() &&
    d.getDate() === yest.getDate()
  ) {
    return '昨天'
  }
  if (d.getFullYear() === cur.getFullYear()) return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`
}

export function filterSessionsByPrefs(
  sessions: SessionListItem[],
  busySessions: Record<string, true>,
  prefs: Pick<AgentSidebarPrefs, 'orderBy' | 'starred' | 'status'>,
): SessionListItem[] {
  const filtered = sessions.filter((item) => {
    if (prefs.status === 'busy' && !busySessions[item.id]) return false
    if (prefs.status === 'idle' && busySessions[item.id]) return false
    if (prefs.starred === 'starred' && !item.pinned) return false
    return true
  })
  if (prefs.orderBy === 'name') {
    return [...filtered].sort(
      (a, b) => a.title.localeCompare(b.title, 'zh-CN') || sessionActivityAt(b) - sessionActivityAt(a),
    )
  }
  return filtered
}

export function groupSessionsForSidebar(
  filteredSessions: SessionListItem[],
  prefs: Pick<AgentSidebarPrefs, 'groupBy' | 'orderBy'>,
): SidebarSection[] {
  const base = buildSidebarSections(filteredSessions)
  const sortRows = (rows: SessionListItem[]) =>
    prefs.orderBy === 'name'
      ? [...rows].sort((a, b) => a.title.localeCompare(b.title, 'zh-CN') || a.id.localeCompare(b.id))
      : [...rows].sort(compareSessionRows)
  if (prefs.groupBy === 'project') {
    if (prefs.orderBy === 'name') {
      return base.map((sec) => ({
        ...sec,
        ...(sec.sessions ? { sessions: sortRows(sec.sessions) } : {}),
        ...(sec.groups
          ? { groups: sec.groups.map((g) => ({ ...g, sessions: sortRows(g.sessions) })) }
          : {}),
      }))
    }
    return base
  }
  const out: SidebarSection[] = []
  const pinnedSec = base.find((sec) => sec.kind === 'pinned')
  if (pinnedSec) {
    out.push({ ...pinnedSec, sessions: sortRows(pinnedSec.sessions ?? []) })
  }
  if (prefs.groupBy === 'none') {
    out.push({ kind: 'project', label: '代理', sessions: sortRows(filteredSessions) })
    return out
  }
  const now = Date.now()
  const bucketMap = new Map<string, SessionListItem[]>()
  for (const item of filteredSessions) {
    const bucket = timeBucketForTimestamp(sessionActivityAt(item), now)
    const list = bucketMap.get(bucket) ?? []
    list.push(item)
    bucketMap.set(bucket, list)
  }
  const groups: SessionSidebarGroup[] = TIME_BUCKET_ORDER.flatMap(({ key, label }) => {
    const rows = bucketMap.get(key)
    if (!rows?.length) return []
    const sorted = sortRows(rows)
    return [
      {
        key: `time:${key}`,
        label,
        sessions: sorted,
        updatedAt: sorted.reduce((max, item) => Math.max(max, sessionActivityAt(item)), 0),
        kind: 'ungrouped' as const,
      },
    ]
  })
  out.push({ kind: 'project', label: '代理', groups })
  return out
}

export function flattenRailSessions(sections: SidebarSection[]): SessionListItem[] {
  const seen = new Set<string>()
  const flat: SessionListItem[] = []
  for (const section of sections) {
    if (section.sessions) {
      for (const item of section.sessions) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        flat.push(item)
      }
    }
    if (section.groups) {
      for (const group of section.groups) {
        for (const item of group.sessions) {
          if (seen.has(item.id)) continue
          seen.add(item.id)
          flat.push(item)
        }
      }
    }
  }
  return flat
}
