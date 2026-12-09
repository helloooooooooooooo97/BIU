import { Link } from 'react-router-dom'
import {
  ArrowRightStartOnRectangleIcon,
  BellIcon,
  BellSlashIcon,
  ChatBubbleBottomCenterTextIcon,
  CheckIcon,
  ChevronRightIcon,
  EyeSlashIcon,
  HashtagIcon,
  MegaphoneIcon,
  NewspaperIcon,
  StarIcon,
  TrashIcon,
  UserGroupIcon,
} from '@heroicons/react/16/solid'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { SidebarFold } from '@biu/biu-ui/sidebar-fold'
import { useLocale, useT } from '@biu/public-i18n/react'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { channelAppPath } from '@biu/web-session-view'
import {
  SIDEBAR_ROW_MAIN_CLASS,
  SidebarRow,
  SidebarRowMain,
  type SidebarRowMenuItem,
} from '@biu/web-session-view/sidebar-row'
import {
  computeChannelShareScope,
  localizeChannelDisplayName,
  type ChannelSummary,
} from '../shared/channel-types.ts'
import { markChannelRead, updateChannelPreferences } from './channel-store.ts'
import { CHANNELS_I18N_NS } from './locales/index.ts'

export function ChannelSidebarIconRail({
  channels,
  routeChannelId,
  memberAvatarById,
  memberOnlineById,
  popoverClose,
  onOpenCreate,
  createDialog,
}: {
  channels: ChannelSummary[]
  routeChannelId?: string | null
  memberAvatarById: Map<string, string>
  memberOnlineById: Set<string>
  popoverClose?: () => void
  onOpenCreate: () => void
  createDialog: React.ReactNode
}) {
  const locale = useLocale()
  const t = useT(CHANNELS_I18N_NS)
  return (
    <div className="mb-1 flex flex-col gap-0.5 border-b border-(--biu-color-bg-muted) pb-1" data-testid="sidebar-channels-rail">
      <button
        type="button"
        className="chat-session-row w-full border-0 bg-transparent"
        title={t('sidebar.newChannel')}
        aria-label={t('sidebar.newChannel')}
        data-dock-tip={t('sidebar.newChannel')}
        data-dock-tip-at="e"
        data-testid="sidebar-rail-create-channel"
        onClick={onOpenCreate}
      >
        <span className="grid size-6 shrink-0 place-items-center">
          <UserGroupIcon className="size-4 opacity-85" aria-hidden />
        </span>
      </button>
      {channels.map((ch) => {
        const active = ch.id === routeChannelId
        const isDm = ch.kind === 'dm'
        const channelTitle = localizeChannelDisplayName(ch, locale)
        const peerAvatar = isDm
          ? (ch.peerAccountId ? memberAvatarById.get(ch.peerAccountId) : undefined) || ch.peerAvatar
          : undefined
        const peerOnline = isDm && Boolean(ch.peerAccountId && memberOnlineById.has(ch.peerAccountId))
        const unread = !active ? (ch.unreadCount ?? 0) : 0
        return (
          <Link
            key={ch.id}
            to={channelAppPath(ch.id)}
            className={`chat-session-row relative${active ? ' is-active' : ''}`}
            title={isDm ? channelTitle : `# ${channelTitle}`}
            aria-label={t('sidebar.channelAria', { name: channelTitle })}
            data-dock-tip={isDm ? channelTitle : `# ${channelTitle}`}
            data-dock-tip-at="e"
            onClick={() => popoverClose?.()}
          >
            <span className="relative grid size-6 shrink-0 place-items-center">
              {isDm ? (
                peerAvatar ? (
                  <img src={peerAvatar} alt="" className="size-5 max-w-none shrink-0 rounded-full object-cover" />
                ) : (
                  <AiAvatar seed={ch.peerAccountId || ch.id} size={20} className="shrink-0 rounded-full" />
                )
              ) : ch.kind === 'announcement' ? (
                <MegaphoneIcon className="size-4 opacity-80" aria-hidden />
              ) : ch.kind === 'forum' ? (
                <NewspaperIcon className="size-4 opacity-80" aria-hidden />
              ) : (
                <HashtagIcon className="size-4 opacity-80" aria-hidden />
              )}
              {peerOnline ? (
                <span
                  className="absolute right-0 bottom-0 size-2 rounded-full bg-emerald-500 ring-[1.5px] ring-(--biu-color-bg-subtle)"
                  aria-hidden
                />
              ) : null}
              {unread > 0 && !ch.muted ? (
                <span
                  className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-rose-500"
                  aria-hidden
                />
              ) : null}
            </span>
          </Link>
        )
      })}
      {createDialog}
    </div>
  )
}

