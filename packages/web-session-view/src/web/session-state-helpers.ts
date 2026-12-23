import { deepEqual } from 'fast-equals'
import {
  mergeContentEditFiles,
  type HostAgentStateSnapshot,
  type PipelineHandoffMode,
  type PipelineLoopBrief,
  type SessionAcpConfig,
  type SessionGoal,
  type SessionInspectorBind,
  type SessionProject,
  type SessionRuntime,
} from '@biu/types/session'
import type { AgentActivityState } from './agent-activity-state.ts'
import type { ChatNode, SessionEvent, TrajectoryRow } from './session-project.ts'

export interface ApprovalItem {
  id: string
  name: string
  args: Record<string, unknown>
  agentId?: string
}

export type SessionProjectSummary = Omit<SessionProject, 'path'> & { path?: string }

export interface SessionAgentCreator {
  kind: 'agent'
  agentId: string
  name?: string
  mascot?: { shape: string; color: string; eye?: number }
}

export interface SessionListItem {
  id: string
  title: string
  eventCount: number
  updatedAt: number
  /** 最近一次用户发消息的时间；没有消息时缺省，排序回退到 updatedAt */
  lastMessageAt?: number
  /** Host-authoritative state + engine snapshot. */
  agentState?: HostAgentStateSnapshot
  /** Per-account server-persisted read cursor (epoch ms). */
  reviewedAt?: number
  project?: SessionProjectSummary
  mascot?: { shape: string; color: string; eye?: number }
  tag?: { tags: string[]; values?: Record<string, Record<string, unknown>> }
  pinned?: boolean
  /** 创建者账号 ID（云端协作空间中用于展示其他创建人头像）。 */
  createdBy?: string
  /** 派生此代理的上游代理 ID（由其他 Agent 派生时填充）。 */
  spawnedBy?: string
  /** 派生深度（真人创建缺省或为 0）。 */
  spawnDepth?: number
  /** 创建此代理的来源代理信息（kind === 'agent'）。 */
  createdByAgent?: SessionAgentCreator
  /** 云端记录。本机只留缓存，改动走云端接口。 */
  remote?: boolean
  inspector?: SessionInspectorBind
  goal?: SessionGoal
  runtime?: SessionRuntime
  acp?: SessionAcpConfig
  /** 流水线 DAG 前置依赖代理 ID 列表 */
  dependsOn?: string[]
  /** 可选：所属流水线自定义名称 */
  pipelineTitle?: string
  /** 可选：下游接力任务指令 */
  pipelinePrompt?: string
  /** 接力触发模式（'manual' | 'auto'） */
  handoffMode?: PipelineHandoffMode
  /** 已自动触发过接棒的上游代理 ID -> 时间戳 */
  handoffTriggeredFrom?: Record<string, number>
  /** 所属外层有界 Loop 运行 ID */
  loopRunId?: string
  /** 所属外层 Loop 的 1-indexed 轮次号 */
  loopIteration?: number
  /** 外层 Loop 轻量状态摘要 */
  loopMeta?: PipelineLoopBrief
  /** 最近一次已完成回合的结束原因（用于流水线完成判定兜底） */
  lastTurnEndReason?: string
}

export type ConversationView = 'chat' | 'debug'
export type ApprovalMode = 'auto' | 'accept-edits' | 'hold'
export type ApprovalScope = 'once' | 'session' | 'always'
export type InboxKind = 'wake' | 'inject' | 'steer'

/** 当前 session agent inbox 中尚未 claim 的排队消息 */
export type InboxQueueItem = {
  id: string
  kind: InboxKind
  text: string
}

/** 打开会话与上翻分页都只拉最近 / 更早的 100 轮，不再一次全量。 */
export const SESSION_TAIL_TURNS = 100
export const TRAJECTORY_TAIL_TURNS = 48
export const SESSION_CACHE_MAX = 16

export interface UsageTrendPoint {
  seq: number
  turn: number
  input: number
  output: number
  cache: number
}

export interface UsageTrend {
  points: UsageTrendPoint[]
  /** 压缩点 seq：上下文在此重置的位置 */
  compactions: number[]
}

export interface SessionViewState {
  agentId: string | null
  events: SessionEvent[]
  nodes: ChatNode[]
  trajectory: TrajectoryRow[]
  sessions: SessionListItem[]
  view: ConversationView
  focusCallId?: string
  agentStep?: number
  /** 忙碌时已入队、尚未开始的 wake/inject */
  inbox: InboxQueueItem[]
  /** 统一派生的 5 态映射（只含非 idle 项，缺失即 idle；单一真相源来自 `@biu/web-client/agent-status`） */
  agentStates: Record<string, AgentActivityState>
  approvalMode: ApprovalMode
  approvals: ApprovalItem[]
  project?: SessionProjectSummary
  /** Chat 是否还有更早 turn */
  hasMoreOlder: boolean
  loadingOlder: boolean
  /** Trajectory 索引是否还有更早 turn */
  trajectoryHasMore: boolean
  trajectoryLoading: boolean
  totalTurns: number
  /** 切会话且无缓存：保留上一段画面直到新数据到齐，避免先闪 EmptyHero */
  switchingSession: boolean
  /** 当前 session 的检查器绑定，只来自 GET /api/agents/:id */
  sessionInspector?: SessionInspectorBind
  inspectorReady: boolean
  error?: string
}

