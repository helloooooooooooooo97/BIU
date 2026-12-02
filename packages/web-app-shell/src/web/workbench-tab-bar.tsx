import { memo, type MouseEvent, type RefObject } from 'react'
import { PlusIcon, Squares2X2Icon, XMarkIcon } from '@heroicons/react/16/solid'
import { RecordIconView } from '@biu/biu-ui/record-icon'
import { chromeIcon } from './chrome-icon.ts'
import { getInspectorCaption } from './inspector-captions.ts'
import { inspectorViewProps, slotTabId } from './inspector-panels.ts'
import { WORKBENCH_CATALOG_TAB_ID, type WorkbenchTabDropIndicator } from './workbench-layout-store.ts'
import { orderOpenedTabsWithPinned } from './workbench-store.ts'
import type { SplitLeafNode } from './workbench-split-tree.ts'
import type { TabContextMenuState } from './workbench-split-view.tsx'
import type { WorkbenchTabMeta } from './workbench-stage-pane.tsx'

export interface WorkbenchTabBarProps {
  leaf: SplitLeafNode
  attachRef: boolean
  tabsRef: RefObject<HTMLDivElement | null>
  workbenchSwitchTick: number
  pinned: string[]
  pinnedSet: Set<string>
  splitActive: boolean
  captionRev: number
  headerTabById: Map<string, WorkbenchTabMeta>
  draggingTabId: string | null
  dropIndicator: WorkbenchTabDropIndicator | null
  getDraggingTabId: () => string | null
  getDropIndicator: () => WorkbenchTabDropIndicator | null
  isSameLeafPinMismatch: (sourceId: string, targetLeafId: string, targetPinned: boolean) => boolean
  extractDragTabId: (event: { dataTransfer?: DataTransfer | null }) => string
  getTabHandlers: (id: string) => { onActivate: () => void; onClose: () => void }
  onSelectTab: (leafId: string, tabId: string) => void
  onCloseTab: (tabId: string) => void
  onAddCatalogTab: (leafId: string) => void
  onOpenContextMenu: (menu: TabContextMenuState) => void
  onDragStartTab: (tabId: string) => void
  onSetDropIndicator: (indicator: WorkbenchTabDropIndicator | null) => void
  onDropTabOnTab: (sourceId: string, targetLeafId: string, targetId: string, position: 'before' | 'after') => void
  onDropTabOnLeafBar: (sourceId: string, targetLeafId: string) => void
  onClearTabDrag: () => void
}

function resolveTabDropPosition(event: { clientX: number; currentTarget: HTMLElement }): 'before' | 'after' {
  const rect = event.currentTarget.getBoundingClientRect()
  if (rect.width > 0 && event.clientX < rect.left + rect.width / 2) return 'before'
  return 'after'
}

/**
 * 纯展示工作台标签栏：
 * 渲染置顶区与普通区标签、空工作台数据目录标签、拖拽插槽及新建按钮。
 */
