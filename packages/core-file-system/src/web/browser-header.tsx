import { lazy, memo, Suspense, type RefObject } from 'react'
import { useT } from '@biu/public-i18n/react'
import { EllipsisHorizontalIcon } from '@heroicons/react/24/outline'
import { emitAppEvent } from '@biu/web-client/app-events'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import type { CollectionSchema, DbRecord } from '@biu/type-file-system'
import { CrumbTrail } from './crumb-trail.tsx'
import type { Crumb, CrumbTarget } from './sidebar-nav.ts'
import type { QueryField } from './query-menus.tsx'
import type { SavedView } from './saved-view.ts'
import { EXPAND_SHELL_SIDEBAR_EVENT, INSPECTOR_TOGGLE_EVENT } from './fsdb-events.ts'
import { UiGlyph } from './nav-glyphs.tsx'
import type { PagePrefs } from './page-width.ts'
import { FS_NAMESPACE } from './locales/index.ts'

const LayoutPrefsMenu = lazy(() => import('./layout-prefs-menu.tsx').then((m) => ({ default: m.LayoutPrefsMenu })))

export const BrowserHeader = memo(function BrowserHeader({
  sidebarGone,
  crumbs,
  canCreate,
  collectionPath,
  views,
  activeViewId,
  activeView,
  viewerAccountId,
  selected,
  detailId,
  detailRow,
  title,
  nested,
  localData,
  hideAccessRules,
  schema,
  filterFields,
  filterValueOptions,
  layoutOpen,
  layoutRef,
  inspectorOpen,
  pagePrefs,
  crumbRef,
  onCreateRecord,
  onAddEmptyView,
  onSelectView,
  onCrumbTarget,
  onToggleLayout,
  onCloseLayout,
}: {
  sidebarGone: boolean
  crumbs: Crumb[]
  canCreate: boolean
  collectionPath: string
  views: SavedView[]
  activeViewId: string | null
  activeView?: SavedView
  viewerAccountId?: string
  selected: DbRecord | null
  detailId: string | null
  detailRow: DbRecord | null
  title: string
  nested: boolean
  localData: boolean
  hideAccessRules?: boolean
  schema?: CollectionSchema
  filterFields?: QueryField[]
  filterValueOptions?: (field: QueryField) => Array<{ value: string; label: string }>
  layoutOpen: boolean
  layoutRef: RefObject<HTMLDivElement | null>
  inspectorOpen: boolean
  pagePrefs: PagePrefs
  crumbRef: RefObject<HTMLElement | null>
  onCreateRecord: () => void
  onAddEmptyView: () => void
  onSelectView: (view: SavedView) => void
  onCrumbTarget?: (target: CrumbTarget) => void
  onToggleLayout: () => void
  onCloseLayout: () => void
}) {
  const t = useT(FS_NAMESPACE)
  return (
    <header className="chat-view-header" data-biu-ignore>
      <div className="chat-view-header-left">
        {sidebarGone ? (
          <button
            type="button"
            className="chat-view-header-expand"
            title={t('browser.expandLeftSidebar')}
            aria-label={t('browser.expandLeftSidebar')}
            data-testid="header-sidebar-expand"
            onClick={() => emitAppEvent(EXPAND_SHELL_SIDEBAR_EVENT)}
          >
            <UiGlyph icon="chevron-double-right" />
          </button>
        ) : null}
        <CrumbTrail
          crumbs={crumbs}
          canCreateView
          canCreateRecord={canCreate}
          onCreate={(kind) => {
            if (kind === 'record') onCreateRecord()
            else onAddEmptyView()
          }}
          onPick={(target) => {
            if (target.kind === 'view' && target.collection === collectionPath) {
              const view = views.find((item) => item.id === target.viewId)
              if (view) onSelectView(view)
              return
            }
            onCrumbTarget?.(target)
          }}
          navRef={crumbRef}
        />
      </div>
      <div className="chat-view-header-right">
        <div className="fsdb-layout-wrap" ref={layoutRef}>
          <button
            type="button"
            className={`chat-view-header-expand${layoutOpen ? ' is-active' : ''}`}
            title={t('browser.settings')}
            aria-label={t('browser.settings')}
            aria-haspopup="menu"
            aria-expanded={layoutOpen}
            data-testid="fsdb-layout-toggle"
            onClick={onToggleLayout}
          >
            <EllipsisHorizontalIcon aria-hidden className="size-4" />
          </button>
          {layoutOpen ? (
            <HeadlessDismiss onDismiss={onCloseLayout} insideRef={layoutRef}>
              <Suspense fallback={null}>
                <LayoutPrefsMenu prefs={pagePrefs} />
              </Suspense>
            </HeadlessDismiss>
          ) : null}
        </div>
        <button
          type="button"
          className={`chat-view-header-expand${inspectorOpen ? ' is-active' : ''}`}
          title={inspectorOpen ? t('browser.collapseInspector') : t('browser.openInspector')}
          aria-label={inspectorOpen ? t('browser.collapseInspector') : t('browser.openInspector')}
          aria-pressed={inspectorOpen}
          data-testid="fsdb-inspector-toggle"
          onClick={() => emitAppEvent(INSPECTOR_TOGGLE_EVENT)}
        >
          <UiGlyph icon={inspectorOpen ? 'chevron-double-right' : 'chevron-double-left'} />
        </button>
      </div>
    </header>
  )
})
