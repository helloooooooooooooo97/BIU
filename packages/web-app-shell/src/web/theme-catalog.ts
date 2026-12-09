import { t } from '@biu/public-i18n'
import {
  applyAppearanceValues,
  readAccent,
  readAmbientTint,
  readDensity,
  readFont,
  readSurface,
  readTheme,
  type AmbientTint,
  type ShellLayoutMode,
  type ThemeAccent,
  type ThemeMode,
  type ThemeSnapshot,
  type ThemeSurface,
  type UiDensity,
  type UiFont,
} from './theme-core.ts'

function tr(key: string, fallback: string): string {
  return t(key, undefined, { fallback })
}

function makeLabeledHint<Id extends string, Extra extends Record<string, unknown> = Record<string, never>>(
  id: Id,
  prefix: string,
  labelFallback: string,
  hintFallback: string,
  extra?: Extra,
) {
  const labelKey = `shell:theme.${prefix}.label`
  const hintKey = `shell:theme.${prefix}.hint`
  return {
    id,
    labelKey,
    hintKey,
    get label() {
      return tr(labelKey, labelFallback)
    },
    get hint() {
      return tr(hintKey, hintFallback)
    },
    ...(extra as Extra),
  }
}

function makeAccent(id: ThemeAccent, labelFallback: string, colorVar: string) {
  const labelKey = `shell:theme.accent.${id}`
  return {
    id,
    labelKey,
    get label() {
      return tr(labelKey, labelFallback)
    },
    colorVar,
  }
}

function makeFont(id: UiFont, labelFallback: string, hintFallback: string, sampleFallback: string) {
  const labelKey = `shell:theme.font.${id}.label`
  const hintKey = `shell:theme.font.${id}.hint`
  const sampleKey = `shell:theme.font.${id}.sample`
  return {
    id,
    labelKey,
    hintKey,
    sampleKey,
    get label() {
      return tr(labelKey, labelFallback)
    },
    get hint() {
      return tr(hintKey, hintFallback)
    },
    get sample() {
      return tr(sampleKey, sampleFallback)
    },
  }
}

export type AppearancePreset = {
  id: string
  labelKey: string
  taglineKey: string
  readonly label: string
  readonly tagline: string
  mode: ThemeMode
  surface: ThemeSurface
  accent: ThemeAccent
  ambientTint: AmbientTint
  font: UiFont
  density: UiDensity
  preview: {
    sidebar: string
    canvas: string
    accent: string
    ink: string
  }
}

function makePreset(
  id: string,
  keySlug: string,
  labelFallback: string,
  taglineFallback: string,
  cfg: Omit<AppearancePreset, 'id' | 'labelKey' | 'taglineKey' | 'label' | 'tagline'>,
): AppearancePreset {
  const labelKey = `shell:theme.preset.${keySlug}.label`
  const taglineKey = `shell:theme.preset.${keySlug}.tagline`
  return {
    id,
    labelKey,
    taglineKey,
    get label() {
      return tr(labelKey, labelFallback)
    },
    get tagline() {
      return tr(taglineKey, taglineFallback)
    },
    ...cfg,
  }
}

export const SHELL_LAYOUTS: ReadonlyArray<{
  id: ShellLayoutMode
  labelKey: string
  hintKey: string
  readonly label: string
  readonly hint: string
  columns: readonly ['sidebar' | 'chat' | 'inspector', 'sidebar' | 'chat' | 'inspector', 'sidebar' | 'chat' | 'inspector']
}> = /*#__PURE__*/ (() => [
  makeLabeledHint('inspector-left' as ShellLayoutMode, 'layout.inspectorLeft', '工作台居中（默认）', '侧栏 · 工作台 · 会话', {
    columns: ['sidebar', 'inspector', 'chat'] as const,
  }),
  makeLabeledHint('default' as ShellLayoutMode, 'layout.default', '会话居中', '侧栏 · 会话 · 工作台', {
    columns: ['sidebar', 'chat', 'inspector'] as const,
  }),
])()

export const THEME_ACCENTS: ReadonlyArray<{
  id: ThemeAccent
  labelKey: string
  readonly label: string
  colorVar: string
}> = /*#__PURE__*/ (() => [
  makeAccent('blue', '海蓝', 'var(--biu-color-ink-blue)'),
  makeAccent('purple', '紫罗兰', 'var(--biu-color-ink-purple)'),
  makeAccent('green', '翠绿', 'var(--biu-color-ink-green)'),
  makeAccent('orange', '琥珀橙', 'var(--biu-color-ink-orange)'),
  makeAccent('pink', '绯粉', 'var(--biu-color-ink-pink)'),
  makeAccent('red', '朱红', 'var(--biu-color-ink-red)'),
])()

export const THEME_SURFACES: ReadonlyArray<{
  id: ThemeSurface
  labelKey: string
  hintKey: string
  readonly label: string
  readonly hint: string
  lightSwatch: readonly [string, string]
  darkSwatch: readonly [string, string]
}> = /*#__PURE__*/ (() => [
  makeLabeledHint('clean' as ThemeSurface, 'surface.clean', '纯净', '中性极简', {
    lightSwatch: ['#f9f8f7', '#ffffff'] as const,
    darkSwatch: ['#202020', '#191919'] as const,
  }),
  makeLabeledHint('paper' as ThemeSurface, 'surface.paper', '暖纸', '柔和护眼', {
    lightSwatch: ['#f3eee4', '#fbf8f2'] as const,
    darkSwatch: ['#24201c', '#1c1916'] as const,
  }),
  makeLabeledHint('slate' as ThemeSurface, 'surface.slate', '石墨', '冷静深邃', {
    lightSwatch: ['#eef2f7', '#f8fafc'] as const,
    darkSwatch: ['#151c28', '#0f141d'] as const,
  }),
  makeLabeledHint('oled' as ThemeSurface, 'surface.oled', '纯黑', '高对比度', {
    lightSwatch: ['#f3f4f6', '#ffffff'] as const,
    darkSwatch: ['#111114', '#09090b'] as const,
  }),
])()