export const EMPTY_SESSION_VIEW_STATE: SessionViewState = {
  agentId: null,
  events: [],
  nodes: [],
  trajectory: [],
  sessions: [],
  view: 'chat',
  inbox: [],
  agentStates: {},
  approvalMode: 'auto',
  approvals: [],
  hasMoreOlder: false,
  loadingOlder: false,
  trajectoryHasMore: false,
  trajectoryLoading: false,
  totalTurns: 0,
  switchingSession: false,
  inspectorReady: false,
}

export type SessionPayload = {
  id: string
  agentState?: HostAgentStateSnapshot
  events: SessionEvent[]
  hasMore?: boolean
  totalTurns?: number
  totalEvents?: number
  incremental?: boolean
  afterSeq?: number
  project?: SessionProjectSummary
  config?: { inspector?: SessionInspectorBind; goal?: SessionGoal }
  inspector?: SessionInspectorBind
}

export type TrajectoryPayload = {
  id: string
  rows?: TrajectoryRow[]
  hasMore?: boolean
  totalTurns?: number
}

export type SessionCacheEntry = {
  events: SessionEvent[]
  nodes: ChatNode[]
  project?: SessionProjectSummary
  hasMoreOlder: boolean
  totalTurns: number
}

export function pendingInspectorPatch(): Pick<SessionViewState, 'sessionInspector' | 'inspectorReady'> {
  return { sessionInspector: undefined, inspectorReady: false }
}

export function emptyThreadResetPatch(): Partial<SessionViewState> {
  return {
    events: [],
    nodes: [],
    trajectory: [],
    view: 'chat',
    focusCallId: undefined,
    hasMoreOlder: false,
    loadingOlder: false,
    trajectoryHasMore: false,
    trajectoryLoading: false,
    totalTurns: 0,
    switchingSession: false,
  }
}

export function isSameProjectMeta(
  a?: SessionProjectSummary,
  b?: SessionProjectSummary,
): boolean {
  return (
    a === b ||
    (Boolean(a) === Boolean(b) &&
      a?.name === b?.name &&
      a?.path === b?.path &&
      a?.boundAt === b?.boundAt &&
      a?.repoRoot === b?.repoRoot &&
      Boolean(a?.isWorktree) === Boolean(b?.isWorktree) &&
      a?.worktreeName === b?.worktreeName &&
      a?.branch === b?.branch &&
      a?.raceId === b?.raceId &&
      a?.worktreeStatus === b?.worktreeStatus &&
      a?.targetBranch === b?.targetBranch &&
      a?.aheadCount === b?.aheadCount)
  )
}

/**
 * When a partial `project` payload arrives for the same bound path without `worktreeStatus`
 * (or `raceId`), keep the previously known values instead of clobbering them with `undefined`.
 */
export function preserveWorktreeStatus<T extends SessionProjectSummary>(
  prev: SessionProjectSummary | undefined,
  next: T | undefined,
): (T & Pick<SessionProjectSummary, 'raceId' | 'worktreeStatus' | 'targetBranch' | 'aheadCount'>) | undefined {
  if (!next) return undefined
  if (!prev?.path || !next.path || prev.path !== next.path) return next
  if (next.isWorktree === false) return next
  const keepDelivery = next.worktreeStatus === undefined && prev.worktreeStatus !== undefined
  const keepRaceId = next.raceId === undefined && prev.raceId !== undefined
  if (!keepDelivery && !keepRaceId) return next
  return {
    ...next,
    ...(keepRaceId ? { raceId: prev.raceId } : {}),
    ...(keepDelivery
      ? {
          worktreeStatus: prev.worktreeStatus,
          ...(next.targetBranch === undefined && prev.targetBranch !== undefined
            ? { targetBranch: prev.targetBranch }
            : {}),
          ...(next.aheadCount === undefined && prev.aheadCount !== undefined
            ? { aheadCount: prev.aheadCount }
            : {}),
        }
      : {}),
  }
}

/**
 * Reconciles a freshly fetched session list against previously known worktree delivery metadata.
 * When a fetched session keeps the same bound worktree path but arrives without `worktreeStatus`
 * (or `raceId`), preserves the previously known metadata from that session, any sibling session
 * in the same worktree, or the active session's `project` so sidebar delivery icons never flicker.
 */
export function preserveSessionsWorktreeStatus(
  prevSessions: readonly SessionListItem[],
  nextSessions: SessionListItem[],
  activeProject?: SessionProjectSummary,
): SessionListItem[] {
  const prevById = new Map<string, SessionProjectSummary>()
  const prevByPath = new Map<string, SessionProjectSummary>()

  const recordPathMeta = (project?: SessionProjectSummary) => {
    if (!project) return
    const p = project.path?.trim()
    if (!p || project.isWorktree === false) return
    const existing = prevByPath.get(p)
    if (!existing) {
      if (project.worktreeStatus !== undefined || project.raceId !== undefined) {
        prevByPath.set(p, project)
      }
      return
    }
    const merged = preserveWorktreeStatus(existing, project)
    if (merged && (merged.worktreeStatus !== undefined || merged.raceId !== undefined)) {
      prevByPath.set(p, merged)
    }
  }

  for (const item of prevSessions) {
    if (item.project?.path) {
      prevById.set(item.id, item.project)
      recordPathMeta(item.project)
    }
  }
  if (activeProject?.path) {
    recordPathMeta(activeProject)
  }

  // Also allow a fresh sibling in `nextSessions` to fill in a sibling missing delivery status.
  const freshByPath = new Map<string, SessionProjectSummary>()
  for (const item of nextSessions) {
    const proj = item.project
    const p = proj?.path?.trim()
    if (!proj || !p || proj.isWorktree === false) continue
    if (proj.worktreeStatus !== undefined) {
      if (!freshByPath.has(p)) freshByPath.set(p, proj)
    }
  }

  let changed = false
  const reconciled = nextSessions.map((item) => {
    const nextProject = item.project
    if (!nextProject?.path || nextProject.isWorktree === false) return item
    const pathKey = nextProject.path.trim()
    let merged = preserveWorktreeStatus(freshByPath.get(pathKey), nextProject) ?? nextProject
    merged = preserveWorktreeStatus(prevById.get(item.id), merged) ?? merged
    merged = preserveWorktreeStatus(prevByPath.get(pathKey), merged) ?? merged
    if (isSameProjectMeta(merged, nextProject)) return item
    changed = true
    return { ...item, project: merged }
  })
  return changed ? reconciled : nextSessions
}

