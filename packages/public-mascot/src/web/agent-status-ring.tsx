import './agent-status-ring.css'
import { memo, type CSSProperties } from 'react'

export type AgentActivityState = 'idle' | 'working' | 'waiting' | 'review' | 'error'

export type AgentStatusRingVariant = 'avatar' | 'mini'

export type AgentStatusRingProps = {
  status: AgentActivityState
  size?: number
  variant?: AgentStatusRingVariant
  className?: string
}

const RING_RADIUS = 10.6
const RING_CIRCUMFERENCE = Number((2 * Math.PI * RING_RADIUS).toFixed(2)) // 66.6
const WORKING_ARC = Number(((220 / 360) * RING_CIRCUMFERENCE).toFixed(2)) // 40.7
const WORKING_GAP = Number((RING_CIRCUMFERENCE - WORKING_ARC).toFixed(2)) // 25.9
const WAITING_ARC = Number(((120 / 360) * RING_CIRCUMFERENCE).toFixed(2)) // 22.2
const WAITING_GAP = Number((RING_CIRCUMFERENCE / 2 - WAITING_ARC).toFixed(2)) // 11.1

export function resolveMascotStatus(status?: AgentActivityState, busy?: boolean): AgentActivityState {
  return status ?? (busy ? 'working' : 'idle')
}

export type StatusRingMetrics = {
  insetPx: number
  strokeScale: number
}

/**
 * Computes proportional orbital ring outset and stroke scale for any mascot size.
 * Anchored to the 16px sidebar ratio (inset 3px => ringBox 22px, 1.375x mascot) so
 * larger avatars (32px / 48px / 56px / 64px / 78px) never collide with the ring.
 */
export function resolveStatusRingMetrics(size?: number, isMini = false): StatusRingMetrics {
  if (isMini) return { insetPx: 0, strokeScale: 1 }
  if (!size || !Number.isFinite(size) || size <= 18) {
    return { insetPx: 3, strokeScale: 1 }
  }
  const insetPx = Math.max(3, Math.ceil(size * 0.1875))
  const strokeScale = size <= 32 ? 1 : Number((1 + Math.min(1.1, (size - 32) / 48)).toFixed(2))
  return { insetPx, strokeScale }
}

export const AgentStatusRing = memo(function AgentStatusRing({
  status,
  size,
  variant = 'avatar',
  className,
}: AgentStatusRingProps) {
  if (status === 'idle') return null

  const isMini = variant === 'mini'
  const miniSize = size ?? 12
  const { insetPx, strokeScale } = resolveStatusRingMetrics(size, isMini)
  const scaledStroke = (base: number) =>
    strokeScale === 1 ? base : Number((base * strokeScale).toFixed(2))
  const classes = [
    'sidebar-mascot-status',
    'agent-status-ring',
    `is-${status}`,
    isMini ? 'is-mini' : null,
    className,
  ]
    .filter(Boolean)
    .join(' ')

  const style: CSSProperties | undefined = isMini
    ? { width: miniSize, height: miniSize }
    : insetPx > 3
      ? { top: -insetPx, right: -insetPx, bottom: -insetPx, left: -insetPx }
      : undefined

  return (
    <span
      className={classes}
      style={style}
      data-agent-status={status}
      data-ring-variant={variant}
      data-ring-inset={isMini ? undefined : insetPx}
      aria-hidden="true"
    >
      <svg
        className="agent-status-ring-svg"
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
      >
        {status === 'working' ? (
          <>
            <circle
              className="agent-status-ring-track"
              cx="12"
              cy="12"
              r={RING_RADIUS}
              stroke="currentColor"
              strokeOpacity="0.18"
              strokeWidth={isMini ? 2.2 : scaledStroke(1.75)}
              vectorEffect="non-scaling-stroke"
            />
            <circle
              className="agent-status-ring-arc"
              cx="12"
              cy="12"
              r={RING_RADIUS}
              stroke="currentColor"
              strokeWidth={isMini ? 2.2 : scaledStroke(1.85)}
              strokeLinecap="round"
              strokeDasharray={`${WORKING_ARC} ${WORKING_GAP}`}
              transform="rotate(-90 12 12)"
              vectorEffect="non-scaling-stroke"
            />
          </>
        ) : null}

        {status === 'waiting' ? (
          <>
            <circle
              className="agent-status-ring-ripple"
              cx="12"
              cy="12"
              r={RING_RADIUS}
              stroke="currentColor"
              strokeWidth={isMini ? 1.6 : scaledStroke(1.35)}
              vectorEffect="non-scaling-stroke"
            />
            <circle
              className="agent-status-ring-arcs"
              cx="12"
              cy="12"
              r={RING_RADIUS}
              stroke="currentColor"
              strokeWidth={isMini ? 2.2 : scaledStroke(1.9)}
              strokeLinecap="round"
              strokeDasharray={`${WAITING_ARC} ${WAITING_GAP}`}
              transform="rotate(-60 12 12)"
              vectorEffect="non-scaling-stroke"
            />
          </>
        ) : null}

        {status === 'review' ? (
          <circle
            className="agent-status-ring-sweep"
            cx="12"
            cy="12"
            r={RING_RADIUS}
            stroke="currentColor"
            strokeWidth={isMini ? 2.2 : scaledStroke(1.8)}
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            transform="rotate(-90 12 12)"
            vectorEffect="non-scaling-stroke"
          />
        ) : null}

        {status === 'error' ? (
          <circle
            className="agent-status-ring-solid"
            cx="12"
            cy="12"
            r={RING_RADIUS}
            stroke="currentColor"
            strokeWidth={isMini ? 2.2 : scaledStroke(1.85)}
            vectorEffect="non-scaling-stroke"
          />
        ) : null}
      </svg>
    </span>
  )
})
