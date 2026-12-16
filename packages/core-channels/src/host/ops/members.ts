import {
  createSqlParams,
  executeBatchInsert,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import type {
  ChannelAgentContextMode,
  ChannelMemberType,
  ChannelMemberView,
  ChannelSummary,
} from '../../shared/channel-types.ts'
import {
  isWorkspaceDefaultRow,
  normalizeAgentContextMode,
  type ChannelRow,
} from '../channel-types.ts'
import type { ChannelOpsContext } from './context.ts'
import { broadcastChannelSummaryPerViewerAsync, toSummaryAsync } from './summaries.ts'

export async function addMemberAsync(
  ops: ChannelOpsContext,
  channelId: string,
  memberType: ChannelMemberType,
  memberId: string,
  contextMode?: ChannelAgentContextMode,
): Promise<ChannelMemberView[]> {
  const { accountId } = ops.access.currentActorIds()
  const row = await ops.requireChannelRowAsync(channelId, accountId)
  if (row.kind === 'dm') throw new Error('1v1 私聊不支持添加新成员')
  if (await ops.isReadOnlyWorkspaceAccountAsync(accountId, row.workspace_id)) {
    throw new Error('permission denied: 只读成员或访客无权添加聊天成员')
  }
  const cleanId = String(memberId ?? '').trim()
  if (!cleanId) throw new Error('memberId 不能为空')

  if (memberType === 'agent') {
    const meta = await ops.agentMetaAsync(cleanId)
    if (accountId !== 'local' && meta.ownerAccountId !== 'local' && meta.ownerAccountId !== accountId) {
      throw new Error('permission denied: 只能将自己创建的 Agent 加入聊天')
    }
  } else if (row.workspace_id && accountId !== 'local') {
    if (!(await ops.isMemberAsync(cleanId, row.workspace_id))) {
      throw new Error('permission denied: 只能邀请当前空间的成员')
    }
  }

  const effectiveContextMode: ChannelAgentContextMode =
    memberType === 'agent' ? normalizeAgentContextMode(contextMode) : 'summary'
  const driver = ops.wsDriver(row.workspace_id)
  const now = Date.now()
  const p = createSqlParams(driver.dialect)
  await executeNativeOrFallback(
    driver,
    `INSERT INTO channel_members (channel_id, member_type, member_id, role, context_mode, added_by, added_at)
     VALUES (${p.add(channelId)}, ${p.add(memberType)}, ${p.add(cleanId)}, 'member', ${p.add(effectiveContextMode)}, ${p.add(accountId)}, ${p.add(now)})
     ON CONFLICT(channel_id, member_type, member_id) DO UPDATE SET hidden_at = 0`,
    p.params,
  )
  const members = await ops.listMembersAsync(channelId, accountId, row.workspace_id)
  await ops.broadcastToChannelAsync(channelId, row.workspace_id, 'channel/members', { channelId, members })
  await broadcastChannelSummaryPerViewerAsync(ops, row)
  return members
}

export async function addMembersAsync(
  ops: ChannelOpsContext,
  channelId: string,
  memberType: ChannelMemberType,
  memberIds: string[],
  contextMode?: ChannelAgentContextMode,
): Promise<{
  members: ChannelMemberView[]
  addedIds: string[]
  skippedExistingIds: string[]
  skippedForbiddenIds: string[]
}> {
  const { accountId } = ops.access.currentActorIds()
  const row = await ops.requireChannelRowAsync(channelId, accountId)
  if (row.kind === 'dm') throw new Error('1v1 私聊不支持添加新成员')
  if (await ops.isReadOnlyWorkspaceAccountAsync(accountId, row.workspace_id)) {
    throw new Error('permission denied: 只读成员或访客无权添加聊天成员')
  }
  const uniqueIds: string[] = []
  for (const raw of memberIds) {
    const clean = String(raw ?? '').trim()
    if (clean && !uniqueIds.includes(clean)) uniqueIds.push(clean)
  }
  if (uniqueIds.length === 0) {
    return {
      members: await ops.listMembersAsync(channelId, accountId, row.workspace_id),
      addedIds: [],
      skippedExistingIds: [],
      skippedForbiddenIds: [],
    }
  }
  const existingRows = await ops.loadMemberRowsAsync(channelId, row.workspace_id)
  const existingIds = new Set(existingRows.filter((r) => r.member_type === memberType).map((r) => r.member_id))
  const toAdd: string[] = []
  const skippedExistingIds: string[] = []
  const skippedForbiddenIds: string[] = []
  for (const cleanId of uniqueIds) {
    if (existingIds.has(cleanId)) {
      skippedExistingIds.push(cleanId)
      continue
    }
    if (memberType === 'agent') {
      const meta = await ops.agentMetaAsync(cleanId)
      if (accountId !== 'local' && meta.ownerAccountId !== 'local' && meta.ownerAccountId !== accountId) {
        skippedForbiddenIds.push(cleanId)
        continue
      }
    } else if (row.workspace_id && accountId !== 'local') {
      if (!(await ops.isMemberAsync(cleanId, row.workspace_id))) {
        skippedForbiddenIds.push(cleanId)
        continue
      }
    }
    toAdd.push(cleanId)
  }
  if (toAdd.length === 0) {
    return {
      members: await ops.listMembersAsync(channelId, accountId, row.workspace_id),
      addedIds: [],
      skippedExistingIds,
      skippedForbiddenIds,
    }
  }
  const effectiveContextMode: ChannelAgentContextMode =
    memberType === 'agent' ? normalizeAgentContextMode(contextMode) : 'summary'
  const driver = ops.wsDriver(row.workspace_id)
  const now = Date.now()
  await driver.transaction(async (tx) => {
    await executeBatchInsert(tx, {
      table: 'channel_members',
      columns: ['channel_id', 'member_type', 'member_id', 'role', 'context_mode', 'added_by', 'added_at', 'hidden_at'],
      rows: toAdd.map((cleanId, idx) => [channelId, memberType, cleanId, 'member', effectiveContextMode, accountId, now + idx, 0]),
      conflictColumns: ['channel_id', 'member_type', 'member_id'],
      updateColumns: ['hidden_at'],
    })
  })
  if (memberType === 'account') {
    ops.access.accountStore()?.authorization?.invalidateAll?.()
  }
  const members = await ops.listMembersAsync(channelId, accountId, row.workspace_id)
  await ops.broadcastToChannelAsync(channelId, row.workspace_id, 'channel/members', { channelId, members })
  await broadcastChannelSummaryPerViewerAsync(ops, row)
  return { members, addedIds: toAdd, skippedExistingIds, skippedForbiddenIds }
}

export async function updateAgentContextModeAsync(
  ops: ChannelOpsContext,
  channelId: string,
  agentId: string,
  contextMode: ChannelAgentContextMode,
): Promise<ChannelMemberView[]> {
  const { accountId } = ops.access.currentActorIds()
  const row = await ops.requireChannelRowAsync(channelId, accountId)
  const cleanId = String(agentId ?? '').trim()
  if (!cleanId) throw new Error('agentId 不能为空')
  const meta = await ops.agentMetaAsync(cleanId)
  const isOwner = accountId === 'local' || meta.ownerAccountId === 'local' || meta.ownerAccountId === accountId
  if (!isOwner && !(await ops.canManageChannelAsync(row, accountId))) {
    throw new Error('permission denied: 仅 Agent 归属人或群管理员可调整上下文范围')
  }
  const nextMode = normalizeAgentContextMode(contextMode)
  const driver = ops.wsDriver(row.workspace_id)
  const p = createSqlParams(driver.dialect)
  const res = await executeNativeOrFallback(
    driver,
    `UPDATE channel_members SET context_mode = ${p.add(nextMode)}
     WHERE channel_id = ${p.add(channelId)} AND member_type = 'agent' AND member_id = ${p.add(cleanId)}`,
    p.params,
  )
  if (Number(res.changes ?? 0) === 0) throw new Error('该 Agent 不在当前聊天中')
  const members = await ops.listMembersAsync(channelId, accountId, row.workspace_id)
  await ops.broadcastToChannelAsync(channelId, row.workspace_id, 'channel/members', { channelId, members })
  return members
}

export async function removeMemberAsync(
  ops: ChannelOpsContext,
  channelId: string,
  memberType: ChannelMemberType,
  memberId: string,
): Promise<ChannelMemberView[]> {
  const { accountId } = ops.access.currentActorIds()
  const row = await ops.requireChannelRowAsync(channelId, accountId)
  if (row.kind === 'dm') throw new Error('私聊不支持移除成员')
  if (memberType === 'account' && isWorkspaceDefaultRow(row)) {
    throw new Error('空间群为默认群聊，不可移除空间成员')
  }
  if (memberType === 'account' && memberId === row.created_by && accountId !== 'local') {
    throw new Error('不能移除群主')
  }
  if (memberType === 'agent') {
    const meta = await ops.agentMetaAsync(memberId)
    const isOwner = accountId === 'local' || meta.ownerAccountId === 'local' || meta.ownerAccountId === accountId
    if (!isOwner && !(await ops.canManageChannelAsync(row, accountId))) {
      throw new Error('permission denied: 仅 Agent 归属人或群管理员可移除')
    }
    ops.callbacks.abortAgentQueue(channelId, memberId)
  } else if (memberId !== accountId && !(await ops.canManageChannelAsync(row, accountId))) {
    throw new Error('permission denied: 仅群主或管理员可移除成员')
  }
  const driver = ops.wsDriver(row.workspace_id)
  const p = createSqlParams(driver.dialect)
  await executeNativeOrFallback(
    driver,
    `DELETE FROM channel_members WHERE channel_id = ${p.add(channelId)} AND member_type = ${p.add(memberType)} AND member_id = ${p.add(memberId)}`,
    p.params,
  )
  if (memberType === 'account') {
    const pf = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `DELETE FROM channel_thread_follows WHERE channel_id = ${pf.add(channelId)} AND account_id = ${pf.add(memberId)}`,
      pf.params,
    )
    ops.access.accountStore()?.authorization?.invalidateAll?.()
  } else if (memberType === 'agent') {
    const pw = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_webhooks SET auto_trigger_agent_id = '' WHERE channel_id = ${pw.add(channelId)} AND auto_trigger_agent_id = ${pw.add(memberId)}`,
      pw.params,
    )
  }
  const members = await ops.listMembersAsync(channelId, accountId, row.workspace_id)
  await ops.broadcastToChannelAsync(channelId, row.workspace_id, 'channel/members', { channelId, members })
  await broadcastChannelSummaryPerViewerAsync(ops, row)
  if (memberType === 'account' && row.access_mode === 'private') {
    ops.access.broadcastToAccounts([memberId], row.workspace_id, 'channel/deleted', { id: channelId })
  }
  return members
}

export async function pruneDeletedAgentsAsync(ops: ChannelOpsContext, channelId?: string): Promise<string[]> {
  let sessions:
    | { peekSummaryAsync?: (id: string) => Promise<unknown>; peekSummary?: (id: string) => unknown }
    | undefined
  try {
    sessions = ops.access.ctx.sessions as typeof sessions
  } catch {
    sessions = undefined
  }
  const driver = ops.wsDriver()
  const agentRows = channelId
    ? await (() => {
        const p = createSqlParams(driver.dialect)
        return queryNativeOrFallback<{ channel_id: string; member_id: string }>(
          driver,
          `SELECT channel_id, member_id FROM channel_members WHERE channel_id = ${p.add(channelId)} AND member_type = 'agent'`,
          p.params,
        )
      })()
    : await queryNativeOrFallback<{ channel_id: string; member_id: string }>(
        driver,
        `SELECT channel_id, member_id FROM channel_members WHERE member_type = 'agent'`,
      )
  if (agentRows.length === 0) return []
  const uniqueAgentIds = [...new Set(agentRows.map((r) => r.member_id))]
  const dead = new Set<string>()
  try {
    const ctrl = ops.controlDriver()
    const pm = createSqlParams(ctrl.dialect)
    const softDeleted = await queryNativeOrFallback<{ record_id: string }>(
      ctrl,
      `SELECT record_id FROM record_meta WHERE collection = '/agents' AND deleted_at IS NOT NULL AND record_id ${pm.inList(uniqueAgentIds, 'text')}`,
      pm.params,
    )
    for (const sd of softDeleted) {
      if (sd.record_id) dead.add(sd.record_id)
    }
  } catch {
    /* record_meta absent in minimal test db */
  }
  if (sessions) {
    for (const id of uniqueAgentIds) {
      if (dead.has(id)) continue
      const found =
        typeof sessions.peekSummaryAsync === 'function'
          ? await sessions.peekSummaryAsync(id)
          : sessions.peekSummary?.(id)
      if (!found) dead.add(id)
    }
  }
  if (dead.size === 0) return []
  const affectedChannels = new Set<string>()
  for (const r of agentRows) {
    if (!dead.has(r.member_id)) continue
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `DELETE FROM channel_members WHERE channel_id = ${p.add(r.channel_id)} AND member_type = 'agent' AND member_id = ${p.add(r.member_id)}`,
      p.params,
    )
    const pw = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_webhooks SET auto_trigger_agent_id = '' WHERE channel_id = ${pw.add(r.channel_id)} AND auto_trigger_agent_id = ${pw.add(r.member_id)}`,
      pw.params,
    )
    ops.callbacks.abortAgentQueue(r.channel_id, r.member_id)
    affectedChannels.add(r.channel_id)
  }
  for (const chId of affectedChannels) {
    const pch = createSqlParams(driver.dialect)
    const ch = await queryOneNativeOrFallback<ChannelRow>(
      driver,
      `SELECT * FROM channels WHERE id = ${pch.add(chId)}`,
      pch.params,
    )
    if (!ch) continue
    const members = await ops.listMembersAsync(chId, ch.created_by || 'local', ch.workspace_id)
    await ops.broadcastToChannelAsync(chId, ch.workspace_id, 'channel/members', { channelId: chId, members })
    await broadcastChannelSummaryPerViewerAsync(ops, ch)
  }
  return [...affectedChannels]
}

