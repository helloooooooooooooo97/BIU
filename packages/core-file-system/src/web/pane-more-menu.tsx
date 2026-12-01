import { useState, useSyncExternalStore } from 'react'
import { AdjustmentsHorizontalIcon, ChevronLeftIcon, StarIcon } from '@heroicons/react/16/solid'
import { AnchorMenu } from '@biu/biu-ui/anchor-menu'
import { LayoutPrefsMenu } from './layout-prefs-menu.tsx'
import { getPagePrefs, getPageWidthVersion, subscribePageWidth } from './page-width.ts'
import { getStarredViews, getStarredViewsVersion, isViewStarred, loadViews, persistStarredViews, subscribeStarredViews, toggleStarredView } from './view-storage.ts'

export function PaneConfigMenuItem() {
  useSyncExternalStore(subscribePageWidth, getPageWidthVersion, () => 0)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  return (
    <>
      <button
        type="button"
        role="menuitem"
        className="fsdb-detail-more-item"
        aria-haspopup="menu"
        aria-expanded={Boolean(anchor)}
        data-testid="fsdb-pane-config"
        onClick={(event) => {
          const btn = event.currentTarget
          setAnchor((prev) => (prev ? null : btn))
        }}
      >
        <AdjustmentsHorizontalIcon aria-hidden />
        布局配置
        <ChevronLeftIcon aria-hidden className="fsdb-detail-more-caret" />
      </button>
      {anchor ? (
        <AnchorMenu
          anchor={anchor}
          onClose={() => setAnchor(null)}
          className="fsdb-detail-more-menu"
          role="menu"
          minWidth={220}
          placement="left"
          zIndex={210}
          inside={(node) => anchor.contains(node)}
        >
          <LayoutPrefsMenu prefs={getPagePrefs()} className="is-anchored" />
        </AnchorMenu>
      ) : null}
    </>
  )
}

export function ViewPaneMenu({
  collectionPath,
  viewId,
  buttonClassName = 'chat-view-header-expand',
}: {
  collectionPath: string
  viewId?: string | null
  buttonClassName?: string
}) {
  useSyncExternalStore(subscribeStarredViews, getStarredViewsVersion, () => 0)
  if (!viewId) return null
  const starred = isViewStarred(getStarredViews(), collectionPath, viewId)
  return (
    <button
      type="button"
      className={`${buttonClassName}${starred ? ' is-active is-starred' : ''}`}
      title={starred ? '取消收藏' : '收藏'}
      aria-label={starred ? '取消收藏' : '收藏'}
      aria-pressed={starred}
      data-testid="fsdb-view-star"
      onClick={() => {
        persistStarredViews(
          toggleStarredView(
            getStarredViews(),
            collectionPath,
            viewId,
            loadViews(collectionPath).find((item) => item.id === viewId)?.name,
          ),
        )
      }}
    >
      <StarIcon aria-hidden className={starred ? 'size-4 text-amber-500 is-starred' : 'size-4'} />
    </button>
  )
}
