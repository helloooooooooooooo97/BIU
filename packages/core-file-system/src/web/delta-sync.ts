import type { DbRecord, FsdbRecordDelta } from '@biu/type-file-system'

export type FsdbCreateDelta = {
  op: 'create'
  collection: string
  recordId: string
  record: DbRecord
  rev?: number
}

export type ExtendedRecordDelta = FsdbRecordDelta | FsdbCreateDelta

export type DeltaSortRule = { field: string; dir: 'asc' | 'desc' }

export interface DeltaSortOptions {
  sortField?: string
  sortDir?: 'asc' | 'desc'
  sorts?: ReadonlyArray<DeltaSortRule>
}

export interface DeltaViewContext extends DeltaSortOptions {
  dataPath: string
  q?: string
  filter?: Record<string, unknown> | null
  groupBy?: string
  parentField?: string
  treeOn?: boolean
  records: readonly DbRecord[]
  total: number
  /** Current page offset in the collection (defaults to 0). */
  offset?: number
  detailId?: string
}

function collectFilterKeys(filter: Record<string, unknown> | null | undefined, out: Set<string>) {
  if (!filter || typeof filter !== 'object') return
  for (const [k, v] of Object.entries(filter)) {
    if (k === '$and' || k === '$or') {
      if (Array.isArray(v)) {
        for (const item of v) {
          if (item && typeof item === 'object') collectFilterKeys(item as Record<string, unknown>, out)
        }
      }
      continue
    }
    if (k === '$not' && v && typeof v === 'object') {
      collectFilterKeys(v as Record<string, unknown>, out)
      continue
    }
    if (k.startsWith('$')) continue
    if (v !== undefined && v !== null && v !== '') out.add(k)
  }
}

export function resolveDeltaSorts(opts?: DeltaSortOptions | null): DeltaSortRule[] {
  if (!opts) return []
  if (opts.sorts?.length) return [...opts.sorts]
  if (opts.sortField) {
    const dir = opts.sortDir ?? (opts.sortField === 'updatedAt' || opts.sortField === 'createdAt' ? 'desc' : 'asc')
    return [{ field: opts.sortField, dir }]
  }
  return []
}

function toComparableNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val)
    if (Number.isFinite(n)) return n
    const parsedDate = Date.parse(val)
    if (Number.isFinite(parsedDate) && /^\d{4}-\d{2}-\d{2}/.test(val)) return parsedDate
  }
  return null
}

function compareFieldValues(a: unknown, b: unknown): number {
  const aNil = a === undefined || a === null || a === ''
  const bNil = b === undefined || b === null || b === ''
  if (aNil && bNil) return 0
  if (aNil) return 1
  if (bNil) return -1
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b)
  const na = toComparableNumber(a)
  const nb = toComparableNumber(b)
  if (na !== null && nb !== null) return na < nb ? -1 : na > nb ? 1 : 0
  const sa = String(a)
  const sb = String(b)
  if (sa === sb) return 0
  return sa.localeCompare(sb, undefined, { numeric: true })
}

export function compareRecordsBySorts(a: DbRecord, b: DbRecord, sorts: readonly DeltaSortRule[]): number {
  for (let i = 0; i < sorts.length; i += 1) {
    const rule = sorts[i]!
    const cmp = compareFieldValues(a[rule.field], b[rule.field])
    if (cmp !== 0) return rule.dir === 'desc' ? -cmp : cmp
  }
  const aid = String(a.id ?? '')
  const bid = String(b.id ?? '')
  return aid === bid ? 0 : aid < bid ? -1 : 1
}

export function binaryInsertRecord<T extends DbRecord>(
  sorted: readonly T[],
  row: T,
  sorts: readonly DeltaSortRule[],
): T[] {
  if (!sorts.length) return [row, ...sorted]
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (compareRecordsBySorts(row, sorted[mid]!, sorts) < 0) {
      hi = mid
    } else {
      lo = mid + 1
    }
  }
  const next = sorted.slice()
  next.splice(lo, 0, row)
  return next
}

export function matchesDeltaFilter(
  record: DbRecord,
  filter: Record<string, unknown> | null | undefined,
): 'match' | 'no-match' | 'unknown' {
  if (!filter || typeof filter !== 'object') return 'match'
  const entries = Object.entries(filter)
  if (entries.length === 0) return 'match'
  for (const [k, v] of entries) {
    if (v === undefined || v === null || v === '') continue
    if (k === '$and') {
      if (!Array.isArray(v)) return 'unknown'
      for (const item of v) {
        if (!item || typeof item !== 'object') return 'unknown'
        const res = matchesDeltaFilter(record, item as Record<string, unknown>)
        if (res !== 'match') return res
      }
      continue
    }
    if (k === '$or') {
      if (!Array.isArray(v)) return 'unknown'
      let sawUnknown = false
      let matched = false
      for (const item of v) {
        if (!item || typeof item !== 'object') {
          sawUnknown = true
          continue
        }
        const res = matchesDeltaFilter(record, item as Record<string, unknown>)
        if (res === 'match') {
          matched = true
          break
        }
        if (res === 'unknown') sawUnknown = true
      }
      if (!matched) return sawUnknown ? 'unknown' : 'no-match'
      continue
    }
    if (k.startsWith('$')) return 'unknown'
    if (typeof v === 'object') return 'unknown'
    const actual = record[k]
    if (Array.isArray(actual)) {
      if (!actual.some((el) => Object.is(el, v) || String(el) === String(v))) return 'no-match'
    } else if (!Object.is(actual, v) && String(actual ?? '') !== String(v)) {
      return 'no-match'
    }
  }
  return 'match'
}

