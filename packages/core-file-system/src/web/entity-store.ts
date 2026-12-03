import { create } from 'zustand'
import type { DbRecord } from '@biu/type-file-system'
import { registerWorkspaceCache } from './workspace-client-store.ts'

const MAX_ENTITIES = 2000

export type EntityStoreState = {
  byPath: Record<string, DbRecord>
  order: string[]
}

function normalizePath(path: string): string {
  const trimmed = String(path ?? '').trim()
  if (!trimmed) return ''
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withSlash.replace(/\/+$/, '')
}

export function entityKey(collectionPath: string, recordId: string): string {
  const col = normalizePath(collectionPath).replace(/\/+$/, '')
  const id = String(recordId ?? '').trim()
  if (!col || !id) return ''
  return `${col}/${id}`
}

function shallowEqualRecord(a: DbRecord | undefined, b: DbRecord): boolean {
  if (!a) return false
  if (a === b) return true
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysB.length; i += 1) {
    const k = keysB[i]!
    if (!Object.is(a[k], b[k])) return false
  }
  return true
}

export const useEntityStore = create<EntityStoreState>(() => ({
  byPath: {},
  order: [],
}))

function trimOrder(byPath: Record<string, DbRecord>, order: string[]): string[] {
  if (order.length <= MAX_ENTITIES) return order
  const dropCount = order.length - MAX_ENTITIES
  const kept = order.slice(dropCount)
  const keptSet = new Set(kept)
  for (let i = 0; i < dropCount; i += 1) {
    const key = order[i]!
    if (!keptSet.has(key)) delete byPath[key]
  }
  return kept
}

export function peekEntity(path: string): DbRecord | undefined {
  const key = normalizePath(path)
  if (!key) return undefined
  return useEntityStore.getState().byPath[key]
}

export function upsertEntity(pathOrCollection: string, row: DbRecord) {
  if (!row?.id) return
  const normalized = normalizePath(pathOrCollection)
  const key = normalized.split('/').filter(Boolean).length >= 2 ? normalized : entityKey(normalized, String(row.id))
  if (!key) return
  const prev = useEntityStore.getState()
  const existing = prev.byPath[key]
  const merged = existing ? { ...existing, ...row } : row
  if (shallowEqualRecord(existing, merged)) return
  const nextByPath = { ...prev.byPath, [key]: merged }
  const nextOrder = existing ? prev.order : trimOrder(nextByPath, [...prev.order, key])
  useEntityStore.setState({ byPath: nextByPath, order: nextOrder })
}

export function upsertEntities(collectionPath: string, rows: Array<DbRecord & { path?: string }>) {
  if (!rows.length) return
  const col = normalizePath(collectionPath).replace(/\/+$/, '')
  const prev = useEntityStore.getState()
  let nextByPath: Record<string, DbRecord> | null = null
  let nextOrder: string[] | null = null
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (!row?.id) continue
    const key = typeof row.path === 'string' && row.path.trim().split('/').filter(Boolean).length >= 2
      ? normalizePath(row.path)
      : entityKey(col, String(row.id))
    if (!key) continue
    const currentMap = nextByPath ?? prev.byPath
    const existing = currentMap[key]
    const merged = existing ? { ...existing, ...row } : row
    if (shallowEqualRecord(existing, merged)) continue
    if (!nextByPath) nextByPath = { ...prev.byPath }
    nextByPath[key] = merged
    if (!existing) {
      if (!nextOrder) nextOrder = [...prev.order]
      nextOrder.push(key)
    }
  }
  if (!nextByPath) return
  const finalOrder = nextOrder ? trimOrder(nextByPath, nextOrder) : prev.order
  useEntityStore.setState({ byPath: nextByPath, order: finalOrder })
}

export function patchEntity(path: string, patch: Record<string, unknown>) {
  const key = normalizePath(path)
  if (!key) return
  const prev = useEntityStore.getState()
  const existing = prev.byPath[key]
  if (!existing) return
  const merged = { ...existing, ...patch } as DbRecord
  if (shallowEqualRecord(existing, merged)) return
  useEntityStore.setState({
    byPath: { ...prev.byPath, [key]: merged },
    order: prev.order,
  })
}

export function removeEntity(path: string) {
  const key = normalizePath(path)
  if (!key) return
  const prev = useEntityStore.getState()
  if (!(key in prev.byPath)) return
  const nextByPath = { ...prev.byPath }
  delete nextByPath[key]
  useEntityStore.setState({
    byPath: nextByPath,
    order: prev.order.filter((item) => item !== key),
  })
}

export function removeEntities(paths: string[]) {
  if (!paths.length) return
  const gone = new Set<string>()
  for (const path of paths) {
    const key = normalizePath(path)
    if (key) gone.add(key)
  }
  if (!gone.size) return
  const prev = useEntityStore.getState()
  let changed = false
  for (const key of gone) {
    if (key in prev.byPath) {
      changed = true
      break
    }
  }
  if (!changed) return
  const nextByPath = { ...prev.byPath }
  for (const key of gone) delete nextByPath[key]
  useEntityStore.setState({
    byPath: nextByPath,
    order: prev.order.filter((item) => !gone.has(item)),
  })
}

export function invalidateEntityPrefix(prefixPath: string) {
  const key = normalizePath(prefixPath)
  if (!key) {
    clearEntityStore()
    return
  }
  const prev = useEntityStore.getState()
  const prefix = `${key}/`
  let changed = false
  const nextByPath: Record<string, DbRecord> = {}
  const nextOrder: string[] = []
  for (const k of Object.keys(prev.byPath)) {
    if (k === key || k.startsWith(prefix)) {
      changed = true
      continue
    }
    nextByPath[k] = prev.byPath[k]!
  }
  if (!changed) return
  for (const k of prev.order) {
    if (k in nextByPath) nextOrder.push(k)
  }
  useEntityStore.setState({ byPath: nextByPath, order: nextOrder })
}

export function clearEntityStore() {
  const prev = useEntityStore.getState()
  if (!prev.order.length && !Object.keys(prev.byPath).length) return
  useEntityStore.setState({ byPath: {}, order: [] })
}

/** 细粒度单记录订阅：仅当该条记录发生实质字段变化时才触发对应组件重渲染。 */
export function useEntity(path: string): DbRecord | undefined {
  const key = normalizePath(path)
  return useEntityStore((state) => (key ? state.byPath[key] : undefined))
}

/** 非 React 精确订阅：用于跨分屏面板 0ms 同步同一条记录的变更。 */
export function subscribeEntity(path: string, listener: (row: DbRecord) => void): () => void {
  const key = normalizePath(path)
  if (!key) return () => {}
  let last = useEntityStore.getState().byPath[key]
  return useEntityStore.subscribe((state) => {
    const next = state.byPath[key]
    if (next && next !== last) {
      last = next
      listener(next)
    }
  })
}

registerWorkspaceCache('fsdb-entity-store', clearEntityStore)
