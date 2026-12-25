import { callApi, callApiResult } from '@biu/web-client/typed-api'
import {
  applyHostAgentState,
  getAgentStatus,
  isAgentStateActive,
  useAgentStatus,
  type HostAgentStateSnapshot,
} from '@biu/web-client/agent-status'
import { SESSION_CONTRACTS } from '@biu/types/api-contracts'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import {
  closeChatInlineTerminal,
  getChatInlineTerminal,
  subscribeChatInlineTerminals,
} from '@biu/web-client/chat-terminal-mode'
import { runWithFinally } from '@biu/web-client/async-utils'
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import { useNavigate } from 'react-router-dom'
import { ChatDockStack, ChatPane, ChatStage } from '@biu/biu-ui/chat-pane'
import { TimelineGanttIcon } from '@biu/biu-ui/timeline-icon'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { MASCOT_COLOR_NAME, MASCOT_EYE_NAME, MASCOT_SHAPE_NAME } from '@biu/types/session'
import type { CollectionChrome, FsCellProps, FsContentProps, FsDetailTabProps } from '@biu/type-file-system/ui'
import type { DbRecord } from '@biu/type-file-system'
import { SlotEvent, SlotOutlet, useCordisService, type SlotEntry, type SlotKind, type SlotsService } from '@biu/web-slots'
import { normalizeSessionProjectMeta, type SessionProjectMeta } from '@biu/web-slots/project-view'
import {
  applySessionEvent,
  preserveWorktreeStatus,
  projectNodes,
  reuseStableNodes,
  type ApprovalMode,
  type ChatNode,
  type InboxKind,
  type InboxQueueItem,
  type SessionEvent,
  type SessionListItem,
  type SessionViewService,
} from '@biu/web-session-view'
import { ApprovalsRail } from './approvals.tsx'
import type { ChatComposerTarget } from './composer.tsx'
import {
  CHAT_SCROLL_BOTTOM_HIDE_PX,
  createChatScrollBottomStore,
  nextAwayFromBottom,
  prefersReducedMotion,
  scrollElementToBottom,
} from './thread/scroll-bottom-store.ts'
import {
  CHAT_PIN_BOTTOM_PX,
  distanceFromChatBottom,
  groupNodesIntoTurns,
  sliceTurnsFrom,
} from './thread-reveal.ts'
import { useT } from '@biu/public-i18n/react'
import { CHAT_I18N_NS, tChat } from './locales/index.ts'

export function chatViewLabel(): string {
  return tChat('view.chat')
}

const ChatNodeList = lazy(() => import('./thread.tsx').then((m) => ({ default: m.ChatNodeList })))
const EmbeddedChatComposer = lazy(() => import('./composer.tsx').then((m) => ({ default: m.EmbeddedChatComposer })))
const ScopedTrajectoryView = lazy(() => import('./trajectory.tsx').then((m) => ({ default: m.ScopedTrajectoryView })))

/** 打开代理详情页时仅拉取最近若干回合，其余历史按上滑懒加载。 */
export const RECORD_CHAT_FETCH_TURNS = 12
/** 虚拟窗口首屏仅挂载最近若干回合，上滑接近顶部时分批展开或继续向服务端拉取更早回合。 */
export const RECORD_CHAT_INITIAL_TURNS = 6
export const RECORD_CHAT_REVEAL_BATCH = 6
const EMBED_PREFETCH_TOP_PX = 240

export type SessionSnapshotBus = {
  onMessage?: (type: string, handler: (payload: unknown) => void) => () => void
  subscribeAgent?: (agentId: string) => () => void
}

function sessionMascot(record: DbRecord) {
  const raw = record.mascot
  if (!raw || typeof raw !== 'object') return undefined
  const mascot = raw as { shape?: unknown; color?: unknown; eye?: unknown }
  if (typeof mascot.shape !== 'string' || typeof mascot.color !== 'string') return undefined
  return {
    shape: mascot.shape,
    color: mascot.color,
    ...(typeof mascot.eye === 'number' ? { eye: mascot.eye } : {}),
  }
}

function SessionIcon({ record, size = 20 }: { record: DbRecord; size?: number }) {
  const agentId = String(record.id)
  const statusSnap = useAgentStatus(agentId)
  const status = statusSnap?.state
  const busy = isAgentStateActive(status)
  const identity = resolveSessionMascot(agentId, sessionMascot(record))
  // For hero slots (e.g. 78px detail title icon), reserve outer space so mascot + orbital ring fit cleanly.
  const mascotSize = size >= 64 ? Math.round((size * 56) / 78) : size
  return <SidebarMascot size={mascotSize} agentId={agentId} identity={identity} status={status} busy={busy} animate={false} title="" />
}

function SessionTitle({ label }: { record: DbRecord; label: string }) {
  return <span className="sessions-title-label">{label}</span>
}

function MascotShapeCell({ value }: FsCellProps) {
  const key = String(value ?? '')
  return <span>{MASCOT_SHAPE_NAME[key] ?? key}</span>
}

function MascotColorCell({ value }: FsCellProps) {
  const key = String(value ?? '')
  return <span>{MASCOT_COLOR_NAME[key] ?? key}</span>
}

function MascotEyeCell({ value }: FsCellProps) {
  const n = Number(value)
  if (!Number.isFinite(n)) return <span>—</span>
  const name = MASCOT_EYE_NAME[Math.abs(Math.trunc(n)) % MASCOT_EYE_NAME.length]
  return <span>{name}</span>
}

function eventsFromContent(value: unknown): SessionEvent[] | null {
  if (Array.isArray(value)) return value as SessionEvent[]
  if (value && typeof value === 'object' && Array.isArray((value as { events?: unknown }).events)) {
    return (value as { events: SessionEvent[] }).events
  }
  return null
}

function nodesFromContent(value: unknown): ChatNode[] | null {
  const events = eventsFromContent(value)
  if (!events) return null
  return projectNodes(events)
}

function loadSessionNodes(agentId: string, signal?: AbortSignal) {
  return callApiResult(SESSION_CONTRACTS.detail, {
    params: { id: agentId },
    query: { turns: RECORD_CHAT_FETCH_TURNS },
    signal,
    fetchInit: { cache: 'no-store' },
  }).then((res) => (res.ok ? res.data : null))
}

function loadOlderSessionEvents(agentId: string, beforeSeq: number, signal?: AbortSignal) {
  return callApiResult(SESSION_CONTRACTS.events, {
    params: { id: agentId },
    query: { beforeSeq, turns: RECORD_CHAT_FETCH_TURNS },
    signal,
    fetchInit: { cache: 'no-store' },
  }).then((res) => (res.ok ? res.data : null))
}

