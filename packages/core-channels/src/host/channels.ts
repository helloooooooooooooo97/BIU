import type { Context } from 'cordis'
import type { DatabaseSync } from 'node:sqlite'
import { BoundedMap } from '@biu/web-client/cache'
import type { CollectionSpec } from '@biu/type-file-system'
import { allocateRecordId } from '@biu/type-file-system'
import type { LlmConfig } from '@biu/host-llm'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { getNoticesPort, getObservabilityPort, getSqlDriverPort, type ObservabilityPort } from '@biu/host-runtime/ports'
import type { TenantRevokedEvent } from '@biu/host-runtime/tenant-state'
import {
  buildDefaultChannelName,
  normalizeChannelKind,
  normalizeForumPostStatus,
  normalizeForumTags,
  normalizeGroupChannelKind,
  workspaceDefaultChannelId,
  type ChannelAccessMode,
  type ChannelAgentActivity,
  type ChannelAgentContextMode,
  type ChannelAttachment,
  type ChannelDetailPayload,
  type ChannelKind,
  type ChannelMemberType,
  type ChannelMemberView,
  type ChannelMention,
  type ChannelMessageMeta,
  type ChannelMessageView,
  type ChannelReactionSummary,
  type ChannelRunDetail,
  type ChannelSavedMessageView,
  type ChannelSearchHit,
  type ChannelSummary,
  type ChannelThreadPayload,
  type ChannelWebhookView,
  type ForumPostStatus,
  type GroupChannelKind,
} from '../shared/channel-types.ts'
import { channelsCollection } from './channels-collection.ts'
import { ChannelAccessHelper } from './channel-access.ts'
import { ChannelAgentRunner, currentChannelRunContext } from './channel-agent-runner.ts'
import { ChannelAttachmentStore } from './channel-attachments.ts'
import { ChannelAsyncOps } from './channel-async-ops.ts'
import { ChannelDbHandle, runInImmediateTransaction } from './channel-db.ts'
import { createChannelLlmResolver, registerChannelHttpRoutes } from './channel-http-routes.ts'
import { ChannelMembersRepo } from './channel-members-repo.ts'
import { ChannelMessagesRepo } from './channel-messages-repo.ts'
import { ChannelSummariesRepo } from './channel-summaries-repo.ts'
import {
  MAX_CHANNEL_HANDOFF_HOPS,
  deriveForumPostTitle,
  isWorkspaceDefaultRow,
  normalizeAgentContextMode,
  resolveMentionedAgents,
  safeJsonParse,
  type ChannelConfigJson,
  type ChannelLlmResolver,
  type ChannelProfile,
  type ChannelRow,
  type MemberRow,
} from './channel-types.ts'
import { ChannelWebhooksRepo } from './channel-webhooks-repo.ts'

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

type WorkspaceDefaultSyncState = {
  wsMemberCount: number | null
  syncedAccountIds: Set<string>
}

type PendingMemberReadUpdate = {
  accountId: string
  lastReadSeq: number
  name: string
  avatar?: string
}

type PendingMemberReadBatch = {
  workspaceId: string
  timer: ReturnType<typeof setTimeout>
  updates: Map<string, PendingMemberReadUpdate>
}

export class ChannelService {
  private readonly dbHandle: ChannelDbHandle
  private readonly access: ChannelAccessHelper
  private readonly attachments: ChannelAttachmentStore
  private readonly summaries: ChannelSummariesRepo
  private readonly members: ChannelMembersRepo
  private readonly messages: ChannelMessagesRepo
  private readonly webhooks: ChannelWebhooksRepo
  private readonly runner: ChannelAgentRunner
  private readonly asyncOps: ChannelAsyncOps
  private readonly autoNamedAttempted = new Set<string>()
  private readonly defaultChannelSynced = new WeakMap<DatabaseSync, Map<string, WorkspaceDefaultSyncState>>()
  private readonly pendingMemberReads = new Map<string, PendingMemberReadBatch>()
  private readonly typingLastSentByActor = new BoundedMap<string, number>(MAX_TYPING_TRACKED_KEYS)
  private readonly typingWindowByChannel = new BoundedMap<string, { windowStart: number; count: number }>(
    MAX_TYPING_TRACKED_CHANNELS,
  )
  private disposeCallbacks: Array<() => void> = []