function tagsEqual(a?: string[], b?: string[]): boolean {
  if (a === b) return true
  const lenA = a?.length ?? 0
  const lenB = b?.length ?? 0
  if (lenA !== lenB) return false
  for (let i = 0; i < lenA; i += 1) {
    if (a![i] !== b![i]) return false
  }
  return true
}

function jsonOptionalEqual(a: unknown, b: unknown): boolean {
  if (a == null && b == null) return true
  return deepEqual(a, b)
}

export function sessionsEqual(a: SessionListItem[], b: SessionListItem[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!
    const right = b[i]!
    if (left === right) continue
    if (
      left.id !== right.id ||
      left.title !== right.title ||
      left.eventCount !== right.eventCount ||
      left.updatedAt !== right.updatedAt ||
      (left.lastMessageAt ?? 0) !== (right.lastMessageAt ?? 0) ||
      left.project?.path !== right.project?.path ||
      left.project?.name !== right.project?.name ||
      left.project?.repoRoot !== right.project?.repoRoot ||
      Boolean(left.project?.isWorktree) !== Boolean(right.project?.isWorktree) ||
      left.project?.worktreeName !== right.project?.worktreeName ||
      left.project?.branch !== right.project?.branch ||
      left.project?.raceId !== right.project?.raceId ||
      left.project?.worktreeStatus !== right.project?.worktreeStatus ||
      left.project?.targetBranch !== right.project?.targetBranch ||
      left.project?.aheadCount !== right.project?.aheadCount ||
      left.mascot?.shape !== right.mascot?.shape ||
      left.mascot?.color !== right.mascot?.color ||
      left.mascot?.eye !== right.mascot?.eye ||
      !jsonOptionalEqual(left.agentState, right.agentState) ||
      Boolean(left.pinned) !== Boolean(right.pinned) ||
      (left.createdBy ?? '') !== (right.createdBy ?? '') ||
      (left.spawnedBy ?? '') !== (right.spawnedBy ?? '') ||
      (left.spawnDepth ?? 0) !== (right.spawnDepth ?? 0) ||
      !jsonOptionalEqual(left.createdByAgent, right.createdByAgent) ||
      !tagsEqual(left.tag?.tags, right.tag?.tags) ||
      !jsonOptionalEqual(left.inspector, right.inspector) ||
      !jsonOptionalEqual(left.goal, right.goal) ||
      (left.runtime ?? 'native') !== (right.runtime ?? 'native') ||
      !jsonOptionalEqual(left.acp, right.acp) ||
      !tagsEqual(left.dependsOn, right.dependsOn) ||
      (left.pipelineTitle ?? '') !== (right.pipelineTitle ?? '') ||
      (left.pipelinePrompt ?? '') !== (right.pipelinePrompt ?? '') ||
      (left.handoffMode ?? 'manual') !== (right.handoffMode ?? 'manual') ||
      !jsonOptionalEqual(left.handoffTriggeredFrom, right.handoffTriggeredFrom) ||
      (left.loopRunId ?? '') !== (right.loopRunId ?? '') ||
      (left.loopIteration ?? 0) !== (right.loopIteration ?? 0) ||
      !jsonOptionalEqual(left.loopMeta, right.loopMeta) ||
      (left.lastTurnEndReason ?? '') !== (right.lastTurnEndReason ?? '')
    ) {
      return false
    }
  }
  return true
}

export function turnInProgress(events: { type: string }[]) {
  for (let i = events.length - 1; i >= 0; i--) {
    const type = events[i]?.type
    if (type === 'turn/end') return false
    if (type === 'turn/start') return true
  }
  return false
}

export function reconcileInboxWithLocals(
  currentInbox: InboxQueueItem[],
  serverInbox: InboxQueueItem[],
): InboxQueueItem[] {
  const server = Array.isArray(serverInbox) ? serverInbox : []
  const used = new Set<string>()
  const locals = currentInbox.filter((item) => item.id.startsWith('local-'))
  const keep = locals.filter((local) => {
    // Match by text even if server promoted/demoted kind between wake and inject.
    const hit = server.find((item) => item.text === local.text && !used.has(item.id))
    if (hit) {
      used.add(hit.id)
      return false
    }
    return true
  })
  return keep.length ? [...server, ...keep] : server
}

