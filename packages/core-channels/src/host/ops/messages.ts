import { getNoticesPort } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeBatchInsert,
  executeNativeOrFallback,
  greatestSql,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import { allocateRecordId } from '@biu/type-file-system'
import {
  normalizeChannelKind,
  normalizeForumPostStatus,
  normalizeForumTags,
  type ChannelAttachment,
  type ChannelMention,
  type ChannelMessageMeta,
  type ChannelMessageView,
  type ForumPostStatus,
} from '../../shared/channel-types.ts'
import { currentChannelRunContext } from '../channel-agent-runner.ts'
import {
  MAX_CHANNEL_HANDOFF_HOPS,
  deriveForumPostTitle,
  resolveMentionedAgents,
  safeJsonParse,
  type ChannelRow,
  type InsertMessageInput,
  type MessageRow,
} from '../channel-types.ts'
import type { ChannelOpsContext } from './context.ts'
import { hydrateMessageAsync } from './messages-hydration.ts'
import { broadcastChannelSummaryPerViewerAsync } from './summaries.ts'

export async function insertMessageAsync(
  ops: ChannelOpsContext,
  input: InsertMessageInput,
  workspaceId?: string,
): Promise<ChannelMessageView> {
  const driver = ops.wsDriver(workspaceId)
  const id = allocateRecordId()
  const now = Date.now()
  const threadRootId = String(input.threadRootId ?? '').trim()
  const mentions = input.mentions ?? []
  const mentionsJson = JSON.stringify(mentions)
  const attachmentsJson = JSON.stringify(input.attachments ?? [])
  const metaJson = JSON.stringify(input.meta ?? {})

  const { row, ch, unhiddenAccountIds } = await driver.transaction(async (tx) => {
    const pMax = createSqlParams(tx.dialect)
    const maxRow = await queryOneNativeOrFallback<{ max_seq?: number }>(
      tx,
      `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM channel_messages WHERE channel_id = ${pMax.add(input.channelId)}`,
      pMax.params,
    )
    const seq = Number(maxRow?.max_seq ?? 0) + 1
    const pIns = createSqlParams(tx.dialect)
    await executeNativeOrFallback(
      tx,
      `INSERT INTO channel_messages
        (id, channel_id, seq, sender_type, sender_id, reply_to_id, thread_root_id, text, mentions_json, attachments_json, trace_id, ephemeral_to, meta_json, created_at)
       VALUES (${pIns.add(id)}, ${pIns.add(input.channelId)}, ${pIns.add(seq)}, ${pIns.add(input.senderType)}, ${pIns.add(input.senderId)}, ${pIns.add(input.replyToId ?? '')}, ${pIns.add(threadRootId)}, ${pIns.add(input.text)}, ${pIns.add(mentionsJson)}, ${pIns.add(attachmentsJson)}, ${pIns.add(input.traceId ?? '')}, ${pIns.add(input.ephemeralTo ?? '')}, ${pIns.add(metaJson)}, ${pIns.add(now)})`,
      pIns.params,
    )

    let unhidden: string[] = []
    if (!input.ephemeralTo) {
      const pUpCh = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `UPDATE channels SET updated_at = ${pUpCh.add(now)} WHERE id = ${pUpCh.add(input.channelId)}`,
        pUpCh.params,
      )
      const pHid = createSqlParams(tx.dialect)
      const hiddenRows = await queryNativeOrFallback<{ member_id: string }>(
        tx,
        `SELECT member_id FROM channel_members
         WHERE channel_id = ${pHid.add(input.channelId)} AND member_type = 'account' AND hidden_at > 0`,
        pHid.params,
      )
      if (hiddenRows.length > 0) {
        unhidden = hiddenRows.map((r) => r.member_id)
        const pUnh = createSqlParams(tx.dialect)
        await executeNativeOrFallback(
          tx,
          `UPDATE channel_members SET hidden_at = 0
           WHERE channel_id = ${pUnh.add(input.channelId)} AND member_type = 'account' AND hidden_at > 0`,
          pUnh.params,
        )
      }
      if (input.senderType === 'account' && input.senderId && !threadRootId) {
        const pRead = createSqlParams(tx.dialect)
        const seqPh = pRead.add(seq)
        await executeNativeOrFallback(
          tx,
          `UPDATE channel_members
           SET last_read_seq = ${greatestSql(tx.dialect, 'last_read_seq', seqPh)}
           WHERE channel_id = ${pRead.add(input.channelId)} AND member_type = 'account' AND member_id = ${pRead.add(input.senderId)}`,
          pRead.params,
        )
      }
      if (threadRootId) {
        if (input.senderType === 'account' && input.senderId) {
          await ops.setThreadFollowStateAsync(tx, input.channelId, threadRootId, input.senderId, 'follow')
        }
        const pRoot = createSqlParams(tx.dialect)
        const rootAuthor = await queryOneNativeOrFallback<{ sender_type?: string; sender_id?: string }>(
          tx,
          `SELECT sender_type, sender_id FROM channel_messages WHERE id = ${pRoot.add(threadRootId)} AND channel_id = ${pRoot.add(input.channelId)}`,
          pRoot.params,
        )
        if (rootAuthor?.sender_type === 'account' && rootAuthor.sender_id) {
          await ops.setThreadFollowStateAsync(tx, input.channelId, threadRootId, rootAuthor.sender_id, 'follow', {
            onlyIfUnset: true,
          })
        }
        for (const m of mentions) {
          if (m.kind === 'account' && m.id) {
            await ops.setThreadFollowStateAsync(tx, input.channelId, threadRootId, m.id, 'follow')
          }
        }
      }
    }

    const pSelMsg = createSqlParams(tx.dialect)
    const insertedRow = (await queryOneNativeOrFallback<MessageRow>(
      tx,
      `SELECT * FROM channel_messages WHERE id = ${pSelMsg.add(id)}`,
      pSelMsg.params,
    ))!
    const pSelCh = createSqlParams(tx.dialect)
    const channelRow = await queryOneNativeOrFallback<ChannelRow>(
      tx,
      `SELECT * FROM channels WHERE id = ${pSelCh.add(input.channelId)}`,
      pSelCh.params,
    )
    return { row: insertedRow, ch: channelRow ?? undefined, unhiddenAccountIds: unhidden }
  })

  if (!input.ephemeralTo && threadRootId && ch && mentions.some((m) => m.kind === 'everyone')) {
    const hids = await ops.channelHumanAccountIdsAsync(ch.id, ch.workspace_id, ch.access_mode === 'workspace')
    const validHids = hids.filter(Boolean)
    if (validHids.length > 0) {
      await executeBatchInsert(driver, {
        table: 'channel_thread_follows',
        columns: ['channel_id', 'root_message_id', 'account_id', 'state', 'updated_at'],
        rows: validHids.map((hid) => [input.channelId, threadRootId, hid, 'follow', now]),
        onConflict: 'nothing',
      })
    }
  }

  const view = await hydrateMessageAsync(ops, row, undefined, ch?.workspace_id ?? workspaceId)
  if (ch) {
    if (input.ephemeralTo) {
      ops.access.broadcastToAccounts([input.ephemeralTo], ch.workspace_id, 'channel/message', { message: view })
    } else {
      await ops.broadcastToChannelAsync(input.channelId, ch.workspace_id, 'channel/message', { message: view })
      if (threadRootId) {
        const pR = createSqlParams(driver.dialect)
        const rootRow = await queryOneNativeOrFallback<MessageRow>(
          driver,
          `SELECT * FROM channel_messages WHERE id = ${pR.add(threadRootId)} AND channel_id = ${pR.add(input.channelId)}`,
          pR.params,
        )
        if (rootRow) {
          const rootView = await hydrateMessageAsync(ops, rootRow, undefined, ch.workspace_id)
          await ops.broadcastToChannelAsync(input.channelId, ch.workspace_id, 'channel/message-updated', { message: rootView })
        }
        await broadcastChannelSummaryPerViewerAsync(ops, ch)
      } else {
        if (unhiddenAccountIds.length > 0) {
          await broadcastChannelSummaryPerViewerAsync(ops, ch, unhiddenAccountIds)
        }
        if (input.senderType === 'account' || input.senderType === 'agent') {
          const actorForNaming = input.senderType === 'account' ? input.senderId : ch.created_by
          ops.callbacks.maybeScheduleAutoName(input.channelId, ch, actorForNaming)
        }
      }
    }
  }
  return view
}

