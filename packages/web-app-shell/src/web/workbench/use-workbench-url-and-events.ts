import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  buildDbPathFromWorkbenchContent,
  type SessionViewService,
  type WorkbenchContentRoute,
} from '@biu/web-session-view'
import { emitAppEvent, onAppEvent, onAppEvents } from '@biu/web-client/app-events'
import { stashPendingObservabilityTarget } from '@biu/web-diagnostics/target'
import { inspectorTabDetailFromEvent } from '../chat-overlay.ts'
import {
  getInspectorDbPath,
  isInspectorPaneAbandoned,
  restoreInspectorDbPaths,
  snapshotInspectorDbPaths,
} from '../data-bridge.ts'
import { getInspectorCaption } from '../inspector-captions.ts'
import { nextRepeatableTabId, resolveInspectorTab, slotTabId } from '../inspector-panels.ts'
import {
  WORKBENCH_CATALOG_TAB_ID,
  WORKBENCH_DIRECTORY_TAB_ID,
  type WorkbenchCommitMeta,
  type WorkbenchCommitSnapshot,
  type WorkbenchLayoutStore,
} from '../workbench-layout-store.ts'
import {
  allOpenedTabs,
  findLeaf,
  findLeafByTab,
  listLeaves,
  setLeafActiveTab,
  type SplitNode,
} from '../workbench-split-tree.ts'
import type { WorkbenchTabMeta } from '../workbench-stage-pane.tsx'
import {
  selectCustomWorkbench,
  setWorkbenchMode,
  type InspectorFollowMode,
} from '../workbench-store.ts'
import {
  WORKBENCH_DIRECTORY_COLLECTION,
  WORKBENCH_HOME_COLLECTION,
  resolveUrlToWorkbenchIntent,
  resolveWorkbenchTabContent,
  resolveWorkbenchToUrlAction,
} from '../workbench-url-sync.ts'
import type { WorkbenchSharedRefs } from './types.ts'

export interface UseWorkbenchUrlAndEventsParams {
  open: boolean
  inspectorMode: InspectorFollowMode
  activeWorkbenchId: string
  agentId: string | null
  tab: string
  opened: string[]
  splitTree: SplitNode
  dbPathRev: number
  layoutStore: WorkbenchLayoutStore
  refs: WorkbenchSharedRefs
  tabsRef: RefObject<HTMLDivElement | null>
  extraTabs: WorkbenchTabMeta[]
  allowedTabs: string[]
  allowedTabsKey: string
  focusTabId: string | undefined
  focusCallId: string | null | undefined
  collections?: Array<{ path: string }>
  locationPathname?: string
  locationSearch?: string
  primaryChatPathname?: string | null
  onNavigate?: (to: string, opts?: { replace?: boolean }) => void
  sessionView: SessionViewService
  handleCommit: (snapshot: WorkbenchCommitSnapshot, meta: WorkbenchCommitMeta) => void
}