function findLastEvent<T extends SessionEvent>(
  list: readonly SessionEvent[],
  predicate: (item: SessionEvent) => item is T,
): T | undefined {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i]!
    if (predicate(item)) return item
  }
  return undefined
}

export function hydrateSessionDeltaEvent(existingList: SessionEvent[], event: SessionEvent): SessionEvent {
  if (event.type === 'tool/call' && typeof event.argumentsDelta === 'string') {
    const prev =
      findLastEvent(
        existingList,
        (item): item is Extract<SessionEvent, { type: 'tool/call' }> =>
          item.type === 'tool/call' && item.seq === event.seq,
      ) ??
      findLastEvent(
        existingList,
        (item): item is Extract<SessionEvent, { type: 'tool/call' }> =>
          item.type === 'tool/call' && item.id === event.id,
      )
    const prevArgs = prev ? prev.arguments : ''
    const { argumentsDelta, ...rest } = event
    return { ...rest, arguments: prevArgs + argumentsDelta }
  }
  if (event.type === 'tool/result' && typeof event.detailDelta === 'string') {
    const prev =
      findLastEvent(
        existingList,
        (item): item is Extract<SessionEvent, { type: 'tool/result' }> =>
          item.type === 'tool/result' && item.seq === event.seq,
      ) ??
      findLastEvent(
        existingList,
        (item): item is Extract<SessionEvent, { type: 'tool/result' }> =>
          item.type === 'tool/result' && item.id === event.id,
      )
    const prevDetail = prev ? prev.detail : ''
    const { detailDelta, ...rest } = event
    return { ...rest, detail: prevDetail + detailDelta }
  }
  return event
}

