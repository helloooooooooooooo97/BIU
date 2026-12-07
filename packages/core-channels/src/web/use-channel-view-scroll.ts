import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { SetURLSearchParams } from 'react-router-dom'
import type { ChannelMessageView } from '../shared/channel-types.ts'
import type { ChannelMessageListHandle } from './channel-message-list.tsx'
import {
  loadChannelMessagesAround,
  loadOlderChannelMessages,
  markChannelRead,
} from './channel-store.ts'
import {
  CHANNEL_FIRST_PAINT_MESSAGES,
  CHANNEL_REVEAL_BATCH,
  EMBED_INITIAL_MESSAGES,
  EMBED_REVEAL_BATCH,
  runAsyncWithFinally,
} from './channel-view-helpers.ts'

export function useChannelViewScroll({
  channelId,
  embed,
  detail,
  mainMessages,
  messages,
  activitiesCount,
  activeThreadRootId,
  myAccountId,
  searchParams,
  setSearchParams,
  scrollRef,
  messageListRef,
}: {
  channelId: string
  embed: boolean
  detail: { channel: { id: string; lastReadSeq?: number; unreadCount?: number }; hasMoreMessages?: boolean } | undefined
  mainMessages: ChannelMessageView[]
  messages: ChannelMessageView[]
  activitiesCount: number
  activeThreadRootId: string | null
  myAccountId: string
  searchParams: URLSearchParams
  setSearchParams: SetURLSearchParams
  scrollRef: RefObject<HTMLDivElement | null>
  messageListRef: RefObject<ChannelMessageListHandle | null>
}) {
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [unreadDividerSeq, setUnreadDividerSeq] = useState<number | null>(null)
  const [pendingNewCount, setPendingNewCount] = useState(0)
  const [revealLimit, setRevealLimit] = useState(() => (embed ? EMBED_INITIAL_MESSAGES : CHANNEL_FIRST_PAINT_MESSAGES))

  const nearBottomRef = useRef(true)
  const prevMsgCountRef = useRef(0)
  const prevLastMsgIdRef = useRef('')
  const unreadAnchorCapturedRef = useRef('')
  const embedPrependingRef = useRef(false)

  const resetScrollState = useCallback(() => {
    setUnreadDividerSeq(null)
    setPendingNewCount(0)
    setRevealLimit(embed ? EMBED_INITIAL_MESSAGES : CHANNEL_FIRST_PAINT_MESSAGES)
    nearBottomRef.current = true
    prevMsgCountRef.current = 0
    prevLastMsgIdRef.current = ''
    unreadAnchorCapturedRef.current = ''
  }, [embed])

  const visibleMessages = useMemo(() => {
    if (activeThreadRootId || messages.length <= revealLimit) return messages
    return messages.slice(messages.length - revealLimit)
  }, [activeThreadRootId, messages, revealLimit])

  useEffect(() => {
    if (embed || activeThreadRootId || revealLimit >= messages.length) return
    const bump = () => setRevealLimit((cur) => Math.min(messages.length, cur + CHANNEL_REVEAL_BATCH))
    if (typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame(bump)
      return () => cancelAnimationFrame(id)
    }
    const timer = window.setTimeout(bump, 16)
    return () => window.clearTimeout(timer)
  }, [activeThreadRootId, embed, messages.length, revealLimit])

  const jumpToMessage = useCallback(
    async (targetMsgId: string) => {
      if (!targetMsgId) return
      setRevealLimit(Number.MAX_SAFE_INTEGER)
      const exists = messages.some((m) => m.id === targetMsgId)
      if (!exists) {
        await loadChannelMessagesAround(channelId, targetMsgId)
      }
      setHighlightedMsgId(targetMsgId)
      requestAnimationFrame(() => {
        if (messageListRef.current?.scrollToMessage(targetMsgId)) return
        const node = scrollRef.current?.querySelector<HTMLElement>(
          `[data-msg-id="${CSS.escape ? CSS.escape(targetMsgId) : targetMsgId}"]`,
        )
        if (typeof node?.scrollIntoView === 'function') {
          node.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }
      })
      window.setTimeout(() => {
        setHighlightedMsgId((cur) => (cur === targetMsgId ? null : cur))
      }, 2400)
    },
    [channelId, messageListRef, messages, scrollRef],
  )

  const targetMsgParam = embed ? null : searchParams.get('msg')
  useEffect(() => {
    if (embed || !targetMsgParam || !detail || detail.channel.id !== channelId) return
    void jumpToMessage(targetMsgParam)
    const next = new URLSearchParams(searchParams)
    next.delete('msg')
    next.delete('trace')
    setSearchParams(next, { replace: true })
  }, [channelId, detail, embed, jumpToMessage, searchParams, setSearchParams, targetMsgParam])

  // 进入频道后捕获一次未读游标用于渲染「以下是新消息」分割线，并上报已读
  useEffect(() => {
    if (!detail || detail.channel.id !== channelId || activeThreadRootId) return
    if (unreadAnchorCapturedRef.current !== channelId) {
      unreadAnchorCapturedRef.current = channelId
      const lastRead = detail.channel.lastReadSeq ?? 0
      const hasUnread =
        (detail.channel.unreadCount ?? 0) > 0 &&
        mainMessages.some((m) => !m.ephemeralTo && !m.deletedAt && m.seq > lastRead && m.senderId !== myAccountId)
      setUnreadDividerSeq(hasUnread ? lastRead : null)
    }
    const latestSeq = mainMessages.at(-1)?.seq ?? 0
    if (
      latestSeq > 0 &&
      nearBottomRef.current &&
      ((detail.channel.unreadCount ?? 0) > 0 || latestSeq > (detail.channel.lastReadSeq ?? 0))
    ) {
      void markChannelRead(channelId, latestSeq)
    }
  }, [activeThreadRootId, channelId, detail, mainMessages, myAccountId])

  const getScrollContainer = useCallback(() => {
    const stage = scrollRef.current
    if (!embed) return stage
    return stage?.closest<HTMLElement>('.fsdb-right-body') ?? stage
  }, [embed, scrollRef])

  // 智能滚动：仅首次加载、自己在底部或自己刚发消息时滚到底部；往上翻历史时显示「N 条新消息」胶囊
  useEffect(() => {
    const el = getScrollContainer()
    const lastMsg = messages.at(-1)
    const lastId = lastMsg?.id ?? ''
    const isInitialLoad = prevMsgCountRef.current === 0 && messages.length > 0
    const appendedAtEnd =
      Boolean(lastId) && lastId !== prevLastMsgIdRef.current && messages.length > prevMsgCountRef.current
    const sentByMe = Boolean(
      lastMsg && myAccountId && lastMsg.senderType === 'account' && lastMsg.senderId === myAccountId,
    )

    prevMsgCountRef.current = messages.length
    prevLastMsgIdRef.current = lastId

    if (!el || embedPrependingRef.current) return
    if (isInitialLoad || sentByMe || nearBottomRef.current) {
      el.scrollTop = el.scrollHeight
      nearBottomRef.current = true
      setPendingNewCount((n) => (n === 0 ? n : 0))
      if (
        !activeThreadRootId &&
        lastMsg?.seq &&
        ((detail?.channel.unreadCount ?? 0) > 0 || lastMsg.seq > (detail?.channel.lastReadSeq ?? 0))
      ) {
        void markChannelRead(channelId, lastMsg.seq)
      }
    } else if (appendedAtEnd) {
      setPendingNewCount((n) => n + 1)
    }
  }, [
    activeThreadRootId,
    activitiesCount,
    channelId,
    detail?.channel.lastReadSeq,
    detail?.channel.unreadCount,
    getScrollContainer,
    messages,
    myAccountId,
  ])

  useEffect(() => {
    if (!embed) return
    const stage = scrollRef.current
    const scroller = getScrollContainer()
    if (!stage || !scroller || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (embedPrependingRef.current) return
      if (nearBottomRef.current) {
        scroller.scrollTop = scroller.scrollHeight
      }
    })
    ro.observe(stage)
    return () => ro.disconnect()
  }, [channelId, embed, getScrollContainer])

  const handleLoadOlder = useCallback(async () => {
    const el = getScrollContainer()
    if (embed && !activeThreadRootId && revealLimit < messages.length) {
      const prevHeight = el?.scrollHeight ?? 0
      const prevTop = el?.scrollTop ?? 0
      nearBottomRef.current = false
      embedPrependingRef.current = true
      setRevealLimit((cur) => Math.min(messages.length, cur + EMBED_REVEAL_BATCH))
      if (el) {
        requestAnimationFrame(() => {
          const delta = el.scrollHeight - prevHeight
          if (delta > 0) el.scrollTop = prevTop + delta
          embedPrependingRef.current = false
        })
      } else {
        embedPrependingRef.current = false
      }
      return
    }
    if (loadingOlder || !detail?.hasMoreMessages) return
    const prevHeight = el?.scrollHeight ?? 0
    const prevTop = el?.scrollTop ?? 0
    nearBottomRef.current = false
    embedPrependingRef.current = true
    setLoadingOlder(true)
    await runAsyncWithFinally(
      async () => {
        const res = await loadOlderChannelMessages(channelId)
        if (res.added > 0) {
          if (embed) setRevealLimit((cur) => cur + res.added)
          if (el) {
            requestAnimationFrame(() => {
              const delta = el.scrollHeight - prevHeight
              if (delta > 0) el.scrollTop = prevTop + delta
              embedPrependingRef.current = false
            })
          } else {
            embedPrependingRef.current = false
          }
        } else {
          embedPrependingRef.current = false
        }
      },
      () => setLoadingOlder(false),
    )
  }, [
    activeThreadRootId,
    channelId,
    detail?.hasMoreMessages,
    embed,
    getScrollContainer,
    loadingOlder,
    messages.length,
    revealLimit,
  ])

  useEffect(() => {
    const el = getScrollContainer()
    if (!el) return
    let lastTop = el.scrollTop
    let scrollRaf = 0
    const flushScroll = () => {
      scrollRaf = 0
      const top = el.scrollTop
      const scrollingUp = top < lastTop - 1
      lastTop = top
      const distToBottom = el.scrollHeight - top - el.clientHeight
      const near = embed ? !scrollingUp && distToBottom < 48 : distToBottom < 120
      if (scrollingUp && embed) {
        nearBottomRef.current = false
      } else if (near || !embed) {
        nearBottomRef.current = near
      }
      if (near && pendingNewCount > 0) {
        setPendingNewCount(0)
        const latestSeq = messages.at(-1)?.seq ?? 0
        if (latestSeq > 0) void markChannelRead(channelId, latestSeq)
      }
      const hasHiddenLocal = embed && !activeThreadRootId && revealLimit < messages.length
      if (embed) {
        if (scrollingUp && (hasHiddenLocal || (detail?.hasMoreMessages && !loadingOlder))) {
          const stageEl = scrollRef.current
          if (stageEl && stageEl.getBoundingClientRect().top >= el.getBoundingClientRect().top - 240) {
            void handleLoadOlder()
          }
        }
      } else if (top < 60 && detail?.hasMoreMessages && !loadingOlder) {
        void handleLoadOlder()
      }
    }
    const onScroll = () => {
      if (typeof requestAnimationFrame !== 'function') {
        flushScroll()
        return
      }
      if (scrollRaf) return
      scrollRaf = requestAnimationFrame(flushScroll)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      if (scrollRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(scrollRaf)
    }
  }, [
    activeThreadRootId,
    channelId,
    detail?.hasMoreMessages,
    embed,
    getScrollContainer,
    handleLoadOlder,
    loadingOlder,
    messages,
    pendingNewCount,
    revealLimit,
  ])

  const scrollToBottom = useCallback(() => {
    const el = getScrollContainer()
    if (el) {
      if (typeof el.scrollTo === 'function') {
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
      } else {
        el.scrollTop = el.scrollHeight
      }
    }
    nearBottomRef.current = true
    setPendingNewCount(0)
    const latestSeq = messages.at(-1)?.seq ?? 0
    if (latestSeq > 0) void markChannelRead(channelId, latestSeq)
  }, [channelId, getScrollContainer, messages])

  return {
    visibleMessages,
    highlightedMsgId,
    loadingOlder,
    unreadDividerSeq,
    pendingNewCount,
    revealLimit,
    jumpToMessage,
    handleLoadOlder,
    scrollToBottom,
    resetScrollState,
  }
}
