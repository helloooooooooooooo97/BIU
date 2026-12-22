import { normalizeSchemaValue } from '@biu/type-file-system'
import {
  normalizeColumnWidths,
  normalizeDefaultDetailLayoutId,
  normalizeGroupConfig,
  normalizePageSize,
  normalizeViewDetailLayouts,
  normalizeViewDetailSandboxes,
  normalizeViewRecordTemplates,
  parseViewColumns,
  type SavedViewFieldPatch,
} from '../../shared/saved-view.ts'
import { normalizeColumnSummaries } from '../../shared/column-summary.ts'
import { normalizeColumnViews } from '../../shared/column-sandbox-model.ts'
import { normalizeTableSandboxViews } from '../../shared/table-sandbox-model.ts'
import { isViewModeId } from '../../shared/fields.ts'
import {
  countFilterRules,
  flatFiltersToTree,
  looksLikeFilterTree,
  normalizeFilterGroup,
  parseSortsInput,
  type FilterGroup,
  type SortRule,
} from '../../query-logic.ts'
import { PATCH_META_KEYS, type StoredView } from './types.ts'

export function stripTransientFields(view: StoredView): StoredView {
  const copy: Record<string, unknown> = { ...view }
  delete copy.viewRole
  delete copy.shareScope
  delete copy.hasExternal
  delete copy.ephemeral
  delete copy.protection
  delete copy.scope
  delete copy.builtin
  delete copy.accessMode
  delete copy.memberDefaultRole
  delete copy.baseRevision
  delete copy.baseUpdatedAt
  return copy as StoredView
}

export function diffChangedFieldKeys(prev: StoredView, next: StoredView): string[] {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)])
  const changed: string[] = []
  for (const key of keys) {
    if (PATCH_META_KEYS.has(key)) continue
    if (JSON.stringify((prev as Record<string, unknown>)[key]) !== JSON.stringify((next as Record<string, unknown>)[key])) {
      changed.push(key)
    }
  }
  return changed
}

export function parseJsonValue(value: unknown): unknown {
  if (typeof value === 'string' && value.trim()) {
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }
  return value
}

export function asFilters(value: unknown): Record<string, string> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const out: Record<string, string> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item == null || typeof item === 'object') continue
      out[key] = String(item)
    }
    return out
  }
  return {}
}

export function filtersFromPatch(value: unknown): { filters: Record<string, string>; filterTree: FilterGroup } {
  const raw = parseJsonValue(value)
  if (looksLikeFilterTree(raw)) {
    return { filters: {}, filterTree: normalizeFilterGroup(raw) }
  }
  const filters = asFilters(raw)
  return { filters, filterTree: flatFiltersToTree(filters) }
}

export function sortsFromPatch(
  value: unknown,
  sortField: unknown,
  sortDir: unknown,
): { sorts: SortRule[]; sortField: string; sortDir: 'asc' | 'desc' } {
  const sorts = parseSortsInput(value, String(sortField || 'title'), sortDir === 'desc' ? 'desc' : 'asc')
  return {
    sorts,
    sortField: sorts[0]?.field || 'title',
    sortDir: sorts[0]?.dir ?? 'asc',
  }
}

