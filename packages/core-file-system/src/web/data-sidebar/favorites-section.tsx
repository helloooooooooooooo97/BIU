import { useState } from 'react'
import { useLocale, useT } from '@biu/public-i18n/react'
import { emitAppEvent } from '@biu/web-client/app-events'
import { ChatCount } from '@biu/biu-ui/chat-count'
import { SidebarFold } from '@biu/biu-ui/sidebar-fold'
import { ChevronRightIcon, PlusIcon, StarIcon } from '@heroicons/react/24/outline'
import { SidebarRow, SidebarRowMain } from '@biu/web-session-view/sidebar-row'
import { TrashGlyph } from '@biu/web-session-view/trash-glyph'
import { FSDB_CHANGE_EVENT, type CollectionInfo, type DbRecord } from '@biu/type-file-system'
import { collectionNoun } from '../../catalog-views.ts'
import { localizeSeededViewName } from '../../shared/locales/index.ts'
import { isRecordTreeCollection } from '../database-path.ts'
import { getDatabaseUi } from '../database-ui.ts'
import { FS_NAMESPACE } from '../locales/index.ts'
import { TableGlyph, ViewModeGlyph } from '../nav-glyphs.tsx'
import { pickDomAttrs, recordPickKind, viewPickId } from '../pick-dom.ts'
import { RecordMark, recordMarkStub } from '../record-mark.tsx'
import { cancelRecordPrefetch, prefetchRecordNow, scheduleRecordPrefetch } from '../record-prefetch.ts'
import type { SavedView } from '../saved-view.ts'
import {
  getStarredRecords,
  peekRecord,
  persistStarredRecords,
  starredRecordEmoji,
  starredRecordLabel,
  toggleStarredRecord,
  type StarredRecord,
} from '../view-storage.ts'
import {
  cachedDirectKidCount,
  createChildRecordSafe,
  invalidatePreviewCacheByPrefix,
} from './preview-cache.ts'
import { SectionHead, ViewStatusIcons, makeViewRowDelete, onSidebarRowClick } from './sidebar-shared.tsx'
import { ViewRecordPreview } from './view-record-preview.tsx'

