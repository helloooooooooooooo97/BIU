import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type DragEvent, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { XMarkIcon } from '@heroicons/react/16/solid'
import { RenderBoundary } from '@biu/biu-ui/render-boundary'
import { useI18n } from '@biu/public-i18n/react'
import { useSlotEntries, type SlotsService } from '@biu/web-slots'
import {
  bindSessionView,
  useSessionViewValue,
  type SessionListItem,
  type SessionViewService,
} from '@biu/web-session-view'
import { ChatHeaderBreadcrumb, ChatHeaderMoreMenu } from './chat-session-title.tsx'
import { chromeIcon } from './chrome-icon.ts'
import {
  extractDragAgentId,
  extractDragLeafId,
  hasAgentDragPayload,
  hasLeafDragPayload,
  paintLiveChatSplitLayout,
  setLeafDragPayload,
  type ChatSplitStore,
} from './chat-split-store.ts'
import {
  ROOT_LEAF_ID,
  computeSplitLayout,
  findLeaf,
  isSplitTree,
  resolvePaneDropZone,
  sameSplitTree,
  setSplitRatio as applySplitRatio,
  type SplitLeafNode,
} from './workbench-split-tree.ts'
import {
  WorkbenchDropOverlay,
  WorkbenchSplitDividers,
} from './workbench-split-view.tsx'

const HEADER_INTERACTIVE_SELECTOR = [
  'button',
  'a',
  'input',
  'textarea',
  'select',
  'option',
  'label',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[contenteditable]:not([contenteditable="false"])',
  '[data-no-drag]',
].join(', ')

const HEADER_DRAG_ALLOWED_BUTTON_SELECTOR = 'button.chat-crumb-btn, button[data-leaf-drag-allowed]'

export function isHeaderInteractiveTarget(target: EventTarget | null): boolean {
  const element =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null
  if (!element) return false
  if (element.closest('[data-no-drag]')) return true
  const interactive = element.closest(HEADER_INTERACTIVE_SELECTOR)
  if (!interactive) return false
  return !interactive.matches(HEADER_DRAG_ALLOWED_BUTTON_SELECTOR)
}

export function useChatLeafHeaderDragProps({
  leafId,
  agentId,
  store,
  enabled,
}: {
  leafId: string
  agentId: string | null | undefined
  store: ChatSplitStore
  enabled: boolean
}) {
  const blockedByPointerRef = useRef(false)

  useEffect(() => {
    if (!enabled) blockedByPointerRef.current = false
  }, [enabled])

  const markPointerDown = useCallback((event: { target: EventTarget | null }) => {
    blockedByPointerRef.current = isHeaderInteractiveTarget(event.target)
  }, [])

  const clearPointerBlock = useCallback(() => {
    blockedByPointerRef.current = false
  }, [])

  const onDragStart = useCallback(
    (event: DragEvent<HTMLElement>) => {
      const blockedByPointer = blockedByPointerRef.current
      blockedByPointerRef.current = false
      if (!enabled || !agentId || blockedByPointer || isHeaderInteractiveTarget(event.target)) {
        event.preventDefault()
        return
      }
      store.getState().setDraggingLeaf(leafId, agentId)
      setLeafDragPayload(event.dataTransfer, leafId, agentId)
    },
    [agentId, enabled, leafId, store],
  )

  const onDragEnd = useCallback(() => {
    blockedByPointerRef.current = false
    store.getState().clearDrag()
  }, [store])

  return {
    draggable: enabled && Boolean(agentId),
    onPointerDownCapture: markPointerDown,
    onMouseDownCapture: markPointerDown,
    onPointerUpCapture: clearPointerBlock,
    onMouseUpCapture: clearPointerBlock,
    onDragStart,
    onDragEnd,
  }
}

