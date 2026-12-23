import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react'
import { runWithFinally as runAsyncFinally } from '@biu/web-client/async-utils'
import type { CollectionInfo, CollectionSchema, DbRecord } from '@biu/type-file-system'
import type { EditorContentConflictState, EditorDoc } from '@biu/type-file-system/editor-doc'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import { displayNameForView, stampRowOpenTarget } from '../catalog-views.ts'
import { fsT } from './locales/index.ts'
import { encodeListFilter, resolveViewFilterTree, type SortRule } from '../query-logic.ts'
import { overviewStampOf } from './browser-list-cache.ts'
import { paintCollectionViews } from './collection-nav.ts'
import { setViaDataCrumbs, viaDataViewId } from './data-chrome.ts'
import { DATA_COLLECTION_PATH, isAccessRequestableCollection } from './database-path.ts'
import { HttpError, listCollection, readJson } from './db-client.ts'
import { overlayListed } from './fields.ts'
import { draftFromRecord, sameStringDraft } from './fsdb-cells.tsx'
import { FSDB_CRUMB_LABELS_EVENT, emitFsdbEvent } from './fsdb-events.ts'
import { showRecordInInspector } from './inspector-db-route.ts'
import { recordPreviewMascot } from './record-mark.tsx'
import {
  hydrateContentFromIdb,
  hydrateRecordFromIdb,
  peekPrefetchedContent,
  peekPrefetchedRecord,
  rememberPrefetchedRecord,
} from './record-prefetch.ts'
import type { KeyedSerialQueue } from './record-write-queue.ts'
import { normalizePageSize, type SavedView } from './saved-view.ts'
import { buildCrumbs, type CrumbTarget } from './sidebar-nav.ts'
import { crumbRecordLabel, recordPreviewEmoji } from './sidebar-preview.ts'
import type { TableCellCursor } from './table-keys.ts'
import { assignRef } from './table-ref-helpers.ts'
import { withManualOrderSorts } from './use-browser-list-loader.ts'
import { findViewNeighbor, indexOnPage, locateViewRecord, type ViewNeighborQuery } from './view-adjacent.ts'
import { rememberRecords, viewForPath } from './view-storage.ts'

const preloadRecordDetail = () => {
  void import('./browser-detail-stage.tsx')
}

export type OriginViewNav = {
  items: Array<DbRecord & { id: string }>
  total: number
  page: number
  pageSize: number
  viewId: string
  query: ViewNeighborQuery
}

export interface UseBrowserDetailControllerOptions {
  collectionPath: string
  dataPath: string
  title: string
  tables: CollectionInfo[]
  chrome?: CollectionChrome
  schema?: CollectionSchema
  bodyKey: string | null
  isDataOverview: boolean
  crumbFromData: boolean
  nested: boolean
  sheet: boolean
  localData: boolean
  inspectorPaneId?: string
  routeRecordId: string | null
  routeViewId?: string
  routeViewReady?: boolean
  hasStaticSource?: boolean
  activeViewId: string | null
  activeView?: SavedView
  views: SavedView[]
  items: DbRecord[]
  total: number
  page: number
  pageSize: number
  fetchQuery: string
  sortField: string
  sortDir: 'asc' | 'desc'
  sorts: SortRule[]
  queryFilters: Record<string, unknown> | undefined
  listColumns: string[] | undefined
  openDetailId: string | null
  detailRow: DbRecord | null
  originNav: OriginViewNav | null
  detailBody: unknown
  itemsRef: RefObject<DbRecord[]>
  detailRowRef: RefObject<DbRecord | null>
  pageRef: RefObject<HTMLDivElement | null>
  hydratedDetail: RefObject<string>
  contentGen: RefObject<number>
  contentVersions: RefObject<Map<string, number>>
  contentBaseDocs?: RefObject<Map<string, EditorDoc>>
  contentWriteQueueRef: RefObject<KeyedSerialQueue | null>
  bumpContentGen: () => void
  sourceRecordPath: (row: DbRecord | null, id: string) => string
  applyPendingDetailPatches: (row: DbRecord) => DbRecord
  pullDetailBody: (pullOpts?: { fresh?: boolean }) => void
  setOpenDetailId: Dispatch<SetStateAction<string | null>>
  setDetailRow: Dispatch<SetStateAction<DbRecord | null>>
  setOriginNav: Dispatch<SetStateAction<OriginViewNav | null>>
  setDetailBody: Dispatch<SetStateAction<unknown>>
  setDetailDoc: Dispatch<SetStateAction<EditorDoc | null>>
  setDetailYjsSnapshot?: Dispatch<SetStateAction<string | null>>
  setDetailConflict: Dispatch<SetStateAction<EditorContentConflictState | null>>
  setDetailBodyStatus: Dispatch<SetStateAction<'loading' | 'ready' | 'failed'>>
  setDetailBodyError: Dispatch<SetStateAction<string>>
  setDraft: Dispatch<SetStateAction<Record<string, string>>>
  setError: (error: string) => void
  setPage: (next: number | ((prev: number) => number)) => void
  setCellPop: Dispatch<SetStateAction<(TableCellCursor & { seed?: string }) | null>>
  selectViewRef: RefObject<(view: SavedView) => void>
  onOpenTable?: (path: string, viewId?: string, opts?: { newTab?: boolean; split?: 'right' }) => void
  onOpenRecord?: (recordId: string, viewId?: string | null, collection?: string) => void
  onCloseRecord?: () => void
  onCrumbTarget?: (target: CrumbTarget) => void
}

