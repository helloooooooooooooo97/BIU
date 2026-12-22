import type { SVGProps } from 'react'

/** Timeline / Gantt waterfall icon (16×16) for Trajectory views and workbench tabs. */
export function TimelineGanttIcon({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-icon="trajectory-timeline"
      className={className}
      {...props}
    >
      <path d="M2.5 2.75V13.25" />
      <path d="M5 4.75H9.5" />
      <path d="M6.75 8H12.75" />
      <path d="M9.25 11.25H13.5" />
    </svg>
  )
}
