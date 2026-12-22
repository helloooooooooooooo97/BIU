import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Context } from 'cordis'
import { currentTenantScope } from '@biu/host-runtime/data-paths'
import { getAccountPort, getAgentDispatchPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import {
  PIPELINE_UNGROUPED_WORKTREE_KEY,
  buildWorktreePipelines,
  detectDependsOnCycle,
  isPipelineBranch,
  isPipelineNodeCompleted,
  isPipelineTurnComplete,
  normalizeDependsOnList,
  normalizePipelineWorktreeKey,
  type HostAgentState,
  type HostAgentStateSnapshot,
  type MessageSender,
  type PipelineHandoffMode,
  type PipelineLoopDagInfo,
  type PipelineNodeInput,
  type SessionEvent,
  type SessionRecord,
  type SessionSummary,
} from '@biu/types/session'
import { readAgentStateSnapshot } from './chat-runtime.ts'
import type { PipelineLoopStore } from './pipeline-loop-store.ts'
import { buildPipelineLoopDagInfo } from './pipeline-loop.ts'

const execFileAsync = promisify(execFile)

export const HANDOFF_REPLY_MAX_CHARS = 4000
export const HANDOFF_GIT_MAX_CHARS = 2000
export const HANDOFF_PREVIEW_REPLY_MAX_CHARS = 800
const GIT_COMMAND_TIMEOUT_MS = 3000
const MAX_TRACKED_PIPELINE_AGENTS = 4096

/**
 * Matches known engine/ACP soft-error banners emitted as `assistant/message` text
 * even when the CLI returned `stopReason: "end_turn"` (`turn/end reason="complete"`).
 */
const UPSTREAM_ENGINE_ERROR_REPLY_RE =
  /^(?:⚠\ufe0f?\s*(?:failed to construct executor\b|acp\b|error\b|execution failed\b|failed to (?:start|run|execute|initialize)\b)|acp\s*执行失败\s*[：:])/i

/**
 * Returns true when an upstream session's last formal reply clearly starts with a runtime/ACP
 * engine error prefix. Used to guard automatic handoff without blocking manual user override.
 */
export function isHandoffUpstreamErrorReply(reply: string): boolean {
  const trimmed = typeof reply === 'string' ? reply.trim() : ''
  if (!trimmed) return false
  return UPSTREAM_ENGINE_ERROR_REPLY_RE.test(trimmed)
}

export class PipelineCycleError extends Error {
  readonly code = 'PIPELINE_CYCLE' as const
  readonly cycle: string[]
  constructor(cycle: string[]) {
    super(`检测到依赖环路（${cycle.join(' → ')}），无法形成有效 DAG`)
    this.name = 'PipelineCycleError'
    this.cycle = cycle
  }
}

export class PipelineBlockedError extends Error {
  readonly code = 'PIPELINE_BLOCKED' as const
  readonly pendingIds: string[]
  constructor(pendingIds: string[]) {
    super(`前置代理尚未全部完成（待完成：${pendingIds.join(', ')}）`)
    this.name = 'PipelineBlockedError'
    this.pendingIds = pendingIds
  }
}

export interface HandoffUpstreamReply {
  agentId: string
  title: string
  reply: string
}

export interface HandoffPacketInput {
  upstreams: readonly HandoffUpstreamReply[]
  gitSummary?: string
  taskPrompt?: string
}

/**
 * Extracts ONLY the last non-empty formal `assistant/message` text from a session's events.
 * Never dumps tool payloads, intermediate reasoning, or full chat history.
 */
export function extractLastAssistantReply(
  events: readonly SessionEvent[],
  maxChars = HANDOFF_REPLY_MAX_CHARS,
): string {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (!ev || ev.type !== 'assistant/message') continue
    const text = typeof ev.text === 'string' ? ev.text.trim() : ''
    if (!text) continue
    if (text.length <= maxChars) return text
    return `${text.slice(0, maxChars)}\n…[truncated from ${text.length} chars]`
  }
  return ''
}

/**
 * Collects lightweight git workspace status (`git status --short` + `git diff --stat`) for the given worktree.
 * Fails safely to an empty string if the path is not a git repo, git is unavailable, or host paths are disabled.
 */