const PASTED_IMAGE_PICK_LINE_RE = /(?:\r?\n)?<pick>\{[^\n]*"id":"file:paste:[^\n]*\}<\/pick>/g

function stripPastedImagePicks(text: string): string {
  return text.replace(PASTED_IMAGE_PICK_LINE_RE, '').trim()
}

/**
 * 判断一条本地乐观 `user/message`（`seq < 0`）是否对应服务端回推的落盘 `user/message`。
 * 带粘贴图片发送时，服务端会经 `withPastedImagePicks` 在正文末尾追加 `<pick>{"kind":"file","id":"file:paste:..."}</pick>`，
 * 因此不能只用 `item.text === event.text` 精确相等判断，否则乐观气泡永远删不掉并被 `seq < 0` 排到所有真实回复下方。
 */
export function matchesOptimisticUserMessage(
  optimistic: { text: string; images?: ReadonlyArray<unknown> },
  incoming: Extract<SessionEvent, { type: 'user/message' }>,
): boolean {
  if (incoming.seq < 0) return false
  if (incoming.sender?.type === 'session' || incoming.sender?.type === 'agent') return false
  if (optimistic.text === incoming.text) return true
  const optTrim = optimistic.text.trim()
  const incTrim = incoming.text.trim()
  if (optTrim === incTrim) return true
  const incStripped = stripPastedImagePicks(incTrim)
  if (optTrim && incStripped === optTrim) return true
  const isImagePlaceholder = (s: string) => s === '' || s === '（图片）' || s === '(Image)'
  if (
    isImagePlaceholder(optTrim) &&
    isImagePlaceholder(incStripped) &&
    Boolean(optimistic.images?.length) &&
    (Boolean(incoming.images?.length) || incTrim !== incStripped)
  ) {
    return true
  }
  return false
}

function shouldUpgradePersistedChunk(
  existing: Extract<SessionEvent, { type: 'assistant/chunk' }>,
  incoming: Extract<SessionEvent, { type: 'assistant/chunk' }>,
): boolean {
  if (incoming.seq < 0 || existing.seq !== incoming.seq) return false
  if ((existing.channel === 'reasoning') !== (incoming.channel === 'reasoning')) return false
  if (incoming.text === existing.text) return false
  return (
    incoming.text.length > existing.text.length ||
    (incoming.ts > existing.ts && !existing.text.startsWith(incoming.text))
  )
}

/** 将单条实时 SessionEvent（含增量 chunk / tool delta / 乐观消息替换）纯函数式并入事件列表。 */
export function applySessionEvent(base: SessionEvent[], rawEvent: SessionEvent): SessionEvent[] {
  const event = hydrateSessionDeltaEvent(base, rawEvent)
  const dropPartialTools =
    event.type === 'step/end' ||
    event.type === 'turn/end' ||
    event.type === 'turn/start' ||
    event.type === 'user/message' ||
    (event.type === 'assistant/message' && !event.tool_calls?.length)
  const dropTransientChunks =
    event.type === 'assistant/message' ||
    event.type === 'turn/end' ||
    event.type === 'step/end' ||
    event.type === 'turn/start' ||
    event.type === 'step/start' ||
    event.type === 'user/message'
  const cleaned =
    dropPartialTools || dropTransientChunks
      ? base.filter((item) => {
          if (dropPartialTools && item.type === 'tool/call' && item.partial) return false
          if (dropTransientChunks && item.type === 'assistant/chunk' && item.seq < 0) {
            return false
          }
          return true
        })
      : base
  const withoutOptimistic =
    event.type === 'user/message'
      ? cleaned.filter(
          (item) =>
            !(
              item.type === 'user/message' &&
              item.seq < 0 &&
              matchesOptimisticUserMessage(item, event)
            ),
        )
      : cleaned
  return upsertEvent(withoutOptimistic, event)
}

function replaceLast<T>(list: readonly T[], item: T): T[] {
  const next = list.slice()
  next[next.length - 1] = item
  return next
}

/** 返回已落盘（非乐观/非流式预览）事件中的最大 seq，用于 GET /api/agents/:id?afterSeq=... 增量追赶。 */
export function latestPersistedSessionSeq(events: readonly SessionEvent[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const item = events[i]!
    if (item.seq < 0) continue
    if (item.type === 'assistant/chunk') continue
    if (item.type === 'tool/call' && item.partial) continue
    return item.seq
  }
  return undefined
}

/** 将服务端返回的增量事件（seq > afterSeq）O(N+M) 单趟并入本地事件列表，自动替换过期的流式预览与乐观用户消息。 */
export function mergeIncrementalSessionEvents(
  existing: readonly SessionEvent[],
  incoming: readonly SessionEvent[],
): SessionEvent[] {
  if (!incoming.length) return existing as SessionEvent[]
  // Small batches can still use the fast path, while large batches avoid O(N*M) array copies.
  if (incoming.length <= 2) {
    let merged: SessionEvent[] = existing.slice()
    for (let i = 0; i < incoming.length; i += 1) {
      merged = applySessionEvent(merged, incoming[i]!)
    }
    return merged
  }

  // Mutable working array with O(1) lookup indices to eliminate O(N*M) slice/filter/scan storms
  const list: Array<SessionEvent | null> = existing.slice()
  const seqIndex = new Map<number, number>()
  const toolCallById = new Map<string, number>()
  const toolResultById = new Map<string, number>()
  const contentEditsByTurn = new Map<number, number>()
  const optimisticUsers: number[] = []
  const partialTools: number[] = []
  const transientChunks: number[] = []
  let lastLiveIdx = list.length - 1
  let needsSort = false

  const trackEntry = (idx: number, item: SessionEvent) => {
    seqIndex.set(item.seq, idx)
    if (item.type === 'tool/call') {
      toolCallById.set(item.id, idx)
      if (item.partial) partialTools.push(idx)
    } else if (item.type === 'tool/result') {
      toolResultById.set(item.id, idx)
    } else if (item.type === 'content/edits') {
      contentEditsByTurn.set(item.turn, idx)
    } else if (item.type === 'user/message' && item.seq < 0) {
      optimisticUsers.push(idx)
    } else if (item.type === 'assistant/chunk' && item.seq < 0) {
      transientChunks.push(idx)
    }
  }

  for (let i = 0; i < list.length; i += 1) {
    trackEntry(i, list[i]!)
  }

  const findLastLive = (): SessionEvent | undefined => {
    while (lastLiveIdx >= 0 && list[lastLiveIdx] === null) {
      lastLiveIdx -= 1
    }
    return lastLiveIdx >= 0 ? list[lastLiveIdx]! : undefined
  }

  const removeAt = (idx: number) => {
    const item = list[idx]
    if (!item) return
    list[idx] = null
    if (seqIndex.get(item.seq) === idx) seqIndex.delete(item.seq)
    if (item.type === 'tool/call' && toolCallById.get(item.id) === idx) toolCallById.delete(item.id)
    else if (item.type === 'tool/result' && toolResultById.get(item.id) === idx) toolResultById.delete(item.id)
    else if (item.type === 'content/edits' && contentEditsByTurn.get(item.turn) === idx) contentEditsByTurn.delete(item.turn)
  }

  for (let i = 0; i < incoming.length; i += 1) {
    const rawEvent = incoming[i]!
    // Hydrate delta events in O(1)
    let event: SessionEvent = rawEvent
    if (rawEvent.type === 'tool/call' && typeof rawEvent.argumentsDelta === 'string') {
      const prevIdx = seqIndex.get(rawEvent.seq) ?? toolCallById.get(rawEvent.id)
      const prev = prevIdx !== undefined ? list[prevIdx] : undefined
      const prevArgs = prev?.type === 'tool/call' ? prev.arguments : ''
      const { argumentsDelta, ...rest } = rawEvent
      event = { ...rest, arguments: prevArgs + argumentsDelta }
    } else if (rawEvent.type === 'tool/result' && typeof rawEvent.detailDelta === 'string') {
      const prevIdx = seqIndex.get(rawEvent.seq) ?? toolResultById.get(rawEvent.id)
      const prev = prevIdx !== undefined ? list[prevIdx] : undefined
      const prevDetail = prev?.type === 'tool/result' ? prev.detail : ''
      const { detailDelta, ...rest } = rawEvent
      event = { ...rest, detail: prevDetail + detailDelta }
    }

    const dropPartialTools =
      event.type === 'step/end' ||
      event.type === 'turn/end' ||
      event.type === 'turn/start' ||
      event.type === 'user/message' ||
      (event.type === 'assistant/message' && !event.tool_calls?.length)
    const dropTransientChunks =
      event.type === 'assistant/message' ||
      event.type === 'turn/end' ||
      event.type === 'step/end' ||
      event.type === 'turn/start' ||
      event.type === 'step/start' ||
      event.type === 'user/message'

    if (dropPartialTools && partialTools.length > 0) {
      for (let k = 0; k < partialTools.length; k += 1) {
        const idx = partialTools[k]!
        const item = list[idx]
        if (item && item.type === 'tool/call' && item.partial) removeAt(idx)
      }
      partialTools.length = 0
    }
    if (dropTransientChunks && transientChunks.length > 0) {
      for (let k = 0; k < transientChunks.length; k += 1) {
        const idx = transientChunks[k]!
        const item = list[idx]
        if (item && item.type === 'assistant/chunk' && item.seq < 0) {
          removeAt(idx)
        }
      }
      transientChunks.length = 0
    }
    if (event.type === 'user/message' && optimisticUsers.length > 0) {
      for (let k = optimisticUsers.length - 1; k >= 0; k -= 1) {
        const idx = optimisticUsers[k]!
        const item = list[idx]
        if (!item) {
          optimisticUsers.splice(k, 1)
          continue
        }
        if (item.type === 'user/message' && item.seq < 0 && matchesOptimisticUserMessage(item, event)) {
          removeAt(idx)
          optimisticUsers.splice(k, 1)
        }
      }
    }

    // Upsert into mutable working array
    if (event.type === 'assistant/chunk') {
      const last = findLastLive()
      if (last?.type === 'assistant/chunk' && (last.channel === 'reasoning') === (event.channel === 'reasoning')) {
        if (last.seq < 0 && event.seq >= 0) {
          const existingIdx = seqIndex.get(event.seq)
          if (existingIdx !== undefined && existingIdx !== lastLiveIdx) {
            removeAt(lastLiveIdx)
            const cur = list[existingIdx]
            if (cur?.type === 'assistant/chunk' && shouldUpgradePersistedChunk(cur, event)) {
              list[existingIdx] = { ...cur, text: event.text, ts: Math.max(cur.ts, event.ts) }
            }
          } else {
            removeAt(lastLiveIdx)
            list[lastLiveIdx] = event
            trackEntry(lastLiveIdx, event)
            needsSort = true
          }
          continue
        }
        if (last.seq === event.seq) {
          if (shouldUpgradePersistedChunk(last, event)) {
            list[lastLiveIdx] = { ...last, text: event.text, ts: Math.max(last.ts, event.ts) }
          }
          continue
        }
        if (last.seq >= 0 && event.seq >= 0 && event.seq < last.seq) {
          // Older persisted chunk arriving out-of-order / via incremental sync: fall through to seq lookup/sort.
        } else {
          list[lastLiveIdx] = { ...last, text: last.text + event.text, ts: event.ts }
          continue
        }
      }
      if (!last || (last.seq >= 0 && (event.seq < 0 || event.seq > last.seq))) {
        const idx = list.length
        list.push(event)
        lastLiveIdx = idx
        trackEntry(idx, event)
        continue
      }
    }

    if (event.type === 'content/edits') {
      const idx = contentEditsByTurn.get(event.turn)
      const prev = idx !== undefined ? list[idx] : undefined
      if (idx !== undefined && prev?.type === 'content/edits') {
        list[idx] = { ...prev, files: mergeContentEditFiles(prev.files, event.files), ts: event.ts }
        continue
      }
    }

    if (event.type === 'tool/call') {
      const idx = toolCallById.get(event.id)
      const prev = idx !== undefined ? list[idx] : undefined
      if (idx !== undefined && prev?.type === 'tool/call') {
        const promoted = (prev.seq < 0 || Boolean(prev.partial)) && event.seq >= 0 && !event.partial
        const nextItem: Extract<SessionEvent, { type: 'tool/call' }> = {
          ...prev,
          name: event.name || prev.name,
          arguments: event.arguments,
          ts: event.ts,
          seq: promoted ? event.seq : prev.seq,
          ...(event.partial && !promoted ? { partial: true } : { partial: undefined }),
        }
        if (promoted && seqIndex.get(prev.seq) === idx) seqIndex.delete(prev.seq)
        list[idx] = nextItem
        seqIndex.set(nextItem.seq, idx)
        if (promoted) needsSort = true
        continue
      }
    }

    if (event.type === 'tool/result') {
      const idx = toolResultById.get(event.id)
      const prev = idx !== undefined ? list[idx] : undefined
      if (idx !== undefined && prev?.type === 'tool/result') {
        list[idx] = {
          ...prev,
          name: event.name || prev.name,
          ok: event.ok,
          detail: event.detail,
          ts: event.ts,
          seq: prev.seq,
          ...(event.partial ? { partial: true } : { partial: undefined }),
        }
        continue
      }
    }

    if (event.type === 'assistant/message') {
      const last = findLastLive()
      if (last?.type === 'assistant/chunk' && last.channel !== 'reasoning') {
        removeAt(lastLiveIdx)
        list[lastLiveIdx] = event
        trackEntry(lastLiveIdx, event)
        continue
      }
    }

    const tail = findLastLive()
    if (!tail || (tail.seq >= 0 && event.seq >= 0 && event.seq > tail.seq)) {
      const idx = list.length
      list.push(event)
      lastLiveIdx = idx
      trackEntry(idx, event)
      continue
    }

    const existingSeqIdx = seqIndex.get(event.seq)
    if (existingSeqIdx !== undefined) {
      const cur = list[existingSeqIdx]
      if (cur && event.type === 'assistant/chunk' && cur.type === 'assistant/chunk') {
        if (shouldUpgradePersistedChunk(cur, event)) {
          list[existingSeqIdx] = { ...cur, text: event.text, ts: Math.max(cur.ts, event.ts) }
        }
      } else if (cur && event.type === 'content/edits' && cur.type === 'content/edits') {
        list[existingSeqIdx] = { ...cur, files: mergeContentEditFiles(cur.files, event.files), ts: event.ts }
      } else if (cur && event.type === 'tool/call' && cur.type === 'tool/call') {
        list[existingSeqIdx] = { ...cur, name: event.name || cur.name, arguments: event.arguments, ts: event.ts }
      } else if (cur && event.type === 'tool/result' && cur.type === 'tool/result') {
        list[existingSeqIdx] = {
          ...cur,
          name: event.name || cur.name,
          ok: event.ok,
          detail: event.detail,
          ts: event.ts,
          ...(event.partial ? { partial: true } : { partial: undefined }),
        }
      }
      continue
    }

    const idx = list.length
    list.push(event)
    lastLiveIdx = idx
    trackEntry(idx, event)
    needsSort = true
  }

  const out: SessionEvent[] = []
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]
    if (item !== null && item !== undefined) out.push(item)
  }
  if (needsSort) out.sort(compareSessionEvents)
  return out
}

