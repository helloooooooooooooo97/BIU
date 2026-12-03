import { apiFetch } from '@biu/biu-ui/api-client'
import type {
  ChannelAccessMode,
  ChannelAgentContextMode,
  ChannelAttachment,
  ChannelDetailPayload,
  ChannelMemberType,
  ChannelMemberView,
  ChannelMention,
  ChannelMessageView,
  ChannelReactionSummary,
  ChannelRunDetail,
  ChannelSavedMessageView,
  ChannelSearchHit,
  ChannelSummary,
  ChannelThreadPayload,
  ChannelWebhookView,
  ForumPostStatus,
  GroupChannelKind,
} from '../shared/channel-types.ts'

export type BatchAddChannelMembersResult = {
  members: ChannelMemberView[]
  addedIds: string[]
  skippedExistingIds: string[]
  skippedForbiddenIds: string[]
}

export async function fetchChannelsListApi(): Promise<ChannelSummary[] | null> {
  const res = await apiFetch('/api/channels')
  if (!res.ok) return null
  const body = (await res.json()) as { channels?: ChannelSummary[] }
  return Array.isArray(body.channels) ? body.channels : []
}

export async function fetchChannelDetailApi(channelId: string): Promise<ChannelDetailPayload | null> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}`)
  if (!res.ok) return null
  return (await res.json()) as ChannelDetailPayload
}

export async function loadChannelWebhooks(channelId: string): Promise<ChannelWebhookView[]> {
  if (!channelId) return []
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/webhooks`)
  const body = (await res.json()) as { webhooks?: ChannelWebhookView[]; error?: string }
  if (!res.ok) throw new Error(body.error || '加载 Webhook 失败')
  return Array.isArray(body.webhooks) ? body.webhooks : []
}

export async function createChannelWebhook(
  channelId: string,
  input: { name: string; autoTriggerAgentId?: string },
): Promise<ChannelWebhookView> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/webhooks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })
  const body = (await res.json()) as { webhook?: ChannelWebhookView; error?: string }
  if (!res.ok || !body.webhook) throw new Error(body.error || '创建 Webhook 失败')
  return body.webhook
}

export async function updateChannelWebhook(
  channelId: string,
  webhookId: string,
  patch: { name?: string; enabled?: boolean; autoTriggerAgentId?: string },
): Promise<ChannelWebhookView> {
  const res = await apiFetch(
    `/api/channels/${encodeURIComponent(channelId)}/webhooks/${encodeURIComponent(webhookId)}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    },
  )
  const body = (await res.json()) as { webhook?: ChannelWebhookView; error?: string }
  if (!res.ok || !body.webhook) throw new Error(body.error || '更新 Webhook 失败')
  return body.webhook
}

export async function rotateChannelWebhook(
  channelId: string,
  webhookId: string,
): Promise<ChannelWebhookView> {
  const res = await apiFetch(
    `/api/channels/${encodeURIComponent(channelId)}/webhooks/${encodeURIComponent(webhookId)}/rotate`,
    { method: 'POST' },
  )
  const body = (await res.json()) as { webhook?: ChannelWebhookView; error?: string }
  if (!res.ok || !body.webhook) throw new Error(body.error || '重置密钥失败')
  return body.webhook
}

export async function testChannelWebhook(
  channelId: string,
  webhookId: string,
): Promise<{ message: ChannelMessageView; triggeredRunIds: string[] }> {
  const res = await apiFetch(
    `/api/channels/${encodeURIComponent(channelId)}/webhooks/${encodeURIComponent(webhookId)}/test`,
    { method: 'POST' },
  )
  const body = (await res.json()) as { message?: ChannelMessageView; triggeredRunIds?: string[]; error?: string }
  if (!res.ok || !body.message) throw new Error(body.error || '发送测试消息失败')
  return { message: body.message, triggeredRunIds: body.triggeredRunIds ?? [] }
}

export async function deleteChannelWebhook(channelId: string, webhookId: string): Promise<void> {
  const res = await apiFetch(
    `/api/channels/${encodeURIComponent(channelId)}/webhooks/${encodeURIComponent(webhookId)}`,
    { method: 'DELETE' },
  )
  const body = (await res.json().catch(() => ({}))) as { error?: string }
  if (!res.ok) throw new Error(body.error || '删除 Webhook 失败')
}

export async function postCreateChannelApi(input: {
  name?: string
  topic?: string
  kind?: GroupChannelKind
  accessMode?: ChannelAccessMode
  forumTags?: string[]
  memberAccountIds?: string[]
  agentIds?: string[]
  agentContextMode?: ChannelAgentContextMode
}): Promise<ChannelDetailPayload> {
  const res = await apiFetch('/api/channels', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })
  const body = (await res.json()) as ChannelDetailPayload & { error?: string }
  if (!res.ok) throw new Error(body.error || '创建聊天失败')
  return body
}

export async function patchChannelApi(
  channelId: string,
  patch: {
    name?: string
    topic?: string
    accessMode?: ChannelAccessMode
    kind?: GroupChannelKind
    forumTags?: string[]
  },
): Promise<ChannelSummary> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  })
  const body = (await res.json()) as { channel?: ChannelSummary; error?: string }
  if (!res.ok || !body.channel) throw new Error(body.error || '更新频道设置失败')
  return body.channel
}

export async function postAutoNameChannelApi(channelId: string): Promise<ChannelSummary> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/auto-name`, {
    method: 'POST',
  })
  const body = (await res.json()) as { channel?: ChannelSummary; error?: string }
  if (!res.ok || !body.channel) throw new Error(body.error || '自动命名失败')
  return body.channel
}

