import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { isErrorEndReason } from './agent-activity-state.ts'
import type { ChatNode, SessionEvent } from './session-project.ts'
import {
  applySessionEvent,
  BUSY_HOLD_MS,
  forgetStaleListBusy,
  hydrateSessionDeltaEvent,
  matchesOptimisticUserMessage,
  patchSessionBusyList,
  patchStreamingNodes,
  patchStreamingToolCall,
  turnInProgress,
  upsertEvent,
  type SessionListItem,
  type SessionPayload,
  type SessionViewState,
} from './session-state-helpers.ts'

const NON_LIST_SESSION_EVENT_TYPES = new Set([
  'assistant/chunk',
  'system/prompt',
  'step/start',
  'step/end',
  'tool/call',
  'tool/result',
  'assistant/message',
  'content/edits',
])

const SESSION_REALTIME_FSDB_SOURCE = 'session-realtime'

function isStreamingPreviewEvent(event: SessionEvent): boolean {
  return event.type === 'assistant/chunk' || (event.type === 'tool/call' && Boolean(event.partial))
}

function shouldRefreshSessionsForEvent(event: SessionEvent): boolean {
  const type = (event as { type?: string }).type
  if (!type) return false
  return !NON_LIST_SESSION_EVENT_TYPES.has(type)
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record }
  delete next[key]
  return next
}

export interface SessionRealtimeHost {
  getState(): SessionViewState
  setStateSilent(next: SessionViewState): void
  replace(patch: Partial<SessionViewState>): void
  notifyListeners(): void
  buildNodes(events: SessionEvent[]): ChatNode[]
  stashCurrent(): void
  wantsTrajectory(): boolean
  refreshTrajectoryIndex(): Promise<void>
  refreshSessions(opts?: { refresh?: boolean }): Promise<void>
}

export class SessionRealtimeController {
  busyHoldUntil = 0
  /** 本机已观察到该 session 结束；在再次看到 start/running 前，列表 busy:true 视为过期快照。 */
  private locallyIdle = new Set<string>()
  /** 每个 agent 最近一次已接受的状态版本号（单调递增，用于丢弃乱序/过期的 status 重放）。 */
  private statusVersionByAgent = new Map<string, number>()
  /** 本回合已见过 turn/end：避免紧随其后的 agent/status:idle 重复触发 review 判定。 */
  private sawTurnEnd = new Set<string>()
  /** 切会话时画面还是上一段：ingest 不能往旧 events 上叠新 session */
  private holdPreviousThread = false
  private chunkRaf: number | null = null
  private pendingStreamEvents: Array<{ agentId: string; event: SessionEvent }> = []
  private trajRefreshTimer: ReturnType<typeof setTimeout> | null = null
  private lastTrajRefreshAt = 0
  private sessionsRefreshTimer: ReturnType<typeof setTimeout> | null = null
  private sessionsRefreshForce = false
  private recordDetailTimer: ReturnType<typeof setTimeout> | null = null
  private busyReconcileTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(private readonly host: SessionRealtimeHost) {}

  dispose() {
    this.disposed = true
    if (this.sessionsRefreshTimer != null) clearTimeout(this.sessionsRefreshTimer)
    if (this.recordDetailTimer != null) clearTimeout(this.recordDetailTimer)
    if (this.busyReconcileTimer != null) clearTimeout(this.busyReconcileTimer)
    this.clearTrajRefreshTimer()
    this.cancelChunkFrame()
    this.pendingStreamEvents.length = 0
    this.sessionsRefreshTimer = null
    this.recordDetailTimer = null
    this.busyReconcileTimer = null
  }