export function useWorkbenchUrlAndEvents({
  open,
  inspectorMode,
  activeWorkbenchId,
  agentId,
  tab,
  opened,
  splitTree,
  dbPathRev,
  layoutStore,
  refs,
  tabsRef,
  extraTabs,
  allowedTabs,
  allowedTabsKey,
  focusTabId,
  focusCallId,
  collections,
  locationPathname,
  locationSearch,
  primaryChatPathname,
  onNavigate,
  sessionView,
  handleCommit,
}: UseWorkbenchUrlAndEventsParams) {
  const {
    inspectorModeRef,
    activeWorkbenchIdRef,
    tabRef,
    openedRef,
    workbenchesRef,
    agentIdRef,
    hydratingRef,
    urlHydratingRef,
    pendingUrlContentRef,
    openContentInFocusedLeafRef,
  } = refs

  // ── URL ↔ 工作台单向状态机同步 ──
  const lastSyncedUrlRef = useRef<string | null>(null)
  const didInitUrlRef = useRef(false)
  const lastWorkbenchKeyRef = useRef('')
  const openRef = useRef(open)
  useLayoutEffect(() => {
    openRef.current = open
  }, [open])
  const [urlHydrateTick, setUrlHydrateTick] = useState(0)
  const knownCollections = useMemo(
    () => (collections ? collections.map((item) => item.path) : undefined),
    [collections],
  )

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
  }, [openContentInFocusedLeaf, openContentInFocusedLeafRef])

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
      knownCollections,
      currentAgentId: agentIdRef.current,
      activeTabId: tabRef.current,
    })
    didInitUrlRef.current = true
    if (intent.syncedPath) lastSyncedUrlRef.current = intent.syncedPath
    if (intent.openWorkbench && !openRef.current) {
      queueMicrotask(() => {
        if (!openRef.current) emitAppEvent('biu:workbench-open')
      })
    }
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
        setUrlHydrateTick((n) => n + 1)
      })
    }
  }, [
    activeWorkbenchIdRef,
    inspectorModeRef,
    knownCollections,
    locationPathname,
    openContentInFocusedLeaf,
    openDirectoryInFocusedLeaf,
    pendingUrlContentRef,
    resetFocusedLeafToCatalog,
    agentIdRef,
    tabRef,
    urlHydratingRef,
    workbenchesRef,
  ])

  useEffect(() => {
    if (!onNavigate) return
    const action = resolveWorkbenchToUrlAction({
      open,
      hydrating: hydratingRef.current,
      urlHydrating: urlHydratingRef.current,
      hasPendingUrlContent: Boolean(pendingUrlContentRef.current),
      locationPathname,
      locationSearch,
      primaryChatPathname,
      knownCollections,
      inspectorMode,
      activeWorkbenchId,
      agentId,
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
    startTransition(() => {
      onNavigate(action.url, { replace: action.replace })
    })
  }, [
    activeWorkbenchId,
    agentId,
    dbPathRev,
    hydratingRef,
    inspectorMode,
    knownCollections,
    locationPathname,
    locationSearch,
    onNavigate,
    open,
    pendingUrlContentRef,
    primaryChatPathname,
    resolveTabWorkbenchContent,
    tab,
    urlHydrateTick,
    urlHydratingRef,
  ])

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
  }, [agentId, focusCallId, focusTabId, allowedTabs, allowedTabsKey, opened, collections, layoutStore])

  useEffect(() => {
    const onTab = (event: Event) => {
      const detail = inspectorTabDetailFromEvent(event)
      if (!detail) return
      const { tabId: next, split, ratio, focus, pin, sourcePaneId } = detail
      const allowed = allowedTabs.includes(next) || allowedTabs.includes(slotTabId(next))
      if (!allowed || isInspectorPaneAbandoned(next)) return
      const cur = layoutStore.getState()
      const sourceLeafId =
        (sourcePaneId ? findLeafByTab(cur.splitTree, sourcePaneId)?.id : undefined) ?? cur.focusedLeafId
      cur.openOrActivateTab(sourceLeafId, next, split, WORKBENCH_CATALOG_TAB_ID, {
        preserveEmptyHome: true,
        ...(ratio !== undefined ? { ratio } : {}),
        ...(focus !== undefined ? { focus } : {}),
        ...(pin !== undefined ? { pin } : {}),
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
  }, [handleCommit, layoutStore, openedRef])

  useEffect(() => {
    if (!open) {
      sessionView.releaseTrajectory()
      return
    }
    const activeTabs = new Set(listLeaves(splitTree).map((leaf) => leaf.activeTab))
    const needsTrajectory = extraTabs.some((item) => item.ensureTrajectory && activeTabs.has(item.id))
    if (needsTrajectory) void sessionView.ensureTrajectory()
    else sessionView.releaseTrajectory()
  }, [open, splitTree, agentId, sessionView, extraTabs])

  useEffect(() => {
    const container = tabsRef.current
    if (!container || container.scrollWidth <= container.clientWidth + 1) return
    const activeTab = container.querySelector<HTMLElement>(
      '.inspector-tab.is-active, .inspector-crumb-tab.is-active',
    )
    if (!activeTab) return
    const left = activeTab.offsetLeft
    const right = left + activeTab.offsetWidth
    if (left >= container.scrollLeft && right <= container.scrollLeft + container.clientWidth) return
    activeTab.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [tab, tabsRef])

  // Bidirectional Agent ↔ Terminal view binding (Agent → Terminal direction):
  // When switching the active Agent while viewing a terminal tab, automatically focus that Agent's
  // open bound terminal tab if one exists in the workbench (never stealing focus from docs/home).
  const prevBoundAgentIdRef = useRef<string | null>(agentId)
  useEffect(() => {
    const prevAgentId = prevBoundAgentIdRef.current
    prevBoundAgentIdRef.current = agentId
    if (!open || !agentId || !prevAgentId || prevAgentId === agentId) return
    const curState = layoutStore.getState()
    const focused = findLeaf(curState.splitTree, curState.focusedLeafId) ?? listLeaves(curState.splitTree)[0]
    if (!focused || slotTabId(focused.activeTab) !== 'terminal') return
    if (getInspectorCaption(focused.activeTab)?.agentId === agentId) return
    const matchingTabId = allOpenedTabs(curState.splitTree).find(
      (id) => slotTabId(id) === 'terminal' && getInspectorCaption(id)?.agentId === agentId,
    )
    if (!matchingTabId) return
    const targetLeaf = findLeafByTab(curState.splitTree, matchingTabId)
    if (!targetLeaf || targetLeaf.activeTab === matchingTabId) return
    curState.setTabInLeaf(targetLeaf.id, matchingTabId)
  }, [agentId, layoutStore, open])
}
