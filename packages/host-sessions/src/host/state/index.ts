import { Service, type Context } from 'cordis'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import {
  isAgentStateActive,
  isErrorTurnEndReason,
  type AgentEngineSpec,
  type AgentTerminalEngineBinding,
  type AgentWaitingSource,
  type HostAgentState,
  type HostAgentStateSnapshot,
  type SessionConfig,
  type SessionEvent,
} from '@biu/types/session'

const MAX_STATE_ENTRIES = 4096

export interface AgentStateScope {
  accountId?: string
  workspaceId?: string
}

export interface AgentStateSnapshotHints {
  config?: SessionConfig
  events?: readonly SessionEvent[]
  lastTurnEndedAt?: number
  lastTurnEndReason?: string
}

export interface TerminalStateReport {
  working?: boolean
  waiting?: boolean
  step?: number
  exitCode?: number
  /** Atomically clear live terminal binding in the same revision bump (avoids transient idle before error). */
  clearBinding?: boolean
  scope?: AgentStateScope
}

interface AgentStateEntry {
  revision: number
  nativeAcpWorking: boolean
  terminalWorking: boolean
  step?: number
  approvalWaitingCount: number
  ptyWaiting: boolean
  terminalErrorReason?: string
  lastTurnEndedAt?: number
  lastTurnEndReason?: string
  lastCompletedRevision?: number
  pendingCompletedMark: boolean
  errorCleared: boolean
  terminalBinding?: AgentTerminalEngineBinding
  cachedConfig?: SessionConfig
  hydratedTurnEnd: boolean
  lastEmittedKey?: string
  updatedAt: number
}

interface ApprovalsPort {
  pendingCountForAgent?: (agentId: string, scope?: AgentStateScope) => number
  pendingCountsByAgent?: () => Record<string, number>
  onNotify?: (fn: (payload: { agentId?: string; accountId?: string; workspaceId?: string }) => void) => () => void
  onResolved?: (
    fn: (payload: { agentId?: string; accountId?: string; workspaceId?: string; count?: number }) => void,
  ) => () => void
}

interface SessionsLookup {
  peek?: (id: string) => { config?: SessionConfig; events?: readonly SessionEvent[] } | undefined
  peekSummary?: (id: string) => { config?: SessionConfig } | null | undefined
}

