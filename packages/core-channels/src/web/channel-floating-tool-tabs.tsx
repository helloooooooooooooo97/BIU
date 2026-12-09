import { useEffect, useMemo, useState } from 'react'
import {
  AtSymbolIcon,
  BookmarkIcon,
  MagnifyingGlassIcon,
  SparklesIcon,
  StarIcon,
} from '@heroicons/react/16/solid'
import { pickPreview } from '@biu/core-pick/web'
import { useLocale, useT } from '@biu/public-i18n/react'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import type {
  ChannelMemberView,
  ChannelMention,
  ChannelMessageView,
  ChannelSavedMessageView,
  ChannelSearchHit,
  ChannelSummary,
} from '../shared/channel-types.ts'
import type { ChannelFloatingSummaryState } from './channel-floating-sidebar.tsx'
import { formatCompactTime } from './channel-floating-shared.tsx'
import { MarkdownBody } from '@biu/core-chat/markdown'
import { CHANNELS_I18N_NS } from './locales/index.ts'

export function ChannelFloatingSearchTab({
  channelPath,
  members,
  messages,
  searchQuery,
  onSearchQueryChange,
  searchSenderId,
  onSearchSenderChange,
  searchHits,
  searching,
  onJumpToMessage,
}: {
  channelPath: string | undefined
  members: ChannelMemberView[]
  messages: ChannelMessageView[]
  searchQuery: string
  onSearchQueryChange?: (q: string) => void
  searchSenderId: string
  onSearchSenderChange?: (senderId: string) => void
  searchHits: ChannelSearchHit[]
  searching: boolean
  onJumpToMessage?: (msgId: string) => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  const locale = useLocale()
  const recentChatMessages = useMemo(() => {
    const filtered = messages.filter((m) => {
      if (m.deletedAt) return false
      if (searchSenderId && m.senderId !== searchSenderId) return false
      return true
    })
    return filtered.slice(-80).reverse()
  }, [messages, searchSenderId])

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 px-2.5 pt-1 pb-2.5" data-testid="channel-search-panel">
      <div className="relative flex items-center">
        <MagnifyingGlassIcon className="pointer-events-none absolute left-2.5 size-3.5 text-(--biu-color-text-subtle)" />
        <input
          type="search"
          value={searchQuery}
          autoFocus
          placeholder={t('search.placeholder')}
          aria-label={t('header.searchAria')}
          data-testid="channel-search-input"
          className="h-8 w-full rounded-[9px] border-0 bg-(--biu-color-bg-muted) pr-2.5 pl-8 text-[12.5px] text-(--biu-color-text) outline-none placeholder:text-(--biu-color-text-subtle) focus:ring-1 focus:ring-(--biu-color-icon-active)"
          onChange={(e) => onSearchQueryChange?.(e.target.value)}
        />
      </div>
      <select
        value={searchSenderId}
        aria-label={t('search.senderFilterAria')}
        data-testid="channel-search-sender"
        className="h-7 w-full rounded-[8px] border-0 bg-(--biu-color-bg-muted)/65 px-2 text-[11.5px] text-(--biu-color-text-muted) outline-none"
        onChange={(e) => onSearchSenderChange?.(e.target.value)}
      >
        <option value="">{t('search.allSenders')}</option>
        {members.map((m) => (
          <option key={`${m.memberType}:${m.memberId}`} value={m.memberId}>
            {m.name}
          </option>
        ))}
      </select>
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
        {!searchQuery.trim() ? (
          recentChatMessages.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-(--biu-color-text-subtle)">
              {t('search.emptyHistory')}
            </div>
          ) : (
            recentChatMessages.map((msg) => {
              const msgText = msg.text || t('common.attachmentMessage')
              return (
                <button
                  key={msg.id}
                  type="button"
                  data-testid={`channel-chat-msg-${msg.id}`}
                  data-biu-kind={msg.senderType === 'agent' || msg.senderType === 'system' ? 'reply' : 'message'}
                  data-biu-id={msg.id}
                  data-biu-label={pickPreview(t('message.pickLabel', { sender: msg.senderName, text: msgText }), 60) || msg.id}
                  data-biu-path={channelPath}
                  data-biu-text={pickPreview(msgText, 200) || undefined}
                  className="flex w-full cursor-pointer flex-col gap-0.5 rounded-[10px] border-0 bg-(--biu-color-bg-muted)/40 px-2.5 py-2 text-left transition-colors hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => onJumpToMessage?.(msg.id)}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px] text-(--biu-color-text-subtle)">
                    <span className="truncate font-medium text-(--biu-color-text)">{msg.senderName}</span>
                    <span className="shrink-0 tabular-nums">{formatCompactTime(msg.createdAt, locale)}</span>
                  </div>
                  <div className="line-clamp-2 text-[12px] leading-relaxed text-(--biu-color-text-muted)">
                    {msgText}
                  </div>
                </button>
              )
            })
          )
        ) : searching ? (
          <div className="py-8 text-center text-[12px] text-(--biu-color-text-subtle)">{t('search.searching')}</div>
        ) : searchHits.length === 0 ? (
          <div className="py-8 text-center text-[12px] text-(--biu-color-text-subtle)">{t('search.noHits')}</div>
        ) : (
          searchHits.map((hit) => {
            const hitText = hit.text || t('common.attachmentMessage')
            return (
              <button
                key={hit.id}
                type="button"
                data-testid={`channel-search-hit-${hit.id}`}
                data-biu-kind={hit.senderType === 'agent' || hit.senderType === 'system' ? 'reply' : 'message'}
                data-biu-id={hit.id}
                data-biu-label={pickPreview(t('message.pickLabel', { sender: hit.senderName, text: hitText }), 60) || hit.id}
                data-biu-path={channelPath}
                data-biu-text={pickPreview(hitText, 200) || undefined}
                className="flex w-full cursor-pointer flex-col gap-0.5 rounded-[10px] border-0 bg-(--biu-color-bg-muted)/40 px-2.5 py-2 text-left transition-colors hover:bg-(--biu-color-bg-popover-hover)"
                onClick={() => onJumpToMessage?.(hit.id)}
              >
                <div className="flex items-center justify-between gap-2 text-[11px] text-(--biu-color-text-subtle)">
                  <span className="truncate font-medium text-(--biu-color-text)">{hit.senderName}</span>
                  <span className="shrink-0 tabular-nums">{formatCompactTime(hit.createdAt, locale)}</span>
                </div>
                <div className="line-clamp-2 text-[12px] leading-relaxed text-(--biu-color-text-muted)">
                  {hit.text}
                </div>
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}

export function ChannelFloatingPinsTab({
  channelPath,
  pinnedMessages,
  onJumpToMessage,
  onUnpinMessage,
}: {
  channelPath: string | undefined
  pinnedMessages: ChannelMessageView[]
  onJumpToMessage?: (msgId: string) => void
  onUnpinMessage?: (msgId: string) => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  return (
    <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-2.5 pt-1 pb-2.5" data-testid="channel-pins-modal">
      {pinnedMessages.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-1.5 py-10 text-center text-[12px] text-(--biu-color-text-subtle)">
          <BookmarkIcon className="size-4 opacity-50" />
          <span>{t('pins.empty')}</span>
        </div>
      ) : (
        pinnedMessages.map((pm) => {
          const pmText = pm.text || t('common.attachmentMessage')
          return (
            <div
              key={pm.id}
              data-biu-kind={pm.senderType === 'agent' || pm.senderType === 'system' ? 'reply' : 'message'}
              data-biu-id={pm.id}
              data-biu-label={pickPreview(t('message.pickLabel', { sender: pm.senderName, text: pmText }), 60) || pm.id}
              data-biu-path={channelPath}
              data-biu-text={pickPreview(pmText, 200) || undefined}
              className="group/card rounded-[10px] bg-(--biu-color-bg-muted)/45 p-2.5 transition-colors hover:bg-(--biu-color-bg-popover-hover)"
            >
              <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-(--biu-color-text-subtle)">
                <span className="truncate font-medium text-(--biu-color-text)">{pm.senderName}</span>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-(--biu-color-text-muted) hover:text-(--biu-color-text)"
                    onClick={() => onJumpToMessage?.(pm.id)}
                  >
                    {t('pins.locate')}
                  </button>
                  <button
                    type="button"
                    className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-(--biu-color-danger) opacity-80 hover:opacity-100"
                    onClick={() => onUnpinMessage?.(pm.id)}
                  >
                    {t('message.menuUnpin')}
                  </button>
                </div>
              </div>
              <button
                type="button"
                className="line-clamp-3 w-full cursor-pointer border-0 bg-transparent p-0 text-left text-[12.5px] leading-relaxed text-(--biu-color-text)"
                onClick={() => onJumpToMessage?.(pm.id)}
              >
                {pmText}
              </button>
            </div>
          )
        })
      )}
    </div>
  )
}

export function ChannelFloatingSavedTab({
  savedMessages,
  onJumpToSavedMessage,
  onUnsaveMessage,
}: {
  savedMessages: ChannelSavedMessageView[]
  onJumpToSavedMessage?: (item: ChannelSavedMessageView) => void
  onUnsaveMessage?: (item: ChannelSavedMessageView) => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  return (
    <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-2.5 pt-1 pb-2.5" data-testid="channel-saved-modal">
      {savedMessages.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-1.5 py-10 text-center text-[12px] text-(--biu-color-text-subtle)">
          <StarIcon className="size-4 opacity-50" />
          <span>{t('saved.empty')}</span>
        </div>
      ) : (
        savedMessages.map((item) => {
          const savedText = item.message.text || t('common.attachmentMessage')
          return (
            <div
              key={item.message.id}
              data-biu-kind={item.message.senderType === 'agent' || item.message.senderType === 'system' ? 'reply' : 'message'}
              data-biu-id={item.message.id}
              data-biu-label={pickPreview(t('message.pickLabel', { sender: item.message.senderName, text: savedText }), 60) || item.message.id}
              data-biu-path={`/channels/${item.channelId}`}
              data-biu-text={pickPreview(savedText, 200) || undefined}
              className="group/card rounded-[10px] bg-(--biu-color-bg-muted)/45 p-2.5 transition-colors hover:bg-(--biu-color-bg-popover-hover)"
            >
              <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-(--biu-color-text-subtle)">
                <span className="truncate">
                  <span className="font-medium text-(--biu-color-text)">{item.message.senderName}</span>
                  <span className="ml-1">· #{item.channelName}</span>
                </span>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-(--biu-color-text-muted) hover:text-(--biu-color-text)"
                    onClick={() => onJumpToSavedMessage?.(item)}
                  >
                    {t('saved.jump')}
                  </button>
                  <button
                    type="button"
                    className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-(--biu-color-danger) opacity-80 hover:opacity-100"
                    onClick={() => onUnsaveMessage?.(item)}
                  >
                    {t('common.remove')}
                  </button>
                </div>
              </div>
              <button
                type="button"
                className="line-clamp-3 w-full cursor-pointer border-0 bg-transparent p-0 text-left text-[12.5px] leading-relaxed text-(--biu-color-text)"
                onClick={() => onJumpToSavedMessage?.(item)}
              >
                {savedText}
              </button>
            </div>
          )
        })
      )}
    </div>
  )
}

export function ChannelFloatingSummaryTab({
  channelId,
  channel,
  channelPath,
  summaryState,
  onSummarize,
  onSaveSummaryAsPage,
}: {
  channelId: string
  channel: ChannelSummary | undefined
  channelPath: string | undefined
  summaryState?: ChannelFloatingSummaryState
  onSummarize?: (unreadOnly?: boolean) => void
  onSaveSummaryAsPage?: () => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  const [summaryUnreadOnly, setSummaryUnreadOnly] = useState(false)
  const [copiedSummary, setCopiedSummary] = useState(false)

  useEffect(() => {
    setSummaryUnreadOnly(false)
  }, [channelId])

  const summaryIsUnread =
    typeof summaryState?.unreadOnly === 'boolean'
      ? summaryState.unreadOnly
      : summaryState?.scopeLabel === t('summary.scopeUnread', undefined, { locale: 'zh-CN' }) ||
        summaryState?.scopeLabel === t('summary.scopeUnread')

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 px-2.5 pt-1 pb-2.5" data-testid="channel-summary-modal">
      <div className="flex items-center justify-between gap-2">
        <div className="inline-flex rounded-[8px] bg-(--biu-color-bg-muted)/70 p-0.5">
          <button
            type="button"
            data-testid="channel-summary-scope-recent"
            disabled={summaryState?.loading}
            className={`h-6 cursor-pointer rounded-[6px] border-0 px-2 text-[11px] transition-colors disabled:opacity-50 ${
              !summaryUnreadOnly
                ? 'bg-(--biu-color-bg-elevated) font-medium text-(--biu-color-text) shadow-xs'
                : 'bg-transparent text-(--biu-color-text-muted) hover:text-(--biu-color-text)'
            }`}
            onClick={() => setSummaryUnreadOnly(false)}
          >
            {t('summary.scopeRecent')}
          </button>
          <button
            type="button"
            data-testid="channel-summary-scope-unread"
            disabled={summaryState?.loading}
            className={`h-6 cursor-pointer rounded-[6px] border-0 px-2 text-[11px] transition-colors disabled:opacity-50 ${
              summaryUnreadOnly
                ? 'bg-(--biu-color-bg-elevated) font-medium text-(--biu-color-text) shadow-xs'
                : 'bg-transparent text-(--biu-color-text-muted) hover:text-(--biu-color-text)'
            }`}
            onClick={() => setSummaryUnreadOnly(true)}
          >
            {t('summary.onlyUnread')}
          </button>
        </div>
        {summaryState?.summary && !summaryState.loading ? (
          <div className="flex items-center gap-1.5">
            {summaryState.messageCount ? (
              <span className="text-[11px] text-(--biu-color-text-subtle) tabular-nums">
                {t('summary.messageCount', { count: summaryState.messageCount })}
              </span>
            ) : null}
            <button
              type="button"
              data-testid="channel-summary-generate"
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[7px] border-0 bg-(--biu-color-bg-muted)/75 px-2 text-[11px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)"
              onClick={() => onSummarize?.(summaryUnreadOnly)}
            >
              <SparklesIcon className="size-3 shrink-0" />
              <span>
                {summaryIsUnread !== summaryUnreadOnly
                  ? summaryUnreadOnly
                    ? t('summary.summarizeUnread')
                    : t('summary.summarizeRecent')
                  : t('summary.regenerate')}
              </span>
            </button>
          </div>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto rounded-[10px] bg-(--biu-color-bg-muted)/40 p-3 text-[12.5px] leading-relaxed">
        {summaryState?.loading ? (
          <div className="flex items-center justify-center gap-1.5 py-8 text-(--biu-color-text-subtle)">
            <SparklesIcon className="size-3.5 animate-pulse" />
            <span>{t('summary.loading')}</span>
          </div>
        ) : summaryState?.error ? (
          <div className="flex flex-col items-center gap-2.5 py-6 text-center">
            <div className="text-[12px] text-(--biu-color-danger)">{summaryState.error}</div>
            <button
              type="button"
              data-testid="channel-summary-generate"
              className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-(--biu-color-bg-elevated) px-3 text-[11.5px] font-medium text-(--biu-color-text) shadow-xs transition-opacity hover:opacity-90"
              onClick={() => onSummarize?.(summaryUnreadOnly)}
            >
              <SparklesIcon className="size-3.5 shrink-0" />
              <span>{t('summary.retry')}</span>
            </button>
          </div>
        ) : summaryState?.summary ? (
          <div
            data-testid="channel-summary-content"
            data-biu-kind="text"
            data-biu-id={`channel-summary:${channelId || 'current'}`}
            data-biu-label={t('summary.pickLabel', { channel: channel?.name || t('common.channel') })}
            data-biu-path={channelPath}
            data-biu-text={pickPreview(summaryState.summary, 240) || undefined}
          >
            <MarkdownBody text={summaryState.summary} />
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center gap-2.5 py-8 text-center">
            <span className="inline-flex size-8 items-center justify-center rounded-full bg-(--biu-color-bg-elevated)/80 text-(--biu-color-text-muted) shadow-xs">
              <SparklesIcon className="size-4" />
            </span>
            <div className="space-y-0.5">
              <div className="text-[12.5px] font-medium text-(--biu-color-text)">
                {t('summary.emptyTitle', {
                  scope: summaryUnreadOnly ? t('summary.scopeUnread') : t('summary.scopeRecent'),
                })}
              </div>
              <div className="text-[11px] text-(--biu-color-text-subtle)">
                {t('summary.emptyDesc')}
              </div>
            </div>
            <button
              type="button"
              data-testid="channel-summary-generate"
              className="mt-0.5 inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-(--biu-color-text) px-3.5 text-[11.5px] font-medium text-(--biu-color-bg) transition-opacity hover:opacity-90"
              onClick={() => onSummarize?.(summaryUnreadOnly)}
            >
              <SparklesIcon className="size-3.5 shrink-0" />
              <span>{t('summary.generate')}</span>
            </button>
          </div>
        )}
      </div>

      {summaryState?.summary && !summaryState.loading ? (
        <div className="flex shrink-0 items-center justify-end gap-1.5">
          <button
            type="button"
            className="inline-flex h-7 cursor-pointer items-center rounded-[8px] border-0 bg-(--biu-color-bg-muted)/70 px-2.5 text-[11.5px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)"
            onClick={() => {
              void navigator.clipboard?.writeText(summaryState.summary)
              setCopiedSummary(true)
              window.setTimeout(() => setCopiedSummary(false), 1400)
            }}
          >
            {copiedSummary ? t('common.copied') : t('summary.copy')}
          </button>
          <button
            type="button"
            data-testid="channel-summary-save-page"
            className="inline-flex h-7 cursor-pointer items-center rounded-[8px] border-0 bg-(--biu-color-text) px-2.5 text-[11.5px] font-medium text-(--biu-color-bg) transition-opacity hover:opacity-90"
            onClick={() => onSaveSummaryAsPage?.()}
          >
            {t('message.menuSaveAsPage')}
          </button>
        </div>
      ) : null}
    </div>
  )
}

export function ChannelFloatingAgentCard({
  agentCard,
  onMentionAndBack,
}: {
  agentCard: ChannelMemberView
  onMentionAndBack: (mention: ChannelMention) => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 pt-1 pb-3" data-testid="channel-agent-card">
      <div className="flex items-center gap-3 rounded-[10px] bg-(--biu-color-bg-muted)/45 p-2.5">
        <span
          className="flex shrink-0 items-center justify-center overflow-visible"
          style={{ width: 36, height: 36 }}
        >
          <SidebarMascot
            size={38}
            sessionId={agentCard.memberId}
            identity={resolveSessionMascot(agentCard.memberId, agentCard.mascot)}
            animate={false}
            className="shrink-0"
            title=""
          />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13.5px] font-semibold text-(--biu-color-text)">
            {agentCard.name}
          </div>
          <div className="truncate text-[11.5px] text-(--biu-color-text-subtle)">
            {t('roster.ownedBy', { owner: agentCard.ownerName || t('common.otherMember') })}
            {agentCard.model ? ` · ${agentCard.model}` : ''}
          </div>
        </div>
      </div>
      {agentCard.systemPrompt ? (
        <div className="rounded-[10px] bg-(--biu-color-bg-muted)/40 p-2.5 text-[12px] leading-relaxed text-(--biu-color-text-muted)">
          {agentCard.systemPrompt}
        </div>
      ) : null}
      <p className="m-0 px-0.5 text-[11.5px] leading-relaxed text-(--biu-color-text-subtle)">
        {t('agentCard.desc', { name: agentCard.name })}
      </p>
      <button
        type="button"
        className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-[9px] border-0 bg-(--biu-color-bg-muted) py-1.5 text-[12px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-popover-hover)"
        onClick={() =>
          onMentionAndBack({ kind: 'agent', id: agentCard.memberId, label: agentCard.name })
        }
      >
        <AtSymbolIcon className="size-3.5" />
        <span>{t('agentCard.mentionBtn', { name: agentCard.name })}</span>
      </button>
    </div>
  )
}