export async function collectWorktreeGitSummary(
  worktreePath?: string | null,
  opts?: { allowHostPath?: boolean; timeoutMs?: number },
): Promise<string> {
  const cwd = typeof worktreePath === 'string' ? worktreePath.trim() : ''
  if (!cwd) return ''
  const allowHost = opts?.allowHostPath ?? getRuntimePolicy().allowHostPathBinding
  if (!allowHost) return ''
  const timeout = opts?.timeoutMs ?? GIT_COMMAND_TIMEOUT_MS

  const runGit = async (args: string[]): Promise<string> => {
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd,
        timeout,
        maxBuffer: 256 * 1024,
      })
      return String(stdout ?? '').trim()
    } catch {
      return ''
    }
  }

  const [statusOut, diffStatOut] = await Promise.all([
    runGit(['status', '--short']),
    runGit(['diff', '--stat']),
  ])

  const parts: string[] = []
  if (statusOut) parts.push(`git status --short:\n${statusOut}`)
  if (diffStatOut) parts.push(`git diff --stat:\n${diffStatOut}`)
  if (!parts.length) return ''

  const combined = parts.join('\n\n')
  if (combined.length <= HANDOFF_GIT_MAX_CHARS) return combined
  return `${combined.slice(0, HANDOFF_GIT_MAX_CHARS)}\n…[truncated]`
}

/**
 * Assembles the compact Handoff Packet sent to downstream agent B.
 * Strictly contains only:
 * 1. Upstream agent(s)'s last formal assistant reply (truncated safely)
 * 2. Lightweight worktree git status (`git status --short` + `git diff --stat`)
 * 3. Downstream agent B's preset task instruction (`pipelinePrompt`)
 */
export function buildHandoffPacket(input: HandoffPacketInput): string {
  const sections: string[] = ['[Pipeline Handoff]']

  const validUpstreams = input.upstreams.filter((u) => u.agentId)
  if (validUpstreams.length === 1) {
    const up = validUpstreams[0]!
    const label = up.title?.trim() ? `${up.title.trim()} (${up.agentId})` : up.agentId
    const body = up.reply.trim() || '（上游代理已完成，但未产生文本回复）'
    sections.push(`### 上游代理末轮摘要 · ${label}\n${body}`)
  } else if (validUpstreams.length > 1) {
    const blocks = validUpstreams.map((up) => {
      const label = up.title?.trim() ? `${up.title.trim()} (${up.agentId})` : up.agentId
      const body = up.reply.trim() || '（上游代理已完成，但未产生文本回复）'
      return `#### ${label}\n${body}`
    })
    sections.push(`### 上游代理末轮摘要\n${blocks.join('\n\n')}`)
  }

  const gitSummary = input.gitSummary?.trim()
  if (gitSummary) {
    sections.push(`### 当前 Worktree Git 状态\n\`\`\`\n${gitSummary}\n\`\`\``)
  }

  const taskPrompt = input.taskPrompt?.trim()
  if (taskPrompt) {
    sections.push(`### 本棒任务指令\n${taskPrompt}`)
  } else {
    sections.push('### 本棒任务指令\n请承接上游结果并继续完成本阶段任务。')
  }

  return sections.join('\n\n')
}

export async function validateAgentDependsOnCycle(
  sessions: { listSummaries: () => Promise<SessionSummary[]> },
  agentId: string,
  rawDependsOn: readonly string[],
): Promise<string[]> {
  const cleaned = rawDependsOn.map((item) => String(item ?? '').trim()).filter(Boolean)
  if (cleaned.includes(agentId)) {
    throw new PipelineCycleError([agentId, agentId])
  }
  const nextDeps = normalizeDependsOnList(cleaned, agentId)
  if (!nextDeps.length) return []
  const summaries = await sessions.listSummaries()
  const depsById = new Map<string, readonly string[] | undefined>()
  for (const row of summaries) {
    depsById.set(row.id, row.config?.dependsOn)
  }
  const cycle = detectDependsOnCycle(agentId, nextDeps, depsById)
  if (cycle) {
    throw new PipelineCycleError(cycle)
  }
  return nextDeps
}

function summaryWorktreeKey(summary: Pick<SessionSummary, 'project'>): string {
  return normalizePipelineWorktreeKey(summary.project?.path)
}

function summaryToPipelineInput(summary: SessionSummary): PipelineNodeInput & { summary: SessionSummary } {
  return {
    id: summary.id,
    title: summary.title,
    dependsOn: summary.config?.dependsOn,
    pipelineTitle: summary.config?.pipelineTitle,
    pipelinePrompt: summary.config?.pipelinePrompt,
    handoffMode: summary.config?.handoffMode,
    handoffTriggeredFrom: summary.config?.handoffTriggeredFrom,
    projectPath: summary.project?.path ?? null,
    createdAt: summary.config?.createdAt ?? summary.updatedAt,
    updatedAt: summary.updatedAt,
    lastMessageAt: summary.lastMessageAt,
    summary,
  }
}

