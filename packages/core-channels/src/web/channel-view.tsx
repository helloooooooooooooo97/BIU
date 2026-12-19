import '@biu/core-chat/chat-dock.css'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ChevronDoubleLeftIcon, ChevronDoubleRightIcon, MegaphoneIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { ChatStage as BiuChatStage } from '@biu/biu-ui/chat-pane'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import type { PickService } from '@biu/core-pick/web'
import { emitAppEvent } from '@biu/web-client/app-events'
import { useLocale, useT } from '@biu/public-i18n/react'
import { bindSessionView, type SessionViewService } from '@biu/web-session-view'
import type { SlotsService } from '@biu/web-slots'
import type { ChannelMemberView, ChannelMention, ChannelMessageView } from '../shared/channel-types.ts'
import type { ChannelComposerHandle } from './channel-composer.tsx'
import { ChannelFloatingSidebar } from './channel-floating-sidebar.tsx'
import { ChannelMessageList, type ChannelMessageListHandle } from './channel-message-list.tsx'
import { ChannelRunInspector } from './channel-run-inspector.tsx'
import { ChannelForumBoard, getForumPostStatus } from './channel-forum-view.tsx'
import {
  getChannelStoreState,
  loadChannelDetail,
  loadChannelThread,
  openChannelRunTrace,
  setActiveChannelId,
  useChannelStore,
} from './channel-store.ts'
import {
  EMPTY_ACTIVITIES,
  EMPTY_MEMBERS,
  EMPTY_MESSAGES,
  calendarDayKey,
  formatChannelMessageMarkdown,
  formatDayDivider,
  formatSentAt,
} from './channel-view-helpers.ts'
import { ChannelMessageBody, MemberAvatar, useLiveWorkspaceAvatars } from './channel-view-message-body.tsx'
import { ChannelSavedPageNotice, ChannelViewHeader } from './channel-view-header.tsx'
import { ChannelViewDock } from './channel-view-dock.tsx'
import { ChannelImageLightbox, ChannelLoadingSkeleton, ChannelMessageMenu } from './channel-view-overlays.tsx'
import { useChannelViewScroll } from './use-channel-view-scroll.ts'
import { useChannelViewSidebar } from './use-channel-view-sidebar.ts'
import { useChannelViewActions } from './use-channel-view-actions.ts'
import { CHANNELS_I18N_NS } from './locales/index.ts'

export { formatChannelMessageMarkdown, MemberAvatar }

