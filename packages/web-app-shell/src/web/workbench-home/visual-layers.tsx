import { memo, useEffect, useState } from 'react'
import type { ResolvedHomeBackdrop } from '../home-backdrop.ts'
import { recentBannerSrcDoc } from './helpers.ts'
import type { RecentCardBanner } from './types.ts'

export const RecentCardCover = memo(function RecentCardCover({
  kind,
  banner,
}: {
  kind: 'page' | 'record' | 'view' | 'session'
  banner?: RecentCardBanner
}) {
  const [imgBroken, setImgBroken] = useState(false)
  const imageUrl = banner?.kind === 'image' ? banner.url : ''
  useEffect(() => {
    setImgBroken(false)
  }, [imageUrl])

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
        {!imgBroken ? (
          <img
            className="workbench-home-recent-cover-img"
            src={banner.url}
            alt=""
            draggable={false}
            loading="lazy"
            referrerPolicy="no-referrer"
            style={{ objectPosition: `50% ${banner.positionY}%` }}
            onError={() => setImgBroken(true)}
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
  const [imgBroken, setImgBroken] = useState(false)
  const imageUrl = backdrop.imageUrl ?? ''
  useEffect(() => {
    setImgBroken(false)
  }, [imageUrl])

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
          {backdrop.imageUrl && !imgBroken ? (
            <img
              className="workbench-home-backdrop-img"
              src={backdrop.imageUrl}
              alt=""
              draggable={false}
              referrerPolicy="no-referrer"
              style={{ objectPosition: `50% ${backdrop.positionY}%` }}
              onError={() => setImgBroken(true)}
            />
          ) : null}
        </div>
      )}
      <div className="workbench-home-backdrop-scrim" />
    </div>
  )
})
