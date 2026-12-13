import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { getNoticesPort } from '@biu/host-runtime/ports'
import { allocateRecordId } from '@biu/type-file-system'
import type { SessionMascot } from '@biu/types/session'
import {
  normalizeChannelKind,
  normalizeForumPostStatus,
  normalizeForumTags,
  type ChannelAttachment,
  type ChannelMention,
  type ChannelMessageMeta,
  type ChannelMessageView,
  type ChannelReactionSummary,
  type ChannelSavedMessageView,
  type ChannelSearchHit,
  type ChannelSenderType,
  type ChannelSummary,
  type ChannelThreadPayload,
  type ChannelThreadSummary,
  type ForumPostStatus,
} from '../shared/channel-types.ts'
import type { ChannelAccessHelper } from './channel-access.ts'
import {
  hasChannelMessagesFts,
  invalidateChannelMessagesFtsCache,
  runInImmediateTransaction,
  type ChannelDbHandle,
} from './channel-db.ts'
import type { ChannelSummariesRepo } from './channel-summaries-repo.ts'
import {
  safeJsonParse,
  type AgentMeta,
  type ChannelLlmResolver,
  type ChannelProfile,
  type ChannelRow,
  type MessageRow,
} from './channel-types.ts'

export type InsertMessageInput = {
  channelId: string
  senderType: ChannelSenderType
  senderId: string
  replyToId?: string
  threadRootId?: string
  text: string
  mentions?: ChannelMention[]
  attachments?: ChannelAttachment[]
  traceId?: string
  ephemeralTo?: string
  meta?: ChannelMessageMeta
}

export type ChannelMessagesCallbacks = {
  maybeScheduleAutoName: (channelId: string, row: ChannelRow, accountId: string) => void
}

/**
 * Converts a user search string into a safe SQLite FTS5 `trigram` MATCH expression.
 * Uses FTS5 double-quote escaping (`"` -> `""`) so punctuation, quotes, CJK, and ASCII
 * substrings all match safely. Returns `null` when any token has fewer than 3 codepoints
 * (FTS5 trigram minimum) or contains NUL bytes, signaling callers to fall back to `LIKE`.
 */
export function buildChannelFtsMatchQuery(raw: string): string | null {
  if (!raw || raw.includes('\0')) return null
  const tokens = raw
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
  if (tokens.length === 0) return null
  if (tokens.some((t) => [...t].length < 3)) return null
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ')
}

function groupReactionRows(
  rows: ReadonlyArray<{ emoji: string; account_id: string }>,
  viewerAccountId: string,
  resolveAccountName: (accountId: string) => string,
): ChannelReactionSummary[] {
  if (rows.length === 0) return []
  const grouped = new Map<string, { accountIds: string[]; accountNames: string[] }>()
  for (const r of rows) {
    let bucket = grouped.get(r.emoji)
    if (!bucket) {
      bucket = { accountIds: [], accountNames: [] }
      grouped.set(r.emoji, bucket)
    }
    if (!bucket.accountIds.includes(r.account_id)) {
      bucket.accountIds.push(r.account_id)
      bucket.accountNames.push(resolveAccountName(r.account_id))
    }
  }
  return [...grouped.entries()].map(([emoji, bucket]) => ({
    emoji,
    count: bucket.accountIds.length,
    reactedByMe: bucket.accountIds.includes(viewerAccountId),
    accountIds: bucket.accountIds,
    accountNames: bucket.accountNames,
  }))
}

/** Message repository: pagination, batch hydration, threads, reactions, pins, saves, search, summarization & mutations. */
export class ChannelMessagesRepo {
  constructor(
    private readonly dbHandle: ChannelDbHandle,
    private readonly access: ChannelAccessHelper,
    private readonly summaries: ChannelSummariesRepo,
    private readonly resolveLlmClient: ChannelLlmResolver,
    private readonly callbacks: ChannelMessagesCallbacks,
  ) {}

  listMessagesPageForRow(
    ch: ChannelRow,
    viewerAccountId: string,
    limit = 100,
    beforeSeq?: number,
    sharedProfiles?: Map<string, ChannelProfile>,
  ): { messages: ChannelMessageView[]; hasMore: boolean } {
    const safeLimit = Math.min(200, Math.max(1, limit))
    const hasCursor = typeof beforeSeq === 'number' && Number.isFinite(beforeSeq) && beforeSeq > 0
    const db = this.dbHandle.db()
    const rawRows = (hasCursor
      ? db
          .prepare(
            `SELECT * FROM channel_messages
             WHERE channel_id = ? AND thread_root_id = '' AND (ephemeral_to = '' OR ephemeral_to = ?) AND seq < ?
             ORDER BY seq DESC
             LIMIT ?`,
          )
          .all(ch.id, viewerAccountId, Math.floor(beforeSeq!), safeLimit + 1)
      : db
          .prepare(
            `SELECT * FROM channel_messages
             WHERE channel_id = ? AND thread_root_id = '' AND (ephemeral_to = '' OR ephemeral_to = ?)
             ORDER BY seq DESC
             LIMIT ?`,
          )
          .all(ch.id, viewerAccountId, safeLimit + 1)) as MessageRow[]
    const hasMore = rawRows.length > safeLimit
    const sliced = (hasMore ? rawRows.slice(0, safeLimit) : rawRows).reverse()
    const byId = new Map<string, MessageRow>()
    for (const r of sliced) byId.set(r.id, r)
    return {
      messages: this.hydrateMessagesBatch(sliced, byId, ch.workspace_id, viewerAccountId, sharedProfiles),
      hasMore,
    }
  }

  listMessagesPage(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 100,
    beforeSeq?: number,
  ): { messages: ChannelMessageView[]; hasMore: boolean } {
    const ch = this.access.requireChannelRow(channelId, viewerAccountId)
    return this.listMessagesPageForRow(ch, viewerAccountId, limit, beforeSeq)
  }

  listMessagesAround(
    channelId: string,
    targetMessageId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 60,
  ): { messages: ChannelMessageView[]; hasMore: boolean } {
    const ch = this.access.requireChannelRow(channelId, viewerAccountId)
    const db = this.dbHandle.db()
    const target = db
      .prepare(`SELECT seq FROM channel_messages WHERE id = ? AND channel_id = ?`)
      .get(targetMessageId, channelId) as { seq?: number } | undefined
    if (!target || typeof target.seq !== 'number') {
      return this.listMessagesPageForRow(ch, viewerAccountId, limit)
    }
    const half = Math.max(10, Math.floor(limit / 2))
    const before = db
      .prepare(
        `SELECT * FROM channel_messages
         WHERE channel_id = ? AND thread_root_id = '' AND (ephemeral_to = '' OR ephemeral_to = ?) AND seq <= ?
         ORDER BY seq DESC LIMIT ?`,
      )
      .all(channelId, viewerAccountId, target.seq, half + 1) as MessageRow[]
    const hasMore = before.length > half
    const beforeSliced = (hasMore ? before.slice(0, half) : before).reverse()
    const after = db
      .prepare(
        `SELECT * FROM channel_messages
         WHERE channel_id = ? AND thread_root_id = '' AND (ephemeral_to = '' OR ephemeral_to = ?) AND seq > ?
         ORDER BY seq ASC LIMIT ?`,
      )
      .all(channelId, viewerAccountId, target.seq, half) as MessageRow[]
    const combined = [...beforeSliced, ...after]
    const byId = new Map<string, MessageRow>()
    for (const r of combined) byId.set(r.id, r)
    return {
      messages: this.hydrateMessagesBatch(combined, byId, ch.workspace_id, viewerAccountId),
      hasMore,
    }
  }

