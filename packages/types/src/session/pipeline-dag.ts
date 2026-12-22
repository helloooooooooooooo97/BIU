import type { AgentActivityState, HostAgentState, SessionAcpConfig, SessionRuntime } from './index.ts'

export type PipelineHandoffMode = 'manual' | 'auto'

export const PIPELINE_UNGROUPED_WORKTREE_KEY = '__ungrouped__'

export const PIPELINE_LOOP_MIN_ITERATIONS = 1
export const PIPELINE_LOOP_MAX_ITERATIONS = 20
export const PIPELINE_LOOP_DEFAULT_MAX_ITERATIONS = 3

export type PipelineLoopMode = 'manual' | 'auto'
export type PipelineLoopStatus = 'running' | 'paused_manual' | 'completed' | 'stopped'
export type PipelineLoopIterationStatus = 'running' | 'completed' | 'error' | 'cancelled' | 'stopped'
export type PipelineLoopStopReason =
  | 'max_iterations'
  | 'converged'
  | 'no_changes'
  | 'node_error'
  | 'node_cancelled'
  | 'user_stopped'

/** 单节点模板快照：保存在 PipelineLoopRun 中，确保即使旧轮节点被编辑/删除也能可靠克隆下一轮 */
export interface PipelineLoopTemplateNode {
  slotId: string
  title: string
  dependsOnSlots: string[]
  pipelinePrompt?: string
  handoffMode?: PipelineHandoffMode
  runtime?: SessionRuntime
  acp?: SessionAcpConfig
  provider?: 'deepseek' | 'openai' | 'anthropic'
  model?: string
  templateId?: string
  agentMode?: 'standard' | 'minimal' | 'file' | 'plan'
  systemPrompt?: string
  skills?: string[]
  tools?: string[]
  extraTools?: string[]
  maxSteps?: number
  autoCompactInputTokens?: number
  locale?: 'zh-CN' | 'en-US'
}

export interface PipelineLoopIterationRecord {
  iteration: number
  status: PipelineLoopIterationStatus
  rootAgentId: string
  nodeIds: string[]
  slotToAgentId: Record<string, string>
  startedAt: number
  endedAt?: number
  startGitFingerprint?: string
  endGitFingerprint?: string
  noCodeChange?: boolean
  convergedSignal?: boolean
  ledgerSummary?: string
  stopReason?: PipelineLoopStopReason
}

export interface PipelineLoopRun {
  loopRunId: string
  workspaceId: string
  worktreeKey: string
  worktreePath?: string
  title: string
  status: PipelineLoopStatus
  stopReason?: PipelineLoopStopReason
  loopMode: PipelineLoopMode
  maxIterations: number
  stopOnNoChange: boolean
  currentIteration: number
  seedPrompt: string
  templateNodes: PipelineLoopTemplateNode[]
  iterations: PipelineLoopIterationRecord[]
  accountId?: string
  createdAt: number
  updatedAt: number
}

/** 下发给前端列表/侧边栏的轻量只读摘要（由 GET /api/agents 从内存缓存 O(1) 附带） */
export interface PipelineLoopBrief {
  loopRunId: string
  iteration: number
  maxIterations: number
  loopMode: PipelineLoopMode
  status: PipelineLoopStatus
  currentIteration: number
  stopReason?: PipelineLoopStopReason
}

export interface PipelineLoopDagIterationSummary {
  iteration: number
  status: PipelineLoopIterationStatus
  rootAgentId: string
  nodeCount: number
  startedAt: number
  endedAt?: number
  noCodeChange?: boolean
  convergedSignal?: boolean
  ledgerSummary?: string
  stopReason?: PipelineLoopStopReason
}

export interface PipelineLoopDagInfo {
  loopRunId: string
  status: PipelineLoopStatus
  stopReason?: PipelineLoopStopReason
  loopMode: PipelineLoopMode
  maxIterations: number
  stopOnNoChange: boolean
  currentIteration: number
  viewedIteration: number
  seedPrompt: string
  iterations: PipelineLoopDagIterationSummary[]
}

export interface PipelineNodeInput {
  id: string
  title?: string
  dependsOn?: readonly string[]
  pipelineTitle?: string
  pipelinePrompt?: string
  handoffMode?: PipelineHandoffMode
  handoffTriggeredFrom?: Readonly<Record<string, number>>
  loopRunId?: string
  loopIteration?: number
  projectPath?: string | null
  createdAt?: number
  updatedAt?: number
  lastMessageAt?: number
}