function findEmbedScroller(el: HTMLElement | null): HTMLElement | null {
  if (!el) return null
  if (el.closest('.chat-split-body')) {
    return el.querySelector<HTMLElement>('.chat-stage')
  }
  return el.closest<HTMLElement>('.fsdb-right-body') ?? null
}

const NOOP_INSPECT = () => undefined
const EMPTY_LIVE_NODES: ChatNode[] = []
const EMPTY_LIVE_INBOX: InboxQueueItem[] = []

type SessionRecordLiveSlice = {
  agentId: string | null
  nodes: ChatNode[]
  inbox: InboxQueueItem[]
  goal: SessionListItem['goal']
  sessionItem: SessionListItem | null
  approvalMode: ApprovalMode
  error: string | undefined
  hasMoreOlder: boolean
  loadingOlder: boolean
}

function useSessionRecordLive(
  sessionView: SessionViewService | undefined,
  agentId: string,
): SessionRecordLiveSlice | null {
  const subscribe = useCallback(
    (fn: () => void) => (sessionView ? sessionView.subscribe(fn) : () => undefined),
    [sessionView],
  )
  const cachedRef = useRef<SessionRecordLiveSlice | null>(null)
  const getSnapshot = useCallback((): SessionRecordLiveSlice | null => {
    const state = sessionView?.get()
    if (!state) return null
    const isLive = state.agentId === agentId
    const nextAgentId = isLive ? state.agentId : null
    const nextNodes = isLive ? state.nodes : EMPTY_LIVE_NODES
    const nextInbox = isLive ? state.inbox : EMPTY_LIVE_INBOX
    const nextSessionItem = state.sessions?.find((item) => item.id === agentId) ?? null
    const nextGoal = nextSessionItem?.goal
    const nextApprovalMode: ApprovalMode = state.approvalMode ?? 'auto'
    const nextError = isLive ? state.error : undefined
    const nextHasMoreOlder = isLive ? Boolean(state.hasMoreOlder) : false
    const nextLoadingOlder = isLive ? Boolean(state.loadingOlder) : false
    const prev = cachedRef.current
    if (
      prev &&
      prev.agentId === nextAgentId &&
      prev.nodes === nextNodes &&
      prev.inbox === nextInbox &&
      prev.goal === nextGoal &&
      prev.sessionItem === nextSessionItem &&
      prev.approvalMode === nextApprovalMode &&
      prev.error === nextError &&
      prev.hasMoreOlder === nextHasMoreOlder &&
      prev.loadingOlder === nextLoadingOlder
    ) {
      return prev
    }
    const next: SessionRecordLiveSlice = {
      agentId: nextAgentId,
      nodes: nextNodes,
      inbox: nextInbox,
      goal: nextGoal,
      sessionItem: nextSessionItem,
      approvalMode: nextApprovalMode,
      error: nextError,
      hasMoreOlder: nextHasMoreOlder,
      loadingOlder: nextLoadingOlder,
    }
    cachedRef.current = next
    return next
  }, [agentId, sessionView])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

async function runQuietly(task: () => Promise<void>) {
  try {
    await task()
  } catch {
    /* ignore */
  }
}

async function postSessionRecordMessage(
  agentId: string,
  body: Record<string, unknown>,
  opts: {
    localId: string | null
    effectiveKind: InboxKind
    onClearLocalId: (id: string) => void
    onSetInbox: (inbox: InboxQueueItem[]) => void
    onSetPending: (pending: boolean) => void
    onSetError: (error: string) => void
    onSetEvents: (events: SessionEvent[]) => void
    onSetHasMoreOlder: (hasMore: boolean) => void
    onRefreshSessions: () => void
  },
) {
  try {
    const res = await callApiResult(SESSION_CONTRACTS.sendMessage, {
      params: { id: agentId },
      body,
      allowEmptyResponse: true,
    })
    if (opts.localId) {
      opts.onClearLocalId(opts.localId)
    }
    if (!res.ok) {
      const errMsg = (typeof res.body.error === 'string' && res.body.error) || tChat('sessions.sendFailed', { status: res.status })
      opts.onSetError(errMsg)
      if (opts.effectiveKind === 'wake') opts.onSetPending(false)
      throw new Error(errMsg)
    }
    const data = res.data as {
      error?: string
      text?: string
      agentState?: HostAgentStateSnapshot
      inbox?: InboxQueueItem[]
    }
    if (Array.isArray(data.inbox)) opts.onSetInbox(data.inbox)
    if (data.agentState) {
      applyHostAgentState(data.agentState)
      if (!isAgentStateActive(getAgentStatus(agentId)?.state)) {
        opts.onSetPending(false)
        void loadSessionNodes(agentId)
          .then((reloaded: { events?: unknown; hasMore?: unknown } | null) => {
            if (reloaded && Array.isArray(reloaded.events)) {
              opts.onSetEvents(reloaded.events as SessionEvent[])
            }
            if (reloaded && typeof reloaded.hasMore === 'boolean') {
              opts.onSetHasMoreOlder(reloaded.hasMore)
            }
          })
          .catch(() => undefined)
      }
    }
    if (typeof data.text === 'string' && (data.text.startsWith('模型调用失败：') || data.text.startsWith('Model call failed:'))) {
      opts.onSetError(data.text)
    }
    opts.onRefreshSessions()
  } catch (err) {
    if (opts.localId) {
      opts.onClearLocalId(opts.localId)
    }
    if (opts.effectiveKind === 'wake') opts.onSetPending(false)
    opts.onSetError(err instanceof Error ? err.message : String(err))
    throw err
  }
}

async function postFlushSessionInbox(
  agentId: string,
  onInbox: (inbox: InboxQueueItem[]) => void,
  onError: (msg: string) => void,
): Promise<boolean> {
  try {
    const res = await callApiResult(SESSION_CONTRACTS.flushInbox, {
      params: { id: agentId },
      allowEmptyResponse: true,
    })
    if (!res.ok) {
      onError((typeof res.body.error === 'string' && res.body.error) || tChat('sessions.flushInboxFailed', { status: res.status }))
      return false
    }
    const data = res.data as { flushed?: boolean; inbox?: InboxQueueItem[] }
    if (Array.isArray(data.inbox)) onInbox(data.inbox)
    return Boolean(data.flushed)
  } catch (err) {
    onError(err instanceof Error ? err.message : String(err))
    return false
  }
}

async function postDropSessionInboxItem(
  agentId: string,
  itemId: string,
  onInbox: (inbox: InboxQueueItem[]) => void,
  onRemoveLocal: (itemId: string) => void,
  onError: (msg: string) => void,
): Promise<boolean> {
  try {
    const res = await callApiResult(SESSION_CONTRACTS.dropInboxItem, {
      params: { id: agentId },
      body: { id: itemId },
      allowEmptyResponse: true,
    })
    if (!res.ok) {
      const errMsg = typeof res.body.error === 'string' ? res.body.error : ''
      if (res.status === 404 || errMsg === 'unknown inbox item') {
        if (Array.isArray(res.body.inbox)) onInbox(res.body.inbox as InboxQueueItem[])
        else onRemoveLocal(itemId)
        return false
      }
      onError(errMsg || tChat('sessions.dropInboxFailed', { status: res.status }))
      return false
    }
    const data = res.data as { inbox?: InboxQueueItem[] }
    if (Array.isArray(data.inbox)) onInbox(data.inbox)
    return true
  } catch (err) {
    onError(err instanceof Error ? err.message : String(err))
    return false
  }
}

function projectFromRaw(raw: unknown): SessionProjectMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  return normalizeSessionProjectMeta(raw as Omit<SessionProjectMeta, 'path'> & { path?: string })
}