  resetWorkspace() {
    if (this.sessionsRefreshTimer != null) {
      clearTimeout(this.sessionsRefreshTimer)
      this.sessionsRefreshTimer = null
    }
    this.sessionsRefreshForce = false
    if (this.recordDetailTimer != null) {
      clearTimeout(this.recordDetailTimer)
      this.recordDetailTimer = null
    }
    this.locallyIdle.clear()
    this.statusVersionByAgent.clear()
    this.sawTurnEnd.clear()
    this.busyHoldUntil = 0
    this.clearBusyReconcileTimer()
    this.clearTrajRefreshTimer()
    this.lastTrajRefreshAt = 0
    this.cancelChunkFrame()
    this.pendingStreamEvents.length = 0
  }

  setHoldPreviousThread(hold: boolean) {
    this.holdPreviousThread = hold
  }

  isHoldingPreviousThread() {
    return this.holdPreviousThread
  }

  markBusyHold() {
    this.busyHoldUntil = Date.now() + BUSY_HOLD_MS
  }

  clearBusyHold() {
    this.busyHoldUntil = 0
    this.clearBusyReconcileTimer()
    this.clearTrajRefreshTimer()
    this.cancelChunkFrame()
    this.pendingStreamEvents.length = 0
  }

  private clearTrajRefreshTimer() {
    if (this.trajRefreshTimer != null) {
      clearTimeout(this.trajRefreshTimer)
      this.trajRefreshTimer = null
    }
  }

