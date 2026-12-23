import { t } from '@biu/public-i18n'
import {
  buildWorktreePipelines,
  isPipelineBranch,
  isPipelineNodeCompleted,
  parsePipelineBranchName,
  pipelineGroupKey,
  pipelineLoopGroupKey,
  pipelineLoopIterKey,
  type GitWorktreeStatus,
  type PipelineEdge,
  type PipelineLoopBrief,
  type PipelineLoopMode,
  type PipelineLoopStatus,
  type PipelineLoopStopReason,
} from '@biu/types/session'
import { SESSION_VIEW_I18N_NS, ensureSessionViewLocales } from './locales/index.ts'
import { isAgentStateActive, type AgentActivityState, type AgentStatusSnapshot } from './agent-activity-state.ts'
import type { SessionListItem } from './index.ts'

export {
  isPipelineBranch,
  parsePipelineBranchName,
  pipelineGroupKey,
  pipelineLoopGroupKey,
  pipelineLoopIterKey,
}

ensureSessionViewLocales()

export const UNGROUPED_PROJECT_KEY = '__ungrouped__'

export const MAX_SPAWN_VISUAL_DEPTH = 4

export function spawnGroupKey(agentId: string): string {
  return `spawn:${agentId}`
}

export interface SessionSpawnTreeNode {
  session: SessionListItem
  /** 0-indexed logical spawn depth within this visible tree (root = 0). */
  depth: number
  /** Capped visual indentation depth (0..MAX_SPAWN_VISUAL_DEPTH). */
  visualDepth: number
  /** Visible direct spawned children. */
  children: SessionSpawnTreeNode[]
  /** Total visible descendants across all nested levels. */
  descendantCount: number
  /** Latest activity timestamp across this node and its descendants. */
  subtreeUpdatedAt: number
  /** Concise worktree/branch badge when this child runs in a different linked worktree than its parent. */
  worktreeBadge?: string
  /** Full tooltip text for worktreeBadge. */
  worktreeTooltip?: string
}

export interface FlattenedSpawnTreeRow {
  node: SessionSpawnTreeNode
  collapsed: boolean
}

/**
 * 解析会话的派生父代理 ID：
 * 1. 优先读取 `createdByAgent`（`kind === 'agent'`）与 `spawnedBy`；
 * 2. 兼容直接传入 `PersonValue` 形态的 `createdBy` 对象（`{ kind: 'agent', agentId }`）；
 * 3. 过滤指向自身的自环引用。
 */
export function resolveSpawnParentId(item: SessionListItem): string | undefined {
  const fromCreatedByAgent =
    item.createdByAgent?.kind === 'agent' && typeof item.createdByAgent.agentId === 'string'
      ? item.createdByAgent.agentId.trim()
      : ''
  if (fromCreatedByAgent && fromCreatedByAgent !== item.id) return fromCreatedByAgent
  const fromSpawnedBy = typeof item.spawnedBy === 'string' ? item.spawnedBy.trim() : ''
  if (fromSpawnedBy && fromSpawnedBy !== item.id) return fromSpawnedBy
  const rawCreatedBy = item.createdBy as unknown
  if (
    rawCreatedBy &&
    typeof rawCreatedBy === 'object' &&
    !Array.isArray(rawCreatedBy) &&
    (rawCreatedBy as { kind?: unknown }).kind === 'agent'
  ) {
    const aid = String((rawCreatedBy as { agentId?: unknown }).agentId ?? '').trim()
    if (aid && aid !== item.id) return aid
  }
  return undefined
}

/**
 * 计算给定可见会话集合内无环的 `childId -> parentId` 映射：
 * - 父代理不在可见集合中（已删除 / 不可见 / 被筛选隐藏）时自动忽略，子代理退化为顶层节点；
 * - 若持久化数据存在环路（自环、双向环、多节点环或套索环），按列表优先级确定性断开环内最靠前节点的出边，
 *   确保所有节点恰好保留一次且无死循环。
 */
function resolveAcyclicSpawnParents(sessions: readonly SessionListItem[]): Map<string, string> {
  const indexById = new Map<string, number>()
  for (let i = 0; i < sessions.length; i += 1) {
    const id = sessions[i]!.id
    if (!indexById.has(id)) indexById.set(id, i)
  }

  const parentOf = new Map<string, string>()
  for (const s of sessions) {
    const pid = resolveSpawnParentId(s)
    if (pid && pid !== s.id && indexById.has(pid)) {
      parentOf.set(s.id, pid)
    }
  }

  // 0 = unvisited, 1 = visiting, 2 = visited
  const state = new Map<string, number>()
  for (const s of sessions) {
    if (state.get(s.id) === 2) continue
    const path: string[] = []
    const pathPos = new Map<string, number>()
    let cur: string | undefined = s.id
    while (cur && state.get(cur) !== 2) {
      if (state.get(cur) === 1) {
        const cycleStart = pathPos.get(cur) ?? 0
        const cycle = path.slice(cycleStart)
        let rootId = cycle[0]!
        let bestIdx = indexById.get(rootId) ?? Number.MAX_SAFE_INTEGER
        for (let i = 1; i < cycle.length; i += 1) {
          const cid = cycle[i]!
          const idx = indexById.get(cid) ?? Number.MAX_SAFE_INTEGER
          if (idx < bestIdx) {
            bestIdx = idx
            rootId = cid
          }
        }
        parentOf.delete(rootId)
        break
      }
      state.set(cur, 1)
      pathPos.set(cur, path.length)
      path.push(cur)
      cur = parentOf.get(cur)
    }
    for (const id of path) {
      state.set(id, 2)
    }
  }

  return parentOf
}

/**
 * 将同作用域内的可见会话构建为按派生归属嵌套的森林：
 * - 父代理存在时，子代理挂在其下方缩进；
 * - 父代理缺失或被筛选隐藏时，子代理自动退化为顶层节点；
 * - 防环路保护、视觉深度上限 (`MAX_SPAWN_VISUAL_DEPTH`)、跨 worktree 分支标注。
 */
