import { Service, type Context } from 'cordis'
import type { LlmConfig } from '@biu/host-llm'
import type {
  AgentHandle,
  AgentRuntimeAdapter,
  AgentSendOptions,
  AgentTurn,
  ClaimedInput,
  RuntimeCapabilities,
  RuntimeDispatchInput,
} from '@biu/types/agent-loop'
import {
  buildResetAcpRemoteSessionPatch,
  type AgentRuntimeKind,
  type InboxKind,
  type SessionGoal,
} from '@biu/types/session'
import { buildAcpCompactSummary } from '../loop/auto-compact.ts'
import { currentAgentId } from '../session-scope.ts'
import { isVisionArtifactUrl } from '../artifacts.ts'
import { getSessionsEnvConfig } from '@biu/host-runtime'
import {
  currentAccountId,
  currentAgentCallChain,
  currentRequestWorkspaceId,
  runWithAccount,
  runWithAgentCallChain,
  runWithRequestWorkspace,
  type AgentCallChain,
} from '@biu/host-runtime/data-paths'
import { bindObservability, getAccountPort, getChatPort, getObservabilityPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { AgentEngineCoordinator } from '../engine/index.ts'
import {
  continuationPrompt,
  decideGoalContinuation,
  goalFromConfig,
  newGoalId,
  parseGoalSlash,
  type GoalSlash,
} from './goal.ts'
import { currentPromptLocale, normalizePromptLocale, runWithPromptLocale, type PromptLocale } from './system-prompt.ts'

export type { AgentTurn, AgentSendOptions, AgentHandle, AgentRuntimeAdapter, RuntimeCapabilities, RuntimeDispatchInput, LlmConfig }

export type InboxRow = {
  id: string
  kind: InboxKind
  text: string
}

export const NATIVE_RUNTIME_CAPABILITIES: RuntimeCapabilities = {
  supportsMidTurnSteer: true,
  supportsGoalAutoContinue: true,
  supportsCloudDistributed: true,
  supportsPrePostStepHooks: true,
  supportsLiveUiContext: true,
  ownsExternalQueue: false,
}

interface TurnWaiter {
  resolve: (turn: AgentTurn) => void
  reject: (error: unknown) => void
}

type QueuedInput = ClaimedInput & {
  callChain?: AgentCallChain
  locale?: PromptLocale
  parentTraceId?: string
  clientRoute?: string
  waiter?: TurnWaiter
}

interface LiveAgent {
  handle: AgentHandle
  inbox: QueuedInput[]
  running?: Promise<void>
  flushing?: Promise<void>
  lastTurn?: AgentTurn
  abort: AbortController
  /** 上一回合还在收尾时又 resume / 入队：结束后立刻再 kick，避免 wake 停在 inbox 没人领 */
  restartWhenIdle?: boolean
  disposed?: boolean
  lastActiveAt: number
  accountId?: string
  workspaceId?: string
  lastLocale?: PromptLocale
}

const AGENT_SWEEP_INTERVAL_MS = 5 * 60_000
export const DEFAULT_MAX_INBOX_SIZE = 64
export const DEFAULT_MAX_LIVE_AGENTS = 512

function agentIdleTtlMs(): number {
  return getSessionsEnvConfig().agentIdleTtlMs
}

function maxInboxSize(): number {
  return getSessionsEnvConfig().agentMaxInbox
}

function maxLiveAgents(): number {
  return getSessionsEnvConfig().agentMaxLives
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
  private readonly runtimeAdapters = new Map<AgentRuntimeKind, AgentRuntimeAdapter>()
  private readonly nativeAdapter: AgentRuntimeAdapter
  private llm: LlmConfig = { provider: 'deepseek', apiKey: '', model: 'deepseek-chat' }

  constructor(ctx: Context) {
    super(ctx, 'agents')
    this.nativeAdapter = {
      kind: 'native',
      capabilities: NATIVE_RUNTIME_CAPABILITIES,
      owns: () => true,
      dispatch: async () => {
        throw new Error('native runtime dispatches through AgentsService inbox scheduler')
      },
      cancel: async (agentId) => this.cancelLiveTurn(agentId),
      release: async (agentId) => {
        this.cancelLiveTurn(agentId)
        await this.waitIdle(agentId)
      },
    }
    this.runtimeAdapters.set('native', this.nativeAdapter)
    const acpRuntime =
      typeof ctx.get === 'function'
        ? (ctx.get('acpRuntime' as never) as { createAdapter?: () => AgentRuntimeAdapter } | undefined)
        : undefined
    if (acpRuntime?.createAdapter) {
      this.runtimeAdapters.set('acp', acpRuntime.createAdapter())
    }
    ctx.effect(() => {
      const offRevoked = ctx.on('tenant/revoked', (payload) => {
        this.disposeForTenant(payload.accountId, payload.workspaceId)
      })
      const offDeleted = ctx.on('workspace/deleted', (payload) => {
        this.disposeForWorkspace(payload.workspaceId)
      })
      const timer = setInterval(() => {
        const obs = getObservabilityPort(ctx)
        if (obs?.runWithObsContext) {
          obs.runWithObsContext('agents:idle-sweep', () => this.evictIdle())
        } else {
          this.evictIdle()
        }
      }, AGENT_SWEEP_INTERVAL_MS)
      timer.unref?.()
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

    bindObservability(ctx, 'agents.observability', (obs) => {
      if (typeof obs.registerWorkspaceAgentsProvider !== 'function' && typeof obs.setWorkspaceAgents === 'function') {
        obs.setWorkspaceAgents(this.getActiveAgentsByWorkspace())
      }
      return [
        obs.registerGauge('agents', () => this.getAgentGaugeStats()),
        obs.registerCacheStat('agents.livePool', () => ({ size: this.lives.size, maxSize: maxLiveAgents() })),
        ...(typeof obs.registerWorkspaceAgentsProvider === 'function'
          ? [obs.registerWorkspaceAgentsProvider(() => this.getActiveAgentsByWorkspace())]
          : []),
      ]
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
    for (const [agentId, live] of this.lives) {
      if (!live.running) continue
      const wsId = live.workspaceId || this.resolveAgentTenant(agentId, live).workspaceId || ''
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

  private resolveAgentTenant(_agentId: string, live: LiveAgent): { accountId?: string; workspaceId?: string } {
    return { accountId: live.accountId, workspaceId: live.workspaceId }
  }

  disposeForTenant(accountId: string, workspaceId?: string): number {
    let disposed = 0
    for (const [agentId, live] of [...this.lives]) {
      const tenant = this.resolveAgentTenant(agentId, live)
      if (tenant.accountId !== accountId) continue
      if (workspaceId && tenant.workspaceId !== workspaceId) continue
      live.handle.dispose()
      disposed += 1
    }
    return disposed
  }

  disposeForWorkspace(workspaceId: string): number {
    let disposed = 0
    for (const [agentId, live] of [...this.lives]) {
      const tenant = this.resolveAgentTenant(agentId, live)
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
      if (live.running || live.flushing || live.inbox.length > 0) continue
      if (now - live.lastActiveAt >= ttlMs) {
        live.disposed = true
        live.restartWhenIdle = false
        this.lives.delete(id)
        void this.getRuntimeAdapter('acp')?.release(id, { reason: 'idle eviction' }).catch(() => undefined)
        evicted += 1
      }
    }
    return evicted
  }

  configure(llm: LlmConfig) {
    this.llm = llm
  }

  registerRuntimeAdapter(adapter: AgentRuntimeAdapter): () => void {
    this.runtimeAdapters.set(adapter.kind, adapter)
    return () => {
      if (this.runtimeAdapters.get(adapter.kind) === adapter) {
        this.runtimeAdapters.delete(adapter.kind)
      }
    }
  }

  getRuntimeAdapter(kind: AgentRuntimeKind): AgentRuntimeAdapter | undefined {
    return this.runtimeAdapters.get(kind)
  }

  /** Resolve the active runtime adapter for an agent (terminal-cli > acp > native). */
  resolveAdapter(agentId: string): AgentRuntimeAdapter {
    const terminal = this.runtimeAdapters.get('terminal-cli')
    if (terminal) {
      try {
        if (terminal.owns(agentId)) return terminal
      } catch {
        /* isolate adapter ownership errors */
      }
    }
    const acp = this.runtimeAdapters.get('acp')
    if (acp) {
      try {
        if (acp.owns(agentId)) return acp
      } catch {
        /* isolate adapter ownership errors */
      }
    }
    return this.runtimeAdapters.get('native') ?? this.nativeAdapter
  }

  /** Cancel an in-memory Native/ACP live turn if running. */
  cancelLiveTurn(agentId: string): boolean {
    const live = this.lives.get(agentId)
    if (!live) return false
    const wasRunning = Boolean(live.running || live.flushing)
    live.restartWhenIdle = false
    for (const item of live.inbox) {
      if (!item.waiter) continue
      const w = item.waiter
      item.waiter = undefined
      w.resolve({ text: '', steps: [] })
    }
    live.abort.abort()
    return wasRunning
  }

  /** Cancel active execution across whichever runtime currently owns the agent. */
  async cancelAgent(agentId: string): Promise<boolean> {
    const adapter = this.resolveAdapter(agentId)
    if (adapter.capabilities.ownsExternalQueue) {
      const liveCancelled = this.cancelLiveTurn(agentId)
      try {
        const extCancelled = Boolean(await adapter.cancel(agentId))
        return liveCancelled || extCancelled
      } catch {
        return liveCancelled
      }
    }
    return this.cancelLiveTurn(agentId)
  }

  private reportWorking(agentId: string, working: boolean, step?: number): void {
    const stateSvc =
      typeof this.ctx.get === 'function'
        ? (this.ctx.get('agentState' as never) as
            | { reportWorking?: (id: string, busy: boolean, opts?: { step?: number }) => void }
            | undefined)
        : undefined
    stateSvc?.reportWorking?.(agentId, working, typeof step === 'number' ? { step } : undefined)
  }

  private resolveLlm(agentId: string): LlmConfig {
    const resolved = getChatPort(this.ctx)?.resolveLlm?.<LlmConfig>(agentId)
    if (resolved) return resolved
    if (getRuntimePolicy().authzMode === 'rbac') {
      return { provider: this.llm.provider, apiKey: '', model: this.llm.model }
    }
    return this.llm
  }

  /** Live progress：该 agent 是否正在跑回合。 */
  isBusy(agentId: string) {
    const live = this.lives.get(agentId)
    return Boolean(live?.running || live?.flushing)
  }

  /** 等待当前正在运行/刷新的回合彻底空闲，返回最后一次回合结果（若有）。 */
  async waitIdle(agentId: string): Promise<AgentTurn | undefined> {
    for (;;) {
      const live = this.lives.get(agentId)
      if (!live || live.disposed) return undefined
      const pending = live.running ?? live.flushing
      if (!pending) return live.lastTurn
      await pending.catch(() => undefined)
    }
  }

  private refreshUncachedAdapterAndFlushIfNonSteerable(agentId: string, live: LiveAgent, itemId?: string) {
    if (this.ctx.sessions.peek(agentId)) return
    void this.ctx.sessions
      .get(agentId)
      .then((rec) => {
        if (!rec || live.disposed || this.lives.get(agentId) !== live) return
        if (this.resolveAdapter(agentId).capabilities.supportsMidTurnSteer || live.inbox.length === 0) return
        if (itemId) {
          if (live.inbox.some((row) => (row.id ?? '') === itemId)) {
            this.steerInbox(agentId, itemId)
          }
        } else if (live.inbox.some((row) => row.kind === 'steer')) {
          this.steerInbox(agentId)
        }
      })
      .catch(() => undefined)
  }

  inboxPending(agentId: string) {
    return this.lives.get(agentId)?.inbox.length ?? 0
  }

  /** 当前尚未 claim 的排队消息（wake / inject）。 */
  listInbox(agentId: string): InboxRow[] {
    const live = this.lives.get(agentId)
    if (!live) return []
    return live.inbox.map((item) => {
      if (!item.id) item.id = nextInboxId()
      return { id: item.id, kind: item.kind, text: item.text }
    })
  }

  /** 丢掉尚未 claim 的排队项（编辑回输入框 / 删除）。 */
  dropInbox(agentId: string, itemId: string) {
    const live = this.lives.get(agentId)
    if (!live || !itemId) return false
    const index = live.inbox.findIndex((item) => (item.id ?? '') === itemId)
    if (index < 0) return false
    const [removed] = live.inbox.splice(index, 1)
    if (removed?.waiter) {
      const w = removed.waiter
      removed.waiter = undefined
      w.resolve({ text: '', steps: [] })
    }
    this.emitInbox(agentId)
    return true
  }

  /** 改尚未 claim 的排队正文。空文本且没有图片时拒绝。 */
  patchInbox(agentId: string, itemId: string, text: string) {
    const live = this.lives.get(agentId)
    if (!live || !itemId) return false
    const item = live.inbox.find((row) => (row.id ?? '') === itemId)
    if (!item) return false
    const trimmed = text.trim()
    if (!trimmed && !item.images?.length) return false
    item.text = trimmed || item.text
    this.emitInbox(agentId)
    return true
  }

  /**
   * 排队项立即发送 / 真·步间 Steer：
   * - 运行中（native）且尚未 steer：提升为 `steer`，当前工具步结束、下一次 LLM 调用前由 `drainMidTurn` 无损注入，不 abort 当前回合；
   * - 已空闲 / ACP 引擎（无步间 `drainMidTurn` 钩子） / 已经是 `steer` 再次触发：直接置顶为 `wake` 并立即 `flush` 消费，绝不搁浅在队列里。
   */
  steerInbox(agentId: string, itemId?: string) {
    const live = this.lives.get(agentId)
    if (!live || live.disposed || live.inbox.length === 0) return false
    const canMidTurnSteer = this.resolveAdapter(agentId).capabilities.supportsMidTurnSteer
    if (itemId) {
      const idx = live.inbox.findIndex((row) => (row.id ?? '') === itemId)
      if (idx < 0) return false
      const target = live.inbox[idx]!
      const shouldFlushNow = !live.running || !canMidTurnSteer || target.kind === 'steer'
      if (shouldFlushNow) {
        if (idx > 0) {
          live.inbox.splice(idx, 1)
          live.inbox.unshift(target)
        }
        target.kind = 'wake'
        this.emitInbox(agentId)
        void live.handle.flush({ wait: false }).catch(() => undefined)
        return true
      }
      target.kind = 'steer'
      this.emitInbox(agentId)
      this.refreshUncachedAdapterAndFlushIfNonSteerable(agentId, live, itemId)
      return true
    }
    const allSteering = live.inbox.every((row) => row.kind === 'steer')
    if (!live.running || !canMidTurnSteer || allSteering) {
      live.inbox[0]!.kind = 'wake'
      this.emitInbox(agentId)
      void live.handle.flush({ wait: false }).catch(() => undefined)
      return true
    }
    for (const row of live.inbox) {
      row.kind = 'steer'
    }
    this.emitInbox(agentId)
    this.refreshUncachedAdapterAndFlushIfNonSteerable(agentId, live)
    return true
  }

  private emitInbox(agentId: string) {
    this.ctx.emit('agent/inbox', { agentId, inbox: this.listInbox(agentId) })
  }

  /** 当 lives 接近或达到容量上限时，优先按 LRU 淘汰最久未活跃的空闲 LiveAgent，防止 OOM。 */
  private trimIdleToCapacity(targetSize: number): number {
    if (this.lives.size <= targetSize) return 0
    let evicted = this.evictIdle()
    if (this.lives.size <= targetSize) return evicted
    for (const [id, live] of [...this.lives]) {
      if (this.lives.size <= targetSize) break
      if (live.running || live.flushing || live.inbox.length > 0) continue
      live.disposed = true
      live.restartWhenIdle = false
      this.lives.delete(id)
      void this.getRuntimeAdapter('acp')?.release(id, { reason: 'capacity eviction' }).catch(() => undefined)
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

  async create(agentId?: string): Promise<AgentHandle> {
    const id = agentId ?? (await this.ctx.sessions.create()).id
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
    await this.ctx.sessions.get(id) ?? (await this.ctx.sessions.create(id))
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

    const accStore = getAccountPort(this.ctx)?.store
    const tenant = await accStore?.tenantForRecordAsync?.('/agents', id)
    const live: LiveAgent = {
      inbox: [],
      abort: new AbortController(),
      handle: {} as AgentHandle,
      lastActiveAt: Date.now(),
      accountId: currentAccountId().trim() || tenant?.accountId || undefined,
      workspaceId: currentRequestWorkspaceId().trim() || tenant?.workspaceId || undefined,
    }

    const settleWaitersResolve = (waiters: TurnWaiter[], turn: AgentTurn) => {
      if (!waiters.length) return
      const batch = waiters.splice(0)
      for (const waiter of batch) waiter.resolve(turn)
    }

    const settleWaitersReject = (waiters: TurnWaiter[], error: unknown) => {
      if (!waiters.length) return
      const batch = waiters.splice(0)
      for (const waiter of batch) waiter.reject(error)
    }

    const collectWaiters = (items: readonly QueuedInput[], target: TurnWaiter[]) => {
      for (const item of items) {
        if (!item.waiter) continue
        target.push(item.waiter)
        item.waiter = undefined
      }
    }

    const resolvePendingInboxWaiters = (inbox: QueuedInput[]) => {
      for (const item of inbox) {
        if (!item.waiter) continue
        const w = item.waiter
        item.waiter = undefined
        w.resolve({ text: '', steps: [] })
      }
    }

    const startKick = (wait: boolean): Promise<AgentTurn> => {
      if (live.running) {
        if (!wait) return Promise.resolve({ text: '', steps: [] })
        return live.running.then(() => live.lastTurn ?? { text: '', steps: [] }).catch((error) => {
          if (/cancelled|AbortError|aborted/i.test(String(error))) {
            return { text: '', steps: [] }
          }
          throw error
        })
      }
      live.abort = new AbortController()
      const activeWaiters: TurnWaiter[] = []
      let result: AgentTurn = { text: '', steps: [] }
      let turnCancelled = false
      let turnError: unknown
      let hasTurnError = false

      /** 回合进行中由 AgentLoop 在步与步之间调用：原子领走 steer（及无 wake 排队时的 inject），不打断回合。 */
      const drainMidTurn = (): ClaimedInput[] => {
        if (live.disposed || live.abort.signal.aborted) return []
        const drained = drainMidTurnItems(live.inbox) as QueuedInput[]
        if (drained.length) {
          collectWaiters(drained, activeWaiters)
          this.emitInbox(id)
        }
        return drained
      }

      const kick = async (): Promise<AgentTurn> => {
        let last: AgentTurn = { text: '', steps: [] }
        let accumulatedSteps: AgentTurn['steps'] = []
        let ranAnyTurn = false
        while (true) {
          let claimed = claim(live.inbox) as QueuedInput[] | undefined
          let promotedSideInput = false
          if (!claimed && ranAnyTurn && !live.abort.signal.aborted && promoteStrandedSideInput(live.inbox)) {
            promotedSideInput = true
            claimed = claim(live.inbox) as QueuedInput[] | undefined
          }
          this.emitInbox(id)
          if (!claimed) {
            if (live.abort.signal.aborted) break
            const queued = await this.queueGoalContinuation(id, live)
            if (!queued) break
            continue
          }
          collectWaiters(claimed, activeWaiters)
          if (!promotedSideInput && !ranAnyTurn) {
            accumulatedSteps = []
          }
          try {
            const inheritedChain =
              (
                [...claimed].reverse().find((item) => Boolean(item.callChain)) as
                  | QueuedInput
                  | undefined
              )?.callChain ?? null
            const activeChain: AgentCallChain = inheritedChain
              ? {
                  chain: inheritedChain.chain.includes(id)
                    ? inheritedChain.chain
                    : [...inheritedChain.chain, id],
                  ...(inheritedChain.automationCause ? { automationCause: inheritedChain.automationCause } : {}),
                }
              : { chain: [id] }
            const claimedLocale =
              [...claimed]
                .reverse()
                .map((item) => normalizePromptLocale(item.locale))
                .find((item): item is PromptLocale => item !== null) ??
              live.lastLocale ??
              currentPromptLocale()
            if (claimedLocale) live.lastLocale = claimedLocale
            const claimedParentTraceId = [...claimed]
              .reverse()
              .map((item) => item.parentTraceId)
              .find((val): val is string => Boolean(val))
            const claimedClientRoute = [...claimed]
              .reverse()
              .map((item) => item.clientRoute)
              .find((val): val is string => Boolean(val))
            const effectiveWsId = live.workspaceId || this.resolveAgentTenant(id, live).workspaceId || ''
            const runLoop = () =>
              this.ctx.agentLoop
                .create(this.resolveLlm(id), id, live.abort.signal)
                .run(claimed, { drainMidTurn })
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
            const turn = await (live.accountId && !currentAccountId()
              ? runWithAccount(live.accountId, runWithWs)
              : runWithWs())
            ranAnyTurn = true
            if (promotedSideInput && accumulatedSteps.length > 0) {
              last = { ...turn, steps: [...accumulatedSteps, ...turn.steps] }
            } else {
              last = turn
            }
            accumulatedSteps = last.steps
            live.lastTurn = last
          } catch (error) {
            if (/cancelled|AbortError|aborted/i.test(String(error))) {
              turnCancelled = true
              break
            }
            turnError = error
            hasTurnError = true
            throw error
          }
          if (last.halt || live.abort.signal.aborted) break
          // If another explicit wake is already queued, settle the just-finished turn's waiters
          // so each waiting caller gets its own turn result instead of waiting for later callers' turns.
          if (live.inbox.some((item) => item.kind === 'wake')) {
            settleWaitersResolve(activeWaiters, last)
            accumulatedSteps = []
          }
        }
        return last
      }

      const running = kick()
        .then((turn) => {
          result = turn
        })
        .finally(() => {
          live.lastActiveAt = Date.now()
          if (live.running === running) {
            live.running = undefined
            this.notifyWorkspaceAgentsChanged()
            this.reportWorking(id, false)
            if (live.disposed || this.lives.get(id) !== live) {
              live.restartWhenIdle = false
              resolvePendingInboxWaiters(live.inbox)
              live.inbox.length = 0
            } else {
              const shouldRestart = live.restartWhenIdle
              live.restartWhenIdle = false
              if (shouldRestart && live.inbox.some((item) => item.kind === 'wake')) {
                startKick(false)
              } else if (!live.abort.signal.aborted && promoteStrandedSideInput(live.inbox)) {
                // 回合尾声才到的 steer / inject 没人在步间领走：升级成 wake 立刻续跑，避免卡在 inbox 或阻断 Goal 续跑。
                this.emitInbox(id)
                startKick(false)
              } else if (shouldRestart && !live.abort.signal.aborted && live.inbox.length > 0) {
                // 原 wake 被删/改写但仍有残留排队项时，把首项升级为 wake 续跑，避免队列搁浅。
                live.inbox[0]!.kind = 'wake'
                this.emitInbox(id)
                startKick(false)
              } else if (live.inbox.length === 0 && this.lives.size > maxLiveAgents()) {
                this.trimIdleToCapacity(maxLiveAgents())
              }
            }
          }
          if (hasTurnError) {
            settleWaitersReject(activeWaiters, turnError)
          } else if (turnCancelled) {
            settleWaitersResolve(activeWaiters, { text: '', steps: [] })
          } else {
            settleWaitersResolve(activeWaiters, result)
          }
        })
      live.running = running
      this.notifyWorkspaceAgentsChanged()
      this.reportWorking(id, true, 0)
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

    const queueSideInput = (kind: 'inject' | 'steer', text: string, opts?: AgentSendOptions): QueuedInput | null => {
      if (live.disposed) return null
      this.touchLive(id, live)
      const trimmed = text.trim()
      const images = sanitizeImages(opts?.images)
      if (!trimmed && !images?.length) return null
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
      const item: QueuedInput = {
        kind,
        text: trimmed || '（图片）',
        id: nextInboxId(),
        ...(extraTools.length ? { extraTools } : {}),
        ...(opts?.sender ? { sender: opts.sender } : {}),
        ...(images ? { images } : {}),
        ...(opts?.liveContext ? { liveContext: opts.liveContext } : {}),
        ...(resolvedLocale ? { locale: resolvedLocale } : {}),
        ...(parentTraceId ? { parentTraceId } : {}),
        ...(clientRoute ? { clientRoute } : {}),
      }
      pushInboxItem(live, item)
      this.emitInbox(id)
      return item
    }

    const handle: AgentHandle = {
      agentId: id,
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
        if (/^\/clear$/i.test(trimmed) || /^\/compact$/i.test(trimmed)) {
          const isClear = /^\/clear$/i.test(trimmed)
          const currentRecord = await this.ctx.sessions.get(id)
          const compactText = isClear ? '' : buildAcpCompactSummary(currentRecord?.events ?? [])
          await this.ctx.sessions.append(id, { type: 'user/message', text: trimmed, kind: 'wake' })
          await this.ctx.sessions.append(id, { type: 'system/compact', text: compactText })
          const resetPatch = buildResetAcpRemoteSessionPatch(currentRecord?.config)
          if (resetPatch) {
            await this.ctx.sessions.patchConfig(id, resetPatch)
          }
          const acpRuntime =
            typeof this.ctx.get === 'function'
              ? (this.ctx.get('acpRuntime' as never) as { disposeSession?: (agentId: string) => boolean } | undefined)
              : undefined
          acpRuntime?.disposeSession?.(id)
          return { text: isClear ? '已清空上下文。' : '已压缩上下文。', steps: [] }
        }
        if (live.disposed) throw new Error(`agent disposed: ${id}`)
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
        const adapter = this.resolveAdapter(id)
        if (adapter.capabilities.ownsExternalQueue) {
          return await adapter.dispatch(id, {
            text: trimmed || '（图片）',
            kind: 'wake',
            wait,
            ...(extraTools.length ? { extraTools } : {}),
            ...(opts?.sender ? { sender: opts.sender } : {}),
            ...(images ? { images } : {}),
            ...(opts?.liveContext ? { liveContext: opts.liveContext } : {}),
            ...(opts?.locale ? { locale: opts.locale } : {}),
            ...(parentTraceId ? { parentTraceId } : {}),
            ...(clientRoute ? { clientRoute } : {}),
          })
        }
        const activeCallChain = currentAgentCallChain()
        const resolvedLocale =
          normalizePromptLocale(opts?.locale) ??
          normalizePromptLocale((opts?.liveContext as ({ locale?: string | null } | undefined))?.locale) ??
          currentPromptLocale()
        if (resolvedLocale) live.lastLocale = resolvedLocale
        let waiter: TurnWaiter | undefined
        let turnPromise: Promise<AgentTurn> | undefined
        if (wait) {
          turnPromise = new Promise<AgentTurn>((resolve, reject) => {
            waiter = { resolve, reject }
          })
        }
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
          ...(waiter ? { waiter } : {}),
        }

        // Cursor 同款：忙碌且已有 wake 排队时，再发送 → inject（并入该 wake 的下一回合）
        if (live.running && live.inbox.some((item) => item.kind === 'wake')) {
          pushInboxItem(live, { kind: 'inject', ...entry })
          live.restartWhenIdle = true
          this.emitInbox(id)
          return turnPromise ?? { text: '', steps: [] }
        }

        pushInboxItem(live, { kind: 'wake', ...entry })
        this.emitInbox(id)

        if (live.running) {
          live.restartWhenIdle = true
          return turnPromise ?? { text: '', steps: [] }
        }
        void startKick(false)
        return turnPromise ?? { text: '', steps: [] }
      },
      inject: (text: string, opts?: AgentSendOptions) => {
        const adapter = this.resolveAdapter(id)
        if (adapter.capabilities.ownsExternalQueue) {
          const trimmed = text.trim()
          const images = sanitizeImages(opts?.images)
          if (!trimmed && !images?.length) return
          void adapter
            .dispatch(id, {
              text: trimmed || '（图片）',
              kind: 'inject',
              wait: false,
              ...(opts?.sender ? { sender: opts.sender } : {}),
              ...(images ? { images } : {}),
            })
            .catch(() => undefined)
          return
        }
        queueSideInput('inject', text, opts)
      },
      steer: (text: string, opts?: AgentSendOptions) => {
        if (live.disposed) return
        const adapter = this.resolveAdapter(id)
        if (adapter.capabilities.ownsExternalQueue) {
          const trimmed = text.trim()
          const images = sanitizeImages(opts?.images)
          if (!trimmed && !images?.length) return
          const payload: RuntimeDispatchInput = {
            text: trimmed || '（图片）',
            kind: 'steer',
            wait: false,
            ...(opts?.sender ? { sender: opts.sender } : {}),
            ...(images ? { images } : {}),
          }
          void Promise.resolve(adapter.steer ? adapter.steer(id, payload) : adapter.dispatch(id, payload)).catch(
            () => undefined,
          )
          return
        }
        // 空闲（或刚好收尾）时没有步间可插：退化成普通 send，不让 steer 搁浅。
        if (!live.running) {
          void handle.send(text, { ...opts, wait: false }).catch(() => undefined)
          return
        }
        const item = queueSideInput('steer', text, opts)
        if (!item) return
        // 不支持步间 drainMidTurn 钩子的 runtime：走 steerInbox 立即置顶为 wake 并 flush，避免在回合中途静默卡死。
        if (!adapter.capabilities.supportsMidTurnSteer) {
          this.steerInbox(id, item.id)
        } else {
          this.refreshUncachedAdapterAndFlushIfNonSteerable(id, live, item.id)
        }
      },
      flush: async (opts?: { wait?: boolean }) => {
        const wait = opts?.wait !== false
        if (live.disposed) return { flushed: false }
        if (live.flushing) {
          if (wait) {
            await live.flushing.catch(() => undefined)
            if (live.running) {
              await live.running.catch(() => undefined)
            }
          }
          return { flushed: false }
        }
        if (live.inbox.length === 0) return { flushed: false }
        const adapter = this.resolveAdapter(id)
        if (adapter.capabilities.ownsExternalQueue) {
          const drained = live.inbox.splice(0, live.inbox.length)
          this.emitInbox(id)
          let lastResult: AgentTurn = { text: '', steps: [] }
          for (const item of drained) {
            try {
              const turn = await adapter.dispatch(id, {
                text: item.text,
                kind: item.kind,
                wait: wait || Boolean(item.waiter),
                ...(item.sender ? { sender: item.sender } : {}),
                ...(item.images ? { images: item.images } : {}),
              })
              lastResult = turn
              item.waiter?.resolve(turn)
            } catch (error) {
              item.waiter?.reject(error)
            }
          }
          void lastResult
          return { flushed: drained.length > 0 }
        }
        // claim 需要 wake；只剩 inject / steer 时把最早一条升级为 wake，空回车才不会无声无息。
        if (!live.inbox.some((item) => item.kind === 'wake')) {
          live.inbox[0]!.kind = 'wake'
          this.emitInbox(id)
        }
        // Clear restartWhenIdle before aborting so the previous turn's .finally()
        // cannot race to start a turn before flush() calls startKick(wait).
        live.restartWhenIdle = false
        let kicked: Promise<AgentTurn> | undefined
        const runFlush = (async () => {
          live.abort.abort()
          if (live.running) {
            await live.running.catch(() => undefined)
          }
          if (live.disposed || live.inbox.length === 0) return { flushed: false }
          if (!live.inbox.some((item) => item.kind === 'wake')) {
            live.inbox[0]!.kind = 'wake'
            this.emitInbox(id)
          }
          kicked = startKick(wait)
          return { flushed: true }
        })()
        const flushToken = runFlush.then(
          () => undefined,
          () => undefined,
        )
        live.flushing = flushToken
        let result: { flushed: boolean }
        try {
          result = await runFlush
        } finally {
          if (live.flushing === flushToken) live.flushing = undefined
        }
        if (wait && kicked) {
          await kicked
        }
        return result
      },
      cancel: () => {
        live.restartWhenIdle = false
        resolvePendingInboxWaiters(live.inbox)
        live.abort.abort()
        const adapter = this.resolveAdapter(id)
        if (adapter.capabilities.ownsExternalQueue) {
          try {
            const res = adapter.cancel(id)
            if (res && typeof res.catch === 'function') {
              void res.catch(() => undefined)
            }
          } catch {
            /* isolate external runtime cancel errors */
          }
        }
      },
      dispose: () => {
        const wasDisposed = Boolean(live.disposed)
        live.disposed = true
        live.restartWhenIdle = false
        resolvePendingInboxWaiters(live.inbox)
        live.inbox.length = 0
        live.abort.abort()
        if (this.lives.get(id) === live) this.lives.delete(id)
        this.notifyWorkspaceAgentsChanged()
        this.ctx.emit('agent/inbox', { agentId: id, inbox: [] })
        if (!wasDisposed) this.ctx.emit('agent/disposed', { agentId: id })
      },
    }
    live.handle = handle
    this.lives.set(id, live)
    return handle
  }

  get(agentId: string) {
    return this.lives.get(agentId)?.handle
  }

  async controlGoal(agentId: string, action: 'pause' | 'resume' | 'clear') {
    if (!(await this.ctx.sessions.get(agentId))) throw new Error(`unknown session: ${agentId}`)
    await this.create(agentId)
    if (action === 'pause' || action === 'clear') {
      const live = this.lives.get(agentId)
      if (live) live.restartWhenIdle = false
      this.get(agentId)?.cancel()
    }
    const text = await this.applyGoalSlash(agentId, { kind: action })
    if (text === 'run' && action === 'resume') {
      const live = this.lives.get(agentId)
      if (live?.running) {
        live.abort.abort()
        live.restartWhenIdle = true
      }
      const goal = this.peekGoal(agentId)
      if (goal) void this.get(agentId)?.send(continuationPrompt(goal), { wait: false }).catch(() => undefined)
    }
    return {
      ok: true as const,
      goal: this.peekGoal(agentId) ?? null,
      text: text === 'run' ? '已继续 Goal' : text,
    }
  }

  private peekGoal(agentId: string): SessionGoal | undefined {
    return goalFromConfig(this.ctx.sessions.peek(agentId)?.config?.goal)
  }

  private async applyGoalSlash(agentId: string, slash: GoalSlash): Promise<'run' | string> {
    const existing = this.peekGoal(agentId)
    if (slash.kind === 'start') {
      await this.ctx.sessions.patchConfig(agentId, {
        goal: { id: newGoalId(), objective: slash.objective, status: 'pursuing', turns: 0 },
      })
      return 'run'
    }
    if (slash.kind === 'resume') {
      if (!existing) return '没有可恢复的 Goal。用 /goal <目标> 开始。'
      if (existing.status === 'achieved') return '当前 Goal 已完成。用 /goal <目标> 开新的。'
      await this.ctx.sessions.patchConfig(agentId, { goal: { ...existing, status: 'pursuing' } })
      return 'run'
    }
    if (slash.kind === 'pause') {
      if (!existing || existing.status !== 'pursuing') return '没有正在推进的 Goal。'
      await this.ctx.sessions.patchConfig(agentId, { goal: { ...existing, status: 'paused' } })
      return `已暂停 Goal：${existing.objective}`
    }
    if (slash.kind === 'clear') {
      await this.ctx.sessions.patchConfig(agentId, { goal: null })
      return existing ? `已清除 Goal：${existing.objective}` : '当前没有 Goal。'
    }
    if (!existing) return '当前没有 Goal。输入 /goal <目标> 开始，会一直做到完成。'
    return `Goal ${existing.status} · ${existing.objective}${existing.summary ? ` · ${existing.summary}` : ''} · goal_id=${existing.id}`
  }

  private async queueGoalContinuation(agentId: string, live: LiveAgent) {
    const goal = this.peekGoal(agentId)
    const decision = decideGoalContinuation({
      goal,
      aborted: live.abort.signal.aborted,
      inboxLength: live.inbox.length,
    })
    if (decision === 'budget' && goal) {
      await this.ctx.sessions.patchConfig(agentId, {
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
    await this.ctx.sessions.patchConfig(agentId, { goal: { ...goal, turns: goal.turns + 1 } })
    live.inbox.push({
      kind: 'wake',
      text: continuationPrompt(goal),
      id: nextInboxId(),
      ...(live.lastLocale ? { locale: live.lastLocale } : {}),
    })
    this.emitInbox(agentId)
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
    const isDataUrl =
      /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i.test(url) && url.length <= 8 * 1024 * 1024
    if (!isDataUrl && !isVisionArtifactUrl(url)) continue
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

/**
 * 领走一条 wake + 当前所有 inject / steer，保持入队时间顺序（不再把后到的 inject 倒插到 wake 前面）。
 * 其余 wake 留在队列里等下一回合。
 */
function claim(inbox: ClaimedInput[]): ClaimedInput[] | undefined {
  const wakeAt = inbox.findIndex((item) => item.kind === 'wake')
  if (wakeAt < 0) return undefined
  const all = inbox.splice(0)
  const taken: ClaimedInput[] = []
  for (const [index, item] of all.entries()) {
    if (index === wakeAt || item.kind !== 'wake') taken.push(item)
    else inbox.push(item)
  }
  return taken
}

/**
 * 回合中途领走：steer 一律领；inject 只在没有排队 wake 时领
 * （有 wake 排队时 inject 是并入那条 wake 的下一回合，不能被抢走）。保持入队顺序。
 */
function drainMidTurnItems(inbox: ClaimedInput[]): ClaimedInput[] {
  const hasWake = inbox.some((item) => item.kind === 'wake')
  const drained: ClaimedInput[] = []
  const keep: ClaimedInput[] = []
  for (const item of inbox) {
    if (item.kind === 'steer' || (item.kind === 'inject' && !hasWake)) drained.push(item)
    else keep.push(item)
  }
  if (!drained.length) return drained
  inbox.splice(0, inbox.length, ...keep)
  return drained
}

/** 回合收尾时队列里没有 wake 却还有 steer / inject：优先把最早一条 steer（否则最早一条 inject）升级为 wake，避免搁浅或卡死 Goal 续跑。 */
function promoteStrandedSideInput(inbox: ClaimedInput[]): boolean {
  if (inbox.some((item) => item.kind === 'wake')) return false
  const target = inbox.find((item) => item.kind === 'steer') ?? inbox.find((item) => item.kind === 'inject')
  if (!target) return false
  target.kind = 'wake'
  return true
}

declare module 'cordis' {
  interface Events {
    'agent/disposed'(payload: { agentId: string }): void
  }
}

export const name = 'agents'
export const inject = ['agentLoop', 'sessions', 'tools']

export function apply(ctx: Context) {
  const run = () => {
    const agents = new AgentsService(ctx)
    if (!ctx.get('engineCoordinator' as never)) {
      new AgentEngineCoordinator(ctx)
    }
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
  const agentId = currentAgentId()
  if (!agentId) throw new Error('goal tools need an active session')
  const goal = goalFromConfig(ctx.sessions.peek(agentId)?.config?.goal)
  if (!goal) throw new Error('no active goal')
  const goalId = String(args.goal_id ?? '').trim()
  if (goalId !== goal.id) throw new Error('stale goal_id')
  if (goal.status !== 'pursuing') throw new Error(`goal is ${goal.status}`)
  const summary = String(args.summary ?? '').trim().slice(0, 4000)
  if (status === 'achieved' && !summary) throw new Error('goal_complete needs summary evidence')
  await ctx.sessions.patchConfig(agentId, { goal: { ...goal, status, ...(summary ? { summary } : {}) } })
  return { ok: true, status, goal_id: goal.id }
}
