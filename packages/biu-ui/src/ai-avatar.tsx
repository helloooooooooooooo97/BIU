import { useId } from 'react'
import { t as translate } from '@biu/public-i18n'
import { BIU_UI_I18N_NS, ensureBiuUiLocales } from './locales/index.ts'

ensureBiuUiLocales()

type AiPalette = readonly [baseA: string, baseB: string, blob1: string, blob2: string, blob3: string, blob4: string]

export type AiAvatarTheme = {
  id: string
  label: string
  swatch: string
  palette: AiPalette
}

function makeAiTheme(id: string, swatch: string, palette: AiPalette): AiAvatarTheme {
  return {
    id,
    get label() {
      return translate(`aiAvatar.${id}`, undefined, { ns: BIU_UI_I18N_NS })
    },
    swatch,
    palette,
  }
}

export const AI_AVATAR_THEMES: readonly AiAvatarTheme[] = [
  makeAiTheme('ocean', '#38bdf8', ['#0f172a', '#1e3a8a', '#38bdf8', '#60a5fa', '#818cf8', '#22d3ee']),
  makeAiTheme('cobalt', '#2563eb', ['#0b1536', '#1d4ed8', '#3b82f6', '#60a5fa', '#2563eb', '#93c5fd']),
  makeAiTheme('sapphire', '#1e40af', ['#050b24', '#172554', '#1d4ed8', '#38bdf8', '#4f46e5', '#67e8f9']),
  makeAiTheme('glacier', '#7dd3fc', ['#0c4a6e', '#0369a1', '#7dd3fc', '#bae6fd', '#38bdf8', '#e0f2fe']),
  makeAiTheme('sky', '#60a5fa', ['#1e3a8a', '#0284c7', '#93c5fd', '#38bdf8', '#a5f3fc', '#c4b5fd']),
  makeAiTheme('indigo', '#6366f1', ['#1e1b4b', '#312e81', '#6366f1', '#818cf8', '#38bdf8', '#a5b4fc']),
  makeAiTheme('cyan', '#22d3ee', ['#083344', '#164e63', '#22d3ee', '#2dd4bf', '#38bdf8', '#a78bfa']),
  makeAiTheme('aqua', '#06b6d4', ['#042f2e', '#155e75', '#06b6d4', '#67e8f9', '#34d399', '#a5f3fc']),
  makeAiTheme('teal', '#14b8a6', ['#042f2e', '#115e59', '#14b8a6', '#2dd4bf', '#5eead4', '#38bdf8']),
  makeAiTheme('mint', '#6ee7b7', ['#064e3b', '#0f766e', '#6ee7b7', '#a7f3d0', '#2dd4bf', '#99f6e4']),
  makeAiTheme('emerald', '#34d399', ['#052e16', '#064e3b', '#34d399', '#2dd4bf', '#6ee7b7', '#38bdf8']),
  makeAiTheme('forest', '#22c55e', ['#052e16', '#14532d', '#22c55e', '#4ade80', '#10b981', '#86efac']),
  makeAiTheme('sage', '#84cc16', ['#1a2e05', '#365314', '#84cc16', '#a3e635', '#4ade80', '#bef264']),
  makeAiTheme('lime', '#a3e635', ['#1a2e05', '#3f6212', '#a3e635', '#d9f99d', '#4ade80', '#fde047']),
  makeAiTheme('chartreuse', '#eab308', ['#422006', '#713f12', '#eab308', '#fde047', '#a3e635', '#fef08a']),
  makeAiTheme('sunbeam', '#fde047', ['#713f12', '#a16207', '#fde047', '#fef08a', '#fbbf24', '#fed7aa']),
  makeAiTheme('amber', '#fbbf24', ['#422006', '#78350f', '#fbbf24', '#f59e0b', '#fde047', '#fb923c']),
  makeAiTheme('honey', '#f59e0b', ['#451a03', '#92400e', '#f59e0b', '#fbbf24', '#fb923c', '#fde68a']),
  makeAiTheme('sunset', '#fb923c', ['#431407', '#7c2d12', '#fb923c', '#f97316', '#fb7185', '#fde047']),
  makeAiTheme('tangerine', '#f97316', ['#431407', '#9a3412', '#f97316', '#fb923c', '#fdba74', '#facc15']),
  makeAiTheme('terracotta', '#ea580c', ['#291007', '#7c2d12', '#ea580c', '#f59e0b', '#d97706', '#fed7aa']),
  makeAiTheme('coral', '#f87171', ['#450a0a', '#991b1b', '#f87171', '#fb7185', '#fb923c', '#fca5a5']),
  makeAiTheme('crimson', '#ef4444', ['#3b0712', '#881337', '#ef4444', '#f43f5e', '#fb7185', '#fda4af']),
  makeAiTheme('rose', '#fb7185', ['#3b0a2a', '#6b123e', '#fb7185', '#f472b6', '#fda4af', '#fb923c']),
  makeAiTheme('blush', '#f472b6', ['#500724', '#831843', '#f472b6', '#f9a8d4', '#fbcfe8', '#fda4af']),
  makeAiTheme('peach', '#fda4af', ['#7c2d12', '#9d174d', '#fda4af', '#fdba74', '#f9a8d4', '#fef08a']),
  makeAiTheme('magenta', '#e879f9', ['#4a044e', '#701a75', '#e879f9', '#f472b6', '#c084fc', '#f0abfc']),
  makeAiTheme('orchid', '#c084fc', ['#2e1065', '#581c87', '#c084fc', '#e879f9', '#818cf8', '#f5d0fe']),
  makeAiTheme('violet', '#a855f7', ['#1e1b4b', '#3b0764', '#a855f7', '#c084fc', '#f472b6', '#818cf8']),
  makeAiTheme('lavender', '#a78bfa', ['#1e1b4b', '#4c1d95', '#a78bfa', '#c4b5fd', '#93c5fd', '#ddd6fe']),
  makeAiTheme('plum', '#9333ea', ['#1a062b', '#4a044e', '#9333ea', '#db2777', '#a855f7', '#f472b6']),
  makeAiTheme('obsidian', '#94a3b8', ['#0f172a', '#1e293b', '#94a3b8', '#cbd5e1', '#64748b', '#e2e8f0']),
  makeAiTheme('onyx', '#18181b', ['#050507', '#111116', '#27272a', '#52525b', '#18181b', '#71717a']),
  makeAiTheme('carbon', '#27272a', ['#09090b', '#18181b', '#3f3f46', '#71717a', '#27272a', '#a1a1aa']),
  makeAiTheme('noir', '#0f172a', ['#020408', '#0a0f18', '#1e293b', '#334155', '#0f172a', '#475569']),
  makeAiTheme('midnight-ink', '#172554', ['#020617', '#0a1026', '#1e3a8a', '#3b82f6', '#0f172a', '#1d4ed8']),
  makeAiTheme('eclipse', '#2e1065', ['#05020d', '#140826', '#4c1d95', '#7c3aed', '#1e1b4b', '#6d28d9']),
  makeAiTheme('obsidian-gold', '#422006', ['#090806', '#1c1810', '#854d0e', '#ca8a04', '#292524', '#eab308']),
  makeAiTheme('volcanic', '#450a0a', ['#0a0506', '#1f0b0e', '#7f1d1d', '#dc2626', '#271216', '#991b1b']),
  makeAiTheme('pine-noir', '#042f2e', ['#030a07', '#081c15', '#115e59', '#0f766e', '#062c22', '#14b8a6']),
  makeAiTheme('bronze-noir', '#451a03', ['#0c0907', '#1f1712', '#78350f', '#b45309', '#292018', '#d97706']),
  makeAiTheme('graphite-rose', '#4c0519', ['#0c0609', '#1f0f17', '#831843', '#be185d', '#2b1320', '#9d174d']),
]

