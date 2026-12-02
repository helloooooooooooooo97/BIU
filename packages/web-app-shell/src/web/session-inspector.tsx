import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import {
  LinkIcon,
  LinkSlashIcon,
  PlusIcon,
  Squares2X2Icon,
  XMarkIcon,
  ChevronDoubleLeftIcon,
  ChevronDoubleRightIcon,
} from '@heroicons/react/16/solid'
import { chromeIcon } from './chrome-icon.ts'
import {
  bindSessionView,
  buildDbPathFromWorkbenchContent,
  parseAppPath,
  parseDbPathToWorkbenchContent,
  sessionWorkbenchPath,
  workbenchAppPath,
  type SessionViewService,
  type WorkbenchContentRoute,
} from '@biu/web-session-view'
import { useSlotEntries } from '@biu/web-slots'
import type { SlotsService } from '@biu/web-slots'
import { inspectorTabDetailFromEvent, requestInspectorAction, shellColumnStartWidth } from './chat-overlay.ts'
import { getThemeVersion, readLayout, subscribeTheme } from './theme.ts'
import { inspectorCollectionMeta, inspectorHomeRank, inspectorPanelMatches, inspectorViewProps, isInspectorHomeOffer, nextRepeatableTabId, pruneOpenedForCollections, resolveInspectorTab, slotTabId, touchInspectorMountedPanes } from './inspector-panels.ts'
import { readStorageString, writeStorageStringDeferred } from '@biu/biu-ui/client-storage'
import { RecordIconView } from '@biu/biu-ui/record-icon'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { getInspectorCaption, getInspectorCaptionVersion, subscribeInspectorCaptions } from './inspector-captions.ts'
import {
  InspectorHomeCatalog,
  getInspectorDbPath,
  getInspectorPaneMenu,
  getInspectorPaneMenuVersion,
  isInspectorPaneAbandoned,
  restoreInspectorDbPaths,
  snapshotInspectorDbPaths,
  subscribeInspectorDbPath,
  subscribeInspectorPaneMenu,
} from './data-bridge.ts'
import { mergeInspectorBind, normalizeInspectorBind, type SessionInspectorBind } from '@biu/type-session'
import {
  DEFAULT_CUSTOM_WORKBENCH_ID,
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
  ROOT_LEAF_ID,
  addOrActivateTabInLeaf,
  allOpenedTabs,
  closeLeafInTree,
  closeTabInTree,
  collapseToSingleLeaf,
  collectTopEdgeLeafIds,
  computeSplitLayout,
  createSingleLeaf,
  findLeaf,
  findLeafByTab,
  findTopLeftLeafId,
  findTopRightLeafId,
  isSplitTree,
  listLeaves,
  moveTabToLeaf,
  moveTabToSplitEdge,
  normalizeSplitTree,
  openTabInRightSplit,
  replaceTabInLeaf,
  resolvePaneDropZone,
  setLeafActiveTab,
  setSplitRatio,
  splitLeaf,
  updateLeaf,
  type PaneDropZone,
  type SplitDirection,
  type SplitLeafNode,
  type SplitNode,
} from './workbench-split-tree.ts'
import {
  WorkbenchDropOverlay,
  WorkbenchPaneMoreMenu,
  WorkbenchSplitDividers,
  WorkbenchTabContextMenu,
  type TabContextMenuState,
} from './workbench-split-view.tsx'

export {
  INDEPENDENT_INSPECTOR_BIND_KEY,
  INSPECTOR_MODE_STORAGE_KEY,
  readInspectorMode,
  writeInspectorMode,
  type InspectorFollowMode,
}

const LOCAL_INSPECTOR_BIND_KEY = 'biu.inspector.bind'
const SPLIT_TREE_STORAGE_PREFIX = 'biu.inspector.splitTree.'
export const INSPECTOR_CATALOG_TAB_ID = 'catalog'

function readLocalInspectorBind(key = LOCAL_INSPECTOR_BIND_KEY): SessionInspectorBind | undefined {
  try {
    const raw = readStorageString(key)
    if (!raw) return undefined
    return normalizeInspectorBind(JSON.parse(raw))
  } catch {
    return undefined
  }
}

function writeLocalInspectorBind(bind: SessionInspectorBind, key = LOCAL_INSPECTOR_BIND_KEY) {
  try {
    writeStorageStringDeferred(key, JSON.stringify(bind))
  } catch {
    /* ignore */
  }
}

function readStoredSplitTree(contextKey: string, validOpened: string[], fallbackTab: string): SplitNode {
  try {
    const raw = readStorageString(`${SPLIT_TREE_STORAGE_PREFIX}${contextKey}`)
    if (raw) {
      return normalizeSplitTree(JSON.parse(raw), validOpened, fallbackTab)
    }
  } catch {
    /* ignore */
  }
  return createSingleLeaf(validOpened, fallbackTab)
}

function writeStoredSplitTree(contextKey: string, tree: SplitNode) {
  try {
    writeStorageStringDeferred(`${SPLIT_TREE_STORAGE_PREFIX}${contextKey}`, JSON.stringify(tree))
  } catch {
    /* ignore */
  }
}

