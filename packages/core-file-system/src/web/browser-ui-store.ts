import { create } from 'zustand'

export type DockTipState = {
  text: string
  anchor: HTMLElement
} | null

type BrowserUiState = {
  dockTip: DockTipState
  hoveredRowByPane: Record<string, string | null>
}

/**
 * 高频瞬态 UI 状态切片（Zustand）：
 * 将悬浮提示、行悬停等高频交互状态与 4,800 行 CollectionBrowser 主状态解耦，
 * 指针扫过表格时仅命中精确 selector 的轻量组件，主表零重渲染。
 */
export const useBrowserUiStore = create<BrowserUiState>(() => ({
  dockTip: null,
  hoveredRowByPane: {},
}))

export function setDockTip(next: DockTipState) {
  const prev = useBrowserUiStore.getState().dockTip
  if (prev === next) return
  if (prev && next && prev.anchor === next.anchor && prev.text === next.text) return
  useBrowserUiStore.setState({ dockTip: next })
}

export function clearDockTip() {
  if (useBrowserUiStore.getState().dockTip === null) return
  useBrowserUiStore.setState({ dockTip: null })
}

export function setPaneHoveredRow(paneKey: string, rowId: string | null) {
  if (!paneKey) return
  const prev = useBrowserUiStore.getState().hoveredRowByPane
  if ((prev[paneKey] ?? null) === rowId) return
  useBrowserUiStore.setState({
    hoveredRowByPane: { ...prev, [paneKey]: rowId },
  })
}

export function clearPaneHoveredRow(paneKey: string) {
  if (!paneKey) return
  const prev = useBrowserUiStore.getState().hoveredRowByPane
  if (!(paneKey in prev)) return
  const next = { ...prev }
  delete next[paneKey]
  useBrowserUiStore.setState({ hoveredRowByPane: next })
}

export function useDockTip(): DockTipState {
  return useBrowserUiStore((s) => s.dockTip)
}

export function usePaneHoveredRow(paneKey: string): string | null {
  return useBrowserUiStore((s) => s.hoveredRowByPane[paneKey] ?? null)
}
