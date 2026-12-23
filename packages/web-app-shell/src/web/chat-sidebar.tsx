import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { useI18n } from '@biu/public-i18n/react'
import './locales/index.ts'
import {
  isMascotDancing,
  resolveMascotStatus,
  subscribeMascotDance,
  type AgentActivityState,
} from '@biu/public-mascot'
import {
  getAgentCoarseState,
  getAgentCoarseSummaryVersion,
  getAgentStatusesSnapshot,
  isAgentStateActive,
  subscribeAgentCoarseSummary,
} from '@biu/web-client/agent-status'
import { emitAppEvent } from '@biu/web-client/app-events'
import { apiFetch } from '@biu/web-client/api-client'
import type { PipelineHandoffMode } from '@biu/types/session'
import { ChatCount } from '@biu/biu-ui/chat-count'
import { SidebarFold } from '@biu/biu-ui/sidebar-fold'
import { useSidebarViewPrefs } from '@biu/biu-ui/sidebar-filter-menu'
import { useCompilerSafeVirtualizer } from '@biu/biu-ui/virtualizer'
import { useActiveWorkspaceLocation } from './shell-auth-gate.tsx'
import {
  aggregateRaceGroupStatus,
  aggregateSpawnNodeDescendantsStatus,
  bindSessionView,
  buildSessionSpawnTree,
  countRaceGroupSessions,
  countSidebarGroupSessions,
  countSidebarSectionSessions,
  countWorktreeGroupSessions,
  findSessionExpandKeys,
  flattenSessionSpawnTree,
  resolveSpawnParentId,
  sessionAppPath,
  spawnGroupKey,
  summarizePipelineLoopProgress,
  summarizePipelineProgress,
  useSessionViewValue,
  useSidebarCollapseStore,
  type AgentStatusSnapshot,
  type FlattenedSpawnTreeRow,
  type SessionListItem,
  type SessionPipelineLoopGroup,
  type SessionPipelineLoopIteration,
  type SessionRaceGroup,
  type SessionSpawnTreeNode,
  type SessionViewService,
  type SessionWorktreeGroup,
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
import { shouldKeepWorkbenchUrl } from './workbench-url-sync.ts'
import { chatSplitStore, setAgentDragPayload } from './chat-split-store.ts'
import {
  consumeLegacyNavPinnedAgentIds,
  filterSessionsByPrefs,
  flattenRailSessions,
  groupSessionsForSidebar,
  resolveSidebarGroupProjectPath,
  useCloudSessionCreators,
  type ChatMemberInfo,
} from './chat-sidebar-helpers.ts'
import { requestModelSessionRename } from './chat-session-title.tsx'
import {
  AgentSectionActions,
  GroupFoldGlyph,
  PipelineFoldGlyph,
  PipelineLoopFoldGlyph,
  PipelineLoopIterFoldGlyph,
  PipelineTopologyGlyph,
  RaceFoldGlyph,
  SessionRow,
  WorktreeFoldGlyph,
  type SessionRowPipelineStepMeta,
  type SessionRowSpawnMeta,
} from './chat-sidebar-session-row.tsx'
import {
  FLAT_SIDEBAR_OVERSCAN,
  FLAT_SIDEBAR_ROW_PX,
  FLAT_SIDEBAR_VIRTUAL_THRESHOLD,
  estimateFlatSidebarNodeSize,
  flattenSidebarSectionNodes,
  isFlatSidebarForced,
  isFlatSidebarVirtualizationEnabled,
  type FlatSidebarNode,
} from './chat-sidebar-flat.ts'
import {
  WorktreeActionMenu,
  WorktreeMoreDotsGlyph,
  WorktreeStatusBadge,
  type WorktreeMenuAnchor,
  type WorktreeStatusOverride,
} from './worktree-status-controls.tsx'

export { resolveSidebarGroupProjectPath } from './chat-sidebar-helpers.ts'
export {
  FLAT_SIDEBAR_STORAGE_KEY,
  FLAT_SIDEBAR_VIRTUAL_THRESHOLD,
  flattenSidebarSectionNodes,
  type FlatSidebarNode,
} from './chat-sidebar-flat.ts'

/** 与 web/sidebar.css 中 --biu-sidebar-row-height (32px) + margin-bottom (1px) 对齐 */
const SESSION_ROW_PX = 33
const SESSION_RAIL_ROW_PX = 36
/**
 * 少量行（例如按项目/worktree/赛马分组后每个小组仅 1~20 条）直接渲染，避免在同一个
 * `[data-chat-scroll]` 容器上挂载十几个重复的 Virtualizer（scroll 监听 + ResizeObserver + 滚动中反复 mount/unmount）。
 * 超过此阈值（如长平铺列表 / 1000 条会话）再启用窗口虚拟化。
 */
const SESSION_WINDOW_DIRECT_LIMIT = FLAT_SIDEBAR_VIRTUAL_THRESHOLD
const SESSION_WINDOW_OVERSCAN = FLAT_SIDEBAR_OVERSCAN
const SCROLL_IDLE_RESET_MS = 120

const sessionRowMainClass = SIDEBAR_ROW_MAIN_CLASS

function NonIdleFilterGlyph({ className = 'size-3.5 shrink-0' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M1.75 8h2.5l1.75-4.25L9.25 12l1.75-4h3.25" />
    </svg>
  )
}

/** 支持从左侧栏直接拖拽代理到主聊天区做递归分栏打开。 */
const sessionRowMainProps = {
  draggable: true,
  onDragStart: (event: DragEvent<HTMLElement>, agentId?: string) => {
    if (!agentId) {
      event.preventDefault()
      return
    }
    chatSplitStore.getState().setDraggingAgentId(agentId)
    setAgentDragPayload(event.dataTransfer, agentId)
  },
  onDragEnd: () => {
    chatSplitStore.getState().clearDrag()
  },
  className: sessionRowMainClass,
  'data-dock-tip-at': 'e',
} as const

type WindowedSessionListProps = {
  sessions: SessionListItem[]
  rowKey: string
  highlightId: string | null
  agentStates?: Record<string, AgentActivityState>
  statusSnapshots?: ReadonlyMap<string, Pick<AgentStatusSnapshot, 'state' | 'lastTurnEndReason'>>
  statusSummaries?: Readonly<Record<string, string>>
  dancing: boolean
  creatorOf?: (item: SessionListItem) => ChatMemberInfo | null
  showTime?: boolean
  baseDepth?: number
  sortMode?: 'updated' | 'preserve'
  flatOnly?: boolean
  spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>
  spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>
  renderSpawnedRace?: (race: SessionRaceGroup, depth: number) => ReactNode
  renderSpawnedWorktree?: (wt: SessionWorktreeGroup, depth: number) => ReactNode
  collapsedProjects?: Readonly<Record<string, boolean>>
  onToggleSpawn?: (agentId: string) => void
  onDelete: (item: SessionListItem) => void
  onPin: (item: SessionListItem) => void
  onOpen?: (item: SessionListItem) => void
  onConfig?: (item: SessionListItem) => void
  onRename?: (item: SessionListItem, nextTitle: string) => void
  onAutoName?: (item: SessionListItem) => void
  namingIds?: Record<string, boolean>
  iconRail?: boolean
}

function buildRowSpawnMeta(
  node: SessionSpawnTreeNode,
  baseDepth: number,
  collapsed: boolean,
  agentStates?: Record<string, AgentActivityState>,
  statusSnapshots?: ReadonlyMap<string, Pick<AgentStatusSnapshot, 'state' | 'lastTurnEndReason'>>,
  spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
  spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
  onToggleSpawn?: (agentId: string) => void,
): SessionRowSpawnMeta | undefined {
  if (node.depth === 0 && node.descendantCount === 0) return undefined
  const effectiveDepth = Math.min(5, baseDepth + node.visualDepth)
  const parentId = node.depth > 0 ? resolveSpawnParentId(node.session) : undefined
  const collapsedStatus =
    collapsed && node.descendantCount > 0
      ? aggregateSpawnNodeDescendantsStatus(
          node,
          agentStates,
          statusSnapshots,
          spawnedWorktreesByParent,
          spawnedRacesByParent,
        )
      : undefined
  return {
    depth: node.depth,
    visualDepth: node.visualDepth,
    effectiveDepth,
    ...(parentId ? { parentId } : {}),
    descendantCount: node.descendantCount,
    collapsed,
    ...(collapsedStatus && collapsedStatus !== 'idle' ? { collapsedStatus } : {}),
    ...(node.descendantCount > 0 && onToggleSpawn
      ? { onToggleChildren: () => onToggleSpawn(node.session.id) }
      : {}),
  }
}

const VirtualizedSessionList = memo(function VirtualizedSessionList({
  rows,
  rowKey,
  highlightId,
  agentStates,
  statusSnapshots,
  statusSummaries,
  dancing,
  creatorOf,
  showTime = true,
  baseDepth = 0,
  spawnedWorktreesByParent,
  spawnedRacesByParent,
  onToggleSpawn,
  onDelete,
  onPin,
  onOpen,
  onConfig,
  onRename,
  onAutoName,
  namingIds,
  iconRail,
}: Omit<WindowedSessionListProps, 'sessions'> & { rows: FlattenedSpawnTreeRow[] }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null)
  const [scrollMargin, setScrollMargin] = useState(0)
  const bindHost = useCallback((node: HTMLDivElement | null) => {
    hostRef.current = node
    setScrollEl(node?.closest('[data-chat-scroll]') as HTMLElement | null)
    setScrollMargin(node?.offsetTop ?? 0)
  }, [])
  const count = rows.length

  useLayoutEffect(() => {
    const next = hostRef.current?.offsetTop ?? 0
    setScrollMargin((prev) => (prev === next ? prev : next))
  }, [count, iconRail, scrollEl])

  const remeasureKey = iconRail ? `rail:${count}` : `rows:${count}`

  const { items, totalSize, scrollMargin: virtualScrollMargin } = useCompilerSafeVirtualizer({
    count,
    getScrollElement: () => scrollEl,
    getItemKey: (index) => rows[index]?.node.session.id ?? index,
    estimateSize: () => (iconRail ? SESSION_RAIL_ROW_PX : SESSION_ROW_PX),
    overscan: SESSION_WINDOW_OVERSCAN,
    scrollMargin,
    remeasureKey,
    useFlushSync: false,
  })

  const start = items[0]?.index ?? 0
  const end = items.length ? (items[items.length - 1]?.index ?? 0) + 1 : 0

  return (
    <div
      ref={bindHost}
      className="sidebar-session-window"
      data-session-window=""
      data-session-window-mode="virtual"
      data-session-window-start={start}
      data-session-window-end={end}
      data-session-window-count={count}
      style={{ height: totalSize, position: 'relative' }}
    >
      {items.map((row) => {
        const entry = rows[row.index]
        if (!entry) return null
        const item = entry.node.session
        const spawnMeta = iconRail
          ? undefined
          : buildRowSpawnMeta(
              entry.node,
              baseDepth,
              entry.collapsed,
              agentStates,
              statusSnapshots,
              spawnedWorktreesByParent,
              spawnedRacesByParent,
              onToggleSpawn,
            )
        return (
          <div
            key={`${rowKey}:${item.id}`}
            data-index={row.index}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              transform: `translateY(${row.start - virtualScrollMargin}px)`,
            }}
          >
            <SessionRow
              item={item}
              active={item.id === highlightId}
              iconRail={iconRail}
              status={getAgentCoarseState(item.id) ? undefined : agentStates?.[item.id]}
              statusSummary={statusSummaries?.[item.id]}
              dancing={dancing}
              creator={creatorOf?.(item) ?? null}
              showTime={showTime}
              spawnMeta={spawnMeta}
              rowMainProps={sessionRowMainProps}
              onDelete={onDelete}
              onPin={onPin}
              onOpen={onOpen}
              onConfig={onConfig}
              onRename={onRename}
              onAutoName={onAutoName}
              autoNaming={Boolean(namingIds?.[item.id])}
            />
          </div>
        )
      })}
    </div>
  )
})

