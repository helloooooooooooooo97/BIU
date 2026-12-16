import type { ActorRoomContext } from '@biu/host-runtime/data-paths'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import {
  buildDefaultChannelName,
  type ChannelAgentActivity,
  type ChannelMessageMeta,
  type ChannelRunDetail,
  type ChannelRunEvent,
  type ChannelRunStatus,
  type ChannelSummary,
} from '../../shared/channel-types.ts'
import {
  redactChannelRunEvents,
  safeJsonParse,
  type ChannelLlmResolver,
  type ChannelRow,
  type MessageRow,
  type RunRow,
} from '../channel-types.ts'
import type { ChannelOpsContext } from './context.ts'
import { toSummaryAsync } from './summaries.ts'

export async function listActivitiesAsync(
  ops: ChannelOpsContext,
  channelId: string,
  viewerAccountId = ops.access.currentActorIds().accountId,
): Promise<ChannelAgentActivity[]> {
  const channel = await ops.requireChannelRowAsync(channelId, viewerAccountId)
  const isAdmin = await ops.canManageChannelAsync(channel, viewerAccountId)
  const live = ops.runner.snapshotLiveActivities(channelId)
  const out: ChannelAgentActivity[] = []
  for (const item of live) {
    const meta = await ops.agentMetaAsync(item.agentId)
    out.push({
      runId: item.runId,
      channelId,
      agentId: item.agentId,
      agentName: meta.name,
      ...(meta.mascot ? { agentMascot: meta.mascot } : {}),
      agentOwnerId: item.agentOwnerId,
      agentOwnerName: await ops.accountLabelAsync(item.agentOwnerId, channel.workspace_id),
      invokerId: item.invokerId,
      invokerName: await ops.accountLabelAsync(item.invokerId, channel.workspace_id),
      originMessageId: item.originMessageId,
      status: item.status,
      queueCount: item.queueCount,
      stepLabel: item.stepLabel,
      canCancel:
        viewerAccountId === 'local' ||
        viewerAccountId === item.invokerId ||
        viewerAccountId === item.agentOwnerId ||
        isAdmin,
    })
  }
  return out
}

export async function getRunDetailAsync(
  ops: ChannelOpsContext,
  channelId: string,
  runId: string,
): Promise<ChannelRunDetail> {
  const { accountId } = ops.access.currentActorIds()
  const channel = await ops.requireChannelRowAsync(channelId, accountId)
  const driver = ops.wsDriver(channel.workspace_id)
  const p = createSqlParams(driver.dialect)
  const row = await queryOneNativeOrFallback<RunRow>(
    driver,
    `SELECT * FROM channel_agent_runs WHERE id = ${p.add(runId)} AND channel_id = ${p.add(channelId)}`,
    p.params,
  )
  if (!row) throw new Error('unknown run')
  const isOwner = accountId === 'local' || row.agent_owner_id === accountId || row.agent_owner_id === 'local'
  const isInvoker = row.invoker_id === accountId
  const viewerRole: 'owner' | 'invoker' | 'member' = isOwner ? 'owner' : isInvoker ? 'invoker' : 'member'
  const live = ops.runner.snapshotLiveRunState(channelId, row.agent_id, runId)
  const rawEvents = live?.events ?? safeJsonParse<ChannelRunEvent[]>(row.events_json, [])
  const meta = await ops.agentMetaAsync(row.agent_id)
  const status = (live?.status ?? row.status) as ChannelRunStatus
  return {
    id: row.id,
    channelId: row.channel_id,
    agentId: row.agent_id,
    agentName: meta.name,
    ...(meta.mascot ? { agentMascot: meta.mascot } : {}),
    agentOwnerId: row.agent_owner_id,
    agentOwnerName: await ops.accountLabelAsync(row.agent_owner_id, channel.workspace_id),
    invokerId: row.invoker_id,
    invokerName: await ops.accountLabelAsync(row.invoker_id, channel.workspace_id),
    originMessageId: row.origin_message_id,
    replyMessageId: row.reply_message_id,
    status,
    viewerRole,
    canCancel:
      (status === 'queued' || status === 'running' || status === 'waiting_approval') &&
      (isOwner || isInvoker || (await ops.canManageChannelAsync(channel, accountId))),
    events: redactChannelRunEvents(rawEvents, viewerRole),
    error: viewerRole === 'member' && row.error ? '执行失败' : row.error,
    createdAt: Number(row.created_at),
    finishedAt: Number(row.finished_at),
  }
}