  listMessages(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 100,
    beforeSeq?: number,
  ): ChannelMessageView[] {
    return this.listMessagesPage(channelId, viewerAccountId, limit, beforeSeq).messages
  }

  private reactionsForMessage(messageId: string, viewerAccountId: string, workspaceId?: string): ChannelReactionSummary[] {
    const rows = this.dbHandle
      .db()
      .prepare(
        `SELECT emoji, account_id FROM channel_message_reactions
         WHERE message_id = ?
         ORDER BY created_at ASC`,
      )
      .all(messageId) as Array<{ emoji: string; account_id: string }>
    return groupReactionRows(rows, viewerAccountId, (accId) => this.access.accountLabel(accId, workspaceId))
  }

  hydrateMessagesBatch(
    rows: MessageRow[],
    lookup: Map<string, MessageRow> | undefined,
    workspaceId: string | undefined,
    viewerAccountId = this.access.currentActorIds().accountId,
    sharedProfiles?: Map<string, ChannelProfile>,
  ): ChannelMessageView[] {
    if (rows.length === 0) return []
    const db = this.dbHandle.db()
    const channelId = rows[0]!.channel_id
    const sameChannel = rows.every((r) => r.channel_id === channelId)
    const channelWorkspaceId =
      workspaceId ??
      ((db.prepare(`SELECT workspace_id FROM channels WHERE id = ?`).get(channelId) as { workspace_id?: string } | undefined)
        ?.workspace_id || undefined)

    // 1. 批量补全不在当前页 lookup 中的 reply_to_id 目标消息
    const effectiveLookup = new Map<string, MessageRow>()
    if (lookup) {
      for (const [k, v] of lookup) effectiveLookup.set(k, v)
    }
    for (const r of rows) effectiveLookup.set(r.id, r)
    const missingReplyIds = [...new Set(rows.map((r) => r.reply_to_id).filter((id) => Boolean(id) && !effectiveLookup.has(id)))]
    if (missingReplyIds.length > 0) {
      const ph = missingReplyIds.map(() => '?').join(', ')
      const replyRows = db
        .prepare(`SELECT * FROM channel_messages WHERE id IN (${ph})`)
        .all(...missingReplyIds) as MessageRow[]
      for (const rr of replyRows) effectiveLookup.set(rr.id, rr)
    }

    // 2. 批量拉取主消息对应的讨论串回复
    const rootCandidates = rows.filter((r) => !String(r.thread_root_id ?? '').trim() && !r.ephemeral_to)
    const threadRepliesByRoot = new Map<string, Array<{ sender_type: string; sender_id: string; created_at: number }>>()
    if (rootCandidates.length > 0) {
      const rootIds = rootCandidates.map((r) => r.id)
      const ph = rootIds.map(() => '?').join(', ')
      const replyRows = (sameChannel
        ? db
            .prepare(
              `SELECT thread_root_id, sender_type, sender_id, created_at FROM channel_messages
               WHERE channel_id = ? AND thread_root_id IN (${ph}) AND ephemeral_to = '' AND deleted_at = 0
               ORDER BY seq ASC`,
            )
            .all(channelId, ...rootIds)
        : db
            .prepare(
              `SELECT thread_root_id, sender_type, sender_id, created_at FROM channel_messages
               WHERE thread_root_id IN (${ph}) AND ephemeral_to = '' AND deleted_at = 0
               ORDER BY seq ASC`,
            )
            .all(...rootIds)) as Array<{ thread_root_id: string; sender_type: string; sender_id: string; created_at: number }>
      for (const rr of replyRows) {
        let list = threadRepliesByRoot.get(rr.thread_root_id)
        if (!list) {
          list = []
          threadRepliesByRoot.set(rr.thread_root_id, list)
        }
        list.push(rr)
      }
    }

    // 3. 批量拉取仅存在回复的根消息的关注状态
    const followStateByRoot = new Map<string, string>()
    if (viewerAccountId && threadRepliesByRoot.size > 0) {
      const activeRootIds = [...threadRepliesByRoot.keys()]
      const ph = activeRootIds.map(() => '?').join(', ')
      const followRows = db
        .prepare(
          `SELECT root_message_id, state FROM channel_thread_follows
           WHERE account_id = ? AND root_message_id IN (${ph})`,
        )
        .all(viewerAccountId, ...activeRootIds) as Array<{ root_message_id: string; state: string }>
      for (const fr of followRows) followStateByRoot.set(fr.root_message_id, fr.state)
    }

    // 4. 批量拉取表情回应与收藏状态
    const activeMsgIds = rows.filter((r) => Number(r.deleted_at ?? 0) === 0 && !r.ephemeral_to).map((r) => r.id)
    const reactionsByMsg = new Map<string, Array<{ emoji: string; account_id: string }>>()
    const savedMsgIds = new Set<string>()
    if (activeMsgIds.length > 0) {
      const ph = activeMsgIds.map(() => '?').join(', ')
      const reactRows = (sameChannel
        ? db
            .prepare(
              `SELECT message_id, emoji, account_id FROM channel_message_reactions
               WHERE channel_id = ? AND message_id IN (${ph})
               ORDER BY created_at ASC`,
            )
            .all(channelId, ...activeMsgIds)
        : db
            .prepare(
              `SELECT message_id, emoji, account_id FROM channel_message_reactions
               WHERE message_id IN (${ph})
               ORDER BY created_at ASC`,
            )
            .all(...activeMsgIds)) as Array<{ message_id: string; emoji: string; account_id: string }>
      for (const rr of reactRows) {
        let list = reactionsByMsg.get(rr.message_id)
        if (!list) {
          list = []
          reactionsByMsg.set(rr.message_id, list)
        }
        list.push({ emoji: rr.emoji, account_id: rr.account_id })
      }

      const savedRows = db
        .prepare(
          `SELECT message_id FROM channel_saved_messages
           WHERE account_id = ? AND message_id IN (${ph})`,
        )
        .all(viewerAccountId, ...activeMsgIds) as Array<{ message_id: string }>
      for (const sr of savedRows) savedMsgIds.add(sr.message_id)
    }

    // 5. 批量内缓存成员昵称/头像、Agent 元数据与 Webhook 名称
    const neededAccountIds = new Set<string>()
    for (const r of rows) {
      if (r.sender_type === 'account' && r.sender_id) neededAccountIds.add(r.sender_id)
      if (r.pinned_by) neededAccountIds.add(r.pinned_by)
      if (r.reply_to_id) {
        const target = effectiveLookup.get(r.reply_to_id)
        if (target?.sender_type === 'account' && target.sender_id) neededAccountIds.add(target.sender_id)
      }
    }
    for (const tRows of threadRepliesByRoot.values()) {
      for (const tr of tRows) {
        if (tr.sender_type === 'account' && tr.sender_id) neededAccountIds.add(tr.sender_id)
      }
    }
    for (const rRows of reactionsByMsg.values()) {
      for (const rr of rRows) {
        if (rr.account_id) neededAccountIds.add(rr.account_id)
      }
    }
    const profiles = this.access.resolveAccountProfiles(neededAccountIds, channelWorkspaceId, sharedProfiles)
    const agentCache = new Map<string, AgentMeta>()
    const webhookCache = new Map<string, string>()

    const getLabel = (accId: string) =>
      profiles.get(accId)?.name ?? this.access.accountLabel(accId, channelWorkspaceId)
    const getAvatar = (accId: string) =>
      profiles.has(accId) ? profiles.get(accId)!.avatar : this.access.accountAvatar(accId, channelWorkspaceId)
    const getAgent = (agentId: string) => {
      let cached = agentCache.get(agentId)
      if (!cached) {
        cached = this.access.agentMeta(agentId)
        agentCache.set(agentId, cached)
      }
      return cached
    }
    const getWebhook = (webhookId: string, fallback?: string) => {
      const k = `${webhookId}\0${fallback ?? ''}`
      if (webhookCache.has(k)) return webhookCache.get(k)!
      const val = this.access.webhookLabel(webhookId, fallback)
      webhookCache.set(k, val)
      return val
    }

    return rows.map((row) => {
      const meta = safeJsonParse<ChannelMessageMeta>(row.meta_json, {})
      let senderName = ''
      let senderAvatar: string | undefined
      let senderMascot: SessionMascot | undefined
      if (row.sender_type === 'agent') {
        const ameta = getAgent(row.sender_id)
        senderName = ameta.name
        senderMascot = ameta.mascot
      } else if (row.sender_type === 'account') {
        senderName = getLabel(row.sender_id)
        senderAvatar = getAvatar(row.sender_id)
      } else if (row.sender_type === 'webhook') {
        senderName = getWebhook(row.sender_id, meta.webhookName)
      } else if (row.sender_id) {
        const ameta = getAgent(row.sender_id)
        senderName = ameta.name
        senderMascot = ameta.mascot
      } else {
        senderName = '系统'
      }

      let replyPreview: ChannelMessageView['replyPreview'] = null
      if (row.reply_to_id) {
        const target = effectiveLookup.get(row.reply_to_id)
        if (target && !target.ephemeral_to) {
          const targetMeta = safeJsonParse<ChannelMessageMeta>(target.meta_json, {})
          const targetName =
            target.sender_type === 'agent'
              ? getAgent(target.sender_id).name
              : target.sender_type === 'account'
                ? getLabel(target.sender_id)
                : target.sender_type === 'webhook'
                  ? getWebhook(target.sender_id, targetMeta.webhookName)
                  : '系统'
          const targetDeleted = Number(target.deleted_at ?? 0) > 0
          replyPreview = {
            id: target.id,
            senderType: target.sender_type as ChannelMessageView['senderType'],
            senderId: target.sender_id,
            senderName: targetName,
            text: targetDeleted ? '此消息已撤回' : target.text.slice(0, 120),
          }
        }
      }

      let viaAgentId: string | undefined
      let viaAgentName: string | undefined
      let viaAgentMascot: SessionMascot | undefined
      if (meta.viaAgentId) {
        viaAgentId = String(meta.viaAgentId).trim() || undefined
        if (viaAgentId) {
          const viaMeta = getAgent(viaAgentId)
          viaAgentName = (viaMeta.name && viaMeta.name !== viaAgentId ? viaMeta.name : '') || meta.viaAgentName || viaMeta.name
          viaAgentMascot = viaMeta.mascot
        }
      }

      const attachments = safeJsonParse<ChannelAttachment[]>(row.attachments_json, [])
      const editedAt = Number(row.edited_at ?? 0)
      const deletedAt = Number(row.deleted_at ?? 0)
      const pinnedAt = Number(row.pinned_at ?? 0)
      const pinnedBy = String(row.pinned_by ?? '').trim()
      const threadRootId = String(row.thread_root_id ?? '').trim()

      let threadSummary: ChannelThreadSummary | undefined
      if (!threadRootId && !row.ephemeral_to) {
        const tRows = threadRepliesByRoot.get(row.id)
        if (tRows && tRows.length > 0) {
          const seen = new Set<string>()
          const participantNames: string[] = []
          let lastReplyAt = 0
          let participated = row.sender_type === 'account' && row.sender_id === viewerAccountId && deletedAt === 0
          for (const tr of tRows) {
            if (tr.created_at > lastReplyAt) lastReplyAt = tr.created_at
            if (!participated && tr.sender_type === 'account' && tr.sender_id === viewerAccountId) {
              participated = true
            }
            const key = `${tr.sender_type}:${tr.sender_id}`
            if (seen.has(key)) continue
            seen.add(key)
            if (participantNames.length < 6) {
              const name =
                tr.sender_type === 'agent'
                  ? getAgent(tr.sender_id).name
                  : tr.sender_type === 'account'
                    ? getLabel(tr.sender_id)
                    : tr.sender_type === 'webhook'
                      ? getWebhook(tr.sender_id)
                      : '系统'
              participantNames.push(name)
            }
          }
          const explicitState = followStateByRoot.get(row.id)
          const following = explicitState ? explicitState === 'follow' : participated
          threadSummary = {
            replyCount: tRows.length,
            lastReplyAt,
            participantNames,
            ...(viewerAccountId ? { following } : {}),
          }
        }
      }

      let reactions: ChannelReactionSummary[] = []
      if (deletedAt === 0 && !row.ephemeral_to) {
        const rRows = reactionsByMsg.get(row.id)
        if (rRows && rRows.length > 0) {
          reactions = groupReactionRows(rRows, viewerAccountId, getLabel)
        }
      }

      return {
        id: row.id,
        channelId: row.channel_id,
        seq: row.seq,
        senderType: row.sender_type as ChannelMessageView['senderType'],
        senderId: row.sender_id,
        senderName,
        ...(senderAvatar ? { senderAvatar } : {}),
        ...(senderMascot ? { senderMascot } : {}),
        ...(viaAgentId ? { viaAgentId, ...(viaAgentName ? { viaAgentName } : {}), ...(viaAgentMascot ? { viaAgentMascot } : {}) } : {}),
        replyToId: row.reply_to_id,
        replyPreview,
        ...(threadRootId ? { threadRootId } : {}),
        ...(threadSummary ? { threadSummary } : {}),
        text: deletedAt > 0 ? '' : row.text,
        mentions: safeJsonParse<ChannelMention[]>(row.mentions_json, []),
        ...(deletedAt === 0 && attachments.length ? { attachments } : {}),
        ...(reactions.length ? { reactions } : {}),
        ...(pinnedAt > 0 ? { pinnedAt, ...(pinnedBy ? { pinnedBy, pinnedByName: getLabel(pinnedBy) } : {}) } : {}),
        ...(savedMsgIds.has(row.id) ? { savedByMe: true } : {}),
        traceId: row.trace_id,
        ephemeralTo: row.ephemeral_to,
        ...(Object.keys(meta).length ? { meta } : {}),
        ...(editedAt > 0 ? { editedAt } : {}),
        ...(deletedAt > 0 ? { deletedAt } : {}),
        createdAt: row.created_at,
      }
    })
  }

