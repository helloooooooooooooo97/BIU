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
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { channelAppPath } from '@biu/web-session-view'
import {
  SIDEBAR_ROW_MAIN_CLASS,
  SidebarRow,
  SidebarRowMain,
  type SidebarRowMenuItem,
} from '@biu/web-session-view/sidebar-row'
import { computeChannelShareScope, type ChannelSummary } from '../shared/channel-types.ts'
import { markChannelRead, updateChannelPreferences } from './channel-store.ts'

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
  return (
    <div className="mb-1 flex flex-col gap-0.5 border-b border-(--biu-color-bg-muted) pb-1" data-testid="sidebar-channels-rail">
      <button
        type="button"
        className="chat-session-row w-full border-0 bg-transparent"
        title="新建频道"
        aria-label="新建频道"
        data-dock-tip="新建频道"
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
            title={isDm ? ch.name : `# ${ch.name}`}
            aria-label={`频道 ${ch.name}`}
            data-dock-tip={isDm ? ch.name : `# ${ch.name}`}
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
  const participantNames = participants.map((p) => p.name).filter(Boolean).join('、')
  const linkTitle = [ch.name, ch.topic, participantNames ? `成员：${participantNames}` : '']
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
            label: '标为已读',
            icon: <CheckIcon className="size-4 shrink-0" />,
            onSelect: () => void markChannelRead(ch.id),
          },
        ]
      : []),
    {
      id: 'mute',
      label: ch.muted ? '取消免打扰' : '消息免打扰',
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
            label: isDm ? '隐藏对话' : '隐藏频道',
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
              label: '解散频道',
              icon: <TrashIcon className="size-4 shrink-0" />,
              danger: true,
              onSelect: () => onRequestDisband({ id: ch.id, name: ch.name }),
            },
          ]
        : [
            {
              id: 'leave',
              label: '退出频道',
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
                title={threadExpanded ? `收起 ${ch.name} 的子话题` : `展开 ${ch.name} 的子话题`}
                aria-label={threadExpanded ? `收起 ${ch.name} 的子话题` : `展开 ${ch.name} 的子话题`}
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
                {ch.name}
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
                  title="已免打扰"
                  data-testid={`sidebar-channel-muted-${ch.id}`}
                />
              ) : null}
              {mentions > 0 ? (
                <span
                  className="shrink-0 rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] leading-none font-semibold text-white tabular-nums"
                  data-testid={`sidebar-channel-unread-${ch.id}`}
                  title={`${mentions} 条 @提及`}
                >
                  @{mentions > 99 ? '99+' : mentions}
                </span>
              ) : unread > 0 && !ch.muted ? (
                <span
                  className="shrink-0 rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] leading-none font-semibold text-white tabular-nums"
                  data-testid={`sidebar-channel-unread-${ch.id}`}
                  title={`${unread} 条未读消息`}
                >
                  {unread > 99 ? '99+' : unread}
                </span>
              ) : null}
              {showTime && timeLabel ? (
                <span
                  className="shrink-0 text-[11px] leading-none text-(--biu-color-text-subtle) tabular-nums"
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
        starLabel={ch.pinned ? `取消收藏 ${ch.name}` : `收藏 ${ch.name}`}
        starIcon={<StarIcon className="size-4 shrink-0" />}
        menuItems={channelMenuItems}
        moreLabel={`${ch.name} 更多操作`}
      />
      {hasThreads ? (
        <SidebarFold open={threadExpanded} className="sidebar-session-list min-w-0">
          <div className="flex min-w-0 flex-col pl-[11px]" data-testid={`sidebar-channel-threads-${ch.id}`}>
            {subThreads.map((t) => {
              const threadActive = isChannelActive && activeThreadId === t.rootId
              return (
                <SidebarRow
                  key={t.rootId}
                  active={threadActive}
                  attrs={{
                    'data-biu-kind': 'thread',
                    'data-biu-id': `${ch.id}:${t.rootId}`,
                    'data-biu-label': t.title,
                    'data-biu-title': t.title,
                    'data-biu-path': `/channels/${ch.id}`,
                  }}
                  main={
                    <Link
                      to={`${channelAppPath(ch.id)}?thread=${encodeURIComponent(t.rootId)}`}
                      data-testid={`sidebar-thread-${t.rootId}`}
                      className={SIDEBAR_ROW_MAIN_CLASS}
                      title={`${t.title}（${t.replyCount} 条回复）`}
                      onClick={() => popoverClose?.()}
                    >
                      <span className="grid size-6 shrink-0 place-items-center" aria-hidden>
                        <span className="sidebar-rail-icon">
                          <ChatBubbleBottomCenterTextIcon className="size-4 shrink-0" />
                        </span>
                      </span>
                      <span className="sidebar-label min-w-0 flex-1 truncate font-medium">
                        {t.title}
                      </span>
                      <span className="shrink-0 text-[11px] leading-none text-(--biu-color-text-subtle) tabular-nums">
                        {t.replyCount}
                      </span>
                    </Link>
                  }
                  menuItems={[
                    {
                      id: 'unfollow',
                      label: '取消关注',
                      icon: <BellSlashIcon className="size-4 shrink-0" />,
                      onSelect: () => onUnfollowThread(ch.id, t.rootId),
                    },
                  ]}
                  moreLabel={`${t.title} 更多操作`}
                />
              )
            })}
          </div>
        </SidebarFold>
      ) : null}
    </div>
  )
}
