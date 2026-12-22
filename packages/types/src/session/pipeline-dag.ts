import type { AgentActivityState, HostAgentState } from './index.ts'

export type PipelineHandoffMode = 'manual' | 'auto'

export const PIPELINE_UNGROUPED_WORKTREE_KEY = '__ungrouped__'

export interface PipelineNodeInput {
  id: string
  title?: string
  dependsOn?: readonly string[]
  pipelineTitle?: string
  pipelinePrompt?: string
  handoffMode?: PipelineHandoffMode
  handoffTriggeredFrom?: Readonly<Record<string, number>>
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
 * - `pipelines`: undirected connected components of size >= 2, topologically layered with defensive cycle breaking.
 * - `standalone`: isolated agents (component size < 2).
 *
 * Hard constraint: edges pointing outside `items` (e.g. another worktree or deleted agent) are strictly ignored.
 */
export function buildWorktreePipelines<T extends PipelineNodeInput>(
  items: readonly T[],
  worktreeKey: string,
): { pipelines: PipelineComponent<T>[]; standalone: T[] } {
  if (items.length < 2) {
    return { pipelines: [], standalone: [...items] }
  }

  const byId = new Map<string, T>()
  for (const item of items) {
    if (item.id && !byId.has(item.id)) byId.set(item.id, item)
  }

  // Same-worktree directed edges: parent -> child (from child.dependsOn)
  const parentsOf = new Map<string, string[]>()
  const childrenOf = new Map<string, string[]>()
  const undirected = new Map<string, Set<string>>()

  for (const id of byId.keys()) {
    parentsOf.set(id, [])
    childrenOf.set(id, [])
    undirected.set(id, new Set())
  }

  for (const item of byId.values()) {
    const rawDeps = normalizeDependsOnList(item.dependsOn, item.id)
    const validDeps: string[] = []
    for (const depId of rawDeps) {
      if (!byId.has(depId)) continue
      validDeps.push(depId)
      childrenOf.get(depId)!.push(item.id)
      undirected.get(item.id)!.add(depId)
      undirected.get(depId)!.add(item.id)
    }
    parentsOf.set(item.id, validDeps)
  }

  const visited = new Set<string>()
  const pipelines: PipelineComponent<T>[] = []
  const standalone: T[] = []

  for (const item of byId.values()) {
    if (visited.has(item.id)) continue
    const compIds: string[] = []
    const queue = [item.id]
    visited.add(item.id)
    while (queue.length > 0) {
      const cur = queue.shift()!
      compIds.push(cur)
      for (const neighbor of undirected.get(cur)!) {
        if (!visited.has(neighbor)) {
          visited.add(neighbor)
          queue.push(neighbor)
        }
      }
    }

    if (compIds.length < 2) {
      standalone.push(item)
      continue
    }

    // Kahn's topological sort with defensive cycle breaking (guaranteed termination)
    const remaining = new Set<string>(compIds)
    const inDegree = new Map<string, number>()
    for (const id of compIds) {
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

    pipelines.push({
      key: pipelineGroupKey(worktreeKey, rootAgentId),
      worktreeKey,
      rootAgentId,
      title,
      nodes,
      edges,
      hadCycle,
    })
  }

  return { pipelines, standalone }
}
