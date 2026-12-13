import {
  computeChannelShareScope,
  DEFAULT_FORUM_TAGS,
  normalizeChannelKind,
  normalizeForumTags,
  type ChannelAccessMode,
  type ChannelAttachment,
  type ChannelKind,
  type ChannelMention,
  type ChannelMessageMeta,
  type ChannelParticipantPreview,
  type ChannelSidebarThreadItem,
  type ChannelSummary,
} from '../shared/channel-types.ts'
import type { ChannelAccessHelper } from './channel-access.ts'
import type { ChannelDbHandle } from './channel-db.ts'
import {
  isWorkspaceDefaultRow,
  safeJsonParse,
  type AgentMeta,
  type ChannelConfigJson,
  type ChannelProfile,
  type ChannelRow,
  type MemberRow,
} from './channel-types.ts'

function formatLastPreview(
  kind: ChannelKind,
  last:
    | { text?: string; attachments_json?: string; meta_json?: string; deleted_at?: number; created_at?: number }
    | undefined,
): string {
  if (!last) return ''
  if (Number(last.deleted_at ?? 0) > 0) return '此消息已撤回'
  const lastMeta = safeJsonParse<ChannelMessageMeta>(last.meta_json, {})
  if (kind === 'forum' && lastMeta.postTitle) return String(lastMeta.postTitle).slice(0, 120)
  if (String(last.text ?? '').trim()) return String(last.text ?? '').slice(0, 120)
  const atts = safeJsonParse<ChannelAttachment[]>(last.attachments_json, [])
  if (atts.length > 0) {
    return atts[0]!.kind === 'image' ? `[图片] ${atts[0]!.name}` : `[文件] ${atts[0]!.name}`
  }
  return ''
}

function formatSidebarThreadTitle(rootMetaRaw?: string, rootText?: string, rootAttachmentsRaw?: string): string {
  const rootMeta = safeJsonParse<ChannelMessageMeta>(rootMetaRaw, {})
  const postTitle = String(rootMeta.postTitle ?? '').trim()
  const cleanLine =
    postTitle ||
    String(rootText ?? '')
      .replace(/[#>*`[\]()]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  const title = cleanLine.slice(0, 28)
  if (!title) {
    const atts = safeJsonParse<ChannelAttachment[]>(rootAttachmentsRaw, [])
    return atts[0]?.name ? `[附件] ${atts[0].name.slice(0, 20)}` : '讨论串'
  }
  return cleanLine.length > 28 ? `${title}…` : title
}

function pickParticipantPreviews(
  otherHumans: MemberRow[],
  selfRows: MemberRow[],
  agents: MemberRow[],
  getAgent: (agentId: string) => AgentMeta,
  getLabel: (accId: string) => string,
  getAvatar: (accId: string) => string | undefined,
  max = 3,
): ChannelParticipantPreview[] {
  const picked: MemberRow[] = []
  const humanQuota = agents.length > 0 ? Math.max(1, max - 1) : max
  picked.push(...otherHumans.slice(0, humanQuota))
  picked.push(...agents.slice(0, Math.max(0, max - picked.length)))
  if (picked.length < max) {
    picked.push(...otherHumans.slice(humanQuota, humanQuota + (max - picked.length)))
  }
  if (picked.length < max) {
    picked.push(...selfRows.slice(0, max - picked.length))
  }
  return picked.map((p) => {
    if (p.member_type === 'agent') {
      const meta = getAgent(p.member_id)
      return {
        memberType: 'agent' as const,
        memberId: p.member_id,
        name: meta.name,
        ...(meta.mascot ? { mascot: meta.mascot } : {}),
      }
    }
    const avatar = getAvatar(p.member_id)
    return {
      memberType: 'account' as const,
      memberId: p.member_id,
      name: getLabel(p.member_id),
      ...(avatar ? { avatar } : {}),
    }
  })
}

const SQLITE_IN_CHUNK_SIZE = 400

function chunkArray<T>(items: readonly T[], size = SQLITE_IN_CHUNK_SIZE): T[][] {
  if (items.length <= size) return [items as T[]]
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size))
  }
  return out
}

/** Read-model summary builders, thread follow state, and per-viewer summary broadcasting. */
export class ChannelSummariesRepo {
  constructor(
    private readonly dbHandle: ChannelDbHandle,
    private readonly access: ChannelAccessHelper,
  ) {}

