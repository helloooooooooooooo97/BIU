import { Service, type Context } from 'cordis'
import { bindObservability, getObservabilityPort, getRealtimePort } from '@biu/host-runtime/ports'
import type { CollectionListPageQuery } from '@biu/type-file-system'
import type { AgentHandle, AgentSendOptions, AgentTurn } from '@biu/types/agent-loop'
import {
  SESSION_FORMAT_VERSION,
  mergeSessionConfig,
  normalizeSessionConfig,
  type MessageSender,
  type SessionConfig,
  type SessionEvent,
  type SessionEventBody,
  type SessionMascot,
  type SessionProject,
  type SessionRecord,
  type SessionSummary,
} from '@biu/types/session'
import { deriveMessages } from './derive-messages.ts'
import type { RebuildHealedEventsOptions } from './session-heal.ts'
import { sessionsCollection } from './sessions-collection.ts'
import type { InputComposition } from './service/context-budget.ts'
import { SessionEventPipeline } from './service/event-pipeline.ts'
import type {
  SessionAgentsHandle,
  SessionCacheStats,
  SessionConfigPatch,
  SessionEventsSlice,
  SessionViewAccessFn,
} from './service/record-helpers.ts'
import { SessionCacheStore } from './service/session-cache.ts'
import { SessionLifecycleController } from './service/session-lifecycle.ts'
import { SessionMaintenanceController } from './service/session-maintenance.ts'
import { SessionVisibilityController } from './service/workspace-visibility.ts'

export type { SessionEvent, SessionEventBody, SessionProject, SessionRecord, SessionMascot, SessionConfig }
export { SESSION_FORMAT_VERSION, normalizeSessionConfig, mergeSessionConfig, deriveMessages }
export {
  findOpenTurnStep,
  healInterruptedTurnBodies,
  rebuildHealedEvents,
  type RebuildHealedEventsOptions,
} from './session-heal.ts'
export {
  applyContextBudget,
  estimateTokens,
  hasDefaultSessionTitle,
  statInputComposition,
  type InputComposition,
} from './service/context-budget.ts'
export {
  computeSessionActivityState,
  isErrorTurnEndReason,
  sessionsCollection,
  TITLE_FROM_USER_PROMPT,
  TITLE_FROM_USER_PROMPT_EN,
  titlePromptForLocale,
  type SessionActivityState,
} from './sessions-collection.ts'
export { lastUsageBeforeCompact, retrieveHistory } from './session-compact.ts'
export { liftToolImages, MAX_TOOL_IMAGES } from './tool-images.ts'

export interface SessionLastTurnEnd {
  endedAt: number
  reason?: string
}

const MAX_LAST_TURN_END_ENTRIES = 2000

/**
 * Derive the latest completed `turn/end` timestamp & reason from a session's event list.
 * Returns `undefined` if a newer `turn/start` is open or no `turn/end` exists.
 */
export function extractLastTurnEnd(events: readonly SessionEvent[]): SessionLastTurnEnd | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (!ev) continue
    if (ev.type === 'turn/start') return undefined
    if (ev.type === 'turn/end') {
      const endedAt = typeof ev.ts === 'number' && Number.isFinite(ev.ts) && ev.ts > 0 ? ev.ts : 0
      if (endedAt <= 0) return undefined
      const reason = typeof ev.reason === 'string' && ev.reason.trim() ? ev.reason.trim() : undefined
      return reason ? { endedAt, reason } : { endedAt }
    }
  }
  return undefined
}

export class SessionsService extends Service {
  private disposed = false
  private agents?: SessionAgentsHandle
  private agentFactory: ((id: string) => Promise<AgentHandle> | AgentHandle) | null = null
  private readonly externalBusyProviders = new Set<(agentId: string) => boolean>()
  private readonly lastTurnEndByAgent = new Map<string, SessionLastTurnEnd | null>()

  private readonly visibility: SessionVisibilityController
  private readonly cacheStore: SessionCacheStore
  private readonly eventPipeline: SessionEventPipeline
  private readonly maintenance: SessionMaintenanceController
  private readonly lifecycle: SessionLifecycleController

  /** 视图授权能不能看见这条会话。由数据库在启动时接上。 */
  get viewAccess(): SessionViewAccessFn {
    return this.visibility.viewAccess
  }

  set viewAccess(fn: SessionViewAccessFn) {
    this.visibility.viewAccess = fn
  }

