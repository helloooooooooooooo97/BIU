import type { ReactNode } from 'react'
import {
  ChevronDoubleRightIcon,
  LinkIcon,
  LinkSlashIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { useI18n } from '@biu/public-i18n/react'
import { SidebarMascot, type AgentActivityState, type resolveSessionMascot } from '@biu/public-mascot'
import { chromeIcon } from '../chrome-icon.ts'
import type { SplitDirection, SplitLeafNode } from '../workbench-split-tree.ts'
import { WorkbenchPaneMoreMenu } from '../workbench-split-view.tsx'
import { WorkbenchPaneMenuSlot } from '../workbench-stage-pane.tsx'
import type { InspectorFollowMode } from '../workbench-store.ts'

export type WorkbenchTopLeftControlsProps = {
  leftHidden: boolean
  onExpandSidebar?: () => void
  inspectorMode: InspectorFollowMode
  agentId: string | null
  sessionIdentity: ReturnType<typeof resolveSessionMascot> | null
  sessionLabel: string
  sessionStatus?: AgentActivityState
  sessionBusy: boolean
  activeCustomWorkbenchName?: string
  onToggleInspectorMode: () => void
}

export function WorkbenchTopLeftControls({
  leftHidden,
  onExpandSidebar,
  inspectorMode,
  agentId,
  sessionIdentity,
  sessionLabel,
  sessionStatus,
  sessionBusy,
  activeCustomWorkbenchName,
  onToggleInspectorMode,
}: WorkbenchTopLeftControlsProps) {
  const { t } = useI18n('shell')
  return (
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
            : t('workbench.mode.independentTitle', { name: activeCustomWorkbenchName || t('workbench.tabs.home') })
        }
        aria-label={inspectorMode === 'follow' ? t('workbench.mode.followAria') : t('workbench.mode.independentAria')}
        aria-pressed={inspectorMode === 'independent'}
        data-testid="inspector-mode-toggle"
        data-mode={inspectorMode}
        onClick={onToggleInspectorMode}
      >
        {inspectorMode === 'follow' ? (
          agentId && sessionIdentity ? (
            <SidebarMascot
              size={22}
              agentId={agentId}
              identity={sessionIdentity}
              status={sessionStatus}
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
}

export type WorkbenchLeafHeaderProps = {
  leaf: SplitLeafNode
  activeTab: string
  splitActive: boolean
  isTopEdge: boolean
  showTopLeftControls: boolean
  topLeftControls: ReactNode
  tabBar: ReactNode
  expandChatAction?: () => void
  closeWorkbenchAction?: () => void
  onSplitDuplicate: (leafId: string, direction: SplitDirection) => void
  onCloseSplitLeaf: (leafId: string) => void
  onCollapseAll: () => void
}

export function WorkbenchLeafHeader({
  leaf,
  activeTab,
  splitActive,
  isTopEdge,
  showTopLeftControls,
  topLeftControls,
  tabBar,
  expandChatAction,
  closeWorkbenchAction,
  onSplitDuplicate,
  onCloseSplitLeaf,
  onCollapseAll,
}: WorkbenchLeafHeaderProps) {
  const { t } = useI18n('shell')

  if (!splitActive) {
    return (
      <div className="app-side-bar-head" data-biu-ignore>
        {topLeftControls}
        {tabBar}
        <WorkbenchPaneMenuSlot paneId={activeTab} className="inspector-head-tools">
          <div
            className="inspector-pane-presence-slot"
            data-presence-slot-leaf={leaf.id}
            data-testid="inspector-pane-presence"
          />
          <WorkbenchPaneMoreMenu
            leafId={leaf.id}
            isSplit={false}
            onExpandChat={expandChatAction}
            onSplitRight={() => onSplitDuplicate(leaf.id, 'row')}
            onSplitDown={() => onSplitDuplicate(leaf.id, 'column')}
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
    )
  }

  return (
    <div className={`inspector-pane-head${isTopEdge ? ' is-top-edge' : ''}`} data-biu-ignore>
      {showTopLeftControls ? topLeftControls : null}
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
          onSplitRight={() => onSplitDuplicate(leaf.id, 'row')}
          onSplitDown={() => onSplitDuplicate(leaf.id, 'column')}
          onCloseLeaf={() => onCloseSplitLeaf(leaf.id)}
          onCollapseAll={onCollapseAll}
        />
        <button
          type="button"
          className="chat-view-header-expand inspector-split-btn"
          title={t('workbench.closeSplitPane')}
          aria-label={t('workbench.closeSplitPane')}
          data-testid={`workbench-pane-close-${leaf.id}`}
          onClick={(event) => {
            event.stopPropagation()
            onCloseSplitLeaf(leaf.id)
          }}
        >
          <XMarkIcon aria-hidden className={isTopEdge ? 'size-4' : 'size-3.5'} />
        </button>
      </WorkbenchPaneMenuSlot>
    </div>
  )
}
