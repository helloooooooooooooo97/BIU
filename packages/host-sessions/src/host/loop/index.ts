import { getSessionsEnvConfig } from '@biu/host-runtime'
import { bindObservability, getBlobPort, getChatPort, getObservabilityPort } from '@biu/host-runtime/ports'
import { Service, type Context } from 'cordis'
import { hostCtxBudget } from '@biu/host-runtime/env'
import { getRuntimeCapabilities, getRuntimePolicy } from '@biu/host-runtime/runtime'
import { currentAccountId, currentActorContext, dataHome, runWithActorContext } from '@biu/host-runtime/data-paths'
import { dataPath } from '@biu/host-storage/data-dir'
import { formatLiveUiContext, MAX_SESSION_STEPS_CEILING, type SessionEventBody } from '@biu/types/session'
import type { AssistantReply, ChatOptions, LlmClient, LlmConfig, LlmMessage, LlmUsage } from '@biu/host-llm'
import { classifyLlmError, messagesHaveImages, omitImageContent, omitRejectedImages } from '@biu/host-llm'
import { runWithAgent } from '../session-scope.ts'
import { applyContextBudget } from '../index.ts'
import { liftToolImages } from '../tool-images.ts'
import { currentPromptLocale, normalizePromptLocale } from '../agents/system-prompt.ts'
import { contextWindowTokens, mechanicalCompactText, shouldAutoCompact } from './auto-compact.ts'
import { runWithToolPolicy, runWithToolProgress, stringifyBounded, type AgentToolMode } from '@biu/host-tools'
import { AcpAgentRunner, AcpSessionPool, listAcpPresetsWithAvailability } from '../acp/index.ts'

/** 工具结果写入事件日志( tool/result )时统一上限字符数；超长裁剪，避免上下文被单次工具输出撑爆。 */
export const MAX_TOOL_RESULT_CHARS = 16_000
/**
 * 每回合最大 agent 步数默认策略：
 * - 本地桌面模式（desktop）：默认不限制（`Infinity`），支持长任务自主推进；
 * - 云端多租户模式（cloud，`enforceTenantQuotas=true`）：默认保留安全兜底上限（128 步），
 *   防止语义死循环导致 token 失控或长时间占死 worker 槽位；
 * 均可通过 session config `maxSteps`（`/agents` 表）或 `BIU_AGENT_MAX_STEPS` 显式覆盖。
 */
export const DEFAULT_MAX_AGENT_STEPS = Number.POSITIVE_INFINITY
export const DEFAULT_CLOUD_MAX_AGENT_STEPS = 128
// 天花板定义在 @biu/types/session，避免两处常量各写 10_000、值不一致时出现"配置写了不生效"。
export const MAX_AGENT_STEPS_CEILING = MAX_SESSION_STEPS_CEILING
const DEFAULT_TOOL_CONCURRENCY = 4

type ReplyToolCall = AssistantReply['toolCalls'][number]
type ToolOutcome = { name: string; ok: boolean; detail: string; cancelled: boolean }

export interface AgentLoopPluginConfig {
  /** 单步内可并行执行的只读工具上限（默认读 `BIU_TOOL_CONCURRENCY` 或 4，范围 1..32）。 */
  toolConcurrency?: number
  /** 上下文 token/字符裁剪预算（默认读 `BIU_CTX_BUDGET`）。 */
  ctxBudget?: number
  /** 单回合最大工具循环步数上限（默认桌面无限步、云端 128 步，或读 `BIU_AGENT_MAX_STEPS` / 会话 `maxSteps`）。 */
  maxSteps?: number
  /** 连续重复触发相同工具失败的熔断阈值（默认读 `BIU_AGENT_MAX_REPEAT_FAILURES` 或 5，设 0 关闭）。 */
  maxRepeatFailures?: number
}

const DEFAULT_MAX_REPEAT_FAILURES = 5

function resolveMaxRepeatFailures(override?: number): number {
  if (override !== undefined) {
    return Number.isInteger(override) && override >= 0 ? override : DEFAULT_MAX_REPEAT_FAILURES
  }
  return getSessionsEnvConfig().agentMaxRepeatFailures
}

function failureBatchSignature(
  calls: readonly ReplyToolCall[],
  outcomes: readonly ToolOutcome[],
): string | null {
  if (!outcomes.length || outcomes.some((item) => item.ok)) return null
  return outcomes
    .map((item, idx) => {
      const args = calls[idx]?.arguments ?? ''
      const errHead = item.detail.replace(/\s+/g, ' ').trim().slice(0, 160)
      return `${item.name}|${args.slice(0, 200)}|${errHead}`
    })
    .join('\n')
}

function toolConcurrency(override?: number) {
  if (override === undefined) return getSessionsEnvConfig().toolConcurrency
  const configured = Number(override)
  return Number.isInteger(configured) && configured > 0 ? Math.min(configured, 32) : DEFAULT_TOOL_CONCURRENCY
}

