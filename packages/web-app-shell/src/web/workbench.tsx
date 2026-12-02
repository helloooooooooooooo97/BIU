import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from 'react'
import { useStore } from 'zustand'
import {
  LinkIcon,
  LinkSlashIcon,
  Squares2X2Icon,
  XMarkIcon,
  ChevronDoubleLeftIcon,
  ChevronDoubleRightIcon,
} from '@heroicons/react/16/solid'
import { chromeIcon } from './chrome-icon.ts'
import {
  bindSessionView,
  buildDbPathFromWorkbenchContent,
  type SessionViewService,
  type WorkbenchContentRoute,
} from '@biu/web-session-view'
import {
  resolveUrlToWorkbenchIntent,
  resolveWorkbenchTabContent,
  resolveWorkbenchToUrlAction,
} from './workbench-url-sync.ts'
import { useSlotEntries } from '@biu/web-slots'
import type { SlotsService } from '@biu/web-slots'
import { inspectorTabDetailFromEvent, requestInspectorAction, shellColumnStartWidth } from './chat-overlay.ts'
import { getThemeVersion, readLayout, subscribeTheme } from './theme.ts'
import {
  inspectorCollectionMeta,
  inspectorHomeRank,
  inspectorPanelMatches,
  inspectorViewProps,
  isInspectorHomeOffer,
  nextRepeatableTabId,
  pruneOpenedForCollections,
  resolveInspectorTab,
  slotTabId,
  touchInspectorMountedPanes,
} from './inspector-panels.ts'
import { emitAppEvent, onAppEvent, onAppEvents } from '@biu/biu-ui/app-events'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { getInspectorCaptionVersion, subscribeInspectorCaptions } from './inspector-captions.ts'
import {
  getInspectorDbPath,
  getInspectorPaneMenu,
  getInspectorPaneMenuVersion,
  isInspectorPaneAbandoned,
  restoreInspectorDbPaths,
  snapshotInspectorDbPaths,
  subscribeInspectorDbPath,
  subscribeInspectorPaneMenu,
} from './data-bridge.ts'
import { mergeInspectorBind, type SessionInspectorBind } from '@biu/type-session'
import {
  getCustomWorkbenchBind,
  INDEPENDENT_INSPECTOR_BIND_KEY,
  INSPECTOR_MODE_STORAGE_KEY,
  orderOpenedTabsWithPinned,
  readInspectorMode,
  saveCustomWorkbenchBind,
  selectCustomWorkbench,
  setWorkbenchMode,
  useWorkbenchState,
  writeInspectorMode,
  type InspectorFollowMode,
} from './workbench-store.ts'
import {
  allOpenedTabs,
  computeSplitLayout,
  findLeaf,
  findLeafByTab,
  findTopLeftLeafId,
  findTopRightLeafId,
  collectTopEdgeLeafIds,
  isSplitTree,
  listLeaves,
  moveTabToLeaf,
  normalizeSplitTree,
  setLeafActiveTab,
  setSplitRatio,
  updateLeaf,
  type PaneDropZone,
  type SplitDirection,
  type SplitNode,
} from './workbench-split-tree.ts'
import {
  WorkbenchPaneMoreMenu,
  WorkbenchSplitDividers,
  WorkbenchTabContextMenu,
} from './workbench-split-view.tsx'
import {
  WORKBENCH_CATALOG_TAB_ID,
  createWorkbenchLayoutStore,
  paintLiveSplitLayout,
  readLocalWorkbenchBind,
  readStoredSplitTree,
  writeLocalWorkbenchBind,
  writeStoredSplitTree,
  type WorkbenchCommitSnapshot,
  type WorkbenchLayoutStore,
  type WorkbenchTabDropIndicator,
} from './workbench-layout-store.ts'
import {
  InspectorStagePane,
  WorkbenchLeafStage,
  WorkbenchStagePane,
  type WorkbenchTabMeta,
} from './workbench-stage-pane.tsx'
import { WorkbenchTabBar } from './workbench-tab-bar.tsx'

export {
  INDEPENDENT_INSPECTOR_BIND_KEY,
  INSPECTOR_MODE_STORAGE_KEY,
  WORKBENCH_CATALOG_TAB_ID,
  WorkbenchStagePane,
  InspectorStagePane,
  readInspectorMode,
  writeInspectorMode,
  type InspectorFollowMode,
}

/** @deprecated 请优先使用 WORKBENCH_CATALOG_TAB_ID */
export const INSPECTOR_CATALOG_TAB_ID = WORKBENCH_CATALOG_TAB_ID

export type WorkbenchProps = {
  open: boolean
  width: number
  overlay?: boolean
  fullOverlay?: boolean
  onCloseOverlay?: () => void
  onCloseWorkbench?: () => void
  onWidthChange: (width: number) => void
  onWidthLive?: (width: number) => void
  useSessionView: ReturnType<typeof bindSessionView>
  sessionView: SessionViewService
  slots: SlotsService
  renderSlot: (name: string) => ReactNode
  collections?: Array<{ path: string }>
  leftHidden?: boolean
  onExpandSidebar?: () => void
  chatCollapsed?: boolean
  onExpandChat?: () => void
  locationPathname?: string
  locationSearch?: string
  onNavigate?: (to: string, opts?: { replace?: boolean }) => void
  cornerDock?: ReactNode
}

/** @deprecated 请优先使用 WorkbenchProps */
export type SessionInspectorProps = WorkbenchProps

