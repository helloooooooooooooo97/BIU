import { DismissableLayer } from '@radix-ui/react-dismissable-layer'
import { FocusScope } from '@radix-ui/react-focus-scope'
import { Portal } from '@radix-ui/react-portal'
import {
  useCallback,
  useEffect,
  useRef,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react'
import { overlayPortalRoot, overlayZ } from './overlay-portal.ts'

export type HeadlessDialogProps = {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  role?: 'dialog' | 'alertdialog'
  trapFocus?: boolean
  closeOnEscape?: boolean
  closeOnOutside?: boolean
  initialFocusRef?: RefObject<HTMLElement | null>
  overlayClassName?: string
  overlayStyle?: CSSProperties
  contentClassName?: string
  contentStyle?: CSSProperties
  zIndex?: number
  anchor?: Element | null
  container?: HTMLElement | null
  'aria-label'?: string
  'aria-labelledby'?: string
  'aria-describedby'?: string
  'data-testid'?: string
  onEscapeKeyDown?: (event: KeyboardEvent) => void
  children: ReactNode
}

/**
 * Shared accessible modal primitive built on Radix FocusScope + DismissableLayer + Portal,
 * preserving BIU's `overlayPortalRoot()` and `overlayZ()` stacking layers.
 */
export function HeadlessDialog({
  open = true,
  onOpenChange,
  role = 'dialog',
  trapFocus = true,
  closeOnEscape = true,
  closeOnOutside = true,
  initialFocusRef,
  overlayClassName,
  overlayStyle,
  contentClassName,
  contentStyle,
  zIndex = 260,
  anchor = null,
  container,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  'data-testid': testId,
  onEscapeKeyDown,
  children,
}: HeadlessDialogProps) {
  const onOpenChangeRef = useRef(onOpenChange)
  const onEscapeKeyDownRef = useRef(onEscapeKeyDown)
  const closedRef = useRef(false)

  useEffect(() => {
    onOpenChangeRef.current = onOpenChange
  }, [onOpenChange])

  useEffect(() => {
    onEscapeKeyDownRef.current = onEscapeKeyDown
  }, [onEscapeKeyDown])

  useEffect(() => {
    closedRef.current = false
  }, [open])

  const requestClose = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    onOpenChangeRef.current?.(false)
  }, [])

  // Radix DismissableLayer listens on ownerDocument; bridge window-dispatched Escape events too
  // (e.g. `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))` in tests/hosts).
  useEffect(() => {
    if (!open || !closeOnEscape || typeof window === 'undefined') return
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (event.target !== event.currentTarget) return
      onEscapeKeyDownRef.current?.(event)
      if (event.defaultPrevented) return
      event.preventDefault()
      requestClose()
    }
    window.addEventListener('keydown', onWindowKeyDown, true)
    return () => window.removeEventListener('keydown', onWindowKeyDown, true)
  }, [open, closeOnEscape, requestClose])

  if (!open || typeof document === 'undefined') return null

  const portalContainer = container ?? overlayPortalRoot(anchor) ?? document.body
  const resolvedZ = overlayZ(zIndex, anchor)

  return (
    <Portal container={portalContainer} asChild>
      <div
        className={overlayClassName}
        style={{ zIndex: resolvedZ, ...overlayStyle }}
        role="presentation"
        onMouseDown={(event) => {
          if (closeOnOutside && event.target === event.currentTarget) {
            requestClose()
          }
        }}
      >
        <DismissableLayer
          asChild
          disableOutsidePointerEvents={false}
          onEscapeKeyDown={(event) => {
            onEscapeKeyDownRef.current?.(event)
            if (!closeOnEscape) {
              event.preventDefault()
            } else if (!event.defaultPrevented) {
              event.preventDefault()
              requestClose()
            }
          }}
          onPointerDownOutside={(event) => {
            if (!closeOnOutside) {
              event.preventDefault()
            } else {
              requestClose()
            }
          }}
          onFocusOutside={(event) => {
            event.preventDefault()
          }}
          onDismiss={() => {
            if (closeOnOutside || closeOnEscape) {
              requestClose()
            }
          }}
        >
          <FocusScope
            asChild
            loop={trapFocus}
            trapped={trapFocus}
            onMountAutoFocus={(event) => {
              if (initialFocusRef?.current) {
                event.preventDefault()
                initialFocusRef.current.focus()
              }
            }}
          >
            <section
              className={contentClassName}
              style={contentStyle}
              role={role}
              aria-modal="true"
              aria-label={ariaLabel}
              aria-labelledby={ariaLabelledBy}
              aria-describedby={ariaDescribedBy}
              data-testid={testId}
              onMouseDown={(event) => event.stopPropagation()}
            >
              {children}
            </section>
          </FocusScope>
        </DismissableLayer>
      </div>
    </Portal>
  )
}