export function buildSessionSpawnTree(
  sessions: readonly SessionListItem[],
  opts?: {
    sortMode?: 'updated' | 'preserve'
    maxVisualDepth?: number
  },
): SessionSpawnTreeNode[] {
  if (!sessions.length) return []
  const maxVisualDepth =
    typeof opts?.maxVisualDepth === 'number' && Number.isFinite(opts.maxVisualDepth) && opts.maxVisualDepth >= 0
      ? Math.floor(opts.maxVisualDepth)
      : MAX_SPAWN_VISUAL_DEPTH
  const sortMode = opts?.sortMode ?? 'updated'

  const parentOf = resolveAcyclicSpawnParents(sessions)
  const childrenByParent = new Map<string, SessionListItem[]>()
  const roots: SessionListItem[] = []

  const seen = new Set<string>()
  for (const session of sessions) {
    if (seen.has(session.id)) continue
    seen.add(session.id)
    const pid = parentOf.get(session.id)
    if (pid) {
      const list = childrenByParent.get(pid) ?? []
      list.push(session)
      childrenByParent.set(pid, list)
    } else {
      roots.push(session)
    }
  }

  const compareNodes = (a: SessionSpawnTreeNode, b: SessionSpawnTreeNode) => {
    const pin = Number(Boolean(b.session.pinned)) - Number(Boolean(a.session.pinned))
    if (pin) return pin
    return b.subtreeUpdatedAt - a.subtreeUpdatedAt || a.session.id.localeCompare(b.session.id)
  }

  const buildNode = (
    session: SessionListItem,
    depth: number,
    parentMeta: ResolvedSessionWorktreeMeta | null,
  ): SessionSpawnTreeNode => {
    const selfMeta = resolveSessionWorktreeMeta(session.project)
    const rawChildren = childrenByParent.get(session.id) ?? []
    const children = rawChildren.map((child) => buildNode(child, depth + 1, selfMeta))
    if (sortMode === 'updated' && children.length > 1) {
      children.sort(compareNodes)
    }
    let descendantCount = 0
    let subtreeUpdatedAt = sessionActivityAt(session)
    for (const child of children) {
      descendantCount += 1 + child.descendantCount
      if (child.subtreeUpdatedAt > subtreeUpdatedAt) {
        subtreeUpdatedAt = child.subtreeUpdatedAt
      }
    }
    let worktreeBadge: string | undefined
    let worktreeTooltip: string | undefined
    if (depth > 0 && selfMeta?.isWorktree && selfMeta.worktreePath !== parentMeta?.worktreePath) {
      worktreeBadge = selfMeta.worktreeLabel || selfMeta.worktreeName || folderNameFromPath(selfMeta.worktreePath)
      worktreeTooltip =
        selfMeta.branch && selfMeta.worktreeName && selfMeta.branch !== selfMeta.worktreeName
          ? `${selfMeta.branch} (${selfMeta.worktreeName}) · ${selfMeta.worktreePath}`
          : `${worktreeBadge} · ${selfMeta.worktreePath}`
    }
    return {
      session,
      depth,
      visualDepth: Math.min(maxVisualDepth, depth),
      children,
      descendantCount,
      subtreeUpdatedAt,
      ...(worktreeBadge ? { worktreeBadge } : {}),
      ...(worktreeTooltip ? { worktreeTooltip } : {}),
    }
  }

  const tree = roots.map((root) => buildNode(root, 0, null))
  if (sortMode === 'updated' && tree.length > 1) {
    tree.sort(compareNodes)
  }
  return tree
}

export function flattenSessionSpawnTree(
  nodes: readonly SessionSpawnTreeNode[],
  collapsed?: Readonly<Record<string, boolean>>,
): FlattenedSpawnTreeRow[] {
  const out: FlattenedSpawnTreeRow[] = []
  const visit = (list: readonly SessionSpawnTreeNode[]) => {
    for (const node of list) {
      const isCollapsed = node.children.length > 0 && Boolean(collapsed?.[spawnGroupKey(node.session.id)])
      out.push({ node, collapsed: isCollapsed })
      if (node.children.length > 0 && !isCollapsed) {
        visit(node.children)
      }
    }
  }
  visit(nodes)
  return out
}

export function collectSpawnAncestorIds(
  nodes: readonly SessionSpawnTreeNode[],
  targetId: string,
): string[] {
  const path: string[] = []
  const dfs = (list: readonly SessionSpawnTreeNode[]): boolean => {
    for (const node of list) {
      if (node.session.id === targetId) return true
      if (node.children.length > 0) {
        path.push(node.session.id)
        if (dfs(node.children)) return true
        path.pop()
      }
    }
    return false
  }
  return dfs(nodes) ? path : []
}

export function collectSpawnDescendantSessions(node: SessionSpawnTreeNode): SessionListItem[] {
  const out: SessionListItem[] = []
  const visit = (children: readonly SessionSpawnTreeNode[]) => {
    for (const child of children) {
      out.push(child.session)
      if (child.children.length > 0) visit(child.children)
    }
  }
  visit(node.children)
  return out
}

export type SidebarGroupKind = 'project' | 'ungrouped'

export interface SessionPipelineStep {
  session: SessionListItem
  /** 1-indexed topological layer (roots = 1, downstream = max(parent.layer) + 1). */
  layer: number
  /** Valid same-worktree upstream dependency IDs. */
  dependsOn: string[]
  /** Valid same-worktree downstream dependent IDs. */
  dependents: string[]
}

