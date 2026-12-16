import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import type {
  ChannelMessageView,
  ChannelReactionSummary,
  ChannelThreadPayload,
} from '../../shared/channel-types.ts'
import type { MessageRow } from '../channel-types.ts'
import { groupReactionRows, type ChannelOpsContext } from './context.ts'
import { hydrateMessageAsync, hydrateMessagesBatchAsync } from './messages-hydration.ts'
import { toSummaryAsync } from './summaries.ts'

export async function getThreadAsync(
  ops: ChannelOpsContext,
  channelId: string,
  rootMsgId: string,
): Promise<ChannelThreadPayload> {
  const { accountId } = ops.access.currentActorIds()
  const ch = await ops.requireChannelRowAsync(channelId, accountId)
  const driver = ops.wsDriver(ch.workspace_id)
  const p1 = createSqlParams(driver.dialect)
  const root = await queryOneNativeOrFallback<MessageRow>(
    driver,
    `SELECT * FROM channel_messages WHERE id = ${p1.add(rootMsgId)} AND channel_id = ${p1.add(channelId)}`,
    p1.params,
  )
  if (!root || (root.ephemeral_to && root.ephemeral_to !== accountId)) {
    throw new Error('未找到对应的话题根消息')
  }
  const p2 = createSqlParams(driver.dialect)
  const replies = await queryNativeOrFallback<MessageRow>(
    driver,
    `SELECT * FROM channel_messages
     WHERE channel_id = ${p2.add(channelId)} AND thread_root_id = ${p2.add(rootMsgId)}
       AND (ephemeral_to = '' OR ephemeral_to = ${p2.add(accountId)})
     ORDER BY seq ASC
     LIMIT 300`,
    p2.params,
  )
  const all = [root, ...replies]
  const lookup = new Map(all.map((r) => [r.id, r]))
  const hydrated = await hydrateMessagesBatchAsync(ops, all, lookup, ch.workspace_id, accountId)
  const following = await ops.isFollowingThreadAsync(channelId, rootMsgId, accountId, ch.workspace_id)
  return {
    channelId,
    root: hydrated[0]!,
    replies: hydrated.slice(1),
    following,
  }
}

export async function setThreadFollowAsync(
  ops: ChannelOpsContext,
  channelId: string,
  rootMsgId: string,
  follow: boolean,
): Promise<{ ok: true; channelId: string; rootMessageId: string; following: boolean }> {
  const { accountId } = ops.access.currentActorIds()
  const ch = await ops.requireChannelRowAsync(channelId, accountId)
  const driver = ops.wsDriver(ch.workspace_id)
  const p = createSqlParams(driver.dialect)
  const root = await queryOneNativeOrFallback<{ id?: string; ephemeral_to?: string }>(
    driver,
    `SELECT id, ephemeral_to FROM channel_messages WHERE id = ${p.add(rootMsgId)} AND channel_id = ${p.add(channelId)}`,
    p.params,
  )
  if (!root || root.ephemeral_to) throw new Error('未找到对应的话题根消息')
  await ops.setThreadFollowStateAsync(driver, channelId, rootMsgId, accountId, follow ? 'follow' : 'mute')
  const summary = await toSummaryAsync(ops, ch, accountId)
  ops.access.broadcastToAccounts([accountId], ch.workspace_id, 'channel/updated', { channel: summary })
  return { ok: true, channelId, rootMessageId: rootMsgId, following: follow }
}

