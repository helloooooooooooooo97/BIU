import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeftIcon, MapPinIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { useLocale, useT } from '@biu/public-i18n/react'
import type { bindSessionView } from '@biu/web-session-view'
import type {
  ChannelAgentActivity,
  ChannelMemberView,
  ChannelMention,
  ChannelMessageView,
  ChannelSavedMessageView,
  ChannelSearchHit,
  ChannelSummary,
} from '../shared/channel-types.ts'
import { ChannelFloatingManageTab } from './channel-floating-manage-tab.tsx'
import { ChannelFloatingRosterTab } from './channel-floating-roster-tab.tsx'
import {
  ChannelFloatingRail,
  HOVER_CLOSE_DELAY_MS,
  MAX_RAIL_AVATARS,
  PRIMARY_TABS,
  readInitialPinned,
  writePinned,
} from './channel-floating-shared.tsx'
import {
  ChannelFloatingAgentCard,
  ChannelFloatingPinsTab,
  ChannelFloatingSavedTab,
  ChannelFloatingSearchTab,
  ChannelFloatingSummaryTab,
} from './channel-floating-tool-tabs.tsx'
import { CHANNELS_I18N_NS } from './locales/index.ts'

export type ChannelFloatingTab = 'roster' | 'search' | 'pins' | 'saved' | 'summary' | 'manage' | 'agent-card'

export type ChannelFloatingSummaryState = {
  loading: boolean
  summary: string
  messageCount: number
  scopeLabel: string
  unreadOnly?: boolean
  error: string
}

export type ChannelFloatingSidebarProps = {
  channelId?: string
  channel: ChannelSummary | undefined
  isDm: boolean
  members: ChannelMemberView[]
  activities: ChannelAgentActivity[]
  myAccountId: string
  canManageMembers: boolean
  pinnedMessageCount: number
  useSessionView?: ReturnType<typeof bindSessionView>
  /** 顶栏右上角成员头像挂载槽（存在时头像水平叠放于导航栏，不再悬浮在消息区右上角） */
  headerHost?: HTMLElement | null
  /** 外部指定的活跃功能 Tab（null 表示由悬停/图钉自然控制成员面板） */
  activeTab?: ChannelFloatingTab | null
  onChangeTab?: (tab: ChannelFloatingTab | null) => void
  /** 他人 Agent 只读名片（原地展示在右侧悬浮面板内） */
  inspectedAgentCard?: ChannelMemberView | null
  onCloseAgentCard?: () => void
  resolveAvatar: (accountId?: string, serverAvatar?: string) => string | undefined
  isOnline: (accountId?: string) => boolean
  onMention: (mention: ChannelMention) => void
  onAgentClick: (agentId: string) => void
  onOpenDm: (accountId: string) => void
  onOpenManageMembers?: () => void
  onLeftChannel?: () => void
  // 聊天记录与搜索（面板内原地展示）
  messages?: ChannelMessageView[]
  searchQuery?: string
  onSearchQueryChange?: (q: string) => void
  searchSenderId?: string
  onSearchSenderChange?: (senderId: string) => void
  searchHits?: ChannelSearchHit[]
  searching?: boolean
  onJumpToMessage?: (msgId: string) => void
  // 置顶消息（面板内原地展示）
  pinnedMessages?: ChannelMessageView[]
  onOpenPins?: () => void
  onUnpinMessage?: (msgId: string) => void
  // 收藏消息（面板内原地展示）
  savedMessages?: ChannelSavedMessageView[]
  onOpenSaved?: () => void
  onJumpToSavedMessage?: (item: ChannelSavedMessageView) => void
  onUnsaveMessage?: (item: ChannelSavedMessageView) => void
  // AI 总结（面板内原地展示）
  summaryState?: ChannelFloatingSummaryState
  onSummarize?: (unreadOnly?: boolean) => void
  onSaveSummaryAsPage?: () => void
  // 偏好与外部回调
  onToggleSearch?: () => void
  onToggleChannelPinned: () => void
  onToggleChannelMuted: () => void
}

/**
 * 聊天舞台右侧悬浮控制面板（Apple 分段控件 + BIU 全局浮窗语言）：
 * - 收起态：贴右边缘的磨砂头像胶囊轨，Agent 与人类头像按光学尺寸严格等大对齐；
 * - 展开态：无刺眼分割线、无中心遮罩弹窗；成员 / 搜索 / 置顶 / 收藏 / 总结 / 管理 / Agent 名片全部原地承接。
 */
