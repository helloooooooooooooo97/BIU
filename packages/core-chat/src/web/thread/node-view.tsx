import { memo, useLayoutEffect, useRef, useState } from 'react'
import type { ChatNode, SessionListItem } from '@biu/web-session-view'
import { parsePicks, pickDomAttrs, pickPreview } from '@biu/core-pick/web'
import { ContentEditsTable } from '../content-edits-table.tsx'
import { ImageThumbs } from '../image-thumbs.tsx'
import { UserBubbleEditor } from '../user-bubble-editor.tsx'
import { ReplyActions, ReplyParts } from './reply-parts.tsx'
import { UserTurnBar } from './user-turn-bar.tsx'

const noopToggleDetails = (_replyId: string) => undefined

/** 未展开时用户气泡限高；仅真实超出才显示展开/收起。 */
export const USER_BUBBLE_CLAMP_PX = 80

export function userBubbleClips(el: { scrollHeight: number; clientHeight: number }): boolean {
  return el.scrollHeight > el.clientHeight + 1
}

function NodeView({
  node,
  replyForUser,
  detailsOpen,
  onToggleDetails = noopToggleDetails,
  onInspect,
  onFork,
  senderTitle,
  senderMascot,
  sessionId,
}: {
  node: ChatNode
  /** 用户消息发起的本回合回复（统计挂在用户气泡下） */
  replyForUser?: Extract<ChatNode, { kind: 'reply' }>
  detailsOpen?: boolean
  onToggleDetails?: (replyId: string) => void
  onInspect: (callId: string) => void
  onFork: (upToSeq?: number) => void | Promise<void>
  senderTitle?: string
  senderMascot?: SessionListItem['mascot']
  sessionId?: string
}) {
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)
  const bubbleRef = useRef<HTMLDivElement>(null)
  const userText = node.kind === 'user' ? node.text : ''

  useLayoutEffect(() => {
    if (node.kind !== 'user') return
    const el = bubbleRef.current
    if (!el) return
    let deferredByResize = false
    const measure = () => {
      if (expanded) return
      if (el.closest('.is-resizing, .is-split-resizing')) {
        deferredByResize = true
        return
      }
      setOverflows(userBubbleClips(el))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    const onResizeEnd = () => {
      if (!deferredByResize) return
      deferredByResize = false
      measure()
    }
    window.addEventListener('biu:split-resize-end', onResizeEnd)
    return () => {
      ro.disconnect()
      window.removeEventListener('biu:split-resize-end', onResizeEnd)
    }
  }, [expanded, node.kind, userText])

  if (node.kind === 'user') {
    const picked = parsePicks(node.text)
    const canExpand = overflows || expanded
    return (
      <div
        className="chat-user-card"
        {...pickDomAttrs('message', node.id, pickPreview(picked.rest || node.text) || 'user')}
      >
        <div className="chat-user-card-body text-(--biu-color-text)">
          <div
            ref={bubbleRef}
            className={`w-full max-w-full border-0 bg-transparent p-0 text-(--biu-color-text) outline-none${expanded ? ' overflow-visible' : ' overflow-hidden'}`}
            style={expanded ? undefined : { maxHeight: USER_BUBBLE_CLAMP_PX }}
            data-testid="user-bubble"
          >
            {node.kindTag === 'inject' ? (
              <div className="mb-1 text-(length:--biu-chat-ui-font-size) text-(--biu-color-text-subtle)">inject</div>
            ) : null}
            <UserBubbleEditor text={node.text} />
          </div>
          {node.images?.length ? <ImageThumbs images={node.images} /> : null}
        </div>
        <UserTurnBar
          user={node}
          reply={replyForUser}
          detailsOpen={Boolean(detailsOpen)}
          onToggleDetails={onToggleDetails}
          canExpand={canExpand}
          expanded={expanded}
          onToggleExpand={() => setExpanded((value) => !value)}
          senderTitle={senderTitle}
          senderMascot={senderMascot}
        />
      </div>
    )
  }

  if (node.kind === 'reply') {
    const streaming = Boolean(node.streaming)
    const expanded = streaming || Boolean(detailsOpen)
    return (
      <div
        className={`chat-reply-block${streaming ? ' is-streaming' : ''}${expanded ? ' is-details-open' : ''}`}
        id={`reply-details-${node.id}`}
        {...pickDomAttrs('reply', node.id, pickPreview(node.copyText) || 'reply')}
      >
        <div className="chat-reply-body">
          <ReplyParts node={node} onInspect={onInspect} expanded={expanded} />
          {sessionId && node.turn != null && node.contentEdits?.length ? (
            <ContentEditsTable files={node.contentEdits} sessionId={sessionId} turn={node.turn} />
          ) : null}
        </div>
        {!streaming ? (
          <div className="chat-reply-actions-row">
            <ReplyActions text={node.copyText} onFork={() => onFork(node.lastSeq)} />
          </div>
        ) : null}
      </div>
    )
  }

  return <div className="self-center text-xs text-(--biu-color-text-subtle)">{node.text}</div>
}

export const NodeViewMemo = memo(NodeView)