/**
 * 解析每回合最大步数。优先级：
 * 1. `override`（构造 AgentLoop 时显式传入，或来自 session config 的 `maxSteps`）
 * 2. 环境变量 `BIU_AGENT_MAX_STEPS`（运维/CI 兜底；设为 `infinity` / `unlimited` 可显式解除云端默认上限）
 * 3. 兜底默认值：本地桌面 `Infinity`（不限制），云端多租户 `DEFAULT_CLOUD_MAX_AGENT_STEPS`（128）。
 */
export function resolveMaxSteps(override?: number, opts?: { cloudDefault?: boolean }): number {
  const defaultLimit =
    (opts?.cloudDefault ?? getRuntimePolicy().enforceTenantQuotas)
      ? DEFAULT_CLOUD_MAX_AGENT_STEPS
      : DEFAULT_MAX_AGENT_STEPS
  const fromOverride = override === undefined ? NaN : Number(override)
  if (Number.isFinite(fromOverride) && fromOverride > 0) {
    return Math.min(Math.floor(fromOverride), MAX_AGENT_STEPS_CEILING)
  }
  const fromEnv = getSessionsEnvConfig().agentMaxSteps
  if (fromEnv !== null) {
    return Number.isFinite(fromEnv) ? Math.min(fromEnv, MAX_AGENT_STEPS_CEILING) : Number.POSITIVE_INFINITY
  }
  return defaultLimit
}

async function mapConcurrent<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  if (!items.length) return []
  const results = new Array<R>(items.length)
  let cursor = 0
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await run(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()))
  return results
}

export type { AgentTurn, ClaimedInput, PreStepReq, PostStepReq, AgentRunner } from '@biu/types/agent-loop'
import type { AgentTurn, ClaimedInput, AgentRunner, PreStepReq, PostStepReq } from '@biu/types/agent-loop'

export type AgentLoopFactory = (config: LlmConfig, agentId: string, signal: AbortSignal) => AgentRunner

export class AgentLoop implements AgentRunner {
  constructor(
    private ctx: Context,
    private llm: LlmClient,
    private agentId: string,
    private signal: AbortSignal,
    private readonly options: AgentLoopPluginConfig = {},
  ) {}

  private resolveCtxBudget() {
    if (typeof this.options.ctxBudget === 'number' && Number.isFinite(this.options.ctxBudget)) {
      return this.options.ctxBudget
    }
    return hostCtxBudget()
  }

  async run(claimed: ClaimedInput[]): Promise<AgentTurn> {
    let extras = [
      ...new Set(claimed.flatMap((item) => item.extraTools ?? []).map((name) => name.trim()).filter(Boolean)),
    ]
    const effective = getChatPort(this.ctx)?.resolveEffective?.(this.agentId)?.effective
    const mode: AgentToolMode = (effective?.agentMode as AgentToolMode | undefined) ?? 'standard'
    if (mode === 'minimal' && effective?.extraTools?.length) {
      for (const name of effective.extraTools) {
        if (!extras.includes(name)) extras.push(name)
      }
    }
    // 极简是底座；Slash 增量放开。文件模式只开放 db_*。商店插件跟标准模式一起可见。
    if (mode === 'minimal') {
      extras = extras.filter((name) => this.ctx.tools.originOf(name) !== 'store')
    }
    if (mode === 'file') extras = []
    return runWithAgent(this.agentId, () =>
      runWithToolPolicy({ mode, extras }, () => this.runInSession(claimed)),
    )
  }

  private throwIfAborted() {
    if (this.signal.aborted) throw new Error('cancelled')
  }

  private async recoverLlmChat(
    session: AgentLoop['ctx']['sessions'],
    messages: LlmMessage[],
    error: unknown,
    chatOptions: ChatOptions,
  ): Promise<{ kind: 'cancel' } | { kind: 'fail'; detail: string } | { kind: 'ok'; reply: AssistantReply }> {
    const kind = classifyLlmError(error)
    if (this.signal.aborted || kind === 'cancel') return { kind: 'cancel' }
    let next = messages
    if (kind === 'images') {
      const omitted = omitRejectedImages(messages, error)
      await session.quarantineLlmImages(this.agentId, omitted.seqs)
      if (!messagesHaveImages(messages)) return { kind: 'fail', detail: String(error) }
      next = omitted.next
    } else if (kind === 'orphan-tools') {
      // Mid-turn recovery: repair orphan tool calls without synthetically closing the currently open turn/step.
      const healed = await session.healOpenLog(this.agentId, { closeOpenTurn: false })
      if (!healed) return { kind: 'fail', detail: String(error) }
      const lifted = await liftToolImages(session.deriveMessages(this.agentId), this.agentId, {
        blob: getBlobPort(this.ctx),
      })
      const budget = this.resolveCtxBudget()
      next = budget > 0 ? applyContextBudget(lifted, budget) : lifted
    } else {
      return { kind: 'fail', detail: String(error) }
    }
    try {
      const reply = await this.llm.chat(next, this.ctx.tools.schemas(), this.signal, chatOptions)
      return { kind: 'ok', reply }
    } catch (retry) {
      if (this.signal.aborted || classifyLlmError(retry) === 'cancel') return { kind: 'cancel' }
      return { kind: 'fail', detail: String(retry) }
    }
  }

