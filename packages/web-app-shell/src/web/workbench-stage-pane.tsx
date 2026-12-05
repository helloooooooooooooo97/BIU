import { memo, useSyncExternalStore, type ComponentType, type DragEvent, type ReactNode } from 'react'
import { useStore } from 'zustand'
import {
  getInspectorPaneMenu,
  getInspectorPaneMenuVersion,
  subscribeInspectorPaneMenu,
} from './data-bridge.ts'
import { inspectorTabCollectionPath, inspectorViewProps, slotTabId } from './inspector-panels.ts'
import type { SessionHint } from './shell-search.tsx'
import { WorkbenchDirectoryView, WorkbenchHome } from './workbench-home.tsx'
import { WorkbenchNavRail } from './workbench-nav-rail.tsx'
import {
  WORKBENCH_CATALOG_TAB_ID,
  WORKBENCH_DIRECTORY_TAB_ID,
  canDropTabOnLeafEdge,
  extractDragTabId,
  type WorkbenchLayoutStore,
} from './workbench-layout-store.ts'
import { resolvePaneDropZone, type SplitDirection, type SplitLeafNode } from './workbench-split-tree.ts'
import { WorkbenchDropOverlay, WorkbenchTabContextMenu } from './workbench-split-view.tsx'

export interface WorkbenchTabMeta {
  entry: {
    id: string
    order: number
    Component?: ComponentType<any>
    props?: () => Record<string, unknown>
  } | null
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
}

export interface WorkbenchHomeCatalogItem {
  id: string
  label: string
  path: string
  group: string
  description: string
  icon?: string
}

function invokeLegacyPaintRef(
  paintRef: { current: (paneId: string, active?: boolean) => ReactNode },
  paneId: string,
  active: boolean,
): ReactNode {
  return paintRef.current(paneId, active)
}

export const WorkbenchStagePane = memo(function WorkbenchStagePane({
  paneId,
  active,
  component: PaneComponent,
  entryProps,
  renderSlot,
  paintRef,
}: {
  paneId: string
  active: boolean
  component?: ComponentType<any>
  entryProps?: () => Record<string, unknown>
  renderSlot?: (name: string) => ReactNode
  paintRef?: { current: (paneId: string, active?: boolean) => ReactNode }
}) {
  return (
    <div
      className={`inspector-stage-pane${active ? ' is-active' : ''}`}
      data-testid={`inspector-${paneId}`}
      aria-hidden={!active}
      inert={!active || undefined}
    >
      {paintRef ? (
        invokeLegacyPaintRef(paintRef, paneId, active)
      ) : PaneComponent ? (
        <PaneComponent
          {...inspectorViewProps((entryProps?.() ?? {}) as Record<string, unknown>)}
          paneId={paneId}
          active={active}
          renderSlot={renderSlot}
        />
      ) : null}
    </div>
  )
}, (prev, next) =>
  prev.paneId === next.paneId &&
  prev.active === next.active &&
  prev.component === next.component &&
  prev.entryProps === next.entryProps &&
  prev.renderSlot === next.renderSlot &&
  prev.paintRef === next.paintRef)

/** @deprecated 请优先使用 WorkbenchStagePane */
export const InspectorStagePane = WorkbenchStagePane

/**
 * 局部订阅面板扩展菜单版本号的轻量容器，避免菜单注册/更新触发整个 Workbench 重渲染。
 */
export const WorkbenchPaneMenuSlot = memo(function WorkbenchPaneMenuSlot({
  paneId,
  className,
  children,
}: {
  paneId: string
  className: string
  children: ReactNode
}) {
  const paneMenuRev = useSyncExternalStore(subscribeInspectorPaneMenu, getInspectorPaneMenuVersion, () => 0)
  return (
    <div className={className} data-pane-menu-rev={paneMenuRev}>
      {paneId && paneMenuRev >= 0 ? getInspectorPaneMenu(paneId) : null}
      {children}
    </div>
  )
})

/**
 * 局部订阅右键菜单状态的轻量宿主，打开/关闭标签右键菜单不触发 Workbench 重渲染。
 */