function paintLiveSplitLayout(stage: HTMLElement | null, tree: SplitNode) {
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

export const InspectorStagePane = memo(function InspectorStagePane({
  paneId,
  active,
  component: _component,
  paintRef,
}: {
  paneId: string
  active: boolean
  component?: ComponentType<any>
  paintRef: { current: (paneId: string, active?: boolean) => ReactNode }
}) {
  return (
    <div
      className={`inspector-stage-pane${active ? ' is-active' : ''}`}
      data-testid={`inspector-${paneId}`}
      aria-hidden={!active}
      inert={!active || undefined}
    >
      {paintRef.current(paneId, active)}
    </div>
  )
}, (prev, next) =>
  prev.paneId === next.paneId &&
  prev.active === next.active &&
  prev.component === next.component &&
  prev.paintRef === next.paintRef)

export type SessionInspectorProps = {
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

export const SessionInspector = memo(function SessionInspector({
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
}: SessionInspectorProps) {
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
  const extraTabs = useMemo(() => {
    const byId = new Map<string, {
      entry: (typeof legacyExtras)[number]
      id: string
      label: string
      Icon: ComponentType<{ className?: string }> | undefined
      iconName: string
      description: string
      Tab: ComponentType<Record<string, unknown>> | undefined
      ensureTrajectory: boolean
      focusOnCall: boolean
      common: boolean
      repeatable: boolean
      action: string
      priority: number
      order: number
    }>()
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
  const allowedTabs = useMemo(() => [...extraTabs.map((item) => item.id), INSPECTOR_CATALOG_TAB_ID], [extraTabs])
  const displayTabs = extraTabs.filter((item) => !item.action)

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

  const [splitTree, setSplitTreeState] = useState<SplitNode>(() => createSingleLeaf([], ''))
  const [focusedLeafId, setFocusedLeafIdState] = useState<string>(ROOT_LEAF_ID)
  const splitTreeRef = useRef<SplitNode>(splitTree)
  const focusedLeafIdRef = useRef<string>(focusedLeafId)
  splitTreeRef.current = splitTree
  focusedLeafIdRef.current = focusedLeafId

  const focusedLeaf = useMemo(
    () => findLeaf(splitTree, focusedLeafId) ?? listLeaves(splitTree)[0]!,
    [splitTree, focusedLeafId],
  )
  const opened = useMemo(() => allOpenedTabs(splitTree), [splitTree])
  const tab = focusedLeaf.activeTab
  const [pinned, setPinned] = useState<string[]>([])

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

  const normalizeTreePins = useCallback((tree: SplitNode, rawPinned: readonly string[]) => {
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
  }, [])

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
    writeLocalInspectorBind(next)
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
      writeLocalInspectorBind(next)
      if (!sessionId || !inspectorReady) return
      const alreadyQueued = pendingPushRef.current !== null
      pendingPushRef.current = { sessionId, ready: inspectorReady }
      if (!alreadyQueued) queueMicrotask(flushPush)
    },
    [captureBind, flushPush, inspectorReady, sessionId],
  )

  const commitTree = useCallback(
    (
      rawTree: SplitNode,
      nextFocusedLeafId?: string,
      opts?: { emitOpened?: boolean; persist?: boolean; pinned?: string[] },
    ) => {
      const normalized = normalizeTreePins(rawTree, opts?.pinned ?? pinnedRef.current)
      const nextTree = normalized.tree
      const targetFocus =
        (nextFocusedLeafId && findLeaf(nextTree, nextFocusedLeafId)?.id) ||
        findLeaf(nextTree, focusedLeafIdRef.current)?.id ||
        listLeaves(nextTree)[0]!.id
      const focusNode = findLeaf(nextTree, targetFocus) ?? listLeaves(nextTree)[0]!
      const nextOpened = normalized.opened
      const nextPinned = normalized.pinned
      const nextTab = focusNode.activeTab

      splitTreeRef.current = nextTree
      focusedLeafIdRef.current = targetFocus
      openedRef.current = nextOpened
      pinnedRef.current = nextPinned
      tabRef.current = nextTab

      setSplitTreeState(nextTree)
      setFocusedLeafIdState(targetFocus)
      setPinned(nextPinned)

      if (opts?.persist !== false && !hydratingRef.current) {
        writeStoredSplitTree(contextKeyRef.current, nextTree)
        if (opts?.emitOpened !== false) {
          const scopedSessionId = inspectorModeRef.current === 'follow' ? sessionId : null
          window.dispatchEvent(new CustomEvent('biu:inspector-opened', { detail: { sessionId: scopedSessionId, opened: nextOpened } }))
        }
        pushInspector({ opened: nextOpened, pinned: nextPinned, tab: nextTab })
      }
    },
    [normalizeTreePins, pushInspector, sessionId],
  )

  const focusLeaf = useCallback(
    (leafId: string) => {
      const leaf = findLeaf(splitTreeRef.current, leafId)
      if (!leaf) return
      if (focusedLeafIdRef.current === leafId && tabRef.current === leaf.activeTab) return
      focusedLeafIdRef.current = leafId
      tabRef.current = leaf.activeTab
      setFocusedLeafIdState(leafId)
      pushInspector({ tab: leaf.activeTab })
    },
    [pushInspector],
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
      const nextTree = setLeafActiveTab(splitTreeRef.current, leafId, nextTab)
      commitTree(nextTree, leafId, { emitOpened: false })
    },
    [commitTree],
  )

  const setTab = useCallback(
    (next: string) => {
      const owner = next ? findLeafByTab(splitTreeRef.current, next) : null
      const leafId = owner?.id ?? focusedLeafIdRef.current
      setTabInLeaf(leafId, next)
    },
    [setTabInLeaf],
  )

  useEffect(() => {
    const pruned = pruneOpenedForCollections(opened, collections)
    if (pruned.length === opened.length) return
    const reconciled = normalizeSplitTree(splitTreeRef.current, pruned, tabRef.current)
    commitTree(reconciled)
  }, [collections, commitTree, opened])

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
        bind?.tab && !retired.has(slotTabId(bind.tab)) && !isInspectorPaneAbandoned(bind.tab)
          ? bind.tab
          : ''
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
          window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: tabNext }))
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
    const bind = sessionId && inspectorReady ? sessionInspector : readLocalInspectorBind()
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
        window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: tabNext }))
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

  // ── URL ↔ 工作台双向防环同步（路由跟着工作台走）──
  const lastSyncedUrlRef = useRef<string | null>(null)
  const urlHydratingRef = useRef(false)
  const didInitUrlRef = useRef(false)
  const workbenchesRef = useRef(workbenchState.workbenches)
  workbenchesRef.current = workbenchState.workbenches
  const lastWorkbenchKeyRef = useRef('')

  const resolveTabWorkbenchContent = useCallback((tabId: string): WorkbenchContentRoute | undefined => {
    if (!tabId || slotTabId(tabId) === INSPECTOR_CATALOG_TAB_ID) return undefined
    const dbPath = getInspectorDbPath(tabId)
    if (dbPath) {
      const parsed = parseDbPathToWorkbenchContent(dbPath)
      if (parsed) return parsed
    }
    const base = slotTabId(tabId)
    if (base.startsWith('database:')) {
      const col = base.slice('database:'.length)
      if (col && col !== '/') return { collection: col }
    }
    return undefined
  }, [])

  const openContentInFocusedLeaf = useCallback(
    (content: WorkbenchContentRoute) => {
      const dbPath = buildDbPathFromWorkbenchContent(content)
      const baseTabId = `database:${content.collection}`
      const curTree = splitTreeRef.current
      const curFocusId = focusedLeafIdRef.current
      const focusLeafNode = findLeaf(curTree, curFocusId) ?? listLeaves(curTree)[0]!
      // 优先复用当前焦点分栏里匹配同一路径或同一集合的标签页，其次跨分栏查找，否则新开一个
      const matchExact = (ids: string[]) => ids.find((id) => getInspectorDbPath(id) === dbPath)
      const matchCollection = (ids: string[]) => ids.find((id) => slotTabId(id) === baseTabId)
      const allIds = allOpenedTabs(curTree)
      let targetPaneId =
        matchExact(focusLeafNode.opened) ??
        matchCollection(focusLeafNode.opened) ??
        matchExact(allIds) ??
        matchCollection(allIds) ??
        nextRepeatableTabId(baseTabId, allIds)

      restoreInspectorDbPaths({ ...snapshotInspectorDbPaths(), [targetPaneId]: dbPath })
      const owner = findLeafByTab(curTree, targetPaneId)
      if (owner) {
        const nextTree = setLeafActiveTab(curTree, owner.id, targetPaneId)
        commitTree(nextTree, owner.id, { persist: true })
      } else {
        const { tree, leafId } = addOrActivateTabInLeaf(curTree, focusLeafNode.id, targetPaneId)
        commitTree(tree, leafId, { persist: true })
      }
    },
    [commitTree],
  )
  openContentInFocusedLeafRef.current = openContentInFocusedLeaf

  // 1) URL → 工作台（深链进入 & 浏览器前进/后退）
  useEffect(() => {
    if (!locationPathname) return
    const normalized = locationPathname.replace(/\/+$/, '') || '/'
    if (normalized === lastSyncedUrlRef.current) {
      didInitUrlRef.current = true
      return
    }
    const route = parseAppPath(normalized)
    if (route.kind === 'workbench') {
      lastSyncedUrlRef.current = normalized
      const exists = workbenchesRef.current.some((w) => w.id === route.workbenchId)
      const targetWbId = exists ? route.workbenchId : DEFAULT_CUSTOM_WORKBENCH_ID
      const switchingWorkbench =
        inspectorModeRef.current !== 'independent' || activeWorkbenchIdRef.current !== targetWbId
      urlHydratingRef.current = exists && !switchingWorkbench
      if (switchingWorkbench) {
        if (route.content) pendingUrlContentRef.current = route.content
        selectCustomWorkbench(targetWbId)
      } else if (route.content) {
        openContentInFocusedLeaf(route.content)
      } else if (didInitUrlRef.current && slotTabId(tabRef.current).startsWith('database:')) {
        const curTree = splitTreeRef.current
        const focusLeafNode = findLeaf(curTree, focusedLeafIdRef.current) ?? listLeaves(curTree)[0]!
        const existingCatalog = focusLeafNode.opened.find((id) => slotTabId(id) === INSPECTOR_CATALOG_TAB_ID)
        if (existingCatalog) {
          commitTree(setLeafActiveTab(curTree, focusLeafNode.id, existingCatalog), focusLeafNode.id, { persist: false })
        } else {
          const { tree, leafId } = addOrActivateTabInLeaf(curTree, focusLeafNode.id, INSPECTOR_CATALOG_TAB_ID)
          commitTree(tree, leafId, { persist: false })
        }
      }
      queueMicrotask(() => {
        urlHydratingRef.current = false
      })
    } else if (route.kind === 'session') {
      lastSyncedUrlRef.current = normalized
      if (route.workbenchContent) {
        const switchingMode = inspectorModeRef.current !== 'follow'
        urlHydratingRef.current = !switchingMode
        if (switchingMode) {
          pendingUrlContentRef.current = route.workbenchContent
          setWorkbenchMode('follow')
        } else {
          openContentInFocusedLeaf(route.workbenchContent)
        }
        queueMicrotask(() => {
          urlHydratingRef.current = false
        })
      } else if (didInitUrlRef.current && inspectorModeRef.current === 'follow' && slotTabId(tabRef.current).startsWith('database:')) {
        urlHydratingRef.current = true
        const curTree = splitTreeRef.current
        const focusLeafNode = findLeaf(curTree, focusedLeafIdRef.current) ?? listLeaves(curTree)[0]!
        const existingCatalog = focusLeafNode.opened.find((id) => slotTabId(id) === INSPECTOR_CATALOG_TAB_ID)
        if (existingCatalog) {
          commitTree(setLeafActiveTab(curTree, focusLeafNode.id, existingCatalog), focusLeafNode.id, { persist: false })
        } else {
          const { tree, leafId } = addOrActivateTabInLeaf(curTree, focusLeafNode.id, INSPECTOR_CATALOG_TAB_ID)
          commitTree(tree, leafId, { persist: false })
        }
        queueMicrotask(() => {
          urlHydratingRef.current = false
        })
      }
    }
    didInitUrlRef.current = true
  }, [commitTree, locationPathname, openContentInFocusedLeaf])

  // 2) 工作台 → URL（切换工作台、切换标签页、焦点分栏变更、表/视图/记录导航）
  useEffect(() => {
    if (!open || !onNavigate || !locationPathname) return
    if (hydratingRef.current || urlHydratingRef.current) return
    const curPath = locationPathname.replace(/\/+$/, '') || '/'
    const curRoute = parseAppPath(curPath)
    if (curRoute.kind === 'auth' || curRoute.kind === 'share') return

    // 跟随模式下 URL 正在切往另一个代理（例如点击左侧边栏代理或浏览器前进/后退）：
    // 在父级 AppShell 的 sessionView.applyRoute 把 sessionId 追平之前，绝不能用旧 sessionId
    // 把 URL 顶回去，否则会与 AppShell 互相改写形成死循环跳闪。
    if (inspectorMode === 'follow' && curRoute.kind === 'session' && curRoute.sessionId !== sessionId) {
      return
    }

    const content = resolveTabWorkbenchContent(tab)
    const contentKey = content ? `${content.collection}|${content.viewId ?? ''}|${content.recordId ?? ''}` : ''
    const wbKey = `${inspectorMode}|${activeWorkbenchId}|${sessionId ?? ''}|${tab}|${contentKey}`
    const wbActuallyChanged = lastWorkbenchKeyRef.current !== '' && lastWorkbenchKeyRef.current !== wbKey
    lastWorkbenchKeyRef.current = wbKey

    // 停留在 /channels/:id 时，仅在用户主动操作工作台后才把 URL 切为工作台路由，避免直开频道链接被被动顶走
    if (curRoute.kind === 'channel' && !wbActuallyChanged) return

    let nextPath = ''
    if (inspectorMode === 'independent') {
      nextPath = workbenchAppPath(activeWorkbenchId || DEFAULT_CUSTOM_WORKBENCH_ID, content)
    } else if (sessionId) {
      nextPath = sessionWorkbenchPath(sessionId, content)
    } else {
      return
    }
    if (!nextPath || nextPath === curPath) {
      lastSyncedUrlRef.current = nextPath || curPath
      return
    }

    const keepTrajectory =
      curRoute.kind === 'session' && !content && Boolean(locationSearch && locationSearch.includes('view=trajectory'))
    const nextUrl = keepTrajectory ? `${nextPath}${locationSearch}` : nextPath
    const shouldReplace =
      curRoute.kind === 'home' ||
      !wbActuallyChanged ||
      (curRoute.kind === 'workbench' && curRoute.workbenchId !== (activeWorkbenchId || DEFAULT_CUSTOM_WORKBENCH_ID))

    lastSyncedUrlRef.current = nextPath
    onNavigate(nextUrl, { replace: shouldReplace })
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
    const { tree, leafId } = addOrActivateTabInLeaf(splitTreeRef.current, focusedLeafIdRef.current, focusTabId)
    commitTree(tree, leafId)
  }, [commitTree, focusCallId, focusTabId, inspectorMode])

  useEffect(() => {
    if (focusCallId && focusTabId) return
    let changed = false
    let nextTree = splitTreeRef.current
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
      commitTree(nextTree, focusedLeafIdRef.current, { emitOpened: false, persist: false })
    }
  }, [sessionId, focusCallId, focusTabId, allowedTabs.join('|'), opened, collections, commitTree])

  useEffect(() => {
    const onTab = (event: Event) => {
      const detail = inspectorTabDetailFromEvent(event)
      if (!detail) return
      const { tabId: next, split, sourcePaneId } = detail
      const allowed = allowedTabs.includes(next) || allowedTabs.includes(slotTabId(next))
      if (!allowed) return
      if (isInspectorPaneAbandoned(next)) return
      const sourceLeafId =
        (sourcePaneId ? findLeafByTab(splitTreeRef.current, sourcePaneId)?.id : undefined) ??
        focusedLeafIdRef.current
      const { tree, leafId } =
        split === 'right'
          ? openTabInRightSplit(splitTreeRef.current, sourceLeafId, next, INSPECTOR_CATALOG_TAB_ID)
          : addOrActivateTabInLeaf(splitTreeRef.current, sourceLeafId, next)
      commitTree(tree, leafId)
    }
    window.addEventListener('biu:inspector-tab', onTab)
    window.addEventListener('biu:workbench-tab', onTab)
    return () => {
      window.removeEventListener('biu:inspector-tab', onTab)
      window.removeEventListener('biu:workbench-tab', onTab)
    }
  }, [allowedTabs.join('|'), commitTree])

  useLayoutEffect(() => {
    const onClosed = (event: Event) => {
      const id = (event as CustomEvent).detail
      if (typeof id !== 'string') return
      const targets = openedRef.current.filter((openedId) => openedId === id || slotTabId(openedId) === id)
      if (!targets.length) return
      let nextTree = splitTreeRef.current
      let nextFocus = focusedLeafIdRef.current
      for (const target of targets) {
        const closed = closeTabInTree(nextTree, target, nextFocus)
        nextTree = closed.tree
        nextFocus = closed.focusedLeafId
      }
      commitTree(nextTree, nextFocus)
    }
    window.addEventListener('biu:inspector-pane-closed', onClosed)
    window.addEventListener('biu:workbench-pane-closed', onClosed)
    return () => {
      window.removeEventListener('biu:inspector-pane-closed', onClosed)
      window.removeEventListener('biu:workbench-pane-closed', onClosed)
    }
  }, [commitTree])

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
  const inspectorOnLeft = themeVersion >= 0 && readLayout() === 'inspector-left'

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
    const activeTab = tabsRef.current?.querySelector<HTMLElement>('.inspector-tab.is-active, .inspector-crumb-tab.is-active')
    activeTab?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [tab])

  type HeaderTabItem = Omit<(typeof displayTabs)[number], 'entry'> & {
    entry: (typeof displayTabs)[number]['entry'] | null
  }
  const headerTabs = useMemo<HeaderTabItem[]>(
    () =>
      opened.flatMap((openedId): HeaderTabItem[] => {
        if (isInspectorPaneAbandoned(openedId)) return []
        if (slotTabId(openedId) === INSPECTOR_CATALOG_TAB_ID) {
          return [{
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
          }]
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
        .filter((id) => Boolean(id) && slotTabId(id) !== INSPECTOR_CATALOG_TAB_ID)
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
  const getTabHandlers = (id: string) => {
    let hit = tabHandlersRef.current.get(id)
    if (!hit) {
      hit = {
        onActivate: () => tabActionsRef.current.setTab(id),
        onClose: () => tabActionsRef.current.close(id),
      }
      tabHandlersRef.current.set(id, hit)
    }
    return hit
  }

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

  function addCatalogTab(targetLeafId = focusedLeafIdRef.current) {
    const targetLeaf = findLeaf(splitTreeRef.current, targetLeafId) ?? listLeaves(splitTreeRef.current)[0]!
    const liveLeafOpened = targetLeaf.opened.filter((id) => !isInspectorPaneAbandoned(id))
    const instanceId = nextRepeatableTabId(INSPECTOR_CATALOG_TAB_ID)
    const nextLeafOpened =
      liveLeafOpened.length === 0 && !isSplitTree(splitTreeRef.current)
        ? [INSPECTOR_CATALOG_TAB_ID, instanceId]
        : [...liveLeafOpened, instanceId]
    const nextTree = updateLeaf(splitTreeRef.current, targetLeaf.id, (leaf) => ({
      ...leaf,
      opened: nextLeafOpened,
      activeTab: instanceId,
    }))
    commitTree(nextTree, targetLeaf.id)
  }

  function pickOffer(
    item: (typeof extraTabs)[number],
    opts?: { newTab?: boolean; split?: 'right' },
    targetLeafId = focusedLeafIdRef.current,
  ) {
    if (item.action) {
      requestInspectorAction(item.action)
      return
    }
    const targetLeaf = findLeaf(splitTreeRef.current, targetLeafId) ?? listLeaves(splitTreeRef.current)[0]!
    const activeCatalogId = slotTabId(targetLeaf.activeTab) === INSPECTOR_CATALOG_TAB_ID ? targetLeaf.activeTab : ''
    const activeCatalogPinned = Boolean(activeCatalogId && pinnedRef.current.includes(activeCatalogId))
    const nextId = item.repeatable ? nextRepeatableTabId(item.id) : item.id

    if (opts?.split === 'right') {
      const { tree, leafId } = openTabInRightSplit(
        splitTreeRef.current,
        targetLeaf.id,
        nextId,
        INSPECTOR_CATALOG_TAB_ID,
      )
      commitTree(tree, leafId)
      return
    }

    if (opts?.newTab || activeCatalogPinned) {
      const existingOwner = findLeafByTab(splitTreeRef.current, nextId)
      if (existingOwner) {
        commitTree(setLeafActiveTab(splitTreeRef.current, existingOwner.id, nextId), existingOwner.id)
        return
      }
      const liveLeafOpened = targetLeaf.opened.filter((id) => !isInspectorPaneAbandoned(id))
      const baseOpened =
        liveLeafOpened.length === 0 && !isSplitTree(splitTreeRef.current)
          ? [INSPECTOR_CATALOG_TAB_ID]
          : liveLeafOpened
      const nextTree = updateLeaf(splitTreeRef.current, targetLeaf.id, (leaf) => ({
        ...leaf,
        opened: baseOpened.includes(nextId) ? baseOpened : [...baseOpened, nextId],
        activeTab: nextId,
      }))
      commitTree(nextTree, targetLeaf.id)
      return
    }

    const existingOwner = findLeafByTab(splitTreeRef.current, nextId)
    if (existingOwner) {
      let nextTree = setLeafActiveTab(splitTreeRef.current, existingOwner.id, nextId)
      if (activeCatalogId && targetLeaf.opened.includes(activeCatalogId)) {
        const closed = closeTabInTree(nextTree, activeCatalogId, existingOwner.id)
        nextTree = closed.tree
      }
      commitTree(nextTree, existingOwner.id)
      return
    }

    if (activeCatalogId && targetLeaf.opened.includes(activeCatalogId)) {
      const nextTree = replaceTabInLeaf(splitTreeRef.current, targetLeaf.id, activeCatalogId, nextId)
      commitTree(nextTree, targetLeaf.id)
    } else {
      const { tree, leafId } = addOrActivateTabInLeaf(splitTreeRef.current, targetLeaf.id, nextId)
      commitTree(tree, leafId)
    }
  }

  function cloneTabForSplit(sourceTabId: string): string {
    if (!sourceTabId || slotTabId(sourceTabId) === INSPECTOR_CATALOG_TAB_ID) {
      return nextRepeatableTabId(INSPECTOR_CATALOG_TAB_ID)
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
    return nextRepeatableTabId(INSPECTOR_CATALOG_TAB_ID)
  }

  const splitLeafDuplicate = useCallback(
    (leafId: string, direction: SplitDirection, explicitTabId?: string) => {
      const leaf = findLeaf(splitTreeRef.current, leafId) ?? listLeaves(splitTreeRef.current)[0]!
      const sourceTabId = explicitTabId ?? leaf.activeTab
      let baseTree = splitTreeRef.current
      // 空工作台拆分前先落稳左侧默认的数据目录标签，避免空分栏被剪枝
      if (leaf.opened.length === 0) {
        baseTree = updateLeaf(baseTree, leaf.id, (cur) => ({
          ...cur,
          opened: [INSPECTOR_CATALOG_TAB_ID],
          activeTab: INSPECTOR_CATALOG_TAB_ID,
        }))
      }
      const cloneId = cloneTabForSplit(sourceTabId)
      const { tree, newLeafId } = splitLeaf(baseTree, leaf.id, direction, cloneId, 'after')
      commitTree(tree, newLeafId)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commitTree, displayTabs],
  )

  const splitLeafMove = useCallback(
    (leafId: string, tabId: string, direction: SplitDirection) => {
      const edge = direction === 'row' ? 'right' : 'bottom'
      const next = moveTabToSplitEdge(splitTreeRef.current, tabId, leafId, edge)
      commitTree(next.tree, next.focusedLeafId)
    },
    [commitTree],
  )

  function closeOpenedTab(id: string) {
    if (pinnedRef.current.includes(id)) return
    if (slotTabId(id) === focusTabId) sessionView.clearInspectCall()
    const closed = closeTabInTree(splitTreeRef.current, id, focusedLeafIdRef.current)
    commitTree(closed.tree, closed.focusedLeafId)
    tabHandlersRef.current.delete(id)
    queueMicrotask(() => {
      window.dispatchEvent(new CustomEvent('biu:inspector-pane-closed', { detail: id }))
      window.dispatchEvent(new CustomEvent('biu:workbench-pane-closed', { detail: id }))
    })
  }

  const togglePinTab = useCallback(
    (leafId: string, tabId: string) => {
      let baseTree = splitTreeRef.current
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
      const nextPinned = pinnedRef.current.includes(tabId)
        ? pinnedRef.current.filter((id) => id !== tabId)
        : [...pinnedRef.current, tabId]
      commitTree(baseTree, leaf.id, { pinned: nextPinned })
    },
    [commitTree],
  )

  const duplicateTabInLeaf = useCallback(
    (leafId: string, tabId: string) => {
      let baseTree = splitTreeRef.current
      const leaf = findLeaf(baseTree, leafId) ?? listLeaves(baseTree)[0]!
      if (leaf.opened.length === 0) {
        baseTree = updateLeaf(baseTree, leaf.id, (cur) => ({
          ...cur,
          opened: [tabId],
          activeTab: tabId,
        }))
      }
      const cloneId = cloneTabForSplit(tabId)
      const nextTree = updateLeaf(baseTree, leaf.id, (cur) => {
        const idx = cur.opened.indexOf(tabId)
        const nextOpened = [...cur.opened]
        nextOpened.splice(idx >= 0 ? idx + 1 : nextOpened.length, 0, cloneId)
        return { ...cur, opened: nextOpened, activeTab: cloneId }
      })
      commitTree(nextTree, leaf.id)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commitTree, displayTabs],
  )

  const closeOtherTabsInLeaf = useCallback(
    (leafId: string, keepTabId: string) => {
      const leaf = findLeaf(splitTreeRef.current, leafId)
      if (!leaf) return
      const pinnedSetCur = new Set(pinnedRef.current)
      const removed = leaf.opened.filter((id) => id !== keepTabId && !pinnedSetCur.has(id))
      if (!removed.length) return
      let nextTree = splitTreeRef.current
      let nextFocus = focusedLeafIdRef.current
      for (const id of removed) {
        const res = closeTabInTree(nextTree, id, nextFocus)
        nextTree = res.tree
        nextFocus = res.focusedLeafId
      }
      commitTree(nextTree, leaf.id)
      for (const id of removed) {
        if (slotTabId(id) === focusTabId) sessionView.clearInspectCall()
        tabHandlersRef.current.delete(id)
        queueMicrotask(() => {
          window.dispatchEvent(new CustomEvent('biu:inspector-pane-closed', { detail: id }))
        })
      }
    },
    [commitTree, focusTabId, sessionView],
  )

  const closeTabsToRightInLeaf = useCallback(
    (leafId: string, pivotTabId: string) => {
      const leaf = findLeaf(splitTreeRef.current, leafId)
      if (!leaf) return
      const idx = leaf.opened.indexOf(pivotTabId)
      if (idx < 0) return
      const pinnedSetCur = new Set(pinnedRef.current)
      const removed = leaf.opened.slice(idx + 1).filter((id) => !pinnedSetCur.has(id))
      if (!removed.length) return
      let nextTree = splitTreeRef.current
      let nextFocus = focusedLeafIdRef.current
      for (const id of removed) {
        const res = closeTabInTree(nextTree, id, nextFocus)
        nextTree = res.tree
        nextFocus = res.focusedLeafId
      }
      commitTree(nextTree, leaf.id)
      for (const id of removed) {
        if (slotTabId(id) === focusTabId) sessionView.clearInspectCall()
        tabHandlersRef.current.delete(id)
        queueMicrotask(() => {
          window.dispatchEvent(new CustomEvent('biu:inspector-pane-closed', { detail: id }))
        })
      }
    },
    [commitTree, focusTabId, sessionView],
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
      const leaves = listLeaves(splitTreeRef.current)
      let nextTree: SplitNode
      let nextFocus = focusedLeafIdRef.current
      if (leaves.length === 1) {
        const only = leaves[0]!
        nextTree = updateLeaf(splitTreeRef.current, only.id, (cur) => ({
          ...cur,
          opened: ordered.opened,
          activeTab: ordered.opened.includes(targetTab) ? targetTab : ordered.opened[0] || '',
        }))
        nextFocus = only.id
      } else {
        const synced = normalizeSplitTree(splitTreeRef.current, ordered.opened, targetTab)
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
      const detail = (event as CustomEvent<{ workbenchId?: string; paneId?: string; direction?: SplitDirection }>).detail
      if (!detail?.paneId || !detail.direction) return
      if (detail.workbenchId && inspectorModeRef.current === 'independent' && detail.workbenchId !== activeWorkbenchIdRef.current) return
      const owner = findLeafByTab(splitTreeRef.current, detail.paneId) ?? listLeaves(splitTreeRef.current)[0]!
      splitLeafDuplicate(owner.id, detail.direction, detail.paneId)
    }
    window.addEventListener('biu:inspector-pin-toggle', onWorkbenchSync)
    window.addEventListener('biu:inspector-workbench-sync', onWorkbenchSync)
    window.addEventListener('biu:inspector-split-tab', onSplitTab)
    return () => {
      window.removeEventListener('biu:inspector-pin-toggle', onWorkbenchSync)
      window.removeEventListener('biu:inspector-workbench-sync', onWorkbenchSync)
      window.removeEventListener('biu:inspector-split-tab', onSplitTab)
    }
  }, [commitTree, splitLeafDuplicate])

  const closeSplitLeaf = useCallback(
    (leafId: string) => {
      const result = closeLeafInTree(splitTreeRef.current, leafId, focusedLeafIdRef.current)
      commitTree(result.tree, result.focusedLeafId)
      for (const id of result.removedTabs) {
        tabHandlersRef.current.delete(id)
        queueMicrotask(() => {
          window.dispatchEvent(new CustomEvent('biu:inspector-pane-closed', { detail: id }))
        })
      }
    },
    [commitTree],
  )

  const collapseSplits = useCallback(() => {
    const merged = collapseToSingleLeaf(splitTreeRef.current, focusedLeafIdRef.current)
    commitTree(merged.tree, merged.focusedLeafId)
  }, [commitTree])

  const handleSplitRatioChange = useCallback(
    (branchId: string, ratio: number) => {
      const nextTree = setSplitRatio(splitTreeRef.current, branchId, ratio)
      if (nextTree === splitTreeRef.current) return
      splitTreeRef.current = nextTree
      setSplitTreeState(nextTree)
      writeStoredSplitTree(contextKeyRef.current, nextTree)
    },
    [],
  )

  const handleSplitResizeStart = useCallback(() => {
    splitStageRef.current?.classList.add('is-split-resizing')
  }, [])

  const handleSplitRatioLive = useCallback((branchId: string, ratio: number) => {
    const nextTree = setSplitRatio(splitTreeRef.current, branchId, ratio)
    if (nextTree === splitTreeRef.current) return
    splitTreeRef.current = nextTree
    paintLiveSplitLayout(splitStageRef.current, nextTree)
  }, [])

  const handleSplitResizeEnd = useCallback((branchId?: string, ratio?: number) => {
    splitStageRef.current?.classList.remove('is-split-resizing')
    let nextTree = splitTreeRef.current
    if (branchId && typeof ratio === 'number' && Number.isFinite(ratio)) {
      nextTree = setSplitRatio(nextTree, branchId, ratio)
      splitTreeRef.current = nextTree
    }
    setSplitTreeState(nextTree)
    writeStoredSplitTree(contextKeyRef.current, nextTree)
    window.dispatchEvent(new Event('biu:split-resize-end'))
  }, [])

  tabActionsRef.current.setTab = setTab
  tabActionsRef.current.close = closeOpenedTab

  // 快捷键：Cmd+\ 向右拆分，Cmd+Shift+\ 向下拆分
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return
      if (event.key !== '\\' && event.key !== '|') return
      event.preventDefault()
      splitLeafDuplicate(focusedLeafIdRef.current, event.shiftKey ? 'column' : 'row')
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, splitLeafDuplicate])

  const draggingTabIdRef = useRef<string | null>(null)
  const dropIndicatorRef = useRef<{ leafId: string; id: string; position: 'before' | 'after' } | null>(null)
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null)
  const [dropIndicator, setDropIndicator] = useState<{ leafId: string; id: string; position: 'before' | 'after' } | null>(null)
  const [stageDropTarget, setStageDropTarget] = useState<{ leafId: string; zone: PaneDropZone } | null>(null)
  const [tabContextMenu, setTabContextMenu] = useState<TabContextMenuState | null>(null)

  const clearTabDrag = () => {
    draggingTabIdRef.current = null
    dropIndicatorRef.current = null
    setDraggingTabId(null)
    setDropIndicator(null)
    setStageDropTarget(null)
  }

  const resolveTabDropPosition = (
    event: { clientX: number; currentTarget: HTMLElement },
  ): 'before' | 'after' => {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width > 0 && event.clientX < rect.left + rect.width / 2) return 'before'
    return 'after'
  }

  const extractDragTabId = (event: { dataTransfer?: DataTransfer | null }) =>
    draggingTabIdRef.current ||
    (() => {
      try {
        return event.dataTransfer?.getData('text/plain') || ''
      } catch {
        return ''
      }
    })()

  const handleTabDrop = (sourceId: string, targetLeafId: string, targetId: string, position: 'before' | 'after') => {
    clearTabDrag()
    if (!sourceId || !targetId || sourceId === targetId) return
    const sourceOwner = findLeafByTab(splitTreeRef.current, sourceId)
    const srcPinned = pinnedRef.current.includes(sourceId)
    const tgtPinned = pinnedRef.current.includes(targetId)
    if (sourceOwner?.id === targetLeafId && srcPinned !== tgtPinned) return
    const moved = moveTabToLeaf(splitTreeRef.current, sourceId, targetLeafId, targetId, position)
    commitTree(moved.tree, moved.focusedLeafId)
  }

  const handleStageDrop = (sourceId: string, targetLeafId: string, zone: PaneDropZone) => {
    clearTabDrag()
    if (!sourceId) return
    if (zone === 'center') {
      const moved = moveTabToLeaf(splitTreeRef.current, sourceId, targetLeafId)
      commitTree(moved.tree, moved.focusedLeafId)
      return
    }
    const split = moveTabToSplitEdge(splitTreeRef.current, sourceId, targetLeafId, zone)
    commitTree(split.tree, split.focusedLeafId)
  }

  const splitActive = isSplitTree(splitTree)
  const splitLayout = useMemo(() => computeSplitLayout(splitTree), [splitTree])
  const leafCount = splitLayout.leaves.length
  const splitStageRef = useRef<HTMLDivElement>(null)

  const pinnedSet = useMemo(() => new Set(pinned), [pinned])

  const renderLeafTabs = (leaf: SplitLeafNode, attachRef: boolean) => {
    const orderedLeafIds = orderOpenedTabsWithPinned(leaf.opened, pinned).opened
    const leafTabs = orderedLeafIds.flatMap((id) => {
      const item = headerTabById.get(id)
      return item ? [item] : []
    })
    let lastPinnedIndex = -1
    leafTabs.forEach((item, idx) => {
      if (pinnedSet.has(item.id)) lastPinnedIndex = idx
    })
    const openMenuForTab = (event: React.MouseEvent, targetTabId: string, repeatable: boolean) => {
      event.preventDefault()
      event.stopPropagation()
      const targetPinned = pinnedSet.has(targetTabId)
      const targetIdx = orderedLeafIds.indexOf(targetTabId)
      const canCloseOthers = orderedLeafIds.some((id) => id !== targetTabId && !pinnedSet.has(id))
      const canCloseRight =
        targetIdx >= 0 && orderedLeafIds.slice(targetIdx + 1).some((id) => !pinnedSet.has(id))
      setTabContextMenu({
        x: event.clientX,
        y: event.clientY,
        leafId: leaf.id,
        tabId: targetTabId,
        canMoveSplit: leaf.opened.length >= 2,
        isSplit: splitActive,
        isPinned: targetPinned,
        canDuplicate:
          repeatable ||
          slotTabId(targetTabId) === INSPECTOR_CATALOG_TAB_ID ||
          slotTabId(targetTabId).startsWith('database:'),
        canCloseTab: !targetPinned && orderedLeafIds.includes(targetTabId),
        canCloseOthers,
        canCloseRight,
      })
    }
    return (
      <div
        className={`inspector-tabs${workbenchSwitchTick > 0 ? ' is-workbench-switching' : ''}`}
        ref={attachRef ? tabsRef : undefined}
        role="tablist"
        aria-label="工作台分区"
        onDragOver={(event) => {
          const sourceId = draggingTabIdRef.current
          if (!sourceId) return
          event.preventDefault()
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        }}
        onDrop={(event) => {
          if (event.target !== event.currentTarget) return
          event.preventDefault()
          const sourceId = extractDragTabId(event)
          if (!sourceId) return
          clearTabDrag()
          const moved = moveTabToLeaf(splitTreeRef.current, sourceId, leaf.id)
          commitTree(moved.tree, moved.focusedLeafId)
        }}
      >
        {leafTabs.length === 0 ? (() => {
          const catalogCaption = captionRev >= 0 ? getInspectorCaption(INSPECTOR_CATALOG_TAB_ID) : undefined
          const catalogLabel = catalogCaption?.label || '数据目录'
          const isCatalogPinned = pinnedSet.has(INSPECTOR_CATALOG_TAB_ID)
          return (
            <div
              role="tab"
              aria-selected="true"
              aria-label={isCatalogPinned ? catalogLabel : undefined}
              className={`inspector-tab is-active${isCatalogPinned ? ' is-pinned' : ''}`}
              title={catalogLabel}
              data-testid={`inspector-tab-${INSPECTOR_CATALOG_TAB_ID}`}
              data-pinned={isCatalogPinned ? 'true' : undefined}
              onContextMenu={(event) => openMenuForTab(event, INSPECTOR_CATALOG_TAB_ID, true)}
            >
              <button
                type="button"
                className="inspector-tab-main"
                onClick={() => setTabInLeaf(leaf.id, '')}
              >
                <span className="inspector-tab-indicator" aria-hidden />
                {catalogCaption?.emoji ? (
                  <RecordIconView value={catalogCaption.emoji} className="fsdb-record-emoji" />
                ) : (
                  <Squares2X2Icon {...chromeIcon} />
                )}
                {isCatalogPinned ? null : <span className="inspector-tab-label">{catalogLabel}</span>}
              </button>
            </div>
          )
        })() : null}
        {leafTabs.map((item, idx) => {
          const active = leaf.activeTab === item.id
          const isPinned = pinnedSet.has(item.id)
          const showPinDivider = isPinned && idx === lastPinnedIndex && lastPinnedIndex < leafTabs.length - 1
          const Tab = item.Tab
          const itemCaption =
            captionRev >= 0 ? (getInspectorCaption(item.id) ?? getInspectorCaption(slotTabId(item.id))) : undefined
          const itemLabel = itemCaption?.label || item.label
          const isDragging = draggingTabId === item.id
          const dropPos =
            dropIndicator?.leafId === leaf.id && dropIndicator?.id === item.id ? dropIndicator.position : null
          const slotClass = `inspector-tab-drag-slot${isPinned ? ' is-pinned' : ''}${isDragging ? ' is-dragging' : ''}${
            dropPos === 'before' ? ' is-drop-before' : dropPos === 'after' ? ' is-drop-after' : ''
          }`
          const openContextMenu = (event: React.MouseEvent) => openMenuForTab(event, item.id, Boolean(item.repeatable))
          const content = Tab ? (
            (() => {
              const raw = (item.entry?.props?.() ?? {}) as Record<string, unknown>
              const handlers = getTabHandlers(item.id)
              return (
                <Tab
                  {...inspectorViewProps(raw)}
                  active={active}
                  pinned={isPinned}
                  onActivate={handlers.onActivate}
                  onClose={isPinned ? undefined : handlers.onClose}
                  paneId={item.id}
                />
              )
            })()
          ) : (
            <div
              role="tab"
              aria-selected={active}
              aria-label={isPinned ? itemLabel : undefined}
              title={itemLabel}
              className={`inspector-tab${active ? ' is-active' : ''}${isPinned ? ' is-pinned' : ''}`}
              data-testid={`inspector-tab-${item.id}`}
              data-pinned={isPinned ? 'true' : undefined}
            >
              <button
                type="button"
                className="inspector-tab-main"
                onClick={() => setTabInLeaf(leaf.id, item.id)}
              >
                <span className="inspector-tab-indicator" aria-hidden />
                {itemCaption?.emoji ? (
                  <RecordIconView value={itemCaption.emoji} className="fsdb-record-emoji" />
                ) : item.Icon ? (
                  <item.Icon {...chromeIcon} />
                ) : (
                  <Squares2X2Icon {...chromeIcon} />
                )}
                {isPinned ? null : <span className="inspector-tab-label">{itemLabel}</span>}
              </button>
              {isPinned ? null : (
                <span className="inspector-crumb-actions">
                  <button
                    type="button"
                    className="inspector-crumb-close"
                    title="关闭"
                    aria-label="关闭此栏"
                    data-testid={`inspector-tab-close-${item.id}`}
                    onClick={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      closeOpenedTab(item.id)
                    }}
                  >
                    <XMarkIcon {...chromeIcon} />
                  </button>
                </span>
              )}
            </div>
          )
          return (
            <div key={item.id} className="contents">
              <div
                className={slotClass}
                draggable
                data-testid={`inspector-tab-slot-${item.id}`}
                onContextMenu={openContextMenu}
                onMouseDown={(event) => {
                  if (event.button === 1) event.preventDefault()
                }}
                onAuxClick={(event) => {
                  if (event.button === 1 && !isPinned) {
                    event.preventDefault()
                    event.stopPropagation()
                    closeOpenedTab(item.id)
                  }
                }}
                onDragStart={(event) => {
                  draggingTabIdRef.current = item.id
                  setDraggingTabId(item.id)
                  try {
                    event.dataTransfer?.setData('text/plain', item.id)
                    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
                  } catch {
                    // ignore in synthetic test environments
                  }
                }}
                onDragOver={(event) => {
                  const sourceId = draggingTabIdRef.current
                  if (!sourceId || sourceId === item.id) return
                  const sourceOwner = findLeafByTab(splitTreeRef.current, sourceId)
                  if (sourceOwner?.id === leaf.id && pinnedSet.has(sourceId) !== isPinned) return
                  event.preventDefault()
                  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
                  const position = resolveTabDropPosition(event)
                  const nextIndicator = { leafId: leaf.id, id: item.id, position }
                  dropIndicatorRef.current = nextIndicator
                  setDropIndicator((prev) =>
                    prev?.leafId === leaf.id && prev?.id === item.id && prev.position === position ? prev : nextIndicator,
                  )
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    if (dropIndicatorRef.current?.id === item.id && dropIndicatorRef.current?.leafId === leaf.id) {
                      dropIndicatorRef.current = null
                    }
                    setDropIndicator((prev) => (prev?.id === item.id && prev?.leafId === leaf.id ? null : prev))
                  }
                }}
                onDrop={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  const sourceId = extractDragTabId(event)
                  const indicator = dropIndicatorRef.current
                  const position =
                    indicator?.leafId === leaf.id && indicator?.id === item.id
                      ? indicator.position
                      : resolveTabDropPosition(event)
                  handleTabDrop(sourceId, leaf.id, item.id, position)
                }}
                onDragEnd={clearTabDrag}
              >
                {content}
              </div>
              {showPinDivider ? <span className="inspector-tabs-pin-sep" aria-hidden /> : null}
            </div>
          )
        })}
        <button
          type="button"
          className="chat-view-header-expand inspector-tab-add shrink-0"
          title="新建数据目录"
          aria-label="新建数据目录"
          data-testid={attachRef ? 'inspector-add' : `inspector-pane-add-${leaf.id}`}
          onClick={() => addCatalogTab(leaf.id)}
        >
          <PlusIcon {...chromeIcon} />
        </button>
      </div>
    )
  }

  const renderLeafStage = (leaf: SplitLeafNode, isSingle: boolean) => {
    const leafTabs = leaf.opened.flatMap((id) => {
      const item = headerTabById.get(id)
      return item ? [item] : []
    })
    const leafExtraActive = leafTabs.find(
      (item) => item.id === leaf.activeTab && slotTabId(item.id) !== INSPECTOR_CATALOG_TAB_ID,
    )
    const dropZone = stageDropTarget?.leafId === leaf.id ? stageDropTarget.zone : null

    return (
      <div
        className={`inspector-split-leaf-stage${isSingle ? ' is-single' : ''}`}
        data-testid={isSingle ? undefined : `inspector-leaf-stage-${leaf.id}`}
        onDragOver={(event) => {
          const sourceId = draggingTabIdRef.current
          if (!sourceId) return
          event.preventDefault()
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
          const rect = event.currentTarget.getBoundingClientRect()
          const zone = resolvePaneDropZone(event.clientX, event.clientY, rect)
          // 同一分栏仅有一张标签页时，不允许拆出空栏，不显示边缘热区
          const sourceLeaf = findLeafByTab(splitTreeRef.current, sourceId)
          if (sourceLeaf?.id === leaf.id && sourceLeaf.opened.length <= 1) {
            setStageDropTarget((prev) => (prev?.leafId === leaf.id ? null : prev))
            return
          }
          setStageDropTarget((prev) => (prev?.leafId === leaf.id && prev.zone === zone ? prev : { leafId: leaf.id, zone }))
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setStageDropTarget((prev) => (prev?.leafId === leaf.id ? null : prev))
          }
        }}
        onDrop={(event) => {
          const sourceId = extractDragTabId(event)
          if (!sourceId) return
          event.preventDefault()
          event.stopPropagation()
          const rect = event.currentTarget.getBoundingClientRect()
          const zone = stageDropTarget?.leafId === leaf.id
            ? stageDropTarget.zone
            : resolvePaneDropZone(event.clientX, event.clientY, rect)
          handleStageDrop(sourceId, leaf.id, zone)
        }}
      >
        {leafTabs.map((item) => (
          item.entry?.Component && mountedSet.has(item.id)
            ? (
              <InspectorStagePane
                key={item.id}
                paneId={item.id}
                active={open && item.id === leaf.activeTab}
                component={item.entry.Component}
                paintRef={paintPaneRef}
              />
            )
            : null
        ))}
        <div
          className={`inspector-stage-pane inspector-empty${leafExtraActive ? '' : ' is-active'}`}
          data-testid={isSingle || leaf.id === focusedLeaf.id ? 'inspector-catalog' : `inspector-catalog-${leaf.id}`}
          aria-hidden={Boolean(leafExtraActive)}
          inert={leafExtraActive ? true : undefined}
        >
          {!leafExtraActive && homeOffers.length ? (
            <InspectorHomeCatalog
              items={homeCatalogItems}
              onPick={(id, opts) => {
                const hit = homeOffers.find((item) => item.id === id)
                if (hit) pickOffer(hit, opts, leaf.id)
              }}
              fallback={
                <div className="inspector-empty-table-wrap">
                  <table className="inspector-empty-table" aria-label="数据目录">
                    <thead>
                      <tr>
                        <th scope="col">数据项</th>
                        <th scope="col">分类</th>
                        <th scope="col">作用与说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      {homeOffers.map((item) => {
                        const meta = inspectorCollectionMeta(item.id, item.label, item.description)
                        return (
                          <tr
                            key={item.id}
                            className="inspector-empty-row"
                            onClick={() => pickOffer(item, undefined, leaf.id)}
                            data-testid={`inspector-empty-${item.id}`}
                          >
                            <td className="inspector-empty-name">
                              <span className="inspector-empty-name-in">
                                {item.Icon ? <item.Icon {...chromeIcon} /> : <Squares2X2Icon {...chromeIcon} />}
                                <span>{item.label}</span>
                              </span>
                            </td>
                            <td className="inspector-empty-group">{meta.group}</td>
                            <td className="inspector-empty-desc">{meta.description}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              }
            />
          ) : null}
        </div>
        <WorkbenchDropOverlay zone={dropZone} />
      </div>
    )
  }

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
  const expandChatControl = chatCollapsed && onExpandChat ? (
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
            return (
              <section
                key={leaf.id}
                data-leaf-id={leaf.id}
                className={`inspector-split-leaf is-flat${splitActive ? '' : ' is-single'}${isFocused ? ' is-focused' : ''}`}
                data-testid={splitActive ? `inspector-split-leaf-${leaf.id}` : undefined}
                data-focused={splitActive ? (isFocused ? 'true' : 'false') : undefined}
                style={splitActive ? {
                  left: `${(rect.left * 100).toFixed(4)}%`,
                  top: `${(rect.top * 100).toFixed(4)}%`,
                  width: `${(rect.width * 100).toFixed(4)}%`,
                  height: `${(rect.height * 100).toFixed(4)}%`,
                } : undefined}
                onPointerDown={splitActive ? () => focusLeaf(leaf.id) : undefined}
              >
                {!splitActive ? (
                  <div className="app-side-bar-head" data-biu-ignore>
                    {topLeftControls}
                    {renderLeafTabs(leaf, true)}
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
                    {renderLeafTabs(leaf, isFocused)}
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
                {renderLeafStage(leaf, !splitActive)}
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
          onClose={() => setTabContextMenu(null)}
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

export const Workbench = SessionInspector
