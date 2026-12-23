import { createStore, type StoreApi } from 'zustand/vanilla'
import { readStorageString, writeStorageStringDeferred } from '@biu/web-client/client-storage'
import {
  ROOT_LEAF_ID,
  closeLeafInTree,
  computeSplitLayout,
  createSingleLeaf,
  findLeaf,
  isSplitTree,
  listLeaves,
  normalizeSplitTree,
  sameSplitTree,
  setSplitRatio as applySplitRatio,
  splitLeaf,
  updateLeaf,
  type PaneDropZone,
  type SplitDirection,
  type SplitEdge,
  type SplitNode,
} from './workbench-split-tree.ts'

export const CHAT_AGENT_DRAG_MIME = 'application/x-biu-agent-id'
export const CHAT_LEAF_DRAG_MIME = 'application/x-biu-chat-leaf-id'
export const CHAT_AGENT_DRAG_PREFIX = 'biu-agent:'
const CHAT_SPLIT_STORAGE_KEY = 'biu.chat.splitTree.v1'

export type ChatSplitDropTarget = {
  leafId: string
  zone: PaneDropZone
}

export interface ChatSplitState {
  splitTree: SplitNode
  focusedLeafId: string
  draggingAgentId: string | null
  draggingLeafId: string | null
  dropTarget: ChatSplitDropTarget | null

  syncPrimaryAgent: (agentId: string | null) => void
  focusLeaf: (leafId: string) => string | null
  setDraggingAgentId: (agentId: string | null) => void
  setDraggingLeaf: (leafId: string | null, agentId: string | null) => void
  setDropTarget: (target: ChatSplitDropTarget | null) => void
  clearDrag: () => void

  splitLeafWithAgent: (
    leafId: string,
    placement: SplitDirection | SplitEdge,
    agentId: string,
  ) => SplitNode | null
  splitLeafDuplicate: (
    leafId: string,
    direction: SplitDirection,
    fallbackAgentId?: string | null,
  ) => SplitNode | null
  setLeafAgent: (leafId: string, agentId: string) => SplitNode | null
  moveLeaf: (
    sourceLeafId: string,
    targetLeafId: string,
    zone: PaneDropZone,
  ) => { kind: 'moved'; tree: SplitNode; rootAgentChanged?: string } | null
  dropAgentOnLeaf: (
    agentId: string,
    leafId: string,
    zone: PaneDropZone,
  ) => { kind: 'navigate'; agentId: string } | { kind: 'updated'; tree: SplitNode } | null
  closeLeaf: (leafId: string) => SplitNode | null
  collapseAll: () => SplitNode
  setSplitRatio: (branchId: string, ratio: number) => SplitNode | null
  reset: () => void
}

export type ChatSplitStore = StoreApi<ChatSplitState>

function normalizeEdge(placement: SplitDirection | SplitEdge): SplitEdge {
  if (placement === 'row') return 'right'
  if (placement === 'column') return 'bottom'
  return placement
}

function readStoredChatSplitTree(): SplitNode {
  try {
    const raw = readStorageString(CHAT_SPLIT_STORAGE_KEY)
    if (!raw) return createSingleLeaf([], '', ROOT_LEAF_ID)
    const parsed = JSON.parse(raw) as unknown
    const normalized = normalizeSplitTree(parsed, [], '')
    if (!isSplitTree(normalized)) return createSingleLeaf([], '', ROOT_LEAF_ID)
    return normalized
  } catch {
    return createSingleLeaf([], '', ROOT_LEAF_ID)
  }
}

function writeStoredChatSplitTree(tree: SplitNode): void {
  try {
    writeStorageStringDeferred(CHAT_SPLIT_STORAGE_KEY, JSON.stringify(tree))
  } catch {
    /* ignore storage errors */
  }
}

/**
 * 写入侧栏代理拖拽载荷（同时写入自定义 MIME 与带前缀的 text/plain，兼容浏览器与 jsdom）。
 */
export function setAgentDragPayload(dt: DataTransfer | null | undefined, agentId: string): void {
  if (!dt || !agentId) return
  try {
    dt.effectAllowed = 'copyMove'
    dt.setData(CHAT_AGENT_DRAG_MIME, agentId)
    dt.setData('text/plain', `${CHAT_AGENT_DRAG_PREFIX}${agentId}`)
  } catch {
    /* ignore restricted dataTransfer */
  }
}