  buildSummariesBatch(
    rows: ChannelRow[],
    viewerAccountId: string,
    preloadedMembersByChannel?: Map<string, MemberRow[]>,
    sharedProfiles?: Map<string, ChannelProfile>,
  ): ChannelSummary[] {
    if (rows.length === 0) return []
    const db = this.dbHandle.db()
    const channelIds = rows.map((r) => r.id)
    const placeholders = channelIds.map(() => '?').join(', ')

    // 1. 批量拉取所有频道成员（分片避免超 SQLite 999 参数上限）
    const membersByChannel = new Map<string, MemberRow[]>()
    const missingMemberChIds: string[] = []
    for (const id of channelIds) {
      const pre = preloadedMembersByChannel?.get(id)
      if (pre) membersByChannel.set(id, pre)
      else missingMemberChIds.push(id)
    }
    if (missingMemberChIds.length > 0) {
      for (const idChunk of chunkArray(missingMemberChIds)) {
        const mPlaceholders = idChunk.map(() => '?').join(', ')
        const allMembers = db
          .prepare(
            `SELECT * FROM channel_members
             WHERE channel_id IN (${mPlaceholders})
             ORDER BY added_at ASC, member_type ASC, member_id ASC`,
          )
          .all(...idChunk) as MemberRow[]
        for (const m of allMembers) {
          let list = membersByChannel.get(m.channel_id)
          if (!list) {
            list = []
            membersByChannel.set(m.channel_id, list)
          }
          list.push(m)
        }
      }
    }

    // 2. 批量拉取各频道最后一条非临时主消息
    const lastByChannel = new Map<
      string,
      { text?: string; attachments_json?: string; meta_json?: string; deleted_at?: number; created_at?: number }
    >()
    for (const idChunk of chunkArray(channelIds)) {
      const cPh = idChunk.map(() => '?').join(', ')
      const lastRows = db
        .prepare(
          `SELECT m.channel_id, m.text, m.attachments_json, m.meta_json, m.deleted_at, m.created_at
           FROM channels c
           JOIN channel_messages m
             ON m.channel_id = c.id
            AND m.seq = (
              SELECT lm.seq
              FROM channel_messages lm
              WHERE lm.channel_id = c.id AND lm.thread_root_id = '' AND lm.ephemeral_to = ''
              ORDER BY lm.seq DESC
              LIMIT 1
            )
           WHERE c.id IN (${cPh})`,
        )
        .all(...idChunk) as Array<{
        channel_id: string
        text?: string
        attachments_json?: string
        meta_json?: string
        deleted_at?: number
        created_at?: number
      }>
      for (const lr of lastRows) lastByChannel.set(lr.channel_id, lr)
    }

    // 3. 批量聚合各频道未读数与可能包含 @提及 的候选消息数
    const unreadByChannel = new Map<string, number>()
    const mentionCandidateChannelIds: string[] = []
    for (const rowChunk of chunkArray(rows)) {
      const cursorValuesSql = rowChunk.map(() => '(?, CAST(? AS INTEGER))').join(', ')
      const cursorParams: Array<string | number> = []
      for (const row of rowChunk) {
        const memRows = membersByChannel.get(row.id) ?? []
        const vm = memRows.find((m) => m.member_type === 'account' && m.member_id === viewerAccountId)
        cursorParams.push(row.id, Number(vm?.last_read_seq ?? 0))
      }
      const unreadAggRows = db
        .prepare(
          `WITH cursors(channel_id, last_read_seq) AS (VALUES ${cursorValuesSql})
           SELECT
             c.channel_id,
             COUNT(*) AS unread_cnt,
             SUM(CASE WHEN m.mentions_json != '' AND m.mentions_json != '[]' THEN 1 ELSE 0 END) AS mention_cnt
           FROM cursors c
           JOIN channel_messages m
             ON m.channel_id = c.channel_id
            AND m.thread_root_id = ''
            AND m.seq > c.last_read_seq
           WHERE m.ephemeral_to = '' AND m.deleted_at = 0
             AND NOT (m.sender_type = 'account' AND m.sender_id = ?)
           GROUP BY c.channel_id`,
        )
        .all(...cursorParams, viewerAccountId) as Array<{
        channel_id: string
        unread_cnt: number
        mention_cnt: number
      }>
      for (const ur of unreadAggRows) {
        const cnt = Number(ur.unread_cnt ?? 0)
        if (cnt > 0) unreadByChannel.set(ur.channel_id, cnt)
        if (Number(ur.mention_cnt ?? 0) > 0) mentionCandidateChannelIds.push(ur.channel_id)
      }
    }

    const mentionCountByChannel = new Map<string, number>()
    if (mentionCandidateChannelIds.length > 0) {
      for (const cidChunk of chunkArray(mentionCandidateChannelIds)) {
        const mcValuesSql = cidChunk.map(() => '(?, CAST(? AS INTEGER))').join(', ')
        const mcParams: Array<string | number> = []
        for (const cid of cidChunk) {
          const memRows = membersByChannel.get(cid) ?? []
          const vm = memRows.find((m) => m.member_type === 'account' && m.member_id === viewerAccountId)
          mcParams.push(cid, Number(vm?.last_read_seq ?? 0))
        }
        const mentionRows = db
          .prepare(
            `WITH cursors(channel_id, last_read_seq) AS (VALUES ${mcValuesSql})
             SELECT c.channel_id, m.mentions_json
             FROM cursors c
             JOIN channel_messages m
               ON m.channel_id = c.channel_id
              AND m.thread_root_id = ''
              AND m.seq > c.last_read_seq
             WHERE m.ephemeral_to = '' AND m.deleted_at = 0
               AND NOT (m.sender_type = 'account' AND m.sender_id = ?)
               AND m.mentions_json != '' AND m.mentions_json != '[]'`,
          )
          .all(...mcParams, viewerAccountId) as Array<{
          channel_id: string
          mentions_json?: string
        }>
        for (const mr of mentionRows) {
          const ms = safeJsonParse<ChannelMention[]>(mr.mentions_json, [])
          if (ms.some((m) => m.kind === 'everyone' || (m.kind === 'account' && m.id === viewerAccountId))) {
            mentionCountByChannel.set(mr.channel_id, (mentionCountByChannel.get(mr.channel_id) ?? 0) + 1)
          }
        }
      }
    }

    // 4. 批量拉取侧栏关注的讨论串
    const threadsByChannel = new Map<string, ChannelSidebarThreadItem[]>()
    for (const idChunk of chunkArray(channelIds)) {
      const cPh = idChunk.map(() => '?').join(', ')
      const threadRows = db
        .prepare(
          `SELECT
             r.channel_id AS channel_id,
             r.thread_root_id AS root_id,
             COUNT(*) AS reply_count,
             MAX(r.created_at) AS last_reply_at,
             root.text AS root_text,
             root.attachments_json AS root_attachments,
             root.meta_json AS root_meta
           FROM channel_messages r
           JOIN channel_messages root ON root.id = r.thread_root_id
           LEFT JOIN channel_thread_follows f
             ON f.root_message_id = r.thread_root_id AND f.account_id = ?
           WHERE r.channel_id IN (${cPh})
             AND r.thread_root_id > ''
             AND r.ephemeral_to = ''
             AND r.deleted_at = 0
           GROUP BY
             r.channel_id,
             r.thread_root_id,
             root.text,
             root.attachments_json,
             root.meta_json,
             root.sender_type,
             root.sender_id,
             f.state
           HAVING f.state = 'follow'
              OR (
                f.state IS NULL AND (
                  (root.sender_type = 'account' AND root.sender_id = ?)
                  OR MAX(CASE WHEN r.sender_type = 'account' AND r.sender_id = ? THEN 1 ELSE 0 END) = 1
                )
              )
           ORDER BY last_reply_at DESC`,
        )
        .all(viewerAccountId, ...idChunk, viewerAccountId, viewerAccountId) as Array<{
        channel_id: string
        root_id: string
        reply_count: number
        last_reply_at: number
        root_text?: string
        root_attachments?: string
        root_meta?: string
      }>
      for (const r of threadRows) {
        let list = threadsByChannel.get(r.channel_id)
        if (!list) {
          list = []
          threadsByChannel.set(r.channel_id, list)
        }
        if (list.length >= 12) continue
        list.push({
          rootId: r.root_id,
          title: formatSidebarThreadTitle(r.root_meta, r.root_text, r.root_attachments),
          replyCount: Number(r.reply_count ?? 0),
          lastReplyAt: Number(r.last_reply_at ?? 0),
        })
      }
    }

    // 5. 批量内缓存成员昵称/头像、Agent 元数据与空间权限判断
    const profilesByWs = new Map<string, Map<string, ChannelProfile>>()
    const neededAccountsByWs = new Map<string, Set<string>>()
    for (const row of rows) {
      const memRows = membersByChannel.get(row.id) ?? []
      let set = neededAccountsByWs.get(row.workspace_id)
      if (!set) {
        set = new Set<string>()
        neededAccountsByWs.set(row.workspace_id, set)
      }
      for (const m of memRows) {
        if (m.member_type === 'account') set.add(m.member_id)
      }
    }
    for (const [wsId, accIds] of neededAccountsByWs) {
      const base = sharedProfiles && rows.every((r) => r.workspace_id === wsId) ? sharedProfiles : undefined
      profilesByWs.set(wsId, this.access.resolveAccountProfiles(accIds, wsId, base))
    }
    const agentCache = new Map<string, AgentMeta>()
    const wsInternalCache = new Map<string, boolean>()
    const wsReadOnlyCache = new Map<string, boolean>()
    const wsAdminCache = new Map<string, boolean>()

    const getLabel = (accId: string, wsId: string) =>
      profilesByWs.get(wsId)?.get(accId)?.name ?? this.access.accountLabel(accId, wsId)
    const getAvatar = (accId: string, wsId: string) => {
      const map = profilesByWs.get(wsId)
      return map?.has(accId) ? map.get(accId)!.avatar : this.access.accountAvatar(accId, wsId)
    }
    const getAgent = (agentId: string) => {
      let cached = agentCache.get(agentId)
      if (!cached) {
        cached = this.access.agentMeta(agentId)
        agentCache.set(agentId, cached)
      }
      return cached
    }
    const getInternal = (wsId: string) => {
      if (!wsInternalCache.has(wsId)) wsInternalCache.set(wsId, this.access.isInternalWorkspaceMember(viewerAccountId, wsId))
      return wsInternalCache.get(wsId)!
    }
    const getReadOnly = (wsId: string) => {
      if (!wsReadOnlyCache.has(wsId)) wsReadOnlyCache.set(wsId, this.access.isReadOnlyWorkspaceAccount(viewerAccountId, wsId))
      return wsReadOnlyCache.get(wsId)!
    }
    const getAdmin = (wsId: string) => {
      if (!wsAdminCache.has(wsId)) wsAdminCache.set(wsId, this.access.isWorkspaceAdmin(viewerAccountId, wsId))
      return wsAdminCache.get(wsId)!
    }

    return rows.map((row) => {
      const memRows = membersByChannel.get(row.id) ?? []
      let humanCount = 0
      let agentCount = 0
      let viewerMember: MemberRow | undefined
      for (const m of memRows) {
        if (m.member_type === 'account') {
          humanCount += 1
          if (m.member_id === viewerAccountId) viewerMember = m
        } else if (m.member_type === 'agent') {
          agentCount += 1
        }
      }
      const last = lastByChannel.get(row.id)
      const lastReadSeq = Number(viewerMember?.last_read_seq ?? 0)
      const unreadCount = unreadByChannel.get(row.id) ?? 0
      const mentionCount = mentionCountByChannel.get(row.id) ?? 0
      const kind: ChannelKind = normalizeChannelKind(row.kind)
      const config = safeJsonParse<ChannelConfigJson>(row.config_json, {})
      const configuredForumTags = normalizeForumTags(config.forumTags, 12)
      const forumTags =
        kind === 'forum' ? (configuredForumTags.length > 0 ? configuredForumTags : [...DEFAULT_FORUM_TAGS]) : undefined
      const lastPreview = formatLastPreview(kind, last)

      let peerAccountId: string | undefined
      let peerName: string | undefined
      let peerAvatar: string | undefined
      let displayName = row.name
      if (kind === 'dm') {
        const dmHumans = memRows.filter((m) => m.member_type === 'account').map((m) => m.member_id)
        peerAccountId = dmHumans.find((id) => id !== viewerAccountId) ?? dmHumans[0]
        if (peerAccountId) {
          peerName = getLabel(peerAccountId, row.workspace_id)
          peerAvatar = getAvatar(peerAccountId, row.workspace_id)
          displayName = peerName
        }
      }

      const participants =
        kind !== 'dm' && memRows.length > 0
          ? pickParticipantPreviews(
              memRows.filter((r) => r.member_type === 'account' && r.member_id !== viewerAccountId),
              memRows.filter((r) => r.member_type === 'account' && r.member_id === viewerAccountId),
              memRows.filter((r) => r.member_type === 'agent'),
              getAgent,
              (accId) => getLabel(accId, row.workspace_id),
              (accId) => getAvatar(accId, row.workspace_id),
            )
          : []

      const sidebarThreads = threadsByChannel.get(row.id) ?? []
      const accessMode: ChannelAccessMode = row.access_mode === 'workspace' ? 'workspace' : 'private'
      const shareScope = computeChannelShareScope(accessMode, humanCount, kind)
      const isReadOnly = getReadOnly(row.workspace_id)
      const canManage =
        viewerAccountId === 'local' || !row.workspace_id
          ? true
          : isReadOnly
            ? false
            : row.created_by === viewerAccountId ||
                viewerMember?.role === 'owner' ||
                viewerMember?.role === 'admin' ||
                (accessMode === 'workspace' && getAdmin(row.workspace_id))
      const isWorkspaceDefault = isWorkspaceDefaultRow(row)
      const canPost = isReadOnly ? false : kind === 'announcement' ? canManage : true
      const canChangeAccessMode = !isWorkspaceDefault && canManage && getInternal(row.workspace_id)
      const hiddenAt = isWorkspaceDefault ? 0 : Number(viewerMember?.hidden_at ?? 0)
      return {
        id: row.id,
        workspaceId: row.workspace_id,
        kind,
        dmKey: row.dm_key ?? '',
        ...(peerAccountId ? { peerAccountId } : {}),
        ...(peerName ? { peerName } : {}),
        ...(peerAvatar ? { peerAvatar } : {}),
        name: displayName,
        topic: row.topic,
        accessMode,
        shareScope,
        createdBy: row.created_by,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        memberCount: humanCount,
        agentCount,
        ...(participants.length > 0 ? { participants } : {}),
        lastMessageAt: Number(last?.created_at ?? row.updated_at),
        lastMessageText: lastPreview,
        unreadCount,
        mentionCount,
        lastReadSeq,
        muted: Boolean(viewerMember?.muted),
        pinned: Boolean(viewerMember?.pinned),
        ...(hiddenAt > 0 ? { hidden: true } : {}),
        canManage,
        ...(isWorkspaceDefault ? { isWorkspaceDefault: true } : {}),
        canChangeAccessMode,
        canPost,
        ...(forumTags ? { forumTags } : {}),
        ...(sidebarThreads.length > 0 ? { threads: sidebarThreads } : {}),
      }
    })
  }

