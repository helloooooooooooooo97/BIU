import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { SessionRuntime } from '@biu/types/session'
import type { ChatNode, SessionListItem } from '@biu/web-session-view'
import { parsePicks, pickDomAttrs, pickPreview, splitPickStream } from '@biu/core-pick/web'
import { useT } from '@biu/public-i18n/react'
import { ContentEditsTable } from '../content-edits-table.tsx'
import { ImageThumbs, type ChatImage } from '../image-thumbs.tsx'
import { CHAT_I18N_NS } from '../locales/index.ts'
import { UserBubbleEditor } from '../user-bubble-editor.tsx'
import { ReplyActions, ReplyParts } from './reply-parts.tsx'
import { UserTurnBar } from './user-turn-bar.tsx'

const noopToggleDetails = (_replyId: string) => undefined

/** 未展开时用户气泡限高；仅真实超出才显示展开/收起。 */
export const USER_BUBBLE_CLAMP_PX = 80

const PASTED_IMAGE_PICK_LINE_RE =
  /(?:\r?\n)?<pick>\{[^\n]*"id":"file:paste:[^\n]*\}<\/pick>|(?:\r?\n)?<pick\b[^>]*\bid="file:paste:[^"]*"[^>]*\/>/g

function inferImageMime(name: string): string | null {
  const lower = name.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.webp')) return 'image/webp'
  return null
}

function agentIdFromArtifactPath(path: string | undefined): string {
  if (!path) return ''
  const match = /[/\\]artifacts[/\\]([^/\\]+)[/\\][^/\\]+$/.exec(path)
  return match?.[1] ?? ''
}

/**
 * 统一用户气泡中粘贴图片的展示：
 * - 优先使用 `node.images`（新消息或乐观发送）；
 * - 兼容历史未落盘 `images` 的消息，从服务端追加的 `file:paste:*` pick 还原 artifact 缩略图；
 * - 从展示正文中移除合成的 `file:paste:*` pick（以及无正文时的占位词），保证发送前后一致只展示图片缩略图而非文件 chip。
 */
export function extractUserBubbleMedia(
  text: string,
  images?: ChatImage[],
  agentId?: string,
): { displayText: string; displayImages: ChatImage[] } {
  const explicitImages = images?.length ? images : []
  const pastedImages: ChatImage[] = []
  let hasPastedPick = false

  if (text.includes('file:paste:')) {
    for (const part of splitPickStream(text)) {
      if (part.type !== 'pick') continue
      const ref = part.ref
      if (ref.kind !== 'file' || typeof ref.id !== 'string' || !ref.id.startsWith('file:paste:')) continue
      hasPastedPick = true
      if (explicitImages.length) continue
      const name = ref.id.slice('file:paste:'.length) || ref.label || ref.title || ''
      const mime = inferImageMime(name)
      const resolvedAgentId = agentId || agentIdFromArtifactPath(ref.path)
      if (!name || !mime || !resolvedAgentId) continue
      pastedImages.push({
        name,
        mime,
        url: `/api/agents/${encodeURIComponent(resolvedAgentId)}/artifacts/${encodeURIComponent(name)}`,
      })
    }
  }

  const displayImages = explicitImages.length ? explicitImages : pastedImages
  if (!displayImages.length) {
    return { displayText: text, displayImages }
  }

  let displayText = hasPastedPick
    ? text.replace(PASTED_IMAGE_PICK_LINE_RE, '').replace(/^(?:\r?\n)+/, '')
    : text
  const trimmed = displayText.trim()
  if (trimmed === '（图片）' || trimmed === '(Image)') {
    displayText = ''
  }
  return { displayText, displayImages }
}

export function userBubbleClips(el: { scrollHeight: number; clientHeight: number }): boolean {
  return el.scrollHeight > el.clientHeight + 1
}

/** Short single-line plain text cannot overflow USER_BUBBLE_CLAMP_PX (80px); skip ResizeObserver. */
export function mayUserBubbleOverflow(text: string, hasHeader = false): boolean {
  if (text.includes('\n') || text.includes('<pick')) return true
  return text.length >= (hasHeader ? 24 : 48)
}

function NodeView({
  node,
  replyForUser,
  turnRunning,
  detailsOpen,
  onToggleDetails = noopToggleDetails,
  onInspect,
  onFork,
  senderTitle,
  senderMascot,
  agentId,
  runtime,
}: {
  node: ChatNode
  /** 用户消息发起的本回合回复（统计挂在用户气泡下） */
  replyForUser?: Extract<ChatNode, { kind: 'reply' }>
  /** 本回合已发送待响应（尚无 reply 节点） */
  turnRunning?: boolean
  detailsOpen?: boolean
  onToggleDetails?: (replyId: string) => void
  onInspect: (callId: string) => void
  onFork: (upToSeq?: number) => void | Promise<void>
  senderTitle?: string
  senderMascot?: SessionListItem['mascot']
  agentId?: string
  runtime?: SessionRuntime
}) {
  const t = useT(CHAT_I18N_NS)
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)
  const bubbleRef = useRef<HTMLDivElement>(null)
  const userMedia = useMemo(
    () =>
      node.kind === 'user'
        ? extractUserBubbleMedia(node.text, node.images, agentId)
        : { displayText: '', displayImages: [] as ChatImage[] },
    [agentId, node],
  )
  const userText = userMedia.displayText
  const canPossiblyOverflow =
    node.kind === 'user' && mayUserBubbleOverflow(userText, node.kindTag === 'inject')

  useLayoutEffect(() => {
    if (node.kind !== 'user') return
    const el = bubbleRef.current
    if (!el || !canPossiblyOverflow) {
      setOverflows((prev) => (prev ? false : prev))
      return
    }
    if (expanded) return
    let deferredByResize = false
    let pendingRaf: number | null = null
    let disposed = false
    let lastClips: boolean | null = null
    const measure = () => {
      if (disposed) return
      if (el.closest('.is-resizing, .is-split-resizing')) {
        deferredByResize = true
        return
      }
      const next = userBubbleClips(el)
      if (lastClips === next) return
      lastClips = next
      setOverflows((prev) => (prev === next ? prev : next))
    }
    const scheduleMeasure = () => {
      if (disposed || pendingRaf != null) return
      if (typeof requestAnimationFrame !== 'function') {
        measure()
        return
      }
      pendingRaf = requestAnimationFrame(() => {
        pendingRaf = null
        measure()
      })
    }
    scheduleMeasure()
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        disposed = true
        if (pendingRaf != null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(pendingRaf)
          pendingRaf = null
        }
      }
    }
    const ro = new ResizeObserver(scheduleMeasure)
    ro.observe(el)
    const onResizeEnd = () => {
      if (!deferredByResize) return
      deferredByResize = false
      scheduleMeasure()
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
  }, [canPossiblyOverflow, expanded, node.kind, userText])

  if (node.kind === 'user') {
    const { displayText, displayImages } = userMedia
    const hasBubbleText = Boolean(displayText || node.kindTag === 'inject' || !displayImages.length)
    const picked = parsePicks(displayText || node.text)
    const canExpand = overflows || expanded
    const showExpandFade = hasBubbleText && !expanded && overflows
    return (
      <div
        className={`chat-user-card${expanded ? ' is-expanded' : ''}`}
        {...pickDomAttrs('message', node.id, pickPreview(picked.rest || displayText || node.text) || 'user')}
      >
        <div className="chat-user-card-body text-(--biu-color-text)">
          {displayImages.length ? <ImageThumbs images={displayImages} /> : null}
          {hasBubbleText ? (
            <div
              ref={bubbleRef}
              className={`w-full max-w-full border-0 bg-transparent p-0 text-(--biu-color-text) outline-none${expanded ? ' overflow-visible' : ' overflow-hidden'}`}
              style={expanded ? undefined : { maxHeight: USER_BUBBLE_CLAMP_PX }}
              data-testid="user-bubble"
            >
              {node.kindTag === 'inject' ? (
                <div className="mb-1 text-(length:--biu-chat-ui-font-size) text-(--biu-color-text-subtle)">inject</div>
              ) : null}
              <UserBubbleEditor text={displayText} />
            </div>
          ) : null}
          {showExpandFade ? (
            <button
              type="button"
              className="chat-user-card-fade"
              aria-expanded={false}
              aria-label={t('thread.expandPrompt')}
              title={t('thread.expandPrompt')}
              data-testid="user-expand-fade"
              onClick={(event) => {
                event.stopPropagation()
                setExpanded(true)
              }}
            />
          ) : null}
        </div>
        <UserTurnBar
          user={node}
          reply={replyForUser}
          running={turnRunning}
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
          <ReplyParts node={node} onInspect={onInspect} expanded={expanded} runtime={runtime} />
          {agentId && node.turn != null && node.contentEdits?.length ? (
            <ContentEditsTable files={node.contentEdits} agentId={agentId} turn={node.turn} />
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