export function upsertEvent(events: SessionEvent[], event: SessionEvent): SessionEvent[] {
  if (event.type === 'assistant/chunk') {
    const last = events.at(-1)
    if (last?.type === 'assistant/chunk' && (last.channel === 'reasoning') === (event.channel === 'reasoning')) {
      if (last.seq < 0 && event.seq >= 0) {
        const existingIdx = events.findIndex((item) => item.seq === event.seq)
        if (existingIdx >= 0 && existingIdx < events.length - 1) {
          const next = events.slice(0, -1)
          const existing = next[existingIdx]
          if (existing?.type === 'assistant/chunk' && shouldUpgradePersistedChunk(existing, event)) {
            next[existingIdx] = { ...existing, text: event.text, ts: Math.max(existing.ts, event.ts) }
          }
          return next
        }
        const next = replaceLast(events, event)
        const prev = next.length >= 2 ? next[next.length - 2] : undefined
        return prev && compareSessionEvents(prev, event) > 0 ? next.sort(compareSessionEvents) : next
      }
      if (last.seq === event.seq) {
        if (shouldUpgradePersistedChunk(last, event)) {
          return replaceLast(events, { ...last, text: event.text, ts: Math.max(last.ts, event.ts) })
        }
        return events
      }
      if (last.seq >= 0 && event.seq >= 0 && event.seq < last.seq) {
        // Older persisted chunk arriving out-of-order / via incremental sync: fall through to seq lookup/sort.
      } else {
        return replaceLast(events, { ...last, text: last.text + event.text, ts: event.ts })
      }
    }
    if (!last || (last.seq >= 0 && (event.seq < 0 || event.seq > last.seq))) {
      return [...events, event]
    }
  }
  if (event.type === 'content/edits') {
    const idx = events.findLastIndex((item) => item.type === 'content/edits' && item.turn === event.turn)
    if (idx >= 0) {
      const prev = events[idx]
      if (prev?.type === 'content/edits') {
        const next = events.slice()
        next[idx] = {
          ...prev,
          files: mergeContentEditFiles(prev.files, event.files),
          ts: event.ts,
        }
        return next
      }
    }
  }
  if (event.type === 'tool/call') {
    const idx = events.findLastIndex((item) => item.type === 'tool/call' && item.id === event.id)
    if (idx >= 0) {
      const prev = events[idx]
      if (prev?.type === 'tool/call') {
        const promoted = (prev.seq < 0 || Boolean(prev.partial)) && event.seq >= 0 && !event.partial
        const next = events.slice()
        next[idx] = {
          ...prev,
          name: event.name || prev.name,
          arguments: event.arguments,
          ts: event.ts,
          seq: promoted ? event.seq : prev.seq,
          ...(event.partial && !promoted ? { partial: true } : { partial: undefined }),
        }
        return promoted ? next.sort(compareSessionEvents) : next
      }
    }
  }
  if (event.type === 'tool/result') {
    const idx = events.findLastIndex((item) => item.type === 'tool/result' && item.id === event.id)
    if (idx >= 0) {
      const prev = events[idx]
      if (prev?.type === 'tool/result') {
        const next = events.slice()
        next[idx] = {
          ...prev,
          name: event.name || prev.name,
          ok: event.ok,
          detail: event.detail,
          ts: event.ts,
          seq: prev.seq,
          ...(event.partial ? { partial: true } : { partial: undefined }),
        }
        return next
      }
    }
  }
  if (event.type === 'assistant/message') {
    const last = events.at(-1)
    if (last?.type === 'assistant/chunk' && last.channel !== 'reasoning') {
      return replaceLast(events, event)
    }
  }
  const tail = events.at(-1)
  if (!tail || (tail.seq >= 0 && event.seq >= 0 && event.seq > tail.seq)) {
    return [...events, event]
  }
  if (events.some((item) => item.seq === event.seq)) {
    if (event.type === 'assistant/chunk' && event.seq >= 0) {
      let changed = false
      const next = events.map((item) => {
        if (item.seq === event.seq && item.type === 'assistant/chunk' && shouldUpgradePersistedChunk(item, event)) {
          changed = true
          return { ...item, text: event.text, ts: Math.max(item.ts, event.ts) }
        }
        return item
      })
      return changed ? next : events
    }
    if (event.type === 'content/edits') {
      return events.map((item) =>
        item.seq === event.seq && item.type === 'content/edits'
          ? { ...item, files: mergeContentEditFiles(item.files, event.files), ts: event.ts }
          : item,
      )
    }
    if (event.type === 'tool/call') {
      return events.map((item) =>
        item.seq === event.seq && item.type === 'tool/call'
          ? { ...item, name: event.name || item.name, arguments: event.arguments, ts: event.ts }
          : item,
      )
    }
    if (event.type === 'tool/result') {
      return events.map((item) =>
        item.seq === event.seq && item.type === 'tool/result'
          ? {
              ...item,
              name: event.name || item.name,
              ok: event.ok,
              detail: event.detail,
              ts: event.ts,
              ...(event.partial ? { partial: true } : { partial: undefined }),
            }
          : item,
      )
    }
    return events
  }
  return [...events, event].sort(compareSessionEvents)
}

