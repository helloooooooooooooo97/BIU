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

export const AgentStatusRing = memo(function AgentStatusRing({
  status,
  size,
  variant = 'avatar',
  className,
}: AgentStatusRingProps) {
  if (status === 'idle') return null

  const isMini = variant === 'mini'
  const miniSize = size ?? 12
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
    : undefined

  return (
    <span
      className={classes}
      style={style}
      data-agent-status={status}
      data-ring-variant={variant}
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
              strokeWidth={isMini ? 2.2 : 1.75}
              vectorEffect="non-scaling-stroke"
            />
            <circle
              className="agent-status-ring-arc"
              cx="12"
              cy="12"
              r={RING_RADIUS}
              stroke="currentColor"
              strokeWidth={isMini ? 2.2 : 1.85}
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
              strokeWidth={isMini ? 1.6 : 1.35}
              vectorEffect="non-scaling-stroke"
            />
            <circle
              className="agent-status-ring-arcs"
              cx="12"
              cy="12"
              r={RING_RADIUS}
              stroke="currentColor"
              strokeWidth={isMini ? 2.2 : 1.9}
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
            strokeWidth={isMini ? 2.2 : 1.8}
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
            strokeWidth={isMini ? 2.2 : 1.85}
            vectorEffect="non-scaling-stroke"
          />
        ) : null}
      </svg>
    </span>
  )
})