  constructor(ctx: Context) {
    super(ctx, 'sessions')
    this.visibility = new SessionVisibilityController(ctx)
    this.cacheStore = new SessionCacheStore({
      getSummaryScope: () => this.visibility.summaryCacheScopeKey(),
      isPinned: (id) => this.eventPipeline.hasPersistTimer(id) || this.isAgentBusy(id),
    })
    this.eventPipeline = new SessionEventPipeline(ctx, this.cacheStore, {
      isDisposed: () => this.disposed,
      runWithObs: (label, fn) => this.runWithObs(label, fn),
      require: (id) => this.require(id),
      persist: (record) => this.lifecycle.persist(record),
    })
    this.maintenance = new SessionMaintenanceController(ctx, {
      isDisposed: () => this.disposed,
      isActive: (id) =>
        this.cacheStore.has(id) || this.eventPipeline.hasPersistTimer(id) || this.isAgentBusy(id),
      runWithObs: (label, fn) => this.runWithObs(label, fn),
      listIds: () => this.list(),
      peek: (id) => this.peek(id),
      get: (id) => this.get(id),
      require: (id) => this.require(id),
      rename: (id, title) => this.rename(id, title),
      evictDerived: (id) => this.evictDerivedCaches(id),
      setCacheWithBytes: (id, record, bytes) => this.cacheStore.set(id, record, bytes),
      saveRecord: (record) => this.eventPipeline.saveRecord(record),
      persist: (record) => this.lifecycle.persist(record),
    })
    this.lifecycle = new SessionLifecycleController(ctx, {
      cacheStore: this.cacheStore,
      eventPipeline: this.eventPipeline,
      visibility: this.visibility,
      healOpenTurnsOnLoad: (record) => this.maintenance.healOpenTurnsOnLoad(record),
    })

    ctx.inject(['agents'], (inner) => {
      const next = inner.agents as SessionAgentsHandle
      this.agents = next
      return () => {
        if (this.agents === next) this.agents = undefined
      }
    })
    ctx.sessionStore?.setWorkspaceFilterResolver?.(() => this.visibility.workspaceSummaryFilter())
    ctx.effect(() => {
      ctx.sessionStore?.setWorkspaceFilterResolver?.(() => this.visibility.workspaceSummaryFilter())
      const offStatus = ctx.on('agent/status', (payload) => {
        if (payload?.status === 'idle') this.cacheStore.evict(payload.agentId)
      })
      const offAgentEvent = ctx.on('agent/event', (payload) => {
        if (!payload?.agentId || !payload.event) return
        this.recordTurnEvent(payload.agentId, payload.event)
      })
      const rt = getRealtimePort(ctx)
      const offRealtimeInvalidate =
        rt?.isDistributed === true
          ? rt.subscribe<{ agentId?: string }>('biu:agents:invalidate', (msg) => {
              if (msg.originNodeId && msg.originNodeId === rt.nodeId) return
              const aid = typeof msg.payload?.agentId === 'string' ? msg.payload.agentId.trim() : ''
              if (aid) this.invalidateCache(aid)
            })
          : null
      return () => {
        this.disposed = true
        offStatus()
        offAgentEvent()
        offRealtimeInvalidate?.()
        this.eventPipeline.flushAndDisposeTimers()
        ctx.sessionStore?.setWorkspaceFilterResolver?.(null)
      }
    }, 'sessions.persist-timers')
    ctx.inject(['database'], (inner) => {
      inner.database.register(
        sessionsCollection({
          listSummaries: () => this.listSummaries(),
          listPage: (query) => this.listPage(query),
          peekSummary: (id) => this.peekSummary(id),
          peekSummaryAsync: (id) => this.peekSummaryAsync(id),
          rename: (id, title) => this.rename(id, title),
          patchConfig: (id, patch) => this.patchConfig(id, patch),
          delete: (id) => this.delete(id),
          create: (opts) => this.create(opts?.id, opts),
          require: (id) => this.require(id),
          setProject: (id, project) => this.setProject(id, project),
          isBusy: (id) => this.isAgentBusy(id),
          waitingApprovals: (id) => {
            const approvals =
              typeof this.ctx.get === 'function'
                ? (this.ctx.get('approvals' as never) as
                    | { pendingCountsByAgent?: () => Record<string, number> }
                    | undefined)
                : undefined
            return Number(approvals?.pendingCountsByAgent?.()[id] ?? 0)
          },
          getLastTurnEnd: (id) => this.getLastTurnEnd(id),
          inboxPending: (id) => Number(this.agents?.inboxPending(id) ?? 0),
          suggestTitle: (id, messages, locale) => this.suggestTitleFromUserMessages(id, messages, locale),
          sendMessage: (id, text, opts) => this.sendMessage(id, text, opts),
          fork: (id) => this.fork(id),
          cancel: (id) => {
            const wasBusy = Boolean(this.agents?.isBusy(id))
            this.agents?.get?.(id)?.cancel()
            return wasBusy
          },
        }),
      )
    })
    bindObservability(ctx, 'sessions.observability', (obs) => [
      obs.registerGauge('sessions', () => this.cacheStore.getGaugeSnapshot(this.eventPipeline.persistTimerCount)),
      obs.registerCacheStat('sessions.cache', () => this.getCacheStats()),
      obs.registerCacheStat('sessions.summaryCache', () => this.getSummaryCacheStats()),
    ])
  }