export const WorkbenchTabContextMenuHost = memo(function WorkbenchTabContextMenuHost({
  layoutStore,
  onTogglePin,
  onDuplicateTab,
  onSplitDuplicate,
  onSplitMove,
  onCloseTab,
  onCloseOtherTabs,
  onCloseTabsToRight,
  onCloseLeaf,
  onCollapseAll,
}: {
  layoutStore: WorkbenchLayoutStore
  onTogglePin: (leafId: string, tabId: string) => void
  onDuplicateTab: (leafId: string, tabId: string) => void
  onSplitDuplicate: (leafId: string, tabId: string, direction: SplitDirection) => void
  onSplitMove: (leafId: string, tabId: string, direction: SplitDirection) => void
  onCloseTab: (tabId: string) => void
  onCloseOtherTabs: (leafId: string, keepTabId: string) => void
  onCloseTabsToRight: (leafId: string, pivotTabId: string) => void
  onCloseLeaf: (leafId: string) => void
  onCollapseAll: () => void
}) {
  const menu = useStore(layoutStore, (s) => s.tabContextMenu)
  return (
    <WorkbenchTabContextMenu
      menu={menu}
      onClose={() => layoutStore.getState().setTabContextMenu(null)}
      onTogglePin={onTogglePin}
      onDuplicateTab={onDuplicateTab}
      onSplitDuplicate={onSplitDuplicate}
      onSplitMove={onSplitMove}
      onCloseTab={onCloseTab}
      onCloseOtherTabs={onCloseOtherTabs}
      onCloseTabsToRight={onCloseTabsToRight}
      onCloseLeaf={onCloseLeaf}
      onCollapseAll={onCollapseAll}
    />
  )
})

export interface WorkbenchLeafStageProps {
  leaf: SplitLeafNode
  layoutStore: WorkbenchLayoutStore
  isSingle: boolean
  isFocused: boolean
  open: boolean
  headerTabById: Map<string, WorkbenchTabMeta>
  mountedSet: Set<string>
  homeOffers: WorkbenchTabMeta[]
  homeCatalogItems: WorkbenchHomeCatalogItem[]
  sessions: SessionHint[]
  onNavigate?: (to: string, opts?: { replace?: boolean }) => void
  renderSlot: (name: string) => ReactNode
  onPickOffer: (item: WorkbenchTabMeta, opts: { newTab?: boolean; split?: 'right' } | undefined, leafId: string) => void
  onOpenHome: (opts: { newTab?: boolean } | undefined, leafId: string) => void
  onOpenDirectory: (opts: { newTab?: boolean; split?: 'right' } | undefined, leafId: string) => void
}

/**
 * 纯展示分栏舞台组件：
 * 直接局部订阅当前分栏的拖拽热区（stageDropTarget），拖拽悬停不触发顶层 Workbench 或兄弟分栏重渲染。
 */
