import type { ActorRoomContext } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import type {
  ChannelAccessMode,
  ChannelAgentActivity,
  ChannelAgentContextMode,
  ChannelAttachment,
  ChannelDetailPayload,
  ChannelMemberType,
  ChannelMemberView,
  ChannelMention,
  ChannelMessageView,
  ChannelReactionSummary,
  ChannelRunDetail,
  ChannelSavedMessageView,
  ChannelSearchHit,
  ChannelSummary,
  ChannelThreadPayload,
  ChannelWebhookView,
  ForumPostStatus,
  GroupChannelKind,
} from '../../shared/channel-types.ts'
import type { ChannelAccessHelper } from '../channel-access.ts'
import type { ChannelAgentRunner } from '../channel-agent-runner.ts'
import type { ChannelDbHandle } from '../channel-db.ts'
import type {
  AgentMeta,
  ChannelLlmResolver,
  ChannelProfile,
  ChannelRow,
  InsertMessageInput,
  MemberRow,
  MessageRow,
} from '../channel-types.ts'
import { ChannelOpsContext, type ChannelAsyncCallbacks } from './context.ts'
import {
  createChannelAsync,
  deleteChannelAsync,
  ensureWorkspaceDefaultChannelAsync,
  getChannelDetailAsync,
  listChannelsAsync,
  openOrCreateDmAsync,
  updateChannelAsync,
} from './channels-crud.ts'
import {
  addMemberAsync,
  addMembersAsync,
  leaveChannelAsync,
  pruneDeletedAgentsAsync,
  pruneRemovedWorkspaceMembersAsync,
  removeMemberAsync,
  updateAgentContextModeAsync,
  updatePreferencesAsync,
} from './members.ts'
import {
  hydrateMessageAsync,
  hydrateMessagesBatchAsync,
  listMessagesAroundAsync,
  listMessagesAsync,
  listMessagesPageAsync,
  listMessagesPageForRowAsync,
} from './messages-hydration.ts'
import {
  editMessageAsync,
  insertMessageAsync,
  notifyMentionedHumansAsync,
  notifyTypingAsync,
  recallMessageAsync,
  sendMessageAsync,
  updateApprovalMessageStatusAsync,
  updateForumPostAsync,
} from './messages.ts'
import { markReadAsync } from './reads-unreads.ts'
import {
  autoNameChannelAsync,
  buildRoomContextAsync,
  cancelRunAsync,
  defaultNameForChannelAsync,
  getRunDetailAsync,
  listActivitiesAsync,
  shouldAutoNameChannelAsync,
  summarizeChannelAsync,
  syncChannelToAgentAsync,
} from './runs-ai.ts'
import { listSavedMessagesAsync, searchMessagesAsync } from './search.ts'
import {
  broadcastChannelSummaryPerViewerAsync,
  buildChannelSummariesForViewersAsync,
  buildSummariesBatchAsync,
  toSummaryAsync,
} from './summaries.ts'
import {
  getThreadAsync,
  listPinnedMessagesAsync,
  setThreadFollowAsync,
  togglePinMessageAsync,
  toggleReactionAsync,
  toggleSaveMessageAsync,
} from './threads-reactions.ts'
import {
  createWebhookAsync,
  deleteWebhookAsync,
  listWebhooksAsync,
  receiveWebhookByTokenAsync,
  rotateWebhookTokenAsync,
  testWebhookAsync,
  updateWebhookAsync,
} from './webhooks.ts'

export type { ChannelAsyncCallbacks }

/**
 * Native async `SqlDriverPort` engine for `core-channels` (equal first-class SQLite + PostgreSQL).
 * Zero `rowid`, zero 2-arg `MAX()`, zero `INSERT OR IGNORE`, zero FTS5 DDL errors on PostgreSQL.
 *
 * Thin façade delegating to domain-focused modules under `./ops/`.
 */
export class ChannelAsyncOps {
  private readonly ops: ChannelOpsContext

  constructor(
    dbHandle: ChannelDbHandle,
    access: ChannelAccessHelper,
    runner: ChannelAgentRunner,
    callbacks: ChannelAsyncCallbacks,
  ) {
    this.ops = new ChannelOpsContext(dbHandle, access, runner, callbacks)
  }

  invalidateDefaultChannelSync(workspaceId?: string) {
    this.ops.invalidateDefaultChannelSync(workspaceId)
  }

  // --- Access / Profile Helpers ---

