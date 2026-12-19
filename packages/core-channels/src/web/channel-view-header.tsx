import { memo, type ReactNode, type RefObject } from 'react'
import {
  BellIcon,
  BellSlashIcon,
  BookmarkIcon,
  ChatBubbleBottomCenterTextIcon,
  CpuChipIcon,
  EllipsisHorizontalIcon,
  HashtagIcon,
  MagnifyingGlassIcon,
  MegaphoneIcon,
  NewspaperIcon,
  SparklesIcon,
  StarIcon,
  UserGroupIcon,
} from '@heroicons/react/16/solid'
import { useLocale, useT } from '@biu/public-i18n/react'
import { emitAppEvent } from '@biu/web-client/app-events'
import {
  localizeChannelDisplayName,
  type ChannelSummary,
  type ForumPostStatus,
} from '../shared/channel-types.ts'
import type { ChannelFloatingTab } from './channel-floating-sidebar.tsx'
import { ForumStatusBadge } from './channel-forum-view.tsx'
import { MemberAvatar } from './channel-view-message-body.tsx'
import { CHANNELS_I18N_NS } from './locales/index.ts'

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
}: ChannelViewHeaderProps) {
  const locale = useLocale()
  const t = useT(CHANNELS_I18N_NS)
  const channelTitle = channel ? localizeChannelDisplayName(channel, locale) : ''
  if (embed && !activeThreadRootId && !activeTraceId) return null

  const channelFallbackName = channelTitle || t('common.channel')

  return (
    <header className={embed ? 'chat-view-header !px-0' : 'chat-view-header'} data-biu-ignore>
      <div className="chat-view-header-left min-w-0">
        {leftExpandControl}

        <nav
          className="group/title flex min-w-0 items-center gap-1"
          aria-label={t('header.breadcrumbAria')}
          data-testid="channel-breadcrumb"
        >
          {activeThreadRootId || activeTraceId ? (
            <>
              <button
                type="button"
                data-testid="channel-breadcrumb-parent"
                className="inline-flex h-7 max-w-[200px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-1.5 text-[13.5px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
                title={t('header.backTo', { name: channelFallbackName })}
                onClick={onCloseThread}
              >
                {isDm ? (
                  <MemberAvatar avatar={peerAvatar} seed={channel?.peerAccountId || channelId} size={16} />
                ) : isAnnouncement ? (
                  <MegaphoneIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                ) : isForum ? (
                  <NewspaperIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                ) : (
                  <HashtagIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                )}
                <span className="truncate">{channelFallbackName}</span>
              </button>
              <span className="shrink-0 select-none text-[13px] text-(--biu-color-text-subtle)" aria-hidden>
                /
              </span>
              {activeThreadRootId ? (
                activeTraceId ? (
                  <>
                    <button
                      type="button"
                      data-testid="channel-breadcrumb-thread"
                      className="inline-flex h-7 max-w-[220px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-1.5 text-[13.5px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
                      title={t('header.backTo', { name: threadCrumbTitle })}
                      onClick={onCloseTrace}
                    >
                      <ChatBubbleBottomCenterTextIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                      <span className="truncate">{threadCrumbTitle}</span>
                    </button>
                    <span className="shrink-0 select-none text-[13px] text-(--biu-color-text-subtle)" aria-hidden>
                      /
                    </span>
                  </>
                ) : (
                  <>
                    <span
                      className="inline-flex min-w-0 items-center gap-1.5 px-1 text-[13.5px] font-semibold text-(--biu-color-text)"
                      data-testid="channel-thread-crumb"
                    >
                      <ChatBubbleBottomCenterTextIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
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
                  </>
                )
              ) : null}
              {activeTraceId ? (
                <span
                  className="inline-flex min-w-0 items-center gap-1.5 px-1 text-[13.5px] font-semibold text-(--biu-color-text)"
                  data-testid="channel-trace-crumb"
                >
                  <CpuChipIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                  <span className="truncate">
                    {activeTraceAgentName ? t('header.traceWithAgent', { agent: activeTraceAgentName }) : t('header.trace')}
                  </span>
                </span>
              ) : null}
            </>
          ) : (
            <>
              <span className="inline-flex shrink-0 items-center">
                {isDm ? (
                  <span className="relative inline-flex shrink-0">
                    <MemberAvatar avatar={peerAvatar} seed={channel?.peerAccountId || channelId} size={18} />
                    {peerOnline ? (
                      <span
                        className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-emerald-500 ring-[1.5px] ring-(--biu-color-bg)"
                        title={t('common.online')}
                        aria-label={t('common.online')}
                      />
                    ) : null}
                  </span>
                ) : isAnnouncement ? (
                  <MegaphoneIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                ) : isForum ? (
                  <NewspaperIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                ) : (
                  <HashtagIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                )}
              </span>
              {!isDm && editingTitle ? (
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
              ) : (
                <span
                  className={`truncate text-[14px] font-semibold text-(--biu-color-text)${!isDm && canManageMembers ? ' cursor-text rounded px-1 hover:bg-(--biu-color-bg-hover)' : ''}`}
                  data-testid="channel-title"
                  title={!isDm && canManageMembers ? t('header.clickToRename') : channelTitle}
                  onClick={onStartEditTitle}
                >
                  {channelTitle ? (
                    channelTitle
                  ) : loading ? (
                    <span className="biu-skeleton-bar inline-block h-4 w-24 align-middle rounded-md" aria-label={t('common.loading')} />
                  ) : (
                    t('common.channel')
                  )}
                </span>
              )}
              {!isDm && channel ? (
                <button
                  type="button"
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-subtle) opacity-0 transition-opacity hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text) group-hover/title:opacity-100 focus-visible:opacity-100"
                  title={t('header.autoName')}
                  aria-label={t('header.autoName')}
                  data-testid="channel-auto-name"
                  disabled={namingTitle}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={onAutoName}
                >
                  <SparklesIcon aria-hidden className="size-3.5" />
                </button>
              ) : null}
              {channel?.topic ? (
                <span
                  className="ml-1 hidden truncate text-[12px] font-normal text-(--biu-color-text-subtle) md:inline"
                  title={channel.topic}
                >
                  · {channel.topic}
                </span>
              ) : null}
            </>
          )}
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
            className={`inline-flex h-[var(--biu-size-control-md)] cursor-pointer items-center gap-1 rounded-[6px] border-0 bg-transparent px-2 text-[12px] font-medium transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)${floatingTab === 'search' ? ' bg-(--biu-color-bg-hover) text-(--biu-color-text)' : ' text-(--biu-color-text-muted)'}`}
            title={t('header.searchTitle')}
            aria-label={t('header.searchAria')}
            data-testid="channel-search-toggle"
            onClick={onToggleSearch}
          >
            <MagnifyingGlassIcon className="size-3.5 shrink-0" />
          </button>
          <div ref={headerMenuRef} className="relative">
            <button
              type="button"
              className={`inline-flex h-[var(--biu-size-control-md)] cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent px-2 text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)${headerMenuOpen ? ' bg-(--biu-color-bg-hover) text-(--biu-color-text)' : ''}`}
              title={t('header.moreTitle')}
              aria-label={t('header.moreTitle')}
              data-testid="channel-more-menu-btn"
              onClick={onToggleHeaderMenu}
            >
              <EllipsisHorizontalIcon className="size-4 shrink-0" />
            </button>
            {headerMenuOpen ? (
              <div
                className="absolute top-[calc(100%+4px)] right-0 z-50 w-44 rounded-[var(--biu-radius-popover)] border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover) p-1 shadow-(--biu-shadow-popover)"
                role="menu"
                data-testid="channel-header-menu"
              >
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
