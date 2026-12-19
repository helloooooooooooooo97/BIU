import { useLocale, useT } from '@biu/public-i18n/react'
import { ChatCount } from '@biu/biu-ui/chat-count'
import { SidebarFold } from '@biu/biu-ui/sidebar-fold'
import { ChevronRightIcon, PlusIcon, StarIcon } from '@heroicons/react/24/outline'
import { SidebarRow, SidebarRowMain } from '@biu/web-session-view/sidebar-row'
import { TrashGlyph } from '@biu/web-session-view/trash-glyph'
import type { CollectionInfo } from '@biu/type-file-system'
import { collectionNoun } from '../../catalog-views.ts'
import { localizeSeededViewName } from '../../shared/locales/index.ts'
import { FS_NAMESPACE } from '../locales/index.ts'
import { TableGlyph, ViewModeGlyph } from '../nav-glyphs.tsx'
import { pickDomAttrs, viewPickId } from '../pick-dom.ts'
import type { SavedView } from '../saved-view.ts'
import { isViewStarred, loadActiveViewId, type StarredView } from '../view-storage.ts'
import { SectionHead, ViewStatusIcons, makeViewRowDelete, onSidebarRowClick } from './sidebar-shared.tsx'

export type CollectionRowsSharedProps = {
  openTables: Record<string, boolean>
  litPath: string
  litViewId: string | null
  starredViews: StarredView[]
  isCloudSpace: boolean
  myAccountId: string
  membersById: ReadonlyMap<string, { name?: string }>
  viewsFor: (path: string) => SavedView[]
  onToggleTableOpen: (tableStateKey: string) => void
  onRevealTable: (tableStateKey: string, path: string, viewId?: string) => void
  onAddViewForTable: (tableStateKey: string, path: string) => void
  onOpenView: (path: string, viewId: string) => void
  onDeleteView: (view: SavedView, path?: string) => void
  onToggleStar: (path: string, viewId: string) => void
}

