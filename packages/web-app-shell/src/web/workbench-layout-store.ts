import { createStore, type StoreApi } from 'zustand/vanilla'
import { readStorageString, writeStorageStringDeferred } from '@biu/web-client/client-storage'
import { normalizeInspectorBind, type SessionInspectorBind } from '@biu/types/session'
import { orderOpenedTabsWithPinned } from './workbench-store.ts'
import {
  ROOT_LEAF_ID,
  addOrActivateTabInLeaf,
  allOpenedTabs,
  buildSplitTreeFromDeclarativeLayout,
  closeLeafInTree,
  closeTabInTree,
  collapseToSingleLeaf,
  computeSplitLayout,
  createSingleLeaf,
  findLeaf,
  findLeafByTab,
  findParentBranchForLeaf,
  isSplitTree,
  listLeaves,
  moveTabToLeaf,
  moveTabToSplitEdge,
  normalizeSplitTree,
  openTabInRightSplit,
  openTabWithPlacement as applyOpenTabWithPlacement,
  replaceTabInLeaf,
  sameSplitTree,
  setLeafActiveTab,
  setSplitRatio as applySplitRatio,
  splitLeaf,
  updateLeaf,
  type DeclarativeLayoutNode,
  type PaneDropZone,
  type SplitDirection,
  type SplitEdge,
  type SplitNode,
  type WorkbenchPlacement,
} from './workbench-split-tree.ts'
import type { TabContextMenuState } from './workbench-split-view.tsx'

export { sameSplitTree }

export const WORKBENCH_CATALOG_TAB_ID = 'catalog'
export const WORKBENCH_DIRECTORY_TAB_ID = 'directory'
const LOCAL_WORKBENCH_BIND_KEY = 'biu.inspector.bind'
const SPLIT_TREE_STORAGE_PREFIX = 'biu.inspector.splitTree.'
const FOLLOW_CONTEXT_PREFIX = 'follow:'
export const FOLLOW_LAST_CONTEXT_KEY = 'follow:__last__'
export const FOLLOW_LAST_SPLIT_TREE_STORAGE_KEY = `${SPLIT_TREE_STORAGE_PREFIX}follow.__last__`

export type SplitSideInput = 'right' | 'left' | 'top' | 'bottom' | 'up' | 'down'

function normalizeSplitEdge(side: SplitSideInput): SplitEdge {
  if (side === 'up') return 'top'
  if (side === 'down') return 'bottom'
  return side
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx])
}

function sameWindowMetaMap(
  a: Record<string, Record<string, unknown>>,
  b: Record<string, Record<string, unknown>>,
): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!(key in b)) return false
    if (a[key] === b[key]) continue
    try {
      if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) return false
    } catch {
      return false
    }
  }
  return true
}

function pruneWindowMeta(
  meta: Record<string, Record<string, unknown>>,
  opened: readonly string[],
): Record<string, Record<string, unknown>> {
  const keys = Object.keys(meta)
  if (keys.length === 0) return meta
  const openedSet = new Set(opened)
  let pruned = false
  const next: Record<string, Record<string, unknown>> = {}
  for (const key of keys) {
    if (openedSet.has(key)) next[key] = meta[key]!
    else pruned = true
  }
  return pruned ? next : meta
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
  windowMeta: Record<string, Record<string, unknown>>
}

export interface WorkbenchCommitMeta {
  emitOpened: boolean
  persist: boolean
}

type WorkbenchCommitListener = (snapshot: WorkbenchCommitSnapshot, meta: WorkbenchCommitMeta) => void

export interface OpenTabWithPlacementStoreOptions {
  ratio?: number
  focus?: boolean
  pin?: boolean
  reuseExisting?: boolean
  fallbackTab?: string
  persist?: boolean
  preserveEmptyHome?: boolean
}

