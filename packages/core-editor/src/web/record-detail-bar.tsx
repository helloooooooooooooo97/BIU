import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { FsDetailBarProps } from '@biu/type-file-system/ui'
import { EyeSlashIcon, FunnelIcon } from '@heroicons/react/24/outline'
import { usePageFind } from './editor-view-state.ts'
import { useStickyToolbar } from './sticky-toolbar.ts'
import { useToolbarOverflow } from '@biu/core-file-system/toolbar-overflow'
import { SandboxKindIcon } from '@biu/web-sandbox/kind-icon'
import {
  DEFAULT_RECORD_PROP_VIEW_ID,
  HIDDEN_CONTENT_VIEW_ID,
  SOURCE_RECORD_PROP_VIEW_ID,
} from '@biu/type-file-system/record-views'
import { recordContentFallback, useDatabaseUi } from '@biu/core-file-system/database-ui'
import { useT } from '@biu/public-i18n/react'
import { EDITOR_CONTENT_VIEWS, EDITOR_DETAIL_TOOLS } from './editor-content-views.ts'
import { EDITOR_I18N_NS } from './locales/index.ts'
import {
  clearDetailSessionOverride,
  patchExternalDetailLayout,
  setDetailSessionOverride,
  setExternalDefaultDetailLayout,
  useEffectiveRecordDetailViews,
} from '@biu/core-file-system/view-detail-template'
import { loadRecordLayouts, patchActiveRecordLayout, setRecordInheritExternalView } from '@biu/core-file-system/record-layouts'
import { hydrateRecordViewCatalog, useRecordViewCatalog } from '@biu/core-file-system/record-view-catalog'
import { selectViewCatalog, selectedViewCatalogId } from '@biu/core-file-system/view-catalog'
import {
  HIDDEN_MODE,
  propPresentIcon,
  type DetailLayoutItem,
  type DetailSettingsTab,
} from './record-detail-bar/detail-bar-shared.tsx'
import { LayoutMenu } from './record-detail-bar/layout-menu.tsx'
import { DetailSettingsPopover } from './record-detail-bar/detail-settings-popover.tsx'
import { ToolbarActions } from './record-detail-bar/toolbar-actions.tsx'

