import { onAppEvent } from '@biu/web-client/app-events'
import {
  getAgentStatusesSnapshot,
  isAgentStateActive,
  subscribeAgentStatuses,
} from '@biu/web-client/agent-status'
import {
  closeChatInlineTerminal,
  getChatInlineTerminal,
  subscribeChatInlineTerminals,
} from '@biu/web-client/chat-terminal-mode'
import { HeadlessDialog } from '@biu/biu-ui/headless-dialog'
import { useT } from '@biu/public-i18n/react'
import './locales/index.ts'
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  getChatOverlay,
  subscribeChatOverlay,
  closeChatOverlay,
  setOverlayThread,
} from './chat-overlay.ts'
import { useLocation, useNavigate } from 'react-router-dom'
import type { Context } from 'cordis'
import type { SlotProps, SlotsService } from '@biu/web-slots'
import { useSlotEntries } from '@biu/web-slots'
import { bindSnapshot, useSnapshotValue, type SnapshotService } from './snapshot/index.ts'
import {
  bindSessionView,
  getSidebarPersist,
  isWorkbenchAppPath,
  parseAppPath,
  sessionAppPath,
  useSessionViewValue,
  setSidebarPersist,
  SIDEBAR_PERSIST,
  type SessionViewService,
} from '@biu/web-session-view'
import { bindProjectView, type ProjectViewService } from '@biu/web-slots/project-view'
import {
  bindAppModules,
  bindAppModulesNavReady,
  moduleIdFromPath,
  useAppModulesNavReadyValue,
  useAppModulesValue,
  type AppModule,
  type AppModulesService,
} from '@biu/web-slots/app-modules'
import { ChatHeaderBreadcrumb, ChatHeaderMoreMenu } from './chat-session-title.tsx'
import { ChatSplitStage, useChatLeafHeaderDragProps } from './chat-split-pane.tsx'
import {
  chatSplitStore,
  findLeafByAgent,
  getFocusedSplitAgentId,
  resolveActiveSplitSessionRoute,
  resolveColdStartSplitPrimaryAgent,
} from './chat-split-store.ts'
import { ROOT_LEAF_ID, findLeaf, isSplitTree } from './workbench-split-tree.ts'
import { useStore } from 'zustand'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { AuthGate } from './shell-auth-gate.tsx'
import { getThemeVersion, readLayout, subscribeTheme } from './theme.ts'
import { ShellDataService } from './data-bridge.ts'
import { chromeIcon } from './chrome-icon.ts'
import { ChatDockStack, ChatStage } from '@biu/biu-ui/chat-pane'
import { TimelineGanttIcon } from '@biu/biu-ui/timeline-icon'
import {
  PluginModuleStage,
  ShellChannelStagePane,
  ShellChannelsHeader,
  ShellDanceStage,
  ShellLeftSidebarPane,
  ShellSearchPortal,
  ShellSessionConfigModal,
} from './shell-dock-pins.tsx'
import {
  ShellSettingsMcp,
  ShellSettingsNav,
  ShellSettingsOtherPane,
  ShellSettingsShortcuts,
  useObservabilityWorkbenchBridge,
  useRegisterObservabilityWorkbenchTab,
  useShellSettings,
} from './shell-settings-panes.tsx'
import { useShellLayout } from './use-shell-layout.ts'
import {
  useShellBootstrap,
  useShellChatTarget,
  useShellEventBridges,
  useShellSearchState,
} from './use-shell-workspace-sync.ts'
import { GlobalUiAnnotatorOverlay } from './ui-annotator/ui-annotator-overlay.tsx'
import {
  ChevronDoubleLeftIcon,
  ChevronDoubleRightIcon,
  ArrowsPointingOutIcon,
  MinusIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'

export {
  isAgentSwitchHotkey,
  parseDirectCollectionReveal,
  parseDirectWorkbenchReveal,
  parseLegacyDatabaseReveal,
} from './shell-route-utils.ts'
import { parseDirectWorkbenchReveal } from './shell-route-utils.ts'

const OverlayChatWindow = lazy(() => import('./overlay-window.tsx').then((m) => ({ default: m.OverlayChatWindow })))
const Workbench = lazy(() => import('./workbench.tsx').then((m) => ({ default: m.Workbench })))

export const name = 'shell'
export const inject = ['slots', 'snapshot', 'sessionView', 'projectView', 'appModules']

const CHAT_COLLAPSED_PERSIST_KEY = 'biu.shell.chat.collapsed'

type AgentMainView = 'chat' | 'trajectory'

const SubViewAgentCrumbMascot = memo(function SubViewAgentCrumbMascot({
  sessionSource,
  agentId,
  identity,
}: {
  sessionSource: SessionViewService | ReturnType<typeof bindSessionView>
  agentId: string
  identity: ReturnType<typeof resolveSessionMascot>
}) {
  const viewStatus = useSessionViewValue(sessionSource, (state) => (agentId ? state.agentStates?.[agentId] : undefined))
  const storeStatus = useSyncExternalStore(
    subscribeAgentStatuses,
    () => (agentId ? getAgentStatusesSnapshot().get(agentId)?.state : undefined),
    () => undefined,
  )
  const effectiveStatus = viewStatus ?? storeStatus
  return (
    <SidebarMascot
      size={16}
      agentId={agentId}
      identity={identity}
      status={effectiveStatus}
      busy={isAgentStateActive(effectiveStatus)}
      animate={false}
      title=""
    />
  )
})

/** 主区承载 Agent 对话、轨迹与用量（原地切换）；悬浮形态可挂到任意页面最顶层。 */
const AgentMainPanels = memo(function AgentMainPanels({
  renderSlot,
  slots,
  agentId,
  focused = true,
  header,
  showCenter,
  agentView = 'chat',
}: {
  renderSlot: SlotProps['renderSlot']
  slots: SlotsService
  agentId?: string | null
  focused?: boolean
  header: ReactNode
  showCenter: boolean
  agentView?: AgentMainView
}) {
  const overlayOpen = useSyncExternalStore(subscribeChatOverlay, getChatOverlay, () => false)
  const getInlineTerminalSnapshot = useCallback(() => getChatInlineTerminal(agentId), [agentId])
  const inlineTerminal = useSyncExternalStore(
    subscribeChatInlineTerminals,
    getInlineTerminalSnapshot,
    getInlineTerminalSnapshot,
  )
  const inlineTerminalEntries = useSlotEntries(slots, 'chat-inline-terminal')
  const showInlineTerminal = Boolean(
    agentView === 'chat' && inlineTerminal?.active && inlineTerminalEntries.length > 0,
  )
  const handleBackToChat = useCallback(() => {
    if (inlineTerminal?.agentId) closeChatInlineTerminal(inlineTerminal.agentId)
  }, [inlineTerminal?.agentId])
  const [overlayMounted, setOverlayMounted] = useState(false)
  const [heldCenter, setHeldCenter] = useState(showCenter)
  if (showCenter && !heldCenter) setHeldCenter(true)
  useEffect(() => {
    setOverlayMounted(true)
  }, [])
  const stageRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!overlayOpen) return
    const el = stageRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [overlayOpen])

  const mountCenter = (showCenter || heldCenter) && !overlayOpen
  const overlayNode =
    overlayMounted && overlayOpen && !showCenter
      ? createPortal(
          <Suspense fallback={null}>
            <OverlayChatWindow
              header={header}
              thread={
                <ChatStage variant="pane" stageRef={stageRef}>
                  {renderSlot('stage')}
                </ChatStage>
              }
              dock={
                <ChatDockStack>
                  {renderSlot('dock')}
                  {renderSlot('composer')}
                </ChatDockStack>
              }
            />
          </Suspense>,
          document.body,
        )
      : null

  if (!mountCenter) return overlayNode

  return (
    <>
      <div
        className="relative flex min-h-0 w-full flex-1 flex-col overflow-hidden"
        aria-hidden={!showCenter}
        inert={showCenter ? undefined : true}
        data-testid="agent-center"
      >
        {agentView === 'trajectory' ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="agent-stage-trajectory">
            {renderSlot('trajectory')}
          </div>
        ) : showInlineTerminal && inlineTerminal ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="agent-stage-terminal">
            {inlineTerminalEntries.map((entry) => {
              const extra = entry.props ? entry.props() : {}
              const InlineTerminalComp = entry.Component as unknown as ComponentType<Record<string, unknown>>
              return (
                <InlineTerminalComp
                  key={`${entry.id}:${inlineTerminal.agentId}:${inlineTerminal.paneId}`}
                  {...extra}
                  paneId={inlineTerminal.paneId}
                  agentId={inlineTerminal.agentId}
                  active={showCenter}
                  focused={showCenter && focused}
                  onBackToChat={handleBackToChat}
                />
              )
            })}
          </div>
        ) : (
          <div className="absolute inset-0 z-1 flex min-h-0 overflow-hidden">
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <ChatStage variant="center">{renderSlot('stage')}</ChatStage>
              <div className="chat-composer-dock pointer-events-none absolute inset-x-0 bottom-0 bg-transparent px-[var(--biu-pad-page)] pb-[calc(1rem+5px)]">
                <ChatDockStack>
                  {renderSlot('dock')}
                  {renderSlot('composer')}
                </ChatDockStack>
              </div>
              {renderSlot('stage-aside')}
            </div>
          </div>
        )}
      </div>
      {overlayNode}
    </>
  )
})

