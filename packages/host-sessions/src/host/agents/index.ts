import { Service, type Context } from 'cordis'
import type { LlmConfig } from '@biu/host-llm'
import type { AgentHandle, AgentSendOptions, AgentTurn, ClaimedInput } from '@biu/types/agent-loop'
import type { SessionGoal } from '@biu/types/session'
import { currentSessionId } from '../session-scope.ts'
import {
  currentAccountId,
  currentAgentCallChain,
  currentRequestWorkspaceId,
  runWithAccount,
  runWithAgentCallChain,
  runWithRequestWorkspace,
  type AgentCallChain,
} from '@biu/host-runtime/data-paths'
import { getAccountPort, getChatPort, getObservabilityPort, type ObservabilityPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import {
  continuationPrompt,
  decideGoalContinuation,
  goalFromConfig,
  newGoalId,
  parseGoalSlash,
  type GoalSlash,
} from './goal.ts'
import { currentPromptLocale, normalizePromptLocale, runWithPromptLocale, type PromptLocale } from './system-prompt.ts'

export type { AgentTurn, AgentSendOptions, AgentHandle, LlmConfig }

export type InboxRow = {
  id: string
  kind: 'wake' | 'inject'
  text: string
}

type QueuedInput = ClaimedInput & {
  callChain?: AgentCallChain
  locale?: PromptLocale
  parentTraceId?: string
  clientRoute?: string
}

interface LiveAgent {
  handle: AgentHandle
  inbox: QueuedInput[]
  running?: Promise<void>
  abort: AbortController
  /** 上一回合还在收尾时又 resume / 入队：结束后立刻再 kick，避免 wake 停在 inbox 没人领 */
  restartWhenIdle?: boolean
  disposed?: boolean
  lastActiveAt: number
  accountId?: string
  workspaceId?: string
  lastLocale?: PromptLocale
}

const DEFAULT_AGENT_IDLE_TTL_MS = 30 * 60_000
const AGENT_SWEEP_INTERVAL_MS = 5 * 60_000
export const DEFAULT_MAX_INBOX_SIZE = 64
export const DEFAULT_MAX_LIVE_AGENTS = 512

function agentIdleTtlMs(): number {
  const raw = Number(process.env.BIU_AGENT_IDLE_TTL_MS)
  if (Number.isFinite(raw) && raw > 0) return raw
  return DEFAULT_AGENT_IDLE_TTL_MS
}

function maxInboxSize(): number {
  const raw = Number(process.env.BIU_AGENT_MAX_INBOX)
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_INBOX_SIZE
}

function maxLiveAgents(): number {
  const raw = Number(process.env.BIU_AGENT_MAX_LIVES)
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_LIVE_AGENTS
}

function pushInboxItem(live: LiveAgent, item: QueuedInput) {
  const limit = maxInboxSize()
  if (live.inbox.length >= limit) {
    throw new Error(`agent inbox queue full (max ${limit})`)
  }
  live.inbox.push(item)
}

let inboxSeq = 0
function nextInboxId() {
  inboxSeq += 1
  return `inq-${Date.now().toString(36)}-${inboxSeq}`
}

export class AgentsService extends Service {
  private lives = new Map<string, LiveAgent>()
  private creating = new Map<string, Promise<AgentHandle>>()
  private llm: LlmConfig = { provider: 'deepseek', apiKey: '', model: 'deepseek-chat' }

  constructor(ctx: Context) {
    super(ctx, 'agents')
    ctx.effect(() => {
      const timer = setInterval(() => {
        const obs = getObservabilityPort(ctx)
        if (obs?.runWithObsContext) {
          obs.runWithObsContext('agents:idle-sweep', () => this.evictIdle())
        } else {
          this.evictIdle()
        }
      }, AGENT_SWEEP_INTERVAL_MS)
      timer.unref()
      const offRevoked = ctx.on('tenant/revoked', (payload) => {
        this.disposeForTenant(payload.accountId, payload.workspaceId)
      })
      const offDeleted = ctx.on('workspace/deleted', (payload) => {
        this.disposeForWorkspace(payload.workspaceId)
      })
      return () => {
        clearInterval(timer)
        offRevoked()
        offDeleted()
        for (const live of [...this.lives.values()]) {
          live.handle.dispose()
        }
        this.lives.clear()
        this.creating.clear()
      }
    }, 'agents.idle-sweep')

    let attachedObs: ObservabilityPort | undefined
    let detachObs: (() => void) | undefined
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachObs?.()
      attachedObs = obs
      const disposers = [
        obs.registerGauge('agents', () => this.getAgentGaugeStats()),
        obs.registerCacheStat('agents.livePool', () => ({ size: this.lives.size, maxSize: maxLiveAgents() })),
        ...(typeof obs.registerWorkspaceAgentsProvider === 'function'
          ? [obs.registerWorkspaceAgentsProvider(() => this.getActiveAgentsByWorkspace())]
          : []),
      ]
      if (typeof obs.registerWorkspaceAgentsProvider !== 'function' && typeof obs.setWorkspaceAgents === 'function') {
        obs.setWorkspaceAgents(this.getActiveAgentsByWorkspace())
      }
      detachObs = () => {
        for (const dispose of disposers) dispose()
      }
    }
    ctx.effect(() => {
      bindObs(getObservabilityPort(ctx))
      return () => {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }, 'agents.observability')
    ctx.inject(['observability'], (obsCtx) => {
      const obs = getObservabilityPort(obsCtx)
      bindObs(obs)
      return () => {
        if (attachedObs === obs) {
          detachObs?.()
          detachObs = undefined
          attachedObs = undefined
        }
      }
    })
  }

  getAgentGaugeStats(): { activeAgents: number; activeSubagents: number; queuedInbox: number } {
    let activeAgents = 0
    let queuedInbox = 0
    for (const live of this.lives.values()) {
      if (live.running) activeAgents += 1
      queuedInbox += live.inbox.length
    }
    let activeSubagents = 0
    try {
      const subagents = this.ctx.get('subagents' as never) as { activeCount?: () => number } | undefined
      activeSubagents = subagents?.activeCount?.() ?? 0
    } catch {
      activeSubagents = 0
    }
    return { activeAgents, activeSubagents, queuedInbox }
  }

  getActiveAgentsByWorkspace(): Record<string, number> {
    const byWorkspace: Record<string, number> = {}
    for (const [sessionId, live] of this.lives) {
      if (!live.running) continue
      const wsId = live.workspaceId || this.resolveAgentTenant(sessionId, live).workspaceId || ''
      if (wsId) {
        byWorkspace[wsId] = (byWorkspace[wsId] ?? 0) + 1
      }
    }
    return byWorkspace
  }

  private notifyWorkspaceAgentsChanged(): void {
    const obs = getObservabilityPort(this.ctx)
    if (!obs) return
    if (typeof obs.registerWorkspaceAgentsProvider === 'function') return
    obs.setWorkspaceAgents?.(this.getActiveAgentsByWorkspace())
  }

  private resolveAgentTenant(sessionId: string, live: LiveAgent): { accountId?: string; workspaceId?: string } {
    if (live.accountId || live.workspaceId) {
      return { accountId: live.accountId, workspaceId: live.workspaceId }
    }
    const tenant = getAccountPort(this.ctx)?.store?.tenantForRecord?.('/agents', sessionId)
    return { accountId: tenant?.accountId, workspaceId: tenant?.workspaceId }
  }

  disposeForTenant(accountId: string, workspaceId?: string): number {
    let disposed = 0
    for (const [sessionId, live] of [...this.lives]) {
      const tenant = this.resolveAgentTenant(sessionId, live)
      if (tenant.accountId !== accountId) continue
      if (workspaceId && tenant.workspaceId !== workspaceId) continue
      live.handle.dispose()
      disposed += 1
    }
    return disposed
  }

  disposeForWorkspace(workspaceId: string): number {
    let disposed = 0
    for (const [sessionId, live] of [...this.lives]) {
      const tenant = this.resolveAgentTenant(sessionId, live)
      if (tenant.workspaceId !== workspaceId) continue
      live.handle.dispose()
      disposed += 1
    }
    return disposed
  }

  /** 清理长时间空闲且无排队任务的内存 LiveAgent，避免云端长期运行内存持续增长。 */
  evictIdle(now = Date.now(), ttlMs = agentIdleTtlMs()): number {
    let evicted = 0
    for (const [id, live] of [...this.lives]) {
      if (live.running || live.inbox.length > 0) continue
      if (now - live.lastActiveAt >= ttlMs) {
        this.lives.delete(id)
        evicted += 1
      }
    }
    return evicted
  }

  configure(llm: LlmConfig) {
    this.llm = llm
  }

  private resolveLlm(sessionId: string): LlmConfig {
    const resolved = getChatPort(this.ctx)?.resolveLlm?.<LlmConfig>(sessionId)
    if (resolved) return resolved
    if (getRuntimePolicy().authzMode === 'rbac') {
      return { provider: this.llm.provider, apiKey: '', model: this.llm.model }
    }
    return this.llm
  }

  /** Live progress：该 session 的 agent 是否正在跑回合。 */
  isBusy(sessionId: string) {
    return Boolean(this.lives.get(sessionId)?.running)
  }

  inboxPending(sessionId: string) {
    return this.lives.get(sessionId)?.inbox.length ?? 0
  }

  /** 当前尚未 claim 的排队消息（wake / inject）。 */
  listInbox(sessionId: string): InboxRow[] {
    const live = this.lives.get(sessionId)
    if (!live) return []
    return live.inbox.map((item) => {
      if (!item.id) item.id = nextInboxId()
      return { id: item.id, kind: item.kind, text: item.text }
    })
  }

  /** 丢掉尚未 claim 的排队项（编辑回输入框 / 删除）。 */
  dropInbox(sessionId: string, itemId: string) {
    const live = this.lives.get(sessionId)
    if (!live || !itemId) return false
    const index = live.inbox.findIndex((item) => (item.id ?? '') === itemId)
    if (index < 0) return false
    live.inbox.splice(index, 1)
    this.emitInbox(sessionId)
    return true
  }

  /** 改尚未 claim 的排队正文。空文本且没有图片时拒绝。 */
  patchInbox(sessionId: string, itemId: string, text: string) {
    const live = this.lives.get(sessionId)
    if (!live || !itemId) return false
    const item = live.inbox.find((row) => (row.id ?? '') === itemId)
    if (!item) return false
    const trimmed = text.trim()
    if (!trimmed && !item.images?.length) return false
    item.text = trimmed || item.text
    this.emitInbox(sessionId)
    return true
  }

  private emitInbox(sessionId: string) {
    this.ctx.emit('agent/inbox', { sessionId, inbox: this.listInbox(sessionId) })
  }

  /** 当 lives 接近或达到容量上限时，优先按 LRU 淘汰最久未活跃的空闲 LiveAgent，防止 OOM。 */
  private trimIdleToCapacity(targetSize: number): number {
    if (this.lives.size <= targetSize) return 0
    let evicted = this.evictIdle()
    if (this.lives.size <= targetSize) return evicted
    for (const [id, live] of [...this.lives]) {
      if (this.lives.size <= targetSize) break
      if (live.running || live.inbox.length > 0) continue
      this.lives.delete(id)
      evicted += 1
    }
    return evicted
  }

  private touchLive(id: string, live: LiveAgent) {
    live.lastActiveAt = Date.now()
    if (this.lives.get(id) === live) {
      this.lives.delete(id)
      this.lives.set(id, live)
    }
  }

  async create(sessionId?: string): Promise<AgentHandle> {
    const id = sessionId ?? (await this.ctx.sessions.create()).id
    const existing = this.lives.get(id)
    if (existing && !existing.disposed) {
      this.touchLive(id, existing)
      return existing.handle
    }
    const inflight = this.creating.get(id)
    if (inflight) return inflight
    const task = this.createLocked(id).finally(() => {
      if (this.creating.get(id) === task) this.creating.delete(id)
    })
    this.creating.set(id, task)
    return task
  }

  private async createLocked(id: string): Promise<AgentHandle> {
    if (!(await this.ctx.sessions.get(id))) await this.ctx.sessions.create(id)
    const existing = this.lives.get(id)
    if (existing && !existing.disposed) {
      this.touchLive(id, existing)
      return existing.handle
    }

    const capacity = maxLiveAgents()
    if (this.lives.size >= capacity) {
      this.trimIdleToCapacity(capacity - 1)
      if (this.lives.size >= capacity) {
        throw new Error(`active agent capacity reached (max ${capacity})`)
      }
    }

    const tenant = getAccountPort(this.ctx)?.store?.tenantForRecord?.('/agents', id)
    const live: LiveAgent = {
      inbox: [],
      abort: new AbortController(),
      handle: {} as AgentHandle,
      lastActiveAt: Date.now(),
      accountId: currentAccountId().trim() || tenant?.accountId || undefined,
      workspaceId: currentRequestWorkspaceId().trim() || tenant?.workspaceId || undefined,
    }

    const kick = async (): Promise<AgentTurn> => {
      let last: AgentTurn = { text: '', steps: [] }
      while (true) {
        const claimed = claim(live.inbox)
        this.emitInbox(id)
        if (!claimed) {
          if (live.abort.signal.aborted) break
          const queued = await this.queueGoalContinuation(id, live)
          if (!queued) break
          continue
        }
        try {
          const inheritedChain =
            (
              [...claimed].reverse().find((item) => Boolean((item as QueuedInput).callChain)) as
                | QueuedInput
                | undefined
            )?.callChain ?? null
          const activeChain: AgentCallChain = inheritedChain
            ? {
                chain: inheritedChain.chain.includes(id)
                  ? inheritedChain.chain
                  : [...inheritedChain.chain, id],
              }
            : { chain: [id] }
          const claimedLocale =
            [...claimed]
              .reverse()
              .map((item) => normalizePromptLocale((item as QueuedInput).locale))
              .find((item): item is PromptLocale => item !== null) ??
            live.lastLocale ??
            currentPromptLocale()
          if (claimedLocale) live.lastLocale = claimedLocale
          const claimedParentTraceId = [...claimed]
            .reverse()
            .map((item) => (item as QueuedInput).parentTraceId)
            .find((val): val is string => Boolean(val))
          const claimedClientRoute = [...claimed]
            .reverse()
            .map((item) => (item as QueuedInput).clientRoute)
            .find((val): val is string => Boolean(val))
          const effectiveWsId = live.workspaceId || this.resolveAgentTenant(id, live).workspaceId || ''
          const runLoop = () =>
            this.ctx.agentLoop.create(this.resolveLlm(id), id, live.abort.signal).run(claimed)
          const runTracedLoop = () => {
            const obs = getObservabilityPort(this.ctx)
            if (typeof obs?.runWithTrace === 'function' && obs.currentTrace?.()?.kind !== 'agent') {
              return Promise.resolve(
                obs.runWithTrace(
                  {
                    method: 'AGENT',
                    pattern: 'agent:turn',
                    ...(effectiveWsId ? { workspaceId: effectiveWsId } : {}),
                    ...(claimedParentTraceId ? { parentTraceId: claimedParentTraceId } : {}),
                    ...(claimedClientRoute ? { clientRoute: claimedClientRoute } : {}),
                    kind: 'agent',
                  },
                  runLoop,
                ),
              )
            }
            return runLoop()
          }
          const runTurn = () =>
            runWithPromptLocale(claimedLocale, () =>
              runWithAgentCallChain(activeChain, runTracedLoop),
            )
          const runWithWs = () =>
            effectiveWsId ? runWithRequestWorkspace(effectiveWsId, runTurn) : runTurn()
          last = await (live.accountId && !currentAccountId()
            ? runWithAccount(live.accountId, runWithWs)
            : runWithWs())
        } catch (error) {
          if (/cancelled|AbortError|aborted/i.test(String(error))) break
          throw error
        }
        if (last.halt || live.abort.signal.aborted) break
      }
      return last
    }

    const startKick = (wait: boolean): Promise<AgentTurn> => {
      if (live.running) {
        if (!wait) return Promise.resolve({ text: '', steps: [] })
        return live.running.then(() => ({ text: '', steps: [] })).catch((error) => {
          if (/cancelled|AbortError|aborted/i.test(String(error))) {
            return { text: '', steps: [] }
          }
          throw error
        })
      }
      live.abort = new AbortController()
      let result: AgentTurn = { text: '', steps: [] }
      const running = kick()
        .then((turn) => {
          result = turn
        })
        .finally(() => {
          live.lastActiveAt = Date.now()
          if (live.running === running) {
            live.running = undefined
            this.notifyWorkspaceAgentsChanged()
            this.ctx.emit('agent/status', { sessionId: id, status: 'idle' })
            if (live.disposed || this.lives.get(id) !== live) {
              live.restartWhenIdle = false
              live.inbox.length = 0
              return
            }
            if (live.restartWhenIdle) {
              live.restartWhenIdle = false
              if (live.inbox.some((item) => item.kind === 'wake')) startKick(false)
            } else if (live.inbox.length === 0 && this.lives.size > maxLiveAgents()) {
              this.trimIdleToCapacity(maxLiveAgents())
            }
          }
        })
      live.running = running
      this.notifyWorkspaceAgentsChanged()
      this.ctx.emit('agent/status', { sessionId: id, status: 'running', step: 0 })
      if (!wait) {
        void running.catch(() => undefined)
        return Promise.resolve({ text: '', steps: [] })
      }
      return running.then(() => result).catch((error) => {
        if (/cancelled|AbortError|aborted/i.test(String(error))) {
          return { text: '', steps: [] }
        }
        throw error
      })
    }

    const handle: AgentHandle = {
      sessionId: id,
      send: async (text: string, opts?: AgentSendOptions) => {
        if (live.disposed) throw new Error(`agent disposed: ${id}`)
        this.touchLive(id, live)
        const trimmed = text.trim()
        const images = sanitizeImages(opts?.images)
        if (!trimmed && !images?.length) return { text: '请先输入内容。', steps: [] }
        const slash = parseGoalSlash(trimmed)
        if (slash) {
          const control = await this.applyGoalSlash(id, slash)
          if (control !== 'run') {
            await this.ctx.sessions.append(id, { type: 'user/message', text: trimmed, kind: 'wake' })
            await this.ctx.sessions.append(id, { type: 'assistant/message', text: control })
            return { text: control, steps: [] }
          }
        }
        if (!live.workspaceId) {
          const reqWs = currentRequestWorkspaceId().trim()
          if (reqWs) live.workspaceId = reqWs
        }
        if (!live.accountId) {
          const reqAcc = currentAccountId().trim()
          if (reqAcc) live.accountId = reqAcc
        }
        const traceOpts = opts as
          | (AgentSendOptions & { parentTraceId?: string; clientRoute?: string })
          | undefined
        const callerTrace = getObservabilityPort(this.ctx)?.currentTrace?.()
        const parentTraceId =
          traceOpts?.parentTraceId ||
          (callerTrace?.kind === 'agent'
            ? callerTrace.parentTraceId || callerTrace.traceId
            : callerTrace?.traceId) ||
          undefined
        const clientRoute = traceOpts?.clientRoute || callerTrace?.clientRoute || undefined
        const extraTools = sanitizeExtraTools(opts?.extraTools)
        const wait = opts?.wait !== false
        const activeCallChain = currentAgentCallChain()
        const resolvedLocale =
          normalizePromptLocale(opts?.locale) ??
          normalizePromptLocale((opts?.liveContext as ({ locale?: string | null } | undefined))?.locale) ??
          currentPromptLocale()
        if (resolvedLocale) live.lastLocale = resolvedLocale
        const entry = {
          text: trimmed || '（图片）',
          id: nextInboxId(),
          ...(extraTools.length ? { extraTools } : {}),
          ...(opts?.sender ? { sender: opts.sender } : {}),
          ...(images ? { images } : {}),
          ...(opts?.liveContext ? { liveContext: opts.liveContext } : {}),
          ...(resolvedLocale ? { locale: resolvedLocale } : {}),
          ...(activeCallChain ? { callChain: activeCallChain } : {}),
          ...(parentTraceId ? { parentTraceId } : {}),
          ...(clientRoute ? { clientRoute } : {}),
        }

        // Cursor 同款：忙碌且已有 wake 排队时，再发送 → inject（并入该 wake 的下一回合）
        if (live.running && live.inbox.some((item) => item.kind === 'wake')) {
          pushInboxItem(live, { kind: 'inject', ...entry })
          this.emitInbox(id)
          return { text: '', steps: [] }
        }

        pushInboxItem(live, { kind: 'wake', ...entry })
        this.emitInbox(id)

        if (live.running) {
          if (!wait) {
            live.restartWhenIdle = true
            return { text: '', steps: [] }
          }
          await live.running.catch(() => undefined)
        }
        return startKick(wait)
      },
      inject: (text: string, opts?: AgentSendOptions) => {
        if (live.disposed) return
        this.touchLive(id, live)
        const trimmed = text.trim()
        const images = sanitizeImages(opts?.images)
        if (!trimmed && !images?.length) return
        const extraTools = sanitizeExtraTools(opts?.extraTools)
        const resolvedLocale =
          normalizePromptLocale(opts?.locale) ??
          normalizePromptLocale((opts?.liveContext as ({ locale?: string | null } | undefined))?.locale) ??
          currentPromptLocale()
        if (resolvedLocale) live.lastLocale = resolvedLocale
        const traceOpts = opts as
          | (AgentSendOptions & { parentTraceId?: string; clientRoute?: string })
          | undefined
        const callerTrace = getObservabilityPort(this.ctx)?.currentTrace?.()
        const parentTraceId =
          traceOpts?.parentTraceId ||
          (callerTrace?.kind === 'agent'
            ? callerTrace.parentTraceId || callerTrace.traceId
            : callerTrace?.traceId) ||
          undefined
        const clientRoute = traceOpts?.clientRoute || callerTrace?.clientRoute || undefined
        pushInboxItem(live, {
          kind: 'inject',
          text: trimmed || '（图片）',
          id: nextInboxId(),
          ...(extraTools.length ? { extraTools } : {}),
          ...(opts?.sender ? { sender: opts.sender } : {}),
          ...(images ? { images } : {}),
          ...(opts?.liveContext ? { liveContext: opts.liveContext } : {}),
          ...(resolvedLocale ? { locale: resolvedLocale } : {}),
          ...(parentTraceId ? { parentTraceId } : {}),
          ...(clientRoute ? { clientRoute } : {}),
        })
        this.emitInbox(id)
      },
      flush: async (opts?: { wait?: boolean }) => {
        const wait = opts?.wait !== false
        // claim 需要 wake；队列里没有 wake 时空回车无意义
        if (!live.inbox.some((item) => item.kind === 'wake')) {
          return { flushed: false }
        }
        live.abort.abort()
        if (live.running) {
          await live.running.catch(() => undefined)
        }
        await startKick(wait)
        return { flushed: true }
      },
      cancel: () => {
        live.restartWhenIdle = false
        live.abort.abort()
      },
      dispose: () => {
        live.disposed = true
        live.restartWhenIdle = false
        live.inbox.length = 0
        live.abort.abort()
        if (this.lives.get(id) === live) this.lives.delete(id)
        this.notifyWorkspaceAgentsChanged()
        this.ctx.emit('agent/inbox', { sessionId: id, inbox: [] })
      },
    }
    live.handle = handle
    this.lives.set(id, live)
    return handle
  }

  get(sessionId: string) {
    return this.lives.get(sessionId)?.handle
  }

  async controlGoal(sessionId: string, action: 'pause' | 'resume' | 'clear') {
    if (!(await this.ctx.sessions.get(sessionId))) throw new Error(`unknown session: ${sessionId}`)
    await this.create(sessionId)
    if (action === 'pause' || action === 'clear') {
      const live = this.lives.get(sessionId)
      if (live) live.restartWhenIdle = false
      this.get(sessionId)?.cancel()
    }
    const text = await this.applyGoalSlash(sessionId, { kind: action })
    if (text === 'run' && action === 'resume') {
      const live = this.lives.get(sessionId)
      if (live?.running) {
        live.abort.abort()
        live.restartWhenIdle = true
      }
      const goal = this.peekGoal(sessionId)
      if (goal) void this.get(sessionId)?.send(continuationPrompt(goal), { wait: false }).catch(() => undefined)
    }
    return {
      ok: true as const,
      goal: this.peekGoal(sessionId) ?? null,
      text: text === 'run' ? '已继续 Goal' : text,
    }
  }

  private peekGoal(sessionId: string): SessionGoal | undefined {
    return goalFromConfig(this.ctx.sessions.peek(sessionId)?.config?.goal)
  }

  private async applyGoalSlash(sessionId: string, slash: GoalSlash): Promise<'run' | string> {
    const existing = this.peekGoal(sessionId)
    if (slash.kind === 'start') {
      await this.ctx.sessions.patchConfig(sessionId, {
        goal: { id: newGoalId(), objective: slash.objective, status: 'pursuing', turns: 0 },
      })
      return 'run'
    }
    if (slash.kind === 'resume') {
      if (!existing) return '没有可恢复的 Goal。用 /goal <目标> 开始。'
      if (existing.status === 'achieved') return '当前 Goal 已完成。用 /goal <目标> 开新的。'
      await this.ctx.sessions.patchConfig(sessionId, { goal: { ...existing, status: 'pursuing' } })
      return 'run'
    }
    if (slash.kind === 'pause') {
      if (!existing || existing.status !== 'pursuing') return '没有正在推进的 Goal。'
      await this.ctx.sessions.patchConfig(sessionId, { goal: { ...existing, status: 'paused' } })
      return `已暂停 Goal：${existing.objective}`
    }
    if (slash.kind === 'clear') {
      await this.ctx.sessions.patchConfig(sessionId, { goal: null })
      return existing ? `已清除 Goal：${existing.objective}` : '当前没有 Goal。'
    }
    if (!existing) return '当前没有 Goal。输入 /goal <目标> 开始，会一直做到完成。'
    return `Goal ${existing.status} · ${existing.objective}${existing.summary ? ` · ${existing.summary}` : ''} · goal_id=${existing.id}`
  }

  private async queueGoalContinuation(sessionId: string, live: LiveAgent) {
    const goal = this.peekGoal(sessionId)
    const decision = decideGoalContinuation({
      goal,
      aborted: live.abort.signal.aborted,
      inboxLength: live.inbox.length,
    })
    if (decision === 'budget' && goal) {
      await this.ctx.sessions.patchConfig(sessionId, {
        goal: {
          ...goal,
          status: 'blocked',
          summary: `达到 ${goal.turns} 回合上限，目标未完成`,
        },
      })
      return false
    }
    if (decision !== 'continue' || !goal) return false
    if (live.inbox.length >= maxInboxSize()) return false
    await this.ctx.sessions.patchConfig(sessionId, { goal: { ...goal, turns: goal.turns + 1 } })
    live.inbox.push({
      kind: 'wake',
      text: continuationPrompt(goal),
      id: nextInboxId(),
      ...(live.lastLocale ? { locale: live.lastLocale } : {}),
    })
    this.emitInbox(sessionId)
    return true
  }
}

function sanitizeImages(raw: AgentSendOptions['images']): ClaimedInput['images'] {
  if (!Array.isArray(raw) || !raw.length) return undefined
  const out: NonNullable<ClaimedInput['images']> = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const mime = String(item.mime ?? '')
    const url = String(item.url ?? '')
    const name = String(item.name ?? 'image.png').slice(0, 80)
    if (!/^image\/(png|jpe?g|gif|webp)$/i.test(mime)) continue
    if (!/^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i.test(url) || url.length > 8 * 1024 * 1024) continue
    const path = typeof (item as { path?: unknown }).path === 'string' ? String((item as { path: string }).path).trim() : ''
    out.push({ name: name || 'image.png', mime, url, ...(path && !path.includes('..') ? { path } : {}) })
    if (out.length >= 6) break
  }
  return out.length ? out : undefined
}

