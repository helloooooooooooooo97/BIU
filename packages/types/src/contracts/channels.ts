import * as z from 'zod/mini'
import { defineApiContract, queryInt } from './common.ts'

// ---------------------------------------------------------------------------
// Channels Contracts
// ---------------------------------------------------------------------------

const groupChannelKindSchema = z.enum(['channel', 'announcement', 'forum'])
const channelKindSchema = z.enum(['channel', 'dm', 'announcement', 'forum'])
const channelShareScopeSchema = z.enum(['personal', 'shared', 'workspace'])
const channelAccessModeSchema = z.enum(['workspace', 'private'])
const channelAgentContextModeSchema = z.enum(['summary', 'isolated'])
const channelMemberTypeSchema = z.enum(['account', 'agent'])
const channelMemberRoleSchema = z.enum(['owner', 'admin', 'member'])
const channelSenderTypeSchema = z.enum(['account', 'agent', 'system', 'webhook'])
const channelRunStatusSchema = z.enum(['queued', 'running', 'waiting_approval', 'done', 'failed', 'cancelled'])
const channelRunEventKindSchema = z.enum([
  'status',
  'thinking',
  'delta',
  'tool_call',
  'tool_result',
  'approval',
  'done',
  'error',
  'cancelled',
])
const channelViewerRoleSchema = z.enum(['owner', 'invoker', 'member'])
const forumPostStatusSchema = z.enum(['open', 'resolved', 'closed'])

const sessionMascotSchema = z.looseObject({
  shape: z.string(),
  color: z.string(),
  eye: z.optional(z.number()),
})

const channelMentionInputSchema = z.object({
  kind: z.enum(['account', 'agent', 'everyone']),
  id: z.string(),
  label: z.string(),
})

const channelAttachmentInputSchema = z.object({
  id: z.string(),
  name: z.string(),
  mime: z.string(),
  size: z.number(),
  url: z.string(),
  kind: z.enum(['image', 'file']),
})

const channelMentionSchema = z.looseObject({
  kind: z.enum(['account', 'agent', 'everyone']),
  id: z.string(),
  label: z.string(),
})

const channelAttachmentSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  mime: z.string(),
  size: z.number(),
  url: z.string(),
  kind: z.enum(['image', 'file']),
})

const channelSidebarThreadItemSchema = z.looseObject({
  rootId: z.string(),
  title: z.string(),
  replyCount: z.number(),
  lastReplyAt: z.number(),
})

const channelParticipantPreviewSchema = z.looseObject({
  memberType: channelMemberTypeSchema,
  memberId: z.string(),
  name: z.string(),
  avatar: z.optional(z.string()),
  mascot: z.optional(sessionMascotSchema),
})

const channelSummarySchema = z.looseObject({
  id: z.string(),
  workspaceId: z.string(),
  kind: channelKindSchema,
  dmKey: z.string(),
  peerAccountId: z.optional(z.string()),
  peerName: z.optional(z.string()),
  peerAvatar: z.optional(z.string()),
  name: z.string(),
  topic: z.string(),
  accessMode: channelAccessModeSchema,
  shareScope: z.optional(channelShareScopeSchema),
  createdBy: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  memberCount: z.number(),
  agentCount: z.number(),
  participants: z.optional(z.array(channelParticipantPreviewSchema)),
  lastMessageAt: z.number(),
  lastMessageText: z.string(),
  unreadCount: z.optional(z.number()),
  mentionCount: z.optional(z.number()),
  lastReadSeq: z.optional(z.number()),
  muted: z.optional(z.boolean()),
  pinned: z.optional(z.boolean()),
  hidden: z.optional(z.boolean()),
  canManage: z.optional(z.boolean()),
  isWorkspaceDefault: z.optional(z.boolean()),
  canChangeAccessMode: z.optional(z.boolean()),
  canPost: z.optional(z.boolean()),
  forumTags: z.optional(z.array(z.string())),
  threads: z.optional(z.array(channelSidebarThreadItemSchema)),
})