  resolveAccountProfilesAsync(
    accountIds: Iterable<string>,
    workspaceId?: string,
    existing?: Map<string, ChannelProfile>,
  ): Promise<Map<string, ChannelProfile>> {
    return this.ops.resolveAccountProfilesAsync(accountIds, workspaceId, existing)
  }

  accountLabelAsync(accountId: string, workspaceId?: string): Promise<string> {
    return this.ops.accountLabelAsync(accountId, workspaceId)
  }

  accountAvatarAsync(accountId: string, workspaceId?: string): Promise<string | undefined> {
    return this.ops.accountAvatarAsync(accountId, workspaceId)
  }

  agentMetaAsync(agentId: string): Promise<AgentMeta> {
    return this.ops.agentMetaAsync(agentId)
  }

  isChannelMemberAsync(channelId: string, accountId: string, workspaceId?: string): Promise<MemberRow | null> {
    return this.ops.isChannelMemberAsync(channelId, accountId, workspaceId)
  }

  canReadChannelAsync(channel: ChannelRow, accountId: string): Promise<boolean> {
    return this.ops.canReadChannelAsync(channel, accountId)
  }

  canManageChannelAsync(channel: ChannelRow, accountId: string): Promise<boolean> {
    return this.ops.canManageChannelAsync(channel, accountId)
  }

  requireChannelRowAsync(channelId: string, accountId: string, workspaceId?: string): Promise<ChannelRow> {
    return this.ops.requireChannelRowAsync(channelId, accountId, workspaceId)
  }

  channelHumanAccountIdsAsync(
    channelId: string,
    workspaceId: string,
    isWorkspaceChannel: boolean,
  ): Promise<string[]> {
    return this.ops.channelHumanAccountIdsAsync(channelId, workspaceId, isWorkspaceChannel)
  }

  broadcastToChannelAsync(
    channelId: string,
    workspaceId: string,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    return this.ops.broadcastToChannelAsync(channelId, workspaceId, type, payload)
  }

  // --- Members ---

  loadMemberRowsAsync(channelId: string, workspaceId?: string): Promise<MemberRow[]> {
    return this.ops.loadMemberRowsAsync(channelId, workspaceId)
  }

  mapMemberRowsAsync(
    rows: MemberRow[],
    viewerAccountId: string,
    workspaceId?: string,
    sharedProfiles?: Map<string, ChannelProfile>,
  ): Promise<ChannelMemberView[]> {
    return this.ops.mapMemberRowsAsync(rows, viewerAccountId, workspaceId, sharedProfiles)
  }

  listMembersAsync(
    channelId: string,
    viewerAccountId?: string,
    workspaceId?: string,
    sharedProfiles?: Map<string, ChannelProfile>,
  ): Promise<ChannelMemberView[]> {
    return this.ops.listMembersAsync(channelId, viewerAccountId, workspaceId, sharedProfiles)
  }

  addMemberAsync(
    channelId: string,
    memberType: ChannelMemberType,
    memberId: string,
    contextMode?: ChannelAgentContextMode,
  ): Promise<ChannelMemberView[]> {
    return addMemberAsync(this.ops, channelId, memberType, memberId, contextMode)
  }

  addMembersAsync(
    channelId: string,
    memberType: ChannelMemberType,
    memberIds: string[],
    contextMode?: ChannelAgentContextMode,
  ): Promise<{
    members: ChannelMemberView[]
    addedIds: string[]
    skippedExistingIds: string[]
    skippedForbiddenIds: string[]
  }> {
    return addMembersAsync(this.ops, channelId, memberType, memberIds, contextMode)
  }

  updateAgentContextModeAsync(
    channelId: string,
    agentId: string,
    contextMode: ChannelAgentContextMode,
  ): Promise<ChannelMemberView[]> {
    return updateAgentContextModeAsync(this.ops, channelId, agentId, contextMode)
  }

  removeMemberAsync(
    channelId: string,
    memberType: ChannelMemberType,
    memberId: string,
  ): Promise<ChannelMemberView[]> {
    return removeMemberAsync(this.ops, channelId, memberType, memberId)
  }

  pruneDeletedAgentsAsync(channelId?: string): Promise<string[]> {
    return pruneDeletedAgentsAsync(this.ops, channelId)
  }

  pruneRemovedWorkspaceMembersAsync(opts?: {
    channelId?: string
    workspaceId?: string
    accountId?: string
    affectedChannelIds?: string[]
  }): Promise<string[]> {
    return pruneRemovedWorkspaceMembersAsync(this.ops, opts)
  }

  // --- Summaries ---

