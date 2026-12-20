import { useEffect, useLayoutEffect, useRef } from 'react'
import { onAppEvents } from '@biu/web-client/app-events'
import { registerWorkbenchLiveContextProvider } from '@biu/web-session-view'
import type { SessionInspectorBind } from '@biu/types/session'
import { subscribeInspectorCaptions } from '../inspector-captions.ts'
import type { WorkbenchLayoutStore } from '../workbench-layout-store.ts'
import type { SplitNode } from '../workbench-split-tree.ts'
import type { WorkbenchTabMeta } from '../workbench-stage-pane.tsx'
import type { InspectorFollowMode } from '../workbench-store.ts'
import {
  buildCurrentWorkbenchLiveSummary,
  createWorkbenchLiveStateReporter,
  registerWorkbenchExecutorHost,
  type WorkbenchExecutorHost,
} from '../workbench-command-executor.ts'

export interface UseWorkbenchLiveSyncParams {
  open: boolean
  inspectorMode: InspectorFollowMode
  activeWorkbenchId: string
  agentId: string | null
  sessionLabel: string
  splitTree: SplitNode
  focusedLeafId: string
  pinned: string[]
  dbPathRev: number
  allowedTabs: string[]
  headerTabById: Map<string, WorkbenchTabMeta>
  layoutStore: WorkbenchLayoutStore
  captureBind: () => SessionInspectorBind
  onCloseTabs?: (removed: string[]) => void
}

export function useWorkbenchLiveSync({
  open,
  inspectorMode,
  activeWorkbenchId,
  agentId,
  sessionLabel,
  splitTree,
  focusedLeafId,
  pinned,
  dbPathRev,
  allowedTabs,
  headerTabById,
  layoutStore,
  captureBind,
  onCloseTabs,
}: UseWorkbenchLiveSyncParams): void {
  const latestRef = useRef({
    open,
    agentId,
    sessionLabel,
    allowedTabs,
    headerTabById,
    captureBind,
    onCloseTabs,
  })

  useLayoutEffect(() => {
    latestRef.current = {
      open,
      agentId,
      sessionLabel,
      allowedTabs,
      headerTabById,
      captureBind,
      onCloseTabs,
    }
  })

  const hostRef = useRef<WorkbenchExecutorHost | null>(null)
  const reporterRef = useRef<ReturnType<typeof createWorkbenchLiveStateReporter> | null>(null)

  useEffect(() => {
    const host: WorkbenchExecutorHost = {
      getLayoutStore: () => layoutStore,
      getOpen: () => latestRef.current.open,
      getAgentId: () => latestRef.current.agentId,
      getSessionLabel: () => latestRef.current.sessionLabel,
      getAllowedTabs: () => latestRef.current.allowedTabs,
      getTabTitle: (windowId: string) => latestRef.current.headerTabById.get(windowId)?.label,
      captureBind: () => latestRef.current.captureBind(),
      onCloseTabs: (removed: string[]) => latestRef.current.onCloseTabs?.(removed),
    }
    hostRef.current = host
    const reporter = createWorkbenchLiveStateReporter({ debounceMs: 300 })
    reporterRef.current = reporter

    const unregisterHost = registerWorkbenchExecutorHost(host)
    const unregisterLiveCtx = registerWorkbenchLiveContextProvider(() => {
      const summary = buildCurrentWorkbenchLiveSummary(host)
      return {
        workbenchMode: summary.workbenchMode,
        workbenchId: summary.workbenchId,
        workbenchOpen: summary.workbenchOpen,
        workbenchSummary: summary.workbenchSummary,
      }
    })
    const unsubCaptions = subscribeInspectorCaptions(() => {
      reporter.schedule(host)
    })
    const unsubWorkspace = onAppEvents(['biu:workspace-switch', 'biu:account-token'], () => {
      reporter.resetDigest()
      reporter.schedule(host)
    })

    reporter.schedule(host)

    return () => {
      unsubWorkspace()
      unsubCaptions()
      unregisterLiveCtx()
      unregisterHost()
      reporter.dispose()
      if (hostRef.current === host) hostRef.current = null
      if (reporterRef.current === reporter) reporterRef.current = null
    }
  }, [layoutStore])

  useEffect(() => {
    if (hostRef.current && reporterRef.current) {
      reporterRef.current.schedule(hostRef.current)
    }
  }, [open, inspectorMode, activeWorkbenchId, agentId, splitTree, focusedLeafId, pinned, dbPathRev])
}
