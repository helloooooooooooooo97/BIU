import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import {
  Virtualizer,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  type VirtualItem,
} from '@tanstack/react-virtual'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  isMascotDancing,
  subscribeMascotDance,
} from '@biu/public-mascot'
import { emitAppEvent } from '@biu/biu-ui/app-events'
import { ChatCount } from '@biu/biu-ui/chat-count'
import { SidebarFold } from '@biu/biu-ui/sidebar-fold'
import { useSidebarViewPrefs } from '@biu/biu-ui/sidebar-filter-menu'
import { useActiveWorkspaceLocation } from './shell-auth-gate.tsx'
import {
  bindSessionView,
  sessionAppPath,
  useSessionViewValue,
  useSidebarCollapseStore,
  type SessionListItem,
  type SessionViewService,
  type SidebarSection,
  type SidebarSectionKind,
} from '@biu/web-session-view'
import { SIDEBAR_ROW_MAIN_CLASS } from '@biu/web-session-view/sidebar-row'
import { chromeIcon, chromeIconClass } from './chrome-icon.ts'
import { isChatPagePath, openOverlayComposer } from './chat-overlay.ts'
import {
  ChevronRightIcon,
  ClockIcon,
  PlusIcon,
} from '@heroicons/react/16/solid'
import { getWorkbenchState } from './workbench-store.ts'
import {
  filterSessionsByPrefs,
  flattenRailSessions,
  groupSessionsForSidebar,
  resolveSidebarGroupProjectPath,
  useCloudSessionCreators,
  type AgentSubView,
  type ChatMemberInfo,
} from './chat-sidebar-helpers.ts'
import {
  AgentSectionActions,
  GroupFoldGlyph,
  SessionRow,
} from './chat-sidebar-session-row.tsx'
import { ChatSidebarWorkbenches } from './chat-sidebar-workbenches.tsx'

export { resolveSidebarGroupProjectPath } from './chat-sidebar-helpers.ts'

/** 与 web/sidebar.css 中 --biu-sidebar-row-height (32px) + margin-bottom (1px) 对齐 */
const SESSION_ROW_PX = 33
const SESSION_RAIL_ROW_PX = 36
const SESSION_WINDOW_OVERSCAN = 4
const SESSION_SUB_ROWS_PX = SESSION_ROW_PX + 2

const sessionRowMainClass = SIDEBAR_ROW_MAIN_CLASS

/** 弹层里的会话行改成按钮（点了要关弹层），页面里的行仍是真链接。 */
const sessionRowMainProps = {
  draggable: false,
  onDragStart: (event: DragEvent<HTMLElement>) => event.preventDefault(),
  className: sessionRowMainClass,
  'data-dock-tip-at': 'e',
} as const

type SessionVirtualSnapshot = {
  items: VirtualItem[]
  totalSize: number
  scrollMargin: number
}

function sameSessionVirtualSnapshot(a: SessionVirtualSnapshot, b: SessionVirtualSnapshot): boolean {
  if (a.totalSize !== b.totalSize || a.scrollMargin !== b.scrollMargin || a.items.length !== b.items.length) {
    return false
  }
  for (let i = 0; i < a.items.length; i += 1) {
    const x = a.items[i]!
    const y = b.items[i]!
    if (x.key !== y.key || x.index !== y.index || x.start !== y.start || x.size !== y.size) return false
  }
  return true
}

function runWithFlag(flagRef: { current: boolean }, fn: () => void) {
  flagRef.current = true
  try {
    fn()
  } finally {
    flagRef.current = false
  }
}

