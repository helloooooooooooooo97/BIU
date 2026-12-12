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
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { useStore } from 'zustand'
import { t as globalT } from '@biu/public-i18n'
import { useI18n } from '@biu/public-i18n/react'
import { bindHotkeys } from '@biu/biu-ui/hotkeys'
import './locales/index.ts'
import './workbench.css'
import {
  HomeIcon,
  LinkIcon,
  LinkSlashIcon,
  TableCellsIcon,
  XMarkIcon,
  ChevronDoubleRightIcon,
} from '@heroicons/react/16/solid'
import { chromeIcon } from './chrome-icon.ts'
import {
  bindSessionView,
  buildDbPathFromWorkbenchContent,
  type SessionViewService,
  type SessionViewState,
  type WorkbenchContentRoute,
} from '@biu/web-session-view'
import {
  WORKBENCH_DIRECTORY_COLLECTION,
  WORKBENCH_HOME_COLLECTION,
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
  isInspectorHomeOffer,
  nextRepeatableTabId,
  pruneOpenedForCollections,
  resolveInspectorTab,
  slotTabId,
  touchInspectorMountedPanes,
} from './inspector-panels.ts'
import { emitAppEvent, onAppEvent, onAppEvents } from '@biu/web-client/app-events'
import { stashPendingObservabilityTarget } from '@biu/web-diagnostics/target'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import {
  getInspectorDbPath,
  isInspectorPaneAbandoned,
  restoreInspectorDbPaths,
  snapshotInspectorDbPaths,
  subscribeInspectorDbPath,
} from './data-bridge.ts'
import { mergeInspectorBind, type SessionInspectorBind } from '@biu/types/session'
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
  collectTopEdgeLeafIds,
  isSplitTree,
  listLeaves,
  normalizeSplitTree,
  setLeafActiveTab,
  setSplitRatio,
  updateLeaf,
  type SplitDirection,
  type SplitNode,
} from './workbench-split-tree.ts'
import { WorkbenchPaneMoreMenu, WorkbenchSplitDividers } from './workbench-split-view.tsx'
import {
  FOLLOW_LAST_CONTEXT_KEY,
  WORKBENCH_CATALOG_TAB_ID,
  WORKBENCH_DIRECTORY_TAB_ID,
  createWorkbenchLayoutStore,
  paintLiveSplitLayout,
  readLocalWorkbenchBind,
  readStoredSplitTree,
  sameSplitTree,
  writeLocalWorkbenchBind,
  writeStoredSplitTree,
  type WorkbenchCommitMeta,
  type WorkbenchCommitSnapshot,
} from './workbench-layout-store.ts'
import {
  WorkbenchLeafStage,
  WorkbenchPaneMenuSlot,
  WorkbenchStagePane,
  WorkbenchTabContextMenuHost,
  type WorkbenchTabMeta,
} from './workbench-stage-pane.tsx'
import { WorkbenchTabBar } from './workbench-tab-bar.tsx'
import type { SessionHint } from './shell-search.tsx'

export {
  INDEPENDENT_INSPECTOR_BIND_KEY,
  INSPECTOR_MODE_STORAGE_KEY,
  WORKBENCH_CATALOG_TAB_ID,
  WORKBENCH_DIRECTORY_TAB_ID,
  WorkbenchStagePane,
  readInspectorMode,
  writeInspectorMode,
  type InspectorFollowMode,
}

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

const noopSubscribe = () => () => {}

function useSessionViewState<S>(
  source: SessionViewService,
  fallbackReader: ReturnType<typeof bindSessionView>,
  sel: (state: SessionViewState) => S,
): S {
  const hasStore = typeof source?.subscribe === 'function' && typeof source?.get === 'function'
  const read = () => (hasStore ? sel(source.get()) : fallbackReader(sel))
  return useSyncExternalStore(hasStore ? source.subscribe : noopSubscribe, read, read)
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx])
}

