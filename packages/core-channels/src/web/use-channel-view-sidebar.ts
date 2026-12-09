import { useCallback, useEffect, useRef, useState } from 'react'
import type { NavigateFunction } from 'react-router-dom'
import { channelAppPath, sessionAppPath, type SessionViewService } from '@biu/web-session-view'
import type {
  ChannelMemberView,
  ChannelMessageView,
  ChannelSavedMessageView,
  ChannelSearchHit,
  ChannelSummary,
} from '../shared/channel-types.ts'
import type { ChannelFloatingTab } from './channel-floating-sidebar.tsx'
import {
  loadChannelPins,
  loadSavedChannelMessages,
  openOrCreateDm,
  saveChannelContentAsPage,
  searchChannelMessages,
  summarizeChannel,
  toggleChannelPinMessage,
  toggleChannelSaveMessage,
  updateChannelPreferences,
} from './channel-store.ts'
import {
  INITIAL_SUMMARY_STATE,
  saveChannelMessageAsPageSafe,
  type ChannelSummaryState,
} from './channel-view-helpers.ts'
import { tChannels } from './locales/index.ts'

export function useChannelViewSidebar({
  channelId,
  channel,
  memberById,
  activeThreadRootId,
  activeTraceId,
  sessionView,
  navigate,
  closeThread,
  jumpToMessage,
  setError,
}: {
  channelId: string
  channel: ChannelSummary | undefined
  memberById: Map<string, ChannelMemberView>
  activeThreadRootId: string | null
  activeTraceId: string | null
  sessionView?: SessionViewService
  navigate: NavigateFunction
  closeThread: () => void
  jumpToMessage: (msgId: string) => Promise<void>
  setError: (msg: string) => void
}) {
  const [floatingTab, setFloatingTab] = useState<ChannelFloatingTab | null>(null)
  const [pinnedMessages, setPinnedMessages] = useState<ChannelMessageView[]>([])
  const [savedMessages, setSavedMessages] = useState<ChannelSavedMessageView[]>([])
  const [searchQuery, setSearchQuery] = useState('')
  const [searchSenderId, setSearchSenderId] = useState('')
  const [searchHits, setSearchHits] = useState<ChannelSearchHit[]>([])
  const [searching, setSearching] = useState(false)
  const [summaryState, setSummaryState] = useState<ChannelSummaryState>(INITIAL_SUMMARY_STATE)
  const [savedPageNotice, setSavedPageNotice] = useState<{ id: string; title: string } | null>(null)
  const [agentCard, setAgentCard] = useState<ChannelMemberView | null>(null)
  const summaryReqIdRef = useRef(0)

  const resetSidebarState = useCallback(() => {
    setFloatingTab(null)
    summaryReqIdRef.current += 1
    setSummaryState(INITIAL_SUMMARY_STATE)
  }, [])

  useEffect(() => {
    if (floatingTab !== 'search') return
    const q = searchQuery.trim()
    if (!q) {
      setSearchHits([])
      setSearching(false)
      return
    }
    let cancelled = false
    setSearching(true)
    const timer = window.setTimeout(() => {
      void searchChannelMessages({
        q,
        channelId,
        ...(searchSenderId ? { senderId: searchSenderId } : {}),
        limit: 25,
      })
        .then((hits) => {
          if (!cancelled) setSearchHits(hits)
        })
        .finally(() => {
          if (!cancelled) setSearching(false)
        })
    }, 150)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [channelId, floatingTab, searchQuery, searchSenderId])

  const openPinsPanel = useCallback(() => {
    setFloatingTab('pins')
    void loadChannelPins(channelId).then(setPinnedMessages)
  }, [channelId])

  const openSavedPanel = useCallback(() => {
    setFloatingTab('saved')
    void loadSavedChannelMessages().then(setSavedMessages)
  }, [])

  const handleSummarize = useCallback(
    (unreadOnly = false) => {
      const reqId = ++summaryReqIdRef.current
      setFloatingTab('summary')
      setSummaryState({
        loading: true,
        summary: '',
        messageCount: 0,
        scopeLabel: unreadOnly ? tChannels('summary.scopeUnread') : tChannels('summary.scopeRecent'),
        unreadOnly,
        error: '',
      })
      void summarizeChannel(channelId, unreadOnly)
        .then((res) => {
          if (summaryReqIdRef.current !== reqId) return
          setSummaryState({
            loading: false,
            summary: res.summary,
            messageCount: res.messageCount,
            scopeLabel: res.scopeLabel,
            unreadOnly,
            error: '',
          })
        })
        .catch((err) => {
          if (summaryReqIdRef.current !== reqId) return
          setSummaryState((prev) => ({
            ...prev,
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          }))
        })
    },
    [channelId],
  )

  const handleSaveMessageAsPage = useCallback(
    async (msg: ChannelMessageView) => {
      setError('')
      const res = await saveChannelMessageAsPageSafe(channel?.name, channelId, msg)
      if (res.ok) setSavedPageNotice(res.created)
      else setError(res.error)
    },
    [channel?.name, channelId, setError],
  )

  const handleAgentClick = useCallback(
    (agentId: string) => {
      const member = memberById.get(`agent:${agentId}`)
      if (!member) return
      if (member.isOwn) {
        void sessionView?.load(agentId, { view: 'chat' })
        navigate(sessionAppPath(agentId))
        return
      }
      setAgentCard(member)
      setFloatingTab('agent-card')
    },
    [memberById, navigate, sessionView],
  )

  const handleCloseAgentCard = useCallback(() => setAgentCard(null), [])

  const handleOpenDm = useCallback(
    (targetAccountId: string) => {
      void openOrCreateDm(targetAccountId)
        .then((res) => navigate(channelAppPath(res.channel.id)))
        .catch((err) => setError(err instanceof Error ? err.message : String(err)))
    },
    [navigate, setError],
  )

  const handleLeftChannel = useCallback(() => {
    setFloatingTab(null)
    navigate('/')
  }, [navigate])

  const handleJumpFromSidebar = useCallback(
    (msgId: string) => {
      if (activeThreadRootId || activeTraceId) closeThread()
      void jumpToMessage(msgId)
    },
    [activeThreadRootId, activeTraceId, closeThread, jumpToMessage],
  )

  const handleUnpinMessage = useCallback(
    (msgId: string) => {
      void toggleChannelPinMessage(channelId, msgId).then(() =>
        setPinnedMessages((prev) => prev.filter((x) => x.id !== msgId)),
      )
    },
    [channelId],
  )

  const handleJumpToSaved = useCallback(
    (item: ChannelSavedMessageView) => {
      if (item.channelId === channelId) {
        if (activeThreadRootId || activeTraceId) closeThread()
        void jumpToMessage(item.message.id)
      } else {
        navigate(`${channelAppPath(item.channelId)}?msg=${encodeURIComponent(item.message.id)}`)
      }
    },
    [activeThreadRootId, activeTraceId, channelId, closeThread, jumpToMessage, navigate],
  )

  const handleUnsaveMessage = useCallback((item: ChannelSavedMessageView) => {
    void toggleChannelSaveMessage(item.channelId, item.message.id).then(() =>
      setSavedMessages((prev) => prev.filter((x) => x.message.id !== item.message.id)),
    )
  }, [])

  const handleSummarizeFromSidebar = useCallback(
    (unreadOnly?: boolean) => handleSummarize(Boolean(unreadOnly)),
    [handleSummarize],
  )

  const handleSaveSummaryAsPage = useCallback(() => {
    const scope = summaryState.scopeLabel || tChannels('summary.scopeRecent')
    const title = tChannels('summary.savePageTitle', {
      channel: channel?.name || tChannels('common.channel'),
      scope,
    })
    void saveChannelContentAsPage(title, summaryState.summary)
      .then((created) => {
        setSavedPageNotice(created)
      })
      .catch((err) =>
        setSummaryState((prev) => ({
          ...prev,
          error: err instanceof Error ? err.message : String(err),
        })),
      )
  }, [channel?.name, summaryState.scopeLabel, summaryState.summary])

  const handleToggleChannelPinned = useCallback(() => {
    void updateChannelPreferences(channelId, { pinned: !channel?.pinned }).catch((err) =>
      setError(err instanceof Error ? err.message : String(err)),
    )
  }, [channel?.pinned, channelId, setError])

  const handleToggleChannelMuted = useCallback(() => {
    void updateChannelPreferences(channelId, { muted: !channel?.muted }).catch((err) =>
      setError(err instanceof Error ? err.message : String(err)),
    )
  }, [channel?.muted, channelId, setError])

  return {
    floatingTab,
    setFloatingTab,
    pinnedMessages,
    savedMessages,
    searchQuery,
    setSearchQuery,
    searchSenderId,
    setSearchSenderId,
    searchHits,
    searching,
    summaryState,
    savedPageNotice,
    setSavedPageNotice,
    agentCard,
    resetSidebarState,
    openPinsPanel,
    openSavedPanel,
    handleSummarize,
    handleSaveMessageAsPage,
    handleAgentClick,
    handleCloseAgentCard,
    handleOpenDm,
    handleLeftChannel,
    handleJumpFromSidebar,
    handleUnpinMessage,
    handleJumpToSaved,
    handleUnsaveMessage,
    handleSummarizeFromSidebar,
    handleSaveSummaryAsPage,
    handleToggleChannelPinned,
    handleToggleChannelMuted,
  }
}