export interface SessionPipelineGroup {
  /** Collapse-store key (`pipeline:<worktreeKey>:<rootAgentId>`), disjoint from project/worktree/race keys. */
  key: string
  /** Normalized worktree (or project/ungrouped) key this pipeline belongs to. */
  worktreeKey: string
  /** Root agent ID (first node in topological order). */
  rootAgentId: string
  /** Display label (prefers explicit `pipelineTitle`, falls back to root agent title). */
  label: string
  /** Topologically ordered flat steps (rendered at 1 indent level, never nested). */
  steps: SessionPipelineStep[]
  /** Valid same-worktree directed edges (`from -> to`). */
  edges: PipelineEdge[]
  /** True when persisted data contained a cycle and defensive cycle breaking ran. */
  hadCycle: boolean
  updatedAt: number
}

export interface SessionPipelineLoopIteration {
  /** Collapse-store key (`pipeline-loop-iter:<worktreeKey>:<loopRunId>:<iteration>`). */
  key: string
  worktreeKey: string
  loopRunId: string
  iteration: number
  isLatest: boolean
  rootAgentId: string
  steps: SessionPipelineStep[]
  edges: PipelineEdge[]
  hadCycle: boolean
  updatedAt: number
}

export interface SessionPipelineLoopGroup {
  /** Collapse-store key (`pipeline-loop:<worktreeKey>:<loopRunId>`). */
  key: string
  worktreeKey: string
  loopRunId: string
  label: string
  latestRootAgentId: string
  currentIteration: number
  maxIterations: number
  loopMode: PipelineLoopMode
  status: PipelineLoopStatus
  stopReason?: PipelineLoopStopReason
  /** Iterations sorted descending (latest iteration first). */
  iterations: SessionPipelineLoopIteration[]
  updatedAt: number
}

export interface PipelineLoopProgressSummary {
  status: AgentActivityState
  totalSessions: number
  iterationProgress: Map<number, PipelineProgressSummary>
}

export interface PipelineStepRuntimeStatus {
  completed: boolean
  blocked: boolean
  ready: boolean
  prereqCompleted: number
  prereqTotal: number
  rawState: AgentActivityState
  /** Effective state for UI & aggregation: blocked downstream nodes never misreport working/error/waiting/review. */
  effectiveState: AgentActivityState
}

export interface PipelineProgressSummary {
  completedCount: number
  totalCount: number
  /** Aggregated status following 5-state priority (`waiting -> error -> working -> review -> idle`), excluding blocked nodes. */
  status: AgentActivityState
  stepStatuses: Map<string, PipelineStepRuntimeStatus>
}

export interface SessionWorktreeGroup {
  /** Collapse-store key (`worktree:<repoKey>:<worktreePath>`), disjoint from top-level and race keys. */
  key: string
  /** Display label: full checked-out branch name (never trimmed), falling back to worktreeName. */
  label: string
  /** Full worktree directory path. */
  path: string
  /** Main repository root path when known. */
  repoRoot?: string
  /** Worktree directory/admin name when known. */
  worktreeName?: string
  /** Checked-out git branch when known. */
  branch?: string
  /** Linked worktree delivery / merge status relative to `targetBranch`. */
  worktreeStatus?: GitWorktreeStatus
  /** Target/base branch compared against (e.g. `origin/main` / `main`). */
  targetBranch?: string
  /** Commits ahead of `targetBranch` when `worktreeStatus === 'unmerged'`. */
  aheadCount?: number
  /** Resolved race topic when this worktree belongs to a Racing group (`race/<topic>/<variant>` or `raceId`). */
  raceTopic?: string
  /** True when this worktree runs a pipeline/Loop (via same-worktree `dependsOn`/`loopRunId`) or uses a `pipeline/` branch. */
  isPipeline?: boolean
  /** Standalone (isolated) sessions running inside this linked worktree. */
  sessions: SessionListItem[]
  /** Single unified DAG pipeline directly owned by this worktree (no extra nesting layer). */
  pipeline?: SessionPipelineGroup
  /** Single authoritative bounded Loop directly owned by this worktree. */
  pipelineLoop?: SessionPipelineLoopGroup
  updatedAt: number
}

export interface SessionRaceGroup {
  /** Collapse-store key (`race:<repoKey>:<topic>`), disjoint from project and `worktree:` keys. */
  key: string
  /** Shared race topic (e.g. `notices-ui` extracted from `race/notices-ui/neon`). */
  topic: string
  /** Display label for the race group header. */
  label: string
  /** Linked worktrees participating in this race (each preserves its full branch/worktree label). */
  worktrees: SessionWorktreeGroup[]
  updatedAt: number
}

export interface SessionSidebarGroup {
  key: string
  label: string
  path?: string
  /** Direct standalone sessions under this group (main-repo sessions for git repos with linked worktrees). */
  sessions: SessionListItem[]
  /** Racing sub-groups under this repository (`repo -> race -> worktree -> agent`; omitted when none exist). */
  races?: SessionRaceGroup[]
  /** Regular (non-racing) linked git worktree sub-groups (`repo -> worktree -> agent`; omitted when none exist). */
  worktrees?: SessionWorktreeGroup[]
  updatedAt: number
  kind: SidebarGroupKind
}

const RACE_STATUS_PRIORITY: Record<AgentActivityState, number> = {
  waiting: 4,
  error: 3,
  working: 2,
  review: 1,
  idle: 0,
}

/** 返回单个 worktree 包含的全部代理数量（独立代理 + 唯一流水线内代理 / Loop 代理）。 */
export function countWorktreeGroupSessions(
  wt: Pick<SessionWorktreeGroup, 'sessions' | 'pipeline' | 'pipelineLoop'>,
): number {
  let total = wt.sessions.length
  if (wt.pipeline) total += wt.pipeline.steps.length
  if (wt.pipelineLoop) {
    for (const iter of wt.pipelineLoop.iterations) total += iter.steps.length
  }
  return total
}

/** 返回单个赛马组包含的全部代理数量（汇总其下所有 worktree 代理）。 */
export function countRaceGroupSessions(race: Pick<SessionRaceGroup, 'worktrees'>): number {
  let total = 0
  for (const wt of race.worktrees) total += countWorktreeGroupSessions(wt)
  return total
}

