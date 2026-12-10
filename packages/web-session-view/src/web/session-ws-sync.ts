import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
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
  /** 切会话时画面还是上一段：ingest 不能往旧 events 上叠新 session */
  private holdPreviousThread = false
  private chunkRaf: number | null = null
  private pendingStreamEvents: Array<{ sessionId: string; event: SessionEvent }> = []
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

  markLocalRun(sessionId?: string | null) {
    if (sessionId) this.locallyIdle.delete(sessionId)
  }

  markLocalIdle(sessionId?: string | null) {
    if (sessionId) this.locallyIdle.add(sessionId)
  }

  /** 切会话时按 busySessions 恢复当前栏 pending/agentStatus */
  busyFlagsFor(sessionId: string | null | undefined) {
    const running = Boolean(sessionId && this.host.getState().busySessions[sessionId])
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
      const currentId = state.sessionId
      if (!currentId || !state.busySessions[currentId]) return
      void this.host.refreshSessions({ refresh: true })
    }, delay)
  }

  ingest(sessionId: string, rawEvent: SessionEvent) {
    if (this.disposed || !rawEvent || typeof rawEvent !== 'object') return
    if (rawEvent.type === 'turn/end' || rawEvent.type === 'turn/start') {
      this.applyTurnBusy(sessionId, rawEvent.type)
    }
    const streamPreview = isStreamingPreviewEvent(rawEvent)
    const wantsSessionListRefresh = !streamPreview && shouldRefreshSessionsForEvent(rawEvent)
    const latest = this.host.getState()
    if (latest.sessionId && latest.sessionId !== sessionId) {
      // 其他会话的流式 token / 中间步进事件不触发全量 GET /api/agents，避免多用户流式输出形成惊群
      if (wantsSessionListRefresh) this.scheduleRefreshSessions()
      return
    }
    // 切会话过渡期仍挂着上一段 nodes，勿把新 session 的流式事件混进去。
    // 空壳（还没套上旧画面）可以立刻吃本 session 的事件，否则发送后要等 revalidate 才出现用户气泡。
    if (latest.switchingSession) {
      if (wantsSessionListRefresh) this.scheduleRefreshSessions()
      if (latest.sessionId !== sessionId) return
      if (this.holdPreviousThread) return
    }
    if (streamPreview) {
      this.pendingStreamEvents.push({ sessionId, event: rawEvent })
      this.scheduleChunkNotify()
      return
    }
    this.flushChunkFrame()
    const cur = this.host.getState()
    const base = cur.sessionId === sessionId ? cur.events : []
    const events = applySessionEvent(base, rawEvent)
    this.host.replace({
      sessionId,
      events,
      nodes: this.host.buildNodes(events),
      error: undefined,
    })
    this.host.stashCurrent()
    if (rawEvent.type === 'user/message' || rawEvent.type === 'turn/end') this.scheduleRecordDetailBump(sessionId)
    // 检查器打开后 trajectoryLive=true：即使 URL 仍是 chat 也要刷新右侧轨迹
    if (this.host.wantsTrajectory()) this.scheduleRefreshTrajectoryIndex()
    if (wantsSessionListRefresh) this.scheduleRefreshSessions()
  }

  flushPendingStreamEvents(): boolean {
    if (!this.pendingStreamEvents.length) return false
    const batch = this.pendingStreamEvents
    this.pendingStreamEvents = []

    const cur = this.host.getState()
    let currentSessionId = cur.sessionId
    let events: SessionEvent[] | null = null
    let nodes = cur.nodes
    let dirty = false

    for (let i = 0; i < batch.length; i += 1) {
      const { sessionId, event: raw } = batch[i]!
      if (currentSessionId && currentSessionId !== sessionId) continue
      if (events === null) {
        events = currentSessionId === sessionId ? cur.events : []
        currentSessionId = sessionId
      }
      if (raw.type === 'assistant/chunk') {
        let mergedText = typeof raw.text === 'string' ? raw.text : ''
        let lastTs = raw.ts
        const isReasoning = raw.channel === 'reasoning'
        while (i + 1 < batch.length) {
          const next = batch[i + 1]!
          if (
            next.sessionId === sessionId &&
            next.event.type === 'assistant/chunk' &&
            (next.event.channel === 'reasoning') === isReasoning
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
          tail?.type === 'assistant/chunk'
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
            next.sessionId !== sessionId ||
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
      sessionId: currentSessionId,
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

  setAgentStatus(status: 'idle' | 'running', step?: number, sessionId?: string) {
    const state = this.host.getState()
    const id = sessionId ?? state.sessionId
    const isOther = Boolean(sessionId && state.sessionId && sessionId !== state.sessionId)

    if (status === 'running') {
      const holdOpen = Date.now() < this.busyHoldUntil && (!id || id === state.sessionId)
      const locallyIdle = Boolean(id && this.locallyIdle.has(id))
      const currentEnded =
        !isOther &&
        !turnInProgress(state.events) &&
        state.events.some((item) => item.type === 'turn/end')
      if (!holdOpen && (locallyIdle || currentEnded)) return
      this.markLocalRun(id)
      if (!isOther && !holdOpen) this.markBusyHold()
      const alreadyBusy = Boolean(id && state.busySessions[id])
      const sessions = patchSessionBusyList(state.sessions, id, true)
      if (isOther) {
        // worker 步进会连发 running：busy 集合没变就别 notify，避免侧栏跟着抖
        if ((alreadyBusy || !id) && !sessions) return
        this.host.replace({
          ...(alreadyBusy || !id ? {} : { busySessions: { ...state.busySessions, [id]: true } }),
          ...(sessions ? { sessions } : {}),
        })
        return
      }
      const busySessions =
        alreadyBusy || !id
          ? state.busySessions
          : { ...state.busySessions, [id]: true as const }
      if (
        state.agentStatus === 'running' &&
        state.pending &&
        state.agentStep === step &&
        busySessions === state.busySessions &&
        !sessions
      ) {
        return
      }
      this.host.replace({
        ...(busySessions === state.busySessions ? {} : { busySessions }),
        ...(sessions ? { sessions } : {}),
        agentStatus: 'running',
        agentStep: step,
        pending: true,
      })
      return
    }

    // idle
    this.markLocalIdle(id)
    if (!isOther) {
      this.clearBusyHold()
    }
    const nextBusy = { ...state.busySessions }
    if (id && nextBusy[id]) delete nextBusy[id]
    const busyChanged = Boolean(id && state.busySessions[id])
    const sessions = patchSessionBusyList(state.sessions, id, false)
    if (isOther) {
      if (!busyChanged && !sessions) return
      this.host.replace({
        ...(busyChanged ? { busySessions: nextBusy } : {}),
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
      ...(busyChanged ? { busySessions: nextBusy } : {}),
      ...(sessions ? { sessions } : {}),
      agentStatus: 'idle',
      agentStep: step,
      pending: false,
    })
  }

  applyTurnBusy(sessionId: string, type: 'turn/start' | 'turn/end') {
    const state = this.host.getState()
    const busySessions = { ...state.busySessions }
    if (type === 'turn/start') {
      this.markLocalRun(sessionId)
      busySessions[sessionId] = true
      this.markBusyHold()
    } else {
      this.markLocalIdle(sessionId)
      delete busySessions[sessionId]
      if (sessionId === state.sessionId) {
        this.clearBusyHold()
      }
    }
    const current = sessionId === state.sessionId
    const running = Boolean(busySessions[sessionId])
    const sessions = patchSessionBusyList(state.sessions, sessionId, type === 'turn/start')
    this.host.replace({
      busySessions,
      ...(sessions ? { sessions } : {}),
      ...(current ? { pending: running, agentStatus: running ? 'running' : 'idle' } : {}),
    })
  }

  syncBusyFromSessions(sessions: SessionListItem[]) {
    const state = this.host.getState()
    const busySessions = { ...state.busySessions }
    let changed = false
    const currentId = state.sessionId
    const holdOpen = Date.now() < this.busyHoldUntil
    const presentIds = new Set<string>()
    for (const item of sessions) {
      presentIds.add(item.id)
      if (item.busy) {
        if (this.locallyIdle.has(item.id)) {
          if (busySessions[item.id]) {
            delete busySessions[item.id]
            changed = true
          }
          continue
        }
        if (!busySessions[item.id]) {
          busySessions[item.id] = true
          changed = true
        }
      } else if (busySessions[item.id]) {
        if (item.id === currentId && holdOpen) {
          this.scheduleBusyHoldReconcile()
          continue
        }
        delete busySessions[item.id]
        changed = true
      }
    }
    // 清理已被删除或已不在当前工作区列表中的过期 busySessions 键
    for (const id of Object.keys(busySessions)) {
      if (presentIds.has(id)) continue
      if (id === currentId && holdOpen) {
        this.scheduleBusyHoldReconcile()
        continue
      }
      delete busySessions[id]
      changed = true
    }
    for (const id of [...this.locallyIdle]) {
      if (!presentIds.has(id)) this.locallyIdle.delete(id)
    }
    return changed ? busySessions : null
  }

  /** 按 GET /api/agents/:id 的服务端权威 busy（或已结束的 turn/end 尾事件）校正当前会话呼吸态。 */
  reconcileBusyFromDetail(
    sessionId: string,
    body: SessionPayload,
    events: SessionEvent[],
  ): Partial<SessionViewState> {
    const state = this.host.getState()
    const holdOpen = Date.now() < this.busyHoldUntil && sessionId === state.sessionId
    const isCurrentBusy = Boolean(
      state.busySessions[sessionId] ||
        (sessionId === state.sessionId && (state.pending || state.agentStatus === 'running')),
    )
    if (typeof body.busy === 'boolean') {
      if (!body.busy) {
        if (holdOpen) {
          if (isCurrentBusy) this.scheduleBusyHoldReconcile()
          return {}
        }
        if (!isCurrentBusy) return {}
        this.markLocalIdle(sessionId)
        this.clearBusyHold()
        const busySessions = { ...state.busySessions }
        delete busySessions[sessionId]
        const sessions = patchSessionBusyList(state.sessions, sessionId, false)
        return {
          busySessions,
          ...(sessions ? { sessions } : {}),
          pending: false,
          agentStatus: 'idle',
        }
      }
      if (this.locallyIdle.has(sessionId)) return {}
      if (
        state.busySessions[sessionId] &&
        state.pending &&
        state.agentStatus === 'running'
      ) {
        return {}
      }
      const busySessions = state.busySessions[sessionId]
        ? state.busySessions
        : { ...state.busySessions, [sessionId]: true as const }
      const sessions = patchSessionBusyList(state.sessions, sessionId, true)
      return {
        ...(busySessions === state.busySessions ? {} : { busySessions }),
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
      this.markLocalIdle(sessionId)
      this.clearBusyHold()
      const busySessions = { ...state.busySessions }
      delete busySessions[sessionId]
      const sessions = patchSessionBusyList(state.sessions, sessionId, false)
      return {
        busySessions,
        ...(sessions ? { sessions } : {}),
        pending: false,
        agentStatus: 'idle',
      }
    }
    return {}
  }

  scheduleRecordDetailBump(sessionId: string) {
    if (typeof window === 'undefined' || !sessionId) return
    if (this.recordDetailTimer != null) clearTimeout(this.recordDetailTimer)
    this.recordDetailTimer = setTimeout(() => {
      this.recordDetailTimer = null
      emitAppEvent('fsdb:detail-refresh', { path: '/agents', id: sessionId })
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
    sessionId: string,
    text: string,
    images: Array<{ name: string; mime: string; url: string }>,
  ) {
    const state = this.host.getState()
    if (state.sessionId !== sessionId) return
    if (this.holdPreviousThread) return
    const exists = state.events.some(
      (item) =>
        item.type === 'user/message' &&
        item.ts > Date.now() - 8000 &&
        (item.text === text || matchesOptimisticUserMessage({ text, images }, item)),
    )
    if (exists) return
    this.ingest(sessionId, {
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