  toSummary(
    row: ChannelRow,
    viewerAccountId = this.access.currentActorIds().accountId,
    preloadedMembers?: MemberRow[],
    sharedProfiles?: Map<string, ChannelProfile>,
  ): ChannelSummary {
    return this.buildSummariesBatch(
      [row],
      viewerAccountId,
      preloadedMembers ? new Map([[row.id, preloadedMembers]]) : undefined,
      sharedProfiles,
    )[0]!
  }

  isFollowingThread(channelId: string, rootMsgId: string, viewerAccountId: string): boolean {
    if (!rootMsgId || !viewerAccountId) return false
    const db = this.dbHandle.db()
    const row = db
      .prepare(`SELECT state FROM channel_thread_follows WHERE root_message_id = ? AND account_id = ? LIMIT 1`)
      .get(rootMsgId, viewerAccountId) as { state?: string } | undefined
    if (row?.state) return row.state === 'follow'
    const participated = db
      .prepare(
        `SELECT 1 FROM channel_messages
         WHERE channel_id = ?
           AND (id = ? OR thread_root_id = ?)
           AND sender_type = 'account' AND sender_id = ?
           AND ephemeral_to = '' AND deleted_at = 0
         LIMIT 1`,
      )
      .get(channelId, rootMsgId, rootMsgId, viewerAccountId)
    return Boolean(participated)
  }

