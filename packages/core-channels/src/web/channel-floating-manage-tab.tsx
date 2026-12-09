import { useEffect, useMemo, useState } from 'react'
import {
  ArrowRightStartOnRectangleIcon,
  BellIcon,
  BellSlashIcon,
  HashtagIcon,
  LockClosedIcon,
  MegaphoneIcon,
  NewspaperIcon,
  StarIcon,
  TrashIcon,
  UserGroupIcon,
  UserPlusIcon,
} from '@heroicons/react/16/solid'
import { useT } from '@biu/public-i18n/react'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { useSessionViewValue, type bindSessionView } from '@biu/web-session-view'
import {
  channelShareScopeLabel,
  computeChannelShareScope,
  type ChannelAccessMode,
  type ChannelAgentContextMode,
  type ChannelMemberView,
  type ChannelSummary,
  type GroupChannelKind,
} from '../shared/channel-types.ts'
import {
  addMemberAction,
  fetchWorkspaceMemberOptions,
  importManageViewAction,
  readFloatingStubSessions,
  removeMemberAction,
  syncAgentAction,
  toggleAgentContextModeAction,
  type WorkspaceMemberOption,
} from './channel-floating-manage-actions.ts'
import {
  ROW_AGENT_PX,
  ROW_HUMAN_PX,
  ROW_SLOT_PX,
  RosterAvatar,
} from './channel-floating-shared.tsx'
import { ChannelFloatingWebhooksSection } from './channel-floating-webhooks-section.tsx'
import {
  deleteChannel,
  leaveChannel,
  updateChannel,
  updateChannelPreferences,
} from './channel-store.ts'
import { fetchCollectionViews, type SavedCollectionViewOption } from './channel-view-import.ts'
import { CHANNELS_I18N_NS } from './locales/index.ts'