export async function editMessageAsync(
  ops: ChannelOpsContext,
  channelId: string,
  messageId: string,
  text: string,
): Promise<ChannelMessageView> {
  const { accountId } = ops.access.currentActorIds()
  const ch = await ops.requireChannelRowAsync(channelId, accountId)
  const nextText = String(text ?? '').trim()
  if (!nextText) throw new Error('消息内容不能为空')
  const driver = ops.wsDriver(ch.workspace_id)
  const p1 = createSqlParams(driver.dialect)
  const row = await queryOneNativeOrFallback<MessageRow>(
    driver,
    `SELECT * FROM channel_messages WHERE id = ${p1.add(messageId)} AND channel_id = ${p1.add(channelId)}`,
    p1.params,
  )
  if (!row || row.ephemeral_to) throw new Error('未找到对应的消息')
  if (Number(row.deleted_at ?? 0) > 0) throw new Error('已撤回的消息无法编辑')
  if (row.sender_type !== 'account' || (accountId !== 'local' && row.sender_id !== accountId)) {
    throw new Error('permission denied: 仅消息发送者可编辑该消息')
  }
  const now = Date.now()
  const p2 = createSqlParams(driver.dialect)
  await executeNativeOrFallback(
    driver,
    `UPDATE channel_messages SET text = ${p2.add(nextText)}, edited_at = ${p2.add(now)} WHERE id = ${p2.add(messageId)}`,
    p2.params,
  )
  const p3 = createSqlParams(driver.dialect)
  const updatedRow = (await queryOneNativeOrFallback<MessageRow>(
    driver,
    `SELECT * FROM channel_messages WHERE id = ${p3.add(messageId)}`,
    p3.params,
  ))!
  const view = await hydrateMessageAsync(ops, updatedRow, undefined, ch.workspace_id)
  await ops.broadcastToChannelAsync(channelId, ch.workspace_id, 'channel/message-updated', { message: view })
  return view
}