export async function pruneRemovedWorkspaceMembersAsync(
  ops: ChannelOpsContext,
  opts?: {
    channelId?: string
    workspaceId?: string
    accountId?: string
    affectedChannelIds?: string[]
  },
): Promise<string[]> {
  const store = ops.asyncAccountStore()
  if (typeof store?.isMemberAsync !== 'function') return []
  const ws = opts?.workspaceId?.trim() || (await ops.access.currentActorIdsAsync()).workspaceId
  if (!ws) return []
  const driver = ops.wsDriver(ws)
  const p = createSqlParams(driver.dialect)
  const conds = [`c.workspace_id = ${p.add(ws)}`, `c.kind != 'dm'`, `m.member_type = 'account'`]
  if (opts?.channelId) conds.push(`m.channel_id = ${p.add(opts.channelId)}`)
  if (opts?.accountId) conds.push(`m.member_id = ${p.add(opts.accountId)}`)
  const rows = await queryNativeOrFallback<{ channel_id: string; member_id: string; created_by: string }>(
    driver,
    `SELECT m.channel_id, m.member_id, c.created_by
     FROM channel_members m
     INNER JOIN channels c ON c.id = m.channel_id
     WHERE ${conds.join(' AND ')}`,
    p.params,
  )
  // Cross-check workspace_members table directly (when populated) so legacy/external SQL deletions
  // are healed even if CollabStore.memberRoleCache still holds a cached role.
  let sqlMembers: Set<string> | null = null
  try {
    const ctrl = ops.controlDriver()
    const pw = createSqlParams(ctrl.dialect)
    const wsRows = await queryNativeOrFallback<{ account_id: string }>(
      ctrl,
      `SELECT account_id FROM workspace_members WHERE workspace_id = ${pw.add(ws)}`,
      pw.params,
    )
    if (wsRows.length > 0) {
      sqlMembers = new Set(wsRows.map((r) => r.account_id))
    }
  } catch {
    sqlMembers = null
  }
  const stale: Array<{ channel_id: string; member_id: string; created_by: string }> = []
  for (const r of rows) {
    if (!r.member_id || r.member_id === 'local') continue
    const stillInWs = sqlMembers ? sqlMembers.has(r.member_id) : await ops.isMemberAsync(r.member_id, ws)
    if (!stillInWs) stale.push(r)
  }
  const affected = new Set<string>()
  const removedPairs = new Map<string, Set<string>>()
  const ownerHandoverChannels = new Set<string>()
  for (const r of stale) {
    const pd = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `DELETE FROM channel_members WHERE channel_id = ${pd.add(r.channel_id)} AND member_type = 'account' AND member_id = ${pd.add(r.member_id)}`,
      pd.params,
    )
    const pf = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `DELETE FROM channel_thread_follows WHERE channel_id = ${pf.add(r.channel_id)} AND account_id = ${pf.add(r.member_id)}`,
      pf.params,
    )
    affected.add(r.channel_id)
    if (r.created_by === r.member_id) ownerHandoverChannels.add(r.channel_id)
    let set = removedPairs.get(r.channel_id)
    if (!set) {
      set = new Set()
      removedPairs.set(r.channel_id, set)
    }
    set.add(r.member_id)
  }
  for (const chId of ownerHandoverChannels) {
    const pNext = createSqlParams(driver.dialect)
    const nextOwner = await queryOneNativeOrFallback<{ member_id: string }>(
      driver,
      `SELECT member_id FROM channel_members
       WHERE channel_id = ${pNext.add(chId)} AND member_type = 'account'
       ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, added_at ASC
       LIMIT 1`,
      pNext.params,
    )
    if (nextOwner?.member_id) {
      const pu1 = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE channel_members SET role = 'owner' WHERE channel_id = ${pu1.add(chId)} AND member_type = 'account' AND member_id = ${pu1.add(nextOwner.member_id)}`,
        pu1.params,
      )
      const pu2 = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE channels SET created_by = ${pu2.add(nextOwner.member_id)} WHERE id = ${pu2.add(chId)}`,
        pu2.params,
      )
    }
  }
  for (const extraChId of opts?.affectedChannelIds ?? []) {
    if (!extraChId) continue
    affected.add(extraChId)
    if (opts?.accountId) {
      let set = removedPairs.get(extraChId)
      if (!set) {
        set = new Set()
        removedPairs.set(extraChId, set)
      }
      set.add(opts.accountId)
    }
  }
  if (affected.size === 0) return []
  ops.access.accountStore()?.authorization?.invalidateAll?.()
  for (const chId of affected) {
    const pch = createSqlParams(driver.dialect)
    const ch = await queryOneNativeOrFallback<ChannelRow>(
      driver,
      `SELECT * FROM channels WHERE id = ${pch.add(chId)}`,
      pch.params,
    )
    if (!ch || ch.kind === 'dm') continue
    const members = await ops.listMembersAsync(chId, ch.created_by || 'local', ch.workspace_id)
    await ops.broadcastToChannelAsync(chId, ch.workspace_id, 'channel/members', { channelId: chId, members })
    await broadcastChannelSummaryPerViewerAsync(ops, ch)
    const removedForCh = [...(removedPairs.get(chId) ?? [])]
    if (removedForCh.length > 0) {
      ops.access.broadcastToAccounts(removedForCh, ch.workspace_id, 'channel/deleted', { id: chId })
    }
  }
  return [...affected]
}

