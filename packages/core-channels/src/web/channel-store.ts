import { KeyedSingleflight, registerWorkspaceCache } from '@biu/web-client/cache'
import { useSyncExternalStore } from 'react'
import { resetWorkspaceMembersCache } from './workspace-members-cache.ts'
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
  ChannelSummary,
  ChannelThreadPayload,
  ForumPostStatus,
  GroupChannelKind,
} from '../shared/channel-types.ts'
import {
  deleteChannelApi,
  deleteChannelMemberApi,
  fetchChannelDetailApi,
  fetchChannelMessagesPageApi,
  fetchChannelRunApi,
  fetchChannelsListApi,
  fetchChannelThreadApi,
  patchChannelAgentContextModeApi,
  patchChannelApi,
  patchChannelMessageApi,
  patchChannelPreferencesApi,
  postAddChannelMemberApi,
  postAddChannelMembersApi,
  postAutoNameChannelApi,
  postChannelMessageApi,
  postChannelPinMessageApi,
  postChannelReactionApi,
  postChannelReadApi,
  postChannelSaveMessageApi,
  postChannelThreadFollowApi,
  postCreateChannelApi,
  postLeaveChannelApi,
  postOpenOrCreateDmApi,
  deleteChannelMessageApi,
  type BatchAddChannelMembersResult,
} from './channel-http-api.ts'
import {
  MAX_CACHED_CHANNEL_DETAILS,
  MAX_CACHED_RUNS,
  MAX_CACHED_THREADS,
  createEmptyChannelStoreState,
  deriveSidebarThreadsFromMessages,
  pruneRecord,
  reduceChannelMessageUpsert,
  reduceChannelRead,
  reduceChannelSummaryUpdate,
  reduceDetailMembers,
  reduceMessageReactions,
  reduceRemoveChannel,
  reduceThreadFollow,
  type ChannelStoreState,
  type ChannelTypingUser,
} from './channel-state-helpers.ts'
import { bindChannelRealtimeWithStore } from './channel-ws-sync.ts'
import {
  clearSeededChannelDetail,
  clearSeededChannelsList,
  consumeSeededChannelDetail,
  consumeSeededChannelsList,
  resetChannelSeed,
  seedChannelFetches,
} from './channel-seed.ts'
import { tChannels } from './locales/index.ts'

export { seedChannelFetches }

export type { ChannelTypingUser, ChannelStoreState } from './channel-state-helpers.ts'
export type { BatchAddChannelMembersResult } from './channel-http-api.ts'
export {
  loadChannelWebhooks,
  createChannelWebhook,
  updateChannelWebhook,
  rotateChannelWebhook,
  testChannelWebhook,
  deleteChannelWebhook,
  syncChannelToAgent,
  summarizeChannel,
  saveChannelContentAsPage,
  uploadChannelAttachment,
  loadChannelPins,
  loadSavedChannelMessages,
  searchChannelMessages,
  notifyChannelTyping,
  cancelChannelRun,
  decideChannelApproval,
} from './channel-http-api.ts'

let state: ChannelStoreState = createEmptyChannelStoreState()

const listeners = new Set<() => void>()

function emit() {
  for (const fn of listeners) fn()
}

function setState(updater: (prev: ChannelStoreState) => ChannelStoreState) {
  const next = updater(state)
  if (next === state) return
  state = next
  emit()
}

export function getChannelStoreState(): ChannelStoreState {
  return state
}