export const AMBIENT_TINTS: ReadonlyArray<{
  id: AmbientTint
  labelKey: string
  hintKey: string
  readonly label: string
  readonly hint: string
}> = /*#__PURE__*/ (() => [
  makeLabeledHint('off' as AmbientTint, 'ambient.off', '关闭', '纯中性侧栏'),
  makeLabeledHint('soft' as AmbientTint, 'ambient.soft', '轻染', '柔和环境微色'),
  makeLabeledHint('vivid' as AmbientTint, 'ambient.vivid', '氛围', '沉浸感色光'),
])()

export const UI_DENSITIES: ReadonlyArray<{
  id: UiDensity
  labelKey: string
  hintKey: string
  readonly label: string
  readonly hint: string
}> = /*#__PURE__*/ (() => [
  makeLabeledHint('compact' as UiDensity, 'density.compact', '紧凑', '高信息密度'),
  makeLabeledHint('comfortable' as UiDensity, 'density.comfortable', '舒适', '默认平衡'),
  makeLabeledHint('spacious' as UiDensity, 'density.spacious', '舒展', '宽裕留白'),
])()

export const UI_FONTS: ReadonlyArray<{
  id: UiFont
  labelKey: string
  hintKey: string
  sampleKey: string
  readonly label: string
  readonly hint: string
  readonly sample: string
}> = /*#__PURE__*/ (() => [
  makeFont('sans', '无衬线', '清晰现代', 'Aa 智'),
  makeFont('serif', '衬线阅读', '书卷温润', 'Aa 智'),
  makeFont('mono', '等宽极客', '工程终端', 'Aa 智'),
])()

export const APPEARANCE_PRESETS: ReadonlyArray<AppearancePreset> = /*#__PURE__*/ (() => [
  makePreset('studio-light', 'studioLight', '纯净工作室', '克制明亮 · 默认首选', {
    mode: 'light',
    surface: 'clean',
    accent: 'blue',
    ambientTint: 'off',
    font: 'sans',
    density: 'comfortable',
    preview: { sidebar: '#f9f8f7', canvas: '#ffffff', accent: '#1a54c4', ink: '#2c2c2b' },
  }),
  makePreset('warm-paper', 'warmPaper', '暖纸书房', '米白暖纸 · 衬线长文', {
    mode: 'light',
    surface: 'paper',
    accent: 'orange',
    ambientTint: 'soft',
    font: 'serif',
    density: 'spacious',
    preview: { sidebar: '#f2e8da', canvas: '#fbf8f2', accent: '#e15305', ink: '#3b332b' },
  }),
  makePreset('arc-mist', 'arcMist', '柔雾紫境', 'Arc 式轻雾侧栏氛围', {
    mode: 'light',
    surface: 'slate',
    accent: 'purple',
    ambientTint: 'vivid',
    font: 'sans',
    density: 'comfortable',
    preview: { sidebar: '#e7e4f8', canvas: '#f8fafc', accent: '#4227c9', ink: '#242936' },
  }),
  makePreset('linear-midnight', 'linearMidnight', '深海午夜', 'Linear 冷灰蓝夜色', {
    mode: 'dark',
    surface: 'slate',
    accent: 'blue',
    ambientTint: 'soft',
    font: 'sans',
    density: 'comfortable',
    preview: { sidebar: '#152030', canvas: '#0f141d', accent: '#308dbf', ink: '#d6dfec' },
  }),
  makePreset('obsidian-hacker', 'obsidianHacker', '极客纯黑', 'OLED 深黑 · 等宽紧凑', {
    mode: 'dark',
    surface: 'oled',
    accent: 'green',
    ambientTint: 'vivid',
    font: 'mono',
    density: 'compact',
    preview: { sidebar: '#0f1b14', canvas: '#09090b', accent: '#41af5f', ink: '#e4e4e7' },
  }),
  makePreset('rose-dusk', 'roseDusk', '暮色绯红', '暖炭夜幕 · 柔光绯粉', {
    mode: 'dark',
    surface: 'paper',
    accent: 'pink',
    ambientTint: 'vivid',
    font: 'sans',
    density: 'comfortable',
    preview: { sidebar: '#2b1e25', canvas: '#1c1916', accent: '#aa2b78', ink: '#e2d9d0' },
  }),
])()

export function applyAppearancePreset(
  presetId: string,
  origin?: { x: number; y: number } | null,
) {
  const preset = APPEARANCE_PRESETS.find((item) => item.id === presetId)
  if (!preset) return
  applyAppearanceValues(preset, origin)
}

export function activeAppearancePresetId(snap?: ThemeSnapshot): string | null {
  const mode = snap?.mode ?? readTheme()
  const surface = snap?.surface ?? readSurface()
  const accent = snap?.accent ?? readAccent()
  const ambientTint = snap?.ambientTint ?? readAmbientTint()
  const font = snap?.font ?? readFont()
  const density = snap?.density ?? readDensity()
  const hit = APPEARANCE_PRESETS.find(
    (item) =>
      item.mode === mode &&
      item.surface === surface &&
      item.accent === accent &&
      item.ambientTint === ambientTint &&
      item.font === font &&
      item.density === density,
  )
  return hit ? hit.id : null
}
