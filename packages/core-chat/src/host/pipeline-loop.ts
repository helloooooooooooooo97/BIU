import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import type { Context } from 'cordis'
import { currentAccountId, currentTenantScope } from '@biu/host-runtime/data-paths'
import { getAccountPort, getAgentDispatchPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { allocateRecordId } from '@biu/type-file-system'
import {
  PIPELINE_LOOP_MAX_ITERATIONS,
  PIPELINE_UNGROUPED_WORKTREE_KEY,
  buildWorktreePipelines,
  isCancelledTurnEndReason,
  isErrorTurnEndReason,
  isPipelineBranch,
  isPipelineNodeCompleted,
  isPipelineTurnComplete,
  normalizeLoopMaxIterations,
  normalizePipelineLoopMode,
  normalizePipelineWorktreeKey,
  type HostAgentState,
  type HostAgentStateSnapshot,
  type MessageSender,
  type PipelineLoopDagInfo,
  type PipelineLoopIterationRecord,
  type PipelineLoopMode,
  type PipelineLoopRun,
  type PipelineLoopStopReason,
  type PipelineLoopTemplateNode,
  type PipelineNodeInput,
  type SessionConfig,
  type SessionEvent,
  type SessionRecord,
  type SessionSummary,
} from '@biu/types/session'
import { stripAcpRemoteSessionId } from './chat-config.ts'
import { readAgentStateSnapshot } from './chat-runtime.ts'
import {
  collectWorktreeGitSummary,
  extractLastAssistantReply,
  isHandoffUpstreamErrorReply,
  validateAgentDependsOnCycle,
} from './pipeline-handoff.ts'
import type { PipelineLoopStore } from './pipeline-loop-store.ts'

const execFileAsync = promisify(execFile)

export const LOOP_LEDGER_ITER_MAX_CHARS = 1200
export const LOOP_CUMULATIVE_LEDGER_MAX_CHARS = 3600
export const LOOP_SEED_PROMPT_MAX_CHARS = 16_000
const LOOP_GIT_TIMEOUT_MS = 3000
const MAX_TRACKED_LOOP_AGENTS = 4096

export const LOOP_CONVERGED_RE = /\[LOOP_CONVERGED\]|<loop_converged\s*\/?>/i
const LOOP_LEDGER_BLOCK_RE = /\[LOOP_LEDGER\]([\s\S]*?)\[\/LOOP_LEDGER\]/gi

export class PipelineLoopError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'PipelineLoopError'
    this.status = status
    this.code = code
  }
}

const loopLocks = new Map<string, Promise<void>>()

export async function withLoopLock<T>(loopRunId: string, fn: () => Promise<T>): Promise<T> {
  const prev = loopLocks.get(loopRunId) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => current)
  loopLocks.set(loopRunId, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (loopLocks.get(loopRunId) === tail) {
      loopLocks.delete(loopRunId)
    }
  }
}

export interface PipelineLoopRuntimeOptions {
  gitSummaryLoader?: (cwd?: string | null) => Promise<string>
  gitFingerprintLoader?: (cwd?: string | null) => Promise<string | undefined>
  sendToAgent?: (agentId: string, text: string, opts: { sender?: MessageSender }) => Promise<void>
  cancelAgent?: (agentId: string) => Promise<void> | void
  notifyLoopEvent?: (payload: {
    loopRunId: string
    title: string
    status: PipelineLoopRun['status']
    stopReason?: PipelineLoopStopReason
    currentIteration: number
    maxIterations: number
    latestRootAgentId: string
    accountId: string
    workspaceId: string
  }) => Promise<void> | void
  now?: () => number
}

/**
 * Computes a deterministic SHA-256 fingerprint of the git worktree state
 * (`HEAD` + `status --porcelain` + `diff --stat`).
 * Returns `undefined` when `worktreePath` is empty, host paths are disabled, or the path is not a git repo.
 */
export async function collectWorktreeGitFingerprint(
  worktreePath?: string | null,
  opts?: { allowHostPath?: boolean; timeoutMs?: number },
): Promise<string | undefined> {
  const cwd = typeof worktreePath === 'string' ? worktreePath.trim() : ''
  if (!cwd) return undefined
  const allowHost = opts?.allowHostPath ?? getRuntimePolicy().allowHostPathBinding
  if (!allowHost) return undefined
  const timeout = opts?.timeoutMs ?? LOOP_GIT_TIMEOUT_MS

  const runGit = async (args: string[]): Promise<{ ok: boolean; stdout: string }> => {
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd,
        timeout,
        maxBuffer: 512 * 1024,
      })
      return { ok: true, stdout: String(stdout ?? '') }
    } catch {
      return { ok: false, stdout: '' }
    }
  }

  const headRes = await runGit(['rev-parse', 'HEAD'])
  if (!headRes.ok || !headRes.stdout.trim()) return undefined

  const [statusRes, diffStatRes] = await Promise.all([
    runGit(['status', '--porcelain']),
    runGit(['diff', '--stat']),
  ])
  const payload = `${headRes.stdout.trim()}\n---\n${statusRes.stdout.trim()}\n---\n${diffStatRes.stdout.trim()}`
  return createHash('sha256').update(payload).digest('hex')
}

export function hasConvergedSignal(replies: readonly string[]): boolean {
  for (const reply of replies) {
    if (typeof reply === 'string' && LOOP_CONVERGED_RE.test(reply)) return true
  }
  return false
}

export function extractIterationLedger(
  leafReplies: ReadonlyArray<{ agentId: string; title: string; reply: string }>,
  gitSummary: string,
  iteration: number,
): string {
  const explicitBlocks: string[] = []
  for (const item of leafReplies) {
    if (!item.reply) continue
    LOOP_LEDGER_BLOCK_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = LOOP_LEDGER_BLOCK_RE.exec(item.reply)) !== null) {
      const block = (match[1] ?? '').trim()
      if (block) explicitBlocks.push(block)
    }
  }

  let raw: string
  if (explicitBlocks.length > 0) {
    raw = explicitBlocks.join('\n\n')
  } else {
    const parts: string[] = []
    for (const item of leafReplies) {
      const text = item.reply.trim()
      if (!text) continue
      const label = item.title?.trim() || item.agentId
      const clipped = text.length > 900 ? `${text.slice(0, 900)}…` : text
      parts.push(leafReplies.length > 1 ? `[${label}] ${clipped}` : clipped)
    }
    const cleanGit = gitSummary.trim()
    if (cleanGit) {
      const gitClip = cleanGit.length > 350 ? `${cleanGit.slice(0, 350)}…` : cleanGit
      parts.push(`Git:\n${gitClip}`)
    }
    raw = parts.join('\n\n') || `第 ${iteration} 轮已完成（无文本摘要）`
  }

  if (raw.length <= LOOP_LEDGER_ITER_MAX_CHARS) return raw
  return `${raw.slice(0, LOOP_LEDGER_ITER_MAX_CHARS - 1)}…`
}

