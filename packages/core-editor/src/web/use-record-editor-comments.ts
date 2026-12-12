import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type RefObject } from 'react'
import type { Editor } from '@tiptap/core'
import { getPick, pickIdFromText, pickPreview, withPickLocus } from '@biu/core-pick/web'
import { captureCommentAnchor, resolveCommentAnchor } from './comment-anchor.ts'
import {
  getCommentIdsAtPos,
  getCommentRange,
  setActiveEditorComment,
  setEditorComments,
  setEditorPendingSelection,
} from './comment-plugin.ts'
import { sortCommentThreadsByPosition, type CommentThread, type useRecordComments } from './comment-store.ts'
import type { InlineCommentPopoverTarget } from './comment-panel.tsx'
import { patchEditorCommentsUi, useEditorCommentsUi } from './editor-view-state.ts'
import type { InlineEditTarget } from './inline-edit-popover.tsx'
import { markdownLocusFromRange } from './markdown-locus.ts'
import { recordTitle } from './record-editor-chrome.tsx'
import { tEditor } from './locales/index.ts'

export function scrollEditorPosIntoView(editor: Editor, pos: number) {
  try {
    const hit = editor.view.domAtPos(pos)
    const el = hit.node instanceof Element ? hit.node : hit.node.parentElement
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  } catch {
    /* ignore scroll failure */
  }
}

export function estimateTopLevelBlockTop(
  editor: Editor,
  host: HTMLElement | null | undefined,
  opts: { markEl?: HTMLElement | null; pos?: number | null },
): number | null {
  const tiptapEl = editor.view.dom instanceof HTMLElement ? editor.view.dom : null
  if (!tiptapEl) return null
  let blockEl: HTMLElement | null = null
  if (opts.markEl) {
    let cur: HTMLElement | null = opts.markEl
    while (cur && cur.parentElement && cur.parentElement !== tiptapEl) {
      cur = cur.parentElement
    }
    if (cur && cur.parentElement === tiptapEl) blockEl = cur
  }
  if (!blockEl && typeof opts.pos === 'number') {
    try {
      const clamped = Math.max(0, Math.min(opts.pos, editor.state.doc.content.size))
      const $pos = editor.state.doc.resolve(clamped)
      const child = tiptapEl.children[$pos.index(0)]
      if (child instanceof HTMLElement) blockEl = child
    } catch {
      /* ignore invalid pos */
    }
  }
  if (!blockEl) return null
  const offsetParent = blockEl.offsetParent instanceof HTMLElement ? blockEl.offsetParent : null
  if (offsetParent) {
    const parentTop = offsetParent.getBoundingClientRect().top
    if (Number.isFinite(parentTop)) {
      return parentTop + blockEl.offsetTop
    }
  }
  if (blockEl.offsetTop > 0) {
    const refTop = (host ?? tiptapEl).getBoundingClientRect().top
    return Number.isFinite(refTop) ? refTop + blockEl.offsetTop : blockEl.offsetTop
  }
  const rect = blockEl.getBoundingClientRect()
  if (rect && rect.height > 0 && Number.isFinite(rect.top)) {
    return rect.top
  }
  return null
}

export function measurePosTopOffset(
  editor: Editor,
  pos: number,
  baseTop: number,
  host?: HTMLElement | null,
): number | null {
  let rawTop: number | null = null
  try {
    const coords = editor.view.coordsAtPos(pos)
    if (Number.isFinite(coords.top)) {
      if (Number.isFinite(coords.bottom) && coords.bottom > coords.top) {
        return Math.max(0, Math.round(coords.top - baseTop))
      }
      rawTop = coords.top
    }
  } catch {
    /* ignore unmeasured pos */
  }
  const estimated = estimateTopLevelBlockTop(editor, host, { pos })
  if (estimated != null) return Math.max(0, Math.round(estimated - baseTop))
  return rawTop != null ? Math.max(0, Math.round(rawTop - baseTop)) : null
}

export function collectCommentIdsAtElement(editor: Editor | null, target: HTMLElement | null, initialId: string): string[] {
  const ids = [initialId]
  if (!editor || editor.isDestroyed || !target) return ids
  try {
    const pos = editor.view.posAtDOM(target, 0)
    for (const id of getCommentIdsAtPos(editor, pos)) {
      if (!ids.includes(id)) ids.push(id)
    }
  } catch {
    /* ignore pos lookup failure */
  }
  return ids
}