export function compareSessionEvents(a: SessionEvent, b: SessionEvent) {
  const aOpt = a.seq < 0
  const bOpt = b.seq < 0
  if (aOpt !== bOpt) return aOpt ? 1 : -1
  if (aOpt && bOpt) return a.ts - b.ts || b.seq - a.seq
  return a.seq - b.seq
}

export function patchStreamingNodes(
  nodes: ChatNode[],
  chunk: Extract<SessionEvent, { type: 'assistant/chunk' }>,
): ChatNode[] {
  const last = nodes.at(-1)
  if (last?.kind === 'reply' && !last.finished) {
    const prevParts = last.parts
    const lastPart = prevParts.at(-1)
    const isThink = chunk.channel === 'reasoning'
    const activeStep = last.activeStep ?? last.steps?.at(-1)?.step
    let parts: typeof prevParts
    if (lastPart?.kind === (isThink ? 'think' : 'assistant') && lastPart.streaming) {
      if (lastPart.text === chunk.text && (lastPart.step != null || activeStep == null)) return nodes
      parts = replaceLast(prevParts, {
        ...lastPart,
        text: chunk.text,
        streaming: true,
        ...(lastPart.step == null && activeStep != null ? { step: activeStep } : {}),
      })
    } else {
      parts = prevParts.slice()
      if (isThink) {
        if (lastPart?.kind === 'assistant' && lastPart.streaming) {
          parts[parts.length - 1] = { ...lastPart, streaming: false }
        }
        parts.push({
          id: `think-${chunk.seq}`,
          kind: 'think',
          text: chunk.text,
          streaming: true,
          ...(activeStep != null ? { step: activeStep } : {}),
        })
      } else {
        if (lastPart?.kind === 'think' && lastPart.streaming) {
          parts[parts.length - 1] = { ...lastPart, streaming: false }
        }
        parts.push({
          id: `a-${chunk.seq}`,
          kind: 'assistant',
          text: chunk.text,
          streaming: true,
          ...(activeStep != null ? { step: activeStep } : {}),
        })
      }
    }
    // 60Hz 流式不重做全量 filter/map/trim/join('\n\n')；定稿后由 projectNodes 生成完整 copyText。
    const copyText = isThink
      ? last.copyText
      : prevParts.length <= 1
        ? chunk.text
        : last.copyText || chunk.text
    return replaceLast(nodes, { ...last, parts, copyText, streaming: true, finished: false })
  }
  const isThink = chunk.channel === 'reasoning'
  return [
    ...nodes,
    {
      id: `r-${chunk.seq}`,
      kind: 'reply',
      parts: [
        {
          id: isThink ? `think-${chunk.seq}` : `a-${chunk.seq}`,
          kind: isThink ? 'think' : 'assistant',
          text: chunk.text,
          streaming: true,
        },
      ],
      copyText: isThink ? '' : chunk.text,
      streaming: true,
      finished: false,
    },
  ]
}

