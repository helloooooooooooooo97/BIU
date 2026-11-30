import { memo, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { HeadlessDismiss } from '@biu/biu-ui'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { computeFloatingPosition } from '@biu/biu-ui/floating-position'
import type { ChannelKind, ChannelMemberView } from '../shared/channel-types.ts'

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
  const readState = computeMessageReadState(messageSeq, senderId, members)
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'read' | 'unread'>('read')
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const popRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (!open || !btnRef.current) {
      setPos(null)
      return
    }
    const rect = btnRef.current.getBoundingClientRect()
    const popEl = popRef.current
    const placed = computeFloatingPosition({
      anchor: {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      },
      floating: {
        width: popEl?.offsetWidth || 248,
        height: popEl?.offsetHeight || 220,
      },
      placement: 'top-end',
      offset: 6,
      padding: 8,
    })
    setPos({ left: placed.left, top: placed.top })
  }, [open, tab, readState?.readCount, readState?.total])

  if (!readState) return null

  const { readers, unreaders, total, readCount, allRead } = readState
  const isDm = channelKind === 'dm'
  const label = isDm
    ? allRead
      ? '已读'
      : '未读'
    : allRead
      ? '全部已读'
      : readCount === 0
        ? '未读'
        : `${readCount}/${total} 已读`
  const ariaLabel = isDm
    ? `查看已读状态：${label}`
    : `查看已读详情：${readCount}/${total} 位群成员已读`

  const activeList = tab === 'read' ? readers : unreaders

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-[11px] leading-none transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)${
          allRead
            ? ' text-(--biu-color-text-muted)'
            : readCount > 0
              ? ' text-(--biu-color-text-muted)'
              : ' text-(--biu-color-text-subtle)'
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

      {open
        ? createPortal(
            <HeadlessDismiss
              onDismiss={() => setOpen(false)}
              insideRef={btnRef}
              inside={(node) => Boolean(popRef.current && node instanceof Node && popRef.current.contains(node))}
            >
              <div
                ref={popRef}
                role="dialog"
                aria-label="消息已读详情"
                data-testid={`channel-msg-read-popover-${messageId}`}
                className="fixed z-(--biu-z-dropdown) w-[248px] overflow-hidden border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover) text-(--biu-color-text) shadow-(--biu-shadow-popover)"
                style={{
                  borderRadius: 'var(--biu-radius-popover)',
                  left: pos?.left ?? -9999,
                  top: pos?.top ?? -9999,
                }}
                onClick={(e) => e.stopPropagation()}
              >
                <div
                  className="grid grid-cols-2 border-b border-(--biu-color-border) px-2 pt-1.5"
                  role="tablist"
                  aria-label="已读与未读成员"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === 'read'}
                    data-testid={`channel-msg-read-tab-read-${messageId}`}
                    className={`cursor-pointer border-0 border-b-2 bg-transparent pb-1.5 text-[12px] font-medium transition-colors ${
                      tab === 'read'
                        ? 'border-(--biu-color-emphasis) text-(--biu-color-text)'
                        : 'border-transparent text-(--biu-color-text-muted) hover:text-(--biu-color-text)'
                    }`}
                    onClick={() => setTab('read')}
                  >
                    已读 ({readers.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === 'unread'}
                    data-testid={`channel-msg-read-tab-unread-${messageId}`}
                    className={`cursor-pointer border-0 border-b-2 bg-transparent pb-1.5 text-[12px] font-medium transition-colors ${
                      tab === 'unread'
                        ? 'border-(--biu-color-emphasis) text-(--biu-color-text)'
                        : 'border-transparent text-(--biu-color-text-muted) hover:text-(--biu-color-text)'
                    }`}
                    onClick={() => setTab('unread')}
                  >
                    未读 ({unreaders.length})
                  </button>
                </div>
                <div className="max-h-[220px] overflow-y-auto p-1.5">
                  {activeList.length === 0 ? (
                    <div className="py-5 text-center text-[12px] text-(--biu-color-text-subtle)">
                      {tab === 'read' ? '暂无人已读' : '全部成员均已阅读'}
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
            </HeadlessDismiss>,
            document.body,
          )
        : null}
    </>
  )
})