export async function postOpenOrCreateDmApi(targetAccountId: string): Promise<ChannelDetailPayload> {
  const res = await apiFetch('/api/channels/dm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ targetAccountId }),
  })
  const body = (await res.json()) as ChannelDetailPayload & { error?: string }
  if (!res.ok) throw new Error(body.error || '发起私聊失败')
  return body
}

export async function deleteChannelApi(channelId: string): Promise<void> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}`, { method: 'DELETE' })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error || '解散群聊失败')
  }
}

export async function postAddChannelMemberApi(
  channelId: string,
  memberType: ChannelMemberType,
  memberId: string,
  contextMode?: ChannelAgentContextMode,
): Promise<ChannelMemberView[]> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/members`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ memberType, memberId, ...(contextMode ? { contextMode } : {}) }),
  })
  const body = (await res.json()) as { members?: ChannelMemberView[]; error?: string }
  if (!res.ok) throw new Error(body.error || '添加失败')
  return body.members ?? []
}

export async function postAddChannelMembersApi(
  channelId: string,
  memberType: ChannelMemberType,
  memberIds: string[],
  contextMode?: ChannelAgentContextMode,
): Promise<BatchAddChannelMembersResult> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/members`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ memberType, memberIds, ...(contextMode ? { contextMode } : {}) }),
  })
  const body = (await res.json()) as Partial<BatchAddChannelMembersResult> & { error?: string }
  if (!res.ok) throw new Error(body.error || '批量导入失败')
  return {
    members: body.members ?? [],
    addedIds: body.addedIds ?? [],
    skippedExistingIds: body.skippedExistingIds ?? [],
    skippedForbiddenIds: body.skippedForbiddenIds ?? [],
  }
}

export async function patchChannelAgentContextModeApi(
  channelId: string,
  agentId: string,
  contextMode: ChannelAgentContextMode,
): Promise<ChannelMemberView[]> {
  const res = await apiFetch(
    `/api/channels/${encodeURIComponent(channelId)}/members/agent/${encodeURIComponent(agentId)}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contextMode }),
    },
  )
  const body = (await res.json()) as { members?: ChannelMemberView[]; error?: string }
  if (!res.ok) throw new Error(body.error || '更新上下文模式失败')
  return body.members ?? []
}

export async function syncChannelToAgent(
  channelId: string,
  agentId: string,
  messageId?: string,
): Promise<{ ok: true; agentId: string; syncedText: string }> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/sync-to-agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agentId, ...(messageId ? { messageId } : {}) }),
  })
  const body = (await res.json()) as { ok?: true; agentId?: string; syncedText?: string; error?: string }
  if (!res.ok || !body.ok) throw new Error(body.error || '同步到代理失败')
  return { ok: true, agentId: body.agentId ?? agentId, syncedText: body.syncedText ?? '' }
}

export async function deleteChannelMemberApi(
  channelId: string,
  memberType: ChannelMemberType,
  memberId: string,
): Promise<ChannelMemberView[]> {
  const res = await apiFetch(
    `/api/channels/${encodeURIComponent(channelId)}/members/${memberType}/${encodeURIComponent(memberId)}`,
    { method: 'DELETE' },
  )
  const body = (await res.json()) as { members?: ChannelMemberView[]; error?: string }
  if (!res.ok) throw new Error(body.error || '移除失败')
  return body.members ?? []
}

export async function postChannelMessageApi(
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
  },
): Promise<{ message: ChannelMessageView; triggeredRunIds: string[] }> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })
  const body = (await res.json()) as { message?: ChannelMessageView; triggeredRunIds?: string[]; error?: string }
  if (!res.ok || !body.message) throw new Error(body.error || '发送失败')
  return { message: body.message, triggeredRunIds: body.triggeredRunIds ?? [] }
}

