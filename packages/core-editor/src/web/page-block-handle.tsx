import { useCallback, useEffect, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent } from 'react'
import type { Editor } from '@tiptap/core'
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChatBubbleLeftEllipsisIcon,
  LinkIcon,
  Square2StackIcon,
  TrashIcon,
} from '@heroicons/react/24/outline'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { getPick, rememberPickClipboard, type PickRef } from '@biu/core-pick/web'
import { useT } from '@biu/public-i18n/react'
import { pageBlockRecordId } from '../page-block-fence.ts'
import { EDITOR_I18N_NS } from './locales/index.ts'
import { pageResourcePath } from './editor-image.ts'
import { getBlockEditor } from './service.ts'
import {
  beginHandleDrag,
  deleteHandleBlock,
  duplicateHandleBlock,
  handleBlockAtPointer,
  handleLeftForBlock,
  isPointerInHandleCorridor,
  isSlideInnerBlock,
  visibleHandleEl,
  insertParagraphAfter,
  insertParagraphBefore,
  type HandleBlock,
} from './page-block-handle.ts'

const GRIP_H = 26
const HIDE_DELAY_MS = 200

type HandleTarget = HandleBlock & { top: number; left: number; height: number }

function parseHostRecordPath(raw: string): { collection: string; pageId: string } | null {
  const clean = raw.trim().replace(/^\/+/, '').replace(/\/+$/, '')
  if (!clean) return null
  const parts = clean.split('/')
  if (parts[0] === 'database' && parts.length >= 4 && parts[2] === 'record') {
    const col = parts[1]?.trim()
    const id = parts[3]?.trim()
    if (!col || !id) return null
    try {
      return { collection: `/${col}`, pageId: decodeURIComponent(id) }
    } catch {
      return { collection: `/${col}`, pageId: id }
    }
  }
  if (parts.length < 2) return null
  const collection = `/${parts[0]}`
  const pageId = parts[1]?.trim() ?? ''
  if (!pageId || collection === '/database') return null
  return { collection, pageId }
}

export function resolveHandleBlockPick(editor: Editor, target: HandleBlock): PickRef | null {
  if (target.node.type.name !== 'editorBlock') return null
  const blockId = String(target.node.attrs?.id || target.node.attrs?.blockId || '').trim()
  if (!blockId) return null
  const editorPath = pageResourcePath(editor)
  const hostEl = editor.view.dom.closest('[data-biu-path]')
  const host =
    parseHostRecordPath(editorPath) ??
    parseHostRecordPath(hostEl?.getAttribute('data-biu-path') ?? '')
  if (!host) return null
  const recordId = pageBlockRecordId(host.collection, host.pageId, blockId)
  const kind = String(target.node.attrs?.kind ?? '').trim()
  const plugin = String(target.node.attrs?.plugin ?? '').trim()
  const data = target.node.attrs?.data as Record<string, unknown> | undefined
  const spec = kind ? getBlockEditor()?.block(kind) : undefined
  const label = String(data?.title ?? '').trim() || spec?.label || kind || blockId
  return {
    kind: 'block',
    id: recordId,
    label,
    title: label,
    path: `/editor-blocks/${recordId}`,
    route: `/database/editor-blocks/record/${encodeURIComponent(recordId)}`,
    ...(plugin ? { plugin } : {}),
  }
}

function readTarget(editor: Editor, host: HTMLElement, clientX: number, clientY: number): HandleTarget | null {
  const found = handleBlockAtPointer(editor, clientX, clientY)
  if (!found) return null
  const raw = editor.view.nodeDOM(found.pos)
  const el = visibleHandleEl(raw instanceof Node ? raw : null)
  if (!el) return null
  const hostBox = host.getBoundingClientRect()
  const box = el.getBoundingClientRect()
  const alignEl = el.matches('[data-page-block=database]')
    ? el.querySelector<HTMLElement>('.tasks-toolbar') ?? el
    : el
  const alignTop = alignEl === el ? box.top : alignEl.getBoundingClientRect().top
  const contentBox = editor.view.dom.getBoundingClientRect()
  return {
    ...found,
    top: alignTop - hostBox.top,
    left: handleLeftForBlock({
      hostLeft: hostBox.left,
      contentLeft: contentBox.left,
      boxLeft: box.left,
      nested: isSlideInnerBlock(editor.state.doc, found.pos, found.node.type.name),
    }),
    height: Math.max(box.height, GRIP_H),
  }
}

