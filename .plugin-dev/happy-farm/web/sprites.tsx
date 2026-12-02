/** 开心农场 2D 手绘风格轻量 SVG 精灵：作物、虫子、水井、农夫。 */
import type { FarmerRole } from '../shared/types.ts'

export function CropSprite({ stage }: { stage: 'todo' | 'active' | 'verifying' | 'done' }) {
  if (stage === 'todo') {
    return (
      <svg viewBox="0 0 64 64" className="hf-sprite" aria-hidden="true">
        <ellipse cx="32" cy="52" rx="16" ry="5" fill="rgba(0,0,0,.28)" />
        <path d="M32 50 V34" stroke="#5cc464" strokeWidth="4" strokeLinecap="round" />
        <path d="M32 38 C22 36 18 28 24 24 C29 21 32 29 32 34 Z" fill="#6fe078" stroke="#2d6e35" strokeWidth="2" />
        <path d="M32 36 C42 34 46 26 40 22 C35 19 32 27 32 32 Z" fill="#89f08f" stroke="#2d6e35" strokeWidth="2" />
      </svg>
    )
  }
  if (stage === 'active') {
    return (
      <svg viewBox="0 0 64 64" className="hf-sprite" aria-hidden="true">
        <ellipse cx="32" cy="54" rx="18" ry="5.5" fill="rgba(0,0,0,.28)" />
        <path d="M32 52 V20" stroke="#48b354" strokeWidth="4.5" strokeLinecap="round" />
        <path d="M32 42 C18 42 12 31 20 26 C26 23 31 32 32 38 Z" fill="#58cb64" stroke="#245d2c" strokeWidth="2" />
        <path d="M32 36 C46 36 52 25 44 20 C38 17 33 26 32 32 Z" fill="#74e37d" stroke="#245d2c" strokeWidth="2" />
        <path d="M32 26 C24 20 24 11 32 10 C40 11 40 20 32 26 Z" fill="#94f59a" stroke="#245d2c" strokeWidth="2" />
      </svg>
    )
  }
  if (stage === 'verifying') {
    return (
      <svg viewBox="0 0 64 64" className="hf-sprite" aria-hidden="true">
        <ellipse cx="32" cy="54" rx="18" ry="5.5" fill="rgba(0,0,0,.28)" />
        <path d="M32 52 V24" stroke="#44ae50" strokeWidth="4.5" strokeLinecap="round" />
        <path d="M32 44 C18 44 14 34 21 30 C27 28 31 36 32 40 Z" fill="#58cb64" stroke="#245d2c" strokeWidth="2" />
        <path d="M32 40 C46 40 50 30 43 26 C37 24 33 32 32 36 Z" fill="#6fe078" stroke="#245d2c" strokeWidth="2" />
        <circle cx="32" cy="14" r="6" fill="#ff9cc2" stroke="#8a2c54" strokeWidth="1.8" />
        <circle cx="24" cy="20" r="6" fill="#ff9cc2" stroke="#8a2c54" strokeWidth="1.8" />
        <circle cx="40" cy="20" r="6" fill="#ff9cc2" stroke="#8a2c54" strokeWidth="1.8" />
        <circle cx="27" cy="28" r="5.5" fill="#ff9cc2" stroke="#8a2c54" strokeWidth="1.8" />
        <circle cx="37" cy="28" r="5.5" fill="#ff9cc2" stroke="#8a2c54" strokeWidth="1.8" />
        <circle cx="32" cy="21" r="6" fill="#ffd859" stroke="#996814" strokeWidth="1.8" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 64 64" className="hf-sprite is-ripe" aria-hidden="true">
      <ellipse cx="32" cy="54" rx="20" ry="6" fill="rgba(240,181,44,.34)" />
      <path d="M32 52 V26" stroke="#4aa844" strokeWidth="4.5" strokeLinecap="round" />
      <path d="M32 44 C16 44 13 33 21 30 C27 28 31 36 32 40 Z" fill="#63d66d" stroke="#245d2c" strokeWidth="2" />
      <path d="M32 42 C48 42 51 31 43 28 C37 26 33 34 32 38 Z" fill="#7be882" stroke="#245d2c" strokeWidth="2" />
      <g>
        {[0, 45, 90, 135, 180, 225, 270, 315].map((deg) => (
          <ellipse
            key={deg}
            cx="32"
            cy="11"
            rx="4.2"
            ry="8"
            fill="#ffd34d"
            stroke="#9c6811"
            strokeWidth="1.5"
            transform={`rotate(${deg} 32 22)`}
          />
        ))}
        <circle cx="32" cy="22" r="8.5" fill="#78421a" stroke="#42210b" strokeWidth="2" />
        <circle cx="29.5" cy="20" r="1.4" fill="#ffe794" />
        <circle cx="34.5" cy="20" r="1.4" fill="#ffe794" />
        <path d="M29 24.5 Q32 27 35 24.5" stroke="#ffe794" strokeWidth="1.5" fill="none" strokeLinecap="round" />
      </g>
    </svg>
  )
}

export function BugSprite({
  severity,
  fused,
  stage,
}: {
  severity?: string
  fused?: boolean
  stage: 'todo' | 'active' | 'verifying' | 'done'
}) {
  if (stage === 'done') {
    return (
      <svg viewBox="0 0 64 64" className="hf-sprite is-ripe" aria-hidden="true">
        <ellipse cx="32" cy="52" rx="16" ry="5" fill="rgba(87,201,106,.28)" />
        <path d="M32 14 L36 27 L49 31 L36 35 L32 48 L28 35 L15 31 L28 27 Z" fill="#89f09a" stroke="#277339" strokeWidth="2" />
        <circle cx="48" cy="18" r="4" fill="#ffe066" />
        <circle cx="17" cy="20" r="3" fill="#7ac9f8" />
      </svg>
    )
  }

  const shell = severity === 'P0' || fused ? '#e84c3d' : severity === 'P1' ? '#f09436' : '#c8b836'
  const dark = severity === 'P0' || fused ? '#6e1912' : severity === 'P1' ? '#703d0c' : '#574f10'

  return (
    <svg viewBox="0 0 64 64" className={`hf-sprite ${fused ? 'is-fused-anim' : 'is-bug-anim'}`} aria-hidden="true">
      <ellipse cx="32" cy="53" rx="18" ry="5.5" fill="rgba(0,0,0,.32)" />
      <path d="M18 34 L10 30 M16 42 L8 44 M20 48 L13 53" stroke={dark} strokeWidth="3" strokeLinecap="round" />
      <path d="M46 34 L54 30 M48 42 L56 44 M44 48 L51 53" stroke={dark} strokeWidth="3" strokeLinecap="round" />
      <path d="M27 22 Q22 12 16 14 M37 22 Q42 12 48 14" stroke={dark} strokeWidth="2.5" fill="none" strokeLinecap="round" />
      <circle cx="32" cy="25" r="9" fill="#2c2427" stroke={dark} strokeWidth="2" />
      <circle cx="28.5" cy="24" r="2.2" fill="#fff" />
      <circle cx="35.5" cy="24" r="2.2" fill="#fff" />
      <circle cx="29" cy="24" r="1" fill="#111" />
      <circle cx="36" cy="24" r="1" fill="#111" />
      <ellipse cx="32" cy="39" rx="15" ry="13" fill={shell} stroke={dark} strokeWidth="2.2" />
      <path d="M32 26 V52" stroke={dark} strokeWidth="2" />
      <circle cx="25" cy="36" r="2.6" fill={dark} />
      <circle cx="39" cy="36" r="2.6" fill={dark} />
      <circle cx="26" cy="44" r="2.2" fill={dark} />
      <circle cx="38" cy="44" r="2.2" fill={dark} />
      {stage === 'verifying' ? (
        <circle cx="49" cy="18" r="8" fill="#3fa8e8" stroke="#174d73" strokeWidth="2" />
      ) : null}
      {fused ? (
        <g>
          <circle cx="49" cy="16" r="9" fill="#ff3b30" stroke="#610c07" strokeWidth="2" />
          <path d="M49 11 V17 M49 20.5 V21.5" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" />
        </g>
      ) : null}
    </svg>
  )
}

export function WellSprite({ passed, running }: { passed: boolean | null; running?: boolean }) {
  const water = passed === false ? '#f06253' : '#4ec3ff'
  const roof = passed === false ? '#b84237' : '#a86538'
  return (
    <svg viewBox="0 0 64 64" className={`hf-sprite${running ? ' is-well-run' : ''}`} aria-hidden="true">
      <ellipse cx="32" cy="56" rx="22" ry="5.5" fill="rgba(0,0,0,.28)" />
      <rect x="16" y="20" width="4" height="24" rx="1.5" fill="#734525" />
      <rect x="44" y="20" width="4" height="24" rx="1.5" fill="#734525" />
      <path d="M10 23 L32 8 L54 23 Z" fill={roof} stroke="#4d2611" strokeWidth="2.2" strokeLinejoin="round" />
      <line x1="32" y1="22" x2="32" y2="33" stroke="#d8b98a" strokeWidth="2" />
      <rect x="27" y="30" width="10" height="8" rx="2" fill="#9c6334" stroke="#4d2a12" strokeWidth="1.5" />
      <rect x="14" y="39" width="36" height="16" rx="5" fill="#7c8791" stroke="#39414a" strokeWidth="2" />
      <ellipse cx="32" cy="40" rx="18" ry="5" fill="#96a3ae" stroke="#39414a" strokeWidth="2" />
      <ellipse cx="32" cy="40" rx="12" ry="3.2" fill={water} />
      {running ? (
        <g>
          <circle cx="22" cy="29" r="2.5" fill="#7ee0ff" />
          <circle cx="42" cy="27" r="3" fill="#7ee0ff" />
          <circle cx="32" cy="25" r="2" fill="#b8f0ff" />
        </g>
      ) : null}
    </svg>
  )
}

const ROLE_COLORS: Record<FarmerRole, { hat: string; shirt: string }> = {
  scout: { hat: '#e8c15a', shirt: '#49a6e8' },
  fixer: { hat: '#e8c15a', shirt: '#e6634f' },
  verifier: { hat: '#e8c15a', shirt: '#4cc9b0' },
  harvester: { hat: '#e8c15a', shirt: '#68cf6e' },
}

export function FarmerSprite({ role, busy, compact = false }: { role: FarmerRole; busy?: boolean; compact?: boolean }) {
  const palette = ROLE_COLORS[role]
  return (
    <svg
      viewBox="0 0 48 48"
      className={`hf-farmer-svg${compact ? ' is-compact' : ''}${busy ? ' is-working' : ''}`}
      aria-hidden="true"
    >
      <ellipse cx="24" cy="43" rx="11" ry="3.5" fill="rgba(0,0,0,.3)" />
      <rect x="16" y="25" width="16" height="14" rx="5" fill={palette.shirt} stroke="#1d242b" strokeWidth="2" />
      <rect x="18" y="32" width="12" height="9" rx="2.5" fill="#3a5980" stroke="#1d242b" strokeWidth="1.6" />
      <circle cx="24" cy="19" r="7.5" fill="#ffd9b3" stroke="#1d242b" strokeWidth="1.8" />
      <circle cx="21.5" cy="19" r="1.2" fill="#1d242b" />
      <circle cx="26.5" cy="19" r="1.2" fill="#1d242b" />
      <ellipse cx="24" cy="13" rx="13" ry="3.4" fill={palette.hat} stroke="#6b4b12" strokeWidth="1.8" />
      <path d="M17 13 C17 7 31 7 31 13 Z" fill={palette.hat} stroke="#6b4b12" strokeWidth="1.8" />
      <rect x="17" y="11" width="14" height="2" fill={palette.shirt} />
      {busy ? (
        <g>
          <circle cx="38" cy="10" r="6" fill="#fff" stroke="#2c3e50" strokeWidth="1.5" />
          <circle cx="35.5" cy="10" r="1.1" fill="#2c3e50" />
          <circle cx="38" cy="10" r="1.1" fill="#2c3e50" />
          <circle cx="40.5" cy="10" r="1.1" fill="#2c3e50" />
        </g>
      ) : null}
    </svg>
  )
}