export const ChannelStage = memo(function ChannelStage({
  channelId,
  embed = false,
  readOnly = false,
  leftHidden,
  expandSidebar,
  inspectorOpen,
  toggleInspector,
  rightToggleTitle,
  useSessionView,
  sessionView,
  slots,
  pick,
}: {
  channelId: string
  embed?: boolean
  readOnly?: boolean
  leftHidden?: boolean
  expandSidebar?: () => void
  inspectorOpen?: boolean
  toggleInspector?: () => void
  rightToggleTitle?: string
  useSessionView?: ReturnType<typeof bindSessionView>
  sessionView?: SessionViewService
  slots?: SlotsService
  pick?: PickService
}) {
  const t = useT(CHANNELS_I18N_NS)
  const locale = useLocale()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const [embedThreadRootId, setEmbedThreadRootId] = useState<string | null>(null)
  const [embedTraceId, setEmbedTraceId] = useState<string | null>(null)
  const activeThreadRootId = embed ? embedThreadRootId : searchParams.get('thread') || null
  const activeTraceId = embed ? embedTraceId : searchParams.get('trace') || null
  const detail = useChannelStore((s) => s.details[channelId])
  const activeThread = useChannelStore((s) => (activeThreadRootId ? s.threads[activeThreadRootId] : undefined))
  const activeTraceAgentName = useChannelStore((s) => (activeTraceId ? s.runs[activeTraceId]?.agentName : undefined))
  const typingUsersRaw = useChannelStore((s) => s.typingByChannel[channelId])
  const workspaceProfile = useWorkspaceProfile()
  const { resolveAvatar, isOnline } = useLiveWorkspaceAvatars()

  const [loading, setLoading] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [lightboxImage, setLightboxImage] = useState<{ url: string; name: string } | null>(null)
  const [error, setError] = useState('')
  const [typingTick, setTypingTick] = useState(0)
  const [headerMembersSlot, setHeaderMembersSlot] = useState<HTMLDivElement | null>(null)
  const composerRef = useRef<ChannelComposerHandle>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const messageListRef = useRef<ChannelMessageListHandle>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const headerMenuRef = useRef<HTMLDivElement>(null)

  const mainMessages = detail?.messages ?? EMPTY_MESSAGES
  const threadRootMessage = useMemo(() => {
    if (!activeThreadRootId) return null
    return activeThread?.root ?? mainMessages.find((m) => m.id === activeThreadRootId) ?? null
  }, [activeThread?.root, activeThreadRootId, mainMessages])
  const threadReplies = activeThread?.replies ?? EMPTY_MESSAGES
  const isThreadFollowed = useMemo(() => {
    if (!activeThreadRootId) return false
    if (typeof activeThread?.following === 'boolean') return activeThread.following
    if (typeof threadRootMessage?.threadSummary?.following === 'boolean') {
      return threadRootMessage.threadSummary.following
    }
    return Boolean(detail?.channel.threads?.some((t) => t.rootId === activeThreadRootId))
  }, [activeThread?.following, activeThreadRootId, detail?.channel.threads, threadRootMessage?.threadSummary?.following])
  const messages = useMemo(() => {
    if (!activeThreadRootId) return mainMessages
    return threadRootMessage ? [threadRootMessage, ...threadReplies] : threadReplies
  }, [activeThreadRootId, mainMessages, threadReplies, threadRootMessage])
  const threadCrumbTitle = useMemo(() => {
    const postTitle = String(threadRootMessage?.meta?.postTitle ?? '').trim()
    if (postTitle) return postTitle.length > 32 ? `${postTitle.slice(0, 32)}…` : postTitle
    const raw = (threadRootMessage?.text ?? '')
      .replace(/[#>*`[\]()]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!raw) return t('common.thread')
    return raw.length > 26 ? `${raw.slice(0, 26)}…` : raw
  }, [t, threadRootMessage?.meta?.postTitle, threadRootMessage?.text])

  const members = detail?.members ?? EMPTY_MEMBERS
  const activities = detail?.activities ?? EMPTY_ACTIVITIES
  const channel = detail?.channel
  const myAccountId = detail?.myAccountId || workspaceProfile.accountId || ''
  const pinnedMessageCount = useMemo(
    () => mainMessages.reduce((acc, m) => (m.pinnedAt && !m.deletedAt ? acc + 1 : acc), 0),
    [mainMessages],
  )
  const memberById = useMemo(() => {
    const map = new Map<string, ChannelMemberView>()
    for (const m of members) map.set(`${m.memberType}:${m.memberId}`, m)
    return map
  }, [members])

  const isDm = channel?.kind === 'dm'
  const isAnnouncement = channel?.kind === 'announcement'
  const isForum = channel?.kind === 'forum'
  const isReadOnlyMember = !isAnnouncement && channel?.canPost === false
  const canPostAnnouncement = !isAnnouncement || (channel?.canPost ?? Boolean(detail?.canManageMembers))
  const activeForumPostStatus = isForum && activeThreadRootId ? getForumPostStatus(threadRootMessage) : null
  const canManageActiveForumPost =
    isForum &&
    Boolean(threadRootMessage) &&
    (Boolean(detail?.canManageMembers) ||
      (threadRootMessage?.senderType === 'account' &&
        Boolean(myAccountId) &&
        threadRootMessage.senderId === myAccountId))
  const peerAvatar = resolveAvatar(channel?.peerAccountId, channel?.peerAvatar)
  const peerOnline = isDm && isOnline(channel?.peerAccountId)

  const openThread = useCallback(
    (rootMsgId: string) => {
      if (embed) {
        setEmbedThreadRootId(rootMsgId)
        setEmbedTraceId(null)
        void loadChannelThread(channelId, rootMsgId)
        return
      }
      const next = new URLSearchParams(searchParams)
      next.set('thread', rootMsgId)
      next.delete('trace')
      setSearchParams(next)
      void loadChannelThread(channelId, rootMsgId)
    },
    [channelId, embed, searchParams, setSearchParams],
  )

  const closeThread = useCallback(() => {
    if (embed) {
      setEmbedThreadRootId(null)
      setEmbedTraceId(null)
      return
    }
    const next = new URLSearchParams(searchParams)
    next.delete('thread')
    next.delete('trace')
    setSearchParams(next)
  }, [embed, searchParams, setSearchParams])

  const openTrace = useCallback(
    (runId: string) => {
      if (!runId) return
      openChannelRunTrace(channelId, runId)
      if (embed) {
        setEmbedTraceId(runId)
        return
      }
      const next = new URLSearchParams(searchParams)
      next.set('trace', runId)
      setSearchParams(next)
    },
    [channelId, embed, searchParams, setSearchParams],
  )

  const closeTrace = useCallback(() => {
    if (embed) {
      setEmbedTraceId(null)
      return
    }
    const next = new URLSearchParams(searchParams)
    next.delete('trace')
    setSearchParams(next)
  }, [embed, searchParams, setSearchParams])

  const scroll = useChannelViewScroll({
    channelId,
    embed,
    detail,
    mainMessages,
    messages,
    activitiesCount: activities.length,
    activeThreadRootId,
    myAccountId,
    searchParams,
    setSearchParams,
    scrollRef,
    messageListRef,
  })

  const sidebar = useChannelViewSidebar({
    channelId,
    channel,
    memberById,
    activeThreadRootId,
    activeTraceId,
    sessionView,
    navigate,
    closeThread,
    jumpToMessage: scroll.jumpToMessage,
    setError,
  })

  const actions = useChannelViewActions({
    channelId,
    channel,
    isDm,
    canManageMembers: Boolean(detail?.canManageMembers),
    myAccountId,
    activeThreadRootId,
    isThreadFollowed,
    headerMenuRef,
    setError,
  })

  const { resetScrollState } = scroll
  const { resetSidebarState } = sidebar
  const { resetActionState, clearReplyTo, handleCloseMsgMenu } = actions

  useEffect(() => {
    if (embed) return
    setActiveChannelId(channelId)
    return () => setActiveChannelId(null)
  }, [channelId, embed])

  useEffect(() => {
    let cancelled = false
    const hasCached = Boolean(getChannelStoreState().details[channelId])
    setLoading(!hasCached)
    setError('')
    setEmbedThreadRootId(null)
    setEmbedTraceId(null)
    resetScrollState()
    resetSidebarState()
    resetActionState()
    void loadChannelDetail(channelId).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [channelId, resetActionState, resetScrollState, resetSidebarState])

  useEffect(() => {
    if (!activeThreadRootId) return
    clearReplyTo()
    handleCloseMsgMenu()
    void loadChannelThread(channelId, activeThreadRootId)
  }, [activeThreadRootId, channelId, clearReplyTo, handleCloseMsgMenu])

  const activeTypingUsers = useMemo(() => {
    const now = Date.now() + (typingTick & 0)
    return (typingUsersRaw ?? []).filter((t) => now - t.ts < 4500 && t.accountId !== myAccountId)
  }, [myAccountId, typingTick, typingUsersRaw])

  useEffect(() => {
    if (!activeTypingUsers.length) return
    const timer = window.setTimeout(() => setTypingTick((n) => n + 1), 1500)
    return () => window.clearTimeout(timer)
  }, [activeTypingUsers])

  const handleDrop = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragOver(false)
    if (event.dataTransfer?.files?.length) {
      void composerRef.current?.uploadFiles(event.dataTransfer.files)
    }
  }, [])

  const handleReeditRecalled = useCallback((draft: string) => {
    composerRef.current?.setText(draft)
  }, [])
  const handleInsertMention = useCallback((mention: ChannelMention) => {
    composerRef.current?.insertMention(mention)
  }, [])
  const handleReplyToMessage = useCallback(
    (targetMsg: ChannelMessageView) => {
      actions.setReplyTo(targetMsg)
      composerRef.current?.focus()
    },
    [actions],
  )
  const renderMemberAvatar = useCallback(
    (avatar: string | undefined, seed: string, size: number) => <MemberAvatar avatar={avatar} seed={seed} size={size} />,
    [],
  )
  const renderChannelMessageBody = useCallback(
    (msg: ChannelMessageView) => <ChannelMessageBody text={msg.text} mentions={msg.mentions} />,
    [],
  )

  const formatDayDividerLocalized = useCallback((ts: number) => formatDayDivider(ts, locale), [locale])
  const formatSentAtLocalized = useCallback((ts: number) => formatSentAt(ts, undefined, locale), [locale])

  const leftExpandControl =
    !embed && leftHidden ? (
      <button
        type="button"
        className="chat-view-header-expand"
        title={t('header.expandSidebar')}
        aria-label={t('header.expandSidebar')}
        onClick={expandSidebar}
      >
        <ChevronDoubleRightIcon className="size-4" />
      </button>
    ) : null

  const rightToggleControl = toggleInspector ? (
    <button
      type="button"
      className="chat-view-header-expand"
      title={rightToggleTitle ?? (inspectorOpen ? t('header.collapseInspector') : t('header.openInspector'))}
      aria-label={rightToggleTitle ?? (inspectorOpen ? t('header.collapseInspector') : t('header.openInspector'))}
      data-testid={rightToggleTitle ? 'chat-pane-collapse' : 'inspector-toggle'}
      onClick={toggleInspector}
    >
      {rightToggleTitle || inspectorOpen ? <XMarkIcon className="size-4" /> : <ChevronDoubleLeftIcon className="size-4" />}
    </button>
  ) : null

  return (
    <div
      className={embed ? 'chat-pane chat-pane-embed flex min-w-0 flex-col' : 'flex min-h-0 flex-1 flex-col overflow-hidden'}
      data-testid={embed ? 'channel-record-chat' : 'channel-stage'}
    >
      <ChannelViewHeader
        channelId={channelId}
        channel={channel}
        embed={embed}
        loading={loading}
        isDm={isDm}
        isAnnouncement={isAnnouncement}
        isForum={isForum}
        peerAvatar={peerAvatar}
        peerOnline={peerOnline}
        canManageMembers={Boolean(detail?.canManageMembers)}
        activeThreadRootId={activeThreadRootId}
        activeTraceId={activeTraceId}
        activeTraceAgentName={activeTraceAgentName}
        threadCrumbTitle={threadCrumbTitle}
        threadRepliesCount={threadReplies.length}
        activeForumPostStatus={activeForumPostStatus}
        canManageActiveForumPost={canManageActiveForumPost}
        updatingForumStatus={actions.updatingForumStatus}
        isThreadFollowed={isThreadFollowed}
        togglingThreadFollow={actions.togglingThreadFollow}
        editingTitle={actions.editingTitle}
        titleDraft={actions.titleDraft}
        namingTitle={actions.namingTitle}
        titleInputRef={titleInputRef}
        floatingTab={sidebar.floatingTab}
        headerMenuOpen={actions.headerMenuOpen}
        headerMenuRef={headerMenuRef}
        pinnedMessageCount={pinnedMessageCount}
        onMembersSlotRef={setHeaderMembersSlot}
        leftExpandControl={leftExpandControl}
        rightToggleControl={rightToggleControl}
        onCloseThread={closeThread}
        onCloseTrace={closeTrace}
        onUpdateActiveForumStatus={(nextStatus) => void actions.handleUpdateActiveForumStatus(nextStatus)}
        onToggleThreadFollow={actions.handleToggleThreadFollow}
        onStartEditTitle={actions.handleStartEditTitle}
        onTitleDraftChange={actions.setTitleDraft}
        onCancelEditTitle={() => actions.setEditingTitle(false)}
        onCommitEditTitle={() => void actions.commitTitleEdit()}
        onAutoName={() => void actions.handleAutoName()}
        onToggleSearch={() => sidebar.setFloatingTab((cur) => (cur === 'search' ? null : 'search'))}
        onToggleHeaderMenu={() => actions.setHeaderMenuOpen((v) => !v)}
        onCloseHeaderMenu={() => actions.setHeaderMenuOpen(false)}
        onSummarize={() => sidebar.handleSummarize(false)}
        onOpenPins={sidebar.openPinsPanel}
        onOpenSaved={sidebar.openSavedPanel}
        onOpenManage={() => sidebar.setFloatingTab('manage')}
        onSwitchToAgents={() => {
          const snap = sessionView?.get?.()
          const targetAgentId = snap?.agentId || snap?.sessions?.[0]?.id
          if (targetAgentId) {
            emitAppEvent('biu:open-agent', { agentId: targetAgentId })
          }
        }}
      />

      <ChannelSavedPageNotice notice={sidebar.savedPageNotice} onClose={() => sidebar.setSavedPageNotice(null)} />

      {/* 主对话舞台：与 AgentMainPanels 完全相同的居中舞台 + 底部悬浮胶囊输入栏 */}
      <div
        className={`${embed ? 'relative flex min-w-0 w-full flex-1 flex-col' : 'relative flex min-h-0 w-full flex-1 flex-col overflow-hidden'}${dragOver ? ' ring-2 ring-inset ring-(--biu-color-icon-active)' : ''}`}
        data-testid={embed ? undefined : 'agent-center'}
        data-has-floating-rail={
          !embed && !headerMembersSlot && (members.length > 0 || sidebar.floatingTab !== null) ? 'true' : undefined
        }
        onDragOver={(e) => {
          if (readOnly) return
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault()
            setDragOver(true)
          }
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={readOnly ? undefined : handleDrop}
      >
        {dragOver ? (
          <div className="pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-xl border-2 border-dashed border-(--biu-color-border) bg-(--biu-color-bg)/85 text-[14px] font-medium text-(--biu-color-text)">
            {t('stage.dropFilesHint')}
          </div>
        ) : null}
        <div className={embed ? 'flex min-w-0 flex-1 flex-col' : 'absolute inset-0 z-1 flex min-h-0 overflow-hidden'}>
          <div className={embed ? 'relative flex min-w-0 flex-1 flex-col' : 'relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'}>
            {activeTraceId ? (
              <div
                className={embed ? 'flex min-w-0 flex-col py-3' : 'flex min-h-0 flex-1 flex-col overflow-y-auto px-[var(--biu-pad-page)] py-3'}
                data-testid="channel-stage-trace"
              >
                <div className={embed ? 'flex min-w-0 w-full flex-col' : 'mx-auto flex min-h-0 w-full max-w-[920px] flex-1 flex-col'}>
                  <ChannelRunInspector channelId={channelId} runId={activeTraceId} />
                </div>
              </div>
            ) : (
              <>
                <BiuChatStage variant={embed ? 'pane' : 'center'} stageRef={scrollRef}>
                  {isForum && !activeThreadRootId && channel ? (
                    <ChannelForumBoard
                      channelId={channelId}
                      channel={channel}
                      messages={mainMessages}
                      members={members}
                      myAccountId={myAccountId}
                      canManage={Boolean(detail?.canManageMembers)}
                      resolveAvatar={resolveAvatar}
                      onOpenPost={openThread}
                      onError={setError}
                    />
                  ) : (
                    <div className="chat-node-list pt-2" data-testid="channel-messages">
                      {isAnnouncement && !activeThreadRootId ? (
                        <div
                          className="mb-3 flex items-center gap-2 rounded-[10px] border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3 py-2 text-[12px] text-(--biu-color-text-muted)"
                          data-testid="channel-announcement-banner"
                        >
                          <MegaphoneIcon className="size-4 shrink-0 text-(--biu-color-icon-active)" aria-hidden />
                          <span>{t('stage.announcementBanner')}</span>
                        </div>
                      ) : null}

                      {!activeThreadRootId && (detail?.hasMoreMessages || (embed && scroll.revealLimit < messages.length)) ? (
                        <div className="mb-3 flex justify-center">
                          <button
                            type="button"
                            disabled={scroll.loadingOlder}
                            data-testid="channel-load-older"
                            className="cursor-pointer rounded-full border-0 bg-(--biu-color-bg-subtle) px-3 py-1 text-[12px] text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text) disabled:opacity-50"
                            onClick={() => void scroll.handleLoadOlder()}
                          >
                            {scroll.loadingOlder ? t('stage.loadingOlder') : t('stage.loadOlder')}
                          </button>
                        </div>
                      ) : null}

                      {loading && scroll.visibleMessages.length === 0 ? <ChannelLoadingSkeleton /> : null}

                      <ChannelMessageList
                        ref={messageListRef}
                        messages={scroll.visibleMessages}
                        scrollRef={scrollRef}
                        embed={embed}
                        channelId={channelId}
                        channelKind={channel?.kind}
                        channelName={channel?.name}
                        channelPeerAccountId={channel?.peerAccountId}
                        isDm={isDm}
                        isAnnouncement={isAnnouncement}
                        isForum={isForum}
                        activeThreadRootId={activeThreadRootId}
                        threadRepliesCount={threadReplies.length}
                        myAccountId={myAccountId}
                        canManageMembers={Boolean(detail?.canManageMembers)}
                        members={members}
                        slots={slots}
                        unreadDividerSeq={scroll.unreadDividerSeq}
                        highlightedMsgId={scroll.highlightedMsgId}
                        editingMsgId={actions.editingMsgId}
                        editingDraft={actions.editingDraft}
                        savingEdit={actions.savingEdit}
                        recalledDrafts={actions.recalledDrafts}
                        reactPickerMsgId={actions.reactPickerMsgId}
                        decidingApproval={actions.decidingApproval}
                        calendarDayKey={calendarDayKey}
                        formatDayDivider={formatDayDividerLocalized}
                        formatSentAt={formatSentAtLocalized}
                        resolveAvatar={resolveAvatar}
                        renderAvatar={renderMemberAvatar}
                        renderMessageBody={renderChannelMessageBody}
                        onOpenThread={openThread}
                        onOpenTrace={openTrace}
                        onAgentClick={sidebar.handleAgentClick}
                        onApproval={actions.handleApproval}
                        onEditingDraftChange={actions.handleEditingDraftChange}
                        onCancelEdit={actions.handleCancelEdit}
                        onCommitEdit={actions.commitEditMessage}
                        onToggleReactPicker={actions.handleToggleReactPicker}
                        onCloseReactPicker={actions.handleCloseReactPicker}
                        onRecallMessage={actions.handleRecallMessage}
                        onOpenMsgMenu={actions.handleOpenMsgMenu}
                        onReeditRecalled={handleReeditRecalled}
                        onOpenLightbox={setLightboxImage}
                      />
                    </div>
                  )}
                </BiuChatStage>

                <ChannelViewDock
                  channelId={channelId}
                  channelKind={channel?.kind}
                  embed={embed}
                  readOnly={readOnly}
                  isDm={isDm}
                  isAnnouncement={isAnnouncement}
                  isForum={isForum}
                  isReadOnlyMember={isReadOnlyMember}
                  canPostAnnouncement={canPostAnnouncement}
                  activeThreadRootId={activeThreadRootId}
                  activeForumPostStatus={activeForumPostStatus}
                  canManageActiveForumPost={canManageActiveForumPost}
                  updatingForumStatus={actions.updatingForumStatus}
                  pendingNewCount={scroll.pendingNewCount}
                  activities={activities}
                  activeTypingUsers={activeTypingUsers}
                  error={error}
                  members={members}
                  resolveAvatar={resolveAvatar}
                  replyTo={actions.replyTo}
                  composerRef={composerRef}
                  pick={pick}
                  onScrollToBottom={scroll.scrollToBottom}
                  onOpenTrace={openTrace}
                  onUpdateActiveForumStatus={(status) => void actions.handleUpdateActiveForumStatus(status)}
                  onClearReplyTo={actions.clearReplyTo}
                  onError={setError}
                />
              </>
            )}
          </div>
        </div>

        {/* 成员头像水平叠放在顶部导航栏；悬停/点击或打开工具 Tab 时原地展开右侧悬浮面板（零中心弹窗） */}
        {!embed && (members.length > 0 || sidebar.floatingTab !== null) ? (
          <ChannelFloatingSidebar
            channelId={channelId}
            channel={channel}
            isDm={isDm}
            members={members}
            messages={mainMessages}
            activities={activities}
            myAccountId={myAccountId}
            canManageMembers={Boolean(detail?.canManageMembers)}
            pinnedMessageCount={pinnedMessageCount}
            useSessionView={useSessionView}
            headerHost={headerMembersSlot}
            activeTab={sidebar.floatingTab}
            onChangeTab={sidebar.setFloatingTab}
            inspectedAgentCard={sidebar.agentCard}
            onCloseAgentCard={sidebar.handleCloseAgentCard}
            resolveAvatar={resolveAvatar}
            isOnline={isOnline}
            onMention={handleInsertMention}
            onAgentClick={sidebar.handleAgentClick}
            onOpenDm={sidebar.handleOpenDm}
            onLeftChannel={sidebar.handleLeftChannel}
            searchQuery={sidebar.searchQuery}
            onSearchQueryChange={sidebar.setSearchQuery}
            searchSenderId={sidebar.searchSenderId}
            onSearchSenderChange={sidebar.setSearchSenderId}
            searchHits={sidebar.searchHits}
            searching={sidebar.searching}
            onJumpToMessage={sidebar.handleJumpFromSidebar}
            pinnedMessages={sidebar.pinnedMessages}
            onOpenPins={sidebar.openPinsPanel}
            onUnpinMessage={sidebar.handleUnpinMessage}
            savedMessages={sidebar.savedMessages}
            onOpenSaved={sidebar.openSavedPanel}
            onJumpToSavedMessage={sidebar.handleJumpToSaved}
            onUnsaveMessage={sidebar.handleUnsaveMessage}
            summaryState={sidebar.summaryState}
            onSummarize={sidebar.handleSummarizeFromSidebar}
            onSaveSummaryAsPage={sidebar.handleSaveSummaryAsPage}
            onToggleChannelPinned={sidebar.handleToggleChannelPinned}
            onToggleChannelMuted={sidebar.handleToggleChannelMuted}
          />
        ) : null}
      </div>

      <ChannelMessageMenu
        channelId={channelId}
        msgMenu={actions.msgMenu}
        myAccountId={myAccountId}
        canManageMembers={Boolean(detail?.canManageMembers)}
        memberById={memberById}
        syncedMsgIds={actions.syncedMsgIds}
        onClose={actions.handleCloseMsgMenu}
        onReply={handleReplyToMessage}
        onSaveAsPage={(msg) => void sidebar.handleSaveMessageAsPage(msg)}
        onSyncToAgent={actions.handleSyncMsgToAgent}
        onStartEdit={actions.handleStartEditMessage}
        onRecall={(msg) => void actions.handleRecallMessage(msg)}
      />

      <ChannelImageLightbox image={lightboxImage} onClose={() => setLightboxImage(null)} />
    </div>
  )
})