export async function fetchChannelThreadApi(
  channelId: string,
  rootMsgId: string,
): Promise<ChannelThreadPayload | null> {
  const res = await apiFetch(
    `/api/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(rootMsgId)}`,
  )
  if (!res.ok) return null
  const payload = (await res.json()) as ChannelThreadPayload
  return payload?.root?.id ? payload : null
}

export async function postChannelThreadFollowApi(
  channelId: string,
  rootMsgId: string,
  follow: boolean,
): Promise<{ rootId: string; following: boolean; channel?: ChannelSummary }> {
  const res = await apiFetch(
    `/api/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(rootMsgId)}/follow`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ follow }),
    },
  )
  const body = (await res.json().catch(() => ({}))) as {
    ok?: true
    channelId?: string
    rootId?: string
    following?: boolean
    channel?: ChannelSummary
    error?: string
  }
  if (!res.ok) throw new Error(body.error || (follow ? '关注讨论串失败' : '取消关注失败'))
  return {
    rootId: body.rootId || rootMsgId,
    following: typeof body.following === 'boolean' ? body.following : follow,
    ...(body.channel ? { channel: body.channel } : {}),
  }
}

export async function summarizeChannel(
  channelId: string,
  unreadOnly = false,
): Promise<{ summary: string; messageCount: number; scopeLabel: string }> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/summarize`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ unreadOnly }),
  })
  const body = (await res.json()) as { summary?: string; messageCount?: number; scopeLabel?: string; error?: string }
  if (!res.ok) throw new Error(body.error || '总结聊天失败')
  return {
    summary: body.summary ?? '',
    messageCount: Number(body.messageCount ?? 0),
    scopeLabel: body.scopeLabel ?? '近期消息',
  }
}

export async function saveChannelContentAsPage(
  title: string,
  content: string,
): Promise<{ id: string; title: string }> {
  const cleanTitle = title.trim().slice(0, 80) || '聊天记录沉淀'
  const res = await apiFetch('/api/db/create', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      path: '/pages',
      records: [{ title: cleanTitle, content }],
      scope: 'workspace',
    }),
  })
  const body = (await res.json().catch(() => ({}))) as {
    ids?: string[]
    items?: Array<{ id?: string; value?: { id?: string } }>
    error?: string
  }
  if (!res.ok) throw new Error(body.error || '保存为页面失败')
  const id = String(body.ids?.[0] ?? body.items?.[0]?.id ?? body.items?.[0]?.value?.id ?? '').trim()
  if (!id) throw new Error('保存为页面失败：未返回页面 ID')
  return { id, title: cleanTitle }
}

function defaultUploadName(file: File): string {
  const raw = (file.name || '').trim()
  if (raw) return raw
  const mime = (file.type || '').toLowerCase()
  if (mime === 'image/png') return 'image.png'
  if (mime === 'image/jpeg' || mime === 'image/jpg') return 'image.jpg'
  if (mime === 'image/gif') return 'image.gif'
  if (mime === 'image/webp') return 'image.webp'
  if (mime === 'image/svg+xml') return 'image.svg'
  return 'attachment.bin'
}

export async function uploadChannelAttachment(channelId: string, file: File): Promise<ChannelAttachment> {
  const name = encodeURIComponent(defaultUploadName(file))
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/uploads?name=${name}`, {
    method: 'POST',
    headers: { 'content-type': file.type || 'application/octet-stream' },
    body: file,
  })
  const body = (await res.json().catch(() => ({}))) as { attachment?: ChannelAttachment; error?: string }
  if (!res.ok || !body.attachment) throw new Error(body.error || '上传附件失败')
  return body.attachment
}

export async function patchChannelMessageApi(
  channelId: string,
  messageId: string,
  patch: Record<string, unknown>,
  fallbackError: string,
): Promise<ChannelMessageView> {
  const res = await apiFetch(
    `/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    },
  )
  const body = (await res.json()) as { message?: ChannelMessageView; error?: string }
  if (!res.ok || !body.message) throw new Error(body.error || fallbackError)
  return body.message
}

export async function deleteChannelMessageApi(channelId: string, messageId: string): Promise<ChannelMessageView> {
  const res = await apiFetch(
    `/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
    { method: 'DELETE' },
  )
  const body = (await res.json()) as { message?: ChannelMessageView; error?: string }
  if (!res.ok || !body.message) throw new Error(body.error || '撤回消息失败')
  return body.message
}

