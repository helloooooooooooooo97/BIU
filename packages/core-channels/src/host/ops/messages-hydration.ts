import { createSqlParams, queryNativeOrFallback, queryOneNativeOrFallback } from '@biu/host-storage/sql-portable'
import type { SessionMascot } from '@biu/types/session'
import type {
  ChannelAttachment,
  ChannelMention,
  ChannelMessageMeta,
  ChannelMessageView,
  ChannelReactionSummary,
  ChannelThreadSummary,
} from '../../shared/channel-types.ts'
import {
  safeJsonParse,
  type AgentMeta,
  type ChannelProfile,
  type ChannelRow,
  type MessageRow,
} from '../channel-types.ts'
import { chunkArray, groupReactionRows, type ChannelOpsContext } from './context.ts'

export async function hydrateMessagesBatchAsync(
  ops: ChannelOpsContext,
  rows: MessageRow[],
  lookup?: Map<string, MessageRow>,
  workspaceId?: string,
  viewerAccountId = ops.access.currentActorIds().accountId,
  sharedProfiles?: Map<string, ChannelProfile>,
): Promise<ChannelMessageView[]> {
  if (rows.length === 0) return []
  const driver = ops.wsDriver(workspaceId)
  const dialect = driver.dialect

  const effectiveLookup = new Map<string, MessageRow>(lookup ?? [])
  for (const r of rows) effectiveLookup.set(r.id, r)

  // 1. Reply targets
  const missingReplyIds = [...new Set(rows.map((r) => r.reply_to_id).filter((id) => id && !effectiveLookup.has(id)))]
  if (missingReplyIds.length > 0) {
    for (const chunk of chunkArray(missingReplyIds, dialect === 'postgres' ? 2000 : 400)) {
      const p = createSqlParams(dialect)
      const fetched = await queryNativeOrFallback<MessageRow>(
        driver,
        `SELECT * FROM channel_messages WHERE id ${p.inList(chunk, 'text')}`,
        p.params,
      )
      for (const r of fetched) effectiveLookup.set(r.id, r)
    }
  }

  // 2. Thread replies + follow states
  const rootMsgIds = rows.filter((r) => !String(r.thread_root_id ?? '').trim() && !r.ephemeral_to).map((r) => r.id)
  const threadRepliesByRoot = new Map<string, Array<{ sender_type: string; sender_id: string; created_at: number }>>()
  const followStateByRoot = new Map<string, string>()
  if (rootMsgIds.length > 0) {
    for (const chunk of chunkArray(rootMsgIds, dialect === 'postgres' ? 2000 : 400)) {
      const p1 = createSqlParams(dialect)
      const tRows = await queryNativeOrFallback<{
        thread_root_id: string
        sender_type: string
        sender_id: string
        created_at: number
      }>(
        driver,
        `SELECT thread_root_id, sender_type, sender_id, created_at
         FROM channel_messages
         WHERE thread_root_id ${p1.inList(chunk, 'text')} AND ephemeral_to = '' AND deleted_at = 0
         ORDER BY seq ASC`,
        p1.params,
      )
      for (const tr of tRows) {
        let list = threadRepliesByRoot.get(tr.thread_root_id)
        if (!list) {
          list = []
          threadRepliesByRoot.set(tr.thread_root_id, list)
        }
        list.push(tr)
      }
      if (viewerAccountId) {
        const p2 = createSqlParams(dialect)
        const fRows = await queryNativeOrFallback<{ root_message_id: string; state: string }>(
          driver,
          `SELECT root_message_id, state
           FROM channel_thread_follows
           WHERE root_message_id ${p2.inList(chunk, 'text')} AND account_id = ${p2.add(viewerAccountId)}`,
          p2.params,
        )
        for (const fr of fRows) followStateByRoot.set(fr.root_message_id, fr.state)
      }
    }
  }

  // 3. Reactions + saved
  const activeIds = rows.filter((r) => Number(r.deleted_at ?? 0) === 0 && !r.ephemeral_to).map((r) => r.id)
  const reactionsByMsg = new Map<string, Array<{ emoji: string; account_id: string }>>()
  const savedMsgIds = new Set<string>()
  if (activeIds.length > 0) {
    for (const chunk of chunkArray(activeIds, dialect === 'postgres' ? 2000 : 400)) {
      const pr = createSqlParams(dialect)
      const rRows = await queryNativeOrFallback<{ message_id: string; emoji: string; account_id: string }>(
        driver,
        `SELECT message_id, emoji, account_id
         FROM channel_message_reactions
         WHERE message_id ${pr.inList(chunk, 'text')}
         ORDER BY created_at ASC`,
        pr.params,
      )
      for (const rr of rRows) {
        let list = reactionsByMsg.get(rr.message_id)
        if (!list) {
          list = []
          reactionsByMsg.set(rr.message_id, list)
        }
        list.push({ emoji: rr.emoji, account_id: rr.account_id })
      }
      if (viewerAccountId) {
        const ps = createSqlParams(dialect)
        const sRows = await queryNativeOrFallback<{ message_id: string }>(
          driver,
          `SELECT message_id FROM channel_saved_messages
           WHERE account_id = ${ps.add(viewerAccountId)} AND message_id ${ps.inList(chunk, 'text')}`,
          ps.params,
        )
        for (const sr of sRows) savedMsgIds.add(sr.message_id)
      }
    }
  }

  // 4. Batch resolve accounts, webhooks, agents
  const accountIds = new Set<string>()
  const webhookIds = new Set<string>()
  const agentIds = new Set<string>()
  const parsedMetaById = new Map<string, ChannelMessageMeta>()
  for (const r of rows) {
    const meta = safeJsonParse<ChannelMessageMeta>(r.meta_json, {})
    parsedMetaById.set(r.id, meta)
    if (r.sender_type === 'account' && r.sender_id) accountIds.add(r.sender_id)
    if (r.sender_type === 'agent' && r.sender_id) agentIds.add(r.sender_id)
    if (r.sender_type === 'system' && r.sender_id) agentIds.add(r.sender_id)
    if (r.sender_type === 'webhook' && r.sender_id && !meta.webhookName) webhookIds.add(r.sender_id)
    if (r.pinned_by) accountIds.add(r.pinned_by)
    if (meta.viaAgentId) agentIds.add(String(meta.viaAgentId).trim())
    if (r.reply_to_id) {
      const target = effectiveLookup.get(r.reply_to_id)
      if (target) {
        if (target.sender_type === 'account' && target.sender_id) accountIds.add(target.sender_id)
        if (target.sender_type === 'agent' && target.sender_id) agentIds.add(target.sender_id)
        if (target.sender_type === 'webhook' && target.sender_id) webhookIds.add(target.sender_id)
      }
    }
    for (const tr of threadRepliesByRoot.get(r.id) ?? []) {
      if (tr.sender_type === 'account' && tr.sender_id) accountIds.add(tr.sender_id)
      if (tr.sender_type === 'agent' && tr.sender_id) agentIds.add(tr.sender_id)
      if (tr.sender_type === 'webhook' && tr.sender_id) webhookIds.add(tr.sender_id)
    }
    for (const rr of reactionsByMsg.get(r.id) ?? []) {
      if (rr.account_id) accountIds.add(rr.account_id)
    }
  }

  const profiles = await ops.resolveAccountProfilesAsync(accountIds, workspaceId, sharedProfiles)
  const webhookNames = new Map<string, string>()
  if (webhookIds.size > 0) {
    const p = createSqlParams(dialect)
    const wRows = await queryNativeOrFallback<{ id: string; name: string }>(
      driver,
      `SELECT id, name FROM channel_webhooks WHERE id ${p.inList([...webhookIds], 'text')}`,
      p.params,
    )
    for (const wr of wRows) webhookNames.set(wr.id, wr.name)
  }
  const agentMetaMap = new Map<string, AgentMeta>()
  for (const aid of agentIds) {
    if (aid) agentMetaMap.set(aid, await ops.agentMetaAsync(aid))
  }

  const getLabel = (id: string) => profiles.get(id)?.name || (id === 'local' ? '本地用户' : id.slice(0, 8))
  const getAvatar = (id: string) => profiles.get(id)?.avatar
  const getAgent = (id: string): AgentMeta =>
    agentMetaMap.get(id) ?? { name: id, ownerAccountId: 'local', systemPrompt: '', model: '', projectName: '', projectPath: '' }
  const getWebhook = (id: string, fallback?: string) =>
    String(fallback ?? '').trim() || webhookNames.get(id) || 'Webhook'

  return rows.map((row) => {
    const meta = parsedMetaById.get(row.id) ?? {}
    let senderName = '系统'
    let senderAvatar: string | undefined
    let senderMascot: SessionMascot | undefined
    if (row.sender_type === 'agent') {
      const am = getAgent(row.sender_id)
      senderName = am.name
      senderMascot = am.mascot
    } else if (row.sender_type === 'account') {
      senderName = getLabel(row.sender_id)
      senderAvatar = getAvatar(row.sender_id)
    } else if (row.sender_type === 'webhook') {
      senderName = getWebhook(row.sender_id, meta.webhookName)
    } else if (row.sender_id) {
      const am = getAgent(row.sender_id)
      senderName = am.name
      senderMascot = am.mascot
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
          if (Number(tr.created_at) > lastReplyAt) lastReplyAt = Number(tr.created_at)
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
      seq: Number(row.seq),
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
      createdAt: Number(row.created_at),
    }
  })
}

