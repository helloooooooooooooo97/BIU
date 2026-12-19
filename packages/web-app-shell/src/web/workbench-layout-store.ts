import { createStore, type StoreApi } from 'zustand/vanilla'
import { readStorageString, writeStorageStringDeferred } from '@biu/web-client/client-storage'
import { normalizeInspectorBind, type SessionInspectorBind } from '@biu/types/session'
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
export const WORKBENCH_DIRECTORY_TAB_ID = 'directory'
const LOCAL_WORKBENCH_BIND_KEY = 'biu.inspector.bind'
const SPLIT_TREE_STORAGE_PREFIX = 'biu.inspector.splitTree.'
const FOLLOW_CONTEXT_PREFIX = 'follow:'
export const FOLLOW_LAST_CONTEXT_KEY = 'follow:__last__'
export const FOLLOW_LAST_SPLIT_TREE_STORAGE_KEY = `${SPLIT_TREE_STORAGE_PREFIX}follow.__last__`

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx])
}

export function sameSplitTree(a: SplitNode, b: SplitNode): boolean {
  if (a === b) return true
  if (a.kind !== b.kind || a.id !== b.id) return false
  if (a.kind === 'leaf' && b.kind === 'leaf') {
    return a.activeTab === b.activeTab && sameStringList(a.opened, b.opened)
  }
  if (a.kind === 'split' && b.kind === 'split') {
    return (
      a.direction === b.direction &&
      a.ratio === b.ratio &&
      sameSplitTree(a.first, b.first) &&
      sameSplitTree(a.second, b.second)
    )
  }
  return false
}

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
    let raw =
      contextKey === FOLLOW_LAST_CONTEXT_KEY
        ? readStorageString(FOLLOW_LAST_SPLIT_TREE_STORAGE_KEY)
        : readStorageString(`${SPLIT_TREE_STORAGE_PREFIX}${contextKey}`)
    if (!raw && contextKey === FOLLOW_CONTEXT_PREFIX) {
      raw = readStorageString(FOLLOW_LAST_SPLIT_TREE_STORAGE_KEY)
    } else if (!raw && contextKey === FOLLOW_LAST_CONTEXT_KEY) {
      raw = readStorageString(`${SPLIT_TREE_STORAGE_PREFIX}${FOLLOW_CONTEXT_PREFIX}`)
    }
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
    const serialized = JSON.stringify(tree)
    writeStorageStringDeferred(`${SPLIT_TREE_STORAGE_PREFIX}${contextKey}`, serialized)
    if (
      contextKey.startsWith(FOLLOW_CONTEXT_PREFIX) &&
      contextKey.length > FOLLOW_CONTEXT_PREFIX.length &&
      contextKey !== FOLLOW_LAST_CONTEXT_KEY
    ) {
      writeStorageStringDeferred(FOLLOW_LAST_SPLIT_TREE_STORAGE_KEY, serialized)
    }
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

