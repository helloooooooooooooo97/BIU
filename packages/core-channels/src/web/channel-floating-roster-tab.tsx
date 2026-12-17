import { useEffect, useMemo, useState } from 'react'
import {
  AtSymbolIcon,
  BellIcon,
  BellSlashIcon,
  ChatBubbleLeftEllipsisIcon,
  Cog6ToothIcon,
  MagnifyingGlassIcon,
  StarIcon,
  UserPlusIcon,
} from '@heroicons/react/16/solid'
import { useT } from '@biu/public-i18n/react'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import type {
  ChannelMemberView,
  ChannelMention,
  ChannelSummary,
} from '../shared/channel-types.ts'
import {
  ROW_AGENT_PX,
  ROW_HUMAN_PX,
  ROW_SLOT_PX,
  RosterAvatar,
} from './channel-floating-shared.tsx'
import { CHANNELS_I18N_NS } from './locales/index.ts'

export function ChannelFloatingRosterTab({
  channelId,
  channel,
  isDm,
  myAccountId,
  humanMembers,
  agentMembers,
  onlineCount,
  busyAgentIds,
  resolveAvatar,
  isOnline,
  onMention,
  onAgentClick,
  onOpenDm,
  onOpenManage,
  onToggleChannelPinned,
  onToggleChannelMuted,
}: {
  channelId: string
  channel: ChannelSummary | undefined
  isDm: boolean
  myAccountId: string
  humanMembers: ChannelMemberView[]
  agentMembers: ChannelMemberView[]
  onlineCount: number
  busyAgentIds: Set<string>
  resolveAvatar: (accountId?: string, serverAvatar?: string) => string | undefined
  isOnline: (accountId?: string) => boolean
  onMention: (mention: ChannelMention) => void
  onAgentClick: (agentId: string) => void
  onOpenDm: (accountId: string) => void
  onOpenManage: (opts?: { expandAddMember?: boolean; expandAddAgent?: boolean }) => void
  onToggleChannelPinned: () => void
  onToggleChannelMuted: () => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  const [rosterQuery, setRosterQuery] = useState('')

  useEffect(() => {
    setRosterQuery('')
  }, [channelId])

  const filteredHumanMembers = useMemo(() => {
    const q = rosterQuery.trim().toLowerCase()
    if (!q) return humanMembers
    return humanMembers.filter((m) => m.name.toLowerCase().includes(q))
  }, [humanMembers, rosterQuery])

  const filteredAgentMembers = useMemo(() => {
    const q = rosterQuery.trim().toLowerCase()
    if (!q) return agentMembers
    return agentMembers.filter(
      (ag) => ag.name.toLowerCase().includes(q) || (ag.ownerName ?? '').toLowerCase().includes(q),
    )
  }, [agentMembers, rosterQuery])

  return (
    <>
      <div className="flex shrink-0 items-center justify-between px-3.5 py-1">
        <span className="text-[11px] font-medium text-(--biu-color-text-subtle) tabular-nums">
          {t('roster.humanCount', { count: humanMembers.length })}
          {onlineCount > 0 ? t('roster.onlineSuffix', { count: onlineCount }) : ''}
          {agentMembers.length > 0 ? t('roster.agentCountSuffix', { count: agentMembers.length }) : ''}
        </span>
        {!isDm ? (
          <button
            type="button"
            data-testid="channel-floating-add"
            title={t('roster.addTitle')}
            aria-label={t('roster.addTitle')}
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent px-1.5 text-[11px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)"
            onClick={() => onOpenManage({ expandAddMember: true })}
          >
            <UserPlusIcon className="size-3.5 shrink-0" />
            <span>{t('roster.addBtn')}</span>
          </button>
        ) : null}
      </div>

      <div className="shrink-0 px-2.5 pt-0.5 pb-1">
        <div className="relative flex items-center">
          <MagnifyingGlassIcon className="pointer-events-none absolute left-2.5 size-3.5 text-(--biu-color-text-subtle)" />
          <input
            type="search"
            value={rosterQuery}
            placeholder={t('roster.searchPlaceholder')}
            aria-label={t('roster.searchAria')}
            data-testid="channel-roster-search"
            className="h-7 w-full rounded-[8px] border-0 bg-(--biu-color-bg-muted) pr-2.5 pl-8 text-[12px] text-(--biu-color-text) outline-none placeholder:text-(--biu-color-text-subtle) focus:ring-1 focus:ring-(--biu-color-icon-active)"
            onChange={(e) => setRosterQuery(e.target.value)}
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2 py-1">
        {filteredHumanMembers.length === 0 && filteredAgentMembers.length === 0 && rosterQuery.trim() ? (
          <div className="py-8 text-center text-[12px] text-(--biu-color-text-subtle)">
            {t('roster.emptySearch')}
          </div>
        ) : null}

        {filteredHumanMembers.length > 0 ? (
          <div data-testid="channel-roster-humans-section">
            <div className="mb-1 px-2 text-[10.5px] font-medium tracking-wide text-(--biu-color-text-subtle)">
              {t('common.member')}
            </div>
            <div className="space-y-0.5">
              {filteredHumanMembers.map((member) => {
                const online = isOnline(member.memberId)
                const isMe = Boolean(myAccountId) && member.memberId === myAccountId
                return (
                  <div
                    key={`account:${member.memberId}`}
                    data-testid={`channel-roster-member-${member.memberId}`}
                    data-biu-kind="member"
                    data-biu-id={member.memberId}
                    data-biu-label={member.name}
                    data-biu-path={`/workspace-members/${member.memberId}`}
                    className="group/row flex items-center gap-2 rounded-[9px] px-2 py-1.5 transition-colors hover:bg-(--biu-color-bg-popover-hover)"
                  >
                    <span
                      className="relative flex shrink-0 items-center justify-center"
                      style={{ width: ROW_SLOT_PX, height: ROW_SLOT_PX }}
                    >
                      <RosterAvatar
                        avatar={resolveAvatar(member.memberId, member.avatar)}
                        seed={member.memberId}
                        size={ROW_HUMAN_PX}
                      />
                      {online ? (
                        <span
                          className="absolute right-0 bottom-0 size-2 rounded-full bg-emerald-500 ring-[1.5px] ring-(--biu-color-bg-popover)"
                          title={t('common.online')}
                        />
                      ) : null}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-(--biu-color-text)">
                          {member.name}
                        </span>
                        {isMe ? (
                          <span className="shrink-0 text-[10.5px] text-(--biu-color-text-subtle)">{t('common.me')}</span>
                        ) : null}
                        {!isDm && member.role === 'owner' ? (
                          <span className="shrink-0 text-[10.5px] text-(--biu-color-text-subtle)">{t('common.owner')}</span>
                        ) : null}
                      </div>
                      <div className="text-[11px] text-(--biu-color-text-subtle)">
                        {online ? t('common.online') : t('common.offline')}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100">
                      <button
                        type="button"
                        data-testid={`channel-roster-mention-account-${member.memberId}`}
                        title={t('roster.mentionTitle', { name: member.name })}
                        aria-label={t('roster.mentionAria', { name: member.name })}
                        className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-muted) hover:text-(--biu-color-text)"
                        onClick={() => onMention({ kind: 'account', id: member.memberId, label: member.name })}
                      >
                        <AtSymbolIcon className="size-3.5" />
                      </button>
                      {!isDm && !isMe ? (
                        <button
                          type="button"
                          data-testid={`channel-roster-dm-${member.memberId}`}
                          title={t('roster.dmTitle', { name: member.name })}
                          aria-label={t('roster.dmTitle', { name: member.name })}
                          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-muted) hover:text-(--biu-color-text)"
                          onClick={() => onOpenDm(member.memberId)}
                        >
                          <ChatBubbleLeftEllipsisIcon className="size-3.5" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ) : null}

        {filteredAgentMembers.length > 0 ? (
          <div data-testid="channel-roster-agents-section">
            <div className="mb-1 flex items-center justify-between px-2 text-[10.5px] font-medium tracking-wide text-(--biu-color-text-subtle)">
              <span>{t('common.agent')}</span>
              {agentMembers.length > 1 ? (
                <button
                  type="button"
                  className="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-normal text-(--biu-color-text-muted) hover:text-(--biu-color-text)"
                  title={t('roster.mentionEveryoneTitle')}
                  onClick={() => onMention({ kind: 'everyone', id: 'everyone', label: t('mention.everyone') })}
                >
                  @{t('mention.everyone')}
                </button>
              ) : null}
            </div>
            <div className="space-y-0.5">
              {filteredAgentMembers.map((ag) => {
                const busy = busyAgentIds.has(ag.memberId)
                return (
                  <div
                    key={`agent:${ag.memberId}`}
                    data-testid={`channel-roster-agent-${ag.memberId}`}
                    data-biu-kind="session"
                    data-biu-id={ag.memberId}
                    data-biu-path={`/agents/${ag.memberId}`}
                    data-biu-label={ag.name}
                    className="group/row flex items-center gap-2 rounded-[9px] px-2 py-1.5 transition-colors hover:bg-(--biu-color-bg-popover-hover)"
                  >
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 border-0 bg-transparent p-0 text-left"
                      title={
                        ag.isOwn
                          ? t('roster.openOwnAgentTitle', { name: ag.name })
                          : t('roster.viewAgentCardTitle', { name: ag.name })
                      }
                      onClick={() => onAgentClick(ag.memberId)}
                    >
                      <span
                        className="relative flex shrink-0 items-center justify-center overflow-visible"
                        style={{ width: ROW_SLOT_PX, height: ROW_SLOT_PX }}
                      >
                        <SidebarMascot
                          size={ROW_AGENT_PX}
                          sessionId={ag.memberId}
                          identity={resolveSessionMascot(ag.memberId, ag.mascot)}
                          busy={busy}
                          animate={false}
                          className="shrink-0"
                          title=""
                        />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[13px] font-medium text-(--biu-color-text)">
                            {ag.name}
                          </span>
                          {busy ? (
                            <span className="shrink-0 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] leading-none text-emerald-400">
                              {t('roster.agentBusy')}
                            </span>
                          ) : null}
                        </div>
                        <div className="truncate text-[11px] text-(--biu-color-text-subtle)">
                          {ag.ownerName ? t('roster.ownedBy', { owner: ag.ownerName }) : t('common.agent')}
                          {ag.contextMode === 'isolated' ? t('roster.isolatedSuffix') : ''}
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      data-testid={`channel-roster-mention-agent-${ag.memberId}`}
                      title={t('roster.mentionTitle', { name: ag.name })}
                      aria-label={t('roster.mentionAria', { name: ag.name })}
                      className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-muted) opacity-0 transition-opacity hover:bg-(--biu-color-bg-muted) hover:text-(--biu-color-text) group-hover/row:opacity-100 focus-visible:opacity-100"
                      onClick={() => onMention({ kind: 'agent', id: ag.memberId, label: ag.name })}
                    >
                      <AtSymbolIcon className="size-3.5" />
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        ) : null}
      </div>

      {/* 底部极简控制条（无刺眼边框，柔表面底） */}
      <div className="mx-2 mt-1 mb-2 flex shrink-0 items-center justify-between gap-1 rounded-[10px] bg-(--biu-color-bg-muted)/45 px-1.5 py-1">
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            data-testid="channel-floating-pref-pin"
            title={channel?.pinned ? t('roster.unstarChannelTitle') : t('roster.starChannelTitle')}
            className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-[7px] border-0 px-2 text-[11px] transition-colors ${
              channel?.pinned
                ? 'bg-(--biu-color-bg-elevated) font-medium text-(--biu-color-text) shadow-xs'
                : 'bg-transparent text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)'
            }`}
            onClick={onToggleChannelPinned}
          >
            <StarIcon className="size-3" />
            <span>{channel?.pinned ? t('roster.starred') : t('roster.star')}</span>
          </button>
          <button
            type="button"
            data-testid="channel-floating-pref-mute"
            title={channel?.muted ? t('roster.unmuteTitle') : t('roster.muteTitle')}
            className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-[7px] border-0 px-2 text-[11px] transition-colors ${
              channel?.muted
                ? 'bg-(--biu-color-bg-elevated) font-medium text-(--biu-color-text) shadow-xs'
                : 'bg-transparent text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)'
            }`}
            onClick={onToggleChannelMuted}
          >
            {channel?.muted ? <BellSlashIcon className="size-3" /> : <BellIcon className="size-3" />}
            <span>{channel?.muted ? t('roster.muted') : t('roster.mute')}</span>
          </button>
        </div>
        <button
          type="button"
          data-testid="channel-floating-manage"
          title={t('roster.manageTitle')}
          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[7px] border-0 bg-transparent px-2 text-[11px] text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)"
          onClick={() => onOpenManage()}
        >
          <Cog6ToothIcon className="size-3" />
          <span>{t('roster.manageBtn')}</span>
        </button>
      </div>
    </>
  )
}
