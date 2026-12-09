import { memo, type ReactNode } from 'react'
import {
  ArrowUturnLeftIcon,
  BoltIcon,
  BookmarkIcon,
  ChatBubbleLeftRightIcon,
  ChevronRightIcon,
  ClockIcon,
  DocumentIcon,
  EllipsisHorizontalIcon,
  EyeIcon,
  FaceSmileIcon,
  MegaphoneIcon,
  ShieldCheckIcon,
} from '@heroicons/react/16/solid'
import { Button } from '@biu/biu-ui'
import { resolveAssetUrl } from '@biu/web-client/workspace-transport'
import { pickPreview } from '@biu/core-pick/web'
import { useT } from '@biu/public-i18n/react'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import type { SlotsService } from '@biu/web-slots'
import { ChannelMessageEmbeds } from './channel-message-embeds.tsx'
import { ForumStatusBadge, getForumPostStatus, getForumPostTitle } from './channel-forum-view.tsx'
import { MarkdownBody } from '@biu/core-chat/markdown'
import { MessageReadReceipt } from './message-read-receipt.tsx'
import { toggleChannelReaction } from './channel-store.ts'
import { CHANNELS_I18N_NS } from './locales/index.ts'
import type { ChannelKind, ChannelMemberView, ChannelMessageView } from '../shared/channel-types.ts'

const QUICK_REACTION_EMOJIS = ['👍', '👀', '✅', '🎉', '❤️', '😂', '🔥', '🤔'] as const

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export type ChannelMessageItemProps = {
  msg: ChannelMessageView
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
  showDayDivider: boolean
  dayDividerLabel: string
  showUnreadDivider: boolean
  sentLabel: string
  threadLastReplyLabel: string
  isHighlighted: boolean
  isEditing: boolean
  editingDraft: string
  savingEdit: boolean
  recalledDraft?: string
  reactPickerOpen: boolean
  decidingApproval: boolean
  skipPaint: boolean
  resolveAvatar: (accountId?: string, serverAvatar?: string) => string | undefined
  renderAvatar: (avatar: string | undefined, seed: string, size: number) => ReactNode
  renderMessageBody: (msg: ChannelMessageView) => ReactNode
  onOpenThread: (rootMsgId: string) => void
  onOpenTrace: (runId: string) => void
  onAgentClick: (agentId: string) => void
  onApproval: (approvalId: string, allow: boolean) => void
  onEditingDraftChange: (value: string) => void
  onCancelEdit: () => void
  onCommitEdit: (msgId: string) => void
  onToggleReactPicker: (msgId: string) => void
  onCloseReactPicker: () => void
  onRecallMessage: (msg: ChannelMessageView) => void
  onOpenMsgMenu: (msg: ChannelMessageView, anchor: HTMLElement) => void
  onReeditRecalled: (draft: string) => void
  onOpenLightbox: (img: { url: string; name: string }) => void
}

