import type { CollectionInfo, CollectionSchema, CollectionSchemaPack, DbRecord, FieldSpec, FieldType } from '@biu/type-file-system'
import type { CollectionRowViewType, CollectionViewType } from '@biu/type-file-system/ui'
import type { TableSandboxItem } from '../shared/table-sandbox-model.ts'
import { defaultOpForKind, emptyFilterRule, emptySortRule, filterEditorStateKey, sortsStateKey, type FilterGroup, type SortRule } from '../query-logic.ts'
import { schemaFingerprint } from './browser-list-cache.ts'
import type { ColumnHeaderMenuTarget } from './column-header-menu.tsx'
import { normalizeColumnViews, type ColumnViewConfig } from './column-sandbox-model.ts'
import { normalizeColumnSummaries, type ColumnSummaryOp } from './column-summary.ts'
import type { GroupBucket, ViewMode } from './fields.ts'
import { groupConfigStateKey, type GroupConfig, type SavedView } from './saved-view.ts'
import type { Crumb } from './sidebar-nav.ts'

export function flatMapKey(obj: Record<string, boolean | number | string | undefined>): string {
  let out = ''
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      out += `${key}=${obj[key]}\x1f`
    }
  }
  return out
}

export function buildListChromeLock(params: {
  sheet: boolean
  searchExpanded: boolean
  query: string
  viewMenuOpen: boolean
  modeMenuOpen: boolean
  sortMenuOpen: boolean
  filterOpen: boolean
  groupOpen: boolean
  columnMenuOpen: boolean
  configOpen: boolean
  createScopeOpen: boolean
  createScope: string
  createTypeOpen: boolean
  createTypePath: string
  isDataOverview: boolean
  overviewCreateTables: CollectionInfo[]
  hasExternalViews: boolean
  localData: boolean
  canCreate: boolean
  canAskNewPlugin: boolean
  refreshing: boolean
  notice: string
  activeViewId: string | null
  views: SavedView[]
  lockedSource: string
  lockedKind: string
  lockedKindLabel: string
  mode: ViewMode
  extraViews: CollectionViewType[]
  viewsSaveError: string
  extraRows: CollectionRowViewType[]
  sandboxViews: TableSandboxItem[]
  sortCustom: boolean
  sorts: SortRule[]
  filterActive: boolean
  catalogLocks: Record<string, string>
  filterTree: FilterGroup
  grouping: boolean
  groupBy: string
  groupConfig?: GroupConfig
  panelGroups: GroupBucket[]
  wrapCells: boolean
  truncateCells: boolean
  showRowNumbers: boolean
  showTree: boolean
  freezeTitle: boolean
  pageSize: number
  columns: Array<{ key: string }>
  allColumnKeys: string[]
  schema?: CollectionSchema
  tagCatalog: CollectionSchemaPack[]
  viewBanner: unknown
  viewEmoji: string
  activeView?: SavedView
  title: string
  pickedIds: string[]
  bulkMenuOpen: boolean
  bulkMenuBox: { top: number; left: number }
}): string {
  return [
    Number(params.sheet),
    Number(params.searchExpanded),
    params.query,
    Number(params.viewMenuOpen),
    Number(params.modeMenuOpen),
    Number(params.sortMenuOpen),
    Number(params.filterOpen),
    Number(params.groupOpen),
    Number(params.columnMenuOpen),
    Number(params.configOpen),
    Number(params.createScopeOpen),
    params.createScope,
    Number(params.createTypeOpen),
    params.createTypePath,
    Number(params.isDataOverview),
    params.overviewCreateTables.map((table) => table.path).join(','),
    Number(params.hasExternalViews),
    Number(params.localData),
    Number(params.canCreate),
    Number(params.canAskNewPlugin),
    Number(params.refreshing),
    params.notice,
    params.activeViewId ?? '',
    params.views
      .map((view) => `${view.id}:${view.name}:${view.locked ? 1 : 0}:${view.shareScope ?? ''}:${view.viewRole ?? ''}`)
      .join('\n'),
    params.lockedSource,
    params.lockedKind,
    params.lockedKindLabel,
    params.mode,
    params.extraViews.map((item) => item.id).join(','),
    params.viewsSaveError,
    params.extraRows.map((item) => item.id).join(','),
    params.sandboxViews.map((item) => `${item.id}:${item.name}`).join(','),
    Number(params.sortCustom),
    sortsStateKey(params.sorts),
    Number(params.filterActive),
    JSON.stringify(params.catalogLocks),
    filterEditorStateKey(params.filterTree),
    Number(params.grouping),
    params.groupBy,
    groupConfigStateKey(params.groupConfig),
    params.panelGroups.map((g) => `${g.key}:${g.label}:${g.total ?? g.rows.length}`).join('\0'),
    Number(params.wrapCells),
    Number(params.truncateCells),
    Number(params.showRowNumbers),
    Number(params.showTree),
    Number(params.freezeTitle),
    params.pageSize,
    params.columns.map((col) => col.key).join(','),
    params.allColumnKeys.join(','),
    schemaFingerprint(params.schema),
    params.tagCatalog.map((pack) => pack.id).join(','),
    params.viewBanner == null ? '' : JSON.stringify(params.viewBanner),
    params.viewEmoji || params.activeView?.emoji || '',
    params.activeView?.name ?? params.title,
    params.activeView?.mode ?? '',
    params.activeView?.defaultDetailLayoutId ?? '',
    (params.activeView?.detailLayouts ?? [])
      .map((item) => `${item.id}:${item.name}:${item.propViewId}:${item.contentViewId}`)
      .join(','),
    (params.activeView?.detailPropViews ?? []).map((item) => `${item.id}:${item.name}`).join(','),
    (params.activeView?.detailViews ?? []).map((item) => `${item.id}:${item.name}`).join(','),
    params.pickedIds.join('\n'),
    Number(params.bulkMenuOpen),
    `${params.bulkMenuBox.top},${params.bulkMenuBox.left}`,
  ].join('\0')
}