export function ChannelFloatingManageTab({
  channelId,
  channel,
  isDm,
  myAccountId,
  canManageMembers,
  humanMembers,
  agentMembers,
  useSessionView,
  initialAddMemberOpen = false,
  initialAddAgentOpen = false,
  resolveAvatar,
  onLeftChannel,
}: {
  channelId: string
  channel: ChannelSummary
  isDm: boolean
  myAccountId: string
  canManageMembers: boolean
  humanMembers: ChannelMemberView[]
  agentMembers: ChannelMemberView[]
  useSessionView?: ReturnType<typeof bindSessionView>
  initialAddMemberOpen?: boolean
  initialAddAgentOpen?: boolean
  resolveAvatar: (accountId?: string, serverAvatar?: string) => string | undefined
  onLeftChannel?: () => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  const boundSessions = useSessionViewValue(useSessionView, (s) => s.sessions)
  const allSessions = useMemo(
    () => (useSessionView && !useSessionView.source ? readFloatingStubSessions(useSessionView) : boundSessions),
    [boundSessions, useSessionView],
  )

  const [wsMembers, setWsMembers] = useState<WorkspaceMemberOption[]>([])
  const [manageError, setManageError] = useState('')
  const [syncNotice, setSyncNotice] = useState('')
  const [busyAgentId, setBusyAgentId] = useState<string | null>(null)
  const [savingPref, setSavingPref] = useState(false)
  const [confirmDisband, setConfirmDisband] = useState(false)
  const [disbanding, setDisbanding] = useState(false)
  const [addMemberOpen, setAddMemberOpen] = useState(initialAddMemberOpen)
  const [memberSearch, setMemberSearch] = useState('')
  const [addAgentOpen, setAddAgentOpen] = useState(initialAddAgentOpen)
  const [agentSearch, setAgentSearch] = useState('')
  const [memberViews, setMemberViews] = useState<SavedCollectionViewOption[]>([])
  const [agentViews, setAgentViews] = useState<SavedCollectionViewOption[]>([])
  const [importingViewKey, setImportingViewKey] = useState<string | null>(null)

  useEffect(() => {
    if (initialAddMemberOpen) setAddMemberOpen(true)
  }, [initialAddMemberOpen])

  useEffect(() => {
    if (initialAddAgentOpen) setAddAgentOpen(true)
  }, [initialAddAgentOpen])

  useEffect(() => {
    let cancelled = false
    void fetchWorkspaceMemberOptions().then((list) => {
      if (!cancelled) setWsMembers(list)
    })
    if (!isDm) {
      void fetchCollectionViews('/workspace-members').then((list) => {
        if (!cancelled) setMemberViews(list)
      })
    }
    void fetchCollectionViews('/agents').then((list) => {
      if (!cancelled) setAgentViews(list)
    })
    return () => {
      cancelled = true
    }
  }, [channelId, isDm])

  const inHumans = useMemo(() => new Set(humanMembers.map((m) => m.memberId)), [humanMembers])
  const inAgents = useMemo(() => new Set(agentMembers.map((m) => m.memberId)), [agentMembers])
  const addableHumans = useMemo(() => wsMembers.filter((m) => !inHumans.has(m.id)), [inHumans, wsMembers])
  const filteredAddableHumans = useMemo(() => {
    const q = memberSearch.trim().toLowerCase()
    if (!q) return addableHumans
    return addableHumans.filter((m) => m.name.toLowerCase().includes(q))
  }, [addableHumans, memberSearch])

  const myAddableAgents = useMemo(
    () =>
      allSessions.filter(
        (s) =>
          !inAgents.has(s.id) &&
          (!myAccountId || myAccountId === 'local' || !s.createdBy || s.createdBy === myAccountId),
      ),
    [allSessions, inAgents, myAccountId],
  )
  const filteredAddableAgents = useMemo(() => {
    const q = agentSearch.trim().toLowerCase()
    if (!q) return myAddableAgents
    return myAddableAgents.filter((a) => a.title.toLowerCase().includes(q))
  }, [agentSearch, myAddableAgents])

  const isWorkspaceDefault = Boolean(channel.isWorkspaceDefault)
  const canLeaveGroup =
    !isDm && !isWorkspaceDefault && channel.createdBy !== myAccountId && myAccountId !== 'local'
  const canDisbandGroup = !isDm && !isWorkspaceDefault && canManageMembers

  const effectiveScope =
    channel.shareScope ??
    computeChannelShareScope(channel.accessMode, humanMembers.length || channel.memberCount, channel.kind)
  const scopeLabel = channelShareScopeLabel(effectiveScope)
  const canToggleAccess = Boolean(channel.canChangeAccessMode ?? canManageMembers)

  const handleAdd = (type: 'account' | 'agent', id: string) => {
    if (!channelId) return
    setManageError('')
    void addMemberAction(channelId, type, id, setManageError)
  }

  const handleRemove = (type: 'account' | 'agent', id: string) => {
    if (!channelId) return
    setManageError('')
    void removeMemberAction(channelId, type, id, setManageError)
  }

  const handleImportFromView = (type: 'account' | 'agent', view: SavedCollectionViewOption) => {
    if (!channelId || importingViewKey) return
    void importManageViewAction({
      channelId,
      type,
      view,
      onStart: (key) => {
        setImportingViewKey(key)
        setManageError('')
        setSyncNotice('')
      },
      onNotice: setSyncNotice,
      onError: setManageError,
      onFinish: () => setImportingViewKey(null),
    })
  }

  const handleToggleContextMode = (agentId: string, current?: ChannelAgentContextMode) => {
    if (!channelId) return
    void toggleAgentContextModeAction({
      channelId,
      agentId,
      current,
      onStart: () => {
        setManageError('')
        setBusyAgentId(agentId)
      },
      onError: setManageError,
      onFinish: () => setBusyAgentId(null),
    })
  }

  const handleSyncAgent = (agentId: string, agentName: string) => {
    if (!channelId) return
    void syncAgentAction({
      channelId,
      agentId,
      agentName,
      onStart: () => {
        setManageError('')
        setSyncNotice('')
        setBusyAgentId(agentId)
      },
      onNotice: setSyncNotice,
      onError: setManageError,
      onFinish: () => setBusyAgentId(null),
    })
  }

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2.5 pt-1 pb-3" data-testid="channel-manage-panel">
      {manageError ? (
        <div
          className="rounded-[9px] bg-(--biu-color-danger)/12 px-2.5 py-2 text-[11.5px] text-(--biu-color-danger)"
          role="alert"
        >
          {manageError}
        </div>
      ) : null}
      {syncNotice ? (
        <div
          className="rounded-[9px] bg-emerald-500/12 px-2.5 py-2 text-[11.5px] text-emerald-400"
          data-testid="channel-manage-notice"
        >
          {syncNotice}
        </div>
      ) : null}

      {/* 通用访问与可见范围 */}
      {!isDm ? (
        <div className="space-y-1.5 rounded-[10px] bg-(--biu-color-bg-muted)/45 p-2" data-testid="channel-access-panel">
          <div className="flex items-center justify-between px-0.5">
            <span className="text-[11px] font-medium text-(--biu-color-text-subtle)">{t('manage.generalAccess')}</span>
            <span
              className="inline-flex items-center gap-1 rounded-full bg-(--biu-color-bg-elevated) px-2 py-0.5 text-[10.5px] font-medium text-(--biu-color-text)"
              data-testid="channel-share-scope-badge"
            >
              {effectiveScope === 'personal' ? (
                <LockClosedIcon className="size-2.5 shrink-0" />
              ) : effectiveScope === 'shared' ? (
                <UserGroupIcon className="size-2.5 shrink-0" />
              ) : (
                <HashtagIcon className="size-2.5 shrink-0" />
              )}
              <span>{t('manage.shareScopeBadge', { scope: scopeLabel })}</span>
            </span>
          </div>
          {canToggleAccess ? (
            <div className="grid grid-cols-2 gap-1">
              {(
                [
                  { id: 'private', label: t('manage.accessPrivate'), Icon: effectiveScope === 'personal' ? LockClosedIcon : UserGroupIcon },
                  { id: 'workspace', label: t('manage.accessWorkspace'), Icon: HashtagIcon },
                ] as const
              ).map(({ id, label, Icon }) => {
                const active = channel.accessMode === id
                return (
                  <button
                    key={id}
                    type="button"
                    disabled={savingPref}
                    data-testid={`channel-access-btn-${id}`}
                    className={`inline-flex h-7 cursor-pointer items-center justify-center gap-1 rounded-[7px] border-0 px-2 text-[11.5px] font-medium transition-colors disabled:opacity-50 ${
                      active
                        ? 'bg-(--biu-color-bg-elevated) text-(--biu-color-text) shadow-xs'
                        : 'bg-transparent text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)'
                    }`}
                    onClick={() => {
                      if (!channelId || active) return
                      setSavingPref(true)
                      setManageError('')
                      void updateChannel(channelId, { accessMode: id as ChannelAccessMode })
                        .catch((err) => setManageError(err instanceof Error ? err.message : String(err)))
                        .finally(() => setSavingPref(false))
                    }}
                  >
                    <Icon className="size-3 shrink-0" />
                    <span>{label}</span>
                  </button>
                )
              })}
            </div>
          ) : null}
          <div className="px-0.5 text-[10.5px] leading-relaxed text-(--biu-color-text-subtle)">
            {effectiveScope === 'workspace'
              ? t('manage.accessHintWorkspace')
              : effectiveScope === 'personal'
                ? t('manage.accessHintPersonal')
                : t('manage.accessHintShared')}
          </div>
        </div>
      ) : null}

      {/* 频道模式切换 */}
      {!isDm && canManageMembers ? (
        <div className="space-y-1.5 rounded-[10px] bg-(--biu-color-bg-muted)/45 p-2" data-testid="channel-mode-switcher">
          <div className="px-0.5 text-[11px] font-medium text-(--biu-color-text-subtle)">{t('manage.channelMode')}</div>
          <div className="grid grid-cols-3 gap-1">
            {(
              [
                { id: 'channel', label: t('kind.channel'), Icon: HashtagIcon },
                { id: 'announcement', label: t('kind.announcement'), Icon: MegaphoneIcon },
                { id: 'forum', label: t('kind.forum'), Icon: NewspaperIcon },
              ] as const
            ).map(({ id, label, Icon }) => {
              const active = (channel.kind || 'channel') === id
              return (
                <button
                  key={id}
                  type="button"
                  disabled={savingPref}
                  data-testid={`channel-mode-btn-${id}`}
                  className={`inline-flex h-7 cursor-pointer items-center justify-center gap-1 rounded-[7px] border-0 px-2 text-[11.5px] font-medium transition-colors disabled:opacity-50 ${
                    active
                      ? 'bg-(--biu-color-bg-elevated) text-(--biu-color-text) shadow-xs'
                      : 'bg-transparent text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)'
                  }`}
                  onClick={() => {
                    if (!channelId || active) return
                    setSavingPref(true)
                    setManageError('')
                    void updateChannel(channelId, { kind: id as GroupChannelKind })
                      .catch((err) => setManageError(err instanceof Error ? err.message : String(err)))
                      .finally(() => setSavingPref(false))
                  }}
                >
                  <Icon className="size-3 shrink-0" />
                  <span>{label}</span>
                </button>
              )
            })}
          </div>
        </div>
      ) : null}

      {/* 聊天偏好 */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-[10px] bg-(--biu-color-bg-muted)/45 p-2">
        <button
          type="button"
          disabled={savingPref}
          data-testid="channel-pref-pin"
          className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] border-0 px-2.5 text-[11.5px] font-medium transition-colors disabled:opacity-50 ${
            channel.pinned
              ? 'bg-(--biu-color-bg-elevated) text-(--biu-color-text) shadow-xs'
              : 'bg-transparent text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)'
          }`}
          onClick={() => {
            if (!channelId) return
            setSavingPref(true)
            setManageError('')
            void updateChannelPreferences(channelId, { pinned: !channel.pinned })
              .catch((err) => setManageError(err instanceof Error ? err.message : String(err)))
              .finally(() => setSavingPref(false))
          }}
        >
          <StarIcon className="size-3.5" />
          <span>{channel.pinned ? t('manage.starredChannel') : t('manage.starChannel')}</span>
        </button>
        <button
          type="button"
          disabled={savingPref}
          data-testid="channel-pref-mute"
          className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] border-0 px-2.5 text-[11.5px] font-medium transition-colors disabled:opacity-50 ${
            channel.muted
              ? 'bg-(--biu-color-bg-elevated) text-(--biu-color-text) shadow-xs'
              : 'bg-transparent text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)'
          }`}
          onClick={() => {
            if (!channelId) return
            setSavingPref(true)
            setManageError('')
            void updateChannelPreferences(channelId, { muted: !channel.muted })
              .catch((err) => setManageError(err instanceof Error ? err.message : String(err)))
              .finally(() => setSavingPref(false))
          }}
        >
          {channel.muted ? <BellSlashIcon className="size-3.5" /> : <BellIcon className="size-3.5" />}
          <span>{channel.muted ? t('manage.mutedChannel') : t('manage.muteChannel')}</span>
        </button>
        {canLeaveGroup ? (
          <button
            type="button"
            disabled={savingPref}
            data-testid="channel-leave-btn"
            className="ml-auto inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] border-0 bg-(--biu-color-danger)/12 px-2.5 text-[11.5px] font-medium text-(--biu-color-danger) transition-colors hover:bg-(--biu-color-danger)/20 disabled:opacity-50"
            onClick={() => {
              if (!channelId) return
              setSavingPref(true)
              setManageError('')
              void leaveChannel(channelId)
                .then(() => onLeftChannel?.())
                .catch((err) => setManageError(err instanceof Error ? err.message : String(err)))
                .finally(() => setSavingPref(false))
            }}
          >
            <ArrowRightStartOnRectangleIcon className="size-3.5" />
            <span>{t('manage.leaveBtn')}</span>
          </button>
        ) : null}
      </div>

      {/* 群内 Agent 管理 */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between px-1">
          <span className="text-[11px] font-medium text-(--biu-color-text-subtle)">
            {t('manage.agentsHeading', { count: agentMembers.length })}
          </span>
          <button
            type="button"
            data-testid="channel-open-add-agent"
            className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border-0 px-2 text-[11px] font-medium transition-colors ${
              addAgentOpen
                ? 'bg-(--biu-color-bg-muted) text-(--biu-color-text)'
                : 'bg-transparent text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)'
            }`}
            onClick={() => setAddAgentOpen((v) => !v)}
          >
            <UserPlusIcon className="size-3 shrink-0" />
            <span>{addAgentOpen ? t('common.collapse') : t('manage.addAgent')}</span>
          </button>
        </div>
        {addAgentOpen ? (
          <div className="space-y-2 rounded-[10px] bg-(--biu-color-bg-muted)/50 p-2" data-testid="channel-add-agent-panel">
            {agentViews.length > 0 ? (
              <div className="space-y-1" data-testid="channel-import-agent-views">
                <div className="flex items-center justify-between text-[10.5px] text-(--biu-color-text-subtle)">
                  <span>{t('manage.importAgentViewsHeading')}</span>
                  <span>{t('manage.staticSnapshot')}</span>
                </div>
                <div className="flex flex-wrap gap-1">
                  {agentViews.map((v) => {
                    const busyThis = importingViewKey === `agent:${v.id}`
                    const viewLabel = v.name === '全部代理' || v.name === '全部会话' ? t('seedView.allAgents') : v.name
                    return (
                      <button
                        key={v.id}
                        type="button"
                        disabled={importingViewKey !== null}
                        data-testid={`channel-import-agent-view-${v.id}`}
                        title={t('manage.importAgentViewTitle', { name: viewLabel })}
                        className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover) px-2 text-[11px] text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text) disabled:opacity-50"
                        onClick={() => handleImportFromView('agent', v)}
                      >
                        <span className="max-w-[140px] truncate">{busyThis ? t('manage.importing') : viewLabel}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : null}
            {myAddableAgents.length > 0 ? (
              <>
                <input
                  type="text"
                  value={agentSearch}
                  onChange={(e) => setAgentSearch(e.target.value)}
                  placeholder={t('manage.searchMyAgentsPlaceholder')}
                  data-testid="channel-add-agent-search"
                  className="h-7 w-full rounded-[7px] border-0 bg-(--biu-color-bg-popover) px-2 text-[11.5px] text-(--biu-color-text) outline-none placeholder:text-(--biu-color-text-subtle)"
                />
                {filteredAddableAgents.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {filteredAddableAgents.slice(0, 20).map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        data-testid={`channel-add-agent-${a.id}`}
                        className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[7px] border-0 bg-(--biu-color-bg-elevated) px-2 text-[11.5px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-popover-hover)"
                        onClick={() => handleAdd('agent', a.id)}
                      >
                        <SidebarMascot
                          size={18}
                          sessionId={a.id}
                          identity={resolveSessionMascot(a.id, a.mascot)}
                          animate={false}
                          title=""
                        />
                        <span>{a.title}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="text-[11px] text-(--biu-color-text-subtle)">{t('manage.noMatchingAgents')}</div>
                )}
              </>
            ) : (
              <div className="text-[11px] leading-relaxed text-(--biu-color-text-subtle)">
                {t('manage.allMyAgentsAdded')}
              </div>
            )}
          </div>
        ) : null}
        {agentMembers.length === 0 ? (
          <div className="px-1 text-[11.5px] text-(--biu-color-text-subtle)">{t('manage.noAgentsInChannel')}</div>
        ) : (
          <div className="space-y-1">
            {agentMembers.map((a) => {
              const mode: ChannelAgentContextMode = a.contextMode === 'isolated' ? 'isolated' : 'summary'
              const isBusy = busyAgentId === a.memberId
              return (
                <div key={a.memberId} className="rounded-[10px] bg-(--biu-color-bg-muted)/40 px-2.5 py-2">
                  <div className="flex items-center gap-2">
                    <span
                      className="flex shrink-0 items-center justify-center overflow-visible"
                      style={{ width: ROW_SLOT_PX, height: ROW_SLOT_PX }}
                    >
                      <SidebarMascot
                        size={ROW_AGENT_PX}
                        sessionId={a.memberId}
                        identity={resolveSessionMascot(a.memberId, a.mascot)}
                        animate={false}
                        className="shrink-0"
                        title=""
                      />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[12.5px] font-medium text-(--biu-color-text)">{a.name}</div>
                      <div className="text-[11px] text-(--biu-color-text-subtle)">
                        {t('roster.ownedBy', { owner: a.ownerName || t('common.otherMember') })}
                      </div>
                    </div>
                    {a.isOwn || canManageMembers ? (
                      <button
                        type="button"
                        className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-(--biu-color-danger) opacity-85 hover:opacity-100"
                        onClick={() => handleRemove('agent', a.memberId)}
                      >
                        {t('manage.removeAgent')}
                      </button>
                    ) : null}
                  </div>
                  {a.isOwn ? (
                    <div className="mt-1.5 flex items-center gap-1.5 pl-9">
                      <button
                        type="button"
                        disabled={isBusy}
                        data-testid={`agent-context-mode-${a.memberId}`}
                        className="cursor-pointer rounded-[6px] border-0 bg-(--biu-color-bg-elevated) px-2 py-0.5 text-[11px] text-(--biu-color-text-muted) transition-colors hover:text-(--biu-color-text) disabled:opacity-50"
                        title={
                          mode === 'summary'
                            ? t('manage.contextSummaryTitle')
                            : t('manage.contextIsolatedTitle')
                        }
                        onClick={() => handleToggleContextMode(a.memberId, mode)}
                      >
                        {mode === 'summary' ? t('manage.contextSummaryLabel') : t('manage.contextIsolatedLabel')}
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        data-testid={`agent-sync-channel-${a.memberId}`}
                        className="cursor-pointer border-0 bg-transparent px-1 py-0.5 text-[11px] text-(--biu-color-text-muted) hover:text-(--biu-color-text) hover:underline disabled:opacity-50"
                        onClick={() => handleSyncAgent(a.memberId, a.name)}
                      >
                        {t('manage.syncTo1v1')}
                      </button>
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* 人类成员管理 */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between px-1">
          <span className="text-[11px] font-medium text-(--biu-color-text-subtle)">
            {t('manage.membersHeading', { count: humanMembers.length })}
          </span>
          {!isDm ? (
            <button
              type="button"
              data-testid="channel-open-add-member"
              className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border-0 px-2 text-[11px] font-medium transition-colors ${
                addMemberOpen
                  ? 'bg-(--biu-color-bg-muted) text-(--biu-color-text)'
                  : 'bg-transparent text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)'
              }`}
              onClick={() => setAddMemberOpen((v) => !v)}
            >
              <UserPlusIcon className="size-3 shrink-0" />
              <span>{addMemberOpen ? t('common.collapse') : t('manage.addMember')}</span>
            </button>
          ) : null}
        </div>
        {!isDm && addMemberOpen ? (
          <div className="space-y-2 rounded-[10px] bg-(--biu-color-bg-muted)/50 p-2" data-testid="channel-add-member-panel">
            {memberViews.length > 0 ? (
              <div className="space-y-1" data-testid="channel-import-member-views">
                <div className="flex items-center justify-between text-[10.5px] text-(--biu-color-text-subtle)">
                  <span>{t('manage.importMemberViewsHeading')}</span>
                  <span>{t('manage.staticSnapshot')}</span>
                </div>
                <div className="flex flex-wrap gap-1">
                  {memberViews.map((v) => {
                    const busyThis = importingViewKey === `account:${v.id}`
                    const viewLabel =
                      v.name === '空间成员'
                        ? t('seedView.member')
                        : v.name === '外部成员'
                          ? t('seedView.external')
                          : v.name === '临时访客'
                            ? t('seedView.guest')
                            : v.name
                    return (
                      <button
                        key={v.id}
                        type="button"
                        disabled={importingViewKey !== null}
                        data-testid={`channel-import-member-view-${v.id}`}
                        title={t('manage.importMemberViewTitle', { name: viewLabel })}
                        className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover) px-2 text-[11px] text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text) disabled:opacity-50"
                        onClick={() => handleImportFromView('account', v)}
                      >
                        <span className="max-w-[140px] truncate">{busyThis ? t('manage.importing') : viewLabel}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : null}
            {addableHumans.length > 0 ? (
              <>
                <input
                  type="text"
                  value={memberSearch}
                  onChange={(e) => setMemberSearch(e.target.value)}
                  placeholder={t('manage.searchWsMembersPlaceholder')}
                  data-testid="channel-add-member-search"
                  className="h-7 w-full rounded-[7px] border-0 bg-(--biu-color-bg-popover) px-2 text-[11.5px] text-(--biu-color-text) outline-none placeholder:text-(--biu-color-text-subtle)"
                />
                {filteredAddableHumans.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {filteredAddableHumans.map((h) => (
                      <button
                        key={h.id}
                        type="button"
                        data-testid={`channel-add-member-${h.id}`}
                        className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[7px] border-0 bg-(--biu-color-bg-elevated) px-2 text-[11.5px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-popover-hover)"
                        onClick={() => handleAdd('account', h.id)}
                      >
                        <RosterAvatar avatar={resolveAvatar(h.id, h.avatar)} seed={h.id} size={16} />
                        <span>{h.name}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="text-[11px] text-(--biu-color-text-subtle)">{t('manage.noMatchingWsMembers')}</div>
                )}
              </>
            ) : (
              <div className="text-[11px] leading-relaxed text-(--biu-color-text-subtle)">
                {t('manage.allWsMembersAdded')}
              </div>
            )}
          </div>
        ) : null}
        <div className="space-y-1">
          {humanMembers.map((h) => (
            <div key={h.memberId} className="flex items-center gap-2 rounded-[10px] bg-(--biu-color-bg-muted)/40 px-2.5 py-1.5">
              <span
                className="flex shrink-0 items-center justify-center"
                style={{ width: ROW_SLOT_PX, height: ROW_SLOT_PX }}
              >
                <RosterAvatar avatar={resolveAvatar(h.memberId, h.avatar)} seed={h.memberId} size={ROW_HUMAN_PX} />
              </span>
              <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-(--biu-color-text)">
                {h.name}
              </span>
              {h.role === 'owner' ? (
                <span className="shrink-0 text-[11px] text-(--biu-color-text-subtle)">{t('common.owner')}</span>
              ) : canManageMembers ? (
                <button
                  type="button"
                  className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-(--biu-color-danger) opacity-85 hover:opacity-100"
                  onClick={() => handleRemove('account', h.memberId)}
                >
                  {t('common.remove')}
                </button>
              ) : null}
            </div>
          ))}
        </div>
        {isDm ? (
          <div className="px-1 text-[11px] text-(--biu-color-text-subtle)">
            {t('manage.dmNoThirdMember')}
          </div>
        ) : null}
      </div>

      {/* Webhook 消息源管理 */}
      {!isDm ? (
        <ChannelFloatingWebhooksSection
          channelId={channelId}
          agentMembers={agentMembers}
          onError={setManageError}
          onNotice={setSyncNotice}
        />
      ) : null}

      {/* 危险操作区：仅群主/管理员可二次确认解散群聊 */}
      {canDisbandGroup ? (
        <div className="pt-1">
          {!confirmDisband ? (
            <button
              type="button"
              data-testid="channel-disband-btn"
              className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border-0 bg-(--biu-color-danger)/10 py-2 text-[12px] font-medium text-(--biu-color-danger) transition-colors hover:bg-(--biu-color-danger)/18"
              onClick={() => setConfirmDisband(true)}
            >
              <TrashIcon className="size-3.5" />
              <span>{t('manage.disbandBtn')}</span>
            </button>
          ) : (
            <div
              className="space-y-2 rounded-[10px] bg-(--biu-color-danger)/12 p-2.5"
              data-testid="channel-disband-confirm-box"
            >
              <div className="text-[11.5px] leading-relaxed text-(--biu-color-text)">
                {t('manage.disbandConfirm', { name: channel.name })}
              </div>
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  disabled={disbanding}
                  className="h-7 cursor-pointer rounded-[7px] border-0 bg-(--biu-color-bg-elevated) px-2.5 text-[11.5px] text-(--biu-color-text-muted)"
                  onClick={() => setConfirmDisband(false)}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  disabled={disbanding}
                  data-testid="channel-disband-confirm-btn"
                  className="h-7 cursor-pointer rounded-[7px] border-0 bg-(--biu-color-danger) px-2.5 text-[11.5px] font-medium text-white disabled:opacity-50"
                  onClick={() => {
                    if (!channelId) return
                    setDisbanding(true)
                    setManageError('')
                    void deleteChannel(channelId)
                      .then(() => onLeftChannel?.())
                      .catch((err) => {
                        setManageError(err instanceof Error ? err.message : String(err))
                        setDisbanding(false)
                      })
                  }}
                >
                  {disbanding ? t('manage.disbanding') : t('manage.disbandConfirmBtn')}
                </button>
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