const channelMemberViewSchema = z.looseObject({
  channelId: z.string(),
  memberType: channelMemberTypeSchema,
  memberId: z.string(),
  role: channelMemberRoleSchema,
  addedBy: z.string(),
  addedAt: z.number(),
  name: z.string(),
  avatar: z.optional(z.string()),
  mascot: z.optional(sessionMascotSchema),
  ownerAccountId: z.optional(z.string()),
  ownerName: z.optional(z.string()),
  systemPrompt: z.optional(z.string()),
  model: z.optional(z.string()),
  contextMode: z.optional(channelAgentContextModeSchema),
  projectName: z.optional(z.string()),
  isOwn: z.optional(z.boolean()),
  lastReadSeq: z.optional(z.number()),
})

const channelWebhookViewSchema = z.looseObject({
  id: z.string(),
  channelId: z.string(),
  name: z.string(),
  token: z.string(),
  url: z.string(),
  enabled: z.boolean(),
  autoTriggerAgentId: z.optional(z.string()),
  autoTriggerAgentName: z.optional(z.string()),
  createdBy: z.string(),
  createdByName: z.optional(z.string()),
  canManage: z.boolean(),
  lastUsedAt: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
})

const channelMessageMetaSchema = z.looseObject({
  kind: z.optional(z.enum(['approval', 'denied', 'info'])),
  approvalId: z.optional(z.string()),
  toolName: z.optional(z.string()),
  args: z.optional(z.record(z.string(), z.unknown())),
  status: z.optional(z.enum(['pending', 'allowed', 'denied'])),
  runId: z.optional(z.string()),
  agentId: z.optional(z.string()),
  invokerId: z.optional(z.string()),
  invokerName: z.optional(z.string()),
  viaAgentId: z.optional(z.string()),
  viaAgentName: z.optional(z.string()),
  webhookId: z.optional(z.string()),
  webhookName: z.optional(z.string()),
  postTitle: z.optional(z.string()),
  postTags: z.optional(z.array(z.string())),
  postStatus: z.optional(forumPostStatusSchema),
})

const channelMessageReplyPreviewSchema = z.looseObject({
  id: z.string(),
  senderType: channelSenderTypeSchema,
  senderId: z.string(),
  senderName: z.string(),
  text: z.string(),
})

const channelReactionSummarySchema = z.looseObject({
  emoji: z.string(),
  count: z.number(),
  reactedByMe: z.boolean(),
  accountIds: z.array(z.string()),
  accountNames: z.array(z.string()),
})

const channelThreadSummarySchema = z.looseObject({
  replyCount: z.number(),
  lastReplyAt: z.number(),
  participantNames: z.array(z.string()),
  following: z.optional(z.boolean()),
})

const channelMessageViewSchema = z.looseObject({
  id: z.string(),
  channelId: z.string(),
  seq: z.number(),
  senderType: channelSenderTypeSchema,
  senderId: z.string(),
  senderName: z.string(),
  senderAvatar: z.optional(z.string()),
  senderMascot: z.optional(sessionMascotSchema),
  viaAgentId: z.optional(z.string()),
  viaAgentName: z.optional(z.string()),
  viaAgentMascot: z.optional(sessionMascotSchema),
  replyToId: z.string(),
  replyPreview: z.optional(z.nullable(channelMessageReplyPreviewSchema)),
  threadRootId: z.optional(z.string()),
  threadSummary: z.optional(channelThreadSummarySchema),
  text: z.string(),
  mentions: z.array(channelMentionSchema),
  attachments: z.optional(z.array(channelAttachmentSchema)),
  reactions: z.optional(z.array(channelReactionSummarySchema)),
  pinnedAt: z.optional(z.number()),
  pinnedBy: z.optional(z.string()),
  pinnedByName: z.optional(z.string()),
  savedByMe: z.optional(z.boolean()),
  traceId: z.string(),
  ephemeralTo: z.string(),
  meta: z.optional(channelMessageMetaSchema),
  editedAt: z.optional(z.number()),
  deletedAt: z.optional(z.number()),
  createdAt: z.number(),
})