export function FavoritesSection({
  favOpen,
  onToggleFavOpen,
  starredRecordRows,
  starredRows,
  litPath,
  litViewId,
  expandedViewKey,
  isCloudSpace,
  myAccountId,
  membersById,
  viewsFor,
  onToggleViewPreview,
  onOpenRecord,
  onOpenView,
  onDeleteView,
  onToggleStar,
}: {
  favOpen: boolean
  onToggleFavOpen: () => void
  starredRecordRows: Array<{ table: CollectionInfo; item: StarredRecord }>
  starredRows: Array<{ table: CollectionInfo; view: SavedView }>
  litPath: string
  litViewId: string | null
  expandedViewKey: string | null
  isCloudSpace: boolean
  myAccountId: string
  membersById: ReadonlyMap<string, { name?: string }>
  viewsFor: (path: string) => SavedView[]
  onToggleViewPreview: (key: string) => void
  onOpenRecord: (path: string, view: SavedView, recordId: string, row?: DbRecord) => void
  onOpenView: (path: string, viewId: string) => void
  onDeleteView: (view: SavedView, path?: string) => void
  onToggleStar: (path: string, viewId: string) => void
}) {
  const locale = useLocale()
  const t = useT(FS_NAMESPACE)
  const [sidebarCreateError, setSidebarCreateError] = useState<string | null>(null)
  const favCount = starredRows.length + starredRecordRows.length
  if (!favCount) return null

  return (
    <section className="min-w-0">
      <SectionHead label={t('sidebar.favorites')} count={favCount} open={favOpen} onToggle={onToggleFavOpen} />
      <SidebarFold open={favOpen}>
        <div className="min-w-0 pt-0.5">
          {starredRecordRows.map(({ table, item }) => {
            const tableName = collectionNoun(table)
            const label = starredRecordLabel(item)
            const emoji = starredRecordEmoji(item)
            const chromeIcon = getDatabaseUi()?.chrome(table.path).Icon
            const view = viewsFor(table.path).find((row) => row.id === 'all') ?? viewsFor(table.path)[0]
            const nested = isRecordTreeCollection(table.path)
            const previewKey = `star-record:${table.path}:${item.recordId}`
            const expanded = expandedViewKey === previewKey
            const kidCount = nested ? cachedDirectKidCount(table.path, item.recordId) : 0
            const face = (
              <RecordMark
                record={recordMarkStub({
                  id: item.recordId,
                  emoji,
                  mascot: peekRecord(table.path, item.recordId)?.mascot,
                })}
                tableIcon={table.view?.icon}
                Icon={chromeIcon}
              />
            )
            return (
              <div key={previewKey} className="min-w-0">
                <SidebarRow
                  pinned
                  onClick={onSidebarRowClick}
                  attrs={pickDomAttrs(recordPickKind(table.view?.moduleId || table.id), item.recordId, label)}
                  main={
                    <SidebarRowMain>
                      {nested ? (
                        <button
                          type="button"
                          className="relative grid size-6 shrink-0 place-items-center border-0 bg-transparent p-0 text-inherit"
                          title={expanded ? t('browser.collapseChildren') : t('browser.expandChildren')}
                          aria-expanded={expanded}
                          onClick={() => onToggleViewPreview(previewKey)}
                        >
                          <span className="sidebar-rail-icon sidebar-group-fold">
                            <span className="sidebar-group-fold-face">{face}</span>
                            <span className="sidebar-group-fold-chevron">
                              <ChevronRightIcon
                                className={`size-4 shrink-0 opacity-80 sidebar-chevron${expanded ? ' is-open' : ''}`}
                              />
                            </span>
                          </span>
                        </button>
                      ) : (
                        <span className="grid size-6 shrink-0 place-items-center" aria-hidden>
                          {face}
                        </span>
                      )}
                      <button
                        type="button"
                        className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left font-medium text-inherit"
                        title={label}
                        onPointerEnter={() => scheduleRecordPrefetch(`${table.path}/${item.recordId}`)}
                        onPointerLeave={() => cancelRecordPrefetch(`${table.path}/${item.recordId}`)}
                        onPointerDown={() => prefetchRecordNow(`${table.path}/${item.recordId}`)}
                        onClick={() => {
                          if (!view) return
                          onOpenRecord(table.path, view, item.recordId, {
                            id: item.recordId,
                            title: label,
                            emoji,
                          })
                        }}
                      >
                        {label}
                      </button>
                    </SidebarRowMain>
                  }
                  trail={
                    <>
                      {nested ? (
                        <ChatCount count={kidCount} title={t('sidebar.childCount', { count: kidCount })} />
                      ) : null}
                      <span className="sidebar-trail-icon" title={tableName} aria-label={tableName}>
                        <TableGlyph icon={table.view?.icon} />
                      </span>
                      {nested ? (
                        <button
                          type="button"
                          className="sidebar-add"
                          title={t('sidebar.addChildUnder', { label })}
                          aria-label={t('sidebar.addChildUnder', { label })}
                          onClick={(event) => {
                            event.stopPropagation()
                            setSidebarCreateError(null)
                            void (async () => {
                              const { record: created, error } = await createChildRecordSafe(table.path, item.recordId)
                              if (!created) {
                                if (error) setSidebarCreateError(error)
                                return
                              }
                              invalidatePreviewCacheByPrefix(table.path)
                              emitAppEvent(FSDB_CHANGE_EVENT)
                              if (expandedViewKey !== previewKey) onToggleViewPreview(previewKey)
                              if (created.id && view) onOpenRecord(table.path, view, created.id, created)
                            })()
                          }}
                        >
                          <PlusIcon className="size-4 shrink-0" />
                        </button>
                      ) : null}
                    </>
                  }
                  onStar={() =>
                    persistStarredRecords(toggleStarredRecord(getStarredRecords(), table.path, item.recordId))
                  }
                  starOn
                  starLabel={t('sidebar.unstarItem', { label })}
                  starIcon={<StarIcon className="size-4 shrink-0" />}
                />
                {nested && view ? (
                  <SidebarFold open={expanded}>
                    <ViewRecordPreview
                      path={table.path}
                      view={view}
                      open={expanded}
                      rootId={item.recordId}
                      recordKind={recordPickKind(table.view?.moduleId || table.id)}
                      tableIcon={table.view?.icon}
                      onOpenRecord={(id, row) => onOpenRecord(table.path, view, id, row)}
                    />
                  </SidebarFold>
                ) : null}
              </div>
            )
          })}
          {sidebarCreateError ? (
            <div className="fsdb-view-preview-hint" role="alert">
              {sidebarCreateError}
            </div>
          ) : null}
          {starredRows.map(({ table, view }) => {
            const tableName = collectionNoun(table)
            const active = table.path === litPath && view.id === litViewId
            const previewKey = `star:${table.path}:${view.id}`
            return (
              <div key={previewKey} className="min-w-0">
                <SidebarRow
                  active={active}
                  pinned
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
                    <>
                      <ViewStatusIcons
                        view={view}
                        tablePath={table.path}
                        isCloudSpace={isCloudSpace}
                        myAccountId={myAccountId}
                        membersById={membersById}
                      />
                      <span className="sidebar-trail-icon" title={tableName} aria-label={tableName}>
                        <TableGlyph icon={table.view?.icon} />
                      </span>
                    </>
                  }
                  onDelete={makeViewRowDelete(table.path, view, viewsFor(table.path), onDeleteView)}
                  deleteLabel={t('sidebar.deleteItem', { label: view.name })}
                  deleteIcon={<TrashGlyph className="size-4 shrink-0" />}
                  onStar={() => onToggleStar(table.path, view.id)}
                  starOn
                  starLabel={t('sidebar.unstarItem', { label: view.name })}
                  starIcon={<StarIcon className="size-4 shrink-0" />}
                />
              </div>
            )
          })}
        </div>
      </SidebarFold>
    </section>
  )
}