  setThreadFollowStateAsync(
    txOrDriver: SqlDriverPort | SqlTx,
    channelId: string,
    rootMsgId: string,
    accountId: string,
    state: 'follow' | 'mute',
    opts?: { onlyIfUnset?: boolean },
  ): Promise<void> {
    return this.ops.setThreadFollowStateAsync(txOrDriver, channelId, rootMsgId, accountId, state, opts)
  }

  isFollowingThreadAsync(
    channelId: string,
    rootMsgId: string,
    viewerAccountId: string,
    workspaceId?: string,
  ): Promise<boolean> {
    return this.ops.isFollowingThreadAsync(channelId, rootMsgId, viewerAccountId, workspaceId)
  }

  buildSummariesBatchAsync(
    rows: ChannelRow[],
    viewerAccountId: string,
    preloadedMembersByChannel?: Map<string, MemberRow[]>,
    sharedProfiles?: Map<string, ChannelProfile>,
  ): Promise<ChannelSummary[]> {
    return buildSummariesBatchAsync(this.ops, rows, viewerAccountId, preloadedMembersByChannel, sharedProfiles)
  }

  toSummaryAsync(
    row: ChannelRow,
    viewerAccountId: string,
    preloadedMembers?: MemberRow[],
    sharedProfiles?: Map<string, ChannelProfile>,
  ): Promise<ChannelSummary> {
    return toSummaryAsync(this.ops, row, viewerAccountId, preloadedMembers, sharedProfiles)
  }

  broadcastChannelSummaryPerViewerAsync(ch: ChannelRow, accountIds?: string[]): Promise<void> {
    return broadcastChannelSummaryPerViewerAsync(this.ops, ch, accountIds)
  }

  buildChannelSummariesForViewersAsync(
    ch: ChannelRow,
    viewerAccountIds: string[],
  ): Promise<Map<string, ChannelSummary>> {
    return buildChannelSummariesForViewersAsync(this.ops, ch, viewerAccountIds)
  }

  // --- Messages & Hydration ---

  hydrateMessagesBatchAsync(
    rows: MessageRow[],
    lookup?: Map<string, MessageRow>,
    workspaceId?: string,
    viewerAccountId?: string,
    sharedProfiles?: Map<string, ChannelProfile>,
  ): Promise<ChannelMessageView[]> {
    return hydrateMessagesBatchAsync(this.ops, rows, lookup, workspaceId, viewerAccountId, sharedProfiles)
  }

  hydrateMessageAsync(
    row: MessageRow,
    lookup?: Map<string, MessageRow>,
    workspaceId?: string,
    viewerAccountId?: string,
  ): Promise<ChannelMessageView> {
    return hydrateMessageAsync(this.ops, row, lookup, workspaceId, viewerAccountId)
  }