export function setLeafDragPayload(dt: DataTransfer | null | undefined, leafId: string, agentId: string): void {
  if (!dt || !leafId) return
  setAgentDragPayload(dt, agentId)
  try {
    dt.effectAllowed = 'move'
    dt.setData(CHAT_LEAF_DRAG_MIME, leafId)
  } catch {
    /* ignore restricted dataTransfer */
  }
}

export function hasAgentDragPayload(
  store: ChatSplitStore,
  event: { dataTransfer?: DataTransfer | null },
): boolean {
  if (store.getState().draggingAgentId || store.getState().draggingLeafId) return true
  const types = event.dataTransfer?.types
  if (!types) return false
  for (let i = 0; i < types.length; i += 1) {
    if (types[i] === CHAT_AGENT_DRAG_MIME || types[i] === CHAT_LEAF_DRAG_MIME) return true
  }
  return false
}

export function extractDragLeafId(
  store: ChatSplitStore,
  event: { dataTransfer?: DataTransfer | null },
): string {
  const fromStore = store.getState().draggingLeafId
  if (fromStore) return fromStore
  const dt = event.dataTransfer
  if (!dt) return ''
  try {
    return dt.getData(CHAT_LEAF_DRAG_MIME).trim()
  } catch {
    return ''
  }
}

export function extractDragAgentId(
  store: ChatSplitStore,
  event: { dataTransfer?: DataTransfer | null },
): string {
  const fromStore = store.getState().draggingAgentId
  if (fromStore) return fromStore
  const dt = event.dataTransfer
  if (!dt) return ''
  try {
    const custom = dt.getData(CHAT_AGENT_DRAG_MIME).trim()
    if (custom) return custom
    const plain = dt.getData('text/plain').trim()
    if (plain.startsWith(CHAT_AGENT_DRAG_PREFIX)) {
      return plain.slice(CHAT_AGENT_DRAG_PREFIX.length).trim()
    }
  } catch {
    /* ignore */
  }
  return ''
}

