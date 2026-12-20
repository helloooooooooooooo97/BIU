import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useStore } from 'zustand'
import type { SessionViewService, WorkbenchContentRoute } from '@biu/web-session-view'
import { mergeInspectorBind, type SessionInspectorBind } from '@biu/types/session'
import { emitAppEvent, onAppEvents } from '@biu/web-client/app-events'
import {
  isInspectorPaneAbandoned,
  restoreInspectorDbPaths,
  snapshotInspectorDbPaths,
  subscribeInspectorDbPath,
} from '../data-bridge.ts'
import { pruneOpenedForCollections, slotTabId } from '../inspector-panels.ts'
import {
  readLocalWorkbenchBind,
  sameSplitTree,
  writeLocalWorkbenchBind,
  writeStoredSplitTree,
  type WorkbenchCommitMeta,
  type WorkbenchCommitSnapshot,
} from '../workbench-layout-store.ts'
import {
  allOpenedTabs,
  findLeaf,
  listLeaves,
  normalizeSplitTree,
} from '../workbench-split-tree.ts'
import {
  getCustomWorkbenchBind,
  isSuppressingRemoteBindSync,
  orderOpenedTabsWithPinned,
  saveCustomWorkbenchBind,
  setWorkbenchMode,
  syncWorkbenchesFromServer,
  type InspectorFollowMode,
} from '../workbench-store.ts'
import {
  RETIRED_INSPECTOR_TABS,
  createInitialWorkbenchLayoutStore,
  resolveHydratedWorkbenchLayout,
  sameDbPathMap,
  sameStringList,
  sameWindowMetaMap,
} from './layout-hydration.ts'
import type { WorkbenchSharedRefs } from './types.ts'

export interface UseWorkbenchPersistenceParams {
  inspectorMode: InspectorFollowMode
  activeWorkbenchId: string
  workbenches: Array<{ id: string }>
  agentId: string | null
  inspectorReady: boolean
  sessionInspector: SessionInspectorBind | undefined
  sessionView: SessionViewService
  collections?: Array<{ path: string }>
}

