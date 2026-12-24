import { createStore, type StoreApi } from 'zustand/vanilla'
import { onAppEvent } from '@biu/web-client/app-events'
import { registerWorkspaceCache } from '@biu/web-client/cache'
import { readStorageString, removeStorageKey, writeStorageString } from '@biu/web-client/client-storage'
import {
  DEFAULT_SPLIT_RATIO,
  ROOT_LEAF_ID,
  clampSplitRatio,
  closeLeafInTree,
  computeSplitLayout,
  createSingleLeaf,
  findLeaf,
  isSplitTree,
  listLeaves,
  sameSplitTree,
  setSplitRatio as applySplitRatio,
  splitLeaf,
  updateLeaf,
  type PaneDropZone,
  type SplitDirection,
  type SplitEdge,
  type SplitLeafNode,
  type SplitNode,
} from './workbench-split-tree.ts'

export const CHAT_AGENT_DRAG_MIME = 'application/x-biu-agent-id'
export const CHAT_LEAF_DRAG_MIME = 'application/x-biu-chat-leaf-id'
export const CHAT_AGENT_DRAG_PREFIX = 'biu-agent:'
export const CHAT_SPLIT_STORAGE_KEY = 'biu.chat.splitTree.v1'
const CHAT_SPLIT_STORAGE_OPTS = { area: 'local', scope: 'workspace' } as const
const MAX_PERSISTED_CHAT_LEAVES = 16

export type PersistedChatSplitState = {
  splitTree: SplitNode
  focusedLeafId: string
}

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
    candidates?: string | ReadonlyArray<string> | null,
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
  pruneMissingAgents: (validAgentIds: ReadonlySet<string>) => SplitNode | null
  removeAgentLeaves: (agentId: string) => SplitNode | null
  reloadFromStorage: () => void
  reset: () => void
}

export type ChatSplitStore = StoreApi<ChatSplitState>

function normalizeEdge(placement: SplitDirection | SplitEdge): SplitEdge {
  if (placement === 'row') return 'right'
  if (placement === 'column') return 'bottom'
  return placement
}

function defaultChatSplitState(): PersistedChatSplitState {
  return {
    splitTree: createSingleLeaf([], '', ROOT_LEAF_ID),
    focusedLeafId: ROOT_LEAF_ID,
  }
}

/**
 * 独立校验持久化聊天分栏树（区别于 `normalizeSplitTree` / `sanitizeSplitTree`）：
 * - 不要求传入 `validOpened`（冷启动时 sessions 尚未加载，绝不可误清空）；
 * - 强制单窗口 `agentId` 唯一性不变量：清理历史持久化数据中的重复代理分栏；
 * - 校验节点结构、夹紧分屏比例、保证节点 ID 唯一且树中存在 `ROOT_LEAF_ID`。
 */