const WindowedSessionList = memo(function WindowedSessionList(props: WindowedSessionListProps) {
  const {
    sessions,
    rowKey,
    highlightId,
    agentStates,
    statusSnapshots,
    statusSummaries,
    dancing,
    creatorOf,
    showTime = true,
    baseDepth = 0,
    sortMode = 'updated',
    flatOnly = false,
    spawnedWorktreesByParent,
    spawnedRacesByParent,
    renderSpawnedRace,
    renderSpawnedWorktree,
    collapsedProjects,
    onToggleSpawn,
    onDelete,
    onPin,
    onOpen,
    onConfig,
    onRename,
    onAutoName,
    namingIds,
    iconRail,
  } = props

  const hasAnySpawnLink = useMemo(
    () =>
      !iconRail &&
      !flatOnly &&
      sessions.some(
        (item) =>
          Boolean(resolveSpawnParentId(item)) ||
          Boolean(spawnedWorktreesByParent?.[item.id]?.length) ||
          Boolean(spawnedRacesByParent?.[item.id]?.length),
      ),
    [flatOnly, iconRail, sessions, spawnedRacesByParent, spawnedWorktreesByParent],
  )
  const spawnTree = useMemo(
    () =>
      hasAnySpawnLink
        ? buildSessionSpawnTree(sessions, {
            sortMode,
            spawnedWorktreesByParent,
            spawnedRacesByParent,
          })
        : [],
    [hasAnySpawnLink, sessions, sortMode, spawnedRacesByParent, spawnedWorktreesByParent],
  )
  const hasNested = useMemo(
    () =>
      hasAnySpawnLink &&
      spawnTree.some(
        (node) =>
          node.children.length > 0 ||
          Boolean(node.races?.length) ||
          Boolean(node.worktrees?.length),
      ),
    [hasAnySpawnLink, spawnTree],
  )
  const hasSpawnSubgroups = useMemo(
    () =>
      hasNested &&
      spawnTree.some(function checkSubgroups(node): boolean {
        return Boolean(
          node.races?.length || node.worktrees?.length || node.children.some(checkSubgroups),
        )
      }),
    [hasNested, spawnTree],
  )
  const flatRows = useMemo<FlattenedSpawnTreeRow[]>(() => {
    if (!hasNested) {
      return sessions.map((session) => ({
        node: {
          session,
          depth: 0,
          visualDepth: 0,
          children: [],
          descendantCount: 0,
          subtreeUpdatedAt: session.updatedAt,
        },
        collapsed: false,
      }))
    }
    return flattenSessionSpawnTree(spawnTree, collapsedProjects)
  }, [collapsedProjects, hasNested, sessions, spawnTree])

  const count = flatRows.length

  if (!hasSpawnSubgroups && count > SESSION_WINDOW_DIRECT_LIMIT) {
    return <VirtualizedSessionList {...props} rows={flatRows} />
  }

  if (!hasNested) {
    return (
      <div
        className="sidebar-session-window"
        data-session-window=""
        data-session-window-mode="direct"
        data-session-window-start={0}
        data-session-window-end={count}
        data-session-window-count={count}
      >
        {flatRows.map(({ node }) => {
          const item = node.session
          return (
            <SessionRow
              key={`${rowKey}:${item.id}`}
              item={item}
              active={item.id === highlightId}
              iconRail={iconRail}
              status={getAgentCoarseState(item.id) ? undefined : agentStates?.[item.id]}
              statusSummary={statusSummaries?.[item.id]}
              dancing={dancing}
              creator={creatorOf?.(item) ?? null}
              showTime={showTime}
              rowMainProps={sessionRowMainProps}
              onDelete={onDelete}
              onPin={onPin}
              onOpen={onOpen}
              onConfig={onConfig}
              onRename={onRename}
              onAutoName={onAutoName}
              autoNaming={Boolean(namingIds?.[item.id])}
            />
          )
        })}
      </div>
    )
  }

  const renderTreeNodes = (nodes: readonly SessionSpawnTreeNode[]): ReactNode =>
    nodes.map((node) => {
      const item = node.session
      const hasSubtree =
        node.children.length > 0 || Boolean(node.races?.length) || Boolean(node.worktrees?.length)
      const collapsed = hasSubtree && Boolean(collapsedProjects?.[spawnGroupKey(item.id)])
      const spawnMeta = buildRowSpawnMeta(
        node,
        baseDepth,
        collapsed,
        agentStates,
        statusSnapshots,
        spawnedWorktreesByParent,
        spawnedRacesByParent,
        onToggleSpawn,
      )
      const rowEl = (
        <SessionRow
          key={`${rowKey}:${item.id}`}
          item={item}
          active={item.id === highlightId}
          iconRail={iconRail}
          status={getAgentCoarseState(item.id) ? undefined : agentStates?.[item.id]}
          statusSummary={statusSummaries?.[item.id]}
          dancing={dancing}
          creator={creatorOf?.(item) ?? null}
          showTime={showTime}
          spawnMeta={spawnMeta}
          rowMainProps={sessionRowMainProps}
          onDelete={onDelete}
          onPin={onPin}
          onOpen={onOpen}
          onConfig={onConfig}
          onRename={onRename}
          onAutoName={onAutoName}
          autoNaming={Boolean(namingIds?.[item.id])}
        />
      )
      if (!hasSubtree) return rowEl
      const guideDepth = Math.min(5, Math.max(1, baseDepth + node.visualDepth + 1))
      const subgroupChildDepth = Math.min(5, guideDepth + 1)
      return (
        <div
          key={`${rowKey}:spawn:${item.id}`}
          className="sidebar-spawn-node min-w-0"
          data-testid="sidebar-spawn-node"
          data-spawn-agent-id={item.id}
          data-spawn-depth={node.depth}
        >
          {rowEl}
          <SidebarFold
            open={!collapsed}
            className={`sidebar-spawn-branch is-spawn-guide-${guideDepth} min-w-0`}
          >
            {!collapsed ? (
              <>
                {node.children.length > 0 ? renderTreeNodes(node.children) : null}
                {node.races?.map((race) => renderSpawnedRace?.(race, subgroupChildDepth))}
                {node.worktrees?.map((wt) => renderSpawnedWorktree?.(wt, subgroupChildDepth))}
              </>
            ) : null}
          </SidebarFold>
        </div>
      )
    })

  return (
    <div
      className="sidebar-session-window"
      data-session-window=""
      data-session-window-mode="direct"
      data-session-window-start={0}
      data-session-window-end={count}
      data-session-window-count={count}
    >
      {renderTreeNodes(spawnTree)}
    </div>
  )
})

const PipelineStepRow = memo(function PipelineStepRow({
  item,
  active,
  iconRail,
  status,
  statusSummary,
  busy,
  dancing,
  creator,
  showTime,
  layer,
  completed,
  blocked,
  prereqCompleted,
  prereqTotal,
  handoffMode,
  togglingHandoffMode,
  onToggleHandoffMode,
  onDelete,
  onPin,
  onOpen,
  onConfig,
  onRename,
  onAutoName,
  autoNaming,
}: {
  item: SessionListItem
  active: boolean
  iconRail?: boolean
  status?: AgentActivityState
  statusSummary?: string
  busy: boolean
  dancing: boolean
  creator?: ChatMemberInfo | null
  showTime?: boolean
  layer: number
  completed: boolean
  blocked: boolean
  prereqCompleted: number
  prereqTotal: number
  handoffMode?: PipelineHandoffMode
  togglingHandoffMode?: boolean
  onToggleHandoffMode?: (nodeId: string, nextMode: PipelineHandoffMode) => void
  onDelete: (item: SessionListItem) => void
  onPin: (item: SessionListItem) => void
  onOpen?: (item: SessionListItem) => void
  onConfig?: (item: SessionListItem) => void
  onRename?: (item: SessionListItem, nextTitle: string) => void
  onAutoName?: (item: SessionListItem) => void
  autoNaming?: boolean
}) {
  const handleToggleHandoffMode = useCallback(() => {
    if (!onToggleHandoffMode) return
    onToggleHandoffMode(item.id, handoffMode === 'auto' ? 'manual' : 'auto')
  }, [handoffMode, item.id, onToggleHandoffMode])
  const pipelineStep = useMemo<SessionRowPipelineStepMeta>(
    () => ({
      layer,
      completed,
      blocked,
      prereqCompleted,
      prereqTotal,
      ...(prereqTotal > 0 ? { handoffMode: handoffMode === 'auto' ? 'auto' : 'manual' } : {}),
      ...(prereqTotal > 0 && onToggleHandoffMode
        ? {
            onToggleHandoffMode: handleToggleHandoffMode,
            togglingHandoffMode,
          }
        : {}),
    }),
    [layer, completed, blocked, prereqCompleted, prereqTotal, handoffMode, onToggleHandoffMode, handleToggleHandoffMode, togglingHandoffMode],
  )
  return (
    <SessionRow
      item={item}
      active={active}
      iconRail={iconRail}
      status={status}
      statusSummary={statusSummary}
      busy={busy}
      dancing={dancing}
      creator={creator}
      showTime={showTime}
      pipelineStep={pipelineStep}
      rowMainProps={sessionRowMainProps}
      onDelete={onDelete}
      onPin={onPin}
      onOpen={onOpen}
      onConfig={onConfig}
      onRename={onRename}
      onAutoName={onAutoName}
      autoNaming={autoNaming}
    />
  )
})

type FlatVirtualSidebarListProps = {
  nodes: FlatSidebarNode[]
  renderNode: (node: FlatSidebarNode) => ReactNode
}

/**
 * PERF-11: Unified flat virtualized sidebar renderer across ALL grouping modes
 * (flat, project/worktree, race, pipeline, pipeline-loop, time) powered by a single
 * `useCompilerSafeVirtualizer({ useFlushSync: false, overscan: 6 })`.
 */
