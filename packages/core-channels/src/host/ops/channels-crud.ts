import {
  createSqlParams,
  executeBatchInsert,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
  sqlBatchChunkSize,
} from '@biu/host-storage/sql-portable'
import { allocateRecordId } from '@biu/type-file-system'
import {
  buildDefaultChannelName,
  normalizeChannelKind,
  normalizeForumTags,
  normalizeGroupChannelKind,
  workspaceDefaultChannelId,
  type ChannelAccessMode,
  type ChannelAgentContextMode,
  type ChannelDetailPayload,
  type ChannelKind,
  type ChannelSummary,
  type GroupChannelKind,
} from '../../shared/channel-types.ts'
import {
  isWorkspaceDefaultRow,
  normalizeAgentContextMode,
  safeJsonParse,
  type ChannelConfigJson,
  type ChannelProfile,
  type ChannelRow,
  type MemberRow,
} from '../channel-types.ts'
import { chunkArray, type ChannelOpsContext } from './context.ts'
import { pruneDeletedAgentsAsync, pruneRemovedWorkspaceMembersAsync } from './members.ts'
import { listMessagesPageForRowAsync } from './messages-hydration.ts'
import { listActivitiesAsync } from './runs-ai.ts'
import { broadcastChannelSummaryPerViewerAsync, buildSummariesBatchAsync, toSummaryAsync } from './summaries.ts'

export async function ensureWorkspaceDefaultChannelAsync(
  ops: ChannelOpsContext,
  workspaceId: string,
  accountId: string,
): Promise<void> {
  if (!workspaceId) return
  const driver = ops.wsDriver(workspaceId)
  await ops.dbHandle.ensureReady(driver)
  let byWs = ops.defaultChannelSynced.get(driver)
  if (!byWs) {
    byWs = new Map()
    ops.defaultChannelSynced.set(driver, byWs)
  }
  const prev = byWs.get(workspaceId)
  let wsMemberCount: number | null = null
  let wsMembers: Array<{ account_id: string; role: string }> | null = null
  try {
    const ctrl = ops.controlDriver()
    const pw = createSqlParams(ctrl.dialect)
    const allWs = await queryNativeOrFallback<{ account_id: string; role: string }>(
      ctrl,
      `SELECT account_id, role FROM workspace_members WHERE workspace_id = ${pw.add(workspaceId)}`,
      pw.params,
    )
    wsMembers = []
    for (const m of allWs) {
      if (m.account_id && (await ops.isInternalWorkspaceMemberAsync(m.account_id, workspaceId))) {
        wsMembers.push(m)
      }
    }
    wsMemberCount = wsMembers.length
  } catch {
    wsMemberCount = null
  }
  if (
    prev &&
    prev.wsMemberCount === wsMemberCount &&
    (!accountId || prev.syncedAccountIds.has(accountId))
  ) {
    return
  }

  const defaultId = workspaceDefaultChannelId(workspaceId)
  const now = Date.now()
  const syncedAccountIds = new Set(prev?.syncedAccountIds ?? [])
  const desiredMembers: Array<[string, string, string, string, string, number]> = []
  if (wsMembers && wsMembers.length > 0) {
    for (const wm of wsMembers) {
      const chRole = wm.role === 'owner' ? 'owner' : wm.role === 'admin' ? 'admin' : 'member'
      desiredMembers.push([defaultId, 'account', wm.account_id, chRole, 'system', now])
      syncedAccountIds.add(wm.account_id)
    }
  } else if (accountId) {
    desiredMembers.push([defaultId, 'account', accountId, 'owner', 'system', now])
    syncedAccountIds.add(accountId)
  }
  const pPre = createSqlParams(driver.dialect)
  const channelExists = Boolean(
    await queryOneNativeOrFallback<{ ok?: number }>(
      driver,
      `SELECT 1 AS ok FROM channels WHERE id = ${pPre.add(defaultId)} LIMIT 1`,
      pPre.params,
    ),
  )
  const presentAccountIds = new Set<string>()
  if (channelExists) {
    const pMem = createSqlParams(driver.dialect)
    const presentRows = await queryNativeOrFallback<{ member_id: string }>(
      driver,
      `SELECT member_id FROM channel_members WHERE channel_id = ${pMem.add(defaultId)} AND member_type = 'account'`,
      pMem.params,
    )
    for (const r of presentRows) presentAccountIds.add(r.member_id)
  }
  const missingMembers = desiredMembers.filter((row) => !presentAccountIds.has(row[2]))
  if (!channelExists || missingMembers.length > 0) {
    await driver.transaction(async (tx) => {
      const pChk = createSqlParams(tx.dialect)
      const existing = await queryOneNativeOrFallback<{ id?: string }>(
        tx,
        `SELECT id FROM channels WHERE id = ${pChk.add(defaultId)} LIMIT 1`,
        pChk.params,
      )
      if (!existing) {
        const pIns = createSqlParams(tx.dialect)
        await executeNativeOrFallback(
          tx,
          `INSERT INTO channels (id, workspace_id, kind, dm_key, name, topic, access_mode, config_json, created_by, created_at, updated_at)
           VALUES (${pIns.add(defaultId)}, ${pIns.add(workspaceId)}, 'channel', '', '空间群', '', 'workspace', ${pIns.add(JSON.stringify({ workspaceDefault: true }))}, ${pIns.add(accountId || 'system')}, ${pIns.add(now)}, 0)
           ON CONFLICT DO NOTHING`,
          pIns.params,
        )
      }
      const toInsert = channelExists ? missingMembers : desiredMembers
      if (toInsert.length > 0) {
        await executeBatchInsert(tx, {
          table: 'channel_members',
          columns: ['channel_id', 'member_type', 'member_id', 'role', 'added_by', 'added_at'],
          rows: toInsert,
          onConflict: 'nothing',
        })
      }
    })
  }
  byWs.set(workspaceId, { wsMemberCount, syncedAccountIds })
}

