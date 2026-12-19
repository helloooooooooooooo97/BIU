import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  ChevronRightIcon,
  ClockIcon,
  HashtagIcon,
  MegaphoneIcon,
  NewspaperIcon,
  PlusIcon,
  UserIcon,
} from '@heroicons/react/24/outline'
import { apiFetch } from '@biu/web-client/api-client'
import { onAppEvents } from '@biu/web-client/app-events'
import { ChatCount } from '@biu/biu-ui/chat-count'
import { SidebarFold } from '@biu/biu-ui/sidebar-fold'
import {
  SidebarFilterMenu,
  TIME_BUCKET_ORDER,
  timeBucketForTimestamp,
  useSidebarViewPrefs,
} from '@biu/biu-ui/sidebar-filter-menu'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { formatRelativeTime as formatSidebarTime } from '@biu/biu-ui/time-format'
import { useLocale, useT } from '@biu/public-i18n/react'
import {
  bindSessionView,
  channelAppPath,
  useSidebarCollapseStore,
  type SessionViewService,
} from '@biu/web-session-view'
import { normalizeChannelKind, type ChannelSummary } from '../shared/channel-types.ts'
import {
  disbandChannelAction,
  hideChannelAction,
  leaveChannelAction,
  unfollowThreadAction,
} from './channel-sidebar-actions.ts'
import { CreateChannelDialog, DisbandChannelDialog } from './channel-sidebar-create-dialog.tsx'
import { ChannelSidebarIconRail, ChannelSidebarItemRow } from './channel-sidebar-row.tsx'
import { loadChannels, markChannelRead, useChannelStore } from './channel-store.ts'
import { CHANNELS_I18N_NS } from './locales/index.ts'
import { useSharedWorkspaceMembers } from './workspace-members-cache.ts'

export { formatSidebarTime }

function useWorkspaceMembers() {
  const workspaceProfile = useWorkspaceProfile()
  const { members } = useSharedWorkspaceMembers()
  const [fallbackAccountId, setFallbackAccountId] = useState('')

  useEffect(() => {
    if (workspaceProfile.accountId) return
    let cancelled = false
    const load = () => {
      void Promise.all([
        apiFetch('/api/account/workspace-profile').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        apiFetch('/api/account/me').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]).then(([wp, me]) => {
        if (cancelled) return
        const myId = String(
          (wp as { accountId?: string } | null)?.accountId ?? (me as { id?: string } | null)?.id ?? '',
        ).trim()
        setFallbackAccountId(myId)
      })
    }
    load()
    const off = onAppEvents(['biu:account-token', 'biu:workspace-profile'], load)
    return () => {
      cancelled = true
      off()
    }
  }, [workspaceProfile.accountId])

  return { myAccountId: workspaceProfile.accountId || fallbackAccountId, members }
}