function projectFromRecord(record: DbRecord): SessionProjectMeta | undefined {
  return projectFromRaw(record.project)
}

const EMPTY_SLOT_ENTRIES: readonly SlotEntry[] = []
const NOOP_UNSUBSCRIBE = () => {}

function useOptionalSlotEntries(slots: SlotsService | undefined, name: string): readonly SlotEntry[] {
  const subscribe = useCallback(
    (fn: () => void) => (slots ? slots.subscribe(name, SlotEvent.Entries, fn) : NOOP_UNSUBSCRIBE),
    [slots, name],
  )
  const getVersion = useCallback(() => (slots ? slots.getVersion(name) : -1), [slots, name])
  const version = useSyncExternalStore(subscribe, getVersion, getVersion)
  if (!slots || version < 0) return EMPTY_SLOT_ENTRIES
  return typeof slots.snapshot === 'function' ? slots.snapshot(name) : slots.list(name)
}

function SessionInlineTerminalHost({
  entries,
  paneId,
  agentId,
  focused,
  onBackToChat,
}: {
  entries: readonly SlotEntry[]
  paneId: string
  agentId: string
  focused: boolean
  onBackToChat: () => void
}) {
  if (entries.length === 0) return null
  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-testid={`session-record-terminal-${agentId}`}
    >
      {entries.map((entry) => {
        const extra = entry.props ? entry.props() : {}
        const InlineTerminalComp = entry.Component as unknown as ComponentType<Record<string, unknown>>
        return (
          <InlineTerminalComp
            key={`${entry.id}:${agentId}:${paneId}`}
            {...extra}
            paneId={paneId}
            agentId={agentId}
            active={true}
            focused={focused}
            onBackToChat={onBackToChat}
          />
        )
      })}
    </div>
  )
}

