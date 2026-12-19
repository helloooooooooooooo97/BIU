import { useState, type ReactNode, type RefObject } from 'react'
import { HEADLESS_DISMISS_IGNORE } from '@biu/biu-ui/headless-dismiss'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import type { FsDetailBarProps, FsDetailTools } from '@biu/type-file-system/ui'
import { Cog6ToothIcon } from '@heroicons/react/24/outline'
import { DEFAULT_RECORD_PROP_VIEW_ID } from '@biu/type-file-system/record-views'
import { useT } from '@biu/public-i18n/react'
import { EDITOR_DETAIL_TOOLS } from '../editor-content-views.ts'
import { EDITOR_I18N_NS } from '../locales/index.ts'
import {
  DetailBarRow,
  type DetailContentModeItem,
  type DetailSettingsTab,
  type EffectiveDetailViews,
} from './detail-bar-shared.tsx'
import { PropViewAccordion } from './prop-view-accordion.tsx'
import { ContentViewAccordion } from './content-view-accordion.tsx'

export interface DetailSettingsPopoverProps {
  path: string
  record: FsDetailBarProps['record']
  open: boolean
  settingsTab: DetailSettingsTab
  onOpenSettings: () => void
  onCloseSettings: () => void
  onChangeTab: (tab: DetailSettingsTab) => void
  configRef: RefObject<HTMLDivElement | null>
  propRef: RefObject<HTMLDivElement | null>
  modeRef: RefObject<HTMLDivElement | null>
  sortRef: RefObject<HTMLDivElement | null>
  filterRef: RefObject<HTMLDivElement | null>
  propViewId: string
  activePropLabel: string
  listedPropViews: EffectiveDetailViews['propViews']
  propCustom: boolean
  onSelectPropView: (next: string) => void | Promise<void>
  contentId: string
  activeContentLabel: string
  builtinModes: DetailContentModeItem[]
  listedContentViews: EffectiveDetailViews['contentViews']
  contentCustom: boolean
  onSelectContentView: (next: string) => void
  externalView: EffectiveDetailViews['externalView']
  fallback: string
  editingExternalLayout: boolean
  canEditExternalView: boolean
  externalViewReadOnly: boolean
  onDisableInheritExternal: () => void
  configMenu?: ReactNode
  columnMenu?: ReactNode
  propsList: Array<{ key: string; label: string }>
  visibleKeys: string[]
  onVisiblePropertyKeys?: (keys: string[]) => void
  onHiddenPropertyKeys?: (keys: string[]) => void
  detailTools: FsDetailTools
  activeLayout: EffectiveDetailViews['activeLayout']
  filterOn: boolean
  currentSort: string
  sortOn: boolean
  onPatchLayout: (patch: {
    contentViewId?: string
    sort?: EffectiveDetailViews['activeLayout']['sort']
    filterKinds?: string[]
  }) => Promise<void>
}

