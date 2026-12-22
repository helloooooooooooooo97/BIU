import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export const SIDEBAR_PROJECT_COLLAPSE_KEY = 'cordis.sidebar.projectCollapsed'

export type SidebarCollapseState = {
  collapsed: Record<string, boolean>
  toggle: (key: string) => void
  expand: (key: string) => void
  setCollapsed: (key: string, collapsed: boolean) => void
}

export const useSidebarCollapseStore = create<SidebarCollapseState>()(
  persist(
    (set) => ({
      collapsed: {},
      toggle: (key) =>
        set((state) => ({
          collapsed: { ...state.collapsed, [key]: !state.collapsed[key] },
        })),
      expand: (key) =>
        set((state) => {
          if (!state.collapsed[key]) return state
          return { collapsed: { ...state.collapsed, [key]: false } }
        }),
      setCollapsed: (key, collapsed) =>
        set((state) => {
          if (key in state.collapsed && Boolean(state.collapsed[key]) === collapsed) return state
          return { collapsed: { ...state.collapsed, [key]: collapsed } }
        }),
    }),
    {
      name: SIDEBAR_PROJECT_COLLAPSE_KEY,
      partialize: (state) => ({ collapsed: state.collapsed }),
    },
  ),
)