export function getAppRouteKey(pathname: string, pluginModules: AppModule[] = []): string {
  const route = parseAppPath(pathname, pluginModules)
  if (route.kind === 'auth' || route.kind === 'channel') {
    return `${route.kind}:${pathname}`
  }
  return JSON.stringify(route)
}

function Shell(props: SlotProps) {
  const t = useT('shell')
  const useSnapshot = props.useSnapshot as ReturnType<typeof bindSnapshot>
  const useSessionView = props.useSessionView as ReturnType<typeof bindSessionView>
  const useAppModules = props.useAppModules as ReturnType<typeof bindAppModules>
  const useAppModulesNavReady = props.useAppModulesNavReady as ReturnType<typeof bindAppModulesNavReady> | undefined
  const appModules = props.appModules as AppModulesService
  const sessionView = props.sessionView as SessionViewService
  const projectView = props.projectView as ProjectViewService
  const slots = props.slots as SlotsService
  const navigate = useNavigate()
  const location = useLocation()
  const modules = useAppModulesValue(appModules ?? useAppModules)
  const navReady = useAppModulesNavReadyValue(useAppModulesNavReady ? (appModules ?? useAppModulesNavReady) : null)
  const pluginModules = useMemo(() => modules.filter((item) => item.id !== 'agent'), [modules])
  const sessionSource = sessionView ?? useSessionView
  const agentId = useSessionViewValue(sessionSource, (state) => state.agentId)
  const firstAgentId = useSessionViewValue(sessionSource, (state) => state.sessions[0]?.id ?? '')
  const overlayOpen = useSyncExternalStore(subscribeChatOverlay, getChatOverlay, () => false)
  const collections = useSnapshotValue(useSnapshot, (state) => state.collections)
  const project = useSessionViewValue(sessionSource, (state) => {
    if (state.project?.name) return state.project
    const id = state.agentId
    if (!id) return undefined
    return state.sessions.find((item) => item.id === id)?.project
  })
  const focusCallId = useSessionViewValue(sessionSource, (state) => state.focusCallId)
  const [configOpen, setConfigOpen] = useState(false)
  const [configTargetAgentId, setConfigTargetAgentId] = useState<string | null>(null)
  const [renamingTitle, setRenamingTitle] = useState(false)

  useEffect(() => {
    setRenamingTitle(false)
  }, [agentId])

  useEffect(() => {
    return onAppEvent('biu:open-agent-config', (detail) => {
      const targetId = String(detail?.agentId ?? '').trim()
      if (!targetId) return
      setConfigTargetAgentId(targetId)
      setConfigOpen(true)
    })
  }, [])

  useShellBootstrap()
  const {
    settingsOpen,
    setSettingsOpen,
    settingsTab,
    setSettingsTab,
    workspaceLocation,
    isSuperAdmin,
    openSettings,
  } = useShellSettings()
  useRegisterObservabilityWorkbenchTab(slots, isSuperAdmin)
  useObservabilityWorkbenchBridge({ hasOpsAccess: isSuperAdmin, setSettingsOpen })
  const { searchOpen, searchFocusSeq, openSearch, closeSearch } = useShellSearchState()

  const themeVersion = useSyncExternalStore(subscribeTheme, getThemeVersion, () => 0)
  const inspectorOnLeft = themeVersion >= 0 && readLayout() === 'inspector-left'
  const [inspectorOpen, setInspectorOpen] = useState(() => getSidebarPersist(SIDEBAR_PERSIST.inspectorOpen) !== '0')
  const [chatCollapsed, setChatCollapsed] = useState(() => getSidebarPersist(CHAT_COLLAPSED_PERSIST_KEY) === '1')
  const applyChatCollapsed = useCallback((next: boolean) => {
    setChatCollapsed(next)
    setSidebarPersist(CHAT_COLLAPSED_PERSIST_KEY, next ? '1' : '0')
  }, [])
  const expandChatPane = useCallback(() => {
    applyChatCollapsed(false)
  }, [applyChatCollapsed])
  const handleSetInspectorOpen = useCallback((next: boolean) => {
    setInspectorOpen(next)
  }, [])

  const activeModule = moduleIdFromPath(location.pathname, pluginModules)
  const appRoute = parseAppPath(location.pathname, pluginModules)
  const showChatSidebar = activeModule === 'agent'
  const [visitedChatSidebar, setVisitedChatSidebar] = useState(showChatSidebar)
  if (showChatSidebar && !visitedChatSidebar) setVisitedChatSidebar(true)

  const leftPane =
    showChatSidebar ||
    appRoute.kind === 'collection-view' ||
    appRoute.kind === 'record' ||
    appRoute.kind === 'module'

  const {
    shellRef,
    leftDrawerOpen,
    inspectorWidth,
    sidebarNarrow,
    leftHidden,
    inspectorVisible,
    inspectorOverlay,
    inspectorFullOverlay,
    closeLeftDrawer,
    collapseSidebar,
    expandSidebar,
    onSidebarWidthChange,
    onSidebarWidthLive,
    closeWorkbench,
    toggleInspector,
    onInspectorWidthChange,
    onInspectorWidthLive,
  } = useShellLayout({
    leftPane,
    locationPathname: location.pathname,
    settingsOpen,
    searchOpen,
    configOpen,
    inspectorOpen,
    chatCollapsed,
    onSetInspectorOpen: handleSetInspectorOpen,
    applyChatCollapsed,
  })

  const canCollapseChat = inspectorVisible && !inspectorOverlay
  const chatHidden = canCollapseChat && chatCollapsed
  // 当工作台紧贴屏幕最左边（用户显式切到 inspector-left 且工作台展开、聊天已折叠、或窄屏全宽浮层）时，
  // 展开左侧边栏按钮 (») 放在工作台左上角，而不是中间偏右的聊天左上角。
  const sidebarExpandOnWorkbench =
    leftHidden &&
    inspectorVisible &&
    (inspectorFullOverlay || (!inspectorOverlay && (inspectorOnLeft || chatHidden)))
  const sidebarExpandOnChat = leftHidden && !sidebarExpandOnWorkbench

  const {
    setActiveChatTarget,
    routeAgentId,
    routeChannelId,
    primaryChatPathname,
    agentHref,
    targetAgentHref,
    activeAgentView,
    currentAgentSession,
    currentAgentTitle,
    closeAgentSubView,
  } = useShellChatTarget({
    appRoute,
    agentId,
    firstAgentId,
    locationSearch: location.search,
    sessionSource,
    sessionView,
    navigate,
    applyChatCollapsed,
  })
  const channelStageEntries = useSlotEntries(slots, 'channel-stage')

  useShellEventBridges({
    activeModule,
    activeAgentView,
    routeChannelId,
    routeAgentId,
    agentId,
    focusCallId,
    project,
    targetAgentHref,
    locationPathname: location.pathname,
    collections,
    pluginModules,
    navigate,
    sessionView,
    projectView,
    applyChatCollapsed,
    setActiveChatTarget,
  })

  const prevChatTargetKeyRef = useRef<string>(
    appRoute.kind === 'channel'
      ? `channel:${appRoute.channelId}`
      : appRoute.kind === 'session'
        ? `session:${appRoute.agentId}`
        : '',
  )
  useEffect(() => {
    // 工作台内部路由切换（/w/...、/agents/:id/w/...，如打开右侧分栏或切换记录）绝不被动弹出已收起的聊天窗口；
    // 仅当真正切换到新的会话 (/agents/:newId) 或频道 (/channels/:id) 时才展开聊天。
    if (isWorkbenchAppPath(location.pathname)) return
    const nextRoute = parseAppPath(location.pathname, pluginModules)
    const nextKey =
      nextRoute.kind === 'channel'
        ? `channel:${nextRoute.channelId}`
        : nextRoute.kind === 'session'
          ? `session:${nextRoute.agentId}`
          : ''
    if (!nextKey || nextKey === prevChatTargetKeyRef.current) return
    prevChatTargetKeyRef.current = nextKey
    applyChatCollapsed(false)
  }, [applyChatCollapsed, location.pathname, pluginModules])

  const lastAppliedRouteKeyRef = useRef<string>('')
  const lastAppliedSessionViewRef = useRef(sessionView)

  // 单向：URL → sessionView。插件还没挂上时不要把未知模块路径当成首页。
  useEffect(() => {
    if (lastAppliedSessionViewRef.current !== sessionView) {
      lastAppliedSessionViewRef.current = sessionView
      lastAppliedRouteKeyRef.current = ''
    }
    const waitingOnNav =
      !navReady &&
      location.pathname !== '/' &&
      !location.pathname.startsWith('/w/') &&
      !location.pathname.startsWith('/agents/') &&
      !location.pathname.startsWith('/channels/') &&
      !parseDirectWorkbenchReveal(location.pathname)
    if (waitingOnNav) return
    const route = parseAppPath(location.pathname, pluginModules)
    const routeKey = getAppRouteKey(location.pathname, pluginModules)
    if (route.kind === 'auth' || route.kind === 'channel') {
      lastAppliedRouteKeyRef.current = routeKey
      return
    }
    if (lastAppliedRouteKeyRef.current === routeKey) return
    lastAppliedRouteKeyRef.current = routeKey
    const splitState = chatSplitStore.getState()
    if (!sessionView.get().agentId) {
      const coldStart = resolveColdStartSplitPrimaryAgent(splitState, route)
      if (coldStart) {
        if (coldStart.focusLeafId && splitState.focusedLeafId !== coldStart.focusLeafId) {
          chatSplitStore.getState().focusLeaf(coldStart.focusLeafId)
        }
        if (route.kind !== 'session') {
          setActiveChatTarget({ kind: 'session', id: coldStart.rootAgent })
        }
        const targetRoute =
          route.kind === 'session'
            ? { ...route, agentId: coldStart.rootAgent }
            : ({ kind: 'session', agentId: coldStart.rootAgent, view: 'chat' } as const)
        void sessionView.applyRoute(targetRoute).catch(() => {
          if (lastAppliedRouteKeyRef.current === routeKey) {
            lastAppliedRouteKeyRef.current = ''
          }
          if (route.kind !== 'session') {
            void sessionView.applyRoute(route).catch(() => undefined)
          }
        })
        return
      }
    } else {
      const splitRouteAction = resolveActiveSplitSessionRoute(splitState, route)
      if (splitRouteAction?.action === 'focus-secondary') {
        if (splitState.focusedLeafId !== splitRouteAction.leafId) {
          chatSplitStore.getState().focusLeaf(splitRouteAction.leafId)
        }
        return
      }
      if (splitRouteAction?.action === 'focus-root') {
        chatSplitStore.getState().focusLeaf(splitRouteAction.leafId)
      }
    }
    void sessionView.applyRoute(route).catch(() => {
      if (lastAppliedRouteKeyRef.current === routeKey) {
        lastAppliedRouteKeyRef.current = ''
      }
    })
  }, [location.pathname, navReady, sessionView, appModules.version()])

  useEffect(() => {
    if (!overlayOpen) return
    void sessionView.ensureSessionThread()
  }, [overlayOpen, sessionView])

  useEffect(() => {
    if (activeModule !== 'agent') return
    void sessionView.ensureSessionThread()
  }, [activeModule, sessionView])

  useEffect(() => {
    return onAppEvent('biu:agent-missing', (detail) => {
      const id = String(detail?.agentId ?? '')
      if (!id) return
      const nextTree = chatSplitStore.getState().removeAgentLeaves(id)
      const prefix = sessionAppPath(id)
      const path = location.pathname
      if (path === prefix || path.startsWith(`${prefix}/`)) {
        const fallbackAgent = nextTree ? getFocusedSplitAgentId(chatSplitStore.getState()) : null
        navigate(fallbackAgent ? sessionAppPath(fallbackAgent) : '/', { replace: true })
      }
    })
  }, [location.pathname, navigate])

  const chatIsSplit = useStore(chatSplitStore, (s) => isSplitTree(s.splitTree))
  const chatFocusedLeafId = useStore(chatSplitStore, (s) => s.focusedLeafId)
  const rootSplitAgentId = useStore(chatSplitStore, (s) =>
    isSplitTree(s.splitTree) ? (findLeaf(s.splitTree, ROOT_LEAF_ID)?.activeTab?.trim() || null) : null,
  )
  const focusedSplitAgentId = useStore(chatSplitStore, (s) =>
    isSplitTree(s.splitTree) ? getFocusedSplitAgentId(s) : null,
  )
  const routeAgentInSecondaryLeaf = useStore(chatSplitStore, (s) => {
    if (!routeAgentId || !isSplitTree(s.splitTree)) return false
    const leaf = findLeafByAgent(s.splitTree, routeAgentId)
    return Boolean(leaf && leaf.id !== ROOT_LEAF_ID)
  })
  const splitStagePrimaryAgentId =
    agentId ??
    (chatIsSplit &&
    rootSplitAgentId &&
    (!routeAgentId ||
      routeAgentInSecondaryLeaf ||
      (chatFocusedLeafId !== ROOT_LEAF_ID && focusedSplitAgentId && focusedSplitAgentId === routeAgentId))
      ? rootSplitAgentId
      : routeAgentId)
  const effectiveGlobalAgentId = chatIsSplit && focusedSplitAgentId ? focusedSplitAgentId : (routeAgentId ?? agentId)
  const handleChatSplitRight = useCallback(() => {
    const candidates = sessionView.get().sessions.map((item) => item.id)
    chatSplitStore.getState().splitLeafDuplicate(ROOT_LEAF_ID, 'row', candidates)
  }, [sessionView])
  const handleChatSplitDown = useCallback(() => {
    const candidates = sessionView.get().sessions.map((item) => item.id)
    chatSplitStore.getState().splitLeafDuplicate(ROOT_LEAF_ID, 'column', candidates)
  }, [sessionView])
  const handleChatCollapseSplits = useCallback(() => {
    const nextTree = chatSplitStore.getState().collapseAll()
    const keepId = getFocusedSplitAgentId({ splitTree: nextTree, focusedLeafId: ROOT_LEAF_ID })
    if (keepId && keepId !== agentId) {
      applyChatCollapsed(false)
      navigate(sessionAppPath(keepId))
    }
  }, [agentId, applyChatCollapsed, navigate])
  const handleOpenSplitAgentInMain = useCallback(
    (targetAgentId: string) => {
      if (!targetAgentId) return
      if (isSplitTree(chatSplitStore.getState().splitTree)) {
        chatSplitStore.getState().syncPrimaryAgent(targetAgentId)
      }
      applyChatCollapsed(false)
      navigate(sessionAppPath(targetAgentId))
    },
    [applyChatCollapsed, navigate],
  )
  const handleFocusSplitAgent = useCallback(
    (targetAgentId: string) => {
      if (!targetAgentId) return
      const splitState = chatSplitStore.getState()
      if (!isSplitTree(splitState.splitTree)) return
      const nextPath = sessionAppPath(targetAgentId)
      if (location.pathname === nextPath) return
      const rootAgent = findLeaf(splitState.splitTree, ROOT_LEAF_ID)?.activeTab?.trim() || ''
      const shouldSyncPrimary = targetAgentId === rootAgent && sessionView.get().agentId !== rootAgent
      if (!shouldSyncPrimary) {
        lastAppliedRouteKeyRef.current = getAppRouteKey(nextPath, pluginModules)
      }
      navigate(nextPath, { replace: true })
    },
    [location.pathname, navigate, pluginModules, sessionView],
  )
  const handleClosePrimarySplitLeaf = useCallback(() => {
    const beforeRoot = getFocusedSplitAgentId({
      splitTree: chatSplitStore.getState().splitTree,
      focusedLeafId: ROOT_LEAF_ID,
    })
    const nextTree = chatSplitStore.getState().closeLeaf(ROOT_LEAF_ID)
    if (!nextTree) return
    const nextRoot = getFocusedSplitAgentId({ splitTree: nextTree, focusedLeafId: ROOT_LEAF_ID })
    if (nextRoot && nextRoot !== beforeRoot) {
      handleOpenSplitAgentInMain(nextRoot)
    }
  }, [handleOpenSplitAgentInMain])
  const handleOpenSplitConfig = useCallback(
    (targetId: string) => {
      setConfigTargetAgentId(targetId || null)
      setConfigOpen(true)
    },
    [setConfigOpen, setConfigTargetAgentId],
  )

  const isPrimaryDragging = useStore(chatSplitStore, (s) => s.draggingLeafId === ROOT_LEAF_ID)
  const primaryLeafFocused = useStore(chatSplitStore, (s) => s.focusedLeafId === ROOT_LEAF_ID)
  const primaryHeaderDragProps = useChatLeafHeaderDragProps({
    leafId: ROOT_LEAF_ID,
    agentId: splitStagePrimaryAgentId,
    store: chatSplitStore,
    enabled: chatIsSplit && !renamingTitle,
  })

  const chatHeader = (
    <header
      className={`chat-view-header${chatIsSplit ? ' chat-split-leaf-header' : ''}${isPrimaryDragging ? ' is-dragging' : ''}`}
      data-testid={chatIsSplit ? `chat-split-drag-${ROOT_LEAF_ID}` : undefined}
      data-biu-ignore
      {...primaryHeaderDragProps}
    >
      <div className="chat-view-header-left min-w-0">
        {sidebarExpandOnChat ? (
          <button
            type="button"
            className="chat-view-header-expand"
            title={t('shell.expandLeftSidebar')}
            aria-label={t('shell.expandLeftSidebar')}
            data-testid="header-sidebar-expand"
            data-no-drag=""
            onClick={expandSidebar}
          >
            <ChevronDoubleRightIcon {...chromeIcon} />
          </button>
        ) : null}
        {activeAgentView !== 'chat' ? (
          <nav
            className="flex min-w-0 items-center gap-1"
            aria-label={t('shell.breadcrumbAria')}
            data-testid="agent-view-breadcrumb"
          >
            <button
              type="button"
              data-testid="agent-breadcrumb-parent"
              data-leaf-drag-allowed=""
              className="inline-flex h-7 max-w-[220px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-1.5 text-[13.5px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              title={t('shell.backTo', { title: currentAgentTitle })}
              onClick={closeAgentSubView}
            >
              {currentAgentSession ? (
                <SubViewAgentCrumbMascot
                  sessionSource={sessionView ?? useSessionView}
                  agentId={currentAgentSession.id}
                  identity={resolveSessionMascot(currentAgentSession.id, currentAgentSession.mascot)}
                />
              ) : null}
              <span className="truncate">{currentAgentTitle}</span>
            </button>
            <span className="shrink-0 select-none text-[13px] text-(--biu-color-text-subtle)" aria-hidden>
              /
            </span>
            <span
              className="inline-flex min-w-0 items-center gap-1.5 px-1 text-[13.5px] font-semibold text-(--biu-color-text)"
              data-testid="agent-view-crumb"
            >
              <TimelineGanttIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
              <span className="truncate">{t('shell.trajectory')}</span>
            </span>
          </nav>
        ) : (
          <ChatHeaderBreadcrumb
            useSessionView={useSessionView}
            sessionView={sessionView}
            project={project}
            targetAgentId={agentId}
            onSelectAgent={handleOpenSplitAgentInMain}
            renaming={renamingTitle}
            onRenameDone={() => setRenamingTitle(false)}
          />
        )}
        <div className="chat-header-drag-space" aria-hidden="true" />
      </div>
      <div className="chat-view-header-right">
        <ChatHeaderMoreMenu
          useSessionView={useSessionView}
          sessionView={sessionView}
          localOnly={workspaceLocation === 'device'}
          targetAgentId={agentId}
          isSplit={chatIsSplit}
          onSplitRight={agentId ? handleChatSplitRight : undefined}
          onSplitDown={agentId ? handleChatSplitDown : undefined}
          onCollapseSplits={chatIsSplit ? handleChatCollapseSplits : undefined}
          onStartRename={() => setRenamingTitle(true)}
          onOpenConfig={() => {
            setConfigTargetAgentId(null)
            setConfigOpen(true)
          }}
        />
        {chatIsSplit ? (
          <button
            type="button"
            className="chat-view-header-expand"
            title={t('workbench.tabMenu.closePane')}
            aria-label={t('workbench.tabMenu.closePane')}
            data-testid={`chat-split-close-${ROOT_LEAF_ID}`}
            data-no-drag=""
            onClick={handleClosePrimarySplitLeaf}
          >
            <XMarkIcon {...chromeIcon} />
          </button>
        ) : canCollapseChat ? (
          <button
            type="button"
            className="chat-view-header-expand"
            title={t('shell.collapseChat')}
            aria-label={t('shell.collapseChat')}
            data-testid="chat-pane-collapse"
            data-no-drag=""
            onClick={() => applyChatCollapsed(true)}
          >
            <XMarkIcon {...chromeIcon} />
          </button>
        ) : (
          <button
            type="button"
            className="chat-view-header-expand"
            title={inspectorOpen ? t('shell.collapseWorkbench') : t('shell.openWorkbench')}
            aria-label={inspectorOpen ? t('shell.collapseWorkbench') : t('shell.openWorkbench')}
            aria-pressed={inspectorOpen}
            data-testid="inspector-toggle"
            data-no-drag=""
            onClick={toggleInspector}
          >
            {inspectorOpen ? (
              <XMarkIcon {...chromeIcon} />
            ) : inspectorOnLeft ? (
              <ChevronDoubleRightIcon {...chromeIcon} />
            ) : (
              <ChevronDoubleLeftIcon {...chromeIcon} />
            )}
          </button>
        )}
      </div>
    </header>
  )

  const overlayHeader = useMemo(
    () => (
      <header className="chat-view-header" data-biu-ignore>
        <div className="chat-view-header-left min-w-0">
          <ChatHeaderBreadcrumb
            useSessionView={useSessionView}
            sessionView={sessionView}
            project={project}
          />
        </div>
        <div className="chat-view-header-right">
          <button
            type="button"
            className="chat-view-header-expand"
            title={t('shell.shrinkSession')}
            aria-label={t('shell.shrinkSession')}
            data-testid="chat-overlay-shrink"
            onPointerDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
              setOverlayThread(false)
            }}
          >
            <MinusIcon {...chromeIcon} />
          </button>
          <button
            type="button"
            className="chat-view-header-expand"
            title={t('shell.openInMain')}
            aria-label={t('shell.openInMain')}
            data-testid="chat-overlay-expand"
            onPointerDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
              closeChatOverlay()
              navigate(agentHref)
            }}
          >
            <ArrowsPointingOutIcon {...chromeIcon} />
          </button>
          <button
            type="button"
            className="chat-view-header-expand"
            title={t('shell.closeSession')}
            aria-label={t('shell.closeSession')}
            data-testid="chat-overlay-close"
            onPointerDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
              closeChatOverlay()
            }}
          >
            <XMarkIcon {...chromeIcon} />
          </button>
        </div>
      </header>
    ),
    [agentHref, navigate, project, sessionView, t, useSessionView],
  )

  const sidebarIconRail = sidebarNarrow && !leftDrawerOpen
  const channelsHeader = useMemo(
    () => (
      <ShellChannelsHeader
        slots={slots}
        routeChannelId={routeChannelId}
        sidebarIconRail={sidebarIconRail}
        renderSlot={props.renderSlot}
      />
    ),
    [props.renderSlot, routeChannelId, sidebarIconRail, slots],
  )

  return (
    <div
      ref={shellRef}
      className={`app-shell${
        leftPane
          ? ` app-shell-agent${leftHidden ? ' is-sidebar-collapsed' : ''}${sidebarNarrow && !leftHidden ? ' is-sidebar-narrow' : ''}${inspectorVisible ? ' is-inspector-open' : ''}${inspectorOverlay ? ' is-inspector-overlay' : ''}${inspectorFullOverlay ? ' is-inspector-overlay-full' : ''}${chatHidden ? ' is-chat-collapsed' : ''}`
          : ` app-shell-module${inspectorVisible ? ' is-inspector-open' : ''}${inspectorOverlay ? ' is-inspector-overlay' : ''}${inspectorFullOverlay ? ' is-inspector-overlay-full' : ''}`
      }${leftHidden ? ' is-left-hidden' : ''}`}
      data-testid="app-shell"
      data-agent-id={effectiveGlobalAgentId || undefined}
    >
      {leftPane ? (
        <ShellLeftSidebarPane
          visible={!leftHidden}
          narrow={sidebarNarrow}
          drawerOpen={leftDrawerOpen}
          onCollapse={collapseSidebar}
          onExpand={expandSidebar}
          onDrawerClose={closeLeftDrawer}
          onWidthChange={onSidebarWidthChange}
          onWidthLive={onSidebarWidthLive}
          showChatSidebar={showChatSidebar}
          visitedChatSidebar={visitedChatSidebar}
          routeAgentId={effectiveGlobalAgentId}
          routeChannelId={routeChannelId}
          useSessionView={useSessionView}
          sessionView={sessionView}
          sidebarIconRail={sidebarIconRail}
          channelsHeader={channelsHeader}
          onSettings={openSettings}
          onSearch={openSearch}
          searchOpen={searchOpen}
          inspectorOpen={inspectorVisible}
          renderSlot={props.renderSlot}
        />
      ) : null}

      <ShellDanceStage useSessionView={useSessionView} />

      <main
        className="app-stage"
        aria-hidden={chatHidden || inspectorFullOverlay || undefined}
        inert={chatHidden || inspectorFullOverlay || undefined}
      >
        <div
          className={`app-stage-pane${activeModule === 'agent' ? ' is-active' : ''}`}
          data-stage="agent"
          aria-hidden={activeModule !== 'agent'}
          inert={activeModule !== 'agent' || undefined}
        >
          {routeChannelId && channelStageEntries.length > 0 ? (
            <ShellChannelStagePane
              slots={slots}
              channelId={routeChannelId}
              leftHidden={sidebarExpandOnChat}
              expandSidebar={expandSidebar}
              canCollapseChat={canCollapseChat}
              inspectorOpen={inspectorOpen}
              onCollapseChat={() => applyChatCollapsed(true)}
              toggleInspector={toggleInspector}
              renderSlot={props.renderSlot}
            />
          ) : (
            <ChatSplitStage
              store={chatSplitStore}
              sessionSource={sessionSource}
              sessionView={sessionView}
              useSessionView={useSessionView}
              localOnly={workspaceLocation === 'device'}
              primaryAgentId={splitStagePrimaryAgentId}
              slots={slots}
              onOpenInMain={handleOpenSplitAgentInMain}
              onFocusAgent={handleFocusSplitAgent}
              onOpenConfig={handleOpenSplitConfig}
            >
              {chatHeader}
              <AgentMainPanels
                renderSlot={props.renderSlot}
                slots={slots}
                agentId={agentId}
                focused={primaryLeafFocused}
                header={overlayHeader}
                showCenter={activeModule === 'agent'}
                agentView={activeAgentView}
              />
            </ChatSplitStage>
          )}
        </div>
        <PluginModuleStage
          slots={slots}
          activeId={activeModule === 'agent' ? '' : activeModule}
          renderSlot={props.renderSlot}
        />
      </main>

      <Suspense fallback={null}>
        <Workbench
          open={inspectorVisible}
          width={inspectorWidth}
          overlay={inspectorOverlay}
          fullOverlay={inspectorFullOverlay}
          onCloseOverlay={closeWorkbench}
          onCloseWorkbench={closeWorkbench}
          onWidthChange={onInspectorWidthChange}
          onWidthLive={onInspectorWidthLive}
          useSessionView={useSessionView}
          sessionView={sessionView}
          slots={slots}
          renderSlot={props.renderSlot}
          collections={collections}
          leftHidden={sidebarExpandOnWorkbench}
          onExpandSidebar={expandSidebar}
          chatCollapsed={chatHidden}
          onExpandChat={expandChatPane}
          locationPathname={location.pathname}
          locationSearch={location.search}
          primaryChatPathname={primaryChatPathname}
          onNavigate={navigate}
        />
      </Suspense>

      <ShellSessionConfigModal
        open={configOpen}
        onClose={() => {
          setConfigOpen(false)
          setConfigTargetAgentId(null)
        }}
        useSessionView={useSessionView}
        sessionView={sessionView}
        agentId={configTargetAgentId ?? agentId}
      />

      <HeadlessDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        overlayClassName="biu-float-overlay"
        contentClassName="biu-float settings-float"
        aria-label={t('settings.dialogLabel')}
        data-testid="settings-dialog"
        zIndex={240}
      >
        <ShellSettingsNav
          settingsTab={settingsTab}
          onSelectTab={setSettingsTab}
          workspaceLocation={workspaceLocation}
          isSuperAdmin={isSuperAdmin}
        />
        <div className="settings-body">
          <button
            type="button"
            className="biu-float-close settings-body-close"
            title={t('settings.close')}
            aria-label={t('settings.close')}
            onClick={() => setSettingsOpen(false)}
          >
            <XMarkIcon {...chromeIcon} />
          </button>
          <div className="settings-pane">
            <Suspense fallback={null}>
              <ShellSettingsOtherPane
                settingsTab={settingsTab}
                workspaceLocation={workspaceLocation}
                isSuperAdmin={isSuperAdmin}
              />
              {settingsTab === 'mcp' ? <ShellSettingsMcp onLeave={() => setSettingsOpen(false)} /> : null}
              {settingsTab === 'shortcuts' ? <ShellSettingsShortcuts /> : null}
            </Suspense>
          </div>
        </div>
      </HeadlessDialog>
      {searchOpen ? (
        <ShellSearchPortal
          useSessionView={useSessionView}
          focusSeq={searchFocusSeq}
          isSuperAdmin={isSuperAdmin}
          onClose={closeSearch}
        />
      ) : null}
      <GlobalUiAnnotatorOverlay />
      {props.renderSlot('root-overlays')}
    </div>
  )
}

