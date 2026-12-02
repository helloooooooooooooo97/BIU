import { createStore, type StoreApi } from 'zustand/vanilla'
import type { DbRecord, FsdbRecordDelta } from '@biu/type-file-system'
import type { GroupBucket } from './fields.ts'
import type { StatResult } from './browser-list-cache.ts'
import { patchRecordsWithDelta } from './delta-sync.ts'

export interface BrowserDataState {
  stat: StatResult | null
  items: DbRecord[]
  total: number
  groupBuckets: GroupBucket[]
  error: string
  page: number
}

export interface BrowserDataActions {
  setStat: (next: StatResult | null | ((prev: StatResult | null) => StatResult | null)) => void
  setItems: (next: DbRecord[] | ((prev: DbRecord[]) => DbRecord[])) => void
  setTotal: (next: number | ((prev: number) => number)) => void
  setGroupBuckets: (next: GroupBucket[] | ((prev: GroupBucket[]) => GroupBucket[])) => void
  setError: (next: string | ((prev: string) => string)) => void
  setPage: (next: number | ((prev: number) => number)) => void
  hydrateFromCache: (snap: {
    stat?: StatResult | null
    items?: DbRecord[]
    total?: number
    groupBuckets?: GroupBucket[]
  } | null) => void
  applyRecordDelta: (delta: FsdbRecordDelta, hasGrouping: boolean) => boolean
}

export type BrowserDataStore = StoreApi<BrowserDataState & BrowserDataActions>

function resolveUpdater<T>(next: T | ((prev: T) => T), prev: T): T {
  return typeof next === 'function' ? (next as (p: T) => T)(prev) : next
}

/**
 * 纯 TS 无头数据状态机（Headless Browser Data Store）：
 * 集中管理集合列表快照、总数、分组桶、错误态与页码，支持原子缓存水合与 SSE 增量原地更新。
 */
export function createBrowserDataStore(initial: Partial<BrowserDataState> = {}): BrowserDataStore {
  return createStore<BrowserDataState & BrowserDataActions>((set, get) => ({
    stat: initial.stat ?? null,
    items: initial.items ?? [],
    total: initial.total ?? 0,
    groupBuckets: initial.groupBuckets ?? [],
    error: initial.error ?? '',
    page: initial.page ?? 0,

    setStat: (next) => {
      const prev = get().stat
      const val = resolveUpdater(next, prev)
      if (!Object.is(prev, val)) set({ stat: val })
    },
    setItems: (next) => {
      const prev = get().items
      const val = resolveUpdater(next, prev)
      if (!Object.is(prev, val)) set({ items: val })
    },
    setTotal: (next) => {
      const prev = get().total
      const val = resolveUpdater(next, prev)
      if (!Object.is(prev, val)) set({ total: val })
    },
    setGroupBuckets: (next) => {
      const prev = get().groupBuckets
      const val = resolveUpdater(next, prev)
      if (!Object.is(prev, val)) set({ groupBuckets: val })
    },
    setError: (next) => {
      const prev = get().error
      const val = resolveUpdater(next, prev)
      if (!Object.is(prev, val)) set({ error: val })
    },
    setPage: (next) => {
      const prev = get().page
      const val = resolveUpdater(next, prev)
      if (!Object.is(prev, val)) set({ page: val })
    },
    hydrateFromCache: (snap) => {
      set({
        items: snap?.items ?? [],
        stat: snap?.stat ?? null,
        total: snap?.total ?? 0,
        groupBuckets: snap?.groupBuckets ?? [],
        error: '',
        page: 0,
      })
    },
    applyRecordDelta: (delta, hasGrouping) => {
      const cur = get()
      const patched = patchRecordsWithDelta(cur.items, delta)
      let nextBuckets = cur.groupBuckets
      let bucketsChanged = false
      if (hasGrouping && cur.groupBuckets.length) {
        nextBuckets = cur.groupBuckets.map((bucket) => {
          const res = patchRecordsWithDelta(bucket.rows, delta)
          if (!res.changed) return bucket
          bucketsChanged = true
          return {
            ...bucket,
            rows: res.next,
            ...(res.removed && bucket.total != null ? { total: Math.max(0, bucket.total - 1) } : {}),
          }
        })
      }
      if (!patched.changed && !bucketsChanged) return false
      const hadRow = cur.items.some((row) => String(row.id) === delta.recordId)
      set({
        ...(patched.changed ? { items: patched.next } : {}),
        ...(delta.op === 'delete' && hadRow ? { total: Math.max(0, cur.total - 1) } : {}),
        ...(bucketsChanged ? { groupBuckets: nextBuckets } : {}),
      })
      return true
    },
  }))
}
