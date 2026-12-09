import { callApiResult } from '@biu/web-client/typed-api'
import { SESSION_CONTRACTS } from '@biu/types/api-contracts'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { runWithFinally } from '@biu/web-client/async-utils'
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useNavigate } from 'react-router-dom'
import { ChatPane, ChatStage } from '@biu/biu-ui/chat-pane'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { MASCOT_COLOR_NAME, MASCOT_EYE_NAME, MASCOT_SHAPE_NAME } from '@biu/types/session'
import type { CollectionChrome, FsCellProps, FsContentProps } from '@biu/type-file-system/ui'
import type { DbRecord } from '@biu/type-file-system'
import {
  applySessionEvent,
  projectNodes,
  reuseStableNodes,
  type ChatNode,
  type InboxQueueItem,
  type SessionEvent,
  type SessionListItem,
  type SessionViewService,
} from '@biu/web-session-view'
import type { ChatComposerTarget } from './composer.tsx'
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

/** 打开代理详情页时仅拉取最近若干回合，其余历史按上滑懒加载。 */
export const RECORD_CHAT_FETCH_TURNS = 12
/** 虚拟窗口首屏仅挂载最近若干回合，上滑接近顶部时分批展开或继续向服务端拉取更早回合。 */
export const RECORD_CHAT_INITIAL_TURNS = 6
export const RECORD_CHAT_REVEAL_BATCH = 6
const EMBED_PREFETCH_TOP_PX = 240

