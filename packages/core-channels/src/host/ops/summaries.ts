import { castBigIntSql, createSqlParams, queryNativeOrFallback } from '@biu/host-storage/sql-portable'
import {
  computeChannelShareScope,
  normalizeChannelKind,
  type ChannelAccessMode,
  type ChannelMention,
  type ChannelMessageMeta,
  type ChannelParticipantPreview,
  type ChannelSidebarThreadItem,
  type ChannelSummary,
} from '../../shared/channel-types.ts'
import {
  isWorkspaceDefaultRow,
  safeJsonParse,
  type ChannelConfigJson,
  type ChannelProfile,
  type ChannelRow,
  type MemberRow,
} from '../channel-types.ts'
import { chunkArray, previewLastMessageText, type ChannelOpsContext } from './context.ts'

export async function buildSummariesBatchAsync(
  ops: ChannelOpsContext,
  rows: ChannelRow[],
  viewerAccountId: string,
  preloadedMembersByChannel?: Map<string, MemberRow[]>,
  sharedProfiles?: Map<string, ChannelProfile>,
): Promise<ChannelSummary[]> {
  if (rows.length === 0) return []
  const wsId = rows[0]!.workspace_id
  const driver = ops.wsDriver(wsId)
  const dialect = driver.dialect
  const channelIds = rows.map((r) => r.id)

  // 1. Batch members
  const membersByChannel = new Map<string, MemberRow[]>()
  const missingMemberChIds: string[] = []
  for (const id of channelIds) {
    const pre = preloadedMembersByChannel?.get(id)
    if (pre) membersByChannel.set(id, pre)
    else missingMemberChIds.push(id)
  }
  if (missingMemberChIds.length > 0) {
    for (const idChunk of chunkArray(missingMemberChIds, dialect === 'postgres' ? 2000 : 400)) {
      const p = createSqlParams(dialect)
      const allMembers = await queryNativeOrFallback<MemberRow>(
        driver,
        `SELECT * FROM channel_members
         WHERE channel_id ${p.inList(idChunk, 'text')}
         ORDER BY added_at ASC, member_type ASC, member_id ASC`,
        p.params,
      )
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

  // 2. Batch last non-ephemeral main message
  const lastByChannel = new Map<
    string,
    { text?: string; attachments_json?: string; meta_json?: string; deleted_at?: number; created_at?: number }
  >()
  for (const idChunk of chunkArray(channelIds, dialect === 'postgres' ? 2000 : 400)) {
    const p = createSqlParams(dialect)
    const lastRows = await queryNativeOrFallback<{
      channel_id: string
      text?: string
      attachments_json?: string
      meta_json?: string
      deleted_at?: number
      created_at?: number
    }>(
      driver,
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
       WHERE c.id ${p.inList(idChunk, 'text')}`,
      p.params,
    )
    for (const lr of lastRows) lastByChannel.set(lr.channel_id, lr)
  }

  // 3. Batch unread + mention counts using portable VALUES CTE with explicit casts
  const unreadByChannel = new Map<string, number>()
  const mentionCandidateChannelIds: string[] = []
  for (const rowChunk of chunkArray(rows, 200)) {
    const p = createSqlParams(dialect)
    const tuples: string[] = []
    for (const row of rowChunk) {
      const memRows = membersByChannel.get(row.id) ?? []
      const vm = memRows.find((m) => m.member_type === 'account' && m.member_id === viewerAccountId)
      const cidPh = p.add(row.id)
      const seqPh = p.add(Number(vm?.last_read_seq ?? 0))
      tuples.push(`(CAST(${cidPh} AS TEXT), ${castBigIntSql(dialect, seqPh)})`)
    }
    const viewerPh = p.add(viewerAccountId)
    const unreadAggRows = await queryNativeOrFallback<{
      channel_id: string
      unread_cnt: number
      mention_cnt: number
    }>(
      driver,
      `WITH cursors(channel_id, last_read_seq) AS (VALUES ${tuples.join(', ')})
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
         AND NOT (m.sender_type = 'account' AND m.sender_id = ${viewerPh})
       GROUP BY c.channel_id`,
      p.params,
    )
    for (const ur of unreadAggRows) {
      const cnt = Number(ur.unread_cnt ?? 0)
      if (cnt > 0) unreadByChannel.set(ur.channel_id, cnt)
      if (Number(ur.mention_cnt ?? 0) > 0) mentionCandidateChannelIds.push(ur.channel_id)
    }
  }

  const mentionCountByChannel = new Map<string, number>()
  if (mentionCandidateChannelIds.length > 0) {
    for (const cidChunk of chunkArray(mentionCandidateChannelIds, 200)) {
      const p = createSqlParams(dialect)
      const tuples: string[] = []
      for (const cid of cidChunk) {
        const memRows = membersByChannel.get(cid) ?? []
        const vm = memRows.find((m) => m.member_type === 'account' && m.member_id === viewerAccountId)
        tuples.push(`(CAST(${p.add(cid)} AS TEXT), ${castBigIntSql(dialect, p.add(Number(vm?.last_read_seq ?? 0)))})`)
      }
      const viewerPh = p.add(viewerAccountId)
      const mentionRows = await queryNativeOrFallback<{ channel_id: string; mentions_json?: string }>(
        driver,
        `WITH cursors(channel_id, last_read_seq) AS (VALUES ${tuples.join(', ')})
         SELECT c.channel_id, m.mentions_json
         FROM cursors c
         JOIN channel_messages m
           ON m.channel_id = c.channel_id
          AND m.thread_root_id = ''
          AND m.seq > c.last_read_seq
         WHERE m.ephemeral_to = '' AND m.deleted_at = 0
           AND NOT (m.sender_type = 'account' AND m.sender_id = ${viewerPh})
           AND m.mentions_json != '' AND m.mentions_json != '[]'`,
        p.params,
      )
      for (const mr of mentionRows) {
        const ms = safeJsonParse<ChannelMention[]>(mr.mentions_json, [])
        if (ms.some((m) => m.kind === 'everyone' || (m.kind === 'account' && m.id === viewerAccountId))) {
          mentionCountByChannel.set(mr.channel_id, (mentionCountByChannel.get(mr.channel_id) ?? 0) + 1)
        }
      }
    }
  }

  // 4. Followed sidebar threads
  const threadsByChannel = new Map<string, ChannelSidebarThreadItem[]>()
  for (const idChunk of chunkArray(channelIds, dialect === 'postgres' ? 2000 : 400)) {
    const p = createSqlParams(dialect)
    const v1 = p.add(viewerAccountId)
    const inClause = p.inList(idChunk, 'text')
    const v2 = p.add(viewerAccountId)
    const v3 = p.add(viewerAccountId)
    const threadRows = await queryNativeOrFallback<{
      channel_id: string
      root_id: string
      reply_count: number
      last_reply_at: number
      root_text?: string
      root_attachments?: string
      root_meta?: string
    }>(
      driver,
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
         ON f.root_message_id = r.thread_root_id AND f.account_id = ${v1}
       WHERE r.channel_id ${inClause}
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
              (root.sender_type = 'account' AND root.sender_id = ${v2})
              OR MAX(CASE WHEN r.sender_type = 'account' AND r.sender_id = ${v3} THEN 1 ELSE 0 END) = 1
            )
          )
       ORDER BY last_reply_at DESC`,
      p.params,
    )
    for (const tr of threadRows) {
      let list = threadsByChannel.get(tr.channel_id)
      if (!list) {
        list = []
        threadsByChannel.set(tr.channel_id, list)
      }
      if (list.length >= 12) continue
      const rootMeta = safeJsonParse<ChannelMessageMeta>(tr.root_meta, {})
      const title =
        String(rootMeta.postTitle ?? '').trim() ||
        previewLastMessageText({
          text: tr.root_text,
          attachments_json: tr.root_attachments,
          meta_json: tr.root_meta,
        }) ||
        '话题讨论'
      list.push({
        rootId: tr.root_id,
        title,
        replyCount: Number(tr.reply_count ?? 0),
        lastReplyAt: Number(tr.last_reply_at ?? 0),
      })
    }
  }

  // 5. Resolve human profiles + workspace member counts
  const humanIds = new Set<string>()
  for (const mList of membersByChannel.values()) {
    for (const m of mList) {
      if (m.member_type === 'account' && m.member_id) humanIds.add(m.member_id)
    }
  }
  const profiles = await ops.resolveAccountProfilesAsync(humanIds, wsId, sharedProfiles)

  let wsInternalCount: number | null = null
  if (wsId && rows.some((r) => r.access_mode === 'workspace')) {
    try {
      const ctrl = ops.controlDriver()
      const pw = createSqlParams(ctrl.dialect)
      const wsMembers = await queryNativeOrFallback<{ account_id: string }>(
        ctrl,
        `SELECT account_id FROM workspace_members WHERE workspace_id = ${pw.add(wsId)}`,
        pw.params,
      )
      let cnt = 0
      for (const wm of wsMembers) {
        if (wm.account_id && (await ops.isInternalWorkspaceMemberAsync(wm.account_id, wsId))) cnt += 1
      }
      if (cnt > 0) wsInternalCount = cnt
    } catch {
      /* ignore */
    }
  }

  const out: ChannelSummary[] = []
  for (const row of rows) {
    const memRows = membersByChannel.get(row.id) ?? []
    const humans = memRows.filter((m) => m.member_type === 'account')
    const agents = memRows.filter((m) => m.member_type === 'agent')
    const viewerMem = humans.find((m) => m.member_id === viewerAccountId)
    const kind = normalizeChannelKind(row.kind)
    const accessMode: ChannelAccessMode = row.access_mode === 'workspace' ? 'workspace' : 'private'
    const cfg = safeJsonParse<ChannelConfigJson>(row.config_json, {})
    const last = lastByChannel.get(row.id)
    const isDefault = isWorkspaceDefaultRow(row)

    let displayName = row.name
    let peerAccountId: string | undefined
    let peerName: string | undefined
    let peerAvatar: string | undefined
    if (kind === 'dm') {
      const peer = humans.find((m) => m.member_id !== viewerAccountId) ?? humans[0]
      if (peer) {
        peerAccountId = peer.member_id
        const prof = profiles.get(peer.member_id)
        peerName = prof?.name || peer.member_id.slice(0, 8)
        peerAvatar = prof?.avatar
        displayName = peerName
      }
    }

    const participants: ChannelParticipantPreview[] = []
    if (kind !== 'dm') {
      const otherHumans = humans.filter((m) => m.member_id !== viewerAccountId)
      const selfRows = humans.filter((m) => m.member_id === viewerAccountId)
      const max = 3
      const humanQuota = agents.length > 0 ? Math.max(1, max - 1) : max
      const picked: MemberRow[] = []
      picked.push(...otherHumans.slice(0, humanQuota))
      picked.push(...agents.slice(0, Math.max(0, max - picked.length)))
      if (picked.length < max) {
        picked.push(...otherHumans.slice(humanQuota, humanQuota + (max - picked.length)))
      }
      if (picked.length < max) {
        picked.push(...selfRows.slice(0, max - picked.length))
      }
      for (const pRow of picked) {
        if (pRow.member_type === 'agent') {
          const meta = await ops.agentMetaAsync(pRow.member_id)
          participants.push({
            memberType: 'agent',
            memberId: pRow.member_id,
            name: meta.name,
            ...(meta.mascot ? { mascot: meta.mascot } : {}),
          })
        } else {
          const prof = profiles.get(pRow.member_id)
          participants.push({
            memberType: 'account',
            memberId: pRow.member_id,
            name: prof?.name || pRow.member_id.slice(0, 8),
            ...(prof?.avatar ? { avatar: prof.avatar } : {}),
          })
        }
      }
    }

    const effectiveHumanCount =
      accessMode === 'workspace' && wsInternalCount !== null ? Math.max(humans.length, wsInternalCount) : humans.length
    const isReadOnly = await ops.isReadOnlyWorkspaceAccountAsync(viewerAccountId, row.workspace_id)
    const isWsAdmin = accessMode === 'workspace' ? await ops.isWorkspaceAdminAsync(viewerAccountId, row.workspace_id) : false
    const isInternalViewer = await ops.isInternalWorkspaceMemberAsync(viewerAccountId, row.workspace_id)
    const canManage =
      viewerAccountId === 'local' ||
      !row.workspace_id ||
      (!isReadOnly &&
        (row.created_by === viewerAccountId ||
          Boolean(viewerMem && (viewerMem.role === 'owner' || viewerMem.role === 'admin')) ||
          isWsAdmin))
    const canPost = !isReadOnly && (kind !== 'announcement' || canManage)
    const canChangeAccessMode = !isDefault && kind !== 'dm' && canManage && isInternalViewer

    const threads = threadsByChannel.get(row.id)
    out.push({
      id: row.id,
      workspaceId: row.workspace_id,
      kind,
      dmKey: row.dm_key ?? '',
      ...(peerAccountId ? { peerAccountId, peerName, ...(peerAvatar ? { peerAvatar } : {}) } : {}),
      name: displayName,
      topic: row.topic,
      accessMode,
      shareScope: computeChannelShareScope(accessMode, effectiveHumanCount, kind),
      createdBy: row.created_by,
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
      memberCount: effectiveHumanCount,
      agentCount: agents.length,
      ...(participants.length > 0 ? { participants } : {}),
      lastMessageAt: Number(last?.created_at ?? 0),
      lastMessageText: previewLastMessageText(last),
      unreadCount: unreadByChannel.get(row.id) ?? 0,
      mentionCount: mentionCountByChannel.get(row.id) ?? 0,
      lastReadSeq: Number(viewerMem?.last_read_seq ?? 0),
      muted: Number(viewerMem?.muted ?? 0) > 0,
      pinned: Number(viewerMem?.pinned ?? 0) > 0,
      hidden: Number(viewerMem?.hidden_at ?? 0) > 0,
      canManage,
      ...(isDefault ? { isWorkspaceDefault: true } : {}),
      canChangeAccessMode,
      canPost,
      ...(Array.isArray(cfg.forumTags) && cfg.forumTags.length > 0 ? { forumTags: cfg.forumTags } : {}),
      ...(threads && threads.length > 0 ? { threads } : {}),
    })
  }
  return out
}

export async function toSummaryAsync(
  ops: ChannelOpsContext,
  row: ChannelRow,
  viewerAccountId: string,
  preloadedMembers?: MemberRow[],
  sharedProfiles?: Map<string, ChannelProfile>,
): Promise<ChannelSummary> {
  const pre = preloadedMembers ? new Map<string, MemberRow[]>([[row.id, preloadedMembers]]) : undefined
  const [summary] = await buildSummariesBatchAsync(ops, [row], viewerAccountId, pre, sharedProfiles)
  return summary!
}

export async function broadcastChannelSummaryPerViewerAsync(
  ops: ChannelOpsContext,
  ch: ChannelRow,
  accountIds?: string[],
): Promise<void> {
  if (!ops.access.hasBroadcastSink()) return
  const targetIds =
    accountIds ?? (await ops.channelHumanAccountIdsAsync(ch.id, ch.workspace_id, ch.access_mode === 'workspace'))
  const hasRealAccounts = targetIds.some((id) => id && id !== 'local')
  if (!hasRealAccounts) {
    const summary = await toSummaryAsync(ops, ch, 'local')
    ops.access.broadcastWorkspace('channel/updated', { channel: summary }, ch.workspace_id, '')
    return
  }
  const reachable = ops.access.filterReachableRealAccounts(targetIds)
  if (reachable.length === 0) return
  const memberRows = await ops.loadMemberRowsAsync(ch.id, ch.workspace_id)
  const profiles = new Map<string, ChannelProfile>()
  for (const accId of reachable) {
    const summary = await toSummaryAsync(ops, ch, accId, memberRows, profiles)
    ops.access.broadcastAccount(accId, 'channel/updated', { channel: summary })
  }
}

export async function buildChannelSummariesForViewersAsync(
  ops: ChannelOpsContext,
  ch: ChannelRow,
  viewerAccountIds: string[],
): Promise<Map<string, ChannelSummary>> {
  const unique = [...new Set(viewerAccountIds.filter(Boolean))]
  const out = new Map<string, ChannelSummary>()
  if (unique.length === 0) return out
  const memberRows = await ops.loadMemberRowsAsync(ch.id, ch.workspace_id)
  const profiles = new Map<string, ChannelProfile>()
  for (const accId of unique) {
    out.set(accId, await toSummaryAsync(ops, ch, accId, memberRows, profiles))
  }
  return out
}
