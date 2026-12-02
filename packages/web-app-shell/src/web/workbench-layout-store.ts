import { createStore, type StoreApi } from 'zustand/vanilla'
import { readStorageString, writeStorageStringDeferred } from '@biu/biu-ui/client-storage'
import { normalizeInspectorBind, type SessionInspectorBind } from '@biu/type-session'
import { orderOpenedTabsWithPinned } from './workbench-store.ts'
import {
  ROOT_LEAF_ID,
  addOrActivateTabInLeaf,
  allOpenedTabs,
  closeLeafInTree,
  closeTabInTree,
  collapseToSingleLeaf,
  computeSplitLayout,
  createSingleLeaf,
  findLeaf,
  findLeafByTab,
  isSplitTree,
  listLeaves,
  moveTabToLeaf,
  moveTabToSplitEdge,
  normalizeSplitTree,
  openTabInRightSplit,
  replaceTabInLeaf,
  setLeafActiveTab,
  setSplitRatio as applySplitRatio,
  splitLeaf,
  updateLeaf,
  type PaneDropZone,
  type SplitDirection,
  type SplitNode,
} from './workbench-split-tree.ts'
import type { TabContextMenuState } from './workbench-split-view.tsx'

export const WORKBENCH_CATALOG_TAB_ID = 'catalog'
export const LOCAL_WORKBENCH_BIND_KEY = 'biu.inspector.bind'
const SPLIT_TREE_STORAGE_PREFIX = 'biu.inspector.splitTree.'

export function readLocalWorkbenchBind(key = LOCAL_WORKBENCH_BIND_KEY): SessionInspectorBind | undefined {
  try {
    const raw = readStorageString(key)
    if (!raw) return undefined
    return normalizeInspectorBind(JSON.parse(raw))
  } catch {
    return undefined
  }
}

export function writeLocalWorkbenchBind(bind: SessionInspectorBind, key = LOCAL_WORKBENCH_BIND_KEY) {
  try {
    writeStorageStringDeferred(key, JSON.stringify(bind))
  } catch {
    /* ignore */
  }
}

export function readStoredSplitTree(contextKey: string, validOpened: string[], fallbackTab: string): SplitNode {
  try {
    const raw = readStorageString(`${SPLIT_TREE_STORAGE_PREFIX}${contextKey}`)
    if (raw) {
      return normalizeSplitTree(JSON.parse(raw), validOpened, fallbackTab)
    }
  } catch {
    /* ignore */
  }
  return createSingleLeaf(validOpened, fallbackTab)
}

export function writeStoredSplitTree(contextKey: string, tree: SplitNode) {
  try {
    writeStorageStringDeferred(`${SPLIT_TREE_STORAGE_PREFIX}${contextKey}`, JSON.stringify(tree))
  } catch {
    /* ignore */
  }
}

export function paintLiveSplitLayout(stage: HTMLElement | null, tree: SplitNode) {
  if (!stage) return
  const layout = computeSplitLayout(tree)
  for (const { leaf, rect } of layout.leaves) {
    const leafEl = stage.querySelector<HTMLElement>(`:scope > .inspector-split-leaf[data-leaf-id="${leaf.id}"]`)
    if (!leafEl) continue
    leafEl.style.left = `${(rect.left * 100).toFixed(4)}%`
    leafEl.style.top = `${(rect.top * 100).toFixed(4)}%`
    leafEl.style.width = `${(rect.width * 100).toFixed(4)}%`
    leafEl.style.height = `${(rect.height * 100).toFixed(4)}%`
  }
  for (const divider of layout.dividers) {
    const sashEl = stage.querySelector<HTMLElement>(`:scope > .inspector-split-sash[data-split-id="${divider.branchId}"]`)
    if (!sashEl) continue
    if (divider.direction === 'row') {
      sashEl.style.left = `${(divider.position * 100).toFixed(4)}%`
      sashEl.style.top = `${(divider.branchRect.top * 100).toFixed(4)}%`
      sashEl.style.height = `${(divider.branchRect.height * 100).toFixed(4)}%`
    } else {
      sashEl.style.top = `${(divider.position * 100).toFixed(4)}%`
      sashEl.style.left = `${(divider.branchRect.left * 100).toFixed(4)}%`
      sashEl.style.width = `${(divider.branchRect.width * 100).toFixed(4)}%`
    }
  }
}

