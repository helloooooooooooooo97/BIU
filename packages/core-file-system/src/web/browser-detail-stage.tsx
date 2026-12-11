import { lazy, Suspense, type ComponentProps, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import type { CollectionInfo, CollectionSchema, DbRecord, FieldSpec } from '@biu/type-file-system'
import type { EditorContentConflictState, EditorDoc } from '@biu/type-file-system/editor-doc'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import { normalizeAuthzRole } from '../shared/authz-labels.ts'
import { PLUGINS_COLLECTION_PATH, isAccessRequestableCollection, isShareableCollection } from './database-path.ts'
import { getDatabaseUi } from './database-ui.ts'
import { PageContentLoading } from './page-content-status.tsx'
import { RecordDetail } from './record-detail.tsx'
import type { SavedView } from './saved-view.ts'
import { buildExternalDetailViewContext, ExternalDetailViewProvider } from './view-detail-template.tsx'

const AccessRequestGate = lazy(() => import('./access-request-gate.tsx').then((m) => ({ default: m.AccessRequestGate })))
const AccessUpgradeBar = lazy(() => import('./access-request-gate.tsx').then((m) => ({ default: m.AccessUpgradeBar })))
const LazySharePanel = lazy(() => import('./share-popover.tsx').then((m) => ({ default: m.SharePanel })))

function SharePanel(props: ComponentProps<typeof LazySharePanel>) {
  return (
    <Suspense fallback={null}>
      <LazySharePanel {...props} />
    </Suspense>
  )
}

export interface BrowserDetailStageProps {
  detailId: string
  detailAccessDenied?: boolean
  onCloseAccessDenied?: () => void
  selected: DbRecord | null
  schema?: CollectionSchema
  isDataOverview: boolean
  chrome?: CollectionChrome
  draft: Record<string, string>
  detailBody: unknown
  detailDoc?: EditorDoc | null
  detailYjsSnapshot?: string | null
  collaborativeYjs?: boolean
  detailConflict?: EditorContentConflictState | null
  onResolveConflict?: (strategy: 'keep-local' | 'take-remote' | 'apply-merged') => void
  detailBodyStatus: 'loading' | 'ready' | 'failed'
  detailBodyError: string
  refreshOpenDetail: () => void
  labelOf: (row: DbRecord) => string
  renderCell: (row: DbRecord, key: string, field: FieldSpec, surface?: 'table' | 'detail') => ReactNode
  setDraft: Dispatch<SetStateAction<Record<string, string>>>
  writeOne: (row: DbRecord, key: string, field: FieldSpec, raw: string) => Promise<void>
  writePatch: (row: DbRecord, content: Record<string, unknown>) => Promise<void>
  currentTable?: CollectionInfo
  collectionPath: string
  localData: boolean
  localKnown?: boolean
  rowActionColumn: boolean
  renderRecordActions: (row: DbRecord) => ReactNode
  activeViewId: string | null
  activeView?: SavedView
  patchActiveView?: (patch: Partial<SavedView>) => void
  detailRow: DbRecord | null
  title: string
  canDelete: boolean
  onRequestDeleteRecord: (row: DbRecord) => void
  onOpenRecord?: (recordId: string, viewId: string | null, collection?: string) => void
  stepViewRecord: (delta: -1 | 1) => Promise<void>
  canStepPrev: boolean
  canStepNext: boolean
  recordKind: string
  inspectorPaneId?: string
  visibleColumns: string[]
  setVisibleColumns: (keys: string[]) => void
  renderVisibleColumnsFlyout: () => ReactNode
  onOpenHistory?: () => void
}

export function BrowserDetailStage(props: BrowserDetailStageProps) {
  const {
    detailId,
    detailAccessDenied,
    onCloseAccessDenied,
    selected,
    schema,
    isDataOverview,
    chrome,
    draft,
    detailBody,
    detailDoc,
    detailYjsSnapshot,
    collaborativeYjs,
    detailConflict,
    onResolveConflict,
    detailBodyStatus,
    detailBodyError,
    refreshOpenDetail,
    labelOf,
    renderCell,
    setDraft,
    writeOne,
    writePatch,
    currentTable,
    collectionPath,
    localData,
    localKnown = true,
    rowActionColumn,
    renderRecordActions,
    activeViewId,
    activeView,
    patchActiveView,
    detailRow,
    title,
    canDelete,
    onRequestDeleteRecord,
    onOpenRecord,
    stepViewRecord,
    canStepPrev,
    canStepNext,
    recordKind,
    inspectorPaneId,
    visibleColumns,
    setVisibleColumns,
    renderVisibleColumnsFlyout,
    onOpenHistory,
  } = props

  if (detailAccessDenied && !selected) {
    return (
      <Suspense fallback={<PageContentLoading />}>
        <AccessRequestGate
          collection={collectionPath}
          recordId={detailId}
          onRetry={refreshOpenDetail}
          onBack={onCloseAccessDenied}
        />
      </Suspense>
    )
  }

  if (!selected || !schema) return null

  const isViewerUpgradeable =
    !localData &&
    isAccessRequestableCollection(collectionPath) &&
    normalizeAuthzRole(selected.shareRole) === 'viewer' &&
    !(collectionPath === PLUGINS_COLLECTION_PATH && selected.builtin === true)

  const externalDetailView = buildExternalDetailViewContext(collectionPath, activeView, patchActiveView)

  return (
    <Suspense fallback={<PageContentLoading />}>
      {isViewerUpgradeable ? <AccessUpgradeBar collection={collectionPath} recordId={selected.id} /> : null}
      <ExternalDetailViewProvider value={externalDetailView}>
        <RecordDetail
        selected={selected}
        schema={schema}
        chrome={
          isDataOverview
            ? {
                ...chrome,
                ...getDatabaseUi()?.chrome(String(selected.tablePath ?? '')),
                openRow: chrome?.openRow,
                listViews: chrome?.listViews,
                cells: chrome?.cells,
                Actions: chrome?.Actions,
              }
            : chrome
        }
        draft={draft}
        detailBody={detailBody}
        detailDoc={detailDoc}
        detailYjsSnapshot={detailYjsSnapshot}
        collaborativeYjs={collaborativeYjs}
        detailConflict={detailConflict}
        onResolveConflict={onResolveConflict}
        detailBodyStatus={detailBodyStatus}
        detailBodyError={detailBodyError}
        onRetryBody={refreshOpenDetail}
        labelOf={labelOf}
        renderCell={renderCell}
        setDraft={setDraft}
        writeOne={writeOne}
        writePatch={writePatch}
        tableIcon={currentTable?.view?.icon}
        readOnly={
          (collectionPath === PLUGINS_COLLECTION_PATH && selected.builtin === true && selected.canManagePackage !== true) ||
          (normalizeAuthzRole(selected.shareRole) === 'viewer' &&
            !localData &&
            !(collectionPath === PLUGINS_COLLECTION_PATH && selected.builtin === true && selected.canManagePackage === true))
        }
        actionProperty={rowActionColumn ? renderRecordActions(selected) : null}
        share={
          isShareableCollection(collectionPath, schema) &&
          !(collectionPath === PLUGINS_COLLECTION_PATH && (detailRow?.builtin === true || detailRow?.detached === true)) ? (
            <SharePanel
              embedded
              localOnly={localData}
              target={{
                kind: 'record',
                collection: collectionPath,
                recordId: detailId,
                title: String(detailRow?.title ?? title),
              }}
            />
          ) : undefined
        }
        onDelete={
          canDelete && !(collectionPath === PLUGINS_COLLECTION_PATH && selected.builtin === true)
            ? () => onRequestDeleteRecord(selected)
            : undefined
        }
        onHistory={onOpenHistory}
        onOpenRecord={(recordId, collection) => onOpenRecord?.(recordId, activeViewId, collection)}
        onPrev={() => void stepViewRecord(-1)}
        onNext={() => void stepViewRecord(1)}
        canPrev={canStepPrev}
        canNext={canStepNext}
        collectionPath={collectionPath}
        localOnly={localKnown ? localData : null}
        recordKind={recordKind}
        inspectorPaneId={inspectorPaneId}
        visibleColumns={visibleColumns}
        onVisibleColumns={setVisibleColumns}
        columnMenu={renderVisibleColumnsFlyout()}
      />
      </ExternalDetailViewProvider>
    </Suspense>
  )
}
