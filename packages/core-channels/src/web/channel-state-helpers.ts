import type {
  ChannelAgentActivity,
  ChannelDetailPayload,
  ChannelMemberView,
  ChannelMessageView,
  ChannelReactionSummary,
  ChannelRunDetail,
  ChannelRunEvent,
  ChannelSidebarThreadItem,
  ChannelSummary,
  ChannelThreadPayload,
} from '../shared/channel-types.ts'
import { tChannels } from './locales/index.ts'

export type ChannelTypingUser = {
  accountId: string
  accountName: string
  ts: number
}

export type ChannelStoreState = {
  channels: ChannelSummary[]
  loaded: boolean
  activeChannelId: string | null
  details: Record<string, ChannelDetailPayload>
  threads: Record<string, ChannelThreadPayload>
  inspected: { channelId: string; runId: string } | null
  runs: Record<string, ChannelRunDetail>
  typingByChannel: Record<string, ChannelTypingUser[]>
}

export const MAX_CACHED_CHANNEL_DETAILS = 24
export const MAX_CACHED_THREADS = 32
export const MAX_CACHED_RUNS = 32

export function createEmptyChannelStoreState(): ChannelStoreState {
  return {
    channels: [],
    loaded: false,
    activeChannelId: null,
    details: {},
    threads: {},
    inspected: null,
    runs: {},
    typingByChannel: {},
  }
}

export function pruneRecord<T>(rec: Record<string, T>, max: number, keepKey?: string | null): Record<string, T> {
  const keys = Object.keys(rec)
  if (keys.length <= max) return rec
  const next: Record<string, T> = {}
  const kept = keys.slice(-max)
  for (const k of kept) next[k] = rec[k]!
  if (keepKey && rec[keepKey] !== undefined && next[keepKey] === undefined) {
    next[keepKey] = rec[keepKey]!
  }
  return next
}

export function sortChannels(channels: ChannelSummary[]): ChannelSummary[] {
  return [...channels].sort(
    (a, b) =>
      Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
      b.lastMessageAt - a.lastMessageAt ||
      b.updatedAt - a.updatedAt,
  )
}

