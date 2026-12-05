import { useCallback } from 'react'
import { create } from 'zustand'
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware'
import { readStorageString, removeStorageKey, writeStorageString } from '@biu/biu-ui/client-storage'

const WRITE_MS = 120
const SIDEBAR_PERSIST_STORE_NAME = 'cordis.sidebar.persist'

export const SIDEBAR_PERSIST = {
  collapsed: 'cordis.sidebar.collapsed',
  width: 'cordis.sidebar.width',
  inspectorOpen: 'cordis.inspector.open',
  inspectorWidth: 'cordis.inspector.width',
  viewsOpen: (id: string) => `cordis.sidebar.viewsOpen:${id}`,
} as const

const STATIC_PERSIST_KEYS = [
  SIDEBAR_PERSIST.collapsed,
  SIDEBAR_PERSIST.width,
  SIDEBAR_PERSIST.inspectorOpen,
  SIDEBAR_PERSIST.inspectorWidth,
] as const

const VIEWS_OPEN_PREFIX = 'cordis.sidebar.viewsOpen:'
const LEGACY_FAV_OPEN = 'fsdb.favOpen'

const pending = new Map<string, string>()
const dirtyKeys = new Set<string>()
let timer: ReturnType<typeof setTimeout> | null = null

function hasLocalStorage(): boolean {
  try {
    return typeof localStorage !== 'undefined'
  } catch {
    return false
  }
}

function scheduleFlush(writer: (key: string, value: string) => void) {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    for (const [name, next] of pending) {
      try {
        writer(name, next)
      } catch {
        /* ignore quota */
      }
    }
    pending.clear()
  }, WRITE_MS)
}

export type SidebarPersistState = {
  values: Record<string, string>
  setValue: (key: string, value: string) => void
}

/**
 * Zustand `persist` `StateStorage` 适配器：
 * - 以原有独立 localStorage key 落盘，兼容既有用户配置与 `sidebar-collapse-store`；
 * - 120ms 写合并防抖，避免高频拖拽/折叠同步阻塞 localStorage。
 */
export function createSidebarPersistStorage(
  base?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
): StateStorage {
  const readKey = (key: string): string | null => {
    if (base) return base.getItem(key)
    if (!hasLocalStorage()) return null
    return readStorageString(key)
  }
  const writeKey = (key: string, value: string) => {
    if (base) {
      base.setItem(key, value)
      return
    }
    if (!hasLocalStorage()) return
    writeStorageString(key, value)
  }

  return {
    getItem: () => {
      if (!base && !hasLocalStorage()) return null
      const values: Record<string, string> = {}
      for (const key of STATIC_PERSIST_KEYS) {
        const hit = readKey(key)
        if (hit != null) values[key] = hit
      }
      return JSON.stringify({ state: { values }, version: 0 })
    },
    setItem: (_name, serialized) => {
      if (!base && !hasLocalStorage()) return
      let values: Record<string, string> = {}
      try {
        const parsed = JSON.parse(serialized) as { state?: { values?: Record<string, string> } }
        if (parsed?.state?.values && typeof parsed.state.values === 'object') {
          values = parsed.state.values
        }
      } catch {
        return
      }
      const keys = dirtyKeys.size ? [...dirtyKeys] : Object.keys(values)
      dirtyKeys.clear()
      let queued = false
      for (const key of keys) {
        if (key in values) {
          pending.set(key, values[key]!)
          queued = true
        }
      }
      if (queued) scheduleFlush(writeKey)
    },
    removeItem: (name) => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      pending.delete(name)
      if (base) base.removeItem(name)
      else if (hasLocalStorage()) removeStorageKey(name)
    },
  }
}

export const useSidebarPersistStore = create<SidebarPersistState>()(
  persist(
    (set) => ({
      values: {},
      setValue: (key, value) => {
        dirtyKeys.add(key)
        set((state) => ({
          values: { ...state.values, [key]: value },
        }))
      },
    }),
    {
      name: SIDEBAR_PERSIST_STORE_NAME,
      storage: createJSONStorage(() => createSidebarPersistStorage()),
      partialize: (state) => ({ values: state.values }),
    },
  ),
)

/** 侧栏持久化的唯一 localStorage 入口；带写合并与旧 key 迁移。 */
export function getSidebarPersist(key: string): string | null {
  if (!hasLocalStorage()) return null
  const queued = pending.get(key)
  if (queued !== undefined) return queued
  const live = readStorageString(key)
  if (live != null) return live
  if (key.startsWith(VIEWS_OPEN_PREFIX)) {
    const old = readStorageString(`fsdb.viewsOpen:${key.slice(VIEWS_OPEN_PREFIX.length)}`)
    if (old != null) {
      setSidebarPersist(key, old)
      return old
    }
  }
  return null
}

export function setSidebarPersist(key: string, value: string) {
  pending.set(key, value)
  useSidebarPersistStore.getState().setValue(key, value)
}

/** 旧 `fsdb.favOpen`：`'0'` 表示收起。读一次后删掉，交给折叠 store。 */
export function takeLegacyFavCollapsed(): boolean | null {
  if (!hasLocalStorage()) return null
  const old = readStorageString(LEGACY_FAV_OPEN)
  if (old == null) return null
  removeStorageKey(LEGACY_FAV_OPEN)
  return old === '0'
}

export function useSidebarPersistedState(key: string, fallback: string) {
  const stored = useSidebarPersistStore((state) => state.values[key])
  const value = hasLocalStorage() ? (getSidebarPersist(key) ?? fallback) : (stored ?? fallback)
  const set = useCallback(
    (next: string) => {
      setSidebarPersist(key, next)
    },
    [key],
  )
  return [value, set] as const
}
