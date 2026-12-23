import { memo, useCallback, useLayoutEffect, useMemo, useState, type RefObject } from 'react'
import { defaultRangeExtractor, useCompilerSafeVirtualizer } from '@biu/biu-ui/virtualizer'
import type { SessionRuntime } from '@biu/types/session'
import { rememberRecordTitles } from '@biu/web-client/record-title-cache'
import type { ChatNode, SessionListItem } from '@biu/web-session-view'
import { pickDomAttrs, pickPreview } from '@biu/core-pick/web'
import { groupNodesIntoTurns } from '../thread-reveal.ts'
import { NodeViewMemo } from './node-view.tsx'

const EMPTY_SESSIONS: SessionListItem[] = []

/**
 * 消息列表：
 * - 非虚拟化模式（独立调用或短对话）：全量挂载，屏外绘制交给 content-visibility。
 * - 虚拟化模式（ChatThread 回合数 >= CHAT_VIRTUAL_THRESHOLD 且具备视口）：使用 @tanstack/react-virtual
 *   按回合动态测高虚拟化，避免上百回合全量 DOM 驻留。
 */
export const ChatNodeList = memo(function ChatNodeList({
  nodes,
  turns: pregroupedTurns,
  onInspect,
  onFork,
  sessions = EMPTY_SESSIONS,
  agentId,
  runtime,
  newestFirst = false,
  virtualize = false,
  scrollRef,
  scrollEpoch = 0,
  stickToBottomRef,
  pending = false,
  virtualScrollToRef,
}: {
  nodes: ChatNode[]
  /** 调用方已按回合分好组时直接复用，避免每帧重复 groupNodesIntoTurns(nodes) */
  turns?: ChatNode[][]
  onInspect: (callId: string) => void
  onFork: (upToSeq?: number) => void | Promise<void>
  sessions?: SessionListItem[]
  agentId?: string
  runtime?: SessionRuntime
  newestFirst?: boolean
  virtualize?: boolean
  scrollRef?: RefObject<HTMLElement | null>
  scrollEpoch?: number
  stickToBottomRef?: RefObject<boolean>
  pending?: boolean
  virtualScrollToRef?: { current: ((index: number, opts?: { align?: 'start' | 'center' | 'end' | 'auto'; behavior?: 'auto' | 'smooth' }) => void) | null }
}) {
  const [detailsOpenByReply, setDetailsOpenByReply] = useState<Record<string, boolean>>({})

  const onToggleDetails = useCallback((replyId: string) => {
    setDetailsOpenByReply((prev) => ({ ...prev, [replyId]: !prev[replyId] }))
  }, [])

  const grouped = useMemo(() => pregroupedTurns ?? groupNodesIntoTurns(nodes), [pregroupedTurns, nodes])
  const replyForUserById = useMemo(() => {
    const map = new Map<string, Extract<ChatNode, { kind: 'reply' }>>()
    for (let t = 0; t < grouped.length; t += 1) {
      const turn = grouped[t]!
      const first = turn[0]
      if (!first || first.kind !== 'user') continue
      for (let j = 1; j < turn.length; j += 1) {
        const next = turn[j]!
        if (next.kind === 'reply') {
          map.set(first.id, next)
          break
        }
      }
    }
    return map
  }, [grouped])
  const sessionById = useMemo(() => {
    const map = new Map<string, SessionListItem>()
    for (let i = 0; i < sessions.length; i += 1) map.set(sessions[i]!.id, sessions[i]!)
    return map
  }, [sessions])
  useLayoutEffect(() => {
    if (sessions.length === 0) return
    const entries: Array<readonly [string, string]> = []
    for (let i = 0; i < sessions.length; i += 1) {
      const item = sessions[i]!
      if (item.id && item.title) entries.push([`/agents/${item.id}`, item.title])
    }
    if (entries.length > 0) rememberRecordTitles(entries)
  }, [sessions])
  const resolvedRuntime = runtime ?? (agentId ? sessionById.get(agentId)?.runtime : undefined)
  const liveTurnId = grouped.at(-1)?.[0]?.id
  const turns = useMemo(() => (newestFirst ? [...grouped].reverse() : grouped), [grouped, newestFirst])

  const lastIdx = turns.length - 1
  const {
    items: vItems,
    totalSize,
    measureElement,
    scrollToIndex,
  } = useCompilerSafeVirtualizer<HTMLElement, Element>({
    count: turns.length,
    getScrollElement: () => scrollRef?.current ?? null,
    getItemKey: (index) => turns[index]?.[0]?.id ?? index,
    estimateSize: () => 220,
    overscan: 4,
    enabled: virtualize,
    useFlushSync: false,
    measureElement: (el) => {
      const h = Math.round(el.getBoundingClientRect().height) || (el as HTMLElement).offsetHeight
      return h > 0 ? h : 220
    },
    rangeExtractor: (range) => {
      const indices = defaultRangeExtractor(range)
      if (
        lastIdx >= 0 &&
        (pending || stickToBottomRef?.current) &&
        indices[indices.length - 1] !== lastIdx
      ) {
        indices.push(lastIdx)
      }
      return indices
    },
    remeasureKey: scrollEpoch,
  })

  useLayoutEffect(() => {
    if (!virtualScrollToRef) return
    virtualScrollToRef.current = virtualize ? scrollToIndex : null
    return () => {
      virtualScrollToRef.current = null
    }
  }, [scrollToIndex, virtualScrollToRef, virtualize])

  const renderTurn = (turn: ChatNode[]) => {
    const anchor = turn[0]!
    return (
      <div
        key={anchor.id}
        className={`chat-turn${anchor.id === liveTurnId ? ' is-live' : ''}`}
        data-testid="chat-turn"
        data-turn-anchor={anchor.id}
        {...pickDomAttrs('turn', anchor.id, pickPreview(anchor.kind === 'user' ? anchor.text : anchor.id) || 'turn')}
      >
        {turn.map((node) => {
          const replyForUser = node.kind === 'user' ? replyForUserById.get(node.id) : undefined
          const replyIdForDetails = node.kind === 'reply' ? node.id : replyForUser?.id
          const detailsOpen = replyIdForDetails ? Boolean(detailsOpenByReply[replyIdForDetails]) : false
          const senderSession =
            node.kind === 'user' && (node.sender?.type === 'session' || node.sender?.type === 'agent')
              ? sessionById.get(node.sender.agentId)
              : undefined
          const stickyUser = node.kind === 'user' ? 'sticky top-0 z-1 bg-transparent' : ''
          const skipPaint =
            !virtualize && (node.kind === 'reply' || node.kind === 'turn') && anchor.id !== liveTurnId
              ? '[content-visibility:auto] [contain-intrinsic-size:auto_160px]'
              : ''
          return (
            <div
              key={node.id}
              className={[stickyUser, skipPaint].filter(Boolean).join(' ')}
              data-node-id={node.id}
              data-chat-kind={node.kind}
              {...(node.kind === 'turn' ? pickDomAttrs('turn', node.id, node.text) : {})}
            >
              <NodeViewMemo
                node={node}
                replyForUser={replyForUser}
                turnRunning={Boolean(pending && node.kind === 'user' && anchor.id === liveTurnId && !replyForUser)}
                detailsOpen={detailsOpen}
                onToggleDetails={onToggleDetails}
                onInspect={onInspect}
                onFork={onFork}
                senderTitle={senderSession?.title}
                senderMascot={senderSession?.mascot}
                agentId={agentId}
                runtime={node.kind === 'reply' ? resolvedRuntime : undefined}
              />
            </div>
          )
        })}
      </div>
    )
  }

  if (virtualize) {
    return (
      <div
        className="chat-node-list chat-node-list-virtual"
        data-testid="chat-virtual-list"
        style={{
          position: 'relative',
          width: '100%',
          height: `${totalSize}px`,
        }}
      >
        {vItems.map((virtualRow) => {
          const turn = turns[virtualRow.index]
          if (!turn) return null
          return (
            <div
              key={virtualRow.key}
              data-index={virtualRow.index}
              ref={measureElement}
              style={{
                position: 'absolute',
                top: `${virtualRow.start}px`,
                left: 0,
                width: '100%',
                paddingBottom: virtualRow.index < turns.length - 1 ? 'var(--biu-chat-gap)' : undefined,
              }}
            >
              {renderTurn(turn)}
            </div>
          )
        })}
      </div>
    )
  }

  return <div className="chat-node-list">{turns.map((turn) => renderTurn(turn))}</div>
})