const FlatVirtualSidebarList = memo(function FlatVirtualSidebarList({
  nodes,
  renderNode,
}: FlatVirtualSidebarListProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null)
  const [scrollMargin, setScrollMargin] = useState(0)
  const bindHost = useCallback((node: HTMLDivElement | null) => {
    hostRef.current = node
    setScrollEl(node?.closest('[data-chat-scroll]') as HTMLElement | null)
    setScrollMargin(node?.offsetTop ?? 0)
  }, [])
  const count = nodes.length

  useLayoutEffect(() => {
    const next = hostRef.current?.offsetTop ?? 0
    setScrollMargin((prev) => (prev === next ? prev : next))
  }, [count, scrollEl])

  const { items, totalSize, scrollMargin: virtualScrollMargin } = useCompilerSafeVirtualizer({
    count,
    getScrollElement: () => scrollEl,
    getItemKey: (index) => nodes[index]?.key ?? index,
    estimateSize: (index) => {
      const node = nodes[index]
      return node ? estimateFlatSidebarNodeSize(node) : FLAT_SIDEBAR_ROW_PX
    },
    overscan: FLAT_SIDEBAR_OVERSCAN,
    scrollMargin,
    remeasureKey: `flat:${count}`,
    useFlushSync: false,
  })

  const start = items[0]?.index ?? 0
  const end = items.length ? (items[items.length - 1]?.index ?? 0) + 1 : 0

  return (
    <div
      ref={bindHost}
      className="sidebar-session-window sidebar-flat-virtual-list"
      data-session-window=""
      data-session-window-mode="virtual"
      data-session-window-flat="true"
      data-session-window-start={start}
      data-session-window-end={end}
      data-session-window-count={count}
      style={{ height: totalSize, position: 'relative' }}
    >
      {items.map((row) => {
        const node = nodes[row.index]
        if (!node) return null
        return (
          <div
            key={node.key}
            data-index={row.index}
            data-flat-node-kind={node.kind}
            data-tree-depth={node.depth}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              height: row.size,
              transform: `translateY(${row.start - virtualScrollMargin}px)`,
            }}
          >
            {node.treeGuideDepths?.map((d) => (
              <span
                key={`tg-${d}`}
                className={`sidebar-flat-guide is-tree-guide is-guide-${d}`}
                data-flat-guide={`tree-${d}`}
                aria-hidden
              />
            ))}
            {node.spawnGuideDepths?.map((d) => (
              <span
                key={`sg-${d}`}
                className={`sidebar-flat-guide is-spawn-guide is-guide-${d}`}
                data-flat-guide={`spawn-${d}`}
                aria-hidden
              />
            ))}
            {renderNode(node)}
          </div>
        )
      })}
    </div>
  )
})