function summarizeOldIterationLine(iter: PipelineLoopIterationRecord): string {
  const firstLine = (iter.ledgerSummary ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
  const changeTag = iter.noCodeChange ? '无代码改动' : '有代码改动'
  const base = firstLine ? `第 ${iter.iteration} 轮（${changeTag}）：${firstLine}` : `第 ${iter.iteration} 轮（${changeTag}）`
  return base.length <= 200 ? base : `${base.slice(0, 199)}…`
}

/**
 * Builds a bounded cumulative ledger (strictly <= 3600 chars) across all completed iterations:
 * - Last 2 iterations preserve full `ledgerSummary` (each <= 1200 chars).
 * - Earlier iterations are compressed into 1-2 line summaries (<= 200 chars each).
 */
export function buildCumulativeLedger(iterations: readonly PipelineLoopIterationRecord[]): string {
  const relevant = iterations.filter((it) => it.ledgerSummary || it.status !== 'running')
  if (!relevant.length) return ''

  const recentCount = 2
  const older = relevant.length > recentCount ? relevant.slice(0, relevant.length - recentCount) : []
  const recent = relevant.slice(-recentCount)

  const recentBlocks = recent.map((it) => {
    const body = (it.ledgerSummary?.trim() || `状态：${it.status}`).slice(0, LOOP_LEDGER_ITER_MAX_CHARS)
    return `#### 第 ${it.iteration} 轮\n${body}`
  })

  const olderLines = older.map(summarizeOldIterationLine)
  let sections: string[] = []
  if (olderLines.length) {
    sections.push(`#### 更早轮次摘要\n${olderLines.map((line) => `- ${line}`).join('\n')}`)
  }
  sections = [...sections, ...recentBlocks]

  let combined = sections.join('\n\n')
  if (combined.length <= LOOP_CUMULATIVE_LEDGER_MAX_CHARS) return combined

  // Drop oldest compressed lines first to preserve the most recent 2 iterations intact.
  const keptOlder = [...olderLines]
  while (keptOlder.length > 0) {
    keptOlder.shift()
    const rebuilt = [
      ...(keptOlder.length ? [`#### 更早轮次摘要\n${keptOlder.map((line) => `- ${line}`).join('\n')}`] : []),
      ...recentBlocks,
    ].join('\n\n')
    if (rebuilt.length <= LOOP_CUMULATIVE_LEDGER_MAX_CHARS) return rebuilt
    combined = rebuilt
  }

  return `${combined.slice(0, LOOP_CUMULATIVE_LEDGER_MAX_CHARS - 1)}…`
}

export function buildLoopRoundSeedPacket(input: {
  iteration: number
  maxIterations: number
  seedPrompt: string
  cumulativeLedger: string
  gitSummary?: string
}): string {
  const sections: string[] = [`[Pipeline Loop · 第 ${input.iteration}/${input.maxIterations} 轮]`]
  sections.push(`### 初始任务指令\n${input.seedPrompt.trim()}`)
  if (input.cumulativeLedger.trim()) {
    sections.push(`### 前序轮次精简台账\n${input.cumulativeLedger.trim()}`)
  }
  const git = input.gitSummary?.trim()
  if (git) {
    sections.push(`### 当前 Worktree Git 状态\n\`\`\`\n${git}\n\`\`\``)
  }
  sections.push(
    [
      '### 本轮收敛协议',
      '- 本轮对话上下文已全新重置，但当前 worktree 已完整保留前序轮次的代码改动与提交。',
      '- 请基于当前代码状态继续验证、优化或修复未决问题，避免重复已完成的改动。',
      '- 若本轮确认目标已达成且无剩余高价值问题，请在末棒回复中包含 `[LOOP_CONVERGED]`。',
      '- 建议在末棒回复末尾附带 `[LOOP_LEDGER]...[/LOOP_LEDGER]` 区块总结本轮变更与遗留项（供下一轮台账注入）。',
    ].join('\n'),
  )
  return sections.join('\n\n')
}

export function buildPipelineLoopDagInfo(
  run: PipelineLoopRun,
  viewedIteration: number,
): PipelineLoopDagInfo {
  return {
    loopRunId: run.loopRunId,
    status: run.status,
    ...(run.stopReason ? { stopReason: run.stopReason } : {}),
    loopMode: run.loopMode,
    maxIterations: run.maxIterations,
    stopOnNoChange: run.stopOnNoChange,
    currentIteration: run.currentIteration,
    viewedIteration,
    seedPrompt: run.seedPrompt,
    iterations: run.iterations.map((it) => ({
      iteration: it.iteration,
      status: it.status,
      rootAgentId: it.rootAgentId,
      nodeCount: it.nodeIds.length,
      startedAt: it.startedAt,
      ...(it.endedAt ? { endedAt: it.endedAt } : {}),
      ...(it.noCodeChange !== undefined ? { noCodeChange: it.noCodeChange } : {}),
      ...(it.convergedSignal !== undefined ? { convergedSignal: it.convergedSignal } : {}),
      ...(it.ledgerSummary ? { ledgerSummary: it.ledgerSummary } : {}),
      ...(it.stopReason ? { stopReason: it.stopReason } : {}),
    })),
  }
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
    loopRunId: summary.config?.loopRunId,
    loopIteration: summary.config?.loopIteration,
    projectPath: summary.project?.path ?? null,
    createdAt: summary.config?.createdAt ?? summary.updatedAt,
    updatedAt: summary.updatedAt,
    lastMessageAt: summary.lastMessageAt,
    summary,
  }
}