export function CollectionTableRows({
  rows,
  group = 'system',
  openTables,
  litPath,
  litViewId,
  starredViews,
  isCloudSpace,
  myAccountId,
  membersById,
  viewsFor,
  onToggleTableOpen,
  onRevealTable,
  onAddViewForTable,
  onOpenView,
  onDeleteView,
  onToggleStar,
}: CollectionRowsSharedProps & {
  rows: CollectionInfo[]
  group?: 'user' | 'system' | 'public'
}) {
  const locale = useLocale()
  const t = useT(FS_NAMESPACE)

  return (
    <>
      {rows.map((table) => {
        const name = collectionNoun(table)
        const tableStateKey = `${group}:${table.path}`
        const open = openTables[tableStateKey] ?? false
        const listed = viewsFor(table.path)
        const tableActive = table.path === litPath
        return (
          <div key={`${group}:${table.path}`} className="flex min-w-0 flex-col gap-px" data-collection-kind={group}>
            <div
              className={`sidebar-group-head${tableActive ? ' is-active' : ''}`}
              aria-current={tableActive ? 'page' : undefined}
              onClick={onSidebarRowClick}
            >
              <div
                className="flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md text-left text-[14px] font-medium tracking-normal text-inherit"
                title={name}
                aria-expanded={open}
                {...pickDomAttrs('collection', table.path, name, { path: table.path })}
              >
                <button
                  type="button"
                  className="grid size-6 shrink-0 place-items-center border-0 bg-transparent p-0 text-inherit"
                  title={open ? t('sidebar.collapseTable', { name }) : t('sidebar.expandTable', { name })}
                  aria-label={open ? t('sidebar.collapseTable', { name }) : t('sidebar.expandTable', { name })}
                  aria-expanded={open}
                  data-testid={`sidebar-toggle-table-${table.path}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    onToggleTableOpen(tableStateKey)
                  }}
                >
                  <span className="sidebar-rail-icon sidebar-group-fold">
                    <span className="sidebar-group-fold-face">
                      <TableGlyph icon={table.view?.icon} />
                    </span>
                    <span className="sidebar-group-fold-chevron">
                      <ChevronRightIcon
                        className={`size-4 shrink-0 opacity-80 sidebar-chevron${open ? ' is-open' : ''}`}
                      />
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left font-medium text-inherit outline-none hover:text-(--biu-color-text) focus-visible:ring-1 focus-visible:ring-(--biu-color-border)"
                  onClick={() =>
                    onRevealTable(
                      tableStateKey,
                      table.path,
                      loadActiveViewId(table.path, listed) ?? listed[0]?.id,
                    )
                  }
                >
                  {name}
                </button>
              </div>
              <ChatCount count={listed.length} />
              <button
                type="button"
                className="sidebar-add"
                title={t('sidebar.addViewUnder', { name })}
                aria-label={t('sidebar.addViewUnder', { name })}
                data-testid={`sidebar-add-view-${table.path}`}
                onClick={(event) => {
                  event.stopPropagation()
                  onAddViewForTable(tableStateKey, table.path)
                }}
              >
                <PlusIcon className="size-4 shrink-0" />
              </button>
            </div>
            <SidebarFold open={open} className="sidebar-session-list min-w-0">
              {listed.map((view) => {
                const starred = isViewStarred(starredViews, table.path, view.id)
                const active = table.path === litPath && view.id === litViewId
                return (
                  <div key={view.id} className="min-w-0">
                    <SidebarRow
                      active={active}
                      pinned={starred}
                      onClick={onSidebarRowClick}
                      attrs={pickDomAttrs('view', viewPickId(table.path, view.id), view.name, { path: table.path })}
                      main={
                        <SidebarRowMain>
                          <span className="grid size-6 shrink-0 place-items-center" aria-hidden>
                            <ViewModeGlyph mode={view.mode} />
                          </span>
                          <button
                            type="button"
                            className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left font-medium text-inherit"
                            onClick={() => onOpenView(table.path, view.id)}
                          >
                            {localizeSeededViewName(view.name, table.path, view.id, locale)}
                          </button>
                        </SidebarRowMain>
                      }
                      trail={
                        <ViewStatusIcons
                          view={view}
                          tablePath={table.path}
                          isCloudSpace={isCloudSpace}
                          myAccountId={myAccountId}
                          membersById={membersById}
                        />
                      }
                      onDelete={makeViewRowDelete(table.path, view, listed, onDeleteView)}
                      deleteLabel={t('sidebar.deleteItem', { label: view.name })}
                      deleteIcon={<TrashGlyph className="size-4 shrink-0" />}
                      onStar={() => onToggleStar(table.path, view.id)}
                      starOn={starred}
                      starLabel={
                        starred
                          ? t('sidebar.unstarItem', { label: view.name })
                          : t('sidebar.starItem', { label: view.name })
                      }
                      starIcon={<StarIcon className="size-4 shrink-0" />}
                    />
                  </div>
                )
              })}
            </SidebarFold>
          </div>
        )
      })}
    </>
  )
}

export function SidebarCollectionSections({
  userTables,
  publicTables,
  systemTables,
  userOpen,
  publicOpen,
  onToggleUserOpen,
  onTogglePublicOpen,
  ...shared
}: CollectionRowsSharedProps & {
  userTables: CollectionInfo[]
  publicTables: CollectionInfo[]
  systemTables: CollectionInfo[]
  userOpen: boolean
  publicOpen: boolean
  onToggleUserOpen: () => void
  onTogglePublicOpen: () => void
}) {
  const t = useT(FS_NAMESPACE)
  return (
    <>
      <section className="min-w-0">
        <SectionHead
          label={t('sidebar.coreData')}
          count={userTables.length}
          open={userOpen}
          title={t('sidebar.toggleCoreData')}
          testId="sidebar-user-home"
          onToggle={onToggleUserOpen}
        />
        <SidebarFold open={userOpen}>
          <div className="flex min-w-0 flex-col gap-px" data-testid="sidebar-user-collections">
            {userTables.length ? (
              <CollectionTableRows rows={userTables} group="user" {...shared} />
            ) : (
              <div className="px-1 py-1 text-[12px] text-(--biu-color-text-subtle)">{t('sidebar.noCoreData')}</div>
            )}
          </div>
        </SidebarFold>
      </section>

      <section className="min-w-0">
        <SectionHead
          label={t('sidebar.publicData')}
          count={publicTables.length}
          open={publicOpen}
          title={t('sidebar.togglePublicData')}
          testId="sidebar-public-home"
          onToggle={onTogglePublicOpen}
        />
        <SidebarFold open={publicOpen}>
          <div className="flex min-w-0 flex-col gap-px" data-testid="sidebar-public-collections">
            {publicTables.length ? (
              <CollectionTableRows rows={publicTables} group="public" {...shared} />
            ) : (
              <div className="px-1 py-1 text-[12px] text-(--biu-color-text-subtle)">{t('sidebar.noPublicData')}</div>
            )}
          </div>
        </SidebarFold>
      </section>

      <section className="min-w-0">
        <SectionHead label={t('sidebar.systemData')} count={systemTables.length} title={t('sidebar.systemDataTip')} />
        <div className="flex min-w-0 flex-col gap-px" data-testid="sidebar-system-collections">
          <CollectionTableRows rows={systemTables} {...shared} />
        </div>
      </section>
    </>
  )
}