/** 规范化可清空的可选字段；clearEmpty=true 时传 null/空值会彻底删除旧键。 */
export function normalizeOptionalViewFields(view: StoredView, raw: Record<string, unknown>, clearEmpty: boolean) {
  if ('emoji' in raw) {
    const em = typeof raw.emoji === 'string' && raw.emoji.trim() ? raw.emoji.trim() : undefined
    if (em) view.emoji = em
    else if (clearEmpty) delete view.emoji
    else view.emoji = undefined
  }
  if ('groupConfig' in raw) {
    const gc = normalizeGroupConfig(raw.groupConfig)
    if (gc) view.groupConfig = gc
    else if (clearEmpty) delete view.groupConfig
    else view.groupConfig = undefined
  }
  if ('freezeUntil' in raw) {
    const fu = typeof raw.freezeUntil === 'string' && raw.freezeUntil.trim() ? raw.freezeUntil.trim() : undefined
    if (fu) view.freezeUntil = fu
    else if (clearEmpty) delete view.freezeUntil
    else view.freezeUntil = undefined
  }
  if ('columnSummaries' in raw) {
    const cs = normalizeColumnSummaries(parseJsonValue(raw.columnSummaries) ?? raw.columnSummaries)
    if (cs) view.columnSummaries = cs
    else if (clearEmpty) delete view.columnSummaries
    else view.columnSummaries = undefined
  }
  if ('columnViews' in raw) {
    const cv = normalizeColumnViews(raw.columnViews)
    if (cv) view.columnViews = cv
    else if (clearEmpty) delete view.columnViews
    else view.columnViews = undefined
  }
  if ('sandboxViews' in raw) {
    const sv = normalizeTableSandboxViews(raw.sandboxViews)
    if (sv) view.sandboxViews = sv
    else if (clearEmpty) delete view.sandboxViews
    else view.sandboxViews = undefined
  }
  if ('detailViews' in raw) {
    const dv = normalizeViewDetailSandboxes(raw.detailViews)
    if (dv) view.detailViews = dv
    else if (clearEmpty) delete view.detailViews
    else view.detailViews = undefined
  }
  if ('detailPropViews' in raw) {
    const dpv = normalizeViewDetailSandboxes(raw.detailPropViews)
    if (dpv) view.detailPropViews = dpv
    else if (clearEmpty) delete view.detailPropViews
    else view.detailPropViews = undefined
  }
  if ('detailLayouts' in raw) {
    const dl = normalizeViewDetailLayouts(raw.detailLayouts)
    if (dl) view.detailLayouts = dl
    else if (clearEmpty) delete view.detailLayouts
    else view.detailLayouts = undefined
  }
  if ('defaultDetailLayoutId' in raw) {
    const did = normalizeDefaultDetailLayoutId(raw.defaultDetailLayoutId)
    if (did) view.defaultDetailLayoutId = did
    else if (clearEmpty) delete view.defaultDetailLayoutId
    else view.defaultDetailLayoutId = undefined
  }
  if ('recordTemplates' in raw) {
    const rt = normalizeViewRecordTemplates(raw.recordTemplates)
    if (rt) view.recordTemplates = rt
    else if (clearEmpty) delete view.recordTemplates
    else view.recordTemplates = undefined
  }
  if ('columnWidths' in raw) {
    const cw = normalizeColumnWidths(raw.columnWidths)
    if (Object.keys(cw).length) view.columnWidths = cw
    else if (clearEmpty) delete view.columnWidths
    else view.columnWidths = cw
  }
  if ('filterTree' in raw) {
    const parsedTree = raw.filterTree == null ? null : normalizeFilterGroup(parseJsonValue(raw.filterTree))
    if (parsedTree && countFilterRules(parsedTree) > 0) view.filterTree = parsedTree
    else if (clearEmpty) delete view.filterTree
    else view.filterTree = undefined
  }
}