export async function updateForumPostAsync(
  ops: ChannelOpsContext,
  channelId: string,
  messageId: string,
  patch: { text?: string; postTitle?: string; postTags?: string[]; postStatus?: ForumPostStatus },
): Promise<ChannelMessageView> {
  const { accountId } = ops.access.currentActorIds()
  const ch = await ops.requireChannelRowAsync(channelId, accountId)
  const driver = ops.wsDriver(ch.workspace_id)
  const p1 = createSqlParams(driver.dialect)
  const row = await queryOneNativeOrFallback<MessageRow>(
    driver,
    `SELECT * FROM channel_messages WHERE id = ${p1.add(messageId)} AND channel_id = ${p1.add(channelId)}`,
    p1.params,
  )
  if (!row || row.ephemeral_to) throw new Error('未找到对应的帖子')
  if (Number(row.deleted_at ?? 0) > 0) throw new Error('已撤回的帖子无法编辑')
  if (String(row.thread_root_id ?? '').trim()) throw new Error('仅论坛顶层帖子支持修改标题、标签或状态')
  const isSelf = row.sender_type === 'account' && (accountId === 'local' || row.sender_id === accountId)
  const isManager = await ops.canManageChannelAsync(ch, accountId)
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
  if (patch.postTags !== undefined) nextMeta.postTags = normalizeForumTags(patch.postTags, 5)
  if (patch.postStatus !== undefined) nextMeta.postStatus = normalizeForumPostStatus(patch.postStatus)
  const now = Date.now()
  const nextEditedAt = patch.text !== undefined ? now : Number(row.edited_at ?? 0)
  const p2 = createSqlParams(driver.dialect)
  await executeNativeOrFallback(
    driver,
    `UPDATE channel_messages SET text = ${p2.add(nextText)}, meta_json = ${p2.add(JSON.stringify(nextMeta))}, edited_at = ${p2.add(nextEditedAt)} WHERE id = ${p2.add(messageId)}`,
    p2.params,
  )
  const p3 = createSqlParams(driver.dialect)
  const updatedRow = (await queryOneNativeOrFallback<MessageRow>(
    driver,
    `SELECT * FROM channel_messages WHERE id = ${p3.add(messageId)}`,
    p3.params,
  ))!
  const view = await hydrateMessageAsync(ops, updatedRow, undefined, ch.workspace_id, accountId)
  await ops.broadcastToChannelAsync(channelId, ch.workspace_id, 'channel/message-updated', { message: view })
  await broadcastChannelSummaryPerViewerAsync(ops, ch)
  return view
}