function sanitizeExtraTools(names: string[] | undefined): string[] {
  if (!Array.isArray(names) || !names.length) return []
  return [...new Set(names.map((name) => String(name).trim()).filter((name) => name && name !== 'goal'))]
}

function claim(inbox: ClaimedInput[]): ClaimedInput[] | undefined {
  const wakeAt = inbox.findIndex((item) => item.kind === 'wake')
  if (wakeAt < 0) return undefined
  const all = inbox.splice(0)
  const taken = all[wakeAt]!
  const injects = all.filter((item, index) => item.kind === 'inject' && index !== wakeAt)
  inbox.push(...all.filter((item, index) => index !== wakeAt && item.kind !== 'inject'))
  return [...injects, taken]
}

export const name = 'agents'
export const inject = ['agentLoop', 'sessions', 'tools']

export function apply(ctx: Context) {
  const run = () => {
    const agents = new AgentsService(ctx)
    // 无循环依赖地把"按 session 取 AgentHandle"的能力装进 SessionsService：
    // agents 依赖 sessions（单向）；反向派工能力通过 sessions.installAgentFactory 回调注入。
    ctx.sessions.installAgentFactory((id) => agents.create(id))
    registerGoalTools(ctx)
  }
  const obs = getObservabilityPort(ctx)
  if (obs?.runWithObsContext) {
    obs.runWithObsContext('boot:agents', run)
  } else {
    run()
  }
}