  /** 落 assistant/message 前走 agent/post-step。钩子只能往 text 上追加。 */
  private async applyPostStep(
    turn: number,
    step: number,
    text: string,
    inputTokens: number | undefined,
    toolCalls: PostStepReq['toolCalls'],
  ): Promise<string> {
    const config = (await this.ctx.sessions.get(this.agentId))?.config
    const chat = getChatPort(this.ctx)
    const req: PostStepReq = {
      agentId: this.agentId,
      turn,
      step,
      text,
      toolCalls,
      contextWindowTokens: contextWindowTokens(chat?.contextWindowFor?.(this.agentId)),
      ...(inputTokens != null ? { inputTokens } : {}),
      ...(config ? { config } : {}),
    }
    return this.ctx.waterfall('agent/post-step', req, () => req).text
  }

  private async appendMany(
    session: AgentLoop['ctx']['sessions'],
    bodies: Parameters<AgentLoop['ctx']['sessions']['append']>[1][],
  ) {
    if (bodies.length === 0) return
    if (bodies.length > 1 && typeof session.appendBatch === 'function') {
      await session.appendBatch(this.agentId, bodies)
      return
    }
    for (const body of bodies) {
      await session.append(this.agentId, body)
    }
  }

  /** 超过上限时构造本步工具结果/终态回复之后的自动压缩点事件，不插进 tool/call 和 tool/result 中间。 */
  private async buildAutoCompactBodies(
    inputTokens: number | undefined,
    toolCalls: PostStepReq['toolCalls'],
    pendingEvents: readonly SessionEventBody[] = [],
  ): Promise<SessionEventBody[]> {
    const session = this.ctx.sessions
    const record = await session.get(this.agentId)
    const config = record?.config
    const chat = getChatPort(this.ctx)
    if (!shouldAutoCompact({
      inputTokens,
      toolCalls,
      contextWindowTokens: contextWindowTokens(chat?.contextWindowFor?.(this.agentId)),
      ...(config ? { config } : {}),
    })) return []
    const events = pendingEvents.length ? [...(record?.events ?? []), ...pendingEvents] : (record?.events ?? [])
    const text = mechanicalCompactText(events)
    const id = `auto-compact-${Date.now().toString(36)}`
    return [
      {
        type: 'tool/call',
        id,
        name: 'context_compact_submit',
        arguments: JSON.stringify({ text }),
      },
      {
        type: 'tool/result',
        id,
        name: 'context_compact_submit',
        ok: true,
        detail: '已自动压缩。旧内容可用检索找回。',
      },
    ]
  }