  listMessagesPageForRowAsync(
    ch: ChannelRow,
    viewerAccountId: string,
    limit = 100,
    beforeSeq?: number,
    sharedProfiles?: Map<string, ChannelProfile>,
  ): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
    return listMessagesPageForRowAsync(this.ops, ch, viewerAccountId, limit, beforeSeq, sharedProfiles)
  }

  listMessagesPageAsync(
    channelId: string,
    viewerAccountId?: string,
    limit = 100,
    beforeSeq?: number,
  ): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
    return listMessagesPageAsync(this.ops, channelId, viewerAccountId, limit, beforeSeq)
  }

  listMessagesAroundAsync(
    channelId: string,
    aroundMsgId: string,
    viewerAccountId?: string,
    limit = 60,
  ): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
    return listMessagesAroundAsync(this.ops, channelId, aroundMsgId, viewerAccountId, limit)
  }

  listMessagesAsync(
    channelId: string,
    viewerAccountId?: string,
    limit = 100,
    beforeSeq?: number,
  ): Promise<ChannelMessageView[]> {
    return listMessagesAsync(this.ops, channelId, viewerAccountId, limit, beforeSeq)
  }

  insertMessageAsync(input: InsertMessageInput, workspaceId?: string): Promise<ChannelMessageView> {
    return insertMessageAsync(this.ops, input, workspaceId)
  }

  editMessageAsync(channelId: string, messageId: string, text: string): Promise<ChannelMessageView> {
    return editMessageAsync(this.ops, channelId, messageId, text)
  }

  updateForumPostAsync(
    channelId: string,
    messageId: string,
    patch: { text?: string; postTitle?: string; postTags?: string[]; postStatus?: ForumPostStatus },
  ): Promise<ChannelMessageView> {
    return updateForumPostAsync(this.ops, channelId, messageId, patch)
  }

  recallMessageAsync(channelId: string, messageId: string): Promise<ChannelMessageView> {
    return recallMessageAsync(this.ops, channelId, messageId)
  }

  notifyMentionedHumansAsync(
    channel: ChannelRow,
    message: ChannelMessageView,
    mentions: ChannelMention[],
    channelHumans: Array<{ id: string; name: string }>,
  ): Promise<void> {
    return notifyMentionedHumansAsync(this.ops, channel, message, mentions, channelHumans)
  }

  notifyTypingAsync(channelId: string): Promise<{ ok: true }> {
    return notifyTypingAsync(this.ops, channelId)
  }

  sendMessageAsync(
    channelId: string,
    input: {
      text: string
      replyToId?: string
      threadRootId?: string
      mentions?: ChannelMention[]
      attachments?: ChannelAttachment[]
      postTitle?: string
      postTags?: string[]
      postStatus?: ForumPostStatus
      viaAgentId?: string
      suppressAgentTrigger?: boolean
    },
  ): Promise<{ message: ChannelMessageView; triggeredRunIds: string[] }> {
    return sendMessageAsync(this.ops, channelId, input)
  }

  updateApprovalMessageStatusAsync(
    channelId: string,
    approvalId: string,
    status: 'allowed' | 'denied',
    targetAccountId: string,
    workspaceId?: string,
  ): Promise<void> {
    return updateApprovalMessageStatusAsync(this.ops, channelId, approvalId, status, targetAccountId, workspaceId)
  }

  // --- Threads, Reactions, Pins, Saves ---

  getThreadAsync(channelId: string, rootMsgId: string): Promise<ChannelThreadPayload> {
    return getThreadAsync(this.ops, channelId, rootMsgId)
  }

  setThreadFollowAsync(
    channelId: string,
    rootMsgId: string,
    follow: boolean,
  ): Promise<{ ok: true; channelId: string; rootMessageId: string; following: boolean }> {
    return setThreadFollowAsync(this.ops, channelId, rootMsgId, follow)
  }

  toggleReactionAsync(
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<{ channelId: string; messageId: string; reactions: ChannelReactionSummary[] }> {
    return toggleReactionAsync(this.ops, channelId, messageId, emoji)
  }

  togglePinMessageAsync(channelId: string, messageId: string): Promise<ChannelMessageView> {
    return togglePinMessageAsync(this.ops, channelId, messageId)
  }

  listPinnedMessagesAsync(channelId: string): Promise<ChannelMessageView[]> {
    return listPinnedMessagesAsync(this.ops, channelId)
  }

  toggleSaveMessageAsync(
    channelId: string,
    messageId: string,
  ): Promise<{ ok: true; saved: boolean; messageId: string }> {
    return toggleSaveMessageAsync(this.ops, channelId, messageId)
  }

  // --- Search & Saved ---

  listSavedMessagesAsync(): Promise<ChannelSavedMessageView[]> {
    return listSavedMessagesAsync(this.ops)
  }

  searchMessagesAsync(opts: {
    q: string
    channelId?: string
    senderId?: string
    limit?: number
  }): Promise<ChannelSearchHit[]> {
    return searchMessagesAsync(this.ops, opts)
  }

  // --- Reads & Unreads ---

  markReadAsync(channelId: string, upToSeq?: number): Promise<{ ok: true; channelId: string; lastReadSeq: number }> {
    return markReadAsync(this.ops, channelId, upToSeq)
  }

  // --- Channel Lifecycle ---

  ensureWorkspaceDefaultChannelAsync(workspaceId: string, accountId: string): Promise<void> {
    return ensureWorkspaceDefaultChannelAsync(this.ops, workspaceId, accountId)
  }

  listChannelsAsync(): Promise<ChannelSummary[]> {
    return listChannelsAsync(this.ops)
  }

  openOrCreateDmAsync(targetAccountId: string): Promise<ChannelDetailPayload> {
    return openOrCreateDmAsync(this.ops, targetAccountId)
  }

  createChannelAsync(input: {
    name?: string
    topic?: string
    kind?: GroupChannelKind
    accessMode?: ChannelAccessMode
    forumTags?: string[]
    memberAccountIds?: string[]
    agentIds?: string[]
    agentContextMode?: ChannelAgentContextMode
  }): Promise<ChannelDetailPayload> {
    return createChannelAsync(this.ops, input)
  }

  updateChannelAsync(
    channelId: string,
    patch: {
      name?: string
      topic?: string
      accessMode?: ChannelAccessMode
      kind?: GroupChannelKind
      forumTags?: string[]
    },
  ): Promise<ChannelSummary> {
    return updateChannelAsync(this.ops, channelId, patch)
  }

  deleteChannelAsync(channelId: string): Promise<{ ok: true; id: string }> {
    return deleteChannelAsync(this.ops, channelId)
  }

  getChannelDetailAsync(channelId: string, limit = 100): Promise<ChannelDetailPayload> {
    return getChannelDetailAsync(this.ops, channelId, limit)
  }

  updatePreferencesAsync(
    channelId: string,
    patch: { muted?: boolean; pinned?: boolean; hidden?: boolean },
  ): Promise<ChannelSummary> {
    return updatePreferencesAsync(this.ops, channelId, patch)
  }

  leaveChannelAsync(channelId: string): Promise<{ ok: true; channelId: string }> {
    return leaveChannelAsync(this.ops, channelId)
  }

  // --- Webhooks ---

  listWebhooksAsync(channelId: string): Promise<ChannelWebhookView[]> {
    return listWebhooksAsync(this.ops, channelId)
  }

  createWebhookAsync(
    channelId: string,
    input: { name: string; autoTriggerAgentId?: string },
  ): Promise<ChannelWebhookView> {
    return createWebhookAsync(this.ops, channelId, input)
  }

  updateWebhookAsync(
    channelId: string,
    webhookId: string,
    patch: { name?: string; enabled?: boolean; autoTriggerAgentId?: string },
  ): Promise<ChannelWebhookView> {
    return updateWebhookAsync(this.ops, channelId, webhookId, patch)
  }

  rotateWebhookTokenAsync(channelId: string, webhookId: string): Promise<ChannelWebhookView> {
    return rotateWebhookTokenAsync(this.ops, channelId, webhookId)
  }

  deleteWebhookAsync(channelId: string, webhookId: string): Promise<{ ok: true; id: string }> {
    return deleteWebhookAsync(this.ops, channelId, webhookId)
  }

  testWebhookAsync(
    channelId: string,
    webhookId: string,
  ): Promise<{ message: ChannelMessageView; triggeredRunIds: string[] }> {
    return testWebhookAsync(this.ops, channelId, webhookId)
  }

  receiveWebhookByTokenAsync(
    rawToken: string,
    payload: {
      text?: unknown
      content?: unknown
      message?: unknown
      title?: unknown
      username?: unknown
      senderName?: unknown
      threadRootId?: unknown
      rawBody?: unknown
    },
  ): Promise<{ ok: true; message: ChannelMessageView; triggeredRunIds: string[] }> {
    return receiveWebhookByTokenAsync(this.ops, rawToken, payload)
  }

  // --- Agent Runs / AI ---

  listActivitiesAsync(channelId: string, viewerAccountId?: string): Promise<ChannelAgentActivity[]> {
    return listActivitiesAsync(this.ops, channelId, viewerAccountId)
  }

  getRunDetailAsync(channelId: string, runId: string): Promise<ChannelRunDetail> {
    return getRunDetailAsync(this.ops, channelId, runId)
  }

  cancelRunAsync(channelId: string, runId: string): Promise<{ ok: true; runId: string }> {
    return cancelRunAsync(this.ops, channelId, runId)
  }

  buildRoomContextAsync(channelId: string, workspaceId: string): Promise<ActorRoomContext> {
    return buildRoomContextAsync(this.ops, channelId, workspaceId)
  }

  defaultNameForChannelAsync(channelId: string, workspaceId?: string): Promise<string> {
    return defaultNameForChannelAsync(this.ops, channelId, workspaceId)
  }

  syncChannelToAgentAsync(
    channelId: string,
    agentId: string,
    messageId?: string,
  ): Promise<{ ok: true; agentId: string; syncedText: string }> {
    return syncChannelToAgentAsync(this.ops, channelId, agentId, messageId)
  }

  summarizeChannelAsync(
    channelId: string,
    resolveLlmClient: ChannelLlmResolver,
    opts?: { unreadOnly?: boolean },
  ): Promise<{ summary: string; messageCount: number; scopeLabel: string }> {
    return summarizeChannelAsync(this.ops, channelId, resolveLlmClient, opts)
  }

  autoNameChannelAsync(channelId: string, resolveLlmClient: ChannelLlmResolver): Promise<ChannelSummary> {
    return autoNameChannelAsync(this.ops, channelId, resolveLlmClient)
  }

  shouldAutoNameChannelAsync(channelId: string, row: ChannelRow): Promise<boolean> {
    return shouldAutoNameChannelAsync(this.ops, channelId, row)
  }
}
