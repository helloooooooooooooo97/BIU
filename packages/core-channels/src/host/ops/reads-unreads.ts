import { getNoticesPort } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeNativeOrFallback,
  greatestSql,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import type { ChannelOpsContext } from './context.ts'

export async function markReadAsync(
  ops: ChannelOpsContext,
  channelId: string,
  upToSeq?: number,
): Promise<{ ok: true; channelId: string; lastReadSeq: number }> {
  const { accountId } = ops.access.currentActorIds()
  const row = await ops.requireChannelRowAsync(channelId, accountId)
  const driver = ops.wsDriver(row.workspace_id)
  const pMax = createSqlParams(driver.dialect)
  const maxRow = await queryOneNativeOrFallback<{ max_seq?: number }>(
    driver,
    `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM channel_messages WHERE channel_id = ${pMax.add(channelId)} AND ephemeral_to = ''`,
    pMax.params,
  )
  const maxSeq = Number(maxRow?.max_seq ?? 0)
  const targetSeq =
    typeof upToSeq === 'number' && Number.isFinite(upToSeq) && upToSeq > 0
      ? Math.min(maxSeq, Math.floor(upToSeq))
      : maxSeq
  const existingMember = await ops.isChannelMemberAsync(channelId, accountId, row.workspace_id)
  const prevSeq = existingMember ? Number(existingMember.last_read_seq ?? 0) : 0
  let finalSeq = prevSeq
  if (!existingMember) {
    const pIns = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO channel_members (channel_id, member_type, member_id, role, last_read_seq, added_by, added_at)
       VALUES (${pIns.add(channelId)}, 'account', ${pIns.add(accountId)}, 'member', ${pIns.add(targetSeq)}, ${pIns.add(accountId)}, ${pIns.add(Date.now())})
       ON CONFLICT DO NOTHING`,
      pIns.params,
    )
    const pSel = createSqlParams(driver.dialect)
    const updatedRow = await queryOneNativeOrFallback<{ last_read_seq?: number }>(
      driver,
      `SELECT last_read_seq FROM channel_members WHERE channel_id = ${pSel.add(channelId)} AND member_type = 'account' AND member_id = ${pSel.add(accountId)}`,
      pSel.params,
    )
    finalSeq = Number(updatedRow?.last_read_seq ?? targetSeq)
  } else if (targetSeq > prevSeq) {
    const pUp = createSqlParams(driver.dialect)
    const seqPh = pUp.add(targetSeq)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_members
       SET last_read_seq = ${greatestSql(driver.dialect, 'last_read_seq', seqPh)}
       WHERE channel_id = ${pUp.add(channelId)} AND member_type = 'account' AND member_id = ${pUp.add(accountId)}`,
      pUp.params,
    )
    const pSel = createSqlParams(driver.dialect)
    const updatedRow = await queryOneNativeOrFallback<{ last_read_seq?: number }>(
      driver,
      `SELECT last_read_seq FROM channel_members WHERE channel_id = ${pSel.add(channelId)} AND member_type = 'account' AND member_id = ${pSel.add(accountId)}`,
      pSel.params,
    )
    finalSeq = Number(updatedRow?.last_read_seq ?? targetSeq)
  }
  const notices = getNoticesPort(ops.access.ctx) as
    | (ReturnType<typeof getNoticesPort> & { markSourceReadAsync?: (key: string) => Promise<unknown> })
    | undefined
  try {
    if (typeof notices?.markSourceReadAsync === 'function') {
      await notices.markSourceReadAsync(`channel-mention:${channelId}`)
    } else {
      await notices?.markSourceRead?.(`channel-mention:${channelId}`)
    }
  } catch {
    /* ignore */
  }
  ops.access.broadcastToAccounts([accountId], row.workspace_id, 'channel/read', {
    channelId,
    lastReadSeq: finalSeq,
  })
  if (finalSeq > 0 && (!existingMember || finalSeq > prevSeq)) {
    const readerAvatar = await ops.accountAvatarAsync(accountId, row.workspace_id)
    const readerName = await ops.accountLabelAsync(accountId, row.workspace_id)
    const audience = await ops.channelHumanAccountIdsAsync(channelId, row.workspace_id, row.access_mode === 'workspace')
    if (audience.length > 0) {
      if (ops.callbacks.emitMemberRead) {
        ops.callbacks.emitMemberRead(channelId, row.workspace_id, audience, {
          accountId,
          lastReadSeq: finalSeq,
          name: readerName,
          ...(readerAvatar ? { avatar: readerAvatar } : {}),
        })
      } else {
        ops.access.broadcastToAccounts(audience, row.workspace_id, 'channel/member-read', {
          channelId,
          accountId,
          lastReadSeq: finalSeq,
          name: readerName,
          ...(readerAvatar ? { avatar: readerAvatar } : {}),
        })
      }
    }
  }
  return { ok: true, channelId, lastReadSeq: finalSeq }
}