  private evictDerivedCaches(id: string) {
    this.cacheStore.evictDerived(id)
  }

  private deleteCache(id: string) {
    this.cacheStore.delete(id)
  }

  registerExternalBusyProvider(provider: (agentId: string) => boolean): () => void {
    this.externalBusyProviders.add(provider)
    return () => {
      this.externalBusyProviders.delete(provider)
    }
  }

  isExternalBusy(agentId: string): boolean {
    for (const provider of this.externalBusyProviders) {
      try {
        if (provider(agentId)) return true
      } catch {
        /* isolate external busy provider errors */
      }
    }
    return false
  }

  private isAgentBusy(agentId: string): boolean {
    return Boolean(this.agents?.isBusy?.(agentId)) || this.isExternalBusy(agentId)
  }

  private setLastTurnEnd(id: string, value: SessionLastTurnEnd | null): void {
    if (!id) return
    if (this.lastTurnEndByAgent.has(id)) {
      this.lastTurnEndByAgent.delete(id)
    } else if (this.lastTurnEndByAgent.size >= MAX_LAST_TURN_END_ENTRIES) {
      const oldest = this.lastTurnEndByAgent.keys().next().value
      if (oldest !== undefined) this.lastTurnEndByAgent.delete(oldest)
    }
    this.lastTurnEndByAgent.set(id, value)
  }

  private recordTurnEvent(id: string, event: SessionEvent): void {
    if (event.type === 'turn/start') {
      this.setLastTurnEnd(id, null)
      return
    }
    if (event.type === 'turn/end') {
      const endedAt =
        typeof event.ts === 'number' && Number.isFinite(event.ts) && event.ts > 0
          ? event.ts
          : Date.now()
      const reason =
        typeof event.reason === 'string' && event.reason.trim() ? event.reason.trim() : undefined
      this.setLastTurnEnd(id, reason ? { endedAt, reason } : { endedAt })
    }
  }

  private syncLastTurnEndFromRecord(record: SessionRecord | undefined): void {
    if (!record) return
    this.setLastTurnEnd(record.id, extractLastTurnEnd(record.events) ?? null)
  }

  getLastTurnEnd(id: string): SessionLastTurnEnd | undefined {
    if (!id || this.isAgentBusy(id)) return undefined
    if (this.lastTurnEndByAgent.has(id)) {
      const hit = this.lastTurnEndByAgent.get(id)
      return hit ? { ...hit } : undefined
    }
    const cached = this.cacheStore.peek(id)
    if (cached) {
      const derived = extractLastTurnEnd(cached.events)
      return derived ? { ...derived } : undefined
    }
    return undefined
  }

  invalidateCache(id: string) {
    if (!id) return
    if (this.eventPipeline.hasPersistTimer(id) || this.isAgentBusy(id)) return
    this.lastTurnEndByAgent.delete(id)
    this.deleteCache(id)
  }

  private runWithObs<T>(label: string, fn: () => T): T {
    const obs = getObservabilityPort(this.ctx)
    return obs?.runWithObsContext ? obs.runWithObsContext(label, fn) : fn()
  }

  create(id?: string, opts?: { title?: string; config?: SessionConfig; locale?: string }) {
    return this.lifecycle.create(id, opts)
  }

