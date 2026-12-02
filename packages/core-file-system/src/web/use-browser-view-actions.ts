import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { emitFsdbChange, type CollectionActionInfo, type CollectionSchema, type CollectionSchemaPack, type DbRecord } from '@biu/type-file-system'
import { pinActionColumn, type GroupBucket, type ViewMode } from './fields.ts'
import {
  dropTreeKidsRecords,
  forgetListCache,
  recordsFingerprint,
  remapGroupedRecords,
  remapTreeKidsRecords,
  type TableHoldSnap,
} from './browser-list-cache.ts'
import { normalizeGroupConfig, normalizePageSize, type GroupConfig, type SavedView } from './saved-view.ts'
import { createTableSandboxItem, type TableSandboxItem } from '../shared/table-sandbox-model.ts'
import { PLUGINS_COLLECTION_PATH } from './database-path.ts'
import { OPEN_SESSION_EVENT } from './fsdb-events.ts'
import { invalidateListReads } from './db-client.ts'
import { countFilterRules, type FilterGroup, type SortRule } from '../query-logic.ts'
import type { PendingPathQuery } from './use-browser-list-loader.ts'
import type { TableEditHistory } from './table-edit-history.ts'

export interface UseBrowserViewActionsOptions {
  collectionPath: string
  dataPath: string
  title: string
  schema?: CollectionSchema
  rowActionColumn: boolean
  sheet: boolean
  hasExternalViews: boolean
  activeViewId: string | null
  activeView?: SavedView
  columnKeys: string[]
  columns: Array<{ key: string }>
  pageSize: number
  groupBy: string
  sandboxViews: TableSandboxItem[]
  collectionPathRef: RefObject<string>
  dataPathRef: RefObject<string>
  schemaRef: RefObject<CollectionSchema | undefined>
  tagCatalogRef: RefObject<CollectionSchemaPack[]>
  groupByRef: RefObject<string>
  itemsRef: RefObject<Array<DbRecord & { path?: string }>>
  totalRef: RefObject<number>
  groupBucketsRef: RefObject<GroupBucket[]>
  treeKidsByParentRef: RefObject<Record<string, Array<DbRecord & { path?: string }>>>
  confirmedCreates: RefObject<Set<string>>
  tableEditHistoryRef: RefObject<TableEditHistory>
  tableHoldRef: RefObject<TableHoldSnap | null>
  pendingPathQueryRef: RefObject<PendingPathQuery | null>
  activeViewIdRef: RefObject<string | null>
  viewsRef: RefObject<SavedView[]>
  pendingQueryDraftRef: RefObject<{ viewId: string; query: string } | null>
  pendingQueryTimerRef: RefObject<number>
  flushPendingQueryRef: RefObject<() => void>
  mapListedRecordsRef: RefObject<(map: (row: DbRecord) => DbRecord) => void>
  patchActiveView: (patch: Partial<SavedView>) => void
  setColumnKeys: Dispatch<SetStateAction<string[]>>
  setPageSize: Dispatch<SetStateAction<number>>
  setPage: (next: number | ((prev: number) => number)) => void
  setWrapCells: Dispatch<SetStateAction<boolean>>
  setTruncateCells: Dispatch<SetStateAction<boolean>>
  setShowRowNumbers: Dispatch<SetStateAction<boolean>>
  setMode: Dispatch<SetStateAction<ViewMode>>
  setGroupBy: Dispatch<SetStateAction<string>>
  setGroupConfig: Dispatch<SetStateAction<GroupConfig | undefined>>
  setShowTree: Dispatch<SetStateAction<boolean>>
  setFreezeTitle: Dispatch<SetStateAction<boolean>>
  setFreezeUntil: Dispatch<SetStateAction<string>>
  setSorts: Dispatch<SetStateAction<SortRule[]>>
  setSortField: Dispatch<SetStateAction<string>>
  setSortDir: Dispatch<SetStateAction<'asc' | 'desc'>>
  setFilterTree: Dispatch<SetStateAction<FilterGroup>>
  setFilters: Dispatch<SetStateAction<Record<string, string>>>
  setQuery: Dispatch<SetStateAction<string>>
  setItems: (
    next:
      | Array<DbRecord & { path?: string }>
      | ((prev: Array<DbRecord & { path?: string }>) => Array<DbRecord & { path?: string }>),
  ) => void
  setTotal: (next: number | ((prev: number) => number)) => void
  setGroupBuckets: (next: GroupBucket[] | ((prev: GroupBucket[]) => GroupBucket[])) => void
  setTreeKidsByParent: Dispatch<SetStateAction<Record<string, Array<DbRecord & { path?: string }>>>>
  setDlg: Dispatch<SetStateAction<any>>
  createChildRecord: (row: DbRecord) => Promise<void>
  executeAction: (row: DbRecord, action: CollectionActionInfo) => Promise<void>
}

