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
  MAX_SPAWN_VISUAL_DEPTH,
  UNGROUPED_PROJECT_KEY,
  mostRecentAgentId,
  buildSessionSpawnTree,
  buildSidebarSections,
  collectSpawnAncestorIds,
  collectSpawnDescendantSessions,
  compareSessionRows,
  filterSidebarSessions,
  findSessionExpandKeys,
  countRaceGroupSessions,
  countSidebarGroupSessions,
  countSidebarSectionSessions,
  countWorktreeGroupSessions,
  flattenSessionSpawnTree,
  aggregateRaceGroupStatus,
  aggregateSessionsStatus,
  aggregateSpawnNodeDescendantsStatus,
  isPipelineBranch,
  parsePipelineBranchName,
  summarizePipelineLoopProgress,
  summarizePipelineProgress,
  parseRaceBranchTopic,
  pipelineGroupKey,
  pipelineLoopGroupKey,
  pipelineLoopIterKey,
  raceGroupKey,
  resolveSpawnParentId,
  sessionActivityAt,
  spawnGroupKey,
  folderNameFromPath,
  resolveSessionWorktreeMeta,
  worktreeGroupKey,
  type BuildSessionSpawnTreeOptions,
  type BuildSidebarSectionsOptions,
  type FlattenedSpawnTreeRow,
  type PipelineLoopProgressSummary,
  type PipelineProgressSummary,
  type PipelineStepRuntimeStatus,
  type ResolvedSessionWorktreeMeta,
  type SessionExpandTargetKeys,
  type SessionPipelineGroup,
  type SessionPipelineLoopGroup,
  type SessionPipelineLoopIteration,
  type SessionPipelineStep,
  type SessionRaceGroup,
  type SessionSidebarGroup,
  type SessionSpawnTreeNode,
  type SessionWorktreeGroup,
  type SidebarGroupKind,
  type SidebarSection,
  type SidebarSectionKind,
  type SidebarSessionFilterOptions,
  type SidebarSessionQuickFilter,
  type SidebarSessionStarredFilter,
  type SidebarSessionStatusFilter,
} from './session-groups.ts'
export type { GitWorktreeStatus } from '@biu/types/session'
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
  AGENT_REVIEWED_STORAGE_KEY,
  REVIEW_DWELL_MS,
  agentStatesEqual,
  applyHostAgentState,
  applyHostAgentStateBatch,
  deriveAgentActivityState,
  deriveAgentStatesRecord,
  formatAgentActivitySummary,
  getAgentCoarseState,
  getAgentCoarseSummaryVersion,
  getAgentEngine,
  getAgentStatus,
  getAgentStatusesSnapshot,
  getAgentTerminalBinding,
  getWaitingAgentCount,
  isAgentBusy,
  isAgentStateActive,
  isErrorEndReason,
  isErrorTurnEndReason,
  markAgentReviewed,
  readAgentReviewedAt,
  readAgentReviewedRevision,
  subscribeAgentCoarseState,
  subscribeAgentCoarseSummary,
  subscribeAgentStatus,
  subscribeWaitingAgentCount,
  switchAgentEngine,
  useAgentCoarseState,
  useAgentStatus,
  useWaitingAgentCount,
  writeAgentReviewedAt,
  type AgentActivityState,
  type AgentCoarseStateSnapshot,
  type AgentEngineSpec,
  type AgentRuntimeKind,
  type AgentStateBatchItem,
  type AgentStatusMascot,
  type AgentStatusSnapshot,
  type AgentTerminalEngineBinding,
  type AgentWaitingSource,
  type HostAgentState,
  type HostAgentStateSnapshot,
  type SwitchEngineRequest,
  type SwitchEngineResponse,
} from './agent-activity-state.ts'
export { SESSION_LOAD_TURNS }
export function resetSessionsListGet() {
  resetRawSessionsListGet()
  invalidateSessionInboxCache()
}
export {
  SESSION_TAIL_TURNS,
  TRAJECTORY_TAIL_TURNS,
  turnInProgress,
  hydrateSessionDeltaEvent,
  applySessionEvent,
  preserveSessionsWorktreeStatus,
  preserveWorktreeStatus,
  type ApprovalItem,
  type SessionAgentCreator,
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