  ensureDefaultSession() {
    return this.lifecycle.ensureDefaultSession()
  }

  getCacheStats(): SessionCacheStats {
    return this.cacheStore.getCacheStats()
  }

  getSummaryCacheStats(): SessionCacheStats {
    return this.cacheStore.getSummaryCacheStats()
  }

  peek(id: string) {
    return this.cacheStore.peek(id)
  }

  async get(id: string) {
    const record = await this.lifecycle.get(id)
    if (record && !this.lastTurnEndByAgent.has(id)) {
      this.syncLastTurnEndFromRecord(record)
    }
    return record
  }

  getEvent(id: string, seq: number): Promise<SessionEvent | undefined> {
    return this.lifecycle.getEvent(id, seq)
  }

  getEventsAfter(id: string, afterSeq: number): Promise<SessionEventsSlice | undefined> {
    return this.lifecycle.getEventsAfter(id, afterSeq)
  }

  async replace(record: SessionRecord) {
    const replaced = await this.lifecycle.replace(record)
    this.syncLastTurnEndFromRecord(replaced)
    return replaced
  }

  healPersistedLogs() {
    return this.maintenance.healPersistedLogs()
  }

  require(id: string) {
    return this.lifecycle.require(id)
  }

  async sendMessage(id: string, text: string, opts?: { wait?: boolean; sender?: MessageSender }): Promise<AgentTurn> {
    if (!this.agentFactory) throw new Error('agent factory not installed: agents 插件未就绪')
    const handle = await this.agentFactory(id)
    return handle.send(text, opts as AgentSendOptions | undefined)
  }

  installAgentFactory(factory: (id: string) => Promise<AgentHandle> | AgentHandle): void {
    this.agentFactory = factory
  }

  private getAgentLoop():
    | {
        disposeAcpSession?: (id: string) => void
        setAcpConfigOption?: (id: string, configId: string, value: string) => Promise<boolean>
        setAcpModel?: (id: string, modelId: string) => Promise<boolean>
      }
    | undefined {
    // sessions 是 agentLoop 的上游依赖，不能在 inject 中声明 agentLoop；
    // 必须通过 ctx.get('agentLoop') 安全获取，否则 Cordis 4 会抛出
    // `cannot get property "agentLoop" without inject`。
    return typeof this.ctx.get === 'function'
      ? (this.ctx.get('agentLoop' as never) as
          | {
              disposeAcpSession?: (id: string) => void
              setAcpConfigOption?: (id: string, configId: string, value: string) => Promise<boolean>
              setAcpModel?: (id: string, modelId: string) => Promise<boolean>
            }
          | undefined)
      : undefined
  }

  async patchConfig(id: string, patch: SessionConfigPatch) {
    const prevAcp = this.cacheStore.peek(id)?.config?.acp
    const updated = await this.lifecycle.patchConfig(id, patch)
    if ('runtime' in patch || 'acp' in patch) {
      const nextAcp = updated.config?.acp
      const runtimeDisabled = updated.config?.runtime !== 'acp'
      const acpCleared = patch.acp === null || !nextAcp
      const commandOrEnvChanged =
        Boolean(prevAcp && nextAcp) &&
        (prevAcp!.command !== nextAcp!.command ||
          JSON.stringify(prevAcp!.args ?? []) !== JSON.stringify(nextAcp!.args ?? []) ||
          JSON.stringify(prevAcp!.env ?? {}) !== JSON.stringify(nextAcp!.env ?? {}))
      const modelChanged = Boolean(prevAcp && nextAcp) && (prevAcp!.model ?? '') !== (nextAcp!.model ?? '')
      const prevOpts = prevAcp?.configOptions ?? {}
      const nextOpts = nextAcp?.configOptions ?? {}
      const changedOptionEntries = Object.entries(nextOpts).filter(([k, v]) => prevOpts[k] !== v)
      const removedOptionKeys = Object.keys(prevOpts).filter((k) => !(k in nextOpts))
      const loop = this.getAgentLoop()
      if (runtimeDisabled || acpCleared || commandOrEnvChanged) {
        loop?.disposeAcpSession?.(id)
      } else if (removedOptionKeys.length > 0) {
        loop?.disposeAcpSession?.(id)
      } else if (changedOptionEntries.length > 0 || (modelChanged && nextAcp?.model)) {
        if (loop) {
          // 配置已落库，活跃 ACP 子进程的 RPC 热切换放到后台队列异步执行，避免阻塞 PATCH HTTP 响应；
          // AcpSessionPool.acquire 会在下一次发消息前自动等待同 agentId 挂起的同步完成。
          const syncTasks: Array<Promise<boolean> | undefined> = []
          for (const [k, v] of changedOptionEntries) {
            syncTasks.push(loop.setAcpConfigOption?.(id, k, v))
          }
          if (modelChanged && nextAcp?.model) {
            syncTasks.push(loop.setAcpModel?.(id, nextAcp.model))
          }
          void Promise.all(syncTasks)
            .then((results) => {
              if (results.some((ok) => ok === false)) {
                loop.disposeAcpSession?.(id)
              }
            })
            .catch(() => {
              loop.disposeAcpSession?.(id)
            })
        }
      } else if (modelChanged) {
        loop?.disposeAcpSession?.(id)
      }
    }
    return updated
  }

