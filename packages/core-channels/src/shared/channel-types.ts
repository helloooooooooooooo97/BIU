import { t } from '@biu/public-i18n'
import type { SessionMascot } from '@biu/types/session'

export type ChannelKind = 'channel' | 'dm' | 'announcement' | 'forum'
export type GroupChannelKind = 'channel' | 'announcement' | 'forum'
export type ForumPostStatus = 'open' | 'resolved' | 'closed'

export const DEFAULT_FORUM_TAGS = ['讨论', '问题', '建议', '方案'] as const

export function normalizeChannelKind(raw?: unknown): ChannelKind {
  if (raw === 'dm' || raw === 'announcement' || raw === 'forum') return raw
  return 'channel'
}

export function normalizeGroupChannelKind(raw?: unknown): GroupChannelKind {
  if (raw === 'announcement' || raw === 'forum') return raw
  return 'channel'
}

export function normalizeForumPostStatus(raw?: unknown): ForumPostStatus {
  if (raw === 'resolved' || raw === 'closed') return raw
  return 'open'
}

export function normalizeForumTags(raw?: unknown, maxCount = 5): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const clean = String(item ?? '').trim().slice(0, 20)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= maxCount) break
  }
  return out
}

export function channelKindLabel(kind?: ChannelKind): string {
  switch (kind) {
    case 'dm':
      return t('channels:kind.dm', undefined, { fallback: '私聊' })
    case 'announcement':
      return t('channels:kind.announcement', undefined, { fallback: '公告' })
    case 'forum':
      return t('channels:kind.forum', undefined, { fallback: '论坛' })
    default:
      return t('channels:kind.channel', undefined, { fallback: '群聊' })
  }
}

/** 按「人类成员优先在前，其次 Agent」拼接默认聊天名称。 */
export function buildDefaultChannelName(
  humanNames: string[],
  agentNames: string[],
  maxNames = 4,
): string {
  const dedupe = (items: string[]) => {
    const out: string[] = []
    const seen = new Set<string>()
    for (const raw of items) {
      const clean = String(raw ?? '').trim()
      if (!clean || seen.has(clean)) continue
      seen.add(clean)
      out.push(clean)
    }
    return out
  }
  const ordered = [...dedupe(humanNames), ...dedupe(agentNames)]
  if (ordered.length === 0) return t('channels:defaultName.empty', undefined, { fallback: '新频道' })
  const sep = t('channels:defaultName.sep', undefined, { fallback: '、' })
  const head = ordered.slice(0, maxNames).join(sep)
  const suffix =
    ordered.length > maxNames
      ? t('channels:defaultName.more', { count: ordered.length }, { fallback: ` 等${ordered.length}位` })
      : ''
  const joined = `${head}${suffix}`
  return joined.length > 48 ? `${joined.slice(0, 47)}…` : joined
}
export function localizeChannelDisplayName(
  channel: { name?: string; isWorkspaceDefault?: boolean },
  locale?: string,
): string {
  const raw = String(channel.name ?? '').trim()
  const isDefault = Boolean(channel.isWorkspaceDefault) || raw === '空间群'
  if (isDefault && (!raw || raw === '空间群' || raw === 'Workspace')) {
    return t('channels:workspaceDefaultName', undefined, {
      fallback: locale === 'en-US' ? 'Workspace' : '空间群',
      ...(locale ? { locale: locale as 'zh-CN' | 'en-US' } : {}),
    })
  }
  return raw
}

export type ChannelAccessMode = 'private' | 'workspace'
/** 与系统 resource_policies 一致的实时计算可见范围：私人（仅受邀且仅自己/自己 Agent）/ 共享（仅受邀且含其他成员）/ 空间（空间内部全员） */
export type ChannelShareScope = 'personal' | 'shared' | 'workspace'
export type ChannelMemberType = 'account' | 'agent'

export function computeChannelShareScope(
  accessMode: ChannelAccessMode,
  humanMemberCount: number,
  kind?: ChannelKind,
): ChannelShareScope {
  if (kind === 'dm') return humanMemberCount <= 1 ? 'personal' : 'shared'
  if (accessMode === 'workspace') return 'workspace'
  return humanMemberCount <= 1 ? 'personal' : 'shared'
}