export const WorkbenchLeafStage = memo(function WorkbenchLeafStage({
  leaf,
  layoutStore,
  isSingle,
  isFocused,
  open,
  headerTabById,
  mountedSet,
  homeOffers,
  homeCatalogItems,
  sessions,
  onNavigate,
  renderSlot,
  onPickOffer,
  onOpenHome,
  onOpenDirectory,
}: WorkbenchLeafStageProps) {
  const dropZone = useStore(layoutStore, (s) =>
    s.stageDropTarget?.leafId === leaf.id ? s.stageDropTarget.zone : null,
  )

  const leafTabs = leaf.opened.flatMap((id) => {
    const item = headerTabById.get(id)
    return item ? [item] : []
  })
  const activeBaseId = slotTabId(leaf.activeTab)
  const isDirectoryActive = Boolean(leaf.activeTab && activeBaseId === WORKBENCH_DIRECTORY_TAB_ID)
  const leafExtraActive = leafTabs.find(
    (item) =>
      item.id === leaf.activeTab &&
      slotTabId(item.id) !== WORKBENCH_CATALOG_TAB_ID &&
      slotTabId(item.id) !== WORKBENCH_DIRECTORY_TAB_ID,
  )
  const isHomeActive = !leafExtraActive && !isDirectoryActive
  const activeCollectionPath = leafExtraActive ? inspectorTabCollectionPath(leaf.activeTab) : null
  const navActiveSection: 'home' | 'catalog' | 'other' = isHomeActive
    ? 'home'
    : isDirectoryActive
      ? 'catalog'
      : 'other'

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    const sourceId = layoutStore.getState().draggingTabId
    if (!sourceId) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    if (!canDropTabOnLeafEdge(layoutStore, sourceId, leaf.id)) {
      if (layoutStore.getState().stageDropTarget?.leafId === leaf.id) {
        layoutStore.getState().setStageDropTarget(null)
      }
      return
    }
    const rect = event.currentTarget.getBoundingClientRect()
    const zone = resolvePaneDropZone(event.clientX, event.clientY, rect)
    layoutStore.getState().setStageDropTarget({ leafId: leaf.id, zone })
  }

  return (
    <div
      className={`inspector-split-leaf-stage${isSingle ? ' is-single' : ''}`}
      data-testid={isSingle ? undefined : `inspector-leaf-stage-${leaf.id}`}
      onDragOver={handleDragOver}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          if (layoutStore.getState().stageDropTarget?.leafId === leaf.id) {
            layoutStore.getState().setStageDropTarget(null)
          }
        }
      }}
      onDrop={(event) => {
        const sourceId = extractDragTabId(layoutStore, event)
        if (!sourceId) return
        event.preventDefault()
        event.stopPropagation()
        const rect = event.currentTarget.getBoundingClientRect()
        const target = layoutStore.getState().stageDropTarget
        const zone =
          target?.leafId === leaf.id ? target.zone : resolvePaneDropZone(event.clientX, event.clientY, rect)
        layoutStore.getState().dropTabOnStage(sourceId, leaf.id, zone)
      }}
    >
      {leafTabs.map((item) =>
        item.entry?.Component && mountedSet.has(item.id) ? (
          <WorkbenchStagePane
            key={item.id}
            paneId={item.id}
            active={open && item.id === leaf.activeTab}
            component={item.entry.Component}
            entryProps={item.entry.props}
            renderSlot={renderSlot}
          />
        ) : null,
      )}
      <div
        className={`inspector-stage-pane inspector-empty${isHomeActive || isDirectoryActive ? ' is-active' : ''}`}
        data-testid={
          isDirectoryActive
            ? isSingle || isFocused
              ? 'inspector-directory'
              : `inspector-directory-${leaf.id}`
            : isSingle || isFocused
              ? 'inspector-catalog'
              : `inspector-catalog-${leaf.id}`
        }
        aria-hidden={Boolean(leafExtraActive)}
        inert={leafExtraActive ? true : undefined}
      >
        {isDirectoryActive && homeOffers.length ? (
          <WorkbenchDirectoryView
            leafId={leaf.id}
            homeOffers={homeOffers}
            homeCatalogItems={homeCatalogItems}
            onPickOffer={onPickOffer}
          />
        ) : isHomeActive && homeOffers.length ? (
          <WorkbenchHome
            leafId={leaf.id}
            homeOffers={homeOffers}
            homeCatalogItems={homeCatalogItems}
            sessions={sessions}
            onNavigate={onNavigate}
            onPickOffer={onPickOffer}
            onOpenDirectory={onOpenDirectory}
            hideNavRail
          />
        ) : null}
      </div>
      {homeOffers.length ? (
        <WorkbenchNavRail
          leafId={leaf.id}
          activeSection={navActiveSection}
          activeCollectionPath={activeCollectionPath}
          homeOffers={homeOffers}
          sessions={sessions}
          onOpenHome={onOpenHome}
          onOpenDirectory={onOpenDirectory}
          onPickOffer={onPickOffer}
        />
      ) : null}
      <WorkbenchDropOverlay zone={dropZone} />
    </div>
  )
})
