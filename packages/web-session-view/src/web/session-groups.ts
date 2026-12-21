import { t } from '@biu/public-i18n'
import { SESSION_VIEW_I18N_NS, ensureSessionViewLocales } from './locales/index.ts'
import type { SessionListItem } from './index.ts'

ensureSessionViewLocales()

export const UNGROUPED_PROJECT_KEY = '__ungrouped__'

export type SidebarGroupKind = 'project' | 'ungrouped'

export interface SessionWorktreeGroup {
  /** Collapse-store key (`worktree:<repoKey>:<worktreePath>`), disjoint from top-level group keys. */
  key: string
  /** Display label: checked-out branch name, falling back to worktreeName. */
  label: string
  /** Full worktree directory path. */
  path: string
  /** Worktree directory/admin name when known. */
  worktreeName?: string
  /** Checked-out git branch when known. */
  branch?: string
  /** Sessions running inside this linked worktree. */
  sessions: SessionListItem[]
  updatedAt: number
}

export interface SessionSidebarGroup {
  key: string
  label: string
  path?: string
  /** Direct sessions under this group (main-repo sessions for git repos with linked worktrees). */
  sessions: SessionListItem[]
  /** Linked git worktree sub-groups under this repository (omitted when none exist). */
  worktrees?: SessionWorktreeGroup[]
  updatedAt: number
  kind: SidebarGroupKind
}

/** 返回该分组包含的全部代理数量（含主仓代理与各 linked worktree 子分组下的代理）。 */
export function countSidebarGroupSessions(
  group: Pick<SessionSidebarGroup, 'sessions' | 'worktrees'>,
): number {
  let total = group.sessions.length
  if (group.worktrees) {
    for (const wt of group.worktrees) total += wt.sessions.length
  }
  return total
}

/** 有用户消息用那条消息的时间；还没发过消息的会话用 updatedAt。 */
export function sessionActivityAt(item: SessionListItem) {
  return item.lastMessageAt && item.lastMessageAt > 0 ? item.lastMessageAt : item.updatedAt
}

export function compareSessionRows(a: SessionListItem, b: SessionListItem) {
  const pin = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
  if (pin) return pin
  return sessionActivityAt(b) - sessionActivityAt(a) || a.id.localeCompare(b.id)
}

/** 悬浮聊天用：按更新时间取最近一条对话（忽略置顶）。 */
export function mostRecentAgentId(sessions: Array<{ id?: unknown; updatedAt?: unknown }>): string | undefined {
  let best: { id: string; updatedAt: number } | undefined
  for (const item of sessions) {
    const id = typeof item.id === 'string' ? item.id : ''
    if (!id) continue
    const updatedAt = typeof item.updatedAt === 'number' ? item.updatedAt : 0
    if (
      !best ||
      updatedAt > best.updatedAt ||
      (updatedAt === best.updatedAt && id.localeCompare(best.id) < 0)
    ) {
      best = { id, updatedAt }
    }
  }
  return best?.id
}

function sortGroupSessions(group: SessionSidebarGroup) {
  group.sessions.sort(compareSessionRows)
  let updatedAt = group.sessions.reduce((max, item) => Math.max(max, sessionActivityAt(item)), 0)
  if (group.worktrees?.length) {
    for (const wt of group.worktrees) {
      wt.sessions.sort(compareSessionRows)
      wt.updatedAt = wt.sessions.reduce((max, item) => Math.max(max, sessionActivityAt(item)), 0)
      if (wt.updatedAt > updatedAt) updatedAt = wt.updatedAt
    }
    group.worktrees.sort((a, b) => b.updatedAt - a.updatedAt || a.label.localeCompare(b.label) || a.path.localeCompare(b.path))
  }
  group.updatedAt = updatedAt
}

export interface ResolvedSessionWorktreeMeta {
  /** Grouping key / main repository root (or normalized project path for non-git folders). */
  groupKey: string
  /** Normalized bound path of this session (worktree path when isWorktree is true). */
  worktreePath: string
  /** True when this session runs inside a linked git worktree. */
  isWorktree: boolean
  /** Worktree directory/admin name when isWorktree is true. */
  worktreeName?: string
  /** Checked-out git branch when known. */
  branch?: string
  /** Concise label to display for worktree sessions (prefers branch, falls back to worktreeName). */
  worktreeLabel?: string
}

