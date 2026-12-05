import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { autoUpdate, computePosition, flip, offset, shift, type VirtualElement } from '@floating-ui/dom'
import {
  ArrowUpIcon,
  ChatBubbleBottomCenterTextIcon,
  ChatBubbleLeftRightIcon,
  CheckIcon,
  ArrowUturnLeftIcon,
} from '@heroicons/react/16/solid'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { emitAppEvent } from '@biu/biu-ui/app-events'
import { runWithFinally } from '@biu/biu-ui/async-utils'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { OVERLAY_Z, overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { useMemberDirectory } from '@biu/core-file-system/person-cell'
import { TrashGlyph } from '@biu/web-session-view/trash-glyph'
import type { CommentAnchor } from './comment-anchor.ts'
import type { CommentItem, CommentThread } from './comment-store.ts'
import type { CommentFilter } from './editor-view-state.ts'

export type { CommentFilter }

type CommentMemberInfo = {
  id: string
  name: string
  avatar?: string
}

const INSPECTOR_REVEAL_EVENT = 'biu:inspector-reveal'

export function openCommentAuthor(item: CommentItem): boolean {
  const person = item.createdBy
  if (!person || typeof window === 'undefined') return false
  if (person.kind === 'user') {
    const recordId = String(person.accountId ?? '').trim()
    if (!recordId) return false
    emitAppEvent(INSPECTOR_REVEAL_EVENT, { collection: '/workspace-members', recordId, unique: true })
    return true
  }
  if (person.kind === 'agent') {
    const recordId = String(person.sessionId ?? '').trim()
    if (!recordId) return false
    emitAppEvent(INSPECTOR_REVEAL_EVENT, { collection: '/agents', recordId, unique: true })
    return true
  }
  return false
}

function CommentAuthorBadge({
  item,
  members,
}: {
  item: CommentItem
  members: ReadonlyMap<string, CommentMemberInfo>
}) {
  const person = item.createdBy
  const accountId = person?.kind === 'user' ? String(person.accountId ?? '').trim() : ''
  const sessionId = person?.kind === 'agent' ? String(person.sessionId ?? '').trim() : ''
  const member = accountId ? members.get(accountId) : undefined
  const displayName =
    member?.name ||
    (person?.name && person.name.trim()) ||
    item.author ||
    '用户'
  const avatar =
    member?.avatar ||
    (person?.kind === 'user' && typeof person.avatar === 'string' ? person.avatar.trim() : '')
  const seed = accountId || sessionId || displayName || 'biu-ai'
  const clickable = Boolean(accountId || sessionId)

  const content = (
    <>
      <span className="editor-comment-author-avatar" aria-hidden>
        {avatar ? <img src={avatar} alt="" /> : <AiAvatar seed={seed} className="editor-comment-author-ai-avatar" />}
      </span>
      <span className="editor-comment-author-name">{displayName}</span>
    </>
  )

  if (clickable) {
    return (
      <button
        type="button"
        className="editor-comment-author editor-comment-author-btn"
        data-testid="editor-comment-author-link"
        title={`查看成员：${displayName}`}
        onClick={(e) => {
          e.stopPropagation()
          openCommentAuthor(item)
        }}
      >
        {content}
      </button>
    )
  }

  return <span className="editor-comment-author">{content}</span>
}

export function layoutRailCards(
  items: ReadonlyArray<{ id: string; desiredTop: number | null; height: number }>,
  minTop: number,
  gap = 10,
): { tops: Map<string, number>; totalHeight: number } {
  const tops = new Map<string, number>()
  let cursor = minTop
  for (const item of items) {
    const h = Math.max(48, item.height)
    const target = item.desiredTop != null ? Math.max(minTop, item.desiredTop) : cursor
    const y = Math.max(target, cursor)
    tops.set(item.id, y)
    cursor = y + h + gap
  }
  return { tops, totalHeight: Math.max(minTop, cursor) }
}

function formatTime(ms: number) {
  if (!ms) return ''
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const DRAFT_KEY = '__draft__'

export function CommentPanel({
  threads,
  filter = 'open',
  activeId,
  detachedIds,
  anchorTops,
  draftAnchor,
  draftTop,
  onCancelDraft,
  onCreateThread,
  onReplyThread,
  onSetStatus,
  onDelete,
  onSelectThread,
  onAskAi,
}: {
  threads: CommentThread[]
  filter?: CommentFilter
  activeId: string
  detachedIds: ReadonlySet<string>
  anchorTops?: ReadonlyMap<string, number>
  draftAnchor: CommentAnchor | null
  draftTop?: number | null
  onCancelDraft: () => void
  onCreateThread: (body: string, anchor: CommentAnchor | null) => Promise<void> | void
  onReplyThread: (threadId: string, body: string) => Promise<void> | void
  onSetStatus: (threadId: string, status: 'open' | 'resolved') => Promise<void> | void
  onDelete: (id: string) => Promise<void> | void
  onSelectThread: (threadId: string) => void
  onAskAi?: (thread: CommentThread) => void
}) {
  const [draftBody, setDraftBody] = useState('')
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [heights, setHeights] = useState<Record<string, number>>({})
  const draftInputRef = useRef<HTMLTextAreaElement>(null)
  const cardRefs = useRef(new Map<string, HTMLElement>())
  const members = useMemberDirectory(threads.length > 0)

  useEffect(() => {
    if (draftAnchor) {
      requestAnimationFrame(() => draftInputRef.current?.focus({ preventScroll: true }))
    }
  }, [draftAnchor])

  const visible = threads.filter((t) => (filter === 'all' ? true : t.root.status === filter))

  useLayoutEffect(() => {
    const measure = () => {
      const next: Record<string, number> = {}
      let changed = false
      for (const [id, el] of cardRefs.current) {
        const h = Math.round(el.getBoundingClientRect().height)
        if (h > 0) next[id] = h
      }
      setHeights((prev) => {
        const keys = new Set([...Object.keys(prev), ...Object.keys(next)])
        for (const k of keys) {
          if (prev[k] !== next[k]) {
            changed = true
            break
          }
        }
        return changed ? next : prev
      })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    for (const el of cardRefs.current.values()) ro.observe(el)
    return () => ro.disconnect()
  }, [visible, draftAnchor, replyDrafts])

  const usePositionedRail = Boolean(anchorTops && (anchorTops.size > 0 || draftTop != null))

  const railEntries: Array<{ id: string; desiredTop: number | null; height: number }> = []
  if (draftAnchor) {
    railEntries.push({
      id: DRAFT_KEY,
      desiredTop: draftTop ?? 0,
      height: heights[DRAFT_KEY] ?? 148,
    })
  }
  for (const thread of visible) {
    const rawTop = anchorTops?.get(thread.root.id)
    railEntries.push({
      id: thread.root.id,
      desiredTop: rawTop != null ? rawTop : null,
      height: heights[thread.root.id] ?? 128,
    })
  }
  if (usePositionedRail && draftAnchor && draftTop != null) {
    // Keep draft card sorted in visual order with existing cards
    railEntries.sort((a, b) => {
      if (a.desiredTop != null && b.desiredTop != null) return a.desiredTop - b.desiredTop
      if (a.desiredTop != null) return -1
      if (b.desiredTop != null) return 1
      return 0
    })
  }
  const layout = usePositionedRail ? layoutRailCards(railEntries, 0, 10) : null

  const bindCardRef = (id: string) => (el: HTMLDivElement | null) => {
    if (el) cardRefs.current.set(id, el)
    else cardRefs.current.delete(id)
  }

  const submitDraft = async () => {
    const text = draftBody.trim()
    if (!text || submitting) return
    setSubmitting(true)
    await runWithFinally(
      async () => {
        await onCreateThread(text, draftAnchor)
        setDraftBody('')
        onCancelDraft()
      },
      () => setSubmitting(false),
    )
  }

  const submitReply = async (threadId: string) => {
    const text = (replyDrafts[threadId] ?? '').trim()
    if (!text || submitting) return
    setSubmitting(true)
    await runWithFinally(
      async () => {
        await onReplyThread(threadId, text)
        setReplyDrafts((prev) => ({ ...prev, [threadId]: '' }))
      },
      () => setSubmitting(false),
    )
  }

  if (visible.length === 0 && !draftAnchor) return null

  return (
    <aside
      className={`editor-comment-rail${usePositionedRail ? ' is-anchored' : ''}`}
      data-testid="editor-comment-panel"
      aria-label="文档批注"
      style={layout ? { minHeight: layout.totalHeight } : undefined}
    >
      <div className="editor-comment-list">
        {draftAnchor ? (
          <div
            ref={bindCardRef(DRAFT_KEY)}
            className="editor-comment-composer"
            data-testid="editor-comment-composer"
            style={layout ? { top: layout.tops.get(DRAFT_KEY) ?? 0 } : undefined}
          >
            <div className="editor-comment-quote" title={draftAnchor.quote}>
              {draftAnchor.quote}
            </div>
            <textarea
              ref={draftInputRef}
              className="editor-comment-input"
              rows={3}
              placeholder="输入批注内容… (Enter 发送，Shift+Enter 换行)"
              value={draftBody}
              onChange={(e) => setDraftBody(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void submitDraft()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  onCancelDraft()
                }
              }}
            />
            <div className="editor-comment-composer-actions">
              <button type="button" className="editor-comment-btn" onClick={onCancelDraft}>
                取消
              </button>
              <button
                type="button"
                className="editor-comment-btn is-primary"
                disabled={!draftBody.trim() || submitting}
                onClick={() => void submitDraft()}
              >
                发送
              </button>
            </div>
          </div>
        ) : null}

        {visible.map((thread) => {
          const { root, replies } = thread
          const isActive = activeId === root.id
          const detached = root.status === 'open' && Boolean(root.anchor) && detachedIds.has(root.id)
          const quoteText = root.anchor?.quote || root.anchor?.originalQuote || ''
          const top = layout?.tops.get(root.id)
          return (
            <div
              key={root.id}
              ref={bindCardRef(root.id)}
              className={`editor-comment-card${isActive ? ' is-active' : ''}${root.status === 'resolved' ? ' is-resolved' : ''}`}
              data-testid="editor-comment-card"
              data-comment-thread={root.id}
              style={top != null ? { top } : undefined}
              onClick={() => onSelectThread(root.id)}
            >
              {quoteText ? (
                <div className={`editor-comment-quote${detached ? ' is-detached' : ''}`} title={quoteText}>
                  <span>{quoteText}</span>
                  {detached ? <em className="editor-comment-detached-tag">原文已变更或删除</em> : null}
                </div>
              ) : null}

              <div className="editor-comment-meta">
                <CommentAuthorBadge item={root} members={members} />
                <span className="editor-comment-time">{formatTime(root.createdAt)}</span>
                <div className="editor-comment-actions" onClick={(e) => e.stopPropagation()}>
                  {onAskAi ? (
                    <button
                      type="button"
                      className="editor-comment-icon-btn"
                      aria-label="交给 AI 处理"
                      title="交给 AI 处理"
                      onClick={() => onAskAi(thread)}
                    >
                      <ChatBubbleLeftRightIcon aria-hidden className="size-[13px]" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="editor-comment-icon-btn"
                    aria-label={root.status === 'open' ? '解决批注' : '重新打开批注'}
                    title={root.status === 'open' ? '解决' : '重新打开'}
                    onClick={() => void onSetStatus(root.id, root.status === 'open' ? 'resolved' : 'open')}
                  >
                    {root.status === 'open' ? (
                      <CheckIcon aria-hidden className="size-[13px]" />
                    ) : (
                      <ArrowUturnLeftIcon aria-hidden className="size-[13px]" />
                    )}
                  </button>
                  <button
                    type="button"
                    className="editor-comment-icon-btn is-danger"
                    aria-label="删除批注"
                    title="删除"
                    onClick={() => void onDelete(root.id)}
                  >
                    <TrashGlyph aria-hidden className="size-[13px]" />
                  </button>
                </div>
              </div>

              <div className="editor-comment-text">{root.body}</div>

              {replies.length > 0 ? (
                <div className="editor-comment-replies">
                  {replies.map((reply) => (
                    <div key={reply.id} className="editor-comment-reply">
                      <div className="editor-comment-meta">
                        <CommentAuthorBadge item={reply} members={members} />
                        <span className="editor-comment-time">{formatTime(reply.createdAt)}</span>
                        <div className="editor-comment-actions" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className="editor-comment-icon-btn is-danger"
                            aria-label="删除回复"
                            title="删除回复"
                            onClick={() => void onDelete(reply.id)}
                          >
                            <TrashGlyph aria-hidden className="size-[12px]" />
                          </button>
                        </div>
                      </div>
                      <div className="editor-comment-text">{reply.body}</div>
                    </div>
                  ))}
                </div>
              ) : null}

              <div className="editor-comment-reply-box" onClick={(e) => e.stopPropagation()}>
                <input
                  type="text"
                  className="editor-comment-reply-input"
                  placeholder="回复…"
                  aria-label="回复批注"
                  value={replyDrafts[root.id] ?? ''}
                  onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [root.id]: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      void submitReply(root.id)
                    }
                  }}
                />
              </div>
            </div>
          )
        })}
      </div>
    </aside>
  )
}

export type InlineCommentAnchorRect = {
  top: number
  bottom: number
  left: number
  right: number
}

export type InlineCommentPopoverTarget =
  | { kind: 'compose'; from: number; to: number; anchor: CommentAnchor; rect: InlineCommentAnchorRect }
  | { kind: 'view'; threadIds: string[]; rect: InlineCommentAnchorRect }

export const INLINE_COMMENT_POPOVER_MIDDLEWARE = [
  offset(8),
  flip({ padding: 12, crossAxis: false }),
  shift({ padding: 12 }),
]

export function CommentInlinePopover({
  target,
  threads,
  totalOpenCount,
  detachedIds,
  anchorRef,
  onClose,
  onOpenAll,
  onCreateThread,
  onReplyThread,
  onSetStatus,
  onDelete,
  onAskAi,
}: {
  target: InlineCommentPopoverTarget
  threads: CommentThread[]
  totalOpenCount: number
  detachedIds: ReadonlySet<string>
  anchorRef?: RefObject<Element | null>
  onClose: () => void
  onOpenAll: (activeId?: string) => void
  onCreateThread: (body: string, anchor: CommentAnchor | null) => Promise<void> | void
  onReplyThread: (threadId: string, body: string) => Promise<void> | void
  onSetStatus: (threadId: string, status: 'open' | 'resolved') => Promise<void> | void
  onDelete: (id: string) => Promise<void> | void
  onAskAi?: (thread: CommentThread) => void
}) {
  const [draftBody, setDraftBody] = useState('')
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const members = useMemberDirectory(target.kind === 'view' && threads.length > 0)
  const [pos, setPos] = useState<{ top: number; left: number }>(() => ({
    top: Math.round(target.rect.bottom + 8),
    left: Math.round(target.rect.left),
  }))
  const [resolvedAnchor, setResolvedAnchor] = useState<Element | null>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const draftInputRef = useRef<HTMLInputElement>(null)

  const viewedThreads =
    target.kind === 'view'
      ? target.threadIds
          .map((id) => threads.find((t) => t.root.id === id))
          .filter((t): t is CommentThread => Boolean(t))
      : []

  useEffect(() => {
    if (target.kind === 'compose') {
      requestAnimationFrame(() => draftInputRef.current?.focus({ preventScroll: true }))
    }
  }, [target])

  useEffect(() => {
    if (target.kind === 'view' && viewedThreads.length === 0) {
      onClose()
    }
  }, [target.kind, viewedThreads.length, onClose])

  useLayoutEffect(() => {
    const next = anchorRef?.current ?? null
    setResolvedAnchor((prev) => (prev === next ? prev : next))
  }, [anchorRef])

  useLayoutEffect(() => {
    const el = boxRef.current
    if (!el) return
    const rect = target.rect
    const virtualRef: VirtualElement = {
      getBoundingClientRect: () => ({
        x: rect.left,
        y: rect.top,
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        width: Math.max(0, rect.right - rect.left),
        height: Math.max(0, rect.bottom - rect.top),
      }),
    }
    let cancelled = false
    const update = () => {
      const rootBoundary =
        typeof document !== 'undefined' &&
        typeof window !== 'undefined' &&
        (document.documentElement.clientHeight === 0 || document.documentElement.clientWidth === 0)
          ? { x: 0, y: 0, width: window.innerWidth || 1280, height: window.innerHeight || 800 }
          : undefined
      void computePosition(virtualRef, el, {
        placement: 'bottom-start',
        strategy: 'fixed',
        middleware: rootBoundary
          ? [offset(8), flip({ padding: 12, crossAxis: false, rootBoundary }), shift({ padding: 12, rootBoundary })]
          : INLINE_COMMENT_POPOVER_MIDDLEWARE,
      }).then(({ x, y }) => {
        if (cancelled) return
        const nextTop = Math.round(y)
        const nextLeft = Math.round(x)
        setPos((prev) => (prev.top === nextTop && prev.left === nextLeft ? prev : { top: nextTop, left: nextLeft }))
      })
    }
    const stop = autoUpdate(virtualRef, el, update)
    return () => {
      cancelled = true
      stop()
    }
  }, [target, viewedThreads.length, replyDrafts])

  const submitDraft = async () => {
    if (target.kind !== 'compose') return
    const text = draftBody.trim()
    if (!text || submitting) return
    setSubmitting(true)
    await runWithFinally(
      async () => {
        await onCreateThread(text, target.anchor)
        setDraftBody('')
        onClose()
      },
      () => setSubmitting(false),
    )
  }

  const submitReply = async (threadId: string) => {
    const text = (replyDrafts[threadId] ?? '').trim()
    if (!text || submitting) return
    setSubmitting(true)
    await runWithFinally(
      async () => {
        await onReplyThread(threadId, text)
        setReplyDrafts((prev) => ({ ...prev, [threadId]: '' }))
      },
      () => setSubmitting(false),
    )
  }

  const zIndex = overlayZ(OVERLAY_Z.float, resolvedAnchor)
  const portalRoot = overlayPortalRoot(resolvedAnchor)
  const popover = (
    <HeadlessDismiss
      onDismiss={() => {
        if (!submitting) onClose()
      }}
      insideRef={boxRef}
      onEscapeKeyDown={(event) => {
        if (event.isComposing || submitting) event.preventDefault()
      }}
    >
      <div
        ref={boxRef}
        className={target.kind === 'compose' ? 'editor-inline-edit editor-comment-compose-pill' : 'editor-comment-popover'}
        data-testid={target.kind === 'compose' ? 'editor-comment-popover-compose' : 'editor-comment-popover-view'}
        role="dialog"
        aria-label={target.kind === 'compose' ? '添加批注' : '查看批注'}
        style={{ top: pos.top, left: pos.left, zIndex }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {target.kind === 'compose' ? (
          <div className="editor-inline-edit-row" data-testid="editor-comment-composer">
            <span className="editor-inline-edit-avatar" aria-hidden>
              <ChatBubbleBottomCenterTextIcon className="editor-inline-edit-icon" />
            </span>
            <input
              ref={draftInputRef}
              type="text"
              className="editor-inline-edit-input"
              placeholder="添加批注…"
              aria-label="输入批注内容"
              value={draftBody}
              disabled={submitting}
              onChange={(e) => setDraftBody(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void submitDraft()
                }
              }}
            />
          <button
            type="button"
            className="editor-inline-edit-submit"
            aria-label="发送批注"
            disabled={!draftBody.trim() || submitting}
            onClick={() => void submitDraft()}
          >
            <ArrowUpIcon className="size-[14px]" aria-hidden />
          </button>
        </div>
      ) : (
        <div className="editor-comment-popover-stack">
          {viewedThreads.map((thread) => {
            const { root, replies } = thread
            const detached = root.status === 'open' && Boolean(root.anchor) && detachedIds.has(root.id)
            const quoteText = root.anchor?.quote || root.anchor?.originalQuote || ''
            return (
              <div
                key={root.id}
                className={`editor-comment-card is-active${root.status === 'resolved' ? ' is-resolved' : ''}`}
                data-testid="editor-comment-card"
                data-comment-thread={root.id}
              >
                {quoteText ? (
                  <div className={`editor-comment-quote${detached ? ' is-detached' : ''}`} title={quoteText}>
                    <span>{quoteText}</span>
                    {detached ? <em className="editor-comment-detached-tag">原文已变更或删除</em> : null}
                  </div>
                ) : null}

                <div className="editor-comment-meta">
                  <CommentAuthorBadge item={root} members={members} />
                  <span className="editor-comment-time">{formatTime(root.createdAt)}</span>
                  <div className="editor-comment-actions">
                    {onAskAi ? (
                      <button
                        type="button"
                        className="editor-comment-icon-btn"
                        aria-label="交给 AI 处理"
                        title="交给 AI 处理"
                        onClick={() => onAskAi(thread)}
                      >
                        <ChatBubbleLeftRightIcon aria-hidden className="size-[13px]" />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="editor-comment-icon-btn"
                      aria-label={root.status === 'open' ? '解决批注' : '重新打开批注'}
                      title={root.status === 'open' ? '解决' : '重新打开'}
                      onClick={() => {
                        void onSetStatus(root.id, root.status === 'open' ? 'resolved' : 'open')
                        if (root.status === 'open' && viewedThreads.length <= 1) onClose()
                      }}
                    >
                      {root.status === 'open' ? (
                        <CheckIcon aria-hidden className="size-[13px]" />
                      ) : (
                        <ArrowUturnLeftIcon aria-hidden className="size-[13px]" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="editor-comment-icon-btn is-danger"
                      aria-label="删除批注"
                      title="删除"
                      onClick={() => {
                        void onDelete(root.id)
                        if (viewedThreads.length <= 1) onClose()
                      }}
                    >
                      <TrashGlyph aria-hidden className="size-[13px]" />
                    </button>
                  </div>
                </div>

                <div className="editor-comment-text">{root.body}</div>

                {replies.length > 0 ? (
                  <div className="editor-comment-replies">
                    {replies.map((reply) => (
                      <div key={reply.id} className="editor-comment-reply">
                        <div className="editor-comment-meta">
                          <CommentAuthorBadge item={reply} members={members} />
                          <span className="editor-comment-time">{formatTime(reply.createdAt)}</span>
                          <div className="editor-comment-actions">
                            <button
                              type="button"
                              className="editor-comment-icon-btn is-danger"
                              aria-label="删除回复"
                              title="删除回复"
                              onClick={() => void onDelete(reply.id)}
                            >
                              <TrashGlyph aria-hidden className="size-[12px]" />
                            </button>
                          </div>
                        </div>
                        <div className="editor-comment-text">{reply.body}</div>
                      </div>
                    ))}
                  </div>
                ) : null}

                <div className="editor-comment-reply-box">
                  <input
                    type="text"
                    className="editor-comment-reply-input"
                    placeholder="回复…"
                    aria-label="回复批注"
                    value={replyDrafts[root.id] ?? ''}
                    onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [root.id]: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        void submitReply(root.id)
                      }
                    }}
                  />
                </div>
              </div>
            )
          })}
          {totalOpenCount > 1 ? (
            <button
              type="button"
              className="editor-comment-popover-all"
              onClick={() => onOpenAll(viewedThreads[0]?.root.id)}
            >
              查看全部批注 ({totalOpenCount})
            </button>
          ) : null}
        </div>
      )}
      </div>
    </HeadlessDismiss>
  )

  return portalRoot ? createPortal(popover, portalRoot) : popover
}