function sameDbPathMap(a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean {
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

const RETIRED_INSPECTOR_TABS = new Set(['traj', 'usage', 'channel-run'])

function resolveHydratedWorkbenchLayout(bind: SessionInspectorBind | undefined, ctxKey: string) {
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

function createInitialWorkbenchLayoutStore(
  inspectorMode: InspectorFollowMode,
  activeWorkbenchId: string,
  sessionId: string | null,
  inspectorReady: boolean,
  sessionInspector: SessionInspectorBind | undefined,
) {
  const initialBind =
    inspectorMode === 'independent'
      ? getCustomWorkbenchBind(activeWorkbenchId)
      : sessionId && inspectorReady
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
      : sessionId
        ? `follow:${sessionId}`
        : FOLLOW_LAST_CONTEXT_KEY
  const hydrated = resolveHydratedWorkbenchLayout(initialBind, initialCtxKey)
  return createWorkbenchLayoutStore({
    splitTree: hydrated.tree,
    focusedLeafId: hydrated.focusedLeafId,
    pinned: hydrated.pinned,
  })
}

function computeInitialMountedPanes(open: boolean, splitTree: SplitNode): string[] {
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
  const { t, locale } = useI18n('shell')
  const sessionId = useSessionViewState(sessionView, useSessionView, (state) => state.sessionId)
  const rawSessions = useSessionViewState(sessionView, useSessionView, (state) => state.sessions)
  const currentSession = useMemo(
    () => (sessionId ? rawSessions.find((item) => item.id === sessionId) : undefined),
    [rawSessions, sessionId],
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
    Boolean(state.sessionId && state.busySessions[state.sessionId]),
  )
  const sessionIdentity = sessionId ? resolveSessionMascot(sessionId, currentSession?.mascot) : null
  const sessionLabel = (currentSession?.title || '').trim() || (sessionIdentity ? `${sessionIdentity.shape}` : '')
  const focusCallId = useSessionViewState(sessionView, useSessionView, (state) => state.focusCallId)
  const workbenchEntries = useSlotEntries(slots, 'workbench-tabs')
  const legacyExtras = useSlotEntries(slots, 'inspector-panels')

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
        const fallbackLabel = String(extra.tabLabel ?? t('workbench.tabs.plugin'))
        const resolvedLabel =
          typeof extra.tabLabelKey === 'string' && extra.tabLabelKey
            ? globalT(extra.tabLabelKey, undefined, { fallback: fallbackLabel })
            : fallbackLabel
        const fallbackDesc = typeof extra.tabDescription === 'string' ? extra.tabDescription : ''
        const resolvedDesc =
          typeof extra.tabDescriptionKey === 'string' && extra.tabDescriptionKey
            ? globalT(extra.tabDescriptionKey, undefined, { fallback: fallbackDesc })
            : fallbackDesc
        byId.set(id, {
          entry,
          id,
          label: resolvedLabel,
          Icon: extra.tabIcon as ComponentType<{ className?: string }> | undefined,
          iconName: typeof extra.tabIconName === 'string' ? extra.tabIconName : '',
          description: resolvedDesc,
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
  }, [legacyExtras, workbenchEntries, sessionId, t, locale])

  const allowedTabs = useMemo(
    () => [...extraTabs.map((item) => item.id), WORKBENCH_CATALOG_TAB_ID, WORKBENCH_DIRECTORY_TAB_ID],
    [extraTabs],
  )
  const displayTabs = useMemo(() => extraTabs.filter((item) => !item.action), [extraTabs])

  const workbenchState = useWorkbenchState()
  const inspectorMode = workbenchState.mode
  const activeWorkbenchId = workbenchState.activeWorkbenchId
  const activeCustomWorkbench = workbenchState.workbenches.find((item) => item.id === activeWorkbenchId)
  const inspectorModeRef = useRef<InspectorFollowMode>(inspectorMode)
  const activeWorkbenchIdRef = useRef<string>(activeWorkbenchId)
  const prevModeRef = useRef<InspectorFollowMode>(inspectorMode)
  const prevWorkbenchIdRef = useRef<string>(activeWorkbenchId)
  const independentHydratedRef = useRef(false)

  const workbenchContextKey =
    inspectorMode === 'independent'
      ? `independent:${activeWorkbenchId || 'default'}`
      : `follow:${sessionId ?? ''}`
  const contextKeyRef = useRef(workbenchContextKey)

  const inspectorReady = useSessionViewState(sessionView, useSessionView, (state) => state.inspectorReady)
  const sessionInspector = useSessionViewState(sessionView, useSessionView, (state) => state.sessionInspector)

  // ── 纯 TS 分屏树 & 标签页状态机（首帧同步读取持久化分屏树与 dbPaths，彻底消除刷新单栏闪烁与重排）──
  const [layoutStore] = useState(() =>
    createInitialWorkbenchLayoutStore(
      inspectorMode,
      activeWorkbenchId,
      sessionId,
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

  const tabsRef = useRef<HTMLDivElement>(null)
  const hydratingRef = useRef(false)
  const urlHydratingRef = useRef(false)
  const hydrateSeqRef = useRef(0)
  const pendingUrlContentRef = useRef<WorkbenchContentRoute | null>(null)
  const openContentInFocusedLeafRef = useRef<(content: WorkbenchContentRoute) => void>(() => {})
  const persistForRef = useRef<string | null>(inspectorMode === 'follow' ? sessionId : null)
  const persistReadyRef = useRef(false)
  const pendingPushRef = useRef<{ sessionId: string | null; ready: boolean } | null>(null)
  const tabRef = useRef(tab)
  const openedRef = useRef(opened)
  const pinnedRef = useRef(pinned)
  const workbenchesRef = useRef(workbenchState.workbenches)
  const sessionIdRef = useRef(sessionId)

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

  const handleCommit = useCallback(
    (snapshot: WorkbenchCommitSnapshot, meta: WorkbenchCommitMeta) => {
      openedRef.current = snapshot.opened
      pinnedRef.current = snapshot.pinned
      tabRef.current = snapshot.activeTab
      if (meta.persist && !hydratingRef.current) {
        writeStoredSplitTree(contextKeyRef.current, snapshot.tree)
        if (meta.emitOpened) {
          const scopedSessionId = inspectorModeRef.current === 'follow' ? sessionId : null
          emitAppEvent('biu:inspector-opened', { sessionId: scopedSessionId, opened: snapshot.opened })
        }
        pushInspector({ opened: snapshot.opened, pinned: snapshot.pinned, tab: snapshot.activeTab })
      }
    },
    [pushInspector, sessionId],
  )

  useLayoutEffect(() => {
    inspectorModeRef.current = inspectorMode
    activeWorkbenchIdRef.current = activeWorkbenchId
    contextKeyRef.current = workbenchContextKey
    tabRef.current = tab
    openedRef.current = opened
    pinnedRef.current = pinned
    workbenchesRef.current = workbenchState.workbenches
    sessionIdRef.current = sessionId
    layoutStore.getState().setCommitListener(handleCommit)
  })

  useEffect(() => () => layoutStore.getState().setCommitListener(null), [layoutStore])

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

  useEffect(() => {
    const pruned = pruneOpenedForCollections(opened, collections)
    if (pruned.length === opened.length) return
    const reconciled = normalizeSplitTree(layoutStore.getState().splitTree, pruned, tabRef.current)
    layoutStore.getState().commitTree(reconciled)
  }, [collections, layoutStore, opened])

  const dragRef = useRef<{ startX: number; startWidth: number; last: number } | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const onWidthChangeRef = useRef(onWidthChange)
  const onWidthLiveRef = useRef(onWidthLive)
  const prevContextKeyRef = useRef(workbenchContextKey)
  const [workbenchSwitchTick, setWorkbenchSwitchTick] = useState(0)

  useEffect(() => {
    if (prevContextKeyRef.current === workbenchContextKey) return
    const prevKey = prevContextKeyRef.current
    prevContextKeyRef.current = workbenchContextKey
    // 跟随模式下 sessionId 从空解析到位属于首屏水合，不是切换工作台，避免触发多余切换动画与重渲染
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
        sameStringList(curState.pinned, hydrated.pinned)
      ) {
        return hydrated.activeTab
      }
      layoutStore.getState().commitTree(hydrated.tree, hydrated.focusedLeafId, {
        emitOpened: false,
        persist: false,
        pinned: hydrated.pinned,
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
    const followReadyNow = Boolean(sessionId && inspectorReady)
    if (
      !modeChanged &&
      prev === sessionId &&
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
      if (
        incomingTab === tabRef.current &&
        sameStringList(incomingOrdered.opened, openedRef.current) &&
        sameStringList(incomingOrdered.pinned, pinnedRef.current) &&
        sameDbPathMap(sessionInspector.dbPaths, snapshotInspectorDbPaths())
      ) {
        return
      }
    }
    const seq = ++hydrateSeqRef.current
    if (!modeChanged && prev && prev !== sessionId && persistReadyRef.current) {
      hydratingRef.current = false
      void sessionView.patchInspector(prev, captureBind())
    }
    persistForRef.current = sessionId
    persistReadyRef.current = followReadyNow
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
        if (tabRef.current === tabNext && !urlHydratingRef.current) {
          emitAppEvent('biu:inspector-tab', tabNext)
        }
        hydratingRef.current = false
      })
    } else {
      hydratingRef.current = false
    }
  }, [activeWorkbenchId, captureBind, inspectorMode, inspectorReady, layoutStore, sessionId, sessionInspector, sessionView])

  const [dbPathRev, setDbPathRev] = useState(0)
  useEffect(() => {
    return subscribeInspectorDbPath(() => {
      setDbPathRev((n) => n + 1)
      pushInspector({ dbPaths: snapshotInspectorDbPaths() })
    })
  }, [pushInspector])

  // ── URL ↔ 工作台单向状态机同步 ──
  const lastSyncedUrlRef = useRef<string | null>(null)
  const didInitUrlRef = useRef(false)
  const lastWorkbenchKeyRef = useRef('')

  const resolveTabWorkbenchContent = useCallback((tabId: string): WorkbenchContentRoute | undefined => {
    return resolveWorkbenchTabContent(
      tabId,
      getInspectorDbPath(tabId),
      WORKBENCH_CATALOG_TAB_ID,
      WORKBENCH_DIRECTORY_TAB_ID,
    )
  }, [])

  const openDirectoryInFocusedLeaf = useCallback(
    (persist = false) => {
      const curState = layoutStore.getState()
      const curTree = curState.splitTree
      const focusLeafNode = findLeaf(curTree, curState.focusedLeafId) ?? listLeaves(curTree)[0]!
      const existingInFocus = focusLeafNode.opened.find((id) => slotTabId(id) === WORKBENCH_DIRECTORY_TAB_ID)
      if (existingInFocus) {
        layoutStore.getState().setTabInLeaf(focusLeafNode.id, existingInFocus, { persist })
        return
      }
      const existingAny = allOpenedTabs(curTree).find((id) => slotTabId(id) === WORKBENCH_DIRECTORY_TAB_ID)
      const existingOwner = existingAny ? findLeafByTab(curTree, existingAny) : null
      if (existingAny && existingOwner) {
        layoutStore.getState().setTabInLeaf(existingOwner.id, existingAny, { persist })
        return
      }
      const dirId = nextRepeatableTabId(WORKBENCH_DIRECTORY_TAB_ID)
      curState.openOrActivateTab(focusLeafNode.id, dirId, undefined, WORKBENCH_CATALOG_TAB_ID, {
        persist,
        preserveEmptyHome: true,
      })
    },
    [layoutStore],
  )

  const openContentInFocusedLeaf = useCallback(
    (content: WorkbenchContentRoute) => {
      if (content.collection === WORKBENCH_HOME_COLLECTION) {
        const curState = layoutStore.getState()
        const curTree = curState.splitTree
        const focusLeafNode = findLeaf(curTree, curState.focusedLeafId) ?? listLeaves(curTree)[0]!
        const existingHome = focusLeafNode.opened.find((id) => slotTabId(id) === WORKBENCH_CATALOG_TAB_ID)
        if (existingHome) {
          layoutStore.getState().setTabInLeaf(focusLeafNode.id, existingHome, { persist: true })
          return
        }
        const existingAnyHome = allOpenedTabs(curTree).find((id) => slotTabId(id) === WORKBENCH_CATALOG_TAB_ID)
        const existingHomeOwner = existingAnyHome ? findLeafByTab(curTree, existingAnyHome) : null
        if (existingAnyHome && existingHomeOwner) {
          layoutStore.getState().setTabInLeaf(existingHomeOwner.id, existingAnyHome, { persist: true })
          return
        }
        layoutStore
          .getState()
          .openOrActivateTab(focusLeafNode.id, WORKBENCH_CATALOG_TAB_ID, undefined, WORKBENCH_CATALOG_TAB_ID, {
            persist: true,
          })
        return
      }
      if (content.collection === WORKBENCH_DIRECTORY_COLLECTION) {
        openDirectoryInFocusedLeaf(true)
        return
      }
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
        layoutStore.getState().setTabInLeaf(owner.id, targetPaneId, { persist: true })
      } else {
        layoutStore.getState().openOrActivateTab(focusLeafNode.id, targetPaneId, undefined, WORKBENCH_CATALOG_TAB_ID, {
          persist: true,
          preserveEmptyHome: true,
        })
      }
    },
    [layoutStore, openDirectoryInFocusedLeaf],
  )

  useLayoutEffect(() => {
    openContentInFocusedLeafRef.current = openContentInFocusedLeaf
  }, [openContentInFocusedLeaf])

  const resetFocusedLeafToCatalog = useCallback(() => {
    const curState = layoutStore.getState()
    const curTree = curState.splitTree
    const focusLeafNode = findLeaf(curTree, curState.focusedLeafId) ?? listLeaves(curTree)[0]!
    const existingCatalog = focusLeafNode.opened.find((id) => slotTabId(id) === WORKBENCH_CATALOG_TAB_ID)
    if (existingCatalog) {
      layoutStore.getState().setTabInLeaf(focusLeafNode.id, existingCatalog, { persist: false })
      return
    }
    const existingAnyCatalog = allOpenedTabs(curTree).find((id) => slotTabId(id) === WORKBENCH_CATALOG_TAB_ID)
    const existingCatalogOwner = existingAnyCatalog ? findLeafByTab(curTree, existingAnyCatalog) : null
    if (existingAnyCatalog && existingCatalogOwner) {
      layoutStore.getState().setTabInLeaf(existingCatalogOwner.id, existingAnyCatalog, { persist: false })
      return
    }
    layoutStore
      .getState()
      .openOrActivateTab(focusLeafNode.id, WORKBENCH_CATALOG_TAB_ID, undefined, WORKBENCH_CATALOG_TAB_ID, {
        persist: false,
      })
  }, [layoutStore])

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
    } else if (intent.kind === 'open-directory') {
      openDirectoryInFocusedLeaf(false)
    } else if (intent.kind === 'reset-to-catalog') {
      resetFocusedLeafToCatalog()
    }
    if (intent.suppressUrlSync) {
      queueMicrotask(() => {
        urlHydratingRef.current = false
      })
    }
  }, [locationPathname, openContentInFocusedLeaf, openDirectoryInFocusedLeaf, resetFocusedLeafToCatalog])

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
  const allowedTabsKey = allowedTabs.join('|')

  useEffect(() => {
    if (inspectorMode === 'independent') return
    if (!focusCallId || !focusTabId) return
    layoutStore.getState().openOrActivateTab(layoutStore.getState().focusedLeafId, focusTabId)
  }, [focusCallId, focusTabId, inspectorMode, layoutStore])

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
      layoutStore.getState().commitTree(nextTree, layoutStore.getState().focusedLeafId, {
        emitOpened: false,
        persist: false,
      })
    }
  }, [sessionId, focusCallId, focusTabId, allowedTabs, allowedTabsKey, opened, collections, layoutStore])

  useEffect(() => {
    const onTab = (event: Event) => {
      const detail = inspectorTabDetailFromEvent(event)
      if (!detail) return
      const { tabId: next, split, sourcePaneId } = detail
      const allowed = allowedTabs.includes(next) || allowedTabs.includes(slotTabId(next))
      if (!allowed || isInspectorPaneAbandoned(next)) return
      const cur = layoutStore.getState()
      const sourceLeafId =
        (sourcePaneId ? findLeafByTab(cur.splitTree, sourcePaneId)?.id : undefined) ?? cur.focusedLeafId
      cur.openOrActivateTab(sourceLeafId, next, split, WORKBENCH_CATALOG_TAB_ID, {
        preserveEmptyHome: true,
      })
    }
    const offTab = onAppEvents(['biu:inspector-tab', 'biu:workbench-tab'], (_type, _detail, event) => {
      onTab(event)
    })
    const offObs = onAppEvent('biu:open-observability-tab', (detail) => {
      if (!allowedTabs.includes('observability')) return
      stashPendingObservabilityTarget(detail)
      const cur = layoutStore.getState()
      cur.openOrActivateTab(cur.focusedLeafId, 'observability', detail?.split, WORKBENCH_CATALOG_TAB_ID, {
        preserveEmptyHome: true,
      })
    })
    return () => {
      offTab()
      offObs()
    }
  }, [allowedTabs, allowedTabsKey, layoutStore])

  useLayoutEffect(() => {
    return onAppEvents(['biu:inspector-pane-closed', 'biu:workbench-pane-closed'], (_type, id) => {
      if (typeof id !== 'string') return
      const targets = openedRef.current.filter((openedId) => openedId === id || slotTabId(openedId) === id)
      if (!targets.length) return
      let lastSnapshot: WorkbenchCommitSnapshot | null = null
      for (const target of targets) {
        const res = layoutStore.getState().closeTab(target, { silent: true })
        if (res) lastSnapshot = res.snapshot
      }
      if (lastSnapshot) handleCommit(lastSnapshot, { emitOpened: true, persist: true })
    })
  }, [handleCommit, layoutStore])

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
  void themeVersion

  useLayoutEffect(() => {
    onWidthChangeRef.current = onWidthChange
    onWidthLiveRef.current = onWidthLive
  })

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  const startResizeDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault()
      dragCleanupRef.current?.()
      const visual = shellColumnStartWidth(event.currentTarget, 'inspector', width)
      dragRef.current = { startX: event.clientX, startWidth: visual, last: visual }
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
      const onMove = (moveEvent: PointerEvent) => {
        const drag = dragRef.current
        if (!drag) return
        const delta = readLayout() === 'default' ? drag.startX - moveEvent.clientX : moveEvent.clientX - drag.startX
        const next = drag.startWidth + delta
        drag.last = next
        if (onWidthLiveRef.current) onWidthLiveRef.current(next)
        else onWidthChangeRef.current(next)
      }
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        dragCleanupRef.current = null
        document.body.style.removeProperty('cursor')
        document.body.style.removeProperty('user-select')
      }
      const onUp = () => {
        const drag = dragRef.current
        dragRef.current = null
        cleanup()
        if (drag && onWidthLiveRef.current) onWidthChangeRef.current(drag.last)
      }
      dragCleanupRef.current = cleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [width],
  )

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
              label: t('workbench.tabs.home'),
              Icon: HomeIcon as ComponentType<{ className?: string }> | undefined,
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
        if (slotTabId(openedId) === WORKBENCH_DIRECTORY_TAB_ID) {
          return [
            {
              entry: null,
              id: openedId,
              label: t('workbench.tabs.directory'),
              Icon: TableCellsIcon as ComponentType<{ className?: string }> | undefined,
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
        const meta = inspectorCollectionMeta(item.id, item.label, item.description, locale)
        return [{ ...item, id: openedId, label: meta.path ? meta.label : item.label }]
      }),
    [displayTabs, locale, opened, t],
  )
  const headerTabById = useMemo(() => new Map(headerTabs.map((item) => [item.id, item])), [headerTabs])

  const mountedRef = useRef<string[]>([])
  const [mountedPanes, setMountedPanes] = useState<string[]>(() =>
    computeInitialMountedPanes(open, layoutStore.getState().splitTree),
  )
  const nextMountedPanes = useMemo(() => {
    let next = mountedPanes
    if (open) {
      const visibleTabs = listLeaves(splitTree)
        .map((leaf) => leaf.activeTab)
        .filter(
          (id) =>
            Boolean(id) &&
            slotTabId(id) !== WORKBENCH_CATALOG_TAB_ID &&
            slotTabId(id) !== WORKBENCH_DIRECTORY_TAB_ID,
        )
      for (const activeId of visibleTabs) {
        next = touchInspectorMountedPanes(next, activeId, opened)
      }
      if (!visibleTabs.length) {
        next = touchInspectorMountedPanes(next, '', opened)
      }
    } else {
      next = touchInspectorMountedPanes(next, '', opened)
    }
    return next
  }, [mountedPanes, open, splitTree, opened])

  useLayoutEffect(() => {
    mountedRef.current = nextMountedPanes
    if (!sameStringList(nextMountedPanes, mountedPanes)) {
      setMountedPanes(nextMountedPanes)
    }
  }, [mountedPanes, nextMountedPanes])
  const mountedSet = useMemo(() => new Set(nextMountedPanes), [nextMountedPanes])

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
      locale
        ? homeOffers.map((item) => {
            const meta = inspectorCollectionMeta(item.id, item.label, item.description, locale)
            return {
              id: item.id,
              label: meta.label,
              path: meta.path,
              group: meta.group,
              description: meta.description,
              icon: item.iconName || undefined,
            }
          })
        : [],
    [homeOffers, locale],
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

  const addCatalogTab = useCallback(
    (targetLeafId?: string) => {
      const leafId = targetLeafId ?? layoutStore.getState().focusedLeafId
      const instanceId = nextRepeatableTabId(WORKBENCH_CATALOG_TAB_ID)
      layoutStore.getState().addCatalogTab(leafId, instanceId, isInspectorPaneAbandoned, WORKBENCH_CATALOG_TAB_ID)
    },
    [layoutStore],
  )

  const openDirectory = useCallback(
    (opts?: { newTab?: boolean; split?: 'right' }, targetLeafId?: string) => {
      const curState = layoutStore.getState()
      const resolvedLeafId = targetLeafId ?? curState.focusedLeafId
      const targetLeaf = findLeaf(curState.splitTree, resolvedLeafId) ?? listLeaves(curState.splitTree)[0]!

      if (opts?.split === 'right') {
        const nextId = nextRepeatableTabId(WORKBENCH_DIRECTORY_TAB_ID)
        curState.openOrActivateTab(targetLeaf.id, nextId, 'right', WORKBENCH_CATALOG_TAB_ID)
        return
      }

      if (!opts?.newTab) {
        const existingDir = targetLeaf.opened.find((id) => slotTabId(id) === WORKBENCH_DIRECTORY_TAB_ID)
        if (existingDir) {
          curState.setTabInLeaf(targetLeaf.id, existingDir)
          return
        }
      }

      const nextId = nextRepeatableTabId(WORKBENCH_DIRECTORY_TAB_ID)
      // 打开数据目录时绝不关闭或替换主页标签页，始终保留主页并新增激活数据目录标签
      const liveLeafOpened = targetLeaf.opened.filter((id) => !isInspectorPaneAbandoned(id))
      const baseOpened =
        liveLeafOpened.length === 0 && !isSplitTree(curState.splitTree) ? [WORKBENCH_CATALOG_TAB_ID] : liveLeafOpened
      const nextTree = updateLeaf(curState.splitTree, targetLeaf.id, (leaf) => ({
        ...leaf,
        opened: baseOpened.includes(nextId) ? baseOpened : [...baseOpened, nextId],
        activeTab: nextId,
      }))
      curState.commitTree(nextTree, targetLeaf.id)
    },
    [layoutStore],
  )

  const pickOffer = useCallback(
    (item: WorkbenchTabMeta, opts?: { newTab?: boolean; split?: 'right' }, targetLeafId?: string) => {
      if (item.action) {
        requestInspectorAction(item.action)
        return
      }
      const curState = layoutStore.getState()
      const resolvedLeafId = targetLeafId ?? curState.focusedLeafId
      const targetLeaf = findLeaf(curState.splitTree, resolvedLeafId) ?? listLeaves(curState.splitTree)[0]!
      const activeDirectoryId =
        slotTabId(targetLeaf.activeTab) === WORKBENCH_DIRECTORY_TAB_ID ? targetLeaf.activeTab : ''
      const activeDirectoryPinned = Boolean(activeDirectoryId && curState.pinned.includes(activeDirectoryId))
      const nextId = item.repeatable ? nextRepeatableTabId(item.id) : item.id

      if (opts?.split === 'right') {
        curState.openOrActivateTab(targetLeaf.id, nextId, 'right', WORKBENCH_CATALOG_TAB_ID)
        return
      }

      // 打开其他标签页时绝不关闭或替换首页；仅当当前停留在未固定的数据目录页且非新标签打开时才允许原地替换目录页
      if (opts?.newTab || !activeDirectoryId || activeDirectoryPinned) {
        const existingOwner = findLeafByTab(curState.splitTree, nextId)
        if (existingOwner) {
          curState.setTabInLeaf(existingOwner.id, nextId)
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
        curState.commitTree(nextTree, targetLeaf.id)
        return
      }

      const existingOwner = findLeafByTab(curState.splitTree, nextId)
      if (existingOwner) {
        let nextTree = setLeafActiveTab(curState.splitTree, existingOwner.id, nextId)
        if (targetLeaf.opened.includes(activeDirectoryId)) {
          const closed = curState.closeTab(activeDirectoryId, { silent: true })
          if (closed) {
            nextTree = setLeafActiveTab(closed.snapshot.tree, existingOwner.id, nextId)
          }
        }
        curState.commitTree(nextTree, existingOwner.id)
        return
      }

      if (targetLeaf.opened.includes(activeDirectoryId)) {
        curState.replaceTabInLeaf(targetLeaf.id, activeDirectoryId, nextId)
      } else {
        curState.openOrActivateTab(targetLeaf.id, nextId, undefined, WORKBENCH_CATALOG_TAB_ID, {
          preserveEmptyHome: true,
        })
      }
    },
    [layoutStore],
  )

  const cloneTabForSplit = useCallback(
    (sourceTabId: string): string => {
      if (!sourceTabId || slotTabId(sourceTabId) === WORKBENCH_CATALOG_TAB_ID) {
        return nextRepeatableTabId(WORKBENCH_CATALOG_TAB_ID)
      }
      if (slotTabId(sourceTabId) === WORKBENCH_DIRECTORY_TAB_ID) {
        return nextRepeatableTabId(WORKBENCH_DIRECTORY_TAB_ID)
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
      const cloneId = cloneTabForSplit(explicitTabId ?? leaf.activeTab)
      curState.splitLeafWithClone(leaf.id, direction, cloneId, WORKBENCH_CATALOG_TAB_ID)
    },
    [cloneTabForSplit, layoutStore],
  )

  const notifyClosedTabs = useCallback(
    (removed: string[], emitWorkbenchEvent = false) => {
      for (const id of removed) {
        if (slotTabId(id) === focusTabId) sessionView.clearInspectCall()
        tabHandlersRef.current.delete(id)
        queueMicrotask(() => {
          emitAppEvent('biu:inspector-pane-closed', id)
          if (emitWorkbenchEvent) emitAppEvent('biu:workbench-pane-closed', id)
        })
      }
    },
    [focusTabId, sessionView],
  )

  const closeOpenedTab = useCallback(
    (id: string) => {
      if (pinnedRef.current.includes(id)) return
      const res = layoutStore.getState().closeTab(id)
      if (res) notifyClosedTabs(res.removed, true)
    },
    [layoutStore, notifyClosedTabs],
  )

  const closeOtherTabsInLeaf = useCallback(
    (leafId: string, keepTabId: string) => {
      const res = layoutStore.getState().closeOtherTabsInLeaf(leafId, keepTabId)
      if (res) notifyClosedTabs(res.removed)
    },
    [layoutStore, notifyClosedTabs],
  )

  const closeTabsToRightInLeaf = useCallback(
    (leafId: string, pivotTabId: string) => {
      const res = layoutStore.getState().closeTabsToRightInLeaf(leafId, pivotTabId)
      if (res) notifyClosedTabs(res.removed)
    },
    [layoutStore, notifyClosedTabs],
  )

  const closeSplitLeaf = useCallback(
    (leafId: string) => {
      const result = layoutStore.getState().closeLeaf(leafId)
      notifyClosedTabs(result.removedTabs)
    },
    [layoutStore, notifyClosedTabs],
  )

  const duplicateTabInLeaf = useCallback(
    (leafId: string, tabId: string) => {
      layoutStore.getState().duplicateTabInLeaf(leafId, tabId, cloneTabForSplit(tabId))
    },
    [cloneTabForSplit, layoutStore],
  )

  useLayoutEffect(() => {
    tabActionsRef.current.setTab = (id) => layoutStore.getState().setTab(id)
    tabActionsRef.current.close = closeOpenedTab
  }, [closeOpenedTab, layoutStore])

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
      curState.commitTree(nextTree, nextFocus, {
        emitOpened: false,
        persist: false,
        pinned: ordered.pinned,
      })
    }
    const onSplitTab = (event: Event) => {
      const detail = (event as CustomEvent<{ workbenchId?: string; paneId?: string; direction?: SplitDirection }>)
        .detail
      if (!detail?.paneId || !detail.direction) return
      if (
        detail.workbenchId &&
        inspectorModeRef.current === 'independent' &&
        detail.workbenchId !== activeWorkbenchIdRef.current
      ) {
        return
      }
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
  }, [layoutStore, splitLeafDuplicate])

  const splitStageRef = useRef<HTMLDivElement>(null)
  const liveSplitTreeRef = useRef<SplitNode>(splitTree)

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

  // 快捷键：Cmd+\ 向右拆分，Cmd+Shift+\ 向下拆分
  useEffect(() => {
    if (!open) return
    const splitColumn = (event: KeyboardEvent) => {
      event.preventDefault()
      splitLeafDuplicate(layoutStore.getState().focusedLeafId, 'column')
    }
    return bindHotkeys(
      window,
      {
        'Mod+\\': (event) => {
          event.preventDefault()
          splitLeafDuplicate(layoutStore.getState().focusedLeafId, 'row')
        },
        'Mod+Shift+\\': splitColumn,
        'Mod+Shift+|': splitColumn,
      },
      { ignoreRepeat: false },
    )
  }, [layoutStore, open, splitLeafDuplicate])

  const splitActive = isSplitTree(splitTree)
  const splitLayout = useMemo(() => computeSplitLayout(splitTree), [splitTree])
  const leafCount = splitLayout.leaves.length
  const hasActivePluginTab = splitLayout.leaves.some(
    ({ leaf }) => leaf.activeTab.startsWith('plugin:') || slotTabId(leaf.activeTab) === 'observability',
  )
  const pinnedSet = useMemo(() => new Set(pinned), [pinned])

  const topLeftLeafId = splitActive ? findTopLeftLeafId(splitTree) : focusedLeaf.id
  const topEdgeLeafIds = splitActive ? collectTopEdgeLeafIds(splitTree) : null

  const topLeftControls = (
    <>
      {leftHidden && onExpandSidebar ? (
        <button
          type="button"
          className="chat-view-header-expand shrink-0"
          title={t('shell.expandLeftSidebar')}
          aria-label={t('shell.expandLeftSidebar')}
          data-testid="inspector-sidebar-expand"
          onClick={onExpandSidebar}
        >
          <ChevronDoubleRightIcon {...chromeIcon} />
        </button>
      ) : null}
      <button
        type="button"
        className="chat-view-header-expand shrink-0"
        title={
          inspectorMode === 'follow'
            ? t('workbench.mode.followTitle', { session: sessionLabel || t('workbench.mode.currentAgent') })
            : t('workbench.mode.independentTitle', { name: activeCustomWorkbench?.name || t('workbench.tabs.home') })
        }
        aria-label={inspectorMode === 'follow' ? t('workbench.mode.followAria') : t('workbench.mode.independentAria')}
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
  const expandChatAction = chatCollapsed && onExpandChat ? onExpandChat : undefined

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
        aria-label={t('workbench.aria')}
        aria-hidden={!open}
        inert={!open || undefined}
      >
        {(open && overlay && fullOverlay) || chatCollapsed ? null : (
          <div
            className="inspector-resize"
            data-biu-ignore
            data-testid="inspector-resize"
            title={t('shell.resizeWidth')}
            onPointerDown={startResizeDrag}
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
                layoutStore={layoutStore}
                attachRef={!splitActive || isFocused}
                tabsRef={tabsRef}
                workbenchSwitchTick={workbenchSwitchTick}
                pinned={pinned}
                pinnedSet={pinnedSet}
                splitActive={splitActive}
                headerTabById={headerTabById}
                getTabHandlers={getTabHandlers}
                onCloseTab={closeOpenedTab}
                onAddCatalogTab={addCatalogTab}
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
                    <WorkbenchPaneMenuSlot paneId={tab} className="inspector-head-tools">
                      <div
                        className="inspector-pane-presence-slot"
                        data-presence-slot-leaf={leaf.id}
                        data-testid="inspector-pane-presence"
                      />
                      <WorkbenchPaneMoreMenu
                        leafId={leaf.id}
                        isSplit={false}
                        onExpandChat={expandChatAction}
                        onSplitRight={() => splitLeafDuplicate(leaf.id, 'row')}
                        onSplitDown={() => splitLeafDuplicate(leaf.id, 'column')}
                      />
                      {closeWorkbenchAction ? (
                        <button
                          type="button"
                          className="chat-view-header-expand"
                          title={t('workbench.closeWorkbench')}
                          aria-label={t('workbench.closeWorkbench')}
                          data-testid="workbench-close"
                          onClick={closeWorkbenchAction}
                        >
                          <XMarkIcon {...chromeIcon} />
                        </button>
                      ) : null}
                    </WorkbenchPaneMenuSlot>
                  </div>
                ) : (
                  <div className={`inspector-pane-head${isTopEdge ? ' is-top-edge' : ''}`} data-biu-ignore>
                    {leaf.id === topLeftLeafId ? topLeftControls : null}
                    {tabBar}
                    <WorkbenchPaneMenuSlot paneId={leaf.activeTab} className="inspector-pane-tools">
                      <div
                        className="inspector-pane-presence-slot"
                        data-presence-slot-leaf={leaf.id}
                        data-testid={`inspector-pane-presence-${leaf.id}`}
                      />
                      <WorkbenchPaneMoreMenu
                        leafId={leaf.id}
                        isSplit
                        compact={!isTopEdge}
                        onExpandChat={expandChatAction}
                        onSplitRight={() => splitLeafDuplicate(leaf.id, 'row')}
                        onSplitDown={() => splitLeafDuplicate(leaf.id, 'column')}
                        onCloseLeaf={() => closeSplitLeaf(leaf.id)}
                        onCollapseAll={() => layoutStore.getState().collapseSplits()}
                      />
                      <button
                        type="button"
                        className="chat-view-header-expand inspector-split-btn"
                        title={t('workbench.closeSplitPane')}
                        aria-label={t('workbench.closeSplitPane')}
                        data-testid={`workbench-pane-close-${leaf.id}`}
                        onClick={(event) => {
                          event.stopPropagation()
                          closeSplitLeaf(leaf.id)
                        }}
                      >
                        <XMarkIcon aria-hidden className={isTopEdge ? 'size-4' : 'size-3.5'} />
                      </button>
                    </WorkbenchPaneMenuSlot>
                  </div>
                )}
                <WorkbenchLeafStage
                  leaf={leaf}
                  layoutStore={layoutStore}
                  isSingle={!splitActive}
                  isFocused={isFocused}
                  open={open}
                  headerTabById={headerTabById}
                  mountedSet={mountedSet}
                  homeOffers={homeOffers}
                  homeCatalogItems={homeCatalogItems}
                  sessions={searchSessions}
                  onNavigate={onNavigate}
                  renderSlot={renderSlot}
                  onPickOffer={pickOffer}
                  onOpenDirectory={openDirectory}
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
        <WorkbenchTabContextMenuHost
          layoutStore={layoutStore}
          onTogglePin={(leafId, tabId) => layoutStore.getState().togglePinTab(leafId, tabId)}
          onDuplicateTab={duplicateTabInLeaf}
          onSplitDuplicate={(leafId, tabId, direction) => splitLeafDuplicate(leafId, direction, tabId)}
          onSplitMove={(leafId, tabId, direction) => layoutStore.getState().splitLeafMove(leafId, tabId, direction)}
          onCloseTab={closeOpenedTab}
          onCloseOtherTabs={closeOtherTabsInLeaf}
          onCloseTabsToRight={closeTabsToRightInLeaf}
          onCloseLeaf={closeSplitLeaf}
          onCollapseAll={() => layoutStore.getState().collapseSplits()}
        />
        {hasActivePluginTab ? null : cornerDock}
      </aside>
    </>
  )
})
