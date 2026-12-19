import {
  startTransition,
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react'
import type { CollectionInfo, CollectionSchema, CollectionSchemaPack, DbRecord } from '@biu/type-file-system'
import {
  groupField,
  groupListKeys,
  overlayListed,
  parentFieldKey,
  parseTagFlatColumnKey,
  normalizeVisibleColumns,
  pinActionColumn,
  resolveFieldType,
  uniqueValues,
  type GroupBucket,
} from './fields.ts'
import { placeCreatedRow } from './group-insert.ts'
import { listAttributeGroups, listGroupedCollection } from './group-list.ts'
import { listTreeCollection } from './tree-list.ts'
import {
  collectSheetColumns,
  peekBlockPage,
  rememberBlockPage,
  rememberListCache,
  sameRecordsFast,
  sameSavedViews,
  schemaFingerprint,
  type StatResult,
  type TableHoldSnap,
} from './browser-list-cache.ts'
import {
  listStaticAttributeGroups,
  queryStaticCollection,
  type StaticCollectionSource,
} from './static-collection.ts'

const STATIC_WORKER_ROW_THRESHOLD = 150
const loadTableComputeWorker = () => import('./table-compute-worker-client.ts')
import { hasRowActionColumn } from './fsdb-cells.tsx'
import { DATA_COLLECTION_PATH } from './database-path.ts'
import {
  hasPulledSavedViews,
  hydrateSavedViewsFromBootstrap,
  loadCollapsedGroups,
} from './view-storage.ts'
import { hasHydratedTags, hydrateTagsFromBootstrap } from './tag-catalog.ts'
import {
  bootstrapCollectionView,
  currentListReadGen,
  isAbortError,
  listCollection,
  listGroupedCollectionBatch,
  statCollection,
} from './db-client.ts'
import { upsertEntities } from './entity-store.ts'
import { rememberPreviewTotalForView } from './sidebar-preview.ts'
import { DEFAULT_VIEW_SORT_DIR, DEFAULT_VIEW_SORT_FIELD } from '../catalog-views.ts'
import { isCustomSorts, sortsStateKey, type SortRule } from '../query-logic.ts'
import type { SavedView } from './saved-view.ts'

export type PendingPathQuery = {
  listed: SavedView[]
  view: SavedView
  fetchQuery: string
  sortField: string
  sortDir: 'asc' | 'desc'
  sorts: SortRule[]
  queryFilters: Record<string, unknown>
  groupBy: string
  pageSize: number
  wrapCells: boolean
  tree: boolean
  listColumns: string[] | undefined
  activeViewId: string
}

export function isDefaultViewSortRules(rules: SortRule[], labelField = 'title') {
  if (!isCustomSorts(rules, labelField)) return true
  return (
    rules.length === 1 &&
    rules[0]?.field === DEFAULT_VIEW_SORT_FIELD &&
    rules[0]?.dir === DEFAULT_VIEW_SORT_DIR
  )
}

export function isManualOrderSortRules(rules: SortRule[]) {
  return rules.length === 1 && rules[0]?.field === 'sortOrder' && rules[0]?.dir === 'asc'
}

export function withManualOrderSorts(rules: SortRule[], labelField = 'title'): SortRule[] {
  if (isManualOrderSortRules(rules)) return rules
  if (!isDefaultViewSortRules(rules, labelField)) return rules
  return [{ id: 's:sortOrder', field: 'sortOrder', dir: 'asc' }, ...rules]
}

export function sameGroupBuckets(a: GroupBucket[], b: GroupBucket[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!
    const y = b[i]!
    if (x.key !== y.key || x.label !== y.label || x.total !== y.total || x.rows.length !== y.rows.length) {
      return false
    }
    if (!sameRecordsFast(x.rows, y.rows)) return false
  }
  return true
}

const blockPrefetchers = new WeakMap<object, (blockIndex: number) => void>()

export function getBlockPrefetcher(key: object): ((blockIndex: number) => void) | undefined {
  return blockPrefetchers.get(key)
}

export interface UseBrowserListLoaderOptions {
  collectionPath: string
  dataPath: string
  cachePath: string
  activeViewId: string | null
  customView: unknown
  sheet: boolean
  sheetPack?: CollectionSchemaPack | null
  tables: CollectionInfo[]
  tagCatalog: CollectionSchemaPack[]
  fetchQuery: string
  sortField: string
  sortDir: 'asc' | 'desc'
  sorts: SortRule[]
  queryFilters: Record<string, unknown>
  groupBy: string
  groupFillKeys: string[]
  listColumns: string[] | undefined
  listIdentityKey: string
  reloadKey: string
  page: number
  pageSize: number
  wrapCells: boolean
  showTree: boolean
  dataPathRef: RefObject<string>
  schemaRef: RefObject<CollectionSchema | undefined>
  itemsRef: RefObject<Array<DbRecord & { path?: string }>>
  groupBucketsRef: RefObject<GroupBucket[]>
  groupPagesRef: RefObject<Record<string, number>>
  loadedPagesRef: RefObject<Record<string, number>>
  loadedIdentityRef: RefObject<string>
  loadedColumnsRef: RefObject<Set<string> | null | undefined>
  pendingPathQueryRef: RefObject<PendingPathQuery | null>
  tableHoldRef: RefObject<TableHoldSnap | null>
  statHoldRef: RefObject<StatResult | null>
  staticSourceRef: RefObject<StaticCollectionSource | undefined>
  routeViewReadyRef: RefObject<boolean>
  quietUntil: RefObject<number>
  reloadInflightRef: RefObject<{ key: string; promise: Promise<boolean> } | null>
  reloadGen: RefObject<number>
  skipColumnReload: RefObject<boolean>
  confirmedCreates: RefObject<Set<string>>
  treeKidsInflight: RefObject<Set<string>>
  treeKidsByParentRef: RefObject<Record<string, Array<DbRecord & { path?: string }>>>
  loadTreeKidsRef: RefObject<(parentId: string, force?: boolean) => Promise<void>>
  listReadySent: RefObject<boolean>
  detailIdRef: RefObject<string | null>
  applyPendingDetailPatches: (row: DbRecord) => DbRecord
  applyViewDisplay: (
    view: SavedView,
    columns: string[],
    override?: {
      sorts?: SortRule[]
      groupBy?: string
      wrapCells?: boolean
      query?: string
      pageSize?: number
    },
  ) => void
  setViews: Dispatch<SetStateAction<SavedView[]>>
  setActiveViewId: Dispatch<SetStateAction<string | null>>
  setPage: (next: number | ((prev: number) => number)) => void
  setGroupPages: Dispatch<SetStateAction<Record<string, number>>>
  setGroupFillKeys: Dispatch<SetStateAction<string[]>>
  setCollapsed: Dispatch<SetStateAction<Record<string, boolean>>>
  setTreeKidsByParent: Dispatch<SetStateAction<Record<string, Array<DbRecord & { path?: string }>>>>
  setCollapsedGroups: Dispatch<SetStateAction<Record<string, boolean>>>
  setStat: (next: StatResult | null | ((prev: StatResult | null) => StatResult | null)) => void
  setGroupBuckets: (next: GroupBucket[] | ((prev: GroupBucket[]) => GroupBucket[])) => void
  setItems: (
    next:
      | Array<DbRecord & { path?: string }>
      | ((prev: Array<DbRecord & { path?: string }>) => Array<DbRecord & { path?: string }>),
  ) => void
  setTotal: (next: number | ((prev: number) => number)) => void
  setDetailRow: Dispatch<SetStateAction<DbRecord | null>>
  setError: (next: string | ((prev: string) => string)) => void
}

/**
 * 无头集合列表数据加载控制器：
 * 统一调度普通分页、分组批量查询、树形展开与静态数据源计算，
 * 并维护缓存写入、视图切换挂起（pendingPathQuery）和并发竞态防护。
 */
export function useBrowserListLoader(opts: UseBrowserListLoaderOptions) {
  const {
    collectionPath,
    dataPath,
    cachePath,
    activeViewId,
    customView,
    sheet,
    sheetPack,
    tables,
    tagCatalog,
    fetchQuery,
    sortField,
    sortDir,
    sorts,
    queryFilters,
    groupBy,
    groupFillKeys,
    listColumns,
    listIdentityKey,
    reloadKey,
    page,
    pageSize,
    wrapCells,
    showTree,
    dataPathRef,
    schemaRef,
    itemsRef,
    groupBucketsRef,
    groupPagesRef,
    loadedPagesRef,
    loadedIdentityRef,
    loadedColumnsRef,
    pendingPathQueryRef,
    tableHoldRef,
    statHoldRef,
    staticSourceRef,
    routeViewReadyRef,
    quietUntil,
    reloadInflightRef,
    reloadGen,
    skipColumnReload,
    confirmedCreates,
    treeKidsInflight,
    treeKidsByParentRef,
    loadTreeKidsRef,
    listReadySent,
    detailIdRef,
    applyPendingDetailPatches,
    applyViewDisplay,
    setViews,
    setActiveViewId,
    setPage,
    setGroupPages,
    setGroupFillKeys,
    setCollapsed,
    setTreeKidsByParent,
    setCollapsedGroups,
    setStat,
    setGroupBuckets,
    setItems,
    setTotal,
    setDetailRow,
    setError,
  } = opts

  const reloadRef = useRef<
    (reloadOpts?: { force?: boolean; reuseGroups?: boolean; coalesce?: boolean }) => Promise<boolean>
  >(async () => true)
  const listAbortRef = useRef<AbortController | null>(null)
  const prefetchAbortRef = useRef<AbortController | null>(null)
  const prefetchInflightRef = useRef<Set<string>>(new Set())

  const prefetchBlock = useCallback(
    (blockIndex: number) => {
      if (blockIndex < 0 || groupBy || staticSourceRef.current) return
      if (pendingPathQueryRef.current || tableHoldRef.current) return
      const reqPageSize = pageSize
      if (peekBlockPage(listIdentityKey, blockIndex, reqPageSize)) return
      const inflightKey = `${listIdentityKey}\0${reqPageSize}\0${blockIndex}`
      if (prefetchInflightRef.current.has(inflightKey)) return
      prefetchInflightRef.current.add(inflightKey)
      const controller = new AbortController()
      prefetchAbortRef.current?.abort()
      prefetchAbortRef.current = controller
      const reqSorts = withManualOrderSorts(sorts, schemaRef.current?.labelField ?? 'title')
      const reqEffectiveSortField = reqSorts[0]?.field ?? sortField
      const reqEffectiveSortDir = reqSorts[0]?.dir ?? sortDir
      const fetchPath = dataPath
      void listCollection({
        path: fetchPath,
        limit: reqPageSize,
        offset: blockIndex * reqPageSize,
        query: fetchQuery,
        sortField: reqEffectiveSortField,
        sortDir: reqEffectiveSortDir,
        sorts: reqSorts,
        filters: queryFilters,
        columns: listColumns,
        includeSchema: false,
        signal: controller.signal,
      })
        .then((res) => {
          if (controller.signal.aborted || dataPathRef.current !== fetchPath) return
          rememberBlockPage(fetchPath, listIdentityKey, blockIndex, reqPageSize, {
            items: res.items,
            total: res.total,
            schema: res.schema,
          })
          upsertEntities(fetchPath, res.items)
        })
        .catch(() => {
          /* background prefetch is best-effort */
        })
        .finally(() => {
          prefetchInflightRef.current.delete(inflightKey)
          if (prefetchAbortRef.current === controller) prefetchAbortRef.current = null
        })
    },
    [
      dataPath,
      dataPathRef,
      fetchQuery,
      groupBy,
      listColumns,
      listIdentityKey,
      pageSize,
      pendingPathQueryRef,
      queryFilters,
      schemaRef,
      sortDir,
      sortField,
      sorts,
      staticSourceRef,
      tableHoldRef,
    ],
  )

  useEffect(() => {
    blockPrefetchers.set(itemsRef, prefetchBlock)
    return () => {
      if (blockPrefetchers.get(itemsRef) === prefetchBlock) {
        blockPrefetchers.delete(itemsRef)
      }
      prefetchAbortRef.current?.abort()
      prefetchAbortRef.current = null
    }
  }, [itemsRef, prefetchBlock])

  useEffect(() => {
    return () => {
      listAbortRef.current?.abort()
      listAbortRef.current = null
      prefetchAbortRef.current?.abort()
      prefetchAbortRef.current = null
    }
  }, [])

  const reload = useCallback(
    async (reloadOpts?: { force?: boolean; reuseGroups?: boolean; coalesce?: boolean }) => {
      const waitingHold = Boolean(pendingPathQueryRef.current || tableHoldRef.current)
      if (!reloadOpts?.force && !waitingHold && !routeViewReadyRef.current) return true
      if (!reloadOpts?.force && Date.now() < quietUntil.current) return true
      const pendingSnap = pendingPathQueryRef.current
      const switchingSnap = Boolean(pendingSnap || tableHoldRef.current)
      const snapSorts = withManualOrderSorts(pendingSnap?.sorts ?? sorts, schemaRef.current?.labelField ?? 'title')
      const snapGroupBy = pendingSnap?.groupBy ?? groupBy
      const snapColumns = pendingSnap?.listColumns ?? listColumns
      const snapTree = (pendingSnap?.tree ?? showTree) && dataPath !== DATA_COLLECTION_PATH
      const snapGroupPages = switchingSnap || reloadOpts?.force ? {} : groupPagesRef.current
      const snapFillKeys = switchingSnap || reloadOpts?.force ? [] : groupFillKeys
      const effectiveReloadKey = `${dataPath}\0${pageSize}\0${pendingSnap?.fetchQuery ?? fetchQuery}\0${snapSorts[0]?.field ?? (pendingSnap?.sortField ?? sortField)}\0${snapSorts[0]?.dir ?? (pendingSnap?.sortDir ?? sortDir)}\0${sortsStateKey(snapSorts)}\0${JSON.stringify(pendingSnap?.queryFilters ?? queryFilters)}\0${pendingSnap?.activeViewId ?? activeViewId ?? ''}\0${customView ? 'full' : 'proj'}\0${snapGroupBy}\0tree:${snapTree ? '1' : '0'}\0${snapGroupBy ? JSON.stringify(snapGroupPages) : (switchingSnap ? 0 : page)}\0${snapFillKeys.join('\0')}\0${snapColumns?.join('\0') ?? ''}\0gen:${currentListReadGen(dataPath)}`
      const hit = reloadInflightRef.current
      if ((!reloadOpts?.force || reloadOpts?.coalesce) && hit?.key === effectiveReloadKey) return hit.promise
      listAbortRef.current?.abort()
      const controller = new AbortController()
      listAbortRef.current = controller
      const signal = controller.signal
      const gen = ++reloadGen.current
      const fetchPath = dataPath
      const staleFetch = () => signal.aborted || gen !== reloadGen.current || dataPathRef.current !== fetchPath
      const promise = (async () => {
        const pending = pendingPathQueryRef.current
        const switching = Boolean(pending || tableHoldRef.current)
        const reqQuery = pending?.fetchQuery ?? fetchQuery
        const reqSortField = pending?.sortField ?? sortField
        const reqSortDir = pending?.sortDir ?? sortDir
        const reqSorts = withManualOrderSorts(pending?.sorts ?? sorts, schemaRef.current?.labelField ?? 'title')
        const reqEffectiveSortField = reqSorts[0]?.field ?? reqSortField
        const reqEffectiveSortDir = reqSorts[0]?.dir ?? reqSortDir
        const reqFilters = pending?.queryFilters ?? queryFilters
        const reqGroupBy = pending?.groupBy ?? groupBy
        const reqPageSize = pageSize
        if (pending) pending.pageSize = reqPageSize
        const reqWrap = pending?.wrapCells ?? wrapCells
        const reqTree = (pending?.tree ?? showTree) && dataPath !== DATA_COLLECTION_PATH
        const reqColumns = pending?.listColumns ?? listColumns
        const reqViewId = pending?.activeViewId ?? activeViewId
        const listOpts = {
          path: dataPath,
          query: reqQuery,
          sortField: reqEffectiveSortField,
          sortDir: reqEffectiveSortDir,
          sorts: reqSorts,
          filters: reqFilters,
          columns: reqColumns,
          fresh: Boolean(reloadOpts?.force),
        }
        try {
          const localStatic = staticSourceRef.current
          const heldStat = switching ? null : statHoldRef.current
          const hasKnownSchema = Boolean(heldStat?.schema || (!switching && schemaRef.current))
          const canBootstrap =
            !localStatic &&
            !heldStat?.schema &&
            !reloadOpts?.force &&
            (!hasKnownSchema || (!sheet && !hasPulledSavedViews(collectionPath)) || !hasHydratedTags())
          const hydrateBootMeta = (boot: Awaited<ReturnType<typeof bootstrapCollectionView>>) => {
            if (!boot) return
            if (Array.isArray(boot.savedViews)) hydrateSavedViewsFromBootstrap(collectionPath, boot.savedViews)
            if (Array.isArray(boot.tags)) hydrateTagsFromBootstrap(boot.tags)
          }
          const fetchStat = (): Promise<StatResult> => {
            if (localStatic) return Promise.resolve(localStatic.stat)
            if (heldStat?.schema) return Promise.resolve(heldStat)
            if (canBootstrap && reqGroupBy) {
              return bootstrapCollectionView({
                path: dataPath,
                includeSavedViews: !sheet && !hasPulledSavedViews(collectionPath),
                includeTags: !hasHydratedTags(),
                signal,
              }).then((boot) => {
                if (boot?.stat) {
                  hydrateBootMeta(boot)
                  return boot.stat as StatResult
                }
                return statCollection<StatResult>(dataPath, { fresh: Boolean(reloadOpts?.force), signal })
              })
            }
            return statCollection<StatResult>(dataPath, { fresh: Boolean(reloadOpts?.force), signal })
          }
          const nextStatPromise = canBootstrap && !reqGroupBy && !reqTree ? null : fetchStat()
          let reqParentKey = parentFieldKey(schemaRef.current)
          if (reqTree && !reqParentKey) {
            reqParentKey = parentFieldKey((await (nextStatPromise ?? fetchStat())).schema)
          }
          const runStaticQuery = (
            source: StaticCollectionSource,
            input: {
              limit?: number
              offset?: number
              query?: string
              sortField?: string
              sortDir?: string
              sorts?: typeof reqSorts
              filters?: Record<string, unknown>
            },
          ) =>
            source.items.length < STATIC_WORKER_ROW_THRESHOLD
              ? Promise.resolve(queryStaticCollection(source, input))
              : loadTableComputeWorker().then((m) => m.queryStaticCollectionAsync(source, input))
          const listPage = (input: {
            path: string
            limit: number
            offset?: number
            query?: string
            sortField?: string
            sortDir?: string
            sorts?: typeof reqSorts
            filters?: Record<string, unknown>
            columns?: string[]
          }) =>
            localStatic
              ? runStaticQuery(localStatic, input)
              : listTreeCollection({
                  ...input,
                  tree: reqTree && Boolean(reqParentKey),
                  parentKey: reqParentKey,
                  list: (next) =>
                    listCollection({ ...next, includeSchema: !hasKnownSchema, fresh: Boolean(reloadOpts?.force), signal }),
                })
          const extraGroupValues = (schema?: CollectionSchema) => {
            const group = groupField(schema, reqGroupBy, tagCatalog)
            if (!group || group.field.enum?.length) return []
            const kind = resolveFieldType(group.field)
            if (kind === 'datetime' || kind === 'number' || kind === 'boolean') return []
            const fromRows = switching ? [] : uniqueValues(itemsRef.current, group.key, group.field)
            if (group.key === 'table' || group.key === 'tablePath') {
              const fromTables = tables
                .map((table) =>
                  group.key === 'tablePath'
                    ? String(table.path ?? '').trim()
                    : String(table.view?.title ?? table.label ?? table.path.replace(/^\//, '')).trim(),
                )
                .filter(Boolean)
              return [...new Set([...fromTables, ...fromRows])]
            }
            if (kind === 'tag' && !parseTagFlatColumnKey(group.key)) {
              const fromCatalog = tagCatalog.map((pack) => String(pack.id ?? '').trim()).filter(Boolean)
              return [...new Set([...fromCatalog, ...fromRows])]
            }
            if (switching) return []
            return fromRows
          }
          const loadGroups = (schema?: CollectionSchema) =>
            listGroupedCollection({
              ...listOpts,
              groupBy: reqGroupBy,
              groupValues: () =>
                localStatic
                  ? Promise.resolve(
                      listStaticAttributeGroups(localStatic, {
                        groupBy: reqGroupBy,
                        query: reqQuery,
                        filters: reqFilters,
                      }),
                    )
                  : listAttributeGroups({
                      ...listOpts,
                      groupBy: reqGroupBy,
                      filters: reqFilters,
                      signal,
                    }),
              schema,
              packs: tagCatalog,
              extraValues: extraGroupValues(schema),
              pageSize: reqPageSize,
              groupPages: switching || reloadOpts?.force ? {} : groupPagesRef.current,
              wrap: reqWrap,
              fillKeys: switching || reloadOpts?.force ? [] : groupFillKeys,
              reuseUnchanged: Boolean(
                reloadOpts?.reuseGroups &&
                  !reloadOpts?.force &&
                  !switching &&
                  loadedIdentityRef.current === listIdentityKey,
              ),
              previous:
                !reloadOpts?.force && !switching && loadedIdentityRef.current === listIdentityKey
                  ? groupBucketsRef.current
                  : undefined,
              previousPages: switching || reloadOpts?.force ? {} : loadedPagesRef.current,
              listBatch:
                !localStatic && !(reqTree && Boolean(reqParentKey))
                  ? (groups) =>
                      listGroupedCollectionBatch({
                        path: listOpts.path,
                        query: listOpts.query,
                        sortField: listOpts.sortField,
                        sortDir: listOpts.sortDir,
                        sorts: listOpts.sorts,
                        columns: listOpts.columns,
                        includeSchema: !hasKnownSchema,
                        fresh: Boolean(reloadOpts?.force),
                        signal,
                        groups,
                      })
                  : undefined,
              list: (input) =>
                localStatic
                  ? runStaticQuery(localStatic, input)
                  : listTreeCollection({
                      ...input,
                      tree: reqTree && Boolean(reqParentKey),
                      parentKey: reqParentKey,
                      list: (next) =>
                        listCollection({ ...next, includeSchema: !hasKnownSchema, fresh: Boolean(reloadOpts?.force), signal }),
                    }),
            })
          let nextStat: StatResult
          let listed: { items: Array<DbRecord & { path?: string }>; total: number; schema?: CollectionSchema }
          let buckets: GroupBucket[] = []
          const targetBlockIndex = switching ? 0 : page
          const prefetchedBlock =
            !reloadOpts?.force && !switching && !localStatic && !reqGroupBy && !reqTree && hasKnownSchema
              ? peekBlockPage(listIdentityKey, targetBlockIndex, reqPageSize)
              : undefined
          const loadUngrouped = () =>
            prefetchedBlock
              ? Promise.resolve({
                  items: prefetchedBlock.items,
                  total: prefetchedBlock.total,
                  schema: prefetchedBlock.schema ?? schemaRef.current,
                })
              : listPage({ ...listOpts, limit: reqPageSize, offset: targetBlockIndex * reqPageSize })
          if (reqGroupBy) {
            const cachedSchema = switching ? undefined : schemaRef.current
            const canUseCachedKeys =
              Boolean(cachedSchema) || !(dataPath === DATA_COLLECTION_PATH && (reqGroupBy === 'table' || reqGroupBy === 'tablePath'))
            const cachedKeys = canUseCachedKeys
              ? groupListKeys(cachedSchema, reqGroupBy, extraGroupValues(cachedSchema), tagCatalog)
              : []
            if (cachedKeys.length) {
              const [statResult, grouped] = await Promise.all([nextStatPromise ?? fetchStat(), loadGroups(cachedSchema)])
              nextStat = statResult
              if (staleFetch()) return true
              if (grouped) {
                listed = grouped
                buckets = grouped.buckets
              } else {
                listed = await loadUngrouped()
              }
            } else {
              nextStat = await (nextStatPromise ?? fetchStat())
              if (staleFetch()) return true
              const grouped = await loadGroups(nextStat.schema)
              if (staleFetch()) return true
              if (grouped) {
                listed = grouped
                buckets = grouped.buckets
              } else {
                listed = await loadUngrouped()
              }
            }
          } else if (nextStatPromise === null) {
            const boot = await bootstrapCollectionView({
              path: dataPath,
              includeSavedViews: !sheet && !hasPulledSavedViews(collectionPath),
              includeTags: !hasHydratedTags(),
              signal,
              list: {
                query: listOpts.query,
                sortField: listOpts.sortField,
                sortDir: listOpts.sortDir,
                sorts: listOpts.sorts,
                filters: listOpts.filters,
                columns: listOpts.columns,
                limit: reqPageSize,
                offset: switching ? 0 : page * reqPageSize,
                includeSchema: !hasKnownSchema,
              },
            })
            if (boot?.stat && boot.list) {
              hydrateBootMeta(boot)
              nextStat = boot.stat as StatResult
              listed = boot.list
            } else {
              const [statResult, ungrouped] = await Promise.all([fetchStat(), loadUngrouped()])
              nextStat = statResult
              listed = ungrouped
            }
          } else {
            const [statResult, ungrouped] = await Promise.all([nextStatPromise, loadUngrouped()])
            nextStat = statResult
            listed = ungrouped
          }
          if (staleFetch()) return true
          const nextSchema = listed.schema ?? nextStat.schema
          const pendingView = pendingPathQueryRef.current
          pendingPathQueryRef.current = null
          tableHoldRef.current = null
          if (pendingView) {
            skipColumnReload.current = true
            const view = pendingView.view
            setViews((prev) => (sameSavedViews(prev, pendingView.listed) ? prev : pendingView.listed))
            setActiveViewId(view.id)
            applyViewDisplay(
              view,
              sheet
                ? collectSheetColumns(sheetPack)
                : view.columns.length
                  ? normalizeVisibleColumns(nextSchema, view.columns, hasRowActionColumn(dataPath, nextSchema))
                  : pinActionColumn(nextSchema, view.columns, hasRowActionColumn(dataPath, nextSchema)),
              {
                sorts: pendingView.sorts,
                groupBy: pendingView.groupBy,
                wrapCells: pendingView.wrapCells,
                query: pendingView.fetchQuery,
                pageSize: pendingView.pageSize,
              },
            )
            setPage(0)
            setGroupPages({})
            setGroupFillKeys([])
            setCollapsed({})
            setTreeKidsByParent({})
            treeKidsInflight.current = new Set()
            setCollapsedGroups(loadCollapsedGroups(dataPath, pendingView.activeViewId, pendingView.groupBy))
          }
          setStat((prev) =>
            prev?.schema && schemaFingerprint(prev.schema) === schemaFingerprint(nextSchema)
              ? prev
              : { ...nextStat, schema: nextSchema },
          )
          const hasConfirmedCreates = confirmedCreates.current.size > 0
          const listedIds = hasConfirmedCreates ? new Set(listed.items.map((row) => String(row.id))) : null
          const keptCreates =
            hasConfirmedCreates && listedIds
              ? itemsRef.current.filter(
                  (item) => confirmedCreates.current.has(String(item.id)) && !listedIds.has(String(item.id)),
                )
              : []
          let nextBuckets = buckets
          if (reqGroupBy && keptCreates.length) {
            const parentField = parentFieldKey(nextSchema)
            for (const row of keptCreates) {
              const parentId = parentField ? String(row[parentField] ?? '').trim() : ''
              nextBuckets = placeCreatedRow(nextBuckets, row, reqGroupBy, nextSchema, tagCatalog, parentId)
            }
          }
          startTransition(() => {
            setGroupBuckets((prev) => (sameGroupBuckets(prev, nextBuckets) ? prev : nextBuckets))
            setItems((prev) => {
              if (pendingView) {
                confirmedCreates.current = new Set()
                setTotal(listed.total)
                return listed.items
              }
              let kept: Array<DbRecord & { path?: string }> = []
              if (confirmedCreates.current.size > 0) {
                const currentListedIds = listedIds ?? new Set(listed.items.map((row) => String(row.id)))
                kept = prev.filter(
                  (item) =>
                    confirmedCreates.current.has(String(item.id)) && !currentListedIds.has(String(item.id)),
                )
                for (const id of currentListedIds) confirmedCreates.current.delete(id)
              }
              const next = kept.length ? [...kept, ...listed.items] : listed.items
              setTotal(listed.total + kept.length)
              return sameRecordsFast(prev, next) ? prev : next
            })
            const openId = detailIdRef.current
            if (openId) {
              const hit = listed.items.find((item) => item.id === openId)
              if (hit) {
                setDetailRow((prev) =>
                  prev?.id === openId ? applyPendingDetailPatches(overlayListed(prev, hit, listColumns)) : prev,
                )
              }
            }
          })
          upsertEntities(dataPath, listed.items)
          const nextLoadedIdentity = pendingView
            ? `${dataPath}\0${reqPageSize}\0${pendingView.fetchQuery}\0${pendingView.sortField}\0${pendingView.sortDir}\0${sortsStateKey(pendingView.sorts)}\0${JSON.stringify(pendingView.queryFilters)}\0${pendingView.activeViewId}\0${customView ? 'full' : 'proj'}\0${pendingView.groupBy}\0tree:${pendingView.tree && reqParentKey && dataPath !== DATA_COLLECTION_PATH ? reqParentKey : ''}`
            : listIdentityKey
          if (!localStatic) {
            if (!reqGroupBy && !reqTree) {
              rememberBlockPage(dataPath, nextLoadedIdentity, targetBlockIndex, reqPageSize, {
                items: listed.items,
                total: listed.total,
                schema: nextSchema,
              })
            }
            rememberListCache(
              cachePath,
              {
                items: listed.items,
                total: listed.total,
                stat: { ...nextStat, schema: nextSchema },
                groupBuckets: buckets,
                groupBy: reqGroupBy,
                listLimit: reqPageSize,
              },
              reqViewId,
            )
            if (reqViewId) rememberPreviewTotalForView(collectionPath, reqViewId, listed.total)
          }
          setError('')
          loadedIdentityRef.current = nextLoadedIdentity
          loadedColumnsRef.current = reqColumns ? new Set(reqColumns) : null
          loadedPagesRef.current = { ...groupPagesRef.current }
          if (reloadOpts?.force && !pendingView && reqTree && reqParentKey) {
            for (const parentId of Object.keys(treeKidsByParentRef.current)) {
              void loadTreeKidsRef.current(parentId, true)
            }
          }
          if (!listReadySent.current) listReadySent.current = true
          return true
        } catch (err) {
          if (staleFetch()) return false
          if (isAbortError(err)) {
            if (signal.aborted) return false
          }
          pendingPathQueryRef.current = null
          tableHoldRef.current = null
          setError(String(err))
          if (!listReadySent.current) listReadySent.current = true
          return false
        }
      })()
      reloadInflightRef.current = { key: effectiveReloadKey, promise }
      try {
        return await promise
      } finally {
        if (listAbortRef.current === controller) listAbortRef.current = null
        if (reloadInflightRef.current?.promise === promise) reloadInflightRef.current = null
        if ((pendingPathQueryRef.current || tableHoldRef.current) && !reloadInflightRef.current) {
          void reloadRef.current({ force: true })
        }
      }
    },
    [
      activeViewId,
      cachePath,
      collectionPath,
      customView,
      dataPath,
      tagCatalog,
      fetchQuery,
      groupBy,
      groupFillKeys,
      listColumns,
      listIdentityKey,
      queryFilters,
      page,
      pageSize,
      reloadKey,
      sortDir,
      sortField,
      sorts,
      wrapCells,
      showTree,
    ],
  )
  reloadRef.current = reload

  return { reload, reloadRef, prefetchBlock }
}
