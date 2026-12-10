import type { Dispatch, MutableRefObject, SetStateAction } from 'react'
import { emitAppEvent } from '@biu/web-client/app-events'
import { getLocale } from '@biu/public-i18n'
import { fsSharedT, localizeBuiltinActionLabel } from '../shared/locales/index.ts'
import { fsT } from './locales/index.ts'
import {
  normalizeSchemaValue,
  type CollectionActionInfo,
  type CollectionInfo,
  type CollectionSchema,
  type CollectionSchemaPack,
  type DbRecord,
  type FieldSpec,
} from '@biu/type-file-system'
import {
  blockContentHash,
  cloneEditorNode,
  computeEditorDocPatch,
  editorNodeBlockId,
  isEditorContentPayload,
  isEditorDoc,
  makeEditorContentPayload,
  normalizeEditorDoc,
  serializeDocFallbackMarkdown,
  type EditorContentConflictState,
  type EditorDoc,
  type EditorDocConflict,
  type EditorDocPatch,
  type EditorNode,
} from '@biu/type-file-system/editor-doc'
import { matchListFilterRecord, seedRecordFromViewFilters, type FilterGroup } from '../query-logic.ts'
import type { BrowserDialogState } from './browser-dialogs.tsx'
import {
  overlayListedRow,
  publishDeletedRowsToTrash,
  publishListedMutation,
  trashRecordId,
} from './browser-list-cache.ts'
import { createdRowGroupKey, placeCreatedRow } from './group-insert.ts'
import { setViaDataCrumbs } from './data-chrome.ts'
import { PAGES_COLLECTION_PATH, TRASH_COLLECTION_PATH } from './database-path.ts'
import { HttpError, readJson } from './db-client.ts'
import { rememberPrefetchedContent } from './record-prefetch.ts'
import { invalidateCollection, patchRecord, removeRecords, upsertRecords } from './record-repository.ts'
import {
  parentFieldKey,
  parseTagFlatColumnKey,
  patchTagFlatValue,
  tagSourceKey,
  type GroupBucket,
} from './fields.ts'
import { parseFieldValue } from './fsdb-cells.tsx'
import { ENABLE_PAGE_BLOCK_PLUGIN_EVENT, OPEN_SESSION_EVENT } from './fsdb-events.ts'
import { seedGroupRecord } from './group-create.ts'
import { rememberInspectorWorkingView, showRecordInInspector } from './inspector-db-route.ts'
import type { KeyedSerialQueue, PendingFieldPatchTracker } from './record-write-queue.ts'
import type { StaticCollectionSource } from './static-collection.ts'
import type { TableEditHistory } from './table-edit-history.ts'
import { persistCollapsedGroups } from './view-storage.ts'

const LARGE_DOC_CHUNK_THRESHOLD = 160
const DOC_PATCH_CHUNK_SIZE = 80
const DOC_PATCH_SLICE_BUDGET_MS = 6

const pendingMergedEchoByStore = new WeakMap<Map<string, EditorDoc>, Set<string>>()

function pendingMergedEchoSet(store: Map<string, EditorDoc>): Set<string> {
  let set = pendingMergedEchoByStore.get(store)
  if (!set) {
    set = new Set<string>()
    pendingMergedEchoByStore.set(store, set)
  }
  return set
}