  private async runInSession(claimed: ClaimedInput[]): Promise<AgentTurn> {
    const session = this.ctx.sessions
    this.throwIfAborted()
    // turn = 已有 turn/start 数 + 1，即「回合」序号（每次用户输入=一个回合）。
    // 不用 deriveMessages 的 user 数：会受上下文压缩影响而回跳；也不用 user/message 数：
    // 一个回合可能 append 多条 user/message（多段输入/派工），不等价于回合数。
    // turn/start 是唯一可靠的回合边界。
    const record = await session.get(this.agentId)
    const turn = record ? record.events.filter((event) => event.type === 'turn/start').length + 1 : 1
    await session.append(this.agentId, { type: 'turn/start', turn })

    let req: PreStepReq = { agentId: this.agentId, messages: claimed }
    req = this.ctx.waterfall('agent/pre-step', req, () => req)
    if (req.reject) {
      await session.append(this.agentId, { type: 'turn/end', turn, reason: req.reject })
      this.ctx.emit('agent/status', { agentId: this.agentId, status: 'idle' })
      return { text: req.reject, steps: [] }
    }
    if (!req.messages.length) {
      await session.append(this.agentId, { type: 'turn/end', turn, reason: 'empty' })
      this.ctx.emit('agent/status', { agentId: this.agentId, status: 'idle' })
      return { text: '（空回合）', steps: [] }
    }

    const hasNewImages = req.messages.some((item) => Boolean(item.images?.length))
    if (hasNewImages) await session.allowLlmImages(this.agentId)

    if (this.signal.aborted) {
      await session.append(this.agentId, { type: 'turn/end', turn, reason: 'cancelled' })
      throw new Error('cancelled')
    }
    // 静态 system/prompt 剥离易变的 live UI 上下文，避免每轮切换路由/光标破坏前缀 KV 缓存；
    // liveContext 单独挂到本回合最后一条 user/message 上，由 deriveMessages 投影到尾部用户消息。
    const live =
      [...req.messages].reverse().find((item) => item.liveContext)?.liveContext ??
      [...claimed].reverse().find((item) => item.liveContext)?.liveContext
    const claimedLocale = [...claimed]
      .reverse()
      .map((item) => normalizePromptLocale(item.locale))
      .find((item): item is NonNullable<typeof item> => item !== null)
    const promptLocale =
      claimedLocale ??
      normalizePromptLocale((live as ({ locale?: string | null } | undefined))?.locale) ??
      currentPromptLocale() ??
      normalizePromptLocale(record?.config?.locale)
    const systemPromptOptions = promptLocale ? { locale: promptLocale } : undefined
    const systemPromptText =
      typeof this.ctx.systemPrompt.assembleAsync === 'function'
        ? await this.ctx.systemPrompt.assembleAsync(undefined, systemPromptOptions)
        : this.ctx.systemPrompt.assemble(undefined, systemPromptOptions)
    const resolvedLiveLocale =
      promptLocale ??
      (typeof this.ctx.systemPrompt.getDefaultLocale === 'function'
        ? this.ctx.systemPrompt.getDefaultLocale()
        : null)
    const liveContextText = live ? formatLiveUiContext(live, resolvedLiveLocale) : ''
    const lastUserIndex = req.messages.length - 1

    // 会话级配置（/agents 表 maxSteps 列）优先；未设则回落到 options/env，再没有即无限步。
    const sessionMaxSteps = record?.config?.maxSteps
    const maxSteps = resolveMaxSteps(sessionMaxSteps ?? this.options.maxSteps)
    const maxRepeatFailures = resolveMaxRepeatFailures(this.options.maxRepeatFailures)
    const initialStepStarted = !this.signal.aborted && (!Number.isFinite(maxSteps) || maxSteps > 0)
    if (initialStepStarted) {
      this.ctx.emit('agent/status', { agentId: this.agentId, status: 'running', step: 0 })
    }
    await this.appendMany(session, [
      ...req.messages.map((item, idx) => ({
        type: 'user/message' as const,
        text: item.text,
        kind: item.kind,
        ...(item.sender ? { sender: item.sender } : {}),
        ...(item.images?.length ? { images: item.images } : {}),
        ...(idx === lastUserIndex && liveContextText ? { liveContext: liveContextText } : {}),
      })),
      {
        type: 'system/prompt' as const,
        text: systemPromptText,
      },
      ...(initialStepStarted ? [{ type: 'step/start' as const, turn, step: 0 }] : []),
    ])

    const steps: AgentTurn['steps'] = []
    let final = '（空回复）'
    let chunkBuf = ''
    let chunkChannel: 'text' | 'reasoning' = 'text'
    let chunkFlush: Promise<void> = Promise.resolve()
    let chunkTimer: ReturnType<typeof setTimeout> | null = null
    let toolPreviewSeq = 0
    const toolPreviewSeqById = new Map<string, number>()
    const toolPreviewSent = new Set<string>()
    const toolPreviewLastArgs = new Map<string, string>()
    const toolPreviewLastName = new Map<string, string>()
    let toolPreviewBuf = new Map<string, { id: string; name: string; arguments: string }>()
    let toolPreviewTimer: ReturnType<typeof setTimeout> | null = null

    const emitToolPreview = (call: { id: string; name: string; arguments: string }) => {
      if (this.signal.aborted) return
      let seq = toolPreviewSeqById.get(call.id)
      if (seq == null) {
        toolPreviewSeq -= 1
        seq = toolPreviewSeq
        toolPreviewSeqById.set(call.id, seq)
      }
      const prevArgs = toolPreviewLastArgs.get(call.id)
      const prevName = toolPreviewLastName.get(call.id)
      if (prevArgs !== undefined && prevArgs === call.arguments && prevName === call.name) {
        return
      }
      toolPreviewLastArgs.set(call.id, call.arguments)
      toolPreviewLastName.set(call.id, call.name)
      const isDelta =
        prevArgs !== undefined &&
        prevArgs.length > 0 &&
        call.arguments.length >= prevArgs.length &&
        call.arguments.startsWith(prevArgs)
      this.ctx.emit('agent/event', {
        agentId: this.agentId,
        event: isDelta
          ? {
              type: 'tool/call',
              id: call.id,
              name: call.name,
              arguments: '',
              argumentsDelta: call.arguments.slice(prevArgs.length),
              partial: true,
              seq,
              ts: Date.now(),
            }
          : {
              type: 'tool/call',
              id: call.id,
              name: call.name,
              arguments: call.arguments,
              partial: true,
              seq,
              ts: Date.now(),
            },
      })
    }

    let toolPreviewEpoch = 0
    let pendingChunkFlushes = 0

    const emitToolPreviewOrdered = (calls: Array<{ id: string; name: string; arguments: string }>) => {
      if (!calls.length || this.signal.aborted) return
      if (chunkBuf) void flushChunks().catch(() => undefined)
      if (pendingChunkFlushes === 0) {
        for (const call of calls) emitToolPreview(call)
        return
      }
      const epoch = toolPreviewEpoch
      void chunkFlush.then(() => {
        if (this.signal.aborted || toolPreviewEpoch !== epoch) return
        for (const call of calls) emitToolPreview(call)
      })
    }

    const flushToolPreviews = () => {
      if (toolPreviewTimer != null) {
        clearTimeout(toolPreviewTimer)
        toolPreviewTimer = null
      }
      if (!toolPreviewBuf.size) return
      const pending = [...toolPreviewBuf.values()]
      toolPreviewBuf = new Map()
      emitToolPreviewOrdered(pending)
    }

    const clearToolPreviews = () => {
      toolPreviewEpoch += 1
      if (toolPreviewTimer != null) {
        clearTimeout(toolPreviewTimer)
        toolPreviewTimer = null
      }
      toolPreviewBuf.clear()
      toolPreviewSent.clear()
      toolPreviewSeqById.clear()
      toolPreviewLastArgs.clear()
      toolPreviewLastName.clear()
    }

    const queueToolPreview = (call: { id: string; name: string; arguments: string }) => {
      if (this.signal.aborted || !call.id || !call.name) return
      if (!toolPreviewSent.has(call.id)) {
        toolPreviewSent.add(call.id)
        emitToolPreviewOrdered([call])
        return
      }
      if (chunkBuf) void flushChunks().catch(() => undefined)
      toolPreviewBuf.set(call.id, call)
      if (toolPreviewTimer != null) return
      toolPreviewTimer = setTimeout(() => {
        toolPreviewTimer = null
        flushToolPreviews()
      }, 64)
      toolPreviewTimer.unref?.()
    }

    const flushChunks = () => {
      if (chunkTimer != null) {
        clearTimeout(chunkTimer)
        chunkTimer = null
      }
      if (!chunkBuf) return chunkFlush
      const text = chunkBuf
      const channel = chunkChannel
      chunkBuf = ''
      pendingChunkFlushes += 1
      chunkFlush = chunkFlush
        .then(async () => {
          if (this.signal.aborted) return
          await session.append(this.agentId, {
            type: 'assistant/chunk',
            text,
            ...(channel === 'reasoning' ? { channel: 'reasoning' as const } : {}),
          })
        })
        .catch(() => {
          // Swallow transient append failures (e.g. session deleted/disposed mid-stream)
          // so background chunk flushes never trigger unhandled rejections or poison chunkFlush.
        })
        .finally(() => {
          pendingChunkFlushes = Math.max(0, pendingChunkFlushes - 1)
        })
      return chunkFlush
    }

    const drainPendingChunks = async () => {
      if (chunkTimer != null) {
        clearTimeout(chunkTimer)
        chunkTimer = null
      }
      if (this.signal.aborted) {
        chunkBuf = ''
        await chunkFlush
        return
      }
      await flushChunks()
    }

    const queueChunk = (text: string, channel: 'text' | 'reasoning' = 'text') => {
      if (!text || this.signal.aborted) return
      if (chunkBuf && chunkChannel !== channel) void flushChunks().catch(() => undefined)
      chunkChannel = channel
      chunkBuf += text
      if (chunkTimer != null) return
      chunkTimer = setTimeout(() => {
        chunkTimer = null
        void flushChunks().catch(() => undefined)
      }, 16)
      chunkTimer.unref?.()
    }

    let lastFailureSig = ''
    let repeatFailureStreak = 0
    try {
      for (let step = 0; ; step++) {
        if (step === 0 && initialStepStarted) {
          if (this.signal.aborted) {
            await session.append(this.agentId, { type: 'turn/end', turn, reason: 'cancelled' })
            throw new Error('cancelled')
          }
        } else {
          if (this.signal.aborted) {
            await drainPendingChunks()
            await session.append(this.agentId, { type: 'turn/end', turn, reason: 'cancelled' })
            throw new Error('cancelled')
          }
          if (Number.isFinite(maxSteps) && step >= maxSteps) {
            const text = `已达到单回合最大步数上限（${maxSteps} 步），已自动停止。`
            await this.appendMany(session, [
              { type: 'assistant/message', text },
              { type: 'turn/end', turn, reason: 'max-steps' },
            ])
            this.ctx.emit('agent/status', { agentId: this.agentId, status: 'idle', step })
            return { text, steps, halt: true }
          }
          this.ctx.emit('agent/status', { agentId: this.agentId, status: 'running', step })
          await session.append(this.agentId, { type: 'step/start', turn, step })
          if (this.signal.aborted) {
            await session.append(this.agentId, { type: 'turn/end', turn, reason: 'cancelled' })
            throw new Error('cancelled')
          }
        }
        // 让 step/start 先从 WS 出去，再去做可能很重的 derive / 等首 token
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (this.signal.aborted) {
          await session.append(this.agentId, { type: 'turn/end', turn, reason: 'cancelled' })
          throw new Error('cancelled')
        }

        const skipImages = session.llmImagesBlocked(this.agentId)
        const derived = session.deriveMessages(this.agentId)
        const omitSeqs = (await session.get(this.agentId))?.config?.omitImageSeqs
        const rawMessages = skipImages && !omitSeqs?.length
          ? omitImageContent(derived)
          : await liftToolImages(derived, this.agentId, { skipSeqs: omitSeqs, blob: getBlobPort(this.ctx) })
        if (this.signal.aborted) {
          await session.append(this.agentId, { type: 'turn/end', turn, reason: 'cancelled' })
          throw new Error('cancelled')
        }
        const inputComp = session.statInputComposition(this.agentId)
        const attachUsage = (usage?: LlmUsage) =>
          usage !== undefined
            ? { ...usage, histPct: inputComp.histPct }
            : undefined
        // 预算默认 100 万 token（约 1M），仅在显式超界时才考虑截断；不主动压缩/不偷跑窗口丢弃。
        // 压缩只应发生：你显式调用 compact_submit 写入压缩点。设 CTX_BUDGET=0 可完全禁用预算保护（原样发送）。
        const budget = this.resolveCtxBudget()
        const messages = budget > 0 ? applyContextBudget(rawMessages, budget) : rawMessages
        let reply: AssistantReply
        const chatOptions: ChatOptions = {
          onDelta: async (text) => {
            queueChunk(text)
          },
          onReasoningDelta: (text) => {
            queueChunk(text, 'reasoning')
          },
          onToolDelta: (call) => {
            queueToolPreview(call)
          },
        }
        try {
          reply = await this.llm.chat(messages, this.ctx.tools.schemas(), this.signal, chatOptions)
          clearToolPreviews()
          await flushChunks()
        } catch (error) {
          clearToolPreviews()
          await drainPendingChunks()
          const recovered = await this.recoverLlmChat(session, messages, error, chatOptions)
          clearToolPreviews()
          if (recovered.kind === 'cancel') {
            await drainPendingChunks()
            await session.append(this.agentId, { type: 'turn/end', turn, reason: 'cancelled' })
            this.ctx.emit('agent/status', { agentId: this.agentId, status: 'idle' })
            throw new Error('cancelled')
          }
          if (recovered.kind === 'fail') {
            await drainPendingChunks()
            const text = `模型调用失败：${recovered.detail}`
            await this.appendMany(session, [
              { type: 'assistant/message', text },
              { type: 'step/end', turn, step },
              { type: 'turn/end', turn, reason: 'llm-error' },
            ])
            this.ctx.emit('agent/status', { agentId: this.agentId, status: 'idle' })
            return { text, steps, halt: true }
          }
          reply = recovered.reply
          await flushChunks()
        }

        if (!reply.toolCalls.length) {
          const usage = attachUsage(reply.usage)
          final = await this.applyPostStep(turn, step, reply.content?.trim() || '（空回复）', usage?.inputTokens, [])
          const assistantMsg: SessionEventBody = {
            type: 'assistant/message',
            text: final,
            ...(usage ? { usage } : {}),
          }
          const autoCompactBodies = await this.buildAutoCompactBodies(usage?.inputTokens, [], [assistantMsg])
          await this.appendMany(session, [
            assistantMsg,
            ...autoCompactBodies,
            { type: 'step/end', turn, step },
            { type: 'turn/end', turn, reason: 'complete' },
          ])
          this.ctx.emit('agent/finished', { agentId: this.agentId, text: final })
          this.ctx.emit('agent/status', { agentId: this.agentId, status: 'idle', step })
          void Promise.resolve(session.autoRenameOnFirstReply?.(this.agentId, promptLocale)).catch(() => undefined)
          return { text: final, steps }
        }

        const usage = attachUsage(reply.usage)
        const text = await this.applyPostStep(turn, step, reply.content ?? '', usage?.inputTokens, reply.toolCalls)

        const prepared = reply.toolCalls.map((call) => {
          let args: Record<string, unknown> = {}
          try {
            const parsed = JSON.parse(call.arguments || '{}') as unknown
            args = parsed as Record<string, unknown>
          } catch {
            args = {}
          }
          const modeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
          return { call, args, mode: this.ctx.tools.executionMode(call.name, modeArgs) }
        })

        // 把 assistant/message 与整批 tool/call 合并进单次批写落盘并推给前端，减少串行写库且让并行工具同时显示为“运行中”。
        await this.appendMany(session, [
          {
            type: 'assistant/message' as const,
            text,
            tool_calls: reply.toolCalls,
            ...(usage ? { usage } : {}),
          },
          ...prepared.map(({ call }) => ({
            type: 'tool/call' as const,
            id: call.id,
            name: call.name,
            arguments: call.arguments,
          })),
        ])

        let appendQueue = Promise.resolve()
        const enqueueAppend = (body: Parameters<typeof session.append>[1]) => {
          const next = appendQueue.then(() => session.append(this.agentId, body))
          appendQueue = next.then(
            () => undefined,
            () => undefined,
          )
          return next
        }
        const enqueueBatch = (bodies: Parameters<typeof session.append>[1][]) => {
          const next = appendQueue.then(() => this.appendMany(session, bodies))
          appendQueue = next.then(
            () => undefined,
            () => undefined,
          )
          return next
        }

        const executeCall = async (
          call: ReplyToolCall,
          args: Record<string, unknown>,
          deferPersist = false,
        ): Promise<ToolOutcome & { callId: string }> => {
          let detail = ''
          let ok = true
          try {
            if (this.signal.aborted) throw new Error('cancelled')
            let lastPartialAt = 0
            detail = truncateToolResult(
              stringify(
                await runWithToolProgress((partial) => {
                  const now = Date.now()
                  if (now - lastPartialAt < 40) return
                  lastPartialAt = now
                  void enqueueAppend({
                    type: 'tool/result',
                    id: call.id,
                    name: call.name,
                    ok: true,
                    detail: truncateToolResult(partial),
                    partial: true,
                  }).catch(() => undefined)
                }, () => {
                  const accountId = currentAccountId()
                  const outerActor = currentActorContext()
                  const agentActor =
                    outerActor?.type === 'agent'
                      ? { ...outerActor, actorId: this.agentId }
                      : accountId
                        ? {
                            type: 'agent' as const,
                            actorId: this.agentId,
                            delegatedBy: accountId,
                            invokerId: accountId,
                          }
                        : null
                  return runWithActorContext(agentActor, () => this.ctx.tools.invoke(call.name, args, this.signal))
                }),
              ),
            )
          } catch (error) {
            ok = false
            detail = String(error)
            if (!deferPersist) {
              await enqueueAppend({ type: 'tool/result', id: call.id, name: call.name, ok, detail })
            }
            return { callId: call.id, name: call.name, ok, detail, cancelled: this.signal.aborted || isCancelError(error) }
          }
          if (!deferPersist) {
            await enqueueAppend({ type: 'tool/result', id: call.id, name: call.name, ok, detail })
          }
          return { callId: call.id, name: call.name, ok, detail, cancelled: this.signal.aborted }
        }

        const stepOutcomes: ToolOutcome[] = []
        const recordOutcomes = async (outcomes: ToolOutcome[]) => {
          stepOutcomes.push(...outcomes)
          steps.push(...outcomes.map(({ name, ok, detail }) => ({ name, ok, detail })))
          if (outcomes.some((item) => item.cancelled) || this.signal.aborted) {
            await enqueueAppend({ type: 'turn/end', turn, reason: 'cancelled' })
            this.ctx.emit('agent/status', { agentId: this.agentId, status: 'idle' })
            throw new Error('cancelled')
          }
        }

        let parallel: typeof prepared = []
        const flushParallel = async () => {
          if (!parallel.length) return
          const batch = parallel
          parallel = []
          const deferBatch = batch.length > 1
          const outcomes = await mapConcurrent(
            batch,
            toolConcurrency(this.options.toolConcurrency),
            ({ call, args }) => executeCall(call, args, deferBatch),
          )
          if (deferBatch) {
            await enqueueBatch(
              outcomes.map((item) => ({
                type: 'tool/result' as const,
                id: item.callId,
                name: item.name,
                ok: item.ok,
                detail: item.detail,
              })),
            )
          }
          await recordOutcomes(outcomes)
        }

        for (const item of prepared) {
          if (item.mode === 'parallel') {
            parallel.push(item)
            continue
          }
          await flushParallel()
          await recordOutcomes([await executeCall(item.call, item.args)])
        }
        await flushParallel()
        const autoCompactBodies = await this.buildAutoCompactBodies(usage?.inputTokens, reply.toolCalls)
        await enqueueBatch([
          ...autoCompactBodies,
          { type: 'step/end', turn, step },
        ])
        final = steps.at(-1)?.detail ?? final

        // 连续重复失败熔断：同一批工具调用与报错连续出现 N 次，自动中止回合防止原地死循环空转。
        const failSig = failureBatchSignature(reply.toolCalls, stepOutcomes)
        if (failSig) {
          if (failSig === lastFailureSig) repeatFailureStreak += 1
          else {
            lastFailureSig = failSig
            repeatFailureStreak = 1
          }
          if (maxRepeatFailures > 0 && repeatFailureStreak >= maxRepeatFailures) {
            const toolNames = [...new Set(stepOutcomes.map((o) => o.name))].join(', ')
            const notice = `检测到连续 ${repeatFailureStreak} 步重复触发相同的工具失败（${toolNames}），为避免原地打转已自动熔断。`
            await enqueueBatch([
              { type: 'assistant/message', text: notice },
              { type: 'turn/end', turn, reason: 'tool-loop-detected' },
            ])
            this.ctx.emit('agent/finished', { agentId: this.agentId, text: notice })
            this.ctx.emit('agent/status', { agentId: this.agentId, status: 'idle', step })
            return { text: notice, steps, halt: true }
          }
        } else {
          lastFailureSig = ''
          repeatFailureStreak = 0
        }
      }
    } finally {
      clearToolPreviews()
      if (chunkTimer != null) {
        clearTimeout(chunkTimer)
        chunkTimer = null
      }
    }
  }
}