export interface PipelineDagNodeSummary {
  id: string
  title: string
  layer: number
  dependsOn: string[]
  dependents: string[]
  state: HostAgentState
  lastTurnEndedAt?: number
  lastTurnEndReason?: string
  completed: boolean
  blocked: boolean
  ready: boolean
  prereqCompleted: number
  prereqTotal: number
  handoffMode: PipelineHandoffMode
  pipelinePrompt?: string
  handoffTriggeredFrom?: Record<string, number>
  lastReplySummary: string
  runtime: 'native' | 'acp'
  acp?: SessionSummary['config'] extends infer C ? (C extends { acp?: infer A } ? A : never) : never
  model?: string
  provider?: string
  mascot?: SessionSummary['mascot']
  updatedAt: number
}

export interface PipelineDagSummary {
  pipelineKey: string
  worktreeKey: string
  worktreePath?: string
  branch?: string
  isPipelineBranch?: boolean
  rootAgentId: string
  title: string
  completedCount: number
  totalCount: number
  hadCycle: boolean
  gitSummary: string
  nodes: PipelineDagNodeSummary[]
  edges: Array<{ from: string; to: string }>
  loop?: PipelineLoopDagInfo
}

function readPipelineNodeSnapshot(ctx: Context, summary: SessionSummary): HostAgentStateSnapshot {
  const trackedEnd = (
    ctx.sessions as { getLastTurnEnd?: (id: string) => { endedAt: number; reason?: string } | undefined }
  ).getLastTurnEnd?.(summary.id)
  const hintEndedAt = trackedEnd?.endedAt ?? summary.lastTurnEndedAt
  const hintEndReason = trackedEnd?.reason ?? summary.lastTurnEndReason
  const snap = readAgentStateSnapshot(ctx, summary.id, {
    config: summary.config,
    lastTurnEndedAt: hintEndedAt,
    lastTurnEndReason: hintEndReason,
  })
  // If AgentStateService cached an earlier baseline snapshot before a newer turn/end was persisted,
  // merge the fresher tracked turn-end metadata so completion checks never see stale hydration state.
  if (
    snap.state === 'idle' &&
    hintEndReason &&
    (!snap.lastTurnEndReason ||
      (typeof hintEndedAt === 'number' && hintEndedAt > (snap.lastTurnEndedAt ?? 0)))
  ) {
    return {
      ...snap,
      ...(typeof hintEndedAt === 'number' ? { lastTurnEndedAt: hintEndedAt } : {}),
      lastTurnEndReason: hintEndReason,
    }
  }
  return snap
}

/**
 * Resolves the same-worktree pipeline DAG containing `agentId` for `GET /api/agents/:id/pipeline`.
 */
