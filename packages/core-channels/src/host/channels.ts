import type { Context } from 'cordis'
import type { SqliteDbHandle } from '@biu/host-runtime/sqlite-bridge'
import { isVitestRuntime } from '@biu/host-runtime/env'
import { BoundedMap } from '@biu/web-client/cache'
import type { CollectionSpec } from '@biu/type-file-system'
import type { LlmConfig } from '@biu/host-llm'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import {
  getBlobPort,
  getObservabilityPort,
  getSqlDriverPort,
  type BlobStorePort,
  type ObservabilityPort,
  type SqlDriverPort,
} from '@biu/host-runtime/ports'
import type { TenantRevokedEvent } from '@biu/host-runtime/tenant-state'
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
} from '../shared/channel-types.ts'
import { channelsCollection } from './channels-collection.ts'
import { ChannelAccessHelper } from './channel-access.ts'
import { ChannelAgentRunner } from './channel-agent-runner.ts'
import { ChannelAttachmentStore } from './channel-attachments.ts'
import { ChannelAsyncOps } from './channel-async-ops.ts'
import { ChannelDbHandle } from './channel-db.ts'
import { createChannelLlmResolver, registerChannelHttpRoutes } from './channel-http-routes.ts'
import type { ChannelLlmResolver, ChannelRow } from './channel-types.ts'

export {
  MAX_CHANNEL_HANDOFF_HOPS,
  MAX_CHANNEL_UPLOAD_BYTES,
  buildReadonlySessionContextSummary,
  formatIncomingWebhookText,
  normalizeAgentContextMode,
  redactChannelRunEvents,
  resolveMentionedAgents,
  sniffChannelVisionMime,
  type ChannelLlmResolver,
} from './channel-types.ts'

const MAX_AUTO_NAMED_ATTEMPTED = 4096
const LARGE_CHANNEL_BROADCAST_THRESHOLD = 32
const LARGE_CHANNEL_READ_COALESCE_MS = 1500
const LARGE_CHANNEL_MAX_MEMBER_READ_PER_FLUSH = 3
const TYPING_PER_USER_THROTTLE_MS = 2500
const LARGE_CHANNEL_TYPING_USER_THROTTLE_MS = 3500
const LARGE_CHANNEL_TYPING_MAX_PER_WINDOW = 3
const MAX_TYPING_TRACKED_KEYS = 4096
const MAX_TYPING_TRACKED_CHANNELS = 1024

type PendingMemberReadUpdate = {
  accountId: string
  lastReadSeq: number
  name: string
  avatar?: string
}

type PendingMemberReadBatch = {
  workspaceId: string
  audience: string[]
  timer: ReturnType<typeof setTimeout>
  updates: Map<string, PendingMemberReadUpdate>
}

export class ChannelService {
  private readonly dbHandle: ChannelDbHandle
  private readonly access: ChannelAccessHelper
  private readonly attachments: ChannelAttachmentStore
  private readonly runner: ChannelAgentRunner
  private readonly asyncOps: ChannelAsyncOps
  private readonly autoNamedAttempted = new Set<string>()
  private readonly pendingMemberReads = new Map<string, PendingMemberReadBatch>()
  private readonly typingLastSentByActor = new BoundedMap<string, number>(MAX_TYPING_TRACKED_KEYS)
  private readonly typingWindowByChannel = new BoundedMap<string, { windowStart: number; count: number }>(
    MAX_TYPING_TRACKED_CHANNELS,
  )
  private disposeCallbacks: Array<() => void> = []

