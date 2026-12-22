import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from 'react'
import { runWithFinally as runAsyncFinally } from '@biu/web-client/async-utils'
import {
  getAgentStatusesSnapshot,
  subscribeAgentStatuses,
  type AgentStatusSnapshot,
} from '@biu/web-client/agent-status'
import { AGENT_ACTIVITY_STATE_ORDER, agentActivityStateRank } from '@biu/types/session'
import type { Locale } from '@biu/public-i18n'
import { useLocale } from '@biu/public-i18n/react'
import type { CollectionSchema, CollectionSchemaPack, DbRecord, FieldSpec, FieldType } from '@biu/type-file-system'
import type { CollectionChrome, CollectionViewType } from '@biu/type-file-system/ui'
import { collectQueryFields, type FilterGroup, type SortRule } from '../query-logic.ts'
import { fsSharedT } from '../shared/locales/index.ts'
import {
  LIST_SEED_COLUMNS,
  arrayVersionToken,
  collectSheetColumns,
  isListColumn,
  retainSavedColumn,
  rowsWithTreeKids,
  type StatResult,
} from './browser-list-cache.ts'
import type { ColumnViewConfig } from './column-sandbox-model.ts'
import type { ColumnSummaryOp } from './column-summary.ts'
import { AGENTS_COLLECTION_PATH, DATA_COLLECTION_PATH, normalizeCollectionPath } from './database-path.ts'
import { listCollection } from './db-client.ts'
import {
  contentFieldKey,
  defaultColumnKeys,
  enumDisplayLabel,
  fieldEntries,
  filterFieldValueOptions,
  flattenTagColumns,
  flattenTree,
  groupField,
  groupListFilter,
  groupRecords,
  groupableFields,
  listProjectionKeys,
  mergeListFilters,
  normalizeVisibleColumns,
  parentFieldKey,
  parseTagFlatColumnKey,
  pinActionColumn,
  resolveFieldType,
  tagColumnTitle,
  type GroupBucket,
} from './fields.ts'
import { resolveGroupField } from './group-strategies.ts'
import { hasRowActionColumn } from './fsdb-cells.tsx'
import { COL_WIDTH_MAX, COL_WIDTH_MIN, applyGroupConfig, type GroupConfig, type SavedView } from './saved-view.ts'
import { LiveTableCellSelection, type TableSelectionModel } from './table-cell-selection.ts'
import { captureTableFoldSnapshot as captureFoldSnapshot, playTableFoldFlip } from './table-fold-flip.ts'

const loadTableColResize = () => import('./table-col-resize.ts')
import { tableNavKeys, type TableCellCursor } from './table-keys.ts'
import { assignRef } from './table-ref-helpers.ts'
import { TABLE_WINDOW_OVERSCAN, tableColumnWidth, tablePinColOffsets, tablePinCount } from './table-window.ts'
import { loadTags } from './tag-catalog.ts'
import { TREE_HAS_KIDS, listTreeChildren } from './tree-list.ts'
import { cellFieldWritable } from './use-browser-cell-selection.ts'
import { getBlockPrefetcher, withManualOrderSorts } from './use-browser-list-loader.ts'
import { loadCollapsedGroups } from './view-storage.ts'
import type { TablePaintNode } from './windowed-table.tsx'

export interface UseBrowserTableModelOptions {
  collectionPath: string
  dataPath: string
  activeViewId: string | null
  routeViewId?: string
  detailId: string | null
  sheet: boolean
  hasExternalViews: boolean
  sheetPack?: CollectionSchemaPack
  chrome?: CollectionChrome
  customView?: CollectionViewType
  stat: StatResult | null
  items: DbRecord[]
  total: number
  page: number
  pageSize: number
  fetchQuery: string
  query: string
  sortField: string
  sortDir: 'asc' | 'desc'
  sorts: SortRule[]
  filterTree: FilterGroup
  lockedFilterKeys: string[]
  columnKeys: string[]
  columnWidths: Record<string, number>
  columnSummaries: Record<string, ColumnSummaryOp>
  columnViews: Record<string, ColumnViewConfig>
  showRowNumbers: boolean
  freezeTitle: boolean
  freezeUntil: string
  groupBy: string
  groupConfig: GroupConfig | undefined
  groupBuckets: GroupBucket[]
  groupPages: Record<string, number>
  showTree: boolean
  collapsed: Record<string, boolean>
  collapsedGroups: Record<string, boolean>
  treeKidsByParent: Record<string, DbRecord[]>
  pickedIds: string[]
  tagCatalog: CollectionSchemaPack[]
  tableRef: RefObject<HTMLTableElement | null>
  itemsRef: RefObject<DbRecord[]>
  schemaRef: RefObject<CollectionSchema | undefined>
  viewsRef: RefObject<SavedView[]>
  activeViewIdRef: RefObject<string | null>
  prevSchemaDefaultSig: RefObject<string>
  queryFiltersRef: RefObject<Record<string, unknown> | undefined>
  groupByRef: RefObject<string>
  groupBucketsRef: RefObject<GroupBucket[]>
  tagCatalogRef: RefObject<CollectionSchemaPack[]>
  treeKidsByParentRef: RefObject<Record<string, DbRecord[]>>
  treeKidsInflight: RefObject<Set<string>>
  confirmedCreates: RefObject<Set<string>>
  loadTreeKidsRef: RefObject<(parentId: string, force?: boolean) => Promise<void>>
  cellPickRef: RefObject<TableCellCursor | null>
  cellRangeRef: RefObject<{ anchor: TableCellCursor; focus: TableCellCursor } | null>
  cellRangeSetRef: RefObject<Set<string>>
  setColumnKeys: Dispatch<SetStateAction<string[]>>
  setColumnWidths: Dispatch<SetStateAction<Record<string, number>>>
  setResizingCol: Dispatch<SetStateAction<string | null>>
  setSortField: Dispatch<SetStateAction<string>>
  setSortDir: Dispatch<SetStateAction<'asc' | 'desc'>>
  setTreeKidsByParent: Dispatch<SetStateAction<Record<string, DbRecord[]>>>
  setCollapsedGroups: Dispatch<SetStateAction<Record<string, boolean>>>
  setGroupFillKeys: Dispatch<SetStateAction<string[]>>
  patchActiveViewRef: RefObject<(patch: Partial<SavedView>) => void>
}