export function sanitizeChatSplitTree(raw: unknown): SplitNode | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const usedNodeIds = new Set<string>()
  const seenAgents = new Set<string>()
  let leafCount = 0
  let fallbackSeq = 0

  const allocId = (candidate: unknown, prefix: 'leaf' | 'split'): string => {
    const rawId = typeof candidate === 'string' ? candidate.trim().slice(0, 80) : ''
    if (rawId && !usedNodeIds.has(rawId)) {
      usedNodeIds.add(rawId)
      return rawId
    }
    fallbackSeq += 1
    let generated = `${prefix}-restored-${fallbackSeq}`
    while (usedNodeIds.has(generated)) {
      fallbackSeq += 1
      generated = `${prefix}-restored-${fallbackSeq}`
    }
    usedNodeIds.add(generated)
    return generated
  }

  const walk = (node: unknown): SplitNode | null => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null
    const rec = node as Record<string, unknown>
    if (rec.kind === 'leaf') {
      if (leafCount >= MAX_PERSISTED_CHAT_LEAVES) return null
      const rawActive = typeof rec.activeTab === 'string' ? rec.activeTab.trim().slice(0, 160) : ''
      const rawOpened = Array.isArray(rec.opened)
        ? rec.opened
            .map((item) => (typeof item === 'string' ? item.trim().slice(0, 160) : ''))
            .filter(Boolean)
        : []
      const agentId = rawActive || rawOpened[0] || ''
      if (agentId) {
        if (seenAgents.has(agentId)) return null
        seenAgents.add(agentId)
      }
      const id = allocId(rec.id, 'leaf')
      if (!agentId && id !== ROOT_LEAF_ID) return null
      leafCount += 1
      return {
        kind: 'leaf',
        id,
        opened: agentId ? [agentId] : [],
        activeTab: agentId,
      }
    }
    if (rec.kind === 'split') {
      const direction: SplitDirection = rec.direction === 'column' ? 'column' : 'row'
      const first = walk(rec.first)
      const second = walk(rec.second)
      if (!first && !second) return null
      if (!first) return second
      if (!second) return first
      const id = allocId(rec.id, 'split')
      const ratio = clampSplitRatio(typeof rec.ratio === 'number' ? rec.ratio : DEFAULT_SPLIT_RATIO)
      return { kind: 'split', id, direction, ratio, first, second }
    }
    return null
  }

  let tree = walk(raw)
  if (!tree || !isSplitTree(tree)) return null
  if (!findLeaf(tree, ROOT_LEAF_ID)) {
    const firstLeaf = listLeaves(tree)[0]
    if (!firstLeaf) return null
    tree = updateLeaf(tree, firstLeaf.id, (leaf) => ({ ...leaf, id: ROOT_LEAF_ID }))
  }
  return tree
}

export function readStoredChatSplitState(): PersistedChatSplitState {
  try {
    const raw = readStorageString(CHAT_SPLIT_STORAGE_KEY, CHAT_SPLIT_STORAGE_OPTS)
    if (!raw) return defaultChatSplitState()
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return defaultChatSplitState()
    }
    const rec = parsed as Record<string, unknown>
    const rawTree = 'splitTree' in rec ? rec.splitTree : parsed
    const rawFocusedLeafId = typeof rec.focusedLeafId === 'string' ? rec.focusedLeafId.trim() : ''
    const tree = sanitizeChatSplitTree(rawTree)
    if (!tree) return defaultChatSplitState()
    const focusedLeafId =
      (rawFocusedLeafId && findLeaf(tree, rawFocusedLeafId)?.id) ||
      findLeaf(tree, ROOT_LEAF_ID)?.id ||
      listLeaves(tree)[0]?.id ||
      ROOT_LEAF_ID
    return { splitTree: tree, focusedLeafId }
  } catch {
    return defaultChatSplitState()
  }
}