const AI_PALETTES: readonly AiPalette[] = [
  ['#1d1b4b', '#312e81', '#38bdf8', '#c084fc', '#f472b6', '#34d399'],
  ['#1e1b4b', '#3b0764', '#22d3ee', '#a855f7', '#fb7185', '#fbbf24'],
  ['#0f172a', '#1e3a8a', '#2dd4bf', '#60a5fa', '#c084fc', '#f472b6'],
  ['#2e1065', '#4c1d95', '#f472b6', '#fb923c', '#38bdf8', '#a78bfa'],
  ['#0c4a6e', '#312e81', '#34d399', '#22d3ee', '#818cf8', '#f472b6'],
  ['#1e293b', '#3730a3', '#fb7185', '#c084fc', '#38bdf8', '#fde047'],
]

function hashSeed(input: string): number {
  const text = input.trim() || 'biu-ai'
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function nextUnit(state: { value: number }) {
  state.value = (Math.imul(state.value, 1664525) + 1013904223) >>> 0
  return state.value / 0xffffffff
}

function buildBlobs(seed: string, palette: AiPalette) {
  const state = { value: hashSeed(seed) }
  return [
    {
      cx: 18 + Math.round(nextUnit(state) * 26),
      cy: 16 + Math.round(nextUnit(state) * 26),
      rx: 34 + Math.round(nextUnit(state) * 14),
      ry: 28 + Math.round(nextUnit(state) * 14),
      rotate: Math.round(nextUnit(state) * 180),
      color: palette[2],
    },
    {
      cx: 60 + Math.round(nextUnit(state) * 26),
      cy: 18 + Math.round(nextUnit(state) * 28),
      rx: 32 + Math.round(nextUnit(state) * 14),
      ry: 30 + Math.round(nextUnit(state) * 14),
      rotate: Math.round(nextUnit(state) * 180),
      color: palette[3],
    },
    {
      cx: 22 + Math.round(nextUnit(state) * 28),
      cy: 62 + Math.round(nextUnit(state) * 24),
      rx: 34 + Math.round(nextUnit(state) * 14),
      ry: 28 + Math.round(nextUnit(state) * 14),
      rotate: Math.round(nextUnit(state) * 180),
      color: palette[4],
    },
    {
      cx: 62 + Math.round(nextUnit(state) * 24),
      cy: 62 + Math.round(nextUnit(state) * 24),
      rx: 30 + Math.round(nextUnit(state) * 14),
      ry: 30 + Math.round(nextUnit(state) * 14),
      rotate: Math.round(nextUnit(state) * 180),
      color: palette[5],
    },
  ]
}

function toSvgDataUrl(svg: string) {
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

export function buildAiAvatarDataUrl(themeId: string, seed = 'biu-ai'): string {
  const theme = AI_AVATAR_THEMES.find((item) => item.id === themeId) ?? AI_AVATAR_THEMES[0]!
  const blobs = buildBlobs(`${theme.id}:${seed}`, theme.palette)
  const ellipses = blobs
    .map(
      (b) =>
        `<ellipse cx="${b.cx}" cy="${b.cy}" rx="${b.rx}" ry="${b.ry}" fill="${b.color}" fill-opacity="0.9" transform="rotate(${b.rotate} ${b.cx} ${b.cy})"/>`,
    )
    .join('')
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" data-biu-theme="${theme.id}">` +
    `<defs>` +
    `<clipPath id="c"><circle cx="50" cy="50" r="50"/></clipPath>` +
    `<linearGradient id="b" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="${theme.palette[0]}"/><stop offset="100%" stop-color="${theme.palette[1]}"/></linearGradient>` +
    `<radialGradient id="g" cx="32%" cy="26%" r="70%"><stop offset="0%" stop-color="#ffffff" stop-opacity="0.45"/><stop offset="45%" stop-color="#ffffff" stop-opacity="0.08"/><stop offset="100%" stop-color="#000000" stop-opacity="0.14"/></radialGradient>` +
    `<filter id="f" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="14"/></filter>` +
    `</defs>` +
    `<g clip-path="url(#c)"><rect width="100" height="100" fill="url(#b)"/><g filter="url(#f)">${ellipses}</g><circle cx="50" cy="50" r="50" fill="url(#g)"/></g>` +
    `</svg>`
  return toSvgDataUrl(svg)
}

export function detectAiAvatarTheme(avatarUrl: string): string | null {
  if (!avatarUrl.startsWith('data:image/svg+xml')) return null
  const decoded = decodeURIComponent(avatarUrl)
  const hit = decoded.match(/data-biu-theme="([a-z0-9-]+)"/)
  return hit?.[1] ?? null
}

export function AiAvatar({
  seed = 'biu-ai',
  size,
  className,
  'data-testid': testId,
}: {
  seed?: string
  size?: number
  className?: string
  'data-testid'?: string
}) {
  const rawId = useId()
  const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, '')
  const palette = AI_PALETTES[hashSeed(seed) % AI_PALETTES.length]!
  const blobs = buildBlobs(seed, palette)

  const baseGradId = `ai-base-${uid}`
  const glowGradId = `ai-glow-${uid}`
  const blurId = `ai-blur-${uid}`
  const clipId = `ai-clip-${uid}`

  return (
    <svg
      viewBox="0 0 100 100"
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
      data-testid={testId}
      data-ai-avatar="mesh"
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="50" cy="50" r="50" />
        </clipPath>
        <linearGradient id={baseGradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={palette[0]} />
          <stop offset="100%" stopColor={palette[1]} />
        </linearGradient>
        <radialGradient id={glowGradId} cx="32%" cy="26%" r="70%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.45" />
          <stop offset="45%" stopColor="#ffffff" stopOpacity="0.08" />
          <stop offset="100%" stopColor="#000000" stopOpacity="0.14" />
        </radialGradient>
        <filter id={blurId} x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="14" />
        </filter>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <rect width="100" height="100" fill={`url(#${baseGradId})`} />
        <g filter={`url(#${blurId})`}>
          {blobs.map((blob, index) => (
            <ellipse
              key={index}
              cx={blob.cx}
              cy={blob.cy}
              rx={blob.rx}
              ry={blob.ry}
              fill={blob.color}
              fillOpacity="0.88"
              transform={`rotate(${blob.rotate} ${blob.cx} ${blob.cy})`}
            />
          ))}
        </g>
        <circle cx="50" cy="50" r="50" fill={`url(#${glowGradId})`} />
      </g>
    </svg>
  )
}