/**
 * 判断一条 SSE/WS 增量补丁是否可以直接在当前视图内存中原地更新（0 HTTP 回源）：
 * - delete：始终允许原地移除并扣减 total（含分页表，不强制触发全量 HTTP reload）
 * - create：无搜索/分组/复杂服务端过滤时，若记录匹配当前视图筛选且落入已加载窗口，原地按排序位置插入
 * - update：
 *   - 改动字段不命中筛选/分组/父子关系字段
 *   - 若改动字段命中排序字段（如默认的 `updatedAt`），只要新位置仍在当前已加载窗口内，允许原地 patch + 二分重排！
 */
export function canApplyDeltaInPlace(delta: ExtendedRecordDelta, ctx: DeltaViewContext): boolean {
  if (!delta.collection || delta.collection !== ctx.dataPath) return false
  const offset = Math.max(0, ctx.offset ?? 0)
  const sorts = resolveDeltaSorts(ctx)

  if (delta.op === 'delete') {
    // Paginated tables can decrement total & splice locally without forcing a full HTTP reload.
    return true
  }

  if (delta.op === 'create') {
    if (ctx.q && ctx.q.trim().length > 0) return false
    if (ctx.groupBy) return false
    if (ctx.treeOn && ctx.parentField && delta.record[ctx.parentField]) return false
    if (matchesDeltaFilter(delta.record, ctx.filter) !== 'match') return false
    const fullyLoaded = offset === 0 && ctx.total <= ctx.records.length
    if (fullyLoaded) return true
    if (offset > 0) return false
    if (!ctx.records.length || !sorts.length) return true
    const tail = ctx.records[ctx.records.length - 1]!
    return compareRecordsBySorts(delta.record, tail, sorts) <= 0
  }

  // op === 'update'
  const existingIdx = ctx.records.findIndex((row) => String(row.id) === delta.recordId)
  const inRecords = existingIdx >= 0
  const isDetail = Boolean(ctx.detailId && ctx.detailId === delta.recordId)
  if (!inRecords && !isDetail) return false
  if (ctx.q && ctx.q.trim().length > 0) return false

  const patchKeys = Object.keys(delta.patch)
  if (patchKeys.length === 0) return true

  const hardAffectedKeys = new Set<string>()
  collectFilterKeys(ctx.filter, hardAffectedKeys)
  if (ctx.groupBy) hardAffectedKeys.add(ctx.groupBy)
  if (ctx.treeOn && ctx.parentField) hardAffectedKeys.add(ctx.parentField)

  for (const key of patchKeys) {
    if (hardAffectedKeys.has(key)) return false
  }

  const sortKeys = new Set<string>()
  for (const rule of sorts) {
    if (rule.field) sortKeys.add(rule.field)
  }
  const touchesSort = patchKeys.some((key) => sortKeys.has(key))
  if (!touchesSort) return true

  // Sort field (e.g. updatedAt) was mutated: allow local binary reposition when safely inside loaded window.
  const fullyLoaded = offset === 0 && ctx.total <= ctx.records.length
  if (fullyLoaded) return true
  if (!inRecords) return false

  const patchedRow: DbRecord = { ...ctx.records[existingIdx]!, ...delta.patch }
  const first = ctx.records[0]!
  const last = ctx.records[ctx.records.length - 1]!
  if (offset === 0) {
    // On page 0 there are no pages above index 0, so anything sorting <= tail stays in window.
    return compareRecordsBySorts(patchedRow, last, sorts) <= 0
  }
  return (
    compareRecordsBySorts(patchedRow, first, sorts) >= 0 &&
    compareRecordsBySorts(patchedRow, last, sorts) <= 0
  )
}

export function patchRecordsWithDelta<T extends DbRecord>(
  records: readonly T[],
  delta: ExtendedRecordDelta,
  sortOpts?: DeltaSortOptions,
): { next: T[]; changed: boolean; removed: boolean; added: boolean } {
  if (delta.op === 'delete') {
    const idx = records.findIndex((row) => String(row.id) === delta.recordId)
    if (idx < 0) return { next: records as T[], changed: false, removed: false, added: false }
    const next = records.filter((_, i) => i !== idx)
    return { next, changed: true, removed: true, added: false }
  }

  const sorts = resolveDeltaSorts(sortOpts)

  if (delta.op === 'create') {
    const existingIdx = records.findIndex((row) => String(row.id) === delta.recordId)
    if (existingIdx >= 0) {
      const merged = { ...records[existingIdx]!, ...delta.record } as T
      const without = records.filter((_, i) => i !== existingIdx)
      const next = sorts.length ? binaryInsertRecord(without, merged, sorts) : [merged, ...without]
      return { next, changed: true, removed: false, added: false }
    }
    const next = sorts.length
      ? binaryInsertRecord(records, delta.record as T, sorts)
      : ([delta.record as T, ...records] as T[])
    return { next, changed: true, removed: false, added: true }
  }

  const idx = records.findIndex((row) => String(row.id) === delta.recordId)
  if (idx < 0) return { next: records as T[], changed: false, removed: false, added: false }
  const existing = records[idx]!
  let dirty = false
  for (const [k, v] of Object.entries(delta.patch)) {
    if (!Object.is(existing[k], v)) {
      dirty = true
      break
    }
  }
  if (!dirty) return { next: records as T[], changed: false, removed: false, added: false }

  const patched = { ...existing, ...delta.patch } as T
  const touchesSort =
    sorts.length > 0 && sorts.some((rule) => Object.prototype.hasOwnProperty.call(delta.patch, rule.field))
  if (touchesSort) {
    const without = records.slice()
    without.splice(idx, 1)
    const next = binaryInsertRecord(without, patched, sorts)
    return { next, changed: true, removed: false, added: false }
  }
  const next = records.slice()
  next[idx] = patched
  return { next, changed: true, removed: false, added: false }
}