/** 返回该分组包含的全部代理数量（含主仓代理、赛马组代理与普通/流水线 linked worktree 代理）。 */
export function countSidebarGroupSessions(
  group: Pick<SessionSidebarGroup, 'sessions' | 'races' | 'worktrees'>,
): number {
  let total = group.sessions.length
  if (group.races) {
    for (const race of group.races) total += countRaceGroupSessions(race)
  }
  if (group.worktrees) {
    for (const wt of group.worktrees) total += countWorktreeGroupSessions(wt)
  }
  return total
}

export function summarizePipelineLoopProgress(
  loop: Pick<SessionPipelineLoopGroup, 'iterations'>,
  agentStates?: Readonly<Record<string, AgentActivityState>>,
  statusSnapshots?: ReadonlyMap<string, Pick<AgentStatusSnapshot, 'state' | 'lastTurnEndReason'>>,
): PipelineLoopProgressSummary {
  const iterationProgress = new Map<number, PipelineProgressSummary>()
  let totalSessions = 0
  let bestStatus: AgentActivityState = 'idle'
  let bestRank = 0

  for (const iter of loop.iterations) {
    totalSessions += iter.steps.length
    const summary = summarizePipelineProgress(iter, agentStates, statusSnapshots)
    iterationProgress.set(iter.iteration, summary)
    if (iter.isLatest) {
      const rank = RACE_STATUS_PRIORITY[summary.status] ?? 0
      if (rank > bestRank) {
        bestStatus = summary.status
        bestRank = rank
      }
    }
  }

  return {
    status: bestStatus,
    totalSessions,
    iterationProgress,
  }
}

/**
 * 计算单条流水线的运行时进度、每步阻塞/就绪态与聚合 5 态：
 * - 优先级：`waiting → error → working → review → idle`
 * - 未解锁下游（前置未全部 complete）不会误触发 error / working / waiting / review。
 */
export function summarizePipelineProgress(
  pipeline: Pick<SessionPipelineGroup, 'steps'>,
  agentStates?: Readonly<Record<string, AgentActivityState>>,
  statusSnapshots?: ReadonlyMap<string, Pick<AgentStatusSnapshot, 'state' | 'lastTurnEndReason'>>,
): PipelineProgressSummary {
  const completedById = new Map<string, boolean>()
  const rawStateById = new Map<string, AgentActivityState>()

  for (const step of pipeline.steps) {
    const id = step.session.id
    const snap = statusSnapshots?.get(id)
    const rawState: AgentActivityState =
      agentStates?.[id] ?? snap?.state ?? step.session.agentState?.state ?? 'idle'
    const lastTurnEndReason =
      snap?.lastTurnEndReason ??
      step.session.agentState?.lastTurnEndReason ??
      step.session.lastTurnEndReason
    rawStateById.set(id, rawState)
    completedById.set(id, isPipelineNodeCompleted({ state: rawState, lastTurnEndReason }))
  }

  let completedCount = 0
  let bestStatus: AgentActivityState = 'idle'
  let bestRank = 0
  const stepStatuses = new Map<string, PipelineStepRuntimeStatus>()

  for (const step of pipeline.steps) {
    const id = step.session.id
    const rawState = rawStateById.get(id) ?? 'idle'
    const completed = completedById.get(id) === true
    if (completed) completedCount += 1
    const prereqTotal = step.dependsOn.length
    const prereqCompleted = step.dependsOn.filter((depId) => completedById.get(depId) === true).length
    const blocked = prereqTotal > 0 && prereqCompleted < prereqTotal
    const ready = !blocked && !completed && rawState !== 'working' && rawState !== 'waiting'
    const effectiveState: AgentActivityState = blocked ? 'idle' : rawState
    stepStatuses.set(id, {
      completed,
      blocked,
      ready,
      prereqCompleted,
      prereqTotal,
      rawState,
      effectiveState,
    })
    const rank = RACE_STATUS_PRIORITY[effectiveState] ?? 0
    if (rank > bestRank) {
      bestStatus = effectiveState
      bestRank = rank
    }
  }

  return {
    completedCount,
    totalCount: pipeline.steps.length,
    status: bestStatus,
    stepStatuses,
  }
}

/**
 * 汇总一组会话的聚合状态（无需修改底层状态机）。
 * 优先级：`waiting → error → working → review → idle`。
 */
export function aggregateSessionsStatus(
  sessions: Iterable<Pick<SessionListItem, 'id'>>,
  agentStates?: Readonly<Record<string, AgentActivityState>>,
): AgentActivityState {
  let best: AgentActivityState = 'idle'
  let bestRank = 0
  if (!agentStates) return best
  for (const session of sessions) {
    const state = agentStates[session.id] ?? 'idle'
    const rank = RACE_STATUS_PRIORITY[state] ?? 0
    if (rank > bestRank) {
      best = state
      bestRank = rank
      if (bestRank === 4) break
    }
  }
  return best
}

/**
 * 汇总赛马组下全部子 worktree 代理的聚合状态（含 worktree 内的流水线，未解锁下游不误报）。
 * 优先级：`waiting → error → working → review → idle`。
 */
