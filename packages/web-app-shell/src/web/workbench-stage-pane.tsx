import { memo, type ComponentType, type DragEvent, type ReactNode } from 'react'
import { Squares2X2Icon } from '@heroicons/react/16/solid'
import { chromeIcon } from './chrome-icon.ts'
import { InspectorHomeCatalog } from './data-bridge.ts'
import { inspectorCollectionMeta, slotTabId } from './inspector-panels.ts'
import { WORKBENCH_CATALOG_TAB_ID } from './workbench-layout-store.ts'
import { resolvePaneDropZone, type PaneDropZone, type SplitLeafNode } from './workbench-split-tree.ts'
import { WorkbenchDropOverlay } from './workbench-split-view.tsx'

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

export const WorkbenchStagePane = memo(function WorkbenchStagePane({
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

/** @deprecated 请优先使用 WorkbenchStagePane */
export const InspectorStagePane = WorkbenchStagePane

export interface WorkbenchLeafStageProps {
  leaf: SplitLeafNode
  isSingle: boolean
  isFocused: boolean
  open: boolean
  headerTabById: Map<string, WorkbenchTabMeta>
  mountedSet: Set<string>
  homeOffers: WorkbenchTabMeta[]
  homeCatalogItems: WorkbenchHomeCatalogItem[]
  dropZone: PaneDropZone | null
  paintPaneRef: { current: (paneId: string, active?: boolean) => ReactNode }
  getDraggingTabId: () => string | null
  canDropOnLeafEdge: (sourceId: string, leafId: string) => boolean
  extractDragTabId: (event: { dataTransfer?: DataTransfer | null }) => string
  onSetDropTarget: (target: { leafId: string; zone: PaneDropZone } | null) => void
  onStageDrop: (sourceId: string, targetLeafId: string, zone: PaneDropZone) => void
  onPickOffer: (item: WorkbenchTabMeta, opts: { newTab?: boolean; split?: 'right' } | undefined, leafId: string) => void
}

/**
 * 纯展示分栏舞台组件：
 * 仅负责渲染已挂载的标签页舞台（保活切换）、空态数据目录表格以及拖拽分屏热区遮罩。
 */
export const WorkbenchLeafStage = memo(function WorkbenchLeafStage({
  leaf,
  isSingle,
  isFocused,
  open,
  headerTabById,
  mountedSet,
  homeOffers,
  homeCatalogItems,
  dropZone,
  paintPaneRef,
  getDraggingTabId,
  canDropOnLeafEdge,
  extractDragTabId,
  onSetDropTarget,
  onStageDrop,
  onPickOffer,
}: WorkbenchLeafStageProps) {
  const leafTabs = leaf.opened.flatMap((id) => {
    const item = headerTabById.get(id)
    return item ? [item] : []
  })
  const leafExtraActive = leafTabs.find(
    (item) => item.id === leaf.activeTab && slotTabId(item.id) !== WORKBENCH_CATALOG_TAB_ID,
  )

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    const sourceId = getDraggingTabId()
    if (!sourceId) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    if (!canDropOnLeafEdge(sourceId, leaf.id)) {
      onSetDropTarget(null)
      return
    }
    const rect = event.currentTarget.getBoundingClientRect()
    const zone = resolvePaneDropZone(event.clientX, event.clientY, rect)
    onSetDropTarget({ leafId: leaf.id, zone })
  }

  return (
    <div
      className={`inspector-split-leaf-stage${isSingle ? ' is-single' : ''}`}
      data-testid={isSingle ? undefined : `inspector-leaf-stage-${leaf.id}`}
      onDragOver={handleDragOver}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          onSetDropTarget(null)
        }
      }}
      onDrop={(event) => {
        const sourceId = extractDragTabId(event)
        if (!sourceId) return
        event.preventDefault()
        event.stopPropagation()
        const rect = event.currentTarget.getBoundingClientRect()
        const zone = dropZone ?? resolvePaneDropZone(event.clientX, event.clientY, rect)
        onStageDrop(sourceId, leaf.id, zone)
      }}
    >
      {leafTabs.map((item) =>
        item.entry?.Component && mountedSet.has(item.id) ? (
          <WorkbenchStagePane
            key={item.id}
            paneId={item.id}
            active={open && item.id === leaf.activeTab}
            component={item.entry.Component}
            paintRef={paintPaneRef}
          />
        ) : null,
      )}
      <div
        className={`inspector-stage-pane inspector-empty${leafExtraActive ? '' : ' is-active'}`}
        data-testid={isSingle || isFocused ? 'inspector-catalog' : `inspector-catalog-${leaf.id}`}
        aria-hidden={Boolean(leafExtraActive)}
        inert={leafExtraActive ? true : undefined}
      >
        {!leafExtraActive && homeOffers.length ? (
          <InspectorHomeCatalog
            items={homeCatalogItems}
            onPick={(id, opts) => {
              const hit = homeOffers.find((item) => item.id === id)
              if (hit) onPickOffer(hit, opts, leaf.id)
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
                          onClick={() => onPickOffer(item, undefined, leaf.id)}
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
})