  constructor(
    private ctx: Context,
    private resolveLlmClient: ChannelLlmResolver,
    opts?: { db?: DatabaseSync },
  ) {
    this.dbHandle = new ChannelDbHandle(opts?.db ?? null, opts?.db ? null : (getSqlDriverPort(ctx) ?? null))
    if (!opts?.db && typeof ctx.inject === 'function') {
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
    this.attachments = new ChannelAttachmentStore(() => this.dbHandle.hasOverride() || Boolean(process.env.VITEST))
    this.summaries = new ChannelSummariesRepo(this.dbHandle, this.access)
    this.members = new ChannelMembersRepo(this.dbHandle, this.access, {
      abortAgentQueue: (channelId, agentId) => this.runner.abortAgentQueue(channelId, agentId),
      broadcastChannelSummaryPerViewer: (ch, accountIds) => this.summaries.broadcastChannelSummaryPerViewer(ch, accountIds),
    })
    this.messages = new ChannelMessagesRepo(this.dbHandle, this.access, this.summaries, resolveLlmClient, {
      maybeScheduleAutoName: (channelId, row, accountId) => this.maybeScheduleAutoName(channelId, row, accountId),
    })
    this.runner = new ChannelAgentRunner(this.dbHandle, this.access, this.attachments, this.members, resolveLlmClient, {
      insertMessage: (input) => this.messages.insertMessage(input),
      updateApprovalMessageStatus: (channelId, approvalId, status, targetAccountId) =>
        this.messages.updateApprovalMessageStatus(channelId, approvalId, status, targetAccountId),
    })
    this.webhooks = new ChannelWebhooksRepo(this.dbHandle, this.access, {
      insertMessage: (input) => this.messages.insertMessage(input),
      enqueueAgentRun: (runOpts) => this.runner.enqueueAgentRun(runOpts),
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

  private db(): DatabaseSync {
    return this.dbHandle.db()
  }

  private wireDatabaseChanges() {
    if (typeof this.ctx.on !== 'function') return
    const off = this.ctx.on('database/change', (changedPath?: string) => {
      if (changedPath && changedPath !== '/agents' && !changedPath.startsWith('/agents/')) return
      if (this.dbHandle.hasSqlDriver()) {
        void this.asyncOps.pruneDeletedAgentsAsync().catch(() => undefined)
        return
      }
      try {
        this.pruneDeletedAgents()
      } catch {
        /* ignore */
      }
    })
    if (typeof off === 'function') this.disposeCallbacks.push(off)
  }

  private wireTenantRevoked() {
    if (typeof this.ctx.on !== 'function') return
    const offRevoked = this.ctx.on('tenant/revoked', (payload: TenantRevokedEvent) => {
      if (!payload?.accountId) return
      if (this.dbHandle.hasSqlDriver()) {
        void this.asyncOps
          .pruneRemovedWorkspaceMembersAsync({
            accountId: payload.accountId,
            ...(payload.workspaceId?.trim() ? { workspaceId: payload.workspaceId.trim() } : {}),
          })
          .catch(() => undefined)
        return
      }
      try {
        this.invalidateDefaultChannelSync(payload.workspaceId?.trim() || undefined)
        this.handleTenantRevoked(payload)
      } catch {
        /* ignore */
      }
    })
    if (typeof offRevoked === 'function') this.disposeCallbacks.push(offRevoked)
    const offWsDeleted = this.ctx.on('workspace/deleted', (payload?: { workspaceId?: string }) => {
      if (this.dbHandle.hasSqlDriver()) return
      this.invalidateDefaultChannelSync(payload?.workspaceId?.trim() || undefined)
    })
    if (typeof offWsDeleted === 'function') this.disposeCallbacks.push(offWsDeleted)
  }

  private invalidateDefaultChannelSync(workspaceId?: string) {
    try {
      const db = this.db()
      const map = this.defaultChannelSynced.get(db)
      if (!map) return
      if (workspaceId) map.delete(workspaceId)
      else map.clear()
    } catch {
      /* ignore if db not ready */
    }
  }

  private handleTenantRevoked(payload: TenantRevokedEvent) {
    const accountId = String(payload.accountId ?? '').trim()
    if (!accountId) return
    const workspaceId = payload.workspaceId?.trim() || undefined
    const { affectedChannelIds } = this.members.pruneRemovedWorkspaceMembersInternal({
      accountId,
      ...(workspaceId ? { workspaceId } : {}),
    })
    const alreadyBroadcast = new Set(affectedChannelIds)
    const extraChannelIds = (payload.affectedChannelIds ?? []).filter((id) => id && !alreadyBroadcast.has(id))
    if (!extraChannelIds.length) return
    const store = this.access.accountStore()
    for (const chId of extraChannelIds) {
      const chRow = this.db().prepare(`SELECT * FROM channels WHERE id = ?`).get(chId) as ChannelRow | undefined
      if (!chRow || chRow.kind === 'dm') continue
      if (chRow.workspace_id && store?.isMember && store.isMember(accountId, chRow.workspace_id)) continue
      this.members.broadcastChannelMembersPerViewer(chRow)
      this.summaries.broadcastChannelSummaryPerViewer(chRow)
      this.access.broadcastToAccounts([accountId], chRow.workspace_id, 'channel/deleted', { id: chId })
    }
  }

  pruneDeletedAgents(channelId?: string): string[] {
    return this.members.pruneDeletedAgents(channelId)
  }

  pruneRemovedWorkspaceMembers(opts?: { channelId?: string; workspaceId?: string; accountId?: string }): string[] {
    return this.members.pruneRemovedWorkspaceMembers(opts)
  }

  // --- Uploads & Attachments ---

  async saveUpload(channelId: string, input: { name: string; mime?: string; data: Uint8Array }): Promise<ChannelAttachment> {
    const { accountId } = this.access.currentActorIds()
    if (this.dbHandle.hasSqlDriver()) {
      await this.asyncOps.requireChannelRowAsync(channelId, accountId)
    } else {
      this.access.requireChannelRow(channelId, accountId)
    }
    return this.attachments.saveUpload(channelId, input)
  }

  async uploadFilePath(channelId: string, fileId: string): Promise<string | null> {
    return this.attachments.uploadFilePath(channelId, fileId)
  }

  async readUpload(channelId: string, fileId: string): Promise<{ name: string; mime: string; data: Uint8Array } | null> {
    const { accountId } = this.access.currentActorIds()
    if (this.dbHandle.hasSqlDriver()) {
      await this.asyncOps.requireChannelRowAsync(channelId, accountId)
    } else {
      this.access.requireChannelRow(channelId, accountId)
    }
    return this.attachments.readUpload(channelId, fileId)
  }

  // --- Channel Lifecycle & Preferences ---

  private countInternalWorkspaceMembers(db: DatabaseSync, workspaceId: string): number | null {
    try {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM workspace_members
           WHERE workspace_id = ? AND COALESCE(member_kind, 'member') NOT IN ('external', 'guest')`,
        )
        .get(workspaceId) as { cnt?: number } | undefined
      return Number(row?.cnt ?? 0)
    } catch {
      try {
        const row = db
          .prepare(`SELECT COUNT(*) AS cnt FROM workspace_members WHERE workspace_id = ?`)
          .get(workspaceId) as { cnt?: number } | undefined
        return Number(row?.cnt ?? 0)
      } catch {
        return null
      }
    }
  }

  private loadLightweightWorkspaceMembers(
    db: DatabaseSync,
    workspaceId: string,
    accountId: string,
  ): { members: Array<{ id: string; role?: string; memberKind?: string }>; fromSqlTable: boolean } {
    try {
      const rows = db
        .prepare(`SELECT account_id, role, member_kind FROM workspace_members WHERE workspace_id = ?`)
        .all(workspaceId) as Array<{ account_id: string; role?: string; member_kind?: string }>
      if (rows.length > 0) {
        return {
          members: rows.map((r) => ({ id: r.account_id, role: r.role, memberKind: r.member_kind })),
          fromSqlTable: true,
        }
      }
    } catch {
      try {
        const rows = db
          .prepare(`SELECT account_id, role FROM workspace_members WHERE workspace_id = ?`)
          .all(workspaceId) as Array<{ account_id: string; role?: string }>
        if (rows.length > 0) {
          return {
            members: rows.map((r) => ({ id: r.account_id, role: r.role })),
            fromSqlTable: true,
          }
        }
      } catch {
        /* workspace_members table absent in isolated tests; fallback below */
      }
    }
    const store = this.access.accountStore()
    if (store?.members) {
      try {
        return {
          members: store.members(accountId, workspaceId).map((m) => ({ id: m.id, role: m.role })),
          fromSqlTable: false,
        }
      } catch {
        /* ignore */
      }
    }
    return { members: [], fromSqlTable: false }
  }

  private ensureWorkspaceDefaultChannel(workspaceId: string, accountId: string) {
    const db = this.db()
    let byWs = this.defaultChannelSynced.get(db)
    if (!byWs) {
      byWs = new Map<string, WorkspaceDefaultSyncState>()
      this.defaultChannelSynced.set(db, byWs)
    }
    const cached = byWs.get(workspaceId)
    if (cached) {
      if (!workspaceId) {
        if (!accountId || cached.syncedAccountIds.has(accountId)) return
      } else {
        const needsSelfSync = Boolean(
          accountId &&
            accountId !== 'local' &&
            !cached.syncedAccountIds.has(accountId) &&
            this.access.isInternalWorkspaceMember(accountId, workspaceId),
        )
        if (!needsSelfSync && cached.wsMemberCount !== null) {
          const currentCount = this.countInternalWorkspaceMembers(db, workspaceId)
          if (currentCount !== null && currentCount === cached.wsMemberCount) return
        }
      }
    }

    const defaultId = workspaceDefaultChannelId(workspaceId)
    const now = Date.now()
    const syncedAccountIds = new Set<string>(cached?.syncedAccountIds)
    let wsMemberCount: number | null = null

    if (workspaceId) {
      const { members: wsMembers, fromSqlTable } = this.loadLightweightWorkspaceMembers(db, workspaceId, accountId)
      const internalMembers: Array<{ id: string; role: 'owner' | 'admin' | 'member' }> = []
      for (const m of wsMembers) {
        if (!m.id) continue
        if (m.memberKind === 'external' || m.memberKind === 'guest') continue
        if (!this.access.isInternalWorkspaceMember(m.id, workspaceId)) continue
        const role = m.role === 'owner' ? 'owner' : m.role === 'admin' ? 'admin' : 'member'
        internalMembers.push({ id: m.id, role })
      }
      // 仅在确有缺失（默认群不存在或有成员未入群）时才开启写事务，避免请求路径上空的 BEGIN IMMEDIATE / COMMIT。
      const channelExists = Boolean(db.prepare(`SELECT 1 AS ok FROM channels WHERE id = ? LIMIT 1`).get(defaultId))
      const presentAccountIds = channelExists
        ? new Set(
            (
              db
                .prepare(`SELECT member_id FROM channel_members WHERE channel_id = ? AND member_type = 'account'`)
                .all(defaultId) as Array<{ member_id: string }>
            ).map((r) => r.member_id),
          )
        : new Set<string>()
      const missingMembers = internalMembers.filter((m) => !presentAccountIds.has(m.id))
      if (!channelExists || missingMembers.length > 0) {
        runInImmediateTransaction(db, () => {
          const existing = db.prepare(`SELECT id FROM channels WHERE id = ? LIMIT 1`).get(defaultId)
          if (!existing) {
            db.prepare(
              `INSERT INTO channels (id, workspace_id, kind, dm_key, name, topic, access_mode, config_json, created_by, created_at, updated_at)
               VALUES (?, ?, 'channel', '', '空间群', '', 'workspace', ?, ?, ?, 0)
               ON CONFLICT DO NOTHING`,
            ).run(defaultId, workspaceId, JSON.stringify({ workspaceDefault: true }), accountId || 'system', now)
          }
          const insertMember = db.prepare(
            `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at)
             VALUES (?, 'account', ?, ?, 'system', ?)
             ON CONFLICT DO NOTHING`,
          )
          for (const m of channelExists ? missingMembers : internalMembers) {
            insertMember.run(defaultId, m.id, m.role, now)
          }
        })
      }
      syncedAccountIds.clear()
      for (const m of internalMembers) syncedAccountIds.add(m.id)
      wsMemberCount = fromSqlTable ? this.countInternalWorkspaceMembers(db, workspaceId) : null
    } else {
      runInImmediateTransaction(db, () => {
        const existing = db.prepare(`SELECT id FROM channels WHERE id = ? LIMIT 1`).get(defaultId)
        if (!existing) {
          db.prepare(
            `INSERT INTO channels (id, workspace_id, kind, dm_key, name, topic, access_mode, config_json, created_by, created_at, updated_at)
             VALUES (?, ?, 'channel', '', '空间群', '', 'workspace', ?, ?, ?, 0)
             ON CONFLICT DO NOTHING`,
          ).run(defaultId, workspaceId, JSON.stringify({ workspaceDefault: true }), accountId || 'system', now)
        }
        if (accountId) {
          db.prepare(
            `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at)
             VALUES (?, 'account', ?, 'owner', 'system', ?)
             ON CONFLICT DO NOTHING`,
          ).run(defaultId, accountId, now)
        }
      })
      if (accountId) syncedAccountIds.add(accountId)
    }

    byWs.set(workspaceId, { wsMemberCount, syncedAccountIds })
  }

  listChannels(): ChannelSummary[] {
    const { accountId, workspaceId } = this.access.currentActorIds()
    if (workspaceId) {
      const pruned = this.members.pruneRemovedWorkspaceMembers({ workspaceId })
      if (pruned.length > 0) this.invalidateDefaultChannelSync(workspaceId)
    }
    this.ensureWorkspaceDefaultChannel(workspaceId, accountId)
    const db = this.db()
    const rows = db
      .prepare(
        `SELECT * FROM channels
         WHERE workspace_id = ?
         ORDER BY updated_at DESC, created_at DESC`,
      )
      .all(workspaceId) as ChannelRow[]
    if (rows.length === 0) return []

    const channelIds = rows.map((r) => r.id)
    const allMembers: MemberRow[] = []
    for (let i = 0; i < channelIds.length; i += 400) {
      const chunk = channelIds.slice(i, i + 400)
      const placeholders = chunk.map(() => '?').join(', ')
      const chunkRows = db
        .prepare(
          `SELECT * FROM channel_members
           WHERE channel_id IN (${placeholders})
           ORDER BY added_at ASC, member_type ASC, member_id ASC`,
        )
        .all(...chunk) as MemberRow[]
      for (const m of chunkRows) allMembers.push(m)
    }
    const membersByChannel = new Map<string, MemberRow[]>()
    const memberChannelSet = new Set<string>()
    const hiddenChannelSet = new Set<string>()
    for (const m of allMembers) {
      let list = membersByChannel.get(m.channel_id)
      if (!list) {
        list = []
        membersByChannel.set(m.channel_id, list)
      }
      list.push(m)
      if (m.member_type === 'account' && m.member_id === accountId) {
        memberChannelSet.add(m.channel_id)
        if (Number(m.hidden_at ?? 0) > 0) {
          hiddenChannelSet.add(m.channel_id)
        }
      }
    }

    const isInternal =
      accountId === 'local' || !workspaceId ? true : this.access.isInternalWorkspaceMember(accountId, workspaceId)
    const readable = rows.filter((row) => {
      if (hiddenChannelSet.has(row.id)) return false
      if (accountId === 'local' || !row.workspace_id) return true
      if (row.access_mode === 'workspace' && isInternal) return true
      return memberChannelSet.has(row.id)
    })
    if (readable.length === 0) return []

    return this.summaries
      .buildSummariesBatch(readable, accountId, membersByChannel)
      .filter((summary) => !summary.hidden)
      .sort(
        (a, b) =>
          Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
          b.lastMessageAt - a.lastMessageAt ||
          b.updatedAt - a.updatedAt,
      )
  }

  private enqueueLargeChannelMemberRead(
    channelId: string,
    workspaceId: string,
    update: PendingMemberReadUpdate,
  ) {
    let batch = this.pendingMemberReads.get(channelId)
    if (!batch) {
      const timer = setTimeout(() => {
        const obs = getObservabilityPort(this.ctx)
        if (obs?.runWithObsContext) {
          obs.runWithObsContext('channels:member-read-flush', () => this.flushLargeChannelMemberReads(channelId))
        } else {
          this.flushLargeChannelMemberReads(channelId)
        }
      }, LARGE_CHANNEL_READ_COALESCE_MS)
      timer.unref?.()
      batch = { workspaceId, timer, updates: new Map() }
      this.pendingMemberReads.set(channelId, batch)
    }
    const prev = batch.updates.get(update.accountId)
    if (!prev || update.lastReadSeq > prev.lastReadSeq) {
      batch.updates.delete(update.accountId)
      batch.updates.set(update.accountId, update)
    }
  }

  private flushLargeChannelMemberReads(channelId: string) {
    const batch = this.pendingMemberReads.get(channelId)
    if (!batch) return
    this.pendingMemberReads.delete(channelId)
    if (batch.updates.size === 0) return
    try {
      const ch = this.db().prepare(`SELECT access_mode FROM channels WHERE id = ?`).get(channelId) as
        | { access_mode?: string }
        | undefined
      if (!ch) return
      const audience = this.access.channelHumanAccountIds(channelId, batch.workspaceId, ch.access_mode === 'workspace')
      if (audience.length === 0) return
      const entries = [...batch.updates.values()]
      const toBroadcast =
        entries.length > LARGE_CHANNEL_MAX_MEMBER_READ_PER_FLUSH
          ? entries.slice(-LARGE_CHANNEL_MAX_MEMBER_READ_PER_FLUSH)
          : entries
      for (const item of toBroadcast) {
        this.access.broadcastToAccounts(audience, batch.workspaceId, 'channel/member-read', {
          channelId,
          accountId: item.accountId,
          lastReadSeq: item.lastReadSeq,
          name: item.name,
          ...(item.avatar ? { avatar: item.avatar } : {}),
        })
      }
    } catch {
      /* ignore if db closed on shutdown */
    }
  }

  markRead(channelId: string, upToSeq?: number): { ok: true; channelId: string; lastReadSeq: number } {
    const { accountId } = this.access.currentActorIds()
    const row = this.access.requireChannelRow(channelId, accountId)
    const db = this.db()
    const maxRow = db
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM channel_messages WHERE channel_id = ? AND ephemeral_to = ''`)
      .get(channelId) as { max_seq?: number } | undefined
    const maxSeq = Number(maxRow?.max_seq ?? 0)
    const targetSeq =
      typeof upToSeq === 'number' && Number.isFinite(upToSeq) && upToSeq > 0
        ? Math.min(maxSeq, Math.floor(upToSeq))
        : maxSeq
    const existingMember = this.access.isChannelMember(channelId, accountId)
    const prevSeq = existingMember ? Number(existingMember.last_read_seq ?? 0) : 0
    let finalSeq = prevSeq
    if (!existingMember) {
      db.prepare(
        `INSERT INTO channel_members (channel_id, member_type, member_id, role, last_read_seq, added_by, added_at)
         VALUES (?, 'account', ?, 'member', ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      ).run(channelId, accountId, targetSeq, accountId, Date.now())
      const updatedRow = db
        .prepare(
          `SELECT last_read_seq FROM channel_members WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
        )
        .get(channelId, accountId) as { last_read_seq?: number } | undefined
      finalSeq = Number(updatedRow?.last_read_seq ?? targetSeq)
    } else if (targetSeq > prevSeq) {
      db.prepare(
        `UPDATE channel_members
         SET last_read_seq = CASE WHEN last_read_seq > ? THEN last_read_seq ELSE ? END
         WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
      ).run(targetSeq, targetSeq, channelId, accountId)
      const updatedRow = db
        .prepare(
          `SELECT last_read_seq FROM channel_members WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
        )
        .get(channelId, accountId) as { last_read_seq?: number } | undefined
      finalSeq = Number(updatedRow?.last_read_seq ?? targetSeq)
    }
    const notices = getNoticesPort(this.ctx)
    try {
      notices?.markSourceRead?.(`channel-mention:${channelId}`)
    } catch {
      /* ignore */
    }
    this.access.broadcastToAccounts([accountId], row.workspace_id, 'channel/read', {
      channelId,
      lastReadSeq: finalSeq,
    })
    if (finalSeq > 0 && (!existingMember || finalSeq > prevSeq)) {
      const readerAvatar = this.access.accountAvatar(accountId, row.workspace_id)
      const readerName = this.access.accountLabel(accountId, row.workspace_id)
      const audience = this.access.channelHumanAccountIds(channelId, row.workspace_id, row.access_mode === 'workspace')
      if (audience.length >= LARGE_CHANNEL_BROADCAST_THRESHOLD) {
        this.enqueueLargeChannelMemberRead(channelId, row.workspace_id, {
          accountId,
          lastReadSeq: finalSeq,
          name: readerName,
          ...(readerAvatar ? { avatar: readerAvatar } : {}),
        })
      } else if (audience.length > 0) {
        this.access.broadcastToAccounts(audience, row.workspace_id, 'channel/member-read', {
          channelId,
          accountId,
          lastReadSeq: finalSeq,
          name: readerName,
          ...(readerAvatar ? { avatar: readerAvatar } : {}),
        })
      }
    }
    return { ok: true, channelId, lastReadSeq: finalSeq }
  }

  openOrCreateDm(targetAccountId: string): ChannelDetailPayload {
    const { accountId, workspaceId } = this.access.currentActorIds()
    const target = String(targetAccountId ?? '').trim()
    if (!target) throw new Error('目标成员 ID 不能为空')
    if (workspaceId && accountId !== 'local') {
      const store = this.access.accountStore()
      if (store?.isMember && !store.isMember(target, workspaceId)) {
        throw new Error('permission denied: 该用户不是当前空间成员')
      }
    }
    const pair = [accountId, target].sort()
    const dmKey = `${pair[0]}\0${pair[1]}`
    const db = this.db()
    const existing = db
      .prepare(`SELECT * FROM channels WHERE workspace_id = ? AND kind = 'dm' AND dm_key = ? LIMIT 1`)
      .get(workspaceId, dmKey) as ChannelRow | undefined
    if (existing) {
      db.prepare(
        `UPDATE channel_members SET hidden_at = 0
         WHERE channel_id = ? AND member_type = 'account' AND member_id = ? AND hidden_at > 0`,
      ).run(existing.id, accountId)
      const detail = this.getChannelDetail(existing.id)
      this.access.broadcastToAccounts([accountId], workspaceId, 'channel/updated', { channel: detail.channel })
      return detail
    }

    const id = allocateRecordId()
    const now = Date.now()
    const peerLabel = this.access.accountLabel(target)
    db.prepare(
      `INSERT INTO channels (id, workspace_id, kind, dm_key, name, topic, access_mode, created_by, created_at, updated_at)
       VALUES (?, ?, 'dm', ?, ?, '', 'private', ?, ?, ?)`,
    ).run(id, workspaceId, dmKey, peerLabel, accountId, now, now)

    const addMemberStmt = db.prepare(
      `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at)
       VALUES (?, 'account', ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
    addMemberStmt.run(id, accountId, 'owner', accountId, now)
    if (target !== accountId) {
      addMemberStmt.run(id, target, 'member', accountId, now)
    }

    const detail = this.getChannelDetail(id)
    this.access.broadcastToChannel(id, workspaceId, 'channel/updated', { channel: detail.channel })
    return detail
  }

  createChannel(input: {
    name?: string
    topic?: string
    kind?: GroupChannelKind
    accessMode?: ChannelAccessMode
    forumTags?: string[]
    memberAccountIds?: string[]
    agentIds?: string[]
    agentContextMode?: ChannelAgentContextMode
  }): ChannelDetailPayload {
    const { accountId, workspaceId } = this.access.currentActorIds()
    if (this.access.isReadOnlyWorkspaceAccount(accountId, workspaceId)) {
      throw new Error('permission denied: 只读成员或访客无法新建聊天')
    }
    const kind = normalizeGroupChannelKind(input.kind)
    const accessMode: ChannelAccessMode = input.accessMode === 'workspace' ? 'workspace' : 'private'
    if (accessMode === 'workspace' && !this.access.isInternalWorkspaceMember(accountId, workspaceId)) {
      throw new Error('permission denied: 仅空间内部成员可创建空间全员可见的聊天')
    }
    const agentContextMode = normalizeAgentContextMode(input.agentContextMode)
    const cleanHumanIds: string[] = []
    for (const memberId of input.memberAccountIds ?? []) {
      const clean = String(memberId ?? '').trim()
      if (!clean || clean === accountId || cleanHumanIds.includes(clean)) continue
      cleanHumanIds.push(clean)
    }
    const cleanAgentIds: string[] = []
    for (const agentId of input.agentIds ?? []) {
      const clean = String(agentId ?? '').trim()
      if (!clean || cleanAgentIds.includes(clean)) continue
      const meta = this.access.agentMeta(clean)
      if (accountId !== 'local' && meta.ownerAccountId !== 'local' && meta.ownerAccountId !== accountId) {
        continue
      }
      cleanAgentIds.push(clean)
    }
    const providedName = String(input.name ?? '').trim().slice(0, 80)
    const fallbackByKind =
      kind === 'announcement'
        ? '新公告频道'
        : kind === 'forum'
          ? '新论坛频道'
          : buildDefaultChannelName(
              [this.access.accountLabel(accountId, workspaceId), ...cleanHumanIds.map((m) => this.access.accountLabel(m, workspaceId))],
              cleanAgentIds.map((a) => this.access.agentMeta(a).name),
            )
    const name = providedName || fallbackByKind
    const topic = String(input.topic ?? '').trim().slice(0, 240)
    const forumTags = normalizeForumTags(input.forumTags, 12)
    const configJson = JSON.stringify(forumTags.length > 0 ? { forumTags } : {})
    const id = allocateRecordId()
    const now = Date.now()
    const db = this.db()
    db.prepare(
      `INSERT INTO channels (id, workspace_id, kind, name, topic, access_mode, config_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, workspaceId, kind, name, topic, accessMode, configJson, accountId, now, now)

    const addMemberStmt = db.prepare(
      `INSERT INTO channel_members (channel_id, member_type, member_id, role, context_mode, added_by, added_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
    let memberTs = now
    addMemberStmt.run(id, 'account', accountId, 'owner', 'summary', accountId, memberTs++)
    for (const clean of cleanHumanIds) {
      addMemberStmt.run(id, 'account', clean, 'member', 'summary', accountId, memberTs++)
    }
    for (const clean of cleanAgentIds) {
      addMemberStmt.run(id, 'agent', clean, 'member', agentContextMode, accountId, memberTs++)
    }

    const detail = this.getChannelDetail(id)
    this.access.broadcastToChannel(id, workspaceId, 'channel/updated', { channel: detail.channel })
    return detail
  }

  async autoNameChannel(channelId: string): Promise<ChannelSummary> {
    const { accountId } = this.access.currentActorIds()
    const row = this.access.requireChannelRow(channelId, accountId)
    if (row.kind === 'dm') return this.summaries.toSummary(row, accountId)
    const msgs = this.db()
      .prepare(
        `SELECT sender_type, sender_id, text FROM channel_messages
         WHERE channel_id = ? AND ephemeral_to = '' AND sender_type IN ('account', 'agent')
         ORDER BY seq ASC LIMIT 12`,
      )
      .all(channelId) as Array<{ sender_type: string; sender_id: string; text: string }>
    if (msgs.length === 0) {
      const fallback = this.members.defaultNameForChannel(channelId, row.workspace_id)
      return this.applyChannelAutoName(channelId, row, accountId, fallback)
    }

    const transcript = msgs
      .map((m) => {
        const who =
          m.sender_type === 'agent'
            ? this.access.agentMeta(m.sender_id).name
            : this.access.accountLabel(m.sender_id, row.workspace_id)
        return `${who}: ${m.text.slice(0, 200)}`
      })
      .join('\n')

    const fallbackFromText = () => {
      const first = msgs.find((m) => m.text.trim())?.text ?? ''
      const stripped = first
        .replace(/@[^\s@]+/g, ' ')
        .replace(/[`*_#>\[\]()]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (!stripped) return this.members.defaultNameForChannel(channelId, row.workspace_id)
      return stripped.length > 16 ? `${stripped.slice(0, 16)}…` : stripped
    }

    let generated = ''
    try {
      const llm = this.resolveLlmClient('', accountId, accountId)
      const res = await llm.chat(
        [
          {
            role: 'system',
            content:
              '你是聊天命名助手。请根据聊天记录生成一个简短准确的中文标题（4到12个字），不要加引号、书名号或多余解释，只输出标题本身。',
          },
          { role: 'user', content: transcript },
        ],
        [],
      )
      const raw = String(res?.content ?? '')
        .split(/\r?\n/)[0]
        ?.replace(/^[\s"'「」『』《》【】#*-]+|[\s"'「」『』《》【】。，,.!?！？]+$/g, '')
        .trim()
      if (raw && !raw.startsWith('未配置 API Key')) {
        generated = raw.slice(0, 24)
      }
    } catch {
      /* fallback below */
    }

    const nextName = generated || fallbackFromText()
    return this.applyChannelAutoName(channelId, row, accountId, nextName)
  }

  private applyChannelAutoName(channelId: string, row: ChannelRow, accountId: string, nextName: string): ChannelSummary {
    const clean = nextName.trim().slice(0, 80)
    if (!clean || clean === row.name) return this.summaries.toSummary(row, accountId)
    const now = Date.now()
    this.db().prepare(`UPDATE channels SET name = ?, updated_at = ? WHERE id = ?`).run(clean, now, channelId)
    const updated = this.summaries.toSummary(this.access.requireChannelRow(channelId, accountId), accountId)
    this.access.broadcastToChannel(channelId, row.workspace_id, 'channel/updated', { channel: updated })
    return updated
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
    if (this.dbHandle.hasSqlDriver()) return
    const countRow = this.db()
      .prepare(`SELECT COUNT(*) AS cnt FROM channel_messages WHERE channel_id = ? AND ephemeral_to = '' AND sender_type IN ('account', 'agent')`)
      .get(channelId) as { cnt?: number } | undefined
    if (Number(countRow?.cnt ?? 0) < 2) return
    const expectedDefault = this.members.defaultNameForChannel(channelId, row.workspace_id)
    if (row.name !== expectedDefault) return
    this.rememberAutoNamed(channelId)
    void runWithAccount(accountId, () =>
      runWithRequestWorkspace(row.workspace_id, () => this.autoNameChannel(channelId)),
    ).catch(() => undefined)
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
  ): ChannelSummary {
    const { accountId } = this.access.currentActorIds()
    const row = this.access.requireChannelRow(channelId, accountId)
    if (!this.access.canManageChannel(row, accountId)) throw new Error('permission denied: 仅群主或管理员可修改群信息')
    if (row.kind === 'dm' && patch.kind !== undefined) {
      throw new Error('私聊不支持切换频道模式')
    }
    const nextName = patch.name !== undefined ? String(patch.name).trim().slice(0, 80) : row.name
    if (!nextName) throw new Error('群聊名称不能为空')
    const nextTopic = patch.topic !== undefined ? String(patch.topic).trim().slice(0, 240) : row.topic
    const nextMode: ChannelAccessMode =
      patch.accessMode !== undefined ? (patch.accessMode === 'workspace' ? 'workspace' : 'private') : (row.access_mode === 'workspace' ? 'workspace' : 'private')
    if (row.kind === 'dm' && patch.accessMode === 'workspace') {
      throw new Error('私聊不支持设为空间全员可见')
    }
    if (isWorkspaceDefaultRow(row) && patch.accessMode !== undefined && nextMode !== 'workspace') {
      throw new Error('空间群为空间默认群聊，访问权限不可改为仅受邀成员')
    }
    if (nextMode === 'workspace' && !this.access.isInternalWorkspaceMember(accountId, row.workspace_id)) {
      throw new Error('permission denied: 仅空间内部成员可将聊天设为空间全员可见')
    }
    const prevAudience = this.access.channelHumanAccountIds(channelId, row.workspace_id, row.access_mode === 'workspace')
    const nextKind: ChannelKind =
      row.kind === 'dm'
        ? 'dm'
        : patch.kind !== undefined
          ? normalizeGroupChannelKind(patch.kind)
          : normalizeChannelKind(row.kind)
    const prevConfig = safeJsonParse<ChannelConfigJson>(row.config_json, {})
    const nextConfig: ChannelConfigJson = { ...prevConfig }
    if (patch.forumTags !== undefined) {
      const cleaned = normalizeForumTags(patch.forumTags, 12)
      if (cleaned.length > 0) nextConfig.forumTags = cleaned
      else delete nextConfig.forumTags
    }
    const now = Date.now()
    this.db()
      .prepare(`UPDATE channels SET kind = ?, name = ?, topic = ?, access_mode = ?, config_json = ?, updated_at = ? WHERE id = ?`)
      .run(nextKind, nextName, nextTopic, nextMode, JSON.stringify(nextConfig), now, channelId)
    const updatedRow = this.access.requireChannelRow(channelId, accountId)
    const nextAudience = this.access.channelHumanAccountIds(channelId, updatedRow.workspace_id, nextMode === 'workspace')
    const nextSet = new Set(nextAudience)
    const removedAudience = prevAudience.filter((id) => !nextSet.has(id))
    if (removedAudience.length > 0) {
      this.access.broadcastToAccounts(removedAudience, updatedRow.workspace_id, 'channel/deleted', { id: channelId })
    }
    this.summaries.broadcastChannelSummaryPerViewer(updatedRow, nextAudience)
    return this.summaries.toSummary(updatedRow, accountId)
  }

  deleteChannel(channelId: string): { ok: true; id: string } {
    const { accountId } = this.access.currentActorIds()
    const row = this.access.requireChannelRow(channelId, accountId)
    if (isWorkspaceDefaultRow(row)) {
      throw new Error('permission denied: 空间群为默认群聊，不可解散或删除')
    }
    if (!this.access.canManageChannel(row, accountId)) throw new Error('permission denied: 仅群主或管理员可解散群聊')
    const humanIds = this.access.channelHumanAccountIds(channelId, row.workspace_id, row.access_mode === 'workspace')
    this.runner.abortChannelQueues(channelId)
    this.autoNamedAttempted.delete(channelId)
    const pendingReads = this.pendingMemberReads.get(channelId)
    if (pendingReads) {
      clearTimeout(pendingReads.timer)
      this.pendingMemberReads.delete(channelId)
    }
    this.typingWindowByChannel.delete(channelId)
    const db = this.db()
    runInImmediateTransaction(db, () => {
      db.prepare(`DELETE FROM channel_webhooks WHERE channel_id = ?`).run(channelId)
      db.prepare(`DELETE FROM channel_thread_follows WHERE channel_id = ?`).run(channelId)
      db.prepare(`DELETE FROM channel_message_reactions WHERE channel_id = ?`).run(channelId)
      db.prepare(`DELETE FROM channel_saved_messages WHERE channel_id = ?`).run(channelId)
      db.prepare(`DELETE FROM channel_agent_runs WHERE channel_id = ?`).run(channelId)
      db.prepare(`DELETE FROM channel_messages WHERE channel_id = ?`).run(channelId)
      db.prepare(`DELETE FROM channel_members WHERE channel_id = ?`).run(channelId)
      db.prepare(`DELETE FROM channels WHERE id = ?`).run(channelId)
    })
    const accStore = this.access.accountStore()
    if (accStore?.cleanupChannelGrants) {
      accStore.cleanupChannelGrants(row.workspace_id, channelId)
    } else {
      try {
        db.prepare(`DELETE FROM record_grants WHERE subject_type = 'channel' AND subject_id = ?`).run(channelId)
      } catch {
        /* ignore when record_grants table absent in isolated tests */
      }
      accStore?.authorization?.invalidateAll?.()
    }
    this.access.broadcastToAccounts(humanIds, row.workspace_id, 'channel/deleted', { id: channelId })
    return { ok: true, id: channelId }
  }

  getChannelDetail(channelId: string, limit = 100): ChannelDetailPayload {
    const { accountId } = this.access.currentActorIds()
    const row = this.access.requireChannelRow(channelId, accountId)
    const sharedProfiles = new Map<string, ChannelProfile>()
    const memberRows = this.members.loadMemberRows(channelId)
    const members = this.members.mapMemberRows(memberRows, accountId, row.workspace_id, sharedProfiles)
    const page = this.messages.listMessagesPageForRow(row, accountId, limit, undefined, sharedProfiles)
    const activities = this.runner.listActivities(channelId, accountId)
    const summary = this.summaries.toSummary(row, accountId, memberRows, sharedProfiles)
    return {
      channel: summary,
      members,
      messages: page.messages,
      hasMoreMessages: page.hasMore,
      activities,
      myAccountId: accountId,
      canManageMembers: Boolean(summary.canManage),
    }
  }

  updatePreferences(channelId: string, patch: { muted?: boolean; pinned?: boolean; hidden?: boolean }): ChannelSummary {
    const { accountId } = this.access.currentActorIds()
    const row = this.access.requireChannelRow(channelId, accountId)
    if (patch.hidden === true && isWorkspaceDefaultRow(row)) {
      throw new Error('空间群为默认群聊，不可隐藏')
    }
    const db = this.db()
    if (!this.access.isChannelMember(channelId, accountId)) {
      db.prepare(
        `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at)
         VALUES (?, 'account', ?, 'member', ?, ?)
         ON CONFLICT DO NOTHING`,
      ).run(channelId, accountId, accountId, Date.now())
    }
    if (typeof patch.muted === 'boolean') {
      db.prepare(
        `UPDATE channel_members SET muted = ? WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
      ).run(patch.muted ? 1 : 0, channelId, accountId)
    }
    if (typeof patch.pinned === 'boolean') {
      db.prepare(
        `UPDATE channel_members SET pinned = ? WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
      ).run(patch.pinned ? 1 : 0, channelId, accountId)
    }
    if (typeof patch.hidden === 'boolean') {
      db.prepare(
        `UPDATE channel_members SET hidden_at = ? WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
      ).run(patch.hidden ? Date.now() : 0, channelId, accountId)
    }
    const summary = this.summaries.toSummary(row, accountId)
    this.access.broadcastToAccounts([accountId], row.workspace_id, 'channel/updated', { channel: summary })
    return summary
  }

  leaveChannel(channelId: string): { ok: true; channelId: string } {
    const { accountId } = this.access.currentActorIds()
    const row = this.access.requireChannelRow(channelId, accountId)
    if (isWorkspaceDefaultRow(row)) throw new Error('空间群为默认群聊，不可退出')
    if (row.kind === 'dm') throw new Error('私聊不支持退出，请隐藏对话')
    if (row.created_by === accountId && accountId !== 'local') {
      throw new Error('群主不能直接退群，请先解散聊天')
    }
    const db = this.db()
    db.prepare(`DELETE FROM channel_members WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`).run(
      channelId,
      accountId,
    )
    db.prepare(`DELETE FROM channel_thread_follows WHERE channel_id = ? AND account_id = ?`).run(channelId, accountId)
    this.access.accountStore()?.authorization?.invalidateAll?.()
    const members = this.members.listMembers(channelId, accountId, row.workspace_id)
    this.access.broadcastToChannel(channelId, row.workspace_id, 'channel/members', { channelId, members })
    if (row.access_mode === 'private') {
      this.access.broadcastToAccounts([accountId], row.workspace_id, 'channel/deleted', { id: channelId })
    }
    return { ok: true, channelId }
  }

  private recordTypingLastSent(actorKey: string, now: number) {
    this.typingLastSentByActor.set(actorKey, now)
  }

  notifyTyping(channelId: string): { ok: true } {
    const { accountId } = this.access.currentActorIds()
    const row = this.access.requireChannelRow(channelId, accountId)
    const now = Date.now()
    const actorKey = `${channelId}\0${accountId}`
    const prevSent = this.typingLastSentByActor.get(actorKey) ?? 0
    if (prevSent > 0 && now - prevSent < TYPING_PER_USER_THROTTLE_MS) {
      return { ok: true }
    }
    const others = this.access
      .channelHumanAccountIds(channelId, row.workspace_id, row.access_mode === 'workspace')
      .filter((id) => id !== accountId)
    if (others.length === 0) return { ok: true }

    if (others.length + 1 >= LARGE_CHANNEL_BROADCAST_THRESHOLD) {
      if (prevSent > 0 && now - prevSent < LARGE_CHANNEL_TYPING_USER_THROTTLE_MS) {
        return { ok: true }
      }
      let win = this.typingWindowByChannel.get(channelId)
      if (!win || now - win.windowStart >= LARGE_CHANNEL_TYPING_USER_THROTTLE_MS) {
        win = { windowStart: now, count: 0 }
        this.typingWindowByChannel.set(channelId, win)
      }
      if (win.count >= LARGE_CHANNEL_TYPING_MAX_PER_WINDOW) {
        return { ok: true }
      }
      win.count += 1
    }

    this.recordTypingLastSent(actorKey, now)
    this.access.broadcastToAccounts(others, row.workspace_id, 'channel/typing', {
      channelId,
      accountId,
      accountName: this.access.accountLabel(accountId, row.workspace_id),
      ts: now,
    })
    return { ok: true }
  }

  // --- Members Delegation ---

  addMember(
    channelId: string,
    memberType: ChannelMemberType,
    memberId: string,
    contextMode: ChannelAgentContextMode = 'summary',
  ): ChannelMemberView[] {
    return this.members.addMember(channelId, memberType, memberId, contextMode)
  }

  addMembers(
    channelId: string,
    memberType: ChannelMemberType,
    memberIds: string[],
    contextMode: ChannelAgentContextMode = 'summary',
  ) {
    return this.members.addMembers(channelId, memberType, memberIds, contextMode)
  }

  updateAgentContextMode(channelId: string, agentId: string, contextMode: ChannelAgentContextMode): ChannelMemberView[] {
    return this.members.updateAgentContextMode(channelId, agentId, contextMode)
  }

  async syncChannelToAgent(channelId: string, agentId: string, messageId?: string) {
    return this.members.syncChannelToAgent(channelId, agentId, messageId)
  }

  removeMember(channelId: string, memberType: ChannelMemberType, memberId: string): ChannelMemberView[] {
    return this.members.removeMember(channelId, memberType, memberId)
  }

  listMembers(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    workspaceId?: string,
    skipPrune = false,
  ): ChannelMemberView[] {
    return this.members.listMembers(channelId, viewerAccountId, workspaceId, skipPrune)
  }

  // --- Messages, Threads, Reactions, Pins, Saves, Search ---

  listMessagesPage(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 100,
    beforeSeq?: number,
  ): { messages: ChannelMessageView[]; hasMore: boolean } {
    return this.messages.listMessagesPage(channelId, viewerAccountId, limit, beforeSeq)
  }

  listMessagesAround(
    channelId: string,
    targetMessageId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 60,
  ): { messages: ChannelMessageView[]; hasMore: boolean } {
    return this.messages.listMessagesAround(channelId, targetMessageId, viewerAccountId, limit)
  }

  listMessages(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 100,
    beforeSeq?: number,
  ): ChannelMessageView[] {
    return this.messages.listMessages(channelId, viewerAccountId, limit, beforeSeq)
  }

  getThread(channelId: string, rootMsgId: string): ChannelThreadPayload {
    return this.messages.getThread(channelId, rootMsgId)
  }

  setThreadFollow(channelId: string, rootMsgId: string, follow: boolean) {
    return this.messages.setThreadFollow(channelId, rootMsgId, follow)
  }

  async summarizeChannel(channelId: string, opts?: { unreadOnly?: boolean }) {
    return this.messages.summarizeChannel(channelId, opts)
  }

  editMessage(channelId: string, messageId: string, text: string): ChannelMessageView {
    return this.messages.editMessage(channelId, messageId, text)
  }

  updateForumPost(
    channelId: string,
    messageId: string,
    patch: { text?: string; postTitle?: string; postTags?: string[]; postStatus?: ForumPostStatus },
  ): ChannelMessageView {
    return this.messages.updateForumPost(channelId, messageId, patch)
  }

  recallMessage(channelId: string, messageId: string): ChannelMessageView {
    return this.messages.recallMessage(channelId, messageId)
  }

  toggleReaction(
    channelId: string,
    messageId: string,
    emoji: string,
  ): { channelId: string; messageId: string; reactions: ChannelReactionSummary[] } {
    return this.messages.toggleReaction(channelId, messageId, emoji)
  }

  togglePinMessage(channelId: string, messageId: string): ChannelMessageView {
    return this.messages.togglePinMessage(channelId, messageId)
  }

  listPinnedMessages(channelId: string): ChannelMessageView[] {
    return this.messages.listPinnedMessages(channelId)
  }

  toggleSaveMessage(channelId: string, messageId: string): { ok: true; saved: boolean; messageId: string } {
    return this.messages.toggleSaveMessage(channelId, messageId)
  }

  listSavedMessages(): ChannelSavedMessageView[] {
    return this.messages.listSavedMessages()
  }

  searchMessages(opts: { q: string; channelId?: string; senderId?: string; limit?: number }): ChannelSearchHit[] {
    return this.messages.searchMessages(opts)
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
  ): { message: ChannelMessageView; triggeredRunIds: string[] } {
    const { accountId } = this.access.currentActorIds()
    const channel = this.access.requireChannelRow(channelId, accountId)
    if (this.access.isReadOnlyWorkspaceAccount(accountId, channel.workspace_id)) {
      throw new Error('permission denied: 只读成员或访客无权在聊天中发言')
    }
    const channelKind = normalizeChannelKind(channel.kind)
    const text = String(input.text ?? '').trim()
    let threadRootId = String(input.threadRootId ?? '').trim()
    if (threadRootId) {
      const rootRow = this.db()
        .prepare(`SELECT id, thread_root_id, ephemeral_to, meta_json FROM channel_messages WHERE id = ? AND channel_id = ?`)
        .get(threadRootId, channelId) as
        | { id?: string; thread_root_id?: string; ephemeral_to?: string; meta_json?: string }
        | undefined
      if (!rootRow || rootRow.ephemeral_to) throw new Error('未找到对应的话题根消息')
      threadRootId = rootRow.thread_root_id?.trim() || rootRow.id!
      if (channelKind === 'forum') {
        const canonicalRoot =
          threadRootId === rootRow.id
            ? rootRow
            : (this.db()
                .prepare(`SELECT meta_json FROM channel_messages WHERE id = ? AND channel_id = ?`)
                .get(threadRootId, channelId) as { meta_json?: string } | undefined)
        const rootMeta = safeJsonParse<ChannelMessageMeta>(canonicalRoot?.meta_json, {})
        if (rootMeta.postStatus === 'closed') {
          throw new Error('该帖子已关闭，重新打开后可继续回复')
        }
      }
    } else if (channelKind === 'announcement' && !this.access.canManageChannel(channel, accountId)) {
      throw new Error('permission denied: 公告频道仅群主或管理员可发布公告，请在公告下方的讨论串中回复')
    }
    const attachments: ChannelAttachment[] = Array.isArray(input.attachments)
      ? input.attachments
          .filter((a) => a && typeof a === 'object' && typeof a.id === 'string' && typeof a.url === 'string')
          .slice(0, 12)
          .map((a) => ({
            id: String(a.id),
            name: String(a.name || a.id).slice(0, 140),
            mime: String(a.mime || 'application/octet-stream'),
            size: Number(a.size) || 0,
            url: String(a.url),
            kind: a.kind === 'image' ? 'image' : 'file',
          }))
      : []
    const cleanPostTitle = String(input.postTitle ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
    if (!text && attachments.length === 0 && !(channelKind === 'forum' && !threadRootId && cleanPostTitle)) {
      throw new Error('消息内容不能为空')
    }

    if (channel.access_mode === 'workspace' && !this.access.isChannelMember(channelId, accountId)) {
      this.db()
        .prepare(
          `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at)
           VALUES (?, 'account', ?, 'member', ?, ?)
           ON CONFLICT DO NOTHING`,
        )
        .run(channelId, accountId, accountId, Date.now())
    }

    const allMembers = this.members.listMembers(channelId, accountId)
    const channelAgents = allMembers
      .filter((m) => m.memberType === 'agent')
      .map((m) => ({ id: m.memberId, name: m.name }))
    const channelHumans = allMembers
      .filter((m) => m.memberType === 'account')
      .map((m) => ({ id: m.memberId, name: m.name }))
    const { agentIds, mentions } = resolveMentionedAgents(text, input.mentions ?? [], channelAgents, channelHumans)

    const viaAgentId = String(input.viaAgentId ?? '').trim()
    const viaMeta = viaAgentId ? this.access.agentMeta(viaAgentId) : null
    const messageMeta: ChannelMessageMeta = {}
    if (viaAgentId) {
      messageMeta.viaAgentId = viaAgentId
      messageMeta.viaAgentName = viaMeta?.name || viaAgentId
    }
    if (channelKind === 'forum' && !threadRootId) {
      messageMeta.postTitle = deriveForumPostTitle(cleanPostTitle, text, attachments)
      const postTags = normalizeForumTags(input.postTags, 5)
      if (postTags.length > 0) messageMeta.postTags = postTags
      messageMeta.postStatus = input.postStatus ? normalizeForumPostStatus(input.postStatus) : 'open'
    }
    const message = this.messages.insertMessage({
      channelId,
      senderType: 'account',
      senderId: accountId,
      replyToId: input.replyToId ?? '',
      threadRootId,
      text,
      mentions,
      attachments,
      ...(Object.keys(messageMeta).length > 0 ? { meta: messageMeta } : {}),
    })

    this.messages.notifyMentionedHumans(channel, message, mentions, channelHumans)

    const activeRun = currentChannelRunContext()
    const nextHopCount = activeRun ? activeRun.hopCount + 1 : 0
    const nextVisited = activeRun ? new Set([...activeRun.visitedAgents, activeRun.agentId]) : new Set<string>()
    const triggeredRunIds: string[] = []
    if (!input.suppressAgentTrigger && nextHopCount <= MAX_CHANNEL_HANDOFF_HOPS) {
      const effectiveThreadRootId = threadRootId || (channelKind === 'forum' ? message.id : '')
      for (const agentId of agentIds) {
        if (viaAgentId && agentId === viaAgentId) continue
        if (nextVisited.has(agentId)) continue
        const runId = this.runner.enqueueAgentRun({
          channelId,
          workspaceId: channel.workspace_id,
          agentId,
          invokerId: accountId,
          originMessageId: message.id,
          ...(effectiveThreadRootId ? { threadRootId: effectiveThreadRootId } : {}),
          senderName: message.senderName,
          text: text || cleanPostTitle || attachments.map((a) => `[附件: ${a.name}]`).join(' '),
          hopCount: nextHopCount,
          visitedAgents: nextVisited,
        })
        if (runId) triggeredRunIds.push(runId)
      }
    }

    return { message, triggeredRunIds }
  }

  // --- Webhooks Delegation ---

  listWebhooks(channelId: string): ChannelWebhookView[] {
    return this.webhooks.listWebhooks(channelId)
  }

  createWebhook(channelId: string, input: { name: string; autoTriggerAgentId?: string }): ChannelWebhookView {
    return this.webhooks.createWebhook(channelId, input)
  }

  updateWebhook(
    channelId: string,
    webhookId: string,
    patch: { name?: string; enabled?: boolean; autoTriggerAgentId?: string },
  ): ChannelWebhookView {
    return this.webhooks.updateWebhook(channelId, webhookId, patch)
  }

  rotateWebhookToken(channelId: string, webhookId: string): ChannelWebhookView {
    return this.webhooks.rotateWebhookToken(channelId, webhookId)
  }

  deleteWebhook(channelId: string, webhookId: string): { ok: true; id: string } {
    return this.webhooks.deleteWebhook(channelId, webhookId)
  }

  testWebhook(channelId: string, webhookId: string): { message: ChannelMessageView; triggeredRunIds: string[] } {
    return this.webhooks.testWebhook(channelId, webhookId)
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
  ): { ok: true; message: ChannelMessageView; triggeredRunIds: string[] } {
    return this.webhooks.receiveWebhookByToken(rawToken, payload)
  }

  // --- Agent Run Activities & Control Delegation ---

  listActivities(channelId: string, viewerAccountId = this.access.currentActorIds().accountId): ChannelAgentActivity[] {
    return this.runner.listActivities(channelId, viewerAccountId)
  }

  getRunDetail(channelId: string, runId: string): ChannelRunDetail {
    return this.runner.getRunDetail(channelId, runId)
  }

  cancelRun(channelId: string, runId: string): { ok: true; runId: string } {
    return this.runner.cancelRun(channelId, runId)
  }

  // --- Native Async SqlDriverPort Entry Points (used by HTTP routes & /channels collection) ---

  async listChannelsAsync(): Promise<ChannelSummary[]> {
    return this.dbHandle.hasSqlDriver() ? this.asyncOps.listChannelsAsync() : this.listChannels()
  }

  async createChannelAsync(input: Parameters<ChannelService['createChannel']>[0]): Promise<ChannelDetailPayload> {
    return this.dbHandle.hasSqlDriver() ? this.asyncOps.createChannelAsync(input) : this.createChannel(input)
  }

  async openOrCreateDmAsync(targetAccountId: string): Promise<ChannelDetailPayload> {
    return this.dbHandle.hasSqlDriver() ? this.asyncOps.openOrCreateDmAsync(targetAccountId) : this.openOrCreateDm(targetAccountId)
  }

  async updateChannelAsync(
    channelId: string,
    patch: Parameters<ChannelService['updateChannel']>[1],
  ): Promise<ChannelSummary> {
    return this.dbHandle.hasSqlDriver() ? this.asyncOps.updateChannelAsync(channelId, patch) : this.updateChannel(channelId, patch)
  }

  async deleteChannelAsync(channelId: string): Promise<{ ok: true; id: string }> {
    return this.dbHandle.hasSqlDriver() ? this.asyncOps.deleteChannelAsync(channelId) : this.deleteChannel(channelId)
  }

  async getChannelDetailAsync(channelId: string, limit = 100): Promise<ChannelDetailPayload> {
    return this.dbHandle.hasSqlDriver() ? this.asyncOps.getChannelDetailAsync(channelId, limit) : this.getChannelDetail(channelId, limit)
  }

  async updatePreferencesAsync(
    channelId: string,
    patch: { muted?: boolean; pinned?: boolean; hidden?: boolean },
  ): Promise<ChannelSummary> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.updatePreferencesAsync(channelId, patch)
      : this.updatePreferences(channelId, patch)
  }

  async leaveChannelAsync(channelId: string): Promise<{ ok: true; channelId: string }> {
    return this.dbHandle.hasSqlDriver() ? this.asyncOps.leaveChannelAsync(channelId) : this.leaveChannel(channelId)
  }

  async notifyTypingAsync(channelId: string): Promise<{ ok: true }> {
    return this.dbHandle.hasSqlDriver() ? this.asyncOps.notifyTypingAsync(channelId) : this.notifyTyping(channelId)
  }

  async markReadAsync(channelId: string, upToSeq?: number): Promise<{ ok: true; channelId: string; lastReadSeq: number }> {
    return this.dbHandle.hasSqlDriver() ? this.asyncOps.markReadAsync(channelId, upToSeq) : this.markRead(channelId, upToSeq)
  }

  async addMemberAsync(
    channelId: string,
    memberType: ChannelMemberType,
    memberId: string,
    contextMode?: ChannelAgentContextMode,
  ): Promise<ChannelMemberView[]> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.addMemberAsync(channelId, memberType, memberId, contextMode)
      : this.addMember(channelId, memberType, memberId, contextMode)
  }

  async addMembersAsync(
    channelId: string,
    memberType: ChannelMemberType,
    memberIds: string[],
    contextMode?: ChannelAgentContextMode,
  ): Promise<{ members: ChannelMemberView[]; addedIds: string[] }> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.addMembersAsync(channelId, memberType, memberIds, contextMode)
      : this.addMembers(channelId, memberType, memberIds, contextMode)
  }

  async updateAgentContextModeAsync(
    channelId: string,
    agentId: string,
    contextMode: ChannelAgentContextMode,
  ): Promise<ChannelMemberView[]> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.updateAgentContextModeAsync(channelId, agentId, contextMode)
      : this.updateAgentContextMode(channelId, agentId, contextMode)
  }

  async removeMemberAsync(
    channelId: string,
    memberType: ChannelMemberType,
    memberId: string,
  ): Promise<ChannelMemberView[]> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.removeMemberAsync(channelId, memberType, memberId)
      : this.removeMember(channelId, memberType, memberId)
  }

  async listMembersAsync(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    workspaceId?: string,
  ): Promise<ChannelMemberView[]> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.listMembersAsync(channelId, viewerAccountId, workspaceId)
      : this.listMembers(channelId, viewerAccountId, workspaceId)
  }

  async listMessagesPageAsync(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 100,
    beforeSeq?: number,
  ): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.listMessagesPageAsync(channelId, viewerAccountId, limit, beforeSeq)
      : this.listMessagesPage(channelId, viewerAccountId, limit, beforeSeq)
  }

  async listMessagesAroundAsync(
    channelId: string,
    aroundMsgId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 60,
  ): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.listMessagesAroundAsync(channelId, aroundMsgId, viewerAccountId, limit)
      : this.listMessagesAround(channelId, aroundMsgId, viewerAccountId, limit)
  }

  async getThreadAsync(channelId: string, rootMsgId: string): Promise<ChannelThreadPayload> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.getThreadAsync(channelId, rootMsgId)
      : this.getThread(channelId, rootMsgId)
  }

  async setThreadFollowAsync(channelId: string, rootMsgId: string, follow: boolean) {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.setThreadFollowAsync(channelId, rootMsgId, follow)
      : this.setThreadFollow(channelId, rootMsgId, follow)
  }

  async editMessageAsync(channelId: string, messageId: string, text: string): Promise<ChannelMessageView> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.editMessageAsync(channelId, messageId, text)
      : this.editMessage(channelId, messageId, text)
  }

  async updateForumPostAsync(
    channelId: string,
    messageId: string,
    patch: Parameters<ChannelService['updateForumPost']>[2],
  ): Promise<ChannelMessageView> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.updateForumPostAsync(channelId, messageId, patch)
      : this.updateForumPost(channelId, messageId, patch)
  }

  async recallMessageAsync(channelId: string, messageId: string): Promise<ChannelMessageView> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.recallMessageAsync(channelId, messageId)
      : this.recallMessage(channelId, messageId)
  }

  async toggleReactionAsync(
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<{ channelId: string; messageId: string; reactions: ChannelReactionSummary[] }> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.toggleReactionAsync(channelId, messageId, emoji)
      : this.toggleReaction(channelId, messageId, emoji)
  }

  async togglePinMessageAsync(channelId: string, messageId: string): Promise<ChannelMessageView> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.togglePinMessageAsync(channelId, messageId)
      : this.togglePinMessage(channelId, messageId)
  }

  async listPinnedMessagesAsync(channelId: string): Promise<ChannelMessageView[]> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.listPinnedMessagesAsync(channelId)
      : this.listPinnedMessages(channelId)
  }

  async toggleSaveMessageAsync(
    channelId: string,
    messageId: string,
  ): Promise<{ ok: true; saved: boolean; messageId: string }> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.toggleSaveMessageAsync(channelId, messageId)
      : this.toggleSaveMessage(channelId, messageId)
  }

  async listSavedMessagesAsync(): Promise<ChannelSavedMessageView[]> {
    return this.dbHandle.hasSqlDriver() ? this.asyncOps.listSavedMessagesAsync() : this.listSavedMessages()
  }

  async searchMessagesAsync(opts: {
    q: string
    channelId?: string
    senderId?: string
    limit?: number
  }): Promise<ChannelSearchHit[]> {
    return this.dbHandle.hasSqlDriver() ? this.asyncOps.searchMessagesAsync(opts) : this.searchMessages(opts)
  }

  async sendMessageAsync(
    channelId: string,
    input: Parameters<ChannelService['sendMessage']>[1],
  ): Promise<{ message: ChannelMessageView; triggeredRunIds: string[] }> {
    return this.dbHandle.hasSqlDriver() ? this.asyncOps.sendMessageAsync(channelId, input) : this.sendMessage(channelId, input)
  }

  async listWebhooksAsync(channelId: string): Promise<ChannelWebhookView[]> {
    return this.dbHandle.hasSqlDriver() ? this.asyncOps.listWebhooksAsync(channelId) : this.listWebhooks(channelId)
  }

  async createWebhookAsync(channelId: string, input: { name: string; autoTriggerAgentId?: string }): Promise<ChannelWebhookView> {
    return this.dbHandle.hasSqlDriver() ? this.asyncOps.createWebhookAsync(channelId, input) : this.createWebhook(channelId, input)
  }

  async updateWebhookAsync(
    channelId: string,
    webhookId: string,
    patch: { name?: string; enabled?: boolean; autoTriggerAgentId?: string },
  ): Promise<ChannelWebhookView> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.updateWebhookAsync(channelId, webhookId, patch)
      : this.updateWebhook(channelId, webhookId, patch)
  }

  async rotateWebhookTokenAsync(channelId: string, webhookId: string): Promise<ChannelWebhookView> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.rotateWebhookTokenAsync(channelId, webhookId)
      : this.rotateWebhookToken(channelId, webhookId)
  }

  async deleteWebhookAsync(channelId: string, webhookId: string): Promise<{ ok: true; id: string }> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.deleteWebhookAsync(channelId, webhookId)
      : this.deleteWebhook(channelId, webhookId)
  }

  async testWebhookAsync(channelId: string, webhookId: string): Promise<{ message: ChannelMessageView; triggeredRunIds: string[] }> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.testWebhookAsync(channelId, webhookId)
      : this.testWebhook(channelId, webhookId)
  }

  async receiveWebhookByTokenAsync(
    rawToken: string,
    payload: Parameters<ChannelService['receiveWebhookByToken']>[1],
  ): Promise<{ ok: true; message: ChannelMessageView; triggeredRunIds: string[] }> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.receiveWebhookByTokenAsync(rawToken, payload)
      : this.receiveWebhookByToken(rawToken, payload)
  }

  async listActivitiesAsync(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
  ): Promise<ChannelAgentActivity[]> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.listActivitiesAsync(channelId, viewerAccountId)
      : this.listActivities(channelId, viewerAccountId)
  }

  async getRunDetailAsync(channelId: string, runId: string): Promise<ChannelRunDetail> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.getRunDetailAsync(channelId, runId)
      : this.getRunDetail(channelId, runId)
  }

  async cancelRunAsync(channelId: string, runId: string): Promise<{ ok: true; runId: string }> {
    return this.dbHandle.hasSqlDriver()
      ? this.asyncOps.cancelRunAsync(channelId, runId)
      : this.cancelRun(channelId, runId)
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