function writeStoredChatSplitState(tree: SplitNode, focusedLeafId: string): void {
  try {
    if (!isSplitTree(tree)) {
      removeStorageKey(CHAT_SPLIT_STORAGE_KEY, CHAT_SPLIT_STORAGE_OPTS)
      return
    }
    const resolvedFocus =
      findLeaf(tree, focusedLeafId)?.id ??
      findLeaf(tree, ROOT_LEAF_ID)?.id ??
      listLeaves(tree)[0]?.id ??
      ROOT_LEAF_ID
    writeStorageString(
      CHAT_SPLIT_STORAGE_KEY,
      JSON.stringify({ version: 2, splitTree: tree, focusedLeafId: resolvedFocus }),
      CHAT_SPLIT_STORAGE_OPTS,
    )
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

export function hasLeafDragPayload(
  store: ChatSplitStore,
  event: { dataTransfer?: DataTransfer | null },
): boolean {
  if (store.getState().draggingLeafId) return true
  const types = event.dataTransfer?.types
  if (!types) return false
  for (let i = 0; i < types.length; i += 1) {
    if (types[i] === CHAT_LEAF_DRAG_MIME) return true
  }
  return false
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

export function findLeafByAgent(tree: SplitNode, agentId: string): SplitLeafNode | null {
  const clean = agentId.trim()
  if (!clean) return null
  return listLeaves(tree).find((leaf) => leaf.activeTab === clean) ?? null
}

/**
 * 冷启动（硬刷新后 `sessionView.agentId` 尚未就绪）时，解析已持久化的分栏树应同步给主会话视图的 `agentId`：
 * - 非分栏状态或主分栏无代理：返回 null，交由默认路由逻辑处理；
 * - `/agents/:id` 路由：若 `:id` 打开在某个副分栏中，则主会话仍应加载持久化的 `ROOT_LEAF_ID` 代理（并聚焦该副分栏），避免覆盖主分栏或产生重复；
 * - 通用工作台/首页/模块路由（`/w/default/home`、`/` 等未在 URL 指定特定代理的路由）：直接返回持久化的 `ROOT_LEAF_ID` 代理，绝不让默认的 `loadMostRecentSession()` 反向覆盖已持久化的主分栏代理。
 */
export function resolveColdStartSplitPrimaryAgent(
  state: Pick<ChatSplitState, 'splitTree' | 'focusedLeafId'>,
  route: { kind: string; agentId?: string },
): { rootAgent: string; focusLeafId?: string } | null {
  if (!isSplitTree(state.splitTree)) return null
  const rootAgent = findLeaf(state.splitTree, ROOT_LEAF_ID)?.activeTab?.trim() || ''
  if (!rootAgent) return null
  if (route.kind === 'session') {
    const routeAgent = route.agentId?.trim() || ''
    if (!routeAgent || routeAgent === rootAgent) return null
    const leafWithRoute = findLeafByAgent(state.splitTree, routeAgent)
    if (leafWithRoute && leafWithRoute.id !== ROOT_LEAF_ID) {
      return { rootAgent, focusLeafId: leafWithRoute.id }
    }
    return null
  }
  if (route.kind === 'auth' || route.kind === 'channel') return null
  return { rootAgent }
}

/**
 * 已处于分栏态且主会话已就绪时，解析 URL 会话路由应当如何作用于分栏树：
 * - 若目标代理已在某个副分栏打开（且为纯会话聊天视图），仅聚焦该副分栏并跳过 `sessionView.applyRoute`，
 *   避免 `syncPrimaryAgent` 误将副分栏与主分栏互换位置；
 * - 若目标代理正是主分栏代理（且为纯会话聊天视图），确保聚焦主分栏，同时允许调用方继续同步主会话；
 * - 其他情况返回 null，交由默认路由逻辑处理。
 */
export function resolveActiveSplitSessionRoute(
  state: Pick<ChatSplitState, 'splitTree' | 'focusedLeafId'>,
  route: { kind: string; agentId?: string; view?: string; workbenchContent?: unknown },
): { action: 'focus-secondary'; leafId: string } | { action: 'focus-root'; leafId: string } | null {
  if (!isSplitTree(state.splitTree)) return null
  if (route.kind !== 'session') return null
  if (route.view && route.view !== 'chat') return null
  if (route.workbenchContent) return null
  const routeAgent = route.agentId?.trim() || ''
  if (!routeAgent) return null
  const leaf = findLeafByAgent(state.splitTree, routeAgent)
  if (!leaf) return null
  if (leaf.id !== ROOT_LEAF_ID) {
    return { action: 'focus-secondary', leafId: leaf.id }
  }
  if (state.focusedLeafId !== ROOT_LEAF_ID) {
    return { action: 'focus-root', leafId: ROOT_LEAF_ID }
  }
  return null
}

export function getFocusedSplitAgentId(state: Pick<ChatSplitState, 'splitTree' | 'focusedLeafId'>): string | null {
  const leaf = findLeaf(state.splitTree, state.focusedLeafId) ?? listLeaves(state.splitTree)[0]
  return leaf?.activeTab?.trim() || null
}

export function createChatSplitStore(
  initial?: SplitNode | PersistedChatSplitState,
): ChatSplitStore {
  const startTree =
    initial && 'splitTree' in initial
      ? initial.splitTree
      : (initial ?? createSingleLeaf([], '', ROOT_LEAF_ID))
  const requestedFocus = initial && 'splitTree' in initial ? initial.focusedLeafId : undefined
  const startFocus =
    (requestedFocus && findLeaf(startTree, requestedFocus)?.id) ||
    findLeaf(startTree, ROOT_LEAF_ID)?.id ||
    listLeaves(startTree)[0]?.id ||
    ROOT_LEAF_ID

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
      writeStoredChatSplitState(nextTree, resolvedFocus)
      set({ splitTree: nextTree, focusedLeafId: resolvedFocus })
      return nextTree
    }

    return {
      splitTree: startTree,
      focusedLeafId: startFocus,
      draggingAgentId: null,
      draggingLeafId: null,
      dropTarget: null,

      syncPrimaryAgent(agentId) {
        const clean = agentId?.trim() || ''
        const state = get()
        const rootLeaf = findLeaf(state.splitTree, ROOT_LEAF_ID)
        if (!rootLeaf) return
        // 冷启动/路由尚未就绪时 primaryAgentId 可能暂为 null，切勿清空已持久化的主分栏代理
        if (!clean && rootLeaf.activeTab) return
        if (
          rootLeaf.activeTab === clean &&
          (clean ? rootLeaf.opened[0] === clean && rootLeaf.opened.length === 1 : rootLeaf.opened.length === 0)
        ) {
          return
        }
        // 单窗口 agentId 唯一性不变量：若外部切到已在某个副分栏打开的代理，与主分栏互换（或主分栏为空时收敛关闭副分栏），绝不产生重复
        if (clean && isSplitTree(state.splitTree)) {
          const otherLeaf = listLeaves(state.splitTree).find(
            (leaf) => leaf.id !== ROOT_LEAF_ID && leaf.activeTab === clean,
          )
          if (otherLeaf) {
            const prevRootAgent = rootLeaf.activeTab?.trim() || ''
            if (prevRootAgent) {
              let nextTree = updateLeaf(state.splitTree, otherLeaf.id, (leaf) => ({
                ...leaf,
                opened: [prevRootAgent],
                activeTab: prevRootAgent,
              }))
              nextTree = updateLeaf(nextTree, ROOT_LEAF_ID, (leaf) => ({
                ...leaf,
                opened: [clean],
                activeTab: clean,
              }))
              commit(nextTree, ROOT_LEAF_ID)
              return
            }
            const closed = closeLeafInTree(state.splitTree, otherLeaf.id, ROOT_LEAF_ID)
            const nextTree = updateLeaf(closed.tree, ROOT_LEAF_ID, (leaf) => ({
              ...leaf,
              opened: [clean],
              activeTab: clean,
            }))
            commit(nextTree, ROOT_LEAF_ID)
            return
          }
        }
        const nextTree = updateLeaf(state.splitTree, ROOT_LEAF_ID, (leaf) => ({
          ...leaf,
          opened: clean ? [clean] : [],
          activeTab: clean,
        }))
        if (!sameSplitTree(state.splitTree, nextTree)) {
          if (isSplitTree(nextTree)) {
            writeStoredChatSplitState(nextTree, state.focusedLeafId)
          }
          set({ splitTree: nextTree })
        }
      },

      focusLeaf(leafId) {
        const state = get()
        const leaf = findLeaf(state.splitTree, leafId)
        if (!leaf) return null
        if (state.focusedLeafId !== leafId) {
          if (isSplitTree(state.splitTree)) {
            writeStoredChatSplitState(state.splitTree, leafId)
          }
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

        let tempSourceId = `${splitRes.newLeafId}-old-source`
        while (findLeaf(splitRes.tree, tempSourceId)) {
          tempSourceId += '-x'
        }
        const detached = updateLeaf(splitRes.tree, sourceLeafId, (leaf) => ({
          ...leaf,
          id: tempSourceId,
        }))
        const relocated = updateLeaf(detached, splitRes.newLeafId, (leaf) => ({
          ...leaf,
          id: sourceLeafId,
        }))
        const closed = closeLeafInTree(relocated, tempSourceId, sourceLeafId)
        if (!closed) return null
        const committed = commit(closed.tree, sourceLeafId)
        return { kind: 'moved', tree: committed }
      },

      splitLeafWithAgent(leafId, placement, agentId) {
        const clean = agentId.trim()
        if (!clean) return null
        const state = get()
        const target = findLeaf(state.splitTree, leafId)
        if (!target) return null
        const edge = normalizeEdge(placement)
        const existingLeaf = findLeafByAgent(state.splitTree, clean)
        if (existingLeaf) {
          set({ draggingAgentId: null, draggingLeafId: null, dropTarget: null })
          if (existingLeaf.id === leafId) {
            get().focusLeaf(existingLeaf.id)
            return get().splitTree
          }
          const moved = get().moveLeaf(existingLeaf.id, leafId, edge)
          return moved?.tree ?? null
        }
        const direction: SplitDirection = edge === 'left' || edge === 'right' ? 'row' : 'column'
        const place: 'before' | 'after' = edge === 'left' || edge === 'top' ? 'before' : 'after'
        const res = splitLeaf(state.splitTree, leafId, direction, clean, place)
        set({ draggingAgentId: null, draggingLeafId: null, dropTarget: null })
        return commit(res.tree, res.newLeafId)
      },

      splitLeafDuplicate(leafId, direction, candidates) {
        const state = get()
        const target = findLeaf(state.splitTree, leafId)
        if (!target) return null
        const openedAgents = new Set(
          listLeaves(state.splitTree)
            .map((leaf) => leaf.activeTab?.trim())
            .filter((id): id is string => Boolean(id)),
        )
        const candidateList = Array.isArray(candidates)
          ? candidates
          : typeof candidates === 'string' && candidates.trim()
            ? [candidates]
            : []
        const nextAgentId = candidateList
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .find((id) => Boolean(id) && !openedAgents.has(id))
        if (!nextAgentId) return null
        const res = splitLeaf(state.splitTree, leafId, direction, nextAgentId, 'after')
        return commit(res.tree, res.newLeafId)
      },

      setLeafAgent(leafId, agentId) {
        const clean = agentId.trim()
        if (!clean) return null
        const state = get()
        const targetLeaf = findLeaf(state.splitTree, leafId)
        if (!targetLeaf) return null
        set({ draggingAgentId: null, draggingLeafId: null, dropTarget: null })
        if (targetLeaf.activeTab === clean) {
          get().focusLeaf(leafId)
          return get().splitTree
        }
        const otherLeaf = findLeafByAgent(state.splitTree, clean)
        if (otherLeaf && otherLeaf.id !== leafId) {
          const swapped = get().moveLeaf(otherLeaf.id, leafId, 'center')
          return swapped?.tree ?? null
        }
        const nextTree = updateLeaf(state.splitTree, leafId, (leaf) => ({
          ...leaf,
          opened: [clean],
          activeTab: clean,
        }))
        return commit(nextTree, leafId)
      },

      dropAgentOnLeaf(agentId, leafId, zone) {
        const clean = agentId.trim()
        if (!clean) return null
        set({ draggingAgentId: null, draggingLeafId: null, dropTarget: null })
        const state = get()
        if (!findLeaf(state.splitTree, leafId)) return null
        const existingLeaf = findLeafByAgent(state.splitTree, clean)
        if (existingLeaf) {
          if (existingLeaf.id === leafId) {
            get().focusLeaf(existingLeaf.id)
            return { kind: 'updated', tree: get().splitTree }
          }
          const moved = get().moveLeaf(existingLeaf.id, leafId, zone)
          if (!moved) return null
          if (moved.rootAgentChanged) {
            return { kind: 'navigate', agentId: moved.rootAgentChanged }
          }
          return { kind: 'updated', tree: moved.tree }
        }
        if (zone === 'center') {
          if (leafId === ROOT_LEAF_ID) {
            if (isSplitTree(state.splitTree)) {
              const nextTree = updateLeaf(state.splitTree, ROOT_LEAF_ID, (leaf) => ({
                ...leaf,
                opened: [clean],
                activeTab: clean,
              }))
              commit(nextTree, ROOT_LEAF_ID)
            }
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
          const res = closeLeafInTree(state.splitTree, fallback.id, state.focusedLeafId)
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
        const res = closeLeafInTree(state.splitTree, leafId, state.focusedLeafId)
        if (!res) return null
        const nextFocus = state.focusedLeafId === leafId ? res.focusedLeafId : state.focusedLeafId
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

      pruneMissingAgents(validAgentIds) {
        if (validAgentIds.size === 0) return null
        const state = get()
        if (!isSplitTree(state.splitTree)) return null
        const staleLeafIds = listLeaves(state.splitTree)
          .filter((leaf) => leaf.id !== ROOT_LEAF_ID && leaf.activeTab && !validAgentIds.has(leaf.activeTab))
          .map((leaf) => leaf.id)
        if (staleLeafIds.length === 0) return null
        let nextTree = state.splitTree
        let nextFocus = state.focusedLeafId
        for (const leafId of staleLeafIds) {
          if (!isSplitTree(nextTree)) break
          if (!findLeaf(nextTree, leafId)) continue
          const res = closeLeafInTree(nextTree, leafId, nextFocus)
          nextTree = res.tree
          nextFocus = nextFocus === leafId ? res.focusedLeafId : nextFocus
        }
        if (sameSplitTree(state.splitTree, nextTree) && state.focusedLeafId === nextFocus) {
          return null
        }
        return commit(nextTree, nextFocus)
      },

      removeAgentLeaves(agentId) {
        const clean = agentId.trim()
        if (!clean) return null
        const state = get()
        if (!isSplitTree(state.splitTree)) return null
        const matchingSecondary = listLeaves(state.splitTree)
          .filter((leaf) => leaf.id !== ROOT_LEAF_ID && leaf.activeTab === clean)
          .map((leaf) => leaf.id)
        let changed = false
        for (const leafId of matchingSecondary) {
          if (get().closeLeaf(leafId)) changed = true
        }
        const rootLeaf = findLeaf(get().splitTree, ROOT_LEAF_ID)
        if (rootLeaf?.activeTab === clean && isSplitTree(get().splitTree)) {
          if (get().closeLeaf(ROOT_LEAF_ID)) changed = true
        }
        return changed ? get().splitTree : null
      },

      reloadFromStorage() {
        const restored = readStoredChatSplitState()
        set({
          splitTree: restored.splitTree,
          focusedLeafId: restored.focusedLeafId,
          draggingAgentId: null,
          draggingLeafId: null,
          dropTarget: null,
        })
      },

      reset() {
        const fresh = createSingleLeaf([], '', ROOT_LEAF_ID)
        writeStoredChatSplitState(fresh, ROOT_LEAF_ID)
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

export const chatSplitStore: ChatSplitStore = createChatSplitStore(readStoredChatSplitState())

registerWorkspaceCache('chat-split-store', () => {
  chatSplitStore.getState().reloadFromStorage()
})

onAppEvent('biu:workspace-switch', () => {
  chatSplitStore.getState().reloadFromStorage()
})
