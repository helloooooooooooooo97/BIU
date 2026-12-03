import { runWithAccount, runWithRequestWorkspace } from '@biu/host-plugin-loader/data-dir'
import { allocateRecordId } from '@biu/type-file-system'
import {
  normalizeChannelKind,
  type ChannelMessageMeta,
  type ChannelMessageView,
  type ChannelWebhookView,
  type ForumPostStatus,
} from '../shared/channel-types.ts'
import type { ChannelAccessHelper } from './channel-access.ts'
import type { ChannelDbHandle } from './channel-db.ts'
import type { InsertMessageInput } from './channel-messages-repo.ts'
import {
  deriveForumPostTitle,
  formatIncomingWebhookText,
  generateWebhookToken,
  webhookPathForToken,
  type ChannelRow,
  type WebhookRow,
} from './channel-types.ts'

export type EnqueueAgentRunInput = {
  channelId: string
  workspaceId: string
  agentId: string
  invokerId: string
  originMessageId: string
  threadRootId?: string
  senderName: string
  text: string
  hopCount: number
  visitedAgents: Set<string>
}

export type ChannelWebhooksCallbacks = {
  insertMessage: (input: InsertMessageInput) => ChannelMessageView
  enqueueAgentRun: (opts: EnqueueAgentRunInput) => string | null
}

/** Incoming channel webhook CRUD, token rotation, testing, and public delivery. */
export class ChannelWebhooksRepo {
  constructor(
    private readonly dbHandle: ChannelDbHandle,
    private readonly access: ChannelAccessHelper,
    private readonly callbacks: ChannelWebhooksCallbacks,
  ) {}

