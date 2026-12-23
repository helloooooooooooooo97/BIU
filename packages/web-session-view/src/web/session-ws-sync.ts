import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import type { ChatNode, SessionEvent } from './session-project.ts'
import {
  applySessionEvent,
  hydrateSessionDeltaEvent,
  matchesOptimisticUserMessage,
  patchStreamingNodes,
  patchStreamingToolCall,
  upsertEvent,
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
  /** 切会话时画面还是上一段：ingest 不能往旧 events 上叠新 session */
  private holdPreviousThread = false
  private chunkRaf: number | null = null
  private pendingStreamEvents: Array<{ agentId: string; event: SessionEvent }> = []
  private trajRefreshTimer: ReturnType<typeof setTimeout> | null = null
  private lastTrajRefreshAt = 0
  private sessionsRefreshTimer: ReturnType<typeof setTimeout> | null = null
  private sessionsRefreshForce = false
  private recordDetailTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(private readonly host: SessionRealtimeHost) {}

  dispose() {
    this.disposed = true
    if (this.sessionsRefreshTimer != null) clearTimeout(this.sessionsRefreshTimer)
    if (this.recordDetailTimer != null) clearTimeout(this.recordDetailTimer)
    this.clearTrajRefreshTimer()
    this.cancelChunkFrame()
    this.pendingStreamEvents.length = 0
    this.sessionsRefreshTimer = null
    this.recordDetailTimer = null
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

  clearTransientTimers() {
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

  ingest(agentId: string, rawEvent: SessionEvent) {
    if (this.disposed || !rawEvent || typeof rawEvent !== 'object') return
    const streamPreview = isStreamingPreviewEvent(rawEvent)
    const wantsSessionListRefresh = !streamPreview && shouldRefreshSessionsForEvent(rawEvent)
    const latest = this.host.getState()
    if (latest.agentId && latest.agentId !== agentId) {
      // PERF-06: Background non-active agent events must not trigger GET /api/agents polling storms;
      // sidebar statuses update in-place via WS `agent/state-batch`.
      return
    }
    if (latest.switchingSession) {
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
