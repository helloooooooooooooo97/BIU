import {
  Virtualizer,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  type VirtualItem,
} from '@tanstack/react-virtual'
import {
  forwardRef,
  memo,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { flushSync } from 'react-dom'
import type { SlotsService } from '@biu/web-slots'
import type { ChannelKind, ChannelMemberView, ChannelMessageView } from '../shared/channel-types.ts'
import { ChannelMessageItem, type ChannelMessageItemProps } from './channel-message-item.tsx'

export const CHANNEL_VIRTUAL_THRESHOLD = 60

export type ChannelMessageListHandle = {
  scrollToMessage: (msgId: string) => boolean
}

export type ChannelMessageListProps = {
  messages: ChannelMessageView[]
  scrollRef: RefObject<HTMLDivElement | null>
  embed: boolean
  channelId: string
  channelKind?: ChannelKind
  channelName?: string
  channelPeerAccountId?: string
  isDm: boolean
  isAnnouncement: boolean
  isForum: boolean
  activeThreadRootId: string | null
  threadRepliesCount: number
  myAccountId: string
  canManageMembers: boolean
  members: ChannelMemberView[]
  slots?: SlotsService
  unreadDividerSeq: number | null
  highlightedMsgId: string | null
  editingMsgId: string | null
  editingDraft: string
  savingEdit: boolean
  recalledDrafts: Record<string, string>
  reactPickerMsgId: string | null
  decidingApproval: string | null
  calendarDayKey: (ts: number) => string
  formatDayDivider: (ts: number) => string
  formatSentAt: (ts: number) => string
  resolveAvatar: ChannelMessageItemProps['resolveAvatar']
  renderAvatar: ChannelMessageItemProps['renderAvatar']
  renderMessageBody: ChannelMessageItemProps['renderMessageBody']
  onOpenThread: ChannelMessageItemProps['onOpenThread']
  onOpenTrace: ChannelMessageItemProps['onOpenTrace']
  onAgentClick: ChannelMessageItemProps['onAgentClick']
  onApproval: ChannelMessageItemProps['onApproval']
  onEditingDraftChange: ChannelMessageItemProps['onEditingDraftChange']
  onCancelEdit: ChannelMessageItemProps['onCancelEdit']
  onCommitEdit: ChannelMessageItemProps['onCommitEdit']
  onToggleReactPicker: ChannelMessageItemProps['onToggleReactPicker']
  onCloseReactPicker: ChannelMessageItemProps['onCloseReactPicker']
  onRecallMessage: ChannelMessageItemProps['onRecallMessage']
  onOpenMsgMenu: ChannelMessageItemProps['onOpenMsgMenu']
  onReeditRecalled: ChannelMessageItemProps['onReeditRecalled']
  onOpenLightbox: ChannelMessageItemProps['onOpenLightbox']
  /** 仅用于测试强制开启虚拟化，绕过 jsdom clientHeight === 0 的默认降级。 */
  forceVirtualize?: boolean
}

type RowMeta = {
  showDayDivider: boolean
  dayDividerLabel: string
  showUnreadDivider: boolean
}

export function computeChannelMessageMeta(
  messages: readonly ChannelMessageView[],
  unreadDividerSeq: number | null,
  myAccountId: string,
  calendarDayKey: (ts: number) => string,
  formatDayDivider: (ts: number) => string,
): RowMeta[] {
  const out: RowMeta[] = new Array(messages.length)
  let prevDayKey = ''
  let shownUnreadDivider = false
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!
    const dayKey = calendarDayKey(msg.createdAt)
    const showDayDivider = Boolean(dayKey) && dayKey !== prevDayKey
    if (dayKey) prevDayKey = dayKey

    const showUnreadDivider =
      !shownUnreadDivider &&
      unreadDividerSeq !== null &&
      !msg.ephemeralTo &&
      !msg.deletedAt &&
      msg.seq > unreadDividerSeq &&
      msg.senderId !== myAccountId
    if (showUnreadDivider) shownUnreadDivider = true

    out[i] = {
      showDayDivider,
      dayDividerLabel: showDayDivider ? formatDayDivider(msg.createdAt) : '',
      showUnreadDivider,
    }
  }
  return out
}

type VirtualSnapshot = {
  items: VirtualItem[]
  totalSize: number
}

