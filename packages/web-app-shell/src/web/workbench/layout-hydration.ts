import { useMemo, useSyncExternalStore } from 'react'
import { useStore } from 'zustand'
import { isAgentStateActive } from '@biu/web-client/agent-status'
import { resolveSessionMascot } from '@biu/public-mascot'
import type { bindSessionView, SessionViewService, SessionViewState } from '@biu/web-session-view'
import type { SessionInspectorBind } from '@biu/types/session'
import { chatSplitStore, getFocusedSplitAgentId } from '../chat-split-store.ts'
import { isInspectorPaneAbandoned, restoreInspectorDbPaths, snapshotInspectorDbPaths } from '../data-bridge.ts'
import { INSPECTOR_KEEP_ALIVE_LIMIT, slotTabId, touchInspectorMountedPanes } from '../inspector-panels.ts'
import type { SessionHint } from '../shell-search.tsx'
import {
  FOLLOW_LAST_CONTEXT_KEY,
  WORKBENCH_CATALOG_TAB_ID,
  WORKBENCH_DIRECTORY_TAB_ID,
  createWorkbenchLayoutStore,
  readLocalWorkbenchBind,
  readStoredSplitTree,
} from '../workbench-layout-store.ts'
import {
  allOpenedTabs,
  findLeaf,
  findLeafByTab,
  isSplitTree,
  listLeaves,
  normalizeSplitTree,
  setLeafActiveTab,
  type SplitNode,
} from '../workbench-split-tree.ts'
import {
  getCustomWorkbenchBind,
  orderOpenedTabsWithPinned,
  type InspectorFollowMode,
} from '../workbench-store.ts'

const noopSubscribe = () => () => {}

export function useSessionViewState<S>(
  source: SessionViewService,
  fallbackReader: ReturnType<typeof bindSessionView>,
  sel: (state: SessionViewState) => S,
): S {
  const hasStore = typeof source?.subscribe === 'function' && typeof source?.get === 'function'
  const read = () => (hasStore ? sel(source.get()) : fallbackReader(sel))
  return useSyncExternalStore(hasStore ? source.subscribe : noopSubscribe, read, read)
}

export function useWorkbenchSessionViewData(
  sessionView: SessionViewService,
  useSessionView: ReturnType<typeof bindSessionView>,
) {
  const storeAgentId = useSessionViewState(sessionView, useSessionView, (state) => state.agentId)
  const focusedSplitAgentId = useStore(chatSplitStore, (state) =>
    isSplitTree(state.splitTree) ? getFocusedSplitAgentId(state) : null,
  )
  const agentId = focusedSplitAgentId || storeAgentId
  const rawSessions = useSessionViewState(sessionView, useSessionView, (state) => state.sessions)
  const currentSession = useMemo(
    () => (agentId ? rawSessions.find((item) => item.id === agentId) : undefined),
    [rawSessions, agentId],
  )
  const searchSessions = useMemo<SessionHint[]>(
    () =>
      (rawSessions ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        tags: item.tag?.tags,
        updatedAt: item.updatedAt,
        mascot: item.mascot ?? undefined,
      })),
    [rawSessions],
  )
  const sessionStatus = useSessionViewState(sessionView, useSessionView, (state) =>
    agentId ? state.agentStates?.[agentId] : undefined,
  )
  const sessionBusy = isAgentStateActive(sessionStatus)
  const sessionIdentity = useMemo(
    () => (agentId ? resolveSessionMascot(agentId, currentSession?.mascot) : null),
    [agentId, currentSession?.mascot],
  )
  const sessionLabel = (currentSession?.title || '').trim() || (sessionIdentity ? `${sessionIdentity.shape}` : '')
  const sessionProjectPath = currentSession?.project?.path?.trim() || undefined
  const focusCallId = useSessionViewState(sessionView, useSessionView, (state) => state.focusCallId)
  const inspectorReady = useSessionViewState(sessionView, useSessionView, (state) => state.inspectorReady)
  const sessionInspector = useSessionViewState(sessionView, useSessionView, (state) => state.sessionInspector)

  return {
    agentId,
    searchSessions,
    sessionBusy,
    sessionStatus,
    sessionIdentity,
    sessionLabel,
    sessionProjectPath,
    focusCallId,
    inspectorReady,
    sessionInspector,
  }
}

export function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx])
}

export function sameDbPathMap(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  const recA = a ?? {}
  const recB = b ?? {}
  const keysA = Object.keys(recA)
  const keysB = Object.keys(recB)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (recA[key] !== recB[key]) return false
  }
  return true
}

export function sameWindowMetaMap(
  a: Record<string, Record<string, unknown>> | undefined,
  b: Record<string, Record<string, unknown>> | undefined,
): boolean {
  const recA = a ?? {}
  const recB = b ?? {}
  const keysA = Object.keys(recA)
  const keysB = Object.keys(recB)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!(key in recB)) return false
    if (recA[key] === recB[key]) continue
    try {
      if (JSON.stringify(recA[key]) !== JSON.stringify(recB[key])) return false
    } catch {
      return false
    }
  }
  return true
}