  constructor(
    private ctx: Context,
    private resolveLlmClient: ChannelLlmResolver,
    opts?: { db?: SqliteDbHandle; sqlDriver?: SqlDriverPort; blob?: BlobStorePort },
  ) {
    this.dbHandle = new ChannelDbHandle(opts?.db ?? null, opts?.sqlDriver ?? (opts?.db ? null : (getSqlDriverPort(ctx) ?? null)))
    if (!opts?.db && !opts?.sqlDriver && typeof ctx.inject === 'function') {
      const injectedDriver = ctx.inject(['sqlDriver'], (innerCtx) => {
        const next = getSqlDriverPort(innerCtx)
        if (!next) return
        this.dbHandle.setSqlDriver(next)
        return () => {
          this.dbHandle.setSqlDriver(null)
        }
      }) as { dispose?: () => unknown } | (() => unknown) | undefined
      if (injectedDriver) {
        this.disposeCallbacks.push(() => {
          if (typeof injectedDriver === 'function') injectedDriver()
          else if (typeof injectedDriver.dispose === 'function') injectedDriver.dispose()
        })
      }
    }
    this.access = new ChannelAccessHelper(ctx, this.dbHandle)
    this.attachments = new ChannelAttachmentStore(
      () => this.dbHandle.hasOverride() || isVitestRuntime(),
      () => opts?.blob ?? getBlobPort(ctx),
    )
    this.runner = new ChannelAgentRunner(this.dbHandle, this.access, this.attachments, resolveLlmClient, {
      insertMessage: (input, workspaceId) => this.asyncOps.insertMessageAsync(input, workspaceId),
      updateApprovalMessageStatus: (channelId, approvalId, status, targetAccountId, workspaceId) =>
        this.asyncOps.updateApprovalMessageStatusAsync(channelId, approvalId, status, targetAccountId, workspaceId),
      listMembers: (channelId, viewerAccountId, workspaceId) =>
        this.asyncOps.listMembersAsync(channelId, viewerAccountId, workspaceId),
      channelHumanAccountIds: (channelId, workspaceId, isWorkspaceChannel) =>
        this.asyncOps.channelHumanAccountIdsAsync(channelId, workspaceId, isWorkspaceChannel),
      buildRoomContext: (channelId, workspaceId) => this.asyncOps.buildRoomContextAsync(channelId, workspaceId),
    })
    this.asyncOps = new ChannelAsyncOps(this.dbHandle, this.access, this.runner, {
      maybeScheduleAutoName: (channelId, row, accountId) => this.maybeScheduleAutoName(channelId, row, accountId),
      abortChannelQueues: (channelId) => this.runner.abortChannelQueues(channelId),
      abortAgentQueue: (channelId, agentId) => this.runner.abortAgentQueue(channelId, agentId),
      onChannelDeletedCleanup: (channelId) => {
        this.autoNamedAttempted.delete(channelId)
        const pendingReads = this.pendingMemberReads.get(channelId)
        if (pendingReads) {
          clearTimeout(pendingReads.timer)
          this.pendingMemberReads.delete(channelId)
        }
        this.typingWindowByChannel.delete(channelId)
      },
      emitMemberRead: (channelId, workspaceId, audience, update) =>
        this.emitMemberRead(channelId, workspaceId, audience, update),
      shouldEmitTyping: (channelId, accountId, audienceSize) =>
        this.shouldEmitTyping(channelId, accountId, audienceSize),
    })

    const offApprovals = this.runner.wireApprovals()
    if (offApprovals) this.disposeCallbacks.push(offApprovals)
    this.wireDatabaseChanges()
    this.wireTenantRevoked()
    this.wireObservability()
  }

