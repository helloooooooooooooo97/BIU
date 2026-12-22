import {
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  ClockIcon,
  StopCircleIcon,
  UserIcon,
  XCircleIcon,
} from '@heroicons/react/16/solid'
import { isCancelledTurnEndReason } from '@biu/types/session'
import type { ChatNode, SessionListItem } from '@biu/web-session-view'
import { resolveSessionMascot, StaticMascotMark } from '@biu/public-mascot'
import { useLocale, useT } from '@biu/public-i18n/react'
import type { Locale } from '@biu/public-i18n'
import { turnBarHasMeta, turnBarStats } from '../live-hud.ts'
import { TurnStatsMeta } from '../live-hud.tsx'
import { CHAT_I18N_NS } from '../locales/index.ts'
import { splitReplyForDisplay } from '../reply-display.ts'

function formatSentAt(ts: number, locale: Locale) {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  const time = date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })
  if (sameDay) return time
  const day = date.toLocaleDateString(locale, { month: 'numeric', day: 'numeric' })
  return `${day} ${time}`
}

function UserSenderAvatar({
  sender,
  senderTitle,
  senderMascot,
}: {
  sender?: Extract<ChatNode, { kind: 'user' }>['sender']
  senderTitle?: string
  senderMascot?: SessionListItem['mascot']
}) {
  const t = useT(CHAT_I18N_NS)
  if (sender?.type === 'session' || sender?.type === 'agent') {
    const identity = resolveSessionMascot(sender.agentId, senderMascot)
    return (
      <span
        className="grid size-[18px] shrink-0 place-items-center text-(--biu-color-text-subtle)"
        title={senderTitle || t('thread.senderAgent')}
        data-testid="user-sender-mascot"
      >
        <StaticMascotMark identity={identity} size={16} title={senderTitle || identity.shape} />
      </span>
    )
  }
  return (
    <span
      className="grid size-[18px] shrink-0 place-items-center rounded-[5px] bg-(color-mix(in_srgb,var(--biu-color-text-subtle)_14%,transparent)) text-(--biu-color-text-subtle)"
      title={t('thread.senderYou')}
      data-testid="user-sender-human"
      aria-hidden
    >
      <UserIcon className="size-3" />
    </span>
  )
}

/** 挂在发起本回合的用户消息下：Details + 统计；右侧为发送时间 */
export function UserTurnBar({
  user,
  reply,
  running,
  detailsOpen,
  onToggleDetails,
  canExpand,
  expanded,
  onToggleExpand,
  senderTitle,
  senderMascot,
}: {
  user: Extract<ChatNode, { kind: 'user' }>
  reply?: Extract<ChatNode, { kind: 'reply' }>
  /** 本回合已发出但尚未收到 reply 节点时也视为运行中，右侧立即展示转圈态 */
  running?: boolean
  detailsOpen: boolean
  onToggleDetails: (replyId: string) => void
  canExpand?: boolean
  expanded?: boolean
  onToggleExpand?: () => void
  senderTitle?: string
  senderMascot?: SessionListItem['mascot']
}) {
  const t = useT(CHAT_I18N_NS)
  const locale = useLocale()
  const streaming = Boolean(reply?.streaming)
  const isRunning = streaming || (!reply && Boolean(running))
  const { hasDetails } = reply && !streaming ? splitReplyForDisplay(reply) : { hasDetails: false }
  const stats = reply ? turnBarStats(reply) : null
  const hasMeta = Boolean(stats && turnBarHasMeta(stats))
  const sentLabel = user.ts != null ? formatSentAt(user.ts, locale) : ''

  return (
    <div
      className="user-turn-bar box-border flex min-h-[30px] w-full items-center justify-between gap-3 overflow-hidden border-0 border-t border-(--biu-color-bg-muted) bg-(--biu-color-bg-subtle) px-(--biu-chat-pad-x) text-(length:--biu-chat-ui-font-size) leading-none text-(--biu-color-text-muted)"
      aria-label={t('thread.turnSummary')}
      data-testid="user-turn-bar"
    >
      <div className="flex min-h-full min-w-0 flex-1 items-center gap-2.5">
        {hasDetails && reply ? (
          <button
            type="button"
            className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-transparent bg-transparent py-0.5 pr-2 pl-1 text-(length:--biu-chat-ui-font-size) leading-none text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text-muted)${detailsOpen ? ' bg-(--biu-color-bg-hover) text-(--biu-color-text-muted)' : ''}`}
            aria-expanded={detailsOpen}
            aria-controls={`reply-details-${reply.id}`}
            data-testid="details-toggle"
            onClick={() => onToggleDetails(reply.id)}
          >
            {detailsOpen ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
            <span>{t('thread.details')}</span>
          </button>
        ) : null}
        {hasMeta && stats ? <TurnStatsMeta stats={stats} toolTestId="user-tool-count" /> : null}
      </div>
      <div className="inline-flex shrink-0 items-center gap-1.5" data-testid="user-turn-bar-end">
        {canExpand && onToggleExpand ? (
          <button
            type="button"
            className="inline-grid size-[22px] cursor-pointer place-items-center rounded-md border-0 bg-transparent p-0 text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
            aria-expanded={Boolean(expanded)}
            aria-label={expanded ? t('thread.collapsePrompt') : t('thread.expandPrompt')}
            data-testid="user-expand-toggle"
            onClick={onToggleExpand}
          >
            {expanded ? <ChevronUpIcon className="size-3.5" /> : <ChevronDownIcon className="size-3.5" />}
          </button>
        ) : null}
        <UserSenderAvatar sender={user.sender} senderTitle={senderTitle} senderMascot={senderMascot} />
        {sentLabel ? (
          <span
            className="inline-flex shrink-0 items-center gap-1 text-(length:--biu-chat-ui-font-size) leading-none text-(--biu-color-text-muted) tabular-nums"
            title={t('thread.sentAt')}
            data-testid="user-sent-at"
          >
            <ClockIcon className="size-3" aria-hidden />
            <span>{sentLabel}</span>
          </span>
        ) : null}
        {isRunning ? (
          <span
            className="chat-reply-end-status tool-call-status is-running"
            title={t('thread.waitingModel')}
            aria-label={t('thread.waitingModel')}
            role="status"
            data-testid="user-turn-running-status"
          >
            <svg
              className="user-turn-spinner size-3"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden="true"
            >
              <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.8" opacity="0.24" />
              <path
                d="M14 8a6 6 0 0 0-6-6"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
            </svg>
          </span>
        ) : reply ? (
          isCancelledTurnEndReason(reply.endReason) ? (
            <span
              className="chat-reply-end-status tool-call-status is-cancelled"
              title={t('thread.turnCancelled')}
              aria-label={t('thread.turnCancelled')}
              data-testid="user-turn-end-status"
            >
              <StopCircleIcon className="size-3" aria-hidden />
            </span>
          ) : reply.endReason &&
            reply.endReason !== 'complete' &&
            reply.endReason !== 'end_turn' &&
            reply.endReason !== 'done' ? (
            <span
              className="chat-reply-end-status tool-call-status is-fail"
              title={t('thread.turnFailed')}
              aria-label={t('thread.turnFailed')}
              data-testid="user-turn-end-status"
            >
              <XCircleIcon className="size-3" aria-hidden />
            </span>
          ) : (
            <span
              className="chat-reply-end-status tool-call-status is-ok"
              title={t('thread.turnComplete')}
              aria-label={t('thread.turnComplete')}
              data-testid="user-turn-end-status"
            >
              <CheckCircleIcon className="size-3" aria-hidden />
            </span>
          )
        ) : null}
      </div>
    </div>
  )
}
