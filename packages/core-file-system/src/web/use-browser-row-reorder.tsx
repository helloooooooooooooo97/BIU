import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from 'react'
import { emitFsdbChange, type CollectionSchema, type DbRecord } from '@biu/type-file-system'
import { sortRecordsBy, type SortRule } from '../query-logic.ts'
import { DATA_COLLECTION_PATH } from './database-path.ts'
import { invalidateListReads, readJson } from './db-client.ts'
import { DndGrip } from './dnd-grip.tsx'
import type { GroupBucket, ViewMode } from './fields.ts'
import { RowCheck } from './browser-row-controls.tsx'
import type { StaticCollectionSource } from './static-collection.ts'
import type { TableEditHistory } from './table-edit-history.ts'
import { assignRef } from './table-ref-helpers.ts'
import type { FlatRowEntry, RowDropTarget } from './table-row-reorder.ts'
import { TREE_HAS_KIDS } from './tree-list.ts'
import type { TableCheckStore, TablePaintNode } from './windowed-table.tsx'

type RowReorderMod = typeof import('./table-row-reorder.ts')
let cachedRowReorderMod: RowReorderMod | null = null
const loadRowReorder = (): Promise<RowReorderMod> =>
  cachedRowReorderMod
    ? Promise.resolve(cachedRowReorderMod)
    : import('./table-row-reorder.ts').then((mod) => {
        cachedRowReorderMod = mod
        return mod
      })

export interface UseBrowserRowReorderOptions {
  dataPath: string
  mode: ViewMode
  hasStaticSource: boolean
  fetchQuery: string
  schema?: CollectionSchema
  sorts: SortRule[]
  withManualOrderSorts: (rules: SortRule[], labelField?: string) => SortRule[]
  isDefaultViewSortRules: (rules: SortRule[], labelField?: string) => boolean
  isManualOrderSortRules: (rules: SortRule[]) => boolean
  treeOn: boolean
  parentKey?: string | null
  grouping: boolean
  grouped: GroupBucket[]
  visible: DbRecord[]
  tablePaintNodes: TablePaintNode[]
  pickableIds: string[]
  pickedIds: string[]
  setPickedIds: Dispatch<SetStateAction<string[]>>
  setItems: Dispatch<SetStateAction<DbRecord[]>>
  setGroupBuckets: Dispatch<SetStateAction<GroupBucket[]>>
  setTreeKidsByParent: Dispatch<SetStateAction<Record<string, DbRecord[]>>>
  setCollapsed: Dispatch<SetStateAction<Record<string, boolean>>>
  setNotice: (msg: string) => void
  reload: (opts?: { force?: boolean; reuseGroups?: boolean }) => Promise<boolean>
  tableWrapRef: RefObject<HTMLDivElement | null>
  checkStackRef: RefObject<HTMLDivElement | null>
  checkHoverRef: RefObject<string | 'head' | null>
  treeKidsByParentRef: RefObject<Record<string, DbRecord[]>>
  loadTreeKidsRef: RefObject<(parentId: string, force?: boolean) => Promise<void>>
  quietUntilRef: RefObject<number>
  tableEditHistoryRef: RefObject<TableEditHistory>
  staticSourceRef?: RefObject<StaticCollectionSource | undefined>
}

/**
 * 无头表格行拖拽排序、树父子重挂与左侧勾选轨外部存储控制器。
 */