export function RecordDetailBar({
  record,
  schema,
  collectionPath,
  hiddenPropertyKeys = [],
  onHiddenPropertyKeys,
  visiblePropertyKeys,
  onVisiblePropertyKeys,
  columnMenu,
  onRetry,
  onHistory,
  configMenu,
  share,
  shareLabel,
}: FsDetailBarProps) {
  const t = useT(EDITOR_I18N_NS)
  const find = usePageFind(record.id)
  const path = String(collectionPath ?? '').trim()
  const fallback = recordContentFallback(path)
  const catalog = useRecordViewCatalog(path, record.id)
  const effective = useEffectiveRecordDetailViews(path, record, fallback)
  const { layouts, activeLayout, propViews: listedPropViews, contentViews: listedContentViews, externalView, inheritExternalView } = effective
  const ui = useDatabaseUi()
  const uiKey = useSyncExternalStore(
    (fn) => (ui ? ui.subscribe(fn) : () => undefined),
    () =>
      ui
        ? `${ui.contentViews(path).map((item) => item.id).join(',')}|${ui.detailTools(path).sorts?.length ?? 0}|${ui.detailTools(path).filters?.length ?? 0}|${ui.detailTools(path).Search ? 1 : 0}`
        : '',
  )
  const registeredModes = ui && uiKey !== null ? ui.contentViews(path) : EDITOR_CONTENT_VIEWS
  const detailTools = ui && uiKey !== null ? ui.detailTools(path) : EDITOR_DETAIL_TOOLS
  const [open, setOpen] = useState<string | null>(null)
  const [settingsTab, setSettingsTab] = useState<DetailSettingsTab>('view')
  const modeRef = useRef<HTMLDivElement>(null)
  const propRef = useRef<HTMLDivElement>(null)
  const sortRef = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLDivElement>(null)
  const configRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const bindToolbar = useToolbarOverflow(toolbarRef)
  useStickyToolbar(toolbarRef)

  const contentId = effective.contentViewId || selectedViewCatalogId(path, record, 'views')
  const builtinModes = [...registeredModes, HIDDEN_MODE]
  const contentMode = listedContentViews.find((item) => item.id === contentId)
    ? { id: contentId, label: listedContentViews.find((item) => item.id === contentId)!.name, Icon: SandboxKindIcon }
    : (builtinModes.find((item) => item.id === contentId) ?? registeredModes[0] ?? HIDDEN_MODE)
  const CurrentIcon = contentMode.Icon ?? EyeSlashIcon

  const livePropId = effective.propViewId
  const propSandbox = listedPropViews.find((item) => item.id === livePropId)
  const propViewId = livePropId === HIDDEN_CONTENT_VIEW_ID || livePropId === SOURCE_RECORD_PROP_VIEW_ID
    ? livePropId
    : propSandbox
      ? propSandbox.id
      : DEFAULT_RECORD_PROP_VIEW_ID
  const PropIcon = propPresentIcon(propViewId)

  const filterOn = activeLayout.filterKinds.length > 0
  const rawSort = activeLayout.sort
  const defaultSortId = detailTools.sorts?.[0]?.id ?? 'doc'
  const currentSort = detailTools.sorts?.some((item) => item.id === rawSort) ? rawSort : defaultSortId
  const sortOn = currentSort !== defaultSortId
  const propsList = Object.entries(schema?.fields ?? {})
    .filter(([key, field]) => key !== 'emoji' && key !== schema?.labelField && field.type !== 'file')
    .map(([key, field]) => ({ key, label: field.label ?? key }))
  const visibleKeys = visiblePropertyKeys ?? propsList.map((item) => item.key).filter((key) => !hiddenPropertyKeys.includes(key))

  const editingExternalLayout = Boolean(effective.isInheriting && externalView && activeLayout.source === 'view')
  const canEditExternalView = Boolean(externalView?.canEdit && externalView?.patchView)
  const externalViewReadOnly = Boolean(editingExternalLayout && !canEditExternalView)

  function disableInheritExternal() {
    if (!externalView) return
    clearDetailSessionOverride(externalView.viewId, path, record.id)
    void setRecordInheritExternalView(path, record.id, false)
  }

  async function setPropView(next: string) {
    if (editingExternalLayout && externalView) {
      if (!canEditExternalView) return
      clearDetailSessionOverride(externalView.viewId, path, record.id)
      patchExternalDetailLayout(externalView, activeLayout.id, { propViewId: next }, fallback)
      return
    }
    selectViewCatalog(path, record, 'propViews', next)
  }

  function selectContentView(next: string) {
    if (editingExternalLayout && externalView) {
      if (!canEditExternalView) return
      clearDetailSessionOverride(externalView.viewId, path, record.id)
      patchExternalDetailLayout(externalView, activeLayout.id, { contentViewId: next }, fallback)
      return
    }
    selectViewCatalog(path, record, 'views', next)
  }

  function selectLayoutItem(item: DetailLayoutItem) {
    if (effective.isInheriting && externalView) {
      if (item.source === 'view') {
        if (!canEditExternalView) return
        clearDetailSessionOverride(externalView.viewId, path, record.id)
        setExternalDefaultDetailLayout(externalView, item.id)
        return
      }
      setDetailSessionOverride(externalView.viewId, path, record.id, {
        layoutId: item.id,
        propViewId: item.propViewId,
        contentViewId: item.contentViewId,
      })
      return
    }
    selectViewCatalog(path, record, 'layouts', item.id)
  }

  async function patchLayout(patch: { contentViewId?: string; sort?: typeof activeLayout.sort; filterKinds?: string[] }) {
    await patchActiveRecordLayout(path, record.id, patch, fallback)
  }

  useEffect(() => {
    setOpen(null)
  }, [path, record.id])

  useEffect(() => {
    hydrateRecordViewCatalog(path, record.id, {
      views: record.views,
      propViews: record.propViews,
      layouts: record.layouts,
    })
    void loadRecordLayouts(path, record.id, record.layouts, fallback)
  }, [path, record.id, record.views, record.propViews, record.layouts, fallback])

  const toggle = (next: string) => setOpen((prev) => (prev === next ? null : next))
  const openSettingsTab = (tab: DetailSettingsTab) => {
    if (open === 'settings' && settingsTab === tab) {
      setOpen(null)
      return
    }
    setSettingsTab(tab)
    setOpen('settings')
  }
  const propCustom = propViewId !== DEFAULT_RECORD_PROP_VIEW_ID
  const contentCustom = contentId !== (registeredModes[0]?.id ?? '')
  const activeContentLabel =
    builtinModes.find((item) => item.id === contentId)?.label ??
    listedContentViews.find((item) => item.id === contentId)?.name ??
    t('view.doc')
  const activePropLabel =
    propViewId === DEFAULT_RECORD_PROP_VIEW_ID
      ? t('view.table')
      : propViewId === SOURCE_RECORD_PROP_VIEW_ID
        ? t('view.source')
        : propViewId === HIDDEN_CONTENT_VIEW_ID
          ? t('view.hidden')
          : (listedPropViews.find((item) => item.id === propViewId)?.name ?? t('view.table'))

  return (
    <div
      className="tasks-toolbar"
      ref={bindToolbar}
      data-testid="fsdb-page-detail-bar"
      data-biu-ignore
      onMouseDown={(event) => {
        const target = event.target as HTMLElement
        if (target.closest('input,textarea,select,[contenteditable="true"]')) return
        if (target.closest('button,[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]')) {
          event.preventDefault()
        }
      }}
    >
      <div className="tasks-toolbar-left">
        <LayoutMenu
          path={path}
          record={record}
          fallback={fallback}
          layouts={layouts}
          activeLayout={activeLayout}
          externalView={externalView}
          inheritExternalView={inheritExternalView}
          canEditExternalView={canEditExternalView}
          propViewId={propViewId}
          contentId={contentId}
          recordPropViews={catalog.propViews}
          recordContentViews={catalog.views}
          open={open === 'view'}
          onToggle={() => toggle('view')}
          onClose={() => setOpen(null)}
          onSelectLayout={selectLayoutItem}
        />
      </div>
      <div className={`tasks-toolbar-right${find.open ? ' is-searching' : ''}`}>
        {detailTools.Search ? <detailTools.Search record={record} collectionPath={path} /> : null}
        {!find.open ? (
          <>
            {propCustom ? (
              <div className="tasks-sort-wrap" ref={propRef}>
                <button
                  type="button"
                  className={`tasks-sort-btn is-active${open === 'settings' && settingsTab === 'view' ? ' is-custom' : ''}`}
                  aria-label={t('detailBar.propDisplay')}
                  title={t('detailBar.propDisplay')}
                  data-testid="page-prop-view"
                  onClick={() => openSettingsTab('view')}
                >
                  <PropIcon aria-hidden className="size-[14px]" />
                </button>
              </div>
            ) : null}
            {contentCustom ? (
              <div className="tasks-sort-wrap" ref={modeRef}>
                <button
                  type="button"
                  className={`tasks-sort-btn is-active${open === 'settings' && settingsTab === 'view' ? ' is-custom' : ''}`}
                  aria-label={t('detailBar.viewMode')}
                  title={t('detailBar.presentation')}
                  onClick={() => openSettingsTab('view')}
                >
                  <CurrentIcon aria-hidden className="size-[14px]" />
                </button>
              </div>
            ) : null}
            {detailTools.sorts?.length && sortOn ? (
              <div className="tasks-sort-wrap" ref={sortRef}>
                <button
                  type="button"
                  className="tasks-sort-btn is-active is-custom"
                  aria-label={t('detailBar.tabSort')}
                  title={t('detailBar.tabSort')}
                  onClick={() => openSettingsTab('sort')}
                >
                  <span aria-hidden className="fsdb-ui-glyph" data-icon="sort" />
                  <span className="tasks-sort-dot" aria-hidden />
                </button>
              </div>
            ) : null}
            {detailTools.filters?.length && filterOn ? (
              <div className="tasks-filter-btn-wrap" ref={filterRef}>
                <button
                  type="button"
                  className="tasks-refresh tasks-rbar-btn is-active"
                  aria-label={t('detailBar.tabFilter')}
                  title={t('detailBar.tabFilter')}
                  onClick={() => openSettingsTab('filter')}
                >
                  <FunnelIcon aria-hidden className="size-[14px]" />
                  <span className="tasks-filter-dot" aria-hidden />
                </button>
              </div>
            ) : null}
            <DetailSettingsPopover
              path={path}
              record={record}
              open={open === 'settings'}
              settingsTab={settingsTab}
              onOpenSettings={() => {
                setSettingsTab('view')
                setOpen('settings')
              }}
              onCloseSettings={() => setOpen(null)}
              onChangeTab={setSettingsTab}
              configRef={configRef}
              propRef={propRef}
              modeRef={modeRef}
              sortRef={sortRef}
              filterRef={filterRef}
              propViewId={propViewId}
              activePropLabel={activePropLabel}
              listedPropViews={listedPropViews}
              propCustom={propCustom}
              onSelectPropView={setPropView}
              contentId={contentId}
              activeContentLabel={activeContentLabel}
              builtinModes={builtinModes}
              listedContentViews={listedContentViews}
              contentCustom={contentCustom}
              onSelectContentView={selectContentView}
              externalView={externalView}
              fallback={fallback}
              editingExternalLayout={editingExternalLayout}
              canEditExternalView={canEditExternalView}
              externalViewReadOnly={externalViewReadOnly}
              onDisableInheritExternal={disableInheritExternal}
              configMenu={configMenu}
              columnMenu={columnMenu}
              propsList={propsList}
              visibleKeys={visibleKeys}
              onVisiblePropertyKeys={onVisiblePropertyKeys}
              onHiddenPropertyKeys={onHiddenPropertyKeys}
              detailTools={detailTools}
              activeLayout={activeLayout}
              filterOn={filterOn}
              currentSort={currentSort}
              sortOn={sortOn}
              onPatchLayout={patchLayout}
            />
          </>
        ) : null}
        <ToolbarActions
          hidden={find.open}
          path={path}
          record={record}
          openMenu={open}
          onToggleMenu={toggle}
          onCloseMenu={() => setOpen(null)}
          share={share}
          shareLabel={shareLabel}
          onHistory={onHistory}
          onRetry={onRetry}
        />
      </div>
    </div>
  )
}
