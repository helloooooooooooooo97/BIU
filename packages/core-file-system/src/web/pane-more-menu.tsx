import { useState } from 'react'
import { AdjustmentsHorizontalIcon, ChevronLeftIcon } from '@heroicons/react/24/outline'
import { AnchorMenu } from '@biu/biu-ui/anchor-menu'
import { useT } from '@biu/public-i18n/react'
import { LayoutPrefsMenu } from './layout-prefs-menu.tsx'
import { FS_NAMESPACE } from './locales/index.ts'
import { usePagePrefs } from './page-width.ts'

export function PaneConfigMenuItem() {
  const t = useT(FS_NAMESPACE)
  const pagePrefs = usePagePrefs()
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
        {t('layout.paneConfig')}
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
