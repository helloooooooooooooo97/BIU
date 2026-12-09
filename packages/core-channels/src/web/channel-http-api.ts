import { callApiResult } from '@biu/web-client/typed-api'
import { CHANNEL_CONTRACTS, FSDB_CONTRACTS, SESSION_CONTRACTS } from '@biu/types/api-contracts'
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
import { tChannels } from './locales/index.ts'

export type BatchAddChannelMembersResult = {
  members: ChannelMemberView[]
  addedIds: string[]
  skippedExistingIds: string[]
  skippedForbiddenIds: string[]
}

function channelErrorMessage(body: Record<string, unknown>, fallback: string): string {
  return typeof body.error === 'string' && body.error ? body.error : fallback
}

export async function fetchChannelsListApi(): Promise<ChannelSummary[] | null> {
  const res = await callApiResult(CHANNEL_CONTRACTS.list)
  if (!res.ok) return null
  return Array.isArray(res.data.channels) ? (res.data.channels as unknown as ChannelSummary[]) : []
}

export async function fetchChannelDetailApi(channelId: string): Promise<ChannelDetailPayload | null> {
  const res = await callApiResult(CHANNEL_CONTRACTS.detail, { params: { id: channelId } })
  if (!res.ok) return null
  return res.data as unknown as ChannelDetailPayload
}

export async function loadChannelWebhooks(channelId: string): Promise<ChannelWebhookView[]> {
  if (!channelId) return []
  const res = await callApiResult(CHANNEL_CONTRACTS.listWebhooks, { params: { id: channelId } })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.loadWebhooks')))
  return Array.isArray(res.data.webhooks) ? (res.data.webhooks as unknown as ChannelWebhookView[]) : []
}

export async function createChannelWebhook(
  channelId: string,
  input: { name: string; autoTriggerAgentId?: string },
): Promise<ChannelWebhookView> {
  const res = await callApiResult(CHANNEL_CONTRACTS.createWebhook, {
    params: { id: channelId },
    body: input,
  })
  if (!res.ok || !res.data.webhook) {
    throw new Error(channelErrorMessage(res.ok ? res.data : res.body, tChannels('error.createWebhook')))
  }
  return res.data.webhook as unknown as ChannelWebhookView
}

export async function updateChannelWebhook(
  channelId: string,
  webhookId: string,
  patch: { name?: string; enabled?: boolean; autoTriggerAgentId?: string },
): Promise<ChannelWebhookView> {
  const res = await callApiResult(CHANNEL_CONTRACTS.updateWebhook, {
    params: { id: channelId, webhookId },
    body: patch,
  })
  if (!res.ok || !res.data.webhook) {
    throw new Error(channelErrorMessage(res.ok ? res.data : res.body, tChannels('error.updateWebhook')))
  }
  return res.data.webhook as unknown as ChannelWebhookView
}

export async function rotateChannelWebhook(
  channelId: string,
  webhookId: string,
): Promise<ChannelWebhookView> {
  const res = await callApiResult(CHANNEL_CONTRACTS.rotateWebhook, {
    params: { id: channelId, webhookId },
  })
  if (!res.ok || !res.data.webhook) {
    throw new Error(channelErrorMessage(res.ok ? res.data : res.body, tChannels('error.rotateWebhook')))
  }
  return res.data.webhook as unknown as ChannelWebhookView
}

export async function testChannelWebhook(
  channelId: string,
  webhookId: string,
): Promise<{ message: ChannelMessageView; triggeredRunIds: string[] }> {
  const res = await callApiResult(CHANNEL_CONTRACTS.testWebhook, {
    params: { id: channelId, webhookId },
  })
  if (!res.ok || !res.data.message) {
    throw new Error(channelErrorMessage(res.ok ? res.data : res.body, tChannels('error.testWebhook')))
  }
  return {
    message: res.data.message as unknown as ChannelMessageView,
    triggeredRunIds: res.data.triggeredRunIds ?? [],
  }
}

export async function deleteChannelWebhook(channelId: string, webhookId: string): Promise<void> {
  const res = await callApiResult(CHANNEL_CONTRACTS.deleteWebhook, {
    params: { id: channelId, webhookId },
    allowEmptyResponse: true,
  })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.deleteWebhook')))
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
  const res = await callApiResult(CHANNEL_CONTRACTS.create, { body: input })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.createChannel')))
  return res.data as unknown as ChannelDetailPayload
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
  const res = await callApiResult(CHANNEL_CONTRACTS.update, {
    params: { id: channelId },
    body: patch,
  })
  if (!res.ok || !res.data.channel) {
    throw new Error(channelErrorMessage(res.ok ? res.data : res.body, tChannels('error.updateChannel')))
  }
  return res.data.channel as unknown as ChannelSummary
}