export interface PipelineTopologyNode<T extends PipelineNodeInput = PipelineNodeInput> {
  item: T
  id: string
  /** 1-indexed topological layer (roots = 1, downstream = max(parent.layer) + 1). */
  layer: number
  /** Valid same-worktree upstream dependency IDs. */
  dependsOn: string[]
  /** Valid same-worktree downstream dependent IDs. */
  dependents: string[]
}

export interface PipelineEdge {
  from: string
  to: string
}

export interface PipelineComponent<T extends PipelineNodeInput = PipelineNodeInput> {
  /** Collapse-store key (`pipeline:<worktreeKey>:<rootAgentId>`). */
  key: string
  worktreeKey: string
  rootAgentId: string
  title: string
  nodes: PipelineTopologyNode<T>[]
  edges: PipelineEdge[]
  /** True when persisted data contained a cycle and defensive cycle-breaking was applied. */
  hadCycle: boolean
}

export function normalizePipelineWorktreeKey(projectPath?: string | null): string {
  const raw = typeof projectPath === 'string' ? projectPath.trim() : ''
  if (!raw) return PIPELINE_UNGROUPED_WORKTREE_KEY
  if (/^[\\/]+$/.test(raw)) return raw[0]!
  if (/^[A-Za-z]:[\\/]+$/.test(raw)) return `${raw.slice(0, 2)}${raw[2]!}`
  return raw.replace(/[\\/]+$/, '') || PIPELINE_UNGROUPED_WORKTREE_KEY
}

export function pipelineGroupKey(worktreeKey: string, rootAgentId: string): string {
  return `pipeline:${worktreeKey}:${rootAgentId}`
}

/**
 * Parses `<name>` from a strict `pipeline/<name>` branch name (symmetric with `parseRaceBranchTopic`).
 * Non-`pipeline/` branches (`feat/*`, `fix/*`, `main`, `race/*`, empty) return `undefined`.
 */
export function parsePipelineBranchName(branch?: string | null): string | undefined {
  const trimmed = typeof branch === 'string' ? branch.trim() : ''
  if (!trimmed || !trimmed.startsWith('pipeline/')) return undefined
  const rest = trimmed.slice('pipeline/'.length).replace(/^\/+|\/+$/g, '').trim()
  if (!rest || /\s/.test(rest)) return undefined
  return rest
}

/** Returns true strictly when `branch` follows the `pipeline/<name>` prefix convention. */
export function isPipelineBranch(branch?: string | null): boolean {
  return parsePipelineBranchName(branch) !== undefined
}

export function pipelineLoopGroupKey(worktreeKey: string, loopRunId: string): string {
  return `pipeline-loop:${worktreeKey}:${loopRunId}`
}

export function pipelineLoopIterKey(worktreeKey: string, loopRunId: string, iteration: number): string {
  return `pipeline-loop-iter:${worktreeKey}:${loopRunId}:${iteration}`
}

export function normalizePipelineLoopMode(value: unknown): PipelineLoopMode | undefined {
  if (value === 'auto' || value === 'manual') return value
  return undefined
}

export function normalizeLoopMaxIterations(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(n)) return PIPELINE_LOOP_DEFAULT_MAX_ITERATIONS
  return Math.min(PIPELINE_LOOP_MAX_ITERATIONS, Math.max(PIPELINE_LOOP_MIN_ITERATIONS, Math.floor(n)))
}

export function normalizeLoopIteration(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(n) || n < 1) return undefined
  return Math.min(1000, Math.floor(n))
}

export function normalizeDependsOnList(value: unknown, selfId?: string): string[] {
  if (!Array.isArray(value)) return []
  const self = typeof selfId === 'string' ? selfId.trim() : ''
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of value) {
    const id = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim()
    if (!id || id === self || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= 64) break
  }
  return out
}

export function normalizeHandoffMode(value: unknown): PipelineHandoffMode | undefined {
  if (value === 'auto' || value === 'manual') return value
  return undefined
}

export function normalizeHandoffTriggeredFrom(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, number> = {}
  for (const [rawKey, rawVal] of Object.entries(value as Record<string, unknown>)) {
    const key = String(rawKey).trim().slice(0, 128)
    const ts = typeof rawVal === 'number' && Number.isFinite(rawVal) && rawVal > 0 ? Math.floor(rawVal) : 0
    if (!key || !ts) continue
    out[key] = ts
    if (Object.keys(out).length >= 128) break
  }
  return Object.keys(out).length ? out : undefined
}

/**
 * Checks whether setting `nodeId.dependsOn = nextDependsOn` would introduce a directed cycle
 * (including self-dependency `nodeId -> nodeId`).
 *
 * Directed edge convention: `B.dependsOn` includes `A` means `A -> B`.
 * Returns the detected cycle node ID chain when a cycle is found, or `null` if acyclic.
 */
