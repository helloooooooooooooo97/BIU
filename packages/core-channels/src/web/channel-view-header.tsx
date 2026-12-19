import { memo, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import {
  BellIcon,
  BellSlashIcon,
  BookmarkIcon,
  ChatBubbleBottomCenterTextIcon,
  ChatBubbleLeftRightIcon,
  CpuChipIcon,
  EllipsisHorizontalIcon,
  HashtagIcon,
  MagnifyingGlassIcon,
  MegaphoneIcon,
  NewspaperIcon,
  PencilIcon,
  SparklesIcon,
  StarIcon,
  UserGroupIcon,
  UserIcon,
} from '@heroicons/react/16/solid'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { useFloatingPosition } from '@biu/biu-ui/floating-position'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { useLocale, useT } from '@biu/public-i18n/react'
import { emitAppEvent } from '@biu/web-client/app-events'
import {
  localizeChannelDisplayName,
  type ChannelSummary,
  type ForumPostStatus,
} from '../shared/channel-types.ts'
import type { ChannelFloatingTab } from './channel-floating-sidebar.tsx'
import { ForumStatusBadge } from './channel-forum-view.tsx'
import { useChannelStore } from './channel-store.ts'
import { MemberAvatar } from './channel-view-message-body.tsx'
import { CHANNELS_I18N_NS } from './locales/index.ts'

type ChannelCategoryKey = 'dm' | 'announcement' | 'group' | 'forum'

function categoryOfChannel(ch: Pick<ChannelSummary, 'kind'>): ChannelCategoryKey {
  if (ch.kind === 'dm') return 'dm'
  if (ch.kind === 'announcement') return 'announcement'
  if (ch.kind === 'forum') return 'forum'
  return 'group'
}

function getCategoryLabel(cat: ChannelCategoryKey, t: (key: string) => string): string {
  if (cat === 'dm') return t('kind.dm')
  if (cat === 'announcement') return t('kind.announcement')
  if (cat === 'forum') return t('kind.forumPosts')
  return t('kind.channel')
}

function CategoryGlyph({ category }: { category: ChannelCategoryKey }) {
  if (category === 'dm') return <UserIcon className="chat-view-project-icon" aria-hidden />
  if (category === 'announcement') return <MegaphoneIcon className="chat-view-project-icon" aria-hidden />
  if (category === 'forum') return <NewspaperIcon className="chat-view-project-icon" aria-hidden />
  return <HashtagIcon className="chat-view-project-icon" aria-hidden />
}

interface ChannelCrumbOption {
  id: string
  label: string
  channelId: string
  category: ChannelCategoryKey
  kind?: 'root-channels' | 'root-agents' | 'category' | 'channel'
  peerAvatar?: string
  peerSeed?: string
  active: boolean
}

function ChannelCrumbPopover({
  anchorEl,
  trailRef,
  options,
  onSelect,
  onClose,
}: {
  anchorEl: HTMLElement | null
  trailRef: RefObject<HTMLElement | null>
  options: ChannelCrumbOption[]
  onSelect: (option: ChannelCrumbOption) => void
  onClose: () => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  const [query, setQuery] = useState('')
  const panelRef = useRef<HTMLDivElement>(null)
  const pos = useFloatingPosition(anchorEl, panelRef, {
    placement: 'bottom-start',
    offset: 4,
    padding: 8,
    fallbackWidth: 240,
    fallbackHeight: 280,
    enabled: Boolean(anchorEl),
  })

  const q = query.trim().toLowerCase()
  const filtered = useMemo(
    () => options.filter((item) => !q || item.label.toLowerCase().includes(q)),
    [options, q],
  )

  return (
    <HeadlessDismiss onDismiss={onClose} insideRef={trailRef}>
      <div
        ref={panelRef}
        className="chat-crumb-menu"
        role="menu"
        data-testid="channel-crumb-menu"
        style={{
          left: pos.left,
          top: pos.top,
          zIndex: overlayZ(340, anchorEl),
        }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <label className="chat-crumb-search">
          <MagnifyingGlassIcon aria-hidden className="size-[14px] shrink-0" />
          <input
            type="text"
            value={query}
            placeholder={t('header.searchCrumb')}
            aria-label={t('header.searchCrumb')}
            autoFocus
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                onClose()
              }
            }}
          />
        </label>
        <div className="chat-crumb-list">
          {filtered.length === 0 ? (
            <div className="chat-crumb-empty">{t('header.emptyCrumb')}</div>
          ) : (
            filtered.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                className={`chat-crumb-option${item.active ? ' is-active' : ''}`}
                data-testid={`channel-crumb-option-${item.id}`}
                onClick={() => {
                  onSelect(item)
                  onClose()
                }}
              >
                {item.kind === 'root-channels' ? (
                  <ChatBubbleLeftRightIcon className="chat-view-project-icon" aria-hidden />
                ) : item.kind === 'root-agents' ? (
                  <SparklesIcon className="chat-view-project-icon" aria-hidden />
                ) : item.kind === 'category' ? (
                  <CategoryGlyph category={item.category} />
                ) : item.category === 'dm' ? (
                  <MemberAvatar avatar={item.peerAvatar} seed={item.peerSeed || item.channelId} size={16} />
                ) : (
                  <CategoryGlyph category={item.category} />
                )}
                <span className="chat-view-project-name">{item.label}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </HeadlessDismiss>
  )
}

export type ChannelViewHeaderProps = {
  channelId: string
  channel: ChannelSummary | undefined
  embed: boolean
  loading: boolean
  isDm: boolean
  isAnnouncement: boolean
  isForum: boolean
  peerAvatar: string | undefined
  peerOnline: boolean
  canManageMembers: boolean
  activeThreadRootId: string | null
  activeTraceId: string | null
  activeTraceAgentName: string | undefined
  threadCrumbTitle: string
  threadRepliesCount: number
  activeForumPostStatus: ForumPostStatus | null
  canManageActiveForumPost: boolean
  updatingForumStatus: boolean
  isThreadFollowed: boolean
  togglingThreadFollow: boolean
  editingTitle: boolean
  titleDraft: string
  namingTitle: boolean
  titleInputRef: RefObject<HTMLInputElement | null>
  floatingTab: ChannelFloatingTab | null
  headerMenuOpen: boolean
  headerMenuRef: RefObject<HTMLDivElement | null>
  pinnedMessageCount: number
  onMembersSlotRef?: (el: HTMLDivElement | null) => void
  leftExpandControl: ReactNode
  rightToggleControl: ReactNode
  onCloseThread: () => void
  onCloseTrace: () => void
  onUpdateActiveForumStatus: (nextStatus: ForumPostStatus) => void
  onToggleThreadFollow: () => void
  onStartEditTitle: () => void
  onTitleDraftChange: (value: string) => void
  onCancelEditTitle: () => void
  onCommitEditTitle: () => void
  onAutoName: () => void
  onToggleSearch: () => void
  onToggleHeaderMenu: () => void
  onCloseHeaderMenu: () => void
  onSummarize: () => void
  onOpenPins: () => void
  onOpenSaved: () => void
  onOpenManage: () => void
  onSwitchToAgents?: () => void
}

export const ChannelViewHeader = memo(function ChannelViewHeader({
  channelId,
  channel,
  embed,
  loading,
  isDm,
  isAnnouncement,
  isForum,
  peerAvatar,
  peerOnline,
  canManageMembers,
  activeThreadRootId,
  activeTraceId,
  activeTraceAgentName,
  threadCrumbTitle,
  threadRepliesCount,
  activeForumPostStatus,
  canManageActiveForumPost,
  updatingForumStatus,
  isThreadFollowed,
  togglingThreadFollow,
  editingTitle,
  titleDraft,
  namingTitle,
  titleInputRef,
  floatingTab,
  headerMenuOpen,
  headerMenuRef,
  pinnedMessageCount,
  onMembersSlotRef,
  leftExpandControl,
  rightToggleControl,
  onCloseThread,
  onCloseTrace,
  onUpdateActiveForumStatus,
  onToggleThreadFollow,
  onStartEditTitle,
  onTitleDraftChange,
  onCancelEditTitle,
  onCommitEditTitle,
  onAutoName,
  onToggleSearch,
  onToggleHeaderMenu,
  onCloseHeaderMenu,
  onSummarize,
  onOpenPins,
  onOpenSaved,
  onOpenManage,
  onSwitchToAgents,
}: ChannelViewHeaderProps) {
  const locale = useLocale()
  const t = useT(CHANNELS_I18N_NS)
  const channels = useChannelStore((state) => state.channels)
  const [openMenu, setOpenMenu] = useState<'root' | 'category' | 'channel' | null>(null)
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)
  const trailRef = useRef<HTMLElement>(null)

  const channelTitle = channel ? localizeChannelDisplayName(channel, locale) : ''
  const currentCategory: ChannelCategoryKey = isDm
    ? 'dm'
    : isAnnouncement
      ? 'announcement'
      : isForum
        ? 'forum'
        : 'group'

  const rootOptions = useMemo<ChannelCrumbOption[]>(
    () => [
      {
        id: 'channels',
        label: t('header.rootChannels'),
        channelId,
        category: currentCategory,
        kind: 'root-channels',
        active: true,
      },
      {
        id: 'agents',
        label: t('header.rootAgents'),
        channelId: '',
        category: 'group',
        kind: 'root-agents',
        active: false,
      },
    ],
    [t, channelId, currentCategory],
  )

  const categoryOptions = useMemo<ChannelCrumbOption[]>(() => {
    const order: ChannelCategoryKey[] = ['dm', 'announcement', 'group', 'forum']
    const latestByCat = new Map<ChannelCategoryKey, ChannelSummary>()
    for (const item of channels) {
      const cat = categoryOfChannel(item)
      const prev = latestByCat.get(cat)
      if (!prev || (item.updatedAt ?? 0) > (prev.updatedAt ?? 0)) {
        latestByCat.set(cat, item)
      }
    }
    if (channel && !latestByCat.has(currentCategory)) {
      latestByCat.set(currentCategory, channel)
    }
    return order
      .filter((cat) => latestByCat.has(cat))
      .map((cat) => ({
        id: cat,
        label: getCategoryLabel(cat, t),
        channelId: latestByCat.get(cat)!.id,
        category: cat,
        kind: 'category',
        active: cat === currentCategory,
      }))
  }, [channels, channel, currentCategory, t])

  const channelOptions = useMemo<ChannelCrumbOption[]>(() => {
    const inCategory = channels.filter((item) => categoryOfChannel(item) === currentCategory)
    const list = inCategory.length > 0 ? inCategory : channel ? [channel] : []
    return list.map((item) => ({
      id: item.id,
      label: localizeChannelDisplayName(item, locale) || t('common.channel'),
      channelId: item.id,
      category: categoryOfChannel(item),
      kind: 'channel',
      peerAvatar: item.peerAvatar,
      peerSeed: item.peerAccountId || item.id,
      active: item.id === channelId,
    }))
  }, [channels, channel, currentCategory, locale, t, channelId])

  if (embed && !activeThreadRootId && !activeTraceId) return null

  const channelFallbackName = channelTitle || t('common.channel')

  const handleSelectOption = (option: ChannelCrumbOption) => {
    if (option.kind === 'root-agents') {
      onSwitchToAgents?.()
      return
    }
    if (option.kind === 'root-channels') return
    if (option.channelId && option.channelId !== channelId) {
      emitAppEvent('biu:open-channel', { channelId: option.channelId })
    }
  }

  const activeOptions =
    openMenu === 'root' ? rootOptions : openMenu === 'category' ? categoryOptions : channelOptions

  const channelGlyph = isDm ? (
    <span className="relative inline-flex shrink-0">
      <MemberAvatar avatar={peerAvatar} seed={channel?.peerAccountId || channelId} size={16} />
      {peerOnline ? (
        <span
          className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-emerald-500 ring-[1.5px] ring-(--biu-color-bg)"
          title={t('common.online')}
          aria-label={t('common.online')}
        />
      ) : null}
    </span>
  ) : (
    <CategoryGlyph category={currentCategory} />
  )

  return (
    <header className={embed ? 'chat-view-header !px-0' : 'chat-view-header'} data-biu-ignore>
      <div className="chat-view-header-left min-w-0">
        {leftExpandControl}

        <nav
          ref={trailRef}
          className="chat-crumb-trail"
          aria-label={t('header.breadcrumbAria')}
          data-testid="channel-breadcrumb"
        >
          {!embed ? (
            <>
              <span className="chat-crumb">
                <button
                  type="button"
                  className={`chat-crumb-btn${openMenu === 'root' ? ' is-open' : ''}`}
                  data-testid="channel-crumb-root"
                  aria-haspopup="menu"
                  aria-expanded={openMenu === 'root'}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (openMenu === 'root') {
                      setOpenMenu(null)
                      setAnchorEl(null)
                    } else {
                      setAnchorEl(event.currentTarget)
                      setOpenMenu('root')
                    }
                  }}
                >
                  <ChatBubbleLeftRightIcon className="chat-view-project-icon" aria-hidden />
                  <span className="chat-view-project-name">{t('header.rootChannels')}</span>
                </button>
                <span className="chat-crumb-sep" aria-hidden>/</span>
              </span>
              <span className="chat-crumb">
                <button
                  type="button"
                  className={`chat-crumb-btn${openMenu === 'category' ? ' is-open' : ''}`}
                  data-testid="channel-crumb-category"
                  aria-haspopup="menu"
                  aria-expanded={openMenu === 'category'}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (openMenu === 'category') {
                      setOpenMenu(null)
                      setAnchorEl(null)
                    } else {
                      setAnchorEl(event.currentTarget)
                      setOpenMenu('category')
                    }
                  }}
                >
                  <CategoryGlyph category={currentCategory} />
                  <span className="chat-view-project-name">{getCategoryLabel(currentCategory, t)}</span>
                </button>
                <span className="chat-crumb-sep" aria-hidden>/</span>
              </span>
            </>
          ) : null}

          {activeThreadRootId || activeTraceId ? (
            <>
              <span className="chat-crumb">
                <button
                  type="button"
                  data-testid="channel-breadcrumb-parent"
                  className="chat-crumb-btn"
                  title={t('header.backTo', { name: channelFallbackName })}
                  onClick={onCloseThread}
                >
                  {channelGlyph}
                  <span className="chat-view-project-name">{channelFallbackName}</span>
                </button>
                <span className="chat-crumb-sep" aria-hidden>/</span>
              </span>
              {activeThreadRootId ? (
                activeTraceId ? (
                  <span className="chat-crumb">
                    <button
                      type="button"
                      data-testid="channel-breadcrumb-thread"
                      className="chat-crumb-btn"
                      title={t('header.backTo', { name: threadCrumbTitle })}
                      onClick={onCloseTrace}
                    >
                      <ChatBubbleBottomCenterTextIcon className="chat-view-project-icon" aria-hidden />
                      <span className="chat-view-project-name">{threadCrumbTitle}</span>
                    </button>
                    <span className="chat-crumb-sep" aria-hidden>/</span>
                  </span>
                ) : (
                  <span className="chat-crumb">
                    <span
                      className="inline-flex min-w-0 items-center gap-1.5 px-1 text-[13.5px] font-medium text-(--biu-color-text)"
                      data-testid="channel-thread-crumb"
                    >
                      <ChatBubbleBottomCenterTextIcon className="chat-view-project-icon" aria-hidden />
                      <span className="truncate">{threadCrumbTitle}</span>
                      {activeForumPostStatus ? <ForumStatusBadge status={activeForumPostStatus} /> : null}
                      <span className="shrink-0 text-[11.5px] font-normal text-(--biu-color-text-subtle) tabular-nums">
                        {t('message.replyCount', { count: threadRepliesCount })}
                      </span>
                    </span>
                    {canManageActiveForumPost && activeForumPostStatus ? (
                      <div className="ml-1 inline-flex shrink-0 items-center gap-1" data-testid="forum-thread-status-actions">
                        <button
                          type="button"
                          disabled={updatingForumStatus}
                          data-testid="forum-thread-toggle-resolved"
                          className="inline-flex h-6 cursor-pointer items-center rounded-md border-0 bg-(--biu-color-bg-muted) px-2 text-[11.5px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover) disabled:opacity-50"
                          onClick={() =>
                            onUpdateActiveForumStatus(activeForumPostStatus === 'resolved' ? 'open' : 'resolved')
                          }
                        >
                          {activeForumPostStatus === 'resolved' ? t('header.reopen') : t('header.markResolved')}
                        </button>
                        <button
                          type="button"
                          disabled={updatingForumStatus}
                          data-testid="forum-thread-toggle-closed"
                          className="inline-flex h-6 cursor-pointer items-center rounded-md border-0 bg-transparent px-2 text-[11.5px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text) disabled:opacity-50"
                          onClick={() =>
                            onUpdateActiveForumStatus(activeForumPostStatus === 'closed' ? 'open' : 'closed')
                          }
                        >
                          {activeForumPostStatus === 'closed' ? t('dock.reopenPost') : t('header.closePost')}
                        </button>
                      </div>
                    ) : null}
                    <button
                      type="button"
                      disabled={togglingThreadFollow}
                      data-testid="channel-thread-follow-btn"
                      aria-pressed={isThreadFollowed}
                      title={
                        isThreadFollowed
                          ? t('header.threadFollowedTitle')
                          : t('header.threadUnfollowedTitle')
                      }
                      className={`ml-1 inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border-0 px-2 text-[11.5px] font-medium transition-colors disabled:opacity-50 ${
                        isThreadFollowed
                          ? 'bg-(--biu-color-bg-muted) text-(--biu-color-text) hover:bg-(--biu-color-bg-hover)'
                          : 'bg-transparent text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)'
                      }`}
                      onClick={onToggleThreadFollow}
                    >
                      {isThreadFollowed ? <BellIcon className="size-3 shrink-0" /> : <BellSlashIcon className="size-3 shrink-0 opacity-75" />}
                      <span>{isThreadFollowed ? t('header.followed') : t('header.follow')}</span>
                    </button>
                  </span>
                )
              ) : null}
              {activeTraceId ? (
                <span
                  className="inline-flex min-w-0 items-center gap-1.5 px-1 text-[13.5px] font-medium text-(--biu-color-text)"
                  data-testid="channel-trace-crumb"
                >
                  <CpuChipIcon className="chat-view-project-icon" aria-hidden />
                  <span className="truncate">
                    {activeTraceAgentName ? t('header.traceWithAgent', { agent: activeTraceAgentName }) : t('header.trace')}
                  </span>
                </span>
              ) : null}
            </>
          ) : (
            <span className="chat-crumb">
              {!isDm && editingTitle ? (
                <div className="chat-view-session-title-wrap">
                  {channelGlyph}
                  <input
                    ref={titleInputRef}
                    className="chat-view-session-title is-editing pointer-events-auto"
                    value={titleDraft}
                    aria-label={t('header.channelNameAria')}
                    data-testid="channel-title-input"
                    size={Math.max(4, titleDraft.length)}
                    autoFocus
                    onChange={(event) => onTitleDraftChange(event.target.value)}
                    onBlur={onCommitEditTitle}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        onCancelEditTitle()
                        return
                      }
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        onCommitEditTitle()
                      }
                    }}
                  />
                </div>
              ) : (
                <button
                  type="button"
                  className={`chat-crumb-btn${openMenu === 'channel' ? ' is-open' : ''}`}
                  data-testid="channel-crumb-current"
                  title={channelTitle || t('common.channel')}
                  aria-haspopup="menu"
                  aria-expanded={openMenu === 'channel'}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (openMenu === 'channel') {
                      setOpenMenu(null)
                      setAnchorEl(null)
                    } else {
                      setAnchorEl(event.currentTarget)
                      setOpenMenu('channel')
                    }
                  }}
                >
                  {channelGlyph}
                  <span className="chat-view-project-name" data-testid="channel-title">
                    {channelTitle ? (
                      channelTitle
                    ) : loading ? (
                      <span className="biu-skeleton-bar inline-block h-4 w-24 align-middle rounded-md" aria-label={t('common.loading')} />
                    ) : (
                      t('common.channel')
                    )}
                  </span>
                </button>
              )}
              {channel?.topic ? (
                <span
                  className="ml-1 hidden truncate text-[12px] font-normal text-(--biu-color-text-subtle) md:inline"
                  title={channel.topic}
                >
                  · {channel.topic}
                </span>
              ) : null}
            </span>
          )}

          {openMenu && anchorEl && typeof document !== 'undefined'
            ? createPortal(
                <ChannelCrumbPopover
                  anchorEl={anchorEl}
                  trailRef={trailRef}
                  options={activeOptions}
                  onSelect={handleSelectOption}
                  onClose={() => {
                    setOpenMenu(null)
                    setAnchorEl(null)
                  }}
                />,
                overlayPortalRoot(anchorEl) ?? document.body,
              )
            : null}
        </nav>
      </div>

      {!embed ? (
        <div className="chat-view-header-right shrink-0">
          <div
            ref={onMembersSlotRef}
            className="channel-header-members-slot relative mr-1 inline-flex shrink-0 items-center empty:hidden"
            data-testid="channel-header-members-slot"
          />
          <button
            type="button"
            className={`chat-view-header-expand${floatingTab === 'search' ? ' is-active' : ''}`}
            title={t('header.searchTitle')}
            aria-label={t('header.searchAria')}
            data-testid="channel-search-toggle"
            onClick={onToggleSearch}
          >
            <MagnifyingGlassIcon className="size-4 shrink-0" aria-hidden />
          </button>
          <div ref={headerMenuRef} className="relative">
            <button
              type="button"
              className={`chat-view-header-expand${headerMenuOpen ? ' is-active' : ''}`}
              title={t('header.moreTitle')}
              aria-label={t('header.moreTitle')}
              data-testid="channel-more-menu-btn"
              onClick={onToggleHeaderMenu}
            >
              <EllipsisHorizontalIcon className="size-4 shrink-0" aria-hidden />
            </button>
            {headerMenuOpen ? (
              <div
                className="absolute top-[calc(100%+4px)] right-0 z-50 w-44 rounded-[var(--biu-radius-popover)] border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover) p-1 shadow-(--biu-shadow-popover)"
                role="menu"
                data-testid="channel-header-menu"
              >
                {!isDm && canManageMembers ? (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="channel-rename-btn"
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                    onClick={() => {
                      onCloseHeaderMenu()
                      onStartEditTitle()
                    }}
                  >
                    <PencilIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                    <span>{t('header.menuRename')}</span>
                  </button>
                ) : null}
                {!isDm && channel ? (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="channel-auto-name"
                    disabled={namingTitle}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover) disabled:opacity-50"
                    onClick={() => {
                      onCloseHeaderMenu()
                      onAutoName()
                    }}
                  >
                    <SparklesIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                    <span>{t('header.autoName')}</span>
                  </button>
                ) : null}
                {!isDm && (canManageMembers || channel) ? (
                  <div className="my-1 h-px bg-(--biu-color-border)" role="separator" />
                ) : null}
                <button
                  type="button"
                  role="menuitem"
                  data-testid="channel-summarize-btn"
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => {
                    onCloseHeaderMenu()
                    onSummarize()
                  }}
                >
                  <SparklesIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                  <span>{t('header.menuSummarize')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="channel-pins-btn"
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => {
                    onCloseHeaderMenu()
                    onOpenPins()
                  }}
                >
                  <BookmarkIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                  <span className="flex-1">{t('header.menuPins')}</span>
                  {pinnedMessageCount > 0 ? (
                    <span className="text-[11px] text-(--biu-color-text-subtle) tabular-nums">
                      {pinnedMessageCount}
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="channel-saved-btn"
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => {
                    onCloseHeaderMenu()
                    onOpenSaved()
                  }}
                >
                  <StarIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                  <span>{t('header.menuSaved')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="channel-manage-members"
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => {
                    onCloseHeaderMenu()
                    onOpenManage()
                  }}
                >
                  <UserGroupIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                  <span>{t('header.menuManage')}</span>
                </button>
              </div>
            ) : null}
          </div>
          {rightToggleControl}
        </div>
      ) : null}
    </header>
  )
})

export const ChannelSavedPageNotice = memo(function ChannelSavedPageNotice({
  notice,
  onClose,
}: {
  notice: { id: string; title: string } | null
  onClose: () => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  if (!notice) return null
  return (
    <div
      className="flex items-center justify-between gap-3 border-b border-emerald-500/30 bg-emerald-500/10 px-4 py-1.5 text-[12px] text-emerald-400"
      data-testid="channel-saved-page-toast"
    >
      <span className="truncate">{t('header.savedPageNotice', { title: notice.title })}</span>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 font-medium text-emerald-300 underline"
          onClick={() => {
            const targetId = notice.id
            onClose()
            emitAppEvent('biu:inspector-reveal', { collection: '/pages', recordId: targetId, unique: true })
          }}
        >
          {t('header.openPage')}
        </button>
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 text-emerald-300/80 hover:text-emerald-200"
          aria-label={t('header.closeNoticeAria')}
          onClick={onClose}
        >
          ×
        </button>
      </div>
    </div>
  )
})