export async function postAutoNameChannelApi(channelId: string): Promise<ChannelSummary> {
  const res = await callApiResult(CHANNEL_CONTRACTS.autoName, {
    params: { id: channelId },
  })
  if (!res.ok || !res.data.channel) {
    throw new Error(channelErrorMessage(res.ok ? res.data : res.body, tChannels('error.autoName')))
  }
  return res.data.channel as unknown as ChannelSummary
}

export async function postOpenOrCreateDmApi(targetAccountId: string): Promise<ChannelDetailPayload> {
  const res = await callApiResult(CHANNEL_CONTRACTS.openOrCreateDm, {
    body: { targetAccountId },
  })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.openDm')))
  return res.data as unknown as ChannelDetailPayload
}

export async function deleteChannelApi(channelId: string): Promise<void> {
  const res = await callApiResult(CHANNEL_CONTRACTS.remove, {
    params: { id: channelId },
    allowEmptyResponse: true,
  })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.deleteChannel')))
}

export async function postAddChannelMemberApi(
  channelId: string,
  memberType: ChannelMemberType,
  memberId: string,
  contextMode?: ChannelAgentContextMode,
): Promise<ChannelMemberView[]> {
  const res = await callApiResult(CHANNEL_CONTRACTS.addMembers, {
    params: { id: channelId },
    body: { memberType, memberId, ...(contextMode ? { contextMode } : {}) },
  })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.addMember')))
  return (res.data.members ?? []) as unknown as ChannelMemberView[]
}

export async function postAddChannelMembersApi(
  channelId: string,
  memberType: ChannelMemberType,
  memberIds: string[],
  contextMode?: ChannelAgentContextMode,
): Promise<BatchAddChannelMembersResult> {
  const res = await callApiResult(CHANNEL_CONTRACTS.addMembers, {
    params: { id: channelId },
    body: { memberType, memberIds, ...(contextMode ? { contextMode } : {}) },
  })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.batchImport')))
  return {
    members: (res.data.members ?? []) as unknown as ChannelMemberView[],
    addedIds: res.data.addedIds ?? [],
    skippedExistingIds: res.data.skippedExistingIds ?? [],
    skippedForbiddenIds: res.data.skippedForbiddenIds ?? [],
  }
}

export async function patchChannelAgentContextModeApi(
  channelId: string,
  agentId: string,
  contextMode: ChannelAgentContextMode,
): Promise<ChannelMemberView[]> {
  const res = await callApiResult(CHANNEL_CONTRACTS.updateAgentContextMode, {
    params: { id: channelId, agentId },
    body: { contextMode },
  })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.updateContextMode')))
  return (res.data.members ?? []) as unknown as ChannelMemberView[]
}

export async function syncChannelToAgent(
  channelId: string,
  agentId: string,
  messageId?: string,
): Promise<{ ok: true; agentId: string; syncedText: string }> {
  const res = await callApiResult(CHANNEL_CONTRACTS.syncToAgent, {
    params: { id: channelId },
    body: { agentId, ...(messageId ? { messageId } : {}) },
  })
  if (!res.ok || !res.data.ok) {
    throw new Error(channelErrorMessage(res.ok ? res.data : res.body, tChannels('error.syncToAgent')))
  }
  return { ok: true, agentId: res.data.agentId ?? agentId, syncedText: res.data.syncedText ?? '' }
}

export async function deleteChannelMemberApi(
  channelId: string,
  memberType: ChannelMemberType,
  memberId: string,
): Promise<ChannelMemberView[]> {
  const res = await callApiResult(CHANNEL_CONTRACTS.removeMember, {
    params: { id: channelId, type: memberType, memberId },
  })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.removeMember')))
  return (res.data.members ?? []) as unknown as ChannelMemberView[]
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
  const res = await callApiResult(CHANNEL_CONTRACTS.sendMessage, {
    params: { id: channelId },
    body: input,
  })
  if (!res.ok || !res.data.message) {
    throw new Error(channelErrorMessage(res.ok ? res.data : res.body, tChannels('error.sendMessage')))
  }
  return {
    message: res.data.message as unknown as ChannelMessageView,
    triggeredRunIds: res.data.triggeredRunIds ?? [],
  }
}

export async function fetchChannelThreadApi(
  channelId: string,
  rootMsgId: string,
): Promise<ChannelThreadPayload | null> {
  const res = await callApiResult(CHANNEL_CONTRACTS.getThread, {
    params: { id: channelId, rootMsgId },
  })
  if (!res.ok) return null
  const payload = res.data as unknown as ChannelThreadPayload
  return payload?.root?.id ? payload : null
}