export async function buildPipelineDagSummary(
  ctx: Context,
  agentId: string,
  opts?: {
    gitSummaryLoader?: (cwd?: string | null) => Promise<string>
    loopStore?: PipelineLoopStore
    iteration?: number | 'latest'
  },
): Promise<PipelineDagSummary | null> {
  const summaries = await ctx.sessions.listSummaries()
  const target = summaries.find((row) => row.id === agentId)
  if (!target) return null

  const worktreeKey = summaryWorktreeKey(target)
  const sameWorktree = summaries.filter((row) => summaryWorktreeKey(row) === worktreeKey)
  const branch =
    target.project?.branch?.trim() ||
    sameWorktree.find((row) => row.project?.branch?.trim())?.project?.branch?.trim()
  const branchIsPipeline = isPipelineBranch(branch)

  const loopStore =
    opts?.loopStore ??
    (typeof ctx.get === 'function'
      ? (ctx.get('chat' as never) as { pipelineLoopStore?: PipelineLoopStore } | undefined)?.pipelineLoopStore
      : undefined)
  const loopRunId = target.config?.loopRunId?.trim()
  const loopRun = loopStore
    ? (loopRunId ? await loopStore.getAsync(loopRunId).catch(() => null) : null) ??
      (await loopStore.getByWorktreeAsync(worktreeKey).catch(() => null))
    : null

  let effectiveTarget = target
  let loopInfo: PipelineLoopDagInfo | undefined
  let candidateItems = sameWorktree

  if (loopRun) {
    const requestedIter =
      opts?.iteration === 'latest'
        ? loopRun.currentIteration
        : typeof opts?.iteration === 'number' && Number.isInteger(opts.iteration) && opts.iteration >= 1
          ? opts.iteration
          : (target.config?.loopIteration ?? loopRun.currentIteration)
    const iterRecord =
      loopRun.iterations.find((it) => it.iteration === requestedIter) ??
      loopRun.iterations[loopRun.iterations.length - 1]
    if (iterRecord) {
      loopInfo = buildPipelineLoopDagInfo(loopRun, iterRecord.iteration)
      const iterNodeSet = new Set(iterRecord.nodeIds)
      const iterSummaries = sameWorktree.filter((row) => iterNodeSet.has(row.id))
      if (iterSummaries.length > 0) {
        candidateItems = iterSummaries
        effectiveTarget =
          iterSummaries.find((row) => row.id === iterRecord.rootAgentId) ??
          iterSummaries.find((row) => row.id === target.id) ??
          iterSummaries[0]!
      }
    }
  }

  const { pipelines } = buildWorktreePipelines(candidateItems.map(summaryToPipelineInput), worktreeKey)
  const matched = pipelines.find((p) => p.nodes.some((n) => n.id === effectiveTarget.id))

  const topoNodes = matched
    ? matched.nodes
    : [
        {
          item: summaryToPipelineInput(effectiveTarget),
          id: effectiveTarget.id,
          layer: 1,
          dependsOn: [] as string[],
          dependents: [] as string[],
        },
      ]
  const edges = matched ? matched.edges : []
  const rootAgentId = matched ? matched.rootAgentId : effectiveTarget.id
  const pipelineKey = matched ? matched.key : `pipeline:${worktreeKey}:${rootAgentId}`
  const title =
    (branchIsPipeline && branch ? branch : '') ||
    loopRun?.title ||
    (matched ? matched.title : effectiveTarget.config?.pipelineTitle?.trim() || effectiveTarget.title || effectiveTarget.id)

  const snapshotById = new Map<string, HostAgentStateSnapshot>()
  const lastReplyById = new Map<string, string>()

  await Promise.all(
    topoNodes.map(async (node) => {
      const s = node.item.summary
      const snap = readPipelineNodeSnapshot(ctx, s)
      snapshotById.set(s.id, snap)
      try {
        const full = await ctx.sessions.get(s.id)
        if (full?.events?.length) {
          lastReplyById.set(s.id, extractLastAssistantReply(full.events, HANDOFF_PREVIEW_REPLY_MAX_CHARS))
        } else {
          lastReplyById.set(s.id, '')
        }
      } catch {
        lastReplyById.set(s.id, '')
      }
    }),
  )

  const completedById = new Map<string, boolean>()
  for (const node of topoNodes) {
    const snap = snapshotById.get(node.id)!
    const endReason = snap.lastTurnEndReason ?? node.item.summary.lastTurnEndReason
    completedById.set(
      node.id,
      isPipelineNodeCompleted({ state: snap.state, lastTurnEndReason: endReason }),
    )
  }

  let completedCount = 0
  const nodes: PipelineDagNodeSummary[] = topoNodes.map((node) => {
    const s = node.item.summary
    const snap = snapshotById.get(node.id)!
    const completed = completedById.get(node.id) === true
    if (completed) completedCount += 1
    const prereqTotal = node.dependsOn.length
    const prereqCompleted = node.dependsOn.filter((depId) => completedById.get(depId) === true).length
    const blocked = prereqTotal > 0 && prereqCompleted < prereqTotal
    const ready = !blocked && !completed && snap.state !== 'working' && snap.state !== 'waiting'
    return {
      id: s.id,
      title: s.title,
      layer: node.layer,
      dependsOn: node.dependsOn,
      dependents: node.dependents,
      state: snap.state,
      ...(snap.lastTurnEndedAt ? { lastTurnEndedAt: snap.lastTurnEndedAt } : {}),
      ...(snap.lastTurnEndReason ? { lastTurnEndReason: snap.lastTurnEndReason } : {}),
      completed,
      blocked,
      ready,
      prereqCompleted,
      prereqTotal,
      handoffMode: s.config?.handoffMode ?? 'manual',
      ...(s.config?.pipelinePrompt ? { pipelinePrompt: s.config.pipelinePrompt } : {}),
      ...(s.config?.handoffTriggeredFrom ? { handoffTriggeredFrom: s.config.handoffTriggeredFrom } : {}),
      lastReplySummary: lastReplyById.get(s.id) ?? '',
      runtime: s.config?.runtime === 'acp' ? 'acp' : 'native',
      ...(s.config?.acp ? { acp: s.config.acp } : {}),
      ...(s.config?.model ? { model: s.config.model } : {}),
      ...(s.config?.provider ? { provider: s.config.provider } : {}),
      ...(s.mascot ? { mascot: s.mascot } : {}),
      updatedAt: s.updatedAt,
    }
  })

  const worktreePath =
    worktreeKey !== PIPELINE_UNGROUPED_WORKTREE_KEY
      ? target.project?.path?.trim() || worktreeKey
      : undefined
  const gitSummary = worktreePath
    ? await (opts?.gitSummaryLoader
        ? opts.gitSummaryLoader(worktreePath).catch(() => '')
        : collectWorktreeGitSummary(worktreePath))
    : ''

  return {
    pipelineKey,
    worktreeKey,
    ...(worktreePath ? { worktreePath } : {}),
    ...(branch ? { branch } : {}),
    ...(branch ? { isPipelineBranch: branchIsPipeline } : {}),
    rootAgentId,
    title,
    completedCount,
    totalCount: nodes.length,
    hadCycle: matched?.hadCycle ?? false,
    gitSummary,
    nodes,
    edges,
    ...(loopInfo ? { loop: loopInfo } : {}),
  }
}