export function detectDependsOnCycle(
  nodeId: string,
  nextDependsOn: readonly string[],
  existingDepsById: ReadonlyMap<string, readonly string[] | undefined>,
): string[] | null {
  const target = nodeId.trim()
  if (!target) return null
  const cleanedNext = nextDependsOn.map((item) => String(item ?? '').trim()).filter(Boolean)
  for (const dep of cleanedNext) {
    if (dep === target) return [target, target]
  }

  // Walk backwards through dependencies (parent pointers): if any ancestor reaches `target`,
  // adding `dep -> target` closes a cycle `target -> ... -> dep -> target`.
  const visited = new Set<string>()
  const path: string[] = []

  const dfs = (cur: string): string[] | null => {
    if (cur === target) {
      return [...path, target]
    }
    if (visited.has(cur)) return null
    visited.add(cur)
    path.push(cur)
    const parents = existingDepsById.get(cur)
    if (parents?.length) {
      for (const rawParent of parents) {
        const parent = String(rawParent ?? '').trim()
        if (!parent) continue
        const found = dfs(parent)
        if (found) return found
      }
    }
    path.pop()
    return null
  }

  for (const dep of cleanedNext) {
    const found = dfs(dep)
    if (found) {
      // `found` is [dep, ..., target] walking backwards along dependsOn; reverse to show forward A -> ... -> A.
      return [target, ...found.reverse()]
    }
  }
  return null
}

/** Strictly matches `lastTurnEndReason === "complete"` (case-insensitive trim). */
export function isPipelineTurnComplete(reason?: string | null): boolean {
  return typeof reason === 'string' && reason.trim().toLowerCase() === 'complete'
}

/**
 * Determines whether a pipeline node has completed its turn successfully.
 * Active (`working`/`waiting`) or `error` nodes are never considered completed.
 */
export function isPipelineNodeCompleted(input: {
  state?: AgentActivityState | HostAgentState
  lastTurnEndReason?: string | null
}): boolean {
  if (input.state === 'working' || input.state === 'waiting' || input.state === 'error') {
    return false
  }
  return isPipelineTurnComplete(input.lastTurnEndReason)
}

function nodeTieOrder(a: PipelineNodeInput, b: PipelineNodeInput): number {
  const ca = typeof a.createdAt === 'number' && a.createdAt > 0 ? a.createdAt : Number.MAX_SAFE_INTEGER
  const cb = typeof b.createdAt === 'number' && b.createdAt > 0 ? b.createdAt : Number.MAX_SAFE_INTEGER
  if (ca !== cb) return ca - cb
  const ua = typeof a.updatedAt === 'number' && a.updatedAt > 0 ? a.updatedAt : 0
  const ub = typeof b.updatedAt === 'number' && b.updatedAt > 0 ? b.updatedAt : 0
  if (ua !== ub) return ua - ub
  return a.id.localeCompare(b.id)
}

/**
 * Partitions agents within a SINGLE worktree into:
 * - `pipelines`: AT MOST ONE unified DAG containing all participating agents (nodes with valid same-worktree
 *   `dependsOn` edges or carrying a `loopRunId`). Disconnected chains in the same worktree are kept as parallel
 *   swimlanes inside the single DAG and NEVER split into multiple pipelines.
 * - `standalone`: isolated agents with no same-worktree edges and no `loopRunId`.
 *
 * Hard constraint: edges pointing outside `items` (e.g. another worktree or deleted agent) are strictly ignored.
 */
