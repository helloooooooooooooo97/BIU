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
  /** Visible direct spawned children in the same container/worktree. */
  children: SessionSpawnTreeNode[]
  /** Visible linked race groups spawned by this agent. */
  races?: SessionRaceGroup[]
  /** Visible linked worktree groups (regular, pipeline, or loop) spawned by this agent. */
  worktrees?: SessionWorktreeGroup[]
  /** Total visible descendants across all nested levels (direct children + spawned races/worktrees). */
  descendantCount: number
  /** Latest activity timestamp across this node and its descendants (including spawned races/worktrees). */
  subtreeUpdatedAt: number
}

export interface FlattenedSpawnTreeRow {
  node: SessionSpawnTreeNode
  collapsed: boolean
}

export interface BuildSessionSpawnTreeOptions {
  sortMode?: 'updated' | 'preserve'
  maxVisualDepth?: number
  spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>
  spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>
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

function countWorktreeSubtreeSessions(
  wt: SessionWorktreeGroup,
  spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
  spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
  visitedWorktrees?: Set<string>,
): number {
  const seen = visitedWorktrees ?? new Set<string>()
  if (seen.has(wt.key)) return 0
  seen.add(wt.key)
  let total = countWorktreeGroupSessions(wt)
  if (spawnedWorktreesByParent || spawnedRacesByParent) {
    for (const s of wt.sessions) {
      const childWts = spawnedWorktreesByParent?.[s.id]
      if (childWts) {
        for (const childWt of childWts) {
          total += countWorktreeSubtreeSessions(childWt, spawnedWorktreesByParent, spawnedRacesByParent, seen)
        }
      }
      const childRaces = spawnedRacesByParent?.[s.id]
      if (childRaces) {
        for (const childRace of childRaces) {
          total += countRaceSubtreeSessions(childRace, spawnedWorktreesByParent, spawnedRacesByParent, seen)
        }
      }
    }
  }
  return total
}

function countRaceSubtreeSessions(
  race: SessionRaceGroup,
  spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
  spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
  visitedWorktrees?: Set<string>,
): number {
  const seen = visitedWorktrees ?? new Set<string>()
  let total = 0
  for (const wt of race.worktrees) {
    total += countWorktreeSubtreeSessions(wt, spawnedWorktreesByParent, spawnedRacesByParent, seen)
  }
  return total
}

function maxWorktreeSubtreeUpdatedAt(
  wt: SessionWorktreeGroup,
  spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
  spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
  visitedWorktrees?: Set<string>,
): number {
  const seen = visitedWorktrees ?? new Set<string>()
  if (seen.has(wt.key)) return 0
  seen.add(wt.key)
  let best = wt.updatedAt
  if (spawnedWorktreesByParent || spawnedRacesByParent) {
    for (const s of wt.sessions) {
      const childWts = spawnedWorktreesByParent?.[s.id]
      if (childWts) {
        for (const childWt of childWts) {
          const ts = maxWorktreeSubtreeUpdatedAt(childWt, spawnedWorktreesByParent, spawnedRacesByParent, seen)
          if (ts > best) best = ts
        }
      }
      const childRaces = spawnedRacesByParent?.[s.id]
      if (childRaces) {
        for (const childRace of childRaces) {
          const ts = maxRaceSubtreeUpdatedAt(childRace, spawnedWorktreesByParent, spawnedRacesByParent, seen)
          if (ts > best) best = ts
        }
      }
    }
  }
  return best
}

function maxRaceSubtreeUpdatedAt(
  race: SessionRaceGroup,
  spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
  spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
  visitedWorktrees?: Set<string>,
): number {
  const seen = visitedWorktrees ?? new Set<string>()
  let best = race.updatedAt
  for (const wt of race.worktrees) {
    const ts = maxWorktreeSubtreeUpdatedAt(wt, spawnedWorktreesByParent, spawnedRacesByParent, seen)
    if (ts > best) best = ts
  }
  return best
}

/**
 * 将同作用域内的可见会话构建为按派生归属嵌套的森林：
 * - 父代理存在时，同目录子代理直接挂在其下方缩进；
 * - 若父代理名下挂载了独立 linked worktree / 赛马组（`spawnedWorktreesByParent` / `spawnedRacesByParent`），
 *   保留完整的 worktree/race 分组对象挂在该节点下方（不合并为行内胶囊）；
 * - 父代理缺失或被筛选隐藏时，子代理自动退化为顶层节点；
 * - 防环路保护、视觉深度上限 (`MAX_SPAWN_VISUAL_DEPTH`)。
 */
export function buildSessionSpawnTree(
  sessions: readonly SessionListItem[],
  opts?: BuildSessionSpawnTreeOptions,
): SessionSpawnTreeNode[] {
  if (!sessions.length) return []
  const maxVisualDepth =
    typeof opts?.maxVisualDepth === 'number' && Number.isFinite(opts.maxVisualDepth) && opts.maxVisualDepth >= 0
      ? Math.floor(opts.maxVisualDepth)
      : MAX_SPAWN_VISUAL_DEPTH
  const sortMode = opts?.sortMode ?? 'updated'
  const spawnedWorktreesByParent = opts?.spawnedWorktreesByParent
  const spawnedRacesByParent = opts?.spawnedRacesByParent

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

  const buildNode = (session: SessionListItem, depth: number): SessionSpawnTreeNode => {
    const rawChildren = childrenByParent.get(session.id) ?? []
    const children = rawChildren.map((child) => buildNode(child, depth + 1))
    if (sortMode === 'updated' && children.length > 1) {
      children.sort(compareNodes)
    }
    const attachedRaces = spawnedRacesByParent?.[session.id]
    const attachedWorktrees = spawnedWorktreesByParent?.[session.id]
    let descendantCount = 0
    let subtreeUpdatedAt = sessionActivityAt(session)
    for (const child of children) {
      descendantCount += 1 + child.descendantCount
      if (child.subtreeUpdatedAt > subtreeUpdatedAt) {
        subtreeUpdatedAt = child.subtreeUpdatedAt
      }
    }
    if (attachedRaces?.length) {
      for (const race of attachedRaces) {
        descendantCount += countRaceSubtreeSessions(race, spawnedWorktreesByParent, spawnedRacesByParent)
        const ts = maxRaceSubtreeUpdatedAt(race, spawnedWorktreesByParent, spawnedRacesByParent)
        if (ts > subtreeUpdatedAt) subtreeUpdatedAt = ts
      }
    }
    if (attachedWorktrees?.length) {
      for (const wt of attachedWorktrees) {
        descendantCount += countWorktreeSubtreeSessions(wt, spawnedWorktreesByParent, spawnedRacesByParent)
        const ts = maxWorktreeSubtreeUpdatedAt(wt, spawnedWorktreesByParent, spawnedRacesByParent)
        if (ts > subtreeUpdatedAt) subtreeUpdatedAt = ts
      }
    }
    return {
      session,
      depth,
      visualDepth: Math.min(maxVisualDepth, depth),
      children,
      ...(attachedRaces?.length ? { races: attachedRaces } : {}),
      ...(attachedWorktrees?.length ? { worktrees: attachedWorktrees } : {}),
      descendantCount,
      subtreeUpdatedAt,
    }
  }

  const tree = roots.map((root) => buildNode(root, 0))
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
      const hasSubtree =
        node.children.length > 0 || Boolean(node.races?.length) || Boolean(node.worktrees?.length)
      const isCollapsed = hasSubtree && Boolean(collapsed?.[spawnGroupKey(node.session.id)])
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

function collectAllWorktreeSessions(
  wt: SessionWorktreeGroup,
  out: SessionListItem[],
  spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
  spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
  visited?: Set<string>,
) {
  const seen = visited ?? new Set<string>()
  if (seen.has(wt.key)) return
  seen.add(wt.key)
  for (const s of wt.sessions) {
    out.push(s)
    const childRaces = spawnedRacesByParent?.[s.id]
    if (childRaces) {
      for (const r of childRaces) {
        for (const rwt of r.worktrees) {
          collectAllWorktreeSessions(rwt, out, spawnedWorktreesByParent, spawnedRacesByParent, seen)
        }
      }
    }
    const childWts = spawnedWorktreesByParent?.[s.id]
    if (childWts) {
      for (const cwt of childWts) {
        collectAllWorktreeSessions(cwt, out, spawnedWorktreesByParent, spawnedRacesByParent, seen)
      }
    }
  }
  if (wt.pipeline) {
    for (const step of wt.pipeline.steps) out.push(step.session)
  }
  if (wt.pipelineLoop) {
    for (const iter of wt.pipelineLoop.iterations) {
      for (const step of iter.steps) out.push(step.session)
    }
  }
}

export function collectSpawnDescendantSessions(
  node: SessionSpawnTreeNode,
  spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
  spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
): SessionListItem[] {
  const out: SessionListItem[] = []
  const seenWts = new Set<string>()
  const visit = (n: SessionSpawnTreeNode) => {
    for (const child of n.children) {
      out.push(child.session)
      visit(child)
    }
    if (n.races) {
      for (const race of n.races) {
        for (const wt of race.worktrees) {
          collectAllWorktreeSessions(wt, out, spawnedWorktreesByParent, spawnedRacesByParent, seenWts)
        }
      }
    }
    if (n.worktrees) {
      for (const wt of n.worktrees) {
        collectAllWorktreeSessions(wt, out, spawnedWorktreesByParent, spawnedRacesByParent, seenWts)
      }
    }
  }
  visit(node)
  return out
}

export function aggregateSpawnNodeDescendantsStatus(
  node: SessionSpawnTreeNode,
  agentStates?: Readonly<Record<string, AgentActivityState>>,
  statusSnapshots?: ReadonlyMap<string, Pick<AgentStatusSnapshot, 'state' | 'lastTurnEndReason'>>,
  spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
  spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
): AgentActivityState {
  if (!agentStates) return 'idle'
  let best: AgentActivityState = 'idle'
  let bestRank = 0
  const consider = (st: AgentActivityState) => {
    const rank = RACE_STATUS_PRIORITY[st] ?? 0
    if (rank > bestRank) {
      best = st
      bestRank = rank
    }
  }
  const seenWts = new Set<string>()
  const visitWorktree = (wt: SessionWorktreeGroup) => {
    if (seenWts.has(wt.key) || bestRank === 4) return
    seenWts.add(wt.key)
    consider(aggregateSessionsStatus(wt.sessions, agentStates))
    if (bestRank === 4) return
    if (wt.pipeline) {
      consider(summarizePipelineProgress(wt.pipeline, agentStates, statusSnapshots).status)
      if (bestRank === 4) return
    }
    if (wt.pipelineLoop) {
      consider(summarizePipelineLoopProgress(wt.pipelineLoop, agentStates, statusSnapshots).status)
      if (bestRank === 4) return
    }
    for (const s of wt.sessions) {
      const childRaces = spawnedRacesByParent?.[s.id]
      if (childRaces) {
        for (const r of childRaces) {
          for (const rwt of r.worktrees) visitWorktree(rwt)
        }
      }
      const childWts = spawnedWorktreesByParent?.[s.id]
      if (childWts) {
        for (const cwt of childWts) visitWorktree(cwt)
      }
    }
  }
  const visitNode = (n: SessionSpawnTreeNode) => {
    if (bestRank === 4) return
    for (const child of n.children) {
      consider(agentStates[child.session.id] ?? 'idle')
      if (bestRank === 4) return
      visitNode(child)
    }
    if (n.races) {
      for (const race of n.races) {
        for (const wt of race.worktrees) visitWorktree(wt)
      }
    }
    if (n.worktrees) {
      for (const wt of n.worktrees) visitWorktree(wt)
    }
  }
  visitNode(node)
  return best
}

export interface SessionExpandTargetKeys {
  expandKeys: string[]
  iterKeys: string[]
}

/**
 * 递归查找目标代理在侧栏分区树中的全部待展开折叠键（项目分组、派生父代理、赛马组、worktree 分支、Loop 轮次）。
 */
export function findSessionExpandKeys(
  sections: readonly SidebarSection[],
  targetId: string,
): SessionExpandTargetKeys | null {
  const findInWorktree = (
    wt: SessionWorktreeGroup,
    spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
    spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
    visited?: Set<string>,
  ): SessionExpandTargetKeys | null => {
    const seen = visited ?? new Set<string>()
    if (seen.has(wt.key)) return null
    seen.add(wt.key)
    const inStandalone = findInSessionList(wt.sessions, spawnedWorktreesByParent, spawnedRacesByParent, seen)
    if (inStandalone) {
      return {
        expandKeys: [wt.key, ...inStandalone.expandKeys],
        iterKeys: inStandalone.iterKeys,
      }
    }
    if (wt.pipeline?.steps.some((step) => step.session.id === targetId)) {
      return { expandKeys: [wt.key], iterKeys: [] }
    }
    if (wt.pipelineLoop) {
      const hitIter = wt.pipelineLoop.iterations.find((iter) =>
        iter.steps.some((step) => step.session.id === targetId),
      )
      if (hitIter) {
        return { expandKeys: [wt.key], iterKeys: [hitIter.key] }
      }
    }
    return null
  }

  const findInRace = (
    race: SessionRaceGroup,
    spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
    spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
    visited?: Set<string>,
  ): SessionExpandTargetKeys | null => {
    for (const wt of race.worktrees) {
      const hit = findInWorktree(wt, spawnedWorktreesByParent, spawnedRacesByParent, visited)
      if (hit) {
        return {
          expandKeys: [race.key, ...hit.expandKeys],
          iterKeys: hit.iterKeys,
        }
      }
    }
    return null
  }

  const findInTreeNodes = (
    nodes: readonly SessionSpawnTreeNode[],
    spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
    spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
    visited?: Set<string>,
  ): SessionExpandTargetKeys | null => {
    for (const node of nodes) {
      if (node.session.id === targetId) {
        return { expandKeys: [], iterKeys: [] }
      }
      if (node.children.length > 0) {
        const hit = findInTreeNodes(node.children, spawnedWorktreesByParent, spawnedRacesByParent, visited)
        if (hit) {
          return {
            expandKeys: [spawnGroupKey(node.session.id), ...hit.expandKeys],
            iterKeys: hit.iterKeys,
          }
        }
      }
      if (node.races) {
        for (const race of node.races) {
          const hit = findInRace(race, spawnedWorktreesByParent, spawnedRacesByParent, visited)
          if (hit) {
            return {
              expandKeys: [spawnGroupKey(node.session.id), ...hit.expandKeys],
              iterKeys: hit.iterKeys,
            }
          }
        }
      }
      if (node.worktrees) {
        for (const wt of node.worktrees) {
          const hit = findInWorktree(wt, spawnedWorktreesByParent, spawnedRacesByParent, visited)
          if (hit) {
            return {
              expandKeys: [spawnGroupKey(node.session.id), ...hit.expandKeys],
              iterKeys: hit.iterKeys,
            }
          }
        }
      }
    }
    return null
  }

  const findInSessionList = (
    rows: readonly SessionListItem[],
    spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
    spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
    visited?: Set<string>,
  ): SessionExpandTargetKeys | null => {
    if (!rows.length) return null
    const tree = buildSessionSpawnTree(rows, { spawnedWorktreesByParent, spawnedRacesByParent })
    return findInTreeNodes(tree, spawnedWorktreesByParent, spawnedRacesByParent, visited)
  }

  for (const section of sections) {
    for (const group of section.groups ?? []) {
      const hitInSessions = findInSessionList(
        group.sessions,
        group.spawnedWorktreesByParent,
        group.spawnedRacesByParent,
      )
      if (hitInSessions) {
        return {
          expandKeys: [group.key, ...hitInSessions.expandKeys],
          iterKeys: hitInSessions.iterKeys,
        }
      }
      for (const race of group.races ?? []) {
        const hit = findInRace(race, group.spawnedWorktreesByParent, group.spawnedRacesByParent)
        if (hit) {
          return {
            expandKeys: [group.key, ...hit.expandKeys],
            iterKeys: hit.iterKeys,
          }
        }
      }
      for (const wt of group.worktrees ?? []) {
        const hit = findInWorktree(wt, group.spawnedWorktreesByParent, group.spawnedRacesByParent)
        if (hit) {
          return {
            expandKeys: [group.key, ...hit.expandKeys],
            iterKeys: hit.iterKeys,
          }
        }
      }
    }
    if (section.sessions?.length) {
      const hit = findInSessionList(section.sessions)
      if (hit) return hit
    }
  }
  return null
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
  /** Top-level racing sub-groups under this repository (`repo -> race -> worktree -> agent`; omitted when none exist). */
  races?: SessionRaceGroup[]
  /** Top-level regular/pipeline linked git worktree sub-groups (`repo -> worktree -> agent`; omitted when none exist). */
  worktrees?: SessionWorktreeGroup[]
  /** Linked worktree sub-groups attached beneath their visible spawning parent agent (`parentAgentId -> worktrees`). */
  spawnedWorktreesByParent?: Record<string, SessionWorktreeGroup[]>
  /** Racing sub-groups attached beneath their visible spawning parent agent (`parentAgentId -> races`). */
  spawnedRacesByParent?: Record<string, SessionRaceGroup[]>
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

/** 返回该分组包含的全部代理数量（含主仓代理、顶层赛马/worktree 与挂载在父代理下的赛马/worktree）。 */
export function countSidebarGroupSessions(
  group: Pick<
    SessionSidebarGroup,
    'sessions' | 'races' | 'worktrees' | 'spawnedRacesByParent' | 'spawnedWorktreesByParent'
  >,
): number {
  let total = group.sessions.length
  if (group.races) {
    for (const race of group.races) total += countRaceGroupSessions(race)
  }
  if (group.worktrees) {
    for (const wt of group.worktrees) total += countWorktreeGroupSessions(wt)
  }
  if (group.spawnedRacesByParent) {
    for (const races of Object.values(group.spawnedRacesByParent)) {
      for (const race of races) total += countRaceGroupSessions(race)
    }
  }
  if (group.spawnedWorktreesByParent) {
    for (const worktrees of Object.values(group.spawnedWorktreesByParent)) {
      for (const wt of worktrees) total += countWorktreeGroupSessions(wt)
    }
  }
  return total
}

/** 返回整个侧栏分区包含的唯一代理数量（收藏快捷行与下方项目分组中同时存在同一代理时不重复计数）。 */
export function countSidebarSectionSessions(section: SidebarSection): number {
  const seen = new Set<string>()
  const addWorktree = (wt: SessionWorktreeGroup) => {
    for (const s of wt.sessions) seen.add(s.id)
    if (wt.pipeline) {
      for (const step of wt.pipeline.steps) seen.add(step.session.id)
    }
    if (wt.pipelineLoop) {
      for (const iter of wt.pipelineLoop.iterations) {
        for (const step of iter.steps) seen.add(step.session.id)
      }
    }
  }
  const addRace = (race: SessionRaceGroup) => {
    for (const wt of race.worktrees) addWorktree(wt)
  }
  if (section.sessions) {
    for (const s of section.sessions) seen.add(s.id)
  }
  if (section.groups) {
    for (const group of section.groups) {
      for (const s of group.sessions) seen.add(s.id)
      if (group.races) {
        for (const race of group.races) addRace(race)
      }
      if (group.worktrees) {
        for (const wt of group.worktrees) addWorktree(wt)
      }
      if (group.spawnedRacesByParent) {
        for (const races of Object.values(group.spawnedRacesByParent)) {
          for (const race of races) addRace(race)
        }
      }
      if (group.spawnedWorktreesByParent) {
        for (const worktrees of Object.values(group.spawnedWorktreesByParent)) {
          for (const wt of worktrees) addWorktree(wt)
        }
      }
    }
  }
  return seen.size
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
  /**
   * 为 true（默认）时，已收藏（`pinned: true`）代理免疫状态/快捷筛选；
   * 为 false 时，所有代理（含已收藏）一律按常规状态/收藏/快捷筛选规则过滤（用于顶部已有独立收藏快捷区时的下方常规分组）。
   */
  preservePinned?: boolean
}

/**
 * 代理区筛选：
 * - 当 `preservePinned !== false` 时，已收藏（`pinned: true`）代理始终保留显示，不被状态/收藏/快捷状态筛选过滤隐藏；
 * - 其余代理（或 `preservePinned === false` 时的全部代理）按 status / starred / quickFilter 规则过滤。
 */
export function filterSidebarSessions(
  sessions: SessionListItem[],
  agentStates: Readonly<Record<string, AgentActivityState>>,
  options: SidebarSessionFilterOptions,
): SessionListItem[] {
  const status = options.status ?? 'all'
  const starred = options.starred ?? 'all'
  const quickFilter = options.quickFilter ?? 'all'
  const preservePinned = options.preservePinned !== false
  return sessions.filter((item) => {
    if (preservePinned && item.pinned) return true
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

function listDirectWorktreeSessions(wt: SessionWorktreeGroup): SessionListItem[] {
  const out: SessionListItem[] = []
  if (wt.pipeline) {
    for (const step of wt.pipeline.steps) out.push(step.session)
  }
  if (wt.pipelineLoop) {
    // Prefer earliest iteration first so root spawning parent of the loop is detected deterministically
    const sortedIters = [...wt.pipelineLoop.iterations].sort((a, b) => a.iteration - b.iteration)
    for (const iter of sortedIters) {
      for (const step of iter.steps) out.push(step.session)
    }
  }
  for (const s of wt.sessions) out.push(s)
  return out
}

function resolveExternalSpawnParentForSessions(
  sessions: readonly SessionListItem[],
  internalIds: ReadonlySet<string>,
  hostableParentIds: ReadonlySet<string>,
): string | undefined {
  for (const s of sessions) {
    const pid = resolveSpawnParentId(s)
    if (!pid || internalIds.has(pid)) continue
    if (hostableParentIds.has(pid)) return pid
  }
  return undefined
}

function resolveExternalSpawnParentForWorktree(
  wt: SessionWorktreeGroup,
  hostableParentIds: ReadonlySet<string>,
): string | undefined {
  const all = listDirectWorktreeSessions(wt)
  const internalIds = new Set(all.map((s) => s.id))
  return resolveExternalSpawnParentForSessions(all, internalIds, hostableParentIds)
}

function resolveExternalSpawnParentForRace(
  race: SessionRaceGroup,
  hostableParentIds: ReadonlySet<string>,
): string | undefined {
  const all: SessionListItem[] = []
  for (const wt of race.worktrees) {
    all.push(...listDirectWorktreeSessions(wt))
  }
  const internalIds = new Set(all.map((s) => s.id))
  return resolveExternalSpawnParentForSessions(all, internalIds, hostableParentIds)
}

/**
 * 在同一个仓库分组内，保留所有 linked worktree（普通 / 流水线 / Loop）与赛马组（`race`）完整结构，
 * 仅将由同组内可见父代理 spawn 的 worktree / race 挂载到父代理的 `spawnedWorktreesByParent` / `spawnedRacesByParent` 下，
 * 渲染时在父代理下方多缩进一层展示完整的分支/赛马组件；
 * 若存在跨 worktree 环路则自动保留在仓库顶层，绝不丢项、绝不重复。
 */
function attachSameGroupSpawnedSubgroups(group: SessionSidebarGroup): void {
  const hasWorktrees = Boolean(group.worktrees?.length)
  const hasRaces = Boolean(group.races?.length)
  if (!hasWorktrees && !hasRaces) return

  // Only sessions rendered via WindowedSessionList can host nested subgroups
  const hostableParentIds = new Set<string>()
  const containerKeyOfSession = new Map<string, string>()

  for (const s of group.sessions) {
    hostableParentIds.add(s.id)
  }
  for (const wt of group.worktrees ?? []) {
    for (const s of wt.sessions) {
      hostableParentIds.add(s.id)
      containerKeyOfSession.set(s.id, wt.key)
    }
    if (wt.pipeline) {
      for (const step of wt.pipeline.steps) containerKeyOfSession.set(step.session.id, wt.key)
    }
    if (wt.pipelineLoop) {
      for (const iter of wt.pipelineLoop.iterations) {
        for (const step of iter.steps) containerKeyOfSession.set(step.session.id, wt.key)
      }
    }
  }
  for (const race of group.races ?? []) {
    for (const wt of race.worktrees) {
      for (const s of wt.sessions) {
        hostableParentIds.add(s.id)
        containerKeyOfSession.set(s.id, race.key)
      }
      if (wt.pipeline) {
        for (const step of wt.pipeline.steps) containerKeyOfSession.set(step.session.id, race.key)
      }
      if (wt.pipelineLoop) {
        for (const iter of wt.pipelineLoop.iterations) {
          for (const step of iter.steps) containerKeyOfSession.set(step.session.id, race.key)
        }
      }
    }
  }

  if (hostableParentIds.size === 0) return

  const attachedParentOfContainer = new Map<string, string>()
  const wouldCreateCycle = (containerKey: string, parentAgentId: string): boolean => {
    const visited = new Set<string>([containerKey])
    let curAgent: string | undefined = parentAgentId
    while (curAgent) {
      const holder = containerKeyOfSession.get(curAgent)
      if (!holder) return false
      if (visited.has(holder)) return true
      visited.add(holder)
      curAgent = attachedParentOfContainer.get(holder)
    }
    return false
  }

  const spawnedWorktreesByParent: Record<string, SessionWorktreeGroup[]> = {}
  const spawnedRacesByParent: Record<string, SessionRaceGroup[]> = {}

  if (group.races?.length) {
    const remainingRaces: SessionRaceGroup[] = []
    for (const race of group.races) {
      const pid = resolveExternalSpawnParentForRace(race, hostableParentIds)
      if (pid && !wouldCreateCycle(race.key, pid)) {
        attachedParentOfContainer.set(race.key, pid)
        ;(spawnedRacesByParent[pid] ??= []).push(race)
      } else {
        remainingRaces.push(race)
      }
    }
    if (remainingRaces.length > 0) group.races = remainingRaces
    else delete group.races
  }

  if (group.worktrees?.length) {
    const remainingWorktrees: SessionWorktreeGroup[] = []
    for (const wt of group.worktrees) {
      const pid = resolveExternalSpawnParentForWorktree(wt, hostableParentIds)
      if (pid && !wouldCreateCycle(wt.key, pid)) {
        attachedParentOfContainer.set(wt.key, pid)
        ;(spawnedWorktreesByParent[pid] ??= []).push(wt)
      } else {
        remainingWorktrees.push(wt)
      }
    }
    if (remainingWorktrees.length > 0) group.worktrees = remainingWorktrees
    else delete group.worktrees
  }

  for (const list of Object.values(spawnedWorktreesByParent)) {
    list.sort(compareWorktreeGroups)
  }
  for (const list of Object.values(spawnedRacesByParent)) {
    list.sort((a, b) => b.updatedAt - a.updatedAt || a.label.localeCompare(b.label))
  }

  if (Object.keys(spawnedWorktreesByParent).length > 0) {
    group.spawnedWorktreesByParent = spawnedWorktreesByParent
  } else {
    delete group.spawnedWorktreesByParent
  }
  if (Object.keys(spawnedRacesByParent).length > 0) {
    group.spawnedRacesByParent = spawnedRacesByParent
  } else {
    delete group.spawnedRacesByParent
  }
}

function sortGroupSessions(group: SessionSidebarGroup) {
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
      const wtUpdatedAt = sortWorktreeGroup(wt)
      if (wtUpdatedAt > updatedAt) updatedAt = wtUpdatedAt
    }
    group.worktrees.sort(compareWorktreeGroups)
  }
  attachSameGroupSpawnedSubgroups(group)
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
          if (meta.targetBranch) wtGroup.targetBranch = meta.targetBranch
          if (meta.aheadCount !== undefined) wtGroup.aheadCount = meta.aheadCount
        } else {
          if (!wtGroup.targetBranch && meta.targetBranch) {
            wtGroup.targetBranch = meta.targetBranch
          }
          if (
            wtGroup.worktreeStatus === 'unmerged' &&
            wtGroup.aheadCount === undefined &&
            meta.worktreeStatus === 'unmerged' &&
            meta.aheadCount !== undefined
          ) {
            wtGroup.aheadCount = meta.aheadCount
          }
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

/** 代理分区：可在分组上方携带单行常驻收藏快捷区，并在下方保留完整项目/时间分组（不抽离已收藏代理）。 */
export interface SidebarSection {
  kind: SidebarSectionKind
  label: string
  /** 直接展示在分区标题正下方的单行会话（如收藏快捷区，或不分组模式下的平铺列表）。 */
  sessions?: SessionListItem[]
  /** 分区下的分组列表（如项目分组，照常保留已收藏代理及其派生子树）。 */
  groups?: SessionSidebarGroup[]
}

export interface BuildSidebarSectionsOptions {
  /** 显式传入的顶部常驻收藏快捷列表（通常取自未经过状态筛选的全量 sessions，实现收藏快捷区免疫状态筛选）。 */
  starredSessions?: SessionListItem[]
}

/**
 * 代理区：
 * - 已收藏（`pinned: true`）的代理在「代理」标题正下方作为常驻单行快捷区展示（`section.sessions`），位于所有项目分组之上；
 * - 同时，所有代理（含已收藏代理）照常保留在下方 `📁 项目` 分组中，不抽离删除，保证父代理及其派生子代理/worktree 树完整无断链。
 */
export function buildSidebarSections(
  sessions: SessionListItem[],
  opts?: BuildSidebarSectionsOptions,
): SidebarSection[] {
  const starredSessions = [
    ...(opts?.starredSessions ?? sessions.filter((item) => Boolean(item.pinned))),
  ].sort(compareSessionRows)
  return [
    {
      kind: 'project',
      label: t('groups.agentsSection', undefined, { ns: SESSION_VIEW_I18N_NS }),
      ...(starredSessions.length > 0 ? { sessions: starredSessions } : {}),
      groups: groupSessionsByProject(sessions),
    },
  ]
}

export function folderNameFromPath(path: string) {
  const cleaned = path.replace(/[\\/]+$/, '')
  const parts = cleaned.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) || path
}
