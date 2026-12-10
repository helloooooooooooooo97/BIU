import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  HashtagIcon,
  LockClosedIcon,
  MagnifyingGlassIcon,
  MegaphoneIcon,
  NewspaperIcon,
  UserGroupIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { Button } from '@biu/biu-ui'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { useT } from '@biu/public-i18n/react'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { useSessionViewValue, type bindSessionView } from '@biu/web-session-view'
import {
  buildDefaultChannelName,
  type ChannelAccessMode,
  type ChannelAgentContextMode,
  type GroupChannelKind,
} from '../shared/channel-types.ts'
import {
  importCreateChannelViewAction,
  readSessionViewStubSessions,
  submitCreateChannelAction,
  type WorkspaceMemberRow,
} from './channel-sidebar-actions.ts'
import { fetchCollectionViews, type SavedCollectionViewOption } from './channel-view-import.ts'
import { CHANNELS_I18N_NS } from './locales/index.ts'

export type CreateChannelDialogProps = {
  members: WorkspaceMemberRow[]
  myAccountId: string
  selfName: string
  useSessionView?: ReturnType<typeof bindSessionView>
  onClose: () => void
  onCreated: (channelId: string) => void
}

export function CreateChannelDialog({
  members,
  myAccountId,
  selfName,
  useSessionView,
  onClose,
  onCreated,
}: CreateChannelDialogProps) {
  const t = useT(CHANNELS_I18N_NS)
  const boundSessions = useSessionViewValue(useSessionView?.source, (s) => s.sessions)
  const allSessions = useMemo(
    () => (useSessionView && !useSessionView.source ? readSessionViewStubSessions(useSessionView) : boundSessions),
    [boundSessions, useSessionView],
  )
  const myAgents = useMemo(
    () => allSessions.filter((s) => !myAccountId || !s.createdBy || s.createdBy === myAccountId),
    [allSessions, myAccountId],
  )
  const [channelKind, setChannelKind] = useState<GroupChannelKind>('channel')
  const [customName, setCustomName] = useState('')
  const [search, setSearch] = useState('')
  const [accessMode, setAccessMode] = useState<ChannelAccessMode>('private')
  const [agentContextMode, setAgentContextMode] = useState<ChannelAgentContextMode>('summary')
  const [pickedMembers, setPickedMembers] = useState<string[]>([])
  const [pickedAgents, setPickedAgents] = useState<string[]>([])
  const [memberViews, setMemberViews] = useState<SavedCollectionViewOption[]>([])
  const [agentViews, setAgentViews] = useState<SavedCollectionViewOption[]>([])
  const [importingViewKey, setImportingViewKey] = useState<string | null>(null)
  const [viewImportNotice, setViewImportNotice] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    if (members.length > 0) {
      void fetchCollectionViews('/workspace-members').then((list) => {
        if (!cancelled) setMemberViews(list)
      })
    }
    if (myAgents.length > 0) {
      void fetchCollectionViews('/agents').then((list) => {
        if (!cancelled) setAgentViews(list)
      })
    }
    return () => {
      cancelled = true
    }
  }, [members.length, myAgents.length])

  const handleImportFromView = (type: 'account' | 'agent', view: SavedCollectionViewOption) => {
    if (importingViewKey) return
    void importCreateChannelViewAction({
      type,
      view,
      members,
      myAccountId,
      myAgentIds: myAgents.map((a) => a.id),
      pickedMembers,
      pickedAgents,
      onStart: (key) => {
        setImportingViewKey(key)
        setError('')
        setViewImportNotice('')
      },
      onPickMembers: (newlyPicked) => setPickedMembers((prev) => [...prev, ...newlyPicked]),
      onPickAgents: (newlyPicked) => setPickedAgents((prev) => [...prev, ...newlyPicked]),
      onNotice: setViewImportNotice,
      onError: setError,
      onFinish: () => setImportingViewKey(null),
    })
  }

  const toggleItem = (list: string[], setList: (next: string[]) => void, id: string) => {
    setList(list.includes(id) ? list.filter((x) => x !== id) : [...list, id])
  }

  const needle = search.trim().toLowerCase()
  const filteredMembers = useMemo(() => {
    if (!needle) return members
    return members.filter(
      (m) => m.name.toLowerCase().includes(needle) || (m.email?.toLowerCase().includes(needle) ?? false),
    )
  }, [members, needle])

  const filteredAgents = useMemo(() => {
    return !needle
      ? myAgents.slice(0, 50)
      : myAgents.filter((a) => a.title.toLowerCase().includes(needle))
  }, [myAgents, needle])

  const defaultName = useMemo(() => {
    const pickedHumanNames = pickedMembers
      .map((id) => members.find((m) => m.id === id)?.name ?? '')
      .filter(Boolean)
    const pickedAgentNames = pickedAgents
      .map((id) => myAgents.find((a) => a.id === id)?.title ?? '')
      .filter(Boolean)
    if (pickedHumanNames.length === 0 && pickedAgentNames.length === 0) {
      if (channelKind === 'announcement') return t('defaultName.announcement')
      if (channelKind === 'forum') return t('defaultName.forum')
    }
    const humanNames = selfName ? [selfName, ...pickedHumanNames] : pickedHumanNames
    return buildDefaultChannelName(humanNames, pickedAgentNames)
  }, [channelKind, members, myAgents, pickedAgents, pickedMembers, selfName, t])

  const hasSelection = pickedMembers.length + pickedAgents.length > 0
  const effectiveName = customName.trim() || defaultName
  const canCreate = channelKind !== 'channel' || hasSelection

  const submit = () => {
    if (!canCreate || submitting) return
    void submitCreateChannelAction({
      name: effectiveName,
      kind: channelKind,
      accessMode,
      memberAccountIds: pickedMembers,
      agentIds: pickedAgents,
      agentContextMode,
      onStart: () => {
        setSubmitting(true)
        setError('')
      },
      onCreated,
      onError: setError,
      onFinish: () => setSubmitting(false),
    })
  }

  return createPortal(
    <div
      className="biu-float-overlay"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={t('createDialog.title')}
      data-testid="create-channel-dialog"
    >
      <div
        className="biu-float flex-col w-[min(480px,calc(100vw-32px))] max-h-[min(84vh,680px)] rounded-(--biu-radius-xl) bg-(--biu-color-bg) shadow-(--biu-shadow-lg)"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="biu-float-head px-4 py-3">
          <h2 className="biu-float-title scfg-title">{t('createDialog.title')}</h2>
          <button
            type="button"
            className="biu-float-close"
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={onClose}
          >
            <XMarkIcon className="size-4 shrink-0" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4">
          {error ? (
            <div className="scfg-error" role="alert">
              {error}
            </div>
          ) : null}
          {viewImportNotice ? (
            <div
              className="mb-2 rounded-[9px] bg-emerald-500/12 px-2.5 py-1.5 text-[12px] text-emerald-400"
              data-testid="create-channel-view-import-notice"
            >
              {viewImportNotice}
            </div>
          ) : null}

          <div className="scfg-sections">
            <div className="scfg-section">
              <div className="flex gap-1.5" role="radiogroup" aria-label={t('manage.channelMode')}>
                <Button
                  variant={channelKind === 'channel' ? 'default' : 'secondary'}
                  className="h-8 flex-1 text-[12px]"
                  data-testid="create-channel-kind-channel"
                  onClick={() => setChannelKind('channel')}
                >
                  <HashtagIcon className="size-3.5" />
                  <span>{t('kind.groupChat')}</span>
                </Button>
                <Button
                  variant={channelKind === 'announcement' ? 'default' : 'secondary'}
                  className="h-8 flex-1 text-[12px]"
                  data-testid="create-channel-kind-announcement"
                  onClick={() => setChannelKind('announcement')}
                >
                  <MegaphoneIcon className="size-3.5" />
                  <span>{t('kind.announcement')}</span>
                </Button>
                <Button
                  variant={channelKind === 'forum' ? 'default' : 'secondary'}
                  className="h-8 flex-1 text-[12px]"
                  data-testid="create-channel-kind-forum"
                  onClick={() => setChannelKind('forum')}
                >
                  <NewspaperIcon className="size-3.5" />
                  <span>{t('kind.forum')}</span>
                </Button>
              </div>
              <span className="scfg-hint">
                {channelKind === 'announcement'
                  ? t('createDialog.hintAnnouncement')
                  : channelKind === 'forum'
                    ? t('createDialog.hintForum')
                    : t('createDialog.hintChannel')}
              </span>

              {channelKind !== 'channel' ? (
                <input
                  type="text"
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder={
                    channelKind === 'announcement'
                      ? t('createDialog.namePlaceholderAnnouncement')
                      : t('createDialog.namePlaceholderForum')
                  }
                  data-testid="create-channel-name"
                  className="scfg-input"
                  maxLength={80}
                />
              ) : null}

              <div className="relative flex items-center">
                <MagnifyingGlassIcon
                  className="pointer-events-none absolute left-2.5 size-4 text-(--biu-color-icon)"
                  aria-hidden
                />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t('createDialog.searchPlaceholder')}
                  autoFocus
                  data-testid="create-channel-search"
                  className="scfg-input !pl-8 !pr-8"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && search) {
                      e.stopPropagation()
                      setSearch('')
                    }
                  }}
                />
                {search ? (
                  <button
                    type="button"
                    className="absolute right-2 grid size-5 cursor-pointer place-items-center rounded border-0 bg-transparent p-0 text-(--biu-color-text-subtle) hover:text-(--biu-color-text)"
                    aria-label={t('createDialog.clearSearchAria')}
                    onClick={() => setSearch('')}
                  >
                    <XMarkIcon className="size-3.5" />
                  </button>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <div className="flex gap-2">
                  <Button
                    variant={accessMode === 'private' ? 'default' : 'secondary'}
                    className="h-8 flex-1 text-[12px]"
                    data-testid="create-channel-access-private"
                    onClick={() => setAccessMode('private')}
                  >
                    {pickedMembers.length === 0 ? (
                      <LockClosedIcon className="size-3.5" />
                    ) : (
                      <UserGroupIcon className="size-3.5" />
                    )}
                    <span>{t('manage.accessPrivate')}</span>
                  </Button>
                  <Button
                    variant={accessMode === 'workspace' ? 'default' : 'secondary'}
                    className="h-8 flex-1 text-[12px]"
                    data-testid="create-channel-access-workspace"
                    onClick={() => setAccessMode('workspace')}
                  >
                    <HashtagIcon className="size-3.5" />
                    <span>{t('manage.accessWorkspace')}</span>
                  </Button>
                </div>
                <span className="scfg-hint" data-testid="create-channel-scope-hint">
                  {accessMode === 'workspace'
                    ? t('createDialog.scopeHintWorkspace')
                    : pickedMembers.length === 0
                      ? t('createDialog.scopeHintPersonal')
                      : t('createDialog.scopeHintShared', { count: pickedMembers.length })}
                </span>
              </div>
            </div>

            {members.length > 0 ? (
              <div className="scfg-section">
                <div className="scfg-tools-head">
                  <span className="scfg-label">{t('createDialog.inviteMembers')}</span>
                  <span className="scfg-hint">{t('createDialog.selectedMembersCount', { count: pickedMembers.length })}</span>
                </div>
                {memberViews.length > 0 ? (
                  <div className="mb-1.5 flex flex-wrap items-center gap-1" data-testid="create-import-member-views">
                    <span className="text-[11px] text-(--biu-color-text-subtle)">{t('createDialog.importMemberViewsLabel')}</span>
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
                          data-testid={`create-import-member-view-${v.id}`}
                          title={t('createDialog.importMemberViewTitle', { name: viewLabel })}
                          className="inline-flex h-6 cursor-pointer items-center rounded-[6px] border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-2 text-[11px] text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text) disabled:opacity-50"
                          onClick={() => handleImportFromView('account', v)}
                        >
                          <span className="max-w-[140px] truncate">{busyThis ? t('manage.importing') : viewLabel}</span>
                        </button>
                      )
                    })}
                  </div>
                ) : null}
                {filteredMembers.length === 0 ? (
                  <div className="scfg-hint">{t('createDialog.noMatchingMembers')}</div>
                ) : (
                  <ul className="scfg-tools-list max-h-36 overflow-y-auto">
                    {filteredMembers.map((m) => (
                      <li key={m.id} className="scfg-tool-row is-active">
                        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                          <input
                            type="checkbox"
                            className="scfg-tool-check"
                            checked={pickedMembers.includes(m.id)}
                            onChange={() => toggleItem(pickedMembers, setPickedMembers, m.id)}
                          />
                          {m.avatar ? (
                            <img src={m.avatar} alt="" className="size-4.5 shrink-0 rounded-full object-cover" />
                          ) : (
                            <AiAvatar seed={m.id} size={18} className="shrink-0 rounded-full" />
                          )}
                          <span className="scfg-tool-name !font-sans">{m.name}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}

            {myAgents.length > 0 ? (
              <div className="scfg-section">
                <div className="scfg-tools-head">
                  <span className="scfg-label">{t('createDialog.addMyAgents')}</span>
                  <span className="scfg-hint">{t('createDialog.selectedAgentsHint', { count: pickedAgents.length })}</span>
                </div>
                {agentViews.length > 0 ? (
                  <div className="mb-1.5 flex flex-wrap items-center gap-1" data-testid="create-import-agent-views">
                    <span className="text-[11px] text-(--biu-color-text-subtle)">{t('createDialog.importAgentViewsLabel')}</span>
                    {agentViews.map((v) => {
                      const busyThis = importingViewKey === `agent:${v.id}`
                      const viewLabel = v.name === '全部代理' || v.name === '全部会话' ? t('seedView.allAgents') : v.name
                      return (
                        <button
                          key={v.id}
                          type="button"
                          disabled={importingViewKey !== null}
                          data-testid={`create-import-agent-view-${v.id}`}
                          title={t('createDialog.importAgentViewTitle', { name: viewLabel })}
                          className="inline-flex h-6 cursor-pointer items-center rounded-[6px] border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-2 text-[11px] text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text) disabled:opacity-50"
                          onClick={() => handleImportFromView('agent', v)}
                        >
                          <span className="max-w-[140px] truncate">{busyThis ? t('manage.importing') : viewLabel}</span>
                        </button>
                      )
                    })}
                  </div>
                ) : null}
                {filteredAgents.length === 0 ? (
                  <div className="scfg-hint">{t('createDialog.noMatchingAgents')}</div>
                ) : (
                  <ul className="scfg-tools-list max-h-44 overflow-y-auto">
                    {filteredAgents.map((agent) => (
                      <li key={agent.id} className="scfg-tool-row is-active">
                        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                          <input
                            type="checkbox"
                            className="scfg-tool-check"
                            checked={pickedAgents.includes(agent.id)}
                            onChange={() => toggleItem(pickedAgents, setPickedAgents, agent.id)}
                          />
                          <SidebarMascot
                            size={18}
                            sessionId={agent.id}
                            identity={resolveSessionMascot(agent.id, agent.mascot)}
                            animate={false}
                            title=""
                          />
                          <span className="scfg-tool-name !font-sans">{agent.title}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                )}
                {pickedAgents.length > 0 ? (
                  <div className="scfg-field mt-2" data-testid="create-channel-agent-context-mode">
                    <div className="flex gap-2">
                      <Button
                        variant={agentContextMode === 'summary' ? 'default' : 'secondary'}
                        className="h-7 flex-1 text-[12px]"
                        data-testid="create-context-mode-summary"
                        onClick={() => setAgentContextMode('summary')}
                      >
                        {t('createDialog.contextSummaryBtn')}
                      </Button>
                      <Button
                        variant={agentContextMode === 'isolated' ? 'default' : 'secondary'}
                        className="h-7 flex-1 text-[12px]"
                        data-testid="create-context-mode-isolated"
                        onClick={() => setAgentContextMode('isolated')}
                      >
                        {t('manage.contextIsolatedLabel')}
                      </Button>
                    </div>
                    <span className="scfg-hint">
                      {agentContextMode === 'summary'
                        ? t('createDialog.contextSummaryHint')
                        : t('createDialog.contextIsolatedHint')}
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex flex-none items-center justify-between gap-3 border-t border-(--biu-color-border) px-4 py-3">
          <span
            className="scfg-hint min-w-0 truncate"
            data-testid="create-channel-default-name"
            title={canCreate ? t('createDialog.defaultNameLabel', { name: effectiveName }) : undefined}
          >
            {canCreate
              ? customName.trim()
                ? t('createDialog.customNameLabel', { name: effectiveName })
                : t('createDialog.defaultNameLabel', { name: effectiveName })
              : t('createDialog.selectHint')}
          </span>
          <div className="flex shrink-0 gap-2">
            <Button variant="secondary" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button
              data-testid="create-channel-submit"
              disabled={!canCreate || submitting}
              onClick={submit}
            >
              {submitting
                ? t('createDialog.creating')
                : channelKind === 'announcement'
                  ? t('createDialog.createAnnouncement')
                  : channelKind === 'forum'
                    ? t('createDialog.createForum')
                    : t('createDialog.createChannel')}
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}

export function DisbandChannelDialog({
  target,
  disbanding,
  onClose,
  onConfirm,
}: {
  target: { id: string; name: string }
  disbanding: boolean
  onClose: () => void
  onConfirm: () => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      className="biu-float-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('createDialog.disbandAria')}
      data-testid="sidebar-disband-confirm-dialog"
      onClick={() => {
        if (!disbanding) onClose()
      }}
    >
      <div className="biu-float w-[min(400px,92vw)]" onClick={(e) => e.stopPropagation()}>
        <div className="biu-float-head">
          <h2 className="biu-float-title">{t('manage.disbandBtn')}</h2>
          <button
            type="button"
            className="biu-float-close"
            title={t('common.close')}
            aria-label={t('common.close')}
            disabled={disbanding}
            onClick={onClose}
          >
            <XMarkIcon className="size-4 shrink-0" />
          </button>
        </div>
        <div className="px-4 py-3 text-[13px] leading-relaxed text-(--biu-color-text-muted)">
          {t('createDialog.disbandDescPrefix')}
          <span className="font-medium text-(--biu-color-text)">{target.name}</span>
          {t('createDialog.disbandDescSuffix')}
        </div>
        <div className="flex items-center justify-end gap-2 px-4 pb-4">
          <Button
            variant="secondary"
            className="h-8 px-3 text-[12.5px]"
            disabled={disbanding}
            onClick={onClose}
          >
            {t('common.cancel')}
          </Button>
          <Button
            variant="destructive"
            className="h-8 px-3 text-[12.5px]"
            disabled={disbanding}
            data-testid="sidebar-disband-confirm-btn"
            onClick={onConfirm}
          >
            {disbanding ? t('manage.disbanding') : t('manage.disbandConfirmBtn')}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
