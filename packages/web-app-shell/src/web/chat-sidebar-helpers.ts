import { useEffect, useState, useSyncExternalStore } from 'react'
import { getLocale, t } from '@biu/public-i18n'
import { apiFetch } from '@biu/web-client/api-client'
import { onAppEvents } from '@biu/web-client/app-events'
import { readStorageString, removeStorageKey } from '@biu/web-client/client-storage'
import { hydrateWorkspaceProfile } from '@biu/web-client/workspace-profile'
import { TIME_BUCKET_ORDER, timeBucketForTimestamp } from '@biu/biu-ui/sidebar-filter-menu'
import './locales/index.ts'
import { getAccountMe, readAccountToken } from './shell-account-api.ts'
import {
  buildSidebarSections,
  compareSessionRows,
  filterSidebarSessions,
  folderNameFromPath,
  sessionActivityAt,
  type AgentActivityState,
  type SessionListItem,
  type SessionRaceGroup,
  type SessionSidebarGroup,
  type SessionWorktreeGroup,
  type SidebarSection,
  type SidebarSessionQuickFilter,
} from '@biu/web-session-view'

export const LEGACY_NAV_PINNED_AGENTS_STORAGE_KEY = 'biu.sidebar.navPinnedAgents'

/**
 * 一次性读取并清理历史「固定到导航」本地存储，用于平滑迁移为统一的代理 `pinned` 状态。
 */
export function consumeLegacyNavPinnedAgentIds(): string[] {
  const raw = readStorageString(LEGACY_NAV_PINNED_AGENTS_STORAGE_KEY, {
    area: 'local',
    scope: 'workspace',
  })
  if (!raw) return []
  removeStorageKey(LEGACY_NAV_PINNED_AGENTS_STORAGE_KEY, {
    area: 'local',
    scope: 'workspace',
  })
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of parsed) {
      if (typeof item !== 'string') continue
      const id = item.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
    return out
  } catch {
    return []
  }
}

export type ChatMemberInfo = { id: string; name: string; avatar?: string }

