import {
  startTransition,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react'
import { onAppEvent } from '@biu/web-client/app-events'
import { writeStorageString } from '@biu/web-client/client-storage'
import type { CollectionSchema, CollectionSchemaPack, DbRecord } from '@biu/type-file-system'
import { catalogLockFilters } from '../catalog-views.ts'
import { fsT } from './locales/index.ts'
import {
  emptyFilterGroup,
  encodeListFilter,
  matchListFilterRecord,
  normalizeSorts,
  resolveViewFilterTree,
  type FilterGroup,
  type SortRule,
} from '../query-logic.ts'
import type { TableSandboxItem } from '../shared/table-sandbox-model.ts'
import {
  EMPTY_HOLD_NODES,
  LIST_SEED_COLUMNS,
  LISTED_MUTATION_EVENT,
  collectSheetColumns,
  collectionFromAppUrl,
  emptyListHold,
  hydrateListCacheFromIdb,
  listHoldFromCache,
  overlayListedRow,
  peekListCache,
  retainSavedColumn,
  sameSavedViews,
  type ListedMutation,
  type StatResult,
  type TableHoldSnap,
} from './browser-list-cache.ts'
import type { ColumnViewConfig } from './column-sandbox-model.ts'
import type { ColumnSummaryOp } from './column-summary.ts'
import { DATA_COLLECTION_PATH } from './database-path.ts'
import { statCollection } from './db-client.ts'
import { hasMissingProjectedColumns, listProjectionKeys, pinActionColumn, type GroupBucket, type ViewMode } from './fields.ts'
import { hasRowActionColumn } from './fsdb-cells.tsx'
import { onFsdbEvent } from './fsdb-events.ts'
import { placeCreatedRow } from './group-insert.ts'
import { subscribeHistoryNavigation } from './history-nav.ts'
import { SAVED_VIEW_EVENT, rememberInspectorWorkingView } from './inspector-db-route.ts'
import {
  normalizeGroupConfig,
  normalizePageSize,
  normalizeSavedView,
  rankListedViews,
  viewStateKey,
  type GroupConfig,
  type SavedView,
} from './saved-view.ts'
import { resetPaintedListReady } from './sidebar-preview.ts'
import type { StaticCollectionSource } from './static-collection.ts'
import { assignRef } from './table-ref-helpers.ts'
import type { PendingPathQuery } from './use-browser-list-loader.ts'
import type { ViewSyncController } from './view-sync-controller.ts'
import {
  activeViewStorageKey,
  applyUserViewOrder,
  fetchSavedView,
  loadCollapsedGroups,
  pickViewForRoute,
  pullSavedViews,
  routeViewNeedsFetch,
  subscribeViewOrder,
  subscribeViews,
  upsertSavedView,
  viewForPath,
} from './view-storage.ts'

export type PathSwitchTransitionState = {
  path: string
  nextView: SavedView | null
  useEmptyHold: boolean
  holdSnap: TableHoldSnap | null
  pendingQuery: PendingPathQuery | null
  clearTreeKidsInflight: boolean
}

export interface UseBrowserViewLifecycleOptions {
  collectionPath: string
  dataPath: string
  cachePath: string
  nested: boolean
  sheet: boolean
  hasExternalViews: boolean
  sheetPack?: CollectionSchemaPack
  staticSource?: StaticCollectionSource
  lockedFilters: Record<string, string>
  routeRecordId: string | null
  routeViewId?: string
  tablePathsKey: string
  schema?: CollectionSchema
  rowActionColumn: boolean
  allColumnKeys: string[]
  schemaDefaultKeys: string[]
  views: SavedView[]
  activeViewId: string | null
  viewMenuOpen: boolean
  routeViewReady: boolean
  mode: ViewMode
  sortField: string
  sortDir: 'asc' | 'desc'
  sorts: SortRule[]
  filters: Record<string, string>
  filterTree: FilterGroup
  columnKeys: string[]
  columnWidths: Record<string, number>
  columnSummaries: Record<string, ColumnSummaryOp>
  columnViews: Record<string, ColumnViewConfig>
  sandboxViews: TableSandboxItem[]
  groupBy: string
  groupConfig: GroupConfig | undefined
  showTree: boolean
  treeParentKey: string | null
  wrapCells: boolean
  truncateCells: boolean
  showRowNumbers: boolean
  freezeTitle: boolean
  freezeUntil: string
  query: string
  fetchQuery: string
  queryFiltersKey: string
  pageSize: number
  listColumns: string[] | undefined
  listColumnsKey: string
  listIdentityKey: string
  nonColumnReloadKey: string
  peekBrowserCache: typeof peekListCache
  paintListedViews: (path: string) => SavedView[]
  applyViewDisplay: (
    view: SavedView,
    columns: string[],
    overrides?: { groupBy?: string; query?: string; pageSize?: number },
  ) => void
  getViewSync: () => ViewSyncController
  flashNotice: (message: string, durationMs?: number) => void
  onOpenView?: (viewId: string) => void
  // Refs
  collectionPathRef: RefObject<string>
  dataPathRef: RefObject<string>
  schemaRef: RefObject<CollectionSchema | undefined>
  statHoldRef: RefObject<StatResult | null>
  itemsRef: RefObject<DbRecord[]>
  totalRef: RefObject<number>
  groupByRef: RefObject<string>
  tagCatalogRef: RefObject<CollectionSchemaPack[]>
  queryFiltersRef: RefObject<Record<string, unknown> | undefined>
  viewsRef: RefObject<SavedView[]>
  activeViewIdRef: RefObject<string | null>
  routeViewIdRef: RefObject<string | undefined>
  routeViewReadyRef: RefObject<boolean>
  externalViewsOnChangeRef: RefObject<((views: SavedView[], activeViewId: string) => void) | undefined>
  pageRef: RefObject<HTMLDivElement | null>
  tableHoldRef: RefObject<TableHoldSnap | null>
  tablePaintSnapshotRef: RefObject<TableHoldSnap | null>
  releaseHoldOnPaintRef: RefObject<boolean>
  pendingPathQueryRef: RefObject<PendingPathQuery | null>
  prevSchemaDefaultSig: RefObject<string>
  loadedIdentityRef: RefObject<string>
  loadedColumnsRef: RefObject<Set<string> | null | undefined>
  prevNonColumnReloadKeyRef: RefObject<string>
  loadedPagesRef: RefObject<Record<string, number>>
  skipColumnReload: RefObject<boolean>
  reloadGen: RefObject<number>
  reloadRef: RefObject<
    (opts?: { force?: boolean; reuseGroups?: boolean; coalesce?: boolean }) => Promise<boolean>
  >
  listReadySent: RefObject<boolean>
  confirmedCreates: RefObject<Set<string>>
  hydratePath: RefObject<string>
  hydratedDetail: RefObject<string>
  pendingQueryDraftRef: RefObject<{ viewId: string; query: string } | null>
  flushPendingQueryRef: RefObject<() => void>
  treeKidsByParentRef: RefObject<Record<string, DbRecord[]>>
  treeKidsInflight: RefObject<Set<string>>
  loadTreeKidsRef: RefObject<(parentId: string, force?: boolean) => Promise<void>>
  syncViewsRef: RefObject<() => Promise<void>>
  listedMutationOpsRef: RefObject<{
    findListedRecord: (id: string) => DbRecord | undefined
    mapListedRecords: (map: (row: DbRecord) => DbRecord) => void
    dropListedRecords: (ids: string[], opts?: { keepHistory?: boolean }) => void
  }>
  // Setters
  setViews: Dispatch<SetStateAction<SavedView[]>>
  setActiveViewId: Dispatch<SetStateAction<string | null>>
  setRouteViewReady: Dispatch<SetStateAction<boolean>>
  setViewMenuOpen: Dispatch<SetStateAction<boolean>>
  setQuery: Dispatch<SetStateAction<string>>
  setFetchQuery: Dispatch<SetStateAction<string>>
  setFilters: Dispatch<SetStateAction<Record<string, string>>>
  setFilterTree: Dispatch<SetStateAction<FilterGroup>>
  setSorts: Dispatch<SetStateAction<SortRule[]>>
  setGroupBy: Dispatch<SetStateAction<string>>
  setGroupConfig: Dispatch<SetStateAction<GroupConfig | undefined>>
  setGroupPages: Dispatch<SetStateAction<Record<string, number>>>
  setGroupFillKeys: Dispatch<SetStateAction<string[]>>
  setCollapsedGroups: Dispatch<SetStateAction<Record<string, boolean>>>
  setCollapsed: Dispatch<SetStateAction<Record<string, boolean>>>
  setTreeKidsByParent: Dispatch<SetStateAction<Record<string, DbRecord[]>>>
  setItems: (next: DbRecord[] | ((prev: DbRecord[]) => DbRecord[])) => void
  setStat: (next: StatResult | null | ((prev: StatResult | null) => StatResult | null)) => void
  setTotal: (next: number | ((prev: number) => number)) => void
  setGroupBuckets: (next: GroupBucket[] | ((prev: GroupBucket[]) => GroupBucket[])) => void
  setDetailRow: Dispatch<SetStateAction<DbRecord | null>>
  setError: (error: string) => void
  setPage: (next: number | ((prev: number) => number)) => void
}

/**
 * 无头视图与列表生命周期控制器：
 * 管理集合/视图切换的零闪白 hold 快照过渡、路由视图拉取与同步、
 * IDB 冷启动回填、列表重载调度、搜索防抖、历史导航保持与跨实例列表变更监听。
 */
export function useBrowserViewLifecycle(opts: UseBrowserViewLifecycleOptions) {
  const {
    collectionPath,
    dataPath,
    cachePath,
    nested,
    sheet,
    hasExternalViews,
    sheetPack,
    staticSource,
    lockedFilters,
    routeRecordId,
    routeViewId,
    tablePathsKey,
    schema,
    rowActionColumn,
    allColumnKeys,
    schemaDefaultKeys,
    views,
    activeViewId,
    viewMenuOpen,
    routeViewReady,
    mode,
    sortField,
    sortDir,
    sorts,
    filters,
    filterTree,
    columnKeys,
    columnWidths,
    columnSummaries,
    columnViews,
    sandboxViews,
    groupBy,
    groupConfig,
    showTree,
    treeParentKey,
    wrapCells,
    truncateCells,
    showRowNumbers,
    freezeTitle,
    freezeUntil,
    query,
    fetchQuery,
    queryFiltersKey,
    pageSize,
    listColumns,
    listColumnsKey,
    listIdentityKey,
    nonColumnReloadKey,
    peekBrowserCache,
    paintListedViews,
    applyViewDisplay,
    getViewSync,
    flashNotice,
    onOpenView,
    collectionPathRef,
    dataPathRef,
    schemaRef,
    statHoldRef,
    itemsRef,
    totalRef,
    groupByRef,
    tagCatalogRef,
    queryFiltersRef,
    viewsRef,
    activeViewIdRef,
    routeViewIdRef,
    routeViewReadyRef,
    externalViewsOnChangeRef,
    pageRef,
    tableHoldRef,
    tablePaintSnapshotRef,
    releaseHoldOnPaintRef,
    pendingPathQueryRef,
    prevSchemaDefaultSig,
    loadedIdentityRef,
    loadedColumnsRef,
    prevNonColumnReloadKeyRef,
    loadedPagesRef,
    skipColumnReload,
    reloadGen,
    reloadRef,
    listReadySent,
    confirmedCreates,
    hydratePath,
    hydratedDetail,
    pendingQueryDraftRef,
    flushPendingQueryRef,
    treeKidsByParentRef,
    treeKidsInflight,
    loadTreeKidsRef,
    syncViewsRef,
    listedMutationOpsRef,
    setViews,
    setActiveViewId,
    setRouteViewReady,
    setViewMenuOpen,
    setQuery,
    setFetchQuery,
    setFilters,
    setFilterTree,
    setSorts,
    setGroupBy,
    setGroupConfig,
    setGroupPages,
    setGroupFillKeys,
    setCollapsedGroups,
    setCollapsed,
    setTreeKidsByParent,
    setItems,
    setStat,
    setTotal,
    setGroupBuckets,
    setDetailRow,
    setError,
    setPage,
  } = opts

  const [paintedPath, setPaintedPath] = useState(dataPath)
  const [refreshing, setRefreshing] = useState(false)
  const [, setHoldNav] = useState(0)
  const pathSwitchHandledRef = useRef(false)
  const layoutPathRef = useRef<string | null>(null)
  const [pathSwitchTransition, setPathSwitchTransition] = useState<PathSwitchTransitionState | null>(null)
  const adoptListCacheForViewRef = useRef<(path: string, view: SavedView | null | undefined) => void>(() => undefined)
  const holdNavRef = useRef<(path: string, viewId?: string) => void>(() => undefined)
  const adoptViewRef = useRef<(view: SavedView) => void>(() => undefined)
  const applyViewRef = useRef<(view: SavedView) => void>(() => {})

  if (paintedPath !== dataPath) {
    setPaintedPath(dataPath)
    const stored = viewForPath(collectionPath, routeViewId)
    const listed = paintListedViews(collectionPath)
    const rawNext =
      stored || listed[0] ? pickViewForRoute(listed, collectionPath, routeViewId) || stored || listed[0] : null
    const next = sheet && dataPath === DATA_COLLECTION_PATH && rawNext ? { ...rawNext, groupBy: 'table' } : rawNext
    const cached = peekBrowserCache(dataPath, next?.id, normalizePageSize(next?.pageSize))
    const adoptView = (view: SavedView | null | undefined, nextSchema?: CollectionSchema) => {
      if (!view) {
        setViews([])
        setActiveViewId(null)
        setQuery('')
        setFetchQuery('')
        setFilters({})
        setFilterTree(emptyFilterGroup())
        setSorts(normalizeSorts(undefined, 'title', 'asc'))
        return
      }
      setViews((prev) => (sameSavedViews(prev, listed) ? prev : listed))
      setActiveViewId(view.id)
      applyViewDisplay(
        view,
        sheet && !hasExternalViews
          ? collectSheetColumns(sheetPack)
          : pinActionColumn(nextSchema, view.columns, hasRowActionColumn(dataPath, nextSchema)),
      )
    }
    if (cached) {
      const snap = listHoldFromCache(cached, next, dataPath)
      setPathSwitchTransition({
        path: dataPath,
        nextView: next,
        useEmptyHold: false,
        holdSnap: snap.nodes !== EMPTY_HOLD_NODES ? null : snap,
        pendingQuery: null,
        clearTreeKidsInflight: true,
      })
      setItems(cached.items)
      setStat(cached.stat)
      setTotal(cached.total)
      setGroupBuckets(cached.groupBuckets ?? [])
      setGroupPages({})
      setGroupFillKeys([])
      setCollapsedGroups(loadCollapsedGroups(dataPath, next?.id ?? '', next?.groupBy ?? ''))
      setCollapsed({})
      setTreeKidsByParent({})
      setError('')
      setPage(0)
      adoptView(next, cached.stat?.schema)
    } else {
      // 上一张表的 shareScope 组（私人/空间）不能顶到新表 URL 上，否则看起来像同一张表在重分组。
      // 成员表没有分享列：若 groupBy 还留着 shareScope，会走空组桶，主区只剩表头。
      setGroupBy(next?.groupBy ?? '')
      setGroupConfig(normalizeGroupConfig(next?.groupConfig) ?? {})
      setGroupBuckets([])
      setPathSwitchTransition({
        path: dataPath,
        nextView: next,
        useEmptyHold: true,
        holdSnap: emptyListHold(null, next, dataPath),
        pendingQuery: next
          ? {
              listed,
              view: next,
              fetchQuery: next.query ?? '',
              sortField: next.sortField,
              sortDir: next.sortDir,
              sorts: normalizeSorts(next.sorts, next.sortField, next.sortDir),
              queryFilters: encodeListFilter(
                { ...catalogLockFilters(next.id, listed), ...lockedFilters },
                resolveViewFilterTree(next),
              ),
              groupBy: next.groupBy ?? '',
              pageSize: normalizePageSize(next.pageSize),
              wrapCells: !!next.wrap,
              tree: Boolean(next.tree),
              listColumns: listProjectionKeys({
                schema: undefined,
                columns: next.columns.length ? next.columns : LIST_SEED_COLUMNS,
                groupBy: next.groupBy ?? '',
              }),
              activeViewId: next.id,
            }
          : null,
        clearTreeKidsInflight: false,
      })
    }
  }

  useLayoutEffect(() => {
    assignRef(adoptListCacheForViewRef, (path, view) => {
      const cached = view ? peekBrowserCache(path, view.id, normalizePageSize(view.pageSize)) : undefined
      if (cached) {
        const snap = listHoldFromCache(cached, view ?? null, path)
        assignRef(tableHoldRef, snap)
        assignRef(releaseHoldOnPaintRef, snap.nodes !== EMPTY_HOLD_NODES)
        assignRef(pendingPathQueryRef, null)
        setItems(cached.items)
        setStat(cached.stat)
        setTotal(cached.total)
        setGroupBuckets(cached.groupBuckets ?? [])
        setGroupPages({})
        setGroupFillKeys([])
        setCollapsedGroups(loadCollapsedGroups(path, view?.id ?? '', view?.groupBy ?? ''))
        setPage(0)
        return
      }
      if (path === collectionPathRef.current) {
        assignRef(tableHoldRef, null)
        assignRef(releaseHoldOnPaintRef, false)
        return
      }
      assignRef(
        tableHoldRef,
        tablePaintSnapshotRef.current ?? emptyListHold(tablePaintSnapshotRef.current, view ?? null, path),
      )
      assignRef(releaseHoldOnPaintRef, false)
    })
    assignRef(holdNavRef, (path, viewId) => {
      if (!path) return
      const sameCollection = path === collectionPathRef.current
      if (sameCollection && (!viewId || viewId === activeViewIdRef.current)) return
      const listed = paintListedViews(path)
      const view = pickViewForRoute(listed, path, viewId) || viewForPath(path, viewId)
      if (sameCollection) {
        adoptListCacheForViewRef.current(path, view)
        return
      }
      const cached = peekBrowserCache(path, view?.id, normalizePageSize(view?.pageSize))
      if (cached) {
        assignRef(tableHoldRef, listHoldFromCache(cached, view, path))
        return
      }
      assignRef(tableHoldRef, emptyListHold(tablePaintSnapshotRef.current, view, path))
    })
  })

  useLayoutEffect(() => {
    if (!pathSwitchTransition) return
    pathSwitchHandledRef.current = true
    assignRef(prevSchemaDefaultSig, '')
    assignRef(
      tableHoldRef,
      pathSwitchTransition.useEmptyHold
        ? emptyListHold(tablePaintSnapshotRef.current, pathSwitchTransition.nextView, pathSwitchTransition.path)
        : pathSwitchTransition.holdSnap,
    )
    assignRef(releaseHoldOnPaintRef, false)
    assignRef(pendingPathQueryRef, pathSwitchTransition.pendingQuery)
    if (pathSwitchTransition.clearTreeKidsInflight) assignRef(treeKidsInflight, new Set())
    setPathSwitchTransition(null)
  }, [pathSwitchTransition])

  useLayoutEffect(() => {
    if (
      releaseHoldOnPaintRef.current &&
      paintedPath === dataPath &&
      tableHoldRef.current?.nodes !== EMPTY_HOLD_NODES
    ) {
      assignRef(releaseHoldOnPaintRef, false)
      assignRef(tableHoldRef, null)
      setHoldNav((n) => n + 1)
    }
  })

  useEffect(() => {
    const id = window.setTimeout(() => {
      setFetchQuery((prev) => (prev === query ? prev : query))
    }, 280)
    return () => window.clearTimeout(id)
  }, [query, setFetchQuery])

  useEffect(() => {
    setPage((prev) => (prev === 0 ? prev : 0))
    setGroupPages((prev) => (Object.keys(prev).length ? {} : prev))
    setGroupFillKeys((prev) => (prev.length ? [] : prev))
  }, [
    fetchQuery,
    queryFiltersKey,
    sortField,
    sortDir,
    pageSize,
    groupBy,
    collectionPath,
    dataPath,
    showTree,
    setGroupFillKeys,
    setGroupPages,
    setPage,
  ])

  async function refreshNow() {
    if (refreshing) return
    setRefreshing(true)
    const started = Date.now()
    const ok = await reloadRef.current({ force: true })
    const wait = Math.max(0, 480 - (Date.now() - started))
    if (wait) await new Promise((resolve) => window.setTimeout(resolve, wait))
    setRefreshing(false)
    if (!ok) return
    flashNotice(fsT('mutation.refreshSuccess'), 1800)
  }

  useLayoutEffect(() => {
    const pathChanged = layoutPathRef.current !== dataPath
    layoutPathRef.current = dataPath
    const pathHandled = pathSwitchHandledRef.current
    pathSwitchHandledRef.current = false
    assignRef(skipColumnReload, false)
    const adoptRoutedView = () => {
      const stored = viewForPath(collectionPath, routeViewId)
      const listed = paintListedViews(collectionPath)
      if (stored || listed[0]) {
        const next = pickViewForRoute(listed, collectionPath, routeViewId) || stored || listed[0]
        setViews((prev) => (sameSavedViews(prev, listed) ? prev : listed))
        if (next) applyViewRef.current(next)
        return
      }
      setViews([])
      setActiveViewId(null)
      setQuery('')
      setFilters({})
      setFilterTree(emptyFilterGroup())
      setSorts(normalizeSorts(undefined, 'title', 'asc'))
    }
    if (!pathChanged && !pathHandled) {
      if (getViewSync().shouldSkipRouteAdopt(collectionPath, routeViewId, false)) return
      // 同集合内通过 URL / 侧边栏切换视图前，先刷盘未落盘的搜索词防抖改动
      if (activeViewIdRef.current && routeViewId && routeViewId !== activeViewIdRef.current) {
        flushPendingQueryRef.current()
      }
      adoptRoutedView()
      return
    }
    // 切换集合前先刷盘旧集合未落盘的搜索词防抖改动
    if (pathChanged) flushPendingQueryRef.current()
    getViewSync().clear()
    assignRef(hydratePath, '')
    assignRef(loadedIdentityRef, '')
    assignRef(loadedColumnsRef, undefined)
    assignRef(prevNonColumnReloadKeyRef, '')
    assignRef(loadedPagesRef, {})
    assignRef(hydratedDetail, '')
    assignRef(confirmedCreates, new Set())
    const pendingRouteView = routeViewNeedsFetch(collectionPath, routeViewId)
    assignRef(routeViewReadyRef, !pendingRouteView)
    assignRef(reloadGen, reloadGen.current + 1)
    setRouteViewReady((prev) => (prev === !pendingRouteView ? prev : !pendingRouteView))
    const holding = Boolean(tableHoldRef.current)
    const holdingRows = holding && tableHoldRef.current?.nodes !== EMPTY_HOLD_NODES
    const destCached = peekBrowserCache(dataPath, routeViewId, pageSize)
    if (!holdingRows && !destCached) {
      assignRef(listReadySent, false)
      pageRef.current?.removeAttribute('data-list-ready')
      resetPaintedListReady()
    }
    if (pathHandled) return
    setCollapsed((prev) => (Object.keys(prev).length ? {} : prev))
    setTreeKidsByParent((prev) => (Object.keys(prev).length ? {} : prev))
    assignRef(treeKidsInflight, new Set())
    const cached = peekBrowserCache(dataPath, routeViewId, pageSize)
    setItems(cached?.items ?? [])
    setStat(cached?.stat ?? null)
    setTotal(cached?.total ?? 0)
    setGroupBuckets(cached?.groupBuckets ?? [])
    setGroupPages((prev) => (Object.keys(prev).length ? {} : prev))
    setGroupFillKeys((prev) => (prev.length ? [] : prev))
    setCollapsedGroups(loadCollapsedGroups(collectionPath, routeViewId ?? activeViewId ?? '', groupBy))
    setError('')
    setPage((prev) => (prev === 0 ? prev : 0))
    if (hasExternalViews) return
    const stored = viewForPath(collectionPath, routeViewId)
    const listed = paintListedViews(collectionPath)
    if (stored || listed[0]) {
      const next = pickViewForRoute(listed, collectionPath, routeViewId) || stored || listed[0]
      setViews((prev) => (sameSavedViews(prev, listed) ? prev : listed))
      if (next) {
        setActiveViewId(next.id)
        applyViewDisplay(
          next,
          sheet && !hasExternalViews
            ? collectSheetColumns(sheetPack)
            : pinActionColumn(
                cached?.stat?.schema,
                next.columns,
                hasRowActionColumn(collectionPath, cached?.stat?.schema),
              ),
        )
      }
    } else {
      setViews([])
      setActiveViewId(null)
      setQuery('')
      setFilters({})
      setFilterTree(emptyFilterGroup())
      setSorts(normalizeSorts(undefined, 'title', 'asc'))
    }
  }, [collectionPath, dataPath, routeViewId, tablePathsKey])

  useEffect(() => {
    if (nested) return
    return subscribeHistoryNavigation((url) => {
      const next = collectionFromAppUrl(url != null ? String(url) : window.location.pathname)
      if (!next) return
      const before = tableHoldRef.current
      holdNavRef.current(next.collection, next.viewId)
      if (tableHoldRef.current !== before) setHoldNav((n) => n + 1)
    })
  }, [holdNavRef, nested, tableHoldRef])

  useEffect(() => {
    if (!routeRecordId || staticSource || statHoldRef.current?.schema) return
    let cancelled = false
    void statCollection<StatResult>(dataPath)
      .then((nextStat) => {
        if (cancelled || !nextStat?.schema) return
        setStat((prev) => (prev?.schema ? prev : nextStat))
      })
      .catch((err) => {
        if (!cancelled) console.warn('[fsdb] stat prefetch failed', dataPath, err)
      })
    return () => {
      cancelled = true
    }
  }, [dataPath, routeRecordId, setStat, statHoldRef, staticSource])

  useEffect(() => {
    if (staticSource || routeRecordId) return
    if (peekListCache(cachePath, routeViewId)) return
    let cancelled = false
    const startIdentity = listIdentityKey
    void hydrateListCacheFromIdb(cachePath, routeViewId).then((snap) => {
      if (cancelled || !snap || listReadySent.current || loadedIdentityRef.current === startIdentity) return
      startTransition(() => {
        setItems((prev) => (prev.length ? prev : snap.items))
        setTotal((prev) => (prev > 0 ? prev : snap.total))
        if (snap.stat) setStat((prev) => (prev?.schema ? prev : snap.stat))
        if (snap.groupBuckets?.length) {
          setGroupBuckets((prev) => (prev.length ? prev : snap.groupBuckets!))
        }
      })
    })
    return () => {
      cancelled = true
    }
  }, [
    cachePath,
    listIdentityKey,
    listReadySent,
    loadedIdentityRef,
    routeRecordId,
    routeViewId,
    setGroupBuckets,
    setItems,
    setStat,
    setTotal,
    staticSource,
  ])

  useEffect(() => {
    if (!staticSource) return
    void reloadRef.current({ force: true })
  }, [reloadRef, staticSource])

  const listColumnsRef = useRef(listColumns)
  listColumnsRef.current = listColumns

  useEffect(() => {
    const missingColumns = hasMissingProjectedColumns(loadedColumnsRef.current, listColumnsRef.current)
    const needsLoad =
      loadedIdentityRef.current !== listIdentityKey ||
      missingColumns ||
      Boolean(tableHoldRef.current) ||
      Boolean(pendingPathQueryRef.current) ||
      !listReadySent.current
    if (skipColumnReload.current) {
      assignRef(skipColumnReload, false)
      if (!needsLoad) return
    }
    if (!needsLoad && prevNonColumnReloadKeyRef.current === nonColumnReloadKey) return
    if (routeRecordId) return
    if (!routeViewReadyRef.current) return
    assignRef(prevNonColumnReloadKeyRef, nonColumnReloadKey)
    void reloadRef.current({ force: needsLoad, reuseGroups: !needsLoad, coalesce: true })
    if (missingColumns && showTree && treeParentKey && dataPath !== DATA_COLLECTION_PATH) {
      for (const parentId of Object.keys(treeKidsByParentRef.current)) {
        void loadTreeKidsRef.current(parentId, true)
      }
    }
  }, [
    dataPath,
    listColumnsKey,
    listIdentityKey,
    listReadySent,
    loadTreeKidsRef,
    loadedColumnsRef,
    loadedIdentityRef,
    nonColumnReloadKey,
    pendingPathQueryRef,
    prevNonColumnReloadKeyRef,
    reloadRef,
    routeRecordId,
    routeViewReady,
    routeViewReadyRef,
    showTree,
    skipColumnReload,
    tableHoldRef,
    treeKidsByParentRef,
    treeParentKey,
  ])

  function rememberActiveView(id: string) {
    assignRef(activeViewIdRef, id)
    setActiveViewId(id)
    if (nested) return
    try {
      writeStorageString(activeViewStorageKey(collectionPath), id)
    } catch {
      /* ignore */
    }
  }

  useEffect(() => {
    if (nested || sheet || !collectionPath || !activeViewId) return
    try {
      writeStorageString(activeViewStorageKey(collectionPath), activeViewId)
    } catch {
      /* ignore */
    }
  }, [activeViewId, collectionPath, nested, sheet])

  function applyView(view: SavedView) {
    const current = viewsRef.current.find((item) => item.id === view.id)
    if (current && view.id === activeViewIdRef.current && (current.revision ?? 0) > (view.revision ?? 0)) return
    const next = normalizeSavedView({
      ...view,
      filters: { ...catalogLockFilters(view.id, [view]), ...view.filters },
    })
    const sourceColumns = next.columns.length
      ? next.columns.filter((key) => retainSavedColumn(key, schema, allColumnKeys))
      : schemaDefaultKeys
    const nextColumns = pinActionColumn(schema, sourceColumns, rowActionColumn)
    const nextQuery = next.query ?? ''
    const nextPageSize = normalizePageSize(next.pageSize)
    const nextGroup = next.groupBy ?? ''
    const liveKey = viewStateKey({
      mode,
      sortField,
      sortDir,
      sorts,
      filters,
      filterTree,
      columns: columnKeys,
      groupBy,
      groupConfig,
      tree: showTree,
      wrap: wrapCells,
      truncate: truncateCells,
      rowNumbers: showRowNumbers,
      freezeTitle,
      freezeUntil: freezeUntil || undefined,
      query,
      pageSize,
      columnWidths,
      columnSummaries,
      columnViews,
      sandboxViews,
    })
    const nextKey = viewStateKey({
      ...next,
      columns: nextColumns,
      groupBy: nextGroup,
      query: nextQuery,
      pageSize: nextPageSize,
    })
    if (next.id === activeViewId && liveKey === nextKey) {
      return
    }
    rememberActiveView(next.id)
    applyViewDisplay(next, nextColumns, {
      groupBy: nextGroup,
      query: nextQuery,
      pageSize: nextPageSize,
    })
    setPage(0)
    setViewMenuOpen(false)
  }

  useLayoutEffect(() => {
    assignRef(applyViewRef, applyView)
    assignRef(viewsRef, views)
    assignRef(activeViewIdRef, activeViewId)
    assignRef(adoptViewRef, (view: SavedView) => {
      if (sheet) return
      const painted = paintListedViews(collectionPath)
      const current =
        painted.find((item) => item.id === view.id) ?? viewsRef.current.find((item) => item.id === view.id)
      if (current && (current.revision ?? 0) > (view.revision ?? 0)) return
      const incoming = normalizeSavedView(view)
      upsertSavedView(collectionPath, incoming)
      const listed = applyUserViewOrder(
        collectionPath,
        rankListedViews(paintListedViews(collectionPath), viewsRef.current),
      )
      assignRef(viewsRef, listed)
      setViews(listed)
      if (view.id === activeViewIdRef.current) {
        applyView(incoming)
      }
    })
    assignRef(syncViewsRef, async () => {
      if (sheet) return
      const targetPath = collectionPath
      await pullSavedViews([targetPath], { force: true })
      if (dataPathRef.current !== dataPath) return
      const listed = applyUserViewOrder(
        targetPath,
        rankListedViews(paintListedViews(targetPath), viewsRef.current),
      )
      const prev = viewsRef.current
      const activeId = getViewSync().resolveSyncedViewId(targetPath, activeViewIdRef.current, routeViewIdRef.current)
      assignRef(viewsRef, listed)
      setViews((prevViews) => (sameSavedViews(prevViews, listed) ? prevViews : listed))
      const nextView = pickViewForRoute(listed, targetPath, activeId) ?? listed[0]
      const prevView = activeId ? prev.find((item) => item.id === activeId) : undefined
      if (!nextView) return
      // 用户正在输入搜索词尚未刷盘时，保留当前输入的草稿搜索词不被后台拉取冲掉
      const typingQuery =
        pendingQueryDraftRef.current?.viewId === nextView.id ? pendingQueryDraftRef.current.query : undefined
      const effectiveNext = typingQuery !== undefined ? { ...nextView, query: typingQuery } : nextView
      if (prevView && viewStateKey(normalizeSavedView(prevView)) === viewStateKey(normalizeSavedView(effectiveNext))) {
        return
      }
      applyView(effectiveNext)
    })
  })

  function selectView(view: SavedView) {
    getViewSync().markSelect(collectionPath, view.id, routeViewId, Boolean(onOpenView))
    flushPendingQueryRef.current()
    const target = viewsRef.current.find((item) => item.id === view.id) ?? view
    if (target.id !== activeViewIdRef.current) {
      assignRef(pendingPathQueryRef, null)
      assignRef(reloadGen, reloadGen.current + 1)
      adoptListCacheForViewRef.current(dataPath, target)
      applyView(target)
      if (hasExternalViews) externalViewsOnChangeRef.current?.(viewsRef.current, target.id)
    } else {
      setViewMenuOpen(false)
    }
    if (!hasExternalViews) rememberInspectorWorkingView(collectionPath, target.id)
    onOpenView?.(target.id)
  }

  useEffect(() => {
    if (sheet || hasExternalViews) return
    const sync = () => {
      const listed = paintListedViews(collectionPath)
      if (!sameSavedViews(viewsRef.current, listed)) {
        assignRef(viewsRef, listed)
        setViews(listed)
      }
    }
    const unsubViews = subscribeViews(sync)
    const unsubOrder = subscribeViewOrder(sync)
    return () => {
      unsubViews()
      unsubOrder()
    }
  }, [collectionPath, hasExternalViews, sheet])

  useEffect(
    () =>
      onAppEvent(SAVED_VIEW_EVENT, (detail) => {
        const d = detail as { collection?: string; view?: SavedView } | undefined
        if (String(d?.collection ?? '') !== collectionPath) return
        if (d?.view) adoptViewRef.current(d.view)
      }),
    [adoptViewRef, collectionPath],
  )

  useEffect(() => {
    const id = String(routeViewId ?? '').trim()
    if (!id || !routeViewNeedsFetch(collectionPath, id)) {
      assignRef(routeViewReadyRef, true)
      setRouteViewReady(true)
      return
    }
    let live = true
    assignRef(routeViewReadyRef, false)
    setRouteViewReady(false)
    void fetchSavedView(collectionPath, id)
      .then((view) => {
        if (!live) return
        const listed = paintListedViews(collectionPath)
        assignRef(viewsRef, listed)
        setViews((prev) => (sameSavedViews(prev, listed) ? prev : listed))
        const next = view ?? pickViewForRoute(listed, collectionPath, id)
        // 路由视图已拉到：丢弃按旧兜底视图生成的挂起查询，统一走 applyView，避免先按兜底视图拉一次 list 再按真实视图重拉。
        if (next && pendingPathQueryRef.current) {
          assignRef(pendingPathQueryRef, null)
        }
        if (next) {
          applyViewRef.current(next)
        }
        assignRef(routeViewReadyRef, true)
        setRouteViewReady(true)
      })
      .catch(() => {
        if (!live) return
        assignRef(routeViewReadyRef, true)
        setRouteViewReady(true)
      })
    return () => {
      live = false
    }
  }, [collectionPath, routeViewId])

  useEffect(() => {
    if (sheet || routeRecordId) return
    const pendingRouteId = String(routeViewId ?? '').trim()
    if (pendingRouteId && routeViewNeedsFetch(collectionPath, pendingRouteId)) return
    void syncViewsRef.current()
  }, [collectionPath, routeRecordId, routeViewId, sheet, syncViewsRef])

  useEffect(() => {
    if (!viewMenuOpen || hasExternalViews) return
    void syncViewsRef.current()
  }, [hasExternalViews, syncViewsRef, viewMenuOpen])

  useEffect(
    () =>
      onFsdbEvent(LISTED_MUTATION_EVENT, (raw) => {
        const detail = raw as ListedMutation | undefined
        if (!detail || detail.path !== collectionPathRef.current) return
        const ops = listedMutationOpsRef.current
        if (detail.op === 'patch') {
          const existing = ops.findListedRecord(String(detail.row.id))
          const merged = existing ? overlayListedRow(existing, detail.row) : detail.row
          if (
            existing &&
            !matchListFilterRecord(merged, queryFiltersRef.current, schemaRef.current, tagCatalogRef.current)
          ) {
            ops.dropListedRecords([detail.row.id], { keepHistory: true })
          } else {
            ops.mapListedRecords((item) => (item.id === detail.row.id ? overlayListedRow(item, detail.row) : item))
          }
          setDetailRow((prev) => (prev?.id === detail.row.id ? overlayListedRow(prev, detail.row) : prev))
          return
        }
        if (detail.op === 'remove') {
          ops.dropListedRecords(detail.ids)
          return
        }
        const row = detail.row
        if (ops.findListedRecord(String(row.id))) {
          ops.mapListedRecords((item) => (item.id === row.id ? overlayListedRow(item, row) : item))
          return
        }
        confirmedCreates.current.add(String(row.id))
        const nextItems = [row, ...itemsRef.current.filter((item) => item.id !== row.id)]
        assignRef(itemsRef, nextItems)
        setItems(nextItems)
        assignRef(totalRef, totalRef.current + 1)
        setTotal(totalRef.current)
        setGroupBuckets((prev) =>
          placeCreatedRow(prev, row, groupByRef.current, schemaRef.current, tagCatalogRef.current),
        )
      }),
    [],
  )

  useEffect(() => {
    if (!schema || !collectionPath) {
      assignRef(hydratePath, '')
      return
    }
    const hydrateKey = `${collectionPath}\0${dataPath}`
    if (hasExternalViews) {
      assignRef(hydratePath, hydrateKey)
      return
    }
    if (hydratePath.current === hydrateKey) {
      const routed = pickViewForRoute(paintListedViews(collectionPath), collectionPath, routeViewId)
      if (routed && routed.id !== activeViewIdRef.current) {
        adoptListCacheForViewRef.current(dataPath, routed)
        applyViewRef.current(routed)
      }
      return
    }
    if (tableHoldRef.current || pendingPathQueryRef.current) return
    assignRef(hydratePath, hydrateKey)
    const listedViewsNow = paintListedViews(collectionPath)
    if (!sameSavedViews(viewsRef.current, listedViewsNow)) {
      assignRef(viewsRef, listedViewsNow)
      setViews(listedViewsNow)
    }
    const view = pickViewForRoute(viewsRef.current, collectionPath, routeViewId)
    if (view) applyViewRef.current(view)
  }, [allColumnKeys, collectionPath, dataPath, routeViewId, schema, schemaDefaultKeys])

  return {
    pathSwitchTransition,
    refreshing,
    refreshNow,
    applyView,
    selectView,
  }
}