/** 统一归一化 create / write 传入的视图字段。 */
export function applyViewPatch(cur: StoredView, patch: Record<string, unknown>): StoredView {
  const next: StoredView = {
    ...cur,
    ...(typeof patch.title === 'string' ? { name: patch.title } : {}),
    ...(typeof patch.name === 'string' ? { name: patch.name } : {}),
    ...(typeof patch.mode === 'string' && isViewModeId(patch.mode) ? { mode: patch.mode } : {}),
    ...(typeof patch.locked === 'boolean' ? { locked: patch.locked } : {}),
    ...(typeof patch.sortField === 'string' ? { sortField: patch.sortField } : {}),
    ...(patch.sortDir === 'asc' || patch.sortDir === 'desc' ? { sortDir: patch.sortDir } : {}),
    ...(typeof patch.query === 'string' ? { query: patch.query } : {}),
    ...(typeof patch.groupBy === 'string' ? { groupBy: patch.groupBy } : {}),
    ...('filters' in patch ? filtersFromPatch(patch.filters) : {}),
    ...('sorts' in patch ? sortsFromPatch(patch.sorts, patch.sortField ?? cur.sortField, patch.sortDir ?? cur.sortDir) : {}),
    ...('columns' in patch ? { columns: parseViewColumns(patch.columns) } : {}),
    ...(typeof patch.pageSize === 'number' ? { pageSize: normalizePageSize(patch.pageSize) } : {}),
    ...(typeof patch.tree === 'boolean' ? { tree: patch.tree } : {}),
    ...(typeof patch.wrap === 'boolean' ? { wrap: patch.wrap } : {}),
    ...(typeof patch.truncate === 'boolean' ? { truncate: patch.truncate } : {}),
    ...(typeof patch.rowNumbers === 'boolean' ? { rowNumbers: patch.rowNumbers } : {}),
    ...(typeof patch.freezeTitle === 'boolean' ? { freezeTitle: patch.freezeTitle } : {}),
    ...(Number.isFinite(Number(patch.rank)) ? { rank: Math.round(Number(patch.rank)) } : {}),
    ...('tag' in patch ? { tag: normalizeSchemaValue(patch.tag) } : {}),
    revision: (Number(cur.revision) || 0) + 1,
    updatedAt: Date.now(),
    createdAt: Number(cur.createdAt) || Date.now(),
  }
  normalizeOptionalViewFields(next, patch, false)
  next.locked = Boolean(next.locked)
  return stripTransientFields(next)
}

/** 字段级合并增量载荷，服务端单调自增 revision。 */
export function mergeFieldPatch(
  prevView: StoredView | undefined,
  incoming: SavedViewFieldPatch & Record<string, unknown>,
  id: string,
  accountId: string,
  now: number,
): StoredView {
  const owner = prevView?.createdBy || (accountId ? accountId : undefined)
  const nextRevision = prevView ? (Number(prevView.revision) || 0) + 1 : 1
  const base: StoredView = prevView
    ? { ...prevView }
    : {
        id,
        name: String(incoming.name ?? id),
        mode: 'table',
        locked: false,
        sortField: 'title',
        sortDir: 'asc',
        filters: {},
        columns: [],
        groupBy: '',
        tree: false,
        wrap: false,
        truncate: true,
        rowNumbers: false,
        freezeTitle: false,
        query: '',
        pageSize: normalizePageSize(incoming.pageSize),
        columnWidths: {},
        createdAt: now,
      }
  const merged = {
    ...base,
    ...incoming,
    id,
    name: String((typeof incoming.name === 'string' && incoming.name.trim() ? incoming.name : base.name) || id),
    mode: typeof incoming.mode === 'string' && isViewModeId(incoming.mode) ? incoming.mode : base.mode,
    ...(typeof incoming.sortField === 'string' ? { sortField: incoming.sortField } : { sortField: base.sortField }),
    ...(incoming.sortDir === 'asc' || incoming.sortDir === 'desc'
      ? { sortDir: incoming.sortDir }
      : { sortDir: base.sortDir }),
    ...('filters' in incoming ? filtersFromPatch(incoming.filters) : {}),
    ...('sorts' in incoming
      ? sortsFromPatch(
          incoming.sorts,
          typeof incoming.sortField === 'string' ? incoming.sortField : base.sortField,
          incoming.sortDir === 'asc' || incoming.sortDir === 'desc' ? incoming.sortDir : base.sortDir,
        )
      : {}),
    ...('columns' in incoming ? { columns: parseViewColumns(incoming.columns) } : {}),
    ...('pageSize' in incoming ? { pageSize: normalizePageSize(incoming.pageSize) } : {}),
    locked: 'locked' in incoming ? Boolean(incoming.locked) : Boolean(base.locked),
    revision: nextRevision,
    updatedAt: now,
    createdAt: Number(base.createdAt) || now,
    ...(owner ? { createdBy: owner } : {}),
  } as StoredView
  normalizeOptionalViewFields(merged, incoming, true)
  return stripTransientFields(merged)
}