export async function recallMessageAsync(
  ops: ChannelOpsContext,
  channelId: string,
  messageId: string,
): Promise<ChannelMessageView> {
  const { accountId } = ops.access.currentActorIds()
  const ch = await ops.requireChannelRowAsync(channelId, accountId)
  const driver = ops.wsDriver(ch.workspace_id)
  const p1 = createSqlParams(driver.dialect)
  const row = await queryOneNativeOrFallback<MessageRow>(
    driver,
    `SELECT * FROM channel_messages WHERE id = ${p1.add(messageId)} AND channel_id = ${p1.add(channelId)}`,
    p1.params,
  )
  if (!row || row.ephemeral_to) throw new Error('未找到对应的消息')
  const isSelf = row.sender_type === 'account' && (accountId === 'local' || row.sender_id === accountId)
  if (!isSelf && !(await ops.canManageChannelAsync(ch, accountId))) {
    throw new Error('permission denied: 仅发送者或群管理员可撤回该消息')
  }
  const now = Date.now()
  await driver.transaction(async (tx) => {
    const pu = createSqlParams(tx.dialect)
    await executeNativeOrFallback(
      tx,
      `UPDATE channel_messages SET text = '', attachments_json = '[]', pinned_at = 0, pinned_by = '', deleted_at = ${pu.add(now)} WHERE id = ${pu.add(messageId)}`,
      pu.params,
    )
    const pd1 = createSqlParams(tx.dialect)
    await executeNativeOrFallback(
      tx,
      `DELETE FROM channel_message_reactions WHERE message_id = ${pd1.add(messageId)}`,
      pd1.params,
    )
    const pd2 = createSqlParams(tx.dialect)
    await executeNativeOrFallback(
      tx,
      `DELETE FROM channel_saved_messages WHERE message_id = ${pd2.add(messageId)}`,
      pd2.params,
    )
  })
  const p3 = createSqlParams(driver.dialect)
  const updatedRow = (await queryOneNativeOrFallback<MessageRow>(
    driver,
    `SELECT * FROM channel_messages WHERE id = ${p3.add(messageId)}`,
    p3.params,
  ))!
  const view = await hydrateMessageAsync(ops, updatedRow, undefined, ch.workspace_id, accountId)
  await ops.broadcastToChannelAsync(channelId, ch.workspace_id, 'channel/message-updated', { message: view })
  const recalledThreadRootId = String(row.thread_root_id ?? '').trim()
  if (recalledThreadRootId) {
    const pR = createSqlParams(driver.dialect)
    const rootRow = await queryOneNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages WHERE id = ${pR.add(recalledThreadRootId)} AND channel_id = ${pR.add(channelId)}`,
      pR.params,
    )
    if (rootRow) {
      const rootView = await hydrateMessageAsync(ops, rootRow, undefined, ch.workspace_id)
      await ops.broadcastToChannelAsync(channelId, ch.workspace_id, 'channel/message-updated', { message: rootView })
    }
  }
  await broadcastChannelSummaryPerViewerAsync(ops, ch)
  return view
}

export async function notifyMentionedHumansAsync(
  ops: ChannelOpsContext,
  channel: ChannelRow,
  message: ChannelMessageView,
  mentions: ChannelMention[],
  channelHumans: Array<{ id: string; name: string }>,
): Promise<void> {
  if (mentions.length === 0) return
  const notices = getNoticesPort(ops.access.ctx) as
    | (ReturnType<typeof getNoticesPort> & { pushAsync?: (input: Record<string, unknown>) => Promise<unknown> })
    | undefined
  if (!notices?.push && !notices?.pushAsync) return
  const targetIds = new Set<string>()
  for (const m of mentions) {
    if (m.kind === 'account' && m.id && m.id !== message.senderId) {
      targetIds.add(m.id)
    } else if (m.kind === 'everyone') {
      const allHumans =
        channel.access_mode === 'workspace'
          ? await ops.channelHumanAccountIdsAsync(channel.id, channel.workspace_id, true)
          : channelHumans.map((h) => h.id)
      for (const hid of allHumans) {
        if (hid && hid !== message.senderId) targetIds.add(hid)
      }
    }
  }
  if (targetIds.size === 0) return
  const preview = message.text.replace(/\s+/g, ' ').trim().slice(0, 140) || '在群聊中提及了你'
  const href = message.threadRootId
    ? `/channels/${encodeURIComponent(channel.id)}?thread=${encodeURIComponent(message.threadRootId)}&msg=${encodeURIComponent(message.id)}`
    : `/channels/${encodeURIComponent(channel.id)}?msg=${encodeURIComponent(message.id)}`
  for (const targetAccountId of targetIds) {
    if (!targetAccountId || targetAccountId === 'local') continue
    const payload = {
      kind: 'channel' as const,
      sourceKey: `channel-mention:${channel.id}`,
      title: `${message.senderName} 在 #${channel.name} @了你`,
      body: preview,
      href,
      accountId: targetAccountId,
      workspaceId: channel.workspace_id,
    }
    try {
      if (typeof notices.pushAsync === 'function') await notices.pushAsync(payload)
      else await notices.push?.(payload)
    } catch {
      /* ignore */
    }
  }
}

