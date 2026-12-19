import { writeStorageString } from '@biu/web-client/client-storage'
import { useT } from '@biu/public-i18n/react'
import { memo, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { ChevronDoubleLeftIcon } from '@heroicons/react/24/outline'
import { FSDB_CHANGE_EVENT, parseFsdbChange, type CollectionInfo, type DbRecord } from '@biu/type-file-system'
import { SidebarBrandLockup } from '@biu/public-mascot'
import { useSidebarCollapseStore } from '@biu/web-session-view'
import type { DataScope } from '../catalog-views.ts'
import { paintCollectionViews } from './collection-nav.ts'
import { sortDataCollections } from './database-path.ts'
import { rememberInspectorWorkingView } from './inspector-db-route.ts'
import { FS_NAMESPACE } from './locales/index.ts'
import { useMemberDirectory } from './person-cell.tsx'
import type { SavedView } from './saved-view.ts'
import { toggleExpandedViewKey } from './sidebar-nav.ts'
import { useStarredRecords, useStarredViews } from './starred-storage.ts'
import {
  activeViewStorageKey,
  getStarredViews,
  getViewOrderVersion,
  loadViews,
  persistStarredViews,
  pullSavedViews,
  subscribeViewOrder,
  subscribeViews,
  toggleStarredView,
} from './view-storage.ts'
import { SidebarCollectionSections } from './data-sidebar/collection-table-rows.tsx'
import { FavoritesSection } from './data-sidebar/favorites-section.tsx'
import {
  DATA_SECTION_FAV,
  DATA_SECTION_PUBLIC,
  DATA_SECTION_USER,
  invalidatePreviewCacheForPath,
} from './data-sidebar/preview-cache.ts'
import { DataIconRail, useCloudCreatorContext } from './data-sidebar/sidebar-shared.tsx'
import { deriveStarredEntries, useStarredHydration } from './data-sidebar/use-starred-hydration.ts'

export { DataIconRail }

export const DataSidebar = memo(function DataSidebar({
  tables,
  collectionPath,
  title,
  views,
  activeViewId,
  onOpenTable,
  onApplyView,
  onDeleteView,
  onAddView,
  onOpenRecord,
  expandedViewKey: expandedViewKeyProp,
  onExpandedViewKeyChange,
  onCollapse,
  framed,
}: {
  tables: CollectionInfo[]
  collectionPath: string
  title: string
  views: SavedView[]
  activeViewId: string | null
  onOpenTable?: (path: string, viewId?: string) => void
  onApplyView: (view: SavedView) => void
  onDeleteView: (view: SavedView, path?: string) => void
  onAddView: (path?: string, scope?: DataScope) => void
  onOpenRecord?: (path: string, view: SavedView, recordId: string, row?: DbRecord) => void
  expandedViewKey?: string | null
  onExpandedViewKeyChange?: (key: string | null) => void
  onCollapse?: () => void
  framed?: boolean
}) {
  const t = useT(FS_NAMESPACE)
  const { listedTables, userTables, publicTables, systemTables } = useMemo(() => {
    const visible = tables.filter((table) => table.view?.sidebar !== false)
    const raw = visible.length
      ? visible
      : ([{ path: collectionPath, label: title, view: { title } }] as CollectionInfo[])
    const { user, public: pub, system } = sortDataCollections(raw)
    return {
      listedTables: [...user, ...pub, ...system],
      userTables: user,
      publicTables: pub,
      systemTables: system,
    }
  }, [collectionPath, tables, title])

  const [openTables, setOpenTables] = useState<Record<string, boolean>>({})
  const toggleTableOpen = (tableStateKey: string) => {
    setOpenTables((prev) => ({ ...prev, [tableStateKey]: !prev[tableStateKey] }))
  }
  const [pendingPick, setPendingPick] = useState<{ path: string; viewId: string } | null>(null)
  useEffect(() => {
    if (!pendingPick) return
    if (pendingPick.path === collectionPath && pendingPick.viewId === activeViewId) setPendingPick(null)
  }, [activeViewId, collectionPath, pendingPick])

  const litPath = pendingPick?.path ?? collectionPath
  const litViewId = pendingPick?.viewId ?? activeViewId
  const viewOrderVersion = useSyncExternalStore(subscribeViewOrder, getViewOrderVersion, () => 0)
  const starredViews = useStarredViews()
  const starredRecords = useStarredRecords()
  const collapsedSections = useSidebarCollapseStore((state) => state.collapsed)
  const toggleSection = useSidebarCollapseStore((state) => state.toggle)
  const favOpen = collapsedSections[DATA_SECTION_FAV] !== true
  const userOpen = collapsedSections[DATA_SECTION_USER] !== true
  const publicOpen = collapsedSections[DATA_SECTION_PUBLIC] !== true
  const [expandedViewKeyLocal, setExpandedViewKeyLocal] = useState<string | null>(null)
  const expandedViewKey = expandedViewKeyProp !== undefined ? expandedViewKeyProp : expandedViewKeyLocal
  const [viewsTick, setViewsTick] = useState(0)
  const tablePathsKey = listedTables.map((table) => table.path).join('\0')
  const starredPathsKey = starredViews.map((item) => `${item.path}\0${item.viewId}`).join('\n')

  useEffect(() => {
    const paths = tablePathsKey.split('\0').filter(Boolean)
    const starredPaths = [...new Set(starredViews.map((item) => item.path).filter(Boolean))]
    let live = true
    const bump = () => {
      if (live) setViewsTick((n) => n + 1)
    }
    if (starredPaths.length) {
      void pullSavedViews(starredPaths, { force: true }).then(bump, bump)
    }
    if (paths.length) {
      void pullSavedViews(paths, { idle: true }).then((changed) => {
        if (live && changed) bump()
      }, bump)
    }
    return () => {
      live = false
    }
  }, [starredPathsKey, tablePathsKey])

  useEffect(() => subscribeViews(() => setViewsTick((n) => n + 1)), [])

  useEffect(() => {
    const onChange = (event: Event) => {
      const change = parseFsdbChange(event)
      if (change.scope === 'tags') return
      if (change.scope === 'views') {
        const changedPath = 'path' in change ? (change.path ?? '') : ''
        if (changedPath) {
          void pullSavedViews([changedPath], { force: true }).then(
            () => setViewsTick((n) => n + 1),
            () => setViewsTick((n) => n + 1),
          )
        } else {
          setViewsTick((n) => n + 1)
        }
        return
      }
      const changedPath = 'path' in change ? (change.path ?? '') : ''
      invalidatePreviewCacheForPath(changedPath)
    }
    window.addEventListener(FSDB_CHANGE_EVENT, onChange)
    return () => window.removeEventListener(FSDB_CHANGE_EVENT, onChange)
  }, [])

  const viewsByPath = useMemo(() => {
    const map = new Map<string, SavedView[]>()
    if (viewsTick < 0 || viewOrderVersion < 0) return map
    for (const table of listedTables) {
      const path = table.path
      const stored = loadViews(path)
      const user = stored.length ? stored : path === collectionPath ? views : stored
      map.set(path, paintCollectionViews(path, tables, user))
    }
    return map
  }, [collectionPath, listedTables, tables, viewOrderVersion, views, viewsTick])

  function viewsFor(path: string) {
    const hit = viewsByPath.get(path)
    if (hit) return hit
    const stored = loadViews(path)
    const user = stored.length ? stored : path === collectionPath ? views : stored
    return paintCollectionViews(path, tables, user)
  }

  const { starredRows, starredRecordRows } = deriveStarredEntries({
    listedTables,
    starredViews,
    starredRecords,
    viewsFor,
  })

  useStarredHydration({
    favOpen,
    listedTables,
    starredPathsKey,
    starredRecords,
    starredRecordRows,
    views,
    viewsTick,
    viewsFor,
  })

  const { isCloud: isCloudSpace, myAccountId } = useCloudCreatorContext()
  const membersById = useMemberDirectory(isCloudSpace)

  function toggleStar(path: string, viewId: string) {
    const view = viewsFor(path).find((item) => item.id === viewId)
    persistStarredViews(toggleStarredView(getStarredViews(), path, viewId, view?.name))
  }

  function openView(path: string, viewId: string) {
    setPendingPick({ path, viewId })
    try {
      writeStorageString(activeViewStorageKey(path), viewId)
    } catch {
      /* ignore */
    }
    rememberInspectorWorkingView(path, viewId)
    if (path === collectionPath) {
      const view =
        loadViews(path).find((item) => item.id === viewId) ?? viewsFor(path).find((item) => item.id === viewId)
      if (view) onApplyView(view)
    }
    onOpenTable?.(path, viewId)
  }

  function toggleViewPreview(key: string) {
    const next = toggleExpandedViewKey(expandedViewKey, key)
    if (onExpandedViewKeyChange) onExpandedViewKeyChange(next)
    else setExpandedViewKeyLocal(next)
  }

  function openRecord(path: string, view: SavedView, recordId: string, row?: DbRecord) {
    onOpenRecord?.(path, view, recordId, row)
  }

  function revealTable(_tableStateKey: string, path: string, viewId?: string) {
    if (viewId) setPendingPick({ path, viewId })
    onOpenTable?.(path, viewId)
  }

  function addViewForTable(tableStateKey: string, path: string) {
    setOpenTables((prev) => ({ ...prev, [tableStateKey]: true }))
    onAddView(path)
  }

  const body = (
    <div className="fsdb-views-full min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-3">
      <div className="mt-2 space-y-1.5">
        <FavoritesSection
          favOpen={favOpen}
          onToggleFavOpen={() => toggleSection(DATA_SECTION_FAV)}
          starredRecordRows={starredRecordRows}
          starredRows={starredRows}
          litPath={litPath}
          litViewId={litViewId}
          expandedViewKey={expandedViewKey}
          isCloudSpace={isCloudSpace}
          myAccountId={myAccountId}
          membersById={membersById}
          viewsFor={viewsFor}
          onToggleViewPreview={toggleViewPreview}
          onOpenRecord={openRecord}
          onOpenView={openView}
          onDeleteView={onDeleteView}
          onToggleStar={toggleStar}
        />

        <SidebarCollectionSections
          userTables={userTables}
          publicTables={publicTables}
          systemTables={systemTables}
          userOpen={userOpen}
          publicOpen={publicOpen}
          onToggleUserOpen={() => toggleSection(DATA_SECTION_USER)}
          onTogglePublicOpen={() => toggleSection(DATA_SECTION_PUBLIC)}
          openTables={openTables}
          litPath={litPath}
          litViewId={litViewId}
          starredViews={starredViews}
          isCloudSpace={isCloudSpace}
          myAccountId={myAccountId}
          membersById={membersById}
          viewsFor={viewsFor}
          onToggleTableOpen={toggleTableOpen}
          onRevealTable={revealTable}
          onAddViewForTable={addViewForTable}
          onOpenView={openView}
          onDeleteView={onDeleteView}
          onToggleStar={toggleStar}
        />
      </div>
    </div>
  )

  const rail = <DataIconRail tables={listedTables} collectionPath={collectionPath} onOpenTable={onOpenTable} />
  if (framed) {
    return (
      <div className="fsdb-views flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" aria-label={t('browser.data')}>
        {body}
        {rail}
      </div>
    )
  }

  return (
    <aside
      className="app-side-bar fsdb-views flex min-h-0 flex-col overflow-hidden border-r border-(--biu-color-border) bg-(--biu-color-bg-subtle)"
      aria-label={t('browser.data')}
    >
      <div className="app-side-bar-head app-side-bar-head-brand" data-biu-ignore>
        <SidebarBrandLockup />
        <button
          type="button"
          className="chat-view-header-expand"
          title={t('browser.collapseLeftSidebar')}
          aria-label={t('browser.collapseLeftSidebar')}
          data-testid="sidebar-collapse"
          onClick={onCollapse}
        >
          <ChevronDoubleLeftIcon aria-hidden className="size-4" />
        </button>
      </div>
      {body}
      {rail}
    </aside>
  )
})
