import './chat-dock.css'
import { useEffect, useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { autoUpdate, computePosition, flip, offset, shift, type VirtualElement } from '@floating-ui/dom'
import { ChatBubbleLeftRightIcon } from '@heroicons/react/24/outline'
import { bindHotkeys } from '@biu/biu-ui/hotkeys'
import { OVERLAY_Z, overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { getPick, textPickFromPlain } from '@biu/core-pick/web'
import { useT } from '@biu/public-i18n/react'
import { CHAT_I18N_NS } from './locales/index.ts'

function chatTextRange(): Range | null {
  if (typeof document === 'undefined') return null
  if (document.documentElement.classList.contains('pick-mode')) return null
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null
  const node = sel.anchorNode
  const el = node instanceof Element ? node : node?.parentElement
  if (!el?.closest('.chat-stage')) return null
  if (el.closest('.chat-composer-dock')) return null
  if (!sel.toString().trim()) return null
  return sel.getRangeAt(0)
}

function sendChatSelection() {
  const range = chatTextRange()
  const text = range ? window.getSelection()?.toString() ?? '' : ''
  const ref = textPickFromPlain(window.location.pathname, text)
  if (!ref) return
  getPick()?.attach([ref])
  window.getSelection()?.removeAllRanges()
}

export function ChatSelectBubble() {
  const t = useT(CHAT_I18N_NS)
  const [selectionRange, setSelectionRange] = useState<Range | null>(null)
  const [box, setBox] = useState<{ top: number; left: number } | null>(null)
  const [bubbleEl, setBubbleEl] = useState<HTMLButtonElement | null>(null)

  useEffect(() => {
    const sync = () => {
      const range = chatTextRange()
      if (!range) {
        setSelectionRange(null)
        setBox(null)
        return
      }
      const rect = range.getBoundingClientRect()
      if (!rect.width && !rect.height) {
        setSelectionRange(null)
        setBox(null)
        return
      }
      setSelectionRange(range)
      setBox((prev) =>
        prev ?? {
          top: Math.max(8, Math.round(rect.top - 40)),
          left: Math.max(8, Math.round(rect.left + rect.width / 2 - 36)),
        },
      )
    }
    const unbindHotkeys = bindHotkeys(window, {
      'Mod+l': (event) => {
        if (!chatTextRange()) return
        event.preventDefault()
        sendChatSelection()
        setSelectionRange(null)
        setBox(null)
      },
    })
    document.addEventListener('selectionchange', sync)
    document.addEventListener('mouseup', sync)
    window.addEventListener('scroll', sync, true)
    window.addEventListener('resize', sync)
    return () => {
      document.removeEventListener('selectionchange', sync)
      document.removeEventListener('mouseup', sync)
      window.removeEventListener('scroll', sync, true)
      window.removeEventListener('resize', sync)
      unbindHotkeys()
    }
  }, [])

  useLayoutEffect(() => {
    if (!selectionRange || !bubbleEl) return
    let active = true
    const virtualRef: VirtualElement = {
      getBoundingClientRect: () => selectionRange.getBoundingClientRect(),
    }
    const update = () => {
      void computePosition(virtualRef, bubbleEl, {
        placement: 'top',
        strategy: 'fixed',
        middleware: [offset(8), flip({ padding: 8 }), shift({ padding: 8 })],
      }).then(({ x, y }) => {
        if (!active) return
        setBox({ top: Math.round(y), left: Math.round(x) })
      })
    }
    const cleanup = autoUpdate(virtualRef, bubbleEl, update)
    return () => {
      active = false
      cleanup()
    }
  }, [bubbleEl, selectionRange])

  if (!selectionRange || !box || typeof document === 'undefined') return null
  return createPortal(
    <button
      ref={setBubbleEl}
      type="button"
      className="chat-select-bubble"
      title={t('selectBubble.addToSession')}
      aria-label={t('selectBubble.addToSession')}
      data-testid="chat-select-bubble"
      style={{ top: box.top, left: box.left, transform: 'none', zIndex: overlayZ(OVERLAY_Z.menu) }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        sendChatSelection()
        setSelectionRange(null)
        setBox(null)
      }}
    >
      <ChatBubbleLeftRightIcon className="chat-select-bubble-icon" aria-hidden />
      <span className="chat-select-bubble-key">⌘L</span>
    </button>,
    overlayPortalRoot() ?? document.body,
  )
}
