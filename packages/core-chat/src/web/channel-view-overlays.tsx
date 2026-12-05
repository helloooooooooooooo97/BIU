import { memo, useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom'
import {
  ArrowUturnLeftIcon,
  BookmarkIcon,
  BookmarkSquareIcon,
  CheckIcon,
  DocumentPlusIcon,
  PencilSquareIcon,
  Square2StackIcon,
  StarIcon,
} from '@heroicons/react/16/solid'
import { HeadlessDismiss, ImageLightbox } from '@biu/biu-ui'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { overlayPortalRoot } from '@biu/biu-ui/overlay-portal'
import { resolveAssetUrl } from '@biu/biu-ui/workspace-transport'
import type { ChannelMemberView, ChannelMessageView } from '../shared/channel-types.ts'
import { toggleChannelPinMessage, toggleChannelSaveMessage } from './channel-store.ts'

const SKELETON_ROWS = [
  { name: 'w-20', line1: 'w-[76%]', line2: 'w-[48%]' },
  { name: 'w-24', line1: 'w-[84%]', line2: 'w-[62%]' },
  { name: 'w-16', line1: 'w-[68%]', line2: '' },
  { name: 'w-24', line1: 'w-[80%]', line2: 'w-[54%]' },
]

export const ChannelLoadingSkeleton = memo(function ChannelLoadingSkeleton() {
  return (
    <div
      className="biu-loading-delayed flex flex-col gap-5 py-3"
      data-testid="channel-loading-skeleton"
      aria-busy="true"
      aria-live="polite"
    >
      {SKELETON_ROWS.map((row, idx) => (
        <div key={idx} className="flex items-start gap-3">
          <div className="biu-skeleton-bar size-8 shrink-0 rounded-full" />
          <div className="flex min-w-0 flex-1 flex-col gap-2 pt-0.5">
            <div className="flex items-center gap-2">
              <div className={`biu-skeleton-bar h-3 ${row.name} rounded-md`} />
              <div className="biu-skeleton-bar h-2.5 w-10 rounded-md opacity-70" />
            </div>
            <div className={`biu-skeleton-bar h-3.5 ${row.line1} rounded-md`} />
            {row.line2 ? <div className={`biu-skeleton-bar h-3.5 ${row.line2} rounded-md`} /> : null}
          </div>
        </div>
      ))}
      <span className="sr-only">正在加载聊天记录</span>
    </div>
  )
})

export const ChannelMessageMenu = memo(function ChannelMessageMenu({
  channelId,
  msgMenu,
  myAccountId,
  canManageMembers,
  memberById,
  syncedMsgIds,
  onClose,
  onReply,
  onSaveAsPage,
  onSyncToAgent,
  onStartEdit,
  onRecall,
}: {
  channelId: string
  msgMenu: { msg: ChannelMessageView; anchor: HTMLElement } | null
  myAccountId: string
  canManageMembers: boolean
  memberById: Map<string, ChannelMemberView>
  syncedMsgIds: Record<string, boolean>
  onClose: () => void
  onReply: (msg: ChannelMessageView) => void
  onSaveAsPage: (msg: ChannelMessageView) => void
  onSyncToAgent: (msg: ChannelMessageView) => void
  onStartEdit: (msg: ChannelMessageView) => void
  onRecall: (msg: ChannelMessageView) => void
}) {
  const [menuEl, setMenuEl] = useState<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 })

  useLayoutEffect(() => {
    const anchor = msgMenu?.anchor
    if (!anchor || !menuEl) return
    let active = true
    const update = () => {
      void computePosition(anchor, menuEl, {
        placement: 'bottom-start',
        strategy: 'fixed',
        middleware: [offset(4), flip({ padding: 8 }), shift({ padding: 8 })],
      }).then(({ x, y }) => {
        if (!active) return
        setPos({ left: Math.round(x), top: Math.round(y) })
      })
    }
    const cleanup = autoUpdate(anchor, menuEl, update)
    return () => {
      active = false
      cleanup()
    }
  }, [menuEl, msgMenu?.anchor])

  if (!msgMenu) return null

  const targetMsg = msgMenu.msg
  const mIsAgent = targetMsg.senderType === 'agent'
  const mIsSelf =
    targetMsg.senderType === 'account' &&
    !targetMsg.ephemeralTo &&
    Boolean(myAccountId) &&
    targetMsg.senderId === myAccountId
  const mCanEdit = mIsSelf && !targetMsg.deletedAt
  const mCanRecall = !targetMsg.ephemeralTo && !targetMsg.deletedAt && (mIsSelf || canManageMembers)
  const mIsOwnAgent = mIsAgent && Boolean(memberById.get(`agent:${targetMsg.senderId}`)?.isOwn)

  return createPortal(
    <HeadlessDismiss
      onDismiss={onClose}
      inside={(node) => Boolean(msgMenu.anchor.contains(node))}
    >
      <div
        ref={setMenuEl}
        data-testid="channel-msg-more-menu"
        role="menu"
        style={{ top: pos.top, left: pos.left }}
        className="fixed z-50 w-44 rounded-[var(--biu-radius-popover)] border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover) p-1 shadow-(--biu-shadow-popover)"
      >
        <button
          type="button"
          role="menuitem"
          className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
          onClick={() => {
            onClose()
            onReply(targetMsg)
          }}
        >
          <ArrowUturnLeftIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
          <span>引用回复</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
          onClick={() => {
            onClose()
            if (targetMsg.text.trim()) void copyTextToClipboard(targetMsg.text)
          }}
        >
          <Square2StackIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
          <span>复制内容</span>
        </button>
        <button
          type="button"
          role="menuitem"
          data-testid={`channel-msg-pin-${targetMsg.id}`}
          className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
          onClick={() => {
            onClose()
            void toggleChannelPinMessage(channelId, targetMsg.id)
          }}
        >
          <BookmarkIcon className={`size-3.5 shrink-0 ${targetMsg.pinnedAt ? 'text-amber-500' : 'text-(--biu-color-icon)'}`} />
          <span>{targetMsg.pinnedAt ? '取消置顶' : '置顶消息'}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          data-testid={`channel-msg-save-${targetMsg.id}`}
          className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
          onClick={() => {
            onClose()
            void toggleChannelSaveMessage(channelId, targetMsg.id)
          }}
        >
          <StarIcon className={`size-3.5 shrink-0 ${targetMsg.savedByMe ? 'text-amber-400' : 'text-(--biu-color-icon)'}`} />
          <span>{targetMsg.savedByMe ? '取消收藏' : '收藏消息'}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          data-testid={`channel-msg-to-page-${targetMsg.id}`}
          className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
          onClick={() => {
            onClose()
            onSaveAsPage(targetMsg)
          }}
        >
          <DocumentPlusIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
          <span>存为页面</span>
        </button>
        {mIsOwnAgent ? (
          <button
            type="button"
            role="menuitem"
            data-testid={`channel-msg-sync-${targetMsg.id}`}
            className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
            onClick={() => {
              onClose()
              onSyncToAgent(targetMsg)
            }}
          >
            {syncedMsgIds[targetMsg.id] ? (
              <CheckIcon className="size-3.5 shrink-0 text-emerald-500" />
            ) : (
              <BookmarkSquareIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
            )}
            <span>{syncedMsgIds[targetMsg.id] ? '已同步到 1v1' : '同步到 1v1'}</span>
          </button>
        ) : null}
        {mCanEdit ? (
          <button
            type="button"
            role="menuitem"
            data-testid={`channel-msg-edit-${targetMsg.id}`}
            className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
            onClick={() => {
              onClose()
              onStartEdit(targetMsg)
            }}
          >
            <PencilSquareIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
            <span>编辑</span>
          </button>
        ) : null}
        {mCanRecall ? (
          <button
            type="button"
            role="menuitem"
            data-testid={`channel-msg-recall-${targetMsg.id}`}
            className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-danger) hover:bg-(--biu-color-bg-popover-hover)"
            onClick={() => {
              onClose()
              onRecall(targetMsg)
            }}
          >
            <ArrowUturnLeftIcon className="size-3.5 shrink-0" />
            <span>撤回消息</span>
          </button>
        ) : null}
      </div>
    </HeadlessDismiss>,
    overlayPortalRoot(msgMenu.anchor) ?? document.body,
  )
})

export const ChannelImageLightbox = memo(function ChannelImageLightbox({
  image,
  onClose,
}: {
  image: { url: string; name: string } | null
  onClose: () => void
}) {
  if (!image) return null
  const resolvedUrl = resolveAssetUrl(image.url)
  return (
    <ImageLightbox
      src={resolvedUrl}
      alt={image.name}
      aria-label={image.name}
      testId="channel-image-lightbox"
      onClose={onClose}
      caption={
        <div className="flex items-center gap-3 text-[12px] text-white/90">
          <span className="max-w-md truncate">{image.name}</span>
          <a href={resolvedUrl} download={image.name} className="underline hover:text-white">
            下载原图
          </a>
          <button
            type="button"
            className="cursor-pointer rounded bg-white/15 px-2 py-0.5 text-white hover:bg-white/25"
            onClick={onClose}
          >
            关闭
          </button>
        </div>
      }
    />
  )
})
