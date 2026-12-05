import {
  autoUpdate,
  flip as flipMiddleware,
  offset as offsetMiddleware,
  shift as shiftMiddleware,
  size as sizeMiddleware,
  useFloating,
  type Middleware,
} from '@floating-ui/react-dom'
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'

export type FloatingPlacement =
  | 'bottom'
  | 'bottom-start'
  | 'bottom-end'
  | 'top'
  | 'top-start'
  | 'top-end'
  | 'right'
  | 'right-start'
  | 'left'
  | 'left-start'

export type FloatingPosition = {
  top: number
  left: number
  maxHeight: number
  maxWidth: number
  placement: FloatingPlacement
}

export type UseFloatingPositionOptions = {
  placement?: FloatingPlacement
  offset?: number
  padding?: number
  flip?: boolean
  shift?: boolean
  fallbackWidth?: number
  fallbackHeight?: number
  enabled?: boolean
}

export function useFloatingPosition(
  anchor: Element | null,
  floatingRef: RefObject<HTMLElement | null>,
  opts: UseFloatingPositionOptions = {},
): FloatingPosition & { anchorWidth: number } {
  const { placement = 'bottom-start', offset = 6, padding = 8, flip = true, shift = true, fallbackWidth = 220, enabled = true } = opts
  const [metrics, setMetrics] = useState({ maxHeight: 360, maxWidth: 400, anchorWidth: fallbackWidth })
  const anchorWidthRef = useRef(fallbackWidth)

  const middleware = useMemo<Middleware[]>(
    () => [
      offsetMiddleware(offset),
      ...(flip ? [flipMiddleware({ padding })] : []),
      ...(shift ? [shiftMiddleware({ padding })] : []),
      sizeMiddleware({
        padding,
        apply({ availableWidth, availableHeight, rects }) {
          const maxHeight = Math.round(Math.max(80, availableHeight))
          const maxWidth = Math.round(Math.max(120, availableWidth))
          const anchorWidth = Math.round(rects.reference.width)
          anchorWidthRef.current = anchorWidth
          setMetrics((p) => (p.maxHeight === maxHeight && p.maxWidth === maxWidth && p.anchorWidth === anchorWidth ? p : { maxHeight, maxWidth, anchorWidth }))
        },
      }),
    ],
    [flip, offset, padding, shift],
  )

  const active = enabled && Boolean(anchor)
  const { x, y, placement: resolved, refs } = useFloating({
    open: active,
    placement,
    strategy: 'fixed',
    whileElementsMounted: autoUpdate,
    middleware,
  })

  useLayoutEffect(() => {
    refs.setReference(active ? anchor : null)
    refs.setFloating(active ? floatingRef.current : null)
    const w = active && anchor ? Math.round(anchor.getBoundingClientRect().width) : 0
    if (w > 0 && anchorWidthRef.current !== w) {
      anchorWidthRef.current = w
      setMetrics((p) => (p.anchorWidth === w ? p : { ...p, anchorWidth: w }))
    }
  })

  const normalized: FloatingPlacement = resolved === 'left-end' ? 'left-start' : resolved === 'right-end' ? 'right-start' : resolved
  return { top: Math.round(y), left: Math.round(x), ...metrics, placement: normalized }
}
