import { ArrowUturnLeftIcon, DocumentIcon } from '@heroicons/react/24/outline'
import { ImageThumbs } from '@biu/core-chat/image-thumbs'
import { useT } from '@biu/public-i18n/react'
import { resolveAssetUrl } from '@biu/web-client/workspace-transport'
import type { ChannelAttachment, ChannelMessageView } from '../../shared/channel-types.ts'
import { CHANNELS_I18N_NS } from '../locales/index.ts'

type ChannelComposerAttachmentBarProps = {
  replyTo: ChannelMessageView | null
  onClearReplyTo: () => void
  fileAttachments: ChannelAttachment[]
  imageAttachments: ChannelAttachment[]
  uploadingFiles: number
  previewUrls: Record<string, string>
  onRemoveFileAttachment: (id: string) => void
  onRemoveImageAttachment: (index: number) => void
}

export function ChannelComposerAttachmentBar({
  replyTo,
  onClearReplyTo,
  fileAttachments,
  imageAttachments,
  uploadingFiles,
  previewUrls,
  onRemoveFileAttachment,
  onRemoveImageAttachment,
}: ChannelComposerAttachmentBarProps) {
  const t = useT(CHANNELS_I18N_NS)

  return (
    <>
      {/* 引用回复 & 非图片文件附件 chip */}
      {replyTo || fileAttachments.length > 0 || uploadingFiles > 0 ? (
        <div className="composer-tool-chips flex-wrap" aria-label={t('composer.attachmentsAndReplyAria')}>
          {replyTo ? (
            <button
              type="button"
              className="composer-tool-chip max-w-full"
              title={t('composer.cancelReplyTitle')}
              data-testid="channel-reply-chip"
              onClick={onClearReplyTo}
            >
              <ArrowUturnLeftIcon className="size-3 shrink-0" />
              <span className="truncate">
                {t('composer.replyPreview', {
                  sender: replyTo.senderName,
                  text: replyTo.text.slice(0, 60),
                })}
              </span>
              <span aria-hidden>×</span>
            </button>
          ) : null}
          {fileAttachments.map((att) => (
            <span
              key={att.id}
              className="composer-tool-chip max-w-[220px]"
              data-testid={`composer-attachment-${att.id}`}
            >
              <DocumentIcon className="size-3.5 shrink-0" />
              <span className="truncate">{att.name}</span>
              <button
                type="button"
                className="cursor-pointer border-0 bg-transparent p-0 leading-none text-current opacity-70 hover:opacity-100"
                aria-label={t('composer.removeAttachmentAria', { name: att.name })}
                onClick={() => onRemoveFileAttachment(att.id)}
              >
                ×
              </button>
            </span>
          ))}
          {uploadingFiles > 0 ? (
            <span className="composer-tool-chip text-(--biu-color-text-subtle)">
              {t('composer.uploadingFiles', { count: uploadingFiles })}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* 图片附件：优先使用本地 blob 预览（与 Agent 输入框一致），同时兼容云端签名 URL */}
      {imageAttachments.length > 0 ? (
        <ImageThumbs
          images={imageAttachments.map((att) => ({
            name: att.name,
            mime: att.mime,
            url: previewUrls[att.id] || resolveAssetUrl(att.url),
          }))}
          onRemove={onRemoveImageAttachment}
        />
      ) : null}
    </>
  )
}