export function channelShareScopeLabel(scope?: ChannelShareScope): string {
  switch (scope) {
    case 'workspace':
      return t('channels:shareScope.workspace', undefined, { fallback: '空间' })
    case 'shared':
      return t('channels:shareScope.shared', undefined, { fallback: '共享' })
    default:
      return t('channels:shareScope.personal', undefined, { fallback: '私人' })
  }
}
export type ChannelMemberRole = 'owner' | 'admin' | 'member'
export type ChannelSenderType = 'account' | 'agent' | 'system' | 'webhook'
/** 群内 Agent 上下文模式：summary=单向只读投影主工作台项目与近期摘要；isolated=仅看当前群聊 */
export type ChannelAgentContextMode = 'summary' | 'isolated'

export interface ChannelWebhookView {
  id: string
  channelId: string
  name: string
  /** 仅群管理员或创建者可见完整密钥；其他成员为空字符串 */
  token: string
  /** 相对接收路径（如 /api/webhooks/channels/<token>），无权查看密钥时为空字符串 */
  url: string
  enabled: boolean
  autoTriggerAgentId?: string
  autoTriggerAgentName?: string
  createdBy: string
  createdByName?: string
  canManage: boolean
  lastUsedAt: number
  createdAt: number
  updatedAt: number
}

export interface ChannelMention {
  kind: 'account' | 'agent' | 'everyone'
  id: string
  label: string
}

export interface ChannelAttachment {
  id: string
  name: string
  mime: string
  size: number
  url: string
  kind: 'image' | 'file'
}

export interface ChannelSidebarThreadItem {
  rootId: string
  title: string
  replyCount: number
  lastReplyAt: number
}

export interface ChannelParticipantPreview {
  memberType: ChannelMemberType
  memberId: string
  name: string
  avatar?: string
  mascot?: SessionMascot
}

export function workspaceDefaultChannelId(workspaceId?: string): string {
  const safe = String(workspaceId ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '_') || 'local'
  return `ws_default_${safe}`
}

export interface ChannelSummary {
  id: string
  workspaceId: string
  kind: ChannelKind
  dmKey: string
  /** DM 场景下对方的 accountId / 名称 / 头像，便于侧栏与标题栏直出 */
  peerAccountId?: string
  peerName?: string
  peerAvatar?: string
  name: string
  topic: string
  accessMode: ChannelAccessMode
  /** 自动计算的可见范围：私人 / 共享 / 空间（对齐系统 shareScope） */
  shareScope?: ChannelShareScope
  createdBy: string
  createdAt: number
  updatedAt: number
  memberCount: number
  agentCount: number
  /** 群聊/公告/论坛侧栏展示用的参与者头像预览（最多返回前 3 位，优先其他人类与群内 Agent） */
  participants?: ChannelParticipantPreview[]
  lastMessageAt: number
  lastMessageText: string
  unreadCount?: number
  mentionCount?: number
  lastReadSeq?: number
  muted?: boolean
  pinned?: boolean
  hidden?: boolean
  canManage?: boolean
  /** 空间默认群聊（空间群）：每个空间自动保留一个，不可删除/解散、不可退出、不可改为私有 */
  isWorkspaceDefault?: boolean
  /** 是否允许当前用户将通用访问切换为「空间全员」（仅内部成员可切换，对齐 AuthorizationService） */
  canChangeAccessMode?: boolean
  /** 公告频道仅管理员可发顶层公告；空间只读成员/访客为 false */
  canPost?: boolean
  /** 论坛频道可用标签预设 */
  forumTags?: string[]
  threads?: ChannelSidebarThreadItem[]
}

export interface ChannelMemberView {
  channelId: string
  memberType: ChannelMemberType
  memberId: string
  role: ChannelMemberRole
  addedBy: string
  addedAt: number
  name: string
  avatar?: string
  mascot?: SessionMascot
  ownerAccountId?: string
  ownerName?: string
  systemPrompt?: string
  model?: string
  contextMode?: ChannelAgentContextMode
  projectName?: string
  isOwn?: boolean
  /** 人类成员在该频道内已读到的最大消息序号（seq），用于计算消息已读回执 */
  lastReadSeq?: number
}