function extractLastTurnEndFromEvents(
  events: readonly SessionEvent[] | undefined,
): { endedAt: number; reason?: string } | undefined {
  if (!events?.length) return undefined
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

function deriveEngineSpec(
  config: SessionConfig | undefined,
  terminalBinding: AgentTerminalEngineBinding | undefined,
): AgentEngineSpec {
  if (terminalBinding) {
    return {
      kind: 'terminal-cli',
      ...(config?.provider ? { provider: config.provider } : {}),
      ...(config?.model ? { model: config.model } : {}),
      ...(config?.acp ? { acp: { ...config.acp } } : {}),
      terminal: { ...terminalBinding },
    }
  }
  if (config?.runtime === 'acp' && config.acp?.command?.trim()) {
    return {
      kind: 'acp',
      acp: { ...config.acp },
    }
  }
  return {
    kind: 'native',
    ...(config?.provider ? { provider: config.provider } : {}),
    ...(config?.model ? { model: config.model } : {}),
  }
}

function snapshotContentKey(snapshot: HostAgentStateSnapshot): string {
  return JSON.stringify({
    state: snapshot.state,
    step: snapshot.step ?? null,
    waitingCount: snapshot.waitingCount ?? null,
    waitingSource: snapshot.waitingSource ?? null,
    errorReason: snapshot.errorReason ?? null,
    lastTurnEndedAt: snapshot.lastTurnEndedAt ?? null,
    lastTurnEndReason: snapshot.lastTurnEndReason ?? null,
    lastCompletedRevision: snapshot.lastCompletedRevision ?? null,
    engine: snapshot.engine,
  })
}

/**
 * Single Host-authoritative 4-state machine (`waiting > working > error > idle`)
 * with per-agent strictly monotonic `revision` and authoritative `engine` spec.
 */
export class AgentStateService extends Service {
  private readonly entries = new Map<string, AgentStateEntry>()

  constructor(ctx: Context) {
    super(ctx, 'agentState')
    ctx.effect(() => {
      const offEvent = ctx.on('agent/event', (payload) => {
        if (!payload?.agentId || !payload.event) return
        this.recordTurnEvent(payload.agentId, payload.event)
      })
      const offConfig = ctx.on('session/config-changed', (payload) => {
        if (!payload?.agentId) return
        this.notifyConfigChanged(payload.agentId, payload.next)
      })
      const offDisposed = ctx.on('agent/disposed', (payload) => {
        if (!payload?.agentId) return
        this.handleAgentDisposed(payload.agentId)
      })
      const offDeleted = ctx.on('session/deleted', (payload) => {
        if (!payload?.agentId) return
        this.clearAgent(payload.agentId)
      })
      return () => {
        offEvent()
        offConfig()
        offDisposed()
        offDeleted()
        this.entries.clear()
      }
    }, 'agentState.lifecycle')

    if (typeof ctx.inject === 'function') {
      ctx.inject(['approvals' as never], (inner) => {
        const approvals = (inner as unknown as { approvals?: ApprovalsPort }).approvals
        if (!approvals) return
        const offNotify = approvals.onNotify?.((payload) => {
          const aid = payload.agentId?.trim()
          if (!aid) return
          const scope: AgentStateScope = {
            ...(payload.accountId ? { accountId: payload.accountId } : {}),
            ...(payload.workspaceId ? { workspaceId: payload.workspaceId } : {}),
          }
          const count = approvals.pendingCountForAgent?.(aid, scope) ?? 1
          this.reportApprovalCount(aid, count, scope)
        })
        const offResolved = approvals.onResolved?.((payload) => {
          const aid = payload.agentId?.trim()
          if (!aid) return
          const scope: AgentStateScope = {
            ...(payload.accountId ? { accountId: payload.accountId } : {}),
            ...(payload.workspaceId ? { workspaceId: payload.workspaceId } : {}),
          }
          const count =
            typeof payload.count === 'number'
              ? payload.count
              : (approvals.pendingCountForAgent?.(aid, scope) ?? 0)
          this.reportApprovalCount(aid, count, scope)
        })
        const teardown = () => {
          offNotify?.()
          offResolved?.()
        }
        if (typeof inner.effect === 'function') {
          inner.effect(() => teardown, 'agentState.approvals')
        } else {
          return teardown
        }
      })
    }
  }

  private lookupSessions(): SessionsLookup | undefined {
    return typeof this.ctx.get === 'function'
      ? (this.ctx.get('sessions' as never) as SessionsLookup | undefined)
      : undefined
  }

  private lookupApprovals(): ApprovalsPort | undefined {
    return typeof this.ctx.get === 'function'
      ? (this.ctx.get('approvals' as never) as ApprovalsPort | undefined)
      : undefined
  }

  private resolveConfig(agentId: string, entry: AgentStateEntry, hintConfig?: SessionConfig): SessionConfig | undefined {
    if (hintConfig) {
      entry.cachedConfig = hintConfig
      return hintConfig
    }
    const sessions = this.lookupSessions()
    const peeked = sessions?.peek?.(agentId)?.config ?? sessions?.peekSummary?.(agentId)?.config
    if (peeked) {
      entry.cachedConfig = peeked
      return peeked
    }
    return entry.cachedConfig
  }

  private getOrCreateEntry(agentId: string): AgentStateEntry {
    const existing = this.entries.get(agentId)
    if (existing) return existing
    if (this.entries.size >= MAX_STATE_ENTRIES) {
      this.evictIdleEntries()
    }
    const entry: AgentStateEntry = {
      revision: 1,
      nativeAcpWorking: false,
      terminalWorking: false,
      approvalWaitingCount: 0,
      ptyWaiting: false,
      pendingCompletedMark: false,
      errorCleared: false,
      hydratedTurnEnd: false,
      updatedAt: Date.now(),
    }
    this.entries.set(agentId, entry)
    return entry
  }

  private evictIdleEntries(): void {
    for (const [id, entry] of this.entries) {
      if (this.entries.size < MAX_STATE_ENTRIES) break
      if (entry.nativeAcpWorking || entry.terminalWorking || entry.approvalWaitingCount > 0 || entry.ptyWaiting || entry.terminalBinding) {
        continue
      }
      this.entries.delete(id)
    }
  }

  private hydrateEntry(agentId: string, entry: AgentStateEntry, hints?: AgentStateSnapshotHints): void {
    if (!entry.hydratedTurnEnd && !entry.nativeAcpWorking && !entry.terminalWorking) {
      if (typeof hints?.lastTurnEndedAt === 'number' && Number.isFinite(hints.lastTurnEndedAt) && hints.lastTurnEndedAt > 0) {
        entry.lastTurnEndedAt = hints.lastTurnEndedAt
        entry.lastTurnEndReason = hints.lastTurnEndReason?.trim() || undefined
        entry.hydratedTurnEnd = true
      } else {
        const events = hints?.events ?? this.lookupSessions()?.peek?.(agentId)?.events
        if (events) {
          const end = extractLastTurnEndFromEvents(events)
          if (end) {
            entry.lastTurnEndedAt = end.endedAt
            entry.lastTurnEndReason = end.reason
          }
          entry.hydratedTurnEnd = true
        }
      }
    }
    const approvals = this.lookupApprovals()
    if (approvals?.pendingCountForAgent) {
      entry.approvalWaitingCount = Math.max(0, approvals.pendingCountForAgent(agentId))
    } else if (approvals?.pendingCountsByAgent) {
      entry.approvalWaitingCount = Math.max(0, Number(approvals.pendingCountsByAgent()[agentId] ?? 0))
    }
  }

  private buildSnapshot(
    agentId: string,
    entry: AgentStateEntry,
    config?: SessionConfig,
    revisionOverride?: number,
    lastCompletedRevisionOverride?: number,
  ): HostAgentStateSnapshot {
    const working = entry.nativeAcpWorking || entry.terminalWorking
    const waitingCount = entry.approvalWaitingCount + (entry.ptyWaiting ? 1 : 0)
    let state: HostAgentState
    let waitingSource: AgentWaitingSource | undefined
    let errorReason: string | undefined

    if (waitingCount > 0) {
      state = 'waiting'
      waitingSource = entry.approvalWaitingCount > 0 ? 'approval' : 'terminal-prompt'
    } else if (working) {
      state = 'working'
    } else if (!entry.errorCleared && (entry.terminalErrorReason || isErrorTurnEndReason(entry.lastTurnEndReason))) {
      state = 'error'
      errorReason = entry.terminalErrorReason || entry.lastTurnEndReason
    } else {
      state = 'idle'
    }

    const rev = revisionOverride ?? entry.revision
    const completedRev = lastCompletedRevisionOverride ?? entry.lastCompletedRevision
    const engine = deriveEngineSpec(config, entry.terminalBinding)

    return {
      agentId,
      revision: rev,
      state,
      ...(state === 'working' && typeof entry.step === 'number' ? { step: entry.step } : {}),
      ...(state === 'waiting' ? { waitingCount, waitingSource } : {}),
      ...(state === 'error' && errorReason ? { errorReason } : {}),
      ...(entry.lastTurnEndedAt ? { lastTurnEndedAt: entry.lastTurnEndedAt } : {}),
      ...(entry.lastTurnEndReason ? { lastTurnEndReason: entry.lastTurnEndReason } : {}),
      ...(typeof completedRev === 'number' ? { lastCompletedRevision: completedRev } : {}),
      engine,
      updatedAt: entry.updatedAt,
    }
  }

  private commitAndEmit(
    agentId: string,
    entry: AgentStateEntry,
    opts?: {
      config?: SessionConfig
      scope?: AgentStateScope
      markCompleted?: boolean
      forceEmit?: boolean
    },
  ): HostAgentStateSnapshot {
    const config = this.resolveConfig(agentId, entry, opts?.config)
    const now = Date.now()
    const nextRevision = entry.revision + 1
    const working = entry.nativeAcpWorking || entry.terminalWorking
    const shouldMarkCompleted = Boolean(opts?.markCompleted || (entry.pendingCompletedMark && !working))
    const candidateCompletedRev = shouldMarkCompleted ? nextRevision : entry.lastCompletedRevision
    const candidate = this.buildSnapshot(agentId, entry, config, nextRevision, candidateCompletedRev)
    const nextKey = snapshotContentKey(candidate)

    if (!opts?.forceEmit && entry.lastEmittedKey === nextKey) {
      return this.buildSnapshot(agentId, entry, config)
    }

    entry.revision = nextRevision
    entry.updatedAt = now
    if (shouldMarkCompleted) {
      entry.lastCompletedRevision = nextRevision
      if (!working) entry.pendingCompletedMark = false
    }
    const snapshot = this.buildSnapshot(agentId, entry, config)
    entry.lastEmittedKey = snapshotContentKey(snapshot)

    const emit = () => {
      try {
        this.ctx.emit('agent/state', snapshot)
      } catch {
        /* isolate listener failures */
      }
    }
    const scope = opts?.scope
    if (scope && (scope.accountId || scope.workspaceId)) {
      runWithAccount(scope.accountId ?? '', () => runWithRequestWorkspace(scope.workspaceId ?? '', emit))
    } else {
      emit()
    }
    return snapshot
  }

  /** Read current Host-authoritative snapshot synchronously without mutating revision. */
  getSnapshot(agentId: string, hints?: AgentStateSnapshotHints): HostAgentStateSnapshot {
    const cleanId = agentId.trim()
    const entry = this.getOrCreateEntry(cleanId)
    this.hydrateEntry(cleanId, entry, hints)
    const config = this.resolveConfig(cleanId, entry, hints?.config)
    const snapshot = this.buildSnapshot(cleanId, entry, config)
    if (!entry.lastEmittedKey) {
      entry.lastEmittedKey = snapshotContentKey(snapshot)
    }
    return snapshot
  }

  isActive(agentId: string): boolean {
    const cleanId = agentId.trim()
    if (!cleanId) return false
    return isAgentStateActive(this.getSnapshot(cleanId).state)
  }

  isWorking(agentId: string): boolean {
    const entry = this.entries.get(agentId.trim())
    return Boolean(entry && (entry.nativeAcpWorking || entry.terminalWorking))
  }

  /** Report working state from Native or ACP runtime. */
  reportWorking(
    agentId: string,
    working: boolean,
    opts?: { step?: number; scope?: AgentStateScope },
  ): HostAgentStateSnapshot {
    const cleanId = agentId.trim()
    const entry = this.getOrCreateEntry(cleanId)
    entry.nativeAcpWorking = working
    if (working) {
      entry.step = typeof opts?.step === 'number' ? opts.step : (entry.step ?? 0)
      entry.errorCleared = true
      entry.terminalErrorReason = undefined
    } else if (!entry.terminalWorking) {
      entry.step = undefined
    }
    return this.commitAndEmit(cleanId, entry, { scope: opts?.scope })
  }

  /** Report live state from Terminal CLI runtime (working, PTY approval prompt waiting, exitCode). */
  reportTerminalState(agentId: string, report: TerminalStateReport): HostAgentStateSnapshot {
    const cleanId = agentId.trim()
    const entry = this.getOrCreateEntry(cleanId)
    let markCompleted = false
    if (report.clearBinding === true) {
      entry.terminalBinding = undefined
      entry.terminalWorking = false
      entry.ptyWaiting = false
      if (!entry.nativeAcpWorking) entry.step = undefined
    }
    const hasBinding = Boolean(entry.terminalBinding)
    if (typeof report.working === 'boolean') {
      if (report.working) {
        if (hasBinding) {
          entry.terminalWorking = true
          entry.step = typeof report.step === 'number' ? report.step : (entry.step ?? 0)
          entry.errorCleared = true
          entry.terminalErrorReason = undefined
        }
      } else {
        entry.terminalWorking = false
        if (!entry.nativeAcpWorking) {
          entry.step = undefined
        }
      }
    }
    if (typeof report.waiting === 'boolean') {
      if (report.waiting) {
        if (hasBinding) {
          entry.ptyWaiting = true
          entry.errorCleared = true
        }
      } else {
        entry.ptyWaiting = false
      }
    }
    if (typeof report.exitCode === 'number') {
      entry.terminalWorking = false
      entry.ptyWaiting = false
      if (!entry.nativeAcpWorking) entry.step = undefined
      if (report.exitCode !== 0) {
        const reason = `exit_code_${report.exitCode}`
        entry.terminalErrorReason = reason
        entry.lastTurnEndedAt = Date.now()
        entry.lastTurnEndReason = reason
        entry.errorCleared = false
        entry.hydratedTurnEnd = true
        markCompleted = true
      }
    }
    return this.commitAndEmit(cleanId, entry, { scope: report.scope, markCompleted })
  }

  /** Report pending approval count from ApprovalsService. */
  reportApprovalCount(agentId: string, count: number, scope?: AgentStateScope): HostAgentStateSnapshot {
    const cleanId = agentId.trim()
    const entry = this.getOrCreateEntry(cleanId)
    entry.approvalWaitingCount = Math.max(0, Math.floor(count))
    return this.commitAndEmit(cleanId, entry, { scope })
  }

  /** Set or clear the live terminal-cli binding on an agent. */
  setTerminalBinding(
    agentId: string,
    binding: AgentTerminalEngineBinding | null,
    scope?: AgentStateScope,
  ): HostAgentStateSnapshot {
    const cleanId = agentId.trim()
    const entry = this.getOrCreateEntry(cleanId)
    if (binding) {
      entry.terminalBinding = { ...binding }
      entry.terminalErrorReason = undefined
    } else {
      entry.terminalBinding = undefined
      entry.terminalWorking = false
      entry.ptyWaiting = false
      if (!entry.nativeAcpWorking) entry.step = undefined
    }
    return this.commitAndEmit(cleanId, entry, { scope })
  }

  /** Recompute engine spec after SessionConfig changes and broadcast if changed. */
  notifyConfigChanged(
    agentId: string,
    config?: SessionConfig,
    opts?: { scope?: AgentStateScope; forceEmit?: boolean },
  ): HostAgentStateSnapshot {
    const cleanId = agentId.trim()
    const entry = this.getOrCreateEntry(cleanId)
    if (config) entry.cachedConfig = config
    return this.commitAndEmit(cleanId, entry, { config, scope: opts?.scope, forceEmit: opts?.forceEmit })
  }

  /** Observe SessionEvents for turn start/step/end lifecycle tracking. */
  recordTurnEvent(agentId: string, event: SessionEvent): void {
    const cleanId = agentId.trim()
    if (!cleanId) return
    const entry = this.getOrCreateEntry(cleanId)
    if (event.type === 'turn/start') {
      entry.errorCleared = true
      entry.terminalErrorReason = undefined
      entry.lastTurnEndedAt = undefined
      entry.lastTurnEndReason = undefined
      entry.pendingCompletedMark = false
      entry.hydratedTurnEnd = true
      this.commitAndEmit(cleanId, entry)
      return
    }
    if (event.type === 'step/start') {
      if (entry.nativeAcpWorking || entry.terminalWorking) {
        entry.step = event.step
        this.commitAndEmit(cleanId, entry)
      }
      return
    }
    if (event.type === 'turn/end') {
      const endedAt = typeof event.ts === 'number' && Number.isFinite(event.ts) && event.ts > 0 ? event.ts : Date.now()
      const reason = typeof event.reason === 'string' && event.reason.trim() ? event.reason.trim() : 'complete'
      entry.lastTurnEndedAt = endedAt
      entry.lastTurnEndReason = reason
      entry.terminalErrorReason = undefined
      entry.errorCleared = false
      entry.pendingCompletedMark = true
      entry.hydratedTurnEnd = true
      this.commitAndEmit(cleanId, entry, { markCompleted: true })
    }
  }

  /** Clear active runtime flags when an agent handle is disposed. */
  handleAgentDisposed(agentId: string): void {
    const cleanId = agentId.trim()
    const entry = this.entries.get(cleanId)
    if (!entry) return
    const wasActiveOrBound =
      entry.nativeAcpWorking || entry.terminalWorking || entry.ptyWaiting || Boolean(entry.terminalBinding)
    entry.nativeAcpWorking = false
    entry.terminalWorking = false
    entry.ptyWaiting = false
    entry.step = undefined
    entry.terminalBinding = undefined
    if (wasActiveOrBound) {
      this.commitAndEmit(cleanId, entry)
    }
  }

  /** Remove all state for a deleted session. */
  clearAgent(agentId: string): void {
    const cleanId = agentId.trim()
    if (!cleanId) return
    this.entries.delete(cleanId)
  }
}

export const name = 'agent-state'

export function apply(ctx: Context) {
  if (!ctx.get('agentState' as never)) {
    new AgentStateService(ctx)
  }
}
