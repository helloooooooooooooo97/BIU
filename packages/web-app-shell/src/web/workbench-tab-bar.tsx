import { memo, useEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type RefObject } from 'react'
import { useStore } from 'zustand'
import { useT } from '@biu/public-i18n/react'
import { CommandLineIcon, HomeIcon, PlusIcon, Squares2X2Icon, XMarkIcon } from '@heroicons/react/16/solid'
import './locales/index.ts'
import { AcpCliIcon } from '@biu/biu-ui/acp-cli-icon'
import { RecordIconView } from '@biu/biu-ui/record-icon'
import { SidebarMascot, resolveSessionMascot, type AgentActivityState } from '@biu/public-mascot'
import { emitAppEvent } from '@biu/web-client/app-events'
import { chromeIcon } from './chrome-icon.ts'
import {
  getInspectorCaption,
  getInspectorCaptionVersion,
  reportInspectorCaption,
  subscribeInspectorCaptions,
} from './inspector-captions.ts'
import { inspectorViewProps, slotTabId } from './inspector-panels.ts'

function isRenameableTab(tabId: string): boolean {
  return slotTabId(tabId) === 'terminal'
}

function TabInlineRenameInput({
  tabId,
  initialValue,
  onCommit,
  onCancel,
}: {
  tabId: string
  initialValue: string
  onCommit: (nextLabel: string) => void
  onCancel: () => void
}) {
  const [draft, setDraft] = useState(initialValue)
  const inputRef = useRef<HTMLInputElement>(null)
  const finishedRef = useRef(false)

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus()
    el.select()
  }, [])

  const finishCommit = () => {
    if (finishedRef.current) return
    finishedRef.current = true
    const trimmed = draft.trim()
    if (trimmed) onCommit(trimmed)
    else onCancel()
  }

  const finishCancel = () => {
    if (finishedRef.current) return
    finishedRef.current = true
    onCancel()
  }

  return (
    <input
      ref={inputRef}
      type="text"
      className="inspector-tab-rename-input"
      data-testid={`inspector-tab-rename-input-${tabId}`}
      value={draft}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={finishCommit}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.key === 'Enter') {
          event.preventDefault()
          finishCommit()
        } else if (event.key === 'Escape') {
          event.preventDefault()
          finishCancel()
        }
      }}
    />
  )
}

function setTabDragPayload(dt: DataTransfer | null | undefined, tabId: string) {
  if (!dt) return
  try {
    dt.setData('text/plain', tabId)
    dt.effectAllowed = 'move'
  } catch {
    // ignore in synthetic test environments
  }
}
import {
  WORKBENCH_CATALOG_TAB_ID,
  WORKBENCH_DIRECTORY_TAB_ID,
  extractDragTabId,
  isSameLeafPinMismatch,
  type WorkbenchLayoutStore,
} from './workbench-layout-store.ts'
import { orderOpenedTabsWithPinned } from './workbench-store.ts'
import type { SplitLeafNode } from './workbench-split-tree.ts'
import type { WorkbenchTabMeta } from './workbench-stage-pane.tsx'

export interface WorkbenchTabActiveAgent {
  id: string
  identity: ReturnType<typeof resolveSessionMascot> | null
  status?: AgentActivityState
  busy?: boolean
}

export interface WorkbenchTabBarProps {
  leaf: SplitLeafNode
  layoutStore: WorkbenchLayoutStore
  attachRef: boolean
  tabsRef: RefObject<HTMLDivElement | null>
  workbenchSwitchTick: number
  pinned: string[]
  pinnedSet: Set<string>
  splitActive: boolean
  headerTabById: Map<string, WorkbenchTabMeta>
  activeAgent?: WorkbenchTabActiveAgent | null
  getTabHandlers: (id: string) => { onActivate: () => void; onClose: () => void }
  onCloseTab: (tabId: string) => void
  onAddCatalogTab: (leafId: string) => void
}

function resolveTabDropPosition(event: { clientX: number; currentTarget: HTMLElement }): 'before' | 'after' {
  const rect = event.currentTarget.getBoundingClientRect()
  if (rect.width > 0 && event.clientX < rect.left + rect.width / 2) return 'before'
  return 'after'
}

