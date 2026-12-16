import type { BoundedMap } from '@biu/web-client/cache'
import type { ChatNode, SessionEvent } from '../session-project.ts'
import type {
  ConversationView,
  SessionCacheEntry,
  SessionListItem,
  SessionPayload,
  SessionViewState,
} from '../session-state-helpers.ts'

export interface SessionStateHost {
  getState(): SessionViewState
  replace(patch: Partial<SessionViewState>): void
}

export interface SessionTrajectoryHost extends SessionStateHost {}

export interface SessionThreadLoaderHost extends SessionStateHost {
  cache: BoundedMap<string, SessionCacheEntry>
  buildNodes(events: SessionEvent[]): ChatNode[]
  flushChunkFrame(): void
  setHoldPreviousThread(hold: boolean): void
  busyFlagsFor(sessionId: string): Pick<SessionViewState, 'pending' | 'agentStatus'>
  reconcileBusyFromDetail(
    sessionId: string,
    body: SessionPayload,
    events: SessionEvent[],
  ): Partial<SessionViewState>
  wantsTrajectory(view?: ConversationView): boolean
  bumpTrajectoryGen(): void
  ensureTrajectory(): Promise<void>
  refreshInbox(sessionId?: string | null): Promise<void>
  leaveMissingSession(sessionId: string): Promise<void>
}

export interface SessionNavigationHost extends SessionStateHost {
  buildNodes(events: SessionEvent[]): ChatNode[]
  flushChunkFrame(): void
  clearBusyHold(): void
  isThreadHydrated(sessionId: string): boolean
  unmarkThreadHydrated(sessionId: string): void
  getInflightRevalidate(sessionId: string): Promise<void> | undefined
  dropCache(sessionId: string): void
  load(sessionId: string, options?: { view?: ConversationView; wait?: boolean }): Promise<void>
  revalidate(sessionId: string, view: ConversationView): Promise<void>
  refreshSessions(opts?: { refresh?: boolean }): Promise<void>
  wantsTrajectory(view?: ConversationView): boolean
  ensureTrajectory(): Promise<void>
}

export interface SessionMutationsHost extends SessionStateHost {
  forgetStaleListBusy(sessions: SessionListItem[]): SessionListItem[]
  syncBusyFromSessions(sessions: SessionListItem[]): Record<string, true> | null
  leaveMissingSession(sessionId: string): Promise<void>
  load(sessionId: string, options?: { view?: ConversationView; wait?: boolean }): Promise<void>
  dropCache(sessionId: string): void
  bumpLoadGen(): void
}

export interface SessionMessagingHost extends SessionStateHost {
  liveView: {
    get(): {
      sessionId: string | null
      sessions: Array<{ id: string; title: string }>
      sessionInspector?: { tab?: string }
    }
  }
  flushChunkFrame(): void
  markBusyHold(): void
  markLocalRun(sessionId: string): void
  markLocalIdle(sessionId: string): void
  paintOutgoingUser(
    sessionId: string,
    content: string,
    pics: Array<{ name: string; mime: string; url: string }>,
  ): void
  setAgentStatus(status: 'idle' | 'running', step?: number, sessionId?: string): void
  ensureSession(): Promise<string>
  load(sessionId: string, options?: { view?: ConversationView; wait?: boolean }): Promise<void>
}
