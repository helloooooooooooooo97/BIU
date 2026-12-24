import { memo, useCallback, useMemo, useRef, useSyncExternalStore } from 'react'
import { useI18n } from '@biu/public-i18n/react'
import './locales/index.ts'
import './workbench.css'
import { slotTabId } from './inspector-panels.ts'
import { getThemeVersion, subscribeTheme } from './theme.ts'
import { WORKBENCH_CATALOG_TAB_ID, WORKBENCH_DIRECTORY_TAB_ID } from './workbench-layout-store.ts'
import {
  collectTopEdgeLeafIds,
  computeSplitLayout,
  findTopLeftLeafId,
  isSplitTree,
  type SplitDirection,
} from './workbench-split-tree.ts'
import { WorkbenchSplitDividers } from './workbench-split-view.tsx'
import {
  WorkbenchLeafStage,
  WorkbenchStagePane,
  WorkbenchTabContextMenuHost,
} from './workbench-stage-pane.tsx'
import {
  INDEPENDENT_INSPECTOR_BIND_KEY,
  INSPECTOR_MODE_STORAGE_KEY,
  createCustomWorkbench,
  deleteCustomWorkbench,
  readInspectorMode,
  renameCustomWorkbench,
  saveCurrentAsWorkbench,
  selectCustomWorkbench,
  setWorkbenchMode,
  updateCustomWorkbench,
  useWorkbenchState,
  writeInspectorMode,
  type InspectorFollowMode,
} from './workbench-store.ts'
import type { WorkbenchKind } from '@biu/types/workbench'
import { useWorkbenchSessionViewData } from './workbench/layout-hydration.ts'
import type { WorkbenchProps } from './workbench/types.ts'
import { useWorkbenchActions } from './workbench/use-workbench-actions.ts'
import { useWorkbenchDisplayState, useWorkbenchExtraTabs } from './workbench/use-workbench-catalog.ts'
import { useWorkbenchLiveSync } from './workbench/use-workbench-live-sync.ts'
import { useWorkbenchPersistence } from './workbench/use-workbench-persistence.ts'
import { useWorkbenchUrlAndEvents } from './workbench/use-workbench-url-and-events.ts'
import { WorkbenchLeafHeader, WorkbenchTopLeftControls } from './workbench/workbench-top-controls.tsx'

export {
  INDEPENDENT_INSPECTOR_BIND_KEY,
  INSPECTOR_MODE_STORAGE_KEY,
  WORKBENCH_CATALOG_TAB_ID,
  WORKBENCH_DIRECTORY_TAB_ID,
  WorkbenchStagePane,
  readInspectorMode,
  writeInspectorMode,
  type InspectorFollowMode,
  type WorkbenchProps,
}

const handleSelectWorkbench = (id: string) => {
  selectCustomWorkbench(id)
}

const handleCreateWorkbench = (kind: WorkbenchKind, name?: string) => {
  createCustomWorkbench({ kind, name: name || kind, switchTo: true })
}

const handleRenameWorkbench = (id: string, name: string) => {
  renameCustomWorkbench(id, name)
}

const handleUpdateWorkbenchIcon = (id: string, icon: string | null) => {
  updateCustomWorkbench(id, { icon })
}