  private toWebhookView(row: WebhookRow, channel: ChannelRow, viewerAccountId: string): ChannelWebhookView {
    const canManage =
      this.access.canManageChannel(channel, viewerAccountId) ||
      (Boolean(viewerAccountId) && (viewerAccountId === 'local' || row.created_by === viewerAccountId))
    const autoAgentId = String(row.auto_trigger_agent_id ?? '').trim()
    return {
      id: row.id,
      channelId: row.channel_id,
      name: row.name,
      token: canManage ? row.token : '',
      url: canManage ? webhookPathForToken(row.token) : '',
      enabled: Number(row.enabled ?? 0) > 0,
      ...(autoAgentId ? { autoTriggerAgentId: autoAgentId, autoTriggerAgentName: this.access.agentMeta(autoAgentId).name } : {}),
      createdBy: row.created_by,
      createdByName: this.access.accountLabel(row.created_by, channel.workspace_id),
      canManage,
      lastUsedAt: Number(row.last_used_at ?? 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  listWebhooks(channelId: string): ChannelWebhookView[] {
    const { accountId } = this.access.currentActorIds()
    const ch = this.access.requireChannelRow(channelId, accountId)
    const rows = this.dbHandle
      .db()
      .prepare(`SELECT * FROM channel_webhooks WHERE channel_id = ? ORDER BY created_at DESC`)
      .all(channelId) as WebhookRow[]
    return rows.map((r) => this.toWebhookView(r, ch, accountId))
  }

  createWebhook(
    channelId: string,
    input: { name: string; autoTriggerAgentId?: string },
  ): ChannelWebhookView {
    const { accountId } = this.access.currentActorIds()
    const ch = this.access.requireChannelRow(channelId, accountId)
    if (ch.kind === 'dm') throw new Error('私聊暂不支持创建 Webhook，请在群聊中配置')
    const name = String(input.name ?? '').trim().slice(0, 48)
    if (!name) throw new Error('Webhook 名称不能为空')
    const autoTriggerAgentId = String(input.autoTriggerAgentId ?? '').trim()
    const db = this.dbHandle.db()
    if (autoTriggerAgentId) {
      const exists = db
        .prepare(
          `SELECT 1 FROM channel_members WHERE channel_id = ? AND member_type = 'agent' AND member_id = ? LIMIT 1`,
        )
        .get(channelId, autoTriggerAgentId)
      if (!exists) throw new Error('自动唤醒的 Agent 不在当前群聊中')
    }
    const id = allocateRecordId()
    const token = generateWebhookToken()
    const now = Date.now()
    db.prepare(
      `INSERT INTO channel_webhooks
        (id, channel_id, workspace_id, name, token, enabled, auto_trigger_agent_id, created_by, last_used_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, 0, ?, ?)`,
    ).run(id, channelId, ch.workspace_id, name, token, autoTriggerAgentId, accountId, now, now)
    const created = db.prepare(`SELECT * FROM channel_webhooks WHERE id = ?`).get(id) as WebhookRow
    return this.toWebhookView(created, ch, accountId)
  }

  private requireEditableWebhook(channelId: string, webhookId: string): {
    channel: ChannelRow
    webhook: WebhookRow
    accountId: string
  } {
    const { accountId } = this.access.currentActorIds()
    const channel = this.access.requireChannelRow(channelId, accountId)
    const webhook = this.dbHandle
      .db()
      .prepare(`SELECT * FROM channel_webhooks WHERE id = ? AND channel_id = ?`)
      .get(webhookId, channelId) as WebhookRow | undefined
    if (!webhook) throw new Error('not found: 未找到对应的 Webhook')
    const isCreator = accountId === 'local' || webhook.created_by === accountId
    if (!isCreator && !this.access.canManageChannel(channel, accountId)) {
      throw new Error('permission denied: 仅创建者或群管理员可管理该 Webhook')
    }
    return { channel, webhook, accountId }
  }

  updateWebhook(
    channelId: string,
    webhookId: string,
    patch: { name?: string; enabled?: boolean; autoTriggerAgentId?: string },
  ): ChannelWebhookView {
    const { channel, webhook, accountId } = this.requireEditableWebhook(channelId, webhookId)
    const nextName = patch.name !== undefined ? String(patch.name).trim().slice(0, 48) : webhook.name
    if (!nextName) throw new Error('Webhook 名称不能为空')
    const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : webhook.enabled
    let nextAgentId = webhook.auto_trigger_agent_id
    const db = this.dbHandle.db()
    if (patch.autoTriggerAgentId !== undefined) {
      nextAgentId = String(patch.autoTriggerAgentId ?? '').trim()
      if (nextAgentId) {
        const exists = db
          .prepare(
            `SELECT 1 FROM channel_members WHERE channel_id = ? AND member_type = 'agent' AND member_id = ? LIMIT 1`,
          )
          .get(channelId, nextAgentId)
        if (!exists) throw new Error('自动唤醒的 Agent 不在当前群聊中')
      }
    }
    const now = Date.now()
    db.prepare(
      `UPDATE channel_webhooks
       SET name = ?, enabled = ?, auto_trigger_agent_id = ?, updated_at = ?
       WHERE id = ? AND channel_id = ?`,
    ).run(nextName, nextEnabled, nextAgentId, now, webhookId, channelId)
    const updated = db.prepare(`SELECT * FROM channel_webhooks WHERE id = ?`).get(webhookId) as WebhookRow
    return this.toWebhookView(updated, channel, accountId)
  }

  rotateWebhookToken(channelId: string, webhookId: string): ChannelWebhookView {
    const { channel, accountId } = this.requireEditableWebhook(channelId, webhookId)
    const nextToken = generateWebhookToken()
    const now = Date.now()
    const db = this.dbHandle.db()
    db.prepare(`UPDATE channel_webhooks SET token = ?, updated_at = ? WHERE id = ? AND channel_id = ?`).run(
      nextToken,
      now,
      webhookId,
      channelId,
    )
    const updated = db.prepare(`SELECT * FROM channel_webhooks WHERE id = ?`).get(webhookId) as WebhookRow
    return this.toWebhookView(updated, channel, accountId)
  }

  deleteWebhook(channelId: string, webhookId: string): { ok: true; id: string } {
    this.requireEditableWebhook(channelId, webhookId)
    this.dbHandle
      .db()
      .prepare(`DELETE FROM channel_webhooks WHERE id = ? AND channel_id = ?`)
      .run(webhookId, channelId)
    return { ok: true, id: webhookId }
  }

  testWebhook(channelId: string, webhookId: string): { message: ChannelMessageView; triggeredRunIds: string[] } {
    const { webhook } = this.requireEditableWebhook(channelId, webhookId)
    if (!Number(webhook.enabled)) throw new Error('该 Webhook 已停用，请先启用后再发送测试消息')
    const result = this.receiveWebhookByToken(webhook.token, {
      title: `${webhook.name} · 连通性测试`,
      text: `这是一条来自 **${webhook.name}** 的测试推送，外部系统向该 Webhook URL 发送 \`POST\` 请求即可推送消息到此频道。`,
    })
    return { message: result.message, triggeredRunIds: result.triggeredRunIds }
  }

  receiveWebhookByToken(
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
  ): { ok: true; message: ChannelMessageView; triggeredRunIds: string[] } {
    const token = String(rawToken ?? '').trim()
    if (!token) throw new Error('not found: 无效的 Webhook')
    const db = this.dbHandle.db()
    const webhook = db
      .prepare(`SELECT * FROM channel_webhooks WHERE token = ?`)
      .get(token) as WebhookRow | undefined
    if (!webhook) throw new Error('not found: 无效的 Webhook')
    if (!Number(webhook.enabled)) throw new Error('permission denied: 该 Webhook 已停用')

    const channel = db
      .prepare(`SELECT * FROM channels WHERE id = ?`)
      .get(webhook.channel_id) as ChannelRow | undefined
    if (!channel) throw new Error('not found: 对应聊天不存在或已解散')

    const text = formatIncomingWebhookText(payload)
    if (!text) throw new Error('消息内容不能为空（请传 text / content / message 字段）')

    const overrideName =
      (typeof payload.username === 'string' && payload.username.trim()) ||
      (typeof payload.senderName === 'string' && payload.senderName.trim()) ||
      ''
    const displayName = (overrideName || webhook.name || 'Webhook').slice(0, 48)

    const deliver = () => {
      let threadRootId = typeof payload.threadRootId === 'string' ? payload.threadRootId.trim() : ''
      if (threadRootId) {
        const rootRow = db
          .prepare(`SELECT id, thread_root_id, ephemeral_to FROM channel_messages WHERE id = ? AND channel_id = ?`)
          .get(threadRootId, channel.id) as { id?: string; thread_root_id?: string; ephemeral_to?: string } | undefined
        if (!rootRow || rootRow.ephemeral_to) throw new Error('未找到对应的话题根消息')
        threadRootId = rootRow.thread_root_id?.trim() || rootRow.id!
      }

      const now = Date.now()
      db.prepare(`UPDATE channel_webhooks SET last_used_at = ?, updated_at = ? WHERE id = ?`).run(now, now, webhook.id)

      const channelKind = normalizeChannelKind(channel.kind)
      const webhookMeta: ChannelMessageMeta = {
        kind: 'info',
        webhookId: webhook.id,
        webhookName: displayName,
        ...(channelKind === 'forum' && !threadRootId
          ? {
              postTitle: deriveForumPostTitle(payload.title, text, []),
              postStatus: 'open' as ForumPostStatus,
            }
          : {}),
      }

      const message = this.callbacks.insertMessage({
        channelId: channel.id,
        senderType: 'webhook',
        senderId: webhook.id,
        threadRootId,
        text,
        mentions: [],
        meta: webhookMeta,
      })

      const triggeredRunIds: string[] = []
      const autoAgentId = String(webhook.auto_trigger_agent_id ?? '').trim()
      if (autoAgentId) {
        const agentInChannel = db
          .prepare(
            `SELECT 1 FROM channel_members WHERE channel_id = ? AND member_type = 'agent' AND member_id = ? LIMIT 1`,
          )
          .get(channel.id, autoAgentId)
        if (agentInChannel) {
          const invokerId = webhook.created_by || channel.created_by || 'local'
          const effectiveThreadRootId = threadRootId || (channelKind === 'forum' ? message.id : '')
          const runId = this.callbacks.enqueueAgentRun({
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
}
