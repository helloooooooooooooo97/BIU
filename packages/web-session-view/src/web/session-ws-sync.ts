import { emitAppEvent, onAppEvent } from '@biu/biu-ui/app-events'
import type { ChatNode, SessionEvent } from './session-project.ts'
import {
  BUSY_HOLD_MS,
  forgetStaleListBusy,
  hydrateSessionDeltaEvent,
  patchSessionBusyList,
  patchStreamingNodes,
  patchStreamingToolCall,
  turnInProgress,
  upsertEvent,
  type SessionListItem,
  type SessionPayload,
  type SessionViewState,
} from './session-state-helpers.ts'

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
  private sessionsRefreshTimer: ReturnType<typeof setTimeout> | null = null
  private sessionsRefreshForce = false
  private recordDetailTimer: ReturnType<typeof setTimeout> | null = null
  private busyReconcileTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly host: SessionRealtimeHost) {}

  dispose() {
    if (this.sessionsRefreshTimer != null) clearTimeout(this.sessionsRefreshTimer)
    if (this.recordDetailTimer != null) clearTimeout(this.recordDetailTimer)
    if (this.busyReconcileTimer != null) clearTimeout(this.busyReconcileTimer)
    if (this.chunkRaf != null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.chunkRaf)
      else clearTimeout(this.chunkRaf)
      this.chunkRaf = null
    }
    this.sessionsRefreshTimer = null
    this.recordDetailTimer = null
    this.busyReconcileTimer = null
  }

  resetWorkspace() {
    this.locallyIdle.clear()
    this.busyHoldUntil = 0
    this.clearBusyReconcileTimer()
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
    const state = this.host.getState()
    const existingList = state.sessionId === sessionId ? state.events : []
    const event = hydrateSessionDeltaEvent(existingList, rawEvent)
    if (event.type === 'turn/end' || event.type === 'turn/start') {
      this.applyTurnBusy(sessionId, event.type)
    }
    const latest = this.host.getState()
    if (latest.sessionId && latest.sessionId !== sessionId) {
      // 其他会话的流式 token / tool 预览不触发全量 GET /api/agents，避免多用户流式输出形成惊群
      if (event.type === 'assistant/chunk' || (event.type === 'tool/call' && event.partial)) return
      this.scheduleRefreshSessions()
      return
    }
    // 切会话过渡期仍挂着上一段 nodes，勿把新 session 的流式事件混进去。
    // 空壳（还没套上旧画面）可以立刻吃本 session 的事件，否则发送后要等 revalidate 才出现用户气泡。
    if (latest.switchingSession) {
      void this.host.refreshSessions()
      if (latest.sessionId !== sessionId) return
      if (this.holdPreviousThread) return
    }
    if (event.type === 'assistant/chunk') {
      this.ingestChunk(sessionId, event)
      return
    }
    if (event.type === 'tool/call' && event.partial) {
      this.ingestToolPreview(sessionId, event)
      return
    }
    this.flushChunkFrame()
    const cur = this.host.getState()
    const base = cur.sessionId === sessionId ? cur.events : []
    const dropPartialTools =
      event.type === 'step/end' ||
      event.type === 'turn/end' ||
      (event.type === 'assistant/message' && !event.tool_calls?.length)
    const cleaned = dropPartialTools
      ? base.filter((item) => !(item.type === 'tool/call' && item.partial))
      : base
    const withoutOptimistic =
      event.type === 'user/message'
        ? cleaned.filter(
            (item) => !(item.type === 'user/message' && item.seq < 0 && item.text === event.text),
          )
        : cleaned
    const events = upsertEvent(withoutOptimistic, event)
    this.host.replace({
      sessionId,
      events,
      nodes: this.host.buildNodes(events),
      error: undefined,
    })
    this.host.stashCurrent()
    if (event.type === 'user/message' || event.type === 'turn/end') this.scheduleRecordDetailBump(sessionId)
    // 检查器打开后 trajectoryLive=true：即使 URL 仍是 chat 也要刷新右侧轨迹
    if (this.host.wantsTrajectory()) void this.host.refreshTrajectoryIndex()
    this.scheduleRefreshSessions()
  }

  private ingestToolPreview(sessionId: string, event: Extract<SessionEvent, { type: 'tool/call' }>) {
    const cur = this.host.getState()
    const events = upsertEvent(cur.sessionId === sessionId ? cur.events : [], event)
    const nodes = patchStreamingToolCall(cur.nodes, event) ?? this.host.buildNodes(events)
    this.host.setStateSilent({
      ...cur,
      sessionId,
      events,
      nodes,
      error: undefined,
    })
    this.scheduleChunkNotify()
  }

  private ingestChunk(sessionId: string, event: Extract<SessionEvent, { type: 'assistant/chunk' }>) {
    const cur = this.host.getState()
    const events = upsertEvent(cur.sessionId === sessionId ? cur.events : [], event)
    const chunk = events.at(-1)
    const nodes =
      chunk?.type === 'assistant/chunk'
        ? patchStreamingNodes(cur.nodes, chunk)
        : this.host.buildNodes(events)
    this.host.setStateSilent({
      ...cur,
      sessionId,
      events,
      nodes,
      error: undefined,
    })
    this.scheduleChunkNotify()
  }

  private scheduleChunkNotify() {
    if (this.chunkRaf != null) return
    const schedule =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number
    this.chunkRaf = schedule(() => {
      this.chunkRaf = null
      this.host.notifyListeners()
    }) as number
  }

  private flushChunkFrame() {
    if (this.chunkRaf == null) return
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.chunkRaf)
    else clearTimeout(this.chunkRaf)
    this.chunkRaf = null
    this.host.notifyListeners()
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
      emitAppEvent('fsdb:change', { scope: 'records', path: '/agents' })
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
      (item) => item.type === 'user/message' && item.text === text && item.ts > Date.now() - 8000,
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
      const scope = typeof detail.scope === 'string' ? detail.scope : undefined
      if (scope && scope !== 'records') return
      const path = typeof detail.path === 'string' ? detail.path.trim() : ''
      if (path && path !== '/agents' && !path.startsWith('/agents/')) return
    }
    onRefresh()
  })
}