const NESTED_WORKTREE_PATH_RE = /^(.*)[\\/]\.(?:worktrees?|git-worktrees)[\\/]([^\\/]+)(?:[\\/].*)?$/

function normalizeGroupPath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/^[\\/]+$/.test(trimmed)) return trimmed[0]!
  if (/^[A-Za-z]:[\\/]+$/.test(trimmed)) return `${trimmed.slice(0, 2)}${trimmed[2]!}`
  return trimmed.replace(/[\\/]+$/, '')
}

function repoLabelFromPath(repoPath: string, stripBareGitSuffix = false): string {
  const name = folderNameFromPath(repoPath)
  if (stripBareGitSuffix && name.endsWith('.git') && name.length > 4) {
    return name.slice(0, -4)
  }
  return name
}

export function worktreeGroupKey(repoKey: string, worktreePath: string): string {
  return `worktree:${repoKey}:${worktreePath}`
}

/**
 * 解析会话绑定的仓库分组键与 worktree 元信息：
 * 1. 优先使用 Host 侧解析并下发的 `repoRoot` / `isWorktree` / `worktreeName` / `branch`；
 * 2. 若历史数据尚未带 `repoRoot`，对常见 `/.worktrees/<name>` 结构做优雅退回；
 * 3. 普通非 git 目录或普通路径保持原 path 不变。
 */
export function resolveSessionWorktreeMeta(
  project?: SessionListItem['project'],
): ResolvedSessionWorktreeMeta | null {
  const rawPath = project?.path?.trim()
  if (!rawPath) return null
  const normalizedPath = normalizeGroupPath(rawPath)
  if (!normalizedPath) return null
  const branch = project?.branch?.trim() || undefined
  const rawRepoRoot = project?.repoRoot?.trim()

  if (rawRepoRoot) {
    const groupKey = normalizeGroupPath(rawRepoRoot) || normalizedPath
    const isWorktree = Boolean(project?.isWorktree)
    const worktreeName = isWorktree
      ? project?.worktreeName?.trim() || folderNameFromPath(normalizedPath)
      : undefined
    const worktreeLabel = isWorktree ? branch || worktreeName : undefined
    return {
      groupKey,
      worktreePath: normalizedPath,
      isWorktree,
      ...(worktreeName ? { worktreeName } : {}),
      ...(branch ? { branch } : {}),
      ...(worktreeLabel ? { worktreeLabel } : {}),
    }
  }

  const nestedMatch = NESTED_WORKTREE_PATH_RE.exec(normalizedPath)
  if (nestedMatch?.[1] && nestedMatch[2]) {
    const groupKey = normalizeGroupPath(nestedMatch[1])
    if (groupKey) {
      const worktreeName = project?.worktreeName?.trim() || nestedMatch[2]
      const worktreeLabel = branch || worktreeName
      return {
        groupKey,
        worktreePath: normalizedPath,
        isWorktree: true,
        worktreeName,
        ...(branch ? { branch } : {}),
        ...(worktreeLabel ? { worktreeLabel } : {}),
      }
    }
  }

  const isWorktree = Boolean(project?.isWorktree)
  const worktreeName = isWorktree
    ? project?.worktreeName?.trim() || folderNameFromPath(normalizedPath)
    : undefined
  const worktreeLabel = isWorktree ? branch || worktreeName : undefined
  return {
    groupKey: normalizedPath,
    worktreePath: normalizedPath,
    isWorktree,
    ...(worktreeName ? { worktreeName } : {}),
    ...(branch ? { branch } : {}),
    ...(worktreeLabel ? { worktreeLabel } : {}),
  }
}