export function buildWorktreePipelines<T extends PipelineNodeInput>(
  items: readonly T[],
  worktreeKey: string,
): { pipelines: PipelineComponent<T>[]; standalone: T[] } {
  if (items.length === 0) {
    return { pipelines: [], standalone: [] }
  }

  const byId = new Map<string, T>()
  for (const item of items) {
    if (item.id && !byId.has(item.id)) byId.set(item.id, item)
  }

  // Same-worktree directed edges: parent -> child (from child.dependsOn)
  const parentsOf = new Map<string, string[]>()
  const childrenOf = new Map<string, string[]>()

  for (const id of byId.keys()) {
    parentsOf.set(id, [])
    childrenOf.set(id, [])
  }

  for (const item of byId.values()) {
    const rawDeps = normalizeDependsOnList(item.dependsOn, item.id)
    const validDeps: string[] = []
    for (const depId of rawDeps) {
      if (!byId.has(depId)) continue
      validDeps.push(depId)
      childrenOf.get(depId)!.push(item.id)
    }
    parentsOf.set(item.id, validDeps)
  }

  const participantIds: string[] = []
  const standalone: T[] = []
  for (const item of byId.values()) {
    const hasEdge = parentsOf.get(item.id)!.length > 0 || childrenOf.get(item.id)!.length > 0
    const hasLoop = Boolean(item.loopRunId?.trim())
    if (hasEdge || hasLoop) {
      participantIds.push(item.id)
    } else {
      standalone.push(item)
    }
  }

  if (participantIds.length === 0 || (participantIds.length < 2 && !byId.get(participantIds[0]!)?.loopRunId?.trim())) {
    return { pipelines: [], standalone: [...byId.values()] }
  }

  // Kahn's topological sort over ALL participating nodes as ONE unified DAG (guaranteed termination)
  const remaining = new Set<string>(participantIds)
  const inDegree = new Map<string, number>()
  for (const id of participantIds) {
    inDegree.set(id, parentsOf.get(id)!.length)
  }

  const topoOrder: string[] = []
  const brokenEdges = new Set<string>()
  let hadCycle = false

  while (remaining.size > 0) {
    const ready: T[] = []
    for (const id of remaining) {
      if ((inDegree.get(id) ?? 0) === 0) {
        ready.push(byId.get(id)!)
      }
    }

    if (ready.length === 0) {
      // Defensive cycle break: choose remaining node with smallest in-degree, then deterministic tie-breaker.
      hadCycle = true
      const candidates = [...remaining].map((id) => byId.get(id)!)
      candidates.sort(
        (a, b) => (inDegree.get(a.id) ?? 0) - (inDegree.get(b.id) ?? 0) || nodeTieOrder(a, b),
      )
      const chosen = candidates[0]!
      for (const parentId of parentsOf.get(chosen.id)!) {
        if (remaining.has(parentId)) {
          brokenEdges.add(`${parentId}->${chosen.id}`)
        }
      }
      inDegree.set(chosen.id, 0)
      ready.push(chosen)
    }

    ready.sort(nodeTieOrder)
    const next = ready[0]!
    remaining.delete(next.id)
    topoOrder.push(next.id)

    for (const childId of childrenOf.get(next.id)!) {
      if (!remaining.has(childId)) continue
      inDegree.set(childId, Math.max(0, (inDegree.get(childId) ?? 1) - 1))
    }
  }

  const layerById = new Map<string, number>()
  const orderIdxById = new Map<string, number>()
  const effectiveParents = new Map<string, string[]>()
  const effectiveChildren = new Map<string, string[]>()
  for (const id of topoOrder) {
    effectiveParents.set(id, [])
    effectiveChildren.set(id, [])
  }

  topoOrder.forEach((id, idx) => {
    orderIdxById.set(id, idx)
    const validParents = parentsOf
      .get(id)!
      .filter((parentId) => !brokenEdges.has(`${parentId}->${id}`) && layerById.has(parentId))
    effectiveParents.set(id, validParents)
    for (const parentId of validParents) {
      effectiveChildren.get(parentId)!.push(id)
    }
    const maxParentLayer = validParents.reduce((max, p) => Math.max(max, layerById.get(p) ?? 0), 0)
    layerById.set(id, maxParentLayer + 1)
  })

  const nodes: PipelineTopologyNode<T>[] = topoOrder.map((id) => ({
    item: byId.get(id)!,
    id,
    layer: layerById.get(id) ?? 1,
    dependsOn: effectiveParents.get(id)!,
    dependents: effectiveChildren.get(id)!,
  }))

  // Sort flat list by topological layer, then earliest parent order, then tie-breaker
  nodes.sort((a, b) => {
    if (a.layer !== b.layer) return a.layer - b.layer
    const aParent = a.dependsOn.reduce((min, p) => Math.min(min, orderIdxById.get(p) ?? 9999), 9999)
    const bParent = b.dependsOn.reduce((min, p) => Math.min(min, orderIdxById.get(p) ?? 9999), 9999)
    if (aParent !== bParent) return aParent - bParent
    return nodeTieOrder(a.item, b.item)
  })

  const edges: PipelineEdge[] = []
  for (const node of nodes) {
    for (const parentId of node.dependsOn) {
      edges.push({ from: parentId, to: node.id })
    }
  }

  const rootNode = nodes[0]!
  const rootAgentId = rootNode.id
  const explicitTitle =
    rootNode.item.pipelineTitle?.trim() ||
    nodes.find((n) => n.item.pipelineTitle?.trim())?.item.pipelineTitle?.trim()
  const title = explicitTitle || rootNode.item.title?.trim() || rootAgentId

  return {
    pipelines: [
      {
        key: pipelineGroupKey(worktreeKey, rootAgentId),
        worktreeKey,
        rootAgentId,
        title,
        nodes,
        edges,
        hadCycle,
      },
    ],
    standalone,
  }
}