export const ChannelMessageItem = memo(function ChannelMessageItem({
  msg,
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
  showDayDivider,
  dayDividerLabel,
  showUnreadDivider,
  sentLabel,
  threadLastReplyLabel,
  isHighlighted,
  isEditing,
  editingDraft,
  savingEdit,
  recalledDraft,
  reactPickerOpen,
  decidingApproval,
  skipPaint,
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
}: ChannelMessageItemProps) {
  const t = useT(CHANNELS_I18N_NS)
  const isEphemeral = Boolean(msg.ephemeralTo)
  const isRecalled = Boolean(msg.deletedAt && msg.deletedAt > 0)
  const isAgent = msg.senderType === 'agent'
  const isWebhook = msg.senderType === 'webhook'
  const isSystemAgent = msg.senderType === 'system' && Boolean(msg.senderId)
  const approvalMeta = msg.meta?.kind === 'approval' ? msg.meta : null
  const isSelf =
    msg.senderType === 'account' &&
    !isEphemeral &&
    Boolean(myAccountId) &&
    msg.senderId === myAccountId
  const canRecall = !isEphemeral && !isRecalled && (isSelf || canManageMembers)
  const accountAvatar =
    msg.senderType === 'account' ? resolveAvatar(msg.senderId, msg.senderAvatar) : undefined
  const msgAttachments = msg.attachments ?? []
  const reactions = msg.reactions ?? []
  const listSep = t('common.listSep')
  const msgPickBody = isRecalled
    ? t('common.recalledMessage')
    : msg.text?.trim() ||
      (msgAttachments.length ? msgAttachments.map((att) => att.name).join(listSep) : t('common.attachmentMessage'))
  const msgPickLabel =
    pickPreview(
      msg.senderName ? t('message.pickLabel', { sender: msg.senderName, text: msgPickBody }) : msgPickBody,
      60,
    ) || msg.id
  const msgPickText = pickPreview(msgPickBody, 200)
  const isThreadRootCard = Boolean(activeThreadRootId) && msg.id === activeThreadRootId

  const cardNode = (
    <div
      data-msg-id={msg.id}
      data-biu-kind={isAgent || isSystemAgent ? 'reply' : 'message'}
      data-biu-id={msg.id}
      data-biu-label={msgPickLabel}
      data-biu-path={`/channels/${channelId}`}
      data-biu-text={msgPickText || undefined}
      className={`chat-user-card group !w-3/4 min-w-0 transition-shadow${isEphemeral ? ' opacity-95' : ''}${isHighlighted ? ' ring-2 ring-amber-400/80' : ''}`}
    >
      <div className="chat-user-card-body text-(--biu-color-text)">
        {isAnnouncement && !activeThreadRootId && !isEphemeral && !isRecalled ? (
          <div
            className="mb-1.5 mr-1.5 inline-flex items-center gap-1 rounded bg-(--biu-color-bg-muted) px-1.5 py-0.5 text-[11px] font-medium text-(--biu-color-text-muted)"
            data-testid={`channel-announcement-badge-${msg.id}`}
          >
            <MegaphoneIcon className="size-3" />
            <span>{t('kind.announcement')}</span>
          </div>
        ) : null}
        {isForum && isThreadRootCard && !isRecalled ? (
          <div className="mb-2 space-y-1.5 border-b border-(--biu-color-bg-muted) pb-2" data-testid="forum-post-detail-header">
            <div className="flex flex-wrap items-center gap-2">
              <ForumStatusBadge status={getForumPostStatus(msg)} />
              <h2 className="m-0 text-[16px] font-semibold text-(--biu-color-text)">
                {getForumPostTitle(msg)}
              </h2>
            </div>
            {msg.meta?.postTags && msg.meta.postTags.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                {msg.meta.postTags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-full bg-(--biu-color-bg-muted) px-2 py-0.5 text-[11px] text-(--biu-color-text-muted)"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        {msg.pinnedAt && !isRecalled ? (
          <div
            className="mb-1.5 inline-flex items-center gap-1 rounded bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium text-amber-500"
            data-testid={`channel-msg-pinned-badge-${msg.id}`}
          >
            <BookmarkIcon className="size-3" />
            <span>
              {msg.pinnedByName
                ? t('message.pinnedBadgeBy', { name: msg.pinnedByName })
                : t('message.pinnedBadge')}
            </span>
          </div>
        ) : null}
        {msg.replyPreview && !isRecalled ? (
          <div className="mb-1.5 flex items-center gap-1.5 border-l-2 border-(--biu-color-border) pl-2 text-(length:--biu-chat-ui-font-size) text-(--biu-color-text-subtle)">
            <ArrowUturnLeftIcon className="size-3 shrink-0" />
            <span className="shrink-0 font-medium">
              {t('message.replySenderPrefix', { name: msg.replyPreview.senderName })}
            </span>
            <span className="truncate">{msg.replyPreview.text}</span>
          </div>
        ) : null}

        {isRecalled ? (
          <div
            className="flex flex-wrap items-center gap-2 text-[13px] italic text-(--biu-color-text-subtle)"
            data-testid={`channel-msg-recalled-${msg.id}`}
          >
            <span>
              {isSelf
                ? t('message.recalledSelf')
                : msg.senderName
                  ? t('message.recalledOther', { name: msg.senderName })
                  : t('common.recalledMessage')}
            </span>
            {isSelf && recalledDraft ? (
              <button
                type="button"
                data-testid={`channel-msg-reedit-${msg.id}`}
                className="cursor-pointer border-0 bg-transparent p-0 text-[12px] not-italic font-medium text-(--biu-color-emphasis) hover:underline"
                onClick={() => onReeditRecalled(recalledDraft)}
              >
                {t('message.reedit')}
              </button>
            ) : null}
          </div>
        ) : isEditing ? (
          <div className="space-y-2" data-testid={`channel-msg-editor-${msg.id}`}>
            <textarea
              rows={2}
              value={editingDraft}
              autoFocus
              className="w-full resize-y rounded-md border border-(--biu-color-border) bg-(--biu-color-bg) px-2.5 py-1.5 text-[13.5px] text-(--biu-color-text) outline-none focus:border-(--biu-color-icon-active)"
              onChange={(e) => onEditingDraftChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  onCancelEdit()
                  return
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  onCommitEdit(msg.id)
                }
              }}
            />
            <div className="flex items-center justify-end gap-1.5">
              <Button variant="ghost" className="h-7 px-2.5 text-[12px]" onClick={onCancelEdit}>
                {t('common.cancel')}
              </Button>
              <Button
                className="h-7 px-2.5 text-[12px]"
                disabled={!editingDraft.trim() || savingEdit}
                data-testid={`channel-msg-edit-save-${msg.id}`}
                onClick={() => onCommitEdit(msg.id)}
              >
                {savingEdit ? t('common.saving') : t('common.save')}
              </Button>
            </div>
          </div>
        ) : (
          <>
            {msg.text ? (
              (isAgent || isWebhook) && !isEphemeral ? (
                <div className="chat-assistant-body">
                  <MarkdownBody text={msg.text} />
                </div>
              ) : isEphemeral ? (
                <div className="whitespace-pre-wrap break-words text-(--biu-color-text)">
                  {msg.text}
                </div>
              ) : (
                renderMessageBody(msg)
              )
            ) : null}

            {msg.text && !isEphemeral ? (
              <ChannelMessageEmbeds
                slots={slots}
                text={msg.text}
                channelId={channelId}
                messageId={msg.id}
                isDm={isDm}
                peerAccountId={isDm ? channelPeerAccountId || undefined : undefined}
                peerName={isDm ? channelName || undefined : undefined}
                channelName={!isDm ? channelName || undefined : undefined}
              />
            ) : null}

            {msgAttachments.length > 0 ? (
              <div className="mt-2 flex flex-wrap gap-2" data-testid={`channel-msg-attachments-${msg.id}`}>
                {msgAttachments.map((att) =>
                  att.kind === 'image' ? (
                    <button
                      key={att.id}
                      type="button"
                      className="group/img relative cursor-zoom-in overflow-hidden rounded-lg border-0 bg-(--biu-color-bg-muted)/60 p-0"
                      title={t('message.zoomImageTitle', { name: att.name })}
                      onClick={() => onOpenLightbox({ url: resolveAssetUrl(att.url), name: att.name })}
                    >
                      <img
                        src={resolveAssetUrl(att.url)}
                        alt={att.name}
                        loading="lazy"
                        className="block max-h-56 max-w-xs object-contain"
                      />
                    </button>
                  ) : (
                    <a
                      key={att.id}
                      href={resolveAssetUrl(att.url)}
                      download={att.name}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex max-w-xs items-center gap-2 rounded-lg bg-(--biu-color-bg-muted)/70 px-2.5 py-1.5 text-[12px] text-(--biu-color-text) no-underline hover:bg-(--biu-color-bg-hover)"
                    >
                      <DocumentIcon className="size-4 shrink-0 text-(--biu-color-icon)" />
                      <span className="truncate font-medium">{att.name}</span>
                      {att.size > 0 ? (
                        <span className="shrink-0 text-[11px] text-(--biu-color-text-subtle)">
                          {formatFileSize(att.size)}
                        </span>
                      ) : null}
                    </a>
                  ),
                )}
              </div>
            ) : null}

            {reactions.length > 0 ? (
              <div className="mt-2 flex flex-wrap items-center gap-1.5" data-testid={`channel-msg-reactions-${msg.id}`}>
                {reactions.map((r) => (
                  <button
                    key={r.emoji}
                    type="button"
                    title={r.accountNames.join(listSep)}
                    data-testid={`channel-msg-reaction-${msg.id}-${r.emoji}`}
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-full border-0 px-2 py-0.5 text-[12px] leading-none transition-colors ${
                      r.reactedByMe
                        ? 'bg-(--biu-color-bg-hover) font-medium text-(--biu-color-text) ring-1 ring-inset ring-(--biu-color-border)'
                        : 'bg-(--biu-color-bg-muted)/70 text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover)'
                    }`}
                    onClick={() => void toggleChannelReaction(channelId, msg.id, r.emoji)}
                  >
                    <span>{r.emoji}</span>
                    <span className="tabular-nums">{r.count}</span>
                  </button>
                ))}
              </div>
            ) : null}

            {reactPickerOpen ? (
              <div
                className="mt-2 inline-flex flex-wrap items-center gap-0.5 rounded-[var(--biu-radius-popover)] border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover) p-1 shadow-(--biu-shadow-popover)"
                data-testid={`channel-msg-react-picker-${msg.id}`}
              >
                {QUICK_REACTION_EMOJIS.map((em) => (
                  <button
                    key={em}
                    type="button"
                    className="grid size-7 cursor-pointer place-items-center rounded border-0 bg-transparent text-[15px] hover:bg-(--biu-color-bg-popover-hover)"
                    onClick={() => {
                      onCloseReactPicker()
                      void toggleChannelReaction(channelId, msg.id, em)
                    }}
                  >
                    {em}
                  </button>
                ))}
              </div>
            ) : null}

            {!activeThreadRootId && msg.threadSummary && msg.threadSummary.replyCount > 0 ? (
              <button
                type="button"
                data-testid={`channel-thread-bar-${msg.id}`}
                className="mt-2 inline-flex max-w-full cursor-pointer items-center gap-1.5 overflow-hidden rounded-md border-0 bg-(--biu-color-bg-muted)/60 px-2.5 py-1 text-[12px] text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
                onClick={() => onOpenThread(msg.id)}
              >
                <ChatBubbleLeftRightIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                <span className="shrink-0 whitespace-nowrap font-medium text-(--biu-color-text)">
                  {t('message.replyCount', { count: msg.threadSummary.replyCount })}
                </span>
                {msg.threadSummary.participantNames.length > 0 ? (
                  <span className="min-w-0 truncate text-[11.5px] text-(--biu-color-text-subtle)">
                    {msg.threadSummary.participantNames.join(listSep)}
                  </span>
                ) : null}
                <span className="shrink-0 whitespace-nowrap text-[11px] text-(--biu-color-text-subtle) tabular-nums">
                  {threadLastReplyLabel}
                </span>
                <ChevronRightIcon className="size-3.5 shrink-0 opacity-70" />
              </button>
            ) : null}
          </>
        )}

        {approvalMeta?.approvalId ? (
          <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-(--biu-color-bg-muted) pt-2 text-(length:--biu-chat-ui-font-size)">
            <ShieldCheckIcon className="size-4 text-(--biu-color-icon-active)" />
            <span className="font-mono text-[12px] text-(--biu-color-text-muted)">
              {approvalMeta.toolName}
            </span>
            {approvalMeta.status === 'pending' ? (
              <div className="ml-auto flex items-center gap-1.5">
                <Button
                  className="h-7 px-2.5 text-[12px]"
                  disabled={decidingApproval}
                  onClick={() => onApproval(approvalMeta.approvalId!, true)}
                >
                  {t('message.approveOnce')}
                </Button>
                <Button
                  variant="secondary"
                  className="h-7 px-2.5 text-[12px]"
                  disabled={decidingApproval}
                  onClick={() => onApproval(approvalMeta.approvalId!, false)}
                >
                  {t('message.deny')}
                </Button>
              </div>
            ) : (
              <span className="ml-auto text-(--biu-color-text-subtle)">
                {approvalMeta.status === 'allowed' ? t('message.approved') : t('message.denied')}
              </span>
            )}
          </div>
        ) : null}
      </div>

      <div
        className={`user-turn-bar box-border flex min-h-[30px] w-full items-center justify-between gap-3 overflow-hidden border-0 border-t border-(--biu-color-bg-muted) bg-(--biu-color-bg-subtle) px-(--biu-chat-pad-x) text-(length:--biu-chat-ui-font-size) leading-none text-(--biu-color-text-muted)${isSelf ? ' flex-row-reverse' : ''}`}
        aria-label={t('message.summaryBarAria')}
      >
        <div className={`flex min-h-full min-w-0 flex-1 items-center gap-2${isSelf ? ' flex-row-reverse' : ''}`}>
          {isAgent || isSystemAgent ? (
            <button
              type="button"
              className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-(--biu-color-text-muted) hover:text-(--biu-color-text)"
              title={t('message.viewAgentTitle', { name: msg.senderName })}
              data-testid="channel-msg-avatar"
              onClick={() => onAgentClick(msg.senderId)}
            >
              <SidebarMascot
                size={16}
                sessionId={msg.senderId}
                identity={resolveSessionMascot(msg.senderId, msg.senderMascot)}
                animate={false}
                title=""
              />
              <span className="truncate font-medium">{msg.senderName}</span>
            </button>
          ) : isWebhook ? (
            <span
              className="inline-flex min-w-0 items-center gap-1.5"
              title={t('message.webhookPushTitle', { name: msg.senderName })}
              data-testid="channel-msg-avatar"
            >
              <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-amber-500/18 text-amber-400">
                <BoltIcon className="size-2.5" />
              </span>
              <span className="truncate font-medium text-(--biu-color-text)">{msg.senderName}</span>
              <span
                className="shrink-0 rounded-full bg-(--biu-color-bg-muted) px-1.5 py-0.5 text-[10px] font-medium leading-none text-(--biu-color-text-subtle)"
                data-testid="channel-msg-webhook-badge"
              >
                Webhook
              </span>
            </span>
          ) : (
            <span
              className={`inline-flex min-w-0 items-center gap-1.5${isSelf ? ' flex-row-reverse' : ''}`}
              title={
                msg.viaAgentName
                  ? t('message.viaAgentTitle', { sender: msg.senderName, agent: msg.viaAgentName })
                  : msg.senderName
              }
              data-testid="channel-msg-avatar"
            >
              {renderAvatar(accountAvatar, msg.senderId, 16)}
              <span className="truncate font-medium">{msg.senderName}</span>
              {msg.viaAgentId ? (
                <span
                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-(--biu-color-bg-muted) px-1.5 py-0.5 text-[11px] font-normal text-(--biu-color-text-muted)"
                  title={t('message.viaAgentBadgeTitle', { agent: msg.viaAgentName || msg.viaAgentId })}
                  data-testid="channel-msg-via-agent"
                >
                  <SidebarMascot
                    size={13}
                    sessionId={msg.viaAgentId}
                    identity={resolveSessionMascot(msg.viaAgentId, msg.viaAgentMascot)}
                    animate={false}
                    title=""
                  />
                  <span className="max-w-[110px] truncate">{msg.viaAgentName || msg.viaAgentId}</span>
                </span>
              ) : null}
            </span>
          )}

          {msg.traceId && (isAgent || isSystemAgent) ? (
            <button
              type="button"
              className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-(length:--biu-chat-ui-font-size) leading-none text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              data-testid={isAgent ? `channel-msg-trace-${msg.traceId}` : `channel-sys-trace-${msg.traceId}`}
              onClick={() => onOpenTrace(msg.traceId!)}
            >
              <ChevronRightIcon className="size-3.5" />
              <span>{t('message.details')}</span>
            </button>
          ) : null}

          {isEphemeral ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-(--biu-color-bg-muted) px-1.5 py-0.5 text-[11px] text-(--biu-color-text-subtle)">
              <EyeIcon className="size-3" />
              {t('message.ephemeralBadge')}
            </span>
          ) : !isRecalled ? (
            <div className="inline-flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
              <button
                type="button"
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-subtle) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
                title={t('message.addReaction')}
                aria-label={t('message.addReaction')}
                data-testid={`channel-msg-react-${msg.id}`}
                onClick={() => onToggleReactPicker(msg.id)}
              >
                <FaceSmileIcon className="size-3.5" />
              </button>
              {!activeThreadRootId ? (
                <button
                  type="button"
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-subtle) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
                  title={t('message.openThread')}
                  aria-label={t('message.openThread')}
                  data-testid={`channel-msg-thread-${msg.id}`}
                  onClick={() => onOpenThread(msg.id)}
                >
                  <ChatBubbleLeftRightIcon className="size-3.5" />
                </button>
              ) : null}
              {canRecall ? (
                <button
                  type="button"
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-subtle) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-danger)"
                  title={t('message.recall')}
                  aria-label={t('message.recall')}
                  data-testid={`channel-msg-quick-recall-${msg.id}`}
                  onClick={() => onRecallMessage(msg)}
                >
                  <ArrowUturnLeftIcon className="size-3.5" />
                </button>
              ) : null}
              <button
                type="button"
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-subtle) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
                title={t('message.moreActions')}
                aria-label={t('message.moreActions')}
                data-testid={`channel-msg-more-${msg.id}`}
                onClick={(e) => {
                  onOpenMsgMenu(msg, e.currentTarget)
                }}
              >
                <EllipsisHorizontalIcon className="size-3.5" />
              </button>
            </div>
          ) : null}
        </div>

        <div className="inline-flex shrink-0 items-center gap-1.5">
          {isSelf && !isRecalled && !msg.threadRootId && channelKind ? (
            <MessageReadReceipt
              messageId={msg.id}
              messageSeq={msg.seq}
              senderId={msg.senderId}
              channelKind={channelKind}
              members={members}
              resolveAvatar={resolveAvatar}
            />
          ) : null}
          {msg.editedAt && !isRecalled ? (
            <span
              className="text-[11px] text-(--biu-color-text-subtle)"
              data-testid={`channel-msg-edited-${msg.id}`}
            >
              {t('message.edited')}
            </span>
          ) : null}
          {sentLabel ? (
            <span
              className="inline-flex shrink-0 items-center gap-1 text-(length:--biu-chat-ui-font-size) leading-none text-(--biu-color-text-muted) tabular-nums"
              title={t('message.sentAtTitle')}
            >
              <ClockIcon className="size-3" aria-hidden />
              <span>{sentLabel}</span>
            </span>
          ) : null}
        </div>
      </div>
    </div>
  )

  return (
    <div
      className={`w-full space-y-2${skipPaint ? ' [content-visibility:auto] [contain-intrinsic-size:auto_120px]' : ''}`}
    >
      {!activeThreadRootId && showDayDivider ? (
        <div className="my-2 flex items-center gap-3" data-testid="channel-day-divider">
          <span className="h-px flex-1 bg-(--biu-color-bg-muted)" />
          <span className="text-[11px] font-medium text-(--biu-color-text-subtle)">{dayDividerLabel}</span>
          <span className="h-px flex-1 bg-(--biu-color-bg-muted)" />
        </div>
      ) : null}
      {!activeThreadRootId && showUnreadDivider ? (
        <div className="my-2 flex items-center gap-3" data-testid="channel-unread-divider">
          <span className="h-px flex-1 bg-(--biu-color-emphasis-border)" />
          <span className="text-[11px] font-medium text-(--biu-color-emphasis)">{t('message.unreadDivider')}</span>
          <span className="h-px flex-1 bg-(--biu-color-emphasis-border)" />
        </div>
      ) : null}
      <div
        data-testid={
          isEphemeral
            ? 'channel-ephemeral-msg'
            : activeThreadRootId && !isThreadRootCard
              ? `channel-thread-reply-${msg.id}`
              : 'channel-message'
        }
        data-sender-type={msg.senderType}
        data-self={isSelf ? 'true' : 'false'}
        className={`flex w-full items-start ${isSelf ? 'justify-end' : 'justify-start'}`}
      >
        {cardNode}
      </div>
      {isThreadRootCard ? (
        <div className="my-3 flex items-center gap-3" data-testid="channel-thread-divider">
          <span className="h-px flex-1 bg-(--biu-color-bg-muted)" />
          <span className="text-[11.5px] font-medium text-(--biu-color-text-subtle)">
            {threadRepliesCount > 0
              ? t('message.threadRepliesCount', { count: threadRepliesCount })
              : t('message.threadEmptyHint')}
          </span>
          <span className="h-px flex-1 bg-(--biu-color-bg-muted)" />
        </div>
      ) : null}
    </div>
  )
})