  setThreadFollowState(
    channelId: string,
    rootMsgId: string,
    accountId: string,
    state: 'follow' | 'unfollow',
    opts?: { onlyIfUnset?: boolean },
  ) {
    if (!channelId || !rootMsgId || !accountId) return
    const now = Date.now()
    if (opts?.onlyIfUnset) {
      this.dbHandle
        .db()
        .prepare(
          `INSERT INTO channel_thread_follows (channel_id, root_message_id, account_id, state, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING`,
        )
        .run(channelId, rootMsgId, accountId, state, now)
      return
    }
    this.dbHandle
      .db()
      .prepare(
        `INSERT INTO channel_thread_follows (channel_id, root_message_id, account_id, state, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(root_message_id, account_id) DO UPDATE SET
           state = excluded.state,
           updated_at = excluded.updated_at`,
      )
      .run(channelId, rootMsgId, accountId, state, now)
  }

  buildChannelSummariesForViewers(ch: ChannelRow, viewerAccountIds: string[]): Map<string, ChannelSummary> {
    const out = new Map<string, ChannelSummary>()
    if (viewerAccountIds.length === 0) return out
    const db = this.dbHandle.db()

    const memRows = db
      .prepare(`SELECT * FROM channel_members WHERE channel_id = ? ORDER BY added_at ASC, member_type ASC, member_id ASC`)
      .all(ch.id) as MemberRow[]
    let humanCount = 0
    let agentCount = 0
    const memberByAccount = new Map<string, MemberRow>()
    const neededAccounts = new Set<string>()
    for (const m of memRows) {
      if (m.member_type === 'account') {
        humanCount += 1
        memberByAccount.set(m.member_id, m)
        neededAccounts.add(m.member_id)
      } else if (m.member_type === 'agent') {
        agentCount += 1
      }
    }

    const last = db
      .prepare(
        `SELECT text, attachments_json, meta_json, deleted_at, created_at
         FROM channel_messages
         WHERE channel_id = ? AND thread_root_id = '' AND ephemeral_to = ''
         ORDER BY seq DESC
         LIMIT 1`,
      )
      .get(ch.id) as
      | { text?: string; attachments_json?: string; meta_json?: string; deleted_at?: number; created_at?: number }
      | undefined

    const unreadByViewer = new Map<string, number>()
    const mentionViewers: string[] = []
    const cursorByViewer = new Map<string, number>()
    let minCursor = Number.POSITIVE_INFINITY
    for (const viewerChunk of chunkArray(viewerAccountIds)) {
      const cursorValuesSql = viewerChunk.map(() => '(?, CAST(? AS INTEGER))').join(', ')
      const cursorParams: Array<string | number> = []
      for (const accId of viewerChunk) {
        const seq = Number(memberByAccount.get(accId)?.last_read_seq ?? 0)
        cursorByViewer.set(accId, seq)
        cursorParams.push(accId, seq)
      }
      const unreadAggRows = db
        .prepare(
          `WITH cursors(account_id, last_read_seq) AS (VALUES ${cursorValuesSql})
           SELECT
             c.account_id,
             COUNT(*) AS unread_cnt,
             SUM(CASE WHEN m.mentions_json != '' AND m.mentions_json != '[]' THEN 1 ELSE 0 END) AS mention_cnt
           FROM cursors c
           JOIN channel_messages m
             ON m.channel_id = ?
            AND m.thread_root_id = ''
            AND m.seq > c.last_read_seq
           WHERE m.ephemeral_to = '' AND m.deleted_at = 0
             AND NOT (m.sender_type = 'account' AND m.sender_id = c.account_id)
           GROUP BY c.account_id`,
        )
        .all(...cursorParams, ch.id) as Array<{ account_id: string; unread_cnt: number; mention_cnt: number }>
      for (const ur of unreadAggRows) {
        const cnt = Number(ur.unread_cnt ?? 0)
        if (cnt > 0) unreadByViewer.set(ur.account_id, cnt)
        if (Number(ur.mention_cnt ?? 0) > 0) {
          mentionViewers.push(ur.account_id)
          const c = cursorByViewer.get(ur.account_id) ?? 0
          if (c < minCursor) minCursor = c
        }
      }
    }

    const mentionCountByViewer = new Map<string, number>()
    if (mentionViewers.length > 0 && Number.isFinite(minCursor)) {
      const mentionRows = db
        .prepare(
          `SELECT seq, sender_type, sender_id, mentions_json
           FROM channel_messages
           WHERE channel_id = ?
             AND thread_root_id = ''
             AND seq > ?
             AND ephemeral_to = ''
             AND deleted_at = 0
             AND mentions_json != ''
             AND mentions_json != '[]'`,
        )
        .all(ch.id, minCursor) as Array<{
        seq: number
        sender_type: string
        sender_id: string
        mentions_json?: string
      }>
      for (const mr of mentionRows) {
        const ms = safeJsonParse<ChannelMention[]>(mr.mentions_json, [])
        if (ms.length === 0) continue
        const hasEveryone = ms.some((m) => m.kind === 'everyone')
        let mentionedAccounts: Set<string> | null = null
        if (!hasEveryone) {
          mentionedAccounts = new Set<string>()
          for (const m of ms) {
            if (m.kind === 'account' && m.id) mentionedAccounts.add(m.id)
          }
          if (mentionedAccounts.size === 0) continue
        }
        for (const accId of mentionViewers) {
          if (mr.seq <= (cursorByViewer.get(accId) ?? 0)) continue
          if (mr.sender_type === 'account' && mr.sender_id === accId) continue
          if (hasEveryone || mentionedAccounts?.has(accId)) {
            mentionCountByViewer.set(accId, (mentionCountByViewer.get(accId) ?? 0) + 1)
          }
        }
      }
    }

    const rawThreads = db
      .prepare(
        `SELECT
           r.thread_root_id AS root_id,
           COUNT(*) AS reply_count,
           MAX(r.created_at) AS last_reply_at,
           root.sender_type AS root_sender_type,
           root.sender_id AS root_sender_id,
           root.text AS root_text,
           root.attachments_json AS root_attachments,
           root.meta_json AS root_meta
         FROM channel_messages r
         JOIN channel_messages root ON root.id = r.thread_root_id
         WHERE r.channel_id = ?
           AND r.thread_root_id > ''
           AND r.ephemeral_to = ''
           AND r.deleted_at = 0
         GROUP BY
           r.thread_root_id,
           root.sender_type,
           root.sender_id,
           root.text,
           root.attachments_json,
           root.meta_json
         ORDER BY last_reply_at DESC`,
      )
      .all(ch.id) as Array<{
      root_id: string
      reply_count: number
      last_reply_at: number
      root_sender_type?: string
      root_sender_id?: string
      root_text?: string
      root_attachments?: string
      root_meta?: string
    }>

    const followStateByKey = new Map<string, string>()
    const repliedByKey = new Set<string>()
    const parsedThreads = rawThreads.map((r) => ({
      rootSenderType: r.root_sender_type ?? '',
      rootSenderId: r.root_sender_id ?? '',
      item: {
        rootId: r.root_id,
        title: formatSidebarThreadTitle(r.root_meta, r.root_text, r.root_attachments),
        replyCount: Number(r.reply_count ?? 0),
        lastReplyAt: Number(r.last_reply_at ?? 0),
      } as ChannelSidebarThreadItem,
    }))
    if (parsedThreads.length > 0) {
      for (const viewerChunk of chunkArray(viewerAccountIds)) {
        const vPlaceholders = viewerChunk.map(() => '?').join(', ')
        const followRows = db
          .prepare(
            `SELECT root_message_id, account_id, state
             FROM channel_thread_follows
             WHERE channel_id = ? AND account_id IN (${vPlaceholders})`,
          )
          .all(ch.id, ...viewerChunk) as Array<{ root_message_id: string; account_id: string; state: string }>
        for (const fr of followRows) {
          followStateByKey.set(`${fr.root_message_id}\0${fr.account_id}`, fr.state)
        }
        const replyRows = db
          .prepare(
            `SELECT DISTINCT thread_root_id, sender_id
             FROM channel_messages
             WHERE channel_id = ?
               AND thread_root_id > ''
               AND ephemeral_to = ''
               AND deleted_at = 0
               AND sender_type = 'account'
               AND sender_id IN (${vPlaceholders})`,
          )
          .all(ch.id, ...viewerChunk) as Array<{ thread_root_id: string; sender_id: string }>
        for (const rr of replyRows) {
          repliedByKey.add(`${rr.thread_root_id}\0${rr.sender_id}`)
        }
      }
    }

    const profiles = this.access.resolveAccountProfiles(neededAccounts, ch.workspace_id)
    const agentCache = new Map<string, AgentMeta>()
    const getAgent = (agentId: string) => {
      let cached = agentCache.get(agentId)
      if (!cached) {
        cached = this.access.agentMeta(agentId)
        agentCache.set(agentId, cached)
      }
      return cached
    }
    const getLabel = (accId: string) => profiles.get(accId)?.name ?? this.access.accountLabel(accId, ch.workspace_id)
    const getAvatar = (accId: string) =>
      profiles.has(accId) ? profiles.get(accId)!.avatar : this.access.accountAvatar(accId, ch.workspace_id)

    const kind: ChannelKind = normalizeChannelKind(ch.kind)
    const config = safeJsonParse<ChannelConfigJson>(ch.config_json, {})
    const configuredForumTags = normalizeForumTags(config.forumTags, 12)
    const forumTags =
      kind === 'forum' ? (configuredForumTags.length > 0 ? configuredForumTags : [...DEFAULT_FORUM_TAGS]) : undefined
    const lastPreview = formatLastPreview(kind, last)

    const accessMode: ChannelAccessMode = ch.access_mode === 'workspace' ? 'workspace' : 'private'
    const shareScope = computeChannelShareScope(accessMode, humanCount, kind)
    const isWorkspaceDefault = isWorkspaceDefaultRow(ch)
    const dmHumans = kind === 'dm' ? memRows.filter((m) => m.member_type === 'account').map((m) => m.member_id) : []
    const topNonDmHumanRows = kind !== 'dm' ? memRows.filter((r) => r.member_type === 'account').slice(0, 4) : []
    const topNonDmAgentRows = kind !== 'dm' ? memRows.filter((r) => r.member_type === 'agent').slice(0, 3) : []

    for (const viewerAccountId of viewerAccountIds) {
      const viewerMember = memberByAccount.get(viewerAccountId)
      const lastReadSeq = Number(viewerMember?.last_read_seq ?? 0)
      const unreadCount = unreadByViewer.get(viewerAccountId) ?? 0
      const mentionCount = mentionCountByViewer.get(viewerAccountId) ?? 0

      let peerAccountId: string | undefined
      let peerName: string | undefined
      let peerAvatar: string | undefined
      let displayName = ch.name
      if (kind === 'dm') {
        peerAccountId = dmHumans.find((id) => id !== viewerAccountId) ?? dmHumans[0]
        if (peerAccountId) {
          peerName = getLabel(peerAccountId)
          peerAvatar = getAvatar(peerAccountId)
          displayName = peerName
        }
      }

      const participants =
        kind !== 'dm' && memRows.length > 0
          ? pickParticipantPreviews(
              topNonDmHumanRows.filter((r) => r.member_id !== viewerAccountId),
              viewerMember ? [viewerMember] : [],
              topNonDmAgentRows,
              getAgent,
              getLabel,
              getAvatar,
            )
          : []

      const sidebarThreads: ChannelSidebarThreadItem[] = []
      if (parsedThreads.length > 0) {
        for (const t of parsedThreads) {
          if (sidebarThreads.length >= 12) break
          const key = `${t.item.rootId}\0${viewerAccountId}`
          const state = followStateByKey.get(key)
          if (state === 'follow') {
            sidebarThreads.push(t.item)
          } else if (state === undefined) {
            if (
              (t.rootSenderType === 'account' && t.rootSenderId === viewerAccountId) ||
              repliedByKey.has(key)
            ) {
              sidebarThreads.push(t.item)
            }
          }
        }
      }

      const isReadOnly = this.access.isReadOnlyWorkspaceAccount(viewerAccountId, ch.workspace_id)
      const canManage =
        viewerAccountId === 'local' || !ch.workspace_id
          ? true
          : isReadOnly
            ? false
            : ch.created_by === viewerAccountId ||
                viewerMember?.role === 'owner' ||
                viewerMember?.role === 'admin' ||
                (accessMode === 'workspace' && this.access.isWorkspaceAdmin(viewerAccountId, ch.workspace_id))
      const canPost = isReadOnly ? false : kind === 'announcement' ? canManage : true
      const canChangeAccessMode =
        !isWorkspaceDefault && canManage && this.access.isInternalWorkspaceMember(viewerAccountId, ch.workspace_id)
      const hiddenAt = isWorkspaceDefault ? 0 : Number(viewerMember?.hidden_at ?? 0)
      out.set(viewerAccountId, {
        id: ch.id,
        workspaceId: ch.workspace_id,
        kind,
        dmKey: ch.dm_key ?? '',
        ...(peerAccountId ? { peerAccountId } : {}),
        ...(peerName ? { peerName } : {}),
        ...(peerAvatar ? { peerAvatar } : {}),
        name: displayName,
        topic: ch.topic,
        accessMode,
        shareScope,
        createdBy: ch.created_by,
        createdAt: ch.created_at,
        updatedAt: ch.updated_at,
        memberCount: humanCount,
        agentCount,
        ...(participants.length > 0 ? { participants } : {}),
        lastMessageAt: Number(last?.created_at ?? ch.updated_at),
        lastMessageText: lastPreview,
        unreadCount,
        mentionCount,
        lastReadSeq,
        muted: Boolean(viewerMember?.muted),
        pinned: Boolean(viewerMember?.pinned),
        ...(hiddenAt > 0 ? { hidden: true } : {}),
        canManage,
        ...(isWorkspaceDefault ? { isWorkspaceDefault: true } : {}),
        canChangeAccessMode,
        canPost,
        ...(forumTags ? { forumTags } : {}),
        ...(sidebarThreads.length > 0 ? { threads: sidebarThreads } : {}),
      })
    }
    return out
  }

  broadcastChannelSummaryPerViewer(ch: ChannelRow, accountIds?: string[]) {
    if (!this.access.hasBroadcastSink()) return
    const targets =
      accountIds ??
      this.access.channelHumanAccountIds(ch.id, ch.workspace_id, ch.access_mode === 'workspace')
    const hasRealAccounts = targets.some((id) => id && id !== 'local')
    if (!hasRealAccounts) {
      const summary = this.toSummary(ch, 'local')
      this.access.broadcastWorkspace('channel/updated', { channel: summary }, ch.workspace_id, '')
      return
    }
    const reachable = this.access.filterReachableRealAccounts(targets)
    if (reachable.length === 0) return
    const summaries = this.buildChannelSummariesForViewers(ch, reachable)
    for (const accId of reachable) {
      const summary = summaries.get(accId)
      if (!summary) continue
      this.access.broadcastAccount(accId, 'channel/updated', { channel: summary })
    }
  }
}