  rename(id: string, title: string) {
    return this.lifecycle.patchConfig(id, { title })
  }

  autoRenameOnFirstReply(id: string, locale?: string | null): Promise<string | null> {
    return this.maintenance.autoRenameOnFirstReply(id, locale)
  }

  suggestTitleFromUserMessages(id: string, messages: Array<{ text: string; ts: number }>, locale?: string | null) {
    return this.maintenance.suggestTitleFromUserMessages(id, messages, locale)
  }

  async append(id: string, body: SessionEventBody) {
    const stored = await this.eventPipeline.append(id, body)
    this.recordTurnEvent(id, stored)
    return stored
  }

  async appendBatch(id: string, bodies: readonly SessionEventBody[]): Promise<SessionEvent[]> {
    const stored = await this.eventPipeline.appendBatch(id, bodies)
    for (const ev of stored) {
      this.recordTurnEvent(id, ev)
    }
    return stored
  }

  deriveMessages(id: string) {
    return this.cacheStore.deriveMessages(id)
  }

  llmImagesBlocked(id: string) {
    const config = this.cacheStore.peek(id)?.config
    return config?.skipLlmImages === true || Boolean(config?.omitImageSeqs?.length)
  }

  quarantineLlmImages(id: string, seqs: number[] = []) {
    return this.lifecycle.quarantineLlmImages(id, seqs)
  }

  allowLlmImages(id: string) {
    return this.lifecycle.allowLlmImages(id)
  }

  healOpenLog(id: string, opts?: RebuildHealedEventsOptions) {
    return this.maintenance.healOpenLog(id, opts)
  }

  statInputComposition(id: string): InputComposition {
    return this.cacheStore.statInputComposition(id)
  }

  fork(sourceId: string, childId?: string, options?: { upToSeq?: number }) {
    return this.lifecycle.fork(sourceId, childId, options)
  }

  setProject(id: string, project: { path: string; create?: boolean } | null) {
    return this.lifecycle.setProject(id, project)
  }

  list() {
    return this.ctx.sessionStore.list()
  }

  inWorkspace(id: string, record?: { id?: unknown }) {
    return this.visibility.inWorkspace(id, record)
  }

  inWorkspaceAsync(id: string, record?: { id?: unknown }): Promise<boolean> {
    return this.visibility.inWorkspaceAsync(id, record)
  }

  peekSummary(id: string): SessionSummary | null {
    return this.lifecycle.peekSummary(id)
  }

  peekSummaryAsync(id: string): Promise<SessionSummary | null> {
    return this.lifecycle.peekSummaryAsync(id)
  }

  listPage(query: CollectionListPageQuery) {
    return this.lifecycle.listPage(query)
  }

  listSummaries(): Promise<SessionSummary[]> {
    return this.lifecycle.listSummaries()
  }

  delete(id: string) {
    this.lastTurnEndByAgent.delete(id)
    this.getAgentLoop()?.disposeAcpSession?.(id)
    return this.lifecycle.delete(id)
  }
}

export const name = 'sessions'
export const inject = ['sessionStore']

export function apply(ctx: Context) {
  const run = () => {
    const sessions = new SessionsService(ctx)
    void sessions.healPersistedLogs().catch(() => undefined)
  }
  const obs = getObservabilityPort(ctx)
  if (obs?.runWithObsContext) obs.runWithObsContext('boot:sessions', run)
  else run()
}
