import { recordBuiltinValues, type DbRecord } from '@biu/type-file-system'
import {
  normalizeDefaultDetailLayoutId,
  normalizeGroupConfig,
  normalizePageSize,
  normalizeViewDetailLayouts,
  normalizeViewDetailSandboxes,
  normalizeViewRecordTemplates,
  parseViewColumns,
  type ViewRole,
  type ViewShareScope,
} from '../../shared/saved-view.ts'
import { normalizeColumnSummaries } from '../../shared/column-summary.ts'
import { normalizeColumnViews } from '../../shared/column-sandbox-model.ts'
import { normalizeTableSandboxViews } from '../../shared/table-sandbox-model.ts'
import { normalizeCollectionPath } from '../../paths.ts'
import {
  countFilterRules,
  looksLikeFilterTree,
  normalizeFilterGroup,
  parseSortsInput,
} from '../../query-logic.ts'
import { filtersFromPatch, parseJsonValue, sortsFromPatch } from './patch.ts'
import { viewRecordId, type StoredView } from './types.ts'

export function asRecord(
  path: string,
  tableName: string,
  view: StoredView,
  tableIcon?: string,
  viewRole?: ViewRole,
  shareScope?: ViewShareScope,
): DbRecord {
  const filters = view.filters && typeof view.filters === 'object' ? view.filters : {}
  const sorts = parseSortsInput(view.sorts, view.sortField, view.sortDir === 'desc' ? 'desc' : 'asc')
  const filterTree = view.filterTree
  return {
    id: viewRecordId(path, view.id),
    title: view.name,
    table: tableName,
    tablePath: path,
    tableIcon,
    viewId: view.id,
    locked: Boolean(view.locked),
    revision: Math.max(1, Number(view.revision) || 1),
    ...(viewRole ? { viewRole } : {}),
    ...(shareScope ? { shareScope } : {}),
    mode: view.mode ?? 'table',
    sortField: sorts[0]?.field || view.sortField || 'title',
    sortDir: sorts[0]?.dir ?? (view.sortDir === 'desc' ? 'desc' : 'asc'),
    query: view.query ?? '',
    groupBy: view.groupBy ?? '',
    groupConfig: view.groupConfig ? JSON.stringify(view.groupConfig) : '',
    tree: Boolean(view.tree),
    wrap: Boolean(view.wrap),
    truncate: view.truncate !== false,
    rowNumbers: Boolean(view.rowNumbers),
    freezeTitle: Boolean(view.freezeTitle),
    freezeUntil: view.freezeUntil ?? '',
    pageSize: normalizePageSize(view.pageSize),
    columns: parseViewColumns(view.columns),
    columnWidths: view.columnWidths ?? {},
    columnSummaries: view.columnSummaries ?? {},
    columnViews: view.columnViews ?? {},
    sandboxViews: view.sandboxViews ?? [],
    detailViews: view.detailViews ?? [],
    detailPropViews: view.detailPropViews ?? [],
    detailLayouts: view.detailLayouts ?? [],
    defaultDetailLayoutId: view.defaultDetailLayoutId ?? '',
    recordTemplates: view.recordTemplates ?? [],
    rank: Number.isFinite(Number(view.rank)) ? Math.round(Number(view.rank)) : 0,
    filters: JSON.stringify(filters),
    sorts: JSON.stringify(sorts.map((item) => ({ field: item.field, dir: item.dir }))),
    filterTree: filterTree ? JSON.stringify(filterTree) : '',
    ...recordBuiltinValues({
      ...(view as Record<string, unknown>),
      ...(view.createdBy
        ? {
            createdBy: { kind: 'user', accountId: view.createdBy, name: view.createdBy },
            updatedBy: [{ kind: 'user', accountId: view.createdBy, name: view.createdBy }],
          }
        : {}),
    }),
  }
}

/** 工具广播给前端的视图快照（含扁平 filters / filterTree / sorts）。 */
export function clientViewFromDbRow(row: Record<string, unknown> | undefined) {
  if (!row) return undefined
  const id = String(row.viewId ?? '').trim()
  if (!id) return undefined
  const parsedFilters = filtersFromPatch(row.filters)
  const fromTree = parseJsonValue(row.filterTree)
  const tree = looksLikeFilterTree(fromTree) ? normalizeFilterGroup(fromTree) : parsedFilters.filterTree
  const sortsPatch = sortsFromPatch(row.sorts, row.sortField, row.sortDir)
  return {
    id,
    tablePath: normalizeCollectionPath(String(row.tablePath ?? '')),
    name: String(row.title ?? row.name ?? id),
    mode: row.mode,
    ...(typeof row.emoji === 'string' && row.emoji.trim() ? { emoji: row.emoji.trim() } : {}),
    locked: Boolean(row.locked),
    revision: Math.max(1, Number(row.revision) || 1),
    ...(row.shareScope === 'personal' || row.shareScope === 'shared' || row.shareScope === 'workspace'
      ? { shareScope: row.shareScope }
      : {}),
    ...(typeof row.viewRole === 'string' ? { viewRole: row.viewRole } : {}),
    createdBy:
      typeof row.createdBy === 'string' && row.createdBy.trim()
        ? row.createdBy.trim()
        : row.createdBy && typeof row.createdBy === 'object' && typeof (row.createdBy as { accountId?: unknown }).accountId === 'string'
          ? String((row.createdBy as { accountId: string }).accountId).trim() || undefined
          : undefined,
    sortField: sortsPatch.sortField,
    sortDir: sortsPatch.sortDir,
    sorts: sortsPatch.sorts,
    query: String(row.query ?? ''),
    groupBy: String(row.groupBy ?? ''),
    groupConfig: normalizeGroupConfig(row.groupConfig),
    columns: parseViewColumns(row.columns),
    filters: parsedFilters.filters,
    filterTree: countFilterRules(tree) ? tree : undefined,
    tree: Boolean(row.tree),
    wrap: Boolean(row.wrap),
    truncate: row.truncate !== false,
    rowNumbers: Boolean(row.rowNumbers),
    freezeTitle: Boolean(row.freezeTitle),
    freezeUntil: typeof row.freezeUntil === 'string' && row.freezeUntil.trim() ? row.freezeUntil.trim() : undefined,
    pageSize: normalizePageSize(row.pageSize),
    columnWidths: row.columnWidths,
    columnSummaries: normalizeColumnSummaries(parseJsonValue(row.columnSummaries) ?? row.columnSummaries),
    columnViews: normalizeColumnViews(row.columnViews),
    sandboxViews: normalizeTableSandboxViews(row.sandboxViews),
    detailViews: normalizeViewDetailSandboxes(row.detailViews),
    detailPropViews: normalizeViewDetailSandboxes(row.detailPropViews),
    detailLayouts: normalizeViewDetailLayouts(row.detailLayouts),
    defaultDetailLayoutId: normalizeDefaultDetailLayoutId(row.defaultDetailLayoutId),
    recordTemplates: normalizeViewRecordTemplates(row.recordTemplates),
    rank: Number.isFinite(Number(row.rank)) ? Math.round(Number(row.rank)) : undefined,
    updatedAt: Number(row.updatedAt) || 0,
  }
}
