/**
 * BIU Agent 真实吉祥物（Grok-Bot Mascot）2D SVG 头像与 3D 共享色板/几何加载器
 * - 直接复用 BIU 主应用 `/grok-bot/geometry-data.js` 与 `mascot-palette.ts` 同款 18 造型 × 11 色系 × 25 眼型
 * - 确保「创建出来的 Agent 头像是啥，右侧列表和 3D 游戏里的 Agent 就是啥」
 */
import { memo, useEffect, useId, useMemo, useState } from 'react'
import {
  AGENT_MASCOT_SWATCH,
  deriveAgentMascot,
  type AgentMascot,
  type AgentMascotColor,
  type AgentMascotShape,
} from '../shared/types.ts'

export interface GrokGeoShapeSpec {
  path: string
  tiltScale?: number
  face?: { x?: number; y?: number; sx?: number; sy?: number; eye?: number; leftDX?: number }
}

export interface GrokGeoData {
  Re: number
  viewBox: { minX: number; minY: number; width: number; height: number }
  shapes: Record<string, GrokGeoShapeSpec>
  palette: Record<string, { light: string; dark: string }>
  eyes?: number[][][][]
}

declare global {
  interface Window {
    GROK_GEO?: GrokGeoData
  }
}

export type MascotPaletteTuple = readonly [
  baseA: string,
  baseB: string,
  blob1: string,
  blob2: string,
  blob3: string,
  blob4: string,
]

/** 与 packages/public-mascot/src/web/mascot-palette.ts & biu-ui/ai-avatar.tsx 完全一致 */
export const MASCOT_PALETTES: Record<AgentMascotColor, MascotPaletteTuple> = {
  black: ['#09090b', '#18181b', '#3f3f46', '#71717a', '#27272a', '#a1a1aa'],
  brown: ['#291007', '#7c2d12', '#ea580c', '#f59e0b', '#d97706', '#fed7aa'],
  red: ['#3b0712', '#881337', '#ef4444', '#f43f5e', '#fb7185', '#fda4af'],
  orange: ['#431407', '#9a3412', '#f97316', '#fb923c', '#fdba74', '#facc15'],
  yellow: ['#422006', '#78350f', '#fbbf24', '#f59e0b', '#fde047', '#fb923c'],
  green: ['#052e16', '#064e3b', '#34d399', '#2dd4bf', '#6ee7b7', '#38bdf8'],
  cyan: ['#083344', '#164e63', '#22d3ee', '#2dd4bf', '#38bdf8', '#a78bfa'],
  blue: ['#0f172a', '#1e3a8a', '#38bdf8', '#60a5fa', '#818cf8', '#22d3ee'],
  violet: ['#1e1b4b', '#3b0764', '#a855f7', '#c084fc', '#f472b6', '#818cf8'],
  magenta: ['#4a044e', '#701a75', '#e879f9', '#f472b6', '#c084fc', '#f0abfc'],
  gray: ['#0f172a', '#1e293b', '#94a3b8', '#cbd5e1', '#64748b', '#e2e8f0'],
}

export interface MascotMeshOrb {
  cx: number
  cy: number
  r: number
  color: string
  opacity: number
}

export interface MascotMeshSpec {
  swatch: string
  baseA: string
  baseB: string
  orbs: readonly [MascotMeshOrb, MascotMeshOrb, MascotMeshOrb, MascotMeshOrb]
}

function hashSeed(input: string): number {
  let hash = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function nextUnit(state: { value: number }): number {
  state.value = (Math.imul(state.value, 1664525) + 1013904223) >>> 0
  return state.value / 0xffffffff
}

export function buildAgentMascotMesh(
  color: AgentMascotColor,
  shape: AgentMascotShape = 'blob',
): MascotMeshSpec {
  const palette = MASCOT_PALETTES[color] ?? MASCOT_PALETTES.cyan
  const swatch = AGENT_MASCOT_SWATCH[color] ?? '#22d3ee'
  const [baseA, baseB, blob1, blob2, blob3, blob4] = palette
  const state = { value: hashSeed(`${color}:${shape}`) }
  const jitter = (center: number, span: number) =>
    Math.round(center + (nextUnit(state) - 0.5) * span)
  return {
    swatch,
    baseA,
    baseB,
    orbs: [
      { cx: jitter(30, 12), cy: jitter(28, 12), r: jitter(58, 10), color: blob1, opacity: 0.9 },
      { cx: jitter(72, 12), cy: jitter(30, 12), r: jitter(54, 10), color: blob2, opacity: 0.82 },
      { cx: jitter(32, 12), cy: jitter(74, 12), r: jitter(56, 10), color: blob3, opacity: 0.78 },
      { cx: jitter(70, 12), cy: jitter(70, 12), r: jitter(52, 10), color: blob4, opacity: 0.7 },
    ],
  }
}

let geoLoadPromise: Promise<GrokGeoData | null> | null = null

export function loadGrokGeoData(): Promise<GrokGeoData | null> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(null)
  }
  if (window.GROK_GEO) return Promise.resolve(window.GROK_GEO)
  if (geoLoadPromise) return geoLoadPromise

  geoLoadPromise = new Promise<GrokGeoData | null>((resolve) => {
    const src = '/grok-bot/geometry-data.js'
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${src}"], script[data-grok-bot="${src}"]`)
    if (existing) {
      if (window.GROK_GEO) {
        resolve(window.GROK_GEO)
        return
      }
      existing.addEventListener('load', () => resolve(window.GROK_GEO ?? null), { once: true })
      existing.addEventListener('error', () => resolve(null), { once: true })
      return
    }
    const script = document.createElement('script')
    script.src = src
    script.async = true
    script.dataset.grokBot = src
    script.onload = () => resolve(window.GROK_GEO ?? null)
    script.onerror = () => resolve(null)
    document.head.appendChild(script)
  })
  return geoLoadPromise
}