function deriveSchemaColumnsMeta(params: {
  collectionPath: string
  chrome?: CollectionChrome
  stat: StatResult | null
  lockedFilterKeys: string[]
  groupBy: string
  tagCatalog: CollectionSchemaPack[]
}) {
  const { collectionPath, chrome, stat, lockedFilterKeys, groupBy, tagCatalog } = params
  const schema = stat?.schema
  const bodyKey = contentFieldKey(schema)
  const entries = fieldEntries(schema)
  const rowActionColumn = hasRowActionColumn(collectionPath, schema)

  const bulkFields = entries.filter(({ key, field }) => {
    if (!field.writable || field.computed) return false
    if (key === 'id' || key === 'createdAt' || key === 'updatedAt' || key === 'createdBy' || key === 'updatedBy') {
      return false
    }
    const kind = resolveFieldType(field)
    return kind !== 'file' && kind !== 'action' && kind !== 'image' && kind !== 'attachment' && kind !== 'tag'
  })

  const allColumns = [
    ...entries.filter(
      (item) => isListColumn(item.key) && item.key !== bodyKey && resolveFieldType(item.field) !== 'file',
    ),
    ...(rowActionColumn
      ? [{ key: 'actions', kind: 'action' as const, field: { type: 'action' as const, label: fsSharedT('builtinField.actions') } }]
      : []),
    ...flattenTagColumns(tagCatalog),
  ]
  const allColumnKeys = allColumns.map((item) => item.key)
  const schemaDefaultKeys = pinActionColumn(
    schema,
    defaultColumnKeys(
      schema,
      allColumnKeys.filter((key) => key !== 'actions'),
    ),
    rowActionColumn,
  )
  const schemaDefaultSig = schemaDefaultKeys.join('\0')
  const compositeCellKeys = new Set<string>()
  if (chrome?.cells) for (const key of Object.keys(chrome.cells)) compositeCellKeys.add(key)

  const groupFields = groupableFields(schema, tagCatalog)
  const activeGroup = groupField(schema, groupBy, tagCatalog)
  const grouping = Boolean(activeGroup)
  const filterFields = [
    ...entries,
    ...flattenTagColumns(tagCatalog).map((item) => ({
      key: item.key,
      kind: item.kind,
      field: { ...item.field, label: tagColumnTitle(item) },
    })),
  ].filter(
    (item) =>
      item.key !== bodyKey &&
      resolveFieldType(item.field) !== 'file' &&
      item.key !== 'shareScope' &&
      !lockedFilterKeys.includes(item.key),
  )
  const sortFields = filterFields.filter((item) => item.field.sortable !== false)

  return {
    schema,
    bodyKey,
    entries,
    rowActionColumn,
    bulkFields,
    allColumns,
    allColumnKeys,
    schemaDefaultKeys,
    schemaDefaultSig,
    compositeCellKeys,
    groupFields,
    activeGroup,
    grouping,
    filterFields,
    sortFields,
  }
}