export function subscribeChannelStore(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function useChannelStore<T>(selector: (s: ChannelStoreState) => T): T {
  return useSyncExternalStore(
    subscribeChannelStore,
    () => selector(state),
    () => selector(state),
  )
}

const lastSentReadSeqByChannel = new Map<string, number>()
const channelsListSingleflight = new KeyedSingleflight<string, ChannelSummary[]>()
const channelDetailSingleflight = new KeyedSingleflight<string, ChannelDetailPayload | null>()

export function resetChannelStore() {
  lastSentReadSeqByChannel.clear()
  channelsListSingleflight.clear()
  channelDetailSingleflight.clear()
  resetChannelSeed()
  resetWorkspaceMembersCache()
  state = createEmptyChannelStoreState()
  emit()
}

registerWorkspaceCache('core-channels-store', resetChannelStore)

export function setActiveChannelId(channelId: string | null) {
  setState((prev) => (prev.activeChannelId === channelId ? prev : { ...prev, activeChannelId: channelId }))
}

function applyChannelSummaryUpdate(channel: ChannelSummary) {
  setState((prev) => reduceChannelSummaryUpdate(prev, channel))
}

function upsertChannelMessage(message: ChannelMessageView, isUpdateOrSelf = false) {
  setState((prev) => reduceChannelMessageUpsert(prev, message, isUpdateOrSelf))
}

export async function loadChannels(opts?: { refresh?: boolean }): Promise<ChannelSummary[]> {
  if (opts?.refresh) {
    channelsListSingleflight.delete('list')
    clearSeededChannelsList()
  }
  return channelsListSingleflight.run(
    'list',
    async () => {
      try {
        const seeded = opts?.refresh ? null : consumeSeededChannelsList()
        const rawChannels = (seeded ? await seeded : null) ?? (await fetchChannelsListApi())
        if (!rawChannels) return state.channels
        setState((prev) => {
          const channels = rawChannels.map((ch) => {
            if (ch.threads?.length) return ch
            const detailMsgs = prev.details[ch.id]?.messages
            if (!detailMsgs?.length) return ch
            const derived = deriveSidebarThreadsFromMessages(detailMsgs)
            return derived.length ? { ...ch, threads: derived } : ch
          })
          return { ...prev, channels, loaded: true }
        })
        return state.channels
      } catch {
        return state.channels
      }
    },
    { holdMs: 300 },
  )
}

export async function loadChannelDetail(
  channelId: string,
  opts?: { refresh?: boolean },
): Promise<ChannelDetailPayload | null> {
  if (!channelId) return null
  if (opts?.refresh) {
    channelDetailSingleflight.delete(channelId)
    clearSeededChannelDetail(channelId)
  }
  return channelDetailSingleflight.run(
    channelId,
    async () => {
      try {
        const seeded = opts?.refresh ? null : consumeSeededChannelDetail(channelId)
        const detail = (seeded ? await seeded : null) ?? (await fetchChannelDetailApi(channelId))
        if (!detail) return null
        const derivedThreads =
          detail.channel.threads !== undefined
            ? detail.channel.threads
            : deriveSidebarThreadsFromMessages(detail.messages ?? [])
        const hydratedChannel: ChannelSummary = derivedThreads.length
          ? { ...detail.channel, threads: derivedThreads }
          : detail.channel
        const hydratedDetail: ChannelDetailPayload = { ...detail, channel: hydratedChannel }
        setState((prev) => {
          const exists = prev.channels.some((c) => c.id === hydratedChannel.id)
          const channels = hydratedChannel.hidden
            ? prev.channels.filter((c) => c.id !== hydratedChannel.id)
            : exists
              ? prev.channels.map((c) => (c.id === hydratedChannel.id ? hydratedChannel : c))
              : [hydratedChannel, ...prev.channels]
          const nextDetails = pruneRecord(
            { ...prev.details, [channelId]: hydratedDetail },
            MAX_CACHED_CHANNEL_DETAILS,
            prev.activeChannelId,
          )
          return { ...prev, channels, details: nextDetails }
        })
        return hydratedDetail
      } catch {
        return null
      }
    },
    { holdMs: 300, shouldHold: (val) => val !== null },
  )
}

export async function createChannel(input: {
  name?: string
  topic?: string
  kind?: GroupChannelKind
  accessMode?: ChannelAccessMode
  forumTags?: string[]
  memberAccountIds?: string[]
  agentIds?: string[]
  agentContextMode?: ChannelAgentContextMode
}): Promise<ChannelDetailPayload> {
  const body = await postCreateChannelApi(input)
  setState((prev) => ({
    ...prev,
    channels: [body.channel, ...prev.channels.filter((c) => c.id !== body.channel.id)],
    details: { ...prev.details, [body.channel.id]: body },
  }))
  return body
}

export async function updateChannel(
  channelId: string,
  patch: {
    name?: string
    topic?: string
    accessMode?: ChannelAccessMode
    kind?: GroupChannelKind
    forumTags?: string[]
  },
): Promise<ChannelSummary> {
  const channel = await patchChannelApi(channelId, patch)
  applyChannelSummaryUpdate(channel)
  return channel
}

export async function renameChannel(channelId: string, name: string): Promise<ChannelSummary> {
  return updateChannel(channelId, { name })
}

export async function autoNameChannel(channelId: string): Promise<ChannelSummary> {
  const channel = await postAutoNameChannelApi(channelId)
  applyChannelSummaryUpdate(channel)
  return channel
}

export async function openOrCreateDm(targetAccountId: string): Promise<ChannelDetailPayload> {
  const body = await postOpenOrCreateDmApi(targetAccountId)
  setState((prev) => ({
    ...prev,
    channels: [body.channel, ...prev.channels.filter((c) => c.id !== body.channel.id)],
    details: { ...prev.details, [body.channel.id]: body },
  }))
  return body
}

export async function deleteChannel(channelId: string): Promise<void> {
  await deleteChannelApi(channelId)
  setState((prev) => reduceRemoveChannel(prev, channelId))
}

export async function addChannelMember(
  channelId: string,
  memberType: ChannelMemberType,
  memberId: string,
  contextMode?: ChannelAgentContextMode,
): Promise<ChannelMemberView[]> {
  const members = await postAddChannelMemberApi(channelId, memberType, memberId, contextMode)
  setState((prev) => reduceDetailMembers(prev, channelId, members))
  return members
}

/** 批量静态导入成员或 Agent（一次性写入快照名单，不动态绑定源视图）。 */
export async function addChannelMembers(
  channelId: string,
  memberType: ChannelMemberType,
  memberIds: string[],
  contextMode?: ChannelAgentContextMode,
): Promise<BatchAddChannelMembersResult> {
  const result = await postAddChannelMembersApi(channelId, memberType, memberIds, contextMode)
  setState((prev) => reduceDetailMembers(prev, channelId, result.members))
  return result
}

export async function updateChannelAgentContextMode(
  channelId: string,
  agentId: string,
  contextMode: ChannelAgentContextMode,
): Promise<ChannelMemberView[]> {
  const members = await patchChannelAgentContextModeApi(channelId, agentId, contextMode)
  setState((prev) => reduceDetailMembers(prev, channelId, members))
  return members
}

export async function removeChannelMember(
  channelId: string,
  memberType: ChannelMemberType,
  memberId: string,
): Promise<ChannelMemberView[]> {
  const members = await deleteChannelMemberApi(channelId, memberType, memberId)
  setState((prev) => reduceDetailMembers(prev, channelId, members))
  return members
}

export async function sendChannelMessage(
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
  const result = await postChannelMessageApi(channelId, input)
  upsertChannelMessage(result.message, true)
  return result
}

export async function loadChannelThread(
  channelId: string,
  rootMsgId: string,
): Promise<ChannelThreadPayload | null> {
  if (!channelId || !rootMsgId) return null
  try {
    const payload = await fetchChannelThreadApi(channelId, rootMsgId)
    if (!payload) return null
    setState((prev) => ({
      ...prev,
      threads: pruneRecord({ ...prev.threads, [payload.root.id]: payload }, MAX_CACHED_THREADS, payload.root.id),
    }))
    return payload
  } catch {
    return null
  }
}

export async function setChannelThreadFollow(
  channelId: string,
  rootMsgId: string,
  follow: boolean,
): Promise<{ ok: true; channelId: string; rootId: string; following: boolean; channel?: ChannelSummary }> {
  const result = await postChannelThreadFollowApi(channelId, rootMsgId, follow)
  setState((prev) => reduceThreadFollow(prev, channelId, result.rootId, result.following, result.channel))
  return {
    ok: true,
    channelId,
    rootId: result.rootId,
    following: result.following,
    ...(result.channel ? { channel: result.channel } : {}),
  }
}

export async function editChannelMessage(
  channelId: string,
  messageId: string,
  text: string,
): Promise<ChannelMessageView> {
  const message = await patchChannelMessageApi(channelId, messageId, { text }, tChannels('error.editMessage'))
  upsertChannelMessage(message, true)
  return message
}

export async function updateForumPost(
  channelId: string,
  messageId: string,
  patch: {
    text?: string
    postTitle?: string
    postTags?: string[]
    postStatus?: ForumPostStatus
  },
): Promise<ChannelMessageView> {
  const message = await patchChannelMessageApi(channelId, messageId, patch, tChannels('error.updatePost'))
  upsertChannelMessage(message, true)
  return message
}

export async function recallChannelMessage(channelId: string, messageId: string): Promise<ChannelMessageView> {
  const message = await deleteChannelMessageApi(channelId, messageId)
  upsertChannelMessage(message, true)
  return message
}

export async function markChannelRead(channelId: string, seq?: number): Promise<void> {
  if (!channelId) return
  if (typeof seq === 'number') {
    const prevSent = lastSentReadSeqByChannel.get(channelId) ?? 0
    if (seq <= prevSent) return
    lastSentReadSeqByChannel.set(channelId, seq)
  }
  setState((prev) => reduceChannelRead(prev, channelId, seq, { bumpSelfMember: true }))
  try {
    await postChannelReadApi(channelId, seq)
  } catch {
    /* ignore */
  }
}

export async function loadOlderChannelMessages(
  channelId: string,
  limit = 60,
): Promise<{ added: number; hasMore: boolean }> {
  const current = state.details[channelId]
  if (!current || current.messages.length === 0) return { added: 0, hasMore: false }
  const oldestSeq = current.messages[0]!.seq
  const page = await fetchChannelMessagesPageApi(channelId, `beforeSeq=${oldestSeq}&limit=${limit}`)
  if (!page) return { added: 0, hasMore: Boolean(current.hasMoreMessages) }
  setState((prev) => {
    const detail = prev.details[channelId]
    if (!detail) return prev
    const existingIds = new Set(detail.messages.map((m) => m.id))
    const merged = [...page.messages.filter((m) => !existingIds.has(m.id)), ...detail.messages].sort(
      (a, b) => a.seq - b.seq,
    )
    return {
      ...prev,
      details: {
        ...prev.details,
        [channelId]: { ...detail, messages: merged, hasMoreMessages: page.hasMore },
      },
    }
  })
  return { added: page.messages.length, hasMore: page.hasMore }
}

export async function loadChannelMessagesAround(channelId: string, messageId: string): Promise<boolean> {
  if (!channelId || !messageId) return false
  const page = await fetchChannelMessagesPageApi(
    channelId,
    `aroundMsgId=${encodeURIComponent(messageId)}&limit=60`,
  )
  if (!page || page.messages.length === 0) return false
  setState((prev) => {
    const detail = prev.details[channelId]
    if (!detail) return prev
    const byId = new Map(detail.messages.map((m) => [m.id, m]))
    for (const m of page.messages) byId.set(m.id, m)
    const merged = [...byId.values()].sort((a, b) => a.seq - b.seq)
    return {
      ...prev,
      details: {
        ...prev.details,
        [channelId]: { ...detail, messages: merged, hasMoreMessages: page.hasMore },
      },
    }
  })
  return true
}

export async function toggleChannelReaction(
  channelId: string,
  messageId: string,
  emoji: string,
): Promise<ChannelReactionSummary[]> {
  const reactions = await postChannelReactionApi(channelId, messageId, emoji)
  setState((prev) => reduceMessageReactions(prev, channelId, messageId, reactions))
  return reactions
}

export async function toggleChannelPinMessage(channelId: string, messageId: string): Promise<ChannelMessageView> {
  const message = await postChannelPinMessageApi(channelId, messageId)
  upsertChannelMessage(message, true)
  return message
}

export async function toggleChannelSaveMessage(
  channelId: string,
  messageId: string,
): Promise<{ saved: boolean; messageId: string }> {
  const saved = await postChannelSaveMessageApi(channelId, messageId)
  setState((prev) => {
    const detail = prev.details[channelId]
    if (!detail) return prev
    return {
      ...prev,
      details: {
        ...prev.details,
        [channelId]: {
          ...detail,
          messages: detail.messages.map((m) => (m.id === messageId ? { ...m, savedByMe: saved } : m)),
        },
      },
    }
  })
  return { saved, messageId }
}

export async function updateChannelPreferences(
  channelId: string,
  patch: { muted?: boolean; pinned?: boolean; hidden?: boolean },
): Promise<ChannelSummary> {
  const updated = await patchChannelPreferencesApi(channelId, patch)
  setState((prev) => reduceChannelSummaryUpdate(prev, updated, { sort: true, respectHidden: true }))
  return updated
}

export async function leaveChannel(channelId: string): Promise<void> {
  await postLeaveChannelApi(channelId)
  setState((prev) => reduceRemoveChannel(prev, channelId))
}

export async function loadChannelRun(channelId: string, runId: string): Promise<ChannelRunDetail | null> {
  try {
    const run = await fetchChannelRunApi(channelId, runId)
    if (!run) return null
    setState((prev) => ({
      ...prev,
      runs: pruneRecord(
        { ...prev.runs, [runId]: run },
        MAX_CACHED_RUNS,
        prev.inspected?.runId ?? runId,
      ),
    }))
    return run
  } catch {
    return null
  }
}

export function openChannelRunTrace(channelId: string, runId: string) {
  if (!channelId || !runId) return
  setState((prev) => ({ ...prev, inspected: { channelId, runId } }))
  void loadChannelRun(channelId, runId)
}

export function bindChannelRealtime(snapshot?: {
  onMessage?: (type: string, handler: (payload: unknown) => void) => () => void
}) {
  return bindChannelRealtimeWithStore(
    {
      setState,
      resetStore: resetChannelStore,
      reloadChannels: () => {
        void loadChannels()
      },
    },
    snapshot,
  )
}