  private cancelChunkFrame() {
    if (this.chunkRaf == null) return
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.chunkRaf)
    else clearTimeout(this.chunkRaf)
    this.chunkRaf = null
  }

  private scheduleRefreshTrajectoryIndex() {
    const now = Date.now()
    const elapsed = now - this.lastTrajRefreshAt
    if (elapsed >= 250 && this.trajRefreshTimer == null) {
      this.lastTrajRefreshAt = now
      void this.host.refreshTrajectoryIndex()
      return
    }
    if (this.trajRefreshTimer != null) return
    const wait = Math.max(40, 250 - elapsed)
    this.trajRefreshTimer = setTimeout(() => {
      this.trajRefreshTimer = null
      this.lastTrajRefreshAt = Date.now()
      if (this.host.wantsTrajectory()) void this.host.refreshTrajectoryIndex()
    }, wait)
  }

  clearBusyReconcileTimer() {
    if (this.busyReconcileTimer != null) {
      clearTimeout(this.busyReconcileTimer)
      this.busyReconcileTimer = null
    }
  }

  markLocalRun(agentId?: string | null) {
    if (agentId) this.locallyIdle.delete(agentId)
  }

  markLocalIdle(agentId?: string | null) {
    if (agentId) this.locallyIdle.add(agentId)
  }

  clearLocallyIdle() {
    this.locallyIdle.clear()
  }

  /** 切会话时按 busyAgents 恢复当前栏 pending/agentStatus */
  busyFlagsFor(agentId: string | null | undefined) {
    const running = Boolean(agentId && this.host.getState().busyAgents[agentId])
    return {
      pending: running,
      agentStatus: (running ? 'running' : 'idle') as 'idle' | 'running',
    }
  }

  forgetStaleListBusy(sessions: SessionListItem[]) {
    return forgetStaleListBusy(sessions, this.locallyIdle)
  }

  /**
   * 乐观 busy 保护期内若服务端已返回 not-busy，先暂缓清除，并在保护期结束后自动复核一次；
   * 避免保护期挡掉唯一一次 idle 快照后，小人永远停在呼吸态。
   */
  private scheduleBusyHoldReconcile() {
    if (this.busyReconcileTimer != null) return
    const delay = Math.max(80, this.busyHoldUntil - Date.now() + 60)
    this.busyReconcileTimer = setTimeout(() => {
      this.busyReconcileTimer = null
      const state = this.host.getState()
      const currentId = state.agentId
      if (!currentId || !state.busyAgents[currentId]) return
      void this.host.refreshSessions({ refresh: true })
    }, delay)
  }

  ingest(agentId: string, rawEvent: SessionEvent) {
    if (this.disposed || !rawEvent || typeof rawEvent !== 'object') return
    if (rawEvent.type === 'turn/start') {
      this.applyTurnBusy(agentId, 'turn/start')
    } else if (rawEvent.type === 'turn/end') {
      this.applyTurnBusy(agentId, 'turn/end', rawEvent.reason)
    }
    const streamPreview = isStreamingPreviewEvent(rawEvent)
    const wantsSessionListRefresh = !streamPreview && shouldRefreshSessionsForEvent(rawEvent)
    const latest = this.host.getState()
    if (latest.agentId && latest.agentId !== agentId) {
      // 其他会话的流式 token / 中间步进事件不触发全量 GET /api/agents，避免多用户流式输出形成惊群
      if (wantsSessionListRefresh) this.scheduleRefreshSessions()
      return
    }
    // 切会话过渡期仍挂着上一段 nodes，勿把新 session 的流式事件混进去。
    // 空壳（还没套上旧画面）可以立刻吃本 session 的事件，否则发送后要等 revalidate 才出现用户气泡。
    if (latest.switchingSession) {
      if (wantsSessionListRefresh) this.scheduleRefreshSessions()
      if (latest.agentId !== agentId) return
      if (this.holdPreviousThread) return
    }
    if (streamPreview) {
      this.pendingStreamEvents.push({ agentId, event: rawEvent })
      this.scheduleChunkNotify()
      return
    }
    this.flushChunkFrame()
    const cur = this.host.getState()
    const base = cur.agentId === agentId ? cur.events : []
    const events = applySessionEvent(base, rawEvent)
    this.host.replace({
      agentId,
      events,
      nodes: this.host.buildNodes(events),
      error: undefined,
    })
    this.host.stashCurrent()
    if (rawEvent.type === 'user/message' || rawEvent.type === 'turn/end') this.scheduleRecordDetailBump(agentId)
    // 检查器打开后 trajectoryLive=true：即使 URL 仍是 chat 也要刷新右侧轨迹
    if (this.host.wantsTrajectory()) this.scheduleRefreshTrajectoryIndex()
    if (wantsSessionListRefresh) this.scheduleRefreshSessions()
  }

  flushPendingStreamEvents(): boolean {
    if (!this.pendingStreamEvents.length) return false
    const batch = this.pendingStreamEvents
    this.pendingStreamEvents = []

    const cur = this.host.getState()
    let currentAgentId = cur.agentId
    let events: SessionEvent[] | null = null
    let nodes = cur.nodes
    let dirty = false

    for (let i = 0; i < batch.length; i += 1) {
      const { agentId, event: raw } = batch[i]!
      if (currentAgentId && currentAgentId !== agentId) continue
      if (events === null) {
        events = currentAgentId === agentId ? cur.events : []
        currentAgentId = agentId
      }
      if (raw.type === 'assistant/chunk') {
        let mergedText = typeof raw.text === 'string' ? raw.text : ''
        let lastTs = raw.ts
        const isReasoning = raw.channel === 'reasoning'
        while (i + 1 < batch.length) {
          const next = batch[i + 1]!
          if (
            next.agentId === agentId &&
            next.event.type === 'assistant/chunk' &&
            (next.event.channel === 'reasoning') === isReasoning &&
            next.event.seq < 0
          ) {
            mergedText += typeof next.event.text === 'string' ? next.event.text : ''
            lastTs = next.event.ts
            i += 1
          } else {
            break
          }
        }
        const coalesced: Extract<SessionEvent, { type: 'assistant/chunk' }> = {
          ...raw,
          text: mergedText,
          ts: lastTs,
        }
        events = upsertEvent(events, coalesced)
        const tail = events.at(-1)
        nodes =
          tail?.type === 'assistant/chunk' &&
          (tail.channel === 'reasoning') === isReasoning &&
          tail.ts === coalesced.ts
            ? patchStreamingNodes(nodes, tail)
            : this.host.buildNodes(events)
        dirty = true
      } else if (raw.type === 'tool/call' && raw.partial) {
        // Coalesce consecutive partial tool/call deltas for the same call id in this frame (O(B) instead of O(B*N))
        let mergedDelta: string | null = typeof raw.argumentsDelta === 'string' ? raw.argumentsDelta : null
        let mergedArgs = typeof raw.arguments === 'string' ? raw.arguments : ''
        let lastName = raw.name
        let lastTs = raw.ts
        while (i + 1 < batch.length) {
          const next = batch[i + 1]!
          if (
            next.agentId !== agentId ||
            next.event.type !== 'tool/call' ||
            !next.event.partial ||
            next.event.id !== raw.id
          ) {
            break
          }
          if (typeof next.event.argumentsDelta === 'string') {
            if (mergedDelta !== null) mergedDelta += next.event.argumentsDelta
            else mergedArgs += next.event.argumentsDelta
          } else if (typeof next.event.arguments === 'string') {
            mergedDelta = null
            mergedArgs = next.event.arguments
          }
          if (next.event.name) lastName = next.event.name
          lastTs = next.event.ts
          i += 1
        }
        const coalescedRaw: Extract<SessionEvent, { type: 'tool/call' }> =
          mergedDelta !== null
            ? { ...raw, name: lastName, arguments: mergedArgs, argumentsDelta: mergedDelta, ts: lastTs }
            : { ...raw, name: lastName, arguments: mergedArgs, argumentsDelta: undefined, ts: lastTs }
        const hydrated = hydrateSessionDeltaEvent(events, coalescedRaw) as Extract<SessionEvent, { type: 'tool/call' }>
        events = upsertEvent(events, hydrated)
        nodes = patchStreamingToolCall(nodes, hydrated) ?? this.host.buildNodes(events)
        dirty = true
      }
    }

    if (!dirty || events === null) return false
    this.host.setStateSilent({
      ...cur,
      agentId: currentAgentId,
      events,
      nodes,
      error: undefined,
    })
    return true
  }

  private scheduleChunkNotify() {
    if (this.disposed || this.chunkRaf != null) return
    const schedule =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number
    this.chunkRaf = schedule(() => {
      this.chunkRaf = null
      if (this.disposed) return
      if (this.flushPendingStreamEvents()) {
        this.host.notifyListeners()
      }
    }) as number
  }

  flushChunkFrame() {
    const hadRaf = this.chunkRaf != null
    this.cancelChunkFrame()
    const applied = this.flushPendingStreamEvents()
    if (hadRaf || applied) {
      this.host.notifyListeners()
    }
  }

  setAgentStatus(
    status: 'idle' | 'running',
    step?: number,
    agentId?: string,
    opts?: { version?: number },
  ) {
    const state = this.host.getState()
    const id = agentId ?? state.agentId
    const isOther = Boolean(agentId && state.agentId && agentId !== state.agentId)

    if (id && typeof opts?.version === 'number' && Number.isFinite(opts.version)) {
      const prevVersion = this.statusVersionByAgent.get(id)
      if (prevVersion !== undefined && opts.version <= prevVersion) return
      this.statusVersionByAgent.set(id, opts.version)
    }

    if (status === 'running') {
      const holdOpen = Date.now() < this.busyHoldUntil && (!id || id === state.agentId)
      const locallyIdle = Boolean(id && this.locallyIdle.has(id))
      // `step === 0` is emitted exclusively when a new turn begins (native loop, ACP, external CLI, /goal, cross-agent send).
      // While `locallyIdle` is set immediately after `turn/end`, suppress late mid-turn step replays (`step >= 1` or untagged),
      // but NEVER block a new turn start (`step === 0`) or any `running` signal once `locallyIdle` has cleared.
      const isNewTurnStart = step === 0
      if (!holdOpen && locallyIdle && !isNewTurnStart) return
      this.markLocalRun(id)
      if (id) this.sawTurnEnd.delete(id)
      if (!isOther && !holdOpen) this.markBusyHold()
      const alreadyBusy = Boolean(id && state.busyAgents[id])
      const hadError = Boolean(id && state.errorAgents[id])
      const hadReview = Boolean(id && state.reviewAgents[id])
      const nextErrorAgents = hadError && id ? omitKey(state.errorAgents, id) : undefined
      const nextReviewAgents = hadReview && id ? omitKey(state.reviewAgents, id) : undefined
      const sessions = patchSessionBusyList(state.sessions, id, true)
      if (isOther) {
        // worker 步进会连发 running：busy/activity 集合没变就别 notify，避免侧栏跟着抖
        if ((alreadyBusy || !id) && !sessions && !nextErrorAgents && !nextReviewAgents) return
        this.host.replace({
          ...(alreadyBusy || !id ? {} : { busyAgents: { ...state.busyAgents, [id]: true } }),
          ...(nextErrorAgents ? { errorAgents: nextErrorAgents } : {}),
          ...(nextReviewAgents ? { reviewAgents: nextReviewAgents } : {}),
          ...(sessions ? { sessions } : {}),
        })
        return
      }
      const busyAgents =
        alreadyBusy || !id
          ? state.busyAgents
          : { ...state.busyAgents, [id]: true as const }
      if (
        state.agentStatus === 'running' &&
        state.pending &&
        state.agentStep === step &&
        busyAgents === state.busyAgents &&
        !sessions &&
        !nextErrorAgents &&
        !nextReviewAgents
      ) {
        return
      }
      this.host.replace({
        ...(busyAgents === state.busyAgents ? {} : { busyAgents }),
        ...(nextErrorAgents ? { errorAgents: nextErrorAgents } : {}),
        ...(nextReviewAgents ? { reviewAgents: nextReviewAgents } : {}),
        ...(sessions ? { sessions } : {}),
        agentStatus: 'running',
        agentStep: step,
        pending: true,
      })
      return
    }

    // idle
    this.markLocalIdle(id)
    const hadTurnEnd = Boolean(id && this.sawTurnEnd.has(id))
    if (id) this.sawTurnEnd.delete(id)
    if (!isOther) {
      this.clearBusyHold()
    }
    const nextBusy = { ...state.busyAgents }
    if (id && nextBusy[id]) delete nextBusy[id]
    const busyChanged = Boolean(id && state.busyAgents[id])
    // 后台 agent 未经 turn/end 直接由 running -> idle（例如 ACP 或单步 status 回报）：标为待审阅
    const shouldMarkReview = Boolean(
      isOther && id && busyChanged && !hadTurnEnd && !state.errorAgents[id],
    )
    const nextReviewAgents =
      shouldMarkReview && id ? { ...state.reviewAgents, [id]: Date.now() } : undefined
    const sessions = patchSessionBusyList(state.sessions, id, false)
    if (isOther) {
      if (!busyChanged && !sessions && !nextReviewAgents) return
      this.host.replace({
        ...(busyChanged ? { busyAgents: nextBusy } : {}),
        ...(nextReviewAgents ? { reviewAgents: nextReviewAgents } : {}),
        ...(sessions ? { sessions } : {}),
      })
      return
    }
    if (
      state.agentStatus === 'idle' &&
      !state.pending &&
      state.agentStep === step &&
      !busyChanged &&
      !sessions
    ) {
      return
    }
    this.host.replace({
      ...(busyChanged ? { busyAgents: nextBusy } : {}),
      ...(sessions ? { sessions } : {}),
      agentStatus: 'idle',
      agentStep: step,
      pending: false,
    })
  }

  applyTurnBusy(agentId: string, type: 'turn/start' | 'turn/end', reason?: string) {
    const state = this.host.getState()
    const busyAgents = { ...state.busyAgents }
    let errorAgents: Record<string, string> | undefined
    let reviewAgents: Record<string, number> | undefined

    if (type === 'turn/start') {
      this.markLocalRun(agentId)
      this.sawTurnEnd.delete(agentId)
      busyAgents[agentId] = true
      this.markBusyHold()
      if (state.errorAgents[agentId]) errorAgents = omitKey(state.errorAgents, agentId)
      if (state.reviewAgents[agentId]) reviewAgents = omitKey(state.reviewAgents, agentId)
    } else {
      this.markLocalIdle(agentId)
      this.sawTurnEnd.add(agentId)
      delete busyAgents[agentId]
      if (agentId === state.agentId) {
        this.clearBusyHold()
      }
      if (isErrorEndReason(reason)) {
        const normalizedReason = typeof reason === 'string' && reason.trim() ? reason.trim() : 'error'
        if (state.errorAgents[agentId] !== normalizedReason) {
          errorAgents = { ...state.errorAgents, [agentId]: normalizedReason }
        }
        if (state.reviewAgents[agentId]) {
          reviewAgents = omitKey(state.reviewAgents, agentId)
        }
      } else {
        if (state.errorAgents[agentId]) {
          errorAgents = omitKey(state.errorAgents, agentId)
        }
        if (agentId !== state.agentId) {
          reviewAgents = { ...state.reviewAgents, [agentId]: Date.now() }
        }
      }
    }
    const current = agentId === state.agentId
    const running = Boolean(busyAgents[agentId])
    const sessions = patchSessionBusyList(state.sessions, agentId, type === 'turn/start')
    this.host.replace({
      busyAgents,
      ...(errorAgents ? { errorAgents } : {}),
      ...(reviewAgents ? { reviewAgents } : {}),
      ...(sessions ? { sessions } : {}),
      ...(current ? { pending: running, agentStatus: running ? 'running' : 'idle' } : {}),
    })
  }

  syncBusyFromSessions(sessions: SessionListItem[]) {
    const state = this.host.getState()
    const busyAgents = { ...state.busyAgents }
    let changed = false
    const currentId = state.agentId
    const holdOpen = Date.now() < this.busyHoldUntil
    const presentIds = new Set<string>()
    for (const item of sessions) {
      presentIds.add(item.id)
      if (item.busy) {
        if (this.locallyIdle.has(item.id)) {
          if (busyAgents[item.id]) {
            delete busyAgents[item.id]
            changed = true
          }
          continue
        }
        if (!busyAgents[item.id]) {
          busyAgents[item.id] = true
          changed = true
        }
      } else {
        // Server has converged to not-busy: release stale-list guard so future turns are never suppressed.
        this.locallyIdle.delete(item.id)
        if (busyAgents[item.id]) {
          if (item.id === currentId && holdOpen) {
            this.scheduleBusyHoldReconcile()
            continue
          }
          delete busyAgents[item.id]
          changed = true
        }
      }
    }
    // 清理已被删除或已不在当前工作区列表中的过期 busyAgents 键
    for (const id of Object.keys(busyAgents)) {
      if (presentIds.has(id)) continue
      if (id === currentId && holdOpen) {
        this.scheduleBusyHoldReconcile()
        continue
      }
      delete busyAgents[id]
      changed = true
    }
    for (const id of [...this.locallyIdle]) {
      if (!presentIds.has(id)) this.locallyIdle.delete(id)
    }
    return changed ? busyAgents : null
  }

  /** 按 GET /api/agents/:id 的服务端权威 busy（或已结束的 turn/end 尾事件）校正当前会话呼吸态。 */
  reconcileBusyFromDetail(
    agentId: string,
    body: SessionPayload,
    events: SessionEvent[],
  ): Partial<SessionViewState> {
    const state = this.host.getState()
    const holdOpen = Date.now() < this.busyHoldUntil && agentId === state.agentId
    const isCurrentBusy = Boolean(
      state.busyAgents[agentId] ||
        (agentId === state.agentId && (state.pending || state.agentStatus === 'running')),
    )
    if (typeof body.busy === 'boolean') {
      if (!body.busy) {
        if (holdOpen) {
          if (isCurrentBusy) this.scheduleBusyHoldReconcile()
          return {}
        }
        if (!isCurrentBusy) {
          this.locallyIdle.delete(agentId)
          return {}
        }
        this.markLocalIdle(agentId)
        this.clearBusyHold()
        const busyAgents = { ...state.busyAgents }
        delete busyAgents[agentId]
        const sessions = patchSessionBusyList(state.sessions, agentId, false)
        return {
          busyAgents,
          ...(sessions ? { sessions } : {}),
          pending: false,
          agentStatus: 'idle',
        }
      }
      if (this.locallyIdle.has(agentId)) return {}
      if (
        state.busyAgents[agentId] &&
        state.pending &&
        state.agentStatus === 'running'
      ) {
        return {}
      }
      const busyAgents = state.busyAgents[agentId]
        ? state.busyAgents
        : { ...state.busyAgents, [agentId]: true as const }
      const sessions = patchSessionBusyList(state.sessions, agentId, true)
      return {
        ...(busyAgents === state.busyAgents ? {} : { busyAgents }),
        ...(sessions ? { sessions } : {}),
        pending: true,
        agentStatus: 'running',
      }
    }
    // 兼容未返回 body.busy 的旧接口/桩：若保护期已过且事件尾明确停在 turn/end，清掉过期呼吸态
    if (
      !holdOpen &&
      isCurrentBusy &&
      !turnInProgress(events) &&
      events.some((item) => item.type === 'turn/end')
    ) {
      this.markLocalIdle(agentId)
      this.clearBusyHold()
      const busyAgents = { ...state.busyAgents }
      delete busyAgents[agentId]
      const sessions = patchSessionBusyList(state.sessions, agentId, false)
      return {
        busyAgents,
        ...(sessions ? { sessions } : {}),
        pending: false,
        agentStatus: 'idle',
      }
    }
    return {}
  }

  scheduleRecordDetailBump(agentId: string) {
    if (typeof window === 'undefined' || !agentId) return
    if (this.recordDetailTimer != null) clearTimeout(this.recordDetailTimer)
    this.recordDetailTimer = setTimeout(() => {
      this.recordDetailTimer = null
      emitAppEvent('fsdb:detail-refresh', { path: '/agents', id: agentId })
      emitAppEvent('fsdb:change', {
        scope: 'records',
        path: '/agents',
        source: SESSION_REALTIME_FSDB_SOURCE,
      })
    }, 80)
  }

  scheduleRefreshSessions(opts?: { refresh?: boolean }) {
    if (opts?.refresh) this.sessionsRefreshForce = true
    if (this.sessionsRefreshTimer != null) return
    this.sessionsRefreshTimer = setTimeout(() => {
      this.sessionsRefreshTimer = null
      const refresh = this.sessionsRefreshForce
      this.sessionsRefreshForce = false
      void this.host.refreshSessions(refresh ? { refresh: true } : undefined)
    }, 200)
  }

  paintOutgoingUser(
    agentId: string,
    text: string,
    images: Array<{ name: string; mime: string; url: string }>,
  ) {
    const state = this.host.getState()
    if (state.agentId !== agentId) return
    if (this.holdPreviousThread) return
    const exists = state.events.some(
      (item) =>
        item.type === 'user/message' &&
        item.ts > Date.now() - 8000 &&
        (item.text === text || matchesOptimisticUserMessage({ text, images }, item)),
    )
    if (exists) return
    this.ingest(agentId, {
      type: 'user/message',
      text,
      kind: 'wake',
      seq: -Date.now(),
      ts: Date.now(),
      ...(images.length ? { images } : {}),
    })
  }
}

export function bindSessionFsdbRefresh(onRefresh: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  return onAppEvent('fsdb:change', (detail) => {
    if (detail && typeof detail === 'object') {
      if (detail.source === SESSION_REALTIME_FSDB_SOURCE) return
      const scope = typeof detail.scope === 'string' ? detail.scope : undefined
      if (scope && scope !== 'records') return
      const path = typeof detail.path === 'string' ? detail.path.trim() : ''
      if (path && path !== '/agents' && !path.startsWith('/agents/')) return
    }
    onRefresh()
  })
}