function deriveViewColumnsMeta(params: {
  schemaMeta: ReturnType<typeof deriveSchemaColumnsMeta>
  sheet: boolean
  hasExternalViews: boolean
  sheetPack?: CollectionSchemaPack
  chrome?: CollectionChrome
  customView?: CollectionViewType
  sorts: SortRule[]
  filterTree: FilterGroup
  columnKeys: string[]
  showRowNumbers: boolean
  groupBy: string
  tagCatalog: CollectionSchemaPack[]
}) {
  const {
    schemaMeta,
    sheet,
    hasExternalViews,
    sheetPack,
    chrome,
    customView,
    sorts,
    filterTree,
    columnKeys,
    showRowNumbers,
    groupBy,
    tagCatalog,
  } = params
  const { schema, rowActionColumn, allColumns, allColumnKeys, schemaDefaultKeys } = schemaMeta

  let listColumns: string[] | undefined
  if (!customView) {
    const cellKeys = chrome?.cells ? Object.keys(chrome.cells) : []
    const fieldKeys = schema
      ? Object.keys(schema.fields).filter(
          (key) => isListColumn(key) && resolveFieldType(schema.fields[key]!) !== 'file',
        )
      : []
    const tagKeys = flattenTagColumns(tagCatalog).map((item) => item.key)
    const allowed = new Set([...fieldKeys, ...tagKeys, ...cellKeys])
    const requested = [
      ...(columnKeys.length
        ? columnKeys
        : schema
          ? defaultColumnKeys(schema, [...allowed])
          : LIST_SEED_COLUMNS),
      ...cellKeys,
    ]
    const visibleCols = requested.filter(
      (key) =>
        key !== 'actions' &&
        (!schema ||
          allowed.has(key) ||
          Boolean(parseTagFlatColumnKey(key)) ||
          key === 'shareScope' ||
          key === 'shareRole' ||
          cellKeys.includes(key)),
    )
    const cols = visibleCols.length
      ? visibleCols
      : [...(columnKeys.filter((k) => k !== 'actions').length ? columnKeys.filter((k) => k !== 'actions') : ['title']), ...cellKeys]
    if (cols.length) {
      const queryKeys = [...collectQueryFields(sorts, filterTree, schema?.labelField ?? 'title')]
      listColumns = listProjectionKeys({ schema, columns: [...cols, ...queryKeys], groupBy })
    }
  }
  const listColumnsKey = listColumns?.join('\0') ?? ''

  const requestedCols = columnKeys.length
    ? columnKeys
    : sheet && !hasExternalViews
      ? collectSheetColumns(sheetPack)
      : schemaDefaultKeys
  const order = normalizeVisibleColumns(
    schema,
    requestedCols.filter((key) => retainSavedColumn(key, schema, allColumnKeys)),
    rowActionColumn,
  )
  const columns = order
    .map((key) => {
      const hit = allColumns.find((item) => item.key === key)
      if (hit) return hit
      if (key === 'actions') {
        return { key, kind: 'action' as const, field: { type: 'action' as const, label: fsSharedT('builtinField.actions') } }
      }
      if (key === 'shareScope') {
        return { key, kind: 'select' as const, field: { type: 'select' as const, label: fsSharedT('builtinField.shareScope') } }
      }
      if (key === 'shareRole') {
        return { key, kind: 'select' as const, field: { type: 'select' as const, label: fsSharedT('builtinField.shareRole') } }
      }
      const tag = parseTagFlatColumnKey(key)
      if (tag) {
        const pack = tagCatalog.find((entry) => entry.id === tag.packId)
        return {
          key,
          kind: 'select' as const,
          field: { type: 'select' as const, label: tag.fieldKey },
          packId: tag.packId,
          packLabel: pack?.label,
        }
      }
      return null
    })
    .filter(Boolean) as typeof allColumns

  const tableColumns = showRowNumbers
    ? ([
        { key: '__rowNumber', kind: 'number' as const, field: { type: 'number' as const, label: '#' } },
        ...columns,
      ] as typeof columns)
    : columns
  const columnsByKey = new Map(tableColumns.map((item) => [item.key, item]))

  return {
    listColumns,
    listColumnsKey,
    columns,
    tableColumns,
    columnsByKey,
  }
}

/**
 * 无头表格模型控制器：
 * 统一派生列集合、分组桶、树展开/子行加载、TablePaintNode 扁平列表、选区模型、
 * 固定列偏移、列宽拖拽、折叠 FLIP 动画与分组按需补页。
 */
const EMPTY_AGENT_STATUSES: ReadonlyMap<string, AgentStatusSnapshot> = new Map()
const noopUnsubscribe = () => {}

export function overlayLiveAgentActivityOnRows(
  rows: DbRecord[],
  statuses: ReadonlyMap<string, Pick<AgentStatusSnapshot, 'state'>>,
): DbRecord[] {
  if (!rows.length || !statuses.size) return rows
  let changed = false
  const next = rows.map((row) => {
    const agentId = String(row.sourceId || row.id || '')
    const live = agentId ? statuses.get(agentId) : undefined
    if (!live || row.activityState === live.state) return row
    changed = true
    return { ...row, activityState: live.state }
  })
  return changed ? next : rows
}

export function overlayLiveAgentActivityOnBuckets(
  buckets: GroupBucket[],
  groupBy: string,
  field: FieldSpec | undefined,
  statuses: ReadonlyMap<string, Pick<AgentStatusSnapshot, 'state'>>,
  locale: Locale,
): GroupBucket[] {
  if (!buckets.length || !statuses.size) return buckets
  if (groupBy !== 'activityState') {
    let changed = false
    const next = buckets.map((bucket) => {
      const nextRows = overlayLiveAgentActivityOnRows(bucket.rows, statuses)
      if (nextRows === bucket.rows) return bucket
      changed = true
      return { ...bucket, rows: nextRows }
    })
    return changed ? next : buckets
  }

  let movedAny = false
  const movedByTarget = new Map<string, DbRecord[]>()
  const nextBuckets = buckets.map((bucket) => {
    let kept: DbRecord[] | null = null
    let movedOut = 0
    for (let i = 0; i < bucket.rows.length; i += 1) {
      const row = bucket.rows[i]!
      const agentId = String(row.sourceId || row.id || '')
      const live = agentId ? statuses.get(agentId) : undefined
      if (!live) {
        if (kept) kept.push(row)
        continue
      }
      if (live.state === bucket.key) {
        const patched = row.activityState === live.state ? row : { ...row, activityState: live.state }
        if (patched !== row && !kept) kept = bucket.rows.slice(0, i)
        if (kept) kept.push(patched)
        continue
      }
      if (!kept) kept = bucket.rows.slice(0, i)
      movedAny = true
      movedOut += 1
      const targetList = movedByTarget.get(live.state) ?? []
      targetList.push(row.activityState === live.state ? row : { ...row, activityState: live.state })
      movedByTarget.set(live.state, targetList)
    }
    if (!kept) return bucket
    const nextTotal =
      typeof bucket.total === 'number' ? Math.max(kept.length, bucket.total - movedOut) : undefined
    return {
      ...bucket,
      rows: kept,
      ...(nextTotal !== undefined ? { total: nextTotal } : {}),
    }
  })

  if (!movedAny) {
    let patchedAny = false
    for (let i = 0; i < nextBuckets.length; i += 1) {
      if (nextBuckets[i] !== buckets[i]) {
        patchedAny = true
        break
      }
    }
    return patchedAny ? nextBuckets : buckets
  }

  const byKey = new Map(nextBuckets.map((bucket) => [bucket.key, bucket]))
  for (const [targetKey, incoming] of movedByTarget) {
    const existing = byKey.get(targetKey)
    if (existing) {
      const mergedRows = [...incoming, ...existing.rows]
      const nextTotal =
        typeof existing.total === 'number' ? Math.max(mergedRows.length, existing.total + incoming.length) : undefined
      byKey.set(targetKey, {
        ...existing,
        rows: mergedRows,
        ...(nextTotal !== undefined ? { total: nextTotal } : {}),
      })
    } else {
      byKey.set(targetKey, {
        key: targetKey,
        label: enumDisplayLabel(field, targetKey, locale),
        rows: incoming,
        total: incoming.length,
      })
    }
  }

  const ordered: GroupBucket[] = []
  for (const state of AGENT_ACTIVITY_STATE_ORDER) {
    const hit = byKey.get(state)
    if (hit) {
      ordered.push(hit)
      byKey.delete(state)
    }
  }
  const rest = [...byKey.values()].sort(
    (a, b) => agentActivityStateRank(a.key) - agentActivityStateRank(b.key),
  )
  return [...ordered, ...rest]
}