export function normalizeTreePins(tree: SplitNode, rawPinned: readonly string[]) {
  const pinnedSet = new Set(rawPinned)
  let nextTree = tree
  for (const leaf of listLeaves(tree)) {
    const ordered = orderOpenedTabsWithPinned(leaf.opened, rawPinned).opened
    if (ordered.length !== leaf.opened.length || ordered.some((id, idx) => id !== leaf.opened[idx])) {
      nextTree = updateLeaf(nextTree, leaf.id, (cur) => ({ ...cur, opened: ordered }))
    }
  }
  const nextOpened = allOpenedTabs(nextTree)
  const nextPinned = nextOpened.filter((id) => pinnedSet.has(id))
  return { tree: nextTree, opened: nextOpened, pinned: nextPinned }
}

export interface WorkbenchTabDropIndicator {
  leafId: string
  id: string
  position: 'before' | 'after'
}

export interface WorkbenchStageDropTarget {
  leafId: string
  zone: PaneDropZone
}

export interface WorkbenchCommitSnapshot {
  tree: SplitNode
  focusedLeafId: string
  opened: string[]
  pinned: string[]
  activeTab: string
}

export interface WorkbenchLayoutState {
  splitTree: SplitNode
  focusedLeafId: string
  pinned: string[]
  draggingTabId: string | null
  dropIndicator: WorkbenchTabDropIndicator | null
  stageDropTarget: WorkbenchStageDropTarget | null
  tabContextMenu: TabContextMenuState | null

  /** 原子提交分屏树 + 焦点分栏 + 置顶列表，返回归一化后的快照供宿主持久化/广播 */
  commitTree: (
    rawTree: SplitNode,
    nextFocusedLeafId?: string,
    opts?: { pinned?: string[] },
  ) => WorkbenchCommitSnapshot
  /** 仅切换焦点分栏；若无变化返回 null */
  focusLeaf: (leafId: string) => { leafId: string; activeTab: string } | null
  /** 激活指定分栏内的标签页 */
  setTabInLeaf: (leafId: string, nextTab: string) => WorkbenchCommitSnapshot
  /** 在标签所属分栏（或当前焦点分栏）内激活标签页 */
  setTab: (nextTab: string) => WorkbenchCommitSnapshot
  /** 打开或激活标签（支持 split='right' 拆出右分栏） */
  openOrActivateTab: (
    sourceLeafId: string,
    tabId: string,
    split?: 'right',
    catalogTabId?: string,
  ) => WorkbenchCommitSnapshot
  /** 在目标分栏中替换或新增标签 */
  replaceTabInLeaf: (leafId: string, oldTabId: string, newTabId: string) => WorkbenchCommitSnapshot
  /** 在目标分栏中新建数据目录标签页 */
  addCatalogTab: (
    targetLeafId: string,
    instanceId: string,
    isAbandoned?: (id: string) => boolean,
    catalogTabId?: string,
  ) => WorkbenchCommitSnapshot
  /** 置顶或取消置顶标签 */
  togglePinTab: (leafId: string, tabId: string) => WorkbenchCommitSnapshot
  /** 在同一分栏内复制标签到紧邻位置 */
  duplicateTabInLeaf: (leafId: string, sourceTabId: string, cloneId: string) => WorkbenchCommitSnapshot
  /** 按方向拆出新分栏并放入克隆标签 */
  splitLeafWithClone: (
    leafId: string,
    direction: SplitDirection,
    cloneId: string,
    catalogTabId?: string,
  ) => WorkbenchCommitSnapshot
  /** 将指定标签移动拆分到目标方向的新分栏 */
  splitLeafMove: (leafId: string, tabId: string, direction: SplitDirection) => WorkbenchCommitSnapshot
  /** 关闭单个未置顶标签；若被置顶则返回 null */
  closeTab: (tabId: string) => { snapshot: WorkbenchCommitSnapshot; removed: string[] } | null
  /** 关闭分栏内除指定标签和置顶标签外的其他标签 */
  closeOtherTabsInLeaf: (leafId: string, keepTabId: string) => { snapshot: WorkbenchCommitSnapshot; removed: string[] } | null
  /** 关闭分栏内右侧所有未置顶标签 */
  closeTabsToRightInLeaf: (leafId: string, pivotTabId: string) => { snapshot: WorkbenchCommitSnapshot; removed: string[] } | null
  /** 关闭整个分栏 */
  closeLeaf: (leafId: string) => { snapshot: WorkbenchCommitSnapshot; removedTabs: string[] }
  /** 合并所有分栏为单一分栏 */
  collapseSplits: () => WorkbenchCommitSnapshot
  /** 调整分割线比例；无变化返回 null */
  setSplitRatio: (branchId: string, ratio: number) => SplitNode | null
  /** 拖拽标签到另一标签前后 */
  dropTabOnTab: (
    sourceId: string,
    targetLeafId: string,
    targetId: string,
    position: 'before' | 'after',
  ) => WorkbenchCommitSnapshot | null
  /** 拖拽标签到分栏舞台热区（center 合并或边缘拆栏） */
  dropTabOnStage: (sourceId: string, targetLeafId: string, zone: PaneDropZone) => WorkbenchCommitSnapshot | null