export function fallbackShapePath(shape: AgentMascotShape): string {
  switch (shape) {
    case 'tablet':
      return 'M74 40H154C195 40 228 73 228 114C228 155 195 188 154 188H74C33 188 0 155 0 114C0 73 33 40 74 40Z'
    case 'capsule':
    case 'cylinder':
      return 'M42 48C42 20 68 0 114 0C160 0 186 20 186 48V180C186 208 160 228 114 228C68 228 42 208 42 180Z'
    case 'hex':
      return 'M114 2L214 58V170L114 226L14 170V58Z'
    case 'gem':
    case 'crystal':
      return 'M114 2L204 82L168 226H60L24 82Z'
    case 'wedge':
      return 'M114 8L222 206H6Z'
    case 'shield':
      return 'M16 36C16 12 64 2 114 2C164 2 212 12 212 36V122C212 178 168 214 114 226C60 214 16 178 16 122Z'
    case 'dome':
      return 'M8 170C8 92 54 32 114 32C174 32 220 92 220 170C220 198 198 216 170 216H58C30 216 8 198 8 170Z'
    case 'arch':
      return 'M36 82C36 36 70 2 114 2C158 2 192 36 192 82V208C192 220 182 228 170 228H58C46 228 36 220 36 208Z'
    case 'cloud':
      return 'M60 196C26 196 4 172 4 142C4 118 20 98 42 92C48 56 80 30 118 30C158 30 190 58 194 96C214 102 226 120 226 142C226 172 202 196 168 196Z'
    case 'teardrop':
      return 'M114 4C114 4 206 96 206 146C206 194 165 228 114 228C63 228 22 194 22 146C22 96 114 4 114 4Z'
    case 'bean':
    case 'leaf':
      return 'M198 36C232 82 216 164 168 204C120 244 44 222 18 162C-6 104 28 34 86 12C128-4 174 4 198 36Z'
    case 'squircle':
      return 'M114 2C196 2 226 32 226 114C226 196 196 226 114 226C32 226 2 196 2 114C2 32 32 2 114 2Z'
    default:
      return 'M114 2C182 2 228 48 228 114C228 182 184 228 114 228C44 228 0 182 0 114C0 48 48 2 114 2Z'
  }
}

type FaceTune = { x: number; y: number; sx: number; sy: number; eye: number }
type GeoSnapshot = {
  path: string
  eyePaths: [string, string] | null
  face: FaceTune
  Re: number
  viewBox: { minX: number; minY: number; width: number; height: number }
}

const DEFAULT_FACE: FaceTune = { x: 0, y: 0, sx: 1, sy: 1, eye: 1 }
const DEFAULT_VB = { minX: -15, minY: -15, width: 259, height: 259 }
const FACE_GAP = 1.18

function polyPath(poly: number[][]): string {
  if (!poly.length) return ''
  let d = ''
  for (let i = 0; i < poly.length; i += 1) {
    const [x, y] = poly[i]
    d += `${i === 0 ? 'M' : 'L'}${x} ${y}`
  }
  return `${d}Z`
}

function readGeoSnapshot(mascot: AgentMascot): GeoSnapshot | null {
  const root = typeof window !== 'undefined' ? window.GROK_GEO : undefined
  if (!root) return null
  const shapeSpec = root.shapes?.[mascot.shape] ?? root.shapes?.blob
  const path = shapeSpec?.path ?? ''
  if (!path) return null
  const face: FaceTune = {
    ...DEFAULT_FACE,
    ...(shapeSpec?.face && typeof shapeSpec.face === 'object' ? shapeSpec.face : {}),
  }
  const frame =
    root.eyes?.[Math.min(Math.max(0, mascot.eye | 0), (root.eyes?.length ?? 1) - 1)] ??
    root.eyes?.[0]
  const eyePaths =
    frame && frame.length >= 2
      ? ([polyPath(frame[0]), polyPath(frame[1])] as [string, string])
      : null
  return {
    path,
    eyePaths,
    face,
    Re: root.Re ?? 114.27,
    viewBox: root.viewBox ?? DEFAULT_VB,
  }
}

function faceTransform(Re: number, face: FaceTune): string {
  return `translate(${Re + face.x} ${Re + face.y}) scale(${face.sx * FACE_GAP} ${face.sy}) translate(${-Re} ${-Re})`
}