export type AgentSidebarPrefs = {
  groupBy: string
  orderBy: string
  status: string
  starred: string
  showTime: boolean
  showTreeGuides: boolean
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
        hydrateWorkspaceProfile().catch(() => null),
        getAccountMe(readAccountToken()).catch(() => null),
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

export {
  formatCompactRelativeTime as formatSessionTime,
  formatFullDateTime as formatSessionFullTime,
} from '@biu/biu-ui/time-format'

const MINUTE_TICK_MS = 60_000
const minuteTickListeners = new Set<() => void>()
let minuteTickNow = Date.now()
let minuteTickTimer: ReturnType<typeof setInterval> | null = null
let minuteTickVisibilityBound = false

function emitMinuteTick() {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
  minuteTickNow = Date.now()
  for (const listener of minuteTickListeners) listener()
}

function startMinuteTicker() {
  if (minuteTickTimer !== null) return
  minuteTickNow = Date.now()
  minuteTickTimer = setInterval(emitMinuteTick, MINUTE_TICK_MS)
  if (typeof document !== 'undefined' && !minuteTickVisibilityBound) {
    minuteTickVisibilityBound = true
    document.addEventListener('visibilitychange', emitMinuteTick)
  }
}

function stopMinuteTicker() {
  if (minuteTickTimer !== null) {
    clearInterval(minuteTickTimer)
    minuteTickTimer = null
  }
  if (typeof document !== 'undefined' && minuteTickVisibilityBound) {
    minuteTickVisibilityBound = false
    document.removeEventListener('visibilitychange', emitMinuteTick)
  }
}

function subscribeMinuteTick(listener: () => void): () => void {
  minuteTickListeners.add(listener)
  startMinuteTicker()
  return () => {
    minuteTickListeners.delete(listener)
    if (minuteTickListeners.size === 0) stopMinuteTicker()
  }
}

function getMinuteTickSnapshot(): number {
  return minuteTickListeners.size > 0 ? minuteTickNow : Date.now()
}

const noopMinuteTickSubscribe = () => () => {}
const returnZero = () => 0

/** 共享分钟级 ticker：仅在存在挂载订阅者且页面可见时触发更新，避免高频重渲染。 */
export function useMinuteTick(enabled = true): number {
  return useSyncExternalStore(
    enabled ? subscribeMinuteTick : noopMinuteTickSubscribe,
    enabled ? getMinuteTickSnapshot : returnZero,
    returnZero,
  )
}

export function filterSessionsByPrefs(
  sessions: SessionListItem[],
  agentStates: Record<string, AgentActivityState>,
  prefs: Pick<AgentSidebarPrefs, 'orderBy' | 'starred' | 'status'>,
  quickFilter: SidebarSessionQuickFilter = 'all',
  opts?: { preservePinned?: boolean },
): SessionListItem[] {
  const filtered = filterSidebarSessions(sessions, agentStates, {
    status: prefs.status,
    starred: prefs.starred,
    quickFilter,
    preservePinned: opts?.preservePinned,
  })
  if (prefs.orderBy === 'name') {
    const loc = getLocale()
    return [...filtered].sort(
      (a, b) =>
        Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
        a.title.localeCompare(b.title, loc) ||
        sessionActivityAt(b) - sessionActivityAt(a),
    )
  }
  return filtered
}

export function groupSessionsForSidebar(
  filteredSessions: SessionListItem[],
  prefs: Pick<AgentSidebarPrefs, 'groupBy' | 'orderBy'>,
  starredShortcutSessions?: SessionListItem[],
): SidebarSection[] {
  const loc = getLocale()
  const sortRows = (rows: SessionListItem[]) =>
    prefs.orderBy === 'name'
      ? [...rows].sort(
          (a, b) =>
            Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
            a.title.localeCompare(b.title, loc) ||
            a.id.localeCompare(b.id),
        )
      : [...rows].sort(compareSessionRows)
  const sortWorktreesByName = (worktrees: SessionWorktreeGroup[]): SessionWorktreeGroup[] =>
    [...worktrees]
      .map((wt) => ({
        ...wt,
        sessions: sortRows(wt.sessions),
      }))
      .sort((a, b) => a.label.localeCompare(b.label, loc) || a.path.localeCompare(b.path))
  const sortRacesByName = (races: SessionRaceGroup[]): SessionRaceGroup[] =>
    [...races]
      .map((race) => ({
        ...race,
        worktrees: sortWorktreesByName(race.worktrees),
      }))
      .sort((a, b) => a.label.localeCompare(b.label, loc))
  const sortWorktreeRecordByName = (
    record: Record<string, SessionWorktreeGroup[]>,
  ): Record<string, SessionWorktreeGroup[]> => {
    const out: Record<string, SessionWorktreeGroup[]> = {}
    for (const [parentId, list] of Object.entries(record)) {
      out[parentId] = sortWorktreesByName(list)
    }
    return out
  }
  const sortRaceRecordByName = (
    record: Record<string, SessionRaceGroup[]>,
  ): Record<string, SessionRaceGroup[]> => {
    const out: Record<string, SessionRaceGroup[]> = {}
    for (const [parentId, list] of Object.entries(record)) {
      out[parentId] = sortRacesByName(list)
    }
    return out
  }

  if (prefs.groupBy === 'project') {
    const base = buildSidebarSections(
      filteredSessions,
      starredShortcutSessions !== undefined ? { starredSessions: starredShortcutSessions } : undefined,
    )
    if (prefs.orderBy === 'name') {
      return base.map((sec) => ({
        ...sec,
        ...(sec.sessions ? { sessions: sortRows(sec.sessions) } : {}),
        ...(sec.groups
          ? {
              groups: sec.groups.map((g) => ({
                ...g,
                sessions: sortRows(g.sessions),
                ...(g.races ? { races: sortRacesByName(g.races) } : {}),
                ...(g.worktrees ? { worktrees: sortWorktreesByName(g.worktrees) } : {}),
                ...(g.spawnedRacesByParent
                  ? { spawnedRacesByParent: sortRaceRecordByName(g.spawnedRacesByParent) }
                  : {}),
                ...(g.spawnedWorktreesByParent
                  ? { spawnedWorktreesByParent: sortWorktreeRecordByName(g.spawnedWorktreesByParent) }
                  : {}),
              })),
            }
          : {}),
      }))
    }
    return base
  }
  if (prefs.groupBy === 'none') {
    return [{ kind: 'project', label: t('shell:sidebar.agents'), sessions: sortRows(filteredSessions) }]
  }
  const starredShortcuts = sortRows(
    starredShortcutSessions ?? filteredSessions.filter((item) => Boolean(item.pinned)),
  )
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
  return [
    {
      kind: 'project',
      label: t('shell:sidebar.agents'),
      ...(starredShortcuts.length > 0 ? { sessions: starredShortcuts } : {}),
      groups,
    },
  ]
}

export function flattenRailSessions(sections: SidebarSection[]): SessionListItem[] {
  const seen = new Set<string>()
  const flat: SessionListItem[] = []
  const pushUnique = (item: SessionListItem) => {
    if (seen.has(item.id)) return
    seen.add(item.id)
    flat.push(item)
  }
  const pushWorktree = (wt: SessionWorktreeGroup) => {
    for (const item of wt.sessions) pushUnique(item)
    if (wt.pipeline) {
      for (const step of wt.pipeline.steps) pushUnique(step.session)
    }
    if (wt.pipelineLoop) {
      for (const iter of wt.pipelineLoop.iterations) {
        for (const step of iter.steps) pushUnique(step.session)
      }
    }
  }
  const pushRace = (race: SessionRaceGroup) => {
    for (const wt of race.worktrees) pushWorktree(wt)
  }
  for (const section of sections) {
    if (section.sessions) {
      for (const item of section.sessions) pushUnique(item)
    }
    if (section.groups) {
      for (const group of section.groups) {
        for (const item of group.sessions) pushUnique(item)
        if (group.races) {
          for (const race of group.races) pushRace(race)
        }
        if (group.worktrees) {
          for (const wt of group.worktrees) pushWorktree(wt)
        }
        if (group.spawnedRacesByParent) {
          for (const races of Object.values(group.spawnedRacesByParent)) {
            for (const race of races) pushRace(race)
          }
        }
        if (group.spawnedWorktreesByParent) {
          for (const worktrees of Object.values(group.spawnedWorktreesByParent)) {
            for (const wt of worktrees) pushWorktree(wt)
          }
        }
      }
    }
  }
  return flat
}