export function useWorkbenchPersistence({
  inspectorMode,
  activeWorkbenchId,
  workbenches,
  agentId,
  inspectorReady,
  sessionInspector,
  sessionView,
  collections,
}: UseWorkbenchPersistenceParams) {
  const inspectorModeRef = useRef<InspectorFollowMode>(inspectorMode)
  const activeWorkbenchIdRef = useRef<string>(activeWorkbenchId)
  const prevModeRef = useRef<InspectorFollowMode>(inspectorMode)
  const prevWorkbenchIdRef = useRef<string>(activeWorkbenchId)
  const independentHydratedRef = useRef(false)

  const workbenchContextKey =
    inspectorMode === 'independent'
      ? `independent:${activeWorkbenchId || 'default'}`
      : `follow:${agentId ?? ''}`
  const contextKeyRef = useRef(workbenchContextKey)

  // ── 纯 TS 分屏树 & 标签页状态机（首帧同步读取持久化分屏树与 dbPaths，彻底消除刷新单栏闪烁与重排）──
  const [layoutStore] = useState(() =>
    createInitialWorkbenchLayoutStore(
      inspectorMode,
      activeWorkbenchId,
      agentId,
      inspectorReady,
      sessionInspector,
    ),
  )
  const splitTree = useStore(layoutStore, (s) => s.splitTree)
  const focusedLeafId = useStore(layoutStore, (s) => s.focusedLeafId)
  const pinned = useStore(layoutStore, (s) => s.pinned)

  const focusedLeaf = useMemo(
    () => findLeaf(splitTree, focusedLeafId) ?? listLeaves(splitTree)[0]!,
    [splitTree, focusedLeafId],
  )
  const opened = useMemo(() => allOpenedTabs(splitTree), [splitTree])
  const tab = focusedLeaf.activeTab

  const hydratingRef = useRef(false)
  const urlHydratingRef = useRef(false)
  const hydrateSeqRef = useRef(0)
  const pendingUrlContentRef = useRef<WorkbenchContentRoute | null>(null)
  const openContentInFocusedLeafRef = useRef<(content: WorkbenchContentRoute) => void>(() => {})
  const persistForRef = useRef<string | null>(inspectorMode === 'follow' ? agentId : null)
  const persistReadyRef = useRef(false)
  const pendingPushRef = useRef<{ agentId: string | null; ready: boolean } | null>(null)
  const tabRef = useRef(tab)
  const openedRef = useRef(opened)
  const pinnedRef = useRef(pinned)
  const workbenchesRef = useRef(workbenches)
  const agentIdRef = useRef(agentId)

  const captureBind = useCallback((): SessionInspectorBind => {
    const state = layoutStore.getState()
    return {
      tab: tabRef.current,
      opened: openedRef.current,
      pinned: pinnedRef.current,
      dbPaths: snapshotInspectorDbPaths(),
      splitTree: state.splitTree,
      focusedLeafId: state.focusedLeafId,
      ...(Object.keys(state.windowMeta).length > 0 ? { windowMeta: state.windowMeta } : {}),
    }
  }, [layoutStore])

  const flushPush = useCallback(() => {
    const req = pendingPushRef.current
    pendingPushRef.current = null
    if (!req || hydratingRef.current) return
    const next = captureBind()
    if (inspectorModeRef.current === 'independent') {
      if (activeWorkbenchIdRef.current) saveCustomWorkbenchBind(activeWorkbenchIdRef.current, next)
      return
    }
    writeLocalWorkbenchBind(next)
    if (!req.agentId || !req.ready) return
    void sessionView.patchInspector(req.agentId, next)
  }, [captureBind, sessionView])

  const pushInspector = useCallback(
    (partial?: SessionInspectorBind) => {
      if (hydratingRef.current) return
      if (partial?.tab !== undefined) tabRef.current = partial.tab
      if (partial?.opened !== undefined) openedRef.current = partial.opened
      if (partial?.pinned !== undefined) pinnedRef.current = partial.pinned
      const next = mergeInspectorBind(captureBind(), partial ?? {}) ?? captureBind()
      if (inspectorModeRef.current === 'independent') {
        if (activeWorkbenchIdRef.current) saveCustomWorkbenchBind(activeWorkbenchIdRef.current, next)
        return
      }
      writeLocalWorkbenchBind(next)
      if (!agentId || !inspectorReady) return
      const alreadyQueued = pendingPushRef.current !== null
      pendingPushRef.current = { agentId, ready: inspectorReady }
      if (!alreadyQueued) queueMicrotask(flushPush)
    },
    [agentId, captureBind, flushPush, inspectorReady],
  )

  const handleCommit = useCallback(
    (snapshot: WorkbenchCommitSnapshot, meta: WorkbenchCommitMeta) => {
      openedRef.current = snapshot.opened
      pinnedRef.current = snapshot.pinned
      tabRef.current = snapshot.activeTab
      if (meta.persist && !hydratingRef.current) {
        writeStoredSplitTree(contextKeyRef.current, snapshot.tree)
        if (meta.emitOpened) {
          const scopedAgentId = inspectorModeRef.current === 'follow' ? agentId : null
          emitAppEvent('biu:inspector-opened', { agentId: scopedAgentId, opened: snapshot.opened })
        }
        pushInspector({
          opened: snapshot.opened,
          pinned: snapshot.pinned,
          tab: snapshot.activeTab,
          splitTree: snapshot.tree,
          focusedLeafId: snapshot.focusedLeafId,
          ...(Object.keys(snapshot.windowMeta).length > 0 ? { windowMeta: snapshot.windowMeta } : {}),
        })
      }
    },
    [agentId, pushInspector],
  )

  useEffect(() => {
    void syncWorkbenchesFromServer()
    return onAppEvents(['biu:workspace-switch', 'biu:account-token'], () => {
      void syncWorkbenchesFromServer()
    })
  }, [])

  useLayoutEffect(() => {
    inspectorModeRef.current = inspectorMode
    activeWorkbenchIdRef.current = activeWorkbenchId
    contextKeyRef.current = workbenchContextKey
    tabRef.current = tab
    openedRef.current = opened
    pinnedRef.current = pinned
    workbenchesRef.current = workbenches
    agentIdRef.current = agentId
    layoutStore.getState().setCommitListener(handleCommit)
  })

  useEffect(() => () => layoutStore.getState().setCommitListener(null), [layoutStore])

  const lastAnnouncedOpenedKeyRef = useRef<string | null>(null)
  useEffect(() => {
    const scopedAgentId = inspectorMode === 'follow' ? agentId : null
    const key = `${scopedAgentId ?? ''}|${opened.join(',')}`
    if (lastAnnouncedOpenedKeyRef.current === key) return
    lastAnnouncedOpenedKeyRef.current = key
    emitAppEvent('biu:inspector-opened', { agentId: scopedAgentId, opened })
  }, [agentId, inspectorMode, opened])

  const focusLeaf = useCallback(
    (leafId: string) => {
      const changed = layoutStore.getState().focusLeaf(leafId)
      if (!changed) return
      tabRef.current = changed.activeTab
      pushInspector({ tab: changed.activeTab, focusedLeafId: changed.leafId })
    },
    [layoutStore, pushInspector],
  )

  const toggleInspectorMode = useCallback(() => {
    const current = inspectorModeRef.current
    if (current === 'follow') {
      pendingPushRef.current = null
      if (persistForRef.current && persistReadyRef.current) {
        hydratingRef.current = false
        void sessionView.patchInspector(persistForRef.current, captureBind())
      }
      setWorkbenchMode('independent')
    } else {
      if (activeWorkbenchIdRef.current) {
        saveCustomWorkbenchBind(activeWorkbenchIdRef.current, captureBind())
      }
      setWorkbenchMode('follow')
    }
  }, [captureBind, sessionView])

  useEffect(() => {
    const pruned = pruneOpenedForCollections(opened, collections)
    if (pruned.length === opened.length) return
    const reconciled = normalizeSplitTree(layoutStore.getState().splitTree, pruned, tabRef.current)
    layoutStore.getState().commitTree(reconciled)
  }, [collections, layoutStore, opened])

  const prevContextKeyRef = useRef(workbenchContextKey)
  const [workbenchSwitchTick, setWorkbenchSwitchTick] = useState(0)

  useEffect(() => {
    if (prevContextKeyRef.current === workbenchContextKey) return
    const prevKey = prevContextKeyRef.current
    prevContextKeyRef.current = workbenchContextKey
    // 跟随模式下 agentId 从空解析到位属于首屏水合，不是切换工作台，避免触发多余切换动画与重渲染
    if (prevKey === 'follow:' && workbenchContextKey.startsWith('follow:')) return
    setWorkbenchSwitchTick((n) => n + 1)
    const timer = window.setTimeout(() => setWorkbenchSwitchTick(0), 230)
    return () => window.clearTimeout(timer)
  }, [workbenchContextKey])

  useLayoutEffect(() => {
    const modeChanged = prevModeRef.current !== inspectorMode
    const prevWbId = prevWorkbenchIdRef.current
    const wbChanged = prevWbId !== activeWorkbenchId
    prevModeRef.current = inspectorMode
    prevWorkbenchIdRef.current = activeWorkbenchId

    const applyHydrated = (bind: SessionInspectorBind | undefined, ctxKey: string) => {
      const nextDbPaths = bind?.dbPaths ?? {}
      const dbPathsChanged = !sameDbPathMap(nextDbPaths, snapshotInspectorDbPaths())
      if (dbPathsChanged) {
        restoreInspectorDbPaths(nextDbPaths)
      }
      const hydrated = resolveHydratedWorkbenchLayout(bind, ctxKey)
      const curState = layoutStore.getState()
      const curOpened = allOpenedTabs(curState.splitTree)
      if (
        !dbPathsChanged &&
        sameSplitTree(curState.splitTree, hydrated.tree) &&
        curState.focusedLeafId === hydrated.focusedLeafId &&
        sameStringList(curOpened, hydrated.opened) &&
        sameStringList(curState.pinned, hydrated.pinned) &&
        sameWindowMetaMap(curState.windowMeta, hydrated.windowMeta)
      ) {
        return hydrated.activeTab
      }
      layoutStore.getState().commitTree(hydrated.tree, hydrated.focusedLeafId, {
        emitOpened: false,
        persist: false,
        pinned: hydrated.pinned,
        windowMeta: hydrated.windowMeta,
      })
      return hydrated.activeTab
    }

    if (inspectorMode === 'independent') {
      if (!modeChanged && !wbChanged && independentHydratedRef.current) return
      if (modeChanged && persistForRef.current && persistReadyRef.current) {
        hydratingRef.current = false
        void sessionView.patchInspector(persistForRef.current, captureBind())
      } else if (!modeChanged && wbChanged && prevWbId && independentHydratedRef.current) {
        saveCustomWorkbenchBind(prevWbId, captureBind())
      }
      const seq = ++hydrateSeqRef.current
      independentHydratedRef.current = true
      persistForRef.current = null
      persistReadyRef.current = false
      pendingPushRef.current = null
      hydratingRef.current = true
      const bind = getCustomWorkbenchBind(activeWorkbenchId)
      const tabNext = applyHydrated(bind, `independent:${activeWorkbenchId || 'default'}`)
      const pendingContent = pendingUrlContentRef.current
      if (pendingContent) {
        pendingUrlContentRef.current = null
        openContentInFocusedLeafRef.current(pendingContent)
        hydratingRef.current = false
        return
      }
      if (tabNext) {
        queueMicrotask(() => {
          if (hydrateSeqRef.current !== seq) return
          if (tabRef.current === tabNext && !urlHydratingRef.current) {
            emitAppEvent('biu:inspector-tab', tabNext)
          }
          hydratingRef.current = false
        })
      } else {
        hydratingRef.current = false
      }
      return
    }

    if (modeChanged && prevWbId && independentHydratedRef.current) {
      saveCustomWorkbenchBind(prevWbId, captureBind())
    }
    const prev = persistForRef.current
    const followReadyNow = Boolean(agentId && inspectorReady)
    if (
      !modeChanged &&
      prev === agentId &&
      persistReadyRef.current &&
      followReadyNow &&
      !pendingUrlContentRef.current &&
      sessionInspector
    ) {
      const incomingOpened = (sessionInspector.opened ?? []).filter(
        (id) => !RETIRED_INSPECTOR_TABS.has(slotTabId(id)) && !isInspectorPaneAbandoned(id),
      )
      const incomingOrdered = orderOpenedTabsWithPinned(incomingOpened, sessionInspector.pinned ?? [])
      const incomingRawTab =
        sessionInspector.tab &&
        !RETIRED_INSPECTOR_TABS.has(slotTabId(sessionInspector.tab)) &&
        !isInspectorPaneAbandoned(sessionInspector.tab)
          ? sessionInspector.tab
          : ''
      const incomingTab =
        incomingRawTab && incomingOrdered.opened.includes(incomingRawTab)
          ? incomingRawTab
          : incomingRawTab || incomingOrdered.opened[0] || ''
      const curState = layoutStore.getState()
      const incomingSplitTreeSame =
        !sessionInspector.splitTree ||
        sameSplitTree(
          normalizeSplitTree(sessionInspector.splitTree, incomingOrdered.opened, incomingTab),
          curState.splitTree,
        )
      const incomingFocusSame =
        !sessionInspector.focusedLeafId || sessionInspector.focusedLeafId === curState.focusedLeafId
      if (
        incomingTab === tabRef.current &&
        sameStringList(incomingOrdered.opened, openedRef.current) &&
        sameStringList(incomingOrdered.pinned, pinnedRef.current) &&
        sameDbPathMap(sessionInspector.dbPaths, snapshotInspectorDbPaths()) &&
        incomingSplitTreeSame &&
        incomingFocusSame &&
        sameWindowMetaMap(sessionInspector.windowMeta, curState.windowMeta)
      ) {
        return
      }
    }
    const seq = ++hydrateSeqRef.current
    if (!modeChanged && prev && prev !== agentId && persistReadyRef.current) {
      hydratingRef.current = false
      void sessionView.patchInspector(prev, captureBind())
    }
    persistForRef.current = agentId
    persistReadyRef.current = followReadyNow
    hydratingRef.current = true
    const bind = agentId && inspectorReady ? sessionInspector : readLocalWorkbenchBind()
    const tabNext = applyHydrated(bind, `follow:${agentId ?? ''}`)
    const pendingFollowContent = pendingUrlContentRef.current
    if (pendingFollowContent) {
      pendingUrlContentRef.current = null
      openContentInFocusedLeafRef.current(pendingFollowContent)
      hydratingRef.current = false
      return
    }
    if (tabNext) {
      queueMicrotask(() => {
        if (hydrateSeqRef.current !== seq) return
        if (tabRef.current === tabNext && !urlHydratingRef.current) {
          emitAppEvent('biu:inspector-tab', tabNext)
        }
        hydratingRef.current = false
      })
    } else {
      hydratingRef.current = false
    }
  }, [activeWorkbenchId, agentId, captureBind, inspectorMode, inspectorReady, layoutStore, sessionInspector, sessionView])

  const [dbPathRev, setDbPathRev] = useState(0)
  useEffect(() => {
    return subscribeInspectorDbPath(() => {
      setDbPathRev((n) => n + 1)
      if (!isSuppressingRemoteBindSync()) {
        pushInspector({ dbPaths: snapshotInspectorDbPaths() })
      }
    })
  }, [pushInspector])

  const refs: WorkbenchSharedRefs = {
    inspectorModeRef,
    activeWorkbenchIdRef,
    contextKeyRef,
    tabRef,
    openedRef,
    pinnedRef,
    workbenchesRef,
    agentIdRef,
    hydratingRef,
    urlHydratingRef,
    pendingUrlContentRef,
    openContentInFocusedLeafRef,
  }

  return {
    layoutStore,
    splitTree,
    focusedLeafId,
    pinned,
    focusedLeaf,
    opened,
    tab,
    workbenchSwitchTick,
    dbPathRev,
    refs,
    captureBind,
    handleCommit,
    focusLeaf,
    toggleInspectorMode,
  }
}
