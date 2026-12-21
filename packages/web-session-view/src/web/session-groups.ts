import { t } from '@biu/public-i18n'
import { SESSION_VIEW_I18N_NS, ensureSessionViewLocales } from './locales/index.ts'
import type { SessionListItem } from './index.ts'

ensureSessionViewLocales()

export const UNGROUPED_PROJECT_KEY = '__ungrouped__'

export type SidebarGroupKind = 'project' | 'ungrouped'

export interface SessionSidebarGroup {
  key: string
  label: string
  path?: string
  sessions: SessionListItem[]
  updatedAt: number
  kind: SidebarGroupKind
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
  group.updatedAt = group.sessions.reduce((max, item) => Math.max(max, sessionActivityAt(item)), 0)
}

export interface ResolvedSessionWorktreeMeta {
  /** Grouping key / main repository root (or normalized project path for non-git folders). */
  groupKey: string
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
    isWorktree,
    ...(worktreeName ? { worktreeName } : {}),
    ...(branch ? { branch } : {}),
    ...(worktreeLabel ? { worktreeLabel } : {}),
  }
}

/** 按仓库根 / 绑定文件夹 path 分组；同一仓库下的主仓与 linked worktree 归入同一分组。 */
export function groupSessionsByProject(sessions: SessionListItem[]): SessionSidebarGroup[] {
  const map = new Map<string, SessionSidebarGroup>()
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
    group.sessions.push(item)
  }

  const groups = [...map.values()]
  for (const group of groups) sortGroupSessions(group)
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