function registerGoalTools(ctx: Context) {
  ctx.tools.register({
    name: 'goal_complete',
    description:
      'Goal 模式：目标已用具体证据验证完成后调用。必须带当前 goal_id 与 summary。不要只在回复里声称完成。',
    parameters: {
      type: 'object',
      properties: {
        goal_id: { type: 'string', description: '当前代理正在推进的 goal_id' },
        summary: { type: 'string', description: '完成证据：跑过的测试、改动的文件、验收结果' },
      },
      required: ['goal_id', 'summary'],
    },
    execute: async (args) => updateGoal(ctx, 'achieved', args),
  })
  ctx.tools.register({
    name: 'goal_blocked',
    description:
      'Goal 模式：只有真正无法继续时才调用（缺密钥、缺权限、外部依赖、同一障碍反复出现）。必须带当前 goal_id。',
    parameters: {
      type: 'object',
      properties: {
        goal_id: { type: 'string' },
        reason: { type: 'string' },
        evidence: { type: 'string' },
      },
      required: ['goal_id', 'reason'],
    },
    execute: async (args) =>
      updateGoal(ctx, 'blocked', {
        goal_id: args.goal_id,
        summary: [args.reason, args.evidence].filter(Boolean).map(String).join('\n'),
      }),
  })
}

async function updateGoal(ctx: Context, status: 'achieved' | 'blocked', args: Record<string, unknown>) {
  const sessionId = currentSessionId()
  if (!sessionId) throw new Error('goal tools need an active session')
  const goal = goalFromConfig(ctx.sessions.peek(sessionId)?.config?.goal)
  if (!goal) throw new Error('no active goal')
  const goalId = String(args.goal_id ?? '').trim()
  if (goalId !== goal.id) throw new Error('stale goal_id')
  if (goal.status !== 'pursuing') throw new Error(`goal is ${goal.status}`)
  const summary = String(args.summary ?? '').trim().slice(0, 4000)
  if (status === 'achieved' && !summary) throw new Error('goal_complete needs summary evidence')
  await ctx.sessions.patchConfig(sessionId, { goal: { ...goal, status, ...(summary ? { summary } : {}) } })
  return { ok: true, status, goal_id: goal.id }
}
