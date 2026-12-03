/** 乐高研发星球像素积木风轻量 SVG 图标（用于详情卡、弹窗与无 WebGL2 回退视图）。 */
import type { FarmerRole } from '../shared/types.ts'

export function CropSprite({ stage }: { stage: 'todo' | 'active' | 'verifying' | 'done' }) {
  if (stage === 'todo') {
    return (
      <svg viewBox="0 0 32 32" className="hf-sprite" shapeRendering="crispEdges" aria-hidden="true">
        <rect x="6" y="24" width="20" height="4" fill="#6f4627" />
        <rect x="14" y="16" width="4" height="8" fill="#16a34a" />
        <rect x="8" y="12" width="6" height="4" fill="#4ade80" />
        <rect x="18" y="10" width="6" height="4" fill="#86efac" />
      </svg>
    )
  }
  if (stage === 'active') {
    return (
      <svg viewBox="0 0 32 32" className="hf-sprite" shapeRendering="crispEdges" aria-hidden="true">
        <rect x="6" y="25" width="20" height="4" fill="#6f4627" />
        <rect x="14" y="9" width="4" height="16" fill="#16a34a" />
        <rect x="7" y="16" width="7" height="4" fill="#22c55e" />
        <rect x="18" y="13" width="7" height="4" fill="#4ade80" />
        <rect x="11" y="6" width="10" height="5" fill="#86efac" />
      </svg>
    )
  }
  if (stage === 'verifying') {
    return (
      <svg viewBox="0 0 32 32" className="hf-sprite" shapeRendering="crispEdges" aria-hidden="true">
        <rect x="6" y="25" width="20" height="4" fill="#4b382f" />
        <rect x="14" y="14" width="4" height="11" fill="#16a34a" />
        <rect x="12" y="4" width="8" height="4" fill="#f472b6" />
        <rect x="12" y="12" width="8" height="4" fill="#f472b6" />
        <rect x="8" y="8" width="4" height="4" fill="#f472b6" />
        <rect x="20" y="8" width="4" height="4" fill="#f472b6" />
        <rect x="12" y="8" width="8" height="4" fill="#facc15" />
        <rect x="23" y="4" width="4" height="5" fill="#38bdf8" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 32 32" className="hf-sprite" shapeRendering="crispEdges" aria-hidden="true">
      <rect x="6" y="25" width="20" height="4" fill="#6f4627" />
      <rect x="14" y="15" width="4" height="10" fill="#15803d" />
      <rect x="8" y="18" width="6" height="3" fill="#22c55e" />
      <rect x="18" y="17" width="6" height="3" fill="#4ade80" />
      <rect x="10" y="3" width="12" height="3" fill="#facc15" />
      <rect x="10" y="13" width="12" height="3" fill="#facc15" />
      <rect x="7" y="6" width="3" height="7" fill="#facc15" />
      <rect x="22" y="6" width="3" height="7" fill="#facc15" />
      <rect x="10" y="6" width="12" height="7" fill="#713f12" />
      <rect x="13" y="8" width="2" height="2" fill="#fef08a" />
      <rect x="17" y="8" width="2" height="2" fill="#fef08a" />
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
      <svg viewBox="0 0 32 32" className="hf-sprite" shapeRendering="crispEdges" aria-hidden="true">
        <rect x="13" y="4" width="6" height="24" fill="#4ade80" />
        <rect x="4" y="13" width="24" height="6" fill="#4ade80" />
        <rect x="12" y="12" width="8" height="8" fill="#fde047" />
      </svg>
    )
  }
  const shell = severity === 'P0' || fused ? '#e11d48' : severity === 'P1' ? '#f97316' : '#eab308'
  return (
    <svg viewBox="0 0 32 32" className="hf-sprite" shapeRendering="crispEdges" aria-hidden="true">
      <rect x="4" y="14" width="4" height="3" fill="#1f2937" />
      <rect x="4" y="20" width="4" height="3" fill="#1f2937" />
      <rect x="24" y="14" width="4" height="3" fill="#1f2937" />
      <rect x="24" y="20" width="4" height="3" fill="#1f2937" />
      <rect x="10" y="7" width="12" height="6" fill="#1f2937" />
      <rect x="12" y="9" width="3" height="3" fill="#ffffff" />
      <rect x="17" y="9" width="3" height="3" fill="#ffffff" />
      <rect x="8" y="13" width="16" height="12" fill={shell} />
      <rect x="15" y="13" width="2" height="12" fill="#1f2937" />
      <rect x="10" y="16" width="3" height="3" fill="#1f2937" />
      <rect x="19" y="19" width="3" height="3" fill="#1f2937" />
      {fused ? <rect x="22" y="3" width="6" height="6" fill="#ef4444" /> : null}
    </svg>
  )
}

export function WellSprite({ passed }: { passed: boolean | null; running?: boolean }) {
  const water = passed === false ? '#ef4444' : '#38bdf8'
  const roof = passed === false ? '#b91c1c' : '#b45309'
  return (
    <svg viewBox="0 0 32 32" className="hf-sprite" shapeRendering="crispEdges" aria-hidden="true">
      <rect x="10" y="4" width="12" height="3" fill={roof} />
      <rect x="6" y="7" width="20" height="4" fill={roof} />
      <rect x="8" y="11" width="3" height="9" fill="#784421" />
      <rect x="21" y="11" width="3" height="9" fill="#784421" />
      <rect x="6" y="20" width="20" height="8" fill="#7d8690" />
      <rect x="10" y="19" width="12" height="4" fill={water} />
    </svg>
  )
}

const ROLE_COLORS: Record<FarmerRole, string> = {
  scout: '#2185d0',
  fixer: '#e04338',
  verifier: '#16b3a6',
  harvester: '#3fb950',
}

export function FarmerSprite({ role, compact = false }: { role: FarmerRole; busy?: boolean; compact?: boolean }) {
  const shirt = ROLE_COLORS[role]
  return (
    <svg
      viewBox="0 0 24 24"
      className={`hf-farmer-svg${compact ? ' is-compact' : ''}`}
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      <rect x="8" y="2" width="8" height="3" fill="#f4c63d" />
      <rect x="5" y="5" width="14" height="2" fill="#f4c63d" />
      <rect x="8" y="7" width="8" height="5" fill="#f7c924" />
      <rect x="10" y="9" width="1.5" height="1.5" fill="#18181b" />
      <rect x="13" y="9" width="1.5" height="1.5" fill="#18181b" />
      <rect x="7" y="12" width="10" height="6" fill={shirt} />
      <rect x="7" y="18" width="4" height="4" fill="#2b5486" />
      <rect x="13" y="18" width="4" height="4" fill="#2b5486" />
    </svg>
  )
}