export interface ChannelMessageMeta {
  kind?: 'approval' | 'denied' | 'info'
  approvalId?: string
  toolName?: string
  args?: Record<string, unknown>
  status?: 'pending' | 'allowed' | 'denied'
  runId?: string
  agentId?: string
  invokerId?: string
  invokerName?: string
  /** Agent 经文件系统替当前用户代发消息时记录该 Agent 身份（消息同时展示用户与该 Agent）。 */
  viaAgentId?: string
  viaAgentName?: string
  /** Incoming Webhook 推送消息时记录消息源信息，便于历史展示且不依赖后续删改。 */
  webhookId?: string
  webhookName?: string
  /** 论坛频道顶层帖子的结构化元数据（复用 channel_messages.meta_json，零额外表） */
  postTitle?: string
  postTags?: string[]
  postStatus?: ForumPostStatus
}

export interface ChannelMessageReplyPreview {
  id: string
  senderType: ChannelSenderType
  senderId: string
  senderName: string
  text: string
}

export interface ChannelReactionSummary {
  emoji: string
  count: number
  reactedByMe: boolean
  accountIds: string[]
  accountNames: string[]
}

export interface ChannelSearchHit {
  id: string
  channelId: string
  channelName: string
  channelKind: ChannelKind
  seq: number
  senderType: ChannelSenderType
  senderId: string
  senderName: string
  senderAvatar?: string
  senderMascot?: SessionMascot
  text: string
  createdAt: number
}

export interface ChannelSavedMessageView {
  channelId: string
  channelName: string
  savedAt: number
  message: ChannelMessageView
}

export interface ChannelThreadSummary {
  replyCount: number
  lastReplyAt: number
  participantNames: string[]
  following?: boolean
}

export interface ChannelThreadPayload {
  channelId: string
  root: ChannelMessageView
  replies: ChannelMessageView[]
  following?: boolean
}

export interface ChannelMessageView {
  id: string
  channelId: string
  seq: number
  senderType: ChannelSenderType
  senderId: string
  senderName: string
  senderAvatar?: string
  senderMascot?: SessionMascot
  /** 若消息由用户的 Agent 通过文件系统代发，同时展示该 Agent 的身份与头像。 */
  viaAgentId?: string
  viaAgentName?: string
  viaAgentMascot?: SessionMascot
  replyToId: string
  replyPreview?: ChannelMessageReplyPreview | null
  threadRootId?: string
  threadSummary?: ChannelThreadSummary
  text: string
  mentions: ChannelMention[]
  attachments?: ChannelAttachment[]
  reactions?: ChannelReactionSummary[]
  pinnedAt?: number
  pinnedBy?: string
  pinnedByName?: string
  savedByMe?: boolean
  traceId: string
  ephemeralTo: string
  meta?: ChannelMessageMeta
  editedAt?: number
  deletedAt?: number
  createdAt: number
}

export type ChannelRunStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'done'
  | 'failed'
  | 'cancelled'

export interface ChannelRunEvent {
  ts: number
  kind: 'status' | 'thinking' | 'delta' | 'tool_call' | 'tool_result' | 'approval' | 'done' | 'error' | 'cancelled'
  text?: string
  step?: number
  callId?: string
  toolName?: string
  args?: Record<string, unknown>
  ok?: boolean
  detail?: string
  approvalId?: string
}

export interface ChannelAgentActivity {
  runId: string
  channelId: string
  agentId: string
  agentName: string
  agentMascot?: SessionMascot
  agentOwnerId: string
  agentOwnerName: string
  invokerId: string
  invokerName: string
  originMessageId: string
  status: ChannelRunStatus
  queueCount: number
  stepLabel: string
  canCancel: boolean
}

export interface ChannelRunDetail {
  id: string
  channelId: string
  agentId: string
  agentName: string
  agentMascot?: SessionMascot
  agentOwnerId: string
  agentOwnerName: string
  invokerId: string
  invokerName: string
  originMessageId: string
  replyMessageId: string
  status: ChannelRunStatus
  viewerRole: 'owner' | 'invoker' | 'member'
  canCancel: boolean
  events: ChannelRunEvent[]
  error: string
  createdAt: number
  finishedAt: number
}

export interface ChannelDetailPayload {
  channel: ChannelSummary
  members: ChannelMemberView[]
  messages: ChannelMessageView[]
  hasMoreMessages?: boolean
  activities: ChannelAgentActivity[]
  myAccountId: string
  canManageMembers: boolean
}