export const ChannelFloatingSidebar = memo(function ChannelFloatingSidebar({
  channelId: channelIdProp,
  channel,
  isDm,
  members,
  activities,
  myAccountId,
  canManageMembers,
  pinnedMessageCount,
  useSessionView,
  headerHost = null,
  activeTab: controlledTab,
  onChangeTab,
  inspectedAgentCard,
  onCloseAgentCard,
  resolveAvatar,
  isOnline,
  onMention,
  onAgentClick,
  onOpenDm,
  onOpenManageMembers,
  onLeftChannel,
  messages = [],
  searchQuery = '',
  onSearchQueryChange,
  searchSenderId = '',
  onSearchSenderChange,
  searchHits = [],
  searching = false,
  onJumpToMessage,
  pinnedMessages = [],
  onOpenPins,
  onUnpinMessage,
  savedMessages = [],
  onOpenSaved,
  onJumpToSavedMessage,
  onUnsaveMessage,
  summaryState,
  onSummarize,
  onSaveSummaryAsPage,
  onToggleSearch,
  onToggleChannelPinned,
  onToggleChannelMuted,
}: ChannelFloatingSidebarProps) {
  const t = useT(CHANNELS_I18N_NS)
  const locale = useLocale()
  const channelId = channelIdProp || channel?.id || ''
  const [pinned, setPinned] = useState<boolean>(readInitialPinned)
  const [hovered, setHovered] = useState(false)
  const [internalTab, setInternalTab] = useState<ChannelFloatingTab>('roster')
  const [manageExpand, setManageExpand] = useState<{ addMember: boolean; addAgent: boolean }>({
    addMember: false,
    addAgent: false,
  })
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const currentTab: ChannelFloatingTab = controlledTab ?? internalTab
  const isToolTab = currentTab !== 'roster'

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current != null) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer])

  const handleMouseEnter = useCallback(() => {
    clearCloseTimer()
    setHovered(true)
  }, [clearCloseTimer])

  const handleMouseLeave = useCallback(() => {
    if (isToolTab) return
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null
      setHovered(false)
    }, HOVER_CLOSE_DELAY_MS)
  }, [clearCloseTimer, isToolTab])

  const togglePin = useCallback(() => {
    const next = !pinned
    setPinned(next)
    writePinned(next)
    if (!next) {
      setHovered(false)
      setInternalTab('roster')
      setManageExpand({ addMember: false, addAgent: false })
      onChangeTab?.(null)
      onCloseAgentCard?.()
    }
  }, [onChangeTab, onCloseAgentCard, pinned])

  const selectTab = useCallback(
    (tab: ChannelFloatingTab) => {
      clearCloseTimer()
      setInternalTab(tab)
      if (tab !== 'agent-card') onCloseAgentCard?.()
      if (tab !== 'manage') setManageExpand({ addMember: false, addAgent: false })
      if (tab === 'roster') {
        onChangeTab?.(null)
      } else {
        onChangeTab?.(tab)
        if (tab === 'pins') onOpenPins?.()
        else if (tab === 'saved') onOpenSaved?.()
        else if (tab === 'search') onToggleSearch?.()
      }
    },
    [clearCloseTimer, onChangeTab, onCloseAgentCard, onOpenPins, onOpenSaved, onToggleSearch],
  )

  const openManageInPlace = useCallback(
    (opts?: { expandAddMember?: boolean; expandAddAgent?: boolean }) => {
      setManageExpand({
        addMember: Boolean(opts?.expandAddMember),
        addAgent: Boolean(opts?.expandAddAgent),
      })
      onOpenManageMembers?.()
      selectTab('manage')
    },
    [onOpenManageMembers, selectTab],
  )

  const closeToolTab = useCallback(() => {
    setInternalTab('roster')
    setManageExpand({ addMember: false, addAgent: false })
    onChangeTab?.(null)
    onCloseAgentCard?.()
    if (!pinned) setHovered(false)
  }, [onChangeTab, onCloseAgentCard, pinned])

  useEffect(() => {
    if (!isToolTab) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeToolTab()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [closeToolTab, isToolTab])

  const busyAgentIds = useMemo(
    () => new Set(activities.map((a) => a.agentId)),
    [activities],
  )

  const agentMembers = useMemo(
    () =>
      members
        .filter((m) => m.memberType === 'agent')
        .sort((a, b) => {
          const aBusy = busyAgentIds.has(a.memberId) ? 1 : 0
          const bBusy = busyAgentIds.has(b.memberId) ? 1 : 0
          if (aBusy !== bBusy) return bBusy - aBusy
          return a.name.localeCompare(b.name, locale)
        }),
    [busyAgentIds, locale, members],
  )

  const humanMembers = useMemo(
    () =>
      members
        .filter((m) => m.memberType === 'account')
        .sort((a, b) => {
          const aOn = isOnline(a.memberId) ? 1 : 0
          const bOn = isOnline(b.memberId) ? 1 : 0
          if (aOn !== bOn) return bOn - aOn
          const aOwner = a.role === 'owner' ? 1 : 0
          const bOwner = b.role === 'owner' ? 1 : 0
          if (aOwner !== bOwner) return bOwner - aOwner
          return a.name.localeCompare(b.name, locale)
        }),
    [isOnline, locale, members],
  )

  const onlineCount = useMemo(
    () => humanMembers.filter((m) => isOnline(m.memberId)).length,
    [humanMembers, isOnline],
  )

  const railItems = useMemo(() => {
    const combined: ChannelMemberView[] = [...humanMembers, ...agentMembers]
    return {
      visible: combined.slice(0, MAX_RAIL_AVATARS),
      overflow: Math.max(0, combined.length - MAX_RAIL_AVATARS),
    }
  }, [agentMembers, humanMembers])

  const open = pinned || hovered || Boolean(controlledTab) || Boolean(inspectedAgentCard)
  const inHeader = Boolean(headerHost)

  const handleHeaderTriggerClick = useCallback(() => {
    clearCloseTimer()
    if (isToolTab) {
      selectTab('roster')
      setHovered(true)
      return
    }
    if (pinned) return
    setHovered((prev) => !prev)
  }, [clearCloseTimer, isToolTab, pinned, selectTab])

  if (!open && members.length === 0) return null

  const isSubView = currentTab === 'manage' || currentTab === 'agent-card'
  const channelPath = channelId ? `/channels/${channelId}` : undefined

  const headerPortal =
    headerHost && railItems.visible.length > 0
      ? createPortal(
          <ChannelFloatingRail
            placement="header"
            visible={railItems.visible}
            overflow={railItems.overflow}
            busyAgentIds={busyAgentIds}
            resolveAvatar={resolveAvatar}
            isOnline={isOnline}
            onExpand={handleHeaderTriggerClick}
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
          />,
          headerHost,
        )
      : null

  if (inHeader && !open) {
    return headerPortal
  }

  return (
    <>
      {headerPortal}
      <aside
        className={`pointer-events-none absolute ${inHeader ? 'top-1.5' : 'top-0'} right-3 bottom-24 z-15 flex items-start justify-end`}
        data-testid="channel-floating-sidebar"
        data-placement={inHeader ? 'header' : 'rail'}
        data-open={open ? 'true' : 'false'}
        data-pinned={pinned ? 'true' : 'false'}
        data-tab={currentTab}
        aria-label={t('floating.asideAria')}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      >
      {open ? (
        <div
          className={`pointer-events-auto flex max-h-full flex-col overflow-hidden rounded-[14px] border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover)/95 shadow-(--biu-shadow-popover) backdrop-blur-xl transition-[width] duration-150 ${
            isToolTab ? 'w-[328px]' : 'w-[280px]'
          }`}
          data-testid="channel-floating-panel"
        >
          {/* 顶部栏：主视图用 Apple 分段控件；管理/名片子视图用清爽返回头 */}
          {isSubView ? (
            <div className="flex shrink-0 items-center justify-between gap-2 px-2.5 pt-2.5 pb-1.5">
              <button
                type="button"
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent px-1.5 text-[12px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)"
                onClick={() => selectTab('roster')}
              >
                <ArrowLeftIcon className="size-3.5 shrink-0" />
                <span>{currentTab === 'manage' ? t('header.menuManage') : t('floating.agentCardTitle')}</span>
              </button>
              <button
                type="button"
                data-testid="channel-floating-close"
                title={t('floating.closePanel')}
                aria-label={t('floating.closePanel')}
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-subtle) transition-colors hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)"
                onClick={closeToolTab}
              >
                <XMarkIcon className="size-3.5" />
              </button>
            </div>
          ) : (
            <div className="flex shrink-0 items-center gap-1.5 px-2.5 pt-2.5 pb-1.5">
              <div
                className="grid min-w-0 flex-1 grid-cols-5 rounded-[9px] bg-(--biu-color-bg-muted)/75 p-0.5"
                role="tablist"
                aria-label={t('floating.tabsAria')}
              >
                {PRIMARY_TABS.map((tab) => {
                  const active = currentTab === tab.id
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-testid={tab.testId}
                      className={`relative flex h-6 cursor-pointer items-center justify-center rounded-[7px] border-0 px-1 text-[11.5px] transition-all ${
                        active
                          ? 'bg-(--biu-color-bg-elevated) font-medium text-(--biu-color-text) shadow-xs'
                          : 'bg-transparent text-(--biu-color-text-muted) hover:text-(--biu-color-text)'
                      }`}
                      onClick={() => selectTab(tab.id)}
                    >
                      <span className="truncate">{t(tab.labelKey)}</span>
                      {tab.id === 'pins' && pinnedMessageCount > 0 ? (
                        <span className="ml-0.5 text-[10px] text-(--biu-color-text-subtle) tabular-nums">
                          {pinnedMessageCount}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
              <button
                type="button"
                data-testid="channel-floating-pin"
                aria-pressed={pinned}
                title={pinned ? t('floating.unpinPanel') : t('floating.pinPanel')}
                aria-label={pinned ? t('floating.unpinPanel') : t('floating.pinPanel')}
                className={`inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 transition-colors ${
                  pinned
                    ? 'bg-(--biu-color-bg-muted) text-(--biu-color-icon-active)'
                    : 'bg-transparent text-(--biu-color-text-subtle) hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)'
                }`}
                onClick={togglePin}
              >
                <MapPinIcon className="size-3.5" />
              </button>
              {isToolTab ? (
                <button
                  type="button"
                  data-testid="channel-floating-close"
                  title={t('floating.closePanel')}
                  aria-label={t('floating.closePanel')}
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-subtle) transition-colors hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)"
                  onClick={closeToolTab}
                >
                  <XMarkIcon className="size-3.5" />
                </button>
              ) : null}
            </div>
          )}

          {currentTab === 'roster' ? (
            <ChannelFloatingRosterTab
              channelId={channelId}
              channel={channel}
              isDm={isDm}
              myAccountId={myAccountId}
              humanMembers={humanMembers}
              agentMembers={agentMembers}
              onlineCount={onlineCount}
              busyAgentIds={busyAgentIds}
              resolveAvatar={resolveAvatar}
              isOnline={isOnline}
              onMention={onMention}
              onAgentClick={onAgentClick}
              onOpenDm={onOpenDm}
              onOpenManage={openManageInPlace}
              onToggleChannelPinned={onToggleChannelPinned}
              onToggleChannelMuted={onToggleChannelMuted}
            />
          ) : null}

          {currentTab === 'search' ? (
            <ChannelFloatingSearchTab
              channelPath={channelPath}
              members={members}
              messages={messages}
              searchQuery={searchQuery}
              onSearchQueryChange={onSearchQueryChange}
              searchSenderId={searchSenderId}
              onSearchSenderChange={onSearchSenderChange}
              searchHits={searchHits}
              searching={searching}
              onJumpToMessage={onJumpToMessage}
            />
          ) : null}

          {currentTab === 'pins' ? (
            <ChannelFloatingPinsTab
              channelPath={channelPath}
              pinnedMessages={pinnedMessages}
              onJumpToMessage={onJumpToMessage}
              onUnpinMessage={onUnpinMessage}
            />
          ) : null}

          {currentTab === 'saved' ? (
            <ChannelFloatingSavedTab
              savedMessages={savedMessages}
              onJumpToSavedMessage={onJumpToSavedMessage}
              onUnsaveMessage={onUnsaveMessage}
            />
          ) : null}

          {currentTab === 'summary' ? (
            <ChannelFloatingSummaryTab
              channelId={channelId}
              channel={channel}
              channelPath={channelPath}
              summaryState={summaryState}
              onSummarize={onSummarize}
              onSaveSummaryAsPage={onSaveSummaryAsPage}
            />
          ) : null}

          {currentTab === 'manage' && channel ? (
            <ChannelFloatingManageTab
              channelId={channelId}
              channel={channel}
              isDm={isDm}
              myAccountId={myAccountId}
              canManageMembers={canManageMembers}
              humanMembers={humanMembers}
              agentMembers={agentMembers}
              useSessionView={useSessionView}
              initialAddMemberOpen={manageExpand.addMember}
              initialAddAgentOpen={manageExpand.addAgent}
              resolveAvatar={resolveAvatar}
              onLeftChannel={onLeftChannel}
            />
          ) : null}

          {currentTab === 'agent-card' && inspectedAgentCard ? (
            <ChannelFloatingAgentCard
              agentCard={inspectedAgentCard}
              onMentionAndBack={(mention) => {
                onMention(mention)
                selectTab('roster')
              }}
            />
          ) : null}
        </div>
      ) : (
        <ChannelFloatingRail
          visible={railItems.visible}
          overflow={railItems.overflow}
          busyAgentIds={busyAgentIds}
          resolveAvatar={resolveAvatar}
          isOnline={isOnline}
          onExpand={() => setHovered(true)}
        />
      )}
      </aside>
    </>
  )
})
