import { useMemo, useSyncExternalStore } from 'react'
import { resolveSessionMascot } from '@biu/public-mascot'
import {
  computeAgentStatusMap,
  type AgentRingStatus,
  type bindSessionView,
  type SessionViewService,
  type SessionViewState,
} from '@biu/web-session-view'
import type { SessionInspectorBind } from '@biu/types/session'
import { isInspectorPaneAbandoned, restoreInspectorDbPaths, snapshotInspectorDbPaths } from '../data-bridge.ts'
import { slotTabId, touchInspectorMountedPanes } from '../inspector-panels.ts'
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
  findLeafByTab,
  listLeaves,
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
  const agentId = useSessionViewState(sessionView, useSessionView, (state) => state.agentId)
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
  const sessionBusy = useSessionViewState(sessionView, useSessionView, (state) =>
    Boolean(state.agentId && state.busyAgents[state.agentId]),
  )
  const sessionStatus = useSessionViewState(sessionView, useSessionView, (state): AgentRingStatus => {
    const id = state.agentId
    if (!id) return 'idle'
    return computeAgentStatusMap(state)[id] ?? 'idle'
  })
  const sessionIdentity = agentId ? resolveSessionMascot(agentId, currentSession?.mascot) : null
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
  const restoredTree = readStoredSplitTree(ctxKey, openedNext, tabNext)
  const owner = tabNext ? findLeafByTab(restoredTree, tabNext) : null
  const focusId = owner?.id ?? listLeaves(restoredTree)[0]!.id
  const finalTree = tabNext && owner ? setLeafActiveTab(restoredTree, owner.id, tabNext) : restoredTree
  return {
    tree: finalTree,
    focusedLeafId: focusId,
    opened: allOpenedTabs(finalTree),
    pinned: pinnedNext,
    activeTab: tabNext,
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
  })
}

export function computeInitialMountedPanes(open: boolean, splitTree: SplitNode): string[] {
  let initial: string[] = []
  if (open) {
    const initOpened = allOpenedTabs(splitTree)
    for (const leaf of listLeaves(splitTree)) {
      const id = leaf.activeTab
      if (id && slotTabId(id) !== WORKBENCH_CATALOG_TAB_ID && slotTabId(id) !== WORKBENCH_DIRECTORY_TAB_ID) {
        initial = touchInspectorMountedPanes(initial, id, initOpened)
      }
    }
  }
  return initial
}
