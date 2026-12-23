import { memo, useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type DragEvent, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { XMarkIcon } from '@heroicons/react/16/solid'
import {
  getAgentStatusesSnapshot,
  isAgentStateActive,
  subscribeAgentStatuses,
} from '@biu/web-client/agent-status'
import { RenderBoundary } from '@biu/biu-ui/render-boundary'
import { useI18n } from '@biu/public-i18n/react'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { localizeSessionMascotTitle } from '@biu/types/session'
import { useSlotEntries, type SlotsService } from '@biu/web-slots'
import {
  bindSessionView,
  useSessionViewValue,
  type SessionListItem,
  type SessionViewService,
} from '@biu/web-session-view'
import { chromeIcon } from './chrome-icon.ts'
import {
  extractDragAgentId,
  hasAgentDragPayload,
  paintLiveChatSplitLayout,
  type ChatSplitStore,
} from './chat-split-store.ts'
import {
  ROOT_LEAF_ID,
  computeSplitLayout,
  isSplitTree,
  resolvePaneDropZone,
  sameSplitTree,
  setSplitRatio as applySplitRatio,
  type SplitLeafNode,
} from './workbench-split-tree.ts'
import {
  WorkbenchDropOverlay,
  WorkbenchPaneMoreMenu,
  WorkbenchSplitDividers,
} from './workbench-split-view.tsx'

const SecondaryLeafHeader = memo(function SecondaryLeafHeader({
  leafId,
  agentId,
  session,
  onOpenInMain,
  onSplitRight,
  onSplitDown,
  onCloseLeaf,
  onCollapseAll,
}: {
  leafId: string
  agentId: string
  session?: SessionListItem
  onOpenInMain: (agentId: string) => void
  onSplitRight: (leafId: string) => void
  onSplitDown: (leafId: string) => void
  onCloseLeaf: (leafId: string) => void
  onCollapseAll: () => void
}) {
  const { t, locale } = useI18n('shell')
  const statusSnap = useSyncExternalStore(
    subscribeAgentStatuses,
    () => getAgentStatusesSnapshot().get(agentId),
    () => undefined,
  )
  const status = statusSnap?.state
  const busy = isAgentStateActive(status)
  const identity = useMemo(
    () => resolveSessionMascot(agentId, session?.mascot),
    [agentId, session?.mascot],
  )
  const title = session
    ? localizeSessionMascotTitle(session.title, session.mascot, locale) || session.title || t('sessionTitle.unnamed')
    : agentId

  return (
    <header className="chat-view-header chat-split-leaf-header" data-biu-ignore>
      <div className="chat-view-header-left min-w-0">
        <button
          type="button"
          className="inline-flex h-7 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-1.5 text-[13px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover)"
          title={t('shell.openInMain')}
          data-testid={`chat-split-title-${leafId}`}
          onClick={() => onOpenInMain(agentId)}
        >
          <SidebarMascot
            size={16}
            agentId={agentId}
            identity={identity}
            status={status}
            busy={busy}
            animate={false}
            title=""
          />
          <span className="truncate">{title}</span>
        </button>
      </div>
      <div className="chat-view-header-right">
        <WorkbenchPaneMoreMenu
          leafId={`chat-${leafId}`}
          isSplit
          compact
          onSplitRight={() => onSplitRight(leafId)}
          onSplitDown={() => onSplitDown(leafId)}
          onCloseLeaf={() => onCloseLeaf(leafId)}
          onCollapseAll={onCollapseAll}
        />
        <button
          type="button"
          className="chat-view-header-expand"
          title={t('workbench.tabMenu.closePane')}
          aria-label={t('workbench.tabMenu.closePane')}
          data-testid={`chat-split-close-${leafId}`}
          onClick={() => onCloseLeaf(leafId)}
        >
          <XMarkIcon {...chromeIcon} />
        </button>
      </div>
    </header>
  )
})

const SecondaryLeafBody = memo(function SecondaryLeafBody({
  agentId,
  session,
  slots,
}: {
  agentId: string
  session?: SessionListItem
  slots: SlotsService
}) {
  const entries = useSlotEntries(slots, 'chat-split-pane')
  const record = useMemo(
    () => ({
      id: agentId,
      title: session?.title ?? '',
      ...(session?.mascot ? { mascot: session.mascot } : {}),
      ...(session?.project ? { project: session.project } : {}),
      ...(session?.runtime ? { runtime: session.runtime } : {}),
      ...(session?.acp ? { acp: session.acp } : {}),
    }),
    [agentId, session],
  )
  return (
    <div className="chat-split-body fsdb-right-body" data-testid={`chat-split-body-${agentId}`}>
      {entries.map((entry) => {
        const extra = entry.props ? entry.props() : {}
        return (
          <RenderBoundary key={`${entry.id}:${agentId}`} label={`chat-split/${agentId}`}>
            <entry.Component {...extra} record={record} value={null} readOnly={false} />
          </RenderBoundary>
        )
      })}
    </div>
  )
})

const ChatSplitLeaf = memo(function ChatSplitLeaf({
  leaf,
  store,
  splitActive,
  isFocused,
  rectStyle,
  sessions,
  slots,
  primaryContent,
  onOpenInMain,
  onSplitRight,
  onSplitDown,
  onCloseLeaf,
  onCollapseAll,
}: {
  leaf: SplitLeafNode
  store: ChatSplitStore
  splitActive: boolean
  isFocused: boolean
  rectStyle: { left: string; top: string; width: string; height: string } | undefined
  sessions: SessionListItem[]
  slots: SlotsService
  primaryContent: ReactNode
  onOpenInMain: (agentId: string) => void
  onSplitRight: (leafId: string) => void
  onSplitDown: (leafId: string) => void
  onCloseLeaf: (leafId: string) => void
  onCollapseAll: () => void
}) {
  const isPrimary = leaf.id === ROOT_LEAF_ID
  const dropZone = useStore(store, (s) =>
    s.dropTarget?.leafId === leaf.id ? s.dropTarget.zone : null,
  )
  const leafAgentId = leaf.activeTab
  const session = useMemo(
    () => (leafAgentId ? sessions.find((item) => item.id === leafAgentId) : undefined),
    [leafAgentId, sessions],
  )

  const handleDragOver = (event: DragEvent<HTMLElement>) => {
    if (!hasAgentDragPayload(store, event)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    const rect = event.currentTarget.getBoundingClientRect()
    const zone = resolvePaneDropZone(event.clientX, event.clientY, rect)
    store.getState().setDropTarget({ leafId: leaf.id, zone })
  }

  const handleDragLeave = (event: DragEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      if (store.getState().dropTarget?.leafId === leaf.id) {
        store.getState().setDropTarget(null)
      }
    }
  }

  const handleDrop = (event: DragEvent<HTMLElement>) => {
    const agentId = extractDragAgentId(store, event)
    if (!agentId) return
    event.preventDefault()
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    const target = store.getState().dropTarget
    const zone =
      target?.leafId === leaf.id ? target.zone : resolvePaneDropZone(event.clientX, event.clientY, rect)
    const outcome = store.getState().dropAgentOnLeaf(agentId, leaf.id, zone)
    if (outcome?.kind === 'navigate') {
      onOpenInMain(outcome.agentId)
    }
  }

  return (
    <section
      className={`inspector-split-leaf is-flat chat-split-leaf${splitActive ? '' : ' is-single'}${isFocused ? ' is-focused' : ''}`}
      style={rectStyle}
      data-leaf-id={leaf.id}
      data-focused={isFocused ? 'true' : 'false'}
      data-testid={splitActive ? `chat-split-leaf-${leaf.id}` : 'chat-split-root'}
      onPointerDown={() => {
        if (splitActive && !isFocused) store.getState().focusLeaf(leaf.id)
      }}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isPrimary ? (
        primaryContent
      ) : (
        <>
          <SecondaryLeafHeader
            leafId={leaf.id}
            agentId={leafAgentId}
            session={session}
            onOpenInMain={onOpenInMain}
            onSplitRight={onSplitRight}
            onSplitDown={onSplitDown}
            onCloseLeaf={onCloseLeaf}
            onCollapseAll={onCollapseAll}
          />
          <SecondaryLeafBody agentId={leafAgentId} session={session} slots={slots} />
        </>
      )}
      <WorkbenchDropOverlay zone={dropZone} />
    </section>
  )
})