export function buildListHeaderLock(params: {
  nested: boolean
  viewsOpen: boolean
  sidebarGone: boolean
  canCreate: boolean
  canAskNewPlugin: boolean
  hideAccessRules: boolean
  activeViewId: string | null
  selectedId?: string
  localData: boolean
  detailId: string | null
  detailRow: DbRecord | null
  layoutOpen: boolean
  inspectorOpen: boolean
  collectionPath: string
  title: string
  viewerAccountId?: string | null
  activeView?: SavedView
  crumbs: Crumb[]
  views: SavedView[]
}): string {
  return [
    Number(params.nested),
    Number(params.viewsOpen),
    Number(params.sidebarGone),
    Number(params.canCreate),
    Number(params.canAskNewPlugin),
    Number(params.hideAccessRules),
    params.activeViewId ?? '',
    params.selectedId ?? '',
    Number(params.localData),
    params.detailId ?? '',
    Number(Boolean(params.detailRow?.builtin)),
    String(params.detailRow?.title ?? ''),
    Number(params.layoutOpen),
    Number(params.inspectorOpen),
    params.collectionPath,
    params.title,
    params.viewerAccountId,
    params.activeView?.name ?? '',
    `${params.activeView?.id ?? ''}:${params.activeView?.locked ? 1 : 0}:${params.activeView?.shareScope ?? ''}:${params.activeView?.ephemeral ? 1 : 0}`,
    params.crumbs
      .map((crumb) => `${crumb.kind}:${crumb.id}:${crumb.label}:${crumb.avatar ?? ''}:${crumb.avatarSeed ?? ''}`)
      .join('\n'),
    params.views.map((view) => view.id).join(','),
  ].join('\0')
}