/**
 * 无头视图配置变更与列表记录变更动作控制器：
 * 集中管理列显隐、分页/换行/截断/行号/分组/树形/冻结列、排序、筛选、防抖搜索提交、
 * 行动作分发以及本地列表数据的原地映射/删除与变更广播。
 */
export function useBrowserViewActions(opts: UseBrowserViewActionsOptions) {
  const {
    collectionPath,
    dataPath,
    title,
    schema,
    rowActionColumn,
    sheet,
    hasExternalViews,
    activeViewId,
    activeView,
    columnKeys,
    columns,
    pageSize,
    groupBy,
    sandboxViews,
    collectionPathRef,
    dataPathRef,
    schemaRef,
    tagCatalogRef,
    groupByRef,
    itemsRef,
    totalRef,
    groupBucketsRef,
    treeKidsByParentRef,
    confirmedCreates,
    tableEditHistoryRef,
    tableHoldRef,
    pendingPathQueryRef,
    activeViewIdRef,
    viewsRef,
    pendingQueryDraftRef,
    pendingQueryTimerRef,
    flushPendingQueryRef,
    mapListedRecordsRef,
    patchActiveView,
    setColumnKeys,
    setPageSize,
    setPage,
    setWrapCells,
    setTruncateCells,
    setShowRowNumbers,
    setMode,
    setGroupBy,
    setGroupConfig,
    setShowTree,
    setFreezeTitle,
    setFreezeUntil,
    setSorts,
    setSortField,
    setSortDir,
    setFilterTree,
    setFilters,
    setQuery,
    setItems,
    setTotal,
    setGroupBuckets,
    setTreeKidsByParent,
    setDlg,
    createChildRecord,
    executeAction,
  } = opts

  function setVisibleColumns(next: string[]) {
    const pinned = pinActionColumn(schema, next, rowActionColumn)
    if (!pinned.length) return
    setColumnKeys(pinned)
    if ((sheet && !hasExternalViews) || !activeViewId) return
    patchActiveView({ columns: pinned })
  }

  function toggleColumn(key: string) {
    if (key === schema?.labelField || key === 'actions') return
    const current = columnKeys.length ? columnKeys : columns.map((col) => col.key)
    const next = current.includes(key) ? current.filter((item) => item !== key) : [...current, key]
    if (!next.length) return
    setVisibleColumns(next)
  }

  function toggleManyColumns(keys: string[], show: boolean) {
    const lockedKey = schema?.labelField
    const targets = keys.filter((key) => key !== lockedKey && key !== 'actions')
    if (!targets.length) return
    const current = columnKeys.length ? columnKeys : columns.map((col) => col.key)
    const targetSet = new Set(targets)
    const next = show
      ? [...current, ...targets.filter((key) => !current.includes(key))]
      : current.filter((key) => !targetSet.has(key))
    if (!next.length) return
    setVisibleColumns(next)
  }

  function changePageSize(next: number) {
    const size = normalizePageSize(next)
    if (size === pageSize) return
    if (pendingPathQueryRef.current) pendingPathQueryRef.current = { ...pendingPathQueryRef.current, pageSize: size }
    setPageSize(size)
    setPage(0)
    patchActiveView({ pageSize: size })
  }

  function setWrap(next: boolean) {
    setWrapCells(next)
    patchActiveView({ wrap: next })
  }

  function setTruncate(next: boolean) {
    setTruncateCells(next)
    patchActiveView({ truncate: next })
  }

  function setRowNumbers(next: boolean) {
    setShowRowNumbers(next)
    patchActiveView({ rowNumbers: next })
  }

  function createSandboxView() {
    const item = createTableSandboxItem(sandboxViews, activeView?.name || title)
    const next = [...sandboxViews, item]
    setMode(item.id as ViewMode)
    patchActiveView({ sandboxViews: next, mode: item.id as ViewMode })
  }

  function patchSandboxView(updated: TableSandboxItem) {
    const next = sandboxViews.map((item) => (item.id === updated.id ? updated : item))
    patchActiveView({ sandboxViews: next })
  }

  function setGroupKey(next: string) {
    setGroupBy(next)
    if (next !== groupBy) {
      setGroupConfig(undefined)
      patchActiveView({ groupBy: next, groupConfig: undefined })
    } else {
      patchActiveView({ groupBy: next })
    }
  }

  function setGroupSettings(next: GroupConfig | undefined) {
    const norm = normalizeGroupConfig(next)
    setGroupConfig(norm)
    patchActiveView({ groupConfig: norm })
  }

  function setTree(next: boolean) {
    setShowTree(next)
    patchActiveView({ tree: next })
  }

  function setFreezeTitleCol(next: boolean) {
    const until = next ? (schema?.labelField ?? 'title') : ''
    setFreezeTitle(next)
    setFreezeUntil(until)
    patchActiveView({ freezeTitle: next, freezeUntil: until || undefined })
  }

  function setFreezeUntilCol(colKey: string) {
    const next = colKey.trim()
    setFreezeUntil(next)
    setFreezeTitle(Boolean(next))
    patchActiveView({ freezeUntil: next || undefined, freezeTitle: Boolean(next) })
  }

  async function runAction(row: DbRecord, action: CollectionActionInfo) {
    if (action.id === 'add-child') {
      await createChildRecord(row)
      return
    }
    if (action.id === 'delete' || action.id === 'trash' || action.id === 'remove') {
      if (collectionPath === PLUGINS_COLLECTION_PATH && row.builtin === true) return
      setDlg({ kind: 'delete-record', row })
      return
    }
    if (action.id === 'chat') {
      const sessionId = String(row.sourceId ?? row.id ?? '').trim()
      if (sessionId) {
        window.dispatchEvent(new CustomEvent(OPEN_SESSION_EVENT, { detail: { sessionId } }))
      }
      return
    }
    if (action.id === 'pack' && (row.installed === true || row.installed === 'true')) {
      setDlg({
        kind: 'action',
        row,
        action: {
          ...action,
          label: '再次安装',
          confirm: '已经存在已安装的插件，要再安装一次吗？',
        },
      })
      return
    }
    if (action.confirm) {
      setDlg({ kind: 'action', row, action })
      return
    }
    await executeAction(row, action)
  }

  function findListedRecord(id: string): DbRecord | undefined {
    const hit = itemsRef.current.find((item) => String(item.id) === id)
    if (hit) return hit
    for (const kids of Object.values(treeKidsByParentRef.current)) {
      const child = kids.find((item) => String(item.id) === id)
      if (child) return child
    }
    return undefined
  }

  function mapListedRecords(map: (row: DbRecord) => DbRecord) {
    setItems((prev) => {
      const next = prev.map((item) => map(item) as typeof item)
      const same = recordsFingerprint(prev) === recordsFingerprint(next)
      if (!same) itemsRef.current = next
      return same ? prev : next
    })
    setGroupBuckets((prev) => {
      const next = remapGroupedRecords(prev, map, groupByRef.current, schemaRef.current, tagCatalogRef.current)
      groupBucketsRef.current = next
      return next
    })
    setTreeKidsByParent((prev) => {
      const next = remapTreeKidsRecords(prev, map)
      if (next !== prev) treeKidsByParentRef.current = next
      return next
    })
  }
  mapListedRecordsRef.current = mapListedRecords

  function dropListedRecords(ids: string[], dropOpts?: { keepHistory?: boolean }) {
    const gone = new Set(ids.filter(Boolean).map(String))
    if (!gone.size) return
    for (const id of gone) {
      confirmedCreates.current.delete(id)
      if (!dropOpts?.keepHistory) void tableEditHistoryRef.current.forget(`${collectionPathRef.current}/${id}`)
    }
    const prev = itemsRef.current
    const next = prev.filter((item) => !gone.has(String(item.id)))
    const removed = prev.length - next.length
    if (removed) {
      itemsRef.current = next
      totalRef.current = Math.max(0, totalRef.current - removed)
      setItems(next)
      setTotal(totalRef.current)
    }
    setGroupBuckets((groups) =>
      groups
        .map((group) => {
          const rows = group.rows.filter((row) => !gone.has(String(row.id)))
          const dropped = group.rows.length - rows.length
          if (!dropped) return group
          return {
            ...group,
            rows,
            total: group.total != null ? Math.max(0, group.total - dropped) : undefined,
          }
        })
        .filter((group) => group.rows.length > 0 || (group.total ?? 0) > 0 || group.key === ''),
    )
    setTreeKidsByParent((prevKids) => {
      const nextKids = dropTreeKidsRecords(prevKids, gone)
      if (nextKids !== prevKids) treeKidsByParentRef.current = nextKids
      return nextKids
    })
  }

  function announceListChange(keepCache = false, noticePath = dataPathRef.current) {
    tableHoldRef.current = null
    pendingPathQueryRef.current = null
    if (!keepCache) forgetListCache(dataPath)
    invalidateListReads()
    emitFsdbChange({ scope: 'records', path: noticePath })
  }

  function applySorts(next: SortRule[]) {
    const sortFieldNext = next[0]?.field ?? 'title'
    const sortDirNext = next[0]?.dir ?? 'asc'
    setSorts(next)
    setSortField(sortFieldNext)
    setSortDir(sortDirNext)
    if ((!sheet || hasExternalViews) && activeViewIdRef.current) {
      patchActiveView({ sorts: next, sortField: sortFieldNext, sortDir: sortDirNext })
    }
  }

  function applyFilterTree(next: FilterGroup) {
    setFilterTree(next)
    if (!countFilterRules(next)) setFilters({})
    // Preserve $scope lock when writing user filterTree edits.
    if ((!sheet || hasExternalViews) && activeViewId) {
      const current = viewsRef.current.find((view) => view.id === activeViewId)
      const preservedLocks: Record<string, string> = {}
      if (current?.filters?.$scope) preservedLocks.$scope = current.filters.$scope
      patchActiveView({ filterTree: next, filters: preservedLocks })
    }
  }

  function flushPendingQuery() {
    window.clearTimeout(pendingQueryTimerRef.current)
    pendingQueryTimerRef.current = 0
    const draft = pendingQueryDraftRef.current
    pendingQueryDraftRef.current = null
    if (!draft) return
    if (sheet && !hasExternalViews) return
    const target = viewsRef.current.find((view) => view.id === draft.viewId)
    if (!target || (target.query ?? '') === draft.query) return
    patchActiveView({ query: draft.query })
  }
  flushPendingQueryRef.current = flushPendingQuery

  function changeQuery(next: string) {
    setQuery(next)
    if ((sheet && !hasExternalViews) || !activeViewIdRef.current) return
    pendingQueryDraftRef.current = { viewId: activeViewIdRef.current, query: next }
    window.clearTimeout(pendingQueryTimerRef.current)
    pendingQueryTimerRef.current = window.setTimeout(() => {
      flushPendingQueryRef.current()
    }, 350)
  }

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') flushPendingQueryRef.current()
    }
    const onBeforeUnload = () => flushPendingQueryRef.current()
    window.addEventListener('beforeunload', onBeforeUnload)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      document.removeEventListener('visibilitychange', onHide)
      flushPendingQueryRef.current()
    }
  }, [flushPendingQueryRef])

  return {
    setVisibleColumns,
    toggleColumn,
    toggleManyColumns,
    changePageSize,
    setWrap,
    setTruncate,
    setRowNumbers,
    createSandboxView,
    patchSandboxView,
    setGroupKey,
    setGroupSettings,
    setTree,
    setFreezeTitleCol,
    setFreezeUntilCol,
    runAction,
    findListedRecord,
    mapListedRecords,
    dropListedRecords,
    announceListChange,
    applySorts,
    applyFilterTree,
    flushPendingQuery,
    changeQuery,
  }
}
