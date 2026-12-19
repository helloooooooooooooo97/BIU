import { memo, useLayoutEffect, useState, type ReactNode } from 'react'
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
} from '@heroicons/react/24/outline'
import { HeadlessDismiss, ImageLightbox } from '@biu/biu-ui'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { overlayPortalRoot } from '@biu/biu-ui/overlay-portal'
import { useT } from '@biu/public-i18n/react'
import { resolveAssetUrl } from '@biu/web-client/workspace-transport'
import type { ChannelMemberView, ChannelMessageView } from '../shared/channel-types.ts'
import { toggleChannelPinMessage, toggleChannelSaveMessage } from './channel-store.ts'
import { CHANNELS_I18N_NS } from './locales/index.ts'

const SKELETON_ROWS = [
  { name: 'w-20', line1: 'w-[76%]', line2: 'w-[48%]' },
  { name: 'w-24', line1: 'w-[84%]', line2: 'w-[62%]' },
  { name: 'w-16', line1: 'w-[68%]', line2: '' },
  { name: 'w-24', line1: 'w-[80%]', line2: 'w-[54%]' },
]

export const ChannelLoadingSkeleton = memo(function ChannelLoadingSkeleton() {
  const t = useT(CHANNELS_I18N_NS)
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
      <span className="sr-only">{t('skeleton.loadingMessages')}</span>
    </div>
  )
})

function ChannelMenuItem({
  testId,
  danger,
  icon,
  label,
  onClose,
  onRun,
}: {
  testId?: string
  danger?: boolean
  icon: ReactNode
  label: string
  onClose: () => void
  onRun: () => void
}) {
  return (
    <button
      type="button"
      role="menuitem"
      data-testid={testId}
      className={`flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] hover:bg-(--biu-color-bg-popover-hover) ${danger ? 'text-(--biu-color-danger)' : 'text-(--biu-color-text)'}`}
      onClick={() => {
        onClose()
        onRun()
      }}
    >
      {icon}
      <span>{label}</span>
    </button>
  )
}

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
  const t = useT(CHANNELS_I18N_NS)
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
        <ChannelMenuItem
          icon={<ArrowUturnLeftIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />}
          label={t('message.menuReply')}
          onClose={onClose}
          onRun={() => onReply(targetMsg)}
        />
        <ChannelMenuItem
          icon={<Square2StackIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />}
          label={t('message.menuCopy')}
          onClose={onClose}
          onRun={() => {
            if (targetMsg.text.trim()) void copyTextToClipboard(targetMsg.text)
          }}
        />
        <ChannelMenuItem
          testId={`channel-msg-pin-${targetMsg.id}`}
          icon={<BookmarkIcon className={`size-3.5 shrink-0 ${targetMsg.pinnedAt ? 'text-amber-500' : 'text-(--biu-color-icon)'}`} />}
          label={targetMsg.pinnedAt ? t('message.menuUnpin') : t('message.menuPin')}
          onClose={onClose}
          onRun={() => void toggleChannelPinMessage(channelId, targetMsg.id)}
        />
        <ChannelMenuItem
          testId={`channel-msg-save-${targetMsg.id}`}
          icon={<StarIcon className={`size-3.5 shrink-0 ${targetMsg.savedByMe ? 'text-amber-400' : 'text-(--biu-color-icon)'}`} />}
          label={targetMsg.savedByMe ? t('message.menuUnsave') : t('message.menuSave')}
          onClose={onClose}
          onRun={() => void toggleChannelSaveMessage(channelId, targetMsg.id)}
        />
        <ChannelMenuItem
          testId={`channel-msg-to-page-${targetMsg.id}`}
          icon={<DocumentPlusIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />}
          label={t('message.menuSaveAsPage')}
          onClose={onClose}
          onRun={() => onSaveAsPage(targetMsg)}
        />
        {mIsOwnAgent ? (
          <ChannelMenuItem
            testId={`channel-msg-sync-${targetMsg.id}`}
            icon={
              syncedMsgIds[targetMsg.id] ? (
                <CheckIcon className="size-3.5 shrink-0 text-emerald-500" />
              ) : (
                <BookmarkSquareIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
              )
            }
            label={syncedMsgIds[targetMsg.id] ? t('message.menuSyncedTo1v1') : t('message.menuSyncTo1v1')}
            onClose={onClose}
            onRun={() => onSyncToAgent(targetMsg)}
          />
        ) : null}
        {mCanEdit ? (
          <ChannelMenuItem
            testId={`channel-msg-edit-${targetMsg.id}`}
            icon={<PencilSquareIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />}
            label={t('message.menuEdit')}
            onClose={onClose}
            onRun={() => onStartEdit(targetMsg)}
          />
        ) : null}
        {mCanRecall ? (
          <ChannelMenuItem
            testId={`channel-msg-recall-${targetMsg.id}`}
            danger
            icon={<ArrowUturnLeftIcon className="size-3.5 shrink-0" />}
            label={t('message.recall')}
            onClose={onClose}
            onRun={() => onRecall(targetMsg)}
          />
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
  const t = useT(CHANNELS_I18N_NS)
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
            {t('lightbox.downloadOriginal')}
          </a>
          <button
            type="button"
            className="cursor-pointer rounded bg-white/15 px-2 py-0.5 text-white hover:bg-white/25"
            onClick={onClose}
          >
            {t('common.close')}
          </button>
        </div>
      }
    />
  )
})