export function SessionRecordChat({
  record,
  value,
  readOnly,
  sessionView,
  snapshot,
  slots,
  focused = true,
}: FsContentProps & {
  sessionView?: SessionViewService
  snapshot?: SessionSnapshotBus
  slots?: SlotsService
  focused?: boolean
}) {
  const t = useT(CHAT_I18N_NS)
  const agentId = String(record.id)
  const navigate = useNavigate()
  const paneRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const composerWrapRef = useRef<HTMLDivElement>(null)
  const cordisSlots = useCordisService<SlotsService>('slots')
  const resolvedSlots = slots ?? cordisSlots
  const getInlineTerminalSnapshot = useCallback(() => getChatInlineTerminal(agentId), [agentId])
  const inlineTerminal = useSyncExternalStore(
    subscribeChatInlineTerminals,
    getInlineTerminalSnapshot,
    getInlineTerminalSnapshot,
  )
  const inlineTerminalEntries = useOptionalSlotEntries(resolvedSlots, 'chat-inline-terminal')
  const handleBackToChat = useCallback(() => {
    closeChatInlineTerminal(agentId)
  }, [agentId])
  const renderSlot = useCallback(
    (name: string, options?: { kind?: SlotKind }) =>
      resolvedSlots ? <SlotOutlet slots={resolvedSlots} name={name} kind={options?.kind} /> : null,
    [resolvedSlots],
  )
  const embedScrollStore = useMemo(() => createChatScrollBottomStore(), [])
  const live = useSessionRecordLive(sessionView, agentId)
  const [localProject, setLocalProject] = useState<SessionProjectMeta | null | undefined>(undefined)
  const recordProject = useMemo(() => projectFromRecord(record), [record])
  const fallbackProjectRef = useRef<(Omit<SessionProjectMeta, 'path'> & { path?: string }) | undefined>(undefined)
  fallbackProjectRef.current = live?.sessionItem?.project ?? recordProject

  const [localThread, setLocalThread] = useState<{ events: SessionEvent[]; nodes: ChatNode[] }>(() => {
    const initialEvents = eventsFromContent(value) ?? []
    return { events: initialEvents, nodes: projectNodes(initialEvents) }
  })
  const setEvents = useCallback(
    (updater: SessionEvent[] | ((prev: SessionEvent[]) => SessionEvent[])) => {
      setLocalThread((prev) => {
        const nextEvents = typeof updater === 'function' ? updater(prev.events) : updater
        if (nextEvents === prev.events) return prev
        return {
          events: nextEvents,
          nodes: reuseStableNodes(prev.nodes, projectNodes(nextEvents)),
        }
      })
    },
    [],
  )
  const events = localThread.events
  const nodes = localThread.nodes
  const [localPending, setLocalPending] = useState(false)
  const [localInbox, setLocalInbox] = useState<InboxQueueItem[]>([])
  const [localError, setLocalError] = useState<string | undefined>(undefined)
  const [localHasMoreOlder, setLocalHasMoreOlder] = useState(false)
  const [localLoadingOlder, setLocalLoadingOlder] = useState(false)

  const agentStatus = useAgentStatus(agentId)
  const storeActive = isAgentStateActive(agentStatus?.state)
  const shown = live?.agentId === agentId ? live.nodes : nodes
  const isLiveSession = live?.agentId === agentId
  const pending = isLiveSession ? storeActive : localPending || storeActive
  const inbox = isLiveSession ? (live?.inbox ?? []) : localInbox
  const goal = live?.goal
  const shownError = isLiveSession ? live?.error : localError
  const hasMoreServer = isLiveSession ? Boolean(live?.hasMoreOlder) : localHasMoreOlder
  const loadingOlder = isLiveSession ? Boolean(live?.loadingOlder) : localLoadingOlder

  const totalTurns = useMemo(() => groupNodesIntoTurns(shown).length, [shown])
  const [revealStart, setRevealStart] = useState(() => Math.max(0, totalTurns - RECORD_CHAT_INITIAL_TURNS))
  const [prevTotalTurns, setPrevTotalTurns] = useState(totalTurns)
  const stickToBottomRef = useRef(true)
  const awayFromBottomRef = useRef(false)
  const scrollingToBottomRef = useRef(false)
  const scrollToBottomTimerRef = useRef<number | null>(null)
  const initialScrolledRef = useRef(false)
  const adjustingScrollRef = useRef(false)
  const lastScrollTopRef = useRef(0)
  const prependRef = useRef<{ top: number; height: number } | null>(null)
  const prefetchLockRef = useRef(false)
  const composerInputGuardRef = useRef<{ scrollTop: number; until: number } | null>(null)

  const clearScrollToBottomGuard = useCallback(() => {
    scrollingToBottomRef.current = false
    if (scrollToBottomTimerRef.current != null) {
      window.clearTimeout(scrollToBottomTimerRef.current)
      scrollToBottomTimerRef.current = null
    }
  }, [])

  const updateAwayFromBottom = useCallback(
    (next: boolean) => {
      if (awayFromBottomRef.current === next) return
      awayFromBottomRef.current = next
      embedScrollStore.setAway(next)
    },
    [embedScrollStore],
  )

  const syncAwayFromBottom = useCallback(
    (distanceFromBottom: number, scrollingUp = false) => {
      if (scrollingToBottomRef.current) {
        if (scrollingUp || distanceFromBottom <= CHAT_SCROLL_BOTTOM_HIDE_PX) {
          clearScrollToBottomGuard()
        } else {
          return
        }
      }
      const next = nextAwayFromBottom({
        away: awayFromBottomRef.current,
        distanceFromBottom,
      })
      updateAwayFromBottom(next)
    },
    [clearScrollToBottomGuard, updateAwayFromBottom],
  )

  const scrollToBottom = useCallback(() => {
    const scroller = findEmbedScroller(paneRef.current)
    if (!scroller) return
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth'
    composerInputGuardRef.current = null
    stickToBottomRef.current = true
    clearScrollToBottomGuard()
    if (behavior === 'smooth') {
      scrollingToBottomRef.current = true
      scrollToBottomTimerRef.current = window.setTimeout(() => {
        scrollingToBottomRef.current = false
        scrollToBottomTimerRef.current = null
        const el = findEmbedScroller(paneRef.current)
        if (el) {
          updateAwayFromBottom(
            nextAwayFromBottom({
              away: awayFromBottomRef.current,
              distanceFromBottom: distanceFromChatBottom(el),
            }),
          )
        }
      }, 1200)
    }
    updateAwayFromBottom(false)
    scrollElementToBottom(scroller, behavior)
  }, [clearScrollToBottomGuard, updateAwayFromBottom])

  useEffect(
    () => embedScrollStore.registerScrollToBottom(scrollToBottom),
    [embedScrollStore, scrollToBottom],
  )

  useEffect(() => () => clearScrollToBottomGuard(), [clearScrollToBottomGuard])

  const setScrollerTop = useCallback((scroller: HTMLElement, nextTop: number) => {
    adjustingScrollRef.current = true
    try {
      scroller.scrollTop = nextTop
      lastScrollTopRef.current = scroller.scrollTop
    } finally {
      adjustingScrollRef.current = false
    }
  }, [])

  // 当会话首次拉到数据时，窗口锚定到最后 RECORD_CHAT_INITIAL_TURNS 回合
  if (prevTotalTurns !== totalTurns) {
    if (prevTotalTurns === 0 && totalTurns > 0) {
      const targetStart = Math.max(0, totalTurns - RECORD_CHAT_INITIAL_TURNS)
      if (revealStart !== targetStart) setRevealStart(targetStart)
    }
    setPrevTotalTurns(totalTurns)
  }

  const mountedNodes = useMemo(() => sliceTurnsFrom(shown, revealStart), [shown, revealStart])
  const hasOlderHidden = revealStart > 0
  const canLoadOlder = hasOlderHidden || hasMoreServer

  const pendingRef = useRef(pending)
  const inboxRef = useRef(inbox)
  const goalRef = useRef(goal)
  const eventsRef = useRef(events)
  const revealStartRef = useRef(revealStart)
  const hasMoreServerRef = useRef(hasMoreServer)
  const loadingOlderRef = useRef(loadingOlder)
  const isLiveSessionRef = useRef(isLiveSession)
  useLayoutEffect(() => {
    pendingRef.current = pending
    inboxRef.current = inbox
    goalRef.current = goal
    eventsRef.current = events
    revealStartRef.current = revealStart
    hasMoreServerRef.current = hasMoreServer
    loadingOlderRef.current = loadingOlder
    isLiveSessionRef.current = isLiveSession
  })

  const prevAgentIdRef = useRef(agentId)

  useEffect(() => {
    const switched = prevAgentIdRef.current !== agentId
    prevAgentIdRef.current = agentId
    const seededEvents = eventsFromContent(value)
    const seeded = nodesFromContent(value)
    if (switched) {
      const nextEvents = seededEvents ?? []
      const nextTurns = groupNodesIntoTurns(projectNodes(nextEvents)).length
      setEvents(nextEvents)
      setRevealStart(Math.max(0, nextTurns - RECORD_CHAT_INITIAL_TURNS))
      setLocalInbox([])
      setLocalPending(false)
      setLocalError(undefined)
      setLocalHasMoreOlder(false)
      setLocalLoadingOlder(false)
      setLocalProject(undefined)
      stickToBottomRef.current = true
      composerInputGuardRef.current = null
      clearScrollToBottomGuard()
      updateAwayFromBottom(false)
      embedScrollStore.setUnread(false)
      initialScrolledRef.current = false
      prependRef.current = null
      setPrevTotalTurns(nextTurns)
    } else if (seeded?.length && seededEvents) {
      setEvents((prev) => (prev.length === 0 ? seededEvents : prev))
    }
    const ac = new AbortController()
    const apply = (
      body: {
        events?: unknown
        agentState?: HostAgentStateSnapshot
        hasMore?: unknown
        project?: unknown
      } | null,
    ) => {
      if (!body) return
      if (Array.isArray(body.events)) {
        setEvents(body.events as SessionEvent[])
      }
      if (body.agentState) {
        applyHostAgentState(body.agentState)
        setLocalPending(isAgentStateActive(getAgentStatus(agentId)?.state))
      }
      if (typeof body.hasMore === 'boolean') {
        setLocalHasMoreOlder(body.hasMore)
      }
      const nextProject = projectFromRaw(body.project)
      if (nextProject) {
        setLocalProject((prev) =>
          preserveWorktreeStatus(prev ?? fallbackProjectRef.current, nextProject) ?? nextProject,
        )
      }
    }
    void loadSessionNodes(agentId, ac.signal)
      .then((body) => {
        const parsed = body as { events?: unknown; agentState?: HostAgentStateSnapshot; hasMore?: unknown } | null
        apply(parsed)
        if (parsed?.agentState && isAgentStateActive(parsed.agentState.state)) {
          void callApi(SESSION_CONTRACTS.getInbox, {
            params: { id: agentId },
            signal: ac.signal,
            dedupe: { dedupeHoldMs: 800 },
          })
            .then((data) => {
              if (data && Array.isArray(data.inbox)) setLocalInbox(data.inbox as InboxQueueItem[])
            })
            .catch(() => undefined)
        }
      })
      .catch(() => undefined)
    const onRefresh = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string }>).detail
      if (detail?.id && detail.id !== agentId) return
      void loadSessionNodes(agentId, ac.signal)
        .then((body) =>
          apply(body as { events?: unknown; agentState?: HostAgentStateSnapshot; hasMore?: unknown } | null),
        )
        .catch(() => undefined)
    }
    const offRefresh = onAppEvent('fsdb:detail-refresh', (_detail, event) => onRefresh(event))
    return () => {
      ac.abort()
      offRefresh()
    }
  }, [agentId, value, clearScrollToBottomGuard, embedScrollStore, updateAwayFromBottom])

  useEffect(() => {
    if (!snapshot?.onMessage) return
    let pendingEvents: SessionEvent[] = []
    let frameId: number | ReturnType<typeof setTimeout> | null = null
    const cancelFrame = () => {
      if (frameId == null) return
      if (typeof cancelAnimationFrame === 'function' && typeof frameId === 'number') {
        cancelAnimationFrame(frameId)
      } else {
        clearTimeout(frameId)
      }
      frameId = null
    }
    const flushEvents = () => {
      cancelFrame()
      if (!pendingEvents.length) return
      const batch = pendingEvents
      pendingEvents = []
      setEvents((prev) => {
        let next = prev
        for (const ev of batch) next = applySessionEvent(next, ev)
        return next
      })
    }
    const offSub = snapshot.subscribeAgent?.(agentId)
    const offSession = snapshot.onMessage('session', (payload) => {
      const detail = payload as { agentId?: string; event?: SessionEvent } | undefined
      if (!detail || detail.agentId !== agentId || !detail.event) return
      const ev = detail.event
      if (ev.type === 'turn/start') setLocalPending(true)
      if (ev.type === 'turn/end') setLocalPending(false)
      if (awayFromBottomRef.current && (ev.type === 'assistant/chunk' || ev.type === 'assistant/message' || ev.type === 'turn/end')) {
        embedScrollStore.setUnread(true)
      }
      pendingEvents.push(ev)
      const isStreamEvent = ev.type === 'assistant/chunk' || (ev.type === 'tool/call' && ev.partial)
      if (!isStreamEvent) {
        flushEvents()
        return
      }
      if (frameId == null) {
        frameId =
          typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame(flushEvents)
            : setTimeout(flushEvents, 0)
      }
    })
    const offAgentState = snapshot.onMessage('agent/state', (payload) => {
      const detail = payload as HostAgentStateSnapshot | undefined
      if (!detail || detail.agentId !== agentId) return
      if (applyHostAgentState(detail)) {
        setLocalPending(isAgentStateActive(getAgentStatus(agentId)?.state))
      }
    })
    const offInbox = snapshot.onMessage('inbox', (payload) => {
      const detail = payload as { agentId?: string; inbox?: InboxQueueItem[] } | undefined
      if (!detail || detail.agentId !== agentId || !Array.isArray(detail.inbox)) return
      setLocalInbox(detail.inbox)
    })
    return () => {
      cancelFrame()
      pendingEvents = []
      offSub?.()
      offSession()
      offAgentState()
      offInbox()
    }
  }, [agentId, setEvents, snapshot])

  const loadMoreOlder = useCallback(async () => {
    const scroller = findEmbedScroller(paneRef.current)
    const capturePrepend = () => {
      if (scroller) {
        prependRef.current = { top: scroller.scrollTop, height: scroller.scrollHeight }
      }
    }
    if (revealStartRef.current > 0) {
      stickToBottomRef.current = false
      capturePrepend()
      setRevealStart((cur) => Math.max(0, cur - RECORD_CHAT_REVEAL_BATCH))
      return
    }
    if (!hasMoreServerRef.current || loadingOlderRef.current || prefetchLockRef.current) return
    stickToBottomRef.current = false
    prefetchLockRef.current = true
    capturePrepend()
    await runWithFinally(
      () =>
        runQuietly(async () => {
          if (isLiveSessionRef.current && sessionView) {
            const beforeCount = groupNodesIntoTurns(sessionView.get().nodes).length
            const loaded = await sessionView.loadOlder()
            if (loaded) {
              const afterCount = groupNodesIntoTurns(sessionView.get().nodes).length
              const addedTurns = Math.max(0, afterCount - beforeCount)
              // 新增的历史回合全量展开到当前顶部（已在本地按 RECORD_CHAT_FETCH_TURNS 分页）
              if (addedTurns > 0) setRevealStart(0)
            }
            return
          }
          const firstSeq = eventsRef.current.find((item) => item.seq >= 0)?.seq
          if (firstSeq == null) {
            setLocalHasMoreOlder(false)
            return
          }
          setLocalLoadingOlder(true)
          const body = (await loadOlderSessionEvents(agentId, firstSeq)) as {
            events?: SessionEvent[]
            hasMore?: boolean
          } | null
          const older = Array.isArray(body?.events) ? body.events : []
          if (!older.length) {
            setLocalHasMoreOlder(false)
            return
          }
          setEvents((prev) => {
            const seen = new Set(prev.map((item) => item.seq))
            const merged = [...older.filter((item) => !seen.has(item.seq)), ...prev]
            return merged.sort((a, b) => a.seq - b.seq)
          })
          setLocalHasMoreOlder(Boolean(body?.hasMore))
        }),
      () => {
        setLocalLoadingOlder(false)
        prefetchLockRef.current = false
      },
    )
  }, [agentId, sessionView, setEvents])

  const loadMoreOlderRef = useRef(loadMoreOlder)
  useLayoutEffect(() => {
    loadMoreOlderRef.current = loadMoreOlder
  }, [loadMoreOlder])

  // 监听外层滚动容器：上滑松开自动下滚，滑回底部重新跟随；滚近消息顶部时懒加载更早回合；
  // 同时防止在底部 sticky 输入框内聚焦/打字/IME 时被浏览器原生 caret scroll 意外把消息区往下拽。
  useEffect(() => {
    const paneEl = paneRef.current
    const scroller = findEmbedScroller(paneEl)
    if (!paneEl || !scroller) return
    lastScrollTopRef.current = scroller.scrollTop
    const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
    const clearComposerInputGuard = () => {
      composerInputGuardRef.current = null
    }
    const armComposerInputGuard = (event: Event) => {
      const wrap = composerWrapRef.current
      const target = event.target
      if (!wrap || !(target instanceof Node) || !wrap.contains(target)) return
      const dist = distanceFromChatBottom(scroller)
      if (stickToBottomRef.current && dist <= CHAT_PIN_BOTTOM_PX) return
      const now = nowMs()
      const existing = composerInputGuardRef.current
      if (existing && now <= existing.until) {
        existing.until = now + 250
      } else {
        composerInputGuardRef.current = { scrollTop: scroller.scrollTop, until: now + 250 }
      }
    }
    const onScroll = () => {
      const top = scroller.scrollTop
      if (adjustingScrollRef.current) {
        lastScrollTopRef.current = top
        syncAwayFromBottom(distanceFromChatBottom(scroller))
        return
      }
      const guard = composerInputGuardRef.current
      if (guard) {
        if (nowMs() > guard.until) {
          composerInputGuardRef.current = null
        } else if (top > guard.scrollTop + 0.5) {
          // 拦截由输入框打字/聚焦引起的非用户滚动下跳，恢复打字前阅读位置且不重新贴底
          setScrollerTop(scroller, guard.scrollTop)
          syncAwayFromBottom(distanceFromChatBottom(scroller))
          return
        }
      }
      const prevTop = lastScrollTopRef.current
      const scrollingUp = top < prevTop - 0.5
      const scrollingDown = top > prevTop + 0.5
      lastScrollTopRef.current = top
      const dist = distanceFromChatBottom(scroller)
      if (scrollingUp) {
        clearScrollToBottomGuard()
        stickToBottomRef.current = false
      } else if (scrollingDown && dist <= CHAT_PIN_BOTTOM_PX) {
        stickToBottomRef.current = true
      }
      syncAwayFromBottom(dist, scrollingUp)
      if (
        scrollingUp &&
        initialScrolledRef.current &&
        (revealStartRef.current > 0 || (hasMoreServerRef.current && !loadingOlderRef.current))
      ) {
        const stageEl = stageRef.current
        if (stageEl) {
          const nearTop =
            stageEl === scroller
              ? scroller.scrollTop <= EMBED_PREFETCH_TOP_PX
              : stageEl.getBoundingClientRect().top >= scroller.getBoundingClientRect().top - EMBED_PREFETCH_TOP_PX
          if (nearTop) void loadMoreOlderRef.current()
        }
      }
    }
    const onWheel = (event: WheelEvent) => {
      clearComposerInputGuard()
      // 滚轮先于 scroll；必须立刻松钉，否则 ResizeObserver / 贴底 layout 会把位移拽回去。
      if (event.deltaY < 0) {
        clearScrollToBottomGuard()
        stickToBottomRef.current = false
      } else if (event.deltaY > 0 && distanceFromChatBottom(scroller) <= CHAT_PIN_BOTTOM_PX) {
        stickToBottomRef.current = true
      }
    }
    const onScrollerPointerDown = (event: PointerEvent) => {
      const wrap = composerWrapRef.current
      const target = event.target
      if (wrap && target instanceof Node && wrap.contains(target)) return
      clearComposerInputGuard()
    }
    let lastTouchY: number | null = null
    const onTouchStart = (event: TouchEvent) => {
      clearComposerInputGuard()
      lastTouchY = event.touches[0]?.clientY ?? null
    }
    const onTouchMove = (event: TouchEvent) => {
      clearComposerInputGuard()
      const nextY = event.touches[0]?.clientY
      if (nextY == null) return
      if (lastTouchY != null && nextY > lastTouchY + 0.5) {
        clearScrollToBottomGuard()
        stickToBottomRef.current = false
      }
      lastTouchY = nextY
    }
    const onTouchEnd = () => {
      lastTouchY = null
    }
    syncAwayFromBottom(distanceFromChatBottom(scroller))
    const inputGuardEvents = [
      'focusin',
      'keydown',
      'beforeinput',
      'input',
      'compositionstart',
      'compositionupdate',
      'compositionend',
    ] as const
    for (const type of inputGuardEvents) {
      paneEl.addEventListener(type, armComposerInputGuard, true)
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    scroller.addEventListener('wheel', onWheel, { passive: true })
    scroller.addEventListener('pointerdown', onScrollerPointerDown, { passive: true })
    scroller.addEventListener('touchstart', onTouchStart, { passive: true })
    scroller.addEventListener('touchmove', onTouchMove, { passive: true })
    scroller.addEventListener('touchend', onTouchEnd, { passive: true })
    scroller.addEventListener('touchcancel', onTouchEnd, { passive: true })
    return () => {
      clearComposerInputGuard()
      for (const type of inputGuardEvents) {
        paneEl.removeEventListener(type, armComposerInputGuard, true)
      }
      scroller.removeEventListener('scroll', onScroll)
      scroller.removeEventListener('wheel', onWheel)
      scroller.removeEventListener('pointerdown', onScrollerPointerDown)
      scroller.removeEventListener('touchstart', onTouchStart)
      scroller.removeEventListener('touchmove', onTouchMove)
      scroller.removeEventListener('touchend', onTouchEnd)
      scroller.removeEventListener('touchcancel', onTouchEnd)
    }
  }, [agentId, clearScrollToBottomGuard, setScrollerTop, syncAwayFromBottom])

  // 上滑加载更早消息后补偿高度，保持当前阅读位置不跳动；否则处于贴底态时自动下滚到最新消息
  useLayoutEffect(() => {
    const scroller = findEmbedScroller(paneRef.current)
    if (!scroller) return
    if (prependRef.current) {
      const { top, height } = prependRef.current
      prependRef.current = null
      const delta = scroller.scrollHeight - height
      if (delta > 0) setScrollerTop(scroller, top + delta)
      return
    }
    if (mountedNodes.length > 0 && (stickToBottomRef.current || !initialScrolledRef.current)) {
      setScrollerTop(scroller, scroller.scrollHeight)
      initialScrolledRef.current = true
    }
  }, [mountedNodes, agentId, setScrollerTop])

  // 懒加载 ChatNodeList 挂上后或流式回复撑高容器时，在贴底态下持续自动下滚
  useEffect(() => {
    const stageEl = stageRef.current
    const scroller = findEmbedScroller(paneRef.current)
    if (!stageEl || !scroller || typeof ResizeObserver === 'undefined') return
    let deferredByResize = false
    const syncBottom = () => {
      if (prependRef.current) return
      if (stageEl.closest('.is-resizing, .is-split-resizing')) {
        deferredByResize = true
        return
      }
      if (stickToBottomRef.current) {
        setScrollerTop(scroller, scroller.scrollHeight)
      }
    }
    const observed = new Set<Element>()
    const ro = new ResizeObserver(syncBottom)
    const observeChildren = () => {
      if (stageEl !== scroller) return
      const next = new Set<Element>(Array.from(stageEl.children))
      for (const el of observed) {
        if (!next.has(el)) {
          ro.unobserve(el)
          observed.delete(el)
        }
      }
      for (const el of next) {
        if (!observed.has(el)) {
          ro.observe(el)
          observed.add(el)
        }
      }
    }
    ro.observe(stageEl)
    observeChildren()
    const mo =
      stageEl === scroller && typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            observeChildren()
            syncBottom()
          })
        : null
    mo?.observe(stageEl, { childList: true })
    const onResizeEnd = () => {
      if (!deferredByResize) return
      deferredByResize = false
      syncBottom()
    }
    window.addEventListener('biu:split-resize-end', onResizeEnd)
    return () => {
      mo?.disconnect()
      ro.disconnect()
      window.removeEventListener('biu:split-resize-end', onResizeEnd)
    }
  }, [agentId, setScrollerTop])

  const sendToSession = useCallback(
    async (
      text: string,
      kind: InboxKind = 'wake',
      extraTools: string[] = [],
      images: Array<{ name: string; mime: string; url: string }> = [],
    ) => {
      composerInputGuardRef.current = null
      stickToBottomRef.current = true
      const scroller = findEmbedScroller(paneRef.current)
      if (scroller) setScrollerTop(scroller, scroller.scrollHeight)
      if (sessionView && sessionView.get().agentId === agentId) {
        await sessionView.send(text, kind, extraTools, images)
        return
      }
      const content = text.trim()
      const pics = images
        .filter((item) => item?.url && /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i.test(item.url))
        .slice(0, 6)
      if (!content && !pics.length) return
      const tools = [...new Set(extraTools.map((name) => name.trim()).filter(Boolean))]
      const busy = pendingRef.current
      const hasWake = inboxRef.current.some((item) => item.kind === 'wake')
      const effectiveKind: InboxKind =
        kind === 'steer'
          ? busy
            ? 'steer'
            : 'wake'
          : kind === 'inject' || (kind === 'wake' && busy && hasWake)
            ? 'inject'
            : 'wake'
      const imagePayload = pics.length ? { images: pics } : {}
      const imageFallback = tChat('composer.imagePlaceholder')
      const body: Record<string, unknown> =
        effectiveKind !== 'wake'
          ? {
              text: content || imageFallback,
              kind: effectiveKind,
              ...(tools.length ? { extraTools: tools } : {}),
              ...imagePayload,
            }
          : {
              text: content || imageFallback,
              wait: false,
              ...(tools.length ? { extraTools: tools } : {}),
              ...imagePayload,
            }

      const localId = busy ? `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}` : null
      if (localId) {
        setLocalInbox((prev) => [...prev, { id: localId, kind: effectiveKind, text: content || imageFallback }])
      }
      if (effectiveKind === 'wake') {
        setLocalPending(true)
        setLocalError(undefined)
        if (!busy) {
          setEvents((prev) =>
            applySessionEvent(prev, {
              type: 'user/message',
              text: content || imageFallback,
              kind: 'wake',
              seq: -Date.now(),
              ts: Date.now(),
              ...(pics.length ? { images: pics } : {}),
            }),
          )
        }
      }
      await postSessionRecordMessage(agentId, body, {
        localId,
        effectiveKind,
        onClearLocalId: (id) => setLocalInbox((prev) => prev.filter((item) => item.id !== id)),
        onSetInbox: setLocalInbox,
        onSetPending: setLocalPending,
        onSetError: setLocalError,
        onSetEvents: setEvents,
        onSetHasMoreOlder: setLocalHasMoreOlder,
        onRefreshSessions: () => {
          void sessionView?.refreshSessions?.({ refresh: true })
        },
      })
    },
    [agentId, sessionView, setEvents, setScrollerTop],
  )

  const controlGoalForSession = useCallback(
    async (action: 'pause' | 'resume' | 'clear') => {
      if (sessionView && sessionView.get().agentId === agentId) {
        await sessionView.controlGoal(action)
        return
      }
      const res = await callApiResult(SESSION_CONTRACTS.controlGoal, {
        params: { id: agentId },
        body: { action },
        allowEmptyResponse: true,
      })
      if (!res.ok) {
        const errMsg = typeof res.body.error === 'string' && res.body.error ? res.body.error : tChat('sessions.goalActionFailed', { action })
        setLocalError(errMsg)
        return
      }
      setLocalPending(action === 'resume')
      setLocalError(undefined)
      void sessionView?.refreshSessions?.({ refresh: true })
    },
    [agentId, sessionView],
  )

  const cancelSession = useCallback(async () => {
    if (sessionView && sessionView.get().agentId === agentId) {
      await sessionView.cancel()
      return
    }
    const aborting = callApiResult(SESSION_CONTRACTS.cancel, {
      params: { id: agentId },
      allowEmptyResponse: true,
    }).catch(() => undefined)
    if (goalRef.current?.status === 'pursuing') void controlGoalForSession('pause')
    await aborting
    setLocalPending(false)
  }, [controlGoalForSession, agentId, sessionView])

  const flushSessionInbox = useCallback(async () => {
    if (sessionView && sessionView.get().agentId === agentId) {
      return sessionView.flushInbox()
    }
    if (!inboxRef.current.some((item) => item.kind === 'wake')) return false
    setLocalPending(true)
    return postFlushSessionInbox(agentId, setLocalInbox, setLocalError)
  }, [agentId, sessionView])

  const dropSessionInboxItem = useCallback(
    async (itemId: string) => {
      if (sessionView && sessionView.get().agentId === agentId) {
        return sessionView.dropInboxItem(itemId)
      }
      if (!itemId) return false
      if (itemId.startsWith('local-')) {
        setLocalInbox((prev) => prev.filter((item) => item.id !== itemId))
        return true
      }
      return postDropSessionInboxItem(
        agentId,
        itemId,
        setLocalInbox,
        (id) => setLocalInbox((prev) => prev.filter((item) => item.id !== id)),
        setLocalError,
      )
    },
    [agentId, sessionView],
  )

  const handleTargetProjectChange = useCallback(
    (nextProject: SessionProjectMeta | undefined) => {
      setLocalProject(nextProject ?? null)
      if (sessionView?.get().agentId === agentId) {
        sessionView.setProjectMeta?.(nextProject)
      }
      void sessionView?.refreshSessions?.({ refresh: true })
    },
    [agentId, sessionView],
  )

  const activeSession = useMemo<SessionListItem | null>(() => {
    const resolvedProject =
      localProject === null ? undefined : (localProject ?? live?.sessionItem?.project ?? recordProject)
    if (live?.sessionItem) {
      if (resolvedProject === live.sessionItem.project) return live.sessionItem
      return {
        ...live.sessionItem,
        ...(resolvedProject ? { project: resolvedProject } : { project: undefined }),
      }
    }
    const runtime = record.runtime === 'acp' ? 'acp' : undefined
    const acp =
      record.acp && typeof record.acp === 'object' ? (record.acp as SessionListItem['acp']) : undefined
    const title = typeof record.title === 'string' ? record.title : ''
    if (!runtime && !acp && !title && !resolvedProject) return null
    return {
      id: agentId,
      title,
      eventCount: 0,
      updatedAt: 0,
      ...(resolvedProject ? { project: resolvedProject } : {}),
      ...(runtime ? { runtime } : {}),
      ...(acp ? { acp } : {}),
    }
  }, [agentId, live?.sessionItem, localProject, record.acp, record.runtime, record.title, recordProject])

  const composerTarget = useMemo<ChatComposerTarget>(
    () => ({
      agentId,
      pending,
      inbox,
      goal,
      send: sendToSession,
      cancel: cancelSession,
      flushInbox: flushSessionInbox,
      dropInboxItem: dropSessionInboxItem,
      controlGoal: controlGoalForSession,
      ensureSession: async () => agentId,
    }),
    [agentId, cancelSession, controlGoalForSession, dropSessionInboxItem, flushSessionInbox, goal, inbox, pending, sendToSession],
  )

  const onFork = useCallback(async (upToSeq?: number) => {
    const res = await callApiResult(SESSION_CONTRACTS.fork, {
      params: { id: agentId },
      ...(upToSeq != null ? { body: { upToSeq } } : {}),
    })
    const id = res.ok ? String(res.data.id ?? '').trim() : ''
    if (!res.ok || !id) return
    emitAppEvent('fsdb:change')
    navigate(`/agents/${id}`)
  }, [agentId, navigate])

  if (inlineTerminal?.active && inlineTerminalEntries.length > 0) {
    return (
      <SessionInlineTerminalHost
        entries={inlineTerminalEntries}
        paneId={inlineTerminal.paneId}
        agentId={inlineTerminal.agentId}
        focused={focused}
        onBackToChat={handleBackToChat}
      />
    )
  }

  return (
    <ChatPane
      embed
      paneRef={paneRef}
      thread={
        <ChatStage variant="embed" stageRef={stageRef}>
          {canLoadOlder ? (
            <div className="mb-3 flex justify-center">
              <button
                type="button"
                disabled={loadingOlder}
                data-testid="session-record-load-older"
                className="cursor-pointer rounded-full border-0 bg-(--biu-color-bg-subtle) px-3 py-1 text-[12px] text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text) disabled:opacity-50"
                onClick={() => void loadMoreOlder()}
              >
                {loadingOlder ? t('sessions.loadingOlder') : t('sessions.loadOlder')}
              </button>
            </div>
          ) : null}
          <Suspense fallback={null}>
            <ChatNodeList
              nodes={mountedNodes}
              agentId={agentId}
              runtime={activeSession?.runtime}
              newestFirst={false}
              onInspect={NOOP_INSPECT}
              onFork={onFork}
            />
          </Suspense>
        </ChatStage>
      }
      footer={
        !readOnly ? (
          <div ref={composerWrapRef} className="chat-pane-embed-composer" data-testid="session-record-composer">
            <ChatDockStack>
              {shownError ? (
                <div className="scfg-error !mb-2" role="alert">
                  {shownError}
                </div>
              ) : null}
              <ApprovalsRail
                embed
                targetAgentId={agentId}
                targetSession={activeSession}
                onTargetProjectChange={handleTargetProjectChange}
                scrollStore={embedScrollStore}
                sessionView={sessionView}
                renderSlot={renderSlot}
              />
              <Suspense fallback={null}>
                <EmbeddedChatComposer
                  embed
                  target={composerTarget}
                  sessionView={sessionView}
                  activeSession={activeSession}
                  approvalMode={live?.approvalMode ?? 'auto'}
                />
              </Suspense>
            </ChatDockStack>
          </div>
        ) : undefined
      }
    />
  )
}