export type SessionSnapshotBus = {
  onMessage?: (type: string, handler: (payload: unknown) => void) => () => void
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
  const identity = resolveSessionMascot(String(record.id), sessionMascot(record))
  return <SidebarMascot size={size} sessionId={String(record.id)} identity={identity} animate={false} title="" />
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

function loadSessionNodes(sessionId: string, signal?: AbortSignal) {
  return callApiResult(SESSION_CONTRACTS.detail, {
    params: { id: sessionId },
    query: { turns: RECORD_CHAT_FETCH_TURNS },
    signal,
    fetchInit: { cache: 'no-store' },
  }).then((res) => (res.ok ? res.data : null))
}

function loadOlderSessionEvents(sessionId: string, beforeSeq: number, signal?: AbortSignal) {
  return callApiResult(SESSION_CONTRACTS.events, {
    params: { id: sessionId },
    query: { beforeSeq, turns: RECORD_CHAT_FETCH_TURNS },
    signal,
    fetchInit: { cache: 'no-store' },
  }).then((res) => (res.ok ? res.data : null))
}

function findEmbedScroller(el: HTMLElement | null): HTMLElement | null {
  return el?.closest<HTMLElement>('.fsdb-right-body') ?? null
}

const NOOP_INSPECT = () => undefined
const EMPTY_LIVE_NODES: ChatNode[] = []
const EMPTY_LIVE_INBOX: InboxQueueItem[] = []

type SessionRecordLiveSlice = {
  sessionId: string | null
  nodes: ChatNode[]
  pending: boolean
  busy: boolean
  inbox: InboxQueueItem[]
  goal: SessionListItem['goal']
  error: string | undefined
  hasMoreOlder: boolean
  loadingOlder: boolean
}

function useSessionRecordLive(
  sessionView: SessionViewService | undefined,
  sessionId: string,
): SessionRecordLiveSlice | null {
  const subscribe = useCallback(
    (fn: () => void) => (sessionView ? sessionView.subscribe(fn) : () => undefined),
    [sessionView],
  )
  const cachedRef = useRef<SessionRecordLiveSlice | null>(null)
  const getSnapshot = useCallback((): SessionRecordLiveSlice | null => {
    const state = sessionView?.get()
    if (!state) return null
    const isLive = state.sessionId === sessionId
    const nextSessionId = isLive ? state.sessionId : null
    const nextNodes = isLive ? state.nodes : EMPTY_LIVE_NODES
    const nextPending = isLive ? Boolean(state.pending) : false
    const nextBusy = Boolean(state.busySessions?.[sessionId])
    const nextInbox = isLive ? state.inbox : EMPTY_LIVE_INBOX
    const nextGoal = state.sessions?.find((item) => item.id === sessionId)?.goal
    const nextError = isLive ? state.error : undefined
    const nextHasMoreOlder = isLive ? Boolean(state.hasMoreOlder) : false
    const nextLoadingOlder = isLive ? Boolean(state.loadingOlder) : false
    const prev = cachedRef.current
    if (
      prev &&
      prev.sessionId === nextSessionId &&
      prev.nodes === nextNodes &&
      prev.pending === nextPending &&
      prev.busy === nextBusy &&
      prev.inbox === nextInbox &&
      prev.goal === nextGoal &&
      prev.error === nextError &&
      prev.hasMoreOlder === nextHasMoreOlder &&
      prev.loadingOlder === nextLoadingOlder
    ) {
      return prev
    }
    const next: SessionRecordLiveSlice = {
      sessionId: nextSessionId,
      nodes: nextNodes,
      pending: nextPending,
      busy: nextBusy,
      inbox: nextInbox,
      goal: nextGoal,
      error: nextError,
      hasMoreOlder: nextHasMoreOlder,
      loadingOlder: nextLoadingOlder,
    }
    cachedRef.current = next
    return next
  }, [sessionId, sessionView])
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
  sessionId: string,
  body: Record<string, unknown>,
  opts: {
    localId: string | null
    effectiveKind: 'wake' | 'inject'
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
      params: { id: sessionId },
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
      busy?: boolean
      inbox?: InboxQueueItem[]
    }
    if (Array.isArray(data.inbox)) opts.onSetInbox(data.inbox)
    if (data.busy === false) {
      opts.onSetPending(false)
      void loadSessionNodes(sessionId)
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
  sessionId: string,
  onInbox: (inbox: InboxQueueItem[]) => void,
  onError: (msg: string) => void,
): Promise<boolean> {
  try {
    const res = await callApiResult(SESSION_CONTRACTS.flushInbox, {
      params: { id: sessionId },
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
  sessionId: string,
  itemId: string,
  onInbox: (inbox: InboxQueueItem[]) => void,
  onRemoveLocal: (itemId: string) => void,
  onError: (msg: string) => void,
): Promise<boolean> {
  try {
    const res = await callApiResult(SESSION_CONTRACTS.dropInboxItem, {
      params: { id: sessionId },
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

export function SessionRecordChat({
  record,
  value,
  readOnly,
  sessionView,
  snapshot,
}: FsContentProps & { sessionView?: SessionViewService; snapshot?: SessionSnapshotBus }) {
  const t = useT(CHAT_I18N_NS)
  const sessionId = String(record.id)
  const navigate = useNavigate()
  const paneRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const live = useSessionRecordLive(sessionView, sessionId)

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

  const shown = live?.sessionId === sessionId ? live.nodes : nodes
  const isLiveSession = live?.sessionId === sessionId
  const pending = isLiveSession
    ? Boolean(live?.pending)
    : localPending || Boolean(live?.busy)
  const inbox = isLiveSession ? (live?.inbox ?? []) : localInbox
  const goal = live?.goal
  const shownError = isLiveSession ? live?.error : localError
  const hasMoreServer = isLiveSession ? Boolean(live?.hasMoreOlder) : localHasMoreOlder
  const loadingOlder = isLiveSession ? Boolean(live?.loadingOlder) : localLoadingOlder

  const totalTurns = useMemo(() => groupNodesIntoTurns(shown).length, [shown])
  const [revealStart, setRevealStart] = useState(() => Math.max(0, totalTurns - RECORD_CHAT_INITIAL_TURNS))
  const [prevTotalTurns, setPrevTotalTurns] = useState(totalTurns)
  const stickToBottomRef = useRef(true)
  const initialScrolledRef = useRef(false)
  const prependRef = useRef<{ top: number; height: number } | null>(null)
  const prefetchLockRef = useRef(false)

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

  const prevSessionIdRef = useRef(sessionId)

  useEffect(() => {
    const switched = prevSessionIdRef.current !== sessionId
    prevSessionIdRef.current = sessionId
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
      stickToBottomRef.current = true
      initialScrolledRef.current = false
      prependRef.current = null
      setPrevTotalTurns(nextTurns)
    } else if (seeded?.length && seededEvents) {
      setEvents((prev) => (prev.length === 0 ? seededEvents : prev))
    }
    const ac = new AbortController()
    const apply = (body: { events?: unknown; busy?: unknown; hasMore?: unknown } | null) => {
      if (!body) return
      if (Array.isArray(body.events)) {
        setEvents(body.events as SessionEvent[])
      }
      if (typeof body.busy === 'boolean') {
        setLocalPending(body.busy)
      }
      if (typeof body.hasMore === 'boolean') {
        setLocalHasMoreOlder(body.hasMore)
      }
    }
    void loadSessionNodes(sessionId, ac.signal)
      .then((body) => {
        apply(body as { events?: unknown; busy?: unknown; hasMore?: unknown } | null)
        if (body && (body as { busy?: unknown }).busy) {
          void callApiResult(SESSION_CONTRACTS.getInbox, {
            params: { id: sessionId },
            signal: ac.signal,
          })
            .then((res) => (res.ok ? res.data : null))
            .then((data) => {
              if (data && Array.isArray(data.inbox)) setLocalInbox(data.inbox as InboxQueueItem[])
            })
            .catch(() => undefined)
        }
      })
      .catch(() => undefined)
    const onRefresh = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string }>).detail
      if (detail?.id && detail.id !== sessionId) return
      void loadSessionNodes(sessionId, ac.signal)
        .then((body) => apply(body as { events?: unknown; busy?: unknown; hasMore?: unknown } | null))
        .catch(() => undefined)
    }
    const offRefresh = onAppEvent('fsdb:detail-refresh', (_detail, event) => onRefresh(event))
    return () => {
      ac.abort()
      offRefresh()
    }
  }, [sessionId, value])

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
    const offSession = snapshot.onMessage('session', (payload) => {
      const detail = payload as { sessionId?: string; event?: SessionEvent } | undefined
      if (!detail || detail.sessionId !== sessionId || !detail.event) return
      const ev = detail.event
      if (ev.type === 'turn/start') setLocalPending(true)
      if (ev.type === 'turn/end') setLocalPending(false)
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
    const offAgent = snapshot.onMessage('agent', (payload) => {
      const detail = payload as { sessionId?: string; status?: 'idle' | 'running' } | undefined
      if (!detail || detail.sessionId !== sessionId) return
      setLocalPending(detail.status === 'running')
    })
    const offInbox = snapshot.onMessage('inbox', (payload) => {
      const detail = payload as { sessionId?: string; inbox?: InboxQueueItem[] } | undefined
      if (!detail || detail.sessionId !== sessionId || !Array.isArray(detail.inbox)) return
      setLocalInbox(detail.inbox)
    })
    return () => {
      cancelFrame()
      pendingEvents = []
      offSession()
      offAgent()
      offInbox()
    }
  }, [sessionId, setEvents, snapshot])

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
          const body = (await loadOlderSessionEvents(sessionId, firstSeq)) as {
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
  }, [sessionId, sessionView, setEvents])

  const loadMoreOlderRef = useRef(loadMoreOlder)
  useLayoutEffect(() => {
    loadMoreOlderRef.current = loadMoreOlder
  }, [loadMoreOlder])

  // 监听外层滚动容器：上滑松开自动下滚，滑回底部重新跟随；滚近消息顶部时懒加载更早回合
  useEffect(() => {
    const scroller = findEmbedScroller(paneRef.current)
    if (!scroller) return
    let lastTop = scroller.scrollTop
    const onScroll = () => {
      const top = scroller.scrollTop
      const scrollingUp = top < lastTop - 1
      lastTop = top
      const dist = distanceFromChatBottom(scroller)
      if (scrollingUp) {
        stickToBottomRef.current = false
      } else if (dist <= CHAT_PIN_BOTTOM_PX) {
        stickToBottomRef.current = true
      }
      if (
        scrollingUp &&
        initialScrolledRef.current &&
        (revealStartRef.current > 0 || (hasMoreServerRef.current && !loadingOlderRef.current))
      ) {
        const stageEl = stageRef.current
        if (stageEl) {
          const nearTop = stageEl.getBoundingClientRect().top >= scroller.getBoundingClientRect().top - EMBED_PREFETCH_TOP_PX
          if (nearTop) void loadMoreOlderRef.current()
        }
      }
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [sessionId])

  // 上滑加载更早消息后补偿高度，保持当前阅读位置不跳动；否则处于贴底态时自动下滚到最新消息
  useLayoutEffect(() => {
    const scroller = findEmbedScroller(paneRef.current)
    if (!scroller) return
    if (prependRef.current) {
      const { top, height } = prependRef.current
      prependRef.current = null
      const delta = scroller.scrollHeight - height
      if (delta > 0) scroller.scrollTop = top + delta
      return
    }
    if (mountedNodes.length > 0 && (stickToBottomRef.current || !initialScrolledRef.current)) {
      scroller.scrollTop = scroller.scrollHeight
      initialScrolledRef.current = true
    }
  }, [mountedNodes, sessionId])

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
        scroller.scrollTop = scroller.scrollHeight
      }
    }
    const ro = new ResizeObserver(syncBottom)
    ro.observe(stageEl)
    const onResizeEnd = () => {
      if (!deferredByResize) return
      deferredByResize = false
      syncBottom()
    }
    window.addEventListener('biu:split-resize-end', onResizeEnd)
    return () => {
      ro.disconnect()
      window.removeEventListener('biu:split-resize-end', onResizeEnd)
    }
  }, [sessionId])

  const sendToSession = useCallback(
    async (
      text: string,
      kind: 'wake' | 'inject' = 'wake',
      extraTools: string[] = [],
      images: Array<{ name: string; mime: string; url: string }> = [],
    ) => {
      stickToBottomRef.current = true
      const scroller = findEmbedScroller(paneRef.current)
      if (scroller) scroller.scrollTop = scroller.scrollHeight
      if (sessionView && sessionView.get().sessionId === sessionId) {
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
      const effectiveKind: 'wake' | 'inject' =
        kind === 'inject' || (kind === 'wake' && busy && hasWake) ? 'inject' : 'wake'
      const imagePayload = pics.length ? { images: pics } : {}
      const imageFallback = tChat('composer.imagePlaceholder')
      const body: Record<string, unknown> =
        effectiveKind === 'inject'
          ? {
              text: content || imageFallback,
              kind: 'inject',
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
      await postSessionRecordMessage(sessionId, body, {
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
    [sessionId, sessionView, setEvents],
  )

  const controlGoalForSession = useCallback(
    async (action: 'pause' | 'resume' | 'clear') => {
      if (sessionView && sessionView.get().sessionId === sessionId) {
        await sessionView.controlGoal(action)
        return
      }
      const res = await callApiResult(SESSION_CONTRACTS.controlGoal, {
        params: { id: sessionId },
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
    [sessionId, sessionView],
  )

  const cancelSession = useCallback(async () => {
    if (sessionView && sessionView.get().sessionId === sessionId) {
      await sessionView.cancel()
      return
    }
    const aborting = callApiResult(SESSION_CONTRACTS.cancel, {
      params: { id: sessionId },
      allowEmptyResponse: true,
    }).catch(() => undefined)
    if (goalRef.current?.status === 'pursuing') void controlGoalForSession('pause')
    await aborting
    setLocalPending(false)
  }, [controlGoalForSession, sessionId, sessionView])

  const flushSessionInbox = useCallback(async () => {
    if (sessionView && sessionView.get().sessionId === sessionId) {
      return sessionView.flushInbox()
    }
    if (!inboxRef.current.some((item) => item.kind === 'wake')) return false
    setLocalPending(true)
    return postFlushSessionInbox(sessionId, setLocalInbox, setLocalError)
  }, [sessionId, sessionView])

  const dropSessionInboxItem = useCallback(
    async (itemId: string) => {
      if (sessionView && sessionView.get().sessionId === sessionId) {
        return sessionView.dropInboxItem(itemId)
      }
      if (!itemId) return false
      if (itemId.startsWith('local-')) {
        setLocalInbox((prev) => prev.filter((item) => item.id !== itemId))
        return true
      }
      return postDropSessionInboxItem(
        sessionId,
        itemId,
        setLocalInbox,
        (id) => setLocalInbox((prev) => prev.filter((item) => item.id !== id)),
        setLocalError,
      )
    },
    [sessionId, sessionView],
  )

  const composerTarget = useMemo<ChatComposerTarget>(
    () => ({
      sessionId,
      pending,
      inbox,
      goal,
      send: sendToSession,
      cancel: cancelSession,
      flushInbox: flushSessionInbox,
      dropInboxItem: dropSessionInboxItem,
      controlGoal: controlGoalForSession,
      ensureSession: async () => sessionId,
    }),
    [cancelSession, controlGoalForSession, dropSessionInboxItem, flushSessionInbox, goal, inbox, pending, sendToSession, sessionId],
  )

  const onFork = useCallback(async (upToSeq?: number) => {
    const res = await callApiResult(SESSION_CONTRACTS.fork, {
      params: { id: sessionId },
      ...(upToSeq != null ? { body: { upToSeq } } : {}),
    })
    const id = res.ok ? String(res.data.id ?? '').trim() : ''
    if (!res.ok || !id) return
    emitAppEvent('fsdb:change')
    navigate(`/agents/${id}`)
  }, [navigate, sessionId])

  return (
    <ChatPane
      embed
      paneRef={paneRef}
      thread={
        <ChatStage variant="pane" stageRef={stageRef}>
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
              sessionId={sessionId}
              newestFirst={false}
              onInspect={NOOP_INSPECT}
              onFork={onFork}
            />
          </Suspense>
        </ChatStage>
      }
      footer={
        !readOnly ? (
          <div className="chat-pane-embed-composer" data-testid="session-record-composer">
            {shownError ? (
              <div className="scfg-error !mb-2" role="alert">
                {shownError}
              </div>
            ) : null}
            <Suspense fallback={null}>
              <EmbeddedChatComposer embed target={composerTarget} />
            </Suspense>
          </div>
        ) : undefined
      }
    />
  )
}

export function sessionsChrome(): CollectionChrome {
  return {
    Title: SessionTitle,
    Icon: SessionIcon,
    Content: SessionRecordChat,
    cells: {
      mascotShape: MascotShapeCell,
      mascotColor: MascotColorCell,
      mascotEye: MascotEyeCell,
    },
  }
}

if (typeof document !== 'undefined') {
  const id = 'biu-sessions-chrome-style'
  if (!document.getElementById(id)) {
    const style = document.createElement('style')
    style.id = id
    style.textContent = `
.sessions-title-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:var(--biu-font-weight-medium)}
.fsdb-right-body:has(.fsdb-detail-stage .chat-pane-embed){overflow-x:hidden;overflow-y:auto}
.fsdb-right-body:has(.fsdb-detail-stage .chat-pane-embed) > .app-pane-in,.inspector-database-page .fsdb-right-body:has(.chat-pane-embed) > .app-pane-in{display:flex;flex-direction:column;flex:1 0 auto;min-height:100%;width:100%;max-width:100%;min-width:0}
.fsdb-detail-stage:has(.chat-pane-embed){flex:1 0 auto;min-height:100%;width:100%;max-width:100%;min-width:0}
.fsdb-detail-stage .fsdb-detail-screen:has(.chat-pane-embed){display:flex;flex-direction:column;flex:1 1 0%;width:0;min-width:0;max-width:100%;align-self:stretch}
.fsdb-detail-screen .fsdb-detail-split:has(.chat-pane-embed){display:flex;flex-direction:column;flex:1 0 auto;min-height:100%;width:100%;max-width:100%;min-width:0}
.fsdb-detail-main:has(.chat-pane-embed){--biu-chat-max-width:none}
.fsdb-detail-split .fsdb-detail-main:has(.chat-pane-embed){flex:1 0 auto;min-height:100%;width:100%;max-width:100%;min-width:0;padding-bottom:0}
.fsdb-detail-main:has(.chat-pane-embed) > :not(.fsdb-page-banner){max-width:none;width:100%;margin-inline:0}
.fsdb-fileview:has(.chat-pane-embed),.fsdb-detail-main .fsdb-fileview:has(.chat-pane-embed){display:flex;flex-direction:column;flex:1 0 auto;min-width:0;min-height:0;height:auto;width:100%;max-width:100%;background:var(--biu-color-bg)}
.inspector-database-page .fsdb-fileview:has(.chat-pane-embed){min-height:0;flex:1 0 auto}
.fsdb-detail-main:has(.chat-pane-embed),.fsdb-detail-screen:has(.chat-pane-embed){background:var(--biu-color-bg)}
.fsdb-detail-main:has(.chat-pane-embed) .chat-pane-embed{padding:0;display:flex;flex-direction:column;flex:1 0 auto;overflow:visible;min-width:0;min-height:0;height:auto;width:100%;max-width:100%;box-sizing:border-box}
.fsdb-detail-main:has(.chat-pane-embed) .chat-overlay-thread,.fsdb-detail-main:has(.chat-pane-embed) .chat-stage{overflow:visible;flex:none;min-width:0;min-height:0;height:auto;max-width:100%;width:100%;overscroll-behavior:auto;align-items:stretch;scrollbar-gutter:auto}
.fsdb-detail-main:has(.chat-pane-embed) .chat-stage{padding-inline:0}
.fsdb-detail-main:has(.chat-pane-embed) .chat-stage>*,.fsdb-detail-main:has(.chat-pane-embed) .chat-node-list,.fsdb-detail-main:has(.chat-pane-embed) .chat-turn,.fsdb-detail-main:has(.chat-pane-embed) .chat-user-card{max-width:none;width:100%;min-width:0;margin-inline:0;box-sizing:border-box}
.chat-pane-embed-composer{position:sticky;bottom:0;z-index:20;margin-top:auto;width:100%;max-width:100%;min-width:0;box-sizing:border-box;padding:12px 0 calc(1rem + 5px);background:linear-gradient(to bottom,transparent,var(--biu-color-bg) 24%)}
.chat-pane-embed-composer .composer-stack,.chat-pane-embed-composer .composer-pill{max-width:100%;width:100%;min-width:0;box-sizing:border-box}
`
    document.head.appendChild(style)
  }
}
