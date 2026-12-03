import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { emitFsdbChange, type CollectionActionInfo, type CollectionSchema, type CollectionSchemaPack, type DbRecord } from '@biu/type-file-system'
import type { FilterGroup, SortRule } from '../query-logic.ts'
import type { TableSandboxItem } from '../shared/table-sandbox-model.ts'
import {
  dropTreeKidsRecords,
  forgetListCache,
  recordsFingerprint,
  remapGroupedRecords,
  remapTreeKidsRecords,
  type TableHoldSnap,
} from './browser-list-cache.ts'
import { invalidateListReads } from './db-client.ts'
import type { GroupBucket, ViewMode } from './fields.ts'
import type { GroupConfig, SavedView } from './saved-view.ts'
import type { TableEditHistory } from './table-edit-history.ts'
import type { PendingPathQuery } from './use-browser-list-loader.ts'

type ViewActionsOpsMod = typeof import('./browser-view-actions-ops.ts')
let cachedOpsMod: ViewActionsOpsMod | null = null
let pendingOpsMod: Promise<ViewActionsOpsMod> | null = null
function loadOpsMod(): Promise<ViewActionsOpsMod> {
  if (!pendingOpsMod) {
    pendingOpsMod = import('./browser-view-actions-ops.ts').then((mod) => {
      cachedOpsMod = mod
      return mod
    })
  }
  return pendingOpsMod
}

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

export function useBrowserViewActions(opts: UseBrowserViewActionsOptions) {
  const {
    dataPath,
    sheet,
    hasExternalViews,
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
    setQuery,
    setItems,
    setTotal,
    setGroupBuckets,
    setTreeKidsByParent,
  } = opts

  const runOp = <K extends keyof ReturnType<ViewActionsOpsMod['createBrowserViewActionOps']>>(
    key: K,
    ...args: Parameters<ReturnType<ViewActionsOpsMod['createBrowserViewActionOps']>[K]>
  ) => {
    if (cachedOpsMod) {
      return (cachedOpsMod.createBrowserViewActionOps(opts)[key] as (...a: unknown[]) => unknown)(...args)
    }
    return loadOpsMod().then((mod) =>
      (mod.createBrowserViewActionOps(opts)[key] as (...a: unknown[]) => unknown)(...args),
    )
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

  function dropListedRecords(ids: string[], optsArg?: { keepHistory?: boolean }) {
    const gone = new Set(ids.filter(Boolean).map(String))
    if (!gone.size) return
    for (const id of gone) {
      confirmedCreates.current.delete(id)
      if (!optsArg?.keepHistory) void tableEditHistoryRef.current.forget(`${collectionPathRef.current}/${id}`)
    }
    let droppedRoot = 0
    setItems((prev) => {
      const next = prev.filter((item) => !gone.has(item.id))
      droppedRoot = prev.length - next.length
      if (droppedRoot) itemsRef.current = next
      return droppedRoot ? next : prev
    })
    if (droppedRoot) {
      setTotal((prev) => {
        const next = Math.max(0, prev - droppedRoot)
        totalRef.current = next
        return next
      })
    }
    setGroupBuckets((prev) =>
      prev
        .map((group) => {
          const rows = group.rows.filter((item) => !gone.has(item.id))
          if (rows.length === group.rows.length) return group
          const removed = group.rows.length - rows.length
          return {
            ...group,
            rows,
            total: Math.max(rows.length, (group.total ?? group.rows.length) - removed),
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
    setVisibleColumns: (next: string[]) => {
      void runOp('setVisibleColumns', next)
    },
    toggleColumn: (key: string) => {
      void runOp('toggleColumn', key)
    },
    toggleManyColumns: (keys: string[], show: boolean) => {
      void runOp('toggleManyColumns', keys, show)
    },
    changePageSize: (next: number) => {
      void runOp('changePageSize', next)
    },
    setWrap: (next: boolean) => {
      void runOp('setWrap', next)
    },
    setTruncate: (next: boolean) => {
      void runOp('setTruncate', next)
    },
    setRowNumbers: (next: boolean) => {
      void runOp('setRowNumbers', next)
    },
    createSandboxView: () => {
      void runOp('createSandboxView')
    },
    patchSandboxView: (updated: TableSandboxItem) => {
      void runOp('patchSandboxView', updated)
    },
    setGroupKey: (next: string) => {
      void runOp('setGroupKey', next)
    },
    setGroupSettings: (next: GroupConfig | undefined) => {
      void runOp('setGroupSettings', next)
    },
    setTree: (next: boolean) => {
      void runOp('setTree', next)
    },
    setFreezeTitleCol: (next: boolean) => {
      void runOp('setFreezeTitleCol', next)
    },
    setFreezeUntilCol: (colKey: string) => {
      void runOp('setFreezeUntilCol', colKey)
    },
    runAction: (row: DbRecord, action: CollectionActionInfo) =>
      Promise.resolve(runOp('runAction', row, action)) as Promise<void>,
    findListedRecord,
    mapListedRecords,
    dropListedRecords,
    announceListChange,
    applySorts: (next: SortRule[]) => {
      void runOp('applySorts', next)
    },
    applyFilterTree: (next: FilterGroup) => {
      void runOp('applyFilterTree', next)
    },
    flushPendingQuery,
    changeQuery,
  }
}