export interface TriggerHandoffOptions {
  prompt?: string
  force?: boolean
  now?: number
  gitSummaryLoader?: (cwd?: string | null) => Promise<string>
  sendToAgent?: (agentId: string, text: string, opts: { sender?: MessageSender }) => Promise<void>
}

export interface TriggerHandoffResult {
  ok: true
  agentId: string
  packet: string
  triggeredFrom: Record<string, number>
  agentState: HostAgentStateSnapshot
}

/**
 * Assembles a compact Handoff Packet for downstream agent `targetAgentId`,
 * records idempotent `handoffTriggeredFrom`, and wakes `targetAgentId` into `working`.
 */
export async function triggerAgentHandoff(
  ctx: Context,
  targetAgentId: string,
  opts: TriggerHandoffOptions = {},
): Promise<TriggerHandoffResult> {
  const summaries = await ctx.sessions.listSummaries()
  const target = summaries.find((row) => row.id === targetAgentId)
  if (!target) {
    throw new Error(`unknown session: ${targetAgentId}`)
  }

  const worktreeKey = summaryWorktreeKey(target)
  const sameWorktreeById = new Map<string, SessionSummary>()
  for (const row of summaries) {
    if (summaryWorktreeKey(row) === worktreeKey) sameWorktreeById.set(row.id, row)
  }

  const validDepIds = normalizeDependsOnList(target.config?.dependsOn, target.id).filter((depId) =>
    sameWorktreeById.has(depId),
  )

  if (!opts.force && validDepIds.length > 0) {
    const pendingIds: string[] = []
    for (const depId of validDepIds) {
      const dep = sameWorktreeById.get(depId)!
      const snap = readPipelineNodeSnapshot(ctx, dep)
      const done = isPipelineNodeCompleted({
        state: snap.state,
        lastTurnEndReason: snap.lastTurnEndReason ?? dep.lastTurnEndReason,
      })
      if (!done) pendingIds.push(depId)
    }
    if (pendingIds.length > 0) {
      throw new PipelineBlockedError(pendingIds)
    }
  }

  const upstreams: HandoffUpstreamReply[] = await Promise.all(
    validDepIds.map(async (depId) => {
      const dep = sameWorktreeById.get(depId)!
      let full: SessionRecord | undefined
      try {
        full = await ctx.sessions.get(depId)
      } catch {
        full = undefined
      }
      const reply = full?.events?.length
        ? extractLastAssistantReply(full.events, HANDOFF_REPLY_MAX_CHARS)
        : ''
      return {
        agentId: dep.id,
        title: dep.title,
        reply,
      }
    }),
  )

  const worktreePath =
    worktreeKey !== PIPELINE_UNGROUPED_WORKTREE_KEY
      ? target.project?.path?.trim() || worktreeKey
      : undefined
  const gitSummary = worktreePath
    ? await (opts.gitSummaryLoader
        ? opts.gitSummaryLoader(worktreePath).catch(() => '')
        : collectWorktreeGitSummary(worktreePath))
    : ''

  const taskPrompt =
    typeof opts.prompt === 'string' && opts.prompt.trim()
      ? opts.prompt.trim()
      : target.config?.pipelinePrompt?.trim() || ''

  const packet = buildHandoffPacket({ upstreams, gitSummary, taskPrompt })
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) && opts.now > 0 ? Math.floor(opts.now) : Date.now()
  const triggeredFrom: Record<string, number> = { ...(target.config?.handoffTriggeredFrom ?? {}) }
  for (const depId of validDepIds) {
    triggeredFrom[depId] = now
  }

  if (Object.keys(triggeredFrom).length > 0) {
    await ctx.sessions.patchConfig(targetAgentId, { handoffTriggeredFrom: triggeredFrom })
  }

  const primaryUpstreamId = validDepIds[0]
  const sender: MessageSender | undefined = primaryUpstreamId
    ? { type: 'agent', agentId: primaryUpstreamId }
    : undefined

  if (opts.sendToAgent) {
    await opts.sendToAgent(targetAgentId, packet, { sender })
  } else {
    const dispatch = getAgentDispatchPort(ctx)
    if (dispatch?.isDistributed === true) {
      const scope = currentTenantScope()
      await dispatch.dispatchSessionTurn({
        agentId: targetAgentId,
        prompt: packet,
        ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
        ...(scope.accountId ? { accountId: scope.accountId } : {}),
      })
    } else {
      const agent = await ctx.agents.create(targetAgentId)
      await agent.send(packet, {
        wait: false,
        ...(sender ? { sender } : {}),
      })
    }
  }

  return {
    ok: true,
    agentId: targetAgentId,
    packet,
    triggeredFrom,
    agentState: readAgentStateSnapshot(ctx, targetAgentId, { config: target.config }),
  }
}