export function SessionRecordTrajectory({
  record,
  active,
  snapshot,
}: FsDetailTabProps & { snapshot?: SessionSnapshotBus }) {
  const agentId = String(record.id ?? '').trim()
  if (!active || !agentId) return null
  return (
    <div
      className="sessions-traj-panel"
      data-testid="session-record-trajectory"
      data-agent-id={agentId}
    >
      <Suspense fallback={null}>
        <ScopedTrajectoryView targetAgentId={agentId} snapshot={snapshot} />
      </Suspense>
    </div>
  )
}

export function sessionsChrome(opts?: { snapshot?: SessionSnapshotBus }): CollectionChrome {
  const snapshot = opts?.snapshot
  const TrajectoryTabPanel = snapshot
    ? function BoundSessionRecordTrajectory(props: FsDetailTabProps) {
        return <SessionRecordTrajectory {...props} snapshot={snapshot} />
      }
    : SessionRecordTrajectory
  return {
    Title: SessionTitle,
    Icon: SessionIcon,
    Content: SessionRecordChat,
    cells: {
      mascotShape: MascotShapeCell,
      mascotColor: MascotColorCell,
      mascotEye: MascotEyeCell,
    },
    detailTabs: [
      {
        id: 'trajectory',
        label: () => tChat('traj.tabLabel'),
        Icon: TimelineGanttIcon,
        when: (record) => Boolean(String(record.id ?? '').trim()),
        kind: 'custom',
        Panel: TrajectoryTabPanel,
      },
    ],
  }
}

if (typeof document !== 'undefined') {
  const id = 'biu-sessions-chrome-style'
  if (!document.getElementById(id)) {
    const style = document.createElement('style')
    style.id = id
    style.textContent = `
.sessions-title-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:var(--biu-font-weight-medium)}
.sessions-traj-panel{display:flex;flex-direction:column;width:100%;min-height:420px;height:clamp(460px,65vh,820px);border:var(--biu-stroke-width) solid var(--biu-color-border);border-radius:var(--biu-radius-lg);overflow:hidden;container-type:inline-size;container-name:sessions-traj}
`
    document.head.appendChild(style)
  }
}