export async function updatePreferencesAsync(
  ops: ChannelOpsContext,
  channelId: string,
  patch: { muted?: boolean; pinned?: boolean; hidden?: boolean },
): Promise<ChannelSummary> {
  const { accountId } = ops.access.currentActorIds()
  const row = await ops.requireChannelRowAsync(channelId, accountId)
  if (patch.hidden === true && isWorkspaceDefaultRow(row)) throw new Error('空间群为默认群聊，不可隐藏')
  const driver = ops.wsDriver(row.workspace_id)
  if (!(await ops.isChannelMemberAsync(channelId, accountId, row.workspace_id))) {
    const pi = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at)
       VALUES (${pi.add(channelId)}, 'account', ${pi.add(accountId)}, 'member', ${pi.add(accountId)}, ${pi.add(Date.now())})
       ON CONFLICT DO NOTHING`,
      pi.params,
    )
  }
  if (typeof patch.muted === 'boolean') {
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_members SET muted = ${p.add(patch.muted ? 1 : 0)} WHERE channel_id = ${p.add(channelId)} AND member_type = 'account' AND member_id = ${p.add(accountId)}`,
      p.params,
    )
  }
  if (typeof patch.pinned === 'boolean') {
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_members SET pinned = ${p.add(patch.pinned ? 1 : 0)} WHERE channel_id = ${p.add(channelId)} AND member_type = 'account' AND member_id = ${p.add(accountId)}`,
      p.params,
    )
  }
  if (typeof patch.hidden === 'boolean') {
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_members SET hidden_at = ${p.add(patch.hidden ? Date.now() : 0)} WHERE channel_id = ${p.add(channelId)} AND member_type = 'account' AND member_id = ${p.add(accountId)}`,
      p.params,
    )
  }
  const summary = await toSummaryAsync(ops, row, accountId)
  ops.access.broadcastToAccounts([accountId], row.workspace_id, 'channel/updated', { channel: summary })
  return summary
}

