import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import { allocateRecordId } from '@biu/type-file-system'
import {
  normalizeChannelKind,
  type ChannelMessageMeta,
  type ChannelMessageView,
  type ChannelWebhookView,
  type ForumPostStatus,
} from '../../shared/channel-types.ts'
import {
  deriveForumPostTitle,
  formatIncomingWebhookText,
  generateWebhookToken,
  webhookPathForToken,
  type ChannelRow,
  type WebhookRow,
} from '../channel-types.ts'
import type { ChannelOpsContext } from './context.ts'
import { insertMessageAsync } from './messages.ts'

async function toWebhookViewAsync(
  ops: ChannelOpsContext,
  row: WebhookRow,
  channel: ChannelRow,
  viewerAccountId: string,
): Promise<ChannelWebhookView> {
  const canManage =
    (await ops.canManageChannelAsync(channel, viewerAccountId)) ||
    (Boolean(viewerAccountId) && (viewerAccountId === 'local' || row.created_by === viewerAccountId))
  const autoAgentId = String(row.auto_trigger_agent_id ?? '').trim()
  const autoAgentName = autoAgentId ? (await ops.agentMetaAsync(autoAgentId)).name : undefined
  return {
    id: row.id,
    channelId: row.channel_id,
    name: row.name,
    token: canManage ? row.token : '',
    url: canManage ? webhookPathForToken(row.token) : '',
    enabled: Number(row.enabled ?? 0) > 0,
    ...(autoAgentId ? { autoTriggerAgentId: autoAgentId, autoTriggerAgentName: autoAgentName } : {}),
    createdBy: row.created_by,
    createdByName: await ops.accountLabelAsync(row.created_by, channel.workspace_id),
    canManage,
    lastUsedAt: Number(row.last_used_at ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

async function requireEditableWebhookAsync(ops: ChannelOpsContext, channelId: string, webhookId: string) {
  const { accountId } = ops.access.currentActorIds()
  const channel = await ops.requireChannelRowAsync(channelId, accountId)
  const driver = ops.wsDriver(channel.workspace_id)
  const p = createSqlParams(driver.dialect)
  const webhook = await queryOneNativeOrFallback<WebhookRow>(
    driver,
    `SELECT * FROM channel_webhooks WHERE id = ${p.add(webhookId)} AND channel_id = ${p.add(channelId)}`,
    p.params,
  )
  if (!webhook) throw new Error('not found: 未找到对应的 Webhook')
  const isCreator = accountId === 'local' || webhook.created_by === accountId
  if (!isCreator && !(await ops.canManageChannelAsync(channel, accountId))) {
    throw new Error('permission denied: 仅创建者或群管理员可管理该 Webhook')
  }
  return { channel, webhook, accountId, driver }
}

export async function listWebhooksAsync(
  ops: ChannelOpsContext,
  channelId: string,
): Promise<ChannelWebhookView[]> {
  const { accountId } = ops.access.currentActorIds()
  const ch = await ops.requireChannelRowAsync(channelId, accountId)
  const driver = ops.wsDriver(ch.workspace_id)
  const p = createSqlParams(driver.dialect)
  const rows = await queryNativeOrFallback<WebhookRow>(
    driver,
    `SELECT * FROM channel_webhooks WHERE channel_id = ${p.add(channelId)} ORDER BY created_at DESC`,
    p.params,
  )
  return Promise.all(rows.map((r) => toWebhookViewAsync(ops, r, ch, accountId)))
}

export async function createWebhookAsync(
  ops: ChannelOpsContext,
  channelId: string,
  input: { name: string; autoTriggerAgentId?: string },
): Promise<ChannelWebhookView> {
  const { accountId } = ops.access.currentActorIds()
  const ch = await ops.requireChannelRowAsync(channelId, accountId)
  if (ch.kind === 'dm') throw new Error('私聊暂不支持创建 Webhook，请在群聊中配置')
  const name = String(input.name ?? '').trim().slice(0, 48)
  if (!name) throw new Error('Webhook 名称不能为空')
  const autoTriggerAgentId = String(input.autoTriggerAgentId ?? '').trim()
  const driver = ops.wsDriver(ch.workspace_id)
  if (autoTriggerAgentId) {
    const pChk = createSqlParams(driver.dialect)
    const exists = await queryOneNativeOrFallback<{ ok?: number }>(
      driver,
      `SELECT 1 AS ok FROM channel_members WHERE channel_id = ${pChk.add(channelId)} AND member_type = 'agent' AND member_id = ${pChk.add(autoTriggerAgentId)} LIMIT 1`,
      pChk.params,
    )
    if (!exists) throw new Error('自动唤醒的 Agent 不在当前群聊中')
  }
  const id = allocateRecordId()
  const token = generateWebhookToken()
  const now = Date.now()
  const pi = createSqlParams(driver.dialect)
  await executeNativeOrFallback(
    driver,
    `INSERT INTO channel_webhooks
      (id, channel_id, workspace_id, name, token, enabled, auto_trigger_agent_id, created_by, last_used_at, created_at, updated_at)
     VALUES (${pi.add(id)}, ${pi.add(channelId)}, ${pi.add(ch.workspace_id)}, ${pi.add(name)}, ${pi.add(token)}, 1, ${pi.add(autoTriggerAgentId)}, ${pi.add(accountId)}, 0, ${pi.add(now)}, ${pi.add(now)})`,
    pi.params,
  )
  const ps = createSqlParams(driver.dialect)
  const created = (await queryOneNativeOrFallback<WebhookRow>(
    driver,
    `SELECT * FROM channel_webhooks WHERE id = ${ps.add(id)}`,
    ps.params,
  ))!
  return toWebhookViewAsync(ops, created, ch, accountId)
}

export async function updateWebhookAsync(
  ops: ChannelOpsContext,
  channelId: string,
  webhookId: string,
  patch: { name?: string; enabled?: boolean; autoTriggerAgentId?: string },
): Promise<ChannelWebhookView> {
  const { channel, webhook, accountId, driver } = await requireEditableWebhookAsync(ops, channelId, webhookId)
  const nextName = patch.name !== undefined ? String(patch.name).trim().slice(0, 48) : webhook.name
  if (!nextName) throw new Error('Webhook 名称不能为空')
  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : webhook.enabled
  let nextAgentId = webhook.auto_trigger_agent_id
  if (patch.autoTriggerAgentId !== undefined) {
    nextAgentId = String(patch.autoTriggerAgentId ?? '').trim()
    if (nextAgentId) {
      const pChk = createSqlParams(driver.dialect)
      const exists = await queryOneNativeOrFallback<{ ok?: number }>(
        driver,
        `SELECT 1 AS ok FROM channel_members WHERE channel_id = ${pChk.add(channelId)} AND member_type = 'agent' AND member_id = ${pChk.add(nextAgentId)} LIMIT 1`,
        pChk.params,
      )
      if (!exists) throw new Error('自动唤醒的 Agent 不在当前群聊中')
    }
  }
  const now = Date.now()
  const pu = createSqlParams(driver.dialect)
  await executeNativeOrFallback(
    driver,
    `UPDATE channel_webhooks SET name = ${pu.add(nextName)}, enabled = ${pu.add(nextEnabled)}, auto_trigger_agent_id = ${pu.add(nextAgentId)}, updated_at = ${pu.add(now)} WHERE id = ${pu.add(webhookId)} AND channel_id = ${pu.add(channelId)}`,
    pu.params,
  )
  const ps = createSqlParams(driver.dialect)
  const updated = (await queryOneNativeOrFallback<WebhookRow>(
    driver,
    `SELECT * FROM channel_webhooks WHERE id = ${ps.add(webhookId)}`,
    ps.params,
  ))!
  return toWebhookViewAsync(ops, updated, channel, accountId)
}

export async function rotateWebhookTokenAsync(
  ops: ChannelOpsContext,
  channelId: string,
  webhookId: string,
): Promise<ChannelWebhookView> {
  const { channel, accountId, driver } = await requireEditableWebhookAsync(ops, channelId, webhookId)
  const nextToken = generateWebhookToken()
  const now = Date.now()
  const pu = createSqlParams(driver.dialect)
  await executeNativeOrFallback(
    driver,
    `UPDATE channel_webhooks SET token = ${pu.add(nextToken)}, updated_at = ${pu.add(now)} WHERE id = ${pu.add(webhookId)} AND channel_id = ${pu.add(channelId)}`,
    pu.params,
  )
  const ps = createSqlParams(driver.dialect)
  const updated = (await queryOneNativeOrFallback<WebhookRow>(
    driver,
    `SELECT * FROM channel_webhooks WHERE id = ${ps.add(webhookId)}`,
    ps.params,
  ))!
  return toWebhookViewAsync(ops, updated, channel, accountId)
}

export async function deleteWebhookAsync(
  ops: ChannelOpsContext,
  channelId: string,
  webhookId: string,
): Promise<{ ok: true; id: string }> {
  const { driver } = await requireEditableWebhookAsync(ops, channelId, webhookId)
  const pd = createSqlParams(driver.dialect)
  await executeNativeOrFallback(
    driver,
    `DELETE FROM channel_webhooks WHERE id = ${pd.add(webhookId)} AND channel_id = ${pd.add(channelId)}`,
    pd.params,
  )
  return { ok: true, id: webhookId }
}

export async function receiveWebhookByTokenAsync(
  ops: ChannelOpsContext,
  rawToken: string,
  payload: {
    text?: unknown
    content?: unknown
    message?: unknown
    title?: unknown
    username?: unknown
    senderName?: unknown
    threadRootId?: unknown
    rawBody?: unknown
  },
): Promise<{ ok: true; message: ChannelMessageView; triggeredRunIds: string[] }> {
  const token = String(rawToken ?? '').trim()
  if (!token) throw new Error('not found: 无效的 Webhook')
  const driver = ops.wsDriver()
  const pw = createSqlParams(driver.dialect)
  const webhook = await queryOneNativeOrFallback<WebhookRow>(
    driver,
    `SELECT * FROM channel_webhooks WHERE token = ${pw.add(token)}`,
    pw.params,
  )
  if (!webhook) throw new Error('not found: 无效的 Webhook')
  if (!Number(webhook.enabled)) throw new Error('permission denied: 该 Webhook 已停用')
  const pc = createSqlParams(driver.dialect)
  const channel = await queryOneNativeOrFallback<ChannelRow>(
    driver,
    `SELECT * FROM channels WHERE id = ${pc.add(webhook.channel_id)}`,
    pc.params,
  )
  if (!channel) throw new Error('not found: 对应聊天不存在或已解散')
  const text = formatIncomingWebhookText(payload)
  if (!text) throw new Error('消息内容不能为空（请传 text / content / message 字段）')
  const overrideName =
    (typeof payload.username === 'string' && payload.username.trim()) ||
    (typeof payload.senderName === 'string' && payload.senderName.trim()) ||
    ''
  const displayName = (overrideName || webhook.name || 'Webhook').slice(0, 48)

  const deliver = async () => {
    let threadRootId = typeof payload.threadRootId === 'string' ? payload.threadRootId.trim() : ''
    if (threadRootId) {
      const pR = createSqlParams(driver.dialect)
      const rootRow = await queryOneNativeOrFallback<{
        id?: string
        thread_root_id?: string
        ephemeral_to?: string
      }>(
        driver,
        `SELECT id, thread_root_id, ephemeral_to FROM channel_messages WHERE id = ${pR.add(threadRootId)} AND channel_id = ${pR.add(channel.id)}`,
        pR.params,
      )
      if (!rootRow || rootRow.ephemeral_to) throw new Error('未找到对应的话题根消息')
      threadRootId = rootRow.thread_root_id?.trim() || rootRow.id!
    }
    const now = Date.now()
    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_webhooks SET last_used_at = ${pu.add(now)}, updated_at = ${pu.add(now)} WHERE id = ${pu.add(webhook.id)}`,
      pu.params,
    )
    const channelKind = normalizeChannelKind(channel.kind)
    const webhookMeta: ChannelMessageMeta = {
      kind: 'info',
      webhookId: webhook.id,
      webhookName: displayName,
      ...(channelKind === 'forum' && !threadRootId
        ? { postTitle: deriveForumPostTitle(payload.title, text, []), postStatus: 'open' as ForumPostStatus }
        : {}),
    }
    const message = await insertMessageAsync(
      ops,
      {
        channelId: channel.id,
        senderType: 'webhook',
        senderId: webhook.id,
        threadRootId,
        text,
        mentions: [],
        meta: webhookMeta,
      },
      channel.workspace_id,
    )
    const triggeredRunIds: string[] = []
    const autoAgentId = String(webhook.auto_trigger_agent_id ?? '').trim()
    if (autoAgentId) {
      const pAg = createSqlParams(driver.dialect)
      const agentInChannel = await queryOneNativeOrFallback<{ ok?: number }>(
        driver,
        `SELECT 1 AS ok FROM channel_members WHERE channel_id = ${pAg.add(channel.id)} AND member_type = 'agent' AND member_id = ${pAg.add(autoAgentId)} LIMIT 1`,
        pAg.params,
      )
      if (agentInChannel) {
        const invokerId = webhook.created_by || channel.created_by || 'local'
        const effectiveThreadRootId = threadRootId || (channelKind === 'forum' ? message.id : '')
        const runId = await ops.runner.enqueueAgentRunAsync({
          channelId: channel.id,
          workspaceId: channel.workspace_id,
          agentId: autoAgentId,
          invokerId,
          originMessageId: message.id,
          ...(effectiveThreadRootId ? { threadRootId: effectiveThreadRootId } : {}),
          senderName: `Webhook · ${displayName}`,
          text,
          hopCount: 0,
          visitedAgents: new Set(),
        })
        if (runId) triggeredRunIds.push(runId)
      }
    }
    return { ok: true as const, message, triggeredRunIds }
  }

  const withWs = () => (channel.workspace_id ? runWithRequestWorkspace(channel.workspace_id, deliver) : deliver())
  const invokerAccount = webhook.created_by && webhook.created_by !== 'local' ? webhook.created_by : ''
  return invokerAccount ? runWithAccount(invokerAccount, withWs) : withWs()
}

export async function testWebhookAsync(
  ops: ChannelOpsContext,
  channelId: string,
  webhookId: string,
): Promise<{ message: ChannelMessageView; triggeredRunIds: string[] }> {
  const { webhook } = await requireEditableWebhookAsync(ops, channelId, webhookId)
  if (!Number(webhook.enabled)) throw new Error('该 Webhook 已停用，请先启用后再发送测试消息')
  const result = await receiveWebhookByTokenAsync(ops, webhook.token, {
    title: `${webhook.name} · 连通性测试`,
    text: `这是一条来自 **${webhook.name}** 的测试推送，外部系统向该 Webhook URL 发送 \`POST\` 请求即可推送消息到此频道。`,
  })
  return { message: result.message, triggeredRunIds: result.triggeredRunIds }
}