export const WorkbenchTabBar = memo(function WorkbenchTabBar({
  leaf,
  attachRef,
  tabsRef,
  workbenchSwitchTick,
  pinned,
  pinnedSet,
  splitActive,
  captionRev,
  headerTabById,
  draggingTabId,
  dropIndicator,
  getDraggingTabId,
  getDropIndicator,
  isSameLeafPinMismatch,
  extractDragTabId,
  getTabHandlers,
  onSelectTab,
  onCloseTab,
  onAddCatalogTab,
  onOpenContextMenu,
  onDragStartTab,
  onSetDropIndicator,
  onDropTabOnTab,
  onDropTabOnLeafBar,
  onClearTabDrag,
}: WorkbenchTabBarProps) {
  const orderedLeafIds = orderOpenedTabsWithPinned(leaf.opened, pinned).opened
  const leafTabs = orderedLeafIds.flatMap((id) => {
    const item = headerTabById.get(id)
    return item ? [item] : []
  })
  let lastPinnedIndex = -1
  leafTabs.forEach((item, idx) => {
    if (pinnedSet.has(item.id)) lastPinnedIndex = idx
  })

  const openMenuForTab = (event: MouseEvent, targetTabId: string, repeatable: boolean) => {
    event.preventDefault()
    event.stopPropagation()
    const targetPinned = pinnedSet.has(targetTabId)
    const targetIdx = orderedLeafIds.indexOf(targetTabId)
    const canCloseOthers = orderedLeafIds.some((id) => id !== targetTabId && !pinnedSet.has(id))
    const canCloseRight = targetIdx >= 0 && orderedLeafIds.slice(targetIdx + 1).some((id) => !pinnedSet.has(id))
    onOpenContextMenu({
      x: event.clientX,
      y: event.clientY,
      leafId: leaf.id,
      tabId: targetTabId,
      canMoveSplit: leaf.opened.length >= 2,
      isSplit: splitActive,
      isPinned: targetPinned,
      canDuplicate:
        repeatable ||
        slotTabId(targetTabId) === WORKBENCH_CATALOG_TAB_ID ||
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
        const sourceId = getDraggingTabId()
        if (!sourceId) return
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      }}
      onDrop={(event) => {
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        const sourceId = extractDragTabId(event)
        if (!sourceId) return
        onDropTabOnLeafBar(sourceId, leaf.id)
      }}
    >
      {leafTabs.length === 0
        ? (() => {
            const catalogCaption = captionRev >= 0 ? getInspectorCaption(WORKBENCH_CATALOG_TAB_ID) : undefined
            const catalogLabel = catalogCaption?.label || '数据目录'
            const isCatalogPinned = pinnedSet.has(WORKBENCH_CATALOG_TAB_ID)
            return (
              <div
                role="tab"
                aria-selected="true"
                aria-label={isCatalogPinned ? catalogLabel : undefined}
                className={`inspector-tab is-active${isCatalogPinned ? ' is-pinned' : ''}`}
                title={catalogLabel}
                data-testid={`inspector-tab-${WORKBENCH_CATALOG_TAB_ID}`}
                data-pinned={isCatalogPinned ? 'true' : undefined}
                onContextMenu={(event) => openMenuForTab(event, WORKBENCH_CATALOG_TAB_ID, true)}
              >
                <button
                  type="button"
                  className="inspector-tab-main"
                  onClick={() => onSelectTab(leaf.id, '')}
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
          })()
        : null}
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
        const openContextMenu = (event: MouseEvent) => openMenuForTab(event, item.id, Boolean(item.repeatable))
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
              onClick={() => onSelectTab(leaf.id, item.id)}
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
                    onCloseTab(item.id)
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
                  onCloseTab(item.id)
                }
              }}
              onDragStart={(event) => {
                onDragStartTab(item.id)
                try {
                  event.dataTransfer?.setData('text/plain', item.id)
                  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
                } catch {
                  // ignore in synthetic test environments
                }
              }}
              onDragOver={(event) => {
                const sourceId = getDraggingTabId()
                if (!sourceId || sourceId === item.id) return
                if (isSameLeafPinMismatch(sourceId, leaf.id, isPinned)) return
                event.preventDefault()
                if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
                const position = resolveTabDropPosition(event)
                onSetDropIndicator({ leafId: leaf.id, id: item.id, position })
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  const current = getDropIndicator()
                  if (current?.id === item.id && current?.leafId === leaf.id) {
                    onSetDropIndicator(null)
                  }
                }
              }}
              onDrop={(event) => {
                event.preventDefault()
                event.stopPropagation()
                const sourceId = extractDragTabId(event)
                const indicator = getDropIndicator()
                const position =
                  indicator?.leafId === leaf.id && indicator?.id === item.id
                    ? indicator.position
                    : resolveTabDropPosition(event)
                onDropTabOnTab(sourceId, leaf.id, item.id, position)
              }}
              onDragEnd={onClearTabDrag}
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
        onClick={() => onAddCatalogTab(leaf.id)}
      >
        <PlusIcon {...chromeIcon} />
      </button>
    </div>
  )
})
