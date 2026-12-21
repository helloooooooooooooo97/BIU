import { useState, useSyncExternalStore } from 'react'
import { ImageLightbox as SharedImageLightbox } from '@biu/biu-ui'
import { useT } from '@biu/public-i18n/react'
import { getWorkspaceEndpoint, resolveAssetUrl, subscribeWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import { CHAT_I18N_NS } from './locales/index.ts'

export type ChatImage = {
  name: string
  mime: string
  url: string
}

export function ImageLightbox({
  images,
  index,
  onClose,
  onIndex,
}: {
  images: Array<{ url: string; name: string }>
  index: number
  onClose: () => void
  onIndex: (index: number) => void
}) {
  const workspaceEndpoint = useSyncExternalStore(
    subscribeWorkspaceEndpoint,
    getWorkspaceEndpoint,
    getWorkspaceEndpoint,
  )
  const image = images[index]
  if (!image) return null
  const resolvedUrl = workspaceEndpoint ? resolveAssetUrl(image.url) : image.url
  const canNavigate = images.length > 1
  return (
    <SharedImageLightbox
      src={resolvedUrl}
      alt={image.name}
      aria-label={image.name}
      testId="chat-image-preview"
      onClose={onClose}
      onPrev={canNavigate ? () => onIndex((index - 1 + images.length) % images.length) : undefined}
      onNext={canNavigate ? () => onIndex((index + 1) % images.length) : undefined}
    />
  )
}

export function ImageThumbs({
  images,
  onRemove,
}: {
  images: ChatImage[]
  onRemove?: (index: number) => void
}) {
  const t = useT(CHAT_I18N_NS)
  const workspaceEndpoint = useSyncExternalStore(
    subscribeWorkspaceEndpoint,
    getWorkspaceEndpoint,
    getWorkspaceEndpoint,
  )
  const [preview, setPreview] = useState<number | null>(null)
  if (!images.length) return null
  const resolvedImages = images.map((image) => ({
    ...image,
    url: workspaceEndpoint ? resolveAssetUrl(image.url) : image.url,
  }))
  return (
    <>
      <div className="composer-image-row" data-testid="composer-image-thumbs">
        {resolvedImages.map((image, index) => (
          <div key={`${image.name}-${index}`} className="composer-image-thumb-wrap">
            <button
              type="button"
              className="composer-image-thumb"
              aria-label={image.name}
              onClick={() => setPreview(index)}
            >
              <img src={image.url} alt="" />
            </button>
            {onRemove ? (
              <button
                type="button"
                className="composer-image-remove"
                title={t('composer.removeImage')}
                aria-label={t('composer.removeNamedImage', { name: image.name })}
                onClick={() => onRemove(index)}
              >
                ×
              </button>
            ) : null}
          </div>
        ))}
      </div>
      {preview != null ? (
        <ImageLightbox images={resolvedImages} index={preview} onClose={() => setPreview(null)} onIndex={setPreview} />
      ) : null}
    </>
  )
}