/**
 * 无头记录详情控制器：
 * 管理行打开/分屏、详情记录拉取与无权限 404 门禁、正文与草稿同步、
 * 上/下一条跨页步进以及面包屑导航与记录缓存发布。
 */
export function useBrowserDetailController(opts: UseBrowserDetailControllerOptions) {
  const {
    collectionPath,
    dataPath,
    title,
    tables,
    chrome,
    schema,
    bodyKey,
    isDataOverview,
    crumbFromData,
    nested,
    sheet,
    localData,
    inspectorPaneId,
    routeRecordId,
    routeViewId,
    routeViewReady = true,
    hasStaticSource = false,
    activeViewId,
    activeView,
    views,
    items,
    total,
    page,
    pageSize,
    fetchQuery,
    sortField,
    sortDir,
    sorts,
    queryFilters,
    listColumns,
    openDetailId,
    detailRow,
    originNav,
    detailBody,
    itemsRef,
    detailRowRef,
    pageRef,
    hydratedDetail,
    contentGen,
    contentVersions,
    contentBaseDocs,
    contentWriteQueueRef,
    bumpContentGen,
    sourceRecordPath,
    applyPendingDetailPatches,
    pullDetailBody,
    setOpenDetailId,
    setDetailRow,
    setOriginNav,
    setDetailBody,
    setDetailDoc,
    setDetailYjsSnapshot,
    setDetailConflict,
    setDetailBodyStatus,
    setDetailBodyError,
    setDraft,
    setError,
    setPage,
    setCellPop,
    selectViewRef,
    onOpenTable,
    onOpenRecord,
    onCloseRecord,
    onCrumbTarget,
  } = opts

  const detailId = openDetailId
  const [detailAccessDenied, setDetailAccessDenied] = useState(false)
  const [viewNav, setViewNav] = useState<{
    items: Array<DbRecord & { id: string }>
    total: number
    page: number
    pageSize: number
    key: string
  } | null>(null)
  const steppingView = useRef(false)

  const setDetailId = (id: string | null, row?: DbRecord | null) => {
    if (id) setCellPop(null)
    setOpenDetailId(id)
    if (id && row) setDetailRow(row)
    if (!id) setDetailRow(null)
    queueMicrotask(() => {
      if (id) onOpenRecord?.(id, activeViewId, dataPath)
      else onCloseRecord?.()
    })
  }

  const openRow = (row: DbRecord, onOpenRow?: (row: DbRecord) => boolean) => {
    setCellPop(null)
    const jump = chrome?.openRow?.(row)
    const fromData = isDataOverview || (crumbFromData && Boolean(detailId))
    if (inspectorPaneId) {
      if (fromData) setViaDataCrumbs(true, isDataOverview ? (activeViewId ?? undefined) : viaDataViewId())
      else setViaDataCrumbs(false)
      if (jump && jump.kind === 'table') {
        onOpenTable?.(jump.path, jump.viewId, { newTab: true })
        return
      }
      if (jump && jump.kind === 'record') {
        showRecordInInspector(
          jump.collection ?? collectionPath,
          jump.recordId,
          fromData ? undefined : activeViewId,
          { newTab: true, sourcePaneId: inspectorPaneId },
        )
        return
      }
      if (onOpenRow?.(row)) return
      showRecordInInspector(collectionPath, row.id, fromData ? undefined : activeViewId, {
        newTab: true,
        sourcePaneId: inspectorPaneId,
      })
      return
    }
    if (jump && jump.kind === 'table') {
      onOpenTable?.(jump.path, jump.viewId)
      return
    }
    if (jump && jump.kind === 'record') {
      if (onOpenRecord) {
        onOpenRecord(jump.recordId, activeViewId, jump.collection)
        return
      }
    }
    if (onOpenRow?.(row)) return
    setDetailId(row.id, row)
  }

  const openRowSplit = (row: DbRecord) => {
    const jump = chrome?.openRow?.(row)
    const fromData = isDataOverview || (crumbFromData && Boolean(detailId))
    if (fromData) setViaDataCrumbs(true, isDataOverview ? (activeViewId ?? undefined) : viaDataViewId())
    else setViaDataCrumbs(false)
    const splitOpts = nested
      ? { newTab: true, split: 'right' as const, ...(inspectorPaneId ? { sourcePaneId: inspectorPaneId } : {}) }
      : undefined
    if (jump && jump.kind === 'record') {
      showRecordInInspector(
        jump.collection ?? collectionPath,
        jump.recordId,
        fromData ? undefined : activeViewId,
        splitOpts,
      )
      return
    }
    if (jump && jump.kind === 'table') {
      onOpenTable?.(jump.path, jump.viewId, nested ? { newTab: true, split: 'right' } : { newTab: true })
      return
    }
    showRecordInInspector(collectionPath, row.id, fromData ? undefined : activeViewId, splitOpts)
  }

  useEffect(() => {
    if (routeRecordId) preloadRecordDetail()
  }, [routeRecordId])

  useLayoutEffect(() => {
    setOpenDetailId(routeRecordId)
    if (!routeRecordId) {
      setDetailRow(null)
      setError('')
    }
  }, [routeRecordId, setDetailRow, setError, setOpenDetailId])

  useEffect(() => {
    if (!detailId) {
      setDetailRow(null)
      setDetailAccessDenied(false)
      return
    }
    let cancelled = false
    setDetailAccessDenied(false)
    const recordPath = `${dataPath}/${detailId}`
    const warmRow = peekPrefetchedRecord(recordPath)
    if (warmRow?.id) {
      setDetailRow((prev) => (prev?.id === warmRow.id ? prev : applyPendingDetailPatches(warmRow)))
      return
    }
    let networkSettled = false
    void hydrateRecordFromIdb(recordPath).then((idbRow) => {
      if (cancelled || networkSettled || !idbRow?.id) return
      setDetailRow((prev) => (prev?.id === idbRow.id ? prev : applyPendingDetailPatches(idbRow)))
    })
    void readJson<{ value?: DbRecord }>(`/api/db/read?path=${encodeURIComponent(recordPath)}`)
      .then((data) => {
        networkSettled = true
        const row = data.value
        if (cancelled || !row?.id) return
        rememberPrefetchedRecord(recordPath, row)
        setDetailAccessDenied(false)
        setDetailRow(applyPendingDetailPatches(row))
      })
      .catch((error) => {
        if (cancelled || !(error instanceof HttpError) || error.status !== 404) return
        if (itemsRef.current.some((item) => item.id === detailId)) return
        if (!localData && isAccessRequestableCollection(collectionPath)) {
          setDetailRow(null)
          setDetailAccessDenied(true)
          return
        }
        setOpenDetailId(null)
        setDetailRow(null)
        queueMicrotask(() => onCloseRecord?.())
      })
    return () => {
      cancelled = true
    }
  }, [applyPendingDetailPatches, collectionPath, dataPath, detailId, itemsRef, localData, onCloseRecord, setDetailRow, setOpenDetailId])

  const listedSelected = detailId ? items.find((item) => item.id === detailId) : undefined
  const selected = useMemo(() => {
    if (!detailId) return null
    if (detailRow?.id === detailId) {
      const merged = listedSelected ? overlayListed(detailRow, listedSelected, listColumns) : detailRow
      return applyPendingDetailPatches(merged)
    }
    return applyPendingDetailPatches(listedSelected ?? { id: detailId })
  }, [applyPendingDetailPatches, detailId, detailRow, listColumns, listedSelected])

  const effectiveSorts = useMemo(
    () => withManualOrderSorts(sorts, schema?.labelField ?? 'title'),
    [schema?.labelField, sorts],
  )
  const effectiveSortField = effectiveSorts[0]?.field ?? sortField
  const effectiveSortDir = effectiveSorts[0]?.dir ?? sortDir
  const viewNavQueryKey = useMemo(
    () =>
      JSON.stringify([
        dataPath,
        activeViewId ?? routeViewId ?? '',
        fetchQuery,
        effectiveSortField,
        effectiveSortDir,
        effectiveSorts,
        queryFilters ?? null,
        pageSize,
        listColumns ?? null,
      ]),
    [
      activeViewId,
      dataPath,
      effectiveSortDir,
      effectiveSortField,
      effectiveSorts,
      fetchQuery,
      listColumns,
      pageSize,
      queryFilters,
      routeViewId,
    ],
  )

  const directViewIndex = selected && total > 0 ? indexOnPage(selected.id, items, page, pageSize) : null
  const activeViewNav = viewNav && viewNav.key === viewNavQueryKey ? viewNav : null
  const fallbackViewIndex =
    selected && activeViewNav
      ? indexOnPage(selected.id, activeViewNav.items, activeViewNav.page, activeViewNav.pageSize)
      : null
  const activeNavItems = directViewIndex != null ? items : (activeViewNav?.items ?? items)
  const activeNavPage = directViewIndex != null ? page : (activeViewNav?.page ?? page)
  const activeNavPageSize = directViewIndex != null ? pageSize : (activeViewNav?.pageSize ?? pageSize)
  const activeNavTotal = directViewIndex != null ? total : (activeViewNav?.total ?? total)
  const viewIndex = directViewIndex ?? fallbackViewIndex

  const originStamp = crumbFromData ? overviewStampOf(collectionPath, selected, detailId) : ''
  const originIndex = crumbFromData
    ? originNav
      ? indexOnPage(originStamp, originNav.items, originNav.page, originNav.pageSize)
      : null
    : viewIndex
  const originTotal = crumbFromData ? (originNav?.total ?? 0) : activeNavTotal
  const canStepPrev = originIndex != null && originIndex > 0
  const canStepNext = originIndex != null && originIndex < originTotal - 1

  const stepViewRecord = async (delta: -1 | 1) => {
    if (!selected || steppingView.current) return
    steppingView.current = true
    await runAsyncFinally(
      async () => {
        if (crumbFromData && originNav) {
          const hit = await findViewNeighbor({
            currentId: originStamp,
            delta,
            items: originNav.items,
            page: originNav.page,
            pageSize: originNav.pageSize,
            total: originNav.total,
            query: originNav.query,
            list: listCollection,
          })
          if (!hit) return
          if (hit.items && hit.total != null) {
            setOriginNav((prev) =>
              prev
                ? {
                    ...prev,
                    items: hit.items as Array<DbRecord & { id: string }>,
                    total: hit.total!,
                    page: hit.page,
                  }
                : prev,
            )
          }
          const stamp = stampRowOpenTarget(hit.row ?? { id: hit.id })
          if (!stamp) return
          onOpenRecord?.(stamp.recordId, undefined, stamp.collection)
          return
        }
        const hit = await findViewNeighbor({
          currentId: selected.id,
          delta,
          items: activeNavItems,
          page: activeNavPage,
          pageSize: activeNavPageSize,
          total: activeNavTotal,
          query: {
            path: dataPath,
            query: fetchQuery,
            sortField: effectiveSortField,
            sortDir: effectiveSortDir,
            sorts: effectiveSorts,
            filters: queryFilters,
            columns: listColumns,
          },
          list: listCollection,
        })
        if (!hit) return
        if (hit.items && hit.total != null) {
          setViewNav({
            items: hit.items as Array<DbRecord & { id: string }>,
            total: hit.total,
            page: hit.page,
            pageSize: activeNavPageSize,
            key: viewNavQueryKey,
          })
        }
        if (hit.page !== page) setPage(hit.page)
        setDetailId(hit.id, hit.row ?? null)
      },
      () => {
        steppingView.current = false
      },
    )
  }

  const detachedRecord = Boolean(routeRecordId && !routeViewId)

  useEffect(() => {
    if (crumbFromData || !detailId || detachedRecord || hasStaticSource || !routeViewReady) return
    if (directViewIndex != null) return
    if (activeViewNav && indexOnPage(detailId, activeViewNav.items, activeViewNav.page, activeViewNav.pageSize) != null) {
      return
    }
    let cancelled = false
    const reqSize = normalizePageSize(pageSize)
    const queryObj: ViewNeighborQuery = {
      path: dataPath,
      query: fetchQuery,
      sortField: effectiveSortField,
      sortDir: effectiveSortDir,
      sorts: effectiveSorts,
      filters: queryFilters,
      columns: listColumns,
    }
    void locateViewRecord(detailId, reqSize, total, queryObj, listCollection)
      .then((located) => {
        if (cancelled || !located) return
        setViewNav({
          items: located.items as Array<DbRecord & { id: string }>,
          total: located.total,
          page: located.page,
          pageSize: reqSize,
          key: viewNavQueryKey,
        })
      })
      .catch(() => {
        /* best-effort neighbor lookup */
      })
    return () => {
      cancelled = true
    }
  }, [
    activeViewNav,
    crumbFromData,
    dataPath,
    detachedRecord,
    detailId,
    directViewIndex,
    effectiveSortDir,
    effectiveSortField,
    effectiveSorts,
    fetchQuery,
    hasStaticSource,
    listColumns,
    pageSize,
    queryFilters,
    routeViewReady,
    total,
    viewNavQueryKey,
  ])

  useEffect(() => {
    if (!crumbFromData || !detailId) {
      setOriginNav(null)
      return
    }
    const viewId = viaDataViewId()
    const view = viewForPath(DATA_COLLECTION_PATH, viewId)
    const size = normalizePageSize(view?.pageSize)
    const queryObj: ViewNeighborQuery = {
      path: DATA_COLLECTION_PATH,
      query: view?.query || '',
      sortField: view?.sortField || 'updatedAt',
      sortDir: view?.sortDir || 'desc',
      sorts: view?.sorts,
      filters: encodeListFilter(view?.filters ?? {}, resolveViewFilterTree(view ?? { filters: {} })),
      columns: ['title', 'table', 'tablePath', 'sourceId', 'emoji', 'mascot'],
    }
    const stampId = overviewStampOf(collectionPath, detailRow, detailId)
    let cancelled = false
    void (async () => {
      const located = await locateViewRecord(stampId, size, 0, queryObj, listCollection)
      if (cancelled) return
      if (!located) {
        const first = await listCollection({
          path: DATA_COLLECTION_PATH,
          limit: size,
          offset: 0,
          query: queryObj.query,
          sortField: queryObj.sortField,
          sortDir: queryObj.sortDir,
          sorts: queryObj.sorts,
          filters: queryObj.filters,
          columns: queryObj.columns,
        })
        if (cancelled) return
        setOriginNav({ items: first.items, total: first.total, page: 0, pageSize: size, viewId, query: queryObj })
        return
      }
      setOriginNav({
        items: located.items as Array<DbRecord & { id: string }>,
        total: located.total,
        page: located.page,
        pageSize: size,
        viewId,
        query: queryObj,
      })
    })()
    return () => {
      cancelled = true
    }
  }, [collectionPath, crumbFromData, detailId, detailRow, setOriginNav])

  useEffect(() => {
    // A sheet shows source records, not tag definitions. Publishing its stamped
    // IDs under /tags overwrites the outer tag list's breadcrumb records.
    if (sheet) return
    const rows = items.map((row) => ({
      id: row.id,
      label: crumbRecordLabel(row, schema?.labelField),
      emoji: recordPreviewEmoji(row),
      mascot: recordPreviewMascot(row),
    }))
    if (selected && !rows.some((row) => row.id === selected.id)) {
      rows.push({
        id: selected.id,
        label: crumbRecordLabel(selected, schema?.labelField),
        emoji: recordPreviewEmoji(selected),
        mascot: recordPreviewMascot(selected),
      })
    }
    rememberRecords(collectionPath, rows, routeViewId ?? activeViewId ?? undefined)
    emitFsdbEvent(FSDB_CRUMB_LABELS_EVENT)
  }, [activeViewId, collectionPath, items, routeViewId, schema?.labelField, selected, sheet])

  useEffect(() => {
    assignRef(hydratedDetail, '')
    if (!detailId || !schema) {
      setDraft({})
      return
    }
  }, [detailId, hydratedDetail, schema, setDraft])

  useEffect(() => {
    if (!detailId || !schema) return
    if (detailRow?.id !== detailId) return
    const protectedRow = applyPendingDetailPatches(detailRow)
    const next = draftFromRecord(schema, protectedRow, bodyKey, detailBody)
    setDraft((prev) => {
      const labelKey = schema.labelField
      if (labelKey && typeof document !== 'undefined') {
        const active = document.activeElement
        if (
          active instanceof HTMLElement &&
          active.classList.contains('fsdb-detail-title-input') &&
          pageRef.current?.contains(active) &&
          prev[labelKey] !== undefined
        ) {
          next[labelKey] = prev[labelKey]!
        }
      }
      return sameStringDraft(prev, next) ? prev : next
    })
    assignRef(hydratedDetail, detailId)
  }, [applyPendingDetailPatches, bodyKey, detailBody, detailId, detailRow, hydratedDetail, pageRef, schema, setDraft])

  useEffect(() => {
    if (!bodyKey || !detailId || !schema) return
    const formatted = draftFromRecord(schema, { id: detailId }, bodyKey, detailBody)[bodyKey] ?? ''
    setDraft((prev) => (prev[bodyKey] === formatted ? prev : { ...prev, [bodyKey]: formatted }))
  }, [bodyKey, detailBody, detailId, schema, setDraft])

  const hasContentField = dataPath === DATA_COLLECTION_PATH || !schema || Boolean(schema.contentField)

  useEffect(() => {
    if (!detailId) {
      bumpContentGen()
      setDetailBody(null)
      setDetailDoc(null)
      setDetailYjsSnapshot?.(null)
      setDetailConflict(null)
      setDetailBodyStatus('ready')
      setDetailBodyError('')
      return
    }
    if (!hasContentField) {
      bumpContentGen()
      setDetailBody(bodyKey ? (detailRowRef.current?.[bodyKey] ?? null) : null)
      setDetailDoc(null)
      setDetailYjsSnapshot?.(null)
      setDetailConflict(null)
      setDetailBodyStatus('ready')
      setDetailBodyError('')
      return
    }
    const path = sourceRecordPath(detailRowRef.current, detailId)
    const warm = peekPrefetchedContent(path)
    if (warm) {
      bumpContentGen()
      if (Number.isInteger(warm.version)) {
        contentVersions.current.set(path, warm.version!)
        if (warm.doc) contentBaseDocs?.current.set(path, warm.doc)
        else contentBaseDocs?.current.delete(path)
      } else {
        contentBaseDocs?.current.delete(path)
      }
      setDetailBody(warm.value)
      setDetailDoc(warm.doc)
      setDetailYjsSnapshot?.(warm.yjsSnapshot ?? null)
      setDetailConflict(null)
      setDetailBodyStatus('ready')
      setDetailBodyError('')
      return
    }
    setDetailBody(null)
    setDetailDoc(null)
    setDetailYjsSnapshot?.(null)
    setDetailConflict(null)
    setDetailBodyStatus('loading')
    setDetailBodyError('')
    const startContentGen = contentGen.current + 1
    let cancelled = false
    void hydrateContentFromIdb(path).then((idbContent) => {
      if (cancelled || !idbContent || contentGen.current !== startContentGen) return
      if (contentWriteQueueRef.current!.hasPending(path)) return
      if (Number.isInteger(idbContent.version)) {
        contentVersions.current.set(path, idbContent.version!)
        if (idbContent.doc) contentBaseDocs?.current.set(path, idbContent.doc)
        else contentBaseDocs?.current.delete(path)
      }
      setDetailBody((prev: unknown) => (prev !== null ? prev : idbContent.value))
      setDetailDoc((prev) => (prev !== null ? prev : idbContent.doc))
      setDetailYjsSnapshot?.((prev) => (prev !== null ? prev : (idbContent.yjsSnapshot ?? null)))
      setDetailBodyStatus((prev) => (prev === 'loading' ? 'ready' : prev))
    })
    pullDetailBody({ fresh: false })
    return () => {
      cancelled = true
    }
  }, [
    bodyKey,
    bumpContentGen,
    collectionPath,
    contentBaseDocs,
    contentGen,
    contentVersions,
    contentWriteQueueRef,
    dataPath,
    detailId,
    detailRowRef,
    hasContentField,
    pullDetailBody,
    setDetailBody,
    setDetailBodyError,
    setDetailBodyStatus,
    setDetailConflict,
    setDetailDoc,
    setDetailYjsSnapshot,
    sourceRecordPath,
  ])

  const crumbs = useMemo(() => {
    const detachedRecord = Boolean(routeRecordId && !routeViewId)
    const dataViewId = crumbFromData ? viaDataViewId() : ''
    const dataView = crumbFromData ? viewForPath(DATA_COLLECTION_PATH, dataViewId) : null
    const dataViews = crumbFromData ? paintCollectionViews(DATA_COLLECTION_PATH, tables) : []
    const stampId = crumbFromData ? originStamp : ''
    return buildCrumbs({
      collection: crumbFromData ? DATA_COLLECTION_PATH : collectionPath,
      collectionLabel: crumbFromData ? fsT('browser.data') : title,
      tables: tables.map((table) => ({
        path: table.path,
        label: table.view?.title ?? table.label,
        icon: table.view?.icon,
      })),
      viewId: crumbFromData ? dataViewId : detachedRecord ? undefined : (routeViewId ?? activeViewId ?? undefined),
      viewName: crumbFromData
        ? displayNameForView(
            dataViewId,
            { path: DATA_COLLECTION_PATH, label: fsT('browser.data'), view: { title: fsT('browser.data') } },
            dataView?.name,
          )
        : detachedRecord
          ? undefined
          : activeView?.name,
      views: crumbFromData
        ? dataViews.map((view) => ({ id: view.id, name: view.name, mode: view.mode }))
        : detachedRecord
          ? []
          : views.map((view) => ({ id: view.id, name: view.name, mode: view.mode })),
      recordId: crumbFromData ? stampId : selected?.id,
      recordLabel: selected ? crumbRecordLabel(selected, schema?.labelField) : undefined,
      records: selected
        ? (crumbFromData ? originNav?.items ?? [] : activeNavItems).map((row) => ({
            id: row.id,
            label: crumbRecordLabel(row, schema?.labelField),
            emoji: recordPreviewEmoji(row),
            mascot: recordPreviewMascot(row),
          }))
        : undefined,
    })
  }, [
    activeNavItems,
    activeView?.name,
    activeViewId,
    collectionPath,
    crumbFromData,
    originNav,
    originStamp,
    routeRecordId,
    routeViewId,
    schema?.labelField,
    selected,
    tables,
    title,
    views,
  ])

  function pickCrumbTarget(target: CrumbTarget) {
    if (target.kind === 'view' && target.collection === collectionPath) {
      const view = views.find((item) => item.id === target.viewId)
      if (view) selectViewRef.current(view)
      return
    }
    onCrumbTarget?.(target)
  }

  return {
    detailId,
    setDetailId,
    openRow,
    openRowSplit,
    detailAccessDenied,
    setDetailAccessDenied,
    selected,
    canStepPrev,
    canStepNext,
    stepViewRecord,
    crumbs,
    pickCrumbTarget,
  }
}