export class AgentLoopService extends Service {
  private factory: AgentLoopFactory
  private activeLoops = 0
  private readonly acpPool: AcpSessionPool
  readonly config: AgentLoopPluginConfig

  constructor(ctx: Context, config: AgentLoopPluginConfig = {}) {
    super(ctx, 'agentLoop')
    this.config = config
    const cacheFilePath = getRuntimeCapabilities().allowLocalDiskState
      ? dataPath(dataHome(), 'acp-model-catalogs.json')
      : undefined
    this.acpPool = new AcpSessionPool({ cacheFilePath })
    this.factory = (llmConfig, agentId, signal) => this.defaultCreate(llmConfig, agentId, signal)

    ctx.effect(() => {
      let warmupTimer: ReturnType<typeof setTimeout> | null = null
      let disposed = false
      // 桌面端启动后静默预热已安装的原生 ACP CLI（不拉起 npx），提前落盘模型目录缓存
      if (cacheFilePath && !process.env.VITEST) {
        warmupTimer = setTimeout(() => {
          void (async () => {
            try {
              const presets = await listAcpPresetsWithAvailability()
              for (const preset of presets) {
                if (disposed) return
                if (!preset.installedNative || preset.viaNpx) continue
                const cfg = { preset: preset.id, command: preset.command, args: preset.args }
                if (this.acpPool.getModels('__acp_warmup__', cfg)) continue
                await this.acpPool.probeModels(cfg).catch(() => null)
              }
            } catch {
              /* 预热失败静默忽略，按需探测仍可正常工作 */
            }
          })()
        }, 1_500)
        warmupTimer.unref?.()
      }
      return () => {
        disposed = true
        if (warmupTimer) clearTimeout(warmupTimer)
        this.acpPool.disposeAll()
      }
    }, 'agentLoop.acp-pool')

    bindObservability(ctx, 'agentLoop.observability', (obs) =>
      obs.registerGauge('agentLoop', () => ({ activeLoops: this.activeLoops, acpProcesses: this.acpPool.size() })),
    )
  }