export function aggregateRaceGroupStatus(
  race: Pick<SessionRaceGroup, 'worktrees'>,
  agentStates?: Readonly<Record<string, AgentActivityState>>,
  statusSnapshots?: ReadonlyMap<string, Pick<AgentStatusSnapshot, 'state' | 'lastTurnEndReason'>>,
): AgentActivityState {
  let best: AgentActivityState = 'idle'
  let bestRank = 0
  if (!agentStates) return best
  for (const wt of race.worktrees) {
    const state = aggregateSessionsStatus(wt.sessions, agentStates)
    const rank = RACE_STATUS_PRIORITY[state] ?? 0
    if (rank > bestRank) {
      best = state
      bestRank = rank
      if (bestRank === 4) break
    }
    if (wt.pipeline) {
      const pState = summarizePipelineProgress(wt.pipeline, agentStates, statusSnapshots).status
      const pRank = RACE_STATUS_PRIORITY[pState] ?? 0
      if (pRank > bestRank) {
        best = pState
        bestRank = pRank
        if (bestRank === 4) break
      }
    }
    if (wt.pipelineLoop) {
      const lState = summarizePipelineLoopProgress(wt.pipelineLoop, agentStates, statusSnapshots).status
      const lRank = RACE_STATUS_PRIORITY[lState] ?? 0
      if (lRank > bestRank) {
        best = lState
        bestRank = lRank
        if (bestRank === 4) break
      }
    }
  }
  return best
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

export type SidebarSessionStatusFilter = 'all' | 'nonIdle' | 'busy' | 'idle'
export type SidebarSessionStarredFilter = 'all' | 'starred'
export type SidebarSessionQuickFilter = 'all' | 'attention' | 'working'

export interface SidebarSessionFilterOptions {
  status?: string
  starred?: string
  quickFilter?: SidebarSessionQuickFilter
}

/**
 * 代理区筛选：
 * - 已置顶（`pinned: true`）的代理始终保留显示，不被状态/收藏/快捷状态筛选条件过滤隐藏；
 * - 未置顶代理按 status / starred / quickFilter 规则过滤。
 */
export function filterSidebarSessions(
  sessions: SessionListItem[],
  agentStates: Readonly<Record<string, AgentActivityState>>,
  options: SidebarSessionFilterOptions,
): SessionListItem[] {
  const status = options.status ?? 'all'
  const starred = options.starred ?? 'all'
  const quickFilter = options.quickFilter ?? 'all'
  return sessions.filter((item) => {
    if (item.pinned) return true
    const state: AgentActivityState = agentStates[item.id] ?? 'idle'
    const active = isAgentStateActive(state)
    if (status === 'nonIdle' && state === 'idle') return false
    if (status === 'busy' && !active) return false
    if (status === 'idle' && active) return false
    if (starred === 'starred' && !item.pinned) return false
    if (quickFilter === 'attention') {
      return state === 'waiting' || state === 'error' || state === 'review'
    }
    if (quickFilter === 'working') {
      return state === 'working'
    }
    return true
  })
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

function wrapSessionForPipeline(session: SessionListItem) {
  return {
    id: session.id,
    title: session.title,
    dependsOn: session.dependsOn,
    pipelineTitle: session.pipelineTitle,
    pipelinePrompt: session.pipelinePrompt,
    handoffMode: session.handoffMode,
    handoffTriggeredFrom: session.handoffTriggeredFrom,
    loopRunId: session.loopRunId,
    loopIteration: session.loopIteration,
    projectPath: session.project?.path ?? null,
    updatedAt: session.updatedAt,
    lastMessageAt: session.lastMessageAt,
    session,
  }
}

/**
 * Partitions sessions inside a single worktree into AT MOST ONE pipeline (or ONE bounded Loop):
 * - Branch/worktree label is the pipeline title (no redundant nested `pipelineTitle` level).
 * - Disconnected chains within the same worktree merge into 1 unified DAG.
 */
function partitionPipelineBranchWorktree(
  sessions: SessionListItem[],
  worktreeKey: string,
  branchLabel: string,
): {
  pipeline?: SessionPipelineGroup
  pipelineLoop?: SessionPipelineLoopGroup
  standalone: SessionListItem[]
} {
  const loopSessions = sessions.filter((s) => Boolean(s.loopRunId?.trim()))
  if (loopSessions.length > 0) {
    // Pick the authoritative loopRunId (latest updatedAt) for this worktree
    const latestLoopItem = [...loopSessions].sort((a, b) => sessionActivityAt(b) - sessionActivityAt(a))[0]!
    const activeLoopRunId = latestLoopItem.loopRunId!.trim()
    const inActiveLoop: SessionListItem[] = []
    const remaining: SessionListItem[] = []
    for (const s of sessions) {
      if (s.loopRunId?.trim() === activeLoopRunId) inActiveLoop.push(s)
      else remaining.push(s)
    }

    const byIter = new Map<number, SessionListItem[]>()
    let bestMeta: PipelineLoopBrief | undefined
    for (const item of inActiveLoop) {
      const iterNum =
        typeof item.loopIteration === 'number' && Number.isInteger(item.loopIteration) && item.loopIteration >= 1
          ? item.loopIteration
          : 1
      const list = byIter.get(iterNum) ?? []
      list.push(item)
      byIter.set(iterNum, list)
      if (item.loopMeta && (!bestMeta || item.loopMeta.currentIteration >= bestMeta.currentIteration)) {
        bestMeta = item.loopMeta
      }
    }

    const iterNums = [...byIter.keys()].sort((a, b) => b - a)
    const maxIter = iterNums[0] ?? 1
    const iterations: SessionPipelineLoopIteration[] = iterNums.map((iterNum) => {
      const iterItems = byIter.get(iterNum)!
      const wrapped = iterItems.map(wrapSessionForPipeline)
      const { pipelines: iterComps, standalone: iterStandalone } = buildWorktreePipelines(wrapped, worktreeKey)
      const comp = iterComps[0]
      const steps: SessionPipelineStep[] = comp
        ? comp.nodes.map((node) => ({
            session: node.item.session,
            layer: node.layer,
            dependsOn: node.dependsOn,
            dependents: node.dependents,
          }))
        : []
      for (const rem of iterStandalone) {
        steps.push({
          session: rem.session,
          layer: 1,
          dependsOn: [],
          dependents: [],
        })
      }
      const rootAgentId = comp?.rootAgentId ?? steps[0]?.session.id ?? ''
      const updatedAt = steps.reduce((max, step) => Math.max(max, sessionActivityAt(step.session)), 0)
      return {
        key: pipelineLoopIterKey(worktreeKey, activeLoopRunId, iterNum),
        worktreeKey,
        loopRunId: activeLoopRunId,
        iteration: iterNum,
        isLatest: iterNum === maxIter,
        rootAgentId,
        steps,
        edges: comp?.edges ?? [],
        hadCycle: comp?.hadCycle ?? false,
        updatedAt,
      }
    })

    const latestIter = iterations[0]
    const updatedAt = iterations.reduce((max, it) => Math.max(max, it.updatedAt), 0)
    return {
      pipelineLoop: {
        key: pipelineLoopGroupKey(worktreeKey, activeLoopRunId),
        worktreeKey,
        loopRunId: activeLoopRunId,
        label: branchLabel,
        latestRootAgentId: latestIter?.rootAgentId ?? inActiveLoop[0]?.id ?? '',
        currentIteration: bestMeta?.currentIteration ?? maxIter,
        maxIterations: bestMeta?.maxIterations ?? Math.max(3, maxIter),
        loopMode: bestMeta?.loopMode ?? 'manual',
        status: bestMeta?.status ?? 'running',
        ...(bestMeta?.stopReason ? { stopReason: bestMeta.stopReason } : {}),
        iterations,
        updatedAt,
      },
      standalone: remaining,
    }
  }

  if (sessions.length < 2) {
    return { standalone: sessions }
  }
  const hasAnyDep = sessions.some((s) => Array.isArray(s.dependsOn) && s.dependsOn.length > 0)
  if (!hasAnyDep) {
    return { standalone: sessions }
  }

  const wrapped = sessions.map(wrapSessionForPipeline)
  const { pipelines, standalone } = buildWorktreePipelines(wrapped, worktreeKey)
  const comp = pipelines[0]
  if (!comp) {
    return { standalone: sessions }
  }

  const steps: SessionPipelineStep[] = comp.nodes.map((node) => ({
    session: node.item.session,
    layer: node.layer,
    dependsOn: node.dependsOn,
    dependents: node.dependents,
  }))
  const updatedAt = steps.reduce((max, step) => Math.max(max, sessionActivityAt(step.session)), 0)
  return {
    pipeline: {
      key: comp.key,
      worktreeKey: comp.worktreeKey,
      rootAgentId: comp.rootAgentId,
      label: branchLabel,
      steps,
      edges: comp.edges,
      hadCycle: comp.hadCycle,
      updatedAt,
    },
    standalone: standalone.map((w) => w.session),
  }
}

function compareWorktreeGroups(a: SessionWorktreeGroup, b: SessionWorktreeGroup): number {
  return b.updatedAt - a.updatedAt || a.label.localeCompare(b.label) || a.path.localeCompare(b.path)
}

function sortWorktreeGroup(wt: SessionWorktreeGroup): number {
  const partitioned = partitionPipelineBranchWorktree(wt.sessions, wt.path, wt.label)
  wt.sessions = partitioned.standalone
  if (partitioned.pipeline) wt.pipeline = partitioned.pipeline
  else delete wt.pipeline
  if (partitioned.pipelineLoop) wt.pipelineLoop = partitioned.pipelineLoop
  else delete wt.pipelineLoop
  if (isPipelineBranch(wt.branch) || partitioned.pipeline || partitioned.pipelineLoop) {
    wt.isPipeline = true
  } else {
    delete wt.isPipeline
  }
  wt.sessions.sort(compareSessionRows)
  let updatedAt = wt.sessions.reduce((max, item) => Math.max(max, sessionActivityAt(item)), 0)
  if (wt.pipeline && wt.pipeline.updatedAt > updatedAt) updatedAt = wt.pipeline.updatedAt
  if (wt.pipelineLoop && wt.pipelineLoop.updatedAt > updatedAt) updatedAt = wt.pipelineLoop.updatedAt
  wt.updatedAt = updatedAt
  return wt.updatedAt
}

/**
 * 在同一个仓库分组内，将普通 linked worktree（非赛马、非流水线/Loop）中被同仓库父代理 spawn 的独立子代理
 * 归并到其根祖先所在容器（通常是主仓 `group.sessions` 或父代理所在 worktree），以便前端直接按父子缩进展示；
 * 被移空的 worktree 分组自动隐藏，不留空壳，且同一代理绝不重复出现。
 */
function hoistSameRepoSpawnedWorktreeSessions(group: SessionSidebarGroup): void {
  if (!group.worktrees?.length) return

  const eligibleSessions: SessionListItem[] = []
  const containerOf = new Map<string, 'main' | SessionWorktreeGroup>()

  for (const s of group.sessions) {
    eligibleSessions.push(s)
    containerOf.set(s.id, 'main')
  }
  for (const wt of group.worktrees) {
    if (wt.raceTopic || wt.isPipeline || wt.pipeline || wt.pipelineLoop) continue
    for (const s of wt.sessions) {
      eligibleSessions.push(s)
      containerOf.set(s.id, wt)
    }
  }
  if (eligibleSessions.length < 2) return

  const sortedEligible = [...eligibleSessions].sort(compareSessionRows)
  const parentOf = resolveAcyclicSpawnParents(sortedEligible)
  if (!parentOf.size) return

  const rootContainerOf = (id: string): 'main' | SessionWorktreeGroup | undefined => {
    let cur = id
    const seen = new Set<string>([cur])
    while (parentOf.has(cur)) {
      const next = parentOf.get(cur)!
      if (seen.has(next)) break
      seen.add(next)
      cur = next
    }
    return containerOf.get(cur)
  }

  let movedAny = false
  for (const wt of group.worktrees) {
    if (wt.raceTopic || wt.isPipeline || wt.pipeline || wt.pipelineLoop) continue
    const kept: SessionListItem[] = []
    for (const s of wt.sessions) {
      const target = rootContainerOf(s.id)
      if (target && target !== wt) {
        if (target === 'main') group.sessions.push(s)
        else target.sessions.push(s)
        movedAny = true
      } else {
        kept.push(s)
      }
    }
    wt.sessions = kept
  }

  if (movedAny) {
    const remainingWorktrees = group.worktrees.filter((wt) => countWorktreeGroupSessions(wt) > 0)
    for (const wt of remainingWorktrees) {
      if (wt.raceTopic || wt.isPipeline || wt.pipeline || wt.pipelineLoop) continue
      wt.sessions.sort(compareSessionRows)
      wt.updatedAt = wt.sessions.reduce((max, item) => Math.max(max, sessionActivityAt(item)), 0)
    }
    if (remainingWorktrees.length > 0) {
      group.worktrees = remainingWorktrees
    } else {
      delete group.worktrees
    }
  }
}

function sortGroupSessions(group: SessionSidebarGroup) {
  if (group.worktrees?.length) {
    for (const wt of group.worktrees) {
      sortWorktreeGroup(wt)
    }
    hoistSameRepoSpawnedWorktreeSessions(group)
  }
  group.sessions.sort(compareSessionRows)
  let updatedAt = group.sessions.reduce((max, item) => Math.max(max, sessionActivityAt(item)), 0)
  if (group.races?.length) {
    for (const race of group.races) {
      let raceUpdatedAt = 0
      for (const wt of race.worktrees) {
        const wtUpdatedAt = sortWorktreeGroup(wt)
        if (wtUpdatedAt > raceUpdatedAt) raceUpdatedAt = wtUpdatedAt
      }
      race.worktrees.sort(compareWorktreeGroups)
      race.updatedAt = raceUpdatedAt
      if (raceUpdatedAt > updatedAt) updatedAt = raceUpdatedAt
    }
    group.races.sort((a, b) => b.updatedAt - a.updatedAt || a.label.localeCompare(b.label))
  }
  if (group.worktrees?.length) {
    for (const wt of group.worktrees) {
      if (wt.updatedAt > updatedAt) updatedAt = wt.updatedAt
    }
    group.worktrees.sort(compareWorktreeGroups)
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
  /** Concise label to display for worktree sessions (prefers full branch, falls back to worktreeName). */
  worktreeLabel?: string
  /** Resolved race topic when this linked worktree opts into Racing (`raceId` or `race/<topic>/<variant>`). */
  raceTopic?: string
  /** Linked worktree delivery / merge status relative to `targetBranch`. */
  worktreeStatus?: GitWorktreeStatus
  /** Target/base branch compared against (e.g. `origin/main` / `main`). */
  targetBranch?: string
  /** Commits ahead of `targetBranch` when `worktreeStatus === 'unmerged'`. */
  aheadCount?: number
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

export function raceGroupKey(repoKey: string, topic: string): string {
  return `race:${repoKey}:${topic}`
}

/**
 * 按强约定格式 `race/<topic>/<variant>` 提取赛马公共主题 `<topic>`。
 *
 * 归组规则（零误判、可预测）：
 * 1. 仅匹配以 `race/` 开头且包含非空 `<topic>` 与非空 `<variant>` 的分支名（如 `race/notices-ui/neon`）；
 * 2. 绝不对普通前缀（`feat/*`、`fix/*`、`chore/*` 等）或目录短横线做启发式猜赛马；
 * 3. 只要匹配强约定（或携带显式 `project.raceId`），即使当前仅 1 个 worktree（如刚创建首匹马或状态筛选后）
 *    也会稳定落入 `🏁 <topic>` 组，避免第 2 匹马加入或筛选切换时层级跳变。
 */
export function parseRaceBranchTopic(branch?: string): string | undefined {
  const trimmed = branch?.trim()
  if (!trimmed || !trimmed.startsWith('race/')) return undefined
  const rest = trimmed.slice('race/'.length)
  const slashIdx = rest.indexOf('/')
  if (slashIdx <= 0) return undefined
  const topic = rest.slice(0, slashIdx).trim()
  const variant = rest.slice(slashIdx + 1).replace(/^\/+|\/+$/g, '').trim()
  if (!topic || !variant || /\s/.test(topic)) return undefined
  return topic
}

/**
 * 解析会话绑定的仓库分组键与 worktree 元信息：
 * 1. 优先使用 Host 侧解析并下发的 `repoRoot` / `isWorktree` / `worktreeName` / `branch` / `raceId`；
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
  const explicitRaceId = project?.raceId?.trim() || undefined
  const rawRepoRoot = project?.repoRoot?.trim()
  const worktreeStatus = project?.worktreeStatus
  const targetBranch = project?.targetBranch?.trim() || undefined
  const aheadCount =
    typeof project?.aheadCount === 'number' && Number.isFinite(project.aheadCount) && project.aheadCount >= 0
      ? Math.floor(project.aheadCount)
      : undefined
  const deliveryMeta = {
    ...(worktreeStatus ? { worktreeStatus } : {}),
    ...(targetBranch ? { targetBranch } : {}),
    ...(aheadCount !== undefined ? { aheadCount } : {}),
  }

  if (rawRepoRoot) {
    const groupKey = normalizeGroupPath(rawRepoRoot) || normalizedPath
    const isWorktree = Boolean(project?.isWorktree)
    const worktreeName = isWorktree
      ? project?.worktreeName?.trim() || folderNameFromPath(normalizedPath)
      : undefined
    const worktreeLabel = isWorktree ? branch || worktreeName : undefined
    const raceTopic = isWorktree ? explicitRaceId || parseRaceBranchTopic(branch) : undefined
    return {
      groupKey,
      worktreePath: normalizedPath,
      isWorktree,
      ...(worktreeName ? { worktreeName } : {}),
      ...(branch ? { branch } : {}),
      ...(worktreeLabel ? { worktreeLabel } : {}),
      ...(raceTopic ? { raceTopic } : {}),
      ...(isWorktree ? deliveryMeta : {}),
    }
  }

  const nestedMatch = NESTED_WORKTREE_PATH_RE.exec(normalizedPath)
  if (nestedMatch?.[1] && nestedMatch[2]) {
    const groupKey = normalizeGroupPath(nestedMatch[1])
    if (groupKey) {
      const worktreeName = project?.worktreeName?.trim() || nestedMatch[2]
      const worktreeLabel = branch || worktreeName
      const raceTopic = explicitRaceId || parseRaceBranchTopic(branch)
      return {
        groupKey,
        worktreePath: normalizedPath,
        isWorktree: true,
        worktreeName,
        ...(branch ? { branch } : {}),
        ...(worktreeLabel ? { worktreeLabel } : {}),
        ...(raceTopic ? { raceTopic } : {}),
        ...deliveryMeta,
      }
    }
  }

  const isWorktree = Boolean(project?.isWorktree)
  const worktreeName = isWorktree
    ? project?.worktreeName?.trim() || folderNameFromPath(normalizedPath)
    : undefined
  const worktreeLabel = isWorktree ? branch || worktreeName : undefined
  const raceTopic = isWorktree ? explicitRaceId || parseRaceBranchTopic(branch) : undefined
  return {
    groupKey: normalizedPath,
    worktreePath: normalizedPath,
    isWorktree,
    ...(worktreeName ? { worktreeName } : {}),
    ...(branch ? { branch } : {}),
    ...(worktreeLabel ? { worktreeLabel } : {}),
    ...(raceTopic ? { raceTopic } : {}),
    ...(isWorktree ? deliveryMeta : {}),
  }
}

/**
 * 按仓库根 / 绑定文件夹 path 分组：
 * - 主仓代理直接挂在仓库下（2 层）
 * - 匹配 `race/<topic>/<variant>` 或显式 `raceId` 的 linked worktree 归入二级 `🏁 <topic>` 赛马组（4 层）
 * - 普通 linked worktree 保持原有 3 层结构不变
 */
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
          repoRoot: meta.groupKey,
          ...(meta.worktreeName ? { worktreeName: meta.worktreeName } : {}),
          ...(meta.branch ? { branch: meta.branch } : {}),
          ...(meta.worktreeStatus ? { worktreeStatus: meta.worktreeStatus } : {}),
          ...(meta.targetBranch ? { targetBranch: meta.targetBranch } : {}),
          ...(meta.aheadCount !== undefined ? { aheadCount: meta.aheadCount } : {}),
          ...(meta.raceTopic ? { raceTopic: meta.raceTopic } : {}),
          sessions: [],
          updatedAt: 0,
        }
        wtMap.set(wtPath, wtGroup)
      } else {
        if (!wtGroup.branch && meta.branch) {
          wtGroup.branch = meta.branch
          wtGroup.label = meta.branch
          if (!wtGroup.raceTopic) {
            const parsed = parseRaceBranchTopic(meta.branch)
            if (parsed) wtGroup.raceTopic = parsed
          }
        }
        if (!wtGroup.worktreeName && meta.worktreeName) {
          wtGroup.worktreeName = meta.worktreeName
        }
        if (!wtGroup.raceTopic && meta.raceTopic) {
          wtGroup.raceTopic = meta.raceTopic
        }
        if (!wtGroup.worktreeStatus && meta.worktreeStatus) {
          wtGroup.worktreeStatus = meta.worktreeStatus
        }
        if (!wtGroup.targetBranch && meta.targetBranch) {
          wtGroup.targetBranch = meta.targetBranch
        }
        if (wtGroup.aheadCount === undefined && meta.aheadCount !== undefined) {
          wtGroup.aheadCount = meta.aheadCount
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
      const raceMap = new Map<string, SessionRaceGroup>()
      const regularWorktrees: SessionWorktreeGroup[] = []
      for (const wt of wtMap.values()) {
        if (wt.raceTopic) {
          let raceGroup = raceMap.get(wt.raceTopic)
          if (!raceGroup) {
            raceGroup = {
              key: raceGroupKey(group.key, wt.raceTopic),
              topic: wt.raceTopic,
              label: wt.raceTopic,
              worktrees: [],
              updatedAt: 0,
            }
            raceMap.set(wt.raceTopic, raceGroup)
          }
          raceGroup.worktrees.push(wt)
        } else {
          regularWorktrees.push(wt)
        }
      }
      if (raceMap.size > 0) {
        group.races = [...raceMap.values()]
      }
      if (regularWorktrees.length > 0) {
        group.worktrees = regularWorktrees
      }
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

/** 代理分区：可在分组上方直接携带置顶会话行，并在下方按文件夹/时间分组。 */
export interface SidebarSection {
  kind: SidebarSectionKind
  label: string
  /** 直接展示在分区标题正下方的会话行（如置顶代理，或不分组模式下的平铺列表）。 */
  sessions?: SessionListItem[]
  /** 分区下的分组列表（如项目分组，不包含已在 sessions 中置顶展示的会话）。 */
  groups?: SessionSidebarGroup[]
}

/**
 * 代理区：
 * - 已置顶（`pinned: true`）的代理直接提升到「代理」标题正下方（`section.sessions`），
 *   位于所有项目分组之上，且不在下方项目组里重复展示；
 * - 未置顶代理按绑定 folder path 分组（未绑定归「未分组」，无未分组会话时不展示该组）。
 */
export function buildSidebarSections(sessions: SessionListItem[]): SidebarSection[] {
  const pinnedSessions = sessions.filter((item) => Boolean(item.pinned)).sort(compareSessionRows)
  const unpinnedSessions = sessions.filter((item) => !item.pinned)
  return [
    {
      kind: 'project',
      label: t('groups.agentsSection', undefined, { ns: SESSION_VIEW_I18N_NS }),
      ...(pinnedSessions.length > 0 ? { sessions: pinnedSessions } : {}),
      groups: groupSessionsByProject(unpinnedSessions),
    },
  ]
}

export function folderNameFromPath(path: string) {
  const cleaned = path.replace(/[\\/]+$/, '')
  const parts = cleaned.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) || path
}