export async function leaveChannelAsync(
  ops: ChannelOpsContext,
  channelId: string,
): Promise<{ ok: true; channelId: string }> {
  const { accountId } = ops.access.currentActorIds()
  const row = await ops.requireChannelRowAsync(channelId, accountId)
  if (isWorkspaceDefaultRow(row)) throw new Error('空间群为默认群聊，不可退出')
  if (row.kind === 'dm') throw new Error('私聊不支持退出，请隐藏对话')
  if (row.created_by === accountId && accountId !== 'local') throw new Error('群主不能直接退群，请先解散聊天')
  const driver = ops.wsDriver(row.workspace_id)
  const p1 = createSqlParams(driver.dialect)
  await executeNativeOrFallback(
    driver,
    `DELETE FROM channel_members WHERE channel_id = ${p1.add(channelId)} AND member_type = 'account' AND member_id = ${p1.add(accountId)}`,
    p1.params,
  )
  const p2 = createSqlParams(driver.dialect)
  await executeNativeOrFallback(
    driver,
    `DELETE FROM channel_thread_follows WHERE channel_id = ${p2.add(channelId)} AND account_id = ${p2.add(accountId)}`,
    p2.params,
  )
  ops.access.accountStore()?.authorization?.invalidateAll?.()
  const members = await ops.listMembersAsync(channelId, accountId, row.workspace_id)
  await ops.broadcastToChannelAsync(channelId, row.workspace_id, 'channel/members', { channelId, members })
  if (row.access_mode === 'private') {
    ops.access.broadcastToAccounts([accountId], row.workspace_id, 'channel/deleted', { id: channelId })
  }
  return { ok: true, channelId }
}