export type ChatSidebarProps = {
  routeAgentId: string | null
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
  routeAgentId,
  routeChannelId,
  useSessionView,
  sessionView,
  popoverClose,
  iconRail = false,
  channelsHeader,
}: ChatSidebarProps) {
  const { t, locale } = useI18n('shell')
  const navigate = useNavigate()
  const sessionSource = sessionView ?? useSessionView
  const sessions = useSessionViewValue(sessionSource, (state) => state.sessions)
  const agentId = useSessionViewValue(sessionSource, (state) => state.agentId)
  const hasAgentStates = useSessionViewValue(sessionSource, (state) => state.agentStates != null)
  const agentStatesSignature = useSessionViewValue(sessionSource, (state) => {
    const map = state.agentStates
    if (!map) return ''
    return Object.entries(map)
      .filter(([, value]) => value && value !== 'idle')
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, value]) => `${id}:${value}`)
      .join(',')
  })
  // PERF-11: Subscribe only to coarse summary transitions (state / lastTurnEndReason changes),
  // never to per-step/title/waitingCount churn; individual SessionRows read atomic `useAgentCoarseState(id)`.
  const coarseSummaryVersion = useSyncExternalStore(
    subscribeAgentCoarseSummary,
    getAgentCoarseSummaryVersion,
    getAgentCoarseSummaryVersion,
  )
  const sessionAgentStates = useMemo<Record<string, AgentActivityState>>(() => {
    const map: Record<string, AgentActivityState> = {}
    if (!agentStatesSignature) return map
    for (const pair of agentStatesSignature.split(',')) {
      const idx = pair.lastIndexOf(':')
      if (idx <= 0) continue
      const id = pair.slice(0, idx)
      const val = pair.slice(idx + 1) as AgentActivityState
      if (id && val) map[id] = val
    }
    return map
  }, [agentStatesSignature])
  const fallbackAgentStates = useMemo<Record<string, AgentActivityState>>(() => {
    if (hasAgentStates) return {}
    const snapshots = getAgentStatusesSnapshot()
    const map: Record<string, AgentActivityState> = {}
    for (const [id, snap] of snapshots) {
      if (snap.state && snap.state !== 'idle') map[id] = snap.state
    }
    return map
  }, [coarseSummaryVersion, hasAgentStates])
  const agentStates = hasAgentStates ? sessionAgentStates : fallbackAgentStates
  const pipelineStatusSnapshots = useMemo<
    ReadonlyMap<string, Pick<AgentStatusSnapshot, 'state' | 'lastTurnEndReason'>>
  >(() => {
    void coarseSummaryVersion
    const snapshots = getAgentStatusesSnapshot()
    const map = new Map<string, Pick<AgentStatusSnapshot, 'state' | 'lastTurnEndReason'>>()
    for (const [id, snap] of snapshots) {
      if ((snap.state && snap.state !== 'idle') || snap.lastTurnEndReason) {
        map.set(id, {
          state: snap.state ?? 'idle',
          ...(snap.lastTurnEndReason ? { lastTurnEndReason: snap.lastTurnEndReason } : {}),
        })
      }
    }
    return map
  }, [coarseSummaryVersion])
  const statusCounts = useMemo(() => {
    let waiting = 0
    let error = 0
    let review = 0
    let working = 0
    for (const item of sessions) {
      const st = resolveMascotStatus(agentStates[item.id], false)
      if (st === 'waiting') waiting += 1
      else if (st === 'error') error += 1
      else if (st === 'review') review += 1
      else if (st === 'working') working += 1
    }
    return { waiting, error, review, working }
  }, [agentStates, sessions])
  const attentionCount = statusCounts.waiting + statusCounts.error + statusCounts.review
  const [statusQuickFilter, setStatusQuickFilter] = useState<'all' | 'attention' | 'working'>('all')
  const activeQuickFilter: 'all' | 'attention' | 'working' =
    statusQuickFilter === 'attention' && attentionCount === 0
      ? 'all'
      : statusQuickFilter === 'working' && statusCounts.working === 0
        ? 'all'
        : statusQuickFilter
  const collapsedProjects = useSidebarCollapseStore((state) => state.collapsed)
  const toggleProjectGroup = useSidebarCollapseStore((state) => state.toggle)
  const expandProjectGroup = useSidebarCollapseStore((state) => state.expand)
  const setProjectGroupCollapsed = useSidebarCollapseStore((state) => state.setCollapsed)
  const [agentPrefs, patchAgentPrefs, resetAgentPrefs] = useSidebarViewPrefs('biu.sidebar.agents.view', {
    groupBy: 'none',
    orderBy: 'updated',
    status: 'all',
    starred: 'all',
    showTime: true,
    showTreeGuides: false,
  })
  const nonIdleFilterActive = agentPrefs.status === 'nonIdle'
  const handlePatchAgentPrefs = useCallback(
    (patch: Partial<typeof agentPrefs>) => {
      if (patch.status !== undefined) {
        setStatusQuickFilter('all')
      }
      patchAgentPrefs(patch)
    },
    [patchAgentPrefs],
  )
  const handleResetAgentPrefs = useCallback(() => {
    setStatusQuickFilter('all')
    resetAgentPrefs()
  }, [resetAgentPrefs])
  const handleToggleNonIdleFilter = useCallback(() => {
    setStatusQuickFilter('all')
    patchAgentPrefs({ status: agentPrefs.status === 'nonIdle' ? 'all' : 'nonIdle' })
  }, [agentPrefs.status, patchAgentPrefs])
  const starredShortcutSessions = useMemo(
    () => (locale ? sessions.filter((item) => Boolean(item.pinned)) : []),
    [locale, sessions],
  )
  const filteredSessions = useMemo(() => {
    if (!locale) return []
    const preservePinned = agentPrefs.groupBy === 'none'
    return filterSessionsByPrefs(sessions, agentStates, agentPrefs, activeQuickFilter, {
      preservePinned,
    })
  }, [activeQuickFilter, agentPrefs, agentStates, locale, sessions])
  const sections = useMemo(
    () =>
      locale
        ? groupSessionsForSidebar(
            filteredSessions,
            agentPrefs,
            agentPrefs.groupBy === 'none' ? undefined : starredShortcutSessions,
          )
        : [],
    [agentPrefs, filteredSessions, locale, starredShortcutSessions],
  )
  const sectionCounts = useMemo(
    () => sections.map((section) => countSidebarSectionSessions(section)),
    [sections],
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
  const scrollHostRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const el = scrollHostRef.current
    if (!el) return
    let timer: number | null = null
    let scrolling = false
    const endScroll = () => {
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
      if (!scrolling) return
      scrolling = false
      el.classList.remove('is-scrolling')
    }
    const onScroll = () => {
      if (!scrolling) {
        scrolling = true
        el.classList.add('is-scrolling')
      }
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(endScroll, SCROLL_IDLE_RESET_MS)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('scrollend', endScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('scrollend', endScroll)
      endScroll()
    }
  }, [])

  // 仅在「切到」另一会话时展开其所在组（含所属 race / worktree / loop 轮次 / 派生父代理）；列表刷新不会顶开用户刚折叠的组
  useLayoutEffect(() => {
    const prev = prevRouteSessionRef.current
    prevRouteSessionRef.current = routeAgentId
    if (!routeAgentId || prev === routeAgentId) return
    const target = findSessionExpandKeys(sections, routeAgentId)
    if (!target) return
    for (const key of target.expandKeys) {
      expandProjectGroup(key)
    }
    for (const iterKey of target.iterKeys) {
      setProjectGroupCollapsed(iterKey, false)
    }
  }, [routeAgentId, sections, expandProjectGroup, setProjectGroupCollapsed])

  const popover = Boolean(popoverClose)
  const highlightId = routeChannelId ? null : popover ? agentId : routeAgentId
  // 已经在主壳层里就直接换 session；仅当停留在独立工作台 URL (/w/...) 时保留工作台 URL 不变。
  const openSessionPath = useCallback(
    (id: string) => {
      if (isChatPagePath(window.location.pathname)) {
        if (shouldKeepWorkbenchUrl(window.location.pathname)) {
          emitAppEvent('biu:open-agent', { agentId: id, keepUrl: true })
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
      const wasActive = item.id === agentId
      void sessionView.deleteSession(item.id).then(() => {
        if (popover || !wasActive) return
        const next = sessionView.get().agentId
        navigate(next ? sessionAppPath(next) : '/')
      })
    },
    [agentId, navigate, popover, sessionView],
  )

  const pinChat = useCallback(
    (item: SessionListItem) => {
      void sessionView.setSessionPinned(item.id, !item.pinned)
    },
    [sessionView],
  )

  useEffect(() => {
    if (sessions.length === 0) return
    const legacyIds = consumeLegacyNavPinnedAgentIds()
    if (legacyIds.length === 0) return
    const byId = new Map(sessions.map((item) => [item.id, item]))
    for (const id of legacyIds) {
      const hit = byId.get(id)
      if (hit && !hit.pinned) {
        void Promise.resolve(sessionView.setSessionPinned(id, true)).catch(() => undefined)
      }
    }
  }, [sessionView, sessions])

  const [namingIds, setNamingIds] = useState<Record<string, boolean>>({})
  const namingIdsRef = useRef(new Set<string>())

  const configChat = useCallback(
    (item: SessionListItem) => {
      const targetId = item.id
      if (!targetId) return
      popoverClose?.()
      emitAppEvent('biu:open-agent-config', { agentId: targetId })
    },
    [popoverClose],
  )

  const renameChat = useCallback(
    (item: SessionListItem, nextTitle: string) => {
      const targetId = item.id
      if (!targetId) return
      void sessionView.setSessionTitle(targetId, nextTitle).catch(() => undefined)
    },
    [sessionView],
  )

  const autoNameChat = useCallback(
    (item: SessionListItem) => {
      const targetId = item.id
      if (!targetId || namingIdsRef.current.has(targetId)) return
      namingIdsRef.current.add(targetId)
      setNamingIds((prev) => ({ ...prev, [targetId]: true }))
      void requestModelSessionRename(
        targetId,
        sessionView,
        () => undefined,
        () => {
          namingIdsRef.current.delete(targetId)
          setNamingIds((prev) => {
            if (!(targetId in prev)) return prev
            const next = { ...prev }
            delete next[targetId]
            return next
          })
        },
      )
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

  const toggleSpawnNode = useCallback(
    (parentAgentId: string) => {
      toggleProjectGroup(spawnGroupKey(parentAgentId))
    },
    [toggleProjectGroup],
  )

  const list = (
    section: SidebarSection,
    rowKey: string,
    rows: SessionListItem[],
    baseDepth = 0,
    spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
    spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
    flatOnly = false,
  ) => (
    <WindowedSessionList
      sessions={rows}
      rowKey={rowKey}
      highlightId={highlightId}
      agentStates={agentStates}
      statusSnapshots={pipelineStatusSnapshots}
      dancing={dancing}
      creatorOf={creatorOf}
      showTime={agentPrefs.showTime}
      baseDepth={baseDepth}
      sortMode={agentPrefs.orderBy === 'name' ? 'preserve' : 'updated'}
      flatOnly={flatOnly}
      spawnedWorktreesByParent={spawnedWorktreesByParent}
      spawnedRacesByParent={spawnedRacesByParent}
      renderSpawnedRace={
        spawnedRacesByParent
          ? (race, depth) =>
              renderRaceGroup(section, race, depth, spawnedWorktreesByParent, spawnedRacesByParent)
          : undefined
      }
      renderSpawnedWorktree={
        spawnedWorktreesByParent
          ? (wt, depth) =>
              renderWorktreeGroup(section, wt, depth, spawnedWorktreesByParent, spawnedRacesByParent)
          : undefined
      }
      collapsedProjects={collapsedProjects}
      onToggleSpawn={toggleSpawnNode}
      onDelete={deleteChat}
      onPin={pinChat}
      onOpen={popover ? openSession : undefined}
      onConfig={configChat}
      onRename={renameChat}
      onAutoName={autoNameChat}
      namingIds={namingIds}
      iconRail={iconRail}
    />
  )

  const raceStatusLabel = (status: AgentActivityState) => {
    if (status === 'waiting') return t('sidebar.statusWaiting')
    if (status === 'error') return t('sidebar.statusError')
    if (status === 'working') return t('sidebar.statusWorking')
    if (status === 'review') return t('sidebar.statusReview')
    return t('sidebar.statusIdle')
  }

  const [handoffModeOverrides, setHandoffModeOverrides] = useState<Record<string, PipelineHandoffMode>>({})
  const [togglingModeIds, setTogglingModeIds] = useState<Record<string, boolean>>({})
  const togglingModeIdsRef = useRef(new Set<string>())
  const [worktreeStatusOverrides, setWorktreeStatusOverrides] = useState<Record<string, WorktreeStatusOverride>>({})
  const [worktreeMenu, setWorktreeMenu] = useState<{
    wt: SessionWorktreeGroup
    effectiveTargetBranch?: string
    anchor: WorktreeMenuAnchor
  } | null>(null)

  const handleWorktreeStatusUpdated = useCallback(
    async (worktreePath: string, next: WorktreeStatusOverride) => {
      setWorktreeStatusOverrides((prev) => ({ ...prev, [worktreePath]: next }))
      if (typeof sessionView.refreshSessions === 'function') {
        try {
          await sessionView.refreshSessions({ refresh: true })
          const refreshedSessions = sessionView.get?.()?.sessions ?? []
          const normalizedTarget = worktreePath.replace(/[\\/]+$/, '')
          const hasConfirmedStatus =
            next.worktreeStatus === undefined ||
            refreshedSessions.some((item) => {
              const p = item.project?.path?.trim().replace(/[\\/]+$/, '')
              return p === normalizedTarget && item.project?.worktreeStatus !== undefined
            })
          if (hasConfirmedStatus) {
            setWorktreeStatusOverrides((prev) => {
              if (!(worktreePath in prev)) return prev
              const copy = { ...prev }
              delete copy[worktreePath]
              return copy
            })
          }
        } catch {
          /* keep optimistic override */
        }
      }
    },
    [sessionView],
  )

  const togglePipelineHandoffMode = useCallback(
    (nodeId: string, nextMode: PipelineHandoffMode) => {
      if (togglingModeIdsRef.current.has(nodeId)) return
      togglingModeIdsRef.current.add(nodeId)
      setTogglingModeIds((prev) => ({ ...prev, [nodeId]: true }))
      setHandoffModeOverrides((prev) => ({ ...prev, [nodeId]: nextMode }))
      void (async () => {
        try {
          const res = await apiFetch(`/api/agents/${encodeURIComponent(nodeId)}/config`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ handoffMode: nextMode }),
          })
          if (!res.ok) {
            setHandoffModeOverrides((prev) => {
              if (!(nodeId in prev)) return prev
              const next = { ...prev }
              delete next[nodeId]
              return next
            })
            return
          }
          if (typeof sessionView.refreshSessions === 'function') {
            await sessionView.refreshSessions({ refresh: true })
            setHandoffModeOverrides((prev) => {
              if (!(nodeId in prev)) return prev
              const next = { ...prev }
              delete next[nodeId]
              return next
            })
          }
        } catch {
          setHandoffModeOverrides((prev) => {
            if (!(nodeId in prev)) return prev
            const next = { ...prev }
            delete next[nodeId]
            return next
          })
        } finally {
          togglingModeIdsRef.current.delete(nodeId)
          setTogglingModeIds((prev) => {
            if (!(nodeId in prev)) return prev
            const next = { ...prev }
            delete next[nodeId]
            return next
          })
        }
      })()
    },
    [sessionView],
  )

  const loopIterationStatusText = (
    loop: SessionPipelineLoopGroup,
    iter: SessionPipelineLoopIteration,
    iterProgress: ReturnType<typeof summarizePipelineProgress>,
  ) => {
    if (iterProgress.status === 'error') return t('sidebar.pipelineLoopIterError')
    if (iterProgress.status === 'waiting') return t('sidebar.statusWaiting')
    if (iterProgress.status === 'working') return t('sidebar.pipelineLoopIterRunning')
    if (iter.isLatest) {
      if (loop.status === 'paused_manual') return t('sidebar.pipelineLoopIterPaused')
      if (loop.status === 'stopped') return t('sidebar.pipelineLoopIterStopped')
      if (loop.status === 'completed') return t('sidebar.pipelineLoopIterCompleted')
      if (iterProgress.completedCount >= iterProgress.totalCount && iterProgress.totalCount > 0) {
        return t('sidebar.pipelineLoopIterCompleted')
      }
      return t('sidebar.pipelineLoopIterRunning')
    }
    return t('sidebar.pipelineLoopIterCompleted')
  }

  const renderRaceGroup = (
    section: SidebarSection,
    race: SessionRaceGroup,
    rawDepth: number,
    spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
    spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
  ): ReactNode => {
    const depth = Math.min(5, Math.max(1, rawDepth))
    const raceCollapsed = Boolean(collapsedProjects[race.key])
    const raceTotalCount = countRaceGroupSessions(race)
    const raceStatus = aggregateRaceGroupStatus(race, agentStates, pipelineStatusSnapshots)
    const raceTooltip = t('sidebar.raceGroupTitle', {
      topic: race.label,
      worktrees: race.worktrees.length,
      agents: raceTotalCount,
    })
    const wtDepth = Math.min(5, depth + 1)
    return (
      <div
        key={race.key}
        className="min-w-0"
        data-testid="sidebar-race-group"
        data-race-key={race.key}
        data-race-topic={race.topic}
        data-race-status={raceStatus}
        data-tree-depth={depth}
      >
        <div className="sidebar-group-head sidebar-race-head">
          <div
            role="button"
            tabIndex={0}
            className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left text-[13px] font-medium tracking-normal text-inherit outline-none hover:text-(--biu-color-text) focus-visible:ring-1 focus-visible:ring-(--biu-color-border)"
            title={raceTooltip}
            aria-expanded={!raceCollapsed}
            data-testid="sidebar-race-toggle"
            onClick={() => toggleProjectGroup(race.key)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              toggleProjectGroup(race.key)
            }}
          >
            <span className="grid size-4 shrink-0 place-items-center" aria-hidden>
              <RaceFoldGlyph collapsed={raceCollapsed} />
            </span>
            <span className="sidebar-label min-w-0 flex-1 truncate">{race.label}</span>
          </div>
          {raceStatus !== 'idle' ? (
            <span
              className={`sidebar-race-status-dot is-${raceStatus}`}
              data-testid="sidebar-race-status"
              data-race-status={raceStatus}
              title={raceStatusLabel(raceStatus)}
              aria-label={raceStatusLabel(raceStatus)}
            />
          ) : null}
          <ChatCount count={raceTotalCount} />
        </div>
        <SidebarFold
          open={!raceCollapsed}
          className={`sidebar-session-list sidebar-tree-branch is-depth-${depth} min-w-0`}
        >
          {!raceCollapsed
            ? race.worktrees.map((wt) =>
                renderWorktreeGroup(section, wt, wtDepth, spawnedWorktreesByParent, spawnedRacesByParent),
              )
            : null}
        </SidebarFold>
      </div>
    )
  }

  const renderWorktreeGroup = (
    section: SidebarSection,
    wt: SessionWorktreeGroup,
    rawDepth: number,
    spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
    spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
  ): ReactNode => {
    const depth = Math.min(5, Math.max(1, rawDepth))
    const wtCollapsed = Boolean(collapsedProjects[wt.key])
    const wtTotalCount = countWorktreeGroupSessions(wt)
    const isPipelineWt = Boolean(wt.isPipeline || wt.pipeline || wt.pipelineLoop)
    const wtOverride = worktreeStatusOverrides[wt.path]
    const effectiveWtStatus = wtOverride ? wtOverride.worktreeStatus : wt.worktreeStatus
    const effectiveWtTarget = wtOverride ? wtOverride.targetBranch : wt.targetBranch
    const effectiveWtAhead = wtOverride ? wtOverride.aheadCount : wt.aheadCount
    const canConfigureWorktree = !isCloudSpace
    const wtMenuOpen = worktreeMenu?.wt.key === wt.key
    const wtMoreLabel = t('sidebar.worktree.moreActions', { name: wt.label })

    const openWtMenu = (anchor: WorktreeMenuAnchor) => {
      if (!canConfigureWorktree) return
      setWorktreeMenu({ wt, effectiveTargetBranch: effectiveWtTarget, anchor })
    }

    const handleWtContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
      if (!canConfigureWorktree) return
      event.preventDefault()
      event.stopPropagation()
      openWtMenu({ kind: 'point', x: event.clientX, y: event.clientY })
    }

    const wtStatusNode = effectiveWtStatus ? (
      <WorktreeStatusBadge
        status={effectiveWtStatus}
        targetBranch={effectiveWtTarget}
        aheadCount={effectiveWtAhead}
        branch={wt.branch}
        canConfigure={canConfigureWorktree}
        onOpenMenu={(el) => openWtMenu({ kind: 'element', element: el })}
      />
    ) : null

    const wtMoreButton = canConfigureWorktree ? (
      <button
        type="button"
        className={`sidebar-add sidebar-worktree-more${wtMenuOpen ? ' is-open' : ''}`}
        title={wtMoreLabel}
        aria-label={wtMoreLabel}
        aria-haspopup="menu"
        aria-expanded={wtMenuOpen}
        data-testid="sidebar-worktree-more"
        onClick={(event) => {
          event.stopPropagation()
          if (wtMenuOpen) {
            setWorktreeMenu(null)
            return
          }
          openWtMenu({ kind: 'element', element: event.currentTarget })
        }}
      >
        <WorktreeMoreDotsGlyph />
      </button>
    ) : null

    if (isPipelineWt) {
      const loop = wt.pipelineLoop
      const singlePipeline = wt.pipeline
      const loopProgress = loop
        ? summarizePipelineLoopProgress(loop, agentStates, pipelineStatusSnapshots)
        : null
      const singleProgress = singlePipeline
        ? summarizePipelineProgress(singlePipeline, agentStates, pipelineStatusSnapshots)
        : null
      const pipelineStatus: AgentActivityState =
        loopProgress?.status ?? singleProgress?.status ?? 'idle'

      let wtTooltip = `${wt.label} · ${wt.path}`
      if (loop) {
        wtTooltip = t('sidebar.pipelineLoopGroupTitle', {
          title: wt.label,
          current: loop.currentIteration,
          max: loop.maxIterations,
        })
      } else if (singlePipeline && singleProgress) {
        let autoCount = 0
        let manualCount = 0
        for (const step of singlePipeline.steps) {
          if (step.dependsOn.length === 0) continue
          const mode = handoffModeOverrides[step.session.id] ?? step.session.handoffMode ?? 'manual'
          if (mode === 'auto') autoCount += 1
          else manualCount += 1
        }
        wtTooltip =
          autoCount + manualCount > 0
            ? t('sidebar.pipelineGroupTitleWithModes', {
                title: wt.label,
                completed: singleProgress.completedCount,
                total: singleProgress.totalCount,
                auto: autoCount,
                manual: manualCount,
              })
            : t('sidebar.pipelineGroupTitle', {
                title: wt.label,
                completed: singleProgress.completedCount,
                total: singleProgress.totalCount,
              })
      }

      const dagRootId =
        loop?.latestRootAgentId || singlePipeline?.rootAgentId || wt.sessions[0]?.id || ''
      const openDagLabel = t('sidebar.pipelineOpenTopology', { title: wt.label })
      const iterStepDepth = Math.min(5, depth + 1) as 3 | 4 | 5

      return (
        <div
          key={wt.key}
          className="min-w-0"
          data-testid="sidebar-worktree-group"
          data-worktree-key={wt.key}
          data-pipeline-branch="true"
          data-pipeline-status={pipelineStatus}
          {...(effectiveWtStatus ? { 'data-worktree-status': effectiveWtStatus } : {})}
          {...(loop ? { 'data-loop-run-id': loop.loopRunId, 'data-loop-status': loop.status } : {})}
          data-tree-depth={depth}
        >
          <div
            className={`sidebar-group-head sidebar-worktree-head sidebar-pipeline-head${loop ? ' sidebar-pipeline-loop-head' : ''}${wtMenuOpen ? ' is-menu-open' : ''}`}
            onContextMenu={handleWtContextMenu}
          >
            <div
              role="button"
              tabIndex={0}
              className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left text-[13px] font-medium tracking-normal text-inherit outline-none hover:text-(--biu-color-text) focus-visible:ring-1 focus-visible:ring-(--biu-color-border)"
              title={wtTooltip}
              aria-expanded={!wtCollapsed}
              data-testid="sidebar-pipeline-toggle"
              onClick={() => toggleProjectGroup(wt.key)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                toggleProjectGroup(wt.key)
              }}
            >
              <span className="grid size-4 shrink-0 place-items-center" aria-hidden>
                {loop ? (
                  <PipelineLoopFoldGlyph collapsed={wtCollapsed} />
                ) : (
                  <PipelineFoldGlyph collapsed={wtCollapsed} />
                )}
              </span>
              <span className="sidebar-label min-w-0 flex-1 truncate">{wt.label}</span>
            </div>
            {pipelineStatus !== 'idle' ? (
              <span
                className={`sidebar-race-status-dot is-${pipelineStatus}`}
                data-testid="sidebar-pipeline-status"
                data-pipeline-status={pipelineStatus}
                title={raceStatusLabel(pipelineStatus)}
                aria-label={raceStatusLabel(pipelineStatus)}
              />
            ) : null}
            <ChatCount count={wtTotalCount} />
            {wtMoreButton}
            {dagRootId ? (
              <button
                type="button"
                className="sidebar-add sidebar-pipeline-dag-btn"
                title={openDagLabel}
                aria-label={openDagLabel}
                data-testid="sidebar-pipeline-open-dag"
                onClick={(event) => {
                  event.stopPropagation()
                  emitAppEvent('biu:open-pipeline-tab', {
                    rootAgentId: dagRootId,
                    pipelineKey: loop?.key ?? singlePipeline?.key ?? wt.key,
                    ...(loop ? { loopRunId: loop.loopRunId, iteration: loop.currentIteration } : {}),
                    title: wt.label,
                  })
                }}
              >
                <PipelineTopologyGlyph {...chromeIcon} />
              </button>
            ) : null}
            {wtStatusNode}
          </div>
          <SidebarFold
            open={!wtCollapsed}
            className={`sidebar-session-list sidebar-tree-branch is-depth-${depth} min-w-0`}
          >
            {!wtCollapsed ? (
              <>
                {loop && loopProgress ? (
                  <div className="min-w-0" data-testid="sidebar-pipeline-loop-iterations">
                    {loop.iterations.map((iter) => {
                      const iterCollapsed =
                        iter.key in collapsedProjects ? Boolean(collapsedProjects[iter.key]) : !iter.isLatest
                      const iterProgress =
                        loopProgress.iterationProgress.get(iter.iteration) ??
                        summarizePipelineProgress(iter, agentStates, pipelineStatusSnapshots)
                      const statusLabel = loopIterationStatusText(loop, iter, iterProgress)
                      const iterLabel = t('sidebar.pipelineLoopIterLabel', {
                        iteration: iter.iteration,
                        status: statusLabel,
                      })
                      const iterOpenDagLabel = t('sidebar.pipelineLoopIterOpenTopology', {
                        title: wt.label,
                        iteration: iter.iteration,
                      })
                      return (
                        <div
                          key={iter.key}
                          className="min-w-0"
                          data-testid="sidebar-pipeline-loop-iter"
                          data-loop-run-id={loop.loopRunId}
                          data-loop-iteration={iter.iteration}
                          data-loop-latest={iter.isLatest ? 'true' : 'false'}
                          data-tree-depth={iterStepDepth}
                        >
                          <div className="sidebar-group-head sidebar-pipeline-loop-iter-head">
                            <div
                              role="button"
                              tabIndex={0}
                              className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left text-[12.5px] font-medium tracking-normal text-inherit outline-none hover:text-(--biu-color-text) focus-visible:ring-1 focus-visible:ring-(--biu-color-border)"
                              title={iterLabel}
                              aria-expanded={!iterCollapsed}
                              data-testid="sidebar-pipeline-loop-iter-toggle"
                              onClick={() => setProjectGroupCollapsed(iter.key, !iterCollapsed)}
                              onKeyDown={(event) => {
                                if (event.key !== 'Enter' && event.key !== ' ') return
                                event.preventDefault()
                                setProjectGroupCollapsed(iter.key, !iterCollapsed)
                              }}
                            >
                              <span className="grid size-4 shrink-0 place-items-center" aria-hidden>
                                <PipelineLoopIterFoldGlyph collapsed={iterCollapsed} />
                              </span>
                              <span className="sidebar-label min-w-0 flex-1 truncate">{iterLabel}</span>
                            </div>
                            {iterProgress.status !== 'idle' ? (
                              <span
                                className={`sidebar-race-status-dot is-${iterProgress.status}`}
                                data-testid="sidebar-pipeline-loop-iter-status"
                                data-pipeline-status={iterProgress.status}
                                title={raceStatusLabel(iterProgress.status)}
                                aria-label={raceStatusLabel(iterProgress.status)}
                              />
                            ) : null}
                            <ChatCount count={iter.steps.length} />
                            <button
                              type="button"
                              className="sidebar-add sidebar-pipeline-dag-btn"
                              title={iterOpenDagLabel}
                              aria-label={iterOpenDagLabel}
                              data-testid="sidebar-pipeline-loop-iter-open-dag"
                              onClick={(event) => {
                                event.stopPropagation()
                                emitAppEvent('biu:open-pipeline-tab', {
                                  rootAgentId: iter.rootAgentId,
                                  pipelineKey: loop.key,
                                  loopRunId: loop.loopRunId,
                                  iteration: iter.iteration,
                                  title: wt.label,
                                })
                              }}
                            >
                              <PipelineTopologyGlyph {...chromeIcon} />
                            </button>
                          </div>
                          <SidebarFold
                            open={!iterCollapsed}
                            className={`sidebar-session-list sidebar-tree-branch is-depth-${iterStepDepth} min-w-0`}
                          >
                            {!iterCollapsed ? (
                              <div className="sidebar-pipeline-steps min-w-0" data-testid="sidebar-pipeline-loop-steps">
                                {iter.steps.map((step) => {
                                  const st = iterProgress.stepStatuses.get(step.session.id)
                                  const effectiveStatus = st?.effectiveState ?? 'idle'
                                  return (
                                    <PipelineStepRow
                                      key={`${iter.key}:${step.session.id}`}
                                      item={step.session}
                                      active={step.session.id === highlightId}
                                      iconRail={iconRail}
                                      status={effectiveStatus}
                                      busy={!st?.blocked && isAgentStateActive(effectiveStatus)}
                                      dancing={dancing}
                                      creator={creatorOf?.(step.session) ?? null}
                                      showTime={agentPrefs.showTime}
                                      layer={step.layer}
                                      completed={Boolean(st?.completed)}
                                      blocked={Boolean(st?.blocked)}
                                      prereqCompleted={st?.prereqCompleted ?? 0}
                                      prereqTotal={st?.prereqTotal ?? step.dependsOn.length}
                                      handoffMode={handoffModeOverrides[step.session.id] ?? step.session.handoffMode ?? 'manual'}
                                      togglingHandoffMode={Boolean(togglingModeIds[step.session.id])}
                                      onToggleHandoffMode={togglePipelineHandoffMode}
                                      onDelete={deleteChat}
                                      onPin={pinChat}
                                      onOpen={popover ? openSession : undefined}
                                      onConfig={configChat}
                                      onRename={renameChat}
                                      onAutoName={autoNameChat}
                                      autoNaming={Boolean(namingIds[step.session.id])}
                                    />
                                  )
                                })}
                              </div>
                            ) : null}
                          </SidebarFold>
                        </div>
                      )
                    })}
                  </div>
                ) : singlePipeline && singleProgress ? (
                  <div className="sidebar-pipeline-steps min-w-0" data-testid="sidebar-pipeline-steps">
                    {singlePipeline.steps.map((step) => {
                      const st = singleProgress.stepStatuses.get(step.session.id)
                      const effectiveStatus = st?.effectiveState ?? 'idle'
                      return (
                        <PipelineStepRow
                          key={`${wt.key}:${step.session.id}`}
                          item={step.session}
                          active={step.session.id === highlightId}
                          iconRail={iconRail}
                          status={effectiveStatus}
                          busy={!st?.blocked && isAgentStateActive(effectiveStatus)}
                          dancing={dancing}
                          creator={creatorOf?.(step.session) ?? null}
                          showTime={agentPrefs.showTime}
                          layer={step.layer}
                          completed={Boolean(st?.completed)}
                          blocked={Boolean(st?.blocked)}
                          prereqCompleted={st?.prereqCompleted ?? 0}
                          prereqTotal={st?.prereqTotal ?? step.dependsOn.length}
                          handoffMode={handoffModeOverrides[step.session.id] ?? step.session.handoffMode ?? 'manual'}
                          togglingHandoffMode={Boolean(togglingModeIds[step.session.id])}
                          onToggleHandoffMode={togglePipelineHandoffMode}
                          onDelete={deleteChat}
                          onPin={pinChat}
                          onOpen={popover ? openSession : undefined}
                          onConfig={configChat}
                          onRename={renameChat}
                          onAutoName={autoNameChat}
                          autoNaming={Boolean(namingIds[step.session.id])}
                        />
                      )
                    })}
                  </div>
                ) : null}
                {wt.sessions.length > 0
                  ? list(section, wt.key, wt.sessions, depth, spawnedWorktreesByParent, spawnedRacesByParent)
                  : null}
              </>
            ) : null}
          </SidebarFold>
        </div>
      )
    }

    const wtAddLabel = t('sidebar.addInGroup', { group: wt.label })
    const wtTooltip =
      wt.branch && wt.worktreeName && wt.branch !== wt.worktreeName
        ? `${wt.branch} (${wt.worktreeName}) · ${wt.path}`
        : `${wt.label} · ${wt.path}`
    return (
      <div
        key={wt.key}
        className="min-w-0"
        data-testid="sidebar-worktree-group"
        data-worktree-key={wt.key}
        {...(effectiveWtStatus ? { 'data-worktree-status': effectiveWtStatus } : {})}
        data-tree-depth={depth}
      >
        <div
          className={`sidebar-group-head sidebar-worktree-head${wtMenuOpen ? ' is-menu-open' : ''}`}
          onContextMenu={handleWtContextMenu}
        >
          <div
            role="button"
            tabIndex={0}
            className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left text-[13px] font-medium tracking-normal text-inherit outline-none hover:text-(--biu-color-text) focus-visible:ring-1 focus-visible:ring-(--biu-color-border)"
            title={wtTooltip}
            aria-expanded={!wtCollapsed}
            data-testid="sidebar-worktree-toggle"
            onClick={() => toggleProjectGroup(wt.key)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              toggleProjectGroup(wt.key)
            }}
          >
            <span className="grid size-4 shrink-0 place-items-center" aria-hidden>
              <WorktreeFoldGlyph collapsed={wtCollapsed} />
            </span>
            <span className="sidebar-label min-w-0 flex-1 truncate">{wt.label}</span>
          </div>
          <ChatCount count={wtTotalCount} />
          {wtMoreButton}
          <button
            type="button"
            className="sidebar-add"
            title={wtAddLabel}
            aria-label={wtAddLabel}
            data-testid="sidebar-worktree-add"
            onClick={(event) => {
              event.stopPropagation()
              const projectPath = resolveSidebarGroupProjectPath(
                { kind: 'project', label: wt.label, path: wt.path },
                isCloudSpace,
              )
              createChat(projectPath ? { projectPath, createProject: isCloudSpace } : {})
            }}
          >
            <PlusIcon {...chromeIcon} />
          </button>
          {wtStatusNode}
        </div>
        <SidebarFold
          open={!wtCollapsed}
          className={`sidebar-session-list sidebar-tree-branch is-depth-${depth} min-w-0`}
        >
          {!wtCollapsed && wt.sessions.length > 0
            ? list(section, wt.key, wt.sessions, depth, spawnedWorktreesByParent, spawnedRacesByParent)
            : null}
        </SidebarFold>
      </div>
    )
  }

  const flatSidebarEnabled = !iconRail && isFlatSidebarVirtualizationEnabled()
  const flatSidebarForced = flatSidebarEnabled && isFlatSidebarForced()
  const sectionFlatNodesList = useMemo(
    () =>
      flatSidebarEnabled
        ? sections.map((section) =>
            flattenSidebarSectionNodes(section, {
              collapsedProjects,
              sortMode: agentPrefs.orderBy === 'name' ? 'preserve' : 'updated',
            }),
          )
        : [],
    [agentPrefs.orderBy, collapsedProjects, flatSidebarEnabled, sections],
  )

  const renderFlatNode = useCallback(
    (node: FlatSidebarNode): ReactNode => {
      switch (node.kind) {
        case 'group-header': {
          const { group, collapsed, isTimeGroup, totalCount } = node
          const addLabel =
            group.kind === 'ungrouped'
              ? t('sidebar.addInUngrouped')
              : t('sidebar.addInGroup', { group: group.label })
          return (
            <div className="min-w-0" data-sidebar-group-key={group.key}>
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
                  <span className="grid size-4 shrink-0 place-items-center" aria-hidden>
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
                <ChatCount count={totalCount} />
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
            </div>
          )
        }
        case 'race-header': {
          const { race, collapsed, totalCount, depth } = node
          const raceStatus = aggregateRaceGroupStatus(race, agentStates, pipelineStatusSnapshots)
          const raceTooltip = t('sidebar.raceGroupTitle', {
            topic: race.label,
            worktrees: race.worktrees.length,
            agents: totalCount,
          })
          return (
            <div
              className="min-w-0"
              data-testid="sidebar-race-group"
              data-race-key={race.key}
              data-race-topic={race.topic}
              data-race-status={raceStatus}
              data-tree-depth={depth}
            >
              <div className="sidebar-group-head sidebar-race-head">
                <div
                  role="button"
                  tabIndex={0}
                  className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left text-[13px] font-medium tracking-normal text-inherit outline-none hover:text-(--biu-color-text) focus-visible:ring-1 focus-visible:ring-(--biu-color-border)"
                  title={raceTooltip}
                  aria-expanded={!collapsed}
                  data-testid="sidebar-race-toggle"
                  onClick={() => toggleProjectGroup(race.key)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    toggleProjectGroup(race.key)
                  }}
                >
                  <span className="grid size-4 shrink-0 place-items-center" aria-hidden>
                    <RaceFoldGlyph collapsed={collapsed} />
                  </span>
                  <span className="sidebar-label min-w-0 flex-1 truncate">{race.label}</span>
                </div>
                {raceStatus !== 'idle' ? (
                  <span
                    className={`sidebar-race-status-dot is-${raceStatus}`}
                    data-testid="sidebar-race-status"
                    data-race-status={raceStatus}
                    title={raceStatusLabel(raceStatus)}
                    aria-label={raceStatusLabel(raceStatus)}
                  />
                ) : null}
                <ChatCount count={totalCount} />
              </div>
            </div>
          )
        }
        case 'worktree-header':
        case 'pipeline-header': {
          const wt = node.worktree
          const wtCollapsed = node.collapsed
          const wtTotalCount = node.totalCount
          const depth = node.depth
          const isPipelineWt = node.kind === 'pipeline-header'
          const wtOverride = worktreeStatusOverrides[wt.path]
          const effectiveWtStatus = wtOverride ? wtOverride.worktreeStatus : wt.worktreeStatus
          const effectiveWtTarget = wtOverride ? wtOverride.targetBranch : wt.targetBranch
          const effectiveWtAhead = wtOverride ? wtOverride.aheadCount : wt.aheadCount
          const canConfigureWorktree = !isCloudSpace
          const wtMenuOpen = worktreeMenu?.wt.key === wt.key
          const wtMoreLabel = t('sidebar.worktree.moreActions', { name: wt.label })
          const openWtMenu = (anchor: WorktreeMenuAnchor) => {
            if (!canConfigureWorktree) return
            setWorktreeMenu({ wt, effectiveTargetBranch: effectiveWtTarget, anchor })
          }
          const handleWtContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
            if (!canConfigureWorktree) return
            event.preventDefault()
            event.stopPropagation()
            openWtMenu({ kind: 'point', x: event.clientX, y: event.clientY })
          }
          const wtStatusNode = effectiveWtStatus ? (
            <WorktreeStatusBadge
              status={effectiveWtStatus}
              targetBranch={effectiveWtTarget}
              aheadCount={effectiveWtAhead}
              branch={wt.branch}
              canConfigure={canConfigureWorktree}
              onOpenMenu={(el) => openWtMenu({ kind: 'element', element: el })}
            />
          ) : null
          const wtMoreButton = canConfigureWorktree ? (
            <button
              type="button"
              className={`sidebar-add sidebar-worktree-more${wtMenuOpen ? ' is-open' : ''}`}
              title={wtMoreLabel}
              aria-label={wtMoreLabel}
              aria-haspopup="menu"
              aria-expanded={wtMenuOpen}
              data-testid="sidebar-worktree-more"
              onClick={(event) => {
                event.stopPropagation()
                if (wtMenuOpen) {
                  setWorktreeMenu(null)
                  return
                }
                openWtMenu({ kind: 'element', element: event.currentTarget })
              }}
            >
              <WorktreeMoreDotsGlyph />
            </button>
          ) : null

          if (isPipelineWt) {
            const loop = wt.pipelineLoop
            const singlePipeline = wt.pipeline
            const loopProgress = loop
              ? summarizePipelineLoopProgress(loop, agentStates, pipelineStatusSnapshots)
              : null
            const singleProgress = singlePipeline
              ? summarizePipelineProgress(singlePipeline, agentStates, pipelineStatusSnapshots)
              : null
            const pipelineStatus: AgentActivityState =
              loopProgress?.status ?? singleProgress?.status ?? 'idle'
            const dagRootId =
              loop?.latestRootAgentId || singlePipeline?.rootAgentId || wt.sessions[0]?.id || ''
            const openDagLabel = t('sidebar.pipelineOpenTopology', { title: wt.label })
            return (
              <div
                className="min-w-0"
                data-testid="sidebar-worktree-group"
                data-worktree-key={wt.key}
                data-pipeline-branch="true"
                data-pipeline-status={pipelineStatus}
                {...(effectiveWtStatus ? { 'data-worktree-status': effectiveWtStatus } : {})}
                {...(loop ? { 'data-loop-run-id': loop.loopRunId, 'data-loop-status': loop.status } : {})}
                data-tree-depth={depth}
              >
                <div
                  className={`sidebar-group-head sidebar-worktree-head sidebar-pipeline-head${loop ? ' sidebar-pipeline-loop-head' : ''}${wtMenuOpen ? ' is-menu-open' : ''}`}
                  onContextMenu={handleWtContextMenu}
                >
                  <div
                    role="button"
                    tabIndex={0}
                    className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left text-[13px] font-medium tracking-normal text-inherit outline-none hover:text-(--biu-color-text) focus-visible:ring-1 focus-visible:ring-(--biu-color-border)"
                    title={`${wt.label} · ${wt.path}`}
                    aria-expanded={!wtCollapsed}
                    data-testid="sidebar-pipeline-toggle"
                    onClick={() => toggleProjectGroup(wt.key)}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      toggleProjectGroup(wt.key)
                    }}
                  >
                    <span className="grid size-4 shrink-0 place-items-center" aria-hidden>
                      {loop ? (
                        <PipelineLoopFoldGlyph collapsed={wtCollapsed} />
                      ) : (
                        <PipelineFoldGlyph collapsed={wtCollapsed} />
                      )}
                    </span>
                    <span className="sidebar-label min-w-0 flex-1 truncate">{wt.label}</span>
                  </div>
                  {pipelineStatus !== 'idle' ? (
                    <span
                      className={`sidebar-race-status-dot is-${pipelineStatus}`}
                      data-testid="sidebar-pipeline-status"
                      data-pipeline-status={pipelineStatus}
                      title={raceStatusLabel(pipelineStatus)}
                      aria-label={raceStatusLabel(pipelineStatus)}
                    />
                  ) : null}
                  <ChatCount count={wtTotalCount} />
                  {wtMoreButton}
                  {dagRootId ? (
                    <button
                      type="button"
                      className="sidebar-add sidebar-pipeline-dag-btn"
                      title={openDagLabel}
                      aria-label={openDagLabel}
                      data-testid="sidebar-pipeline-open-dag"
                      onClick={(event) => {
                        event.stopPropagation()
                        emitAppEvent('biu:open-pipeline-tab', {
                          rootAgentId: dagRootId,
                          pipelineKey: loop?.key ?? singlePipeline?.key ?? wt.key,
                          ...(loop ? { loopRunId: loop.loopRunId, iteration: loop.currentIteration } : {}),
                          title: wt.label,
                        })
                      }}
                    >
                      <PipelineTopologyGlyph {...chromeIcon} />
                    </button>
                  ) : null}
                  {wtStatusNode}
                </div>
              </div>
            )
          }

          const wtAddLabel = t('sidebar.addInGroup', { group: wt.label })
          const wtTooltip =
            wt.branch && wt.worktreeName && wt.branch !== wt.worktreeName
              ? `${wt.branch} (${wt.worktreeName}) · ${wt.path}`
              : `${wt.label} · ${wt.path}`
          return (
            <div
              className="min-w-0"
              data-testid="sidebar-worktree-group"
              data-worktree-key={wt.key}
              {...(effectiveWtStatus ? { 'data-worktree-status': effectiveWtStatus } : {})}
              data-tree-depth={depth}
            >
              <div
                className={`sidebar-group-head sidebar-worktree-head${wtMenuOpen ? ' is-menu-open' : ''}`}
                onContextMenu={handleWtContextMenu}
              >
                <div
                  role="button"
                  tabIndex={0}
                  className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left text-[13px] font-medium tracking-normal text-inherit outline-none hover:text-(--biu-color-text) focus-visible:ring-1 focus-visible:ring-(--biu-color-border)"
                  title={wtTooltip}
                  aria-expanded={!wtCollapsed}
                  data-testid="sidebar-worktree-toggle"
                  onClick={() => toggleProjectGroup(wt.key)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    toggleProjectGroup(wt.key)
                  }}
                >
                  <span className="grid size-4 shrink-0 place-items-center" aria-hidden>
                    <WorktreeFoldGlyph collapsed={wtCollapsed} />
                  </span>
                  <span className="sidebar-label min-w-0 flex-1 truncate">{wt.label}</span>
                </div>
                <ChatCount count={wtTotalCount} />
                {wtMoreButton}
                <button
                  type="button"
                  className="sidebar-add"
                  title={wtAddLabel}
                  aria-label={wtAddLabel}
                  data-testid="sidebar-worktree-add"
                  onClick={(event) => {
                    event.stopPropagation()
                    const projectPath = resolveSidebarGroupProjectPath(
                      { kind: 'project', label: wt.label, path: wt.path },
                      isCloudSpace,
                    )
                    createChat(projectPath ? { projectPath, createProject: isCloudSpace } : {})
                  }}
                >
                  <PlusIcon {...chromeIcon} />
                </button>
                {wtStatusNode}
              </div>
            </div>
          )
        }
        case 'pipeline-loop-iter-header': {
          const { worktree: wt, loop, iteration: iter, collapsed: iterCollapsed, depth } = node
          const iterProgress = summarizePipelineProgress(iter, agentStates, pipelineStatusSnapshots)
          const statusLabel = loopIterationStatusText(loop, iter, iterProgress)
          const iterLabel = t('sidebar.pipelineLoopIterLabel', {
            iteration: iter.iteration,
            status: statusLabel,
          })
          const iterOpenDagLabel = t('sidebar.pipelineLoopIterOpenTopology', {
            title: wt.label,
            iteration: iter.iteration,
          })
          return (
            <div
              className="min-w-0"
              data-testid="sidebar-pipeline-loop-iter"
              data-loop-run-id={loop.loopRunId}
              data-loop-iteration={iter.iteration}
              data-loop-latest={iter.isLatest ? 'true' : 'false'}
              data-tree-depth={depth}
            >
              <div className="sidebar-group-head sidebar-pipeline-loop-iter-head">
                <div
                  role="button"
                  tabIndex={0}
                  className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left text-[12.5px] font-medium tracking-normal text-inherit outline-none hover:text-(--biu-color-text) focus-visible:ring-1 focus-visible:ring-(--biu-color-border)"
                  title={iterLabel}
                  aria-expanded={!iterCollapsed}
                  data-testid="sidebar-pipeline-loop-iter-toggle"
                  onClick={() => setProjectGroupCollapsed(iter.key, !iterCollapsed)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    setProjectGroupCollapsed(iter.key, !iterCollapsed)
                  }}
                >
                  <span className="grid size-4 shrink-0 place-items-center" aria-hidden>
                    <PipelineLoopIterFoldGlyph collapsed={iterCollapsed} />
                  </span>
                  <span className="sidebar-label min-w-0 flex-1 truncate">{iterLabel}</span>
                </div>
                {iterProgress.status !== 'idle' ? (
                  <span
                    className={`sidebar-race-status-dot is-${iterProgress.status}`}
                    data-testid="sidebar-pipeline-loop-iter-status"
                    data-pipeline-status={iterProgress.status}
                    title={raceStatusLabel(iterProgress.status)}
                    aria-label={raceStatusLabel(iterProgress.status)}
                  />
                ) : null}
                <ChatCount count={iter.steps.length} />
                <button
                  type="button"
                  className="sidebar-add sidebar-pipeline-dag-btn"
                  title={iterOpenDagLabel}
                  aria-label={iterOpenDagLabel}
                  data-testid="sidebar-pipeline-loop-iter-open-dag"
                  onClick={(event) => {
                    event.stopPropagation()
                    emitAppEvent('biu:open-pipeline-tab', {
                      rootAgentId: iter.rootAgentId,
                      pipelineKey: loop.key,
                      loopRunId: loop.loopRunId,
                      iteration: iter.iteration,
                      title: wt.label,
                    })
                  }}
                >
                  <PipelineTopologyGlyph {...chromeIcon} />
                </button>
              </div>
            </div>
          )
        }
        case 'pipeline-step-row': {
          const { worktree: wt, iteration: iter, step } = node
          const sourcePipeline = iter ?? wt.pipeline
          const progress = sourcePipeline
            ? summarizePipelineProgress(sourcePipeline, agentStates, pipelineStatusSnapshots)
            : null
          const st = progress?.stepStatuses.get(step.session.id)
          const effectiveStatus = st?.effectiveState ?? 'idle'
          return (
            <PipelineStepRow
              item={step.session}
              active={step.session.id === highlightId}
              iconRail={false}
              status={effectiveStatus}
              busy={!st?.blocked && isAgentStateActive(effectiveStatus)}
              dancing={dancing}
              creator={creatorOf(step.session)}
              showTime={agentPrefs.showTime}
              layer={step.layer}
              completed={Boolean(st?.completed)}
              blocked={Boolean(st?.blocked)}
              prereqCompleted={st?.prereqCompleted ?? 0}
              prereqTotal={st?.prereqTotal ?? step.dependsOn.length}
              handoffMode={handoffModeOverrides[step.session.id] ?? step.session.handoffMode ?? 'manual'}
              togglingHandoffMode={Boolean(togglingModeIds[step.session.id])}
              onToggleHandoffMode={togglePipelineHandoffMode}
              onDelete={deleteChat}
              onPin={pinChat}
              onOpen={popover ? openSession : undefined}
              onConfig={configChat}
              onRename={renameChat}
              onAutoName={autoNameChat}
              autoNaming={Boolean(namingIds[step.session.id])}
            />
          )
        }
        case 'session-row': {
          const item = node.session
          const spawnMeta = node.spawnNode
            ? buildRowSpawnMeta(
                node.spawnNode,
                node.baseDepth,
                Boolean(node.spawnCollapsed),
                agentStates,
                pipelineStatusSnapshots,
                node.spawnedWorktreesByParent,
                node.spawnedRacesByParent,
                toggleSpawnNode,
              )
            : undefined
          return (
            <SessionRow
              item={item}
              active={item.id === highlightId}
              iconRail={false}
              status={getAgentCoarseState(item.id) ? undefined : agentStates[item.id]}
              dancing={dancing}
              creator={creatorOf(item)}
              showTime={agentPrefs.showTime}
              spawnMeta={spawnMeta}
              rowMainProps={sessionRowMainProps}
              onDelete={deleteChat}
              onPin={pinChat}
              onOpen={popover ? openSession : undefined}
              onConfig={configChat}
              onRename={renameChat}
              onAutoName={autoNameChat}
              autoNaming={Boolean(namingIds[item.id])}
            />
          )
        }
        case 'load-more':
          return (
            <div
              className="sidebar-load-more px-2 py-1 text-[12px] text-(--biu-color-text-subtle)"
              data-testid="sidebar-load-more"
              data-group-key={node.groupKey}
            >
              +{node.remainingCount}
            </div>
          )
      }
    },
    [
      agentPrefs.showTime,
      agentStates,
      autoNameChat,
      configChat,
      createChat,
      creatorOf,
      dancing,
      deleteChat,
      handoffModeOverrides,
      highlightId,
      isCloudSpace,
      namingIds,
      openSession,
      pinChat,
      pipelineStatusSnapshots,
      popover,
      renameChat,
      setProjectGroupCollapsed,
      t,
      togglePipelineHandoffMode,
      toggleProjectGroup,
      toggleSpawnNode,
      togglingModeIds,
      worktreeMenu,
      worktreeStatusOverrides,
    ],
  )

  const body = (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="sidebar-create-agent-head">
        <button
          type="button"
          className="sidebar-create-agent"
          aria-label={t('sidebar.addAgent')}
          data-dock-tip={t('sidebar.addAgent')}
          data-dock-tip-at="e"
          onClick={() => createChat()}
        >
          <PlusIcon {...chromeIcon} />
          <span className="sidebar-label">{t('sidebar.addAgent')}</span>
        </button>
      </div>
      <div
        ref={scrollHostRef}
        className={`relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-2 pb-3${
          agentPrefs.showTreeGuides ? ' has-tree-guides' : ''
        }`}
        data-chat-scroll=""
        data-tree-guides={agentPrefs.showTreeGuides ? 'true' : 'false'}
      >
        {iconRail ? (
          <div className="min-w-0">
            {channelsHeader}
            <WindowedSessionList
              sessions={railSessions}
              rowKey="rail"
              highlightId={highlightId}
              agentStates={agentStates}
              dancing={dancing}
              onDelete={deleteChat}
              onPin={pinChat}
              onOpen={popover ? openSession : undefined}
              onConfig={configChat}
              onRename={renameChat}
              onAutoName={autoNameChat}
              namingIds={namingIds}
              iconRail
            />
          </div>
        ) : (
          <div className="mt-2 space-y-1.5">
            {channelsHeader}
            {sections.map((section, sectionIdx) => {
              const sectionCollapsed = Boolean(collapsedProjects[`chat.section.${section.kind}`])
              const count = sectionCounts[sectionIdx] ?? 0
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
                    {section.kind === 'project' && (attentionCount > 0 || statusCounts.working > 0) ? (
                      <span className="sidebar-agent-status-pills" data-testid="sidebar-agent-status-pills">
                        {attentionCount > 0 ? (
                          <button
                            type="button"
                            className={`sidebar-status-pill-btn${activeQuickFilter === 'attention' ? ' is-active' : ''}`}
                            data-testid="sidebar-attention-filter"
                            aria-pressed={activeQuickFilter === 'attention'}
                            title={
                              activeQuickFilter === 'attention'
                                ? t('sidebar.filterAttentionActive')
                                : t('sidebar.filterAttention')
                            }
                            aria-label={
                              activeQuickFilter === 'attention'
                                ? t('sidebar.filterAttentionActive')
                                : t('sidebar.filterAttention')
                            }
                            onClick={(event) => {
                              event.stopPropagation()
                              const next = activeQuickFilter === 'attention' ? 'all' : 'attention'
                              if (next !== 'all' && agentPrefs.status !== 'all') {
                                patchAgentPrefs({ status: 'all' })
                              }
                              setStatusQuickFilter(next)
                            }}
                          >
                            {statusCounts.waiting > 0 ? (
                              <span className="sidebar-status-chip is-waiting" data-status-pill="waiting">
                                <span className="sidebar-status-dot" aria-hidden />
                                <span>{statusCounts.waiting}</span>
                              </span>
                            ) : null}
                            {statusCounts.error > 0 ? (
                              <span className="sidebar-status-chip is-error" data-status-pill="error">
                                <span className="sidebar-status-dot" aria-hidden />
                                <span>{statusCounts.error}</span>
                              </span>
                            ) : null}
                            {statusCounts.review > 0 ? (
                              <span className="sidebar-status-chip is-review" data-status-pill="review">
                                <span className="sidebar-status-dot" aria-hidden />
                                <span>{statusCounts.review}</span>
                              </span>
                            ) : null}
                          </button>
                        ) : null}
                        {statusCounts.working > 0 ? (
                          <button
                            type="button"
                            className={`sidebar-status-pill-btn${activeQuickFilter === 'working' ? ' is-active' : ''}`}
                            data-testid="sidebar-working-filter"
                            aria-pressed={activeQuickFilter === 'working'}
                            title={
                              activeQuickFilter === 'working'
                                ? t('sidebar.filterWorkingActive')
                                : t('sidebar.filterWorking')
                            }
                            aria-label={
                              activeQuickFilter === 'working'
                                ? t('sidebar.filterWorkingActive')
                                : t('sidebar.filterWorking')
                            }
                            onClick={(event) => {
                              event.stopPropagation()
                              const next = activeQuickFilter === 'working' ? 'all' : 'working'
                              if (next !== 'all' && agentPrefs.status !== 'all') {
                                patchAgentPrefs({ status: 'all' })
                              }
                              setStatusQuickFilter(next)
                            }}
                          >
                            <span className="sidebar-status-chip is-working" data-status-pill="working">
                              <span className="sidebar-status-dot" aria-hidden />
                              <span>{statusCounts.working}</span>
                            </span>
                          </button>
                        ) : null}
                      </span>
                    ) : null}
                    <ChatCount count={count} />
                    {section.kind === 'project' ? (
                      <>
                        <button
                          type="button"
                          className={`sidebar-non-idle-btn${nonIdleFilterActive ? ' is-active' : ''}`}
                          data-testid="sidebar-non-idle-filter"
                          data-active={nonIdleFilterActive ? 'true' : 'false'}
                          aria-pressed={nonIdleFilterActive}
                          title={
                            nonIdleFilterActive
                              ? t('sidebar.filterNonIdleActive')
                              : t('sidebar.filterNonIdle')
                          }
                          aria-label={
                            nonIdleFilterActive
                              ? t('sidebar.filterNonIdleActive')
                              : t('sidebar.filterNonIdle')
                          }
                          onClick={(event) => {
                            event.stopPropagation()
                            handleToggleNonIdleFilter()
                          }}
                        >
                          <NonIdleFilterGlyph />
                        </button>
                        <AgentSectionActions
                          agentPrefs={agentPrefs}
                          onPatchPrefs={handlePatchAgentPrefs}
                          onResetPrefs={handleResetAgentPrefs}
                          onCreateChat={() => createChat()}
                        />
                      </>
                    ) : null}
                  </div>

                  <SidebarFold open={!sectionCollapsed}>
                    <div className="sidebar-section-rows flex min-w-0 flex-col pt-0.5">
                      {!sectionCollapsed &&
                      flatSidebarEnabled &&
                      sectionFlatNodesList[sectionIdx] &&
                      (flatSidebarForced ||
                        sectionFlatNodesList[sectionIdx]!.length > FLAT_SIDEBAR_VIRTUAL_THRESHOLD) ? (
                        <FlatVirtualSidebarList
                          nodes={sectionFlatNodesList[sectionIdx]!}
                          renderNode={renderFlatNode}
                        />
                      ) : (
                        <>
                          {!sectionCollapsed && section.sessions?.length ? (
                            section.groups ? (
                              <div
                                className={`sidebar-pinned-sessions min-w-0${
                                  section.groups.length > 0 ? ' has-following-groups' : ''
                                }`}
                                data-testid="sidebar-pinned-agents"
                              >
                                {list(section, 'pinned', section.sessions, 0, undefined, undefined, true)}
                              </div>
                            ) : (
                              list(section, section.kind === 'pinned' ? 'pinned' : 'flat', section.sessions, 0)
                            )
                          ) : null}
                          {section.groups?.map((group) => {
                            const collapsed = Boolean(collapsedProjects[group.key])
                            const isTimeGroup = group.key.startsWith('time:')
                            const groupTotalCount = countSidebarGroupSessions(group)
                            const addLabel =
                              group.kind === 'ungrouped'
                                ? t('sidebar.addInUngrouped')
                                : t('sidebar.addInGroup', { group: group.label })
                            return (
                              <div key={group.key} className="min-w-0" data-sidebar-group-key={group.key}>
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
                                    <span className="grid size-4 shrink-0 place-items-center" aria-hidden>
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
                                  <ChatCount count={groupTotalCount} />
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
                                <SidebarFold
                                  open={!collapsed}
                                  className="sidebar-session-list sidebar-tree-branch is-depth-1 min-w-0"
                                >
                                  {!sectionCollapsed && !collapsed ? (
                                    <>
                                      {group.sessions.length > 0
                                        ? list(
                                            section,
                                            group.key,
                                            group.sessions,
                                            1,
                                            group.spawnedWorktreesByParent,
                                            group.spawnedRacesByParent,
                                          )
                                        : null}
                                      {group.races?.map((race) =>
                                        renderRaceGroup(
                                          section,
                                          race,
                                          2,
                                          group.spawnedWorktreesByParent,
                                          group.spawnedRacesByParent,
                                        ),
                                      )}
                                      {group.worktrees?.map((wt) =>
                                        renderWorktreeGroup(
                                          section,
                                          wt,
                                          2,
                                          group.spawnedWorktreesByParent,
                                          group.spawnedRacesByParent,
                                        ),
                                      )}
                                    </>
                                  ) : null}
                                </SidebarFold>
                              </div>
                            )
                          })}
                        </>
                      )}
                    </div>
                  </SidebarFold>
                </section>
              )
            })}

          </div>
        )}
      </div>
      {worktreeMenu ? (
        <WorktreeActionMenu
          wt={worktreeMenu.wt}
          effectiveTargetBranch={worktreeMenu.effectiveTargetBranch}
          anchor={worktreeMenu.anchor}
          onClose={() => setWorktreeMenu(null)}
          onStatusUpdated={handleWorktreeStatusUpdated}
        />
      ) : null}
    </div>
  )

  if (!popoverClose) return body

  return (
    <div
      className="brand-agent-menu chat-sidebar-popover"
      data-testid="dock-chat-sidebar"
      role="dialog"
      aria-label={t('sidebar.sessionsDialogAria')}
    >
      {body}
    </div>
  )
})
