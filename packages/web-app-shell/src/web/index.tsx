import { onAppEvent } from '@biu/web-client/app-events'
import { HeadlessDialog } from '@biu/biu-ui/headless-dialog'
import { useT } from '@biu/public-i18n/react'
import './locales/index.ts'
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  getChatOverlay,
  subscribeChatOverlay,
  closeChatOverlay,
  setOverlayThread,
  SIDEBAR_MIN,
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
  type AppModulesService,
} from '@biu/web-slots/app-modules'
import { ChatSessionShare, ChatSessionTitle } from './chat-session-title.tsx'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { FolderGlyph } from '@biu/web-session-view/folder-glyph'
import { AuthGate } from './shell-auth-gate.tsx'
import { getThemeVersion, readLayout, subscribeTheme } from './theme.ts'
import { ShellDataService } from './data-bridge.ts'
import { chromeIcon } from './chrome-icon.ts'
import { ChatDockStack, ChatStage } from '@biu/biu-ui/chat-pane'
import {
  PluginModuleStage,
  ShellChannelStagePane,
  ShellChannelsHeader,
  ShellDanceStage,
  ShellDockPins,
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
import {
  ChevronDoubleLeftIcon,
  ChevronDoubleRightIcon,
  ArrowsPointingOutIcon,
  MinusIcon,
  AdjustmentsHorizontalIcon,
  MapIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'

export { isAgentSwitchHotkey, parseLegacyDatabaseReveal } from './shell-route-utils.ts'

const OverlayChatWindow = lazy(() => import('./overlay-window.tsx').then((m) => ({ default: m.OverlayChatWindow })))
const Workbench = lazy(() => import('./workbench.tsx').then((m) => ({ default: m.Workbench })))

export const name = 'shell'
export const inject = ['slots', 'snapshot', 'sessionView', 'projectView', 'appModules']

const CHAT_COLLAPSED_PERSIST_KEY = 'biu.shell.chat.collapsed'

type AgentMainView = 'chat' | 'trajectory'

/** 主区承载 Agent 对话、轨迹与用量（原地切换）；悬浮形态可挂到任意页面最顶层。 */
const AgentMainPanels = memo(function AgentMainPanels({
  renderSlot,
  header,
  showCenter,
  agentView = 'chat',
}: {
  renderSlot: SlotProps['renderSlot']
  header: ReactNode
  showCenter: boolean
  agentView?: AgentMainView
}) {
  const overlayOpen = useSyncExternalStore(subscribeChatOverlay, getChatOverlay, () => false)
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
  const pluginModules = modules.filter((item) => item.id !== 'agent')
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
    sidebarWidth,
    leftDrawerOpen,
    inspectorWidth,
    columnResizing,
    windowResizing,
    shellColumns,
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
  // 当工作台紧贴屏幕最左边（默认 inspector-left 且工作台展开、聊天已折叠、或窄屏全宽浮层）时，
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
    locationSearch: location.search,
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
      !location.pathname.startsWith('/channels/')
    if (waitingOnNav) return
    const route = parseAppPath(location.pathname, pluginModules)
    if (route.kind === 'auth' || route.kind === 'channel') {
      lastAppliedRouteKeyRef.current = `${route.kind}:${location.pathname}`
      return
    }
    const routeKey = JSON.stringify(route)
    if (lastAppliedRouteKeyRef.current === routeKey) return
    lastAppliedRouteKeyRef.current = routeKey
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
      const prefix = sessionAppPath(id)
      const path = location.pathname
      if (path === prefix || path.startsWith(`${prefix}/`)) navigate('/', { replace: true })
    })
  }, [location.pathname, navigate])

  const chatHeader = (
    <header className="chat-view-header" data-biu-ignore>
      <div className="chat-view-header-left min-w-0">
        {sidebarExpandOnChat ? (
          <button
            type="button"
            className="chat-view-header-expand"
            title={t('shell.expandLeftSidebar')}
            aria-label={t('shell.expandLeftSidebar')}
            data-testid="header-sidebar-expand"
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
              className="inline-flex h-7 max-w-[220px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-1.5 text-[13.5px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              title={t('shell.backTo', { title: currentAgentTitle })}
              onClick={closeAgentSubView}
            >
              {currentAgentSession ? (
                <SidebarMascot
                  size={16}
                  agentId={currentAgentSession.id}
                  identity={resolveSessionMascot(currentAgentSession.id, currentAgentSession.mascot)}
                  animate={false}
                  title=""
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
              <MapIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
              <span className="truncate">{t('shell.trajectory')}</span>
            </span>
          </nav>
        ) : (
          <nav
            className="flex min-w-0 items-center gap-1"
            aria-label={t('shell.breadcrumbAria')}
            data-testid="agent-chat-breadcrumb"
          >
            {project ? (
              <>
                <div className="chat-view-project shrink-0" title={project.path ?? project.name}>
                  <FolderGlyph className="chat-view-project-icon" />
                  <span className="chat-view-project-name">{project.name}</span>
                </div>
                <span className="shrink-0 select-none text-[13px] text-(--biu-color-text-subtle)" aria-hidden>
                  /
                </span>
              </>
            ) : null}
            <ChatSessionTitle useSessionView={useSessionView} sessionView={sessionView} />
          </nav>
        )}
      </div>
      <div className="chat-view-header-right">
        <ChatSessionShare useSessionView={useSessionView} localOnly={workspaceLocation === 'device'} />
        <button
          type="button"
          className="chat-view-header-expand"
          title={t('shell.config')}
          aria-label={t('shell.config')}
          data-testid="header-config-toggle"
          onClick={() => setConfigOpen(true)}
        >
          <AdjustmentsHorizontalIcon {...chromeIcon} />
        </button>
        {canCollapseChat ? (
          <button
            type="button"
            className="chat-view-header-expand"
            title={t('shell.collapseChat')}
            aria-label={t('shell.collapseChat')}
            data-testid="chat-pane-collapse"
            onClick={() => applyChatCollapsed(true)}
          >
            <ChevronDoubleRightIcon {...chromeIcon} />
          </button>
        ) : (
          <button
            type="button"
            className="chat-view-header-expand"
            title={inspectorOpen ? t('shell.collapseWorkbench') : t('shell.openWorkbench')}
            aria-label={inspectorOpen ? t('shell.collapseWorkbench') : t('shell.openWorkbench')}
            aria-pressed={inspectorOpen}
            data-testid="inspector-toggle"
            onClick={toggleInspector}
          >
            {(inspectorOnLeft ? !inspectorOpen : inspectorOpen) ? (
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
          <nav
            className="flex min-w-0 items-center gap-1"
            aria-label={t('shell.breadcrumbAria')}
          >
            {project ? (
              <>
                <div className="chat-view-project shrink-0" title={project.path ?? project.name}>
                  <FolderGlyph className="chat-view-project-icon" />
                  <span className="chat-view-project-name">{project.name}</span>
                </div>
                <span className="shrink-0 select-none text-[13px] text-(--biu-color-text-subtle)" aria-hidden>
                  /
                </span>
              </>
            ) : null}
            <ChatSessionTitle useSessionView={useSessionView} sessionView={sessionView} />
          </nav>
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

  const inspectorCornerDock = useMemo(
    () => (inspectorVisible ? <ShellDockPins useSessionView={useSessionView} inline onExpandChat={expandChatPane} /> : null),
    [expandChatPane, inspectorVisible, useSessionView],
  )

  return (
    <div
      ref={shellRef}
      className={`app-shell${
        leftPane
          ? ` app-shell-agent${leftHidden ? ' is-sidebar-collapsed' : ''}${sidebarNarrow && !leftHidden ? ' is-sidebar-narrow' : ''}${inspectorVisible ? ' is-inspector-open' : ''}${inspectorOverlay ? ' is-inspector-overlay' : ''}${inspectorFullOverlay ? ' is-inspector-overlay-full' : ''}${chatHidden ? ' is-chat-collapsed' : ''}${columnResizing ? ' is-resizing' : ''}${windowResizing ? ' is-window-resizing' : ''}`
          : ` app-shell-module${inspectorVisible ? ' is-inspector-open' : ''}${inspectorOverlay ? ' is-inspector-overlay' : ''}${inspectorFullOverlay ? ' is-inspector-overlay-full' : ''}${columnResizing ? ' is-resizing' : ''}${windowResizing ? ' is-window-resizing' : ''}`
      }${leftHidden ? ' is-left-hidden' : ''}`}
      data-testid="app-shell"
      style={
        (columnResizing
          ? { '--sidebar-flyout-width': `${Math.max(SIDEBAR_MIN, sidebarWidth)}px` }
          : {
              '--sidebar-col': `${shellColumns.left}px`,
              '--sidebar-flyout-width': `${Math.max(SIDEBAR_MIN, sidebarWidth)}px`,
              '--inspector-width': `${shellColumns.inspector}px`,
              '--center-col': `${shellColumns.center}px`,
            }) as unknown as CSSProperties
      }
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
          routeAgentId={routeAgentId}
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
      {!inspectorVisible ? <ShellDockPins useSessionView={useSessionView} onExpandChat={expandChatPane} /> : null}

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
            <>
              {chatHeader}
              <AgentMainPanels
                renderSlot={props.renderSlot}
                header={overlayHeader}
                showCenter={activeModule === 'agent'}
                agentView={activeAgentView}
              />
            </>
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
          onNavigate={navigate}
          cornerDock={inspectorCornerDock}
        />
      </Suspense>

      <ShellSessionConfigModal
        open={configOpen}
        onClose={() => setConfigOpen(false)}
        useSessionView={useSessionView}
        sessionView={sessionView}
        agentId={agentId}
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