export function formatSidebarThreadTitle(msg: Pick<ChannelMessageView, 'text' | 'attachments' | 'meta'>): string {
  const postTitle = String(msg.meta?.postTitle ?? '').trim()
  if (postTitle) {
    return postTitle.length > 28 ? `${postTitle.slice(0, 28)}…` : postTitle
  }
  const cleanLine = String(msg.text ?? '')
    .replace(/[#>*`[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleanLine) {
    return cleanLine.length > 28 ? `${cleanLine.slice(0, 28)}…` : cleanLine
  }
  const firstAtt = msg.attachments?.[0]
  if (firstAtt?.name) return tChannels('common.attachmentPrefix', { name: firstAtt.name.slice(0, 20) })
  return tChannels('common.thread')
}

export function deriveSidebarThreadsFromMessages(messages: ChannelMessageView[]): ChannelSidebarThreadItem[] {
  const items: ChannelSidebarThreadItem[] = []
  for (const m of messages) {
    if (m.deletedAt || m.ephemeralTo || !m.threadSummary || m.threadSummary.replyCount <= 0) continue
    if (m.threadSummary.following === false) continue
    items.push({
      rootId: m.id,
      title: formatSidebarThreadTitle(m),
      replyCount: m.threadSummary.replyCount,
      lastReplyAt: m.threadSummary.lastReplyAt || m.createdAt,
    })
  }
  return items.sort((a, b) => b.lastReplyAt - a.lastReplyAt).slice(0, 12)
}

export function messagePreviewText(message: ChannelMessageView): string {
  if (message.deletedAt) return tChannels('common.recalledMessage')
  if (message.text.trim()) return message.text.slice(0, 120)
  if (message.attachments?.length) {
    const first = message.attachments[0]!
    return first.kind === 'image'
      ? tChannels('common.imagePrefix', { name: first.name })
      : tChannels('common.filePrefix', { name: first.name })
  }
  return ''
}

export function bumpMemberLastRead(
  members: ChannelMemberView[],
  channelId: string,
  accountId: string,
  lastReadSeq: number,
  fallback?: { name?: string; avatar?: string; myAccountId?: string },
): ChannelMemberView[] {
  if (!accountId || !Number.isFinite(lastReadSeq) || lastReadSeq <= 0) return members
  let found = false
  let changed = false
  const next = members.map((m) => {
    if (m.memberType !== 'account' || m.memberId !== accountId) return m
    found = true
    const nextSeq = Math.max(m.lastReadSeq ?? 0, lastReadSeq)
    if (nextSeq === (m.lastReadSeq ?? 0)) return m
    changed = true
    return { ...m, lastReadSeq: nextSeq }
  })
  if (found) return changed ? next : members
  if (!fallback?.name) return members
  return [
    ...members,
    {
      channelId,
      memberType: 'account',
      memberId: accountId,
      role: 'member',
      addedBy: accountId,
      addedAt: Date.now(),
      name: fallback.name,
      ...(fallback.avatar ? { avatar: fallback.avatar } : {}),
      isOwn: Boolean(fallback.myAccountId && fallback.myAccountId === accountId),
      lastReadSeq,
    },
  ]
}

export function reduceChannelSummaryUpdate(
  prev: ChannelStoreState,
  channel: ChannelSummary,
  opts?: { sort?: boolean; respectHidden?: boolean },
): ChannelStoreState {
  const exists = prev.channels.some((c) => c.id === channel.id)
  let channels: ChannelSummary[]
  if (opts?.respectHidden && channel.hidden) {
    channels = prev.channels.filter((c) => c.id !== channel.id)
  } else {
    const updated = exists
      ? prev.channels.map((c) => (c.id === channel.id ? channel : c))
      : [channel, ...prev.channels]
    channels = opts?.sort ? sortChannels(updated) : updated
  }
  const prevDetail = prev.details[channel.id]
  return {
    ...prev,
    channels,
    ...(prevDetail
      ? { details: { ...prev.details, [channel.id]: { ...prevDetail, channel } } }
      : {}),
  }
}

export function reduceRemoveChannel(prev: ChannelStoreState, channelId: string): ChannelStoreState {
  const nextDetails = { ...prev.details }
  delete nextDetails[channelId]
  let nextTyping = prev.typingByChannel
  if (channelId in prev.typingByChannel) {
    nextTyping = { ...prev.typingByChannel }
    delete nextTyping[channelId]
  }
  return {
    ...prev,
    channels: prev.channels.filter((c) => c.id !== channelId),
    details: nextDetails,
    typingByChannel: nextTyping,
    inspected: prev.inspected?.channelId === channelId ? null : prev.inspected,
  }
}

export function reduceDetailMembers(
  prev: ChannelStoreState,
  channelId: string,
  members: ChannelMemberView[],
): ChannelStoreState {
  const detail = prev.details[channelId]
  if (!detail) return prev
  return {
    ...prev,
    details: { ...prev.details, [channelId]: { ...detail, members } },
  }
}

export function reduceDetailActivities(
  prev: ChannelStoreState,
  channelId: string,
  activities: ChannelAgentActivity[],
): ChannelStoreState {
  const detail = prev.details[channelId]
  if (!detail) return prev
  return {
    ...prev,
    details: { ...prev.details, [channelId]: { ...detail, activities } },
  }
}

export function reduceMessageReactions(
  prev: ChannelStoreState,
  channelId: string,
  messageId: string,
  reactions: ChannelReactionSummary[],
): ChannelStoreState {
  const detail = prev.details[channelId]
  const myId = detail?.myAccountId ?? ''
  const hydrated = reactions.map((r) => ({
    ...r,
    reactedByMe: Array.isArray(r.accountIds) ? r.accountIds.includes(myId) : r.reactedByMe,
  }))
  let nextThreads = prev.threads
  for (const [rootId, thread] of Object.entries(prev.threads)) {
    if (thread.root.id === messageId) {
      nextThreads = { ...nextThreads, [rootId]: { ...thread, root: { ...thread.root, reactions: hydrated } } }
    } else if (thread.replies.some((r) => r.id === messageId)) {
      nextThreads = {
        ...nextThreads,
        [rootId]: {
          ...thread,
          replies: thread.replies.map((r) => (r.id === messageId ? { ...r, reactions: hydrated } : r)),
        },
      }
    }
  }
  return {
    ...prev,
    threads: nextThreads,
    ...(detail
      ? {
          details: {
            ...prev.details,
            [channelId]: {
              ...detail,
              messages: detail.messages.map((m) => (m.id === messageId ? { ...m, reactions: hydrated } : m)),
            },
          },
        }
      : {}),
  }
}

export function reduceChannelRead(
  prev: ChannelStoreState,
  channelId: string,
  seq?: number,
  opts?: { bumpSelfMember?: boolean },
): ChannelStoreState {
  const nextChannels = prev.channels.map((c) =>
    c.id === channelId
      ? {
          ...c,
          unreadCount: 0,
          mentionCount: 0,
          lastReadSeq: typeof seq === 'number' ? Math.max(c.lastReadSeq ?? 0, seq) : c.lastReadSeq,
        }
      : c,
  )
  const detail = prev.details[channelId]
  const nextMembers =
    opts?.bumpSelfMember && detail && typeof seq === 'number' && detail.myAccountId
      ? bumpMemberLastRead(detail.members, channelId, detail.myAccountId, seq)
      : detail?.members
  return {
    ...prev,
    channels: nextChannels,
    ...(detail
      ? {
          details: {
            ...prev.details,
            [channelId]: {
              ...detail,
              ...(nextMembers ? { members: nextMembers } : {}),
              channel: {
                ...detail.channel,
                unreadCount: 0,
                mentionCount: 0,
                lastReadSeq:
                  typeof seq === 'number'
                    ? Math.max(detail.channel.lastReadSeq ?? 0, seq)
                    : detail.channel.lastReadSeq,
              },
            },
          },
        }
      : {}),
  }
}

export function reduceThreadFollow(
  prev: ChannelStoreState,
  channelId: string,
  effectiveRootId: string,
  nextFollowing: boolean,
  updatedChannel?: ChannelSummary,
): ChannelStoreState {
  const nextChannels = updatedChannel
    ? prev.channels.map((c) => (c.id === channelId ? updatedChannel : c))
    : prev.channels.map((c) => {
        if (c.id !== channelId) return c
        const curThreads = c.threads ?? []
        if (!nextFollowing) {
          return { ...c, threads: curThreads.filter((t) => t.rootId !== effectiveRootId) }
        }
        if (curThreads.some((t) => t.rootId === effectiveRootId)) return c
        const tData = prev.threads[effectiveRootId]
        const rootMsg = tData?.root ?? prev.details[channelId]?.messages.find((m) => m.id === effectiveRootId)
        const replyCount = tData?.replies.filter((r) => !r.deletedAt).length ?? rootMsg?.threadSummary?.replyCount ?? 0
        if (replyCount <= 0) return c
        const item: ChannelSidebarThreadItem = {
          rootId: effectiveRootId,
          title: rootMsg ? formatSidebarThreadTitle(rootMsg) : tChannels('common.thread'),
          replyCount,
          lastReplyAt: rootMsg?.threadSummary?.lastReplyAt ?? Date.now(),
        }
        return { ...c, threads: [item, ...curThreads].sort((a, b) => b.lastReplyAt - a.lastReplyAt).slice(0, 12) }
      })
  const existingThread = prev.threads[effectiveRootId]
  const nextThreads = existingThread
    ? {
        ...prev.threads,
        [effectiveRootId]: { ...existingThread, following: nextFollowing },
      }
    : prev.threads
  const detail = prev.details[channelId]
  const nextDetails = detail
    ? {
        ...prev.details,
        [channelId]: {
          ...detail,
          ...(updatedChannel ? { channel: updatedChannel } : {}),
          messages: detail.messages.map((m) =>
            m.id === effectiveRootId && m.threadSummary
              ? { ...m, threadSummary: { ...m.threadSummary, following: nextFollowing } }
              : m,
          ),
        },
      }
    : prev.details
  return {
    ...prev,
    channels: nextChannels,
    threads: nextThreads,
    details: nextDetails,
  }
}

export function reduceChannelMessageUpsert(
  prev: ChannelStoreState,
  message: ChannelMessageView,
  isUpdateOrSelf = false,
): ChannelStoreState {
  const detail = prev.details[message.channelId]
  // 讨论串回复仅进入对应 thread，不污染主频道消息流
  if (message.threadRootId) {
    const rootId = message.threadRootId
    const existingThread = prev.threads[rootId]
    let nextThreads = prev.threads
    if (existingThread) {
      const exists = existingThread.replies.some((m) => m.id === message.id)
      const nextReplies = exists
        ? existingThread.replies.map((m) => (m.id === message.id ? message : m))
        : [...existingThread.replies, message].sort((a, b) => a.seq - b.seq)
      nextThreads = {
        ...prev.threads,
        [rootId]: { ...existingThread, replies: nextReplies },
      }
    }
    // 乐观更新主消息流里 root 的回复计数与侧栏子话题列表
    let nextDetails = prev.details
    let nextChannels = prev.channels
    if (!message.ephemeralTo) {
      const rootMsg =
        existingThread?.root ??
        detail?.messages.find((m) => m.id === rootId)
      const rootPreview = (rootMsg?.text ?? '')
        .replace(/[#>*`[\]()]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      const threadTitle = rootPreview
        ? rootPreview.length > 28
          ? `${rootPreview.slice(0, 28)}…`
          : rootPreview
        : tChannels('common.thread')
      nextChannels = prev.channels.map((c) => {
        if (c.id !== message.channelId) return c
        const prevThreads = c.threads ?? []
        const existsInList = prevThreads.some((t) => t.rootId === rootId)
        if (!existsInList && !isUpdateOrSelf) return c
        const nextThreadItems = existsInList
          ? prevThreads.map((t) =>
              t.rootId === rootId
                ? {
                    ...t,
                    replyCount: t.replyCount + (existingThread?.replies.some((r) => r.id === message.id) ? 0 : 1),
                    lastReplyAt: Math.max(t.lastReplyAt, message.createdAt),
                  }
                : t,
            )
          : [{ rootId, title: threadTitle, replyCount: 1, lastReplyAt: message.createdAt }, ...prevThreads]
        return { ...c, threads: nextThreadItems.sort((a, b) => b.lastReplyAt - a.lastReplyAt).slice(0, 12) }
      })
    }
    if (detail && !message.ephemeralTo && !isUpdateOrSelf) {
      nextDetails = {
        ...prev.details,
        [message.channelId]: {
          ...detail,
          messages: detail.messages.map((m) => {
            if (m.id !== rootId) return m
            const prevSum = m.threadSummary
            const names = prevSum?.participantNames ?? []
            return {
              ...m,
              threadSummary: {
                replyCount: (prevSum?.replyCount ?? 0) + 1,
                lastReplyAt: Math.max(prevSum?.lastReplyAt ?? 0, message.createdAt),
                participantNames: names.includes(message.senderName)
                  ? names
                  : [...names, message.senderName].slice(0, 6),
              },
            }
          }),
        },
      }
    }
    return { ...prev, channels: nextChannels, threads: nextThreads, details: nextDetails }
  }

  const existed = detail ? detail.messages.some((m) => m.id === message.id) : false
  const myAccountId = detail?.myAccountId ?? ''
  const isFromSelf = Boolean(myAccountId) && message.senderType === 'account' && message.senderId === myAccountId
  const shouldBumpUnread =
    !isUpdateOrSelf &&
    !existed &&
    !message.ephemeralTo &&
    !message.deletedAt &&
    !isFromSelf &&
    prev.activeChannelId !== message.channelId
  const mentionedMe =
    shouldBumpUnread &&
    message.mentions.some(
      (m) => m.kind === 'everyone' || (m.kind === 'account' && Boolean(myAccountId) && m.id === myAccountId),
    )

  const preview = messagePreviewText(message)
  const latestSeq = detail?.messages.reduce((max, item) => Math.max(max, item.seq), 0) ?? 0
  const isLatestMessage = !detail || latestSeq === 0 || message.seq >= latestSeq
  const nextChannels = sortChannels(
    prev.channels.map((c) => {
      if (c.id !== message.channelId || message.ephemeralTo) return c
      const shouldUpdatePreview =
        Boolean(preview) && (!isUpdateOrSelf || isLatestMessage || message.createdAt >= c.lastMessageAt)
      return {
        ...c,
        updatedAt: Math.max(c.updatedAt, message.createdAt),
        lastMessageAt: Math.max(c.lastMessageAt, message.createdAt),
        ...(shouldUpdatePreview ? { lastMessageText: preview } : {}),
        ...(shouldBumpUnread
          ? {
              unreadCount: (c.unreadCount ?? 0) + 1,
              mentionCount: (c.mentionCount ?? 0) + (mentionedMe ? 1 : 0),
            }
          : {}),
      }
    }),
  )
  const nextThreads = prev.threads[message.id]
    ? { ...prev.threads, [message.id]: { ...prev.threads[message.id]!, root: message } }
    : prev.threads
  if (!detail) return { ...prev, channels: nextChannels, threads: nextThreads }
  const nextMessages = existed
    ? detail.messages.map((m) => (m.id === message.id ? message : m))
    : [...detail.messages, message].sort((a, b) => a.seq - b.seq)
  const nextMembers =
    message.senderType === 'account' && message.senderId && !message.ephemeralTo
      ? bumpMemberLastRead(detail.members, message.channelId, message.senderId, message.seq)
      : detail.members
  return {
    ...prev,
    channels: nextChannels,
    threads: nextThreads,
    details: {
      ...prev.details,
      [message.channelId]: { ...detail, messages: nextMessages, members: nextMembers },
    },
  }
}

function appendCoalescedRunEvents(
  existing: readonly ChannelRunEvent[],
  incoming: readonly ChannelRunEvent[],
): ChannelRunEvent[] {
  const next = existing.slice()
  for (const ev of incoming) {
    const last = next.at(-1)
    if (ev.kind === 'delta' && last?.kind === 'delta') {
      next[next.length - 1] = { ...last, text: (last.text ?? '') + (ev.text ?? ''), ts: ev.ts }
    } else if (ev.kind === 'thinking' && last?.kind === 'thinking') {
      next[next.length - 1] = { ...last, text: (last.text ?? '') + (ev.text ?? ''), ts: ev.ts }
    } else {
      next.push(ev)
    }
  }
  return next
}

export function reduceQueuedRunEvents(
  prev: ChannelStoreState,
  batch: ReadonlyMap<string, ChannelRunEvent[]>,
): ChannelStoreState {
  let changed = false
  const nextRuns = { ...prev.runs }
  for (const [runId, events] of batch) {
    const run = nextRuns[runId]
    if (!run || !events.length) continue
    changed = true
    let nextStatus = run.status
    for (const ev of events) {
      if (ev.kind === 'done') nextStatus = 'done'
      else if (ev.kind === 'error') nextStatus = 'failed'
      else if (ev.kind === 'cancelled') nextStatus = 'cancelled'
      else if (ev.kind === 'approval') nextStatus = 'waiting_approval'
    }
    nextRuns[runId] = {
      ...run,
      status: nextStatus,
      events: appendCoalescedRunEvents(run.events, events),
    }
  }
  return changed ? { ...prev, runs: nextRuns } : prev
}