export function apply(ctx: Context) {
  new ShellDataService(ctx)
  const shellProps = {
    useSnapshot: bindSnapshot(ctx.snapshot as SnapshotService),
    useSessionView: bindSessionView(ctx.sessionView as SessionViewService),
    useAppModules: bindAppModules(ctx.appModules as AppModulesService),
    useAppModulesNavReady: bindAppModulesNavReady(ctx.appModules as AppModulesService),
    sessionView: ctx.sessionView as SessionViewService,
    projectView: ctx.projectView as ProjectViewService,
    useProjectView: bindProjectView(ctx.projectView as ProjectViewService),
    slots: ctx.slots as SlotsService,
    appModules: ctx.appModules as AppModulesService,
  }
  ctx.slots.fill(
    'root',
    function ShellEntry(props: SlotProps) {
      return (
        <AuthGate>
          <Shell {...props} />
        </AuthGate>
      )
    },
    {
      children: {
        sidebar: { kind: 'single' },
        'module-sidebar': { kind: 'single' },
        'chat-sidebar-channels': { kind: 'list' },
        'channel-stage': { kind: 'list' },
        demos: { kind: 'list' },
        dock: { kind: 'list' },
        stage: { kind: 'list' },
        'stage-aside': { kind: 'single' },
        'chat-split-pane': { kind: 'single' },
        'chat-inline-terminal': { kind: 'single' },
        trajectory: { kind: 'list' },
        usage: { kind: 'list' },
        project: { kind: 'single' },
        composer: { kind: 'single' },
        settings: { kind: 'list' },
        'settings-permissions': { kind: 'single' },
        log: { kind: 'single' },
        routes: { kind: 'single' },
        'app-modules': { kind: 'list' },
        'workbench-tabs': { kind: 'list' },
        'inspector-panels': { kind: 'list' },
        'header-tools': { kind: 'list' },
        'corner-tools': { kind: 'list' },
        'root-overlays': { kind: 'list' },
      },
      props: () => shellProps,
    },
  )
}