export const RETIRED_INSPECTOR_TABS = new Set(['traj', 'usage', 'channel-run'])

export function resolveHydratedWorkbenchLayout(bind: SessionInspectorBind | undefined, ctxKey: string) {
  const rawOpened = (bind?.opened ?? []).filter(
    (id) => !RETIRED_INSPECTOR_TABS.has(slotTabId(id)) && !isInspectorPaneAbandoned(id),
  )
  const ordered = orderOpenedTabsWithPinned(rawOpened, bind?.pinned ?? [])
  const openedNext = ordered.opened
  const pinnedNext = ordered.pinned
  const rawTab =
    bind?.tab && !RETIRED_INSPECTOR_TABS.has(slotTabId(bind.tab)) && !isInspectorPaneAbandoned(bind.tab)
      ? bind.tab
      : ''
  const tabNext = rawTab && openedNext.includes(rawTab) ? rawTab : rawTab || openedNext[0] || ''
  // V2: prefer server/bind-persisted splitTree when present; fall back to localStorage splitTree for legacy binds
  const restoredTree = bind?.splitTree
    ? normalizeSplitTree(bind.splitTree, openedNext, tabNext)
    : readStoredSplitTree(ctxKey, openedNext, tabNext)
  const explicitFocusLeaf = bind?.focusedLeafId ? findLeaf(restoredTree, bind.focusedLeafId) : null
  const owner = tabNext ? findLeafByTab(restoredTree, tabNext) : null
  const focusId =
    explicitFocusLeaf && (!tabNext || explicitFocusLeaf.opened.includes(tabNext) || explicitFocusLeaf.activeTab === tabNext)
      ? explicitFocusLeaf.id
      : (owner?.id ?? explicitFocusLeaf?.id ?? listLeaves(restoredTree)[0]!.id)
  const finalTree = tabNext && owner ? setLeafActiveTab(restoredTree, owner.id, tabNext) : restoredTree
  const finalOpened = allOpenedTabs(finalTree)
  const finalOpenedSet = new Set(finalOpened)
  const windowMeta: Record<string, Record<string, unknown>> = {}
  if (bind?.windowMeta) {
    for (const [windowId, meta] of Object.entries(bind.windowMeta)) {
      if (finalOpenedSet.has(windowId) && meta && typeof meta === 'object' && !Array.isArray(meta)) {
        windowMeta[windowId] = { ...meta }
      }
    }
  }
  return {
    tree: finalTree,
    focusedLeafId: focusId,
    opened: finalOpened,
    pinned: pinnedNext,
    activeTab: tabNext,
    windowMeta,
  }
}

export function createInitialWorkbenchLayoutStore(
  inspectorMode: InspectorFollowMode,
  activeWorkbenchId: string,
  agentId: string | null,
  inspectorReady: boolean,
  sessionInspector: SessionInspectorBind | undefined,
) {
  const initialBind =
    inspectorMode === 'independent'
      ? getCustomWorkbenchBind(activeWorkbenchId)
      : agentId && inspectorReady
        ? sessionInspector
        : readLocalWorkbenchBind()
  if (
    initialBind?.dbPaths &&
    Object.keys(initialBind.dbPaths).length > 0 &&
    Object.keys(snapshotInspectorDbPaths()).length === 0
  ) {
    restoreInspectorDbPaths({ ...initialBind.dbPaths })
  }
  const initialCtxKey =
    inspectorMode === 'independent'
      ? `independent:${activeWorkbenchId || 'default'}`
      : agentId
        ? `follow:${agentId}`
        : FOLLOW_LAST_CONTEXT_KEY
  const hydrated = resolveHydratedWorkbenchLayout(initialBind, initialCtxKey)
  return createWorkbenchLayoutStore({
    splitTree: hydrated.tree,
    focusedLeafId: hydrated.focusedLeafId,
    pinned: hydrated.pinned,
    windowMeta: hydrated.windowMeta,
  })
}

export function computeInitialMountedPanes(open: boolean, splitTree: SplitNode): string[] {
  let initial: string[] = []
  if (open) {
    const initOpened = allOpenedTabs(splitTree)
    const visibleTabs = listLeaves(splitTree)
      .map((leaf) => leaf.activeTab)
      .filter(
        (id) =>
          Boolean(id) &&
          slotTabId(id) !== WORKBENCH_CATALOG_TAB_ID &&
          slotTabId(id) !== WORKBENCH_DIRECTORY_TAB_ID,
      )
    const limit = Math.max(INSPECTOR_KEEP_ALIVE_LIMIT, visibleTabs.length + 3)
    for (const id of visibleTabs) {
      initial = touchInspectorMountedPanes(initial, id, initOpened, limit)
    }
  }
  return initial
}