export const ChannelSidebarSections = memo(function ChannelSidebarSections({
  routeChannelId,
  iconRail = false,
  popoverClose,
  useSessionView,
}: {
  routeChannelId?: string | null
  iconRail?: boolean
  popoverClose?: () => void
  useSessionView?: ReturnType<typeof bindSessionView>
  sessionView?: SessionViewService
}) {
  const t = useT(CHANNELS_I18N_NS)
  const locale = useLocale()
  const navigate = useNavigate()
  const location = useLocation()
  const activeThreadId = useMemo(() => new URLSearchParams(location.search).get('thread') || '', [location.search])
  const channels = useChannelStore((s) => s.channels)
  const loaded = useChannelStore((s) => s.loaded)
  const collapsedMap = useSidebarCollapseStore((s) => s.collapsed)
  const toggleSection = useSidebarCollapseStore((s) => s.toggle)
  const { myAccountId, members } = useWorkspaceMembers()
  const [createOpen, setCreateOpen] = useState(false)
  const [disbandTarget, setDisbandTarget] = useState<{ id: string; name: string } | null>(null)
  const [disbanding, setDisbanding] = useState(false)
  const [expandedChannels, setExpandedChannels] = useState<Record<string, boolean>>({})

  const [channelPrefs, patchChannelPrefs, resetChannelPrefs] = useSidebarViewPrefs('biu.sidebar.channels.view', {
    groupBy: 'none',
    orderBy: 'updated',
    kind: 'all',
    status: 'all',
    showTime: true,
    showAvatars: true,
  })

  useEffect(() => {
    if (!loaded) void loadChannels()
  }, [loaded])

  const memberAvatarById = useMemo(() => {
    const map = new Map<string, string>()
    for (const m of members) {
      if (m.avatar) map.set(m.id, m.avatar)
    }
    return map
  }, [members])

  const memberOnlineById = useMemo(() => {
    const set = new Set<string>()
    for (const m of members) {
      if (m.status === 'online') set.add(m.id)
    }
    return set
  }, [members])

  const peerMembers = useMemo(
    () => members.filter((m) => !myAccountId || m.id !== myAccountId),
    [members, myAccountId],
  )
  const selfName = useMemo(
    () => (myAccountId ? members.find((m) => m.id === myAccountId)?.name ?? '' : ''),
    [members, myAccountId],
  )

  const handleHideChannel = useCallback(
    (channelId: string) => {
      void hideChannelAction(channelId, () => {
        if (routeChannelId === channelId) navigate('/')
      })
    },
    [navigate, routeChannelId],
  )

  const handleLeaveChannel = useCallback(
    (channelId: string) => {
      void leaveChannelAction(channelId, () => {
        if (routeChannelId === channelId) navigate('/')
      })
    },
    [navigate, routeChannelId],
  )

  const handleDisbandChannel = useCallback(() => {
    if (!disbandTarget || disbanding) return
    const targetId = disbandTarget.id
    void disbandChannelAction(targetId, {
      onStart: () => setDisbanding(true),
      onSuccess: () => {
        setDisbandTarget(null)
        if (routeChannelId === targetId) navigate('/')
      },
      onFinish: () => setDisbanding(false),
    })
  }, [disbandTarget, disbanding, navigate, routeChannelId])

  const handleUnfollowThread = useCallback(
    (channelId: string, rootId: string) => {
      void unfollowThreadAction(channelId, rootId, () => {
        if (routeChannelId === channelId && activeThreadId === rootId) {
          navigate(channelAppPath(channelId))
        }
      })
    },
    [activeThreadId, navigate, routeChannelId],
  )

  const handleToggleThreads = useCallback((channelId: string, nextExpanded: boolean) => {
    setExpandedChannels((prev) => ({ ...prev, [channelId]: nextExpanded }))
  }, [])

  const visibleChannels = useMemo(() => {
    const filtered = channels.filter((ch) => {
      if (channelPrefs.kind !== 'all' && normalizeChannelKind(ch.kind) !== channelPrefs.kind) return false
      if (channelPrefs.status === 'unread' && !((ch.unreadCount ?? 0) > 0 && ch.id !== routeChannelId)) return false
      if (channelPrefs.status === 'pinned' && !ch.pinned) return false
      return true
    })
    if (channelPrefs.orderBy === 'name') {
      return [...filtered].sort((a, b) => a.name.localeCompare(b.name, locale))
    }
    return filtered
  }, [channelPrefs.kind, channelPrefs.orderBy, channelPrefs.status, channels, locale, routeChannelId])

  const unreadChannels = useMemo(
    () => channels.filter((ch) => (ch.unreadCount ?? 0) > 0 && ch.id !== routeChannelId),
    [channels, routeChannelId],
  )

  const channelGroups = useMemo(() => {
    if (channelPrefs.groupBy === 'none') return null
    if (channelPrefs.groupBy === 'kind') {
      const dms = visibleChannels.filter((ch) => ch.kind === 'dm')
      const announcements = visibleChannels.filter((ch) => ch.kind === 'announcement')
      const rooms = visibleChannels.filter((ch) => normalizeChannelKind(ch.kind) === 'channel')
      const forums = visibleChannels.filter((ch) => ch.kind === 'forum')
      return [
        { key: 'kind:dm', label: t('kind.dm'), rows: dms },
        { key: 'kind:announcement', label: t('kind.announcement'), rows: announcements },
        { key: 'kind:channel', label: t('kind.channel'), rows: rooms },
        { key: 'kind:forum', label: t('kind.forumPosts'), rows: forums },
      ]
    }
    const now = Date.now()
    const buckets = new Map<string, typeof visibleChannels>()
    for (const ch of visibleChannels) {
      const key = timeBucketForTimestamp(ch.lastMessageAt || ch.updatedAt, now)
      const list = buckets.get(key) ?? []
      list.push(ch)
      buckets.set(key, list)
    }
    return TIME_BUCKET_ORDER.flatMap(({ key, label }) => {
      const rows = buckets.get(key)
      return rows?.length ? [{ key: `time:${key}`, label, rows }] : []
    })
  }, [channelPrefs.groupBy, t, visibleChannels])

  const createDialogNode = createOpen ? (
    <CreateChannelDialog
      members={peerMembers}
      myAccountId={myAccountId}
      selfName={selfName}
      useSessionView={useSessionView}
      onClose={() => setCreateOpen(false)}
      onCreated={(id) => {
        setCreateOpen(false)
        popoverClose?.()
        navigate(channelAppPath(id))
      }}
    />
  ) : null

  if (iconRail) {
    return (
      <ChannelSidebarIconRail
        channels={channels}
        routeChannelId={routeChannelId}
        memberAvatarById={memberAvatarById}
        memberOnlineById={memberOnlineById}
        popoverClose={popoverClose}
        onOpenCreate={() => setCreateOpen(true)}
        createDialog={createDialogNode}
      />
    )
  }

  const channelsCollapsed = Boolean(collapsedMap['chat.section.channels'])

  const renderChannelItem = (ch: ChannelSummary) => {
    const isChannelActive = ch.id === routeChannelId
    const hasThreads = (ch.threads ?? []).length > 0
    const threadExpanded =
      hasThreads && (expandedChannels[ch.id] ?? (isChannelActive && Boolean(activeThreadId)))
    return (
      <ChannelSidebarItemRow
        key={ch.id}
        ch={ch}
        routeChannelId={routeChannelId}
        activeThreadId={activeThreadId}
        myAccountId={myAccountId}
        memberAvatarById={memberAvatarById}
        memberOnlineById={memberOnlineById}
        showAvatars={channelPrefs.showAvatars}
        showTime={channelPrefs.showTime}
        timeLabel={formatSidebarTime(ch.lastMessageAt || ch.updatedAt, undefined, locale)}
        threadExpanded={threadExpanded}
        popoverClose={popoverClose}
        onToggleThreads={handleToggleThreads}
        onHideChannel={handleHideChannel}
        onLeaveChannel={handleLeaveChannel}
        onRequestDisband={setDisbandTarget}
        onUnfollowThread={handleUnfollowThread}
      />
    )
  }

  return (
    <div className="space-y-1.5" data-testid="sidebar-slack-sections">
      {/* 聊天（包含多人聊天与已发起的成员私聊；右上角筛选 + 新建） */}
      <section className="min-w-0" data-testid="sidebar-channels-section">
        <div className="sidebar-section-head min-w-0">
          <button
            type="button"
            className="flex h-full min-h-8 min-w-0 flex-1 items-center gap-2 text-left text-[12px] font-bold tracking-wider"
            aria-expanded={!channelsCollapsed}
            onClick={() => toggleSection('chat.section.channels')}
          >
            <span className="min-w-0 flex-1 truncate tracking-normal">{t('sidebar.sectionTitle')}</span>
          </button>
          <ChatCount count={visibleChannels.length} />
          <SidebarFilterMenu
            testId="sidebar-channels-filter"
            title={t('sidebar.filterMenuTitle')}
            grouping={{
              id: 'groupBy',
              label: t('sidebar.groupLabel'),
              value: channelPrefs.groupBy,
              defaultValue: 'none',
              options: [
                { value: 'none', label: t('sidebar.groupNone') },
                { value: 'kind', label: t('sidebar.groupKind') },
                { value: 'updated', label: t('sidebar.groupUpdated') },
              ],
              onChange: (value) => patchChannelPrefs({ groupBy: value }),
            }}
            ordering={{
              id: 'orderBy',
              label: t('sidebar.sortLabel'),
              value: channelPrefs.orderBy,
              defaultValue: 'updated',
              options: [
                { value: 'updated', label: t('sidebar.sortUpdated') },
                { value: 'name', label: t('sidebar.sortName') },
              ],
              onChange: (value) => patchChannelPrefs({ orderBy: value }),
            }}
            shows={[
              {
                id: 'showTime',
                label: t('sidebar.showTime'),
                checked: channelPrefs.showTime,
                onChange: (checked) => patchChannelPrefs({ showTime: checked }),
              },
              {
                id: 'showAvatars',
                label: t('sidebar.showAvatars'),
                checked: channelPrefs.showAvatars,
                onChange: (checked) => patchChannelPrefs({ showAvatars: checked }),
              },
            ]}
            filters={[
              {
                id: 'kind',
                label: t('sidebar.filterKind'),
                value: channelPrefs.kind,
                defaultValue: 'all',
                options: [
                  { value: 'all', label: t('sidebar.filterAll') },
                  { value: 'dm', label: t('sidebar.filterOnlyDm') },
                  { value: 'announcement', label: t('sidebar.filterOnlyAnnouncement') },
                  { value: 'channel', label: t('sidebar.filterOnlyChannel') },
                  { value: 'forum', label: t('sidebar.filterOnlyForum') },
                ],
                onChange: (value) => patchChannelPrefs({ kind: value }),
              },
              {
                id: 'status',
                label: t('sidebar.filterStatus'),
                value: channelPrefs.status,
                defaultValue: 'all',
                options: [
                  { value: 'all', label: t('sidebar.filterAll') },
                  { value: 'unread', label: t('sidebar.filterOnlyUnread') },
                  { value: 'pinned', label: t('sidebar.filterOnlyPinned') },
                ],
                onChange: (value) => patchChannelPrefs({ status: value }),
              },
            ]}
            onResetFilters={resetChannelPrefs}
            action={{
              id: 'mark-all-read',
              label: t('sidebar.markAllRead'),
              disabled: unreadChannels.length === 0,
              onSelect: () => {
                for (const ch of unreadChannels) {
                  void markChannelRead(ch.id)
                }
              },
            }}
          />
          <button
            type="button"
            className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent p-0 text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
            title={t('sidebar.newChannel')}
            aria-label={t('sidebar.newChannel')}
            data-testid="sidebar-create-channel"
            onClick={(event) => {
              event.stopPropagation()
              setCreateOpen(true)
            }}
          >
            <PlusIcon className="size-4 shrink-0" />
          </button>
        </div>

        <SidebarFold open={!channelsCollapsed}>
          {visibleChannels.length > 0 || channelPrefs.groupBy === 'kind' ? (
            <div className="sidebar-section-rows flex min-w-0 flex-col pt-0.5">
              {channelGroups
                ? channelGroups.map((group) => {
                    const collapseKey = `chat.channels.${group.key}`
                    const collapsed = Boolean(collapsedMap[collapseKey])
                    const isTime = group.key.startsWith('time:')
                    return (
                      <div key={group.key} className="min-w-0" data-testid={`sidebar-channels-group-${group.key}`}>
                        <div className="sidebar-group-head">
                          <div
                            role="button"
                            tabIndex={0}
                            className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left text-[14px] font-medium tracking-normal text-inherit outline-none hover:text-(--biu-color-text) focus-visible:ring-1 focus-visible:ring-(--biu-color-border)"
                            title={group.label}
                            aria-expanded={!collapsed}
                            onClick={() => toggleSection(collapseKey)}
                            onKeyDown={(event) => {
                              if (event.key !== 'Enter' && event.key !== ' ') return
                              event.preventDefault()
                              toggleSection(collapseKey)
                            }}
                          >
                            <span className="grid size-6 shrink-0 place-items-center" aria-hidden>
                              <span className="sidebar-rail-icon sidebar-group-fold">
                                <span className="sidebar-group-fold-face">
                                  {isTime ? (
                                    <ClockIcon className="size-4 shrink-0" />
                                  ) : group.key === 'kind:dm' ? (
                                    <UserIcon className="size-4 shrink-0" />
                                  ) : group.key === 'kind:announcement' ? (
                                    <MegaphoneIcon className="size-4 shrink-0" />
                                  ) : group.key === 'kind:forum' ? (
                                    <NewspaperIcon className="size-4 shrink-0" />
                                  ) : (
                                    <HashtagIcon className="size-4 shrink-0" />
                                  )}
                                </span>
                                <span className="sidebar-group-fold-chevron">
                                  <ChevronRightIcon
                                    className={`size-4 shrink-0 opacity-80 sidebar-chevron${collapsed ? '' : ' is-open'}`}
                                  />
                                </span>
                              </span>
                            </span>
                            <span className="sidebar-label min-w-0 flex-1 truncate">{group.label}</span>
                          </div>
                          <ChatCount count={group.rows.length} />
                        </div>
                        {group.rows.length > 0 ? (
                          <SidebarFold open={!collapsed} className="sidebar-session-list min-w-0">
                            {group.rows.map(renderChannelItem)}
                          </SidebarFold>
                        ) : null}
                      </div>
                    )
                  })
                : visibleChannels.map(renderChannelItem)}
            </div>
          ) : null}
        </SidebarFold>
      </section>

      {createDialogNode}

      {disbandTarget ? (
        <DisbandChannelDialog
          target={disbandTarget}
          disbanding={disbanding}
          onClose={() => setDisbandTarget(null)}
          onConfirm={handleDisbandChannel}
        />
      ) : null}
    </div>
  )
})
