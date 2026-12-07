/**
 * Shared accessibility hook for BIU Island modals:
 * - Closes on Escape (ignoring IME composition events)
 * - Captures previously focused element before open and restores focus on close/unmount
 * - Traps Tab / Shift+Tab focus within focusable descendants inside containerRef
 */
import { useEffect, useRef, type RefObject } from 'react'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(', ')

function isElementVisible(el: HTMLElement): boolean {
  if (el.hidden) return false
  if (el.getAttribute('aria-hidden') === 'true') return false
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  }
  return true
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
  return nodes.filter((el) => !el.hasAttribute('disabled') && isElementVisible(el))
}

export interface UseModalA11yOptions {
  open: boolean
  onClose: () => void
  containerRef: RefObject<HTMLElement | null>
}

export function useModalA11y({ open, onClose, containerRef }: UseModalA11yOptions): void {
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const previousFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!open) return

    const active = document.activeElement
    previousFocusRef.current = active instanceof HTMLElement ? active : null

    const container = containerRef.current
    if (container && !container.contains(document.activeElement)) {
      const focusables = getFocusableElements(container)
      if (focusables.length > 0) {
        focusables[0].focus()
      } else {
        if (!container.hasAttribute('tabindex')) {
          container.setAttribute('tabindex', '-1')
        }
        container.focus()
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      // Ignore IME composition keystrokes (e.g. dismissing a CJK candidate box)
      if (event.isComposing || event.keyCode === 229) return

      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current()
        return
      }

      if (event.key === 'Tab') {
        const root = containerRef.current
        if (!root) return
        const focusables = getFocusableElements(root)
        if (focusables.length === 0) {
          event.preventDefault()
          root.focus()
          return
        }

        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        const current = document.activeElement instanceof HTMLElement ? document.activeElement : null

        if (event.shiftKey) {
          if (!current || !root.contains(current) || current === first || current === root) {
            event.preventDefault()
            last.focus()
          }
        } else {
          if (!current || !root.contains(current) || current === last) {
            event.preventDefault()
            first.focus()
          }
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)

    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      const prev = previousFocusRef.current
      previousFocusRef.current = null
      if (prev && prev.isConnected && typeof prev.focus === 'function') {
        prev.focus()
      }
    }
  }, [open, containerRef])
}