export async function cancelRunAsync(
  ops: ChannelOpsContext,
  channelId: string,
  runId: string,
): Promise<{ ok: true; runId: string }> {
  const { accountId } = ops.access.currentActorIds()
  const channel = await ops.requireChannelRowAsync(channelId, accountId)
  const driver = ops.wsDriver(channel.workspace_id)
  const p = createSqlParams(driver.dialect)
  const row = await queryOneNativeOrFallback<RunRow>(
    driver,
    `SELECT * FROM channel_agent_runs WHERE id = ${p.add(runId)} AND channel_id = ${p.add(channelId)}`,
    p.params,
  )
  if (!row) throw new Error('unknown run')
  const allowed =
    accountId === 'local' ||
    row.invoker_id === accountId ||
    row.agent_owner_id === accountId ||
    (await ops.canManageChannelAsync(channel, accountId))
  if (!allowed) throw new Error('permission denied: 仅本次触发者、Agent 归属人或群主可中止')
  const cancelledInMemory = ops.runner.cancelLiveRun(channelId, runId)
  if (
    cancelledInMemory.removedFromQueue ||
    (!cancelledInMemory.found && (row.status === 'queued' || row.status === 'running' || row.status === 'waiting_approval'))
  ) {
    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_agent_runs SET status = 'cancelled', finished_at = ${pu.add(Date.now())} WHERE id = ${pu.add(runId)}`,
      pu.params,
    )
  }
  return { ok: true, runId }
}

export async function buildRoomContextAsync(
  ops: ChannelOpsContext,
  channelId: string,
  workspaceId: string,
): Promise<ActorRoomContext> {
  const driver = ops.wsDriver(workspaceId)
  const p = createSqlParams(driver.dialect)
  const ch = await queryOneNativeOrFallback<{ access_mode?: string }>(
    driver,
    `SELECT access_mode FROM channels WHERE id = ${p.add(channelId)}`,
    p.params,
  )
  const audience = await ops.channelHumanAccountIdsAsync(channelId, workspaceId, ch?.access_mode === 'workspace')
  const store = ops.asyncAccountStore()
  let hasExternalMember = false
  if (workspaceId && store?.authorization) {
    for (const accId of audience) {
      if (accId === 'local') continue
      const kind = await store.authorization.membershipKindAsync?.(accId, workspaceId)
      if (kind === 'external' || kind === 'guest') {
        hasExternalMember = true
        break
      }
    }
  }
  return {
    channelId,
    denyPersonal: true,
    hasExternalMember,
    audienceAccountIds: audience.filter((id) => id && id !== 'local'),
  }
}

export async function defaultNameForChannelAsync(
  ops: ChannelOpsContext,
  channelId: string,
  workspaceId?: string,
): Promise<string> {
  const rows = await ops.loadMemberRowsAsync(channelId, workspaceId)
  const humanNames: string[] = []
  const agentNames: string[] = []
  for (const r of rows) {
    if (r.member_type === 'agent') {
      agentNames.push((await ops.agentMetaAsync(r.member_id)).name)
    } else {
      humanNames.push(await ops.accountLabelAsync(r.member_id, workspaceId))
    }
  }
  return buildDefaultChannelName(humanNames, agentNames)
}

export async function syncChannelToAgentAsync(
  ops: ChannelOpsContext,
  channelId: string,
  agentId: string,
  messageId?: string,
): Promise<{ ok: true; agentId: string; syncedText: string }> {
  const { accountId } = ops.access.currentActorIds()
  const row = await ops.requireChannelRowAsync(channelId, accountId)
  const cleanAgentId = String(agentId ?? '').trim()
  if (!cleanAgentId) throw new Error('Agent ID 不能为空')
  const meta = await ops.agentMetaAsync(cleanAgentId)
  const isOwner = accountId === 'local' || meta.ownerAccountId === 'local' || meta.ownerAccountId === accountId
  if (!isOwner) {
    throw new Error('permission denied: 仅 Agent 归属人可将群聊结论同步回自己的 Agent')
  }

  const driver = ops.wsDriver(row.workspace_id)
  let noteBody = ''
  const cleanMsgId = String(messageId ?? '').trim()
  if (cleanMsgId) {
    const p = createSqlParams(driver.dialect)
    const target = await queryOneNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages WHERE id = ${p.add(cleanMsgId)} AND channel_id = ${p.add(channelId)} AND ephemeral_to = ''`,
      p.params,
    )
    if (!target) throw new Error('未找到对应的群聊消息')
    const speaker =
      target.sender_type === 'agent'
        ? (await ops.agentMetaAsync(target.sender_id)).name
        : target.sender_type === 'account'
          ? await ops.accountLabelAsync(target.sender_id, row.workspace_id)
          : '系统'
    noteBody = `[来自聊天「#${row.name}」的同步结论 · ${speaker}]\n${target.text.trim()}`
  } else {
    const p = createSqlParams(driver.dialect)
    const recent = await queryNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM (
         SELECT * FROM channel_messages
         WHERE channel_id = ${p.add(channelId)} AND ephemeral_to = '' AND sender_type IN ('account', 'agent')
         ORDER BY seq DESC LIMIT 10
       ) AS sub ORDER BY seq ASC`,
      p.params,
    )
    if (recent.length === 0) throw new Error('当前聊天暂无可同步的消息')
    const lines: string[] = []
    for (const m of recent) {
      const speaker =
        m.sender_type === 'agent'
          ? (await ops.agentMetaAsync(m.sender_id)).name
          : await ops.accountLabelAsync(m.sender_id, row.workspace_id)
      lines.push(`- ${speaker}: ${m.text.replace(/\s+/g, ' ').trim().slice(0, 220)}`)
    }
    noteBody = `[来自聊天「#${row.name}」的手动同步摘要]\n${lines.join('\n')}`
  }

  const sessions = ops.access.ctx.sessions as
    | { append?: (id: string, body: { type: 'user/message'; text: string; kind: 'inject' }) => Promise<unknown> }
    | undefined
  if (typeof sessions?.append !== 'function') {
    throw new Error('当前环境不支持写回代理会话')
  }
  await sessions.append(cleanAgentId, {
    type: 'user/message',
    text: noteBody,
    kind: 'inject',
  })
  return { ok: true, agentId: cleanAgentId, syncedText: noteBody }
}

