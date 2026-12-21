import type { BoundedMap } from '@biu/web-client/cache'
import type { HostAgentStateSnapshot } from '@biu/types/session'
import type { ChatNode, SessionEvent } from '../session-project.ts'
import type {
  ConversationView,
  SessionCacheEntry,
  SessionListItem,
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
  applyAgentState(snapshot?: HostAgentStateSnapshot | null): void
  wantsTrajectory(view?: ConversationView): boolean
  bumpTrajectoryGen(): void
  ensureTrajectory(): Promise<void>
  refreshInbox(agentId?: string | null): Promise<void>
  leaveMissingSession(agentId: string): Promise<void>
}

export interface SessionNavigationHost extends SessionStateHost {
  buildNodes(events: SessionEvent[]): ChatNode[]
  flushChunkFrame(): void
  clearTransientTimers(): void
  isThreadHydrated(agentId: string): boolean
  unmarkThreadHydrated(agentId: string): void
  getInflightRevalidate(agentId: string): Promise<void> | undefined
  dropCache(agentId: string): void
  load(agentId: string, options?: { view?: ConversationView; wait?: boolean }): Promise<void>
  revalidate(agentId: string, view: ConversationView): Promise<void>
  refreshSessions(opts?: { refresh?: boolean }): Promise<void>
  refreshApprovals(): Promise<void>
  wantsTrajectory(view?: ConversationView): boolean
  ensureTrajectory(): Promise<void>
  scheduleReviewDwell?(agentId: string): void
  dropAgentActivity?(agentId: string): void
}

export interface SessionMutationsHost extends SessionStateHost {
  owner: object
  hydrateAgentStates(items: ReadonlyArray<SessionListItem>, opts?: { pruneMissing?: boolean }): void
  leaveMissingSession(agentId: string): Promise<void>
  load(agentId: string, options?: { view?: ConversationView; wait?: boolean }): Promise<void>
  dropCache(agentId: string): void
  bumpLoadGen(): void
}

export interface SessionMessagingHost extends SessionStateHost {
  liveView: {
    get(): {
      agentId: string | null
      sessions: Array<{ id: string; title: string }>
      sessionInspector?: { tab?: string }
    }
  }
  flushChunkFrame(): void
  paintOutgoingUser(
    agentId: string,
    content: string,
    pics: Array<{ name: string; mime: string; url: string }>,
  ): void
  applyAgentState(snapshot?: HostAgentStateSnapshot | null): void
  ensureSession(): Promise<string>
  load(agentId: string, options?: { view?: ConversationView; wait?: boolean }): Promise<void>
}