export async function listChannelsAsync(ops: ChannelOpsContext): Promise<ChannelSummary[]> {
  const { accountId, workspaceId } = await ops.access.currentActorIdsAsync()
  if (workspaceId) {
    const pruned = await pruneRemovedWorkspaceMembersAsync(ops, { workspaceId })
    if (pruned.length > 0) {
      ops.defaultChannelSynced.get(ops.wsDriver(workspaceId))?.delete(workspaceId)
    }
  }
  await ensureWorkspaceDefaultChannelAsync(ops, workspaceId, accountId)
  const driver = ops.wsDriver(workspaceId)
  const p = createSqlParams(driver.dialect)
  const rows = await queryNativeOrFallback<ChannelRow>(
    driver,
    `SELECT * FROM channels WHERE workspace_id = ${p.add(workspaceId)} ORDER BY updated_at DESC, created_at DESC`,
    p.params,
  )
  if (rows.length === 0) return []

  const channelIds = rows.map((r) => r.id)
  const allMembers: MemberRow[] = []
  for (const chunk of chunkArray(channelIds, sqlBatchChunkSize(driver))) {
    const pm = createSqlParams(driver.dialect)
    const chunkRows = await queryNativeOrFallback<MemberRow>(
      driver,
      `SELECT * FROM channel_members
       WHERE channel_id ${pm.inList(chunk, 'text')}
       ORDER BY added_at ASC, member_type ASC, member_id ASC`,
      pm.params,
    )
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
      if (Number(m.hidden_at ?? 0) > 0) hiddenChannelSet.add(m.channel_id)
    }
  }

  const isInternal =
    accountId === 'local' || !workspaceId ? true : await ops.isInternalWorkspaceMemberAsync(accountId, workspaceId)
  const readable = rows.filter((row) => {
    if (hiddenChannelSet.has(row.id)) return false
    if (accountId === 'local' || !row.workspace_id) return true
    if (row.access_mode === 'workspace' && isInternal) return true
    return memberChannelSet.has(row.id)
  })
  if (readable.length === 0) return []

  return (await buildSummariesBatchAsync(ops, readable, accountId, membersByChannel))
    .filter((summary) => !summary.hidden)
    .sort(
      (a, b) =>
        Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
        b.lastMessageAt - a.lastMessageAt ||
        b.updatedAt - a.updatedAt,
    )
}