function normalizeTreePins(tree: SplitNode, rawPinned: readonly string[]) {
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

interface WorkbenchTabDropIndicator {
  leafId: string
  id: string
  position: 'before' | 'after'
}

interface WorkbenchStageDropTarget {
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

export interface WorkbenchCommitMeta {
  emitOpened: boolean
  persist: boolean
}

type WorkbenchCommitListener = (snapshot: WorkbenchCommitSnapshot, meta: WorkbenchCommitMeta) => void

interface WorkbenchLayoutState {
  splitTree: SplitNode
  focusedLeafId: string
  pinned: string[]
  draggingTabId: string | null
  dropIndicator: WorkbenchTabDropIndicator | null
  stageDropTarget: WorkbenchStageDropTarget | null
  tabContextMenu: TabContextMenuState | null
  renamingTab: { leafId: string; tabId: string } | null

  /** 注册统一提交回调（持久化 + 事件广播），避免宿主为每个 action 手写重复 wrapper */
  setCommitListener: (listener: WorkbenchCommitListener | null) => void
  commitTree: (
    rawTree: SplitNode,
    nextFocusedLeafId?: string,
    opts?: { pinned?: string[]; emitOpened?: boolean; persist?: boolean },
  ) => WorkbenchCommitSnapshot
  focusLeaf: (leafId: string) => { leafId: string; activeTab: string } | null
  setTabInLeaf: (leafId: string, nextTab: string, opts?: { persist?: boolean }) => WorkbenchCommitSnapshot
  setTab: (nextTab: string) => WorkbenchCommitSnapshot
  openOrActivateTab: (
    sourceLeafId: string,
    tabId: string,
    split?: 'right',
    catalogTabId?: string,
    opts?: { persist?: boolean; preserveEmptyHome?: boolean },
  ) => WorkbenchCommitSnapshot
  replaceTabInLeaf: (leafId: string, oldTabId: string, newTabId: string) => WorkbenchCommitSnapshot
  addCatalogTab: (
    targetLeafId: string,
    instanceId: string,
    isAbandoned?: (id: string) => boolean,
    catalogTabId?: string,
  ) => WorkbenchCommitSnapshot
  togglePinTab: (leafId: string, tabId: string) => WorkbenchCommitSnapshot
  duplicateTabInLeaf: (leafId: string, sourceTabId: string, cloneId: string) => WorkbenchCommitSnapshot
  splitLeafWithClone: (
    leafId: string,
    direction: SplitDirection,
    cloneId: string,
    catalogTabId?: string,
  ) => WorkbenchCommitSnapshot
  splitLeafMove: (leafId: string, tabId: string, direction: SplitDirection) => WorkbenchCommitSnapshot
  closeTab: (tabId: string, opts?: { silent?: boolean }) => { snapshot: WorkbenchCommitSnapshot; removed: string[] } | null
  closeOtherTabsInLeaf: (leafId: string, keepTabId: string) => { snapshot: WorkbenchCommitSnapshot; removed: string[] } | null
  closeTabsToRightInLeaf: (leafId: string, pivotTabId: string) => { snapshot: WorkbenchCommitSnapshot; removed: string[] } | null
  closeLeaf: (leafId: string) => { snapshot: WorkbenchCommitSnapshot; removedTabs: string[] }
  collapseSplits: () => WorkbenchCommitSnapshot
  setSplitRatio: (branchId: string, ratio: number) => SplitNode | null
  dropTabOnTab: (
    sourceId: string,
    targetLeafId: string,
    targetId: string,
    position: 'before' | 'after',
  ) => WorkbenchCommitSnapshot | null
  dropTabOnLeafBar: (sourceId: string, targetLeafId: string) => WorkbenchCommitSnapshot | null
  dropTabOnStage: (sourceId: string, targetLeafId: string, zone: PaneDropZone) => WorkbenchCommitSnapshot | null

  setDraggingTabId: (id: string | null) => void
  setDropIndicator: (next: WorkbenchTabDropIndicator | null) => void
  setStageDropTarget: (next: WorkbenchStageDropTarget | null) => void
  setTabContextMenu: (menu: TabContextMenuState | null) => void
  setRenamingTab: (target: { leafId: string; tabId: string } | null) => void
  clearTabDrag: () => void
}

export type WorkbenchLayoutStore = StoreApi<WorkbenchLayoutState>

export function extractDragTabId(
  store: WorkbenchLayoutStore,
  event: { dataTransfer?: DataTransfer | null },
): string {
  return (
    store.getState().draggingTabId ||
    (() => {
      try {
        return event.dataTransfer?.getData('text/plain') || ''
      } catch {
        return ''
      }
    })()
  )
}

export function isSameLeafPinMismatch(
  store: WorkbenchLayoutStore,
  sourceId: string,
  targetLeafId: string,
  targetPinned: boolean,
): boolean {
  const state = store.getState()
  const sourceOwner = findLeafByTab(state.splitTree, sourceId)
  return sourceOwner?.id === targetLeafId && state.pinned.includes(sourceId) !== targetPinned
}

export function canDropTabOnLeafEdge(store: WorkbenchLayoutStore, sourceId: string, leafId: string): boolean {
  const sourceLeaf = findLeafByTab(store.getState().splitTree, sourceId)
  return !(sourceLeaf?.id === leafId && sourceLeaf.opened.length <= 1)
}

/**
 * 纯 TypeScript 工作台分屏树与标签页状态机（Zustand Vanilla Store）。
 * 支持子组件局部订阅拖拽/菜单状态，避免顶层 Workbench 产生无谓重渲染。
 */
export function createWorkbenchLayoutStore(initial?: {
  splitTree?: SplitNode
  focusedLeafId?: string
  pinned?: string[]
}): WorkbenchLayoutStore {
  const rawInitialTree = initial?.splitTree ?? createSingleLeaf([], '')
  const initialNormalized = initial?.pinned?.length
    ? normalizeTreePins(rawInitialTree, initial.pinned)
    : { tree: rawInitialTree, pinned: initial?.pinned ?? [] }
  const initialTree = initialNormalized.tree
  const initialFocus =
    (initial?.focusedLeafId && findLeaf(initialTree, initial.focusedLeafId)?.id) ||
    listLeaves(initialTree)[0]?.id ||
    ROOT_LEAF_ID
  const initialPinned = initialNormalized.pinned
  let commitListener: WorkbenchCommitListener | null = null

  return createStore<WorkbenchLayoutState>()((set, get) => {
    const commitTree = (
      rawTree: SplitNode,
      nextFocusedLeafId?: string,
      opts?: { pinned?: string[]; emitOpened?: boolean; persist?: boolean; silent?: boolean },
    ): WorkbenchCommitSnapshot => {
      const state = get()
      const normalized = normalizeTreePins(rawTree, opts?.pinned ?? state.pinned)
      const treeUnchanged = sameSplitTree(state.splitTree, normalized.tree)
      const nextTree = treeUnchanged ? state.splitTree : normalized.tree
      const targetFocus =
        (nextFocusedLeafId && findLeaf(nextTree, nextFocusedLeafId)?.id) ||
        findLeaf(nextTree, state.focusedLeafId)?.id ||
        listLeaves(nextTree)[0]!.id
      const pinnedUnchanged = sameStringList(state.pinned, normalized.pinned)
      const nextPinned = pinnedUnchanged ? state.pinned : normalized.pinned
      const focusNode = findLeaf(nextTree, targetFocus) ?? listLeaves(nextTree)[0]!
      const snapshot: WorkbenchCommitSnapshot = {
        tree: nextTree,
        focusedLeafId: targetFocus,
        opened: normalized.opened,
        pinned: nextPinned,
        activeTab: focusNode.activeTab,
      }
      if (!treeUnchanged || state.focusedLeafId !== targetFocus || !pinnedUnchanged) {
        set({
          splitTree: nextTree,
          focusedLeafId: targetFocus,
          pinned: nextPinned,
        })
      }
      if (!opts?.silent && commitListener) {
        commitListener(snapshot, {
          emitOpened: opts?.emitOpened ?? true,
          persist: opts?.persist ?? true,
        })
      }
      return snapshot
    }

    const clearTabDrag = () => {
      const s = get()
      if (!s.draggingTabId && !s.dropIndicator && !s.stageDropTarget) return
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
      renamingTab: null,

      setCommitListener(listener) {
        commitListener = listener
      },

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

      setTabInLeaf(leafId, nextTab, opts) {
        const nextTree = setLeafActiveTab(get().splitTree, leafId, nextTab)
        return commitTree(nextTree, leafId, { emitOpened: false, persist: opts?.persist ?? true })
      },

      setTab(nextTab) {
        const state = get()
        const owner = nextTab ? findLeafByTab(state.splitTree, nextTab) : null
        const leafId = owner?.id ?? state.focusedLeafId
        const nextTree = setLeafActiveTab(state.splitTree, leafId, nextTab)
        return commitTree(nextTree, leafId, { emitOpened: false })
      },

      openOrActivateTab(sourceLeafId, tabId, split, catalogTabId = WORKBENCH_CATALOG_TAB_ID, opts) {
        const state = get()
        if (split === 'right') {
          const { tree, leafId } = openTabInRightSplit(state.splitTree, sourceLeafId, tabId, catalogTabId)
          return commitTree(tree, leafId, { persist: opts?.persist ?? true })
        }
        let baseTree = state.splitTree
        if (opts?.preserveEmptyHome && !isSplitTree(baseTree) && tabId !== catalogTabId && !tabId.startsWith(`${catalogTabId}::`)) {
          const target = findLeaf(baseTree, sourceLeafId) ?? listLeaves(baseTree)[0]
          if (target && target.opened.length === 0) {
            baseTree = updateLeaf(baseTree, target.id, (leaf) => ({
              ...leaf,
              opened: [catalogTabId],
              activeTab: catalogTabId,
            }))
          }
        }
        const { tree, leafId } = addOrActivateTabInLeaf(baseTree, sourceLeafId, tabId)
        return commitTree(tree, leafId, { persist: opts?.persist ?? true })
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

      closeTab(tabId, opts) {
        const state = get()
        if (state.pinned.includes(tabId)) return null
        const closed = closeTabInTree(state.splitTree, tabId, state.focusedLeafId)
        const snapshot = commitTree(closed.tree, closed.focusedLeafId, { silent: opts?.silent })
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

      dropTabOnLeafBar(sourceId, targetLeafId) {
        clearTabDrag()
        if (!sourceId) return null
        const moved = moveTabToLeaf(get().splitTree, sourceId, targetLeafId)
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
        if (get().draggingTabId === draggingTabId) return
        set({ draggingTabId })
      },
      setDropIndicator(next) {
        const prev = get().dropIndicator
        if (!next) {
          if (prev !== null) set({ dropIndicator: null })
          return
        }
        if (prev?.leafId === next.leafId && prev.id === next.id && prev.position === next.position) return
        set({ dropIndicator: next })
      },
      setStageDropTarget(next) {
        const prev = get().stageDropTarget
        if (!next) {
          if (prev !== null) set({ stageDropTarget: null })
          return
        }
        if (prev?.leafId === next.leafId && prev.zone === next.zone) return
        set({ stageDropTarget: next })
      },
      setTabContextMenu(tabContextMenu) {
        set({ tabContextMenu })
      },
      setRenamingTab(renamingTab) {
        set({ renamingTab })
      },
      clearTabDrag,
    }
  })
}