  /** 关闭某条代理复用的常驻 ACP CLI 进程（改配置 / 释放代理 / 删代理时调用）。 */
  disposeAcpSession(agentId: string): boolean {
    return this.acpPool.dispose(agentId)
  }

  /** 读取当前活跃 ACP 会话（或同 CLI 共享缓存）上报的子模型列表（用于输入框快捷切换）。 */
  getAcpModels(agentId: string, fallbackAcp?: import('@biu/types/session').SessionAcpConfig) {
    return this.acpPool.getModels(agentId, fallbackAcp)
  }

  /** 探测并缓存指定 ACP CLI 的子模型列表。 */
  probeAcpModels(acp: import('@biu/types/session').SessionAcpConfig, cwd?: string) {
    return this.acpPool.probeModels(acp, cwd)
  }

  /** 尝试在活跃 ACP 进程上原地切换子模型（不重启 CLI）。 */
  setAcpModel(agentId: string, modelId: string): Promise<boolean> {
    return this.acpPool.setModel(agentId, modelId)
  }

  /** 尝试在活跃 ACP 进程上原地更新动态配置项（如 model / thought_level / mode）。 */
  setAcpConfigOption(agentId: string, configId: string, value: string): Promise<boolean> {
    return this.acpPool.setConfigOption(agentId, configId, value)
  }

