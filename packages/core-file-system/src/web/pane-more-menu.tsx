import { useState, useSyncExternalStore } from 'react'
import { AdjustmentsHorizontalIcon, ChevronLeftIcon } from '@heroicons/react/16/solid'
import { AnchorMenu } from '@biu/biu-ui/anchor-menu'
import { LayoutPrefsMenu } from './layout-prefs-menu.tsx'
import { getPagePrefs, getPageWidthVersion, subscribePageWidth } from './page-width.ts'

export function PaneConfigMenuItem() {
  const pageWidthVersion = useSyncExternalStore(subscribePageWidth, getPageWidthVersion, () => 0)
  const pagePrefs = pageWidthVersion >= 0 ? getPagePrefs() : ({} as ReturnType<typeof getPagePrefs>)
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
          <LayoutPrefsMenu prefs={pagePrefs} className="is-anchored" />
        </AnchorMenu>
      ) : null}
    </>
  )
}
