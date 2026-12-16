import { createSqlParams, queryNativeOrFallback } from '@biu/host-storage/sql-portable'
import {
  normalizeChannelKind,
  type ChannelSavedMessageView,
  type ChannelSearchHit,
} from '../../shared/channel-types.ts'
import { hasChannelMessagesFtsAsync, invalidateChannelMessagesFtsCache } from '../channel-db.ts'
import { buildChannelFtsMatchQuery, type ChannelRow, type MessageRow } from '../channel-types.ts'
import type { ChannelOpsContext } from './context.ts'
import { hydrateMessagesBatchAsync } from './messages-hydration.ts'

async function resolveChannelDisplayNamesAsync(
  ops: ChannelOpsContext,
  channels: Iterable<ChannelRow>,
  viewerAccountId: string,
  workspaceId?: string,
): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  const dmChannels: ChannelRow[] = []
  for (const ch of channels) {
    if (normalizeChannelKind(ch.kind) === 'dm') dmChannels.push(ch)
    else names.set(ch.id, ch.name)
  }
  if (dmChannels.length > 0) {
    const driver = ops.wsDriver(workspaceId ?? dmChannels[0]!.workspace_id)
    const dmIds = dmChannels.map((c) => c.id)
    const p = createSqlParams(driver.dialect)
    const memberRows = await queryNativeOrFallback<{ channel_id: string; member_id: string }>(
      driver,
      `SELECT channel_id, member_id FROM channel_members
       WHERE channel_id ${p.inList(dmIds, 'text')} AND member_type = 'account'
       ORDER BY added_at ASC, member_type ASC, member_id ASC`,
      p.params,
    )
    const membersByCh = new Map<string, string[]>()
    for (const mr of memberRows) {
      let list = membersByCh.get(mr.channel_id)
      if (!list) {
        list = []
        membersByCh.set(mr.channel_id, list)
      }
      list.push(mr.member_id)
    }
    const peerIds: string[] = []
    for (const ch of dmChannels) {
      const dmHumans = membersByCh.get(ch.id) ?? []
      const peerId = dmHumans.find((id) => id !== viewerAccountId) ?? dmHumans[0]
      if (peerId) peerIds.push(peerId)
    }
    const profiles = await ops.resolveAccountProfilesAsync(peerIds, workspaceId ?? dmChannels[0]!.workspace_id)
    for (const ch of dmChannels) {
      const dmHumans = membersByCh.get(ch.id) ?? []
      const peerId = dmHumans.find((id) => id !== viewerAccountId) ?? dmHumans[0]
      names.set(ch.id, peerId ? profiles.get(peerId)?.name || peerId.slice(0, 8) : ch.name)
    }
  }
  return names
}

export async function listSavedMessagesAsync(ops: ChannelOpsContext): Promise<ChannelSavedMessageView[]> {
  const { accountId, workspaceId } = await ops.access.currentActorIdsAsync()
  const driver = ops.wsDriver(workspaceId)
  const p1 = createSqlParams(driver.dialect)
  const rows = await queryNativeOrFallback<MessageRow & { saved_at: number }>(
    driver,
    `SELECT s.channel_id, s.created_at AS saved_at, m.*
     FROM channel_saved_messages s
     JOIN channel_messages m ON m.id = s.message_id
     JOIN channels c ON c.id = s.channel_id
     WHERE s.account_id = ${p1.add(accountId)} AND c.workspace_id = ${p1.add(workspaceId)} AND m.deleted_at = 0 AND m.ephemeral_to = ''
     ORDER BY s.created_at DESC
     LIMIT 100`,
    p1.params,
  )
  if (rows.length === 0) return []
  const uniqueChannelIds = [...new Set(rows.map((r) => r.channel_id))]
  const p2 = createSqlParams(driver.dialect)
  const channelRows = await queryNativeOrFallback<ChannelRow>(
    driver,
    `SELECT * FROM channels WHERE id ${p2.inList(uniqueChannelIds, 'text')}`,
    p2.params,
  )
  const readableChannels = new Map<string, ChannelRow>()
  for (const ch of channelRows) {
    if (await ops.canReadChannelAsync(ch, accountId)) readableChannels.set(ch.id, ch)
  }
  if (readableChannels.size === 0) return []
  const visibleRows = rows.filter((r) => readableChannels.has(r.channel_id))
  if (visibleRows.length === 0) return []
  const effectiveWorkspaceId = workspaceId || [...readableChannels.values()][0]?.workspace_id || undefined
  const channelNames = await resolveChannelDisplayNamesAsync(ops, readableChannels.values(), accountId, effectiveWorkspaceId)
  const hydrated = await hydrateMessagesBatchAsync(ops, visibleRows, undefined, effectiveWorkspaceId, accountId)
  return visibleRows.map((r, idx) => ({
    channelId: r.channel_id,
    channelName: channelNames.get(r.channel_id) ?? '',
    savedAt: Number(r.saved_at),
    message: hydrated[idx]!,
  }))
}