const WindowedSessionList = memo(function WindowedSessionList({
  sessions,
  rowKey,
  highlightId,
  activeView = '',
  expandedSessions,
  onToggleExpand,
  busySessions,
  dancing,
  creatorOf,
  showTime = true,
  onDelete,
  onPin,
  onOpen,
  iconRail,
}: {
  sessions: SessionListItem[]
  rowKey: string
  highlightId: string | null
  activeView?: AgentSubView
  expandedSessions?: Record<string, boolean>
  onToggleExpand?: (id: string) => void
  busySessions: Record<string, true>
  dancing: boolean
  creatorOf?: (item: SessionListItem) => ChatMemberInfo | null
  showTime?: boolean
  onDelete: (item: SessionListItem) => void
  onPin: (item: SessionListItem) => void
  onOpen?: (item: SessionListItem) => void
  iconRail?: boolean
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null)
  const bindHost = useCallback((node: HTMLDivElement | null) => {
    hostRef.current = node
    setScrollEl(node?.closest('[data-chat-scroll]') as HTMLElement | null)
  }, [])
  const canExpand = !iconRail && !onOpen && Boolean(onToggleExpand)
  const isRowExpanded = useCallback(
    (id: string) => {
      if (!canExpand) return false
      const explicit = expandedSessions?.[id]
      if (explicit !== undefined) return explicit
      return Boolean(id === highlightId && activeView)
    },
    [activeView, canExpand, expandedSessions, highlightId],
  )
  const count = sessions.length
  const virtualizerRef = useRef<Virtualizer<HTMLElement, Element> | null>(null)
  const inEffectRef = useRef(false)
  const [snapshot, setSnapshot] = useState<SessionVirtualSnapshot>({
    items: [],
    totalSize: 0,
    scrollMargin: 0,
  })

  const syncSnapshot = useCallback((instance: Virtualizer<HTMLElement, Element>, sync: boolean) => {
    const next: SessionVirtualSnapshot = {
      items: instance.getVirtualItems(),
      totalSize: instance.getTotalSize(),
      scrollMargin: instance.options.scrollMargin,
    }
    const apply = () => setSnapshot((prev) => (sameSessionVirtualSnapshot(prev, next) ? prev : next))
    if (sync && !inEffectRef.current) {
      flushSync(apply)
    } else {
      apply()
    }
  }, [])

  useLayoutEffect(() => {
    const instance = new Virtualizer<HTMLElement, Element>({
      count: 0,
      getScrollElement: () => null,
      estimateSize: () => SESSION_ROW_PX,
      overscan: SESSION_WINDOW_OVERSCAN,
      scrollMargin: 0,
      observeElementRect,
      observeElementOffset,
      scrollToFn: elementScroll,
      onChange: (inst, sync) => syncSnapshot(inst, sync),
    })
    virtualizerRef.current = instance
    const unmount = instance._didMount()
    return () => {
      unmount()
      virtualizerRef.current = null
    }
  }, [syncSnapshot])

  useLayoutEffect(() => {
    const instance = virtualizerRef.current
    if (!instance) return
    runWithFlag(inEffectRef, () => {
      const scrollMargin = hostRef.current?.offsetTop ?? 0
      instance.setOptions({
        ...instance.options,
        count,
        getScrollElement: () => scrollEl,
        estimateSize: (index) => {
          if (iconRail) return SESSION_RAIL_ROW_PX
          const item = sessions[index]
          if (item && isRowExpanded(item.id)) return SESSION_ROW_PX + SESSION_SUB_ROWS_PX
          return SESSION_ROW_PX
        },
        overscan: SESSION_WINDOW_OVERSCAN,
        scrollMargin,
        observeElementRect,
        observeElementOffset,
        scrollToFn: elementScroll,
        onChange: (inst, sync) => syncSnapshot(inst, sync),
      })
      instance._willUpdate()
      instance.measure()
      syncSnapshot(instance, false)
    })
  }, [activeView, count, expandedSessions, highlightId, iconRail, isRowExpanded, scrollEl, sessions, syncSnapshot])

  const items = snapshot.items
  const start = items[0]?.index ?? 0
  const end = items.length ? (items[items.length - 1]?.index ?? 0) + 1 : 0

  return (
    <div
      ref={bindHost}
      className="sidebar-session-window"
      data-session-window=""
      data-session-window-start={start}
      data-session-window-end={end}
      data-session-window-count={count}
      style={{ height: snapshot.totalSize, position: 'relative' }}
    >
      {items.map((row) => {
        const item = sessions[row.index]
        if (!item) return null
        const expanded = isRowExpanded(item.id)
        return (
          <div
            key={`${rowKey}:${item.id}`}
            data-index={row.index}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              transform: `translateY(${row.start - snapshot.scrollMargin}px)`,
            }}
          >
            <SessionRow
              item={item}
              active={item.id === highlightId}
              activeView={item.id === highlightId ? activeView : ''}
              expanded={expanded}
              canExpand={canExpand}
              iconRail={iconRail}
              busy={Boolean(busySessions[item.id])}
              dancing={dancing}
              creator={creatorOf?.(item) ?? null}
              showTime={showTime}
              rowMainProps={sessionRowMainProps}
              onToggleExpand={onToggleExpand}
              onDelete={onDelete}
              onPin={onPin}
              onOpen={onOpen}
            />
          </div>
        )
      })}
    </div>
  )
})