function readLoopNodeSnapshot(ctx: Context, summary: SessionSummary): HostAgentStateSnapshot {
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

function extractFirstUserMessage(events: readonly SessionEvent[]): string {
  for (const ev of events) {
    if (ev?.type === 'user/message' && typeof ev.text === 'string' && ev.text.trim()) {
      return ev.text.trim().slice(0, LOOP_SEED_PROMPT_MAX_CHARS)
    }
  }
  return ''
}

function buildTemplateNodeFromSummary(
  summary: SessionSummary,
  dependsOnSlots: string[],
): PipelineLoopTemplateNode {
  const cfg = summary.config
  const cleanAcp = cfg?.acp ? stripAcpRemoteSessionId(cfg.acp) : undefined
  return {
    slotId: summary.id,
    title: cfg?.title?.trim() || summary.title || summary.id,
    dependsOnSlots: [...dependsOnSlots],
    ...(cfg?.pipelinePrompt ? { pipelinePrompt: cfg.pipelinePrompt } : {}),
    ...(cfg?.handoffMode ? { handoffMode: cfg.handoffMode } : {}),
    ...(cfg?.runtime ? { runtime: cfg.runtime } : {}),
    ...(cleanAcp ? { acp: cleanAcp } : {}),
    ...(cfg?.provider ? { provider: cfg.provider } : {}),
    ...(cfg?.model ? { model: cfg.model } : {}),
    ...(cfg?.templateId ? { templateId: cfg.templateId } : {}),
    ...(cfg?.agentMode ? { agentMode: cfg.agentMode } : {}),
    ...(typeof cfg?.systemPrompt === 'string' ? { systemPrompt: cfg.systemPrompt } : {}),
    ...(cfg?.skills?.length ? { skills: [...cfg.skills] } : {}),
    ...(cfg?.tools?.length ? { tools: [...cfg.tools] } : {}),
    ...(cfg?.extraTools?.length ? { extraTools: [...cfg.extraTools] } : {}),
    ...(cfg?.maxSteps ? { maxSteps: cfg.maxSteps } : {}),
    ...(cfg?.autoCompactInputTokens ? { autoCompactInputTokens: cfg.autoCompactInputTokens } : {}),
    ...(cfg?.locale ? { locale: cfg.locale } : {}),
  }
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

async function resolveLoopNoticeScope(
  ctx: Context,
  run: PipelineLoopRun,
  latestRootAgentId: string,
): Promise<{ accountId: string; workspaceId: string }> {
  const scope = currentTenantScope()
  let accountId = run.accountId?.trim() || scope.accountId.trim()
  let workspaceId =
    (run.workspaceId && run.workspaceId !== 'default' ? run.workspaceId : '') ||
    scope.workspaceId.trim()
  if (accountId && workspaceId) return { accountId, workspaceId }
  const accStore = getAccountPort(ctx)?.store
  if (typeof accStore?.tenantForRecordAsync === 'function' && latestRootAgentId) {
    try {
      const tenant = await accStore.tenantForRecordAsync('/agents', latestRootAgentId)
      if (!accountId && tenant?.accountId?.trim()) accountId = tenant.accountId.trim()
      if (!workspaceId && tenant?.workspaceId?.trim()) workspaceId = tenant.workspaceId.trim()
    } catch {
      /* ignore */
    }
  }
  return { accountId, workspaceId }
}

async function dispatchLoopNotice(
  ctx: Context,
  run: PipelineLoopRun,
  opts: PipelineLoopRuntimeOptions,
): Promise<void> {
  const latestIter = run.iterations[run.iterations.length - 1]
  const latestRootAgentId = latestIter?.rootAgentId ?? ''
  const scope = await resolveLoopNoticeScope(ctx, run, latestRootAgentId)
  if (opts.notifyLoopEvent) {
    await opts.notifyLoopEvent({
      loopRunId: run.loopRunId,
      title: run.title,
      status: run.status,
      ...(run.stopReason ? { stopReason: run.stopReason } : {}),
      currentIteration: run.currentIteration,
      maxIterations: run.maxIterations,
      latestRootAgentId,
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
    })
    return
  }

  const notices =
    typeof ctx.get === 'function' ? (ctx.get('notices' as never) as NoticesLike | undefined) : undefined
  if (!notices) return

  let title = ''
  let body = ''
  let level: 'info' | 'success' | 'warning' | 'error' = 'info'

  if (run.status === 'paused_manual') {
    title = `Loop 待继续：${run.title}`
    body = `第 ${run.currentIteration}/${run.maxIterations} 轮已完成，打开拓扑图确认后可启动第 ${run.currentIteration + 1} 轮。`
    level = 'info'
  } else if (run.status === 'completed') {
    const reasonText =
      run.stopReason === 'converged'
        ? '已检测到收敛信号'
        : run.stopReason === 'no_changes'
          ? '本轮无代码改动，已提前收敛'
          : `已达最大轮次 ${run.maxIterations}`
    title = `Loop 已完成：${run.title}`
    body = `共执行 ${run.currentIteration}/${run.maxIterations} 轮（${reasonText}）。`
    level = 'success'
  } else if (run.status === 'stopped' && run.stopReason !== 'user_stopped') {
    const reasonText = run.stopReason === 'node_cancelled' ? '节点已取消' : '节点报错'
    title = `Loop 已熔断停止：${run.title}`
    body = `第 ${run.currentIteration}/${run.maxIterations} 轮因${reasonText}停止。`
    level = 'error'
  } else {
    return
  }

  const href = latestRootAgentId ? `/agents/${encodeURIComponent(latestRootAgentId)}` : undefined
  const sourceKey = `pipeline-loop:${run.loopRunId}:${run.currentIteration}:${run.status}`
  const nowFn = opts.now ?? (() => Date.now())

  let noticeId: string | undefined
  if (notices.store?.hasSqlDriver?.() && typeof notices.pushAsync === 'function') {
    try {
      const row = await notices.pushAsync({
        title,
        body,
        kind: 'session',
        ...(href ? { href } : {}),
        sourceKey,
        ...(scope.accountId ? { accountId: scope.accountId } : {}),
        ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
      })
      noticeId = row?.id
    } catch (error) {
      console.warn('[pipeline-loop] failed to push loop notice', error)
    }
  }
  notices.emitToast?.(
    {
      id: noticeId ?? sourceKey,
      title,
      body,
      level,
      ...(href ? { href } : {}),
      durationMs: 6500,
      createdAt: nowFn(),
      ...(latestRootAgentId ? { agentId: latestRootAgentId } : {}),
      silentIfFocused: false,
    },
    scope.workspaceId,
    scope.accountId,
  )
}

async function sendPacketToAgent(
  ctx: Context,
  agentId: string,
  packet: string,
  opts: PipelineLoopRuntimeOptions,
): Promise<void> {
  if (opts.sendToAgent) {
    await opts.sendToAgent(agentId, packet, {})
    return
  }
  const dispatch = getAgentDispatchPort(ctx)
  if (dispatch?.isDistributed === true) {
    const scope = currentTenantScope()
    await dispatch.dispatchSessionTurn({
      agentId,
      prompt: packet,
      ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
      ...(scope.accountId ? { accountId: scope.accountId } : {}),
    })
    return
  }
  const agent = await ctx.agents.create(agentId)
  await agent.send(packet, { wait: false })
}

async function cancelActiveIterationNodes(
  ctx: Context,
  iterRecord: PipelineLoopIterationRecord,
  opts: PipelineLoopRuntimeOptions,
  excludeAgentId?: string,
): Promise<void> {
  for (const nodeId of iterRecord.nodeIds) {
    if (excludeAgentId && nodeId === excludeAgentId) continue
    try {
      if (opts.cancelAgent) {
        await opts.cancelAgent(nodeId)
      } else {
        const handle = ctx.agents?.get?.(nodeId) as { cancel?: () => void } | undefined
        handle?.cancel?.()
      }
    } catch {
      /* best effort */
    }
  }
}

export async function cloneAndDispatchNextIterationUnlocked(
  ctx: Context,
  store: PipelineLoopStore,
  run: PipelineLoopRun,
  opts: PipelineLoopRuntimeOptions = {},
): Promise<PipelineLoopRun> {
  const nowFn = opts.now ?? (() => Date.now())
  const nextIter = run.currentIteration + 1
  if (nextIter > run.maxIterations) {
    throw new PipelineLoopError(409, 'PIPELINE_LOOP_MAX_REACHED', '已达到最大循环轮次上限')
  }

  const slotToNewAgentId: Record<string, string> = {}
  const createdIds: string[] = []

  try {
    for (const tpl of run.templateNodes) {
      const newId = allocateRecordId()
      const mappedDeps = tpl.dependsOnSlots
        .map((slot) => slotToNewAgentId[slot])
        .filter((id): id is string => Boolean(id))

      if (mappedDeps.length > 0) {
        await validateAgentDependsOnCycle(ctx.sessions, newId, mappedDeps)
      }

      const cleanAcp = tpl.acp ? stripAcpRemoteSessionId(tpl.acp) : undefined
      const config: SessionConfig = {
        title: tpl.title,
        loopRunId: run.loopRunId,
        loopIteration: nextIter,
        ...(mappedDeps.length > 0 ? { dependsOn: mappedDeps } : {}),
        ...(tpl.pipelinePrompt ? { pipelinePrompt: tpl.pipelinePrompt } : {}),
        ...(tpl.handoffMode ? { handoffMode: tpl.handoffMode } : {}),
        ...(tpl.runtime ? { runtime: tpl.runtime } : {}),
        ...(cleanAcp ? { acp: cleanAcp } : {}),
        ...(tpl.provider ? { provider: tpl.provider } : {}),
        ...(tpl.model ? { model: tpl.model } : {}),
        ...(tpl.templateId ? { templateId: tpl.templateId } : {}),
        ...(tpl.agentMode ? { agentMode: tpl.agentMode } : {}),
        ...(typeof tpl.systemPrompt === 'string' ? { systemPrompt: tpl.systemPrompt } : {}),
        ...(tpl.skills?.length ? { skills: [...tpl.skills] } : {}),
        ...(tpl.tools?.length ? { tools: [...tpl.tools] } : {}),
        ...(tpl.extraTools?.length ? { extraTools: [...tpl.extraTools] } : {}),
        ...(tpl.maxSteps ? { maxSteps: tpl.maxSteps } : {}),
        ...(tpl.autoCompactInputTokens ? { autoCompactInputTokens: tpl.autoCompactInputTokens } : {}),
        ...(tpl.locale ? { locale: tpl.locale } : {}),
      }

      await ctx.sessions.create(newId, {
        title: tpl.title,
        ...(tpl.locale ? { locale: tpl.locale } : {}),
        config,
      })
      createdIds.push(newId)
      slotToNewAgentId[tpl.slotId] = newId

      if (run.worktreePath) {
        await ctx.sessions.setProject(newId, {
          path: run.worktreePath,
          create: false,
        })
      }
    }
  } catch (error) {
    // Atomic rollback of partially created nodes in this failed round
    for (const createdId of createdIds.reverse()) {
      await ctx.sessions.delete(createdId).catch(() => undefined)
    }
    const now = nowFn()
    const failedRun: PipelineLoopRun = {
      ...run,
      status: 'stopped',
      stopReason: 'node_error',
      updatedAt: now,
    }
    await store.saveAsync(failedRun, { workspaceId: run.workspaceId })
    throw error
  }

  const startGitFingerprint = run.worktreePath
    ? await (opts.gitFingerprintLoader
        ? opts.gitFingerprintLoader(run.worktreePath).catch(() => undefined)
        : collectWorktreeGitFingerprint(run.worktreePath))
    : undefined

  const now = nowFn()
  const nextRecord: PipelineLoopIterationRecord = {
    iteration: nextIter,
    status: 'running',
    rootAgentId: createdIds[0]!,
    nodeIds: [...createdIds],
    slotToAgentId: { ...slotToNewAgentId },
    startedAt: now,
    ...(startGitFingerprint ? { startGitFingerprint } : {}),
  }

  const cumulativeLedger = buildCumulativeLedger(run.iterations)
  const gitSummary = run.worktreePath
    ? await (opts.gitSummaryLoader
        ? opts.gitSummaryLoader(run.worktreePath).catch(() => '')
        : collectWorktreeGitSummary(run.worktreePath))
    : ''

  const updatedRun: PipelineLoopRun = {
    ...run,
    status: 'running',
    currentIteration: nextIter,
    iterations: [...run.iterations, nextRecord],
    updatedAt: now,
  }
  delete updatedRun.stopReason
  const saved = await store.saveAsync(updatedRun, { workspaceId: run.workspaceId })

  const seedPacket = buildLoopRoundSeedPacket({
    iteration: nextIter,
    maxIterations: run.maxIterations,
    seedPrompt: run.seedPrompt,
    cumulativeLedger,
    gitSummary,
  })

  const entryIds = run.templateNodes
    .filter((tpl) => tpl.dependsOnSlots.length === 0)
    .map((tpl) => slotToNewAgentId[tpl.slotId])
    .filter((id): id is string => Boolean(id))

  const dispatchTargets = entryIds.length > 0 ? entryIds : [createdIds[0]!]
  try {
    for (const targetId of dispatchTargets) {
      await sendPacketToAgent(ctx, targetId, seedPacket, opts)
    }
  } catch (error) {
    const failedIter: PipelineLoopIterationRecord = {
      ...nextRecord,
      status: 'error',
      endedAt: nowFn(),
      stopReason: 'node_error',
    }
    const stoppedRun: PipelineLoopRun = {
      ...saved,
      status: 'stopped',
      stopReason: 'node_error',
      iterations: [...run.iterations, failedIter],
      updatedAt: nowFn(),
    }
    await store.saveAsync(stoppedRun, { workspaceId: run.workspaceId })
    throw error
  }

  return saved
}

function findLeafSlotIds(templateNodes: readonly PipelineLoopTemplateNode[]): Set<string> {
  const referenced = new Set<string>()
  for (const node of templateNodes) {
    for (const dep of node.dependsOnSlots) referenced.add(dep)
  }
  const leaves = new Set<string>()
  for (const node of templateNodes) {
    if (!referenced.has(node.slotId)) leaves.add(node.slotId)
  }
  if (leaves.size === 0 && templateNodes.length > 0) {
    leaves.add(templateNodes[templateNodes.length - 1]!.slotId)
  }
  return leaves
}

async function evaluateIterationCompletionUnlocked(
  ctx: Context,
  store: PipelineLoopStore,
  loopRunId: string,
  opts: PipelineLoopRuntimeOptions = {},
  workspaceOverride?: string,
): Promise<PipelineLoopRun | null> {
  const run = await store.getAsync(
    loopRunId,
    workspaceOverride ? { workspaceId: workspaceOverride } : undefined,
  )
  if (!run || run.status !== 'running') return run

  const iterIdx = run.iterations.findIndex((it) => it.iteration === run.currentIteration)
  if (iterIdx < 0) return run
  const iterRecord = run.iterations[iterIdx]!
  if (iterRecord.status !== 'running') return run

  const summaries = await ctx.sessions.listSummaries()
  const byId = new Map(summaries.map((s) => [s.id, s]))
  const nowFn = opts.now ?? (() => Date.now())

  const repliesByNode = new Map<string, string>()
  let allCompleted = true

  for (const nodeId of iterRecord.nodeIds) {
    const summary = byId.get(nodeId)
    if (!summary) {
      const now = nowFn()
      const nextIters = [...run.iterations]
      nextIters[iterIdx] = {
        ...iterRecord,
        status: 'stopped',
        endedAt: now,
        stopReason: 'user_stopped',
      }
      const stopped: PipelineLoopRun = {
        ...run,
        status: 'stopped',
        stopReason: 'user_stopped',
        iterations: nextIters,
        updatedAt: now,
      }
      const saved = await store.saveAsync(stopped, { workspaceId: run.workspaceId })
      await cancelActiveIterationNodes(ctx, iterRecord, opts, nodeId)
      return saved
    }

    const snap = readLoopNodeSnapshot(ctx, summary)
    const reason = snap.lastTurnEndReason ?? summary.lastTurnEndReason
    if (snap.state === 'error' || isErrorTurnEndReason(reason)) {
      const now = nowFn()
      const nextIters = [...run.iterations]
      nextIters[iterIdx] = {
        ...iterRecord,
        status: 'error',
        endedAt: now,
        stopReason: 'node_error',
      }
      const stopped: PipelineLoopRun = {
        ...run,
        status: 'stopped',
        stopReason: 'node_error',
        iterations: nextIters,
        updatedAt: now,
      }
      const saved = await store.saveAsync(stopped, { workspaceId: run.workspaceId })
      await cancelActiveIterationNodes(ctx, iterRecord, opts, nodeId)
      await dispatchLoopNotice(ctx, saved, opts)
      return saved
    }

    if (isCancelledTurnEndReason(reason)) {
      const now = nowFn()
      const nextIters = [...run.iterations]
      nextIters[iterIdx] = {
        ...iterRecord,
        status: 'cancelled',
        endedAt: now,
        stopReason: 'node_cancelled',
      }
      const stopped: PipelineLoopRun = {
        ...run,
        status: 'stopped',
        stopReason: 'node_cancelled',
        iterations: nextIters,
        updatedAt: now,
      }
      const saved = await store.saveAsync(stopped, { workspaceId: run.workspaceId })
      await cancelActiveIterationNodes(ctx, iterRecord, opts, nodeId)
      await dispatchLoopNotice(ctx, saved, opts)
      return saved
    }

    if (!isPipelineNodeCompleted({ state: snap.state, lastTurnEndReason: reason })) {
      allCompleted = false
      continue
    }

    let full: SessionRecord | undefined
    try {
      full = await ctx.sessions.get(nodeId)
    } catch {
      full = undefined
    }
    const reply = full?.events?.length ? extractLastAssistantReply(full.events) : ''
    repliesByNode.set(nodeId, reply)
    if (isHandoffUpstreamErrorReply(reply)) {
      const now = nowFn()
      const nextIters = [...run.iterations]
      nextIters[iterIdx] = {
        ...iterRecord,
        status: 'error',
        endedAt: now,
        stopReason: 'node_error',
      }
      const stopped: PipelineLoopRun = {
        ...run,
        status: 'stopped',
        stopReason: 'node_error',
        iterations: nextIters,
        updatedAt: now,
      }
      const saved = await store.saveAsync(stopped, { workspaceId: run.workspaceId })
      await cancelActiveIterationNodes(ctx, iterRecord, opts, nodeId)
      await dispatchLoopNotice(ctx, saved, opts)
      return saved
    }
  }

  if (!allCompleted) return run

  // All nodes in the current iteration completed cleanly without engine errors!
  const leafSlots = findLeafSlotIds(run.templateNodes)
  const leafIds: string[] = []
  for (const tpl of run.templateNodes) {
    if (!leafSlots.has(tpl.slotId)) continue
    const aid = iterRecord.slotToAgentId[tpl.slotId]
    if (aid && iterRecord.nodeIds.includes(aid)) leafIds.push(aid)
  }
  const effectiveLeafIds = leafIds.length > 0 ? leafIds : [iterRecord.nodeIds[iterRecord.nodeIds.length - 1]!]

  const leafReplies = effectiveLeafIds.map((id) => ({
    agentId: id,
    title: byId.get(id)?.title ?? id,
    reply: repliesByNode.get(id) ?? '',
  }))

  const convergedSignal = hasConvergedSignal(leafReplies.map((r) => r.reply))

  const [endGitFingerprint, gitSummary] = await Promise.all([
    run.worktreePath
      ? opts.gitFingerprintLoader
        ? opts.gitFingerprintLoader(run.worktreePath).catch(() => undefined)
        : collectWorktreeGitFingerprint(run.worktreePath)
      : Promise.resolve(undefined),
    run.worktreePath
      ? opts.gitSummaryLoader
        ? opts.gitSummaryLoader(run.worktreePath).catch(() => '')
        : collectWorktreeGitSummary(run.worktreePath)
      : Promise.resolve(''),
  ])

  const noCodeChange = Boolean(
    iterRecord.startGitFingerprint &&
      endGitFingerprint &&
      endGitFingerprint === iterRecord.startGitFingerprint,
  )
  const ledgerSummary = extractIterationLedger(leafReplies, gitSummary, iterRecord.iteration)
  const now = nowFn()

  const completedIter: PipelineLoopIterationRecord = {
    ...iterRecord,
    status: 'completed',
    endedAt: now,
    ...(endGitFingerprint ? { endGitFingerprint } : {}),
    ...(iterRecord.startGitFingerprint && endGitFingerprint ? { noCodeChange } : {}),
    ...(convergedSignal ? { convergedSignal: true } : {}),
    ledgerSummary,
  }

  const nextIters = [...run.iterations]
  nextIters[iterIdx] = completedIter

  if (convergedSignal) {
    completedIter.stopReason = 'converged'
    const finished: PipelineLoopRun = {
      ...run,
      status: 'completed',
      stopReason: 'converged',
      iterations: nextIters,
      updatedAt: now,
    }
    const saved = await store.saveAsync(finished, { workspaceId: run.workspaceId })
    await dispatchLoopNotice(ctx, saved, opts)
    return saved
  }

  if (noCodeChange && run.stopOnNoChange) {
    completedIter.stopReason = 'no_changes'
    const finished: PipelineLoopRun = {
      ...run,
      status: 'completed',
      stopReason: 'no_changes',
      iterations: nextIters,
      updatedAt: now,
    }
    const saved = await store.saveAsync(finished, { workspaceId: run.workspaceId })
    await dispatchLoopNotice(ctx, saved, opts)
    return saved
  }

  if (run.currentIteration >= run.maxIterations) {
    completedIter.stopReason = 'max_iterations'
    const finished: PipelineLoopRun = {
      ...run,
      status: 'completed',
      stopReason: 'max_iterations',
      iterations: nextIters,
      updatedAt: now,
    }
    const saved = await store.saveAsync(finished, { workspaceId: run.workspaceId })
    await dispatchLoopNotice(ctx, saved, opts)
    return saved
  }

  if (run.loopMode === 'auto') {
    const intermediate: PipelineLoopRun = {
      ...run,
      iterations: nextIters,
      updatedAt: now,
    }
    const savedMid = await store.saveAsync(intermediate, { workspaceId: run.workspaceId })
    return cloneAndDispatchNextIterationUnlocked(ctx, store, savedMid, opts)
  }

  const paused: PipelineLoopRun = {
    ...run,
    status: 'paused_manual',
    iterations: nextIters,
    updatedAt: now,
  }
  const saved = await store.saveAsync(paused, { workspaceId: run.workspaceId })
  await dispatchLoopNotice(ctx, saved, opts)
  return saved
}

export async function evaluateIterationCompletion(
  ctx: Context,
  store: PipelineLoopStore,
  loopRunId: string,
  opts: PipelineLoopRuntimeOptions = {},
  workspaceOverride?: string,
): Promise<PipelineLoopRun | null> {
  return withLoopLock(loopRunId, () =>
    evaluateIterationCompletionUnlocked(ctx, store, loopRunId, opts, workspaceOverride),
  )
}

export interface EnablePipelineLoopInput {
  maxIterations?: number
  loopMode?: PipelineLoopMode
  stopOnNoChange?: boolean
  seedPrompt?: string
  title?: string
}

export async function enablePipelineLoop(
  ctx: Context,
  store: PipelineLoopStore,
  agentId: string,
  input: EnablePipelineLoopInput = {},
  opts: PipelineLoopRuntimeOptions = {},
): Promise<PipelineLoopRun> {
  const summaries = await ctx.sessions.listSummaries()
  const target = summaries.find((s) => s.id === agentId)
  if (!target) {
    throw new PipelineLoopError(404, 'UNKNOWN_SESSION', `unknown session: ${agentId}`)
  }

  const worktreeKey = summaryWorktreeKey(target)
  const sameWorktree = summaries.filter((s) => summaryWorktreeKey(s) === worktreeKey)
  const branch =
    target.project?.branch?.trim() ||
    sameWorktree.find((s) => s.project?.branch?.trim())?.project?.branch?.trim()
  if (branch && !isPipelineBranch(branch)) {
    throw new PipelineLoopError(
      400,
      'PIPELINE_BRANCH_REQUIRED',
      `仅 pipeline/ 前缀分支支持开启 Loop（当前分支：${branch}）`,
    )
  }

  const existingWorktreeLoop = await store.getByWorktreeAsync(worktreeKey)
  if (
    existingWorktreeLoop &&
    (existingWorktreeLoop.status === 'running' || existingWorktreeLoop.status === 'paused_manual')
  ) {
    throw new PipelineLoopError(
      409,
      'PIPELINE_LOOP_ALREADY_ENABLED',
      '该 worktree 已存在进行中的 Loop，请直接通过 Loop 控制接口调整或继续',
    )
  }

  const { pipelines } = buildWorktreePipelines(sameWorktree.map(summaryToPipelineInput), worktreeKey)
  const matched = pipelines.find((p) => p.nodes.some((n) => n.id === agentId))

  if (!matched || matched.nodes.length < 2) {
    throw new PipelineLoopError(
      400,
      'PIPELINE_TOO_SMALL',
      '需要至少包含 2 个有依赖关系的同 worktree 代理节点才能开启 Loop',
    )
  }

  const existingLoopNode = matched.nodes.find((n) => n.item.summary.config?.loopRunId)
  if (existingLoopNode) {
    throw new PipelineLoopError(
      409,
      'PIPELINE_LOOP_ALREADY_ENABLED',
      '该流水线已开启 Loop，请直接通过 Loop 控制接口调整或继续',
    )
  }

  // Resolve seedPrompt from explicit input or entry node(s)
  let seedPrompt = typeof input.seedPrompt === 'string' ? input.seedPrompt.trim().slice(0, LOOP_SEED_PROMPT_MAX_CHARS) : ''
  if (!seedPrompt) {
    const entryNodes = matched.nodes.filter((n) => n.dependsOn.length === 0)
    for (const entry of entryNodes) {
      const full = await ctx.sessions.get(entry.id).catch(() => undefined)
      const fromMsg = full?.events?.length ? extractFirstUserMessage(full.events) : ''
      if (fromMsg) {
        seedPrompt = fromMsg
        break
      }
      const fromPrompt = entry.item.summary.config?.pipelinePrompt?.trim()
      if (fromPrompt) {
        seedPrompt = fromPrompt.slice(0, LOOP_SEED_PROMPT_MAX_CHARS)
        break
      }
    }
  }
  if (!seedPrompt) {
    throw new PipelineLoopError(
      400,
      'SEED_PROMPT_REQUIRED',
      '请提供每轮入口节点的初始任务指令（seedPrompt）',
    )
  }

  const maxIterations = normalizeLoopMaxIterations(input.maxIterations)
  const loopMode: PipelineLoopMode = normalizePipelineLoopMode(input.loopMode) ?? 'manual'
  const stopOnNoChange = input.stopOnNoChange !== false
  const title =
    (typeof input.title === 'string' && input.title.trim().slice(0, 80)) ||
    (branch && isPipelineBranch(branch) ? branch : '') ||
    matched.title ||
    target.title ||
    agentId
  const worktreePath =
    worktreeKey !== PIPELINE_UNGROUPED_WORKTREE_KEY
      ? target.project?.path?.trim() || worktreeKey
      : undefined

  const loopRunId = allocateRecordId()
  const nowFn = opts.now ?? (() => Date.now())
  const now = nowFn()

  const templateNodes: PipelineLoopTemplateNode[] = matched.nodes.map((node) =>
    buildTemplateNodeFromSummary(node.item.summary, node.dependsOn),
  )
  const nodeIds = matched.nodes.map((node) => node.id)
  const slotToAgentId: Record<string, string> = {}
  for (const node of matched.nodes) {
    slotToAgentId[node.id] = node.id
  }

  const startGitFingerprint = worktreePath
    ? await (opts.gitFingerprintLoader
        ? opts.gitFingerprintLoader(worktreePath).catch(() => undefined)
        : collectWorktreeGitFingerprint(worktreePath))
    : undefined

  // Attach lightweight trace pointers onto round 1 nodes
  for (const node of matched.nodes) {
    await ctx.sessions.patchConfig(node.id, {
      loopRunId,
      loopIteration: 1,
    })
  }

  const workspaceId = store.resolveWorkspaceId()
  const accountId = currentAccountId().trim() || undefined

  const initialRun: PipelineLoopRun = {
    loopRunId,
    workspaceId,
    worktreeKey,
    ...(worktreePath ? { worktreePath } : {}),
    title,
    status: 'running',
    loopMode,
    maxIterations,
    stopOnNoChange,
    currentIteration: 1,
    seedPrompt,
    templateNodes,
    iterations: [
      {
        iteration: 1,
        status: 'running',
        rootAgentId: matched.rootAgentId,
        nodeIds,
        slotToAgentId,
        startedAt: now,
        ...(startGitFingerprint ? { startGitFingerprint } : {}),
      },
    ],
    ...(accountId ? { accountId } : {}),
    createdAt: now,
    updatedAt: now,
  }

  await store.saveAsync(initialRun, { workspaceId })

  // Immediately evaluate round 1 in case round 1 is already finished/failed when Loop is enabled
  const evaluated = await evaluateIterationCompletion(ctx, store, loopRunId, opts, workspaceId)
  return evaluated ?? initialRun
}

export interface PatchPipelineLoopInput {
  loopMode?: PipelineLoopMode
  maxIterations?: number
  stopOnNoChange?: boolean
  seedPrompt?: string
}

export async function patchPipelineLoop(
  store: PipelineLoopStore,
  loopRunId: string,
  patch: PatchPipelineLoopInput,
  opts: { now?: () => number } = {},
): Promise<PipelineLoopRun> {
  return withLoopLock(loopRunId, async () => {
    const run = await store.getAsync(loopRunId)
    if (!run) {
      throw new PipelineLoopError(404, 'UNKNOWN_PIPELINE_LOOP', `unknown pipeline loop: ${loopRunId}`)
    }
    const next: PipelineLoopRun = { ...run }
    if ('loopMode' in patch && patch.loopMode !== undefined) {
      const mode = normalizePipelineLoopMode(patch.loopMode)
      if (!mode) {
        throw new PipelineLoopError(400, 'INVALID_LOOP_MODE', 'loopMode 必须为 manual 或 auto')
      }
      next.loopMode = mode
    }
    if ('maxIterations' in patch && patch.maxIterations !== undefined) {
      const rawMax = Math.floor(Number(patch.maxIterations))
      if (!Number.isFinite(rawMax) || rawMax < run.currentIteration || rawMax > PIPELINE_LOOP_MAX_ITERATIONS) {
        throw new PipelineLoopError(
          400,
          'INVALID_MAX_ITERATIONS',
          `maxIterations 必须介于 ${run.currentIteration} 与 ${PIPELINE_LOOP_MAX_ITERATIONS} 之间`,
        )
      }
      next.maxIterations = rawMax
    }
    if (typeof patch.stopOnNoChange === 'boolean') {
      next.stopOnNoChange = patch.stopOnNoChange
    }
    if (typeof patch.seedPrompt === 'string') {
      const trimmed = patch.seedPrompt.trim().slice(0, LOOP_SEED_PROMPT_MAX_CHARS)
      if (!trimmed) {
        throw new PipelineLoopError(400, 'SEED_PROMPT_REQUIRED', 'seedPrompt 不能为空')
      }
      next.seedPrompt = trimmed
    }
    next.updatedAt = (opts.now ?? (() => Date.now()))()
    return store.saveAsync(next, { workspaceId: run.workspaceId })
  })
}

export async function continuePipelineLoop(
  ctx: Context,
  store: PipelineLoopStore,
  loopRunId: string,
  input: { seedPrompt?: string } = {},
  opts: PipelineLoopRuntimeOptions = {},
): Promise<PipelineLoopRun> {
  return withLoopLock(loopRunId, async () => {
    const run = await store.getAsync(loopRunId)
    if (!run) {
      throw new PipelineLoopError(404, 'UNKNOWN_PIPELINE_LOOP', `unknown pipeline loop: ${loopRunId}`)
    }
    if (run.status === 'running') {
      throw new PipelineLoopError(409, 'PIPELINE_LOOP_RUNNING', '当前轮次仍在运行中，无法重复启动下一轮')
    }
    if (run.status === 'completed') {
      throw new PipelineLoopError(409, 'PIPELINE_LOOP_COMPLETED', '该 Loop 已结束，无法继续')
    }
    if (run.currentIteration >= run.maxIterations) {
      throw new PipelineLoopError(409, 'PIPELINE_LOOP_MAX_REACHED', '已达到最大轮次上限')
    }
    const nextRun: PipelineLoopRun =
      typeof input.seedPrompt === 'string' && input.seedPrompt.trim()
        ? { ...run, seedPrompt: input.seedPrompt.trim().slice(0, LOOP_SEED_PROMPT_MAX_CHARS) }
        : run
    return cloneAndDispatchNextIterationUnlocked(ctx, store, nextRun, opts)
  })
}

export async function stopPipelineLoop(
  ctx: Context,
  store: PipelineLoopStore,
  loopRunId: string,
  opts: PipelineLoopRuntimeOptions = {},
): Promise<PipelineLoopRun> {
  return withLoopLock(loopRunId, async () => {
    const run = await store.getAsync(loopRunId)
    if (!run) {
      throw new PipelineLoopError(404, 'UNKNOWN_PIPELINE_LOOP', `unknown pipeline loop: ${loopRunId}`)
    }
    if (run.status === 'completed' || (run.status === 'stopped' && run.stopReason === 'user_stopped')) {
      return run
    }
    const now = (opts.now ?? (() => Date.now()))()
    const nextIters = [...run.iterations]
    const iterIdx = nextIters.findIndex((it) => it.iteration === run.currentIteration)
    const curIter = iterIdx >= 0 ? nextIters[iterIdx] : undefined
    if (curIter && curIter.status === 'running') {
      nextIters[iterIdx] = {
        ...curIter,
        status: 'stopped',
        endedAt: now,
        stopReason: 'user_stopped',
      }
    }
    // Persist user_stopped BEFORE cancelling active agents so cancel callbacks cannot overwrite stopReason.
    const stopped: PipelineLoopRun = {
      ...run,
      status: 'stopped',
      stopReason: 'user_stopped',
      iterations: nextIters,
      updatedAt: now,
    }
    const saved = await store.saveAsync(stopped, { workspaceId: run.workspaceId })
    if (curIter) {
      await cancelActiveIterationNodes(ctx, curIter, opts)
    }
    return saved
  })
}

/**
 * Reconciles all persisted `running` loops on Host startup / hydration:
 * - Fail-closed stops any loop whose current iteration has an errored, cancelled, host-restarted, or missing node.
 * - Advances or pauses any loop whose current iteration already completed cleanly before restart.
 */
export async function reconcileRunningLoopsAsync(
  ctx: Context,
  store: PipelineLoopStore,
  opts: PipelineLoopRuntimeOptions = {},
): Promise<PipelineLoopRun[]> {
  const runs = await store.listAsync()
  const running = runs.filter((r) => r.status === 'running')
  const updated: PipelineLoopRun[] = []
  for (const run of running) {
    const res = await evaluateIterationCompletion(ctx, store, run.loopRunId, opts, run.workspaceId)
    if (res) updated.push(res)
  }
  return updated
}

interface TrackedLoopAgentTransition {
  state: HostAgentState
  revision: number
  lastTurnEndReason?: string
}

export function attachPipelineLoopWatcher(
  ctx: Context,
  store: PipelineLoopStore,
  opts: PipelineLoopRuntimeOptions = {},
): { dispose: () => void; whenIdle: () => Promise<void> } {
  const prevByAgent = new Map<string, TrackedLoopAgentTransition>()
  const pendingJobs = new Set<Promise<void>>()
  let disposed = false

  const remember = (agentId: string, next: TrackedLoopAgentTransition) => {
    if (prevByAgent.has(agentId)) {
      prevByAgent.delete(agentId)
    } else if (prevByAgent.size >= MAX_TRACKED_LOOP_AGENTS) {
      const oldest = prevByAgent.keys().next().value
      if (oldest !== undefined) prevByAgent.delete(oldest)
    }
    prevByAgent.set(agentId, next)
  }

  const enqueue = (fn: () => Promise<void>) => {
    const job = fn()
      .catch((error) => {
        console.warn('[pipeline-loop] watcher job failed', error)
      })
      .finally(() => {
        pendingJobs.delete(job)
      })
    pendingJobs.add(job)
  }

  const handleAgentFailureOrCancel = async (agentId: string, isCancelled: boolean) => {
    if (disposed) return
    const summary =
      ctx.sessions.peekSummary?.(agentId) ??
      (await ctx.sessions.listSummaries()).find((s) => s.id === agentId)
    const loopRunId = summary?.config?.loopRunId?.trim()
    const loopIteration = summary?.config?.loopIteration
    if (!loopRunId || !loopIteration) return

    await withLoopLock(loopRunId, async () => {
      if (disposed) return
      const run = await store.getAsync(loopRunId)
      if (!run || run.status !== 'running' || run.currentIteration !== loopIteration) return
      const iterIdx = run.iterations.findIndex((it) => it.iteration === run.currentIteration)
      if (iterIdx < 0) return
      const curIter = run.iterations[iterIdx]!
      if (curIter.status !== 'running') return
      const now = (opts.now ?? (() => Date.now()))()
      const stopReason: PipelineLoopStopReason = isCancelled ? 'node_cancelled' : 'node_error'
      const nextIters = [...run.iterations]
      nextIters[iterIdx] = {
        ...curIter,
        status: isCancelled ? 'cancelled' : 'error',
        endedAt: now,
        stopReason,
      }
      const stopped: PipelineLoopRun = {
        ...run,
        status: 'stopped',
        stopReason,
        iterations: nextIters,
        updatedAt: now,
      }
      const saved = await store.saveAsync(stopped, { workspaceId: run.workspaceId })
      await cancelActiveIterationNodes(ctx, curIter, opts, agentId)
      await dispatchLoopNotice(ctx, saved, opts)
    })
  }

  const handleAgentCompleted = async (agentId: string) => {
    if (disposed) return
    const summary =
      ctx.sessions.peekSummary?.(agentId) ??
      (await ctx.sessions.listSummaries()).find((s) => s.id === agentId)
    const loopRunId = summary?.config?.loopRunId?.trim()
    const loopIteration = summary?.config?.loopIteration
    if (!loopRunId || !loopIteration) return

    const run = await store.getAsync(loopRunId)
    if (!run || run.status !== 'running' || run.currentIteration !== loopIteration) return

    await evaluateIterationCompletion(ctx, store, loopRunId, opts, run.workspaceId)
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
    if (!prev) {
      remember(agentId, { state, revision, lastTurnEndReason: snap.lastTurnEndReason })
      return
    }
    if (revision <= prev.revision) return
    const prevState = prev.state
    remember(agentId, { state, revision, lastTurnEndReason: snap.lastTurnEndReason })

    // Fault / cancel circuit-breaker branch
    if (state === 'error') {
      enqueue(() => handleAgentFailureOrCancel(agentId, false))
      return
    }
    if ((prevState === 'working' || prevState === 'waiting') && state === 'idle') {
      if (isCancelledTurnEndReason(snap.lastTurnEndReason)) {
        enqueue(() => handleAgentFailureOrCancel(agentId, true))
        return
      }
      if (isErrorTurnEndReason(snap.lastTurnEndReason)) {
        enqueue(() => handleAgentFailureOrCancel(agentId, false))
        return
      }
    }

    // Completion branch: strictly `working -> idle` with `lastTurnEndReason === "complete"`
    if (prevState === 'working' && state === 'idle' && isPipelineTurnComplete(snap.lastTurnEndReason)) {
      enqueue(() => handleAgentCompleted(agentId))
    }
  }

  const onSessionDeleted = (raw: unknown) => {
    const aid =
      raw && typeof raw === 'object' && typeof (raw as { agentId?: unknown }).agentId === 'string'
        ? (raw as { agentId: string }).agentId.trim()
        : ''
    if (!aid) return
    prevByAgent.delete(aid)
    enqueue(async () => {
      if (disposed) return
      const runs = await store.listAsync()
      for (const run of runs) {
        if (run.status !== 'running') continue
        const curIter = run.iterations.find((it) => it.iteration === run.currentIteration)
        if (!curIter || !curIter.nodeIds.includes(aid)) continue
        await stopPipelineLoop(ctx, store, run.loopRunId, opts)
      }
    })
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
    },
    async whenIdle() {
      while (pendingJobs.size > 0) {
        await Promise.all([...pendingJobs])
      }
    },
  }
}