  /** 换策略（回声 / 真模型 / 评测）而不改 agents 句柄与 inbox。 */
  setFactory(factory: AgentLoopFactory) {
    this.factory = factory
  }

  create(config: LlmConfig, agentId: string, signal: AbortSignal): AgentRunner {
    const runner = this.factory(config, agentId, signal)
    return {
      run: async (claimed) => {
        this.activeLoops += 1
        try {
          return await runner.run(claimed)
        } finally {
          this.activeLoops = Math.max(0, this.activeLoops - 1)
        }
      },
    }
  }

  private defaultCreate(config: LlmConfig, agentId: string, signal: AbortSignal): AgentRunner {
    return {
      run: async (claimed) => {
        const sessionConfig =
          this.ctx.sessions.peek(agentId)?.config ?? (await this.ctx.sessions.get(agentId))?.config
        if (sessionConfig?.runtime === 'acp' && sessionConfig.acp?.command?.trim()) {
          return new AcpAgentRunner(this.ctx, this.acpPool, agentId, signal).run(claimed)
        }
        const llm = config.apiKey
          ? this.ctx.llm.forConfig(config)
          : {
              chat: async (messages: LlmMessage[], _tools?: unknown[], _signal?: AbortSignal, options?: ChatOptions) => {
                const last = [...messages].reverse().find((item) => item.role === 'user')?.content
                const preview = typeof last === 'string' ? last : Array.isArray(last) ? '（含图片）' : ''
                const text = `未配置 API Key，本地回声：${preview}`
                await options?.onDelta?.(text)
                return { content: text, toolCalls: [] }
              },
            }
        return new AgentLoop(this.ctx, llm, agentId, signal, this.config).run(claimed)
      },
    }
  }
}

