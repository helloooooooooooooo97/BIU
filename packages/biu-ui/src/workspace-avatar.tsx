import { memo, useId } from 'react'
import { t as translate } from '@biu/public-i18n'
import { BIU_UI_I18N_NS, ensureBiuUiLocales } from './locales/index.ts'

ensureBiuUiLocales()

export type WorkspaceAvatarPreset = {
  id: string
  label: string
  colors: readonly [string, string, string]
}

export const DEFAULT_WORKSPACE_AVATAR_PRESET_ID = 'deep-sea'

function makeWorkspacePreset(
  id: string,
  colors: readonly [string, string, string],
): WorkspaceAvatarPreset {
  return {
    id,
    get label() {
      return translate(`workspaceAvatar.${id}`, undefined, { ns: BIU_UI_I18N_NS })
    },
    colors,
  }
}

/**
 * 空间头像预设配色，参考官网 BIU 圆形品牌标记（brand-mark.tsx）。
 * 默认第一项为深海配色（与 public/favicon.svg 默认 BIU icon 一致）。
 */
export const WORKSPACE_AVATAR_PRESETS: readonly WorkspaceAvatarPreset[] = [
  makeWorkspacePreset('deep-sea', ['#1e3a8a', '#0ea5e9', '#0f172a']),
  makeWorkspacePreset('polar', ['#a5d8ff', '#4dabf7', '#1864ab']),
  makeWorkspacePreset('midnight', ['#4c1d95', '#7c3aed', '#1e1b4b']),
  makeWorkspacePreset('vivid', ['#ff6b35', '#4ecdc4', '#ffe66d']),
  makeWorkspacePreset('candy', ['#ff9ecd', '#7de2d1', '#fdf0a8']),
  makeWorkspacePreset('lime', ['#c3f53c', '#4ade80', '#166534']),
  makeWorkspacePreset('sunshine', ['#f59e0b', '#ef4444', '#7c2d12']),
  makeWorkspacePreset('sunset', ['#fb923c', '#e11d48', '#581c87']),
  makeWorkspacePreset('terracotta', ['#e07a5f', '#d1495b', '#7d1a2b']),
  makeWorkspacePreset('velocity', ['#0066b1', '#662d91', '#e4002b']),
  makeWorkspacePreset('racetrack', ['#1a1a1a', '#e4002b', '#f5f5f5']),
  makeWorkspacePreset('forest', ['#86efac', '#16a34a', '#14532d']),
  makeWorkspacePreset('desert', ['#fcd34d', '#d97706', '#78350f']),
  makeWorkspacePreset('cherry-blossom', ['#fbcfe8', '#f472b6', '#9d174d']),
  makeWorkspacePreset('tundra', ['#a7f3d0', '#5eead4', '#134e4a']),
  makeWorkspacePreset('monochrome', ['#8a8a8a', '#5f5f5f', '#333333']),
  makeWorkspacePreset('ink', ['#f5f5f5', '#a3a3a3', '#404040']),
  makeWorkspacePreset('warm-gray', ['#e8ddd3', '#b3a498', '#6b5f55']),
]

/**
 * 与官网 BrandMark 一致的标准 45° 对角、严格 2:1:1（180° : 90° : 90°）层叠几何：
 *   底层整圆填 U（c2，45°→225°）
 *   中层覆盖 B 上弧（c0，225°→315°）并向 B 下弧内部斜向延展兜底，消除抗锯齿缝隙
 *   顶层覆盖 B 下弧（c1，315°→45°）
 */
const AVATAR_ROTATE = 'rotate(45 50 50)'
const AVATAR_B_TOP_POINTS = '-10,50 50,50 110,-10 -10,-10'

function resolvePreset(presetId?: string): WorkspaceAvatarPreset {
  return (
    WORKSPACE_AVATAR_PRESETS.find((item) => item.id === presetId) ??
    WORKSPACE_AVATAR_PRESETS[0]!
  )
}

export function buildWorkspaceAvatarDataUrl(
  presetId: string = DEFAULT_WORKSPACE_AVATAR_PRESET_ID,
): string {
  const preset = resolvePreset(presetId)
  const [c0, c1, c2] = preset.colors
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" data-biu-workspace-avatar="${preset.id}">` +
    `<defs><clipPath id="c"><circle cx="50" cy="50" r="50"/></clipPath></defs>` +
    `<g clip-path="url(#c)"><g transform="${AVATAR_ROTATE}">` +
    `<rect x="-10" y="-10" width="120" height="120" fill="${c2}"/>` +
    `<polygon points="${AVATAR_B_TOP_POINTS}" fill="${c0}"/>` +
    `<rect x="50" y="-10" width="60" height="60" fill="${c1}"/>` +
    `</g></g></svg>`
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

export function detectWorkspaceAvatarPreset(avatarUrl: string): string | null {
  if (!avatarUrl.startsWith('data:image/svg+xml')) return null
  try {
    const decoded = decodeURIComponent(avatarUrl)
    const hit = decoded.match(/data-biu-workspace-avatar="([a-z0-9-]+)"/)
    return hit?.[1] ?? null
  } catch {
    return null
  }
}

export const WorkspaceAvatar = memo(function WorkspaceAvatar({
  presetId = DEFAULT_WORKSPACE_AVATAR_PRESET_ID,
  colors,
  size,
  className,
  'data-testid': testId,
}: {
  presetId?: string
  colors?: readonly [string, string, string]
  size?: number
  className?: string
  'data-testid'?: string
}) {
  const rawId = useId()
  const clipId = `ws-brand-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const preset = resolvePreset(presetId)
  const [c0, c1, c2] = colors ?? preset.colors

  return (
    <svg
      viewBox="0 0 100 100"
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
      data-testid={testId}
      data-workspace-avatar="brand-circle"
      data-workspace-preset={preset.id}
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="50" cy="50" r="50" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <g transform={AVATAR_ROTATE}>
          <rect x="-10" y="-10" width="120" height="120" fill={c2} />
          <polygon points={AVATAR_B_TOP_POINTS} fill={c0} />
          <rect x="50" y="-10" width="60" height="60" fill={c1} />
        </g>
      </g>
    </svg>
  )
})

/**
 * 与官网博客署名「BIU 团队」头像（site-article-avatar + BrandMark BRAND_DEFAULT）同源：
 * 白色圆形底 + 居中的 70% 深海配色 2:1:1 BIU 品牌标记（r = 191.8 / 580 * 100 ≈ 33.07）。
 */
const OFFICIAL_AVATAR_MARK_R = 33.07

export const BiuOfficialAvatar = memo(function BiuOfficialAvatar({
  size = 18,
  className,
  'data-testid': testId,
}: {
  size?: number
  className?: string
  'data-testid'?: string
}) {
  const rawId = useId()
  const clipId = `biu-official-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const [c0, c1, c2] = WORKSPACE_AVATAR_PRESETS[0]!.colors

  return (
    <svg
      viewBox="0 0 100 100"
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
      data-testid={testId}
      data-biu-official-avatar="brand-mark"
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="50" cy="50" r={OFFICIAL_AVATAR_MARK_R} />
        </clipPath>
      </defs>
      <circle cx="50" cy="50" r="50" fill="#ffffff" />
      <g clipPath={`url(#${clipId})`}>
        <g transform={AVATAR_ROTATE}>
          <rect x="-10" y="-10" width="120" height="120" fill={c2} />
          <polygon points={AVATAR_B_TOP_POINTS} fill={c0} />
          <rect x="50" y="-10" width="60" height="60" fill={c1} />
        </g>
      </g>
    </svg>
  )
})