  hydrateMessage(
    row: MessageRow,
    lookup?: Map<string, MessageRow>,
    workspaceId?: string,
    viewerAccountId = this.access.currentActorIds().accountId,
  ): ChannelMessageView {
    return this.hydrateMessagesBatch([row], lookup, workspaceId, viewerAccountId)[0]!
  }

  getThread(channelId: string, rootMsgId: string): ChannelThreadPayload {
    const { accountId } = this.access.currentActorIds()
    const ch = this.access.requireChannelRow(channelId, accountId)
    const db = this.dbHandle.db()
    const rawRoot = db
      .prepare(`SELECT * FROM channel_messages WHERE id = ? AND channel_id = ?`)
      .get(rootMsgId, channelId) as MessageRow | undefined
    if (!rawRoot || rawRoot.ephemeral_to) throw new Error('未找到对应的话题根消息')
    const effectiveRootId = rawRoot.thread_root_id?.trim() || rawRoot.id
    const rootRow =
      effectiveRootId === rawRoot.id
        ? rawRoot
        : ((db.prepare(`SELECT * FROM channel_messages WHERE id = ? AND channel_id = ?`).get(effectiveRootId, channelId) as MessageRow | undefined) ?? rawRoot)
    const replyRows = db
      .prepare(
        `SELECT * FROM channel_messages
         WHERE channel_id = ? AND thread_root_id = ? AND (ephemeral_to = '' OR ephemeral_to = ?)
         ORDER BY seq ASC
         LIMIT 200`,
      )
      .all(channelId, rootRow.id, accountId) as MessageRow[]
    const lookup = new Map<string, MessageRow>([[rootRow.id, rootRow]])
    for (const r of replyRows) lookup.set(r.id, r)
    const hydratedAll = this.hydrateMessagesBatch([rootRow, ...replyRows], lookup, ch.workspace_id, accountId)
    return {
      channelId,
      root: hydratedAll[0]!,
      replies: hydratedAll.slice(1),
      following: this.summaries.isFollowingThread(channelId, rootRow.id, accountId),
    }
  }