const handleDeleteWorkbench = (id: string) => {
  deleteCustomWorkbench(id)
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
  primaryChatPathname,
  onNavigate,
  cornerDock,
}: WorkbenchProps) {
  const { t, locale } = useI18n('shell')
  const {
    agentId,
    searchSessions,
    sessionBusy,
    sessionStatus,
    sessionIdentity,
    sessionLabel,
    focusCallId,
    inspectorReady,
    sessionInspector,
  } = useWorkbenchSessionViewData(sessionView, useSessionView)

  const { extraTabs, allowedTabs, allowedTabsKey, displayTabs, focusTabId } = useWorkbenchExtraTabs({
    slots,
    agentId,
    t,
    locale,
  })

  const { mode: inspectorMode, activeWorkbenchId, workbenches } = useWorkbenchState()
  const activeCustomWorkbench = workbenches.find((item) => item.id === activeWorkbenchId)

  const {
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
  } = useWorkbenchPersistence({
    inspectorMode,
    activeWorkbenchId,
    workbenches,
    agentId,
    inspectorReady,
    sessionInspector,
    sessionView,
    collections,
  })

  const tabsRef = useRef<HTMLDivElement>(null)

  useWorkbenchUrlAndEvents({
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
  })

  const themeVersion = useSyncExternalStore(subscribeTheme, getThemeVersion, () => 0)
  void themeVersion

  const { headerTabById, mountedSet, homeOffers, homeCatalogItems } = useWorkbenchDisplayState({
    open,
    splitTree,
    opened,
    displayTabs,
    layoutStore,
    t,
    locale,
  })

  const {
    splitStageRef,
    startResizeDrag,
    getTabHandlers,
    addCatalogTab,
    openDirectory,
    pickOffer,
    splitLeafDuplicate,
    closeOpenedTab,
    closeOtherTabsInLeaf,
    closeTabsToRightInLeaf,
    closeSplitLeaf,
    duplicateTabInLeaf,
    notifyClosedTabs,
    handleSplitRatioChange,
    handleSplitResizeStart,
    handleSplitRatioLive,
    handleSplitResizeEnd,
  } = useWorkbenchActions({
    open,
    width,
    onWidthChange,
    onWidthLive,
    splitTree,
    layoutStore,
    displayTabs,
    focusTabId,
    sessionView,
    pinnedRef: refs.pinnedRef,
    contextKeyRef: refs.contextKeyRef,
  })

  useWorkbenchLiveSync({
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
    onCloseTabs: (removed) => notifyClosedTabs(removed, true),
  })

  const splitActive = isSplitTree(splitTree)
  const splitLayout = useMemo(() => computeSplitLayout(splitTree), [splitTree])
  const leafCount = splitLayout.leaves.length
  const hasActivePluginTab = splitLayout.leaves.some(
    ({ leaf }) => leaf.activeTab.startsWith('plugin:') || slotTabId(leaf.activeTab) === 'observability',
  )
  const pinnedSet = useMemo(() => new Set(pinned), [pinned])
  const topLeftLeafId = splitActive ? findTopLeftLeafId(splitTree) : focusedLeaf.id
  const topEdgeLeafIds = splitActive ? collectTopEdgeLeafIds(splitTree) : null
  const closeWorkbenchAction = onCloseWorkbench ?? onCloseOverlay
  const expandChatAction = chatCollapsed && onExpandChat ? onExpandChat : undefined

  const handleSelectFollowMode = useCallback(() => {
    if (inspectorMode === 'independent') toggleInspectorMode()
    else setWorkbenchMode('follow')
  }, [inspectorMode, toggleInspectorMode])
  const handleSaveCurrentAsWorkbench = useCallback(
    (name: string) => {
      saveCurrentAsWorkbench({ name, bind: captureBind(), switchTo: true })
    },
    [captureBind],
  )

  const handleCollapseAll = useCallback(() => {
    layoutStore.getState().collapseSplits()
  }, [layoutStore])
  const handleTogglePin = useCallback(
    (leafId: string, tabId: string) => layoutStore.getState().togglePinTab(leafId, tabId),
    [layoutStore],
  )
  const handleRenameTab = useCallback(
    (leafId: string, tabId: string) => layoutStore.getState().setRenamingTab({ leafId, tabId }),
    [layoutStore],
  )
  const handleContextSplitDuplicate = useCallback(
    (leafId: string, tabId: string, direction: SplitDirection) => splitLeafDuplicate(leafId, direction, tabId),
    [splitLeafDuplicate],
  )
  const handleContextSplitMove = useCallback(
    (leafId: string, tabId: string, direction: SplitDirection) =>
      layoutStore.getState().splitLeafMove(leafId, tabId, direction),
    [layoutStore],
  )

  const activeTabAgent = useMemo(
    () =>
      agentId && sessionIdentity
        ? {
            id: agentId,
            identity: sessionIdentity,
            status: sessionStatus,
            busy: sessionBusy,
          }
        : null,
    [agentId, sessionBusy, sessionIdentity, sessionStatus],
  )

  const activeCustomWorkbenchName = activeCustomWorkbench?.name
  const topLeftControls = useMemo(
    () => (
      <WorkbenchTopLeftControls
        leftHidden={leftHidden}
        onExpandSidebar={onExpandSidebar}
        inspectorMode={inspectorMode}
        agentId={agentId}
        sessionIdentity={sessionIdentity}
        sessionLabel={sessionLabel}
        sessionStatus={sessionStatus}
        sessionBusy={sessionBusy}
        activeCustomWorkbenchName={activeCustomWorkbenchName}
        activeWorkbenchId={activeWorkbenchId}
        workbenches={workbenches}
        onToggleInspectorMode={toggleInspectorMode}
        onSelectFollowMode={handleSelectFollowMode}
        onSelectWorkbench={handleSelectWorkbench}
        onCreateWorkbench={handleCreateWorkbench}
        onSaveCurrentAsWorkbench={handleSaveCurrentAsWorkbench}
        onRenameWorkbench={handleRenameWorkbench}
        onUpdateWorkbenchIcon={handleUpdateWorkbenchIcon}
        onDeleteWorkbench={handleDeleteWorkbench}
      />
    ),
    [
      activeCustomWorkbenchName,
      activeWorkbenchId,
      agentId,
      handleSaveCurrentAsWorkbench,
      handleSelectFollowMode,
      inspectorMode,
      leftHidden,
      onExpandSidebar,
      sessionBusy,
      sessionIdentity,
      sessionLabel,
      sessionStatus,
      toggleInspectorMode,
      workbenches,
    ],
  )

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
            const showTopLeftControls = !splitActive || leaf.id === topLeftLeafId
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
                <WorkbenchLeafHeader
                  leaf={leaf}
                  activeTab={splitActive ? leaf.activeTab : tab}
                  splitActive={splitActive}
                  isTopEdge={isTopEdge}
                  showTopLeftControls={showTopLeftControls}
                  topLeftControls={showTopLeftControls ? topLeftControls : null}
                  tabBarProps={{
                    leaf,
                    layoutStore,
                    attachRef: !splitActive || isFocused,
                    tabsRef,
                    workbenchSwitchTick,
                    pinned,
                    pinnedSet,
                    splitActive,
                    headerTabById,
                    activeAgent: activeTabAgent,
                    getTabHandlers,
                    onCloseTab: closeOpenedTab,
                    onAddCatalogTab: addCatalogTab,
                  }}
                  expandChatAction={expandChatAction}
                  closeWorkbenchAction={closeWorkbenchAction}
                  onSplitDuplicate={splitLeafDuplicate}
                  onCloseSplitLeaf={closeSplitLeaf}
                  onCollapseAll={handleCollapseAll}
                />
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
          onTogglePin={handleTogglePin}
          onRenameTab={handleRenameTab}
          onDuplicateTab={duplicateTabInLeaf}
          onSplitDuplicate={handleContextSplitDuplicate}
          onSplitMove={handleContextSplitMove}
          onCloseTab={closeOpenedTab}
          onCloseOtherTabs={closeOtherTabsInLeaf}
          onCloseTabsToRight={closeTabsToRightInLeaf}
          onCloseLeaf={closeSplitLeaf}
          onCollapseAll={handleCollapseAll}
        />
        {hasActivePluginTab ? null : cornerDock}
      </aside>
    </>
  )
})
