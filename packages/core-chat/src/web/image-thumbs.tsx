import { useState } from 'react'
import { ImageLightbox as SharedImageLightbox } from '@biu/biu-ui'
import { useT } from '@biu/public-i18n/react'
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
  const image = images[index]
  if (!image) return null
  const canNavigate = images.length > 1
  return (
    <SharedImageLightbox
      src={image.url}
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
  const [preview, setPreview] = useState<number | null>(null)
  if (!images.length) return null
  return (
    <>
      <div className="composer-image-row" data-testid="composer-image-thumbs">
        {images.map((image, index) => (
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
        <ImageLightbox images={images} index={preview} onClose={() => setPreview(null)} onIndex={setPreview} />
      ) : null}
    </>
  )
}
