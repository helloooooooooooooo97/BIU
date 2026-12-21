import { memo, useCallback, useMemo } from 'react'
import type { CollectionInfo } from '@biu/type-file-system'
import { useT } from '@biu/public-i18n/react'
import { FS_NAMESPACE } from './locales/index.ts'
import type { FsActionProps } from '@biu/type-file-system/ui'
import { stampRowOpenTarget } from '../catalog-views.ts'
import { CollectionBrowser } from './browser.tsx'
import type { CrumbTarget } from './sidebar-nav.ts'
import { viewsForRegisteredCollection } from './collection-nav.ts'
import { dataChrome, setViaDataCrumbs } from './data-chrome.ts'
import { getDatabaseUi } from './database-ui.ts'
import { DATA_COLLECTION_PATH, DATA_MODULE_ID } from './database-path.ts'
import { SourceTableCell } from './source-table-cell.tsx'
import type { SavedView } from './saved-view.ts'
import { defaultViewId } from './view-storage.ts'

/** 全部数据行的单动作渲染：委托来源表的 chrome.Action（如启用范围浮窗），其余走统一胶囊按钮。 */
function SourceAction(props: FsActionProps) {
  const sourcePath = String(props.record?.tablePath ?? '').trim()
  const SourceChromeAction = sourcePath ? getDatabaseUi()?.chrome(sourcePath)?.Action : undefined
  if (SourceChromeAction) {
    const sourceId = String(props.record?.sourceId ?? '').trim()
    const sourceRecord = sourceId ? { ...props.record, id: sourceId } : props.record
    return <SourceChromeAction {...props} record={sourceRecord} />
  }
  return props.renderDefault?.() ?? null
}

export const DataOverview = memo(function DataOverview({
  tables,
  routeViewId,
  routeRecordId,
  onOpenTable,
  onOpenView,
  onOpenRecord,
  onCrumbTarget,
  expandedViewKey,
  onExpandedViewKeyChange,
  embed = false,
  inspectorPaneId,
}: {
  tables: CollectionInfo[]
  routeViewId?: string
  routeRecordId?: string | null
  onOpenTable: (path: string, viewId?: string, opts?: { newTab?: boolean; split?: 'right' }) => void
  onOpenView?: (viewId: string) => void
  onOpenRecord?: (path: string, view: SavedView, recordId: string) => void
  onCrumbTarget?: (target: CrumbTarget) => void
  expandedViewKey?: string | null
  onExpandedViewKeyChange?: (key: string | null) => void
  embed?: boolean
  inspectorPaneId?: string
}) {
  const t = useT(FS_NAMESPACE)
  const chrome = useMemo(
    () => ({
      ...dataChrome,
      cells: {
        table: ({ record }: { record: Parameters<typeof SourceTableCell>[0]['record'] }) => (
          <SourceTableCell record={record} tables={tables} onOpenTable={onOpenTable} />
        ),
      },
      Action: SourceAction,
    }),
    [onOpenTable, tables],
  )
  const resolveOverviewViews = useCallback(
    (path: string, user: SavedView[]) => viewsForRegisteredCollection(path, tables, user),
    [tables],
  )
  const handleOpenRecord = useCallback(
    (recordId: string, viewId?: string | null, collection?: string) => {
      const stamp = stampRowOpenTarget({ id: recordId, tablePath: collection })
      const path = stamp?.collection ?? collection ?? DATA_COLLECTION_PATH
      if (path !== DATA_COLLECTION_PATH) {
        setViaDataCrumbs(true, viewId || defaultViewId(DATA_COLLECTION_PATH))
      }
      onOpenRecord?.(
        path,
        { id: defaultViewId(path) } as SavedView,
        stamp?.recordId ?? recordId,
      )
    },
    [onOpenRecord],
  )
  return (
    <div className="fsdb-data-overview" data-testid="fsdb-data-overview">
      <CollectionBrowser
        moduleId={DATA_MODULE_ID}
        collectionPath={DATA_COLLECTION_PATH}
        title={t('browser.data')}
        blurb=""
        chrome={chrome}
        embed={embed}
        inspectorPaneId={inspectorPaneId}
        tables={tables}
        routeViewId={routeViewId}
        routeRecordId={routeRecordId}
        onOpenTable={onOpenTable}
        onOpenView={onOpenView}
        onCrumbTarget={onCrumbTarget}
        onOpenRecord={handleOpenRecord}
        resolveViews={resolveOverviewViews}
        expandedViewKey={expandedViewKey}
        onExpandedViewKeyChange={onExpandedViewKeyChange}
      />
    </div>
  )
})
