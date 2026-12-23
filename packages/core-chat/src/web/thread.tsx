import { memo, useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { getAgentStatusesSnapshot, isAgentStateActive, subscribeAgentStatuses } from '@biu/web-client/agent-status'
import './chat-thread.css'
import { useNavigate } from 'react-router-dom'
import type { SessionRuntime } from '@biu/types/session'
import { bindSessionView, useSessionViewValue, type SessionListItem, type SessionViewService } from '@biu/web-session-view'
import type { SlotProps } from '@biu/types/slots'
import { useT } from '@biu/public-i18n/react'
import { CHAT_I18N_NS } from './locales/index.ts'
import { splitReplyForDisplay } from './reply-display.ts'
import {
  firstPaintStartIndex,
  groupNodesIntoTurns,
  recalledChatScroll,
  revealStartForMemory,
} from './thread-reveal.ts'
import { ChatNodeList } from './thread/chat-node-list.tsx'
import { USER_BUBBLE_CLAMP_PX, userBubbleClips } from './thread/node-view.tsx'
import { CHAT_VIRTUAL_THRESHOLD } from './thread/scroll-helpers.ts'
import { useThreadScroll } from './thread/use-thread-scroll.ts'

export { groupNodesIntoTurns } from './thread-reveal.ts'
export { splitReplyForDisplay }
export { CHAT_VIRTUAL_THRESHOLD, USER_BUBBLE_CLAMP_PX, userBubbleClips, ChatNodeList }

const EMPTY_SENDER_IDS: readonly string[] = []
const EMPTY_SESSIONS: SessionListItem[] = []

export const ChatThread = memo(function ChatThread(props: SlotProps) {
  const t = useT(CHAT_I18N_NS)
  const useSessionView = props.useSessionView as ReturnType<typeof bindSessionView>
  const sessionView = props.sessionView as SessionViewService
  const forceVirtualize = Boolean((props as { forceVirtualize?: boolean }).forceVirtualize)
  const sessionSource = sessionView ?? useSessionView
  const navigate = useNavigate()
  const nodes = useSessionViewValue(sessionSource, (state) => state.nodes)
  const agentId = useSessionViewValue(sessionSource, (state) => state.agentId)
  const switchingSession = useSessionViewValue(sessionSource, (state) => state.switchingSession)
  const turns = useMemo(() => groupNodesIntoTurns(nodes), [nodes])
  const totalTurns = turns.length
  const [revealStart, setRevealStart] = useState(() => firstPaintStartIndex(totalTurns))
  const [trackedAgentId, setTrackedAgentId] = useState(agentId)
  const [trackedTotal, setTrackedTotal] = useState(totalTurns)
  const [revealPending, setRevealPending] = useState(false)
  const [hasMeasuredViewport, setHasMeasuredViewport] = useState(forceVirtualize)
  let nextRevealPending = revealPending
  if (agentId !== trackedAgentId) {
    setTrackedAgentId(agentId)
    // 切会话时先留着上一段画面，回合数还是旧的，这时重算会把新会话切成空白。
    nextRevealPending = true
    setRevealPending(true)
  }
  const revealStale = totalTurns > 0 && revealStart >= totalTurns
  if (
    !switchingSession &&
    (nextRevealPending || (trackedTotal === 0 && totalTurns > 0) || revealStale)
  ) {
    if (nextRevealPending) setRevealPending(false)
    if (trackedTotal !== totalTurns) setTrackedTotal(totalTurns)
    const next = revealStartForMemory(nodes, recalledChatScroll(agentId), totalTurns)
    if (next !== revealStart) setRevealStart(next)
  } else if (!switchingSession && trackedTotal !== totalTurns) {
    setTrackedTotal(totalTurns)
  }
  const virtualize = (forceVirtualize || hasMeasuredViewport) && totalTurns >= CHAT_VIRTUAL_THRESHOLD
  const mountedTurns = useMemo(() => {
    if (virtualize) return turns
    if (turns.length === 0) return turns
    const start = revealStart >= turns.length ? firstPaintStartIndex(turns.length) : revealStart
    return start <= 0 ? turns : turns.slice(start)
  }, [turns, revealStart, virtualize])
  const pending = useSyncExternalStore(
    subscribeAgentStatuses,
    () => Boolean(agentId && isAgentStateActive(getAgentStatusesSnapshot().get(agentId)?.state)),
    () => Boolean(agentId && isAgentStateActive(getAgentStatusesSnapshot().get(agentId)?.state)),
  )
  const storeRuntime = useSyncExternalStore(
    subscribeAgentStatuses,
    (): SessionRuntime | undefined => {
      if (!agentId) return undefined
      const status = getAgentStatusesSnapshot().get(agentId)
      const engine = status && status.revision > 0 ? status.engine : undefined
      if (!engine) return undefined
      if (engine.kind === 'acp') return 'acp'
      if (engine.kind === 'terminal-cli') return engine.terminal?.fallbackKind
      if (engine.kind === 'native') return 'native'
      return undefined
    },
    () => undefined,
  )
  const activeSessionRuntime = useSessionViewValue(
    sessionSource,
    (state) => (state.agentId ? state.sessions.find((item) => item.id === state.agentId)?.runtime : undefined),
  )
  const runtime: SessionRuntime | undefined = storeRuntime ?? activeSessionRuntime
  const senderAgentIds = useMemo(() => {
    const ids = new Set<string>()
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!
      if (
        node.kind === 'user' &&
        (node.sender?.type === 'session' || node.sender?.type === 'agent') &&
        node.sender.agentId
      ) {
        ids.add(node.sender.agentId)
      }
    }
    return ids.size > 0 ? Array.from(ids) : EMPTY_SENDER_IDS
  }, [nodes])
  const senderSessionsCacheRef = useRef<{ key: string; items: SessionListItem[] }>({
    key: '',
    items: EMPTY_SESSIONS,
  })
  const senderSessions = useSessionViewValue(sessionSource, (state) => {
    if (senderAgentIds.length === 0) return EMPTY_SESSIONS
    let key = ''
    const matched: SessionListItem[] = []
    for (let i = 0; i < senderAgentIds.length; i += 1) {
      const id = senderAgentIds[i]!
      const item = state.sessions.find((s) => s.id === id)
      if (!item) continue
      matched.push(item)
      key += `${item.id}\0${item.title ?? ''}\0${item.mascot?.shape ?? ''}\0${item.mascot?.color ?? ''}\0${item.mascot?.eye ?? ''}\n`
    }
    if (senderSessionsCacheRef.current.key === key) {
      return senderSessionsCacheRef.current.items
    }
    const next = matched.length > 0 ? matched : EMPTY_SESSIONS
    senderSessionsCacheRef.current = { key, items: next }
    return next
  })
  const error = useSessionViewValue(sessionSource, (state) => state.error)
  const hasMoreOlder = useSessionViewValue(sessionSource, (state) => state.hasMoreOlder)
  const loadingOlder = useSessionViewValue(sessionSource, (state) => state.loadingOlder)

  const { rootRef, scrollRef, scrollEpoch, stickToBottomRef, virtualScrollToRef } = useThreadScroll({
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
  })

  const onInspect = useCallback(
    (callId: string) => {
      sessionView.inspectCall(callId)
    },
    [sessionView],
  )

  const onFork = useCallback(
    (upToSeq?: number) => {
      return sessionView.forkCurrent(upToSeq != null ? { upToSeq } : undefined).then((id) => {
        navigate(`/agents/${id}`)
      })
    },
    [sessionView, navigate],
  )

  if (nodes.length === 0 && !pending && !error && !switchingSession) {
    return <div className="w-full" data-testid="chat-empty" />
  }

  if (nodes.length === 0 && switchingSession && !error) {
    return (
      <div
        className="biu-loading-delayed flex w-full flex-col gap-5 py-4"
        data-testid="chat-loading-skeleton"
        aria-busy="true"
        aria-live="polite"
      >
        <div className="flex justify-end">
          <div className="biu-skeleton-bar h-9 w-[52%] max-w-[320px] rounded-2xl" />
        </div>
        <div className="flex flex-col gap-2.5">
          <div className="biu-skeleton-bar h-3.5 w-[86%] rounded-md" />
          <div className="biu-skeleton-bar h-3.5 w-[74%] rounded-md" />
          <div className="biu-skeleton-bar h-3.5 w-[48%] rounded-md" />
        </div>
        <div className="flex justify-end">
          <div className="biu-skeleton-bar h-9 w-[38%] max-w-[240px] rounded-2xl" />
        </div>
        <div className="flex flex-col gap-2.5">
          <div className="biu-skeleton-bar h-3.5 w-[90%] rounded-md" />
          <div className="biu-skeleton-bar h-3.5 w-[64%] rounded-md" />
        </div>
        <span className="sr-only">{t('thread.loadingConversation')}</span>
      </div>
    )
  }

  return (
    <div
      ref={rootRef}
      className="w-full"
      data-chat-virtual={virtualize ? '1' : '0'}
      data-chat-reveal-start={virtualize ? 0 : revealStart}
      data-switching={switchingSession ? '1' : undefined}
      style={
        switchingSession
          ? { opacity: 'var(--biu-opacity-70)', transition: 'opacity var(--biu-duration-normal) var(--biu-ease-standard)' }
          : undefined
      }
    >
      {loadingOlder ? (
        <div className="mb-3 flex justify-center">
          <span className="inline-flex items-center gap-2 rounded-full bg-(--biu-color-bg-muted) px-3 py-1 text-[11.5px] text-(--biu-color-text-muted)">
            <span className="size-1.5 rounded-full bg-(--biu-color-text-subtle)" aria-hidden />
            {t('thread.loadingOlder')}
          </span>
        </div>
      ) : null}
      <ChatNodeList
        nodes={nodes}
        turns={mountedTurns}
        onInspect={onInspect}
        onFork={onFork}
        sessions={senderSessions}
        agentId={agentId ?? undefined}
        runtime={runtime}
        virtualize={virtualize}
        scrollRef={scrollRef}
        scrollEpoch={scrollEpoch}
        stickToBottomRef={stickToBottomRef}
        pending={pending}
        virtualScrollToRef={virtualScrollToRef}
      />
      {error ? (
        <div className="mt-4 rounded-xl bg-(--biu-color-danger-muted) px-3 py-2 text-sm text-(--biu-color-danger)">{error}</div>
      ) : null}
    </div>
  )
})