export async function getChannelDetailAsync(
  ops: ChannelOpsContext,
  channelId: string,
  limit = 100,
): Promise<ChannelDetailPayload> {
  const { accountId } = ops.access.currentActorIds()
  const row = await ops.requireChannelRowAsync(channelId, accountId)
  await pruneDeletedAgentsAsync(ops, channelId)
  const sharedProfiles = new Map<string, ChannelProfile>()
  const memberRows = await ops.loadMemberRowsAsync(channelId, row.workspace_id)
  const members = await ops.mapMemberRowsAsync(memberRows, accountId, row.workspace_id, sharedProfiles)
  const page = await listMessagesPageForRowAsync(ops, row, accountId, limit, undefined, sharedProfiles)
  const activities = await listActivitiesAsync(ops, channelId, accountId)
  const summary = await toSummaryAsync(ops, row, accountId, memberRows, sharedProfiles)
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

export async function openOrCreateDmAsync(
  ops: ChannelOpsContext,
  targetAccountId: string,
): Promise<ChannelDetailPayload> {
  const { accountId, workspaceId } = await ops.access.currentActorIdsAsync()
  const target = String(targetAccountId ?? '').trim()
  if (!target) throw new Error('目标成员 ID 不能为空')
  if (workspaceId && accountId !== 'local') {
    if (!(await ops.isMemberAsync(target, workspaceId))) {
      throw new Error('permission denied: 该用户不是当前空间成员')
    }
  }
  const pair = [accountId, target].sort()
  const dmKey = `${pair[0]}\0${pair[1]}`
  const driver = ops.wsDriver(workspaceId)
  await ops.dbHandle.ensureReady(driver)
  const pEx = createSqlParams(driver.dialect)
  const existing = await queryOneNativeOrFallback<ChannelRow>(
    driver,
    `SELECT * FROM channels WHERE workspace_id = ${pEx.add(workspaceId)} AND kind = 'dm' AND dm_key = ${pEx.add(dmKey)} LIMIT 1`,
    pEx.params,
  )
  if (existing) {
    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_members SET hidden_at = 0
       WHERE channel_id = ${pu.add(existing.id)} AND member_type = 'account' AND member_id = ${pu.add(accountId)} AND hidden_at > 0`,
      pu.params,
    )
    const detail = await getChannelDetailAsync(ops, existing.id)
    ops.access.broadcastToAccounts([accountId], workspaceId, 'channel/updated', { channel: detail.channel })
    return detail
  }
  const id = allocateRecordId()
  const now = Date.now()
  const peerLabel = await ops.accountLabelAsync(target, workspaceId)
  await driver.transaction(async (tx) => {
    const pc = createSqlParams(tx.dialect)
    await executeNativeOrFallback(
      tx,
      `INSERT INTO channels (id, workspace_id, kind, dm_key, name, topic, access_mode, created_by, created_at, updated_at)
       VALUES (${pc.add(id)}, ${pc.add(workspaceId)}, 'dm', ${pc.add(dmKey)}, ${pc.add(peerLabel)}, '', 'private', ${pc.add(accountId)}, ${pc.add(now)}, ${pc.add(now)})`,
      pc.params,
    )
    const membersToAdd: Array<[string, string, string, string, string, number]> = [
      [id, 'account', accountId, 'owner', accountId, now],
    ]
    if (target !== accountId) {
      membersToAdd.push([id, 'account', target, 'member', accountId, now])
    }
    await executeBatchInsert(tx, {
      table: 'channel_members',
      columns: ['channel_id', 'member_type', 'member_id', 'role', 'added_by', 'added_at'],
      rows: membersToAdd,
      onConflict: 'nothing',
    })
  })
  const detail = await getChannelDetailAsync(ops, id)
  await ops.broadcastToChannelAsync(id, workspaceId, 'channel/updated', { channel: detail.channel })
  return detail
}

export async function createChannelAsync(
  ops: ChannelOpsContext,
  input: {
    name?: string
    topic?: string
    kind?: GroupChannelKind
    accessMode?: ChannelAccessMode
    forumTags?: string[]
    memberAccountIds?: string[]
    agentIds?: string[]
    agentContextMode?: ChannelAgentContextMode
  },
): Promise<ChannelDetailPayload> {
  const { accountId, workspaceId } = await ops.access.currentActorIdsAsync()
  if (await ops.isReadOnlyWorkspaceAccountAsync(accountId, workspaceId)) {
    throw new Error('permission denied: 只读成员或访客无法新建聊天')
  }
  const kind = normalizeGroupChannelKind(input.kind)
  const accessMode: ChannelAccessMode = input.accessMode === 'workspace' ? 'workspace' : 'private'
  if (accessMode === 'workspace' && !(await ops.isInternalWorkspaceMemberAsync(accountId, workspaceId))) {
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
  const agentNames: string[] = []
  for (const agentId of input.agentIds ?? []) {
    const clean = String(agentId ?? '').trim()
    if (!clean || cleanAgentIds.includes(clean)) continue
    const meta = await ops.agentMetaAsync(clean)
    if (accountId !== 'local' && meta.ownerAccountId !== 'local' && meta.ownerAccountId !== accountId) continue
    cleanAgentIds.push(clean)
    agentNames.push(meta.name)
  }
  const providedName = String(input.name ?? '').trim().slice(0, 80)
  let name = providedName
  if (!name) {
    if (kind === 'announcement') name = '新公告频道'
    else if (kind === 'forum') name = '新论坛频道'
    else {
      const profiles = await ops.resolveAccountProfilesAsync([accountId, ...cleanHumanIds], workspaceId)
      name = buildDefaultChannelName(
        [accountId, ...cleanHumanIds].map((id) => profiles.get(id)?.name || id.slice(0, 8)),
        agentNames,
      )
    }
  }
  const topic = String(input.topic ?? '').trim().slice(0, 240)
  const forumTags = normalizeForumTags(input.forumTags, 12)
  const configJson = JSON.stringify(forumTags.length > 0 ? { forumTags } : {})
  const id = allocateRecordId()
  const now = Date.now()
  const driver = ops.wsDriver(workspaceId)
  await driver.transaction(async (tx) => {
    const pc = createSqlParams(tx.dialect)
    await executeNativeOrFallback(
      tx,
      `INSERT INTO channels (id, workspace_id, kind, name, topic, access_mode, config_json, created_by, created_at, updated_at)
       VALUES (${pc.add(id)}, ${pc.add(workspaceId)}, ${pc.add(kind)}, ${pc.add(name)}, ${pc.add(topic)}, ${pc.add(accessMode)}, ${pc.add(configJson)}, ${pc.add(accountId)}, ${pc.add(now)}, ${pc.add(now)})`,
      pc.params,
    )
    let memberTs = now
    const memberRows: Array<[string, string, string, string, string, string, number]> = [
      [id, 'account', accountId, 'owner', 'summary', accountId, memberTs++],
      ...cleanHumanIds.map((clean): [string, string, string, string, string, string, number] => [
        id,
        'account',
        clean,
        'member',
        'summary',
        accountId,
        memberTs++,
      ]),
      ...cleanAgentIds.map((clean): [string, string, string, string, string, string, number] => [
        id,
        'agent',
        clean,
        'member',
        agentContextMode,
        accountId,
        memberTs++,
      ]),
    ]
    await executeBatchInsert(tx, {
      table: 'channel_members',
      columns: ['channel_id', 'member_type', 'member_id', 'role', 'context_mode', 'added_by', 'added_at'],
      rows: memberRows,
      onConflict: 'nothing',
    })
  })
  const detail = await getChannelDetailAsync(ops, id)
  const createdRow = await ops.requireChannelRowAsync(id, accountId, workspaceId)
  await broadcastChannelSummaryPerViewerAsync(ops, createdRow)
  return detail
}

export async function updateChannelAsync(
  ops: ChannelOpsContext,
  channelId: string,
  patch: {
    name?: string
    topic?: string
    accessMode?: ChannelAccessMode
    kind?: GroupChannelKind
    forumTags?: string[]
  },
): Promise<ChannelSummary> {
  const { accountId } = ops.access.currentActorIds()
  const row = await ops.requireChannelRowAsync(channelId, accountId)
  if (!(await ops.canManageChannelAsync(row, accountId))) {
    throw new Error('permission denied: 仅群主或管理员可修改群信息')
  }
  if (row.kind === 'dm' && patch.kind !== undefined) throw new Error('私聊不支持切换频道模式')
  const nextName = patch.name !== undefined ? String(patch.name).trim().slice(0, 80) : row.name
  if (!nextName) throw new Error('群聊名称不能为空')
  const nextTopic = patch.topic !== undefined ? String(patch.topic).trim().slice(0, 240) : row.topic
  const nextMode: ChannelAccessMode =
    patch.accessMode !== undefined
      ? patch.accessMode === 'workspace'
        ? 'workspace'
        : 'private'
      : row.access_mode === 'workspace'
        ? 'workspace'
        : 'private'
  if (row.kind === 'dm' && patch.accessMode === 'workspace') throw new Error('私聊不支持设为空间全员可见')
  if (isWorkspaceDefaultRow(row) && patch.accessMode !== undefined && nextMode !== 'workspace') {
    throw new Error('空间群为空间默认群聊，访问权限不可改为仅受邀成员')
  }
  if (nextMode === 'workspace' && !(await ops.isInternalWorkspaceMemberAsync(accountId, row.workspace_id))) {
    throw new Error('permission denied: 仅空间内部成员可将聊天设为空间全员可见')
  }
  const prevAudience = await ops.channelHumanAccountIdsAsync(channelId, row.workspace_id, row.access_mode === 'workspace')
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
  const driver = ops.wsDriver(row.workspace_id)
  const pu = createSqlParams(driver.dialect)
  await executeNativeOrFallback(
    driver,
    `UPDATE channels SET kind = ${pu.add(nextKind)}, name = ${pu.add(nextName)}, topic = ${pu.add(nextTopic)}, access_mode = ${pu.add(nextMode)}, config_json = ${pu.add(JSON.stringify(nextConfig))}, updated_at = ${pu.add(now)} WHERE id = ${pu.add(channelId)}`,
    pu.params,
  )
  const updatedRow = await ops.requireChannelRowAsync(channelId, accountId, row.workspace_id)
  const nextAudience = await ops.channelHumanAccountIdsAsync(channelId, updatedRow.workspace_id, nextMode === 'workspace')
  const nextSet = new Set(nextAudience)
  const removedAudience = prevAudience.filter((id) => !nextSet.has(id))
  if (removedAudience.length > 0) {
    ops.access.broadcastToAccounts(removedAudience, updatedRow.workspace_id, 'channel/deleted', { id: channelId })
  }
  await broadcastChannelSummaryPerViewerAsync(ops, updatedRow, nextAudience)
  return toSummaryAsync(ops, updatedRow, accountId)
}

export async function deleteChannelAsync(
  ops: ChannelOpsContext,
  channelId: string,
): Promise<{ ok: true; id: string }> {
  const { accountId } = ops.access.currentActorIds()
  const row = await ops.requireChannelRowAsync(channelId, accountId)
  if (isWorkspaceDefaultRow(row)) throw new Error('permission denied: 空间群为默认群聊，不可解散或删除')
  if (!(await ops.canManageChannelAsync(row, accountId))) {
    throw new Error('permission denied: 仅群主或管理员可解散群聊')
  }
  const humanIds = await ops.channelHumanAccountIdsAsync(channelId, row.workspace_id, row.access_mode === 'workspace')
  ops.callbacks.abortChannelQueues(channelId)
  ops.callbacks.onChannelDeletedCleanup(channelId)
  const driver = ops.wsDriver(row.workspace_id)
  await driver.transaction(async (tx) => {
    for (const tbl of [
      'channel_webhooks',
      'channel_thread_follows',
      'channel_message_reactions',
      'channel_saved_messages',
      'channel_agent_runs',
      'channel_messages',
      'channel_members',
    ]) {
      const pd = createSqlParams(tx.dialect)
      await executeNativeOrFallback(tx, `DELETE FROM ${tbl} WHERE channel_id = ${pd.add(channelId)}`, pd.params)
    }
    const pdCh = createSqlParams(tx.dialect)
    await executeNativeOrFallback(tx, `DELETE FROM channels WHERE id = ${pdCh.add(channelId)}`, pdCh.params)
  })
  const accStore = ops.access.accountStore()
  if (typeof accStore?.cleanupChannelGrantsAsync === 'function') {
    await accStore.cleanupChannelGrantsAsync(row.workspace_id, channelId)
  } else {
    try {
      const ctrl = ops.controlDriver()
      const pg = createSqlParams(ctrl.dialect)
      await executeNativeOrFallback(
        ctrl,
        `DELETE FROM record_grants WHERE subject_type = 'channel' AND subject_id = ${pg.add(channelId)}`,
        pg.params,
      )
    } catch {
      /* ignore */
    }
    accStore?.authorization?.invalidateAll?.()
  }
  ops.access.broadcastToAccounts(humanIds, row.workspace_id, 'channel/deleted', { id: channelId })
  return { ok: true, id: channelId }
}
