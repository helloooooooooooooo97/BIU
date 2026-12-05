import { DismissableLayer } from '@radix-ui/react-dismissable-layer'
import { FocusScope } from '@radix-ui/react-focus-scope'
import { Portal } from '@radix-ui/react-portal'
import { useEffect, useRef, type CSSProperties, type ReactNode, type RefObject } from 'react'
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
  const closedRef = useRef(false)
  useEffect(() => {
    closedRef.current = false
  }, [open])

  const requestClose = () => {
    if (closedRef.current) return
    closedRef.current = true
    onOpenChange?.(false)
  }

  useEffect(() => {
    if (!open || !closeOnEscape || typeof window === 'undefined') return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.target !== event.currentTarget) return
      onEscapeKeyDown?.(event)
      if (event.defaultPrevented) return
      event.preventDefault()
      requestClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, closeOnEscape, onOpenChange, onEscapeKeyDown])

  if (!open || typeof document === 'undefined') return null

  return (
    <Portal container={container ?? overlayPortalRoot(anchor) ?? document.body} asChild>
      <div
        className={overlayClassName}
        style={{ zIndex: overlayZ(zIndex, anchor), ...overlayStyle }}
        role="presentation"
        onMouseDown={(event) => {
          if (closeOnOutside && event.target === event.currentTarget) requestClose()
        }}
      >
        <DismissableLayer
          asChild
          disableOutsidePointerEvents={false}
          onEscapeKeyDown={(event) => {
            onEscapeKeyDown?.(event)
            if (!closeOnEscape) event.preventDefault()
            else if (!event.defaultPrevented) {
              event.preventDefault()
              requestClose()
            }
          }}
          onPointerDownOutside={(event) => {
            if (!closeOnOutside) event.preventDefault()
            else requestClose()
          }}
          onFocusOutside={(event) => event.preventDefault()}
          onDismiss={() => {
            if (closeOnOutside || closeOnEscape) requestClose()
          }}
        >
          <FocusScope
            asChild
            loop={trapFocus}
            trapped={trapFocus}
            onMountAutoFocus={(event) => {
              if (!initialFocusRef?.current) return
              event.preventDefault()
              initialFocusRef.current.focus()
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