export function useRecordEditorComments({
  editor,
  hostRef,
  record,
  path,
  source,
  value,
  doc,
  comments,
  inlineEditTarget,
  inlineEditDiffActive,
  setInlineEditTarget,
}: {
  editor: Editor | null
  hostRef: RefObject<HTMLDivElement | null>
  record: { id: string; title?: unknown; name?: unknown }
  path?: string
  source: boolean
  value: unknown
  doc: unknown
  comments: ReturnType<typeof useRecordComments>
  inlineEditTarget: InlineEditTarget | null
  inlineEditDiffActive?: boolean
  setInlineEditTarget: (target: InlineEditTarget | null) => void
}) {
  const commentsUi = useEditorCommentsUi(record.id)
  const [commentAnchorTops, setCommentAnchorTops] = useState<Map<string, number>>(() => new Map())
  const [draftCommentTop, setDraftCommentTop] = useState<number | null>(null)
  const [inlineComment, setInlineComment] = useState<InlineCommentPopoverTarget | null>(null)
  const [docRevision, setDocRevision] = useState(0)
  const hasCommentTargetsRef = useRef(false)
  hasCommentTargetsRef.current = comments.threads.length > 0 || Boolean(commentsUi.draftAnchor)

  useEffect(() => {
    if (!editor || editor.isDestroyed || source) return
    const onUpdate = () => {
      if (hasCommentTargetsRef.current) {
        setDocRevision((rev) => rev + 1)
      }
    }
    editor.on('update', onUpdate)
    return () => {
      editor.off('update', onUpdate)
    }
  }, [editor, source])

  useEffect(() => {
    if (!comments.loaded) return
    const openCount = comments.threads.filter((t) => t.root.status === 'open').length
    const resolvedCount = comments.threads.length - openCount
    if (commentsUi.openCount !== openCount || commentsUi.resolvedCount !== resolvedCount) {
      patchEditorCommentsUi(record.id, { openCount, resolvedCount })
    }
  }, [comments.loaded, comments.threads, commentsUi.openCount, commentsUi.resolvedCount, record.id])

  useEffect(() => {
    if (!editor || editor.isDestroyed || source) return
    const payload = comments.threads.map((t) => ({
      id: t.root.id,
      status: t.root.status,
      anchor: t.root.anchor,
    }))
    setEditorComments(editor, payload, commentsUi.activeId)
  }, [editor, source, comments.threads, commentsUi.activeId, value, doc])

  useEffect(() => {
    if (!editor || editor.isDestroyed || source) return
    setActiveEditorComment(editor, commentsUi.activeId)
  }, [editor, source, commentsUi.activeId])

  useEffect(() => {
    setInlineComment(null)
  }, [record.id])

  useEffect(() => {
    if (commentsUi.open) setInlineComment(null)
  }, [commentsUi.open])

  useEffect(() => {
    if (!editor || editor.isDestroyed || source) return
    const range =
      inlineEditTarget && !inlineEditDiffActive && inlineEditTarget.to > inlineEditTarget.from
        ? { from: inlineEditTarget.from, to: inlineEditTarget.to }
        : inlineComment?.kind === 'compose' && inlineComment.to > inlineComment.from
          ? { from: inlineComment.from, to: inlineComment.to }
          : null
    setEditorPendingSelection(editor, range)
    return () => {
      if (!editor.isDestroyed) setEditorPendingSelection(editor, null)
    }
  }, [editor, source, inlineEditTarget, inlineEditDiffActive, inlineComment])

  const { detachedCommentIds, orderedCommentThreads } = useMemo(() => {
    const commentPositions = new Map<string, { from: number; to: number }>()
    const detached = new Set<string>()
    if (editor && !editor.isDestroyed && !source) {
      for (const thread of comments.threads) {
        if (!thread.root.anchor) continue
        const live = thread.root.status === 'open' ? getCommentRange(editor, thread.root.id) : null
        const hit = live ?? resolveCommentAnchor(editor.state.doc, thread.root.anchor)
        if (hit && hit.to > hit.from) {
          commentPositions.set(thread.root.id, { from: hit.from, to: hit.to })
        } else if (thread.root.status === 'open') {
          detached.add(thread.root.id)
        }
      }
    }
    return {
      commentPositions,
      detachedCommentIds: detached,
      orderedCommentThreads: sortCommentThreadsByPosition(comments.threads, commentPositions),
    }
  }, [editor, source, comments.threads, value, doc, docRevision])

  const hasVisibleComments = Boolean(
    commentsUi.draftAnchor ||
      orderedCommentThreads.some((t) => commentsUi.filter === 'all' || t.root.status === commentsUi.filter),
  )
  const commentsOpen = Boolean(commentsUi.open && path && hasVisibleComments)

  useLayoutEffect(() => {
    if (!commentsOpen || !editor || editor.isDestroyed || source || !hostRef.current) {
      setCommentAnchorTops((prev) => (prev.size ? new Map() : prev))
      setDraftCommentTop(null)
      return
    }
    const measure = () => {
      const host = hostRef.current
      if (!host || editor.isDestroyed) return
      const rail = host.querySelector<HTMLElement>('.editor-comment-rail')
      const baseTop = (rail ?? host).getBoundingClientRect().top
      const next = new Map<string, number>()
      for (const thread of comments.threads) {
        if (!thread.root.anchor) continue
        let measuredTop: number | null = null
        let markEl: HTMLElement | null = null
        if (thread.root.status === 'open') {
          const escId =
            typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
              ? CSS.escape(thread.root.id)
              : thread.root.id.replace(/["\\]/g, '\\$&')
          markEl = host.querySelector<HTMLElement>(`.editor-comment-mark[data-comment-id="${escId}"]`)
          const visualEl = markEl?.closest('code') ?? markEl
          const clientRects = visualEl?.getClientRects?.()
          const firstRect =
            clientRects && clientRects.length > 0 ? clientRects[0] : visualEl?.getBoundingClientRect?.()
          if (firstRect && firstRect.height > 0 && Number.isFinite(firstRect.top)) {
            measuredTop = firstRect.top
          } else if (markEl) {
            measuredTop = estimateTopLevelBlockTop(editor, host, { markEl })
          }
        }
        if (measuredTop == null) {
          const live = thread.root.status === 'open' ? getCommentRange(editor, thread.root.id) : null
          const hit = live ?? resolveCommentAnchor(editor.state.doc, thread.root.anchor)
          if (!hit || hit.to <= hit.from) continue
          let rawTop: number | null = null
          try {
            const coords = editor.view.coordsAtPos(hit.from)
            if (Number.isFinite(coords.top)) {
              if (Number.isFinite(coords.bottom) && coords.bottom > coords.top) {
                measuredTop = coords.top
              } else {
                rawTop = coords.top
              }
            }
          } catch {
            /* ignore unmeasured pos */
          }
          if (measuredTop == null) {
            measuredTop = estimateTopLevelBlockTop(editor, host, { markEl, pos: hit.from }) ?? rawTop
          }
        }
        if (measuredTop != null) {
          next.set(thread.root.id, Math.max(0, Math.round(measuredTop - baseTop)))
        }
      }
      setCommentAnchorTops((prev) => {
        if (prev.size === next.size) {
          let same = true
          for (const [k, v] of next) {
            if (prev.get(k) !== v) {
              same = false
              break
            }
          }
          if (same) return prev
        }
        return next
      })
      if (commentsUi.draftAnchor) {
        const hit = resolveCommentAnchor(editor.state.doc, commentsUi.draftAnchor)
        setDraftCommentTop(hit ? measurePosTopOffset(editor, hit.from, baseTop, host) : null)
      } else {
        setDraftCommentTop(null)
      }
    }
    let rafId: number | null = null
    const scheduleMeasure = () => {
      if (rafId != null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        measure()
      })
    }
    measure()
    scheduleMeasure()
    const docEl = hostRef.current.querySelector<HTMLElement>('.page-editor-doc') ?? hostRef.current
    docEl.addEventListener('contentvisibilityautostatechange', scheduleMeasure, true)
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleMeasure) : null
    if (ro && hostRef.current) ro.observe(hostRef.current)
    editor.on('update', scheduleMeasure)
    window.addEventListener('resize', scheduleMeasure)
    return () => {
      if (rafId != null) cancelAnimationFrame(rafId)
      editor.off('update', scheduleMeasure)
      docEl.removeEventListener('contentvisibilityautostatechange', scheduleMeasure, true)
      ro?.disconnect()
      window.removeEventListener('resize', scheduleMeasure)
    }
  }, [commentsOpen, commentsUi.filter, editor, source, comments.threads, commentsUi.draftAnchor, value, doc, hostRef])

  const startCommentFromSelection = () => {
    if (source || !editor || editor.isDestroyed || !path) return
    const { from, to } = editor.state.selection
    const anchor = from !== to ? captureCommentAnchor(editor.state.doc, from, to) : null
    if (!anchor) return
    let rect = { top: 120, bottom: 144, left: 120, right: 240 }
    try {
      const startCoords = editor.view.coordsAtPos(from)
      const endCoords = editor.view.coordsAtPos(to)
      rect = {
        top: Math.min(startCoords.top, endCoords.top),
        bottom: Math.max(startCoords.bottom, endCoords.bottom),
        left: startCoords.left,
        right: Math.max(startCoords.right, endCoords.right),
      }
    } catch {
      /* fallback coordinates */
    }
    setInlineEditTarget(null)
    setInlineComment({ kind: 'compose', from, to, anchor, rect })
  }

  const selectCommentThread = (threadId: string) => {
    patchEditorCommentsUi(record.id, { open: true, activeId: threadId })
    if (!editor || editor.isDestroyed || source) return
    const range = getCommentRange(editor, threadId)
    if (!range) return
    scrollEditorPosIntoView(editor, range.from)
  }

  const askAiForComment = (thread: CommentThread) => {
    const quote = thread.root.anchor?.quote || thread.root.anchor?.originalQuote || ''
    const lines = [
      quote ? tEditor('comment.aiQuoteLine', { quote }) : '',
      tEditor('comment.aiBodyLine', { body: thread.root.body }),
      ...thread.replies.map((r) => tEditor('comment.aiReplyLine', { author: r.author, body: r.body })),
    ].filter(Boolean)
    const fullText = lines.join('\n')
    const label = pickPreview(tEditor('comment.aiLabelPrefix', { body: thread.root.body }), 80) || tEditor('comment.aiLabelFallback')
    const route = typeof window === 'undefined' ? '' : window.location.pathname
    const baseRef = {
      kind: 'text' as const,
      id: pickIdFromText(`comment:${thread.root.id}:${fullText}`),
      label,
      selection: fullText,
      text: fullText,
      route,
      ...(path ? { path } : {}),
      ...(recordTitle(record) ? { title: recordTitle(record) } : {}),
    }
    const range = editor && !editor.isDestroyed && !source ? getCommentRange(editor, thread.root.id) : null
    const locus = range && editor ? markdownLocusFromRange(editor, range.from, range.to) : null
    const ref = locus
      ? withPickLocus(baseRef, { ...locus, selection: fullText, text: fullText })
      : baseRef
    getPick()?.attach([ref])
  }

  const onDocCommentClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-comment-id]') : null
    const commentId = target?.getAttribute('data-comment-id')
    if (!commentId) return
    if (commentsOpen) {
      patchEditorCommentsUi(record.id, { activeId: commentId })
      return
    }
    const ids = collectCommentIdsAtElement(editor, target, commentId)
    const box = target?.getBoundingClientRect()
    const rect = box
      ? { top: box.top, bottom: box.bottom, left: box.left, right: box.right }
      : { top: event.clientY - 12, bottom: event.clientY + 12, left: event.clientX, right: event.clientX }
    setInlineEditTarget(null)
    setInlineComment({ kind: 'view', threadIds: ids, rect })
    patchEditorCommentsUi(record.id, { activeId: commentId })
  }

  return {
    commentsUi,
    commentsOpen,
    detachedCommentIds,
    orderedCommentThreads,
    commentAnchorTops,
    draftCommentTop,
    inlineComment,
    setInlineComment,
    startCommentFromSelection,
    selectCommentThread,
    askAiForComment,
    onDocCommentClick,
  }
}