export const Workbench = memo(function Workbench({
  open,
  width,
  overlay = false,
  fullOverlay = false,
  onCloseOverlay,
  onCloseWorkbench,
  onWidthChange,
  onWidthLive,
  useSessionView,
  sessionView,
  slots,
  renderSlot,
  collections,
  leftHidden = false,
  onExpandSidebar,
  chatCollapsed = false,
  onExpandChat,
  locationPathname,
  locationSearch,
  onNavigate,
  cornerDock,
}: WorkbenchProps) {
  const sessionId = useSessionView((state) => state.sessionId)
  const currentSession = useSessionView((state) =>
    state.sessionId ? state.sessions.find((item) => item.id === state.sessionId) : undefined,
  )
  const sessionBusy = useSessionView((state) => Boolean(state.sessionId && state.busySessions[state.sessionId]))
  const sessionIdentity = sessionId ? resolveSessionMascot(sessionId, currentSession?.mascot) : null
  const sessionLabel = (currentSession?.title || '').trim() || (sessionIdentity ? `${sessionIdentity.shape}` : '')
  const focusCallId = useSessionView((state) => state.focusCallId)
  const workbenchEntries = useSlotEntries(slots, 'workbench-tabs')
  const legacyExtras = useSlotEntries(slots, 'inspector-panels')
  const paneMenuRev = useSyncExternalStore(subscribeInspectorPaneMenu, getInspectorPaneMenuVersion, () => 0)
  const captionRev = useSyncExternalStore(subscribeInspectorCaptions, getInspectorCaptionVersion, () => 0)

  const extraTabs = useMemo<WorkbenchTabMeta[]>(() => {
    const byId = new Map<string, WorkbenchTabMeta & { priority: number; order: number }>()
    const collect = (entries: typeof legacyExtras, priority: number) => {
      for (const entry of [...entries].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))) {
        const extra = entry.props?.() ?? {}
        if (!inspectorPanelMatches(extra, sessionId)) continue
        const id = String(extra.tabId ?? entry.id)
        const isPlaceholder = Boolean(extra.placeholder)
        const rank = priority * 2 + (isPlaceholder ? 0 : 1)
        const prev = byId.get(id)
        if (prev && prev.priority >= rank) continue
        byId.set(id, {
          entry,
          id,
          label: String(extra.tabLabel ?? '插件'),
          Icon: extra.tabIcon as ComponentType<{ className?: string }> | undefined,
          iconName: typeof extra.tabIconName === 'string' ? extra.tabIconName : '',
          description: typeof extra.tabDescription === 'string' ? extra.tabDescription : '',
          Tab: extra.Tab as ComponentType<Record<string, unknown>> | undefined,
          ensureTrajectory: Boolean(extra.ensureTrajectory),
          focusOnCall: Boolean(extra.focusOnCall),
          common: Boolean(extra.common),
          repeatable: Boolean(extra.repeatable),
          action: typeof extra.action === 'string' ? extra.action : '',
          priority: rank,
          order: entry.order,
        })
      }
    }
    collect(legacyExtras, 0)
    collect(workbenchEntries, 1)
    return [...byId.values()]
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      .map(({ priority: _priority, order: _order, ...tabItem }) => tabItem)
  }, [legacyExtras, workbenchEntries, sessionId])

  const allowedTabs = useMemo(() => [...extraTabs.map((item) => item.id), WORKBENCH_CATALOG_TAB_ID], [extraTabs])
  const displayTabs = useMemo(() => extraTabs.filter((item) => !item.action), [extraTabs])

  const workbenchState = useWorkbenchState()
  const inspectorMode = workbenchState.mode
  const activeWorkbenchId = workbenchState.activeWorkbenchId
  const activeCustomWorkbench = workbenchState.workbenches.find((item) => item.id === activeWorkbenchId)
  const inspectorModeRef = useRef<InspectorFollowMode>(inspectorMode)
  inspectorModeRef.current = inspectorMode
  const activeWorkbenchIdRef = useRef<string>(activeWorkbenchId)
  activeWorkbenchIdRef.current = activeWorkbenchId
  const prevModeRef = useRef<InspectorFollowMode>(inspectorMode)
  const prevWorkbenchIdRef = useRef<string>(activeWorkbenchId)
  const independentHydratedRef = useRef(false)

  const workbenchContextKey =
    inspectorMode === 'independent'
      ? `independent:${activeWorkbenchId || 'default'}`
      : `follow:${sessionId ?? ''}`
  const contextKeyRef = useRef(workbenchContextKey)
  contextKeyRef.current = workbenchContextKey

  // ── 纯 TS 分屏树 & 标签页状态机（Zustand Vanilla Store）──
  const layoutStoreRef = useRef<WorkbenchLayoutStore | null>(null)
  if (!layoutStoreRef.current) {
    layoutStoreRef.current = createWorkbenchLayoutStore()
  }
  const layoutStore = layoutStoreRef.current
  const splitTree = useStore(layoutStore, (s) => s.splitTree)
  const focusedLeafId = useStore(layoutStore, (s) => s.focusedLeafId)
  const pinned = useStore(layoutStore, (s) => s.pinned)
  const draggingTabId = useStore(layoutStore, (s) => s.draggingTabId)
  const dropIndicator = useStore(layoutStore, (s) => s.dropIndicator)
  const stageDropTarget = useStore(layoutStore, (s) => s.stageDropTarget)
  const tabContextMenu = useStore(layoutStore, (s) => s.tabContextMenu)

  const focusedLeaf = useMemo(
    () => findLeaf(splitTree, focusedLeafId) ?? listLeaves(splitTree)[0]!,
    [splitTree, focusedLeafId],
  )
  const opened = useMemo(() => allOpenedTabs(splitTree), [splitTree])
  const tab = focusedLeaf.activeTab

  const inspectorReady = useSessionView((state) => state.inspectorReady)
  const sessionInspector = useSessionView((state) => state.sessionInspector)
  const tabsRef = useRef<HTMLDivElement>(null)
  const hydratingRef = useRef(false)
  const hydrateSeqRef = useRef(0)
  const pendingUrlContentRef = useRef<WorkbenchContentRoute | null>(null)
  const openContentInFocusedLeafRef = useRef<(content: WorkbenchContentRoute) => void>(() => {})
  const persistForRef = useRef<string | null>(inspectorMode === 'follow' ? sessionId : null)
  const persistReadyRef = useRef(false)
  const pendingPushRef = useRef<{ sessionId: string | null; ready: boolean } | null>(null)
  const tabRef = useRef(tab)
  const openedRef = useRef(opened)
  const pinnedRef = useRef(pinned)
  tabRef.current = tab
  openedRef.current = opened
  pinnedRef.current = pinned

  const captureBind = useCallback((): SessionInspectorBind => {
    return {
      tab: tabRef.current,
      opened: openedRef.current,
      pinned: pinnedRef.current,
      dbPaths: snapshotInspectorDbPaths(),
    }
  }, [])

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
    if (!req.sessionId || !req.ready) return
    void sessionView.patchInspector(req.sessionId, next)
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
      if (!sessionId || !inspectorReady) return
      const alreadyQueued = pendingPushRef.current !== null
      pendingPushRef.current = { sessionId, ready: inspectorReady }
      if (!alreadyQueued) queueMicrotask(flushPush)
    },
    [captureBind, flushPush, inspectorReady, sessionId],
  )

  const syncAfterCommit = useCallback(
    (snapshot: WorkbenchCommitSnapshot, opts?: { emitOpened?: boolean; persist?: boolean }) => {
      openedRef.current = snapshot.opened
      pinnedRef.current = snapshot.pinned
      tabRef.current = snapshot.activeTab
      if (opts?.persist !== false && !hydratingRef.current) {
        writeStoredSplitTree(contextKeyRef.current, snapshot.tree)
        if (opts?.emitOpened !== false) {
          const scopedSessionId = inspectorModeRef.current === 'follow' ? sessionId : null
          emitAppEvent('biu:inspector-opened', { sessionId: scopedSessionId, opened: snapshot.opened })
        }
        pushInspector({ opened: snapshot.opened, pinned: snapshot.pinned, tab: snapshot.activeTab })
      }
    },
    [pushInspector, sessionId],
  )

  const commitTree = useCallback(
    (
      rawTree: SplitNode,
      nextFocusedLeafId?: string,
      opts?: { emitOpened?: boolean; persist?: boolean; pinned?: string[] },
    ) => {
      const snapshot = layoutStore.getState().commitTree(rawTree, nextFocusedLeafId, { pinned: opts?.pinned })
      syncAfterCommit(snapshot, opts)
    },
    [layoutStore, syncAfterCommit],
  )

  const focusLeaf = useCallback(
    (leafId: string) => {
      const changed = layoutStore.getState().focusLeaf(leafId)
      if (!changed) return
      tabRef.current = changed.activeTab
      pushInspector({ tab: changed.activeTab })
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

  const setTabInLeaf = useCallback(
    (leafId: string, nextTab: string) => {
      const snapshot = layoutStore.getState().setTabInLeaf(leafId, nextTab)
      syncAfterCommit(snapshot, { emitOpened: false })
    },
    [layoutStore, syncAfterCommit],
  )

  const setTab = useCallback(
    (next: string) => {
      const snapshot = layoutStore.getState().setTab(next)
      syncAfterCommit(snapshot, { emitOpened: false })
    },
    [layoutStore, syncAfterCommit],
  )

  useEffect(() => {
    const pruned = pruneOpenedForCollections(opened, collections)
    if (pruned.length === opened.length) return
    const reconciled = normalizeSplitTree(layoutStore.getState().splitTree, pruned, tabRef.current)
    commitTree(reconciled)
  }, [collections, commitTree, layoutStore, opened])

  const dragRef = useRef<{ startX: number; startWidth: number; last: number } | null>(null)
  const prevContextKeyRef = useRef(workbenchContextKey)
  const [workbenchSwitchTick, setWorkbenchSwitchTick] = useState(0)

  useEffect(() => {
    if (prevContextKeyRef.current === workbenchContextKey) return
    prevContextKeyRef.current = workbenchContextKey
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
    const retired = new Set(['traj', 'usage', 'channel-run'])

    const applyHydrated = (bind: SessionInspectorBind | undefined, ctxKey: string) => {
      restoreInspectorDbPaths(bind?.dbPaths ?? {})
      const rawOpened = (bind?.opened ?? []).filter(
        (id) => !retired.has(slotTabId(id)) && !isInspectorPaneAbandoned(id),
      )
      const ordered = orderOpenedTabsWithPinned(rawOpened, bind?.pinned ?? [])
      const openedNext = ordered.opened
      const pinnedNext = ordered.pinned
      const rawTab =
        bind?.tab && !retired.has(slotTabId(bind.tab)) && !isInspectorPaneAbandoned(bind.tab) ? bind.tab : ''
      const tabNext = rawTab && openedNext.includes(rawTab) ? rawTab : rawTab || openedNext[0] || ''
      const restoredTree = readStoredSplitTree(ctxKey, openedNext, tabNext)
      const owner = tabNext ? findLeafByTab(restoredTree, tabNext) : null
      const focusId = owner?.id ?? listLeaves(restoredTree)[0]!.id
      const finalTree = tabNext && owner ? setLeafActiveTab(restoredTree, owner.id, tabNext) : restoredTree
      commitTree(finalTree, focusId, { emitOpened: false, persist: false, pinned: pinnedNext })
      return tabNext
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
          emitAppEvent('biu:inspector-tab', tabNext)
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
    const seq = ++hydrateSeqRef.current
    const prev = persistForRef.current
    if (!modeChanged && prev && prev !== sessionId && persistReadyRef.current) {
      hydratingRef.current = false
      void sessionView.patchInspector(prev, captureBind())
    }
    persistForRef.current = sessionId
    persistReadyRef.current = Boolean(sessionId && inspectorReady)
    hydratingRef.current = true
    const bind = sessionId && inspectorReady ? sessionInspector : readLocalWorkbenchBind()
    const tabNext = applyHydrated(bind, `follow:${sessionId ?? ''}`)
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
        emitAppEvent('biu:inspector-tab', tabNext)
        hydratingRef.current = false
      })
    } else {
      hydratingRef.current = false
    }
  }, [activeWorkbenchId, captureBind, commitTree, inspectorMode, inspectorReady, sessionId, sessionView])

  const [dbPathRev, setDbPathRev] = useState(0)
  useEffect(() => {
    return subscribeInspectorDbPath(() => {
      setDbPathRev((n) => n + 1)
      pushInspector({ dbPaths: snapshotInspectorDbPaths() })
    })
  }, [pushInspector])

  // ── URL ↔ 工作台单向状态机同步 ──
  const lastSyncedUrlRef = useRef<string | null>(null)
  const urlHydratingRef = useRef(false)
  const didInitUrlRef = useRef(false)
  const workbenchesRef = useRef(workbenchState.workbenches)
  workbenchesRef.current = workbenchState.workbenches
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const lastWorkbenchKeyRef = useRef('')

  const resolveTabWorkbenchContent = useCallback((tabId: string): WorkbenchContentRoute | undefined => {
    return resolveWorkbenchTabContent(tabId, getInspectorDbPath(tabId), WORKBENCH_CATALOG_TAB_ID)
  }, [])

  const openContentInFocusedLeaf = useCallback(
    (content: WorkbenchContentRoute) => {
      const dbPath = buildDbPathFromWorkbenchContent(content)
      const baseTabId = `database:${content.collection}`
      const curState = layoutStore.getState()
      const curTree = curState.splitTree
      const focusLeafNode = findLeaf(curTree, curState.focusedLeafId) ?? listLeaves(curTree)[0]!
      const matchExact = (ids: string[]) => ids.find((id) => getInspectorDbPath(id) === dbPath)
      const matchCollection = (ids: string[]) => ids.find((id) => slotTabId(id) === baseTabId)
      const allIds = allOpenedTabs(curTree)
      const targetPaneId =
        matchExact(focusLeafNode.opened) ??
        matchCollection(focusLeafNode.opened) ??
        matchExact(allIds) ??
        matchCollection(allIds) ??
        nextRepeatableTabId(baseTabId)

      restoreInspectorDbPaths({ ...snapshotInspectorDbPaths(), [targetPaneId]: dbPath })
      const owner = findLeafByTab(curTree, targetPaneId)
      if (owner) {
        const snapshot = layoutStore.getState().setTabInLeaf(owner.id, targetPaneId)
        syncAfterCommit(snapshot, { persist: true })
      } else {
        const snapshot = layoutStore.getState().openOrActivateTab(focusLeafNode.id, targetPaneId)
        syncAfterCommit(snapshot, { persist: true })
      }
    },
    [layoutStore, syncAfterCommit],
  )
  openContentInFocusedLeafRef.current = openContentInFocusedLeaf

  const resetFocusedLeafToCatalog = useCallback(() => {
    const curState = layoutStore.getState()
    const curTree = curState.splitTree
    const focusLeafNode = findLeaf(curTree, curState.focusedLeafId) ?? listLeaves(curTree)[0]!
    const existingCatalog = focusLeafNode.opened.find((id) => slotTabId(id) === WORKBENCH_CATALOG_TAB_ID)
    if (existingCatalog) {
      const snapshot = layoutStore.getState().setTabInLeaf(focusLeafNode.id, existingCatalog)
      syncAfterCommit(snapshot, { persist: false })
    } else {
      const snapshot = layoutStore.getState().openOrActivateTab(focusLeafNode.id, WORKBENCH_CATALOG_TAB_ID)
      syncAfterCommit(snapshot, { persist: false })
    }
  }, [layoutStore, syncAfterCommit])

  useEffect(() => {
    if (!locationPathname) return
    const intent = resolveUrlToWorkbenchIntent({
      pathname: locationPathname,
      lastSyncedUrl: lastSyncedUrlRef.current,
      didInit: didInitUrlRef.current,
      inspectorMode: inspectorModeRef.current,
      activeWorkbenchId: activeWorkbenchIdRef.current,
      knownWorkbenchIds: workbenchesRef.current.map((w) => w.id),
      currentSessionId: sessionIdRef.current,
      activeTabId: tabRef.current,
    })
    didInitUrlRef.current = true
    if (intent.syncedPath) lastSyncedUrlRef.current = intent.syncedPath
    if (intent.kind === 'noop') return

    urlHydratingRef.current = intent.suppressUrlSync
    if (intent.kind === 'switch-workbench') {
      if (intent.pendingContent) pendingUrlContentRef.current = intent.pendingContent
      selectCustomWorkbench(intent.workbenchId)
    } else if (intent.kind === 'switch-to-follow') {
      if (intent.pendingContent) pendingUrlContentRef.current = intent.pendingContent
      setWorkbenchMode('follow')
    } else if (intent.kind === 'open-content') {
      openContentInFocusedLeaf(intent.content)
    } else if (intent.kind === 'reset-to-catalog') {
      resetFocusedLeafToCatalog()
    }
    if (intent.suppressUrlSync) {
      queueMicrotask(() => {
        urlHydratingRef.current = false
      })
    }
  }, [locationPathname, openContentInFocusedLeaf, resetFocusedLeafToCatalog])

  useEffect(() => {
    if (!onNavigate) return
    const action = resolveWorkbenchToUrlAction({
      open,
      hydrating: hydratingRef.current,
      urlHydrating: urlHydratingRef.current,
      locationPathname,
      locationSearch,
      inspectorMode,
      activeWorkbenchId,
      sessionId,
      tab,
      content: resolveTabWorkbenchContent(tab),
      lastWorkbenchKey: lastWorkbenchKeyRef.current,
    })
    if (action.nextWorkbenchKey !== undefined) {
      lastWorkbenchKeyRef.current = action.nextWorkbenchKey
    }
    if (action.kind === 'noop') {
      if (action.syncedPath) lastSyncedUrlRef.current = action.syncedPath
      return
    }
    lastSyncedUrlRef.current = action.path
    onNavigate(action.url, { replace: action.replace })
  }, [
    activeWorkbenchId,
    dbPathRev,
    inspectorMode,
    locationPathname,
    locationSearch,
    onNavigate,
    open,
    resolveTabWorkbenchContent,
    sessionId,
    tab,
  ])

  const focusTabId = extraTabs.find((item) => item.focusOnCall)?.id
  useEffect(() => {
    if (inspectorMode === 'independent') return
    if (!focusCallId || !focusTabId) return
    const snapshot = layoutStore
      .getState()
      .openOrActivateTab(layoutStore.getState().focusedLeafId, focusTabId)
    syncAfterCommit(snapshot)
  }, [focusCallId, focusTabId, inspectorMode, layoutStore, syncAfterCommit])

  useEffect(() => {
    if (focusCallId && focusTabId) return
    let changed = false
    let nextTree = layoutStore.getState().splitTree
    for (const leaf of listLeaves(nextTree)) {
      const cur = leaf.activeTab
      if (cur && (!collections || collections.length === 0) && slotTabId(cur).startsWith('database:')) {
        continue
      }
      const resolved = resolveInspectorTab(cur, allowedTabs, leaf.opened)
      if (resolved !== cur) {
        changed = true
        nextTree = setLeafActiveTab(nextTree, leaf.id, resolved)
      }
    }
    if (changed) {
      commitTree(nextTree, layoutStore.getState().focusedLeafId, { emitOpened: false, persist: false })
    }
  }, [sessionId, focusCallId, focusTabId, allowedTabs.join('|'), opened, collections, commitTree, layoutStore])

  useEffect(() => {
    const onTab = (event: Event) => {
      const detail = inspectorTabDetailFromEvent(event)
      if (!detail) return
      const { tabId: next, split, sourcePaneId } = detail
      const allowed = allowedTabs.includes(next) || allowedTabs.includes(slotTabId(next))
      if (!allowed) return
      if (isInspectorPaneAbandoned(next)) return
      const cur = layoutStore.getState()
      const sourceLeafId =
        (sourcePaneId ? findLeafByTab(cur.splitTree, sourcePaneId)?.id : undefined) ?? cur.focusedLeafId
      const snapshot = cur.openOrActivateTab(sourceLeafId, next, split, WORKBENCH_CATALOG_TAB_ID)
      syncAfterCommit(snapshot)
    }
    return onAppEvents(['biu:inspector-tab', 'biu:workbench-tab'], (_type, _detail, event) => {
      onTab(event)
    })
  }, [allowedTabs.join('|'), layoutStore, syncAfterCommit])

  useLayoutEffect(() => {
    return onAppEvents(['biu:inspector-pane-closed', 'biu:workbench-pane-closed'], (_type, id) => {
      if (typeof id !== 'string') return
      const targets = openedRef.current.filter((openedId) => openedId === id || slotTabId(openedId) === id)
      if (!targets.length) return
      let lastSnapshot: WorkbenchCommitSnapshot | null = null
      for (const target of targets) {
        const res = layoutStore.getState().closeTab(target)
        if (res) lastSnapshot = res.snapshot
      }
      if (lastSnapshot) syncAfterCommit(lastSnapshot)
    })
  }, [layoutStore, syncAfterCommit])

  useEffect(() => {
    if (!open) {
      sessionView.releaseTrajectory()
      return
    }
    const activeTabs = new Set(listLeaves(splitTree).map((leaf) => leaf.activeTab))
    const needsTrajectory = extraTabs.some((item) => item.ensureTrajectory && activeTabs.has(item.id))
    if (needsTrajectory) void sessionView.ensureTrajectory()
    else sessionView.releaseTrajectory()
  }, [open, splitTree, sessionId, sessionView, extraTabs])

  const themeVersion = useSyncExternalStore(subscribeTheme, getThemeVersion, () => 0)
  const _inspectorOnLeft = themeVersion >= 0 && readLayout() === 'inspector-left'

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const drag = dragRef.current
      if (!drag) return
      const delta = readLayout() === 'default' ? drag.startX - event.clientX : event.clientX - drag.startX
      const next = drag.startWidth + delta
      drag.last = next
      if (onWidthLive) onWidthLive(next)
      else onWidthChange(next)
    }
    const onUp = () => {
      const drag = dragRef.current
      dragRef.current = null
      document.body.style.removeProperty('cursor')
      document.body.style.removeProperty('user-select')
      if (drag && onWidthLive) onWidthChange(drag.last)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [onWidthChange, onWidthLive])

  useEffect(() => {
    const activeTab = tabsRef.current?.querySelector<HTMLElement>(
      '.inspector-tab.is-active, .inspector-crumb-tab.is-active',
    )
    activeTab?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [tab])

  const headerTabs = useMemo<WorkbenchTabMeta[]>(
    () =>
      opened.flatMap((openedId): WorkbenchTabMeta[] => {
        if (isInspectorPaneAbandoned(openedId)) return []
        if (slotTabId(openedId) === WORKBENCH_CATALOG_TAB_ID) {
          return [
            {
              entry: null,
              id: openedId,
              label: '数据目录',
              Icon: Squares2X2Icon as ComponentType<{ className?: string }> | undefined,
              iconName: '',
              description: '',
              Tab: undefined as ComponentType<Record<string, unknown>> | undefined,
              ensureTrajectory: false,
              focusOnCall: false,
              common: false,
              repeatable: true,
              action: '',
            },
          ]
        }
        const item = displayTabs.find((tabItem) => tabItem.id === slotTabId(openedId))
        if (!item) return []
        return [{ ...item, id: openedId }]
      }),
    [displayTabs, opened],
  )
  const headerTabById = useMemo(() => new Map(headerTabs.map((item) => [item.id, item])), [headerTabs])

  const mountedRef = useRef<string[]>([])
  const mountedPanes = useMemo(() => {
    let next = mountedRef.current
    if (open) {
      const visibleTabs = listLeaves(splitTree)
        .map((leaf) => leaf.activeTab)
        .filter((id) => Boolean(id) && slotTabId(id) !== WORKBENCH_CATALOG_TAB_ID)
      for (const activeId of visibleTabs) {
        next = touchInspectorMountedPanes(next, activeId, opened)
      }
      if (!visibleTabs.length) {
        next = touchInspectorMountedPanes(next, '', opened)
      }
    } else {
      next = touchInspectorMountedPanes(next, '', opened)
    }
    mountedRef.current = next
    return next
  }, [open, splitTree, opened])
  const mountedSet = useMemo(() => new Set(mountedPanes), [mountedPanes])

  const homeOffers = useMemo(
    () =>
      displayTabs
        .filter((item) => isInspectorHomeOffer(item.id))
        .filter((item) => item.repeatable || !opened.some((id) => slotTabId(id) === item.id))
        .slice()
        .sort((a, b) => inspectorHomeRank(a.id) - inspectorHomeRank(b.id)),
    [displayTabs, opened],
  )
  const homeCatalogItems = useMemo(
    () =>
      homeOffers.map((item) => {
        const meta = inspectorCollectionMeta(item.id, item.label, item.description)
        return {
          id: item.id,
          label: item.label,
          path: meta.path,
          group: meta.group,
          description: meta.description,
          icon: item.iconName || undefined,
        }
      }),
    [homeOffers],
  )

  const tabActionsRef = useRef<{ setTab: (id: string) => void; close: (id: string) => void }>({
    setTab: () => undefined,
    close: () => undefined,
  })
  const tabHandlersRef = useRef(new Map<string, { onActivate: () => void; onClose: () => void }>())
  const getTabHandlers = useCallback((id: string) => {
    let hit = tabHandlersRef.current.get(id)
    if (!hit) {
      hit = {
        onActivate: () => tabActionsRef.current.setTab(id),
        onClose: () => tabActionsRef.current.close(id),
      }
      tabHandlersRef.current.set(id, hit)
    }
    return hit
  }, [])

  const paintPaneRef = useRef<(paneId: string, active?: boolean) => ReactNode>(() => null)
  paintPaneRef.current = (paneId, active = true) => {
    const item = headerTabById.get(paneId)
    const Pane = item?.entry?.Component
    if (!item || !Pane) return null
    return (
      <Pane
        {...inspectorViewProps((item.entry?.props?.() ?? {}) as Record<string, unknown>)}
        paneId={item.id}
        active={active}
        renderSlot={renderSlot}
      />
    )
  }

  const addCatalogTab = useCallback(
    (targetLeafId = layoutStore.getState().focusedLeafId) => {
      const instanceId = nextRepeatableTabId(WORKBENCH_CATALOG_TAB_ID)
      const snapshot = layoutStore
        .getState()
        .addCatalogTab(targetLeafId, instanceId, isInspectorPaneAbandoned, WORKBENCH_CATALOG_TAB_ID)
      syncAfterCommit(snapshot)
    },
    [layoutStore, syncAfterCommit],
  )

  const pickOffer = useCallback(
    (
      item: WorkbenchTabMeta,
      opts?: { newTab?: boolean; split?: 'right' },
      targetLeafId = layoutStore.getState().focusedLeafId,
    ) => {
      if (item.action) {
        requestInspectorAction(item.action)
        return
      }
      const curState = layoutStore.getState()
      const targetLeaf = findLeaf(curState.splitTree, targetLeafId) ?? listLeaves(curState.splitTree)[0]!
      const activeCatalogId = slotTabId(targetLeaf.activeTab) === WORKBENCH_CATALOG_TAB_ID ? targetLeaf.activeTab : ''
      const activeCatalogPinned = Boolean(activeCatalogId && curState.pinned.includes(activeCatalogId))
      const nextId = item.repeatable ? nextRepeatableTabId(item.id) : item.id

      if (opts?.split === 'right') {
        const snapshot = curState.openOrActivateTab(targetLeaf.id, nextId, 'right', WORKBENCH_CATALOG_TAB_ID)
        syncAfterCommit(snapshot)
        return
      }

      if (opts?.newTab || activeCatalogPinned) {
        const existingOwner = findLeafByTab(curState.splitTree, nextId)
        if (existingOwner) {
          const snapshot = curState.setTabInLeaf(existingOwner.id, nextId)
          syncAfterCommit(snapshot)
          return
        }
        const liveLeafOpened = targetLeaf.opened.filter((id) => !isInspectorPaneAbandoned(id))
        const baseOpened =
          liveLeafOpened.length === 0 && !isSplitTree(curState.splitTree) ? [WORKBENCH_CATALOG_TAB_ID] : liveLeafOpened
        const nextTree = updateLeaf(curState.splitTree, targetLeaf.id, (leaf) => ({
          ...leaf,
          opened: baseOpened.includes(nextId) ? baseOpened : [...baseOpened, nextId],
          activeTab: nextId,
        }))
        commitTree(nextTree, targetLeaf.id)
        return
      }

      const existingOwner = findLeafByTab(curState.splitTree, nextId)
      if (existingOwner) {
        let nextTree = setLeafActiveTab(curState.splitTree, existingOwner.id, nextId)
        if (activeCatalogId && targetLeaf.opened.includes(activeCatalogId)) {
          const closed = layoutStore.getState().closeTab(activeCatalogId)
          if (closed) {
            nextTree = setLeafActiveTab(closed.snapshot.tree, existingOwner.id, nextId)
          }
        }
        commitTree(nextTree, existingOwner.id)
        return
      }

      if (activeCatalogId && targetLeaf.opened.includes(activeCatalogId)) {
        const snapshot = curState.replaceTabInLeaf(targetLeaf.id, activeCatalogId, nextId)
        syncAfterCommit(snapshot)
      } else {
        const snapshot = curState.openOrActivateTab(targetLeaf.id, nextId)
        syncAfterCommit(snapshot)
      }
    },
    [commitTree, layoutStore, syncAfterCommit],
  )

  const cloneTabForSplit = useCallback(
    (sourceTabId: string): string => {
      if (!sourceTabId || slotTabId(sourceTabId) === WORKBENCH_CATALOG_TAB_ID) {
        return nextRepeatableTabId(WORKBENCH_CATALOG_TAB_ID)
      }
      const baseId = slotTabId(sourceTabId)
      const meta = displayTabs.find((item) => item.id === baseId)
      if (meta?.repeatable) {
        const cloneId = nextRepeatableTabId(baseId)
        const paths = snapshotInspectorDbPaths()
        const currentPath = paths[sourceTabId]
        if (currentPath) {
          restoreInspectorDbPaths({ ...paths, [cloneId]: currentPath })
        }
        return cloneId
      }
      return nextRepeatableTabId(WORKBENCH_CATALOG_TAB_ID)
    },
    [displayTabs],
  )

  const splitLeafDuplicate = useCallback(
    (leafId: string, direction: SplitDirection, explicitTabId?: string) => {
      const curState = layoutStore.getState()
      const leaf = findLeaf(curState.splitTree, leafId) ?? listLeaves(curState.splitTree)[0]!
      const sourceTabId = explicitTabId ?? leaf.activeTab
      const cloneId = cloneTabForSplit(sourceTabId)
      const snapshot = curState.splitLeafWithClone(leaf.id, direction, cloneId, WORKBENCH_CATALOG_TAB_ID)
      syncAfterCommit(snapshot)
    },
    [cloneTabForSplit, layoutStore, syncAfterCommit],
  )

  const splitLeafMove = useCallback(
    (leafId: string, tabId: string, direction: SplitDirection) => {
      const snapshot = layoutStore.getState().splitLeafMove(leafId, tabId, direction)
      syncAfterCommit(snapshot)
    },
    [layoutStore, syncAfterCommit],
  )

  const closeOpenedTab = useCallback(
    (id: string) => {
      if (pinnedRef.current.includes(id)) return
      if (slotTabId(id) === focusTabId) sessionView.clearInspectCall()
      const res = layoutStore.getState().closeTab(id)
      if (!res) return
      syncAfterCommit(res.snapshot)
      tabHandlersRef.current.delete(id)
      queueMicrotask(() => {
        emitAppEvent('biu:inspector-pane-closed', id)
        emitAppEvent('biu:workbench-pane-closed', id)
      })
    },
    [focusTabId, layoutStore, sessionView, syncAfterCommit],
  )

  const togglePinTab = useCallback(
    (leafId: string, tabId: string) => {
      const snapshot = layoutStore.getState().togglePinTab(leafId, tabId)
      syncAfterCommit(snapshot)
    },
    [layoutStore, syncAfterCommit],
  )

  const duplicateTabInLeaf = useCallback(
    (leafId: string, tabId: string) => {
      const cloneId = cloneTabForSplit(tabId)
      const snapshot = layoutStore.getState().duplicateTabInLeaf(leafId, tabId, cloneId)
      syncAfterCommit(snapshot)
    },
    [cloneTabForSplit, layoutStore, syncAfterCommit],
  )

  const closeOtherTabsInLeaf = useCallback(
    (leafId: string, keepTabId: string) => {
      const res = layoutStore.getState().closeOtherTabsInLeaf(leafId, keepTabId)
      if (!res) return
      syncAfterCommit(res.snapshot)
      for (const id of res.removed) {
        if (slotTabId(id) === focusTabId) sessionView.clearInspectCall()
        tabHandlersRef.current.delete(id)
        queueMicrotask(() => {
          emitAppEvent('biu:inspector-pane-closed', id)
        })
      }
    },
    [focusTabId, layoutStore, sessionView, syncAfterCommit],
  )

  const closeTabsToRightInLeaf = useCallback(
    (leafId: string, pivotTabId: string) => {
      const res = layoutStore.getState().closeTabsToRightInLeaf(leafId, pivotTabId)
      if (!res) return
      syncAfterCommit(res.snapshot)
      for (const id of res.removed) {
        if (slotTabId(id) === focusTabId) sessionView.clearInspectCall()
        tabHandlersRef.current.delete(id)
        queueMicrotask(() => {
          emitAppEvent('biu:inspector-pane-closed', id)
        })
      }
    },
    [focusTabId, layoutStore, sessionView, syncAfterCommit],
  )

  useEffect(() => {
    const onWorkbenchSync = (event: Event) => {
      const detail = (event as CustomEvent<{ workbenchId?: string; focusTab?: string }>).detail
      if (inspectorModeRef.current !== 'independent') return
      if (detail?.workbenchId && detail.workbenchId !== activeWorkbenchIdRef.current) return
      const bind = getCustomWorkbenchBind(activeWorkbenchIdRef.current)
      if (!bind) return
      if (bind.dbPaths) {
        restoreInspectorDbPaths({ ...snapshotInspectorDbPaths(), ...bind.dbPaths })
      }
      const ordered = orderOpenedTabsWithPinned(bind.opened ?? [], bind.pinned ?? [])
      const targetTab = detail?.focusTab || bind.tab || ordered.opened[0] || ''
      const curState = layoutStore.getState()
      const leaves = listLeaves(curState.splitTree)
      let nextTree: SplitNode
      let nextFocus = curState.focusedLeafId
      if (leaves.length === 1) {
        const only = leaves[0]!
        nextTree = updateLeaf(curState.splitTree, only.id, (cur) => ({
          ...cur,
          opened: ordered.opened,
          activeTab: ordered.opened.includes(targetTab) ? targetTab : ordered.opened[0] || '',
        }))
        nextFocus = only.id
      } else {
        const synced = normalizeSplitTree(curState.splitTree, ordered.opened, targetTab)
        const owner = targetTab ? findLeafByTab(synced, targetTab) : null
        nextTree = owner ? setLeafActiveTab(synced, owner.id, targetTab) : synced
        nextFocus = owner?.id ?? listLeaves(synced)[0]!.id
      }
      writeStoredSplitTree(contextKeyRef.current, nextTree)
      commitTree(nextTree, nextFocus, {
        emitOpened: false,
        persist: false,
        pinned: ordered.pinned,
      })
    }
    const onSplitTab = (event: Event) => {
      const detail = (event as CustomEvent<{ workbenchId?: string; paneId?: string; direction?: SplitDirection }>)
        .detail
      if (!detail?.paneId || !detail.direction) return
      if (detail.workbenchId && inspectorModeRef.current === 'independent' && detail.workbenchId !== activeWorkbenchIdRef.current) return
      const curTree = layoutStore.getState().splitTree
      const owner = findLeafByTab(curTree, detail.paneId) ?? listLeaves(curTree)[0]!
      splitLeafDuplicate(owner.id, detail.direction, detail.paneId)
    }
    const offSync = onAppEvents(['biu:inspector-pin-toggle', 'biu:inspector-workbench-sync'], (_type, _detail, event) => {
      onWorkbenchSync(event)
    })
    const offSplit = onAppEvent('biu:inspector-split-tab', (_detail, event) => {
      onSplitTab(event)
    })
    return () => {
      offSync()
      offSplit()
    }
  }, [commitTree, layoutStore, splitLeafDuplicate])

  const closeSplitLeaf = useCallback(
    (leafId: string) => {
      const result = layoutStore.getState().closeLeaf(leafId)
      syncAfterCommit(result.snapshot)
      for (const id of result.removedTabs) {
        tabHandlersRef.current.delete(id)
        queueMicrotask(() => {
          emitAppEvent('biu:inspector-pane-closed', id)
        })
      }
    },
    [layoutStore, syncAfterCommit],
  )

  const collapseSplits = useCallback(() => {
    const snapshot = layoutStore.getState().collapseSplits()
    syncAfterCommit(snapshot)
  }, [layoutStore, syncAfterCommit])

  const splitStageRef = useRef<HTMLDivElement>(null)
  const liveSplitTreeRef = useRef<SplitNode>(splitTree)
  liveSplitTreeRef.current = splitTree

  const handleSplitRatioChange = useCallback(
    (branchId: string, ratio: number) => {
      const nextTree = layoutStore.getState().setSplitRatio(branchId, ratio)
      if (!nextTree) return
      writeStoredSplitTree(contextKeyRef.current, nextTree)
    },
    [layoutStore],
  )

  const handleSplitResizeStart = useCallback(() => {
    liveSplitTreeRef.current = layoutStore.getState().splitTree
    splitStageRef.current?.classList.add('is-split-resizing')
  }, [layoutStore])

  const handleSplitRatioLive = useCallback((branchId: string, ratio: number) => {
    const nextTree = setSplitRatio(liveSplitTreeRef.current, branchId, ratio)
    if (nextTree === liveSplitTreeRef.current) return
    liveSplitTreeRef.current = nextTree
    paintLiveSplitLayout(splitStageRef.current, nextTree)
  }, [])

  const handleSplitResizeEnd = useCallback(
    (branchId?: string, ratio?: number) => {
      splitStageRef.current?.classList.remove('is-split-resizing')
      let nextTree = liveSplitTreeRef.current
      if (branchId && typeof ratio === 'number' && Number.isFinite(ratio)) {
        nextTree = setSplitRatio(nextTree, branchId, ratio)
        liveSplitTreeRef.current = nextTree
      }
      layoutStore.setState({ splitTree: nextTree })
      writeStoredSplitTree(contextKeyRef.current, nextTree)
      emitAppEvent('biu:split-resize-end')
    },
    [layoutStore],
  )

  tabActionsRef.current.setTab = setTab
  tabActionsRef.current.close = closeOpenedTab

  // 快捷键：Cmd+\ 向右拆分，Cmd+Shift+\ 向下拆分
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return
      if (event.key !== '\\' && event.key !== '|') return
      event.preventDefault()
      splitLeafDuplicate(layoutStore.getState().focusedLeafId, event.shiftKey ? 'column' : 'row')
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [layoutStore, open, splitLeafDuplicate])

  const clearTabDrag = useCallback(() => {
    layoutStore.getState().clearTabDrag()
  }, [layoutStore])

  const getDraggingTabId = useCallback(() => layoutStore.getState().draggingTabId, [layoutStore])
  const getDropIndicator = useCallback(() => layoutStore.getState().dropIndicator, [layoutStore])

  const extractDragTabId = useCallback(
    (event: { dataTransfer?: DataTransfer | null }) =>
      layoutStore.getState().draggingTabId ||
      (() => {
        try {
          return event.dataTransfer?.getData('text/plain') || ''
        } catch {
          return ''
        }
      })(),
    [layoutStore],
  )

  const isSameLeafPinMismatch = useCallback(
    (sourceId: string, targetLeafId: string, targetPinned: boolean) => {
      const state = layoutStore.getState()
      const sourceOwner = findLeafByTab(state.splitTree, sourceId)
      return sourceOwner?.id === targetLeafId && state.pinned.includes(sourceId) !== targetPinned
    },
    [layoutStore],
  )

  const canDropOnLeafEdge = useCallback(
    (sourceId: string, leafId: string) => {
      const sourceLeaf = findLeafByTab(layoutStore.getState().splitTree, sourceId)
      return !(sourceLeaf?.id === leafId && sourceLeaf.opened.length <= 1)
    },
    [layoutStore],
  )

  const handleSetDropIndicator = useCallback(
    (indicator: WorkbenchTabDropIndicator | null) => {
      layoutStore.getState().setDropIndicator((prev) => {
        if (!indicator) return prev ? null : prev
        if (prev?.leafId === indicator.leafId && prev.id === indicator.id && prev.position === indicator.position) {
          return prev
        }
        return indicator
      })
    },
    [layoutStore],
  )

  const handleSetStageDropTarget = useCallback(
    (target: { leafId: string; zone: PaneDropZone } | null) => {
      layoutStore.getState().setStageDropTarget((prev) => {
        if (!target) return prev ? null : prev
        if (prev?.leafId === target.leafId && prev.zone === target.zone) return prev
        return target
      })
    },
    [layoutStore],
  )

  const handleTabDrop = useCallback(
    (sourceId: string, targetLeafId: string, targetId: string, position: 'before' | 'after') => {
      const snapshot = layoutStore.getState().dropTabOnTab(sourceId, targetLeafId, targetId, position)
      if (snapshot) syncAfterCommit(snapshot)
    },
    [layoutStore, syncAfterCommit],
  )

  const handleDropTabOnLeafBar = useCallback(
    (sourceId: string, targetLeafId: string) => {
      layoutStore.getState().clearTabDrag()
      const moved = moveTabToLeaf(layoutStore.getState().splitTree, sourceId, targetLeafId)
      commitTree(moved.tree, moved.focusedLeafId)
    },
    [commitTree, layoutStore],
  )

  const handleStageDrop = useCallback(
    (sourceId: string, targetLeafId: string, zone: PaneDropZone) => {
      const snapshot = layoutStore.getState().dropTabOnStage(sourceId, targetLeafId, zone)
      if (snapshot) syncAfterCommit(snapshot)
    },
    [layoutStore, syncAfterCommit],
  )

  const splitActive = isSplitTree(splitTree)
  const splitLayout = useMemo(() => computeSplitLayout(splitTree), [splitTree])
  const leafCount = splitLayout.leaves.length
  const pinnedSet = useMemo(() => new Set(pinned), [pinned])

  const topLeftLeafId = splitActive ? findTopLeftLeafId(splitTree) : focusedLeaf.id
  const topRightLeafId = splitActive ? findTopRightLeafId(splitTree) : focusedLeaf.id
  const topEdgeLeafIds = splitActive ? collectTopEdgeLeafIds(splitTree) : null

  const topLeftControls = (
    <>
      {leftHidden && onExpandSidebar ? (
        <button
          type="button"
          className="chat-view-header-expand shrink-0"
          title="展开左侧边栏"
          aria-label="展开左侧边栏"
          data-testid="inspector-sidebar-expand"
          onClick={onExpandSidebar}
        >
          <ChevronDoubleRightIcon {...chromeIcon} />
        </button>
      ) : null}
      <button
        type="button"
        className={`chat-view-header-expand shrink-0${inspectorMode === 'independent' ? ' is-active' : ''}`}
        title={
          inspectorMode === 'follow'
            ? `跟随模式（${sessionLabel || '当前代理'} 的工作台）· 切换主代理时同步切换 · 点击切为独立模式`
            : `独立模式（${activeCustomWorkbench?.name || '独立工作台'}）· 切换主代理时不切换，内容不关联主代理 · 点击切为跟随模式`
        }
        aria-label={inspectorMode === 'follow' ? '跟随模式，点击切换为独立模式' : '独立模式，点击切换为跟随模式'}
        aria-pressed={inspectorMode === 'independent'}
        data-testid="inspector-mode-toggle"
        data-mode={inspectorMode}
        onClick={toggleInspectorMode}
      >
        {inspectorMode === 'follow' ? (
          sessionId && sessionIdentity ? (
            <SidebarMascot
              size={22}
              sessionId={sessionId}
              identity={sessionIdentity}
              busy={sessionBusy}
              animate={false}
              title=""
            />
          ) : (
            <LinkIcon {...chromeIcon} />
          )
        ) : (
          <LinkSlashIcon {...chromeIcon} />
        )}
      </button>
    </>
  )

  const closeWorkbenchAction = onCloseWorkbench ?? onCloseOverlay
  const expandChatControl =
    chatCollapsed && onExpandChat ? (
      <button
        type="button"
        className="chat-view-header-expand"
        title="展开聊天"
        aria-label="展开聊天"
        data-testid="chat-pane-expand"
        onClick={onExpandChat}
      >
        <ChevronDoubleLeftIcon {...chromeIcon} />
      </button>
    ) : null

  return (
    <>
      {open && overlay ? (
        <div
          className="shell-inspector-backdrop"
          data-testid="inspector-overlay-backdrop"
          aria-hidden
          onClick={onCloseOverlay}
        />
      ) : null}
      <aside
        className={`session-inspector relative flex min-h-0 min-w-0 flex-col bg-(--biu-color-bg) text-(--biu-color-text)${open ? '' : ' is-closed'}${open && overlay ? ' is-overlay' : ''}${open && overlay && fullOverlay ? ' is-overlay-full' : ''}${splitActive ? ' is-split' : ''}`}
        data-testid="session-inspector"
        data-workbench="1"
        data-split-count={leafCount}
        aria-label="代理工作台"
        aria-hidden={!open}
        inert={!open || undefined}
      >
        {(open && overlay && fullOverlay) || chatCollapsed ? null : (
          <div
            className="inspector-resize"
            data-biu-ignore
            data-testid="inspector-resize"
            title="拖动调整宽度"
            onPointerDown={(event) => {
              event.preventDefault()
              const visual = shellColumnStartWidth(event.currentTarget, 'inspector', width)
              dragRef.current = { startX: event.clientX, startWidth: visual, last: visual }
              document.body.style.cursor = 'col-resize'
              document.body.style.userSelect = 'none'
            }}
          />
        )}

        <div
          ref={splitStageRef}
          className={`inspector-stage is-flat-stage${workbenchSwitchTick > 0 ? ' is-workbench-switching' : ''}${splitActive ? ' is-split-grid' : ''}`}
        >
          {splitLayout.leaves.map(({ leaf, rect }) => {
            const isFocused = !splitActive || leaf.id === focusedLeaf.id
            const isTopEdge = !splitActive || Boolean(topEdgeLeafIds?.has(leaf.id))
            const tabBar = (
              <WorkbenchTabBar
                leaf={leaf}
                attachRef={!splitActive || isFocused}
                tabsRef={tabsRef}
                workbenchSwitchTick={workbenchSwitchTick}
                pinned={pinned}
                pinnedSet={pinnedSet}
                splitActive={splitActive}
                captionRev={captionRev}
                headerTabById={headerTabById}
                draggingTabId={draggingTabId}
                dropIndicator={dropIndicator}
                getDraggingTabId={getDraggingTabId}
                getDropIndicator={getDropIndicator}
                isSameLeafPinMismatch={isSameLeafPinMismatch}
                extractDragTabId={extractDragTabId}
                getTabHandlers={getTabHandlers}
                onSelectTab={setTabInLeaf}
                onCloseTab={closeOpenedTab}
                onAddCatalogTab={addCatalogTab}
                onOpenContextMenu={(menu) => layoutStore.getState().setTabContextMenu(menu)}
                onDragStartTab={(id) => layoutStore.getState().setDraggingTabId(id)}
                onSetDropIndicator={handleSetDropIndicator}
                onDropTabOnTab={handleTabDrop}
                onDropTabOnLeafBar={handleDropTabOnLeafBar}
                onClearTabDrag={clearTabDrag}
              />
            )
            return (
              <section
                key={leaf.id}
                data-leaf-id={leaf.id}
                className={`inspector-split-leaf is-flat${splitActive ? '' : ' is-single'}${isFocused ? ' is-focused' : ''}`}
                data-testid={splitActive ? `inspector-split-leaf-${leaf.id}` : undefined}
                data-focused={splitActive ? (isFocused ? 'true' : 'false') : undefined}
                style={
                  splitActive
                    ? {
                        left: `${(rect.left * 100).toFixed(4)}%`,
                        top: `${(rect.top * 100).toFixed(4)}%`,
                        width: `${(rect.width * 100).toFixed(4)}%`,
                        height: `${(rect.height * 100).toFixed(4)}%`,
                      }
                    : undefined
                }
                onPointerDown={splitActive ? () => focusLeaf(leaf.id) : undefined}
              >
                {!splitActive ? (
                  <div className="app-side-bar-head" data-biu-ignore>
                    {topLeftControls}
                    {tabBar}
                    <div className="inspector-head-tools" data-pane-menu-rev={paneMenuRev}>
                      {tab && paneMenuRev >= 0 ? getInspectorPaneMenu(tab) : null}
                      <WorkbenchPaneMoreMenu
                        leafId={leaf.id}
                        isSplit={false}
                        onSplitRight={() => splitLeafDuplicate(leaf.id, 'row')}
                        onSplitDown={() => splitLeafDuplicate(leaf.id, 'column')}
                      />
                      {expandChatControl}
                      {closeWorkbenchAction ? (
                        <button
                          type="button"
                          className="chat-view-header-expand"
                          title="关闭工作台"
                          aria-label="关闭工作台"
                          data-testid="workbench-close"
                          onClick={closeWorkbenchAction}
                        >
                          <XMarkIcon {...chromeIcon} />
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : (
                  <div className={`inspector-pane-head${isTopEdge ? ' is-top-edge' : ''}`} data-biu-ignore>
                    {leaf.id === topLeftLeafId ? topLeftControls : null}
                    {tabBar}
                    <div className="inspector-pane-tools" data-pane-menu-rev={paneMenuRev}>
                      {leaf.activeTab && paneMenuRev >= 0 ? getInspectorPaneMenu(leaf.activeTab) : null}
                      <WorkbenchPaneMoreMenu
                        leafId={leaf.id}
                        isSplit
                        compact={!isTopEdge}
                        onSplitRight={() => splitLeafDuplicate(leaf.id, 'row')}
                        onSplitDown={() => splitLeafDuplicate(leaf.id, 'column')}
                        onCloseLeaf={() => closeSplitLeaf(leaf.id)}
                        onCollapseAll={collapseSplits}
                      />
                      {leaf.id === topRightLeafId ? expandChatControl : null}
                      <button
                        type="button"
                        className="chat-view-header-expand inspector-split-btn"
                        title="关闭此分栏"
                        aria-label="关闭此分栏"
                        data-testid={`workbench-pane-close-${leaf.id}`}
                        onClick={(event) => {
                          event.stopPropagation()
                          closeSplitLeaf(leaf.id)
                        }}
                      >
                        <XMarkIcon aria-hidden className={isTopEdge ? 'size-4' : 'size-3.5'} />
                      </button>
                    </div>
                  </div>
                )}
                <WorkbenchLeafStage
                  leaf={leaf}
                  isSingle={!splitActive}
                  isFocused={isFocused}
                  open={open}
                  headerTabById={headerTabById}
                  mountedSet={mountedSet}
                  homeOffers={homeOffers}
                  homeCatalogItems={homeCatalogItems}
                  dropZone={stageDropTarget?.leafId === leaf.id ? stageDropTarget.zone : null}
                  paintPaneRef={paintPaneRef}
                  getDraggingTabId={getDraggingTabId}
                  canDropOnLeafEdge={canDropOnLeafEdge}
                  extractDragTabId={extractDragTabId}
                  onSetDropTarget={handleSetStageDropTarget}
                  onStageDrop={handleStageDrop}
                  onPickOffer={pickOffer}
                />
              </section>
            )
          })}
          {splitActive ? (
            <WorkbenchSplitDividers
              dividers={splitLayout.dividers}
              stageRef={splitStageRef}
              onRatioChange={handleSplitRatioChange}
              onRatioLive={handleSplitRatioLive}
              onResizeStart={handleSplitResizeStart}
              onResizeEnd={handleSplitResizeEnd}
            />
          ) : null}
        </div>
        <WorkbenchTabContextMenu
          menu={tabContextMenu}
          onClose={() => layoutStore.getState().setTabContextMenu(null)}
          onTogglePin={togglePinTab}
          onDuplicateTab={duplicateTabInLeaf}
          onSplitDuplicate={(leafId, tabId, direction) => splitLeafDuplicate(leafId, direction, tabId)}
          onSplitMove={(leafId, tabId, direction) => splitLeafMove(leafId, tabId, direction)}
          onCloseTab={closeOpenedTab}
          onCloseOtherTabs={closeOtherTabsInLeaf}
          onCloseTabsToRight={closeTabsToRightInLeaf}
          onCloseLeaf={closeSplitLeaf}
          onCollapseAll={collapseSplits}
        />
        {cornerDock}
      </aside>
    </>
  )
})

/** @deprecated 请优先使用 Workbench */
export const SessionInspector = Workbench