function sameActiveAgent(
  a?: WorkbenchTabActiveAgent | null,
  b?: WorkbenchTabActiveAgent | null,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.id !== b.id || a.status !== b.status || Boolean(a.busy) !== Boolean(b.busy)) return false
  if (a.identity === b.identity) return true
  if (!a.identity || !b.identity) return false
  return (
    a.identity.shape === b.identity.shape &&
    a.identity.color === b.identity.color &&
    a.identity.eye === b.identity.eye
  )
}

export function areTabBarPropsEqual(
  prev: WorkbenchTabBarProps,
  next: WorkbenchTabBarProps,
): boolean {
  if (
    prev.leaf !== next.leaf ||
    prev.layoutStore !== next.layoutStore ||
    prev.attachRef !== next.attachRef ||
    prev.tabsRef !== next.tabsRef ||
    prev.workbenchSwitchTick !== next.workbenchSwitchTick ||
    prev.splitActive !== next.splitActive ||
    !sameActiveAgent(prev.activeAgent, next.activeAgent) ||
    prev.getTabHandlers !== next.getTabHandlers ||
    prev.onCloseTab !== next.onCloseTab ||
    prev.onAddCatalogTab !== next.onAddCatalogTab
  ) {
    return false
  }
  if (prev.pinned !== next.pinned || prev.pinnedSet !== next.pinnedSet) {
    if (next.leaf.opened.length === 0) {
      if (prev.pinnedSet.has(WORKBENCH_CATALOG_TAB_ID) !== next.pinnedSet.has(WORKBENCH_CATALOG_TAB_ID)) {
        return false
      }
    } else {
      for (const id of next.leaf.opened) {
        if (prev.pinnedSet.has(id) !== next.pinnedSet.has(id)) {
          return false
        }
      }
    }
  }
  if (prev.headerTabById !== next.headerTabById) {
    for (const id of next.leaf.opened) {
      if (prev.headerTabById.get(id) !== next.headerTabById.get(id)) {
        return false
      }
    }
  }
  return true
}

/**
 * 纯展示工作台标签栏：
 * 直接细粒度订阅当前分栏的拖拽状态与标题版本号，拖拽/标题更新不触发顶层 Workbench 重渲染。
 */
