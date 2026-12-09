import { emitAppEvent } from '@biu/web-client/app-events'
import type { CollectionActionInfo, DbRecord } from '@biu/type-file-system'
import { countFilterRules, type FilterGroup, type SortRule } from '../query-logic.ts'
import { createTableSandboxItem, type TableSandboxItem } from '../shared/table-sandbox-model.ts'
import { PLUGINS_COLLECTION_PATH } from './database-path.ts'
import { pinActionColumn, type ViewMode } from './fields.ts'
import { OPEN_SESSION_EVENT } from './fsdb-events.ts'
import { normalizeGroupConfig, normalizePageSize, type GroupConfig } from './saved-view.ts'
import type { UseBrowserViewActionsOptions } from './use-browser-view-actions.ts'
import { fsT } from './locales/index.ts'

export function createBrowserViewActionOps(opts: UseBrowserViewActionsOptions) {
  const {
    collectionPath,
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
    pendingPathQueryRef,
    activeViewIdRef,
    viewsRef,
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
        emitAppEvent(OPEN_SESSION_EVENT, { sessionId })
      }
      return
    }
    if (action.id === 'pack' && (row.installed === true || row.installed === 'true')) {
      setDlg({
        kind: 'action',
        row,
        action: {
          ...action,
          label: fsT('dialog.reinstallPlugin'),
          confirm: fsT('dialog.reinstallPluginConfirm'),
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
    if ((!sheet || hasExternalViews) && activeViewId) {
      const current = viewsRef.current.find((view) => view.id === activeViewId)
      const preservedLocks: Record<string, string> = {}
      if (current?.filters?.$scope) preservedLocks.$scope = current.filters.$scope
      patchActiveView({ filterTree: next, filters: preservedLocks })
    }
  }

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
    applySorts,
    applyFilterTree,
  }
}
