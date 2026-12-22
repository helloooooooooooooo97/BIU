import './brand-corner.css'
import './agent-status-ring.css'
import { memo, useEffect, useId, useMemo, useState } from 'react'
import { AgentStatusRing, resolveMascotStatus, type AgentActivityState } from './agent-status-ring.tsx'
import { loadGrokGeo } from './grok-bot-loader.ts'
import type { GrokColor, GrokShape, SessionMascotIdentity } from './grok-bot-types.ts'
import { buildMascotMesh, mascotSwatch } from './mascot-palette.ts'

export type StaticMascotMarkProps = {
  identity: SessionMascotIdentity
  size?: number
  status?: AgentActivityState
  busy?: boolean
  className?: string
  title?: string
}

type FaceTune = { x: number; y: number; sx: number; sy: number; eye: number }
type GeoSnapshot = {
  path: string
  eyePaths: [string, string] | null
  face: FaceTune
  Re: number
  viewBox: { minX: number; minY: number; width: number; height: number }
}

const FACE_GAP = 1.18
const DEFAULT_FACE: FaceTune = { x: 0, y: 0, sx: 1, sy: 1, eye: 1 }
const DEFAULT_VB = { minX: -15, minY: -15, width: 259, height: 259 }

/**
 * 侧栏静止头像：身体轮廓 + 默认睁眼，不挂 GrokCharacter / RAF。
 */
