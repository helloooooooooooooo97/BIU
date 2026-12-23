import { lazy, memo, Suspense, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router-dom'
import { useT } from '@biu/public-i18n/react'
import './locales/index.ts'
import type { SlotProps, SlotsService } from '@biu/web-slots'
import { useSlotEntries } from '@biu/web-slots'
import {
  bindSessionView,
  isAgentStateActive,
  sessionAppPath,
  useSessionViewValue,
  type SessionViewService,
} from '@biu/web-session-view'
import {
  BrandCornerMascot,
  DanceStage,
  isMascotDancing,
  mascotDanceShape,
  subscribeMascotDance,
} from '@biu/public-mascot'
import { SessionConfigDialog } from '@biu/web-session-view/dialog'
import { AgentCapabilitiesPanel } from './agent-capabilities-popover.tsx'
import {
  closeChatOverlay,
  getChatOverlay,
  isAgentPagePath,
  isChatPagePath,
  requestComposerFocus,
  subscribeChatOverlay,
} from './chat-overlay.ts'
import { ShellSidebarFrame } from './shell-sidebar-frame.tsx'
import { ShellNavPinnedAgents } from './shell-nav-pinned-agents.tsx'

const ChatSidebar = lazy(() => import('./chat-sidebar.tsx').then((m) => ({ default: m.ChatSidebar })))
const ShellSearchPanel = lazy(() => import('./shell-search.tsx').then((m) => ({ default: m.ShellSearchPanel })))

export function DockSessionMascot({
  useSessionView,
  onExpandChat,
}: {
  useSessionView: ReturnType<typeof bindSessionView>
  onExpandChat?: () => void
}) {
  const location = useLocation()
  const navigate = useNavigate()
  const agents = useSessionViewValue(useSessionView, (state) => state.sessions)
  const activeId = useSessionViewValue(useSessionView, (state) => state.agentId)
  const overlayOpen = useSyncExternalStore(subscribeChatOverlay, getChatOverlay, () => false)
  const onChatPage = isChatPagePath(location.pathname)
  const targetAgentId = activeId || agents[0]?.id || ''
  const agentTargetHref = targetAgentId ? sessionAppPath(targetAgentId) : '/'
  const agentStates = useSessionViewValue(useSessionView, (state) => state.agentStates)
  const activeStatus = activeId ? agentStates?.[activeId] : undefined
  const busy = isAgentStateActive(activeStatus)
  if (!onChatPage && overlayOpen) return null
  return (
    <BrandCornerMascot
      agents={agents}
      activeId={activeId}
      status={activeStatus}
      agentStatuses={agentStates}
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

export function ShellDockPins({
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

export const PluginModuleStage = memo(function PluginModuleStage({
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

export const ShellDanceStage = memo(function ShellDanceStage({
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

export const ShellSearchPortal = memo(function ShellSearchPortal({
  useSessionView,
  focusSeq,
  isSuperAdmin,
  onClose,
}: {
  useSessionView: ReturnType<typeof bindSessionView>
  focusSeq: number
  isSuperAdmin?: boolean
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
      <ShellSearchPanel sessions={sessions} isSuperAdmin={isSuperAdmin} onClose={onClose} focusSeq={focusSeq} />
    </Suspense>,
    document.body,
  )
})

export const ShellLeftSidebarPane = memo(function ShellLeftSidebarPane({
  visible,
  narrow,
  drawerOpen,
  onCollapse,
  onExpand,
  onDrawerClose,
  onWidthChange,
  onWidthLive,
  showChatSidebar,
  visitedChatSidebar,
  routeAgentId,
  routeChannelId,
  useSessionView,
  sessionView,
  sidebarIconRail,
  channelsHeader,
  onSettings,
  onSearch,
  searchOpen,
  inspectorOpen,
  renderSlot,
}: {
  visible: boolean
  narrow: boolean
  drawerOpen: boolean
  onCollapse: () => void
  onExpand: () => void
  onDrawerClose: () => void
  onWidthChange: (width: number) => void
  onWidthLive: (width: number) => void
  showChatSidebar: boolean
  visitedChatSidebar: boolean
  routeAgentId: string | null
  routeChannelId: string | null
  useSessionView: ReturnType<typeof bindSessionView>
  sessionView: SessionViewService
  sidebarIconRail: boolean
  channelsHeader: ReactNode
  onSettings: (tab?: string) => void
  onSearch: () => void
  searchOpen: boolean
  inspectorOpen: boolean
  renderSlot: SlotProps['renderSlot']
}) {
  return (
    <ShellSidebarFrame
      visible={visible}
      narrow={narrow}
      drawerOpen={drawerOpen}
      onCollapse={onCollapse}
      onExpand={onExpand}
      onDrawerClose={onDrawerClose}
      onWidthChange={onWidthChange}
      onWidthLive={onWidthLive}
      testId={showChatSidebar ? 'chat-sidebar' : 'module-sidebar'}
      onSettings={onSettings}
      onSearch={onSearch}
      searchOpen={searchOpen}
      inspectorOpen={inspectorOpen}
      navPinnedSlot={
        <ShellNavPinnedAgents
          routeAgentId={routeAgentId}
          routeChannelId={routeChannelId}
          useSessionView={useSessionView}
          sessionView={sessionView}
          iconRail={sidebarIconRail}
          onOpenAgent={drawerOpen ? onDrawerClose : undefined}
        />
      }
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
                routeAgentId={routeAgentId}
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
          {renderSlot('module-sidebar')}
        </div>
      </div>
    </ShellSidebarFrame>
  )
})

export const ShellSessionConfigModal = memo(function ShellSessionConfigModal({
  open,
  onClose,
  useSessionView,
  sessionView,
  agentId,
}: {
  open: boolean
  onClose: () => void
  useSessionView: ReturnType<typeof bindSessionView>
  sessionView: SessionViewService
  agentId: string | null
}) {
  return (
    <SessionConfigDialog
      open={open}
      onClose={onClose}
      useSessionView={useSessionView}
      sessionView={sessionView}
      agentId={agentId}
      capabilitiesSection={
        agentId ? (
          <AgentCapabilitiesPanel
            agentId={agentId}
            active={open}
            variant="inline"
            onNavigateAway={onClose}
          />
        ) : null
      }
    />
  )
})

export const ShellChannelsHeader = memo(function ShellChannelsHeader({
  slots,
  routeChannelId,
  sidebarIconRail,
  renderSlot,
}: {
  slots: SlotsService
  routeChannelId: string | null
  sidebarIconRail: boolean
  renderSlot: SlotProps['renderSlot']
}) {
  const entries = useSlotEntries(slots, 'chat-sidebar-channels')
  if (entries.length === 0) return null
  return (
    <>
      {entries.map((entry) => {
        const extra = entry.props ? entry.props() : {}
        return (
          <entry.Component
            key={entry.id}
            {...extra}
            routeChannelId={routeChannelId}
            iconRail={sidebarIconRail}
            renderSlot={renderSlot}
          />
        )
      })}
    </>
  )
})

export const ShellChannelStagePane = memo(function ShellChannelStagePane({
  slots,
  channelId,
  leftHidden,
  expandSidebar,
  canCollapseChat,
  inspectorOpen,
  onCollapseChat,
  toggleInspector,
  renderSlot,
}: {
  slots: SlotsService
  channelId: string
  leftHidden: boolean
  expandSidebar: () => void
  canCollapseChat: boolean
  inspectorOpen: boolean
  onCollapseChat: () => void
  toggleInspector: () => void
  renderSlot: SlotProps['renderSlot']
}) {
  const t = useT('shell')
  const entries = useSlotEntries(slots, 'channel-stage')
  return (
    <>
      {entries.map((entry) => {
        const extra = entry.props ? entry.props() : {}
        return (
          <entry.Component
            key={entry.id}
            {...extra}
            channelId={channelId}
            leftHidden={leftHidden}
            expandSidebar={expandSidebar}
            inspectorOpen={canCollapseChat ? true : inspectorOpen}
            toggleInspector={canCollapseChat ? onCollapseChat : toggleInspector}
            rightToggleTitle={canCollapseChat ? t('shell.collapseChat') : undefined}
            renderSlot={renderSlot}
          />
        )
      })}
    </>
  )
})
