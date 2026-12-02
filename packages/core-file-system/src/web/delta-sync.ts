import type { DbRecord, FsdbRecordDelta } from '@biu/type-file-system'

export interface DeltaViewContext {
  dataPath: string
  q?: string
  filter?: Record<string, unknown> | null
  sortField?: string
  sorts?: ReadonlyArray<{ field: string; dir: 'asc' | 'desc' }>
  groupBy?: string
  parentField?: string
  treeOn?: boolean
  records: readonly DbRecord[]
  total: number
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

/**
 * 判断一条 SSE 增量补丁是否可以直接在当前视图内存中原地更新（0 HTTP 回源）：
 * - update：改动字段不命中当前筛选/搜索/排序/分组/父子关系字段，且记录已在当前列表或详情打开中
 * - delete：记录在当前列表中，且不存在后续分页需要从服务端顶补
 */
export function canApplyDeltaInPlace(delta: FsdbRecordDelta, ctx: DeltaViewContext): boolean {
  if (!delta.collection || delta.collection !== ctx.dataPath) return false
  const inRecords = ctx.records.some((row) => String(row.id) === delta.recordId)
  const isDetail = Boolean(ctx.detailId && ctx.detailId === delta.recordId)

  if (delta.op === 'delete') {
    if (!inRecords && !isDetail) return true
    // 若当前页已满且后方还有更多分页记录，先乐观移除后仍应允许补齐尾行
    const hasMorePages = ctx.total > ctx.records.length
    return !hasMorePages
  }

  // op === 'update'
  if (!inRecords && !isDetail) return false
  if (ctx.q && ctx.q.trim().length > 0) return false

  const patchKeys = Object.keys(delta.patch)
  if (patchKeys.length === 0) return true

  const affectedKeys = new Set<string>()
  collectFilterKeys(ctx.filter, affectedKeys)
  if (ctx.sortField) affectedKeys.add(ctx.sortField)
  for (const rule of ctx.sorts ?? []) {
    if (rule.field) affectedKeys.add(rule.field)
  }
  if (ctx.groupBy) affectedKeys.add(ctx.groupBy)
  if (ctx.treeOn && ctx.parentField) affectedKeys.add(ctx.parentField)

  for (const key of patchKeys) {
    if (affectedKeys.has(key)) return false
  }
  return true
}

export function patchRecordsWithDelta<T extends DbRecord>(
  records: readonly T[],
  delta: FsdbRecordDelta,
): { next: T[]; changed: boolean; removed: boolean } {
  if (delta.op === 'delete') {
    const idx = records.findIndex((row) => String(row.id) === delta.recordId)
    if (idx < 0) return { next: records as T[], changed: false, removed: false }
    const next = records.filter((_, i) => i !== idx)
    return { next, changed: true, removed: true }
  }
  const idx = records.findIndex((row) => String(row.id) === delta.recordId)
  if (idx < 0) return { next: records as T[], changed: false, removed: false }
  const existing = records[idx]!
  let dirty = false
  for (const [k, v] of Object.entries(delta.patch)) {
    if (!Object.is(existing[k], v)) {
      dirty = true
      break
    }
  }
  if (!dirty) return { next: records as T[], changed: false, removed: false }
  const next = records.slice()
  next[idx] = { ...existing, ...delta.patch } as T
  return { next, changed: true, removed: false }
}