  private wireObservability() {
    let attachedObs: ObservabilityPort | undefined
    let detachObs: (() => void) | undefined
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachObs?.()
      attachedObs = obs
      const disposers = [
        obs.registerGauge('channels', () => {
          const q = this.runner.getQueueStats()
          return {
            activeRuns: q.activeRuns,
            queuedRuns: q.queuedRuns,
            runLookupSize: q.runLookupSize,
            pendingMemberReadTimers: this.pendingMemberReads.size,
          }
        }),
        obs.registerCacheStat('channels.typingByActor', () => ({
          size: this.typingLastSentByActor.size,
          maxSize: MAX_TYPING_TRACKED_KEYS,
        })),
        obs.registerCacheStat('channels.typingByChannel', () => ({
          size: this.typingWindowByChannel.size,
          maxSize: MAX_TYPING_TRACKED_CHANNELS,
        })),
        obs.registerCacheStat('channels.autoNamedAttempted', () => ({
          size: this.autoNamedAttempted.size,
          maxSize: MAX_AUTO_NAMED_ATTEMPTED,
        })),
        obs.registerCacheStat('channels.memUploads', () => this.attachments.getMemUploadCacheStats()),
      ]
      detachObs = () => {
        for (const dispose of disposers) dispose()
      }
    }
    bindObs(getObservabilityPort(this.ctx))
    this.disposeCallbacks.push(() => {
      detachObs?.()
      detachObs = undefined
      attachedObs = undefined
    })
    if (typeof this.ctx.inject === 'function') {
      const injected = this.ctx.inject(['observability'], (obsCtx) => {
        const obs = getObservabilityPort(obsCtx)
        bindObs(obs)
        return () => {
          if (attachedObs === obs) {
            detachObs?.()
            detachObs = undefined
            attachedObs = undefined
          }
        }
      }) as { dispose?: () => unknown } | (() => unknown) | undefined
      if (injected) {
        this.disposeCallbacks.push(() => {
          if (typeof injected === 'function') injected()
          else if (typeof injected.dispose === 'function') injected.dispose()
        })
      }
    }
  }

  dispose() {
    for (const fn of this.disposeCallbacks) {
      try {
        fn()
      } catch {
        /* ignore */
      }
    }
    this.disposeCallbacks = []
    for (const batch of this.pendingMemberReads.values()) {
      clearTimeout(batch.timer)
    }
    this.pendingMemberReads.clear()
    this.typingLastSentByActor.clear()
    this.typingWindowByChannel.clear()
    this.autoNamedAttempted.clear()
    this.attachments.clearMemoryUploads()
    this.runner.dispose()
    this.dbHandle.dispose()
  }

  private emitMemberRead(
    channelId: string,
    workspaceId: string,
    audience: string[],
    update: PendingMemberReadUpdate,
  ) {
    if (audience.length < LARGE_CHANNEL_BROADCAST_THRESHOLD) {
      this.access.broadcastToAccounts(audience, workspaceId, 'channel/member-read', {
        channelId,
        accountId: update.accountId,
        lastReadSeq: update.lastReadSeq,
        name: update.name,
        ...(update.avatar ? { avatar: update.avatar } : {}),
      })
      return
    }
    let batch = this.pendingMemberReads.get(channelId)
    if (!batch) {
      const timer = setTimeout(() => {
        const cur = this.pendingMemberReads.get(channelId)
        if (!cur) return
        this.pendingMemberReads.delete(channelId)
        const items = [...cur.updates.values()]
          .sort((a, b) => b.lastReadSeq - a.lastReadSeq)
          .slice(0, LARGE_CHANNEL_MAX_MEMBER_READ_PER_FLUSH)
        for (const item of items) {
          this.access.broadcastToAccounts(cur.audience, cur.workspaceId, 'channel/member-read', {
            channelId,
            accountId: item.accountId,
            lastReadSeq: item.lastReadSeq,
            name: item.name,
            ...(item.avatar ? { avatar: item.avatar } : {}),
          })
        }
      }, LARGE_CHANNEL_READ_COALESCE_MS)
      timer.unref?.()
      batch = { workspaceId, audience, timer, updates: new Map() }
      this.pendingMemberReads.set(channelId, batch)
    } else {
      batch.audience = audience
    }
    const prev = batch.updates.get(update.accountId)
    if (!prev || update.lastReadSeq >= prev.lastReadSeq) {
      batch.updates.set(update.accountId, update)
    }
  }

  private shouldEmitTyping(channelId: string, accountId: string, audienceSize: number): boolean {
    const now = Date.now()
    const isLarge = audienceSize >= LARGE_CHANNEL_BROADCAST_THRESHOLD
    const actorKey = `${channelId}\0${accountId}`
    const actorThrottleMs = isLarge ? LARGE_CHANNEL_TYPING_USER_THROTTLE_MS : TYPING_PER_USER_THROTTLE_MS
    const lastSent = this.typingLastSentByActor.get(actorKey) ?? 0
    if (now - lastSent < actorThrottleMs) return false
    if (isLarge) {
      const win = this.typingWindowByChannel.get(channelId)
      if (win && now - win.windowStart < LARGE_CHANNEL_TYPING_USER_THROTTLE_MS) {
        if (win.count >= LARGE_CHANNEL_TYPING_MAX_PER_WINDOW) return false
        win.count += 1
      } else {
        this.typingWindowByChannel.set(channelId, { windowStart: now, count: 1 })
      }
    }
    this.typingLastSentByActor.set(actorKey, now)
    return true
  }

  private wireDatabaseChanges() {
    if (typeof this.ctx.on !== 'function') return
    const off = this.ctx.on('database/change', (changedPath?: string) => {
      if (changedPath && changedPath !== '/agents' && !changedPath.startsWith('/agents/')) return
      void this.asyncOps.pruneDeletedAgentsAsync().catch(() => undefined)
    })
    if (typeof off === 'function') this.disposeCallbacks.push(off)
  }

  private wireTenantRevoked() {
    if (typeof this.ctx.on !== 'function') return
    const offRevoked = this.ctx.on('tenant/revoked', (payload: TenantRevokedEvent) => {
      if (!payload?.accountId) return
      const wsId = payload.workspaceId?.trim() || undefined
      this.asyncOps.invalidateDefaultChannelSync(wsId)
      void this.asyncOps
        .pruneRemovedWorkspaceMembersAsync({
          accountId: payload.accountId,
          ...(wsId ? { workspaceId: wsId } : {}),
          ...(Array.isArray(payload.affectedChannelIds) ? { affectedChannelIds: payload.affectedChannelIds } : {}),
        })
        .catch(() => undefined)
    })
    if (typeof offRevoked === 'function') this.disposeCallbacks.push(offRevoked)
    const offWsDeleted = this.ctx.on('workspace/deleted', (payload?: { workspaceId?: string }) => {
      this.asyncOps.invalidateDefaultChannelSync(payload?.workspaceId?.trim() || undefined)
    })
    if (typeof offWsDeleted === 'function') this.disposeCallbacks.push(offWsDeleted)
  }

  private rememberAutoNamed(channelId: string) {
    if (this.autoNamedAttempted.has(channelId)) {
      this.autoNamedAttempted.delete(channelId)
    } else if (this.autoNamedAttempted.size >= MAX_AUTO_NAMED_ATTEMPTED) {
      const oldest = this.autoNamedAttempted.values().next().value
      if (oldest !== undefined) this.autoNamedAttempted.delete(oldest)
    }
    this.autoNamedAttempted.add(channelId)
  }

  private maybeScheduleAutoName(channelId: string, row: ChannelRow, accountId: string) {
    if (row.kind === 'dm' || this.autoNamedAttempted.has(channelId)) return
    void runWithAccount(accountId, () =>
      runWithRequestWorkspace(row.workspace_id, async () => {
        if (this.autoNamedAttempted.has(channelId)) return
        if (!(await this.asyncOps.shouldAutoNameChannelAsync(channelId, row))) return
        this.rememberAutoNamed(channelId)
        await this.autoNameChannel(channelId)
      }),
    ).catch(() => undefined)
  }

  // --- Pruning ---

  pruneDeletedAgents(channelId?: string): Promise<string[]> {
    return this.asyncOps.pruneDeletedAgentsAsync(channelId)
  }

  pruneRemovedWorkspaceMembers(opts?: {
    channelId?: string
    workspaceId?: string
    accountId?: string
  }): Promise<string[]> {
    return this.asyncOps.pruneRemovedWorkspaceMembersAsync(opts)
  }

  // --- Uploads & Attachments ---

  async saveUpload(channelId: string, input: { name: string; mime?: string; data: Uint8Array }): Promise<ChannelAttachment> {
    const { accountId } = this.access.currentActorIds()
    await this.asyncOps.requireChannelRowAsync(channelId, accountId)
    return this.attachments.saveUpload(channelId, input)
  }

  async uploadFilePath(channelId: string, fileId: string): Promise<string | null> {
    return this.attachments.uploadFilePath(channelId, fileId)
  }

  async readUpload(channelId: string, fileId: string): Promise<{ name: string; mime: string; data: Uint8Array } | null> {
    const { accountId } = this.access.currentActorIds()
    await this.asyncOps.requireChannelRowAsync(channelId, accountId)
    return this.attachments.readUpload(channelId, fileId)
  }

  // --- Unified Native Async SqlDriverPort Operations ---

  listChannels(): Promise<ChannelSummary[]> {
    return this.asyncOps.listChannelsAsync()
  }
  listChannelsAsync(): Promise<ChannelSummary[]> {
    return this.asyncOps.listChannelsAsync()
  }

  createChannel(input: {
    name?: string
    topic?: string
    accessMode?: ChannelAccessMode
    kind?: GroupChannelKind
    forumTags?: string[]
    memberAccountIds?: string[]
    agentIds?: string[]
    agentContextMode?: ChannelAgentContextMode
  }): Promise<ChannelDetailPayload> {
    return this.asyncOps.createChannelAsync(input)
  }
  createChannelAsync(input: Parameters<ChannelService['createChannel']>[0]): Promise<ChannelDetailPayload> {
    return this.asyncOps.createChannelAsync(input)
  }

  openOrCreateDm(targetAccountId: string): Promise<ChannelDetailPayload> {
    return this.asyncOps.openOrCreateDmAsync(targetAccountId)
  }
  openOrCreateDmAsync(targetAccountId: string): Promise<ChannelDetailPayload> {
    return this.asyncOps.openOrCreateDmAsync(targetAccountId)
  }

  autoNameChannel(channelId: string): Promise<ChannelSummary> {
    return this.asyncOps.autoNameChannelAsync(channelId, this.resolveLlmClient)
  }

  updateChannel(
    channelId: string,
    patch: {
      name?: string
      topic?: string
      accessMode?: ChannelAccessMode
      kind?: GroupChannelKind
      forumTags?: string[]
    },
  ): Promise<ChannelSummary> {
    return this.asyncOps.updateChannelAsync(channelId, patch)
  }
  updateChannelAsync(
    channelId: string,
    patch: Parameters<ChannelService['updateChannel']>[1],
  ): Promise<ChannelSummary> {
    return this.asyncOps.updateChannelAsync(channelId, patch)
  }

  deleteChannel(channelId: string): Promise<{ ok: true; id: string }> {
    return this.asyncOps.deleteChannelAsync(channelId)
  }
  deleteChannelAsync(channelId: string): Promise<{ ok: true; id: string }> {
    return this.asyncOps.deleteChannelAsync(channelId)
  }

  getChannelDetail(channelId: string, limit = 100): Promise<ChannelDetailPayload> {
    return this.asyncOps.getChannelDetailAsync(channelId, limit)
  }
  getChannelDetailAsync(channelId: string, limit = 100): Promise<ChannelDetailPayload> {
    return this.asyncOps.getChannelDetailAsync(channelId, limit)
  }

  updatePreferences(
    channelId: string,
    patch: { muted?: boolean; pinned?: boolean; hidden?: boolean },
  ): Promise<ChannelSummary> {
    return this.asyncOps.updatePreferencesAsync(channelId, patch)
  }
  updatePreferencesAsync(
    channelId: string,
    patch: { muted?: boolean; pinned?: boolean; hidden?: boolean },
  ): Promise<ChannelSummary> {
    return this.asyncOps.updatePreferencesAsync(channelId, patch)
  }

  markRead(channelId: string, upToSeq?: number): Promise<{ ok: true; channelId: string; lastReadSeq: number }> {
    return this.asyncOps.markReadAsync(channelId, upToSeq)
  }
  markReadAsync(channelId: string, upToSeq?: number): Promise<{ ok: true; channelId: string; lastReadSeq: number }> {
    return this.asyncOps.markReadAsync(channelId, upToSeq)
  }

  leaveChannel(channelId: string): Promise<{ ok: true; channelId: string }> {
    return this.asyncOps.leaveChannelAsync(channelId)
  }
  leaveChannelAsync(channelId: string): Promise<{ ok: true; channelId: string }> {
    return this.asyncOps.leaveChannelAsync(channelId)
  }

  notifyTyping(channelId: string): Promise<{ ok: true }> {
    return this.asyncOps.notifyTypingAsync(channelId)
  }
  notifyTypingAsync(channelId: string): Promise<{ ok: true }> {
    return this.asyncOps.notifyTypingAsync(channelId)
  }

  addMember(
    channelId: string,
    memberType: ChannelMemberType,
    memberId: string,
    contextMode: ChannelAgentContextMode = 'summary',
  ): Promise<ChannelMemberView[]> {
    return this.asyncOps.addMemberAsync(channelId, memberType, memberId, contextMode)
  }
  addMemberAsync(
    channelId: string,
    memberType: ChannelMemberType,
    memberId: string,
    contextMode: ChannelAgentContextMode = 'summary',
  ): Promise<ChannelMemberView[]> {
    return this.asyncOps.addMemberAsync(channelId, memberType, memberId, contextMode)
  }

  addMembers(
    channelId: string,
    memberType: ChannelMemberType,
    memberIds: string[],
    contextMode: ChannelAgentContextMode = 'summary',
  ): Promise<{
    members: ChannelMemberView[]
    addedIds: string[]
    skippedExistingIds: string[]
    skippedForbiddenIds: string[]
  }> {
    return this.asyncOps.addMembersAsync(channelId, memberType, memberIds, contextMode)
  }
  addMembersAsync(
    channelId: string,
    memberType: ChannelMemberType,
    memberIds: string[],
    contextMode: ChannelAgentContextMode = 'summary',
  ): Promise<{
    members: ChannelMemberView[]
    addedIds: string[]
    skippedExistingIds: string[]
    skippedForbiddenIds: string[]
  }> {
    return this.asyncOps.addMembersAsync(channelId, memberType, memberIds, contextMode)
  }

  updateAgentContextMode(
    channelId: string,
    agentId: string,
    contextMode: ChannelAgentContextMode,
  ): Promise<ChannelMemberView[]> {
    return this.asyncOps.updateAgentContextModeAsync(channelId, agentId, contextMode)
  }
  updateAgentContextModeAsync(
    channelId: string,
    agentId: string,
    contextMode: ChannelAgentContextMode,
  ): Promise<ChannelMemberView[]> {
    return this.asyncOps.updateAgentContextModeAsync(channelId, agentId, contextMode)
  }

  syncChannelToAgent(channelId: string, agentId: string, messageId?: string) {
    return this.asyncOps.syncChannelToAgentAsync(channelId, agentId, messageId)
  }

  removeMember(channelId: string, memberType: ChannelMemberType, memberId: string): Promise<ChannelMemberView[]> {
    return this.asyncOps.removeMemberAsync(channelId, memberType, memberId)
  }
  removeMemberAsync(channelId: string, memberType: ChannelMemberType, memberId: string): Promise<ChannelMemberView[]> {
    return this.asyncOps.removeMemberAsync(channelId, memberType, memberId)
  }

  listMembers(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    workspaceId?: string,
  ): Promise<ChannelMemberView[]> {
    return this.asyncOps.listMembersAsync(channelId, viewerAccountId, workspaceId)
  }
  listMembersAsync(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    workspaceId?: string,
  ): Promise<ChannelMemberView[]> {
    return this.asyncOps.listMembersAsync(channelId, viewerAccountId, workspaceId)
  }

  listMessagesPage(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 100,
    beforeSeq?: number,
  ): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
    return this.asyncOps.listMessagesPageAsync(channelId, viewerAccountId, limit, beforeSeq)
  }
  listMessagesPageAsync(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 100,
    beforeSeq?: number,
  ): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
    return this.asyncOps.listMessagesPageAsync(channelId, viewerAccountId, limit, beforeSeq)
  }

  listMessagesAround(
    channelId: string,
    aroundMsgId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 60,
  ): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
    return this.asyncOps.listMessagesAroundAsync(channelId, aroundMsgId, viewerAccountId, limit)
  }
  listMessagesAroundAsync(
    channelId: string,
    aroundMsgId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 60,
  ): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
    return this.asyncOps.listMessagesAroundAsync(channelId, aroundMsgId, viewerAccountId, limit)
  }

  listMessages(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 100,
    beforeSeq?: number,
  ): Promise<ChannelMessageView[]> {
    return this.asyncOps.listMessagesAsync(channelId, viewerAccountId, limit, beforeSeq)
  }

  getThread(channelId: string, rootMsgId: string): Promise<ChannelThreadPayload> {
    return this.asyncOps.getThreadAsync(channelId, rootMsgId)
  }
  getThreadAsync(channelId: string, rootMsgId: string): Promise<ChannelThreadPayload> {
    return this.asyncOps.getThreadAsync(channelId, rootMsgId)
  }

  setThreadFollow(channelId: string, rootMsgId: string, follow: boolean): Promise<{ ok: true; following: boolean }> {
    return this.asyncOps.setThreadFollowAsync(channelId, rootMsgId, follow)
  }
  setThreadFollowAsync(
    channelId: string,
    rootMsgId: string,
    follow: boolean,
  ): Promise<{ ok: true; following: boolean }> {
    return this.asyncOps.setThreadFollowAsync(channelId, rootMsgId, follow)
  }

  summarizeChannel(channelId: string, opts?: { unreadOnly?: boolean }) {
    return this.asyncOps.summarizeChannelAsync(channelId, this.resolveLlmClient, opts)
  }

  editMessage(channelId: string, messageId: string, text: string): Promise<ChannelMessageView> {
    return this.asyncOps.editMessageAsync(channelId, messageId, text)
  }
  editMessageAsync(channelId: string, messageId: string, text: string): Promise<ChannelMessageView> {
    return this.asyncOps.editMessageAsync(channelId, messageId, text)
  }

  updateForumPost(
    channelId: string,
    messageId: string,
    patch: { text?: string; postTitle?: string; postTags?: string[]; postStatus?: ForumPostStatus },
  ): Promise<ChannelMessageView> {
    return this.asyncOps.updateForumPostAsync(channelId, messageId, patch)
  }
  updateForumPostAsync(
    channelId: string,
    messageId: string,
    patch: { text?: string; postTitle?: string; postTags?: string[]; postStatus?: ForumPostStatus },
  ): Promise<ChannelMessageView> {
    return this.asyncOps.updateForumPostAsync(channelId, messageId, patch)
  }

  recallMessage(channelId: string, messageId: string): Promise<ChannelMessageView> {
    return this.asyncOps.recallMessageAsync(channelId, messageId)
  }
  recallMessageAsync(channelId: string, messageId: string): Promise<ChannelMessageView> {
    return this.asyncOps.recallMessageAsync(channelId, messageId)
  }

  toggleReaction(
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<{ channelId: string; messageId: string; reactions: ChannelReactionSummary[] }> {
    return this.asyncOps.toggleReactionAsync(channelId, messageId, emoji)
  }
  toggleReactionAsync(
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<{ channelId: string; messageId: string; reactions: ChannelReactionSummary[] }> {
    return this.asyncOps.toggleReactionAsync(channelId, messageId, emoji)
  }

  togglePinMessage(channelId: string, messageId: string): Promise<ChannelMessageView> {
    return this.asyncOps.togglePinMessageAsync(channelId, messageId)
  }
  togglePinMessageAsync(channelId: string, messageId: string): Promise<ChannelMessageView> {
    return this.asyncOps.togglePinMessageAsync(channelId, messageId)
  }

  listPinnedMessages(channelId: string): Promise<ChannelMessageView[]> {
    return this.asyncOps.listPinnedMessagesAsync(channelId)
  }
  listPinnedMessagesAsync(channelId: string): Promise<ChannelMessageView[]> {
    return this.asyncOps.listPinnedMessagesAsync(channelId)
  }

  toggleSaveMessage(channelId: string, messageId: string): Promise<{ ok: true; saved: boolean; messageId: string }> {
    return this.asyncOps.toggleSaveMessageAsync(channelId, messageId)
  }
  toggleSaveMessageAsync(
    channelId: string,
    messageId: string,
  ): Promise<{ ok: true; saved: boolean; messageId: string }> {
    return this.asyncOps.toggleSaveMessageAsync(channelId, messageId)
  }

  listSavedMessages(): Promise<ChannelSavedMessageView[]> {
    return this.asyncOps.listSavedMessagesAsync()
  }
  listSavedMessagesAsync(): Promise<ChannelSavedMessageView[]> {
    return this.asyncOps.listSavedMessagesAsync()
  }

  searchMessages(opts: {
    q: string
    channelId?: string
    senderId?: string
    limit?: number
  }): Promise<ChannelSearchHit[]> {
    return this.asyncOps.searchMessagesAsync(opts)
  }
  searchMessagesAsync(opts: {
    q: string
    channelId?: string
    senderId?: string
    limit?: number
  }): Promise<ChannelSearchHit[]> {
    return this.asyncOps.searchMessagesAsync(opts)
  }

  sendMessage(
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
    return this.asyncOps.sendMessageAsync(channelId, input)
  }
  sendMessageAsync(
    channelId: string,
    input: Parameters<ChannelService['sendMessage']>[1],
  ): Promise<{ message: ChannelMessageView; triggeredRunIds: string[] }> {
    return this.asyncOps.sendMessageAsync(channelId, input)
  }

  listWebhooks(channelId: string): Promise<ChannelWebhookView[]> {
    return this.asyncOps.listWebhooksAsync(channelId)
  }
  listWebhooksAsync(channelId: string): Promise<ChannelWebhookView[]> {
    return this.asyncOps.listWebhooksAsync(channelId)
  }

  createWebhook(channelId: string, input: { name: string; autoTriggerAgentId?: string }): Promise<ChannelWebhookView> {
    return this.asyncOps.createWebhookAsync(channelId, input)
  }
  createWebhookAsync(
    channelId: string,
    input: { name: string; autoTriggerAgentId?: string },
  ): Promise<ChannelWebhookView> {
    return this.asyncOps.createWebhookAsync(channelId, input)
  }

  updateWebhook(
    channelId: string,
    webhookId: string,
    patch: { name?: string; enabled?: boolean; autoTriggerAgentId?: string },
  ): Promise<ChannelWebhookView> {
    return this.asyncOps.updateWebhookAsync(channelId, webhookId, patch)
  }
  updateWebhookAsync(
    channelId: string,
    webhookId: string,
    patch: { name?: string; enabled?: boolean; autoTriggerAgentId?: string },
  ): Promise<ChannelWebhookView> {
    return this.asyncOps.updateWebhookAsync(channelId, webhookId, patch)
  }

  rotateWebhookToken(channelId: string, webhookId: string): Promise<ChannelWebhookView> {
    return this.asyncOps.rotateWebhookTokenAsync(channelId, webhookId)
  }
  rotateWebhookTokenAsync(channelId: string, webhookId: string): Promise<ChannelWebhookView> {
    return this.asyncOps.rotateWebhookTokenAsync(channelId, webhookId)
  }

  deleteWebhook(channelId: string, webhookId: string): Promise<{ ok: true; id: string }> {
    return this.asyncOps.deleteWebhookAsync(channelId, webhookId)
  }
  deleteWebhookAsync(channelId: string, webhookId: string): Promise<{ ok: true; id: string }> {
    return this.asyncOps.deleteWebhookAsync(channelId, webhookId)
  }

  testWebhook(
    channelId: string,
    webhookId: string,
  ): Promise<{ message: ChannelMessageView; triggeredRunIds: string[] }> {
    return this.asyncOps.testWebhookAsync(channelId, webhookId)
  }
  testWebhookAsync(
    channelId: string,
    webhookId: string,
  ): Promise<{ message: ChannelMessageView; triggeredRunIds: string[] }> {
    return this.asyncOps.testWebhookAsync(channelId, webhookId)
  }

  receiveWebhookByToken(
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
    return this.asyncOps.receiveWebhookByTokenAsync(rawToken, payload)
  }
  receiveWebhookByTokenAsync(
    rawToken: string,
    payload: Parameters<ChannelService['receiveWebhookByToken']>[1],
  ): Promise<{ ok: true; message: ChannelMessageView; triggeredRunIds: string[] }> {
    return this.asyncOps.receiveWebhookByTokenAsync(rawToken, payload)
  }

  listActivities(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
  ): Promise<ChannelAgentActivity[]> {
    return this.asyncOps.listActivitiesAsync(channelId, viewerAccountId)
  }
  listActivitiesAsync(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
  ): Promise<ChannelAgentActivity[]> {
    return this.asyncOps.listActivitiesAsync(channelId, viewerAccountId)
  }

  getRunDetail(channelId: string, runId: string): Promise<ChannelRunDetail> {
    return this.asyncOps.getRunDetailAsync(channelId, runId)
  }
  getRunDetailAsync(channelId: string, runId: string): Promise<ChannelRunDetail> {
    return this.asyncOps.getRunDetailAsync(channelId, runId)
  }

  cancelRun(channelId: string, runId: string): Promise<{ ok: true; runId: string }> {
    return this.asyncOps.cancelRunAsync(channelId, runId)
  }
  cancelRunAsync(channelId: string, runId: string): Promise<{ ok: true; runId: string }> {
    return this.asyncOps.cancelRunAsync(channelId, runId)
  }
}

export function registerChannelRoutes(ctx: Context, resolveLlm: (sessionId?: string | null) => LlmConfig): ChannelService {
  const resolveLlmClient = createChannelLlmResolver(ctx, resolveLlm)
  const service = new ChannelService(ctx, resolveLlmClient)
  ctx.effect(() => () => service.dispose(), 'core-channels.channels')
  ctx.inject(['database'], (inner) => {
    const db = inner.database as { register: (spec: CollectionSpec) => void }
    db.register(channelsCollection(service))
  })
  ctx.inject(['http'], (httpCtx) => {
    registerChannelHttpRoutes(httpCtx, service)
  })
  return service
}
