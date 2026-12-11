import { useCallback, useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { emitAppEvent } from '@biu/web-client/app-events'
import type { DbRecord } from '@biu/type-file-system'
import {
  isEditorDoc,
  type EditorContentConflictState,
  type EditorDoc,
} from '@biu/type-file-system/editor-doc'
import { overlayListedRow, patchListCacheRecords } from './browser-list-cache.ts'
import { DATA_COLLECTION_PATH } from './database-path.ts'
import { invalidateListReads, isAbortError, readJson } from './db-client.ts'
import { FSDB_DETAIL_REFRESH_EVENT } from './fsdb-events.ts'
import { rememberPrefetchedContent, rememberPrefetchedRecord } from './record-prefetch.ts'
import { KeyedSerialQueue, PendingFieldPatchTracker } from './record-write-queue.ts'
import { pullTags } from './tag-catalog.ts'
import { fsT } from './locales/index.ts'

export interface UseBrowserDetailLoaderOptions {
  dataPath: string
  detailIdRef: RefObject<string | null>
  detailRowRef: RefObject<DbRecord | null>
  setDetailRow: Dispatch<SetStateAction<DbRecord | null>>
  setDetailBody: Dispatch<SetStateAction<unknown>>
  setDetailDoc: Dispatch<SetStateAction<EditorDoc | null>>
  setDetailYjsSnapshot?: Dispatch<SetStateAction<string | null>>
  setDetailConflict: Dispatch<SetStateAction<EditorContentConflictState | null>>
  setDetailBodyStatus: Dispatch<SetStateAction<'loading' | 'ready' | 'failed'>>
  setDetailBodyError: Dispatch<SetStateAction<string>>
  mapListedRecordsRef: RefObject<(map: (row: DbRecord) => DbRecord) => void>
}

/**
 * 无头详情加载与写队列控制器：
 * 管理详情记录/正文拉取、版本冲突状态、待提交字段补丁覆盖与串行写队列。
 */
export function useBrowserDetailLoader(opts: UseBrowserDetailLoaderOptions) {
  const {
    dataPath,
    detailIdRef,
    detailRowRef,
    setDetailRow,
    setDetailBody,
    setDetailDoc,
    setDetailYjsSnapshot,
    setDetailConflict,
    setDetailBodyStatus,
    setDetailBodyError,
    mapListedRecordsRef,
  } = opts

  const pendingFieldTrackerRef = useRef<PendingFieldPatchTracker | null>(null)
  if (!pendingFieldTrackerRef.current) pendingFieldTrackerRef.current = new PendingFieldPatchTracker()

  const applyPendingDetailPatches = useCallback(
    (row: DbRecord): DbRecord => pendingFieldTrackerRef.current!.overlay(row, overlayListedRow),
    [],
  )

  const contentGen = useRef(0)
  const bodyAbortRef = useRef<AbortController | null>(null)
  const recordAbortRef = useRef<AbortController | null>(null)
  const bumpContentGen = useCallback(() => {
    contentGen.current += 1
    bodyAbortRef.current?.abort()
    bodyAbortRef.current = null
  }, [])
  useEffect(() => {
    return () => {
      bodyAbortRef.current?.abort()
      bodyAbortRef.current = null
      recordAbortRef.current?.abort()
      recordAbortRef.current = null
    }
  }, [])
  const contentVersions = useRef(new Map<string, number>())
  const contentBaseDocs = useRef(new Map<string, EditorDoc>())
  const contentWriteQueueRef = useRef<KeyedSerialQueue | null>(null)
  if (!contentWriteQueueRef.current) contentWriteQueueRef.current = new KeyedSerialQueue()
  const fieldWriteQueueRef = useRef<KeyedSerialQueue | null>(null)
  if (!fieldWriteQueueRef.current) fieldWriteQueueRef.current = new KeyedSerialQueue()
  const recordGen = useRef(0)

  const sourceRecordPath = useCallback(
    (row?: DbRecord | null, id = '') => {
      const table = String(row?.tablePath ?? '').trim()
      const source = String(row?.sourceId ?? '').trim()
      if (dataPath === DATA_COLLECTION_PATH && table && source) return `${table}/${source}`
      return `${dataPath}/${id || row?.id || ''}`
    },
    [dataPath],
  )

  const sourceDeleteTarget = useCallback(
    (row?: DbRecord | null) => {
      const table = String(row?.tablePath ?? '').trim()
      const source = String(row?.sourceId ?? '').trim()
      if (dataPath === DATA_COLLECTION_PATH && table && source) return { path: table, id: source }
      return { path: dataPath, id: String(row?.id ?? '') }
    },
    [dataPath],
  )

  const pullDetailBody = useCallback((pullOpts?: { fresh?: boolean }) => {
    bodyAbortRef.current?.abort()
    bodyAbortRef.current = null
    const id = detailIdRef.current
    if (!id) {
      setDetailBody(null)
      setDetailDoc(null)
      setDetailYjsSnapshot?.(null)
      setDetailConflict(null)
      setDetailBodyStatus('ready')
      setDetailBodyError('')
      return
    }
    const path = sourceRecordPath(detailRowRef.current, id)
    const gen = ++contentGen.current
    const controller = new AbortController()
    bodyAbortRef.current = controller
    void readJson<{ value?: unknown; doc?: unknown; yjsSnapshot?: string | null; version?: number }>(
      `/api/db/content?path=${encodeURIComponent(path)}&includeBody=0&includeYjs=1`,
      { signal: controller.signal },
      { fresh: pullOpts?.fresh !== false },
    )
      .then((data) => {
        if (controller.signal.aborted || gen !== contentGen.current || contentWriteQueueRef.current!.hasPending(path)) return
        const parsedDoc = isEditorDoc(data.doc) ? data.doc : null
        const resolvedYjsSnapshot =
          typeof data.yjsSnapshot === 'string' && data.yjsSnapshot.length > 0 ? data.yjsSnapshot : null
        // Defer fallback markdown generation until actually needed for write/export/source mode;
        // RecordEditor hydrates directly from `parsedDoc` AST without touching `value`.
        const resolvedValue = data.value !== undefined ? data.value : null
        rememberPrefetchedContent(path, {
          ...data,
          value: resolvedValue,
          doc: parsedDoc,
          yjsSnapshot: resolvedYjsSnapshot,
        })
        if (Number.isInteger(data.version)) {
          contentVersions.current.set(path, data.version!)
          if (parsedDoc) contentBaseDocs.current.set(path, parsedDoc)
          else contentBaseDocs.current.delete(path)
        } else {
          contentVersions.current.delete(path)
          contentBaseDocs.current.delete(path)
        }
        setDetailBody(resolvedValue)
        setDetailDoc(parsedDoc)
        setDetailYjsSnapshot?.(resolvedYjsSnapshot)
        setDetailConflict(null)
        setDetailBodyStatus('ready')
        setDetailBodyError('')
      })
      .catch((error) => {
        if (isAbortError(error) || controller.signal.aborted || gen !== contentGen.current) return
        setDetailBody(null)
        setDetailDoc(null)
        setDetailYjsSnapshot?.(null)
        setDetailBodyStatus('failed')
        setDetailBodyError(error instanceof Error ? error.message : fsT('mutation.bodyLoadFailed'))
      })
      .finally(() => {
        if (bodyAbortRef.current === controller) bodyAbortRef.current = null
      })
  }, [
    detailIdRef,
    detailRowRef,
    setDetailBody,
    setDetailBodyError,
    setDetailBodyStatus,
    setDetailConflict,
    setDetailDoc,
    setDetailYjsSnapshot,
    sourceRecordPath,
  ])

  const pullDetailRecord = useCallback(() => {
    recordAbortRef.current?.abort()
    recordAbortRef.current = null
    const id = detailIdRef.current
    if (!id) return
    const gen = ++recordGen.current
    const controller = new AbortController()
    recordAbortRef.current = controller
    void readJson<{ value?: DbRecord }>(
      `/api/db/read?path=${encodeURIComponent(`${dataPath}/${id}`)}`,
      { signal: controller.signal },
      { fresh: true },
    )
      .then((data) => {
        const row = data.value
        if (controller.signal.aborted || gen !== recordGen.current || !row?.id) return
        rememberPrefetchedRecord(`${dataPath}/${id}`, row)
        setDetailRow((prev) => {
          if (prev?.id && prev.id !== row.id) return prev
          return applyPendingDetailPatches({ ...prev, ...row, banner: row.banner ?? null })
        })
        mapListedRecordsRef.current((item) => (item.id === row.id ? overlayListedRow(item, row) : item))
        patchListCacheRecords(dataPath, (item) => (item.id === row.id ? overlayListedRow(item, row) : item))
      })
      .catch((error) => {
        if (isAbortError(error) || controller.signal.aborted || gen !== recordGen.current) return
        console.warn('[fsdb] pullDetailRecord failed', dataPath, error)
      })
      .finally(() => {
        if (recordAbortRef.current === controller) recordAbortRef.current = null
      })
  }, [applyPendingDetailPatches, dataPath, detailIdRef, mapListedRecordsRef, setDetailRow])

  const refreshOpenDetail = useCallback(() => {
    invalidateListReads()
    void pullTags()
    pullDetailBody()
    pullDetailRecord()
    const id = detailIdRef.current
    if (id) {
      emitAppEvent(FSDB_DETAIL_REFRESH_EVENT, { path: dataPath, id })
    }
  }, [dataPath, detailIdRef, pullDetailBody, pullDetailRecord])

  return {
    pendingFieldTrackerRef,
    applyPendingDetailPatches,
    contentGen,
    bumpContentGen,
    contentVersions,
    contentBaseDocs,
    contentWriteQueueRef,
    fieldWriteQueueRef,
    recordGen,
    sourceRecordPath,
    sourceDeleteTarget,
    pullDetailBody,
    pullDetailRecord,
    refreshOpenDetail,
  }
}