const ChatLeafHeader = memo(function ChatLeafHeader({
  leafId,
  agentId,
  store,
  session,
  sessionView,
  useSessionView,
  localOnly,
  splitActive,
  onSelectAgent,
  onSplitRight,
  onSplitDown,
  onCloseLeaf,
  onCollapseAll,
  onOpenConfig,
}: {
  leafId: string
  agentId: string
  store: ChatSplitStore
  session?: SessionListItem
  sessionView: SessionViewService
  useSessionView: ReturnType<typeof bindSessionView>
  localOnly: boolean
  splitActive: boolean
  onSelectAgent: (leafId: string, agentId: string) => void
  onSplitRight: (leafId: string) => void
  onSplitDown: (leafId: string) => void
  onCloseLeaf: (leafId: string) => void
  onCollapseAll: () => void
  onOpenConfig?: (agentId: string) => void
}) {
  const { t } = useI18n('shell')
  const [renaming, setRenaming] = useState(false)
  const isDragging = useStore(store, (s) => s.draggingLeafId === leafId)
  const headerDragProps = useChatLeafHeaderDragProps({
    leafId,
    agentId,
    store,
    enabled: splitActive && !renaming,
  })

  useEffect(() => {
    setRenaming(false)
  }, [agentId])

  const handleSelect = useCallback(
    (nextAgentId: string) => {
      onSelectAgent(leafId, nextAgentId)
    },
    [leafId, onSelectAgent],
  )

  const handleCreate = useCallback(
    (projectPath?: string) => {
      void sessionView.newSession({ projectPath }).then((newId) => {
        if (newId) onSelectAgent(leafId, newId)
      })
    },
    [leafId, onSelectAgent, sessionView],
  )

  return (
    <header
      className={`chat-view-header chat-split-leaf-header${isDragging ? ' is-dragging' : ''}`}
      data-testid={`chat-split-drag-${leafId}`}
      data-biu-ignore
      {...headerDragProps}
    >
      <div className="chat-view-header-left min-w-0">
        <ChatHeaderBreadcrumb
          useSessionView={useSessionView}
          sessionView={sessionView}
          project={session?.project ?? null}
          targetAgentId={agentId}
          onSelectAgent={handleSelect}
          onCreateAgent={handleCreate}
          renaming={renaming}
          onRenameDone={() => setRenaming(false)}
        />
        <div className="chat-header-drag-space" aria-hidden="true" />
      </div>
      <div className="chat-view-header-right">
        <ChatHeaderMoreMenu
          useSessionView={useSessionView}
          sessionView={sessionView}
          localOnly={localOnly}
          targetAgentId={agentId}
          isSplit={splitActive}
          onSplitRight={() => onSplitRight(leafId)}
          onSplitDown={() => onSplitDown(leafId)}
          onCollapseSplits={splitActive ? onCollapseAll : undefined}
          onStartRename={() => setRenaming(true)}
          onOpenConfig={() => onOpenConfig?.(agentId)}
        />
        <button
          type="button"
          className="chat-view-header-expand"
          title={t('workbench.tabMenu.closePane')}
          aria-label={t('workbench.tabMenu.closePane')}
          data-testid={`chat-split-close-${leafId}`}
          data-no-drag=""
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
  focused,
}: {
  agentId: string
  session?: SessionListItem
  slots: SlotsService
  focused: boolean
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
    <div className="chat-split-body" data-testid={`chat-split-body-${agentId}`}>
      {entries.map((entry) => {
        const extra = entry.props ? entry.props() : {}
        const PaneComponent = entry.Component as unknown as ComponentType<Record<string, unknown>>
        return (
          <RenderBoundary key={`${entry.id}:${agentId}`} label={`chat-split/${agentId}`}>
            <PaneComponent {...extra} record={record} value={null} readOnly={false} focused={focused} />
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
  sessionView,
  useSessionView,
  localOnly,
  slots,
  primaryContent,
  onOpenInMain,
  onFocusAgent,
  onSelectAgent,
  onSplitRight,
  onSplitDown,
  onCloseLeaf,
  onCollapseAll,
  onOpenConfig,
}: {
  leaf: SplitLeafNode
  store: ChatSplitStore
  splitActive: boolean
  isFocused: boolean
  rectStyle: { left: string; top: string; width: string; height: string } | undefined
  sessions: SessionListItem[]
  sessionView: SessionViewService
  useSessionView: ReturnType<typeof bindSessionView>
  localOnly: boolean
  slots: SlotsService
  primaryContent: ReactNode
  onOpenInMain: (agentId: string) => void
  onFocusAgent?: (agentId: string, leafId: string) => void
  onSelectAgent: (leafId: string, agentId: string) => void
  onSplitRight: (leafId: string) => void
  onSplitDown: (leafId: string) => void
  onCloseLeaf: (leafId: string) => void
  onCollapseAll: () => void
  onOpenConfig?: (agentId: string) => void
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

  const activateLeaf = () => {
    const nextAgentId = store.getState().focusLeaf(leaf.id)
    if (nextAgentId) onFocusAgent?.(nextAgentId, leaf.id)
  }

  const handleDragOver = (event: DragEvent<HTMLElement>) => {
    if (!hasAgentDragPayload(store, event)) return
    const draggingLeafId = store.getState().draggingLeafId
    if (draggingLeafId && draggingLeafId === leaf.id) {
      if (store.getState().dropTarget?.leafId === leaf.id) {
        store.getState().setDropTarget(null)
      }
      return
    }
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = hasLeafDragPayload(store, event) ? 'move' : 'copy'
    }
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
    const sourceLeafId = extractDragLeafId(store, event)
    const rect = event.currentTarget.getBoundingClientRect()
    const target = store.getState().dropTarget
    const zone =
      target?.leafId === leaf.id ? target.zone : resolvePaneDropZone(event.clientX, event.clientY, rect)

    if (sourceLeafId) {
      event.preventDefault()
      event.stopPropagation()
      const outcome = store.getState().moveLeaf(sourceLeafId, leaf.id, zone)
      if (outcome?.rootAgentChanged) {
        onOpenInMain(outcome.rootAgentChanged)
        return
      }
      if (outcome?.kind === 'moved') {
        const nextFocusId = store.getState().focusedLeafId
        const nextAgentId = store.getState().focusLeaf(nextFocusId)
        if (nextAgentId) onFocusAgent?.(nextAgentId, nextFocusId)
      }
      return
    }

    const agentId = extractDragAgentId(store, event)
    if (!agentId) return
    event.preventDefault()
    event.stopPropagation()
    const outcome = store.getState().dropAgentOnLeaf(agentId, leaf.id, zone)
    if (outcome?.kind === 'navigate') {
      onOpenInMain(outcome.agentId)
    } else if (outcome?.kind === 'updated') {
      const nextAgentId = store.getState().focusLeaf(store.getState().focusedLeafId)
      if (nextAgentId) onFocusAgent?.(nextAgentId, store.getState().focusedLeafId)
    }
  }

  return (
    <section
      className={`inspector-split-leaf is-flat chat-split-leaf${splitActive ? '' : ' is-single'}${isFocused ? ' is-focused' : ''}`}
      style={rectStyle}
      data-leaf-id={leaf.id}
      data-focused={isFocused ? 'true' : 'false'}
      data-testid={splitActive ? `chat-split-leaf-${leaf.id}` : 'chat-split-root'}
      onPointerDownCapture={activateLeaf}
      onFocusCapture={activateLeaf}
      onDragEnter={handleDragOver}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isPrimary ? (
        primaryContent
      ) : (
        <>
          <ChatLeafHeader
            leafId={leaf.id}
            agentId={leafAgentId}
            store={store}
            session={session}
            sessionView={sessionView}
            useSessionView={useSessionView}
            localOnly={localOnly}
            splitActive={splitActive}
            onSelectAgent={onSelectAgent}
            onSplitRight={onSplitRight}
            onSplitDown={onSplitDown}
            onCloseLeaf={onCloseLeaf}
            onCollapseAll={onCollapseAll}
            onOpenConfig={onOpenConfig}
          />
          <SecondaryLeafBody agentId={leafAgentId} session={session} slots={slots} focused={isFocused} />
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
 * - 所有分栏使用相同的面包屑（窄空间优先收缩父级保叶节点）与更多菜单，不区分主次。
 */
export const ChatSplitStage = memo(function ChatSplitStage({
  store,
  sessionSource,
  sessionView,
  useSessionView,
  localOnly = false,
  primaryAgentId,
  slots,
  onOpenInMain,
  onFocusAgent,
  onOpenConfig,
  children,
}: {
  store: ChatSplitStore
  sessionSource: SessionViewService | ReturnType<typeof bindSessionView>
  sessionView: SessionViewService
  useSessionView: ReturnType<typeof bindSessionView>
  localOnly?: boolean
  primaryAgentId: string | null
  slots: SlotsService
  onOpenInMain: (agentId: string) => void
  onFocusAgent?: (agentId: string, leafId: string) => void
  onOpenConfig?: (agentId: string) => void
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

  useEffect(() => {
    // 仅在 sessions 列表已加载（非空）后才清理真正被删除的副分栏代理，冷启动加载期间绝不误清分栏
    if (sessions.length === 0) return
    const validIds = new Set<string>()
    for (const item of sessions) {
      if (item.id) validIds.add(item.id)
    }
    if (primaryAgentId) validIds.add(primaryAgentId)
    store.getState().pruneMissingAgents(validIds)
  }, [primaryAgentId, sessions, store])

  const layout = useMemo(() => computeSplitLayout(splitTree), [splitTree])
  const splitActive = isSplitTree(splitTree)

  const handleSelectAgent = useCallback(
    (leafId: string, nextAgentId: string) => {
      const prevRootAgent = findLeaf(store.getState().splitTree, ROOT_LEAF_ID)?.activeTab || ''
      const nextTree = store.getState().setLeafAgent(leafId, nextAgentId)
      if (!nextTree) return
      const nextRootAgent = findLeaf(nextTree, ROOT_LEAF_ID)?.activeTab || ''
      if (nextRootAgent && nextRootAgent !== prevRootAgent) {
        onOpenInMain(nextRootAgent)
        return
      }
      onFocusAgent?.(nextAgentId, store.getState().focusedLeafId)
    },
    [onFocusAgent, onOpenInMain, store],
  )
  const handleSplitRight = useCallback(
    (leafId: string) => {
      const candidates = sessionView.get().sessions.map((item) => item.id)
      store.getState().splitLeafDuplicate(leafId, 'row', candidates)
    },
    [sessionView, store],
  )
  const handleSplitDown = useCallback(
    (leafId: string) => {
      const candidates = sessionView.get().sessions.map((item) => item.id)
      store.getState().splitLeafDuplicate(leafId, 'column', candidates)
    },
    [sessionView, store],
  )
  const handleCloseLeaf = useCallback(
    (leafId: string) => {
      const nextTree = store.getState().closeLeaf(leafId)
      if (!nextTree) return
      const nextFocusId = store.getState().focusedLeafId
      const rootLeaf = layout.leaves.find((item) => item.leaf.id === ROOT_LEAF_ID)?.leaf
      const nextRootLeaf = computeSplitLayout(nextTree).leaves.find((item) => item.leaf.id === ROOT_LEAF_ID)?.leaf
      if (leafId === ROOT_LEAF_ID && nextRootLeaf?.activeTab && nextRootLeaf.activeTab !== rootLeaf?.activeTab) {
        onOpenInMain(nextRootLeaf.activeTab)
      }
      const nextFocusedAgent = store.getState().focusLeaf(nextFocusId)
      if (nextFocusedAgent) onFocusAgent?.(nextFocusedAgent, nextFocusId)
    },
    [layout.leaves, onFocusAgent, onOpenInMain, store],
  )
  const handleCollapseAll = useCallback(() => {
    const nextTree = store.getState().collapseAll()
    const rootLeaf = computeSplitLayout(nextTree).leaves[0]?.leaf
    if (rootLeaf?.activeTab && rootLeaf.activeTab !== primaryAgentId) {
      onOpenInMain(rootLeaf.activeTab)
    }
    if (rootLeaf?.activeTab) {
      onFocusAgent?.(rootLeaf.activeTab, ROOT_LEAF_ID)
    }
  }, [onFocusAgent, onOpenInMain, primaryAgentId, store])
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
          sessionView={sessionView}
          useSessionView={useSessionView}
          localOnly={localOnly}
          slots={slots}
          primaryContent={children}
          onOpenInMain={onOpenInMain}
          onFocusAgent={onFocusAgent}
          onSelectAgent={handleSelectAgent}
          onSplitRight={handleSplitRight}
          onSplitDown={handleSplitDown}
          onCloseLeaf={handleCloseLeaf}
          onCollapseAll={handleCollapseAll}
          onOpenConfig={onOpenConfig}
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
