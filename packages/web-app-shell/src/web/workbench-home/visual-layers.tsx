import { memo } from 'react'
import type { ResolvedHomeBackdrop } from '../home-backdrop.ts'
import { recentBannerSrcDoc } from './helpers.ts'
import { useCachedImageUrl } from './image-cache.ts'
import type { RecentCardBanner } from './types.ts'

export const RecentCardCover = memo(function RecentCardCover({
  kind,
  banner,
}: {
  kind: 'page' | 'record' | 'view' | 'session'
  banner?: RecentCardBanner
}) {
  const imageUrl = banner?.kind === 'image' ? banner.url : undefined
  const cached = useCachedImageUrl(imageUrl)

  if (!banner) {
    return <div className={`workbench-home-recent-cover is-${kind}`} aria-hidden />
  }
  if (banner.kind === 'image') {
    return (
      <div
        className={`workbench-home-recent-cover is-${kind} has-banner`}
        style={banner.fallbackBg ? { background: banner.fallbackBg } : undefined}
        aria-hidden
      >
        {cached.src && !cached.failed ? (
          <img
            className="workbench-home-recent-cover-img"
            src={cached.src}
            alt=""
            draggable={false}
            loading={cached.isCached ? undefined : 'lazy'}
            decoding="async"
            referrerPolicy="no-referrer"
            style={{ objectPosition: `50% ${banner.positionY}%` }}
            onError={cached.handleError}
          />
        ) : null}
      </div>
    )
  }
  return (
    <div className={`workbench-home-recent-cover is-${kind} has-banner`} aria-hidden>
      <iframe
        className="workbench-home-recent-cover-frame"
        title=""
        srcDoc={recentBannerSrcDoc(banner.html)}
        sandbox={banner.kind === 'htmlframe' ? 'allow-scripts' : ''}
        tabIndex={-1}
        aria-hidden="true"
      />
    </div>
  )
})

export const HomeBackdropLayer = memo(function HomeBackdropLayer({
  backdrop,
}: {
  backdrop: ResolvedHomeBackdrop
}) {
  const cached = useCachedImageUrl(backdrop.isActive && backdrop.kind === 'image' ? backdrop.imageUrl : undefined)

  if (!backdrop.isActive) return null

  return (
    <div
      className={`workbench-home-backdrop is-kind-${backdrop.kind} is-mode-${backdrop.mode}`}
      data-testid="workbench-home-backdrop"
      data-backdrop-preset={backdrop.presetId}
      data-backdrop-mode={backdrop.mode}
      aria-hidden
    >
      {backdrop.kind === 'mesh' ? (
        <div className="workbench-home-backdrop-mesh" />
      ) : (
        <div
          className="workbench-home-backdrop-media"
          style={backdrop.fallbackBg ? { background: backdrop.fallbackBg } : undefined}
        >
          {cached.src && !cached.failed ? (
            <img
              className="workbench-home-backdrop-img"
              src={cached.src}
              alt=""
              draggable={false}
              decoding="async"
              referrerPolicy="no-referrer"
              style={{ objectPosition: `50% ${backdrop.positionY}%` }}
              onError={cached.handleError}
            />
          ) : null}
        </div>
      )}
      <div className="workbench-home-backdrop-scrim" />
    </div>
  )
})