export async function searchMessagesAsync(
  ops: ChannelOpsContext,
  opts: {
    q: string
    channelId?: string
    senderId?: string
    limit?: number
  },
): Promise<ChannelSearchHit[]> {
  const { accountId, workspaceId } = await ops.access.currentActorIdsAsync()
  const q = String(opts.q ?? '').trim().slice(0, 200)
  if (!q) return []
  const safeLimit = Math.min(50, Math.max(1, Number(opts.limit ?? 20)))
  const driver = ops.wsDriver(workspaceId)
  let readableChannels: ChannelRow[]
  if (opts.channelId) {
    readableChannels = [await ops.requireChannelRowAsync(opts.channelId, accountId, workspaceId)]
  } else {
    const pCh = createSqlParams(driver.dialect)
    const all = await queryNativeOrFallback<ChannelRow>(
      driver,
      `SELECT * FROM channels WHERE workspace_id = ${pCh.add(workspaceId)}`,
      pCh.params,
    )
    readableChannels = []
    for (const c of all) {
      if (await ops.canReadChannelAsync(c, accountId)) readableChannels.push(c)
    }
  }
  if (readableChannels.length === 0) return []
  const rowById = new Map<string, ChannelRow>(readableChannels.map((c) => [c.id, c]))
  const channelIds = readableChannels.map((c) => c.id)
  const trimmedSenderId = opts.senderId?.trim() || ''

  let rows: MessageRow[] | null = null
  if (driver.dialect === 'sqlite') {
    await ops.dbHandle.ensureReady(driver)
    const ftsQuery = buildChannelFtsMatchQuery(q)
    if (ftsQuery && (await hasChannelMessagesFtsAsync(driver))) {
      try {
        const pf = createSqlParams('sqlite')
        const ftsIn = pf.inList(channelIds, 'text')
        const matchPh = pf.add(ftsQuery)
        const ftsSenderClause = trimmedSenderId ? ` AND m.sender_id = ${pf.add(trimmedSenderId)}` : ''
        const ftsLim = pf.add(safeLimit)
        rows = await queryNativeOrFallback<MessageRow>(
          driver,
          `SELECT m.* FROM channel_messages_fts f
           JOIN channel_messages m ON m.rowid = f.rowid
           WHERE m.channel_id ${ftsIn}
             AND m.ephemeral_to = ''
             AND m.deleted_at = 0
             AND channel_messages_fts MATCH ${matchPh}
             ${ftsSenderClause}
           ORDER BY m.created_at DESC, m.seq DESC
           LIMIT ${ftsLim}`,
          pf.params,
        )
      } catch {
        invalidateChannelMessagesFtsCache(driver)
        rows = null
      }
    }
  }

  if (!rows) {
    const pattern = `%${q.toLowerCase().replace(/[%_\\]/g, '\\$&')}%`
    const p = createSqlParams(driver.dialect)
    const inClause = p.inList(channelIds, 'text')
    const pat1 = p.add(pattern)
    const pat2 = p.add(pattern)
    const senderClause = trimmedSenderId ? ` AND m.sender_id = ${p.add(trimmedSenderId)}` : ''
    const limPh = p.add(safeLimit)

    rows = await queryNativeOrFallback<MessageRow>(
      driver,
      `SELECT m.* FROM channel_messages m
       WHERE m.channel_id ${inClause}
         AND m.ephemeral_to = ''
         AND m.deleted_at = 0
         AND (
           lower(m.text) LIKE ${pat1} ESCAPE '\\'
           OR (m.attachments_json != '' AND m.attachments_json != '[]' AND lower(m.attachments_json) LIKE ${pat2} ESCAPE '\\')
         )
         ${senderClause}
       ORDER BY m.created_at DESC, m.seq DESC
       LIMIT ${limPh}`,
      p.params,
    )
  }
  if (rows.length === 0) return []
  const visibleRows = rows.filter((r) => rowById.has(r.channel_id))
  if (visibleRows.length === 0) return []
  const matchedChannels = [...new Set(visibleRows.map((r) => r.channel_id))]
    .map((id) => rowById.get(id))
    .filter((ch): ch is ChannelRow => Boolean(ch))
  const effectiveWorkspaceId = workspaceId || matchedChannels[0]?.workspace_id || undefined
  const channelNames = await resolveChannelDisplayNamesAsync(ops, matchedChannels, accountId, effectiveWorkspaceId)
  const hydrated = await hydrateMessagesBatchAsync(ops, visibleRows, undefined, effectiveWorkspaceId, accountId)
  return visibleRows.map((r, idx) => {
    const ch = rowById.get(r.channel_id)
    const view = hydrated[idx]!
    return {
      id: view.id,
      channelId: view.channelId,
      channelName: channelNames.get(r.channel_id) ?? ch?.name ?? '',
      channelKind: normalizeChannelKind(ch?.kind),
      seq: view.seq,
      senderType: view.senderType,
      senderId: view.senderId,
      senderName: view.senderName,
      ...(view.senderAvatar ? { senderAvatar: view.senderAvatar } : {}),
      ...(view.senderMascot ? { senderMascot: view.senderMascot } : {}),
      ...(view.threadRootId ? { threadRootId: view.threadRootId } : {}),
      text: view.text,
      ...(view.attachments?.length ? { attachments: view.attachments } : {}),
      createdAt: view.createdAt,
    }
  })
}