export async function toggleReactionAsync(
  ops: ChannelOpsContext,
  channelId: string,
  messageId: string,
  emoji: string,
): Promise<{ channelId: string; messageId: string; reactions: ChannelReactionSummary[] }> {
  const { accountId } = ops.access.currentActorIds()
  const ch = await ops.requireChannelRowAsync(channelId, accountId)
  const cleanEmoji = String(emoji ?? '').trim().slice(0, 16)
  if (!cleanEmoji) throw new Error('表情不能为空')
  const driver = ops.wsDriver(ch.workspace_id)
  const p1 = createSqlParams(driver.dialect)
  const msg = await queryOneNativeOrFallback<{ id?: string; ephemeral_to?: string; deleted_at?: number }>(
    driver,
    `SELECT id, ephemeral_to, deleted_at FROM channel_messages WHERE id = ${p1.add(messageId)} AND channel_id = ${p1.add(channelId)}`,
    p1.params,
  )
  if (!msg || msg.ephemeral_to || Number(msg.deleted_at ?? 0) > 0) throw new Error('无法对该消息添加表情回应')
  const p2 = createSqlParams(driver.dialect)
  const existing = await queryOneNativeOrFallback<{ ok?: number }>(
    driver,
    `SELECT 1 AS ok FROM channel_message_reactions WHERE message_id = ${p2.add(messageId)} AND account_id = ${p2.add(accountId)} AND emoji = ${p2.add(cleanEmoji)}`,
    p2.params,
  )
  if (existing) {
    const pd = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `DELETE FROM channel_message_reactions WHERE message_id = ${pd.add(messageId)} AND account_id = ${pd.add(accountId)} AND emoji = ${pd.add(cleanEmoji)}`,
      pd.params,
    )
  } else {
    const pi = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO channel_message_reactions (channel_id, message_id, account_id, emoji, created_at)
       VALUES (${pi.add(channelId)}, ${pi.add(messageId)}, ${pi.add(accountId)}, ${pi.add(cleanEmoji)}, ${pi.add(Date.now())})
       ON CONFLICT DO NOTHING`,
      pi.params,
    )
  }
  const pr = createSqlParams(driver.dialect)
  const rRows = await queryNativeOrFallback<{ emoji: string; account_id: string }>(
    driver,
    `SELECT emoji, account_id FROM channel_message_reactions WHERE message_id = ${pr.add(messageId)} ORDER BY created_at ASC`,
    pr.params,
  )
  const profiles = await ops.resolveAccountProfilesAsync(rRows.map((r) => r.account_id), ch.workspace_id)
  const reactions = groupReactionRows(
    rRows,
    accountId,
    (id) => profiles.get(id)?.name || (id === 'local' ? '本地用户' : id.slice(0, 8)),
  )
  await ops.broadcastToChannelAsync(channelId, ch.workspace_id, 'channel/reactions', {
    channelId,
    messageId,
    reactions,
  })
  return { channelId, messageId, reactions }
}

export async function togglePinMessageAsync(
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
  if (!row || row.ephemeral_to || Number(row.deleted_at ?? 0) > 0) throw new Error('未找到可置顶的消息')
  const isPinned = Number(row.pinned_at ?? 0) > 0
  if (isPinned) {
    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_messages SET pinned_at = 0, pinned_by = '' WHERE id = ${pu.add(messageId)}`,
      pu.params,
    )
  } else {
    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_messages SET pinned_at = ${pu.add(Date.now())}, pinned_by = ${pu.add(accountId)} WHERE id = ${pu.add(messageId)}`,
      pu.params,
    )
  }
  const p3 = createSqlParams(driver.dialect)
  const updatedRow = (await queryOneNativeOrFallback<MessageRow>(
    driver,
    `SELECT * FROM channel_messages WHERE id = ${p3.add(messageId)}`,
    p3.params,
  ))!
  const view = await hydrateMessageAsync(ops, updatedRow, undefined, ch.workspace_id, accountId)
  await ops.broadcastToChannelAsync(channelId, ch.workspace_id, 'channel/message-updated', { message: view })
  return view
}

export async function listPinnedMessagesAsync(
  ops: ChannelOpsContext,
  channelId: string,
): Promise<ChannelMessageView[]> {
  const { accountId } = ops.access.currentActorIds()
  const ch = await ops.requireChannelRowAsync(channelId, accountId)
  const driver = ops.wsDriver(ch.workspace_id)
  const p = createSqlParams(driver.dialect)
  const rows = await queryNativeOrFallback<MessageRow>(
    driver,
    `SELECT * FROM channel_messages
     WHERE channel_id = ${p.add(channelId)} AND ephemeral_to = '' AND deleted_at = 0 AND pinned_at > 0
     ORDER BY pinned_at DESC LIMIT 50`,
    p.params,
  )
  return hydrateMessagesBatchAsync(ops, rows, undefined, ch.workspace_id, accountId)
}

export async function toggleSaveMessageAsync(
  ops: ChannelOpsContext,
  channelId: string,
  messageId: string,
): Promise<{ ok: true; saved: boolean; messageId: string }> {
  const { accountId } = ops.access.currentActorIds()
  const ch = await ops.requireChannelRowAsync(channelId, accountId)
  const driver = ops.wsDriver(ch.workspace_id)
  const p1 = createSqlParams(driver.dialect)
  const msg = await queryOneNativeOrFallback<{ id?: string; ephemeral_to?: string; deleted_at?: number }>(
    driver,
    `SELECT id, ephemeral_to, deleted_at FROM channel_messages WHERE id = ${p1.add(messageId)} AND channel_id = ${p1.add(channelId)}`,
    p1.params,
  )
  if (!msg || msg.ephemeral_to || Number(msg.deleted_at ?? 0) > 0) throw new Error('未找到可收藏的消息')
  const p2 = createSqlParams(driver.dialect)
  const existing = await queryOneNativeOrFallback<{ ok?: number }>(
    driver,
    `SELECT 1 AS ok FROM channel_saved_messages WHERE account_id = ${p2.add(accountId)} AND message_id = ${p2.add(messageId)}`,
    p2.params,
  )
  if (existing) {
    const pd = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `DELETE FROM channel_saved_messages WHERE account_id = ${pd.add(accountId)} AND message_id = ${pd.add(messageId)}`,
      pd.params,
    )
    return { ok: true, saved: false, messageId }
  }
  const pi = createSqlParams(driver.dialect)
  await executeNativeOrFallback(
    driver,
    `INSERT INTO channel_saved_messages (account_id, channel_id, message_id, created_at)
     VALUES (${pi.add(accountId)}, ${pi.add(channelId)}, ${pi.add(messageId)}, ${pi.add(Date.now())})
     ON CONFLICT DO NOTHING`,
    pi.params,
  )
  return { ok: true, saved: true, messageId }
}