export async function hydrateMessageAsync(
  ops: ChannelOpsContext,
  row: MessageRow,
  lookup?: Map<string, MessageRow>,
  workspaceId?: string,
  viewerAccountId = ops.access.currentActorIds().accountId,
): Promise<ChannelMessageView> {
  const [view] = await hydrateMessagesBatchAsync(ops, [row], lookup, workspaceId, viewerAccountId)
  return view!
}

export async function listMessagesPageForRowAsync(
  ops: ChannelOpsContext,
  ch: ChannelRow,
  viewerAccountId: string,
  limit = 100,
  beforeSeq?: number,
  sharedProfiles?: Map<string, ChannelProfile>,
): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 100))
  const fetchLimit = safeLimit + 1
  const driver = ops.wsDriver(ch.workspace_id)
  await ops.dbHandle.ensureReady(driver)
  const p = createSqlParams(driver.dialect)
  const rowsDesc =
    typeof beforeSeq === 'number' && Number.isFinite(beforeSeq) && beforeSeq > 0
      ? await queryNativeOrFallback<MessageRow>(
          driver,
          `SELECT * FROM channel_messages
           WHERE channel_id = ${p.add(ch.id)} AND thread_root_id = '' AND seq < ${p.add(Math.floor(beforeSeq))}
             AND (ephemeral_to = '' OR ephemeral_to = ${p.add(viewerAccountId)})
           ORDER BY seq DESC
           LIMIT ${p.add(fetchLimit)}`,
          p.params,
        )
      : await queryNativeOrFallback<MessageRow>(
          driver,
          `SELECT * FROM channel_messages
           WHERE channel_id = ${p.add(ch.id)} AND thread_root_id = ''
             AND (ephemeral_to = '' OR ephemeral_to = ${p.add(viewerAccountId)})
           ORDER BY seq DESC
           LIMIT ${p.add(fetchLimit)}`,
          p.params,
        )
  const hasMore = rowsDesc.length > safeLimit
  const pageRows = (hasMore ? rowsDesc.slice(0, safeLimit) : rowsDesc).reverse()
  const lookup = new Map(pageRows.map((r) => [r.id, r]))
  return {
    messages: await hydrateMessagesBatchAsync(ops, pageRows, lookup, ch.workspace_id, viewerAccountId, sharedProfiles),
    hasMore,
  }
}