/** 按仓库根 / 绑定文件夹 path 分组；主仓代理直接挂在仓库下，linked worktree 归入二级目录。 */
export function groupSessionsByProject(sessions: SessionListItem[]): SessionSidebarGroup[] {
  const map = new Map<string, SessionSidebarGroup>()
  const worktreeMaps = new Map<string, Map<string, SessionWorktreeGroup>>()
  const hasMainLabel = new Set<string>()

  for (const item of sessions) {
    const meta = resolveSessionWorktreeMeta(item.project)
    const key = meta?.groupKey || UNGROUPED_PROJECT_KEY
    let group = map.get(key)
    if (!group) {
      const label = meta
        ? meta.isWorktree
          ? repoLabelFromPath(meta.groupKey, true)
          : item.project?.name?.trim() || folderNameFromPath(meta.groupKey)
        : t('groups.ungrouped', undefined, { ns: SESSION_VIEW_I18N_NS })
      group = {
        key,
        label,
        ...(meta ? { path: meta.groupKey } : {}),
        sessions: [],
        updatedAt: 0,
        kind: meta ? 'project' : 'ungrouped',
      }
      if (meta && !meta.isWorktree) hasMainLabel.add(key)
      map.set(key, group)
    } else if (meta && !meta.isWorktree && !hasMainLabel.has(key)) {
      const mainName = item.project?.name?.trim()
      if (mainName) group.label = mainName
      hasMainLabel.add(key)
    }

    if (meta?.isWorktree) {
      let wtMap = worktreeMaps.get(key)
      if (!wtMap) {
        wtMap = new Map<string, SessionWorktreeGroup>()
        worktreeMaps.set(key, wtMap)
      }
      const wtPath = meta.worktreePath
      let wtGroup = wtMap.get(wtPath)
      if (!wtGroup) {
        const wtLabel = meta.worktreeLabel || folderNameFromPath(wtPath)
        wtGroup = {
          key: worktreeGroupKey(key, wtPath),
          label: wtLabel,
          path: wtPath,
          ...(meta.worktreeName ? { worktreeName: meta.worktreeName } : {}),
          ...(meta.branch ? { branch: meta.branch } : {}),
          sessions: [],
          updatedAt: 0,
        }
        wtMap.set(wtPath, wtGroup)
      } else {
        if (!wtGroup.branch && meta.branch) {
          wtGroup.branch = meta.branch
          wtGroup.label = meta.branch
        }
        if (!wtGroup.worktreeName && meta.worktreeName) {
          wtGroup.worktreeName = meta.worktreeName
        }
      }
      wtGroup.sessions.push(item)
    } else {
      group.sessions.push(item)
    }
  }

  const groups = [...map.values()]
  for (const group of groups) {
    const wtMap = worktreeMaps.get(group.key)
    if (wtMap && wtMap.size > 0) {
      group.worktrees = [...wtMap.values()]
    }
    sortGroupSessions(group)
  }
  groups.sort((a, b) => {
    if (a.key === UNGROUPED_PROJECT_KEY) return 1
    if (b.key === UNGROUPED_PROJECT_KEY) return -1
    return b.updatedAt - a.updatedAt || a.label.localeCompare(b.label)
  })
  return groups
}

export type SidebarSectionKind = 'pinned' | 'project'

/** 置顶区直接携带会话行；项目区按文件夹分组。 */
export interface SidebarSection {
  kind: SidebarSectionKind
  label: string
  /** 置顶区专属：直接持有的 pinned 会话（不嵌套重复的分组头）。 */
  sessions?: SessionListItem[]
  /** 项目区：各自的分组列表。 */
  groups?: SessionSidebarGroup[]
}

/**
 * 代理区：按绑定 folder path 分组（未绑定归「未分组」，无未分组会话时不展示该组）；
 * 收藏的代理在各自组内置顶排序，不再重复拆出独立的「收藏」分区。
 */
export function buildSidebarSections(sessions: SessionListItem[]): SidebarSection[] {
  return [
    {
      kind: 'project',
      label: t('groups.agentsSection', undefined, { ns: SESSION_VIEW_I18N_NS }),
      groups: groupSessionsByProject(sessions),
    },
  ]
}

export function folderNameFromPath(path: string) {
  const cleaned = path.replace(/[\\/]+$/, '')
  const parts = cleaned.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) || path
}