export async function summarizeChannelAsync(
  ops: ChannelOpsContext,
  channelId: string,
  resolveLlmClient: ChannelLlmResolver,
  opts?: { unreadOnly?: boolean },
): Promise<{ summary: string; messageCount: number; scopeLabel: string }> {
  const { accountId } = ops.access.currentActorIds()
  const ch = await ops.requireChannelRowAsync(channelId, accountId)
  const driver = ops.wsDriver(ch.workspace_id)
  const pm = createSqlParams(driver.dialect)
  const memberRow = await queryOneNativeOrFallback<{ last_read_seq?: number }>(
    driver,
    `SELECT last_read_seq FROM channel_members WHERE channel_id = ${pm.add(channelId)} AND member_type = 'account' AND member_id = ${pm.add(accountId)}`,
    pm.params,
  )
  const lastReadSeq = Number(memberRow?.last_read_seq ?? 0)
  let rows: MessageRow[] = []
  let scopeLabel = '近期消息'
  if (opts?.unreadOnly && lastReadSeq > 0) {
    const pu = createSqlParams(driver.dialect)
    rows = await queryNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages
       WHERE channel_id = ${pu.add(channelId)} AND ephemeral_to = '' AND deleted_at = 0 AND seq > ${pu.add(lastReadSeq)}
       ORDER BY seq ASC LIMIT 40`,
      pu.params,
    )
    if (rows.length > 0) scopeLabel = '未读消息'
  }
  if (rows.length === 0) {
    const pr = createSqlParams(driver.dialect)
    rows = await queryNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM (
         SELECT * FROM channel_messages
         WHERE channel_id = ${pr.add(channelId)} AND ephemeral_to = '' AND deleted_at = 0
         ORDER BY seq DESC LIMIT 30
       ) AS sub ORDER BY seq ASC`,
      pr.params,
    )
  }
  if (rows.length === 0) {
    return { summary: '当前聊天暂无可总结的消息。', messageCount: 0, scopeLabel }
  }
  const speakers: string[] = []
  for (const r of rows) {
    const rMeta = safeJsonParse<ChannelMessageMeta>(r.meta_json, {})
    if (r.sender_type === 'agent') speakers.push((await ops.agentMetaAsync(r.sender_id)).name)
    else if (r.sender_type === 'account') speakers.push(await ops.accountLabelAsync(r.sender_id, ch.workspace_id))
    else if (r.sender_type === 'webhook') speakers.push(ops.access.webhookLabel(r.sender_id, rMeta.webhookName))
    else speakers.push('系统')
  }
  const viewerName = await ops.accountLabelAsync(accountId, ch.workspace_id)
  const transcript = rows
    .map((r, idx) => {
      const threadTag = r.thread_root_id ? '[话题回复] ' : ''
      return `- ${threadTag}${speakers[idx]}: ${r.text.replace(/\s+/g, ' ').trim().slice(0, 260)}`
    })
    .join('\n')

  try {
    const llm = resolveLlmClient('', accountId, accountId)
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
  const offset = Math.max(0, rows.length - 8)
  const fallbackLines = rows.slice(offset).map((r, i) => {
    return `- **${speakers[offset + i]}**：${r.text.replace(/\s+/g, ' ').trim().slice(0, 140) || '[附件]'}`
  })
  return {
    summary: `### #${ch.name} · ${scopeLabel}摘要（共 ${rows.length} 条）\n\n${fallbackLines.join('\n')}`,
    messageCount: rows.length,
    scopeLabel,
  }
}

