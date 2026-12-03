import { apiFetch } from '@biu/biu-ui/api-client'
import { emitAppEvent, onAppEvent, onAppEvents } from '@biu/biu-ui/app-events'
import { installGlobalWorkspaceTransport, syncWorkspaceEndpoint } from '@biu/biu-ui/workspace-transport'
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  getChatOverlay,
  subscribeChatOverlay,
  closeChatOverlay,
  setChatOverlay,
  setOverlayAutohide,
  setOverlayThread,
  requestOverlayFocus,
  requestComposerFocus,
  requestInspectorClose,
  allocateShellColumns,
  applyShellColumnCssVars,
  commitShellLayoutSnap,
  publishShellLayout,
  clampSidebarWidth,
  isAgentPagePath,
  isChatPagePath,
  openOverlayComposer,
  SIDEBAR_DEFAULT,
  SIDEBAR_LABEL_AT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  INSPECTOR_DEFAULT,
  INSPECTOR_MAX,
  INSPECTOR_MIN,
  INSPECTOR_OVERLAY_FULL_BELOW,
  SIDEBAR_RAIL,
  sidebarColumnWidth,
} from './chat-overlay.ts'
import { useLocation, useNavigate } from 'react-router-dom'
import type { Context } from 'cordis'
import type { SlotProps } from '@biu/web-slots'
import { bindSnapshot, useSnapshotValue, type SnapshotService } from '@biu/web-snapshot'
import {
  bindSessionView,
  getSidebarPersist,
  isWorkbenchAppPath,
  parseAppPath,
  sessionAppPath,
  sessionWorkbenchPath,
  useSessionViewValue,
  setSidebarPersist,
  SIDEBAR_PERSIST,
  workbenchAppPath,
  type SessionViewService,
} from '@biu/web-session-view'
import { bindProjectView, type ProjectViewService } from '@biu/web-slots/project-view'
import {
  isMascotDancing,
  mascotDanceShape,
  subscribeMascotDance,
} from '@biu/public-mascot'
import {
  bindAppModules,
  bindAppModulesNavReady,
  moduleIdFromPath,
  useAppModulesNavReadyValue,
  useAppModulesValue,
  type AppModulesService,
} from '@biu/web-slots/app-modules'
const ChatSidebar = lazy(() => import('./chat-sidebar.tsx').then((m) => ({ default: m.ChatSidebar })))
import { ShellSidebarFrame } from './shell-sidebar-frame.tsx'
import { ChatSessionShare, ChatSessionTitle } from './chat-session-title.tsx'
import { AgentCapabilitiesPanel } from './agent-capabilities-popover.tsx'
import { BrandCornerMascot, DanceStage, SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { Workbench } from './workbench.tsx'
import { SessionConfigDialog } from '@biu/web-session-view/dialog'
import { FolderGlyph } from '@biu/web-session-view/folder-glyph'
import { AuthGate } from './shell-auth-gate.tsx'
const ShellSettingsAccount = lazy(() =>
  import('./shell-settings-account.tsx').then((m) => ({ default: m.ShellSettingsAccount })),
)
const ShellSettingsConnections = lazy(() =>
  import('./shell-settings-account.tsx').then((m) => ({ default: m.ShellSettingsConnections })),
)
const ShellSettingsSecurity = lazy(() =>
  import('./shell-settings-account.tsx').then((m) => ({ default: m.ShellSettingsSecurity })),
)
const ShellSettingsWorkspace = lazy(() =>
  import('./shell-settings-collab.tsx').then((m) => ({ default: m.ShellSettingsWorkspace })),
)
const ShellSettingsMembers = lazy(() =>
  import('./shell-settings-collab.tsx').then((m) => ({ default: m.ShellSettingsMembers })),
)
const ShellSettingsPermissions = lazy(() =>
  import('./shell-settings-collab.tsx').then((m) => ({ default: m.ShellSettingsPermissions })),
)
const ShellSettingsAppearance = lazy(() =>
  import('./shell-settings-tools.tsx').then((m) => ({ default: m.ShellSettingsAppearance })),
)
const ShellSettingsMcp = lazy(() =>
  import('./shell-settings-tools.tsx').then((m) => ({ default: m.ShellSettingsMcp })),
)
const ShellSettingsShortcuts = lazy(() =>
  import('./shell-settings-tools.tsx').then((m) => ({ default: m.ShellSettingsShortcuts })),
)
const ShellSettingsPublicPlugins = lazy(() =>
  import('./shell-settings-public-plugins.tsx').then((m) => ({ default: m.ShellSettingsPublicPlugins })),
)
import { hydrateWorkspaceProfile } from '@biu/biu-ui/workspace-profile'
import { getThemeVersion, hydrateTheme, readLayout, subscribeTheme } from './theme.ts'
import { getWorkspaceProfile, hydratePagePrefs, overlayDataRoute, ShellDataService } from './data-bridge.ts'
import { getWorkbenchState, WorkbenchService } from './workbench-store.ts'
import { isGlobalSearchHotkey } from './search-hotkey.ts'
import { useSlotEntries } from '@biu/web-slots'
import type { SlotsService } from '@biu/web-slots'
import { chromeIcon } from './chrome-icon.ts'
import { ChatDockStack, ChatStage } from '@biu/biu-ui/chat-pane'

const OverlayChatWindow = lazy(() => import('./overlay-window.tsx').then((m) => ({ default: m.OverlayChatWindow })))
const ShellSearchPanel = lazy(() => import('./shell-search.tsx').then((m) => ({ default: m.ShellSearchPanel })))
import {
  ChevronDoubleLeftIcon,
  ChevronDoubleRightIcon,
  ArrowsPointingOutIcon,
  MinusIcon,
  AdjustmentsHorizontalIcon,
  CloudIcon,
  CommandLineIcon,
  CircleStackIcon,
  GlobeAltIcon,
  LinkIcon,
  LockClosedIcon,
  MapIcon,
  ShieldCheckIcon,
  SwatchIcon,
  UserCircleIcon,
  UserGroupIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'

export const name = 'shell'
export const inject = ['slots', 'snapshot', 'sessionView', 'projectView', 'appModules']

/** 独立数据页 (/database) 已下线：解析旧链接，用于重定向回会话页并在右侧检查器打开对应数据。 */
export function parseLegacyDatabaseReveal(pathname: string): {
  collection: string
  viewId?: string
  recordId?: string
  unique: true
} | null {
  const clean = pathname.replace(/\/+$/, '') || '/'
  if (clean === '/database') return { collection: '/data', unique: true }
  if (!clean.startsWith('/database/')) return null
  const parts = clean.slice('/database/'.length).split('/').filter(Boolean)
  if (!parts.length) return { collection: '/data', unique: true }
  const collection = `/${decodeURIComponent(parts[0]!)}`
  if (parts.length === 1) return { collection, unique: true }
  if (parts[1] === 'record' && parts[2]) {
    return { collection, recordId: decodeURIComponent(parts[2]), unique: true }
  }
  if (parts[1] === 'view' && parts[2]) {
    const viewId = decodeURIComponent(parts[2])
    if (parts[3] === 'record' && parts[4]) {
      return { collection, viewId, recordId: decodeURIComponent(parts[4]), unique: true }
    }
    return { collection, viewId, unique: true }
  }
  return { collection, recordId: decodeURIComponent(parts[1]!), unique: true }
}

export function isAgentSwitchHotkey(event: {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing?: boolean
}) {
  if (event.isComposing) return false
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return false
  return event.key === 'l' || event.key === 'L'
}

const CHAT_COLLAPSED_PERSIST_KEY = 'biu.shell.chat.collapsed'

function DockSessionMascot({
  useSessionView,
  onExpandChat,
}: {
  useSessionView: ReturnType<typeof bindSessionView>
  onExpandChat?: () => void
}) {
  const location = useLocation()
  const navigate = useNavigate()
  const agents = useSessionViewValue(useSessionView, (state) => state.sessions)
  const activeId = useSessionViewValue(useSessionView, (state) => state.sessionId)
  const overlayOpen = useSyncExternalStore(subscribeChatOverlay, getChatOverlay, () => false)
  const onChatPage = isChatPagePath(location.pathname)
  const targetAgentId = activeId || agents[0]?.id || ''
  const agentTargetHref = targetAgentId ? sessionAppPath(targetAgentId) : '/'
  const busy = useSessionViewValue(useSessionView, (state) => {
    const id = state.sessionId
    if (!id) return false
    return Boolean(state.busySessions[id])
  })
  if (!onChatPage && overlayOpen) return null
  return (
    <BrandCornerMascot
      agents={agents}
      activeId={activeId}
      busy={busy}
      open={onChatPage ? false : overlayOpen}
      tapToDance={false}
      onToggle={() => {
        if (getChatOverlay()) {
          closeChatOverlay()
        }
        onExpandChat?.()
        if (!isAgentPagePath(location.pathname)) {
          navigate(agentTargetHref)
        }
        requestComposerFocus()
      }}
    />
  )
}

function ShellDockPins({
  useSessionView,
  inline = false,
  onExpandChat,
}: {
  useSessionView: ReturnType<typeof bindSessionView>
  inline?: boolean
  onExpandChat?: () => void
}) {
  const mascot = <DockSessionMascot useSessionView={useSessionView} onExpandChat={onExpandChat} />
  if (inline || typeof document === 'undefined') return mascot
  return createPortal(mascot, document.body)
}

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

  const centerStage = (
    <ChatStage variant="center">{renderSlot('stage')}</ChatStage>
  )
  const overlayStage = (
    <ChatStage variant="pane" stageRef={stageRef}>
      {renderSlot('stage')}
    </ChatStage>
  )
  const centerDock = (
    <ChatDockStack>
      {renderSlot('dock')}
      {renderSlot('composer')}
    </ChatDockStack>
  )
  const overlayDock = (
    <ChatDockStack>
      {renderSlot('dock')}
      {renderSlot('composer')}
    </ChatDockStack>
  )

  const overlayNode =
    overlayMounted && overlayOpen && !showCenter
      ? createPortal(
        <Suspense fallback={null}>
          <OverlayChatWindow
            header={header}
            thread={overlayStage}
            dock={overlayDock}
          />
        </Suspense>,
        document.body,
      )
      : null

  const mountCenter = (showCenter || heldCenter) && !overlayOpen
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
              {centerStage}
              <div className="chat-composer-dock pointer-events-none absolute inset-x-0 bottom-0 bg-transparent px-[var(--biu-pad-page)] pb-[calc(1rem+5px)]">
                {centerDock}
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

const PluginModuleStage = memo(function PluginModuleStage({
  slots,
  activeId,
  renderSlot,
}: {
  slots: SlotsService
  activeId: string
  renderSlot: SlotProps['renderSlot']
}) {
  const [visited, setVisited] = useState<string[]>(() => (activeId ? [activeId] : []))
  useEffect(() => {
    if (!activeId) return
    setVisited((prev) => (prev.includes(activeId) ? prev : [...prev, activeId]))
  }, [activeId])
  const entries = useSlotEntries(slots, 'app-modules')
  const sorted = [...entries].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  return (
    <>
      {sorted.map((entry) => {
        const extra = entry.props?.() ?? {}
        const moduleId = String(extra.moduleId ?? extra.id ?? entry.id)
        const active = moduleId === activeId
        if (!active && !visited.includes(moduleId)) return null
        const Component = entry.Component
        return (
          <div
            key={entry.id}
            className={`app-stage-pane${active ? ' is-active' : ''}`}
            data-testid={`${moduleId}-module`}
            aria-hidden={!active}
            inert={!active || undefined}
          >
            <Component {...extra} renderSlot={renderSlot} />
          </div>
        )
      })}
    </>
  )
})

const EMPTY_DANCE_SESSIONS: never[] = []

const ShellDanceStage = memo(function ShellDanceStage({
  useSessionView,
}: {
  useSessionView: ReturnType<typeof bindSessionView>
}) {
  const dancing = useSyncExternalStore(
    subscribeMascotDance,
    () => isMascotDancing(),
    () => false,
  )
  const danceShape = useSyncExternalStore(
    subscribeMascotDance,
    () => mascotDanceShape(),
    () => 'circle' as const,
  )
  const sessions = useSessionViewValue(useSessionView, (state) => (dancing ? state.sessions : EMPTY_DANCE_SESSIONS))
  return <DanceStage sessions={sessions} on={dancing} shape={danceShape} />
})

const ShellSearchPortal = memo(function ShellSearchPortal({
  useSessionView,
  focusSeq,
  onClose,
}: {
  useSessionView: ReturnType<typeof bindSessionView>
  focusSeq: number
  onClose: () => void
}) {
  const rawSessions = useSessionViewValue(useSessionView, (state) => state.sessions)
  const sessions = useMemo(
    () =>
      rawSessions.map((item) => ({
        id: item.id,
        title: item.title,
        tags: item.tag?.tags,
        updatedAt: item.updatedAt,
        mascot: item.mascot,
      })),
    [rawSessions],
  )
  return createPortal(
    <Suspense fallback={null}>
      <ShellSearchPanel sessions={sessions} onClose={onClose} focusSeq={focusSeq} />
    </Suspense>,
    document.body,
  )
})

function Shell(props: SlotProps) {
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
  const sessionId = useSessionViewValue(sessionSource, (state) => state.sessionId)
  const firstSessionId = useSessionViewValue(sessionSource, (state) => state.sessions[0]?.id ?? '')
  const overlayOpen = useSyncExternalStore(subscribeChatOverlay, getChatOverlay, () => false)
  const collections = useSnapshotValue(useSnapshot, (state) => state.collections)
  const project = useSessionViewValue(sessionSource, (state) => {
    if (state.project?.name) return state.project
    const id = state.sessionId
    if (!id) return undefined
    return state.sessions.find((item) => item.id === id)?.project
  })
  const focusCallId = useSessionViewValue(sessionSource, (state) => state.focusCallId)
  const routeView = useSessionViewValue(sessionSource, (state) => state.view)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [settingsTab, setSettingsTab] = useState<string>('account')
  const [workspaceLocation, setWorkspaceLocation] = useState<'device' | 'cloud'>('device')
  const [isSuperAdmin, setIsSuperAdmin] = useState(false)
  const [configOpen, setConfigOpen] = useState(false)
  useEffect(() => {
    installGlobalWorkspaceTransport()
    void syncWorkspaceEndpoint()
    return onAppEvents(['biu:account-token', 'biu:workspace-profile'], () => {
      void syncWorkspaceEndpoint()
    })
  }, [])
  useEffect(() => {
    let live = true
    const syncLocation = () => {
      void getWorkspaceProfile()
        .then((profile) => {
          if (!live) return
          const next = profile?.dataLocation === 'cloud' ? 'cloud' : 'device'
          setWorkspaceLocation(next)
          if (next === 'device') setSettingsTab((current) => (current === 'members' ? 'workspace' : current))
        })
        .catch(() => {
          if (live) setWorkspaceLocation('device')
        })
    }
    syncLocation()
    const syncAdmin = () => {
      void apiFetch('/api/account/me')
        .then(async (res) => {
          if (!res.ok) return null
          return (await res.json().catch(() => null)) as { isSuperAdmin?: boolean; online?: boolean } | null
        })
        .then((me) => {
          if (!live || !me) return
          const nextAdmin = Boolean(me.isSuperAdmin || me.online === false)
          setIsSuperAdmin(nextAdmin)
          if (!nextAdmin) {
            setSettingsTab((current) => (current === 'public-plugins' ? 'account' : current))
          }
        })
        .catch(() => undefined)
    }
    if (settingsOpen) syncAdmin()
    const stop = onAppEvents(['biu:account-token', 'biu:workspace-profile'], () => {
      syncLocation()
      if (settingsOpen) syncAdmin()
    })
    return () => {
      live = false
      stop()
    }
  }, [settingsOpen])
  const themeVersion = useSyncExternalStore(subscribeTheme, getThemeVersion, () => 0)
  const inspectorOnLeft = themeVersion >= 0 && readLayout() === 'inspector-left'
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => getSidebarPersist(SIDEBAR_PERSIST.collapsed) === '1')
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const n = Number(getSidebarPersist(SIDEBAR_PERSIST.width))
    if (Number.isFinite(n) && n >= SIDEBAR_MIN && n <= SIDEBAR_MAX) return n
    return SIDEBAR_DEFAULT
  })
  const lastWideSidebar = useRef(sidebarWidth >= SIDEBAR_LABEL_AT ? sidebarWidth : SIDEBAR_MAX)
  const sidebarCollapsedRef = useRef(sidebarCollapsed)
  const sidebarWidthRef = useRef(sidebarWidth)
  const [leftDrawerOpen, setLeftDrawerOpen] = useState(false)
  const leftDrawerOpenRef = useRef(leftDrawerOpen)
  const leftCanDockRef = useRef(true)
  const inspectorOverlayRef = useRef(false)
  const endColumnResizeRef = useRef<(patch?: { sidebar?: number; inspector?: number }) => void>(() => {})
  const applyInspectorRef = useRef<(next: boolean, opts?: { resetChat?: boolean }) => void>(() => {})
  const paintLiveLayoutRef = useRef<(patch: { inspectorOpen?: boolean; sidebarCollapsed?: boolean; sidebarWidth?: number }) => void>(() => {})
  useLayoutEffect(() => {
    sidebarCollapsedRef.current = sidebarCollapsed
    sidebarWidthRef.current = sidebarWidth
    leftDrawerOpenRef.current = leftDrawerOpen
  })
  const closeLeftDrawer = useCallback(() => {
    setLeftDrawerOpen(false)
  }, [setLeftDrawerOpen])
  const persistSidebar = useCallback((width: number, collapsed: boolean) => {
    if (collapsed) {
      paintLiveLayoutRef.current({ sidebarCollapsed: true })
      setSidebarCollapsed(true)
      setSidebarPersist(SIDEBAR_PERSIST.collapsed, '1')
      return
    }
    const next = clampSidebarWidth(width)
    if (next === 0) {
      paintLiveLayoutRef.current({ sidebarCollapsed: true })
      setSidebarCollapsed(true)
      setSidebarPersist(SIDEBAR_PERSIST.collapsed, '1')
      return
    }
    setSidebarWidth(next)
    setSidebarCollapsed(false)
    paintLiveLayoutRef.current({ sidebarCollapsed: false, sidebarWidth: next })
    if (next >= SIDEBAR_LABEL_AT) lastWideSidebar.current = next
    setSidebarPersist(SIDEBAR_PERSIST.width, String(next))
    setSidebarPersist(SIDEBAR_PERSIST.collapsed, '0')
  }, [setSidebarCollapsed])
  const collapseSidebar = useCallback(() => {
    if (leftDrawerOpenRef.current) {
      setLeftDrawerOpen(false)
      return
    }
    paintLiveLayoutRef.current({ sidebarCollapsed: true })
    setSidebarCollapsed(true)
    setSidebarPersist(SIDEBAR_PERSIST.collapsed, '1')
  }, [setLeftDrawerOpen, setSidebarCollapsed])
  const expandSidebar = useCallback(() => {
    if (!leftCanDockRef.current) {
      if (inspectorOverlayRef.current) {
        applyInspectorRef.current(false)
        requestInspectorClose()
      }
      setLeftDrawerOpen(true)
      return
    }
    setLeftDrawerOpen(false)
    persistSidebar(Math.max(SIDEBAR_LABEL_AT, lastWideSidebar.current, sidebarWidthRef.current), false)
  }, [persistSidebar, setLeftDrawerOpen])
  const onSidebarWidthChange = useCallback(
    (width: number) => {
      endColumnResizeRef.current({ sidebar: width })
    },
    [],
  )
  const openSettings = useCallback((tab?: string) => {
    if (tab) setSettingsTab(tab)
    setSettingsOpen(true)
  }, [setSettingsOpen, setSettingsTab])
  useEffect(() => {
    void hydrateWorkspaceProfile()
    const onLibrary = (event: Event) => {
      const detail = (event as CustomEvent<{ scope?: string; path?: string } | undefined>).detail
      if (detail && typeof detail === 'object') {
        if (detail.scope && detail.scope !== 'records') return
        const path = typeof detail.path === 'string' ? detail.path.trim() : ''
        if (path && path !== '/workspace-members' && !path.startsWith('/workspace-members/')) return
      }
      void hydrateWorkspaceProfile()
    }
    const offLibrary = onAppEvent('fsdb:change', (_detail, event) => onLibrary(event))
    void hydrateTheme()
    void hydratePagePrefs()
    return offLibrary
  }, [])
  useEffect(() => {
    if (!settingsOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setSettingsOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [settingsOpen])
  const [searchFocusSeq, setSearchFocusSeq] = useState(0)
  const openSearch = useCallback(() => {
    setSearchOpen(true)
    setSearchFocusSeq((seq) => seq + 1)
  }, [])
  const closeSearch = useCallback(() => {
    setSearchOpen(false)
  }, [])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target
      const inPageEditor = target instanceof Element && Boolean(target.closest('.page-editor'))
      if (!isGlobalSearchHotkey(event, { inPageEditor })) return
      event.preventDefault()
      event.stopPropagation()
      openSearch()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [openSearch])
  const [inspectorOpen, setInspectorOpen] = useState(() => getSidebarPersist(SIDEBAR_PERSIST.inspectorOpen) !== '0')
  const [chatCollapsed, setChatCollapsed] = useState(() => getSidebarPersist(CHAT_COLLAPSED_PERSIST_KEY) === '1')
  const applyChatCollapsed = useCallback((next: boolean) => {
    setChatCollapsed(next)
    setSidebarPersist(CHAT_COLLAPSED_PERSIST_KEY, next ? '1' : '0')
  }, [])
  const expandChatPane = useCallback(() => {
    applyChatCollapsed(false)
  }, [applyChatCollapsed])
  const [inspectorWidth, setInspectorWidth] = useState(() => {
    const n = Number(getSidebarPersist(SIDEBAR_PERSIST.inspectorWidth))
    if (Number.isFinite(n) && n >= INSPECTOR_MIN && n <= INSPECTOR_MAX) return n
    return INSPECTOR_DEFAULT
  })
  const layoutSnap = useRef({
    leftPane: true,
    inspectorVisible: inspectorOpen,
    inspectorWidth,
    sidebarWidth,
    sidebarCollapsed,
  })
  const [columnResizing, setColumnResizing] = useState(false)
  const [windowResizing, setWindowResizing] = useState(false)
  const shellRef = useRef<HTMLDivElement>(null)
  const columnResizingRef = useRef(false)
  const columnDragAxisRef = useRef<'sidebar' | 'inspector' | null>(null)
  const inspectorOpenRef = useRef(inspectorOpen)
  useLayoutEffect(() => {
    inspectorOpenRef.current = inspectorOpen
  })
  const applyInspector = useCallback((next: boolean) => {
    if (next && !leftCanDockRef.current) setLeftDrawerOpen(false)
    if (!next) applyChatCollapsed(false)
    inspectorOpenRef.current = next
    paintLiveLayoutRef.current({ inspectorOpen: next })
    setInspectorOpen(next)
    setSidebarPersist(SIDEBAR_PERSIST.inspectorOpen, next ? '1' : '0')
  }, [applyChatCollapsed, setLeftDrawerOpen])
  useLayoutEffect(() => {
    applyInspectorRef.current = applyInspector
  })
  const closeWorkbench = useCallback(() => {
    applyInspector(false)
    requestInspectorClose()
  }, [applyInspector])
  const toggleInspector = useCallback(() => {
    const next = !inspectorOpenRef.current
    applyInspector(next)
    if (!next) requestInspectorClose()
  }, [applyInspector])
  const persistInspectorWidth = useCallback((width: number) => {
    const next = Math.min(INSPECTOR_MAX, Math.max(INSPECTOR_MIN, Math.round(width)))
    layoutSnap.current = commitShellLayoutSnap(layoutSnap.current, { inspectorWidth: next })
    setInspectorWidth(next)
    setSidebarPersist(SIDEBAR_PERSIST.inspectorWidth, String(next))
  }, [])
  const onInspectorWidthChange = useCallback((width: number) => {
    endColumnResizeRef.current({ inspector: width })
  }, [])
  const activeModule = moduleIdFromPath(location.pathname, pluginModules)
  useEffect(() => {
    return onAppEvents(['biu:inspector-width', 'biu:workbench-width'], (_type, detail) => {
      if (typeof detail === 'number' && Number.isFinite(detail)) persistInspectorWidth(detail)
    })
  }, [persistInspectorWidth])
  useEffect(() => {
    const persist = (next: boolean) => applyInspector(next)
    return onAppEvents(
      [
        'biu:inspector-open',
        'biu:workbench-open',
        'biu:inspector-close',
        'biu:workbench-close',
        'biu:inspector-toggle',
        'biu:workbench-toggle',
      ],
      (type) => {
        if (type === 'biu:inspector-open' || type === 'biu:workbench-open') {
          persist(true)
        } else if (type === 'biu:inspector-close' || type === 'biu:workbench-close') {
          persist(false)
        } else {
          const next = !inspectorOpenRef.current
          persist(next)
          if (!next) queueMicrotask(() => requestInspectorClose())
        }
      },
    )
  }, [applyInspector])
  const appRoute = parseAppPath(location.pathname, pluginModules)
  const inspectorVisible = inspectorOpen
  // 聊天/频道副舞台状态与主 URL 解耦：工作台 URL (/w/...) 切换时不打断右侧当前会话或频道
  const [activeChatTarget, setActiveChatTarget] = useState<
    { kind: 'session'; id?: string } | { kind: 'channel'; id: string }
  >(() =>
    appRoute.kind === 'channel'
      ? { kind: 'channel', id: appRoute.channelId }
      : appRoute.kind === 'session'
        ? { kind: 'session', id: appRoute.sessionId }
        : { kind: 'session' },
  )
  useEffect(() => {
    if (appRoute.kind === 'channel') {
      setActiveChatTarget({ kind: 'channel', id: appRoute.channelId })
      applyChatCollapsed(false)
    } else if (appRoute.kind === 'session') {
      setActiveChatTarget({ kind: 'session', id: appRoute.sessionId })
    }
  }, [appRoute.kind, appRoute.kind === 'channel' ? appRoute.channelId : '', appRoute.kind === 'session' ? appRoute.sessionId : '', applyChatCollapsed])
  const routeSessionId =
    appRoute.kind === 'session'
      ? appRoute.sessionId
      : activeChatTarget.kind === 'session'
        ? (activeChatTarget.id ?? sessionId)
        : null
  const routeChannelId =
    appRoute.kind === 'channel'
      ? appRoute.channelId
      : activeChatTarget.kind === 'channel'
        ? activeChatTarget.id
        : null
  const channelSidebarEntries = useSlotEntries(slots, 'chat-sidebar-channels')
  const channelStageEntries = useSlotEntries(slots, 'channel-stage')
  const agentHref = sessionId ? sessionAppPath(sessionId) : '/'
  const showChatSidebar = activeModule === 'agent'
  const [visitedChatSidebar, setVisitedChatSidebar] = useState(showChatSidebar)
  if (showChatSidebar && !visitedChatSidebar) setVisitedChatSidebar(true)
  const sidebarCol = sidebarColumnWidth(sidebarCollapsed, sidebarWidth)
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window === 'undefined' ? 1440 : window.innerWidth,
  )
  useEffect(() => {
    let timer = 0
    let raf = 0
    const applyWidth = () => {
      raf = 0
      const next = window.innerWidth
      setViewportWidth((prev) => (prev === next ? prev : next))
    }
    const sync = () => {
      shellRef.current?.classList.add('is-window-resizing')
      setWindowResizing((prev) => prev || true)
      if (!raf) raf = window.requestAnimationFrame(applyWidth)
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        shellRef.current?.classList.remove('is-window-resizing')
        setWindowResizing(false)
      }, 160)
    }
    applyWidth()
    window.addEventListener('resize', sync)
    return () => {
      window.clearTimeout(timer)
      if (raf) window.cancelAnimationFrame(raf)
      window.removeEventListener('resize', sync)
    }
  }, [])
  const leftPane =
    showChatSidebar ||
    appRoute.kind === 'collection-view' ||
    appRoute.kind === 'record' ||
    appRoute.kind === 'module'
  const shellColumns = allocateShellColumns({
    viewportWidth,
    leftPane,
    leftWidth: leftPane ? sidebarCol : undefined,
    inspectorOpen: inspectorVisible,
    inspectorWidth,
  })
  const sidebarNarrow = shellColumns.leftMode === 'rail'
  const leftHidden = shellColumns.leftMode === 'hidden' || shellColumns.leftMode === 'none'
  const inspectorOverlay = inspectorVisible && shellColumns.inspectorMode === 'overlay'
  const inspectorFullOverlay = inspectorOverlay && viewportWidth < INSPECTOR_OVERLAY_FULL_BELOW
  const canCollapseChat = inspectorVisible && !inspectorOverlay
  const chatHidden = canCollapseChat && chatCollapsed
  // 当工作台紧贴屏幕最左边（默认 inspector-left 且工作台展开，或聊天已折叠）时，
  // 展开左侧边栏按钮 (») 放在工作台左上角，而不是中间偏右的聊天左上角。
  const sidebarExpandOnWorkbench = leftHidden && inspectorVisible && !inspectorOverlay && (inspectorOnLeft || chatHidden)
  const sidebarExpandOnChat = leftHidden && !sidebarExpandOnWorkbench
  const paintedCols = useRef({ left: shellColumns.left, inspector: shellColumns.inspector, center: shellColumns.center })
  useLayoutEffect(() => {
    leftCanDockRef.current = shellColumns.leftCanDock
    inspectorOverlayRef.current = inspectorOverlay
    layoutSnap.current.leftPane = leftPane
    if (!columnResizing) {
      paintedCols.current = { left: shellColumns.left, inspector: shellColumns.inspector, center: shellColumns.center }
    } else {
      applyShellColumnCssVars(shellRef.current, paintedCols.current)
    }
  })
  useEffect(() => {
    if (shellColumns.leftCanDock && leftDrawerOpen) setLeftDrawerOpen(false)
  }, [shellColumns.leftCanDock, leftDrawerOpen])
  useEffect(() => {
    if (leftDrawerOpenRef.current && shellColumns.leftMode === 'hidden') setLeftDrawerOpen(false)
  }, [location.pathname, shellColumns.leftMode])
  useEffect(() => {
    if (!leftDrawerOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || settingsOpen || searchOpen || configOpen) return
      if (leftDrawerOpenRef.current) {
        event.preventDefault()
        setLeftDrawerOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [leftDrawerOpen, settingsOpen, searchOpen, configOpen])
  const dragPaintRaf = useRef(0)
  const dragPaintPending = useRef<{ sidebar?: number; inspector?: number }>({})
  const applyPendingColumnDrag = useCallback((patch?: { sidebar?: number; inspector?: number }) => {
    if (patch) Object.assign(dragPaintPending.current, patch)
    const pending = dragPaintPending.current
    const hasPending = pending.sidebar != null || pending.inspector != null
    dragPaintPending.current = {}
    if (!hasPending) return paintedCols.current
    const snap = layoutSnap.current
    const cols = allocateShellColumns({
      viewportWidth: window.innerWidth,
      leftPane: snap.leftPane,
      leftWidth: snap.leftPane
        ? (pending.sidebar ?? sidebarColumnWidth(snap.sidebarCollapsed, snap.sidebarWidth))
        : undefined,
      inspectorOpen: snap.inspectorVisible,
      inspectorWidth: pending.inspector ?? snap.inspectorWidth,
    })
    paintedCols.current = { left: cols.left, inspector: cols.inspector, center: cols.center }
    applyShellColumnCssVars(shellRef.current, cols)
    if (pending.sidebar != null) {
      const wantCollapsed = !cols.leftAutoCollapsed && cols.left <= 0
      if (wantCollapsed !== sidebarCollapsedRef.current) {
        sidebarCollapsedRef.current = wantCollapsed
        layoutSnap.current.sidebarCollapsed = wantCollapsed
        setSidebarCollapsed(wantCollapsed)
      }
    }
    return paintedCols.current
  }, [setSidebarCollapsed])
  const flushColumnDrag = useCallback((patch?: { sidebar?: number; inspector?: number }) => {
    if (dragPaintRaf.current) {
      window.cancelAnimationFrame(dragPaintRaf.current)
      dragPaintRaf.current = 0
    }
    return applyPendingColumnDrag(patch)
  }, [applyPendingColumnDrag])
  const endColumnResize = useCallback((patch?: { sidebar?: number; inspector?: number }) => {
    const axis = columnDragAxisRef.current
    const cols = flushColumnDrag(patch)
    if (patch?.sidebar != null || axis === 'sidebar') {
      persistSidebar(
        cols.left < SIDEBAR_MIN ? sidebarWidthRef.current : cols.left,
        cols.left < SIDEBAR_MIN,
      )
    }
    if (patch?.inspector != null || axis === 'inspector') {
      persistInspectorWidth(cols.inspector)
    }
    columnDragAxisRef.current = null
    columnResizingRef.current = false
    shellRef.current?.classList.remove('is-resizing')
    setColumnResizing(false)
    emitAppEvent('biu:split-resize-end')
  }, [flushColumnDrag, persistInspectorWidth, persistSidebar, setColumnResizing])
  useLayoutEffect(() => {
    endColumnResizeRef.current = endColumnResize
  })
  const paintLiveLayout = useCallback((patch: { inspectorOpen?: boolean; sidebarCollapsed?: boolean; sidebarWidth?: number }) => {
    const snap = commitShellLayoutSnap(layoutSnap.current, patch)
    layoutSnap.current = snap
    const cols = allocateShellColumns({
      viewportWidth: window.innerWidth,
      leftPane: snap.leftPane,
      leftWidth: snap.leftPane ? sidebarColumnWidth(snap.sidebarCollapsed, snap.sidebarWidth) : undefined,
      inspectorOpen: snap.inspectorVisible,
      inspectorWidth: snap.inspectorWidth,
    })
    paintedCols.current = { left: cols.left, inspector: cols.inspector, center: cols.center }
    applyShellColumnCssVars(shellRef.current, cols)
    publishShellLayout(cols)
  }, [])
  useLayoutEffect(() => {
    paintLiveLayoutRef.current = paintLiveLayout
  })
  const paintColumnDrag = useCallback((patch: { sidebar?: number; inspector?: number }) => {
    Object.assign(dragPaintPending.current, patch)
    if (dragPaintRaf.current) return
    dragPaintRaf.current = window.requestAnimationFrame(() => {
      dragPaintRaf.current = 0
      applyPendingColumnDrag()
    })
  }, [applyPendingColumnDrag])
  useEffect(() => {
    const onDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest('.sidebar-resize')) {
        if (target.closest('.app-side-bar.is-narrow')) return
        columnDragAxisRef.current = 'sidebar'
        columnResizingRef.current = true
        shellRef.current?.classList.add('is-resizing')
        setColumnResizing(true)
        return
      }
      if (target.closest('.inspector-resize')) {
        columnDragAxisRef.current = 'inspector'
        columnResizingRef.current = true
        shellRef.current?.classList.add('is-resizing')
        setColumnResizing(true)
      }
    }
    const onUp = () => {
      if (!columnResizingRef.current && !columnDragAxisRef.current) return
      endColumnResizeRef.current()
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [])
  const onSidebarWidthLive = useCallback((width: number) => paintColumnDrag({ sidebar: width }), [paintColumnDrag])
  const onInspectorWidthLive = useCallback((width: number) => paintColumnDrag({ inspector: width }), [paintColumnDrag])
  useEffect(() => {
    emitAppEvent('biu:shell-sidebar-width', shellColumns.left)
    publishShellLayout({ left: shellColumns.left, inspector: shellColumns.inspector })
  }, [shellColumns.left, shellColumns.inspector])
  useEffect(() => {
    const toggle = () => {
      if (!leftCanDockRef.current) {
        if (leftDrawerOpenRef.current) setLeftDrawerOpen(false)
        else expandSidebar()
        return
      }
      if (sidebarCollapsedRef.current || sidebarWidthRef.current < SIDEBAR_LABEL_AT) expandSidebar()
      else collapseSidebar()
    }
    return onAppEvents(
      ['biu:toggle-shell-sidebar', 'biu:collapse-shell-sidebar', 'biu:expand-shell-sidebar'],
      (type) => {
        if (type === 'biu:toggle-shell-sidebar') toggle()
        else if (type === 'biu:collapse-shell-sidebar') collapseSidebar()
        else expandSidebar()
      },
    )
  }, [collapseSidebar, expandSidebar])

  const activeAgentView: AgentMainView = useMemo(() => {
    const raw = new URLSearchParams(location.search).get('view')
    if (raw === 'trajectory') return raw
    return 'chat'
  }, [location.search])

  // 切入 Agent 原地轨迹视图时按需拉取轨迹事件
  useEffect(() => {
    if (activeModule !== 'agent' || routeChannelId || activeAgentView !== 'trajectory') return
    void sessionView.ensureTrajectory()
  }, [activeAgentView, activeModule, routeChannelId, sessionId, sessionView])

  // 工具检查：在当前 Agent 主区原地切入轨迹视图
  useEffect(() => {
    if (!focusCallId) return
    const targetId = routeSessionId || sessionId
    if (!targetId) return
    void sessionView.ensureTrajectory()
    const targetUrl = `${sessionAppPath(targetId)}?view=trajectory`
    if (`${location.pathname}${location.search}` !== targetUrl) {
      navigate(targetUrl)
    }
  }, [focusCallId, location.pathname, location.search, navigate, routeSessionId, sessionId, sessionView])

  const targetAgentHref = sessionId
    ? sessionAppPath(sessionId)
    : (firstSessionId ? sessionAppPath(firstSessionId) : '/')

  // 按 ⌘L 或从右侧/消息附带引用（biu:pick-attached）时，将主区切到代理会话并展开聊天框
  useEffect(() => {
    const switchToAgent = () => {
      if (getChatOverlay()) closeChatOverlay()
      applyChatCollapsed(false)
      if (!isAgentPagePath(location.pathname)) {
        navigate(targetAgentHref)
      }
      requestComposerFocus()
    }
    const onKey = (event: KeyboardEvent) => {
      if (!isAgentSwitchHotkey(event)) return
      event.preventDefault()
      switchToAgent()
    }
    const onPickAttached = () => {
      applyChatCollapsed(false)
      if (!isAgentPagePath(location.pathname)) {
        if (getChatOverlay()) closeChatOverlay()
        navigate(targetAgentHref)
        requestComposerFocus()
      }
    }
    const onComposerFocus = () => {
      applyChatCollapsed(false)
    }
    window.addEventListener('keydown', onKey)
    const offApp = onAppEvents(['biu:pick-attached', 'biu:composer-focus', 'biu:expand-chat'], (type) => {
      if (type === 'biu:pick-attached') onPickAttached()
      else onComposerFocus()
    })
    return () => {
      window.removeEventListener('keydown', onKey)
      offApp()
    }
  }, [applyChatCollapsed, location.pathname, navigate, targetAgentHref])

  const prevChatTargetKeyRef = useRef<string>(
    appRoute.kind === 'channel'
      ? `channel:${appRoute.channelId}`
      : appRoute.kind === 'session'
        ? `session:${appRoute.sessionId}`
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
          ? `session:${nextRoute.sessionId}`
          : ''
    if (!nextKey || nextKey === prevChatTargetKeyRef.current) return
    prevChatTargetKeyRef.current = nextKey
    applyChatCollapsed(false)
  }, [applyChatCollapsed, location.pathname, pluginModules])

  // 独立数据页 (/database) 已合并进工作台路由：访问旧链接时自动重定向到对应的工作台 URL
  useEffect(() => {
    const reveal = parseLegacyDatabaseReveal(location.pathname)
    if (!reveal) return
    const wbState = getWorkbenchState()
    const content = {
      collection: reveal.collection,
      ...(reveal.viewId ? { viewId: reveal.viewId } : {}),
      ...(reveal.recordId ? { recordId: reveal.recordId } : {}),
    }
    const targetUrl =
      wbState.mode === 'follow' && sessionId
        ? sessionWorkbenchPath(sessionId, content)
        : workbenchAppPath(wbState.activeWorkbenchId || 'default', content)
    navigate(targetUrl, { replace: true })
  }, [location.pathname, navigate, sessionId])

  // 单向：URL → sessionView。插件还没挂上时不要把未知模块路径当成首页。
  useEffect(() => {
    const waitingOnNav =
      !navReady &&
      location.pathname !== '/' &&
      !location.pathname.startsWith('/w/') &&
      !location.pathname.startsWith('/agents/') &&
      !location.pathname.startsWith('/channels/')
    if (waitingOnNav) return
    const route = parseAppPath(location.pathname, pluginModules)
    if (route.kind === 'auth' || route.kind === 'channel') return
    void sessionView.applyRoute(route).catch(() => undefined)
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
    const offSession = onAppEvent('biu:open-session', (detail) => {
      const nextId = String(detail?.sessionId ?? '').trim()
      if (!nextId) return
      setActiveChatTarget({ kind: 'session', id: nextId })
      applyChatCollapsed(false)
      void sessionView.load(nextId, { view: 'chat' })
      if (detail?.keepUrl) return
      if (isChatPagePath(window.location.pathname)) {
        if (getWorkbenchState().mode !== 'independent') {
          navigate(sessionAppPath(nextId))
        }
      } else {
        openOverlayComposer()
      }
    })
    const offChannel = onAppEvent('biu:open-channel', (detail) => {
      const nextChannelId = String(detail?.channelId ?? '').trim()
      if (!nextChannelId) return
      setActiveChatTarget({ kind: 'channel', id: nextChannelId })
      applyChatCollapsed(false)
    })
    return () => {
      offSession()
      offChannel()
    }
  }, [applyChatCollapsed, navigate, sessionView])

  useEffect(() => {
    return onAppEvent('biu:session-missing', (detail) => {
      const id = String(detail?.sessionId ?? '')
      if (!id) return
      const prefix = sessionAppPath(id)
      const path = location.pathname
      if (path === prefix || path.startsWith(`${prefix}/`)) navigate('/', { replace: true })
    })
  }, [location.pathname, navigate])

  useEffect(() => {
    if (activeModule === 'agent' && getChatOverlay()) closeChatOverlay()
  }, [activeModule])

  // /debug 兼容：直接重定向到当前 Agent 的原地轨迹视图
  useEffect(() => {
    const route = parseAppPath(location.pathname)
    if (route.kind !== 'session' || route.view !== 'debug') return
    navigate(`${sessionAppPath(route.sessionId)}?view=trajectory`, { replace: true })
  }, [location.pathname, navigate])

  useEffect(() => {
    void projectView.attachSession(sessionId, project)
  }, [sessionId, project, projectView])

  useEffect(() => {
    const unsub = projectView.subscribe(() => {
      const state = projectView.get()
      const current = sessionView.get()
      if (!state.sessionId || state.sessionId !== current.sessionId) return
      // attachSession 回写同内容时会再次进来；setProjectMeta 内部相等则 no-op，打断环
      sessionView.setProjectMeta(state.project)
    })
    return () => {
      unsub()
    }
  }, [projectView, sessionView])

  const currentAgentSession = useSessionViewValue(sessionSource, (state) =>
    activeAgentView !== 'chat' && state.sessionId
      ? state.sessions.find((item) => item.id === state.sessionId) ?? null
      : null,
  )
  const currentAgentTitle = currentAgentSession?.title?.trim() || '对话'
  const closeAgentSubView = useCallback(() => {
    sessionView.clearInspectCall()
    const targetId = routeSessionId || sessionId
    navigate(targetId ? sessionAppPath(targetId) : '/')
  }, [navigate, routeSessionId, sessionId, sessionView])

  const chatHeader = (
    <header className="chat-view-header" data-biu-ignore>
      <div className="chat-view-header-left min-w-0">
        {sidebarExpandOnChat ? (
          <button
            type="button"
            className="chat-view-header-expand"
            title="展开左侧边栏"
            aria-label="展开左侧边栏"
            data-testid="header-sidebar-expand"
            onClick={expandSidebar}
          >
            <ChevronDoubleRightIcon {...chromeIcon} />
          </button>
        ) : null}
        {activeAgentView !== 'chat' ? (
          <nav
            className="flex min-w-0 items-center gap-1"
            aria-label="代理视图面包屑"
            data-testid="agent-view-breadcrumb"
          >
            <button
              type="button"
              data-testid="agent-breadcrumb-parent"
              className="inline-flex h-7 max-w-[220px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-1.5 text-[13.5px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              title={`返回 ${currentAgentTitle}`}
              onClick={closeAgentSubView}
            >
              {currentAgentSession ? (
                <SidebarMascot
                  size={16}
                  sessionId={currentAgentSession.id}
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
              <span className="truncate">轨迹</span>
            </span>
          </nav>
        ) : project ? (
          <div className="chat-view-project" title={project.path ?? project.name}>
            <FolderGlyph className="chat-view-project-icon" />
            <span className="chat-view-project-name">{project.name}</span>
          </div>
        ) : null}
      </div>
      {activeAgentView === 'chat' ? (
        <ChatSessionTitle useSessionView={useSessionView} sessionView={sessionView} />
      ) : (
        <div />
      )}
      <div className="chat-view-header-right">
        <ChatSessionShare useSessionView={useSessionView} localOnly={workspaceLocation === 'device'} />
        <button
          type="button"
          className="chat-view-header-expand"
          title="配置"
          aria-label="配置"
          data-testid="header-config-toggle"
          onClick={() => setConfigOpen(true)}
        >
          <AdjustmentsHorizontalIcon {...chromeIcon} />
        </button>
        {canCollapseChat ? (
          <button
            type="button"
            className="chat-view-header-expand"
            title="收起聊天"
            aria-label="收起聊天"
            data-testid="chat-pane-collapse"
            onClick={() => applyChatCollapsed(true)}
          >
            <ChevronDoubleRightIcon {...chromeIcon} />
          </button>
        ) : (
          <button
            type="button"
            className={`chat-view-header-expand${inspectorOpen ? ' is-active' : ''}`}
            title={inspectorOpen ? '收起工作台' : '打开工作台'}
            aria-label={inspectorOpen ? '收起工作台' : '打开工作台'}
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
        <div className="chat-view-header-left">
          {project ? (
            <div className="chat-view-project" title={project.path ?? project.name}>
              <FolderGlyph className="chat-view-project-icon" />
              <span className="chat-view-project-name">{project.name}</span>
            </div>
          ) : null}
        </div>
        <ChatSessionTitle useSessionView={useSessionView} sessionView={sessionView} />
        <div className="chat-view-header-right">
          <button
            type="button"
            className="chat-view-header-expand"
            title="收起会话"
            aria-label="收起会话"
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
            title="在主栏打开"
            aria-label="在主栏打开"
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
            title="关闭会话"
            aria-label="关闭会话"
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
    [agentHref, navigate, project, sessionView, useSessionView],
  )

  const sidebarIconRail = sidebarNarrow && !leftDrawerOpen
  const channelsHeader = useMemo(
    () =>
      channelSidebarEntries.length > 0 ? (
        <>
          {channelSidebarEntries.map((entry) => {
            const extra = entry.props ? entry.props() : {}
            return (
              <entry.Component
                key={entry.id}
                {...extra}
                routeChannelId={routeChannelId}
                iconRail={sidebarIconRail}
                renderSlot={props.renderSlot}
              />
            )
          })}
        </>
      ) : null,
    [channelSidebarEntries, props.renderSlot, routeChannelId, sidebarIconRail],
  )

  const inspectorCornerDock = useMemo(
    () => (inspectorVisible ? <ShellDockPins useSessionView={useSessionView} inline onExpandChat={expandChatPane} /> : null),
    [expandChatPane, inspectorVisible, useSessionView],
  )

  return (
    <div
      ref={shellRef}
      className={`app-shell${leftPane
        ? ` app-shell-agent${leftHidden ? ' is-sidebar-collapsed' : ''}${sidebarNarrow && !leftHidden ? ' is-sidebar-narrow' : ''}${inspectorVisible ? ' is-inspector-open' : ''}${inspectorOverlay ? ' is-inspector-overlay' : ''}${chatHidden ? ' is-chat-collapsed' : ''
        }${columnResizing ? ' is-resizing' : ''}${windowResizing ? ' is-window-resizing' : ''}`
        : ` app-shell-module${inspectorVisible ? ' is-inspector-open' : ''}${inspectorOverlay ? ' is-inspector-overlay' : ''}${columnResizing ? ' is-resizing' : ''}${windowResizing ? ' is-window-resizing' : ''}`
        }${leftHidden ? ' is-left-hidden' : ''}`}
      data-testid="app-shell"
      style={
        (columnResizing
          ? {
              '--sidebar-flyout-width': `${Math.max(SIDEBAR_MIN, sidebarWidth)}px`,
            }
          : {
              '--sidebar-col': `${shellColumns.left}px`,
              '--sidebar-flyout-width': `${Math.max(SIDEBAR_MIN, sidebarWidth)}px`,
              '--inspector-width': `${shellColumns.inspector}px`,
              '--center-col': `${shellColumns.center}px`,
            }) as unknown as CSSProperties
      }
    >
      {leftPane ? (
        <ShellSidebarFrame
          visible={!leftHidden}
          narrow={sidebarNarrow}
          drawerOpen={leftDrawerOpen}
          onCollapse={collapseSidebar}
          onExpand={expandSidebar}
          onDrawerClose={closeLeftDrawer}
          onWidthChange={onSidebarWidthChange}
          onWidthLive={onSidebarWidthLive}
          testId={showChatSidebar ? 'chat-sidebar' : 'module-sidebar'}
          onSettings={openSettings}
          onSearch={openSearch}
          searchOpen={searchOpen}
        >
          <div className="app-stage">
            <div
              className={`app-stage-pane${showChatSidebar ? ' is-active' : ''}`}
              aria-hidden={!showChatSidebar}
              inert={!showChatSidebar || undefined}
            >
              {showChatSidebar || visitedChatSidebar ? (
                <Suspense fallback={null}>
                  <ChatSidebar
                    routeSessionId={routeSessionId}
                    routeChannelId={routeChannelId}
                    useSessionView={useSessionView}
                    sessionView={sessionView}
                    iconRail={sidebarIconRail}
                    channelsHeader={channelsHeader}
                  />
                </Suspense>
              ) : null}
            </div>
            <div
              className={`app-stage-pane app-side-bar-module-slot min-h-0 flex min-w-0 flex-1 flex-col overflow-hidden${showChatSidebar ? '' : ' is-active'}`}
              data-testid="module-sidebar"
              aria-hidden={showChatSidebar}
              inert={showChatSidebar || undefined}
            >
              {props.renderSlot('module-sidebar')}
            </div>
          </div>
        </ShellSidebarFrame>
      ) : null}

      <ShellDanceStage useSessionView={useSessionView} />
      {!inspectorVisible ? <ShellDockPins useSessionView={useSessionView} onExpandChat={expandChatPane} /> : null}

      <main className="app-stage" aria-hidden={chatHidden || undefined} inert={chatHidden || undefined}>
        <div
          className={`app-stage-pane${activeModule === 'agent' ? ' is-active' : ''}`}
          data-stage="agent"
          aria-hidden={activeModule !== 'agent'}
          inert={activeModule !== 'agent' || undefined}
        >
          {routeChannelId && channelStageEntries.length > 0 ? (
            <>
              {channelStageEntries.map((entry) => {
                const extra = entry.props ? entry.props() : {}
                return (
                  <entry.Component
                    key={entry.id}
                    {...extra}
                    channelId={routeChannelId}
                    leftHidden={sidebarExpandOnChat}
                    expandSidebar={expandSidebar}
                    inspectorOpen={canCollapseChat ? true : inspectorOpen}
                    toggleInspector={canCollapseChat ? () => applyChatCollapsed(true) : toggleInspector}
                    rightToggleTitle={canCollapseChat ? '收起聊天' : undefined}
                    renderSlot={props.renderSlot}
                  />
                )
              })}
            </>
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

      <SessionConfigDialog
        open={configOpen}
        onClose={() => setConfigOpen(false)}
        useSessionView={useSessionView}
        sessionView={sessionView}
        capabilitiesSection={
          sessionId ? (
            <AgentCapabilitiesPanel
              sessionId={sessionId}
              active={configOpen}
              variant="inline"
              onNavigateAway={() => setConfigOpen(false)}
            />
          ) : null
        }
      />

      {settingsOpen
        ? createPortal(
          <div
            className="biu-float-overlay"
            data-testid="settings-dialog"
            onClick={() => setSettingsOpen(false)}
          >
            <div
              className="biu-float settings-float"
              role="dialog"
              aria-modal="true"
              aria-label="设置"
              onClick={(event) => event.stopPropagation()}
            >
              <nav className="settings-rail" aria-label="设置分类">
                {[
                  {
                    group: '账户',
                    items: [
                      { key: 'account', label: '账户', Icon: UserCircleIcon },
                      { key: 'connections', label: '连接', Icon: CloudIcon },
                      { key: 'security', label: '安全', Icon: ShieldCheckIcon },
                    ],
                  },
                  {
                    group: '工作区',
                    items: [
                      { key: 'workspace', label: '空间', Icon: CircleStackIcon },
                      { key: 'members', label: '成员', Icon: UserGroupIcon },
                      { key: 'mcp', label: 'MCP', Icon: LinkIcon },
                      { key: 'permissions', label: '权限', Icon: LockClosedIcon },
                    ].filter((item) => item.key !== 'members' || workspaceLocation === 'cloud'),
                  },
                  {
                    group: '偏好设置',
                    items: [
                      { key: 'style', label: '样式', Icon: SwatchIcon },
                      { key: 'shortcuts', label: '快捷键', Icon: CommandLineIcon },
                    ],
                  },
                  ...(isSuperAdmin
                    ? [
                        {
                          group: '平台管理',
                          items: [{ key: 'public-plugins', label: '公共插件', Icon: GlobeAltIcon }],
                        },
                      ]
                    : []),
                ].map((section) => (
                  <div key={section.group} className="settings-rail-group">
                    <div className="settings-rail-heading">{section.group}</div>
                    <ul className="settings-rail-list">
                      {section.items.map((item) => (
                        <li key={item.key}>
                          <button
                            type="button"
                            className={`settings-nav-btn${settingsTab === item.key ? ' is-on' : ''}`}
                            onClick={() => setSettingsTab(item.key)}
                          >
                            <item.Icon {...chromeIcon} />
                            {item.label}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </nav>
              <div className="settings-body">
                <button
                  type="button"
                  className="biu-float-close settings-body-close"
                  title="关闭"
                  aria-label="关闭"
                  onClick={() => setSettingsOpen(false)}
                >
                  <XMarkIcon {...chromeIcon} />
                </button>
                <div className="settings-pane">
                  <Suspense fallback={null}>
                    {settingsTab === 'account' ? <ShellSettingsAccount /> : null}
                    {settingsTab === 'connections' ? <ShellSettingsConnections /> : null}
                    {settingsTab === 'security' ? <ShellSettingsSecurity /> : null}
                    {settingsTab === 'workspace' ? <ShellSettingsWorkspace /> : null}
                    {settingsTab === 'members' && workspaceLocation === 'cloud' ? <ShellSettingsMembers /> : null}
                    {settingsTab === 'style' ? <ShellSettingsAppearance /> : null}
                    {settingsTab === 'mcp' ? <ShellSettingsMcp onLeave={() => setSettingsOpen(false)} /> : null}
                    {settingsTab === 'permissions' ? <ShellSettingsPermissions /> : null}
                    {settingsTab === 'shortcuts' ? <ShellSettingsShortcuts /> : null}
                    {settingsTab === 'public-plugins' && isSuperAdmin ? <ShellSettingsPublicPlugins /> : null}
                  </Suspense>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )
        : null}
      {searchOpen ? (
        <ShellSearchPortal
          useSessionView={useSessionView}
          focusSeq={searchFocusSeq}
          onClose={closeSearch}
        />
      ) : null}
      {props.renderSlot('root-overlays')}
    </div>
  )
}

export function apply(ctx: Context) {
  new ShellDataService(ctx)
  new WorkbenchService(ctx)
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
  ctx.slots.fill('root', function ShellEntry(props: SlotProps) {
    return (
      <AuthGate>
        <Shell {...props} />
      </AuthGate>
    )
  }, {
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
  })
}