export const StaticMascotMark = memo(function StaticMascotMark({
  identity,
  size = 28,
  status,
  busy = false,
  className,
  title = 'Session mascot',
}: StaticMascotMarkProps) {
  const syncGeo = readGeo(identity)
  const [loadedGeo, setLoadedGeo] = useState<GeoSnapshot | null>(syncGeo)
  const geo = syncGeo ?? loadedGeo
  const rawId = useId()
  const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, '')
  const mesh = useMemo(() => buildMascotMesh(identity.color, identity.shape), [identity.color, identity.shape])

  useEffect(() => {
    // Already resolved synchronously from window.GROK_GEO; skip redundant microtask & re-render on mount.
    if (syncGeo) return
    // LAN share listener intentionally does not expose workstation assets.
    // Render the bundled fallback below instead of requesting /grok-bot.
    if (typeof document !== 'undefined' && document.documentElement.classList.contains('share')) return
    let cancelled = false
    void loadGrokGeo()
      .then(() => {
        if (cancelled) return
        setLoadedGeo(readGeo(identity))
      })
      .catch(() => {
        // The inline mark remains visible if optional geometry cannot load.
      })
    return () => {
      cancelled = true
    }
  }, [syncGeo, identity.shape, identity.eye])

  const resolved = resolveMascotStatus(status, busy)
  const isWorking = resolved === 'working'
  const vb = geo?.viewBox ?? DEFAULT_VB
  const bodyPath = geo?.path || mascotShapePath(identity.shape)
  const eyeStroke = mascotFacialStroke(mesh)
  const clipId = `sm-clip-${uid}`
  const baseGradId = `sm-base-${uid}`
  const glowGradId = `sm-glow-${uid}`

  return (
    <span
      className={`sidebar-mascot session-mascot-mark${isWorking ? ' is-busy' : ''}${className ? ` ${className}` : ''}`}
      style={{ width: size, height: size, display: 'inline-grid', placeItems: 'center' }}
      title={title}
      data-busy={isWorking ? 'true' : undefined}
      data-agent-status={resolved}
    >
      <svg
        role="img"
        aria-label={title}
        width={size}
        height={size}
        viewBox={`${vb.minX} ${vb.minY} ${vb.width} ${vb.height}`}
        data-mascot-theme={mesh.themeId}
        style={{
          width: size,
          height: size,
          overflow: 'visible',
          opacity: 1,
        }}
      >
        <defs>
          <clipPath id={clipId}>
            <path d={bodyPath} />
          </clipPath>
          <linearGradient id={baseGradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor={mesh.baseA} />
            <stop offset="100%" stopColor={mesh.baseB} />
          </linearGradient>
          {mesh.orbs.map((orb, index) => (
            <radialGradient key={index} id={`sm-orb-${index}-${uid}`} cx={`${orb.cx}%`} cy={`${orb.cy}%`} r={`${orb.r}%`}>
              <stop offset="0%" stopColor={orb.color} stopOpacity={orb.opacity} />
              <stop offset="46%" stopColor={orb.color} stopOpacity={Number((orb.opacity * 0.45).toFixed(2))} />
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
          {mesh.orbs.map((_, index) => (
            <rect
              key={index}
              x={vb.minX}
              y={vb.minY}
              width={vb.width}
              height={vb.height}
              fill={`url(#sm-orb-${index}-${uid})`}
            />
          ))}
          <rect x={vb.minX} y={vb.minY} width={vb.width} height={vb.height} fill={`url(#${glowGradId})`} />
          <path d={bodyPath} fill="none" stroke="#ffffff" strokeOpacity="0.16" strokeWidth="4" />
        </g>
        {geo?.eyePaths ? (
          <g transform={faceTransform(geo.Re, geo.face)}>
            <path
              d={geo.eyePaths[0]}
              fill="#ffffff"
              stroke={eyeStroke}
              strokeWidth="2.4"
              paintOrder="stroke fill"
            />
            <path
              d={geo.eyePaths[1]}
              fill="#ffffff"
              stroke={eyeStroke}
              strokeWidth="2.4"
              paintOrder="stroke fill"
            />
          </g>
        ) : (
          <>
            <ellipse
              cx="91"
              cy="119"
              rx="13"
              ry="18"
              fill="#ffffff"
              stroke={eyeStroke}
              strokeWidth="2.4"
              paintOrder="stroke fill"
            />
            <ellipse
              cx="151"
              cy="119"
              rx="13"
              ry="18"
              fill="#ffffff"
              stroke={eyeStroke}
              strokeWidth="2.4"
              paintOrder="stroke fill"
            />
          </>
        )}
      </svg>
      <AgentStatusRing status={resolved} size={size} />
    </span>
  )
})

const DARK_BODY_LUMINANCE_THRESHOLD = 0.179
const LIGHT_BODY_FACIAL_STROKE = 'rgba(15, 23, 42, 0.22)'
const DARK_BODY_FACIAL_STROKE = 'rgba(255, 255, 255, 0.32)'

function hexLuminance(hex: string): number {
  const clean = hex.trim().replace(/^#/, '')
  const expanded = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean
  if (!/^[0-9a-fA-F]{6}$/.test(expanded)) return 0.5
  const n = Number.parseInt(expanded, 16)
  const toLinear = (channel: number) => {
    const s = channel / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  const r = toLinear((n >> 16) & 255)
  const g = toLinear((n >> 8) & 255)
  const b = toLinear(n & 255)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

type FacialStrokeMeshInput = {
  baseA: string
  baseB: string
  orbs: ReadonlyArray<{ color: string; opacity: number }>
}

function mascotBodyLuminance(mesh: FacialStrokeMeshInput): number {
  const baseL = (hexLuminance(mesh.baseA) + hexLuminance(mesh.baseB)) / 2
  if (!mesh.orbs.length) return baseL
  let weightedSum = 0
  let weightTotal = 0
  for (const orb of mesh.orbs) {
    const w = Math.max(0, orb.opacity)
    weightedSum += hexLuminance(orb.color) * w
    weightTotal += w
  }
  const orbL = weightTotal > 0 ? weightedSum / weightTotal : baseL
  return baseL * 0.5 + orbL * 0.5
}

/**
 * Returns a contrast-aware facial stroke color for a mascot body mesh:
 * light translucent stroke on dark bodies so facial features stand out cleanly,
 * dark translucent stroke on lighter bodies to separate crisp white eyes.
 */
export function mascotFacialStroke(mesh: FacialStrokeMeshInput): string {
  return mascotBodyLuminance(mesh) < DARK_BODY_LUMINANCE_THRESHOLD
    ? DARK_BODY_FACIAL_STROKE
    : LIGHT_BODY_FACIAL_STROKE
}

export function mascotFill(color: GrokColor) {
  return mascotSwatch(color)
}

function fmt(n: number): string {
  return Number(n.toFixed(1)).toString()
}

function roundedRectPath(x: number, y: number, w: number, h: number, radius: number): string {
  const r = Math.min(radius, w / 2, h / 2)
  const x1 = x + w
  const y1 = y + h
  return (
    `M${fmt(x + r)} ${fmt(y)}` +
    `H${fmt(x1 - r)}A${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(x1)} ${fmt(y + r)}` +
    `V${fmt(y1 - r)}A${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(x1 - r)} ${fmt(y1)}` +
    `H${fmt(x + r)}A${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(x)} ${fmt(y1 - r)}` +
    `V${fmt(y + r)}A${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(x + r)} ${fmt(y)}Z`
  )
}

function superellipsePath(cx: number, cy: number, rx: number, ry: number, exp: number, steps = 36): string {
  const p = 2 / exp
  const parts: string[] = []
  for (let i = 0; i < steps; i += 1) {
    const t = (i / steps) * Math.PI * 2
    const ct = Math.cos(t)
    const st = Math.sin(t)
    const x = cx + Math.sign(ct) * Math.abs(ct) ** p * rx
    const y = cy + Math.sign(st) * Math.abs(st) ** p * ry
    parts.push(`${i === 0 ? 'M' : 'L'}${fmt(x)} ${fmt(y)}`)
  }
  return `${parts.join('')}Z`
}

function organicBlobPath(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  harmonics: ReadonlyArray<readonly [freq: number, amp: number, phase: number]>,
  steps = 40,
): string {
  const parts: string[] = []
  for (let i = 0; i < steps; i += 1) {
    const t = (i / steps) * Math.PI * 2
    let mod = 1
    for (const [freq, amp, phase] of harmonics) {
      mod += amp * Math.cos(freq * t + phase)
    }
    const x = cx + Math.cos(t) * rx * mod
    const y = cy + Math.sin(t) * ry * mod
    parts.push(`${i === 0 ? 'M' : 'L'}${fmt(x)} ${fmt(y)}`)
  }
  return `${parts.join('')}Z`
}

function regularPolygonVertices(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  sides: number,
  startAngleDeg = -90,
): Array<readonly [number, number]> {
  const verts: Array<readonly [number, number]> = []
  const startRad = (startAngleDeg * Math.PI) / 180
  for (let i = 0; i < sides; i += 1) {
    const a = startRad + (i / sides) * Math.PI * 2
    verts.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry])
  }
  return verts
}

function roundedPolygonPath(vertices: ReadonlyArray<readonly [number, number]>, cornerRadius: number): string {
  const n = vertices.length
  if (n < 3) return ''
  let d = ''
  for (let i = 0; i < n; i += 1) {
    const prev = vertices[(i - 1 + n) % n]!
    const curr = vertices[i]!
    const next = vertices[(i + 1) % n]!
    const v1x = prev[0] - curr[0]
    const v1y = prev[1] - curr[1]
    const v2x = next[0] - curr[0]
    const v2y = next[1] - curr[1]
    const len1 = Math.hypot(v1x, v1y) || 1
    const len2 = Math.hypot(v2x, v2y) || 1
    const r = Math.min(cornerRadius, len1 * 0.45, len2 * 0.45)
    const sx = curr[0] + (v1x / len1) * r
    const sy = curr[1] + (v1y / len1) * r
    const ex = curr[0] + (v2x / len2) * r
    const ey = curr[1] + (v2y / len2) * r
    d += `${i === 0 ? 'M' : 'L'}${fmt(sx)} ${fmt(sy)}Q${fmt(curr[0])} ${fmt(curr[1])} ${fmt(ex)} ${fmt(ey)}`
  }
  return `${d}Z`
}

const FALLBACK_SHAPE_PATHS: Record<GrokShape, string> = {
  blob: organicBlobPath(114.5, 114.5, 108, 108, [
    [2, 0.03, 0.4],
    [3, 0.04, -0.6],
  ]),
  pebble: organicBlobPath(114.5, 114.5, 112, 92, [
    [1, 0.03, 0.2],
    [3, 0.035, 1.1],
  ]),
  bean: 'M124 6C174 6 202 42 198 92C195 124 202 152 192 184C178 220 138 232 96 226C52 219 26 184 32 140C36 112 48 98 44 68C39 30 76 6 124 6Z',
  egg: 'M114.5 2C154 2 198 68 204 134C209 190 170 228 114.5 228C59 228 20 190 25 134C31 68 75 2 114.5 2Z',
  squircle: superellipsePath(114.5, 114.5, 111, 111, 4.2, 36),
  tablet: roundedRectPath(2, 42, 224, 144, 68),
  capsule: roundedRectPath(44, 2, 140, 224, 70),
  cylinder: roundedRectPath(22, 4, 184, 220, 34),
  hex: roundedPolygonPath(regularPolygonVertices(114.5, 114.5, 108, 114, 6, -90), 18),
  gem: roundedPolygonPath(regularPolygonVertices(114.5, 114.5, 112, 112, 8, -67.5), 10),
  crystal: roundedPolygonPath(
    [
      [114.5, 0],
      [194, 66],
      [194, 162],
      [114.5, 228],
      [35, 162],
      [35, 66],
    ],
    12,
  ),
  wedge: roundedPolygonPath(
    [
      [114.5, 2],
      [228, 212],
      [1, 212],
    ],
    34,
  ),
  shield: 'M114.5 2C154 2 192 14 210 26V116C210 174 166 208 114.5 228C63 208 19 174 19 116V26C37 14 75 2 114.5 2Z',
  dome: 'M2 154C2 84 52 32 114.5 32C177 32 227 84 227 154C227 180 208 196 182 196H47C21 196 2 180 2 154Z',
  arch: 'M36 96C36 44 71 2 114.5 2C158 2 193 44 193 96V204C193 218 182 228 168 228H61C47 228 36 218 36 204Z',
  cloud:
    'M54 196C20 196 2 172 2 142C2 117 18 96 40 90C44 52 76 24 115 24C152 24 182 49 189 84C212 91 228 112 228 138C228 171 203 196 170 196Z',
  teardrop: 'M114.5 2C146 44 210 104 210 148C210 196 168 228 114.5 228C61 228 19 196 19 148C19 104 83 44 114.5 2Z',
  leaf: 'M194 14C212 72 204 148 160 192C122 230 62 232 30 208C14 152 24 78 68 34C106-4 162-6 194 14Z',
}

export function mascotShapePath(shape: GrokShape): string {
  return FALLBACK_SHAPE_PATHS[shape] ?? FALLBACK_SHAPE_PATHS.blob
}

const geoSnapshotCache = new WeakMap<object, Map<string, GeoSnapshot | null>>()

function readGeo(identity: SessionMascotIdentity): GeoSnapshot | null {
  const root = typeof window !== 'undefined' ? window.GROK_GEO : undefined
  if (!root || typeof root !== 'object') return null
  let byIdentity = geoSnapshotCache.get(root)
  if (!byIdentity) {
    byIdentity = new Map<string, GeoSnapshot | null>()
    geoSnapshotCache.set(root, byIdentity)
  }
  const cacheKey = `${identity.shape}:${identity.eye | 0}`
  if (byIdentity.has(cacheKey)) return byIdentity.get(cacheKey) ?? null
  const shape = root.shapes?.[identity.shape] ?? root.shapes?.blob
  const path = shape?.path ?? ''
  if (!path) {
    byIdentity.set(cacheKey, null)
    return null
  }
  const face = {
    ...DEFAULT_FACE,
    ...(shape && 'face' in shape && shape.face && typeof shape.face === 'object' ? shape.face : {}),
  } as FaceTune
  const frame = root.eyes?.[Math.min(Math.max(0, identity.eye | 0), (root.eyes?.length ?? 1) - 1)] ?? root.eyes?.[0]
  const eyePaths =
    frame && frame.length >= 2
      ? ([polyPath(frame[0]!), polyPath(frame[1]!)] as [string, string])
      : null
  const snapshot: GeoSnapshot = {
    path,
    eyePaths,
    face,
    Re: root.Re ?? 114.27,
    viewBox: root.viewBox ?? DEFAULT_VB,
  }
  byIdentity.set(cacheKey, snapshot)
  return snapshot
}

function polyPath(poly: number[][]) {
  if (!poly.length) return ''
  let d = ''
  for (let i = 0; i < poly.length; i++) {
    const [x, y] = poly[i]!
    d += `${i === 0 ? 'M' : 'L'}${x} ${y}`
  }
  return `${d}Z`
}

/** 与运行时 FACE_TUNE.gap 对齐的粗略脸部摆位，让眼睛落在轮廓里。 */
function faceTransform(Re: number, face: FaceTune) {
  const sx = face.sx * FACE_GAP
  const sy = face.sy
  return `translate(${Re + face.x} ${Re + face.y}) scale(${sx} ${sy}) translate(${-Re} ${-Re})`
}