function clearEditorDragging(editor: Editor) {
  editor.view.dragging = null
}

export function PageBlockHandle({ editor }: { editor: Editor }) {
  const t = useT(EDITOR_I18N_NS)
  const [target, setTarget] = useState<HandleTarget | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const targetRef = useRef<HandleTarget | null>(null)
  const dragged = useRef(false)
  const draggingRef = useRef(false)
  const gripRef = useRef<HTMLButtonElement | null>(null)
  const rafRef = useRef(0)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const hideTimer = useRef<number | undefined>(undefined)

  const hide = useCallback(() => {
    window.clearTimeout(hideTimer.current)
    hideTimer.current = undefined
    if (rafRef.current) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
    }
    targetRef.current = null
    setMenuOpen(false)
    setTarget(null)
  }, [])

  useEffect(() => {
    const root = editor.view.dom
    const wrap = root.closest('.page-editor')
    if (!(wrap instanceof HTMLElement)) return

    const cancelHide = () => {
      window.clearTimeout(hideTimer.current)
      hideTimer.current = undefined
    }
    const cancelRaf = () => {
      if (rafRef.current) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = 0
      }
    }
    const delayHide = () => {
      if (draggingRef.current) return
      cancelHide()
      hideTimer.current = window.setTimeout(() => {
        if (draggingRef.current) return
        targetRef.current = null
        setTarget(null)
        hideTimer.current = undefined
      }, HIDE_DELAY_MS)
    }

    let lastClientX = 0
    let lastClientY = 0
    const flushMove = () => {
      rafRef.current = 0
      if (draggingRef.current) return
      const next = readTarget(editor, wrap, lastClientX, lastClientY)
      if (!next) {
        delayHide()
        return
      }
      cancelHide()
      targetRef.current = next
      setTarget((prev) =>
        prev &&
        prev.pos === next.pos &&
        prev.top === next.top &&
        prev.left === next.left &&
        prev.height === next.height
          ? prev
          : next,
      )
    }

    const onMove = (event: MouseEvent) => {
      if (menuOpen || draggingRef.current) return
      if (!editor.isEditable) {
        delayHide()
        return
      }
      if (event.target instanceof Element && event.target.closest('.page-block-handle')) {
        cancelRaf()
        cancelHide()
        return
      }
      const cur = targetRef.current
      if (cur) {
        const hostBox = wrap.getBoundingClientRect()
        if (
          isPointerInHandleCorridor({
            clientX: event.clientX,
            clientY: event.clientY,
            hostLeft: hostBox.left,
            hostTop: hostBox.top,
            handleLeft: cur.left,
            handleTop: cur.top,
            handleHeight: cur.height,
          })
        ) {
          cancelRaf()
          cancelHide()
          return
        }
      }
      lastClientX = event.clientX
      lastClientY = event.clientY
      if (!rafRef.current) rafRef.current = window.requestAnimationFrame(flushMove)
    }

    const onLeave = (event: MouseEvent) => {
      if (menuOpen || draggingRef.current) return
      const to = event.relatedTarget
      if (to instanceof Node && wrap.contains(to)) return
      cancelRaf()
      delayHide()
    }

    const onWindowDragEnd = () => {
      draggingRef.current = false
      if (gripRef.current) gripRef.current.style.pointerEvents = ''
    }

    wrap.addEventListener('mousemove', onMove)
    wrap.addEventListener('mouseleave', onLeave)
    window.addEventListener('dragend', onWindowDragEnd)
    return () => {
      cancelHide()
      cancelRaf()
      wrap.removeEventListener('mousemove', onMove)
      wrap.removeEventListener('mouseleave', onLeave)
      window.removeEventListener('dragend', onWindowDragEnd)
    }
  }, [editor, menuOpen])

  if (!target || !editor.isEditable) return null

  const run = (fn: () => void) => (event: ReactMouseEvent) => {
    event.preventDefault()
    fn()
    hide()
  }

  const onDragStart = (event: DragEvent) => {
    dragged.current = true
    draggingRef.current = true
    window.clearTimeout(hideTimer.current)
    hideTimer.current = undefined
    if (rafRef.current) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
    }
    setMenuOpen(false)
    if (!beginHandleDrag(editor, target.pos, event.dataTransfer)) {
      draggingRef.current = false
      return
    }
    // Defer disabling pointer-events to next frame so HTML5 drag initiation completes cleanly,
    // while preventing the floating grip from intercepting dragover/drop over nested column rails.
    window.requestAnimationFrame(() => {
      if (draggingRef.current && gripRef.current) {
        gripRef.current.style.pointerEvents = 'none'
      }
    })
  }

  const onDragEnd = () => {
    draggingRef.current = false
    if (gripRef.current) gripRef.current.style.pointerEvents = ''
    // PageBlockHandle sits outside `editor.view.dom`, so native `dragend` on this button does not
    // bubble through `.tiptap` — forward `dragend` so `prosemirror-dropcursor` clears immediately
    // instead of leaving a ghost line for 5 seconds when a drag is cancelled.
    if (!editor.isDestroyed) {
      try {
        editor.view.dom.dispatchEvent(new Event('dragend', { bubbles: false }))
      } catch {
        /* ignore */
      }
    }
    const activeDragging = editor.view.dragging
    window.setTimeout(() => {
      if (!editor.isDestroyed && editor.view.dragging === activeDragging) {
        clearEditorDragging(editor)
      }
    }, 50)
  }

  const onGripClick = (event: ReactMouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    if (dragged.current) {
      dragged.current = false
      return
    }
    setMenuOpen((open) => !open)
  }

  const blockPick = resolveHandleBlockPick(editor, target)

  const quoteBlockToChat = () => {
    if (!blockPick) return
    getPick()?.attach([blockPick])
  }

  const copyBlockRef = () => {
    if (!blockPick) return
    const url =
      typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
        ? `${window.location.origin}${blockPick.route}`
        : blockPick.route
    rememberPickClipboard(url, [blockPick])
    void copyTextToClipboard(url)
  }

  return (
    <div
      className="page-block-handle"
      style={{ transform: `translate3d(${target.left}px, ${target.top}px, 0)`, height: target.height }}
      data-testid="page-block-handle"
    >
      <button
        ref={gripRef}
        type="button"
        className="page-block-handle-grip"
        draggable
        aria-label={t('handle.gripAria')}
        data-testid="page-block-handle-grip"
        onClick={onGripClick}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
      >
        <span className="page-block-handle-dots" aria-hidden />
      </button>
      {menuOpen ? (
        <HeadlessDismiss onDismiss={() => setMenuOpen(false)} insideRef={menuRef}>
          <div
            ref={menuRef}
            className="page-block-handle-menu"
            role="menu"
            data-testid="page-block-handle-menu"
          >
            {blockPick ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="page-block-handle-quote"
                  onMouseDown={run(quoteBlockToChat)}
                >
                  <ChatBubbleLeftEllipsisIcon aria-hidden className="size-[14px]" />
                  {t('handle.quoteToChat')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="page-block-handle-copy-ref"
                  onMouseDown={run(copyBlockRef)}
                >
                  <LinkIcon aria-hidden className="size-[14px]" />
                  {t('handle.copyRef')}
                </button>
              </>
            ) : null}
            <button type="button" role="menuitem" onMouseDown={run(() => insertParagraphBefore(editor, target.pos))}>
              <ArrowUpIcon aria-hidden className="size-[14px]" />
              {t('handle.insertAbove')}
            </button>
            <button type="button" role="menuitem" onMouseDown={run(() => insertParagraphAfter(editor, target.pos, target.node))}>
              <ArrowDownIcon aria-hidden className="size-[14px]" />
              {t('handle.insertBelow')}
            </button>
            <button type="button" role="menuitem" onMouseDown={run(() => duplicateHandleBlock(editor, target.pos, target.node))}>
              <Square2StackIcon aria-hidden className="size-[14px]" />
              {t('handle.duplicate')}
            </button>
            <button type="button" role="menuitem" onMouseDown={run(() => deleteHandleBlock(editor, target.pos, target.node))}>
              <TrashIcon aria-hidden className="size-[14px]" />
              {t('handle.delete')}
            </button>
          </div>
        </HeadlessDismiss>
      ) : null}
    </div>
  )
}