export function ChannelSidebarItemRow({
  ch,
  routeChannelId,
  activeThreadId,
  myAccountId,
  memberAvatarById,
  memberOnlineById,
  showAvatars,
  showTime,
  timeLabel,
  threadExpanded,
  popoverClose,
  onToggleThreads,
  onHideChannel,
  onLeaveChannel,
  onRequestDisband,
  onUnfollowThread,
}: {
  ch: ChannelSummary
  routeChannelId?: string | null
  activeThreadId: string
  myAccountId: string
  memberAvatarById: Map<string, string>
  memberOnlineById: Set<string>
  showAvatars: boolean
  showTime: boolean
  timeLabel: string
  threadExpanded: boolean
  popoverClose?: () => void
  onToggleThreads: (channelId: string, nextExpanded: boolean) => void
  onHideChannel: (channelId: string) => void
  onLeaveChannel: (channelId: string) => void
  onRequestDisband: (target: { id: string; name: string }) => void
  onUnfollowThread: (channelId: string, rootId: string) => void
}) {
  const locale = useLocale()
  const t = useT(CHANNELS_I18N_NS)
  const isDm = ch.kind === 'dm'
  const isChannelActive = ch.id === routeChannelId
  const active = isChannelActive && !activeThreadId
  const peerAvatar = isDm
    ? (ch.peerAccountId ? memberAvatarById.get(ch.peerAccountId) : undefined) || ch.peerAvatar
    : undefined
  const peerOnline = isDm && Boolean(ch.peerAccountId && memberOnlineById.has(ch.peerAccountId))
  const unread = !isChannelActive ? (ch.unreadCount ?? 0) : 0
  const mentions = !isChannelActive ? (ch.mentionCount ?? 0) : 0
  const hasUnreadEmphasis = unread > 0 && !ch.muted
  const participants = !isDm ? (ch.participants ?? []).slice(0, 3) : []
  const participantNames = participants.map((p) => p.name).filter(Boolean).join(t('common.listSep'))
  const displayName = localizeChannelDisplayName(ch, locale)
  const linkTitle = [displayName, ch.topic, participantNames ? t('sidebar.membersPrefix', { names: participantNames }) : '']
    .filter(Boolean)
    .join(' · ')
  const subThreads = ch.threads ?? []
  const hasThreads = subThreads.length > 0
  const channelFace = (
    <>
      {isDm ? (
        peerAvatar ? (
          <img src={peerAvatar} alt="" className="size-4 max-w-none shrink-0 rounded-full object-cover" />
        ) : (
          <AiAvatar seed={ch.peerAccountId || ch.id} size={16} className="shrink-0 rounded-full" />
        )
      ) : ch.kind === 'announcement' ? (
        <MegaphoneIcon className="size-4 shrink-0" data-testid={`sidebar-channel-icon-announcement-${ch.id}`} />
      ) : ch.kind === 'forum' ? (
        <NewspaperIcon className="size-4 shrink-0" data-testid={`sidebar-channel-icon-forum-${ch.id}`} />
      ) : (
        <HashtagIcon
          className="size-4 shrink-0"
          data-testid={`sidebar-channel-icon-channel-${ch.id}`}
          data-share-scope={ch.shareScope ?? computeChannelShareScope(ch.accessMode, ch.memberCount, ch.kind)}
        />
      )}
      {peerOnline ? (
        <span
          className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-emerald-500 ring-[1.5px] ring-(--biu-color-bg-subtle)"
          data-testid={`sidebar-dm-online-${ch.id}`}
          aria-hidden
        />
      ) : null}
    </>
  )
  const isOwnerOrManager = Boolean(ch.canManage ?? (!myAccountId || ch.createdBy === myAccountId))
  const channelMenuItems: SidebarRowMenuItem[] = [
    ...(unread > 0
      ? [
          {
            id: 'mark-read',
            label: t('sidebar.markRead'),
            icon: <CheckIcon className="size-4 shrink-0" />,
            onSelect: () => void markChannelRead(ch.id),
          },
        ]
      : []),
    {
      id: 'mute',
      label: ch.muted ? t('sidebar.unmute') : t('sidebar.mute'),
      icon: ch.muted ? (
        <BellIcon className="size-4 shrink-0" />
      ) : (
        <BellSlashIcon className="size-4 shrink-0" />
      ),
      onSelect: () => void updateChannelPreferences(ch.id, { muted: !ch.muted }),
    },
    ...(!ch.isWorkspaceDefault
      ? [
          {
            id: 'hide',
            label: isDm ? t('sidebar.hideDm') : t('sidebar.hideChannel'),
            icon: <EyeSlashIcon className="size-4 shrink-0" />,
            onSelect: () => onHideChannel(ch.id),
          },
        ]
      : []),
    ...(!isDm && !ch.isWorkspaceDefault
      ? isOwnerOrManager
        ? [
            {
              id: 'disband',
              label: t('sidebar.disbandChannel'),
              icon: <TrashIcon className="size-4 shrink-0" />,
              danger: true,
              onSelect: () => onRequestDisband({ id: ch.id, name: ch.name }),
            },
          ]
        : [
            {
              id: 'leave',
              label: t('sidebar.leaveChannel'),
              icon: <ArrowRightStartOnRectangleIcon className="size-4 shrink-0" />,
              danger: true,
              onSelect: () => onLeaveChannel(ch.id),
            },
          ]
      : []),
  ]

  return (
    <div className="min-w-0">
      <SidebarRow
        active={active}
        pinned={Boolean(ch.pinned)}
        attrs={{
          'data-biu-kind': 'channel',
          'data-biu-id': ch.id,
          'data-biu-label': ch.name,
          'data-biu-title': ch.name,
          'data-biu-path': `/channels/${ch.id}`,
        }}
        main={
          <SidebarRowMain>
            {hasThreads ? (
              <button
                type="button"
                className="group/fold relative grid size-6 shrink-0 cursor-pointer place-items-center border-0 bg-transparent p-0 text-inherit"
                title={
                  threadExpanded
                    ? t('sidebar.collapseThreads', { name: ch.name })
                    : t('sidebar.expandThreads', { name: ch.name })
                }
                aria-label={
                  threadExpanded
                    ? t('sidebar.collapseThreads', { name: ch.name })
                    : t('sidebar.expandThreads', { name: ch.name })
                }
                aria-expanded={threadExpanded}
                data-testid={`sidebar-channel-threads-toggle-${ch.id}`}
                onClick={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  onToggleThreads(ch.id, !threadExpanded)
                }}
              >
                <span className="sidebar-rail-icon sidebar-group-fold">
                  <span className="sidebar-group-fold-face relative group-hover:hidden! group-hover/fold:hidden!">
                    {channelFace}
                  </span>
                  <span className="sidebar-group-fold-chevron group-hover:grid! group-hover/fold:grid!">
                    <ChevronRightIcon
                      className={`size-4 shrink-0 opacity-80 sidebar-chevron${threadExpanded ? ' is-open' : ''}`}
                    />
                  </span>
                </span>
              </button>
            ) : (
              <span className="relative grid size-6 shrink-0 place-items-center" aria-hidden>
                <span className={`sidebar-rail-icon relative${isDm ? '' : ' opacity-85'}`}>
                  {channelFace}
                </span>
              </span>
            )}
            <Link
              to={channelAppPath(ch.id)}
              className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-inherit no-underline"
              title={linkTitle}
              onClick={() => popoverClose?.()}
            >
              <span
                className={`sidebar-label min-w-0 flex-1 truncate ${hasUnreadEmphasis ? 'font-semibold text-(--biu-color-text)' : 'font-medium'}`}
              >
                {displayName}
              </span>
              {showAvatars && participants.length > 0 ? (
                <span
                  className="sidebar-channel-avatars"
                  data-testid={`sidebar-channel-avatars-${ch.id}`}
                  aria-hidden
                >
                  {participants.map((p) => {
                    const humanAvatar =
                      p.memberType === 'account'
                        ? p.avatar || memberAvatarById.get(p.memberId)
                        : undefined
                    return (
                      <span
                        key={`${p.memberType}:${p.memberId}`}
                        className={`sidebar-channel-avatar-item${p.memberType === 'agent' ? ' is-agent' : ''}`}
                        data-participant-type={p.memberType}
                        title={p.name}
                      >
                        {p.memberType === 'agent' ? (
                          <SidebarMascot
                            size={20}
                            sessionId={p.memberId}
                            identity={resolveSessionMascot(p.memberId, p.mascot)}
                            animate={false}
                            title={p.name}
                          />
                        ) : humanAvatar ? (
                          <img src={humanAvatar} alt="" />
                        ) : (
                          <AiAvatar seed={p.memberId} size={16} />
                        )}
                      </span>
                    )
                  })}
                </span>
              ) : null}
              {ch.muted ? (
                <BellSlashIcon
                  className="size-3 shrink-0 text-(--biu-color-text-subtle)"
                  title={t('sidebar.mutedTitle')}
                  data-testid={`sidebar-channel-muted-${ch.id}`}
                />
              ) : null}
              {mentions > 0 ? (
                <span
                  className="shrink-0 rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] leading-none font-semibold text-white tabular-nums"
                  data-testid={`sidebar-channel-unread-${ch.id}`}
                  title={t('sidebar.mentionCountTitle', { count: mentions })}
                >
                  @{mentions > 99 ? '99+' : mentions}
                </span>
              ) : unread > 0 && !ch.muted ? (
                <span
                  className="shrink-0 rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] leading-none font-semibold text-white tabular-nums"
                  data-testid={`sidebar-channel-unread-${ch.id}`}
                  title={t('sidebar.unreadCountTitle', { count: unread })}
                >
                  {unread > 99 ? '99+' : unread}
                </span>
              ) : null}
              {showTime && timeLabel ? (
                <span
                  className="shrink-0 text-[11.5px] font-medium leading-none text-(--biu-color-text-subtle) tabular-nums"
                  data-testid="sidebar-channel-time"
                >
                  {timeLabel}
                </span>
              ) : null}
            </Link>
          </SidebarRowMain>
        }
        onStar={() => void updateChannelPreferences(ch.id, { pinned: !ch.pinned })}
        starOn={Boolean(ch.pinned)}
        starLabel={ch.pinned ? t('sidebar.unstarItem', { name: ch.name }) : t('sidebar.starItem', { name: ch.name })}
        starIcon={<StarIcon className="size-4 shrink-0" />}
        menuItems={channelMenuItems}
        moreLabel={t('sidebar.moreItem', { name: ch.name })}
      />
      {hasThreads ? (
        <SidebarFold open={threadExpanded} className="sidebar-session-list min-w-0">
          <div className="flex min-w-0 flex-col pl-[11px]" data-testid={`sidebar-channel-threads-${ch.id}`}>
            {subThreads.map((thread) => {
              const threadActive = isChannelActive && activeThreadId === thread.rootId
              return (
                <SidebarRow
                  key={thread.rootId}
                  active={threadActive}
                  attrs={{
                    'data-biu-kind': 'thread',
                    'data-biu-id': `${ch.id}:${thread.rootId}`,
                    'data-biu-label': thread.title,
                    'data-biu-title': thread.title,
                    'data-biu-path': `/channels/${ch.id}`,
                  }}
                  main={
                    <Link
                      to={`${channelAppPath(ch.id)}?thread=${encodeURIComponent(thread.rootId)}`}
                      data-testid={`sidebar-thread-${thread.rootId}`}
                      className={SIDEBAR_ROW_MAIN_CLASS}
                      title={t('sidebar.threadTitleCount', { title: thread.title, count: thread.replyCount })}
                      onClick={() => popoverClose?.()}
                    >
                      <span className="grid size-6 shrink-0 place-items-center" aria-hidden>
                        <span className="sidebar-rail-icon">
                          <ChatBubbleBottomCenterTextIcon className="size-4 shrink-0" />
                        </span>
                      </span>
                      <span className="sidebar-label min-w-0 flex-1 truncate font-medium">
                        {thread.title}
                      </span>
                      <span className="shrink-0 text-[11px] leading-none text-(--biu-color-text-subtle) tabular-nums">
                        {thread.replyCount}
                      </span>
                    </Link>
                  }
                  menuItems={[
                    {
                      id: 'unfollow',
                      label: t('sidebar.unfollow'),
                      icon: <BellSlashIcon className="size-4 shrink-0" />,
                      onSelect: () => onUnfollowThread(ch.id, thread.rootId),
                    },
                  ]}
                  moreLabel={t('sidebar.moreItem', { name: thread.title })}
                />
              )
            })}
          </div>
        </SidebarFold>
      ) : null}
    </div>
  )
}