export async function listMessagesPageAsync(
  ops: ChannelOpsContext,
  channelId: string,
  viewerAccountId = ops.access.currentActorIds().accountId,
  limit = 100,
  beforeSeq?: number,
): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
  const ch = await ops.requireChannelRowAsync(channelId, viewerAccountId)
  return listMessagesPageForRowAsync(ops, ch, viewerAccountId, limit, beforeSeq)
}

export async function listMessagesAroundAsync(
  ops: ChannelOpsContext,
  channelId: string,
  aroundMsgId: string,
  viewerAccountId = ops.access.currentActorIds().accountId,
  limit = 60,
): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
  const ch = await ops.requireChannelRowAsync(channelId, viewerAccountId)
  const driver = ops.wsDriver(ch.workspace_id)
  const pT = createSqlParams(driver.dialect)
  const target = await queryOneNativeOrFallback<MessageRow>(
    driver,
    `SELECT * FROM channel_messages WHERE id = ${pT.add(aroundMsgId)} AND channel_id = ${pT.add(channelId)}`,
    pT.params,
  )
  if (!target || (target.ephemeral_to && target.ephemeral_to !== viewerAccountId)) {
    return listMessagesPageForRowAsync(ops, ch, viewerAccountId, limit)
  }
  let anchorSeq = Number(target.seq)
  if (String(target.thread_root_id ?? '').trim()) {
    const pR = createSqlParams(driver.dialect)
    const root = await queryOneNativeOrFallback<{ seq?: number }>(
      driver,
      `SELECT seq FROM channel_messages WHERE id = ${pR.add(target.thread_root_id)} AND channel_id = ${pR.add(channelId)}`,
      pR.params,
    )
    if (root?.seq) anchorSeq = Number(root.seq)
  }
  const half = Math.max(10, Math.floor(Math.min(120, Math.max(20, limit)) / 2))
  const pBefore = createSqlParams(driver.dialect)
  const beforeDesc = await queryNativeOrFallback<MessageRow>(
    driver,
    `SELECT * FROM channel_messages
     WHERE channel_id = ${pBefore.add(channelId)} AND thread_root_id = '' AND seq <= ${pBefore.add(anchorSeq)}
       AND (ephemeral_to = '' OR ephemeral_to = ${pBefore.add(viewerAccountId)})
     ORDER BY seq DESC
     LIMIT ${pBefore.add(half + 1)}`,
    pBefore.params,
  )
  const hasMore = beforeDesc.length > half
  const beforeRows = (hasMore ? beforeDesc.slice(0, half) : beforeDesc).reverse()
  const pAfter = createSqlParams(driver.dialect)
  const afterRows = await queryNativeOrFallback<MessageRow>(
    driver,
    `SELECT * FROM channel_messages
     WHERE channel_id = ${pAfter.add(channelId)} AND thread_root_id = '' AND seq > ${pAfter.add(anchorSeq)}
       AND (ephemeral_to = '' OR ephemeral_to = ${pAfter.add(viewerAccountId)})
     ORDER BY seq ASC
     LIMIT ${pAfter.add(half)}`,
    pAfter.params,
  )
  const combined = [...beforeRows, ...afterRows]
  const lookup = new Map(combined.map((r) => [r.id, r]))
  return {
    messages: await hydrateMessagesBatchAsync(ops, combined, lookup, ch.workspace_id, viewerAccountId),
    hasMore,
  }
}

export async function listMessagesAsync(
  ops: ChannelOpsContext,
  channelId: string,
  viewerAccountId = ops.access.currentActorIds().accountId,
  limit = 100,
  beforeSeq?: number,
): Promise<ChannelMessageView[]> {
  return (await listMessagesPageAsync(ops, channelId, viewerAccountId, limit, beforeSeq)).messages
}