export function patchStreamingToolCall(
  nodes: ChatNode[],
  call: Extract<SessionEvent, { type: 'tool/call' }>,
): ChatNode[] | null {
  const last = nodes.at(-1)
  if (last?.kind !== 'reply' || last.finished) return null
  const prevParts = last.parts
  const existingIdx = prevParts.findIndex((part) => part.kind === 'tool' && part.callId === call.id)
  if (existingIdx >= 0) {
    const prev = prevParts[existingIdx]!
    if (prev.kind !== 'tool') return null
    const nextName = call.name || prev.name
    const nextArgs = call.arguments || prev.arguments
    if (prev.name === nextName && prev.arguments === nextArgs && Boolean(prev.streaming) === Boolean(call.partial)) {
      return nodes
    }
    const parts = prevParts.slice()
    parts[existingIdx] = {
      ...prev,
      name: nextName,
      arguments: nextArgs,
      ...(call.partial ? { streaming: true } : { streaming: false }),
    }
    return replaceLast(nodes, { ...last, parts, streaming: true, finished: false })
  }
  const parts = prevParts.slice()
  // 首次在当前 reply 挂载该工具预览：顺手关闭前一个流式气泡光标
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const p = parts[i]!
    if ((p.kind === 'assistant' || p.kind === 'think') && p.streaming) {
      parts[i] = { ...p, streaming: false }
    }
  }
  const activeStep = last.activeStep ?? last.steps?.at(-1)?.step
  parts.push({
    id: `t-${call.id}`,
    kind: 'tool',
    callId: call.id,
    name: call.name,
    arguments: call.arguments,
    ...(call.partial ? { streaming: true } : {}),
    ...(activeStep != null ? { step: activeStep } : {}),
  })
  return replaceLast(nodes, { ...last, parts, streaming: true, finished: false })
}