function sameVirtualSnapshot(a: VirtualSnapshot, b: VirtualSnapshot): boolean {
  if (a.totalSize !== b.totalSize || a.items.length !== b.items.length) return false
  for (let i = 0; i < a.items.length; i += 1) {
    const x = a.items[i]!
    const y = b.items[i]!
    if (x.key !== y.key || x.index !== y.index || x.start !== y.start || x.size !== y.size) return false
  }
  return true
}

function runWithFlag(flagRef: { current: boolean }, fn: () => void) {
  flagRef.current = true
  try {
    fn()
  } finally {
    flagRef.current = false
  }
}

const ChannelMessageListInner = forwardRef<ChannelMessageListHandle, ChannelMessageListProps>(
  function ChannelMessageListInner(props, ref) {
    const {
      messages,
      scrollRef,
      embed,
      channelId,
      channelKind,
      channelName,
      channelPeerAccountId,
      isDm,
      isAnnouncement,
      isForum,
      activeThreadRootId,
      threadRepliesCount,
      myAccountId,
      canManageMembers,
      members,
      slots,
      unreadDividerSeq,
      highlightedMsgId,
      editingMsgId,
      editingDraft,
      savingEdit,
      recalledDrafts,
      reactPickerMsgId,
      decidingApproval,
      calendarDayKey,
      formatDayDivider,
      formatSentAt,
      resolveAvatar,
      renderAvatar,
      renderMessageBody,
      onOpenThread,
      onOpenTrace,
      onAgentClick,
      onApproval,
      onEditingDraftChange,
      onCancelEdit,
      onCommitEdit,
      onToggleReactPicker,
      onCloseReactPicker,
      onRecallMessage,
      onOpenMsgMenu,
      onReeditRecalled,
      onOpenLightbox,
      forceVirtualize,
    } = props

    const rowMeta = useMemo(
      () => computeChannelMessageMeta(messages, unreadDividerSeq, myAccountId, calendarDayKey, formatDayDivider),
      [messages, unreadDividerSeq, myAccountId, calendarDayKey, formatDayDivider],
    )

    const [hasMeasuredViewport, setHasMeasuredViewport] = useState(Boolean(forceVirtualize))
    useLayoutEffect(() => {
      if (forceVirtualize) {
        setHasMeasuredViewport(true)
        return
      }
      const el = scrollRef.current
      const check = () => setHasMeasuredViewport(Boolean(el && el.clientHeight > 0))
      check()
      if (!el || typeof ResizeObserver === 'undefined') return
      const ro = new ResizeObserver(check)
      ro.observe(el)
      return () => ro.disconnect()
    }, [forceVirtualize, scrollRef, messages.length])

    const hasViewport = Boolean(forceVirtualize) || hasMeasuredViewport
    const virtualize = !embed && hasViewport && messages.length >= CHANNEL_VIRTUAL_THRESHOLD
    const liveTailStart = Math.max(0, messages.length - 8)

    const virtualizerRef = useRef<Virtualizer<HTMLDivElement, Element> | null>(null)
    const inEffectOrMeasureRef = useRef(false)
    const [virtualSnapshot, setVirtualSnapshot] = useState<VirtualSnapshot>({ items: [], totalSize: 0 })

    const syncSnapshot = useCallback((instance: Virtualizer<HTMLDivElement, Element>, sync: boolean) => {
      const next: VirtualSnapshot = {
        items: instance.getVirtualItems(),
        totalSize: instance.getTotalSize(),
      }
      const apply = () => setVirtualSnapshot((prev) => (sameVirtualSnapshot(prev, next) ? prev : next))
      if (sync && !inEffectOrMeasureRef.current) {
        flushSync(apply)
      } else {
        apply()
      }
    }, [])

    useLayoutEffect(() => {
      const instance = new Virtualizer<HTMLDivElement, Element>({
        count: 0,
        getScrollElement: () => null,
        estimateSize: () => 92,
        overscan: 8,
        enabled: false,
        observeElementRect,
        observeElementOffset,
        scrollToFn: elementScroll,
        onChange: (inst, sync) => syncSnapshot(inst, sync),
      })
      virtualizerRef.current = instance
      const unmount = instance._didMount()
      return () => {
        unmount()
        virtualizerRef.current = null
      }
    }, [syncSnapshot])

    useLayoutEffect(() => {
      const instance = virtualizerRef.current
      if (!instance) return
      runWithFlag(inEffectOrMeasureRef, () => {
        instance.setOptions({
          ...instance.options,
          count: virtualize ? messages.length : 0,
          getScrollElement: () => scrollRef.current,
          getItemKey: (index) => messages[index]?.id ?? index,
          estimateSize: () => 92,
          overscan: 8,
          enabled: virtualize,
          observeElementRect,
          observeElementOffset,
          scrollToFn: elementScroll,
          onChange: (inst, sync) => syncSnapshot(inst, sync),
        })
        instance._willUpdate()
        syncSnapshot(instance, false)
      })
    }, [messages, scrollRef, syncSnapshot, virtualize])

    const measureElement = useCallback((el: Element | null) => {
      const instance = virtualizerRef.current
      if (!instance) return
      runWithFlag(inEffectOrMeasureRef, () => {
        instance.measureElement(el)
      })
    }, [])

    useImperativeHandle(
      ref,
      () => ({
        scrollToMessage(msgId: string) {
          if (!virtualize) return false
          const idx = messages.findIndex((item) => item.id === msgId)
          if (idx < 0) return false
          virtualizerRef.current?.scrollToIndex(idx, { align: 'center' })
          return true
        },
      }),
      [messages, virtualize],
    )

    const renderRow = (msg: ChannelMessageView, idx: number): ReactNode => {
      const meta = rowMeta[idx]!
      const isEditing = editingMsgId === msg.id
      const approvalId = msg.meta?.kind === 'approval' ? msg.meta.approvalId : undefined
      const isThreadRootCard = Boolean(activeThreadRootId) && msg.id === activeThreadRootId
      return (
        <ChannelMessageItem
          key={msg.id}
          msg={msg}
          channelId={channelId}
          channelKind={channelKind}
          channelName={channelName}
          channelPeerAccountId={channelPeerAccountId}
          isDm={isDm}
          isAnnouncement={isAnnouncement}
          isForum={isForum}
          activeThreadRootId={activeThreadRootId}
          threadRepliesCount={isThreadRootCard ? threadRepliesCount : 0}
          myAccountId={myAccountId}
          canManageMembers={canManageMembers}
          members={members}
          slots={slots}
          showDayDivider={meta.showDayDivider}
          dayDividerLabel={meta.dayDividerLabel}
          showUnreadDivider={meta.showUnreadDivider}
          sentLabel={formatSentAt(msg.createdAt)}
          threadLastReplyLabel={
            !activeThreadRootId && msg.threadSummary && msg.threadSummary.replyCount > 0
              ? formatSentAt(msg.threadSummary.lastReplyAt)
              : ''
          }
          isHighlighted={highlightedMsgId === msg.id}
          isEditing={isEditing}
          editingDraft={isEditing ? editingDraft : ''}
          savingEdit={isEditing ? savingEdit : false}
          recalledDraft={msg.deletedAt ? recalledDrafts[msg.id] : undefined}
          reactPickerOpen={reactPickerMsgId === msg.id}
          decidingApproval={Boolean(approvalId && decidingApproval === approvalId)}
          skipPaint={
            !virtualize &&
            idx < liveTailStart &&
            !isEditing &&
            highlightedMsgId !== msg.id &&
            reactPickerMsgId !== msg.id
          }
          resolveAvatar={resolveAvatar}
          renderAvatar={renderAvatar}
          renderMessageBody={renderMessageBody}
          onOpenThread={onOpenThread}
          onOpenTrace={onOpenTrace}
          onAgentClick={onAgentClick}
          onApproval={onApproval}
          onEditingDraftChange={onEditingDraftChange}
          onCancelEdit={onCancelEdit}
          onCommitEdit={onCommitEdit}
          onToggleReactPicker={onToggleReactPicker}
          onCloseReactPicker={onCloseReactPicker}
          onRecallMessage={onRecallMessage}
          onOpenMsgMenu={onOpenMsgMenu}
          onReeditRecalled={onReeditRecalled}
          onOpenLightbox={onOpenLightbox}
        />
      )
    }

    if (!virtualize) {
      return <>{messages.map((msg, idx) => renderRow(msg, idx))}</>
    }

    const vItems = virtualSnapshot.items
    return (
      <div
        data-testid="channel-virtual-list"
        style={{
          position: 'relative',
          width: '100%',
          height: `${virtualSnapshot.totalSize}px`,
        }}
      >
        {vItems.map((virtualRow) => {
          const msg = messages[virtualRow.index]
          if (!msg) return null
          return (
            <div
              key={virtualRow.key}
              data-index={virtualRow.index}
              ref={measureElement}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${virtualRow.start}px)`,
              }}
            >
              {renderRow(msg, virtualRow.index)}
            </div>
          )
        })}
      </div>
    )
  },
)

export const ChannelMessageList = memo(ChannelMessageListInner)