export function paintLiveChatSplitLayout(stage: HTMLElement | null, tree: SplitNode): void {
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

export function getFocusedSplitAgentId(state: Pick<ChatSplitState, 'splitTree' | 'focusedLeafId'>): string | null {
  const leaf = findLeaf(state.splitTree, state.focusedLeafId) ?? listLeaves(state.splitTree)[0]
  return leaf?.activeTab?.trim() || null
}

export function createChatSplitStore(initialTree?: SplitNode): ChatSplitStore {
  const startTree = initialTree ?? createSingleLeaf([], '', ROOT_LEAF_ID)
  return createStore<ChatSplitState>((set, get) => {
    const commit = (nextTree: SplitNode, nextFocusId?: string) => {
      const state = get()
      const resolvedFocus =
        (nextFocusId && findLeaf(nextTree, nextFocusId)?.id) ||
        findLeaf(nextTree, state.focusedLeafId)?.id ||
        listLeaves(nextTree)[0]?.id ||
        ROOT_LEAF_ID
      if (sameSplitTree(state.splitTree, nextTree) && state.focusedLeafId === resolvedFocus) {
        return state.splitTree
      }
      writeStoredChatSplitTree(nextTree)
      set({ splitTree: nextTree, focusedLeafId: resolvedFocus })
      return nextTree
    }

    return {
      splitTree: startTree,
      focusedLeafId: findLeaf(startTree, ROOT_LEAF_ID)?.id ?? listLeaves(startTree)[0]?.id ?? ROOT_LEAF_ID,
      draggingAgentId: null,
      draggingLeafId: null,
      dropTarget: null,

      syncPrimaryAgent(agentId) {
        const clean = agentId?.trim() || ''
        const state = get()
        const rootLeaf = findLeaf(state.splitTree, ROOT_LEAF_ID)
        if (!rootLeaf) return
        if (rootLeaf.activeTab === clean && (clean ? rootLeaf.opened[0] === clean && rootLeaf.opened.length === 1 : rootLeaf.opened.length === 0)) {
          return
        }
        const nextTree = updateLeaf(state.splitTree, ROOT_LEAF_ID, (leaf) => ({
          ...leaf,
          opened: clean ? [clean] : [],
          activeTab: clean,
        }))
        if (!sameSplitTree(state.splitTree, nextTree)) {
          set({ splitTree: nextTree })
        }
      },

      focusLeaf(leafId) {
        const state = get()
        const leaf = findLeaf(state.splitTree, leafId)
        if (!leaf) return null
        if (state.focusedLeafId !== leafId) {
          set({ focusedLeafId: leafId })
        }
        return leaf.activeTab || null
      },

      setDraggingAgentId(agentId) {
        const next = agentId?.trim() || null
        if (get().draggingAgentId === next && !get().draggingLeafId) return
        set({ draggingAgentId: next, draggingLeafId: null, ...(next ? {} : { dropTarget: null }) })
      },

      setDraggingLeaf(leafId, agentId) {
        const nextLeaf = leafId?.trim() || null
        const nextAgent = agentId?.trim() || null
        if (get().draggingLeafId === nextLeaf && get().draggingAgentId === nextAgent) return
        set({
          draggingLeafId: nextLeaf,
          draggingAgentId: nextAgent,
          ...(nextLeaf ? {} : { dropTarget: null }),
        })
      },

      setDropTarget(target) {
        const cur = get().dropTarget
        if (cur?.leafId === target?.leafId && cur?.zone === target?.zone) return
        set({ dropTarget: target })
      },

      clearDrag() {
        const state = get()
        if (!state.draggingAgentId && !state.draggingLeafId && !state.dropTarget) return
        set({ draggingAgentId: null, draggingLeafId: null, dropTarget: null })
      },

      moveLeaf(sourceLeafId, targetLeafId, zone) {
        set({ draggingAgentId: null, draggingLeafId: null, dropTarget: null })
        const state = get()
        if (!sourceLeafId || !targetLeafId || sourceLeafId === targetLeafId) return null
        const sourceLeaf = findLeaf(state.splitTree, sourceLeafId)
        const targetLeaf = findLeaf(state.splitTree, targetLeafId)
        if (!sourceLeaf || !targetLeaf) return null
        const sourceAgent = sourceLeaf.activeTab || ''
        const targetAgent = targetLeaf.activeTab || ''
        if (!sourceAgent) return null

        if (zone === 'center') {
          let nextTree = updateLeaf(state.splitTree, sourceLeafId, (leaf) => ({
            ...leaf,
            opened: targetAgent ? [targetAgent] : [],
            activeTab: targetAgent,
          }))
          nextTree = updateLeaf(nextTree, targetLeafId, (leaf) => ({
            ...leaf,
            opened: sourceAgent ? [sourceAgent] : [],
            activeTab: sourceAgent,
          }))
          const committed = commit(nextTree, targetLeafId)
          const rootAgentChanged =
            sourceLeafId === ROOT_LEAF_ID
              ? targetAgent || undefined
              : targetLeafId === ROOT_LEAF_ID
                ? sourceAgent || undefined
                : undefined
          return { kind: 'moved', tree: committed, ...(rootAgentChanged ? { rootAgentChanged } : {}) }
        }

        const direction: SplitDirection = zone === 'left' || zone === 'right' ? 'row' : 'column'
        const place: 'before' | 'after' = zone === 'left' || zone === 'top' ? 'before' : 'after'
        const splitRes = splitLeaf(state.splitTree, targetLeafId, direction, sourceAgent, place)

        if (sourceLeafId === ROOT_LEAF_ID) {
          const allAfter = listLeaves(splitRes.tree)
          const fallback = allAfter.find((leaf) => leaf.id !== ROOT_LEAF_ID && leaf.id !== splitRes.newLeafId)
            ?? allAfter.find((leaf) => leaf.id !== ROOT_LEAF_ID)
          if (!fallback) {
            return { kind: 'moved', tree: commit(splitRes.tree, splitRes.newLeafId) }
          }
          const closed = closeLeafInTree(splitRes.tree, fallback.id)
          if (!closed) {
            return { kind: 'moved', tree: commit(splitRes.tree, splitRes.newLeafId) }
          }
          const promotedAgent = fallback.activeTab || ''
          const nextTree = updateLeaf(closed.tree, ROOT_LEAF_ID, (leaf) => ({
            ...leaf,
            opened: promotedAgent ? [promotedAgent] : [],
            activeTab: promotedAgent,
          }))
          const nextFocus = fallback.id === splitRes.newLeafId ? ROOT_LEAF_ID : splitRes.newLeafId
          const committed = commit(nextTree, nextFocus)
          return {
            kind: 'moved',
            tree: committed,
            ...(promotedAgent && promotedAgent !== sourceAgent ? { rootAgentChanged: promotedAgent } : {}),
          }
        }

        const closed = closeLeafInTree(splitRes.tree, sourceLeafId)
        if (!closed) return null
        const committed = commit(closed.tree, splitRes.newLeafId)
        return { kind: 'moved', tree: committed }
      },

      splitLeafWithAgent(leafId, placement, agentId) {
        const clean = agentId.trim()
        if (!clean) return null
        const state = get()
        const target = findLeaf(state.splitTree, leafId)
        if (!target) return null
        const edge = normalizeEdge(placement)
        const direction: SplitDirection = edge === 'left' || edge === 'right' ? 'row' : 'column'
        const place: 'before' | 'after' = edge === 'left' || edge === 'top' ? 'before' : 'after'
        const res = splitLeaf(state.splitTree, leafId, direction, clean, place)
        set({ draggingAgentId: null, dropTarget: null })
        return commit(res.tree, res.newLeafId)
      },

      splitLeafDuplicate(leafId, direction, fallbackAgentId) {
        const state = get()
        const target = findLeaf(state.splitTree, leafId)
        if (!target) return null
        const agentId = target.activeTab || fallbackAgentId?.trim() || ''
        if (!agentId) return null
        const res = splitLeaf(state.splitTree, leafId, direction, agentId, 'after')
        return commit(res.tree, res.newLeafId)
      },

      setLeafAgent(leafId, agentId) {
        const clean = agentId.trim()
        if (!clean) return null
        const state = get()
        if (!findLeaf(state.splitTree, leafId)) return null
        const nextTree = updateLeaf(state.splitTree, leafId, (leaf) => ({
          ...leaf,
          opened: [clean],
          activeTab: clean,
        }))
        set({ draggingAgentId: null, dropTarget: null })
        return commit(nextTree, leafId)
      },

      dropAgentOnLeaf(agentId, leafId, zone) {
        const clean = agentId.trim()
        if (!clean) return null
        set({ draggingAgentId: null, dropTarget: null })
        const state = get()
        if (!findLeaf(state.splitTree, leafId)) return null
        if (zone === 'center') {
          if (leafId === ROOT_LEAF_ID) {
            return { kind: 'navigate', agentId: clean }
          }
          const tree = get().setLeafAgent(leafId, clean)
          return tree ? { kind: 'updated', tree } : null
        }
        const tree = get().splitLeafWithAgent(leafId, zone, clean)
        return tree ? { kind: 'updated', tree } : null
      },

      closeLeaf(leafId) {
        const state = get()
        if (!isSplitTree(state.splitTree)) return null
        const leaves = listLeaves(state.splitTree)
        if (leaves.length <= 1) return null
        if (leafId === ROOT_LEAF_ID) {
          const fallback =
            leaves.find((leaf) => leaf.id !== ROOT_LEAF_ID && leaf.id === state.focusedLeafId) ??
            leaves.find((leaf) => leaf.id !== ROOT_LEAF_ID)
          if (!fallback) return get().collapseAll()
          const res = closeLeafInTree(state.splitTree, fallback.id)
          if (!res) return get().collapseAll()
          const promotedAgent = fallback.activeTab || ''
          const nextTree = updateLeaf(res.tree, ROOT_LEAF_ID, (leaf) => ({
            ...leaf,
            opened: promotedAgent ? [promotedAgent] : [],
            activeTab: promotedAgent,
          }))
          const nextFocus = state.focusedLeafId === fallback.id ? ROOT_LEAF_ID : state.focusedLeafId
          return commit(nextTree, nextFocus)
        }
        const res = closeLeafInTree(state.splitTree, leafId)
        if (!res) return null
        const nextFocus = state.focusedLeafId === leafId ? res.fallbackLeafId : state.focusedLeafId
        return commit(res.tree, nextFocus)
      },

      collapseAll() {
        const state = get()
        const focusedLeaf = findLeaf(state.splitTree, state.focusedLeafId)
        const rootLeaf = findLeaf(state.splitTree, ROOT_LEAF_ID) ?? listLeaves(state.splitTree)[0]
        const keepAgent = focusedLeaf?.activeTab || rootLeaf?.activeTab || ''
        const next = createSingleLeaf(keepAgent ? [keepAgent] : [], keepAgent, ROOT_LEAF_ID)
        return commit(next, ROOT_LEAF_ID)
      },

      setSplitRatio(branchId, ratio) {
        const state = get()
        const next = applySplitRatio(state.splitTree, branchId, ratio)
        if (sameSplitTree(state.splitTree, next)) return null
        return commit(next, state.focusedLeafId)
      },

      reset() {
        const fresh = createSingleLeaf([], '', ROOT_LEAF_ID)
        writeStoredChatSplitTree(fresh)
        set({
          splitTree: fresh,
          focusedLeafId: ROOT_LEAF_ID,
          draggingAgentId: null,
          draggingLeafId: null,
          dropTarget: null,
        })
      },
    }
  })
}

export const chatSplitStore: ChatSplitStore = createChatSplitStore(readStoredChatSplitTree())