const channelAgentActivitySchema = z.looseObject({
  runId: z.string(),
  channelId: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  agentMascot: z.optional(sessionMascotSchema),
  agentOwnerId: z.string(),
  agentOwnerName: z.string(),
  invokerId: z.string(),
  invokerName: z.string(),
  originMessageId: z.string(),
  status: channelRunStatusSchema,
  queueCount: z.number(),
  stepLabel: z.string(),
  canCancel: z.boolean(),
})

const channelRunEventSchema = z.looseObject({
  ts: z.number(),
  kind: channelRunEventKindSchema,
  text: z.optional(z.string()),
  step: z.optional(z.number()),
  callId: z.optional(z.string()),
  toolName: z.optional(z.string()),
  args: z.optional(z.record(z.string(), z.unknown())),
  ok: z.optional(z.boolean()),
  detail: z.optional(z.string()),
  approvalId: z.optional(z.string()),
})

const channelRunDetailSchema = z.looseObject({
  id: z.string(),
  channelId: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  agentMascot: z.optional(sessionMascotSchema),
  agentOwnerId: z.string(),
  agentOwnerName: z.string(),
  invokerId: z.string(),
  invokerName: z.string(),
  originMessageId: z.string(),
  replyMessageId: z.string(),
  status: channelRunStatusSchema,
  viewerRole: channelViewerRoleSchema,
  canCancel: z.boolean(),
  events: z.array(channelRunEventSchema),
  error: z.string(),
  createdAt: z.number(),
  finishedAt: z.number(),
})

const channelDetailPayloadSchema = z.looseObject({
  channel: channelSummarySchema,
  members: z.array(channelMemberViewSchema),
  messages: z.array(channelMessageViewSchema),
  hasMoreMessages: z.optional(z.boolean()),
  activities: z.array(channelAgentActivitySchema),
  myAccountId: z.string(),
  canManageMembers: z.boolean(),
})

const channelThreadPayloadSchema = z.looseObject({
  channelId: z.string(),
  root: channelMessageViewSchema,
  replies: z.array(channelMessageViewSchema),
  following: z.optional(z.boolean()),
})

const channelSavedMessageViewSchema = z.looseObject({
  channelId: z.string(),
  channelName: z.string(),
  savedAt: z.number(),
  message: channelMessageViewSchema,
})

const channelSearchHitSchema = z.looseObject({
  id: z.string(),
  channelId: z.string(),
  channelName: z.string(),
  channelKind: channelKindSchema,
  seq: z.number(),
  senderType: channelSenderTypeSchema,
  senderId: z.string(),
  senderName: z.string(),
  senderAvatar: z.optional(z.string()),
  senderMascot: z.optional(sessionMascotSchema),
  text: z.string(),
  createdAt: z.number(),
})

const channelAckResponseSchema = z.looseObject({
  ok: z.optional(z.boolean()),
  id: z.optional(z.string()),
})