export interface AgentMascotAvatarProps {
  mascot?: AgentMascot | null
  fallbackSeed?: string
  size?: number
  busy?: boolean
  className?: string
  title?: string
}

/** 与 BIU 主界面完全一致的 Agent 吉祥物 SVG 头像组件 */
export const AgentMascotAvatar = memo(function AgentMascotAvatar({
  mascot,
  fallbackSeed = 'biu-angler',
  size = 28,
  busy = false,
  className,
  title,
}: AgentMascotAvatarProps) {
  const identity = useMemo(
    () => mascot ?? deriveAgentMascot(fallbackSeed),
    [mascot, fallbackSeed],
  )
  const [geo, setGeo] = useState<GeoSnapshot | null>(() => readGeoSnapshot(identity))
  const rawId = useId()
  const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, '')
  const mesh = useMemo(
    () => buildAgentMascotMesh(identity.color, identity.shape),
    [identity.color, identity.shape],
  )

  useEffect(() => {
    const immediate = readGeoSnapshot(identity)
    if (immediate) {
      setGeo(immediate)
      return
    }
    let cancelled = false
    void loadGrokGeoData().then(() => {
      if (cancelled) return
      setGeo(readGeoSnapshot(identity))
    })
    return () => {
      cancelled = true
    }
  }, [identity.shape, identity.color, identity.eye])

  const vb = geo?.viewBox ?? DEFAULT_VB
  const bodyPath = geo?.path || fallbackShapePath(identity.shape)
  const clipId = `ap-mclip-${uid}`
  const baseGradId = `ap-mbase-${uid}`
  const glowGradId = `ap-mglow-${uid}`

  return (
    <span
      className={`ap3-mascot-avatar${busy ? ' is-busy' : ''}${className ? ` ${className}` : ''}`}
      style={{ width: size, height: size }}
      title={title}
    >
      <svg
        role="img"
        aria-label={title || 'Agent avatar'}
        width={size}
        height={size}
        viewBox={`${vb.minX} ${vb.minY} ${vb.width} ${vb.height}`}
        style={{ width: size, height: size, overflow: 'visible', display: 'block' }}
      >
        <defs>
          <clipPath id={clipId}>
            <path d={bodyPath} />
          </clipPath>
          <linearGradient id={baseGradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor={mesh.baseA} />
            <stop offset="100%" stopColor={mesh.baseB} />
          </linearGradient>
          {mesh.orbs.map((orb, idx) => (
            <radialGradient
              key={idx}
              id={`ap-morb-${idx}-${uid}`}
              cx={`${orb.cx}%`}
              cy={`${orb.cy}%`}
              r={`${orb.r}%`}
            >
              <stop offset="0%" stopColor={orb.color} stopOpacity={orb.opacity} />
              <stop
                offset="46%"
                stopColor={orb.color}
                stopOpacity={Number((orb.opacity * 0.45).toFixed(2))}
              />
              <stop offset="100%" stopColor={orb.color} stopOpacity="0" />
            </radialGradient>
          ))}
          <radialGradient id={glowGradId} cx="34%" cy="28%" r="66%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.46" />
            <stop offset="42%" stopColor="#ffffff" stopOpacity="0.09" />
            <stop offset="78%" stopColor="#000000" stopOpacity="0.06" />
            <stop offset="100%" stopColor="#000000" stopOpacity="0.22" />
          </radialGradient>
        </defs>
        <g clipPath={`url(#${clipId})`}>
          <rect x={vb.minX} y={vb.minY} width={vb.width} height={vb.height} fill={`url(#${baseGradId})`} />
          {mesh.orbs.map((_, idx) => (
            <rect
              key={idx}
              x={vb.minX}
              y={vb.minY}
              width={vb.width}
              height={vb.height}
              fill={`url(#ap-morb-${idx}-${uid})`}
            />
          ))}
          <rect x={vb.minX} y={vb.minY} width={vb.width} height={vb.height} fill={`url(#${glowGradId})`} />
          <path d={bodyPath} fill="none" stroke="#ffffff" strokeOpacity="0.18" strokeWidth="4" />
        </g>
        {geo?.eyePaths ? (
          <g transform={faceTransform(geo.Re, geo.face)}>
            <path
              d={geo.eyePaths[0]}
              fill="#ffffff"
              stroke="rgba(15, 23, 42, 0.24)"
              strokeWidth="2.4"
              paintOrder="stroke fill"
            />
            <path
              d={geo.eyePaths[1]}
              fill="#ffffff"
              stroke="rgba(15, 23, 42, 0.24)"
              strokeWidth="2.4"
              paintOrder="stroke fill"
            />
          </g>
        ) : (
          <>
            <ellipse cx="91" cy="119" rx="13" ry="18" fill="#ffffff" stroke="rgba(15, 23, 42, 0.24)" strokeWidth="2.4" />
            <ellipse cx="151" cy="119" rx="13" ry="18" fill="#ffffff" stroke="rgba(15, 23, 42, 0.24)" strokeWidth="2.4" />
          </>
        )}
      </svg>
      {busy && <span className="ap3-mascot-busy-dot" aria-hidden="true" />}
    </span>
  )
})