export interface PipelineHandoffWatcherOptions {
  gitSummaryLoader?: (cwd?: string | null) => Promise<string>
  sendToAgent?: (agentId: string, text: string, opts: { sender?: MessageSender }) => Promise<void>
  notifyManualReady?: (payload: {
    upstreamId: string
    upstreamTitle: string
    downstreamId: string
    downstreamTitle: string
    accountId: string
    workspaceId: string
  }) => Promise<void> | void
  now?: () => number
}

interface TrackedAgentTransition {
  state: HostAgentState
  revision: number
  lastTurnEndReason?: string
}

interface NoticesLike {
  store?: { hasSqlDriver?: () => boolean }
  pushAsync?: (input: {
    title: string
    body?: string
    kind?: string
    href?: string
    sourceKey?: string
    accountId?: string
    workspaceId?: string
  }) => Promise<{ id?: string } | null | undefined>
  emitToast?: (
    payload: {
      id: string
      title: string
      body?: string
      level: 'info' | 'success' | 'warning' | 'error'
      href?: string
      durationMs: number
      createdAt: number
      agentId?: string
      silentIfFocused?: boolean
    },
    workspaceId?: string,
    accountId?: string,
  ) => void
}

async function resolveScopeForAgent(
  ctx: Context,
  agentId: string,
  fallbackAccountId: string,
  fallbackWorkspaceId: string,
): Promise<{ accountId: string; workspaceId: string }> {
  let accountId = fallbackAccountId
  let workspaceId = fallbackWorkspaceId
  if (accountId && workspaceId) return { accountId, workspaceId }
  const accStore = getAccountPort(ctx)?.store
  if (typeof accStore?.tenantForRecordAsync === 'function') {
    try {
      const tenant = await accStore.tenantForRecordAsync('/agents', agentId)
      if (!accountId && tenant?.accountId?.trim()) accountId = tenant.accountId.trim()
      if (!workspaceId && tenant?.workspaceId?.trim()) workspaceId = tenant.workspaceId.trim()
    } catch {
      /* keep fallback */
    }
  }
  return { accountId, workspaceId }
}

/**
 * Watches Host-authoritative `agent/state` edge transitions (reusing #3010 pattern):
 * Strictly triggers ONLY on `working -> idle` with `lastTurnEndReason === "complete"`.
 * - Enforces same-worktree constraint (ignores cross-worktree dependsOn edges).
 * - Waits until ALL same-worktree prerequisites of downstream B are complete.
 * - Guarantees per-edge `(A, B)` idempotency via persisted `handoffTriggeredFrom` + in-flight guard.
 * - `handoffMode === "auto"`: builds compact Handoff Packet & starts B automatically.
 * - `handoffMode === "manual"` (default): sends a notification guiding the user to review & start B.
 */