/**
 * 聊天区递归分栏舞台：
 * - 复用工作台 `workbench-split-tree.ts` 扁平矩形布局 + `WorkbenchSplitDividers` + `WorkbenchDropOverlay`。
 * - 单栏↔分栏↔多栏切换时，主分栏（`ROOT_LEAF_ID`）及所有存活子分栏保持稳定 React Fiber 与 key，不卸载重建。
 */
export const ChatSplitStage = memo(function ChatSplitStage({
  store,
  sessionSource,
  primaryAgentId,
  slots,
  onOpenInMain,
  children,
}: {
  store: ChatSplitStore
  sessionSource: SessionViewService | ReturnType<typeof bindSessionView>
  primaryAgentId: string | null
  slots: SlotsService
  onOpenInMain: (agentId: string) => void
  children: ReactNode
}) {
  const splitTree = useStore(store, (s) => s.splitTree)
  const focusedLeafId = useStore(store, (s) => s.focusedLeafId)
  const sessions = useSessionViewValue(sessionSource, (s) => s.sessions)
  const stageRef = useRef<HTMLDivElement>(null)
  const liveTreeRef = useRef(splitTree)

  useEffect(() => {
    liveTreeRef.current = splitTree
  }, [splitTree])

  useEffect(() => {
    store.getState().syncPrimaryAgent(primaryAgentId)
  }, [primaryAgentId, store])

  const layout = useMemo(() => computeSplitLayout(splitTree), [splitTree])
  const splitActive = isSplitTree(splitTree)

  const handleSplitRight = useCallback(
    (leafId: string) => {
      store.getState().splitLeafDuplicate(leafId, 'row', primaryAgentId)
    },
    [primaryAgentId, store],
  )
  const handleSplitDown = useCallback(
    (leafId: string) => {
      store.getState().splitLeafDuplicate(leafId, 'column', primaryAgentId)
    },
    [primaryAgentId, store],
  )
  const handleCloseLeaf = useCallback(
    (leafId: string) => {
      store.getState().closeLeaf(leafId)
    },
    [store],
  )
  const handleCollapseAll = useCallback(() => {
    store.getState().collapseAll()
  }, [store])
  const handleRatioChange = useCallback(
    (branchId: string, ratio: number) => {
      store.getState().setSplitRatio(branchId, ratio)
    },
    [store],
  )
  const handleRatioLive = useCallback((branchId: string, ratio: number) => {
    const el = stageRef.current
    if (!el) return
    const next = applySplitRatio(liveTreeRef.current, branchId, ratio)
    if (!sameSplitTree(liveTreeRef.current, next)) {
      liveTreeRef.current = next
      paintLiveChatSplitLayout(el, next)
    }
  }, [])
  const handleResizeStart = useCallback(() => {
    liveTreeRef.current = store.getState().splitTree
    stageRef.current?.classList.add('is-split-resizing')
  }, [store])
  const handleResizeEnd = useCallback(
    (branchId?: string, ratio?: number) => {
      stageRef.current?.classList.remove('is-split-resizing')
      if (branchId && ratio != null) {
        store.getState().setSplitRatio(branchId, ratio)
      }
    },
    [store],
  )

  return (
    <div
      ref={stageRef}
      className="inspector-stage is-flat-stage chat-split-stage"
      data-testid="chat-split-stage"
    >
      {layout.leaves.map(({ leaf, rect }) => (
        <ChatSplitLeaf
          key={leaf.id}
          leaf={leaf}
          store={store}
          splitActive={splitActive}
          isFocused={leaf.id === focusedLeafId}
          rectStyle={
            splitActive
              ? {
                  left: `${(rect.left * 100).toFixed(4)}%`,
                  top: `${(rect.top * 100).toFixed(4)}%`,
                  width: `${(rect.width * 100).toFixed(4)}%`,
                  height: `${(rect.height * 100).toFixed(4)}%`,
                }
              : undefined
          }
          sessions={sessions}
          slots={slots}
          primaryContent={children}
          onOpenInMain={onOpenInMain}
          onSplitRight={handleSplitRight}
          onSplitDown={handleSplitDown}
          onCloseLeaf={handleCloseLeaf}
          onCollapseAll={handleCollapseAll}
        />
      ))}
      {splitActive ? (
        <WorkbenchSplitDividers
          dividers={layout.dividers}
          stageRef={stageRef}
          onRatioChange={handleRatioChange}
          onRatioLive={handleRatioLive}
          onResizeStart={handleResizeStart}
          onResizeEnd={handleResizeEnd}
        />
      ) : null}
    </div>
  )
})