export async function postChannelThreadFollowApi(
  channelId: string,
  rootMsgId: string,
  follow: boolean,
): Promise<{ rootId: string; following: boolean; channel?: ChannelSummary }> {
  const res = await callApiResult(CHANNEL_CONTRACTS.followThread, {
    params: { id: channelId, rootMsgId },
    body: { follow },
    allowEmptyResponse: true,
  })
  if (!res.ok) {
    throw new Error(channelErrorMessage(res.body, tChannels(follow ? 'error.followThread' : 'error.unfollowThread')))
  }
  return {
    rootId: res.data.rootId || rootMsgId,
    following: typeof res.data.following === 'boolean' ? res.data.following : follow,
    ...(res.data.channel ? { channel: res.data.channel as unknown as ChannelSummary } : {}),
  }
}

export async function summarizeChannel(
  channelId: string,
  unreadOnly = false,
): Promise<{ summary: string; messageCount: number; scopeLabel: string }> {
  const res = await callApiResult(CHANNEL_CONTRACTS.summarize, {
    params: { id: channelId },
    body: { unreadOnly },
  })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.summarize')))
  return {
    summary: res.data.summary ?? '',
    messageCount: Number(res.data.messageCount ?? 0),
    scopeLabel: res.data.scopeLabel ?? tChannels('summary.scopeRecent'),
  }
}

export async function saveChannelContentAsPage(
  title: string,
  content: string,
): Promise<{ id: string; title: string }> {
  const cleanTitle = title.trim().slice(0, 80) || tChannels('savePage.defaultTitle')
  const res = await callApiResult(FSDB_CONTRACTS.create, {
    body: {
      path: '/pages',
      records: [{ title: cleanTitle, content }],
      scope: 'workspace',
    },
  })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.savePage')))
  const data = res.data as {
    ids?: string[]
    items?: Array<{ id?: string; value?: { id?: string } }>
  }
  const id = String(data.ids?.[0] ?? data.items?.[0]?.id ?? data.items?.[0]?.value?.id ?? '').trim()
  if (!id) throw new Error(tChannels('error.savePageNoId'))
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
  const res = await callApiResult(CHANNEL_CONTRACTS.uploadAttachment, {
    params: { id: channelId },
    query: { name: defaultUploadName(file) },
    headers: { 'content-type': file.type || 'application/octet-stream' },
    body: file,
  })
  if (!res.ok || !res.data.attachment) {
    throw new Error(channelErrorMessage(res.ok ? res.data : res.body, tChannels('error.uploadAttachment')))
  }
  return res.data.attachment as unknown as ChannelAttachment
}

export async function patchChannelMessageApi(
  channelId: string,
  messageId: string,
  patch: Record<string, unknown>,
  fallbackError: string,
): Promise<ChannelMessageView> {
  const res = await callApiResult(CHANNEL_CONTRACTS.updateMessage, {
    params: { id: channelId, msgId: messageId },
    body: patch,
  })
  if (!res.ok || !res.data.message) {
    throw new Error(channelErrorMessage(res.ok ? res.data : res.body, fallbackError))
  }
  return res.data.message as unknown as ChannelMessageView
}

export async function deleteChannelMessageApi(channelId: string, messageId: string): Promise<ChannelMessageView> {
  const res = await callApiResult(CHANNEL_CONTRACTS.deleteMessage, {
    params: { id: channelId, msgId: messageId },
  })
  if (!res.ok || !res.data.message) {
    throw new Error(channelErrorMessage(res.ok ? res.data : res.body, tChannels('error.recallMessage')))
  }
  return res.data.message as unknown as ChannelMessageView
}

export async function postChannelReadApi(channelId: string, seq?: number): Promise<void> {
  await callApiResult(CHANNEL_CONTRACTS.markRead, {
    params: { id: channelId },
    body: typeof seq === 'number' ? { seq } : {},
    allowEmptyResponse: true,
  })
}

export async function fetchChannelMessagesPageApi(
  channelId: string,
  query: string,
): Promise<{ messages: ChannelMessageView[]; hasMore: boolean } | null> {
  const sp = new URLSearchParams(query)
  const limitRaw = sp.get('limit')
  const beforeSeqRaw = sp.get('beforeSeq')
  const aroundMsgId = sp.get('aroundMsgId') ?? undefined
  const res = await callApiResult(CHANNEL_CONTRACTS.listMessages, {
    params: { id: channelId },
    query: {
      ...(limitRaw !== null && limitRaw !== '' ? { limit: Number(limitRaw) } : {}),
      ...(beforeSeqRaw !== null && beforeSeqRaw !== '' ? { beforeSeq: Number(beforeSeqRaw) } : {}),
      ...(aroundMsgId ? { aroundMsgId } : {}),
    },
  })
  if (!res.ok) return null
  return {
    messages: Array.isArray(res.data.messages) ? (res.data.messages as unknown as ChannelMessageView[]) : [],
    hasMore: Boolean(res.data.hasMore),
  }
}

