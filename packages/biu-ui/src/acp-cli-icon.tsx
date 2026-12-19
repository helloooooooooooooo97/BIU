import { useId } from 'react'

export type AcpCliIconKey = 'gemini' | 'claude-code' | 'codex' | 'cursor' | 'agy' | 'opencode' | 'default'

export function resolveAcpCliIconKey(preset?: string | null, command?: string | null): AcpCliIconKey {
  const p = String(preset ?? '').trim().toLowerCase()
  if (p === 'gemini') return 'gemini'
  if (p === 'claude-code' || p === 'claude') return 'claude-code'
  if (p === 'codex' || p === 'openai') return 'codex'
  if (p === 'cursor') return 'cursor'
  if (p === 'agy' || p === 'antigravity') return 'agy'
  if (p === 'opencode') return 'opencode'

  const cmd = String(command ?? '').trim().toLowerCase()
  const base = cmd.split(/[\\/]/).pop() ?? cmd
  if (base === 'gemini' || cmd.includes('gemini-cli')) return 'gemini'
  if (cmd.includes('claude-code') || base === 'claude') return 'claude-code'
  if (cmd.includes('codex-acp') || base === 'codex') return 'codex'
  if (base === 'cursor-agent' || base === 'agent') return 'cursor'
  if (base === 'agy' || base === 'antigravity') return 'agy'
  if (base === 'opencode') return 'opencode'
  return 'default'
}

export function AcpCliIcon({
  preset,
  command,
  size = 14,
  className = '',
}: {
  preset?: string | null
  command?: string | null
  size?: number
  className?: string
}) {
  const uid = useId().replace(/:/g, '')
  const key = resolveAcpCliIconKey(preset, command)
  const cls = `inline-block shrink-0 ${className}`.trim()

  if (key === 'gemini') {
    const gid = `biu-gemini-${uid}`
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={cls}
        data-acp-icon="gemini"
      >
        <defs>
          <linearGradient id={gid} x1="2" y1="22" x2="22" y2="2" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#1C7DF7" />
            <stop offset="48%" stopColor="#7C5CFF" />
            <stop offset="100%" stopColor="#D96570" />
          </linearGradient>
        </defs>
        <path
          d="M12 1.5C12.35 7.45 16.55 11.65 22.5 12C16.55 12.35 12.35 16.55 12 22.5C11.65 16.55 7.45 12.35 1.5 12C7.45 11.65 11.65 7.45 12 1.5Z"
          fill={`url(#${gid})`}
        />
      </svg>
    )
  }

  if (key === 'agy') {
    const gid = `biu-agy-${uid}`
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={cls}
        data-acp-icon="agy"
      >
        <defs>
          <linearGradient id={gid} x1="3" y1="21" x2="21" y2="3" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#4285F4" />
            <stop offset="38%" stopColor="#34A853" />
            <stop offset="70%" stopColor="#FBBC05" />
            <stop offset="100%" stopColor="#EA4335" />
          </linearGradient>
        </defs>
        <path
          d="M12 2.5C14.1 2.5 15.8 4.4 17.5 9.1L21.3 19.6C21.65 20.55 20.75 21.45 19.8 21.05C17.25 19.95 15.15 16.5 12 16.5C8.85 16.5 6.75 19.95 4.2 21.05C3.25 21.45 2.35 20.55 2.7 19.6L6.5 9.1C8.2 4.4 9.9 2.5 12 2.5Z"
          fill={`url(#${gid})`}
        />
      </svg>
    )
  }

  if (key === 'claude-code') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={cls}
        data-acp-icon="claude-code"
      >
        <g stroke="#D97757" strokeWidth="2.35" strokeLinecap="round">
          <line x1="12" y1="2.4" x2="12" y2="21.6" />
          <line x1="2.4" y1="12" x2="21.6" y2="12" />
          <line x1="5.2" y1="5.2" x2="18.8" y2="18.8" />
          <line x1="18.8" y1="5.2" x2="5.2" y2="18.8" />
          <line x1="8.3" y1="3.1" x2="15.7" y2="20.9" strokeWidth="1.9" />
          <line x1="3.1" y1="15.7" x2="20.9" y2="8.3" strokeWidth="1.9" />
        </g>
        <circle cx="12" cy="12" r="2.9" fill="#D97757" />
      </svg>
    )
  }

  if (key === 'codex') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={cls}
        data-acp-icon="codex"
      >
        <path d="M10.2 5.2a4.3 4.3 0 0 1 7.6 1.6 4.3 4.3 0 0 1 1.8 7.5 4.3 4.3 0 0 1-5.8 5.4 4.3 4.3 0 0 1-7.6-1.6 4.3 4.3 0 0 1-1.8-7.5 4.3 4.3 0 0 1 5.8-5.4Z" />
        <path d="M9.6 10.6 12 9.2l2.4 1.4v2.8L12 14.8l-2.4-1.4z" />
        <path d="M12 9.2V4.7M14.4 10.6l3.9-2.2M14.4 13.4l3.9 2.2M12 14.8v4.5M9.6 13.4l-3.9 2.2M9.6 10.6 5.7 8.4" />
      </svg>
    )
  }

  if (key === 'cursor') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={cls}
        data-acp-icon="cursor"
      >
        <path d="M12 1.8 21 7v10l-9 5.2L3 17V7l9-5.2Z" fill="currentColor" fillOpacity="0.18" />
        <path d="M12 1.8 21 7l-9 5.2L3 7l9-5.2Z" fill="currentColor" fillOpacity="0.92" />
        <path d="M12 12.2 21 7v10l-9 5.2V12.2Z" fill="currentColor" fillOpacity="0.52" />
        <path d="M12 12.2 3 7v10l9 5.2V12.2Z" fill="currentColor" fillOpacity="0.34" />
        <path d="M12 7.1 17.8 10.4 12 13.8 6.2 10.4 12 7.1Z" fill="currentColor" />
      </svg>
    )
  }

  if (key === 'opencode') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={cls}
        data-acp-icon="opencode"
      >
        <rect x="3" y="3" width="18" height="18" rx="3.5" stroke="currentColor" strokeWidth="2.4" />
        <rect x="8.5" y="8.5" width="7" height="7" rx="1" fill="currentColor" fillOpacity="0.88" />
      </svg>
    )
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cls}
      data-acp-icon="default"
    >
      <path d="m6 8 4 4-4 4" />
      <path d="M12 16h6" />
    </svg>
  )
}