export const WorkbenchTabBar = memo(function WorkbenchTabBar({
  leaf,
  layoutStore,
  attachRef,
  tabsRef,
  workbenchSwitchTick,
  pinned,
  pinnedSet,
  splitActive,
  headerTabById,
  activeAgent,
  getTabHandlers,
  onCloseTab,
  onAddCatalogTab,
}: WorkbenchTabBarProps) {
  const t = useT('shell')
  const focusedLeafId = useStore(layoutStore, (s) => s.focusedLeafId)
  const isLeafFocused = !splitActive || focusedLeafId === leaf.id
  const wasLeafFocusedOnPointerDownRef = useRef<boolean | null>(null)
  const draggingTabId = useStore(layoutStore, (s) => s.draggingTabId)
  const dropIndicator = useStore(layoutStore, (s) =>
    s.dropIndicator?.leafId === leaf.id ? s.dropIndicator : null,
  )
  const renamingTabId = useStore(layoutStore, (s) =>
    s.renamingTab?.leafId === leaf.id ? s.renamingTab.tabId : null,
  )
  const captionRev = useSyncExternalStore(subscribeInspectorCaptions, getInspectorCaptionVersion, () => 0)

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
    const targetCaption = getInspectorCaption(targetTabId) ?? getInspectorCaption(slotTabId(targetTabId))
    const targetBoundAgentId = targetCaption?.agentId
    const isBoundAgentTab = Boolean(targetBoundAgentId) || targetTabId.startsWith('terminal::agent-')
    const targetIdx = orderedLeafIds.indexOf(targetTabId)
    const canCloseOthers = orderedLeafIds.some((id) => id !== targetTabId && !pinnedSet.has(id))
    const canCloseRight = targetIdx >= 0 && orderedLeafIds.slice(targetIdx + 1).some((id) => !pinnedSet.has(id))
    layoutStore.getState().setTabContextMenu({
      x: event.clientX,
      y: event.clientY,
      leafId: leaf.id,
      tabId: targetTabId,
      canMoveSplit: leaf.opened.length >= 2,
      isSplit: splitActive,
      isPinned: targetPinned,
      canRename: !targetPinned && !isBoundAgentTab && isRenameableTab(targetTabId),
      canDuplicate:
        !isBoundAgentTab &&
        (repeatable ||
          slotTabId(targetTabId) === WORKBENCH_CATALOG_TAB_ID ||
          slotTabId(targetTabId) === WORKBENCH_DIRECTORY_TAB_ID ||
          slotTabId(targetTabId).startsWith('database:')),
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
      aria-label={t('workbench.tabs.aria')}
      onDragOver={(event) => {
        if (!layoutStore.getState().draggingTabId) return
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      }}
      onDrop={(event) => {
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        const sourceId = extractDragTabId(layoutStore, event)
        if (!sourceId) return
        layoutStore.getState().dropTabOnLeafBar(sourceId, leaf.id)
      }}
    >
      {leafTabs.length === 0
        ? (() => {
            const catalogCaption = captionRev >= 0 ? getInspectorCaption(WORKBENCH_CATALOG_TAB_ID) : undefined
            const catalogLabel = catalogCaption?.label || t('workbench.tabs.home')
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
                  onClick={() => layoutStore.getState().setTabInLeaf(leaf.id, '')}
                >
                  <span className="inspector-tab-indicator" aria-hidden />
                  {catalogCaption?.emoji ? (
                    <RecordIconView value={catalogCaption.emoji} className="fsdb-record-emoji" />
                  ) : (
                    <HomeIcon {...chromeIcon} />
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
        const itemTitle = [itemLabel, itemCaption?.statusSummary, itemCaption?.subtitle].filter(Boolean).join(' · ')
        const boundAgentId = itemCaption?.agentId
        const boundAgentStatus = boundAgentId ? (itemCaption?.agentStatus ?? 'idle') : undefined
        const isBoundTerminalTab =
          slotTabId(item.id) === 'terminal' && (Boolean(boundAgentId) || item.id.startsWith('terminal::agent-'))
        const closeTabTitle = isBoundTerminalTab ? t('workbench.tabs.hideTerminalView') : t('workbench.tabs.close')
        const closeTabAria = isBoundTerminalTab ? t('workbench.tabs.hideTerminalView') : t('workbench.tabs.closePane')
        const isDragging = draggingTabId === item.id
        const dropPos = dropIndicator?.id === item.id ? dropIndicator.position : null
        const slotClass = `inspector-tab-drag-slot${isPinned ? ' is-pinned' : ''}${isDragging ? ' is-dragging' : ''}${
          dropPos === 'before' ? ' is-drop-before' : dropPos === 'after' ? ' is-drop-after' : ''
        }`
        const isRenaming = !isPinned && !boundAgentId && renamingTabId === item.id
        const canRenameItem = !isPinned && !boundAgentId && isRenameableTab(item.id)
        const tabIconNode = itemCaption?.icon?.startsWith('acp:') ? (
          <AcpCliIcon preset={itemCaption.icon.slice(4)} size={13} />
        ) : itemCaption?.icon === 'terminal' ? (
          <CommandLineIcon {...chromeIcon} />
        ) : itemCaption?.emoji ? (
          <RecordIconView value={itemCaption.emoji} className="fsdb-record-emoji" />
        ) : item.Icon ? (
          <item.Icon {...chromeIcon} />
        ) : (
          <Squares2X2Icon {...chromeIcon} />
        )
        const commitRename = (nextLabel: string) => {
          layoutStore.getState().setRenamingTab(null)
          reportInspectorCaption(item.id, {
            ...itemCaption,
            label: nextLabel,
          })
          emitAppEvent('biu:workbench-rename-tab', { paneId: item.id, label: nextLabel })
        }
        const cancelRename = () => {
          layoutStore.getState().setRenamingTab(null)
        }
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
            title={itemTitle}
            className={`inspector-tab${active ? ' is-active' : ''}${isPinned ? ' is-pinned' : ''}`}
            data-testid={`inspector-tab-${item.id}`}
            data-pinned={isPinned ? 'true' : undefined}
            data-agent-id={boundAgentId}
            data-agent-status={boundAgentStatus}
          >
            <button
              type="button"
              className="inspector-tab-main"
              onPointerDown={() => {
                wasLeafFocusedOnPointerDownRef.current = !splitActive || layoutStore.getState().focusedLeafId === leaf.id
              }}
              onPointerCancel={() => {
                wasLeafFocusedOnPointerDownRef.current = null
              }}
              onClick={() => {
                const focusedBeforeClick = wasLeafFocusedOnPointerDownRef.current ?? isLeafFocused
                wasLeafFocusedOnPointerDownRef.current = null
                if (active && focusedBeforeClick && canRenameItem && !isRenaming) {
                  layoutStore.getState().setRenamingTab({ leafId: leaf.id, tabId: item.id })
                  return
                }
                layoutStore.getState().setTabInLeaf(leaf.id, item.id)
              }}
              onDoubleClick={
                canRenameItem
                  ? (event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      layoutStore.getState().setRenamingTab({ leafId: leaf.id, tabId: item.id })
                    }
                  : undefined
              }
            >
              <span className="inspector-tab-indicator" aria-hidden />
              {boundAgentId ? (
                <>
                  <SidebarMascot
                    size={15}
                    agentId={boundAgentId}
                    status={boundAgentStatus}
                    identity={resolveSessionMascot(boundAgentId, itemCaption?.agentMascot)}
                    animate={false}
                    title=""
                  />
                  {itemCaption?.icon ? (
                    <span
                      className="inspector-tab-engine-icon"
                      data-testid={`inspector-tab-engine-${item.id}`}
                      aria-hidden
                    >
                      {tabIconNode}
                    </span>
                  ) : item.leadingMascot ? (
                    <span
                      className="inspector-tab-leading-icon"
                      data-testid={`inspector-tab-icon-${item.id}`}
                      aria-hidden
                    >
                      {tabIconNode}
                    </span>
                  ) : null}
                </>
              ) : item.leadingMascot && activeAgent?.id && activeAgent.identity ? (
                <>
                  <SidebarMascot
                    size={15}
                    agentId={activeAgent.id}
                    status={activeAgent.status}
                    busy={activeAgent.busy}
                    identity={activeAgent.identity}
                    animate={false}
                    title=""
                  />
                  <span
                    className="inspector-tab-leading-icon"
                    data-testid={`inspector-tab-icon-${item.id}`}
                    aria-hidden
                  >
                    {tabIconNode}
                  </span>
                </>
              ) : itemCaption?.statusDot ? (
                <span className="inspector-tab-icon-wrap">
                  {tabIconNode}
                  <span
                    className={`inspector-tab-status-dot is-${itemCaption.statusDot}`}
                    data-testid={`inspector-tab-status-${item.id}`}
                    aria-hidden
                  />
                </span>
              ) : (
                tabIconNode
              )}
              {isPinned ? null : isRenaming ? (
                <TabInlineRenameInput
                  tabId={item.id}
                  initialValue={itemLabel}
                  onCommit={commitRename}
                  onCancel={cancelRename}
                />
              ) : (
                <span className="inspector-tab-label">{itemLabel}</span>
              )}
            </button>
            {isPinned ? null : (
              <span className="inspector-crumb-actions">
                <button
                  type="button"
                  className="inspector-crumb-close"
                  title={closeTabTitle}
                  aria-label={closeTabAria}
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
                wasLeafFocusedOnPointerDownRef.current = null
                layoutStore.getState().setDraggingTabId(item.id)
                setTabDragPayload(event.dataTransfer, item.id)
              }}
              onDragOver={(event) => {
                const sourceId = layoutStore.getState().draggingTabId
                if (!sourceId || sourceId === item.id) return
                if (isSameLeafPinMismatch(layoutStore, sourceId, leaf.id, isPinned)) return
                event.preventDefault()
                if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
                const position = resolveTabDropPosition(event)
                layoutStore.getState().setDropIndicator({ leafId: leaf.id, id: item.id, position })
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  const current = layoutStore.getState().dropIndicator
                  if (current?.id === item.id && current?.leafId === leaf.id) {
                    layoutStore.getState().setDropIndicator(null)
                  }
                }
              }}
              onDrop={(event) => {
                event.preventDefault()
                event.stopPropagation()
                const sourceId = extractDragTabId(layoutStore, event)
                const indicator = layoutStore.getState().dropIndicator
                const position =
                  indicator?.leafId === leaf.id && indicator?.id === item.id
                    ? indicator.position
                    : resolveTabDropPosition(event)
                layoutStore.getState().dropTabOnTab(sourceId, leaf.id, item.id, position)
              }}
              onDragEnd={() => layoutStore.getState().clearTabDrag()}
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
        title={t('workbench.tabs.newTab')}
        aria-label={t('workbench.tabs.newTab')}
        data-testid={attachRef ? 'inspector-add' : `inspector-pane-add-${leaf.id}`}
        onClick={() => onAddCatalogTab(leaf.id)}
      >
        <PlusIcon {...chromeIcon} />
      </button>
    </div>
  )
}, areTabBarPropsEqual)
