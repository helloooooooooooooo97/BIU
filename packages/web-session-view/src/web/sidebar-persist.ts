import { useCallback } from 'react'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export const SIDEBAR_PERSIST = {
  collapsed: 'cordis.sidebar.collapsed',
  width: 'cordis.sidebar.width',
  inspectorOpen: 'cordis.inspector.open',
  inspectorWidth: 'cordis.inspector.width',
  viewsOpen: (id: string) => `cordis.sidebar.viewsOpen:${id}`,
} as const

export type SidebarPersistState = {
  values: Record<string, string>
  setValue: (key: string, value: string) => void
}

export const useSidebarPersistStore = create<SidebarPersistState>()(
  persist(
    (set) => ({
      values: {},
      setValue: (key, value) =>
        set((state) => ({
          values: { ...state.values, [key]: value },
        })),
    }),
    {
      name: 'cordis.sidebar.persist',
      partialize: (state) => ({ values: state.values }),
    },
  ),
)

export function getSidebarPersist(key: string): string | null {
  return useSidebarPersistStore.getState().values[key] ?? null
}

export function setSidebarPersist(key: string, value: string) {
  useSidebarPersistStore.getState().setValue(key, value)
}

export function useSidebarPersistedState(key: string, fallback: string) {
  const stored = useSidebarPersistStore((state) => state.values[key])
  const set = useCallback((next: string) => setSidebarPersist(key, next), [key])
  return [stored ?? fallback, set] as const
}