export function buildColumnHeaderOverlayProps(params: {
  colHeaderMenu: ColumnHeaderMenuTarget | null
  colHeaderLabelField: string
  sortFields: Array<{ key: string }>
  filterFields: Array<{ key: string; kind: FieldType; field: FieldSpec }>
  groupFields: Array<{ key: string }>
  sorts: SortRule[]
  filterTree: FilterGroup
  groupBy: string
  effectiveFreezeUntil: string
  columnSummaries: Record<string, ColumnSummaryOp>
  columnViews: Record<string, ColumnViewConfig>
  getColumnSummaries: () => Record<string, ColumnSummaryOp>
  setColumnSummariesRef: (next: Record<string, ColumnSummaryOp>) => void
  getColumnViews: () => Record<string, ColumnViewConfig>
  setColumnViewsRef: (next: Record<string, ColumnViewConfig>) => void
  sheet: boolean
  hasExternalViews: boolean
  activeViewId: string | null
  setColumnViews: (next: Record<string, ColumnViewConfig>) => void
  setColumnSummaries: (next: Record<string, ColumnSummaryOp>) => void
  setFilterOpen: (open: boolean) => void
  setColHeaderMenu: (target: ColumnHeaderMenuTarget | null) => void
  patchActiveView: (patch: Partial<SavedView>) => void
  applyFilterTree: (next: FilterGroup) => void
  applySorts: (next: SortRule[]) => void
  setGroupKey: (key: string) => void
  setFreezeUntilCol: (key: string) => void
  toggleColumn: (key: string) => void
}) {
  const { colHeaderMenu, colHeaderLabelField } = params
  return {
    isTitleCol: colHeaderMenu?.col.key === colHeaderLabelField,
    canHideCol: colHeaderMenu?.col.key !== colHeaderLabelField && colHeaderMenu?.col.key !== 'actions',
    canSortCol: Boolean(colHeaderMenu && params.sortFields.some((item) => item.key === colHeaderMenu.col.key)),
    canFilterCol: Boolean(colHeaderMenu && params.filterFields.some((item) => item.key === colHeaderMenu.col.key)),
    canGroupCol: Boolean(colHeaderMenu && params.groupFields.some((item) => item.key === colHeaderMenu.col.key)),
    activeSortDir: colHeaderMenu
      ? (params.sorts.find((rule) => rule.field === colHeaderMenu.col.key)?.dir ?? null)
      : null,
    activeGrouped: Boolean(colHeaderMenu && params.groupBy === colHeaderMenu.col.key),
    isFrozenEdge: Boolean(colHeaderMenu && params.effectiveFreezeUntil === colHeaderMenu.col.key),
    summaryOp: colHeaderMenu ? (params.columnSummaries[colHeaderMenu.col.key] ?? 'none') : ('none' as ColumnSummaryOp),
    columnView: colHeaderMenu ? params.columnViews[colHeaderMenu.col.key] : undefined,
    onCloseColHeaderMenu: () => params.setColHeaderMenu(null),
    onChangeColumnView: (colKey: string, nextCfg: ColumnViewConfig | undefined) => {
      const next = { ...params.getColumnViews() }
      const hasActive = Boolean(nextCfg?.activeId && nextCfg.activeId !== 'default')
      const hasItems = Boolean(nextCfg?.items?.length)
      if (!nextCfg || (!hasActive && !hasItems)) delete next[colKey]
      else next[colKey] = nextCfg
      params.setColumnViewsRef(next)
      params.setColumnViews(next)
      if ((!params.sheet || params.hasExternalViews) && params.activeViewId) {
        params.patchActiveView({ columnViews: normalizeColumnViews(next) ?? {} })
      }
    },
    onFilterCol: (colKey: string) => {
      const targetField = params.filterFields.find((item) => item.key === colKey)
      if (targetField) {
        const hasRule = params.filterTree.children.some((item) => item.kind === 'rule' && item.field === colKey)
        if (!hasRule) {
          params.applyFilterTree({
            ...params.filterTree,
            children: [
              ...params.filterTree.children,
              { ...emptyFilterRule(colKey), op: defaultOpForKind(targetField.kind) },
            ],
          })
        }
      }
      params.setFilterOpen(true)
    },
    onSortCol: (colKey: string, dir: 'asc' | 'desc' | null) => {
      if (!dir) {
        params.applySorts(params.sorts.filter((rule) => rule.field !== colKey))
        return
      }
      const rest = params.sorts.filter((rule) => rule.field !== colKey)
      params.applySorts([{ ...emptySortRule(colKey), dir }, ...rest])
    },
    onGroupCol: (colKey: string) => {
      params.setGroupKey(params.groupBy === colKey ? '' : colKey)
    },
    onSummaryCol: (colKey: string, op: ColumnSummaryOp) => {
      const next = { ...params.getColumnSummaries() }
      if (op === 'none') delete next[colKey]
      else next[colKey] = op
      params.setColumnSummariesRef(next)
      params.setColumnSummaries(next)
      if ((!params.sheet || params.hasExternalViews) && params.activeViewId) {
        params.patchActiveView({ columnSummaries: normalizeColumnSummaries(next) ?? {} })
      }
    },
    onToggleFreezeCol: () => {
      if (!colHeaderMenu) return
      params.setFreezeUntilCol(
        params.effectiveFreezeUntil === colHeaderMenu.col.key ? '' : colHeaderMenu.col.key,
      )
    },
    onHideCol: (colKey: string) => params.toggleColumn(colKey),
  }
}