export async function postChannelReadApi(channelId: string, seq?: number): Promise<void> {
  await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/read`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(typeof seq === 'number' ? { seq } : {}),
  })
}

export async function fetchChannelMessagesPageApi(
  channelId: string,
  query: string,
): Promise<{ messages: ChannelMessageView[]; hasMore: boolean } | null> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/messages?${query}`)
  if (!res.ok) return null
  const body = (await res.json()) as { messages?: ChannelMessageView[]; hasMore?: boolean }
  return {
    messages: Array.isArray(body.messages) ? body.messages : [],
    hasMore: Boolean(body.hasMore),
  }
}

export async function postChannelReactionApi(
  channelId: string,
  messageId: string,
  emoji: string,
): Promise<ChannelReactionSummary[]> {
  const res = await apiFetch(
    `/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ emoji }),
    },
  )
  const body = (await res.json()) as { reactions?: ChannelReactionSummary[]; error?: string }
  if (!res.ok) throw new Error(body.error || '操作表情失败')
  return Array.isArray(body.reactions) ? body.reactions : []
}

export async function postChannelPinMessageApi(channelId: string, messageId: string): Promise<ChannelMessageView> {
  const res = await apiFetch(
    `/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/pin`,
    { method: 'POST' },
  )
  const body = (await res.json()) as { message?: ChannelMessageView; error?: string }
  if (!res.ok || !body.message) throw new Error(body.error || '置顶操作失败')
  return body.message
}

export async function loadChannelPins(channelId: string): Promise<ChannelMessageView[]> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/pins`)
  if (!res.ok) return []
  const body = (await res.json()) as { messages?: ChannelMessageView[] }
  return Array.isArray(body.messages) ? body.messages : []
}

export async function postChannelSaveMessageApi(channelId: string, messageId: string): Promise<boolean> {
  const res = await apiFetch(
    `/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/save`,
    { method: 'POST' },
  )
  const body = (await res.json()) as { saved?: boolean; messageId?: string; error?: string }
  if (!res.ok) throw new Error(body.error || '收藏操作失败')
  return Boolean(body.saved)
}

export async function loadSavedChannelMessages(): Promise<ChannelSavedMessageView[]> {
  const res = await apiFetch('/api/channels/saved')
  if (!res.ok) return []
  const body = (await res.json()) as { items?: ChannelSavedMessageView[] }
  return Array.isArray(body.items) ? body.items : []
}

export async function searchChannelMessages(opts: {
  q: string
  channelId?: string
  senderId?: string
  limit?: number
}): Promise<ChannelSearchHit[]> {
  const q = opts.q.trim()
  if (!q) return []
  const params = new URLSearchParams({ q })
  if (opts.channelId) params.set('channelId', opts.channelId)
  if (opts.senderId) params.set('senderId', opts.senderId)
  if (opts.limit) params.set('limit', String(opts.limit))
  const res = await apiFetch(`/api/channels/search?${params.toString()}`)
  if (!res.ok) return []
  const body = (await res.json()) as { hits?: ChannelSearchHit[] }
  return Array.isArray(body.hits) ? body.hits : []
}

export async function patchChannelPreferencesApi(
  channelId: string,
  patch: { muted?: boolean; pinned?: boolean; hidden?: boolean },
): Promise<ChannelSummary> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/preferences`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  })
  const body = (await res.json()) as { channel?: ChannelSummary; error?: string }
  if (!res.ok || !body.channel) throw new Error(body.error || '更新偏好失败')
  return body.channel
}

export async function postLeaveChannelApi(channelId: string): Promise<void> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/leave`, { method: 'POST' })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error || '退出聊天失败')
  }
}

export async function notifyChannelTyping(channelId: string): Promise<void> {
  if (!channelId) return
  try {
    await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/typing`, { method: 'POST' })
  } catch {
    /* ignore */
  }
}

export async function fetchChannelRunApi(channelId: string, runId: string): Promise<ChannelRunDetail | null> {
  const res = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/runs/${encodeURIComponent(runId)}`)
  if (!res.ok) return null
  const body = (await res.json()) as { run?: ChannelRunDetail }
  return body.run ?? null
}

export async function cancelChannelRun(channelId: string, runId: string): Promise<void> {
  const res = await apiFetch(
    `/api/channels/${encodeURIComponent(channelId)}/runs/${encodeURIComponent(runId)}/cancel`,
    { method: 'POST' },
  )
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error || '取消失败')
  }
}

export async function decideChannelApproval(approvalId: string, allow: boolean): Promise<void> {
  const res = await apiFetch(`/api/approvals/${encodeURIComponent(approvalId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ allow }),
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error || '审批操作失败')
  }
}