  setDraggingTabId: (id: string | null) => void
  setDropIndicator: (
    next:
      | WorkbenchTabDropIndicator
      | null
      | ((prev: WorkbenchTabDropIndicator | null) => WorkbenchTabDropIndicator | null),
  ) => void
  setStageDropTarget: (
    next:
      | WorkbenchStageDropTarget
      | null
      | ((prev: WorkbenchStageDropTarget | null) => WorkbenchStageDropTarget | null),
  ) => void
  setTabContextMenu: (menu: TabContextMenuState | null) => void
  clearTabDrag: () => void
}

export type WorkbenchLayoutStore = StoreApi<WorkbenchLayoutState>

/**
 * 纯 TypeScript 工作台分屏树与标签页状态机（Zustand Vanilla Store）。
 * 将树结构变更、置顶排序、标签关闭/拆分/拖拽逻辑与 React 视图彻底解耦，
 * 支持单测直接驱动与组件细粒度订阅。
 */
export function createWorkbenchLayoutStore(initial?: {
  splitTree?: SplitNode
  focusedLeafId?: string
  pinned?: string[]
}): WorkbenchLayoutStore {
  const initialTree = initial?.splitTree ?? createSingleLeaf([], '')
  const initialFocus = initial?.focusedLeafId ?? ROOT_LEAF_ID
  const initialPinned = initial?.pinned ?? []

  return createStore<WorkbenchLayoutState>()((set, get) => {
    const commitTree = (
      rawTree: SplitNode,
      nextFocusedLeafId?: string,
      opts?: { pinned?: string[] },
    ): WorkbenchCommitSnapshot => {
      const state = get()
      const normalized = normalizeTreePins(rawTree, opts?.pinned ?? state.pinned)
      const nextTree = normalized.tree
      const targetFocus =
        (nextFocusedLeafId && findLeaf(nextTree, nextFocusedLeafId)?.id) ||
        findLeaf(nextTree, state.focusedLeafId)?.id ||
        listLeaves(nextTree)[0]!.id
      const focusNode = findLeaf(nextTree, targetFocus) ?? listLeaves(nextTree)[0]!
      const snapshot: WorkbenchCommitSnapshot = {
        tree: nextTree,
        focusedLeafId: targetFocus,
        opened: normalized.opened,
        pinned: normalized.pinned,
        activeTab: focusNode.activeTab,
      }
      set({
        splitTree: nextTree,
        focusedLeafId: targetFocus,
        pinned: normalized.pinned,
      })
      return snapshot
    }

    const clearTabDrag = () => {
      set({
        draggingTabId: null,
        dropIndicator: null,
        stageDropTarget: null,
      })
    }

    return {
      splitTree: initialTree,
      focusedLeafId: initialFocus,
      pinned: initialPinned,
      draggingTabId: null,
      dropIndicator: null,
      stageDropTarget: null,
      tabContextMenu: null,

      commitTree,

      focusLeaf(leafId) {
        const state = get()
        const leaf = findLeaf(state.splitTree, leafId)
        if (!leaf) return null
        const prevLeaf = findLeaf(state.splitTree, state.focusedLeafId)
        if (state.focusedLeafId === leafId && prevLeaf?.activeTab === leaf.activeTab) return null
        set({ focusedLeafId: leafId })
        return { leafId, activeTab: leaf.activeTab }
      },

      setTabInLeaf(leafId, nextTab) {
        const nextTree = setLeafActiveTab(get().splitTree, leafId, nextTab)
        return commitTree(nextTree, leafId)
      },

      setTab(nextTab) {
        const state = get()
        const owner = nextTab ? findLeafByTab(state.splitTree, nextTab) : null
        const leafId = owner?.id ?? state.focusedLeafId
        const nextTree = setLeafActiveTab(state.splitTree, leafId, nextTab)
        return commitTree(nextTree, leafId)
      },

      openOrActivateTab(sourceLeafId, tabId, split, catalogTabId = WORKBENCH_CATALOG_TAB_ID) {
        const state = get()
        const { tree, leafId } =
          split === 'right'
            ? openTabInRightSplit(state.splitTree, sourceLeafId, tabId, catalogTabId)
            : addOrActivateTabInLeaf(state.splitTree, sourceLeafId, tabId)
        return commitTree(tree, leafId)
      },

      replaceTabInLeaf(leafId, oldTabId, newTabId) {
        const nextTree = replaceTabInLeaf(get().splitTree, leafId, oldTabId, newTabId)
        return commitTree(nextTree, leafId)
      },

      addCatalogTab(targetLeafId, instanceId, isAbandoned, catalogTabId = WORKBENCH_CATALOG_TAB_ID) {
        const state = get()
        const targetLeaf = findLeaf(state.splitTree, targetLeafId) ?? listLeaves(state.splitTree)[0]!
        const liveLeafOpened = isAbandoned
          ? targetLeaf.opened.filter((id) => !isAbandoned(id))
          : targetLeaf.opened
        const nextLeafOpened =
          liveLeafOpened.length === 0 && !isSplitTree(state.splitTree)
            ? [catalogTabId, instanceId]
            : [...liveLeafOpened, instanceId]
        const nextTree = updateLeaf(state.splitTree, targetLeaf.id, (leaf) => ({
          ...leaf,
          opened: nextLeafOpened,
          activeTab: instanceId,
        }))
        return commitTree(nextTree, targetLeaf.id)
      },

      togglePinTab(leafId, tabId) {
        const state = get()
        let baseTree = state.splitTree
        const leaf = findLeaf(baseTree, leafId) ?? listLeaves(baseTree)[0]!
        if (leaf.opened.length === 0) {
          baseTree = updateLeaf(baseTree, leaf.id, (cur) => ({
            ...cur,
            opened: [tabId],
            activeTab: tabId,
          }))
        } else if (!findLeafByTab(baseTree, tabId)) {
          baseTree = updateLeaf(baseTree, leaf.id, (cur) => ({
            ...cur,
            opened: [...cur.opened, tabId],
          }))
        }
        const nextPinned = state.pinned.includes(tabId)
          ? state.pinned.filter((id) => id !== tabId)
          : [...state.pinned, tabId]
        return commitTree(baseTree, leaf.id, { pinned: nextPinned })
      },

      duplicateTabInLeaf(leafId, sourceTabId, cloneId) {
        let baseTree = get().splitTree
        const leaf = findLeaf(baseTree, leafId) ?? listLeaves(baseTree)[0]!
        if (leaf.opened.length === 0) {
          baseTree = updateLeaf(baseTree, leaf.id, (cur) => ({
            ...cur,
            opened: [sourceTabId],
            activeTab: sourceTabId,
          }))
        }
        const nextTree = updateLeaf(baseTree, leaf.id, (cur) => {
          const idx = cur.opened.indexOf(sourceTabId)
          const nextOpened = [...cur.opened]
          nextOpened.splice(idx >= 0 ? idx + 1 : nextOpened.length, 0, cloneId)
          return { ...cur, opened: nextOpened, activeTab: cloneId }
        })
        return commitTree(nextTree, leaf.id)
      },

      splitLeafWithClone(leafId, direction, cloneId, catalogTabId = WORKBENCH_CATALOG_TAB_ID) {
        let baseTree = get().splitTree
        const leaf = findLeaf(baseTree, leafId) ?? listLeaves(baseTree)[0]!
        if (leaf.opened.length === 0) {
          baseTree = updateLeaf(baseTree, leaf.id, (cur) => ({
            ...cur,
            opened: [catalogTabId],
            activeTab: catalogTabId,
          }))
        }
        const { tree, newLeafId } = splitLeaf(baseTree, leaf.id, direction, cloneId, 'after')
        return commitTree(tree, newLeafId)
      },

      splitLeafMove(leafId, tabId, direction) {
        const edge = direction === 'row' ? 'right' : 'bottom'
        const next = moveTabToSplitEdge(get().splitTree, tabId, leafId, edge)
        return commitTree(next.tree, next.focusedLeafId)
      },

      closeTab(tabId) {
        const state = get()
        if (state.pinned.includes(tabId)) return null
        const closed = closeTabInTree(state.splitTree, tabId, state.focusedLeafId)
        const snapshot = commitTree(closed.tree, closed.focusedLeafId)
        return { snapshot, removed: [tabId] }
      },

      closeOtherTabsInLeaf(leafId, keepTabId) {
        const state = get()
        const leaf = findLeaf(state.splitTree, leafId)
        if (!leaf) return null
        const pinnedSet = new Set(state.pinned)
        const removed = leaf.opened.filter((id) => id !== keepTabId && !pinnedSet.has(id))
        if (!removed.length) return null
        let nextTree = state.splitTree
        let nextFocus = state.focusedLeafId
        for (const id of removed) {
          const res = closeTabInTree(nextTree, id, nextFocus)
          nextTree = res.tree
          nextFocus = res.focusedLeafId
        }
        const snapshot = commitTree(nextTree, leaf.id)
        return { snapshot, removed }
      },

      closeTabsToRightInLeaf(leafId, pivotTabId) {
        const state = get()
        const leaf = findLeaf(state.splitTree, leafId)
        if (!leaf) return null
        const idx = leaf.opened.indexOf(pivotTabId)
        if (idx < 0) return null
        const pinnedSet = new Set(state.pinned)
        const removed = leaf.opened.slice(idx + 1).filter((id) => !pinnedSet.has(id))
        if (!removed.length) return null
        let nextTree = state.splitTree
        let nextFocus = state.focusedLeafId
        for (const id of removed) {
          const res = closeTabInTree(nextTree, id, nextFocus)
          nextTree = res.tree
          nextFocus = res.focusedLeafId
        }
        const snapshot = commitTree(nextTree, leaf.id)
        return { snapshot, removed }
      },

      closeLeaf(leafId) {
        const state = get()
        const result = closeLeafInTree(state.splitTree, leafId, state.focusedLeafId)
        const snapshot = commitTree(result.tree, result.focusedLeafId)
        return { snapshot, removedTabs: result.removedTabs }
      },

      collapseSplits() {
        const state = get()
        const merged = collapseToSingleLeaf(state.splitTree, state.focusedLeafId)
        return commitTree(merged.tree, merged.focusedLeafId)
      },

      setSplitRatio(branchId, ratio) {
        const current = get().splitTree
        const nextTree = applySplitRatio(current, branchId, ratio)
        if (nextTree === current) return null
        set({ splitTree: nextTree })
        return nextTree
      },

      dropTabOnTab(sourceId, targetLeafId, targetId, position) {
        clearTabDrag()
        if (!sourceId || !targetId || sourceId === targetId) return null
        const state = get()
        const sourceOwner = findLeafByTab(state.splitTree, sourceId)
        const srcPinned = state.pinned.includes(sourceId)
        const tgtPinned = state.pinned.includes(targetId)
        if (sourceOwner?.id === targetLeafId && srcPinned !== tgtPinned) return null
        const moved = moveTabToLeaf(state.splitTree, sourceId, targetLeafId, targetId, position)
        return commitTree(moved.tree, moved.focusedLeafId)
      },

      dropTabOnStage(sourceId, targetLeafId, zone) {
        clearTabDrag()
        if (!sourceId) return null
        const state = get()
        if (zone === 'center') {
          const moved = moveTabToLeaf(state.splitTree, sourceId, targetLeafId)
          return commitTree(moved.tree, moved.focusedLeafId)
        }
        const split = moveTabToSplitEdge(state.splitTree, sourceId, targetLeafId, zone)
        return commitTree(split.tree, split.focusedLeafId)
      },

      setDraggingTabId(draggingTabId) {
        set({ draggingTabId })
      },
      setDropIndicator(next) {
        set((prev) => ({
          dropIndicator: typeof next === 'function' ? next(prev.dropIndicator) : next,
        }))
      },
      setStageDropTarget(next) {
        set((prev) => ({
          stageDropTarget: typeof next === 'function' ? next(prev.stageDropTarget) : next,
        }))
      },
      setTabContextMenu(tabContextMenu) {
        set({ tabContextMenu })
      },
      clearTabDrag,
    }
  })
}