export async function postChannelReactionApi(
  channelId: string,
  messageId: string,
  emoji: string,
): Promise<ChannelReactionSummary[]> {
  const res = await callApiResult(CHANNEL_CONTRACTS.toggleReaction, {
    params: { id: channelId, msgId: messageId },
    body: { emoji },
  })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.toggleReaction')))
  return Array.isArray(res.data.reactions) ? (res.data.reactions as unknown as ChannelReactionSummary[]) : []
}

export async function postChannelPinMessageApi(channelId: string, messageId: string): Promise<ChannelMessageView> {
  const res = await callApiResult(CHANNEL_CONTRACTS.togglePin, {
    params: { id: channelId, msgId: messageId },
  })
  if (!res.ok || !res.data.message) {
    throw new Error(channelErrorMessage(res.ok ? res.data : res.body, tChannels('error.togglePin')))
  }
  return res.data.message as unknown as ChannelMessageView
}

export async function loadChannelPins(channelId: string): Promise<ChannelMessageView[]> {
  const res = await callApiResult(CHANNEL_CONTRACTS.listPins, {
    params: { id: channelId },
  })
  if (!res.ok) return []
  return Array.isArray(res.data.messages) ? (res.data.messages as unknown as ChannelMessageView[]) : []
}

export async function postChannelSaveMessageApi(channelId: string, messageId: string): Promise<boolean> {
  const res = await callApiResult(CHANNEL_CONTRACTS.toggleSave, {
    params: { id: channelId, msgId: messageId },
  })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.toggleSave')))
  return Boolean(res.data.saved)
}

export async function loadSavedChannelMessages(): Promise<ChannelSavedMessageView[]> {
  const res = await callApiResult(CHANNEL_CONTRACTS.listSaved)
  if (!res.ok) return []
  return Array.isArray(res.data.items) ? (res.data.items as unknown as ChannelSavedMessageView[]) : []
}

export async function searchChannelMessages(opts: {
  q: string
  channelId?: string
  senderId?: string
  limit?: number
}): Promise<ChannelSearchHit[]> {
  const q = opts.q.trim()
  if (!q) return []
  const res = await callApiResult(CHANNEL_CONTRACTS.search, {
    query: {
      q,
      ...(opts.channelId ? { channelId: opts.channelId } : {}),
      ...(opts.senderId ? { senderId: opts.senderId } : {}),
      ...(opts.limit ? { limit: opts.limit } : {}),
    },
  })
  if (!res.ok) return []
  return Array.isArray(res.data.hits) ? (res.data.hits as unknown as ChannelSearchHit[]) : []
}

export async function patchChannelPreferencesApi(
  channelId: string,
  patch: { muted?: boolean; pinned?: boolean; hidden?: boolean },
): Promise<ChannelSummary> {
  const res = await callApiResult(CHANNEL_CONTRACTS.updatePreferences, {
    params: { id: channelId },
    body: patch,
  })
  if (!res.ok || !res.data.channel) {
    throw new Error(channelErrorMessage(res.ok ? res.data : res.body, tChannels('error.updatePreferences')))
  }
  return res.data.channel as unknown as ChannelSummary
}

export async function postLeaveChannelApi(channelId: string): Promise<void> {
  const res = await callApiResult(CHANNEL_CONTRACTS.leave, {
    params: { id: channelId },
    allowEmptyResponse: true,
  })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.leaveChannel')))
}

export async function notifyChannelTyping(channelId: string): Promise<void> {
  if (!channelId) return
  try {
    await callApiResult(CHANNEL_CONTRACTS.typing, {
      params: { id: channelId },
      allowEmptyResponse: true,
    })
  } catch {
    /* ignore */
  }
}

export async function fetchChannelRunApi(channelId: string, runId: string): Promise<ChannelRunDetail | null> {
  const res = await callApiResult(CHANNEL_CONTRACTS.getRun, {
    params: { id: channelId, runId },
  })
  if (!res.ok) return null
  return (res.data.run as unknown as ChannelRunDetail | undefined) ?? null
}

export async function cancelChannelRun(channelId: string, runId: string): Promise<void> {
  const res = await callApiResult(CHANNEL_CONTRACTS.cancelRun, {
    params: { id: channelId, runId },
    allowEmptyResponse: true,
  })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.cancelRun')))
}

export async function decideChannelApproval(approvalId: string, allow: boolean): Promise<void> {
  const res = await callApiResult(SESSION_CONTRACTS.decideApproval, {
    params: { id: approvalId },
    body: { allow },
    allowEmptyResponse: true,
  })
  if (!res.ok) throw new Error(channelErrorMessage(res.body, tChannels('error.decideApproval')))
}