interface WorkbenchLayoutState {
  splitTree: SplitNode
  focusedLeafId: string
  pinned: string[]
  windowMeta: Record<string, Record<string, unknown>>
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
    opts?: {
      pinned?: string[]
      windowMeta?: Record<string, Record<string, unknown>>
      emitOpened?: boolean
      persist?: boolean
      silent?: boolean
    },
  ) => WorkbenchCommitSnapshot
  setWindowMeta: (windowId: string, meta: Record<string, unknown> | null) => void
  setAllWindowMeta: (meta: Record<string, Record<string, unknown>>) => void
  focusLeaf: (leafId: string) => { leafId: string; activeTab: string } | null
  setTabInLeaf: (leafId: string, nextTab: string, opts?: { persist?: boolean }) => WorkbenchCommitSnapshot
  setTab: (nextTab: string) => WorkbenchCommitSnapshot
  openOrActivateTab: (
    sourceLeafId: string,
    tabId: string,
    split?: SplitSideInput,
    catalogTabId?: string,
    opts?: { persist?: boolean; preserveEmptyHome?: boolean; ratio?: number; focus?: boolean; pin?: boolean },
  ) => WorkbenchCommitSnapshot
  openTabWithPlacement: (
    sourceLeafId: string,
    tabId: string,
    placement?: WorkbenchPlacement,
    opts?: OpenTabWithPlacementStoreOptions,
  ) => { snapshot: WorkbenchCommitSnapshot; leafId: string; branchId?: string }
  moveTabWithPlacement: (
    tabId: string,
    placement: Exclude<WorkbenchPlacement, 'replace'>,
    targetLeafId?: string,
    opts?: { ratio?: number; persist?: boolean },
  ) => WorkbenchCommitSnapshot | null
  applyDeclarativeLayout: (
    layout: DeclarativeLayoutNode<string>,
    opts?: {
      pinned?: string[]
      windowMeta?: Record<string, Record<string, unknown>>
      persist?: boolean
    },
  ) => WorkbenchCommitSnapshot
  replaceTabInLeaf: (leafId: string, oldTabId: string, newTabId: string) => WorkbenchCommitSnapshot
  addCatalogTab: (
    targetLeafId: string,
    instanceId: string,
    isAbandoned?: (id: string) => boolean,
    catalogTabId?: string,
  ) => WorkbenchCommitSnapshot
  togglePinTab: (leafId: string, tabId: string) => WorkbenchCommitSnapshot
  setPinTab: (tabId: string, pinned: boolean) => WorkbenchCommitSnapshot | null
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
  resizeBranch: (target: { branchId?: string; paneId?: string }, ratio: number) => WorkbenchCommitSnapshot | null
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
  windowMeta?: Record<string, Record<string, unknown>>
}): WorkbenchLayoutStore {
  const rawInitialTree = initial?.splitTree ?? createSingleLeaf([], '')
  const initialNormalized = initial?.pinned?.length
    ? normalizeTreePins(rawInitialTree, initial.pinned)
    : { tree: rawInitialTree, opened: allOpenedTabs(rawInitialTree), pinned: initial?.pinned ?? [] }
  const initialTree = initialNormalized.tree
  const initialFocus =
    (initial?.focusedLeafId && findLeaf(initialTree, initial.focusedLeafId)?.id) ||
    listLeaves(initialTree)[0]?.id ||
    ROOT_LEAF_ID
  const initialPinned = initialNormalized.pinned
  const initialWindowMeta = initial?.windowMeta ? { ...initial.windowMeta } : {}
  let commitListener: WorkbenchCommitListener | null = null

  return createStore<WorkbenchLayoutState>()((set, get) => {
    const commitTree = (
      rawTree: SplitNode,
      nextFocusedLeafId?: string,
      opts?: {
        pinned?: string[]
        windowMeta?: Record<string, Record<string, unknown>>
        emitOpened?: boolean
        persist?: boolean
        silent?: boolean
      },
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
      const candidateMeta = pruneWindowMeta(opts?.windowMeta ?? state.windowMeta, normalized.opened)
      const metaUnchanged = sameWindowMetaMap(state.windowMeta, candidateMeta)
      const nextWindowMeta = metaUnchanged ? state.windowMeta : candidateMeta
      const focusNode = findLeaf(nextTree, targetFocus) ?? listLeaves(nextTree)[0]!
      const snapshot: WorkbenchCommitSnapshot = {
        tree: nextTree,
        focusedLeafId: targetFocus,
        opened: normalized.opened,
        pinned: nextPinned,
        activeTab: focusNode.activeTab,
        windowMeta: nextWindowMeta,
      }
      if (!treeUnchanged || state.focusedLeafId !== targetFocus || !pinnedUnchanged || !metaUnchanged) {
        set({
          splitTree: nextTree,
          focusedLeafId: targetFocus,
          pinned: nextPinned,
          windowMeta: nextWindowMeta,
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

    const openTabWithPlacementImpl = (
      sourceLeafId: string,
      tabId: string,
      placement: WorkbenchPlacement = 'tab',
      opts: OpenTabWithPlacementStoreOptions = {},
    ): { snapshot: WorkbenchCommitSnapshot; leafId: string; branchId?: string } => {
      const state = get()
      const fallbackTab = opts.fallbackTab ?? WORKBENCH_CATALOG_TAB_ID
      let baseTree = state.splitTree
      if (
        placement === 'tab' &&
        opts.preserveEmptyHome &&
        !isSplitTree(baseTree) &&
        tabId !== fallbackTab &&
        !tabId.startsWith(`${fallbackTab}::`)
      ) {
        const target = findLeaf(baseTree, sourceLeafId) ?? listLeaves(baseTree)[0]
        if (target && target.opened.length === 0) {
          baseTree = updateLeaf(baseTree, target.id, (leaf) => ({
            ...leaf,
            opened: [fallbackTab],
            activeTab: fallbackTab,
          }))
        }
      }
      const res = applyOpenTabWithPlacement(baseTree, sourceLeafId, tabId, placement, {
        ratio: opts.ratio,
        fallbackTab,
        reuseExisting: opts.reuseExisting,
        focus: opts.focus,
      })
      const shouldFocus = opts.focus !== false
      const targetFocus = shouldFocus ? res.leafId : state.focusedLeafId
      const nextPinned =
        opts.pin === true && !state.pinned.includes(tabId)
          ? [...state.pinned, tabId]
          : state.pinned
      const snapshot = commitTree(res.tree, targetFocus, {
        pinned: nextPinned,
        persist: opts.persist ?? true,
      })
      return { snapshot, leafId: res.leafId, branchId: res.branchId }
    }

    return {
      splitTree: initialTree,
      focusedLeafId: initialFocus,
      pinned: initialPinned,
      windowMeta: initialWindowMeta,
      draggingTabId: null,
      dropIndicator: null,
      stageDropTarget: null,
      tabContextMenu: null,
      renamingTab: null,

      setCommitListener(listener) {
        commitListener = listener
      },

      commitTree,

      setWindowMeta(windowId, meta) {
        const id = windowId.trim()
        if (!id) return
        const prev = get().windowMeta
        if (meta == null) {
          if (!(id in prev)) return
          const next = { ...prev }
          delete next[id]
          set({ windowMeta: next })
          return
        }
        const next = { ...prev, [id]: { ...meta } }
        set({ windowMeta: next })
      },

      setAllWindowMeta(meta) {
        const prev = get().windowMeta
        const next = { ...meta }
        if (sameWindowMetaMap(prev, next)) return
        set({ windowMeta: next })
      },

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
        if (split) {
          const edge = normalizeSplitEdge(split)
          if (edge === 'right' && opts?.ratio == null && opts?.focus !== false && !opts?.pin) {
            const { tree, leafId } = openTabInRightSplit(state.splitTree, sourceLeafId, tabId, catalogTabId)
            return commitTree(tree, leafId, { persist: opts?.persist ?? true })
          }
          return openTabWithPlacementImpl(sourceLeafId, tabId, edge, {
            ratio: opts?.ratio,
            focus: opts?.focus,
            pin: opts?.pin,
            fallbackTab: catalogTabId,
            persist: opts?.persist ?? true,
          }).snapshot
        }
        if (opts?.focus === false || opts?.pin) {
          return openTabWithPlacementImpl(sourceLeafId, tabId, 'tab', {
            focus: opts.focus,
            pin: opts.pin,
            fallbackTab: catalogTabId,
            persist: opts.persist ?? true,
            preserveEmptyHome: opts.preserveEmptyHome,
          }).snapshot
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

      openTabWithPlacement: openTabWithPlacementImpl,

      moveTabWithPlacement(tabId, placement, targetLeafId, opts) {
        const state = get()
        const owner = findLeafByTab(state.splitTree, tabId)
        if (!owner) return null
        const resolvedTarget = targetLeafId && findLeaf(state.splitTree, targetLeafId)
          ? targetLeafId
          : state.focusedLeafId
        if (placement === 'tab') {
          const moved = moveTabToLeaf(state.splitTree, tabId, resolvedTarget)
          return commitTree(moved.tree, moved.focusedLeafId, { persist: opts?.persist ?? true })
        }
        const split = moveTabToSplitEdge(state.splitTree, tabId, resolvedTarget, placement, opts?.ratio)
        return commitTree(split.tree, split.focusedLeafId, { persist: opts?.persist ?? true })
      },

      applyDeclarativeLayout(layout, opts) {
        const built = buildSplitTreeFromDeclarativeLayout(layout)
        return commitTree(built.tree, built.focusedLeafId, {
          pinned: opts?.pinned ?? [],
          windowMeta: opts?.windowMeta ?? {},
          emitOpened: true,
          persist: opts?.persist ?? true,
        })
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

      setPinTab(tabId, shouldPin) {
        const state = get()
        const owner = findLeafByTab(state.splitTree, tabId)
        if (!owner) return null
        const currentlyPinned = state.pinned.includes(tabId)
        if (currentlyPinned === shouldPin) {
          return commitTree(state.splitTree, state.focusedLeafId, { emitOpened: false, persist: false })
        }
        const nextPinned = shouldPin
          ? [...state.pinned, tabId]
          : state.pinned.filter((id) => id !== tabId)
        return commitTree(state.splitTree, owner.id, { pinned: nextPinned })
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

      resizeBranch(target, ratio) {
        const state = get()
        let branchId = target.branchId?.trim() || ''
        if (!branchId && target.paneId) {
          branchId = findParentBranchForLeaf(state.splitTree, target.paneId)?.id ?? ''
        }
        if (!branchId && state.splitTree.kind === 'split') {
          branchId = state.splitTree.id
        }
        if (!branchId) return null
        const nextTree = applySplitRatio(state.splitTree, branchId, ratio)
        return commitTree(nextTree, state.focusedLeafId, { emitOpened: false, persist: true })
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