  setThreadFollow(
    channelId: string,
    rootMsgId: string,
    follow: boolean,
  ): { ok: true; channelId: string; rootId: string; following: boolean; channel: ChannelSummary } {
    const { accountId } = this.access.currentActorIds()
    const ch = this.access.requireChannelRow(channelId, accountId)
    const db = this.dbHandle.db()
    const rawRoot = db
      .prepare(`SELECT id, thread_root_id, ephemeral_to FROM channel_messages WHERE id = ? AND channel_id = ?`)
      .get(rootMsgId, channelId) as { id?: string; thread_root_id?: string; ephemeral_to?: string } | undefined
    if (!rawRoot || rawRoot.ephemeral_to) throw new Error('未找到对应的话题根消息')
    const effectiveRootId = rawRoot.thread_root_id?.trim() || rawRoot.id!
    this.summaries.setThreadFollowState(channelId, effectiveRootId, accountId, follow ? 'follow' : 'unfollow')
    const summary = this.summaries.toSummary(ch, accountId)
    this.access.broadcastToAccounts([accountId], ch.workspace_id, 'channel/updated', { channel: summary })
    return { ok: true, channelId, rootId: effectiveRootId, following: follow, channel: summary }
  }

  async summarizeChannel(
    channelId: string,
    opts?: { unreadOnly?: boolean },
  ): Promise<{ summary: string; messageCount: number; scopeLabel: string }> {
    const { accountId } = this.access.currentActorIds()
    const ch = this.access.requireChannelRow(channelId, accountId)
    const db = this.dbHandle.db()
    const memberRow = db
      .prepare(
        `SELECT last_read_seq FROM channel_members WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
      )
      .get(channelId, accountId) as { last_read_seq?: number } | undefined
    const lastReadSeq = Number(memberRow?.last_read_seq ?? 0)
    let rows: MessageRow[] = []
    let scopeLabel = '近期消息'
    if (opts?.unreadOnly && lastReadSeq > 0) {
      rows = db
        .prepare(
          `SELECT * FROM channel_messages
           WHERE channel_id = ? AND ephemeral_to = '' AND deleted_at = 0 AND seq > ?
           ORDER BY seq ASC LIMIT 40`,
        )
        .all(channelId, lastReadSeq) as MessageRow[]
      if (rows.length > 0) scopeLabel = '未读消息'
    }
    if (rows.length === 0) {
      rows = db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM channel_messages
             WHERE channel_id = ? AND ephemeral_to = '' AND deleted_at = 0
             ORDER BY seq DESC LIMIT 30
           ) AS sub ORDER BY seq ASC`,
        )
        .all(channelId) as MessageRow[]
    }
    if (rows.length === 0) {
      return { summary: '当前聊天暂无可总结的消息。', messageCount: 0, scopeLabel }
    }
    const speakerOf = (r: MessageRow) => {
      const rMeta = safeJsonParse<ChannelMessageMeta>(r.meta_json, {})
      return r.sender_type === 'agent'
        ? this.access.agentMeta(r.sender_id).name
        : r.sender_type === 'account'
          ? this.access.accountLabel(r.sender_id, ch.workspace_id)
          : r.sender_type === 'webhook'
            ? this.access.webhookLabel(r.sender_id, rMeta.webhookName)
            : '系统'
    }
    const viewerName = this.access.accountLabel(accountId, ch.workspace_id)
    const transcript = rows
      .map((r) => {
        const threadTag = r.thread_root_id ? '[话题回复] ' : ''
        return `- ${threadTag}${speakerOf(r)}: ${r.text.replace(/\s+/g, ' ').trim().slice(0, 260)}`
      })
      .join('\n')