async function applyChannelAutoNameAsync(
  ops: ChannelOpsContext,
  channelId: string,
  row: ChannelRow,
  accountId: string,
  nextName: string,
): Promise<ChannelSummary> {
  const clean = nextName.trim().slice(0, 80)
  if (!clean || clean === row.name) return toSummaryAsync(ops, row, accountId)
  const driver = ops.wsDriver(row.workspace_id)
  const now = Date.now()
  const p = createSqlParams(driver.dialect)
  await executeNativeOrFallback(
    driver,
    `UPDATE channels SET name = ${p.add(clean)}, updated_at = ${p.add(now)} WHERE id = ${p.add(channelId)}`,
    p.params,
  )
  const updatedRow = await ops.requireChannelRowAsync(channelId, accountId, row.workspace_id)
  const updated = await toSummaryAsync(ops, updatedRow, accountId)
  await ops.broadcastToChannelAsync(channelId, row.workspace_id, 'channel/updated', { channel: updated })
  return updated
}

export async function autoNameChannelAsync(
  ops: ChannelOpsContext,
  channelId: string,
  resolveLlmClient: ChannelLlmResolver,
): Promise<ChannelSummary> {
  const { accountId } = ops.access.currentActorIds()
  const row = await ops.requireChannelRowAsync(channelId, accountId)
  if (row.kind === 'dm') return toSummaryAsync(ops, row, accountId)
  const driver = ops.wsDriver(row.workspace_id)
  const p = createSqlParams(driver.dialect)
  const msgs = await queryNativeOrFallback<{ sender_type: string; sender_id: string; text: string }>(
    driver,
    `SELECT sender_type, sender_id, text FROM channel_messages
     WHERE channel_id = ${p.add(channelId)} AND ephemeral_to = '' AND sender_type IN ('account', 'agent')
     ORDER BY seq ASC LIMIT 12`,
    p.params,
  )
  if (msgs.length === 0) {
    const fallback = await defaultNameForChannelAsync(ops, channelId, row.workspace_id)
    return applyChannelAutoNameAsync(ops, channelId, row, accountId, fallback)
  }

  const lines: string[] = []
  for (const m of msgs) {
    const who =
      m.sender_type === 'agent'
        ? (await ops.agentMetaAsync(m.sender_id)).name
        : await ops.accountLabelAsync(m.sender_id, row.workspace_id)
    lines.push(`${who}: ${m.text.slice(0, 200)}`)
  }
  const transcript = lines.join('\n')

  const fallbackFromText = async () => {
    const first = msgs.find((m) => m.text.trim())?.text ?? ''
    const stripped = first
      .replace(/@[^\s@]+/g, ' ')
      .replace(/[`*_#>\[\]()]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!stripped) return defaultNameForChannelAsync(ops, channelId, row.workspace_id)
    return stripped.length > 16 ? `${stripped.slice(0, 16)}…` : stripped
  }

  let generated = ''
  try {
    const llm = resolveLlmClient('', accountId, accountId)
    const res = await llm.chat(
      [
        {
          role: 'system',
          content:
            '你是聊天命名助手。请根据聊天记录生成一个简短准确的中文标题（4到12个字），不要加引号、书名号或多余解释，只输出标题本身。',
        },
        { role: 'user', content: transcript },
      ],
      [],
    )
    const raw = String(res?.content ?? '')
      .split(/\r?\n/)[0]
      ?.replace(/^[\s"'「」『』《》【】#*-]+|[\s"'「」『』《》【】。，,.!?！？]+$/g, '')
      .trim()
    if (raw && !raw.startsWith('未配置 API Key')) {
      generated = raw.slice(0, 24)
    }
  } catch {
    /* fallback below */
  }

  const nextName = generated || (await fallbackFromText())
  return applyChannelAutoNameAsync(ops, channelId, row, accountId, nextName)
}

export async function shouldAutoNameChannelAsync(
  ops: ChannelOpsContext,
  channelId: string,
  row: ChannelRow,
): Promise<boolean> {
  if (row.kind === 'dm') return false
  const driver = ops.wsDriver(row.workspace_id)
  const p = createSqlParams(driver.dialect)
  const countRow = await queryOneNativeOrFallback<{ cnt?: number }>(
    driver,
    `SELECT COUNT(*) AS cnt FROM channel_messages WHERE channel_id = ${p.add(channelId)} AND ephemeral_to = '' AND sender_type IN ('account', 'agent')`,
    p.params,
  )
  if (Number(countRow?.cnt ?? 0) < 2) return false
  const expectedDefault = await defaultNameForChannelAsync(ops, channelId, row.workspace_id)
  return row.name === expectedDefault
}