export function useBrowserRowReorder(opts: UseBrowserRowReorderOptions) {
  const {
    dataPath,
    mode,
    hasStaticSource,
    fetchQuery,
    schema,
    sorts,
    withManualOrderSorts,
    isDefaultViewSortRules,
    isManualOrderSortRules,
    treeOn,
    parentKey,
    grouping,
    grouped,
    visible,
    tablePaintNodes,
    pickableIds,
    pickedIds,
    setPickedIds,
    setItems,
    setGroupBuckets,
    setTreeKidsByParent,
    setCollapsed,
    setNotice,
    reload,
    tableWrapRef,
    checkStackRef,
    checkHoverRef,
    treeKidsByParentRef,
    loadTreeKidsRef,
    quietUntilRef,
    tableEditHistoryRef,
    staticSourceRef,
  } = opts

  const paintCheckHover = useCallback(
    (next: string | 'head' | null, force = false) => {
      if (!force && checkHoverRef.current === next) return
      const root = checkStackRef.current
      if (root) {
        const key = next == null ? null : String(next)
        for (const el of Array.from(root.querySelectorAll('.fsdb-check-slot'))) {
          el.classList.toggle('is-hover', key != null && el.getAttribute('data-check') === key)
        }
      }
      assignRef(checkHoverRef, next)
    },
    [checkHoverRef, checkStackRef],
  )

  const pickedIdSet = useMemo(() => new Set(pickedIds), [pickedIds])
  const togglePicked = useCallback(
    (ids: string[], on: boolean) => {
      setPickedIds((prev) => {
        if (on) {
          const next = new Set(prev)
          for (const id of ids) next.add(id)
          return [...next]
        }
        const drop = new Set(ids)
        return prev.filter((id) => !drop.has(id))
      })
    },
    [setPickedIds],
  )

  const [hasStaticUpdate, setHasStaticUpdate] = useState(false)
  useLayoutEffect(() => {
    const next = Boolean(staticSourceRef?.current?.mutations?.update)
    setHasStaticUpdate((prev) => (prev === next ? prev : next))
  })

  const labelFieldKey = schema?.labelField ?? 'title'
  const isManualSort = isManualOrderSortRules(sorts)
  const isDefaultViewSort = isDefaultViewSortRules(sorts, labelFieldKey)
  const hasExplicitSort = !isDefaultViewSort && !isManualSort
  const canDragRows =
    mode === 'table' &&
    (!hasStaticSource || hasStaticUpdate) &&
    !fetchQuery &&
    dataPath !== DATA_COLLECTION_PATH &&
    !hasExplicitSort &&
    schema?.records?.update !== false &&
    Boolean(schema?.fields.sortOrder?.writable)
  const canReparentRows = Boolean(
    treeOn &&
      parentKey &&
      schema?.fields[parentKey]?.writable !== false &&
      schema?.records?.update,
  )

  const flatRowEntries = useMemo<FlatRowEntry[]>(() => {
    const out: FlatRowEntry[] = []
    let activeGroupKey: string | undefined
    for (const node of tablePaintNodes) {
      if (node.kind === 'group-head') {
        activeGroupKey = node.groupKey
        continue
      }
      if (node.kind !== 'row') continue
      const row = node.row
      const pid = parentKey ? String(row[parentKey] ?? '').trim() : ''
      out.push({
        id: String(row.id),
        row,
        parentId: pid && pid !== String(row.id) ? pid : '',
        depth: node.depth,
        hasKids: node.hasKids,
        expanded: !node.fold,
        ...(grouping ? { groupKey: activeGroupKey } : {}),
      })
    }
    return out
  }, [grouping, parentKey, tablePaintNodes])

  const flatRowEntriesRef = useRef(flatRowEntries)

  const applyRowReorder = useCallback(
    async (draggedId: string, drop: RowDropTarget) => {
      const pKey = parentKey ?? ''
      if (
        drop.position === 'inside' &&
        treeOn &&
        pKey &&
        !Object.prototype.hasOwnProperty.call(treeKidsByParentRef.current, drop.targetId)
      ) {
        await loadTreeKidsRef.current(drop.targetId)
      }
      const { computeRowReorderPlan } = await loadRowReorder()
      const entries = flatRowEntriesRef.current
      const draggedEntry = entries.find((item) => item.id === draggedId)
      if (!draggedEntry) return
      const oldParentId = draggedEntry.parentId
      const draggedGroupKey = draggedEntry.groupKey
      const plan = computeRowReorderPlan({
        entries,
        draggedId,
        drop,
        parentKey: canReparentRows ? pKey : null,
        siblingsForParent: (pid) => {
          if (!pid) {
            if (grouping && draggedGroupKey != null) {
              const bucket = grouped.find((item) => (item.key || 'unset') === draggedGroupKey)
              return bucket?.rows ?? []
            }
            return visible
          }
          return treeKidsByParentRef.current[pid] ?? []
        },
      })
      if (!plan || !plan.patches.length) return

      const manualRule = withManualOrderSorts(sorts, labelFieldKey)
      const patchById = new Map(plan.patches.map((item) => [item.id, item.patch]))
      const applyLocalPatches = (
        patchMap: Map<string, Record<string, unknown>>,
        nextParent: string,
        prevParent: string,
        movedParent: boolean,
      ) => {
        const mergeRow = (row: DbRecord) => {
          const p = patchMap.get(String(row.id))
          return p ? { ...row, ...p } : row
        }
        const draggedUpdated = mergeRow(draggedEntry.row)

        const updateBuckets = (oldRemainingCount: number) => {
          if (!grouping) return
          setGroupBuckets((prev) =>
            prev.map((bucket) => {
              const bKey = bucket.key || 'unset'
              if (draggedGroupKey != null && bKey !== draggedGroupKey) return bucket
              let nextRows = bucket.rows
                .filter((row) => !(movedParent && prevParent === '' && String(row.id) === draggedId))
                .map((row) => {
                  let updated = mergeRow(row)
                  if (movedParent && nextParent && String(updated.id) === nextParent) {
                    updated = { ...updated, [TREE_HAS_KIDS]: true }
                  }
                  if (movedParent && prevParent && String(updated.id) === prevParent) {
                    updated = { ...updated, [TREE_HAS_KIDS]: oldRemainingCount > 0 }
                  }
                  return updated
                })
              if (movedParent && !nextParent && !nextRows.some((row) => String(row.id) === draggedId)) {
                nextRows = [...nextRows, draggedUpdated]
              }
              if (!nextParent || !movedParent) {
                nextRows = sortRecordsBy(nextRows, manualRule)
              }
              return { ...bucket, rows: nextRows }
            }),
          )
        }

        if (!movedParent) {
          if (!nextParent) {
            setItems((prev) => sortRecordsBy(prev.map(mergeRow), manualRule))
            updateBuckets(0)
          } else {
            setTreeKidsByParent((prev) => {
              const bucket = prev[nextParent]
              if (!bucket) return prev
              return { ...prev, [nextParent]: sortRecordsBy(bucket.map(mergeRow), manualRule) }
            })
          }
          return
        }

        const oldRemainingKids = prevParent
          ? (treeKidsByParentRef.current[prevParent] ?? [])
              .filter((row) => String(row.id) !== draggedId)
              .map(mergeRow)
          : []
        setItems((prev) => {
          let nextList = prev
            .filter((row) => !(prevParent === '' && String(row.id) === draggedId))
            .map((row) => {
              let updated = mergeRow(row)
              if (nextParent && String(updated.id) === nextParent) updated = { ...updated, [TREE_HAS_KIDS]: true }
              if (prevParent && String(updated.id) === prevParent) {
                updated = { ...updated, [TREE_HAS_KIDS]: oldRemainingKids.length > 0 }
              }
              return updated
            })
          if (!nextParent && !nextList.some((row) => String(row.id) === draggedId)) {
            nextList = [...nextList, draggedUpdated]
          }
          return sortRecordsBy(nextList, manualRule)
        })
        updateBuckets(oldRemainingKids.length)
        setTreeKidsByParent((prev) => {
          const nextMap: Record<string, DbRecord[]> = {}
          for (const [k, list] of Object.entries(prev)) {
            let mapped = list
              .filter((row) => !(k === prevParent && String(row.id) === draggedId))
              .map((row) => {
                let updated = mergeRow(row)
                if (nextParent && String(updated.id) === nextParent) updated = { ...updated, [TREE_HAS_KIDS]: true }
                if (prevParent && String(updated.id) === prevParent) {
                  updated = { ...updated, [TREE_HAS_KIDS]: oldRemainingKids.length > 0 }
                }
                return updated
              })
            if (k === nextParent) {
              if (!mapped.some((row) => String(row.id) === draggedId)) mapped = [...mapped, draggedUpdated]
              mapped = sortRecordsBy(mapped, manualRule)
            }
            nextMap[k] = mapped
          }
          if (nextParent && !Object.prototype.hasOwnProperty.call(nextMap, nextParent)) {
            nextMap[nextParent] = [draggedUpdated]
          }
          return nextMap
        })
        if (nextParent) {
          setCollapsed((prev) => (prev[nextParent] === false ? prev : { ...prev, [nextParent]: false }))
        }
      }

      applyLocalPatches(patchById, plan.nextParentId, oldParentId, plan.parentChanged)

      try {
        assignRef(quietUntilRef, Date.now() + 800)
        await tableEditHistoryRef.current.editBatch(
          plan.patches.map((item) => ({
            key: `${dataPath}/${item.id}`,
            patch: item.patch,
            read: async () => item.prev,
            write: async (patch) => {
              const staticUpdate = staticSourceRef?.current?.mutations?.update
              if (staticUpdate) {
                const updated = await staticUpdate({ id: item.id, ...item.prev } as DbRecord, patch)
                return (updated ?? patch) as Record<string, unknown>
              }
              const data = await readJson<{ value?: DbRecord }>('/api/db/update', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ path: `${dataPath}/${item.id}`, content: patch }),
              })
              return (data.value ?? patch) as Record<string, unknown>
            },
          })),
        )
        invalidateListReads()
        emitFsdbChange({ scope: 'records', path: dataPath })
      } catch (err) {
        const msg = err instanceof Error ? err.message : '调整顺序失败'
        setNotice(msg)
        void reload()
      }
    },
    [
      canReparentRows,
      dataPath,
      grouped,
      grouping,
      labelFieldKey,
      loadTreeKidsRef,
      parentKey,
      quietUntilRef,
      reload,
      setCollapsed,
      setGroupBuckets,
      setItems,
      setNotice,
      setTreeKidsByParent,
      sorts,
      staticSourceRef,
      tableEditHistoryRef,
      treeKidsByParentRef,
      treeOn,
      visible,
      withManualOrderSorts,
    ],
  )
  const applyRowReorderRef = useRef(applyRowReorder)

  const startRowDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>, rowId: string) => {
      if (!canDragRows || event.button !== 0) return
      const entry = flatRowEntriesRef.current.find((item) => item.id === rowId)
      const label = String(entry?.row[labelFieldKey] ?? entry?.row.title ?? rowId).trim() || rowId
      const dragOptions = {
        rowId,
        label,
        treeOn,
        allowReparent: canReparentRows,
        getTable: () => tableWrapRef.current?.querySelector('table') ?? null,
        getShell: () => (tableWrapRef.current?.closest('.tasks-table-shell') as HTMLElement | null) ?? null,
        getEntries: () => flatRowEntriesRef.current,
        onAutoExpand: (targetId: string) => {
          setCollapsed((prev) => (prev[targetId] === false ? prev : { ...prev, [targetId]: false }))
          void loadTreeKidsRef.current(targetId)
        },
        onCommit: (drop: RowDropTarget) => {
          void applyRowReorderRef.current(rowId, drop)
        },
      }
      if (cachedRowReorderMod) {
        cachedRowReorderMod.startTableRowDrag(event, dragOptions)
        return
      }
      event.preventDefault()
      event.stopPropagation()
      const snapshot = {
        button: event.button,
        clientX: event.clientX,
        clientY: event.clientY,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as ReactPointerEvent<HTMLElement>
      void loadRowReorder().then((mod) => {
        mod.startTableRowDrag(snapshot, dragOptions)
      })
    },
    [canDragRows, canReparentRows, labelFieldKey, loadTreeKidsRef, setCollapsed, tableWrapRef, treeOn],
  )

  const renderRowGutter = useCallback(
    (id: string) => (
      <>
        {canDragRows ? (
          <button
            type="button"
            className="fsdb-row-drag"
            aria-label={canReparentRows ? '拖拽调整顺序或层级' : '拖拽调整顺序'}
            title={canReparentRows ? '拖拽调整顺序或层级' : '拖拽调整顺序'}
            onPointerEnter={() => {
              void loadRowReorder()
            }}
            onPointerDown={(event) => startRowDrag(event, id)}
          >
            <DndGrip />
          </button>
        ) : null}
        <RowCheck id={id} pickedIdSet={pickedIdSet} onTogglePicked={togglePicked} />
      </>
    ),
    [canDragRows, canReparentRows, pickedIdSet, startRowDrag, togglePicked],
  )

  const checkDrawRef = useRef({
    renderHead: () => <RowCheck ids={pickableIds} pickedIdSet={pickedIdSet} onTogglePicked={togglePicked} />,
    renderRow: (id: string) => renderRowGutter(id),
    hasPicked: () => pickedIds.length > 0,
  })
  useLayoutEffect(() => {
    flatRowEntriesRef.current = flatRowEntries
    applyRowReorderRef.current = applyRowReorder
    checkDrawRef.current.renderHead = () => (
      <RowCheck ids={pickableIds} pickedIdSet={pickedIdSet} onTogglePicked={togglePicked} />
    )
    checkDrawRef.current.renderRow = (id: string) => renderRowGutter(id)
    checkDrawRef.current.hasPicked = () => pickedIds.length > 0
  })

  const checkListenersRef = useRef(new Set<() => void>())
  const checkVersionRef = useRef(0)
  const checkStore = useMemo<TableCheckStore>(
    () => ({
      subscribe: (listener) => {
        checkListenersRef.current.add(listener)
        return () => {
          checkListenersRef.current.delete(listener)
        }
      },
      getVersion: () => checkVersionRef.current,
      hasPicked: () => checkDrawRef.current.hasPicked(),
      renderHead: () => checkDrawRef.current.renderHead(),
      renderRow: (id: string) => checkDrawRef.current.renderRow(id),
    }),
    [],
  )

  useLayoutEffect(() => {
    checkVersionRef.current += 1
    for (const listener of checkListenersRef.current) listener()
  }, [canDragRows, canReparentRows, hasExplicitSort, pickableIds, pickedIds])

  const renderCheckHead = useCallback(() => checkDrawRef.current.renderHead(), [])
  const renderCheckRow = useCallback((id: string) => checkDrawRef.current.renderRow(id), [])

  return {
    paintCheckHover,
    pickedIdSet,
    togglePicked,
    canDragRows,
    canReparentRows,
    checkStore,
    renderCheckHead,
    renderCheckRow,
  }
}