    try {
      const llm = this.resolveLlmClient('', accountId, accountId)
      const res = await llm.chat(
        [
          {
            role: 'system',
            content: `你是 BIU 聊天总结助手。请为「${viewerName}」总结聊天「#${ch.name}」的${scopeLabel}，输出简洁清晰的 Markdown，包含：\n1. 核心结论与进展\n2. 待办与负责人\n3. 与「${viewerName}」直接相关或被 @ 提及的事项（如有）。`,
          },
          { role: 'user', content: transcript },
        ],
        [],
      )
      const raw = String(res?.content ?? '').trim()
      if (raw && !raw.startsWith('未配置 API Key')) {
        return { summary: raw, messageCount: rows.length, scopeLabel }
      }
    } catch {
      /* fallback below */
    }
    const fallbackLines = rows.slice(-8).map((r) => {
      return `- **${speakerOf(r)}**：${r.text.replace(/\s+/g, ' ').trim().slice(0, 140) || '[附件]'}`
    })
    return {
      summary: `### #${ch.name} · ${scopeLabel}摘要（共 ${rows.length} 条）\n\n${fallbackLines.join('\n')}`,
      messageCount: rows.length,
      scopeLabel,
    }
  }

  insertMessage(input: InsertMessageInput): ChannelMessageView {
    const db = this.dbHandle.db()
    const id = allocateRecordId()
    const now = Date.now()
    const threadRootId = String(input.threadRootId ?? '').trim()
    const mentions = input.mentions ?? []
    const mentionsJson = JSON.stringify(mentions)
    const attachmentsJson = JSON.stringify(input.attachments ?? [])
    const metaJson = JSON.stringify(input.meta ?? {})

    const { row, ch, unhiddenAccountIds } = runInImmediateTransaction(db, () => {
      const maxRow = db
        .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM channel_messages WHERE channel_id = ?`)
        .get(input.channelId) as { max_seq?: number } | undefined
      const seq = Number(maxRow?.max_seq ?? 0) + 1
      db.prepare(
        `INSERT INTO channel_messages
          (id, channel_id, seq, sender_type, sender_id, reply_to_id, thread_root_id, text, mentions_json, attachments_json, trace_id, ephemeral_to, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.channelId,
        seq,
        input.senderType,
        input.senderId,
        input.replyToId ?? '',
        threadRootId,
        input.text,
        mentionsJson,
        attachmentsJson,
        input.traceId ?? '',
        input.ephemeralTo ?? '',
        metaJson,
        now,
      )
      let unhidden: string[] = []
      if (!input.ephemeralTo) {
        db.prepare(`UPDATE channels SET updated_at = ? WHERE id = ?`).run(now, input.channelId)
        const hiddenRows = db
          .prepare(
            `SELECT member_id FROM channel_members
             WHERE channel_id = ? AND member_type = 'account' AND hidden_at > 0`,
          )
          .all(input.channelId) as Array<{ member_id: string }>
        if (hiddenRows.length > 0) {
          unhidden = hiddenRows.map((r) => r.member_id)
          db.prepare(
            `UPDATE channel_members SET hidden_at = 0
             WHERE channel_id = ? AND member_type = 'account' AND hidden_at > 0`,
          ).run(input.channelId)
        }
        if (input.senderType === 'account' && input.senderId && !threadRootId) {
          db.prepare(
            `UPDATE channel_members
             SET last_read_seq = CASE WHEN last_read_seq > ? THEN last_read_seq ELSE ? END
             WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
          ).run(seq, seq, input.channelId, input.senderId)
        }
        if (threadRootId) {
          if (input.senderType === 'account' && input.senderId) {
            this.summaries.setThreadFollowState(input.channelId, threadRootId, input.senderId, 'follow')
          }
          const rootAuthor = db
            .prepare(`SELECT sender_type, sender_id FROM channel_messages WHERE id = ? AND channel_id = ?`)
            .get(threadRootId, input.channelId) as { sender_type?: string; sender_id?: string } | undefined
          if (rootAuthor?.sender_type === 'account' && rootAuthor.sender_id) {
            this.summaries.setThreadFollowState(input.channelId, threadRootId, rootAuthor.sender_id, 'follow', { onlyIfUnset: true })
          }
          for (const m of mentions) {
            if (m.kind === 'account' && m.id) {
              this.summaries.setThreadFollowState(input.channelId, threadRootId, m.id, 'follow')
            }
          }
          if (mentions.some((m) => m.kind === 'everyone')) {
            const chMeta = db.prepare(`SELECT * FROM channels WHERE id = ?`).get(input.channelId) as ChannelRow | undefined
            if (chMeta) {
              const followIgnoreStmt = db.prepare(
                `INSERT INTO channel_thread_follows (channel_id, root_message_id, account_id, state, updated_at)
                 VALUES (?, ?, ?, 'follow', ?)
                 ON CONFLICT DO NOTHING`,
              )
              for (const hid of this.access.channelHumanAccountIds(chMeta.id, chMeta.workspace_id, chMeta.access_mode === 'workspace')) {
                if (hid) followIgnoreStmt.run(input.channelId, threadRootId, hid, now)
              }
            }
          }
        }
      }
      const insertedRow = db.prepare(`SELECT * FROM channel_messages WHERE id = ?`).get(id) as MessageRow
      const channelRow = db.prepare(`SELECT * FROM channels WHERE id = ?`).get(input.channelId) as ChannelRow | undefined
      return { row: insertedRow, ch: channelRow, unhiddenAccountIds: unhidden }
    })

    const view = this.hydrateMessage(row)
    if (ch) {
      if (input.ephemeralTo) {
        this.access.broadcastToAccounts([input.ephemeralTo], ch.workspace_id, 'channel/message', { message: view })
      } else {
        this.access.broadcastToChannel(input.channelId, ch.workspace_id, 'channel/message', { message: view })
        if (threadRootId) {
          const rootRow = db
            .prepare(`SELECT * FROM channel_messages WHERE id = ? AND channel_id = ?`)
            .get(threadRootId, input.channelId) as MessageRow | undefined
          if (rootRow) {
            const rootView = this.hydrateMessage(rootRow, undefined, ch.workspace_id)
            this.access.broadcastToChannel(input.channelId, ch.workspace_id, 'channel/message-updated', { message: rootView })
          }
          this.summaries.broadcastChannelSummaryPerViewer(ch)
        } else {
          if (unhiddenAccountIds.length > 0) {
            this.summaries.broadcastChannelSummaryPerViewer(ch, unhiddenAccountIds)
          }
          if (input.senderType === 'account' || input.senderType === 'agent') {
            const actorForNaming = input.senderType === 'account' ? input.senderId : ch.created_by
            this.callbacks.maybeScheduleAutoName(input.channelId, ch, actorForNaming)
          }
        }
      }
    }
    return view
  }

  editMessage(channelId: string, messageId: string, text: string): ChannelMessageView {
    const { accountId } = this.access.currentActorIds()
    const ch = this.access.requireChannelRow(channelId, accountId)
    const nextText = String(text ?? '').trim()
    if (!nextText) throw new Error('消息内容不能为空')
    const db = this.dbHandle.db()
    const row = db
      .prepare(`SELECT * FROM channel_messages WHERE id = ? AND channel_id = ?`)
      .get(messageId, channelId) as MessageRow | undefined
    if (!row || row.ephemeral_to) throw new Error('未找到对应的消息')
    if (Number(row.deleted_at ?? 0) > 0) throw new Error('已撤回的消息无法编辑')
    if (row.sender_type !== 'account' || (accountId !== 'local' && row.sender_id !== accountId)) {
      throw new Error('permission denied: 仅消息发送者可编辑该消息')
    }
    const now = Date.now()
    db.prepare(`UPDATE channel_messages SET text = ?, edited_at = ? WHERE id = ?`).run(nextText, now, messageId)
    const updatedRow = db.prepare(`SELECT * FROM channel_messages WHERE id = ?`).get(messageId) as MessageRow
    const view = this.hydrateMessage(updatedRow, undefined, ch.workspace_id)
    this.access.broadcastToChannel(channelId, ch.workspace_id, 'channel/message-updated', { message: view })
    return view
  }

  updateForumPost(
    channelId: string,
    messageId: string,
    patch: {
      text?: string
      postTitle?: string
      postTags?: string[]
      postStatus?: ForumPostStatus
    },
  ): ChannelMessageView {
    const { accountId } = this.access.currentActorIds()
    const ch = this.access.requireChannelRow(channelId, accountId)
    const db = this.dbHandle.db()
    const row = db
      .prepare(`SELECT * FROM channel_messages WHERE id = ? AND channel_id = ?`)
      .get(messageId, channelId) as MessageRow | undefined
    if (!row || row.ephemeral_to) throw new Error('未找到对应的帖子')
    if (Number(row.deleted_at ?? 0) > 0) throw new Error('已撤回的帖子无法编辑')
    if (String(row.thread_root_id ?? '').trim()) throw new Error('仅论坛顶层帖子支持修改标题、标签或状态')
    const isSelf = row.sender_type === 'account' && (accountId === 'local' || row.sender_id === accountId)
    const isManager = this.access.canManageChannel(ch, accountId)
    if (!isSelf && !isManager) {
      throw new Error('permission denied: 仅帖子作者或频道管理员可修改帖子信息')
    }
    const nextText = patch.text !== undefined ? String(patch.text).trim() : row.text
    if (patch.text !== undefined) {
      if (!isSelf) throw new Error('permission denied: 仅帖子作者可编辑帖子正文')
      if (!nextText) throw new Error('消息内容不能为空')
    }
    const prevMeta = safeJsonParse<ChannelMessageMeta>(row.meta_json, {})
    const nextMeta: ChannelMessageMeta = { ...prevMeta }
    if (patch.postTitle !== undefined) {
      const cleanTitle = String(patch.postTitle).replace(/\s+/g, ' ').trim().slice(0, 80)
      if (!cleanTitle) throw new Error('帖子标题不能为空')
      nextMeta.postTitle = cleanTitle
    }
    if (patch.postTags !== undefined) {
      nextMeta.postTags = normalizeForumTags(patch.postTags, 5)
    }
    if (patch.postStatus !== undefined) {
      nextMeta.postStatus = normalizeForumPostStatus(patch.postStatus)
    }
    const now = Date.now()
    const nextEditedAt = patch.text !== undefined ? now : Number(row.edited_at ?? 0)
    db.prepare(`UPDATE channel_messages SET text = ?, meta_json = ?, edited_at = ? WHERE id = ?`).run(
      nextText,
      JSON.stringify(nextMeta),
      nextEditedAt,
      messageId,
    )
    const updatedRow = db.prepare(`SELECT * FROM channel_messages WHERE id = ?`).get(messageId) as MessageRow
    const view = this.hydrateMessage(updatedRow, undefined, ch.workspace_id, accountId)
    this.access.broadcastToChannel(channelId, ch.workspace_id, 'channel/message-updated', { message: view })
    this.summaries.broadcastChannelSummaryPerViewer(ch)
    return view
  }

  recallMessage(channelId: string, messageId: string): ChannelMessageView {
    const { accountId } = this.access.currentActorIds()
    const ch = this.access.requireChannelRow(channelId, accountId)
    const db = this.dbHandle.db()
    const row = db
      .prepare(`SELECT * FROM channel_messages WHERE id = ? AND channel_id = ?`)
      .get(messageId, channelId) as MessageRow | undefined
    if (!row || row.ephemeral_to) throw new Error('未找到对应的消息')
    const isSelf = row.sender_type === 'account' && (accountId === 'local' || row.sender_id === accountId)
    if (!isSelf && !this.access.canManageChannel(ch, accountId)) {
      throw new Error('permission denied: 仅发送者或群管理员可撤回该消息')
    }
    const now = Date.now()
    db.prepare(
      `UPDATE channel_messages SET text = '', attachments_json = '[]', pinned_at = 0, pinned_by = '', deleted_at = ? WHERE id = ?`,
    ).run(now, messageId)
    db.prepare(`DELETE FROM channel_message_reactions WHERE message_id = ?`).run(messageId)
    db.prepare(`DELETE FROM channel_saved_messages WHERE message_id = ?`).run(messageId)
    const updatedRow = db.prepare(`SELECT * FROM channel_messages WHERE id = ?`).get(messageId) as MessageRow
    const view = this.hydrateMessage(updatedRow, undefined, ch.workspace_id, accountId)
    this.access.broadcastToChannel(channelId, ch.workspace_id, 'channel/message-updated', { message: view })
    const recalledThreadRootId = String(row.thread_root_id ?? '').trim()
    if (recalledThreadRootId) {
      const rootRow = db
        .prepare(`SELECT * FROM channel_messages WHERE id = ? AND channel_id = ?`)
        .get(recalledThreadRootId, channelId) as MessageRow | undefined
      if (rootRow) {
        const rootView = this.hydrateMessage(rootRow, undefined, ch.workspace_id)
        this.access.broadcastToChannel(channelId, ch.workspace_id, 'channel/message-updated', { message: rootView })
      }
    }
    this.summaries.broadcastChannelSummaryPerViewer(ch)
    return view
  }

  toggleReaction(
    channelId: string,
    messageId: string,
    emoji: string,
  ): { channelId: string; messageId: string; reactions: ChannelReactionSummary[] } {
    const { accountId } = this.access.currentActorIds()
    const ch = this.access.requireChannelRow(channelId, accountId)
    const cleanEmoji = String(emoji ?? '').trim().slice(0, 16)
    if (!cleanEmoji) throw new Error('表情不能为空')
    const db = this.dbHandle.db()
    const msg = db
      .prepare(`SELECT id, ephemeral_to, deleted_at FROM channel_messages WHERE id = ? AND channel_id = ?`)
      .get(messageId, channelId) as { id?: string; ephemeral_to?: string; deleted_at?: number } | undefined
    if (!msg || msg.ephemeral_to || Number(msg.deleted_at ?? 0) > 0) throw new Error('无法对该消息添加表情回应')
    const existing = db
      .prepare(`SELECT 1 FROM channel_message_reactions WHERE message_id = ? AND account_id = ? AND emoji = ?`)
      .get(messageId, accountId, cleanEmoji)
    if (existing) {
      db.prepare(`DELETE FROM channel_message_reactions WHERE message_id = ? AND account_id = ? AND emoji = ?`).run(
        messageId,
        accountId,
        cleanEmoji,
      )
    } else {
      db.prepare(
        `INSERT INTO channel_message_reactions (channel_id, message_id, account_id, emoji, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(channelId, messageId, accountId, cleanEmoji, Date.now())
    }
    const reactions = this.reactionsForMessage(messageId, accountId, ch.workspace_id)
    this.access.broadcastToChannel(channelId, ch.workspace_id, 'channel/reactions', {
      channelId,
      messageId,
      reactions,
    })
    return { channelId, messageId, reactions }
  }

  togglePinMessage(channelId: string, messageId: string): ChannelMessageView {
    const { accountId } = this.access.currentActorIds()
    const ch = this.access.requireChannelRow(channelId, accountId)
    const db = this.dbHandle.db()
    const row = db
      .prepare(`SELECT * FROM channel_messages WHERE id = ? AND channel_id = ?`)
      .get(messageId, channelId) as MessageRow | undefined
    if (!row || row.ephemeral_to || Number(row.deleted_at ?? 0) > 0) throw new Error('未找到可置顶的消息')
    const isPinned = Number(row.pinned_at ?? 0) > 0
    if (isPinned) {
      db.prepare(`UPDATE channel_messages SET pinned_at = 0, pinned_by = '' WHERE id = ?`).run(messageId)
    } else {
      db.prepare(`UPDATE channel_messages SET pinned_at = ?, pinned_by = ? WHERE id = ?`).run(Date.now(), accountId, messageId)
    }
    const updatedRow = db.prepare(`SELECT * FROM channel_messages WHERE id = ?`).get(messageId) as MessageRow
    const view = this.hydrateMessage(updatedRow, undefined, ch.workspace_id, accountId)
    this.access.broadcastToChannel(channelId, ch.workspace_id, 'channel/message-updated', { message: view })
    return view
  }

  listPinnedMessages(channelId: string): ChannelMessageView[] {
    const { accountId } = this.access.currentActorIds()
    const ch = this.access.requireChannelRow(channelId, accountId)
    const rows = this.dbHandle
      .db()
      .prepare(
        `SELECT * FROM channel_messages
         WHERE channel_id = ? AND ephemeral_to = '' AND deleted_at = 0 AND pinned_at > 0
         ORDER BY pinned_at DESC LIMIT 50`,
      )
      .all(channelId) as MessageRow[]
    return this.hydrateMessagesBatch(rows, undefined, ch.workspace_id, accountId)
  }

  toggleSaveMessage(channelId: string, messageId: string): { ok: true; saved: boolean; messageId: string } {
    const { accountId } = this.access.currentActorIds()
    this.access.requireChannelRow(channelId, accountId)
    const db = this.dbHandle.db()
    const msg = db
      .prepare(`SELECT id, ephemeral_to, deleted_at FROM channel_messages WHERE id = ? AND channel_id = ?`)
      .get(messageId, channelId) as { id?: string; ephemeral_to?: string; deleted_at?: number } | undefined
    if (!msg || msg.ephemeral_to || Number(msg.deleted_at ?? 0) > 0) throw new Error('未找到可收藏的消息')
    const existing = db
      .prepare(`SELECT 1 FROM channel_saved_messages WHERE account_id = ? AND message_id = ?`)
      .get(accountId, messageId)
    if (existing) {
      db.prepare(`DELETE FROM channel_saved_messages WHERE account_id = ? AND message_id = ?`).run(accountId, messageId)
      return { ok: true, saved: false, messageId }
    }
    db.prepare(
      `INSERT INTO channel_saved_messages (account_id, channel_id, message_id, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run(accountId, channelId, messageId, Date.now())
    return { ok: true, saved: true, messageId }
  }

  private resolveChannelDisplayNames(channels: Iterable<ChannelRow>, viewerAccountId: string): Map<string, string> {
    const names = new Map<string, string>()
    const dmChannels: ChannelRow[] = []
    for (const ch of channels) {
      if (normalizeChannelKind(ch.kind) === 'dm') {
        dmChannels.push(ch)
      } else {
        names.set(ch.id, ch.name)
      }
    }
    if (dmChannels.length > 0) {
      const db = this.dbHandle.db()
      const dmIds = dmChannels.map((c) => c.id)
      const ph = dmIds.map(() => '?').join(', ')
      const memberRows = db
        .prepare(
          `SELECT channel_id, member_id FROM channel_members
           WHERE channel_id IN (${ph}) AND member_type = 'account'
           ORDER BY added_at ASC, member_type ASC, member_id ASC`,
        )
        .all(...dmIds) as Array<{ channel_id: string; member_id: string }>
      const membersByCh = new Map<string, string[]>()
      for (const mr of memberRows) {
        let list = membersByCh.get(mr.channel_id)
        if (!list) {
          list = []
          membersByCh.set(mr.channel_id, list)
        }
        list.push(mr.member_id)
      }
      for (const ch of dmChannels) {
        const dmHumans = membersByCh.get(ch.id) ?? []
        const peerId = dmHumans.find((id) => id !== viewerAccountId) ?? dmHumans[0]
        names.set(ch.id, peerId ? this.access.accountLabel(peerId, ch.workspace_id) : ch.name)
      }
    }
    return names
  }

  listSavedMessages(): ChannelSavedMessageView[] {
    const { accountId, workspaceId } = this.access.currentActorIds()
    const db = this.dbHandle.db()
    const rows = db
      .prepare(
        `SELECT s.channel_id, s.created_at AS saved_at, m.*
         FROM channel_saved_messages s
         JOIN channel_messages m ON m.id = s.message_id
         JOIN channels c ON c.id = s.channel_id
         WHERE s.account_id = ? AND c.workspace_id = ? AND m.deleted_at = 0 AND m.ephemeral_to = ''
         ORDER BY s.created_at DESC
         LIMIT 100`,
      )
      .all(accountId, workspaceId) as Array<MessageRow & { saved_at: number }>
    if (rows.length === 0) return []

    const uniqueChannelIds = [...new Set(rows.map((r) => r.channel_id))]
    const chPh = uniqueChannelIds.map(() => '?').join(', ')
    const channelRows = db
      .prepare(`SELECT * FROM channels WHERE id IN (${chPh})`)
      .all(...uniqueChannelIds) as ChannelRow[]
    const readableChannels = new Map<string, ChannelRow>()
    for (const ch of channelRows) {
      if (this.access.canReadChannel(ch, accountId)) {
        readableChannels.set(ch.id, ch)
      }
    }
    if (readableChannels.size === 0) return []

    const visibleRows = rows.filter((r) => readableChannels.has(r.channel_id))
    if (visibleRows.length === 0) return []

    const channelNames = this.resolveChannelDisplayNames(readableChannels.values(), accountId)
    const effectiveWorkspaceId = workspaceId || [...readableChannels.values()][0]?.workspace_id || undefined
    const hydrated = this.hydrateMessagesBatch(visibleRows, undefined, effectiveWorkspaceId, accountId)

    return visibleRows.map((r, idx) => ({
      channelId: r.channel_id,
      channelName: channelNames.get(r.channel_id) ?? '',
      savedAt: r.saved_at,
      message: hydrated[idx]!,
    }))
  }

  searchMessages(opts: { q: string; channelId?: string; senderId?: string; limit?: number }): ChannelSearchHit[] {
    const { accountId, workspaceId } = this.access.currentActorIds()
    const q = String(opts.q ?? '').trim().slice(0, 200)
    if (!q) return []
    const safeLimit = Math.min(50, Math.max(1, Number(opts.limit ?? 20)))
    const db = this.dbHandle.db()
    const readableChannels = opts.channelId
      ? [this.access.requireChannelRow(opts.channelId, accountId)]
      : (db.prepare(`SELECT * FROM channels WHERE workspace_id = ?`).all(workspaceId) as ChannelRow[]).filter((c) =>
          this.access.canReadChannel(c, accountId),
        )
    if (readableChannels.length === 0) return []
    const rowById = new Map<string, ChannelRow>(readableChannels.map((c) => [c.id, c]))
    const channelIds = readableChannels.map((c) => c.id)
    const placeholders = channelIds.map(() => '?').join(',')
    const trimmedSenderId = opts.senderId?.trim() || ''
    const senderClause = trimmedSenderId ? ' AND m.sender_id = ?' : ''

    let rows: MessageRow[] | null = null
    const ftsQuery = hasChannelMessagesFts(db) ? buildChannelFtsMatchQuery(q) : null
    if (ftsQuery) {
      try {
        const ftsParams: Array<string | number> = [ftsQuery, ...channelIds]
        if (trimmedSenderId) ftsParams.push(trimmedSenderId)
        ftsParams.push(safeLimit)
        // CROSS JOIN pins SQLite's join order to drive from the selective FTS5 posting list
        // instead of scanning idx_channel_messages_ch_created for every message in a channel.
        rows = db
          .prepare(
            `SELECT m.*
             FROM channel_messages_fts fts
             CROSS JOIN channel_messages m ON m.rowid = fts.rowid
             WHERE channel_messages_fts MATCH ?
               AND m.channel_id IN (${placeholders})
               AND m.ephemeral_to = ''
               AND m.deleted_at = 0
               ${senderClause}
             ORDER BY m.created_at DESC, m.seq DESC
             LIMIT ?`,
          )
          .all(...ftsParams) as MessageRow[]
      } catch {
        invalidateChannelMessagesFtsCache(db)
        rows = null
      }
    }

    if (!rows) {
      const pattern = `%${q.replace(/[%_\\]/g, '\\$&')}%`
      const likeParams: Array<string | number> = [...channelIds, pattern, pattern]
      if (trimmedSenderId) likeParams.push(trimmedSenderId)
      likeParams.push(safeLimit)
      rows = db
        .prepare(
          `SELECT m.* FROM channel_messages m
           WHERE m.channel_id IN (${placeholders})
             AND m.ephemeral_to = ''
             AND m.deleted_at = 0
             AND (
               m.text LIKE ? ESCAPE '\\'
               OR (m.attachments_json != '' AND m.attachments_json != '[]' AND m.attachments_json LIKE ? ESCAPE '\\')
             )
             ${senderClause}
           ORDER BY m.created_at DESC, m.seq DESC
           LIMIT ?`,
        )
        .all(...likeParams) as MessageRow[]
    }
    if (rows.length === 0) return []
    const visibleRows = rows.filter((r) => rowById.has(r.channel_id))
    if (visibleRows.length === 0) return []
    const matchedChannels = [...new Set(visibleRows.map((r) => r.channel_id))]
      .map((id) => rowById.get(id))
      .filter((ch): ch is ChannelRow => Boolean(ch))
    const channelNames = this.resolveChannelDisplayNames(matchedChannels, accountId)
    const effectiveWorkspaceId = workspaceId || matchedChannels[0]?.workspace_id || undefined
    const hydrated = this.hydrateMessagesBatch(visibleRows, undefined, effectiveWorkspaceId, accountId)
    return visibleRows.map((r, idx) => {
      const ch = rowById.get(r.channel_id)
      const view = hydrated[idx]!
      return {
        id: view.id,
        channelId: view.channelId,
        channelName: channelNames.get(r.channel_id) ?? '',
        channelKind: ch ? normalizeChannelKind(ch.kind) : 'channel',
        seq: view.seq,
        senderType: view.senderType,
        senderId: view.senderId,
        senderName: view.senderName,
        ...(view.senderAvatar ? { senderAvatar: view.senderAvatar } : {}),
        ...(view.senderMascot ? { senderMascot: view.senderMascot } : {}),
        text: view.text || (view.attachments?.length ? `[附件] ${view.attachments[0]!.name}` : ''),
        createdAt: view.createdAt,
      }
    })
  }

  updateApprovalMessageStatus(channelId: string, approvalId: string, status: 'allowed' | 'denied', targetAccountId: string) {
    const db = this.dbHandle.db()
    const rows = db
      .prepare(`SELECT * FROM channel_messages WHERE channel_id = ? AND ephemeral_to != '' ORDER BY seq DESC LIMIT 30`)
      .all(channelId) as MessageRow[]
    for (const row of rows) {
      const meta = safeJsonParse<ChannelMessageMeta>(row.meta_json, {})
      if (meta.kind === 'approval' && meta.approvalId === approvalId) {
        meta.status = status
        db.prepare(`UPDATE channel_messages SET meta_json = ? WHERE id = ?`).run(JSON.stringify(meta), row.id)
        const updated = this.hydrateMessage({ ...row, meta_json: JSON.stringify(meta) })
        const ch = db.prepare(`SELECT * FROM channels WHERE id = ?`).get(channelId) as ChannelRow | undefined
        if (ch) {
          this.access.broadcastToAccounts([targetAccountId || row.ephemeral_to], ch.workspace_id, 'channel/message-updated', {
            message: updated,
          })
        }
        break
      }
    }
  }

  notifyMentionedHumans(
    channel: ChannelRow,
    message: ChannelMessageView,
    mentions: ChannelMention[],
    channelHumans: Array<{ id: string; name: string }>,
  ) {
    const notices = getNoticesPort(this.access.ctx)
    if (!notices?.push) return
    const targetIds = new Set<string>()
    const hasEveryone = mentions.some((m) => m.kind === 'everyone')
    if (hasEveryone) {
      for (const h of channelHumans) {
        if (h.id && h.id !== message.senderId) targetIds.add(h.id)
      }
    } else {
      for (const m of mentions) {
        if (m.kind === 'account' && m.id && m.id !== message.senderId) targetIds.add(m.id)
      }
    }
    if (targetIds.size === 0) return
    const chLabel = channel.kind === 'dm' ? message.senderName : `#${channel.name}`
    const snippet = (message.text || (message.attachments?.length ? `[附件] ${message.attachments[0]!.name}` : '')).slice(0, 120)
    for (const targetId of targetIds) {
      const pushNotice = () =>
        notices.push?.({
          title: `${message.senderName} 在 ${chLabel} 中 @ 了你`,
          body: snippet,
          kind: 'channel',
          href: `/channels/${encodeURIComponent(channel.id)}?msg=${encodeURIComponent(message.id)}`,
          sourceKey: `channel-mention:${channel.id}`,
          accountId: targetId === 'local' ? '' : targetId,
          workspaceId: channel.workspace_id,
        })
      try {
        if (targetId && targetId !== 'local') {
          runWithAccount(targetId, () => runWithRequestWorkspace(channel.workspace_id, pushNotice))
        } else {
          pushNotice()
        }
      } catch {
        /* ignore */
      }
    }
  }
}
