import { memo, useRef, useState } from 'react'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import { useT } from '@biu/public-i18n/react'
import type { ChannelKind, ChannelMemberView } from '../shared/channel-types.ts'
import { CHANNELS_I18N_NS } from './locales/index.ts'

export type MessageReadState = {
  readers: ChannelMemberView[]
  unreaders: ChannelMemberView[]
  total: number
  readCount: number
  allRead: boolean
}

/** 计算一条主频道消息在当前人类群成员中的已读/未读名单（排除发送者本人与 Agent）。 */
export function computeMessageReadState(
  messageSeq: number,
  senderId: string,
  members: ChannelMemberView[],
): MessageReadState | null {
  if (!Number.isFinite(messageSeq) || messageSeq <= 0) return null
  const readers: ChannelMemberView[] = []
  const unreaders: ChannelMemberView[] = []
  for (const member of members) {
    if (member.memberType !== 'account') continue
    if (senderId && member.memberId === senderId) continue
    if ((member.lastReadSeq ?? 0) >= messageSeq) readers.push(member)
    else unreaders.push(member)
  }
  const total = readers.length + unreaders.length
  if (total === 0) return null
  return {
    readers,
    unreaders,
    total,
    readCount: readers.length,
    allRead: readers.length === total,
  }
}

function ReadRingGlyph({ readCount, total }: { readCount: number; total: number }) {
  const ratio = total > 0 ? Math.min(1, Math.max(0, readCount / total)) : 0
  if (ratio >= 1) {
    return (
      <svg
        viewBox="0 0 16 16"
        className="size-3.5 shrink-0 text-(--biu-color-ok)"
        aria-hidden="true"
        data-read-state="all"
      >
        <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path
          d="M5.2 8.2 7.1 10.1 11 6.1"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  if (ratio <= 0) {
    return (
      <svg
        viewBox="0 0 16 16"
        className="size-3.5 shrink-0 text-(--biu-color-text-subtle)"
        aria-hidden="true"
        data-read-state="none"
      >
        <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
      </svg>
    )
  }
  const r = 5.5
  const circumference = 2 * Math.PI * r
  const dashOffset = circumference * (1 - ratio)
  return (
    <svg
      viewBox="0 0 16 16"
      className="size-3.5 shrink-0"
      aria-hidden="true"
      data-read-state="partial"
    >
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.24"
        strokeWidth="1.8"
      />
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="var(--biu-color-emphasis)"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeDasharray={`${circumference} ${circumference}`}
        strokeDashoffset={dashOffset}
        transform="rotate(-90 8 8)"
      />
    </svg>
  )
}

function MemberRowAvatar({
  member,
  resolveAvatar,
}: {
  member: ChannelMemberView
  resolveAvatar?: (accountId?: string, fallback?: string) => string | undefined
}) {
  const src = String((resolveAvatar ? resolveAvatar(member.memberId, member.avatar) : member.avatar) ?? '').trim()
  if (src) {
    return (
      <img
        src={src}
        alt=""
        aria-hidden="true"
        className="size-[22px] shrink-0 rounded-full object-cover"
      />
    )
  }
  return <AiAvatar seed={member.memberId || 'biu-ai'} size={22} className="shrink-0 rounded-full" />
}

export const MessageReadReceipt = memo(function MessageReadReceipt({
  messageId,
  messageSeq,
  senderId,
  channelKind,
  members,
  resolveAvatar,
}: {
  messageId: string
  messageSeq: number
  senderId: string
  channelKind: ChannelKind
  members: ChannelMemberView[]
  resolveAvatar?: (accountId?: string, fallback?: string) => string | undefined
}) {
  const t = useT(CHANNELS_I18N_NS)
  const readState = computeMessageReadState(messageSeq, senderId, members)
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'read' | 'unread'>('read')
  const btnRef = useRef<HTMLButtonElement>(null)

  if (!readState) return null

  const { readers, unreaders, total, readCount, allRead } = readState
  const isDm = channelKind === 'dm'
  const label = isDm
    ? allRead
      ? t('readReceipt.read')
      : t('readReceipt.unread')
    : allRead
      ? t('readReceipt.allRead')
      : readCount === 0
        ? t('readReceipt.unread')
        : t('readReceipt.partialRead', { read: readCount, total })
  const ariaLabel = isDm
    ? t('readReceipt.dmAria', { label })
    : t('readReceipt.groupAria', { read: readCount, total })

  const activeList = tab === 'read' ? readers : unreaders

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-[11px] leading-none transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)${
          readCount > 0 ? ' text-(--biu-color-text-muted)' : ' text-(--biu-color-text-subtle)'
        }`}
        data-testid={`channel-msg-read-${messageId}`}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={ariaLabel}
        onClick={(e) => {
          e.stopPropagation()
          setOpen((cur) => {
            if (!cur) setTab(readers.length > 0 ? 'read' : 'unread')
            return !cur
          })
        }}
      >
        <ReadRingGlyph readCount={readCount} total={total} />
        <span className="tabular-nums">{label}</span>
      </button>

      {open ? (
        <HeadlessPopover
          open
          anchorRef={btnRef}
          onOpenChange={(next) => {
            if (!next) setOpen(false)
          }}
          side="top"
          align="end"
          sideOffset={6}
          inside={(node) => Boolean(btnRef.current?.contains(node))}
        >
          <div
            role="dialog"
            aria-label={t('readReceipt.dialogAria')}
            data-testid={`channel-msg-read-popover-${messageId}`}
            className="w-[248px] overflow-hidden border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover) text-(--biu-color-text) shadow-(--biu-shadow-popover)"
            style={{ borderRadius: 'var(--biu-radius-popover)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              className="grid grid-cols-2 border-b border-(--biu-color-border) px-2 pt-1.5"
              role="tablist"
              aria-label={t('readReceipt.tablistAria')}
            >
              {(
                [
                  { id: 'read', label: t('readReceipt.readTab', { count: readers.length }) },
                  { id: 'unread', label: t('readReceipt.unreadTab', { count: unreaders.length }) },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === item.id}
                  data-testid={`channel-msg-read-tab-${item.id}-${messageId}`}
                  className={`cursor-pointer border-0 border-b-2 bg-transparent pb-1.5 text-[12px] font-medium transition-colors ${
                    tab === item.id
                      ? 'border-(--biu-color-emphasis) text-(--biu-color-text)'
                      : 'border-transparent text-(--biu-color-text-muted) hover:text-(--biu-color-text)'
                  }`}
                  onClick={() => setTab(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <div className="max-h-[220px] overflow-y-auto p-1.5">
              {activeList.length === 0 ? (
                <div className="py-5 text-center text-[12px] text-(--biu-color-text-subtle)">
                  {tab === 'read' ? t('readReceipt.emptyRead') : t('readReceipt.emptyUnread')}
                </div>
              ) : (
                <ul className="m-0 list-none space-y-0.5 p-0">
                  {activeList.map((member) => (
                    <li
                      key={member.memberId}
                      data-testid={`channel-msg-read-member-${member.memberId}`}
                      className="flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-(--biu-color-text)"
                    >
                      <MemberRowAvatar member={member} resolveAvatar={resolveAvatar} />
                      <span className="min-w-0 flex-1 truncate">{member.name || member.memberId}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </HeadlessPopover>
      ) : null}
    </>
  )
})
