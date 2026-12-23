import {
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react'
import { onAppEvent } from '@biu/web-client/app-events'
import { nodeIdFromOutlineEvent, type ChatNode, type SessionViewService } from '@biu/web-session-view'
import {
  bumpRevealStart,
  captureChatScroll,
  clearReservedTurnRoom,
  didRevealOlderTurns,
  distanceFromChatBottom,
  nextStickToLatest,
  PIN_TOP_SLACK_PX,
  recalledChatScroll,
  rememberChatScroll,
  restoreChatScroll,
  shouldRevealFast,
  turnIndexContaining,
} from '../thread-reveal.ts'
import {
  findLatestUserId,
  findScrollParent,
  PREFETCH_OLDER_PX,
  runFollowWithScrollLock,
  streamingTailLength,
  type FollowHintsCache,
} from './scroll-helpers.ts'
import {
  CHAT_SCROLL_BOTTOM_HIDE_PX,
  nextAwayFromBottom,
  prefersReducedMotion,
  registerChatScrollToBottom,
  scrollElementToBottom,
  setChatScrollAway,
  setChatScrollUnread,
} from './scroll-bottom-store.ts'

export function useThreadScroll({
  agentId,
  nodes,
  turns,
  mountedTurns,
  totalTurns,
  revealStart,
  setRevealStart,
  virtualize,
  forceVirtualize,
  setHasMeasuredViewport,
  pending,
  error,
  hasMoreOlder,
  loadingOlder,
  sessionView,
}: {
  agentId: string | null
  nodes: ChatNode[]
  turns: ChatNode[][]
  mountedTurns: ChatNode[][]
  totalTurns: number
  revealStart: number
  setRevealStart: Dispatch<SetStateAction<number>>
  virtualize: boolean
  forceVirtualize: boolean
  setHasMeasuredViewport: Dispatch<SetStateAction<boolean>>
  pending: boolean
  error: string | null | undefined
  hasMoreOlder: boolean
  loadingOlder: boolean
  sessionView: SessionViewService
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLElement | null>(null)
  const virtualScrollToRef = useRef<((index: number, opts?: { align?: 'start' | 'center' | 'end' | 'auto'; behavior?: 'auto' | 'smooth' }) => void) | null>(null)
  const stickToBottomRef = useRef(true)
  const awayFromBottomRef = useRef(false)
  const scrollingToBottomRef = useRef(false)
  const scrollToBottomTimerRef = useRef<number | null>(null)
  const followedUserRef = useRef('')
  const followAnchorRef = useRef<string | null>(null)
  const followHintsCacheRef = useRef<FollowHintsCache | null>(null)
  const cachedPaddingBottomRef = useRef<number | undefined>(undefined)
  const adjustingScrollRef = useRef(false)
  const agentIdRef = useRef(agentId)
  useLayoutEffect(() => {
    agentIdRef.current = agentId
  }, [agentId])
  const restoredForRef = useRef<string | null>(null)
  const holdOlderRef = useRef(false)
  const maxScrollRef = useRef(0)
  const prependHeightRef = useRef(0)
  const previousRevealStartRef = useRef(revealStart)
  const prefetchingRef = useRef(false)
  const [scrollEpoch, setScrollEpoch] = useState(0)

  const [outlineJump, setOutlineJump] = useState(0)
  const outlineTargetRef = useRef<string | null>(null)
  const nodesRef = useRef(nodes)
  const turnsRef = useRef(turns)
  useLayoutEffect(() => {
    nodesRef.current = nodes
    turnsRef.current = turns
  }, [nodes, turns])

  useEffect(() => {
    const onGo = (event: Event) => {
      const id = nodeIdFromOutlineEvent(event)
      if (!id) return
      const idx = turnIndexContaining(nodesRef.current, id, turnsRef.current)
      if (idx < 0) return
      outlineTargetRef.current = id
      if (virtualScrollToRef.current) {
        virtualScrollToRef.current(idx, { align: 'start' })
      } else {
        setRevealStart((start) => Math.min(start, idx))
      }
      setOutlineJump((value) => value + 1)
    }
    return onAppEvent('biu:chat-outline-go', (_detail, event) => onGo(event))
  }, [setRevealStart])

  useLayoutEffect(() => {
    const id = outlineTargetRef.current
    if (!id) return
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id
    const scrollTo = () => {
      const el = document.querySelector<HTMLElement>(`[data-node-id="${escaped}"]`)
      if (!el) return false
      outlineTargetRef.current = null
      el.scrollIntoView({ block: 'start', behavior: 'smooth' })
      return true
    }
    if (scrollTo()) return
    const frame = requestAnimationFrame(() => {
      scrollTo()
    })
    return () => cancelAnimationFrame(frame)
  }, [mountedTurns, revealStart, outlineJump])

  const hasNodes = nodes.length > 0
  useLayoutEffect(() => {
    if (scrollRef.current && scrollRef.current.isConnected) return
    const parent = findScrollParent(rootRef.current)
    if (parent && parent !== scrollRef.current) {
      scrollRef.current = parent
      cachedPaddingBottomRef.current = Number.parseFloat(getComputedStyle(parent).paddingBottom) || 0
      setHasMeasuredViewport(forceVirtualize || parent.clientHeight > 0)
      setScrollEpoch((value) => value + 1)
    }
  }, [agentId, hasNodes, forceVirtualize, setHasMeasuredViewport])

  const clearScrollToBottomGuard = useCallback(() => {
    scrollingToBottomRef.current = false
    if (scrollToBottomTimerRef.current != null) {
      window.clearTimeout(scrollToBottomTimerRef.current)
      scrollToBottomTimerRef.current = null
    }
  }, [])

  const updateAwayFromBottom = useCallback((next: boolean) => {
    if (awayFromBottomRef.current === next) return
    awayFromBottomRef.current = next
    setChatScrollAway(next)
  }, [])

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
    const parent = scrollRef.current
    if (!parent) return
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth'
    stickToBottomRef.current = true
    followAnchorRef.current = null
    clearScrollToBottomGuard()
    if (behavior === 'smooth') {
      scrollingToBottomRef.current = true
      scrollToBottomTimerRef.current = window.setTimeout(() => {
        scrollingToBottomRef.current = false
        scrollToBottomTimerRef.current = null
        const el = scrollRef.current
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
    if (virtualScrollToRef.current && turnsRef.current.length > 0) {
      virtualScrollToRef.current(turnsRef.current.length - 1, { align: 'end', behavior })
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          const el = scrollRef.current
          if (!el || !stickToBottomRef.current) return
          scrollElementToBottom(el, behavior)
        })
      }
    } else {
      scrollElementToBottom(parent, behavior)
    }
  }, [clearScrollToBottomGuard, updateAwayFromBottom])

  useEffect(() => registerChatScrollToBottom(scrollToBottom), [scrollToBottom])

  useEffect(() => () => clearScrollToBottomGuard(), [clearScrollToBottomGuard])

  useLayoutEffect(() => {
    const parent = scrollRef.current
    if (!parent) return
    let pendingRaf: number | null = null
    let disposed = false
    const syncViewport = () => {
      if (disposed) return
      cachedPaddingBottomRef.current = Number.parseFloat(getComputedStyle(parent).paddingBottom) || 0
      setHasMeasuredViewport(forceVirtualize || parent.clientHeight > 0)
      syncAwayFromBottom(distanceFromChatBottom(parent))
    }
    const scheduleSyncViewport = () => {
      if (disposed || pendingRaf != null) return
      if (typeof requestAnimationFrame !== 'function') {
        syncViewport()
        return
      }
      pendingRaf = requestAnimationFrame(() => {
        pendingRaf = null
        syncViewport()
      })
    }
    syncViewport()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(scheduleSyncViewport)
    ro.observe(parent)
    return () => {
      disposed = true
      if (pendingRaf != null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingRaf)
        pendingRaf = null
      }
      ro.disconnect()
    }
  }, [scrollEpoch, forceVirtualize, setHasMeasuredViewport, syncAwayFromBottom])

  useLayoutEffect(() => {
    const mem = recalledChatScroll(agentId)
    stickToBottomRef.current = !mem || mem.kind === 'bottom'
    clearScrollToBottomGuard()
    updateAwayFromBottom(false)
    restoredForRef.current = null
    prependHeightRef.current = 0
    previousRevealStartRef.current = revealStart
    holdOlderRef.current = mem?.kind === 'pin'
    maxScrollRef.current = 0
    followedUserRef.current = ''
    followAnchorRef.current = null
    followHintsCacheRef.current = null
  }, [agentId, clearScrollToBottomGuard, updateAwayFromBottom])

  useEffect(() => {
    return () => {
      const parent = scrollRef.current
      const id = agentIdRef.current
      if (id && parent) rememberChatScroll(id, captureChatScroll(parent))
    }
  }, [])

  const latestUserId = useMemo(() => findLatestUserId(mountedTurns), [mountedTurns])

  const applyFollow = useCallback((parent: HTMLElement) => {
    runFollowWithScrollLock(
      adjustingScrollRef,
      parent,
      followAnchorRef.current,
      followHintsCacheRef,
      cachedPaddingBottomRef.current,
    )
  }, [])

  // 外部来源（如 CLI sidecar 同步 / 其他端）追加了新回合而未触发本地 pending 时，
  // 立即释放上一回合残留的 min-height 占位与过期 followAnchor，避免两回合之间留出整屏空白。
  useLayoutEffect(() => {
    if (!latestUserId) return
    if (followAnchorRef.current && followAnchorRef.current !== latestUserId) {
      followAnchorRef.current = null
      followHintsCacheRef.current = null
    }
    const parent = scrollRef.current
    if (parent) clearReservedTurnRoom(parent, latestUserId)
  }, [latestUserId, scrollEpoch])

  useLayoutEffect(() => {
    if (!pending || !latestUserId) return
    if (followedUserRef.current === latestUserId) return
    const parent = scrollRef.current
    stickToBottomRef.current = true
    followAnchorRef.current = latestUserId
    followHintsCacheRef.current = null
    if (!parent) return
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(latestUserId) : latestUserId
    if (
      !parent.querySelector(`[data-turn-anchor="${escaped}"]`) &&
      virtualScrollToRef.current &&
      mountedTurns.length > 0
    ) {
      virtualScrollToRef.current(mountedTurns.length - 1, { align: 'start' })
    }
    followedUserRef.current = latestUserId
    applyFollow(parent)
  }, [pending, latestUserId, scrollEpoch, mountedTurns.length, applyFollow])

  useEffect(() => {
    const parent = scrollRef.current
    if (!parent) return

    const maybePrefetchOlder = () => {
      if (!hasMoreOlder || loadingOlder || prefetchingRef.current) return
      if (parent.scrollTop > PREFETCH_OLDER_PX) return
      const beforeHeight = parent.scrollHeight
      const beforeTop = parent.scrollTop
      prefetchingRef.current = true
      void sessionView
        .loadOlder()
        .then((loaded) => {
          if (!loaded) return
          requestAnimationFrame(() => {
            if (beforeTop <= PIN_TOP_SLACK_PX) return
            parent.scrollTop = beforeTop + (parent.scrollHeight - beforeHeight)
          })
        })
        .finally(() => {
          prefetchingRef.current = false
        })
    }

    let lastTop = parent.scrollTop
    const releaseFollow = () => {
      clearScrollToBottomGuard()
      stickToBottomRef.current = false
      followAnchorRef.current = null
    }
    const applyStick = (scrollingUp: boolean) => {
      const was = stickToBottomRef.current
      const dist = distanceFromChatBottom(parent)
      const next = nextStickToLatest({
        stuck: was,
        distanceFromBottom: dist,
        scrollTop: parent.scrollTop,
        scrollingUp,
      })
      if (!next || (!was && next)) followAnchorRef.current = null
      stickToBottomRef.current = next
      syncAwayFromBottom(dist, scrollingUp)
    }
    const onScroll = () => {
      if (adjustingScrollRef.current) {
        lastTop = parent.scrollTop
        syncAwayFromBottom(distanceFromChatBottom(parent))
        maybePrefetchOlder()
        return
      }
      applyStick(parent.scrollTop < lastTop - 0.5)
      lastTop = parent.scrollTop
      maybePrefetchOlder()
    }
    const onWheel = (event: WheelEvent) => {
      // 滚轮先于 scroll；必须立刻松钉，否则 ResizeObserver / 贴底 layout 会把位移拽回去。
      if (event.deltaY < 0) releaseFollow()
    }
    let lastTouchY = 0
    const onTouchStart = (event: TouchEvent) => {
      lastTouchY = event.touches[0]?.clientY ?? 0
    }
    const onTouchMove = (event: TouchEvent) => {
      const nextY = event.touches[0]?.clientY ?? lastTouchY
      if (nextY > lastTouchY + 0.5) releaseFollow()
      lastTouchY = nextY
    }
    let rememberTimer: number | null = null
    const flushRemember = () => {
      if (rememberTimer != null) {
        window.clearTimeout(rememberTimer)
        rememberTimer = null
      }
      const id = agentIdRef.current
      if (id && restoredForRef.current === id) rememberChatScroll(id, captureChatScroll(parent))
    }
    const onUserScroll = () => {
      onScroll()
      maxScrollRef.current = Math.max(maxScrollRef.current, parent.scrollTop)
      if (holdOlderRef.current && maxScrollRef.current > PREFETCH_OLDER_PX && parent.scrollTop <= PREFETCH_OLDER_PX) {
        holdOlderRef.current = false
      }
      if (rememberTimer != null) window.clearTimeout(rememberTimer)
      rememberTimer = window.setTimeout(flushRemember, 120)
    }
    onScroll()
    parent.addEventListener('scroll', onUserScroll, { passive: true })
    parent.addEventListener('wheel', onWheel, { passive: true })
    parent.addEventListener('touchstart', onTouchStart, { passive: true })
    parent.addEventListener('touchmove', onTouchMove, { passive: true })
    return () => {
      if (rememberTimer != null) flushRemember()
      parent.removeEventListener('scroll', onUserScroll)
      parent.removeEventListener('wheel', onWheel)
      parent.removeEventListener('touchstart', onTouchStart)
      parent.removeEventListener('touchmove', onTouchMove)
    }
  }, [agentId, scrollEpoch, hasMoreOlder, loadingOlder, sessionView, clearScrollToBottomGuard, syncAwayFromBottom])

  useEffect(() => {
    const root = rootRef.current
    const parent = scrollRef.current
    if (!root || !parent) return
    let deferredByResize = false
    let pendingRaf: number | null = null
    let disposed = false
    let applying = false
    const runPin = () => {
      if (disposed || applying) return
      if (!stickToBottomRef.current) return
      if (root.closest('.is-resizing, .is-split-resizing')) {
        deferredByResize = true
        return
      }
      applying = true
      try {
        applyFollow(parent)
      } catch (err) {
        applying = false
        throw err
      }
      applying = false
    }
    const schedulePin = () => {
      if (disposed || applying || pendingRaf != null) return
      if (!stickToBottomRef.current) return
      if (typeof requestAnimationFrame !== 'function') {
        runPin()
        return
      }
      pendingRaf = requestAnimationFrame(() => {
        pendingRaf = null
        runPin()
      })
    }
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(schedulePin)
    ro.observe(root)
    const onResizeEnd = () => {
      cachedPaddingBottomRef.current = Number.parseFloat(getComputedStyle(parent).paddingBottom) || 0
      if (!deferredByResize) return
      deferredByResize = false
      schedulePin()
    }
    window.addEventListener('biu:split-resize-end', onResizeEnd)
    return () => {
      disposed = true
      if (pendingRaf != null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingRaf)
        pendingRaf = null
      }
      ro.disconnect()
      window.removeEventListener('biu:split-resize-end', onResizeEnd)
    }
  }, [agentId, scrollEpoch, applyFollow])

  // 虚拟化模式下由 @tanstack/react-virtual 按视口动态挂载，不再把所有历史回合分帧全量塞入 DOM
  useEffect(() => {
    if (virtualize || revealStart <= 0) return
    if (holdOlderRef.current) return
    const parent = scrollRef.current
    const fast = parent
      ? shouldRevealFast({
          scrollTop: parent.scrollTop,
          scrollHeight: parent.scrollHeight,
          clientHeight: parent.clientHeight,
        })
      : true
    const bump = () => startTransition(() => setRevealStart((start) => bumpRevealStart(start)))
    if (fast) {
      const id = requestAnimationFrame(bump)
      return () => cancelAnimationFrame(id)
    }
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(bump, { timeout: 90 })
      return () => cancelIdleCallback(id)
    }
    const timer = window.setTimeout(bump, 40)
    return () => clearTimeout(timer)
  }, [virtualize, revealStart, totalTurns, agentId, scrollEpoch, setRevealStart])

  const lastNode = mountedTurns.at(-1)?.at(-1)
  const bottomContentKey = lastNode
    ? lastNode.kind === 'reply'
      ? `${lastNode.id}:${lastNode.parts.length}:${lastNode.streaming ? Math.floor(streamingTailLength(lastNode) / 96) : 0}:${lastNode.streaming ? 1 : 0}`
      : lastNode.id
    : ''
  const prevBottomRef = useRef<{ agentId: string | null; key: string; pending: boolean }>({
    agentId,
    key: bottomContentKey,
    pending,
  })
  useLayoutEffect(() => {
    const prev = prevBottomRef.current
    prevBottomRef.current = { agentId, key: bottomContentKey, pending }
    if (prev.agentId !== agentId) {
      setChatScrollUnread(false)
      return
    }
    const contentChanged = prev.key !== '' && prev.key !== bottomContentKey
    const finishedWhileAway = prev.pending && !pending
    if (awayFromBottomRef.current && (contentChanged || finishedWhileAway || pending)) {
      setChatScrollUnread(true)
    }
  }, [agentId, bottomContentKey, pending])

  const stickKey =
    lastNode?.kind === 'reply' && lastNode.streaming
      ? `${lastNode.id}:${lastNode.parts.length}:${Math.floor(streamingTailLength(lastNode) / 96)}:1`
      : `${mountedTurns.length}:${pending ? 1 : 0}:${error ?? ''}`

  useLayoutEffect(() => {
    const parent = scrollRef.current
    if (!parent) return
    const mem = recalledChatScroll(agentId)
    if (agentId && restoredForRef.current !== agentId && mem?.kind === 'pin') {
      if (virtualize && virtualScrollToRef.current) {
        const idx = turnIndexContaining(nodesRef.current, mem.nodeId, turnsRef.current)
        if (idx >= 0) {
          virtualScrollToRef.current(idx, { align: 'start' })
          restoredForRef.current = agentId
          stickToBottomRef.current = false
          prependHeightRef.current = parent.scrollHeight
          previousRevealStartRef.current = revealStart
          return
        }
      }
      if (restoreChatScroll(parent, mem)) {
        restoredForRef.current = agentId
        stickToBottomRef.current = false
        prependHeightRef.current = parent.scrollHeight
        previousRevealStartRef.current = revealStart
        return
      }
      previousRevealStartRef.current = revealStart
      return
    }
    if (agentId) restoredForRef.current = agentId
    const revealedOlder = !virtualize && didRevealOlderTurns(previousRevealStartRef.current, revealStart)
    if (stickToBottomRef.current) {
      if (mountedTurns.length > 0) applyFollow(parent)
    } else if (revealedOlder && prependHeightRef.current) {
      const delta = parent.scrollHeight - prependHeightRef.current
      // 钉在顶上看更早内容时不要把 scrollTop 往下拽，否则会和上滑抢位置、抖死。
      if (delta && parent.scrollTop > PIN_TOP_SLACK_PX) parent.scrollTop += delta
    }
    prependHeightRef.current = parent.scrollHeight
    previousRevealStartRef.current = revealStart
  }, [stickKey, mountedTurns.length, revealStart, agentId, virtualize, applyFollow])

  return {
    rootRef,
    scrollRef,
    scrollEpoch,
    stickToBottomRef,
    virtualScrollToRef,
    scrollToBottom,
  }
}
