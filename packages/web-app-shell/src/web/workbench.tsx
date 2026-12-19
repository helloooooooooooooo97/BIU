import { memo, useMemo, useRef, useSyncExternalStore } from 'react'
import { useI18n } from '@biu/public-i18n/react'
import { emitAppEvent } from '@biu/web-client/app-events'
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
  readInspectorMode,
  useWorkbenchState,
  writeInspectorMode,
  type InspectorFollowMode,
} from './workbench-store.ts'
import { WorkbenchTabBar } from './workbench-tab-bar.tsx'
import { useWorkbenchSessionViewData } from './workbench/layout-hydration.ts'
import type { WorkbenchProps } from './workbench/types.ts'
import { useWorkbenchActions } from './workbench/use-workbench-actions.ts'
import { useWorkbenchDisplayState, useWorkbenchExtraTabs } from './workbench/use-workbench-catalog.ts'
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
  const {
    agentId,
    searchSessions,
    sessionBusy,
    sessionIdentity,
    sessionLabel,
    sessionProjectPath,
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

  const workbenchState = useWorkbenchState()
  const inspectorMode = workbenchState.mode
  const activeWorkbenchId = workbenchState.activeWorkbenchId
  const activeCustomWorkbench = workbenchState.workbenches.find((item) => item.id === activeWorkbenchId)

  const {
    layoutStore,
    splitTree,
    pinned,
    focusedLeaf,
    opened,
    tab,
    workbenchSwitchTick,
    dbPathRev,
    refs,
    handleCommit,
    focusLeaf,
    toggleInspectorMode,
  } = useWorkbenchPersistence({
    inspectorMode,
    activeWorkbenchId,
    workbenches: workbenchState.workbenches,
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
  const terminalSupported = allowedTabs.includes('terminal')

  const topLeftControls = (
    <WorkbenchTopLeftControls
      leftHidden={leftHidden}
      onExpandSidebar={onExpandSidebar}
      inspectorMode={inspectorMode}
      agentId={agentId}
      sessionIdentity={sessionIdentity}
      sessionLabel={sessionLabel}
      sessionBusy={sessionBusy}
      activeCustomWorkbenchName={activeCustomWorkbench?.name}
      onToggleInspectorMode={toggleInspectorMode}
    />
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
                terminalSupported={terminalSupported}
                onOpenTerminal={() => emitAppEvent('biu:open-terminal-tab', { mode: 'shell', cwd: sessionProjectPath })}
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
                <WorkbenchLeafHeader
                  leaf={leaf}
                  activeTab={tab}
                  splitActive={splitActive}
                  isTopEdge={isTopEdge}
                  showTopLeftControls={leaf.id === topLeftLeafId}
                  topLeftControls={topLeftControls}
                  tabBar={tabBar}
                  expandChatAction={expandChatAction}
                  closeWorkbenchAction={closeWorkbenchAction}
                  onSplitDuplicate={splitLeafDuplicate}
                  onCloseSplitLeaf={closeSplitLeaf}
                  onCollapseAll={() => layoutStore.getState().collapseSplits()}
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
          onTogglePin={(leafId, tabId) => layoutStore.getState().togglePinTab(leafId, tabId)}
          onRenameTab={(leafId, tabId) => layoutStore.getState().setRenamingTab({ leafId, tabId })}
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