export async function notifyTypingAsync(ops: ChannelOpsContext, channelId: string): Promise<{ ok: true }> {
  const { accountId } = ops.access.currentActorIds()
  const row = await ops.requireChannelRowAsync(channelId, accountId)
  const others = (await ops.channelHumanAccountIdsAsync(channelId, row.workspace_id, row.access_mode === 'workspace')).filter(
    (id) => id !== accountId,
  )
  if (others.length === 0) return { ok: true }
  if (ops.callbacks.shouldEmitTyping && !ops.callbacks.shouldEmitTyping(channelId, accountId, others.length + 1)) {
    return { ok: true }
  }
  const accountName = await ops.accountLabelAsync(accountId, row.workspace_id)
  ops.access.broadcastToAccounts(others, row.workspace_id, 'channel/typing', {
    channelId,
    accountId,
    accountName,
    ts: Date.now(),
  })
  return { ok: true }
}

export async function sendMessageAsync(
  ops: ChannelOpsContext,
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
  const { accountId } = ops.access.currentActorIds()
  const channel = await ops.requireChannelRowAsync(channelId, accountId)
  if (await ops.isReadOnlyWorkspaceAccountAsync(accountId, channel.workspace_id)) {
    throw new Error('permission denied: 只读成员或访客无权在聊天中发言')
  }
  const channelKind = normalizeChannelKind(channel.kind)
  const text = String(input.text ?? '').trim()
  let threadRootId = String(input.threadRootId ?? '').trim()
  const driver = ops.wsDriver(channel.workspace_id)
  if (threadRootId) {
    const pR = createSqlParams(driver.dialect)
    const rootRow = await queryOneNativeOrFallback<{
      id?: string
      thread_root_id?: string
      ephemeral_to?: string
      meta_json?: string
    }>(
      driver,
      `SELECT id, thread_root_id, ephemeral_to, meta_json FROM channel_messages WHERE id = ${pR.add(threadRootId)} AND channel_id = ${pR.add(channelId)}`,
      pR.params,
    )
    if (!rootRow || rootRow.ephemeral_to) throw new Error('未找到对应的话题根消息')
    threadRootId = rootRow.thread_root_id?.trim() || rootRow.id!
    if (channelKind === 'forum') {
      const canonicalRoot =
        threadRootId === rootRow.id
          ? rootRow
          : await (() => {
              const pC = createSqlParams(driver.dialect)
              return queryOneNativeOrFallback<{ meta_json?: string }>(
                driver,
                `SELECT meta_json FROM channel_messages WHERE id = ${pC.add(threadRootId)} AND channel_id = ${pC.add(channelId)}`,
                pC.params,
              )
            })()
      const rootMeta = safeJsonParse<ChannelMessageMeta>(canonicalRoot?.meta_json, {})
      if (rootMeta.postStatus === 'closed') throw new Error('该帖子已关闭，重新打开后可继续回复')
    }
  } else if (channelKind === 'announcement' && !(await ops.canManageChannelAsync(channel, accountId))) {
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

  if (channel.access_mode === 'workspace' && !(await ops.isChannelMemberAsync(channelId, accountId, channel.workspace_id))) {
    const pi = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at)
       VALUES (${pi.add(channelId)}, 'account', ${pi.add(accountId)}, 'member', ${pi.add(accountId)}, ${pi.add(Date.now())})
       ON CONFLICT DO NOTHING`,
      pi.params,
    )
  }

  const allMembers = await ops.listMembersAsync(channelId, accountId, channel.workspace_id)
  const channelAgents = allMembers.filter((m) => m.memberType === 'agent').map((m) => ({ id: m.memberId, name: m.name }))
  const channelHumans = allMembers.filter((m) => m.memberType === 'account').map((m) => ({ id: m.memberId, name: m.name }))
  const { agentIds, mentions } = resolveMentionedAgents(text, input.mentions ?? [], channelAgents, channelHumans)

  const viaAgentId = String(input.viaAgentId ?? '').trim()
  const viaMeta = viaAgentId ? await ops.agentMetaAsync(viaAgentId) : null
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

  const message = await insertMessageAsync(
    ops,
    {
      channelId,
      senderType: 'account',
      senderId: accountId,
      replyToId: input.replyToId ?? '',
      threadRootId,
      text,
      mentions,
      attachments,
      ...(Object.keys(messageMeta).length > 0 ? { meta: messageMeta } : {}),
    },
    channel.workspace_id,
  )

  await notifyMentionedHumansAsync(ops, channel, message, mentions, channelHumans)

  const activeRun = currentChannelRunContext()
  const nextHopCount = activeRun ? activeRun.hopCount + 1 : 0
  const nextVisited = activeRun ? new Set([...activeRun.visitedAgents, activeRun.agentId]) : new Set<string>()
  const triggeredRunIds: string[] = []
  if (!input.suppressAgentTrigger && nextHopCount <= MAX_CHANNEL_HANDOFF_HOPS) {
    const effectiveThreadRootId = threadRootId || (channelKind === 'forum' ? message.id : '')
    for (const agentId of agentIds) {
      if (viaAgentId && agentId === viaAgentId) continue
      if (nextVisited.has(agentId)) continue
      const runId = await ops.runner.enqueueAgentRunAsync({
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

export async function updateApprovalMessageStatusAsync(
  ops: ChannelOpsContext,
  channelId: string,
  approvalId: string,
  status: 'allowed' | 'denied',
  targetAccountId: string,
  workspaceId?: string,
): Promise<void> {
  const driver = ops.wsDriver(workspaceId)
  const p = createSqlParams(driver.dialect)
  const rows = await queryNativeOrFallback<MessageRow>(
    driver,
    `SELECT * FROM channel_messages WHERE channel_id = ${p.add(channelId)} AND ephemeral_to != '' ORDER BY seq DESC LIMIT 30`,
    p.params,
  )
  for (const row of rows) {
    const meta = safeJsonParse<ChannelMessageMeta>(row.meta_json, {})
    if (meta.kind === 'approval' && meta.approvalId === approvalId) {
      meta.status = status
      const nextMetaJson = JSON.stringify(meta)
      const pu = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE channel_messages SET meta_json = ${pu.add(nextMetaJson)} WHERE id = ${pu.add(row.id)}`,
        pu.params,
      )
      const pCh = createSqlParams(driver.dialect)
      const ch = await queryOneNativeOrFallback<ChannelRow>(
        driver,
        `SELECT * FROM channels WHERE id = ${pCh.add(channelId)}`,
        pCh.params,
      )
      const updated = await hydrateMessageAsync(ops, { ...row, meta_json: nextMetaJson }, undefined, ch?.workspace_id ?? workspaceId)
      if (ch) {
        ops.access.broadcastToAccounts([targetAccountId || row.ephemeral_to], ch.workspace_id, 'channel/message-updated', {
          message: updated,
        })
      }
      break
    }
  }
}
