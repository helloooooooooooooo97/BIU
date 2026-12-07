import { onAppEvents } from '@biu/web-client/app-events'
import type {
  ChannelAgentActivity,
  ChannelMemberView,
  ChannelMessageView,
  ChannelReactionSummary,
  ChannelRunEvent,
  ChannelSummary,
} from '../shared/channel-types.ts'
import {
  bumpMemberLastRead,
  reduceChannelMessageUpsert,
  reduceChannelRead,
  reduceChannelSummaryUpdate,
  reduceDetailActivities,
  reduceDetailMembers,
  reduceMessageReactions,
  reduceQueuedRunEvents,
  reduceRemoveChannel,
  type ChannelStoreState,
} from './channel-state-helpers.ts'

export interface ChannelRealtimeStoreBridge {
  setState(updater: (prev: ChannelStoreState) => ChannelStoreState): void
  resetStore(): void
  reloadChannels(): void
}

export function bindChannelRealtimeWithStore(
  bridge: ChannelRealtimeStoreBridge,
  snapshot?: { onMessage?: (type: string, handler: (payload: unknown) => void) => () => void },
): () => void {
  const offs: Array<() => void> = []

  // rAF-batched queue for bursty channel/message & channel/typing WS frames
  const queuedMessages: ChannelMessageView[] = []
  const queuedTypings = new Map<string, { channelId: string; accountId: string; accountName: string; ts: number }>()
  let messageBatchFrame: number | ReturnType<typeof setTimeout> | null = null

  const cancelMessageBatchFrame = () => {
    if (messageBatchFrame !== null) {
      if (typeof cancelAnimationFrame === 'function' && typeof messageBatchFrame === 'number') {
        cancelAnimationFrame(messageBatchFrame)
      } else {
        clearTimeout(messageBatchFrame)
      }
      messageBatchFrame = null
    }
  }

  const flushQueuedMessagesAndTyping = () => {
    cancelMessageBatchFrame()
    if (queuedMessages.length === 0 && queuedTypings.size === 0) return
    const messages = queuedMessages.splice(0, queuedMessages.length)
    const typings = [...queuedTypings.values()]
    queuedTypings.clear()
    bridge.setState((prev) => {
      let next = prev
      for (const msg of messages) {
        next = reduceChannelMessageUpsert(next, msg)
        if (msg.senderType === 'account') {
          const list = next.typingByChannel[msg.channelId]
          if (list?.length && list.some((t) => t.accountId === msg.senderId)) {
            next = {
              ...next,
              typingByChannel: {
                ...next.typingByChannel,
                [msg.channelId]: list.filter((t) => t.accountId !== msg.senderId),
              },
            }
          }
        }
      }
      if (typings.length > 0) {
        const now = Date.now()
        let typingByChannel = next.typingByChannel
        for (const item of typings) {
          const cur = (typingByChannel[item.channelId] ?? []).filter(
            (t) => now - t.ts < 4500 && t.accountId !== item.accountId,
          )
          typingByChannel = {
            ...typingByChannel,
            [item.channelId]: [
              ...cur,
              { accountId: item.accountId, accountName: item.accountName, ts: item.ts },
            ],
          }
        }
        next = { ...next, typingByChannel }
      }
      return next
    })
  }

  const scheduleMessageBatchFlush = () => {
    if (messageBatchFrame !== null) return
    messageBatchFrame =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(flushQueuedMessagesAndTyping)
        : setTimeout(flushQueuedMessagesAndTyping, 16)
  }

  const discardPendingBatches = () => {
    cancelMessageBatchFrame()
    queuedMessages.length = 0
    queuedTypings.clear()
  }

  offs.push(
    onAppEvents(['biu:account-token', 'biu:workspace-profile', 'biu:workspace-switch'], () => {
      discardPendingBatches()
      bridge.resetStore()
      bridge.reloadChannels()
    }),
  )
  if (snapshot?.onMessage) {
    offs.push(
      snapshot.onMessage('ws/reconnect', () => {
        bridge.reloadChannels()
      }),
    )
    offs.push(
      snapshot.onMessage('channel/message', (payload) => {
        const msg = (payload as { message?: ChannelMessageView } | null)?.message
        if (!msg?.id) return
        queuedMessages.push(msg)
        scheduleMessageBatchFlush()
      }),
    )
    offs.push(
      snapshot.onMessage('channel/reactions', (payload) => {
        const data = payload as { channelId?: string; messageId?: string; reactions?: ChannelReactionSummary[] } | null
        if (data?.channelId && data.messageId && Array.isArray(data.reactions)) {
          bridge.setState((prev) => reduceMessageReactions(prev, data.channelId!, data.messageId!, data.reactions!))
        }
      }),
    )
    offs.push(
      snapshot.onMessage('channel/typing', (payload) => {
        const data = payload as { channelId?: string; accountId?: string; accountName?: string; ts?: number } | null
        if (!data?.channelId || !data.accountId) return
        const ts = Number(data.ts) || Date.now()
        queuedTypings.set(`${data.channelId}\0${data.accountId}`, {
          channelId: data.channelId,
          accountId: data.accountId,
          accountName: data.accountName || data.accountId,
          ts,
        })
        scheduleMessageBatchFlush()
      }),
    )
    offs.push(
      snapshot.onMessage('channel/message-updated', (payload) => {
        const msg = (payload as { message?: ChannelMessageView } | null)?.message
        if (msg?.id) bridge.setState((prev) => reduceChannelMessageUpsert(prev, msg, true))
      }),
    )
    offs.push(
      snapshot.onMessage('channel/read', (payload) => {
        const data = payload as { channelId?: string; lastReadSeq?: number } | null
        if (!data?.channelId) return
        bridge.setState((prev) => reduceChannelRead(prev, data.channelId!, Number(data.lastReadSeq ?? 0)))
      }),
    )
    offs.push(
      snapshot.onMessage('channel/member-read', (payload) => {
        const data = payload as {
          channelId?: string
          accountId?: string
          lastReadSeq?: number
          name?: string
          avatar?: string
        } | null
        const channelId = data?.channelId
        const accountId = data?.accountId
        const seq = Number(data?.lastReadSeq ?? 0)
        if (!channelId || !accountId || !Number.isFinite(seq) || seq <= 0) return
        bridge.setState((prev) => {
          const detail = prev.details[channelId]
          if (!detail) return prev
          const nextMembers = bumpMemberLastRead(detail.members, channelId, accountId, seq, {
            name: data?.name,
            avatar: data?.avatar,
            myAccountId: detail.myAccountId,
          })
          if (nextMembers === detail.members) return prev
          return {
            ...prev,
            details: {
              ...prev.details,
              [channelId]: { ...detail, members: nextMembers },
            },
          }
        })
      }),
    )
    offs.push(
      snapshot.onMessage('channel/agent-status', (payload) => {
        const data = payload as { channelId?: string; activities?: ChannelAgentActivity[] } | null
        if (!data?.channelId || !Array.isArray(data.activities)) return
        bridge.setState((prev) => reduceDetailActivities(prev, data.channelId!, data.activities!))
      }),
    )
    offs.push(
      snapshot.onMessage('channel/members', (payload) => {
        const data = payload as { channelId?: string; members?: ChannelMemberView[] } | null
        if (!data?.channelId || !Array.isArray(data.members)) return
        bridge.setState((prev) => reduceDetailMembers(prev, data.channelId!, data.members!))
      }),
    )
    offs.push(
      snapshot.onMessage('channel/updated', (payload) => {
        const ch = (payload as { channel?: ChannelSummary } | null)?.channel
        if (!ch?.id) return
        bridge.setState((prev) => reduceChannelSummaryUpdate(prev, ch, { sort: true, respectHidden: true }))
      }),
    )
    offs.push(
      snapshot.onMessage('channel/deleted', (payload) => {
        const id = (payload as { id?: string } | null)?.id
        if (!id) return
        bridge.setState((prev) => reduceRemoveChannel(prev, id))
      }),
    )
    const queuedRunEvents = new Map<string, ChannelRunEvent[]>()
    let runEventFrame: number | ReturnType<typeof setTimeout> | null = null
    const flushQueuedRunEvents = () => {
      if (runEventFrame !== null) {
        if (typeof cancelAnimationFrame === 'function' && typeof runEventFrame === 'number') {
          cancelAnimationFrame(runEventFrame)
        } else {
          clearTimeout(runEventFrame)
        }
        runEventFrame = null
      }
      if (queuedRunEvents.size === 0) return
      const batch = new Map(queuedRunEvents)
      queuedRunEvents.clear()
      bridge.setState((prev) => reduceQueuedRunEvents(prev, batch))
    }
    offs.push(
      snapshot.onMessage('channel/run-event', (payload) => {
        const data = payload as { channelId?: string; runId?: string; event?: ChannelRunEvent } | null
        if (!data?.runId || !data.event) return
        const list = queuedRunEvents.get(data.runId) ?? []
        list.push(data.event)
        queuedRunEvents.set(data.runId, list)
        const isStreamDelta = data.event.kind === 'delta' || data.event.kind === 'thinking'
        if (!isStreamDelta) {
          flushQueuedRunEvents()
          return
        }
        if (runEventFrame === null) {
          runEventFrame =
            typeof requestAnimationFrame === 'function'
              ? requestAnimationFrame(flushQueuedRunEvents)
              : setTimeout(flushQueuedRunEvents, 32)
        }
      }),
    )
    offs.push(() => {
      flushQueuedMessagesAndTyping()
      flushQueuedRunEvents()
    })
  }
  return () => {
    for (const off of offs) off()
  }
}