function isCancelError(error: unknown) {
  return /cancelled|AbortError|aborted/i.test(String(error))
}

function stringify(value: unknown) {
  if (typeof value === 'string') return value
  return stringifyBounded(value, MAX_TOOL_RESULT_CHARS)
}

/**
 * 工具结果落库(tool/result)前统一裁剪上限，防单次工具输出（大文件/目录/big JSON）撑爆事件日志与 LLM 上下文。
 * 超长时保留「头半段 + 尾半段」各 N 字符，中间用省略号拼接，兼顾开头（文件头/报错上下文）与结尾（命令输出尾部）。
 */
export function truncateToolResult(detail: string): string {
  if (detail.length <= MAX_TOOL_RESULT_CHARS) return detail
  const half = MAX_TOOL_RESULT_CHARS >> 1 // 前后各保留一半（≈8k）
  return `${detail.slice(0, half)}…[${detail.length - MAX_TOOL_RESULT_CHARS} chars clipped]…${detail.slice(-half)}`
}

export const name = 'agent-loop'
export const inject = ['llm', 'tools', 'sessions', 'systemPrompt']

export function apply(ctx: Context, config: AgentLoopPluginConfig = {}) {
  new AgentLoopService(ctx, config)
}

declare module 'cordis' {
  interface Events {
    'agent/finished'(payload: { agentId: string; text: string }): void
  }
}
