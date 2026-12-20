import type { Context } from 'cordis'
import { ensureSessionViewLocales } from './locales/index.ts'
import { invalidateSessionInboxCache } from './session-http-api.ts'
import {
  SESSION_LOAD_TURNS,
  resetSessionsListGet as resetRawSessionsListGet,
} from './sessions-list.ts'
import { SessionViewService } from './session-view/service.ts'

ensureSessionViewLocales()

export type { AppRoute, RouteView, InspectorCenterKind, WorkbenchContentRoute } from './session-route.ts'
export {
  parseAppPath,
  isKnownAppPath,
  isWorkbenchAppPath,
  workbenchAppPath,
  sessionWorkbenchPath,
  parseDbPathToWorkbenchContent,
  buildDbPathFromWorkbenchContent,
  isSessionAppPath,
  sessionAppPath,
  isChannelAppPath,
  channelAppPath,
  buildAppPath,
  routeFromState,
  parseDatabaseRest,
  isLegacyDatabasePath,
  encodeCollectionSeg,
  decodeCollectionSeg,
} from './session-route.ts'
export {
  compactSessionEvents,
  projectNodes,
  reuseStableNodes,
  formatTokens,
  formatTrajectoryUsage,
  sumTrajectoryRowUsage,
  sumUsageParts,
  type ChatNode,
  type ChatAssistantPart,
  type ChatThinkPart,
  type ChatReplyPart,
  type ChatStepStat,
  type ChatToolPart,
  type DerivedMessage,
  type SessionEvent,
  type TrajectoryRow,
  type TrajectoryUsage,
} from './session-project.ts'
export {
  UNGROUPED_PROJECT_KEY,
  mostRecentAgentId,
  buildSidebarSections,
  compareSessionRows,
  sessionActivityAt,
  folderNameFromPath,
  type SessionSidebarGroup,
  type SidebarGroupKind,
  type SidebarSection,
  type SidebarSectionKind,
} from './session-groups.ts'
export { useSidebarCollapseStore } from './sidebar-collapse-store.ts'
export {
  useSidebarPersistStore,
  getSidebarPersist,
  setSidebarPersist,
  SIDEBAR_PERSIST,
} from './sidebar-persist.ts'
export {
  subscribeChatOutline,
  getChatOutlineFilter,
  setChatOutlineFilter,
  deriveChatOutline,
  requestChatOutlineGo,
  nodeIdFromOutlineEvent,
  type ChatOutlineFilter,
  type ChatOutlineItem,
} from './chat-outline.ts'
export {
  SIDEBAR_MASCOT_INTRO_MS,
  markSidebarMascotFresh,
  remainingSidebarMascotIntroMs,
  clearSidebarMascotFresh,
} from './session-mascot-fresh.ts'
export {
  isAgentBusy,
  resetAgentBusyMap,
  subscribeAgentBusy,
  syncAgentBusyMap,
  useAgentBusy,
} from './agent-busy-store.ts'
export {
  REVIEW_DWELL_MS,
  buildAgentStatusMap,
  deriveAgentActivityState,
  deriveAgentStatesRecord,
  formatAgentActivitySummary,
  isErrorEndReason,
  readAgentReviewedAt,
  writeAgentReviewedAt,
  type AgentActivityState,
  type AgentSessionIdentity,
  type AgentStatusSnapshot,
  type BuildAgentStatusMapInput,
  type DeriveAgentActivityStateInput,
} from './agent-activity-state.ts'
export { SESSION_LOAD_TURNS }
export function resetSessionsListGet() {
  resetRawSessionsListGet()
  invalidateSessionInboxCache()
}
export {
  SESSION_TAIL_TURNS,
  TRAJECTORY_TAIL_TURNS,
  BUSY_HOLD_MS,
  turnInProgress,
  hydrateSessionDeltaEvent,
  applySessionEvent,
  type ApprovalItem,
  type SessionListItem,
  type ConversationView,
  type ApprovalMode,
  type ApprovalScope,
  type InboxKind,
  type InboxQueueItem,
  type UsageTrendPoint,
  type UsageTrend,
  type SessionViewState,
} from './session-state-helpers.ts'
export { SessionViewService } from './session-view/service.ts'
export {
  bindSessionView,
  useSessionViewValue,
  type BoundSessionViewHook,
} from './session-view/hooks.ts'
export {
  captureLiveUiContext,
  getWorkbenchClientId,
  registerWorkbenchLiveContextProvider,
  resetWorkbenchClientIdForTests,
  type WorkbenchLiveContextSnapshot,
} from './live-ui-context.ts'

export const name = 'session-view'
export const inject = [] as const

export function apply(ctx: Context) {
  new SessionViewService(ctx)
}