export function attachPipelineHandoffWatcher(
  ctx: Context,
  options: PipelineHandoffWatcherOptions = {},
): { dispose: () => void; whenIdle: () => Promise<void> } {
  const prevByAgent = new Map<string, TrackedAgentTransition>()
  const inflightEdges = new Set<string>()
  const pendingJobs = new Set<Promise<void>>()
  let disposed = false
  const nowFn = options.now ?? (() => Date.now())

  const remember = (agentId: string, next: TrackedAgentTransition) => {
    if (prevByAgent.has(agentId)) {
      prevByAgent.delete(agentId)
    } else if (prevByAgent.size >= MAX_TRACKED_PIPELINE_AGENTS) {
      const oldest = prevByAgent.keys().next().value
      if (oldest !== undefined) prevByAgent.delete(oldest)
    }
    prevByAgent.set(agentId, next)
  }

  const dispatchManualNotice = async (input: {
    upstreamId: string
    upstreamTitle: string
    downstreamId: string
    downstreamTitle: string
    initialAccountId: string
    initialWorkspaceId: string
  }) => {
    const scope = await resolveScopeForAgent(
      ctx,
      input.downstreamId,
      input.initialAccountId,
      input.initialWorkspaceId,
    )
    if (disposed) return
    if (options.notifyManualReady) {
      await options.notifyManualReady({
        upstreamId: input.upstreamId,
        upstreamTitle: input.upstreamTitle,
        downstreamId: input.downstreamId,
        downstreamTitle: input.downstreamTitle,
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
      })
      return
    }
    const notices =
      typeof ctx.get === 'function' ? (ctx.get('notices' as never) as NoticesLike | undefined) : undefined
    if (!notices) return

    const upLabel = input.upstreamTitle.trim() || input.upstreamId
    const downLabel = input.downstreamTitle.trim() || input.downstreamId
    const title = `流水线就绪：${downLabel}`
    const body = `上游「${upLabel}」已完成，可打开拓扑图或进入「${downLabel}」点击启动接力。`
    const href = `/agents/${encodeURIComponent(input.downstreamId)}`
    const sourceKey = `pipeline-handoff:${input.upstreamId}:${input.downstreamId}`

    let noticeId: string | undefined
    if (notices.store?.hasSqlDriver?.() && typeof notices.pushAsync === 'function') {
      try {
        const row = await notices.pushAsync({
          title,
          body,
          kind: 'session',
          href,
          sourceKey,
          ...(scope.accountId ? { accountId: scope.accountId } : {}),
          ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
        })
        noticeId = row?.id
      } catch (error) {
        console.warn('[pipeline-handoff] failed to push manual notice', error)
      }
    }
    if (disposed) return
    notices.emitToast?.(
      {
        id: noticeId ?? `pipeline-handoff-${input.upstreamId}-${input.downstreamId}`,
        title,
        body,
        level: 'info',
        href,
        durationMs: 6500,
        createdAt: nowFn(),
        agentId: input.downstreamId,
        silentIfFocused: false,
      },
      scope.workspaceId,
      scope.accountId,
    )
  }

  const handleUpstreamCompleted = async (
    upstreamId: string,
    initialScope: { accountId: string; workspaceId: string },
  ) => {
    if (disposed) return
    const summaries = await ctx.sessions.listSummaries()
    if (disposed) return

    const upstream = summaries.find((row) => row.id === upstreamId)
    if (!upstream) return

    const replyCache = new Map<string, string>()
    const readLastReply = async (id: string): Promise<string> => {
      const cached = replyCache.get(id)
      if (cached !== undefined) return cached
      try {
        const full = await ctx.sessions.get(id)
        const reply = full?.events?.length ? extractLastAssistantReply(full.events) : ''
        replyCache.set(id, reply)
        return reply
      } catch {
        replyCache.set(id, '')
        return ''
      }
    }

    // Guard against ACP/runtime soft errors where an error banner was streamed as assistant text
    // alongside `turn/end reason="complete"`. Leave manual handoff available for explicit user override.
    const upstreamReply = await readLastReply(upstreamId)
    if (disposed) return
    if (isHandoffUpstreamErrorReply(upstreamReply)) {
      console.warn(
        '[pipeline-handoff] skipping automatic handoff because upstream last reply starts with an engine error',
        { upstreamId },
      )
      return
    }

    const worktreeKey = summaryWorktreeKey(upstream)
    const sameWorktree = summaries.filter((row) => summaryWorktreeKey(row) === worktreeKey)
    const sameWorktreeById = new Map(sameWorktree.map((row) => [row.id, row]))

    for (const candidate of sameWorktree) {
      if (candidate.id === upstreamId) continue
      const validDeps = normalizeDependsOnList(candidate.config?.dependsOn, candidate.id).filter((depId) =>
        sameWorktreeById.has(depId),
      )
      if (!validDeps.includes(upstreamId)) continue

      // Edge-level idempotency check: never auto-trigger (upstreamId -> candidate.id) more than once.
      const existingTriggered = candidate.config?.handoffTriggeredFrom ?? {}
      if (typeof existingTriggered[upstreamId] === 'number' && existingTriggered[upstreamId]! > 0) {
        continue
      }

      const edgeKey = `${upstreamId}->${candidate.id}`
      if (inflightEdges.has(edgeKey)) continue

      // Check that ALL same-worktree prerequisites of `candidate` are cleanly complete.
      let allPrereqsComplete = true
      for (const depId of validDeps) {
        if (depId === upstreamId) continue
        const dep = sameWorktreeById.get(depId)!
        const tracked = prevByAgent.get(depId)
        const snap = readPipelineNodeSnapshot(ctx, dep)
        const effectiveState = tracked?.state ?? snap.state
        const effectiveReason = tracked?.lastTurnEndReason ?? snap.lastTurnEndReason ?? dep.lastTurnEndReason
        if (
          !isPipelineNodeCompleted({
            state: effectiveState,
            lastTurnEndReason: effectiveReason,
          })
        ) {
          allPrereqsComplete = false
          break
        }
        const depReply = await readLastReply(depId)
        if (disposed) return
        if (isHandoffUpstreamErrorReply(depReply)) {
          allPrereqsComplete = false
          break
        }
      }
      if (!allPrereqsComplete) continue

      inflightEdges.add(edgeKey)
      try {
        const mode: PipelineHandoffMode = candidate.config?.handoffMode ?? 'manual'
        if (mode === 'auto') {
          await triggerAgentHandoff(ctx, candidate.id, {
            force: true,
            now: nowFn(),
            gitSummaryLoader: options.gitSummaryLoader,
            sendToAgent: options.sendToAgent,
          })
        } else {
          // Record edge trigger idempotently before notifying so duplicate completions won't spam notices.
          const ts = nowFn()
          const nextTriggered: Record<string, number> = { ...existingTriggered }
          for (const depId of validDeps) {
            if (!nextTriggered[depId]) nextTriggered[depId] = ts
          }
          await ctx.sessions.patchConfig(candidate.id, { handoffTriggeredFrom: nextTriggered })
          await dispatchManualNotice({
            upstreamId,
            upstreamTitle: upstream.title,
            downstreamId: candidate.id,
            downstreamTitle: candidate.title,
            initialAccountId: initialScope.accountId,
            initialWorkspaceId: initialScope.workspaceId,
          })
        }
      } catch (error) {
        console.warn('[pipeline-handoff] failed to process downstream handoff', {
          upstreamId,
          downstreamId: candidate.id,
          error,
        })
      } finally {
        inflightEdges.delete(edgeKey)
      }
    }
  }

  const onAgentState = (raw: unknown) => {
    if (disposed || !raw || typeof raw !== 'object') return
    const snap = raw as Partial<HostAgentStateSnapshot>
    const agentId = typeof snap.agentId === 'string' ? snap.agentId.trim() : ''
    const state = snap.state
    const revision = snap.revision
    if (!agentId || typeof revision !== 'number' || !Number.isFinite(revision)) return
    if (state !== 'idle' && state !== 'working' && state !== 'waiting' && state !== 'error') return

    const prev = prevByAgent.get(agentId)
    // Ignore first hydration baseline snapshot (startup protection)
    if (!prev) {
      remember(agentId, { state, revision, lastTurnEndReason: snap.lastTurnEndReason })
      return
    }
    if (revision <= prev.revision) return
    const prevState = prev.state
    remember(agentId, { state, revision, lastTurnEndReason: snap.lastTurnEndReason })

    // Strictly trigger ONLY on `working -> idle` with `lastTurnEndReason === "complete"`.
    if (prevState !== 'working' || state !== 'idle') return
    if (!isPipelineTurnComplete(snap.lastTurnEndReason)) return

    const scope = currentTenantScope()
    const job = handleUpstreamCompleted(agentId, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
    }).finally(() => {
      pendingJobs.delete(job)
    })
    pendingJobs.add(job)
  }

  const onSessionDeleted = (raw: unknown) => {
    const aid =
      raw && typeof raw === 'object' && typeof (raw as { agentId?: unknown }).agentId === 'string'
        ? (raw as { agentId: string }).agentId.trim()
        : ''
    if (aid) prevByAgent.delete(aid)
  }

  const offState = typeof ctx.on === 'function' ? ctx.on('agent/state' as never, onAgentState as never) : undefined
  const offDeleted =
    typeof ctx.on === 'function' ? ctx.on('session/deleted' as never, onSessionDeleted as never) : undefined

  return {
    dispose() {
      disposed = true
      offState?.()
      offDeleted?.()
      prevByAgent.clear()
      inflightEdges.clear()
    },
    async whenIdle() {
      while (pendingJobs.size > 0) {
        await Promise.all([...pendingJobs])
      }
    },
  }
}