export function localizeSelectGroupBuckets(
  buckets: GroupBucket[],
  schema: CollectionSchema | undefined,
  groupBy: string,
  packs: CollectionSchemaPack[],
  locale: Locale,
): GroupBucket[] {
  if (!buckets.length || !groupBy || groupBy === 'shareScope' || groupBy === 'table' || groupBy === 'tablePath') {
    return buckets
  }
  const field = resolveGroupField(schema, groupBy, packs)?.field
  if (!field?.enum?.length) return buckets
  const kind = resolveFieldType(field)
  if (kind !== 'select' && kind !== 'multi-select') return buckets
  let changed = false
  const next = buckets.map((bucket) => {
    if (!bucket.key) return bucket
    const localized = enumDisplayLabel(field, bucket.key, locale)
    if (localized === bucket.label) return bucket
    changed = true
    return { ...bucket, label: localized }
  })
  return changed ? next : buckets
}

export function useBrowserTableModel(opts: UseBrowserTableModelOptions) {
  const locale = useLocale()
  const {
    collectionPath,
    dataPath,
    activeViewId,
    routeViewId,
    detailId,
    sheet,
    hasExternalViews,
    sheetPack,
    chrome,
    customView,
    stat,
    items,
    total,
    page,
    pageSize,
    fetchQuery,
    query,
    sortField,
    sortDir,
    sorts,
    filterTree,
    lockedFilterKeys,
    columnKeys,
    columnWidths,
    columnSummaries,
    columnViews,
    showRowNumbers,
    freezeTitle,
    freezeUntil,
    groupBy,
    groupConfig,
    groupBuckets,
    groupPages,
    showTree,
    collapsed,
    collapsedGroups,
    treeKidsByParent,
    pickedIds,
    tagCatalog,
    tableRef,
    itemsRef,
    schemaRef,
    viewsRef,
    activeViewIdRef,
    prevSchemaDefaultSig,
    queryFiltersRef,
    groupByRef,
    groupBucketsRef,
    tagCatalogRef,
    treeKidsByParentRef,
    treeKidsInflight,
    confirmedCreates,
    loadTreeKidsRef,
    cellPickRef,
    cellRangeRef,
    cellRangeSetRef,
    setColumnKeys,
    setColumnWidths,
    setResizingCol,
    setSortField,
    setSortDir,
    setTreeKidsByParent,
    setCollapsedGroups,
    setGroupFillKeys,
    patchActiveViewRef,
  } = opts

  const schemaMeta = useMemo(
    () =>
      deriveSchemaColumnsMeta({
        collectionPath,
        chrome,
        stat,
        lockedFilterKeys,
        groupBy,
        tagCatalog,
      }),
    [chrome, collectionPath, groupBy, lockedFilterKeys, stat, tagCatalog],
  )
  const viewMeta = useMemo(
    () =>
      deriveViewColumnsMeta({
        schemaMeta,
        sheet,
        hasExternalViews,
        sheetPack,
        chrome,
        customView,
        sorts,
        filterTree,
        columnKeys,
        showRowNumbers,
        groupBy,
        tagCatalog,
      }),
    [
      chrome,
      columnKeys,
      customView,
      filterTree,
      groupBy,
      hasExternalViews,
      schemaMeta,
      sheet,
      sheetPack,
      showRowNumbers,
      sorts,
      tagCatalog,
    ],
  )
  const {
    schema,
    bodyKey,
    entries,
    rowActionColumn,
    bulkFields,
    allColumns,
    allColumnKeys,
    schemaDefaultKeys,
    schemaDefaultSig,
    compositeCellKeys,
    groupFields,
    activeGroup,
    grouping,
    filterFields,
    sortFields,
  } = schemaMeta
  const { listColumns, listColumnsKey, columns, tableColumns, columnsByKey } = viewMeta

  const tableFoldFlipRef = useRef<Map<string, number> | null>(null)
  function captureTableFoldSnapshot() {
    tableFoldFlipRef.current = captureFoldSnapshot(tableRef.current?.tBodies[0]?.rows)
  }
  useLayoutEffect(() => {
    const prev = tableFoldFlipRef.current
    if (!prev) return
    tableFoldFlipRef.current = null
    playTableFoldFlip(tableRef.current?.tBodies[0]?.rows, prev)
  }, [collapsedGroups, collapsed, tableRef])
  useEffect(() => {
    setCollapsedGroups(loadCollapsedGroups(collectionPath, activeViewId ?? routeViewId ?? '', groupBy))
  }, [activeViewId, collectionPath, groupBy, routeViewId, setCollapsedGroups])

  const filterValueOptions = useCallback(
    (item: { kind: FieldType; key: string; field: FieldSpec }) => {
      return filterFieldValueOptions(itemsRef.current, item.key, item.field, loadTags())
    },
    [itemsRef],
  )

  function startColResize(event: ReactPointerEvent<HTMLSpanElement>, colKey: string) {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const handle = event.currentTarget
    const sourceTable = handle.closest('table')
    const mainTable = tableRef.current ?? sourceTable
    if (!mainTable) return
    const heads = Array.from(
      (sourceTable ?? mainTable).querySelectorAll<HTMLElement>('thead th[data-col-key]:not(.fsdb-rownum-th)'),
    )
    const startX = event.clientX
    const snapshot: Record<string, number> = {}
    for (const th of heads) {
      const key = th.dataset.colKey
      if (!key || key === '__rowNumber') continue
      snapshot[key] = Math.round(th.getBoundingClientRect().width || 120)
    }
    for (const col of columns) {
      if (snapshot[col.key] == null) {
        snapshot[col.key] = tableColumnWidth(col.key, columnWidths[col.key], col.key === schema?.labelField)
      }
    }
    const pointerId = event.pointerId
    void loadTableColResize().then(({ startTableColumnResize }) => {
      startTableColumnResize({
        handle,
        table: mainTable,
        pinnedTable: sourceTable && sourceTable !== mainTable ? sourceTable : null,
        colKey,
        startX,
        pointerId,
        snapshot,
        isPinnedFirst: colKey === schema?.labelField,
        minWidth: COL_WIDTH_MIN,
        maxWidth: COL_WIDTH_MAX,
        onStart: () => setResizingCol(colKey),
        onCommit: (nextWidths) => {
          setColumnWidths(nextWidths)
          setResizingCol(null)
          if ((!sheet || hasExternalViews) && activeViewIdRef.current) {
            patchActiveViewRef.current({ columnWidths: nextWidths })
          }
        },
      })
    })
  }

  useEffect(() => {
    if (!sheet || hasExternalViews) return
    const defaults = pinActionColumn(schema, collectSheetColumns(sheetPack), rowActionColumn)
    setColumnKeys((prev) => {
      const packKeys = defaults.filter((key) => key !== 'title' && key !== 'actions' && key !== 'table')
      const base = prev.length ? prev : defaults
      const added = packKeys.filter((key) => !base.includes(key))
      const next = normalizeVisibleColumns(schema, [...base, ...added], rowActionColumn)
      if (next.length === prev.length && next.every((key, index) => key === prev[index])) return prev
      return next
    })
  }, [hasExternalViews, rowActionColumn, schema, setColumnKeys, sheet, sheetPack])

  useEffect(() => {
    if (sheet && !hasExternalViews) return
    if (!schemaDefaultKeys.length) return
    const prevDefaults = prevSchemaDefaultSig.current ? prevSchemaDefaultSig.current.split('\0').filter(Boolean) : []
    assignRef(prevSchemaDefaultSig, schemaDefaultSig)
    const saved = viewsRef.current.find((view) => view.id === activeViewIdRef.current)?.columns ?? []
    setColumnKeys((prev) => {
      const source = prev.length ? prev : saved
      const grown =
        prev.length && prevDefaults.length ? schemaDefaultKeys.filter((key) => !prevDefaults.includes(key)) : []
      const kept = normalizeVisibleColumns(
        schema,
        [
          ...source.filter((key) => retainSavedColumn(key, schema, allColumnKeys)),
          ...grown.filter((key) => retainSavedColumn(key, schema, allColumnKeys) && !source.includes(key)),
        ],
        rowActionColumn,
      )
      if (source.length) {
        if (!kept.length) return prev.length ? prev : normalizeVisibleColumns(schema, source, rowActionColumn)
        if (kept.length === prev.length && kept.every((key, index) => key === prev[index])) return prev
        return kept
      }
      if (
        schemaDefaultKeys.length === prev.length &&
        schemaDefaultKeys.every((key, index) => key === prev[index])
      ) {
        return prev
      }
      return schemaDefaultKeys
    })
  }, [
    activeViewIdRef,
    allColumnKeys,
    hasExternalViews,
    prevSchemaDefaultSig,
    rowActionColumn,
    schema,
    schemaDefaultKeys,
    schemaDefaultSig,
    setColumnKeys,
    sheet,
    viewsRef,
  ])

  useEffect(() => {
    if (!schema || sortFields.some((item) => item.key === sortField)) return
    const fallback =
      sortFields.find((item) => item.key === 'updatedAt') ??
      sortFields.find((item) => item.key === 'title') ??
      sortFields[0]
    if (fallback) {
      setSortField(fallback.key)
      setSortDir(fallback.key === 'updatedAt' ? 'desc' : 'asc')
    }
  }, [schema, setSortDir, setSortField, sortField, sortFields])

  const isAgentsCollection = normalizeCollectionPath(collectionPath) === AGENTS_COLLECTION_PATH
  const subscribeAgents = useCallback(
    (cb: () => void) => (isAgentsCollection ? subscribeAgentStatuses(cb) : noopUnsubscribe),
    [isAgentsCollection],
  )
  const getAgentsSnap = useCallback(
    () => (isAgentsCollection ? getAgentStatusesSnapshot() : EMPTY_AGENT_STATUSES),
    [isAgentsCollection],
  )
  const liveAgentStatuses = useSyncExternalStore(
    subscribeAgents,
    getAgentsSnap,
    () => EMPTY_AGENT_STATUSES,
  )

  const visible = useMemo(
    () => (isAgentsCollection ? overlayLiveAgentActivityOnRows(items, liveAgentStatuses) : items),
    [isAgentsCollection, items, liveAgentStatuses],
  )

  const rawGrouped = useMemo(() => {
    if (!grouping) return groupRecords(visible, schema, groupBy, tagCatalog)
    if (groupBuckets.length) {
      const localized = localizeSelectGroupBuckets(groupBuckets, schema, groupBy, tagCatalog, locale)
      if (!isAgentsCollection) return localized
      const field = resolveGroupField(schema, groupBy, tagCatalog)?.field
      return overlayLiveAgentActivityOnBuckets(localized, groupBy, field, liveAgentStatuses, locale)
    }
    // 分享列是计算属性。用行上的 shareScope 再分组，会把「分享出去的私人记录」先画进共享，等 $scope 组桶到了再跳。
    if (groupBy === 'shareScope') return []
    return groupRecords(visible, schema, groupBy, tagCatalog)
  }, [tagCatalog, groupBuckets, groupBy, grouping, isAgentsCollection, liveAgentStatuses, locale, schema, visible])

  const panelGroups = useMemo(
    () => (grouping ? applyGroupConfig(rawGrouped, groupConfig, { includeHidden: true }) : []),
    [groupConfig, grouping, rawGrouped],
  )
  const grouped = useMemo(
    () => (grouping ? applyGroupConfig(rawGrouped, groupConfig) : rawGrouped),
    [groupConfig, grouping, rawGrouped],
  )
  const parentKey = useMemo(() => parentFieldKey(schema, items), [items, schema])
  const treeOn = Boolean(parentKey) && showTree && dataPath !== DATA_COLLECTION_PATH

  const flattenRows = useCallback(
    (rows: DbRecord[]) => {
      if (!parentKey || !treeOn) return rows.map((row) => ({ row, depth: 0, hasKids: false, kidCount: 0 }))
      return flattenTree(rowsWithTreeKids(rows, treeKidsByParent), parentKey, collapsed).map((item) => {
        const loaded = treeKidsByParent[item.row.id] ?? treeKidsByParent[String(item.row.sourceId ?? '')]
        const hasKids = loaded ? loaded.length > 0 : Boolean(item.row[TREE_HAS_KIDS]) || item.hasKids
        return {
          ...item,
          hasKids,
          kidCount: loaded ? loaded.length : item.kidCount,
        }
      })
    },
    [collapsed, parentKey, treeKidsByParent, treeOn],
  )

  const loadTreeKids = async (parentId: string, force = false) => {
    const key = String(parentId ?? '').trim()
    const field = String(parentKey ?? '').trim()
    if (!key || !field || !treeOn) return
    if (
      (!force && Object.prototype.hasOwnProperty.call(treeKidsByParentRef.current, key)) ||
      treeKidsInflight.current.has(key)
    ) {
      return
    }
    treeKidsInflight.current.add(key)
    await runAsyncFinally(
      async () => {
        let childBaseFilters: Record<string, unknown> | undefined = queryFiltersRef.current
        const activeGroupBy = groupByRef.current
        if (activeGroupBy) {
          const ownerBucket = groupBucketsRef.current.find((bucket) =>
            rowsWithTreeKids(bucket.rows, treeKidsByParentRef.current).some(
              (row) => String(row.id) === key || String(row.sourceId ?? '') === key,
            ),
          )
          if (ownerBucket) {
            const merged = mergeListFilters(
              childBaseFilters ?? {},
              groupListFilter(activeGroupBy, ownerBucket.key, schemaRef.current, tagCatalogRef.current),
            )
            childBaseFilters = merged ?? undefined
          }
        }
        const kidSorts = withManualOrderSorts(sorts, schemaRef.current?.labelField ?? 'title')
        const listed = await listTreeChildren({
          path: dataPath,
          parentKey: field,
          parentId: key,
          query: fetchQuery,
          sortField: kidSorts[0]?.field ?? sortField,
          sortDir: kidSorts[0]?.dir ?? sortDir,
          sorts: kidSorts,
          filters: childBaseFilters,
          columns: listColumns,
          list: (input) => listCollection({ ...input, fresh: true }),
        })
        setTreeKidsByParent((prev) => {
          const incoming = listed.items
          if (!force && Object.prototype.hasOwnProperty.call(prev, key)) return prev
          const incomingIds = new Set(incoming.map((row) => String(row.id)))
          const kept = (prev[key] ?? []).filter(
            (row) => confirmedCreates.current.has(String(row.id)) && !incomingIds.has(String(row.id)),
          )
          return { ...prev, [key]: kept.length ? [...kept, ...incoming] : incoming }
        })
      },
      () => {
        treeKidsInflight.current.delete(key)
      },
    )
  }

  useLayoutEffect(() => {
    assignRef(loadTreeKidsRef, loadTreeKids)
  }, [loadTreeKids, loadTreeKidsRef])

  const summaryConfigStamp = useMemo(() => JSON.stringify(columnSummaries), [columnSummaries])
  const hasAnyActiveSummary = useMemo(
    () =>
      columns.some((col) => {
        if (col.key === 'actions') return false
        const op = columnSummaries[col.key]
        return Boolean(op && op !== 'none')
      }),
    [columnSummaries, columns],
  )

  const paintModel = useMemo(() => {
    const nodes: TablePaintNode[] = []
    const rowIds: string[] = []
    const rowKeys: string[] = []
    if (grouping) {
      if (!grouped.length) {
        nodes.push({ kind: 'empty', key: 'empty' })
        return { nodes, rowIds, rowKeys }
      }
      for (const group of grouped) {
        const groupKey = group.key || 'unset'
        const count = group.total ?? group.rows.length
        const folded = Boolean(collapsedGroups[groupKey])
        nodes.push({
          kind: 'group-head',
          key: `gh:${groupKey}`,
          groupKey,
          label: group.label,
          count,
          folded,
        })
        if (folded) continue
        const pages = Math.max(1, Math.ceil(count / pageSize))
        const pageIndex = Math.min(groupPages[groupKey] ?? 0, pages - 1)
        const paged =
          group.total != null ? group.rows : group.rows.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize)
        const keyPrefix = `${group.key}:`
        if (!parentKey || !treeOn) {
          for (let idx = 0; idx < paged.length; idx += 1) {
            const row = paged[idx]!
            const nodeKey = `${groupKey}:${row.id}`
            nodes.push({
              kind: 'row',
              key: nodeKey,
              keyPrefix,
              row,
              depth: 0,
              hasKids: false,
              kidCount: 0,
              rowNumber: pageIndex * pageSize + idx + 1,
              fold: true,
              treeOn: false,
            })
            if (row.id) {
              rowIds.push(row.id)
              rowKeys.push(nodeKey)
            }
          }
          if (paged.length && hasAnyActiveSummary) {
            nodes.push({
              kind: 'summary',
              key: `gs:${groupKey}`,
              rows: paged,
              stamp: `${summaryConfigStamp}\0v${arrayVersionToken(paged)}\0${count}`,
              partial: count > paged.length,
            })
          }
        } else {
          const listed = flattenRows(paged)
          for (let idx = 0; idx < listed.length; idx += 1) {
            const item = listed[idx]!
            const nodeKey = `${groupKey}:${item.row.id}`
            nodes.push({
              kind: 'row',
              key: nodeKey,
              keyPrefix,
              row: item.row,
              depth: item.depth,
              hasKids: item.hasKids,
              kidCount: item.kidCount,
              rowNumber: pageIndex * pageSize + idx + 1,
              fold: collapsed[item.row.id] !== false,
              treeOn,
            })
            if (item.row.id) {
              rowIds.push(item.row.id)
              rowKeys.push(nodeKey)
            }
          }
          if (listed.length && hasAnyActiveSummary) {
            const groupRows = listed.map((item) => item.row)
            nodes.push({
              kind: 'summary',
              key: `gs:${groupKey}`,
              rows: groupRows,
              stamp: `${summaryConfigStamp}\0v${arrayVersionToken(paged)}\0${listed.length}\0${count}`,
              partial: count > paged.length,
            })
          }
        }
        if (count > pageSize) {
          nodes.push({
            kind: 'group-pager',
            key: `gp:${groupKey}`,
            groupKey,
            count,
            pageIndex,
            pageSize,
          })
        }
      }
      return { nodes, rowIds, rowKeys }
    }

    if (!visible.length) {
      nodes.push({ kind: 'empty', key: 'empty' })
      return { nodes, rowIds, rowKeys }
    }
    const baseRowNumber = page * pageSize
    if (!parentKey || !treeOn) {
      for (let idx = 0; idx < visible.length; idx += 1) {
        const row = visible[idx]!
        nodes.push({
          kind: 'row',
          key: row.id,
          keyPrefix: '',
          row,
          depth: 0,
          hasKids: false,
          kidCount: 0,
          rowNumber: baseRowNumber + idx + 1,
          fold: true,
          treeOn: false,
        })
        if (row.id) {
          rowIds.push(row.id)
          rowKeys.push(row.id)
        }
      }
      if (hasAnyActiveSummary) {
        nodes.push({
          kind: 'summary',
          key: 'summary:all',
          rows: visible,
          stamp: `${summaryConfigStamp}\0v${arrayVersionToken(visible)}\0${total}`,
          partial: total > visible.length,
        })
      }
      return { nodes, rowIds, rowKeys }
    }

    const listed = flattenRows(visible)
    if (!listed.length) {
      nodes.push({ kind: 'empty', key: 'empty' })
      return { nodes, rowIds, rowKeys }
    }
    for (let idx = 0; idx < listed.length; idx += 1) {
      const item = listed[idx]!
      nodes.push({
        kind: 'row',
        key: item.row.id,
        keyPrefix: '',
        row: item.row,
        depth: item.depth,
        hasKids: item.hasKids,
        kidCount: item.kidCount,
        rowNumber: baseRowNumber + idx + 1,
        fold: collapsed[item.row.id] !== false,
        treeOn,
      })
      if (item.row.id) {
        rowIds.push(item.row.id)
        rowKeys.push(item.row.id)
      }
    }
    if (hasAnyActiveSummary) {
      const allRows = listed.map((item) => item.row)
      nodes.push({
        kind: 'summary',
        key: 'summary:all',
        rows: allRows,
        stamp: `${summaryConfigStamp}\0v${arrayVersionToken(visible)}\0${listed.length}\0${total}`,
        partial: total > visible.length,
      })
    }
    return { nodes, rowIds, rowKeys }
  }, [
    collapsed,
    collapsedGroups,
    flattenRows,
    groupPages,
    grouped,
    grouping,
    hasAnyActiveSummary,
    page,
    pageSize,
    parentKey,
    summaryConfigStamp,
    total,
    treeOn,
    visible,
  ])

  const tablePaintNodes = paintModel.nodes
  const pickableIds = useMemo(() => {
    if (!grouping) return paintModel.rowIds
    const rows = grouped.flatMap((group) => group.rows)
    if (!parentKey || !treeOn) return rows.map((row) => row.id)
    return flattenRows(rows).map((item) => item.row.id)
  }, [flattenRows, grouped, grouping, paintModel.rowIds, parentKey, treeOn])

  const selectionModel = useMemo<TableSelectionModel>(
    () => ({
      rowIds: paintModel.rowIds,
      rowKeys: paintModel.rowKeys,
      keys: tableNavKeys(columns),
      writable: new Set(columns.filter((col) => cellFieldWritable(col.field)).map((col) => col.key)),
    }),
    [paintModel.rowIds, paintModel.rowKeys, columns],
  )
  const selectionModelRef = useRef(selectionModel)
  const liveSelectionRef = useRef<LiveTableCellSelection | null>(null)
  useLayoutEffect(() => {
    selectionModelRef.current = selectionModel
    if (!liveSelectionRef.current) {
      liveSelectionRef.current = new LiveTableCellSelection(() => selectionModelRef.current, {
        focus: cellPickRef,
        range: cellRangeRef,
        members: cellRangeSetRef,
      })
    }
  })

  const effectiveFreezeUntil = freezeUntil || (freezeTitle ? (schema?.labelField ?? 'title') : '')
  const columnPinCount = tablePinCount(
    tableColumns.map((col) => col.key),
    schema?.labelField,
    freezeTitle,
    freezeUntil,
  )
  const pinOffsets = useMemo(
    () => tablePinColOffsets(tableColumns.map((col) => col.key), columnWidths, columnPinCount, schema?.labelField),
    [columnPinCount, columnWidths, tableColumns, schema?.labelField],
  )
  const pinStamp = useMemo(
    () => [...(pinOffsets?.entries() ?? [])].map(([k, v]) => `${k}:${v.left}:${v.isEdge ? 1 : 0}`).join(','),
    [pinOffsets],
  )
  const tableResetKey = `${activeViewId ?? ''}\0${collectionPath}\0${groupBy}\0${page}\0${pageSize}\0${query}`
  const tagViewsStamp = useMemo(
    () =>
      tagCatalog
        .flatMap((pack) =>
          pack.fields.flatMap((field) =>
            field.views?.length ? [`${pack.id}:${field.key}:${JSON.stringify(field.views)}`] : [],
          ),
        )
        .join('\0'),
    [tagCatalog],
  )
  const columnViewsStamp = useMemo(
    () => `${JSON.stringify(columnViews)}\0${tagViewsStamp}\0${pinStamp}`,
    [columnViews, tagViewsStamp, pinStamp],
  )

  const onVisibleRange = useCallback(
    (start: number, end: number) => {
      if (!grouping) {
        if (visible.length > 0 && end >= visible.length - TABLE_WINDOW_OVERSCAN && (page + 1) * pageSize < total) {
          getBlockPrefetcher(itemsRef)?.(page + 1)
        }
        return
      }
      const until = Math.min(tablePaintNodes.length, end + TABLE_WINDOW_OVERSCAN)
      const needed = new Set<string>()
      for (let i = start; i < until; i += 1) {
        const node = tablePaintNodes[i]
        if (!node) continue
        if (node.kind === 'group-head' || node.kind === 'group-pager') needed.add(node.groupKey)
        else if (node.kind === 'row' && node.keyPrefix) needed.add(node.keyPrefix.replace(/:$/, ''))
      }
      const extra: string[] = []
      for (const key of needed) {
        const group = grouped.find((item) => (item.key || 'unset') === key)
        if (!group) continue
        const groupTotal = group.total ?? group.rows.length
        const pageIndex = Math.max(0, groupPages[key] ?? 0)
        const expected = Math.min(pageSize, Math.max(0, groupTotal - pageIndex * pageSize))
        if (expected > group.rows.length) extra.push(key)
      }
      if (!extra.length) return
      setGroupFillKeys((prev) => {
        let changed = false
        const next = [...prev]
        for (const key of extra) {
          if (next.includes(key)) continue
          next.push(key)
          changed = true
        }
        return changed ? next : prev
      })
    },
    [grouped, grouping, groupPages, itemsRef, page, pageSize, setGroupFillKeys, tablePaintNodes, total, visible.length],
  )

  return {
    schema,
    bodyKey,
    entries,
    rowActionColumn,
    listColumns,
    listColumnsKey,
    bulkFields,
    allColumns,
    allColumnKeys,
    schemaDefaultKeys,
    columns,
    tableColumns,
    columnsByKey,
    compositeCellKeys,
    groupFields,
    activeGroup,
    grouping,
    filterFields,
    sortFields,
    filterValueOptions,
    visible,
    rawGrouped,
    panelGroups,
    grouped,
    parentKey,
    treeOn,
    flattenRows,
    loadTreeKids,
    pickableIds,
    tablePaintNodes,
    selectionModel,
    selectionModelRef,
    liveSelectionRef,
    effectiveFreezeUntil,
    columnPinCount,
    pinOffsets,
    tableResetKey,
    columnViewsStamp,
    onVisibleRange,
    startColResize,
    captureTableFoldSnapshot,
  }
}