function yieldToMainThread(): Promise<void> {
  const sched = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler
  if (sched && typeof sched.yield === 'function') {
    return sched.yield()
  }
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * 大文档增量 diff：与 `computeEditorDocPatch` 输出完全一致，
 * 但在块数 >= 160 时按块分片并在超预算时让出主线程，避免 1000+ 块自动保存阻塞输入帧。
 */
export async function computeEditorDocPatchChunked(
  baseRaw: EditorDoc,
  nextRaw: EditorDoc,
): Promise<EditorDocPatch> {
  if (baseRaw.content.length < LARGE_DOC_CHUNK_THRESHOLD && nextRaw.content.length < LARGE_DOC_CHUNK_THRESHOLD) {
    return computeEditorDocPatch(baseRaw, nextRaw)
  }
  const baseNeedsNorm = baseRaw.content.some((node) => !editorNodeBlockId(node))
  const nextNeedsNorm = nextRaw.content.some((node) => !editorNodeBlockId(node))
  const base = baseNeedsNorm ? normalizeEditorDoc(baseRaw).doc : baseRaw
  const next = nextNeedsNorm ? normalizeEditorDoc(nextRaw).doc : nextRaw

  const baseById = new Map<string, { node: EditorNode; hash?: string }>()
  const baseOrder: string[] = []
  for (let i = 0; i < base.content.length; i += 1) {
    const node = base.content[i]!
    const id = editorNodeBlockId(node)
    if (!id) continue
    baseOrder.push(id)
    baseById.set(id, { node })
  }

  const nextIds = new Set<string>()
  const nextOrder: string[] = []
  const update: Record<string, EditorNode> = {}
  const insert: Array<{ after: string; node: EditorNode }> = []
  const baseHashes: Record<string, string> = {}

  let prevId = ''
  let sliceStart = performance.now()
  for (let i = 0; i < next.content.length; i += 1) {
    const node = next.content[i]!
    const id = editorNodeBlockId(node)
    if (!id) continue
    nextIds.add(id)
    nextOrder.push(id)
    const prev = baseById.get(id)
    if (!prev) {
      insert.push({ after: prevId, node: cloneEditorNode(node) })
    } else if (prev.node !== node) {
      const prevHash = (prev.hash ??= blockContentHash(prev.node))
      const nextHash = blockContentHash(node)
      if (nextHash !== prevHash) {
        update[id] = cloneEditorNode(node)
        baseHashes[id] = prevHash
      }
    }
    prevId = id
    if ((i + 1) % DOC_PATCH_CHUNK_SIZE === 0 && performance.now() - sliceStart >= DOC_PATCH_SLICE_BUDGET_MS) {
      await yieldToMainThread()
      sliceStart = performance.now()
    }
  }

  const remove: string[] = []
  for (let i = 0; i < baseOrder.length; i += 1) {
    const id = baseOrder[i]!
    if (!nextIds.has(id)) {
      remove.push(id)
      const prev = baseById.get(id)
      if (prev) baseHashes[id] = (prev.hash ??= blockContentHash(prev.node))
    }
  }

  const survivingBase = baseOrder.filter((id) => nextIds.has(id))
  const survivingNext = nextOrder.filter((id) => baseById.has(id))
  const reordered =
    survivingBase.length !== survivingNext.length ||
    survivingBase.some((id, index) => survivingNext[index] !== id)

  const patch: EditorDocPatch = { kind: 'editor-doc-patch-v1' }
  if (Object.keys(update).length > 0) patch.update = update
  if (insert.length > 0) patch.insert = insert
  if (remove.length > 0) patch.remove = remove
  if (reordered) patch.order = nextOrder
  if (Object.keys(baseHashes).length > 0) patch.baseHashes = baseHashes
  return patch
}

export type BrowserMutationsOptions = {
  collectionPath: string
  dataPath: string
  dataPathRef: MutableRefObject<string>
  title: string
  embed: boolean
  isDataOverview: boolean
  canCreate: boolean
  schema?: CollectionSchema
  schemaRef: MutableRefObject<CollectionSchema | undefined>
  bodyKey: string | null
  items: DbRecord[]
  itemsRef: MutableRefObject<DbRecord[]>
  setItems: Dispatch<SetStateAction<DbRecord[]>>
  totalRef: MutableRefObject<number>
  setTotal: Dispatch<SetStateAction<number>>
  detailId: string | null
  detailIdRef: MutableRefObject<string | null>
  detailRowRef: MutableRefObject<DbRecord | null>
  setDetailRow: Dispatch<SetStateAction<DbRecord | null>>
  setDetailBody: Dispatch<SetStateAction<unknown>>
  setDetailDoc?: Dispatch<SetStateAction<EditorDoc | null>>
  setDetailConflict?: Dispatch<SetStateAction<EditorContentConflictState | null>>
  detailConflictRef?: MutableRefObject<EditorContentConflictState | null>
  setDetailBodyStatus: Dispatch<SetStateAction<'loading' | 'failed' | 'ready'>>
  setDetailBodyError: Dispatch<SetStateAction<string>>
  activeViewId: string | null
  activeViewIdRef: MutableRefObject<string | null>
  routeViewId?: string
  groupBy: string
  groupByRef: MutableRefObject<string>
  grouped: GroupBucket[]
  setGroupBuckets: Dispatch<SetStateAction<GroupBucket[]>>
  setGroupPages: Dispatch<SetStateAction<Record<string, number>>>
  setCollapsedGroups: Dispatch<SetStateAction<Record<string, boolean>>>
  setCollapsed: Dispatch<SetStateAction<Record<string, boolean>>>
  setTreeKidsByParent: Dispatch<SetStateAction<Record<string, DbRecord[]>>>
  treeKidsByParentRef?: MutableRefObject<Record<string, DbRecord[]>>
  catalogLocks: Record<string, string>
  filterTree: FilterGroup
  queryFiltersRef: MutableRefObject<Record<string, unknown>>
  tagCatalog: CollectionSchemaPack[]
  tagCatalogRef: MutableRefObject<CollectionSchemaPack[]>
  createScope: 'personal' | 'workspace' | 'shared' | 'local'
  createTypeTable?: CollectionInfo
  overviewCreateTables: CollectionInfo[]
  pickedIds: string[]
  setPickedIds: Dispatch<SetStateAction<string[]>>
  actingRef: MutableRefObject<boolean>
  setActing: Dispatch<SetStateAction<boolean>>
  setActingKey?: Dispatch<SetStateAction<{ rowId: string; actionId: string } | null>>
  flashNotice?: (message: string) => void
  creatingGroupsRef: MutableRefObject<Set<string>>
  setCreatingGroup: Dispatch<SetStateAction<string | null>>
  confirmedCreates: MutableRefObject<Set<string>>
  quietUntil: MutableRefObject<number>
  contentGen: MutableRefObject<number>
  contentVersions: MutableRefObject<Map<string, number>>
  contentBaseDocs?: MutableRefObject<Map<string, EditorDoc>>
  contentWriteQueueRef: MutableRefObject<KeyedSerialQueue | null>
  fieldWriteQueueRef: MutableRefObject<KeyedSerialQueue | null>
  pendingFieldTrackerRef: MutableRefObject<PendingFieldPatchTracker | null>
  tableEditHistory: TableEditHistory
  setDlg: Dispatch<SetStateAction<BrowserDialogState | null>>
  setError: Dispatch<SetStateAction<string>>
  sourceRecordPath: (row?: DbRecord | null, id?: string) => string
  sourceDeleteTarget: (row?: DbRecord | null) => { path: string; id: string }
  applyPendingDetailPatches: (row: DbRecord) => DbRecord
  mapListedRecords: (map: (row: DbRecord) => DbRecord) => void
  dropListedRecords: (ids: string[], opts?: { keepHistory?: boolean }) => void
  announceListChange: (keepCache?: boolean, noticePath?: string) => void
  reload: (opts?: { force?: boolean; reuseGroups?: boolean }) => Promise<boolean>
  loadTreeKids: (parentId: string, force?: boolean) => Promise<void> | void
  landCreatedTitleCell: (rowId: string) => void
  onCloseRecord?: () => void
  staticSourceRef?: MutableRefObject<StaticCollectionSource | undefined>
}

export function createBrowserMutations(opts: BrowserMutationsOptions) {
  const {
    collectionPath,
    dataPath,
    dataPathRef,
    title,
    embed,
    isDataOverview,
    canCreate,
    schema,
    schemaRef,
    bodyKey,
    items,
    itemsRef,
    setItems,
    totalRef,
    setTotal,
    detailId,
    detailIdRef,
    detailRowRef,
    setDetailRow,
    setDetailBody,
    setDetailDoc,
    setDetailConflict,
    detailConflictRef,
    setDetailBodyStatus,
    setDetailBodyError,
    activeViewId,
    activeViewIdRef,
    routeViewId,
    groupBy,
    groupByRef,
    grouped,
    setGroupBuckets,
    setGroupPages,
    setCollapsedGroups,
    setCollapsed,
    setTreeKidsByParent,
    treeKidsByParentRef,
    catalogLocks,
    filterTree,
    queryFiltersRef,
    tagCatalog,
    tagCatalogRef,
    createScope,
    createTypeTable,
    overviewCreateTables,
    pickedIds,
    setPickedIds,
    actingRef,
    setActing,
    setActingKey,
    flashNotice,
    creatingGroupsRef,
    setCreatingGroup,
    confirmedCreates,
    quietUntil,
    contentGen,
    contentVersions,
    contentBaseDocs,
    contentWriteQueueRef,
    fieldWriteQueueRef,
    pendingFieldTrackerRef,
    tableEditHistory,
    setDlg,
    setError,
    sourceRecordPath,
    sourceDeleteTarget,
    applyPendingDetailPatches,
    mapListedRecords,
    dropListedRecords,
    announceListChange,
    reload,
    loadTreeKids,
    landCreatedTitleCell,
    onCloseRecord,
    staticSourceRef,
  } = opts

  const fallbackBaseDocs = new Map<string, EditorDoc>()
  const baseDocsStore = () => contentBaseDocs?.current ?? fallbackBaseDocs

  async function executeAction(row: DbRecord, action: CollectionActionInfo) {
    if (actingRef.current) return
    actingRef.current = true
    setActing(true)
    setActingKey?.({ rowId: String(row.id), actionId: action.id })
    const sourceId = String(row.sourceId ?? '').trim()
    const actionPath = sourceRecordPath(row, row.id)
    try {
      const staticAction = staticSourceRef?.current?.mutations?.action
      if (staticAction) {
        const res = await staticAction(row, action)
        quietUntil.current = 0
        await reload({ force: true })
        flashNotice?.(res?.notice || fsT('mutation.actionSuccess', { label: localizeBuiltinActionLabel(action.id, action.label) }))
        return
      }
      const cornerSessionId =
        typeof document === 'undefined'
          ? ''
          : String(document.querySelector('[data-testid="brand-corner-mascot"]')?.getAttribute('data-session-id') ?? '').trim()
      const actionRes = await readJson<{ result?: { sessionId?: string }; sessionId?: string }>('/api/db/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          path: actionPath,
          action: action.id,
          ...(action.id === 'deliver' && cornerSessionId ? { args: { sessionId: cornerSessionId, wait: false } } : {}),
        }),
      })
      if (action.id === 'start') {
        emitAppEvent(ENABLE_PAGE_BLOCK_PLUGIN_EVENT, { plugin: sourceId || String(row.id) })
      }
      announceListChange()
      quietUntil.current = 0
      await reload({ force: true })
      flashNotice?.(fsT('mutation.actionSuccess', { label: localizeBuiltinActionLabel(action.id, action.label) }))
      if (action.id === 'fork') {
        const forkedSessionId = String(actionRes?.result?.sessionId ?? actionRes?.sessionId ?? '').trim()
        if (forkedSessionId) {
          emitAppEvent(OPEN_SESSION_EVENT, { sessionId: forkedSessionId })
        }
      }
    } catch (err) {
      setDlg({ kind: 'alert', title: fsT('mutation.actionFailed', { label: localizeBuiltinActionLabel(action.id, action.label) }), body: String(err) })
      quietUntil.current = 0
      await reload({ force: true })
    } finally {
      actingRef.current = false
      setActing(false)
      setActingKey?.(null)
    }
  }

  async function writePatch(row: DbRecord, content: Record<string, unknown>) {
    const keys = Object.keys(content)
    let beforeRow: DbRecord | null = null
    try {
      quietUntil.current = Date.now() + 800
      if (bodyKey && keys.length === 1 && keys[0] === bodyKey && schema?.fields[bodyKey]?.type === 'file') {
        const path = sourceRecordPath(row, row.id)
        const rawIncoming = content[bodyKey]
        const payload = isEditorContentPayload(rawIncoming) ? rawIncoming : null
        const value = payload ? payload.body : rawIncoming
        const doc = payload ? payload.doc : null
        const baseDoc = payload?.baseDoc ?? null
        const force = payload?.force === true
        contentGen.current += 1
        const queue = contentWriteQueueRef.current!
        await queue.enqueue(path, async (gen) => {
          const baseDocs = baseDocsStore()
          const mergedEchoPaths = pendingMergedEchoSet(baseDocs)
          try {
            const currentVersion = force ? undefined : contentVersions.current.get(path)
            // Read the latest committed server doc INSIDE the serial queue (parallel to `currentVersion`)
            // so a save queued while an earlier save was in flight diffs against the newly committed doc
            // instead of the stale `payload.baseDoc` captured in closure before enqueueing.
            const effectiveBaseDoc = force ? null : (baseDocs.get(path) ?? baseDoc)
            const deltaPatch =
              !force && doc && effectiveBaseDoc && typeof currentVersion === 'number' && currentVersion > 0
                ? await computeEditorDocPatchChunked(effectiveBaseDoc, doc)
                : null
            const compact = !mergedEchoPaths.has(path)
            const data = await readJson<{
              value?: unknown
              doc?: unknown
              version?: number
              updatedAt?: number
              merged?: boolean
            }>('/api/db/content', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(
                deltaPatch
                  ? {
                      path,
                      patch: deltaPatch,
                      version: currentVersion,
                      compact,
                    }
                  : {
                      path,
                      value,
                      ...(doc ? { doc } : {}),
                      ...(effectiveBaseDoc && !force ? { baseDoc: effectiveBaseDoc } : {}),
                      ...(force ? { force: true } : {}),
                      version: currentVersion,
                      compact,
                    },
              ),
            })
            if (Number.isInteger(data.version)) contentVersions.current.set(path, data.version!)
            const nextValue = data.value ?? value
            const nextDoc = isEditorDoc(data.doc) ? data.doc : doc
            const isLatestInQueue = queue.isLatest(path, gen)
            if (data.merged && !isLatestInQueue && doc) {
              // Another local save is already queued behind this auto-merged write; keep its base at the
              // local doc we just committed so the queued delta does not accidentally delete remote blocks,
              // and request a full doc echo on the follow-up save so the editor hydrates the merged result.
              baseDocs.set(path, doc)
              mergedEchoPaths.add(path)
            } else {
              if (nextDoc) baseDocs.set(path, nextDoc)
              else baseDocs.delete(path)
              mergedEchoPaths.delete(path)
            }
            rememberPrefetchedContent(path, {
              value: nextValue,
              doc: nextDoc,
              version: data.version ?? contentVersions.current.get(path),
            })
            setDetailConflict?.(null)
            if (detailIdRef.current === row.id && isLatestInQueue) {
              setDetailBody(nextValue)
              if (setDetailDoc) {
                setDetailDoc(nextDoc)
              }
              setDetailBodyStatus('ready')
              setDetailBodyError('')
            }
            if (data.merged) {
              flashNotice?.(fsT('mutation.autoMerged'))
            }
            const touched = Number(data.updatedAt)
            const stamp = Number.isFinite(touched) && touched > 0 ? touched : Date.now()
            const mergeTime = (item: DbRecord) => (item.id === row.id ? { ...item, updatedAt: stamp } : item)
            mapListedRecords(mergeTime)
            setDetailRow((prev) => (prev?.id === row.id ? mergeTime(prev) : prev))
            patchRecord(`${dataPath}/${row.id}`, { updatedAt: stamp }, { groupBy, publish: true })
            announceListChange(true, path)
          } catch (error) {
            if (!(error instanceof HttpError) || error.status !== 409) throw error
            const conflictBody = (error.body ?? {}) as {
              expectedVersion?: number
              actualVersion?: number
              serverValue?: unknown
              serverDoc?: unknown
              conflicts?: EditorDocConflict[]
              mergedPreview?: unknown
            }
            let remoteBody = typeof conflictBody.serverValue === 'string' ? conflictBody.serverValue : ''
            let remoteDoc = isEditorDoc(conflictBody.serverDoc) ? conflictBody.serverDoc : null
            let actualVersion = Number.isInteger(conflictBody.actualVersion)
              ? conflictBody.actualVersion!
              : contentVersions.current.get(path) ?? 1
            if (conflictBody.serverValue === undefined) {
              const latest = await readJson<{ value?: unknown; doc?: unknown; version?: number }>(
                `/api/db/content?path=${encodeURIComponent(path)}`,
                undefined,
                { fresh: true },
              )
              if (Number.isInteger(latest.version)) actualVersion = latest.version!
              remoteBody = typeof latest.value === 'string' ? latest.value : String(latest.value ?? '')
              remoteDoc = isEditorDoc(latest.doc) ? latest.doc : null
            }
            contentVersions.current.set(path, actualVersion)
            if (remoteDoc) baseDocs.set(path, remoteDoc)
            else baseDocs.delete(path)
            mergedEchoPaths.delete(path)
            const localBody = typeof value === 'string' ? value : String(value ?? '')
            // Never silently overwrite user's unsaved local edits on 409! Surface non-destructive conflict state.
            if (setDetailConflict && detailIdRef.current === row.id) {
              setDetailConflict({
                path,
                expectedVersion: Number.isInteger(conflictBody.expectedVersion)
                  ? conflictBody.expectedVersion!
                  : Math.max(0, actualVersion - 1),
                actualVersion,
                localBody,
                localDoc: doc,
                remoteBody,
                remoteDoc,
                conflicts: Array.isArray(conflictBody.conflicts) ? conflictBody.conflicts : [],
                mergedPreview: isEditorDoc(conflictBody.mergedPreview) ? conflictBody.mergedPreview : null,
              })
              setDetailBodyStatus('ready')
              setDetailBodyError('')
            }
          }
        })
        const field = schema?.fields[bodyKey]
        if (field && field.type !== 'file') {
          const stored = value && typeof value === 'object' ? JSON.stringify(value) : value
          const merge = (item: DbRecord) => (item.id === row.id ? { ...item, [bodyKey]: stored } : item)
          mapListedRecords(merge)
          setDetailRow((prev) => (prev?.id === row.id ? merge(prev) : prev))
        }
        return
      }
      const findCurrentRow = (id: string) => {
        const top = itemsRef.current.find((item) => item.id === id)
        if (top) return top
        if (treeKidsByParentRef?.current) {
          for (const kids of Object.values(treeKidsByParentRef.current)) {
            const child = kids.find((item) => item.id === id)
            if (child) return child
          }
        }
        return undefined
      }
      const path = `${dataPath}/${row.id}`
      const initialRow =
        findCurrentRow(row.id) ??
        (detailRowRef.current?.id === row.id ? detailRowRef.current : null) ??
        row
      beforeRow = initialRow
      const releasePending = pendingFieldTrackerRef.current!.track(row.id, content)
      if (dataPathRef.current === dataPath) {
        mapListedRecords((item) => (item.id === row.id ? overlayListedRow(item, { ...item, ...content }) : item))
        setDetailRow((prev) => (prev?.id === row.id ? overlayListedRow(prev, { ...prev, ...content }) : prev))
      }
      try {
        await fieldWriteQueueRef.current!.enqueue(path, async () => {
          await tableEditHistory.edit(
            path,
            content,
            async () => initialRow,
            async (patch) => {
              if (dataPathRef.current === dataPath) {
                patchRecord(path, patch, { groupBy: groupByRef.current, invalidateReads: false })
                mapListedRecords((item) => (item.id === row.id ? overlayListedRow(item, { ...item, ...patch }) : item))
                setDetailRow((prev) => (prev?.id === row.id ? overlayListedRow(prev, { ...prev, ...patch }) : prev))
              }
              const staticUpdate = staticSourceRef?.current?.mutations?.update
              let next: DbRecord | undefined
              if (staticUpdate) {
                const updated = await staticUpdate(initialRow, patch)
                next = updated ?? overlayListedRow(initialRow, { ...initialRow, ...patch })
              } else {
                const data = await readJson<{ value?: DbRecord }>('/api/db/update', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ path, content: patch }),
                })
                next = data.value
              }
              if (!next) throw new Error(fsT('mutation.saveNoRecord'))
              if (dataPathRef.current === dataPath) {
                const displayed = next.id === row.id ? next : overlayListedRow(row, { ...next, id: row.id })
                const merge = (item: DbRecord) => (item.id === row.id ? overlayListedRow(item, displayed) : item)
                const merged = overlayListedRow(findCurrentRow(row.id) ?? row, displayed)
                const stillMatches = matchListFilterRecord(merged, queryFiltersRef.current, schemaRef.current, tagCatalogRef.current)
                if (stillMatches) {
                  mapListedRecords(merge)
                } else {
                  dropListedRecords([row.id], { keepHistory: true })
                }
                releasePending()
                const protectedDisplay = applyPendingDetailPatches(displayed)
                setDetailRow((prev) => (prev?.id === row.id ? overlayListedRow(prev, protectedDisplay) : prev))
                patchRecord(path, displayed, { groupBy: groupByRef.current, publish: true })
                announceListChange(stillMatches, path)
                quietUntil.current = Date.now() + 800
              } else {
                invalidateCollection(dataPath)
              }
              return next
            },
          )
        })
      } finally {
        releasePending()
      }
    } catch (err) {
      if (dataPathRef.current !== dataPath) return
      if (beforeRow) {
        const revert = beforeRow
        patchRecord(`${dataPath}/${row.id}`, revert, { groupBy: groupByRef.current })
        mapListedRecords((item) => (item.id === row.id ? revert : item))
        setDetailRow((prev) => (prev?.id === row.id ? revert : prev))
      }
      quietUntil.current = 0
      const denied =
        (err instanceof HttpError && err.status === 403) ||
        /\bpermission denied\b/i.test(String(err instanceof Error ? err.message : err))
      const contentOnly = Boolean(bodyKey && keys.length === 1 && keys[0] === bodyKey)
      if (denied && contentOnly) return
      setError(String(err))
    }
  }

  async function insertCreatedRecord(
    targetPath: string,
    fields: Record<string, unknown>,
    targetTable?: { path: string; label?: string; view?: { title?: string; icon?: string } | null },
    scope: typeof createScope = createScope,
  ) {
    try {
      const staticCreate = staticSourceRef?.current?.mutations?.create
      let created: DbRecord | undefined
      if (staticCreate) {
        created = await staticCreate(fields)
      } else {
        const data = await readJson<{ items?: Array<{ value?: DbRecord }> }>('/api/db/create', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            path: targetPath,
            records: [fields],
            scope,
          }),
        })
        created = data.items?.[0]?.value
      }
      const sourceId = created?.id
      if (!created || !sourceId) {
        setError(fsT('mutation.nothingWritten'))
        return
      }
      const parentField = parentFieldKey(schemaRef.current)
      const parentId = parentField ? String(fields[parentField] ?? created[parentField] ?? '').trim() : ''
      const stamped = targetTable
        ? {
            ...created,
            id: `${String(targetTable.path).replace(/^\//, '')}::${sourceId}`,
            title: String(created.title ?? sourceId),
            table: targetTable.view?.title ?? targetTable.label ?? targetTable.path.replace(/^\//, ''),
            tablePath: targetTable.path,
            tableIcon: targetTable.view?.icon,
            sourceId,
          }
        : created
      const value =
        parentField && parentId && (stamped[parentField] == null || stamped[parentField] === '')
          ? { ...stamped, [parentField]: parentId }
          : stamped
      const id = value.id
      confirmedCreates.current.add(id)
      const nextItems = [value, ...itemsRef.current.filter((item) => item.id !== id)]
      itemsRef.current = nextItems
      setItems(nextItems)
      totalRef.current += 1
      setTotal(totalRef.current)
      setGroupBuckets((prev) => placeCreatedRow(prev, value, groupBy, schemaRef.current, tagCatalog, parentId))
      if (groupBy) {
        const createdGroupKey = createdRowGroupKey(value, groupBy, schemaRef.current, tagCatalog)
        if (createdGroupKey) {
          setCollapsedGroups((prev) => {
            if (!prev[createdGroupKey]) return prev
            const next = { ...prev, [createdGroupKey]: false }
            persistCollapsedGroups(collectionPath, activeViewId ?? routeViewId ?? '', groupBy, next)
            return next
          })
          setGroupPages((prev) => (prev[createdGroupKey] ? { ...prev, [createdGroupKey]: 0 } : prev))
        }
      }
      if (parentId) {
        setCollapsed((prev) => ({ ...prev, [parentId]: false }))
        setTreeKidsByParent((prev) => ({
          ...prev,
          [parentId]: [value, ...(prev[parentId] ?? []).filter((row) => row.id !== id)],
        }))
        void loadTreeKids(parentId, true)
      }
      upsertRecords(dataPath, [value])
      if (targetPath !== dataPath) upsertRecords(targetPath, [created])
      publishListedMutation({
        path: dataPath,
        op: 'create',
        row: value,
        groupBy,
        viewId: activeViewIdRef.current,
        total: totalRef.current,
      })
      announceListChange()
      quietUntil.current = Date.now() + 2000
      if (isDataOverview && !embed) setViaDataCrumbs(true, activeViewId ?? undefined)
      if (activeViewId && !isDataOverview) rememberInspectorWorkingView(targetPath, activeViewId)
      window.setTimeout(() => {
        if (!embed) showRecordInInspector(targetPath, sourceId, isDataOverview ? undefined : activeViewId)
        landCreatedTitleCell(String(id))
      }, 0)
      return value
    } catch (err) {
      setError(String(err))
    }
  }

  async function createChildRecord(parent: DbRecord) {
    if (!canCreate) return
    const parentId = String(parent.sourceId ?? parent.id ?? '').trim()
    if (!parentId) return
    const targetPath = isDataOverview
      ? String(parent.tablePath ?? createTypeTable?.path ?? PAGES_COLLECTION_PATH)
      : dataPath
    const targetTable = isDataOverview
      ? overviewCreateTables.find((table) => table.path === targetPath) ?? {
          path: targetPath,
          label: targetPath.replace(/^\//, ''),
        }
      : undefined
    const field = parentFieldKey(schema) || 'parentId'
    const fields: Record<string, unknown> = {
      ...seedRecordFromViewFilters(catalogLocks, undefined, schema),
      [field]: parentId,
    }
    const groupedBy = String(groupBy ?? '').trim()
    const groupedField = groupedBy ? schema?.fields?.[groupedBy] : undefined
    if (
      groupedBy &&
      groupedField?.writable &&
      !groupedField.computed &&
      parent[groupedBy] != null &&
      parent[groupedBy] !== ''
    ) {
      fields[groupedBy] = parent[groupedBy]
    }
    await insertCreatedRecord(targetPath, fields, targetTable)
  }

  function groupCreateSeed(groupKey: string) {
    const bucket = grouped.find((item) => (item.key || 'unset') === groupKey)
    if (!bucket) return null
    const base = seedRecordFromViewFilters(catalogLocks, filterTree, schema)
    if (groupBy === 'shareScope' && ['私人', '空间', '共享'].includes(bucket.key)) return base
    if (isDataOverview && (groupBy === 'table' || groupBy === 'tablePath')) {
      return overviewCreateTables.some((table) =>
        groupBy === 'tablePath' ? table.path === bucket.key : (table.view?.title ?? table.label) === bucket.key,
      )
        ? base
        : null
    }
    return seedGroupRecord(base, groupBy, bucket.key, schema, tagCatalog, bucket.rows[0])
  }

  async function createInGroup(groupKey: string) {
    if (!canCreate || creatingGroupsRef.current.size) return
    const fields = groupCreateSeed(groupKey)
    if (!fields) return
    creatingGroupsRef.current.add(groupKey)
    setCreatingGroup(groupKey)
    try {
      const bucket = grouped.find((item) => (item.key || 'unset') === groupKey)
      const targetTable =
        isDataOverview && (groupBy === 'table' || groupBy === 'tablePath')
          ? overviewCreateTables.find((table) =>
              groupBy === 'tablePath' ? table.path === bucket?.key : (table.view?.title ?? table.label) === bucket?.key,
            )
          : isDataOverview
            ? createTypeTable
            : undefined
      const targetPath = targetTable?.path ?? dataPath
      const scope =
        groupBy === 'shareScope'
          ? ({ 私人: 'personal', 空间: 'workspace', 共享: 'shared' } as const)[bucket?.key as '私人' | '空间' | '共享']
          : undefined
      const created = await insertCreatedRecord(targetPath, fields, targetTable, scope)
      if (!created) return
      setCollapsedGroups((prev) => {
        const next = { ...prev, [groupKey]: false }
        persistCollapsedGroups(collectionPath, activeViewId ?? routeViewId ?? '', groupBy, next)
        return next
      })
      setGroupPages((prev) => ({ ...prev, [groupKey]: 0 }))
    } finally {
      creatingGroupsRef.current.delete(groupKey)
      setCreatingGroup(null)
    }
  }

  async function createRecord() {
    if (!canCreate) return
    const targetPath = isDataOverview ? createTypeTable?.path || PAGES_COLLECTION_PATH : dataPath
    const targetTable = isDataOverview
      ? createTypeTable ?? { path: targetPath, label: targetPath.replace(/^\//, '') }
      : undefined
    const seed = seedRecordFromViewFilters(catalogLocks, filterTree, schema)
    if (getLocale() === 'en-US' && !String(seed.title ?? '').trim()) {
      if (targetPath === PAGES_COLLECTION_PATH) {
        seed.title = fsSharedT('defaultTitle.untitledPage', undefined, { locale: 'en-US' })
      } else if (targetPath === '/tags') {
        seed.title = fsSharedT('defaultTitle.untitledTag', undefined, { locale: 'en-US' })
      }
    }
    await insertCreatedRecord(targetPath, seed, targetTable)
  }

  async function executeDeleteRecord(row: DbRecord) {
    const target = sourceDeleteTarget(row)
    const rowsById = new Map(itemsRef.current.map((item) => [String(item.id), item]))
    // 0ms 乐观删除：点击删除立即关闭详情并移出当前行，失败时自动回滚刷新
    if (!embed) onCloseRecord?.()
    dropListedRecords([String(row.id)])
    removeRecords(dataPath, [String(row.id)])
    if (target.path !== dataPath || target.id !== String(row.id)) {
      removeRecords(target.path, [target.id])
    }
    try {
      const staticRemove = staticSourceRef?.current?.mutations?.remove
      if (staticRemove) {
        await staticRemove([row])
        quietUntil.current = 0
        await reload({ force: true })
        return
      }
      let res: { path?: string; ids?: string[] } | undefined
      if (dataPath === TRASH_COLLECTION_PATH) {
        res = await readJson<{ path?: string; ids?: string[] }>('/api/db/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: `${dataPath}/${row.id}`, action: 'delete' }),
        })
      } else {
        res = await readJson<{ path?: string; ids?: string[] }>('/api/db/delete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: target.path, ids: [target.id] }),
        })
      }
      const returnedSourceIds = res?.ids?.length ? res.ids.map(String) : [String(target.id)]
      const returnedPath = String(res?.path ?? target.path)
      const dropIds = [
        ...new Set([
          String(row.id),
          ...returnedSourceIds.map((id) =>
            dataPath === returnedPath ? id : trashRecordId(returnedPath, id),
          ),
        ]),
      ]
      if (dropIds.length > 1) dropListedRecords(dropIds)
      removeRecords(dataPath, dropIds, {
        publish: true,
        viewId: activeViewIdRef.current,
        total: totalRef.current,
      })
      if (returnedPath !== dataPath) removeRecords(returnedPath, returnedSourceIds)
      if (dataPath !== TRASH_COLLECTION_PATH) {
        const deletedRows = returnedSourceIds.map((id) => {
          const hit = rowsById.get(dataPath === target.path ? id : trashRecordId(target.path, id))
          return hit ? { ...hit, id } : { ...(id === target.id ? row : { title: id }), id }
        })
        publishDeletedRowsToTrash(target.path, deletedRows, title)
      }
      announceListChange()
      quietUntil.current = 0
      void reload({ force: true })
    } catch (err) {
      setError(String(err))
      quietUntil.current = 0
      await reload({ force: true })
    }
  }

  async function executeDeleteRecords(ids: string[]) {
    const rowsById = new Map(itemsRef.current.map((item) => [String(item.id), item]))
    const initialGone = new Set(ids.map(String))
    const initialDeletedRows = itemsRef.current.filter((row) => initialGone.has(String(row.id)))
    // 0ms 乐观批量删除：立即清空勾选项并移出列表，服务端返回级联子记录后再补删
    if (!embed && detailId && initialGone.has(String(detailId))) onCloseRecord?.()
    setPickedIds([])
    dropListedRecords(ids)
    removeRecords(dataPath, ids)
    try {
      const staticRemove = staticSourceRef?.current?.mutations?.remove
      if (staticRemove) {
        await staticRemove(initialDeletedRows.length ? initialDeletedRows : ids.map((id) => ({ id })))
        quietUntil.current = 0
        await reload({ force: true })
        return
      }
      const extraDropIds = new Set<string>(ids.map(String))
      const deletedByTable = new Map<string, Set<string>>()
      if (dataPath === TRASH_COLLECTION_PATH) {
        const results = await Promise.all(
          ids.map((id) =>
            readJson<{ path?: string; ids?: string[] }>('/api/db/action', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ path: `${dataPath}/${id}`, action: 'delete' }),
            }),
          ),
        )
        for (const res of results) {
          if (!res?.path || !res?.ids?.length) continue
          for (const sourceId of res.ids) extraDropIds.add(trashRecordId(res.path, String(sourceId)))
        }
      } else {
        const groupedTargets = new Map<string, string[]>()
        for (const id of ids) {
          const row = rowsById.get(String(id))
          const target = sourceDeleteTarget(row ?? { id })
          const bucket = groupedTargets.get(target.path) ?? []
          bucket.push(target.id)
          groupedTargets.set(target.path, bucket)
        }
        for (const [path, sourceIds] of groupedTargets) {
          if (path !== dataPath) removeRecords(path, sourceIds)
        }
        const results = await Promise.all(
          [...groupedTargets].map(async ([path, sourceIds]) => ({
            path,
            res: await readJson<{ path?: string; ids?: string[] }>('/api/db/delete', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ path, ids: sourceIds }),
            }),
          })),
        )
        for (const { path, res } of results) {
          const returnedIds = res?.ids?.length ? res.ids.map(String) : []
          const bucket = deletedByTable.get(path) ?? new Set<string>()
          for (const sourceId of returnedIds) {
            bucket.add(sourceId)
            extraDropIds.add(dataPath === path ? sourceId : trashRecordId(path, sourceId))
          }
          deletedByTable.set(path, bucket)
        }
      }
      const allDropIds = [...extraDropIds]
      const gone = new Set(allDropIds)
      if (!embed && detailId && gone.has(String(detailId))) onCloseRecord?.()
      const extraOnly = allDropIds.filter((id) => !initialGone.has(id))
      if (extraOnly.length) dropListedRecords(extraOnly)
      const deletedRows = [
        ...initialDeletedRows,
        ...itemsRef.current.filter((row) => !initialGone.has(String(row.id)) && gone.has(String(row.id))),
      ]
      removeRecords(dataPath, allDropIds, {
        publish: true,
        viewId: activeViewIdRef.current,
        total: totalRef.current,
      })
      for (const [path, sourceIds] of deletedByTable) {
        if (path !== dataPath) removeRecords(path, [...sourceIds])
      }
      if (dataPath !== TRASH_COLLECTION_PATH) {
        const byTable = new Map<string, DbRecord[]>()
        for (const row of deletedRows) {
          const target = sourceDeleteTarget(row)
          const bucket = byTable.get(target.path) ?? []
          bucket.push({ ...row, id: target.id })
          byTable.set(target.path, bucket)
        }
        for (const [path, sourceIds] of deletedByTable) {
          const bucket = byTable.get(path) ?? []
          const have = new Set(bucket.map((r) => String(r.id)))
          for (const sourceId of sourceIds) {
            if (!have.has(sourceId)) bucket.push({ id: sourceId, title: sourceId })
          }
          byTable.set(path, bucket)
        }
        for (const [path, rows] of byTable) publishDeletedRowsToTrash(path, rows, title)
      }
      announceListChange()
      quietUntil.current = 0
      void reload({ force: true })
    } catch (err) {
      setError(String(err))
      quietUntil.current = 0
      await reload({ force: true })
    }
  }

  async function exportPicked() {
    const ids = pickedIds.filter(Boolean)
    if (!ids.length) return
    try {
      const { zipMarkdownPack, contentToMarkdown, markdownFileName, recordToMarkdown } = await import('./export-markdown.ts')
      const rowsById = new Map(items.map((row) => [row.id, row]))
      const files: Array<{ name: string; text: string }> = []
      for (const id of ids) {
        const listed = rowsById.get(id)
        const path = `${dataPath}/${id}`
        const rec = await readJson<{ value?: Record<string, unknown> }>(`/api/db/read?path=${encodeURIComponent(path)}`).catch(() => ({ value: listed }))
        const content = await readJson<{ value?: unknown }>(`/api/db/content?path=${encodeURIComponent(path)}`).catch(() => ({
          value: listed && bodyKey ? listed[bodyKey] : '',
        }))
        const row = { ...(listed ?? { id }), ...(rec.value ?? {}), id }
        files.push({
          name: markdownFileName(row),
          text: recordToMarkdown(row, contentToMarkdown(content.value), bodyKey),
        })
      }
      const blob = zipMarkdownPack(files)
      const href = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = href
      link.download = `${title || 'records'}.zip`
      link.click()
      URL.revokeObjectURL(href)
    } catch (err) {
      setError(String(err))
    }
  }

  async function executeBulkEdit(ids: string[], key: string, raw: string) {
    const field = schema?.fields[key]
    if (!field) return
    const idSet = new Set(ids)
    const rows = items.filter((row) => idSet.has(row.id))
    const parsed = parseFieldValue(field, raw)
    try {
      for (const row of rows) await writePatch(row, { [key]: parsed })
      setPickedIds([])
    } catch (err) {
      setError(String(err))
    }
  }

  async function executeBulkTag(ids: string[], addTags: string[]) {
    if (!addTags.length) return
    const idSet = new Set(ids)
    const rows = items.filter((row) => idSet.has(row.id))
    try {
      for (const row of rows) {
        const current = normalizeSchemaValue(row.tag)
        const tags = [...current.tags]
        for (const id of addTags) if (!tags.includes(id)) tags.push(id)
        await writePatch(row, { tag: { tags, values: current.values } })
      }
      setPickedIds([])
    } catch (err) {
      setError(String(err))
    }
  }

  async function writeOne(row: DbRecord, key: string, field: FieldSpec, raw: string) {
    await writePatch(row, { [key]: parseFieldValue(field, raw) })
  }

  function writeCellValue(row: DbRecord, key: string, field: FieldSpec, next: unknown) {
    const flat = parseTagFlatColumnKey(key)
    if (flat && schema) {
      const source = tagSourceKey(schema)
      void writePatch(row, { [source]: patchTagFlatValue(row, key, next, source) })
      return
    }
    void writePatch(row, { [key]: next })
  }

  async function writeBatchCellValues(
    mutations: Array<{ row: DbRecord; key: string; field: FieldSpec; value: unknown }>,
  ) {
    if (!mutations.length) return
    const activeSchema = schemaRef.current ?? schema
    const source = activeSchema ? tagSourceKey(activeSchema) : 'tag'
    const byRow = new Map<string, { row: DbRecord; content: Record<string, unknown> }>()

    for (const item of mutations) {
      const id = item.row.id
      let bucket = byRow.get(id)
      if (!bucket) {
        const latest =
          itemsRef.current.find((rec) => rec.id === id) ??
          (detailRowRef.current?.id === id ? detailRowRef.current : null) ??
          item.row
        bucket = { row: latest, content: {} }
        byRow.set(id, bucket)
      }
      const flat = parseTagFlatColumnKey(item.key)
      if (flat && activeSchema) {
        const baseRow: DbRecord = Object.prototype.hasOwnProperty.call(bucket.content, source)
          ? { ...bucket.row, [source]: bucket.content[source] }
          : bucket.row
        bucket.content[source] = patchTagFlatValue(baseRow, item.key, item.value, source)
      } else {
        bucket.content[item.key] = item.value
      }
    }

    const groupedEntries = Array.from(byRow.values()).filter((entry) => Object.keys(entry.content).length > 0)
    if (!groupedEntries.length) return

    const releases: Array<() => void> = []
    try {
      quietUntil.current = Date.now() + 800
      for (const { row, content } of groupedEntries) {
        releases.push(pendingFieldTrackerRef.current!.track(row.id, content))
        if (dataPathRef.current === dataPath) {
          setDetailRow((prev) => (prev?.id === row.id ? overlayListedRow(prev, { ...prev, ...content }) : prev))
        }
      }

      await tableEditHistory.editBatch(
        groupedEntries.map(({ row, content }) => {
          const path = `${dataPath}/${row.id}`
          const beforeRow = row
          return {
            key: path,
            patch: content,
            read: async () => itemsRef.current.find((item) => item.id === row.id) ?? beforeRow,
            write: async (patch) => {
              if (dataPathRef.current === dataPath) {
                patchRecord(path, patch, { groupBy: groupByRef.current, invalidateReads: false })
                setDetailRow((prev) => (prev?.id === row.id ? overlayListedRow(prev, { ...prev, ...patch }) : prev))
              }
              const staticUpdate = staticSourceRef?.current?.mutations?.update
              let next: DbRecord | undefined
              if (staticUpdate) {
                const updated = await staticUpdate(beforeRow, patch)
                next = updated ?? overlayListedRow(beforeRow, { ...beforeRow, ...patch })
              } else {
                const data = await readJson<{ value?: DbRecord }>('/api/db/update', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ path, content: patch }),
                })
                next = data.value
              }
              if (!next) throw new Error(fsT('mutation.saveNoRecord'))
              if (dataPathRef.current === dataPath) {
                const displayed = next.id === row.id ? next : overlayListedRow(row, { ...next, id: row.id })
                const merge = (item: DbRecord) => (item.id === row.id ? overlayListedRow(item, displayed) : item)
                const merged = overlayListedRow(itemsRef.current.find((item) => item.id === row.id) ?? row, displayed)
                const stillMatches = matchListFilterRecord(merged, queryFiltersRef.current, schemaRef.current, tagCatalogRef.current)
                if (stillMatches) {
                  mapListedRecords(merge)
                } else {
                  dropListedRecords([row.id], { keepHistory: true })
                }
                const protectedDisplay = applyPendingDetailPatches(displayed)
                setDetailRow((prev) => (prev?.id === row.id ? overlayListedRow(prev, protectedDisplay) : prev))
                patchRecord(path, displayed, { groupBy: groupByRef.current, publish: true })
                announceListChange(stillMatches, path)
                quietUntil.current = Date.now() + 800
              } else {
                invalidateCollection(dataPath)
              }
              return next
            },
          }
        }),
      )
    } catch (err) {
      if (dataPathRef.current !== dataPath) return
      quietUntil.current = 0
      setError(String(err))
    } finally {
      for (const release of releases) release()
    }
  }

  async function resolveContentConflict(strategy: 'keep-local' | 'take-remote' | 'apply-merged') {
    const active = detailConflictRef?.current
    const row = detailRowRef.current
    if (!active || !row || !bodyKey) {
      setDetailConflict?.(null)
      return
    }
    if (strategy === 'take-remote') {
      contentVersions.current.set(active.path, active.actualVersion)
      const baseDocs = baseDocsStore()
      if (active.remoteDoc) baseDocs.set(active.path, active.remoteDoc)
      else baseDocs.delete(active.path)
      pendingMergedEchoSet(baseDocs).delete(active.path)
      setDetailConflict?.(null)
      setDetailBody(active.remoteBody)
      setDetailDoc?.(active.remoteDoc)
      setDetailBodyStatus('ready')
      setDetailBodyError('')
      flashNotice?.(fsT('mutation.adoptedRemote'))
      return
    }
    if (strategy === 'apply-merged' && active.mergedPreview) {
      const mergedMd = serializeDocFallbackMarkdown(active.mergedPreview)
      setDetailConflict?.(null)
      await writePatch(row, {
        [bodyKey]: makeEditorContentPayload(mergedMd, active.mergedPreview, { force: true }),
      })
      flashNotice?.(fsT('mutation.appliedMerged'))
      return
    }
    // keep-local
    setDetailConflict?.(null)
    await writePatch(row, {
      [bodyKey]: active.localDoc
        ? makeEditorContentPayload(active.localBody, active.localDoc, { force: true })
        : active.localBody,
    })
    flashNotice?.(fsT('mutation.keptLocal'))
  }

  return {
    executeAction,
    writePatch,
    resolveContentConflict,
    insertCreatedRecord,
    createChildRecord,
    groupCreateSeed,
    createInGroup,
    createRecord,
    executeDeleteRecord,
    executeDeleteRecords,
    exportPicked,
    executeBulkEdit,
    executeBulkTag,
    writeOne,
    writeCellValue,
    writeBatchCellValues,
  }
}