export function DetailSettingsPopover({
  path,
  record,
  open,
  settingsTab,
  onOpenSettings,
  onCloseSettings,
  onChangeTab,
  configRef,
  propRef,
  modeRef,
  sortRef,
  filterRef,
  propViewId,
  activePropLabel,
  listedPropViews,
  propCustom,
  onSelectPropView,
  contentId,
  activeContentLabel,
  builtinModes,
  listedContentViews,
  contentCustom,
  onSelectContentView,
  externalView,
  fallback,
  editingExternalLayout,
  canEditExternalView,
  externalViewReadOnly,
  onDisableInheritExternal,
  configMenu,
  columnMenu,
  propsList,
  visibleKeys,
  onVisiblePropertyKeys,
  onHiddenPropertyKeys,
  detailTools,
  activeLayout,
  filterOn,
  currentSort,
  sortOn,
  onPatchLayout,
}: DetailSettingsPopoverProps) {
  const t = useT(EDITOR_I18N_NS)
  const [openAcc, setOpenAcc] = useState<'content' | 'prop' | null>(null)

  const settingsTabs: Array<{ id: DetailSettingsTab; label: string; dot?: boolean }> = [
    { id: 'view', label: t('detailBar.tabView'), dot: propCustom || contentCustom },
    { id: 'columns', label: t('detailBar.tabColumns') },
    ...(detailTools.filters?.length ? [{ id: 'filter' as const, label: t('detailBar.tabFilter'), dot: filterOn }] : []),
    ...(detailTools.sorts?.length ? [{ id: 'sort' as const, label: t('detailBar.tabSort'), dot: sortOn }] : []),
  ]

  return (
    <div className="tasks-filter-btn-wrap" ref={configRef}>
      <button
        type="button"
        className={`tasks-refresh tasks-rbar-btn${open ? ' is-active' : ''}`}
        aria-label={t('detailBar.viewSettings')}
        title={t('detailBar.viewSettings')}
        data-testid="fsdb-detail-view-settings-btn"
        onClick={() => {
          if (open) {
            onCloseSettings()
          } else {
            onOpenSettings()
          }
        }}
      >
        <Cog6ToothIcon aria-hidden className="size-[15px]" />
      </button>
      {open ? (
        <HeadlessPopover
          open
          anchorRef={configRef}
          onOpenChange={(next) => {
            if (!next) onCloseSettings()
          }}
          align="end"
          sideOffset={6}
          zIndex={200}
          ignoreSelector={`${HEADLESS_DISMISS_IGNORE}, [data-fsdb-col-flyout], [data-fsdb-col-tag-trigger], .fsdb-query-drag-overlay, [data-fsdb-sort-overlay], .fsdb-detail-more-menu`}
          inside={(node) =>
            Boolean(
              (node instanceof Node &&
                (configRef.current?.contains(node) ||
                  propRef.current?.contains(node) ||
                  modeRef.current?.contains(node) ||
                  sortRef.current?.contains(node) ||
                  filterRef.current?.contains(node))) ||
                (node instanceof Element &&
                  node.closest(
                    '[data-fsdb-col-flyout], [data-fsdb-col-tag-trigger], .fsdb-query-drag-overlay, [data-fsdb-sort-overlay], .fsdb-detail-more-menu',
                  )),
            )
          }
        >
          <div className="fsdb-page fsdb-query-flyout">
            <div className="fsdb-vset" role="dialog" aria-label={t('detailBar.viewSettings')} data-testid="fsdb-detail-view-settings">
              <div className="fsdb-vset-tabs" role="tablist">
                {settingsTabs.map((item) => {
                  const active = settingsTab === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className={`fsdb-vset-tab${active ? ' is-active' : ''}`}
                      onClick={() => {
                        setOpenAcc(null)
                        onChangeTab(item.id)
                      }}
                    >
                      <span>{item.label}</span>
                      {item.dot ? <span className="fsdb-vset-tab-dot" aria-hidden /> : null}
                    </button>
                  )
                })}
              </div>
              <div className="fsdb-vset-body">
                {externalViewReadOnly &&
                externalView &&
                (settingsTab === 'view' || (settingsTab === 'columns' && Boolean(columnMenu))) ? (
                  <div
                    className="fsdb-vset-readonly-banner"
                    data-testid="fsdb-detail-external-readonly-banner"
                    role="status"
                    style={{
                      padding: '8px 10px',
                      marginBottom: 8,
                      borderRadius: 8,
                      background: 'var(--bg-subtle, rgba(255,255,255,0.04))',
                      fontSize: 12,
                      lineHeight: 1.5,
                      color: 'var(--text-muted, #9aa0a6)',
                    }}
                  >
                    <div>
                      {externalView.locked
                        ? t('detailBar.externalLockedNotice', { view: externalView.viewName })
                        : t('detailBar.externalReadOnlyNotice', { view: externalView.viewName })}
                    </div>
                    <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="fsdb-vset-mode-add"
                        data-testid="fsdb-detail-disable-inherit-btn"
                        onClick={onDisableInheritExternal}
                      >
                        <span>{t('detailBar.disableInheritAction')}</span>
                      </button>
                    </div>
                  </div>
                ) : null}
                {editingExternalLayout && canEditExternalView && externalView && settingsTab === 'view' ? (
                  <div
                    className="fsdb-vset-readonly-banner"
                    data-testid="fsdb-detail-external-sync-banner"
                    role="status"
                    style={{
                      padding: '6px 10px',
                      marginBottom: 8,
                      borderRadius: 8,
                      background: 'var(--bg-subtle, rgba(255,255,255,0.04))',
                      fontSize: 11,
                      lineHeight: 1.45,
                      color: 'var(--text-muted, #9aa0a6)',
                    }}
                  >
                    <div>{t('detailBar.externalSyncNotice', { view: externalView.viewName })}</div>
                    <div style={{ display: 'flex', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="fsdb-vset-mode-add"
                        data-testid="fsdb-detail-disable-inherit-btn"
                        onClick={onDisableInheritExternal}
                      >
                        <span>{t('detailBar.disableInheritAction')}</span>
                      </button>
                    </div>
                  </div>
                ) : null}
                {settingsTab === 'view' ? (
                  <>
                    <PropViewAccordion
                      path={path}
                      record={record}
                      fallback={fallback}
                      activeLayoutId={activeLayout.id}
                      propViewId={propViewId}
                      activePropLabel={activePropLabel}
                      listedPropViews={listedPropViews}
                      externalView={externalView}
                      editingExternalLayout={editingExternalLayout}
                      canEditExternalView={canEditExternalView}
                      readOnly={externalViewReadOnly}
                      isOpen={openAcc === 'prop'}
                      onToggleOpen={() => setOpenAcc((prev) => (prev === 'prop' ? null : 'prop'))}
                      onCloseAcc={() => setOpenAcc(null)}
                      onCloseSettings={onCloseSettings}
                      onSelectPropView={onSelectPropView}
                    />
                    <ContentViewAccordion
                      path={path}
                      record={record}
                      fallback={fallback}
                      activeLayoutId={activeLayout.id}
                      contentId={contentId}
                      activeContentLabel={activeContentLabel}
                      builtinModes={builtinModes}
                      listedContentViews={listedContentViews}
                      externalView={externalView}
                      editingExternalLayout={editingExternalLayout}
                      canEditExternalView={canEditExternalView}
                      readOnly={externalViewReadOnly}
                      isOpen={openAcc === 'content'}
                      onToggleOpen={() => setOpenAcc((prev) => (prev === 'content' ? null : 'content'))}
                      onCloseAcc={() => setOpenAcc(null)}
                      onCloseSettings={onCloseSettings}
                      onSelectContentView={onSelectContentView}
                    />
                    {configMenu ? (
                      <div className="fsdb-group-panel-section">
                        {configMenu}
                      </div>
                    ) : null}
                  </>
                ) : null}

                {settingsTab === 'columns' ? (
                  propViewId === DEFAULT_RECORD_PROP_VIEW_ID ? (
                    columnMenu ? (
                      externalViewReadOnly ? (
                        <div
                          aria-disabled="true"
                          data-testid="fsdb-detail-columns-readonly"
                          style={{ pointerEvents: 'none', opacity: 0.55 }}
                        >
                          {columnMenu}
                        </div>
                      ) : (
                        columnMenu
                      )
                    ) : (
                      <div className="fsdb-col-menu-list">
                        {propsList.length ? (
                          propsList.map((item) => (
                            <DetailBarRow
                              key={item.key}
                              label={item.label}
                              on={visibleKeys.includes(item.key)}
                              switchControl
                              onToggle={() => {
                                const has = visibleKeys.includes(item.key)
                                const next = has ? visibleKeys.filter((key) => key !== item.key) : [...visibleKeys, item.key]
                                onVisiblePropertyKeys?.(next)
                                onHiddenPropertyKeys?.(propsList.map((prop) => prop.key).filter((key) => !next.includes(key)))
                              }}
                            />
                          ))
                        ) : (
                          <div className="tasks-viewdd-empty">{t('detailBar.noHideableProps')}</div>
                        )}
                      </div>
                    )
                  ) : (
                    <div className="tasks-viewdd-empty">{t('detailBar.onlyTableProps')}</div>
                  )
                ) : null}

                {settingsTab === 'filter' && detailTools.filters?.length ? (
                  <>
                    <div className="fsdb-query-head">
                      <span className="fsdb-query-head-title">{t('detailBar.filterSettings')}</span>
                      <span className="fsdb-query-head-toggle">
                        <span className="fsdb-query-toggle-label">{filterOn ? t('detailBar.filterActive') : t('detailBar.filterInactive')}</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={filterOn}
                          aria-label={t('detailBar.enableFilterAria')}
                          className={`fsdb-group-switch${filterOn ? ' is-on' : ''}`}
                          onClick={() => {
                            if (filterOn) {
                              void onPatchLayout({ filterKinds: [] })
                            } else if (detailTools.filters?.[0]) {
                              void onPatchLayout({ filterKinds: [detailTools.filters[0].id] })
                            }
                          }}
                        >
                          <span className="fsdb-group-switch-thumb" />
                        </button>
                      </span>
                    </div>
                    <DetailBarRow
                      label={
                        detailTools.filters === EDITOR_DETAIL_TOOLS.filters
                          ? t('detailTools.filterAll')
                          : detailTools.filterAllLabel || t('detailBar.all')
                      }
                      on={!filterOn}
                      onToggle={() => void onPatchLayout({ filterKinds: [] })}
                    />
                    {detailTools.filters.map((item) => {
                      const selected = activeLayout.filterKinds
                      return (
                        <DetailBarRow
                          key={item.id}
                          label={item.label}
                          on={selected.includes(item.id)}
                          switchControl
                          onToggle={() => {
                            const has = selected.includes(item.id)
                            const next = has ? selected.filter((key) => key !== item.id) : [...selected, item.id]
                            void onPatchLayout({ filterKinds: next })
                          }}
                        />
                      )
                    })}
                  </>
                ) : null}

                {settingsTab === 'sort' && detailTools.sorts?.length ? (
                  <>
                    <div className="fsdb-query-head">
                      <span className="fsdb-query-head-title">{t('detailBar.sortSettings')}</span>
                    </div>
                    {detailTools.sorts.map((item) => (
                      <DetailBarRow
                        key={item.id}
                        label={item.label}
                        on={currentSort === item.id}
                        onToggle={() => void onPatchLayout({ sort: item.id as EffectiveDetailViews['activeLayout']['sort'] })}
                      />
                    ))}
                  </>
                ) : null}
              </div>
            </div>
          </div>
        </HeadlessPopover>
      ) : null}
    </div>
  )
}