export const CHANNEL_CONTRACTS = {
  list: defineApiContract({
    method: 'GET',
    path: '/api/channels',
    response: z.looseObject({
      channels: z.array(channelSummarySchema),
    }),
  }),

  create: defineApiContract({
    method: 'POST',
    path: '/api/channels',
    body: z.object({
      name: z.optional(z.string()),
      topic: z.optional(z.string()),
      kind: z.optional(groupChannelKindSchema),
      accessMode: z.optional(channelAccessModeSchema),
      forumTags: z.optional(z.array(z.string())),
      memberAccountIds: z.optional(z.array(z.string())),
      agentIds: z.optional(z.array(z.string())),
      agentContextMode: z.optional(channelAgentContextModeSchema),
    }),
    response: channelDetailPayloadSchema,
  }),

  openOrCreateDm: defineApiContract({
    method: 'POST',
    path: '/api/channels/dm',
    body: z.object({
      targetAccountId: z.string(),
    }),
    response: channelDetailPayloadSchema,
  }),

  detail: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id',
    query: z.object({
      limit: z.optional(queryInt(1)),
    }),
    response: channelDetailPayloadSchema,
  }),

  update: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id',
    body: z.object({
      name: z.optional(z.string()),
      topic: z.optional(z.string()),
      accessMode: z.optional(channelAccessModeSchema),
      kind: z.optional(groupChannelKindSchema),
      forumTags: z.optional(z.array(z.string())),
    }),
    response: z.looseObject({
      channel: z.optional(channelSummarySchema),
    }),
  }),

  autoName: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/auto-name',
    response: z.looseObject({
      channel: z.optional(channelSummarySchema),
    }),
  }),

  remove: defineApiContract({
    method: 'DELETE',
    path: '/api/channels/:id',
    response: channelAckResponseSchema,
  }),

  addMembers: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/members',
    body: z.object({
      memberType: channelMemberTypeSchema,
      memberId: z.optional(z.string()),
      memberIds: z.optional(z.array(z.string())),
      contextMode: z.optional(channelAgentContextModeSchema),
    }),
    response: z.looseObject({
      members: z.optional(z.array(channelMemberViewSchema)),
      addedIds: z.optional(z.array(z.string())),
      skippedExistingIds: z.optional(z.array(z.string())),
      skippedForbiddenIds: z.optional(z.array(z.string())),
    }),
  }),

  updateAgentContextMode: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id/members/agent/:agentId',
    body: z.object({
      contextMode: channelAgentContextModeSchema,
    }),
    response: z.looseObject({
      members: z.optional(z.array(channelMemberViewSchema)),
    }),
  }),

  removeMember: defineApiContract({
    method: 'DELETE',
    path: '/api/channels/:id/members/:type/:memberId',
    response: z.looseObject({
      members: z.optional(z.array(channelMemberViewSchema)),
    }),
  }),

  syncToAgent: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/sync-to-agent',
    body: z.object({
      agentId: z.string(),
      messageId: z.optional(z.string()),
    }),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      agentId: z.optional(z.string()),
      syncedText: z.optional(z.string()),
    }),
  }),

  listMessages: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/messages',
    query: z.object({
      limit: z.optional(queryInt(1)),
      beforeSeq: z.optional(queryInt(0)),
      aroundMsgId: z.optional(z.string()),
    }),
    response: z.looseObject({
      messages: z.array(channelMessageViewSchema),
      hasMore: z.boolean(),
    }),
  }),

  sendMessage: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/messages',
    body: z.object({
      text: z.optional(z.string()),
      replyToId: z.optional(z.string()),
      threadRootId: z.optional(z.string()),
      mentions: z.optional(z.array(channelMentionInputSchema)),
      attachments: z.optional(z.array(channelAttachmentInputSchema)),
      postTitle: z.optional(z.string()),
      postTags: z.optional(z.array(z.string())),
      postStatus: z.optional(forumPostStatusSchema),
    }),
    response: z.looseObject({
      message: z.optional(channelMessageViewSchema),
      triggeredRunIds: z.optional(z.array(z.string())),
    }),
  }),

  updateMessage: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id/messages/:msgId',
    body: z.record(z.string(), z.unknown()),
    response: z.looseObject({
      message: z.optional(channelMessageViewSchema),
    }),
  }),

  deleteMessage: defineApiContract({
    method: 'DELETE',
    path: '/api/channels/:id/messages/:msgId',
    response: z.looseObject({
      message: z.optional(channelMessageViewSchema),
    }),
  }),

  toggleReaction: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/messages/:msgId/reactions',
    body: z.object({
      emoji: z.string(),
    }),
    response: z.looseObject({
      channelId: z.optional(z.string()),
      messageId: z.optional(z.string()),
      reactions: z.optional(z.array(channelReactionSummarySchema)),
    }),
  }),

  togglePin: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/messages/:msgId/pin',
    response: z.looseObject({
      message: z.optional(channelMessageViewSchema),
    }),
  }),

  listPins: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/pins',
    response: z.looseObject({
      messages: z.optional(z.array(channelMessageViewSchema)),
    }),
  }),

  toggleSave: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/messages/:msgId/save',
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      saved: z.optional(z.boolean()),
      messageId: z.optional(z.string()),
    }),
  }),

  listSaved: defineApiContract({
    method: 'GET',
    path: '/api/channels/saved',
    response: z.looseObject({
      items: z.optional(z.array(channelSavedMessageViewSchema)),
    }),
  }),

  getThread: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/threads/:rootMsgId',
    response: channelThreadPayloadSchema,
  }),

  followThread: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/threads/:rootMsgId/follow',
    body: z.object({
      follow: z.boolean(),
    }),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      channelId: z.optional(z.string()),
      rootId: z.optional(z.string()),
      following: z.optional(z.boolean()),
      channel: z.optional(channelSummarySchema),
    }),
  }),

  summarize: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/summarize',
    body: z.object({
      unreadOnly: z.optional(z.boolean()),
    }),
    response: z.looseObject({
      summary: z.optional(z.string()),
      messageCount: z.optional(z.number()),
      scopeLabel: z.optional(z.string()),
    }),
  }),

  uploadAttachment: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/uploads',
    query: z.object({
      name: z.string(),
    }),
    body: z.unknown(),
    response: z.looseObject({
      attachment: z.optional(channelAttachmentSchema),
    }),
  }),

  markRead: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/read',
    body: z.object({
      seq: z.optional(z.int().check(z.minimum(0))),
    }),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      lastReadSeq: z.optional(z.number()),
      channel: z.optional(channelSummarySchema),
    }),
  }),

  updatePreferences: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id/preferences',
    body: z.object({
      muted: z.optional(z.boolean()),
      pinned: z.optional(z.boolean()),
      hidden: z.optional(z.boolean()),
    }),
    response: z.looseObject({
      channel: z.optional(channelSummarySchema),
    }),
  }),

  leave: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/leave',
    response: channelAckResponseSchema,
  }),

  typing: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/typing',
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      throttled: z.optional(z.boolean()),
    }),
  }),

  getRun: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/runs/:runId',
    response: z.looseObject({
      run: z.optional(channelRunDetailSchema),
    }),
  }),

  cancelRun: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/runs/:runId/cancel',
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      runId: z.optional(z.string()),
    }),
  }),

  listWebhooks: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/webhooks',
    response: z.looseObject({
      webhooks: z.optional(z.array(channelWebhookViewSchema)),
    }),
  }),

  createWebhook: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/webhooks',
    body: z.object({
      name: z.string(),
      autoTriggerAgentId: z.optional(z.string()),
    }),
    response: z.looseObject({
      webhook: z.optional(channelWebhookViewSchema),
    }),
  }),

  updateWebhook: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id/webhooks/:webhookId',
    body: z.object({
      name: z.optional(z.string()),
      enabled: z.optional(z.boolean()),
      autoTriggerAgentId: z.optional(z.string()),
    }),
    response: z.looseObject({
      webhook: z.optional(channelWebhookViewSchema),
    }),
  }),

  rotateWebhook: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/webhooks/:webhookId/rotate',
    response: z.looseObject({
      webhook: z.optional(channelWebhookViewSchema),
    }),
  }),

  testWebhook: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/webhooks/:webhookId/test',
    response: z.looseObject({
      message: z.optional(channelMessageViewSchema),
      triggeredRunIds: z.optional(z.array(z.string())),
    }),
  }),

  deleteWebhook: defineApiContract({
    method: 'DELETE',
    path: '/api/channels/:id/webhooks/:webhookId',
    response: channelAckResponseSchema,
  }),

  search: defineApiContract({
    method: 'GET',
    path: '/api/channels/search',
    query: z.object({
      q: z.optional(z.string()),
      channelId: z.optional(z.string()),
      senderId: z.optional(z.string()),
      limit: z.optional(queryInt(1)),
    }),
    response: z.looseObject({
      hits: z.array(channelSearchHitSchema),
    }),
  }),
} as const
