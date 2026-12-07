import { lazy, memo, Suspense, type ReactNode } from 'react'
import { emitAppEvent } from '@biu/web-client/app-events'
import type { CollectionActionInfo, CollectionSchemaPack, DbRecord, FieldSpec } from '@biu/type-file-system'
import type { BrowserDialogState } from './browser-dialogs.tsx'
import type { ColumnHeaderMenuTarget } from './column-header-menu.tsx'
import type { ColumnViewConfig } from './column-sandbox-model.ts'
import type { ColumnSummaryOp } from './column-summary.ts'
import { DockHoverTip } from './browser-row-title.tsx'
import { PAGES_COLLECTION_PATH } from './database-path.ts'
import { FSDB_CHANGE_EVENT } from './fsdb-events.ts'

const LazyBrowserDialogs = lazy(() =>
  import('./browser-dialogs.tsx').then((m) => ({ default: m.BrowserDialogs })),
)
const LazyColumnHeaderMenu = lazy(() =>
  import('./column-header-menu.tsx').then((m) => ({ default: m.ColumnHeaderMenu })),
)
const LazyPageHistoryDialog = lazy(() =>
  import('./page-history-dialog.tsx').then((m) => ({ default: m.PageHistoryDialog })),
)

export interface BrowserOverlaysProps {
  dlg: BrowserDialogState
  setDlg: (next: BrowserDialogState) => void
  collectionPath: string
  labelOf: (row: DbRecord) => string
  bulkFields: Array<{ key: string; field: FieldSpec }>
  bulkEditKey: string
  setBulkEditKey: (next: string) => void
  bulkEditRaw: string
  setBulkEditRaw: (next: string) => void
  bulkTagIds: string[]
  setBulkTagIds: (updater: (prev: string[]) => string[]) => void
  onDeleteRecord: (row: DbRecord) => void
  onDeleteRecords: (ids: string[]) => void
  onBulkEdit: (ids: string[], key: string, raw: string) => void
  onBulkTag: (ids: string[], tags: string[]) => void
  onExecuteAction: (row: DbRecord, action: CollectionActionInfo) => void
  colHeaderMenu: ColumnHeaderMenuTarget | null
  activeViewId: string | null
  activeViewName?: string
  tagCatalog: CollectionSchemaPack[]
  isTitleCol: boolean
  canHideCol: boolean
  canSortCol: boolean
  canFilterCol: boolean
  canGroupCol: boolean
  activeSortDir: 'asc' | 'desc' | null
  activeGrouped: boolean
  isFrozenEdge: boolean
  summaryOp: ColumnSummaryOp
  columnView?: ColumnViewConfig
  onCloseColHeaderMenu: () => void
  onChangeColumnView: (colKey: string, nextCfg: ColumnViewConfig | undefined) => void
  onFilterCol: (colKey: string) => void
  onSortCol: (colKey: string, dir: 'asc' | 'desc' | null) => void
  onGroupCol: (colKey: string) => void
  onSummaryCol: (colKey: string, op: ColumnSummaryOp) => void
  onToggleFreezeCol: () => void
  onHideCol: (colKey: string) => void
  historyOpen: boolean
  detailId: string | null
  historyPageTitle: string
  historyReadOnly: boolean
  onCloseHistory: () => void
  onRestoredHistory: () => void
  cellPopNode: ReactNode
}

/**
 * 隔离挂载 CollectionBrowser 的所有浮层、弹窗、列菜单与悬浮提示：
 * 1. 按需懒加载 BrowserDialogs / ColumnHeaderMenu / PageHistoryDialog，首屏表格零解析开销；
 * 2. 通过独立 memo 边界隔离弹层挂载，减少主容器组件树 diff 成本。
 */
export const BrowserOverlays = memo(function BrowserOverlays(props: BrowserOverlaysProps) {
  const {
    dlg,
    setDlg,
    collectionPath,
    labelOf,
    bulkFields,
    bulkEditKey,
    setBulkEditKey,
    bulkEditRaw,
    setBulkEditRaw,
    bulkTagIds,
    setBulkTagIds,
    onDeleteRecord,
    onDeleteRecords,
    onBulkEdit,
    onBulkTag,
    onExecuteAction,
    colHeaderMenu,
    activeViewId,
    activeViewName,
    tagCatalog,
    isTitleCol,
    canHideCol,
    canSortCol,
    canFilterCol,
    canGroupCol,
    activeSortDir,
    activeGrouped,
    isFrozenEdge,
    summaryOp,
    columnView,
    onCloseColHeaderMenu,
    onChangeColumnView,
    onFilterCol,
    onSortCol,
    onGroupCol,
    onSummaryCol,
    onToggleFreezeCol,
    onHideCol,
    historyOpen,
    detailId,
    historyPageTitle,
    historyReadOnly,
    onCloseHistory,
    onRestoredHistory,
    cellPopNode,
  } = props

  return (
    <>
      {dlg ? (
        <Suspense fallback={null}>
          <LazyBrowserDialogs
            dlg={dlg}
            setDlg={setDlg}
            collectionPath={collectionPath}
            labelOf={labelOf}
            bulkFields={bulkFields}
            bulkEditKey={bulkEditKey}
            setBulkEditKey={setBulkEditKey}
            bulkEditRaw={bulkEditRaw}
            setBulkEditRaw={setBulkEditRaw}
            bulkTagIds={bulkTagIds}
            setBulkTagIds={setBulkTagIds}
            onDeleteRecord={onDeleteRecord}
            onDeleteRecords={onDeleteRecords}
            onBulkEdit={onBulkEdit}
            onBulkTag={onBulkTag}
            onExecuteAction={onExecuteAction}
          />
        </Suspense>
      ) : null}
      {colHeaderMenu ? (
        <Suspense fallback={null}>
          <LazyColumnHeaderMenu
            target={colHeaderMenu}
            collectionPath={collectionPath}
            activeViewId={activeViewId}
            activeViewName={activeViewName}
            tagCatalog={tagCatalog}
            isTitle={isTitleCol}
            canHide={canHideCol}
            canSort={canSortCol}
            canFilter={canFilterCol}
            canGroup={canGroupCol}
            activeSortDir={activeSortDir}
            activeGrouped={activeGrouped}
            isFrozenEdge={isFrozenEdge}
            summaryOp={summaryOp}
            columnView={columnView}
            onClose={onCloseColHeaderMenu}
            onChangeColumnView={onChangeColumnView}
            onFilter={onFilterCol}
            onSort={onSortCol}
            onGroup={onGroupCol}
            onSummary={onSummaryCol}
            onToggleFreeze={onToggleFreezeCol}
            onHide={onHideCol}
          />
        </Suspense>
      ) : null}
      {historyOpen && detailId && collectionPath === PAGES_COLLECTION_PATH ? (
        <Suspense fallback={null}>
          <LazyPageHistoryDialog
            recordId={detailId}
            pageTitle={historyPageTitle}
            readOnly={historyReadOnly}
            onClose={onCloseHistory}
            onRestored={() => {
              onRestoredHistory()
              emitAppEvent(FSDB_CHANGE_EVENT)
            }}
          />
        </Suspense>
      ) : null}
      {cellPopNode}
      <DockHoverTip />
    </>
  )
})