export type ChatSidebarProps = {
  routeSessionId: string | null
  routeChannelId?: string | null
  useSessionView: ReturnType<typeof bindSessionView>
  sessionView: SessionViewService
  /** 弹层（小人菜单）里使用时：会话行变成按钮并关闭弹层，不再做页面跳转。 */
  popoverClose?: () => void
  iconRail?: boolean
  /** 置于「代理」上方的 Slack 风格群聊与成员私聊分区（由 core-chat 槽位注入）。 */
  channelsHeader?: ReactNode
}

/**
 * 独立订阅折叠态与 sessions：组展开/收缩只重渲侧栏，不拖垮 Shell 里的 Chat Markdown 主区。
 * 外框（品牌头、收起/展开、拖宽）由 Shell 的 ShellSidebarFrame 提供，这里只画列表本体。
 */
export const ChatSidebar = memo(function ChatSidebar({
  routeSessionId,
  routeChannelId,
  useSessionView,
  sessionView,
  popoverClose,
  iconRail = false,
  channelsHeader,
}: ChatSidebarProps) {
  const navigate = useNavigate()
  const sessionSource = sessionView ?? useSessionView
  const sessions = useSessionViewValue(sessionSource, (state) => state.sessions)
  const sessionId = useSessionViewValue(sessionSource, (state) => state.sessionId)
  // 用签名订阅，避免 busySessions 对象引用抖动导致整栏重渲
  const busySignature = useSessionViewValue(sessionSource, (state) =>
    Object.keys(state.busySessions)
      .sort()
      .join(','),
  )
  const busySessions = useMemo(() => {
    const map: Record<string, true> = {}
    if (!busySignature) return map
    for (const id of busySignature.split(',')) {
      if (id) map[id] = true
    }
    return map
  }, [busySignature])
  const collapsedProjects = useSidebarCollapseStore((state) => state.collapsed)
  const toggleProjectGroup = useSidebarCollapseStore((state) => state.toggle)
  const expandProjectGroup = useSidebarCollapseStore((state) => state.expand)
  const [agentPrefs, patchAgentPrefs, resetAgentPrefs] = useSidebarViewPrefs('biu.sidebar.agents.view', {
    groupBy: 'none',
    orderBy: 'updated',
    status: 'all',
    starred: 'all',
    showTime: true,
  })
  const filteredSessions = useMemo(
    () => filterSessionsByPrefs(sessions, busySessions, agentPrefs),
    [agentPrefs, busySessions, sessions],
  )
  const sections = useMemo(
    () => groupSessionsForSidebar(filteredSessions, agentPrefs),
    [agentPrefs, filteredSessions],
  )
  const railSessions = useMemo(
    () => (iconRail ? flattenRailSessions(sections) : []),
    [iconRail, sections],
  )
  const toggleSection = useCallback(
    (kind: SidebarSectionKind) => {
      toggleProjectGroup(`chat.section.${kind}`)
    },
    [toggleProjectGroup],
  )
  const dancing = useSyncExternalStore(
    subscribeMascotDance,
    () => isMascotDancing(),
    () => false,
  )
  const prevRouteSessionRef = useRef<string | null>(null)

  // 仅在「切到」另一会话时展开其所在组；列表刷新不会顶开用户刚折叠的组
  useLayoutEffect(() => {
    const prev = prevRouteSessionRef.current
    prevRouteSessionRef.current = routeSessionId
    if (!routeSessionId || prev === routeSessionId) return
    const group = sections
      .flatMap((section) => section.groups ?? [])
      .find((item) => item.sessions.some((row) => row.id === routeSessionId))
    if (!group) return
    expandProjectGroup(group.key)
  }, [routeSessionId, sections, expandProjectGroup])

  const popover = Boolean(popoverClose)
  const highlightId = routeChannelId ? null : popover ? sessionId : routeSessionId
  // 已经在主壳层里就直接换 session；独立工作台模式下保持工作台 URL 不变。
  const openSessionPath = useCallback(
    (id: string) => {
      if (isChatPagePath(window.location.pathname)) {
        if (getWorkbenchState().mode === 'independent') {
          emitAppEvent('biu:open-session', { sessionId: id, keepUrl: true })
        } else {
          navigate(sessionAppPath(id))
        }
      } else {
        openOverlayComposer()
      }
    },
    [navigate],
  )

  const createChat = useCallback(
    (opts: { projectPath?: string; createProject?: boolean } = {}) => {
      void sessionView
        .newSession(opts)
        .then((id) => {
          popoverClose?.()
          openSessionPath(id)
        })
        .catch((error) => {
          console.warn('[chat-sidebar] failed to create session', error)
        })
    },
    [openSessionPath, popoverClose, sessionView],
  )

  const openSession = useCallback(
    (item: SessionListItem) => {
      void sessionView.load(item.id, { view: 'chat' })
      openSessionPath(item.id)
      popoverClose?.()
    },
    [openSessionPath, popoverClose, sessionView],
  )

  const deleteChat = useCallback(
    (item: SessionListItem) => {
      const wasActive = item.id === sessionId
      void sessionView.deleteSession(item.id).then(() => {
        if (popover || !wasActive) return
        const next = sessionView.get().sessionId
        navigate(next ? sessionAppPath(next) : '/')
      })
    },
    [navigate, popover, sessionId, sessionView],
  )

  const pinChat = useCallback(
    (item: SessionListItem) => {
      void sessionView.setSessionPinned(item.id, !item.pinned)
    },
    [sessionView],
  )

  const workspaceLocation = useActiveWorkspaceLocation()
  const isCloudSpace = workspaceLocation === 'cloud'
  const { myAccountId, membersById } = useCloudSessionCreators(isCloudSpace)
  const creatorOf = useCallback(
    (item: SessionListItem): ChatMemberInfo | null => {
      if (!isCloudSpace || !myAccountId) return null
      const creatorId = item.createdBy?.trim()
      if (!creatorId || creatorId === myAccountId) return null
      const member = membersById.get(creatorId)
      return member ?? { id: creatorId, name: creatorId.slice(0, 8) }
    },
    [isCloudSpace, myAccountId, membersById],
  )

  const location = useLocation()
  const activeAgentView: AgentSubView = useMemo(() => {
    const raw = new URLSearchParams(location.search).get('view')
    return raw === 'trajectory' ? raw : ''
  }, [location.search])
  const [expandedSessions, setExpandedSessions] = useState<Record<string, boolean>>({})
  const toggleSessionExpand = useCallback(
    (id: string) => {
      setExpandedSessions((prev) => {
        const current = prev[id] ?? Boolean(id === highlightId && activeAgentView)
        return { ...prev, [id]: !current }
      })
    },
    [activeAgentView, highlightId],
  )

  const list = (_section: SidebarSection, rowKey: string, rows: SessionListItem[]) => (
    <WindowedSessionList
      sessions={rows}
      rowKey={rowKey}
      highlightId={highlightId}
      activeView={activeAgentView}
      expandedSessions={expandedSessions}
      onToggleExpand={popover ? undefined : toggleSessionExpand}
      busySessions={busySessions}
      dancing={dancing}
      creatorOf={creatorOf}
      showTime={agentPrefs.showTime}
      onDelete={deleteChat}
      onPin={pinChat}
      onOpen={popover ? openSession : undefined}
      iconRail={iconRail}
    />
  )

  const body = (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="sidebar-create-agent-head">
        <button
          type="button"
          className="sidebar-create-agent"
          aria-label="添加 Agent"
          data-dock-tip="添加 Agent"
          data-dock-tip-at="e"
          onClick={() => createChat()}
        >
          <PlusIcon {...chromeIcon} />
          <span className="sidebar-label">添加 Agent</span>
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-3" data-chat-scroll="">
        {iconRail ? (
          <div className="min-w-0">
            {channelsHeader}
            <WindowedSessionList
              sessions={railSessions}
              rowKey="rail"
              highlightId={highlightId}
              busySessions={busySessions}
              dancing={dancing}
              onDelete={deleteChat}
              onPin={pinChat}
              onOpen={popover ? openSession : undefined}
              iconRail
            />
          </div>
        ) : (
          <div className="mt-2 space-y-1.5">
            {channelsHeader}
            {sections.map((section) => {
              const sectionCollapsed = Boolean(collapsedProjects[`chat.section.${section.kind}`])
              const count =
                section.sessions?.length ?? section.groups?.reduce((sum, group) => sum + group.sessions.length, 0) ?? 0
              return (
                <section key={section.kind} className="min-w-0">
                  <div className="sidebar-section-head min-w-0">
                    <button
                      type="button"
                      className="flex h-full min-h-8 min-w-0 flex-1 items-center gap-2 text-left text-[12px] font-bold tracking-wider"
                      aria-expanded={!sectionCollapsed}
                      onClick={() => toggleSection(section.kind)}
                    >
                      <span className="min-w-0 flex-1 truncate tracking-normal">{section.label}</span>
                    </button>
                    <ChatCount count={count} />
                    {section.kind === 'project' ? (
                      <AgentSectionActions
                        agentPrefs={agentPrefs}
                        onPatchPrefs={patchAgentPrefs}
                        onResetPrefs={resetAgentPrefs}
                        onCreateChat={() => createChat()}
                      />
                    ) : null}
                  </div>

                  <SidebarFold open={!sectionCollapsed}>
                    <div className="sidebar-section-rows flex min-w-0 flex-col pt-0.5">
                      {!sectionCollapsed && section.sessions
                        ? list(section, section.kind === 'pinned' ? 'pinned' : 'flat', section.sessions)
                        : null}
                      {section.groups?.map((group) => {
                        const collapsed = Boolean(collapsedProjects[group.key])
                        const isTimeGroup = group.key.startsWith('time:')
                        const addLabel = group.kind === 'ungrouped' ? '在未分组下添加会话' : `在 ${group.label} 下添加会话`
                        return (
                          <div key={group.key} className="min-w-0">
                            <div className="sidebar-group-head">
                              <div
                                role="button"
                                tabIndex={0}
                                className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left text-[14px] font-medium tracking-normal text-inherit outline-none hover:text-(--biu-color-text) focus-visible:ring-1 focus-visible:ring-(--biu-color-border)"
                                title={group.path ?? group.label}
                                aria-expanded={!collapsed}
                                onClick={() => toggleProjectGroup(group.key)}
                                onKeyDown={(event) => {
                                  if (event.key !== 'Enter' && event.key !== ' ') return
                                  event.preventDefault()
                                  toggleProjectGroup(group.key)
                                }}
                              >
                                <span className="grid size-6 shrink-0 place-items-center" aria-hidden>
                                  {isTimeGroup ? (
                                    <span className="sidebar-rail-icon sidebar-group-fold">
                                      <span className="sidebar-group-fold-face">
                                        <ClockIcon {...chromeIcon} />
                                      </span>
                                      <span className="sidebar-group-fold-chevron">
                                        <ChevronRightIcon
                                          className={chromeIconClass(`opacity-80 sidebar-chevron${collapsed ? '' : ' is-open'}`)}
                                        />
                                      </span>
                                    </span>
                                  ) : (
                                    <GroupFoldGlyph group={group} collapsed={collapsed} />
                                  )}
                                </span>
                                <span className="sidebar-label min-w-0 flex-1 truncate">{group.label}</span>
                              </div>
                              <ChatCount count={group.sessions.length} />
                              {!isTimeGroup ? (
                                <button
                                  type="button"
                                  className="sidebar-add"
                                  title={addLabel}
                                  aria-label={addLabel}
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    const projectPath = resolveSidebarGroupProjectPath(group, isCloudSpace)
                                    createChat(projectPath ? { projectPath, createProject: isCloudSpace } : {})
                                  }}
                                >
                                  <PlusIcon {...chromeIcon} />
                                </button>
                              ) : null}
                            </div>
                            <SidebarFold open={!collapsed} className="sidebar-session-list min-w-0">
                              {!sectionCollapsed && !collapsed ? list(section, group.key, group.sessions) : null}
                            </SidebarFold>
                          </div>
                        )
                      })}
                    </div>
                  </SidebarFold>
                </section>
              )
            })}

            {/* 浏览：集中展示自定义工作台，支持新建、切换以及展开二级查看/切换已打开标签页 */}
            <ChatSidebarWorkbenches popoverClose={popoverClose} />
          </div>
        )}
      </div>
    </div>
  )

  if (!popoverClose) return body

  return (
    <div
      className="brand-agent-menu chat-sidebar-popover"
      data-testid="dock-chat-sidebar"
      role="dialog"
      aria-label="会话"
    >
      {body}
    </div>
  )
})
